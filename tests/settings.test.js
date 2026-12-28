const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

require("../shared/settings.js");

const settings = globalThis.CheeseSpannerSettings;

const expectedDefaults = {
    optionsTheme: "system",
    updateGuideEnabled: true,
    autoQualityEnabled: true,
    autoQualityPreferred: "1080p",
    rewardAutoCollectEnabled: true,
    skipControlEnabled: true,
    skipKeyboardEnabled: true,
    skipPillEnabled: true,
    skipLivePillEnabled: true,
    skipLivePauseResumeEnabled: true,
    skipSeconds: 5,
    skipWheelStep: 1,
    skipWheelShiftStep: 5,
    skipWheelAltStep: 10,
    volumeWheelEnabled: true,
    volumeWheelStep: 5,
    volumeWheelBoostEnabled: false,
    volumeTooltipEnabled: true,
    playerZoomEnabled: false,
    playerZoomMode: "manual",
    playerZoomShortcutKey: "alt",
    ambientEnabled: false,
    ambientIntensity: 60,
    videoBrightnessEnabled: false,
    videoBrightnessLevel: 100,
    hideLiveBadgeEnabled: false,
    playerClipHidden: false,
    playerPipHidden: false,
    videoScreenshotEnabled: false,
    videoScreenshotAction: "file",
    videoRecorderEnabled: false,
    videoRecorderFolder: "",
    liveStartTimeEnabled: false,
    offlineLiveReloadEnabled: true,
    playbackErrorReloadEnabled: true,
    liveAutoWideScreenEnabled: false,
    vodAutoWideScreenEnabled: false,
    audioCompressorEnabled: false,
    audioCompressorThreshold: -24,
    audioCompressorKnee: 30,
    audioCompressorRatio: 12,
    audioCompressorAttack: 0.003,
    audioCompressorRelease: 0.25,
    audioCompressorMakeupGain: 1,
    audioCompressorMaxVolume: 100,
    vodBroadcastClockEnabled: true,
    vodLiveResumeEnabled: true,
    vodShareTimeEnabled: true,
    timeMachineLagLabelEnabled: true,
    streamInfoEnabled: true,
    adblockPopupEnabled: true,
    headerStudioHidden: false,
    headerCheeseHidden: false,
    headerNotificationHidden: false,
    resourceMonitorButtonEnabled: true,
    adVideoEnabled: true,
    adBannerEnabled: false,
    monthlyBroadcastTimeEnabled: true,
    channelChatLinkEnabled: true,
    monthlyBroadcastTimeWindowDays: 30,
    monthlyBroadcastTimeMaxPages: 12,
    monthlyBroadcastTimeCalendarEnabled: true,
    monthlyBroadcastTimeWatchEnabled: false,
    monthlyBroadcastTimeMaxCalendarPages: 60,
    liveWatchHistoryEnabled: true,
    liveWatchHistoryChatEnabled: false,
    liveWatchHistoryDonationEnabled: false,
    liveWatchHistoryMinMinutes: 1,
    vodCommentTabsEnabled: true,
    vodCommentAutoChaptersEnabled: true,
    vodCommentLayout: "tabs",
    vodCommentSplitTop: "chat",
    chatResizeEnabled: true,
    chatPosition: "right",
    chatTimestampEnabled: false,
    vodChatTimestampEnabled: false,
    vodOwnChatHighlightEnabled: true,
    chatWeeklyRankingHidden: false,
    chatDonationMessagesHidden: false,
    chatNicknameHidden: false,
    chatWelcomeMessageRemovalEnabled: false,
    chatInputAutoHideEnabled: false,
    chatKeywordFilterEnabled: true,
    chatKeywordFilterWords: "",
    chatKeywordFilterApplyMode: "all",
    chatKeywordFilterMatchMode: "contains",
    chatKeywordFilterExactWords: "",
    chatToolsShowBlindEnabled: false,
    chatToolsModeratorBoxEnabled: false,
    vodChatCollectionEnabled: false,
    chatToolsCollectionBadges: "broadcaster,manager,partner,challenger",
    chatToolsMaxModeratorMessages: 100,
    chatToolsModeratorBoxHeight: 420,
    videoSearchEnabled: true,
    videoSearchCommentEnabled: true,
    videoSearchMaxPages: 80,
    videoSearchRenderBatchSize: 80,
    videoSearchCommentDelayMs: 1000,
    videoSearchCommentMaxVideos: 60,
    videoSearchCommentMaxPagesPerVideo: 1,
    categoryToolsEnabled: true,
    globalLiveCountEnabled: false,
    titleTooltipEnabled: true,
    categoryToolsMaxMetadataPages: 12,
    categoryToolsHideGlobalTagSearch: true,
    categoryToolsFollowerBadgesEnabled: true,
    categoryToolsLiveElapsedEnabled: true,
    categoryToolsExclusionsEnabled: true,
    categoryToolsFollowerFilterPreset1: 1000,
    categoryToolsFollowerFilterPreset2: 5000,
    categoryToolsFollowerFilterPreset3: 10000,
    categoryToolsFollowerFilterPreset4: 30000,
    categoryToolsFollowerFilterPreset5: 50000,
    categoryToolsFollowerFilterPreset6: 100000,
    categoryToolsViewFilterPreset1: 100,
    categoryToolsViewFilterPreset2: 500,
    categoryToolsViewFilterPreset3: 1000,
    categoryToolsViewFilterPreset4: 3000,
    categoryToolsViewFilterPreset5: 5000,
    categoryToolsViewFilterPreset6: 10000,
    categoryToolsDurationFilterPreset1: 1,
    categoryToolsDurationFilterPreset2: 2,
    categoryToolsDurationFilterPreset3: 4,
    categoryToolsDurationFilterPreset4: 6,
    categoryToolsDurationFilterPreset5: 12,
    categoryToolsDurationFilterPreset6: 24,
    categoryToolsFollowerFetchMaxPerPass: 6,
    categoryToolsFollowerFetchConcurrency: 2,
    categoryToolsFollowerFetchDelayMs: 700,
    sidebarResizeEnabled: true,
    sidebarPosition: "left",
    sidebarCheeseFarmHidden: false,
    sidebarPopularCategoriesHidden: false,
    sidebarUpcomingScheduleHidden: false,
    sidebarPartnerStreamersHidden: false,
    sidebarServiceLinksHidden: false,
    followingOfflineHidden: false,
    followingPinEnabled: true,
    followingPinOfflineToTopEnabled: false,
    followingTitleHistoryEnabled: true,
    followingListStateEnabled: false,
    followingRefreshEnabled: true,
    followingRefreshSeconds: 30,
    followingFoldersEnabled: false,
    followingListMaxRows: 0,
    liveStartNotificationsEnabled: false,
    liveStartAutoOpenEnabled: false,
    liveStartButtonEnabled: true,
    liveMultiviewEnabled: false,
    vodMultiviewEnabled: false,
    chatMultiviewEnabled: false,
    followingPreviewTooltipEnabled: false,
    followingPreviewSoundEnabled: true,
    followingPreviewVolumePercent: 15,
    livePreviewRightClickSoundEnabled: true,
    screenShortcutsEnabled: false,
    holdSpeedEnabled: true,
    livePlaybackRateLockEnabled: true,
    playbackSpeedShortcutsEnabled: true,
    playbackSpeedHalfKeyCode: "BracketLeft",
    playbackSpeedDoubleKeyCode: "BracketRight",
    playbackSpeedResetKeyCode: "Backslash",
};

test("VOD comment layout keeps legacy tabs by default and validates independent split order", () => {
    const defaults = settings.normalizeOptions({});
    assert.equal(defaults.vodCommentLayout, "tabs");
    assert.equal(defaults.vodCommentSplitTop, "chat");
    const split = settings.normalizeOptions({ vodCommentLayout: "split", vodCommentSplitTop: "comments" });
    assert.equal(split.vodCommentLayout, "split");
    assert.equal(split.vodCommentSplitTop, "comments");
    const invalid = settings.normalizeOptions({ vodCommentLayout: "overlay", vodCommentSplitTop: "other" });
    assert.equal(invalid.vodCommentLayout, "tabs");
    assert.equal(invalid.vodCommentSplitTop, "chat");
});

test("automatic comment chapters default to enabled and keep an explicit opt-out", () => {
    assert.equal(settings.normalizeOptions({}).vodCommentAutoChaptersEnabled, true);
    const disabled = settings.normalizeOptions({ vodCommentAutoChaptersEnabled: false });
    assert.equal(disabled.vodCommentAutoChaptersEnabled, false);
    assert.equal(disabled.vodCommentTabsEnabled, true);
});

test("settings exports the expected option defaults and key order", () => {
    assert.deepEqual(settings.DEFAULT_OPTIONS, expectedDefaults);
    assert.deepEqual(settings.OPTION_KEYS, Object.keys(expectedDefaults));
    assert.equal(settings.normalizeOptions({}).adVideoEnabled, true);
    assert.equal(settings.normalizeOptions({ adVideoEnabled: false }).adVideoEnabled, false);
});

test("unreleased ad auto skip ignores stored opt-ins and stays outside automatic injection", () => {
    const normalized = settings.normalizeOptions({ adAutoSkipEnabled: true, adVideoEnabled: true });
    assert.equal(Object.hasOwn(normalized, "adAutoSkipEnabled"), false);
    assert.equal(normalized.adVideoEnabled, true);
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../manifest.json"), "utf8"));
    assert.equal(
        manifest.content_scripts.some((entry) => entry.js?.includes("features/adAutoSkip.js")),
        false
    );
});

test("the unified popup preference preserves the existing value and ignores the retired guide option", () => {
    for (const enabled of [false, true]) {
        const normalized = settings.normalizeOptions({
            adblockPopupEnabled: enabled,
            autoQualityEnabled: false,
            autoQualityDismissInstallGuide: !enabled,
        });
        assert.equal(normalized.adblockPopupEnabled, enabled);
        assert.equal(Object.hasOwn(normalized, "autoQualityDismissInstallGuide"), false);
    }
});

test("feature count keys are derived from feature toggles only", () => {
    assert.deepEqual(settings.FEATURE_KEYS, [
        "autoQualityEnabled",
        "rewardAutoCollectEnabled",
        "skipControlEnabled",
        "volumeWheelEnabled",
        "volumeTooltipEnabled",
        "playerZoomEnabled",
        "ambientEnabled",
        "videoBrightnessEnabled",
        "hideLiveBadgeEnabled",
        "playerClipHidden",
        "playerPipHidden",
        "videoScreenshotEnabled",
        "videoRecorderEnabled",
        "liveStartTimeEnabled",
        "offlineLiveReloadEnabled",
        "playbackErrorReloadEnabled",
        "liveAutoWideScreenEnabled",
        "vodAutoWideScreenEnabled",
        "audioCompressorEnabled",
        "vodBroadcastClockEnabled",
        "vodLiveResumeEnabled",
        "vodShareTimeEnabled",
        "timeMachineLagLabelEnabled",
        "streamInfoEnabled",
        "adblockPopupEnabled",
        "headerStudioHidden",
        "headerCheeseHidden",
        "headerNotificationHidden",
        "resourceMonitorButtonEnabled",
        "adVideoEnabled",
        "adBannerEnabled",
        "monthlyBroadcastTimeEnabled",
        "channelChatLinkEnabled",
        "liveWatchHistoryEnabled",
        "liveWatchHistoryChatEnabled",
        "liveWatchHistoryDonationEnabled",
        "vodCommentTabsEnabled",
        "vodCommentAutoChaptersEnabled",
        "chatResizeEnabled",
        "chatTimestampEnabled",
        "vodChatTimestampEnabled",
        "vodOwnChatHighlightEnabled",
        "chatWeeklyRankingHidden",
        "chatDonationMessagesHidden",
        "chatNicknameHidden",
        "chatWelcomeMessageRemovalEnabled",
        "chatInputAutoHideEnabled",
        "chatKeywordFilterEnabled",
        "chatToolsShowBlindEnabled",
        "chatToolsModeratorBoxEnabled",
        "vodChatCollectionEnabled",
        "videoSearchEnabled",
        "categoryToolsEnabled",
        "globalLiveCountEnabled",
        "titleTooltipEnabled",
        "sidebarResizeEnabled",
        "sidebarCheeseFarmHidden",
        "sidebarPopularCategoriesHidden",
        "sidebarUpcomingScheduleHidden",
        "sidebarPartnerStreamersHidden",
        "sidebarServiceLinksHidden",
        "followingOfflineHidden",
        "followingPinEnabled",
        "followingTitleHistoryEnabled",
        "followingListStateEnabled",
        "followingRefreshEnabled",
        "followingFoldersEnabled",
        "liveStartNotificationsEnabled",
        "liveStartAutoOpenEnabled",
        "liveStartButtonEnabled",
        "liveMultiviewEnabled",
        "vodMultiviewEnabled",
        "chatMultiviewEnabled",
        "followingPreviewTooltipEnabled",
        "screenShortcutsEnabled",
        "holdSpeedEnabled",
        "livePlaybackRateLockEnabled",
        "playbackSpeedShortcutsEnabled",
    ]);
});

test("panel resize defaults on for empty and legacy settings and keeps independent explicit opt-outs", () => {
    for (const raw of [{}, { chatToolsEnabled: false, followingPinEnabled: false, vodCommentTabsEnabled: false }]) {
        const normalized = settings.normalizeOptions(raw);
        assert.equal(normalized.chatResizeEnabled, true);
        assert.equal(normalized.sidebarResizeEnabled, true);
    }
    for (const chat of [false, true]) {
        for (const sidebar of [false, true]) {
            const normalized = settings.normalizeOptions({ chatResizeEnabled: chat, sidebarResizeEnabled: sidebar });
            assert.equal(normalized.chatResizeEnabled, chat);
            assert.equal(normalized.sidebarResizeEnabled, sidebar);
        }
    }
});

test("panel placement and list heights accept only declared choices and bounded values", () => {
    for (const chatPosition of ["right", "left"]) {
        assert.equal(settings.normalizeOptions({ chatPosition }).chatPosition, chatPosition);
    }
    for (const sidebarPosition of ["left", "right"]) {
        assert.equal(settings.normalizeOptions({ sidebarPosition }).sidebarPosition, sidebarPosition);
    }
    for (const invalid of [undefined, null, "", "top", "LEFT", 1, true]) {
        const normalized = settings.normalizeOptions({ chatPosition: invalid, sidebarPosition: invalid });
        assert.equal(normalized.chatPosition, "right");
        assert.equal(normalized.sidebarPosition, "left");
    }
    assert.equal(settings.normalizeOptions({ chatToolsModeratorBoxHeight: 100 }).chatToolsModeratorBoxHeight, 240);
    assert.equal(settings.normalizeOptions({ chatToolsModeratorBoxHeight: 9999 }).chatToolsModeratorBoxHeight, 720);
    assert.equal(settings.normalizeOptions({ chatToolsModeratorBoxHeight: "x" }).chatToolsModeratorBoxHeight, 420);
    assert.equal(settings.normalizeOptions({ followingListMaxRows: -3 }).followingListMaxRows, 0);
    assert.equal(settings.normalizeOptions({ followingListMaxRows: "12" }).followingListMaxRows, 12);
    assert.equal(settings.normalizeOptions({ followingListMaxRows: 500 }).followingListMaxRows, 30);
    // Existing users keep the native layout until they opt in.
    const legacy = settings.normalizeOptions({ chatResizeEnabled: false, followingPinEnabled: true });
    assert.equal(legacy.chatPosition, "right");
    assert.equal(legacy.sidebarPosition, "left");
    assert.equal(legacy.followingFoldersEnabled, false);
    assert.equal(legacy.chatMultiviewEnabled, false);
});

test("preferred quality accepts only supported choices and retains the existing default", () => {
    for (const quality of ["1080p", "720p", "480p"]) {
        assert.equal(settings.normalizeOptions({ autoQualityPreferred: quality }).autoQualityPreferred, quality);
    }
    for (const quality of [undefined, null, "auto", "1440p", 720]) {
        assert.equal(settings.normalizeOptions({ autoQualityPreferred: quality }).autoQualityPreferred, "1080p");
    }
});

test("normalizeOptions preserves boolean parsing and integer bounds", () => {
    const normalized = settings.normalizeOptions({
        autoQualityEnabled: "false",
        skipSeconds: -1,
        skipWheelStep: 999,
        skipWheelShiftStep: "2.4",
        volumeWheelStep: 999,
        audioCompressorThreshold: -999,
        audioCompressorRatio: 99,
        audioCompressorAttack: 0.12345,
        audioCompressorMakeupGain: 99,
        monthlyBroadcastTimeMaxCalendarPages: 9999,
        videoSearchCommentDelayMs: -2,
        chatToolsMaxModeratorMessages: 9999,
        categoryToolsFollowerFilterPreset1: "50000000",
        categoryToolsDurationFilterPreset1: "0",
        categoryToolsDurationFilterPreset6: "999",
        categoryToolsFollowerFetchConcurrency: "0",
        followingPreviewVolumePercent: 200,
        playbackSpeedHalfKeyCode: "KeyQ",
        playbackSpeedDoubleKeyCode: "KeyW",
    });

    assert.equal(normalized.autoQualityEnabled, false);
    assert.equal(normalized.skipSeconds, settings.DEFAULT_SKIP_SECONDS);
    assert.equal(normalized.skipWheelStep, 60);
    assert.equal(normalized.skipWheelShiftStep, 2);
    assert.equal(normalized.volumeWheelStep, 50);
    assert.equal(normalized.audioCompressorThreshold, -60);
    assert.equal(normalized.audioCompressorRatio, 20);
    assert.equal(normalized.audioCompressorAttack, 0.123);
    assert.equal(normalized.audioCompressorMakeupGain, 3);
    assert.equal(normalized.monthlyBroadcastTimeMaxCalendarPages, settings.MONTHLY_CALENDAR_MAX_PAGES);
    assert.equal(normalized.videoSearchCommentDelayMs, 0);
    assert.equal(normalized.chatToolsMaxModeratorMessages, settings.CHAT_TOOLS_MAX_MODERATOR_MESSAGES);
    assert.equal(normalized.categoryToolsFollowerFilterPreset1, 10000000);
    assert.equal(normalized.categoryToolsDurationFilterPreset1, 1);
    assert.equal(normalized.categoryToolsDurationFilterPreset6, 168);
    assert.equal(normalized.categoryToolsFollowerFetchConcurrency, 1);
    assert.equal(normalized.followingPreviewVolumePercent, 100);
    assert.equal(normalized.playbackSpeedHalfKeyCode, "KeyQ");
    assert.equal(normalized.playbackSpeedDoubleKeyCode, "KeyW");
    assert.equal(settings.normalizeOptions({ followingPreviewVolumePercent: 0 }).followingPreviewVolumePercent, 1);
});

test("playback speed shortcut codes reject reserved, invalid, and duplicate keys", () => {
    assert.equal(settings.isPlaybackSpeedShortcutCode("KeyQ"), true);
    assert.equal(settings.isPlaybackSpeedShortcutCode("BracketLeft"), true);
    for (const code of [
        "Space",
        "KeyC",
        "KeyF",
        "KeyJ",
        "KeyK",
        "KeyL",
        "KeyM",
        "KeyT",
        "ArrowLeft",
        "ArrowRight",
        "Comma",
        "Period",
    ]) {
        assert.equal(settings.isPlaybackSpeedShortcutCode(code), false, `${code} must stay reserved`);
    }

    const invalid = settings.normalizeOptions({
        playbackSpeedHalfKeyCode: " KeyM ",
        playbackSpeedDoubleKeyCode: "Unidentified",
    });
    const previousSubtitleKey = settings.normalizeOptions({ playbackSpeedHalfKeyCode: "KeyC" });
    assert.equal(previousSubtitleKey.playbackSpeedHalfKeyCode, settings.DEFAULT_PLAYBACK_SPEED_HALF_KEY_CODE);
    assert.equal(invalid.playbackSpeedHalfKeyCode, settings.DEFAULT_PLAYBACK_SPEED_HALF_KEY_CODE);
    assert.equal(invalid.playbackSpeedDoubleKeyCode, settings.DEFAULT_PLAYBACK_SPEED_DOUBLE_KEY_CODE);

    const duplicate = settings.normalizeOptions({
        playbackSpeedHalfKeyCode: "KeyQ",
        playbackSpeedDoubleKeyCode: "KeyQ",
    });
    assert.equal(duplicate.playbackSpeedHalfKeyCode, settings.DEFAULT_PLAYBACK_SPEED_HALF_KEY_CODE);
    assert.equal(duplicate.playbackSpeedDoubleKeyCode, settings.DEFAULT_PLAYBACK_SPEED_DOUBLE_KEY_CODE);
    assert.equal(settings.getPlaybackSpeedShortcutLabel("BracketLeft"), "[");
    assert.equal(settings.getPlaybackSpeedShortcutLabel("Numpad7"), "Num 7");
});

test("removed chat tools master toggle migrates its previous disabled and enabled states", () => {
    const previouslyDisabled = settings.normalizeOptions({
        chatToolsEnabled: false,
        chatToolsShowBlindEnabled: true,
        chatToolsModeratorBoxEnabled: true,
    });
    const previouslyEnabled = settings.normalizeOptions({
        chatToolsEnabled: true,
        chatToolsShowBlindEnabled: true,
        chatToolsModeratorBoxEnabled: true,
    });

    assert.equal(settings.OPTION_KEYS.includes("chatToolsEnabled"), false);
    assert.equal(previouslyDisabled.chatToolsShowBlindEnabled, false);
    assert.equal(previouslyDisabled.chatToolsModeratorBoxEnabled, false);
    assert.equal(previouslyEnabled.chatToolsShowBlindEnabled, true);
    assert.equal(previouslyEnabled.chatToolsModeratorBoxEnabled, true);
});

function createSettingsWorker(sync, events) {
    const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
    const queues = new Map();
    const locks = {
        request(name, callback) {
            const pending = (queues.get(name) || Promise.resolve()).then(callback);
            queues.set(
                name,
                pending.catch(() => {})
            );
            return pending;
        },
    };
    const area = (data) => ({
        get(keys, callback) {
            const names =
                keys === null || keys === undefined
                    ? Object.keys(data)
                    : typeof keys === "object" && !Array.isArray(keys)
                      ? Object.keys(keys)
                      : [].concat(keys);
            const values = typeof keys === "object" && keys && !Array.isArray(keys) ? { ...keys } : {};
            for (const key of names) if (Object.hasOwn(data, key)) values[key] = structuredClone(data[key]);
            setImmediate(() => callback(values));
        },
        set(values, callback) {
            setImmediate(() => {
                Object.assign(data, structuredClone(values));
                callback?.();
            });
        },
        remove(keys, callback) {
            setImmediate(() => {
                for (const key of [].concat(keys)) delete data[key];
                callback?.();
            });
        },
    });
    let installed;
    const stored = { ...sync };
    const chrome = {
        runtime: {
            id: "fixture-extension",
            getURL: (file) => `chrome-extension://fixture-extension/${file}`,
            getManifest: () => ({ version: "1.4.4" }),
            lastError: undefined,
            onInstalled: { addListener: (listener) => (installed = listener) },
            onMessage: { addListener() {} },
        },
        storage: { onChanged: { addListener() {} }, sync: area(stored), local: area({}) },
    };
    if (events) {
        chrome.storage.onChanged = events.global;
        chrome.storage.local.onChanged = events.local;
        chrome.storage.sync.onChanged = events.sync;
        chrome.alarms = { onAlarm: storageEvent(), async get() {}, async clear() {}, async create() {} };
        chrome.permissions = { contains: async () => false };
    }
    const context = vm.createContext({ chrome, navigator: { locks }, URL, console, setTimeout, clearTimeout });
    context.importScripts = (...files) =>
        files.forEach((file) => vm.runInContext(read(file), context, { filename: file }));
    vm.runInContext(read("background.js"), context, { filename: "background.js" });
    return {
        stored,
        context,
        install: (details) => installed(details),
        openExtensionPage() {
            const page = vm.createContext({
                chrome,
                navigator: { locks },
                location: { protocol: "chrome-extension:" },
            });
            vm.runInContext(read("shared/settings.js"), page, { filename: "shared/settings.js" });
            page.CheeseSpannerSettings.getOptions(() => {});
        },
    };
}

async function settleStorage() {
    for (let index = 0; index < 40; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("worker update keeps the chat tool choices of the removed master toggle", async () => {
    for (const [legacyEnabled, moderatorBox] of [
        [true, true],
        [false, false],
    ]) {
        const worker = createSettingsWorker({ chatToolsEnabled: legacyEnabled });
        worker.install({ reason: "update", previousVersion: "1.2.3" });
        await settleStorage();
        assert.equal(worker.stored.chatToolsModeratorBoxEnabled, moderatorBox);
        assert.equal(worker.stored.chatToolsShowBlindEnabled, false);
        assert.equal(settings.normalizeOptions(worker.stored).chatToolsModeratorBoxEnabled, moderatorBox);

        // The extension page later retires the legacy key without changing what the worker stored.
        worker.openExtensionPage();
        await settleStorage();
        assert.equal(Object.hasOwn(worker.stored, "chatToolsEnabled"), false);
        assert.equal(worker.stored.chatToolsModeratorBoxEnabled, moderatorBox);
        assert.equal(worker.stored.chatToolsShowBlindEnabled, false);
    }
});

// A content-script document with one sync area whose reads finish only when the test says so.
function createOptionsReader(stored, logger = console) {
    const reads = [];
    const listeners = [];
    let lastError;
    const chrome = {
        runtime: {
            get lastError() {
                return lastError;
            },
        },
        storage: {
            onChanged: { addListener: (listener) => listeners.push(listener) },
            sync: {
                get(keys, callback) {
                    reads.push((error) => {
                        const snapshot = Object.fromEntries(
                            keys.filter((key) => key in stored).map((key) => [key, stored[key]])
                        );
                        lastError = error ? { message: error } : undefined;
                        callback(error ? undefined : snapshot);
                        lastError = undefined;
                    });
                },
                set() {},
                remove() {},
            },
        },
    };
    const context = vm.createContext({ chrome, console: logger });
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "shared", "settings.js"), "utf8"), context);
    return {
        settings: context.CheeseSpannerSettings,
        reads,
        change(values) {
            const changes = {};
            for (const [key, newValue] of Object.entries(values)) {
                changes[key] = { oldValue: stored[key], newValue };
                stored[key] = newValue;
            }
            for (const listener of listeners) listener(changes, "sync");
        },
    };
}

function storageEvent() {
    const listeners = new Set();
    return {
        listeners,
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
        emit: (...args) => listeners.forEach((fn) => fn(...args)),
    };
}

test("option recovery keeps earlier readers, rejects only the failed registration and uses the latest OFF", () => {
    const runtime = {},
        onChanged = storageEvent(),
        reads = [],
        delivered = [];
    let reject = false;
    const sync = {
        onChanged,
        get(_keys, cb) {
            if (reject) throw new Error("sync failure");
            reads.push(cb);
        },
    };
    const context = vm.createContext({ chrome: { runtime, storage: { sync } } });
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../shared/settings.js"), "utf8"), context);
    const { getOptions, retryPendingOptions } = context.CheeseSpannerSettings;
    const receive = (name) => (options) =>
        delivered.push([name, options.followingFoldersEnabled, options.volumeTooltipEnabled]);
    retryPendingOptions();
    assert.equal(reads.length, 0);
    getOptions(receive("folders"));
    getOptions(receive("tooltip"));
    runtime.lastError = { message: "unavailable" };
    reads[0]({});
    delete runtime.lastError;
    assert.deepEqual(delivered, []);
    reject = true;
    assert.throws(() => getOptions(receive("rejected")), /sync failure/);
    reject = false;
    retryPendingOptions();
    retryPendingOptions();
    assert.equal(reads.length, 2);
    onChanged.emit({ followingFoldersEnabled: { newValue: false } });
    reads[1]({ followingFoldersEnabled: true, volumeTooltipEnabled: false });
    assert.deepEqual(delivered, [
        ["folders", false, false],
        ["tooltip", false, false],
    ]);
    retryPendingOptions();
    assert.equal(reads.length, 2);
    assert.equal(onChanged.listeners.size, 1);
});

test("the worker registers only area events at startup and keeps local history invalidation separate from options", async () => {
    const events = { global: storageEvent(), local: storageEvent(), sync: storageEvent() };
    const worker = createSettingsWorker({ followingTitleHistoryEnabled: false }, events);
    const read = (source) => vm.runInContext(source, worker.context);
    assert.equal(events.global.listeners.size, 0);
    assert.ok(events.local.listeners.size > 0);
    assert.ok(events.sync.listeners.size > 0);
    read("watchHistoryBase = { updatedAt: 12 }");
    const changes = { betterChzzkLiveWatchHistory: { newValue: { updatedAt: 13 } } };
    events.sync.emit(changes);
    assert.equal(read("watchHistoryBase.updatedAt"), 12);
    events.local.emit(changes);
    assert.equal(read("watchHistoryBase"), null);
    await settleStorage();
});

for (const mode of ["both", "scoped", "global"]) {
    test(`storage listeners use the requested area, preserve pending options and unsubscribe (${mode})`, () => {
        const globalEvent = storageEvent(),
            sync = storageEvent(),
            local = storageEvent();
        let finishRead;
        const storage = {
            onChanged: mode === "scoped" ? undefined : globalEvent,
            sync: {
                onChanged: mode === "global" ? undefined : sync,
                get(_keys, callback) {
                    finishRead = callback;
                },
            },
            local: { onChanged: mode === "global" ? undefined : local },
        };
        const context = vm.createContext({ chrome: { storage }, console });
        for (const file of ["settings.js", ...dataScripts.map((file) => file.slice("shared/".length))])
            vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "shared", file), "utf8"), context);
        const { getOptions, addOptionsChangeListener } = context.CheeseSpannerSettings;
        const { startStorageChangeListener } = context.CheeseSpanner.utils;
        const values = [],
            updates = [],
            calls = [];
        getOptions((options) => values.push(options.skipSeconds));
        const stopOptions = addOptionsChangeListener((options) => updates.push(options.skipSeconds));
        const stops = ["local", "sync"].map((area) =>
            startStorageChangeListener(
                (changes, source) => calls.push([area, source, changes.skipSeconds.newValue]),
                area
            )
        );
        const fire = (area, value) => {
            const changes = { skipSeconds: { newValue: value } };
            storage[area].onChanged?.emit(changes);
            storage.onChanged?.emit(changes, area);
        };
        assert.deepEqual(
            [globalEvent.listeners.size, local.listeners.size, sync.listeners.size],
            mode === "global" ? [3, 0, 0] : [0, 1, 2]
        );
        fire("sync", 13);
        fire("local", 9);
        finishRead({ skipSeconds: 4 });
        assert.deepEqual(values, [13]);
        fire("local", 17);
        fire("sync", 11);
        for (const stop of stops) stop();
        stopOptions();
        fire("local", 21);
        fire("sync", 22);
        assert.deepEqual(calls, [
            ["sync", "sync", 13],
            ["local", "local", 9],
            ["local", "local", 17],
            ["sync", "sync", 11],
        ]);
        assert.deepEqual(updates, [13, 11]);
        assert.deepEqual(
            [globalEvent.listeners.size, local.listeners.size, sync.listeners.size],
            mode === "global" ? [1, 0, 0] : [0, 0, 1]
        );
    });
}

test("a feature that subscribes while the first read is pending still receives the stored choices", () => {
    const reader = createOptionsReader({
        categoryToolsEnabled: false,
        rewardAutoCollectEnabled: false,
        skipSeconds: 17,
    });
    const first = [];
    reader.settings.getOptions((options) => first.push(options));
    // Another option changes before the first read answers; it carries only its own key.
    reader.change({ skipSeconds: 20 });
    const late = [];
    const lateChanges = [];
    reader.settings.getOptions((options) => late.push(options));
    reader.settings.addOptionsChangeListener((options) => lateChanges.push(options));
    assert.equal(late.length, 0, "a late subscriber waits for the read instead of taking defaults");
    assert.equal(lateChanges.length, 0, "a partial change is not announced as the stored choices");
    assert.equal(reader.reads.length, 1);
    reader.reads[0]();
    for (const options of [first[0], late[0], lateChanges.at(-1)]) {
        assert.equal(options.categoryToolsEnabled, false);
        assert.equal(options.rewardAutoCollectEnabled, false);
        assert.equal(options.skipSeconds, 20, "the change made during the read wins");
    }
    // Later changes keep the loaded choices.
    reader.change({ skipSeconds: 25 });
    assert.equal(lateChanges.at(-1).categoryToolsEnabled, false);
    assert.equal(lateChanges.at(-1).skipSeconds, 25);
});

test("a feature bound during the first read is applied once, while a change-only listener still hears the change", () => {
    const reader = createOptionsReader({ rewardAutoCollectEnabled: false, skipSeconds: 17 });
    const applied = [];
    const applyOptions = (options) => applied.push(options.skipSeconds);
    // content.js bindFeatureOptions registers the same function for the first read and for changes.
    reader.settings.getOptions(applyOptions);
    reader.settings.addOptionsChangeListener(applyOptions);
    const changeOnly = [];
    reader.settings.addOptionsChangeListener((options) => changeOnly.push(options.skipSeconds));
    const lateListener = [];
    reader.settings.getOptions(() => {
        // A consumer that subscribes inside its first callback already holds the loaded choices.
        reader.settings.addOptionsChangeListener((options) => lateListener.push(options.skipSeconds));
    });
    reader.change({ skipSeconds: 20 });
    reader.reads[0]();
    assert.deepEqual(applied, [20], "the feature initializes once");
    assert.deepEqual(changeOnly, [20], "a change-only listener receives the change once");
    assert.deepEqual(lateListener, []);
    reader.change({ skipSeconds: 25 });
    assert.deepEqual(applied, [20, 25]);
    assert.deepEqual(changeOnly, [20, 25]);
    assert.deepEqual(lateListener, [25]);
});

test("a failed options read never hands defaults over the user's OFF choices and reads again", () => {
    const reader = createOptionsReader({ categoryToolsEnabled: false, rewardAutoCollectEnabled: false });
    const received = [];
    const changes = [];
    reader.settings.getOptions((options) => received.push(options));
    reader.settings.addOptionsChangeListener((options) => changes.push(options));
    reader.reads[0]("IO error");
    assert.equal(received.length, 0, "the failed read gives no default options");
    // Any later option change only triggers a fresh read; it is not a loaded snapshot.
    reader.change({ skipSeconds: 12 });
    assert.equal(changes.length, 0);
    assert.equal(reader.reads.length, 2);
    reader.reads[1]();
    assert.equal(received.length, 1);
    assert.equal(received[0].categoryToolsEnabled, false);
    assert.equal(received[0].rewardAutoCollectEnabled, false);
    assert.equal(received[0].skipSeconds, 12);
    // A failure with no change waiting is retried by the next subscriber.
    const other = createOptionsReader({ rewardAutoCollectEnabled: false });
    const later = [];
    other.settings.getOptions(() => {});
    other.reads[0]("IO error");
    other.settings.getOptions((options) => later.push(options));
    assert.equal(other.reads.length, 2);
    other.reads[1]();
    assert.equal(later[0].rewardAutoCollectEnabled, false);
});

test("options.html data-option keys match the settings keys", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "options.html"), "utf8");
    const dataOptionKeys = Array.from(html.matchAll(/data-option="([^"]+)"/g), (match) => match[1]);
    const uniqueDataOptionKeys = Array.from(new Set(dataOptionKeys));

    assert.equal(dataOptionKeys.length, uniqueDataOptionKeys.length);
    assert.deepEqual(uniqueDataOptionKeys.sort(), [...settings.OPTION_KEYS].sort());
});

test("speed reset key is customizable and all key pairs reject collisions", () => {
    assert.equal(settings.normalizeOptions({ playbackSpeedResetKeyCode: "KeyR" }).playbackSpeedResetKeyCode, "KeyR");
    assert.equal(
        settings.normalizeOptions({ playbackSpeedResetKeyCode: "KeyC" }).playbackSpeedResetKeyCode,
        "Backslash"
    );
    const keys = ["playbackSpeedHalfKeyCode", "playbackSpeedDoubleKeyCode", "playbackSpeedResetKeyCode"];
    for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) {
            const options = settings.normalizeOptions({ [keys[i]]: "KeyQ", [keys[j]]: "KeyQ" });
            assert.deepEqual(
                keys.map((key) => options[key]),
                ["BracketLeft", "BracketRight", "Backslash"]
            );
        }
    }
    const legacy = settings.normalizeOptions({ playbackSpeedHalfKeyCode: "KeyQ", playbackSpeedDoubleKeyCode: "KeyW" });
    assert.deepEqual(
        keys.map((key) => legacy[key]),
        ["KeyQ", "KeyW", "Backslash"]
    );
    const legacyConflict = settings.normalizeOptions({ playbackSpeedHalfKeyCode: "Backslash" });
    assert.deepEqual(
        keys.map((key) => legacyConflict[key]),
        ["BracketLeft", "BracketRight", "Backslash"]
    );
});

test("chat phrase conditions preserve legacy contains behavior and independent per-phrase choices", () => {
    const options = {
        chatKeywordFilterWords: "ABC\n가\n[공지].*",
        chatKeywordFilterExactWords: "abc\n가\n삭제한 문구",
    };
    assert.deepEqual(settings.getChatKeywordFilterRules(options), [
        { phrase: "ABC", matchMode: "contains" },
        { phrase: "가", matchMode: "contains" },
        { phrase: "[공지].*", matchMode: "contains" },
    ]);
    assert.ok(
        settings
            .getChatKeywordFilterRules({ ...options, chatKeywordFilterMatchMode: "exact" })
            .every((rule) => rule.matchMode === "exact")
    );
    assert.deepEqual(
        settings.getChatKeywordFilterRules({
            ...options,
            chatKeywordFilterApplyMode: "individual",
            chatKeywordFilterMatchMode: "exact",
        }),
        [
            { phrase: "ABC", matchMode: "exact" },
            { phrase: "가", matchMode: "exact" },
            { phrase: "[공지].*", matchMode: "contains" },
        ]
    );
    const invalid = settings.normalizeOptions({
        chatKeywordFilterApplyMode: "wrong",
        chatKeywordFilterMatchMode: "regex",
        chatKeywordFilterExactWords: "가".repeat(101),
    });
    assert.equal(invalid.chatKeywordFilterApplyMode, "all");
    assert.equal(invalid.chatKeywordFilterMatchMode, "contains");
    assert.equal(invalid.chatKeywordFilterExactWords, "");
});

test("chat phrases normalize literal lines without broadening oversized input", () => {
    assert.equal(settings.normalizeOptions().chatKeywordFilterEnabled, true);
    assert.equal(settings.normalizeOptions({ chatKeywordFilterEnabled: false }).chatKeywordFilterEnabled, false);
    assert.equal(
        settings.normalizeOptions({ chatKeywordFilterWords: "  스포  \r\nSPOILER\nspoiler\n\n[공지].*\n가\n가" })
            .chatKeywordFilterWords,
        "스포\nSPOILER\n[공지].*\n가"
    );
    for (const value of [
        null,
        ["스포"],
        "\u0001".repeat(99),
        "\ud800",
        "가".repeat(101),
        Array.from({ length: 51 }, (_, i) => `문구${i}`).join("\n"),
        " ".repeat(2001),
    ]) {
        assert.equal(settings.normalizeChatKeywordFilterWords(value), null);
        assert.equal(settings.normalizeOptions({ chatKeywordFilterWords: value }).chatKeywordFilterWords, "");
    }
    const largest = Array.from({ length: 19 }, (_, i) => `${i}${"가".repeat(98)}`).join("\n");
    assert.equal(settings.normalizeOptions({ chatKeywordFilterWords: largest }).chatKeywordFilterWords, largest);
    assert.ok(Buffer.byteLength(JSON.stringify({ chatKeywordFilterWords: largest }), "utf8") < 8192);
    assert.equal(settings.normalizeOptions({ chatKeywordFilterWords: " \n\r\n" }).chatKeywordFilterWords, "");
});

test("video brightness, compressor max volume and chat input auto-hide normalize declared ranges", () => {
    assert.equal(settings.normalizeOptions().videoBrightnessEnabled, false);
    assert.equal(settings.normalizeOptions().videoBrightnessLevel, 100);
    assert.equal(settings.normalizeOptions({ videoBrightnessLevel: "135" }).videoBrightnessLevel, 135);
    assert.equal(settings.normalizeOptions({ videoBrightnessLevel: 20 }).videoBrightnessLevel, 50);
    assert.equal(settings.normalizeOptions({ videoBrightnessLevel: 999 }).videoBrightnessLevel, 200);
    assert.equal(settings.normalizeOptions({ videoBrightnessLevel: "bad" }).videoBrightnessLevel, 100);

    assert.equal(settings.normalizeOptions().audioCompressorMaxVolume, 100);
    for (const valid of [100, 150, 200, 250, 300, "200"]) {
        assert.equal(
            settings.normalizeOptions({ audioCompressorMaxVolume: valid }).audioCompressorMaxVolume,
            Number(valid)
        );
    }
    assert.equal(settings.normalizeOptions({ audioCompressorMaxVolume: 50 }).audioCompressorMaxVolume, 100);
    assert.equal(settings.normalizeOptions({ audioCompressorMaxVolume: 500 }).audioCompressorMaxVolume, 300);
    assert.equal(settings.normalizeOptions({ audioCompressorMaxVolume: 130 }).audioCompressorMaxVolume, 150);

    assert.equal(settings.normalizeOptions().chatInputAutoHideEnabled, false);
    assert.equal(settings.normalizeOptions({ chatInputAutoHideEnabled: true }).chatInputAutoHideEnabled, true);
});

test("a throwing feature cannot block first delivery, pending changes or later OFF choices", async () => {
    const warnings = [],
        calls = [];
    const reader = createOptionsReader({ followingFoldersEnabled: true }, { warn: (...args) => warnings.push(args) });
    const settings = reader.settings;
    function fail() {
        throw new Error("sensitive fixture data");
    }
    settings.getOptions(fail);
    settings.addOptionsChangeListener(fail);
    const handle = (options) => calls.push(["feature", options.followingFoldersEnabled]);
    settings.getOptions(handle);
    settings.addOptionsChangeListener(handle);
    settings.addOptionsChangeListener(async () => {
        throw new Error("sensitive fixture data");
    });
    settings.addOptionsChangeListener((options) => calls.push(["later", options.followingFoldersEnabled]));
    reader.change({ skipSeconds: 15 });
    reader.reads[0]();
    settings.getOptions(fail);
    reader.change({ followingFoldersEnabled: false });
    await new Promise(setImmediate);
    assert.deepEqual(calls, [
        ["feature", true],
        ["later", true],
        ["feature", false],
        ["later", false],
    ]);
    assert.equal(reader.reads.length, 1);
    assert.equal(warnings.length, 5);
    for (const args of warnings) assert.deepEqual(args, ["[Cheese Spanner] 기능 설정 적용 실패"]);
});

test("a listener retired during notification is skipped without replaying a newly added listener", () => {
    const reader = createOptionsReader({ skipSeconds: 15 });
    const settings = reader.settings;
    settings.getOptions(() => {});
    reader.reads[0]();
    const calls = [];
    const late = () => calls.push("late");
    settings.addOptionsChangeListener(() => {
        remove();
        settings.addOptionsChangeListener(late);
    });
    const remove = settings.addOptionsChangeListener(() => calls.push("retired"));
    reader.change({ skipSeconds: 20 });
    assert.deepEqual(calls, []);
    reader.change({ skipSeconds: 25 });
    assert.deepEqual(calls, ["late"]);
});

test("a retired registration cannot deliver to or remove a replacement using the same handler", () => {
    const reader = createOptionsReader({ skipSeconds: 15 });
    const { getOptions, addOptionsChangeListener } = reader.settings;
    const values = [];
    const record = (options) => values.push(options.skipSeconds);
    let replaced = false;
    addOptionsChangeListener(() => {
        if (replaced) return;
        replaced = true;
        stop();
        addOptionsChangeListener(record);
    });
    const stop = addOptionsChangeListener(record);
    getOptions(() => {});
    reader.change({ skipSeconds: 20 });
    reader.reads[0]();
    assert.deepEqual(values, []);
    stop();
    reader.change({ skipSeconds: 25 });
    assert.deepEqual(values, [25]);
});
