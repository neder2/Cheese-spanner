const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const repoRoot = path.join(__dirname, "..");
const REACT_PROPS_KEY = "__reactProps$cheeseSpannerTest";
const SOURCE_REQUEST_EVENT = "cheese-spanner:chat-timestamp-source-request";

function readRepoFile(...parts) {
    return fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
}

function serverTime(hours, minutes, seconds = 0) {
    return new Date(2026, 6, 10, hours, minutes, seconds).getTime();
}

function realChatRow({ chatId = "", nickname = "시청자", text = "채팅", reuseSignal = "", roleBadgeAlt = "" } = {}) {
    const chatIdAttr = chatId ? ` data-chat-id="${chatId}"` : "";
    const reuseAttr = reuseSignal ? ` data-virtual-index="${reuseSignal}"` : "";
    const roleBadge = roleBadgeAlt
        ? `<img src="https://example.test/chzzk-role.png" alt="${roleBadgeAlt}" width="18" height="18">`
        : "";
    return [
        `<div class="_item_sg7hy_7"${chatIdAttr}${reuseAttr}>`,
        '<div class="_container_1vemp_1">',
        '<div class="_chatting_message_1vemp_21">',
        '<button type="button" class="_nickname_1vemp_37" aria-haspopup="true" aria-expanded="false">',
        '<span class="_container_o04z9_2 _is_message_o04z9_5 _is_ellipsis_o04z9_86">',
        roleBadge
            ? `<span class="_wrapper_o04z9_23"><span class="_icon_o04z9_15"><span class="_container_1jo9t_2">${roleBadge}</span></span></span>`
            : "",
        `<span class="_nickname_o04z9_57">${nickname}</span>`,
        "</span>",
        "</button>",
        `<span class="_text_1vemp_1">${text}</span>`,
        "</div>",
        "</div>",
        "</div>",
    ].join("");
}

function makeReactProps(messageTime, messageChangeHandler) {
    return {
        children: {
            props: {
                chatMessage: { time: messageTime },
                messageChangeHandler,
            },
        },
    };
}

function attachReactMessage(row, messageTime, { key = REACT_PROPS_KEY, messageChangeHandler } = {}) {
    Object.defineProperty(row, key, {
        configurable: true,
        enumerable: false,
        writable: true,
        value: makeReactProps(messageTime, messageChangeHandler),
    });
}

function replaceReactMessage(row, messageTime, messageChangeHandler) {
    row[REACT_PROPS_KEY] = makeReactProps(messageTime, messageChangeHandler);
}

function createFakeChrome(initialSync = {}) {
    const syncData = { ...initialSync };
    const changeListeners = [];
    const createArea = (data = {}) => ({
        get(keys, callback) {
            const result = {};
            for (const key of Array.isArray(keys) ? keys : [keys]) {
                if (Object.hasOwn(data, key)) result[key] = data[key];
            }
            callback(result);
        },
        set(values, callback) {
            Object.assign(data, values || {});
            callback?.();
        },
        remove(keys, callback) {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
            callback?.();
        },
    });
    return {
        runtime: {},
        storage: {
            local: createArea(),
            sync: createArea(syncData),
            onChanged: {
                addListener(listener) {
                    changeListeners.push(listener);
                },
                removeListener(listener) {
                    const index = changeListeners.indexOf(listener);
                    if (index >= 0) changeListeners.splice(index, 1);
                },
            },
        },
        testState: {
            setSync(values) {
                const changes = {};
                for (const [key, newValue] of Object.entries(values || {})) {
                    changes[key] = { oldValue: syncData[key], newValue };
                    syncData[key] = newValue;
                }
                for (const listener of [...changeListeners]) listener(changes, "sync");
            },
        },
    };
}

function createPageDom(
    rows = [],
    { url = "https://chzzk.naver.com/live/test-channel", sync = { chatTimestampEnabled: true } } = {}
) {
    const dom = new JSDOM(
        [
            "<!doctype html>",
            "<body>",
            '<aside id="aside-chatting" class="live_chatting_area">',
            '<div class="chat-header">',
            '<button class="chat-collapse" type="button" aria-label="채팅 접기">접기</button>',
            "<strong>채팅</strong>",
            '<button class="chat-more" type="button" aria-label="더보기">⋮</button>',
            "</div>",
            '<div class="_container_sg7hy_1" role="log">',
            '<div class="_wrapper_sg7hy_25">',
            rows.map(realChatRow).join(""),
            "</div>",
            "</div>",
            "</aside>",
            "</body>",
        ].join(""),
        { url, runScripts: "outside-only", pretendToBeVisual: true }
    );
    dom.window.chrome = createFakeChrome(sync);

    const renderedRows = dom.window.document.querySelectorAll("._item_sg7hy_7");
    rows.forEach((rowOptions, index) => {
        if (!Object.hasOwn(rowOptions, "messageTime")) return;
        const row = renderedRows[index];
        attachReactMessage(row, rowOptions.messageTime, {
            messageChangeHandler: rowOptions.messageChangeHandler,
        });
    });
    return dom;
}

function createChatRow(dom, options) {
    const template = dom.window.document.createElement("template");
    template.innerHTML = realChatRow(options);
    const row = template.content.firstElementChild;
    if (Object.hasOwn(options, "messageTime")) {
        attachReactMessage(row, options.messageTime, { messageChangeHandler: options.messageChangeHandler });
    }
    return row;
}

// 2026-09-16 /video/15210930: the VOD log has the same row props contract as live,
// inside #vod-aside with the following native classes (see the measurement note).
function useVodChatMarkup(aside) {
    aside.id = "vod-aside";
    const classes = {
        _container_sg7hy_1: "_content_189hq_63",
        _wrapper_sg7hy_25: "_list_189hq_70",
        _item_sg7hy_7: "_item_189hq_85",
        _container_1vemp_1: "_container_w9pvh_1",
        _chatting_message_1vemp_21: "_chatting_message_w9pvh_21",
        _nickname_1vemp_37: "_nickname_w9pvh_33",
        _text_1vemp_1: "_text_w9pvh_1",
    };
    for (const [liveClass, vodClass] of Object.entries(classes)) {
        for (const element of aside.querySelectorAll(`.${liveClass}`)) element.classList.replace(liveClass, vodClass);
    }
}

function createVodPageDom(rows, sync = { vodChatTimestampEnabled: true }) {
    const dom = createPageDom(rows, { url: "https://chzzk.naver.com/video/15210930", sync });
    useVodChatMarkup(dom.window.document.querySelector("aside"));
    return dom;
}

function installMutableClock(dom, initialDate = new Date(2026, 6, 10, 20, 0, 0)) {
    const NativeDate = dom.window.Date;
    let currentTime = initialDate.getTime();

    class MutableDate extends NativeDate {
        constructor(...args) {
            super(...(args.length ? args : [currentTime]));
        }

        static now() {
            return currentTime;
        }
    }

    dom.window.Date = MutableDate;
    return {
        set(hours, minutes, seconds = 0) {
            currentTime = new NativeDate(2026, 6, 10, hours, minutes, seconds).getTime();
        },
    };
}

function evalRepoScript(dom, ...parts) {
    dom.window.eval(readRepoFile(...parts));
}

function loadChatTimestamp(dom) {
    evalRepoScript(dom, "features", "chatTimestampPage.js");
    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "features", "chatTimestamp.js");
}

function closePageDom(dom) {
    dom.window.CheeseSpanner?.chatTimestamp?.teardownRuntime?.();
    dom.window.close();
}

function waitForCondition(predicate, { timeoutMs = 1600, intervalMs = 20 } = {}) {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const tick = () => {
            try {
                if (predicate()) {
                    resolve();
                    return;
                }
                if (Date.now() - startedAt > timeoutMs) {
                    reject(new Error("Timed out waiting for condition"));
                    return;
                }
                setTimeout(tick, intervalMs);
            } catch (error) {
                reject(error);
            }
        };
        tick();
    });
}

test("a disconnected chat stops asking for timestamps and cleans up existing markers across a list replacement", async (t) => {
    const message = { chatId: "first", nickname: "시청자", text: "안녕하세요", messageTime: serverTime(17, 52) };
    const dom = createPageDom([message]);
    t.after(() => closePageDom(dom));
    installMutableClock(dom);
    const { document, chrome } = dom.window;
    chrome.runtime.id = "cheese-spanner";
    let requests = 0;
    document.addEventListener("cheese-spanner:chat-timestamp-source-request", () => requests++, true);
    loadChatTimestamp(dom);
    assert.equal(document.querySelector("[data-bcmt-time]")?.dataset.bcmtTime, "17:52");
    const log = document.querySelector('[role="log"]');
    const wrapper = log.firstElementChild;
    wrapper.append(createChatRow(dom, { ...message, chatId: "second" }));
    await waitForCondition(() => wrapper.querySelectorAll("[data-bcmt-time]").length === 2);
    const active = requests;
    assert.ok(active >= 2);
    delete chrome.runtime.id;
    wrapper.append(createChatRow(dom, { ...message, chatId: "third" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(requests, active);
    assert.equal(wrapper.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
    assert.equal(document.getElementById("cheese-spanner-chat-timestamp-style"), null);
    chrome.runtime.id = "cheese-spanner";
    const fresh = log.cloneNode(false);
    fresh.append(createChatRow(dom, { ...message, chatId: "fourth" }));
    log.replaceWith(fresh);
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:chat-timestamp-page-ready"));
    dom.window.dispatchEvent(new dom.window.Event("popstate"));
    await new Promise((resolve) => setTimeout(resolve, 170));
    assert.equal(requests, active);
    assert.equal(fresh.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
});

test("hidden timestamps wait for the current log except when live collection needs the original time", async (t) => {
    const msg = { chatId: "one", nickname: "사용자", text: "메시지", messageTime: serverTime(10, 15) };
    const dom = createPageDom([msg]);
    t.after(() => closePageDom(dom));
    installMutableClock(dom);
    const { document, chrome } = dom.window;
    let requests = 0;
    document.addEventListener("cheese-spanner:chat-timestamp-source-request", () => requests++, true);
    const hide = (value) => {
        Object.defineProperty(document, "hidden", { value, configurable: true });
        document.dispatchEvent(new dom.window.Event("visibilitychange"));
    };
    hide(true);
    loadChatTimestamp(dom);
    const log = document.querySelector('[role="log"]');
    const current = log.cloneNode(false);
    current.append(createChatRow(dom, { ...msg, chatId: "two", messageTime: serverTime(11, 20) }));
    log.replaceWith(current);
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:chat-timestamp-page-ready"));
    await Promise.resolve();
    assert.equal(requests, 0);
    hide(false);
    assert.equal(requests, 1);
    assert.equal(current.querySelector("[data-bcmt-time]").dataset.bcmtTime, "11:20");
    hide(true);
    current.replaceChildren(createChatRow(dom, msg));
    await Promise.resolve();
    assert.equal(requests, 1);
    chrome.testState.setSync({ chatToolsModeratorBoxEnabled: true });
    assert.equal(requests, 2);
    current.append(createChatRow(dom, { ...msg, chatId: "three" }));
    await Promise.resolve();
    assert.equal(requests, 3);
    hide(false);
    assert.equal(requests, 3);
    hide(true);
    chrome.testState.setSync({ chatToolsModeratorBoxEnabled: false, chatTimestampEnabled: false });
    hide(false);
    assert.equal(requests, 3);
    assert.equal(current.querySelector("[data-bcmt-time]"), null);
});

test("existing server-loaded chats use their original time and timestamp CSS has no brackets", () => {
    const messageTime = serverTime(17, 52, 30);
    const dom = createPageDom([{ chatId: "first", nickname: "시청자", text: "안녕하세요", messageTime }]);
    installMutableClock(dom);
    loadChatTimestamp(dom);

    const message = dom.window.document.querySelector("._chatting_message_1vemp_21");
    assert.equal(message.getAttribute("data-bcmt-source-time"), String(messageTime));
    assert.equal(message.getAttribute("data-bcmt-time"), "17:52");
    assert.equal(message.textContent, "시청자안녕하세요");
    assert.equal(message.firstElementChild.tagName, "BUTTON");

    const style = dom.window.document.getElementById("cheese-spanner-chat-timestamp-style");
    assert.match(style.textContent, /content:\s*attr\(data-bcmt-time\)/);
    assert.doesNotMatch(style.textContent, /content:[^;]*\[/);
    assert.match(style.textContent, /color:\s*var\(--bct-text-muted\)/);
    assert.match(style.textContent, /font-size:\s*inherit/);
    assert.doesNotMatch(style.textContent, /font-size:\s*11px/);
    closePageDom(dom);
});

test("initial backlog, prepended history, and live appends keep distinct server times", async () => {
    const dom = createPageDom([
        { chatId: "server-a", text: "서버 채팅 A", messageTime: serverTime(17, 50) },
        { chatId: "server-b", text: "서버 채팅 B", messageTime: serverTime(17, 51) },
    ]);
    installMutableClock(dom);
    loadChatTimestamp(dom);

    const wrapper = dom.window.document.querySelector("._wrapper_sg7hy_25");
    assert.equal(wrapper.querySelector('[data-chat-id="server-a"] [data-bcmt-time]')?.dataset.bcmtTime, "17:50");
    assert.equal(wrapper.querySelector('[data-chat-id="server-b"] [data-bcmt-time]')?.dataset.bcmtTime, "17:51");

    wrapper.prepend(createChatRow(dom, { chatId: "history", text: "과거 채팅", messageTime: serverTime(17, 40) }));
    wrapper.append(createChatRow(dom, { chatId: "live", text: "실시간 채팅", messageTime: serverTime(17, 53) }));

    await waitForCondition(
        () => wrapper.querySelector('[data-chat-id="history"] [data-bcmt-time]')?.dataset.bcmtTime === "17:40"
    );
    assert.equal(wrapper.querySelector('[data-chat-id="live"] [data-bcmt-time]')?.dataset.bcmtTime, "17:53");
    assert.equal(wrapper.querySelectorAll("[data-bcmt-time]").length, 4);
    closePageDom(dom);
});

test("a new row issues one source request instead of rescanning the existing backlog", async () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({
        chatId: `backlog-${index}`,
        text: `기존 채팅 ${index}`,
        messageTime: serverTime(17, index),
    }));
    const dom = createPageDom(rows);
    installMutableClock(dom);
    let requestCount = 0;
    dom.window.document.addEventListener(
        SOURCE_REQUEST_EVENT,
        () => {
            requestCount += 1;
        },
        true
    );
    loadChatTimestamp(dom);
    assert.equal(requestCount, rows.length);

    requestCount = 0;
    const wrapper = dom.window.document.querySelector("._wrapper_sg7hy_25");
    const query = dom.window.document.querySelector.bind(dom.window.document);
    let logLookups = 0;
    dom.window.document.querySelector = (selector) => {
        if (selector.includes("aside-chatting")) logLookups++;
        return query(selector);
    };
    wrapper.append(createChatRow(dom, { chatId: "only-new", text: "새 채팅", messageTime: serverTime(17, 55) }));
    await waitForCondition(
        () => wrapper.querySelector('[data-chat-id="only-new"] [data-bcmt-time]')?.dataset.bcmtTime === "17:55"
    );
    assert.equal(requestCount, 1);
    assert.equal(logLookups, 0);
    closePageDom(dom);
});

test("in manifest order a new stamped row needs just one chat read before paint", async (t) => {
    const dom = createPageDom([], {
        sync: {
            chatTimestampEnabled: true,
            chatKeywordFilterEnabled: true,
            chatKeywordFilterWords: "테스트",
            chatToolsModeratorBoxEnabled: true,
        },
    });
    t.after(() => {
        dom.window.chrome.testState.setSync({
            chatTimestampEnabled: false,
            chatKeywordFilterEnabled: false,
            chatToolsModeratorBoxEnabled: false,
        });
        closePageDom(dom);
    });
    installMutableClock(dom);
    const { document } = dom.window;
    const files = JSON.parse(readRepoFile("manifest.json")).content_scripts.find((s) => s.js.includes("content.js")).js;
    evalRepoScript(dom, "features", "chatTimestampPage.js");
    for (const f of files) {
        if (
            [
                "shared/settings.js",
                ...dataScripts,
                "content.js",
                "features/chatTimestamp.js",
                "features/chatTools.js",
            ].includes(f) ||
            /^features\/chatTools\/(?:parser|messageStore|panel)\.js$/.test(f)
        )
            evalRepoScript(dom, f);
    }
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    const row = createChatRow(dom, { chatId: "stamp", text: "테스트", messageTime: serverTime(18, 8) });
    let reads = 0;
    row.addEventListener("cheese-spanner:chat-blind-source-request", () => reads++);
    document.querySelector("._wrapper_sg7hy_25").append(row);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(row.querySelector("[data-bcmt-time]")?.dataset.bcmtTime, "18:08");
    assert.equal(reads, 1);
    row.querySelector("._nickname_1vemp_37").remove();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(row.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
});

test("unrelated settings do not rescan the document while both timestamps are disabled", (t) => {
    const dom = createPageDom([], { sync: {} });
    t.after(() => closePageDom(dom));
    loadChatTimestamp(dom);
    const document = dom.window.document;
    const queryAll = document.querySelectorAll.bind(document);
    let scans = 0;
    document.querySelectorAll = (selector) => {
        if (selector.includes("data-bcmt-")) scans++;
        return queryAll(selector);
    };
    dom.window.chrome.testState.setSync({ skipSeconds: 7 });
    assert.equal(scans, 0);
});

for (const [route, create] of [
    ["live", createPageDom],
    ["VOD", createVodPageDom],
]) {
    test(`${route} drops both old time markers when a detached chat returns as a notice`, async (t) => {
        const dom = create([{ chatId: "old", messageTime: serverTime(18, 5) }]);
        t.after(() => closePageDom(dom));
        installMutableClock(dom);
        loadChatTimestamp(dom);
        const row = dom.window.document.querySelector('[data-chat-id="old"]');
        const parent = row.parentElement;
        const message = row.querySelector("[data-bcmt-time]");
        const original = message.cloneNode(true);
        assert.equal(message.dataset.bcmtTime, "18:05");

        row.remove();
        await new Promise((resolve) => setImmediate(resolve));
        row.dataset.chatId = "new";
        replaceReactMessage(row, serverTime(19, 28));
        message.className = "notice";
        message.replaceChildren("안내");
        parent.append(row);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(row.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);

        message.replaceWith(original);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(original.dataset.bcmtTime, "19:28");
        assert.equal(original.dataset.bcmtSourceTime, String(serverTime(19, 28)));
    });

    test(`${route} applies a timestamp only to the nearest message around the nickname`, async (t) => {
        const dom = create([{ chatId: "one", messageTime: serverTime(18, 5) }]);
        t.after(() => closePageDom(dom));
        installMutableClock(dom);
        const row = dom.window.document.querySelector('[data-chat-id="one"]');
        const message = row.querySelector("[class*='chatting_message']");
        const wrapper = message.parentElement;
        wrapper.classList.add("chat-message-group");
        loadChatTimestamp(dom);
        assert.equal(message.dataset.bcmtTime, "18:05");
        assert.equal(row.querySelectorAll("[data-bcmt-time]").length, 1);

        message.querySelector("button").removeAttribute("aria-haspopup");
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(row.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
    });

    test(`${route} transfers timestamps when a different connected list takes the log role`, async (t) => {
        const dom = create([{ chatId: "old", messageTime: serverTime(18, 5) }]);
        t.after(() => closePageDom(dom));
        installMutableClock(dom);
        const doc = dom.window.document;
        const first = doc.querySelector("[role=log]");
        const next = doc.createElement("div");
        const row = createChatRow(dom, { chatId: "new", messageTime: serverTime(18, 11) });
        next.append(row);
        first.after(next);
        loadChatTimestamp(dom);
        assert.equal(first.querySelector("[data-bcmt-time]").dataset.bcmtTime, "18:05");
        first.removeAttribute("role");
        next.setAttribute("role", "log");
        await waitForCondition(() => row.querySelector("[data-bcmt-time]")?.dataset.bcmtTime === "18:11");
        assert.equal(first.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
        replaceReactMessage(row, serverTime(18, 21));
        row.dataset.chatId = "later";
        await waitForCondition(() => row.querySelector("[data-bcmt-time]")?.dataset.bcmtTime === "18:21");

        next.removeAttribute("role");
        replaceReactMessage(row, serverTime(18, 32));
        row.dataset.chatId = "reused";
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(next.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
        next.setAttribute("role", "log");
        await waitForCondition(() => row.querySelector("[data-bcmt-time]")?.dataset.bcmtTime === "18:32");
    });

    test(`${route} timestamps follow nickname and message eligibility without a text or row mutation`, async (t) => {
        const dom = create([
            { chatId: "one", messageTime: serverTime(18, 5) },
            { chatId: "two", messageTime: serverTime(18, 6) },
        ]);
        t.after(() => closePageDom(dom));
        installMutableClock(dom);
        loadChatTimestamp(dom);
        const doc = dom.window.document;
        const row = doc.querySelector('[data-chat-id="one"]');
        const message = row.querySelector("[class*='chatting_message']");
        const button = message.querySelector("button");
        let requests = 0;
        doc.addEventListener(SOURCE_REQUEST_EVENT, () => requests++, true);
        const check = async (expected, reads) => {
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(message.dataset.bcmtTime, expected);
            assert.equal(message.hasAttribute("data-bcmt-source-time"), !!expected);
            assert.equal(requests, reads);
        };
        await check("18:05", 0);
        button.removeAttribute("aria-haspopup");
        await check(undefined, 0);
        replaceReactMessage(row, serverTime(18, 9));
        button.setAttribute("aria-haspopup", "true");
        await check("18:09", 1);
        const cls = message.className;
        message.className = "notice";
        await check(undefined, 1);
        replaceReactMessage(row, serverTime(18, 11));
        message.className = cls;
        await check("18:11", 2);
        row.classList.add("highlight");
        button.setAttribute("aria-expanded", "true");
        doc.querySelector("[role=log]").classList.add("scrolling");
        await check("18:11", 2);
        assert.equal(doc.querySelector('[data-chat-id="two"] [data-bcmt-time]').dataset.bcmtTime, "18:06");
    });
}

test("id-less duplicate rows retain their own server times", () => {
    const dom = createPageDom([
        { nickname: "같은 시청자", text: "같은 내용", messageTime: serverTime(18, 8) },
        { nickname: "같은 시청자", text: "같은 내용", messageTime: serverTime(18, 9) },
    ]);
    installMutableClock(dom);
    loadChatTimestamp(dom);

    assert.deepEqual(
        Array.from(dom.window.document.querySelectorAll("[data-bcmt-time]"), (message) => message.dataset.bcmtTime),
        ["18:08", "18:09"]
    );
    closePageDom(dom);
});

test("missing, string, seconds, and implausible future source times never fall back to current time", () => {
    const milliseconds = serverTime(17, 52);
    const dom = createPageDom([
        { chatId: "missing", text: "props 없음" },
        { chatId: "string", text: "문자열", messageTime: String(milliseconds) },
        { chatId: "seconds", text: "초 단위", messageTime: Math.floor(milliseconds / 1000) },
        { chatId: "nan", text: "NaN", messageTime: NaN },
        { chatId: "future", text: "미래", messageTime: new Date(2026, 6, 11, 9, 0).getTime() },
    ]);
    installMutableClock(dom);
    loadChatTimestamp(dom);

    assert.equal(dom.window.document.querySelectorAll("[data-bcmt-source-time]").length, 0);
    assert.equal(dom.window.document.querySelectorAll("[data-bcmt-time]").length, 0);
    assert.equal(dom.window.document.querySelector('[data-bcmt-time="20:00"]'), null);
    closePageDom(dom);
});

test("the MAIN bridge reads outer React props and never invokes page callbacks", () => {
    let callbackCalls = 0;
    const validTime = serverTime(17, 54);
    const dom = createPageDom([{ chatId: "bridge", text: "브리지" }]);
    installMutableClock(dom);
    const row = dom.window.document.querySelector('[data-chat-id="bridge"]');
    attachReactMessage(row, "invalid", { key: "__reactProps$old" });
    attachReactMessage(row, validTime, {
        key: "__reactProps$current",
        messageChangeHandler: () => {
            callbackCalls += 1;
        },
    });
    evalRepoScript(dom, "features", "chatTimestampPage.js");

    const message = row.querySelector("._chatting_message_1vemp_21");
    message.dispatchEvent(new dom.window.Event(SOURCE_REQUEST_EVENT, { bubbles: true }));
    assert.equal(message.getAttribute("data-bcmt-source-time"), String(validTime));
    assert.equal(callbackCalls, 0);

    const outside = createChatRow(dom, { chatId: "outside", messageTime: serverTime(17, 55) });
    dom.window.document.body.append(outside);
    outside
        .querySelector("._chatting_message_1vemp_21")
        .dispatchEvent(new dom.window.Event(SOURCE_REQUEST_EVENT, { bubbles: true }));
    assert.equal(outside.querySelector("[data-bcmt-source-time]"), null);
    dom.window.close();
});

test("virtual row reuse replaces the timestamp and invalid replacement data clears stale markers", async () => {
    const dom = createPageDom([
        { chatId: "message-a", reuseSignal: "1", text: "첫 채팅", messageTime: serverTime(17, 52) },
    ]);
    installMutableClock(dom);
    loadChatTimestamp(dom);

    const row = dom.window.document.querySelector("._item_sg7hy_7");
    const message = row.querySelector("._chatting_message_1vemp_21");
    replaceReactMessage(row, serverTime(17, 56));
    row.setAttribute("data-chat-id", "message-b");
    row.setAttribute("data-virtual-index", "2");
    row.querySelector("._text_1vemp_1").textContent = "다음 채팅";

    await waitForCondition(() => message.getAttribute("data-bcmt-time") === "17:56");
    assert.equal(message.getAttribute("data-bcmt-source-time"), String(serverTime(17, 56)));

    replaceReactMessage(row, "invalid");
    row.querySelector("._text_1vemp_1").textContent = "잘못된 시각";
    await waitForCondition(() => !message.hasAttribute("data-bcmt-time"));
    assert.equal(message.hasAttribute("data-bcmt-source-time"), false);
    closePageDom(dom);
});

test("SPA route changes clear markers outside live and restore original times on return", async () => {
    const dom = createPageDom([{ chatId: "route", text: "라우트 채팅", messageTime: serverTime(18, 3) }]);
    installMutableClock(dom);
    loadChatTimestamp(dom);

    const message = dom.window.document.querySelector("._chatting_message_1vemp_21");
    assert.equal(message.getAttribute("data-bcmt-time"), "18:03");

    dom.window.history.pushState({}, "", "/video/1234");
    dom.window.dispatchEvent(new dom.window.CustomEvent("cheese-spanner:routechange", { detail: { source: "test" } }));
    await waitForCondition(() => !message.hasAttribute("data-bcmt-time"));
    assert.equal(message.hasAttribute("data-bcmt-source-time"), false);

    dom.window.history.pushState({}, "", "/live/test-channel");
    dom.window.dispatchEvent(new dom.window.CustomEvent("cheese-spanner:routechange", { detail: { source: "test" } }));
    await waitForCondition(() => message.getAttribute("data-bcmt-time") === "18:03");
    closePageDom(dom);
});

test("the independent default-off option stamps existing server rows when enabled and clears immediately", async () => {
    const dom = createPageDom([{ chatId: "before-enable", text: "켜기 전", messageTime: serverTime(18, 4) }], {
        sync: {},
    });
    installMutableClock(dom);
    loadChatTimestamp(dom);

    const document = dom.window.document;
    const wrapper = document.querySelector("._wrapper_sg7hy_25");
    assert.equal(dom.window.CheeseSpannerSettings.DEFAULT_OPTIONS.chatTimestampEnabled, false);
    assert.equal(dom.window.CheeseSpannerSettings.FEATURE_KEYS.includes("chatTimestampEnabled"), true);
    assert.equal(document.getElementById("cheese-spanner-chat-timestamp-style"), null);
    assert.equal(wrapper.querySelector("[data-bcmt-time]"), null);

    dom.window.chrome.testState.setSync({ chatTimestampEnabled: true });
    assert.equal(wrapper.querySelector('[data-chat-id="before-enable"] [data-bcmt-time]')?.dataset.bcmtTime, "18:04");
    assert.ok(document.getElementById("cheese-spanner-chat-timestamp-style"));

    dom.window.chrome.testState.setSync({ chatTimestampEnabled: false });
    assert.equal(wrapper.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
    assert.equal(document.getElementById("cheese-spanner-chat-timestamp-style"), null);
    wrapper.append(createChatRow(dom, { chatId: "while-off", text: "꺼진 동안", messageTime: serverTime(18, 5) }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(wrapper.querySelector('[data-chat-id="while-off"] [data-bcmt-time]'), null);

    dom.window.chrome.testState.setSync({ chatTimestampEnabled: true });
    assert.equal(wrapper.querySelector('[data-chat-id="before-enable"] [data-bcmt-time]')?.dataset.bcmtTime, "18:04");
    assert.equal(wrapper.querySelector('[data-chat-id="while-off"] [data-bcmt-time]')?.dataset.bcmtTime, "18:05");

    const optionsHtml = readRepoFile("options.html");
    assert.match(optionsHtml, /data-option="chatTimestampEnabled"/);
    assert.match(optionsHtml, /타임스탬프 표시/);
    closePageDom(dom);
});

test("system controls and VOD logs with only the live option enabled are not timestamped", () => {
    const liveDom = createPageDom([
        { chatId: "live-message", text: "일반 라이브 채팅", messageTime: serverTime(18, 6) },
    ]);
    installMutableClock(liveDom);
    const fixed = liveDom.window.document.createElement("div");
    fixed.className = "_fixed_message_abcd_1";
    fixed.innerHTML = '<button type="button" aria-haspopup="true">더보기 메뉴</button>';
    liveDom.window.document.querySelector("[role='log']").prepend(fixed);
    loadChatTimestamp(liveDom);

    assert.equal(fixed.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
    assert.equal(
        liveDom.window.document.querySelector('[data-chat-id="live-message"] [data-bcmt-time]')?.dataset.bcmtTime,
        "18:06"
    );
    closePageDom(liveDom);

    const vodDom = createVodPageDom([{ chatId: "vod", text: "다시보기 채팅", messageTime: serverTime(18, 6) }], {
        chatTimestampEnabled: true,
    });
    installMutableClock(vodDom);
    loadChatTimestamp(vodDom);

    assert.equal(vodDom.window.document.querySelectorAll("[data-bcmt-time]").length, 0);
    assert.equal(vodDom.window.document.querySelectorAll("[data-bcmt-source-time]").length, 0);
    closePageDom(vodDom);
});

test("VOD timestamps use original message times, never player offsets or the current clock", (t) => {
    const originalTime = 1789450754114;
    const dom = createVodPageDom([
        { chatId: "recorded", messageTime: originalTime },
        { chatId: "offset-only", messageTime: 60114 },
        { chatId: "missing" },
        { chatId: "string", messageTime: String(originalTime) },
        { chatId: "future", messageTime: Date.now() + 86400000 },
    ]);
    t.after(() => closePageDom(dom));
    for (const row of dom.window.document.querySelectorAll("._item_189hq_85")) {
        const message = row[REACT_PROPS_KEY]?.children.props.chatMessage;
        if (message) message.playerMessageTime = 60114;
    }
    loadChatTimestamp(dom);

    const message = dom.window.document.querySelector('[data-chat-id="recorded"] [data-bcmt-time]');
    const date = new Date(originalTime);
    const expectedTime = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    assert.equal(message?.dataset.bcmtTime, expectedTime);
    assert.equal(message?.getAttribute("data-bcmt-source-time"), String(originalTime));
    assert.equal(dom.window.document.querySelectorAll("[data-bcmt-time]").length, 1);
    assert.equal(dom.window.document.querySelectorAll("[data-bcmt-source-time]").length, 1);
});

test("the VOD option defaults off and toggles immediately while live timestamps stay enabled", async (t) => {
    const dom = createVodPageDom([{ chatId: "recorded", messageTime: serverTime(18, 4) }], {
        chatTimestampEnabled: true,
    });
    t.after(() => closePageDom(dom));
    installMutableClock(dom);
    loadChatTimestamp(dom);
    const document = dom.window.document;
    const message = document.querySelector("[class*='chatting_message']");
    assert.equal(dom.window.CheeseSpannerSettings.DEFAULT_OPTIONS.vodChatTimestampEnabled, false);
    assert.ok(dom.window.CheeseSpannerSettings.FEATURE_KEYS.includes("vodChatTimestampEnabled"));
    assert.equal(message.hasAttribute("data-bcmt-time"), false);

    dom.window.chrome.testState.setSync({ vodChatTimestampEnabled: true });
    assert.equal(message.dataset.bcmtTime, "18:04");
    dom.window.chrome.testState.setSync({ vodChatTimestampEnabled: false });
    assert.equal(document.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
    let sourceRequests = 0;
    document.addEventListener(SOURCE_REQUEST_EVENT, () => sourceRequests++, true);
    message.querySelector("span[class*='_text_']").textContent = "꺼진 동안 갱신";
    // Deliver the queued mutation batch before asserting the disabled observer stays quiet.
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
    assert.equal(sourceRequests, 0);
    dom.window.chrome.testState.setSync({ vodChatTimestampEnabled: true });
    assert.equal(message.dataset.bcmtTime, "18:04");
    assert.equal(sourceRequests, 1);
    dom.window.chrome.testState.setSync({ chatTimestampEnabled: false, vodChatTimestampEnabled: false });
    assert.equal(document.getElementById("cheese-spanner-chat-timestamp-style"), null);

    const optionsDom = new JSDOM(readRepoFile("options.html"));
    t.after(() => optionsDom.window.close());
    const input = optionsDom.window.document.querySelector('[data-option="vodChatTimestampEnabled"]');
    assert.match(input.closest("label").textContent, /다시보기 채팅 타임스탬프 표시/);
    assert.equal(input.hasAttribute("data-depends-on"), false);
    assert.match(
        optionsDom.window.document.getElementById(input.getAttribute("aria-describedby")).textContent,
        /작성 시각/
    );
});

test("VOD append and row reuse update only the affected row and clear invalid replacement times", async (t) => {
    const dom = createVodPageDom(
        Array.from({ length: 30 }, (_, i) => ({ chatId: `old-${i}`, messageTime: serverTime(17, i) }))
    );
    t.after(() => closePageDom(dom));
    installMutableClock(dom);
    loadChatTimestamp(dom);
    let requests = 0;
    dom.window.document.addEventListener(SOURCE_REQUEST_EVENT, () => requests++, true);
    const list = dom.window.document.querySelector("._list_189hq_70");
    const row = createChatRow(dom, { chatId: "new", messageTime: serverTime(18, 1) });
    const holder = dom.window.document.createElement("aside");
    holder.append(row);
    useVodChatMarkup(holder);
    list.prepend(row);
    const message = row.querySelector("[class*='chatting_message']");
    await waitForCondition(() => message.dataset.bcmtTime === "18:01");
    assert.equal(requests, 1);

    replaceReactMessage(row, serverTime(18, 2));
    row.setAttribute("data-chat-id", "reused");
    row.querySelector("._text_w9pvh_1").textContent = "탐색 후 채팅";
    await waitForCondition(() => message.dataset.bcmtTime === "18:02");
    assert.equal(requests, 2);
    replaceReactMessage(row, undefined);
    row.setAttribute("data-chat-id", "missing-time");
    await waitForCondition(() => !message.hasAttribute("data-bcmt-time"));
    assert.equal(message.hasAttribute("data-bcmt-source-time"), false);
    assert.equal(requests, 3);
});

test("VOD remount, SPA video changes, and return from live preserve the independent route options", async (t) => {
    const dom = createVodPageDom([{ chatId: "old-video", messageTime: serverTime(18, 1) }]);
    t.after(() => closePageDom(dom));
    installMutableClock(dom);
    loadChatTimestamp(dom);
    const document = dom.window.document;
    const navigate = (path) => {
        dom.window.history.pushState({}, "", path);
        dom.window.dispatchEvent(new dom.window.CustomEvent("cheese-spanner:routechange"));
    };
    const remountedLog = document.querySelector("[role='log']").cloneNode(false);
    const newRow = createChatRow(dom, { chatId: "remounted", messageTime: serverTime(18, 2) });
    remountedLog.append(newRow);
    document.querySelector("[role='log']").replaceWith(remountedLog);
    useVodChatMarkup(document.querySelector("aside"));
    const message = newRow.querySelector("[class*='chatting_message']");
    await waitForCondition(() => message.dataset.bcmtTime === "18:02");

    navigate("/video/15195591");
    replaceReactMessage(newRow, serverTime(18, 3));
    newRow.setAttribute("data-chat-id", "next-video");
    await waitForCondition(() => message.dataset.bcmtTime === "18:03");
    navigate("/live/test-channel");
    document.querySelector("aside").id = "aside-chatting";
    await waitForCondition(() => !message.hasAttribute("data-bcmt-time"));
    assert.equal(message.hasAttribute("data-bcmt-source-time"), false);
    dom.window.chrome.testState.setSync({ chatTimestampEnabled: true });
    assert.equal(message.dataset.bcmtTime, "18:03");

    navigate("/");
    await waitForCondition(() => !message.hasAttribute("data-bcmt-time"));
    document.querySelector("aside").id = "vod-aside";
    navigate("/video/15210930");
    await waitForCondition(() => message.dataset.bcmtTime === "18:03");
    dom.window.chrome.testState.setSync({ chatTimestampEnabled: false });
    assert.equal(message.dataset.bcmtTime, "18:03");
});

test("moderator collection backfills server timestamps and follows timestamp option changes", async (t) => {
    const dom = createPageDom(
        [
            {
                chatId: "manager-time",
                nickname: "시간지기",
                text: "서버 시각 안내",
                messageTime: serverTime(18, 7),
                roleBadgeAlt: "채팅 운영자",
            },
        ],
        {
            sync: {
                chatTimestampEnabled: true,
                chatToolsShowBlindEnabled: false,
                chatToolsModeratorBoxEnabled: true,
            },
        }
    );
    t.after(() => {
        dom.window.chrome.testState.setSync({
            chatTimestampEnabled: false,
            chatToolsShowBlindEnabled: false,
            chatToolsModeratorBoxEnabled: false,
        });
        closePageDom(dom);
    });
    installMutableClock(dom);
    // Collection uses the same complete native identity and current body as the MAIN bridge.
    const sourceRow = dom.window.document.querySelector('[data-chat-id="manager-time"]');
    Object.assign(sourceRow[REACT_PROPS_KEY].children.props.chatMessage, {
        key: "manager-time",
        user: "manager-time-user",
        status: "NORMAL",
        originalContent: "서버 시각 안내",
        profile: {
            userIdHash: "manager-time-user",
            nickname: "시간지기",
            userRoleCode: "streaming_chat_manager",
            verifiedMarkType: null,
        },
    });

    evalRepoScript(dom, "features", "chatTimestampPage.js");
    evalRepoScript(dom, "shared", "settings.js");
    for (const file of dataScripts) evalRepoScript(dom, ...file.split("/"));
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "features", "chatTools", "parser.js");
    evalRepoScript(dom, "features", "chatTools", "messageStore.js");
    evalRepoScript(dom, "features", "chatTools", "panel.js");
    evalRepoScript(dom, "features", "chatTools.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));

    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-row"));
    assert.equal(dom.window.document.querySelector(".bcct-moderator-row__time"), null);

    evalRepoScript(dom, "features", "chatTimestamp.js");
    await waitForCondition(
        () => dom.window.document.querySelector(".bcct-moderator-row__time")?.textContent === "18:07"
    );

    dom.window.chrome.testState.setSync({ chatTimestampEnabled: false });
    await waitForCondition(() => !dom.window.document.querySelector(".bcct-moderator-row__time"));
    assert.equal(dom.window.document.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);

    dom.window.chrome.testState.setSync({ chatTimestampEnabled: true });
    await waitForCondition(
        () => dom.window.document.querySelector(".bcct-moderator-row__time")?.textContent === "18:07"
    );
});

test("virtual moderator row reuse keeps each collected message server timestamp", async (t) => {
    const dom = createPageDom(
        [
            {
                chatId: "manager-a",
                reuseSignal: "1",
                nickname: "첫 운영자",
                text: "첫 안내",
                messageTime: serverTime(18, 7),
                roleBadgeAlt: "채팅 운영자",
            },
        ],
        {
            sync: {
                chatTimestampEnabled: true,
                chatToolsShowBlindEnabled: false,
                chatToolsModeratorBoxEnabled: true,
            },
        }
    );
    t.after(() => {
        dom.window.chrome.testState.setSync({
            chatTimestampEnabled: false,
            chatToolsShowBlindEnabled: false,
            chatToolsModeratorBoxEnabled: false,
        });
        closePageDom(dom);
    });
    installMutableClock(dom);
    // Both generations retain their own complete MAIN message and server time.
    const sourceRow = dom.window.document.querySelector('[data-chat-id="manager-a"]');
    Object.assign(sourceRow[REACT_PROPS_KEY].children.props.chatMessage, {
        key: "manager-a",
        user: "manager-a-user",
        status: "NORMAL",
        originalContent: "첫 안내",
        profile: {
            userIdHash: "manager-a-user",
            nickname: "첫 운영자",
            userRoleCode: "streaming_chat_manager",
            verifiedMarkType: null,
        },
    });

    evalRepoScript(dom, "features", "chatTimestampPage.js");
    evalRepoScript(dom, "shared", "settings.js");
    for (const file of dataScripts) evalRepoScript(dom, ...file.split("/"));
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "features", "chatTools", "parser.js");
    evalRepoScript(dom, "features", "chatTools", "messageStore.js");
    evalRepoScript(dom, "features", "chatTools", "panel.js");
    evalRepoScript(dom, "features", "chatTools.js");
    evalRepoScript(dom, "features", "chatTimestamp.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));

    await waitForCondition(
        () => dom.window.document.querySelector(".bcct-moderator-row__time")?.textContent === "18:07"
    );

    replaceReactMessage(sourceRow, serverTime(18, 9));
    Object.assign(sourceRow[REACT_PROPS_KEY].children.props.chatMessage, {
        key: "manager-b",
        user: "manager-b-user",
        status: "NORMAL",
        originalContent: "다음 안내",
        profile: {
            userIdHash: "manager-b-user",
            nickname: "다음 운영자",
            userRoleCode: "streaming_chat_manager",
            verifiedMarkType: null,
        },
    });
    sourceRow.setAttribute("data-chat-id", "manager-b");
    sourceRow.setAttribute("data-virtual-index", "2");
    sourceRow.querySelector("._nickname_o04z9_57").textContent = "다음 운영자";
    sourceRow.querySelector("._text_1vemp_1").textContent = "다음 안내";

    await waitForCondition(
        () =>
            dom.window.document.querySelectorAll(".bcct-moderator-row").length === 2 &&
            dom.window.document.querySelectorAll(".bcct-moderator-row__time")[1]?.textContent === "18:09"
    );
    assert.deepEqual(
        Array.from(dom.window.document.querySelectorAll(".bcct-moderator-row__time"), (node) => node.textContent),
        ["18:07", "18:09"]
    );
});

test("the isolated side keeps a server time ahead of a slow device clock and rejects only values over 12 hours ahead", () => {
    const deviceNow = new Date(2026, 6, 10, 20, 0, 0);
    const accepted = [
        { chatId: "six-minutes", messageTime: serverTime(20, 6) },
        { chatId: "nine-hours", messageTime: new Date(2026, 6, 11, 5, 0).getTime() },
    ];
    const rejected = { chatId: "thirteen-hours", messageTime: new Date(2026, 6, 11, 9, 0).getTime() };
    const dom = createPageDom([...accepted, rejected].map(({ chatId }) => ({ chatId })));
    installMutableClock(dom, deviceNow);
    // MAIN 브리지 없이 isolated 쪽의 범위 검사만 확인해요. 브리지가 남긴 속성을 미리 둬요.
    for (const { chatId, messageTime } of [...accepted, rejected]) {
        const message = dom.window.document.querySelector(`[data-chat-id="${chatId}"] ._chatting_message_1vemp_21`);
        message.setAttribute("data-bcmt-source-time", String(messageTime));
    }
    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "features", "chatTimestamp.js");

    const shown = (chatId) =>
        dom.window.document.querySelector(`[data-chat-id="${chatId}"] [data-bcmt-time]`)?.dataset.bcmtTime || "";
    assert.equal(shown("six-minutes"), "20:06");
    assert.equal(shown("nine-hours"), "05:00");
    assert.equal(shown("thirteen-hours"), "");
    closePageDom(dom);
});

test("a device clock behind the server still shows live server times through the MAIN bridge", () => {
    const dom = createPageDom([
        { chatId: "six-minutes", text: "6분 앞", messageTime: serverTime(20, 6) },
        { chatId: "nine-hours", text: "9시간 앞", messageTime: new Date(2026, 6, 11, 5, 0).getTime() },
        { chatId: "thirteen-hours", text: "13시간 앞", messageTime: new Date(2026, 6, 11, 9, 0).getTime() },
    ]);
    // 기기 시계가 서버보다 늦은 PC예요. 서버 작성 시각은 기기 시각보다 앞서 보여요.
    installMutableClock(dom, new Date(2026, 6, 10, 20, 0, 0));
    loadChatTimestamp(dom);

    const shown = (chatId) =>
        dom.window.document.querySelector(`[data-chat-id="${chatId}"] [data-bcmt-time]`)?.dataset.bcmtTime || "";
    assert.equal(shown("six-minutes"), "20:06");
    assert.equal(shown("nine-hours"), "05:00");
    assert.equal(shown("thirteen-hours"), "", "values more than 12 hours ahead stay rejected");
    closePageDom(dom);
});
