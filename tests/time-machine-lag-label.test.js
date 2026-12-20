const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { createFakeChrome, readRepoFile, waitForCondition } = require("./helpers/extension-page-fixture.js");

const LABEL_ID = "cheese-spanner-live-lag-label";
const PATCHED_ATTR = "data-bctm-text-patched";

function fixture(t, { ad = false, buttonAttrs = "" } = {}) {
    const adMedia = ad ? `<div data-role="imaAdContainerEl"><video class="ad"></video></div>` : "";
    const dom = new JSDOM(
        `<!doctype html><body><div class="pzp-pc"><video class="main"></video>${adMedia}
        <div class="pzp-pc__bottom-buttons--left"><button type="button" class="pzp-pc__live-button" ${buttonAttrs}>실시간</button><span class="time">01:23:45</span></div></div></body>`,
        { url: `https://chzzk.naver.com/live/${"a".repeat(32)}`, runScripts: "outside-only", pretendToBeVisual: true }
    );
    const { window } = dom;
    const { document } = window;
    const chrome = createFakeChrome();
    window.chrome = chrome;

    const rects = new Map([
        [".main", [0, 0, 1280, 720]],
        [".ad", [0, 0, 1600, 900]],
        [".pzp-pc__bottom-buttons--left", [0, 676, 400, 44]],
        [".pzp-pc__live-button", [16, 686, 60, 24]],
        [".time", [84, 686, 80, 24]],
    ]);
    window.HTMLElement.prototype.getBoundingClientRect = function () {
        const match = [...rects].find(([selector]) => this.matches(selector));
        const [left, top, width, height] = match ? match[1] : [0, 0, 0, 0];
        return { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
    };
    const setPlayback = (video, currentTime) => {
        Object.defineProperty(video, "seekable", {
            configurable: true,
            value: { length: 1, start: () => 0, end: () => 100 },
        });
        Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: currentTime });
    };
    const main = document.querySelector(".main");
    setPlayback(main, 80);
    if (ad) setPlayback(document.querySelector(".ad"), 40);

    for (const file of ["shared/settings.js", ...dataScripts, "content.js", "features/timeMachineLagLabel.js"]) {
        window.eval(readRepoFile(file));
    }
    const setEnabled = (enabled) => {
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ timeMachineLagLabelEnabled: { newValue: enabled } }, "sync");
        }
    };
    t.after(() => {
        setEnabled(false);
        window.close();
    });
    document.dispatchEvent(new window.Event("DOMContentLoaded"));
    return { window, document, main, button: document.querySelector("button"), setEnabled };
}

test("live lag replaces the live button text behind the edge and restores it at the live edge", async (t) => {
    const h = fixture(t);
    await waitForCondition(() => h.button.textContent === "-0:20");
    assert.equal(h.button.getAttribute(PATCHED_ATTR), "1");
    assert.equal(h.document.getElementById(LABEL_ID), null);

    h.main.currentTime = 100;
    h.main.dispatchEvent(new h.window.Event("timeupdate"));
    await waitForCondition(() => h.button.textContent === "실시간");
    assert.equal(h.button.hasAttribute(PATCHED_ATTR), false);
});

test("hidden lag labels release rendering, then measure the new video once on return", async (t) => {
    const h = fixture(t);
    await waitForCondition(() => h.button.textContent === "-0:20");
    const remove = t.mock.method(h.main, "removeEventListener");
    const hidden = (value) => {
        Object.defineProperty(h.document, "hidden", { value, configurable: true });
        h.document.dispatchEvent(new h.window.Event("visibilitychange"));
    };
    hidden(true);
    assert.equal(h.button.textContent, "실시간");
    assert.deepEqual(
        remove.mock.calls.map((call) => call.arguments[0]),
        ["timeupdate", "progress"]
    );
    const next = h.main.cloneNode();
    Object.defineProperty(next, "seekable", { value: h.main.seekable });
    Object.defineProperty(next, "currentTime", { value: 60 });
    h.main.replaceWith(next);
    const added = t.mock.method(next, "addEventListener");
    const frames = t.mock.method(h.window, "requestAnimationFrame");
    h.main.dispatchEvent(new h.window.Event("progress"));
    h.window.dispatchEvent(new h.window.Event("resize"));
    await Promise.resolve();
    assert.equal(frames.mock.callCount(), 0);
    assert.equal(added.mock.callCount(), 0);
    hidden(false);
    assert.equal(h.button.textContent, "-0:40");
    assert.deepEqual(
        added.mock.calls.map((call) => call.arguments[0]),
        ["timeupdate", "progress"]
    );
    hidden(true);
    h.setEnabled(false);
    hidden(false);
    assert.equal(h.button.textContent, "실시간");
});

test("old lag labels never restart when their extension context goes away", async (t) => {
    const h = fixture(t);
    await waitForCondition(() => h.button.textContent === "-0:20");
    delete h.window.chrome.runtime.id;
    h.document.body.append(h.document.createElement("div"));
    await Promise.resolve();
    assert.equal(h.button.textContent, "실시간");
    h.setEnabled(true);
    h.document.dispatchEvent(new h.window.Event("visibilitychange"));
    assert.equal(h.button.hasAttribute(PATCHED_ATTR), false);
});

test("live lag follows the main player video instead of larger native ad media", async (t) => {
    const h = fixture(t, { ad: true });
    await waitForCondition(() => h.button.hasAttribute(PATCHED_ATTR));
    assert.equal(h.button.textContent, "-0:20");
});

test("disabled live controls keep their text and show a separate label until the option is turned off", async (t) => {
    const h = fixture(t, { buttonAttrs: 'aria-disabled=" TRUE "' });
    await waitForCondition(() => h.document.getElementById(LABEL_ID)?.textContent === "-0:20");
    assert.equal(h.button.textContent, "실시간");
    assert.equal(h.button.hasAttribute(PATCHED_ATTR), false);
    assert.equal(h.document.getElementById(LABEL_ID).parentElement, h.button.parentElement);

    h.setEnabled(false);
    assert.equal(h.document.getElementById(LABEL_ID), null);
    assert.equal(h.button.textContent, "실시간");
});

test("a shown fallback label does not wake its own observer into a continuous resync loop", async (t) => {
    const h = fixture(t, { buttonAttrs: 'aria-disabled="true"' });
    await waitForCondition(() => h.document.getElementById(LABEL_ID)?.textContent === "-0:20");
    const label = h.document.getElementById(LABEL_ID);
    const records = [];
    const watcher = new h.window.MutationObserver((rows) => records.push(...rows));
    watcher.observe(label, { attributes: true });
    t.after(() => watcher.disconnect());
    // Each sync rescans the live controls; count those scans through the button lookup.
    let scans = 0;
    const query = h.document.querySelectorAll;
    h.document.querySelectorAll = function (...args) {
        scans++;
        return query.apply(this, args);
    };
    t.after(() => {
        h.document.querySelectorAll = query;
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(records.length, 0, "an unchanged label is not rewritten");
    // Without the loop only the 1s fallback interval may sync once in this window (about 20 syncs with it).
    assert.ok(scans <= 12, `document scans in 600ms: ${scans}`);
    assert.equal(label.textContent, "-0:20");
    assert.equal(h.button.textContent, "실시간");
});

test("a fallback lag tick updates the displayed time without triggering skip control discovery", async (t) => {
    const h = fixture(t, { buttonAttrs: 'aria-disabled="true"' });
    const { window, document, main } = h;
    // Only count video lookups by skipControl. The lag label already holds its own getter.
    const utils = window.CheeseSpanner.utils;
    const getVideo = utils.getMainVideoElement;
    let scans = 0;
    utils.getMainVideoElement = () => {
        scans++;
        return getVideo();
    };
    window.eval(readRepoFile("features/skipControl.js"));
    utils.getMainVideoElement = getVideo;
    try {
        const pill = () => document.getElementById("cheese-spanner-skip-pill");
        await waitForCondition(() => pill() && document.getElementById(LABEL_ID));
        await new Promise((resolve) => setTimeout(resolve, 1200)); // Both delayed startup checks have run.
        const label = document.getElementById(LABEL_ID);
        const previous = label.textContent;
        scans = 0;
        main.currentTime = 40;
        main.dispatchEvent(new window.Event("timeupdate"));
        await waitForCondition(() => label.textContent !== previous);
        await new Promise((resolve) => setTimeout(resolve, 240));
        assert.match(label.textContent, /^-1:0\d$/);
        assert.equal(scans, 0);
        pill().remove();
        await waitForCondition(() => pill());
        assert.ok(scans > 0, "a real control removal must still trigger repair");
    } finally {
        for (const listener of window.chrome.testState.storageChangeListeners) {
            listener({ skipControlEnabled: { newValue: false } }, "sync");
        }
    }
});

test("chat nickname buttons do not invalidate the live lag label's native candidate", async (t) => {
    const h = fixture(t, { buttonAttrs: 'aria-disabled="true"' });
    const chat = h.document.createElement("aside");
    chat.id = "aside-chatting";
    chat.innerHTML = '<div role="log"></div>';
    h.document.body.append(chat);
    await waitForCondition(() => h.document.getElementById(LABEL_ID));
    await new Promise((resolve) => setTimeout(resolve, 180));
    const query = h.document.querySelectorAll.bind(h.document);
    let scans = 0;
    h.document.querySelectorAll = (selector) => {
        if (selector.includes("LiveButton")) scans++;
        return query(selector);
    };
    for (let i = 0; i < 14; i++) {
        const button = h.document.createElement("button");
        chat.firstChild.append(button);
        button.setAttribute("aria-label", "프로필");
        button.textContent = "닉네임";
        await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(scans, 0);
    h.button.removeAttribute("aria-disabled");
    await waitForCondition(() => h.button.hasAttribute(PATCHED_ATTR));
    assert.ok(scans > 0);
});

test("when no live button exists media events stay scoped to the player and a late button is discovered", async (t) => {
    const h = fixture(t);
    const controls = h.button.parentElement;
    h.button.remove();
    const other = h.document.createElement("button");
    other.textContent = "관련 없는 버튼";
    h.document.body.append(other);
    await waitForCondition(() => h.document.getElementById(LABEL_ID));
    const attr = other.getAttribute.bind(other);
    let reads = 0;
    other.getAttribute = (key) => {
        if (key === "aria-label") reads++;
        return attr(key);
    };
    h.main.currentTime = 40;
    h.main.dispatchEvent(new h.window.Event("timeupdate"));
    await waitForCondition(() => h.document.getElementById(LABEL_ID)?.textContent.startsWith("-1:"));
    assert.equal(reads, 0);
    controls.prepend(h.button);
    await waitForCondition(() => h.button.hasAttribute(PATCHED_ATTR));
    assert.equal(h.document.getElementById(LABEL_ID), null);
});

test("a live edge control outside the video wrapper can become visible without a DOM mutation", async (t) => {
    const h = fixture(t);
    const bar = h.document.createElement("div");
    h.document.body.append(bar);
    bar.append(h.button);
    const rect = h.button.getBoundingClientRect.bind(h.button);
    let shown = false;
    h.button.getBoundingClientRect = () =>
        shown ? rect() : { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    await waitForCondition(() => h.document.getElementById(LABEL_ID));
    const other = h.document.createElement("button");
    other.textContent = "채널 정보";
    h.document.body.append(other);
    const scans = t.mock.method(h.document, "querySelectorAll");
    const fullSearch = () => scans.mock.calls.filter((call) => String(call.arguments[0]).includes("LiveButton")).length;
    await waitForCondition(() => fullSearch() > 0);
    const before = fullSearch();
    shown = true;
    h.main.dispatchEvent(new h.window.Event("timeupdate"));
    await waitForCondition(() => h.button.hasAttribute(PATCHED_ATTR), { timeoutMs: 900 });
    assert.equal(h.document.getElementById(LABEL_ID), null);
    assert.equal(fullSearch(), before, "a visibility-only change should not scan all other page controls");
    shown = false;
    h.main.dispatchEvent(new h.window.Event("timeupdate"));
    await waitForCondition(() => h.document.getElementById(LABEL_ID));
    assert.equal(h.button.textContent, "실시간");
});

test("fallback lag reuses its button candidate while checking style changes, resize and enabled controls", async (t) => {
    const h = fixture(t, { buttonAttrs: 'aria-disabled="true"' });
    await waitForCondition(() => h.document.getElementById(LABEL_ID));
    const extras = h.document.createElement("main");
    extras.innerHTML = Array.from({ length: 300 }, (_, index) => `<button>기타 ${index}</button>`).join("");
    h.document.body.append(extras);
    await new Promise((resolve) => setTimeout(resolve, 150));
    let buttonScans = 0;
    const query = h.document.querySelectorAll.bind(h.document);
    h.document.querySelectorAll = (selector) => {
        if (selector.includes("button") && selector.includes("LiveButton")) buttonScans++;
        return query(selector);
    };
    for (let index = 0; index < 5; index++) {
        h.main.dispatchEvent(new h.window.Event("timeupdate"));
        await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.equal(buttonScans, 0, "unchanged fallback must not scan hundreds of unrelated buttons");
    h.document.querySelector(".time").style.fontSize = "22px";
    h.main.dispatchEvent(new h.window.Event("timeupdate"));
    await waitForCondition(() => h.document.getElementById(LABEL_ID).style.fontSize === "22px");
    h.window.dispatchEvent(new h.window.Event("resize"));
    await waitForCondition(() => buttonScans > 0);
    h.button.removeAttribute("aria-disabled");
    await waitForCondition(() => h.button.hasAttribute(PATCHED_ATTR));
    assert.equal(h.document.getElementById(LABEL_ID), null);
    const replacement = h.button.cloneNode(false);
    replacement.removeAttribute(PATCHED_ATTR);
    replacement.textContent = "실시간";
    h.button.replaceWith(replacement);
    await waitForCondition(() => replacement.hasAttribute(PATCHED_ATTR));
    assert.match(replacement.textContent, /^-0:\d{2}$/);
    const nextVideo = h.main.cloneNode(false);
    Object.defineProperty(nextVideo, "seekable", { value: h.main.seekable });
    Object.defineProperty(nextVideo, "currentTime", { value: 70, writable: true });
    h.main.replaceWith(nextVideo);
    await waitForCondition(() => replacement.textContent === "-0:30");
    h.setEnabled(false);
    assert.equal(replacement.textContent, "실시간");
});
