const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
require("../shared/legacyIdentifiers.js");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const A = "6c837d7222ccc4431ca7835a4340be8e";
const B = "b".repeat(32);
const FAST_WAIT_KEY = "betterchzzk:live-start-fast-wait";
// 2026-09-06, /live/6c837d7222ccc4431ca7835a4340be8e: measured end-screen structure.
const END = '<div class="_player_1tswz_23"><div><p>다음 라이브를 기대해주세요!</p></div></div>';
const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
};
function setup(
    t,
    { markup = END, route = `/live/${A}`, enabled = true, fastWait = null, supportsFastWait = true } = {}
) {
    const dom = new JSDOM(`<main id="layout-body">${markup}</main>`, { runScripts: "outside-only" });
    dom.window.eval(fs.readFileSync(path.join(__dirname, "../content.js"), "utf8"));
    t.after(() => dom.window.close());
    const timers = new Map();
    const requests = [];
    const storageListeners = new Set();
    const runtime = { id: "offline-test" };
    dom.window.chrome = { runtime };
    let timerId = 0;
    let apply;
    let routeListener;
    let syncDom;
    let disconnected = false;
    let reloads = 0;
    let storedFastWait = fastWait;
    let clock = 1000000;
    const RealDate = Date;
    class FakeDate extends RealDate {
        static now() {
            return clock;
        }
    }
    dom.window.setTimeout = (fn, delay) => {
        timers.set(++timerId, { fn, delay });
        return timerId;
    };
    dom.window.clearTimeout = (id) => timers.delete(id);
    const location = { pathname: route, reload: () => reloads++ };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../features/offlineLiveReload.js"), "utf8"), {
        CheeseSpannerLegacyIdentifiers: globalThis.CheeseSpannerLegacyIdentifiers,
        Date: FakeDate,
        window: dom.window,
        document: dom.window.document,
        Element: dom.window.Element,
        location,
        AbortController,
        chrome: { runtime, storage: { local: {} } },
        CheeseSpannerLiveStart: { FAST_WAIT_KEY, supportsFastWait },
        CheeseSpanner: {
            utils: {
                createContextLossGuard: dom.window.CheeseSpanner.utils.createContextLossGuard,
                mutationMatchesSelector: dom.window.CheeseSpanner.utils.mutationMatchesSelector,
                playerMutations: dom.window.CheeseSpanner.utils.playerMutations,
                bindFeatureOptions(fn) {
                    apply = fn;
                    fn({ offlineLiveReloadEnabled: enabled });
                },
                createMutationObserverSync(config) {
                    disconnected = false;
                    syncDom = config.schedule;
                    const observer = new dom.window.MutationObserver((mutations) => {
                        if (config.shouldSchedule(mutations)) config.schedule();
                    });
                    observer.observe(config.target(), config.options);
                    config.onObserved();
                    return {
                        disconnectAll() {
                            disconnected = true;
                            observer.disconnect();
                        },
                    };
                },
                startPageChangeDetection(fn) {
                    routeListener = fn;
                    return () => {
                        routeListener = null;
                    };
                },
                startStorageChangeListener(listener) {
                    storageListeners.add(listener);
                    return () => storageListeners.delete(listener);
                },
                async storageGet(_area, key) {
                    return { [key]: storedFastWait };
                },
                fetchJson(url, options) {
                    return new Promise((resolve, reject) => requests.push({ url, options, resolve, reject }));
                },
            },
        },
    });
    return {
        dom,
        timers,
        requests,
        storageListeners,
        runtime,
        get reloads() {
            return reloads;
        },
        advance(ms) {
            clock += ms;
        },
        setEnabled(value) {
            apply({ offlineLiveReloadEnabled: value });
        },
        setFastWait(next) {
            const oldValue = storedFastWait;
            storedFastWait = next;
            for (const listener of [...storageListeners]) {
                listener({ [FAST_WAIT_KEY]: { oldValue, newValue: next } }, "local");
            }
        },
        navigate(route) {
            location.pathname = route;
            routeListener?.();
        },
        markup(html) {
            dom.window.document.getElementById("layout-body").innerHTML = html;
            if (!disconnected) syncDom?.();
        },
        async reply(status, id = A, index = requests.length - 1) {
            requests[index].resolve({ code: 200, content: { status, channel: { channelId: id } } });
            await flush();
        },
        tick(expectedDelay = 30000) {
            assert.equal(timers.size, 1);
            const [id, timer] = timers.entries().next().value;
            assert.equal(timer.delay, expectedDelay);
            clock += timer.delay;
            timers.delete(id);
            timer.fn();
        },
    };
}

test("offline page reloads once only after a verified CLOSE to OPEN transition", async (t) => {
    const h = setup(t);
    assert.equal(h.requests.length, 1);
    await h.reply("CLOSE");
    h.markup(END);
    h.markup(END);
    assert.equal(h.requests.length, 1, "DOM mutations must not accelerate polling");
    h.tick();
    assert.equal(h.requests.length, 2);
    assert.equal(h.timers.size, 0, "requests never overlap");
    await h.reply("OPEN");
    assert.equal(h.reloads, 1);
    assert.equal(h.timers.size, 0);
    h.markup(END);
    assert.equal(h.requests.length, 2);
});

test("offline reload stops after invalidation even during a request or while waiting for the next poll", async (t) => {
    const waiting = setup(t);
    await waiting.reply("CLOSE");
    delete waiting.runtime.id;
    waiting.tick();
    assert.equal(waiting.requests.length, 1);
    assert.equal(waiting.timers.size, 0);
    assert.equal(waiting.storageListeners.size, 0);
    const pending = setup(t);
    await pending.reply("CLOSE");
    pending.tick();
    delete pending.runtime.id;
    await pending.reply("OPEN");
    assert.equal(pending.reloads, 0);
    assert.equal(pending.timers.size, 0);
    assert.equal(pending.storageListeners.size, 0);
    const stale = setup(t, { markup: "" });
    delete stale.runtime.id;
    stale.markup(END);
    await flush();
    assert.equal(stale.requests.length, 0);
    stale.runtime.id = "offline-test";
    stale.markup(END);
    stale.navigate(`/live/${B}`);
    await flush();
    assert.equal(stale.requests.length, 0);
});

test("initial OPEN, errors, unknown status and another channel cannot cause reload loops", async (t) => {
    const h = setup(t);
    await h.reply("OPEN");
    assert.equal(h.reloads, 0);
    h.tick();
    await h.reply("CLOSE");
    h.tick();
    h.requests.at(-1).reject(new Error("timeout"));
    await flush();
    assert.equal(h.reloads, 0);
    h.tick();
    await h.reply("OPEN", B);
    h.tick();
    await h.reply("UNKNOWN");
    assert.equal(h.reloads, 0);
    h.tick();
    await h.reply("OPEN");
    assert.equal(h.reloads, 1);
});

test("the no-recommendations offline heading starts polling only inside the player", async (t) => {
    const heading = "<strong>다음 라이브를 기대해 주세요!</strong>";
    const h = setup(t, { markup: `${heading}<div class="_player_test"><a href="/">${heading}</a></div>` });
    assert.equal(h.requests.length, 0);
    const player = h.dom.window.document.querySelector("._player_test");
    player.innerHTML = heading;
    await flush();
    assert.equal(h.requests.length, 1);
    await h.reply("OPEN");
    assert.equal(h.reloads, 0);
    h.tick();
    await h.reply("CLOSE");
    h.tick();
    await h.reply("OPEN");
    assert.equal(h.reloads, 1);
    assert.equal(h.timers.size, 0);
});

test("routes, disabled options and non-player copies never start polling", async (t) => {
    for (const route of ["/lives", `/video/123`, `/live/${A}/chat`]) {
        const h = setup(t, { route });
        assert.equal(h.requests.length, 0);
    }
    const h = setup(t, { enabled: false });
    assert.equal(h.requests.length, 0);
    h.setEnabled(true);
    await h.reply("CLOSE");
    h.setEnabled(false);
    assert.equal(h.timers.size, 0);
    h.markup(END);
    assert.equal(h.requests.length, 1);
    const outside = setup(t, {
        markup: '<p>다음 라이브를 기대해주세요!</p><div class="_player_test"><video></video></div>',
    });
    assert.equal(outside.requests.length, 0);
    outside.markup(END);
    assert.equal(outside.requests.length, 1);
});

test("leaving or disabling aborts in-flight requests and ignores late OPEN", async (t) => {
    for (const action of [
        (h) => h.setEnabled(false),
        (h) => h.navigate(`/live/${B}`),
        (h) => h.markup('<div class="_player_test"><video></video></div>'),
    ]) {
        const h = setup(t);
        await h.reply("CLOSE");
        h.tick();
        const pending = h.requests[1];
        action(h);
        assert.equal(pending.options.signal.aborted, true);
        await h.reply("OPEN", A, 1);
        assert.equal(h.reloads, 0);
        assert.equal(h.timers.size, 0);
    }
});

test("pagehide cancels polling and pageshow resumes with fresh offline evidence", async (t) => {
    const h = setup(t);
    await h.reply("CLOSE");
    h.dom.window.dispatchEvent(new h.dom.window.Event("pagehide"));
    assert.equal(h.timers.size, 0);
    h.dom.window.dispatchEvent(new h.dom.window.Event("pageshow"));
    assert.equal(h.requests.length, 2);
    await h.reply("OPEN");
    assert.equal(h.reloads, 0);
});

test("chat turnover never scans its parent list, while nested players and text still start and stop polling", async (t) => {
    const h = setup(t, { markup: '<aside id="log"></aside>' });
    const { document } = h.dom.window;
    const log = document.getElementById("log");
    const scan = t.mock.method(log, "querySelector");
    for (let i = 0; i < 100; i++) {
        const row = document.createElement("div");
        row.innerHTML = "<span>메시지</span>";
        log.append(row);
        if (i >= 10) log.firstChild.remove();
    }
    await flush();
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(h.requests.length, 0);
    const section = document.createElement("section");
    section.innerHTML = END;
    document.getElementById("layout-body").append(section);
    await flush();
    assert.equal(h.requests.length, 1);
    const text = section.querySelector("p").firstChild;
    text.data = "방송 중";
    await flush();
    assert.equal(h.requests[0].options.signal.aborted, true);
    text.data = "다음 라이브를 기대해 주세요!";
    await flush();
    assert.equal(h.requests.length, 2);
    section.remove();
    await flush();
    assert.equal(h.requests[1].options.signal.aborted, true);
});

test("removing the entire player aborts its request through the DOM observer", async (t) => {
    const h = setup(t);
    h.dom.window.document.querySelector("[class*='_player_']").remove();
    await flush();
    assert.equal(h.requests[0].options.signal.aborted, true);
    await h.reply("OPEN");
    assert.equal(h.reloads, 0);
    assert.equal(h.timers.size, 0);
});

test("fast wait accelerates offline polling to 5s for the matching channel and re-checks immediately on clear", async (t) => {
    const h = setup(t, { fastWait: { channelId: A, expiresAt: 2000000, retryAt: 0 } });
    await flush();
    await h.reply("CLOSE");
    h.tick(5000);
    assert.equal(h.requests.length, 2);
    await h.reply("CLOSE");

    // When the worker clears fast wait (e.g. after spotting OPEN), re-check immediately instead of waiting 30s.
    h.setFastWait(null);
    assert.equal(h.requests.length, 3);
    await h.reply("CLOSE");
    h.tick(30000);
    assert.equal(h.requests.length, 4);
    await h.reply("CLOSE");

    // Enabling fast wait mid-timer trims the remaining 30s wait to 5s from the last check.
    h.advance(2000);
    h.setFastWait({ channelId: A, expiresAt: 2000000, retryAt: 0 });
    h.tick(3000);
    assert.equal(h.requests.length, 5);
    await h.reply("OPEN");
    assert.equal(h.reloads, 1);
    assert.equal(h.timers.size, 0);
});

test("fast wait ignores other channels, expired waits and unsupported browsers, and respects backoff", async (t) => {
    const other = setup(t, { fastWait: { channelId: B, expiresAt: 2000000, retryAt: 0 } });
    await flush();
    await other.reply("CLOSE");
    other.tick(30000);
    other.setEnabled(false);
    assert.equal(other.storageListeners.size, 0);

    const unsupported = setup(t, {
        supportsFastWait: false,
        fastWait: { channelId: A, expiresAt: 2000000, retryAt: 0 },
    });
    await flush();
    await unsupported.reply("CLOSE");
    unsupported.tick(30000);

    const backedOff = setup(t, { fastWait: { channelId: A, expiresAt: 2000000, retryAt: 1090000 } });
    await flush();
    await backedOff.reply("CLOSE");
    backedOff.tick(90000);
    backedOff.requests.at(-1).reject(Object.assign(new Error("HTTP 429"), { retryAfter: "120" }));
    await flush();
    backedOff.tick(120000);
    await backedOff.reply("CLOSE");
    backedOff.tick(5000);
    await backedOff.reply("OPEN");
    assert.equal(backedOff.reloads, 1);
});
