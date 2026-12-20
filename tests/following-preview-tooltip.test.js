const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { dispatchTrusted, waitForCondition } = require("./helpers/extension-page-fixture.js");
const { forwardSettingsStore } = require("./helpers/settings-store-emulation.js");
const {
    assertUsesSharedTheme,
    colorLiterals,
    computedThemeValue,
    cssBlocks,
    flattenStyleRules,
} = require("./helpers/bct-theme-assertions.js");

const repoRoot = path.join(__dirname, "..");
const openDoms = new Set();

test.afterEach(() => {
    for (const dom of openDoms) dom.window.close();
    openDoms.clear();
});

function readRepoFile(...parts) {
    return fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
}

function createStorageArea(initialData = {}) {
    const data = { ...initialData };

    return {
        data,
        get(keys, callback) {
            const result = {};
            for (const key of Array.isArray(keys) ? keys : [keys]) {
                if (Object.hasOwn(data, key)) result[key] = data[key];
            }
            setTimeout(() => callback(result), 0);
        },
        set(values, callback) {
            Object.assign(data, values || {});
            setTimeout(() => callback?.(), 0);
        },
    };
}

function createFakeChrome({ sync = {} } = {}) {
    // 기본값이 꺼짐인 기능이므로, 동작 테스트에서는 켜진 상태를 명시적으로 시드한다.
    const syncArea = createStorageArea({ followingPreviewTooltipEnabled: true, ...sync });
    const storageChangeListeners = [];

    const fake = {
        runtime: {
            getURL: (resource) => `chrome-extension://cheese-spanner/${resource}`,
            sendMessage: (message, callback) => forwardSettingsStore(fake, message, callback),
        },
        storage: {
            sync: syncArea,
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
            sync: syncArea.data,
            storageChangeListeners,
        },
    };
    return fake;
}

function createPageDom(html, url, chrome = createFakeChrome()) {
    const dom = new JSDOM(html, {
        url,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });

    dom.window.chrome = chrome;
    dom.window.fetch = async () => {
        throw new Error("Unexpected network request in following preview test");
    };

    openDoms.add(dom);
    return dom;
}

function evalRepoScript(dom, ...parts) {
    dom.window.eval(readRepoFile(...parts));
}

function waitForAsyncCallbacks() {
    return new Promise((resolve) => setTimeout(resolve, 20));
}

function waitForFollowingPreviewDelay() {
    return waitForAsyncCallbacks();
}

function waitForFollowingPreviewFetchDelay() {
    return new Promise((resolve) => setTimeout(resolve, 140));
}

function waitForFollowingPlaybackDelay() {
    return new Promise((resolve) => setTimeout(resolve, 360));
}

function evalFollowingPreviewTooltipScripts(dom) {
    evalRepoScript(dom, "shared", "settings.js");
    for (const file of dataScripts) evalRepoScript(dom, ...file.split("/"));
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "features", "followingPreviewTooltip.js");
}

function installFakeHls(
    dom,
    { levels = [{ height: 720 }, { height: 480 }, { height: 360 }], playHandler = null } = {}
) {
    const state = {
        destroyed: [],
        instances: [],
        loadSources: [],
        playCalls: [],
    };

    class FakeHls {
        static isSupported() {
            return true;
        }

        constructor(config) {
            this.config = config;
            this.handlers = {};
            this.levels = levels;
            this.autoLevelCapping = -1;
            this.capLevelToPlayerSize = config.capLevelToPlayerSize;
            this.nextAutoLevel = -1;
            this.startLevel = -1;
            this.nextLevel = -1;
            state.instances.push(this);
        }

        on(event, handler) {
            this.handlers[event] = handler;
        }

        attachMedia(video) {
            this.media = video;
        }

        loadSource(url) {
            this.source = url;
            state.loadSources.push(url);
            this.handlers[FakeHls.Events.MANIFEST_PARSED]?.("hlsManifestParsed", {});
        }

        destroy() {
            this.destroyed = true;
            state.destroyed.push(this);
        }
    }

    FakeHls.Events = {
        ERROR: "hlsError",
        MANIFEST_PARSED: "hlsManifestParsed",
    };

    dom.window.Hls = FakeHls;
    dom.window.HTMLMediaElement.prototype.play = function play() {
        state.playCalls.push(this);
        if (playHandler) return playHandler.call(this, state);
        this.dispatchEvent(new dom.window.Event("playing"));
        return Promise.resolve();
    };
    dom.window.HTMLMediaElement.prototype.pause = function pause() {};
    dom.window.HTMLMediaElement.prototype.load = function load() {};

    return state;
}

function createFollowingPreviewDom(chrome = createFakeChrome()) {
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<div id="app">',
            '<nav class="sidebar">',
            '<section id="following">',
            "<header>",
            "<strong>\uD314\uB85C\uC789 \uCC44\uB110</strong>",
            '<a href="/following?tab=LIVE">\uC804\uCCB4\uBCF4\uAE30</a>',
            "</header>",
            "<ul>",
            '<li class="following_item" id="followingItem">',
            '<a id="liveLink" href="/live/channel-123" aria-label="\uD14C\uC2A4\uD2B8 \uCC44\uB110">',
            '<img class="live_thumbnail_image" src="https://nng-phinf.pstatic.net/dom-thumb.jpg" alt="">',
            '<span class="name_text">\uD14C\uC2A4\uD2B8 \uCC44\uB110</span>',
            '<span class="live_title">DOM \uBC29\uC1A1 \uC81C\uBAA9</span>',
            "</a>",
            "</li>",
            "</ul>",
            "</section>",
            "</nav>",
            '<main><article><a id="mainLiveLink" href="/live/main-channel">MAIN LIVE</a></article></main>',
            "</div>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/",
        chrome
    );
    const { document } = dom.window;
    const item = document.getElementById("followingItem");
    const link = document.getElementById("liveLink");

    item.getBoundingClientRect = () => ({
        left: 12,
        top: 80,
        right: 196,
        bottom: 132,
        width: 184,
        height: 52,
    });
    link.getBoundingClientRect = item.getBoundingClientRect;

    return { document, dom, item, link };
}

function createInjectedListPreviewDom(chrome = createFakeChrome()) {
    const dom = createPageDom(
        [
            "<!doctype html>",
            "<body>",
            '<main><ul id="grid">',
            '<li id="injectedCard" data-bcgt-card="1" data-bcgt-injected="1"',
            ' data-bcgt-card-id="channel-list" data-bcgt-channel-id="channel-list"',
            ' data-bcgt-live-id="live-list">',
            '<a id="injectedHost" href="/live/channel-list" data-bcgt-live-preview-host="1">',
            '<img id="injectedThumb" class="live_thumbnail_image" src="https://nng-phinf.pstatic.net/list.jpg" alt="">',
            '<span id="injectedElapsed" data-bcgt-live-elapsed-badge="1">01:23:45</span>',
            '<span class="name_text">목록 채널</span>',
            '<span class="live_title">목록 방송</span>',
            "</a>",
            "</li>",
            "</ul></main>",
            "</body>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    const card = document.getElementById("injectedCard");
    const host = document.getElementById("injectedHost");
    const thumb = document.getElementById("injectedThumb");
    const rect = { bottom: 229, height: 189, left: 40, right: 376, top: 40, width: 336 };
    card.getBoundingClientRect = () => rect;
    host.getBoundingClientRect = () => rect;
    thumb.getBoundingClientRect = () => rect;
    return { card, document, dom, host, thumb };
}

test("open following preview follows its resized anchor without a synthetic window resize", async () => {
    const { document, dom, item, link } = createFollowingPreviewDom();
    const observers = [];
    dom.window.ResizeObserver = class {
        constructor(callback) {
            this.callback = callback;
            this.nodes = new Set();
            observers.push(this);
        }
        observe(node) {
            this.nodes.add(node);
        }
        disconnect() {
            this.nodes.clear();
        }
    };
    let right = 196;
    item.getBoundingClientRect = () => ({ left: 12, right, top: 80, bottom: 132, width: right - 12, height: 52 });
    dom.window.fetch = () => new Promise(() => {});
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const tip = document.getElementById("cheese-spanner-following-preview");
    assert.equal(tip.style.left, "206px");
    right = 280;
    for (const observer of observers) if (observer.nodes.has(item)) observer.callback([{ target: item }]);
    assert.equal(tip.style.left, "290px");
    link.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    assert.equal(
        observers.some((observer) => observer.nodes.has(item)),
        false
    );
    for (const observer of observers) observer.callback([{ target: item }]);
    assert.equal(tip.hasAttribute("data-show"), false);
});

test("unrelated scrolls do not reposition a following preview but ancestors, resize and removal still work", async () => {
    const { dom, document, item, link } = createFollowingPreviewDom(
        createFakeChrome({ sync: { followingPreviewTooltipEnabled: true } })
    );
    dom.window.fetch = () => new Promise(() => {});
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const tip = document.getElementById("cheese-spanner-following-preview");
    assert.equal(tip.hasAttribute("data-show"), true);
    let reads = 0;
    for (const node of [item, tip]) {
        const original = node.getBoundingClientRect.bind(node);
        node.getBoundingClientRect = () => {
            reads++;
            return original();
        };
    }
    const before = [tip.style.left, tip.style.top];
    for (let i = 0; i < 100; i++) document.querySelector("main").dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(reads, 0);
    assert.deepEqual([tip.style.left, tip.style.top], before);
    document.getElementById("following").dispatchEvent(new dom.window.Event("scroll"));
    assert.ok(reads > 0);
    reads = 0;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    assert.ok(reads > 0);
    item.remove();
    document.querySelector("main").dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(tip.hasAttribute("data-show"), false);
});

test("preview fonts use the shared bundled CHZZK-only face and follow the feature lifetime", async () => {
    const chrome = createFakeChrome({ sync: { followingPreviewTooltipEnabled: false } });
    const readOptions = chrome.storage.sync.get.bind(chrome.storage.sync);
    const initialOptionsApplied = new Promise((resolve) => {
        chrome.storage.sync.get = (keys, callback) =>
            readOptions(keys, (data) => {
                callback(data);
                resolve();
            });
    });
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    document.body.style.fontFamily = "serif";
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await initialOptionsApplied;
    assert.equal(document.getElementById("cheese-spanner-following-preview-style"), null);
    assert.equal(document.getElementById("cheese-spanner-ui-theme"), null, "a disabled preview requests no theme");

    const setEnabled = (enabled) => {
        for (const listener of [...chrome.testState.storageChangeListeners]) {
            listener({ followingPreviewTooltipEnabled: { newValue: enabled } }, "sync");
        }
    };
    for (let cycle = 0; cycle < 2; cycle++) {
        setEnabled(true);
        await waitForCondition(() => document.getElementById("cheese-spanner-following-preview-style"));
        const styles = document.querySelectorAll("#cheese-spanner-following-preview-style");
        assert.equal(styles.length, 1);
        assert.equal(
            Array.from(styles[0].sheet.cssRules).filter((rule) => rule.type === 5).length,
            0,
            "the preview declares no font face of its own"
        );
        assert.doesNotMatch(styles[0].textContent, /@font-face|PretendardVariable|getURL/);
        const themes = document.querySelectorAll("#cheese-spanner-ui-theme");
        assert.equal(themes.length, 1, "the shared theme is requested once and kept without duplicates");
        const faces = Array.from(themes[0].sheet.cssRules).filter((rule) => rule.type === 5);
        assert.equal(faces.length, 1);
        // JSDOM omits font source and variable-weight descriptors from CSSFontFaceRule.
        const fontDeclaration = themes[0].textContent.match(/@font-face\s*\{([^}]+)\}/)[1];
        const url = new URL(fontDeclaration.match(/src:\s*url\(["']?([^"')]+)/)[1]);
        assert.equal(url.protocol, "chrome-extension:");
        const resource = url.pathname.slice(1);
        assert.equal(url.href, chrome.runtime.getURL(resource));
        assert.equal(path.extname(resource), ".woff2");
        assert.equal(fs.readFileSync(path.join(repoRoot, resource)).subarray(0, 4).toString(), "wOF2");
        const manifest = JSON.parse(readRepoFile("manifest.json"));
        const access = manifest.web_accessible_resources.filter((entry) => entry.resources.includes(resource));
        assert.equal(access.length, 1);
        assert.deepEqual(access[0].matches, ["https://chzzk.naver.com/*"]);
        assert.match(fontDeclaration, /font-weight:\s*100 900\s*;/);

        link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
        const tip = document.getElementById("cheese-spanner-following-preview");
        assert.ok(tip);
        const family = faces[0].style.getPropertyValue("font-family").replace(/["']/g, "");
        assert.equal(family, "CheeseSpanner Pretendard");
        const tipFamily = computedThemeValue(dom.window, tip, "font-family").replace(/["']/g, "");
        assert.ok(tipFamily.startsWith(`${family}, `), tipFamily);
        assert.equal(dom.window.getComputedStyle(document.body).fontFamily, "serif");

        setEnabled(false);
        await waitForCondition(() => !document.getElementById("cheese-spanner-following-preview-style"));
        assert.equal(document.getElementById("cheese-spanner-following-preview"), null);
    }
});

test("the preview card and row highlight follow the shared theme while video overlays keep fixed colors", async () => {
    const { document, dom, item, link } = createFollowingPreviewDom();
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => document.getElementById("cheese-spanner-following-preview-style"));
    const style = document.getElementById("cheese-spanner-following-preview-style");
    assertUsesSharedTheme(assert, dom.window, style, "following preview");

    // Fixed colors are left only on marks drawn over the video or thumbnail.
    const overlay = /bcfp-media|video\.bcfp-|bcfp-sound|bcfp-list-hint|data-bcfp-list-expanded/;
    for (const { selector, declarations } of cssBlocks(style.textContent)) {
        if (colorLiterals(declarations).length === 0) continue;
        assert.match(selector, overlay, `${selector} keeps no static theme color`);
    }
    // The 2026-10 user decision keeps the elapsed time larger at the end of the info line.
    const elapsedRule = flattenStyleRules(style.sheet.cssRules).find(
        (rule) => rule.selectorText === "#cheese-spanner-following-preview [data-bcfp-elapsed]"
    );
    assert.equal(elapsedRule.style.getPropertyValue("font-size"), "13px");
    assert.equal(elapsedRule.style.getPropertyValue("font-weight"), "600");
    assert.equal(elapsedRule.style.getPropertyValue("margin-left"), "auto");

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const tip = document.getElementById("cheese-spanner-following-preview");
    assert.equal(tip.getAttribute("data-show"), "1");
    assert.equal(tip.dataset.state, "loading", "the DOM card opens before the live-detail request");
    const title = tip.querySelector(".bcfp-title");
    const channel = tip.querySelector(".bcfp-channel");
    const value = (element, property) => computedThemeValue(dom.window, element, property);
    const root = document.documentElement;
    for (const [label, mark, expected] of [
        ["default dark", () => {}, ["#141517", "#ffffff", "#9da5b6", "#9da5b6", "#00ffa326"]],
        [
            "light",
            () => {
                root.className = "light";
                root.setAttribute("data-theme", "light");
            },
            ["#ffffff", "#0e0f10", "#4d4d4d", "#4d4d4d", "#1bb37326"],
        ],
        [
            "dark",
            () => {
                root.className = "theme_dark";
                root.setAttribute("data-theme", "dark");
            },
            ["#141517", "#ffffff", "#9da5b6", "#9da5b6", "#00ffa326"],
        ],
    ]) {
        mark();
        assert.deepEqual(
            [
                value(tip, "background-color"),
                value(tip, "color"),
                value(title, "color"),
                value(channel, "color"),
                value(item, "background-color"),
            ],
            expected,
            label
        );
        assert.equal(value(tip, "box-shadow"), value(root, "--bct-shadow"), `${label} shares the popover shadow`);
    }
});

test("a preview that cannot load shows a short error title in the muted theme color", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    document.querySelector("#liveLink .live_title").remove();
    dom.window.fetch = async () => {
        throw new TypeError("offline");
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => document.getElementById("cheese-spanner-following-preview-style"));

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForCondition(
        () => document.getElementById("cheese-spanner-following-preview")?.dataset.state === "error"
    );
    const title = document.querySelector("#cheese-spanner-following-preview .bcfp-title");
    assert.equal(title.textContent, "미리보기 불러오기 실패");
    assert.equal(computedThemeValue(dom.window, title, "color"), "#9da5b6");
});

test("following preview delays live-detail fetches while opening the DOM card immediately", async () => {
    const chrome = createFakeChrome();
    const { document, dom, item, link } = createFollowingPreviewDom(chrome);
    const calls = [];

    dom.window.fetch = (url, init) => {
        calls.push({ init, url });
        return new Promise(() => {});
    };

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    assert.deepEqual(
        JSON.parse(document.documentElement.getAttribute("data-cheese-spanner-live-preview-fast-hover-options")),
        { enabled: true }
    );

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));

    let tip = document.getElementById("cheese-spanner-following-preview");
    assert.ok(tip);
    assert.equal(tip.getAttribute("data-show"), "1");
    assert.equal(tip.dataset.state, "loading");
    assert.equal(tip.querySelector(".bcfp-title").textContent, "DOM \uBC29\uC1A1 \uC81C\uBAA9");
    assert.equal(item.getAttribute("data-bcfp-active"), "1");
    assert.equal(calls.length, 0);

    link.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    await waitForFollowingPreviewFetchDelay();
    await waitForAsyncCallbacks();

    assert.equal(calls.length, 0);
    assert.equal(tip.hasAttribute("data-show"), false);
    assert.equal(item.hasAttribute("data-bcfp-active"), false);

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    tip = document.getElementById("cheese-spanner-following-preview");
    assert.ok(tip);
    assert.equal(calls.length, 0);

    await waitForFollowingPreviewFetchDelay();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.chzzk.naver.com/service/v2/channels/channel-123/live-detail");
    assert.equal(calls[0].init.signal.aborted, false);
});

function previewLinkDefaultPrevented(dom, link, type = "click", init = {}) {
    let prevented;
    // Inspect the feature's decision, then suppress jsdom's unsupported navigation.
    dom.window.addEventListener(
        type,
        (event) => {
            prevented = event.defaultPrevented;
            event.preventDefault();
        },
        { once: true }
    );
    link.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
    return prevented;
}

test("preview context loss cancels a pending request and never opens a second hover", async (t) => {
    const chrome = createFakeChrome();
    chrome.runtime.id = "test-extension";
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    t.after(() => dom.window.close());
    const requests = [];
    dom.window.fetch = (url, init) => {
        requests.push({ url, init });
        return new Promise(() => {});
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    const hover = () => link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    hover();
    await waitForFollowingPreviewFetchDelay();
    assert.equal(requests.length, 1);
    delete chrome.runtime.id;
    document.body.append(document.createElement("div"));
    await Promise.resolve();
    assert.equal(requests[0].init.signal.aborted, true);
    assert.equal(document.getElementById("cheese-spanner-following-preview"), null);
    assert.deepEqual(
        JSON.parse(document.documentElement.getAttribute("data-cheese-spanner-live-preview-fast-hover-options")),
        { enabled: false }
    );
    hover();
    await waitForFollowingPreviewFetchDelay();
    assert.equal(requests.length, 1);
});

test("dragging a following link hides its hover card and cancels pending preview work", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    const requests = [];
    dom.window.fetch = (url, init) => {
        requests.push({ url, init });
        return new Promise(() => {});
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    document.addEventListener("dragstart", (event) => event.stopPropagation(), true);
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const tip = document.getElementById("cheese-spanner-following-preview");
    assert.equal(tip.getAttribute("data-show"), "1");
    link.dispatchEvent(new dom.window.Event("dragstart", { bubbles: true }));
    await waitForFollowingPreviewFetchDelay();
    assert.equal(requests.length, 0);
    assert.equal(tip.hasAttribute("data-show"), false);
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewFetchDelay();
    assert.equal(requests.length, 1);
    link.dispatchEvent(new dom.window.Event("dragstart", { bubbles: true }));
    assert.equal(requests[0].init.signal.aborted, true);
    assert.equal(tip.hasAttribute("data-show"), false);
});

test("following preview channel name opens channel home in a new tab including ordinary clicks", async () => {
    const { dom, document, link } = createFollowingPreviewDom(createFakeChrome());
    dom.window.fetch = () => new Promise(() => {});
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const name = document.querySelector("#cheese-spanner-following-preview .bcfp-channel");
    assert.equal(name.tagName, "A");
    assert.equal(name.getAttribute("href"), "/channel-123");
    assert.equal(name.getAttribute("target"), "_blank");
    assert.equal(name.getAttribute("rel"), "noopener noreferrer");
    assert.equal(name.tabIndex, 0);
    assert.match(name.getAttribute("aria-label"), /채널 홈 새 탭에서 열기$/);
    const icon = name.querySelector("svg.bcfp-channel-window");
    assert.ok(icon);
    assert.equal(icon.getAttribute("aria-hidden"), "true");
    assert.equal(icon.getAttribute("focusable"), "false");
    assert.equal(previewLinkDefaultPrevented(dom, icon), false);
    for (const init of [{}, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
        assert.equal(previewLinkDefaultPrevented(dom, name, "click", init), false);
    }
    assert.equal(previewLinkDefaultPrevented(dom, name, "auxclick", { button: 1 }), false);
    assert.equal(link.getAttribute("href"), "/live/channel-123");
    assert.equal(document.querySelector("#cheese-spanner-following-preview .bcfp-title").tagName, "DIV");
});

test("following preview channel link rejects reused and disconnected source rows", async () => {
    const { dom, document, item, link } = createFollowingPreviewDom(createFakeChrome());
    dom.window.fetch = () => new Promise(() => {});
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const oldName = document.querySelector("#cheese-spanner-following-preview .bcfp-channel");
    link.setAttribute("href", "/live/next-channel");
    assert.equal(previewLinkDefaultPrevented(dom, oldName), true);
    assert.equal(document.getElementById("cheese-spanner-following-preview").hasAttribute("data-show"), false);
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const newName = document.querySelector("#cheese-spanner-following-preview .bcfp-channel");
    assert.equal(newName.getAttribute("href"), "/next-channel");
    assert.equal(previewLinkDefaultPrevented(dom, newName), false);
    item.remove();
    assert.equal(previewLinkDefaultPrevented(dom, newName, "auxclick", { button: 1 }), true);
});

test("following preview category chips link observed GAME and ETC categories in the current tab", async () => {
    for (const [categoryType, liveCategory, liveCategoryValue] of [
        ["GAME", "Marvels_Wolverine", "마블 울버린"],
        ["ETC", "talk", "talk"],
    ]) {
        const { dom, document, link } = createFollowingPreviewDom();
        const calls = [];
        dom.window.fetch = async (url) => {
            calls.push(url);
            return { ok: true, json: async () => ({ content: { categoryType, liveCategory, liveCategoryValue } }) };
        };
        evalFollowingPreviewTooltipScripts(dom);
        document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
        await waitForCondition(() => document.getElementById("cheese-spanner-following-preview-style"));
        link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
        await waitForCondition(
            () => document.getElementById("cheese-spanner-following-preview")?.dataset.state === "ready"
        );
        const category = document.querySelector(".bcfp-category");
        assert.ok(category, "a resolved category has a visible navigation chip");
        assert.equal(category.tagName, "A");
        assert.equal(category.textContent, liveCategoryValue);
        assert.equal(category.getAttribute("href"), `/category/${categoryType}/${liveCategory}/lives`);
        assert.equal(category.target, "");
        assert.equal(category.tabIndex, 0);
        assert.equal(category.getAttribute("aria-label"), `${liveCategoryValue} 카테고리 방송 보기`);
        category.focus();
        assert.equal(document.activeElement, category);
        for (const init of [{}, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }])
            assert.equal(previewLinkDefaultPrevented(dom, category, "click", init), false);
        assert.equal(previewLinkDefaultPrevented(dom, category, "auxclick", { button: 1 }), false);
        assert.equal(calls.length, 1, "category links reuse the existing live-detail response");
    }
});

test("category names without valid navigation metadata remain plain text", async () => {
    for (const fields of [
        {},
        { liveCategory: "talk" },
        { categoryType: "ETC" },
        { categoryType: "../outside", liveCategory: "talk" },
        { categoryType: "ETC", liveCategory: ".." },
        { categoryType: "ETC", liveCategory: { id: "talk" } },
    ]) {
        const { dom, document, link } = createFollowingPreviewDom();
        dom.window.fetch = async () => ({
            ok: true,
            json: async () => ({ content: { ...fields, liveCategoryValue: "카테고리 이름" } }),
        });
        evalFollowingPreviewTooltipScripts(dom);
        document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
        await waitForCondition(() => document.getElementById("cheese-spanner-following-preview-style"));
        link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
        await waitForCondition(
            () => document.getElementById("cheese-spanner-following-preview")?.dataset.state === "ready"
        );
        assert.equal(document.querySelector(".bcfp-meta").textContent, "카테고리 이름");
        assert.equal(document.querySelector(".bcfp-meta a, .bcfp-meta button"), null);
        assert.equal(document.querySelector(".bcfp-category"), null);
    }
});

test("category navigation rejects a reused source row and a hidden preview", async () => {
    const { dom, document, link } = createFollowingPreviewDom();
    dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({ content: { categoryType: "ETC", liveCategory: "talk", liveCategoryValue: "talk" } }),
    });
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => document.getElementById("cheese-spanner-following-preview-style"));
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForCondition(() => document.querySelector(".bcfp-category"));
    const category = document.querySelector(".bcfp-category");
    link.setAttribute("href", "/live/next-channel");
    assert.equal(previewLinkDefaultPrevented(dom, category), true);
    assert.equal(document.getElementById("cheese-spanner-following-preview").hasAttribute("data-show"), false);
    const staleClick = new dom.window.MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    category.dispatchEvent(staleClick);
    assert.equal(staleClick.defaultPrevented, true, "a detached preview link cannot navigate either");
});

test("only collapsed pinned following rows bridge the preserved preview gap", async () => {
    const chrome = createFakeChrome();
    const { document, dom, item, link } = createFollowingPreviewDom(chrome);
    dom.window.fetch = () => new Promise(() => {});

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));

    const tip = document.getElementById("cheese-spanner-following-preview");
    assert.ok(tip);
    assert.equal(tip.getAttribute("data-show"), "1");
    assert.equal(Number.parseFloat(tip.style.left), item.getBoundingClientRect().right + 10);
    assert.equal(document.querySelector("[data-bcfp-hover-bridge]"), null);

    link.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    item.setAttribute("data-bcsf-source-row", "1");
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));

    const bridge = document.querySelector("[data-bcfp-hover-bridge='1']");
    assert.ok(bridge);
    assert.equal(Number.parseFloat(tip.style.left), item.getBoundingClientRect().right + 10);
    assert.equal(Number.parseFloat(bridge.style.left), item.getBoundingClientRect().right);
    assert.equal(Number.parseFloat(bridge.style.width), 10);

    link.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: bridge }));
    assert.equal(tip.getAttribute("data-show"), "1");
    bridge.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: tip }));
    assert.equal(tip.getAttribute("data-show"), "1");

    tip.dispatchEvent(new dom.window.MouseEvent("pointerleave", { bubbles: false, relatedTarget: document.body }));
    assert.equal(tip.hasAttribute("data-show"), false);
    assert.equal(document.querySelector("[data-bcfp-hover-bridge]"), null);
});

test("following preview loading card prefers live thumbnails over channel profile images", async () => {
    const chrome = createFakeChrome();
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    const profileImage = link.querySelector("img");
    const liveThumbnail = document.createElement("img");

    profileImage.className = "channel_profile_image";
    profileImage.src = "https://nng-phinf.pstatic.net/channel-profile.jpg";
    liveThumbnail.className = "live_thumbnail_image";
    liveThumbnail.src = "https://nng-phinf.pstatic.net/live-thumbnail.jpg";
    link.insertBefore(liveThumbnail, link.querySelector(".name_text"));
    dom.window.fetch = () => new Promise(() => {});

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewDelay();
    await waitForAsyncCallbacks();

    const tip = document.getElementById("cheese-spanner-following-preview");
    assert.ok(tip);
    assert.equal(tip.dataset.state, "loading");
    assert.match(tip.querySelector(".bcfp-media img").getAttribute("src"), /live-thumbnail\.jpg/);
    assert.doesNotMatch(tip.querySelector(".bcfp-media img").getAttribute("src"), /channel-profile\.jpg/);
});

test("following preview does not render untrusted thumbnail URLs", async () => {
    const chrome = createFakeChrome();
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    const thumbnail = link.querySelector("img");

    thumbnail.className = "live_thumbnail_image";
    thumbnail.src = "https://attacker.example/untrusted-thumbnail.jpg";
    dom.window.fetch = () => new Promise(() => {});

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewDelay();
    await waitForAsyncCallbacks();

    const tip = document.getElementById("cheese-spanner-following-preview");
    assert.ok(tip);
    assert.equal(tip.dataset.state, "loading");
    assert.equal(tip.querySelector(".bcfp-media img"), null);
});

test("following preview prefers low-latency LLHLS in the hover card and reuses cache", async () => {
    const chrome = createFakeChrome();
    const { document, dom, item, link } = createFollowingPreviewDom(chrome);
    const hlsState = installFakeHls(dom, { playHandler: () => Promise.resolve() });
    const calls = [];
    let now = Date.parse("2026-06-23T03:02:03Z");
    const playbackJson = JSON.stringify({
        media: [
            { mediaId: "HLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/master.m3u8" },
            {
                mediaId: "LLHLS",
                path: "https://nvelop-livecloud.pstatic.net/chzzk/live/ll.m3u8",
                latency: "lowLatency",
            },
        ],
    });

    dom.window.Date.now = () => now;
    dom.window.fetch = async (url, init) => {
        calls.push({ init, url });
        if (String(url).includes("/live-detail")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        liveId: "live-789",
                        liveTitle: "API \uBC29\uC1A1 \uC81C\uBAA9",
                        liveImageUrl: "https://nng-phinf.pstatic.net/live-{type}.jpg",
                        liveCategoryValue: "\uAC8C\uC784",
                        concurrentUserCount: 1234,
                        openDate: new Date(now - (3600 + 120 + 3) * 1000).toISOString(),
                        channel: {
                            channelName: "API \uCC44\uB110",
                        },
                    },
                }),
            };
        }

        if (String(url).includes("/auto-play-info")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        livePlaybackJson: playbackJson,
                        previewPlaybackJson: "",
                    },
                }),
            };
        }

        throw new Error(`Unexpected URL: ${url}`);
    };

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));

    let tip = document.getElementById("cheese-spanner-following-preview");
    assert.ok(tip);
    assert.equal(tip.getAttribute("data-show"), "1");
    assert.equal(tip.dataset.state, "loading");
    assert.equal(tip.querySelector(".bcfp-title").textContent, "DOM \uBC29\uC1A1 \uC81C\uBAA9");
    assert.match(tip.querySelector(".bcfp-media img").getAttribute("src"), /dom-thumb\.jpg/);

    const source = readRepoFile("features", "followingPreviewTooltip.js");
    assert.match(source, /LIVE_AUTO_PLAY_API_BASE/);
    assert.match(source, /auto-play-info/);
    assert.match(source, /PREVIEW_PLAYBACK_DELAY_MS = 300/);
    assert.match(computedThemeValue(dom.window, tip, "font-family"), /^"CheeseSpanner Pretendard", -apple-system/);
    assert.doesNotMatch(source, /following-preview:play/);
    assert.doesNotMatch(source, /webpackChunkglive_fe_pc/);
    assert.doesNotMatch(source, /LiveProvider\.fromJSON/);
    assert.doesNotMatch(source, /player-vendor/i);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /createElement\("iframe"\)/);
    assert.doesNotMatch(source, new RegExp(`src${"doc"}`));
    assert.doesNotMatch(source, /\beval\s*\(/);
    assert.doesNotMatch(source, new RegExp(`\\bnew\\s+${"Function"}\\b`));
    assert.equal(item.getAttribute("data-bcfp-active"), "1");
    assert.equal(calls.length, 0);

    await waitForCondition(
        () => document.getElementById("cheese-spanner-following-preview")?.dataset.state === "ready"
    );

    tip = document.getElementById("cheese-spanner-following-preview");
    assert.equal(tip.dataset.state, "ready");
    assert.equal(tip.querySelector(".bcfp-channel").textContent, "API \uCC44\uB110");
    assert.equal(tip.querySelector(".bcfp-title").textContent, "API \uBC29\uC1A1 \uC81C\uBAA9");
    assert.match(tip.textContent, /\uAC8C\uC784/);
    assert.doesNotMatch(tip.textContent, /1,234\uBA85/);
    assert.doesNotMatch(tip.querySelector(".bcfp-meta").textContent, /\uBC29\uC1A1|\uBD84\uC9F8|\uBA85/);
    assert.deepEqual(
        Array.from(tip.querySelectorAll(".bcfp-meta span"), (span) => span.textContent),
        ["\uAC8C\uC784", "01:02:03"]
    );
    assert.match(tip.querySelector("[data-bcfp-elapsed='1']").textContent, /^\d{2}:\d{2}:\d{2}$/);
    const video = tip.querySelector("video.bcfp-player");
    assert.ok(video);
    assert.match(video.getAttribute("data-bcfp-player-mount"), /^bcfp/);
    assert.equal(video.getAttribute("data-bcfp-player-state"), "loading");
    assert.equal(video.muted, false);
    assert.equal(video.volume, 0.15);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://api.chzzk.naver.com/service/v2/channels/channel-123/live-detail");
    assert.equal(calls[0].init.credentials, "include");
    assert.equal(calls[1].url, "https://api.chzzk.naver.com/service/v1/live/live-789/auto-play-info");
    assert.equal(calls[1].init.credentials, "include");

    await waitForCondition(() => hlsState.playCalls.length === 1);

    assert.equal(hlsState.instances.length, 1);
    assert.equal(hlsState.instances[0].config.enableWorker, false);
    assert.equal(hlsState.instances[0].config.lowLatencyMode, true);
    assert.equal(hlsState.instances[0].autoLevelCapping, 1);
    assert.equal(hlsState.instances[0].nextAutoLevel, 1);
    assert.equal(hlsState.instances[0].nextLevel, -1, "preview quality must stay in ABR mode");
    assert.equal(hlsState.loadSources[0], "https://nvelop-livecloud.pstatic.net/chzzk/live/ll.m3u8");
    assert.equal(hlsState.playCalls[0], video);
    video.dispatchEvent(new dom.window.Event("playing"));
    assert.equal(video.getAttribute("data-bcfp-player-state"), "ready");

    now += 2000;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(tip.querySelector("[data-bcfp-elapsed='1']").textContent, "01:02:05");

    link.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: video }));
    assert.equal(tip.getAttribute("data-show"), "1");

    tip.dispatchEvent(new dom.window.MouseEvent("pointerleave", { bubbles: false, relatedTarget: document.body }));
    assert.equal(tip.hasAttribute("data-show"), false);
    assert.equal(item.hasAttribute("data-bcfp-active"), false);
    assert.equal(hlsState.destroyed.length, 1);

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewDelay();
    await waitForAsyncCallbacks();

    tip = document.getElementById("cheese-spanner-following-preview");
    assert.equal(tip.getAttribute("data-show"), "1");
    assert.equal(tip.dataset.state, "ready");
    assert.equal(calls.length, 2);
    await waitForFollowingPlaybackDelay();
    assert.equal(hlsState.instances.length, 2);

    link.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    assert.equal(tip.hasAttribute("data-show"), false);
    assert.equal(item.hasAttribute("data-bcfp-active"), false);
});

test("following preview keeps live-detail navercdn HLS when auto-play payload is unplayable", async (t) => {
    const unplayableCases = [
        { name: "malformed JSON", playbackJson: "not-json" },
        {
            name: "no HLS candidate",
            playbackJson: JSON.stringify({
                media: [
                    {
                        mediaId: "DASH",
                        path: "https://nvelop-livecloud.pstatic.net/chzzk/live/manifest.mpd",
                    },
                ],
            }),
        },
        {
            name: "untrusted HLS candidate",
            playbackJson: JSON.stringify({
                media: [{ mediaId: "LLHLS", path: "https://attacker.example/untrusted.m3u8" }],
            }),
        },
    ];

    for (const testCase of unplayableCases) {
        await t.test(testCase.name, async () => {
            const chrome = createFakeChrome();
            const { document, dom, link } = createFollowingPreviewDom(chrome);
            const hlsState = installFakeHls(dom);
            const requests = [];
            const playbackUrl = "https://ex-nlive-streaming.navercdn.com/chzzk/live/master.m3u8";
            const liveDetailPlaybackJson = JSON.stringify({
                media: [{ mediaId: "HLS", path: playbackUrl }],
            });

            dom.window.fetch = async (url) => {
                requests.push(String(url));
                if (String(url).includes("/live-detail")) {
                    return {
                        ok: true,
                        json: async () => ({
                            content: {
                                liveId: "live-navercdn",
                                liveTitle: "API live title",
                                liveImageUrl: "https://nng-phinf.pstatic.net/live-{type}.jpg",
                                openDate: "2026-06-23T03:01:03Z",
                                channel: { channelName: "API channel" },
                                livePlaybackJson: liveDetailPlaybackJson,
                            },
                        }),
                    };
                }

                if (String(url).includes("/auto-play-info")) {
                    return {
                        ok: true,
                        json: async () => ({
                            content: { livePlaybackJson: testCase.playbackJson },
                        }),
                    };
                }

                throw new Error(`Unexpected URL: ${url}`);
            };

            evalFollowingPreviewTooltipScripts(dom);
            document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
            await waitForAsyncCallbacks();

            link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
            await waitForFollowingPreviewDelay();
            await waitForAsyncCallbacks();
            await waitForFollowingPreviewFetchDelay();
            await waitForAsyncCallbacks();
            await waitForAsyncCallbacks();
            await waitForFollowingPlaybackDelay();

            assert.equal(requests.length, 2);
            assert.match(requests[1], /\/auto-play-info$/);
            assert.equal(hlsState.instances.length, 1);
            assert.deepEqual(hlsState.loadSources, [playbackUrl]);
        });
    }
});

test("following preview preserves live-detail LLHLS when auto-play-info only offers regular HLS", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    const hlsState = installFakeHls(dom);
    const detailUrl = "https://ex-nlive-streaming.navercdn.com/chzzk/live/detail-ll.m3u8";
    const autoUrl = "https://nvelop-livecloud.pstatic.net/chzzk/live/auto-hls.m3u8";
    dom.window.fetch = async (url) => ({
        ok: true,
        json: async () => ({
            content: {
                liveId: "live-latency",
                livePlaybackJson: JSON.stringify({
                    media: String(url).includes("/live-detail")
                        ? [{ mediaId: "LLHLS", path: detailUrl }]
                        : [{ mediaId: "HLS", path: autoUrl }],
                }),
            },
        }),
    });
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForCondition(() => hlsState.loadSources.length === 1, { timeoutMs: 1500 });
    assert.deepEqual(hlsState.loadSources, [detailUrl]);
    assert.equal(hlsState.instances[0].config.lowLatencyMode, true);
});

test("packaged preview HLS starts near live and recovers a thirty-second delay without moving the main video", async (t) => {
    for (const mediaId of ["HLS", "LLHLS"]) {
        await t.test(mediaId, async () => {
            const { document, dom, link } = createFollowingPreviewDom();
            const hlsState = installFakeHls(dom);
            const mainVideo = attachMainPlayerVideo(dom, 0.5);
            mainVideo.currentTime = 75;
            dom.window.fetch = async () => ({
                ok: true,
                json: async () => ({
                    content: {
                        liveId: "live-latency",
                        livePlaybackJson: JSON.stringify({
                            media: [{ mediaId, path: "https://nvelop-livecloud.pstatic.net/chzzk/live/master.m3u8" }],
                        }),
                    },
                }),
            });
            evalFollowingPreviewTooltipScripts(dom);
            document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
            await waitForAsyncCallbacks();
            link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
            await waitForCondition(() => hlsState.instances.length === 1, { timeoutMs: 1500 });

            // Real bundled controller, with the playlist shape measured on 2026-11-14:
            // eight 4.166667s segments but TARGETDURATION=10; LLHLS has ~3s PART-HOLD-BACK.
            evalRepoScript(dom, "vendor", "hls.light.min.js");
            const hls = new dom.window.Hls(hlsState.instances[0].config);
            const details = {
                live: true,
                edge: 120,
                fragmentStart: 86.666664,
                totalduration: 33.333336,
                age: 0,
                targetduration: 10,
                holdBack: 0,
                partHoldBack: mediaId === "LLHLS" ? 3.051 : 0,
                partTarget: mediaId === "LLHLS" ? 1 : 0,
            };
            const previewVideo = document.querySelector("video.bcfp-player");
            Object.defineProperty(previewVideo, "duration", { value: 120, configurable: true });
            Object.defineProperty(previewVideo, "readyState", { value: 4, configurable: true });
            const stream = hls.streamController;
            stream.levels = [{ details }];
            stream.levelLastLoaded = stream.levels[0];
            stream.media = previewVideo;
            stream._hasEnoughToStart = true;
            try {
                assert.ok(120 - hls.liveSyncPosition <= 10, "startup must not use the 30s default hold-back");
                previewVideo.currentTime = 90;
                stream.synchronizeToLiveEdge(details);
                assert.ok(previewVideo.currentTime >= 110, "a preview 30s behind must return near live");
                previewVideo.currentTime = 118;
                stream.synchronizeToLiveEdge(details);
                assert.equal(previewVideo.currentTime, 118, "a healthy preview must not be moved backward");
                assert.equal(previewVideo.playbackRate, 1);
                assert.equal(mainVideo.currentTime, 75);
            } finally {
                stream.media = null;
                hls.destroy();
            }
        });
    }
});

test("following preview never sends untrusted-only HLS candidates to a player sink", async () => {
    const { document, dom, host, thumb } = createInjectedListPreviewDom();
    const hlsState = installFakeHls(dom);
    const playbackJson = JSON.stringify({
        media: [
            { mediaId: "LLHLS", path: "https://attacker.example/untrusted.m3u8" },
            { mediaId: "HLS", path: "data:application/vnd.apple.mpegurl,untrusted" },
        ],
    });
    dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({ content: { livePlaybackJson: playbackJson } }),
    });

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    thumb.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();

    const video = host.querySelector("video.bcfp-list-player");
    assert.ok(video);
    assert.equal(video.getAttribute("data-bcfp-player-state"), "error");
    assert.equal(hlsState.instances.length, 0);
    assert.deepEqual(hlsState.loadSources, []);
});

function attachMainPlayerVideo(dom, volume) {
    const { document } = dom.window;
    const main = document.querySelector("main") || document.body;
    const video = document.createElement("video");
    video.id = "mainPlayerVideo";
    video.volume = volume;
    video.getBoundingClientRect = () => ({
        width: 800,
        height: 450,
        left: 0,
        top: 0,
        right: 800,
        bottom: 450,
    });
    main.appendChild(video);
    return video;
}

function createSoundPreviewFetch(dom, { liveId, media = [] }) {
    const playbackJson = JSON.stringify({
        media: [...media, { mediaId: "HLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/live-sound.m3u8" }],
    });

    return async (url) => {
        if (String(url).includes("/live-detail")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        liveId,
                        liveTitle: "API \uBC29\uC1A1 \uC81C\uBAA9",
                        liveImageUrl: "https://nng-phinf.pstatic.net/live-{type}.jpg",
                        liveCategoryValue: "\uAC8C\uC784",
                        openDate: new Date(Date.now() - 60 * 1000).toISOString(),
                        channel: {
                            channelName: "API \uCC44\uB110",
                        },
                    },
                }),
            };
        }

        if (String(url).includes("/auto-play-info")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        livePlaybackJson: playbackJson,
                    },
                }),
            };
        }

        throw new Error(`Unexpected URL: ${url}`);
    };
}

async function runSoundPreview(dom, link, document) {
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewDelay();
    await waitForFollowingPreviewFetchDelay();
    await waitForAsyncCallbacks();
    await waitForAsyncCallbacks();

    const tip = document.getElementById("cheese-spanner-following-preview");
    const video = tip.querySelector("video.bcfp-player");
    assert.ok(video);

    await waitForFollowingPlaybackDelay();
    return { tip, video };
}

test("a fatal low-latency preview retries the same response's regular HLS once and ignores old errors", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    try {
        const state = installFakeHls(dom);
        const media = [{ mediaId: "LLHLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/low.m3u8" }];
        dom.window.fetch = createSoundPreviewFetch(dom, { liveId: "live-retry", media });
        evalFollowingPreviewTooltipScripts(dom);
        const { video } = await runSoundPreview(dom, link, document);
        const original = state.instances[0];
        assert.equal(original.config.lowLatencyMode, true);
        video.volume = 0.37;
        video.muted = true;
        original.handlers.hlsError("hlsError", { fatal: true });
        await waitForAsyncCallbacks();
        assert.equal(state.instances.length, 2);
        const fallback = state.instances[1];
        assert.equal(fallback.config.lowLatencyMode, false);
        assert.match(fallback.source, /live-sound\.m3u8$/);
        assert.equal(original.destroyed, true);
        assert.equal(fallback.autoLevelCapping, 1);
        assert.equal(video.volume, 0.37);
        assert.equal(video.muted, true);
        assert.equal(video.getAttribute("data-bcfp-player-state"), "ready");
        original.handlers.hlsError("hlsError", { fatal: true });
        assert.equal(video.getAttribute("data-bcfp-player-state"), "ready");
        fallback.handlers.hlsError("hlsError", { fatal: true });
        await waitForAsyncCallbacks();
        assert.equal(video.getAttribute("data-bcfp-player-state"), "error");
        assert.equal(state.instances.length, 2);
    } finally {
        dom.window.close();
    }
});

for (const closeBeforeRetry of [false, true]) {
    test(`native HLS retries the regular stream once while the preview is open (close before retry: ${closeBeforeRetry})`, async (t) => {
        const { document, dom, link } = createFollowingPreviewDom();
        t.after(() => dom.window.close());
        const { window } = dom;
        const state = installFakeHls(dom);
        window.Hls.isSupported = () => false;
        window.HTMLMediaElement.prototype.canPlayType = () => "probably";
        const loads = [];
        window.HTMLMediaElement.prototype.load = function () {
            if (this.getAttribute("src")) loads.push(this.src);
        };
        const low = "https://nvelop-livecloud.pstatic.net/chzzk/live/low.m3u8";
        const regular = "https://nvelop-livecloud.pstatic.net/chzzk/live/live-sound.m3u8";
        window.fetch = createSoundPreviewFetch(dom, {
            liveId: "native-retry",
            media: [{ mediaId: "LLHLS", path: low }],
        });
        evalFollowingPreviewTooltipScripts(dom);
        const { video } = await runSoundPreview(dom, link, document);
        assert.deepEqual(loads, [low]);
        let error = { code: 4 };
        Object.defineProperty(video, "error", { get: () => error });
        video.volume = 0.37;
        video.muted = true;
        video.dispatchEvent(new window.Event("error"));
        video.dispatchEvent(new window.Event("error"));
        if (closeBeforeRetry) window.dispatchEvent(new window.Event("pagehide"));
        await waitForAsyncCallbacks();
        if (closeBeforeRetry) {
            assert.deepEqual(loads, [low]);
            assert.equal(state.playCalls.length, 0);
            return;
        }
        assert.deepEqual(loads, [low, regular]);
        error = null;
        video.dispatchEvent(new window.Event("error"));
        video.dispatchEvent(new window.Event("loadedmetadata"));
        assert.deepEqual(state.playCalls, [video]);
        assert.equal(video.getAttribute("data-bcfp-player-state"), "ready");
        assert.equal(video.volume, 0.37);
        assert.equal(video.muted, true);
        error = { code: 3 };
        video.dispatchEvent(new window.Event("error"));
        video.dispatchEvent(new window.Event("loadeddata"));
        await waitForAsyncCallbacks();
        assert.equal(video.getAttribute("data-bcfp-player-state"), "error");
        assert.deepEqual(loads, [low, regular]);
    });
}

test("following preview sound uses the fixed configured volume instead of the main player", async () => {
    const chrome = createFakeChrome({
        sync: {
            followingPreviewSoundEnabled: true,
            followingPreviewVolumePercent: 37,
        },
    });
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    const hlsState = installFakeHls(dom);
    dom.window.fetch = createSoundPreviewFetch(dom, { liveId: "live-sound" });

    evalFollowingPreviewTooltipScripts(dom);
    attachMainPlayerVideo(dom, 0.3);
    dom.window.localStorage.setItem("live-player-volume", '{"value":40}');

    const { tip, video } = await runSoundPreview(dom, link, document);

    assert.equal(hlsState.playCalls.length, 1);
    assert.equal(hlsState.playCalls[0], video);
    assert.equal(video.muted, false);
    assert.equal(video.defaultMuted, false);
    assert.equal(video.hasAttribute("muted"), false);
    assert.ok(Math.abs(video.volume - 0.37) < 1e-6);
    assert.equal(tip.querySelector(".bcfp-sound-unlock"), null);
    assert.equal(video.getAttribute("data-bcfp-player-state"), "ready");
});

test("following preview falls back to muted playback and unlocks sound from the badge", async () => {
    const chrome = createFakeChrome({
        sync: {
            followingPreviewSoundEnabled: true,
        },
    });
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    let blockedOnce = false;
    const hlsState = installFakeHls(dom, {
        playHandler() {
            if (!this.muted && !blockedOnce) {
                blockedOnce = true;
                const error = new Error("Autoplay blocked");
                error.name = "NotAllowedError";
                return Promise.reject(error);
            }
            this.dispatchEvent(new dom.window.Event("playing"));
            return Promise.resolve();
        },
    });
    const playbackJson = JSON.stringify({
        media: [{ mediaId: "HLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/live-blocked.m3u8" }],
    });

    dom.window.fetch = async (url) => {
        if (String(url).includes("/live-detail")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        liveId: "live-blocked",
                        liveTitle: "API \uBC29\uC1A1 \uC81C\uBAA9",
                        liveImageUrl: "https://nng-phinf.pstatic.net/live-{type}.jpg",
                        liveCategoryValue: "\uAC8C\uC784",
                        openDate: new Date(Date.now() - 60 * 1000).toISOString(),
                        channel: {
                            channelName: "API \uCC44\uB110",
                        },
                    },
                }),
            };
        }

        if (String(url).includes("/auto-play-info")) {
            return {
                ok: true,
                json: async () => ({
                    content: {
                        livePlaybackJson: playbackJson,
                    },
                }),
            };
        }

        throw new Error(`Unexpected URL: ${url}`);
    };

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewDelay();
    await waitForFollowingPreviewFetchDelay();
    await waitForAsyncCallbacks();
    await waitForAsyncCallbacks();

    const tip = document.getElementById("cheese-spanner-following-preview");
    const video = tip.querySelector("video.bcfp-player");
    assert.ok(video);

    await waitForFollowingPlaybackDelay();
    await waitForAsyncCallbacks();

    let badge = tip.querySelector(".bcfp-sound-unlock");
    assert.ok(badge);
    assert.equal(hlsState.playCalls.length, 2);
    assert.equal(video.muted, true);
    assert.equal(video.defaultMuted, true);
    assert.equal(video.volume, 0);
    assert.equal(video.getAttribute("data-bcfp-player-state"), "ready");

    badge.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await waitForAsyncCallbacks();

    badge = tip.querySelector(".bcfp-sound-unlock");
    assert.equal(badge, null);
    assert.equal(hlsState.playCalls.length, 3);
    assert.equal(video.muted, false);
    assert.equal(video.defaultMuted, false);
    assert.equal(video.hasAttribute("muted"), false);
    assert.ok(Math.abs(video.volume - 0.15) < 1e-6);
});

test("following preview right click toggles and persists sound without expanding", async () => {
    const chrome = createFakeChrome({
        sync: {
            followingPreviewSoundEnabled: false,
            livePreviewRightClickSoundEnabled: true,
        },
    });
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    installFakeHls(dom);
    dom.window.fetch = createSoundPreviewFetch(dom, { liveId: "live-right-click" });
    evalFollowingPreviewTooltipScripts(dom);

    const { tip, video } = await runSoundPreview(dom, link, document);
    assert.equal(video.muted, true);
    let feedback = tip.querySelector("[data-bcfp-sound-feedback='1']");
    assert.ok(feedback);
    assert.equal(feedback.getAttribute("data-sound"), "off");
    assert.equal(feedback.hasAttribute("data-expanded"), false);
    assert.equal(dom.window.getComputedStyle(feedback).left, "8px");
    assert.equal(dom.window.getComputedStyle(feedback).bottom, "8px");
    assert.equal(dom.window.getComputedStyle(feedback.querySelector(".bcfp-sound-feedback-icon")).width, "16px");
    assert.equal(dom.window.getComputedStyle(feedback.querySelector(".bcfp-sound-feedback-label")).maxWidth, "0px");

    const bodyEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    tip.querySelector(".bcfp-body").dispatchEvent(bodyEvent);
    assert.equal(bodyEvent.defaultPrevented, false);
    assert.equal(chrome.testState.sync.followingPreviewSoundEnabled, false);
    assert.equal(tip.querySelector("[data-bcfp-sound-feedback='1']"), feedback);
    assert.equal(feedback.hasAttribute("data-expanded"), false);

    const enableEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    dispatchTrusted(video, enableEvent);
    await waitForAsyncCallbacks();

    assert.equal(enableEvent.defaultPrevented, true);
    assert.equal(video.muted, false);
    assert.ok(video.volume > 0);
    assert.equal(chrome.testState.sync.followingPreviewSoundEnabled, true);
    assert.equal(tip.querySelector("[data-bcfp-list-expanded='1']"), null);
    feedback = tip.querySelector("[data-bcfp-sound-feedback='1']");
    assert.ok(feedback);
    assert.equal(feedback.getAttribute("data-sound"), "on");
    assert.equal(feedback.textContent.trim(), "소리 켜짐");
    assert.equal(feedback.getAttribute("role"), "status");
    assert.equal(feedback.getAttribute("data-expanded"), "1");
    assert.equal(dom.window.getComputedStyle(feedback.querySelector(".bcfp-sound-feedback-label")).maxWidth, "80px");

    const disableEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    dispatchTrusted(video, disableEvent);
    await waitForAsyncCallbacks();

    assert.equal(disableEvent.defaultPrevented, true);
    assert.equal(video.muted, true);
    assert.equal(chrome.testState.sync.followingPreviewSoundEnabled, false);
    feedback = tip.querySelector("[data-bcfp-sound-feedback='1']");
    assert.ok(feedback);
    assert.equal(feedback.getAttribute("data-sound"), "off");
    assert.equal(feedback.textContent.trim(), "소리 꺼짐");
    assert.equal(feedback.getAttribute("data-expanded"), "1");
    assert.equal(tip.querySelectorAll("[data-bcfp-sound-feedback='1']").length, 1);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(feedback.isConnected, true);
    assert.equal(feedback.hasAttribute("data-expanded"), false);
    assert.equal(dom.window.getComputedStyle(feedback.querySelector(".bcfp-sound-feedback-label")).maxWidth, "0px");

    tip.dispatchEvent(new dom.window.MouseEvent("pointerleave", { bubbles: true }));
    assert.equal(tip.querySelector("[data-bcfp-sound-feedback='1']"), null);
});

test("following preview ignores page-dispatched right clicks for sound and its saved choice", async () => {
    const chrome = createFakeChrome({
        sync: {
            followingPreviewSoundEnabled: false,
            livePreviewRightClickSoundEnabled: true,
        },
    });
    const requests = [];
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (message, callback) => {
        requests.push(message);
        return send(message, callback);
    };
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    installFakeHls(dom);
    dom.window.fetch = createSoundPreviewFetch(dom, { liveId: "live-synthetic-right-click" });
    evalFollowingPreviewTooltipScripts(dom);

    const { tip, video } = await runSoundPreview(dom, link, document);
    assert.equal(video.muted, true);
    for (let i = 0; i < 3; i++) {
        const event = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
        video.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false, "the page's own context menu event is left alone");
    }
    await waitForAsyncCallbacks();
    assert.equal(video.muted, true);
    assert.equal(tip.querySelector("[data-bcfp-sound-feedback='1']")?.getAttribute("data-sound"), "off");
    assert.deepEqual(requests, [], "no settings store request");
    assert.equal(chrome.testState.sync.followingPreviewSoundEnabled, false);

    // The user's right click still turns the sound on and saves it once.
    const trusted = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    dispatchTrusted(video, trusted);
    await waitForAsyncCallbacks();
    assert.equal(trusted.defaultPrevented, true);
    assert.equal(video.muted, false);
    assert.equal(chrome.testState.sync.followingPreviewSoundEnabled, true);
    assert.equal(requests.length, 1);
});

test("global lives native hover stays site-owned and right click enables sound and enlargement", async () => {
    const chrome = createFakeChrome({
        sync: { followingPreviewVolumePercent: 42, livePreviewRightClickSoundEnabled: true },
    });
    const dom = createPageDom(
        [
            "<!doctype html><body><main><ul>",
            '<li><a id="nativeHost" href="/live/native-channel">',
            '<img src="https://nng-phinf.pstatic.net/native.jpg" alt=""><video id="nativePreview" muted></video>',
            '<span id="nativeElapsed" data-bcgt-live-elapsed-badge="1">01:23:45</span>',
            "</a></li></ul></main></body>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    const host = document.getElementById("nativeHost");
    const video = document.getElementById("nativePreview");
    const elapsed = document.getElementById("nativeElapsed");
    const rect = { bottom: 229, height: 189, left: 40, right: 376, top: 40, width: 336 };
    host.getBoundingClientRect = () => rect;
    video.getBoundingClientRect = () => rect;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
    video.muted = true;
    video.defaultMuted = true;
    video.volume = 0.7;
    const hlsState = installFakeHls(dom);
    let fetchCount = 0;
    dom.window.fetch = async () => {
        fetchCount += 1;
        return { ok: true, json: async () => ({ content: {} }) };
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    host.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();
    assert.equal(fetchCount, 0);
    assert.equal(hlsState.instances.length, 0);
    assert.equal(host.querySelectorAll("video").length, 1);
    const listHint = host.querySelector("[data-bcfp-list-hint='1']");
    assert.ok(listHint);
    assert.equal(listHint.textContent, "우클릭 시 확대 및 소리 재생");
    assert.equal(host.querySelector("[data-bcfp-sound-feedback='1']"), null);

    const expandEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    host.dispatchEvent(expandEvent);
    assert.equal(expandEvent.defaultPrevented, true);
    assert.equal(host.getAttribute("data-bcfp-list-expanded"), "1");
    assert.equal(video.muted, false);
    assert.ok(Math.abs(video.volume - 0.42) < 1e-6);
    assert.equal(dom.window.getComputedStyle(elapsed).visibility, "hidden");
    assert.equal(listHint.isConnected, false);
    assert.equal(host.querySelector("[data-bcfp-list-hint='1']"), null);
    assert.equal(host.querySelector("[data-bcfp-sound-feedback='1']"), null);

    for (const listener of [...chrome.testState.storageChangeListeners]) {
        listener({ livePreviewRightClickSoundEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();
    assert.equal(host.getAttribute("data-bcfp-list-expanded"), "1", "sound changes must not close focus mode");
    assert.equal(video.muted, true);
    assert.equal(video.defaultMuted, true);
    assert.equal(video.volume, 0.7);
    assert.equal(dom.window.getComputedStyle(elapsed).visibility, "hidden");
    assert.equal(host.querySelector("[data-bcfp-sound-feedback='1']"), null);
    assert.equal(host.querySelector("[data-bcfp-list-hint='1']"), null);

    const collapseEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    host.dispatchEvent(collapseEvent);
    assert.equal(collapseEvent.defaultPrevented, true);
    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
    assert.equal(video.muted, true);
    assert.equal(video.defaultMuted, true);
    assert.equal(video.volume, 0.7);
    assert.notEqual(dom.window.getComputedStyle(elapsed).visibility, "hidden");
    assert.equal(host.querySelector("[data-bcfp-list-hint='1']")?.textContent, "우클릭 시 확대");

    const disconnectEvent = new dom.window.MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
    });
    host.dispatchEvent(disconnectEvent);
    assert.equal(host.getAttribute("data-bcfp-list-expanded"), "1");
    video.remove();
    await waitForAsyncCallbacks();
    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
});

test("global lives right click focus stays available when right click sound is disabled", async () => {
    const chrome = createFakeChrome({ sync: { livePreviewRightClickSoundEnabled: false } });
    const dom = createPageDom(
        [
            "<!doctype html><body><main>",
            '<a id="nativeHost" href="/live/native-channel">',
            '<video id="nativePreview" muted></video>',
            '<span id="nativeElapsed" data-bcgt-live-elapsed-badge="1">01:23:45</span>',
            "</a></main></body>",
        ].join(""),
        "https://chzzk.naver.com/lives",
        chrome
    );
    const { document } = dom.window;
    const host = document.getElementById("nativeHost");
    const video = document.getElementById("nativePreview");
    const elapsed = document.getElementById("nativeElapsed");
    const rect = { bottom: 229, height: 189, left: 40, right: 376, top: 40, width: 336 };
    host.getBoundingClientRect = () => rect;
    video.getBoundingClientRect = () => rect;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
    video.muted = true;
    video.defaultMuted = true;
    video.volume = 0.7;

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    const expandEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    host.dispatchEvent(expandEvent);
    assert.equal(expandEvent.defaultPrevented, true);
    assert.equal(host.getAttribute("data-bcfp-list-expanded"), "1");
    assert.equal(video.muted, true);
    assert.equal(video.volume, 0.7);
    assert.equal(dom.window.getComputedStyle(elapsed).visibility, "hidden");

    const collapseEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    host.dispatchEvent(collapseEvent);
    assert.equal(collapseEvent.defaultPrevented, true);
    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
    assert.equal(video.muted, true);
    assert.equal(video.volume, 0.7);
    assert.notEqual(dom.window.getComputedStyle(elapsed).visibility, "hidden");
});

test("filtered injected live cards get a muted hover player and right click enlargement", async () => {
    const chrome = createFakeChrome({
        sync: {
            followingPreviewSoundEnabled: true,
            followingPreviewVolumePercent: 55,
            livePreviewRightClickSoundEnabled: true,
        },
    });
    const { card, document, dom, host, thumb } = createInjectedListPreviewDom(chrome);
    const hlsState = installFakeHls(dom, {
        levels: [{ height: 360 }, { height: 480 }, { height: 720 }, { height: 1080 }, { height: 1440 }],
    });
    const requests = [];
    const playbackJson = JSON.stringify({
        media: [{ mediaId: "HLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/list-preview.m3u8" }],
    });
    dom.window.fetch = async (url) => {
        requests.push(String(url));
        return {
            ok: true,
            json: async () => ({ content: { livePlaybackJson: playbackJson } }),
        };
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    thumb.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    assert.equal(requests.length, 1);
    await waitForAsyncCallbacks();

    const video = host.querySelector("video.bcfp-list-player");
    assert.ok(video);
    assert.equal(video.getAttribute("data-bcfp-player-state"), "ready");
    assert.equal(video.muted, true);
    assert.equal(video.volume, 0);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /\/live\/live-list\/auto-play-info$/);
    assert.deepEqual(hlsState.loadSources, ["https://nvelop-livecloud.pstatic.net/chzzk/live/list-preview.m3u8"]);
    assert.equal(hlsState.instances[0].autoLevelCapping, 1);
    assert.equal(hlsState.instances[0].nextAutoLevel, 1);
    assert.equal(hlsState.instances[0].nextLevel, -1);
    assert.equal(hlsState.instances[0].capLevelToPlayerSize, false, "hls.js size capping stays off so 480p holds");
    const listHint = host.querySelector("[data-bcfp-list-hint='1']");
    assert.ok(listHint);
    assert.equal(listHint.textContent, "우클릭 시 확대 및 소리 재생");
    assert.equal(host.querySelector("[data-bcfp-sound-feedback='1']"), null);

    const expandEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    video.dispatchEvent(expandEvent);
    assert.equal(expandEvent.defaultPrevented, true);
    assert.equal(host.getAttribute("data-bcfp-list-expanded"), "1");
    assert.equal(video.muted, false);
    assert.ok(Math.abs(video.volume - 0.55) < 1e-6);
    assert.equal(listHint.isConnected, false);
    assert.equal(host.querySelector("[data-bcfp-list-hint='1']"), null);
    assert.equal(host.querySelector("[data-bcfp-sound-feedback='1']"), null);
    assert.equal(hlsState.instances[0].autoLevelCapping, 3);
    assert.equal(hlsState.instances[0].nextAutoLevel, 3);
    assert.equal(hlsState.instances[0].nextLevel, -1);
    assert.equal(hlsState.instances[0].capLevelToPlayerSize, false);
    assert.equal(dom.window.getComputedStyle(document.getElementById("injectedElapsed")).visibility, "hidden");

    const collapseEvent = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    video.dispatchEvent(collapseEvent);
    assert.equal(collapseEvent.defaultPrevented, true);
    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
    assert.equal(video.muted, true);
    assert.equal(video.volume, 0);
    assert.equal(host.querySelector("[data-bcfp-list-hint='1']")?.textContent, "우클릭 시 확대 및 소리 재생");
    assert.equal(host.querySelector("[data-bcfp-sound-feedback='1']"), null);
    assert.equal(hlsState.instances[0].autoLevelCapping, 1);
    assert.equal(hlsState.instances[0].nextAutoLevel, 1);
    assert.equal(hlsState.instances[0].nextLevel, -1);
    assert.equal(hlsState.instances[0].capLevelToPlayerSize, false, "hls.js size capping stays off so 480p holds");
    assert.notEqual(dom.window.getComputedStyle(document.getElementById("injectedElapsed")).visibility, "hidden");

    video.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
    assert.equal(video.muted, true);
    assert.equal(hlsState.instances[0].autoLevelCapping, 1);
    assert.notEqual(dom.window.getComputedStyle(document.getElementById("injectedElapsed")).visibility, "hidden");

    video.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
    assert.equal(video.muted, true);
    assert.equal(hlsState.instances[0].autoLevelCapping, 1);
    assert.notEqual(dom.window.getComputedStyle(document.getElementById("injectedElapsed")).visibility, "hidden");

    video.remove();
    await waitForAsyncCallbacks();
    assert.equal(hlsState.destroyed.length, 1);
    assert.equal(card.hasAttribute("data-bcfp-active"), false);

    thumb.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();
    const secondVideo = host.querySelector("video.bcfp-list-player");
    assert.ok(secondVideo);

    secondVideo.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    assert.equal(host.getAttribute("data-bcfp-list-expanded"), "1");
    assert.equal(hlsState.instances[1].autoLevelCapping, 3);
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
    assert.equal(secondVideo.muted, true);
    assert.equal(hlsState.instances[1].autoLevelCapping, 1);
    assert.notEqual(dom.window.getComputedStyle(document.getElementById("injectedElapsed")).visibility, "hidden");

    card.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    await waitForAsyncCallbacks();
    assert.equal(host.querySelector("video.bcfp-list-player"), null);
    assert.equal(hlsState.destroyed.length, 2);

    thumb.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();
    const routeVideo = host.querySelector("video.bcfp-list-player");
    routeVideo.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    assert.equal(host.getAttribute("data-bcfp-list-expanded"), "1");
    assert.equal(hlsState.instances[2].autoLevelCapping, 3);

    dom.window.history.pushState({}, "", "/following");
    dom.window.dispatchEvent(new dom.window.CustomEvent("cheese-spanner:routechange", { detail: { source: "test" } }));
    await waitForAsyncCallbacks();
    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
    assert.equal(hlsState.instances[2].autoLevelCapping, 1);
    assert.equal(routeVideo.muted, true);
    assert.notEqual(dom.window.getComputedStyle(document.getElementById("injectedElapsed")).visibility, "hidden");
    assert.equal(hlsState.destroyed.length, 3);
});

test("following preview aborts stale live-detail requests during rapid hover", async () => {
    const chrome = createFakeChrome();
    const { document, dom, link } = createFollowingPreviewDom(chrome);
    const ul = document.querySelector("#following ul");
    const secondItem = document.createElement("li");
    secondItem.className = "following_item";
    secondItem.innerHTML = [
        '<a id="secondLiveLink" href="/live/channel-456" aria-label="\uB450 \uBC88\uC9F8 \uCC44\uB110">',
        '<img src="https://nng-phinf.pstatic.net/second-thumb.jpg" alt="">',
        '<span class="name_text">\uB450 \uBC88\uC9F8 \uCC44\uB110</span>',
        '<span class="live_title">\uB450 \uBC88\uC9F8 \uBC29\uC1A1</span>',
        "</a>",
    ].join("");
    ul.appendChild(secondItem);

    const secondLink = document.getElementById("secondLiveLink");
    secondItem.getBoundingClientRect = () => ({
        left: 12,
        top: 136,
        right: 196,
        bottom: 188,
        width: 184,
        height: 52,
    });
    secondLink.getBoundingClientRect = secondItem.getBoundingClientRect;

    const calls = [];
    dom.window.fetch = (url, init) => {
        calls.push({ signal: init.signal, url });
        return new Promise((resolve, reject) => {
            init.signal.addEventListener("abort", () => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
            });
        });
    };

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewFetchDelay();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].signal.aborted, false);
    assert.match(calls[0].url, /channel-123/);

    link.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: secondLink }));
    secondLink.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewFetchDelay();

    assert.equal(calls.length, 2);
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(calls[1].signal.aborted, false);
    assert.match(calls[1].url, /channel-456/);
    assert.equal(
        document.querySelector("#cheese-spanner-following-preview[data-show='1'] .bcfp-title").textContent,
        "\uB450 \uBC88\uC9F8 \uBC29\uC1A1"
    );

    secondLink.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    await waitForAsyncCallbacks();
    assert.equal(calls[1].signal.aborted, true);
});

test("following preview tooltip ignores live links outside the following sidebar", async () => {
    const chrome = createFakeChrome();
    const { document, dom } = createFollowingPreviewDom(chrome);
    const mainLiveLink = document.getElementById("mainLiveLink");
    let fetchCount = 0;

    dom.window.fetch = async () => {
        fetchCount += 1;
        throw new Error("main live cards should not request following preview data");
    };

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    mainLiveLink.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewDelay();
    await waitForAsyncCallbacks();

    assert.equal(fetchCount, 0);
    assert.equal(document.getElementById("cheese-spanner-following-preview"), null);
});

test("following preview tooltip removes listeners and UI when the option is disabled", async () => {
    const chrome = createFakeChrome();
    const { document, dom, item, link } = createFollowingPreviewDom(chrome);

    dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({
            content: {
                liveTitle: "\uC635\uC158 \uD14C\uC2A4\uD2B8 \uC81C\uBAA9",
                channel: { channelName: "\uC635\uC158 \uD14C\uC2A4\uD2B8" },
            },
        }),
    });

    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewDelay();
    await waitForAsyncCallbacks();

    assert.ok(document.querySelector("#cheese-spanner-following-preview[data-show='1']"));
    assert.equal(item.getAttribute("data-bcfp-active"), "1");

    for (const listener of [...chrome.testState.storageChangeListeners]) {
        listener({ followingPreviewTooltipEnabled: { newValue: false } }, "sync");
    }
    await waitForAsyncCallbacks();

    assert.deepEqual(
        JSON.parse(document.documentElement.getAttribute("data-cheese-spanner-live-preview-fast-hover-options")),
        { enabled: false }
    );

    assert.equal(document.getElementById("cheese-spanner-following-preview"), null);
    assert.equal(document.getElementById("cheese-spanner-following-preview-style"), null);
    assert.equal(item.hasAttribute("data-bcfp-active"), false);

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewDelay();
    await waitForAsyncCallbacks();

    assert.equal(document.getElementById("cheese-spanner-following-preview"), null);
});

// fetchJson aborts its own controller on timeout, so a timed-out request rejects with AbortError like a
// cancelled one. Shrinking the 8s timeout keeps the real shared fetchJson path under test.
function shortenPreviewFetchTimeout(dom) {
    const nativeSetTimeout = dom.window.setTimeout.bind(dom.window);
    dom.window.setTimeout = (callback, delay, ...args) =>
        nativeSetTimeout(callback, delay === 8000 ? 5 : delay, ...args);
}

test("following preview shows the error card when live-detail times out instead of staying loading", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    shortenPreviewFetchTimeout(dom);
    const signals = [];
    dom.window.fetch = (_url, init) => {
        signals.push(init.signal);
        return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new dom.window.DOMException("aborted", "AbortError")));
        });
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const tip = document.getElementById("cheese-spanner-following-preview");
    await waitForCondition(() => tip.dataset.state === "error");
    assert.equal(signals.length, 1);
    assert.equal(tip.getAttribute("data-show"), "1");
    assert.equal(tip.querySelector(".bcfp-title").textContent, "DOM 방송 제목");
});

test("following preview keeps live-detail playback when auto-play-info times out", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    shortenPreviewFetchTimeout(dom);
    const hlsState = installFakeHls(dom);
    const playbackUrl = "https://ex-nlive-streaming.navercdn.com/chzzk/live/detail-master.m3u8";
    const requests = [];
    dom.window.fetch = (url, init) => {
        requests.push(String(url));
        if (String(url).includes("/live-detail")) {
            return Promise.resolve({
                ok: true,
                json: async () => ({
                    content: {
                        liveId: "live-timeout",
                        liveTitle: "API live title",
                        channel: { channelName: "API channel" },
                        livePlaybackJson: JSON.stringify({ media: [{ mediaId: "HLS", path: playbackUrl }] }),
                    },
                }),
            });
        }
        return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new dom.window.DOMException("aborted", "AbortError")));
        });
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    const tip = document.getElementById("cheese-spanner-following-preview");
    await waitForCondition(() => tip.dataset.state === "ready");
    assert.equal(tip.querySelector(".bcfp-title").textContent, "API live title");
    assert.match(requests[1], /\/live\/live-timeout\/auto-play-info$/);
    await waitForCondition(() => hlsState.loadSources.length === 1, { timeoutMs: 1500 });
    assert.deepEqual(hlsState.loadSources, [playbackUrl]);
});

test("a cancelled following preview request still stops quietly without an error card", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    const signals = [];
    dom.window.fetch = (_url, init) => {
        signals.push(init.signal);
        return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new dom.window.DOMException("aborted", "AbortError")));
        });
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewFetchDelay();
    assert.equal(signals.length, 1);
    link.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    await waitForAsyncCallbacks();
    const tip = document.getElementById("cheese-spanner-following-preview");
    assert.equal(signals[0].aborted, true);
    assert.equal(tip.hasAttribute("data-show"), false);
    assert.equal(tip.hasAttribute("data-state"), false);
});

test("an injected list card drops its active mark when auto-play-info times out", async () => {
    const { card, document, dom, host, thumb } = createInjectedListPreviewDom();
    shortenPreviewFetchTimeout(dom);
    dom.window.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new dom.window.DOMException("aborted", "AbortError")));
        });
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    thumb.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    assert.equal(card.getAttribute("data-bcfp-active"), "1");
    await waitForCondition(() => !card.hasAttribute("data-bcfp-active"));
    assert.equal(host.querySelector("video.bcfp-list-player"), null);
});

async function openPlayingFollowingPreview(dom, document, link) {
    const hlsState = installFakeHls(dom);
    dom.window.fetch = createSoundPreviewFetch(dom, { liveId: "live-sound" });
    evalFollowingPreviewTooltipScripts(dom);
    const { tip, video } = await runSoundPreview(dom, link, document);
    assert.equal(hlsState.instances.length, 1);
    assert.equal(video.getAttribute("data-bcfp-player-state"), "ready");
    assert.equal(tip.getAttribute("data-show"), "1");
    return { hlsState, tip, video };
}

test("an open following preview closes when its row is reused for another channel", async () => {
    const { document, dom, item, link } = createFollowingPreviewDom();
    const { hlsState, tip } = await openPlayingFollowingPreview(dom, document, link);

    link.setAttribute("href", "/live/other-channel");
    link.querySelector(".name_text").textContent = "다른 채널";
    await waitForAsyncCallbacks();

    assert.equal(tip.hasAttribute("data-show"), false);
    assert.equal(hlsState.destroyed.length, 1);
    assert.equal(item.hasAttribute("data-bcfp-active"), false);
});

test("an open following preview closes and stops playback when its row is removed", async () => {
    const { document, dom, item, link } = createFollowingPreviewDom();
    const { hlsState, tip } = await openPlayingFollowingPreview(dom, document, link);

    item.remove();
    await waitForAsyncCallbacks();

    assert.equal(tip.hasAttribute("data-show"), false);
    assert.equal(hlsState.destroyed.length, 1);
});

test("a late live-detail response is not attached to a row reused for another channel", async () => {
    const { document, dom, item, link } = createFollowingPreviewDom();
    const hlsState = installFakeHls(dom);
    let resolveDetail;
    dom.window.fetch = (url) => {
        if (String(url).includes("/live-detail")) {
            return new Promise((resolve) => {
                resolveDetail = resolve;
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    link.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForFollowingPreviewFetchDelay();
    assert.equal(typeof resolveDetail, "function");

    // The row is reused for another channel while live-detail is still pending.
    const tip = document.getElementById("cheese-spanner-following-preview");
    link.setAttribute("href", "/live/other-channel");
    resolveDetail({
        ok: true,
        json: async () => ({
            content: {
                liveId: "live-old",
                liveTitle: "old channel title",
                livePlaybackJson: JSON.stringify({
                    media: [{ mediaId: "HLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/old.m3u8" }],
                }),
            },
        }),
    });
    await waitForAsyncCallbacks();
    await waitForFollowingPlaybackDelay();

    assert.notEqual(tip.dataset.state, "ready");
    assert.equal(tip.hasAttribute("data-show"), false);
    assert.equal(hlsState.instances.length, 0);
    assert.equal(item.hasAttribute("data-bcfp-active"), false);
});

test("the list preview hint is revealable on hosts that are already positioned", async () => {
    const chrome = createFakeChrome({ sync: { livePreviewRightClickSoundEnabled: true } });
    const { document, dom, host, thumb } = createInjectedListPreviewDom(chrome);
    installFakeHls(dom);
    const playbackJson = JSON.stringify({
        media: [{ mediaId: "HLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/list-preview.m3u8" }],
    });
    dom.window.fetch = async () => ({ ok: true, json: async () => ({ content: { livePlaybackJson: playbackJson } }) });
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    thumb.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();
    const hint = host.querySelector("[data-bcfp-list-hint='1']");
    assert.ok(hint);
    assert.equal(dom.window.getComputedStyle(host).position, "relative", "injected hosts are positioned already");

    const style = document.getElementById("cheese-spanner-following-preview-style");
    const revealRules = flattenStyleRules(style.sheet.cssRules).filter(
        (rule) => rule.selectorText?.includes(":hover") && rule.style?.visibility === "visible"
    );
    const revealsHint = revealRules.some((rule) =>
        rule.selectorText
            .split(",")
            .some((selector) => document.querySelector(selector.replace(/:hover/g, "").trim()) === hint)
    );
    assert.equal(revealsHint, true, "a hover rule must reveal the hint on this host");

    host.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    await waitForAsyncCallbacks();
    assert.equal(host.hasAttribute("data-bcfp-list-hint-surface"), false);
    assert.equal(host.classList.contains("bcfp-list-hint-host"), false);
});

test("the list preview hint still gets the static-position fix on unpositioned surfaces", async () => {
    const chrome = createFakeChrome({ sync: { livePreviewRightClickSoundEnabled: true } });
    const { document, dom, host, thumb } = createInjectedListPreviewDom(chrome);
    installFakeHls(dom);
    const playbackJson = JSON.stringify({
        media: [{ mediaId: "HLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/list-preview.m3u8" }],
    });
    dom.window.fetch = async () => ({ ok: true, json: async () => ({ content: { livePlaybackJson: playbackJson } }) });
    const nativeGetComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    dom.window.getComputedStyle = (el, ...rest) => {
        const computed = nativeGetComputedStyle(el, ...rest);
        if (el !== host) return computed;
        return new Proxy(computed, { get: (target, key) => (key === "position" ? "static" : target[key]) });
    };
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    thumb.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();
    assert.ok(host.querySelector("[data-bcfp-list-hint='1']"));
    assert.equal(host.classList.contains("bcfp-list-hint-host"), true);
    assert.equal(host.getAttribute("data-bcfp-list-hint-surface"), "1");
});

test("preview HLS keeps the 480p cap when hls.js re-caps levels to the player size", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    const hlsState = installFakeHls(dom, {
        levels: [{ height: 360 }, { height: 480 }, { height: 720 }, { height: 1080 }],
    });
    // Emulates hls.js 1.6 CapLevelController: with capLevelToPlayerSize on, a 1s timer rewrites
    // autoLevelCapping from the player rect x devicePixelRatio (here a DPR 3 card picks 1080p).
    const BaseHls = dom.window.Hls;
    class CappingHls extends BaseHls {
        constructor(config) {
            super(config);
            this.sizeCapping = Boolean(config.capLevelToPlayerSize);
        }
        get capLevelToPlayerSize() {
            return Boolean(this.sizeCapping);
        }
        set capLevelToPlayerSize(value) {
            const next = Boolean(value);
            if (next === Boolean(this.sizeCapping)) return;
            this.sizeCapping = next;
            if (!next) this.autoLevelCapping = -1;
        }
        detectPlayerSize() {
            if (this.sizeCapping) this.autoLevelCapping = 3;
        }
    }
    CappingHls.Events = BaseHls.Events;
    dom.window.Hls = CappingHls;
    dom.window.fetch = createSoundPreviewFetch(dom, { liveId: "live-cap" });
    evalFollowingPreviewTooltipScripts(dom);
    await runSoundPreview(dom, link, document);

    const hls = hlsState.instances[0];
    assert.ok(hls);
    assert.equal(hls.autoLevelCapping, 1);
    hls.detectPlayerSize();
    assert.equal(hls.autoLevelCapping, 1, "the player-size timer must not lift the 480p preview cap");
    assert.equal(hls.capLevelToPlayerSize, false);
});

test("hiding or leaving the tab closes the following preview and stops its sound and HLS", async () => {
    for (const leave of ["visibilitychange", "pagehide"]) {
        const chrome = createFakeChrome({ sync: { followingPreviewSoundEnabled: true } });
        const { document, dom, item, link } = createFollowingPreviewDom(chrome);
        const { hlsState, tip, video } = await openPlayingFollowingPreview(dom, document, link);
        assert.equal(video.muted, false);

        if (leave === "visibilitychange") {
            Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
            document.dispatchEvent(new dom.window.Event("visibilitychange"));
        } else {
            dom.window.dispatchEvent(new dom.window.Event("pagehide"));
        }

        assert.equal(tip.hasAttribute("data-show"), false, leave);
        assert.equal(hlsState.destroyed.length, 1, leave);
        assert.equal(item.hasAttribute("data-bcfp-active"), false, leave);
        assert.equal(video.isConnected, false, leave);
    }
});

test("a visible visibilitychange keeps the open following preview", async () => {
    const { document, dom, link } = createFollowingPreviewDom();
    const { hlsState, tip } = await openPlayingFollowingPreview(dom, document, link);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    assert.equal(tip.getAttribute("data-show"), "1");
    assert.equal(hlsState.destroyed.length, 0);
});

test("hiding the tab ends an injected list preview and its enlargement", async () => {
    const chrome = createFakeChrome({ sync: { livePreviewRightClickSoundEnabled: true } });
    const { card, document, dom, host, thumb } = createInjectedListPreviewDom(chrome);
    const hlsState = installFakeHls(dom);
    const playbackJson = JSON.stringify({
        media: [{ mediaId: "HLS", path: "https://nvelop-livecloud.pstatic.net/chzzk/live/list-preview.m3u8" }],
    });
    dom.window.fetch = async () => ({ ok: true, json: async () => ({ content: { livePlaybackJson: playbackJson } }) });
    evalFollowingPreviewTooltipScripts(dom);
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    thumb.dispatchEvent(new dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();
    const video = host.querySelector("video.bcfp-list-player");
    video.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    assert.equal(host.getAttribute("data-bcfp-list-expanded"), "1");
    assert.equal(video.muted, false);

    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new dom.window.Event("visibilitychange"));

    assert.equal(host.hasAttribute("data-bcfp-list-expanded"), false);
    assert.equal(host.querySelector("video.bcfp-list-player"), null);
    assert.equal(hlsState.destroyed.length, 1);
    assert.equal(card.hasAttribute("data-bcfp-active"), false);
});

test("injected list cards keep their active marker without sidebar green border highlight", async (t) => {
    const injected = createInjectedListPreviewDom();
    installFakeHls(injected.dom);
    t.after(() => injected.dom.window.close());
    injected.dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({ content: { livePlaybackJson: JSON.stringify({ media: [] }) } }),
    });
    evalFollowingPreviewTooltipScripts(injected.dom);
    injected.document.dispatchEvent(new injected.dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    injected.thumb.dispatchEvent(new injected.dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();
    assert.equal(injected.card.getAttribute("data-bcfp-active"), "1");
    assert.equal(injected.card.matches('[data-bcfp-active="1"]:not([data-bcgt-injected="1"])'), false);
    const injectedStyle = injected.dom.window.getComputedStyle(injected.card);
    assert.notEqual(injectedStyle.boxShadow, "0 0 0 1px var(--bct-brand-border)");
    assert.match(
        injected.document.getElementById("cheese-spanner-following-preview-style")?.textContent || "",
        /\[data-bcfp-active="1"\]:not\(\[data-bcgt-injected="1"\]\)/
    );

    const sidebar = createFollowingPreviewDom();
    installFakeHls(sidebar.dom);
    t.after(() => sidebar.dom.window.close());
    sidebar.dom.window.fetch = async () => ({
        ok: true,
        json: async () => ({ content: { liveTitle: "테스트", channel: { channelName: "채널" } } }),
    });
    evalFollowingPreviewTooltipScripts(sidebar.dom);
    sidebar.document.dispatchEvent(new sidebar.dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();

    sidebar.link.dispatchEvent(new sidebar.dom.window.Event("pointerover", { bubbles: true }));
    await waitForAsyncCallbacks();
    assert.equal(sidebar.item.getAttribute("data-bcfp-active"), "1");
    assert.equal(sidebar.item.matches('[data-bcfp-active="1"]:not([data-bcgt-injected="1"])'), true);
});
