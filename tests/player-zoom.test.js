const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const {
    readRepoFile,
    createFakeChrome,
    createDom,
    evalRepoScript,
    dispatch,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const ID = "cheese-spanner-player-zoom";
const markup = `<div class="pzp-pc pzp-pc--controls" tabindex="0">
<div class="pzp-pc__video"><video style="object-fit:contain"></video></div>
<div class="pzp-pc__bottom"><div class="pzp-pc__bottom-buttons-right"><button id="native">설정</button></div>
<div class="pzp-pc__volume"><button>볼륨</button><input type="range"></div><div role="slider"></div></div>
<div role="menu"><button>메뉴</button></div><div id="cheese-spanner-stream-info">정보</div></div>`;

function transform(video) {
    const match = video.style.transform.match(/^translate\(([-\d.e+]+)px, ([-\d.e+]+)px\) scale\(([-\d.e+]+)\)$/);
    return match ? { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) } : { x: 0, y: 0, scale: 1 };
}

function closeTo(actual, expected) {
    assert.ok(Math.abs(actual - expected) < 0.00001, `${actual} should equal ${expected}`);
}

function assertWheelDelivery(f, deltaY, consumed, init = {}, target = f.video()) {
    const reached = [];
    // Register after zoom, including on the same window capture phase, to detect immediate stops.
    const listeners = [
        [f.w, true, () => reached.push("window capture")],
        [target, false, () => reached.push("target")],
        [target.parentNode, false, () => reached.push("parent bubble")],
    ];
    for (const [node, capture, listener] of listeners) node.addEventListener("wheel", listener, capture);
    try {
        const event = f.wheel(deltaY, init, target);
        assert.equal(event.defaultPrevented, consumed);
        assert.deepEqual(reached, consumed ? [] : ["window capture", "target", "parent bubble"]);
    } finally {
        for (const [node, capture, listener] of listeners) node.removeEventListener("wheel", listener, capture);
    }
}

function fixture(t, options = { playerZoomEnabled: true, playerZoomMode: "always" }) {
    const dom = new JSDOM(`<!doctype html>${markup}<aside><video data-bcmv-video></video><input></aside>`, {
        url: "https://chzzk.naver.com/live/test",
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    const w = dom.window;
    const doc = w.document;
    let now = 1000;
    w.performance.now = () => now;
    let apply;
    let mainLookups = 0;
    const resizers = new Set();
    const activeWheel = new Set();
    const activePointerUp = new Set();
    const nativeAdd = w.addEventListener.bind(w);
    const nativeRemove = w.removeEventListener.bind(w);
    w.addEventListener = (type, listener, extra) => {
        if (type === "wheel") activeWheel.add(listener);
        if (type === "pointerup") activePointerUp.add(listener);
        nativeAdd(type, listener, extra);
    };
    w.removeEventListener = (type, listener, extra) => {
        if (type === "wheel") activeWheel.delete(listener);
        if (type === "pointerup") activePointerUp.delete(listener);
        nativeRemove(type, listener, extra);
    };
    w.ResizeObserver = class {
        constructor(fn) {
            this.fn = fn;
        }
        observe() {
            resizers.add(this);
        }
        disconnect() {
            resizers.delete(this);
        }
    };
    w.CheeseSpannerSettings = {
        getOptions(fn) {
            fn(options);
        },
        addOptionsChangeListener(fn) {
            apply = fn;
            return () => {};
        },
    };
    let base = { left: 100, top: 60, width: 800, height: 450 };
    function setVideoBox(video, box = null) {
        Object.defineProperties(video, {
            videoWidth: { configurable: true, value: 1920 },
            videoHeight: { configurable: true, value: 1080 },
        });
        video.getBoundingClientRect = () => {
            const rect = box || base;
            const { x, y, scale } = transform(video);
            const left = rect.left + x,
                top = rect.top + y;
            const width = rect.width * scale,
                height = rect.height * scale;
            return { left, top, width, height, right: left + width, bottom: top + height };
        };
    }
    setVideoBox(doc.querySelector(".pzp-pc video"));
    doc.querySelector("aside video").getBoundingClientRect = () => ({ width: 1600, height: 900 });
    w.eval(readRepoFile("content.js"));
    w.eval(readRepoFile("shared/uiTheme.js"));
    const main = w.CheeseSpanner.utils.getMainVideoElement;
    w.CheeseSpanner.utils.getMainVideoElement = () => {
        mainLookups++;
        return main();
    };
    w.eval(readRepoFile("features/playerZoom.js"));
    const video = () => doc.querySelector(".pzp-pc video");
    const player = () => doc.querySelector(".pzp-pc");
    const wheel = (deltaY = -100, init = {}, target = video()) => {
        const event = new w.WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX: 300,
            clientY: 160,
            deltaY,
            ...init,
        });
        target.dispatchEvent(event);
        return event;
    };
    const pointer = (type, init = {}, target = video()) => {
        const event = new w.MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: 300,
            clientY: 160,
            button: 0,
            buttons: 1,
            ...init,
        });
        Object.defineProperties(event, { pointerId: { value: 7 }, isPrimary: { value: true } });
        target.dispatchEvent(event);
        return event;
    };
    const route = (path) => {
        w.history.replaceState(null, "", path);
        w.dispatchEvent(new w.Event("cheese-spanner:routechange"));
    };
    t.after(() => {
        apply({ playerZoomEnabled: false });
        dom.window.close();
    });
    return {
        w,
        doc,
        apply: (value) => apply(value),
        video,
        player,
        wheel,
        pointer,
        route,
        setVideoBox,
        advanceTime: (ms) => (now += ms),
        toggle: () => doc.getElementById(`${ID}-toggle`),
        reset: () => doc.getElementById(`${ID}-reset`),
        panel: () => doc.getElementById(`${ID}-panel`),
        range: () => doc.getElementById(`${ID}-range`),
        value: () => doc.getElementById(`${ID}-value`),
        setPercent(percent) {
            const range = doc.getElementById(`${ID}-range`);
            range.value = String(percent);
            range.dispatchEvent(new w.Event("input", { bubbles: true }));
        },
        counts: () => ({
            mainLookups,
            wheels: activeWheel.size,
            resizers: resizers.size,
            pointerUps: activePointerUp.size,
        }),
        resize: (next) => {
            base = { ...base, ...next };
            for (const resize of resizers) resize.fn();
        },
    };
}

test("zoom defaults off; manual mode only consumes wheels after its player button is enabled", (t) => {
    const f = fixture(t, {});
    assert.equal(f.toggle(), null);
    assert.equal(f.wheel().defaultPrevented, false);
    assertWheelDelivery(f, 100, false);
    assert.equal(f.counts().wheels, 0);
    f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
    assert.equal(f.toggle().getAttribute("aria-pressed"), "false");
    assert.equal(f.wheel().defaultPrevented, false);
    assertWheelDelivery(f, 100, false);
    f.toggle().click();
    assert.equal(f.toggle().getAttribute("aria-pressed"), "true");
    assertWheelDelivery(f, 100, true);
    assert.equal(transform(f.video()).scale, 1);
    assert.equal(f.wheel().defaultPrevented, true);
    closeTo(transform(f.video()).scale, 1.2);
    f.toggle().click();
    assert.equal(transform(f.video()).scale, 1);
    assert.equal(f.panel().hidden, true);
    assert.equal(f.reset().disabled, true);
    assert.equal(f.wheel().defaultPrevented, false);
    assertWheelDelivery(f, 100, false);
});

test("always mode anchors each zoom at the cursor, clamps scale, and restores the original video styles", (t) => {
    const f = fixture(t);
    const video = f.video(),
        parent = video.parentNode;
    video.style.setProperty("transform", "translateZ(0)", "important");
    video.style.setProperty("transform-origin", "center");
    video.style.setProperty("clip-path", "inset(0px)");
    video.style.setProperty("transition", "opacity 0.2s");
    const original = video.style.cssText;
    assert.equal(f.toggle().hidden, true);
    f.wheel();
    let next = transform(video);
    closeTo(next.x, -40);
    closeTo(next.y, -20);
    const oldPoint = (600 - 100 - next.x) / next.scale;
    f.wheel(-100, { clientX: 600, clientY: 300 });
    next = transform(video);
    closeTo((600 - 100 - next.x) / next.scale, oldPoint);
    assert.equal(video.parentNode, parent);
    assert.ok(video.style.clipPath.startsWith("inset("));
    assert.equal(f.value().textContent, "144%");
    assert.equal(f.reset().title, "되돌리기");
    assert.ok(f.reset().querySelector('svg[aria-hidden="true"]'));
    for (let i = 0; i < 30; i++) f.wheel();
    assert.equal(transform(video).scale, 5);
    assertWheelDelivery(f, -100, true);
    assert.equal(transform(video).scale, 5);
    f.reset().click();
    assert.equal(video.style.cssText, original);
    assert.equal(f.panel().hidden, true);
    assert.equal(f.wheel(100).defaultPrevented, false);
    assert.equal(transform(video).scale, 1);
    f.wheel(-100);
    f.wheel(100);
    assert.equal(transform(video).scale, 1);
});

test("always mode at minimum passes downward wheels through without changing styles, media or listeners", async (t) => {
    const f = fixture(t);
    const video = f.video();
    video.style.setProperty("transform", "translateZ(0)", "important");
    video.style.setProperty("transform-origin", "center");
    video.style.setProperty("clip-path", "inset(0px)");
    video.style.setProperty("transition", "opacity 0.2s");
    video.style.setProperty("will-change", "opacity");
    video.currentTime = 75;
    video.volume = 0.4;
    video.muted = true;
    video.playbackRate = 1.5;
    const original = video.style.cssText;
    const parent = video.parentNode;
    let mediaCalls = 0,
        scrollCalls = 0;
    video.play = video.pause = () => mediaCalls++;
    for (const node of [f.w, f.doc.documentElement, f.doc.body, f.player(), parent, video]) {
        node.scrollBy = node.scrollTo = () => scrollCalls++;
    }
    await new Promise((resolve) => f.w.queueMicrotask(resolve));
    const before = f.counts();
    for (const target of [video, parent, f.player()]) {
        for (const deltaMode of [0, 1, 2]) {
            for (const deltaY of [0.001, 1, 100, 100000]) {
                assertWheelDelivery(f, deltaY, false, { deltaMode }, target);
                assert.equal(video.style.cssText, original);
                assert.equal(transform(video).scale, 1);
            }
        }
    }
    await new Promise((resolve) => f.w.queueMicrotask(resolve));
    assert.deepEqual(f.counts(), before);
    assert.equal(video.parentNode, parent);
    assert.equal(video.hasAttribute("data-bcz-zoomed"), false);
    assert.equal(f.player().hasAttribute("data-bcz-pannable"), false);
    assert.equal(f.panel().hidden, true);
    assert.deepEqual([video.currentTime, video.volume, video.muted, video.playbackRate], [75, 0.4, true, 1.5]);
    assert.equal(mediaCalls, 0);
    assert.equal(scrollCalls, 0);
});

test("the wheel that reaches minimum and its trailing input stay consumed until a pause", (t) => {
    const f = fixture(t);
    for (const [deltaY, deltaMode] of [
        [0.001, 0],
        [100, 0],
        [100000, 0],
        [3, 1],
        [1, 2],
    ]) {
        f.setPercent(120);
        assertWheelDelivery(f, deltaY, true, { deltaMode });
        assert.ok(transform(f.video()).scale < 1.2);
        if (transform(f.video()).scale > 1) assertWheelDelivery(f, 100000, true, { deltaMode });
        assert.equal(transform(f.video()).scale, 1);
        const original = f.video().style.cssText;
        assertWheelDelivery(f, deltaY, true, { deltaMode });
        f.advanceTime(1000);
        assertWheelDelivery(f, deltaY, false, { deltaMode });
        assert.equal(f.video().style.cssText, original);
    }
    assertWheelDelivery(f, -1, true);
    assert.equal(f.value().textContent, "100%");
    const fineScale = transform(f.video()).scale;
    assert.ok(fineScale > 1);
    assertWheelDelivery(f, 0.5, true);
    assert.ok(transform(f.video()).scale > 1 && transform(f.video()).scale < fineScale);
    assertWheelDelivery(f, 1, true);
    assert.equal(transform(f.video()).scale, 1);
    assertWheelDelivery(f, 1, true);
    f.advanceTime(1000);
    assertWheelDelivery(f, 1, false);
    assertWheelDelivery(f, -0.0001, true);
    assert.equal(transform(f.video()).scale, 1, "existing near-minimum normalization remains in effect");
    assertWheelDelivery(f, 0.0001, false);
});

test("minimum scroll waits for 1000ms without downward input and still permits immediate zooming", (t) => {
    const f = fixture(t);
    assertWheelDelivery(f, 100, false);
    f.wheel(-100);
    assertWheelDelivery(f, 100, true);
    const original = f.video().style.cssText;
    const before = f.counts();
    for (let i = 0; i < 4; i++) {
        f.advanceTime(999);
        assertWheelDelivery(f, 1, true);
        assert.equal(f.video().style.cssText, original);
    }
    assert.deepEqual(f.counts(), before);
    f.advanceTime(1000);
    assertWheelDelivery(f, 1, false);
    assertWheelDelivery(f, 1, false, {}, f.player());

    assertWheelDelivery(f, -100, true);
    assertWheelDelivery(f, 100, true);
    f.advanceTime(100);
    assertWheelDelivery(f, -100, true);
    closeTo(transform(f.video()).scale, 1.2);
    assertWheelDelivery(f, 100, true);
    f.advanceTime(900);
    assertWheelDelivery(f, 100, true);
    f.advanceTime(1000);
    assertWheelDelivery(f, 100, false);
});

test("controls, modifiers and horizontal input neither use nor prolong the minimum scroll delay", (t) => {
    const f = fixture(t);
    f.wheel(-100);
    f.wheel(100);
    f.advanceTime(999);
    for (const selector of ["#native", ".pzp-pc__volume input", "aside video"]) {
        assertWheelDelivery(f, 100, false, {}, f.doc.querySelector(selector));
    }
    for (const extra of [{ ctrlKey: true }, { altKey: true }, { shiftKey: true }, { deltaX: 200 }]) {
        assertWheelDelivery(f, 100, false, extra);
    }
    f.advanceTime(1);
    assertWheelDelivery(f, 100, false);
});

test("always mode passes downward wheels after every existing reset path", (t) => {
    const f = fixture(t);
    const resets = [
        () => f.setPercent(100),
        () => f.reset().click(),
        () => {
            f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
            f.apply({ playerZoomEnabled: true, playerZoomMode: "always" });
        },
        () => {
            f.apply({ playerZoomEnabled: false });
            assertWheelDelivery(f, 100, false);
            f.apply({ playerZoomEnabled: true, playerZoomMode: "always" });
        },
        ...["emptied", "loadstart", "loadedmetadata"].map((name) => () => f.video().dispatchEvent(new f.w.Event(name))),
        () => f.route("/live/another"),
        () => f.route("/video/123"),
        () => {
            f.w.dispatchEvent(new f.w.Event("pagehide"));
            f.w.dispatchEvent(new f.w.Event("pageshow"));
        },
    ];
    for (const reset of resets) {
        assertWheelDelivery(f, -100, true);
        assert.ok(transform(f.video()).scale > 1);
        reset();
        assert.equal(transform(f.video()).scale, 1);
        assertWheelDelivery(f, 100, false);
    }
});

test("source, route, option and video changes clear a pending minimum scroll delay", async (t) => {
    const f = fixture(t);
    for (const reset of [
        () => f.video().dispatchEvent(new f.w.Event("emptied")),
        () => f.route("/video/123"),
        () => {
            f.apply({ playerZoomEnabled: false });
            f.apply({ playerZoomEnabled: true, playerZoomMode: "always" });
        },
        () => {
            f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
            f.toggle().click();
            assertWheelDelivery(f, 100, true);
            f.apply({ playerZoomEnabled: true, playerZoomMode: "always" });
        },
        () => {
            f.w.dispatchEvent(new f.w.Event("pagehide"));
            f.w.dispatchEvent(new f.w.Event("pageshow"));
        },
    ]) {
        f.wheel(-100);
        f.wheel(100);
        assertWheelDelivery(f, 100, true);
        reset();
        assertWheelDelivery(f, 100, false);
    }
    f.wheel(-100);
    f.wheel(100);
    assertWheelDelivery(f, 100, true);
    const oldRange = f.range();
    f.video().outerHTML = '<video style="object-fit:contain"></video>';
    f.setVideoBox(f.video());
    await waitForCondition(() => f.range() !== oldRange);
    assertWheelDelivery(f, 100, false);
});

test("zoom ignores player controls, overlays, previews, modifiers, and horizontal scrolling", (t) => {
    const f = fixture(t);
    for (const selector of [
        "#native",
        ".pzp-pc__bottom",
        ".pzp-pc__volume input",
        "[role=slider]",
        "[role=menu]",
        "#cheese-spanner-stream-info",
        "aside video",
        "aside input",
    ]) {
        assert.equal(f.wheel(-100, {}, f.doc.querySelector(selector)).defaultPrevented, false, selector);
        assertWheelDelivery(f, 100, false, {}, f.doc.querySelector(selector));
    }
    for (const extra of [
        { ctrlKey: true },
        { metaKey: true },
        { altKey: true },
        { shiftKey: true },
        { deltaX: 200 },
        { clientX: 99 },
        { clientY: 511 },
    ]) {
        assert.equal(f.wheel(-100, extra).defaultPrevented, false, JSON.stringify(extra));
        assertWheelDelivery(f, 100, false, extra);
    }
    assert.equal(f.wheel(0).defaultPrevented, false);
    assert.equal(f.wheel(-100, {}, f.doc.querySelector(".pzp-pc__video")).defaultPrevented, true);
    const wrapper = f.doc.createElement("div");
    f.video().before(wrapper);
    wrapper.append(f.video());
    assert.equal(f.wheel(-100, {}, wrapper).defaultPrevented, true);
    const overlay = f.doc.createElement("div");
    wrapper.append(overlay);
    assert.equal(f.wheel(-100, {}, overlay).defaultPrevented, false);
    assert.equal(f.doc.querySelector("aside video").style.transform, "");
});

test("shortcut mode zooms only with the chosen key held and needs no player button", (t) => {
    const f = fixture(t, { playerZoomEnabled: true, playerZoomMode: "shortcut" });
    assert.equal(f.toggle().hidden, true);
    assertWheelDelivery(f, -100, false);
    assertWheelDelivery(f, 100, false);
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true, shiftKey: true }])
        assertWheelDelivery(f, -100, false, extra);
    assert.equal(f.video().style.transform, "");
    // At 100% the held key still owns the wheel, so the browser never scrolls or zooms the page instead.
    assertWheelDelivery(f, 100, true, { altKey: true });
    assert.equal(f.video().style.transform, "");
    assert.equal(f.wheel(-100, { altKey: true }).defaultPrevented, true);
    closeTo(transform(f.video()).scale, 1.2);
    assert.equal(f.panel().hidden, false);
    assert.equal(f.value().textContent, "120%");
    // Releasing the key keeps the zoom; plain wheels go back to the page.
    assertWheelDelivery(f, -100, false);
    closeTo(transform(f.video()).scale, 1.2);
    for (const selector of ["#native", ".pzp-pc__volume input", "aside video"])
        assertWheelDelivery(f, -100, false, { altKey: true }, f.doc.querySelector(selector));
    // Panning a zoomed video still uses a plain drag.
    f.pointer("pointerdown");
    f.pointer("pointermove", { clientX: 330 });
    f.pointer("pointerup", { clientX: 330, buttons: 0 });
    closeTo(transform(f.video()).x, -40 + 30);
    assert.equal(f.wheel(100, { altKey: true }).defaultPrevented, true);
    assert.equal(f.video().style.transform, "");
    assert.equal(f.panel().hidden, true);

    f.apply({ playerZoomEnabled: true, playerZoomMode: "shortcut", playerZoomShortcutKey: "ctrl" });
    assertWheelDelivery(f, -100, false, { altKey: true });
    assert.equal(f.wheel(-100, { ctrlKey: true }).defaultPrevented, true);
    closeTo(transform(f.video()).scale, 1.2);
    f.reset().click();

    // Chromium reports Shift+wheel as horizontal movement.
    f.apply({ playerZoomEnabled: true, playerZoomMode: "shortcut", playerZoomShortcutKey: "shift" });
    assert.equal(f.wheel(0, { shiftKey: true, deltaX: -100 }).defaultPrevented, true);
    closeTo(transform(f.video()).scale, 1.2);
    f.apply({ playerZoomEnabled: true, playerZoomMode: "shortcut", playerZoomShortcutKey: "meta" });
    assert.equal(f.wheel(-100, { metaKey: true }).defaultPrevented, true);
    closeTo(transform(f.video()).scale, 1.44);
    f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
    assert.equal(f.video().style.transform, "");
    assert.equal(f.toggle().hidden, false);
    assertWheelDelivery(f, -100, false, { metaKey: true });
});

test("zoom leaves non-finite and already prevented wheels alone", (t) => {
    const f = fixture(t);
    f.wheel();
    const original = f.video().style.cssText;
    for (const deltaY of [NaN, Infinity, -Infinity, 100]) {
        const event = new f.w.WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX: 300,
            clientY: 160,
        });
        Object.defineProperty(event, "deltaY", { value: deltaY });
        if (Number.isFinite(deltaY)) event.preventDefault();
        let delivered = false;
        f.video().addEventListener("wheel", () => (delivered = true), { once: true });
        f.video().dispatchEvent(event);
        assert.equal(event.defaultPrevented, Number.isFinite(deltaY));
        assert.equal(delivered, true);
        assert.equal(f.video().style.cssText, original);
    }
});

test("pixel, line, page and fine trackpad wheels zoom without scanning all videos on every event", async (t) => {
    const f = fixture(t);
    // Flush the initial control insertions before measuring the gesture hot path.
    await new Promise((resolve) => f.w.queueMicrotask(resolve));
    const before = f.counts().mainLookups;
    for (const [deltaY, deltaMode] of [
        [-1, 0],
        [-3, 1],
        [-1, 2],
    ]) {
        const previous = transform(f.video()).scale;
        assert.equal(f.wheel(deltaY, { deltaMode }).defaultPrevented, true);
        assert.ok(transform(f.video()).scale > previous);
    }
    for (let i = 0; i < 50; i++) f.wheel(-1);
    await new Promise((resolve) => f.w.queueMicrotask(resolve));
    assert.equal(f.counts().mainLookups, before);
});

test("drag pans inside the video bounds and suppresses only its resulting playback click", (t) => {
    const f = fixture(t);
    let clicks = 0,
        multiviewStarts = 0;
    f.player().addEventListener("click", () => clicks++);
    f.player().addEventListener("pointerdown", () => multiviewStarts++, true);
    f.wheel();
    f.pointer("pointerdown");
    f.pointer("pointermove", { clientX: 325, clientY: 172 });
    closeTo(transform(f.video()).x, -15);
    closeTo(transform(f.video()).y, -8);
    f.pointer("pointerup", { clientX: 325, clientY: 172, buttons: 0 });
    f.video().dispatchEvent(new f.w.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    assert.equal(clicks, 0);
    assert.equal(multiviewStarts, 0);
    f.pointer("pointerdown");
    f.pointer("pointerup", { buttons: 0 });
    f.video().dispatchEvent(new f.w.MouseEvent("click", { bubbles: true, detail: 1 }));
    assert.equal(clicks, 1, "a regular click still reaches native playback");
    f.pointer("pointerdown");
    f.pointer("pointermove", { clientX: -5000, clientY: -5000 });
    closeTo(transform(f.video()).x, -160);
    closeTo(transform(f.video()).y, -90);
    f.pointer("pointermove", { clientX: 5000, clientY: 5000 });
    closeTo(transform(f.video()).x, 0);
    closeTo(transform(f.video()).y, 0);
    f.w.dispatchEvent(new f.w.Event("blur"));
    assert.equal(f.player().hasAttribute("data-bcz-dragging"), false);
    f.pointer("pointermove", { clientX: -5000 });
    closeTo(transform(f.video()).x, 0);
    f.pointer("pointerdown", { altKey: true });
    assert.equal(multiviewStarts, 1, "Alt drag remains available to multiview");
});

test("letterboxed portrait video stays centred on the short axis and scales across resize/fullscreen", (t) => {
    const f = fixture(t);
    Object.defineProperties(f.video(), { videoWidth: { value: 1080 }, videoHeight: { value: 1920 } });
    f.wheel();
    closeTo(transform(f.video()).x, -80);
    f.resize({ width: 1600, height: 900 });
    closeTo(transform(f.video()).scale, 1.2);
    closeTo(transform(f.video()).x, -160);
    closeTo(transform(f.video()).y, -40);
    f.doc.dispatchEvent(new f.w.Event("fullscreenchange"));
    closeTo(transform(f.video()).x, -160);
    f.reset().click();
    assert.equal(transform(f.video()).scale, 1);
});

test("mode changes, sources, SPA navigation, disable and page suspension clean up zoom", (t) => {
    const f = fixture(t);
    f.wheel();
    f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
    assert.equal(transform(f.video()).scale, 1);
    assert.equal(f.wheel().defaultPrevented, false);
    f.toggle().click();
    for (const name of ["emptied", "loadstart", "loadedmetadata"]) {
        f.wheel();
        f.video().dispatchEvent(new f.w.Event(name));
        assert.equal(transform(f.video()).scale, 1, name);
    }
    f.wheel();
    f.route("/video/123");
    assert.equal(transform(f.video()).scale, 1);
    assert.equal(f.toggle().getAttribute("aria-pressed"), "false");
    f.route("/lives");
    assert.equal(f.toggle(), null);
    assert.equal(f.counts().wheels, 0);
    assert.equal(f.counts().resizers, 0);
    f.route("/live/another");
    assert.equal(f.counts().wheels, 1);
    f.apply({ playerZoomEnabled: true, playerZoomMode: "always" });
    f.wheel();
    f.w.dispatchEvent(new f.w.Event("pagehide"));
    assert.equal(transform(f.video()).scale, 1);
    assert.equal(f.counts().wheels, 0);
    f.w.dispatchEvent(new f.w.Event("pageshow"));
    assert.equal(f.counts().wheels, 1);
    f.wheel();
    f.apply({ playerZoomEnabled: false });
    assert.equal(transform(f.video()).scale, 1);
    assert.equal(f.doc.getElementById(`${ID}-style`), null);
    assert.equal(f.toggle(), null);
    assert.equal(f.counts().wheels, 0);
    assert.equal(f.counts().resizers, 0);
});

test("an in-page PiP trip back to the same route keeps the zoom; other routes and sources clear it", (t) => {
    const f = fixture(t, {});
    // Chrome 155, 2026-11-05: leaving a live or VOD page for home keeps the same <video> playing in the in-page
    // PiP, and the PiP's back/expand returns to the same path, where the view used to restart at 100%.
    f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
    const zoomIn = () => {
        f.wheel();
        f.wheel();
        return transform(f.video());
    };
    f.toggle().click();
    const zoomed = zoomIn();
    closeTo(zoomed.scale, 1.44);
    f.route("/");
    assert.equal(transform(f.video()).scale, 1, "the PiP shows the native view");
    assert.equal(f.toggle(), null);
    f.route("/live/test");
    assert.deepEqual(transform(f.video()), zoomed, "the same video on the same route gets its view back");
    assert.equal(f.toggle().getAttribute("aria-pressed"), "true");
    assert.equal(f.value().textContent, "144%");
    assert.equal(f.panel().hidden, false);
    f.route("/");
    f.route("/live/another");
    assert.equal(transform(f.video()).scale, 1, "another broadcast starts fresh");
    f.route("/live/test");
    assert.equal(transform(f.video()).scale, 1, "a trip elsewhere forgets the earlier view");
    for (const name of ["emptied", "loadstart", "loadedmetadata"]) {
        f.toggle().click();
        if (f.toggle().getAttribute("aria-pressed") !== "true") f.toggle().click();
        zoomIn();
        f.route("/");
        f.video().dispatchEvent(new f.w.Event(name));
        f.route("/live/test");
        assert.equal(transform(f.video()).scale, 1, `${name} on the PiP video means a new source`);
    }
    if (f.toggle().getAttribute("aria-pressed") !== "true") f.toggle().click();
    zoomIn();
    f.route("/");
    f.apply({ playerZoomEnabled: false });
    f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
    f.route("/live/test");
    assert.equal(transform(f.video()).scale, 1, "turning the feature off forgets the view");
    f.toggle().click();
    const again = zoomIn();
    f.route("/");
    f.resize({ width: 400, height: 225 });
    f.route("/live/test");
    const resized = transform(f.video());
    closeTo(resized.scale, again.scale);
    closeTo(resized.x, again.x / 2);
    closeTo(resized.y, again.y / 2);
});

test("native control and video remounts keep one control set; detached controls become inert", async (t) => {
    const f = fixture(t);
    f.wheel();
    const oldToggle = f.toggle();
    f.doc.querySelector(".pzp-pc__bottom-buttons-right").outerHTML = '<div class="pzp-pc__bottom-buttons-right"></div>';
    await waitForCondition(() => f.toggle() !== oldToggle);
    assert.equal(transform(f.video()).scale > 1, true);
    const oldVideo = f.video();
    oldVideo.outerHTML = '<video style="object-fit:contain"></video>';
    f.setVideoBox(f.video());
    await waitForCondition(() => oldVideo.style.transform === "");
    assert.equal(transform(f.video()).scale, 1);
    assertWheelDelivery(f, 100, false);
    f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
    oldToggle.click();
    assert.equal(f.toggle().getAttribute("aria-pressed"), "false");
    f.w.eval(readRepoFile("features/playerZoom.js"));
    assert.equal(f.doc.querySelectorAll(`#${ID}-toggle`).length, 1);
    assert.equal(f.doc.querySelectorAll(`#${ID}-reset`).length, 1);
    assert.equal(f.counts().wheels, 1);
    assert.equal(f.counts().resizers, 1);
});

test("zoom panel and slider have accessible names and theme-specific slider tokens", (t) => {
    const f = fixture(t, { playerZoomEnabled: true, playerZoomMode: "manual" });
    assert.equal(f.toggle().type, "button");
    assert.equal(f.toggle().getAttribute("aria-label"), "확대 모드 켜기");
    assert.ok(f.toggle().querySelector('svg[aria-hidden="true"]'));
    f.toggle().click();
    f.wheel();
    assert.equal(f.panel().getAttribute("role"), "group");
    assert.equal(f.panel().getAttribute("aria-label"), "화면 확대");
    assert.equal(f.range().type, "range");
    assert.equal(f.range().getAttribute("aria-label"), "화면 확대 배율");
    assert.equal(f.range().getAttribute("aria-valuetext"), "120%");
    assert.ok(f.doc.getElementById("cheese-spanner-ui-theme"), "the panel requests the shared CHZZK theme");
    const fills = [];
    for (const [className, theme] of [
        ["light", "light"],
        ["theme_dark", "dark"],
    ]) {
        f.doc.documentElement.className = className;
        f.doc.documentElement.dataset.theme = theme;
        assert.equal(f.reset().type, "button");
        assert.ok(f.reset().getAttribute("aria-label"));
        const style = f.w.getComputedStyle(f.panel());
        assert.notEqual(style.color, style.backgroundColor);
        assert.notEqual(style.display, "none");
        // JSDOM does not substitute var(); follow the slider token into the shared theme value for this marker.
        const fill = style.getPropertyValue("--bcz-fill").trim();
        assert.match(fill, /^var\(--bct-[a-z-]+\)$/);
        fills.push(f.w.getComputedStyle(f.doc.documentElement).getPropertyValue(fill.slice(4, -1)).trim());
    }
    assert.ok(
        fills.every((fill) => fill.startsWith("var(--sem-")),
        "the slider follows CHZZK semantic tokens"
    );
    assert.notEqual(fills[0], fills[1]);
    const panelRules = Array.from(f.doc.getElementById(`${ID}-style`).sheet.cssRules).filter((rule) =>
        /-(?:panel|reset|range|value)\b/.test(rule.selectorText || "")
    );
    assert.ok(panelRules.length >= 4);
    for (const rule of panelRules) {
        assert.doesNotMatch(rule.selectorText, /theme_dark|theme_light/, "no own theme table");
        assert.doesNotMatch(
            rule.style.cssText,
            /#[0-9a-f]{3,8}\b|rgba?\(|--(?:Content|Border|Surface)-/i,
            `${rule.selectorText} uses the shared theme variables`
        );
    }
});

test("manual mode exposes the slider at 100% and adjusts by one percent around the visible centre", (t) => {
    const f = fixture(t, { playerZoomEnabled: true, playerZoomMode: "manual" });
    assert.equal(f.panel().hidden, true);
    f.toggle().click();
    assert.equal(f.panel().hidden, false);
    assert.equal(f.range().min, "100");
    assert.equal(f.range().max, "500");
    assert.equal(f.range().step, "1");
    assert.equal(f.range().value, "100");
    assert.equal(f.reset().disabled, true);
    f.wheel();
    const previous = transform(f.video());
    const centreX = (400 - previous.x) / previous.scale;
    const centreY = (225 - previous.y) / previous.scale;
    f.setPercent(137);
    const enlarged = transform(f.video());
    closeTo(enlarged.scale, 1.37);
    closeTo((400 - enlarged.x) / enlarged.scale, centreX);
    closeTo((225 - enlarged.y) / enlarged.scale, centreY);
    assert.equal(f.value().textContent, "137%");
    assert.equal(f.range().getAttribute("aria-valuetext"), "137%");
    assert.equal(f.reset().disabled, false);
    f.setPercent(300);
    assert.equal(f.range().style.getPropertyValue("--bcz-progress"), "50%");
    f.setPercent(500);
    closeTo(transform(f.video()).scale, 5);
    f.reset().click();
    assert.equal(f.range().value, "100");
    assert.equal(f.value().textContent, "100%");
    assert.equal(f.panel().hidden, false, "manual mode stays available for the next slider adjustment");
    f.toggle().click();
    assert.equal(f.panel().hidden, true);
});

test("the panel steps aside while the native player floats and keeps the zoom for its return", (t) => {
    const f = fixture(t, {});
    // Native live layout: #live_player_layout.chzzk_player wraps .pzp-pc and toggles the floating classes.
    const layout = f.doc.createElement("div");
    layout.id = "live_player_layout";
    layout.className = "chzzk_player type_live";
    f.player().before(layout);
    layout.append(f.player());
    f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
    f.toggle().click();
    f.wheel();
    const zoomed = transform(f.video());
    closeTo(zoomed.scale, 1.2);
    const display = () => f.w.getComputedStyle(f.panel()).display;
    assert.equal(f.panel().hidden, false);
    assert.equal(display(), "flex");
    layout.classList.add("is_large");
    assert.equal(display(), "flex", "a large docked player is not floating");
    layout.classList.remove("is_large");
    for (const floating of [["hidden_ui", "miniplayer", "scroll_pip"], ["miniplayer"], ["pip_mode"], ["hidden_ui"]]) {
        layout.classList.add(...floating);
        assert.equal(display(), "none", `${floating.join(".")} hides the panel over the floating video`);
        assert.equal(f.panel().parentElement, f.player(), "the panel stays mounted for the return");
        assert.deepEqual(transform(f.video()), zoomed, "the zoom itself survives the floating player");
        assert.equal(f.toggle().getAttribute("aria-pressed"), "true");
        layout.classList.remove(...floating);
        assert.equal(display(), "flex", `${floating.join(".")} ending brings the panel back`);
        assert.equal(f.value().textContent, "120%");
    }
});

test("the panel leaves with the native controls and the open gear menu and keeps the zoom", (t) => {
    const f = fixture(t, {});
    // Chrome 155, 2026-11-05: the controls leave by dropping .pzp-pc--controls from the player root, and the gear
    // menu (.pzp-pc__settings, z-index 2) opens with .pzp-pc--setting under the z-index 50 panel.
    f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" });
    f.toggle().click();
    f.wheel();
    const zoomed = transform(f.video());
    closeTo(zoomed.scale, 1.2);
    const display = () => {
        // jsdom keeps computed styles until a DOM mutation, and a focus change is not one.
        f.doc.body.toggleAttribute("data-restyle");
        return f.w.getComputedStyle(f.panel()).display;
    };
    assert.equal(display(), "flex");
    f.player().classList.remove("pzp-pc--controls");
    assert.equal(display(), "none", "the panel leaves with the native controls");
    assert.equal(f.panel().hidden, false, "only the presentation hides; the panel state stays");
    f.player().classList.add("pzp-pc--controls");
    // A mouse press focuses the range and reset button without :focus-visible (jsdom never reports it either).
    f.range().focus();
    f.player().classList.remove("pzp-pc--controls");
    assert.equal(display(), "none", "focus left by a mouse drag does not keep the panel over the video");
    const leave = [...f.doc.getElementById(`${ID}-style`).sheet.cssRules].find((rule) =>
        rule.selectorText?.includes(":not(.pzp-pc--controls) > #cheese-spanner-player-zoom-panel")
    );
    assert.match(leave.selectorText, /:has\(:focus-visible\)/, "keyboard focus keeps the slider reachable");
    assert.doesNotMatch(leave.selectorText, /:focus-within/);
    f.doc.querySelector("aside input").focus();
    assert.equal(display(), "none");
    f.player().classList.add("pzp-pc--controls");
    assert.equal(display(), "flex", "the panel returns with the controls");
    f.player().classList.add("pzp-pc--setting", "pzp-pc--setting-home");
    assert.equal(display(), "none", "the open gear menu is not covered");
    f.player().classList.remove("pzp-pc--setting", "pzp-pc--setting-home");
    assert.equal(display(), "flex");
    assert.deepEqual(transform(f.video()), zoomed, "the zoom itself stays through both");
    assert.equal(f.value().textContent, "120%");
});

test("slider interaction keeps the 100% panel usable and preserves native keyboard actions", async (t) => {
    const f = fixture(t);
    f.wheel();
    f.range().focus();
    let nativeKeys = 0,
        nativeClicks = 0;
    f.player().addEventListener("keydown", () => nativeKeys++);
    f.player().addEventListener("click", () => nativeClicks++);
    f.player().addEventListener("dblclick", () => nativeClicks++);
    for (const key of ["ArrowLeft", "ArrowRight", "Home", "End", "Tab"]) {
        const event = new f.w.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        f.range().dispatchEvent(event);
        assert.equal(event.defaultPrevented, false, "the range retains its native keyboard behaviour");
    }
    f.range().dispatchEvent(new f.w.MouseEvent("click", { bubbles: true }));
    f.panel().dispatchEvent(new f.w.MouseEvent("dblclick", { bubbles: true }));
    assert.equal(nativeKeys, 0);
    assert.equal(nativeClicks, 0);
    const volume = f.video().volume;
    const scale = transform(f.video()).scale;
    assert.equal(f.wheel(-100, {}, f.range()).defaultPrevented, false);
    closeTo(transform(f.video()).scale, scale);
    assert.equal(f.video().volume, volume);
    f.setPercent(100);
    assert.equal(f.doc.activeElement, f.range());
    assert.equal(f.panel().hidden, false);
    assert.equal(f.reset().disabled, true);
    f.setPercent(101);
    closeTo(transform(f.video()).scale, 1.01);
    f.setPercent(100);
    f.doc.querySelector("aside input").focus();
    await new Promise((resolve) => f.w.queueMicrotask(resolve));
    assert.equal(f.panel().hidden, true);
});

test("panel stays fixed when hovering reveals native controls and while adjusting", async (t) => {
    const f = fixture(t);
    f.wheel();
    const position = () => {
        const style = f.w.getComputedStyle(f.panel());
        return [style.right, style.bottom, style.transform];
    };
    f.player().classList.remove("pzp-pc--controls");
    const fixed = position();
    // The native player reveals its controls as the pointer approaches, before pointerdown.
    f.player().addEventListener("mouseover", () => f.player().classList.add("pzp-pc--controls"));
    f.reset().dispatchEvent(new f.w.MouseEvent("mouseover", { bubbles: true }));
    assert.deepEqual(position(), fixed, "the reset target must not move before the user can click it");
    assert.equal(f.w.getComputedStyle(f.panel()).transition, "none");
    f.pointer("pointerdown", {}, f.range());
    f.range().focus();
    f.player().classList.remove("pzp-pc--controls");
    assert.deepEqual(position(), fixed);
    f.setPercent(151);
    assert.deepEqual(position(), fixed);
    assert.equal(f.counts().pointerUps, 1);
    f.pointer("pointerup", { buttons: 0 }, f.doc.body);
    assert.equal(f.counts().pointerUps, 0);
    assert.deepEqual(position(), fixed);
    f.range().dispatchEvent(new f.w.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    f.player().classList.add("pzp-pc--controls");
    assert.deepEqual(position(), fixed);
    f.doc.querySelector("aside input").focus();
    await new Promise((resolve) => f.w.queueMicrotask(resolve));
    assert.deepEqual(position(), fixed);
    const media = Array.from(f.doc.getElementById(`${ID}-style`).sheet.cssRules).find((rule) =>
        rule.conditionText?.includes("prefers-reduced-motion")
    );
    assert.ok(media, "reduced motion has a dedicated override");
    assert.ok(
        Array.from(media.cssRules).some(
            (rule) => rule.selectorText.includes(`#${ID}-reset`) && rule.style.transition === "none"
        )
    );
});

function mockPanelBounds(player, panel, box = { left: 100, top: 60, width: 800, height: 450 }) {
    const rect = (left, top, width, height) => ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
    });
    player.getBoundingClientRect = () => rect(box.left, box.top, box.width, box.height);
    panel.getBoundingClientRect = () => {
        const width = Math.min(180, box.width - 32);
        const height = 34;
        const left = panel.style.left
            ? (parseFloat(panel.style.left) / 100) * (box.width - width)
            : box.width - width - 16;
        const top = panel.style.top
            ? (parseFloat(panel.style.top) / 100) * (box.height - height)
            : box.height - height - 64;
        return rect(box.left + left, box.top + top, width, height);
    };
    const captures = new Set();
    panel.setPointerCapture = (id) => captures.add(id);
    panel.hasPointerCapture = (id) => captures.has(id);
    panel.releasePointerCapture = (id) => captures.delete(id);
    return { box, captures };
}

test("dragging the percent or panel space moves only the panel, stays in bounds and leaves controls usable", (t) => {
    const f = fixture(t, { playerZoomEnabled: true, playerZoomMode: "manual" });
    f.toggle().click();
    f.setPercent(200);
    const panel = f.panel();
    const { captures } = mockPanelBounds(f.player(), panel);
    const before = panel.getBoundingClientRect();
    const videoBefore = transform(f.video());
    const start = { clientX: before.left + 20, clientY: before.top + 15 };
    let nativeClicks = 0;
    f.player().addEventListener("click", () => nativeClicks++);
    f.pointer("pointerdown", { ...start, button: 2 }, f.value());
    f.pointer("pointermove", { clientX: start.clientX - 100, clientY: start.clientY - 80 }, f.doc.body);
    assert.deepEqual(panel.getBoundingClientRect(), before, "right clicks never move the panel");
    assert.equal(f.pointer("pointerdown", start, f.value()).defaultPrevented, true);
    f.pointer("pointermove", { clientX: start.clientX + 1, clientY: start.clientY + 1 }, f.doc.body);
    assert.deepEqual(panel.getBoundingClientRect(), before, "a click does not shift the panel");
    const end = { clientX: start.clientX - 100, clientY: start.clientY - 80 };
    f.pointer("pointermove", end, f.doc.body);
    closeTo(panel.getBoundingClientRect().left, before.left - 100);
    closeTo(panel.getBoundingClientRect().top, before.top - 80);
    assert.deepEqual(transform(f.video()), videoBefore, "moving the popup must not pan or zoom the video");
    f.player().classList.remove("pzp-pc--controls");
    assert.equal(f.w.getComputedStyle(panel).display, "flex", "native auto-hide does not interrupt dragging");
    f.pointer("pointerup", { ...end, buttons: 0 }, f.doc.body);
    assert.equal(captures.size, 0);
    f.player().dispatchEvent(new f.w.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    assert.equal(nativeClicks, 0, "the release click must not toggle playback");
    f.player().classList.add("pzp-pc--controls");
    const moved = panel.getBoundingClientRect();
    for (const control of [f.range(), f.reset()]) {
        assert.equal(f.pointer("pointerdown", end, control).defaultPrevented, false);
        f.pointer("pointermove", { clientX: 5000, clientY: 5000 }, f.doc.body);
        f.pointer("pointerup", { buttons: 0 }, f.doc.body);
        assert.deepEqual(panel.getBoundingClientRect(), moved, "sliders and buttons do not start a panel drag");
    }
    f.setPercent(175);
    closeTo(transform(f.video()).scale, 1.75);
    f.reset().click();
    assert.equal(transform(f.video()).scale, 1);
    assert.deepEqual(panel.getBoundingClientRect(), moved, "zoom reset keeps the popup position");
    f.pointer("pointerdown", { clientX: moved.left + 4, clientY: moved.top + 4 }, panel);
    f.pointer("pointermove", { clientX: -5000, clientY: -5000 }, f.doc.body);
    closeTo(panel.getBoundingClientRect().left, 100);
    closeTo(panel.getBoundingClientRect().top, 60);
    f.pointer("pointermove", { clientX: 5000, clientY: 5000 }, f.doc.body);
    closeTo(panel.getBoundingClientRect().right, 900);
    closeTo(panel.getBoundingClientRect().bottom, 510);
    f.pointer("pointerup", { buttons: 0 }, f.doc.body);
    f.pointer("pointerdown");
    f.pointer("pointerup", { buttons: 0 });
    f.video().dispatchEvent(new f.w.MouseEvent("click", { bubbles: true, detail: 1 }));
    assert.equal(nativeClicks, 1, "the next ordinary video click still works");
});

test("panel dragging releases capture and listeners on cancellation, source changes and teardown", async (t) => {
    const endings = {
        cancel: (f) => f.pointer("pointercancel", {}, f.doc.body),
        capture: (f) => f.pointer("lostpointercapture", {}, f.panel()),
        blur: (f) => f.w.dispatchEvent(new f.w.Event("blur")),
        resize: (f) => f.w.dispatchEvent(new f.w.Event("resize")),
        source: (f) => f.video().dispatchEvent(new f.w.Event("loadstart")),
        mode: (f) => f.apply({ playerZoomEnabled: true, playerZoomMode: "manual" }),
        disable: (f) => f.apply({ playerZoomEnabled: false }),
        route: (f) => f.route("/lives"),
        remount: async (f) => {
            const oldPanel = f.panel();
            oldPanel.remove();
            await waitForCondition(() => f.panel() && f.panel() !== oldPanel);
        },
    };
    for (const [name, finish] of Object.entries(endings)) {
        await t.test(name, async (t) => {
            const f = fixture(t);
            f.wheel();
            const panel = f.panel();
            const { captures } = mockPanelBounds(f.player(), panel);
            const box = panel.getBoundingClientRect();
            f.pointer("pointerdown", { clientX: box.left + 20, clientY: box.top + 15 }, f.value());
            f.pointer("pointermove", { clientX: box.left - 80, clientY: box.top - 65 }, f.doc.body);
            assert.equal(captures.size, 1);
            assert.equal(f.counts().pointerUps, 1);
            await finish(f);
            const stopped = panel.style.cssText;
            assert.equal(captures.size, 0);
            assert.equal(f.counts().pointerUps, 0);
            assert.equal(panel.hasAttribute("data-bcz-panel-dragging"), false);
            f.pointer("pointermove", { clientX: 5000, clientY: 5000 }, f.doc.body);
            assert.equal(panel.style.cssText, stopped, "late pointer moves cannot restart a finished drag");
        });
    }
});

test("moved panel positions stay independent across multiviews and survive same-video remounts", async (t) => {
    const f = fixture(t);
    const aux = await addAuxiliary(f, "panel-channel");
    f.wheel();
    aux.wheel();
    mockPanelBounds(f.player(), f.panel());
    mockPanelBounds(aux.cell, aux.panel(), aux.box);
    const mainPosition = f.panel().style.cssText;
    const panel = aux.panel();
    const box = panel.getBoundingClientRect();
    aux.pointer("pointerdown", { clientX: box.left + 20, clientY: box.top + 15 }, panel);
    aux.pointer("pointermove", { clientX: box.left - 60, clientY: box.top - 40 }, f.doc.body);
    aux.pointer("pointerup", { buttons: 0 }, f.doc.body);
    const position = panel.style.cssText;
    assert.notEqual(position, "");
    assert.equal(f.panel().style.cssText, mainPosition);
    const zoom = transform(aux.video);
    const rebuilt = aux.cell.cloneNode(false);
    while (aux.cell.firstChild) rebuilt.append(aux.cell.firstChild);
    aux.cell.replaceWith(rebuilt);
    await waitForCondition(() => rebuilt.querySelector(`.${ID}-panel`) !== panel);
    assert.equal(rebuilt.querySelector(`.${ID}-panel`).style.cssText, position);
    assert.deepEqual(transform(aux.video), zoom);
    const mainBox = f.panel().getBoundingClientRect();
    f.pointer("pointerdown", { clientX: mainBox.left + 20, clientY: mainBox.top + 15 }, f.value());
    f.pointer("pointermove", { clientX: mainBox.left - 100, clientY: mainBox.top - 80 }, f.doc.body);
    f.pointer("pointerup", { buttons: 0 }, f.doc.body);
    const movedMain = f.panel().style.cssText;
    f.route("/");
    f.route("/live/test");
    assert.equal(f.panel().style.cssText, movedMain, "the same-video PiP round trip retains the popup position");
    f.route("/live/another");
    assert.equal(f.panel().style.cssText, "", "another broadcast starts at the default position");
});

test("range drags and detached panel events are cleaned up on disable and remount", async (t) => {
    const f = fixture(t);
    f.wheel();
    f.pointer("pointerdown", {}, f.range());
    assert.equal(f.counts().pointerUps, 1);
    const oldRange = f.range();
    f.panel().remove();
    await waitForCondition(() => f.range() && f.range() !== oldRange);
    assert.equal(f.counts().pointerUps, 0);
    assert.equal(f.doc.querySelectorAll(`#${ID}-panel`).length, 1);
    assert.equal(f.doc.querySelectorAll(`#${ID}-range`).length, 1);
    oldRange.value = "300";
    oldRange.dispatchEvent(new f.w.Event("input", { bubbles: true }));
    closeTo(transform(f.video()).scale, 1.2);
    f.setPercent(175);
    closeTo(transform(f.video()).scale, 1.75);
    f.pointer("pointerdown", {}, f.range());
    f.w.dispatchEvent(new f.w.Event("blur"));
    assert.equal(f.counts().pointerUps, 0);
    assert.equal(f.panel().style.transform, "");
    f.pointer("pointerdown", {}, f.range());
    const detached = f.range();
    f.apply({ playerZoomEnabled: false });
    assert.equal(f.panel(), null);
    assert.equal(f.range(), null);
    assert.equal(f.counts().pointerUps, 0);
    detached.value = "400";
    detached.dispatchEvent(new f.w.Event("input", { bubbles: true }));
    closeTo(transform(f.video()).scale, 1);
});

test("the real volume wheel handler and video zoom consume only their own surface", async (t) => {
    const f = fixture(t);
    const volume = f.doc.querySelector(".pzp-pc__volume");
    volume.getBoundingClientRect = () => ({ left: 150, top: 470, right: 220, bottom: 510, width: 70, height: 40 });
    f.video().volume = 0.5;
    f.doc.documentElement.setAttribute(
        "data-cheese-spanner-volume-wheel-options",
        JSON.stringify({ enabled: true, step: 5 })
    );
    f.w.eval(readRepoFile("shared/volumeControlsPage.js"));
    f.w.eval(readRepoFile("features/volumeWheelPage.js"));
    assert.equal(f.wheel(-100, {}, volume).defaultPrevented, true);
    closeTo(f.video().volume, 0.55);
    assert.equal(transform(f.video()).scale, 1);
    f.wheel();
    closeTo(transform(f.video()).scale, 1.2);
    closeTo(f.video().volume, 0.55);
    f.wheel(100, {}, volume);
    closeTo(f.video().volume, 0.5);
    closeTo(transform(f.video()).scale, 1.2);
    // Let the volume feature's existing commit callbacks finish before closing the fixture.
    await new Promise((resolve) => f.w.requestAnimationFrame(resolve));
});

test("late player mounting and control removal do not rescan for unrelated chat updates", async (t) => {
    const f = fixture(t);
    f.player().remove();
    await waitForCondition(() => f.counts().resizers === 0);
    const root = f.doc.createElement("section");
    root.innerHTML = markup;
    f.doc.body.append(root);
    f.setVideoBox(f.video());
    await waitForCondition(() => f.toggle());
    assert.equal(f.counts().wheels, 1);
    f.doc.querySelector(".pzp-pc__bottom-buttons-right").remove();
    await new Promise((resolve) => f.w.queueMicrotask(resolve));
    assert.equal(f.toggle(), null);
    const before = f.counts().mainLookups;
    for (let i = 0; i < 20; i++) f.doc.querySelector("aside").append(f.doc.createElement("p"));
    await new Promise((resolve) => f.w.queueMicrotask(resolve));
    assert.equal(f.counts().mainLookups, before);
    const controls = f.doc.createElement("div");
    controls.className = "pzp-pc__bottom-buttons-right";
    f.player().append(controls);
    await waitForCondition(() => f.toggle());
    f.wheel();
    assert.ok(transform(f.video()).scale > 1);
});

test("settings expose and persist the three activation modes and shortcut key with safe defaults", async (t) => {
    const chrome = createFakeChrome();
    const dom = createDom("options.html", "options.html", chrome);
    t.after(() => dom.window.close());
    evalRepoScript(dom, "shared/settings.js");
    evalRepoScript(dom, "options.js");
    const { document: doc, CheeseSpannerSettings: settings } = dom.window;
    const enabled = doc.querySelector('[data-option="playerZoomEnabled"]');
    const mode = doc.querySelector('[data-option="playerZoomMode"]');
    const key = doc.querySelector('[data-option="playerZoomShortcutKey"]');
    await waitForCondition(() => doc.getElementById("notice").dataset.state === "saved");
    assert.equal(enabled.checked, false);
    assert.equal(mode.value, "manual");
    assert.equal(mode.disabled, true);
    assert.deepEqual(
        Array.from(mode.options, (option) => option.value),
        ["manual", "always", "shortcut"]
    );
    assert.ok(mode.closest("label").textContent.includes("확대 적용 방식"));
    assert.equal(key.value, "alt");
    assert.equal(key.disabled, true);
    assert.deepEqual(
        Array.from(key.options, (option) => option.value),
        ["alt", "ctrl", "shift", "meta"]
    );
    assert.ok(key.closest("label").textContent.includes("확대 단축키"));
    for (const value of [undefined, null, "invalid", true, 1]) {
        assert.equal(settings.normalizeOptions({ playerZoomMode: value }).playerZoomMode, "manual");
        assert.equal(settings.normalizeOptions({ playerZoomShortcutKey: value }).playerZoomShortcutKey, "alt");
    }
    enabled.checked = true;
    dispatch(dom, enabled, "change");
    assert.equal(mode.disabled, false);
    assert.equal(key.disabled, false);
    mode.value = "shortcut";
    dispatch(dom, mode, "change");
    key.value = "ctrl";
    dispatch(dom, key, "change");
    doc.getElementById("save").click();
    await waitForCondition(
        () =>
            chrome.testState.sync.playerZoomMode === "shortcut" &&
            doc.getElementById("notice").dataset.state === "saved"
    );
    assert.equal(chrome.testState.sync.playerZoomEnabled, true);
    assert.equal(chrome.testState.sync.playerZoomShortcutKey, "ctrl");
    const manifest = JSON.parse(readRepoFile("manifest.json"));
    const entry = manifest.content_scripts.find((item) => item.js.includes("features/playerZoom.js"));
    assert.notEqual(entry.world, "MAIN");
    assert.ok(entry.js.indexOf("content.js") < entry.js.indexOf("features/playerZoom.js"));
});

// Owned auxiliary DOM follows liveMultiview/runtime.js; a marker on a preview alone never qualifies.
async function addAuxiliary(f, channel, box = { left: 950, top: 60, width: 400, height: 225 }) {
    let overlay = f.doc.getElementById("cheese-spanner-multiview");
    if (!overlay) {
        overlay = f.doc.createElement("div");
        overlay.id = "cheese-spanner-multiview";
        f.doc.body.append(overlay);
    }
    const cell = f.doc.createElement("section");
    cell.className = "bcmv-cell";
    cell.dataset.bcmvChannel = channel;
    cell.innerHTML = `<div class="bcmv-head"><span class="bcmv-name">방송</span><button>제거</button></div>
        <div class="bcmv-controls" role="group"><button data-action="toggle-play">재생</button><input type="range" aria-label="볼륨"></div>
        <video data-bcmv-video="1" style="object-fit:contain"></video>
        <button class="bcmv-corner" aria-label="크기 조절"></button><div class="bcmv-error" hidden>재시도</div>`;
    const video = cell.querySelector("video");
    video.dataset.channel = channel;
    f.setVideoBox(video, box);
    overlay.append(cell);
    await waitForCondition(() => cell.querySelector(`.${ID}-toggle`));
    const center = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
    return {
        cell,
        video,
        box,
        toggle: () => cell.querySelector(`.${ID}-toggle`),
        panel: () => cell.querySelector(`.${ID}-panel`),
        range: () => cell.querySelector(`.${ID}-range`),
        reset: () => cell.querySelector(`.${ID}-reset`),
        wheel: (delta = -100, init = {}, target = video) => f.wheel(delta, { ...center, ...init }, target),
        pointer: (type, init = {}, target = video) => f.pointer(type, { ...center, ...init }, target),
        setPercent(percent) {
            const range = cell.querySelector(`.${ID}-range`);
            range.value = String(percent);
            range.dispatchEvent(new f.w.Event("input", { bubbles: true }));
        },
    };
}

test("zoom keeps a narrow split video aligned inside the cell when its Alt-drag position changes", async (t) => {
    const f = fixture(t);
    const a = await addAuxiliary(f, "channel-a", { left: 720, top: 0, width: 240, height: 540 });
    a.video.style.objectPosition = "50% 0%";
    a.wheel();
    closeTo(transform(a.video).y, 0);
    a.video.style.objectPosition = "50% 100%";
    f.w.CheeseSpanner.playerZoom.refreshAlignment(a.video);
    closeTo(transform(a.video).scale, 1.2);
    closeTo(transform(a.video).y, -108);
    a.setPercent(500);
    const bottom = (540 - 135) * 5;
    const offset = transform(a.video).y;
    assert.ok(offset + bottom <= 0 && offset + bottom + 135 * 5 >= 540);
    a.reset().click();
    assert.equal(a.video.style.objectPosition, "50% 100%");
    assert.equal(transform(a.video).scale, 1);
});

test("multiview main and auxiliary videos zoom independently without becoming the shared main video", async (t) => {
    const f = fixture(t);
    const a = await addAuxiliary(f, "channel-a");
    const b = await addAuxiliary(f, "channel-b", { left: 950, top: 320, width: 400, height: 225 });
    assert.equal(a.toggle().hidden, true);
    assert.equal(b.toggle().hidden, true);
    assert.equal(
        new Set([...f.doc.querySelectorAll('[id*="player-zoom"]')].map((node) => node.id)).size,
        f.doc.querySelectorAll('[id*="player-zoom"]').length,
        "each control has a unique id"
    );
    assert.equal(a.wheel().defaultPrevented, true);
    closeTo(transform(a.video).scale, 1.2);
    closeTo(transform(b.video).scale, 1);
    closeTo(transform(f.video()).scale, 1);
    b.wheel(-200);
    f.wheel();
    closeTo(transform(b.video).scale, 1.44);
    closeTo(transform(f.video()).scale, 1.2);
    assert.equal(f.w.CheeseSpanner.utils.getMainVideoElement(), f.video());
    assert.equal(f.w.CheeseSpanner.utils.getVideoViewportRect(a.video).width, a.box.width);
    assert.equal(a.range().getAttribute("aria-valuetext"), "120%");
    const before = f.counts().mainLookups;
    a.wheel();
    b.wheel();
    assert.equal(f.counts().mainLookups, before, "wheel input never rescans the player list");
    a.reset().click();
    closeTo(transform(a.video).scale, 1);
    closeTo(transform(b.video).scale, 1.728);
    closeTo(transform(f.video()).scale, 1.2);
});

test("each auxiliary manual toggle and slider affects only its own view, including keyboard controls", async (t) => {
    const f = fixture(t, { playerZoomEnabled: true, playerZoomMode: "manual" });
    const a = await addAuxiliary(f, "channel-a");
    const b = await addAuxiliary(f, "channel-b");
    assert.equal(a.wheel().defaultPrevented, false);
    a.toggle().click();
    assert.equal(a.toggle().getAttribute("aria-pressed"), "true");
    assert.equal(a.panel().hidden, false);
    assert.equal(b.panel().hidden, true);
    assert.equal(f.panel().hidden, true);
    a.setPercent(250);
    closeTo(transform(a.video).scale, 2.5);
    closeTo(transform(b.video).scale, 1);
    const key = new f.w.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    a.range().dispatchEvent(key);
    assert.equal(key.defaultPrevented, false, "native range keyboard handling stays available");
    b.toggle().click();
    b.setPercent(150);
    a.toggle().click();
    assert.equal(a.panel().hidden, true);
    closeTo(transform(a.video).scale, 1);
    closeTo(transform(b.video).scale, 1.5);
    assert.equal(f.toggle().getAttribute("aria-pressed"), "false");
});

test("auxiliary panning takes the zoomed surface while Alt drag, controls and previews remain available", async (t) => {
    const f = fixture(t);
    const a = await addAuxiliary(f, "channel-a");
    a.setPercent(200);
    const before = transform(a.video);
    let layoutPresses = 0;
    a.cell.addEventListener("pointerdown", () => layoutPresses++, true);
    a.pointer("pointerdown");
    a.pointer("pointermove", { clientX: 1190, clientY: 190 });
    a.pointer("pointerup", { buttons: 0 });
    assert.equal(layoutPresses, 0, "zoom pan wins before the multiview ancestor drag handler");
    assert.notEqual(transform(a.video).x, before.x);
    closeTo(transform(f.video()).scale, 1);
    const click = new f.w.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    a.video.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, "a completed pan does not click the video");
    const zoomed = transform(a.video);
    a.pointer("pointerdown", { altKey: true });
    a.pointer("pointermove", { altKey: true, clientX: 1200 });
    a.pointer("pointerup", { altKey: true, buttons: 0 });
    assert.equal(layoutPresses, 1);
    assert.deepEqual(transform(a.video), zoomed);
    for (const selector of [".bcmv-head", ".bcmv-controls", "input", ".bcmv-corner", ".bcmv-error", `.${ID}-range`]) {
        assert.equal(a.wheel(-100, {}, a.cell.querySelector(selector)).defaultPrevented, false, selector);
    }
    assert.equal(f.wheel(-100, {}, f.doc.querySelector("aside video")).defaultPrevented, false);
    a.reset().click();
    a.pointer("pointerdown");
    assert.equal(layoutPresses, 2, "at 100% the ordinary layout drag still works");
});

test("same-channel cell rebuilding preserves auxiliary zoom, replacement and removal clear old controls and styles", async (t) => {
    const f = fixture(t);
    const a = await addAuxiliary(f, "channel-a");
    const b = await addAuxiliary(f, "channel-b");
    a.setPercent(220);
    b.setPercent(180);
    const before = transform(a.video);
    const oldToggle = a.toggle();
    const oldPanel = a.panel();
    const nextCell = a.cell.cloneNode(true);
    nextCell.querySelector("video").remove();
    nextCell.querySelector(`.${ID}-toggle`).remove();
    nextCell.querySelector(`.${ID}-panel`).remove();
    nextCell.append(a.video);
    a.cell.replaceWith(nextCell);
    await waitForCondition(() => nextCell.querySelector(`.${ID}-panel`));
    assert.deepEqual(transform(a.video), before);
    assert.equal(a.cell.hasAttribute("data-bcz-pannable"), false);
    assert.equal(oldPanel.isConnected, false);
    oldToggle.click();
    assert.deepEqual(transform(a.video), before);
    assert.equal(f.counts().wheels, 3);
    a.video.dispatchEvent(new f.w.Event("loadedmetadata"));
    closeTo(transform(a.video).scale, 1);
    closeTo(transform(b.video).scale, 1.8);
    const nextVideo = a.video.cloneNode();
    f.setVideoBox(nextVideo, a.box);
    a.video.replaceWith(nextVideo);
    await waitForCondition(() => nextCell.querySelector(`.${ID}-range`).value === "100" && f.counts().resizers === 3);
    assert.equal(a.video.style.transform, "");
    assert.equal(f.wheel(-100, { clientX: 1100, clientY: 150 }, nextVideo).defaultPrevented, true);
    closeTo(transform(nextVideo).scale, 1.2);
    nextCell.remove();
    await waitForCondition(() => f.counts().wheels === 2);
    assert.equal(nextVideo.style.transform, "");
    closeTo(transform(b.video).scale, 1.8);
    f.apply({ playerZoomEnabled: false });
    assert.equal(f.counts().wheels, 0);
    assert.equal(f.counts().resizers, 0);
    assert.equal(b.video.style.transform, "");
    assert.equal(b.toggle(), null);
});

test("auxiliary channel identity, activation mode and route changes discard stale zoom", async (t) => {
    const f = fixture(t);
    const a = await addAuxiliary(f, "channel-a");
    const b = await addAuxiliary(f, "channel-b");
    a.setPercent(200);
    b.setPercent(300);
    const oldPanel = a.panel();
    a.cell.dataset.bcmvChannel = "channel-c";
    assert.equal(a.wheel().defaultPrevented, false, "old identity is rejected even before the observer runs");
    await waitForCondition(() => a.panel() === null);
    assert.equal(a.video.style.transform, "");
    a.video.dataset.channel = "channel-c";
    await waitForCondition(() => a.panel() && a.panel() !== oldPanel);
    assert.equal(a.range().value, "100");
    closeTo(transform(b.video).scale, 3);
    f.apply({ playerZoomEnabled: true, playerZoomMode: "shortcut", playerZoomShortcutKey: "alt" });
    assert.equal(b.video.style.transform, "");
    assert.equal(a.wheel().defaultPrevented, false);
    assert.equal(a.wheel(-100, { altKey: true }).defaultPrevented, true);
    closeTo(transform(a.video).scale, 1.2);
    closeTo(transform(b.video).scale, 1);
    f.route("/live/another");
    assert.equal(a.video.style.transform, "");
    assert.equal(f.counts().wheels, 3);
    f.w.dispatchEvent(new f.w.Event("pagehide"));
    assert.equal(f.counts().wheels, 0);
    assert.equal(a.panel(), null);
    f.w.dispatchEvent(new f.w.Event("pageshow"));
    assert.equal(f.counts().wheels, 3);
    assert.equal(a.range().value, "100");
});

test("auxiliary resize keeps its chosen view and minimum scroll delay belongs to that video only", async (t) => {
    const f = fixture(t);
    const a = await addAuxiliary(f, "channel-a");
    const b = await addAuxiliary(f, "channel-b");
    a.setPercent(200);
    const before = transform(a.video);
    a.box.width /= 2;
    a.box.height /= 2;
    f.w.dispatchEvent(new f.w.Event("resize"));
    closeTo(transform(a.video).scale, 2);
    closeTo(transform(a.video).x, before.x / 2);
    closeTo(transform(a.video).y, before.y / 2);
    const center = { clientX: a.box.left + 50, clientY: a.box.top + 50 };
    for (let i = 0; i < 4; i++) a.wheel(240, center);
    closeTo(transform(a.video).scale, 1);
    assert.equal(a.wheel(100, center).defaultPrevented, true);
    assert.equal(b.wheel(100).defaultPrevented, false);
    assert.equal(f.wheel(100).defaultPrevented, false);
    f.advanceTime(1000);
    assert.equal(a.wheel(100, center).defaultPrevented, false);
});
