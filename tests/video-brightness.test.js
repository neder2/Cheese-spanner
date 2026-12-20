const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const {
    readRepoFile,
    createFakeChrome,
    createDom,
    evalRepoScript,
    dispatch,
    dispatchTrusted,
    queryOption,
    waitForAsyncCallbacks,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const STYLE_ID = "cheese-spanner-video-brightness-style";
const ROW_ID = "cheese-spanner-brightness-row";
const EXPAND_ID = "cheese-spanner-brightness-expand";
const VALUE_ID = "cheese-spanner-brightness-value";
const CONTROL_ROW_ID = "cheese-spanner-brightness-control";
const SLIDER_ID = "cheese-spanner-brightness-slider";
const RESET_ID = "cheese-spanner-brightness-reset";
const SETTINGS_STORE = "cheese-spanner:settings-store";

const MENU = `<div class="pzp-settings pzp-pc-settings pzp-pc__settings" role="menu">
<button class="pzp-ui-setting-home-item" role="menuitem" id="native-quality"><span class="pzp-ui-setting-home-item__top"><span class="pzp-ui-setting-home-item__left"><span class="pzp-ui-setting-home-item__label">해상도</span></span></span></button></div>`;
const markup = `<div id="layout-body"><main><div class="pzp-pc"><div class="pzp-pc__video"><video></video></div>
<div class="pzp-pc__bottom-buttons-right"><button class="pzp-setting-button" aria-label="설정" aria-expanded="false"></button></div>
${MENU}</div></main></div>`;

function fixture(t, sync = { videoBrightnessEnabled: true }, path = "/live/test-channel") {
    const chrome = createFakeChrome({ sync });
    const dom = new JSDOM(`<!doctype html><html><body>${markup}</body></html>`, {
        url: `https://chzzk.naver.com${path}`,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    const w = dom.window;
    const doc = w.document;
    w.chrome = chrome;
    const video = doc.querySelector("video");
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    w.HTMLElement.prototype.getBoundingClientRect = function () {
        return this.closest(".pzp-pc")
            ? { x: 0, y: 0, left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }
            : { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
    };
    for (const file of ["shared/settings.js", ...dataScripts, "content.js", "shared/uiTheme.js"]) {
        w.eval(readRepoFile(file));
    }
    w.eval(readRepoFile("features/videoBrightness.js"));
    t.after(() => {
        w.CheeseSpanner.videoBrightness?.stop?.();
        w.close();
    });
    doc.dispatchEvent(new w.Event("DOMContentLoaded"));

    const change = (patch) => {
        const changes = {};
        for (const [key, value] of Object.entries(patch)) {
            changes[key] = { oldValue: chrome.testState.sync[key], newValue: value };
            chrome.testState.sync[key] = value;
        }
        for (const listener of [...chrome.testState.storageChangeListeners]) listener(changes, "sync");
    };

    return {
        dom,
        w,
        doc,
        chrome,
        video: () => doc.querySelector("video"),
        row: () => doc.getElementById(ROW_ID),
        expand: () => doc.getElementById(EXPAND_ID),
        valueLabel: () => doc.getElementById(VALUE_ID),
        controlRow: () => doc.getElementById(CONTROL_ROW_ID),
        slider: () => doc.getElementById(SLIDER_ID),
        reset: () => doc.getElementById(RESET_ID),
        change,
    };
}

test("video brightness stays inactive by default and applies remembered level when enabled", async (t) => {
    const off = fixture(t, {});
    await waitForAsyncCallbacks();
    assert.equal(off.doc.getElementById(STYLE_ID), null);
    assert.equal(off.row(), null);
    assert.equal(off.video().hasAttribute("data-bcvb-brightness"), false);

    const on = fixture(t, { videoBrightnessEnabled: true, videoBrightnessLevel: 145 }, "/video/12345");
    await waitForCondition(() => on.row() && on.video().getAttribute("data-bcvb-brightness") === "1");
    assert.equal(on.video().style.getPropertyValue("--bcvb-brightness"), "1.45");
    assert.equal(on.valueLabel().textContent, "145%");
    assert.equal(on.controlRow().hidden, true);
    assert.equal(on.reset().disabled, false);

    // Default 100% keeps no filter attribute on the video.
    on.change({ videoBrightnessLevel: 100 });
    assert.equal(on.video().hasAttribute("data-bcvb-brightness"), false);
    assert.equal(on.video().style.getPropertyValue("--bcvb-brightness"), "");
    assert.equal(on.reset().disabled, true);
});

test("the brightness filter and slider keep the stored percentage until an explicit five-percent edit", async (t) => {
    const f = fixture(t, { videoBrightnessEnabled: true, videoBrightnessLevel: 137 });
    await waitForCondition(() => f.slider());
    assert.equal(f.video().style.getPropertyValue("--bcvb-brightness"), "1.37");
    assert.equal(f.valueLabel().textContent, "137%");
    assert.equal(f.slider().value, "137");
    assert.equal(f.slider().validity.stepMismatch, false);
    assert.equal(f.chrome.testState.runtimeMessages.length, 0);
    f.slider().stepUp();
    dispatchTrusted(f.slider(), new f.w.Event("input", { bubbles: true }));
    dispatchTrusted(f.slider(), new f.w.Event("change", { bubbles: true }));
    assert.equal(f.slider().value, "140");
    assert.equal(f.slider().step, "5");
    assert.equal(f.slider().getAttribute("aria-valuetext"), "140%");
    assert.equal(f.video().style.getPropertyValue("--bcvb-brightness"), "1.4");
    await waitForCondition(() => f.chrome.testState.sync.videoBrightnessLevel === 140);
    assert.equal(f.chrome.testState.runtimeMessages.filter((message) => message.type === SETTINGS_STORE).length, 1);
});

test("unrelated option changes do not rewrite brightness menu attributes", async (t) => {
    const f = fixture(t, { videoBrightnessEnabled: true, videoBrightnessLevel: 120 });
    await waitForCondition(() => f.slider());
    const observer = new f.w.MutationObserver(() => {});
    observer.observe(f.controlRow(), { attributes: true, subtree: true });
    f.change({ optionsTheme: "dark" });
    const mutations = observer.takeRecords();
    observer.disconnect();
    assert.equal(mutations.length, 0);
});

test("gear menu expands slider, persists trusted edits through settings store, and resets to 100%", async (t) => {
    const f = fixture(t, { videoBrightnessEnabled: true });
    await waitForCondition(() => f.row());

    dispatchTrusted(f.expand(), new f.w.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(f.expand().getAttribute("aria-expanded"), "true");
    assert.equal(f.controlRow().hidden, false);

    // Untrusted page-dispatched slider input must never persist.
    f.slider().value = "175";
    f.slider().dispatchEvent(new f.w.Event("input", { bubbles: true }));
    assert.equal(f.chrome.testState.sync.videoBrightnessLevel, undefined);
    assert.equal(f.video().hasAttribute("data-bcvb-brightness"), false);

    // Trusted drag updates video immediately and persists debounced.
    f.slider().value = "160";
    dispatchTrusted(f.slider(), new f.w.Event("input", { bubbles: true }));
    assert.equal(f.video().getAttribute("data-bcvb-brightness"), "1");
    assert.equal(f.video().style.getPropertyValue("--bcvb-brightness"), "1.6");
    assert.equal(f.valueLabel().textContent, "160%");
    assert.equal(f.reset().disabled, false);

    await waitForCondition(() => f.chrome.testState.sync.videoBrightnessLevel === 160);
    assert.ok(
        f.chrome.testState.runtimeMessages.some(
            (msg) => msg?.type === SETTINGS_STORE && msg.values?.videoBrightnessLevel === 160
        )
    );

    // Reset button restores 100%, removes filter, and persists immediately.
    dispatchTrusted(f.reset(), new f.w.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(f.video().hasAttribute("data-bcvb-brightness"), false);
    assert.equal(f.valueLabel().textContent, "100%");
    assert.equal(f.reset().disabled, true);
    await waitForCondition(() => f.chrome.testState.sync.videoBrightnessLevel === 100);
});

test("video brightness ignores ad videos and cleans up on OFF, SPA leave, and pagehide", async (t) => {
    const f = fixture(t, { videoBrightnessEnabled: true, videoBrightnessLevel: 130 });
    await waitForCondition(() => f.row() && f.video().getAttribute("data-bcvb-brightness") === "1");

    // Replacing the video with an ad-wrapped video clears the filter.
    const adWrap = f.doc.createElement("div");
    adWrap.id = "preAdPlayerWrapper";
    const adVideo = f.doc.createElement("video");
    adWrap.append(adVideo);
    const pzpVideo = f.doc.querySelector(".pzp-pc__video");
    pzpVideo.replaceChildren(adWrap);
    await waitForCondition(() => adVideo.isConnected && f.row() === null);
    assert.equal(adVideo.hasAttribute("data-bcvb-brightness"), false);

    // Restoring main video reapplies the remembered brightness.
    const mainVideo = f.doc.createElement("video");
    Object.defineProperty(mainVideo, "readyState", { configurable: true, get: () => 4 });
    pzpVideo.replaceChildren(mainVideo);
    await waitForCondition(() => mainVideo.getAttribute("data-bcvb-brightness") === "1");
    assert.equal(mainVideo.style.getPropertyValue("--bcvb-brightness"), "1.3");

    // Leaving playback route clears the filter and gear menu.
    f.w.history.pushState({}, "", "/");
    f.w.dispatchEvent(new f.w.PopStateEvent("popstate"));
    await waitForCondition(() => mainVideo.hasAttribute("data-bcvb-brightness") === false && f.row() === null);

    // Returning to playback restores both.
    f.w.history.pushState({}, "", "/live/other-channel");
    f.w.dispatchEvent(new f.w.PopStateEvent("popstate"));
    await waitForCondition(() => mainVideo.getAttribute("data-bcvb-brightness") === "1" && f.row() !== null);

    // pagehide removes style, menu, and filter.
    f.w.dispatchEvent(new f.w.Event("pagehide"));
    assert.equal(mainVideo.hasAttribute("data-bcvb-brightness"), false);
    assert.equal(f.doc.getElementById(STYLE_ID), null);
    assert.equal(f.row(), null);

    // pageshow restores when still enabled, then option OFF removes everything.
    f.w.dispatchEvent(new f.w.Event("pageshow"));
    await waitForCondition(() => mainVideo.getAttribute("data-bcvb-brightness") === "1");
    f.change({ videoBrightnessEnabled: false });
    assert.equal(mainVideo.hasAttribute("data-bcvb-brightness"), false);
    assert.equal(f.doc.getElementById(STYLE_ID), null);
    assert.equal(f.row(), null);
});

test("video brightness uses shared theme tokens without hardcoded fallbacks", async (t) => {
    const f = fixture(t, { videoBrightnessEnabled: true });
    await waitForCondition(() => f.row());
    const style = f.doc.getElementById(STYLE_ID);
    assert.ok(f.doc.getElementById("cheese-spanner-ui-theme"));
    assert.ok(style);
    assert.doesNotMatch(style.textContent, /var\(--bct-[^,)]+,/);
});

test("options page binds videoBrightnessEnabled and videoBrightnessLevel slider", async (t) => {
    const chrome = createFakeChrome({ sync: { videoBrightnessEnabled: true, videoBrightnessLevel: 125 } });
    const dom = createDom("options.html", "options.html", chrome);
    t.after(() => dom.window.close());
    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "options.js");
    await waitForAsyncCallbacks();

    const { document } = dom.window;
    const toggle = queryOption(document, "videoBrightnessEnabled");
    const slider = queryOption(document, "videoBrightnessLevel");
    const output = document.querySelector('output[for="videoBrightnessLevel"]');
    assert.equal(toggle.checked, true);
    assert.equal(slider.value, "125");
    assert.equal(output.textContent, "125%");

    slider.value = "170";
    dispatch(dom, slider, "input");
    assert.equal(output.textContent, "170%");
    document.getElementById("save").click();
    await waitForAsyncCallbacks();
    assert.equal(chrome.testState.sync.videoBrightnessLevel, 170);
});

test("external sync brightness change overrides an unsaved failed override", async (t) => {
    const f = fixture(t, { videoBrightnessEnabled: true, videoBrightnessLevel: 100 });
    await waitForCondition(() => f.row());

    const origSend = f.chrome.runtime.sendMessage;
    f.chrome.runtime.sendMessage = (message, callback) => {
        if (message?.type === SETTINGS_STORE) {
            callback?.({ ok: false, error: "storage-write-failed" });
            return Promise.resolve({ ok: false, error: "storage-write-failed" });
        }
        return origSend(message, callback);
    };

    dispatchTrusted(f.expand(), new f.w.MouseEvent("click", { bubbles: true, cancelable: true }));
    f.slider().value = "155";
    dispatchTrusted(f.slider(), new f.w.Event("input", { bubbles: true }));
    dispatchTrusted(f.slider(), new f.w.Event("change", { bubbles: true }));
    await waitForAsyncCallbacks();
    assert.equal(f.video().style.getPropertyValue("--bcvb-brightness"), "1.55");

    f.change({ videoBrightnessLevel: 85 });
    assert.equal(f.video().style.getPropertyValue("--bcvb-brightness"), "0.85");
    assert.equal(f.valueLabel().textContent, "85%");
});
