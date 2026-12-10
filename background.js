/**
 * background.js — MV3 service worker. 옵션 정규화, 컴프레서 기본·탭별 선택과 시청 기록 단일 writer를 담당한다.
 *
 * 하는 일: onInstalled에서 chrome.storage.sync 옵션을 스키마 기준으로 정규화한다. runtime 메시지로 받은
 *   시청 기록 mutation은 발신자·스키마를 검증한 뒤 Promise 큐에서 최신 local 값을 읽어 순차 반영한다.
 *   폐기한 설정·알림과 1.3.7 방식 변경 안내의 저장값을 정리한다.
 *   컴프레서 기본 선택은 계속 보관하고, 탭별 스냅샷은 탭 종료·브라우저 시작 시 정리한다.
 *   방송 시작 알림·자동 열기는 shared/liveStartMonitor.js의 독립 큐와 alarm으로 처리한다.
 *   팔로우한 라이브 채널의 방송 제목 이력은 shared/followingTitleCollector.js의 독립 큐와 alarm으로 수집·저장한다.
 *   연결이 끊긴 팔로잉 폴더는 shared/followingFoldersRecovery.js가 활성 치지직 탭에서 다시 연결한다.
 *   전체 방송의 카테고리 제외 선택은 독립 처리 경로에서 개별 변경을 순차 저장한다.
 *   과거 후원 가져오기는 history 페이지의 요청으로 조회하고, 같은 시청 기록 writer 큐에 월별 스냅샷을 저장한다.
 *   백업 대상 설정의 콘텐츠 쓰기와 설정 파일 내보내기·미리보기·적용은 shared/settingsStore.js의 설정 저장 큐가
 *   옵션 페이지와 공유하는 설정 저장 잠금 안에서 처리한다.
 *   플레이어 녹화 조각은 shared/recordingDownloads.js가 다운로드로 전달하고 downloads 권한이 있으면 하위 폴더를 지정한다.
 * 의존: shared/settings.js, shared/data.js, shared/watchHistoryStore.js,
 *   shared/adVideoRegistration.js, shared/liveStart.js, shared/liveStartMonitor.js,
 *   shared/followingTitleHistory.js, shared/followingTitleCollector.js,
 *   shared/donationHistory.js, shared/donationHistoryImport.js, shared/recordingDownloads.js(importScripts).
 */
importScripts(
    "shared/settings.js",
    "shared/updateGuide.js",
    "shared/updateGuideController.js",
    "shared/data.js",
    "shared/categoryExclusions.js",
    "shared/donationHistory.js",
    "shared/watchHistoryStore.js",
    "shared/watchHistoryBackup.js",
    "shared/watchHistoryBackupMerge.js",
    "shared/watchHistoryBackupController.js",
    "shared/adVideoRegistration.js"
);
importScripts("shared/liveStart.js", "shared/liveStartMonitor.js");
importScripts("shared/followingTitleHistory.js", "shared/followingTitleCollector.js");
importScripts("shared/followingSort.js");
globalThis.CheeseSpannerFollowingSort.install(chrome);
importScripts("shared/followingFolders.js", "shared/chatMultiview.js");
importScripts("shared/liveMultiviewPreset.js");
importScripts("shared/followingFoldersRecovery.js");
importScripts("shared/settingsBackup.js", "shared/settingsStore.js");
importScripts("shared/donationHistoryImport.js");
importScripts("shared/recordingDirectory.js", "shared/recordingDownloads.js");

const { OPTION_KEYS, getStorageLastError, normalizeOptions, withOptionsStorageLock } = CheeseSpannerSettings;
const {
    MESSAGE_TYPE: WATCH_HISTORY_MESSAGE_TYPE,
    MESSAGE_VERSION: WATCH_HISTORY_MESSAGE_VERSION,
    STORAGE_KEY: WATCH_HISTORY_STORAGE_KEY,
    applyMutation: applyWatchHistoryMutation,
    normalizeMutationEnvelope: normalizeWatchHistoryMutationEnvelope,
} = globalThis.CheeseSpannerWatchHistoryStore;
let watchHistoryMutationQueue = Promise.resolve();
const COMPRESSOR_STATE_MESSAGE = "cheese-spanner:audio-compressor-state";
const COMPRESSOR_TABS_KEY = "betterchzzk:audio-compressor-tabs";
const COMPRESSOR_PREFERENCE_KEY = "betterchzzk:audio-compressor-preference";
const COMPRESSOR_CLEANUP_KEY = "betterchzzk:audio-compressor-cleanup-pending";
const MAX_COMPRESSOR_TABS = 128;
const MAX_COMPRESSOR_VOLUME = (CheeseSpannerSettings.AUDIO_COMPRESSOR_MAX_VOLUME_MAX || 300) / 100;
let compressorStateQueue = Promise.resolve();
let compressorStartupPending = false;
let compressorSessionGeneration = 0;
let compressorSessionLoaded = false;
let compressorSessionCleanupStored = false;
let compressorStartupGuardPending = false;
const RETIRED_QUALITY_NOTICE_KEY = "betterchzzk:quality-update-notice";
const updateGuide = globalThis.CheeseSpannerUpdateGuideController.createController({
    chrome,
    catalog: globalThis.CheeseSpannerUpdateGuide,
});
const categoryExclusions = globalThis.CheeseSpanner.categoryExclusions.createController({ chrome });
const settingsStore = globalThis.CheeseSpannerSettingsStore.createController({ chrome });
const liveMultiviewPreset = globalThis.CheeseSpannerLiveMultiviewPreset.createController(chrome);
globalThis.CheeseSpannerFollowingFoldersRecovery.install(chrome);
const recordingDownloads = globalThis.CheeseSpannerRecordingDownloads.createController({ chrome });
// onDeterminingFilename must be registered in the first turn so the event can wake this worker.
recordingDownloads.install();
chrome.runtime.onMessage.addListener((message, sender, sendResponse) =>
    settingsStore.handleMessage(message, sender, sendResponse)
);
const adVideoRegistration = chrome.scripting?.getRegisteredContentScripts
    ? globalThis.CheeseSpannerAdVideoRegistration.createController({
          scripting: chrome.scripting,
          async readEnabled() {
              return normalizeOptions(await CheeseSpanner.utils.storageGet(chrome.storage.sync, "adVideoEnabled"))
                  .adVideoEnabled;
          },
      })
    : null;

function reconcileAdVideoRegistration() {
    if (!adVideoRegistration) return;
    adVideoRegistration.reconcile().catch((error) => {
        console.warn("[Cheese Spanner] 동영상 광고 차단 등록 실패", error);
    });
}

function clearLegacyUpdateNotice() {
    for (const [area, keys] of [
        [
            chrome.storage.local,
            [
                "betterchzzkUpdateNotice",
                "betterchzzkUpdateReadVersion",
                "betterChzzkOptionsGroupOpen:popup-updates",
                RETIRED_QUALITY_NOTICE_KEY,
            ],
        ],
        [chrome.storage.sync, ["updateNotificationsEnabled", "autoQualityDismissInstallGuide"]],
    ]) {
        area.remove?.(keys, () => {
            getStorageLastError();
        });
    }
    if (chrome.action) {
        Promise.all([
            chrome.action.setBadgeText({ text: "" }),
            chrome.action.setTitle({ title: "치즈 스패너 설정" }),
        ]).catch((error) => console.warn("[CheeseSpanner] 이전 알림 배지 정리 실패", error));
    }
}

chrome.storage.onChanged?.addListener((changes, area) => {
    void updateGuide.onOptionsChanged(changes, area);
    if (area === "sync" && Object.hasOwn(changes, "adVideoEnabled")) reconcileAdVideoRegistration();
});
clearLegacyUpdateNotice();
reconcileAdVideoRegistration();
chrome.runtime.onStartup?.addListener(reconcileAdVideoRegistration);

function storageLocalGet(key) {
    return new Promise((resolve, reject) => {
        chrome.storage.local.get(key, (data) => {
            const error = getStorageLastError();
            if (error) reject(error);
            else resolve(data || {});
        });
    });
}

function storageLocalSet(value) {
    return new Promise((resolve, reject) => {
        chrome.storage.local.set(value, () => {
            const error = getStorageLastError();
            if (error) reject(error);
            else resolve();
        });
    });
}

function enqueueCompressorState(task) {
    const pending = compressorStateQueue.then(async () => {
        for (;;) {
            const generation = compressorSessionGeneration;
            await prepareCompressorSession();
            if (generation !== compressorSessionGeneration) continue;
            const data = await storageLocalGet([
                COMPRESSOR_TABS_KEY,
                COMPRESSOR_PREFERENCE_KEY,
                COMPRESSOR_CLEANUP_KEY,
            ]);
            // Startup can arrive while an earlier storage callback is still pending.
            if (generation !== compressorSessionGeneration) continue;
            const storedStates = normalizeCompressorTabs(data[COMPRESSOR_TABS_KEY]);
            const initializePreference = !isCompressorState(data[COMPRESSOR_PREFERENCE_KEY]);
            const source = initializePreference ? storedStates.at(-1) : data[COMPRESSOR_PREFERENCE_KEY];
            const preference = source ? { active: source.active, volume: source.volume } : { active: false, volume: 1 };
            if (data[COMPRESSOR_CLEANUP_KEY] === true) compressorStartupPending = true;
            if (compressorStartupPending) {
                if (hasCompressorSessionStorage() && !compressorSessionCleanupStored) {
                    await storeCompressorStartupGuard();
                } else if (data[COMPRESSOR_CLEANUP_KEY] !== true) {
                    await storageLocalSet({ [COMPRESSOR_CLEANUP_KEY]: true });
                }
                if (generation !== compressorSessionGeneration) continue;
                // Preserve the legacy choice in the same write that retires old session IDs.
                const cleanup = { [COMPRESSOR_TABS_KEY]: [], [COMPRESSOR_CLEANUP_KEY]: false };
                if (initializePreference) cleanup[COMPRESSOR_PREFERENCE_KEY] = preference;
                await storageLocalSet(cleanup);
                if (generation !== compressorSessionGeneration) continue;
                if (hasCompressorSessionStorage()) {
                    await storageCompressorSession("set", false);
                    if (generation !== compressorSessionGeneration) continue;
                }
                // Accept new snapshots only after both cleanup and its guard release succeed.
                compressorStartupPending = false;
                compressorSessionCleanupStored = false;
                continue;
            }
            const { result, updates = {} } = task(storedStates, preference, initializePreference);
            if (Object.keys(updates).length) await storageLocalSet(updates);
            if (generation !== compressorSessionGeneration) continue;
            return result;
        }
    });
    compressorStateQueue = pending.catch(() => {});
    return pending;
}

function hasCompressorSessionStorage() {
    return typeof chrome.storage.session?.get === "function" && typeof chrome.storage.session?.set === "function";
}

function storageCompressorSession(kind, pending) {
    return new Promise((resolve, reject) => {
        const value = kind === "get" ? COMPRESSOR_CLEANUP_KEY : { [COMPRESSOR_CLEANUP_KEY]: pending };
        chrome.storage.session[kind](value, (data) => {
            const error = getStorageLastError();
            if (error) reject(error);
            else resolve(data || {});
        });
    });
}

async function storeCompressorStartupGuard() {
    try {
        if (hasCompressorSessionStorage()) {
            await storageCompressorSession("set", true);
            compressorSessionCleanupStored = true;
        }
    } finally {
        // Extension reload clears session storage before a failed cleanup can be retried.
        await storageLocalSet({ [COMPRESSOR_CLEANUP_KEY]: true });
    }
    compressorStartupGuardPending = false;
    compressorSessionLoaded = true;
}

async function prepareCompressorSession() {
    if (compressorStartupGuardPending) await storeCompressorStartupGuard();
    if (compressorSessionLoaded) return;
    if (hasCompressorSessionStorage()) {
        const data = await storageCompressorSession("get");
        compressorSessionCleanupStored = data[COMPRESSOR_CLEANUP_KEY] === true;
        if (compressorSessionCleanupStored) compressorStartupPending = true;
    }
    // A missing session marker also occurs on extension reload/update; it does not retire tabs.
    compressorSessionLoaded = true;
}

function isCompressorState(state) {
    return (
        typeof state?.active === "boolean" &&
        Number.isFinite(state.volume) &&
        state.volume >= 0 &&
        state.volume <= MAX_COMPRESSOR_VOLUME
    );
}

function normalizeCompressorTabs(value) {
    const source = Array.isArray(value) ? value : [];
    const states = [];
    const seen = new Set();
    for (let index = source.length - 1; index >= 0 && states.length < MAX_COMPRESSOR_TABS; index--) {
        const state = source[index];
        if (!Number.isInteger(state?.tabId) || state.tabId < 0 || !isCompressorState(state) || seen.has(state.tabId)) {
            continue;
        }
        seen.add(state.tabId);
        states.unshift({ tabId: state.tabId, active: state.active, volume: state.volume });
    }
    return states;
}

function handleCompressorState(message, sender) {
    if (!CheeseSpannerSettings.isChzzkTopFrameSender(sender, chrome.runtime.id))
        return Promise.reject(new Error("Untrusted compressor sender"));
    if (message.kind !== "get" && (message.kind !== "set" || !isCompressorState(message.state))) {
        return Promise.reject(new Error("Invalid compressor state"));
    }
    return enqueueCompressorState((states, preference, initializePreference) => {
        if (message.kind === "get") {
            const saved = states.find((state) => state.tabId === sender.tab.id);
            const state = saved ? { active: saved.active, volume: saved.volume } : preference;
            const updates = {};
            if (!saved || initializePreference) {
                const next = saved ? states : [...states, { tabId: sender.tab.id, ...state }];
                updates[COMPRESSOR_TABS_KEY] = next.slice(-MAX_COMPRESSOR_TABS);
            }
            if (initializePreference) updates[COMPRESSOR_PREFERENCE_KEY] = preference;
            return { result: state, updates };
        }
        const state = { active: message.state.active, volume: Math.round(message.state.volume * 100) / 100 };
        const next = states.filter((saved) => saved.tabId !== sender.tab.id);
        next.push({ tabId: sender.tab.id, ...state });
        return {
            result: state,
            updates: {
                [COMPRESSOR_TABS_KEY]: next.slice(-MAX_COMPRESSOR_TABS),
                [COMPRESSOR_PREFERENCE_KEY]: state,
            },
        };
    });
}

chrome.tabs?.onRemoved?.addListener((tabId) => {
    void enqueueCompressorState((states) => {
        const next = states.filter((state) => state.tabId !== tabId);
        return { updates: next.length !== states.length ? { [COMPRESSOR_TABS_KEY]: next } : {} };
    }).catch(() => {});
});
chrome.runtime.onStartup?.addListener(() => {
    // Tab IDs belong to one browser session; never apply old IDs after a restart.
    compressorStartupPending = true;
    compressorStartupGuardPending = true;
    compressorSessionGeneration++;
    void enqueueCompressorState(() => ({})).catch(() => {});
});

function isTrustedWatchHistorySender(operation, sender) {
    if (!sender || sender.id !== chrome.runtime.id || !sender.url) return false;
    // API snapshots are committed only by the background importer after all pages and identity checks succeed.
    if (operation.kind === "replaceDonationMonths") return false;

    let senderUrl;
    try {
        senderUrl = new URL(sender.url);
    } catch (_) {
        return false;
    }

    if (
        operation.kind === "upsertSessionSnapshot" ||
        operation.kind === "appendActivities" ||
        operation.kind === "migrateRecordId"
    ) {
        return CheeseSpannerSettings.isChzzkTopFrameSender(sender, chrome.runtime.id, { allowIncognito: true });
    }

    const historyUrl = new URL(chrome.runtime.getURL("history.html"));
    return (
        senderUrl.protocol === historyUrl.protocol &&
        senderUrl.hostname === historyUrl.hostname &&
        senderUrl.pathname === historyUrl.pathname &&
        !senderUrl.username &&
        !senderUrl.password &&
        !senderUrl.port
    );
}

function isIncognitoWatchHistoryWrite(operation, sender) {
    // The manifest keeps Chrome's default spanning mode: incognito tabs share this worker and storage.local.
    // Private-window viewing and chats (possibly from another Naver account) never enter the profile history.
    return (
        Boolean(sender.tab?.incognito) &&
        (operation.kind === "upsertSessionSnapshot" ||
            operation.kind === "appendActivities" ||
            operation.kind === "migrateRecordId")
    );
}

function enqueueWatchHistoryTask(work) {
    const task = watchHistoryMutationQueue.then(work);
    watchHistoryMutationQueue = task.catch(() => {});
    return task;
}

function enqueueWatchHistoryMutation(operation) {
    return enqueueWatchHistoryTask(async () => {
        const data = await storageLocalGet(WATCH_HISTORY_STORAGE_KEY);
        const outcome = applyWatchHistoryMutation(data[WATCH_HISTORY_STORAGE_KEY], operation);
        if (outcome.changed) {
            await storageLocalSet({ [WATCH_HISTORY_STORAGE_KEY]: outcome.history });
        }
        return outcome.result;
    });
}

const watchHistoryBackup = globalThis.CheeseSpannerWatchHistoryBackupController.createController({
    runtime: chrome.runtime,
    enqueue: enqueueWatchHistoryTask,
    readHistory: async () => (await storageLocalGet(WATCH_HISTORY_STORAGE_KEY))[WATCH_HISTORY_STORAGE_KEY],
    writeHistory: (history) => storageLocalSet({ [WATCH_HISTORY_STORAGE_KEY]: history }),
    maxStorageBytes: chrome.storage.local.QUOTA_BYTES,
    // The quota is shared with every other local value; the controller only measures it.
    storageArea: chrome.storage.local,
    storageKey: WATCH_HISTORY_STORAGE_KEY,
});

globalThis.CheeseSpannerDonationHistoryImport.install({
    chrome,
    readHistory: async () => (await storageLocalGet(WATCH_HISTORY_STORAGE_KEY))[WATCH_HISTORY_STORAGE_KEY],
    writeHistory: enqueueWatchHistoryMutation,
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === globalThis.CheeseSpannerLiveMultiviewPreset.TYPE) {
        liveMultiviewPreset.handle(message, sender).then(sendResponse);
        return true;
    }
    if (message?.type === "cheese-spanner:load-hls") {
        if (
            Object.keys(message).length !== 1 ||
            !CheeseSpannerSettings.isChzzkTopFrameSender(sender, chrome.runtime.id, { allowIncognito: true }) ||
            typeof sender.documentId !== "string" ||
            !sender.documentId
        ) {
            sendResponse({ ok: false });
            return false;
        }
        chrome.scripting
            .executeScript({
                target: { tabId: sender.tab.id, documentIds: [sender.documentId] },
                world: "ISOLATED",
                files: ["vendor/hls.light.min.js"],
            })
            .then(
                () => sendResponse({ ok: true }),
                () => sendResponse({ ok: false })
            );
        return true;
    }
    if (message?.type === globalThis.CheeseSpanner.categoryExclusions.MESSAGE_TYPE) {
        categoryExclusions.handleMessage(message, sender).then(sendResponse);
        return true;
    }
    if (message?.type === globalThis.CheeseSpannerUpdateGuide.MESSAGE_TYPE) {
        updateGuide.handleMessage(message, sender).then(sendResponse);
        return true;
    }
    if (message?.type === globalThis.CheeseSpannerWatchHistoryBackupController.MESSAGE_TYPE) {
        watchHistoryBackup.handle(message, sender).then(sendResponse);
        return true;
    }
    if (message?.type === globalThis.CheeseSpannerRecordingDownloads.MESSAGE_TYPE) {
        recordingDownloads.handleMessage(message, sender).then(sendResponse, () => sendResponse({ ok: false }));
        return true;
    }
    if (message?.type === RETIRED_QUALITY_NOTICE_KEY) {
        // 새로고침하지 않은 이전 탭의 공지 요청도 표시·재예약하지 않는다.
        sendResponse({ show: false });
        return false;
    }
    if (message?.type === COMPRESSOR_STATE_MESSAGE) {
        handleCompressorState(message, sender).then(
            (state) => sendResponse({ ok: true, state }),
            (error) => sendResponse({ ok: false, error: error.message })
        );
        return true;
    }
    if (message?.type === "cheese-spanner:ad-video:sync") {
        if (!CheeseSpannerSettings.isOptionsPageSender(sender)) {
            sendResponse({ ok: false });
            return false;
        }
        if (!adVideoRegistration) {
            sendResponse({ ok: false });
            return false;
        }
        adVideoRegistration.reconcile().then(
            ({ enabled }) => sendResponse({ ok: true, enabled }),
            () => sendResponse({ ok: false })
        );
        return true;
    }
    if (message?.type !== WATCH_HISTORY_MESSAGE_TYPE) return undefined;
    if (message.version !== WATCH_HISTORY_MESSAGE_VERSION) {
        sendResponse({ ok: false, error: "Unsupported watch history message version" });
        return false;
    }

    let operation;
    try {
        // Session timestamps are judged in the writer queue against the stored session (a clock that went back);
        // shape, ids, and every other kind are checked here, before the sender checks.
        operation = normalizeWatchHistoryMutationEnvelope(message.operation);
        if (!isTrustedWatchHistorySender(operation, sender)) throw new Error("Untrusted watch history sender");
    } catch (error) {
        sendResponse({ ok: false, error: error?.message || "Invalid watch history mutation" });
        return false;
    }
    if (isIncognitoWatchHistoryWrite(operation, sender)) {
        // Not an error: the page must not keep retrying a write that is intentionally never stored.
        sendResponse({ ok: true, result: { status: "ignored", reason: "incognito" } });
        return false;
    }

    enqueueWatchHistoryMutation(operation).then(
        (result) => sendResponse({ ok: true, result }),
        (error) => sendResponse({ ok: false, error: error?.message || "Watch history mutation failed" })
    );
    return true;
});

chrome.runtime.onInstalled.addListener((details) => {
    void updateGuide.onInstalled(details);
    reconcileAdVideoRegistration();
    clearLegacyUpdateNotice();
    void withOptionsStorageLock(
        () =>
            new Promise((resolve) => {
                // The legacy chatToolsEnabled key must be read too, or its migration writes both chat tools off.
                chrome.storage.sync.get(CheeseSpannerSettings.STORAGE_OPTION_KEYS, (data) => {
                    if (getStorageLastError()) {
                        resolve();
                        return;
                    }

                    const raw = data || {};
                    const normalized = normalizeOptions(raw);
                    if (details?.reason === "update" && !Object.hasOwn(raw, "globalLiveCountEnabled")) {
                        normalized.globalLiveCountEnabled = normalized.categoryToolsEnabled;
                    }
                    const updates = {};
                    for (const key of OPTION_KEYS) {
                        if (normalized[key] !== raw[key]) updates[key] = normalized[key];
                    }

                    if (!Object.keys(updates).length) {
                        resolve();
                        return;
                    }
                    chrome.storage.sync.set(updates, () => {
                        getStorageLastError();
                        resolve();
                    });
                });
            })
    ).catch((error) => console.warn("[CheeseSpanner] 옵션 초기화 실패", error));
});
