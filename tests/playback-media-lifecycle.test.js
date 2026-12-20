const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM, VirtualConsole } = require("jsdom");
const { waitForCondition: waitForSharedCondition } = require("./helpers/wait-for-condition.js");
const { createAudioCompressorWorker } = require("./helpers/audio-compressor-worker.js");

const { dispatchTrusted } = require("./helpers/extension-page-fixture.js");

function clickCompressor(button) {
    dispatchTrusted(
        button,
        new button.ownerDocument.defaultView.MouseEvent("click", { bubbles: true, cancelable: true })
    );
}

const repoRoot = path.join(__dirname, "..");
const AUDIO_COMPRESSOR_ACTIVE_STORAGE_KEY = "betterchzzk:audio-compressor-active";
const AUDIO_COMPRESSOR_TABS_STORAGE_KEY = "betterchzzk:audio-compressor-tabs";
const AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY = "betterchzzk:audio-compressor-preference";

function readRepoFile(...parts) {
    return fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
}

function createStorageArea(initialData = {}) {
    const data = { ...initialData };

    return {
        data,
        get(keys, callback) {
            const result = {};
            if (Array.isArray(keys)) {
                for (const key of keys) {
                    if (Object.hasOwn(data, key)) result[key] = data[key];
                }
            } else if (typeof keys === "string") {
                if (Object.hasOwn(data, keys)) result[keys] = data[keys];
            } else if (keys && typeof keys === "object") {
                Object.assign(result, keys);
                for (const key of Object.keys(keys)) {
                    if (Object.hasOwn(data, key)) result[key] = data[key];
                }
            } else {
                Object.assign(result, data);
            }
            setTimeout(() => callback(result), 0);
        },
        set(values, callback) {
            Object.assign(data, values || {});
            setTimeout(() => callback?.(), 0);
        },
        remove(keys, callback) {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
            setTimeout(() => callback?.(), 0);
        },
    };
}

function createFakeChrome({ sync = {}, local = {} } = {}) {
    const syncArea = createStorageArea(sync);
    const localArea = createStorageArea(local);
    const storageChangeListeners = [];

    return {
        runtime: {},
        storage: {
            sync: syncArea,
            local: localArea,
            onChanged: {
                addListener(listener) {
                    storageChangeListeners.push(listener);
                },
                removeListener(listener) {
                    const index = storageChangeListeners.indexOf(listener);
                    if (index >= 0) storageChangeListeners.splice(index, 1);
                },
            },
        },
        testState: {
            storageChangeListeners,
            nextTabId: 0,
        },
    };
}

function createPageDom(html, url, chrome, tabId = ++chrome.testState.nextTabId) {
    const dom = new JSDOM(html, {
        url,
        runScripts: "outside-only",
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole(),
    });
    dom.testTabId = tabId;
    dom.window.chrome = {
        ...chrome,
        runtime: {
            ...chrome.runtime,
            sendMessage(message, callback) {
                chrome.testState.compressorWorker ||= createAudioCompressorWorker(chrome);
                chrome.testState.compressorWorker.sendMessage(
                    message,
                    { id: chrome.runtime.id, tab: { id: tabId }, frameId: 0, url: dom.window.location.href },
                    callback
                );
            },
        },
    };
    dom.window.fetch = async () => {
        throw new Error("Unexpected network request in playback lifecycle test");
    };
    return dom;
}

function evalRepoScript(dom, ...parts) {
    dom.window.eval(readRepoFile(...parts));
}

function evalContentScripts(dom) {
    for (const file of dataScripts) evalRepoScript(dom, ...file.split("/"));
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "shared", "vodTimeline.js");
}

function waitForAsyncCallbacks(delayMs = 30) {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function waitForCondition(predicate, { timeoutMs = 1500, intervalMs = 20 } = {}) {
    return waitForSharedCondition(predicate, {
        timeoutMs,
        intervalMs,
        message: "Timed out waiting for playback lifecycle condition",
    });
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

function dispatchStorageChange(chrome, changes, areaName) {
    for (const listener of [...chrome.testState.storageChangeListeners]) listener(changes, areaName);
}

function disableOptions(chrome, changes) {
    dispatchStorageChange(chrome, changes, "sync");
}

async function createCompressorPage(
    t,
    chrome,
    {
        channel = "test-channel",
        initialPath = `/live/${channel}`,
        tabId,
        responseState = null,
        storageUnavailable = false,
        waitForControl = true,
        nativeVolume = 1,
        nativeMuted = false,
    } = {}
) {
    const dom = createPageDom(
        '<body><div class="pzp-pc"><video id="video"></video><div class="pzp-pc__volume-control" id="volume"><button class="pzp-pc__volume-button" id="mute" type="button"></button></div></div></body>',
        `https://chzzk.naver.com${initialPath}`,
        chrome,
        tabId
    );
    const observers = [];
    const compressorObservers = new Set();
    const NativeObserver = dom.window.MutationObserver;
    dom.window.MutationObserver = class extends NativeObserver {
        constructor(callback) {
            super(callback);
            observers.push(this);
        }
        observe(target, options) {
            if (
                target === dom.window.document.body &&
                options.subtree &&
                options.attributeFilter?.includes("aria-hidden")
            )
                compressorObservers.add(this);
            return super.observe(target, options);
        }
        disconnect() {
            compressorObservers.delete(this);
            return super.disconnect();
        }
    };
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        dom.window.dispatchEvent(new dom.window.Event("pagehide"));
        // Closing JSDOM removes its document; stop observers before they can inspect that removal.
        for (const observer of observers) observer.disconnectAll ? observer.disconnectAll() : observer.disconnect();
        dom.window.close();
    };
    t.after(close);
    if (responseState !== null) {
        const sendMessage = dom.window.chrome.runtime.sendMessage;
        dom.window.chrome.runtime.sendMessage = (message, callback) =>
            sendMessage(message, (response) =>
                callback(message.kind === "get" ? { ok: true, state: responseState } : response)
            );
    }
    if (storageUnavailable)
        dom.window.chrome.runtime.sendMessage = (_message, callback) => setTimeout(() => callback({ ok: false }), 0);
    const { document } = dom.window;
    const video = document.getElementById("video");
    video.volume = nativeVolume;
    video.muted = nativeMuted;
    const contexts = [];
    class AudioNode {
        constructor(name) {
            this.name = name;
            this.outputs = new Set();
        }
        connect(node) {
            this.outputs.add(node.name);
        }
        disconnect() {
            this.outputs.clear();
        }
    }
    class AudioParam {
        setTargetAtTime(value) {
            this.value = value;
        }
    }
    dom.window.AudioContext = class extends dom.window.EventTarget {
        constructor() {
            super();
            this.currentTime = 0;
            this.state = "running";
            this.destination = new AudioNode("destination");
            contexts.push(this);
        }
        createMediaElementSource() {
            return (this.source = new AudioNode("source"));
        }
        createDynamicsCompressor() {
            const node = new AudioNode("compressor");
            for (const name of ["attack", "knee", "ratio", "release", "threshold"]) node[name] = new AudioParam();
            return (this.compressor = node);
        }
        createWaveShaper() {
            return (this.guard = new AudioNode("guard"));
        }
        createGain() {
            const node = new AudioNode("gain");
            node.gain = new AudioParam();
            return (this.gain = node);
        }
        close() {
            this.state = "closed";
            return Promise.resolve();
        }
    };
    makeVisibleVideo(video);
    document.getElementById("volume").getBoundingClientRect = () => ({
        width: 120,
        height: 40,
        left: 20,
        top: 320,
        right: 140,
        bottom: 360,
    });
    document.getElementById("mute").getBoundingClientRect = () => ({
        width: 40,
        height: 40,
        left: 20,
        top: 320,
        right: 60,
        bottom: 360,
    });
    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "shared", "volumeControlsPage.js");
    evalRepoScript(dom, "features", "volumeWheelPage.js");
    evalRepoScript(dom, "features", "volumeWheel.js");
    evalRepoScript(dom, "shared", "volumeControls.js");
    evalRepoScript(dom, "features", "volumeTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    if (waitForControl) await waitForCondition(() => document.getElementById("cheese-spanner-audio-compressor"));
    return {
        dom,
        document,
        video,
        contexts,
        compressorObservers,
        close,
        button: () => document.getElementById("cheese-spanner-audio-compressor"),
        tabId: dom.testTabId,
    };
}

test("live timeshift guard accepts native Arrow and L seeks when custom keyboard handling is disabled", async () => {
    const chrome = createFakeChrome({
        sync: {
            skipControlEnabled: true,
            skipKeyboardEnabled: false,
            skipLivePauseResumeEnabled: true,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div class="pzp pzp-pc">',
            '<video id="video"></video>',
            '<div class="pzp-pc__progress-slider" id="seekbar" role="slider"></div>',
            '<div class="pzp-pc__bottom-buttons--left" id="controls"></div>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const seekbar = document.getElementById("seekbar");
    const state = { currentTime: 32, paused: false, edge: 40 };
    let now = 1000;

    Object.defineProperty(dom.window.performance, "now", { configurable: true, value: () => now });
    Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => state.currentTime,
        set: (value) => {
            state.currentTime = Number(value);
        },
    });
    Object.defineProperty(video, "paused", { configurable: true, get: () => state.paused });
    Object.defineProperty(video, "buffered", {
        configurable: true,
        get: () => createTimeRanges([[0, state.edge]]),
    });
    Object.defineProperty(video, "seekable", {
        configurable: true,
        get: () => createTimeRanges([[0, state.edge]]),
    });
    makeVisibleVideo(video);
    seekbar.getBoundingClientRect = () => ({
        width: 560,
        height: 12,
        left: 40,
        top: 302,
        right: 600,
        bottom: 314,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "skipControl.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks(60);

    const armAt = (time) => {
        seekbar.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, cancelable: true }));
        state.currentTime = time;
        video.dispatchEvent(new dom.window.Event("seeking", { bubbles: true }));
        video.dispatchEvent(new dom.window.Event("seeked", { bubbles: true }));
        seekbar.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true, cancelable: true }));
        now += 2000;
    };
    const runNativeForwardSeek = (key, code) => {
        const event = new dom.window.KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
        document.body.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false);
        state.currentTime = 37;
        video.dispatchEvent(new dom.window.Event("seeking", { bubbles: true }));
        video.dispatchEvent(new dom.window.Event("seeked", { bubbles: true }));
        assert.equal(state.currentTime, 37);
    };

    armAt(32);
    runNativeForwardSeek("ArrowRight", "ArrowRight");
    armAt(32);
    runNativeForwardSeek("l", "KeyL");

    disableOptions(chrome, { skipControlEnabled: { oldValue: true, newValue: false } });
    await waitForAsyncCallbacks();
    dom.window.close();
});

test("VOD title history reloads storage changes and ignores the older pending snapshot", async () => {
    const historyKey = "betterChzzkLiveWatchHistory";
    const startMs = Date.parse("2026-06-28T00:00:00+09:00");
    const chrome = createFakeChrome({
        sync: {
            liveWatchHistoryEnabled: true,
            vodBroadcastClockEnabled: true,
        },
    });
    const pendingHistoryGets = [];
    chrome.storage.local.get = (keys, callback) => pendingHistoryGets.push({ callback, keys });

    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main><video id="video"></video><div class="pzp-vod-time" id="time">0:02 / 1:00</div></main>',
            '<h1 id="title">Current title</h1>',
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const time = document.getElementById("time");
    const title = document.getElementById("title");

    video.currentTime = 2;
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
    dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({
            content: {
                duration: 3600,
                liveOpenDate: "2026-06-28 00:00:00",
                publishDate: new Date(startMs + 3600 * 1000).toISOString(),
                videoNo: "12345",
                videoTitle: "Current title",
            },
        }),
    });

    const snapshot = (previousTitle) => ({
        entries: [
            {
                firstWatchedAt: startMs,
                id: "history-12345",
                lastWatchedAt: startMs + 1000,
                replayVideoNo: "12345",
                title: "Current title",
                titleHistory: [
                    {
                        firstSeenAt: startMs - 2000,
                        lastSeenAt: startMs - 1000,
                        title: previousTitle,
                    },
                ],
            },
        ],
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "vodBroadcastClock.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));

    await waitForCondition(() => pendingHistoryGets.length === 1);
    dispatchStorageChange(
        chrome,
        { [historyKey]: { oldValue: snapshot("Old previous title"), newValue: snapshot("New previous title") } },
        "local"
    );
    await waitForCondition(() => pendingHistoryGets.length === 2);

    pendingHistoryGets[1].callback({ [historyKey]: snapshot("New previous title") });
    await waitForCondition(() =>
        document.getElementById("cheese-spanner-vod-title-history-panel")?.textContent.includes("New previous title")
    );

    pendingHistoryGets[0].callback({ [historyKey]: snapshot("Old previous title") });
    await waitForAsyncCallbacks(250);

    const panelText = document.getElementById("cheese-spanner-vod-title-history-panel").textContent;
    assert.match(panelText, /New previous title/);
    assert.doesNotMatch(panelText, /Old previous title/);

    disableOptions(chrome, {
        liveWatchHistoryEnabled: { oldValue: true, newValue: false },
        vodBroadcastClockEnabled: { oldValue: true, newValue: false },
    });
    await waitForAsyncCallbacks();
    dom.window.close();
});

test("VOD broadcast clock keeps inferred metadata when an older segment fetch throws AbortError without cancellation", async () => {
    const startMs = Date.parse("2026-06-28T00:00:00+09:00");
    const splitMs = 17 * 60 * 60 * 1000;
    const durationSeconds = 60 * 60;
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
            '<main><video id="video"></video><div class="pzp-vod-time" id="time">0:02 / 1:00:00</div></main>',
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const time = document.getElementById("time");
    const requests = [];

    video.currentTime = 2;
    makeVisibleVideo(video);
    time.getBoundingClientRect = () => ({
        width: 140,
        height: 24,
        left: 16,
        top: 324,
        right: 156,
        bottom: 348,
    });
    dom.window.fetch = async (url, init = {}) => {
        requests.push({ signal: init.signal, url: String(url) });
        if (String(url).endsWith("/older-segment")) {
            assert.equal(init.signal?.aborted, false, "the older request should fail without cancellation");
            throw new dom.window.DOMException("The operation was aborted.", "AbortError");
        }

        return {
            ok: true,
            json: async () => ({
                content: {
                    duration: durationSeconds,
                    liveCloseDate: new Date(startMs + splitMs + durationSeconds * 1000).toISOString(),
                    liveOpenDate: "2026-06-28T00:00:00+09:00",
                    nextVideo: {
                        duration: splitMs / 1000,
                        videoNo: "older-segment",
                    },
                    videoNo: "12345",
                },
            }),
        };
    };

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "vodBroadcastClock.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));

    await waitForCondition(() => document.getElementById("cheese-spanner-vod-broadcast-clock"));

    const clock = document.getElementById("cheese-spanner-vod-broadcast-clock");
    assert.deepEqual(
        requests.map(({ url }) => url.split("/").pop()),
        ["12345", "older-segment"]
    );
    assert.equal(requests[1].signal.aborted, false);
    assert.equal(clock.querySelector(".bcbc-time").textContent, "17:00:02");
    assert.match(clock.title, /방송 기준 시작: 2026-06-28 17:00:00 KST/);
    assert.match(clock.title, /분할 VOD 보정: \+17:00:00/);
    assert.match(clock.title, /원본 방송 시작: 2026-06-28 00:00:00 KST/);

    dom.window.close();
});

test("VOD broadcast clock aborts pending metadata before switching to another VOD", async () => {
    const chrome = createFakeChrome({
        sync: {
            vodBroadcastClockEnabled: true,
        },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main><video id="video"></video><div class="pzp-vod-time">0:00 / 1:00</div></main>',
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/video/12345",
        chrome
    );
    let resolveResponse;
    let requestSignal = null;
    dom.window.fetch = (_url, init = {}) => {
        requestSignal = init.signal;
        return new Promise((resolve) => {
            resolveResponse = resolve;
        });
    };
    makeVisibleVideo(dom.window.document.getElementById("video"));

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "features", "vodBroadcastClock.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));

    await waitForCondition(() => requestSignal instanceof dom.window.AbortSignal);
    dom.window.history.pushState({}, "", "/video/67890");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForCondition(() => requestSignal.aborted);

    resolveResponse({
        ok: true,
        json: async () => ({
            content: {
                duration: 3600,
                liveOpenDate: "2026-06-28T00:00:00+09:00",
                videoNo: "12345",
            },
        }),
    });
    await waitForAsyncCallbacks(80);

    assert.equal(dom.window.document.getElementById("cheese-spanner-vod-broadcast-clock"), null);
    dom.window.close();
});

test("audio compressor preserves its graph across SPA mini-player reparenting, replacement and BFCache", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="volume">',
            '<button class="pzp-pc__volume-button" id="mute" type="button"></button>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    const { document } = dom.window;
    const video = document.getElementById("video");
    const volume = document.getElementById("volume");
    const mute = document.getElementById("mute");
    const contexts = [];
    const attachedVideos = new WeakSet();
    const sources = new WeakMap();
    t.after(() => dom.window.close());

    class FakeNode {
        connections = [];
        connect(node) {
            this.connections.push(node);
        }
        disconnect(target) {
            this.connections = target ? this.connections.filter((node) => node !== target) : [];
        }
    }
    class FakeParam {
        setTargetAtTime(value) {
            this.value = value;
        }
    }
    class FakeAudioContext extends dom.window.EventTarget {
        constructor() {
            super();
            this.closeCalls = 0;
            this.currentTime = 0;
            this.destination = new FakeNode();
            this.resumeCalls = 0;
            this.state = "running";
            contexts.push(this);
        }
        createMediaElementSource(element) {
            if (attachedVideos.has(element)) throw new Error("Media element already has an audio source");
            attachedVideos.add(element);
            const source = new FakeNode();
            sources.set(element, source);
            return source;
        }
        createDynamicsCompressor() {
            const node = new FakeNode();
            node.attack = new FakeParam();
            node.knee = new FakeParam();
            node.ratio = new FakeParam();
            node.release = new FakeParam();
            node.threshold = new FakeParam();
            return node;
        }
        createGain() {
            const node = new FakeNode();
            node.gain = new FakeParam();
            return node;
        }
        close() {
            this.closeCalls += 1;
            this.state = "closed";
            return Promise.resolve();
        }
        resume() {
            this.resumeCalls += 1;
            if (this.resumeOverride) return this.resumeOverride();
            this.state = "running";
            return Promise.resolve();
        }
    }

    dom.window.AudioContext = FakeAudioContext;
    makeVisibleVideo(video);
    volume.getBoundingClientRect = () => ({
        width: 96,
        height: 40,
        left: 20,
        top: 320,
        right: 116,
        bottom: 360,
    });
    mute.getBoundingClientRect = () => ({
        width: 40,
        height: 40,
        left: 20,
        top: 320,
        right: 60,
        bottom: 360,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "shared", "volumeControls.js");
    evalRepoScript(dom, "features", "volumeTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => document.getElementById("cheese-spanner-audio-compressor"));

    const output = dom.window.CheeseSpanner.mainAudioOutput;
    assert.equal(output.available(video), false);
    assert.equal(
        output.hold(video, () => {}),
        null
    );
    assert.equal(contexts.length, 0, "requesting focus cannot create the first context or source");
    clickCompressor(document.getElementById("cheese-spanner-audio-compressor"));
    assert.equal(contexts.length, 1);
    await waitForAsyncCallbacks();
    assert.equal(
        chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY].find((state) => state.tabId === dom.testTabId)
            .active,
        true
    );
    const context = contexts[0];
    const worker = chrome.testState.compressorWorker;
    const passiveWriteCount = worker.writes.length;
    const passiveMessageCount = worker.messages.filter(({ message }) => message.kind === "set").length;
    const explicitPreference = structuredClone(chrome.storage.local.data[AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY]);

    const ordinaryGain = sources.get(video).connections[0].connections[0];
    let lost = 0;
    const release = output.hold(video, () => lost++);
    const gate = ordinaryGain.connections[0];
    assert.equal(gate.gain.value, 0);
    assert.deepEqual(gate.connections, [context.destination]);
    assert.deepEqual(ordinaryGain.connections, [gate]);
    assert.equal(
        output.hold(video, () => {}),
        null,
        "a held output cannot be acquired twice"
    );
    release();
    release();
    assert.equal(lost, 0);
    assert.deepEqual(ordinaryGain.connections, [context.destination]);
    assert.deepEqual(gate.connections, []);
    assert.equal(typeof output.hold(video, () => lost++), "function");
    disableOptions(chrome, { audioCompressorEnabled: { oldValue: true, newValue: false } });
    await waitForAsyncCallbacks();
    assert.equal(lost, 1, "turning the feature off releases the caller exactly once");
    assert.equal(output.available(video), true, "a previously attached running bypass is still usable");
    const releaseBypass = output.hold(video, () => lost++);
    releaseBypass();
    assert.deepEqual(sources.get(video).connections[0].connections, [context.destination]);
    assert.equal(document.getElementById("cheese-spanner-audio-compressor"), null);
    assert.equal(
        chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY].find((state) => state.tabId === dom.testTabId)
            .active,
        true
    );
    disableOptions(chrome, { audioCompressorEnabled: { oldValue: false, newValue: true } });
    await waitForCondition(
        () => document.getElementById("cheese-spanner-audio-compressor")?.dataset.cheeseSpannerAudioCompressor === "1"
    );
    assert.equal(contexts.length, 1, "showing the control again must reuse the user's active preference");

    const pip = document.createElement("section");
    pip.className = "chzzk_player type_live";
    video.before(pip);
    pip.append(video);
    dom.window.history.pushState({}, "", "/lives");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    pip.classList.add("pip_mode");
    const preview = document.createElement("video");
    document.body.prepend(preview);
    // Let the 240 ms throttled media sync see both the PiP and the competing preview.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(document.getElementById("cheese-spanner-audio-compressor"), null);
    assert.ok(sources.get(video).connections[0]?.threshold, "the PiP audio still runs through the compressor");
    assert.equal(sources.has(preview), false);
    preview.remove();
    assert.equal(context.closeCalls, 0, "the mini-player reuses the media element and still needs its audio graph");
    assert.equal(
        chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY].find((state) => state.tabId === dom.testTabId)
            .active,
        true
    );

    // The native mini-player moves the same element after the playback route changes.
    // A temporary missing video must not permanently close its audio connection.
    video.remove();
    dom.window.history.pushState({}, "", "/live/test-channel");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForAsyncCallbacks();
    assert.equal(context.closeCalls, 0, "a temporary DOM gap does not dispose a reusable media source");
    document.body.prepend(video);
    await waitForCondition(
        () => document.getElementById("cheese-spanner-audio-compressor")?.dataset.cheeseSpannerReady === "1"
    );
    assert.equal(contexts.length, 1, "returning to the same media element must reuse its existing graph");
    const returnedButton = document.getElementById("cheese-spanner-audio-compressor");
    assert.ok(returnedButton, "the compressor control should return on the playback route");
    assert.equal(returnedButton.dataset.cheeseSpannerAudioCompressor, "1");
    assert.equal(returnedButton.dataset.cheeseSpannerReady, "1");
    assert.equal(contexts.length, 1, "restoring the compressor must reuse the preserved graph");
    assert.equal(context.closeCalls, 0);

    const replacement = document.createElement("video");
    makeVisibleVideo(replacement);
    video.replaceWith(replacement);
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForCondition(() => attachedVideos.has(replacement));
    assert.ok(attachedVideos.has(replacement), "the replacement gets its own media source");
    assert.equal(context.closeCalls, 0, "a replaced element can still return from the native mini-player");
    assert.equal(
        sources.get(video).connections[0].connections[0],
        context.destination,
        "inactive video retains an audible bypass"
    );
    replacement.replaceWith(video);
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForCondition(() => sources.get(video).connections[0]?.threshold);
    assert.equal(document.getElementById("cheese-spanner-audio-compressor").dataset.cheeseSpannerReady, "1");
    assert.equal(contexts.length, 1, "media sources share one document audio context across replacements");

    const persistedPageHide = new dom.window.Event("pagehide");
    Object.defineProperty(persistedPageHide, "persisted", { value: true });
    dom.window.dispatchEvent(persistedPageHide);
    assert.equal(context.closeCalls, 0);

    context.state = "suspended";
    const persistedPageShow = new dom.window.Event("pageshow");
    Object.defineProperty(persistedPageShow, "persisted", { value: true });
    dom.window.dispatchEvent(persistedPageShow);
    await waitForAsyncCallbacks();
    assert.equal(context.resumeCalls, 1);
    assert.equal(context.closeCalls, 0);

    await t.test("tab visibility and window focus recover audio without DOM changes", async () => {
        let hidden = true;
        Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
        context.state = "suspended";
        const before = context.resumeCalls;
        document.dispatchEvent(new dom.window.Event("visibilitychange"));
        assert.equal(context.resumeCalls, before, "hiding a tab alone does not request resume");
        hidden = false;
        document.dispatchEvent(new dom.window.Event("visibilitychange"));
        assert.equal(context.state, "running", "returning to the tab resumes the existing context");
        await waitForAsyncCallbacks();
        context.state = "suspended";
        dom.window.dispatchEvent(new dom.window.Event("focus"));
        assert.equal(context.state, "running");
        assert.equal(contexts.length, 1);
        await waitForAsyncCallbacks();
    });

    await t.test("later audio suspension is detected and pending resumes are shared", async () => {
        let resolve;
        context.resumeOverride = () =>
            new Promise((done) => {
                resolve = done;
            });
        context.state = "suspended";
        const before = context.resumeCalls;
        context.dispatchEvent(new dom.window.Event("statechange"));
        dom.window.dispatchEvent(new dom.window.Event("focus"));
        document.dispatchEvent(new dom.window.Event("visibilitychange"));
        assert.equal(context.resumeCalls, before + 1);
        context.state = "running";
        resolve();
        await waitForAsyncCallbacks();
        delete context.resumeOverride;
    });

    await t.test("a resume that stays suspended retains the user gesture recovery", async () => {
        context.resumeOverride = () => Promise.resolve();
        context.state = "suspended";
        context.dispatchEvent(new dom.window.Event("statechange"));
        await waitForAsyncCallbacks();
        delete context.resumeOverride;
        dom.window.dispatchEvent(new dom.window.Event("pointerdown"));
        assert.equal(context.state, "running", "a fulfilled Promise alone is not proof of resumed audio");
        await waitForAsyncCallbacks();
    });

    assert.equal(worker.writes.length, passiveWriteCount, "lifecycle and graph recovery never store a choice");
    assert.equal(worker.messages.filter(({ message }) => message.kind === "set").length, passiveMessageCount);
    assert.deepEqual(chrome.storage.local.data[AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY], explicitPreference);

    clickCompressor(returnedButton);
    await waitForAsyncCallbacks();
    assert.equal(returnedButton.dataset.cheeseSpannerAudioCompressor, "0");
    assert.equal(
        chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY].find((state) => state.tabId === dom.testTabId)
            .active,
        false
    );

    dom.window.history.pushState({}, "", "/lives");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForAsyncCallbacks();
    dom.window.history.pushState({}, "", "/live/test-channel");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForAsyncCallbacks();
    const disabledButton = document.getElementById("cheese-spanner-audio-compressor");
    assert.equal(disabledButton.dataset.cheeseSpannerAudioCompressor, "0");
    assert.equal(contexts.length, 1, "an off preference must not create another graph after navigation");

    await t.test("rejected resumes recover on user input even with compression off", async () => {
        context.resumeOverride = () => Promise.reject(new Error("activation required"));
        context.state = "suspended";
        context.dispatchEvent(new dom.window.Event("statechange"));
        await waitForAsyncCallbacks();
        delete context.resumeOverride;
        dom.window.dispatchEvent(new dom.window.Event("keydown"));
        assert.equal(context.state, "running");
        assert.equal(disabledButton.dataset.cheeseSpannerAudioCompressor, "0");
        await waitForAsyncCallbacks();
    });

    await t.test("one user gesture can unblock a pending autoplay resume without a request storm", async () => {
        let resolve;
        context.resumeOverride = () =>
            new Promise((done) => {
                resolve = done;
            });
        context.state = "suspended";
        context.dispatchEvent(new dom.window.Event("statechange"));
        const before = context.resumeCalls;
        const originalResolve = resolve;
        dom.window.dispatchEvent(new dom.window.Event("pointerdown"));
        dom.window.dispatchEvent(new dom.window.Event("click"));
        dom.window.dispatchEvent(new dom.window.Event("focus"));
        assert.equal(context.resumeCalls, before + 1);
        context.state = "running";
        originalResolve();
        resolve();
        await waitForAsyncCallbacks();
        delete context.resumeOverride;
    });

    let resolveAfterTeardown;
    context.resumeOverride = () =>
        new Promise((done) => {
            resolveAfterTeardown = done;
        });
    context.state = "suspended";
    context.dispatchEvent(new dom.window.Event("statechange"));

    const finalPageHide = new dom.window.Event("pagehide");
    Object.defineProperty(finalPageHide, "persisted", { value: false });
    dom.window.dispatchEvent(finalPageHide);
    assert.equal(context.closeCalls, 1);
    resolveAfterTeardown();
    await waitForAsyncCallbacks();
    const finalResumeCalls = context.resumeCalls;
    context.state = "suspended";
    context.dispatchEvent(new dom.window.Event("statechange"));
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    dom.window.dispatchEvent(new dom.window.Event("focus"));
    dom.window.dispatchEvent(new dom.window.Event("pointerdown"));
    assert.equal(context.resumeCalls, finalResumeCalls, "final teardown removes audio recovery listeners");
    dom.window.close();
});

test("audio compressor restores its active graph from tab storage after reload", async () => {
    const chrome = createFakeChrome({
        sync: { audioCompressorEnabled: true },
    });
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<video id="video"></video>',
            '<div class="pzp-pc__volume-control" id="volume">',
            '<button class="pzp-pc__volume-button" id="mute" type="button"></button>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/live/test-channel",
        chrome
    );
    chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY] = [{ tabId: dom.testTabId, active: true, volume: 1 }];
    const { document } = dom.window;
    const video = document.getElementById("video");
    const volume = document.getElementById("volume");
    const mute = document.getElementById("mute");
    const connections = [];

    class FakeNode {
        constructor(name) {
            this.name = name;
        }
        connect(node) {
            connections.push(`${this.name}->${node.name}`);
        }
        disconnect() {}
    }
    class FakeParam {
        setTargetAtTime(value) {
            this.value = value;
        }
    }
    class FakeAudioContext {
        constructor() {
            this.currentTime = 0;
            this.destination = new FakeNode("destination");
            this.state = "running";
        }
        createMediaElementSource() {
            return new FakeNode("source");
        }
        createDynamicsCompressor() {
            const node = new FakeNode("compressor");
            node.attack = new FakeParam();
            node.knee = new FakeParam();
            node.ratio = new FakeParam();
            node.release = new FakeParam();
            node.threshold = new FakeParam();
            return node;
        }
        createGain() {
            const node = new FakeNode("gain");
            node.gain = new FakeParam();
            return node;
        }
        close() {
            this.state = "closed";
            return Promise.resolve();
        }
    }

    dom.window.AudioContext = FakeAudioContext;
    makeVisibleVideo(video);
    volume.getBoundingClientRect = () => ({
        width: 96,
        height: 40,
        left: 20,
        top: 320,
        right: 116,
        bottom: 360,
    });
    mute.getBoundingClientRect = () => ({
        width: 40,
        height: 40,
        left: 20,
        top: 320,
        right: 60,
        bottom: 360,
    });

    evalRepoScript(dom, "shared", "settings.js");
    evalContentScripts(dom);
    evalRepoScript(dom, "shared", "volumeControls.js");
    evalRepoScript(dom, "features", "volumeTooltip.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(
        () => document.getElementById("cheese-spanner-audio-compressor")?.dataset.cheeseSpannerAudioCompressor === "1"
    );

    const button = document.getElementById("cheese-spanner-audio-compressor");
    assert.equal(button.getAttribute("aria-pressed"), "true");
    assert.equal(button.dataset.cheeseSpannerReady, "1");
    assert.deepEqual(connections, ["source->compressor", "compressor->gain", "gain->destination"]);
    dom.window.close();
});

test("the optional compressor installs one observer only while it needs the player", async (t) => {
    const chrome = createFakeChrome();
    const page = await createCompressorPage(t, chrome, { waitForControl: false });
    await waitForAsyncCallbacks();
    assert.equal(page.compressorObservers.size, 0);
    assert.equal(chrome.testState.compressorWorker, undefined);
    for (let index = 0; index < 2; index++) {
        dispatchStorageChange(chrome, { audioCompressorEnabled: { newValue: true } }, "sync");
        await waitForCondition(() => page.button());
        assert.equal(page.compressorObservers.size, 1);
        dispatchStorageChange(chrome, { audioCompressorEnabled: { newValue: false } }, "sync");
        assert.equal(page.button(), null);
        assert.equal(page.compressorObservers.size, 0);
        assert.equal(page.contexts.length, 0);
    }
});

test("losing the extension stops compressor UI updates and leaves one audible bypass until final unload", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    chrome.runtime.id = "test-extension";
    const page = await createCompressorPage(t, chrome, { responseState: { active: true, volume: 0.6 } });
    const { dom, document, contexts, video } = page;
    const ctx = contexts[0];
    assert.deepEqual([...ctx.source.outputs], ["compressor"]);
    const close = t.mock.fn();
    ctx.close = close;
    delete dom.window.chrome.runtime.id;
    document.body.append(document.createElement("section"));
    await waitForAsyncCallbacks();
    assert.equal(page.compressorObservers.size, 0);
    assert.equal(page.button(), null);
    assert.deepEqual([...ctx.source.outputs], ["gain"]);
    assert.deepEqual([...ctx.gain.outputs], ["destination"]);
    assert.equal(ctx.gain.gain.value, 1);
    assert.equal(dom.window.CheeseSpanner.mainAudioOutput.available(video), false);
    dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pagehide", { persisted: true }));
    dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pageshow", { persisted: true }));
    dispatchStorageChange(chrome, { audioCompressorEnabled: { newValue: true } }, "sync");
    await waitForAsyncCallbacks();
    assert.equal(page.button(), null);
    assert.equal(close.mock.callCount(), 0);
    assert.equal(contexts.length, 1);
    page.close();
    assert.equal(close.mock.callCount(), 1);
});

test("unchanged compressor controls do not rewrite their labels and state attributes", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const page = await createCompressorPage(t, chrome);
    await waitForAsyncCallbacks();
    const records = [];
    const observer = new page.dom.window.MutationObserver((changes) => records.push(...changes));
    observer.observe(page.button().parentElement, {
        subtree: true,
        attributes: true,
        attributeFilter: [
            "label",
            "aria-label",
            "tooltip",
            "class",
            "disabled",
            "aria-pressed",
            "aria-valuetext",
            "data-cheese-spanner-audio-compressor",
            "data-cheese-spanner-ready",
            "data-cheese-spanner-restore-trigger",
        ],
    });
    t.after(() => observer.disconnect());
    for (let index = 0; index < 3; index++) {
        dispatchStorageChange(chrome, { audioCompressorEnabled: { newValue: true } }, "sync");
        await waitForAsyncCallbacks();
    }
    assert.equal(records.length, 0, "equal settings must not rewrite the control's current state");
    clickCompressor(page.button());
    await waitForCondition(() => page.button().getAttribute("aria-pressed") === "true");
    assert.ok(
        records.some((record) => record.attributeName === "aria-pressed"),
        "real state changes still reach the UI"
    );
});

test("audio compressor state stays independent across tabs and ignores the old shared preference", async (t) => {
    const chrome = createFakeChrome({
        sync: { audioCompressorEnabled: true },
        local: { [AUDIO_COMPRESSOR_ACTIVE_STORAGE_KEY]: true },
    });
    const a = await createCompressorPage(t, chrome, { channel: "channel-a" });
    const b = await createCompressorPage(t, chrome, { channel: "channel-b" });
    assert.equal(a.button().getAttribute("aria-pressed"), "false");
    assert.equal(b.button().getAttribute("aria-pressed"), "false");
    a.video.volume = 0.2;
    b.video.volume = 0.8;
    clickCompressor(a.button());
    await waitForAsyncCallbacks();
    assert.equal(a.button().getAttribute("aria-pressed"), "true");
    assert.equal(b.button().getAttribute("aria-pressed"), "false");
    assert.equal(b.contexts.length, 0);
    dispatchStorageChange(chrome, { [AUDIO_COMPRESSOR_ACTIVE_STORAGE_KEY]: { newValue: false } }, "local");
    assert.equal(a.button().getAttribute("aria-pressed"), "true");
    dispatchStorageChange(chrome, { [AUDIO_COMPRESSOR_ACTIVE_STORAGE_KEY]: { newValue: true } }, "local");
    assert.equal(b.button().getAttribute("aria-pressed"), "false");
    const c = await createCompressorPage(t, chrome, { channel: "channel-c" });
    assert.equal(c.button().getAttribute("aria-pressed"), "true");
    const reloadedA = await createCompressorPage(t, chrome, { channel: "channel-a", tabId: a.tabId });
    assert.equal(reloadedA.button().getAttribute("aria-pressed"), "true");
    assert.equal(a.video.volume, 0.2);
    assert.equal(b.video.volume, 0.8);
    clickCompressor(a.button());
    await waitForAsyncCallbacks();
    assert.equal(
        chrome.storage.local.data[AUDIO_COMPRESSOR_ACTIVE_STORAGE_KEY],
        true,
        "tab choices never overwrite the old shared preference"
    );
});

test("browse-first compressor tabs inherit the choice at their first playback entry", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const worker = createAudioCompressorWorker(chrome);
    chrome.testState.compressorWorker = worker;
    const browse = await createCompressorPage(t, chrome, { initialPath: "/lives", waitForControl: false });
    await waitForAsyncCallbacks();
    await worker.idle();
    assert.equal(browse.button(), null);
    const playing = await createCompressorPage(t, chrome, { channel: "already-playing" });
    clickCompressor(playing.button());
    const slider = playing.document.getElementById("cheese-spanner-audio-compressor-volume");
    slider.value = "57";
    dispatchTrusted(slider, new playing.dom.window.Event("input", { bubbles: true }));
    await worker.idle();

    browse.dom.window.history.pushState({}, "", "/live/from-list");
    browse.dom.window.dispatchEvent(new browse.dom.window.Event("cheese-spanner:routechange"));
    await waitForCondition(() => browse.button());
    assert.equal(browse.button().getAttribute("aria-pressed"), "true");
    assert.equal(browse.document.getElementById("cheese-spanner-audio-compressor-volume").value, "57");
    assert.equal(browse.contexts[0].gain.gain.value, 0.57);

    clickCompressor(playing.button());
    await worker.idle();
    browse.dom.window.history.pushState({}, "", "/lives");
    browse.dom.window.dispatchEvent(new browse.dom.window.Event("cheese-spanner:routechange"));
    assert.equal(browse.button(), null);
    browse.dom.window.history.pushState({}, "", "/live/another-channel");
    browse.dom.window.dispatchEvent(new browse.dom.window.Event("cheese-spanner:routechange"));
    await waitForCondition(() => browse.button());
    assert.equal(
        browse.button().getAttribute("aria-pressed"),
        "true",
        "a tab that has entered playback retains its snapshot"
    );
    assert.equal(browse.document.getElementById("cheese-spanner-audio-compressor-volume").value, "57");
});

test("non-playback compressor pages do not register a snapshot before entering playback", async (t) => {
    for (const initialPath of ["/", "/lives", "/category/GAME/test/lives"]) {
        const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
        const worker = createAudioCompressorWorker(chrome);
        chrome.testState.compressorWorker = worker;
        const page = await createCompressorPage(t, chrome, { initialPath, waitForControl: false });
        await waitForAsyncCallbacks();
        await worker.idle();
        assert.equal(worker.messages.length, 0, initialPath);
        assert.equal(chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY], undefined, initialPath);
        assert.equal(page.button(), null);
        assert.equal(page.contexts.length, 0);
    }
});

test("first playback restoration is shared across route syncs and cannot revive a closed document", async (t) => {
    const chrome = createFakeChrome({
        sync: { audioCompressorEnabled: true },
        local: { [AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY]: { active: true, volume: 0.57 } },
    });
    const worker = createAudioCompressorWorker(chrome);
    chrome.testState.compressorWorker = worker;
    const page = await createCompressorPage(t, chrome, { initialPath: "/lives", waitForControl: false });
    await waitForAsyncCallbacks();
    const gate = worker.pauseNextGet();
    page.dom.window.history.pushState({}, "", "/live/first-entry");
    page.dom.window.dispatchEvent(new page.dom.window.Event("cheese-spanner:routechange"));
    await gate.started;
    for (let index = 0; index < 3; index++) {
        page.dom.window.dispatchEvent(new page.dom.window.Event("cheese-spanner:routechange"));
    }
    assert.equal(worker.messages.length, 1);
    assert.equal(page.button(), null);
    page.close();
    gate.release();
    await worker.idle();
    await waitForAsyncCallbacks();
    assert.equal(worker.messages.length, 1);
    assert.equal(page.contexts.length, 0, "a late restore cannot create an audio graph after pagehide");
});

test("new compressor pages inherit the last explicit choice while registered tabs retain their snapshots", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const a = await createCompressorPage(t, chrome, { channel: "channel-a", nativeVolume: 0.2, nativeMuted: true });
    const b = await createCompressorPage(t, chrome, { channel: "channel-b", nativeVolume: 0.8 });
    const worker = chrome.testState.compressorWorker;
    clickCompressor(a.button());
    const slider = a.document.getElementById("cheese-spanner-audio-compressor-volume");
    slider.value = "30";
    dispatchTrusted(slider, new a.dom.window.Event("input", { bubbles: true }));
    await worker.idle();

    const c = await createCompressorPage(t, chrome, { channel: "channel-c", nativeVolume: 0.4, nativeMuted: true });
    assert.equal(c.button().getAttribute("aria-pressed"), "true");
    assert.equal(c.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
    assert.equal(b.button().getAttribute("aria-pressed"), "false");
    assert.equal(b.document.getElementById("cheese-spanner-audio-compressor-volume").value, "100");
    assert.equal(c.contexts[0].gain.gain.value, 0.3);
    assert.deepEqual(chrome.storage.local.data[AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY], { active: true, volume: 0.3 });
    assert.deepEqual(
        chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY].find((state) => state.tabId === c.tabId),
        { tabId: c.tabId, active: true, volume: 0.3 }
    );

    clickCompressor(a.button());
    slider.value = "80";
    dispatchTrusted(slider, new a.dom.window.Event("input", { bubbles: true }));
    await worker.idle();
    c.close();
    const reloadedC = await createCompressorPage(t, chrome, { tabId: c.tabId });
    const d = await createCompressorPage(t, chrome, { channel: "channel-d" });
    assert.equal(reloadedC.button().getAttribute("aria-pressed"), "true");
    assert.equal(reloadedC.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
    assert.equal(d.button().getAttribute("aria-pressed"), "false");
    assert.equal(d.document.getElementById("cheese-spanner-audio-compressor-volume").value, "80");
    assert.equal(d.contexts.length, 0, "inherited OFF creates no audio graph");
    assert.deepEqual(chrome.storage.local.data[AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY], {
        active: false,
        volume: 0.8,
    });
    dispatchStorageChange(
        chrome,
        { [AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY]: { newValue: { active: false, volume: 0.8 } } },
        "local"
    );
    assert.equal(reloadedC.button().getAttribute("aria-pressed"), "true", "local changes do not synchronize open tabs");
    assert.equal(a.video.volume, 0.2);
    assert.equal(a.video.muted, true);
    assert.equal(b.video.volume, 0.8);
    assert.equal(b.video.muted, false);
    assert.equal(reloadedC.video.volume, 1);
    assert.equal(reloadedC.video.muted, false);
});

test("compressor page choices inherit OFF, zero and full output through tab close and worker/browser restart", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const writer = await createCompressorPage(t, chrome);
    const inherited = [];
    const slider = writer.document.getElementById("cheese-spanner-audio-compressor-volume");
    for (const [active, percent] of [
        [false, 0],
        [true, 0],
        [false, 100],
        [true, 100],
    ]) {
        if ((writer.button().getAttribute("aria-pressed") === "true") !== active) clickCompressor(writer.button());
        slider.value = String(percent);
        dispatchTrusted(slider, new writer.dom.window.Event("input", { bubbles: true }));
        await chrome.testState.compressorWorker.idle();
        const page = await createCompressorPage(t, chrome, { nativeVolume: 0.35, nativeMuted: true });
        inherited.push(page);
        assert.equal(page.button().getAttribute("aria-pressed"), String(active));
        assert.equal(page.document.getElementById("cheese-spanner-audio-compressor-volume").value, String(percent));
        assert.equal(page.contexts.length, Number(active));
        if (active) assert.equal(page.contexts[0].gain.gain.value, percent / 100);
        assert.equal(page.video.volume, 0.35);
        assert.equal(page.video.muted, true);
    }
    slider.value = "30";
    dispatchTrusted(slider, new writer.dom.window.Event("input", { bubbles: true }));
    await chrome.testState.compressorWorker.idle();
    writer.close();
    chrome.testState.compressorWorker.closeTab(writer.tabId);
    await chrome.testState.compressorWorker.idle();
    assert.equal(
        chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY].some((state) => state.tabId === writer.tabId),
        false
    );
    assert.deepEqual(chrome.storage.local.data[AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY], { active: true, volume: 0.3 });

    chrome.testState.compressorWorker = createAudioCompressorWorker(chrome);
    const afterWorkerRestart = await createCompressorPage(t, chrome);
    assert.equal(afterWorkerRestart.button().getAttribute("aria-pressed"), "true");
    assert.equal(afterWorkerRestart.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
    const existing = await createCompressorPage(t, chrome, { tabId: inherited[0].tabId });
    assert.equal(existing.button().getAttribute("aria-pressed"), "false");
    assert.equal(existing.document.getElementById("cheese-spanner-audio-compressor-volume").value, "0");

    for (const page of [...inherited, afterWorkerRestart, existing]) page.close();
    chrome.testState.compressorWorker = createAudioCompressorWorker(chrome);
    chrome.testState.compressorWorker.startup();
    await chrome.testState.compressorWorker.idle();
    assert.deepEqual(chrome.storage.local.data[AUDIO_COMPRESSOR_TABS_STORAGE_KEY], []);
    assert.equal(
        chrome.storage.local.data["betterchzzk:audio-compressor-cleanup-pending"],
        false,
        "the session-less fixture completes the local startup guard"
    );
    const afterBrowserRestart = await createCompressorPage(t, chrome, { tabId: inherited[0].tabId });
    assert.equal(afterBrowserRestart.button().getAttribute("aria-pressed"), "true");
    assert.equal(afterBrowserRestart.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
});

test("external compressors and page control remounts preserve the last explicit preference", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const page = await createCompressorPage(t, chrome, { nativeVolume: 0.45, nativeMuted: true });
    clickCompressor(page.button());
    const slider = page.document.getElementById("cheese-spanner-audio-compressor-volume");
    slider.value = "30";
    dispatchTrusted(slider, new page.dom.window.Event("input", { bubbles: true }));
    const worker = chrome.testState.compressorWorker;
    await worker.idle();
    const saved = structuredClone(chrome.storage.local.data);
    const messageCount = worker.messages.length;
    const writeCount = worker.writes.length;
    const external = page.document.createElement("button");
    external.className = "knife-comp";
    page.document.getElementById("volume").append(external);
    await waitForCondition(() => page.button() === null);
    assert.equal(page.contexts[0].gain.gain.value, 1);
    external.remove();
    await waitForCondition(() => page.button()?.getAttribute("aria-pressed") === "true");
    assert.equal(page.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
    assert.equal(page.contexts[0].gain.gain.value, 0.3);
    const control = page.document.getElementById("cheese-spanner-audio-compressor-control");
    control.remove();
    await waitForCondition(() => page.document.getElementById("cheese-spanner-audio-compressor-control"));
    disableOptions(chrome, { audioCompressorEnabled: { newValue: false } });
    disableOptions(chrome, { audioCompressorEnabled: { newValue: true } });
    assert.deepEqual(chrome.storage.local.data, saved);
    assert.equal(worker.messages.length, messageCount);
    assert.equal(worker.writes.length, writeCount);
    assert.equal(page.video.volume, 0.45);
    assert.equal(page.video.muted, true);
});

test("compressor controls await the initial worker response and inherit its tab snapshot", async (t) => {
    const chrome = createFakeChrome({
        sync: { audioCompressorEnabled: true },
        local: { [AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY]: { active: true, volume: 0.3 } },
    });
    const worker = createAudioCompressorWorker(chrome);
    chrome.testState.compressorWorker = worker;
    const gate = worker.pauseNextGet();
    const page = await createCompressorPage(t, chrome, { waitForControl: false, nativeVolume: 0.5, nativeMuted: true });
    await gate.started;
    disableOptions(chrome, { audioCompressorEnabled: { newValue: false } });
    disableOptions(chrome, { audioCompressorEnabled: { newValue: true } });
    page.dom.window.dispatchEvent(new page.dom.window.Event("cheese-spanner:routechange"));
    assert.equal(page.button(), null, "explicit compressor actions are unavailable until the initial state settles");
    assert.equal(page.contexts.length, 0);
    assert.equal(worker.messages.length, 1);
    assert.equal(worker.messages[0].message.kind, "get");
    gate.release();
    await waitForCondition(() => page.button()?.getAttribute("aria-pressed") === "true");
    assert.equal(page.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
    assert.equal(page.video.volume, 0.5);
    assert.equal(page.video.muted, true);
    clickCompressor(page.button());
    await worker.idle();
    assert.deepEqual(chrome.storage.local.data[AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY], {
        active: false,
        volume: 0.3,
    });
});

test("failed compressor reads and writes leave direct page actions available without claiming persistence", async (t) => {
    const preference = { active: false, volume: 0.8 };
    const chrome = createFakeChrome({
        sync: { audioCompressorEnabled: true },
        local: { [AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY]: preference },
    });
    const worker = createAudioCompressorWorker(chrome);
    chrome.testState.compressorWorker = worker;
    worker.failNextGet();
    const page = await createCompressorPage(t, chrome);
    assert.equal(page.button().getAttribute("aria-pressed"), "false");
    assert.equal(worker.writes.length, 0, "a failed read cannot register a fabricated default snapshot");
    worker.failNextSet();
    clickCompressor(page.button());
    await worker.idle();
    assert.equal(page.button().getAttribute("aria-pressed"), "true");
    assert.deepEqual(chrome.storage.local.data[AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY], preference);
    assert.equal(worker.writes.length, 0);
    const slider = page.document.getElementById("cheese-spanner-audio-compressor-volume");
    slider.value = "25";
    dispatchTrusted(slider, new page.dom.window.Event("input", { bubbles: true }));
    await worker.idle();
    disableOptions(chrome, { audioCompressorEnabled: { newValue: false } });
    disableOptions(chrome, { audioCompressorEnabled: { newValue: true } });
    assert.equal(page.button().getAttribute("aria-pressed"), "true");
    assert.equal(page.document.getElementById("cheese-spanner-audio-compressor-volume").value, "25");
    assert.equal(page.contexts[0].gain.gain.value, 0.25);
    assert.equal(
        worker.messages.filter(({ message }) => message.kind === "get").length,
        1,
        "passive restoration never issues a late query that can undo direct actions"
    );
    assert.deepEqual(chrome.storage.local.data[AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY], {
        active: true,
        volume: 0.25,
    });
});

test("compressor volume dimensions follow native fullscreen sizing and remounts", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const page = await createCompressorPage(t, chrome);
    const { document } = page;
    const style = document.createElement("style");
    style.textContent = `.pzp-ui-slider__handler-wrap{width:10px;height:10px}
        .pzp-ui-progress{height:2px}
        .pzp-pc--fullscreen .pzp-ui-slider__handler-wrap{width:15px;height:15px}
        .pzp-pc--fullscreen .pzp-ui-progress{height:3px}`;
    document.head.append(style);
    const native = document.createElement("div");
    native.innerHTML = '<div class="pzp-ui-slider__handler-wrap"></div><div class="pzp-ui-progress"></div>';
    document.getElementById("volume").append(native);
    const control = document.getElementById("cheese-spanner-audio-compressor-control");
    await waitForCondition(() => control.style.getPropertyValue("--bcac-thumb-size") === "10px");
    assert.equal(control.style.getPropertyValue("--bcac-track-height"), "2px");
    const root = document.querySelector(".pzp-pc");
    root.classList.add("pzp-pc--fullscreen");
    await waitForCondition(() => control.style.getPropertyValue("--bcac-thumb-size") === "15px");
    assert.equal(control.style.getPropertyValue("--bcac-track-height"), "3px");
    root.classList.remove("pzp-pc--fullscreen");
    await waitForCondition(() => control.style.getPropertyValue("--bcac-thumb-size") === "10px");
    const replacement = native.cloneNode(true);
    replacement.firstElementChild.style.width = "12px";
    native.replaceWith(replacement);
    await waitForCondition(() => control.style.getPropertyValue("--bcac-thumb-size") === "12px");
    replacement.remove();
    await waitForCondition(() => control.style.getPropertyValue("--bcac-thumb-size") === "");
});

function wheelOverVolume(page, deltaY = -100, options = {}) {
    const event = new page.dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY, ...options });
    return dispatchTrusted(page.document.getElementById("mute"), event);
}

test("native wheel crosses 100% only by opt-in, limits peaks and returns to the native range in the same steps", async (t) => {
    const chrome = createFakeChrome({ sync: { volumeWheelStep: 25 } });
    const page = await createCompressorPage(t, chrome, { waitForControl: false, nativeVolume: 0.75 });
    await waitForAsyncCallbacks();
    const { video, contexts, document, dom } = page;
    wheelOverVolume(page);
    wheelOverVolume(page);
    assert.equal(video.volume, 1);
    assert.equal(contexts.length, 0);
    dispatchStorageChange(chrome, { volumeWheelBoostEnabled: { newValue: true } }, "sync");
    video.volume = 0.7;
    wheelOverVolume(page);
    assert.equal(video.volume, 0.95);
    assert.equal(contexts.length, 0);
    assert.equal(wheelOverVolume(page, -100, { ctrlKey: true }).defaultPrevented, false);
    document.querySelector(".pzp-pc").classList.add("pzp-pc--adbreak");
    assert.equal(wheelOverVolume(page).defaultPrevented, false);
    document.querySelector(".pzp-pc").classList.remove("pzp-pc--adbreak");
    document.getElementById("mute").dispatchEvent(new dom.window.WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    assert.equal(contexts.length, 0, "synthetic wheel events cannot start amplification");
    video.volume = 0.95;
    assert.equal(wheelOverVolume(page).defaultPrevented, true);
    assert.equal(video.volume, 1);
    const level = () => dom.window.CheeseSpanner.mainAudioOutput.wheelVolume(video);
    assert.equal(level(), 1.2);
    const ctx = contexts[0];
    const source = ctx.source;
    assert.equal(ctx.compressor.ratio.value, 20);
    assert.equal(ctx.compressor.attack.value, 0);
    const inputScale = 10 ** ((-2 * (1 - 1 / 20) * 0.6) / 20);
    assert.equal(ctx.gain.gain.value, 1.2 * inputScale);
    assert.deepEqual([...ctx.compressor.outputs], ["guard"]);
    assert.ok(Math.max(...ctx.guard.curve.map(Math.abs)) < 1);
    assert.equal(ctx.guard.curve[(ctx.guard.curve.length - 1) * 0.75], 0.5);
    assert.equal(page.button(), null);
    assert.equal(chrome.testState.compressorWorker, undefined);
    wheelOverVolume(page, 100);
    assert.equal(video.volume, 0.95);
    assert.equal(level(), 0.95);
    for (let i = 0; i < 8; ++i) wheelOverVolume(page);
    await waitForAsyncCallbacks();
    assert.equal(level(), 2);
    assert.equal(ctx.gain.gain.value, 2 * inputScale);
    assert.equal(video.volume, 1);
    for (let i = 0; i < 4; ++i) wheelOverVolume(page, 100);
    assert.equal(level(), 1);
    assert.equal(ctx.source, source);
    assert.deepEqual([...source.outputs], ["gain"]);
    assert.equal(ctx.gain.gain.value, 1);
    assert.deepEqual([...ctx.gain.outputs], ["destination"]);
    assert.equal(ctx.guard.outputs.size, 0);
    assert.equal(contexts.length, 1);
    wheelOverVolume(page, 100);
    assert.equal(video.volume, 0.75);
});

test("wheel boost clears on native edits, option changes, live source replacement and playback navigation", async (t) => {
    const chrome = createFakeChrome({ sync: { volumeWheelBoostEnabled: true } });
    const page = await createCompressorPage(t, chrome, { waitForControl: false, initialPath: "/live/channel" });
    await waitForAsyncCallbacks();
    const { dom, video, contexts } = page;
    const level = () => dom.window.CheeseSpanner.mainAudioOutput.wheelVolume(video);
    for (const key of ["volumeWheelEnabled", "volumeWheelBoostEnabled"]) {
        wheelOverVolume(page);
        assert.equal(level(), 1.05);
        dispatchStorageChange(chrome, { [key]: { newValue: false } }, "sync");
        assert.equal(level(), 1);
        assert.equal(contexts[0].gain.gain.value, 1);
        dispatchStorageChange(chrome, { [key]: { newValue: true } }, "sync");
        assert.equal(level(), 1);
    }
    wheelOverVolume(page);
    video.volume = 0.4;
    video.dispatchEvent(new dom.window.Event("volumechange"));
    await waitForAsyncCallbacks();
    assert.equal(level(), 0.4);
    assert.equal(video.volume, 0.4);
    video.volume = 1;
    wheelOverVolume(page);
    video.dispatchEvent(new dom.window.Event("emptied"));
    assert.equal(level(), 1);
    wheelOverVolume(page);
    dom.window.history.pushState({}, "", "/video/2");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    assert.equal(level(), 1);
    assert.equal(contexts[0].gain.gain.value, 1);
    assert.equal(chrome.testState.compressorWorker, undefined);
});

test("an entry source reload on the same VOD preserves wheel steps, but a different VOD or ad clears them", async (t) => {
    const chrome = createFakeChrome({ sync: { volumeWheelBoostEnabled: true, volumeWheelStep: 25 } });
    const page = await createCompressorPage(t, chrome, {
        waitForControl: false,
        initialPath: "/video/1",
        nativeVolume: 0.3,
    });
    await waitForAsyncCallbacks();
    const { dom, video, contexts } = page;
    const level = () => dom.window.CheeseSpanner.mainAudioOutput.wheelVolume(video);
    for (let i = 0; i < 4; i++) wheelOverVolume(page);
    assert.equal(level(), 1.3);
    const source = contexts[0].source;
    for (const name of ["emptied", "loadstart", "waiting", "playing"]) video.dispatchEvent(new dom.window.Event(name));
    assert.equal(level(), 1.3);
    for (let i = 0; i < 3; i++) wheelOverVolume(page);
    assert.equal(level(), 2);
    assert.equal(contexts[0].source, source);
    dom.window.history.pushState({}, "", "/video/2");
    video.dispatchEvent(new dom.window.Event("emptied"));
    assert.equal(level(), 1);
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    wheelOverVolume(page);
    assert.equal(level(), 1.25);
    video.closest(".pzp-pc").classList.add("pzp-pc--adbreak");
    video.dispatchEvent(new dom.window.Event("loadstart"));
    assert.equal(level(), 1);
});

test("the native tooltip follows boost without a volumechange and resets when the player is replaced", async (t) => {
    const chrome = createFakeChrome({ sync: { volumeWheelBoostEnabled: true, volumeWheelStep: 50 } });
    const page = await createCompressorPage(t, chrome, { waitForControl: false });
    await waitForAsyncCallbacks();
    const { dom, document, contexts, video } = page;
    const slider = document.createElement("div");
    slider.className = "pzp-pc__volume-slider";
    slider.getBoundingClientRect = document.getElementById("volume").getBoundingClientRect;
    document.getElementById("volume").append(slider);
    slider.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true, clientY: 340 }));
    const text = () => document.getElementById("cheese-spanner-volume-tooltip")?.textContent;
    assert.equal(text(), "100%");
    wheelOverVolume(page);
    assert.equal(text(), "150%");
    wheelOverVolume(page);
    assert.equal(text(), "200%");
    const originalSource = contexts[0].source;
    const originalGain = contexts[0].gain;
    video.muted = true;
    wheelOverVolume(page);
    assert.equal(video.muted, false);
    assert.equal(video.volume, 0.5);
    assert.equal(originalGain.gain.value, 1);
    wheelOverVolume(page);
    wheelOverVolume(page);
    assert.equal(text(), "150%");
    const replacement = document.createElement("video");
    makeVisibleVideo(replacement);
    video.replaceWith(replacement);
    await waitForCondition(() => originalGain.gain.value === 1 && !text());
    assert.equal(dom.window.CheeseSpanner.mainAudioOutput.wheelVolume(replacement), 1);
    wheelOverVolume(page);
    assert.notEqual(contexts[0].source, originalSource);
    assert.equal(dom.window.CheeseSpanner.mainAudioOutput.wheelVolume(replacement), 1.5);
    assert.equal(originalGain.gain.value, 1);
});

test("wheel boost leaves native playback alone when blocked, suspended or superseded by an ad", async (t) => {
    const chrome = createFakeChrome({ sync: { volumeWheelBoostEnabled: true } });
    const page = await createCompressorPage(t, chrome, { waitForControl: false });
    await waitForAsyncCallbacks();
    const { dom, document, video, contexts } = page;
    const level = () => dom.window.CheeseSpanner.mainAudioOutput.wheelVolume(video);
    const external = document.createElement("div");
    external.className = "knife-comp";
    document.body.append(external);
    wheelOverVolume(page);
    external.remove();
    Object.defineProperty(video, "currentSrc", { configurable: true, value: "https://example.org/movie.mp4" });
    wheelOverVolume(page);
    delete video.currentSrc;
    assert.equal(contexts.length, 0);
    dom.window.AudioContext = class extends dom.window.AudioContext {
        state = "suspended";
        resume() {}
    };
    wheelOverVolume(page);
    const ctx = contexts[0];
    assert.equal(ctx.source, undefined);
    assert.equal(level(), 1);
    dispatchStorageChange(chrome, { volumeWheelBoostEnabled: { newValue: false } }, "sync");
    ctx.state = "running";
    ctx.dispatchEvent(new dom.window.Event("statechange"));
    assert.equal(ctx.source, undefined, "late audio readiness cannot revive the disabled setting");
    dispatchStorageChange(chrome, { volumeWheelBoostEnabled: { newValue: true } }, "sync");
    const original = ctx.createWaveShaper;
    ctx.createWaveShaper = () => {
        throw new Error("unavailable");
    };
    wheelOverVolume(page);
    assert.equal(ctx.source, undefined);
    assert.equal(level(), 1);
    ctx.createWaveShaper = original;
    ctx.state = "suspended";
    wheelOverVolume(page);
    wheelOverVolume(page);
    assert.equal(level(), 1);
    ctx.state = "running";
    ctx.dispatchEvent(new dom.window.Event("statechange"));
    assert.equal(level(), 1.05);
    const previous = ctx.gain.gain.value;
    ctx.state = "suspended";
    wheelOverVolume(page);
    ctx.state = "running";
    ctx.dispatchEvent(new dom.window.Event("statechange"));
    assert.ok(ctx.gain.gain.value > previous);
    assert.equal(level(), 1.1);
    document.querySelector(".pzp-pc").classList.add("pzp-pc--adbreak");
    await waitForCondition(() => level() === 1);
    assert.equal(wheelOverVolume(page).defaultPrevented, false);
    assert.equal(ctx.gain.gain.value, 1);
});

test("the compressor and wheel boost share one source without stacking gains or changing compressor preference", async (t) => {
    const chrome = createFakeChrome({ sync: { volumeWheelBoostEnabled: true, audioCompressorEnabled: true } });
    const page = await createCompressorPage(t, chrome, { responseState: { active: false, volume: 0.6 } });
    const { dom, video, contexts } = page;
    const level = () => dom.window.CheeseSpanner.mainAudioOutput.wheelVolume(video);
    dispatchStorageChange(chrome, { audioCompressorEnabled: { newValue: false } }, "sync");
    assert.equal(page.button(), null, "hiding the unused compressor must work while wheel boost stays enabled");
    assert.equal(contexts.length, 0);
    wheelOverVolume(page);
    assert.equal(level(), 1.05);
    const source = contexts[0].source;
    dispatchStorageChange(chrome, { audioCompressorEnabled: { newValue: true } }, "sync");
    assert.equal(level(), 1.05);
    clickCompressor(page.button());
    assert.equal(level(), 1);
    assert.equal(contexts[0].gain.gain.value, 0.6);
    wheelOverVolume(page);
    assert.equal(level(), 1);
    assert.equal(contexts[0].gain.gain.value, 0.6);
    clickCompressor(page.button());
    assert.equal(level(), 1);
    wheelOverVolume(page);
    assert.equal(level(), 1.05);
    assert.equal(contexts[0].source, source);
    assert.equal(contexts.length, 1);
    assert.equal(page.document.getElementById("cheese-spanner-audio-compressor-volume").value, "60");
});

test("audio compressor has a separate output slider and wheel without changing playback volume", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true, audioCompressorMakeupGain: 2 } });
    const page = await createCompressorPage(t, chrome);
    const { dom, document, video, contexts } = page;
    const control = document.getElementById("cheese-spanner-audio-compressor-control");
    const slider = document.getElementById("cheese-spanner-audio-compressor-volume");
    assert.ok(slider, "a dedicated compressor slider is present");
    assert.equal(control.previousElementSibling, document.getElementById("volume"));
    assert.equal(control.firstElementChild, page.button());
    assert.ok(page.button().nextElementSibling.contains(slider), "output slider is to the right of the compressor");
    assert.equal(slider.getAttribute("aria-label"), "컴프레서 볼륨");
    assert.equal(slider.value, "100");
    video.volume = 0.2;
    clickCompressor(page.button());
    slider.value = "40";
    dispatchTrusted(slider, new dom.window.Event("input", { bubbles: true }));
    assert.equal(video.volume, 0.2);
    assert.equal(contexts[0].gain.gain.value, 0.8);
    assert.equal(slider.getAttribute("aria-valuetext"), "40%");
    for (const target of [page.button(), slider]) {
        const wheel = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
        dispatchTrusted(target, wheel);
        assert.equal(wheel.defaultPrevented, true);
    }
    await waitForAsyncCallbacks();
    assert.equal(slider.value, "50");
    assert.equal(contexts[0].gain.gain.value, 1);
    assert.equal(video.volume, 0.2, "compressor wheel never reaches the MAIN-world playback wheel");
    document
        .getElementById("mute")
        .dispatchEvent(new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 }));
    await waitForAsyncCallbacks();
    assert.equal(video.volume, 0.25);
    assert.equal(slider.value, "50");
    assert.equal(contexts[0].gain.gain.value, 1);
    clickCompressor(page.button());
    assert.equal(contexts[0].gain.gain.value, 1, "bypass uses unscaled playback audio");
    slider.value = "0";
    dispatchTrusted(slider, new dom.window.Event("input", { bubbles: true }));
    assert.equal(contexts[0].gain.gain.value, 1, "editing an inactive compressor does not attenuate normal audio");
    assert.equal(video.volume, 0.25);
    clickCompressor(page.button());
    assert.equal(contexts[0].gain.gain.value, 0);
    assert.equal(video.muted, false, "compressor output zero does not change the native mute control");
});

test("audio compressor output survives tab reload, options and remounts without affecting another tab", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const a = await createCompressorPage(t, chrome, { channel: "channel-a" });
    const b = await createCompressorPage(t, chrome, { channel: "channel-b" });
    clickCompressor(a.button());
    const slider = a.document.getElementById("cheese-spanner-audio-compressor-volume");
    slider.value = "30";
    dispatchTrusted(slider, new a.dom.window.Event("input", { bubbles: true }));
    assert.equal(b.document.getElementById("cheese-spanner-audio-compressor-volume").value, "100");
    disableOptions(chrome, { audioCompressorEnabled: { newValue: false } });
    assert.equal(a.document.getElementById("cheese-spanner-audio-compressor-control"), null);
    assert.equal(a.contexts[0].gain.gain.value, 1);
    disableOptions(chrome, { audioCompressorEnabled: { newValue: true } });
    assert.equal(a.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
    assert.equal(a.contexts[0].gain.gain.value, 0.3);
    disableOptions(chrome, { audioCompressorMakeupGain: { newValue: 2 } });
    assert.equal(a.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
    assert.equal(a.contexts[0].gain.gain.value, 0.6);
    const oldControl = a.document.getElementById("cheese-spanner-audio-compressor-control");
    oldControl.remove();
    await waitForCondition(() => a.document.getElementById("cheese-spanner-audio-compressor-control"));
    assert.equal(a.document.getElementById("cheese-spanner-audio-compressor-control"), oldControl);
    assert.equal(a.document.querySelectorAll("#cheese-spanner-audio-compressor-volume").length, 1);
    const reloaded = await createCompressorPage(t, chrome, { tabId: a.tabId });
    assert.equal(reloaded.button().getAttribute("aria-pressed"), "true");
    assert.equal(reloaded.document.getElementById("cheese-spanner-audio-compressor-volume").value, "30");
    assert.equal(b.button().getAttribute("aria-pressed"), "false");
});

test("a new broadcast's compressor controls follow its main video while the former PiP is still connected", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    const page = await createCompressorPage(t, chrome, { responseState: { active: true, volume: 0.63 } });
    const { dom, document, contexts } = page;
    const oldGain = contexts[0].gain.gain;
    const pip = document.createElement("section");
    pip.className = "chzzk_player pip_mode";
    const oldPlayer = page.video.parentElement;
    oldPlayer.before(pip);
    pip.append(oldPlayer);
    dom.window.history.pushState({}, "", "/lives");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForCondition(() => !page.button());

    const nextPlayer = document.createElement("div");
    nextPlayer.className = "chzzk_player type_live pzp-pc";
    nextPlayer.innerHTML = `<video></video><div class="pzp-pc__volume-control">
        <button class="pzp-pc__volume-button" type="button"></button></div>`;
    const nextVideo = nextPlayer.querySelector("video");
    nextVideo.getBoundingClientRect = () => ({ width: 800, height: 360, left: 0, top: 0, right: 800, bottom: 360 });
    nextPlayer.querySelector(".pzp-pc__volume-control").getBoundingClientRect =
        document.getElementById("volume").getBoundingClientRect;
    document.body.prepend(nextPlayer);
    dom.window.history.pushState({}, "", "/live/other-channel");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));

    await waitForCondition(() => nextPlayer.contains(page.button()));
    const output = dom.window.CheeseSpanner.mainAudioOutput;
    assert.equal(output.available(nextVideo), true);
    assert.equal(output.available(page.video), false);
    const slider = document.getElementById("cheese-spanner-audio-compressor-volume");
    slider.value = "25";
    dispatchTrusted(slider, new dom.window.Event("input", { bubbles: true }));
    assert.equal(oldGain.value, 1, "the old video's output stays in bypass");
    assert.equal(contexts[0].gain.gain.value, 0.25);
});

test("an already mounted auxiliary inherits a late tab compressor response and edits stay with that player", async (t) => {
    const chrome = createFakeChrome({
        sync: { audioCompressorEnabled: true, vodMultiviewEnabled: true },
        local: { [AUDIO_COMPRESSOR_PREFERENCE_STORAGE_KEY]: { active: true, volume: 0.63 } },
    });
    const worker = createAudioCompressorWorker(chrome);
    chrome.testState.compressorWorker = worker;
    const gate = worker.pauseNextGet();
    const page = await createCompressorPage(t, chrome, { initialPath: "/video/1", waitForControl: false });
    await gate.started;
    const { dom, document, contexts } = page;
    const player = document.createElement("div");
    player.className = "pzp-pc";
    player.dataset.bcmvVideo = "1";
    player.dataset.bcvmVideoNo = "2";
    player.innerHTML = `
        <video></video>
        <div class="pzp-pc__bottom-buttons-left">
            <div class="pzp-pc__volume-control"><button class="pzp-pc__volume-button" type="button"></button></div>
        </div>
    `;
    document.body.append(player);
    const video = player.querySelector("video");
    makeVisibleVideo(video);
    const volume = player.querySelector(".pzp-pc__volume-control");
    volume.getBoundingClientRect = document.getElementById("volume").getBoundingClientRect;
    let auxiliary = { index: 0, player, video, media: { videoNo: "2" } };
    dom.window.CheeseSpanner.vodMultiview = { getAuxiliaries: () => (auxiliary ? [auxiliary] : []) };
    const notify = () => document.dispatchEvent(new dom.window.Event("cheese-spanner:vod-multiview:auxiliary"));
    const button = () => player.querySelector("#cheese-spanner-audio-compressor-aux-0");
    const slider = () => player.querySelector("#cheese-spanner-audio-compressor-aux-0-volume");
    notify();
    await waitForAsyncCallbacks();
    assert.equal(button(), null, "the auxiliary waits for the main tab's first stored choice");
    assert.equal(contexts.length, 0);
    gate.release();
    await waitForCondition(button);
    assert.equal(page.button().getAttribute("aria-pressed"), "true");
    assert.equal(button().getAttribute("aria-pressed"), "true");
    assert.equal(slider().value, "63");
    assert.equal(contexts[1].gain.gain.value, 0.63);

    dom.window.CheeseSpannerVodNative = {
        auxiliaryAt: (target) => (player.contains(target) ? { root: player, player: video, media: video } : null),
    };
    slider().closest(".pzp-pc__volume-control").getBoundingClientRect = volume.getBoundingClientRect;
    video.volume = 0.4;
    const wheel = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
    dispatchTrusted(slider(), wheel);
    assert.equal(wheel.defaultPrevented, true);
    assert.equal(slider().getAttribute("aria-valuetext"), "68%");
    assert.equal(contexts[1].gain.gain.value, 0.68);
    assert.equal(video.volume, 0.4, "the auxiliary's native audio is independent of compressor output");

    const output = dom.window.CheeseSpanner.mainAudioOutput;
    const source = contexts[1].source;
    let lost = 0;
    assert.equal(output.available(video), true, "the VOD auxiliary exposes its own attached output");
    assert.equal(typeof output.hold(video, () => lost++), "function");
    assert.equal(contexts[1].source, source);
    assert.equal(contexts.length, 2);

    slider().value = "20";
    dispatchTrusted(slider(), new dom.window.Event("input", { bubbles: true }));
    clickCompressor(button());
    assert.equal(button().getAttribute("aria-pressed"), "false");
    assert.equal(page.button().getAttribute("aria-pressed"), "true");
    assert.equal(contexts[0].gain.gain.value, 0.63);
    assert.equal(lost, 1, "changing this auxiliary's compressor releases the VOD hold");

    auxiliary = null;
    player.remove();
    notify();
    assert.equal(output.available(video), false);
    assert.equal(button(), null);
    assert.equal(contexts[1].source.outputs.size, 0);
    player.dataset.bcvmVideoNo = "3";
    document.body.append(player);
    auxiliary = { index: 0, player, video, media: { videoNo: "3" } };
    notify();
    await waitForCondition(button);
    assert.equal(button().getAttribute("aria-pressed"), "true");
    assert.equal(slider().value, "63");
    assert.equal(contexts.length, 2);
});

test("an auxiliary replay reconnects its existing bypass graph when reused with the compressor feature disabled", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true, vodMultiviewEnabled: true } });
    const page = await createCompressorPage(t, chrome, {
        initialPath: "/video/1",
        responseState: { active: true, volume: 0.63 },
    });
    const { dom, document, contexts } = page;
    const player = document.createElement("div");
    player.className = "pzp-pc";
    player.dataset.bcmvVideo = "1";
    player.dataset.bcvmVideoNo = "2";
    player.innerHTML = `
        <video></video>
        <div class="pzp-pc__bottom-buttons-left">
            <div class="pzp-pc__volume-control"><button class="pzp-pc__volume-button" type="button"></button></div>
        </div>
    `;
    document.body.append(player);
    const video = player.querySelector("video");
    makeVisibleVideo(video);
    video.volume = 0.37;
    video.muted = true;
    player.querySelector(".pzp-pc__volume-control").getBoundingClientRect =
        document.getElementById("volume").getBoundingClientRect;
    let auxiliary = { index: 0, player, video, media: { videoNo: "2" } };
    dom.window.CheeseSpanner.vodMultiview = { getAuxiliaries: () => (auxiliary ? [auxiliary] : []) };
    const notify = () => document.dispatchEvent(new dom.window.Event("cheese-spanner:vod-multiview:auxiliary"));
    const button = () => player.querySelector("#cheese-spanner-audio-compressor-aux-0");
    notify();
    await waitForCondition(button);
    const context = contexts[1];
    const source = context.source;
    assert.deepEqual([...source.outputs], ["compressor"]);
    disableOptions(chrome, { audioCompressorEnabled: { newValue: false } });
    assert.equal(button(), null);
    assert.deepEqual([...source.outputs], ["gain"]);
    assert.deepEqual([...context.gain.outputs], ["destination"]);

    for (const videoNo of ["3", "4"]) {
        auxiliary = null;
        player.remove();
        notify();
        assert.equal(source.outputs.size, 0);
        assert.equal(context.gain.outputs.size, 0);
        player.dataset.bcvmVideoNo = videoNo;
        document.body.append(player);
        auxiliary = { index: 0, player, video, media: { videoNo } };
        notify();
        assert.deepEqual([...source.outputs], ["gain"], "the reused element needs its existing output reconnected");
        assert.deepEqual([...context.gain.outputs], ["destination"]);
        assert.equal(context.compressor.outputs.size, 0);
        assert.equal(context.gain.gain.value, 1);
        assert.equal(context.source, source, "the same video must not create a second media source");
        assert.equal(contexts.length, 2);
        assert.equal(button(), null, "feature OFF does not restore compressor controls");
        assert.equal(video.volume, 0.37);
        assert.equal(video.muted, true);
    }

    disableOptions(chrome, { audioCompressorEnabled: { newValue: true } });
    assert.equal(button().getAttribute("aria-pressed"), "true");
    assert.deepEqual([...source.outputs], ["compressor"]);
    assert.equal(context.gain.gain.value, 0.63);
    assert.equal(contexts.length, 2);

    disableOptions(chrome, { audioCompressorEnabled: { newValue: false } });
    auxiliary = null;
    notify();
    const freshVideo = document.createElement("video");
    video.replaceWith(freshVideo);
    makeVisibleVideo(freshVideo);
    auxiliary = { index: 0, player, video: freshVideo, media: { videoNo: "5" } };
    notify();
    assert.equal(contexts.length, 2, "feature OFF must not create a graph for a fresh video");
    assert.equal(context.source, source);
    assert.equal(source.outputs.size, 0);
});

test("audio compressor validates tab state and works when extension storage is unavailable", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true } });
    for (const [responseState, expectedVolume] of [
        [{ active: "true" }, "100"],
        [{ active: false, volume: -4 }, "0"],
        [{ volume: 4 }, "100"],
        [{ volume: 0.333 }, "33"],
        [{ volume: "0.5" }, "100"],
    ]) {
        const page = await createCompressorPage(t, chrome, { responseState });
        assert.equal(page.button().getAttribute("aria-pressed"), "false");
        assert.equal(page.document.getElementById("cheese-spanner-audio-compressor-volume").value, expectedVolume);
    }
    const page = await createCompressorPage(t, chrome, { storageUnavailable: true });
    clickCompressor(page.button());
    const slider = page.document.getElementById("cheese-spanner-audio-compressor-volume");
    slider.value = "25";
    dispatchTrusted(slider, new page.dom.window.Event("input", { bubbles: true }));
    assert.equal(page.button().getAttribute("aria-pressed"), "true");
    assert.equal(page.contexts[0].gain.gain.value, 0.25);
});

test("audio compressor wheel follows the wheel option and clamps without toggling playback", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true, volumeWheelEnabled: false } });
    const page = await createCompressorPage(t, chrome);
    const slider = page.document.getElementById("cheese-spanner-audio-compressor-volume");
    const wheel = (deltaY) => {
        const event = new page.dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
        dispatchTrusted(slider, event);
        return event;
    };
    page.video.volume = 0.4;
    assert.equal(wheel(100).defaultPrevented, false);
    assert.equal(slider.value, "100");
    disableOptions(chrome, { volumeWheelEnabled: { newValue: true }, volumeWheelStep: { newValue: 50 } });
    wheel(-100);
    assert.equal(slider.value, "100");
    wheel(100);
    assert.equal(slider.value, "50");
    wheel(100);
    wheel(100);
    assert.equal(slider.value, "0");
    assert.equal(page.button().getAttribute("aria-pressed"), "false");
    assert.equal(page.contexts.length, 0);
    assert.equal(page.video.volume, 0.4);
});

test("audio compressor wheel leaves Ctrl+wheel and trackpad pinch to the browser zoom", async (t) => {
    const chrome = createFakeChrome({
        sync: { audioCompressorEnabled: true, volumeWheelEnabled: true, volumeWheelStep: 5 },
    });
    const page = await createCompressorPage(t, chrome);
    const slider = page.document.getElementById("cheese-spanner-audio-compressor-volume");
    await waitForAsyncCallbacks();
    await chrome.testState.compressorWorker?.idle();
    const saved = JSON.stringify(chrome.storage.local.data);
    const before = slider.value;
    // Chrome delivers trackpad pinch as wheel events with ctrlKey=true.
    for (const target of [slider, page.button()]) {
        for (const deltaY of [100, -100, 100]) {
            const event = new page.dom.window.WheelEvent("wheel", {
                bubbles: true,
                cancelable: true,
                deltaY,
                ctrlKey: true,
            });
            dispatchTrusted(target, event);
            assert.equal(event.defaultPrevented, false, "the browser keeps its zoom gesture");
        }
    }
    await waitForAsyncCallbacks();
    await chrome.testState.compressorWorker?.idle();
    assert.equal(slider.value, before, "pinching over the control does not change the compressor output");
    assert.equal(JSON.stringify(chrome.storage.local.data), saved, "no zoom gesture is saved as a choice");
    assert.equal(page.video.volume, 1);

    // A plain wheel over the same control still adjusts the output.
    const plain = new page.dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 });
    dispatchTrusted(slider, plain);
    assert.equal(plain.defaultPrevented, true);
    assert.equal(slider.value, String(Number(before) - 5));
});

test("script-dispatched compressor events leave the tab preference and audio graph untouched", async (t) => {
    const chrome = createFakeChrome({ sync: { audioCompressorEnabled: true, volumeWheelEnabled: true } });
    const page = await createCompressorPage(t, chrome);
    const { dom, document } = page;
    const slider = document.getElementById("cheese-spanner-audio-compressor-volume");
    await waitForAsyncCallbacks();
    await chrome.testState.compressorWorker?.idle();
    const before = JSON.stringify(chrome.storage.local.data);
    const messageCount = chrome.testState.compressorWorker?.messages.length;
    page.button().click();
    slider.value = "37";
    slider.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    slider.dispatchEvent(new dom.window.WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
    await waitForAsyncCallbacks();
    await chrome.testState.compressorWorker?.idle();
    assert.equal(chrome.testState.compressorWorker?.messages.length, messageCount);
    assert.equal(JSON.stringify(chrome.storage.local.data), before);
    assert.equal(page.button().getAttribute("aria-pressed"), "false");
    assert.equal(page.contexts.length, 0);
});
