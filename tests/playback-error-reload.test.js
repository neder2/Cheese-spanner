const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const CHANNEL_A = "6c837d7222ccc4431ca7835a4340be8e";
const CHANNEL_B = "b".repeat(32);
const DEFAULT_ERROR_MESSAGE = "죄송합니다. 문제가 발생했습니다. 다시 시도해 주세요.";
const STORAGE_KEY = "cheese-spanner:playback-error-reload:v1";

function errorMarkup({
    errorClass = true,
    message = DEFAULT_ERROR_MESSAGE,
    wrapperStart = '<main id="layout-body"><div class="chzzk_player">',
    wrapperEnd = "</div></main>",
    dialogStyle = "",
    helpHref = "",
} = {}) {
    const help = helpHref
        ? `<a class="pzp-pc-ui-error-dialog__help" href="${helpHref}" target="_blank"><span class="pzp-pc-ui-error-dialog__help-text">도움말</span></a>`
        : "";
    return `${wrapperStart}
        <div class="pzp-pc${errorClass ? " pzp-pc--error" : ""}">
            <div class="pzp-pc__error-dialog pzp-pc-ui-error-dialog"${dialogStyle ? ` style="${dialogStyle}"` : ""}>
                <div class="pzp-pc-ui-error-dialog__inner">
                    <p class="pzp-pc-ui-error-dialog__message">${message}</p>
                    ${help}
                </div>
            </div>
            <button id="cheese-spanner-video-recorder-toggle" type="button" aria-pressed="false"></button>
        </div>
    ${wrapperEnd}`;
}

async function flushMutations() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
}

function setup(
    t,
    {
        markup = errorMarkup(),
        route = `/live/${CHANNEL_A}`,
        enabled = true,
        visibilityState = "visible",
        onLine = true,
        recording = false,
        initialStorage = null,
        throwOnStorageGet = false,
        throwOnStorageSet = false,
        startClock = 1_000_000,
    } = {}
) {
    const dom = new JSDOM(`<!doctype html><html><body>${markup}</body></html>`, {
        url: `https://chzzk.naver.com${route}`,
    });
    t.after(() => dom.window.close());

    const timers = new Map();
    let timerId = 0;
    let applyOptions = null;
    let routeListener = null;
    let reloads = 0;
    let clock = startClock;
    let currentVisibility = visibilityState;
    let currentOnLine = onLine;
    let currentRecording = recording;
    const store = new Map();
    const runtime = { id: "playback-test" };
    let deliveries = 0;
    if (initialStorage !== null) store.set(STORAGE_KEY, JSON.stringify(initialStorage));

    const RealDate = Date;
    class FakeDate extends RealDate {
        static now() {
            return clock;
        }
    }

    Object.defineProperty(dom.window.document, "visibilityState", {
        configurable: true,
        get: () => currentVisibility,
    });
    Object.defineProperty(dom.window.navigator, "onLine", {
        configurable: true,
        get: () => currentOnLine,
    });

    const fakeSessionStorage = {
        getItem(key) {
            if (throwOnStorageGet) throw new Error("storage read blocked");
            return store.has(key) ? store.get(key) : null;
        },
        setItem(key, value) {
            if (throwOnStorageSet) throw new Error("storage write blocked");
            store.set(key, String(value));
        },
        removeItem(key) {
            store.delete(key);
        },
    };
    Object.defineProperty(dom.window, "sessionStorage", {
        configurable: true,
        value: fakeSessionStorage,
    });

    dom.window.setTimeout = (fn, delay) => {
        const id = ++timerId;
        timers.set(id, { fn, delay });
        return id;
    };
    dom.window.clearTimeout = (id) => {
        timers.delete(id);
    };

    const location = {
        pathname: route,
        reload() {
            reloads += 1;
        },
    };

    let observer = null;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../content.js"), "utf8"), {
        window: dom.window,
        document: dom.window.document,
        location: dom.window.location,
        chrome: { runtime },
    });
    const CheeseSpanner = {
        videoRecorder: {
            isRecording: () => currentRecording,
        },
        utils: {
            createContextLossGuard: dom.window.CheeseSpanner.utils.createContextLossGuard,
            NATIVE_AD_MEDIA_SELECTOR:
                '[data-role="imaAdContainerEl"], [data-role="gvAdContainerEl"], #preAdPlayerWrapper, #midAdPlayerWrapper',
            normSpace(value) {
                return String(value || "")
                    .replace(/\s+/g, " ")
                    .trim();
            },
            elementMatchesOrContains(node, selector) {
                if (!(node instanceof dom.window.Element)) return false;
                return node.matches(selector) || Boolean(node.querySelector(selector));
            },
            getLiveChannelIdFromPath(pathname = location.pathname) {
                const match = String(pathname || "").match(/^\/live\/([^/?#]+)/);
                return match ? match[1] : "";
            },
            getVodVideoNoFromPath(pathname = location.pathname) {
                const match = String(pathname || "").match(/^\/video\/([1-9]\d{0,14})(?:[/?#]|$)/);
                return match ? match[1] : "";
            },
            bindFeatureOptions(fn) {
                applyOptions = fn;
                fn({ playbackErrorReloadEnabled: enabled });
            },
            createMutationObserverSync(config) {
                let disconnected = false;
                const mo = new dom.window.MutationObserver((mutations) => {
                    if (disconnected) return;
                    deliveries++;
                    if (config.shouldSchedule && !config.shouldSchedule(mutations)) return;
                    config.schedule();
                });
                mo.observe(config.target(), config.options);
                config.onObserved?.();
                observer = {
                    disconnectAll() {
                        disconnected = true;
                        mo.disconnect();
                    },
                };
                return observer;
            },
            startPageChangeDetection(fn) {
                routeListener = fn;
                return () => {
                    routeListener = null;
                };
            },
        },
    };
    dom.window.CheeseSpanner = CheeseSpanner;

    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../features/playbackErrorReload.js"), "utf8"), {
        Date: FakeDate,
        chrome: { runtime },
        window: dom.window,
        document: dom.window.document,
        Element: dom.window.Element,
        navigator: dom.window.navigator,
        location,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        CheeseSpanner,
    });

    return {
        dom,
        timers,
        store,
        runtime,
        get deliveries() {
            return deliveries;
        },
        get reloads() {
            return reloads;
        },
        advance(ms) {
            clock += ms;
        },
        setEnabled(value) {
            applyOptions({ playbackErrorReloadEnabled: value });
        },
        setVisibility(state) {
            currentVisibility = state;
            dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
        },
        setOnLine(state) {
            currentOnLine = state;
            dom.window.dispatchEvent(new dom.window.Event(state ? "online" : "offline"));
        },
        setRecording(state) {
            currentRecording = state;
            const toggle = dom.window.document.getElementById("cheese-spanner-video-recorder-toggle");
            if (toggle) toggle.setAttribute("aria-pressed", String(state));
        },
        navigate(nextRoute) {
            location.pathname = nextRoute;
            routeListener?.();
        },
        tick(expectedDelay = 2000) {
            assert.equal(timers.size, 1);
            const [id, timer] = timers.entries().next().value;
            assert.equal(timer.delay, expectedDelay);
            clock += timer.delay;
            timers.delete(id);
            timer.fn();
        },
    };
}

test("reloads live, simple live, and VOD pages after 2s when PZP shows a recoverable error", (t) => {
    for (const [route, message] of [
        [`/live/${CHANNEL_A}`, DEFAULT_ERROR_MESSAGE],
        [`/live/${CHANNEL_A}/simple`, "네트워크 오류가 발생했습니다."],
        ["/video/12345678", "An unknown error has occurred."],
        ["/video/12345678/", "영상을 불러오는 중 오류가 발생하였습니다."],
    ]) {
        const h = setup(t, { route, markup: errorMarkup({ message }) });
        assert.equal(h.reloads, 0);
        h.tick(2000);
        assert.equal(h.reloads, 1, `expected reload for ${route} (${message})`);
        assert.equal(h.timers.size, 0);
    }
});

test("mounted error dialog stays ignored until .pzp-pc--error makes it active and visible", async (t) => {
    const h = setup(t, { markup: errorMarkup({ errorClass: false }) });
    assert.equal(h.timers.size, 0);
    assert.equal(h.reloads, 0);

    const player = h.dom.window.document.querySelector(".pzp-pc");
    player.classList.add("pzp-pc--error");
    await flushMutations();
    assert.equal(h.timers.size, 1);
    h.tick(2000);
    assert.equal(h.reloads, 1);

    const hiddenDialog = setup(t, { markup: errorMarkup({ dialogStyle: "display: none;" }) });
    assert.equal(hiddenDialog.timers.size, 0);
    assert.equal(hiddenDialog.reloads, 0);
});

test("permanent errors, other-window conflicts, and non-main containers never trigger reload", (t) => {
    const nonRecoverableMessages = [
        "해당 동영상은 19세 이상 이용 가능한 콘텐츠입니다.",
        "재생할 수 없는 영상입니다.",
        "인코딩 중인 영상입니다.",
        "본 동영상은 저작권자의 요청에 의해 재생이 중지 되었습니다.",
        "운영원칙 위반으로 삭제된 영상입니다.",
        "브라우저에서 재생할 수 없는 영상입니다.",
        "This video is playing in another window.",
        "다음 라이브를 기대해 주세요!",
    ];
    for (const message of nonRecoverableMessages) {
        const h = setup(t, { markup: errorMarkup({ message }) });
        assert.equal(h.timers.size, 0, `must not schedule for "${message}"`);
        assert.equal(h.reloads, 0);
    }

    const p2pLink = setup(t, {
        markup: errorMarkup({
            message: DEFAULT_ERROR_MESSAGE,
            helpHref: "https://help.naver.com/alias/navergame/chzzk6.naver",
        }),
    });
    assert.equal(p2pLink.timers.size, 0);

    for (const [wrapperStart, wrapperEnd] of [
        ['<div id="preAdPlayerWrapper">', "</div>"],
        ['<div id="midAdPlayerWrapper">', "</div>"],
        ['<div data-bcfp-player-mount="1">', "</div>"],
        ['<div data-bcmv-tile="1">', "</div>"],
        ['<div data-bcvm-tile="1">', "</div>"],
        ['<aside id="aside-chatting">', "</aside>"],
        ['<div role="alertdialog">', "</div>"],
    ]) {
        const h = setup(t, { markup: errorMarkup({ wrapperStart, wrapperEnd }) });
        assert.equal(h.timers.size, 0, `must ignore container ${wrapperStart}`);
        assert.equal(h.reloads, 0);
    }

    for (const route of ["/", "/lives", `/live/${CHANNEL_A}/chat`]) {
        const h = setup(t, { route });
        assert.equal(h.timers.size, 0, `must ignore route ${route}`);
        assert.equal(h.reloads, 0);
    }
});

test("self-recovery before 2s cancels reload and unrelated mutations do not duplicate timers", async (t) => {
    const h = setup(t);
    assert.equal(h.timers.size, 1);
    const [initialTimerId] = h.timers.keys();

    const player = h.dom.window.document.querySelector(".pzp-pc");
    player.classList.add("pzp-pc--controls");
    await flushMutations();
    assert.equal(h.timers.size, 1);
    assert.equal(h.timers.has(initialTimerId), true, "existing countdown stays intact");

    player.classList.remove("pzp-pc--error");
    await flushMutations();
    assert.equal(h.timers.size, 0);
    assert.equal(h.reloads, 0);
});

test("playback reload releases hidden and unrelated observers and rechecks the current error on return", async (t) => {
    const h = setup(t, { visibilityState: "hidden" });
    const player = h.dom.window.document.querySelector(".pzp-pc");
    player.classList.remove("pzp-pc--error");
    await flushMutations();
    assert.equal(h.deliveries, 0);
    h.setVisibility("visible");
    assert.equal(h.timers.size, 0);
    player.classList.add("pzp-pc--error");
    await flushMutations();
    assert.equal(h.deliveries, 1);
    assert.equal(h.timers.size, 1);
    h.setVisibility("hidden");
    assert.equal(h.timers.size, 0);
    player.style.opacity = "0.8";
    await flushMutations();
    assert.equal(h.deliveries, 1);
    h.navigate("/following");
    h.setVisibility("visible");
    player.style.opacity = "1";
    await flushMutations();
    assert.equal(h.deliveries, 1);
    assert.equal(h.timers.size, 0);
    h.navigate("/video/233");
    h.tick();
    assert.equal(h.reloads, 1);
});

test("playback reload stops after invalidation both before a new error and inside the pending timer", async (t) => {
    const pending = setup(t);
    delete pending.runtime.id;
    pending.tick();
    assert.equal(pending.reloads, 0);
    assert.equal(pending.store.size, 0);
    const later = setup(t, { markup: errorMarkup({ errorClass: false }) });
    delete later.runtime.id;
    const player = later.dom.window.document.querySelector(".pzp-pc");
    player.classList.add("pzp-pc--error");
    await flushMutations();
    assert.equal(later.timers.size, 0);
    const deliveries = later.deliveries;
    later.runtime.id = "playback-test";
    later.setVisibility("visible");
    later.navigate("/video/456");
    player.style.opacity = "0.9";
    await flushMutations();
    assert.equal(later.deliveries, deliveries);
    assert.equal(later.timers.size, 0);
    assert.equal(later.reloads, 0);
});

test("caps reloads at 3 per route within 2 minutes and resets after the window expires", (t) => {
    const route = `/live/${CHANNEL_A}`;
    let persisted = null;
    let clock = 1_000_000;

    for (let attempt = 1; attempt <= 3; attempt++) {
        const h = setup(t, { route, initialStorage: persisted, startClock: clock });
        h.tick(2000);
        assert.equal(h.reloads, 1);
        clock += 10_000;
        persisted = JSON.parse(h.store.get(STORAGE_KEY));
    }

    const fourth = setup(t, { route, initialStorage: persisted, startClock: clock });
    assert.equal(fourth.timers.size, 0, "4th reload within 2 minutes must be suppressed");
    assert.equal(fourth.reloads, 0);

    const otherRoute = setup(t, { route: `/live/${CHANNEL_B}`, initialStorage: persisted, startClock: clock });
    otherRoute.tick(2000);
    assert.equal(otherRoute.reloads, 1, "separate route keeps its own retry budget");

    const afterWindow = setup(t, { route, initialStorage: persisted, startClock: clock + 125_000 });
    afterWindow.tick(2000);
    assert.equal(afterWindow.reloads, 1, "expired attempts allow recovery again");
});

test("sessionStorage failure fails safe without reloading", (t) => {
    const readFail = setup(t, { throwOnStorageGet: true });
    assert.equal(readFail.timers.size, 0);
    assert.equal(readFail.reloads, 0);

    const writeFail = setup(t, { throwOnStorageSet: true });
    writeFail.tick(2000);
    assert.equal(writeFail.reloads, 0);
});

test("defers reload while recording, hidden, offline, disabled, or navigating away", async (t) => {
    const rec = setup(t, { recording: true });
    assert.equal(rec.timers.size, 0);
    rec.setRecording(false);
    await flushMutations();
    rec.tick(2000);
    assert.equal(rec.reloads, 1);

    const hidden = setup(t, { visibilityState: "hidden" });
    assert.equal(hidden.timers.size, 0);
    hidden.setVisibility("visible");
    hidden.tick(2000);
    assert.equal(hidden.reloads, 1);

    const offline = setup(t, { onLine: false });
    assert.equal(offline.timers.size, 0);
    offline.setOnLine(true);
    offline.tick(2000);
    assert.equal(offline.reloads, 1);

    const disabled = setup(t, { enabled: false });
    assert.equal(disabled.timers.size, 0);
    disabled.setEnabled(true);
    assert.equal(disabled.timers.size, 1);
    disabled.setEnabled(false);
    assert.equal(disabled.timers.size, 0);

    const navigated = setup(t);
    assert.equal(navigated.timers.size, 1);
    navigated.navigate(`/live/${CHANNEL_B}`);
    assert.equal(navigated.timers.size, 1);
    navigated.navigate("/lives");
    assert.equal(navigated.timers.size, 0);

    const pageHide = setup(t);
    assert.equal(pageHide.timers.size, 1);
    pageHide.dom.window.dispatchEvent(new pageHide.dom.window.Event("pagehide"));
    assert.equal(pageHide.timers.size, 0);
    pageHide.dom.window.dispatchEvent(new pageHide.dom.window.Event("pageshow"));
    pageHide.tick(2000);
    assert.equal(pageHide.reloads, 1);
});
