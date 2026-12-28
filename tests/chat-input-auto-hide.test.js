const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const {
    readRepoFile,
    createFakeChrome,
    waitForAsyncCallbacks,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const STYLE_ID = "cheese-spanner-chat-input-auto-hide-style";
const SENSOR_ID = "cheese-spanner-chat-input-sensor";
const ACTIVE_ATTR = "data-bcia-active";
const OPEN_ATTR = "data-bcia-open";
const INPUT_ATTR = "data-bcia-input";

const LIVE_HTML = `<div id="layout-body">
  <aside id="aside-chatting">
    <div class="live_chatting_header"><h2>채팅</h2></div>
    <div role="log" class="live_chatting_list"><div>채팅 1</div></div>
    <div class="_area_abc12_1">
      <textarea class="chat_input"></textarea>
      <div class="_tools_abc12_2">
        <button type="button" id="emote-btn" aria-expanded="false">이모티콘</button>
      </div>
    </div>
  </aside>
</div>`;

const VOD_HTML = `<div id="layout-body">
  <aside id="vod-aside">
    <div role="log" class="vod_chatting_list"><div>다시보기 채팅</div></div>
    <div class="_area_abc12_1"><textarea></textarea></div>
  </aside>
</div>`;

// 2026-12-25, /live/{channelId} and /live/{channelId}/chat. Both siblings use the _area_ prefix.
const FEVER_HTML = `<div class="_area_1sxa8_1 _is_open_1sxa8_7">
  <div class="_container_1sxa8_12"><div class="flicking-viewport">
    <div class="flicking-camera"><div class="_item_1sxa8_23">
      <div data-fever-card><button type="button">피버타임</button></div>
    </div></div>
  </div></div>
</div>`;

function fixture(
    t,
    { sync = { chatInputAutoHideEnabled: true }, html = LIVE_HTML, path = "/live/test-channel", topFrame = true } = {}
) {
    const chrome = createFakeChrome({ sync });
    const outer = topFrame
        ? null
        : new JSDOM(`<!doctype html><html><body><iframe id="sub"></iframe></body></html>`, {
              url: "https://chzzk.naver.com/live/other",
              runScripts: "outside-only",
          });
    const dom = topFrame
        ? new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
              url: `https://chzzk.naver.com${path}`,
              runScripts: "outside-only",
              pretendToBeVisual: true,
          })
        : null;
    const w = topFrame ? dom.window : outer.window.document.getElementById("sub").contentWindow;
    if (!topFrame) {
        w.document.open();
        w.document.write(`<!doctype html><html><body>${html}</body></html>`);
        w.document.close();
    }
    const doc = w.document;
    const errors = [];
    (dom || outer).virtualConsole.on("jsdomError", (error) => errors.push(error));
    w.chrome = chrome;
    for (const file of ["shared/settings.js", ...dataScripts, "content.js", "shared/uiTheme.js"]) {
        w.eval(readRepoFile(file));
    }
    w.eval(readRepoFile("features/chatInputAutoHide.js"));
    t.after(async () => {
        // The combined reward fixture owns an additional observer on the same aside.
        w.dispatchEvent(new w.Event("pagehide"));
        w.CheeseSpanner?.chatInputAutoHide?.stop?.();
        (dom || outer).window.close();
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(errors, []);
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
        aside: () => doc.getElementById("aside-chatting"),
        sensor: () => doc.getElementById(SENSOR_ID),
        inputArea: () => doc.querySelector("#aside-chatting > ._area_abc12_1"),
        textarea: () => doc.querySelector("#aside-chatting textarea"),
        emoteBtn: () => doc.getElementById("emote-btn"),
        change,
    };
}

for (const trigger of ["chat", "draft"]) {
    test(`chat input restores the native field on context loss during ${trigger} changes and cannot restart`, async (t) => {
        const f = fixture(t);
        await waitForCondition(() => f.sensor());
        const field = f.textarea();
        const runtime = f.chrome.runtime;
        const id = runtime.id;
        assert.ok(id);
        const removed = t.mock.method(f.w, "removeEventListener");
        assert.equal(f.aside().getAttribute(ACTIVE_ATTR), "1");
        delete runtime.id;
        field.value = "작성 중";
        if (trigger === "chat") f.aside().querySelector('[role="log"]').append(f.doc.createElement("div"));
        else field.dispatchEvent(new f.w.Event("input", { bubbles: true }));
        await waitForAsyncCallbacks();
        assert.equal(f.sensor(), null);
        assert.equal(f.doc.getElementById(STYLE_ID), null);
        assert.equal(f.aside().hasAttribute(ACTIVE_ATTR), false);
        assert.equal(f.textarea(), field);
        assert.equal(field.value, "작성 중");
        for (const event of ["pagehide", "pageshow"]) {
            assert.ok(
                removed.mock.calls.some(({ arguments: [type, , capture] }) => type === event && !capture),
                event
            );
        }
        runtime.id = id;
        f.w.dispatchEvent(new f.w.Event("pageshow"));
        f.change({ chatInputAutoHideEnabled: false });
        f.change({ chatInputAutoHideEnabled: true });
        await waitForAsyncCallbacks();
        assert.equal(f.sensor(), null);
        assert.equal(f.doc.getElementById(STYLE_ID), null);
        assert.equal(field.value, "작성 중");
    });
}

test("chat input auto-hide stays off by default, skips VOD aside, and skips subframes", async (t) => {
    const off = fixture(t, { sync: {} });
    await waitForAsyncCallbacks();
    assert.equal(off.doc.getElementById(STYLE_ID), null);
    assert.equal(off.sensor(), null);
    assert.equal(off.aside().hasAttribute(ACTIVE_ATTR), false);

    const vod = fixture(t, { html: VOD_HTML, path: "/video/12345" });
    await waitForAsyncCallbacks();
    assert.equal(vod.sensor(), null);
    assert.equal(vod.doc.getElementById("vod-aside").hasAttribute(ACTIVE_ATTR), false);

    const subframe = fixture(t, { topFrame: false, path: "/live/test-channel/chat" });
    await waitForAsyncCallbacks();
    assert.equal(subframe.sensor(), null);
    assert.equal(subframe.doc.getElementById(STYLE_ID), null);
});

test("auto-hide leaves the fever card above the chat log visible and only toggles the input", async (t) => {
    const f = fixture(t, { html: LIVE_HTML.replace('<div role="log"', FEVER_HTML + '<div role="log"') });
    await waitForCondition(() => f.sensor());
    const banner = f.doc.querySelector("[data-fever-card]").closest('[class^="_area_"]');
    const input = f.inputArea();
    assert.equal(banner.hasAttribute(INPUT_ATTR), false);
    assert.equal(f.w.getComputedStyle(banner).opacity, "1");
    assert.equal(input.getAttribute(INPUT_ATTR), "1");
    assert.equal(f.w.getComputedStyle(input).opacity, "0");

    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(f.w.getComputedStyle(input).opacity, "1");
    assert.equal(banner.hasAttribute(INPUT_ATTR), false);
    f.change({ chatInputAutoHideEnabled: false });
    assert.equal(f.aside().querySelector(`[${INPUT_ATTR}]`), null);
    assert.equal(f.sensor(), null);
});

test("a popup keeps its input and composition as the fever banner mounts and unmounts", async (t) => {
    const f = fixture(t, { path: `/live/${"a".repeat(32)}/chat` });
    await waitForCondition(() => f.sensor());
    const input = f.inputArea();
    const sensor = f.sensor();
    f.textarea().dispatchEvent(new f.w.Event("compositionstart", { bubbles: true }));
    const log = f.aside().querySelector('[role="log"]');
    log.insertAdjacentHTML("beforebegin", FEVER_HTML);
    const banner = log.previousElementSibling;
    // Removing the sensor makes the next discovery pass observable without a fixed delay.
    sensor.remove();
    await waitForCondition(() => f.sensor());
    assert.equal(f.sensor(), sensor);
    assert.equal(input.getAttribute(INPUT_ATTR), "1");
    assert.equal(banner.hasAttribute(INPUT_ATTR), false);
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    banner.remove();
    sensor.remove();
    await waitForCondition(() => f.sensor());
    assert.equal(f.sensor(), sensor);
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");
    f.textarea().dispatchEvent(new f.w.Event("compositionend", { bubbles: true }));
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });
});

test("a fever card alone cannot take over auto-hide while the input is unmounted", async (t) => {
    const f = fixture(t);
    await waitForCondition(() => f.sensor());
    const input = f.inputArea();
    input.insertAdjacentHTML("beforebegin", FEVER_HTML);
    const banner = input.previousElementSibling;
    input.remove();
    await waitForCondition(() => !input.hasAttribute(INPUT_ATTR));
    assert.equal(banner.hasAttribute(INPUT_ATTR), false);
    assert.equal(f.sensor(), null);
    f.aside().append(input);
    await waitForCondition(() => input.hasAttribute(INPUT_ATTR));
    assert.equal(banner.hasAttribute(INPUT_ATTR), false);
});

test("a banner shell before the input cannot steal auto-hide while its fever card loads", async (t) => {
    const html = LIVE_HTML.replace('<div role="log"', '<div class="_area_1sxa8_1"></div><div role="log"');
    const f = fixture(t, { html });
    await waitForCondition(() => f.sensor());
    const banner = f.aside().querySelector("._area_1sxa8_1");
    assert.equal(banner.hasAttribute(INPUT_ATTR), false);
    assert.equal(f.inputArea().getAttribute(INPUT_ATTR), "1");
});

for (const change of ["subtree", "attribute"]) {
    test(`a late fever card ${change} releases the banner before the input mounts`, async (t) => {
        const f = fixture(t, {
            html: '<aside id="aside-chatting"><div class="_area_1sxa8_1"><div></div></div></aside>',
        });
        await waitForCondition(() => f.doc.getElementById(STYLE_ID));
        const banner = f.aside().firstElementChild;
        if (change === "subtree") banner.innerHTML = "<div><div data-fever-card></div></div>";
        else banner.firstElementChild.setAttribute("data-fever-card", "");
        await waitForCondition(() => !banner.hasAttribute(INPUT_ATTR));
        assert.equal(f.sensor(), null);
    });
}

test("an id-only handoff between connected asides moves the input sensor and releases the first input", async (t) => {
    const f = fixture(t, { html: LIVE_HTML + LIVE_HTML.replace('id="aside-chatting"', 'id="next-chat"') });
    await waitForCondition(() => f.sensor());
    const first = f.aside();
    const next = f.doc.getElementById("next-chat");
    first.removeAttribute("id");
    next.id = "aside-chatting";
    await waitForCondition(() => next.contains(f.sensor()));
    assert.equal(first.hasAttribute(ACTIVE_ATTR), false);
    assert.equal(first.querySelector(`[${INPUT_ATTR}]`), null);
    assert.equal(f.doc.querySelectorAll(`#${SENSOR_ID}`).length, 1);
    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(next.getAttribute(OPEN_ATTR), "1");
});

test("transparent hover sensor opens input on hover and closes after 1000ms leave delay", async (t) => {
    const f = fixture(t);
    await waitForCondition(() => f.sensor());

    assert.equal(f.aside().getAttribute(ACTIVE_ATTR), "1");
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    assert.equal(f.inputArea().getAttribute(INPUT_ATTR), "1");
    assert.equal(f.sensor().textContent, "");

    const style = f.doc.getElementById(STYLE_ID);
    assert.ok(style);
    assert.match(style.textContent, /background:\s*transparent/);
    assert.match(style.textContent, /transition:\s*opacity 180ms ease,\s*transform 180ms ease/);
    assert.match(style.textContent, /transform:\s*translateY\(0\)!important/);
    assert.doesNotMatch(style.textContent, /clip-path:/);
    assert.doesNotMatch(style.textContent, /var\(--bct-[^,)]+,/);

    // Hovering sensor opens input immediately.
    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    // Moving pointer into input area keeps it open; leaving starts 1000ms timer.
    f.inputArea().dispatchEvent(new f.w.Event("pointerenter"));
    f.sensor().dispatchEvent(new f.w.MouseEvent("pointerleave", { relatedTarget: f.inputArea() }));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    f.inputArea().dispatchEvent(new f.w.MouseEvent("pointerleave", { relatedTarget: f.doc.body }));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1", "does not snap closed immediately on pointer leave");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1", "stays open until the 1000ms close delay elapses");

    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });
});

test("standalone chat keeps the collapsed input at the panel bottom without clipping the hover sensor", async (t) => {
    const f = fixture(t, {
        path: `/live/${"a".repeat(32)}/chat`,
        html: LIVE_HTML.replace(
            'id="aside-chatting"',
            'id="aside-chatting" class="_container_test_2 _is_popup_chat_test_13"'
        ),
    });
    await waitForCondition(() => f.sensor());

    const style = (node) => f.w.getComputedStyle(node);
    assert.equal(style(f.inputArea()).opacity, "0");
    assert.equal(style(f.inputArea()).pointerEvents, "none");
    assert.equal(style(f.inputArea()).bottom, "0px");
    assert.match(style(f.inputArea()).transform, /^(?:none|translateY\(0(?:px)?\))$/);
    assert.equal(style(f.sensor()).bottom, "0px");
    assert.equal(style(f.sensor()).height, "24px");
    assert.doesNotMatch(style(f.aside()).overflow, /hidden|clip/);
    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(style(f.inputArea()).opacity, "1");
    assert.equal(style(f.inputArea()).pointerEvents, "auto");
});

test("the hover sensor recovers alone without resetting IME, duplicating handlers or restarting after OFF", async (t) => {
    const f = fixture(t);
    await waitForCondition(() => f.sensor());
    const input = f.inputArea();
    input.dispatchEvent(new f.w.Event("compositionstart", { bubbles: true }));
    f.sensor().remove();
    await waitForCondition(() => f.sensor()?.parentElement === f.aside());
    assert.equal(f.inputArea(), input);
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1", "a sensor repair must preserve IME composition");
    input.dispatchEvent(new f.w.Event("compositionend", { bubbles: true }));
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    f.doc.body.append(f.sensor());
    await waitForCondition(() => f.sensor()?.parentElement === f.aside());
    assert.equal(f.doc.querySelectorAll(`#${SENSOR_ID}`).length, 1);
    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    f.sensor().remove();
    await Promise.resolve();
    f.change({ chatInputAutoHideEnabled: false });
    // Let a queued sensor repair pass the 80 ms discovery throttle.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(f.sensor(), null);
    assert.equal(input.hasAttribute(INPUT_ATTR), false);
    assert.equal(f.aside().hasAttribute(ACTIVE_ATTR), false);
});

test("switching input auto-hide off also clears a sensor copied during a pending repair", async (t) => {
    const f = fixture(t);
    await waitForCondition(() => f.sensor());
    f.sensor().replaceWith(f.sensor().cloneNode());
    f.change({ chatInputAutoHideEnabled: false });
    assert.equal(f.sensor(), null);
    assert.equal(f.aside().hasAttribute(ACTIVE_ATTR), false);
});

test("keeps input open while focused, holding draft text, composing IME, or showing a popup", async (t) => {
    const f = fixture(t);
    await waitForCondition(() => f.sensor());

    // Focus keeps input open even without pointer hover.
    f.textarea().focus();
    f.inputArea().dispatchEvent(new f.w.FocusEvent("focusin", { bubbles: true }));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    // Draft text keeps input open even after focus leaves.
    f.textarea().value = "안녕하세요";
    f.inputArea().dispatchEvent(new f.w.Event("input", { bubbles: true }));
    f.textarea().blur();
    f.inputArea().dispatchEvent(new f.w.FocusEvent("focusout", { bubbles: true, relatedTarget: f.doc.body }));
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    // Clearing draft closes after delay.
    f.textarea().value = "";
    f.inputArea().dispatchEvent(new f.w.Event("input", { bubbles: true }));
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    // IME composition keeps input open until compositionend.
    f.inputArea().dispatchEvent(new f.w.Event("compositionstart", { bubbles: true }));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");
    f.inputArea().dispatchEvent(new f.w.Event("compositionend", { bubbles: true }));
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    // Open popup (aria-expanded="true") keeps input open until collapsed.
    f.emoteBtn().setAttribute("aria-expanded", "true");
    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
    f.emoteBtn().setAttribute("aria-expanded", "false");
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });
});

test("suppresses hover open during panel height dragging and cleans up on OFF and pagehide", async (t) => {
    const f = fixture(t);
    await waitForCondition(() => f.sensor());

    const handle = f.doc.createElement("button");
    handle.setAttribute("data-bcpr-handle", "chat-height");
    handle.setAttribute("data-bcpr-dragging", "1");
    f.aside().append(handle);

    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);

    handle.removeAttribute("data-bcpr-dragging");
    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    // Option OFF removes markers, sensor, and style.
    f.change({ chatInputAutoHideEnabled: false });
    assert.equal(f.sensor(), null);
    assert.equal(f.doc.getElementById(STYLE_ID), null);
    assert.equal(f.aside().hasAttribute(ACTIVE_ATTR), false);
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    assert.equal(f.inputArea().hasAttribute(INPUT_ATTR), false);

    // Re-enabling works; pointermove outside sensor/input or aside leave closes even if sensor pointerleave was skipped.
    f.change({ chatInputAutoHideEnabled: true });
    await waitForCondition(() => f.sensor());
    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");
    f.doc.querySelector('#aside-chatting [role="log"]').dispatchEvent(new f.w.Event("pointermove", { bubbles: true }));
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");
    f.aside().dispatchEvent(new f.w.MouseEvent("pointerleave"));
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    // pagehide cleans up cleanly.
    f.w.dispatchEvent(new f.w.Event("pagehide"));
    assert.equal(f.sensor(), null);
    assert.equal(f.doc.getElementById(STYLE_ID), null);
    assert.equal(f.aside().hasAttribute(ACTIVE_ATTR), false);
});

test("binds when input area mounts after aside-chatting or remounts inside the same aside", async (t) => {
    const SHELL_HTML = `<div id="layout-body">
  <aside id="aside-chatting">
    <div class="live_chatting_header"><h2>채팅</h2></div>
  </aside>
</div>`;
    const f = fixture(t, { html: SHELL_HTML });
    await waitForAsyncCallbacks();

    // Initial sync ran while only the header existed, so nothing is bound yet.
    assert.equal(f.sensor(), null);
    assert.equal(f.aside().hasAttribute(ACTIVE_ATTR), false);

    // Later, chat log and input area mount into the existing aside#aside-chatting (real CHZZK load/SPA timing).
    const log = f.doc.createElement("div");
    log.setAttribute("role", "log");
    log.className = "live_chatting_list";
    const area = f.doc.createElement("div");
    area.className = "_area_abc12_1";
    area.innerHTML = '<textarea class="chat_input"></textarea>';
    f.aside().append(log, area);

    await waitForCondition(() => f.sensor());
    assert.equal(f.aside().getAttribute(ACTIVE_ATTR), "1");
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    assert.equal(area.getAttribute(INPUT_ATTR), "1");

    // Removing the input area detaches binding; mounting a new input area later inside the same aside rebinds.
    area.remove();
    await waitForCondition(() => !f.sensor());
    assert.equal(f.aside().hasAttribute(ACTIVE_ATTR), false);

    const nextWrapper = f.doc.createElement("div");
    nextWrapper.className = "custom_input_shell";
    f.aside().append(nextWrapper);
    await waitForAsyncCallbacks();
    assert.equal(f.sensor(), null);

    // Delayed editable mount inside an existing child of aside#aside-chatting also binds.
    const nextTextarea = f.doc.createElement("textarea");
    nextWrapper.append(nextTextarea);
    await waitForCondition(() => f.sensor());
    assert.equal(f.aside().getAttribute(ACTIVE_ATTR), "1");
    assert.equal(nextWrapper.getAttribute(INPUT_ATTR), "1");
});

test("opens and stays open for alertdialog popups inside input area and direct child rules dialogs on aside", async (t) => {
    const f = fixture(t);
    await waitForCondition(() => f.sensor());
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);

    // Mounting a CHZZK alertdialog (e.g. prediction / log power / emoticon popup) inside inputArea while closed opens it immediately.
    const predictionDialog = f.doc.createElement("div");
    predictionDialog.setAttribute("role", "alertdialog");
    predictionDialog.setAttribute("aria-modal", "true");
    predictionDialog.textContent = "승부 예측";
    f.inputArea().append(predictionDialog);

    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    // Removing the prediction alertdialog closes inputArea after the 1000ms leave delay.
    predictionDialog.remove();
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    // Mounting a CHZZK chat rules alertdialog directly under aside#aside-chatting keeps inputArea open without stealing input binding.
    const rulesDialog = f.doc.createElement("div");
    rulesDialog.setAttribute("role", "alertdialog");
    rulesDialog.setAttribute("aria-modal", "true");
    rulesDialog.textContent = "채팅 규칙 안내";
    f.aside().append(rulesDialog);

    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
    assert.equal(f.inputArea().getAttribute(INPUT_ATTR), "1");
    assert.equal(rulesDialog.hasAttribute(INPUT_ATTR), false);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    // Closing the rules alertdialog allows inputArea to close after the delay.
    rulesDialog.remove();
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });
});

function createWatchRewardNotice(doc, { hours = 1, amount = 100 } = {}) {
    const container = doc.createElement("div");
    container.className = "_container_1v78k_1";

    const button = doc.createElement("button");
    button.type = "button";
    button.className = "_button_1v78k_21";

    const label = doc.createElement("span");
    label.className = "_text_1v78k_13";
    label.textContent = `${hours}시간 시청 통나무 파워 배달 완료!`;

    const icon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "_icon_power_1v78k_17");

    button.append(label, icon, `${amount} 받기`);
    container.append(button);
    return { container, button };
}

test("direct chat dialogs follow visibility and role changes without unrelated input mutations", async (t) => {
    const f = fixture(t, {
        html: LIVE_HTML.replace("</aside>", '<div id="rules" role="dialog" hidden></div></aside>'),
    });
    await waitForCondition(() => f.sensor());
    const dialog = f.doc.getElementById("rules");
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    dialog.hidden = false;
    await waitForCondition(() => f.aside().hasAttribute(OPEN_ATTR));
    dialog.setAttribute("aria-hidden", "true");
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    dialog.removeAttribute("role");
    dialog.removeAttribute("aria-hidden");
    await waitForAsyncCallbacks();
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    dialog.setAttribute("role", "alertdialog");
    await waitForCondition(() => f.aside().hasAttribute(OPEN_ATTR));
    dialog.style.display = "none";
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    const replacement = dialog.cloneNode();
    dialog.replaceWith(replacement);
    // The replacement itself schedules discovery. Check the later CSS-only change separately.
    await new Promise((resolve) => setTimeout(resolve, 150));
    dialog.style.display = "";
    await waitForAsyncCallbacks();
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    replacement.style.display = "";
    await waitForCondition(() => f.aside().hasAttribute(OPEN_ATTR));
});

for (const [name, invalid, valid] of [
    ["type", "submit", "button"],
    ["aria-haspopup", "menu", null],
]) {
    test(`manual reward notice follows ${name} alone in both directions without clicking`, async (t) => {
        const f = fixture(t, { sync: { chatInputAutoHideEnabled: true, rewardAutoCollectEnabled: false } });
        await waitForCondition(() => f.sensor());
        const { container, button } = createWatchRewardNotice(f.doc);
        let clicks = 0;
        button.addEventListener("click", () => clicks++);
        button.setAttribute(name, invalid);
        f.inputArea().prepend(container);
        await waitForAsyncCallbacks();
        assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
        if (valid === null) button.removeAttribute(name);
        else button.setAttribute(name, valid);
        await waitForCondition(() => f.aside().hasAttribute(OPEN_ATTR));
        button.setAttribute(name, invalid);
        await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });
        assert.equal(clicks, 0);
    });
}

test("stays collapsed for watch reward notice when reward auto-collect is enabled and clicks it in place", async (t) => {
    const f = fixture(t, {
        sync: { chatInputAutoHideEnabled: true, rewardAutoCollectEnabled: true },
        path: "/live/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const nativeSetTimeout = f.w.setTimeout.bind(f.w);
    f.w.setTimeout = (cb, delay = 0, ...args) => nativeSetTimeout(cb, delay === 800 ? 0 : delay, ...args);
    f.w.fetch = async () => ({
        ok: true,
        status: 200,
        async json() {
            return { content: { active: true, amount: 0, claims: [] } };
        },
    });
    f.w.eval(readRepoFile("features/rewardAutoCollect.js"));

    await waitForCondition(() => f.sensor());
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);

    const { container, button } = createWatchRewardNotice(f.doc);
    button.getBoundingClientRect = () => ({ width: 200, height: 30, left: 0, top: 0, right: 200, bottom: 30 });
    let clicks = 0;
    button.addEventListener("click", () => {
        clicks += 1;
        container.style.display = "none";
    });
    f.inputArea().prepend(container);

    await waitForCondition(() => clicks === 1 && button.getAttribute("data-bcra-clicked") === "1");
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
});

test("opens for manual watch reward notice when reward auto-collect is disabled and closes once hidden or removed", async (t) => {
    const f = fixture(t, {
        sync: { chatInputAutoHideEnabled: true, rewardAutoCollectEnabled: true },
    });
    await waitForCondition(() => f.sensor());

    const { container } = createWatchRewardNotice(f.doc);
    f.inputArea().prepend(container);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);

    // Turning reward auto-collect off opens the input immediately so the user can claim manually.
    f.change({ rewardAutoCollectEnabled: false });
    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");

    // Hiding the wrapper (as CHZZK does via _is_hide_ after click) lets the input close after delay.
    container.style.display = "none";
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });

    // A ranking button with similar structure must not open the input.
    const fake = createWatchRewardNotice(f.doc, { hours: 2, amount: 200 });
    fake.button.classList.add("_ranking_button_wl8bq_141");
    fake.button.setAttribute("aria-expanded", "false");
    f.inputArea().prepend(fake.container);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);

    // Removing the hidden notice and mounting a fresh manual notice opens again, then closes on removal.
    container.remove();
    const fresh = createWatchRewardNotice(f.doc, { hours: 2, amount: 200 });
    f.inputArea().prepend(fresh.container);
    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
    fresh.container.remove();
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });
});

test("a hidden emoticon picker does not trigger one ancestor search per button on manual reward checks", async (t) => {
    const f = fixture(t, {
        sync: { chatInputAutoHideEnabled: true, rewardAutoCollectEnabled: false },
    });
    await waitForCondition(() => f.sensor());
    const grid = f.doc.createElement("div");
    grid.hidden = true;
    let searches = 0;
    for (let i = 0; i < 250; i++) {
        const item = f.doc.createElement("button");
        item.type = "button";
        item.className = "_button_emoji";
        item.textContent = "🙂";
        const closest = item.closest.bind(item);
        item.closest = (selector) => {
            searches++;
            return closest(selector);
        };
        grid.append(item);
    }
    f.inputArea().append(grid);
    await Promise.resolve();
    grid.firstElementChild.style.opacity = "0.8";
    await Promise.resolve();
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    const notice = createWatchRewardNotice(f.doc);
    const icon = notice.button.lastElementChild;
    icon.setAttribute("class", "extra icon_power_test");
    f.inputArea().append(notice.container);
    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
    assert.equal(searches, 0);
});

test("manual reward notices follow disabled and inert state on the button and its ancestors", async (t) => {
    const f = fixture(t, {
        sync: { chatInputAutoHideEnabled: true, rewardAutoCollectEnabled: false },
    });
    await waitForCondition(() => f.sensor());
    const { container, button } = createWatchRewardNotice(f.doc);
    button.disabled = true;
    f.inputArea().prepend(container);
    await waitForAsyncCallbacks();
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    button.disabled = false;
    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
    container.setAttribute("aria-disabled", "true");
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });
    container.setAttribute("inert", "");
    container.setAttribute("aria-disabled", "false");
    await waitForAsyncCallbacks();
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    container.removeAttribute("inert");
    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
});

test("a manual reward notice waits for the height drag to end and opens only if still present", async (t) => {
    const f = fixture(t, {
        sync: { chatInputAutoHideEnabled: true, rewardAutoCollectEnabled: false },
    });
    await waitForCondition(() => f.sensor());
    const handle = f.doc.createElement("div");
    handle.setAttribute("data-bcpr-handle", "chat-height");
    f.aside().append(handle);

    handle.setAttribute("data-bcpr-dragging", "1");
    const expired = createWatchRewardNotice(f.doc);
    f.inputArea().prepend(expired.container);
    await waitForAsyncCallbacks();
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    expired.container.remove();
    handle.removeAttribute("data-bcpr-dragging");
    await waitForAsyncCallbacks();
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);

    handle.setAttribute("data-bcpr-dragging", "1");
    f.inputArea().prepend(createWatchRewardNotice(f.doc).container);
    // Let the aside discovery triggered by appending the handle settle before releasing it.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);
    handle.removeAttribute("data-bcpr-dragging");
    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");
});

test("opens manual watch reward notice when amount text is populated via characterData mutation", async (t) => {
    const f = fixture(t, {
        sync: { chatInputAutoHideEnabled: true, rewardAutoCollectEnabled: false },
    });
    await waitForCondition(() => f.sensor());
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);

    const container = f.doc.createElement("div");
    container.className = "_container_1v78k_1";
    const button = f.doc.createElement("button");
    button.type = "button";
    button.className = "_button_1v78k_21";
    const label = f.doc.createElement("span");
    label.className = "_text_1v78k_13";
    label.textContent = "1시간 시청 통나무 파워 배달 완료!";
    const icon = f.doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "_icon_power_1v78k_17");
    const amountNode = f.doc.createTextNode("");
    button.append(label, icon, amountNode);
    container.append(button);
    f.inputArea().prepend(container);

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(f.aside().hasAttribute(OPEN_ATTR), false);

    // Populate the existing text node (characterData mutation only).
    amountNode.data = "100 받기";
    await waitForCondition(() => f.aside().getAttribute(OPEN_ATTR) === "1");

    // Clearing the text node back closes the input after delay.
    amountNode.data = "";
    await waitForCondition(() => !f.aside().hasAttribute(OPEN_ATTR), { timeoutMs: 2500 });
});

test("lifts the chat scroll-to-bottom floating bar with the expanded input and tracks dynamic input height", async (t) => {
    const OFFSET_STYLE_ID = "cheese-spanner-chat-input-auto-hide-offset-style";
    const FLOATING_HTML = LIVE_HTML.replace(
        "<div>채팅 1</div></div>",
        '<div>채팅 1</div><div class="_floating_1li40_67"><button type="button" class="_button_chatting_dlkim_19">새 채팅</button></div></div>'
    );

    const resizeCallbacks = [];
    const f = fixture(t, { html: FLOATING_HTML });
    f.w.ResizeObserver = class FakeResizeObserver {
        constructor(callback) {
            this.callback = callback;
            this.targets = new Set();
            this.disconnected = false;
            resizeCallbacks.push(this);
        }
        observe(target) {
            this.targets.add(target);
        }
        disconnect() {
            this.disconnected = true;
            this.targets.clear();
        }
    };

    // Re-toggle so attachBinding picks up FakeResizeObserver and measured boxes.
    f.change({ chatInputAutoHideEnabled: false });
    let inputHeight = 105;
    let logBottom = 884;
    const asideBottom = 884;
    f.aside().getBoundingClientRect = () => ({
        top: 60,
        bottom: asideBottom,
        left: 0,
        right: 353,
        width: 353,
        height: asideBottom - 60,
    });
    const log = f.aside().querySelector('[role="log"]');
    log.getBoundingClientRect = () => ({
        top: 104,
        bottom: logBottom,
        left: 0,
        right: 353,
        width: 353,
        height: logBottom - 104,
    });
    f.inputArea().getBoundingClientRect = () => ({
        top: asideBottom - inputHeight,
        bottom: asideBottom,
        left: 0,
        right: 353,
        width: 353,
        height: inputHeight,
    });

    f.change({ chatInputAutoHideEnabled: true });
    await waitForCondition(() => f.sensor());

    const floating = log.querySelector("._floating_1li40_67");
    const style = (node) => f.w.getComputedStyle(node);

    // While collapsed, floating bar stays at bottom and sits above the hover sensor so button clicks are not intercepted.
    assert.equal(Number(style(floating).zIndex) > Number(style(f.sensor()).zIndex), true);
    assert.equal(style(floating).transform, "translateY(0)");
    assert.match(f.doc.getElementById(OFFSET_STYLE_ID)?.textContent || "", /--bcia-input-offset:\s*105px/);
    assert.equal(f.aside().getAttribute("style"), null, "must not mutate aside inline style watched by panelResize");

    // Opening the input lifts the floating bar by the measured input overlap.
    f.sensor().dispatchEvent(new f.w.Event("pointerenter"));
    assert.equal(f.aside().getAttribute(OPEN_ATTR), "1");
    assert.equal(style(floating).transform, "translateY(calc(-1 * var(--bcia-input-offset, 102px)))");

    // Growing the input (e.g. multi-line draft or reward banner) and adding a bottom sibling gap updates the offset.
    inputHeight = 148;
    logBottom = 844; // 40px bottom banner between log and aside bottom -> 148 - 40 = 108px overlap
    const activeObserver = resizeCallbacks.at(-1);
    assert.ok(activeObserver && activeObserver.targets.has(f.inputArea()));
    activeObserver.callback();
    assert.match(f.doc.getElementById(OFFSET_STYLE_ID)?.textContent || "", /--bcia-input-offset:\s*108px/);

    // Reduced-motion rule disables transition on floating bar without resetting its upward transform to none.
    const mainCss = f.doc.getElementById(STYLE_ID)?.textContent || "";
    const reducedBlock = mainCss.split("prefers-reduced-motion:reduce")[1] || "";
    assert.match(reducedBlock, /_floating_[\s\S]*?transition:\s*none!important/);
    assert.doesNotMatch(reducedBlock, /_floating_[^{]*\{[^}]*transform:\s*none/);

    // Turning auto-hide off disconnects ResizeObserver and removes the dynamic offset stylesheet.
    f.change({ chatInputAutoHideEnabled: false });
    assert.equal(activeObserver.disconnected, true);
    assert.equal(f.doc.getElementById(OFFSET_STYLE_ID), null);
});
