const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const {
    createFakeChrome,
    dispatchTrusted,
    evalRepoScript,
    waitForAsyncCallbacks,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const LAYER_ID = "cheese-spanner-vod-live-resume-layer";
const PIN_ID = "cheese-spanner-vod-live-resume-pin";
const STYLE_ID = "cheese-spanner-vod-live-resume-style";
const CONSUMED_PREFIX = "cheese-spanner:vod-live-resume-consumed:";
const CHANNEL_ID = "0123456789abcdef0123456789abcdef";
const OPEN_TEXT = "2026-12-10 19:00:00";
const OPEN_MS = Date.parse("2026-12-10T19:00:00+09:00");
const SPLIT_SECONDS = 17 * 60 * 60;
const SPLIT_MS = SPLIT_SECONDS * 1000;

const openDoms = new Set();
test.afterEach(() => {
    for (const dom of openDoms) {
        for (const listener of [...(dom.window.chrome?.testState?.storageChangeListeners || [])]) {
            listener(
                {
                    vodLiveResumeEnabled: { oldValue: true, newValue: false },
                    vodBroadcastClockEnabled: { oldValue: true, newValue: false },
                },
                "sync"
            );
        }
        dom.window.close();
    }
    openDoms.clear();
});

function loadModel(t) {
    const dom = new JSDOM("<!doctype html><body></body>", {
        url: "https://chzzk.naver.com/video/1001",
        runScripts: "outside-only",
    });
    t.after(() => dom.window.close());
    evalRepoScript(dom, "shared", "data.js");
    evalRepoScript(dom, "shared", "vodTimeline.js");
    evalRepoScript(dom, "shared", "vodLiveResumeModel.js");
    return dom.window.CheeseSpanner.vodLiveResumeModel;
}

function makeHistoryEntry({
    id = "live:9001",
    channelId = CHANNEL_ID,
    liveId = "9001",
    liveOpenDate = OPEN_TEXT,
    replayVideoNo = "",
    startOffsetSec = 600,
    cutoffOffsetSec = 3600,
    watchedRanges = null,
    legacy = false,
} = {}) {
    const enteredAt = OPEN_MS + startOffsetSec * 1000;
    const leftAt = OPEN_MS + cutoffOffsetSec * 1000;
    if (legacy) {
        return {
            id,
            channelId,
            liveId,
            liveOpenDate,
            replayVideoNo,
            watchedSeconds: Math.max(60, cutoffOffsetSec - startOffsetSec),
            firstWatchedAt: enteredAt,
            lastWatchedAt: leftAt,
        };
    }
    return {
        id,
        channelId,
        liveId,
        liveOpenDate,
        replayVideoNo,
        watchedSeconds: Math.max(60, cutoffOffsetSec - startOffsetSec),
        firstWatchedAt: enteredAt,
        lastWatchedAt: leftAt,
        sessionDetails: [
            {
                id: "session-1",
                enteredAt,
                leftAt,
                watchedSeconds: Math.max(60, cutoffOffsetSec - startOffsetSec),
                watchedRanges: watchedRanges ?? [{ startAt: enteredAt, endAt: leftAt }],
                closed: true,
            },
        ],
    };
}

function makeReplayDetail({
    videoNo = "1001",
    channelId = CHANNEL_ID,
    videoType = "REPLAY",
    liveOpenDate = OPEN_TEXT,
    duration = 4 * 3600,
    liveId = "",
    nextVideo = undefined,
} = {}) {
    return {
        videoNo,
        videoType,
        videoTitle: "테스트 다시보기",
        channel: { channelId, channelName: "테스트 채널" },
        liveOpenDate,
        duration,
        ...(liveId ? { liveId } : {}),
        ...(nextVideo ? { nextVideo } : {}),
    };
}

function rect(width, height, left, top) {
    return () => ({ width, height, left, top, right: left + width, bottom: top + height });
}

async function createRuntimeFixture({
    videoNo = "1001",
    detail = makeReplayDetail({ videoNo }),
    watchHistory = [makeHistoryEntry()],
    extraLocal = {},
    syncOptions = {},
    initialTime = 0,
    mediaDuration = 4 * 3600,
    playerClasses = "pzp-pc pzp-pc--controls pzp-pc--seekable",
    incognito = false,
    withBroadcastClock = false,
    withChapterControls = false,
    fetchDetail = null,
} = {}) {
    const chrome = createFakeChrome({
        local: {
            betterChzzkLiveWatchHistory: { entries: watchHistory },
            ...extraLocal,
        },
        sync: {
            vodLiveResumeEnabled: true,
            vodBroadcastClockEnabled: withBroadcastClock,
            liveWatchHistoryEnabled: true,
            ...syncOptions,
        },
    });
    if (incognito) chrome.extension = { inIncognitoContext: true };

    const dom = new JSDOM(
        [
            "<!doctype html><body><main>",
            `<div id="player_layout"><div class="${playerClasses}">`,
            '<video id="video" src="blob:https://chzzk.naver.com/vod-1"></video>',
            '<div class="pzp-pc__bottom">',
            '<div class="pzp-pc__progress-slider" data-bcvc-chapter-slider=""><div class="pzp-ui-slider__wrap"></div></div>',
            withChapterControls ? '<div data-bcvc-chapter-controls=""></div>' : "",
            '<div class="pzp-pc__bottom-buttons"><div class="pzp-pc__bottom-buttons--left"><div class="pzp-vod-time">0:00 / 4:00:00</div></div></div>',
            "</div></div></div>",
            "</main></body>",
        ].join(""),
        {
            url: `https://chzzk.naver.com/video/${videoNo}`,
            runScripts: "outside-only",
            pretendToBeVisual: true,
        }
    );
    openDoms.add(dom);
    dom.window.chrome = chrome;

    const observers = new Set();
    const NativeObserver = dom.window.MutationObserver;
    dom.window.MutationObserver = class extends NativeObserver {
        constructor(callback) {
            super(callback);
            observers.add(this);
        }
    };
    const close = dom.window.close.bind(dom.window);
    dom.window.close = () => {
        for (const observer of observers) observer.disconnect();
        observers.clear();
        close();
    };

    const { document } = dom.window;
    const video = document.getElementById("video");
    const bottom = document.querySelector(".pzp-pc__bottom");
    const slider = document.querySelector(".pzp-pc__progress-slider");
    const track = document.querySelector(".pzp-ui-slider__wrap");

    let currentPosition = initialTime;
    let currentDuration = mediaDuration;
    let currentSrc = "blob:https://chzzk.naver.com/vod-1";
    const seekWrites = [];
    Object.defineProperties(video, {
        currentTime: {
            configurable: true,
            get: () => currentPosition,
            set: (value) => {
                currentPosition = Number(value);
                seekWrites.push(currentPosition);
            },
        },
        duration: { configurable: true, get: () => currentDuration },
        readyState: { configurable: true, get: () => 4 },
        currentSrc: { configurable: true, get: () => currentSrc },
    });
    video.getBoundingClientRect = rect(640, 360, 0, 0);
    bottom.getBoundingClientRect = rect(640, 60, 0, 300);
    slider.getBoundingClientRect = rect(600, 12, 20, 304);
    track.getBoundingClientRect = rect(600, 6, 20, 307);

    const requests = [];
    dom.window.fetch = async (url, options) => {
        const requestedNo = decodeURIComponent(String(url).split("/").pop());
        requests.push({ videoNo: requestedNo, signal: options?.signal });
        const content = fetchDetail ? await fetchDetail(requestedNo, options) : detail;
        return { ok: true, json: async () => ({ code: 200, content }) };
    };

    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "shared", "data.js");
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "shared", "vodTimeline.js");
    evalRepoScript(dom, "shared", "vodLiveResumeModel.js");
    evalRepoScript(dom, "shared", "vodDetailStore.js");
    if (withBroadcastClock) evalRepoScript(dom, "features", "vodBroadcastClock.js");
    evalRepoScript(dom, "features", "vodLiveResume.js");

    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    return {
        chrome,
        dom,
        document,
        video,
        slider,
        requests,
        seekWrites,
        setPosition(seconds) {
            currentPosition = seconds;
        },
        setDuration(seconds) {
            currentDuration = seconds;
        },
        setSrc(src) {
            currentSrc = src;
        },
        navigate(nextPath) {
            dom.window.history.pushState({}, "", nextPath);
            dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
        },
    };
}

test("vodLiveResumeModel computes exact cutoff, lead-in target, and ratio for matching REPLAY", (t) => {
    const model = loadModel(t);
    const pin = model.computeLiveResumePin({
        videoNo: "1001",
        detail: makeReplayDetail({ duration: 4 * 3600 }),
        startInfo: {
            originalStartMs: OPEN_MS,
            segmentStartMs: OPEN_MS,
            linkedVideoNos: [],
            linkedChainIncomplete: false,
        },
        rawHistory: { entries: [makeHistoryEntry({ cutoffOffsetSec: 8070 })] },
    });

    assert.ok(pin);
    assert.equal(pin.videoNo, "1001");
    assert.equal(pin.cutoffSeconds, 8070);
    assert.equal(pin.seekTargetSeconds, 8062);
    assert.equal(pin.hasExactRanges, true);
    assert.ok(Math.abs(pin.ratio - 8070 / (4 * 3600)) < 1e-6);
});

test("vodLiveResumeModel projects 17-hour split VODs onto only the segment containing the cutoff", (t) => {
    const model = loadModel(t);
    const history = { entries: [makeHistoryEntry({ cutoffOffsetSec: SPLIT_SECONDS + 3600 })] };

    const seg1 = model.computeLiveResumePin({
        videoNo: "100",
        detail: makeReplayDetail({ videoNo: "100", duration: SPLIT_SECONDS }),
        startInfo: {
            originalStartMs: OPEN_MS,
            segmentStartMs: OPEN_MS,
            linkedVideoNos: [],
            linkedChainIncomplete: false,
        },
        rawHistory: history,
    });
    assert.equal(seg1, null, "cutoff past segment 1 does not place a pin on segment 1");

    const seg2 = model.computeLiveResumePin({
        videoNo: "200",
        detail: makeReplayDetail({ videoNo: "200", duration: 3 * 3600 }),
        startInfo: {
            originalStartMs: OPEN_MS,
            segmentStartMs: OPEN_MS + SPLIT_MS,
            linkedVideoNos: ["100"],
            linkedChainIncomplete: false,
        },
        rawHistory: history,
    });
    assert.ok(seg2);
    assert.equal(seg2.cutoffSeconds, 3600);
    assert.equal(seg2.seekTargetSeconds, 3592);

    const incomplete = model.computeLiveResumePin({
        videoNo: "200",
        detail: makeReplayDetail({ videoNo: "200", duration: 3 * 3600 }),
        startInfo: {
            originalStartMs: OPEN_MS,
            segmentStartMs: OPEN_MS + SPLIT_MS,
            linkedVideoNos: ["100"],
            linkedChainIncomplete: true,
        },
        rawHistory: history,
    });
    assert.equal(incomplete, null, "incomplete split chain never fabricates a pin position");
});

test("vodLiveResumeModel rejects uploads, restarts, early exits, completed broadcasts, and duration mismatches", (t) => {
    const model = loadModel(t);
    const baseStart = {
        originalStartMs: OPEN_MS,
        segmentStartMs: OPEN_MS,
        linkedVideoNos: [],
        linkedChainIncomplete: false,
    };

    assert.equal(
        model.computeLiveResumePin({
            videoNo: "1001",
            detail: makeReplayDetail({ videoType: "UPLOAD" }),
            startInfo: baseStart,
            rawHistory: { entries: [makeHistoryEntry()] },
        }),
        null
    );

    // Quick restart 5 minutes later must not match.
    assert.equal(
        model.computeLiveResumePin({
            videoNo: "1001",
            detail: makeReplayDetail(),
            startInfo: baseStart,
            rawHistory: { entries: [makeHistoryEntry({ liveOpenDate: "2026-12-10 19:05:00" })] },
        }),
        null
    );

    // Early exit (< 30s) and watched-to-end (within 90s of end) return null.
    assert.equal(
        model.computeLiveResumePin({
            videoNo: "1001",
            detail: makeReplayDetail({ duration: 3600 }),
            startInfo: baseStart,
            rawHistory: { entries: [makeHistoryEntry({ startOffsetSec: 0, cutoffOffsetSec: 25 })] },
        }),
        null
    );
    assert.equal(
        model.computeLiveResumePin({
            videoNo: "1001",
            detail: makeReplayDetail({ duration: 3600 }),
            startInfo: baseStart,
            rawHistory: { entries: [makeHistoryEntry({ startOffsetSec: 0, cutoffOffsetSec: 3530 })] },
        }),
        null
    );

    // Heavily edited VOD whose media duration diverges >10% from detail duration returns null.
    assert.equal(
        model.computeLiveResumePin({
            videoNo: "1001",
            detail: makeReplayDetail({ duration: 4 * 3600 }),
            startInfo: baseStart,
            rawHistory: { entries: [makeHistoryEntry({ cutoffOffsetSec: 3600 })] },
            mediaDurationSeconds: 2 * 3600,
        }),
        null
    );

    // Legacy entry without sessionDetails still resolves from lastWatchedAt.
    const legacyPin = model.computeLiveResumePin({
        videoNo: "1001",
        detail: makeReplayDetail({ duration: 4 * 3600 }),
        startInfo: baseStart,
        rawHistory: { entries: [makeHistoryEntry({ cutoffOffsetSec: 2400, legacy: true })] },
    });
    assert.ok(legacyPin);
    assert.equal(legacyPin.cutoffSeconds, 2400);
    assert.equal(legacyPin.hasExactRanges, false);
});

test("vodLiveResume renders pin before slider, preserves chapter sibling, seeks on trusted click, and removes pin", async () => {
    const f = await createRuntimeFixture({ withChapterControls: true });
    await waitForCondition(() => Boolean(f.document.getElementById(PIN_ID)));

    const layer = f.document.getElementById(LAYER_ID);
    const pin = f.document.getElementById(PIN_ID);
    const chapterControls = f.document.querySelector("[data-bcvc-chapter-controls]");
    assert.equal(layer.nextElementSibling, f.slider, "layer sits before slider");
    assert.equal(f.slider.nextElementSibling, chapterControls, "comment chapters adjacent sibling stays intact");
    assert.equal(f.seekWrites.length, 0, "native initial playback position is not overridden");
    assert.equal(f.video.currentTime, 0);

    // Untrusted synthetic click is ignored.
    pin.dispatchEvent(new f.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(f.seekWrites.length, 0);
    assert.ok(f.document.getElementById(PIN_ID), "pin remains after untrusted click");

    // Trusted click seeks to cutoff - 8s, dispatches vod-user-seek, removes pin, and persists consumed flag.
    let userSeekEvents = 0;
    f.video.addEventListener("cheese-spanner:vod-user-seek", () => {
        userSeekEvents += 1;
    });
    dispatchTrusted(pin, new f.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await waitForAsyncCallbacks();

    assert.equal(f.video.currentTime, 3592);
    assert.equal(userSeekEvents, 1);
    assert.equal(f.document.getElementById(PIN_ID), null, "pin is removed after clicking");
    assert.equal(f.chrome.testState.local[`${CONSUMED_PREFIX}1001`], true);
});

test("vodLiveResume removes and consumes pin when playback or user seek reaches the cutoff position", async () => {
    const f = await createRuntimeFixture({ initialTime: 600 });
    await waitForCondition(() => Boolean(f.document.getElementById(PIN_ID)));

    // Seeking before cutoff keeps the pin.
    f.setPosition(1800);
    f.video.dispatchEvent(new f.dom.window.Event("seeked"));
    await waitForAsyncCallbacks();
    assert.ok(f.document.getElementById(PIN_ID));

    // Seeking to within 15s of cutoff removes and consumes the pin.
    f.setPosition(3590);
    f.video.dispatchEvent(new f.dom.window.Event("seeked"));
    await waitForAsyncCallbacks();
    assert.equal(f.document.getElementById(PIN_ID), null);
    assert.equal(f.chrome.testState.local[`${CONSUMED_PREFIX}1001`], true);
});

test("vodLiveResume hides pin when initial native position is already past cutoff or video was previously consumed", async () => {
    const alreadyPast = await createRuntimeFixture({ initialTime: 7200 });
    await waitForCondition(() => alreadyPast.requests.length === 1);
    await waitForAsyncCallbacks();
    assert.equal(alreadyPast.document.getElementById(PIN_ID), null);
    assert.equal(alreadyPast.seekWrites.length, 0);

    const previouslyConsumed = await createRuntimeFixture({
        extraLocal: { [`${CONSUMED_PREFIX}1001`]: true },
    });
    await waitForCondition(() => previouslyConsumed.requests.length === 1);
    await waitForAsyncCallbacks();
    assert.equal(previouslyConsumed.document.getElementById(PIN_ID), null);
});

test("vodLiveResume never reads or writes consumed local key in incognito", async () => {
    const f = await createRuntimeFixture({
        incognito: true,
        extraLocal: { [`${CONSUMED_PREFIX}1001`]: true },
    });
    await waitForCondition(() => Boolean(f.document.getElementById(PIN_ID)));

    const pin = f.document.getElementById(PIN_ID);
    dispatchTrusted(pin, new f.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await waitForAsyncCallbacks();

    assert.equal(f.document.getElementById(PIN_ID), null);
    assert.equal(f.video.currentTime, 3592);
    // Incognito must not have overwritten or written a new consumed key.
    assert.equal(
        f.chrome.testState.localSetCalls?.some((call) => Object.hasOwn(call, `${CONSUMED_PREFIX}1001`)) || false,
        false
    );
});

test("vodLiveResume hides during ad breaks, cleans up on history deletion, option OFF, and SPA leave", async () => {
    const f = await createRuntimeFixture();
    await waitForCondition(() => Boolean(f.document.getElementById(PIN_ID)));

    const player = f.document.querySelector(".pzp-pc");
    player.classList.add("pzp-pc--adbreak");
    await waitForCondition(() => !f.document.getElementById(PIN_ID));

    player.classList.remove("pzp-pc--adbreak");
    await waitForCondition(() => Boolean(f.document.getElementById(PIN_ID)));

    // Deleting watch history removes the pin immediately.
    f.chrome.testState.local.betterChzzkLiveWatchHistory = { entries: [] };
    for (const listener of [...f.chrome.testState.storageChangeListeners]) {
        listener(
            {
                betterChzzkLiveWatchHistory: {
                    oldValue: { entries: [makeHistoryEntry()] },
                    newValue: { entries: [] },
                },
            },
            "local"
        );
    }
    await waitForCondition(() => !f.document.getElementById(PIN_ID));

    // Restore history and verify option OFF removes pin and style.
    f.chrome.testState.local.betterChzzkLiveWatchHistory = { entries: [makeHistoryEntry()] };
    for (const listener of [...f.chrome.testState.storageChangeListeners]) {
        listener(
            {
                betterChzzkLiveWatchHistory: {
                    oldValue: { entries: [] },
                    newValue: { entries: [makeHistoryEntry()] },
                },
            },
            "local"
        );
    }
    await waitForCondition(() => Boolean(f.document.getElementById(PIN_ID)));

    for (const listener of [...f.chrome.testState.storageChangeListeners]) {
        listener({ vodLiveResumeEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    assert.equal(f.document.getElementById(PIN_ID), null);
    assert.equal(f.document.getElementById(STYLE_ID), null);
});

test("vodLiveResume guards against stale previous video stream after SPA navigation to another VOD", async () => {
    const detailByNo = {
        1001: makeReplayDetail({ videoNo: "1001", liveOpenDate: OPEN_TEXT, duration: 4 * 3600 }),
        2002: makeReplayDetail({
            videoNo: "2002",
            liveOpenDate: "2026-12-11 19:00:00",
            duration: 4 * 3600,
        }),
    };
    const nextOpenMs = Date.parse("2026-12-11T19:00:00+09:00");
    const nextEntry = {
        id: "live:9002",
        channelId: CHANNEL_ID,
        liveId: "9002",
        liveOpenDate: "2026-12-11 19:00:00",
        watchedSeconds: 1800,
        firstWatchedAt: nextOpenMs + 300 * 1000,
        lastWatchedAt: nextOpenMs + 2100 * 1000,
        sessionDetails: [
            {
                id: "s2",
                enteredAt: nextOpenMs + 300 * 1000,
                leftAt: nextOpenMs + 2100 * 1000,
                watchedSeconds: 1800,
                watchedRanges: [{ startAt: nextOpenMs + 300 * 1000, endAt: nextOpenMs + 2100 * 1000 }],
                closed: true,
            },
        ],
    };

    const f = await createRuntimeFixture({
        videoNo: "1001",
        initialTime: 9000,
        watchHistory: [makeHistoryEntry(), nextEntry],
        fetchDetail: async (no) => detailByNo[no],
    });
    await waitForCondition(() => f.requests.length === 1);
    assert.equal(f.document.getElementById(PIN_ID), null);

    // SPA to VOD 2002 while the video element still holds VOD 1001's src and position 9000.
    f.navigate("/video/2002");
    await waitForCondition(() => f.requests.some((req) => req.videoNo === "2002"));
    await waitForAsyncCallbacks();
    assert.equal(f.document.getElementById(PIN_ID), null, "stale stream does not render or consume next VOD's pin");
    assert.equal(f.chrome.testState.local[`${CONSUMED_PREFIX}2002`], undefined);

    // Next VOD stream loads at 0s.
    f.setSrc("blob:https://chzzk.naver.com/vod-2");
    f.setPosition(0);
    f.video.dispatchEvent(new f.dom.window.Event("loadedmetadata"));
    await waitForCondition(() => Boolean(f.document.getElementById(PIN_ID)));
    assert.equal(f.document.getElementById(PIN_ID).dataset.bclrCutoffSeconds, "2100");
});

test("vodBroadcastClock and vodLiveResume share one detail fetch and isolate consumer cancellation", async () => {
    let resolveFetch;
    const pendingDetail = new Promise((resolve) => {
        resolveFetch = resolve;
    });
    const f = await createRuntimeFixture({
        withBroadcastClock: true,
        fetchDetail: async () => pendingDetail,
    });
    await waitForCondition(() => f.requests.length === 1);

    // Turning off vodBroadcastClock while fetch is in-flight must not abort vodLiveResume's shared request.
    for (const listener of [...f.chrome.testState.storageChangeListeners]) {
        listener({ vodBroadcastClockEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].signal.aborted, false);

    resolveFetch(makeReplayDetail());
    await waitForCondition(() => Boolean(f.document.getElementById(PIN_ID)));
    assert.equal(f.requests.length, 1, "strictly one detail request was issued across both features");
});
