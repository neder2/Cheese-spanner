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
    w.chrome = chrome;
    for (const file of ["shared/settings.js", "shared/data.js", "content.js", "shared/uiTheme.js"]) {
        w.eval(readRepoFile(file));
    }
    w.eval(readRepoFile("features/chatInputAutoHide.js"));
    t.after(() => {
        w.CheeseSpanner?.chatInputAutoHide?.stop?.();
        (dom || outer).window.close();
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
