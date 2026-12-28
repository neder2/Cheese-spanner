const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { waitForCondition } = require("./helpers/extension-page-fixture.js");
const { forwardSettingsStore } = require("./helpers/settings-store-emulation.js");
const repo = path.join(__dirname, "..");
const A = "a".repeat(32),
    B = "b".repeat(32),
    C = "c".repeat(32);
const key = (id) => `betterChzzkMultiviewDelay:${id}`;
const tick = () => new Promise((resolve) => setTimeout(resolve, 45));
const html =
    '<div id="sidebar"></div><div id="video-region"><div class="chzzk_player type_live"><div class="pzp-pc pzp-pc--controls"><video class="webplayer-internal-video"></video><div class="pzp-pc__bottom-buttons--right"><button class="pzp-pc__viewmode-button" aria-label="넓은 화면">넓은 화면</button></div></div></div></div><section id="native-info">원래 방송 제목과 상호작용</section><aside id="aside-chatting"><div class="chat-header"><h2>채팅</h2><div class="chat-fold"><button type="button" aria-label="채팅 접기">접기</button></div><div class="chat-menu"><button type="button" aria-haspopup="true" aria-label="더보기 메뉴">⋮</button></div></div><div id="native-chat" role="log">원래 채팅</div></aside>';

function setup(
    t,
    {
        local = {},
        savedSession,
        readFailure = false,
        writeFailure = false,
        sourcePending = false,
        enabled = true,
        withTheme = false,
    } = {}
) {
    const dom = new JSDOM(html, {
        url: `https://chzzk.naver.com/live/${A}`,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    const w = dom.window,
        storage = structuredClone(local),
        writes = [],
        requests = [],
        instances = [];
    // jsdom has no top layer. Model the API's connected/manual state here;
    // clipping, stacking and hit testing are checked separately in Chrome.
    const popovers = new Set();
    w.HTMLElement.prototype.togglePopover = function (force) {
        if (!this.isConnected || this.getAttribute("popover") !== "manual") throw new Error("Invalid popover");
        const open = force ?? !popovers.has(this);
        if (open) popovers.add(this);
        else popovers.delete(this);
        return open;
    };
    w.HTMLElement.prototype.hidePopover = function () {
        popovers.delete(this);
    };
    const qualityHandlers = new WeakMap();
    const addListener = w.EventTarget.prototype.addEventListener;
    w.EventTarget.prototype.addEventListener = function (type, handler, options) {
        if (type === "change" && this.tagName === "SELECT") qualityHandlers.set(this, handler);
        return addListener.call(this, type, handler, options);
    };
    const listeners = new Set();
    const optionListeners = new Set();
    const routeListeners = new Set();
    let featureOptions, pendingResolve;
    const configure = (patch) => {
        featureOptions = w.CheeseSpannerSettings.normalizeOptions({ ...featureOptions, ...patch });
        for (const listener of optionListeners) listener(featureOptions);
    };
    w.chrome = {
        runtime: { sendMessage: (message, callback) => forwardSettingsStore(w.chrome, message, callback) },
        storage: {
            onChanged: {
                addListener: (fn) => listeners.add(fn),
                removeListener: (fn) => listeners.delete(fn),
            },
            local: {
                get(keys, cb) {
                    queueMicrotask(() => {
                        if (readFailure) w.chrome.runtime.lastError = { message: "read failed" };
                        cb(
                            Object.fromEntries(
                                [keys]
                                    .flat()
                                    .filter((k) => k in storage)
                                    .map((k) => [k, storage[k]])
                            )
                        );
                        delete w.chrome.runtime.lastError;
                    });
                },
                set(value, cb) {
                    queueMicrotask(() => {
                        if (writeFailure) w.chrome.runtime.lastError = { message: "write failed" };
                        else {
                            Object.assign(storage, structuredClone(value));
                            writes.push(structuredClone(value));
                        }
                        cb();
                        delete w.chrome.runtime.lastError;
                    });
                },
            },
        },
    };
    const videoStates = new WeakMap();
    function media(video) {
        if (!videoStates.has(video))
            videoStates.set(video, {
                time: 100,
                ready: 4,
                duration: Infinity,
                start: 0,
                end: 120,
                src: "blob:original",
                paused: false,
                error: null,
            });
        return videoStates.get(video);
    }
    Object.defineProperties(w.HTMLMediaElement.prototype, {
        readyState: {
            get() {
                return media(this).ready;
            },
        },
        duration: {
            get() {
                return media(this).duration;
            },
        },
        paused: {
            get() {
                return media(this).paused;
            },
        },
        error: {
            get() {
                return media(this).error;
            },
        },
        seeking: {
            get() {
                return false;
            },
        },
        currentSrc: {
            get() {
                return media(this).src;
            },
        },
        seekable: {
            get() {
                const m = media(this);
                return { length: m.end > m.start ? 1 : 0, start: () => m.start, end: () => m.end };
            },
        },
        currentTime: {
            get() {
                return media(this).time;
            },
            set(value) {
                media(this).time = value;
                this.dispatchEvent(new w.Event("seeking"));
                queueMicrotask(() => this.dispatchEvent(new w.Event("seeked")));
            },
        },
    });
    w.HTMLMediaElement.prototype.play = function () {
        media(this).paused = false;
        return Promise.resolve();
    };
    w.HTMLMediaElement.prototype.pause = function () {
        media(this).paused = true;
    };
    w.HTMLMediaElement.prototype.load = function () {};
    const evalFile = (file) => w.eval(fs.readFileSync(path.join(repo, file), "utf8"));
    evalFile("shared/settings.js");
    for (const file of require("./helpers/data-scripts.js").dataScripts) evalFile(file);
    evalFile("shared/chatMultiview.js");
    evalFile("content.js");
    // The manifest loads the shared in-page theme right after content.js; most tests leave it out on purpose,
    // so the feature must also work when the optional ensureUiTheme request is missing.
    if (withTheme) evalFile("shared/uiTheme.js");
    featureOptions = w.CheeseSpannerSettings.normalizeOptions({ liveMultiviewEnabled: enabled });
    Object.assign(w.CheeseSpanner.utils, {
        bindFeatureOptions(fn) {
            optionListeners.add(fn);
            fn(featureOptions);
        },
        startPageChangeDetection(fn) {
            routeListeners.add(fn);
            return () => routeListeners.delete(fn);
        },
        fetchJson(url, options) {
            const id = url.match(/channels\/([^/]+)/)[1];
            requests.push({ id, signal: options.signal });
            const response = {
                content: {
                    status: "OPEN",
                    liveId: 1,
                    liveTitle: "실측 형식 회귀 방송",
                    channel: { channelId: id, channelName: `채널 ${id[0]}` },
                    livePlaybackJson: JSON.stringify({
                        media: [{ mediaId: "LLHLS", path: "https://nvelop-livecloud.pstatic.net/test.m3u8" }],
                    }),
                },
            };
            if (sourcePending && id === B)
                return new Promise((resolve) => {
                    pendingResolve = () => resolve(response);
                });
            return Promise.resolve(response);
        },
    });
    class Hls {
        static Events = { MANIFEST_PARSED: "parsed", LEVEL_UPDATED: "level", ERROR: "error", FRAG_LOADED: "fragment" };
        static isSupported() {
            return true;
        }
        constructor(config) {
            this.config = config;
            this.levels = [{ height: 360 }, { height: 720 }, { height: 1080 }];
            this.events = {};
            this.targetLatency = 3;
            this.liveSyncPosition = 117;
            this.latestLevelDetails = {
                live: true,
                edge: 120,
                age: 0,
                advancedDateTime: Date.now(),
                targetduration: 2,
            };
            instances.push(this);
        }
        on(event, fn) {
            this.events[event] = fn;
        }
        attachMedia(video) {
            this.video = video;
        }
        loadSource() {
            queueMicrotask(() => {
                this.events.parsed?.();
                this.events.level?.();
                this.video.dispatchEvent(new w.Event("loadedmetadata"));
            });
        }
        destroy() {
            this.destroyed = true;
        }
        stopLoad() {
            this.stopped = true;
        }
    }
    w.Hls = Hls;
    if (savedSession) w.sessionStorage.setItem("betterChzzkMultiviewSession", JSON.stringify(savedSession));
    evalFile("shared/liveTiming.js");
    evalFile("shared/volumeControls.js");
    evalFile("features/liveMultiview/model.js");
    for (const name of ["view", "playback", "layoutControls", "settingsPanel"])
        evalFile(`features/liveMultiview/${name}.js`);
    // jsdom cannot produce trusted browser input. Invoke the real handler with a
    // trusted event stand-in only for explicit user-action tests; DOM .click()
    // remains synthetic so the security regression below exercises rejection.
    const runtimeSource = fs.readFileSync(path.join(repo, "features/liveMultiview/runtime.js"), "utf8");
    const runtimeEnd = runtimeSource.lastIndexOf("})();");
    w.eval(`${runtimeSource.slice(0, runtimeEnd)}window.__multiviewClick = onClick;${runtimeSource.slice(runtimeEnd)}`);
    const trustedClick = (node) =>
        w.__multiviewClick({ target: node, isTrusted: true, detail: 1, preventDefault() {}, stopPropagation() {} });
    t.after(() => {
        configure({
            liveMultiviewEnabled: false,
            volumeWheelEnabled: false,
            chatToolsModeratorBoxEnabled: false,
            chatToolsShowBlindEnabled: false,
        });
        dom.window.close();
    });
    const click = (action, id) => {
        const node = w.document.querySelector(`[data-action="${action}"]${id ? `[data-channel="${id}"]` : ""}`);
        assert.ok(node, `missing ${action}`);
        if (["delay", "reset-delay", "apply-delay"].includes(action)) trustedClick(node);
        else node.click();
    };
    async function start() {
        w.document.getElementById("cheese-spanner-multiview-launcher")?.click();
        await tick();
    }
    async function add(id, { keepPanelOpen = false } = {}) {
        if (w.document.querySelector(".bcmv-panel")?.hidden) click("controls");
        if (!w.document.querySelector('input[name="liveUrl"]')) {
            if (!w.document.querySelector('[data-action="add"]')) click("controls");
            click("add");
        }
        w.document.querySelector('[data-bcmv-add-tab="search"]').click();
        w.document.querySelector('input[name="liveUrl"]').value = `https://chzzk.naver.com/live/${id}`;
        w.document
            .querySelector(".bcmv-panel form")
            .dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
        await tick();
        // Existing playback fixtures continue with the settings dismissed; panel tests keep it open explicitly.
        if (
            !keepPanelOpen &&
            !w.document.querySelector(".bcmv-panel").hidden &&
            w.document.querySelector('[data-action="add"]').getAttribute("aria-expanded") === "false"
        )
            click("close-panel");
    }
    return {
        dom,
        w,
        storage,
        writes,
        requests,
        instances,
        media,
        start,
        add,
        click,
        trustedClick,
        selectQuality(height, trusted = true) {
            const select = w.document.querySelector(".bcmv-quality select");
            select.value = String(height);
            qualityHandlers.get(select)({ isTrusted: trusted });
            return select;
        },
        evalFile,
        setOptions: configure,
        configure: (value) => configure({ liveMultiviewEnabled: value }),
        navigate(id) {
            w.history.pushState({}, "", `/live/${id}`);
            for (const listener of routeListeners) listener();
        },
        resolve: () => pendingResolve?.(),
        emitStorage: (id, value) => listeners.forEach((fn) => fn({ [key(id)]: { newValue: value } }, "local")),
        storageListenerCount: () => listeners.size,
        popovers,
    };
}

test("multiview no longer publishes the removed low latency preference bridge", async (t) => {
    const h = setup(t, { local: { [key(A)]: { version: 1, delaySeconds: 4 } } });
    const video = h.w.document.querySelector("video");
    await h.start();
    assert.equal(video.hasAttribute("data-bcmv-main-delay"), false);
    h.emitStorage(A, { version: 1, delaySeconds: 0 });
    assert.equal(video.hasAttribute("data-bcmv-main-delay"), false);
    const replacement = h.w.document.createElement("video");
    replacement.className = "webplayer-internal-video";
    video.replaceWith(replacement);
    await tick();
    assert.equal(replacement.hasAttribute("data-bcmv-main-delay"), false);
    h.configure(false);
    assert.equal(video.hasAttribute("data-bcmv-main-delay"), false);
});

test("resource monitor observes auxiliary HLS bytes only while the player and session own them", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const hls = h.instances[0];
    h.evalFile("features/resourceMonitor/model.js");
    const monitor = h.w.CheeseSpanner.resourceMonitorModel.create(() => 0);
    const emit = () => hls.events.fragment("fragment", { payload: new ArrayBuffer(483) });
    emit();
    assert.equal(monitor.read().fragments.length, 0);
    monitor.resume();
    h.w.CheeseSpanner.resourceMetrics = monitor.hooks;
    const requests = h.requests.length;
    emit();
    assert.equal(monitor.read().fragments[0].name, "보조 1");
    assert.equal(monitor.read().fragments[0].bytes, 483);
    assert.equal(h.requests.length, requests);
    h.configure(false);
    emit();
    assert.equal(monitor.read().fragments[0].bytes, 483);
    delete h.w.CheeseSpanner.resourceMetrics;
});

test("multiview launcher inherits native fade timing as player controls toggle", (t) => {
    const { w } = setup(t);
    const style = w.document.createElement("style");
    style.textContent = ".pzp-button{transition:opacity .2s ease-in}";
    w.document.head.prepend(style);
    const launcher = w.document.getElementById("cheese-spanner-multiview-launcher");
    const player = launcher.closest(".pzp-pc");
    assert.equal(w.getComputedStyle(launcher).transition, "opacity .2s ease-in");
    player.classList.remove("pzp-pc--controls");
    assert.equal(w.getComputedStyle(launcher).opacity, "0");
    player.classList.add("pzp-pc--controls");
    assert.equal(w.getComputedStyle(launcher).opacity, "1");
    style.textContent = ".pzp-button{transition:opacity .3s linear}";
    assert.equal(w.getComputedStyle(launcher).transition, "opacity .3s linear");
});

test("launcher keyboard visibility follows the replacement native control root", async (t) => {
    const { w } = setup(t);
    const original = w.document.querySelector(".pzp-pc");
    const replacement = original.cloneNode(true);
    replacement.classList.remove("pzp-pc--controls");
    original.replaceWith(replacement);
    const launcher = () => replacement.querySelector("#cheese-spanner-multiview-launcher");
    await waitForCondition(() => launcher()?.getAttribute("aria-hidden") === "true");
    assert.equal(launcher().tabIndex, -1);
    replacement.classList.add("pzp-pc--controls");
    await waitForCondition(() => launcher()?.getAttribute("aria-hidden") === "false");
    assert.equal(launcher().tabIndex, 0);
});

async function waitForChatUi(predicate) {
    for (let attempt = 0; attempt < 30; attempt++) {
        if (predicate()) return;
        await tick();
    }
    assert.ok(predicate(), "chat controls did not settle");
}

function submitMultiviewSearch(h, value) {
    if (h.w.document.querySelector(".bcmv-panel")?.hidden) h.click("controls");
    if (!h.w.document.querySelector('input[name="liveUrl"]')) h.click("add");
    h.w.document.querySelector('[data-bcmv-add-tab="search"]').click();
    const input = h.w.document.querySelector('input[name="liveUrl"]');
    input.value = value;
    input.dispatchEvent(new h.w.Event("input", { bubbles: true }));
    input.form.dispatchEvent(new h.w.Event("submit", { bubbles: true, cancelable: true }));
    return input;
}

function channelSearchResponse(channels, next = null) {
    return { code: 200, content: { data: channels.map((channel) => ({ channel })), page: { next } } };
}

test("unified live panel keeps the list and layout visible while addition expands and collapses", async (t) => {
    const h = setup(t);
    await h.start();
    const d = h.w.document;
    const panel = d.querySelector(".bcmv-panel");
    const video = d.querySelector("video");
    const before = { time: video.currentTime, paused: video.paused, volume: video.volume, muted: video.muted };
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelector('[data-action="add"]').getAttribute("aria-expanded"), "false");
    assert.equal(panel.querySelector(".bcmv-add-section").hidden, true);
    assert.equal(panel.querySelectorAll(".bcmv-stream").length, 1);
    assert.ok(panel.querySelector('[data-action="free-layout"]'));
    const requests = h.requests.length;
    h.click("add");
    assert.equal(panel.querySelector(".bcmv-add-section").hidden, false);
    assert.equal(panel.querySelectorAll(".bcmv-stream").length, 1);
    assert.ok(panel.querySelector('[data-action="reset-layout"]'));
    assert.equal(d.activeElement, panel.querySelector('input[name="liveUrl"]'));
    assert.equal(h.requests.length, requests);
    panel.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(panel.hidden, false, "the first Escape only closes addition");
    assert.equal(panel.querySelector(".bcmv-add-section").hidden, true);
    assert.equal(d.activeElement, panel.querySelector('[data-action="add"]'));
    await h.add(B, { keepPanelOpen: true });
    assert.equal(panel.hidden, false, "successful addition leaves settings available");
    assert.equal(panel.querySelectorAll(".bcmv-stream").length, 2);
    assert.equal(panel.querySelector(".bcmv-add-section").hidden, true);
    assert.equal(d.activeElement, panel.querySelector('[data-action="add"]'));
    assert.equal(d.querySelector(".chzzk_player video"), video);
    assert.deepEqual(
        { time: video.currentTime, paused: video.paused, volume: video.volume, muted: video.muted },
        before
    );
});

test("live following tab loads only on demand, filters locally and adds through the muted playback flow", async (t) => {
    const h = setup(t);
    await h.start();
    const d = h.w.document;
    const fetchJson = h.w.CheeseSpanner.utils.fetchJson;
    const followingCalls = [];
    const row = (id, name, liveId, image = "") => ({
        channel: { channelId: id, channelName: name, channelImageUrl: image },
        liveInfo: { liveId, concurrentUserCount: 123 },
    });
    h.w.CheeseSpanner.utils.fetchJson = async (url, options) => {
        if (!url.includes("/following-lives")) return fetchJson(url, options);
        followingCalls.push({ url, signal: options.signal });
        return {
            code: 200,
            content: {
                followingList: [
                    row(A, "메인", 1),
                    row(B, "Alpha 방송", 2, "javascript:alert(1)"),
                    row(B, "중복", 2),
                    row(C, "다른 채널", 3, "https://nng-phinf.pstatic.net/profile.png"),
                    row("invalid", "잘못된 채널", 4),
                    row("d".repeat(32), "방송 확인 안 됨", null),
                    null,
                ],
            },
        };
    };
    h.click("add");
    assert.equal(followingCalls.length, 0);
    const following = d.querySelector('[data-bcmv-add-tab="following"]');
    const search = d.querySelector('[data-bcmv-add-tab="search"]');
    search.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await tick();
    assert.equal(d.activeElement, following);
    assert.equal(following.getAttribute("aria-selected"), "true");
    following.click();
    assert.equal(followingCalls.length, 1, "the selected tab does not reload itself");
    assert.equal(d.querySelectorAll(".bcmv-following-results button").length, 3);
    assert.equal(d.querySelector(`.bcmv-following-results button[data-channel="${A}"]`).disabled, true);
    assert.equal(d.querySelector(`.bcmv-following-results button[data-channel="${B}"] img`), null);
    const input = d.querySelector('[name="followingFilter"]');
    input.value = "alpha";
    input.dispatchEvent(new h.w.Event("input", { bubbles: true }));
    assert.equal(d.querySelectorAll(".bcmv-following-results button").length, 1);
    assert.equal(followingCalls.length, 1, "filtering makes no network request");
    const main = d.querySelector("video");
    const time = main.currentTime;
    d.querySelector(".bcmv-following-results button").click();
    await tick();
    assert.equal(h.instances.length, 1);
    assert.equal(h.instances[0].video.muted, true);
    assert.equal(main.currentTime, time);
    assert.equal(d.querySelector(".bcmv-panel").hidden, false);
    assert.equal(d.querySelector(".bcmv-add-section").hidden, true);
    assert.equal(d.querySelectorAll(".bcmv-stream").length, 2);
    h.click("add");
    await tick();
    assert.equal(followingCalls.length, 2, "reopening reads the current account's following list");
    assert.equal(d.querySelector(`.bcmv-following-results button[data-channel="${B}"]`).disabled, true);
});

test("live following tab distinguishes authentication, failure, empty and retry states", async (t) => {
    const h = setup(t);
    await h.start();
    let response = { code: 401 };
    h.w.CheeseSpanner.utils.fetchJson = async () => {
        if (response instanceof Error) throw response;
        return response;
    };
    h.click("add");
    const d = h.w.document;
    d.querySelector('[data-bcmv-add-tab="following"]').click();
    await tick();
    const status = d.querySelector(".bcmv-following-status");
    const refresh = d.querySelector('[data-action="refresh-following"]');
    assert.match(status.textContent, /로그인/);
    assert.equal(refresh.disabled, false);
    response = new Error("HTTP 403");
    refresh.click();
    await tick();
    assert.match(status.textContent, /로그인/);
    response = { code: 200, content: {} };
    refresh.click();
    await tick();
    assert.match(status.textContent, /불러오지 못/);
    response = { code: 200, content: { followingList: [] } };
    refresh.click();
    await tick();
    assert.match(status.textContent, /방송 중인.*없습니다/);
    assert.equal(refresh.disabled, false);
    assert.equal(status.parentElement.hasAttribute("aria-busy"), false);
});

test("leaving live addition cancels following requests and rejects late account results", async (t) => {
    for (const action of ["collapse", "search", "close", "disable", "route", "remount"]) {
        await t.test(action, async (t) => {
            const h = setup(t);
            await h.start();
            let finish, signal;
            const fetchJson = h.w.CheeseSpanner.utils.fetchJson;
            h.w.CheeseSpanner.utils.fetchJson = (url, options) => {
                if (!url.includes("/following-lives")) return fetchJson(url, options);
                signal = options.signal;
                return new Promise((resolve) => {
                    finish = resolve;
                });
            };
            h.click("add");
            const d = h.w.document;
            d.querySelector('[data-bcmv-add-tab="following"]').click();
            const requestSignal = signal;
            const finishRequest = finish;
            assert.equal(requestSignal.aborted, false);
            if (action === "collapse") h.click("add");
            if (action === "search") d.querySelector('[data-bcmv-add-tab="search"]').click();
            if (action === "close") h.click("close-panel");
            if (action === "disable") h.configure(false);
            if (action === "route") h.navigate(C);
            if (action === "remount") {
                const native = d.querySelector(".chzzk_player");
                native.replaceWith(native.cloneNode(true));
            }
            await tick();
            assert.equal(requestSignal.aborted, true);
            const instances = h.instances.length;
            finishRequest({
                code: 200,
                content: {
                    followingList: [
                        {
                            channel: { channelId: B, channelName: "늦은 팔로잉" },
                            liveInfo: { liveId: 2 },
                        },
                    ],
                },
            });
            await tick();
            assert.equal(d.querySelector(".bcmv-following-results .bcmv-search-result"), null);
            assert.equal(h.instances.length, instances, "late results cannot add another player");
            assert.equal(d.querySelector(`[data-bcmv-channel="${B}"]`), null);
        });
    }
});

test("nickname search shows profile, live state and viewer counts, and selection uses normal muted addition", async (t) => {
    const h = setup(t);
    await h.start();
    const calls = [];
    h.w.CheeseSpanner.utils.fetchJson = async (url, { signal }) => {
        calls.push({ url, signal });
        if (url.includes("/search/"))
            return channelSearchResponse([
                {
                    channelId: B,
                    channelName: "방송인 & 이름",
                    openLive: true,
                    channelImageUrl: "https://nng-phinf.pstatic.net/profile.png",
                },
                { channelId: C, channelName: "오프라인 방송인", openLive: false },
            ]);
        return { code: 200, content: { channel: { channelId: B }, status: "OPEN", concurrentUserCount: 1234 } };
    };
    submitMultiviewSearch(h, " 방송인 & 이름 ");
    await waitForChatUi(() => h.w.document.querySelector(".bcmv-search-detail")?.textContent.includes("1,234"));
    assert.equal(calls.length, 2, "one search and one live detail, no offline detail or profile API");
    const url = new URL(calls[0].url);
    assert.equal(url.searchParams.get("keyword"), "방송인 & 이름");
    assert.equal(url.searchParams.get("withFirstChannelContent"), "false");
    const rows = h.w.document.querySelectorAll(".bcmv-search-result");
    assert.equal(rows[0].textContent, "방송인 & 이름방송 중 · 시청자 1,234명");
    assert.equal(rows[1].textContent, "오프라인 방송인오프라인");
    assert.equal(rows[1].disabled, true);
    const image = rows[0].querySelector("img");
    assert.equal(image.alt, "");
    assert.equal(image.loading, "lazy");
    assert.equal(image.decoding, "async");
    assert.equal(image.referrerPolicy, "no-referrer");
    image.dispatchEvent(new h.w.Event("error"));
    assert.equal(rows[0].querySelector("img"), null);
    rows[1].click();
    assert.equal(h.instances.length, 0);
    rows[0].click();
    await tick();
    assert.equal(h.instances.length, 1);
    assert.equal(h.instances[0].video.muted, true);
    assert.equal(h.w.document.querySelector(".bcmv-panel").hidden, false);
    assert.equal(h.w.document.querySelector('[data-action="add"]').getAttribute("aria-expanded"), "false");
});

test("nickname search caps and deduplicates results, rejects malformed identities and keeps names as text", async (t) => {
    const h = setup(t);
    await h.start();
    let details = 0;
    const channels = [
        {
            channelId: B,
            channelName: "<img src=x onerror=alert(1)>",
            openLive: true,
            channelImageUrl: "javascript:alert(1)",
        },
        { channelId: B, channelName: "duplicate", openLive: true },
        { channelId: "invalid", channelName: "invalid", openLive: true },
        ...Array.from({ length: 20 }, (_, i) => ({
            channelId: i.toString(16).padStart(32, "0"),
            channelName: `결과 ${i}`,
            openLive: false,
        })),
    ];
    h.w.CheeseSpanner.utils.fetchJson = async (url) => {
        if (url.includes("/search/")) return channelSearchResponse(channels, { offset: 5 });
        details += 1;
        return { code: 200, content: { channel: { channelId: B }, status: "OPEN", concurrentUserCount: 0 } };
    };
    submitMultiviewSearch(h, "이름");
    await waitForChatUi(() => h.w.document.querySelector(".bcmv-search-detail")?.textContent.includes("0명"));
    assert.equal(details, 1);
    assert.equal(h.w.document.querySelectorAll(".bcmv-search-result").length, 3);
    assert.equal(h.w.document.querySelector(".bcmv-search-name").textContent, channels[0].channelName);
    assert.equal(h.w.document.querySelector(".bcmv-search-results img"), null);
    assert.match(h.w.document.querySelector("[data-bcmv-notice]").textContent, /상위 5개/);
});

test("nickname search requests only five matches and orders them by follower count without showing it", async (t) => {
    const h = setup(t);
    await h.start();
    h.w.CheeseSpanner.utils.fetchJson = async (url) => {
        assert.equal(new URL(url).searchParams.get("size"), "5");
        return channelSearchResponse(
            [300, 800, 0, 1500, 100].map((followerCount, i) => ({
                channelId: i.toString(16).padStart(32, "0"),
                channelName: `방송인 ${i}`,
                openLive: false,
                followerCount,
            })),
            { offset: 5 }
        );
    };
    submitMultiviewSearch(h, "방송인");
    await waitForChatUi(() => h.w.document.querySelectorAll(".bcmv-search-result").length === 5);
    assert.deepEqual(
        Array.from(h.w.document.querySelectorAll(".bcmv-search-name"), (node) => node.textContent),
        ["방송인 3", "방송인 1", "방송인 0", "방송인 4", "방송인 2"]
    );
    assert.doesNotMatch(h.w.document.querySelector(".bcmv-search-results").textContent, /팔로워|1500|1,500/);
});

test("search errors remain retryable and optional viewer lookup failure preserves observed live results", async (t) => {
    const h = setup(t);
    await h.start();
    h.w.CheeseSpanner.utils.fetchJson = async () => {
        throw new Error("network unavailable");
    };
    submitMultiviewSearch(h, "이름");
    await waitForChatUi(() => h.w.document.querySelector("[data-bcmv-notice]").textContent.includes("검색 실패"));
    assert.equal(h.w.document.querySelector('[data-action="submit-add"]').disabled, false);
    h.w.CheeseSpanner.utils.fetchJson = async () => channelSearchResponse([]);
    submitMultiviewSearch(h, "없는 이름");
    await waitForChatUi(() => h.w.document.querySelector("[data-bcmv-notice]").textContent === "검색 결과 없음.");
    h.w.CheeseSpanner.utils.fetchJson = async (url) => {
        if (url.includes("/search/"))
            return channelSearchResponse([{ channelId: B, channelName: "방송인", openLive: true }]);
        throw new Error("viewer count unavailable");
    };
    submitMultiviewSearch(h, "방송인");
    await waitForChatUi(() => h.w.document.querySelector(".bcmv-search-detail")?.textContent.includes("확인 불가"));
    assert.equal(h.w.document.querySelector(".bcmv-search-result").disabled, false);
    assert.match(h.w.document.querySelector(".bcmv-search-detail").textContent, /^방송 중/);
    h.click("close-panel");
    h.click("controls");
    h.click("add");
    assert.equal(h.w.document.querySelector("[data-bcmv-notice]").textContent, "");
    assert.equal(h.w.document.querySelector(".bcmv-search-result"), null);
});

test("search rejects stale responses, cancels on edit and does not duplicate a pending submission", async (t) => {
    const h = setup(t);
    await h.start();
    const pending = [];
    h.w.CheeseSpanner.utils.fetchJson = (url, { signal }) =>
        new Promise((resolve) => pending.push({ signal, resolve }));
    const input = submitMultiviewSearch(h, "첫 이름");
    input.form.dispatchEvent(new h.w.Event("submit", { bubbles: true, cancelable: true }));
    assert.equal(pending.length, 1);
    submitMultiviewSearch(h, "두 번째 이름");
    assert.equal(pending[0].signal.aborted, true);
    pending[1].resolve(channelSearchResponse([{ channelId: C, channelName: "새 결과", openLive: false }]));
    await waitForChatUi(() => h.w.document.querySelector(".bcmv-search-name")?.textContent === "새 결과");
    pending[0].resolve(channelSearchResponse([{ channelId: B, channelName: "오래된 결과", openLive: true }]));
    await tick();
    assert.equal(h.w.document.querySelector(".bcmv-search-name").textContent, "새 결과");
    assert.equal(pending.length, 2, "stale search cannot start detail lookups");
});

test("search and viewer lookups cancel when closing, disabling, navigating or remounting", async (t) => {
    for (const mode of ["close", "disable", "route", "remount"]) {
        await t.test(mode, async (t) => {
            const h = setup(t);
            await h.start();
            const pending = [];
            h.w.CheeseSpanner.utils.fetchJson = async (url, { signal }) => {
                if (url.includes("/search/"))
                    return channelSearchResponse([{ channelId: B, channelName: "방송인", openLive: true }]);
                return new Promise((resolve) => pending.push({ signal, resolve }));
            };
            submitMultiviewSearch(h, "방송인");
            await waitForChatUi(() => pending.length === 1);
            if (mode === "close") h.click("close-panel");
            if (mode === "disable") h.configure(false);
            if (mode === "route") h.navigate(C);
            if (mode === "remount") {
                const native = h.w.document.querySelector(".chzzk_player.type_live");
                native.replaceWith(native.cloneNode(true));
            }
            await waitForChatUi(() => pending[0].signal.aborted);
            pending[0].resolve({
                code: 200,
                content: { channel: { channelId: B }, status: "OPEN", concurrentUserCount: 999 },
            });
            await tick();
            assert.equal(h.w.document.querySelector(".bcmv-search-detail"), null);
        });
    }
});

test("search disables already added and ended broadcasts and preserves the six-channel limit", async (t) => {
    const h = setup(t);
    await h.start();
    h.w.CheeseSpanner.utils.fetchJson = async (url) =>
        url.includes("/search/")
            ? channelSearchResponse([
                  { channelId: A, channelName: "메인", openLive: true },
                  { channelId: B, channelName: "종료됨", openLive: true },
              ])
            : { code: 200, content: null };
    submitMultiviewSearch(h, "이름");
    await waitForChatUi(() => h.w.document.querySelectorAll(".bcmv-search-result:disabled").length === 2);
    await waitForChatUi(() => !h.w.document.querySelector('[data-action="submit-add"]').disabled);
    assert.match(h.w.document.querySelectorAll(".bcmv-search-result")[1].textContent, /오프라인/);
    for (const id of [B, C, "d".repeat(32), "e".repeat(32), "f".repeat(32)]) await h.add(id);
    h.click("controls");
    h.click("add");
    h.w.CheeseSpanner.utils.fetchJson = async (url) =>
        url.includes("/search/")
            ? channelSearchResponse([{ channelId: "1".repeat(32), channelName: "일곱 번째", openLive: true }])
            : {
                  code: 200,
                  content: { channel: { channelId: "1".repeat(32) }, status: "OPEN", concurrentUserCount: 1 },
              };
    submitMultiviewSearch(h, "일곱 번째");
    await waitForChatUi(() => h.w.document.querySelector(".bcmv-search-result"));
    const row = h.w.document.querySelector(".bcmv-search-result");
    assert.equal(row.disabled, true);
    assert.match(row.title, /최대 6개/);
    row.click();
    assert.equal(h.instances.length, 5);
});

test("multiview delay ignores DOM authority changes and rejects synthetic or forged controls", async (t) => {
    const h = setup(t, { local: { [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 4 } } });
    await h.start();
    await h.add(B);
    const original = h.w.document.querySelector(`[data-channel="${B}"][data-delta="0.1"]`);
    assert.ok(original);
    const beforeWrites = h.writes.length;
    original.click();
    await tick();
    assert.equal(h.writes.length, beforeWrites, "synthetic clicks cannot write extension delay settings");
    original.dataset.delta = "1e308";
    original.dataset.channel = A;
    original.dataset.action = "reset-delay";
    h.trustedClick(original);
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 4.1, "trusted input uses the original channel and 0.1 increment");
    assert.equal(h.storage[key(A)], undefined);
    const forged = original.cloneNode(true);
    forged.dataset.channel = B;
    forged.dataset.action = "delay";
    original.parentElement.append(forged);
    const afterWrites = h.writes.length;
    h.trustedClick(forged);
    await tick();
    assert.equal(h.writes.length, afterWrites, "cloned controls have no internal authority");
    const model = h.w.CheeseSpanner.multiviewModel;
    for (const delay of [1e308, Number.MAX_VALUE, Infinity, NaN]) {
        assert.equal(model.validDelay(delay), false);
        assert.equal(model.readDelay({ version: 2, basis: "live-edge-clock", delaySeconds: delay }), 0);
    }
});

test("chat settings stays beside the native menu with collection off and replaces the channel-name opener", async (t) => {
    const h = setup(t);
    const d = h.w.document,
        menu = d.querySelector(".chat-menu button"),
        nativeParent = menu.parentElement;
    d.querySelector("#aside-chatting").getBoundingClientRect = () => ({
        left: 700,
        top: 60,
        right: 1024,
        bottom: 720,
        width: 324,
        height: 660,
    });
    d.querySelector(".chat-header").getBoundingClientRect = () => ({
        left: 700,
        top: 60,
        right: 1024,
        bottom: 104,
        width: 324,
        height: 44,
    });
    assert.equal(d.querySelector("#cheese-spanner-multiview-chat-settings"), null);
    await h.start();
    await h.add(B);
    const settings = d.querySelector("#cheese-spanner-multiview-chat-settings");
    const group = d.querySelector("[data-bcmv-chat-actions]");
    assert.ok(settings);
    assert.equal(group.parentElement, nativeParent);
    assert.deepEqual([...group.children], [settings, menu]);
    assert.equal(settings.getAttribute("aria-label"), "멀티뷰 설정");
    assert.equal(settings.getAttribute("aria-haspopup"), "dialog");
    const name = d.querySelector(".bcmv-name");
    assert.equal(name.tagName, "SPAN");
    assert.equal(name.hasAttribute("data-action"), false);
    name.click();
    assert.equal(d.querySelector(".bcmv-panel").hidden, true);
    settings.click();
    assert.equal(settings.getAttribute("aria-expanded"), "true");
    assert.equal(d.querySelector(".bcmv-panel").hidden, false);
    assert.equal(d.querySelector(".bcmv-panel").style.top, "112px", "the popup keeps its header opener exposed");
    settings.dispatchEvent(new h.w.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    assert.equal(d.querySelector(".bcmv-panel").hidden, false, "outside-close must not race the toggle click");
    settings.click();
    assert.equal(settings.getAttribute("aria-expanded"), "false");
    assert.equal(d.querySelector(".bcmv-panel").hidden, true);
    settings.click();
    h.click("close-panel");
    assert.equal(d.activeElement, settings);
    let nativeClicks = 0;
    menu.addEventListener("click", () => nativeClicks++);
    menu.click();
    assert.equal(nativeClicks, 1);
    d.querySelector("#cheese-spanner-multiview-launcher").click();
    assert.equal(d.querySelector("#cheese-spanner-multiview-chat-settings"), null);
    assert.equal(d.querySelector("[data-bcmv-chat-actions]"), null);
    assert.equal(menu.parentElement, nativeParent);
    settings.click();
    assert.equal(d.querySelector(".bcmv-panel"), null, "a removed opener cannot reopen settings");
});

test("chat settings cooperates with the real collection feature in either enable order", async (t) => {
    for (const collectionFirst of [false, true]) {
        const h = setup(t),
            d = h.w.document;
        h.setOptions({ chatToolsShowBlindEnabled: false, chatToolsModeratorBoxEnabled: true });
        for (const name of ["parser", "messageStore", "panel"]) h.evalFile(`features/chatTools/${name}.js`);
        if (collectionFirst) h.evalFile("features/chatTools.js");
        await h.start();
        await h.add(B);
        if (!collectionFirst) h.evalFile("features/chatTools.js");
        await waitForChatUi(() => d.querySelector("[data-bcct-moderator-trigger]"));
        await tick();
        const settings = d.querySelector("#cheese-spanner-multiview-chat-settings");
        const group = d.querySelector("[data-bcmv-chat-actions]"),
            menu = d.querySelector('.chat-menu button[aria-label="더보기 메뉴"]');
        const collection = d.querySelector("[data-bcct-moderator-trigger]");
        assert.equal(settings.nextElementSibling, collection.parentElement);
        assert.equal(collection.nextElementSibling, menu);
        assert.equal(group.parentElement.className, "chat-menu");
        assert.equal(group.querySelectorAll("#cheese-spanner-multiview-chat-settings").length, 1);
        collection.click();
        assert.equal(collection.getAttribute("aria-expanded"), "true");
        assert.equal(d.querySelector(".bcmv-panel").hidden, true);
        const requests = h.requests.length;
        for (let i = 0; i < 8; i++) collection.querySelector(".bcct-moderator-trigger__count").textContent = String(i);
        await tick();
        assert.equal(d.querySelector("[data-bcmv-chat-actions]"), group);
        assert.equal(h.requests.length, requests);
        h.setOptions({ chatToolsModeratorBoxEnabled: false });
        await waitForChatUi(() => !d.querySelector("[data-bcct-moderator-trigger]"));
        await tick();
        assert.deepEqual([...group.children], [settings, menu]);
        assert.equal(d.querySelector("[data-bcmv-chat-actions]"), group);
        settings.click();
        assert.equal(d.querySelector(".bcmv-panel").hidden, false);
        h.setOptions({ chatToolsModeratorBoxEnabled: true });
        await waitForChatUi(() => d.querySelector("[data-bcct-moderator-trigger]"));
        await tick();
        const restored = d.querySelector("[data-bcct-moderator-trigger]");
        assert.equal(settings.nextElementSibling, restored.parentElement);
        assert.equal(restored.nextElementSibling, menu);
        h.configure(false);
        assert.equal(d.querySelector("[data-bcmv-chat-actions]"), null);
        assert.equal(restored.parentElement.parentElement.className, "chat-menu");
        assert.equal(restored.nextElementSibling, menu);
        h.setOptions({ chatToolsModeratorBoxEnabled: false });
        await waitForChatUi(() => !d.querySelector("[data-bcct-moderator-trigger]"));
        assert.equal(menu.parentElement.className, "chat-menu");
    }
});

test("chat settings waits for the native header and repairs cloned headers without touching the log or streams", async (t) => {
    const h = setup(t),
        d = h.w.document;
    const chat = d.querySelector("#aside-chatting"),
        header = d.querySelector(".chat-header");
    header.remove();
    d.querySelector("#native-chat").insertAdjacentHTML(
        "beforeend",
        '<div class="pinned"><h2>공지</h2><button aria-label="더보기 메뉴">⋮</button></div>'
    );
    await h.start();
    await h.add(B);
    assert.equal(d.querySelector("#cheese-spanner-multiview-chat-settings"), null);
    chat.prepend(header);
    await waitForChatUi(() => d.querySelector("#cheese-spanner-multiview-chat-settings"));
    const oldButton = d.querySelector("#cheese-spanner-multiview-chat-settings");
    const log = d.querySelector("#native-chat"),
        children = [...log.childNodes],
        videos = [...d.querySelectorAll("video")];
    oldButton.click();
    header.replaceWith(header.cloneNode(true));
    await waitForChatUi(
        () =>
            d.querySelector("#cheese-spanner-multiview-chat-settings") !== oldButton && oldButton.parentElement === null
    );
    assert.equal(d.querySelectorAll("#cheese-spanner-multiview-chat-settings").length, 1);
    assert.equal(d.querySelectorAll("[data-bcmv-chat-actions]").length, 1);
    assert.equal(d.querySelector("#cheese-spanner-multiview-chat-settings").getAttribute("aria-expanded"), "true");
    assert.deepEqual([...log.childNodes], children);
    assert.deepEqual([...d.querySelectorAll("video")], videos);
    h.click("close-panel");
    oldButton.click();
    assert.equal(d.querySelector(".bcmv-panel").hidden, true);
    h.navigate(C);
    await tick();
    assert.equal(d.querySelectorAll("#cheese-spanner-multiview-chat-settings").length, 1);
    h.navigate("");
    assert.equal(d.querySelector("#cheese-spanner-multiview-chat-settings"), null);
    assert.equal(d.querySelector("[data-bcmv-chat-actions]"), null);
});

test("multiview controls overlay videos without reserving toolbar or title space", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        style = (selector) => h.w.getComputedStyle(d.querySelector(selector)),
        native = d.querySelector("[data-bcmv-native]"),
        video = d.querySelector("[data-bcmv-video]");
    assert.equal(d.querySelector(".bcmv-toolbar"), null);
    assert.equal(style(".bcmv-grid").inset, "0px");
    assert.equal(d.querySelector("[data-bcmv-host]").style.getPropertyValue("--bcmv-main-top"), "0%");
    assert.equal(style("[data-bcmv-video]").inset, "0px");
    assert.equal(style("[data-bcmv-video]").height, "100%");
    assert.equal(d.querySelector('.bcmv-cell[data-main="1"] .bcmv-head'), null);
    assert.equal(d.querySelector(`[data-action="controls"][data-channel="${A}"]`), null);
    h.click("controls");
    assert.equal(d.querySelector(".bcmv-panel").hidden, false);
    h.click("reset-layout");
    h.click("close-panel");
    assert.equal(d.querySelector("[data-bcmv-native]"), native);
    assert.equal(d.querySelector("[data-bcmv-video]"), video);
    h.click("toggle-multiview");
    assert.equal(d.querySelector("#cheese-spanner-multiview"), null);
    assert.equal(d.querySelector('[data-bcmv-host="active"]'), null);
    assert.equal(native.parentElement.id, "video-region");
});

test("secondary bottom controls independently toggle playback, mute and volume", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document,
        cell = d.querySelector(`[data-bcmv-channel="${B}"]`),
        video = cell.querySelector("video"),
        other = d.querySelector(`[data-bcmv-channel="${C}"] video`),
        controls = cell.querySelector(".bcmv-controls"),
        slider = controls.querySelector('input[type="range"]');
    assert.ok(cell.querySelector(".bcmv-head .bcmv-name"));
    assert.equal(cell.querySelector('.bcmv-head [data-action="controls"]'), null);
    assert.equal(d.querySelector('.bcmv-cell[data-main="1"] .bcmv-controls'), null);
    assert.equal(controls.querySelector('[data-action="controls"]'), null);
    const fastForward = controls.querySelector('[data-action="reset-delay"]');
    assert.equal(fastForward.previousElementSibling.dataset.action, "toggle-play");
    assert.equal(fastForward.nextElementSibling.dataset.action, "mute");
    assert.equal(fastForward.getAttribute("aria-label"), "빨리 감기");
    const before = h.storage[key(B)]?.delaySeconds ?? 0;
    h.trustedClick(controls.querySelector('[data-delta="0.1"]'));
    await tick();
    assert.ok(h.storage[key(B)].delaySeconds > before);
    const selected = h.storage[key(B)].delaySeconds;
    h.trustedClick(controls.querySelector('[data-delta="-0.1"]'));
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, Math.round((selected - 0.1) * 10) / 10);
    h.click("toggle-play", B);
    assert.equal(video.paused, true);
    assert.equal(other.paused, false);
    assert.equal(controls.querySelector('[data-action="toggle-play"]').getAttribute("aria-label"), "재생");
    h.click("toggle-play", B);
    await tick();
    assert.equal(video.paused, false);
    h.click("mute", B);
    assert.equal(video.muted, false);
    assert.equal(other.muted, true);
    const soundShape = () => controls.querySelector('[data-action="mute"] path').getAttribute("d");
    const lowVolumeIcon = soundShape();
    slider.value = "42";
    slider.dispatchEvent(new h.w.Event("input", { bubbles: true }));
    assert.equal(video.volume, 0.42);
    assert.equal(JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession")).channels[1].volume, 0.42);
    assert.equal(soundShape(), lowVolumeIcon);
    slider.value = "75";
    slider.dispatchEvent(new h.w.Event("input", { bubbles: true }));
    assert.notEqual(soundShape(), lowVolumeIcon, "higher volume displays the second native sound wave");
    slider.value = "42";
    slider.dispatchEvent(new h.w.Event("input", { bubbles: true }));
    assert.equal(soundShape(), lowVolumeIcon, "lowering volume restores the single-wave icon");
    slider.value = "0";
    slider.dispatchEvent(new h.w.Event("input", { bubbles: true }));
    assert.equal(controls.querySelector('[data-action="mute"]').getAttribute("aria-label"), "음소거 해제");
    h.click("mute", B);
    assert.equal(video.muted, false);
    assert.ok(video.volume > 0);
    h.click("controls");
    assert.equal(d.querySelectorAll('.bcmv-panel [data-action="delay"]').length, 4);
    assert.equal(d.querySelector('.bcmv-panel [data-action="main"]'), null);
    assert.equal(d.querySelectorAll(".bcmv-stream").length, 3);
});

test("secondary volume wheel follows the shared settings without also changing the main", async (t) => {
    const h = setup(t);
    h.evalFile("shared/volumeControls.js");
    h.evalFile("features/volumeWheelPage.js");
    h.evalFile("features/volumeWheel.js");
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document,
        cell = d.querySelector(`[data-bcmv-channel="${B}"]`);
    const video = cell.querySelector("video"),
        other = d.querySelector(`[data-bcmv-channel="${C}"] video`);
    const main = d.querySelector(".webplayer-internal-video"),
        mainVolume = d.createElement("button");
    main.getBoundingClientRect = () => ({ left: 0, right: 600, top: 0, bottom: 400, width: 600, height: 400 });
    mainVolume.className = "pzp-pc__volume-button";
    mainVolume.setAttribute("aria-label", "음소거");
    mainVolume.getBoundingClientRect = () => ({ left: 10, right: 46, top: 10, bottom: 46, width: 36, height: 36 });
    d.querySelector(".pzp-pc").append(mainVolume);
    const wheel = (node, deltaY, extra = {}) =>
        node.dispatchEvent(
            new h.w.WheelEvent("wheel", {
                bubbles: true,
                cancelable: true,
                deltaY,
                ...extra,
            })
        );
    const initialMain = [main.volume, main.muted],
        initialOther = [other.volume, other.muted];
    const mute = cell.querySelector('[data-action="mute"]'),
        slider = cell.querySelector('input[type="range"]');
    const requests = h.requests.length,
        instances = h.instances.length;
    assert.equal(wheel(mute.querySelector("path"), -120), false);
    await tick();
    assert.equal(video.volume, 0.05, "wheel up from mute starts at the default 5% step");
    assert.equal(video.muted, false);
    assert.deepEqual([main.volume, main.muted], initialMain);
    assert.deepEqual([other.volume, other.muted], initialOther);
    slider.focus();
    assert.equal(wheel(slider, -1, { deltaMode: 1 }), false);
    assert.equal(video.volume, 0.1);
    assert.equal(slider.value, "10", "a focused slider reflects wheel changes too");
    h.setOptions({ volumeWheelStep: 7 });
    wheel(mute, -120);
    assert.equal(video.volume, 0.17, "step changes apply without remounting");
    main.volume = 0.4;
    assert.equal(wheel(mainVolume, -120), false);
    await tick();
    assert.ok(
        Math.abs(main.volume - 0.47) < 1e-8,
        `the existing main handler follows the same setting (volume=${main.volume}, muted=${main.muted})`
    );
    wheel(mute, -120);
    await tick();
    assert.equal(video.volume, 0.24, "one event applies exactly once with MAIN world enabled");
    assert.ok(Math.abs(main.volume - 0.47) < 1e-8);
    assert.equal(wheel(mute, 0, { deltaX: -120 }), true);
    assert.equal(wheel(video, -120), true);
    assert.equal(wheel(cell.querySelector('[data-action="delay"]'), -120), true);
    assert.equal(video.volume, 0.24);
    h.setOptions({ volumeWheelEnabled: false });
    assert.equal(wheel(mute, -120), true);
    assert.equal(wheel(slider, -120), true);
    assert.equal(wheel(mainVolume, -120), true);
    assert.equal(video.volume, 0.24);
    h.setOptions({ volumeWheelEnabled: true, volumeWheelStep: 50 });
    wheel(mute, -120);
    wheel(mute, -120);
    assert.equal(video.volume, 1);
    wheel(slider, 120);
    wheel(slider, 120);
    assert.equal(video.volume, 0);
    assert.equal(video.muted, true);
    assert.equal(slider.value, "0");
    wheel(mute, -120);
    assert.equal(video.volume, 0.5);
    assert.equal(video.muted, false);
    assert.equal(slider.value, "50");
    const saved = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.equal(saved.channels.find((entry) => entry.id === B).volume, 0.5);
    assert.equal(saved.channels.find((entry) => entry.id === B).muted, false);
    assert.deepEqual([other.volume, other.muted], initialOther);
    assert.equal(cell.querySelector("video"), video);
    assert.equal(h.requests.length, requests);
    assert.equal(h.instances.length, instances);
    assert.equal(h.writes.length, 0, "volume changes never write channel delays");
});

test("secondary wheel audio survives remount and restore while detached controls stay inactive", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        video = d.querySelector("video[data-bcmv-video]");
    const oldMute = d.querySelector('.bcmv-controls [data-action="mute"]');
    const wheel = (node) =>
        node.dispatchEvent(new h.w.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }));
    wheel(oldMute);
    const native = d.querySelector(".chzzk_player");
    native.replaceWith(native.cloneNode(true));
    await tick();
    assert.equal(d.querySelector("video[data-bcmv-video]"), video);
    assert.equal(wheel(oldMute), true);
    assert.equal(video.volume, 0.05);
    const mute = d.querySelector('.bcmv-controls [data-action="mute"]');
    assert.equal(wheel(mute), false);
    assert.equal(video.volume, 0.1);
    const savedSession = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const restored = setup(t, { savedSession });
    await tick();
    const restoredVideo = restored.w.document.querySelector("video[data-bcmv-video]");
    assert.equal(restoredVideo.volume, 0.1);
    assert.equal(restoredVideo.muted, false);
    h.click("remove", B);
    assert.equal(wheel(mute), true);
    h.configure(false);
    assert.equal(wheel(mute), true);
    assert.equal(video.volume, 0.1);
});

test("moving secondary broadcasts transfers each occupied slot's sound only on drop", async (t) => {
    const D = "d".repeat(32);
    const savedSession = {
        version: 1,
        layoutVersion: 3,
        active: true,
        customLayout: true,
        channels: [
            { id: A, volume: 0.7, muted: false },
            { id: B, volume: 0.2, muted: true },
            { id: C, volume: 0.6, muted: false },
            { id: D, volume: 0.9, muted: true },
        ],
        dockTree: {
            axis: "columns",
            ratio: 0.6,
            a: A,
            b: {
                axis: "rows",
                ratio: 1 / 3,
                a: B,
                b: { axis: "rows", ratio: 0.5, a: C, b: D },
            },
        },
    };
    const local = { [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 4 } };
    const h = setup(t, { savedSession, local });
    await tick();
    const d = h.w.document,
        videos = [...d.querySelectorAll("video")];
    const media = (id) =>
        id === A ? d.querySelector(".webplayer-internal-video") : d.querySelector(`[data-bcmv-channel="${id}"] video`);
    const audio = () => [A, B, C, D].map((id) => [media(id).volume, media(id).muted]);
    const initial = audio(),
        requests = h.requests.length,
        initialSession = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    const pointer = (node, type, x) =>
        node.dispatchEvent(new h.w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x }));
    const target = d.querySelector(`[data-bcmv-channel="${D}"]`);
    pointer(media(B), "pointerdown", 0);
    pointer(target, "pointermove", 20);
    assert.deepEqual(audio(), initial, "preview leaves all sound unchanged");
    pointer(media(B), "pointercancel", 20);
    assert.deepEqual(audio(), initial);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), initialSession);
    pointer(media(B), "pointerdown", 0);
    pointer(target, "pointermove", 20);
    pointer(target, "pointerup", 20);
    await tick();
    assert.deepEqual(audio(), [
        [0.7, false],
        [0.9, true],
        [0.2, true],
        [0.6, false],
    ]);
    assert.deepEqual([...d.querySelectorAll("video")], videos);
    assert.equal(h.requests.length, requests);
    assert.equal(h.writes.length, 0);
    assert.deepEqual(h.storage, local);
    assert.equal(media(B).currentTime, 116, "delay remains with the channel");
    const saved = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const restored = setup(t, { savedSession: saved, local });
    await tick();
    const restoredVideo = restored.w.document.querySelector(`[data-bcmv-channel="${D}"] video`);
    assert.equal(restoredVideo.volume, 0.6);
    assert.equal(restoredVideo.muted, false);
    h.click("mute", D);
    assert.deepEqual([media(D).volume, media(D).muted], [0.6, true]);
});

test("edge drops exchange destination sound and a rejected main switch leaves sound alone", async (t) => {
    for (const side of ["left", "right", "top", "bottom"]) {
        const h = setup(t);
        await h.start();
        await h.add(B);
        await h.add(C);
        const d = h.w.document,
            host = d.querySelector("[data-bcmv-host]"),
            grid = d.querySelector(".bcmv-grid");
        const bounds = { left: 0, top: 0, width: 900, height: 506.25 };
        host.getBoundingClientRect = grid.getBoundingClientRect = () => bounds;
        const b = d.querySelector(`[data-bcmv-channel="${B}"] video`),
            c = d.querySelector(`[data-bcmv-channel="${C}"] video`);
        b.volume = 0.23;
        b.muted = true;
        c.volume = 0.61;
        c.muted = false;
        b.dispatchEvent(new h.w.Event("resize"));
        const point = (id, x, y) => {
            const cell = d.querySelector(`[data-bcmv-channel="${id}"]`);
            return [
                ((parseFloat(cell.style.left) + parseFloat(cell.style.width) * x) * bounds.width) / 100,
                ((parseFloat(cell.style.top) + parseFloat(cell.style.height) * y) * bounds.height) / 100,
            ];
        };
        const start = point(B, 0.5, 0.5),
            end = point(
                C,
                side === "left" ? 0.1 : side === "right" ? 0.9 : 0.5,
                side === "top" ? 0.1 : side === "bottom" ? 0.9 : 0.5
            );
        const pointer = (target, type, p) =>
            target.dispatchEvent(
                new h.w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: p[0], clientY: p[1] })
            );
        pointer(b, "pointerdown", start);
        pointer(h.w, "pointermove", end);
        assert.deepEqual([b.volume, b.muted, c.volume, c.muted], [0.23, true, 0.61, false]);
        pointer(h.w, "pointerup", end);
        assert.deepEqual([b.volume, b.muted, c.volume, c.muted], [0.61, false, 0.23, true], side);
        const main = d.querySelector(".webplayer-internal-video"),
            before = [main.volume, main.muted, b.volume, b.muted];
        const toMain = point(A, 0.5, 0.5);
        pointer(b, "pointerdown", point(B, 0.5, 0.5));
        pointer(h.w, "pointermove", toMain);
        pointer(h.w, "pointerup", toMain);
        assert.match(d.querySelector(".bcmv-banner").textContent, /페이지 내부 이동 불가/);
        assert.deepEqual([main.volume, main.muted, b.volume, b.muted], before);
    }
});

test("settings popup overlays chat with layout actions and independent secondary delay rows", async (t) => {
    const h = setup(t, {
        local: {
            [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 4 },
            [key(C)]: { version: 2, basis: "live-edge-clock", delaySeconds: 7 },
        },
    });
    await h.start();
    for (const id of [B, C, "d".repeat(32), "e".repeat(32), "f".repeat(32)]) await h.add(id);
    const d = h.w.document,
        chat = d.querySelector("#aside-chatting");
    chat.getBoundingClientRect = () => ({ left: 700, right: 1024, top: 60, bottom: 720, width: 324, height: 660 });
    const nativeChildren = [...chat.childNodes],
        videos = [...d.querySelectorAll("video")];
    h.click("controls");
    const panel = d.querySelector(".bcmv-panel");
    assert.equal(panel.parentElement, d.body, "the extension popup does not alter the native chat tree");
    assert.deepEqual([...chat.childNodes], nativeChildren);
    assert.equal(panel.getAttribute("role"), "dialog");
    assert.equal(panel.dataset.placement, "chat");
    assert.equal(panel.style.left, "708px");
    assert.equal(panel.style.top, "68px");
    assert.equal(panel.style.width, "308px", "the unified panel leaves an inset on both sides of chat");
    assert.ok(parseFloat(panel.style.maxHeight) < 660, "the popup leaves the lower chat visible");
    assert.deepEqual(
        [...panel.querySelectorAll(".bcmv-actions button")].map((b) => b.textContent),
        ["기본 배치", "보조 방송 정렬"]
    );
    assert.equal(panel.querySelector("input, [data-action='main'], [data-action='reset-delay']"), null);
    assert.equal(panel.querySelectorAll(".bcmv-stream").length, 6);
    assert.equal(panel.querySelectorAll(".bcmv-quality select").length, 5);
    assert.equal(panel.querySelector(".bcmv-stream").dataset.channel, A);
    assert.equal(panel.querySelector('.bcmv-stream[data-main="1"] [data-action="remove"]'), null);
    assert.equal(panel.querySelector('.bcmv-stream[data-main="1"] [data-bcmv-delay]'), null);
    assert.equal(panel.querySelector('.bcmv-stream[data-main="1"] [data-delta]'), null);
    assert.equal(panel.querySelectorAll('[data-action="delay"]').length, 10);
    const row = (id) => panel.querySelector(`.bcmv-stream[data-channel="${id}"]`);
    assert.match(row(B).querySelector("[data-bcmv-delay]").textContent, /4.0s/);
    assert.match(row(C).querySelector("[data-bcmv-delay]").textContent, /7.0s/);
    const removeB = row(B).querySelector('[data-action="remove"]');
    removeB.focus();
    h.emitStorage(C, { version: 2, basis: "live-edge-clock", delaySeconds: 9 });
    await tick();
    assert.equal(d.activeElement, removeB, "timing updates do not replace focused list controls");
    assert.match(row(B).querySelector("[data-bcmv-delay]").textContent, /4.0s/);
    assert.match(row(C).querySelector("[data-bcmv-delay]").textContent, /9.0s/);
    const other = videos[2],
        requests = h.requests.length;
    removeB.click();
    assert.equal(d.querySelector(".bcmv-panel"), panel);
    assert.equal(panel.hidden, false);
    assert.equal(row(B), null);
    assert.equal(h.instances[0].destroyed, true);
    assert.equal(d.querySelector(`[data-bcmv-channel="${C}"] video`), other);
    assert.equal(h.requests.length, requests);
    assert.equal(h.storage[key(B)].delaySeconds, 4);
    while (panel.querySelector('[data-action="remove"]')) panel.querySelector('[data-action="remove"]').click();
    assert.equal(panel.hidden, false);
    assert.match(panel.textContent, /추가한 서브 방송 없음/);
    assert.equal(panel.querySelector('[data-action="equalize-layout"]').disabled, true);
    assert.equal(d.querySelectorAll("video").length, 1);
    assert.equal(d.activeElement.getAttribute("aria-label"), "닫기");
    h.click("close-panel");
    assert.equal(panel.hidden, true);
});

test("popup delay buttons use 1s steps and cell buttons use 0.1s steps without losing row focus or dragging", async (t) => {
    const local = {
        [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 5 },
        [key(C)]: { version: 2, basis: "live-edge-clock", delaySeconds: 9 },
    };
    const h = setup(t, { local });
    await h.start();
    await h.add(B);
    await h.add(C);
    h.click("controls");
    const d = h.w.document,
        g = panelGestures(h);
    const controls = g.row(B).querySelectorAll('[data-action="delay"]');
    assert.deepEqual(
        [...controls].map((button) => button.textContent),
        ["−1s", "+1s"]
    );
    const [minus, plus] = controls;
    assert.equal(plus.type, "button");
    assert.equal(minus.getAttribute("aria-label"), "싱크 앞으로 1s");
    assert.equal(plus.getAttribute("aria-label"), "싱크 늦추기 1s");
    const videos = [...d.querySelectorAll("video")],
        mainTime = videos[0].currentTime;
    const requests = h.requests.length,
        before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    g.pointer("pointerdown", B, plus);
    g.pointer("pointermove", A);
    assert.equal(g.panel.dataset.listDragging, undefined);
    g.pointer("pointerup", A);
    assert.equal(d.activeElement?.classList.contains("bcmv-stream-move"), false);
    plus.focus();
    h.trustedClick(plus);
    h.trustedClick(plus);
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 7);
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"] video`).currentTime, 113);
    assert.match(g.row(B).querySelector("[data-bcmv-delay]").textContent, /7\.0s/);
    assert.equal(d.activeElement, plus);
    assert.equal(g.panel.hidden, false);
    assert.equal(h.storage[key(C)].delaySeconds, 9);
    assert.equal(videos[0].currentTime, mainTime);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
    h.trustedClick(minus);
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 6);
    h.trustedClick(d.querySelector(`[data-bcmv-channel="${B}"] [data-delta="-0.1"]`));
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 5.9);
    assert.match(g.row(B).querySelector("[data-bcmv-delay]").textContent, /5\.9s/);
    h.trustedClick(d.querySelector(`[data-bcmv-channel="${B}"] [data-delta="0.1"]`));
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 6);
    assert.equal(h.storage[key(C)].delaySeconds, 9);
    assert.deepEqual([...d.querySelectorAll("video")], videos);
    assert.equal(h.requests.length, requests);
    g.row(B).querySelector('[data-action="remove"]').click();
    h.trustedClick(plus);
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 6, "a removed row cannot adjust a stale player");
});

test("secondary list follows screen rows rather than insertion or split traversal order", async (t) => {
    const D = "d".repeat(32),
        E = "e".repeat(32);
    const branch = (axis, ratio, a, b) => ({ axis, ratio, a, b });
    const savedSession = {
        version: 1,
        layoutVersion: 3,
        active: true,
        customLayout: true,
        channels: [A, B, C, D, E].map((id, i) => ({ id, volume: (i + 1) / 10, muted: i > 0 })),
        dockTree: branch("rows", 0.5, A, branch("columns", 0.5, branch("rows", 0.5, D, B), branch("rows", 0.5, C, E))),
    };
    const local = { [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 4 } };
    const h = setup(t, { savedSession, local });
    await tick();
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]");
    host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600 });
    d.querySelector(".bcmv-grid").getBoundingClientRect = host.getBoundingClientRect;
    h.click("controls");
    const order = () => [...d.querySelectorAll(".bcmv-stream:not([data-main])")].map((row) => row.dataset.channel);
    assert.equal(d.querySelector(".bcmv-stream").dataset.channel, A);
    assert.deepEqual(order(), [D, C, B, E]);
    const videos = [...d.querySelectorAll("video")],
        audio = videos.map((v) => [v.volume, v.muted]);
    const requests = h.requests.length,
        writes = h.writes.length;
    const button = d.querySelector(`.bcmv-stream[data-channel="${B}"] [data-action="remove"]`);
    button.focus();
    const handle = d.querySelector('.bcmv-separator[data-path="rba"]');
    handle.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    assert.deepEqual(order(), [D, C, E, B], "an independently resized lower row follows its new height");
    assert.equal(d.activeElement, button, "reordering retains the focused channel action");
    const pointer = (target, type, y) =>
        target.dispatchEvent(
            new h.w.MouseEvent(type, {
                button: 0,
                clientX: 100,
                clientY: y,
                bubbles: true,
                cancelable: true,
            })
        );
    const beforeResize = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    pointer(handle, "pointerdown", 453);
    pointer(h.w, "pointermove", 360);
    assert.equal(d.querySelector(".bcmv-panel").hidden, true, "interacting outside closes the popup");
    assert.equal(
        h.w.sessionStorage.getItem("betterChzzkMultiviewSession"),
        beforeResize,
        "resize preview is not committed"
    );
    pointer(h.w, "pointercancel", 360);
    h.click("controls");
    assert.deepEqual(order(), [D, C, E, B], "cancel preserves the committed order");
    pointer(handle, "pointerdown", 453);
    pointer(h.w, "pointermove", 360);
    pointer(h.w, "pointerup", 360);
    h.click("controls");
    assert.deepEqual(order(), [D, C, B, E]);
    const saved = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.deepEqual(
        saved.channels.map((entry) => entry.id),
        [A, B, C, D, E],
        "main identity and add order are not rewritten"
    );
    assert.deepEqual([...d.querySelectorAll("video")], videos);
    assert.deepEqual(
        videos.map((v) => [v.volume, v.muted]),
        audio
    );
    assert.equal(h.requests.length, requests);
    assert.equal(h.writes.length, writes);
    assert.deepEqual(h.storage, local);
    assert.match(d.querySelector(`.bcmv-stream[data-channel="${B}"] [data-bcmv-delay]`).textContent, /4.0s/);
    const restored = setup(t, { savedSession: saved, local });
    await tick();
    restored.click("controls");
    assert.deepEqual(
        [...restored.w.document.querySelectorAll(".bcmv-stream:not([data-main])")].map((row) => row.dataset.channel),
        [D, C, B, E]
    );
    d.querySelector(`.bcmv-stream[data-channel="${B}"] [data-action="remove"]`).click();
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"]`), null);
    assert.deepEqual(order(), [D, C, E]);
});

function panelGestures(h) {
    const d = h.w.document,
        panel = d.querySelector(".bcmv-panel");
    const rows = () => [...panel.querySelectorAll(".bcmv-stream")];
    panel.getBoundingClientRect = () => ({ left: 100, top: 40, right: 420, bottom: 650, width: 320, height: 610 });
    for (const row of rows())
        row.getBoundingClientRect = () => {
            const top = 100 + rows().indexOf(row) * 75;
            return { left: 110, top, right: 410, bottom: top + 75, width: 300, height: 75 };
        };
    const row = (id) => panel.querySelector(`.bcmv-stream[data-channel="${id}"]`);
    const pointer = (type, id, target = h.w, pointerId = 7) => {
        const bounds = row(id)?.getBoundingClientRect();
        const event = new h.w.MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: bounds ? bounds.left + 100 : 500,
            clientY: bounds ? bounds.top + 35 : 680,
        });
        Object.defineProperty(event, "pointerId", { value: pointerId });
        target.dispatchEvent(event);
        return event;
    };
    const start = (id) => pointer("pointerdown", id, row(id).querySelector(".bcmv-stream-name"));
    const key = (value) =>
        d.activeElement.dispatchEvent(
            new h.w.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true })
        );
    return { panel, row, pointer, start, key, order: () => rows().map((row) => row.dataset.channel) };
}

test("settings list reorders spatial slots on drop while keeping geometry, audio positions and channel delays", async (t) => {
    const D = "d".repeat(32),
        E = "e".repeat(32);
    const branch = (axis, ratio, a, b) => ({ axis, ratio, a, b });
    const savedSession = {
        version: 1,
        layoutVersion: 3,
        active: true,
        customLayout: true,
        channels: [A, B, C, D, E].map((id, i) => ({ id, volume: (i + 1) / 10, muted: i !== 3 })),
        dockTree: branch("rows", 0.5, A, branch("columns", 0.5, branch("rows", 0.5, D, B), branch("rows", 0.5, C, E))),
    };
    const local = { [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 4 } };
    const h = setup(t, { savedSession, local });
    await tick();
    h.click("controls");
    const g = panelGestures(h),
        d = h.w.document;
    assert.deepEqual(g.order(), [A, D, C, B, E]);
    const videos = [...d.querySelectorAll("video")],
        audio = videos.map((v) => [v.volume, v.muted]);
    const before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession"),
        requests = h.requests.length;
    g.start(B);
    g.pointer("pointermove", D);
    assert.equal(g.row(D).dataset.drop, "before");
    assert.equal(g.row(B).dataset.moving, "1");
    assert.deepEqual(g.order(), [A, D, C, B, E], "preview does not mutate the committed list");
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
    assert.deepEqual(
        videos.map((v) => [v.volume, v.muted]),
        audio
    );
    g.pointer("pointerup", D);
    assert.deepEqual(g.order(), [A, B, D, C, E]);
    const saved = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const tree = h.w.CheeseSpanner.multiviewModel.treeLayout;
    assert.deepEqual(
        tree(saved.dockTree).cells.map((c) => c.rect),
        tree(savedSession.dockTree).cells.map((c) => c.rect)
    );
    assert.deepEqual([...d.querySelectorAll("video")], videos);
    assert.equal(h.requests.length, requests);
    assert.deepEqual(h.storage, local);
    assert.equal(h.writes.length, 0);
    const sound = (id) => {
        const v = d.querySelector(`[data-bcmv-channel="${id}"] video`);
        return [v.volume, v.muted];
    };
    assert.deepEqual(sound(B), [0.4, false]);
    assert.deepEqual(sound(D), [0.3, true]);
    assert.deepEqual(sound(C), [0.2, true]);
    assert.match(g.row(B).querySelector("[data-bcmv-delay]").textContent, /4.0s/);
    assert.equal(d.activeElement, g.row(B).querySelector(".bcmv-stream-move"));
    assert.equal(g.panel.hidden, false);
    g.start(B);
    g.pointer("pointermove", E);
    assert.equal(g.row(E).dataset.drop, "after");
    g.pointer("pointerup", E);
    assert.deepEqual(g.order(), [A, D, C, E, B]);
    const restored = setup(t, {
        savedSession: JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession")),
        local,
    });
    await tick();
    restored.click("controls");
    assert.deepEqual(panelGestures(restored).order(), g.order());
});

test("settings list promotes a secondary through the native router, restores its popup and rejects unavailable navigation", async (t) => {
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 9 } } });
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document,
        main = d.querySelector(".webplayer-internal-video"),
        sub = d.querySelector(`[data-bcmv-channel="${B}"] video`);
    main.volume = 0.8;
    main.muted = false;
    sub.volume = 0.15;
    sub.muted = true;
    h.click("controls");
    let g = panelGestures(h);
    const before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession"),
        time = main.currentTime;
    g.start(B);
    g.pointer("pointermove", A);
    assert.equal(g.row(A).dataset.drop, "swap");
    g.pointer("pointerup", A);
    assert.deepEqual(g.order(), [A, B, C]);
    assert.match(g.panel.textContent, /페이지 내부 이동 불가/);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
    assert.deepEqual([main.volume, main.muted, sub.volume, sub.muted], [0.8, false, 0.15, true]);
    const navigations = [];
    h.evalFile("features/routeBridgePage.js");
    d.querySelector("#sidebar").__reactFiber$list = {
        memoizedProps: {
            value: {
                basename: "/",
                navigator: {
                    push(value) {
                        navigations.push(value.pathname);
                        h.navigate(value.pathname.split("/").pop());
                    },
                    replace() {},
                    go() {},
                    createHref() {},
                },
            },
        },
    };
    g.start(B);
    g.pointer("pointermove", A);
    g.pointer("pointerup", A);
    await tick();
    g = panelGestures(h);
    assert.deepEqual(navigations, [`/live/${B}`]);
    assert.equal(g.panel.hidden, false);
    assert.equal(g.order()[0], B);
    assert.equal(g.row(A).dataset.main, undefined);
    assert.equal(d.activeElement, g.row(B).querySelector(".bcmv-stream-move"));
    assert.equal(main.currentTime, time, "B delay cannot touch the old main source");
    h.media(main).src = "blob:b";
    main.dispatchEvent(new h.w.Event("loadedmetadata"));
    await tick();
    assert.equal(main.currentTime, 111);
    assert.deepEqual([main.volume, main.muted], [0.8, false]);
    const demoted = d.querySelector(`[data-bcmv-channel="${A}"] video`);
    assert.deepEqual([demoted.volume, demoted.muted], [0.15, true]);
    assert.equal(h.storage[key(B)].delaySeconds, 9);
    // Dragging the main row to a secondary also exchanges main ownership.
    g.start(B);
    g.pointer("pointermove", A);
    g.pointer("pointerup", A);
    await tick();
    assert.deepEqual(navigations, [`/live/${B}`, `/live/${A}`]);
    assert.equal(panelGestures(h).order()[0], A);
});

test("settings list supports keyboard moves and cancels pointer gestures without committing", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document;
    h.click("controls");
    let g = panelGestures(h);
    g.row(C).querySelector(".bcmv-stream-move").focus();
    g.key(" ");
    g.key("ArrowUp");
    assert.equal(g.row(B).dataset.drop, "before");
    g.key("Enter");
    assert.deepEqual(g.order(), [A, C, B]);
    const before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    for (const cancel of ["pointercancel", "blur", "Escape", "outside", "contextmenu", "Tab"]) {
        g.start(B);
        g.pointer("pointermove", C);
        if (cancel === "pointercancel") g.pointer("pointercancel", C);
        else if (cancel === "blur") h.w.dispatchEvent(new h.w.Event("blur"));
        else if (cancel === "outside") g.pointer("pointermove", "missing");
        else if (cancel === "contextmenu")
            g.row(C).dispatchEvent(new h.w.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        else g.key(cancel);
        g.pointer("pointerup", cancel === "outside" ? "missing" : C);
        assert.deepEqual(g.order(), [A, C, B], cancel);
        assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before, cancel);
        assert.equal(g.panel.querySelector("[data-moving],[data-drop]"), null, cancel);
        assert.equal(g.panel.hidden, false, cancel);
    }
    g.start(B);
    g.pointer("pointermove", C, h.w, 99);
    g.pointer("pointerup", C, h.w, 99);
    assert.equal(g.panel.querySelector("[data-moving]"), null, "another pointer cannot start the preview");
    g.pointer("pointercancel", B);
    const remove = g.row(B).querySelector('[data-action="remove"]');
    g.pointer("pointerdown", B, remove);
    assert.equal(g.panel.dataset.listDragging, undefined);
    g.start(B);
    g.pointer("pointermove", C);
    h.configure(false);
    g.pointer("pointerup", C);
    assert.equal(d.querySelector(".bcmv-panel"), null);
    h.configure(true);
    await tick();
    h.click("controls");
    g = panelGestures(h);
    assert.deepEqual(g.order(), [A, C, B]);
    g.start(B);
    g.pointer("pointermove", C);
    const native = d.querySelector(".chzzk_player");
    native.replaceWith(native.cloneNode(true));
    await tick();
    g.pointer("pointerup", C);
    g = panelGestures(h);
    assert.deepEqual(g.order(), [A, C, B]);
    assert.equal(g.panel.querySelector("[data-moving]"), null);
    g.start(B);
    g.pointer("pointermove", C);
    h.navigate("not-a-channel");
    g.pointer("pointerup", C);
    assert.equal(d.querySelector(".bcmv-panel"), null);
});

test("settings list scrolls only during an active edge drag and cancels its animation on close", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    h.click("controls");
    const g = panelGestures(h),
        frames = new Map();
    let frameId = 0;
    h.w.requestAnimationFrame = (callback) => {
        frames.set(++frameId, callback);
        return frameId;
    };
    h.w.cancelAnimationFrame = (id) => frames.delete(id);
    g.panel.getBoundingClientRect = () => ({ left: 100, top: 40, right: 420, bottom: 260, width: 320, height: 220 });
    Object.defineProperties(g.panel, { clientHeight: { value: 220 }, scrollHeight: { value: 450 } });
    for (const [index, id] of [A, B, C].entries())
        g.row(id).getBoundingClientRect = () => {
            const top = 100 + index * 75 - g.panel.scrollTop;
            return { left: 110, top, right: 410, bottom: top + 75, width: 300, height: 75 };
        };
    g.panel.scrollTop = 100;
    const before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    g.start(B);
    const move = new h.w.MouseEvent("pointermove", { clientX: 200, clientY: 50, bubbles: true, cancelable: true });
    Object.defineProperty(move, "pointerId", { value: 7 });
    h.w.dispatchEvent(move);
    for (let step = 0; step < 3; step++) {
        const [id, callback] = frames.entries().next().value;
        frames.delete(id);
        callback(step * 16);
    }
    assert.equal(g.panel.scrollTop, 82);
    assert.equal(g.row(A).dataset.drop, "swap");
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
    assert.equal(frames.size, 1);
    h.click("close-panel");
    assert.equal(frames.size, 0);
    assert.equal(g.panel.hidden, true);
    g.pointer("pointerup", A);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
});

test("chat popup follows resize and remounts, closes accessibly, and cleans its observers", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]");
    host.getBoundingClientRect = () => ({ left: 0, right: 700, top: 60, bottom: 600, width: 700, height: 540 });
    const observers = [];
    h.w.ResizeObserver = class {
        targets = new Set();
        constructor(callback) {
            this.callback = callback;
            observers.push(this);
        }
        observe(target) {
            this.targets.add(target);
        }
        disconnect() {
            this.targets.clear();
        }
    };
    let chat = d.querySelector("#aside-chatting");
    const initialBounds = () => ({ left: 700, right: 1024, top: 60, bottom: 720, width: 324, height: 660 });
    chat.getBoundingClientRect = initialBounds;
    h.click("controls");
    let panel = d.querySelector(".bcmv-panel");
    assert.equal(d.activeElement.getAttribute("aria-label"), "방송 추가");
    assert.ok(observers.some((o) => o.targets.has(chat)));
    chat.getBoundingClientRect = () => ({ left: 760, right: 1024, top: 96, bottom: 720, width: 264, height: 624 });
    h.w.dispatchEvent(new h.w.Event("resize"));
    assert.equal(panel.style.left, "768px");
    assert.equal(panel.style.top, "104px");
    const oldChat = chat,
        replacement = chat.cloneNode(true);
    replacement.getBoundingClientRect = initialBounds;
    chat.replaceWith(replacement);
    chat = replacement;
    await tick();
    assert.equal(panel.style.top, "68px");
    assert.ok(observers.every((o) => !o.targets.has(oldChat)));
    assert.ok(observers.some((o) => o.targets.has(chat)));
    chat.remove();
    await tick();
    assert.equal(panel.dataset.placement, "player");
    assert.equal(panel.style.left, "332px");
    const native = d.querySelector(".chzzk_player"),
        video = d.querySelector("[data-bcmv-video]");
    native.replaceWith(native.cloneNode(true));
    await tick();
    assert.equal(d.querySelectorAll(".bcmv-panel").length, 1);
    panel = d.querySelector(".bcmv-panel");
    assert.equal(panel.hidden, false);
    assert.equal(d.querySelector("[data-bcmv-video]"), video);
    panel.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(panel.hidden, true);
    assert.equal(
        d.activeElement,
        d.querySelector("#cheese-spanner-multiview-launcher"),
        "closing without chat returns focus to the player toggle"
    );
    assert.ok(observers.every((o) => [...o.targets].every((target) => target === host)));
    d.body.append(chat);
    await waitForChatUi(() => d.querySelector("#cheese-spanner-multiview-chat-settings"));
    h.click("controls");
    d.body.dispatchEvent(new h.w.MouseEvent("pointerdown", { bubbles: true }));
    assert.equal(panel.hidden, true);
    h.click("controls");
    h.navigate("");
    assert.equal(d.querySelector(".bcmv-panel"), null);
    assert.ok(observers.every((o) => o.targets.size === 0));
    h.configure(false);
    h.w.dispatchEvent(new h.w.Event("resize"));
    assert.equal(d.querySelector(".bcmv-panel"), null);
});

test("video context menu toggles its audio and video drag swaps slots without replacing streams", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document,
        b = d.querySelector(`[data-bcmv-channel="${B}"] video`),
        c = d.querySelector(`[data-bcmv-channel="${C}"] video`),
        main = d.querySelector(".webplayer-internal-video");
    const context = () => new h.w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    assert.equal(b.dispatchEvent(context()), false);
    const panel = d.querySelector(".bcmv-panel");
    assert.equal(panel.hidden, true);
    assert.equal(b.muted, false);
    assert.equal(c.muted, true);
    assert.equal(c.dispatchEvent(context()), false);
    assert.equal(c.muted, false);
    assert.equal(b.muted, false);
    assert.equal(main.dispatchEvent(context()), true, "native context menu remains available");
    const slider = d.querySelector(`[data-bcmv-channel="${B}"] input`);
    assert.equal(slider.dispatchEvent(context()), false);
    assert.equal(b.muted, true, "controls over the video belong to the same secondary audio");
    assert.equal(panel.hidden, true);
    const drag = (node, type) => {
        const event = new h.w.MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: type === "pointerdown" ? 0 : 10,
        });
        return node.dispatchEvent(event);
    };
    assert.equal(b.draggable, false, "moving video does not rely on native HTML drag events");
    assert.equal(drag(slider, "pointerdown"), true, "volume interaction cannot start a stream drag");
    assert.equal(d.querySelector("[data-dragging]"), null);
    drag(b, "pointerdown");
    drag(b, "pointermove");
    assert.ok(d.querySelector("[data-dragging]"));
    assert.equal(drag(c, "pointermove"), false);
    drag(c, "pointerup");
    assert.equal(d.querySelector("[data-dragging]"), null);
    assert.deepEqual(
        Array.from(
            h.w.CheeseSpanner.multiviewModel.treeLayout(
                JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession")).dockTree
            ).cells,
            (x) => x.id
        ).filter(Boolean),
        [A, C, B]
    );
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"] video`), b);
    assert.equal(d.querySelector(`[data-bcmv-channel="${C}"] video`), c);
    assert.equal(h.instances.length, 2);
    drag(b, "pointerdown");
    drag(b, "pointercancel");
    assert.equal(d.querySelector("[data-dragging]"), null);
    drag(b, "pointerdown");
    h.configure(false);
    assert.equal(d.querySelector("[data-dragging]"), null);
});

test("secondary right-click audio survives a document capture blocker and leaves other context menus alone", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        video = d.querySelector("video[data-bcmv-video]"),
        main = d.querySelector(".webplayer-internal-video");
    let blocked = 0;
    // The installed DragFree 10.1 releaseDrag.js stops contextmenu at document capture.
    const blocker = (event) => {
        blocked++;
        event.stopPropagation();
    };
    d.addEventListener("contextmenu", blocker, true);
    t.after(() => d.removeEventListener("contextmenu", blocker, true));
    const context = () => new h.w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    const original = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.equal(video.dispatchEvent(context()), false, "cancel the browser video menu before document interception");
    assert.equal(blocked, 0);
    assert.equal(d.querySelector(".bcmv-panel").hidden, true);
    assert.equal(video.muted, false);
    original.channels[1].muted = false;
    assert.deepEqual(JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession")), original);
    assert.equal(video.dispatchEvent(context()), false);
    assert.equal(video.muted, true);
    h.click("controls");
    h.click("add");
    const input = d.querySelector('.bcmv-panel input[name="liveUrl"]');
    assert.equal(input.dispatchEvent(context()), true);
    assert.equal(main.dispatchEvent(context()), true);
    assert.equal(blocked, 2, "settings inputs and native main keep their original event flow");
    h.click("close-panel");
    video.dispatchEvent(new h.w.MouseEvent("pointerdown", { button: 0, bubbles: true, clientX: 10, clientY: 10 }));
    h.w.dispatchEvent(new h.w.MouseEvent("pointermove", { button: 0, clientX: 30, clientY: 30 }));
    assert.ok(d.querySelector(".bcmv-drop-preview"));
    assert.equal(video.dispatchEvent(context()), false);
    assert.equal(d.querySelector(".bcmv-drop-preview"), null);
    assert.equal(
        d.querySelector(".bcmv-panel").hidden,
        true,
        "window capture still cancels a drag instead of opening settings"
    );
    h.configure(false);
    assert.equal(video.dispatchEvent(context()), true, "detached old videos no longer have an active handler");
    assert.equal(main.dispatchEvent(context()), true);
});

test("drag preview makes room by insertion, uses stable slots, and saves only on drop", async (t) => {
    const h = setup(t);
    await h.start();
    const D = "d".repeat(32),
        E = "e".repeat(32);
    for (const id of [B, C, D, E]) await h.add(id);
    const d = h.w.document,
        grid = d.querySelector(".bcmv-grid");
    grid.getBoundingClientRect = () => ({ left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600 });
    const cell = (id) => d.querySelector(`[data-bcmv-channel="${id}"]`);
    const videos = [B, C, D, E].map((id) => cell(id).querySelector("video"));
    const saved = () => h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    const before = saved(),
        original = cell(C).style.top;
    const event = (node, type, x = 0, y = 0) =>
        node.dispatchEvent(
            new h.w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y })
        );
    event(videos[0], "pointerdown", 750, 100);
    event(videos[3], "pointermove", 450, 500);
    const guide = d.querySelector(".bcmv-drop-preview");
    assert.equal(guide.hidden, false);
    assert.equal(guide.style.top, cell(B).style.top);
    assert.equal(cell(D).style.top, original, "the intervening stream takes the preceding slot");
    assert.equal(cell(C).style.top, "0%");
    assert.equal(saved(), before, "hovering does not save a speculative order");
    event(videos[1], "pointermove", 450, 500);
    assert.equal(guide.style.top, cell(B).style.top, "a moved DOM target does not change the original hit slot");
    event(grid, "pointermove", 901, 500);
    assert.equal(guide.hidden, true);
    assert.equal(cell(C).style.top, original);
    event(videos[3], "pointermove", 450, 500);
    event(videos[0], "pointercancel");
    assert.equal(saved(), before);
    assert.equal(d.querySelector(".bcmv-drop-preview"), null);
    event(videos[0], "pointerdown", 750, 100);
    event(videos[3], "pointermove", 450, 500);
    event(videos[1], "pointerup", 450, 500);
    assert.deepEqual(
        Array.from(
            h.w.CheeseSpanner.multiviewModel.treeLayout(JSON.parse(saved()).dockTree).cells,
            (entry) => entry.id
        ).filter(Boolean),
        [A, C, D, E, B]
    );
    [B, C, D, E].forEach((id, index) => assert.equal(cell(id).querySelector("video"), videos[index]));
    assert.equal(h.instances.length, 4);
    h.click("controls");
    assert.deepEqual(
        [...d.querySelectorAll(".bcmv-stream:not([data-main])")].map((row) => row.dataset.channel),
        [C, D, E, B]
    );
});

test("right click toggles secondary audio and settings open only from the chat header", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        cell = d.querySelector(`[data-bcmv-channel="${B}"]`),
        video = cell.querySelector("video"),
        panel = d.querySelector(".bcmv-panel");
    const original = [video.volume, video.muted, video.paused],
        requests = h.requests.length;
    h.instances[0].events.error(null, { fatal: true });
    const error = cell.querySelector(".bcmv-error");
    assert.ok(error.textContent.length > 0);
    for (const target of [
        cell,
        video,
        cell.querySelector(".bcmv-name"),
        error,
        cell.querySelector(".bcmv-controls svg path"),
    ]) {
        const muted = video.muted;
        const event = new h.w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
        assert.equal(target.dispatchEvent(event), false);
        assert.equal(video.muted, !muted);
        assert.equal(panel.hidden, true);
    }
    assert.equal(video.volume, original[0]);
    assert.equal(video.paused, original[2]);
    assert.equal(h.requests.length, requests);
    assert.equal(h.writes.length, 0);
    h.click("mute", B);
    assert.equal(video.muted, original[1], "the speaker button toggles the same audio state");
    h.click("controls");
    assert.equal(panel.hidden, false, "the chat button is the keyboard-accessible settings opener");
    assert.ok(panel.querySelector(`.bcmv-stream[data-channel="${B}"]`));
    const row = panel.querySelector(".bcmv-stream");
    assert.equal(
        row.dispatchEvent(new h.w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })),
        true
    );
    assert.equal(video.muted, original[1], "popup list context menus cannot toggle audio");
    h.configure(false);
    assert.equal(
        video.dispatchEvent(new h.w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })),
        true
    );
    assert.equal(d.querySelector(".bcmv-panel"), null);
});

test("video surface starts moving after a small motion and suppresses the release click", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document,
        video = d.querySelector(`[data-bcmv-channel="${B}"] video`);
    assert.equal(d.querySelector(".bcmv-grip"), null);
    const pointer = (target, type, x) =>
        target.dispatchEvent(new h.w.MouseEvent(type, { button: 0, clientX: x, bubbles: true, cancelable: true }));
    const blockedDrag = new h.w.Event("dragstart", { bubbles: true, cancelable: true });
    assert.equal(video.dispatchEvent(blockedDrag), false);
    pointer(video, "pointerdown", 0);
    pointer(video, "pointermove", 4);
    assert.equal(d.querySelector(".bcmv-drop-preview"), null);
    pointer(video, "pointermove", 6);
    assert.ok(d.querySelector(".bcmv-drop-preview"));
    pointer(video, "pointerup", 6);
    const releaseClick = new h.w.MouseEvent("click", { detail: 1, bubbles: true, cancelable: true });
    assert.equal(video.dispatchEvent(releaseClick), false);
    assert.equal(d.querySelector(".bcmv-panel").hidden, true);
    h.click("controls");
    assert.equal(d.querySelector(".bcmv-panel").hidden, false, "keyboard activation can still open position settings");
    h.click("close-panel");
    pointer(video, "pointerdown", 0);
    pointer(video, "pointermove", 6);
    video.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(d.querySelector(".bcmv-drop-preview"), null);
});

test("side-by-side live players keep the full replay split height as the divider moves", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h, { width: 960, height: 540, viewportWidth: 960, viewportHeight: 540 });
    const root = () => f.d.querySelector('.bcmv-separator[data-path="r"]');
    const drag = (x, y, toX, toY) => {
        f.pointer(root(), "pointerdown", x, y);
        f.pointer(h.w, "pointermove", toX, toY);
        f.pointer(h.w, "pointerup", toX, toY);
    };
    const pixels = (id) => f.rect(id).map((value, i) => Math.round(value * (i % 2 ? 540 : 960)));
    const check = (split) => {
        assert.deepEqual(pixels(A), [0, 0, split, 540]);
        assert.deepEqual(pixels(B), [split, 0, 960 - split, 540]);
        assert.equal(f.host.style.getPropertyValue("--bcmv-main-top"), "0%");
        assert.equal(f.host.style.getPropertyValue("--bcmv-main-height"), "1");
        assert.equal(h.w.getComputedStyle(f.video(B)).objectFit, "contain");
    };
    const videos = [f.video(A), f.video(B)];
    assert.equal(h.w.getComputedStyle(root()).height, "12px");
    drag(320, 360, 320, 540);
    assert.equal(h.w.getComputedStyle(root()).width, "12px");
    assert.equal(h.w.getComputedStyle(f.d.querySelector('.bcmv-separator[data-path="bottom"]')).height, "8px");
    check(640);
    drag(640, 270, 480, 270);
    check(480);
    drag(485, 270, 725, 270);
    check(720);
    assert.equal(f.saved().dockTree.ratio, 0.75);
    f.toggle();
    assert.deepEqual(pixels(B), [720, 203, 240, 135]);
    f.toggle();
    check(720);
    Object.defineProperties(videos[1], { videoWidth: { value: 720 }, videoHeight: { value: 1280 } });
    videos[1].dispatchEvent(new h.w.Event("resize"));
    check(720);
    assert.deepEqual([f.video(A), f.video(B)], videos);
    const key = (key) =>
        root().dispatchEvent(new h.w.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    assert.equal(key("ArrowDown"), true);
    check(720);
    assert.equal(key("ArrowLeft"), false);
    check(672);
    assert.equal(key("Home"), false);
    check(480);
    key("ArrowRight");
    check(528);
    root().dispatchEvent(new h.w.MouseEvent("dblclick", { bubbles: true }));
    check(480);
    assert.equal(f.saved().dockTree.ratio, 0.5);
});

test("a live drop uses the full split cell for both edge detection and the preview", async (t) => {
    const h = setup(t, {
        savedSession: {
            version: 1,
            layoutVersion: 3,
            active: true,
            channels: [A, B].map((id) => ({ id })),
            dockTree: { axis: "columns", ratio: 0.5, a: A, b: B },
        },
    });
    await tick();
    const f = freeWindowControls(h, { width: 960, height: 540 });
    const initial = f.saved();
    f.pointer(f.video(B), "pointerdown", 720, 270);
    f.pointer(h.w, "pointermove", 470, 100);
    const guide = f.d.querySelector(".bcmv-drop-preview");
    assert.match(guide.textContent, /오른쪽에 배치/);
    assert.deepEqual(
        [guide.style.left, guide.style.top, guide.style.width, guide.style.height],
        ["50%", "0%", "50%", "100%"]
    );
    assert.deepEqual(f.saved(), initial);
    f.pointer(h.w, "pointerup", 470, 100);
    assert.deepEqual(f.rect(B), [0.5, 0, 0.5, 1]);
    assert.deepEqual(f.saved().dockTree, initial.dockTree);
});

test("shared divider snaps magnetically, releases with distance, and cancels without saving", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document;
    d.querySelector(".bcmv-grid").getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 600 });
    const handle = d.querySelector('.bcmv-separator[data-path="ra"]');
    const event = (target, type, x, y = 0) => {
        const e = new h.w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
        Object.defineProperty(e, "pointerId", { value: 1 });
        target.dispatchEvent(e);
    };
    const saved = () => h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    const original = saved();
    event(handle, "pointerdown", 600);
    event(h.w, "pointermove", 454);
    const main = d.querySelector('.bcmv-cell[data-main="1"]'),
        sub = d.querySelector(`[data-bcmv-channel="${B}"]`);
    assert.equal(main.style.width, "50%");
    assert.equal(sub.style.left, "50%", "adjacent panes share the resized boundary");
    assert.equal(d.querySelector(".bcmv-snap-guide").hidden, false);
    const guide = d.querySelector(".bcmv-snap-guide");
    assert.deepEqual([guide.style.top, guide.style.height], [handle.style.top, handle.style.height]);
    assert.equal(h.w.getComputedStyle(guide).width, "2px");
    assert.equal(d.querySelector("[data-bcmv-host]").hasAttribute("data-bcmv-motion"), false);
    event(h.w, "pointermove", 462);
    assert.equal(main.style.width, "50%", "small movements stay attached");
    assert.equal(handle.hasAttribute("data-dragging"), true);
    event(h.w, "pointermove", 475);
    assert.ok(parseFloat(main.style.width) > 52);
    assert.equal(d.querySelector(".bcmv-snap-guide").hidden, true);
    event(h.w, "pointercancel", 475);
    assert.equal(handle.hasAttribute("data-dragging"), false);
    assert.equal(d.querySelector("[data-bcmv-host]").hasAttribute("data-bcmv-motion"), true);
    assert.equal(saved(), original);
    assert.equal(d.querySelector(".bcmv-snap-guide"), null);
    event(handle, "pointerdown", 600);
    event(h.w, "pointermove", 454);
    event(h.w, "pointerup", 454);
    assert.equal(handle.hasAttribute("data-dragging"), false);
    assert.equal(JSON.parse(saved()).dockTree.a.ratio, 0.5);
    event(handle, "pointerdown", 450);
    event(h.w, "pointermove", 590);
    handle.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(handle.hasAttribute("data-dragging"), false);
    assert.equal(main.style.width, "50%");
    assert.equal(JSON.parse(saved()).dockTree.a.ratio, 0.5);
    assert.equal(d.querySelector(".bcmv-snap-guide"), null);
});

test("docking at each edge changes the split geometry and preserves valid channel identities", (t) => {
    const h = setup(t),
        m = h.w.CheeseSpanner.multiviewModel;
    const channels = [A, B, C, "d".repeat(32), "e".repeat(32), "f".repeat(32)].map((id) => ({ id }));
    for (let count = 2; count <= 6; count += 1) {
        const tree = m.defaultTree(channels.slice(0, count)),
            view = m.treeLayout(tree);
        assert.equal(m.validTree(tree, channels.slice(0, count)), true);
        for (const cell of view.cells.filter((item) => item.id && item.id !== A)) {
            assert.ok(Math.abs(cell.rect[2] - 1 / 3) < 1e-9);
            assert.ok(Math.abs(cell.rect[3] - 1 / 3) < 1e-9, "default secondary size is one ninth");
        }
        for (const side of ["left", "right", "top", "bottom"]) {
            const changed = m.dockTree(tree, B, A, side, A);
            assert.equal(m.validTree(changed, channels.slice(0, count)), true);
            const cells = m.treeLayout(changed).cells;
            let area = 0;
            cells.forEach(({ rect: [x, y, w, hh] }, index) => {
                area += w * hh;
                assert.ok(w > 0 && hh > 0 && x >= 0 && y >= 0 && x + w <= 1 + 1e-9 && y + hh <= 1 + 1e-9);
                for (const {
                    rect: [xx, yy, ww, h2],
                } of cells.slice(index + 1))
                    assert.ok(
                        Math.min(x + w, xx + ww) - Math.max(x, xx) < 1e-9 ||
                            Math.min(y + hh, yy + h2) - Math.max(y, yy) < 1e-9
                    );
            });
            assert.ok(Math.abs(area - 1) < 1e-9);
            const a = cells.find((item) => item.id === A).rect,
                b = cells.find((item) => item.id === B).rect;
            assert.ok(
                side === "left"
                    ? b[0] < a[0]
                    : side === "right"
                      ? b[0] > a[0]
                      : side === "top"
                        ? b[1] < a[1]
                        : b[1] > a[1]
            );
        }
        assert.equal(m.validTree({ axis: "columns", ratio: Infinity, a: A, b: B }, channels.slice(0, count)), false);
        assert.equal(m.validTree({ axis: "columns", ratio: 0.5, a: A, b: A }, channels.slice(0, count)), false);
    }
});

test("equal alignment divides a secondary region evenly without changing the main or other regions", (t) => {
    const m = setup(t).w.CheeseSpanner.multiviewModel;
    const branch = (axis, ratio, a, b) => ({ axis, ratio, a, b });
    const ids = [B, C, "d".repeat(32), "e".repeat(32), "f".repeat(32)];
    for (let count = 2; count <= 5; count++) {
        const entries = [A, ...ids.slice(0, count)].map((id) => ({ id }));
        const uneven = ids
            .slice(0, count)
            .reduceRight(
                (tail, id, index) => (tail ? branch(index % 2 ? "columns" : "rows", 0.3, id, tail) : id),
                null
            );
        for (const [tree, expectedAxis] of [
            [branch("columns", 2 / 3, A, uneven), "rows"],
            [branch("rows", 2 / 3, A, uneven), "columns"],
            [branch("columns", 1 / 3, uneven, A), "rows"],
        ]) {
            const before = JSON.stringify(tree),
                main = m.treeLayout(tree).cells.find((cell) => cell.id === A).rect;
            const result = m.equalizeTree(tree, B, A, 16 / 9);
            assert.equal(JSON.stringify(tree), before, "alignment does not mutate the input layout");
            assert.equal(result.axis, expectedAxis);
            assert.equal(m.validTree(result.tree, entries), true);
            const layout = m.treeLayout(result.tree);
            assert.deepEqual(layout.cells.find((cell) => cell.id === A).rect, main);
            const subs = layout.cells.filter((cell) => cell.id !== A);
            for (const [index, cell] of subs.entries()) {
                assert.ok(Math.abs(cell.rect[2] - subs[0].rect[2]) < 1e-9);
                assert.ok(Math.abs(cell.rect[3] - subs[0].rect[3]) < 1e-9);
                if (index) {
                    const coordinate = expectedAxis === "rows" ? 1 : 0;
                    assert.ok(
                        Math.abs(
                            subs[index - 1].rect[coordinate] +
                                subs[index - 1].rect[coordinate + 2] -
                                cell.rect[coordinate]
                        ) < 1e-9
                    );
                }
            }
            assert.deepEqual(
                m.equalizeTree(result.tree, B, A, 16 / 9).tree,
                result.tree,
                "a second alignment keeps the result"
            );
        }
    }
    const separate = branch(
        "rows",
        0.7,
        branch("columns", 0.65, A, branch("rows", 0.2, B, C)),
        branch("columns", 0.4, ids[2], ids[3])
    );
    const aligned = m.equalizeTree(separate, C, A);
    assert.equal(aligned.tree.b, separate.b, "another secondary region is left untouched");
    assert.deepEqual(Array.from(aligned.ids), [B, C]);
    const withEmpty = branch("columns", 0.65, A, branch("rows", 0.3, B, branch("columns", 0.4, null, C)));
    assert.equal(
        m.treeLayout(m.equalizeTree(withEmpty, B, A).tree).cells.some((cell) => cell.id === null),
        false
    );
    assert.equal(m.equalizeTree(separate, A, A), null);
    assert.equal(m.equalizeTree(separate, "f".repeat(32), A), null);
    assert.equal(m.equalizeTree(branch("columns", 0.7, A, B), B, A), null);
});

test("equal alignment button arranges every secondary region regardless of the first secondary", async (t) => {
    const D = "d".repeat(32),
        E = "e".repeat(32);
    const branch = (axis, ratio, a, b) => ({ axis, ratio, a, b });
    for (const scenario of [
        {
            name: "right and bottom regions with unused bottom space",
            ids: [A, B, C, D, E],
            tree: branch(
                "rows",
                0.53,
                branch("columns", 2 / 3, A, branch("rows", 0.27, B, C)),
                branch("columns", 0.4, branch("columns", 0.4, D, E), null)
            ),
            expected: branch(
                "rows",
                0.53,
                branch("columns", 2 / 3, A, branch("rows", 0.5, B, C)),
                branch("columns", 0.5, D, E)
            ),
            arranged: [B, C, D, E],
        },
        {
            name: "a lone first secondary leaves the bottom pair available",
            ids: [A, B, C, D],
            tree: branch(
                "rows",
                0.6,
                branch("columns", 0.65, A, B),
                branch("columns", 0.2, C, branch("rows", 0.3, null, D))
            ),
            expected: branch("rows", 0.6, branch("columns", 0.65, A, B), branch("columns", 0.5, C, D)),
            arranged: [C, D],
        },
        {
            name: "left and top regions after moving the main",
            ids: [A, B, C, D, E],
            tree: branch(
                "rows",
                0.35,
                branch("columns", 0.2, B, C),
                branch("columns", 0.3, branch("rows", 0.25, D, E), A)
            ),
            expected: branch(
                "rows",
                0.35,
                branch("columns", 0.5, B, C),
                branch("columns", 0.3, branch("rows", 0.5, D, E), A)
            ),
            arranged: [B, C, D, E],
        },
    ]) {
        await t.test(scenario.name, async (t) => {
            const savedSession = {
                version: 1,
                layoutVersion: 3,
                active: true,
                customLayout: true,
                channels: scenario.ids.map((id, index) => ({
                    id,
                    volume: (index + 1) / 10,
                    muted: index !== 2,
                    position: [index % 2, 1],
                })),
                dockTree: scenario.tree,
            };
            const h = setup(t, { savedSession });
            await tick();
            const d = h.w.document,
                host = d.querySelector("[data-bcmv-host]"),
                model = h.w.CheeseSpanner.multiviewModel;
            const bounds = () => ({ left: 0, top: 0, width: 900, height: 506.25 });
            host.getBoundingClientRect = bounds;
            d.querySelector("video[data-bcmv-video]").dispatchEvent(new h.w.Event("resize"));
            const mainStyle = host.style.cssText,
                videos = [...d.querySelectorAll("video")],
                playback = videos.map((video) => [video.volume, video.muted, video.paused, video.currentTime]),
                requests = h.requests.length,
                instances = [...h.instances],
                writes = h.writes.length;
            h.click("controls");
            assert.equal(d.querySelector('[data-action="equalize-layout"]').disabled, false);
            h.click("equalize-layout");
            const readSession = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
            const saved = readSession();
            assert.deepEqual(saved.dockTree, scenario.expected, "one click arranges all secondary groups");
            assert.equal(model.validTree(saved.dockTree, saved.channels), true);
            assert.equal(saved.customLayout, true);
            assert.equal(host.style.cssText, mainStyle, "main video size and position stay unchanged");
            for (const entry of saved.channels) {
                const original = savedSession.channels.find((item) => item.id === entry.id);
                assert.deepEqual(entry, {
                    ...original,
                    position: scenario.arranged.includes(entry.id) ? [0.5, 0.5] : original.position,
                });
            }
            assert.deepEqual([...d.querySelectorAll("video")], videos);
            assert.deepEqual(
                videos.map((video) => [video.volume, video.muted, video.paused, video.currentTime]),
                playback
            );
            assert.deepEqual(h.instances, instances);
            assert.equal(h.requests.length, requests);
            assert.equal(h.writes.length, writes);
            assert.equal(d.querySelector(".bcmv-panel").hidden, false);
            assert.equal(d.activeElement.dataset.action, "equalize-layout");
            h.click("equalize-layout");
            assert.deepEqual(readSession(), saved, "repeated alignment leaves all groups stable");
            const styles = () => [...d.querySelectorAll(".bcmv-cell")].map((cell) => cell.style.cssText);
            const arrangedStyles = styles();
            h.configure(false);
            h.configure(true);
            await tick();
            d.querySelector("[data-bcmv-host]").getBoundingClientRect = bounds;
            d.querySelector("video[data-bcmv-video]").dispatchEvent(new h.w.Event("resize"));
            assert.deepEqual(styles(), arrangedStyles, "remount restores every arranged group");
        });
    }
});

test("equal alignment button fixes uneven secondary videos while preserving playback and restoring the result", async (t) => {
    const D = "d".repeat(32),
        E = "e".repeat(32);
    const branch = (axis, ratio, a, b) => ({ axis, ratio, a, b });
    const savedSession = {
        version: 1,
        layoutVersion: 3,
        active: true,
        customLayout: true,
        channels: [A, B, C, D, E].map((id, index) => ({
            id,
            volume: (index + 1) / 10,
            muted: index !== 2,
            position: [index % 2, 1],
        })),
        dockTree: branch(
            "columns",
            2 / 3,
            A,
            branch("rows", 0.35, B, branch("rows", 0.25, C, branch("columns", 0.3, D, E)))
        ),
    };
    const local = { [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 4 } };
    const h = setup(t, { savedSession, local });
    await tick();
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]");
    const bounds = () => ({ left: 0, top: 0, width: 900, height: 506.25 });
    host.getBoundingClientRect = bounds;
    d.querySelector("video[data-bcmv-video]").dispatchEvent(new h.w.Event("resize"));
    const nativeStyle = host.style.cssText,
        videos = Array.from(d.querySelectorAll("video")),
        audio = videos.map((video) => [video.volume, video.muted, video.paused]),
        requests = h.requests.length,
        instances = h.instances.length,
        writes = h.writes.length;
    const panel = d.querySelector(".bcmv-panel");
    h.click("controls");
    assert.equal(d.querySelector('[data-action="equalize-layout"]').disabled, false);
    h.click("equalize-layout");
    assert.equal(panel.hidden, false, "keep the chat popup open after alignment");
    const cells = Array.from(d.querySelectorAll('.bcmv-cell:not([data-main="1"])'));
    for (const cell of cells) {
        assert.ok(Math.abs(parseFloat(cell.style.width) - 100 / 3) < 1e-8);
        assert.ok(Math.abs(parseFloat(cell.style.height) - 25) < 1e-8);
        assert.ok(Math.abs(parseFloat(cell.style.left) - 200 / 3) < 1e-8);
        assert.equal(cell.style.getPropertyValue("--bcmv-video-position"), "50% 50%");
        assert.equal(h.w.getComputedStyle(cell.querySelector("video")).objectFit, "contain");
    }
    assert.equal(host.style.cssText, nativeStyle);
    assert.deepEqual(Array.from(d.querySelectorAll("video")), videos);
    assert.deepEqual(
        videos.map((video) => [video.volume, video.muted, video.paused]),
        audio
    );
    assert.equal(h.requests.length, requests);
    assert.equal(h.instances.length, instances);
    assert.equal(h.writes.length, writes);
    assert.deepEqual(h.storage, local);
    const saved = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.deepEqual(saved.channels[0], savedSession.channels[0]);
    assert.ok(saved.channels.slice(1).every((entry) => entry.position.every((value) => value === 0.5)));
    const restored = setup(t, { savedSession: saved, local });
    await tick();
    restored.w.document.querySelector("[data-bcmv-host]").getBoundingClientRect = bounds;
    restored.w.document.querySelector("video[data-bcmv-video]").dispatchEvent(new restored.w.Event("resize"));
    assert.deepEqual(
        Array.from(
            restored.w.document.querySelectorAll('.bcmv-cell:not([data-main="1"])'),
            (cell) => cell.style.cssText
        ),
        cells.map((cell) => cell.style.cssText)
    );
    const divider = d.querySelector('[data-path="rb"]');
    divider.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    assert.notEqual(cells[0].style.height, cells[1].style.height, "manual resizing remains available after alignment");
    const single = setup(t);
    await single.start();
    await single.add(B);
    single.click("controls");
    assert.equal(single.w.document.querySelector('[data-action="equalize-layout"]').disabled, true);
});

test("moving the main exchanges intact sibling groups without changing any video dimensions", (t) => {
    const m = setup(t).w.CheeseSpanner.multiviewModel;
    const branch = (axis, ratio, a, b) => ({ axis, ratio, a, b });
    const ids = [B, C, "d".repeat(32), "e".repeat(32), "f".repeat(32)];
    for (let count = 1; count <= 5; count++) {
        const group = ids
            .slice(0, count)
            .reduceRight(
                (tail, id, index) => (tail ? branch(index % 2 ? "rows" : "columns", 0.3, id, tail) : id),
                null
            );
        const channels = [A, ...ids.slice(0, count)].map((id) => ({ id }));
        for (const axis of ["rows", "columns"]) {
            const tree = branch(axis, 0.7, A, group),
                before = m.treeLayout(tree).cells;
            const result = m.moveMainTree(tree, A, B);
            assert.equal(result.side, axis === "rows" ? "bottom" : "right");
            assert.equal(result.tree.a, group);
            assert.equal(result.tree.b, A);
            assert.equal(m.validTree(result.tree, channels), true);
            const after = m.treeLayout(result.tree).cells;
            const coordinate = axis === "rows" ? 1 : 0;
            for (const cell of before) {
                const moved = after.find((item) => item.id === cell.id);
                assert.ok(Math.abs(cell.rect[2] - moved.rect[2]) < 1e-9);
                assert.ok(Math.abs(cell.rect[3] - moved.rect[3]) < 1e-9);
                assert.ok(
                    Math.abs(moved.rect[coordinate] - cell.rect[coordinate] - (cell.id === A ? 0.3 : -0.7)) < 1e-9
                );
            }
            const returned = m.moveMainTree(result.tree, A, B);
            assert.equal(returned.side, axis === "rows" ? "top" : "left");
            assert.equal(returned.tree.b, group);
            assert.ok(Math.abs(returned.tree.ratio - tree.ratio) < 1e-9);
        }
    }
    const group = branch("columns", 0.4, B, C);
    const nested = branch("columns", 0.8, branch("rows", 0.7, A, group), ids[2]);
    const moved = m.moveMainTree(nested, A, B);
    assert.equal(moved.path, "ra");
    assert.equal(moved.tree.b, nested.b);
    assert.equal(moved.tree.a.a, group);
    const empty = branch("rows", 0.7, A, null);
    assert.equal(m.moveMainTree(empty, A, null, "rb").tree.a, null);
    assert.equal(m.moveMainTree(empty, A, null, "wrong"), null);
    assert.equal(m.moveMainTree(A, A, A), null);
    assert.equal(m.moveMainTree(nested, A, A), null);
});

test("dragging the native main below a secondary row previews, cancels and persists without navigating", async (t) => {
    const D = "d".repeat(32);
    const group = { axis: "columns", ratio: 1 / 3, a: B, b: { axis: "columns", ratio: 0.5, a: C, b: D } };
    const savedSession = {
        version: 1,
        layoutVersion: 3,
        active: true,
        customLayout: true,
        channels: [A, B, C, D].map((id, i) => ({ id, volume: 0.2 + i / 10, muted: i !== 0, position: [0.5, 0.5] })),
        dockTree: { axis: "rows", ratio: 0.7, a: A, b: group },
    };
    const h = setup(t, { savedSession });
    await tick();
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]"),
        native = d.querySelector("[data-bcmv-native]"),
        video = native.querySelector("video"),
        grid = d.querySelector(".bcmv-grid");
    const bounds = () => ({ left: 0, top: 0, width: 900, height: 506.25 });
    host.getBoundingClientRect = grid.getBoundingClientRect = bounds;
    video.dispatchEvent(new h.w.Event("resize"));
    const initialStyle = host.style.cssText,
        cells = Array.from(grid.querySelectorAll(".bcmv-cell"));
    const sizes = cells.map((cell) => [cell.style.width, cell.style.height]);
    const videos = Array.from(d.querySelectorAll("video")),
        audio = videos.map((node) => [node.volume, node.muted, node.paused]);
    const requests = h.requests.length,
        instances = h.instances.length;
    const saved = () => h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    const original = saved();
    let navigation = 0,
        clicks = 0;
    d.addEventListener("cheese-spanner:multiview-navigate", () => navigation++);
    native.addEventListener("click", () => clicks++);
    const pointer = (target, type, x, y) =>
        target.dispatchEvent(
            new h.w.MouseEvent(type, { button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true })
        );
    for (const cancel of ["Escape", "contextmenu", "pointercancel"]) {
        pointer(video, "pointerdown", 450, 170);
        pointer(h.w, "pointermove", 450, 480);
        assert.match(d.querySelector(".bcmv-drop-preview").textContent, /메인 아래에 배치/);
        assert.ok(Math.abs(parseFloat(host.style.getPropertyValue("--bcmv-main-top")) - 30) < 1e-8);
        assert.equal(saved(), original);
        const guide = d.querySelector(".bcmv-drop-preview").style.cssText;
        pointer(h.w, "pointermove", 850, 480);
        assert.equal(
            d.querySelector(".bcmv-drop-preview").style.cssText,
            guide,
            "all members of the row target the same group"
        );
        if (cancel === "Escape")
            h.w.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        else
            h.w.dispatchEvent(
                new h.w.MouseEvent(cancel, { button: cancel === "contextmenu" ? 2 : 0, cancelable: true })
            );
        pointer(h.w, "pointerup", 850, 480);
        assert.equal(host.style.cssText, initialStyle);
        assert.equal(saved(), original);
    }
    pointer(video, "pointerdown", 450, 170);
    const htmlDrag = new h.w.Event("dragstart", { bubbles: true, cancelable: true });
    assert.equal(video.dispatchEvent(htmlDrag), false);
    pointer(h.w, "pointermove", 450, 480);
    pointer(h.w, "pointerup", 450, 480);
    native.dispatchEvent(new h.w.MouseEvent("click", { bubbles: true, detail: 1 }));
    assert.equal(clicks, 0, "drag release must not toggle native playback");
    const result = JSON.parse(saved());
    assert.deepEqual(result.dockTree.a, group);
    assert.equal(result.dockTree.b, A);
    const expectedChannels = structuredClone(savedSession.channels);
    [expectedChannels[0].volume, expectedChannels[2].volume] = [expectedChannels[2].volume, expectedChannels[0].volume];
    [expectedChannels[0].muted, expectedChannels[2].muted] = [expectedChannels[2].muted, expectedChannels[0].muted];
    assert.deepEqual(result.channels, expectedChannels);
    assert.equal(navigation, 0);
    assert.equal(h.w.location.pathname, `/live/${A}`);
    assert.equal(d.querySelector("#native-chat").textContent, "원래 채팅");
    assert.equal(d.querySelector("#native-info").textContent, "원래 방송 제목과 상호작용");
    assert.equal(native.parentElement, host);
    assert.deepEqual(Array.from(d.querySelectorAll("video")), videos);
    assert.deepEqual(
        videos.map((node) => [node.volume, node.muted, node.paused]),
        [audio[2], audio[1], audio[0], audio[3]]
    );
    assert.equal(h.requests.length, requests);
    assert.equal(h.instances.length, instances);
    cells.forEach((cell, i) =>
        sizes[i].forEach((value, axis) =>
            assert.ok(Math.abs(parseFloat(value) - parseFloat(cell.style[axis ? "height" : "width"])) < 1e-8)
        )
    );
    const restored = setup(t, { savedSession: result });
    await tick();
    restored.w.document.querySelector("[data-bcmv-host]").getBoundingClientRect = bounds;
    restored.w.document.querySelector(".webplayer-internal-video").dispatchEvent(new restored.w.Event("resize"));
    assert.equal(restored.w.document.querySelector("[data-bcmv-host]").style.cssText, host.style.cssText);
    pointer(video, "pointerdown", 450, 400);
    pointer(h.w, "pointermove", 450, 404);
    pointer(h.w, "pointerup", 450, 404);
    video.dispatchEvent(new h.w.MouseEvent("click", { bubbles: true, detail: 1 }));
    assert.equal(clicks, 1, "an ordinary click still reaches the native player");
});

test("main drag leaves native controls alone and cancels when its player is replaced", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        native = d.querySelector("[data-bcmv-native]"),
        video = native.querySelector("video");
    const host = native.parentElement;
    host.getBoundingClientRect = d.querySelector(".bcmv-grid").getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        width: 900,
        height: 600,
    });
    const pointer = (target, type) =>
        target.dispatchEvent(
            new h.w.MouseEvent(type, {
                button: 0,
                bubbles: true,
                cancelable: true,
                clientX: type === "pointerdown" ? 200 : 750,
                clientY: 100,
            })
        );
    for (const [tag, role, className] of [
        ["button", "", ""],
        ["div", "slider", "pzp-pc__progress-slider"],
        ["div", "menu", "pzp-pc__settings"],
        ["div", "", "pzp-pc__bottom"],
    ]) {
        const control = d.createElement(tag);
        if (role) control.setAttribute("role", role);
        control.className = className;
        native.append(control);
        pointer(control, "pointerdown");
        pointer(h.w, "pointermove");
        assert.equal(d.querySelector(".bcmv-drop-preview"), null);
        pointer(h.w, "pointerup");
        control.remove();
    }
    const saved = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    pointer(video, "pointerdown");
    pointer(h.w, "pointermove");
    assert.ok(d.querySelector(".bcmv-drop-preview"));
    const replacement = native.cloneNode(true);
    native.replaceWith(replacement);
    await tick();
    pointer(h.w, "pointerup");
    assert.equal(d.querySelector(".bcmv-drop-preview"), null);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), saved);
    assert.equal(replacement.getAttribute("data-bcmv-native"), "1");
    const replacementVideo = replacement.querySelector("video");
    pointer(replacementVideo, "pointerdown");
    pointer(h.w, "pointermove");
    assert.ok(d.querySelector(".bcmv-drop-preview"));
    h.configure(false);
    pointer(h.w, "pointerup");
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), saved);
    assert.equal(native.hasAttribute("data-bcmv-native"), false);
    assert.equal(replacement.hasAttribute("data-bcmv-native"), false);
    assert.equal(host.style.getPropertyValue("--bcmv-main-top"), "");
    assert.equal(video.dispatchEvent(new h.w.Event("dragstart", { bubbles: true, cancelable: true })), true);
});

test("edge docking changes divider direction and keeps the playback nodes", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document,
        grid = d.querySelector(".bcmv-grid");
    grid.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 600 });
    const b = d.querySelector(`[data-bcmv-channel="${B}"] video`),
        c = d.querySelector(`[data-bcmv-channel="${C}"] video`);
    const pointer = (node, type, x, y) =>
        node.dispatchEvent(
            new h.w.MouseEvent(type, { button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true })
        );
    assert.equal(d.querySelector('[data-path="rab"]').dataset.axis, "rows");
    pointer(c, "pointerdown", 750, 300);
    pointer(b, "pointermove", 610, 100);
    assert.match(d.querySelector(".bcmv-drop-preview").textContent, /왼쪽에 배치/);
    pointer(b, "pointerup", 610, 100);
    assert.equal(d.querySelector('[data-path="rab"]').dataset.axis, "columns");
    assert.equal(d.querySelector('[data-path="rab"]').style.width, "", "the old row width must not cover the video");
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"] video`), b);
    assert.equal(d.querySelector(`[data-bcmv-channel="${C}"] video`), c);
    const saved = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.equal(h.w.CheeseSpanner.multiviewModel.validTree(saved.dockTree, saved.channels), true);
});

test("diagonal corner resize keeps the visible video aspect and persists its individual layout", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]"),
        grid = d.querySelector(".bcmv-grid");
    const bounds = () => ({ left: 0, top: 0, right: 900, bottom: 506.25, width: 900, height: 506.25 });
    host.getBoundingClientRect = bounds;
    grid.getBoundingClientRect = bounds;
    const cell = d.querySelector(`[data-bcmv-channel="${B}"]`),
        video = cell.querySelector("video");
    Object.defineProperties(video, { videoWidth: { value: 1280 }, videoHeight: { value: 720 } });
    video.dispatchEvent(new h.w.Event("resize"));
    const initial = parseFloat(cell.style.width);
    const pointer = (node, type, x, y) =>
        node.dispatchEvent(
            new h.w.MouseEvent(type, { button: 0, bubbles: true, cancelable: true, clientX: x, clientY: y })
        );
    pointer(cell.querySelector('[data-corner="sw"]'), "pointerdown", 600, 168.75);
    pointer(h.w, "pointermove", 540, 202.5);
    assert.ok(parseFloat(cell.style.width) > initial);
    const aspect = (parseFloat(cell.style.width) * 900) / (parseFloat(cell.style.height) * 506.25);
    assert.ok(Math.abs(aspect - 16 / 9) < 1e-8, "a diagonal drag scales the two split axes together");
    pointer(h.w, "pointerup", 540, 202.5);
    const saved = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.equal(saved.customLayout, true);
    assert.equal(h.w.CheeseSpanner.multiviewModel.validTree(saved.dockTree, saved.channels), true);
    const reopened = setup(t, { savedSession: saved });
    await tick();
    assert.deepEqual(
        JSON.parse(reopened.w.sessionStorage.getItem("betterChzzkMultiviewSession")).dockTree,
        saved.dockTree
    );
    assert.equal(cell.querySelector("video"), video);
});

test("Alt dragging positions main and secondary videos within their unchanged boxes and restores channel positions", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]");
    const bounds = () => ({ left: 0, top: 0, width: 900, height: 900 });
    host.getBoundingClientRect = bounds;
    const main = d.querySelector(".webplayer-internal-video"),
        video = d.querySelector(`[data-bcmv-channel="${B}"] video`),
        cell = video.parentElement;
    video.dispatchEvent(new h.w.Event("resize"));
    const saved = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const initial = saved(),
        initialSize = [cell.style.width, cell.style.height],
        volume = video.volume;
    const pointer = (target, type, x, y) =>
        target.dispatchEvent(
            new h.w.MouseEvent(type, {
                button: 0,
                altKey: true,
                clientX: x,
                clientY: y,
                bubbles: true,
                cancelable: true,
            })
        );
    let nativeClicks = 0;
    main.parentElement.addEventListener("click", () => nativeClicks++);
    pointer(video, "pointerdown", 750, 150);
    pointer(h.w, "pointermove", 750, -300);
    assert.equal(cell.style.top, "0%");
    assert.equal(cell.style.getPropertyValue("--bcmv-video-position"), "50% 0%");
    assert.ok(d.querySelector(".bcmv-position-guide"));
    assert.equal(d.querySelector(".bcmv-drop-preview"), null);
    assert.deepEqual(saved(), initial, "preview must not save an unfinished position");
    pointer(h.w, "pointerup", 750, -300);
    assert.deepEqual(saved().channels[1].position, [0.5, 0]);
    assert.deepEqual(saved().dockTree, initial.dockTree);
    assert.deepEqual([cell.style.width, cell.style.height], initialSize);
    assert.equal(video.volume, volume);
    assert.equal(cell.querySelector("video"), video);
    assert.equal(d.querySelector(".bcmv-position-guide"), null);
    pointer(main, "pointerdown", 300, 300);
    pointer(h.w, "pointermove", 300, 1000);
    pointer(h.w, "pointerup", 300, 1000);
    main.dispatchEvent(new h.w.MouseEvent("click", { bubbles: true, detail: 1 }));
    assert.equal(nativeClicks, 0, "releasing a position drag must not pause the native player");
    assert.deepEqual(saved().channels[0].position, [0.5, 1]);
    assert.equal(host.style.getPropertyValue("--bcmv-main-top"), "0%");
    assert.equal(host.style.getPropertyValue("--bcmv-video-position"), "50% 100%");
    assert.equal(h.w.getComputedStyle(main).objectFit, "contain");
    const restored = setup(t, { savedSession: saved() });
    await tick();
    const restoredHost = restored.w.document.querySelector("[data-bcmv-host]");
    restoredHost.getBoundingClientRect = bounds;
    restored.w.document.querySelector(".webplayer-internal-video").dispatchEvent(new restored.w.Event("resize"));
    assert.equal(
        restoredHost.style.getPropertyValue("--bcmv-main-top"),
        host.style.getPropertyValue("--bcmv-main-top")
    );
    assert.equal(restored.w.document.querySelector(`[data-bcmv-channel="${B}"]`).style.top, "0%");
    assert.equal(restoredHost.style.getPropertyValue("--bcmv-video-position"), "50% 100%");
    assert.equal(
        restored.w.document.querySelector(`[data-bcmv-channel="${B}"]`).style.getPropertyValue("--bcmv-video-position"),
        "50% 0%"
    );
    // Reflow keeps relative alignment when the available margin changes.
    host.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 900 });
    video.dispatchEvent(new h.w.Event("resize"));
    assert.equal(cell.style.top, "0%");
    assert.equal(cell.style.getPropertyValue("--bcmv-video-position"), "50% 0%");
    assert.deepEqual(saved().channels[1].position, [0.5, 0]);
    h.navigate(B);
    await tick();
    assert.deepEqual(saved().channels.find((entry) => entry.id === B).position, [0.5, 0]);
    assert.deepEqual(saved().channels.find((entry) => entry.id === A).position, [0.5, 1]);
});

test("inner video positioning clamps and snaps horizontally, cancels on lifecycle changes, and resets independently", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]"),
        video = d.querySelector(`[data-bcmv-channel="${B}"] video`),
        cell = video.parentElement;
    host.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 506.25 });
    Object.defineProperties(video, { videoWidth: { value: 720 }, videoHeight: { value: 1280 } });
    video.dispatchEvent(new h.w.Event("resize"));
    const initialLeft = cell.style.left,
        initialSize = [cell.style.width, cell.style.height];
    const alignment = () => cell.style.getPropertyValue("--bcmv-video-position");
    assert.equal(alignment(), "50% 50%");
    const saved = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const pointer = (target, type, x) =>
        target.dispatchEvent(
            new h.w.MouseEvent(type, {
                button: 0,
                altKey: true,
                clientX: x,
                clientY: 84,
                bubbles: true,
                cancelable: true,
            })
        );
    for (const cancel of ["Escape", "pointercancel", "blur"]) {
        const initial = saved();
        pointer(video, "pointerdown", 750);
        pointer(h.w, "pointermove", 2000);
        assert.equal(cell.style.left, initialLeft);
        assert.equal(alignment(), "100% 50%");
        if (cancel === "Escape")
            h.w.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        else if (cancel === "blur") h.w.dispatchEvent(new h.w.Event("blur"));
        else pointer(h.w, cancel, 2000);
        assert.equal(cell.style.left, initialLeft);
        assert.equal(alignment(), "50% 50%");
        assert.deepEqual(saved(), initial);
        assert.equal(d.querySelector(".bcmv-position-guide"), null);
    }
    pointer(video, "pointerdown", 750);
    pointer(h.w, "pointermove", 950);
    pointer(h.w, "pointermove", 756);
    assert.equal(cell.style.left, initialLeft);
    assert.equal(alignment(), "50% 50%", "the center attracts a nearby position");
    pointer(h.w, "pointerup", 2000);
    assert.equal(alignment(), "100% 50%");
    assert.deepEqual(saved().channels[1].position, [1, 0.5]);
    assert.deepEqual([cell.style.width, cell.style.height], initialSize);
    h.click("controls");
    const volume = video.volume;
    assert.equal(d.querySelector('.bcmv-panel input[type="range"]'), null);
    h.click("reset-layout");
    assert.equal(cell.style.left, initialLeft);
    assert.equal(alignment(), "50% 50%");
    assert.deepEqual(saved().channels[1].position, [0.5, 0.5]);
    assert.equal(video.volume, volume, "restoring layout cannot change volume");
    h.click("close-panel");
    pointer(video, "pointerdown", 750);
    pointer(h.w, "pointermove", 2000);
    h.configure(false);
    pointer(h.w, "pointerup", 2000);
    assert.deepEqual(saved().channels[1].position, [0.5, 0.5]);
    assert.equal(d.querySelector("[data-bcmv-positioning]"), null);
    assert.equal(host.style.getPropertyValue("--bcmv-video-position"), "");
    assert.equal(d.querySelector(".bcmv-position-guide"), null);
});

test("right click cancels main and secondary drags without muting or saving the preview", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]"),
        grid = d.querySelector(".bcmv-grid"),
        main = d.querySelector(".webplayer-internal-video"),
        sub = d.querySelector(`[data-bcmv-channel="${B}"] video`);
    const bounds = () => ({ left: 0, top: 0, width: 900, height: 900 });
    host.getBoundingClientRect = grid.getBoundingClientRect = bounds;
    sub.dispatchEvent(new h.w.Event("resize"));
    const saved = () => h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    const pointer = (target, type, altKey, x, y) =>
        target.dispatchEvent(
            new h.w.MouseEvent(type, {
                button: 0,
                buttons: type === "pointerup" ? 0 : 1,
                altKey,
                clientX: x,
                clientY: y,
                bubbles: true,
                cancelable: true,
            })
        );
    const context = (target, altKey) =>
        target.dispatchEvent(
            new h.w.MouseEvent("contextmenu", {
                button: 2,
                buttons: 1,
                altKey,
                bubbles: true,
                cancelable: true,
            })
        );
    for (const [video, altKey, x, y, xx, yy] of [
        [main, true, 300, 300, 300, 550],
        [sub, true, 750, 150, 750, 0],
        [sub, false, 750, 150, 750, 450],
    ]) {
        const original = saved(),
            muted = video.muted;
        const cell = d.querySelector(`[data-bcmv-channel="${video === main ? A : B}"]`),
            before = cell.style.cssText;
        pointer(video, "pointerdown", altKey, x, y);
        pointer(h.w, "pointermove", altKey, xx, yy);
        assert.ok(d.querySelector(".bcmv-position-guide, .bcmv-drop-preview"));
        assert.equal(context(video, altKey), false, "the cancellation consumes the context menu");
        assert.equal(d.querySelector(".bcmv-position-guide, .bcmv-drop-preview"), null);
        assert.equal(d.querySelector(".bcmv-panel").hidden, true, "cancelling a drag must not open settings");
        assert.equal(cell.style.cssText, before);
        pointer(h.w, "pointerup", altKey, xx, yy);
        assert.equal(saved(), original, "releasing the left button after cancellation must not commit");
        assert.equal(video.muted, muted);
    }
    const muted = sub.muted;
    context(sub, false);
    assert.equal(sub.muted, !muted, "ordinary right click toggles secondary audio");
    assert.equal(d.querySelector(".bcmv-panel").hidden, true);
    assert.equal(context(main, false), true, "the temporary context menu listener is removed");
    pointer(sub, "pointerdown", true, 750, 150);
    pointer(h.w, "pointermove", true, 750, 0);
    h.configure(false);
    assert.equal(context(main, true), true, "disabling the feature removes the cancellation listener");
});

function freeWindowControls(
    h,
    { left = 0, top = 0, width = 900, height = 506.25, viewportWidth = 900, viewportHeight = 506.25 } = {}
) {
    const d = h.w.document;
    const host = d.querySelector("[data-bcmv-host]");
    Object.defineProperties(h.w, {
        innerWidth: { configurable: true, value: viewportWidth },
        innerHeight: { configurable: true, value: viewportHeight },
    });
    const bounds = { left, top, right: left + width, bottom: top + height, width, height };
    host.getBoundingClientRect = () =>
        host.hasAttribute("data-bcmv-viewport")
            ? {
                  left: 0,
                  top: 0,
                  right: h.w.innerWidth,
                  bottom: h.w.innerHeight,
                  width: h.w.innerWidth,
                  height: h.w.innerHeight,
              }
            : bounds;
    d.querySelector(".bcmv-grid").getBoundingClientRect = host.getBoundingClientRect;
    const cell = (id) => d.querySelector(`[data-bcmv-channel="${id}"]`);
    const video = (id) => (id === A ? d.querySelector(".webplayer-internal-video") : cell(id).querySelector("video"));
    for (const element of d.querySelectorAll("video")) {
        Object.defineProperties(element, {
            videoWidth: { configurable: true, value: 1920 },
            videoHeight: { configurable: true, value: 1080 },
        });
        element.dispatchEvent(new h.w.Event("resize"));
    }
    const pointer = (target, type, x, y, pointerId = 1) => {
        const event = new h.w.MouseEvent(type, { button: 0, bubbles: true, cancelable: true, clientX: x, clientY: y });
        Object.defineProperty(event, "pointerId", { value: pointerId });
        target.dispatchEvent(event);
        return event;
    };
    const rect = (id) => ["left", "top", "width", "height"].map((name) => parseFloat(cell(id).style[name]) / 100);
    const saved = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const toggle = () => {
        if (d.querySelector(".bcmv-panel").hidden) h.click("controls");
        h.click("free-layout");
    };
    return { d, host, bounds, cell, video, pointer, rect, saved, toggle };
}

test("the focused split cell follows the replay arrow direction without changing the live route", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const f = freeWindowControls(h);
    const first = f.rect(B);
    const second = f.rect(C);
    const videos = [f.video(A), f.video(B), f.video(C)];
    const route = h.w.location.href;
    const key = (key, extra = {}) =>
        f.cell(B).dispatchEvent(new h.w.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
    f.cell(B).focus();
    assert.equal(key("ArrowDown", { altKey: true }), true);
    assert.deepEqual(f.rect(B), first);
    assert.equal(key("ArrowDown"), false);
    assert.deepEqual([f.rect(B), f.rect(C)], [second, first]);
    assert.equal(key("ArrowUp"), false);
    assert.deepEqual(f.rect(B), first);
    assert.equal(key("ArrowLeft"), false);
    assert.ok(f.rect(A)[0] > f.rect(B)[0]);
    assert.equal(f.d.activeElement, f.cell(B));
    assert.equal(h.w.location.href, route);
    assert.deepEqual([f.video(A), f.video(B), f.video(C)], videos);
});

test("removing the last live secondary discards its split before another stream is added", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h);
    const before = [f.rect(A), f.rect(B)];
    const main = f.video(A);
    f.pointer(f.d.querySelector('.bcmv-separator[data-path="ra"]'), "pointerdown", 600, 100);
    f.pointer(h.w, "pointerup", 450, 100);
    assert.equal(f.saved().customLayout, true);
    h.click("remove", B);
    assert.equal(f.saved().customLayout, false);
    assert.equal(f.saved().dockTree, A);
    await h.add(C);
    assert.deepEqual([f.rect(A), f.rect(C)], before);
    assert.equal(f.video(A), main);
    const old = setup(t, {
        savedSession: { ...f.saved(), channels: [{ id: A }], dockTree: A, customLayout: true },
    });
    await tick();
    await old.add(B);
    assert.equal(JSON.parse(old.w.sessionStorage.getItem("betterChzzkMultiviewSession")).dockTree.a.a, A);
});

test("an unexpected live popover close restores split controls without losing saved windows or playback", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h);
    const split = [f.rect(A), f.rect(B)];
    const videos = [f.video(A), f.video(B)];
    f.toggle();
    f.pointer(f.video(B), "pointerdown", 750, 90);
    f.pointer(h.w, "pointermove", 550, 200);
    f.pointer(h.w, "pointerup", 550, 200);
    const moved = f.saved().freeWindows;
    const movedRect = f.rect(B);
    assert.notDeepEqual(movedRect, split[1]);
    const requests = h.requests.length;
    const closed = () => {
        const event = new h.w.Event("toggle");
        Object.defineProperty(event, "newState", { value: "closed" });
        f.host.dispatchEvent(event);
    };
    const matches = f.host.matches.bind(f.host);
    f.host.matches = (selector) => (selector === ":popover-open" ? h.popovers.has(f.host) : matches(selector));
    closed();
    assert.equal(f.saved().freeLayoutEnabled, true, "a delayed close cannot hide a reopened layer");
    f.pointer(f.video(B), "pointerdown", 550, 200);
    f.pointer(h.w, "pointermove", 200, 350);
    f.host.hidePopover();
    closed();
    f.pointer(h.w, "pointerup", 200, 350);
    assert.equal(f.host.hasAttribute("popover"), false);
    assert.equal(f.host.hasAttribute("data-bcmv-viewport"), false);
    assert.equal(f.saved().freeLayoutEnabled, false);
    assert.deepEqual([f.rect(A), f.rect(B)], split);
    assert.deepEqual(f.saved().freeWindows, moved);
    assert.ok(f.d.querySelector(".bcmv-separator"));
    f.toggle();
    assert.deepEqual(f.saved().freeWindows, moved);
    assert.deepEqual(f.rect(B), movedRect);
    assert.deepEqual([f.video(A), f.video(B)], videos);
    assert.equal(h.requests.length, requests);
});

test("live mini player suspends the layout and restores free windows on return", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h);
    const native = f.d.querySelector("[data-bcmv-native]");
    f.toggle();
    const saved = f.saved();
    for (const mode of ["miniplayer", "pip_mode"]) {
        native.classList.add(mode);
        await tick();
        assert.equal(h.popovers.has(f.host), false);
        assert.equal(f.host.hasAttribute("data-bcmv-suspended"), true);
        assert.equal(f.d.querySelector(".bcmv-panel").hidden, true);
        assert.equal(f.d.querySelector(".bcmv-separator"), null);
        native.classList.remove(mode);
        await tick();
        assert.equal(h.popovers.has(f.host), true);
        assert.equal(f.host.hasAttribute("data-bcmv-suspended"), false);
        assert.deepEqual(f.saved(), saved);
    }
});

test("free layout switch preserves dock layout and playback while independent windows move, overlap and restore", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const f = freeWindowControls(h);
    const initial = [A, B, C].map(f.rect),
        dock = f.saved().dockTree;
    const videos = [A, B, C].map(f.video),
        requests = h.requests.length,
        players = h.instances.length;
    assert.equal(f.saved().freeLayoutEnabled, false);
    f.toggle();
    const toggle = f.d.querySelector('[role="switch"][aria-label="자유 배치"]');
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    assert.equal(f.d.activeElement, toggle);
    assert.equal(f.d.querySelectorAll(".bcmv-separator").length, 0);
    assert.equal(f.d.querySelectorAll(".bcmv-corner").length, 12);
    const corner = h.w.getComputedStyle(f.cell(B).querySelector(".bcmv-corner"));
    assert.deepEqual([corner.inlineSize, corner.blockSize], ["20px", "20px"]);
    assert.deepEqual([A, B, C].map(f.rect), initial);
    f.pointer(f.video(B), "pointerdown", 750, 80);
    const before = f.saved().freeWindows;
    f.pointer(h.w, "pointermove", 300, 220);
    assert.deepEqual(f.saved().freeWindows, before, "moving previews must not be saved");
    assert.deepEqual(f.rect(A), initial[0]);
    assert.deepEqual(f.rect(C), initial[2]);
    assert.ok(f.rect(B)[0] < initial[0][2], "windows may overlap the main without docking");
    f.pointer(h.w, "pointerup", 300, 220);
    const moved = f.rect(B),
        windows = f.saved().freeWindows;
    assert.deepEqual(f.saved().dockTree, dock);
    assert.equal(f.saved().freeWindows.at(-1).id, B);
    f.toggle();
    assert.equal(f.host.hasAttribute("data-bcmv-free"), false);
    assert.deepEqual([A, B, C].map(f.rect), initial);
    f.toggle();
    assert.deepEqual(f.rect(B), moved);
    assert.deepEqual(f.saved().freeWindows, windows);
    assert.deepEqual([A, B, C].map(f.video), videos);
    assert.equal(h.requests.length, requests);
    assert.equal(h.instances.length, players);
    const restored = setup(t, { savedSession: f.saved() });
    await tick();
    const next = freeWindowControls(restored);
    assert.equal(next.saved().freeLayoutEnabled, true);
    assert.deepEqual(next.rect(B), moved);
});

test("resetting enlarged free windows restores player-sized geometry immediately and keeps it through redraw and restore", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    await h.add(C);
    const bounds = { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 };
    const f = freeWindowControls(h, bounds);
    const ids = [A, B, C],
        dockRects = ids.map(f.rect),
        videos = ids.map(f.video),
        requests = h.requests.length,
        players = h.instances.length;
    f.toggle();
    const initial = ids.map(f.rect);
    for (const [index, id] of ids.entries()) {
        const [left, top, width, height] = f.rect(id);
        const x = (left + width) * bounds.viewportWidth,
            y = (top + height) * bounds.viewportHeight;
        f.pointer(f.cell(id).querySelector('[data-corner="se"]'), "pointerdown", x, y);
        f.pointer(h.w, "pointermove", x + 160, y + 90);
        f.pointer(h.w, "pointerup", x + 160, y + 90);
        assert.ok(f.rect(id)[2] > initial[index][2], "each window is enlarged before resetting");
    }
    const audio = videos.map((video) => ({ volume: video.volume, muted: video.muted }));
    const assertRects = (controls, expected, message) => {
        for (const [index, id] of ids.entries())
            assert.ok(
                controls.rect(id).every((value, axis) => Math.abs(value - expected[index][axis]) < 1e-8),
                `${id[0]} ${message}: ${controls.rect(id)} instead of ${expected[index]}`
            );
    };
    h.click("controls");
    h.click("reset-layout");
    assertRects(f, initial, "reset applies the final position and size before any later event");
    assert.equal(f.saved().freeLayoutEnabled, true);
    assert.equal(f.d.activeElement.dataset.action, "reset-layout");
    for (const [index, id] of ids.entries()) {
        const saved = f.saved().freeWindows.find((entry) => entry.id === id).rect;
        assert.ok(saved.every((value, axis) => Math.abs(value - initial[index][axis]) < 1e-8));
        f.video(id).dispatchEvent(new h.w.Event("resize"));
    }
    assertRects(f, initial, "a later video resize cannot shrink or move the reset windows again");
    f.toggle();
    assertRects(f, dockRects, "disabling free mode restores the default split layout");
    f.toggle();
    assertRects(f, initial, "reenabling free mode restores the reset windows");
    assert.deepEqual(ids.map(f.video), videos);
    assert.deepEqual(
        videos.map((video) => ({ volume: video.volume, muted: video.muted })),
        audio
    );
    assert.equal(h.requests.length, requests);
    assert.equal(h.instances.length, players);
    const restored = setup(t, { savedSession: f.saved() });
    await tick();
    assertRects(freeWindowControls(restored, bounds), initial, "a refreshed tab keeps the reset geometry");
});

test("free window corners resize one video within bounds, keep aspect and allow keyboard moves", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h);
    f.toggle();
    const main = f.rect(A);
    f.pointer(f.cell(B).querySelector('[data-corner="sw"]'), "pointerdown", 600, 168.75);
    const before = f.saved().freeWindows;
    f.pointer(h.w, "pointermove", 450, 253.125);
    assert.deepEqual(f.saved().freeWindows, before);
    assert.ok(f.rect(B)[2] > 1 / 3);
    assert.deepEqual(f.rect(A), main);
    f.pointer(h.w, "pointerup", 450, 253.125);
    const [x, y, w, height] = f.rect(B);
    assert.ok(Math.abs((w * f.bounds.width) / (height * f.bounds.height) - 16 / 9) < 1e-8);
    assert.ok(x >= 0 && y >= 0 && x + w <= 1 && y + height <= 1);
    f.cell(A).focus();
    assert.ok(Number(f.host.style.getPropertyValue("--bcmv-main-layer")) > Number(f.cell(B).style.zIndex));
    const key = (target, name) =>
        target.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    key(f.cell(A), "ArrowRight");
    assert.ok(f.rect(A)[0] > main[0]);
    const width = f.rect(A)[2];
    key(f.cell(A).querySelector('[data-corner="se"]'), "ArrowLeft");
    assert.ok(f.rect(A)[2] < width);
    f.pointer(f.video(B), "pointerdown", 700, 100);
    f.pointer(h.w, "pointermove", 9000, -9000);
    f.pointer(h.w, "pointerup", 9000, -9000);
    assert.ok(Math.abs(f.rect(B)[0] + f.rect(B)[2] - 1) < 1e-8);
    assert.equal(f.rect(B)[1], 0);
    for (const corner of ["nw", "ne", "sw", "se"]) {
        const resized = h.w.CheeseSpanner.multiviewModel.resizeWindow([0.2, 0.2, 0.3, 0.3], corner, -20, 20, f.bounds);
        assert.ok(resized.every(Number.isFinite));
        assert.ok(
            resized[0] >= 0 &&
                resized[1] >= 0 &&
                resized[0] + resized[2] <= 1 + 1e-8 &&
                resized[1] + resized[3] <= 1 + 1e-8
        );
        assert.ok(Math.abs(resized[2] / resized[3] - 1) < 1e-8);
    }
});

test("free window previews cancel on Escape, right click, pointer loss, blur and disabling without saving geometry", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h);
    f.toggle();
    for (const kind of ["move", "resize"]) {
        for (const cancel of ["Escape", "contextmenu", "pointercancel", "lostpointercapture", "blur", "hidden"]) {
            const origin = kind === "move" ? f.video(B) : f.cell(B).querySelector('[data-corner="sw"]');
            f.pointer(origin, "pointerdown", 600, 168.75);
            const before = f.saved().freeWindows,
                rect = f.rect(B),
                muted = f.video(B).muted;
            f.pointer(h.w, "pointermove", 480, 235);
            if (cancel === "Escape")
                origin.dispatchEvent(
                    new h.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
                );
            else if (cancel === "contextmenu")
                origin.dispatchEvent(new h.w.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
            else if (cancel === "pointercancel") f.pointer(h.w, cancel, 480, 235);
            else if (cancel === "lostpointercapture")
                f.pointer(f.d.querySelector(".bcmv-grid").parentElement, cancel, 480, 235);
            else if (cancel === "hidden") {
                Object.defineProperty(f.d, "hidden", { configurable: true, value: true });
                f.d.dispatchEvent(new h.w.Event("visibilitychange"));
                Object.defineProperty(f.d, "hidden", { configurable: true, value: false });
            } else h.w.dispatchEvent(new h.w.Event("blur"));
            f.pointer(h.w, "pointerup", 480, 235);
            assert.deepEqual(f.rect(B), rect, `${kind} ${cancel} restores the starting box`);
            assert.deepEqual(f.saved().freeWindows, before);
            assert.equal(f.video(B).muted, muted);
        }
    }
    f.pointer(f.video(B), "pointerdown", 650, 80);
    const before = f.saved().freeWindows;
    f.pointer(h.w, "pointermove", 500, 250);
    f.toggle();
    f.pointer(h.w, "pointerup", 500, 250);
    assert.deepEqual(f.saved().freeWindows, before);
    assert.equal(f.saved().freeLayoutEnabled, false);
    f.toggle();
    f.pointer(f.video(B), "pointerdown", 650, 80);
    f.pointer(h.w, "pointermove", 500, 250);
    h.configure(false);
    f.pointer(h.w, "pointerup", 500, 250);
    assert.equal(f.d.querySelector("[data-bcmv-free]"), null);
    assert.equal(f.host.style.getPropertyValue("--bcmv-main-layer"), "");
    assert.deepEqual(f.saved().freeWindows, before);
});

test("free windows retain positions through stream addition, removal, remount and main promotion", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h);
    f.toggle();
    f.pointer(f.video(B), "pointerdown", 700, 80);
    f.pointer(h.w, "pointermove", 500, 220);
    f.pointer(h.w, "pointerup", 500, 220);
    const moved = f.rect(B),
        main = f.rect(A),
        original = f.video(B);
    await h.add(C);
    assert.deepEqual(f.rect(B), moved);
    assert.equal(f.video(B), original);
    h.click("remove", C);
    assert.deepEqual(f.rect(B), moved);
    assert.equal(
        f.saved().freeWindows.some((entry) => entry.id === C),
        false
    );
    const native = f.d.querySelector(".chzzk_player"),
        replacement = native.cloneNode(true);
    native.replaceWith(replacement);
    await tick();
    assert.deepEqual(f.rect(B), moved);
    assert.equal(f.video(B), original);
    h.navigate(B);
    await tick();
    const promoted = f.saved();
    assert.equal(promoted.freeLayoutEnabled, true);
    for (const [id, expected] of [
        [B, main],
        [A, moved],
    ]) {
        const actual = promoted.freeWindows.find((entry) => entry.id === id).rect;
        assert.ok(actual.every((value, axis) => Math.abs(value - expected[axis]) < 1e-8));
    }
});

test("free mode list moves retain window geometry and transfer sound to the new occupants", async (t) => {
    const D = "d".repeat(32);
    const h = setup(t);
    await h.start();
    for (const id of [B, C, D]) await h.add(id);
    const f = freeWindowControls(h);
    f.toggle();
    const g = panelGestures(h);
    const ids = g.order().slice(1);
    ids.forEach((id, index) => {
        f.video(id).volume = (index + 1) / 10;
    });
    const boxes = ids.map(f.rect),
        dock = f.saved().dockTree;
    g.start(ids[2]);
    f.video(ids[0]).muted = !f.video(ids[0]).muted;
    g.pointer("pointermove", ids[0]);
    g.pointer("pointerup", ids[0]);
    const next = g.order().slice(1);
    assert.deepEqual(next, [ids[2], ids[0], ids[1]]);
    assert.deepEqual(next.map(f.rect), boxes);
    assert.deepEqual(
        next.map((id) => f.video(id).volume),
        [0.1, 0.2, 0.3]
    );
    assert.deepEqual(f.saved().dockTree, dock);
});

test("free windows leave the player for the sidebar and chat without moving the native DOM", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    const native = f.d.querySelector(".chzzk_player"),
        parent = native.parentElement;
    const before = [A, B].map(f.rect),
        dock = f.saved().dockTree;
    const videos = [A, B].map(f.video),
        requests = h.requests.length;
    parent.style.overflow = "hidden";
    parent.parentElement.style.transform = "translateX(0px)";
    f.toggle();
    assert.equal(f.saved().freeWindowSpace, "viewport");
    assert.equal(h.popovers.has(parent), true);
    assert.equal(h.popovers.has(f.d.querySelector(".bcmv-panel")), true);
    const source = f.rect(B);
    assert.ok(Math.abs(source[0] * 1600 - (240 + before[1][0] * 900)) < 1e-8);
    assert.ok(Math.abs(source[1] * 1000 - (60 + before[1][1] * 506.25)) < 1e-8);
    f.pointer(f.video(B), "pointerdown", 990, 150);
    f.pointer(h.w, "pointermove", 1450, 300);
    f.pointer(h.w, "pointerup", 1450, 300);
    assert.ok(f.rect(B)[0] * 1600 > f.bounds.right, "the secondary reaches the chat beyond the player");
    f.pointer(f.video(A), "pointerdown", 400, 200);
    f.pointer(h.w, "pointermove", 20, 300);
    f.pointer(h.w, "pointerup", 20, 300);
    assert.equal(f.rect(A)[0], 0, "the native main can reach the sidebar");
    assert.equal(native.parentElement, parent);
    assert.equal(parent.style.overflow, "hidden", "do not rewrite the site's clipping rules");
    assert.equal(parent.parentElement.style.transform, "translateX(0px)");
    assert.deepEqual([A, B].map(f.video), videos);
    assert.equal(h.requests.length, requests);
    const windows = f.saved().freeWindows;
    f.toggle();
    assert.equal(h.popovers.has(parent), false);
    assert.equal(parent.hasAttribute("popover"), false);
    assert.equal(parent.hasAttribute("data-bcmv-viewport"), false);
    assert.deepEqual(f.saved().dockTree, dock);
    assert.deepEqual([A, B].map(f.rect), before);
    f.toggle();
    assert.deepEqual(f.saved().freeWindows, windows);
});

test("viewport free layout migrates old player coordinates once and preserves them across fullscreen and resize", async (t) => {
    const savedSession = {
        version: 1,
        active: true,
        freeLayoutEnabled: true,
        channels: [A, B].map((id) => ({ id })),
        freeWindows: [
            { id: A, rect: [0, 0, 0.5, 0.5] },
            { id: B, rect: [0.6, 0.6, 0.3, 0.3] },
        ],
    };
    const h = setup(t, { savedSession });
    await tick();
    const f = freeWindowControls(h, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    const migrated = f.saved();
    assert.equal(migrated.freeWindowSpace, "viewport");
    assert.ok(Math.abs(migrated.freeWindows[0].rect[0] - 240 / 1600) < 1e-8);
    assert.ok(Math.abs(migrated.freeWindows[1].rect[0] - 780 / 1600) < 1e-8);
    h.click("controls");
    let fullscreen = f.d.querySelector(".pzp-pc");
    Object.defineProperty(f.d, "fullscreenElement", { configurable: true, get: () => fullscreen });
    f.d.dispatchEvent(new h.w.Event("fullscreenchange"));
    assert.equal(h.popovers.size, 0);
    assert.equal(f.d.querySelector(".bcmv-panel").hidden, true);
    assert.equal(f.host.hasAttribute("data-bcmv-viewport"), false);
    assert.equal(f.saved().freeLayoutEnabled, true);
    assert.deepEqual(f.saved().freeWindows, migrated.freeWindows);
    fullscreen = null;
    f.d.dispatchEvent(new h.w.Event("fullscreenchange"));
    assert.equal(h.popovers.has(f.host), true);
    assert.deepEqual(f.saved().freeWindows, migrated.freeWindows);
    Object.defineProperties(h.w, {
        innerWidth: { configurable: true, value: 800 },
        innerHeight: { configurable: true, value: 600 },
    });
    h.w.dispatchEvent(new h.w.Event("resize"));
    for (const id of [A, B]) {
        const [x, y, width, height] = f.rect(id);
        assert.ok(x >= 0 && y >= 0 && x + width <= 1 + 1e-8 && y + height <= 1 + 1e-8);
    }
    assert.deepEqual(
        f.saved().freeWindows,
        migrated.freeWindows,
        "viewport changes must not overwrite the saved layout"
    );
    h.configure(false);
    assert.equal(h.popovers.size, 0);
    assert.equal(f.host.hasAttribute("popover"), false);
    const next = setup(t, { savedSession: migrated });
    await tick();
    const restored = freeWindowControls(next, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    assert.deepEqual(
        restored.saved().freeWindows,
        migrated.freeWindows,
        "viewport coordinates are never migrated twice"
    );
});

test("a failed page layer leaves playback intact and reports that free layout could not open", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h),
        video = f.video(B),
        requests = h.requests.length;
    for (const togglePopover of [
        undefined,
        () => false,
        () => {
            throw new Error("closed");
        },
    ]) {
        f.host.togglePopover = togglePopover;
        f.toggle();
        assert.equal(f.saved().freeLayoutEnabled, false);
        assert.equal(f.host.hasAttribute("popover"), false);
        assert.equal(f.host.hasAttribute("data-bcmv-viewport"), false);
        assert.equal(f.video(B), video);
        assert.equal(h.requests.length, requests);
        assert.match(f.d.querySelector(".bcmv-panel").textContent, /자유 배치 (열기 실패|사용 불가)/);
    }
});

test("following preview and its hover bridge stay above free windows through layer changes without restarting playback", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    const D = "d".repeat(32);
    f.d.getElementById("sidebar").innerHTML =
        `<nav><section id="following"><strong>팔로잉 채널</strong><ul>` +
        `<li class="following_item" data-bcsf-source-row="1"><a href="/live/${D}">` +
        `<span class="name_text">미리보기 채널</span><span class="live_title">미리보기 방송</span>` +
        `</a></li></ul></section></nav>`;
    const link = f.d.querySelector("#following a"),
        item = link.closest("li");
    item.getBoundingClientRect = () => ({ left: 12, top: 80, right: 196, bottom: 132, width: 184, height: 52 });
    link.getBoundingClientRect = item.getBoundingClientRect;
    h.w.chrome.runtime.getURL = (path) => `chrome-extension://fixture/${path}`;
    const fetchJson = h.w.CheeseSpanner.utils.fetchJson;
    const requests = [];
    h.w.CheeseSpanner.utils.fetchJson = (url, options) => {
        if (!url.includes(`/channels/${D}/`) && !url.includes("/auto-play-info")) return fetchJson(url, options);
        requests.push(url);
        return Promise.resolve({
            content: {
                status: "OPEN",
                liveId: 123,
                liveTitle: "미리보기 방송",
                channel: { channelId: D, channelName: "미리보기 채널" },
                livePlaybackJson: JSON.stringify({
                    media: [{ mediaId: "LLHLS", path: "https://nvelop-livecloud.pstatic.net/preview.m3u8" }],
                }),
            },
        });
    };
    h.evalFile("features/followingPreviewTooltip.js");
    h.setOptions({ followingPreviewTooltipEnabled: true });
    link.dispatchEvent(new h.w.Event("pointerover", { bubbles: true }));
    await waitForCondition(() => {
        const video = f.d.querySelector("#cheese-spanner-following-preview video.bcfp-player");
        return video && h.instances.some((instance) => instance.video === video);
    });
    const tip = f.d.getElementById("cheese-spanner-following-preview"),
        bridge = f.d.querySelector("[data-bcfp-hover-bridge]"),
        video = tip.querySelector("video"),
        previewPlayer = h.instances.find((instance) => instance.video === video),
        calls = requests.length;
    assert.ok(bridge);
    assert.ok(previewPlayer);
    assert.equal(tip.hasAttribute("popover"), false, "ordinary following previews keep their existing layer");
    const aboveFreeWindows = () => {
        const layers = [...h.popovers];
        assert.equal(tip.getAttribute("popover"), "manual");
        assert.equal(bridge.getAttribute("popover"), "manual");
        assert.ok(layers.indexOf(bridge) > layers.indexOf(f.host), "the pointer corridor is above free windows");
        assert.ok(layers.indexOf(tip) > layers.indexOf(bridge), "the preview is above its corridor");
        assert.equal(tip.querySelector("video"), video);
        assert.equal(previewPlayer.destroyed, undefined);
        assert.equal(requests.length, calls, "layer changes do not refetch preview metadata");
    };
    f.toggle();
    aboveFreeWindows();
    f.toggle();
    assert.equal(tip.hasAttribute("popover"), false);
    assert.equal(bridge.hasAttribute("popover"), false);
    assert.equal(h.popovers.has(tip), false);
    assert.equal(h.popovers.has(bridge), false);
    assert.equal(tip.getAttribute("data-show"), "1");
    f.toggle();
    aboveFreeWindows();
    const native = f.d.querySelector(".chzzk_player");
    native.replaceWith(native.cloneNode(true));
    await tick();
    aboveFreeWindows();
    link.dispatchEvent(new h.w.MouseEvent("pointerout", { bubbles: true, relatedTarget: bridge }));
    bridge.dispatchEvent(new h.w.MouseEvent("pointerout", { bubbles: true, relatedTarget: tip }));
    assert.equal(tip.getAttribute("data-show"), "1");
    tip.dispatchEvent(new h.w.MouseEvent("pointerleave", { relatedTarget: f.d.body }));
    assert.equal(h.popovers.has(tip), false);
    assert.equal(h.popovers.has(bridge), false);
    assert.equal(previewPlayer.destroyed, true);
    link.dispatchEvent(new h.w.Event("pointerover", { bubbles: true }));
    assert.equal(h.popovers.has(tip), true, "reopening in free mode raises the preview immediately");
    const nextBridge = f.d.querySelector("[data-bcfp-hover-bridge]");
    h.setOptions({ followingPreviewTooltipEnabled: false });
    assert.equal(f.d.getElementById("cheese-spanner-following-preview"), null);
    assert.equal(h.popovers.has(tip), false);
    assert.equal(h.popovers.has(nextBridge), false);
});

test("free layout ignores malformed session geometry and remains opt-in for existing tabs", (t) => {
    const h = setup(t),
        model = h.w.CheeseSpanner.multiviewModel;
    const base = { version: 1, channels: [A, B].map((id) => ({ id })) };
    assert.equal(model.session(base).freeLayoutEnabled, false);
    const state = model.session({
        ...base,
        freeLayoutEnabled: true,
        freeWindows: [
            { id: A, rect: [0.1, 0.2, 0.4, 0.4] },
            { id: A, rect: [0, 0, 1, 1] },
            { id: B, rect: [0, 0, Infinity, 1] },
            { id: C, rect: [0, 0, 1, 1] },
            { id: B, rect: [0.8, 0, 0.8, 1] },
            { id: B, rect: [0, 0, -1, 0.1] },
        ],
    });
    assert.equal(state.freeWindows.length, 1);
    assert.equal(model.layout(state).cells.length, 2);
    assert.equal(model.layout(state).handles.length, 0);
    assert.deepEqual(Array.from(state.freeWindows[0].rect), [0.1, 0.2, 0.4, 0.4]);
});

test("invalid or old session positions default to centered without invalidating the layout", (t) => {
    const m = setup(t).w.CheeseSpanner.multiviewModel;
    for (const position of [undefined, null, [NaN, Infinity], [-0.1, 1.1], ["0", "1"]]) {
        const normalized = m.session({ version: 1, channels: [{ id: A, position }] });
        assert.deepEqual(Array.from(normalized.channels[0].position), [0.5, 0.5]);
        assert.equal(normalized.dockTree, A);
    }
    assert.deepEqual(
        Array.from(m.session({ version: 1, channels: [{ id: A, position: [0, 1] }] }).channels[0].position),
        [0, 1]
    );
});

test("dragging the empty lower divider to the bottom collapses it, can be cancelled and restores from the tab session", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B, { keepPanelOpen: true });
    const d = h.w.document;
    const host = d.querySelector("[data-bcmv-host]");
    const grid = d.querySelector(".bcmv-grid");
    const bounds = () => ({ left: 0, top: 0, width: 960, height: 540 });
    grid.getBoundingClientRect = host.getBoundingClientRect = bounds;
    const rootDivider = () => grid.querySelector('[data-path="r"]');
    const saved = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const initial = saved().dockTree;
    const video = d.querySelector(`[data-bcmv-channel="${B}"] video`);
    const pointer = (target, type, y) =>
        target.dispatchEvent(
            new h.w.MouseEvent(type, {
                bubbles: true,
                cancelable: true,
                button: 0,
                clientX: 320,
                clientY: y,
            })
        );
    assert.equal(rootDivider().getAttribute("aria-valuemax"), "94");
    pointer(rootDivider(), "pointerdown", 360);
    pointer(h.w, "pointermove", 539);
    assert.equal(rootDivider().dataset.axis, "columns");
    assert.equal(rootDivider().hasAttribute("data-dragging"), false, "the new vertical split is not being dragged");
    pointer(h.w, "pointermove", 490);
    assert.equal(rootDivider().dataset.axis, "rows", "pulling back before release restores the original split");
    pointer(h.w, "pointercancel", 490);
    assert.deepEqual(saved().dockTree, initial);
    assert.equal(rootDivider().getAttribute("aria-valuenow"), "67");
    pointer(rootDivider(), "pointerdown", 360);
    pointer(h.w, "pointermove", 510);
    pointer(h.w, "pointerup", 540);
    const folded = saved();
    assert.equal(folded.dockTree.axis, "columns");
    assert.equal(folded.dockTree.a, A);
    assert.equal(folded.dockTree.b, B);
    assert.equal(grid.querySelectorAll(".bcmv-separator").length, 2);
    assert.equal(host.hasAttribute("data-bcmv-packed"), false, "folding keeps the native frame in charge of sizing");
    assert.equal(host.style.getPropertyValue("--bcmv-packed-aspect"), "");
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"] video`), video);
    const restored = setup(t, { savedSession: folded });
    await tick();
    assert.equal(restored.w.document.querySelectorAll(".bcmv-separator").length, 2);
    h.click("controls");
    h.click("reset-layout");
    assert.deepEqual(saved().dockTree, initial);
    assert.equal(host.hasAttribute("data-bcmv-packed"), false);
    const end = new h.w.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
    assert.equal(rootDivider().dispatchEvent(end), true);
    assert.deepEqual(saved().dockTree, initial);
});

test("pulling the folded live row grip opens empty slots at the pointer and preserves the upper layout", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B, { keepPanelOpen: true });
    const d = h.w.document;
    const host = d.querySelector("[data-bcmv-host]");
    const grid = d.querySelector(".bcmv-grid");
    grid.getBoundingClientRect = host.getBoundingClientRect = () =>
        new h.w.DOMRect(100, 30, 960, host.dataset.bcmvPacked ? 360 : 540);
    const frame = host.getBoundingClientRect();
    const gripY = frame.bottom - 4;
    const halfway = gripY - frame.height / 2;
    const divider = () => grid.querySelector('[data-path="r"]');
    const grip = () => grid.querySelector('[aria-label="접힌 하단 줄 펼치기"]');
    const session = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const key = (target, key) =>
        target.dispatchEvent(new h.w.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    const pointer = (target, type, y) =>
        target.dispatchEvent(new h.w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 580, clientY: y }));
    const fold = (y) => {
        pointer(divider(), "pointerdown", y);
        pointer(h.w, "pointerup", frame.bottom);
    };
    const video = grid.querySelector(`[data-bcmv-channel="${B}"] video`);
    const requests = h.requests.length;

    fold(frame.top + frame.height * (2 / 3));
    const folded = session().dockTree;
    assert.ok(grip());
    assert.equal(grip().tabIndex, -1);
    grip().focus();
    assert.equal(d.activeElement, divider());
    assert.equal(grip().getAttribute("aria-orientation"), "horizontal");
    assert.equal(host.getBoundingClientRect().height, frame.height);
    pointer(grip(), "pointerdown", gripY);
    pointer(h.w, "pointerup", gripY);
    assert.deepEqual(session().dockTree, folded);
    pointer(grip(), "pointerdown", gripY);
    pointer(h.w, "pointermove", halfway);
    assert.equal(divider().getAttribute("aria-valuenow"), "50");
    assert.deepEqual(session().dockTree, folded);
    key(d.activeElement, "Escape");
    assert.equal(host.getBoundingClientRect().height, frame.height);
    assert.notEqual(d.activeElement, grip());

    pointer(grip(), "pointerdown", gripY);
    pointer(h.w, "pointerup", halfway);
    const opened = session();
    assert.equal(opened.dockTree.ratio, 0.5);
    assert.deepEqual(opened.dockTree.a, folded);
    assert.equal(h.w.CheeseSpanner.multiviewModel.treeLayout(opened.dockTree.b).cells.filter((c) => !c.id).length, 3);
    const restored = setup(t, { savedSession: opened });
    await tick();
    assert.equal(restored.w.document.querySelector('.bcmv-grid [data-path="r"]').getAttribute("aria-valuenow"), "50");

    fold(halfway + 4);
    assert.equal(key(grip(), "ArrowUp"), true, "the grip leaves the arrow key available to the page");
    assert.deepEqual(session().dockTree, folded);
    assert.equal(host.getBoundingClientRect().height, frame.height);
    assert.equal(grid.querySelector(`[data-bcmv-channel="${B}"] video`), video);
    assert.equal(h.requests.length, requests);
});

test("dragging a live video against its own folded bottom edge reopens the row and commits only the chosen slot", async (t) => {
    const packed = { axis: "columns", ratio: 2 / 3, a: A, b: B };
    const h = setup(t, {
        savedSession: {
            version: 1,
            layoutVersion: 3,
            active: true,
            customLayout: true,
            channels: [{ id: A }, { id: B }],
            dockTree: packed,
        },
    });
    await tick();
    const d = h.w.document;
    const host = d.querySelector("[data-bcmv-host]");
    const grid = d.querySelector(".bcmv-grid");
    grid.getBoundingClientRect = host.getBoundingClientRect = () =>
        new h.w.DOMRect(0, 0, 960, host.dataset.bcmvPacked ? 360 : 540);
    assert.equal(host.getBoundingClientRect().height, 540, "a restored folded layout uses the full native frame");
    const bottom = host.getBoundingClientRect().bottom;
    const video = grid.querySelector(`[data-bcmv-channel="${B}"] video`);
    const divider = () => grid.querySelector('[data-path="r"]');
    const guide = () => grid.querySelector(".bcmv-drop-preview");
    const savedTree = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession")).dockTree;
    const pointer = (target, type, x, y) =>
        target.dispatchEvent(
            new h.w.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y })
        );
    const start = () => pointer(video, "pointerdown", 800, 180);
    const move = (x, y) => pointer(h.w, "pointermove", x, y);
    start();
    move(800, bottom + 4);
    assert.equal(guide().textContent, "하단에 배치");
    assert.equal(host.getBoundingClientRect().height, 540);
    move(160, 495);
    assert.equal(parseFloat(guide().style.left), 0);
    assert.deepEqual(savedTree(), packed);
    move(800, 180);
    assert.equal(guide().hidden, true);
    assert.equal(host.getBoundingClientRect().height, 540);
    move(480, bottom - 2);
    h.w.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(guide(), null);
    assert.deepEqual(savedTree(), packed);
    assert.equal(divider().dataset.axis, "columns");

    const requests = h.requests.length;
    start();
    move(800, bottom - 1);
    pointer(h.w, "pointerup", 480, 510);
    const result = savedTree();
    assert.equal(result.axis, "rows");
    assert.equal(result.a.ratio, packed.ratio);
    assert.equal(result.a.a, A);
    assert.equal(result.b.a.b, B);
    assert.equal(divider().dataset.axis, "rows");
    assert.equal(grid.querySelector(`[data-bcmv-channel="${B}"] video`), video);
    assert.equal(h.requests.length, requests);
    assert.equal(h.w.location.pathname, `/live/${A}`);
    assert.equal(h.w.CheeseSpanner.multiviewModel.validTree(result, [{ id: A }, { id: B }]), true);
});

test("a bottom-edge fold keeps occupied lower regions and only edits the selected branch", (t) => {
    const m = setup(t).w.CheeseSpanner.multiviewModel;
    const channels = [A, B, C, "d".repeat(32)].map((id) => ({ id }));
    const tree = m.defaultTree(channels);
    const handle = m.treeLayout(tree).handles[0];
    assert.equal(handle.collapseBelow, false);
    const shrunk = m.resizeSplit(tree, handle, 1);
    assert.equal(shrunk.ratio, handle.upper);
    assert.equal(m.validTree(shrunk, channels), true);
    const two = m.defaultTree(channels.slice(0, 2));
    const right = m.treeLayout(two).handles.find((item) => item.key === "rab");
    const changed = m.resizeSplit(two, right, 1);
    assert.equal(changed.a.b, B);
    assert.equal(changed.a.a, A);
    assert.equal(changed.b, two.b);
    assert.equal(changed.ratio, two.ratio);
});

test("the bottom grip appears only when the layout has no open bottom row", (t) => {
    const m = setup(t).w.CheeseSpanner.multiviewModel;
    const channels = [A, B, C, "d".repeat(32), "e".repeat(32), "f".repeat(32)].map((id) => ({ id }));
    const full = m.defaultTree(channels);
    const grip = (tree) => m.splitLayout(tree).handles.find((item) => item.key === "bottom");
    assert.equal(grip(full), undefined);
    const stacked = { axis: "rows", ratio: 0.4, a: A, b: B };
    assert.equal(grip(stacked), undefined, "an unmarked saved stack already has a lower row");
    const sideBySide = { axis: "columns", ratio: 0.6, a: A, b: B };
    const withLowerRow = m.resizeSplit(sideBySide, grip(sideBySide), 0.55);
    assert.equal(grip(withLowerRow), undefined);
    const filled = channels.slice(2, 5).reduce((tree, { id }) => m.addTree(tree, id, A), withLowerRow);
    assert.ok(m.treeLayout(filled).cells.every(({ id }) => id));
    assert.equal(grip(filled), undefined, "filling all three lower slots keeps the row open");
    const withEmptyRow = { axis: "rows", ratio: 0.7, a: full, b: null };
    const folded = m.resizeSplit(withEmptyRow, m.splitLayout(withEmptyRow).handles[0], 1);
    const restored = m.session({ version: 1, layoutVersion: 3, customLayout: true, channels, dockTree: folded });
    const handle = grip(restored.dockTree);
    assert.ok(handle);
    const opened = m.resizeSplit(restored.dockTree, handle, 0.55);
    assert.equal(m.validTree(opened, channels), true);
    assert.deepEqual(m.treeLayout(opened.a).cells, m.treeLayout(full).cells);
    assert.equal(m.treeLayout(opened.b).cells.length, 3);
    assert.equal(grip(opened), undefined);
});

test("main keeps its four-cell size and user resizing survives stream additions and removals", async (t) => {
    const h = setup(t),
        m = h.w.CheeseSpanner.multiviewModel;
    for (let count = 1; count <= 6; count += 1) {
        const defaults = m.autoSplits(count);
        for (const { columns, rows } of [defaults, { columns: [0.3, 0.65], rows: [0.4, 0.75] }]) {
            const entries = Array.from({ length: count }, (_, i) => ({ id: i.toString(16).repeat(32) }));
            const view = m.treeLayout(m.defaultTree(entries, columns, rows));
            assert.equal(view.cells.filter((item) => item.id).length, count);
            const cells = view.cells.map((item) => item.rect);
            let area = 0;
            for (const [i, [x, y, width, height]] of cells.entries()) {
                assert.ok(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1);
                area += width * height;
                for (const [xx, yy, ww, hh] of cells.slice(i + 1))
                    assert.ok(
                        Math.min(x + width, xx + ww) - Math.max(x, xx) < 1e-9 ||
                            Math.min(y + height, yy + hh) - Math.max(y, yy) < 1e-9
                    );
            }
            const expectedArea = 1;
            assert.ok(Math.abs(area - expectedArea) < 1e-9, "unused space must not enlarge the main video");
            if (count > 1) {
                assert.equal(cells[0][2], columns[1]);
                assert.equal(cells[0][3], rows[1]);
                assert.equal(defaults.columns[1], 2 / 3);
                assert.equal(defaults.rows[1], 2 / 3);
            }
        }
    }
    await h.start();
    const d = h.w.document;
    assert.equal(d.querySelectorAll(".bcmv-cell").length, 1);
    assert.equal(d.querySelector('.bcmv-cell[data-main="1"]').style.width, "100%");
    assert.equal(d.querySelectorAll(".bcmv-separator").length, 0);
    assert.equal(d.querySelector("#cheese-spanner-multiview-add"), null);
    assert.equal(d.querySelector('.bcmv-panel input[name="liveUrl"]'), null);
    assert.equal(d.querySelector('[data-action="add"]').getAttribute("aria-expanded"), "false");
    await h.add(B);
    h.click("controls");
    assert.ok(d.querySelector('.bcmv-panel-header [data-action="add"]'));
    const handle = d.querySelector('.bcmv-separator[data-path="ra"]');
    handle.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    const mainWidth = d.querySelector('.bcmv-cell[data-main="1"]').style.width;
    for (const id of [C, "d".repeat(32), "e".repeat(32), "f".repeat(32)]) {
        await h.add(id);
        assert.equal(d.querySelectorAll(".bcmv-cell").length, h.instances.length + 1);
        assert.equal(d.querySelector(".bcmv-empty"), null);
        assert.equal(d.querySelector('.bcmv-cell[data-main="1"]').style.width, mainWidth);
    }
    const retained = d.querySelector(`[data-bcmv-channel="${B}"] video`);
    h.click("controls");
    h.click("remove", C);
    assert.equal(d.querySelectorAll(".bcmv-cell").length, 5);
    assert.equal(d.querySelector('.bcmv-cell[data-main="1"]').style.width, mainWidth);
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"] video`), retained);
    const saved = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const resumed = setup(t, { savedSession: saved });
    await tick();
    assert.equal(resumed.w.document.querySelectorAll(".bcmv-cell").length, 5);
    assert.equal(saved.layoutVersion, 3);
    assert.equal(resumed.w.document.querySelector('.bcmv-cell[data-main="1"]').style.width, mainWidth);
    h.click("toggle-multiview");
    assert.equal(d.querySelector("#cheese-spanner-multiview-add"), null);
});

test("multiview validates URLs, bounded session layout, stored delay and seekable gaps", (t) => {
    const { w } = setup(t);
    const m = w.CheeseSpanner.multiviewModel;
    assert.equal(m.channelFromUrl(`https://chzzk.naver.com/live/${A}`), A);
    for (const url of [
        `https://evil.test/live/${A}`,
        `https://chzzk.naver.com@evil.test/live/${A}`,
        `http://chzzk.naver.com/live/${A}`,
    ])
        assert.equal(m.channelFromUrl(url), null);
    for (const delay of [-1, Infinity, "3", null]) assert.equal(m.readDelay({ version: 1, delaySeconds: delay }), 0);
    assert.equal(m.readDelay({ version: 2, delaySeconds: 3 }), 0);
    assert.equal(m.readDelay({ version: 1, delaySeconds: 3.2 }), 3.2);
    const normalized = m.session({
        version: 1,
        active: true,
        columns: [0, 1],
        channels: Array.from({ length: 12 }, (_, i) => ({ id: i.toString(16).repeat(32) })),
    });
    assert.equal(normalized.channels.length, 6);
    assert.equal(normalized.columns[0], 1 / 3);
    const v = {
        readyState: 4,
        duration: Infinity,
        seekable: { length: 2, start: (i) => [0, 90][i], end: (i) => [70, 100][i] },
    };
    assert.equal(m.seekTarget(v, 20).state, "range");
    assert.equal(m.seekTarget(v, 40).target, 60);
    assert.equal(m.seekTarget(v, 0, 97).target, 97);
    assert.equal(m.seekTarget({ ...v, duration: 100 }, 1).state, "unsupported");
});

test("six slots preserve native tree; additions reject duplicates and overflow; secondary videos are excluded", async (t) => {
    const h = setup(t);
    const { w } = h,
        original = w.document.querySelector(".chzzk_player"),
        parent = original.parentElement;
    await h.start();
    await h.add(B);
    await h.add(B);
    assert.match(w.document.querySelector(".bcmv-panel").textContent, /이미 추가/);
    for (const digit of ["c", "d", "e", "f"]) await h.add(digit.repeat(32));
    await h.add("1".repeat(32));
    assert.match(w.document.querySelector(".bcmv-panel").textContent, /최대 6개/);
    assert.equal(w.document.querySelectorAll("[data-bcmv-video]").length, 5);
    assert.equal(original.parentElement, parent);
    assert.equal(w.document.getElementById("native-info").textContent, "원래 방송 제목과 상호작용");
    assert.equal(w.CheeseSpanner.utils.getMainVideoElement(), original.querySelector("video"));
    assert.equal(
        h.instances.every((hls) => !hls.config.enableWorker && hls.config.maxLiveSyncPlaybackRate === 1),
        true
    );
});

function linkTransfer(h, value, { type = "text/uri-list", files = false } = {}) {
    const data = {
        readable: false,
        reads: 0,
        types: files ? ["Files", type] : [type],
        effectAllowed: "copyLink",
        dropEffect: "none",
        getData(format) {
            this.reads++;
            assert.ok(this.readable, "dragover cannot read protected URL data");
            return format === type ? value : "";
        },
    };
    return {
        data,
        send(eventType, target, relatedTarget = null, { x = 100, y = 100 } = {}) {
            data.readable = eventType === "drop";
            const event = new h.w.MouseEvent(eventType, {
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
                relatedTarget,
            });
            Object.defineProperty(event, "dataTransfer", { value: data });
            target.dispatchEvent(event);
            return event;
        },
    };
}

test("free layout URL drag previews a default secondary at the pointer and drops outside existing windows", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    f.toggle();
    f.pointer(f.cell(B).querySelector('[data-corner="se"]'), "pointerdown", 1140, 228.75);
    f.pointer(h.w, "pointermove", 1320, 330);
    f.pointer(h.w, "pointerup", 1320, 330);
    const before = f.saved(),
        boxes = [A, B].map(f.rect),
        videos = [A, B].map(f.video),
        requests = h.requests.length,
        instances = h.instances.length;
    const link = f.d.createElement("a");
    link.href = `https://chzzk.naver.com/live/${C}`;
    f.d.getElementById("sidebar").append(link);
    const transfer = linkTransfer(h, link.href);
    transfer.send("dragstart", link);
    assert.equal(transfer.send("dragenter", f.d.body, null, { x: 800, y: 720 }).defaultPrevented, true);
    const hint = f.d.querySelector(".bcmv-add-drop");
    assert.ok(hint);
    const hintRect = () => ["left", "top", "width", "height"].map((name) => parseFloat(hint.style[name]) / 100);
    const assertRect = (actual, expected) =>
        assert.ok(
            actual.every((value, axis) => Math.abs(value - expected[axis]) < 1e-8),
            `${actual} != ${expected}`
        );
    assertRect(hintRect(), [650 / 1600, 635.625 / 1000, 300 / 1600, 168.75 / 1000]);
    assert.equal(transfer.data.reads, 0);
    assert.equal(transfer.data.dropEffect, "copy");
    transfer.send("dragleave", f.d.body, f.d.getElementById("aside-chatting"));
    transfer.send("dragover", f.d.getElementById("aside-chatting"), null, { x: 1420, y: 350 });
    assert.equal(f.d.querySelector(".bcmv-add-drop"), hint, "pointer moves reuse one preview");
    const target = [1270 / 1600, 265.625 / 1000, 300 / 1600, 168.75 / 1000];
    assertRect(hintRect(), target);
    assert.deepEqual(f.saved(), before, "preview does not save or rearrange the current windows");
    assert.equal(h.requests.length, requests, "preview never starts playback or a metadata request");
    assert.equal(h.instances.length, instances);
    transfer.send("drop", f.d.getElementById("aside-chatting"), null, { x: 1420, y: 350 });
    await tick();
    assert.equal(f.d.querySelector(".bcmv-add-drop"), null);
    assertRect(f.rect(C), target);
    assert.deepEqual([A, B].map(f.rect), boxes);
    assert.deepEqual([A, B].map(f.video), videos);
    assert.equal(f.video(C).muted, true);
    assert.equal(f.saved().freeWindows.at(-1).id, C, "the added window starts in front");
    assert.equal(h.requests.length, requests + 1);
    assert.equal(h.instances.length, instances + 1);
    assert.equal(h.w.location.href, `https://chzzk.naver.com/live/${A}`);
    const restored = setup(t, { savedSession: f.saved() });
    await tick();
    const next = freeWindowControls(restored, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    assertRect(next.rect(C), target);
});

test("free layout URL preview stays on screen and cancels without intercepting editors or inactive page drops", async (t) => {
    const h = setup(t);
    await h.start();
    h.click("controls");
    const f = freeWindowControls(h, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    f.toggle();
    const transfer = linkTransfer(h, `https://chzzk.naver.com/live/${B}`);
    const before = f.saved();
    for (const point of [
        { x: 0, y: 0 },
        { x: 1599, y: 999 },
    ]) {
        assert.equal(transfer.send("dragover", f.d.body, null, point).defaultPrevented, true);
        const hint = f.d.querySelector(".bcmv-add-drop");
        const [x, y, width, height] = ["left", "top", "width", "height"].map(
            (name) => parseFloat(hint.style[name]) / 100
        );
        assert.ok(x >= 0 && y >= 0 && x + width <= 1 + 1e-8 && y + height <= 1 + 1e-8);
        assert.ok(Math.abs(width * 1600 - 300) < 1e-8 && Math.abs(height * 1000 - 168.75) < 1e-8);
    }
    transfer.send("dragleave", f.d.body);
    assert.equal(f.d.querySelector(".bcmv-add-drop"), null);
    transfer.send("dragover", f.d.body);
    transfer.send("dragend", f.d.body);
    assert.equal(f.d.querySelector(".bcmv-add-drop"), null);
    for (const tag of ["input", "textarea", "div"]) {
        const editor = f.d.createElement(tag);
        if (tag === "div") editor.setAttribute("contenteditable", "true");
        f.d.body.append(editor);
        transfer.send("dragover", f.d.body);
        assert.equal(transfer.send("dragover", editor).defaultPrevented, false);
        assert.equal(transfer.send("drop", editor).defaultPrevented, false);
        assert.equal(f.d.querySelector(".bcmv-add-drop"), null);
        editor.remove();
    }
    const files = linkTransfer(h, `https://chzzk.naver.com/live/${B}`, { files: true });
    assert.equal(files.send("drop", f.d.body).defaultPrevented, false);
    assert.equal(files.data.reads, 0);
    assert.deepEqual(f.saved(), before);
    assert.equal(h.requests.length, 1);
    transfer.send("dragover", f.d.body);
    f.toggle();
    assert.equal(f.d.querySelector(".bcmv-add-drop"), null);
    assert.equal(transfer.send("drop", f.d.body).defaultPrevented, false);
    f.toggle();
    transfer.send("dragover", f.d.body);
    h.configure(false);
    assert.equal(f.d.querySelector(".bcmv-add-drop"), null);
    assert.equal(transfer.send("drop", f.d.body).defaultPrevented, false);
});

test("free page drops reject reused sidebar links, remounted players and duplicate channels", async (t) => {
    const h = setup(t);
    await h.start();
    h.click("controls");
    const f = freeWindowControls(h, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    f.toggle();
    const link = f.d.createElement("a");
    link.href = `https://chzzk.naver.com/live/${B}`;
    f.d.getElementById("sidebar").append(link);
    const transfer = linkTransfer(h, link.href);
    transfer.send("dragstart", link);
    transfer.send("dragover", f.d.body);
    link.href = `https://chzzk.naver.com/live/${C}`;
    transfer.send("drop", f.d.body);
    assert.equal(h.requests.length, 1);
    assert.equal(f.d.querySelector(".bcmv-add-drop"), null);
    link.href = `https://chzzk.naver.com/live/${B}`;
    transfer.send("dragstart", link);
    transfer.send("dragover", f.d.body);
    const native = f.d.querySelector(".chzzk_player");
    native.replaceWith(native.cloneNode(true));
    await tick();
    transfer.send("drop", f.d.body);
    assert.equal(f.d.querySelector(`[data-bcmv-channel="${B}"]`), null);
    transfer.send("dragend", f.d.body);
    const duplicate = linkTransfer(h, `https://chzzk.naver.com/live/${A}`);
    link.href = `https://chzzk.naver.com/live/${A}`;
    duplicate.send("dragstart", link);
    duplicate.send("dragover", f.d.body);
    assert.equal(duplicate.data.dropEffect, "none");
    assert.match(f.d.querySelector(".bcmv-add-drop").textContent, /이미 추가/);
    duplicate.send("drop", f.d.body);
    assert.equal(f.d.querySelectorAll(".bcmv-cell").length, 1);
});

test("free page drops leave following folder targets, the chat multiview panel and handled drops to their owners", async (t) => {
    // R2-147: the viewport-wide add drop listens on window capture; it must not take drops that another extension
    // feature receives, and its stopPropagation must not keep them from reaching that feature.
    const h = setup(t);
    await h.start();
    h.click("controls");
    const f = freeWindowControls(h, { left: 240, top: 60, viewportWidth: 1600, viewportHeight: 1000 });
    f.toggle();
    const sidebar = f.d.getElementById("sidebar");
    const folderList = f.d.createElement("ul");
    folderList.setAttribute("data-bcff-list", "1");
    const row = f.d.createElement("li");
    const rowLink = f.d.createElement("a");
    rowLink.href = `https://chzzk.naver.com/live/${C}`;
    row.append(rowLink);
    const newZone = f.d.createElement("li");
    newZone.setAttribute("data-bcff-new-zone", "");
    folderList.append(row, newZone);
    sidebar.append(folderList);
    const chatPanel = f.d.createElement("section");
    chatPanel.id = "cheese-spanner-chat-multiview-panel";
    const chatCell = f.d.createElement("div");
    chatPanel.append(chatCell);
    f.d.body.append(chatPanel);
    const received = [];
    for (const type of ["dragenter", "dragover", "drop"])
        chatPanel.addEventListener(type, (event) => received.push(event.type));
    const before = f.saved(),
        requests = h.requests.length;
    for (const target of [rowLink, newZone, chatCell]) {
        const transfer = linkTransfer(h, rowLink.href);
        transfer.send("dragstart", rowLink);
        for (const type of ["dragenter", "dragover"])
            assert.equal(transfer.send(type, target, null, { x: 800, y: 500 }).defaultPrevented, false);
        assert.equal(f.d.querySelector(".bcmv-add-drop"), null, "no add hint over another feature's drop target");
        assert.equal(transfer.send("drop", target, null, { x: 800, y: 500 }).defaultPrevented, false);
        transfer.send("dragend", rowLink);
    }
    await tick();
    assert.deepEqual(received, ["dragenter", "dragover", "drop"], "the chat multiview panel receives its own drop");
    // A drop that an earlier capture listener (such as a following folder) already accepted is not added again.
    const handled = linkTransfer(h, rowLink.href);
    const event = new h.w.MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 800, clientY: 500 });
    Object.defineProperty(event, "dataTransfer", { value: handled.data });
    handled.data.readable = true;
    event.preventDefault();
    f.d.body.dispatchEvent(event);
    await tick();
    assert.equal(h.requests.length, requests, "no stream was added");
    assert.equal(f.d.querySelector(`[data-bcmv-channel="${C}"]`), null);
    assert.deepEqual(f.saved(), before);
    // Contrast: the same link dropped on the page outside those targets is still added.
    const page = linkTransfer(h, rowLink.href);
    page.send("dragstart", rowLink);
    assert.equal(page.send("dragover", f.d.body, null, { x: 800, y: 500 }).defaultPrevented, true);
    assert.equal(page.send("drop", f.d.body, null, { x: 800, y: 500 }).defaultPrevented, true);
    await tick();
    assert.ok(f.d.querySelector(`[data-bcmv-channel="${C}"]`));
    assert.equal(h.requests.length, requests + 1);
});

test("moving to an unlisted channel in free layout gives it the main window and keeps the old main visible", async (t) => {
    // R2-148: the new main takes over the previous main's free window; the previous main falls back to a secondary slot.
    const D = "d".repeat(32);
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h);
    f.toggle();
    const main = f.rect(A),
        secondary = f.rect(B);
    h.navigate(D);
    await tick();
    const saved = f.saved();
    assert.deepEqual(
        saved.channels.map((entry) => entry.id),
        [D, A, B]
    );
    const windowOf = (id) => saved.freeWindows.find((entry) => entry.id === id)?.rect;
    const close = (actual, expected) => actual.every((value, axis) => Math.abs(value - expected[axis]) < 1e-8);
    assert.ok(windowOf(D) && close(windowOf(D), main), "the new main takes the main window");
    assert.ok(windowOf(A), "the previous main keeps a free window");
    assert.ok(!close(windowOf(A), windowOf(D)), "the previous main is not hidden under the new main");
    assert.ok(!close(f.rect(A), f.rect(D)));
    assert.ok(close(windowOf(B), secondary), "other free windows stay where they were");
});

test("moving to an unlisted channel in free layout leaves every window visible and keeps deliberate overlaps", async (t) => {
    // R2-148 round 2: the old main must take a slot no kept free window covers, not the first secondary slot.
    const D = "d".repeat(32);
    const overlap = (a, b) =>
        Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]) > 1e-6 &&
        Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]) > 1e-6;
    const close = (actual, expected) => actual.every((value, axis) => Math.abs(value - expected[axis]) < 1e-8);
    const windows = (f) => new Map(f.saved().freeWindows.map((entry) => [entry.id, entry.rect]));
    const assertApart = (map, ids, label) => {
        for (const [index, a] of ids.entries())
            for (const b of ids.slice(index + 1))
                assert.ok(!overlap(map.get(a), map.get(b)), `${label}: ${a[0]} and ${b[0]} do not cover each other`);
    };
    // The default two-stream free layout grows to three without any window covering another.
    const h = setup(t);
    await h.start();
    await h.add(B);
    const f = freeWindowControls(h);
    f.toggle();
    const main = f.rect(A),
        secondary = f.rect(B);
    h.navigate(D);
    await tick();
    const grown = windows(f);
    assert.deepEqual([...grown.keys()].sort(), [A, B, D].sort());
    assert.ok(close(grown.get(D), main), "the new main takes the main window");
    assert.ok(close(grown.get(B), secondary), "the kept secondary stays where it was");
    assertApart(grown, [D, A, B], "default 2 to 3");
    for (const [index, a] of [D, A, B].entries())
        for (const b of [D, A, B].slice(index + 1)) assert.ok(!overlap(f.rect(a), f.rect(b)), "rendered windows apart");
    // A window the user deliberately stacked on another stays stacked; only the old main looks for a free slot.
    const u = setup(t);
    await u.start();
    await u.add(B);
    await u.add(C);
    const g = freeWindowControls(u);
    g.toggle();
    g.pointer(g.video(C), "pointerdown", 750, 250);
    g.pointer(u.w, "pointermove", 750, 150);
    g.pointer(u.w, "pointerup", 750, 150);
    const stacked = windows(g);
    assert.ok(overlap(stacked.get(B), stacked.get(C)), "the user stacked C on B");
    u.navigate(D);
    await tick();
    const after = windows(g);
    assert.ok(close(after.get(B), stacked.get(B)) && close(after.get(C), stacked.get(C)), "deliberate stack is kept");
    assert.ok(close(after.get(D), stacked.get(A)), "the new main takes the main window");
    for (const other of [D, B, C]) assert.ok(!overlap(after.get(A), after.get(other)), `old main clear of ${other[0]}`);
});

test("dropping a live URL into multiview uses the normal add flow and never navigates the page", async (t) => {
    const h = setup(t, { local: { [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 5 } } });
    await h.start();
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]"),
        main = d.querySelector(".webplayer-internal-video");
    const url = h.w.location.href,
        before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession"),
        time = main.currentTime;
    const transfer = linkTransfer(h, `# dragged browser link\r\nhttps://chzzk.naver.com/live/${B}\r\n`);
    assert.equal(transfer.send("dragenter", main).defaultPrevented, true);
    assert.equal(transfer.send("dragover", host).defaultPrevented, true);
    assert.equal(transfer.data.reads, 0);
    assert.equal(transfer.data.dropEffect, "copy");
    assert.match(d.querySelector(".bcmv-add-drop").textContent, /방송 추가/);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
    assert.equal(h.requests.length, 1, "hover alone cannot fetch a stream");
    transfer.send("dragleave", main, host);
    assert.ok(d.querySelector(".bcmv-add-drop"), "moving within the video host keeps the guide");
    assert.equal(transfer.send("drop", main).defaultPrevented, true);
    await tick();
    assert.equal(d.querySelector(".bcmv-add-drop"), null);
    const sub = d.querySelector(`[data-bcmv-channel="${B}"] video`);
    assert.ok(sub);
    assert.equal(sub.muted, true);
    assert.equal(sub.currentTime, 115);
    assert.equal(main.currentTime, time);
    assert.equal(h.w.location.href, url);
    assert.equal(h.writes.length, 0);
    const count = h.requests.length;
    transfer.send("drop", sub);
    await tick();
    assert.equal(h.requests.length, count);
    assert.match(d.querySelector(".bcmv-panel [data-bcmv-notice]").textContent, /이미 추가/);
    for (const id of [C, "d".repeat(32), "e".repeat(32), "f".repeat(32)]) {
        linkTransfer(h, `https://chzzk.naver.com/live/${id}`, { type: "text/plain" }).send("drop", main);
        await tick();
    }
    assert.equal(d.querySelectorAll(".bcmv-cell").length, 6);
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"] video`), sub);
    const full = linkTransfer(h, `https://chzzk.naver.com/live/${"1".repeat(32)}`);
    full.send("dragover", main);
    assert.equal(full.data.dropEffect, "none");
    assert.match(d.querySelector(".bcmv-add-drop").textContent, /최대 6개/);
    full.send("drop", main);
    await tick();
    assert.equal(d.querySelectorAll(".bcmv-cell").length, 6);
});

test("multiview URL drops reject invalid data and stale source identities and clean up on exit", async (t) => {
    const h = setup(t);
    await h.start();
    const d = h.w.document,
        host = d.querySelector("[data-bcmv-host]");
    const before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    for (const value of [
        "text only",
        `https://example.com/live/${B}`,
        `https://user@chzzk.naver.com/live/${B}`,
        `javascript:alert(1)`,
        `https://chzzk.naver.com/${B}`,
        `https://chzzk.naver.com/live/${B}\nhttps://chzzk.naver.com/live/${C}`,
        "x".repeat(4097),
    ]) {
        const transfer = linkTransfer(h, value);
        assert.equal(transfer.send("drop", host).defaultPrevented, true);
        assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
    }
    const files = linkTransfer(h, `https://chzzk.naver.com/live/${B}`, { files: true });
    assert.equal(files.send("dragover", host).defaultPrevented, false);
    assert.equal(files.send("drop", host).defaultPrevented, false);
    assert.equal(files.data.reads, 0);
    const valid = linkTransfer(h, `https://chzzk.naver.com/live/${B}`);
    assert.equal(valid.send("drop", d.body).defaultPrevented, false);
    valid.send("dragover", host);
    valid.send("dragleave", host, d.body);
    assert.equal(d.querySelector(".bcmv-add-drop"), null);
    const source = d.createElement("a");
    source.href = `https://chzzk.naver.com/live/${B}`;
    d.body.append(source);
    source.dispatchEvent(new h.w.Event("dragstart", { bubbles: true }));
    source.href = `https://chzzk.naver.com/live/${C}`;
    valid.send("drop", host);
    assert.equal(h.requests.length, 1);
    assert.match(d.querySelector("[data-bcmv-notice]").textContent, /다시 드래그 필요/);
    source.href = `https://chzzk.naver.com/live/${B}`;
    source.dispatchEvent(new h.w.Event("dragstart", { bubbles: true }));
    h.navigate(C);
    await tick();
    valid.send("drop", d.querySelector("[data-bcmv-host]"));
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"]`), null);
    source.dispatchEvent(new h.w.Event("dragstart", { bubbles: true }));
    valid.send("dragover", d.querySelector("[data-bcmv-host]"));
    source.dispatchEvent(new h.w.Event("dragend", { bubbles: true }));
    assert.equal(d.querySelector(".bcmv-add-drop"), null);
    h.configure(false);
    assert.equal(valid.send("drop", host).defaultPrevented, false);
    assert.equal(d.querySelector("[data-bcmv-video]"), null);
});

test("channel delays restore independently, user edits persist, removal retains saved settings", async (t) => {
    const h = setup(t, {
        local: { [key(A)]: { version: 1, delaySeconds: 3.2 }, [key(B)]: { version: 1, delaySeconds: 8 } },
    });
    await h.start();
    await h.add(B);
    const main = h.w.document.querySelector(".webplayer-internal-video"),
        sub = h.w.document.querySelector("[data-bcmv-video]");
    assert.equal(main.currentTime, 116.8);
    assert.equal(sub.currentTime, 112);
    assert.equal(sub.muted, true);
    h.click("mute", B);
    assert.equal(sub.muted, false);
    assert.equal(main.muted, false);
    h.click("controls");
    h.trustedClick(h.w.document.querySelector('[data-delta="0.1"]'));
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 8.1);
    assert.equal(h.storage[key(A)].delaySeconds, 3.2);
    assert.match(h.w.document.querySelector("[data-bcmv-status]").textContent, /적용 완료/);
    const writeCount = h.writes.length;
    sub.currentTime = 90;
    sub.dispatchEvent(new h.w.Event("timeupdate"));
    await tick();
    assert.equal(h.writes.length, writeCount);
    h.click("remove", B);
    assert.equal(h.storage[key(B)].delaySeconds, 8.1);
    assert.equal(h.instances[0].destroyed, true);
});

test("refresh and new broadcast restore channel delays and tab composition; reset writes zero", async (t) => {
    const first = setup(t);
    await first.start();
    await first.add(B);
    first.click("controls");
    for (let step = 0; step < 10; step++) first.trustedClick(first.w.document.querySelector('[data-delta="0.1"]'));
    await tick();
    const savedSession = JSON.parse(first.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    const second = setup(t, { local: first.storage, savedSession });
    await tick();
    assert.equal(second.w.document.querySelectorAll("[data-bcmv-video]").length, 1);
    assert.equal(second.w.document.querySelector("[data-bcmv-video]").currentTime, 116);
    const third = setup(t, { local: first.storage });
    await third.start();
    await third.add(B);
    assert.equal(third.w.document.querySelector("[data-bcmv-video]").currentTime, 116);
    third.click("controls");
    third.click("reset-delay", B);
    await tick();
    assert.equal(third.storage[key(B)].delaySeconds, 0);
    assert.equal(third.w.document.querySelector("[data-bcmv-video]").currentTime, 117);
});

test("a main without a saved delay keeps its native position when multiview opens and its source is replaced", async (t) => {
    // R1-37: the native main has no hls live position, so a zero target used to jump to the raw seekable end.
    const h = setup(t);
    const main = h.w.document.querySelector(".webplayer-internal-video");
    h.media(main).time = 80;
    await h.start();
    await h.add(B);
    assert.equal(main.currentTime, 80, "opening multiview leaves a time-shifted main where the user put it");
    main.currentTime = 60;
    await tick();
    for (const type of ["emptied", "progress", "canplay", "timeupdate"]) main.dispatchEvent(new h.w.Event(type));
    await tick();
    assert.equal(main.currentTime, 60, "a native source replacement does not pull the main to the end");
    assert.equal(h.writes.length, 0);
    // Contrast: a saved positive delay for the main channel is still restored.
    h.emitStorage(A, { version: 1, delaySeconds: 4 });
    await tick();
    assert.equal(main.currentTime, 116);
});

// R1-38: a Chrome-like page clock for delay seek judgement. While armed, window timers (the extension's seek watch) are
// held and run only as page time passes: on time while the page is responsive, late after a page stall. The element
// reports `seeking` while the seek waits. Chrome keeps answering the seek target from currentTime until the page learns
// that the seek finished, even when playback already resumed during a page stall (r3 m1, 10-pre-completion-task-stall).
function seekClock(h, video) {
    const realNow = h.w.performance.now.bind(h.w.performance);
    let clock = 0,
        seeking = false,
        armed = false,
        held = [],
        serial = 0;
    Object.defineProperty(h.w.performance, "now", { configurable: true, value: () => realNow() + clock });
    Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking });
    const realSetTimeout = h.w.setTimeout,
        realClearTimeout = h.w.clearTimeout;
    h.w.setTimeout = function (fn, ms, ...args) {
        if (!armed) return realSetTimeout.call(this, fn, ms, ...args);
        const id = `held-${++serial}`;
        held.push({ id, due: h.w.performance.now() + Math.max(0, Number(ms) || 0), run: () => fn(...args) });
        return id;
    };
    h.w.clearTimeout = function (id) {
        const index = held.findIndex((timer) => timer.id === id);
        if (index >= 0) held.splice(index, 1);
        else realClearTimeout.call(this, id);
    };
    const next = (limit) => {
        held.sort((x, y) => x.due - y.due);
        return held.length && held[0].due <= limit ? held.shift() : null;
    };
    return {
        arm() {
            armed = true;
        },
        set seeking(value) {
            seeking = value;
        },
        // The page stays responsive: held timers run when they come due.
        wait(seconds) {
            const end = h.w.performance.now() + seconds * 1000;
            for (let timer = next(end); timer; timer = next(end)) {
                clock += Math.max(0, timer.due - h.w.performance.now());
                timer.run();
            }
            clock += Math.max(0, end - h.w.performance.now());
        },
        // The page is stalled: nothing runs meanwhile. With `late`, timers that came due run right after the stall.
        stall(seconds, late = true) {
            clock += seconds * 1000;
            if (!late) return;
            for (let timer = next(h.w.performance.now()); timer; timer = next(h.w.performance.now())) timer.run();
        },
        // Ends a case and reports how many timers were scheduled again after the judged seek's held timers ran.
        finish() {
            const left = held;
            held = [];
            for (const timer of left) timer.run();
            const again = held.length;
            armed = false;
            for (const timer of held.splice(0)) realSetTimeout.call(h.w, timer.run, 0);
            return again;
        },
    };
}

// Completes delay seeks like Chrome: the observed seek wait, a page stall while still seeking (`hidden`), the landing at
// target + drift, a page stall after playback resumed but before the completion is created (`pre`), the completion
// event with its creation time, and a stall while it is delivered (`stall`).
// Round 5: `steps` stalls the delivery with player actions instead: each step lets `run` seconds pass in the current state,
// then pauses, plays, changes the rate or seeks. Chrome notifies such actions after the completion, stamped with the time
// of the action (r4 m1, 14-pause-resume-in-completion and 15-rate-change-in-completion). `pausePre` pauses at the end of
// `pre`, before the completion is created. `delivered` is called right after the completion events, `later` adds a
// notification created after them.
// Round 6: playback advances at the element's playbackRate, so a playing element at rate 0 stays where it landed (r5 m1,
// 19-zero-rate-completion). `speed` overrides that progress for an element that reports no usable rate.
function chromeSeeks(h, video, clock) {
    let scenario = null;
    const speed = () => scenario.speed ?? video.playbackRate;
    const completion = (type) => {
        const event = new h.w.Event(type);
        Object.defineProperty(event, "timeStamp", { value: h.w.performance.now() });
        return event;
    };
    video.addEventListener("seeking", () => {
        if (scenario && !scenario.done) clock.seeking = true;
    });
    // The harness completes every seek with an untimed seeked; replace it with a Chrome-like completion.
    h.w.addEventListener(
        "seeked",
        (event) => {
            if (event.target !== video || !scenario || scenario.done) return;
            scenario.done = true;
            event.stopPropagation();
            const media = h.media(video),
                rate = speed(),
                playing = !media.paused;
            clock.wait(scenario.wait || 0);
            clock.stall(scenario.hidden || 0);
            let position = media.time + (scenario.drift || 0);
            if (scenario.pre) {
                clock.stall(scenario.pre);
                if (playing) position += scenario.pre * rate;
            }
            if (scenario.pausePre) {
                // The stalled task pauses before the completion is created, so the pause is notified first, while the
                // page still sees the seek in progress.
                media.paused = true;
                video.dispatchEvent(completion("timeupdate"));
                video.dispatchEvent(completion("pause"));
            }
            clock.seeking = false;
            media.time = position;
            const first = completion(scenario.via || "timeupdate"),
                seeked = scenario.via === "seeked" ? first : completion("seeked");
            if (scenario.stall) {
                clock.stall(scenario.stall, false);
                if (playing) media.time += scenario.stall * rate;
            }
            const notices = [];
            for (const step of scenario.steps || []) {
                clock.stall(step.run || 0, false);
                if (!media.paused) media.time += (step.run || 0) * speed();
                if (step.act === "pause") {
                    media.paused = true;
                    notices.push(completion("timeupdate"), completion("pause"));
                } else if (step.act === "play") {
                    media.paused = false;
                    notices.push(completion("play"), completion("playing"));
                } else if (step.act === "seek") {
                    media.time = step.to;
                    notices.push(completion("seeking"));
                } else if (step.rate !== undefined) {
                    video.playbackRate = step.rate;
                    notices.push(completion("ratechange"));
                }
            }
            video.dispatchEvent(first);
            if (seeked !== first) video.dispatchEvent(seeked);
            scenario.delivered?.();
            for (const notice of notices) video.dispatchEvent(notice);
            if (scenario.later) {
                clock.stall(0.001, false);
                if (!media.paused) media.time += 0.001 * speed();
                if (scenario.later === "pause") media.paused = true;
                video.dispatchEvent(completion(scenario.later));
            }
        },
        true
    );
    return (item) => {
        scenario = { ...item, done: false };
        return scenario;
    };
}

const DELAY_STATUS = {
    applied: /적용 완료/,
    unsupported: /적용 불가/,
    uncertain: /적용 확인 불가/,
    changed: /재생 위치 변경/,
    seeking: /딜레이 적용 중/,
};

test("a delay seek that takes longer than the arrival window still reports success when it lands on target", async (t) => {
    // R1-38: playback does not advance while seeking, so the seek wait must not count as drift.
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 8 } } });
    await h.start();
    await h.add(B);
    const sub = h.w.document.querySelector("[data-bcmv-video]");
    assert.equal(sub.currentTime, 112);
    h.click("controls");
    const status = () => h.w.document.querySelector(`.bcmv-stream[data-channel="${B}"] [data-bcmv-status]`).textContent;
    assert.match(status(), /적용 완료/);
    // Round 4: the wait is watched while the page stays responsive; an unwatched wait is covered separately.
    const clock = seekClock(h, sub);
    let landing = null,
        timeupdateFirst = false;
    sub.addEventListener("seeking", () => {
        // The segment fetch takes a second before the seek completes.
        clock.seeking = true;
        clock.wait(1);
        clock.seeking = false;
        if (landing !== null) h.media(sub).time = landing;
        if (timeupdateFirst) sub.dispatchEvent(new h.w.Event("timeupdate"));
    });
    for (const [delaySeconds, expectTimeupdate] of [
        [10, false],
        [11, true],
    ]) {
        timeupdateFirst = expectTimeupdate;
        clock.arm();
        h.emitStorage(B, { version: 1, delaySeconds });
        await tick();
        assert.equal(clock.finish(), 0);
        assert.equal(sub.currentTime, 120 - delaySeconds);
        assert.match(status(), /적용 완료/, `a slow seek to ${delaySeconds}s is applied`);
    }
    // Contrast: a seek that lands somewhere else is still reported as not applied.
    timeupdateFirst = false;
    landing = 100;
    clock.arm();
    h.emitStorage(B, { version: 1, delaySeconds: 12 });
    await tick();
    assert.equal(clock.finish(), 0);
    assert.equal(sub.currentTime, 100);
    assert.match(status(), /적용 불가/);
});

test("a delay seek is judged by where it lands when the seek completes, whatever the wait, pause or rate", async (t) => {
    // R1-38 round 2: the seek wait is not playback, so it must neither count as drift nor widen the accepted landing.
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 8 } } });
    await h.start();
    await h.add(B);
    const sub = h.w.document.querySelector("[data-bcmv-video]");
    h.click("controls");
    const status = () => h.w.document.querySelector(`.bcmv-stream[data-channel="${B}"] [data-bcmv-status]`).textContent;
    assert.match(status(), /적용 완료/);
    // Round 4: the wait is watched while the page stays responsive; an unwatched wait is covered separately.
    const clock = seekClock(h, sub);
    let scenario = null;
    sub.addEventListener("seeking", () => {
        // The segment fetch keeps the seek waiting, then the seek completes at target + drift.
        clock.seeking = true;
        clock.wait(scenario.wait);
        clock.seeking = false;
        h.media(sub).time += scenario.drift;
        if (scenario.timeupdateFirst) sub.dispatchEvent(new h.w.Event("timeupdate"));
    });
    const cases = [
        { delay: 8.5, wait: 10, drift: 0, applied: true, label: "a ten second wait that lands on target" },
        { delay: 9, wait: 10, drift: 3, applied: false, label: "a ten second wait that lands three seconds ahead" },
        { delay: 9.5, wait: 10, drift: 3, timeupdateFirst: true, applied: false, label: "the same through timeupdate" },
        {
            delay: 10,
            wait: 10,
            drift: 0,
            timeupdateFirst: true,
            applied: true,
            label: "an exact landing through timeupdate",
        },
        { delay: 10.5, wait: 10, drift: -3, applied: false, label: "a landing three seconds behind" },
        { delay: 11, wait: 2, drift: 0, rate: 2, applied: true, label: "a double-speed wait that lands on target" },
        { delay: 11.5, wait: 2, drift: 3.5, rate: 2, applied: false, label: "a double-speed wait that lands ahead" },
        { delay: 12, wait: 5, drift: 0.5, paused: true, applied: true, label: "a paused landing within tolerance" },
        { delay: 12.5, wait: 5, drift: 1, paused: true, applied: false, label: "a paused landing one second ahead" },
    ];
    for (const item of cases) {
        scenario = { timeupdateFirst: false, ...item };
        sub.playbackRate = item.rate ?? 1;
        h.media(sub).paused = Boolean(item.paused);
        clock.arm();
        h.emitStorage(B, { version: 1, delaySeconds: item.delay });
        await tick();
        assert.equal(clock.finish(), 0, item.label);
        assert.equal(sub.currentTime, 120 - item.delay + item.drift, item.label);
        assert.match(status(), item.applied ? /적용 완료/ : /적용 불가/, item.label);
    }
});

test("a delay seek that lands on target and keeps playing while its completion event is delayed is still applied", async (t) => {
    // R1-38 round 3: Chrome measured an exact 8 s landing whose completion handling was held for 1.2 s; by then
    // playback had moved on to 9.15 s. Progress after the completion event was created is not a misarrival, but the seek
    // wait before it still is not tolerance.
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 8 } } });
    await h.start();
    await h.add(B);
    const sub = h.w.document.querySelector("[data-bcmv-video]");
    h.click("controls");
    const status = () => h.w.document.querySelector(`.bcmv-stream[data-channel="${B}"] [data-bcmv-status]`).textContent;
    assert.match(status(), /적용 완료/);
    // Round 4: long waits are watched while the page stays responsive; unwatched ones are covered separately.
    const clock = seekClock(h, sub),
        start = chromeSeeks(h, sub, clock);
    const cases = [
        {
            delay: 8.5,
            wait: 0,
            stall: 1.2,
            drift: 0,
            via: "timeupdate",
            applied: true,
            label: "the measured 1.2 s stall",
        },
        { delay: 9, wait: 0, stall: 1.2, drift: 0, via: "seeked", applied: true, label: "the same through seeked" },
        { delay: 9.5, wait: 10, stall: 1.2, drift: 0, via: "seeked", applied: true, label: "a long wait then a stall" },
        {
            delay: 10,
            wait: 0,
            stall: 2,
            drift: 0,
            rate: 2,
            via: "timeupdate",
            applied: true,
            label: "a double-speed stall",
        },
        { delay: 10.5, wait: 0, stall: 1.2, drift: 3, via: "timeupdate", applied: false, label: "a stall after +3 s" },
        { delay: 11, wait: 10, stall: 1.2, drift: 3, via: "seeked", applied: false, label: "a long wait, +3 s, stall" },
        { delay: 11.5, wait: 0, stall: 0, drift: 3, via: "timeupdate", applied: false, label: "+3 s without a stall" },
        { delay: 12, wait: 0, stall: 1.2, drift: -3, via: "seeked", applied: false, label: "a stall after -3 s" },
        {
            delay: 12.5,
            wait: 0,
            stall: 1.2,
            drift: 1.15,
            paused: true,
            via: "seeked",
            applied: false,
            label: "a paused landing cannot be explained by a stall",
        },
    ];
    for (const item of cases) {
        sub.playbackRate = item.rate ?? 1;
        h.media(sub).paused = Boolean(item.paused);
        const scenario = start(item);
        clock.arm();
        h.emitStorage(B, { version: 1, delaySeconds: item.delay });
        await tick();
        assert.equal(scenario.done, true, item.label);
        assert.equal(clock.finish(), 0, item.label);
        assert.match(status(), item.applied ? /적용 완료/ : /적용 불가/, item.label);
    }
});

test("a delay seek is judged from where it could have landed and is left unconfirmed when a page stall hides that", async (t) => {
    // R1-38 round 4 (Codex r3 m1, real secondary HLS in Chrome): a 37.10 s landing for a 40.1 s target played on to 41.05 s
    // during a 4 s delivery stall and was reported as applied; an exact 37.02 s request reached 38.17 s during a 1.2 s
    // task stall that ended before the completion event was created and was reported as not applied.
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 8 } } });
    await h.start();
    await h.add(B);
    const sub = h.w.document.querySelector("[data-bcmv-video]");
    h.click("controls");
    const status = () => h.w.document.querySelector(`.bcmv-stream[data-channel="${B}"] [data-bcmv-status]`).textContent;
    assert.match(status(), /적용 완료/);
    const clock = seekClock(h, sub),
        start = chromeSeeks(h, sub, clock);
    const cases = [
        { delay: 8.5, drift: -3, stall: 4, expect: "unsupported", label: "the measured -3 s landing then a 4 s stall" },
        { delay: 9, drift: 0, stall: 4, expect: "applied", label: "an exact landing then the same 4 s stall" },
        { delay: 9.5, drift: -3, stall: 4, via: "seeked", expect: "unsupported", label: "the same through seeked" },
        { delay: 10, pre: 1.2, expect: "uncertain", label: "the measured stall before the completion event" },
        { delay: 10.5, hidden: 1.2, expect: "uncertain", label: "a stall while the seek still waits" },
        { delay: 10.75, wait: 1, pre: 1.2, expect: "uncertain", label: "a watched wait, then a stall after resuming" },
        { delay: 11, pre: 1.2, rate: 2, expect: "uncertain", label: "a double-speed stall before the completion" },
        { delay: 11.5, pre: 1.2, drift: 3, expect: "unsupported", label: "+3 s then a stall before the completion" },
        { delay: 12, pre: 1.2, drift: -3, expect: "unsupported", label: "-3 s then a stall before the completion" },
        { delay: 12.5, hidden: 10, drift: -3, expect: "unsupported", label: "-3 s after an unwatched 10 s wait" },
        { delay: 13, hidden: 10, expect: "uncertain", label: "an exact landing after an unwatched 10 s wait" },
        { delay: 13.5, wait: 10, expect: "applied", label: "an exact landing after a watched 10 s wait" },
        { delay: 14, wait: 10, drift: 3, expect: "unsupported", label: "+3 s after a watched 10 s wait" },
        { delay: 14.5, wait: 10, drift: -3, stall: 4, expect: "unsupported", label: "a watched wait, -3 s, 4 s stall" },
        { delay: 15, wait: 10, stall: 4, expect: "applied", label: "a watched wait, exact, 4 s stall" },
        { delay: 15.5, pre: 1.2, paused: true, expect: "applied", label: "a paused exact landing behind a stall" },
        { delay: 16, hidden: 1.2, drift: 1.15, paused: true, expect: "unsupported", label: "a paused +1.15 s landing" },
    ];
    for (const item of cases) {
        sub.playbackRate = item.rate ?? 1;
        h.media(sub).paused = Boolean(item.paused);
        const scenario = start(item);
        clock.arm();
        h.emitStorage(B, { version: 1, delaySeconds: item.delay });
        await tick();
        assert.equal(scenario.done, true, item.label);
        assert.equal(clock.finish(), 0, `${item.label}: the seek watch stops once the seek is judged`);
        assert.match(status(), DELAY_STATUS[item.expect], item.label);
    }
    // An unconfirmed result is final for this seek and does not trigger another automatic seek.
    sub.playbackRate = 1;
    h.media(sub).paused = false;
    start({ pre: 1.2 });
    clock.arm();
    h.emitStorage(B, { version: 1, delaySeconds: 16.5 });
    await tick();
    assert.equal(clock.finish(), 0);
    assert.match(status(), /적용 확인 불가 · 다시 적용 가능/);
    const writes = h.writes.length,
        position = sub.currentTime;
    sub.dispatchEvent(new h.w.Event("timeupdate"));
    sub.dispatchEvent(new h.w.Event("progress"));
    await tick();
    assert.equal(sub.currentTime, position);
    assert.equal(h.writes.length, writes);
    // A user seek afterwards is reported as a changed position, as after any judged seek.
    h.media(sub).time = position - 5;
    sub.dispatchEvent(new h.w.Event("seeking"));
    assert.match(status(), /재생 위치 변경/);
});

test("a delay seek is not judged from a pause, resume or rate change made while its completion waited", async (t) => {
    // R1-38 round 5 (Codex r4 m1, real secondary HLS in Chrome): an exact landing paused for 1.2 s and resumed, and an exact
    // landing that played 1.2 s at 1x and was switched to 2x, were both reported as not applied, because the state at
    // judgement was applied to the whole time since the completion event was created. The pause, play and ratechange
    // notifications arrived only after that judgement, stamped with the time of the action.
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 8 } } });
    await h.start();
    await h.add(B);
    const sub = h.w.document.querySelector("[data-bcmv-video]");
    h.click("controls");
    const status = () => h.w.document.querySelector(`.bcmv-stream[data-channel="${B}"] [data-bcmv-status]`).textContent;
    assert.match(status(), /적용 완료/);
    // Chrome notifies rate changes asynchronously; the fixture queues ratechange itself.
    let rate = 1;
    Object.defineProperty(sub, "playbackRate", {
        configurable: true,
        get: () => rate,
        set: (value) => {
            rate = value;
        },
    });
    const clock = seekClock(h, sub),
        start = chromeSeeks(h, sub, clock);
    let rateInWait = 0;
    sub.addEventListener("seeking", () => {
        // While the page stays responsive, a rate change during the seek wait is notified before the completion.
        if (!rateInWait) return;
        rate = rateInWait;
        rateInWait = 0;
        const notice = new h.w.Event("ratechange");
        Object.defineProperty(notice, "timeStamp", { value: h.w.performance.now() });
        sub.dispatchEvent(notice);
    });
    const pauseResume = [{ act: "pause" }, { run: 1.2, act: "play" }];
    const cases = [
        {
            delay: 8.5,
            steps: pauseResume,
            expect: "uncertain",
            label: "the measured exact landing, pause, 1.2 s, play",
        },
        { delay: 9, steps: [{ run: 1.2, rate: 2 }], expect: "uncertain", label: "the measured 1.2 s at 1x, then 2x" },
        {
            delay: 9.5,
            steps: [{ run: 1.2, act: "pause" }],
            expect: "uncertain",
            label: "1.2 s of playback, then a pause",
        },
        {
            delay: 9.75,
            steps: [{ run: 1.2, rate: 2 }, { run: 1.2 }],
            expect: "uncertain",
            label: "1.2 s at 1x, then 1.2 s at 2x",
        },
        {
            delay: 9.8,
            steps: [{ rate: 2 }, { run: 1.2, rate: 1 }],
            expect: "uncertain",
            label: "1.2 s at 2x, then back to 1x",
        },
        {
            // Once the rate changed during the wait it is only bounded there, so an exact landing is left unconfirmed:
            // neither judged as if the wait ran at 1x nor with that bound for the unchanged 2x delivery stall.
            delay: 9.85,
            wait: 1,
            rateInWait: 2,
            stall: 1.2,
            expect: "uncertain",
            early: "uncertain",
            label: "a rate change while the seek waits, an exact landing, then a 1.2 s stall at 2x",
        },
        {
            delay: 10,
            drift: -3,
            steps: pauseResume,
            expect: "unsupported",
            early: "unsupported",
            label: "-3 s, pause, 1.2 s, play",
        },
        {
            delay: 10.5,
            drift: -3,
            steps: [{ run: 1.2, rate: 2 }],
            expect: "unsupported",
            early: "unsupported",
            label: "-3 s, 1x, then 2x",
        },
        {
            delay: 11,
            drift: 3,
            steps: [{ act: "pause" }, { run: 1.2 }],
            expect: "unsupported",
            label: "+3 s, then paused",
        },
        {
            delay: 11.5,
            stall: 4,
            later: "timeupdate",
            expect: "applied",
            settled: true,
            label: "an exact landing, 4 s stall, then a newer notification",
        },
        {
            delay: 12,
            drift: -3,
            stall: 4,
            later: "timeupdate",
            expect: "unsupported",
            settled: true,
            label: "-3 s, 4 s stall, then a newer notification",
        },
        { delay: 12.5, stall: 4, expect: "applied", label: "an exact landing, 4 s stall and no newer notification" },
        {
            delay: 13,
            stall: 1.2,
            later: "pause",
            expect: "applied",
            settled: true,
            label: "an exact landing, 1.2 s stall, then a pause made after the judgement",
        },
        {
            delay: 13.25,
            pre: 1.2,
            pausePre: true,
            expect: "uncertain",
            early: "uncertain",
            label: "1.2 s of playback, then a pause before the completion is created",
        },
        {
            delay: 13.4,
            steps: [{ run: 1.2 }, { act: "seek", to: 120 - 13.4 + 1.2 }],
            expect: "changed",
            label: "another seek after 1.2 s of playback while the completion waits",
        },
        {
            delay: 13.5,
            steps: [{ run: 0.5, act: "seek", to: 90 }],
            expect: "changed",
            early: "unsupported",
            label: "another seek while the completion waits",
        },
    ];
    for (const item of cases) {
        rate = 1;
        rateInWait = item.rateInWait || 0;
        h.media(sub).paused = false;
        let atDelivery = "";
        const scenario = start({ ...item, delivered: () => (atDelivery = status()) });
        clock.arm();
        h.emitStorage(B, { version: 1, delaySeconds: item.delay });
        await tick();
        assert.equal(scenario.done, true, item.label);
        // The actions are only known once their notifications arrive, so the completion alone decides only a landing that
        // is behind whatever happened afterwards.
        assert.match(atDelivery, DELAY_STATUS[item.early || "seeking"], `${item.label}: decision at the completion`);
        if (item.settled)
            assert.match(status(), DELAY_STATUS[item.expect], `${item.label}: a newer notification settles`);
        assert.equal(clock.finish(), 0, `${item.label}: nothing is scheduled again once the seek is judged`);
        assert.match(status(), DELAY_STATUS[item.expect], item.label);
    }
    // A judged seek stays judged: later progress neither seeks again nor writes settings.
    const writes = h.writes.length,
        position = h.media(sub).time;
    sub.dispatchEvent(new h.w.Event("timeupdate"));
    sub.dispatchEvent(new h.w.Event("ratechange"));
    await tick();
    assert.equal(h.media(sub).time, position);
    assert.equal(h.writes.length, writes);
    assert.match(status(), DELAY_STATUS.changed);
});

test("a delay seek at playback rate 0 is judged without progress it never made, and an unusable rate is not trusted", async (t) => {
    // R1-38 round 6 (Codex r5 m1, real secondary HLS in Chrome): Chrome accepts playbackRate 0 and a playing (paused=false)
    // element then stays still. An exact 71.115999 s landing whose completion was delivered 1.2 s late was reported as not
    // applied, because rate 0 was read as 1x and 1.2 s of progress that never happened was subtracted from the landing.
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 8 } } });
    await h.start();
    await h.add(B);
    const sub = h.w.document.querySelector("[data-bcmv-video]");
    h.click("controls");
    const status = () => h.w.document.querySelector(`.bcmv-stream[data-channel="${B}"] [data-bcmv-status]`).textContent;
    assert.match(status(), /적용 완료/);
    // The element may report rates Chrome itself would refuse, so the fixture holds the rate.
    let rate = 1;
    Object.defineProperty(sub, "playbackRate", {
        configurable: true,
        get: () => rate,
        set: (value) => {
            rate = value;
        },
    });
    const clock = seekClock(h, sub),
        start = chromeSeeks(h, sub, clock);
    const cases = [
        { delay: 8.5, rate: 0, stall: 1.2, expect: "applied", label: "the measured exact landing at 0x, 1.2 s stall" },
        { delay: 9, rate: 0, stall: 4, via: "seeked", expect: "applied", label: "an exact landing at 0x, 4 s stall" },
        {
            delay: 9.5,
            rate: 0,
            stall: 1.2,
            later: "timeupdate",
            expect: "applied",
            settled: true,
            label: "an exact landing at 0x, 1.2 s stall, then a newer notification",
        },
        { delay: 9.75, rate: 0, expect: "applied", early: "applied", label: "an exact landing at 0x without a stall" },
        {
            delay: 9.8,
            rate: 0,
            pre: 1.2,
            expect: "applied",
            early: "applied",
            label: "an exact landing at 0x behind a stall before the completion",
        },
        {
            delay: 10,
            rate: 0,
            stall: 1.2,
            drift: 1.15,
            expect: "unsupported",
            label: "+1.15 s at 0x cannot be explained by a stall",
        },
        { delay: 10.5, rate: 0, stall: 1.2, drift: 3, expect: "unsupported", label: "+3 s at 0x, 1.2 s stall" },
        {
            delay: 11,
            rate: 0,
            stall: 1.2,
            drift: -3,
            expect: "unsupported",
            early: "unsupported",
            label: "-3 s at 0x, 1.2 s stall",
        },
        {
            delay: 11.5,
            rate: 0,
            steps: [{ run: 1.2, rate: 1 }],
            expect: "uncertain",
            label: "an exact landing held 1.2 s at 0x, then 1x",
        },
        {
            delay: 12,
            rate: 1,
            steps: [{ run: 1.2, rate: 0 }, { run: 1.2 }],
            expect: "uncertain",
            label: "an exact landing played 1.2 s at 1x, then held at 0x",
        },
        // An element that reports no usable rate is bounded like an unknown rate instead of being read as 1x.
        {
            delay: 12.5,
            rate: NaN,
            speed: 2,
            stall: 1.2,
            expect: "uncertain",
            early: "uncertain",
            label: "an exact landing at an unreported (NaN) rate, 1.2 s stall",
        },
        {
            delay: 13,
            rate: -1,
            speed: 2,
            stall: 1.2,
            expect: "uncertain",
            early: "uncertain",
            label: "an exact landing at a negative reported rate, 1.2 s stall",
        },
        {
            delay: 13.5,
            rate: Infinity,
            speed: 2,
            stall: 1.2,
            expect: "uncertain",
            early: "uncertain",
            label: "an exact landing at an infinite reported rate, 1.2 s stall",
        },
        {
            delay: 14,
            rate: NaN,
            speed: 2,
            drift: -3,
            expect: "unsupported",
            early: "unsupported",
            label: "-3 s at an unreported rate without a stall",
        },
    ];
    for (const item of cases) {
        rate = item.rate;
        h.media(sub).paused = false;
        let atDelivery = "";
        const scenario = start({ ...item, delivered: () => (atDelivery = status()) });
        clock.arm();
        h.emitStorage(B, { version: 1, delaySeconds: item.delay });
        await tick();
        assert.equal(scenario.done, true, item.label);
        assert.match(atDelivery, DELAY_STATUS[item.early || "seeking"], `${item.label}: decision at the completion`);
        if (item.settled)
            assert.match(status(), DELAY_STATUS[item.expect], `${item.label}: a newer notification settles`);
        assert.equal(clock.finish(), 0, `${item.label}: nothing is scheduled again once the seek is judged`);
        assert.match(status(), DELAY_STATUS[item.expect], item.label);
    }
    // The 0x position is kept as it is: the judged seek neither seeks again nor writes settings.
    rate = 0;
    const writes = h.writes.length,
        position = h.media(sub).time;
    sub.dispatchEvent(new h.w.Event("timeupdate"));
    sub.dispatchEvent(new h.w.Event("ratechange"));
    await tick();
    assert.equal(h.media(sub).time, position);
    assert.equal(h.writes.length, writes);
});

test("insufficient ranges wait without truncating saved delay; readiness restores it, ads wait", async (t) => {
    const h = setup(t, { local: { [key(A)]: { version: 1, delaySeconds: 130 } } });
    const video = h.w.document.querySelector("video");
    await h.start();
    assert.equal(video.currentTime, 100);
    assert.equal(h.storage[key(A)].delaySeconds, 130);
    h.media(video).end = 200;
    video.dispatchEvent(new h.w.Event("progress"));
    await tick();
    assert.equal(video.currentTime, 70);
    h.w.document.querySelector(".pzp-pc").classList.add("pzp-pc--adbreak");
    h.emitStorage(A, { version: 1, delaySeconds: 131 });
    await tick();
    assert.equal(video.currentTime, 70);
    assert.equal(h.writes.length, 0, "advertisements must not overwrite the stored target");
    h.w.document.querySelector(".pzp-pc").classList.remove("pzp-pc--adbreak");
    await tick();
    assert.equal(video.currentTime, 69);
});

test("a sub-screen retries unread saved delays without restarting other broadcasts or overwriting storage", async (t) => {
    const h = setup(t, {
        local: {
            [key(B)]: { version: 1, delaySeconds: 9 },
            [key(C)]: { version: 1, delaySeconds: 4 },
        },
    });
    const get = h.w.chrome.storage.local.get.bind(h.w.chrome.storage.local);
    let failRead = true;
    const reads = [];
    h.w.chrome.storage.local.get = (keys, callback) => {
        reads.push([...keys]);
        if (!keys.includes(key(B)) || !failRead) return get(keys, callback);
        queueMicrotask(() => {
            h.w.chrome.runtime.lastError = { message: "read failed" };
            try {
                callback({});
            } finally {
                delete h.w.chrome.runtime.lastError;
            }
        });
    };
    await h.start();
    await h.add(B);
    await h.add(C);
    const document = h.w.document;
    const cell = (id) => document.querySelector(`[data-bcmv-channel="${id}"]`);
    const error = () => cell(B).querySelector(".bcmv-error");
    const retry = () => error().querySelector('[data-action="retry"]');
    const readCount = (id) => reads.filter((keys) => keys.includes(key(id))).length;
    await waitForCondition(() => error().textContent.includes("저장된 딜레이 읽기 실패"));
    assert.equal(error().hidden, false);
    assert.equal(retry().hidden, false);
    assert.equal(retry().disabled, false);
    assert.equal(error().querySelector('[data-action="apply-delay"]').hidden, true);
    assert.equal(cell(B).querySelector("[data-delta]").disabled, true);

    const mainVideo = cell(A).querySelector("video"),
        otherVideo = cell(C).querySelector("video"),
        originalPlayer = h.instances.find((instance) => instance.video === cell(B).querySelector("video"));
    const otherTime = otherVideo.currentTime;
    const firstRetry = retry();
    firstRetry.click();
    firstRetry.click(); // The detached old control must not start another request.
    await waitForCondition(() => readCount(B) === 2 && !error().hidden);
    assert.equal(retry().hidden, false, "a repeated read failure remains retryable");
    assert.equal(cell(B).querySelector("[data-delta]").disabled, true);
    assert.equal(originalPlayer.destroyed, true);
    assert.equal(h.writes.length, 0);

    failRead = false;
    retry().click();
    await waitForCondition(
        () => readCount(B) === 3 && error().hidden && cell(B).querySelector("video").currentTime === 111
    );
    assert.equal(retry().hidden, true);
    assert.equal(cell(B).querySelector("[data-delta]").disabled, false);
    assert.equal(cell(A).querySelector("video"), mainVideo);
    assert.equal(cell(C).querySelector("video"), otherVideo);
    assert.equal(otherVideo.currentTime, otherTime);
    assert.deepEqual([readCount(A), readCount(B), readCount(C)], [1, 3, 1]);
    assert.equal(h.requests.filter((request) => request.id === B).length, 3);
    assert.equal(h.storage[key(B)].delaySeconds, 9);
    assert.equal(h.writes.length, 0, "retry must read the stored delay without replacing it with zero");
});

test("read and write failures are visible and never claim saved success", async (t) => {
    const read = setup(t, { readFailure: true });
    await read.start();
    await read.add(B);
    read.click("controls");
    assert.match(read.w.document.querySelector("[data-bcmv-status]").textContent, /딜레이 읽기 실패/);
    assert.equal(read.w.document.querySelector("[data-bcmv-delay]").textContent, "저장값 확인 불가");
    assert.equal(read.w.document.querySelector("[data-delta]").disabled, true);
    assert.ok([...read.w.document.querySelectorAll(".bcmv-panel [data-delta]")].every((button) => button.disabled));
    const write = setup(t, { writeFailure: true });
    await write.start();
    await write.add(B);
    write.click("controls");
    write.trustedClick(write.w.document.querySelector('[data-delta="0.1"]'));
    await tick();
    assert.match(write.w.document.querySelector("[data-bcmv-status]").textContent, /저장 실패/);
    const writeError = write.w.document.querySelector(`[data-bcmv-channel="${B}"] .bcmv-error`);
    assert.equal(writeError.querySelector('[data-action="retry"]').hidden, true);
    assert.equal(writeError.querySelector('[data-action="apply-delay"]').hidden, false);
    assert.match(write.w.document.querySelector("[data-bcmv-delay]").textContent, /0.0s/);
    assert.equal(write.w.document.querySelector("[data-bcmv-latency]").textContent, "현재 3.1s");
    assert.equal(write.storage[key(B)], undefined);
});

test("remount, mode changes, keyboard resize and disable preserve or clean the right resources", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const sub = h.w.document.querySelector("[data-bcmv-video]");
    const handle = h.w.document.querySelector('.bcmv-separator[data-path="ra"]');
    handle.dispatchEvent(new h.w.KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }));
    const layout = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession")).dockTree.a.ratio;
    assert.ok(layout < 2 / 3);
    h.w.document.querySelector(".pzp-pc").classList.add("pzp-pc--viewmode");
    await tick();
    assert.equal(h.w.document.querySelector("[data-bcmv-video]"), sub);
    const previous = h.w.document.querySelector(".chzzk_player"),
        replacement = previous.cloneNode(true);
    previous.replaceWith(replacement);
    await tick();
    assert.equal(h.w.document.querySelector("[data-bcmv-video]"), sub);
    assert.equal(h.w.document.querySelectorAll("#cheese-spanner-multiview").length, 1);
    h.configure(false);
    await tick();
    assert.equal(h.w.document.querySelector("[data-bcmv-host]"), null);
    assert.equal(h.w.document.getElementById("cheese-spanner-multiview-style"), null);
    assert.equal(h.instances[0].destroyed, true);
    assert.equal(h.w.document.querySelector(".chzzk_player"), replacement);
});

test("Escape coordinates the layout gesture and open settings even when focus moves between their surfaces", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    h.click("controls");
    const d = h.w.document;
    const overlay = d.getElementById("cheese-spanner-multiview");
    const panel = d.querySelector(".bcmv-panel");
    const escape = (target) =>
        target.dispatchEvent(new h.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    escape(overlay);
    assert.equal(panel.hidden, true, "Escape on the grid closes an open settings panel");
    const grid = d.querySelector(".bcmv-grid");
    grid.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 506.25 });
    const pointer = (target, type, x) =>
        target.dispatchEvent(new h.w.MouseEvent(type, { button: 0, clientX: x, bubbles: true, cancelable: true }));
    pointer(d.querySelector('.bcmv-separator[data-path="ra"]'), "pointerdown", 600);
    pointer(h.w, "pointermove", 450);
    h.click("controls");
    assert.equal(panel.hidden, false);
    assert.ok(d.querySelector(".bcmv-snap-guide"));
    escape(panel);
    assert.equal(d.querySelector(".bcmv-snap-guide"), null);
    assert.equal(panel.hidden, false, "the active layout preview takes Escape before panel dismissal");
    escape(panel);
    assert.equal(panel.hidden, true);
});

test("player lifecycle owns subscriptions and rejects media or metadata from a cleared session", async (t) => {
    const h = setup(t, { sourcePending: true });
    h.configure(false);
    const baseline = h.storageListenerCount();
    const root = h.w.CheeseSpanner;
    const state = root.multiviewModel.session({ version: 1, active: true, channels: [{ id: A }, { id: B }] });
    const changes = [];
    const players = root.multiviewPlayback.create({
        state,
        onChange: (player) => changes.push(player.id),
        onGeometry() {},
        persistSession() {},
    });
    t.after(() => players.clear(true));
    const native = h.w.document.querySelector(".chzzk_player");
    players.reconcile(A, native);
    await tick();
    const secondary = players.get(B).video;
    assert.equal(secondary.muted, true);
    assert.equal(h.storageListenerCount(), baseline + 1);
    players.reconcile(A, native);
    assert.equal(players.get(B).video, secondary);
    assert.equal(h.requests.length, 2, "reconciliation preserves the existing player requests");
    assert.equal(h.storageListenerCount(), baseline + 1);
    players.clear(true);
    assert.equal(players.size, 0);
    assert.equal(h.storageListenerCount(), baseline);
    assert.ok(h.requests.every((request) => request.signal.aborted));
    const afterClear = changes.length;
    secondary.dispatchEvent(new h.w.Event("loadedmetadata"));
    secondary.dispatchEvent(new h.w.Event("volumechange"));
    h.resolve();
    await tick();
    assert.equal(h.instances.length, 0, "late stream metadata cannot construct an HLS player");
    assert.equal(changes.length, afterClear, "cleared sessions cannot update their former view");
    players.reconcile(A, native);
    await tick();
    assert.notEqual(players.get(B).video, secondary);
    assert.equal(h.storageListenerCount(), baseline + 1);
});

test("adding a stream during a divider preview cancels the gesture before changing the channel tree", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    h.click("controls");
    h.click("add");
    const d = h.w.document;
    const grid = d.querySelector(".bcmv-grid");
    grid.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 506.25 });
    const before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    const pointer = (target, type, x) =>
        target.dispatchEvent(new h.w.MouseEvent(type, { button: 0, clientX: x, bubbles: true, cancelable: true }));
    pointer(d.querySelector('.bcmv-separator[data-path="ra"]'), "pointerdown", 600);
    pointer(h.w, "pointermove", 450);
    assert.ok(d.querySelector(".bcmv-snap-guide"));
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
    await h.add(C);
    const restored = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.equal(restored.channels.length, 3);
    assert.equal(h.w.CheeseSpanner.multiviewModel.validTree(restored.dockTree, restored.channels), true);
    assert.ok(d.querySelector(`[data-bcmv-channel="${C}"] video`));
    assert.ok(parseFloat(d.querySelector(`[data-bcmv-channel="${C}"]`).style.width) > 0);
    assert.equal(d.querySelector(".bcmv-snap-guide"), null);
    const saved = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    pointer(h.w, "pointermove", 700);
    pointer(h.w, "pointerup", 700);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), saved);
});

test("late responses after removal are aborted and cannot mount a new player", async (t) => {
    const h = setup(t, { sourcePending: true });
    await h.start();
    await h.add(B);
    h.click("controls");
    h.click("remove", B);
    h.resolve();
    await tick();
    assert.equal(h.requests.find((request) => request.id === B).signal.aborted, true);
    assert.equal(h.instances.length, 0);
    assert.equal(h.w.document.querySelector("[data-bcmv-video]"), null);
});

test("main exchange uses the router and refuses old media until source replacement", async (t) => {
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 9 } } });
    h.evalFile("features/routeBridgePage.js");
    const navigations = [];
    h.w.document.getElementById("sidebar").__reactFiber$test = {
        memoizedProps: {
            value: {
                basename: "/",
                navigator: {
                    push(value) {
                        navigations.push(value.pathname);
                        h.navigate(value.pathname.split("/").pop());
                    },
                    replace() {},
                    go() {},
                    createHref() {},
                },
            },
        },
    };
    await h.start();
    await h.add(B);
    const video = h.w.document.querySelector(".webplayer-internal-video"),
        oldTime = video.currentTime;
    const sub = h.w.document.querySelector(`[data-bcmv-channel="${B}"] video`);
    video.volume = 0.8;
    video.muted = false;
    sub.volume = 0.15;
    sub.muted = true;
    sub.dispatchEvent(new h.w.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0 }));
    const mainCell = h.w.document.querySelector('[data-main="1"]');
    mainCell.dispatchEvent(new h.w.MouseEvent("pointermove", { bubbles: true, button: 0, clientX: 20 }));
    mainCell.dispatchEvent(new h.w.MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 20 }));
    await tick();
    assert.deepEqual(navigations, [`/live/${B}`]);
    assert.equal(h.w.document.querySelector('[data-main="1"]').dataset.bcmvChannel, B);
    assert.equal(video.currentTime, oldTime, "old A stream must not receive B delay");
    const demoted = h.w.document.querySelector(`[data-bcmv-channel="${A}"] video`);
    assert.deepEqual([demoted.volume, demoted.muted], [0.15, true]);
    h.media(video).src = "blob:b";
    video.dispatchEvent(new h.w.Event("loadedmetadata"));
    await tick();
    assert.equal(video.currentTime, 111);
    assert.deepEqual([video.volume, video.muted], [0.8, false]);
    assert.equal(h.storage[key(B)].delaySeconds, 9);
    h.navigate(A);
    h.media(video).src = "blob:a";
    video.dispatchEvent(new h.w.Event("loadedmetadata"));
    await tick();
    assert.deepEqual([video.volume, video.muted], [0.8, false]);
    const demotedAgain = h.w.document.querySelector(`[data-bcmv-channel="${B}"] video`);
    assert.deepEqual([demotedAgain.volume, demotedAgain.muted], [0.15, true]);
});

test("a muted main slot stays muted across promotion and a newly opened channel", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const d = h.w.document,
        main = d.querySelector(".webplayer-internal-video"),
        oldSub = d.querySelector("[data-bcmv-video]");
    main.volume = 0.65;
    main.muted = true;
    oldSub.volume = 0.35;
    oldSub.muted = false;
    h.navigate(B);
    h.media(main).src = "blob:b";
    main.dispatchEvent(new h.w.Event("loadedmetadata"));
    await tick();
    assert.deepEqual([main.volume, main.muted], [0.65, true]);
    const demoted = d.querySelector(`[data-bcmv-channel="${A}"] video`);
    assert.deepEqual([demoted.volume, demoted.muted], [0.35, false]);
    oldSub.volume = 0.99;
    oldSub.muted = false;
    oldSub.dispatchEvent(new h.w.Event("volumechange"));
    assert.deepEqual([main.volume, main.muted], [0.65, true], "late events from the old player cannot rewrite a slot");
    h.navigate(C);
    h.media(main).src = "blob:c";
    main.dispatchEvent(new h.w.Event("loadedmetadata"));
    await tick();
    assert.deepEqual([main.volume, main.muted], [0.65, true]);
    const previousMain = d.querySelector(`[data-bcmv-channel="${B}"] video`);
    assert.deepEqual(
        [previousMain.volume, previousMain.muted],
        [0.3, true],
        "a former main added to a new side slot starts muted"
    );
});

test("pausing a pending play does not show a retry, while an active playback rejection still does", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    const sub = h.w.document.querySelector(`[data-bcmv-channel="${B}"] video`);
    const overlay = sub.closest(".bcmv-cell").querySelector(".bcmv-error");
    const state = h.media(sub);
    state.paused = true;
    let rejectPlay;
    sub.play = () => {
        state.paused = false;
        return new Promise((_, reject) => (rejectPlay = reject));
    };
    sub.pause = () => {
        state.paused = true;
    };
    h.click("toggle-play", B);
    h.click("toggle-play", B);
    rejectPlay(new h.w.DOMException("The user paused playback", "AbortError"));
    await tick();
    assert.equal(state.paused, true);
    assert.equal(overlay.hidden, true);
    h.click("toggle-play", B);
    rejectPlay(new h.w.DOMException("Playback was blocked", "NotAllowedError"));
    await tick();
    assert.equal(overlay.hidden, false);
});

test("external channel updates stay isolated and a fatal playback failure stops loading", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    h.emitStorage(B, { version: 1, delaySeconds: 4 });
    await tick();
    assert.equal(h.w.document.querySelector("[data-bcmv-video]").currentTime, 116);
    assert.equal(h.storage[key(C)], undefined);
    h.instances[0].events.error(null, { fatal: true });
    assert.equal(h.instances[0].stopped, true);
    assert.equal(h.w.document.querySelector(".bcmv-error p").textContent, "재생 실패. ‘재생 재시도’ 선택.");
    h.click("controls");
    assert.equal(h.w.document.querySelector('.bcmv-panel [data-action="retry"]'), null);
    const retry = h.w.document.querySelector('.bcmv-error [data-action="retry"]');
    assert.equal(retry.hidden, false);
    assert.equal(retry.textContent, "재생 재시도");
    retry.click();
    await tick();
    assert.equal(h.instances[0].destroyed, true);
    assert.equal(h.instances.length, 2);
    assert.equal(h.w.document.querySelector(".bcmv-error").hidden, true);
    assert.equal(h.w.document.querySelector(".bcmv-panel").hidden, false);
});

test("the packaged Hls constructor accepts multiview configuration", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    h.evalFile("vendor/hls.light.min.js");
    const real = new h.w.Hls(h.instances[0].config);
    assert.equal(real.config.maxLiveSyncPlaybackRate, 1);
    assert.equal(real.config.liveMaxLatencyDurationCount, Infinity);
    real.destroy();
});

test("native multiview button toggles without triggering player clicks and survives control remounts", async (t) => {
    const h = setup(t),
        document = h.w.document;
    const viewmode = document.querySelector(".pzp-pc__viewmode-button");
    const controlBar = viewmode.parentElement;
    let playerClicks = 0;
    document.querySelector(".pzp-pc").addEventListener("click", () => {
        playerClicks += 1;
    });
    let toggle = document.getElementById("cheese-spanner-multiview-launcher");
    assert.equal(toggle.parentElement, controlBar);
    assert.equal(toggle.nextElementSibling, viewmode);
    assert.equal(toggle.getAttribute("aria-label"), "멀티뷰 켜기");
    assert.equal(toggle.querySelector(".pzp-button__tooltip").textContent, "멀티뷰 켜기");
    assert.equal(toggle.hasAttribute("title"), false);
    assert.equal(toggle.getAttribute("aria-pressed"), "false");
    assert.ok(toggle.querySelector('svg[aria-hidden="true"]'));
    toggle.click();
    await tick();
    toggle = document.getElementById("cheese-spanner-multiview-launcher");
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
    assert.equal(toggle.getAttribute("aria-label"), "멀티뷰 끄기");
    assert.equal(toggle.querySelector(".pzp-button__tooltip").textContent, "멀티뷰 끄기");
    assert.equal(document.activeElement, document.querySelector('.bcmv-panel [data-action="add"]'));
    assert.equal(playerClicks, 0);
    await h.add(B);
    const sub = document.querySelector("[data-bcmv-video]");
    const clone = controlBar.cloneNode(true);
    controlBar.replaceWith(clone);
    await tick();
    assert.equal(document.querySelectorAll("#cheese-spanner-multiview-launcher").length, 1);
    assert.equal(document.querySelector("[data-bcmv-video]"), sub);
    toggle = document.getElementById("cheese-spanner-multiview-launcher");
    assert.equal(toggle.parentElement, clone);
    toggle.click();
    await tick();
    assert.equal(document.getElementById("cheese-spanner-multiview"), null);
    assert.equal(document.getElementById("cheese-spanner-multiview-launcher").getAttribute("aria-pressed"), "false");
    assert.equal(h.instances[0].destroyed, true);
    h.configure(false);
    assert.equal(document.getElementById("cheese-spanner-multiview-launcher"), null);
});

test("multiview button waits for the native mode control instead of floating over the video", async (t) => {
    const h = setup(t),
        document = h.w.document;
    const viewmode = document.querySelector(".pzp-pc__viewmode-button"),
        parent = viewmode.parentElement;
    viewmode.remove();
    await tick();
    assert.equal(document.getElementById("cheese-spanner-multiview-launcher"), null);
    parent.append(viewmode);
    await tick();
    assert.equal(document.getElementById("cheese-spanner-multiview-launcher").parentElement, parent);
});

test("multiview button hides with native controls without stopping playback or leaving a focus target", async (t) => {
    const h = setup(t),
        document = h.w.document;
    await h.start();
    await h.add(B);
    const playerRoot = document.querySelector(".pzp-pc");
    const toggle = document.getElementById("cheese-spanner-multiview-launcher");
    const sub = document.querySelector("[data-bcmv-video]");
    playerRoot.classList.remove("pzp-pc--controls");
    await tick();
    assert.equal(h.w.getComputedStyle(toggle).opacity, "0");
    assert.equal(h.w.getComputedStyle(toggle).pointerEvents, "none");
    assert.equal(toggle.tabIndex, -1);
    assert.equal(toggle.getAttribute("aria-hidden"), "true");
    assert.equal(document.querySelector("[data-bcmv-video]"), sub);
    assert.equal(h.instances[0].destroyed, undefined);
    playerRoot.classList.add("pzp-pc--controls");
    await tick();
    assert.equal(h.w.getComputedStyle(toggle).opacity, "1");
    assert.equal(h.w.getComputedStyle(toggle).pointerEvents, "auto");
    assert.equal(toggle.tabIndex, 0);
    assert.equal(toggle.getAttribute("aria-hidden"), "false");
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
    assert.equal(h.instances.length, 1);
});

test("live timing compensates playlist steps but exposes actual pauses and stale data", (t) => {
    const h = setup(t),
        m = h.w.CheeseSpanner.multiviewModel;
    const details = { live: true, edge: 100, age: 0, advancedDateTime: 1000, targetduration: 2 };
    const v = { currentTime: 97 };
    assert.equal(m.hlsTiming(v, details).latency, 3);
    v.currentTime = 97.5;
    details.age = 0.5;
    assert.equal(m.hlsTiming(v, details).latency, 3, "advancing playback must not create a falling sawtooth");
    v.currentTime = 98;
    details.edge = 101;
    details.age = 0;
    assert.equal(m.hlsTiming(v, details).latency, 3, "playlist advance must not make the estimate jump");
    details.age = 0.5;
    assert.equal(m.hlsTiming(v, details).latency, 3.5, "a paused playhead must accumulate real delay");
    details.age = 7;
    assert.equal(m.hlsTiming(v, details), null, "do not extrapolate an unrefreshed playlist forever");
    assert.equal(m.hlsTiming(v, { ...details, age: 0, live: false }), null);
    assert.equal(m.hlsTiming(v, { ...details, age: 0, advancedDateTime: undefined }), null);
});

test("native clock learns observed cadence, preserves pauses and resets across stale or changed sources", (t) => {
    const h = setup(t),
        m = h.w.CheeseSpanner.multiviewModel;
    const video = h.w.document.querySelector("video"),
        data = h.media(video);
    data.end = 100;
    data.time = 97;
    let observation = m.nativeTiming(video, null, 0);
    assert.equal(observation.timing, null);
    data.end = 101;
    data.time = 98;
    observation = m.nativeTiming(video, observation.clock, 1000);
    assert.equal(observation.timing.latency, 3);
    data.time = 98.5;
    observation = m.nativeTiming(video, observation.clock, 1500);
    assert.equal(observation.timing.latency, 3);
    data.end = 102;
    data.time = 99;
    observation = m.nativeTiming(video, observation.clock, 2000);
    assert.equal(observation.timing.latency, 3);
    observation = m.nativeTiming(video, observation.clock, 2500);
    assert.equal(observation.timing.latency, 3.5);
    const stable = observation.clock;
    assert.equal(m.nativeTiming(video, stable, 5100).timing, null);
    data.src = "blob:next";
    assert.equal(m.nativeTiming(video, stable, 2600).timing, null);
    data.src = stable.source;
    data.end = 90;
    assert.equal(m.nativeTiming(video, stable, 2600).timing, null);
    data.end = 800;
    assert.equal(m.nativeTiming(video, stable, 2600).timing, null);
});

test("settings show measured delay before the first sync adjustment without saving an observation", async (t) => {
    const local = { [key(C)]: { version: 2, basis: "live-edge-clock", delaySeconds: 5 } };
    const h = setup(t, { local });
    await h.start();
    await h.add(B);
    await h.add(C);
    h.click("controls");
    const d = h.w.document;
    const row = (id) => d.querySelector(`.bcmv-stream[data-channel="${id}"]`);
    const latency = (id) => row(id).querySelector("[data-bcmv-latency]")?.textContent;
    const saved = (id) => row(id).querySelector("[data-bcmv-delay]").textContent;
    assert.equal(latency(B), "현재 3.0s", "live mode must display the measured latency before any click");
    assert.equal(saved(B), "저장 0.0s");
    assert.equal(latency(C), "현재 5.0s");
    assert.equal(saved(C), "저장 5.0s");
    assert.deepEqual(h.storage, local);
    assert.equal(h.writes.length, 0);
    const video = d.querySelector(`[data-bcmv-channel="${B}"] video`),
        hls = h.instances[0];
    h.media(video).time = 117.5;
    hls.latestLevelDetails.age = 0.5;
    video.dispatchEvent(new h.w.Event("timeupdate"));
    assert.equal(latency(B), "현재 3.0s");
    hls.latestLevelDetails.edge = 121;
    hls.latestLevelDetails.age = 0;
    h.media(video).time = 118;
    h.media(video).end = 121;
    hls.events.level();
    assert.equal(latency(B), "현재 3.0s");
    assert.equal(saved(B), "저장 0.0s");
    assert.equal(h.writes.length, 0, "readiness and playback events never save observations");
    h.trustedClick(d.querySelector(`[data-action="delay"][data-channel="${B}"][data-delta="0.1"]`));
    await tick();
    assert.equal(latency(B), "현재 3.1s");
    assert.equal(saved(B), "저장 3.1s");
    assert.equal(h.storage[key(B)].delaySeconds, 3.1);
    assert.equal(latency(C), "현재 5.0s");
    assert.equal(saved(C), "저장 5.0s");
});

test("initial, stale and failed streams show a measurement wait state instead of a zero or saved delay", async (t) => {
    const local = { [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 5 } };
    const h = setup(t, { local, sourcePending: true });
    await h.start();
    await h.add(B);
    h.click("controls");
    const d = h.w.document;
    const latency = () => d.querySelector("[data-bcmv-latency]")?.textContent;
    assert.equal(latency(), "현재 측정 대기");
    assert.equal(d.querySelector("[data-bcmv-delay]").textContent, "저장 5.0s");
    h.resolve();
    await tick();
    assert.equal(latency(), "현재 5.0s", "source readiness must update an already open popup");
    const video = d.querySelector("[data-bcmv-video]"),
        hls = h.instances[0];
    const remove = d.querySelector('.bcmv-stream [data-action="remove"]');
    remove.focus();
    hls.latestLevelDetails.age = 7;
    video.dispatchEvent(new h.w.Event("timeupdate"));
    assert.equal(latency(), "현재 측정 대기");
    assert.equal(d.activeElement, remove);
    hls.latestLevelDetails.age = 0;
    hls.events.level();
    assert.equal(latency(), "현재 5.0s");
    hls.events.error(null, { fatal: true });
    assert.equal(latency(), "현재 측정 대기", "a failed stream cannot keep advertising a fresh measurement");
    assert.equal(d.querySelector("[data-bcmv-delay]").textContent, "저장 5.0s");
    assert.deepEqual(h.storage, local);
    assert.equal(h.writes.length, 0);
});

test("new delay writes and restores use the compensated edge while legacy settings remain readable", async (t) => {
    const h = setup(t, { local: { [key(B)]: { version: 1, delaySeconds: 8 } } });
    await h.start();
    await h.add(B);
    h.click("controls");
    const video = h.w.document.querySelector("[data-bcmv-video]"),
        hls = h.instances[0];
    assert.equal(video.currentTime, 112, "legacy restore must keep its previous time basis");
    hls.latestLevelDetails.age = 0.6;
    video.dispatchEvent(new h.w.Event("timeupdate"));
    assert.match(h.w.document.querySelector("[data-bcmv-delay]").title, /8.6초/);
    for (let step = 0; step < 10; step++) h.trustedClick(h.w.document.querySelector('[data-delta="0.1"]'));
    await tick();
    assert.equal(video.currentTime, 111);
    assert.equal(h.storage[key(B)].version, 2);
    assert.equal(h.storage[key(B)].basis, "live-edge-clock");
    assert.equal(h.storage[key(B)].delaySeconds, 9.6);
    h.emitStorage(B, { version: 2, basis: "live-edge-clock", delaySeconds: 5 });
    await tick();
    assert.equal(video.currentTime, 115.6, "restore must include the same playlist age as display and save");
    hls.latestLevelDetails.age = 7;
    h.emitStorage(B, { version: 2, basis: "live-edge-clock", delaySeconds: 6 });
    await tick();
    assert.equal(video.currentTime, 115.6, "stale data must not seek");
    assert.match(h.w.document.querySelector("[data-bcmv-delay]").title, /측정 대기/);
    assert.match(h.w.document.querySelector("[data-bcmv-status]").textContent, /복원 대기/);
    hls.latestLevelDetails.edge = 121;
    hls.latestLevelDetails.age = 0.2;
    h.media(video).end = 121;
    hls.events.level();
    await tick();
    assert.equal(video.currentTime, 115.2);
});

test("delay buttons change the selected target without accumulating observation drift", async (t) => {
    const h = setup(t, { local: { [key(B)]: { version: 2, basis: "live-edge-clock", delaySeconds: 5 } } });
    await h.start();
    await h.add(B);
    h.click("controls");
    const video = h.w.document.querySelector("[data-bcmv-video]"),
        hls = h.instances[0];
    hls.latestLevelDetails.age = 0.6;
    video.dispatchEvent(new h.w.Event("timeupdate"));
    assert.match(h.w.document.querySelector("[data-bcmv-delay]").title, /5.6초/);
    h.trustedClick(h.w.document.querySelector('[data-delta="0.1"]'));
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 5.1);
    hls.latestLevelDetails.age = 0.9;
    video.dispatchEvent(new h.w.Event("timeupdate"));
    h.trustedClick(h.w.document.querySelector('[data-delta="-0.1"]'));
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 5, "opposite adjustments cancel despite measurement drift");
    for (let step = 0; step < 20; step++) h.trustedClick(h.w.document.querySelector('[data-delta="0.1"]'));
    await tick();
    assert.equal(h.storage[key(B)].delaySeconds, 7, "pending seeks also accumulate only the requested steps");
});

test("native corrected restore waits for calibration and remains steady between boundary updates", async (t) => {
    const h = setup(t, { local: { [key(A)]: { version: 2, basis: "live-edge-clock", delaySeconds: 5 } } });
    let now = 0;
    Object.defineProperty(h.w.performance, "now", { value: () => now });
    await h.start();
    const video = h.w.document.querySelector(".webplayer-internal-video"),
        media = h.media(video);
    assert.equal(video.currentTime, 100, "a fresh native source must wait for a measured live clock");
    now = 1000;
    media.end = 121;
    media.time = 101;
    video.dispatchEvent(new h.w.Event("progress"));
    await tick();
    assert.equal(video.currentTime, 116);
    now = 1500;
    media.time = 116.5;
    video.dispatchEvent(new h.w.Event("timeupdate"));
    assert.equal(video.currentTime, 116.5, "observations do not seek after restoration");
    now = 2000;
    media.end = 122;
    media.time = 117;
    video.dispatchEvent(new h.w.Event("progress"));
    assert.equal(video.currentTime, 117);
    assert.equal(h.writes.length, 0, "observations never overwrite the saved target");
    now = 5100;
    video.dispatchEvent(new h.w.Event("timeupdate"));
    assert.equal(video.currentTime, 117, "stale observations do not seek");
});

test("multiview quality uses offered levels, persists per channel, and restores automatic capping", async (t) => {
    const h = setup(t);
    await h.start();
    await h.add(B);
    h.click("controls");
    const select = h.w.document.querySelector(".bcmv-quality select");
    assert.deepEqual(
        [...select.options].map((option) => option.textContent),
        ["자동", "1080p", "720p"]
    );
    assert.equal(h.instances[0].nextLevel, -1);
    h.selectQuality(1080, false);
    await tick();
    assert.equal(h.storage[`betterChzzkMultiviewQuality:${B}`], undefined);
    h.selectQuality(1080);
    await tick();
    assert.equal(h.instances[0].nextLevel, 2);
    assert.equal(h.instances[0].capLevelToPlayerSize, false);
    assert.equal(h.storage[`betterChzzkMultiviewQuality:${B}`], 1080);
    h.selectQuality(0);
    await tick();
    assert.equal(h.instances[0].nextLevel, -1);
    assert.equal(h.instances[0].capLevelToPlayerSize, true);
    assert.equal(h.storage[`betterChzzkMultiviewQuality:${B}`], 0);
    const event = new h.w.MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 });
    select.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false, "quality selector must not start row dragging");
});

test("multiview restores quality after recreation and uses automatic when saved resolution is unavailable", async (t) => {
    const h = setup(t, {
        local: { [`betterChzzkMultiviewQuality:${B}`]: 720, [`betterChzzkMultiviewQuality:${C}`]: 480 },
    });
    await h.start();
    await h.add(B);
    assert.equal(h.instances[0].nextLevel, 1);
    await h.add(C);
    assert.equal(h.instances[1].nextLevel, -1);
    h.click("controls");
    assert.match(h.w.document.querySelector(`[data-channel="${C}"] .bcmv-quality-status`).textContent, /480p 미제공/);
    h.configure(false);
    assert.ok(h.instances.every((instance) => instance.destroyed));
    h.configure(true);
    await tick();
    await h.start();
    assert.equal(h.instances.at(-2).nextLevel, 1);
    assert.equal(h.instances.at(-1).nextLevel, -1);
});

test("multiview reports quality save failure without interrupting selected playback", async (t) => {
    const h = setup(t, { writeFailure: true });
    await h.start();
    await h.add(B);
    h.click("controls");
    h.selectQuality(720);
    await tick();
    assert.equal(h.instances[0].nextLevel, 1);
    assert.match(h.w.document.querySelector(".bcmv-quality-status").textContent, /화질 저장 실패/);
    assert.equal(h.storage[`betterChzzkMultiviewQuality:${B}`], undefined);
});

// shared/uiTheme.js owns the only light/dark fallback table for in-page UI (shared/AGENTS.md, features/AGENTS.md). The multiview keeps
// theme-independent colors only where it draws on the video itself, like the native player: white/black
// controls, gradients and labels, the invalid drop outline, and CHZZK's static neutrals of the on-video error screen.
const MULTIVIEW_FIXED_COLORS = [
    "#fff",
    "#000",
    "#000b",
    "#0006",
    "#a6acb8",
    "#2e3033",
    "#4d4d4d",
    "#1c1d1f",
    "rgba(0,0,0,.6)",
    "rgba(0,0,0,.7)",
    "rgba(0,0,0,.8)",
    "rgba(0,0,0,.18)",
    "rgba(255,255,255,.5)",
    "rgba(255,255,255,.15)",
    "rgba(255,255,255,.2)",
];
const cssColors = (css) => [...css.matchAll(/#[0-9a-f]{3,8}(?![\w-])|rgba?\([^)]*\)/gi)].map(([color]) => color);
const cssRule = (css, selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return css.match(new RegExp("(?:^|\\n)" + escaped + "\\{([^}]*)\\}"))?.[1] ?? null;
};
const themeVariables = (w) =>
    new Set(
        [...w.document.getElementById("cheese-spanner-ui-theme").textContent.matchAll(/(--bct-[a-z-]+):/g)].map(
            ([, name]) => name
        )
    );

test("multiview requests the shared theme only after it is enabled and keeps the CHZZK font family", async (t) => {
    const h = setup(t, { enabled: false, withTheme: true });
    const d = h.w.document;
    assert.equal(d.getElementById("cheese-spanner-ui-theme"), null, "no theme while the option is off");
    assert.equal(d.getElementById("cheese-spanner-multiview-style"), null);
    h.w.chrome.runtime.getURL = (file) => `chrome-extension://fixture/${file}`;
    h.configure(true);
    await tick();
    const theme = d.getElementById("cheese-spanner-ui-theme"),
        style = d.getElementById("cheese-spanner-multiview-style");
    assert.ok(theme && style);
    assert.equal(
        theme.compareDocumentPosition(style) & h.w.Node.DOCUMENT_POSITION_FOLLOWING,
        h.w.Node.DOCUMENT_POSITION_FOLLOWING,
        "the theme is requested before the multiview style"
    );
    const css = style.textContent;
    assert.match(cssRule(css, "#cheese-spanner-multiview"), /font-family:inherit/);
    assert.match(css, /\.bcmv-panel\{[^}]*font:13px\/1\.5 var\(--bct-font\)/);
    assert.doesNotMatch(css, /@font-face|Pretendard/);
    h.configure(false);
    await tick();
    assert.equal(d.getElementById("cheese-spanner-multiview-style"), null);
    h.configure(true);
    await tick();
    assert.equal(d.querySelectorAll("#cheese-spanner-ui-theme").length, 1, "the theme is shared, never duplicated");
    assert.equal(d.querySelectorAll("#cheese-spanner-multiview-style").length, 1);
});

test("an idle multiview host does not isolate the native floating mini player under the chat", async (t) => {
    // 2026-11-04 bundle: .miniplayer (fixed, z-index 1000) and the ad minis live inside the host; an isolated idle
    // host is painted below the later chat aside, hiding them. Only the active split layout may isolate.
    const h = setup(t, { withTheme: true });
    const d = h.w.document;
    await tick();
    const css = d.getElementById("cheese-spanner-multiview-style").textContent;
    const isolating = [...css.matchAll(/(?:^|\n)([^@{}\n][^{}\n]*)\{([^}]*)\}/g)]
        .filter(([, , body]) => /isolation:isolate/.test(body))
        .map(([, selector]) => selector);
    assert.ok(isolating.length > 0);
    const idle = d.querySelector("[data-bcmv-host]");
    assert.equal(idle.getAttribute("data-bcmv-host"), "idle");
    for (const selector of isolating) assert.equal(idle.matches(selector), false, `${selector} isolates the idle host`);
    assert.match(
        cssRule(css, "[data-bcmv-host],#cheese-spanner-multiview-panel"),
        /--bcmv-surface:var\(--bct-surface\)/,
        "the shared variables stay on every host"
    );
    await h.start();
    await h.add(B);
    const active = d.querySelector('[data-bcmv-host="active"]');
    assert.ok(active);
    assert.ok(
        isolating.some((selector) => active.matches(selector)),
        "the active split layout stays isolated"
    );
});

test("multiview styles take theme colors, radii, shadow and states from the shared theme", (t) => {
    const h = setup(t, { withTheme: true });
    const css = h.w.document.getElementById("cheese-spanner-multiview-style").textContent;
    const defined = themeVariables(h.w);
    const used = [...css.matchAll(/var\((--bct-[a-z-]+)(\)|,)/g)];
    assert.ok(used.length > 20);
    for (const [, name, end] of used) {
        assert.ok(defined.has(name), `${name} is defined by shared/uiTheme.js`);
        assert.equal(end, ")", `${name} is used without a feature fallback`);
    }
    assert.doesNotMatch(
        css,
        /var\(--sem-|var\(--(?:Surface|Content|Border)-|--bcmv-(?:fallback|tool-fallback|chat-fallback)/
    );
    assert.doesNotMatch(css, /theme_dark|data-theme|\.light\b/, "the theme module alone picks light or dark values");
    for (const color of cssColors(css))
        assert.ok(MULTIVIEW_FIXED_COLORS.includes(color.toLowerCase()), `${color} is not a theme color`);

    const P = "#cheese-spanner-multiview-panel";
    assert.match(
        cssRule(css, "[data-bcmv-host],#cheese-spanner-multiview-panel"),
        /--bcmv-surface:var\(--bct-surface\);--bcmv-content:var\(--bct-text\);--bcmv-border:var\(--bct-border-strong\)/
    );
    const panelVars = css.match(/\n\.bcmv-panel\{(--bcmv-[^}]*)\}/)?.[1] || "";
    for (const pair of [
        "--bcmv-accent:var(--bct-brand-text)",
        "--bcmv-danger:var(--bct-danger)",
        "--bcmv-tool-surface:var(--bct-surface-weak)",
        "--bcmv-brand-fill:var(--bct-brand)",
        "--bcmv-line:var(--bct-border)",
    ])
        assert.ok(panelVars.includes(pair), pair);
    const panel = css.match(/\n\.bcmv-panel\{(position:fixed[^}]*)\}/)?.[1] || "";
    assert.match(panel, /border-radius:var\(--bct-radius-lg\)/);
    assert.match(panel, /box-shadow:var\(--bct-shadow\)/);
    assert.match(panel, /border:1px solid var\(--bcmv-line\)/);
    assert.match(cssRule(css, `${P} :focus-visible`), /outline:2px solid var\(--bct-focus-ring\)/);
    assert.match(cssRule(css, "#cheese-spanner-multiview :focus-visible"), /outline:2px solid var\(--bct-brand\)/);
    assert.match(cssRule(css, `${P} button:not(:disabled):hover`), /background:var\(--bct-hover\)/);
    assert.match(cssRule(css, `${P} .bcmv-layout-toggle[aria-checked="true"]`), /color:var\(--bct-on-brand\)/);
    assert.match(cssRule(css, `${P} .bcmv-layout-toggle`), /border-radius:var\(--bct-radius-full\)/);
    assert.match(
        cssRule(css, '#cheese-spanner-multiview-chat-settings[aria-expanded="true"]'),
        /color:var\(--bct-text\);background:var\(--bct-brand-weak\)/
    );
    assert.match(cssRule(css, "#cheese-spanner-multiview-chat-settings:hover"), /background:var\(--bct-hover\)/);
    for (const [, value] of css.matchAll(/border-radius:([^;}]*)/g))
        assert.match(value, /^(?:var\(--bct-radius-(?:sm|md|lg|full)\)|50%|14px)$/, `radius ${value}`);
    // The only raw 14px radius is the native player tooltip the cell controls copy.
    assert.equal([...css.matchAll(/border-radius:14px/g)].length, 1);
    assert.match(cssRule(css, "#cheese-spanner-multiview .bcmv-controls button::after"), /border-radius:14px/);
    for (const [, value] of css.matchAll(/box-shadow:([^;}]*)/g))
        assert.match(value, /^(?:var\(--bct-shadow\)|none)$/, `shadow ${value}`);
});

test("incognito live panels offer tab layout controls without profile preset actions", async (t) => {
    const h = setup(t);
    h.w.chrome.extension = { inIncognitoContext: true };
    await h.start();
    const panel = h.w.document.querySelector(".bcmv-panel");
    assert.ok(panel.querySelector(".bcmv-layout-toggle"));
    assert.equal(panel.querySelector('[data-action^="preset-"]'), null);
});

test("an explicit local preset lists candidates without a media request; one selection adds just one muted stream", async (t) => {
    const h = setup(t);
    const d = h.w.document;
    const slots = [
        { id: A, name: "메인" },
        { id: B, name: "보조" },
        { id: C, name: "다음" },
    ];
    const commands = [];
    let saved = slots;
    let holdRead = false;
    let finishRead;
    const sent = h.w.chrome.runtime.sendMessage;
    h.w.chrome.runtime.sendMessage = (message, callback) => {
        if (message.type !== "cheese-spanner:live-multiview-preset") return sent(message, callback);
        commands.push(structuredClone(message));
        if (holdRead) {
            finishRead = callback;
            return;
        }
        if (message.action === "save") saved = structuredClone(message.channels);
        if (message.action === "delete" && !saved) {
            queueMicrotask(() => callback({ ok: false, conflict: true }));
            return;
        }
        if (message.action === "delete") saved = null;
        queueMicrotask(() => callback({ ok: true, saved }));
    };
    const button = (action) => d.querySelector('[data-action="preset-' + action + '"]');
    const click = (action) => h.trustedClick(button(action));
    await h.start();
    assert.deepEqual(commands, [], "mount is not a preset read");
    const mediaCount = h.instances.length;
    const requests = h.requests.length;
    const session = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    button("open").click();
    assert.equal(commands.length, 0, "synthetic DOM clicks do not access the profile preset");
    click("open");
    await waitForCondition(() => button("add"));
    const add = [...d.querySelectorAll('[data-action="preset-add"]')];
    assert.equal(add[0].disabled, true);
    assert.equal(h.instances.length, mediaCount);
    assert.equal(h.requests.length, requests);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), session);
    assert.deepEqual(
        commands.map((row) => row.action),
        ["list"]
    );
    const leakedKeys = [];
    for (const type of ["keydown", "keyup"]) {
        d.addEventListener(type, (event) => leakedKeys.push(event.type), { once: true });
        const key = new h.w.KeyboardEvent(type, { key: " ", bubbles: true, cancelable: true });
        assert.equal(add[1].dispatchEvent(key), true, "native button activation remains available");
    }
    assert.deepEqual(leakedKeys, []);
    h.trustedClick(add[1]);
    await tick();
    assert.equal(d.activeElement.getAttribute("aria-label"), "다음 음소거로 추가");
    assert.equal(d.querySelectorAll('[data-action="preset-add"]').length, 3);
    let current = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.deepEqual(
        current.channels.map((c) => c.id),
        [A, B]
    );
    assert.equal(current.channels[1].muted, true);
    assert.equal(commands.length, 1, "adding or editing a tab never automatically saves its composition");

    click("save");
    await waitForCondition(() => button("confirm"));
    assert.equal(commands.at(-1).action, "list");
    click("cancel");
    assert.deepEqual(saved, slots);
    click("save");
    await waitForCondition(() => button("confirm"));
    click("confirm");
    await waitForCondition(() => commands.at(-1).action === "save" && button("delete"));
    assert.deepEqual(commands.at(-1).expected, slots);
    assert.deepEqual(
        saved.map((c) => c.id),
        [A, B]
    );
    assert(saved.every((c) => Object.keys(c).sort().join(",") === "id,name"));
    click("delete");
    click("cancel");
    assert(saved);
    click("delete");
    const competing = saved;
    saved = null;
    button("confirm").focus();
    click("confirm");
    await waitForCondition(() => d.activeElement === button("open"));
    assert.match(d.querySelector(".bcmv-preset [role=status]").textContent, /다른 탭/);
    saved = competing;
    click("open");
    await waitForCondition(() => button("delete"));
    click("delete");
    click("confirm");
    await waitForCondition(
        () => !saved && d.querySelector(".bcmv-preset [role=status]").textContent === "저장 목록 삭제 완료."
    );
    current = JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    assert.deepEqual(
        current.channels.map((c) => c.id),
        [A, B]
    );

    holdRead = true;
    const before = commands.length;
    click("save");
    h.click("close-panel");
    finishRead({ ok: true, saved: null });
    await tick();
    assert.equal(commands.length, before + 1, "a late read after closing cannot issue a save");
});

test("video panel selects only secondary chats, preserves existing cells and opens chat only after confirmation", async (t) => {
    const key = "betterchzzk:chat-multiview:v1";
    const occupied = ["c", "d", "e"].map((c) => ({ channelId: c.repeat(32), channelName: c }));
    const h = setup(t);
    const model = h.w.CheeseSpannerChatMultiview;
    const old = { ...JSON.parse(JSON.stringify(model.DEFAULT_CONFIG)), channels: occupied, scale: 120 };
    h.storage[key] = old;
    h.evalFile("features/chatMultiview.js");
    h.setOptions({ chatMultiviewEnabled: true });
    await h.start();
    await h.add(B, { keepPanelOpen: true });
    await h.add(C, { keepPanelOpen: true });
    const other = "f".repeat(32);
    await h.add(other, { keepPanelOpen: true });
    const d = h.w.document;
    const button = (action) => d.querySelector('[data-action="preset-' + action + '"]');
    const cells = () => [...d.querySelectorAll("#cheese-spanner-chat-multiview-panel iframe")];
    const before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    const requests = h.requests.length;
    h.trustedClick(button("chat"));
    const choices = [...d.querySelectorAll('[data-action="preset-chat-select"]')];
    assert.equal(choices.length, 3, "main is not a candidate");
    assert(choices[1].disabled, "existing chat stays in place");
    choices[0].click();
    assert(button("chat-confirm").disabled, "untrusted selection cannot edit chat");
    h.trustedClick(choices[0]);
    assert(choices[2].disabled, "only one vacancy");
    assert.equal(cells().length, 0);
    assert.equal(h.requests.length, requests);
    assert.deepEqual(h.storage[key], old);
    h.trustedClick(button("chat-confirm"));
    await waitForCondition(() => cells().length === 4);
    assert.deepEqual(
        h.storage[key].channels.map((c) => c.channelId),
        [C, "d".repeat(32), "e".repeat(32), B]
    );
    assert.equal(h.storage[key].scale, 120);
    assert.deepEqual(
        cells().map((frame) => frame.src),
        h.storage[key].channels.map((c) => "https://chzzk.naver.com/live/" + c.channelId + "/chat")
    );
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
    assert.equal(h.requests.length, requests);
    h.w.dispatchEvent(new h.w.Event("pagehide"));
});

test("a full live layout can inspect a profile list but cannot add another channel", async (t) => {
    const h = setup(t);
    await h.start();
    for (const id of [B, C, "d".repeat(32), "e".repeat(32), "f".repeat(32)]) await h.add(id, { keepPanelOpen: true });
    const d = h.w.document;
    const before = h.w.sessionStorage.getItem("betterChzzkMultiviewSession");
    const other = "0".repeat(32);
    h.w.CheeseSpanner.utils.runtimeSendMessage = async () => ({ ok: true, saved: [{ id: other, name: "다른 방송" }] });
    const net = h.requests.length;
    h.trustedClick(d.querySelector('[data-action="preset-open"]'));
    await waitForCondition(() => d.querySelector('[data-action="preset-add"]'));
    const add = d.querySelector('[data-action="preset-add"]');
    assert.equal(add.textContent, "빈 자리 없음");
    assert.equal(add.disabled, true);
    h.trustedClick(add);
    assert.equal(h.requests.length, net);
    assert.equal(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"), before);
});

test("restoring the last removed auxiliary's mix requires its own explicit action in this tab", async (t) => {
    const h = setup(t);
    const d = h.w.document;
    const video = (id) => d.querySelector(`[data-bcmv-channel="${id}"] video`);
    const control = (action, id) => d.querySelector(`[data-action="${action}"]${id ? `[data-channel="${id}"]` : ""}`);
    const session = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession"));
    function openAdd() {
        if (d.querySelector(".bcmv-panel").hidden) h.click("controls");
        if (!d.querySelector('input[name="liveUrl"]')) h.click("add");
    }
    await h.start();
    await h.add(B);
    await h.add(C);
    const main = d.querySelector(".webplayer-internal-video");
    const other = video(C);
    const mainMix = [main.volume, main.muted, main.currentTime, main.paused];
    const otherMix = [other.volume, other.muted, other.currentTime, other.paused];

    for (const muted of [false, true]) {
        const removed = video(B);
        removed.volume = 0.46;
        removed.muted = muted;
        removed.dispatchEvent(new h.w.Event("volumechange"));
        h.trustedClick(control("remove", B));
        assert.equal(
            session().channels.some((entry) => entry.id === B),
            false
        );
        openAdd();
        const restore = control("restore-audio");
        assert.ok(restore);
        assert.match(restore.textContent, /채널 b.*이전 소리.*46%/);
        assert.equal(restore.textContent.includes("음소거"), muted);
        const count = h.requests.length;
        restore.click();
        assert.equal(h.requests.length, count);
        assert.equal(video(B), null);
        h.trustedClick(restore);
        await tick();
        assert.deepEqual([video(B).volume, video(B).muted], [0.46, muted]);
        assert.deepEqual([main.volume, main.muted, main.currentTime, main.paused], mainMix);
        assert.deepEqual([other.volume, other.muted, other.currentTime, other.paused], otherMix);
        assert.equal(h.requests.filter((request) => request.id === B).length, muted ? 3 : 2);
        assert.deepEqual(h.writes, []);
        assert.equal(h.w.localStorage.length, 0);
    }

    h.trustedClick(control("remove", B));
    const fresh = setup(t, { savedSession: session() });
    await tick();
    fresh.click("controls");
    fresh.click("add");
    assert.equal(fresh.w.document.querySelector('[data-action="restore-audio"]'), null);
    await h.add(B);
    assert.deepEqual([video(B).volume, video(B).muted], [0.3, true]);
    openAdd();
    assert.equal(control("restore-audio"), null);
});

test("removal sound expires and cannot follow a route change or a disabled multiview", async (t) => {
    const h = setup(t);
    const d = h.w.document;
    const restore = () => d.querySelector('[data-action="restore-audio"]');
    async function removeAndOpen() {
        await h.add(B);
        h.trustedClick(d.querySelector(`[data-action="remove"][data-channel="${B}"]`));
        if (d.querySelector(".bcmv-panel").hidden) h.click("controls");
        h.click("add");
        assert.ok(restore());
    }
    await h.start();
    await removeAndOpen();
    const before = h.requests.length;
    const now = h.w.Date.now;
    h.w.Date.now = () => now() + 300001;
    h.trustedClick(restore());
    assert.equal(restore(), null);
    assert.equal(h.requests.length, before);
    h.w.Date.now = now;
    await removeAndOpen();
    const oldButton = restore();
    h.navigate(C);
    await tick();
    h.trustedClick(oldButton);
    assert.equal(d.querySelector(`[data-bcmv-channel="${B}"]`), null);
    await removeAndOpen();
    h.configure(false);
    h.configure(true);
    await tick();
    h.click("controls");
    h.click("add");
    assert.equal(restore(), null);
});

test("only the latest explicitly removed live auxiliary is offered, and stopping or leaving clears it", async (t) => {
    const h = setup(t);
    const d = h.w.document;
    const restore = () => d.querySelector('[data-action="restore-audio"]');
    const remove = (id) => h.trustedClick(d.querySelector(`[data-action="remove"][data-channel="${id}"]`));
    function openAdd() {
        if (d.querySelector(".bcmv-panel").hidden) h.click("controls");
        if (!d.querySelector('input[name="liveUrl"]')) h.click("add");
    }
    await h.start();
    await h.add(B);
    await h.add(C);
    remove(B);
    openAdd();
    const old = restore();
    remove(C);
    openAdd();
    assert.equal(restore().dataset.channel, C);
    h.trustedClick(old);
    assert.ok(!d.querySelector(`video[data-channel="${B}"]`));
    d.querySelector("#cheese-spanner-multiview-launcher").click();
    await h.start();
    openAdd();
    assert.equal(restore(), null);

    await h.add(B);
    remove(B);
    openAdd();
    assert.ok(restore());
    h.w.dispatchEvent(new h.w.PageTransitionEvent("pagehide", { persisted: true }));
    assert.equal(restore(), null);
    await h.add(C);
    h.click("remove", C);
    openAdd();
    assert.equal(restore(), null, "a synthetic removal never prepares an audible re-add action");
});

async function openSoloFixture(t) {
    const mix = [
        { id: A, volume: 0.72, muted: false },
        { id: B, volume: 0.24, muted: false },
        { id: C, volume: 0.48, muted: true },
    ];
    const h = setup(t, { savedSession: { version: 1, active: true, channels: mix } });
    await tick();
    const d = h.w.document;
    const media = (id) =>
        id === A ? d.querySelector(".webplayer-internal-video") : d.querySelector(`[data-bcmv-channel="${id}"] video`);
    const control = (action, id) =>
        d.querySelector(`.bcmv-panel [data-action="${action}"]${id ? `[data-channel="${id}"]` : ""}`);
    const button = (id) => {
        if (d.querySelector(".bcmv-panel").hidden) h.click("controls");
        return control("solo-audio", id);
    };
    const ordinary = () => JSON.parse(h.w.sessionStorage.getItem("betterChzzkMultiviewSession")).channels;
    const solo = (id) => h.trustedClick(button(id));
    return { h, d, mix, media, control, button, solo, ordinary };
}

test("live solo changes the native mixer and uses 5% only at zero volume despite delayed volumechange", async (t) => {
    const { h, media, button, solo, ordinary } = await openSoloFixture(t);
    const audio = () => [A, B, C].map((id) => [media(id).muted, media(id).volume]);
    for (const id of [A, B, C]) {
        const video = media(id);
        for (const field of ["muted", "volume"]) {
            let current = video[field];
            Object.defineProperty(video, field, {
                get: () => current,
                set(value) {
                    if (current === value) return;
                    current = value;
                    h.w.setTimeout(() => video.dispatchEvent(new h.w.Event("volumechange")), 0);
                },
            });
        }
    }
    const savedAudio = [];
    media(A).addEventListener("volumechange", () => savedAudio.push([media(A).muted, media(A).volume]));
    const focus = button(B);
    assert.equal(focus.disabled, false, "audible main needs no compressor connection");
    focus.click();
    assert.deepEqual(audio(), [
        [false, 0.72],
        [false, 0.24],
        [true, 0.48],
    ]);
    for (const { muted, volume } of [
        { muted: true, volume: 0 },
        { muted: false, volume: 0 },
        { muted: true, volume: 0.24 },
    ]) {
        media(B).muted = muted;
        media(B).volume = volume;
        await tick();
        const before = ordinary();
        assert.equal(focus.disabled, false);
        solo(B);
        await tick();
        assert.equal(focus.getAttribute("aria-pressed"), "true");
        assert.deepEqual(audio(), [
            [true, 0.72],
            [false, volume || 0.05],
            [true, 0.48],
        ]);
        assert.deepEqual(ordinary(), before);
        media(A).dispatchEvent(new h.w.Event("volumechange"));
        assert.deepEqual(savedAudio, [], "late media notifications cannot leak a temporary preference");
        solo(B);
        await tick();
        assert.equal(focus.getAttribute("aria-pressed"), "false");
        assert.deepEqual(audio(), [
            [false, 0.72],
            [muted, volume],
            [true, 0.48],
        ]);
        assert.deepEqual(ordinary(), before);
    }

    assert.deepEqual(savedAudio, [], "solo and restoration never reach the native preference writer");
    media(A).volume = 0;
    media(A).muted = false;
    await tick();
    const before = ordinary();
    solo(A);
    await tick();
    assert.deepEqual(audio(), [
        [false, 0.05],
        [true, 0.24],
        [true, 0.48],
    ]);
    solo(A);
    await tick();
    assert.deepEqual(audio(), [
        [false, 0],
        [true, 0.24],
        [true, 0.48],
    ]);
    assert.deepEqual(ordinary(), before);
    assert.deepEqual(savedAudio, [[false, 0]], "manual volume reached the writer, the temporary 5% did not");
    solo(B);
    await tick();
    media(A).volume = 0.45;
    await tick();
    assert.deepEqual(savedAudio.at(-1), [false, 0.45], "manual edit saves its ordinary mute setting");
});

test("live solo switches targets and restores the ordinary mix of a removed auxiliary", async (t) => {
    const { h, media, button, solo, ordinary, control } = await openSoloFixture(t);
    media(C).muted = false;
    media(C).dispatchEvent(new h.w.Event("volumechange"));
    const original = ordinary();
    solo(B);
    assert.equal(media(A).muted, true);
    assert.equal(media(C).muted, true);
    solo(C);
    assert.equal(media(A).muted, true);
    assert.equal(media(B).muted, true);
    assert.equal(media(C).muted, false);
    assert.deepEqual(ordinary(), original);
    media(A).volume = 0.35;
    media(A).dispatchEvent(new h.w.Event("volumechange"));
    assert.equal(button(C).getAttribute("aria-pressed"), "false");
    assert.equal(media(A).volume, 0.35);
    assert.equal(media(A).muted, false);
    assert.equal(media(B).muted, false);
    const edited = ordinary();
    solo(B);
    h.trustedClick(control("remove", C));
    assert.equal(button(B).getAttribute("aria-pressed"), "true");
    h.click("add");
    const restore = control("restore-audio");
    assert(restore);
    assert.match(restore.textContent, /48%/);
    assert.doesNotMatch(restore.textContent, /음소거/);
    h.trustedClick(restore);
    await tick();
    assert.equal(media(C).muted, true, "the re-added channel stays muted during solo");
    assert.equal(button(B).getAttribute("aria-pressed"), "true");
    solo(B);
    assert.equal(media(C).muted, false);
    assert.deepEqual(
        ordinary().map((entry) => [entry.id, entry.volume, entry.muted]),
        edited.map((entry) => [entry.id, entry.volume, entry.muted])
    );
    solo(B);
    h.w.dispatchEvent(new h.w.Event("pagehide"));
    assert.equal(button(B).getAttribute("aria-pressed"), "false");
    assert.equal(media(A).muted, false);
    assert.equal(media(C).muted, false);
});

test("re-adding an ordinary muted or unavailable auxiliary keeps the selected broadcast playing alone", async (t) => {
    const { h, media, button, solo, control, ordinary } = await openSoloFixture(t);
    const storedMix = () => ordinary().map(({ id, volume, muted }) => [id, volume, muted]);
    const initial = storedMix();
    solo(A);
    for (const available of [true, false]) {
        h.trustedClick(control("remove", C));
        h.click("add");
        if (!available) h.w.Hls.isSupported = () => false;
        h.trustedClick(control("restore-audio"));
        await tick();
        assert.equal(button(A).getAttribute("aria-pressed"), "true");
        assert.equal(media(B).muted, true);
        assert.equal(media(C).muted, true);
        assert.deepEqual(storedMix(), initial);
        if (!available)
            assert.match(
                button(C).closest(".bcmv-stream").querySelector("[data-bcmv-status]").textContent,
                /이 환경에서는 보조 방송 재생 미지원/
            );
    }
    solo(A);
    assert.equal(media(B).muted, false);
    assert.equal(media(C).muted, true);
});

test("lifecycle and explicit volume edits cancel tab audio focus without transferring a held mute to another slot", async (t) => {
    const { h, media, button, solo, ordinary } = await openSoloFixture(t);
    const original = ordinary();
    const native = media(A),
        aux = media(B);
    solo(A);
    assert.equal(aux.muted, true);
    const d = h.w.document;
    const volumeButton = d.querySelector(`.bcmv-controls [data-action="mute"][data-channel="${B}"]`);
    h.trustedClick(volumeButton);
    assert.equal(button(A).getAttribute("aria-pressed"), "false");
    assert.equal(aux.muted, false);
    assert.deepEqual(ordinary(), original);
    solo(B);
    native.setAttribute("src", "blob:replacement");
    native.volume = 0.13;
    native.dispatchEvent(new h.w.Event("loadstart"));
    assert.equal(button(B).getAttribute("aria-pressed"), "false");
    assert.deepEqual([native.muted, native.volume], [true, 0.13], "the old mix is not applied to a new source");
    assert.deepEqual(ordinary(), original);
    native.removeAttribute("src");
    native.muted = false;
    native.volume = 0.72;
    native.dispatchEvent(new h.w.Event("volumechange"));
    solo(A);
    const replacement = native.cloneNode(true);
    native.replaceWith(replacement);
    await tick();
    assert.equal(button(A).getAttribute("aria-pressed"), "false");
    assert.equal(aux.muted, false);
    solo(B);
    assert.equal(replacement.muted, true);
    h.configure(false);
    assert.equal(replacement.muted, false);
    assert.equal(aux.muted, false);
    assert.deepEqual(ordinary(), original);
    h.configure(true);
    await tick();
    assert.equal(button(A).getAttribute("aria-pressed"), "false");
    assert.equal(media(B).muted, false);
    assert.deepEqual(ordinary(), original);
    solo(B);
    Object.defineProperty(d, "hidden", { configurable: true, value: true });
    d.dispatchEvent(new h.w.Event("visibilitychange"));
    assert.equal(button(B).getAttribute("aria-pressed"), "false");
    assert.equal(media(A).muted, false);
    Object.defineProperty(d, "hidden", { configurable: true, value: false });
    media(A).closest(".pzp-pc").classList.add("pzp-pc--adbreak");
    await tick();
    solo(B);
    assert.equal(button(B).getAttribute("aria-pressed"), "false");
    assert.equal(media(A).muted, false);
    media(A).closest(".pzp-pc").classList.remove("pzp-pc--adbreak");
    solo(A);
    h.navigate(B);
    await tick();
    assert.equal(button(B).getAttribute("aria-pressed"), "false");
    assert(ordinary().filter((entry) => !entry.muted).length >= 1);
});
