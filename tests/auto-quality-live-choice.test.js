const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { countRetainedReferences } = require("./helpers/extension-page-fixture.js");
const source = fs.readFileSync(path.join(__dirname, "../features/autoQualityPage.js"), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, initialPlayback = {}) {
    const dom = new JSDOM("<!doctype html><body></body>", {
        url: "https://chzzk.naver.com/live/measured-a",
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    const w = dom.window;
    const timers = new Map();
    const timerStats = { scheduled: 0, cancelled: 0 };
    let timerId = 0;
    w.setTimeout = (callback) => {
        timerStats.scheduled++;
        timers.set(++timerId, callback);
        return timerId;
    };
    w.clearTimeout = (id) => {
        if (timers.delete(id)) timerStats.cancelled++;
    };
    const runNextTimer = async () => {
        const next = timers.entries().next().value;
        assert.ok(next, "expected scheduled work");
        timers.delete(next[0]);
        next[1]();
        await flush();
    };
    const state = (enabled, quality = "1080p") => {
        w.document.documentElement.setAttribute(
            "data-cheese-spanner-auto-quality-state",
            JSON.stringify({ enabled, quality })
        );
        w.dispatchEvent(new w.Event("cheese-spanner:auto-quality:state"));
    };
    const mount = ({ started = true, paused = false, readyState = 4 } = {}) => {
        const host = w.document.createElement("div");
        host.className = "chzzk_player type_live";
        const video = w.document.createElement("video");
        video.className = "webplayer-internal-video";
        const playback = { started, paused, readyState, playCalls: 0, src: "" };
        Object.defineProperties(video, {
            played: { get: () => ({ length: playback.started ? 1 : 0 }) },
            paused: { get: () => playback.paused },
            readyState: { get: () => playback.readyState },
            currentSrc: { get: () => playback.src },
        });
        video.play = () => {
            playback.playCalls++;
            playback.paused = false;
            return Promise.resolve();
        };
        host.append(video);
        w.document.body.append(host);
        video.getBoundingClientRect = host.getBoundingClientRect = () => ({
            width: 1280,
            height: 720,
            left: 0,
            top: 0,
            right: 1280,
            bottom: 720,
        });
        const tracks = [480, 720, 1080].map((height) => ({
            id: `muxed-${height}`,
            label: `${height}p`,
            height,
            width: height === 480 ? 852 : (height * 16) / 9,
            kind: "low-latency",
            dataset: { encodingTrackId: `${height}p` },
            selected: height === 480,
        }));
        const calls = [];
        const selections = [];
        let dispatchResult = (track) => track.height <= 480;
        let select = (id) => {
            for (const track of tracks) track.selected = track.id === id;
            return Promise.resolve();
        };
        const original = function (...args) {
            calls.push({ receiver: this, args });
            return dispatchResult(args[1]?.track);
        };
        const pane = Object.create({ $dispatch: original });
        pane.selectVideoTrack = (id) => {
            selections.push(id);
            return select(id);
        };
        const player = {
            shadowRoot: host,
            srcObject: {},
            getPreProcessorControl() {},
            querySelector() {
                return pane;
            },
            videoTracks: tracks,
        };
        host.__reactFiber$measured = { memoizedState: { memoizedState: player } };
        return {
            host,
            video,
            tracks,
            pane,
            player,
            original,
            calls,
            selections,
            playback,
            startPlayback() {
                playback.started = true;
                playback.paused = false;
                playback.readyState = 4;
                video.dispatchEvent(new w.Event("playing"));
            },
            setSelect(fn) {
                select = fn;
            },
            setDispatch(fn) {
                dispatchResult = fn;
            },
        };
    };
    const initial = mount(initialPlayback);
    state(true);
    const originalParse = w.JSON.parse;
    w.eval(source);
    const request = (quality = "1080p") => {
        w.document.documentElement.setAttribute(
            "data-cheese-spanner-auto-quality-request",
            JSON.stringify({ requestId: `${Date.now()}:${Math.random()}`, quality })
        );
        w.dispatchEvent(new w.Event("cheese-spanner:auto-quality:apply"));
        return JSON.parse(w.document.documentElement.getAttribute("data-cheese-spanner-auto-quality-result"));
    };
    let disableIsolated = null;
    const loadIsolated = async () => {
        await flush();
        let preferences = { autoQualityEnabled: true, autoQualityPreferred: "1080p", adblockPopupEnabled: false };
        const listeners = new Set();
        w.CheeseSpannerSettings = {
            DEFAULT_QUALITY: "1080p",
            normalizeOptions: () => ({ ...preferences }),
            getOptions: (callback) => callback({ ...preferences }),
            addOptionsChangeListener(callback) {
                listeners.add(callback);
                return () => listeners.delete(callback);
            },
        };
        for (const file of ["content.js", "features/autoQuality.js"])
            w.eval(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
        const setOptions = (changes) => {
            preferences = { ...preferences, ...changes };
            for (const callback of listeners) callback({ ...preferences });
        };
        disableIsolated = () => setOptions({ autoQualityEnabled: false });
        return setOptions;
    };
    t.after(() => {
        disableIsolated?.();
        state(false);
        timers.clear();
        dom.window.close();
    });
    return { w, state, request, mount, initial, timers, timerStats, runNextTimer, loadIsolated, originalParse };
}

test("both worlds coalesce saved option changes and stop polling while the native player owns the wait", async (t) => {
    const f = fixture(t, { started: false, paused: true, readyState: 0 });
    const setOptions = await f.loadIsolated();
    const queued = [...f.timers.keys()];
    assert.equal(queued.length, 2, "one scheduled application per world");
    for (let index = 0; index < 40; index++) setOptions({ autoQualityPreferred: "720p" });
    assert.deepEqual([...f.timers.keys()], queued, "both existing tasks retain their earlier scheduling time");
    await f.runNextTimer();
    await f.runNextTimer();
    assert.equal(f.timers.size, 0, "neither world polls for playing");
    const result = JSON.parse(f.w.document.documentElement.getAttribute("data-cheese-spanner-auto-quality-result"));
    assert.equal(result.waitForEvent, true);
    f.initial.startPlayback();
    await f.runNextTimer();
    await f.runNextTimer();
    assert.deepEqual(f.initial.selections, ["muxed-720"]);
    assert.equal(f.timers.size, 0);
    setOptions({ autoQualityEnabled: false });
    assert.equal(f.timers.size, 0);
    assert.equal(f.initial.pane.$dispatch, f.initial.original);
});

test("quality scheduling keeps the earliest queued application during a burst of option updates", async (t) => {
    const f = fixture(t);
    const firstTimer = f.timers.keys().next().value;
    const scheduledBefore = f.timerStats.scheduled;
    for (let index = 0; index < 40; index++) f.state(true, "720p");
    assert.equal(f.timers.keys().next().value, firstTimer, "new requests must not postpone existing immediate work");
    assert.equal(f.timerStats.scheduled, scheduledBefore, "one task handles the latest option value");
    await f.runNextTimer();
    assert.deepEqual(f.initial.selections, ["muxed-720"]);
});

test("native first playback waits on its event without a polling timer and then applies the latest quality", async (t) => {
    const f = fixture(t, { started: false, paused: true, readyState: 0 });
    await f.runNextTimer();
    assert.equal(f.timers.size, 0, "there is no timer polling while the native playing event is pending");
    assert.equal(f.request().waitForEvent, true);
    f.state(true, "720p");
    await f.runNextTimer();
    assert.equal(f.timers.size, 0);
    f.initial.startPlayback();
    assert.equal(f.timers.size, 1, "playing schedules the existing safe next-task boundary immediately");
    await f.runNextTimer();
    await f.runNextTimer();
    assert.deepEqual(f.initial.selections, ["muxed-720"]);
    assert.equal(f.timers.size, 0);
});

test("native selection in flight stays pending without polling even when its selected flags change early", async (t) => {
    const f = fixture(t),
        p = f.initial;
    let finish;
    p.setSelect((id) => {
        for (const track of p.tracks) track.selected = track.id === id;
        return new Promise((resolve) => {
            finish = resolve;
        });
    });
    await f.runNextTimer();
    assert.equal(f.timers.size, 0);
    const pending = f.request();
    assert.equal(pending.status, "pending");
    assert.equal(pending.waitForEvent, true);
    assert.equal(p.selections.length, 1);
    finish();
    await flush();
    await f.runNextTimer();
    assert.equal(f.request().status, "already");
    assert.equal(f.timers.size, 0);
});

test("a known native player's track list is read once without exploring unrelated player internals", (t) => {
    const f = fixture(t),
        p = f.initial;
    let trackReads = 0,
        nestedReads = 0;
    f.w.Object.defineProperty(p.player, "videoTracks", {
        configurable: true,
        get() {
            trackReads++;
            return p.tracks;
        },
    });
    f.w.Object.defineProperty(p.player, "_corePlayer", {
        configurable: true,
        get() {
            nestedReads++;
            return {};
        },
    });
    f.request();
    assert.equal(nestedReads, 0, "a valid direct track list does not require an eager graph traversal");
    assert.equal(trackReads, 1, "listener binding and selection share the same track-list snapshot");
});

test("observed live player uses native choice events for repeated configured quality changes", async (t) => {
    const f = fixture(t);
    const p = f.initial;
    for (const quality of ["720p", "1080p", "480p", "720p", "1080p"]) {
        f.state(true, quality);
        assert.equal(f.request(quality).status, "pending");
        await flush();
        assert.equal(f.request(quality).status, "already");
        assert.equal(p.tracks.find((track) => track.selected).label, quality);
    }
    assert.deepEqual(p.selections, ["muxed-720", "muxed-1080", "muxed-480", "muxed-720", "muxed-1080"]);
    assert.equal(p.calls.length, 5);
    assert.ok(p.calls.every((call) => call.receiver === p.pane && call.args[0] === "change"));
    assert.equal(f.w.JSON.parse, f.originalParse);
    f.state(false);
    assert.equal(p.pane.$dispatch, p.original);
    assert.equal(Object.hasOwn(p.pane, "$dispatch"), false);
    assert.equal(p.pane.$dispatch("change", { track: p.tracks[2] }), false);
});

test("manual configured HD choices retain native side effects while unrelated cancellation remains unchanged", (t) => {
    const f = fixture(t),
        p = f.initial;
    f.request();
    const detail = { track: p.tracks[2] };
    assert.equal(p.pane.$dispatch("change", detail), true);
    assert.equal(p.calls.at(-1).args[1], detail);
    assert.equal(p.pane.$dispatch("other", detail), false);
    assert.equal(p.pane.$dispatch("change", { track: p.tracks[1] }), false);
    assert.equal(p.pane.$dispatch("change", { track: { ...p.tracks[2], kind: "normal" } }), false);
    for (const result of [null, undefined, 0, "native", true]) {
        p.setDispatch(() => result);
        assert.equal(p.pane.$dispatch("change", detail), result);
    }
    p.setDispatch(() => false);
    f.state(true, "480p");
    assert.equal(p.pane.$dispatch("change", detail), false);
    f.state(true, "720p");
    assert.equal(p.pane.$dispatch("change", { track: p.tracks[1] }), true);
    assert.equal(p.pane.$dispatch("change", detail), false, "720p setting does not permit a cancelled 1080p request");
    for (const track of [
        { ...p.tracks[1], kind: "normal" },
        { ...p.tracks[1], width: 960 },
        { ...p.tracks[1], dataset: { encodingTrackId: "unobserved" } },
    ])
        assert.equal(p.pane.$dispatch("change", { track }), false);
});

test("unobserved native cancellation is reported once instead of repeated popup dispatch", (t) => {
    const f = fixture(t),
        p = f.initial;
    f.state(true, "720p");
    p.tracks[1].kind = "unobserved";
    for (let index = 0; index < 8; index++) {
        p.tracks[1] = { ...p.tracks[1] };
        const result = f.request("720p");
        assert.equal(result.status, "blocked");
        assert.equal(result.reason, "native-quality-cancelled");
    }
    assert.equal(p.calls.length, 1);
    assert.equal(p.selections.length, 0);
    assert.equal(p.tracks.find((track) => track.selected).height, 480);
});

test("a missing 1080p track falls back to the measured 720p track through the native menu", async (t) => {
    const f = fixture(t),
        p = f.initial;
    p.tracks.pop();
    assert.equal(f.request().status, "pending");
    await flush();
    const result = f.request();
    assert.equal(result.status, "already");
    assert.equal(result.selected.height, 720);
    assert.deepEqual(p.selections, ["muxed-720"]);
});

test("initial quality selection waits for native playback to start instead of interrupting its play request", async (t) => {
    const f = fixture(t, { started: false, paused: false, readyState: 1 }),
        p = f.initial;
    for (const readyState of [1, 4]) {
        p.playback.readyState = readyState;
        const result = f.request();
        assert.equal(result.status, "pending");
        assert.equal(result.reason, "native-playback-start");
        assert.equal(p.calls.length, 0, "no installation guide is requested before the first playing event");
        assert.equal(p.selections.length, 0, "a pending native play request is not interrupted by a track switch");
    }
    p.startPlayback();
    assert.equal(f.request().status, "pending");
    await flush();
    assert.equal(f.request().status, "already");
    assert.equal(p.playback.paused, false);
    assert.equal(p.playback.playCalls, 0, "the native player owns playback; the extension only changes quality");
    assert.deepEqual(p.selections, ["muxed-1080"]);
});

test("a user-paused video that already played keeps its pause state during quality selection", async (t) => {
    const f = fixture(t, { started: true, paused: true }),
        p = f.initial;
    f.state(true, "720p");
    assert.equal(f.request("720p").status, "pending");
    await flush();
    assert.equal(f.request("720p").status, "already");
    assert.equal(p.playback.paused, true);
    assert.equal(p.playback.playCalls, 0);
});

test("disabling or replacing the startup player removes the waiting playback listener", (t) => {
    const f = fixture(t, { started: false, paused: true, readyState: 0 }),
        p = f.initial;
    assert.equal(f.request().waitForEvent, true, "the startup request must be waiting for native playback");
    f.state(false);
    const timersAfterDisable = f.timers.size;
    p.startPlayback();
    assert.equal(f.timers.size, timersAfterDisable);
    assert.equal(p.selections.length, 0);
    assert.equal(p.pane.$dispatch, p.original);
});

test("a rejected native selection is not declared successful just because selection flags changed", async (t) => {
    const f = fixture(t),
        p = f.initial;
    p.setSelect((id) => {
        for (const track of p.tracks) track.selected = track.id === id;
        return Promise.reject(Error("native player rejected after setting flags"));
    });
    f.request();
    await flush();
    assert.equal(f.request().status, "blocked");
    assert.equal(p.selections.length, 1);
});

test("pending selection is shared and rejects without falsely reporting successful selection", async (t) => {
    const f = fixture(t),
        p = f.initial;
    let reject;
    p.setSelect(
        () =>
            new Promise((_, fail) => {
                reject = fail;
            })
    );
    assert.equal(f.request().status, "pending");
    assert.equal(f.request().status, "pending");
    assert.equal(p.selections.length, 1);
    reject(Error("native failure"));
    await flush();
    assert.equal(f.request().status, "blocked");
    assert.equal(p.selections.length, 1);
    assert.equal(p.tracks.find((track) => track.selected).height, 480);
});

test("route and DOM replacement detach old menu hooks; late completion cannot control the next player", async (t) => {
    const f = fixture(t),
        p = f.initial;
    let resolve;
    p.setSelect(
        () =>
            new Promise((done) => {
                resolve = done;
            })
    );
    f.request();
    f.w.history.pushState({}, "", "/live/measured-b");
    f.w.dispatchEvent(new f.w.Event("cheese-spanner:routechange"));
    assert.equal(p.pane.$dispatch, p.original);
    p.host.remove();
    const next = f.mount();
    f.state(true);
    f.request();
    await flush();
    assert.equal(f.request().status, "already");
    resolve();
    await flush();
    assert.equal(next.selections.length, 1);
    next.host.remove();
    await flush();
    assert.equal(next.pane.$dispatch, next.original);
});

test("provider replacement and disabling release wrappers without overwriting later code", async (t) => {
    const f = fixture(t),
        p = f.initial;
    f.request();
    await flush();
    assert.notEqual(p.pane.$dispatch, p.original, "the native dispatch must be wrapped before release");
    p.player.srcObject = {};
    assert.equal(p.pane.$dispatch("change", { track: p.tracks[2] }), false);
    assert.equal(p.pane.$dispatch, p.original);
    f.request();
    const replacement = () => "replacement";
    p.pane.$dispatch = replacement;
    f.state(false);
    assert.equal(p.pane.$dispatch, replacement);
});

test("an ambiguous native player does not fall through to an unrelated tracked track list", (t) => {
    const f = fixture(t),
        p = f.initial;
    const otherPane = { $dispatch: p.original, selectVideoTrack() {} };
    const otherPlayer = {
        ...p.player,
        querySelector() {
            return otherPane;
        },
    };
    p.host.__reactFiber$measured.alternate = { memoizedState: { memoizedState: otherPlayer } };
    const tracked = {};
    f.w.Object.defineProperty(tracked, "videoTracks", {
        configurable: true,
        get() {
            return p.tracks;
        },
    });
    void tracked.videoTracks;
    assert.equal(f.request().status, "pending");
    assert.equal(p.tracks.find((track) => track.selected).height, 480);
    assert.equal(p.selections.length, 0);
});

test("removing a discovered native video cannot restart selection through a stale tracked object", async (t) => {
    const f = fixture(t),
        p = f.initial;
    f.request();
    await flush();
    const tracked = {};
    f.w.Object.defineProperty(tracked, "videoTracks", {
        configurable: true,
        get() {
            return p.tracks;
        },
    });
    void tracked.videoTracks;
    for (const track of p.tracks) track.selected = track.height === 480;
    p.host.remove();
    await flush();
    assert.equal(f.request().status, "pending");
    assert.equal(p.tracks.find((track) => track.selected).height, 480);
    assert.equal(p.selections.length, 1);
});

async function drain(f) {
    await flush();
    for (let count = 0; f.timers.size && count < 20; count++) await f.runNextTimer();
    assert.equal(f.timers.size, 0, "settled quality work must not keep polling");
}

const selectedHeight = (p) => p.tracks.find((track) => track.selected).height;
const lastResult = (f) =>
    JSON.parse(f.w.document.documentElement.getAttribute("data-cheese-spanner-auto-quality-result"));
const lastStatus = (f) =>
    JSON.parse(f.w.document.documentElement.getAttribute("data-cheese-spanner-auto-quality-status"));

function chooseInNativeMenu(p, height) {
    for (const track of p.tracks) track.selected = track.height === height;
}

async function addPlayerMenuNode(f, p) {
    const item = f.w.document.createElement("div");
    item.className = "pzp-pc-setting-quality-item";
    p.host.append(item);
    await flush();
}

// The isolated DOM observer throttles through a timer and one animation frame before it asks the page world.
async function drainBothWorlds(f) {
    await drain(f);
    await new Promise((resolve) => f.w.requestAnimationFrame(() => resolve()));
    await drain(f);
}

test("a manual live choice after the entry apply survives later track and player DOM changes in both worlds", async (t) => {
    const f = fixture(t),
        p = f.initial;
    const trackEvents = new f.w.EventTarget();
    p.tracks.addEventListener = trackEvents.addEventListener.bind(trackEvents);
    p.tracks.removeEventListener = trackEvents.removeEventListener.bind(trackEvents);
    await f.loadIsolated();
    await drain(f);
    assert.deepEqual(p.selections, ["muxed-1080"], "the entry apply still selects the preferred quality once");
    chooseInNativeMenu(p, 720);
    trackEvents.dispatchEvent(new f.w.Event("change"));
    await drain(f);
    assert.equal(selectedHeight(p), 720, "the native track change notification does not restore 1080p");
    const before = lastResult(f);
    await addPlayerMenuNode(f, p);
    await drainBothWorlds(f);
    const after = lastResult(f);
    assert.notEqual(after.requestId, before.requestId, "the isolated DOM observer still asks the page world");
    assert.equal(after.status, "already");
    assert.equal(selectedHeight(p), 720);
    assert.deepEqual(p.selections, ["muxed-1080"], "neither world re-selects the preferred quality");
    assert.equal(f.request().status, "already");
    assert.deepEqual(p.selections, ["muxed-1080"]);
});

test("volume tooltip changes do not restart live quality in either world, while a simultaneous player change does", async (t) => {
    const f = fixture(t);
    const setOptions = await f.loadIsolated();
    await drainBothWorlds(f);
    const { document } = f.w;
    const records = [];
    const observer = new f.w.MutationObserver((entries) => records.push(...entries));
    observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-cheese-spanner-auto-quality-status", "data-cheese-spanner-auto-quality-request"],
    });
    t.after(() => observer.disconnect());
    const tip = f.w.CheeseSpanner.utils.createPlayerTooltip("98%");
    tip.id = "cheese-spanner-volume-tooltip";
    const query = document.querySelectorAll.bind(document);
    let videoScans = 0;
    document.querySelectorAll = (selector) => {
        if (selector === "video") videoScans++;
        return query(selector);
    };
    const log = document.createElement("aside");
    log.setAttribute("role", "log");
    document.body.append(log);
    for (let index = 0; index < 14; index++) {
        log.append(document.createElement("button"));
        await flush();
    }
    document.body.append(tip);
    await drainBothWorlds(f);
    tip.remove();
    await drainBothWorlds(f);
    assert.equal(records.length, 0);
    setOptions({ optionsTheme: "dark" });
    await drainBothWorlds(f);
    assert.equal(records.length, 0, "unrelated preferences must not trigger playback work");
    assert.equal(videoScans, 0, "a stable binding must not scan all videos on each chat update");

    f.initial.host.remove();
    document.body.append(tip);
    const replacement = f.mount();
    await drainBothWorlds(f);
    assert.ok(records.some((entry) => entry.attributeName.endsWith("-request")));
    assert.ok(records.some((entry) => entry.attributeName.endsWith("-status")));
    assert.deepEqual(replacement.selections, ["muxed-1080"]);
    assert.ok(videoScans > 0);
});

test("player mutations during the first-playback wait still lead to one entry apply", async (t) => {
    const f = fixture(t, { started: false, paused: true, readyState: 0 }),
        p = f.initial;
    await drain(f);
    await addPlayerMenuNode(f, p);
    await drain(f);
    assert.deepEqual(p.selections, [], "nothing is selected before native playback starts");
    p.startPlayback();
    await drain(f);
    assert.deepEqual(p.selections, ["muxed-1080"]);
    chooseInNativeMenu(p, 480);
    await addPlayerMenuNode(f, p);
    await drain(f);
    assert.equal(selectedHeight(p), 480);
    assert.deepEqual(p.selections, ["muxed-1080"]);
});

test("a menu choice after a cancelled entry attempt is not retried by later player changes", async (t) => {
    const f = fixture(t),
        p = f.initial;
    p.tracks[2].kind = "unobserved";
    await drain(f);
    assert.equal(lastStatus(f).reason, "native-quality-cancelled");
    assert.deepEqual(p.selections, []);
    p.setDispatch(() => true);
    p.pane.$dispatch("change", { track: p.tracks[1] });
    chooseInNativeMenu(p, 720);
    await addPlayerMenuNode(f, p);
    await drain(f);
    assert.equal(f.request().status, "already");
    assert.equal(selectedHeight(p), 720);
    assert.deepEqual(p.selections, [], "the user's own menu choice is not overwritten after the failure is cleared");
});

test("a saved quality, a replaced player, re-enabling and a route change still apply after a manual choice", async (t) => {
    const f = fixture(t),
        p = f.initial;
    await drain(f);
    chooseInNativeMenu(p, 480);
    await addPlayerMenuNode(f, p);
    await drain(f);
    assert.deepEqual(p.selections, ["muxed-1080"]);

    f.state(true, "720p");
    await drain(f);
    assert.deepEqual(p.selections, ["muxed-1080", "muxed-720"], "saving a new preferred quality applies it");
    chooseInNativeMenu(p, 480);
    await addPlayerMenuNode(f, p);
    await drain(f);
    assert.equal(selectedHeight(p), 480);
    assert.equal(p.selections.length, 2);

    p.host.remove();
    const next = f.mount();
    await drain(f);
    assert.deepEqual(next.selections, ["muxed-720"], "a new player on the same route is a new entry");
    chooseInNativeMenu(next, 480);
    await addPlayerMenuNode(f, next);
    await drain(f);
    assert.deepEqual(next.selections, ["muxed-720"]);

    f.state(false, "720p");
    f.state(true, "720p");
    await drain(f);
    assert.deepEqual(next.selections, ["muxed-720", "muxed-720"], "re-enabling automatic quality applies again");
    chooseInNativeMenu(next, 480);

    f.w.history.pushState({}, "", "/live/measured-b");
    f.w.dispatchEvent(new f.w.Event("cheese-spanner:routechange"));
    assert.equal(f.request("720p").status, "pending");
    await drain(f);
    assert.deepEqual(next.selections, ["muxed-720", "muxed-720", "muxed-720"], "a new route is a new entry");
    assert.equal(selectedHeight(next), 720);
});

test("waiting for the next stream releases a discarded video and its detached layout without a load event", async (t) => {
    const f = fixture(t);
    f.initial.host.remove();
    async function leavePreviousStream() {
        const previous = f.mount();
        const layout = f.w.document.createElement("main");
        const chat = f.w.document.createElement("aside");
        f.w.document.body.append(layout);
        layout.append(previous.host, chat);
        previous.playback.src = "blob:measured-a";
        await drain(f);
        assert.deepEqual(previous.selections, ["muxed-1080"]);
        f.w.history.pushState({}, "", "/live/measured-b");
        f.w.dispatchEvent(new f.w.Event("cheese-spanner:routechange"));
        layout.remove();
        return [previous.video, layout, chat].map((node) => new WeakRef(node));
    }
    const refs = await leavePreviousStream();
    const next = f.mount();
    assert.equal(f.request().status, "pending");
    await drain(f);
    assert.equal(await countRetainedReferences(refs), 0);
    assert.deepEqual(next.selections, ["muxed-1080"]);
    f.state(false);
    assert.equal(next.pane.$dispatch, next.original, "cleanup also works after the previous video was collected");
});

test("a temporarily detached player still waits for the new load when its video and URL are reused", async (t) => {
    const f = fixture(t);
    const p = f.initial;
    p.playback.src = "blob:reused";
    await drain(f);
    f.w.history.pushState({}, "", "/live/measured-b");
    f.w.dispatchEvent(new f.w.Event("cheese-spanner:routechange"));
    p.host.remove();
    await flush();
    f.w.document.body.append(p.host);
    assert.equal(f.request().status, "already");
    await drain(f);
    chooseInNativeMenu(p, 480);
    p.video.dispatchEvent(new f.w.Event("loadedmetadata"));
    await addPlayerMenuNode(f, p);
    await drain(f);
    assert.deepEqual(p.selections, ["muxed-1080", "muxed-1080"]);
    chooseInNativeMenu(p, 720);
    await addPlayerMenuNode(f, p);
    await drain(f);
    assert.equal(selectedHeight(p), 720);
    assert.equal(p.selections.length, 2);
});

test("the previous stream left in the same player is not recorded as the next route's entry", async (t) => {
    const f = fixture(t),
        p = f.initial;
    p.playback.src = "blob:measured-a";
    await drain(f);
    assert.deepEqual(p.selections, ["muxed-1080"]);

    // The URL changes first; the isolated world asks at once while the old stream still shows 1080p.
    f.w.history.pushState({}, "", "/live/measured-b");
    f.w.dispatchEvent(new f.w.Event("cheese-spanner:routechange"));
    assert.equal(f.request().status, "already");
    await drain(f);

    // Channel B then loads into the same player and video at the platform's low default.
    p.playback.src = "blob:measured-b";
    p.playback.started = false;
    chooseInNativeMenu(p, 480);
    await addPlayerMenuNode(f, p);
    await drain(f);
    p.startPlayback();
    await drain(f);
    assert.deepEqual(p.selections, ["muxed-1080", "muxed-1080"], "channel B still receives its entry apply");
    assert.equal(selectedHeight(p), 1080);

    // Once B's own entry is complete, B's manual choice is preserved as usual.
    chooseInNativeMenu(p, 720);
    await addPlayerMenuNode(f, p);
    await drain(f);
    assert.equal(f.request().status, "already");
    assert.equal(selectedHeight(p), 720);
    assert.equal(p.selections.length, 2);
});

for (const attach of ["source", "provider"]) {
    test(`a stream ${attach} attached before the first playing still leads to the entry apply`, async (t) => {
        const f = fixture(t, { started: false, paused: true, readyState: 0 }),
            p = f.initial;
        await drain(f);
        assert.equal(f.request().reason, "native-playback-start", "the pane exists before the stream is attached");
        // The native player then attaches its stream to the same player before playback starts.
        if (attach === "source") p.playback.src = "blob:measured-a";
        else p.player.srcObject = {};
        p.startPlayback();
        await drain(f);
        assert.deepEqual(p.selections, ["muxed-1080"], "the first playing is not dropped as a foreign stream");
        assert.equal(selectedHeight(p), 1080);
        assert.equal(f.request().status, "already");
        chooseInNativeMenu(p, 480);
        await addPlayerMenuNode(f, p);
        await drain(f);
        assert.deepEqual(p.selections, ["muxed-1080"], "the completed entry still protects later choices");
    });
}

test("a selection that settles during a momentary ownership mismatch does not leave an endless retry", async (t) => {
    const f = fixture(t),
        p = f.initial;
    // Another video (for example a collapsed layout element) is present but has no visible area.
    const other = f.w.document.createElement("video");
    let otherRect = { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
    other.getBoundingClientRect = () => otherRect;
    f.w.document.body.append(other);
    let finish;
    p.setSelect((id) => {
        for (const track of p.tracks) track.selected = track.id === id;
        return new Promise((resolve) => {
            finish = resolve;
        });
    });
    await drain(f);
    assert.equal(p.selections.length, 1);
    // At the moment the native promise settles, a layout change briefly makes the other video the largest.
    otherRect = { width: 1920, height: 1080, left: 0, top: 0, right: 1920, bottom: 1080 };
    finish();
    await flush();
    otherRect = { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
    f.request();
    await drain(f);
    assert.equal(f.request().status, "already", "the finished selection is judged again instead of staying pending");
    assert.equal(f.timers.size, 0);
    assert.deepEqual(p.selections, ["muxed-1080"]);
});

async function navigateBothWorlds(f, pathname) {
    f.w.history.pushState({}, "", pathname);
    f.w.dispatchEvent(new f.w.Event("cheese-spanner:routechange"));
    await drainBothWorlds(f);
}

test("returning from home to the live broadcast kept playing in PiP keeps a later manual choice", async (t) => {
    const f = fixture(t),
        p = f.initial;
    p.playback.src = "blob:measured-a";
    await f.loadIsolated();
    await drainBothWorlds(f);
    assert.deepEqual(p.selections, ["muxed-1080"]);
    // In-page PiP keeps the same player, video and stream while the tab shows home, then returns to it.
    await navigateBothWorlds(f, "/");
    await navigateBothWorlds(f, "/live/measured-a");
    assert.equal(f.request().status, "already", "the same broadcast still shows the preferred quality");
    chooseInNativeMenu(p, 480);
    await addPlayerMenuNode(f, p);
    await drainBothWorlds(f);
    assert.equal(selectedHeight(p), 480, "a menu choice after the return is not overwritten");
    assert.deepEqual(p.selections, ["muxed-1080"]);
});

test("a different broadcast reached through home still waits for its own stream before recording the entry", async (t) => {
    const f = fixture(t),
        p = f.initial;
    p.playback.src = "blob:measured-a";
    await f.loadIsolated();
    await drainBothWorlds(f);
    await navigateBothWorlds(f, "/");
    await navigateBothWorlds(f, "/live/measured-b");
    assert.equal(f.request().status, "already", "the old stream still shows 1080p");
    p.playback.src = "blob:measured-b";
    p.playback.started = false;
    chooseInNativeMenu(p, 480);
    await addPlayerMenuNode(f, p);
    await drainBothWorlds(f);
    p.startPlayback();
    await drainBothWorlds(f);
    assert.deepEqual(p.selections, ["muxed-1080", "muxed-1080"], "channel B still receives its entry apply");
});

// The native switch may replace the stream source of the same player before its promise rejects. The rejection is
// still recorded on that binding instead of being lost as an ownership change.
for (const flags of ["changed-before-reject", "unchanged"]) {
    test(`a selection that changes the same player's source and then rejects is recorded as failed: ${flags}`, async (t) => {
        const f = fixture(t),
            p = f.initial;
        p.playback.src = "blob:stream-1";
        let attempt = 0;
        p.setSelect((id) => {
            attempt += 1;
            if (flags === "changed-before-reject") for (const track of p.tracks) track.selected = track.id === id;
            p.playback.src = `blob:stream-switch-${attempt}`;
            return Promise.reject(Error("native player rejected the switch"));
        });
        f.request();
        await flush();
        for (let count = 0; f.timers.size && count < 40; count++) await f.runNextTimer();
        const result = f.request();
        assert.equal(result.status, "blocked", "the rejection is not reported as an applied entry");
        assert.equal(result.reason, "native-quality-unconfirmed");
        assert.deepEqual(p.selections, ["muxed-1080"], "the rejected switch is not repeated");
        await flush();
        assert.equal(f.timers.size, 0, "no retry stays scheduled");
    });
}

test("measured HEVC 1080p-hevc and 720p-hevc low-latency tracks apply automatically, manually, and on fallback while keeping strict guards", async (t) => {
    const f = fixture(t),
        p = f.initial;
    const hevc1080 = {
        id: "muxed-1080-hevc",
        label: "1080p",
        height: 1080,
        width: 1920,
        kind: "low-latency",
        dataset: { encodingTrackId: "1080p-hevc", videoCodec: "HEVC" },
        selected: false,
    };
    const hevc720 = {
        id: "muxed-720-hevc",
        label: "720p",
        height: 720,
        width: 1280,
        kind: "low-latency",
        dataset: { encodingTrackId: "720p-hevc", videoCodec: "HEVC" },
        selected: false,
    };
    // Mirror the live API ordering where 1080p-hevc precedes 1080p with identical bitrate/resolution.
    p.tracks.splice(1, 2, hevc720, hevc1080, p.tracks[2]);

    assert.equal(f.request("1080p").status, "pending");
    await flush();
    const applied = f.request("1080p");
    assert.equal(applied.status, "already");
    assert.equal(applied.selected.height, 1080);
    assert.deepEqual(p.selections, ["muxed-1080-hevc"]);
    assert.equal(p.pane.$dispatch("change", { track: hevc1080 }), true);

    // Unobserved IDs, wrong dimensions, wrong kind, and mismatched preferences remain rejected.
    for (const track of [
        { ...hevc1080, dataset: { encodingTrackId: "1080p-av1" } },
        { ...hevc1080, width: 1280 },
        { ...hevc1080, kind: "normal" },
        hevc720,
    ]) {
        assert.equal(p.pane.$dispatch("change", { track }), false);
    }

    // 720p preference permits 720p-hevc and rejects 1080p-hevc; 480p preference rejects both.
    f.state(true, "720p");
    assert.equal(p.pane.$dispatch("change", { track: hevc720 }), true);
    assert.equal(p.pane.$dispatch("change", { track: hevc1080 }), false);
    f.state(true, "480p");
    assert.equal(p.pane.$dispatch("change", { track: hevc720 }), false);
    assert.equal(p.pane.$dispatch("change", { track: hevc1080 }), false);

    // When 1080p tracks are absent, 1080p preference falls back automatically to 720p-hevc.
    const f2 = fixture(t),
        p2 = f2.initial;
    p2.tracks.splice(1, 2, { ...hevc720 });
    assert.equal(f2.request("1080p").status, "pending");
    await flush();
    const fallback = f2.request("1080p");
    assert.equal(fallback.status, "already");
    assert.equal(fallback.selected.height, 720);
    assert.deepEqual(p2.selections, ["muxed-720-hevc"]);
});
