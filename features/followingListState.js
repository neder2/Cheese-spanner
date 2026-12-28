/**
 * 팔로잉 목록 상태 기억. isolated world에서 네이티브 구역 접기와 더보기를 복원한다.
 * 2026-09-11 /: #sidebar nav[aria-label="팔로우"]의 두 aria-expanded 버튼을 실측했다.
 * 마지막 사용자 선택은 chrome.storage.local에 저장하며 열린 다른 탭에는 즉시 전파하지 않는다.
 */
(() => {
    const STORAGE_KEY = globalThis.CheeseSpannerLegacyIdentifiers.local.followingList;
    const SECTION_SELECTOR = '#sidebar nav[aria-label="팔로우"]';
    const CONTROL_LABELS = {
        section: new Set(["펼쳐짐, 접기", "접힘, 펼치기"]),
        list: new Set(["더보기", "접기"]),
    };
    // 원본 `더보기`는 누를 때마다 50개씩 늘고 모두 보일 때만 `접기`가 돼요(2026-10-13 공개 번들). 같은 버튼을
    // 다시 눌러야 하므로 행 수가 바뀔 때마다 한 번씩 누르되, 반응 없는 버튼을 계속 누르지 않게 횟수를 묶어요.
    const SUPPLEMENT_ROW_SELECTOR = "[data-bcsf-source-row]";
    const RESTORE_CLICK_LIMIT = 12;
    const RESTORE_CLICK_WINDOW_MS = 5000;
    const NATIVE_FOLLOWINGS = "https://api.chzzk.naver.com/service/v1/channels/followings";
    const NATIVE_LIST_READ_TIMEOUT_MS = 10000;
    const REMOUNT_READ_SETTLE_MS = 300;
    const INITIAL_VIEW_TIMEOUT_MS = 1200;
    const {
        bindFeatureOptions,
        createMutationObserverSync,
        injectStyleOnce,
        isPlaybackRoute,
        startPageChangeDetection,
        storageGet,
        settingsStoreSet,
    } = CheeseSpanner.utils;
    const storage = globalThis.chrome?.storage?.local;
    let enabled = false;
    let generation = 0;
    let loaded = false;
    let preference = {};
    let userChoices = {};
    let currentSection = null;
    let pendingClicks = {};
    let attempts = {};
    let restoreClicks = {};
    let restoreTimer = 0;
    let restoring = false;
    let frame = 0;
    let initialSyncQueued = false;
    let observer = null;
    let nativeReads = null;
    let initialViewPending = true;
    let initialStyle = null;
    let initialViewTimer = 0;
    let removeRouteListener = null;
    let writeQueue = Promise.resolve();
    let folderOpenedByUser = false;
    let retryFolderExpansion = null;

    // The folder module uses the same native button. A remembered collapse wins on entry;
    // explicitly opening a folder can reveal its rows for this view without saving a new native choice.
    CheeseSpanner.followingListState = Object.freeze({
        nativeListReadPhase,
        canExpandForFolder(retry) {
            if (!loaded || nativeReads?.busy()) {
                retryFolderExpansion = retry;
                return false;
            }
            if (preference.section === false && pendingClicks.section?.before !== false) return false;
            // 첫 화면의 전체 펼침은 이 기능이 맡고, 폴더가 같은 더보기를 겹쳐 누르지 않게 한다.
            if (initialViewPending && preference.list === true && expanded(getControls(getSection()).section) === true)
                return false;
            return preference.list !== false || folderOpenedByUser;
        },
        setFolderOpenOverride(value) {
            folderOpenedByUser = value;
            scheduleSync();
        },
    });

    function normalizeState(value) {
        const state = {};
        for (const kind of Object.keys(CONTROL_LABELS)) {
            if (typeof value?.[kind] === "boolean") state[kind] = value[kind];
        }
        return state;
    }

    function getSection() {
        return document.querySelector(SECTION_SELECTOR);
    }

    function getControls(section) {
        const controls = {};
        for (const button of section?.querySelectorAll("button[aria-expanded]") || []) {
            if (button.closest(SECTION_SELECTOR) !== section) continue;
            const label = button.getAttribute("aria-label");
            for (const [kind, labels] of Object.entries(CONTROL_LABELS)) {
                if (labels.has(label)) controls[kind] = button;
            }
        }
        return controls;
    }

    function expanded(button) {
        const value = button?.getAttribute("aria-expanded");
        return value === "true" ? true : value === "false" ? false : null;
    }

    function savePreference(changes) {
        if (!loaded) return;
        const values = { [STORAGE_KEY]: { ...changes } };
        writeQueue = writeQueue
            .then(() => {
                if (!stopWhenDisconnected()) return settingsStoreSet("local", values);
            })
            .catch((error) => {
                if (!stopWhenDisconnected()) console.warn("[Cheese Spanner] 팔로잉 목록 상태 저장 실패", error);
            });
    }

    function countRows(button, limit = Infinity) {
        const list = button.closest(SECTION_SELECTOR)?.querySelector('ul, [role="list"]');
        let rows = 0;
        for (const row of list?.children ?? []) {
            if (row.matches(SUPPLEMENT_ROW_SELECTOR) || !(row.matches("a[href]") || row.querySelector("a[href]")))
                continue;
            rows++;
            if (rows >= limit) break;
        }
        return rows;
    }

    function resumeRestoration() {
        scheduleSync();
        const retry = retryFolderExpansion;
        retryFolderExpansion = null;
        retry?.();
    }

    function nativeListReadPhase(entry) {
        if (entry.initiatorType !== "xmlhttprequest") return null;
        if (entry.name === NATIVE_FOLLOWINGS + "/live") return "live";
        if (!entry.name.startsWith(NATIVE_FOLLOWINGS + "?")) return null;
        const params = new URL(entry.name).searchParams;
        return params.get("page") === "0" && params.get("size") === "505" && params.get("sortType") === "FOLLOW"
            ? "list"
            : null;
    }

    // Chrome 158에서 넓은 화면 복귀 시 치지직은 두 조회를 시작한다. 각각 live → 전체 목록을 읽고,
    // 첫 더보기는 현재 길이로 한 번 더 조회한다. 해당 응답이 남아 있을 때 누르면 이전 길이가 다시 그려진다.
    function observeNativeListReads(token) {
        if (typeof globalThis.PerformanceObserver !== "function") return null;
        let sidebar = getSection()?.closest("#sidebar") ?? null;
        let nativeSeen = false;
        let since = 0;
        let pending = 0;
        let expectedStarts = 0;
        let timeout = 0;
        let settleTimer = 0;

        function clear() {
            clearTimeout(timeout);
            timeout = 0;
            clearTimeout(settleTimer);
            settleTimer = 0;
            pending = 0;
            expectedStarts = 0;
        }

        function collect(entries) {
            if (!entries.length || token !== generation || stopWhenDisconnected()) return;
            let changed = false;
            for (const entry of entries) {
                const phase = nativeListReadPhase(entry);
                if (!phase) continue;
                const live = phase === "live";
                const current = document.getElementById("sidebar");
                // 두 live가 시작 순서와 반대로 끝나도 뒤이어 시작될 전체 목록 조회까지 기다린다.
                if (!current || (live ? entry.responseEnd : entry.startTime) < since) continue;
                if (sidebar !== current) {
                    if (!live) continue;
                    const playbackRemount = sidebar !== null && isPlaybackRoute();
                    clear();
                    sidebar = current;
                    since = entry.startTime;
                    if (playbackRemount) {
                        pending = 2;
                        expectedStarts = 2;
                    }
                }
                if (live) {
                    nativeSeen = true;
                    if (expectedStarts) expectedStarts--;
                    else pending++;
                    if (entry.responseStatus >= 400) pending--;
                } else if (pending > expectedStarts) pending--;
                else continue;
                changed = true;
            }
            if (!changed) return;
            if (!pending) {
                clear();
                resumeRestoration();
                return;
            }
            armTimeout();
            if (pending !== expectedStarts) {
                clearTimeout(settleTimer);
                settleTimer = 0;
            } else if (!settleTimer) {
                // The observed pair has finished. A second pair after a remount is possible, not guaranteed.
                settleTimer = setTimeout(() => {
                    collect(timing.takeRecords());
                    if (!pending || pending !== expectedStarts) return;
                    clear();
                    resumeRestoration();
                }, REMOUNT_READ_SETTLE_MS);
            }
        }

        // 첫 조회가 중단되거나 뒤따를 자원 기록이 없는 경우에도 수동 조작과 이후 복원이 막히지 않게 한다.
        function armTimeout() {
            if (timeout) return;
            timeout = setTimeout(() => {
                clear();
                resumeRestoration();
            }, NATIVE_LIST_READ_TIMEOUT_MS);
        }

        const timing = new PerformanceObserver((list) => collect(list.getEntries()));
        timing.observe({ type: "resource", buffered: initialViewPending });
        return {
            busy() {
                collect(timing.takeRecords());
                return pending > 0 && sidebar === document.getElementById("sidebar");
            },
            firstExpansion(button) {
                if (!nativeSeen || pending || !sidebar?.contains(button) || countRows(button, 6) !== 5) return;
                since = performance.now();
                pending = 1;
                expectedStarts = 1;
                armTimeout();
            },
            disconnect() {
                timing.disconnect();
                clear();
            },
        };
    }

    function clearRestoreTimer() {
        if (restoreTimer) clearTimeout(restoreTimer);
        restoreTimer = 0;
    }

    // 횟수 제한에 걸린 복원은 제한이 풀리는 때에 다시 확인해요. 그사이 목록이 바뀌지 않아도 멈추지 않아요.
    function scheduleRestoreRetry(delay) {
        if (restoreTimer) return;
        restoreTimer = setTimeout(
            () => {
                restoreTimer = 0;
                scheduleSync();
            },
            Math.max(0, delay) + 1
        );
    }

    function scheduleSync() {
        if (!enabled || frame || initialSyncQueued) return;
        // 첫 화면은 그리기 전에 맞춘다. 뒤에서 열린 탭도 animation frame을 기다리지 않는다.
        if (initialViewPending) {
            initialSyncQueued = true;
            queueMicrotask(() => {
                initialSyncQueued = false;
                syncState();
            });
            return;
        }
        frame = requestAnimationFrame(() => {
            frame = 0;
            syncState();
        });
    }

    function revealInitialView() {
        initialViewPending = false;
        initialStyle?.remove();
        initialStyle = null;
        clearTimeout(initialViewTimer);
        initialViewTimer = 0;
    }

    // 새 문서의 첫 표시에서만 원본의 5개·55개 등 중간 단계가 아래 구역을 밀지 않게 한다.
    // 구역 머리는 계속 조작할 수 있고, 저장소나 원본 버튼의 응답이 늦어도 목록을 오래 가리지 않는다.
    function updateInitialView(controls) {
        const sectionOpen = expanded(controls.section);
        if (sectionOpen === null) return;
        const listOpen = expanded(controls.list);
        const needsSection = preference.section !== undefined && preference.section !== sectionOpen;
        const needsList =
            sectionOpen &&
            (listOpen === null
                ? preference.list === true
                : preference.list !== undefined && preference.list !== listOpen);
        if (loaded && !needsSection && !needsList) {
            revealInitialView();
        } else if (!initialViewTimer) {
            const list = `${SECTION_SELECTOR} > :is(ul, [role="list"])`;
            initialStyle = injectStyleOnce(
                "cheese-spanner-following-initial-view",
                `${list}, ${list} + :has(> button[aria-expanded]), ${list} + button[aria-expanded] { display: none !important; }`
            );
            initialViewTimer = setTimeout(revealInitialView, INITIAL_VIEW_TIMEOUT_MS);
        }
    }

    function restoreControl(kind, button) {
        const desired = preference[kind];
        if (kind === "list" && desired === false && folderOpenedByUser) return;
        const actual = expanded(button);
        if (!button?.isConnected || actual === null || typeof desired !== "boolean" || pendingClicks[kind]) return;
        if (actual === desired) {
            delete attempts[kind];
            return;
        }
        if (button.disabled || button.getAttribute("aria-disabled") === "true") return;
        if (kind === "list" && nativeReads?.busy()) return;
        // 구역 버튼은 한 번이면 끝나므로 행 수로 다시 누르는 것은 목록 버튼만이에요.
        const rows = kind === "list" ? countRows(button) : 0;
        const attempt = attempts[kind];
        if (
            attempt?.button === button &&
            attempt.desired === desired &&
            attempt.before === actual &&
            attempt.rows === rows
        )
            return;
        const now = Date.now();
        const recent = (restoreClicks[kind] || []).filter((time) => now - time < RESTORE_CLICK_WINDOW_MS);
        restoreClicks[kind] = recent;
        if (recent.length >= RESTORE_CLICK_LIMIT) {
            scheduleRestoreRetry(recent[0] + RESTORE_CLICK_WINDOW_MS - now);
            return;
        }
        recent.push(now);
        attempts[kind] = { button, desired, before: actual, rows };
        restoring = true;
        try {
            button.click();
        } finally {
            restoring = false;
        }
    }

    function syncState() {
        if (!enabled || stopWhenDisconnected()) return;
        const section = getSection();
        if (section !== currentSection) {
            currentSection = section;
            pendingClicks = {};
            attempts = {};
            clearRestoreTimer();
        }
        if (!section) return;
        const controls = getControls(section);
        const changes = {};
        for (const [kind, pending] of Object.entries(pendingClicks)) {
            const actual = expanded(controls[kind]);
            if (actual === null || actual === pending.before) continue;
            preference[kind] = actual;
            userChoices[kind] = actual;
            changes[kind] = actual;
            delete pendingClicks[kind];
            delete attempts[kind];
        }
        if (Object.keys(changes).length) savePreference(changes);
        if (initialViewPending) updateInitialView(controls);
        if (!loaded) return;
        restoreControl("section", controls.section);
        // React가 구역 접기를 다음에 반영해도 사라질 더보기를 누르지 않는다.
        if (preference.section === false) return;
        const current = getControls(getSection());
        if (expanded(current.section) === true) restoreControl("list", current.list);
    }

    function handleClick(event) {
        if (!enabled || event.defaultPrevented) return;
        const button = event.target instanceof Element ? event.target.closest("button[aria-expanded]") : null;
        if (!button) return;
        const section = getSection();
        if (!section?.contains(button) || button.disabled || button.getAttribute("aria-disabled") === "true") return;
        const controls = getControls(section);
        const kind = Object.keys(controls).find((name) => controls[name] === button);
        const before = expanded(button);
        if (!kind || before === null) return;
        if (kind === "list" && !before) nativeReads?.firstExpansion(button);
        if (!event.isTrusted || restoring) return;
        if (initialViewPending) revealInitialView();
        if (kind === "list") folderOpenedByUser = false;
        if (section !== currentSection) {
            currentSection = section;
            pendingClicks = {};
            attempts = {};
        }
        pendingClicks[kind] = { before };
        delete attempts[kind];
        delete restoreClicks[kind];
        scheduleSync();
    }

    function resetPage() {
        revealInitialView();
        folderOpenedByUser = false;
        currentSection = null;
        pendingClicks = {};
        attempts = {};
        clearRestoreTimer();
        scheduleSync();
    }

    function start() {
        const token = ++generation;
        loaded = false;
        preference = {};
        userChoices = {};
        restoreClicks = {};
        nativeReads = observeNativeListReads(token);
        document.addEventListener("click", handleClick, true);
        removeRouteListener = startPageChangeDetection(resetPage);
        observer = createMutationObserverSync({
            feature: "팔로잉 목록",
            target: () => document.getElementById("sidebar"),
            options: {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ["aria-expanded", "aria-label", "disabled", "aria-disabled"],
            },
            schedule: scheduleSync,
            onObserved: scheduleSync,
            onBodyReady: scheduleSync,
        });
        storageGet(storage, STORAGE_KEY)
            .then((data) => {
                if (!enabled || token !== generation || stopWhenDisconnected()) return;
                preference = { ...normalizeState(data[STORAGE_KEY]), ...userChoices };
            })
            .catch((error) => {
                if (!enabled || token !== generation || stopWhenDisconnected()) return;
                console.warn("[Cheese Spanner] 팔로잉 목록 상태 읽기 실패", error);
            })
            .then(() => {
                if (!enabled || token !== generation || stopWhenDisconnected()) return;
                loaded = true;
                if (initialViewPending && !Object.keys(preference).length) revealInitialView();
                if (Object.keys(userChoices).length) savePreference(userChoices);
                resumeRestoration();
            });
        scheduleSync();
    }

    function stop() {
        generation += 1;
        revealInitialView();
        folderOpenedByUser = false;
        retryFolderExpansion = null;
        loaded = false;
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        clearRestoreTimer();
        nativeReads?.disconnect();
        nativeReads = null;
        observer?.disconnectAll?.();
        observer = null;
        removeRouteListener?.();
        removeRouteListener = null;
        document.removeEventListener("click", handleClick, true);
        currentSection = null;
        pendingClicks = {};
        attempts = {};
    }

    // 확장 재로드 뒤 이전 문서의 DOM 이벤트는 남을 수 있어요. 이때 원본 버튼을 대신 누르는 일도 멈춰요.
    function stopWhenDisconnected() {
        if (globalThis.chrome?.runtime?.id) return false;
        if (enabled) {
            enabled = false;
            stop();
        }
        return true;
    }

    bindFeatureOptions((options) => {
        if (stopWhenDisconnected()) return;
        const next = options.followingListStateEnabled === true;
        if (!next && initialViewPending) revealInitialView();
        if (enabled === next) return;
        enabled = next;
        if (enabled) start();
        else stop();
    });
})();
