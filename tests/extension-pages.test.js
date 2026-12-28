const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const {
    readRepoFile,
    createFakeChrome,
    createDom: createExtensionDom,
    evalRepoScript,
    evalFeatureModules,
    dispatch,
    dispatchTrusted,
    queryOption,
    waitForAsyncCallbacks,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const repoRoot = path.join(__dirname, "..");

// These tests run sequentially; close every fixture even when an assertion fails.
const openDoms = new Set();
test.afterEach((t) => {
    t.after(() => {
        for (const dom of openDoms) dom.window.close();
        openDoms.clear();
    });
});

function createDom(...args) {
    const dom = createExtensionDom(...args);
    openDoms.add(dom);
    return dom;
}

function createPageDom(html, url, chrome) {
    const dom = new JSDOM(html, {
        url,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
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
        openDoms.delete(dom);
        close();
    };
    dom.window.fetch = async () => {
        throw new Error("Unexpected network request in page test");
    };

    return dom;
}

function evalContentScripts(dom) {
    evalRepoScript(dom, "shared", "data.js");
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "shared", "vodTimeline.js");
}

function waitForTitleTooltipDelay() {
    return new Promise((resolve) => setTimeout(resolve, 190));
}

function captureIntervals(dom) {
    const intervals = [];

    dom.window.setInterval = (fn, ms) => {
        const id = intervals.length + 1;
        intervals.push({ id, fn, ms, cleared: false });
        return id;
    };
    dom.window.clearInterval = (id) => {
        const entry = intervals.find((interval) => interval.id === id);
        if (entry) entry.cleared = true;
    };

    return intervals;
}

function createTimeRanges(ranges) {
    return {
        length: ranges.length,
        start(index) {
            return ranges[index][0];
        },
        end(index) {
            return ranges[index][1];
        },
    };
}

function makeVisibleVideo(video) {
    video.getBoundingClientRect = () => ({
        width: 640,
        height: 360,
        left: 0,
        top: 0,
        right: 640,
        bottom: 360,
    });
}

function configureWatchHistoryVideo(dom, video, getCurrentTime) {
    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "playbackRate", { configurable: true, get: () => 1 });
    Object.defineProperty(video, "currentTime", { configurable: true, get: getCurrentTime });
    Object.defineProperty(video, "readyState", {
        configurable: true,
        get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
    });
}

function createAudioCompressorFixture({ withExternalCompressor = false } = {}) {
    const chrome = createFakeChrome({
        sync: {
            audioCompressorEnabled: true,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="vol">',
            '<button class="pzp-pc__volume-button" id="mute" type="button"></button>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const volumeControl = document.getElementById("vol");
    const volumeButton = document.getElementById("mute");

    makeVisibleVideo(video);
    volumeControl.getBoundingClientRect = () => ({
        width: 96,
        height: 40,
        left: 20,
        top: 320,
        right: 116,
        bottom: 360,
    });
    volumeButton.getBoundingClientRect = () => ({
        width: 40,
        height: 40,
        left: 20,
        top: 320,
        right: 60,
        bottom: 360,
    });

    if (withExternalCompressor) {
        const external = document.createElement("div");
        external.className = "pzp-pc__volume-control knife-comp";
        volumeControl.insertAdjacentElement("afterend", external);
    }

    return { chrome, dom, document, volumeControl, volumeButton };
}

async function loadAudioCompressorFeature(dom) {
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "shared", "volumeControls.js");
    evalRepoScript(dom, "features", "volumeTooltip.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
}

function createVideoTrackList(tracks, selectedIndex = 0) {
    const trackList = {
        length: tracks.length,
        selectedIndex,
        item(index) {
            return this[index] || null;
        },
        addEventListener() {},
        removeEventListener() {},
    };

    tracks.forEach((track, index) => {
        track.selected = index === selectedIndex;
        trackList[index] = track;
    });

    return trackList;
}

function requestAutoQualityApply(dom, quality = "1080p") {
    const requestId = `test-${Date.now()}-${Math.random()}`;
    const { document } = dom.window;
    document.documentElement.setAttribute(
        "data-cheese-spanner-auto-quality-request",
        JSON.stringify({ requestId, quality })
    );
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:auto-quality:apply"));
    return JSON.parse(document.documentElement.getAttribute("data-cheese-spanner-auto-quality-result"));
}

function disableAutoQualityPage(dom) {
    dom.window.document.documentElement.setAttribute(
        "data-cheese-spanner-auto-quality-state",
        JSON.stringify({ enabled: false, quality: "1080p" })
    );
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:auto-quality:state"));
}

function evalVolumeWheelScripts(dom) {
    evalRepoScript(dom, "shared", "volumeControls.js");
    evalRepoScript(dom, "features", "volumeWheelPage.js");
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "volumeWheel.js");
}

test("createMutationObserverSync observes a deferred target when it appears", async () => {
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/", createFakeChrome());
    evalContentScripts(dom);

    const { CheeseSpanner, document } = dom.window;
    const events = [];
    let target = null;
    const observer = CheeseSpanner.utils.createMutationObserverSync({
        target: () => target,
        schedule: () => events.push("scheduled"),
        onBodyReady: () => events.push("ready"),
    });

    target = document.createElement("div");
    document.body.appendChild(target);
    await waitForAsyncCallbacks();

    target.appendChild(document.createElement("span"));
    await waitForAsyncCallbacks();

    assert.deepEqual(events, ["ready", "scheduled"]);
    observer.disconnect();
});

test("createMutationObserverSync re-resolves a function target after it is detached and replaced", async () => {
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/", createFakeChrome());
    evalContentScripts(dom);

    const { CheeseSpanner, document } = dom.window;
    const events = [];

    const firstTarget = document.createElement("div");
    document.body.appendChild(firstTarget);
    let target = firstTarget;

    const observer = CheeseSpanner.utils.createMutationObserverSync({
        target: () => target,
        schedule: () => events.push("scheduled"),
        onBodyReady: (_obs, node) => events.push(node === target ? "ready:new" : "ready:other"),
    });

    // 최초 대상에서의 mutation은 정상적으로 스케줄된다.
    firstTarget.appendChild(document.createElement("span"));
    await waitForAsyncCallbacks();
    assert.deepEqual(events, ["scheduled"]);

    // 대상 노드가 통째로 교체(제거 후 새 노드로 대체)된다.
    firstTarget.remove();
    const secondTarget = document.createElement("div");
    document.body.appendChild(secondTarget);
    target = secondTarget;

    // 재연결 감시가 분리를 감지해 새 대상으로 옮겨 탄 뒤 onBodyReady로 알린다.
    await waitForCondition(() => events.includes("ready:new"));
    assert.deepEqual(events, ["scheduled", "ready:new"]);

    // 새 대상에서 발생한 mutation이 실제로 관찰된다(옛 분리 노드가 아니라 새 노드).
    secondTarget.appendChild(document.createElement("span"));
    await waitForCondition(() => events.length === 3);
    assert.deepEqual(events, ["scheduled", "ready:new", "scheduled"]);

    observer.disconnect();
});

test("a selector observer follows roles without polling for each message and cancels a pending handoff", async (t) => {
    const dom = createPageDom(
        '<!doctype html><body><aside><div role="log"></div><div></div></aside></body>',
        "https://chzzk.naver.com/",
        createFakeChrome()
    );
    evalContentScripts(dom);
    const { CheeseSpanner, document } = dom.window;
    const [first, next] = document.querySelectorAll("aside > div");
    const timers = new Set();
    const timeout = dom.window.setTimeout.bind(dom.window);
    const cancel = dom.window.clearTimeout.bind(dom.window);
    dom.window.setTimeout = (callback, ms, ...args) => {
        const timer = timeout(() => {
            timers.delete(timer);
            callback(...args);
        }, ms);
        timers.add(timer);
        return timer;
    };
    dom.window.clearTimeout = (timer) => {
        timers.delete(timer);
        cancel(timer);
    };
    const observed = [];
    const lost = [];
    const received = [];
    t.after(() => dom.window.close());
    const observer = CheeseSpanner.utils.createMutationObserverSync({
        target: "aside [role=log]",
        targetAttributeFilter: ["role"],
        onObserved: (_observer, node) => observed.push(node),
        onTargetLost: (node) => lost.push(node),
        onMutations: (_mutations, node) => received.push(node),
    });
    first.append(document.createElement("button"));
    first.firstChild.setAttribute("role", "button");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timers.size, 0);
    first.removeAttribute("role");
    first.append("no longer chat");
    next.setAttribute("role", "log");
    await waitForCondition(() => observed.length === 2);
    assert.deepEqual(observed, [first, next]);
    assert.deepEqual(lost, [first]);
    next.append("new chat");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(received, [first, next]);
    const deferred = CheeseSpanner.utils.createMutationObserverSync({ target: () => next });
    next.remove();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(lost, [first, next]);
    assert.equal(timers.size, 1);
    deferred.disconnectAll();
    assert.equal(timers.size, 0);
    observer.disconnectAll();
    assert.deepEqual(lost, [first, next]);
});

test("startPageChangeDetection detects pushState without a DOM mutation through the page route bridge", async () => {
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/", createFakeChrome());
    evalRepoScript(dom, "features", "routeBridgePage.js");
    evalContentScripts(dom);

    const hrefs = [];
    const remove = dom.window.CheeseSpanner.utils.startPageChangeDetection((event) => {
        hrefs.push(event?.detail?.href || dom.window.location.href);
    });

    dom.window.history.pushState({}, "", "/video/12345");
    await waitForCondition(() => hrefs.some((href) => href.endsWith("/video/12345")));

    remove();
    const countAfterRemove = hrefs.length;
    dom.window.history.pushState({}, "", "/video/67890");
    await waitForAsyncCallbacks();

    assert.equal(hrefs.length, countAfterRemove);
});

test("shared storage helpers reject chrome lastError", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/", chrome);
    evalRepoScript(dom, "shared", "data.js");

    const failingArea = {
        get(_key, callback) {
            chrome.runtime.lastError = { message: "read failed" };
            callback({});
            chrome.runtime.lastError = null;
        },
        set(_value, callback) {
            chrome.runtime.lastError = { message: "write failed" };
            callback();
            chrome.runtime.lastError = null;
        },
        remove(_key, callback) {
            chrome.runtime.lastError = { message: "remove failed" };
            callback();
            chrome.runtime.lastError = null;
        },
    };
    const { storageGet, storageRemove, storageSet } = dom.window.CheeseSpanner.utils;

    await assert.rejects(
        () => storageGet(failingArea, "key"),
        (error) => error.message === "read failed"
    );
    await assert.rejects(
        () => storageSet(failingArea, { key: "value" }),
        (error) => error.message === "write failed"
    );
    await assert.rejects(
        () => storageRemove(failingArea, "key"),
        (error) => error.message === "remove failed"
    );
});

test("shared main video helper ignores following preview player videos", () => {
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="bcfp-player" data-bcfp-player-mount="preview"><video id="previewVideo"></video></div>',
            '<main><video id="mainVideo"></video></main>',
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test",
        createFakeChrome()
    );
    evalContentScripts(dom);

    const { CheeseSpanner, document } = dom.window;
    const previewVideo = document.getElementById("previewVideo");
    const mainVideo = document.getElementById("mainVideo");

    previewVideo.getBoundingClientRect = () => ({
        width: 800,
        height: 450,
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
    });
    mainVideo.getBoundingClientRect = () => ({
        width: 320,
        height: 180,
        left: 0,
        top: 0,
        right: 320,
        bottom: 180,
    });

    assert.equal(CheeseSpanner.utils.isExtensionPreviewVideo(previewVideo), true);
    assert.equal(CheeseSpanner.utils.isExtensionPreviewVideo(mainVideo), false);
    assert.equal(CheeseSpanner.utils.getMainVideoElement(), mainVideo);
});

test("shared CHZZK comment helper reuses extension storage device id and page.next request shape", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/video/123", chrome);
    const requests = [];
    dom.window.fetch = async (url, init) => {
        requests.push({ init, url: String(url) });
        return {
            ok: true,
            json: async () => ({
                code: 200,
                content: { commentActive: true, comments: { data: [], page: { next: null } } },
            }),
        };
    };
    evalRepoScript(dom, "shared", "data.js");

    const { fetchChzzkCommentPage } = dom.window.CheeseSpanner.utils;
    await fetchChzzkCommentPage({ limit: 10, objectId: "123", offset: 20, orderType: "DESC" });
    await fetchChzzkCommentPage({ limit: 10, objectId: "123", offset: 30, orderType: "DESC" });

    assert.equal(requests.length, 2);
    const firstUrl = new URL(requests[0].url);
    assert.equal(firstUrl.pathname, "/nng_main/nng_comment_api/v1/type/STREAMING_VIDEO/id/123/comments");
    assert.equal(firstUrl.searchParams.get("limit"), "10");
    assert.equal(firstUrl.searchParams.get("offset"), "20");
    assert.equal(firstUrl.searchParams.get("orderType"), "DESC");
    assert.equal(firstUrl.searchParams.has("pagingType"), false);
    assert.equal(requests[0].init.headers["Front-Client-Platform-Type"], "PC");
    assert.equal(requests[0].init.headers["Front-Client-Product-Type"], "web");
    assert.ok(requests[0].init.headers.deviceId);
    assert.equal(requests[1].init.headers.deviceId, requests[0].init.headers.deviceId);
    assert.equal(chrome.testState.local.betterchzzkCommentDeviceId, requests[0].init.headers.deviceId);
    assert.equal(dom.window.localStorage.getItem("cheese-spanner-comment-device-id"), null);

    dom.window.close();
});

test("shared watch-range helpers normalize, merge, and sum ranges", () => {
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/", createFakeChrome());
    evalRepoScript(dom, "shared", "data.js");

    const { mergeWatchRanges, sumWatchRanges } = dom.window.CheeseSpanner.utils;
    const ranges = [
        { startAt: 5000, endAt: 7000 },
        { start: 1000.4, end: 2000.6 },
        { startAt: 3200, endAt: 4500 },
        { startAt: 9000, endAt: 8500 },
    ];

    assert.equal(
        JSON.stringify(mergeWatchRanges(ranges, 1000)),
        JSON.stringify([
            { startAt: 1000, endAt: 2001 },
            { startAt: 3200, endAt: 7000 },
        ])
    );
    assert.equal(JSON.stringify(mergeWatchRanges(ranges, 1500)), JSON.stringify([{ startAt: 1000, endAt: 7000 }]));
    assert.equal(sumWatchRanges(ranges, 1000), 4.801);
});

const AD_SUPPRESS_ATTR = "data-cheese-spanner-suppress-adblock-popup";
const ADBLOCK_POPUP_TITLE =
    "\uAD11\uACE0 \uCC28\uB2E8 \uD504\uB85C\uADF8\uB7A8\uC744 \uC0AC\uC6A9 \uC911\uC774\uC2E0\uAC00\uC694?";

function makeVisibleElement(el, width = 450, height = 260) {
    el.getBoundingClientRect = () => ({
        width,
        height,
        left: 0,
        top: 0,
        right: width,
        bottom: height,
    });
}

const MONTHLY_BROADCAST_WIDGET_ID = "cheese-spanner-monthly-broadcast-time";
const MONTHLY_BROADCAST_CHANNEL_ID = "0123456789abcdef0123456789abcdef";

function createDeferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function createTestAbortError() {
    const error = new Error("Aborted");
    error.name = "AbortError";
    return error;
}

function waitForDeferredWithAbort(deferred, signal) {
    if (!deferred) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(createTestAbortError());

    return new Promise((resolve, reject) => {
        function cleanup() {
            signal?.removeEventListener("abort", abort);
        }

        function abort() {
            cleanup();
            reject(createTestAbortError());
        }

        signal?.addEventListener("abort", abort, { once: true });
        deferred.promise.then(
            () => {
                cleanup();
                resolve();
            },
            (error) => {
                cleanup();
                reject(error);
            }
        );
    });
}

async function createMonthlyBroadcastFixture({
    deferList = false,
    details = {},
    nowMs = Date.parse("2026-06-29T12:00:00+09:00"),
    videos = [],
    watchHistory = [],
    watchDisplay = true,
} = {}) {
    const chrome = createFakeChrome({
        local: {
            betterChzzkLiveWatchHistory: { entries: watchHistory },
        },
        sync: {
            monthlyBroadcastTimeEnabled: true,
            monthlyBroadcastTimeCalendarEnabled: true,
            monthlyBroadcastTimeWatchEnabled: watchDisplay,
            monthlyBroadcastTimeMaxCalendarPages: 5,
            monthlyBroadcastTimeMaxPages: 5,
            monthlyBroadcastTimeWindowDays: 30,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main id="channel">',
            '<section id="profile">',
            '<div id="actions"><button id="follow" type="button">팔로우</button></div>',
            "</section>",
            "</main>",
            "</body>",
        ].join(""),
        `https://chzzk.naver.com/${MONTHLY_BROADCAST_CHANNEL_ID}`,
        chrome
    );
    const { document } = dom.window;
    const listGate = deferList ? createDeferred() : null;
    const fetchCalls = [];
    const fetchInits = [];

    dom.window.Date.now = () => nowMs;
    document.getElementById("profile").getBoundingClientRect = () => ({
        width: 640,
        height: 80,
        left: 0,
        top: 0,
        right: 640,
        bottom: 80,
    });
    document.getElementById("actions").getBoundingClientRect = () => ({
        width: 280,
        height: 42,
        left: 260,
        top: 24,
        right: 540,
        bottom: 66,
    });
    document.getElementById("follow").getBoundingClientRect = () => ({
        width: 90,
        height: 34,
        left: 430,
        top: 28,
        right: 520,
        bottom: 62,
    });

    dom.window.fetch = async (url, init = {}) => {
        const href = String(url);
        fetchCalls.push(href);
        fetchInits.push({ href, init });

        if (href.includes("/service/v1/channels/")) {
            await waitForDeferredWithAbort(listGate, init.signal);
            return {
                ok: true,
                json: async () => ({
                    content: {
                        data: videos,
                        last: true,
                        page: { number: 0 },
                        totalPages: 1,
                    },
                }),
            };
        }

        if (href.includes("/service/v2/videos/")) {
            const videoNo = decodeURIComponent(href.split("/").pop());
            return {
                ok: true,
                json: async () => ({
                    content: {
                        videoNo,
                        ...(details[videoNo] || {}),
                    },
                }),
            };
        }

        throw new Error(`Unexpected monthly broadcast request: ${href}`);
    };

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalFeatureModules(dom, "monthlyBroadcastTime");
    evalRepoScript(dom, "features", "monthlyBroadcastTime.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));

    await waitForCondition(() => document.getElementById(MONTHLY_BROADCAST_WIDGET_ID));

    return {
        chrome,
        document,
        dom,
        fetchCalls,
        fetchInits,
        resolveList: () => listGate?.resolve(),
    };
}

function getMonthlyCalendarDay(document, dateKey) {
    return document.querySelector(`#${MONTHLY_BROADCAST_WIDGET_ID} .bcmb-day[data-date-key="${dateKey}"]`);
}

async function closeMonthlyBroadcastFixture(fixture) {
    for (const listener of fixture.chrome.testState.storageChangeListeners) {
        listener({ monthlyBroadcastTimeEnabled: { newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    fixture.dom.window.close();
}

test("monthly broadcast calendar colors KST days after async metadata load", async () => {
    const firstStartMs = Date.parse("2026-06-28T23:30:00+09:00");
    const secondStartMs = Date.parse("2026-06-28T00:30:00+09:00");
    const fixture = await createMonthlyBroadcastFixture({
        deferList: true,
        details: {
            1002: {
                duration: 30 * 60,
                liveCloseDate: new Date(secondStartMs + 30 * 60 * 1000).toISOString(),
                liveOpenDate: "2026-06-28T00:30:00+09:00",
                videoTitle: "Detail start fixture",
            },
        },
        videos: [
            {
                duration: 20 * 60,
                liveCloseDate: new Date(firstStartMs + 20 * 60 * 1000).toISOString(),
                liveOpenDate: "2026-06-28T23:30:00+09:00",
                videoNo: "1001",
                videoTitle: "Late start fixture",
                videoType: "REPLAY",
            },
            {
                duration: 30 * 60,
                videoNo: "1002",
                videoTitle: "Detail start fixture",
                videoType: "REPLAY",
            },
        ],
    });

    try {
        assert.equal(
            fixture.document.querySelector(`#${MONTHLY_BROADCAST_WIDGET_ID} .bcmb-day[data-has-broadcast="1"]`),
            null
        );

        fixture.resolveList();

        await waitForCondition(
            () => getMonthlyCalendarDay(fixture.document, "2026-06-28")?.getAttribute("data-has-broadcast") === "1",
            { timeoutMs: 3000 }
        );

        const day = getMonthlyCalendarDay(fixture.document, "2026-06-28");
        const tipText = day.querySelector(".bcmb-day-tip").textContent;

        assert.equal(day.getAttribute("data-date-key"), "2026-06-28");
        assert.equal(day.getAttribute("data-live"), "1");
        assert.equal(
            fixture.document.querySelector(`#${MONTHLY_BROADCAST_WIDGET_ID} .bcmb-calendar-count`).textContent,
            "총 방송 50분"
        );
        assert.ok(fixture.fetchCalls.some((href) => href.includes("/service/v2/videos/1002")));
        assert.equal(getMonthlyCalendarDay(fixture.document, "2026-06-27")?.getAttribute("data-has-broadcast"), null);
        assert.equal(day.querySelectorAll(".bcmb-day-tip-item").length, 2);
        assert.match(tipText, /00:30/);
        assert.match(tipText, /01:00/);
        assert.match(tipText, /23:30/);
        assert.match(tipText, /23:50/);
    } finally {
        await closeMonthlyBroadcastFixture(fixture);
    }
});

test("monthly broadcast aborts pending page fetches when disabled", async () => {
    const fixture = await createMonthlyBroadcastFixture({
        deferList: true,
        videos: [
            {
                duration: 20 * 60,
                liveCloseDate: "2026-06-28T09:20:00+09:00",
                liveOpenDate: "2026-06-28T09:00:00+09:00",
                videoNo: "1003",
                videoTitle: "Abort pending fixture",
                videoType: "REPLAY",
            },
        ],
    });

    const pending = fixture.fetchInits.find((call) => call.href.includes("/service/v1/channels/"));
    assert.ok(pending?.init.signal instanceof fixture.dom.window.AbortSignal);

    await closeMonthlyBroadcastFixture(fixture);

    assert.equal(pending.init.signal.aborted, true);
});

test("monthly broadcast calendar combines split VODs into one continuous broadcast", async () => {
    const liveOpenDate = "2026-07-10 19:01:32";
    const fixture = await createMonthlyBroadcastFixture({
        nowMs: Date.parse("2026-07-13T12:00:00+09:00"),
        videos: [
            {
                duration: 7 * 60 * 60 + 55 * 60 + 56,
                liveOpenDate,
                publishDate: "2026-07-12 16:55:34",
                videoNo: "14154992",
                videoTitle: "Split segment three",
                videoType: "REPLAY",
            },
            {
                duration: 17 * 60 * 60 + 1,
                liveOpenDate,
                publishDate: "2026-07-12 14:28:21",
                videoNo: "14152282",
                videoTitle: "Split segment two",
                videoType: "REPLAY",
            },
            {
                duration: 17 * 60 * 60,
                liveOpenDate,
                publishDate: "2026-07-11 12:18:00",
                videoNo: "14137551",
                videoTitle: "Split segment one",
                videoType: "REPLAY",
            },
        ],
    });

    try {
        await waitForCondition(
            () => getMonthlyCalendarDay(fixture.document, "2026-07-10")?.getAttribute("data-has-broadcast") === "1",
            { timeoutMs: 3000 }
        );

        const day = getMonthlyCalendarDay(fixture.document, "2026-07-10");
        const items = day.querySelectorAll(".bcmb-day-tip-item");
        const broadcastText = day.querySelector(".bcmb-day-tip-row-broadcast .bcmb-day-tip-value").textContent;

        assert.equal(items.length, 1);
        assert.equal(day.getAttribute("data-video-no"), "14137551");
        assert.match(broadcastText, /19:01/);
        assert.match(broadcastText, /12:57 \(7\/12\)/);
        assert.match(broadcastText, /41시간 56분/);
        assert.equal(
            fixture.document.querySelector(`#${MONTHLY_BROADCAST_WIDGET_ID} .bcmb-calendar-count`).textContent,
            "총 방송 41시간 56분"
        );
    } finally {
        await closeMonthlyBroadcastFixture(fixture);
    }
});

function evalAdblockPopupScripts(dom) {
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "adblockPopup.js");
}

function evalFollowingRefreshScripts(dom) {
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "followingRefresh.js");
}

async function loadAdblockPopupPage(dom) {
    evalAdblockPopupScripts(dom);
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
}

function getAdblockSuppressAttr(el) {
    return el.getAttribute(AD_SUPPRESS_ATTR);
}

test("adblock popup waits for saved options then closes before DOMContentLoaded", (t) => {
    const chrome = createFakeChrome();
    let deliverOptions;
    chrome.storage.sync.get = (_keys, callback) => {
        deliverOptions = () => callback({ adblockPopupEnabled: true });
    };
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="_dimmed_10ysp_2" id="dimmed">',
            '<div class="_container_10ysp_20 _modal_10ysp_27" id="modal" role="alertdialog" aria-modal="true">',
            `<strong>${ADBLOCK_POPUP_TITLE}</strong>`,
            '<button type="button" aria-label="닫기">닫기</button>',
            "</div>",
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const dimmed = document.getElementById("dimmed");
    const modal = document.getElementById("modal");
    makeVisibleElement(dimmed, 1000, 800);
    makeVisibleElement(modal);
    makeVisibleElement(modal.querySelector("button"), 80, 30);

    t.after(async () => {
        await waitForAsyncCallbacks();
        dom.window.close();
    });
    modal.querySelector("button").addEventListener("click", () => dimmed.remove());
    evalAdblockPopupScripts(dom);

    assert.equal(modal.isConnected, true, "default options must not dismiss a modal before storage responds");
    assert.equal(document.readyState, "loading");
    deliverOptions();
    assert.equal(modal.isConnected, false);
    assert.equal(dimmed.isConnected, false);
});

test("adblock popup closes a newly mounted modal through native cleanup", async (t) => {
    const chrome = createFakeChrome();
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/live/test-channel", chrome);
    const { document } = dom.window;
    t.after(() => dom.window.close());
    document.body.style.overflow = "hidden";
    document.body.style.paddingRight = "15px";

    await loadAdblockPopupPage(dom);

    const dimmed = document.createElement("div");
    dimmed.id = "dimmed";
    dimmed.className = "_dimmed_10ysp_2";
    const modal = document.createElement("div");
    modal.id = "modal";
    modal.className = "_container_10ysp_20 _modal_10ysp_27";
    modal.setAttribute("role", "alertdialog");
    modal.setAttribute("aria-modal", "true");
    modal.innerHTML = `<strong>${ADBLOCK_POPUP_TITLE}</strong><p>\uAD11\uACE0 \uCC28\uB2E8 \uD504\uB85C\uADF8\uB7A8 \uC0AC\uC6A9 \uC2DC \uC7AC\uC0DD \uD658\uACBD\uC5D0 \uC601\uD5A5\uC744 \uBBF8\uCE60 \uC218 \uC788\uC2B5\uB2C8\uB2E4.</p>`;
    const close = document.createElement("button");
    close.type = "button";
    close.setAttribute("aria-label", "닫기");
    close.addEventListener("click", () => {
        dimmed.remove();
        document.body.style.overflow = "";
        document.body.style.paddingRight = "";
    });
    modal.append(close);
    makeVisibleElement(close, 80, 30);
    dimmed.appendChild(modal);
    makeVisibleElement(dimmed, 1000, 800);
    makeVisibleElement(modal);
    document.body.appendChild(dimmed);

    await waitForCondition(() => !modal.isConnected);
    assert.equal(dimmed.isConnected, false);
    assert.equal(document.body.style.overflow, "");
    assert.equal(document.body.style.paddingRight, "");
});

test("adblock popup does not suppress unrelated extension alertdialogs", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="_dimmed_10ysp_2" id="dimmed">',
            '<div class="_container_10ysp_20 _modal_10ysp_27" id="modal" role="alertdialog" aria-modal="true">',
            "\uD655\uC7A5 \uD504\uB85C\uADF8\uB7A8 \uC124\uCE58 \uC548\uB0B4",
            "</div>",
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const dimmed = document.getElementById("dimmed");
    const modal = document.getElementById("modal");
    makeVisibleElement(dimmed, 1000, 800);
    makeVisibleElement(modal);

    await loadAdblockPopupPage(dom);

    assert.equal(getAdblockSuppressAttr(modal), null);
    assert.equal(getAdblockSuppressAttr(dimmed), null);
});

test("shared selector registry preserves lookup priority and warns once per stale anchor", async () => {
    const dom = createPageDom(
        `
        <div id="generic-dimmed" class="overlay"></div>
        <div id="legacy-dimmed" class="popup_dimmed__zs78t"></div>
        <div id="popup-start" class="popup_container__newHash"></div>
        <div id="popup-second" class="other popup_container__newerHash"></div>
        `,
        "https://chzzk.naver.com/live/selector-test",
        createFakeChrome()
    );
    const warnings = [];
    dom.window.console.warn = (...args) => warnings.push(args.join(" "));

    evalRepoScript(dom, "shared", "selectors.js");

    const { CHZZK, queryChain, queryChainAll, watchSelector } = dom.window.CheeseSpanner.selectors;
    assert.equal(queryChain(dom.window.document, CHZZK.popupDimmed)?.id, "legacy-dimmed");
    assert.deepEqual(
        Array.from(queryChainAll(dom.window.document, CHZZK.popupDimmed), (element) => element.id),
        ["legacy-dimmed"]
    );
    assert.equal(queryChain(dom.window.document, CHZZK.popupContainer)?.id, "popup-start");

    dom.window.document.querySelector("#popup-start").remove();
    assert.equal(queryChain(dom.window.document, CHZZK.popupContainer)?.id, "popup-second");

    watchSelector("playerRoot", dom.window.document, 0);
    watchSelector("playerRoot", dom.window.document, 0);
    await waitForAsyncCallbacks();

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /selector stale: playerRoot/);
    dom.window.close();
});

test("manifest loads shared and playback scripts in the expected worlds", () => {
    const manifest = JSON.parse(readRepoFile("manifest.json"));
    const packageJson = JSON.parse(readRepoFile("package.json"));
    const packageLock = JSON.parse(readRepoFile("package-lock.json"));
    const updateHistory = readRepoFile("docs", "update-history.md");
    const mainScript = manifest.content_scripts.find((entry) => entry.world === "MAIN");
    const isolatedScript = manifest.content_scripts.find((entry) => entry.js?.includes("features/volumeWheel.js"));
    const vodCommentModules = [
        "features/vodComments/model.js",
        "features/vodComments/repository.js",
        "features/vodComments/nativeAdapter.js",
        "features/vodComments/view.js",
        "features/vodComments/chapters.js",
    ];

    assert.ok(mainScript);
    assert.ok(isolatedScript);
    assert.equal(manifest.version, "1.5.6");
    assert.equal(packageJson.version, manifest.version);
    assert.equal(packageLock.version, manifest.version);
    assert.equal(packageLock.packages[""].version, manifest.version);
    assert.equal(updateHistory.match(/^##\s+(\d+\.\d+\.\d+)/m)?.[1], manifest.version);
    assert.deepEqual(manifest.permissions, ["storage", "scripting", "alarms"]);
    // downloads only places recordings in the chosen folder; it is asked for when a folder is saved.
    assert.deepEqual(manifest.optional_permissions, ["notifications", "downloads"]);
    assert.deepEqual(manifest.host_permissions, [
        "https://api.chzzk.naver.com/*",
        "https://apis.naver.com/*",
        "https://chzzk.naver.com/*",
    ]);
    assert.deepEqual(manifest.optional_host_permissions, ["https://*.pstatic.net/*"]);
    // MAIN scripts load from the manifest; exposing one to pages only lets sites probe the install.
    assert.deepEqual(manifest.web_accessible_resources, [
        { resources: ["vendor/fonts/PretendardVariable.woff2"], matches: ["https://chzzk.naver.com/*"] },
        { resources: ["recording-download.txt"], matches: ["https://chzzk.naver.com/*"] },
    ]);
    assert.ok(mainScript.js.includes("features/routeBridgePage.js"));
    const vodAdapter = "features/vodMultiview/nativePlayer.js";
    const vodRewind = "features/vodMultiview/rewindSource.js";
    const vodRewindPage = "features/vodMultiview/rewindSourcePage.js";
    const vodSync = "features/vodMultiview/syncPage.js";
    const vodMetadata = "features/vodMultiview/metadata.js";
    const vodRuntime = "features/vodMultiview/runtime.js";
    assert.ok(mainScript.js.includes(vodAdapter));
    assert.equal(readRepoFile(vodRewind), readRepoFile(vodRewindPage));
    for (const [scripts, provider, consumer] of [
        [mainScript.js, vodRewindPage, vodAdapter],
        [isolatedScript.js, vodRewind, vodMetadata],
    ]) {
        assert.equal(scripts.filter((file) => file === provider).length, 1);
        assert.ok(scripts.indexOf(provider) < scripts.indexOf(consumer));
    }
    assert.ok(mainScript.js.indexOf(vodSync) > mainScript.js.indexOf(vodAdapter));
    assert.ok(mainScript.js.indexOf("features/autoQualityPage.js") > mainScript.js.indexOf(vodAdapter));
    assert.ok(isolatedScript.js.indexOf(vodMetadata) > isolatedScript.js.indexOf("content.js"));
    assert.ok(isolatedScript.js.indexOf(vodRuntime) > isolatedScript.js.indexOf(vodMetadata));
    for (const [scripts, foreignFiles] of [
        [mainScript.js, [vodRewind, vodMetadata, vodRuntime]],
        [isolatedScript.js, [vodRewindPage, vodAdapter, vodSync]],
    ]) {
        assert.ok(foreignFiles.every((file) => !scripts.includes(file)));
    }
    assert.equal(mainScript.js.includes("features/followingPreviewPage.js"), false);
    assert.ok(
        mainScript.js.indexOf("features/routeBridgePage.js") < mainScript.js.indexOf("features/autoQualityPage.js")
    );
    assert.ok(mainScript.js.includes("features/volumeWheelPage.js"));
    assert.ok(
        mainScript.js.indexOf("features/livePlaybackRatePage.js") >
            mainScript.js.indexOf("shared/volumeControlsPage.js")
    );
    assert.ok(isolatedScript.js.indexOf("features/livePlaybackRate.js") > isolatedScript.js.indexOf("content.js"));
    assert.equal(mainScript.js.includes("features/livePlaybackRate.js"), false);
    assert.equal(isolatedScript.js.includes("features/livePlaybackRatePage.js"), false);
    assert.ok(
        mainScript.js.indexOf("features/volumeWheelPage.js") > mainScript.js.indexOf("features/autoQualityPage.js")
    );
    assert.ok(isolatedScript.js.includes("features/volumeWheel.js"));
    assert.ok(isolatedScript.js.indexOf("features/qualityInstallGuide.js") > isolatedScript.js.indexOf("content.js"));
    assert.ok(isolatedScript.js.includes("features/sidebarCustomization.js"));
    for (const file of ["features/panelResizeModel.js", "features/panelResize.js"]) {
        assert.equal(isolatedScript.js.filter((entry) => entry === file).length, 1);
        assert.equal(mainScript.js.includes(file), false);
        assert.ok(isolatedScript.js.indexOf(file) > isolatedScript.js.indexOf("content.js"));
    }
    assert.ok(
        isolatedScript.js.indexOf("features/panelResizeModel.js") < isolatedScript.js.indexOf("features/panelResize.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("features/sidebarCustomization.js") <
            isolatedScript.js.indexOf("features/followingRefresh.js")
    );
    assert.equal(isolatedScript.js.includes("features/updateNotice.js"), false);
    assert.ok(
        isolatedScript.js.indexOf("shared/updateGuide.js") < isolatedScript.js.indexOf("features/updateGuide.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("shared/updateGuideView.js") < isolatedScript.js.indexOf("features/updateGuide.js")
    );
    // The shared CHZZK theme uses content.js utils and must precede the update guide view and every feature.
    assert.equal(isolatedScript.js.indexOf("shared/uiTheme.js"), isolatedScript.js.indexOf("content.js") + 1);
    assert.ok(isolatedScript.js.indexOf("shared/uiTheme.js") < isolatedScript.js.indexOf("shared/updateGuideView.js"));
    assert.equal(mainScript.js.includes("shared/uiTheme.js"), false);
    assert.ok(isolatedScript.js.includes("features/updateGuide.js"));
    assert.equal(
        manifest.content_scripts.some((script) => script.js.includes("vendor/hls.light.min.js")),
        false
    );
    assert.ok(isolatedScript.js.includes("features/followingPreviewTooltip.js"));
    assert.ok(isolatedScript.js.includes("shared/selectors.js"));
    assert.ok(isolatedScript.js.indexOf("shared/selectors.js") > isolatedScript.js.indexOf("shared/data.js"));
    assert.ok(isolatedScript.js.indexOf("shared/selectors.js") < isolatedScript.js.indexOf("content.js"));
    assert.ok(isolatedScript.js.includes("shared/vodTimeline.js"));
    assert.ok(isolatedScript.js.includes("shared/vodLiveResumeModel.js"));
    assert.ok(isolatedScript.js.includes("shared/vodDetailStore.js"));
    assert.ok(isolatedScript.js.includes("features/vodLiveResume.js"));
    assert.ok(isolatedScript.js.indexOf("features/vodShareTime.js") > isolatedScript.js.indexOf("shared/uiTheme.js"));
    assert.ok(!mainScript.js.includes("features/vodShareTime.js"));
    assert.ok(isolatedScript.js.indexOf("shared/vodTimeline.js") > isolatedScript.js.indexOf("content.js"));
    assert.ok(
        isolatedScript.js.indexOf("shared/vodTimeline.js") < isolatedScript.js.indexOf("shared/vodLiveResumeModel.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("shared/vodLiveResumeModel.js") <
            isolatedScript.js.indexOf("shared/vodDetailStore.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("shared/vodDetailStore.js") <
            isolatedScript.js.indexOf("features/vodBroadcastClock.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("shared/vodDetailStore.js") < isolatedScript.js.indexOf("features/vodLiveResume.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("shared/vodTimeline.js") < isolatedScript.js.indexOf("features/vodBroadcastClock.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("shared/vodTimeline.js") <
            isolatedScript.js.indexOf("features/monthlyBroadcastTime.js")
    );
    assert.ok(isolatedScript.js.indexOf("features/volumeWheel.js") > isolatedScript.js.indexOf("content.js"));
    assert.ok(
        isolatedScript.js.indexOf("content.js") < isolatedScript.js.indexOf("features/followingPreviewTooltip.js")
    );
    assert.ok(isolatedScript.js.includes("features/chatTools.js"));
    const badgeSettings = "features/chatTools/badgeSettings.js";
    assert.equal(mainScript.js.includes(badgeSettings), false);
    assert.equal(mainScript.js.includes("features/chatTools/badges.js"), false);
    assert.ok(isolatedScript.js.indexOf(badgeSettings) > isolatedScript.js.indexOf("shared/uiTheme.js"));
    assert.ok(isolatedScript.js.indexOf(badgeSettings) < isolatedScript.js.indexOf("features/skipControl.js"));
    assert.equal(isolatedScript.js.filter((name) => name === "features/chatTools/keywordSettings.js").length, 1);
    assert.equal(mainScript.js.includes("features/chatTools/keywordSettings.js"), false);
    assert.ok(
        isolatedScript.js.indexOf("features/chatTools/keywordSettings.js") > isolatedScript.js.indexOf("content.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("features/chatTools/keywordSettings.js") >
            isolatedScript.js.indexOf("shared/uiTheme.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("features/chatTools/keywordSettings.js") <
            isolatedScript.js.indexOf("features/skipControl.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("features/chatTools.js") > isolatedScript.js.indexOf("features/rewardAutoCollect.js")
    );
    assert.ok(
        isolatedScript.js.indexOf("features/chatTools.js") < isolatedScript.js.indexOf("features/videoSearch.js")
    );
    assert.ok(isolatedScript.js.includes("features/vodCommentTabs.js"));
    for (const modulePath of vodCommentModules) {
        assert.ok(isolatedScript.js.includes(modulePath));
        assert.ok(isolatedScript.js.indexOf(modulePath) < isolatedScript.js.indexOf("features/vodCommentTabs.js"));
    }
    assert.deepEqual(
        vodCommentModules.map((modulePath) => isolatedScript.js.indexOf(modulePath)),
        [...vodCommentModules]
            .map((modulePath) => isolatedScript.js.indexOf(modulePath))
            .sort((left, right) => left - right)
    );
    assert.ok(isolatedScript.js.includes("features/holdSpeed.js"));
    assert.equal(isolatedScript.js.includes("features/shortcutRescue.js"), false);
    assert.equal(fs.existsSync(path.join(repoRoot, "features/shortcutRescue.js")), false);
    assert.ok(
        isolatedScript.js.indexOf("features/skipControl.js") < isolatedScript.js.indexOf("features/holdSpeed.js")
    );
});

async function loadVideoSearchPage(dom) {
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalFeatureModules(dom, "videoSearch");
    evalRepoScript(dom, "features", "videoSearch.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    await waitForAsyncCallbacks();
}

async function loadCategoryToolsPage(dom) {
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalFeatureModules(dom, "categoryTools");
    evalRepoScript(dom, "features", "categoryTools.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    await waitForAsyncCallbacks();
}

function setElementRect(el, { left = 0, top = 0, width = 100, height = 40 } = {}) {
    el.getBoundingClientRect = () => ({
        x: left,
        y: top,
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
    });
}

function createCategoryToolsDom(chrome) {
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<nav id="tabs">',
            "<button>라이브</button>",
            "<button>동영상</button>",
            "<button>클립</button>",
            "</nav>",
            '<main id="grid">',
            '<article id="card-a"><a href="/live/channel-a"><strong>Alpha live</strong><span>LIVE 10명</span></a></article>',
            '<article id="card-b"><a href="/live/channel-b"><strong>Beta live</strong><span>LIVE 20명</span></a></article>',
            "</main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/category/game/test/lives",
        chrome
    );
    const { document } = dom.window;
    setElementRect(document.getElementById("tabs"), { left: 16, top: 20, width: 360, height: 40 });
    document.querySelectorAll("#tabs button").forEach((button, index) => {
        setElementRect(button, { left: 24 + index * 80, top: 24, width: 70, height: 32 });
    });
    setElementRect(document.getElementById("grid"), { left: 16, top: 100, width: 760, height: 560 });
    setElementRect(document.getElementById("card-a"), { left: 24, top: 120, width: 320, height: 180 });
    setElementRect(document.querySelector('#card-a a[href="/live/channel-a"]'), {
        left: 24,
        top: 120,
        width: 320,
        height: 180,
    });
    setElementRect(document.getElementById("card-b"), { left: 24, top: 5000, width: 320, height: 180 });
    setElementRect(document.querySelector('#card-b a[href="/live/channel-b"]'), {
        left: 24,
        top: 5000,
        width: 320,
        height: 180,
    });
    return dom;
}

function createGlobalLivesDom(chrome, { nestedScroll = false } = {}) {
    const scrollOpen = nestedScroll ? '<div id="scroll-shell" style="overflow-y:auto">' : "";
    const scrollClose = nestedScroll ? "</div>" : "";
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<section id="global-section">',
            '<nav id="global-tabs"><a href="/lives" aria-current="page">라이브</a><a href="/videos">동영상</a></nav>',
            '<div id="native-filter"><input type="search" placeholder="태그 검색" aria-label="태그 검색"></div>',
            '<div id="sort-row">',
            '<button aria-selected="true">인기</button>',
            "<button>최신</button>",
            "<button>추천</button>",
            "</div>",
            scrollOpen,
            '<main id="grid">',
            '<article id="live-card-a">' +
                '<a class="_thumbnail" href="/live/native-a">' +
                '<picture><source srcset="https://nng-phinf.pstatic.net/a-source.jpg" ' +
                'data-srcset="https://nng-phinf.pstatic.net/a-lazy-source.jpg">' +
                '<img src="https://nng-phinf.pstatic.net/a.jpg" srcset="https://nng-phinf.pstatic.net/a-2x.jpg 2x" ' +
                'data-src="https://nng-phinf.pstatic.net/a-lazy.jpg" width="320" height="180" alt=""></picture></a>' +
                '<a class="_title" href="/live/native-a"><strong class="_live_title">Native A</strong></a>' +
                "<span>LIVE 10명</span>" +
                '<a class="_image" href="/live/native-a">' +
                '<img class="_profile" src="https://nng-phinf.pstatic.net/profile-a.jpg" width="40" height="40" alt="">' +
                '<span class="_blind">Template Channel 채널로 이동</span></a>' +
                '<a class="_channel" href="/live/native-a" aria-label="Template Channel 채널로 이동" ' +
                'title="Template Channel"><span class="_ellipsis"><span class="_text">Template Channel</span></span>' +
                '<span class="_blind">Template Channel 채널로 이동</span>' +
                '<span data-bcgt-follower-wrap="1"><span data-bcgt-follower-badge="1">44.7만</span></span>' +
                "</a></article>",
            '<article id="live-card-b">' +
                '<a class="_thumbnail" href="/live/native-b">' +
                '<picture><source srcset="https://nng-phinf.pstatic.net/b-source.jpg" ' +
                'data-srcset="https://nng-phinf.pstatic.net/b-lazy-source.jpg">' +
                '<img src="https://nng-phinf.pstatic.net/b.jpg" srcset="https://nng-phinf.pstatic.net/b-2x.jpg 2x" ' +
                'data-src="https://nng-phinf.pstatic.net/b-lazy.jpg" width="320" height="180" alt=""></picture></a>' +
                '<a class="_title" href="/live/native-b"><strong class="_live_title">Native B</strong></a>' +
                "<span>LIVE 20명</span>" +
                '<a class="_image" href="/live/native-b">' +
                '<img class="_profile" src="https://nng-phinf.pstatic.net/profile-b.jpg" width="40" height="40" alt="">' +
                '<span class="_blind">Second Template Channel 채널로 이동</span></a>' +
                '<a class="_channel" href="/live/native-b" aria-label="Second Template Channel 채널로 이동" ' +
                'title="Second Template Channel">' +
                '<span class="_ellipsis"><span class="_text">Second Template Channel</span></span>' +
                '<span class="_blind">Second Template Channel 채널로 이동</span>' +
                '<span data-bcgt-follower-wrap="1"><span data-bcgt-follower-badge="1">99.9만</span></span>' +
                "</a></article>",
            '<div id="native-sentinel">Loading</div>',
            "</main>",
            scrollClose,
            "</section>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    setElementRect(document.getElementById("global-section"), { left: 16, top: 96, width: 1160, height: 1200 });
    setElementRect(document.getElementById("global-tabs"), { left: 32, top: 112, width: 1120, height: 48 });
    document.querySelectorAll("#global-tabs a").forEach((tab, index) => {
        setElementRect(tab, { left: 40 + index * 88, top: 120, width: 76, height: 32 });
    });
    setElementRect(document.getElementById("native-filter"), { left: 32, top: 168, width: 1120, height: 68 });
    setElementRect(document.querySelector("#native-filter input"), { left: 896, top: 184, width: 240, height: 36 });
    setElementRect(document.getElementById("sort-row"), { left: 32, top: 209, width: 1120, height: 44 });
    document.querySelectorAll("#sort-row button").forEach((button, index) => {
        setElementRect(button, { left: 40 + index * 70, top: 215, width: 60, height: 32 });
    });
    setElementRect(document.getElementById("grid"), { left: 32, top: 280, width: 1120, height: 900 });
    setElementRect(document.getElementById("live-card-a"), { left: 40, top: 300, width: 320, height: 240 });
    setElementRect(document.querySelector("#live-card-a a._thumbnail"), {
        left: 40,
        top: 300,
        width: 320,
        height: 180,
    });
    setElementRect(document.getElementById("live-card-b"), { left: 384, top: 300, width: 320, height: 240 });
    setElementRect(document.querySelector("#live-card-b a._thumbnail"), {
        left: 384,
        top: 300,
        width: 320,
        height: 180,
    });
    // global-lives 카드 판정은 링크 내부 미디어의 실제 rect(120x70 이상)를 요구한다.
    setElementRect(document.querySelector("#live-card-a img"), { left: 40, top: 300, width: 320, height: 180 });
    setElementRect(document.querySelector("#live-card-b img"), { left: 384, top: 300, width: 320, height: 180 });

    const getDefaultRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
    dom.window.HTMLElement.prototype.getBoundingClientRect = function getFixtureRect() {
        if (this.id === "cheese-spanner-category-tools") {
            return {
                x: 300,
                y: 213,
                left: 300,
                top: 213,
                right: 820,
                bottom: 253,
                width: 520,
                height: 40,
            };
        }
        return getDefaultRect.call(this);
    };
    if (nestedScroll) {
        const shell = document.getElementById("scroll-shell");
        Object.defineProperties(shell, {
            clientHeight: { configurable: true, value: 600 },
            scrollHeight: { configurable: true, value: 2400 },
        });
    }
    return dom;
}

// 주입 카드가 경과 시간 배지 interval을 살려두므로, 기능을 꺼서 타이머를 정리하고 창을 닫는다.
async function closeCategoryToolsFixture(dom, chrome) {
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ categoryToolsEnabled: { newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    dom.window.close();
}

const DEFAULT_GLOBAL_LIVES_FIXTURE = [
    {
        liveId: 500000,
        openDate: "2026-04-01 01:00:00",
        adult: false,
        channelId: "old-1",
        channelName: "Old Channel One",
        title: "Oldest live",
        views: 250,
    },
    {
        liveId: 500500,
        openDate: "2026-04-03 01:00:00",
        adult: false,
        channelId: "old-2",
        channelName: "Old Channel Two",
        title: "Second oldest",
        views: 50,
    },
    { liveId: 501000, openDate: "2026-04-05 01:00:00", adult: true, channelId: "old-adult", title: "Adult live" },
    ...Array.from({ length: 9 }, (_, index) => ({
        liveId: 999991 + index,
        openDate: `2026-07-06 0${index}:00:00`,
        adult: false,
        channelId: `new-${index}`,
        title: `Recent ${index}`,
    })),
];

// /v1/lives 목업: liveId가 openDate와 단조 증가하는 가상 라이브 목록.
// 커서(liveId) 미만을 내림차순으로 페이지네이션해 실제 API의 커서 점프 동작을 흉내 낸다.
function createGlobalLivesApiMock(lives = DEFAULT_GLOBAL_LIVES_FIXTURE) {
    return function livesResponse(href) {
        const url = new URL(href);
        const size = Number(url.searchParams.get("size")) || 50;
        const cursor = url.searchParams.get("liveId");
        let rows = lives.slice().sort((a, b) => b.liveId - a.liveId);
        if (cursor !== null) rows = rows.filter((row) => row.liveId < Number(cursor));
        const pageRows = rows.slice(0, size);
        const hasMore = rows.length > pageRows.length;
        return {
            content: {
                data: pageRows.map((row) => ({
                    liveId: row.liveId,
                    liveTitle: row.title,
                    liveImageUrl: row.imageUrl || `https://nng-phinf.pstatic.net/${row.channelId}_{type}.jpg`,
                    concurrentUserCount: row.views ?? 5,
                    openDate: row.openDate,
                    adult: row.adult,
                    tags: [],
                    liveCategoryValue: "테스트",
                    channel: {
                        channelId: row.channelId,
                        channelName: row.channelName || row.channelId,
                        channelImageUrl: row.channelImageUrl || "",
                    },
                })),
                page: hasMore
                    ? { next: { concurrentUserCount: 0, liveId: pageRows[pageRows.length - 1].liveId } }
                    : { next: null },
            },
        };
    };
}

function createVideoSearchDom(chrome) {
    return createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main id="app">',
            '<section id="grid">',
            '<article><a href="/video/100"><strong>Existing 100</strong><span>1:00</span></a></article>',
            '<article><a href="/video/101"><strong>Existing 101</strong><span>1:00</span></a></article>',
            "</section>",
            "</main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/0123456789abcdef0123456789abcdef/videos",
        chrome
    );
}

function getVideoSearchInput(dom) {
    return dom.window.document.querySelector("#cheese-spanner-video-search-bar input");
}

function searchVideoSearchInput(dom, value) {
    const input = getVideoSearchInput(dom);
    assert.ok(input);
    input.value = value;
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

test("category filter stays open during automatic refresh and closes only on user outside clicks or its toggle", async (t) => {
    const chrome = createFakeChrome({
        sync: { categoryToolsFollowerBadgesEnabled: false, categoryToolsLiveElapsedEnabled: false },
    });
    const dom = createCategoryToolsDom(chrome);
    t.after(() => closeCategoryToolsFixture(dom, chrome));
    const { document } = dom.window;
    const intervals = captureIntervals(dom);
    const sidebar = document.createElement("aside");
    sidebar.innerHTML = '<a href="/following">팔로잉</a><button type="button" aria-label="새로고침">새로고침</button>';
    document.body.appendChild(sidebar);
    const refreshButton = sidebar.querySelector("button");
    let refreshes = 0;
    refreshButton.addEventListener("click", () => refreshes++);
    dom.window.fetch = async () => ({ ok: true, json: async () => ({ content: { data: [], page: { next: null } } }) });

    // jsdom clicks are untrusted. Capture document listeners to exercise the user-origin branch explicitly.
    const documentClicks = [];
    const addEventListener = document.addEventListener.bind(document);
    document.addEventListener = (type, listener, options) => {
        if (type === "click") documentClicks.push(listener);
        addEventListener(type, listener, options);
    };
    const userClick = (target, detail = 1) => {
        for (const listener of documentClicks) listener({ target, isTrusted: true, detail });
    };

    await loadCategoryToolsPage(dom);
    await waitForCondition(() => document.getElementById("cheese-spanner-category-tools"));
    evalRepoScript(dom, "features", "followingRefresh.js");
    const bar = document.getElementById("cheese-spanner-category-tools");
    const menu = document.getElementById("cheese-spanner-category-filter-menu");
    const filter = bar.querySelector(".bcgt-filter");
    const assertOpen = () => {
        assert.equal(bar.getAttribute("data-menu-open"), "1");
        assert.equal(menu.getAttribute("data-open"), "1");
    };
    const assertClosed = () => {
        assert.equal(bar.getAttribute("data-menu-open"), "0");
        assert.equal(menu.getAttribute("data-open"), "0");
    };

    filter.click();
    assertOpen();
    const refreshTimer = intervals.find((entry) => entry.ms === 30000 && !entry.cleared);
    assert.ok(refreshTimer);
    refreshTimer.fn();
    assert.equal(refreshes, 1, "automatic sidebar refresh still runs");
    assertOpen();
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    assert.equal(refreshes, 2, "returning to the visible tab still refreshes the sidebar");
    assertOpen();

    const minMode = menu.querySelector('.bcgt-mode[data-filter-kind="views"][data-filter-mode="min"]');
    userClick(minMode);
    minMode.click();
    assertOpen();
    const preset = menu.querySelector('.bcgt-quick[data-filter-kind="views"][data-filter-value="100"]');
    userClick(preset);
    preset.click();
    assertOpen();
    const input = menu.querySelector('[data-filter-value-input="views"]');
    userClick(input);
    input.value = "200";
    dispatch(dom, input, "input");
    assertOpen();
    menu.querySelector("[data-filter-reset]").click();
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    menu.dispatchEvent(new dom.window.MouseEvent("mouseleave"));
    assertOpen();

    userClick(filter.querySelector("span"));
    assertOpen();
    filter.click();
    assertClosed();
    for (const [target, detail] of [
        [refreshButton, 1],
        [refreshButton, 0],
        [bar.querySelector("input"), 1],
    ]) {
        filter.click();
        assertOpen();
        userClick(target, detail);
        assertClosed();
    }
});

test("category injected search results join the current pass without rescanning the card list", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            categoryToolsFollowerBadgesEnabled: true,
            categoryToolsFollowerFetchDelayMs: 0,
            categoryToolsLiveElapsedEnabled: true,
        },
    });
    const dom = createGlobalLivesDom(chrome);
    t.after(() => closeCategoryToolsFixture(dom, chrome));
    const { document } = dom.window;
    const response = createGlobalLivesApiMock(
        ["a", "b", "c"].map((id, index) => ({
            liveId: 100 + index,
            openDate: "2026-07-10 10:00:00",
            channelId: "native-" + id,
            channelName: "Channel " + id,
            title: "Match " + id,
            views: 10,
        }))
    );
    dom.window.fetch = async (url) => ({
        ok: true,
        json: async () =>
            String(url).includes("/v1/channels/") ? { content: { followerCount: 100 } } : response(String(url)),
    });
    await loadCategoryToolsPage(dom);
    await waitForCondition(() => document.querySelectorAll('[data-bcgt-card="1"]').length === 2);
    await waitForCondition(
        () => document.querySelector('#live-card-a [data-bcgt-follower-badge="1"]')?.title === "팔로워 100명"
    );
    const badgeWrap = document.querySelector('#live-card-a [data-bcgt-follower-wrap="1"]');
    const queryBadge = badgeWrap.querySelector.bind(badgeWrap);
    let badgeReads = 0;
    badgeWrap.querySelector = (selector) => {
        const result = queryBadge(selector);
        if (result?.getAttribute("data-bcgt-follower-badge") === "1") badgeReads++;
        return result;
    };
    const thumbnail = document.querySelector("#live-card-a ._thumbnail");
    const queryElapsed = thumbnail.querySelector.bind(thumbnail);
    let elapsedReads = 0;
    thumbnail.querySelector = (selector) => {
        const result = queryElapsed(selector);
        if (result?.getAttribute("data-bcgt-live-elapsed-badge") === "1") elapsedReads++;
        return result;
    };
    const grid = document.getElementById("grid");
    const append = grid.appendChild.bind(grid);
    let inserted = false;
    let rescans = 0;
    grid.appendChild = (node) => {
        if (node.querySelector?.('[data-bcgt-injected="1"]')) inserted = true;
        return append(node);
    };
    for (const root of [grid, ...grid.querySelectorAll("article")]) {
        const queryAll = root.querySelectorAll.bind(root);
        root.querySelectorAll = (selector) => {
            const result = queryAll(selector);
            if (inserted && result.length && [...result].every((node) => node.tagName === "A")) rescans++;
            return result;
        };
    }
    const input = document.querySelector('#cheese-spanner-category-tools input[type="search"]');
    input.value = "Match";
    dispatch(dom, input, "input");
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitForCondition(() => document.querySelector(".bcgt-status")?.textContent === "확인한 3개 중 3개");
    assert.equal(inserted, true);
    assert.equal(elapsedReads, 1, "the elapsed badge is synchronized once per filtered apply");
    assert.equal(badgeReads, 1, "a filtered apply visits the existing badge once after computing its rows");
    assert.equal(rescans, 0, "new cards are consumed directly, without another full card enumeration");
    const injected = document.querySelector('[data-bcgt-injected="1"]');
    assert.equal(injected.getAttribute("data-bcgt-card-id"), "native-c");
    assert.notEqual(injected.getAttribute("data-bcgt-hide"), "1");
});

test("category search bounds injected cards and continues cached results on scroll", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            globalLiveCountEnabled: true,
            categoryToolsFollowerBadgesEnabled: false,
            categoryToolsLiveElapsedEnabled: false,
        },
    });
    const dom = createGlobalLivesDom(chrome);
    t.after(() => closeCategoryToolsFixture(dom, chrome));
    const clock = useFakePerformanceNow(dom);
    const { document } = dom.window;
    const grid = document.getElementById("grid");
    setElementRect(grid, { left: 32, top: 280, width: 1120, height: 4000 });
    setElementRect(document.getElementById("global-section"), { left: 16, top: 96, width: 1160, height: 4600 });
    const thumbnail =
        "https://livecloud-thumb.akamaized.net/chzzk/livecloud/KR/stream/26428721/live/21061396/record/58999967/thumbnail/image_{type}.jpg";
    const response = createGlobalLivesApiMock(
        Array.from({ length: 150 }, (_, index) => ({
            liveId: 1000 - index,
            channelId: index === 0 ? "native-a" : index === 1 ? "native-b" : `match-${index}`,
            title: `Match ${index}`,
            views: 20,
            imageUrl: thumbnail,
            channelImageUrl: "https://nng-phinf.pstatic.net/MjAy/image.png",
        }))
    );
    let requests = 0;
    dom.window.fetch = async (url) => {
        requests++;
        return { ok: true, json: async () => response(String(url)) };
    };
    await loadCategoryToolsPage(dom);
    await waitForCondition(() => document.querySelector(".bcgt-live-count")?.textContent.includes("150"));
    const input = document.querySelector('#cheese-spanner-category-tools input[type="search"]');
    input.value = "Match";
    dispatch(dom, input, "input");
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitForCondition(() => document.querySelector(".bcgt-status")?.textContent.startsWith("확인한 150개 중 "));
    const injected = () => [...grid.querySelectorAll('[data-bcgt-injected="1"]')];
    const firstCount = injected().length;
    assert.ok(firstCount > 0 && firstCount <= 24, `first render should be bounded, got ${firstCount}`);
    const image = injected()[0].querySelector("a._thumbnail img");
    assert.equal(image.getAttribute("src"), thumbnail.replace("{type}", "720"));
    assert.equal(image.getAttribute("loading"), "lazy");
    assert.equal(image.getAttribute("decoding"), "async");
    assert.equal(
        injected()[0].querySelector("img._profile").getAttribute("src"),
        "https://nng-phinf.pstatic.net/MjAy/image.png?type=f160_160_na"
    );
    const requestsBeforeScroll = requests;
    let previousCount = firstCount;
    grid.getBoundingClientRect = () => ({
        left: 32,
        top: 0,
        width: 1120,
        height: 200,
        bottom: injected().length > previousCount ? 4000 : 200,
        right: 1152,
    });
    while (injected().length < 148) {
        previousCount = injected().length;
        clock.advance(1000);
        dom.window.dispatchEvent(new dom.window.Event("scroll"));
        await waitForCondition(() => injected().length > previousCount);
        assert.ok(injected().length <= previousCount + 24, "scroll adds only one bounded render batch");
    }
    await waitForCondition(() => document.querySelector(".bcgt-status")?.textContent === "확인한 150개 중 150개");
    assert.equal(new Set(injected().map((card) => card.getAttribute("data-bcgt-card-id"))).size, 148);
    assert.equal(requests, requestsBeforeScroll, "cached pages should not be fetched again");
    input.value = "No matching broadcast";
    dispatch(dom, input, "input");
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitForCondition(() => document.querySelector(".bcgt-status")?.textContent.endsWith(" 중 0개"));
    assert.equal(injected().length, 0, "a new query discards obsolete extension-owned cards");
});

test("category tools hydrates newly visible follower badges on scroll without a full apply pass", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            categoryToolsFollowerFetchDelayMs: 0,
            categoryToolsFollowerFetchMaxPerPass: 10,
        },
    });
    const dom = createCategoryToolsDom(chrome);
    t.after(() => closeCategoryToolsFixture(dom, chrome));
    const clock = useFakePerformanceNow(dom);
    const { document } = dom.window;
    const requests = [];

    dom.window.fetch = async (url) => {
        const href = String(url);
        requests.push(href);

        if (href.includes("/v2/categories/")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        data: [
                            {
                                liveTitle: "Alpha live",
                                concurrentUserCount: 10,
                                channel: { channelId: "channel-a", channelName: "Alpha" },
                            },
                            {
                                liveTitle: "Beta live",
                                concurrentUserCount: 20,
                                channel: { channelId: "channel-b", channelName: "Beta" },
                            },
                        ],
                        page: { next: null },
                    },
                }),
            };
        }

        const channelId = decodeURIComponent(href.match(/\/v1\/channels\/([^/?#]+)/)?.[1] || "");
        return {
            ok: true,
            json: async () => ({
                content: {
                    followerCount: channelId === "channel-a" ? 100 : 200,
                },
            }),
        };
    };

    await loadCategoryToolsPage(dom);

    await waitForCondition(() => requests.some((href) => href.includes("/v1/channels/channel-a")));
    assert.equal(requests.filter((href) => href.includes("/v2/categories/")).length, 1);
    assert.equal(
        requests.some((href) => href.includes("/v1/channels/channel-b")),
        false
    );

    let cardScans = 0;
    for (const root of [document.getElementById("grid"), ...document.querySelectorAll("#grid article")]) {
        const queryAll = root.querySelectorAll.bind(root);
        root.querySelectorAll = (selector) => {
            const result = queryAll(selector);
            if (result.length && [...result].every((node) => node.tagName === "A")) cardScans++;
            return result;
        };
    }

    clock.advance(1000);
    setElementRect(document.getElementById("card-b"), { left: 24, top: 220, width: 320, height: 180 });
    setElementRect(document.querySelector('#card-b a[href="/live/channel-b"]'), {
        left: 24,
        top: 220,
        width: 320,
        height: 180,
    });
    dom.window.dispatchEvent(new dom.window.Event("scroll"));

    await waitForCondition(() => requests.some((href) => href.includes("/v1/channels/channel-b")));
    assert.equal(cardScans, 0, "scroll hydration uses the remembered rows instead of scanning the card list");
    assert.equal(requests.filter((href) => href.includes("/v2/categories/")).length, 1);
    assert.deepEqual(
        requests
            .filter((href) => href.includes("/v1/channels/"))
            .map((href) => decodeURIComponent(href.match(/\/v1\/channels\/([^/?#]+)/)?.[1] || "")),
        ["channel-a", "channel-b"]
    );
});

test("category follower filtering continues candidates that do not yet have a DOM card", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            categoryToolsFollowerBadgesEnabled: false,
            categoryToolsLiveElapsedEnabled: false,
            categoryToolsFollowerFetchMaxPerPass: 2,
            categoryToolsFollowerFetchDelayMs: 0,
        },
    });
    const dom = createGlobalLivesDom(chrome);
    t.after(() => closeCategoryToolsFixture(dom, chrome));
    const { document } = dom.window;
    const counts = new Map();
    const response = createGlobalLivesApiMock(
        ["native-a", "native-b", "candidate-c"].map((channelId, i) => ({
            channelId,
            liveId: 300 - i,
            title: channelId,
            views: 10,
        }))
    );
    dom.window.fetch = async (url) => {
        const match = String(url).match(/\/channels\/([^/]+)\/followers\/count/);
        if (!match) return { ok: true, json: async () => response(String(url)) };
        assert.equal(counts.has(match[1]), false, "a channel lookup is not duplicated");
        return new Promise((resolve) =>
            counts.set(match[1], (count) =>
                resolve({ ok: true, json: async () => ({ content: { followerCount: count } }) })
            )
        );
    };
    await loadCategoryToolsPage(dom);
    await waitForCondition(() => document.querySelector('[data-filter-min-input="followers"]'));
    const minimum = document.querySelector('[data-filter-min-input="followers"]');
    minimum.value = "1";
    dispatch(dom, minimum, "input");
    await waitForCondition(() => counts.size === 2);
    assert.equal(document.querySelector('[data-bcgt-empty="1"]').textContent, "조건에 맞는 방송 확인 중…");
    counts.get("native-a")(0);
    counts.get("native-b")(0);
    await waitForCondition(() => counts.has("candidate-c"));
    counts.get("candidate-c")(1000);
    await waitForCondition(() => document.querySelector(".bcgt-status")?.textContent === "확인한 3개 중 1개");
    assert.ok(document.querySelector('[data-bcgt-injected="1"][data-bcgt-card-id="candidate-c"]'));
    assert.equal(document.querySelector(".bcgt-status").textContent, "확인한 3개 중 1개");
    assert.equal(counts.size, 3);
});

test("global lives category exclusions sit at the right end of the native sort row", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            categoryToolsFollowerBadgesEnabled: false,
            categoryToolsLiveElapsedEnabled: false,
        },
    });
    const dom = createGlobalLivesDom(chrome);
    t.after(() => closeCategoryToolsFixture(dom, chrome));
    const { document } = dom.window;
    const response = createGlobalLivesApiMock(
        ["native-a", "native-b"].map((channelId, i) => ({
            channelId,
            liveId: 500 - i,
            title: `Native ${i}`,
            views: 10,
        }))
    );
    dom.window.fetch = async (url) => ({ ok: true, json: async () => response(String(url)) });
    await loadCategoryToolsPage(dom);
    await waitForCondition(() => document.getElementById("cheese-spanner-category-exclusions"));
    const sortRow = document.getElementById("sort-row");
    const summary = document.getElementById("cheese-spanner-category-exclusions");
    assert.equal(summary.parentElement, sortRow, "the exclusion row shares the sort buttons' line");
    assert.equal(sortRow.lastElementChild, summary, "chips and the add button stay at the right end");
    assert.equal(summary.getAttribute("data-placement"), "sort-line");
    assert.equal(sortRow.getAttribute("data-bcgt-exclusion-host"), "1");
    assert.ok(summary.querySelector("[data-category-add-open]"));
    assert.equal(document.getElementById("cheese-spanner-category-tools").contains(summary), false);
    assert.deepEqual(
        [...sortRow.querySelectorAll(":scope > button")].map((button) => button.textContent),
        ["인기", "최신", "추천"],
        "native sort buttons are preserved before the exclusion row"
    );
});

test("category tools respect the currently observed viewer-order tab labels", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            categoryToolsFollowerBadgesEnabled: false,
            categoryToolsLiveElapsedEnabled: false,
        },
    });
    const dom = createGlobalLivesDom(chrome);
    t.after(() => closeCategoryToolsFixture(dom, chrome));
    const { document } = dom.window;
    const sortRow = document.getElementById("sort-row");
    sortRow.innerHTML = ["시청자순", "시청자역순", "최신순", "추천순"]
        .map((label, i) => `<button role="tab" aria-selected="${i === 0}">${label}</button>`)
        .join("");
    const tabs = [...sortRow.children];
    tabs.forEach((tab, i) => setElementRect(tab, { left: 40 + i * 100, top: 215, width: 90, height: 32 }));
    const response = createGlobalLivesApiMock(
        ["native-a", "native-b", "native-c"].map((channelId, i) => ({
            channelId,
            liveId: 500 - i,
            title: `Native ${i}`,
            views: 10,
        }))
    );
    dom.window.fetch = async (url) => ({ ok: true, json: async () => response(String(url)) });
    await loadCategoryToolsPage(dom);
    await waitForCondition(() => document.querySelector("#cheese-spanner-category-tools input"));
    const input = document.querySelector("#cheese-spanner-category-tools input");
    input.value = "Native";
    dispatch(dom, input, "input");
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitForCondition(() => document.querySelector(".bcgt-status")?.textContent === "확인한 3개 중 3개");
    tabs[0].setAttribute("aria-selected", "false");
    tabs[1].setAttribute("aria-selected", "true");
    tabs[1].click();
    await waitForCondition(() => document.querySelector(".bcgt-status")?.textContent === "확인한 2개 중 2개");
    assert.equal(
        document.querySelector('[data-bcgt-injected="1"]'),
        null,
        "a popularity API card must not be inserted into the reversed native list"
    );
});

test("injected live cards replace the template broadcast in hidden labels and attributes", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            categoryToolsFollowerBadgesEnabled: false,
            categoryToolsLiveElapsedEnabled: false,
        },
    });
    const dom = createGlobalLivesDom(chrome);
    t.after(() => closeCategoryToolsFixture(dom, chrome));
    const { document } = dom.window;
    // 실제 /lives 접근성 트리에서 복제 카드의 썸네일 링크 이름에 템플릿 방송 제목이 남은 관측을 재현한다.
    for (const [cardId, title, channelName] of [
        ["live-card-a", "Native A", "Template Channel"],
        ["live-card-b", "Native B", "Second Template Channel"],
    ]) {
        const card = document.getElementById(cardId);
        const thumbnail = card.querySelector("a._thumbnail");
        thumbnail.setAttribute("title", title);
        thumbnail.querySelector("img").setAttribute("alt", title);
        thumbnail.insertAdjacentHTML("beforeend", `<span class="_blind">${title}로 이동</span>`);
        card.querySelector("img._profile").setAttribute("alt", channelName);
    }
    const response = createGlobalLivesApiMock([
        { channelId: "native-a", channelName: "API Channel A", liveId: 503, title: "API A", views: 30 },
        { channelId: "native-b", channelName: "API Channel B", liveId: 502, title: "API B", views: 20 },
        { channelId: "fresh-c", channelName: "Fresh Channel", liveId: 501, title: "Fresh title", views: 10 },
    ]);
    dom.window.fetch = async (url) => ({ ok: true, json: async () => response(String(url)) });
    await loadCategoryToolsPage(dom);
    await waitForCondition(() => document.querySelector("#cheese-spanner-category-tools input"));
    const input = document.querySelector("#cheese-spanner-category-tools input");
    input.value = "Fresh";
    dispatch(dom, input, "input");
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitForCondition(() => document.querySelector('[data-bcgt-injected="1"][data-bcgt-card-id="fresh-c"]'), {
        timeoutMs: 3000,
    });

    const injected = document.querySelector('[data-bcgt-injected="1"][data-bcgt-card-id="fresh-c"]');
    const labels = [];
    for (const element of injected.querySelectorAll("*")) {
        for (const attr of ["aria-label", "title", "alt"]) {
            if (element.hasAttribute(attr)) labels.push(element.getAttribute(attr));
        }
    }
    for (const label of injected.querySelectorAll("._blind")) labels.push(label.textContent);
    for (const stale of ["Native A", "Native B", "Template Channel"]) {
        assert.equal(
            labels.some((label) => label.includes(stale)),
            false,
            `${stale} must not remain in ${JSON.stringify(labels)}`
        );
    }
    const thumbnail = injected.querySelector("a._thumbnail");
    assert.equal(thumbnail.getAttribute("title"), "Fresh title");
    assert.equal(thumbnail.querySelector("img").getAttribute("alt"), "Fresh title");
    assert.equal(thumbnail.querySelector("._blind").textContent, "Fresh title로 이동");
    assert.equal(injected.querySelector("img._profile").getAttribute("alt"), "Fresh Channel");
    assert.equal(injected.querySelector("a._channel").getAttribute("aria-label"), "Fresh Channel 채널로 이동");
});

test("global lives duration filter uses openDate and keeps the native list path", async () => {
    const chrome = createFakeChrome({ sync: { categoryToolsFollowerBadgesEnabled: false } });
    const dom = createGlobalLivesDom(chrome);
    const now = Date.parse("2026-07-10T12:00:00Z");
    dom.window.Date.now = () => now;

    const { document } = dom.window;
    const grid = document.getElementById("grid");
    const sentinel = document.getElementById("native-sentinel");
    const addNativeCard = ({ cardId, channelId, title, top }) => {
        const card = document.getElementById("live-card-b").cloneNode(true);
        card.id = cardId;
        for (const anchor of card.querySelectorAll("a[href]")) {
            anchor.setAttribute("href", "/live/" + channelId);
        }
        card.querySelector("._live_title").textContent = title;
        grid.insertBefore(card, sentinel);
        setElementRect(card, { left: 40, top, width: 320, height: 240 });
        setElementRect(card.querySelector("a._thumbnail"), { left: 40, top, width: 320, height: 180 });
        setElementRect(card.querySelector("img"), { left: 40, top, width: 320, height: 180 });
        return card;
    };
    const missingDateCard = addNativeCard({
        cardId: "live-card-missing",
        channelId: "native-missing",
        title: "Missing open date",
        top: 560,
    });
    const futureDateCard = addNativeCard({
        cardId: "live-card-future",
        channelId: "native-future",
        title: "Future open date",
        top: 820,
    });

    const livesResponse = createGlobalLivesApiMock([
        {
            liveId: 500005,
            openDate: "2026-07-10T09:00:00Z",
            adult: false,
            channelId: "native-a",
            channelName: "Native Channel A",
            title: "Native A metadata",
            views: 250,
        },
        {
            liveId: 500004,
            openDate: "2026-07-10T11:30:00Z",
            adult: false,
            channelId: "native-b",
            channelName: "Native Channel B",
            title: "Native B metadata",
            views: 50,
        },
        {
            liveId: 500003,
            openDate: "",
            adult: false,
            channelId: "native-missing",
            channelName: "Missing Date Channel",
            title: "Missing date metadata",
            views: 30,
        },
        {
            liveId: 500002,
            openDate: "2026-07-10T13:00:00Z",
            adult: false,
            channelId: "native-future",
            channelName: "Future Date Channel",
            title: "Future date metadata",
            views: 20,
        },
        {
            liveId: 500001,
            openDate: "2026-07-10T08:30:00Z",
            adult: false,
            channelId: "injected-pass",
            channelName: "Duration Match Channel",
            title: "Injected duration match",
            views: 100,
            imageUrl: "https://evil.example/injected.jpg",
            channelImageUrl: "https://evil.example/profile.jpg",
        },
    ]);
    const requests = [];
    dom.window.fetch = async (url) => {
        const href = String(url);
        requests.push(href);
        if (href.includes("/v1/lives")) {
            return { ok: true, json: async () => livesResponse(href) };
        }
        return { ok: true, json: async () => ({ content: {} }) };
    };

    await loadCategoryToolsPage(dom);

    try {
        await waitForCondition(() => document.querySelector('.bcgt-quick[data-filter-kind="duration"]'));

        assert.equal(document.querySelector('[data-bcgt-time-chip="1"]'), null);
        assert.equal(
            requests.some((href) => href.includes("sortType=LATEST")),
            false
        );

        const toolbar = document.getElementById("cheese-spanner-category-tools");
        const filterButton = toolbar.querySelector(".bcgt-filter");
        filterButton.click();

        const menu = document.getElementById("cheese-spanner-category-filter-menu");
        const durationGroup = menu.querySelector('[data-filter-group="duration"]');
        assert.equal(durationGroup.hidden, false);
        assert.equal(menu.getAttribute("data-open"), "1");

        const durationQuickValues = Array.from(
            menu.querySelectorAll('.bcgt-quick[data-filter-kind="duration"]'),
            (button) => [button.getAttribute("data-filter-value"), button.textContent]
        );
        assert.deepEqual(durationQuickValues, [
            ["3600", "1시간"],
            ["7200", "2시간"],
            ["14400", "4시간"],
            ["21600", "6시간"],
            ["43200", "12시간"],
            ["86400", "24시간"],
        ]);

        menu.querySelector('.bcgt-mode[data-filter-kind="duration"][data-filter-mode="range"]').click();
        const durationMin = menu.querySelector('[data-filter-min-input="duration"]');
        const durationMax = menu.querySelector('[data-filter-max-input="duration"]');
        assert.equal(durationMin.closest("[data-filter-body]").hidden, false, "range inputs appear in range mode");
        durationMin.value = "2";
        durationMin.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        durationMax.value = "4";
        durationMax.dispatchEvent(new dom.window.Event("input", { bubbles: true }));

        await waitForCondition(
            () =>
                document.getElementById("live-card-a").getAttribute("data-bcgt-hide") !== "1" &&
                document.getElementById("live-card-b").getAttribute("data-bcgt-hide") === "1" &&
                missingDateCard.getAttribute("data-bcgt-hide") === "1" &&
                futureDateCard.getAttribute("data-bcgt-hide") === "1" &&
                document.querySelector('[data-bcgt-injected="1"][data-bcgt-card-id="injected-pass"]'),
            { timeoutMs: 3000 }
        );

        assert.equal(toolbar.querySelector(".bcgt-filter-label").textContent, "필터 1");
        assert.deepEqual(
            Array.from(
                document.querySelectorAll("#cheese-spanner-category-filter-chips .bcgt-chip-body"),
                (chip) => chip.textContent
            ),
            ["진행 2~4시간"]
        );
        const injected = document.querySelector('[data-bcgt-injected="1"][data-bcgt-card-id="injected-pass"]');
        const injectedChannel = injected.querySelector("a._channel");
        const injectedPreviewHost = injected.querySelector('[data-bcgt-live-preview-host="1"]');
        assert.equal(injected.querySelector("a._title").textContent, "Injected duration match");
        assert.equal(injected.getAttribute("data-bcgt-live-id"), "500001");
        assert.equal(injected.getAttribute("data-bcgt-channel-id"), "injected-pass");
        assert.ok(injectedPreviewHost);
        assert.equal(injectedPreviewHost.getAttribute("href"), "/live/injected-pass");
        assert.equal(injectedChannel.querySelector("._text").textContent, "Duration Match Channel");
        assert.equal(injectedChannel.getAttribute("href"), "/live/injected-pass");
        assert.equal(injectedChannel.getAttribute("aria-label"), "Duration Match Channel 채널로 이동");
        assert.equal(injected.querySelector('[data-bcgt-follower-badge="1"]'), null);
        const injectedThumbnail = injected.querySelector("a._thumbnail img");
        const injectedThumbnailSource = injected.querySelector("a._thumbnail source");
        for (const attr of [
            "src",
            "srcset",
            "data-src",
            "data-original",
            "data-lazy-src",
            "data-srcset",
            "data-lazy-srcset",
        ]) {
            assert.equal(injectedThumbnail.hasAttribute(attr), false);
            assert.equal(injectedThumbnailSource.hasAttribute(attr), false);
        }
        const injectedProfile = injected.querySelector("img._profile");
        assert.match(injectedProfile.getAttribute("src"), /^data:image\/svg\+xml,/);
        assert.equal(injected.innerHTML.includes("evil.example"), false);

        durationMin.value = "0.25";
        durationMin.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        durationMax.value = "1";
        durationMax.dispatchEvent(new dom.window.Event("input", { bubbles: true }));

        await waitForCondition(
            () =>
                document.getElementById("live-card-a").getAttribute("data-bcgt-hide") === "1" &&
                document.getElementById("live-card-b").getAttribute("data-bcgt-hide") !== "1" &&
                missingDateCard.getAttribute("data-bcgt-hide") === "1" &&
                futureDateCard.getAttribute("data-bcgt-hide") === "1" &&
                !injected.isConnected,
            { timeoutMs: 3000 }
        );
        assert.equal(toolbar.querySelector(".bcgt-filter-label").textContent, "필터 1");

        menu.querySelector("[data-filter-reset]").click();
        await waitForCondition(
            () =>
                document.querySelector('[data-bcgt-injected="1"]') === null &&
                [
                    document.getElementById("live-card-a"),
                    document.getElementById("live-card-b"),
                    missingDateCard,
                    futureDateCard,
                ].every((card) => card.getAttribute("data-bcgt-hide") !== "1"),
            { timeoutMs: 3000 }
        );

        assert.equal(toolbar.querySelector(".bcgt-filter-label").textContent, "필터");
        assert.equal(toolbar.getAttribute("data-has-filter"), "0");
        assert.equal(document.querySelector('[data-bcgt-time-chip="1"]'), null);
        assert.equal(
            requests.some((href) => href.includes("sortType=LATEST")),
            false
        );
    } finally {
        await closeCategoryToolsFixture(dom, chrome);
    }
});

test("video search stores the comment device id in extension storage only", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0 } });
    const dom = createVideoSearchDom(chrome);
    const requests = [];

    dom.window.fetch = async (url, init = {}) => {
        requests.push({ url: String(url), init });
        if (String(url).includes("/videos?")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        data: [{ videoNo: "200", videoTitle: "unmatched title" }],
                        last: true,
                    },
                }),
            };
        }
        return {
            ok: true,
            json: async () => ({
                content: {
                    comments: {
                        data: [{ comment: { content: "needle comment" } }],
                    },
                },
            }),
        };
    };

    await loadVideoSearchPage(dom);
    await waitForCondition(() => getVideoSearchInput(dom));

    searchVideoSearchInput(dom, "needle");
    await waitForCondition(() => requests.some((request) => request.init?.headers?.deviceId));

    const commentRequest = requests.find((request) => request.init?.headers?.deviceId);
    assert.ok(commentRequest.init.headers.deviceId);
    assert.equal(chrome.testState.local.betterchzzkCommentDeviceId, commentRequest.init.headers.deviceId);
    assert.equal(dom.window.localStorage.getItem("cheese-spanner-comment-device-id"), null);
});

test("video search skips generic comment and progress fallbacks", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0 } });
    const dom = createVideoSearchDom(chrome);
    const { document } = dom.window;
    const requests = [];

    document
        .querySelector('a[href="/video/100"]')
        .insertAdjacentHTML("afterbegin", '<img src="https://example.com/template-thumb.jpg" alt="">');

    dom.window.fetch = async (url, init = {}) => {
        requests.push({ url: String(url), init });
        if (String(url).includes("/videos?")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        data: [
                            {
                                videoNo: "100",
                                videoTitle: "Existing 100",
                                duration: 100,
                                thumbnailImageUrl: "https://example.com/index-thumb.jpg",
                                watchTimeline: { lastPlaybackSeconds: 50 },
                            },
                        ],
                        last: true,
                    },
                }),
            };
        }
        return {
            ok: true,
            json: async () => ({
                content: {
                    comments: {
                        data: [{ comment: { content: "alpha" } }, { comment: { content: "beta" } }],
                    },
                },
            }),
        };
    };

    await loadVideoSearchPage(dom);
    await waitForCondition(() => getVideoSearchInput(dom));

    const status = () => document.querySelector("#cheese-spanner-video-search-bar .bcvs-status")?.textContent || "";

    // Two separate comments ("alpha", "beta") must not join into one cross-comment match.
    searchVideoSearchInput(dom, "alphabeta");
    await waitForCondition(() => requests.some((request) => request.init?.headers?.deviceId));
    await waitForAsyncCallbacks();
    await waitForAsyncCallbacks();
    assert.equal(document.querySelector('[data-bcvs-injected="1"]'), null);
    assert.equal(document.querySelector('[data-bcvs-comment-icon="1"]'), null);

    // Positive control: a query inside one comment matches, so the comments above were really loaded.
    searchVideoSearchInput(dom, "alpha");
    await waitForCondition(() => status() === "1 / 1 (검색 완료)");
    assert.ok(document.querySelector('[data-bcvs-injected="1"] [data-bcvs-comment-icon="1"]'));

    // With the comments already cached, the cross-comment query still matches nothing.
    searchVideoSearchInput(dom, "alphabeta");
    await waitForCondition(() => status() === "0 / 1 (검색 완료)");
    assert.equal(document.querySelector('[data-bcvs-injected="1"]'), null);
    assert.equal(document.querySelector('[data-bcvs-comment-icon="1"]'), null);

    // A title match keeps exercising the generic comment-icon and progress fallbacks.
    searchVideoSearchInput(dom, "Existing");
    await waitForCondition(() => document.querySelector('[data-bcvs-injected="1"]'));

    const card = document.querySelector('[data-bcvs-injected="1"]');
    assert.ok(card);
    assert.equal(card.querySelector('[data-bcvs-comment-icon="1"]'), null);
    assert.equal(card.querySelector('[data-bcvs-watch-progress="1"]'), null);
});

test("video search retries after an index fetch failure instead of caching partial results as complete", async () => {
    const chrome = createFakeChrome({
        sync: {
            videoSearchCommentEnabled: false,
            videoSearchMaxPages: 2,
        },
    });
    const dom = createVideoSearchDom(chrome);
    const pageCalls = [];
    let failSecondPage = true;

    const makeVideos = (count, offset = 0) =>
        Array.from({ length: count }, (_, index) => ({
            videoNo: String(300 + offset + index),
            videoTitle: `needle indexed ${offset + index}`,
        }));

    dom.window.fetch = async (url) => {
        const parsed = new URL(String(url));
        const page = parsed.searchParams.get("page") || "0";
        pageCalls.push(page);

        if (page === "1" && failSecondPage) {
            failSecondPage = false;
            throw new Error("temporary index failure");
        }

        return {
            ok: true,
            json: async () => ({
                content: {
                    data: page === "0" ? makeVideos(30) : makeVideos(1, 30),
                    last: page === "1",
                },
            }),
        };
    };

    await loadVideoSearchPage(dom);
    await waitForCondition(() => getVideoSearchInput(dom));

    searchVideoSearchInput(dom, "needle");
    await waitForCondition(() => pageCalls.filter((page) => page === "1").length === 1);
    await waitForAsyncCallbacks();

    searchVideoSearchInput(dom, "needle");
    await waitForCondition(() => pageCalls.filter((page) => page === "1").length === 2);
});

test("following refresh clicks the native following sidebar refresh button", async () => {
    const chrome = createFakeChrome({ sync: { followingRefreshSeconds: 10 } });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div id="app">',
            "<nav>",
            '<section id="following">',
            "<header>",
            "<strong>\uD314\uB85C\uC789 \uCC44\uB110</strong>",
            '<button id="followingRefresh" type="button" aria-label="\uC0C8\uB85C\uACE0\uCE68"></button>',
            '<button type="button" aria-label="\uC811\uAE30"></button>',
            "</header>",
            '<a href="/following?tab=LIVE">\uC804\uCCB4\uBCF4\uAE30</a>',
            "</section>",
            '<section id="categories">',
            "<header>",
            "<strong>\uC778\uAE30 \uCE74\uD14C\uACE0\uB9AC</strong>",
            '<button id="categoryRefresh" type="button" aria-label="\uC0C8\uB85C\uACE0\uCE68"></button>',
            "</header>",
            "</section>",
            "</nav>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const { document } = dom.window;
    const clicks = { following: 0, categories: 0 };
    const originalQuerySelectorAll = document.querySelectorAll.bind(document);
    let refreshButtonQueries = 0;

    document.getElementById("followingRefresh").addEventListener("click", () => {
        clicks.following += 1;
    });
    document.getElementById("categoryRefresh").addEventListener("click", () => {
        clicks.categories += 1;
    });
    document.querySelectorAll = (selector) => {
        if (selector === 'button[aria-label], [role="button"][aria-label]') refreshButtonQueries += 1;
        return originalQuerySelectorAll(selector);
    };

    evalFollowingRefreshScripts(dom);
    await waitForAsyncCallbacks();

    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, 10000);

    intervals[0].fn();

    assert.equal(clicks.following, 1);
    assert.equal(clicks.categories, 0);
    assert.equal(refreshButtonQueries, 1);

    intervals[0].fn();

    assert.equal(clicks.following, 2);
    assert.equal(clicks.categories, 0);
    assert.equal(refreshButtonQueries, 1, "캐시된 팔로잉 새로고침 버튼은 다시 탐색하지 않는다");
});

test("following refresh runs immediately when a hidden tab becomes visible", async () => {
    const chrome = createFakeChrome({ sync: { followingRefreshSeconds: 10 } });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            "<nav>",
            '<section id="following">',
            "<strong>팔로잉 채널</strong>",
            '<button id="followingRefresh" type="button" aria-label="새로고침"></button>',
            '<a href="/following?tab=LIVE">전체보기</a>',
            "</section>",
            "</nav>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const { document } = dom.window;
    let visibilityState = "hidden";
    let refreshClicks = 0;

    Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibilityState,
    });
    document.getElementById("followingRefresh").addEventListener("click", () => {
        refreshClicks += 1;
    });

    evalFollowingRefreshScripts(dom);
    await waitForAsyncCallbacks();

    intervals[0].fn();
    assert.equal(refreshClicks, 0, "숨겨진 동안에는 주기 새로고침을 건너뛴다");

    visibilityState = "visible";
    document.dispatchEvent(new dom.window.Event("visibilitychange"));

    assert.equal(refreshClicks, 1, "탭으로 복귀하면 즉시 새로고침한다");
    assert.equal(intervals[0].cleared, true);
    assert.equal(intervals.length, 2);
    assert.equal(intervals[1].ms, 10000, "복귀 시점부터 새 주기를 시작한다");

    chrome.testState.storageChangeListeners[0](
        {
            followingRefreshEnabled: {
                oldValue: true,
                newValue: false,
            },
        },
        "sync"
    );
    visibilityState = "hidden";
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    visibilityState = "visible";
    document.dispatchEvent(new dom.window.Event("visibilitychange"));

    assert.equal(intervals[1].cleared, true);
    assert.equal(refreshClicks, 1, "기능을 끄면 복귀 새로고침 리스너도 정리한다");
});

test("following refresh ignores the VOD comment refresh control before the native button", async () => {
    const chrome = createFakeChrome({ sync: { followingRefreshSeconds: 10 } });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div id="app">',
            '<aside id="cheese-spanner-vod-comment-aside">',
            '<div id="cheese-spanner-vod-comment-panel">',
            '<button id="commentRefresh" type="button" aria-label="댓글 새로고침"></button>',
            "</div>",
            "</aside>",
            "<nav>",
            '<section id="following">',
            "<strong>팔로잉 채널</strong>",
            '<button id="followingRefresh" type="button" aria-label="새로고침"></button>',
            '<a href="/following?tab=LIVE">전체보기</a>',
            "</section>",
            "</nav>",
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/video/123",
        chrome
    );
    const intervals = captureIntervals(dom);
    const { document } = dom.window;
    const clicks = { comments: 0, following: 0 };

    document.getElementById("commentRefresh").addEventListener("click", () => {
        clicks.comments += 1;
    });
    document.getElementById("followingRefresh").addEventListener("click", () => {
        clicks.following += 1;
    });

    evalFollowingRefreshScripts(dom);
    await waitForAsyncCallbacks();

    intervals[0].fn();

    assert.equal(clicks.comments, 0);
    assert.equal(clicks.following, 1);
});

test("following refresh restarts the timer when the custom interval changes", async () => {
    const chrome = createFakeChrome({ sync: { followingRefreshSeconds: 10 } });
    const dom = createPageDom("<!doctype html><body><main></main></body>", "https://chzzk.naver.com/", chrome);
    const intervals = captureIntervals(dom);

    evalFollowingRefreshScripts(dom);
    await waitForAsyncCallbacks();

    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, 10000);

    chrome.testState.storageChangeListeners[0](
        {
            followingRefreshSeconds: {
                oldValue: 10,
                newValue: 45,
            },
        },
        "sync"
    );

    assert.equal(intervals[0].cleared, true);
    assert.equal(intervals.length, 2);
    assert.equal(intervals[1].ms, 45000);
});

test("title tooltip shows full text when a card title is truncated", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main><article class="card">',
            '<a class="card_title" href="/live/abc">아주 길어서 잘리는 방송 제목 전체 내용</a>',
            "</article></main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    const title = document.querySelector(".card_title");

    Object.defineProperty(title, "scrollWidth", { configurable: true, get: () => 600 });
    Object.defineProperty(title, "clientWidth", { configurable: true, get: () => 200 });
    Object.defineProperty(title, "scrollHeight", { configurable: true, get: () => 20 });
    Object.defineProperty(title, "clientHeight", { configurable: true, get: () => 20 });
    title.getBoundingClientRect = () => ({
        left: 40,
        top: 120,
        right: 240,
        bottom: 140,
        width: 200,
        height: 20,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "titleTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    title.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForTitleTooltipDelay();

    const tip = document.querySelector(".bctt-tooltip[data-show='1']");
    assert.ok(tip, "툴팁이 표시되어야 한다");
    assert.equal(tip.textContent, "아주 길어서 잘리는 방송 제목 전체 내용");
    assert.equal(title.getAttribute("data-bctt-active"), "1");
});

test("title tooltip draws with the shared CHZZK theme and bundled font instead of its own palette", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            '<html class="light" data-theme="light"><body>',
            '<main><article class="card">',
            '<a class="card_title" href="/live/abc">테마를 따르는 아주 긴 방송 제목 전체 내용</a>',
            "</article></main>",
            "</body></html>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    const title = document.querySelector(".card_title");
    Object.defineProperty(title, "scrollWidth", { configurable: true, get: () => 600 });
    Object.defineProperty(title, "clientWidth", { configurable: true, get: () => 200 });
    title.getBoundingClientRect = () => ({ left: 40, top: 120, right: 240, bottom: 140, width: 200, height: 20 });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "features", "titleTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    title.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForTitleTooltipDelay();

    assert.ok(document.querySelector(".bctt-tooltip[data-show='1']"));
    assert.ok(document.getElementById("cheese-spanner-ui-theme"), "the tooltip requests the shared theme");
    const style = document.getElementById("cheese-spanner-title-tooltip-style");
    assert.doesNotMatch(style.textContent, /#[0-9a-f]{3,8}\b|rgba?\(|\[class\*="dark"\]|html\[dark\]|theme="dark"/i);
    const rules = Array.from(style.sheet.cssRules);
    const tooltip = rules.find((rule) => rule.selectorText === ".bctt-tooltip").style;
    assert.equal(tooltip.getPropertyValue("background"), "var(--bct-surface)");
    assert.equal(tooltip.getPropertyValue("color"), "var(--bct-text)");
    assert.equal(tooltip.getPropertyValue("border"), "1px solid var(--bct-border)");
    assert.equal(tooltip.getPropertyValue("border-radius"), "var(--bct-radius-sm)");
    assert.equal(tooltip.getPropertyValue("box-shadow"), "var(--bct-shadow)");
    assert.equal(tooltip.getPropertyValue("font-family"), "var(--bct-font)");
    const active = rules.find((rule) => rule.selectorText === '[data-bctt-active="1"]').style;
    assert.equal(active.getPropertyValue("background"), "var(--bct-brand-weak)");
});

test("title tooltip excludes hidden navigation text from the full title", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main><article class="card">',
            '<a class="card_title" href="/live/abc">',
            "JDG vs BLG | LPL Split 2 Playoff BO5 패자조 노코인 징비록 지면 끝",
            '<span class="blind">라이브 엔드로 이동</span>',
            "</a>",
            "</article></main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    const title = document.querySelector(".card_title");

    Object.defineProperty(title, "scrollWidth", { configurable: true, get: () => 600 });
    Object.defineProperty(title, "clientWidth", { configurable: true, get: () => 200 });
    Object.defineProperty(title, "scrollHeight", { configurable: true, get: () => 20 });
    Object.defineProperty(title, "clientHeight", { configurable: true, get: () => 20 });
    title.getBoundingClientRect = () => ({
        left: 40,
        top: 120,
        right: 240,
        bottom: 140,
        width: 200,
        height: 20,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "titleTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    title.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForTitleTooltipDelay();

    const tip = document.querySelector(".bctt-tooltip[data-show='1']");
    assert.ok(tip);
    assert.equal(tip.textContent, "JDG vs BLG | LPL Split 2 Playoff BO5 패자조 노코인 징비록 지면 끝");
    assert.equal(tip.textContent.includes("라이브 엔드로 이동"), false);
});

test("title tooltip stays disabled when the option is off", async () => {
    const chrome = createFakeChrome({
        sync: {
            titleTooltipEnabled: false,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main><article class="card">',
            '<a class="card_title" href="/live/abc">잘려야 하는 긴 방송 제목</a>',
            "</article></main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    const title = document.querySelector(".card_title");

    Object.defineProperty(title, "scrollWidth", { configurable: true, get: () => 600 });
    Object.defineProperty(title, "clientWidth", { configurable: true, get: () => 200 });
    Object.defineProperty(title, "scrollHeight", { configurable: true, get: () => 20 });
    Object.defineProperty(title, "clientHeight", { configurable: true, get: () => 20 });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "titleTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    title.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForTitleTooltipDelay();

    assert.equal(document.querySelector(".bctt-tooltip[data-show='1']"), null);
    assert.equal(title.hasAttribute("data-bctt-active"), false);
});

test("title tooltip reacts to option changes without leaving stale UI", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main><article class="card">',
            '<a class="card_title" href="/live/abc">옵션 변경 중에도 잘리는 방송 제목 전체 내용</a>',
            "</article></main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    const title = document.querySelector(".card_title");

    Object.defineProperty(title, "scrollWidth", { configurable: true, get: () => 600 });
    Object.defineProperty(title, "clientWidth", { configurable: true, get: () => 200 });
    Object.defineProperty(title, "scrollHeight", { configurable: true, get: () => 20 });
    Object.defineProperty(title, "clientHeight", { configurable: true, get: () => 20 });
    title.getBoundingClientRect = () => ({
        left: 40,
        top: 120,
        right: 240,
        bottom: 140,
        width: 200,
        height: 20,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "titleTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    title.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForTitleTooltipDelay();
    assert.ok(document.querySelector(".bctt-tooltip[data-show='1']"));
    assert.equal(title.getAttribute("data-bctt-active"), "1");

    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ titleTooltipEnabled: { newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    assert.equal(document.querySelector(".bctt-tooltip"), null);
    assert.equal(document.getElementById("cheese-spanner-title-tooltip-style"), null);
    assert.equal(title.hasAttribute("data-bctt-active"), false);

    title.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForTitleTooltipDelay();
    assert.equal(document.querySelector(".bctt-tooltip[data-show='1']"), null);

    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ titleTooltipEnabled: { newValue: true } }, "sync");
    }
    await waitForAsyncCallbacks();

    title.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForTitleTooltipDelay();
    const tip = document.querySelector(".bctt-tooltip[data-show='1']");
    assert.ok(tip);
    assert.equal(tip.textContent, "옵션 변경 중에도 잘리는 방송 제목 전체 내용");
    assert.equal(title.getAttribute("data-bctt-active"), "1");
});

test("volume wheel raises and lowers media volume over the volume control", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="vol">',
            '<button class="pzp-pc__volume-button" type="button"></button>',
            '<input id="slider" type="range" min="0" max="100" value="50">',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const vol = document.getElementById("vol");
    const slider = document.getElementById("slider");

    video.volume = 0.5;
    video.getBoundingClientRect = () => ({ width: 640, height: 360, left: 0, top: 0, right: 640, bottom: 360 });
    vol.getBoundingClientRect = () => ({ width: 40, height: 40, left: 20, top: 320, right: 60, bottom: 360 });

    evalVolumeWheelScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    let nativeWheelCount = 0;
    dom.window.addEventListener(
        "wheel",
        () => {
            nativeWheelCount += 1;
            video.volume = 1;
        },
        { capture: true }
    );

    const up = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(up, "deltaY", { value: -100 });
    vol.dispatchEvent(up);
    assert.ok(Math.abs(video.volume - 0.55) < 1e-6, "휠 업이면 +5%");
    assert.equal(up.defaultPrevented, true);
    assert.equal(nativeWheelCount, 0);
    assert.equal(slider.value, "50");

    const down = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(down, "deltaY", { value: 100 });
    vol.dispatchEvent(down);
    assert.ok(Math.abs(video.volume - 0.5) < 1e-6, "휠 다운이면 -5%");
    assert.equal(down.defaultPrevented, true);
    assert.equal(slider.value, "50");
});

test("volume wheel stays native during live and VOD ad breaks and never picks an ad video", async () => {
    // 2026-11-05 public bundle: the live mid-roll shows #midAdPlayerWrapper (with a larger placeholder video) outside
    // the main player, and a VOD ad marks the main pzp root pzp-pc--adbreak while it plays inside the player.
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="pzp pzp-pc" id="root"><video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="vol">',
            '<button class="pzp-pc__volume-button" type="button"></button>',
            '<input id="slider" type="range" min="0" max="100" value="50">',
            "</div></div>",
            '<div id="midAdPlayerWrapper" style="display:none"><video id="midPlayer"></video></div>',
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const midPlayer = document.getElementById("midPlayer");
    const vol = document.getElementById("vol");
    video.volume = 0.5;
    midPlayer.volume = 0.5;
    video.getBoundingClientRect = () => ({ width: 640, height: 360, left: 0, top: 0, right: 640, bottom: 360 });
    midPlayer.getBoundingClientRect = () => ({ width: 1920, height: 1080, left: 0, top: 0, right: 1920, bottom: 1080 });
    vol.getBoundingClientRect = () => ({ width: 40, height: 40, left: 20, top: 320, right: 60, bottom: 360 });
    evalVolumeWheelScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    const wheelUp = () => {
        const event = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "deltaY", { value: -100 });
        vol.dispatchEvent(event);
        return event;
    };

    const mid = document.getElementById("midAdPlayerWrapper");
    const hiddenWrapper = wheelUp();
    assert.equal(hiddenWrapper.defaultPrevented, true, "a hidden mid-roll wrapper leaves the wheel to the main video");
    assert.ok(Math.abs(video.volume - 0.55) < 1e-6);
    assert.equal(midPlayer.volume, 0.5, "the larger ad placeholder is never the main video");

    mid.style.display = "block";
    const liveAd = wheelUp();
    assert.equal(liveAd.defaultPrevented, false, "the live mid-roll keeps the native wheel");
    assert.ok(Math.abs(video.volume - 0.55) < 1e-6, "the hidden main volume is unchanged");
    assert.equal(midPlayer.volume, 0.5);
    mid.style.display = "none";

    const root = document.getElementById("root");
    root.classList.add("pzp-pc--adbreak");
    const vodAd = wheelUp();
    assert.equal(vodAd.defaultPrevented, false, "a VOD ad break keeps the native wheel");
    assert.ok(Math.abs(video.volume - 0.55) < 1e-6);
    root.classList.remove("pzp-pc--adbreak");

    const after = wheelUp();
    assert.equal(after.defaultPrevented, true, "the wheel returns after the break");
    assert.ok(Math.abs(video.volume - 0.6) < 1e-6);
});

test("volume wheel mutes when repeated steps reach 0% instead of leaving a tiny audible residue", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="vol">',
            '<button class="pzp-pc__volume-button" type="button"></button>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const vol = document.getElementById("vol");
    video.volume = 0.5;
    video.muted = false;
    video.getBoundingClientRect = () => ({ width: 640, height: 360, left: 0, top: 0, right: 640, bottom: 360 });
    vol.getBoundingClientRect = () => ({ width: 40, height: 40, left: 20, top: 320, right: 60, bottom: 360 });
    evalVolumeWheelScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const wheel = (deltaY) => {
        const event = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
        vol.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true);
    };
    // 0.5 - 0.05 * 10 leaves ~6.9e-17 in floating point; the tenth step must land on a real mute.
    for (let step = 0; step < 9; step++) wheel(100);
    assert.equal(video.muted, false);
    assert.ok(Math.abs(video.volume - 0.05) < 1e-9);
    wheel(100);
    await waitForAsyncCallbacks();
    assert.equal(video.volume, 0);
    assert.equal(video.muted, true, "0% is the muted state the tooltip shows");
    wheel(-100);
    await waitForAsyncCallbacks();
    assert.equal(video.muted, false);
    assert.equal(video.volume, 0.05);
});

test("volume wheel ignores following preview videos when choosing media volume", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="bcfp-player" data-bcfp-player-mount="preview">',
            '<video id="previewVideo"></video>',
            "</div>",
            '<div class="pzp-pc" id="playerRoot">',
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="vol">',
            '<button class="pzp-pc__volume-button" type="button"></button>',
            "</div>",
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const previewVideo = document.getElementById("previewVideo");
    const vol = document.getElementById("vol");

    video.volume = 0.5;
    previewVideo.volume = 0.1;
    previewVideo.getBoundingClientRect = () => ({
        width: 800,
        height: 450,
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
    });
    video.getBoundingClientRect = () => ({ width: 320, height: 180, left: 0, top: 0, right: 320, bottom: 180 });
    vol.getBoundingClientRect = () => ({ width: 40, height: 40, left: 20, top: 320, right: 60, bottom: 360 });

    evalVolumeWheelScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const up = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(up, "deltaY", { value: -100 });
    vol.dispatchEvent(up);

    assert.ok(Math.abs(video.volume - 0.55) < 1e-6);
    assert.ok(Math.abs(previewVideo.volume - 0.1) < 1e-6);
    assert.equal(up.defaultPrevented, true);
});

test("volume wheel removes the page wheel listener after pushState leaves playback routes", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/live/test-channel", chrome);
    const nativeAddEventListener = dom.window.addEventListener.bind(dom.window);
    const nativeRemoveEventListener = dom.window.removeEventListener.bind(dom.window);
    const activeWheelListeners = new Set();

    dom.window.addEventListener = (type, listener, options) => {
        if (type === "wheel") activeWheelListeners.add(listener);
        return nativeAddEventListener(type, listener, options);
    };
    dom.window.removeEventListener = (type, listener, options) => {
        if (type === "wheel") activeWheelListeners.delete(listener);
        return nativeRemoveEventListener(type, listener, options);
    };

    evalRepoScript(dom, "features", "routeBridgePage.js");
    evalVolumeWheelScripts(dom);
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    assert.equal(activeWheelListeners.size, 1);

    dom.window.history.pushState({}, "", "/following");
    await waitForCondition(() => activeWheelListeners.size === 0);

    assert.equal(dom.window.location.pathname, "/following");
});

test("a delayed volume wheel frame preserves the next volume after disabling or changing playback routes", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        '<div class="pzp-pc"><video></video><button class="pzp-pc__volume-button">Volume</button></div>',
        "https://chzzk.naver.com/video/1",
        chrome
    );
    const { window } = dom;
    const video = window.document.querySelector("video");
    const button = window.document.querySelector("button");
    makeVisibleVideo(video);
    button.getBoundingClientRect = () => ({ width: 40, height: 40, left: 20, top: 320, right: 60, bottom: 360 });
    evalVolumeWheelScripts(dom);
    await waitForAsyncCallbacks();

    let delayedFrame;
    window.requestAnimationFrame = (callback) => {
        delayedFrame = callback;
        return 1;
    };
    function wheel() {
        delayedFrame = null;
        video.volume = 0.5;
        button.dispatchEvent(new window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 }));
        assert.ok(Math.abs(video.volume - 0.55) < 1e-6);
        assert.equal(typeof delayedFrame, "function");
    }

    wheel();
    for (const enabled of [false, true]) {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ volumeWheelEnabled: { newValue: enabled } }, "sync");
        }
    }
    video.volume = 0.25;
    delayedFrame();
    await waitForAsyncCallbacks();
    assert.equal(video.volume, 0.25, "turning the option back on must not revive a pending commit");

    wheel();
    window.history.pushState({}, "", "/video/2");
    video.volume = 0.75;
    delayedFrame();
    await waitForAsyncCallbacks();
    assert.equal(video.volume, 0.75, "a reused player on another route owns its own volume");
});

test("volume wheel respects unit-range native sliders", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="vol">',
            '<button class="pzp-pc__volume-button" type="button"></button>',
            '<input id="slider" type="range" min="0" max="1" step="0.01" value="0.5">',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const vol = document.getElementById("vol");
    const slider = document.getElementById("slider");

    video.volume = 0.5;
    video.getBoundingClientRect = () => ({ width: 640, height: 360, left: 0, top: 0, right: 640, bottom: 360 });
    vol.getBoundingClientRect = () => ({ width: 40, height: 40, left: 20, top: 320, right: 60, bottom: 360 });

    evalVolumeWheelScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const up = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(up, "deltaY", { value: -100 });
    vol.dispatchEvent(up);

    assert.ok(Math.abs(video.volume - 0.55) < 1e-6);
    assert.equal(slider.value, "0.5");
    assert.notEqual(slider.value, "1");

    const down = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(down, "deltaY", { value: 100 });
    vol.dispatchEvent(down);

    assert.ok(Math.abs(video.volume - 0.5) < 1e-6);
    assert.equal(slider.value, "0.5");
});

test("volume wheel ignores non-volume areas and disabled option", async () => {
    const chrome = createFakeChrome({
        sync: {
            volumeWheelEnabled: false,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="vol"><button class="pzp-pc__volume-button" type="button"></button></div>',
            '<div id="outside">outside</div>',
            '<input id="outsideSlider" type="range" min="0" max="100" value="70">',
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const vol = document.getElementById("vol");
    const outside = document.getElementById("outside");
    const outsideSlider = document.getElementById("outsideSlider");

    video.volume = 0.5;
    video.getBoundingClientRect = () => ({ width: 640, height: 360, left: 0, top: 0, right: 640, bottom: 360 });
    vol.getBoundingClientRect = () => ({ width: 40, height: 40, left: 20, top: 320, right: 60, bottom: 360 });
    outside.getBoundingClientRect = () => ({ width: 100, height: 20, left: 80, top: 320, right: 180, bottom: 340 });

    evalVolumeWheelScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const disabledWheel = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(disabledWheel, "deltaY", { value: -100 });
    vol.dispatchEvent(disabledWheel);
    assert.equal(video.volume, 0.5);
    assert.equal(disabledWheel.defaultPrevented, false);

    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ volumeWheelEnabled: { newValue: true } }, "sync");
    }
    await waitForAsyncCallbacks();

    const outsideWheel = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(outsideWheel, "deltaY", { value: -100 });
    outside.dispatchEvent(outsideWheel);
    assert.equal(video.volume, 0.5);
    assert.equal(outsideWheel.defaultPrevented, false);

    const downToMute = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(downToMute, "deltaY", { value: 100 });
    video.volume = 0.03;
    video.muted = false;
    vol.dispatchEvent(downToMute);
    assert.equal(video.volume, 0);
    assert.equal(video.muted, true);
    assert.equal(outsideSlider.value, "70");

    const upFromMute = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(upFromMute, "deltaY", { value: -100 });
    vol.dispatchEvent(upFromMute);
    assert.ok(Math.abs(video.volume - 0.05) < 1e-6);
    assert.equal(video.muted, false);
    assert.equal(outsideSlider.value, "70");
});

test("volume wheel keeps muted playback unchanged outside actual volume controls", async () => {
    const dom = createPageDom(
        '<body><div class="pzp pzp-pc pzp-pc--muted"><video></video><div id="canvas"></div><button id="play" type="button">재생</button><button id="sound" type="button" aria-label="음소거 해제"></button></div></body>',
        "https://chzzk.naver.com/live/test-channel",
        createFakeChrome()
    );
    const { document } = dom.window;
    const video = document.querySelector("video");
    for (const element of document.querySelectorAll("body *")) makeVisibleVideo(element);
    video.volume = 0.6;
    video.muted = true;
    evalVolumeWheelScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    for (const target of [video, document.getElementById("canvas"), document.getElementById("play")]) {
        for (const deltaY of [-100, 100]) {
            const event = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
            target.dispatchEvent(event);
            assert.equal(event.defaultPrevented, false, "ordinary scrolling stays available while muted");
            assert.equal(video.muted, true);
            assert.equal(video.volume, 0.6);
        }
    }
    const volumeWheel = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
    document.getElementById("sound").dispatchEvent(volumeWheel);
    assert.equal(volumeWheel.defaultPrevented, true);
    assert.equal(video.muted, false);
    assert.ok(Math.abs(video.volume - 0.05) < 1e-6);
});

test("audio compressor button yields to an existing external cheese-knife compressor", async () => {
    const { dom, document, chrome } = createAudioCompressorFixture({ withExternalCompressor: true });
    const external = document.querySelector(".knife-comp");
    const button = () => document.getElementById("cheese-spanner-audio-compressor");
    let reply;
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (message, callback) => {
        if (message.type === "cheese-spanner:audio-compressor-state" && message.kind === "get") {
            reply = callback;
            return;
        }
        return send(message, callback);
    };
    await loadAudioCompressorFeature(dom);
    // Absence alone could pass before the tab state arrived and leave a pending restore after close.
    await waitForCondition(() => reply);
    assert.equal(button(), null);
    reply({ ok: true, state: { active: false, volume: 1 } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(button(), null);
    external.remove();
    await waitForCondition(button);
    document.body.append(external);
    await waitForCondition(() => !button());
});

test("audio compressor has its own control after the native volume control", async () => {
    const { dom, document, volumeControl, volumeButton } = createAudioCompressorFixture();

    await loadAudioCompressorFeature(dom);

    await waitForCondition(() => document.getElementById("cheese-spanner-audio-compressor"));
    const button = document.getElementById("cheese-spanner-audio-compressor");

    const control = document.getElementById("cheese-spanner-audio-compressor-control");
    assert.equal(control.previousElementSibling, volumeControl);
    assert.equal(button.parentElement, control);
    assert.equal(control.firstElementChild, button);
    assert.equal(volumeButton.parentElement, volumeControl);
    assert.ok(button.nextElementSibling.contains(document.getElementById("cheese-spanner-audio-compressor-volume")));
    assert.equal(button.classList.contains(["knife", "audio", "compressor"].join("-")), false);
});

test("audio compressor focus ring uses the shared CHZZK theme while its track copies native colors", async () => {
    const { dom, document } = createAudioCompressorFixture();
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "shared", "volumeControls.js");
    evalRepoScript(dom, "features", "volumeTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    await waitForCondition(() => document.getElementById("cheese-spanner-audio-compressor"));

    assert.ok(document.getElementById("cheese-spanner-ui-theme"), "the compressor control requests the shared theme");
    const rules = Array.from(document.getElementById("cheese-spanner-audio-compressor-style").sheet.cssRules);
    const focus = rules.filter((rule) => rule.style?.getPropertyValue("outline").includes("2px solid"));
    assert.equal(focus.length, 1);
    assert.equal(focus[0].style.getPropertyValue("outline"), "2px solid var(--bct-focus-ring)");
    assert.match(focus[0].selectorText, /#cheese-spanner-audio-compressor:focus-visible/);
    assert.match(focus[0].selectorText, /#cheese-spanner-audio-compressor-volume:focus-visible/);
    assert.equal(
        rules.some((rule) => /--sem-|Content-Brand/i.test(rule.style?.cssText || "")),
        false,
        "no own brand fallback chain"
    );
});

test("audio compressor button tooltip reports graph setup failures", async () => {
    const { dom, document } = createAudioCompressorFixture();

    dom.window.AudioContext = class {
        constructor() {
            this.state = "running";
            this.currentTime = 0;
        }

        createMediaElementSource() {
            throw new Error("media source already connected");
        }

        close() {}
    };

    await loadAudioCompressorFeature(dom);
    await waitForCondition(() => document.getElementById("cheese-spanner-audio-compressor"));

    const button = document.getElementById("cheese-spanner-audio-compressor");
    dispatchTrusted(button, new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));

    assert.equal(button.dataset.cheeseSpannerReady, "0");
    assert.equal(button.getAttribute("tooltip"), "오디오 컴프레서(사용할 수 없음)");
    assert.equal(button.getAttribute("aria-label"), "오디오 컴프레서(사용할 수 없음)");
});

test("audio compressor keeps the native slider color above 100% and clamps when the max option is lowered", async (t) => {
    const { dom, chrome, document, volumeControl } = createAudioCompressorFixture();
    t.after(() => dom.window.close());

    const nativeFill = document.createElement("div");
    nativeFill.className = "pzp-ui-progress__volume";
    nativeFill.style.backgroundColor = "white";
    volumeControl.append(nativeFill);

    const gainWrites = [];
    const savedState = { active: true, volume: 1 };
    chrome.runtime.sendMessage = (message, callback) => {
        chrome.testState.runtimeMessages.push(message);
        if (message?.type === "cheese-spanner:audio-compressor-state") {
            if (message.kind === "set") {
                savedState.active = message.state.active;
                savedState.volume = message.state.volume;
            }
            callback?.({ ok: true, state: { ...savedState } });
            return Promise.resolve({ ok: true, state: { ...savedState } });
        }
        callback?.({ ok: true });
        return Promise.resolve({ ok: true });
    };
    dom.window.AudioContext = class {
        constructor() {
            this.state = "running";
            this.currentTime = 0;
            this.destination = { connect() {}, disconnect() {} };
        }
        createMediaElementSource() {
            return { connect() {}, disconnect() {} };
        }
        createDynamicsCompressor() {
            return {
                threshold: { setTargetAtTime() {} },
                knee: { setTargetAtTime() {} },
                ratio: { setTargetAtTime() {} },
                attack: { setTargetAtTime() {} },
                release: { setTargetAtTime() {} },
                connect() {},
                disconnect() {},
            };
        }
        createGain() {
            return {
                gain: {
                    value: 1,
                    setTargetAtTime(v) {
                        gainWrites.push(v);
                    },
                },
                connect() {},
                disconnect() {},
            };
        }
        close() {}
    };

    chrome.testState.sync.audioCompressorMaxVolume = 250;
    await loadAudioCompressorFeature(dom);
    await waitForCondition(() => document.getElementById("cheese-spanner-audio-compressor-volume"));

    const slider = document.getElementById("cheese-spanner-audio-compressor-volume");
    assert.equal(slider.max, "250");
    assert.equal(slider.value, "100");
    assert.equal(slider.style.getPropertyValue("--bcac-volume"), "40%");
    const nativeColor = dom.window.getComputedStyle(nativeFill).backgroundColor;
    assert.equal(dom.window.getComputedStyle(slider).getPropertyValue("--bcac-fill"), nativeColor);

    slider.value = "220";
    dispatchTrusted(slider, new dom.window.Event("input", { bubbles: true }));
    assert.equal(slider.value, "220");
    assert.equal(slider.style.getPropertyValue("--bcac-volume"), "88%");
    assert.equal(dom.window.getComputedStyle(slider).getPropertyValue("--bcac-fill"), nativeColor);
    assert.equal(slider.getAttribute("aria-valuetext"), "220%");
    assert.equal(savedState.volume, 2.2);
    assert.equal(gainWrites.at(-1), 2.2);

    // Lowering the maximum clamps the active volume, gain and saved state back to the new ceiling.
    chrome.testState.sync.audioCompressorMaxVolume = 150;
    for (const listener of [...chrome.testState.storageChangeListeners]) {
        listener({ audioCompressorMaxVolume: { oldValue: 250, newValue: 150 } }, "sync");
    }
    assert.equal(slider.max, "150");
    assert.equal(slider.value, "150");
    assert.equal(slider.style.getPropertyValue("--bcac-volume"), "100%");
    assert.equal(savedState.volume, 1.5);
    assert.equal(gainWrites.at(-1), 1.5);
});

for (const page of ["options", "history"]) {
    test(`${page} uses scoped storage events for settings and local updates`, async () => {
        const chrome = createFakeChrome();
        const listeners = { local: new Set(), sync: new Set() };
        for (const [area, callbacks] of Object.entries(listeners)) {
            chrome.storage[area].onChanged = {
                addListener: (fn) => callbacks.add(fn),
                removeListener: (fn) => callbacks.delete(fn),
            };
        }
        const dom = createDom(page + ".html", page + ".html", chrome);
        const { document } = dom.window;
        const fire = (area, changes) => {
            for (const fn of listeners[area]) fn(changes);
        };
        if (page === "history") evalRepoScript(dom, "shared", "extensionPageTheme.js");
        for (const file of ["settings.js", "data.js"]) evalRepoScript(dom, "shared", file);
        if (page === "options") {
            evalRepoScript(dom, "shared", "liveStart.js");
            evalRepoScript(dom, "options.js");
            evalRepoScript(dom, "optionsLiveStart.js");
            await waitForCondition(() => dom.window.CheeseSpannerOptionsPage.isReady());
            const option = queryOption(document, "adblockPopupEnabled");
            const initial = option.checked;
            fire("local", { adblockPopupEnabled: { newValue: !initial } });
            assert.equal(option.checked, initial);
            fire("sync", { adblockPopupEnabled: { newValue: !initial } });
            assert.equal(option.checked, !initial);
            const status = dom.window.CheeseSpannerLiveStart.STATUS_KEY;
            fire("local", { [status]: { newValue: { error: "시험 상태" } } });
            assert.equal(document.getElementById("liveStartMonitorStatus").textContent, "시험 상태");
            dom.window.dispatchEvent(new dom.window.Event("pagehide"));
            assert.equal(listeners.local.size, 0);
        } else {
            evalRepoScript(dom, "shared", "donationHistory.js");
            evalRepoScript(dom, "shared", "vodTimeline.js");
            evalRepoScript(dom, "history.js");
            await waitForCondition(() => document.querySelector(".history-first-visit"));
            fire("local", { optionsTheme: { newValue: "dark" } });
            assert.notEqual(document.documentElement.dataset.theme, "dark");
            fire("sync", { optionsTheme: { newValue: "dark" } });
            assert.equal(document.documentElement.dataset.theme, "dark");
            const { key } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
            const now = Date.now();
            const record = {
                id: "live:1234",
                title: "시험 방송",
                firstWatchedAt: now - 120000,
                lastWatchedAt: now,
                watchedSeconds: 120,
                dailySeconds: { [dom.window.CheeseSpanner.utils.getKstDateKey(now)]: 120 },
            };
            const history = { entries: { [record.id]: record }, updatedAt: now };
            chrome.testState.local[key] = history;
            fire("local", { [key]: { newValue: history } });
            await waitForCondition(() => document.querySelector('[data-entry-id="live:1234"]'));
        }
        assert.equal(chrome.testState.storageChangeListeners.length, 0);
    });
}

test("quality and unified popup preferences save independently", async (t) => {
    const chrome = createFakeChrome();
    const dom = createDom("options.html", "options.html", chrome);
    t.after(() => dom.window.close());
    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "options.js");
    await waitForAsyncCallbacks();
    const { document } = dom.window;
    const select = queryOption(document, "autoQualityPreferred");
    const dismissGuide = queryOption(document, "adblockPopupEnabled");
    assert.equal(queryOption(document, "autoQualityDismissInstallGuide"), null);
    assert.equal(dismissGuide.closest(".toggle-row").nextElementSibling, null);
    assert.equal(dismissGuide.closest("label").textContent.trim(), "시청 방해 팝업 제거");
    assert.equal(dismissGuide.checked, true);
    assert.equal(dismissGuide.disabled, false);
    assert.equal(select.value, "1080p");
    assert.deepEqual(
        Array.from(select.options, (option) => option.value),
        ["1080p", "720p", "480p"]
    );
    select.value = "720p";
    dispatch(dom, select, "change");
    dismissGuide.checked = false;
    dispatch(dom, dismissGuide, "change");
    document.getElementById("save").click();
    await waitForAsyncCallbacks();
    assert.equal(chrome.testState.sync.autoQualityPreferred, "720p");
    assert.equal(chrome.testState.sync.adblockPopupEnabled, false);
    const toggle = queryOption(document, "autoQualityEnabled");
    toggle.checked = false;
    dispatch(dom, toggle, "change");
    assert.equal(select.disabled, true);
    assert.equal(dismissGuide.disabled, false, "popup removal does not depend on auto quality");
    toggle.checked = true;
    dispatch(dom, toggle, "change");
    assert.equal(select.disabled, false);
    assert.equal(dismissGuide.disabled, false);
    assert.equal(select.value, "720p");
    const reopened = createDom("options.html", "options.html", chrome);
    t.after(() => reopened.window.close());
    evalRepoScript(reopened, "shared", "settings.js");
    evalRepoScript(reopened, "options.js");
    await waitForAsyncCallbacks();
    assert.equal(queryOption(reopened.window.document, "autoQualityPreferred").value, "720p");
    assert.equal(queryOption(reopened.window.document, "adblockPopupEnabled").checked, false);
});

test("saved quality changes cross the page bridge and switch existing tracks", async (t) => {
    const chrome = createFakeChrome({ sync: { autoQualityPreferred: "720p", adblockPopupEnabled: false } });
    const dom = createPageDom(
        '<body><video id="video"></video></body>',
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    t.after(() => {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ autoQualityEnabled: { newValue: false } }, "sync");
        }
        disableAutoQualityPage(dom);
        dom.window.close();
    });
    const video = dom.window.document.getElementById("video");
    const tracks = [480, 720, 1080].map((height) => ({
        id: String(height),
        label: `${height}p`,
        height,
        kind: "main",
    }));
    const trackList = createVideoTrackList(tracks, 2);
    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "videoTracks", { configurable: true, get: () => trackList });
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "autoQualityPage.js");
    evalRepoScript(dom, "features", "autoQuality.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
    await waitForCondition(() => trackList.selectedIndex === 1);
    assert.equal(trackList.selectedIndex, 1);
    for (const [quality, index] of [
        ["480p", 0],
        ["1080p", 2],
    ]) {
        for (const listener of chrome.testState.storageChangeListeners)
            listener({ autoQualityPreferred: { newValue: quality } }, "sync");
        await waitForCondition(() => trackList.selectedIndex === index);
        assert.equal(trackList.selectedIndex, index);
        const state = JSON.parse(
            dom.window.document.documentElement.getAttribute("data-cheese-spanner-auto-quality-state")
        );
        assert.equal(state.quality, quality);
    }
});

test("auto quality falls back to the highest selectable lower track", () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const tracks = [
        { id: "auto", label: "auto 1080p", height: 1080 },
        { id: "480", label: "480p", height: 480, kind: "main" },
        { id: "720", label: "720p", height: 720, kind: "main" },
    ];
    const trackList = createVideoTrackList(tracks, 1);

    video.currentTime = 2;
    Object.defineProperty(video, "paused", {
        configurable: true,
        get: () => false,
    });
    makeVisibleVideo(video);
    Object.defineProperty(video, "videoTracks", {
        configurable: true,
        get: () => trackList,
    });

    evalRepoScript(dom, "features", "autoQualityPage.js");

    const result = requestAutoQualityApply(dom, "1080p");

    assert.equal(result.status, "selected");
    assert.equal(result.selected.height, 720);
    assert.equal(result.previous.height, 480);
    assert.equal(trackList.selectedIndex, 2);
    assert.equal(tracks[2].selected, true);
    assert.equal(tracks[1].selected, false);
});

test("auto quality retries by directly discovering videoTracks after they appear", () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const tracks = [
        { id: "auto", label: "auto 1080p", height: 1080 },
        { id: "480", label: "480p", height: 480, kind: "main" },
        { id: "720", label: "720p", height: 720, kind: "main" },
    ];
    const trackList = createVideoTrackList(tracks, 1);

    video.currentTime = 2;
    makeVisibleVideo(video);
    evalRepoScript(dom, "features", "autoQualityPage.js");

    const pending = requestAutoQualityApply(dom, "1080p");
    assert.equal(pending.status, "pending");

    Object.defineProperty(video, "videoTracks", {
        configurable: true,
        get: () => trackList,
    });

    const result = requestAutoQualityApply(dom, "1080p");
    assert.equal(result.status, "selected");
    assert.equal(result.selected.height, 720);
    assert.equal(trackList.selectedIndex, 2);
});

test("auto quality reopens VOD page apply when the stable video is replaced", () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const tracks = [
        { id: "auto", label: "auto 1080p", height: 1080 },
        { id: "1080", label: "1080p", height: 1080, kind: "main", selected: true },
    ];

    const trackCallbacks = new Set();
    const trackList = createVideoTrackList(tracks, 1);
    trackList.addEventListener = (_type, callback) => trackCallbacks.add(callback);

    video.currentTime = 2;
    makeVisibleVideo(video);
    Object.defineProperty(video, "duration", {
        configurable: true,
        get: () => 120,
    });
    Object.defineProperty(video, "videoTracks", {
        configurable: true,
        get: () => trackList,
    });

    evalRepoScript(dom, "features", "autoQualityPage.js");

    const result = requestAutoQualityApply(dom, "1080p");
    assert.equal(result.status, "already");

    const scheduledTimers = [];
    dom.window.setTimeout = (callback, delay) => {
        scheduledTimers.push({ callback, delay });
        return scheduledTimers.length;
    };
    dom.window.clearTimeout = () => {};

    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:auto-quality:state"));
    assert.equal(scheduledTimers.length, 0);
    assert.ok(trackCallbacks.size > 0, "quality discovery subscribes to the native track list");
    for (const callback of trackCallbacks) callback(new dom.window.Event("change"));
    assert.equal(scheduledTimers.length, 0, "a late track notification does not restart a stable VOD");

    const replacement = document.createElement("video");
    replacement.currentTime = 2;
    makeVisibleVideo(replacement);
    Object.defineProperty(replacement, "duration", {
        configurable: true,
        get: () => 120,
    });
    Object.defineProperty(replacement, "videoTracks", {
        configurable: true,
        get: () =>
            createVideoTrackList(
                [
                    { id: "auto", label: "auto 1080p", height: 1080 },
                    { id: "1080", label: "1080p", height: 1080, kind: "main" },
                ],
                0
            ),
    });
    document.querySelector("main").replaceChildren(replacement);

    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:auto-quality:state"));
    assert.equal(scheduledTimers.length, 1);
    assert.equal(scheduledTimers[0].delay, 0);
});

test("auto quality ignores the following preview video when choosing the main player", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div data-bcfp-tooltip="1"><video id="preview" class="bcfp-player" data-bcfp-player-mount="preview"></video></div>',
            '<pzp-player><video id="main"></video></pzp-player>',
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const preview = document.getElementById("preview");
    const main = document.getElementById("main");
    const tracks = [
        { id: "auto", label: "auto 1080p", height: 1080 },
        { id: "480", label: "480p", height: 480, kind: "main" },
        { id: "720", label: "720p", height: 720, kind: "main" },
    ];
    const trackList = createVideoTrackList(tracks, 1);

    main.currentTime = 2;
    preview.currentTime = 5;
    makeVisibleVideo(main);
    preview.getBoundingClientRect = () => ({
        width: 800,
        height: 450,
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
    });
    Object.defineProperty(main, "videoTracks", {
        configurable: true,
        get: () => trackList,
    });

    evalRepoScript(dom, "features", "autoQualityPage.js");

    const result = requestAutoQualityApply(dom, "1080p");
    assert.equal(result.status, "selected");
    assert.equal(trackList.selectedIndex, 2);
    assert.equal(preview.currentTime, 5);
    disableAutoQualityPage(dom);
    await waitForAsyncCallbacks();
    dom.window.close();
});

test("auto quality playback restore stops at an SPA route boundary", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const tracks = [
        { id: "auto", label: "auto 1080p", height: 1080 },
        { id: "480", label: "480p", height: 480, kind: "main" },
        { id: "720", label: "720p", height: 720, kind: "main" },
    ];
    const trackList = createVideoTrackList(tracks, 1);
    const scheduledTimers = [];
    const clearedTimers = new Set();

    dom.window.setTimeout = (callback, delay) => {
        const id = scheduledTimers.length + 1;
        scheduledTimers.push({ callback, delay, id });
        return id;
    };
    dom.window.clearTimeout = (id) => clearedTimers.add(id);
    video.currentTime = 30;
    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "videoTracks", {
        configurable: true,
        get: () => trackList,
    });

    evalRepoScript(dom, "features", "autoQualityPage.js");
    assert.equal(requestAutoQualityApply(dom, "1080p").status, "selected");

    const restoreTimer = scheduledTimers.find(({ delay }) => delay === 250);
    assert.ok(restoreTimer);

    dom.window.history.pushState({}, "", "/video/67890");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));

    const replacement = document.createElement("video");
    let playCalls = 0;
    replacement.currentTime = 0;
    replacement.play = () => {
        playCalls += 1;
        return Promise.resolve();
    };
    makeVisibleVideo(replacement);
    Object.defineProperty(replacement, "paused", { configurable: true, get: () => true });
    document.querySelector("main").replaceChildren(replacement);

    assert.equal(clearedTimers.has(restoreTimer.id), true);
    restoreTimer.callback();
    assert.equal(replacement.currentTime, 0);
    assert.equal(playCalls, 0);
    disableAutoQualityPage(dom);
    await waitForAsyncCallbacks();
    dom.window.close();
});

test("auto quality page hook leaves videoTracks descriptors untouched outside playback routes", () => {
    const chrome = createFakeChrome();
    const dom = createPageDom("<!doctype html><body></body>", "https://chzzk.naver.com/category/game/lives", chrome);
    const target = {};
    const getter = () => createVideoTrackList([{ id: "720", label: "720p", height: 720 }]);

    evalRepoScript(dom, "features", "autoQualityPage.js");

    dom.window.Object.defineProperty(target, "videoTracks", {
        configurable: true,
        get: getter,
    });

    assert.equal(getter.__cheeseSpannerVideoTracksWrapped, undefined);
    assert.equal(Object.getOwnPropertyDescriptor(target, "videoTracks").get, getter);
});

test("auto quality publishes state without writing a page localStorage cache", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        "<!doctype html><body><video></video></body>",
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "autoQuality.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    assert.ok(dom.window.document.documentElement.getAttribute("data-cheese-spanner-auto-quality-state"));
    assert.equal(dom.window.localStorage.getItem("betterchzzk:auto-quality:state-cache"), null);
});

test("live watch history sends cumulative session snapshots between flushes", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
        },
    });
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    const video = dom.window.document.getElementById("video");
    let mediaTime = 0;

    t.after(async () => {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    });

    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "playbackRate", { configurable: true, get: () => 1 });
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => mediaTime });
    Object.defineProperty(video, "readyState", {
        configurable: true,
        get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const tick = intervals.find((interval) => interval.ms === 5000)?.fn;
    const flush = intervals.find((interval) => interval.ms === 15000)?.fn;
    assert.equal(typeof tick, "function");
    assert.equal(typeof flush, "function");

    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        mediaTime += 10;
        tick();
    }
    flush();

    await waitForCondition(
        () =>
            chrome.testState.runtimeMessages.filter((message) => message?.operation?.kind === "upsertSessionSnapshot")
                .length === 1
    );

    clock.advance(10000);
    mediaTime += 10;
    tick();
    flush();

    await waitForCondition(
        () =>
            chrome.testState.runtimeMessages.filter((message) => message?.operation?.kind === "upsertSessionSnapshot")
                .length === 2
    );
    assert.equal(Object.keys(chrome.testState.local.betterChzzkLiveWatchHistory.entries).length, 1);
});

test("live watch history follows an in-flight open snapshot with the closed state", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
        },
    });
    const originalSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    let releaseFirstResponse = null;
    chrome.runtime.sendMessage = (message, callback) => {
        const isFirstSnapshot = message?.operation?.kind === "upsertSessionSnapshot" && releaseFirstResponse === null;
        if (!isFirstSnapshot) {
            originalSendMessage(message, callback);
            return;
        }
        originalSendMessage(message, (response) => {
            releaseFirstResponse = () => callback?.(response);
        });
    };
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    const video = dom.window.document.getElementById("video");
    let mediaTime = 0;

    t.after(() => dom.window.close());

    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "playbackRate", { configurable: true, get: () => 1 });
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => mediaTime });
    Object.defineProperty(video, "readyState", {
        configurable: true,
        get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const tick = intervals.find((interval) => interval.ms === 5000)?.fn;
    const flush = intervals.find((interval) => interval.ms === 15000)?.fn;
    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        mediaTime += 10;
        tick();
    }
    flush();
    await waitForCondition(() => typeof releaseFirstResponse === "function");

    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    releaseFirstResponse();

    await waitForCondition(
        () =>
            chrome.testState.runtimeMessages.filter((message) => message?.operation?.kind === "upsertSessionSnapshot")
                .length === 2
    );
    const snapshots = chrome.testState.runtimeMessages.filter(
        (message) => message?.operation?.kind === "upsertSessionSnapshot"
    );
    assert.equal(snapshots[0].operation.session.closed, false);
    assert.equal(snapshots[1].operation.session.closed, true);
    await waitForCondition(
        () => Object.values(chrome.testState.local.betterChzzkLiveWatchHistory.entries)[0].sessionDetails[0].closed
    );
});

test("live watch history starts the next SPA live session while the previous close is in flight", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
        },
    });
    const originalSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    let snapshotCallCount = 0;
    let releaseClosedResponse = null;
    chrome.runtime.sendMessage = (message, callback) => {
        if (message?.operation?.kind !== "upsertSessionSnapshot") {
            originalSendMessage(message, callback);
            return;
        }
        snapshotCallCount += 1;
        if (snapshotCallCount === 2) {
            originalSendMessage(message, (response) => {
                releaseClosedResponse = () => callback?.(response);
            });
            return;
        }
        originalSendMessage(message, callback);
    };
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video-a"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/live/channel-a",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    let mediaTimeA = 0;
    let mediaTimeB = 0;

    function configurePlayingVideo(video, getMediaTime) {
        makeVisibleVideo(video);
        Object.defineProperty(video, "paused", { configurable: true, get: () => false });
        Object.defineProperty(video, "ended", { configurable: true, get: () => false });
        Object.defineProperty(video, "playbackRate", { configurable: true, get: () => 1 });
        Object.defineProperty(video, "currentTime", { configurable: true, get: getMediaTime });
        Object.defineProperty(video, "readyState", {
            configurable: true,
            get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
        });
    }

    t.after(async () => {
        releaseClosedResponse?.();
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    });

    const videoA = dom.window.document.getElementById("video-a");
    configurePlayingVideo(videoA, () => mediaTimeA);

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const tick = intervals.find((interval) => interval.ms === 5000)?.fn;
    const flush = intervals.find((interval) => interval.ms === 15000)?.fn;
    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        mediaTimeA += 10;
        tick();
    }
    flush();
    await waitForCondition(() => chrome.testState.runtimeMessages.length === 1);

    const videoB = dom.window.document.createElement("video");
    videoB.id = "video-b";
    configurePlayingVideo(videoB, () => mediaTimeB);
    videoA.replaceWith(videoB);
    dom.window.history.pushState({}, "", "/live/channel-b");
    dom.window.dispatchEvent(
        new dom.window.CustomEvent("cheese-spanner:routechange", {
            detail: { href: dom.window.location.href, source: "test" },
        })
    );
    await waitForCondition(() => typeof releaseClosedResponse === "function");

    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        mediaTimeB += 10;
        tick();
    }
    flush();
    await waitForCondition(() => chrome.testState.runtimeMessages.length === 3);

    const [openA, closedA, openB] = chrome.testState.runtimeMessages.map((message) => message.operation);
    assert.equal(openA.entry.channelId, "channel-a");
    assert.equal(closedA.entry.channelId, "channel-a");
    assert.equal(closedA.session.closed, true);
    assert.equal(closedA.session.watchedSeconds, 60);
    assert.equal(openB.entry.channelId, "channel-b");
    assert.equal(openB.session.closed, false);
    assert.equal(openB.session.watchedSeconds, 60);
    assert.notEqual(openB.session.id, openA.session.id);
});

test("live watch history requires media progress before counting watch time", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
        },
    });
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    const video = dom.window.document.getElementById("video");
    let mediaTime = 0;

    t.after(async () => {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    });

    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "playbackRate", { configurable: true, get: () => 1 });
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => mediaTime });
    Object.defineProperty(video, "readyState", {
        configurable: true,
        get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const tick = intervals.find((interval) => interval.ms === 5000)?.fn;
    const flush = intervals.find((interval) => interval.ms === 15000)?.fn;
    assert.equal(typeof tick, "function");
    assert.equal(typeof flush, "function");

    for (let index = 0; index < 7; index += 1) {
        clock.advance(10000);
        tick();
    }
    flush();
    await waitForAsyncCallbacks();
    assert.equal(
        chrome.testState.runtimeMessages.filter((message) => message?.operation?.kind === "upsertSessionSnapshot")
            .length,
        0
    );

    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        mediaTime += 10;
        tick();
    }
    flush();
    await waitForCondition(
        () =>
            chrome.testState.runtimeMessages.filter((message) => message?.operation?.kind === "upsertSessionSnapshot")
                .length === 1
    );
    const entry = Object.values(chrome.testState.local.betterChzzkLiveWatchHistory.entries)[0];
    assert.equal(entry.watchedSeconds, 60);
});

test("live watch history migrates a flushed provisional record when live detail arrives later", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
        },
    });
    const originalSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    let releaseProvisionalResponse = null;
    let provisionalResponseHeld = false;
    chrome.runtime.sendMessage = (message, callback) => {
        if (message?.operation?.kind === "upsertSessionSnapshot" && !provisionalResponseHeld) {
            provisionalResponseHeld = true;
            originalSendMessage(message, () => {
                releaseProvisionalResponse = () =>
                    callback?.({ ok: true, result: { status: "ignored", reason: "deleted", barrier: Date.now() } });
            });
            return;
        }
        originalSendMessage(message, callback);
    };
    const dom = createPageDom(
        ["<!doctype html>", "<body>", "<main>", '<video id="video"></video>', "</main>", "</body>"].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    const video = dom.window.document.getElementById("video");
    let mediaTime = 0;
    let resolveLiveDetail = null;

    t.after(async () => {
        releaseProvisionalResponse?.();
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    });

    dom.window.fetch = () =>
        new Promise((resolve) => {
            resolveLiveDetail = () =>
                resolve({
                    ok: true,
                    json: async () => ({ content: { liveId: "late-live" } }),
                });
        });
    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "playbackRate", { configurable: true, get: () => 1 });
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => mediaTime });
    Object.defineProperty(video, "readyState", {
        configurable: true,
        get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => typeof resolveLiveDetail === "function");

    const tick = intervals.find((interval) => interval.ms === 5000)?.fn;
    const flush = intervals.find((interval) => interval.ms === 15000)?.fn;
    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        mediaTime += 10;
        tick();
    }
    flush();
    await waitForCondition(() => typeof releaseProvisionalResponse === "function");
    const provisionalRecordId = chrome.testState.runtimeMessages[0].operation.recordId;
    assert.match(provisionalRecordId, /^channel:test-channel:provisional:/);

    resolveLiveDetail();
    await waitForCondition(() =>
        chrome.testState.runtimeMessages.some((message) => message?.operation?.kind === "migrateRecordId")
    );
    await waitForCondition(() => chrome.testState.local.betterChzzkLiveWatchHistory.entries["live:late-live"]);
    const history = chrome.testState.local.betterChzzkLiveWatchHistory;
    assert.equal(history.entries[provisionalRecordId], undefined);
    assert.equal(history.entries["live:late-live"].watchedSeconds, 60);
    assert.equal(history.entries["live:late-live"].liveId, "late-live");
    assert.equal(history.recordAliases[provisionalRecordId].targetRecordId, "live:late-live");

    releaseProvisionalResponse();
    releaseProvisionalResponse = null;
    await waitForCondition(
        () =>
            chrome.testState.runtimeMessages.filter((message) => message?.operation?.kind === "upsertSessionSnapshot")
                .length === 2
    );
    const snapshots = chrome.testState.runtimeMessages.filter(
        (message) => message?.operation?.kind === "upsertSessionSnapshot"
    );
    assert.equal(snapshots[1].operation.recordId, "live:late-live");
    assert.equal(snapshots[1].operation.session.id, snapshots[0].operation.session.id);
});

test("live watch history ignores a late live A response after moving to live B", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<head><title>라이브 A 페이지 제목</title></head>",
            '<body><main><video id="video"></video></main></body>',
        ].join(""),
        "https://chzzk.naver.com/live/channel-a",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    const video = dom.window.document.getElementById("video");
    const liveDetailResolvers = new Map();
    let mediaTime = 0;

    t.after(async () => {
        for (const release of liveDetailResolvers.values()) release();
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    });

    dom.window.fetch = (url) =>
        new Promise((resolve) => {
            const channelId = String(url).includes("/channel-b/") ? "channel-b" : "channel-a";
            liveDetailResolvers.set(channelId, (overrides = {}) =>
                resolve({
                    ok: true,
                    json: async () => ({
                        content: {
                            channelId,
                            channelName: channelId === "channel-b" ? "채널 B" : "채널 A",
                            liveId: channelId === "channel-b" ? "live-b" : "live-a",
                            liveImageUrl:
                                channelId === "channel-b"
                                    ? "https://nng-phinf.pstatic.net/b.jpg"
                                    : "https://nng-phinf.pstatic.net/a.jpg",
                            liveTitle: channelId === "channel-b" ? "방송 B" : "방송 A",
                            ...overrides,
                        },
                    }),
                })
            );
        });
    configureWatchHistoryVideo(dom, video, () => mediaTime);

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => liveDetailResolvers.has("channel-a"));

    dom.window.history.pushState({}, "", "/live/channel-b");
    dom.window.document.title = "라이브 B 페이지 제목";
    dom.window.dispatchEvent(
        new dom.window.CustomEvent("cheese-spanner:routechange", {
            detail: { href: dom.window.location.href, source: "test" },
        })
    );
    await waitForCondition(() => liveDetailResolvers.has("channel-b"));

    liveDetailResolvers.get("channel-b")();
    await waitForAsyncCallbacks();
    liveDetailResolvers.get("channel-a")();
    await waitForAsyncCallbacks();

    const tick = intervals.find((interval) => interval.ms === 5000)?.fn;
    const flush = intervals.find((interval) => interval.ms === 15000)?.fn;
    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        mediaTime += 10;
        tick();
    }
    flush();
    await waitForCondition(
        () => chrome.testState.local.betterChzzkLiveWatchHistory?.entries?.["live:live-b"]?.watchedSeconds === 60
    );

    const history = chrome.testState.local.betterChzzkLiveWatchHistory;
    const entryB = history.entries["live:live-b"];
    assert.deepEqual(Object.keys(history.entries), ["live:live-b"]);
    assert.equal(entryB.channelId, "channel-b");
    assert.equal(entryB.liveId, "live-b");
    assert.equal(entryB.title, "방송 B");
    assert.equal(entryB.thumbnailUrl, "https://nng-phinf.pstatic.net/b.jpg");
    assert.deepEqual(
        entryB.titleHistory.map((row) => row.title),
        ["방송 B"]
    );
    assert.equal(JSON.stringify(entryB).includes("방송 A"), false);
    assert.equal(JSON.stringify(entryB).includes("live-a"), false);
    assert.equal(JSON.stringify(entryB).includes("a.jpg"), false);
});

test("live watch history splits same-channel broadcasts when live detail changes", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<head><title>A DOM 제목</title></head>",
            "<body>",
            "<main>",
            '<video id="video"></video>',
            "</main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    const video = dom.window.document.getElementById("video");
    let nowMs = Date.parse("2026-07-10T12:00:00+09:00");
    let mediaTime = 0;
    let apiLiveId = "broadcast-a";
    let apiTitle = "A 방송";
    let metadataRefreshCallback = null;
    let metadataTimerId = 60000;
    const metadataTimerIds = new Set();
    const originalSetTimeout = dom.window.setTimeout.bind(dom.window);
    const originalClearTimeout = dom.window.clearTimeout.bind(dom.window);
    dom.window.setTimeout = (callback, delayMs, ...args) => {
        if (delayMs === 60000) {
            const id = metadataTimerId++;
            metadataTimerIds.add(id);
            metadataRefreshCallback = () => callback(...args);
            return id;
        }
        return originalSetTimeout(callback, delayMs, ...args);
    };
    dom.window.clearTimeout = (id) => {
        if (metadataTimerIds.has(id)) {
            metadataTimerIds.delete(id);
            return;
        }
        originalClearTimeout(id);
    };

    t.after(async () => {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    });

    dom.window.Date.now = () => nowMs;
    dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({
            content: {
                channelName: "테스트 채널",
                liveId: apiLiveId,
                liveTitle: apiTitle,
            },
        }),
    });
    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "playbackRate", { configurable: true, get: () => 1 });
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => mediaTime });
    Object.defineProperty(video, "readyState", {
        configurable: true,
        get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => typeof metadataRefreshCallback === "function");

    const tick = intervals.find((interval) => interval.ms === 5000)?.fn;
    const flush = intervals.find((interval) => interval.ms === 15000)?.fn;
    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        nowMs += 10000;
        mediaTime += 10;
        tick();
    }
    flush();
    await waitForCondition(
        () => chrome.testState.local.betterChzzkLiveWatchHistory?.entries?.["live:broadcast-a"]?.watchedSeconds === 60
    );

    apiLiveId = "broadcast-b";
    apiTitle = "B 방송";
    dom.window.document.title = "B DOM 제목";
    metadataRefreshCallback();
    await waitForCondition(() =>
        chrome.testState.runtimeMessages.some(
            (message) =>
                message?.operation?.kind === "upsertSessionSnapshot" &&
                message.operation.recordId === "live:broadcast-a" &&
                message.operation.session.closed === true
        )
    );
    await waitForAsyncCallbacks();

    for (let index = 0; index < 6; index += 1) {
        clock.advance(10000);
        nowMs += 10000;
        mediaTime += 10;
        tick();
    }
    flush();
    await waitForCondition(
        () => chrome.testState.local.betterChzzkLiveWatchHistory?.entries?.["live:broadcast-b"]?.watchedSeconds === 60
    );
    video.dispatchEvent(new dom.window.Event("ended"));
    await waitForCondition(
        () =>
            chrome.testState.local.betterChzzkLiveWatchHistory.entries["live:broadcast-b"].sessionDetails[0].closed ===
            true
    );

    const history = chrome.testState.local.betterChzzkLiveWatchHistory;
    const entryA = history.entries["live:broadcast-a"];
    const entryB = history.entries["live:broadcast-b"];
    assert.equal(Object.keys(history.entries).length, 2);
    assert.equal(entryA.watchedSeconds, 60);
    assert.equal(entryB.watchedSeconds, 60);
    assert.equal(entryA.title, "A 방송");
    assert.equal(entryB.title, "B 방송");
    assert.equal(entryA.sessionDetails[0].title, "A 방송");
    assert.equal(entryB.sessionDetails[0].title, "B 방송");
    assert.notEqual(entryA.sessionDetails[0].id, entryB.sessionDetails[0].id);
    assert.equal(
        entryA.titleHistory.some((row) => row.title === "B 방송"),
        false
    );
    assert.equal(
        entryB.titleHistory.some((row) => row.title === "A 방송"),
        false
    );
});

test("live watch history keeps API titles that mention 치지직 mid-title as separate title changes", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
        },
    });
    const final = "롤 내전 - 치지직 스트리머 대회 결승";
    const semi = "롤 내전 - 치지직 스트리머 대회 4강";
    const dom = createPageDom(
        [
            "<!doctype html>",
            `<head><title>${final} - CHZZK</title></head>`,
            '<body><main><video id="video"></video></main></body>',
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    const video = dom.window.document.getElementById("video");
    let nowMs = Date.parse("2026-07-10T12:00:00+09:00");
    let mediaTime = 0;
    let apiTitle = final;
    let metadataRefreshCallback = null;
    const originalSetTimeout = dom.window.setTimeout.bind(dom.window);
    dom.window.setTimeout = (callback, delayMs, ...args) => {
        if (delayMs === 60000) {
            metadataRefreshCallback = () => callback(...args);
            return 60000;
        }
        return originalSetTimeout(callback, delayMs, ...args);
    };

    t.after(async () => {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    });

    dom.window.Date.now = () => nowMs;
    dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({ content: { channelName: "테스트 채널", liveId: "broadcast-a", liveTitle: apiTitle } }),
    });
    makeVisibleVideo(video);
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "playbackRate", { configurable: true, get: () => 1 });
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => mediaTime });
    Object.defineProperty(video, "readyState", {
        configurable: true,
        get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => typeof metadataRefreshCallback === "function");

    const tick = intervals.find((interval) => interval.ms === 5000)?.fn;
    const flush = intervals.find((interval) => interval.ms === 15000)?.fn;
    const watch = () => {
        for (let index = 0; index < 6; index += 1) {
            clock.advance(10000);
            nowMs += 10000;
            mediaTime += 10;
            tick();
        }
        flush();
    };
    const entry = () => chrome.testState.local.betterChzzkLiveWatchHistory?.entries?.["live:broadcast-a"];
    watch();
    await waitForCondition(() => entry()?.watchedSeconds === 60);
    assert.equal(entry().title, final, "the API title keeps the text after '- 치지직'");

    apiTitle = semi;
    metadataRefreshCallback();
    await waitForAsyncCallbacks();
    watch();
    await waitForCondition(() => entry()?.watchedSeconds === 120);

    assert.deepEqual(Object.keys(chrome.testState.local.betterChzzkLiveWatchHistory.entries), ["live:broadcast-a"]);
    assert.equal(entry().title, semi);
    assert.deepEqual(
        entry().titleHistory.map((row) => row.title),
        [final, semi]
    );
});

// A live page whose video plays on a fake clock; tick() is the 5 s tracker and flush() the 15 s writer.
async function createLiveWatchFixture(t, sync = {}, beforeTracking) {
    const chrome = createFakeChrome({ sync: { liveWatchHistoryEnabled: true, ...sync } });
    const dom = createPageDom(
        '<!doctype html><head><title>방송</title></head><body><main><video id="video"></video></main></body>',
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const clock = useFakePerformanceNow(dom);
    const video = dom.window.document.getElementById("video");
    const state = { nowMs: Date.parse("2026-07-10T12:00:00+09:00"), mediaTime: 0, paused: false, ended: false };
    t.after(async () => {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    });
    dom.window.Date.now = () => state.nowMs;
    dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({
            content: { channelName: "테스트 채널", liveId: "broadcast-a", liveTitle: "방송", status: "OPEN" },
        }),
    });
    makeVisibleVideo(video);
    for (const [key, get] of [
        ["paused", () => state.paused],
        ["ended", () => state.ended],
        ["playbackRate", () => 1],
        ["currentTime", () => state.mediaTime],
        ["readyState", () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA],
    ])
        Object.defineProperty(video, key, { configurable: true, get });
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    beforeTracking?.(dom.window.CheeseSpanner.utils);
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => intervals.some((interval) => interval.ms === 5000));
    const tick = intervals.find((interval) => interval.ms === 5000).fn;
    const flush = intervals.find((interval) => interval.ms === 15000).fn;
    const play = (seconds) => {
        clock.advance(seconds * 1000);
        state.nowMs += seconds * 1000;
        state.mediaTime += seconds;
    };
    const watch = (seconds) => {
        for (let left = seconds; left > 0; left -= 5) {
            play(Math.min(5, left));
            tick();
        }
    };
    const entry = () => chrome.testState.local.betterChzzkLiveWatchHistory?.entries?.["live:broadcast-a"];
    return { chrome, clock, dom, video, state, play, watch, tick, flush, entry, intervals };
}

test("a transient worker outage keeps the pending watch time and leaves tracking active", async (t) => {
    const f = await createLiveWatchFixture(t);
    const send = f.chrome.runtime.sendMessage;
    let rejected = 0;
    f.chrome.runtime.sendMessage = (message, reply) => {
        if (message.operation?.kind === "upsertSessionSnapshot" && !rejected) {
            rejected++;
            reply({ ok: false, error: "Worker unavailable" });
            return;
        }
        send(message, reply);
    };
    f.watch(65);
    f.flush();
    await waitForAsyncCallbacks();
    assert.equal(rejected, 1);
    assert.equal(f.entry(), undefined);
    f.watch(15);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 80);
    assert.equal(f.entry().sessions, 1);
    assert.ok(f.intervals.some((interval) => interval.ms === 5000 && !interval.cleared));
});

test("fragmented playback during a long write outage keeps bounded ranges and retries the whole session", async (t) => {
    let largestMerge = 0;
    const f = await createLiveWatchFixture(t, {}, (utils) => {
        const merge = utils.mergeWatchRanges;
        utils.mergeWatchRanges = (ranges, ...args) => {
            largestMerge = Math.max(largestMerge, ranges.length);
            return merge(ranges, ...args);
        };
    });
    const send = f.chrome.runtime.sendMessage;
    const start = f.state.nowMs;
    const failed = [];
    f.chrome.runtime.sendMessage = (message, reply) => {
        if (message.operation?.kind !== "upsertSessionSnapshot") return send(message, reply);
        failed.push(message.operation.session);
        reply({ ok: false, error: "Storage full" });
    };
    for (let i = 0; i < 600; i++) {
        f.play(5);
        f.state.mediaTime--;
        f.tick();
        if (i === 149 || i === 299 || i === 599) {
            f.flush();
            await waitForAsyncCallbacks();
        }
    }
    assert.equal(f.entry(), undefined);
    assert.deepEqual(
        failed.map((s) => [s.watchedSeconds, s.watchedRanges.length]),
        [
            [600, 150],
            [1200, 200],
            [2400, 200],
        ]
    );
    f.chrome.runtime.sendMessage = send;
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 2400);
    await waitForCondition(() => f.chrome.testState.runtimeMessages.some((m) => m.operation?.earlierRanges));
    const recovery = f.chrome.testState.runtimeMessages
        .map((message) => message.operation)
        .filter((op) => op?.kind === "upsertSessionSnapshot");
    assert.equal(recovery.length, 2);
    assert.equal(recovery[0].earlierRanges, undefined);
    assert.equal(recovery[1].session.id, failed[0].id);
    assert.equal(recovery[1].earlierRanges.length, 400);
    assert.equal(recovery[1].earlierRanges[0].startAt, start + 1000);
    assert.equal(recovery[1].earlierRanges.at(-1).endAt, start + 400 * 5000);
    const [stored] = f.entry().sessionDetails;
    assert.equal(f.entry().sessions, 1);
    assert.equal(stored.id, failed[0].id);
    assert.equal(stored.dailySeconds["2026-07-10"], 2400);
    assert.equal(stored.watchedRanges.length, 200);
    assert.equal(stored.watchedRanges[0].startAt, start + 400 * 5000 + 1000);
    assert.equal(stored.watchedRanges.at(-1).endAt, f.state.nowMs);
    assert.ok(largestMerge <= 201, `a failed flush queued ${largestMerge} ranges for another merge`);
});

test("private live tabs skip tracking timers, the activity collector and its account and broadcast lookups", async () => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
            liveWatchHistoryChatEnabled: true,
            liveWatchHistoryDonationEnabled: true,
        },
    });
    chrome.extension = { inIncognitoContext: true };
    const dom = createPageDom(
        '<!doctype html><body><video></video><aside id="aside-chatting"><div role="log"></div></aside></body>',
        "https://chzzk.naver.com/live/" + "a".repeat(32),
        chrome
    );
    const intervals = captureIntervals(dom);
    const requests = [];
    dom.window.fetch = async (url) => {
        requests.push(url);
        return { ok: true, json: async () => ({ content: {} }) };
    };
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "watchActivity.js");
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await new Promise((resolve) => dom.window.CheeseSpannerSettings.getOptions(resolve));
    for (const enabled of [false, true]) {
        for (const listener of chrome.testState.storageChangeListeners)
            listener({ liveWatchHistoryEnabled: { newValue: enabled } }, "sync");
    }
    dom.window.document.querySelector("video").dispatchEvent(new dom.window.Event("playing"));
    dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await waitForAsyncCallbacks();
    assert.deepEqual(requests, []);
    assert.deepEqual(intervals, []);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});

test("an incognito rejection from the worker stops the tab even without a local private flag", async (t) => {
    const f = await createLiveWatchFixture(t);
    let writes = 0;
    f.chrome.runtime.sendMessage = (message, reply) => {
        assert.equal(message.operation.kind, "upsertSessionSnapshot");
        writes++;
        reply({ ok: true, result: { status: "ignored", reason: "incognito" } });
    };
    f.watch(70);
    await f.flush();
    assert.equal(writes, 1);
    assert.ok(f.intervals.every((interval) => interval.cleared));
    f.watch(90);
    f.dom.window.dispatchEvent(new f.dom.window.Event("pagehide"));
    await f.flush();
    assert.equal(writes, 1);
    assert.equal(f.entry(), undefined);
});

test("watch tracking waits for stored permission after a failed settings read, including DOM ready", async () => {
    const chrome = createFakeChrome({ sync: { liveWatchHistoryEnabled: false } });
    const reads = [];
    chrome.storage.sync.get = (_, callback) => reads.push(callback);
    const dom = createPageDom(
        '<!doctype html><body><main><video id="video"></video></main></body>',
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const intervals = captureIntervals(dom);
    const timers = () => intervals.filter(({ ms, cleared }) => !cleared && (ms === 5000 || ms === 15000));
    const notify = (changes) => {
        for (const listener of chrome.testState.storageChangeListeners) listener(changes, "sync");
    };
    let scans = 0;
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    dom.window.CheeseSpanner.utils.getMainVideoElement = () => {
        scans++;
        return null;
    };
    evalRepoScript(dom, "features", "liveWatchHistory.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    assert.equal(timers().length, 0);
    chrome.runtime.lastError = { message: "settings unavailable" };
    reads.shift()();
    delete chrome.runtime.lastError;
    await waitForAsyncCallbacks();
    assert.equal(timers().length, 0);
    notify({ liveWatchHistoryMinMinutes: { newValue: 20 } });
    reads.shift()({ liveWatchHistoryEnabled: false, liveWatchHistoryMinMinutes: 20 });
    assert.equal(scans, 0);
    assert.equal(timers().length, 0);
    assert.equal(chrome.testState.runtimeMessages.length, 0);
    notify({ liveWatchHistoryEnabled: { newValue: true } });
    assert.equal(timers().length, 2);
    assert.ok(scans > 0);
    notify({ liveWatchHistoryEnabled: { newValue: false } });
    assert.equal(timers().length, 0);
});

test("a long minimum keeps unsent intervals without recording early or repeating confirmed ones", async (t) => {
    const f = await createLiveWatchFixture(t, { liveWatchHistoryMinMinutes: 20 });
    const start = f.state.nowMs;
    const snapshots = () =>
        f.chrome.testState.runtimeMessages
            .map((message) => message.operation)
            .filter((op) => op?.kind === "upsertSessionSnapshot");
    const fragment = () => {
        f.play(5);
        f.state.mediaTime--;
        f.tick();
    };
    for (let i = 0; i < 299; i++) fragment();
    await f.flush();
    assert.equal(snapshots().length, 0);
    fragment();
    await f.flush();
    const [first] = snapshots();
    assert.equal(first.session.watchedSeconds, 1200);
    assert.equal(first.earlierRanges.length, 100);
    assert.equal(first.session.watchedRanges.length, 200);
    for (const [i, { startAt, endAt }] of [...first.earlierRanges, ...first.session.watchedRanges].entries()) {
        assert.equal(startAt, start + i * 5000 + 1000);
        assert.equal(endAt, start + (i + 1) * 5000);
    }
    for (let i = 0; i < 3; i++) fragment();
    await f.flush();
    const next = snapshots();
    assert.equal(next.length, 2);
    assert.equal(next[1].session.id, first.session.id);
    assert.equal(next[1].session.watchedSeconds, 1212);
    assert.equal(next[1].session.watchedRanges.length, 200);
    assert.equal(next[1].earlierRanges, undefined);
});

test("rounding the daily snapshot cannot add a second residual to overlapping fractional KST midnight ranges", async (t) => {
    const f = await createLiveWatchFixture(t);
    f.state.nowMs = Date.parse("2026-07-10T23:59:54.085+09:00");
    f.watch(65);
    await f.flush();
    const first = f.entry().sessionDetails[0];
    const second = { ...first, id: "second" };
    const row = {
        watchedSeconds: 130,
        dailySeconds: Object.fromEntries(Object.entries(first.dailySeconds).map(([day, total]) => [day, 2 * total])),
    };
    const totals = f.dom.window.CheeseSpanner.utils.getUniqueWatchTotals(row, [first, second]);
    assert.equal(totals.watchedSeconds, 65);
    assert.equal(totals.dailySeconds["2026-07-10"], 5.915);
    assert.equal(totals.dailySeconds["2026-07-11"], 59.085);
});

test("a deletion during the first write discards all unconfirmed intervals before a new session", async (t) => {
    const f = await createLiveWatchFixture(t);
    const send = f.chrome.runtime.sendMessage;
    let pending;
    f.chrome.runtime.sendMessage = (message, reply) => {
        if (message.operation?.kind !== "upsertSessionSnapshot") return send(message, reply);
        pending = { reply, op: message.operation };
    };
    for (let i = 0; i < 240; i++) {
        f.play(5);
        f.state.mediaTime--;
        f.tick();
    }
    const saving = f.flush();
    await waitForCondition(() => pending);
    assert.equal(pending.op.earlierRanges.length, 40);
    f.watch(10);
    const barrier = f.state.nowMs;
    f.chrome.runtime.sendMessage = send;
    pending.reply({ ok: true, result: { status: "ignored", reason: "deleted", barrier } });
    await saving;
    f.watch(65);
    await f.flush();
    const latest = f.chrome.testState.runtimeMessages.findLast(
        (m) => m.operation?.kind === "upsertSessionSnapshot"
    ).operation;
    assert.notEqual(latest.session.id, pending.op.session.id);
    assert.equal(latest.earlierRanges, undefined);
    assert.ok(latest.session.watchedRanges.every((range) => range.startAt >= barrier));
    assert.equal(f.entry().sessions, 1);
    assert.equal(f.entry().watchedSeconds, 65);
});

test("an invalidated extension document stops watch timers and never resumes an old session", async (t) => {
    const f = await createLiveWatchFixture(t);
    f.watch(65);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 65);
    await waitForAsyncCallbacks();
    const count = f.chrome.testState.runtimeMessages.length;
    const runtimeId = f.chrome.runtime.id;
    f.chrome.runtime.id = undefined;
    f.play(5);
    f.tick();
    for (const delay of [5000, 15000]) {
        assert.ok(f.intervals.some((interval) => interval.ms === delay && interval.cleared));
    }
    f.chrome.runtime.id = runtimeId;
    // A queued callback or a later play event on the old video must not reactivate the document.
    f.video.dispatchEvent(new f.dom.window.Event("playing"));
    f.watch(65);
    f.flush();
    f.dom.window.dispatchEvent(new f.dom.window.Event("pagehide"));
    await waitForAsyncCallbacks();
    assert.equal(f.chrome.testState.runtimeMessages.length, count);
    assert.equal(f.entry().watchedSeconds, 65);
});

test("closed sessions keep one backoff across unrelated options and recover the exact final snapshot", async (t) => {
    const f = await createLiveWatchFixture(t);
    const { window } = f.dom;
    f.watch(60);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 60);
    await waitForAsyncCallbacks();
    const retries = new Map();
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    let sequence = 0;
    window.setTimeout = (fn, ms, ...args) => {
        if (![5000, 10000, 20000, 40000, 300000].includes(ms)) return schedule(fn, ms, ...args);
        const id = --sequence;
        retries.set(id, {
            ms,
            fire: () => {
                retries.delete(id);
                fn(...args);
            },
        });
        return id;
    };
    window.clearTimeout = (id) => {
        if (!retries.delete(id)) cancel(id);
    };
    const send = f.chrome.runtime.sendMessage;
    const sent = [];
    let fail = true;
    f.chrome.runtime.sendMessage = (message, reply) => {
        if (message.operation?.kind === "upsertSessionSnapshot") {
            sent.push(JSON.parse(JSON.stringify(message.operation)));
            if (fail) return reply({ ok: false, error: "Storage temporarily unavailable" });
        }
        send(message, reply);
    };
    f.watch(15);
    f.state.ended = true;
    f.video.dispatchEvent(new window.Event("ended"));
    await waitForCondition(() => retries.size > 0);
    for (const level of [105, 110, 115]) {
        for (const listener of f.chrome.testState.storageChangeListeners)
            listener({ videoBrightnessLevel: { newValue: level } }, "sync");
        await waitForAsyncCallbacks();
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].session.closed, true);
    assert.equal(sent[0].session.watchedSeconds, 75);
    const expected = [5000, 10000, 20000, 40000, 300000, 300000];
    for (const [index, delay] of expected.entries()) {
        assert.equal(retries.size, 1);
        const [timer] = retries.values();
        assert.equal(timer.ms, delay);
        fail = index !== expected.length - 1;
        timer.fire();
        await waitForAsyncCallbacks();
        assert.equal(sent.length, index + 2);
        assert.deepEqual(sent.at(-1), sent[0]);
    }
    await waitForCondition(() => f.entry()?.watchedSeconds === 75);
    assert.equal(f.entry().sessions, 1);
    assert.equal(f.entry().sessionDetails[0].closed, true);
    assert.equal(retries.size, 0);
});

test("same-player URL fragments preserve sub-threshold live watch time", async (t) => {
    const f = await createLiveWatchFixture(t, { liveWatchHistoryMinMinutes: 1 });
    f.watch(45);
    f.dom.window.history.pushState({}, "", "#layout-body");
    f.dom.window.dispatchEvent(new f.dom.window.HashChangeEvent("hashchange"));
    await waitForAsyncCallbacks();
    f.watch(45);
    f.state.ended = true;
    f.video.dispatchEvent(new f.dom.window.Event("ended"));
    await waitForCondition(() => f.entry()?.watchedSeconds === 90);
    assert.equal(f.entry().sessions, 1);
});

test("continuous progress across fractional clock ticks does not retire the first ranges", async (t) => {
    const f = await createLiveWatchFixture(t);
    const start = f.state.nowMs;
    // 한 시계는 0.25ms 단위이고 다른 시계는 정수 ms로 같은 경계를 기록한다.
    for (let i = 0; i < 480; i++) {
        f.clock.advance(i % 2 ? 4999.75 : 5000.25);
        f.state.nowMs += i % 2 ? 4999 : 5001;
        f.state.mediaTime += 5.001;
        f.tick();
    }
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 2400);
    const ranges = f.entry().sessionDetails[0].watchedRanges;
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].startAt, start);
    assert.equal(ranges[0].endAt, start + 2400000);
});

test("a real millisecond pause, incomplete media progress and a wall clock jump remain separate ranges", async (t) => {
    const f = await createLiveWatchFixture(t);
    const { Event } = f.dom.window;
    f.watch(60);
    f.state.paused = true;
    f.video.dispatchEvent(new Event("pause"));
    await waitForCondition(() => f.entry()?.watchedSeconds === 60);
    f.clock.advance(1);
    f.state.nowMs++;
    f.state.paused = false;
    f.video.dispatchEvent(new Event("play"));
    f.play(5);
    f.tick();
    f.play(5);
    f.state.mediaTime -= 0.001;
    f.tick();
    f.state.nowMs += 5000;
    f.play(5);
    f.tick();
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 74);
    const ranges = f.entry().sessionDetails[0].watchedRanges;
    assert.deepEqual(
        Array.from(ranges.slice(1), (row, i) => row.startAt - ranges[i].endAt),
        [1, 1, 5000]
    );
});

test("hidden playback still counts real progress when the 5s tracking interval runs only once a minute", async (t) => {
    const f = await createLiveWatchFixture(t);
    const { document, Event } = f.dom.window;
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    for (let i = 0; i < 240; i++) {
        f.play(0.25);
        f.video.dispatchEvent(new Event("timeupdate"));
    }
    assert.equal(f.entry(), undefined, "time updates do not directly write snapshots");
    f.tick();
    f.flush();
    await waitForAsyncCallbacks();
    assert.equal(f.entry()?.watchedSeconds, 60);
    // A normal tick immediately after an event must not count the interval again.
    f.tick();
    for (let i = 0; i < 60; i++) {
        f.play(1);
        f.video.dispatchEvent(new Event("timeupdate"));
        if (i % 5 === 4) f.tick();
    }
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 120);
    assert.equal(f.entry().sessions, 1);
});

test("hidden progress samples exclude stalls, seeks and paused time and keep the cap across a silent gap", async (t) => {
    const f = await createLiveWatchFixture(t);
    const { document, Event } = f.dom.window;
    f.watch(60);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    const emit = (type) => f.video.dispatchEvent(new Event(type));
    for (let i = 0; i < 8; i++) {
        f.clock.advance(1000);
        f.state.nowMs += 1000;
        emit("timeupdate");
    }
    f.state.mediaTime += 200;
    emit("seeking");
    emit("seeked");
    f.play(8);
    emit("timeupdate");
    f.state.paused = true;
    emit("pause");
    await waitForCondition(() => f.entry()?.watchedSeconds === 68);
    f.play(30);
    emit("timeupdate");
    f.state.paused = false;
    emit("play");
    f.play(60);
    emit("timeupdate");
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 78);
});

test("live watch history counts partial progress before a delayed waiting event at each playback rate", async (t) => {
    const f = await createLiveWatchFixture(t);
    f.watch(60);
    let rate = 1;
    Object.defineProperty(f.video, "playbackRate", { configurable: true, get: () => rate });
    // Five seconds elapse but only one second plays.
    f.play(1);
    f.state.nowMs += 4000;
    f.clock.advance(4000);
    f.video.dispatchEvent(new f.dom.window.Event("waiting"));
    await waitForCondition(() => f.entry()?.watchedSeconds === 61);
    // Rate changes at the end of two seconds of normal playback. Apply the old rate to those two seconds.
    f.play(2);
    rate = 2;
    f.video.dispatchEvent(new f.dom.window.Event("ratechange"));
    f.play(5);
    f.state.mediaTime -= 3; // Two media seconds at 2x, followed by four wall seconds stalled.
    f.tick();
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 64);
    // A forward seek and its wait do not contribute. After seeking, 2x playback resumes.
    f.state.mediaTime += 120;
    f.video.dispatchEvent(new f.dom.window.Event("seeking"));
    f.state.nowMs += 2000;
    f.clock.advance(2000);
    f.video.dispatchEvent(new f.dom.window.Event("seeked"));
    f.play(2);
    f.state.mediaTime += 2;
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 66);
});

for (const stop of ["pause", "ended"]) {
    test(`live watch history counts the seconds played between the last tick and ${stop}`, async (t) => {
        const f = await createLiveWatchFixture(t);
        f.watch(60);
        f.flush();
        await waitForCondition(() => f.entry()?.watchedSeconds === 60);
        // Three more seconds play, then the video stops before the next 5 s tick.
        f.play(3);
        f.state[stop === "pause" ? "paused" : "ended"] = true;
        f.video.dispatchEvent(new f.dom.window.Event(stop));
        await waitForCondition(() => f.entry()?.watchedSeconds === 63);
        // A stopped video that does not advance adds nothing later.
        f.state.nowMs += 5000;
        f.tick();
        f.flush();
        await waitForAsyncCallbacks();
        assert.equal(f.entry().watchedSeconds, 63);
    });
}

for (const leave of ["off", "spa"]) {
    test(`live watch history adds nothing for a paused seek before the session ends by ${leave}`, async (t) => {
        const f = await createLiveWatchFixture(t);
        f.watch(60);
        f.flush();
        await waitForCondition(() => f.entry()?.watchedSeconds === 60);
        f.state.paused = true;
        f.video.dispatchEvent(new f.dom.window.Event("pause"));
        await waitForAsyncCallbacks();
        // While paused, the user seeks 30 s ahead and leaves within the same tick interval.
        f.state.nowMs += 3000;
        f.clock.advance(3000);
        f.state.mediaTime += 30;
        if (leave === "off") {
            for (const listener of f.chrome.testState.storageChangeListeners) {
                listener({ liveWatchHistoryEnabled: { oldValue: true, newValue: false } }, "sync");
            }
        } else {
            f.dom.window.history.pushState({}, "", "/live/other-channel");
            f.dom.window.dispatchEvent(
                new f.dom.window.CustomEvent("cheese-spanner:routechange", {
                    detail: { href: f.dom.window.location.href, source: "test" },
                })
            );
        }
        await waitForAsyncCallbacks();
        await waitForAsyncCallbacks();
        assert.equal(f.entry().watchedSeconds, 60);
    });
}

// 2026-10-30 Chrome measurement on a local media file: replacing the source of the same playing video (new src, load())
// left it paused at media time 0 with only emptied/loadstart, no pause or waiting.
for (const leave of ["off", "spa"]) {
    test(`live watch history adds nothing for a paused seek after the same video reloads its source, ended by ${leave}`, async (t) => {
        const f = await createLiveWatchFixture(t);
        f.watch(60);
        f.flush();
        await waitForCondition(() => f.entry()?.watchedSeconds === 60);
        f.state.mediaTime = 0;
        f.state.paused = true;
        f.video.dispatchEvent(new f.dom.window.Event("emptied"));
        f.video.dispatchEvent(new f.dom.window.Event("loadstart"));
        await waitForAsyncCallbacks();
        // The reloaded video waits paused, the user seeks ahead of the old source's last sample, and leaves before
        // the next tick.
        f.state.nowMs += 1500;
        f.clock.advance(1500);
        f.video.dispatchEvent(new f.dom.window.Event("seeking"));
        f.state.mediaTime = 70;
        f.video.dispatchEvent(new f.dom.window.Event("seeked"));
        if (leave === "off") {
            for (const listener of f.chrome.testState.storageChangeListeners) {
                listener({ liveWatchHistoryEnabled: { oldValue: true, newValue: false } }, "sync");
            }
        } else {
            f.dom.window.history.pushState({}, "", "/live/other-channel");
            f.dom.window.dispatchEvent(
                new f.dom.window.CustomEvent("cheese-spanner:routechange", {
                    detail: { href: f.dom.window.location.href, source: "test" },
                })
            );
        }
        await waitForAsyncCallbacks();
        await waitForAsyncCallbacks();
        assert.equal(f.entry().watchedSeconds, 60);
    });
}

test("live watch history counts the reloaded source once it plays, from its first sample", async (t) => {
    const f = await createLiveWatchFixture(t);
    f.watch(60);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 60);
    f.state.mediaTime = 0;
    f.state.paused = true;
    f.video.dispatchEvent(new f.dom.window.Event("emptied"));
    // The new source loads for 2 s and starts far ahead on the live timeline; loading time is not watching.
    f.state.nowMs += 2000;
    f.clock.advance(2000);
    f.state.mediaTime = 5000;
    f.state.paused = false;
    f.video.dispatchEvent(new f.dom.window.Event("play"));
    f.watch(10);
    // The last 3 s before a pause still count as played on the new source.
    f.play(3);
    f.state.paused = true;
    f.video.dispatchEvent(new f.dom.window.Event("pause"));
    await waitForCondition(() => f.entry()?.watchedSeconds === 73);
    f.flush();
    await waitForAsyncCallbacks();
    assert.equal(f.entry().watchedSeconds, 73);
});

// A paused tick after the reload samples the new source at 0; the video stays stopped until play, so the time
// between that tick and play is loading, not watching, even though play starts far ahead of that sample.
test("live watch history adds nothing for the stopped time between a reloaded source's paused tick and play", async (t) => {
    const f = await createLiveWatchFixture(t);
    f.watch(60);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 60);
    f.state.mediaTime = 0;
    f.state.paused = true;
    f.video.dispatchEvent(new f.dom.window.Event("emptied"));
    f.state.nowMs += 5000;
    f.clock.advance(5000);
    f.tick();
    f.state.nowMs += 2000;
    f.clock.advance(2000);
    f.state.mediaTime = 5000;
    f.state.paused = false;
    f.video.dispatchEvent(new f.dom.window.Event("play"));
    f.watch(10);
    f.play(3);
    f.state.paused = true;
    f.video.dispatchEvent(new f.dom.window.Event("pause"));
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds >= 73);
    await waitForAsyncCallbacks();
    assert.equal(f.entry().watchedSeconds, 73);
});

// The same holds without a reload: a seek made while paused and followed by play within one tick interval.
test("live watch history adds nothing for a paused interval that ends with a seek and play", async (t) => {
    const f = await createLiveWatchFixture(t);
    f.watch(60);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 60);
    f.state.paused = true;
    f.video.dispatchEvent(new f.dom.window.Event("pause"));
    f.state.nowMs += 5000;
    f.clock.advance(5000);
    f.tick();
    f.state.nowMs += 2000;
    f.clock.advance(2000);
    f.state.mediaTime += 30;
    f.state.paused = false;
    f.video.dispatchEvent(new f.dom.window.Event("play"));
    f.watch(10);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds >= 70);
    await waitForAsyncCallbacks();
    assert.equal(f.entry().watchedSeconds, 70);
});

test("live watch history adds nothing when a paused replacement video is ahead of the one that played", async (t) => {
    const f = await createLiveWatchFixture(t);
    f.watch(60);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 60);
    // The page swaps in another, paused video element whose media time is ahead, then the user turns the feature off.
    const replacement = f.dom.window.document.createElement("video");
    makeVisibleVideo(replacement);
    for (const [key, value] of [
        ["paused", true],
        ["ended", false],
        ["playbackRate", 1],
        ["currentTime", f.state.mediaTime + 30],
        ["readyState", f.dom.window.HTMLMediaElement.HAVE_CURRENT_DATA],
    ])
        Object.defineProperty(replacement, key, { configurable: true, get: () => value });
    f.video.replaceWith(replacement);
    f.clock.advance(3000);
    f.state.nowMs += 3000;
    await waitForCondition(() => f.dom.window.document.querySelector("video") === replacement);
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const listener of f.chrome.testState.storageChangeListeners) {
        listener({ liveWatchHistoryEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    await waitForAsyncCallbacks();
    assert.equal(f.entry().watchedSeconds, 60);
});

test("raising the minimum after a session is stored keeps updating that session", async (t) => {
    const f = await createLiveWatchFixture(t);
    f.watch(60);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 60);
    for (const listener of f.chrome.testState.storageChangeListeners) {
        listener({ liveWatchHistoryMinMinutes: { oldValue: 1, newValue: 5 } }, "sync");
    }
    f.watch(30);
    f.flush();
    await waitForCondition(() => f.entry()?.watchedSeconds === 90);
    f.state.paused = true;
    f.video.dispatchEvent(new f.dom.window.Event("pause"));
    await waitForAsyncCallbacks();
    assert.equal(f.entry().watchedSeconds, 90);
    assert.ok(f.entry().sessionDetails[0].leftAt >= f.entry().sessionDetails[0].enteredAt + 90000 - 1000);
});

// Chrome 2026-10-30: og:title is the broadcast title as is; only document.title ends with " - CHZZK".
for (const [label, head, expected] of [
    ["og:title", '<meta property="og:title" content="토크 - CHZZK"><title>페이지 - CHZZK</title>', "토크 - CHZZK"],
    ["document.title", "<title>토크 - CHZZK - CHZZK</title>", "토크 - CHZZK"],
]) {
    test(`live watch history keeps the ${label} page title that itself ends with - CHZZK`, async (t) => {
        const chrome = createFakeChrome({ sync: { liveWatchHistoryEnabled: true } });
        const dom = createPageDom(
            `<!doctype html><head>${head}</head><body><main><video id="video"></video></main></body>`,
            "https://chzzk.naver.com/live/test-channel",
            chrome
        );
        const video = dom.window.document.getElementById("video");
        t.after(async () => {
            for (const listener of chrome.testState.storageChangeListeners) {
                listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
            }
            await waitForAsyncCallbacks();
            dom.window.close();
        });
        // live-detail stays pending, so every title seen comes from the page.
        dom.window.fetch = () => new Promise(() => {});
        makeVisibleVideo(video);
        Object.defineProperty(video, "paused", { configurable: true, get: () => false });
        Object.defineProperty(video, "ended", { configurable: true, get: () => false });
        Object.defineProperty(video, "readyState", {
            configurable: true,
            get: () => dom.window.HTMLMediaElement.HAVE_CURRENT_DATA,
        });

        evalRepoScript(dom, "shared", "settings.js");
        evalContentScripts(dom);
        const utils = dom.window.CheeseSpanner.utils;
        const original = utils.cleanEntryTitle;
        const pageTitles = [];
        utils.cleanEntryTitle = (...args) => {
            const result = original(...args);
            pageTitles.push(result);
            return result;
        };
        evalRepoScript(dom, "features", "liveWatchHistory.js");
        dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
        await waitForCondition(() => pageTitles.length > 0);

        assert.ok(pageTitles.includes(expected), `${label} keeps the broadcast title: ${pageTitles}`);
        assert.equal(pageTitles.includes("토크"), false, "the title's own - CHZZK is never cut");
        assert.equal(pageTitles.includes("페이지"), false, "og:title comes before document.title");
    });
}

async function createVodBroadcastClockFixture(
    detail,
    {
        ageBadge = false,
        currentTime = 2,
        linkedDetails = {},
        nativeDate = "",
        statusRow = true,
        titleText = "Split VOD fixture",
        videoNo = "12345",
        watchHistory = [],
    } = {}
) {
    const chrome = createFakeChrome({
        local: {
            betterChzzkLiveWatchHistory: { entries: watchHistory },
        },
        sync: {
            liveWatchHistoryEnabled: watchHistory.length > 0,
            vodBroadcastClockEnabled: true,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            "<main>",
            '<video id="video"></video>',
            '<div class="pzp-vod-time" id="time">0:00 / 1:00</div>',
            '<div class="_container_17x81_2" id="vod-info">',
            `<div class="_row_17x81_8" id="vod-title-row"><h1 id="title">${titleText}</h1></div>`,
            statusRow
                ? [
                      '<div class="_row_17x81_8 _status_17x81_19" id="native-video-meta">',
                      '<div class="_data_17x81_70"><strong class="_count_17x81_83">조회수 100회</strong>',
                      nativeDate ? `<span class="_count_17x81_83" id="native-date">${nativeDate}</span>` : "",
                      // Observed 2026-10-28 on age-restricted replays: an svg badge with a hidden "19" follows the date.
                      ageBadge
                          ? '<span class="_count_17x81_83" id="native-age-badge"><svg></svg><span class="blind">19</span></span>'
                          : "",
                      nativeDate ? '<span class="_label_17x81_79" id="native-date-label">등록일</span>' : "",
                      "</div></div>",
                  ].join("")
                : "",
            "</div>",
            "</main>",
            "</body>",
        ].join(""),
        `https://chzzk.naver.com/video/${videoNo}`,
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const time = document.getElementById("time");
    const title = document.getElementById("title");

    video.currentTime = currentTime;
    makeVisibleVideo(video);
    time.getBoundingClientRect = () => ({
        width: 120,
        height: 24,
        left: 16,
        top: 324,
        right: 136,
        bottom: 348,
    });
    title.getBoundingClientRect = () => ({
        width: 480,
        height: 36,
        left: 16,
        top: 372,
        right: 496,
        bottom: 408,
    });
    const requests = [];
    dom.window.fetch = async (url) => {
        const requestedVideoNo = decodeURIComponent(String(url).split("/").pop());
        requests.push(requestedVideoNo);
        const requestedDetail = requestedVideoNo === videoNo ? detail : linkedDetails[requestedVideoNo];
        assert.ok(requestedDetail, `unexpected VOD detail request: ${requestedVideoNo}`);
        return {
            ok: true,
            json: async () => ({
                content: {
                    videoNo: requestedVideoNo,
                    videoTitle: "Split VOD fixture",
                    ...requestedDetail,
                },
            }),
        };
    };

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "features", "vodBroadcastClock.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));

    await waitForCondition(() => {
        const clock = document.getElementById("cheese-spanner-vod-broadcast-clock");
        return Boolean(clock?.querySelector(".bcbc-time")?.textContent);
    });

    return {
        clock: document.getElementById("cheese-spanner-vod-broadcast-clock"),
        chrome,
        dom,
        requests,
        video,
    };
}

test("VOD broadcast clock keeps normal VOD start time without a split offset", async () => {
    const originalStart = Date.parse("2026-06-28T00:00:00+09:00");
    const durationSeconds = 60 * 60;
    const { clock } = await createVodBroadcastClockFixture({
        liveOpenDate: "2026-06-28 00:00:00",
        duration: durationSeconds,
        publishDate: new Date(originalStart + durationSeconds * 1000).toISOString(),
    });

    assert.equal(clock.querySelector(".bcbc-time").textContent, "00:00:02");
    assert.match(clock.title, /2026-06-28 00:00:00 KST/);
    assert.equal(clock.title.includes("VOD"), false);
});

// The start shows a year prefix only outside the current KST year, so fixtures dated 2026 accept both forms.
const RANGE_YEAR_2026 = "(?:2026\\.)?";

test("VOD broadcast range joins the native status row without watch history and uses duration instead of publish time", async () => {
    const { dom, requests, video } = await createVodBroadcastClockFixture({
        videoType: "REPLAY",
        liveOpenDate: "2026-10-17 17:07:39",
        duration: 34711,
        publishDate: "2026-10-18 02:55:46",
    });
    const { document } = dom.window;
    const range = document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.ok(range);
    assert.equal(range.parentElement.id, "native-video-meta");
    assert.equal(range.nextElementSibling, null, "the range is the last group of the status row");
    assert.equal(range.dataset.bcbcPlacement, "status-row");
    assert.equal(document.querySelector("[data-cheese-spanner-vod-date-hidden]"), null, "a lone view count stays");
    assert.equal(document.getElementById("vod-title-row").nextElementSibling.id, "native-video-meta");
    assert.match(range.textContent, new RegExp(`^${RANGE_YEAR_2026}10\\.17\\(토\\) 17:07 ~ 10\\.18\\(일\\) 02:46$`));
    assert.equal(range.querySelector(".bcbc-range-start").dateTime, "2026-10-17T08:07:39.000Z");
    assert.equal(range.querySelector(".bcbc-range-end").dateTime, "2026-10-17T17:46:10.000Z");
    assert.equal(range.hasAttribute("title"), false, "the range shows no tooltip");
    assert.equal(range.querySelector("[title]"), null);
    assert.match(range.getAttribute("aria-label"), /한국 시간, 영상 길이 기준/);
    assert.equal(document.getElementById("cheese-spanner-vod-title-history-toggle"), null);
    assert.deepEqual(requests, ["12345"]);

    const mutations = [];
    const observer = new dom.window.MutationObserver((records) => mutations.push(...records));
    observer.observe(range, { childList: true, subtree: true, attributes: true, characterData: true });
    video.currentTime = 120;
    video.dispatchEvent(new dom.window.Event("timeupdate"));
    await waitForCondition(() => document.querySelector(".bcbc-time")?.textContent === "17:09:39");
    assert.equal(mutations.length, 0, "playback must not rewrite static start/end timestamps");
    assert.deepEqual(requests, ["12345"], "the range shares the existing metadata request");
    observer.disconnect();
});

test("VOD broadcast range matches a native title that keeps '- 치지직' mid-title", async () => {
    const title = "롤 내전 - 치지직 스트리머 대회 결승";
    const { dom } = await createVodBroadcastClockFixture(
        {
            videoType: "REPLAY",
            videoTitle: title,
            liveOpenDate: "2026-10-17 17:07:39",
            duration: 34711,
            publishDate: "2026-10-18 02:55:46",
        },
        { titleText: title }
    );
    const range = dom.window.document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.ok(range, "the full API title still finds its own heading");
    assert.equal(range.parentElement.id, "native-video-meta");
});

test("VOD broadcast range never adopts a different heading that only matches after cutting '- 치지직'", async () => {
    const { dom } = await createVodBroadcastClockFixture(
        {
            videoType: "REPLAY",
            videoTitle: "롤 내전",
            liveOpenDate: "2026-10-17 17:07:39",
            duration: 34711,
            publishDate: "2026-10-18 02:55:46",
        },
        { titleText: "롤 내전 - 치지직 스트리머 대회 결승" }
    );
    assert.equal(dom.window.document.getElementById("cheese-spanner-vod-broadcast-range"), null);
});

test("VOD broadcast range stays one unbroken group in the native count color", async () => {
    const { dom } = await createVodBroadcastClockFixture({
        liveOpenDate: "2026-10-25 19:00:00",
        duration: 3600,
    });
    const { document } = dom.window;
    const range = document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.equal(range.querySelector(".bcbc-range-end").textContent, "20:00");
    const rules = [...document.getElementById("cheese-spanner-vod-broadcast-clock-style").sheet.cssRules];
    const style = rules.find((rule) => rule.selectorText === "#cheese-spanner-vod-broadcast-range").style;
    // The native status row wraps whole groups, so the range itself must not break between start and end.
    assert.equal(style.getPropertyValue("white-space"), "nowrap");
    assert.equal(style.getPropertyValue("color"), "var(--bct-text-body)");
    assert.equal(style.getPropertyValue("font-family"), "inherit");
});

test("VOD broadcast range dates an end on another day and adds years outside the reference year", async () => {
    const { dom } = await createVodBroadcastClockFixture({
        liveOpenDate: "2025-12-31 23:00:00",
        duration: 7200,
    });
    const range = dom.window.document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.equal(range.textContent, "2025.12.31(수) 23:00 ~ 2026.01.01(목) 01:00");
    assert.equal(range.querySelector(".bcbc-range-next-day"), null);

    const { dom: longDom } = await createVodBroadcastClockFixture({
        liveOpenDate: "2026-10-25 12:00:00",
        duration: 50 * 60 * 60,
    });
    const longRange = longDom.window.document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.match(
        longRange.textContent,
        new RegExp(`^${RANGE_YEAR_2026}10\\.25\\(일\\) 12:00 ~ 10\\.27\\(화\\) 14:00$`)
    );
});

test("VOD broadcast range replaces any native date with its own dated range", async () => {
    const { dom } = await createVodBroadcastClockFixture(
        { liveOpenDate: "2026-10-25 23:10:00", duration: 6000 },
        { nativeDate: "10.25" }
    );
    const { document } = dom.window;
    const findRange = () => document.getElementById("cheese-spanner-vod-broadcast-range");
    const nativeDate = document.getElementById("native-date");
    assert.equal(findRange().querySelector(".bcbc-range-start").dateTime, "2026-10-25T14:10:00.000Z");

    // Same-day, relative, later publish day and other-year dates all give way to the same range.
    for (const text of ["10.25", "17시간 전", "10.26", "2025.10.25", "2026.10.25."]) {
        nativeDate.textContent = text;
        await waitForCondition(() => nativeDate.hasAttribute("data-cheese-spanner-vod-date-hidden"));
        assert.match(
            findRange().textContent,
            new RegExp(`^${RANGE_YEAR_2026}10\\.25\\(일\\) 23:10 ~ 10\\.26\\(월\\) 00:50$`)
        );
        assert.equal(findRange().dataset.bcbcPlacement, "native-date");
        assert.equal(findRange().hasAttribute("data-bcbc-separator"), true, "the range keeps the native dot");
        assert.equal(dom.window.getComputedStyle(nativeDate).display, "none");
        assert.equal(nativeDate.textContent, text, "the native text itself is never rewritten");
        // The range sits right after the hidden date, before the native hover label.
        assert.equal(findRange().previousElementSibling, nativeDate);
        assert.equal(findRange().nextElementSibling.id, "native-date-label");
    }
    assert.equal(document.querySelectorAll("#cheese-spanner-vod-broadcast-range").length, 1);
});

test("VOD broadcast range replaces only the date of an age-restricted replay and keeps the 19+ badge after it", async () => {
    const { dom } = await createVodBroadcastClockFixture(
        { liveOpenDate: "2026-10-16 20:41:00", duration: 41580 },
        { nativeDate: "10.17", ageBadge: true }
    );
    const { document } = dom.window;
    const range = document.getElementById("cheese-spanner-vod-broadcast-range");
    const nativeDate = document.getElementById("native-date");
    const badge = document.getElementById("native-age-badge");
    assert.match(range.textContent, new RegExp(`^${RANGE_YEAR_2026}10\\.16\\(금\\) 20:41 ~ 10\\.17\\(토\\) 08:14$`));
    assert.equal(nativeDate.hasAttribute("data-cheese-spanner-vod-date-hidden"), true);
    assert.equal(badge.hasAttribute("data-cheese-spanner-vod-date-hidden"), false, "the 19+ badge is not the date");
    assert.notEqual(dom.window.getComputedStyle(badge).display, "none");
    // Native order is views, date, badge; the range takes the date's place before the badge.
    assert.deepEqual(
        [...range.parentElement.children].map((el) => el.id || el.tagName.toLowerCase()),
        ["strong", "native-date", "cheese-spanner-vod-broadcast-range", "native-age-badge", "native-date-label"]
    );
    // The badge's native "._count_ + ._count_" dot no longer applies after the range, so the range CSS draws it.
    const rules = [...document.getElementById("cheese-spanner-vod-broadcast-clock-style").sheet.cssRules];
    const badgeDot = rules.find((rule) =>
        rule.selectorText?.includes(
            '#cheese-spanner-vod-broadcast-range[data-bcbc-placement="native-date"] + [class*="_count_"]::before'
        )
    );
    assert.ok(badgeDot, "badge separator rule");
    assert.equal(badgeDot.style.getPropertyValue("width"), "2px");
    assert.equal(dom.window.getComputedStyle(badge).paddingLeft, "8px");
});

test("VOD broadcast range never treats a 19+ badge as the date when the native date is missing", async () => {
    const { dom } = await createVodBroadcastClockFixture(
        { liveOpenDate: "2026-10-25 12:00:00", duration: 3600 },
        { ageBadge: true }
    );
    const { document } = dom.window;
    const range = document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.equal(range.dataset.bcbcPlacement, "status-row");
    assert.equal(range.parentElement.id, "native-video-meta");
    assert.equal(document.querySelector("[data-cheese-spanner-vod-date-hidden]"), null);
});

test("VOD broadcast range restores a replaced native date when it goes away", async (t) => {
    const removals = {
        "clock option off": (dom, chrome) => {
            chrome.testState.sync.vodBroadcastClockEnabled = false;
            for (const listener of chrome.testState.storageChangeListeners) {
                listener({ vodBroadcastClockEnabled: { newValue: false } }, "sync");
            }
        },
        "route change": (dom) => {
            dom.window.history.pushState({}, "", "/lives");
            dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
        },
        "title mismatch": (dom) => {
            dom.window.document.getElementById("title").firstChild.data = "Another title";
        },
    };
    for (const [name, remove] of Object.entries(removals)) {
        await t.test(name, async () => {
            const { dom, chrome } = await createVodBroadcastClockFixture(
                { liveOpenDate: "2026-10-25 23:10:00", duration: 6000 },
                { nativeDate: "17시간 전" }
            );
            try {
                const { document } = dom.window;
                const nativeDate = document.getElementById("native-date");
                assert.equal(nativeDate.hasAttribute("data-cheese-spanner-vod-date-hidden"), true);
                remove(dom, chrome);
                await waitForCondition(() => !document.getElementById("cheese-spanner-vod-broadcast-range"));
                assert.equal(nativeDate.hasAttribute("data-cheese-spanner-vod-date-hidden"), false);
                assert.equal(document.querySelector("[data-cheese-spanner-vod-date-hidden]"), null);
            } finally {
                dom.window.close();
            }
        });
    }
});

test("VOD broadcast range falls back below the heading and moves into a status row rendered later", async () => {
    const { dom, requests } = await createVodBroadcastClockFixture(
        { liveOpenDate: "2026-10-25 19:00:00", duration: 3600 },
        { statusRow: false }
    );
    const { document } = dom.window;
    const findRange = () => document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.equal(findRange().previousElementSibling.id, "vod-title-row");
    assert.equal(findRange().dataset.bcbcPlacement, "below-title");
    // Wait out the 800ms startup re-sync so only the DOM observer can move the range.
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(findRange().dataset.bcbcPlacement, "below-title");

    const status = document.createElement("div");
    status.className = "_row_17x81_8 _status_17x81_19";
    status.id = "late-status";
    document.getElementById("vod-info").appendChild(status);
    await waitForCondition(() => findRange().parentElement === status);
    assert.equal(findRange().dataset.bcbcPlacement, "status-row");
    assert.equal(document.querySelectorAll("#cheese-spanner-vod-broadcast-range").length, 1);
    assert.deepEqual(requests, ["12345"]);
});

test("VOD broadcast range uses the corrected segment start for split recordings", async () => {
    const { dom } = await createVodBroadcastClockFixture({
        liveOpenDate: "2026-06-28 20:00:00",
        duration: 3600,
        publishDate: "2026-06-29 14:05:00",
    });
    const range = dom.window.document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.match(
        range.querySelector(".bcbc-range-start").textContent,
        new RegExp(`^${RANGE_YEAR_2026}06\\.29\\(월\\) 13:00$`)
    );
    assert.equal(range.querySelector(".bcbc-range-end").textContent, "14:00");
});

test("VOD broadcast range leaves an unavailable duration unknown instead of using the upload date", async (t) => {
    for (const duration of [undefined, null, 0, -1, "invalid", Infinity, 1e20]) {
        await t.test(String(duration), async () => {
            const { dom } = await createVodBroadcastClockFixture({
                liveOpenDate: "2026-10-25 12:00:00",
                duration,
                publishDate: "2026-10-25 15:00:00",
            });
            try {
                const range = dom.window.document.getElementById("cheese-spanner-vod-broadcast-range");
                assert.match(
                    range.querySelector(".bcbc-range-start").textContent,
                    new RegExp(`^${RANGE_YEAR_2026}10\\.25\\(일\\) 12:00$`)
                );
                const end = range.querySelector(".bcbc-range-end");
                assert.equal(end.textContent, "확인 불가");
                assert.equal(end.hasAttribute("datetime"), false);
            } finally {
                dom.window.close();
            }
        });
    }
});

test("VOD broadcast range rejects mismatched video details and uploaded videos", async (t) => {
    for (const detail of [{ videoNo: "67890" }, { videoType: "UPLOAD" }]) {
        await t.test(JSON.stringify(detail), async () => {
            const { dom } = await createVodBroadcastClockFixture({
                liveOpenDate: "2026-10-25 12:00:00",
                duration: 3600,
                ...detail,
            });
            try {
                assert.equal(dom.window.document.getElementById("cheese-spanner-vod-broadcast-range"), null);
            } finally {
                dom.window.close();
            }
        });
    }
});

test("VOD broadcast range follows title replacement, exact title identity and external removal", async () => {
    const { dom, requests } = await createVodBroadcastClockFixture({
        liveOpenDate: "2026-10-25 12:00:00",
        duration: 3600,
    });
    const { document } = dom.window;
    const title = document.getElementById("title");
    const replacement = title.cloneNode(true);
    replacement.getBoundingClientRect = title.getBoundingClientRect;
    title.replaceWith(replacement);
    const findRange = () => document.getElementById("cheese-spanner-vod-broadcast-range");
    findRange().remove();
    await waitForCondition(findRange);
    assert.equal(findRange().parentElement.id, "native-video-meta");
    assert.equal(document.querySelectorAll("#cheese-spanner-vod-broadcast-range").length, 1);

    replacement.firstChild.data = "Another title";
    await waitForCondition(() => !findRange());
    replacement.firstChild.data = "Split VOD fixture";
    await waitForCondition(findRange);
    assert.deepEqual(requests, ["12345"]);
});

test("VOD broadcast range follows the clock option and clears immediately on route changes", async () => {
    const { dom, chrome, requests } = await createVodBroadcastClockFixture({
        liveOpenDate: "2026-10-25 12:00:00",
        duration: 3600,
    });
    const { document } = dom.window;
    const findRange = () => document.getElementById("cheese-spanner-vod-broadcast-range");
    const changeClockOption = (enabled) => {
        chrome.testState.sync.vodBroadcastClockEnabled = enabled;
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ vodBroadcastClockEnabled: { newValue: enabled } }, "sync");
        }
    };
    changeClockOption(false);
    await waitForCondition(() => !findRange());
    changeClockOption(true);
    await waitForCondition(findRange);
    assert.equal(document.querySelectorAll("#cheese-spanner-vod-broadcast-range").length, 1);
    assert.deepEqual(requests, ["12345"], "re-enabling reuses cached detail");

    let resolveDetail;
    dom.window.fetch = () =>
        new Promise((resolve) => {
            resolveDetail = resolve;
        });
    dom.window.history.pushState({}, "", "/video/67890");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    assert.equal(findRange(), null);
    await waitForCondition(() => resolveDetail);
    dom.window.history.pushState({}, "", "/lives");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    resolveDetail({
        ok: true,
        json: async () => ({
            content: {
                videoNo: "67890",
                videoTitle: "Split VOD fixture",
                liveOpenDate: "2026-10-25 15:00:00",
                duration: 3600,
            },
        }),
    });
    // Let the late response pass the metadata promise and the 120ms DOM-sync throttle.
    await waitForAsyncCallbacks(250);
    assert.equal(findRange(), null);
});

test("VOD broadcast range waits for the matching native title after SPA navigation", async () => {
    const { dom, requests } = await createVodBroadcastClockFixture(
        { liveOpenDate: "2026-10-25 12:00:00", duration: 3600 },
        {
            linkedDetails: {
                67890: { videoTitle: "New video", liveOpenDate: "2026-10-24 21:00:00", duration: 7200 },
            },
        }
    );
    const { document } = dom.window;
    const findRange = () => document.getElementById("cheese-spanner-vod-broadcast-range");
    dom.window.history.pushState({}, "", "/video/67890");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    assert.equal(findRange(), null);
    await waitForCondition(() => document.querySelector(".bcbc-time")?.textContent === "21:00:02");
    assert.equal(findRange(), null, "new metadata must not be attached to the old heading");

    document.getElementById("title").firstChild.data = "New video";
    await waitForCondition(findRange);
    assert.match(
        findRange().querySelector(".bcbc-range-start").textContent,
        new RegExp(`^${RANGE_YEAR_2026}10\\.24\\(토\\) 21:00$`)
    );
    assert.equal(findRange().querySelector(".bcbc-range-end").textContent, "23:00");
    assert.deepEqual(requests, ["12345", "67890"]);
});

test("VOD broadcast clock rejects an explicit live id conflict even when the replay video number matches", async () => {
    const originalStart = Date.parse("2026-06-28T00:00:00+09:00");
    const durationSeconds = 60 * 60;
    const { chrome, dom } = await createVodBroadcastClockFixture(
        {
            channelId: "same-channel",
            channelName: "같은 채널",
            liveId: "actual-live",
            liveOpenDate: "2026-06-28 00:00:00",
            duration: durationSeconds,
            publishDate: new Date(originalStart + durationSeconds * 1000).toISOString(),
        },
        {
            watchHistory: [
                {
                    id: "conflicting-live",
                    channelId: "same-channel",
                    channelName: "같은 채널",
                    liveId: "different-live",
                    replayVideoNo: "12345",
                    title: "Split VOD fixture",
                    firstWatchedAt: originalStart,
                    lastWatchedAt: originalStart + 1000,
                    titleHistory: [
                        {
                            title: "충돌한 방송의 이전 방제",
                            firstSeenAt: originalStart - 2000,
                            lastSeenAt: originalStart - 1000,
                        },
                    ],
                },
                {
                    id: "matching-live",
                    channelId: "same-channel",
                    channelName: "같은 채널",
                    liveId: "actual-live",
                    title: "Split VOD fixture",
                    firstWatchedAt: originalStart,
                    lastWatchedAt: originalStart + 1000,
                    titleHistory: [
                        {
                            title: "현재 방송의 이전 방제",
                            firstSeenAt: originalStart - 2000,
                            lastSeenAt: originalStart - 1000,
                        },
                    ],
                },
            ],
        }
    );

    try {
        await waitForCondition(() =>
            dom.window.document
                .getElementById("cheese-spanner-vod-title-history-panel")
                ?.textContent.includes("현재 방송의 이전 방제")
        );
        const panelText = dom.window.document.getElementById("cheese-spanner-vod-title-history-panel").textContent;
        assert.match(panelText, /현재 방송의 이전 방제/);
        assert.doesNotMatch(panelText, /충돌한 방송의 이전 방제/);
    } finally {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener(
                {
                    liveWatchHistoryEnabled: { oldValue: true, newValue: false },
                    vodBroadcastClockEnabled: { oldValue: true, newValue: false },
                },
                "sync"
            );
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    }
});

test("VOD previous-title toggle and panel use the shared CHZZK theme while the clock keeps its player overlay", async () => {
    const originalStart = Date.parse("2026-06-28T00:00:00+09:00");
    const durationSeconds = 60 * 60;
    const { chrome, dom } = await createVodBroadcastClockFixture(
        {
            channelId: "same-channel",
            channelName: "같은 채널",
            liveId: "actual-live",
            liveOpenDate: "2026-06-28 00:00:00",
            duration: durationSeconds,
            publishDate: new Date(originalStart + durationSeconds * 1000).toISOString(),
        },
        {
            watchHistory: [
                {
                    id: "matching-live",
                    channelId: "same-channel",
                    channelName: "같은 채널",
                    liveId: "actual-live",
                    title: "Split VOD fixture",
                    firstWatchedAt: originalStart,
                    lastWatchedAt: originalStart + 1000,
                    titleHistory: [
                        {
                            title: "테마 확인용 이전 방제",
                            firstSeenAt: originalStart - 2000,
                            lastSeenAt: originalStart - 1000,
                        },
                    ],
                },
            ],
        }
    );

    try {
        const { document } = dom.window;
        await waitForCondition(() =>
            document
                .getElementById("cheese-spanner-vod-title-history-panel")
                ?.textContent.includes("테마 확인용 이전 방제")
        );
        const themeStyle = document.getElementById("cheese-spanner-ui-theme");
        const featureStyle = document.getElementById("cheese-spanner-vod-broadcast-clock-style");
        assert.ok(themeStyle, "the feature requests the shared CHZZK theme");
        assert.ok(
            themeStyle.compareDocumentPosition(featureStyle) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
            "the shared theme is requested before the feature style"
        );
        const css = featureStyle.textContent;
        assert.match(
            css,
            /#cheese-spanner-vod-title-history-panel\{[^}]*border:1px solid var\(--bct-border\);[^}]*border-radius:var\(--bct-radius-lg\);[^}]*color:var\(--bct-text\);[^}]*background:var\(--bct-surface\);[^}]*box-shadow:var\(--bct-shadow\);[^}]*font-family:var\(--bct-font\);/s
        );
        assert.match(
            css,
            /#cheese-spanner-vod-title-history-toggle\[aria-expanded="true"\]\{[^}]*color:var\(--bct-brand-text\);/s
        );
        assert.match(css, /\.bcbc-title-history-time\{[^}]*color:var\(--bct-text-muted\);/s);
        assert.doesNotMatch(
            css,
            /prefers-color-scheme|theme_dark|data-theme/,
            "the panel follows CHZZK's theme, not the OS"
        );
        assert.doesNotMatch(css, /var\(--bct-[\w-]+,/, "shared theme variables carry no local fallback");
        // The clock pill sits on the video controls: fixed overlay colors and the copied native control font stay.
        const clockRule = css.match(/#cheese-spanner-vod-broadcast-clock\{[^}]*\}/)?.[0] || "";
        assert.match(clockRule, /color:#fff;[^}]*background:rgba\(0,0,0,0\.38\);[^}]*font-family:inherit;/s);
        assert.doesNotMatch(
            css.replace(/#cheese-spanner-vod-broadcast-clock\{[^}]*\}/, ""),
            /#[0-9a-f]{3,8}\b|rgba?\(/i,
            "only the player overlay keeps fixed colors"
        );
        const formalCopy = [
            ...fs
                .readFileSync(path.join(repoRoot, "features", "vodBroadcastClock.js"), "utf8")
                .matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g),
        ]
            .map((match) => match[2])
            .filter((text) => /[가-힣]/.test(text) && /(?:습|합|됩|입)니다/.test(text));
        assert.deepEqual(formalCopy, [], "VOD clock statuses omit formal endings");
        assert.ok(document.getElementById("cheese-spanner-vod-broadcast-range"));
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ vodBroadcastClockEnabled: { oldValue: true, newValue: false } }, "sync");
        }
        await waitForCondition(() => !document.getElementById("cheese-spanner-vod-broadcast-range"));
        assert.ok(document.getElementById("cheese-spanner-vod-title-history-toggle"), "title history stays enabled");
    } finally {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener(
                {
                    liveWatchHistoryEnabled: { oldValue: true, newValue: false },
                    vodBroadcastClockEnabled: { oldValue: true, newValue: false },
                },
                "sync"
            );
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    }
});

test("VOD broadcast clock applies a 17h split offset for the second VOD segment", async () => {
    const originalStart = Date.parse("2026-06-28T00:00:00+09:00");
    const durationSeconds = 60 * 60;
    const secondSegmentStart = originalStart + 17 * 60 * 60 * 1000;
    const { clock } = await createVodBroadcastClockFixture({
        liveOpenDate: "2026-06-28 00:00:00",
        duration: durationSeconds,
        publishDate: new Date(secondSegmentStart + durationSeconds * 1000).toISOString(),
    });

    assert.equal(clock.querySelector(".bcbc-time").textContent, "17:00:02");
    assert.match(clock.title, /2026-06-28 17:00:00 KST/);
    assert.match(clock.title, /2026-06-28 00:00:00 KST/);
    assert.match(clock.title, /\+17:00:00/);
});

test("VOD broadcast clock stays hidden when the broadcast start time is unavailable", async () => {
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: false,
            vodBroadcastClockEnabled: true,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            "<main>",
            '<video id="video"></video>',
            '<div class="pzp-vod-time" id="time">0:00 / 1:00</div>',
            '<h2 id="title">VOD without start time</h2>',
            "</main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const time = document.getElementById("time");
    document.getElementById("title").getBoundingClientRect = () => ({
        width: 480,
        height: 36,
        left: 16,
        top: 372,
        right: 496,
        bottom: 408,
    });

    video.getBoundingClientRect = () => ({
        width: 640,
        height: 360,
        left: 0,
        top: 0,
        right: 640,
        bottom: 360,
    });
    time.getBoundingClientRect = () => ({
        width: 120,
        height: 24,
        left: 16,
        top: 324,
        right: 136,
        bottom: 348,
    });
    let detailRequests = 0;
    dom.window.fetch = async () => {
        detailRequests++;
        return {
            ok: true,
            json: async () => ({
                content: {
                    videoNo: "12345",
                    videoTitle: "VOD without start time",
                    duration: 3600,
                    publishDate: "2026-10-25 15:00:00",
                },
            }),
        };
    };

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "vodBroadcastClock.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => detailRequests > 0);
    // With a start time the clock renders about 140ms after this response (120ms DOM sync throttle).
    await new Promise((resolve) => setTimeout(resolve, 400));

    assert.equal(detailRequests, 1);
    assert.equal(document.getElementById("cheese-spanner-vod-broadcast-clock"), null);
    assert.equal(document.getElementById("cheese-spanner-vod-broadcast-range"), null);
});

function bindLiveTimeShiftVideoState(video, state) {
    Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => state.currentTime,
        set: (value) => {
            state.currentTime = Number(value);
        },
    });
    Object.defineProperty(video, "paused", {
        configurable: true,
        get: () => state.paused,
    });
    Object.defineProperty(video, "buffered", {
        configurable: true,
        get: () => createTimeRanges([[0, state.bufferedEnd]]),
    });
    Object.defineProperty(video, "seekable", {
        configurable: true,
        get: () => createTimeRanges([[0, state.seekableEnd]]),
    });
    makeVisibleVideo(video);
}

function createLiveTimeShiftGuardDom(chrome) {
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="pzp pzp-pc" id="playerRoot">',
            '<video id="video"></video>',
            '<div class="pzp-pc__progress-slider" id="seekbar" role="slider" aria-valuenow="0"></div>',
            '<div class="pzp-pc__bottom-buttons--left" id="controls">',
            '<div class="pzp-pc__volume-slider" id="volumeSlider" role="slider" aria-valuenow="50" aria-label="\uC74C\uB7C9"></div>',
            '<button class="pzp-pc__playback-switch" id="play" type="button">Play</button>',
            "</div>",
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const seekbar = document.getElementById("seekbar");
    const volumeSlider = document.getElementById("volumeSlider");
    const controls = document.getElementById("controls");
    const play = document.getElementById("play");
    const state = {
        bufferedEnd: 40,
        currentTime: 32,
        paused: false,
        seekableEnd: 40,
    };

    bindLiveTimeShiftVideoState(video, state);
    seekbar.getBoundingClientRect = () => ({
        width: 560,
        height: 12,
        left: 40,
        top: 302,
        right: 600,
        bottom: 314,
    });
    controls.getBoundingClientRect = () => ({
        width: 180,
        height: 40,
        left: 16,
        top: 316,
        right: 196,
        bottom: 356,
    });
    volumeSlider.getBoundingClientRect = () => ({
        width: 80,
        height: 20,
        left: 64,
        top: 326,
        right: 144,
        bottom: 346,
    });
    play.getBoundingClientRect = () => ({
        width: 36,
        height: 36,
        left: 20,
        top: 318,
        right: 56,
        bottom: 354,
    });

    return { controls, document, dom, play, seekbar, state, video, volumeSlider };
}

async function loadSkipControlPage(dom) {
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "skipControl.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    await waitForAsyncCallbacks();
}

function dispatchVideoEvent(dom, video, type) {
    video.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
}

function armLiveTimeShiftGuard(dom, video, state, currentTime = 32) {
    const seekbar = dom.window.document.getElementById("seekbar");
    seekbar?.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, cancelable: true }));
    state.currentTime = currentTime;
    dispatchVideoEvent(dom, video, "seeking");
    dispatchVideoEvent(dom, video, "seeked");
    seekbar?.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true, cancelable: true }));
}

function waitForLiveTimeShiftSync() {
    return new Promise((resolve) => setTimeout(resolve, 650));
}

test("skip pill wheel decrement keeps one second as the minimum step", async () => {
    const chrome = createFakeChrome({
        sync: {
            skipSeconds: 1,
        },
    });
    const { document, dom, state } = createLiveTimeShiftGuardDom(chrome);

    try {
        await loadSkipControlPage(dom);
        const pill = document.getElementById("cheese-spanner-skip-pill");
        assert.ok(pill);

        const wheel = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
        Object.defineProperty(wheel, "deltaY", { value: 100 });
        dispatchTrusted(pill, wheel);

        assert.equal(wheel.defaultPrevented, true);
        assert.equal(pill.querySelector(".bc-value").textContent, "1");

        const key = new dom.window.KeyboardEvent("keydown", {
            key: "ArrowRight",
            code: "ArrowRight",
            bubbles: true,
            cancelable: true,
        });
        document.body.dispatchEvent(key);

        assert.equal(key.defaultPrevented, true);
        assert.equal(state.currentTime, 33);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

test("page-dispatched skip pill wheels and clicks never change or save the skip amount", async () => {
    const chrome = createFakeChrome({ sync: { skipSeconds: 10 } });
    const { document, dom } = createLiveTimeShiftGuardDom(chrome);
    const storeRequests = () =>
        chrome.testState.runtimeMessages.filter((message) => message?.type === "cheese-spanner:settings-store");

    try {
        await loadSkipControlPage(dom);
        const pill = document.getElementById("cheese-spanner-skip-pill");
        const value = pill.querySelector(".bc-value");
        let playerWheels = 0;
        document.getElementById("playerRoot").addEventListener("wheel", () => playerWheels++);

        for (let i = 0; i < 3; i++) {
            const wheel = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1 });
            value.dispatchEvent(wheel);
            assert.equal(wheel.defaultPrevented, true, "the pill still owns its wheel");
        }
        pill.click();
        pill.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 300)); // past the 250ms save debounce
        assert.equal(value.textContent, "10");
        assert.equal(playerWheels, 0);
        assert.deepEqual(storeRequests(), [], "no settings store request");
        assert.equal(chrome.testState.sync.skipSeconds, 10);

        // The user's wheel (and a keyboard or mouse click on the button) still changes and saves it.
        dispatchTrusted(value, new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1 }));
        assert.equal(value.textContent, "11");
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(chrome.testState.sync.skipSeconds, 11);
        dispatchTrusted(pill, new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }));
        assert.equal(value.textContent, "5");
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(chrome.testState.sync.skipSeconds, 5);
        assert.equal(storeRequests().length, 2);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

function useFakePerformanceNow(dom, initialNow = 1000) {
    let now = initialNow;
    Object.defineProperty(dom.window.performance, "now", {
        configurable: true,
        value: () => now,
    });
    return {
        advance(milliseconds) {
            now += milliseconds;
        },
    };
}

async function closeSkipControlPage(dom, chrome) {
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ skipControlEnabled: { newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    dom.window.close();
}

test("live timeshift guard does not roll back keyboard seeks into the near-live gray zone", async () => {
    const chrome = createFakeChrome({
        sync: {
            skipSeconds: 5,
        },
    });
    const { document, dom, state, video } = createLiveTimeShiftGuardDom(chrome);

    try {
        await loadSkipControlPage(dom);
        armLiveTimeShiftGuard(dom, video, state, 32);

        const event = new dom.window.KeyboardEvent("keydown", {
            key: "ArrowRight",
            code: "ArrowRight",
            bubbles: true,
            cancelable: true,
        });
        document.body.dispatchEvent(event);

        assert.equal(event.defaultPrevented, true);
        assert.equal(video.currentTime, 37);

        await waitForLiveTimeShiftSync();

        assert.equal(video.currentTime, 37);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

test("live timeshift guard ignores delayed live startup without user intent", async () => {
    const chrome = createFakeChrome();
    const { dom, state, video } = createLiveTimeShiftGuardDom(chrome);

    try {
        state.bufferedEnd = 1000;
        state.currentTime = 970;
        state.seekableEnd = 1000;
        await loadSkipControlPage(dom);

        dispatchVideoEvent(dom, video, "timeupdate");

        assert.equal(video.currentTime, 970);

        state.currentTime = 1000;
        dispatchVideoEvent(dom, video, "timeupdate");

        assert.equal(video.currentTime, 1000);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

test("live pause snapshot restores a user-paused time-shift", async () => {
    const chrome = createFakeChrome();
    const { dom, play, state, video } = createLiveTimeShiftGuardDom(chrome);

    try {
        state.bufferedEnd = 1000;
        state.currentTime = 970;
        state.seekableEnd = 1000;
        await loadSkipControlPage(dom);

        play.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, cancelable: true }));
        state.paused = true;
        dispatchVideoEvent(dom, video, "pause");

        state.paused = false;
        state.currentTime = 1000;
        dispatchVideoEvent(dom, video, "play");

        assert.ok(video.currentTime >= 970 && video.currentTime < 972);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

test("live pause snapshot restores when the user pauses from the video surface", async () => {
    const chrome = createFakeChrome();
    const { dom, state, video } = createLiveTimeShiftGuardDom(chrome);

    try {
        state.bufferedEnd = 1000;
        state.currentTime = 970;
        state.seekableEnd = 1000;
        await loadSkipControlPage(dom);

        video.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, cancelable: true }));
        state.paused = true;
        dispatchVideoEvent(dom, video, "pause");

        state.paused = false;
        state.currentTime = 1000;
        dispatchVideoEvent(dom, video, "play");

        assert.ok(video.currentTime >= 970 && video.currentTime < 972);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

test("live pause snapshot is discarded when the video element is replaced on the same live route", async () => {
    const chrome = createFakeChrome();
    const { document, dom, play, state, video } = createLiveTimeShiftGuardDom(chrome);
    const clock = useFakePerformanceNow(dom);
    const nextVideo = document.createElement("video");
    const nextState = {
        bufferedEnd: 1000,
        currentTime: 1000,
        paused: false,
        seekableEnd: 1000,
    };

    bindLiveTimeShiftVideoState(nextVideo, nextState);

    try {
        state.bufferedEnd = 1000;
        state.currentTime = 970;
        state.seekableEnd = 1000;
        await loadSkipControlPage(dom);

        play.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, cancelable: true }));
        state.paused = true;
        dispatchVideoEvent(dom, video, "pause");

        video.replaceWith(nextVideo);
        await waitForAsyncCallbacks();
        await waitForAsyncCallbacks();
        await waitForLiveTimeShiftSync();

        dispatchVideoEvent(dom, nextVideo, "play");
        dispatchVideoEvent(dom, nextVideo, "playing");

        assert.equal(nextVideo.currentTime, 1000);

        armLiveTimeShiftGuard(dom, nextVideo, nextState, 970);
        clock.advance(1300);
        nextState.currentTime = 1000;
        dispatchVideoEvent(dom, nextVideo, "seeking");

        assert.ok(nextVideo.currentTime >= 970 && nextVideo.currentTime < 972);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

test("skip controls ignore following preview video when choosing the live player", async () => {
    const chrome = createFakeChrome({
        sync: {
            skipSeconds: 5,
        },
    });
    const { document, dom, state, video } = createLiveTimeShiftGuardDom(chrome);
    const previewMount = document.createElement("div");
    const previewVideo = document.createElement("video");
    const previewState = {
        bufferedEnd: 80,
        currentTime: 10,
        paused: false,
        seekableEnd: 80,
    };

    previewMount.className = "bcfp-player";
    previewMount.setAttribute("data-bcfp-player-mount", "preview");
    previewMount.appendChild(previewVideo);
    document.body.prepend(previewMount);

    Object.defineProperty(previewVideo, "currentTime", {
        configurable: true,
        get: () => previewState.currentTime,
        set: (value) => {
            previewState.currentTime = Number(value);
        },
    });
    Object.defineProperty(previewVideo, "paused", {
        configurable: true,
        get: () => previewState.paused,
    });
    Object.defineProperty(previewVideo, "buffered", {
        configurable: true,
        get: () => createTimeRanges([[0, previewState.bufferedEnd]]),
    });
    Object.defineProperty(previewVideo, "seekable", {
        configurable: true,
        get: () => createTimeRanges([[0, previewState.seekableEnd]]),
    });
    previewVideo.getBoundingClientRect = () => ({
        width: 800,
        height: 450,
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
    });
    video.getBoundingClientRect = () => ({
        width: 320,
        height: 180,
        left: 0,
        top: 0,
        right: 320,
        bottom: 180,
    });

    try {
        await loadSkipControlPage(dom);

        const event = new dom.window.KeyboardEvent("keydown", {
            key: "ArrowRight",
            code: "ArrowRight",
            bubbles: true,
            cancelable: true,
        });
        document.body.dispatchEvent(event);

        assert.equal(event.defaultPrevented, true);
        assert.equal(state.currentTime, 37);
        assert.equal(previewState.currentTime, 10);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

test("live timeshift guard accepts seekbar pointer seeks as user intent", async () => {
    const chrome = createFakeChrome();
    const { dom, seekbar, state, video } = createLiveTimeShiftGuardDom(chrome);

    try {
        await loadSkipControlPage(dom);
        armLiveTimeShiftGuard(dom, video, state, 32);

        seekbar.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, cancelable: true }));
        video.currentTime = 35;
        dispatchVideoEvent(dom, video, "seeking");
        dispatchVideoEvent(dom, video, "seeked");

        assert.equal(video.currentTime, 35);

        await waitForLiveTimeShiftSync();

        assert.equal(video.currentTime, 35);

        seekbar.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 1300));
        video.currentTime = 39;
        dispatchVideoEvent(dom, video, "seeking");

        assert.ok(video.currentTime >= 35 && video.currentTime < 37.5);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

test("live timeshift guard ignores non-seek slider gestures for forced live-edge jumps", async () => {
    const chrome = createFakeChrome();
    const { dom, state, video, volumeSlider } = createLiveTimeShiftGuardDom(chrome);
    const clock = useFakePerformanceNow(dom);

    try {
        await loadSkipControlPage(dom);
        armLiveTimeShiftGuard(dom, video, state, 32);
        clock.advance(1300);

        volumeSlider.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, cancelable: true }));
        video.currentTime = 39;
        dispatchVideoEvent(dom, video, "seeking");

        assert.ok(video.currentTime >= 32 && video.currentTime < 34);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

for (const route of ["live", "video"]) {
    test(`${route} skip controls settle without self-triggered mutations and keep native fade classes`, async (t) => {
        const chrome = createFakeChrome({ sync: { skipLivePauseResumeEnabled: false } });
        const { dom, document, play, controls } = createLiveTimeShiftGuardDom(chrome);
        t.after(() => closeSkipControlPage(dom, chrome));
        dom.reconfigure({ url: `https://chzzk.naver.com/${route}/test-channel` });
        // The current native container uses one hyphen before "left".
        controls.className = "pzp-pc__bottom-buttons-left";
        play.classList.add("pzp-button");
        const style = document.createElement("style");
        style.textContent =
            ".pzp-button{transition:opacity .2s ease-in}.pzp-pc__playback-switch{opacity:0}.pzp-pc.pzp-pc--controls .pzp-pc__playback-switch{opacity:1}";
        document.head.append(style);
        await loadSkipControlPage(dom);
        const pill = document.getElementById("cheese-spanner-skip-pill");
        assert.ok(pill);
        const changes = [];
        const observer = new dom.window.MutationObserver((records) => changes.push(...records));
        observer.observe(controls, { subtree: true, attributes: true, attributeOldValue: true, childList: true });
        t.after(() => observer.disconnect());
        // Let the 800ms startup sync and 160ms/240ms queued visibility work finish.
        await new Promise((resolve) => setTimeout(resolve, 1300));
        changes.length = 0;
        // Two throttle windows expose a feedback loop even when nothing else changes.
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(changes.length, 0, "extension writes must not schedule another control synchronization");
        document.getElementById("playerRoot").classList.add("pzp-pc--controls");
        play.setAttribute("aria-label", "일시 정지");
        await new Promise((resolve) => setTimeout(resolve, 400));
        const classChanges = changes.filter((record) => record.target === pill && record.attributeName === "class");
        assert.equal(classChanges.length, 0, "native control updates must not remove and reapply the fade class");
        assert.equal(dom.window.getComputedStyle(pill).opacity, "1");
        document.getElementById("playerRoot").classList.remove("pzp-pc--controls");
        assert.equal(dom.window.getComputedStyle(pill).opacity, "0");
        assert.equal(dom.window.getComputedStyle(pill).transition, dom.window.getComputedStyle(play).transition);
        const next = controls.cloneNode(false);
        controls.replaceWith(next);
        next.getBoundingClientRect = controls.getBoundingClientRect;
        next.append(play);
        await waitForCondition(() => document.getElementById("cheese-spanner-skip-pill")?.parentElement === next);
        assert.equal(document.querySelectorAll("#cheese-spanner-skip-pill").length, 1);
    });
}

test("VOD skip control follows the adjacent native time fade through control updates", async (t) => {
    const chrome = createFakeChrome({ sync: { skipLivePauseResumeEnabled: false } });
    const { dom, document, play, controls } = createLiveTimeShiftGuardDom(chrome);
    t.after(() => closeSkipControlPage(dom, chrome));
    dom.reconfigure({ url: "https://chzzk.naver.com/video/12345" });
    controls.className = "pzp-pc__bottom-buttons-left";
    play.classList.add("pzp-button");
    const time = document.createElement("div");
    time.className = "pzp-vod-time pzp-pc__vod-time";
    time.getBoundingClientRect = play.getBoundingClientRect;
    controls.append(time);
    const nativeStyle = document.createElement("style");
    nativeStyle.textContent = `
        .pzp-button { transition:opacity .2s ease-in; }
        .pzp-pc__vod-time { transition:opacity .2s ease; }
        .pzp-pc__playback-switch, .pzp-pc__vod-time { opacity:0; }
        .pzp-pc.pzp-pc--controls :is(.pzp-pc__playback-switch, .pzp-pc__vod-time) { opacity:1; }
    `;
    document.head.append(nativeStyle);
    await loadSkipControlPage(dom);
    const pill = document.getElementById("cheese-spanner-skip-pill");
    assert.ok(pill);
    assert.equal(dom.window.getComputedStyle(pill).transition, dom.window.getComputedStyle(time).transition);
    assert.equal(dom.window.getComputedStyle(pill).opacity, "0");
    const player = document.getElementById("playerRoot");
    player.classList.add("pzp-pc--controls");
    assert.equal(dom.window.getComputedStyle(pill).opacity, "1");
    time.style.transition = "opacity .4s linear";
    play.setAttribute("aria-label", "일시 정지");
    await waitForCondition(() => dom.window.getComputedStyle(pill).transition === time.style.transition);
    player.classList.remove("pzp-pc--controls");
    assert.equal(dom.window.getComputedStyle(pill).opacity, "0");
});

test("live fast-forward button seeks to the buffered live edge", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            skipLivePauseResumeEnabled: false,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__bottom-buttons--left" id="controls">',
            '<button class="pzp-pc__playback-switch" id="play" type="button">Play</button>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    video.play = t.mock.fn(async () => {});
    const controls = document.getElementById("controls");
    const play = document.getElementById("play");
    document.body.classList.add("pzp-pc");
    play.classList.add("pzp-button");
    const nativeFade = document.createElement("style");
    nativeFade.textContent =
        ".pzp-button{transition:opacity .2s ease-in}.pzp-pc__playback-switch{opacity:0}.pzp-pc--controls .pzp-pc__playback-switch{opacity:1}";
    document.head.append(nativeFade);

    video.currentTime = 12;
    video.getBoundingClientRect = () => ({
        width: 640,
        height: 360,
        left: 0,
        top: 0,
        right: 640,
        bottom: 360,
    });
    controls.getBoundingClientRect = () => ({
        width: 180,
        height: 40,
        left: 16,
        top: 316,
        right: 196,
        bottom: 356,
    });
    play.getBoundingClientRect = () => ({
        width: 36,
        height: 36,
        left: 20,
        top: 318,
        right: 56,
        bottom: 354,
    });
    Object.defineProperty(video, "buffered", {
        configurable: true,
        get: () => createTimeRanges([[0, 42]]),
    });

    try {
        evalRepoScript(dom, "shared", "settings.js");
        evalContentScripts(dom);
        evalRepoScript(dom, "features", "skipControl.js");
        document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
        await waitForAsyncCallbacks();
        await waitForAsyncCallbacks();

        const button = document.getElementById("cheese-spanner-live-fast-forward");
        assert.ok(button);
        assert.equal(button.parentElement, controls);
        assert.equal(button.previousElementSibling, play, "fast forward keeps its original position after playback");
        assert.equal(button.getAttribute("label"), "\uBE68\uB9AC \uAC10\uAE30");
        assert.equal(button.getAttribute("aria-label"), "\uBE68\uB9AC \uAC10\uAE30");
        assert.equal(button.getAttribute("tooltip"), "\uBE68\uB9AC \uAC10\uAE30");
        assert.equal(button.hasAttribute("title"), false);
        assert.equal(button.classList.contains("knife-ff"), true);
        assert.ok(button.querySelector("ui-next-media-icon.bc-live-ff-icon svg"));
        assert.equal(button.querySelector(".cheese-spanner-player-tooltip").textContent, "빨리 감기");
        assert.equal(button.querySelector(".bc-live-ff-icon").textContent.trim(), "");
        assert.equal(button.disabled, false);

        const pill = document.getElementById("cheese-spanner-skip-pill");
        assert.ok(pill);
        for (const control of [button, pill]) {
            assert.equal(control.style.opacity, "", "native fades must not be frozen at their sampled opacity");
            assert.equal(dom.window.getComputedStyle(control).transition, dom.window.getComputedStyle(play).transition);
            assert.equal(dom.window.getComputedStyle(control).opacity, "0");
        }
        document.body.classList.add("pzp-pc--controls");
        for (const control of [button, pill]) assert.equal(dom.window.getComputedStyle(control).opacity, "1");
        document.body.classList.remove("pzp-pc--controls");
        for (const control of [button, pill]) assert.equal(dom.window.getComputedStyle(control).opacity, "0");

        button.click();

        assert.equal(video.currentTime, 42);
        assert.equal(video.play.mock.callCount(), 1);
    } finally {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ skipControlEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    }
});

test("live fast-forward button jumps to the seekable live edge on a time-machine channel", async (t) => {
    const chrome = createFakeChrome({
        sync: {
            skipLivePauseResumeEnabled: false,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__bottom-buttons--left" id="controls">',
            '<button class="pzp-pc__playback-switch" id="play" type="button">Play</button>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    video.play = t.mock.fn(async () => {});
    const controls = document.getElementById("controls");
    const play = document.getElementById("play");

    video.currentTime = 12;
    video.getBoundingClientRect = () => ({
        width: 640,
        height: 360,
        left: 0,
        top: 0,
        right: 640,
        bottom: 360,
    });
    controls.getBoundingClientRect = () => ({
        width: 180,
        height: 40,
        left: 16,
        top: 316,
        right: 196,
        bottom: 356,
    });
    play.getBoundingClientRect = () => ({
        width: 36,
        height: 36,
        left: 20,
        top: 318,
        right: 56,
        bottom: 354,
    });
    // 타임머신 채널: forward 버퍼 끝(42)은 라이브 엣지(seekable.end=200)보다 한참 뒤.
    Object.defineProperty(video, "buffered", {
        configurable: true,
        get: () => createTimeRanges([[0, 42]]),
    });
    Object.defineProperty(video, "seekable", {
        configurable: true,
        get: () => createTimeRanges([[0, 200]]),
    });

    try {
        evalRepoScript(dom, "shared", "settings.js");
        evalContentScripts(dom);
        evalRepoScript(dom, "features", "skipControl.js");
        document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
        await waitForAsyncCallbacks();
        await waitForAsyncCallbacks();

        const button = document.getElementById("cheese-spanner-live-fast-forward");
        assert.ok(button);
        assert.equal(button.disabled, false);

        button.click();

        assert.equal(video.currentTime, 200);
        assert.equal(video.play.mock.callCount(), 1);
    } finally {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ skipControlEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    }
});

test("live fast-forward button does not duplicate an external knife button", async () => {
    const chrome = createFakeChrome({
        sync: {
            skipLivePauseResumeEnabled: false,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__bottom-buttons--left" id="controls">',
            '<button class="pzp-pc__playback-switch" id="play" type="button">Play</button>',
            '<button class="knife-ff" id="external-ff" type="button" aria-label="\uBE68\uB9AC \uAC10\uAE30"></button>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const controls = document.getElementById("controls");
    const play = document.getElementById("play");
    const externalButton = document.getElementById("external-ff");

    video.getBoundingClientRect = () => ({
        width: 640,
        height: 360,
        left: 0,
        top: 0,
        right: 640,
        bottom: 360,
    });
    controls.getBoundingClientRect = () => ({
        width: 220,
        height: 40,
        left: 16,
        top: 316,
        right: 236,
        bottom: 356,
    });
    play.getBoundingClientRect = () => ({
        width: 36,
        height: 36,
        left: 20,
        top: 318,
        right: 56,
        bottom: 354,
    });
    externalButton.getBoundingClientRect = () => ({
        width: 36,
        height: 36,
        left: 64,
        top: 318,
        right: 100,
        bottom: 354,
    });

    try {
        evalRepoScript(dom, "shared", "settings.js");
        evalContentScripts(dom);
        evalRepoScript(dom, "features", "skipControl.js");
        document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
        await waitForAsyncCallbacks();
        await waitForAsyncCallbacks();

        assert.equal(document.getElementById("cheese-spanner-live-fast-forward"), null);
        assert.equal(document.getElementById("external-ff"), externalButton);
    } finally {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ skipControlEnabled: { newValue: false } }, "sync");
        }
        await waitForAsyncCallbacks();
        dom.window.close();
    }
});

function setupPlaybackShortcutDom(chrome) {
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="pzp pzp-pc" id="playerRoot">',
            '<video id="video"></video>',
            '<div class="pzp-pc__bottom-buttons--left" id="controls">',
            '<button class="pzp-pc__playback-switch" id="play" type="button"></button>',
            '<button class="pzp-pc__volume-button" id="mute" type="button" aria-label="음소거"></button>',
            '<button class="pzp-pc__viewmode-button" id="theater" type="button" aria-label="넓은 화면"></button>',
            '<div id="customTextbox" role="textbox" tabindex="0"></div>',
            "</div>",
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const state = { paused: true, clicks: { play: 0, mute: 0, theater: 0 } };

    Object.defineProperty(video, "paused", { configurable: true, get: () => state.paused });
    video.play = () => {
        state.paused = false;
        return Promise.resolve();
    };
    video.pause = () => {
        state.paused = true;
    };
    makeVisibleVideo(video);

    for (const id of ["play", "mute", "theater"]) {
        const button = document.getElementById(id);
        button.getBoundingClientRect = () => ({ width: 36, height: 36, left: 20, top: 318, right: 56, bottom: 354 });
        button.addEventListener("click", () => {
            state.clicks[id] += 1;
            if (id === "play") state.paused = !state.paused;
        });
    }

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "holdSpeed.js");

    return { dom, document, video, state };
}

function dispatchShortcutKey(
    dom,
    code,
    key,
    { type = "keydown", target = dom.window.document.body, repeat = false } = {}
) {
    const event = new dom.window.KeyboardEvent(type, {
        code,
        key,
        bubbles: true,
        cancelable: true,
        repeat,
    });
    target.dispatchEvent(event);
    return event;
}

function waitForShortcutEffects() {
    return new Promise((resolve) => setTimeout(resolve, 150));
}

test("hold speed preserves live Space hold and short press without a second toggle", async () => {
    const chrome = createFakeChrome();
    const { dom, state, video } = setupPlaybackShortcutDom(chrome);

    try {
        await waitForAsyncCallbacks();

        const holdDown = dispatchShortcutKey(dom, "Space", " ");
        assert.equal(holdDown.defaultPrevented, true);
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(video.playbackRate, 2);
        assert.equal(state.paused, true);

        const holdUp = dispatchShortcutKey(dom, "Space", " ", { type: "keyup" });
        assert.equal(holdUp.defaultPrevented, true);
        assert.equal(video.playbackRate, 1);
        assert.equal(state.paused, true);

        dispatchShortcutKey(dom, "Space", " ");
        dispatchShortcutKey(dom, "Space", " ", { type: "keyup" });
        await waitForShortcutEffects();
        assert.equal(state.paused, false, "the short Space press must toggle playback once");
        assert.equal(state.clicks.play, 0, "the short press must not also click the native play button");
    } finally {
        dom.window.close();
    }
});

test("native playback shortcuts pass through without synthetic control clicks", async (t) => {
    const chrome = createFakeChrome({ sync: { holdSpeedEnabled: false } });
    const { dom, state, video } = setupPlaybackShortcutDom(chrome);
    t.after(() => dom.window.close());
    await waitForAsyncCallbacks();
    for (const target of [dom.window.document.body, video]) {
        for (const [code, key] of [
            ["Space", " "],
            ["KeyM", "m"],
            ["KeyF", "f"],
            ["KeyT", "t"],
        ]) {
            let received = 0;
            const nativeHandler = (event) => {
                if (event.code === code) received++;
            };
            dom.window.document.addEventListener("keydown", nativeHandler);
            const event = dispatchShortcutKey(dom, code, key, { target });
            assert.equal(event.defaultPrevented, false, `${code} remains available to the native handler`);
            assert.equal(received, 1);
            dom.window.document.removeEventListener("keydown", nativeHandler);
        }
    }
    await waitForShortcutEffects();
    assert.deepEqual(state.clicks, { play: 0, mute: 0, theater: 0 });
    assert.equal(state.paused, true);
});

test("Space, M and speed keys are left to the native ad during ad breaks, and F/T only during a live one", async (t) => {
    const chrome = createFakeChrome({ sync: { screenShortcutsEnabled: true } });
    const { dom, document, state, video } = setupPlaybackShortcutDom(chrome);
    t.after(() => dom.window.close());
    evalRepoScript(dom, "features", "screenShortcuts.js");
    await waitForAsyncCallbacks();
    const adMedia = (wrapper) => {
        const placeholder = wrapper.querySelector("video");
        const calls = [];
        placeholder.getBoundingClientRect = () => ({
            width: 1920,
            height: 1080,
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        });
        Object.defineProperty(placeholder, "paused", { configurable: true, get: () => false });
        placeholder.play = () => {
            calls.push("play");
            return Promise.resolve();
        };
        placeholder.pause = () => calls.push("pause");
        return { placeholder, calls };
    };
    const assertSpaceAndSpeedPass = async (label, ad) => {
        const down = dispatchShortcutKey(dom, "Space", " ");
        const up = dispatchShortcutKey(dom, "Space", " ", { type: "keyup" });
        assert.equal(down.defaultPrevented, false, `${label}: Space keydown reaches the native ad`);
        assert.equal(up.defaultPrevented, false, `${label}: Space keyup reaches the native ad`);
        const speed = dispatchShortcutKey(dom, "BracketRight", "]");
        assert.equal(speed.defaultPrevented, false, `${label}: the speed key is not consumed`);
        await waitForShortcutEffects();
        assert.equal(state.paused, true, `${label}: the main video is not toggled`);
        assert.equal(video.playbackRate, 1, `${label}: the main rate is unchanged`);
        assert.deepEqual(ad.calls, [], `${label}: the ad placeholder is not toggled`);
        assert.equal(ad.placeholder.playbackRate, 1, `${label}: the ad rate is unchanged`);
    };

    // (a) Live mid-roll (2026-11-05 public bundle): a shown wrapper outside the main player with a larger video.
    const mid = document.createElement("div");
    mid.id = "midAdPlayerWrapper";
    mid.style.display = "block";
    mid.innerHTML = '<video id="midPlayer"></video><div id="midAdVideoContainer"></div>';
    document.body.append(mid);
    await assertSpaceAndSpeedPass("mid-roll", adMedia(mid));
    const mute = dispatchShortcutKey(dom, "KeyM", "m");
    assert.equal(mute.defaultPrevented, false, "M reaches the native ad mute");
    // The live ad plays outside the main player, so T would only widen the hidden main player.
    const theater = dispatchShortcutKey(dom, "KeyT", "t");
    assert.equal(theater.defaultPrevented, false, "T is left to the native page during a live ad");
    await waitForShortcutEffects();
    assert.deepEqual(state.clicks, { play: 0, mute: 0, theater: 0 });

    // (b) Live pre-roll: the mounted wrapper with a hidden, zero-sized main video.
    mid.style.display = "none";
    video.getBoundingClientRect = () => ({ width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 });
    const pre = document.createElement("div");
    pre.id = "preAdPlayerWrapper";
    pre.innerHTML = '<video id="preAdContentPlayer"></video><div id="preAdVideoContainer"></div>';
    document.body.append(pre);
    await assertSpaceAndSpeedPass("pre-roll", adMedia(pre));

    // (c) After the break the extension keys apply to the main video again.
    pre.remove();
    makeVisibleVideo(video);
    const down = dispatchShortcutKey(dom, "Space", " ");
    assert.equal(down.defaultPrevented, true);
    dispatchShortcutKey(dom, "Space", " ", { type: "keyup" });
    await waitForShortcutEffects();
    assert.equal(state.paused, false, "the short Space press toggles the main video");
    const speed = dispatchShortcutKey(dom, "BracketRight", "]");
    assert.equal(speed.defaultPrevented, true);
    assert.equal(video.playbackRate, 1.25);
    const afterMute = dispatchShortcutKey(dom, "KeyM", "m");
    assert.equal(afterMute.defaultPrevented, true);
    assert.equal(state.clicks.mute, 1);
    const afterTheater = dispatchShortcutKey(dom, "KeyT", "t");
    assert.equal(afterTheater.defaultPrevented, true);
    assert.equal(state.clicks.theater, 1);

    // (d) A VOD ad break (2026-11-05 public bundle: pzp-pc--adbreak on the main pzp root) plays inside the player:
    // Space, M and the speed keys stay native, while T still applies to the player that shows the ad.
    const playerRoot = document.getElementById("playerRoot");
    playerRoot.classList.add("pzp-pc--adbreak");
    const vodDown = dispatchShortcutKey(dom, "Space", " ");
    dispatchShortcutKey(dom, "Space", " ", { type: "keyup" });
    assert.equal(vodDown.defaultPrevented, false, "VOD ad: Space reaches the native ad");
    const vodSpeed = dispatchShortcutKey(dom, "BracketRight", "]");
    assert.equal(vodSpeed.defaultPrevented, false, "VOD ad: the speed key is not consumed");
    const vodMute = dispatchShortcutKey(dom, "KeyM", "m");
    assert.equal(vodMute.defaultPrevented, false, "VOD ad: M reaches the native ad mute");
    const vodTheater = dispatchShortcutKey(dom, "KeyT", "t");
    assert.equal(vodTheater.defaultPrevented, true, "VOD ad: T still applies to the player showing the ad");
    await waitForShortcutEffects();
    assert.equal(state.paused, false, "VOD ad: the main video is not toggled");
    assert.equal(video.playbackRate, 1.25, "VOD ad: the main rate is unchanged");
    assert.deepEqual(state.clicks, { play: 0, mute: 1, theater: 2 });
    playerRoot.classList.remove("pzp-pc--adbreak");
});

test("history page renders only canonical CHZZK live links from stored rows", async () => {
    const startedAt = Date.now() - 60000;
    const dateKey = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const entry = (id, title, liveUrl, channelId = "") => ({
        id,
        channelId,
        channelName: "Security Test Channel",
        title,
        liveUrl,
        firstWatchedAt: startedAt,
        lastWatchedAt: startedAt + 60000,
        watchedSeconds: 60,
        dailySeconds: { [dateKey]: 60 },
        sessions: 1,
    });
    const chrome = createFakeChrome({
        local: {
            betterChzzkLiveWatchHistory: {
                entries: {
                    "live:trusted": entry(
                        "live:trusted",
                        "Trusted legacy link",
                        "https://chzzk.naver.com/live/trusted-channel?from=legacy#title"
                    ),
                    "live:external": entry("live:external", "External link", "https://evil.example/phish"),
                    "live:script": entry("live:script", "Script link", "javascript:alert(1)"),
                    "live:channel": entry(
                        "live:channel",
                        "Channel-derived link",
                        "https://evil.example/ignored",
                        "safe-channel"
                    ),
                },
            },
        },
    });
    const dom = createDom("history.html", "history.html", chrome);

    evalRepoScript(dom, "shared", "data.js");
    evalRepoScript(dom, "history.js");
    await waitForAsyncCallbacks();

    const titles = Array.from(dom.window.document.querySelectorAll(".history-item-main > :first-child"));
    const findTitle = (text) => titles.find((node) => node.textContent === text);
    assert.ok(findTitle("Trusted legacy link"), dom.window.document.getElementById("historyList").innerHTML);
    assert.equal(findTitle("Trusted legacy link").href, "https://chzzk.naver.com/live/trusted-channel");
    assert.equal(findTitle("External link").tagName, "STRONG");
    assert.equal(findTitle("Script link").tagName, "STRONG");
    assert.equal(findTitle("Channel-derived link").getAttribute("href"), "#");
    assert.equal(dom.window.document.getElementById("historyList").innerHTML.includes("evil.example"), false);
    dom.window.close();
});

test("history page counts overlapping tab ranges once while keeping a single merged session row", async () => {
    const startMs = Date.parse("2026-06-29T09:00:00+09:00");
    const watchedSeconds = 10 * 60;
    const dateKey = "2026-06-29";
    const session = (id) => ({
        dailySeconds: { [dateKey]: watchedSeconds },
        enteredAt: startMs,
        id,
        leftAt: startMs + watchedSeconds * 1000,
        watchedRanges: [{ startAt: startMs, endAt: startMs + watchedSeconds * 1000 }],
        watchedSeconds,
    });
    const chrome = createFakeChrome({
        local: {
            betterChzzkLiveWatchHistory: {
                entries: {
                    "live:overlapping-tabs": {
                        channelId: "test-channel",
                        channelName: "테스트 채널",
                        dailySeconds: { [dateKey]: watchedSeconds * 2 },
                        firstWatchedAt: startMs,
                        id: "live:overlapping-tabs",
                        lastWatchedAt: startMs + watchedSeconds * 1000,
                        liveId: "overlapping-tabs",
                        sessionDetails: [session("tab-a"), session("tab-b")],
                        title: "동시 탭 기록",
                        watchedSeconds: watchedSeconds * 2,
                    },
                },
            },
        },
    });
    const dom = createDom("history.html", "history.html", chrome);

    evalRepoScript(dom, "shared", "data.js");
    evalRepoScript(dom, "history.js");
    await waitForAsyncCallbacks();

    const { document } = dom.window;
    assert.equal(document.getElementById("totalWatchTime").textContent, "10분");
    assert.equal(document.getElementById("monthWatchTime").textContent, "10분");
    assert.match(document.querySelector(`[data-date="${dateKey}"]`).getAttribute("aria-label"), /10분/);
    document.querySelector(".history-entry-detail").click();
    assert.equal(document.querySelectorAll(".history-session-item").length, 1);
    assert.match(document.querySelector(".history-session-item").textContent, /시청10분/);
    dom.window.close();
});

test("history totals deduplicate recorded time across broadcasts without changing individual durations", async (t) => {
    const base = Date.parse("2026-06-30T23:00:00+09:00");
    for (const scenario of [
        {
            name: "identical",
            spans: [
                [0, 600],
                [0, 600],
            ],
            seconds: 600,
            june: 600,
            july: 0,
        },
        {
            name: "partial",
            spans: [
                [0, 600],
                [300, 900],
            ],
            seconds: 900,
            june: 900,
            july: 0,
        },
        {
            name: "nested",
            spans: [
                [0, 1200],
                [300, 600],
                [0, 1200],
            ],
            seconds: 1200,
            june: 1200,
            july: 0,
        },
        {
            name: "disjoint",
            spans: [
                [0, 600],
                [900, 1500],
            ],
            seconds: 1200,
            june: 1200,
            july: 0,
        },
        {
            name: "short gap",
            spans: [
                [0, 600],
                [601, 1201],
            ],
            seconds: 1200,
            june: 1200,
            july: 0,
        },
        {
            name: "month boundary",
            spans: [
                [3000, 4200],
                [3300, 4500],
            ],
            seconds: 1500,
            june: 600,
            july: 900,
        },
        {
            name: "missing ranges",
            spans: [
                [0, 600],
                [0, 600],
            ],
            legacy: true,
            seconds: 1200,
            june: 1200,
            july: 0,
        },
        {
            name: "partial ranges",
            spans: [
                [0, 600],
                [0, 600],
            ],
            residual: 300,
            seconds: 900,
            june: 900,
            july: 0,
        },
    ]) {
        await t.test(scenario.name, async (t) => {
            const rows = scenario.spans.map(([start, end], index) => {
                const startAt = base + start * 1000;
                const endAt = base + end * 1000;
                const residual = index === 1 ? scenario.residual || 0 : 0;
                const watchedSeconds = end - start + residual;
                const dailySeconds = {};
                if (start < 3600) dailySeconds["2026-06-30"] = Math.min(end, 3600) - start + residual;
                if (end > 3600) dailySeconds["2026-07-01"] = end - Math.max(start, 3600);
                return {
                    id: `live:overlap-${index}`,
                    channelId: `channel-${index}`,
                    channelName: `채널 ${index}`,
                    title: `방송 ${index}`,
                    firstWatchedAt: startAt,
                    lastWatchedAt: endAt,
                    watchedSeconds,
                    dailySeconds,
                    sessionDetails: [
                        {
                            id: `session-${index}`,
                            enteredAt: startAt,
                            leftAt: endAt,
                            watchedSeconds,
                            dailySeconds,
                            watchedRanges: scenario.legacy && index === 1 ? [] : [{ startAt, endAt }],
                        },
                    ],
                };
            });
            const chrome = createFakeChrome({ local: { betterChzzkLiveWatchHistory: { entries: rows } } });
            const dom = createDom("history.html", "history.html", chrome);
            t.after(() => dom.window.close());
            evalRepoScript(dom, "shared", "data.js");
            evalRepoScript(dom, "history.js");
            await waitForAsyncCallbacks();
            const { window } = dom;
            assert.equal(window.getUniqueWatchSecondsForScope(), scenario.seconds);
            assert.equal(window.getUniqueWatchSecondsForMonth(2026, 6), scenario.june);
            assert.equal(window.getUniqueWatchSecondsForMonth(2026, 7), scenario.july);
            assert.equal(window.getDayTotals(2026, 6)["2026-06-30"] || 0, scenario.june);
            assert.equal(window.getDayTotals(2026, 7)["2026-07-01"] || 0, scenario.july);
            assert.equal(
                window.document.getElementById("totalWatchTime").textContent,
                window.formatDuration(scenario.seconds)
            );
            const normalized = window.normalizeHistory({ entries: rows });
            assert.deepEqual(
                Array.from(normalized, (row) => row.watchedSeconds).sort((a, b) => a - b),
                rows.map((row) => row.watchedSeconds).sort((a, b) => a - b)
            );
            const dateKey = scenario.july ? "2026-07-01" : "2026-06-30";
            const monthSeconds = scenario.july || scenario.june;
            assert.equal(
                window.document.getElementById("monthWatchTime").textContent,
                window.formatDuration(monthSeconds)
            );
            assert.ok(
                window.document
                    .querySelector(`[data-date="${dateKey}"]`)
                    .getAttribute("aria-label")
                    .includes(window.formatDuration(monthSeconds))
            );
            assert.deepEqual(
                Array.from(window.document.querySelectorAll(".history-item-time"), (node) => node.textContent).sort(),
                rows.map((row) => window.formatDuration(row.dailySeconds[dateKey])).sort()
            );
        });
    }
});

for (const permissionGranted of [false, true]) {
    test("multiview option handles permission " + (permissionGranted ? "approval" : "denial"), async (t) => {
        const chrome = createFakeChrome({ sync: { liveMultiviewEnabled: false }, permissionGranted });
        const dom = createDom("options.html", "options.html", chrome);
        t.after(() => dom.window.close());
        evalRepoScript(dom, "shared", "settings.js");
        evalRepoScript(dom, "options.js");
        // The fake storage answers on Node timers that closing the window does not cancel, so a load or save still
        // running at teardown would touch the closed document. Each click marks the save in flight before returning.
        const optionsSettled = () =>
            waitForCondition(() => dom.window.CheeseSpannerOptionsPage.isReady(), {
                message: "options load or save did not finish",
            });
        await optionsSettled();
        const input = queryOption(dom.window.document, "liveMultiviewEnabled");
        input.checked = true;
        dispatch(dom, input, "change");
        dom.window.document.getElementById("save").click();
        await optionsSettled();
        assert.equal(chrome.testState.permissionRequests.length, 1);
        assert.deepEqual(Array.from(chrome.testState.permissionRequests[0].origins), ["https://*.pstatic.net/*"]);
        assert.equal(input.checked, permissionGranted);
        assert.equal(chrome.testState.sync.liveMultiviewEnabled, permissionGranted);
        if (permissionGranted) {
            const volume = queryOption(dom.window.document, "volumeWheelStep");
            volume.value = "6";
            dispatch(dom, volume, "input");
            dom.window.document.getElementById("save").click();
            await optionsSettled();
            assert.equal(chrome.testState.permissionRequests.length, 1, "already enabled media must not request again");
            assert.equal(chrome.testState.sync.volumeWheelStep, 6);
        }
    });
}

test("volume wheel ignores multiview secondary videos when choosing media volume", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="bcfp-player" data-bcfp-player-mount="preview">',
            '<video id="previewVideo"></video>',
            "</div>",
            '<div class="pzp-pc" id="playerRoot">',
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="vol">',
            '<button class="pzp-pc__volume-button" type="button"></button>',
            "</div>",
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const previewVideo = document.getElementById("previewVideo");
    const vol = document.getElementById("vol");
    previewVideo.parentElement.removeAttribute("class");
    previewVideo.parentElement.removeAttribute("data-bcfp-player-mount");
    previewVideo.parentElement.removeAttribute("data-bcfp-tooltip");
    previewVideo.removeAttribute("class");
    previewVideo.removeAttribute("data-bcfp-player-mount");
    previewVideo.setAttribute("data-bcmv-video", "1");

    video.volume = 0.5;
    previewVideo.volume = 0.1;
    previewVideo.getBoundingClientRect = () => ({
        width: 800,
        height: 450,
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
    });
    video.getBoundingClientRect = () => ({ width: 320, height: 180, left: 0, top: 0, right: 320, bottom: 180 });
    vol.getBoundingClientRect = () => ({ width: 40, height: 40, left: 20, top: 320, right: 60, bottom: 360 });

    evalVolumeWheelScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const up = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(up, "deltaY", { value: -100 });
    vol.dispatchEvent(up);

    assert.ok(Math.abs(video.volume - 0.55) < 1e-6);
    assert.ok(Math.abs(previewVideo.volume - 0.1) < 1e-6);
    assert.equal(up.defaultPrevented, true);
});

test("auto quality ignores the multiview secondary video when choosing the main player", async () => {
    const chrome = createFakeChrome();
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div data-bcfp-tooltip="1"><video id="preview" class="bcfp-player" data-bcfp-player-mount="preview"></video></div>',
            '<pzp-player><video id="main"></video></pzp-player>',
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const preview = document.getElementById("preview");
    const main = document.getElementById("main");
    preview.parentElement.removeAttribute("class");
    preview.parentElement.removeAttribute("data-bcfp-player-mount");
    preview.parentElement.removeAttribute("data-bcfp-tooltip");
    preview.removeAttribute("class");
    preview.removeAttribute("data-bcfp-player-mount");
    preview.setAttribute("data-bcmv-video", "1");
    const tracks = [
        { id: "auto", label: "auto 1080p", height: 1080 },
        { id: "480", label: "480p", height: 480, kind: "main" },
        { id: "720", label: "720p", height: 720, kind: "main" },
    ];
    const trackList = createVideoTrackList(tracks, 1);

    main.currentTime = 2;
    preview.currentTime = 5;
    makeVisibleVideo(main);
    preview.getBoundingClientRect = () => ({
        width: 800,
        height: 450,
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
    });
    Object.defineProperty(main, "videoTracks", {
        configurable: true,
        get: () => trackList,
    });

    evalRepoScript(dom, "features", "autoQualityPage.js");

    const result = requestAutoQualityApply(dom, "1080p");
    assert.equal(result.status, "selected");
    assert.equal(trackList.selectedIndex, 2);
    assert.equal(preview.currentTime, 5);
    disableAutoQualityPage(dom);
    await waitForAsyncCallbacks();
    dom.window.close();
});

test("skip controls ignore multiview secondary video when choosing the live player", async () => {
    const chrome = createFakeChrome({
        sync: {
            skipSeconds: 5,
        },
    });
    const { document, dom, state, video } = createLiveTimeShiftGuardDom(chrome);
    const previewMount = document.createElement("div");
    const previewVideo = document.createElement("video");
    const previewState = {
        bufferedEnd: 80,
        currentTime: 10,
        paused: false,
        seekableEnd: 80,
    };

    previewMount.className = "bcfp-player";
    previewMount.setAttribute("data-bcfp-player-mount", "preview");
    previewMount.appendChild(previewVideo);
    document.body.prepend(previewMount);
    previewMount.removeAttribute("class");
    previewMount.removeAttribute("data-bcfp-player-mount");
    previewMount.removeAttribute("data-bcfp-tooltip");
    previewVideo.removeAttribute("class");
    previewVideo.removeAttribute("data-bcfp-player-mount");
    previewVideo.setAttribute("data-bcmv-video", "1");

    Object.defineProperty(previewVideo, "currentTime", {
        configurable: true,
        get: () => previewState.currentTime,
        set: (value) => {
            previewState.currentTime = Number(value);
        },
    });
    Object.defineProperty(previewVideo, "paused", {
        configurable: true,
        get: () => previewState.paused,
    });
    Object.defineProperty(previewVideo, "buffered", {
        configurable: true,
        get: () => createTimeRanges([[0, previewState.bufferedEnd]]),
    });
    Object.defineProperty(previewVideo, "seekable", {
        configurable: true,
        get: () => createTimeRanges([[0, previewState.seekableEnd]]),
    });
    previewVideo.getBoundingClientRect = () => ({
        width: 800,
        height: 450,
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
    });
    video.getBoundingClientRect = () => ({
        width: 320,
        height: 180,
        left: 0,
        top: 0,
        right: 320,
        bottom: 180,
    });

    try {
        await loadSkipControlPage(dom);

        const event = new dom.window.KeyboardEvent("keydown", {
            key: "ArrowRight",
            code: "ArrowRight",
            bubbles: true,
            cancelable: true,
        });
        document.body.dispatchEvent(event);

        assert.equal(event.defaultPrevented, true);
        assert.equal(state.currentTime, 37);
        assert.equal(previewState.currentTime, 10);
    } finally {
        await closeSkipControlPage(dom, chrome);
    }
});

function changePlayerDisplayOptions(chrome, updates) {
    Object.assign(chrome.testState.sync, updates);
    const changes = Object.fromEntries(Object.entries(updates).map(([key, value]) => [key, { newValue: value }]));
    for (const listener of chrome.testState.storageChangeListeners) listener(changes, "sync");
}

function registerPlayerDisplayCleanup(t, dom) {
    const observers = [];
    const NativeObserver = dom.window.MutationObserver;
    dom.window.MutationObserver = class extends NativeObserver {
        constructor(callback) {
            super(callback);
            observers.push(this);
        }
    };
    t.after(() => {
        dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pagehide", { persisted: false }));
        for (const observer of observers) observer.disconnectAll ? observer.disconnectAll() : observer.disconnect();
        dom.window.close();
    });
}

async function createVolumeTooltipPage(t, pathname = "/live/test-channel") {
    const chrome = createFakeChrome({ sync: { volumeTooltipEnabled: true, audioCompressorEnabled: true } });
    const dom = createPageDom(
        `<!doctype html><body><div class="pzp-pc">
        <video id="main-video"></video><div class="pzp-pc__volume-control" id="volume-area">
        <button type="button" class="pzp-pc__volume-button" id="speaker"><span id="speaker-icon"></span></button>
        <div class="pzp-pc__volume-slider" id="slider"><span id="thumb"></span></div></div>
        <button type="button" aria-label="음량" id="label-volume"></button>
        <div class="bcmv-cell"><video data-bcmv-video></video><input type="range" aria-label="볼륨" id="secondary-volume"></div>
        <button type="button" id="unrelated">재생</button></div></body>`,
        `https://chzzk.naver.com${pathname}`,
        chrome
    );
    registerPlayerDisplayCleanup(t, dom);
    const document = dom.window.document;
    for (const node of document.querySelectorAll("video,button,div,span,input")) {
        node.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 });
    }
    makeVisibleVideo(document.getElementById("main-video"));
    document.getElementById("main-video").getBoundingClientRect = () => ({
        left: 100,
        top: 80,
        right: 900,
        bottom: 530,
        width: 800,
        height: 450,
    });
    document.getElementById("volume-area").getBoundingClientRect = () => ({
        left: 120,
        top: 470,
        right: 400,
        bottom: 510,
        width: 280,
        height: 40,
    });
    document.getElementById("slider").getBoundingClientRect = () => ({
        left: 200,
        top: 483,
        right: 280,
        bottom: 493,
        width: 80,
        height: 10,
    });
    const nativeRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
        if (this.id !== "cheese-spanner-volume-tooltip") return nativeRect.call(this);
        const left = Number.parseFloat(this.style.left || "0") - 30;
        const top = Number.parseFloat(this.style.top || "0") - 30;
        return { left, top, right: left + 60, bottom: top + 30, width: 60, height: 30 };
    };
    const secondary = document.querySelector("[data-bcmv-video]");
    secondary.getBoundingClientRect = () => ({ left: 0, top: 0, right: 2000, bottom: 1000, width: 2000, height: 1000 });
    evalVolumeWheelScripts(dom);
    evalRepoScript(dom, "features", "volumeTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    // The compressor waits for a second asynchronous response after the options read.
    await waitForCondition(() =>
        document.querySelector("#cheese-spanner-audio-compressor .cheese-spanner-player-tooltip")
    );
    const hover = (id) =>
        document.getElementById(id).dispatchEvent(
            new dom.window.MouseEvent("mouseover", {
                bubbles: true,
                clientY: document.getElementById("slider").getBoundingClientRect().top + 5,
            })
        );
    return {
        dom,
        document,
        chrome,
        hover,
        video: document.getElementById("main-video"),
        tooltip: () => document.getElementById("cheese-spanner-volume-tooltip"),
    };
}

test("volume tooltip covers main volume controls while staying anchored to the slider", async (t) => {
    const { dom, document, hover, video, tooltip } = await createVolumeTooltipPage(t);
    video.volume = 0.35;
    hover("slider");
    const original = tooltip();
    assert.equal(original.textContent, "35%");
    assert.equal(original.style.left, "240px");
    assert.equal(original.style.top, "473px");
    document.getElementById("slider").dispatchEvent(
        new dom.window.MouseEvent("mouseout", {
            bubbles: true,
            relatedTarget: document.getElementById("thumb"),
            clientY: 488,
        })
    );
    assert.equal(tooltip(), original);
    for (const id of ["slider", "thumb"]) {
        hover(id);
        assert.equal(tooltip(), original);
        const wheel = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
        document.getElementById(id).dispatchEvent(wheel);
        assert.equal(wheel.defaultPrevented, true, id);
        await waitForAsyncCallbacks();
        assert.equal(tooltip().textContent, `${Math.round(video.volume * 100)}%`);
    }
    for (const [volume, muted, label] of [
        [0, false, "0%"],
        [1, false, "100%"],
        [0.8, true, "80%"],
    ]) {
        video.volume = volume;
        video.muted = muted;
        video.dispatchEvent(new dom.window.Event("volumechange"));
        assert.equal(tooltip().textContent, label);
    }
    document.getElementById("thumb").dispatchEvent(
        new dom.window.MouseEvent("mouseout", {
            bubbles: true,
            relatedTarget: document.getElementById("cheese-spanner-audio-compressor"),
            clientY: 488,
        })
    );
    assert.equal(tooltip(), null, "the compressor has its own output percentage");
    for (const id of ["volume-area", "speaker", "speaker-icon"]) {
        hover(id);
        assert.equal(tooltip(), original, id);
        assert.equal(tooltip().style.left, "240px", id);
        assert.equal(tooltip().style.top, "473px", id);
    }
    for (const id of [
        "label-volume",
        "unrelated",
        "secondary-volume",
        "cheese-spanner-audio-compressor",
        "cheese-spanner-audio-compressor-volume",
    ]) {
        hover(id);
        assert.equal(tooltip(), null, id);
    }
    // Tooltip hit testing must not change the existing wheel controls.
    for (const id of ["volume-area", "speaker", "label-volume"]) {
        const wheel = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
        document.getElementById(id).dispatchEvent(wheel);
        assert.equal(wheel.defaultPrevented, true, id);
        assert.equal(tooltip(), null);
    }
    const secondaryWheel = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
    document.getElementById("secondary-volume").dispatchEvent(secondaryWheel);
    assert.equal(secondaryWheel.defaultPrevented, false);
});

test("one speaker hover shows the percentage when the slider opens, but stale expansion must not reopen it", async (t) => {
    const { dom, document, hover, tooltip, video, chrome } = await createVolumeTooltipPage(t);
    const slider = document.getElementById("slider");
    const rect = slider.getBoundingClientRect;
    let width = 0;
    slider.getBoundingClientRect = () => ({ ...rect(), width, right: 200 + width });
    const watching = new Set();
    let deliver;
    let subscriptions = 0;
    dom.window.ResizeObserver = class {
        constructor(callback) {
            deliver = callback;
            subscriptions++;
        }
        observe(target) {
            watching.add(target);
        }
        disconnect() {
            watching.clear();
        }
    };
    video.volume = 0.98;
    hover("speaker");
    assert.equal(tooltip(), null);
    hover("speaker-icon");
    assert.equal(subscriptions, 1, "the same expanding slider needs only one size observation");
    assert.deepEqual([...watching], [slider]);
    deliver();
    assert.equal(tooltip(), null);
    width = 8;
    deliver();
    assert.equal(tooltip().textContent, "98%");
    assert.equal(tooltip().style.left, "240px");
    assert.equal(watching.size, 0);
    hover("unrelated");
    for (const leave of [
        () => hover("unrelated"),
        () => changePlayerDisplayOptions(chrome, { volumeTooltipEnabled: false }),
        () => video.remove(),
    ]) {
        changePlayerDisplayOptions(chrome, { volumeTooltipEnabled: true });
        width = 0;
        hover("speaker-icon");
        assert.equal(watching.size, 1);
        leave();
        await waitForAsyncCallbacks();
        width = 72;
        deliver();
        assert.equal(tooltip(), null);
        assert.equal(watching.size, 0);
    }
});

test("stationary volume percentage leaves with its native controls and ignores unrelated player classes", async (t) => {
    const { document, hover, tooltip } = await createVolumeTooltipPage(t, "/video/123");
    const player = document.querySelector(".pzp-pc");
    player.classList.add("pzp-pc--controls");
    hover("speaker");
    assert.ok(tooltip());
    player.classList.add("pzp-pc--muted");
    await waitForAsyncCallbacks();
    assert.ok(tooltip());
    player.classList.remove("pzp-pc--controls");
    await waitForAsyncCallbacks();
    assert.equal(tooltip(), null);
    player.classList.add("pzp-pc--controls");
    hover("speaker");
    assert.ok(tooltip());
    const next = player.cloneNode(false);
    player.after(next);
    next.append(document.getElementById("main-video"), document.getElementById("volume-area"));
    await waitForAsyncCallbacks();
    next.classList.remove("pzp-pc--controls");
    await waitForAsyncCallbacks();
    assert.equal(tooltip(), null, "a reused volume control must not keep observing the abandoned player");
});

test("volume percentage stays fixed as the volume bar expands", async (t) => {
    const { dom, document, hover, video, tooltip } = await createVolumeTooltipPage(t);
    const slider = document.getElementById("slider");
    for (const width of [8, 40, 80]) {
        slider.getBoundingClientRect = () => ({
            left: 200,
            top: 483,
            right: 200 + width,
            bottom: 493,
            width,
            height: 10,
        });
        hover("slider");
        assert.equal(tooltip().style.left, "240px", `bar width ${width}`);
        video.dispatchEvent(new dom.window.Event("volumechange"));
        assert.equal(tooltip().style.left, "240px", "volume updates keep the same anchor");
    }
});

test("volume percentage survives unrelated list scrolling and still hides when the page scrolls", async (t) => {
    const { dom, document, hover, video, tooltip } = await createVolumeTooltipPage(t);
    const list = document.createElement("div");
    list.id = "chat-list";
    document.body.append(list);
    video.volume = 0.5;
    hover("slider");
    assert.equal(tooltip().textContent, "50%");
    // A chat list auto-scroll or a sidebar scroll does not move the volume control.
    list.dispatchEvent(new dom.window.Event("scroll"));
    assert.ok(tooltip(), "an unrelated scroll keeps the percentage");
    for (const volume of [0.55, 0.6]) {
        video.volume = volume;
        video.dispatchEvent(new dom.window.Event("volumechange"));
        assert.equal(tooltip()?.textContent, `${Math.round(volume * 100)}%`, "volume changes keep updating it");
    }
    // A scroll of the player's own ancestors or of the page can move the control.
    document.querySelector(".pzp-pc").dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(tooltip(), null);
    hover("slider");
    assert.equal(tooltip().textContent, "60%");
    document.dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(tooltip(), null);
    hover("slider");
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(tooltip(), null);
});

test("player tooltips share native typography and percentage follows the native tooltip height", async (t) => {
    const { dom, document, hover, video, tooltip } = await createVolumeTooltipPage(t);
    const speaker = document.getElementById("speaker");
    speaker.getBoundingClientRect = () => ({ left: 120, top: 470, right: 156, bottom: 506, width: 36, height: 36 });
    const native = document.createElement("span");
    native.className = "pzp-button__tooltip pzp-button__tooltip--top";
    native.style.cssText =
        "font:400 13px Arial;line-height:normal;padding:6px 12px;border-radius:14px;background:rgba(0,0,0,.6);color:white;position:absolute;top:-38px";
    speaker.append(native);
    for (const theme of ["theme_light", "theme_dark"]) {
        document.documentElement.className = theme;
        hover("slider");
        const style = dom.window.getComputedStyle(tooltip());
        assert.equal(style.fontSize, "13px");
        assert.equal(style.fontWeight, "400");
        assert.equal(style.padding, "6px 12px");
        assert.equal(style.borderRadius, "14px");
        assert.equal(tooltip().style.top, "462px");
        const compressor = document.querySelector("#cheese-spanner-audio-compressor .cheese-spanner-player-tooltip");
        assert.ok(compressor.classList.contains("pzp-button__tooltip--top"));
        assert.equal(dom.window.getComputedStyle(compressor).fontWeight, "400");
    }
    native.style.top = "-52px";
    video.dispatchEvent(new dom.window.Event("volumechange"));
    assert.equal(tooltip().style.top, "448px", "native player size changes update the percentage position");
});

test("volume tooltip leaves with the native volume region even while the bar is still expanded", async (t) => {
    const { dom, document, hover, tooltip } = await createVolumeTooltipPage(t);
    const root = document.querySelector(".pzp-pc");
    const slider = document.getElementById("slider");
    for (const y of [467, 482, 494, 509]) {
        hover("slider");
        assert.ok(tooltip());
        slider.dispatchEvent(
            new dom.window.MouseEvent("mouseout", {
                bubbles: true,
                relatedTarget: root,
                clientX: 240,
                clientY: y,
            })
        );
        assert.equal(tooltip(), null, `native region left at y=${y}`);
        root.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true, clientX: 240, clientY: y }));
        root.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true, clientX: 240, clientY: y }));
        assert.equal(tooltip(), null, "the collapsing bar must not reopen the tooltip");
    }
    for (const id of ["speaker", "thumb"]) {
        hover(id);
        assert.ok(tooltip(), id);
    }
    hover("cheese-spanner-audio-compressor");
    assert.equal(tooltip(), null, "the playback percentage is not shown over the compressor");
    slider.dispatchEvent(
        new dom.window.MouseEvent("mouseout", {
            bubbles: true,
            relatedTarget: document.getElementById("volume-area"),
        })
    );
    assert.equal(tooltip(), null, "hide already in the wrapper padding, before native collapse");
    hover("volume-area");
    assert.ok(tooltip(), "horizontal wrapper space remains enabled");
    for (const y of [475, 501, 474, 502]) {
        document
            .getElementById("volume-area")
            .dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true, clientX: 180, clientY: y }));
        assert.equal(Boolean(tooltip()), y >= 475 && y <= 501, `vertical boundary at ${y}`);
    }
    slider.dispatchEvent(new dom.window.MouseEvent("mouseout", { bubbles: true, relatedTarget: null }));
    assert.equal(tooltip(), null);
});

test("volume tooltip stays inside the main video when its slider moves near an edge or into fullscreen", async (t) => {
    const { dom, document, hover, video, tooltip } = await createVolumeTooltipPage(t);
    const slider = document.getElementById("slider");
    slider.getBoundingClientRect = () => ({ left: 100, top: 95, right: 130, bottom: 105, width: 30, height: 10 });
    hover("thumb");
    assert.equal(tooltip().style.left, "140px");
    assert.equal(tooltip().style.top, "110px");
    const original = tooltip();
    slider.getBoundingClientRect = () => ({ left: 870, top: 483, right: 900, bottom: 493, width: 30, height: 10 });
    video.dispatchEvent(new dom.window.Event("volumechange"));
    assert.equal(tooltip(), original);
    assert.equal(tooltip().style.left, "870px");
    assert.equal(tooltip().style.top, "473px");
    const root = document.querySelector(".pzp-pc");
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: root });
    document.dispatchEvent(new dom.window.Event("fullscreenchange"));
    assert.equal(tooltip(), null);
    hover("slider");
    assert.equal(tooltip().parentElement, root);
    assert.equal(tooltip().style.left, "870px");
    assert.equal(tooltip().style.top, "473px");
    slider.remove();
    await waitForAsyncCallbacks();
    assert.equal(tooltip(), null);
});

test("volume percentage follows native rendered scale and resets after fullscreen", async (t) => {
    const { dom, document, hover, video, tooltip } = await createVolumeTooltipPage(t);
    const native = document.createElement("span");
    native.className = "pzp-button__tooltip";
    native.style.cssText = "font-size:13px;top:-40px;padding:6px 12px";
    document.getElementById("speaker").append(native);
    Object.defineProperty(native, "offsetWidth", { value: 100 });
    let scale = 1;
    native.getBoundingClientRect = () => ({ width: 100 * scale, height: 30 * scale });
    hover("slider");
    assert.equal(tooltip().style.transform, "translate(-50%, -100%) scale(1)");
    scale = 1.5;
    video.dispatchEvent(new dom.window.Event("volumechange"));
    assert.equal(tooltip().style.transform, "translate(-50%, -100%) scale(1.5)");
    assert.equal(tooltip().style.left, "260px", "the logical anchor scales with the native control row");
    scale = 1.25;
    video.dispatchEvent(new dom.window.Event("volumechange"));
    assert.equal(tooltip().style.transform, "translate(-50%, -100%) scale(1.25)");
    scale = 1;
    video.dispatchEvent(new dom.window.Event("volumechange"));
    assert.equal(tooltip().style.transform, "translate(-50%, -100%) scale(1)");
    assert.equal(tooltip().style.left, "240px");
});

test("volume tooltip cleans up options, routes, fullscreen and replaced video on VOD", async (t) => {
    const { dom, document, chrome, hover, video, tooltip } = await createVolumeTooltipPage(t, "/video/123");
    hover("slider");
    changePlayerDisplayOptions(chrome, { volumeTooltipEnabled: false });
    await waitForAsyncCallbacks();
    assert.equal(tooltip(), null);
    hover("slider");
    assert.equal(tooltip(), null);
    changePlayerDisplayOptions(chrome, { volumeTooltipEnabled: true });
    await waitForAsyncCallbacks();
    hover("slider");
    assert.ok(tooltip());
    const replacement = document.createElement("video");
    makeVisibleVideo(replacement);
    replacement.volume = 0.67;
    video.replaceWith(replacement);
    await waitForAsyncCallbacks();
    assert.equal(tooltip(), null);
    hover("slider");
    assert.equal(tooltip().textContent, "67%");
    video.volume = 0.1;
    video.dispatchEvent(new dom.window.Event("volumechange"));
    assert.equal(tooltip().textContent, "67%");
    document.dispatchEvent(new dom.window.Event("fullscreenchange"));
    assert.equal(tooltip(), null);
    hover("slider");
    dom.window.history.pushState({}, "", "/lives");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForAsyncCallbacks();
    assert.equal(tooltip(), null);
    hover("slider");
    assert.equal(tooltip(), null);
});

test("skip amount wheel stays independent from volume when the pill copies volume styling", async (t) => {
    const { dom, document, hover, video, tooltip } = await createVolumeTooltipPage(t);
    const controls = document.createElement("div");
    controls.className = "pzp-pc__bottom-buttons--left";
    controls.getBoundingClientRect = () => ({ left: 120, top: 470, right: 420, bottom: 510, width: 300, height: 40 });
    document.querySelector(".pzp-pc").append(controls);
    controls.append(document.getElementById("volume-area"));
    evalRepoScript(dom, "features", "skipControl.js");
    await waitForAsyncCallbacks();
    const pill = document.getElementById("cheese-spanner-skip-pill");
    assert.ok(pill);
    assert.ok(pill.className.includes("volume"), "the native reference's volume class is inherited");
    pill.getBoundingClientRect = controls.getBoundingClientRect;
    const value = pill.querySelector(".bc-value");
    value.id = "skip-value-text";
    video.volume = 0.35;
    hover("skip-value-text");
    assert.equal(tooltip(), null, "skip amount must not show a volume tooltip");
    const before = Number(value.textContent);
    for (const [target, deltaY, expected] of [
        [value, -100, before + 1],
        [pill, 100, before],
    ]) {
        const event = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
        dispatchTrusted(target, event);
        await waitForAsyncCallbacks();
        assert.equal(event.defaultPrevented, true);
        assert.equal(Number(value.textContent), expected);
        assert.equal(video.volume, 0.35);
    }
    hover("speaker");
    document.getElementById("speaker").dispatchEvent(
        new dom.window.WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY: -100,
        })
    );
    await waitForAsyncCallbacks();
    assert.ok(Math.abs(video.volume - 0.4) < 1e-9);
    assert.equal(Number(value.textContent), before);
    assert.equal(tooltip().textContent, "40%");
    hover("slider");
    assert.equal(tooltip().textContent, "40%");
});

// Native structure measured on 2026-09-06; hashed suffixes are fixture data only.
const LIVE_DISPLAY_HTML = `<!doctype html><body><main id="layout-body">
    <div class="player_header"><div class="header_info"><div class="_box_1m3jr_140">
    <em id="top-live" class="_live_bhwhs_17 _large_bhwhs_31">LIVE</em></div></div></div>
    <button type="button" id="live-edge">실시간</button><em id="profile-live" class="_live_bhwhs_17">LIVE</em>
    <div class="_row_17x81_8 _status_17x81_19"><div class="_data_17x81_70" id="live-status">
    <strong class="_count_17x81_83">427명 시청 중</strong><span class="_count_17x81_83" id="streaming">06:25:14 스트리밍 중</span>
    </div></div><div id="chat"></div></main></body>`;

async function createLiveDisplayPage(
    t,
    {
        fetch,
        options = { hideLiveBadgeEnabled: true, liveStartTimeEnabled: true },
        now = () => Date.parse("2026-09-06T12:00:00+09:00"),
    } = {}
) {
    const chrome = createFakeChrome({ sync: options });
    const dom = createPageDom(LIVE_DISPLAY_HTML, "https://chzzk.naver.com/live/first-channel", chrome);
    registerPlayerDisplayCleanup(t, dom);
    dom.window.Date.now = now;
    const calls = [];
    dom.window.fetch = async (url, init) => {
        calls.push({ url, signal: init.signal });
        if (fetch) return fetch(url, init);
        return { ok: true, json: async () => ({ content: { status: "OPEN", openDate: "2026-09-06 06:23:31" } }) };
    };
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "livePlayerDisplay.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    return {
        dom,
        chrome,
        calls,
        document: dom.window.document,
        clock: () => dom.window.document.getElementById("cheese-spanner-live-start-time"),
    };
}

test("live display hides only header badge and remounts the KST start clock without refetch", async (t) => {
    const { dom, document, chrome, calls, clock } = await createLiveDisplayPage(t);
    assert.equal(clock().textContent, "06:23 시작");
    assert.equal(document.getElementById("streaming").nextElementSibling, clock());
    assert.equal(dom.window.getComputedStyle(document.getElementById("top-live")).display, "none");
    assert.notEqual(dom.window.getComputedStyle(document.getElementById("profile-live")).display, "none");
    assert.notEqual(dom.window.getComputedStyle(document.getElementById("live-edge")).display, "none");
    const status = document.getElementById("live-status");
    status.replaceWith(status.cloneNode(true));
    document.querySelectorAll("#cheese-spanner-live-start-time").forEach((node) => node.remove());
    await waitForAsyncCallbacks();
    assert.equal(clock().textContent, "06:23 시작");
    assert.equal(document.querySelectorAll("#cheese-spanner-live-start-time").length, 1);
    for (let index = 0; index < 5; index += 1) {
        document.getElementById("streaming").textContent = `${index}:00:00 스트리밍 중`;
        await waitForAsyncCallbacks();
    }
    assert.equal(calls.length, 1);
    changePlayerDisplayOptions(chrome, { hideLiveBadgeEnabled: false });
    await waitForAsyncCallbacks();
    assert.notEqual(dom.window.getComputedStyle(document.getElementById("top-live")).display, "none");
    assert.ok(clock());
    changePlayerDisplayOptions(chrome, { liveStartTimeEnabled: false });
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
    assert.equal(document.getElementById("cheese-spanner-live-player-display-style"), null);
    document.getElementById("streaming").textContent = "07:00:00 스트리밍 중";
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
    assert.equal(calls.length, 1);
});

test("live start clock includes the start date only when it differs from today in KST", async (t) => {
    const cases = [
        ["2026-09-06T00:15:00+09:00", "2026-09-05T15:05:00Z", "00:05 시작"],
        ["2026-09-06T00:15:00+09:00", "2026-09-05T14:59:00Z", "2026.09.05 23:59 시작"],
        ["2026-09-15T12:00:00+09:00", "2026-09-12 19:00:00", "2026.09.12 19:00 시작"],
        ["2026-01-01T00:01:00+09:00", "2025-12-31 23:30:00", "2025.12.31 23:30 시작"],
    ];
    for (const [now, openDate, expected] of cases) {
        await t.test(`${openDate} at ${now}`, async (subtest) => {
            const { document, calls, clock } = await createLiveDisplayPage(subtest, {
                now: () => Date.parse(now),
                fetch: async () => ({ ok: true, json: async () => ({ content: { status: "OPEN", openDate } }) }),
            });
            assert.equal(clock().textContent, expected);
            assert.equal(document.getElementById("streaming").nextElementSibling, clock());
            assert.equal(calls.length, 1);
        });
    }
});

test("live start clock updates at KST midnight without refetch and clears date timers on teardown", async (t) => {
    let now = Date.parse("2026-09-06T23:50:00+09:00");
    const { dom, document, chrome, calls, clock } = await createLiveDisplayPage(t, {
        options: {},
        now: () => now,
    });
    const timers = new Map();
    const nativeSetTimeout = dom.window.setTimeout.bind(dom.window);
    const nativeClearTimeout = dom.window.clearTimeout.bind(dom.window);
    let scheduled = 0;
    dom.window.setTimeout = (callback, delay, ...args) => {
        // Keep short infrastructure callbacks real; advance only the date-boundary timer.
        if (delay < 60_000) return nativeSetTimeout(callback, delay, ...args);
        const id = 100_000 + ++scheduled;
        timers.set(id, { callback: () => callback(...args), delay });
        return id;
    };
    dom.window.clearTimeout = (id) => {
        if (!timers.delete(id)) nativeClearTimeout(id);
    };
    changePlayerDisplayOptions(chrome, { liveStartTimeEnabled: true });
    await waitForAsyncCallbacks();
    assert.equal(clock().textContent, "06:23 시작");
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].delay, 10 * 60_000);
    for (let index = 0; index < 3; index += 1) {
        document.getElementById("streaming").textContent = `${index}:00:00 스트리밍 중`;
        await waitForAsyncCallbacks();
    }
    assert.equal(scheduled, 1, "native counter updates must not repeatedly schedule the date change");
    const [[timerId, timer]] = timers;
    timers.delete(timerId);
    now = Date.parse("2026-09-07T00:00:00+09:00");
    timer.callback();
    await waitForAsyncCallbacks();
    assert.equal(clock().textContent, "2026.09.06 06:23 시작");
    assert.equal(timers.size, 0);
    assert.equal(calls.length, 1);

    now = Date.parse("2026-09-06T23:50:00+09:00");
    document.getElementById("streaming").textContent = "17:26:30 스트리밍 중";
    await waitForAsyncCallbacks();
    assert.equal(clock().textContent, "06:23 시작");
    assert.equal(timers.size, 1);
    const row = document.getElementById("live-status").parentElement;
    row.remove();
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
    assert.equal(timers.size, 0);
    document.getElementById("layout-body").append(row);
    await waitForAsyncCallbacks();
    assert.equal(clock().textContent, "06:23 시작");
    assert.equal(timers.size, 1);
    assert.equal(calls.length, 1);

    changePlayerDisplayOptions(chrome, { liveStartTimeEnabled: false });
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
    assert.equal(timers.size, 0);
    changePlayerDisplayOptions(chrome, { liveStartTimeEnabled: true });
    await waitForAsyncCallbacks();
    assert.equal(timers.size, 1);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    assert.equal(clock(), null);
    assert.equal(timers.size, 0);
    dom.window.dispatchEvent(new dom.window.Event("pageshow"));
    await waitForAsyncCallbacks();
    assert.equal(timers.size, 1);
    dom.window.history.pushState({}, "", "/video/123");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
    assert.equal(timers.size, 0);
});

test("live start clock aborts old routes and ignores late responses and disabled requests", async (t) => {
    const pending = [];
    const { dom, document, chrome, calls, clock } = await createLiveDisplayPage(t, {
        fetch: () => new Promise((resolve) => pending.push(resolve)),
    });
    dom.window.history.pushState({}, "", "/live/second-channel");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForAsyncCallbacks();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].signal.aborted, true);
    const reply = (openDate) => ({ ok: true, json: async () => ({ content: { status: "OPEN", openDate } }) });
    pending[1](reply("2026-09-05T15:05:00Z"));
    await waitForAsyncCallbacks();
    assert.equal(clock().textContent, "00:05 시작");
    pending[0](reply("2026-09-06 12:00:00"));
    await waitForAsyncCallbacks();
    assert.equal(clock().textContent, "00:05 시작");
    dom.window.history.pushState({}, "", "/live/third-channel");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
    changePlayerDisplayOptions(chrome, { liveStartTimeEnabled: false });
    await waitForAsyncCallbacks();
    assert.equal(calls[2].signal.aborted, true);
    pending[2](reply("2026-09-06 17:00:00"));
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
    dom.window.history.pushState({}, "", "/video/123");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForAsyncCallbacks();
    assert.equal(document.documentElement.hasAttribute("data-bclpd-hide-live"), false);
    assert.equal(calls.length, 3);
});

test("live start clock omits failed, missing, invalid and closed responses without mutation retries", async (t) => {
    for (const content of [
        null,
        { status: "OPEN" },
        { status: "OPEN", openDate: "invalid" },
        { status: "CLOSE", openDate: "2026-09-06 06:23:31" },
    ]) {
        await t.test(JSON.stringify(content), async (subtest) => {
            const { document, calls, clock } = await createLiveDisplayPage(subtest, {
                fetch: async () => {
                    if (!content) throw new Error("network failure");
                    return { ok: true, json: async () => ({ content }) };
                },
            });
            document.getElementById("streaming").textContent = "07:00:00 스트리밍 중";
            await waitForAsyncCallbacks();
            assert.equal(clock(), null);
            assert.equal(calls.length, 1);
        });
    }
});

test("live display defaults make no requests and enabling the clock starts one lookup", async (t) => {
    const { chrome, calls, clock } = await createLiveDisplayPage(t, { options: {} });
    assert.equal(calls.length, 0);
    assert.equal(clock(), null);
    changePlayerDisplayOptions(chrome, { hideLiveBadgeEnabled: true });
    await waitForAsyncCallbacks();
    assert.equal(calls.length, 0);
    changePlayerDisplayOptions(chrome, { liveStartTimeEnabled: true });
    await waitForAsyncCallbacks();
    assert.equal(calls.length, 1);
    assert.equal(clock().textContent, "06:23 시작");
});

test("volume shared helper is registered before consumers in both worlds", () => {
    const manifest = JSON.parse(readRepoFile("manifest.json"));
    for (const entry of manifest.content_scripts) {
        const consumer = entry.world === "MAIN" ? "features/volumeWheelPage.js" : "features/volumeTooltip.js";
        const provider = entry.world === "MAIN" ? "shared/volumeControlsPage.js" : "shared/volumeControls.js";
        assert.ok(entry.js.indexOf(provider) >= 0);
        assert.ok(entry.js.indexOf(provider) < entry.js.indexOf(consumer));
    }
});

test("volume providers survive Chromium's extension-wide script path de-duplication", async (t) => {
    const main = createAudioCompressorFixture(),
        isolated = createAudioCompressorFixture();
    registerPlayerDisplayCleanup(t, main.dom);
    registerPlayerDisplayCleanup(t, isolated.dom);
    isolated.chrome.storage.sync.data.volumeTooltipEnabled = true;
    const worlds = { MAIN: main.dom, ISOLATED: isolated.dom };
    for (const dom of Object.values(worlds)) {
        evalRepoScript(dom, "shared", "settings.js");
        evalContentScripts(dom);
    }
    const seen = new Set();
    // Chromium records executed file paths per extension, before selecting the execution world.
    for (const entry of JSON.parse(readRepoFile("manifest.json")).content_scripts) {
        const dom = worlds[entry.world || "ISOLATED"];
        for (const file of entry.js) {
            if (seen.has(file)) continue;
            seen.add(file);
            if (file === "shared/volumeControls.js" || file === "shared/volumeControlsPage.js") {
                evalRepoScript(dom, ...file.split("/"));
            }
        }
    }
    for (const dom of Object.values(worlds))
        assert.equal(typeof dom.window.CheeseSpannerVolumeControls?.getVolumeControlCandidates, "function");
    evalRepoScript(main.dom, "features", "volumeWheelPage.js");
    assert.doesNotThrow(() => evalRepoScript(isolated.dom, "features", "volumeTooltip.js"));
    isolated.dom.window.document.dispatchEvent(new isolated.dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => isolated.document.getElementById("cheese-spanner-audio-compressor"));
    const slider = isolated.document.createElement("div");
    slider.className = "pzp-pc__volume-slider";
    slider.getBoundingClientRect = isolated.volumeControl.getBoundingClientRect;
    isolated.volumeControl.append(slider);
    const sliderRect = slider.getBoundingClientRect();
    slider.dispatchEvent(
        new isolated.dom.window.MouseEvent("mouseover", {
            bubbles: true,
            clientY: sliderRect.top + sliderRect.height / 2,
        })
    );
    assert.ok(isolated.document.getElementById("cheese-spanner-volume-tooltip"));
});

test("MAIN volume provider stays identical to the canonical shared implementation", () => {
    const body = (source) => source.slice(source.indexOf("(() => {"));
    assert.equal(
        body(readRepoFile("shared", "volumeControlsPage.js")),
        body(readRepoFile("shared", "volumeControls.js"))
    );
});

test("live start clock waits for delayed status without scanning on unrelated chat mutations", async (t) => {
    let resolveFetch;
    const { dom, document, calls, clock } = await createLiveDisplayPage(t, {
        fetch: () =>
            new Promise((resolve) => {
                resolveFetch = resolve;
            }),
    });
    const statusRow = document.getElementById("live-status").parentElement;
    statusRow.remove();
    resolveFetch({ ok: true, json: async () => ({ content: { status: "OPEN", openDate: "2026-09-06 06:23:31" } }) });
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
    let scans = 0;
    const originalQuery = document.querySelectorAll.bind(document);
    document.querySelectorAll = (selector) => {
        if (selector.includes("_status_")) scans += 1;
        return originalQuery(selector);
    };
    document.getElementById("chat").append(document.createElement("span"));
    await waitForAsyncCallbacks();
    assert.equal(scans, 0);
    document.getElementById("layout-body").append(statusRow);
    await waitForAsyncCallbacks();
    assert.equal(clock().textContent, "06:23 시작");
    const layout = document.getElementById("layout-body");
    const replacement = layout.cloneNode(true);
    replacement.querySelector("#cheese-spanner-live-start-time").remove();
    layout.replaceWith(replacement);
    await waitForCondition(() => clock()?.isConnected);
    assert.equal(calls.length, 1);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    assert.equal(clock(), null);
    dom.window.dispatchEvent(new dom.window.Event("pageshow"));
    await waitForAsyncCallbacks();
    assert.equal(calls.length, 2);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    assert.equal(calls[1].signal.aborted, true);
    resolveFetch({ ok: true, json: async () => ({ content: { status: "OPEN", openDate: "2026-09-06 06:23:31" } }) });
    await waitForAsyncCallbacks();
    assert.equal(clock(), null);
});

test("multiview separator arrow keys do not seek the main video", async (t) => {
    const chrome = createFakeChrome({ sync: { skipSeconds: 5 } });
    const { dom, document, video } = createLiveTimeShiftGuardDom(chrome);
    t.after(() => closeSkipControlPage(dom, chrome));
    await loadSkipControlPage(dom);
    const baseline = video.currentTime;
    document.body.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
            key: "ArrowLeft",
            code: "ArrowLeft",
            bubbles: true,
            cancelable: true,
        })
    );
    assert.equal(video.currentTime, baseline - 5, "the ordinary skip shortcut must be active");
    const separator = document.createElement("div");
    separator.setAttribute("role", "separator");
    separator.tabIndex = 0;
    document.body.append(separator);
    let resized = false;
    separator.addEventListener("keydown", (event) => {
        resized = true;
        event.preventDefault();
        event.stopPropagation();
    });
    const before = video.currentTime;
    separator.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
            key: "ArrowRight",
            code: "ArrowRight",
            bubbles: true,
            cancelable: true,
        })
    );
    assert.equal(resized, true);
    assert.equal(video.currentTime, before);
});

test("video search owns only native sibling numeric pagination and restores replaced controls", async (t) => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchRenderBatchSize: 10 } });
    const dom = createVideoSearchDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const pager = document.createElement("div");
    pager.innerHTML = "<div><ol><li><button>1</button></li><li><button>2</button></li></ol></div>";
    document.getElementById("grid").after(pager);
    const unrelated = document.createElement("nav");
    unrelated.innerHTML = "<ol><li><button>1</button></li><li><button>2</button></li></ol>";
    document.body.append(unrelated);
    dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({
            content: {
                last: true,
                data: Array.from({ length: 20 }, (_, i) => ({ videoNo: String(100 + i), videoTitle: `needle ${i}` })),
            },
        }),
    });
    await loadVideoSearchPage(dom);
    await waitForCondition(() => getVideoSearchInput(dom));
    assert.equal(pager.hasAttribute("data-bcvs-hide"), false);
    searchVideoSearchInput(dom, "needle");
    await waitForCondition(() => document.querySelectorAll('[data-bcvs-injected="1"]').length === 10);
    assert.equal(pager.getAttribute("data-bcvs-hide"), "1");
    assert.equal(unrelated.hasAttribute("data-bcvs-hide"), false);
    document.querySelector('[data-bcvs-load-more="1"] button').click();
    await waitForCondition(() => document.querySelectorAll('[data-bcvs-injected="1"]').length === 20);
    assert.equal(pager.getAttribute("data-bcvs-hide"), "1");
    const replacement = pager.cloneNode(true);
    replacement.removeAttribute("data-bcvs-hide");
    pager.replaceWith(replacement);
    await waitForCondition(() => replacement.getAttribute("data-bcvs-hide") === "1");
    assert.equal(pager.hasAttribute("data-bcvs-hide"), false, "detached old nodes are restored too");
    searchVideoSearchInput(dom, "no match");
    await waitForCondition(() => document.querySelectorAll('[data-bcvs-injected="1"]').length === 0);
    assert.equal(replacement.getAttribute("data-bcvs-hide"), "1");
    document.querySelector(".bcvs-clear").click();
    assert.equal(replacement.hasAttribute("data-bcvs-hide"), false);
    searchVideoSearchInput(dom, "needle");
    getVideoSearchInput(dom).dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(replacement.hasAttribute("data-bcvs-hide"), false);
    searchVideoSearchInput(dom, "needle");
    dom.window.history.pushState({}, "", "/0123456789abcdef0123456789abcdef/clips");
    document.body.append(document.createElement("div"));
    await waitForCondition(() => !getVideoSearchInput(dom));
    assert.equal(replacement.hasAttribute("data-bcvs-hide"), false);
    dom.window.history.replaceState({}, "", "/0123456789abcdef0123456789abcdef/videos");
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    await waitForCondition(() => getVideoSearchInput(dom));
    assert.equal(getVideoSearchInput(dom).value, "");
    assert.equal(replacement.hasAttribute("data-bcvs-hide"), false);
});

test("late video index responses cannot rehide pagination after search cancellation", async (t) => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false } });
    const dom = createVideoSearchDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const pager = document.createElement("div");
    pager.innerHTML = "<ol><li><button>1</button></li><li><button>2</button></li></ol>";
    document.getElementById("grid").after(pager);
    let resolve;
    dom.window.fetch = () =>
        new Promise((done) => {
            resolve = done;
        });
    await loadVideoSearchPage(dom);
    await waitForCondition(() => getVideoSearchInput(dom));
    searchVideoSearchInput(dom, "needle");
    await waitForCondition(() => resolve);
    assert.equal(
        pager.hasAttribute("data-bcvs-hide"),
        false,
        "native list remains usable before a result template exists"
    );
    document.querySelector(".bcvs-clear").click();
    resolve({
        ok: true,
        json: async () => ({ content: { last: true, data: [{ videoNo: "999", videoTitle: "needle late" }] } }),
    });
    await waitForAsyncCallbacks();
    assert.equal(pager.hasAttribute("data-bcvs-hide"), false);
    assert.equal(document.querySelector('[data-bcvs-injected="1"]'), null);
});
