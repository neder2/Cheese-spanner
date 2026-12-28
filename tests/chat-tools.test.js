const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const repoRoot = path.join(__dirname, "..");
const MODERATOR_CACHE_STORAGE_KEY = "betterChzzkChatToolsModeratorCache";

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
        remove(keys, callback) {
            for (const key of Array.isArray(keys) ? keys : [keys]) {
                delete data[key];
            }
            setTimeout(() => callback?.(), 0);
        },
    };
}

function createFakeChrome(sync = {}, local = {}) {
    const syncArea = createStorageArea(sync);
    const localArea = createStorageArea(local);
    const storageChangeListeners = [];

    return {
        runtime: {},
        storage: {
            sync: syncArea,
            local: localArea,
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
            local: localArea.data,
            storageChangeListeners,
        },
    };
}

function createPageDom(rows, sync = {}, local = {}) {
    const chrome = createFakeChrome(
        {
            chatToolsShowBlindEnabled: true,
            chatToolsModeratorBoxEnabled: true,
            ...sync,
        },
        local
    );
    const dom = new JSDOM(
        [
            "<!doctype html>",
            "<body>",
            '<aside class="live_chatting_area">',
            '<div class="chat-header">',
            '<button class="chat-collapse" type="button" aria-label="채팅 접기">접기</button>',
            "<strong>채팅</strong>",
            '<button class="chat-more" type="button" aria-label="더보기">⋮</button>',
            "</div>",
            '<div class="chat-list" role="log">',
            rows,
            "</div>",
            "</aside>",
            "</body>",
        ].join(""),
        {
            url: "https://chzzk.naver.com/live/test-channel",
            runScripts: "outside-only",
            pretendToBeVisual: true,
        }
    );

    dom.window.chrome = chrome;
    dom.window.fetch = async () => {
        throw new Error("chat tools must not fetch messages");
    };

    return { chrome, dom };
}

function evalRepoScript(dom, ...parts) {
    dom.window.eval(readRepoFile(...parts));
}

function loadChatTools(dom, { onParse, onVisibleText } = {}) {
    evalRepoScript(dom, "shared", "settings.js");
    for (const file of dataScripts) evalRepoScript(dom, ...file.split("/"));
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "features", "chatTools", "parser.js");
    if (onParse || onVisibleText) {
        const namespace = dom.window.CheeseSpanner.chatTools;
        const parser = namespace.parser;
        namespace.parser = {
            ...parser,
            hasVisibleText(element, context) {
                onVisibleText?.(element);
                return parser.hasVisibleText(element, context);
            },
            getVisibleText(element, context) {
                onVisibleText?.(element);
                return parser.getVisibleText(element, context);
            },
            parseChatRow(row) {
                onParse?.(row);
                return parser.parseChatRow(row);
            },
        };
    }
    evalRepoScript(dom, "features", "chatTools", "messageStore.js");
    evalRepoScript(dom, "features", "chatTools", "panel.js");
    evalRepoScript(dom, "features", "chatTools.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
}

function closeChatToolsDom(dom) {
    for (const listener of dom.window.chrome?.testState?.storageChangeListeners || []) {
        listener(
            {
                chatToolsShowBlindEnabled: { oldValue: true, newValue: false },
                chatToolsModeratorBoxEnabled: { oldValue: true, newValue: false },
            },
            "sync"
        );
    }
    dom.window.close();
}

function waitForCondition(predicate, { timeoutMs = 1500, intervalMs = 20 } = {}) {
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

function moderatorRows(document) {
    return Array.from(document.querySelectorAll(".bcct-moderator-row"));
}

function openModeratorPanel(document) {
    const trigger = document.querySelector(".bcct-moderator-trigger");
    trigger?.click();
    return trigger;
}

function authorButtons(document) {
    return Array.from(document.querySelectorAll(".bcct-moderator-author"));
}

function authorButton(document, name) {
    return authorButtons(document).find((button) => button.firstElementChild.textContent === name);
}

function unreadCount(document) {
    return Number(document.querySelector(".bcct-moderator-trigger__count")?.textContent || 0);
}

function activityChat(id, nickname = "안내 담당", text = id) {
    return realChzzkChatRow({
        chatId: id,
        nickname,
        text,
        badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
        nicknameColor: "",
    });
}

test("late native streamer marks collect once through the observer and render their role", async (t) => {
    const { dom } = createPageDom(
        realChzzkChatRow({ chatId: "visitor", nickname: "방문 스트리머", text: "안녕하세요" })
    );
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    assert.equal(moderatorRows(document).length, 0);
    const author = document.querySelector("button._nickname_1vemp_37");
    author.insertAdjacentHTML(
        "beforeend",
        '<i class="_icon_8bw0p_17 _mark_8bw0p_75 _is_challenger_8bw0p_78"><span class="blind">인증 마크</span></i>'
    );
    await waitForCondition(() => moderatorRows(document).length === 1);
    assert.match(moderatorRows(document)[0].textContent, /챌린저 스트리머/);
    assert.equal(unreadCount(document), 1);
    assert.equal(authorButton(document, "방문 스트리머").firstElementChild.textContent, "방문 스트리머");
    const original = document.querySelector('[data-chat-id="visitor"]');
    const replacement = original.cloneNode(true);
    replacement.removeAttribute("data-bcct-moderator-highlight");
    original.replaceWith(replacement);
    await waitForCondition(() => replacement.hasAttribute("data-bcct-moderator-highlight"));
    assert.equal(moderatorRows(document).length, 1, "remounting the same message does not add an unread duplicate");
    assert.equal(unreadCount(document), 1);
});

for (const family of ["8bw0p", "1pcsq"]) {
    const suffixes =
        family === "8bw0p"
            ? { mark: 75, partner: 75, challenger: 78, official: 81 }
            : { mark: 81, partner: 81, challenger: 84, official: 87 };
    for (const grade of ["partner", "challenger"]) {
        for (const initialGrade of ["", "official"]) {
            test(`class-only ${family} ${initialGrade || "empty"} to ${grade} mark collects through the observer`, async (t) => {
                const markClass = `_mark_${family}_${suffixes.mark}`;
                const initialClass = `${markClass} ${initialGrade ? `_is_${initialGrade}_${family}_${suffixes[initialGrade]}` : ""}`;
                const { dom } = createPageDom(
                    realChzzkChatRow({
                        chatId: "late-mark",
                        nickname: "방문자",
                        text: "안녕하세요",
                        badgeImg: `<i class="${initialClass}"><span class="blind">인증 마크</span></i>`,
                    }),
                    { chatKeywordFilterEnabled: Boolean(initialGrade), chatKeywordFilterWords: [] }
                );
                t.after(() => closeChatToolsDom(dom));
                const document = dom.window.document;
                loadChatTools(dom);
                await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
                assert.equal(moderatorRows(document).length, 0);
                const row = document.querySelector('[data-chat-id="late-mark"]');
                const mark = row.querySelector("i");
                mark.className = `${markClass} _is_${grade}_${family}_${suffixes[grade]}`;
                assert.equal(dom.window.CheeseSpanner.chatTools.parser.parseChatRow(row).role, grade);
                await waitForCondition(() => moderatorRows(document).length === 1);
                assert.match(moderatorRows(document)[0].textContent, grade === "partner" ? /파트너/ : /챌린저/);
                assert.equal(unreadCount(document), 1);
                mark.classList.add("decoration");
                // More than two chat sync windows: a decoration change must not add a duplicate.
                await new Promise((resolve) => setTimeout(resolve, 300));
                assert.equal(moderatorRows(document).length, 1);
                assert.equal(unreadCount(document), 1);
            });
        }
    }
}

test("class-only verified marks still exclude body, popup, official and unsupported marks", async (t) => {
    const placeholder = '<i class="_mark_1pcsq_81"><span class="blind">인증 마크</span></i>';
    const { dom } = createPageDom(
        realChzzkChatRow({ chatId: "body-mark", nickname: "방문자", text: `안녕하세요${placeholder}` }) +
            realChzzkChatRow({
                chatId: "popup-mark",
                nickname: "방문자",
                text: "안녕하세요",
                badgeImg: `<div role="dialog">${placeholder}</div>`,
            }) +
            realChzzkChatRow({
                chatId: "official-mark",
                nickname: "방문자",
                text: "안녕하세요",
                badgeImg: placeholder,
            }) +
            realChzzkChatRow({ chatId: "unknown-mark", nickname: "방문자", text: "안녕하세요", badgeImg: placeholder }),
        { chatKeywordFilterEnabled: false }
    );
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    const cases = [
        ["body-mark", "_mark_1pcsq_81 _is_partner_1pcsq_81"],
        ["popup-mark", "_mark_1pcsq_81 _is_challenger_1pcsq_84"],
        ["official-mark", "_mark_1pcsq_81 _is_official_1pcsq_87"],
        ["unknown-mark", "_mark_unknown_81 _is_partner_unknown_81"],
    ];
    for (const [id, className] of cases) {
        const row = document.querySelector(`[data-chat-id="${id}"]`);
        row.querySelector("i").className = className;
        assert.equal(dom.window.CheeseSpanner.chatTools.parser.parseChatRow(row).role, "", id);
    }
    // Wait beyond the observer's throttled scan; none of these marks belongs to a collectible author.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(moderatorRows(document).length, 0);
    assert.equal(unreadCount(document), 0);
});

// jsdom에는 레이아웃이 없으므로 메시지 한 행이 보이는 목록과 그 안의 구분선을 모델링한다.
function installModeratorViewport(dom) {
    const document = dom.window.document;
    const list = document.querySelector(".bcct-moderator-box__list");
    const heightOf = (item) => (item.matches('[role="separator"]') ? 16 : 40);
    function topOf(item) {
        let top = 0;
        for (const child of list.children) {
            if (child === item) break;
            if (!child.hidden) top += heightOf(child);
        }
        return top;
    }
    let scrollTop = 0;
    Object.defineProperties(list, {
        scrollHeight: { configurable: true, get: () => topOf(null) },
        clientHeight: { configurable: true, get: () => 40 },
        scrollTop: {
            configurable: true,
            get: () => scrollTop,
            set: (value) => {
                scrollTop = Math.max(0, Math.min(value, list.scrollHeight - list.clientHeight));
            },
        },
    });
    const originalRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
        if (this === list) return { top: 100, bottom: 140, left: 10, right: 330, width: 320, height: 40 };
        if (this.parentElement === list) {
            const height = this.hidden ? 0 : heightOf(this);
            const top = 100 + topOf(this) - scrollTop;
            return { top, bottom: top + height, left: 10, right: 330, width: 320, height };
        }
        return originalRect.call(this);
    };
    return list;
}

test("reopening starts at the oldest unread message and keeps that divider in place while reading", async (t) => {
    const { dom } = createPageDom(activityChat("already-read"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const list = installModeratorViewport(dom);
    const trigger = openModeratorPanel(document);
    await waitForCondition(() => unreadCount(document) === 0);
    trigger.click();
    const source = document.querySelector(".chat-list");
    source.insertAdjacentHTML("beforeend", activityChat("first-new") + activityChat("second-new"));
    await waitForCondition(() => unreadCount(document) === 2);
    trigger.click();
    const divider = list.querySelector('[role="separator"]');
    assert.ok(divider);
    assert.equal(divider.textContent, "새 메시지");
    assert.equal(divider.getAttribute("aria-label"), "새 메시지");
    assert.equal(divider.nextElementSibling, moderatorRows(document)[1]);
    assert.equal(divider.getBoundingClientRect().top, list.getBoundingClientRect().top);
    await waitForCondition(() => unreadCount(document) === 1);
    assert.equal(divider.nextElementSibling.dataset.unread, "0", "reading the first new row keeps the divider");

    // A new arrival while near (but not at) the bottom must not skip the next unread row.
    list.scrollTop += 20;
    list.dispatchEvent(new dom.window.Event("scroll"));
    const readingPosition = list.scrollTop;
    source.insertAdjacentHTML("beforeend", activityChat("third-new"));
    await waitForCondition(() => moderatorRows(document).length === 4);
    await new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
    assert.equal(list.scrollTop, readingPosition);
    assert.equal(unreadCount(document), 2);
    assert.equal(list.querySelectorAll('[role="separator"]').length, 1);
    assert.equal(divider.nextElementSibling, moderatorRows(document)[1]);

    trigger.click();
    trigger.click();
    await waitForCondition(() => unreadCount(document) === 1);
    assert.equal(list.querySelector('[role="separator"]').nextElementSibling, moderatorRows(document)[2]);
    assert.equal(list.scrollTop, 80);
    document.querySelector(".bcct-moderator-bottom").click();
    await waitForCondition(() => unreadCount(document) === 0);
    trigger.click();
    trigger.click();
    assert.equal(list.querySelector('[role="separator"]'), null);
    assert.equal(list.scrollTop, list.scrollHeight - list.clientHeight);
});

test("a panel opened before the first collection starts with the oldest message in that batch", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    const list = installModeratorViewport(dom);
    openModeratorPanel(document);
    assert.equal(list.querySelector('[role="separator"]'), null);
    document.querySelector(".chat-list").insertAdjacentHTML("beforeend", activityChat("first") + activityChat("last"));
    await waitForCondition(() => unreadCount(document) === 1 && moderatorRows(document).length === 2);
    const [first, last] = moderatorRows(document);
    assert.equal(list.querySelector('[role="separator"]').nextElementSibling, first);
    assert.equal(first.dataset.unread, "0");
    assert.equal(last.dataset.unread, "1");
    assert.equal(list.scrollTop, 0);
});

test("a short chat popup keeps author filters scrollable and does not acknowledge a sliver of a message", async (t) => {
    const { dom } = createPageDom(activityChat("compact", "첫 운영자") + activityChat("next", "둘째 운영자"));
    t.after(() => closeChatToolsDom(dom));
    const { window } = dom;
    const { document } = window;
    window.history.replaceState(null, "", "/live/" + "a".repeat(32) + "/chat");
    window.innerHeight = 240;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 2);
    const box = document.querySelector(".bcct-moderator-box");
    const list = box.querySelector(".bcct-moderator-box__list");
    const first = moderatorRows(document)[0];
    const rect = (top, height) => ({ top, bottom: top + height, height, left: 0, right: 260, width: 260 });
    list.getBoundingClientRect = () => rect(229, 100);
    first.getBoundingClientRect = () => rect(229, 61);
    openModeratorPanel(document);
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    assert.equal(unreadCount(document), 2, "only 11px of the list is inside the window");
    assert.equal(box.hasAttribute("data-bcct-compact"), true);
    assert.equal(window.getComputedStyle(box.querySelector(".bcct-moderator-authors")).overflow, "auto");
    window.innerHeight = 780;
    window.dispatchEvent(new window.Event("resize"));
    await waitForCondition(() => unreadCount(document) === 1);
    assert.equal(box.hasAttribute("data-bcct-compact"), false);
    assert.equal(first.dataset.unread, "0");
});

test("identified authors show unread counts and only visible filtered messages are acknowledged", async (t) => {
    const { dom } = createPageDom(
        activityChat("a1", "첫 운영자") +
            activityChat("b1", "둘째 운영자") +
            activityChat("a2", "첫 운영자") +
            activityChat("a3", "첫 운영자")
    );
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 4);
    assert.deepEqual(
        authorButtons(document).map((button) => button.firstElementChild.textContent),
        ["전체", "첫 운영자", "둘째 운영자"]
    );
    assert.equal(unreadCount(document), 4);
    assert.equal(document.querySelector(".bcct-moderator-trigger").dataset.unread, "1");
    const list = installModeratorViewport(dom);
    openModeratorPanel(document);
    await waitForCondition(() => unreadCount(document) === 3);
    assert.match(authorButton(document, "첫 운영자").getAttribute("aria-label"), /미확인 2개/);
    assert.match(authorButton(document, "둘째 운영자").getAttribute("aria-label"), /미확인 1개/);

    authorButton(document, "첫 운영자").click();
    await waitForCondition(() => unreadCount(document) === 2);
    assert.equal(moderatorRows(document).filter((row) => !row.hidden).length, 3);
    assert.equal(list.querySelector('[role="separator"]').nextElementSibling, moderatorRows(document)[2]);
    assert.equal(list.scrollTop, 40, "the first unread row of this author starts the filtered view");
    list.scrollTop = list.scrollHeight;
    list.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => unreadCount(document) === 1);
    assert.match(authorButton(document, "둘째 운영자").getAttribute("aria-label"), /미확인 1개/);
    authorButton(document, "둘째 운영자").click();
    await waitForCondition(() => unreadCount(document) === 0);
    assert.equal(document.querySelector(".bcct-moderator-trigger__count").dataset.empty, "1");
    assert.equal(document.querySelector(".bcct-moderator-trigger").dataset.unread, "0");
    assert.equal(document.querySelector(".bcct-moderator-box__count").textContent, "4");

    authorButton(document, "첫 운영자").click();
    document.querySelector(".chat-list").insertAdjacentHTML("beforeend", activityChat("b2", "둘째 운영자"));
    await waitForCondition(() => moderatorRows(document).length === 5);
    await new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
    assert.equal(unreadCount(document), 1, "a hidden author's new message stays unread while the panel is open");
    assert.match(authorButton(document, "둘째 운영자").getAttribute("aria-label"), /미확인 1개/);
    authorButton(document, "둘째 운영자").click();
    await waitForCondition(() => unreadCount(document) === 0);
});

test("bottom chevron appears only above the bottom and does not acknowledge unseen messages", async (t) => {
    const { dom } = createPageDom(activityChat("top") + activityChat("middle") + activityChat("bottom", "다른 운영자"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 3);
    const list = installModeratorViewport(dom);
    const button = document.querySelector(".bcct-moderator-bottom");
    assert.equal(button.hidden, true);
    assert.equal(button.textContent, "");
    assert.equal(button.getAttribute("aria-label"), "맨 아래로");
    assert.ok(button.querySelector("svg path"));
    openModeratorPanel(document);
    await waitForCondition(() => unreadCount(document) === 2);
    assert.equal(list.scrollTop, 0);
    assert.equal(button.hidden, false);
    button.click();
    assert.equal(list.scrollTop, list.scrollHeight - list.clientHeight);
    assert.equal(button.hidden, true);
    await waitForCondition(() => unreadCount(document) === 1);
    assert.equal(
        moderatorRows(document)[1].dataset.unread,
        "1",
        "jumping past the middle message must not mark it read"
    );
    list.scrollTop = 40;
    list.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => unreadCount(document) === 0);
    assert.equal(button.hidden, false, "the button depends on scroll position, not unread count");
    authorButton(document, "다른 운영자").click();
    assert.equal(button.hidden, true, "a filter with no overflow needs no bottom button");
    authorButton(document, "전체").click();
    list.scrollTop = 0;
    list.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => !button.hidden);
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 200 });
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    await waitForCondition(() => button.hidden);
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 40 });
    list.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => !button.hidden);
    openModeratorPanel(document);
    assert.equal(button.hidden, true, "closing the panel hides the control immediately");
});

test("hidden tabs and closed panels retain alerts; duplicate rows and remounts do not restore read alerts", async (t) => {
    const { dom } = createPageDom(activityChat("read-once"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    installModeratorViewport(dom);
    let visibility = "hidden";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    openModeratorPanel(document);
    await new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
    assert.equal(unreadCount(document), 1);
    visibility = "visible";
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await waitForCondition(() => unreadCount(document) === 0);
    openModeratorPanel(document);
    const source = document.querySelector('[data-chat-id="read-once"]');
    source.querySelector("[class*='_nickname_o']").style.color = "rgb(100, 150, 200)";
    source.after(source.cloneNode(true));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(moderatorRows(document).length, 1);
    assert.equal(unreadCount(document), 0);
    const oldList = document.querySelector(".chat-list");
    oldList.replaceWith(oldList.cloneNode(true));
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(unreadCount(document), 0);
    document.querySelector(".chat-list").insertAdjacentHTML("beforeend", activityChat("unread-later"));
    await waitForCondition(() => unreadCount(document) === 1);
});

test("scrolling an ancestor into view acknowledges the open moderator panel", async (t) => {
    const { dom } = createPageDom(activityChat("ancestor-scroll"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    installModeratorViewport(dom);
    const viewportRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
    let offset = dom.window.innerHeight;
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
        const rect = viewportRect.call(this);
        return { ...rect, top: rect.top + offset, bottom: rect.bottom + offset };
    };
    openModeratorPanel(document);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
    assert.equal(unreadCount(document), 1, "the panel is below the viewport");

    offset = 0;
    document.querySelector("aside").dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => unreadCount(document) === 0);
    assert.match(authorButton(document, "안내 담당").getAttribute("aria-label"), /미확인 0개/);
    assert.equal(document.querySelector('[role="status"]').textContent, "새 채팅 없음");
});

test("capacity trimming removes expired authors and alerts, retaining selection in surviving rows", async (t) => {
    const { dom } = createPageDom(
        activityChat("old-author", "오래된 운영자") +
            Array.from({ length: 19 }, (_, index) => activityChat(`kept-${index}`)).join(""),
        { chatToolsMaxModeratorMessages: 20 }
    );
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 20);
    openModeratorPanel(document);
    const divider = document.querySelector('.bcct-moderator-box__list [role="separator"]');
    assert.equal(divider.nextElementSibling, moderatorRows(document)[0]);
    const kept = moderatorRows(document)[10];
    const range = document.createRange();
    range.selectNodeContents(kept.querySelector(".bcct-moderator-row__text"));
    dom.window.getSelection().addRange(range);
    document.querySelector(".chat-list").insertAdjacentHTML("beforeend", activityChat("new", "새 운영자"));
    await waitForCondition(() => authorButton(document, "새 운영자"));
    assert.equal(authorButton(document, "오래된 운영자"), undefined);
    assert.equal(unreadCount(document), 20);
    assert.equal(moderatorRows(document)[9], kept);
    assert.equal(
        divider.nextElementSibling,
        moderatorRows(document)[0],
        "the oldest surviving unread owns the divider"
    );
    assert.equal(dom.window.getSelection().toString(), "kept-9");
    authorButton(document, "새 운영자").click();
    document
        .querySelector(".chat-list")
        .insertAdjacentHTML(
            "beforeend",
            Array.from({ length: 20 }, (_, index) => activityChat(`replacement-${index}`)).join("")
        );
    await waitForCondition(() => !authorButton(document, "새 운영자"));
    assert.equal(authorButton(document, "전체").getAttribute("aria-pressed"), "true");
    assert.equal(moderatorRows(document).filter((row) => !row.hidden).length, 20);
    assert.equal(divider.nextElementSibling, moderatorRows(document)[0]);
});

test("copy selection survives appearance updates and clicking collected rows never scrolls original chat", async (t) => {
    const { dom } = createPageDom(activityChat("copy", "복사할 사용자", "드래그할 안내"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const collected = moderatorRows(document)[0];
    assert.equal(collected.getAttribute("role"), null);
    assert.equal(collected.hasAttribute("tabindex"), false);
    assert.equal(collected.title, "");
    const source = document.querySelector('[data-chat-id="copy"]');
    let scrolls = 0;
    source.scrollIntoView = () => scrolls++;
    const range = document.createRange();
    range.selectNodeContents(collected.querySelector(".bcct-moderator-row__text"));
    dom.window.getSelection().addRange(range);
    collected.click();
    assert.equal(scrolls, 0);
    source.querySelector("[class*='_nickname_o']").style.color = "rgb(100, 150, 200)";
    await waitForCondition(() => collected.querySelector(".bcct-moderator-row__author").style.color);
    assert.equal(dom.window.getSelection().toString(), "드래그할 안내");
    assert.equal(dom.window.getComputedStyle(collected).userSelect, "text");
    dom.window.getSelection().removeAllRanges();
    collected.click();
    for (const key of ["Enter", " "])
        collected.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true }));
    assert.equal(scrolls, 0);
});

test("late badge attributes and profile closure refresh identified authors", async (t) => {
    const { dom } = createPageDom(activityChat("late").replace('alt="채팅 운영자"', 'alt="구독자"'));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-box"));
    assert.equal(authorButtons(document).length, 1);
    const source = document.querySelector('[data-chat-id="late"]');
    source.querySelector("img").setAttribute("alt", "채팅 운영자");
    await waitForCondition(() => unreadCount(document) === 1);
    const next = source.cloneNode(true);
    next.setAttribute("data-chat-id", "profile-open");
    next.querySelector("button").setAttribute("aria-expanded", "true");
    source.after(next);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(unreadCount(document), 1);
    next.querySelector("button").setAttribute("aria-expanded", "false");
    await waitForCondition(() => unreadCount(document) === 2);
});

test("a moderator body hydrated through character data is collected after its badge", async (t) => {
    const { dom } = createPageDom(activityChat("late-body", "안내 담당", ""));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    const source = document.querySelector('[data-chat-id="late-body"]');
    const body = document.createTextNode("");
    source.querySelector("._text_1vemp_1").appendChild(body);
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    assert.equal(moderatorRows(document).length, 0);

    body.nodeValue = "뒤늦게 완성된 안내";
    await waitForCondition(() => moderatorRows(document).length === 1);
    assert.equal(moderatorRows(document)[0].querySelector(".bcct-moderator-row__text").textContent, body.nodeValue);
    assert.equal(unreadCount(document), 1);
});

test("activity UI is cleaned up on option disable and channel navigation", async (t) => {
    const { dom, chrome } = createPageDom(activityChat("first"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    evalRepoScript(dom, "features", "routeBridgePage.js");
    await waitForCondition(() => unreadCount(document) === 1);
    openModeratorPanel(document);
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsModeratorBoxEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await waitForCondition(() => !document.querySelector(".bcct-moderator-authors"));
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsModeratorBoxEnabled: { oldValue: false, newValue: true } }, "sync");
    }
    await waitForCondition(() => authorButton(document, "안내 담당"));
    document.querySelector(".chat-list").textContent = "";
    dom.window.history.pushState({}, "", "/live/next-channel");
    await waitForCondition(() => moderatorRows(document).length === 0 && authorButtons(document).length === 1);
    assert.equal(unreadCount(document), 0);
});

function managerChat(nickname, text, chatId = "") {
    return realChzzkChatRow({
        chatId,
        nickname,
        text,
        badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
    });
}

function collectedTexts(document) {
    return moderatorRows(document).map((row) => row.querySelector(".bcct-moderator-row__text")?.textContent);
}

test("immediate chat reads discover a newly added row once and reconsider the same node on later mutations", async (t) => {
    const { dom } = createPageDom("", { chatKeywordFilterEnabled: true, chatKeywordFilterWords: "보류" });
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    const list = document.querySelector(".chat-list");
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    // 초기화 때 이미 예약된 작업까지 마친 뒤 새 행의 예약만 포착한다.
    await new Promise((resolve) => dom.window.requestAnimationFrame(() => dom.window.requestAnimationFrame(resolve)));
    // 즉시 판정만 확인한다. 프레임 때는 직전 행의 데이터를 다시 신뢰할 수 없다.
    const frames = [];
    dom.window.requestAnimationFrame = (fn) => frames.push(fn);
    const template = document.createElement("div");
    template.innerHTML = realChzzkChatRow({ chatId: "first", nickname: "사용자", text: "보류" });
    const row = template.firstElementChild;
    const matches = row.matches.bind(row);
    const closest = row.closest.bind(row);
    let searches = 0;
    let lookups = 0;
    row.matches = (selector) => {
        if (selector.includes("[data-chat-id]")) searches++;
        return matches(selector);
    };
    row.closest = (selector) => {
        if (selector.includes("[data-chat-id]")) lookups++;
        return closest(selector);
    };
    list.append(row);
    await Promise.resolve();
    assert.equal(row.getAttribute("data-bcct-keyword-filtered"), "1");
    assert.equal(searches, 1);
    lookups = 0;
    row.classList.add("animated");
    row.style.opacity = "0.9";
    row.title = "수정";
    await Promise.resolve();
    assert.equal(lookups, 1);
    assert.equal(row.getAttribute("data-bcct-keyword-filtered"), "1");
    row.dataset.chatId = "second";
    row.querySelector('[class*="_text_"]').textContent = "두 번째 본문";
    await Promise.resolve();
    assert.equal(row.hasAttribute("data-bcct-keyword-filtered"), false);
    row.querySelector('[class*="_text_"]').textContent = "보류";
    await Promise.resolve();
    assert.equal(row.getAttribute("data-bcct-keyword-filtered"), "1");
    // 직전 실행 시각에 따라 제한 타이머 뒤의 프레임으로 합쳐질 수 있다.
    await waitForCondition(() => frames.length > 0);
    assert.equal(frames.length, 1);
});

test("a suspended animation frame retains only chat rows still in the log without losing detached notices", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    const list = document.querySelector(".chat-list");
    // Observe the controller's long-lived sets, not the temporary sets created by individual mutations.
    const queues = [];
    const NativeSet = dom.window.Set;
    dom.window.Set = class extends NativeSet {
        constructor(...args) {
            super(...args);
            queues.push(this);
        }
    };
    loadChatTools(dom);
    dom.window.Set = NativeSet;
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    const frames = [];
    const raf = dom.window.requestAnimationFrame;
    dom.window.requestAnimationFrame = (fn) => frames.push(fn);
    const movable = document.createElement("section");
    list.append(movable);
    movable.innerHTML = managerChat("운영자", "이동한 공지", "moved");
    await Promise.resolve();
    const movingRow = movable.firstElementChild;
    list.append(movingRow);
    movable.remove();
    for (let i = 0; i < 10; i++) {
        const wrapper = document.createElement("div");
        wrapper.innerHTML = realChzzkChatRow({ chatId: "viewer-" + i, nickname: "일반", text: "일반 채팅" });
        if (i === 0) wrapper.insertAdjacentHTML("beforeend", managerChat("운영자", "사라진 공지", "removed"));
        list.append(wrapper);
        await Promise.resolve();
        wrapper.remove();
        await Promise.resolve();
    }
    const retainedRows = queues.flatMap((queue) => [...queue]).filter((node) => node instanceof dom.window.Element);
    assert.equal(
        retainedRows.some((node) => !list.contains(node)),
        false
    );
    assert.ok(retainedRows.some((node) => movingRow.contains(node)));
    dom.window.requestAnimationFrame = raf;
    for (const frame of frames) raf(frame);
    await waitForCondition(() => collectedTexts(document).length === 2);
    assert.deepEqual(collectedTexts(document).sort(), ["사라진 공지", "이동한 공지"]);
});

test("a live entry waits for its chat list while the previous channel's community cards are still mounted", async (t) => {
    const { dom } = createPageDom(managerChat("현재 운영자", "현재 방송 안내", "live-message"));
    t.after(() => closeChatToolsDom(dom));
    const { document, history } = dom.window;
    const chat = document.querySelector("aside");
    chat.id = "aside-chatting";
    chat.remove();
    const feed = document.createElement("div");
    feed.className = "_flicking_d0aal_63 _type_news_d0aal_175";
    for (const text of ["데뷔 일정", "스티커 안내", "방송 공지"]) {
        feed.insertAdjacentHTML(
            "beforeend",
            `<div class="_item_d0aal_82"><span class="_name_jfdor_118">이전 채널<i class="_mark_1pcsq_81 _is_partner_1pcsq_81"></i></span>
            <div class="_content_jfdor_52">${text} .. 더보기</div><span class="_comment_count_jfdor_218">3</span></div>`
        );
    }
    document.body.append(feed);
    dom.reconfigure({ url: "https://chzzk.naver.com/previous-channel" });
    let communityParses = 0;
    loadChatTools(dom, {
        onParse(row) {
            if (feed.contains(row)) communityParses++;
        },
    });
    evalRepoScript(dom, "features", "routeBridgePage.js");
    await waitForCondition(() => document.getElementById("cheese-spanner-chat-tools-style"));

    const entered = new Promise((resolve) =>
        dom.window.addEventListener("cheese-spanner:routechange:detected", resolve, { once: true })
    );
    history.pushState({}, "", "/live/current-channel");
    await entered;
    feed.replaceWith(chat);
    await waitForCondition(() => collectedTexts(document).includes("현재 방송 안내"));
    assert.deepEqual(collectedTexts(document), ["현재 방송 안내"]);
    assert.equal(communityParses, 0, "community cards must never enter the chat parser, even before removal");
    assert.equal(unreadCount(document), 1);
});

test("a live chat popup ignores an unrelated log that remains mounted ahead of its chat", async (t) => {
    const { dom } = createPageDom(managerChat("현재 운영자", "팝업 채팅", "popup-message"));
    t.after(() => closeChatToolsDom(dom));
    dom.reconfigure({ url: "https://chzzk.naver.com/live/current-channel/chat" });
    const document = dom.window.document;
    document.querySelector("aside").id = "aside-chatting";
    document.body.insertAdjacentHTML(
        "afterbegin",
        `<aside id="vod-aside" class="live_chatting_area"><div role="log">${managerChat("이전 채널", "이전 글", "old")}</div></aside>`
    );
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length > 0);
    assert.deepEqual(collectedTexts(document), ["팝업 채팅"]);
    assert.equal(document.querySelector("#vod-aside [data-bcct-moderator-collected]"), null);
});

test("a channel change never re-collects previous channel rows that the native list clears later", async (t) => {
    // 치지직은 URL을 먼저 바꾸고 이전 채널 목록을 연결 정리 때 비운다. 그 사이 재파싱이
    // 이전 채널 행을 새 채널 모아보기로 다시 수집하면 안 된다.
    const { dom } = createPageDom(
        managerChat("A채널 매니저", "A 방송 공지", "old-A") + managerChat("A채널 안내", "A 두 번째 공지")
    );
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    evalRepoScript(dom, "features", "routeBridgePage.js");
    await waitForCondition(() => moderatorRows(document).length === 2);

    dom.window.history.pushState({}, "", "/live/next-channel");
    // 경로 변경 뒤 전체 재파싱(약 120ms 스로틀)이 끝날 시간을 준다.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(collectedTexts(document), []);
    assert.equal(unreadCount(document), 0);

    // 이전 행에 늦게 붙는 색·배지 갱신은 같은 이전 메시지라 수집 근거가 아니다.
    const staleIdless = document.querySelectorAll(".chat-list > ._item_sg7hy_7")[1];
    staleIdless.querySelector("[class*='_nickname_o']").style.color = "rgb(10, 20, 30)";
    staleIdless.querySelector("img").setAttribute("alt", "채팅 운영자 ");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(collectedTexts(document), []);

    // 같은 노드를 새 채널 메시지로 재사용하면 안정화 뒤 새 메시지로 수집한다.
    staleIdless.querySelector("._nickname_o04z9_57").textContent = "B채널 안내";
    staleIdless.querySelector("._text_1vemp_1").textContent = "B 재사용 공지";
    await waitForCondition(() => collectedTexts(document).join() === "B 재사용 공지");

    document.querySelector(".chat-list").innerHTML = managerChat("B채널 매니저", "B 방송 공지", "new-B");
    await waitForCondition(() => collectedTexts(document).join() === "B 재사용 공지,B 방송 공지");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(collectedTexts(document), ["B 재사용 공지", "B 방송 공지"]);
    assert.equal(unreadCount(document), 2);
});

function collectedEntries(document) {
    return moderatorRows(document).map(
        (row) =>
            `${row.querySelector(".bcct-moderator-row__author")?.textContent} ${row.querySelector(".bcct-moderator-row__text")?.textContent}`
    );
}

test("a previous channel message re-rendered as a new node after a channel change is not collected", async (t) => {
    const { dom } = createPageDom(managerChat("A 관리자", "A 공지", "A1"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    evalRepoScript(dom, "features", "routeBridgePage.js");
    await waitForCondition(() => moderatorRows(document).length === 1);

    dom.window.history.pushState({}, "", "/live/next-channel");
    await new Promise((resolve) => setTimeout(resolve, 150));
    // 이전 채널 목록 상태가 새 DOM 노드로 한 번 더 그려진 뒤 새 채널 목록으로 바뀐다.
    document.querySelector(".chat-list").innerHTML = managerChat("A 관리자", "A 공지", "A1");
    await new Promise((resolve) => setTimeout(resolve, 150));
    document.querySelector(".chat-list").innerHTML = managerChat("B 관리자", "B 공지", "B1");
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual(collectedEntries(document), ["B 관리자 B 공지"]);
    assert.equal(unreadCount(document), 1);
});

async function assertPreviousChannelIdBlockedAfterListLoss(t, mode) {
    const { dom } = createPageDom(managerChat("A 관리자", "A 공지", "A1"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    evalRepoScript(dom, "features", "routeBridgePage.js");
    await waitForCondition(() => moderatorRows(document).length === 1);

    // 채널 이동 전에 목록이나 root가 먼저 사라져 읽을 행이 없어도 이미 수집한 A1은 이전 채널 ID다.
    const original = document.querySelector(".chat-list");
    if (mode === "detached-root") original.remove();
    else original.textContent = "";
    dom.window.history.pushState({}, "", "/live/next-channel");
    await new Promise((resolve) => setTimeout(resolve, 180));
    let list = original;
    if (mode === "detached-root") {
        list = original.cloneNode(false);
        document.querySelector("aside").appendChild(list);
    }
    list.innerHTML = managerChat("A 관리자", "A 공지", "A1");
    await new Promise((resolve) => setTimeout(resolve, 300));
    list.innerHTML = managerChat("B 관리자", "B 공지", "B1");
    await waitForCondition(() => collectedEntries(document).includes("B 관리자 B 공지"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(collectedEntries(document), ["B 관리자 B 공지"]);
    assert.equal(unreadCount(document), 1);
}

test("a collected previous channel ID stays retired when the chat root is detached before the channel change", (t) =>
    assertPreviousChannelIdBlockedAfterListLoss(t, "detached-root"));

test("a collected previous channel ID stays retired when the list is cleared before the channel change", (t) =>
    assertPreviousChannelIdBlockedAfterListLoss(t, "cleared-list"));

test("retired message IDs never block same-channel re-renders or a later return to that channel", async (t) => {
    const { dom } = createPageDom(managerChat("A 관리자", "A 공지", "A1"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    const list = () => document.querySelector(".chat-list");
    loadChatTools(dom);
    evalRepoScript(dom, "features", "routeBridgePage.js");
    await waitForCondition(() => moderatorRows(document).length === 1);

    dom.window.history.pushState({}, "", "/live/next-channel");
    await new Promise((resolve) => setTimeout(resolve, 150));
    list().innerHTML = managerChat("B 관리자", "B 공지", "B1");
    await waitForCondition(() => collectedEntries(document).join() === "B 관리자 B 공지");
    // 같은 채널에서 같은 명시적 ID 행을 새 노드로 다시 그리면 기존 기록 하나로 유지한다.
    list().innerHTML = managerChat("B 관리자", "B 공지", "B1");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(collectedEntries(document), ["B 관리자 B 공지"]);
    assert.equal(unreadCount(document), 1);

    // A로 돌아오면 B의 행이 이전 채널 정체성이 되고, A의 실제 메시지는 다시 수집한다.
    dom.window.history.pushState({}, "", "/live/test-channel");
    await new Promise((resolve) => setTimeout(resolve, 150));
    list().innerHTML = managerChat("B 관리자", "B 공지", "B1");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(collectedEntries(document), []);
    list().innerHTML = managerChat("A 관리자", "A 공지", "A1") + managerChat("A 관리자", "A 공지", "A2");
    await waitForCondition(() => collectedEntries(document).join() === "A 관리자 A 공지,A 관리자 A 공지");
    assert.equal(unreadCount(document), 2);
});

test("query changes and cached document restoration keep the same broadcast's collection and read state", async (t) => {
    const { dom } = createPageDom(managerChat("같은 채널 매니저", "첫 공지", "first"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    evalRepoScript(dom, "features", "routeBridgePage.js");
    await waitForCondition(() => moderatorRows(document).length === 1);
    const viewport = installModeratorViewport(dom);
    openModeratorPanel(document);
    await waitForCondition(() => unreadCount(document) === 0);
    const liveList = document.querySelector(".chat-list");
    liveList.insertAdjacentHTML("beforeend", managerChat("같은 채널 매니저", "다음 공지", "second"));
    await waitForCondition(() => moderatorRows(document).length === 2);
    viewport.scrollTop = viewport.scrollHeight;
    viewport.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => unreadCount(document) === 0);
    liveList.firstElementChild.remove();

    dom.window.history.pushState({}, "", "/live/test-channel?from=search");
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.deepEqual(collectedTexts(document), ["첫 공지", "다음 공지"]);
    assert.equal(unreadCount(document), 0);

    dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pagehide", { persisted: true }));
    assert.equal(moderatorRows(document).length, 0);
    dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pageshow", { persisted: true }));
    await waitForCondition(() => moderatorRows(document).length === 2);
    assert.deepEqual(collectedTexts(document), ["첫 공지", "다음 공지"]);
    assert.equal(unreadCount(document), 0);
});

test("a connected chat list moved out of the native aside cannot contribute messages", async (t) => {
    const { dom } = createPageDom(managerChat("관리자", "첫 공지", "first"));
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const previous = document.querySelector(".chat-list");
    const next = previous.cloneNode(false);
    previous.before(next);
    document.body.append(previous);
    previous.insertAdjacentHTML("beforeend", managerChat("관리자", "이전 목록의 지연 항목", "outside"));
    next.innerHTML = managerChat("관리자", "올바른 목록의 공지", "next");
    await waitForCondition(() => collectedTexts(document).includes("올바른 목록의 공지"));
    assert.deepEqual(collectedTexts(document), ["첫 공지", "올바른 목록의 공지"]);
});

test("a log that leaves the chat aside also releases its blind reveal and restores the native notice", async (t) => {
    const { dom } = createPageDom(
        '<div class="chat-row" data-chat-id="removed"><span class="nickname">viewer</span>' +
            '<span class="message">블라인드 처리된 메시지입니다.</span><span class="original-text" hidden>표본 원문</span></div>'
    );
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    const log = document.querySelector(".chat-list");
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    assert.equal(log.querySelector(".bcct-blind-reveal")?.textContent, "표본 원문");
    document.body.append(log);
    await waitForCondition(() => !log.querySelector(".bcct-blind-reveal"));
    assert.equal(log.querySelector("[data-bcct-blind-masked], [data-bcct-blind-processed]"), null);
    assert.equal(log.querySelector(".message").textContent, "블라인드 처리된 메시지입니다.");
});

test("observation switches to the preferred log while the previous list remains in a chat aside", async (t) => {
    for (const scenario of ["new-official-aside", "new-first-log"]) {
        await t.test(scenario, async (t) => {
            const { dom } = createPageDom(managerChat("관리자", "첫 공지", "first"));
            t.after(() => closeChatToolsDom(dom));
            const { document } = dom.window;
            loadChatTools(dom);
            await waitForCondition(() => moderatorRows(document).length === 1);
            const previous = document.querySelector(".chat-list");
            const next = previous.cloneNode(false);
            if (scenario === "new-official-aside") {
                const aside = document.createElement("aside");
                aside.id = "aside-chatting";
                aside.append(next);
                document.body.append(aside);
            } else {
                previous.before(next);
            }
            previous.insertAdjacentHTML("beforeend", managerChat("관리자", "이전 목록의 지연 항목", "outside"));
            next.innerHTML = managerChat("관리자", "우선 목록의 공지", "next");
            await waitForCondition(() => collectedTexts(document).includes("우선 목록의 공지"));
            assert.deepEqual(collectedTexts(document), ["첫 공지", "우선 목록의 공지"]);
        });
    }
});

test("a newly assigned log role starts collection without a child-list mutation", async (t) => {
    const { dom } = createPageDom(managerChat("관리자", "늦게 마운트된 공지", "late-log"));
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    const log = document.querySelector(".chat-list");
    log.removeAttribute("role");
    log.className = "pending-mount";
    loadChatTools(dom);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(collectedTexts(document), []);
    log.setAttribute("role", "log");
    await waitForCondition(() => moderatorRows(document).length === 1);
    assert.deepEqual(collectedTexts(document), ["늦게 마운트된 공지"]);
});

test("an emptied id-less chat list refilled with the same backlog keeps one record per message", async (t) => {
    // 치지직은 같은 방송에서 소켓을 다시 연결할 때 목록을 비운 뒤 최근 채팅을 다시 붙인다.
    const backlog = managerChat("같은 관리자", "같은 공지");
    const { dom } = createPageDom(backlog);
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const list = document.querySelector(".chat-list");

    list.textContent = "";
    await new Promise((resolve) => setTimeout(resolve, 150));
    list.innerHTML = backlog;
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(moderatorRows(document).length, 1);
    assert.equal(unreadCount(document), 1);

    // 다시 받은 백로그 뒤에 도착한 같은 문구는 실제 새 메시지다.
    list.insertAdjacentHTML("beforeend", backlog);
    await waitForCondition(() => moderatorRows(document).length === 2);
    assert.equal(unreadCount(document), 2);

    // 한 번에 다시 붙은 백로그 안에서도 이전 행 수만큼만 기존 기록으로 잇고 남은 같은 문구는 새로 수집한다.
    list.textContent = "";
    await new Promise((resolve) => setTimeout(resolve, 150));
    list.innerHTML = backlog + backlog + backlog;
    await waitForCondition(() => moderatorRows(document).length === 3);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(collectedTexts(document), ["같은 공지", "같은 공지", "같은 공지"]);
    assert.equal(unreadCount(document), 3);
});

test("collection updates a late timestamp on an already collected row without duplicating it", async (t) => {
    const { dom } = createPageDom(managerChat("관리자", "시작 안내", "late-time"), {
        chatTimestampEnabled: true,
        chatToolsShowBlindEnabled: false,
    });
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const time = () => moderatorRows(document)[0]?.querySelector(".bcct-moderator-row__time")?.textContent;
    assert.equal(time(), undefined);
    document.querySelector('.chat-list [class*="_chatting_message_"]').setAttribute("data-bcmt-time", "10:23");
    await waitForCondition(() => time() === "10:23");
    assert.deepEqual(collectedTexts(document), ["시작 안내"]);
    assert.equal(unreadCount(document), 1);
});

test("an emptied id-less chat list does not merge a repeated notice whose message time differs", async (t) => {
    const timed = (time) =>
        managerChat("같은 관리자", "곧 시작해요").replace(
            'class="_item_sg7hy_7"',
            `class="_item_sg7hy_7" data-bcmt-time="${time}"`
        );
    const { dom } = createPageDom(timed("09:00"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const list = document.querySelector(".chat-list");

    // 같은 시각의 백로그는 기존 기록으로 이어요.
    list.textContent = "";
    await new Promise((resolve) => setTimeout(resolve, 150));
    list.innerHTML = timed("09:00");
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(moderatorRows(document).length, 1);

    // 비운 목록에 처음 온 같은 문구라도 원본 시각이 다르면 새 공지예요.
    list.textContent = "";
    await new Promise((resolve) => setTimeout(resolve, 150));
    list.innerHTML = timed("09:30");
    await waitForCondition(() => moderatorRows(document).length === 2);
    assert.deepEqual(collectedTexts(document), ["곧 시작해요", "곧 시작해요"]);
    assert.equal(unreadCount(document), 2);
});

test("native moderator highlights follow nickname colors without changing text or collecting viewers", async (t) => {
    const { dom } = createPageDom(
        realChzzkChatRow({
            chatId: "highlight-manager",
            nickname: "운영 담당",
            text: "일반 채팅에서도 읽을 수 있는 안내",
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
            nicknameColor: "rgb(30, 140, 95)",
        }) +
            realChzzkChatRow({
                chatId: "highlight-streamer",
                nickname: "방송하는 봄",
                text: "방송자 메시지",
                badgeImg: '<img src="https://nng-phinf.pstatic.net/streamer.png" alt="방송자">',
                nicknameColor: "rgb(180, 120, 40)",
            }) +
            realChzzkChatRow({ chatId: "highlight-viewer", nickname: "시청하는 별", text: "일반 시청자 메시지" })
    );
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    const manager = document.querySelector('[data-chat-id="highlight-manager"]');
    manager.style.padding = "3px 7px";
    manager.style.color = "rgb(30, 32, 35)";
    const originalText = manager.textContent;
    loadChatTools(dom);
    await waitForCondition(() => manager.hasAttribute("data-bcct-moderator-highlight"));
    assert.equal(manager.style.getPropertyValue("--bcct-moderator-highlight-color"), "rgb(30, 140, 95)");
    assert.equal(manager.textContent, originalText);
    assert.equal(manager.style.color, "rgb(30, 32, 35)");
    assert.equal(manager.style.padding, "3px 7px");
    assert.equal(document.querySelectorAll('[data-bcct-moderator-highlight="1"]').length, 2);
    assert.equal(
        document.querySelector('[data-chat-id="highlight-viewer"]').hasAttribute("data-bcct-moderator-highlight"),
        false
    );
    assert.equal(moderatorRows(document).length, 2);
    assert.equal(document.querySelector(".bcct-moderator-box").getAttribute("data-open"), "0");

    manager.querySelector("[class*='_nickname_o']").style.color = "rgb(130, 80, 190)";
    await waitForCondition(
        () => manager.style.getPropertyValue("--bcct-moderator-highlight-color") === "rgb(130, 80, 190)"
    );
    let highlightWrites = 0;
    const observer = new dom.window.MutationObserver((mutations) => {
        highlightWrites += mutations.filter(
            (mutation) => mutation.target === manager && mutation.attributeName === "style"
        ).length;
    });
    observer.observe(manager, { attributes: true, subtree: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    observer.disconnect();
    assert.equal(highlightWrites, 0, "highlight style must settle instead of feeding the chat observer");
    assert.equal(moderatorRows(document).length, 2);
});

test("native highlights clean up during row reuse, remount, option changes and channel navigation", async (t) => {
    const { dom, chrome } = createPageDom(activityChat("highlight-reuse"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    evalRepoScript(dom, "features", "routeBridgePage.js");
    let row = document.querySelector('[data-chat-id="highlight-reuse"]');
    await waitForCondition(() => row.hasAttribute("data-bcct-moderator-highlight"));
    row.setAttribute("data-chat-id", "highlight-next");
    row.querySelector("[class*='_text_']").textContent = "다음 메시지";
    await waitForCondition(() => !row.hasAttribute("data-bcct-moderator-highlight"));
    row.querySelector("img").setAttribute("alt", "구독자");
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(row.hasAttribute("data-bcct-moderator-highlight"), false);
    assert.equal(row.style.getPropertyValue("--bcct-moderator-highlight-color"), "");
    row.querySelector("img").setAttribute("alt", "채팅 운영자");
    await waitForCondition(() => row.hasAttribute("data-bcct-moderator-highlight"));

    const previousRow = row;
    row = previousRow.cloneNode(true);
    previousRow.replaceWith(row);
    await waitForCondition(
        () =>
            !previousRow.hasAttribute("data-bcct-moderator-highlight") &&
            row.hasAttribute("data-bcct-moderator-highlight")
    );
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsModeratorBoxEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await waitForCondition(() => !row.hasAttribute("data-bcct-moderator-highlight"));
    assert.equal(row.style.getPropertyValue("--bcct-moderator-highlight-color"), "");
    assert.ok(document.getElementById("cheese-spanner-chat-tools-style"), "blind-text feature remains enabled");
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsModeratorBoxEnabled: { oldValue: false, newValue: true } }, "sync");
    }
    await waitForCondition(() => row.hasAttribute("data-bcct-moderator-highlight"));
    dom.window.history.pushState({}, "", "/video/123");
    await waitForCondition(() => !row.hasAttribute("data-bcct-moderator-highlight"));
});

test("capacity eviction keeps visible source highlights and an uncolored nickname follows native text", async (t) => {
    const { dom } = createPageDom(
        Array.from({ length: 21 }, (_, index) => activityChat(`highlight-cap-${index}`)).join(""),
        { chatToolsMaxModeratorMessages: 20 }
    );
    t.after(() => closeChatToolsDom(dom));
    loadChatTools(dom);
    const document = dom.window.document;
    await waitForCondition(() => document.querySelectorAll('[data-bcct-moderator-highlight="1"]').length === 21);
    assert.equal(moderatorRows(document).length, 20);
    const first = document.querySelector('[data-chat-id="highlight-cap-0"]');
    assert.equal(first.style.getPropertyValue("--bcct-moderator-highlight-color"), "currentColor");
    first.querySelector("[class*='_nickname_o']").style.color = "rgb(80, 120, 180)";
    await waitForCondition(
        () => first.style.getPropertyValue("--bcct-moderator-highlight-color") === "rgb(80, 120, 180)"
    );
    assert.equal(moderatorRows(document).length, 20);
    assert.equal(
        moderatorRows(document).some((row) => row.textContent.includes("highlight-cap-0")),
        false
    );
});

test("welcome message removal stays off by default and survives enable, remount, and re-enable", async (t) => {
    const { chrome, dom } = createPageDom(
        '<div class="_item_8lqsk_7 _big_padding_8lqsk_53">' +
            '<div class="_container_s1cb2_1 _welcome_s1cb2_18">채팅방에 오신 것을 환영합니다!</div>' +
            "</div>" +
            '<div class="_item_8lqsk_7">일반 채팅</div>',
        {
            chatWelcomeMessageRemovalEnabled: false,
            chatToolsShowBlindEnabled: false,
            chatToolsModeratorBoxEnabled: false,
        }
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(chrome.testState.storageChangeListeners.length > 0);

    const chatLog = dom.window.document.querySelector("[role='log']");
    let welcomeRow = chatLog.firstElementChild;
    let welcome = welcomeRow.firstElementChild;
    let ordinaryChat = welcomeRow.nextElementSibling;

    assert.equal(dom.window.document.getElementById("cheese-spanner-chat-welcome-message-style"), null);
    assert.notEqual(dom.window.getComputedStyle(welcomeRow).display, "none");
    assert.notEqual(dom.window.getComputedStyle(welcome).display, "none");
    assert.notEqual(dom.window.getComputedStyle(ordinaryChat).display, "none");

    for (const listener of chrome.testState.storageChangeListeners) {
        listener(
            {
                chatWelcomeMessageRemovalEnabled: { oldValue: false, newValue: true },
            },
            "sync"
        );
    }
    await waitForCondition(() => dom.window.document.getElementById("cheese-spanner-chat-welcome-message-style"));

    chatLog.innerHTML =
        '<div class="_item_8lqsk_7 _big_padding_8lqsk_53">' +
        '<div class="_container_s1cb2_1 _welcome_s1cb2_18">채팅방에 다시 오신 것을 환영합니다!</div>' +
        "</div>" +
        '<div class="_item_8lqsk_7">새 일반 채팅</div>';
    welcomeRow = chatLog.firstElementChild;
    welcome = welcomeRow.firstElementChild;
    ordinaryChat = welcomeRow.nextElementSibling;

    assert.equal(dom.window.document.querySelectorAll("#cheese-spanner-chat-welcome-message-style").length, 1);
    assert.equal(dom.window.getComputedStyle(welcomeRow).display, "none");
    assert.equal(dom.window.getComputedStyle(welcome).display, "none");
    assert.notEqual(dom.window.getComputedStyle(ordinaryChat).display, "none");

    for (const listener of chrome.testState.storageChangeListeners) {
        listener(
            {
                chatWelcomeMessageRemovalEnabled: { oldValue: true, newValue: false },
            },
            "sync"
        );
    }

    assert.equal(dom.window.document.getElementById("cheese-spanner-chat-welcome-message-style"), null);
    assert.notEqual(dom.window.getComputedStyle(welcomeRow).display, "none");
    assert.notEqual(dom.window.getComputedStyle(welcome).display, "none");

    for (const listener of chrome.testState.storageChangeListeners) {
        listener(
            {
                chatWelcomeMessageRemovalEnabled: { oldValue: false, newValue: true },
            },
            "sync"
        );
    }

    assert.equal(dom.window.document.querySelectorAll("#cheese-spanner-chat-welcome-message-style").length, 1);
    assert.equal(dom.window.getComputedStyle(welcomeRow).display, "none");
    assert.equal(dom.window.getComputedStyle(welcome).display, "none");
});

test("welcome message removal restores a remounted welcome row when disabled", async (t) => {
    const { chrome, dom } = createPageDom("", {
        chatWelcomeMessageRemovalEnabled: true,
        chatToolsShowBlindEnabled: false,
        chatToolsModeratorBoxEnabled: false,
    });
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.getElementById("cheese-spanner-chat-welcome-message-style"));

    const chatLog = dom.window.document.querySelector("[role='log']");
    chatLog.innerHTML =
        '<div class="_item_8lqsk_7 _big_padding_8lqsk_53">' +
        '<div class="_container_s1cb2_1 _welcome_s1cb2_18">채팅방에 오신 것을 환영합니다!</div>' +
        "</div>" +
        '<div class="_item_8lqsk_7">일반 채팅</div>';
    const welcomeRow = chatLog.firstElementChild;
    const welcome = welcomeRow.firstElementChild;
    const ordinaryChat = welcomeRow.nextElementSibling;

    assert.equal(dom.window.getComputedStyle(welcomeRow).display, "none");
    assert.equal(dom.window.getComputedStyle(welcome).display, "none");
    assert.notEqual(dom.window.getComputedStyle(ordinaryChat).display, "none");

    for (const listener of chrome.testState.storageChangeListeners) {
        listener(
            {
                chatWelcomeMessageRemovalEnabled: { oldValue: true, newValue: false },
            },
            "sync"
        );
    }

    assert.equal(dom.window.document.getElementById("cheese-spanner-chat-welcome-message-style"), null);
    assert.notEqual(dom.window.getComputedStyle(welcomeRow).display, "none");
    assert.notEqual(dom.window.getComputedStyle(welcome).display, "none");
});

test("chat tools panel uses the shared CHZZK theme, Pretendard and short notices", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="blind-theme">',
            '<span class="nickname">viewer</span>',
            '<span class="message">블라인드 처리된 메시지입니다.</span>',
            '<span class="message-hidden" style="display:none">숨겨진 원문</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));
    loadChatTools(dom);
    const { document } = dom.window;

    await waitForCondition(
        () => document.querySelector(".bcct-blind-reveal") && document.querySelector(".bcct-moderator-box__empty")
    );
    assert.equal(document.querySelector(".bcct-blind-reveal").title, "블라인드 메시지 원문");
    assert.equal(document.querySelector(".bcct-moderator-box__empty").textContent, "수집된 메시지 없음");

    const themeStyle = document.getElementById("cheese-spanner-ui-theme");
    const panelStyle = document.getElementById("cheese-spanner-chat-tools-style");
    assert.ok(themeStyle, "chat tools request the shared CHZZK theme");
    assert.ok(
        themeStyle.compareDocumentPosition(panelStyle) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
        "the shared theme is requested before the chat tools style"
    );
    const css = panelStyle.textContent;
    assert.match(
        css,
        /\.bcct-moderator-box\{[^}]*background:var\(--bct-surface\);[^}]*color:var\(--bct-text\);[^}]*box-shadow:var\(--bct-shadow\);[^}]*font-family:var\(--bct-font\);/s
    );
    // The moderator tint leans toward the theme's primary text (near black in light, white in dark).
    assert.match(
        css,
        /--bcct-highlight-tint:color-mix\(in srgb, var\(--bcct-moderator-highlight-color, currentColor\) 85%, var\(--bct-text\)\)/
    );
    assert.doesNotMatch(css, /theme_dark|data-theme|html\[dark\]|body\[theme=/, "no local theme selectors");
    assert.doesNotMatch(css, /var\(--bct-[\w-]+,/, "shared theme variables carry no local fallback");
    assert.doesNotMatch(css, /var\(--(?:sem|Content|Surface|Background|Border)-/, "CHZZK tokens only through --bct-*");
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i, "no static color fallback");

    for (const file of ["features/chatTools.js", "features/chatTools/panel.js"]) {
        const polite = [...readRepoFile(file).matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)]
            .map((match) => match[2])
            .filter((text) =>
                /(?:[가-힣](?<![필주개중수소강요])요|(?:습|합|됩|입)니다|십시오)(?=[.?!…\s]|$)/.test(text)
            );
        assert.deepEqual(polite, [], `${file} notices omit polite endings`);
    }
});

test("blind message with hidden original text replaces the notice with a strikethrough original", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="blind-1">',
            '<span class="nickname">viewer</span>',
            '<span class="message">블라인드 처리된 메시지입니다.</span>',
            '<span class="message-hidden" style="display:none">숨겨진 원문입니다</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    await waitForCondition(() => dom.window.document.querySelector(".bcct-blind-reveal"));

    const reveal = dom.window.document.querySelector(".bcct-blind-reveal");
    assert.equal(reveal.textContent, "숨겨진 원문입니다");
    // 블라인드 문구는 가려지고 원문이 그 자리에 들어간다.
    const notice = dom.window.document.querySelector('[data-chat-id="blind-1"] .message');
    assert.equal(notice.getAttribute("data-bcct-blind-masked"), "1");
    assert.equal(reveal.previousElementSibling, notice);
});

test("blind message without any recoverable original keeps the notice untouched", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="blind-known">',
            '<span class="nickname">viewer</span>',
            '<span class="message">블라인드 처리된 메시지입니다.</span>',
            '<span class="message-hidden" style="display:none">복원 가능한 원문</span>',
            "</div>",
            '<div class="chat-row" data-chat-id="blind-unknown">',
            '<span class="nickname">viewer</span>',
            '<span class="message">블라인드 처리된 메시지입니다.</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    // 원문이 있는 행이 처리될 때까지 기다리면 없는 행도 같은 사이클에서 처리된 상태다.
    await waitForCondition(() => dom.window.document.querySelector(".bcct-blind-reveal"));

    const unknownRow = dom.window.document.querySelector('[data-chat-id="blind-unknown"]');
    assert.equal(unknownRow.querySelector(".bcct-blind-reveal"), null);
    assert.equal(unknownRow.querySelector("[data-bcct-blind-masked]"), null);
    assert.match(unknownRow.textContent, /블라인드 처리된 메시지입니다/);
});

test("message blinded after the fact is restored from the cached original", async (t) => {
    // 실제 치지직 마크업 기준: 사후 블라인드는 mutation 경로로 재파싱되며
    // 그때 row 는 처음 스캔 때와 다른 노드로 잡힌다.
    const { dom } = createPageDom(realChzzkChatRow({ nickname: "일반 시청자", text: "원래 하려던 말" }));
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    // 첫 sync 가 끝나 원문이 캐시될 때까지 기다린다 (trigger 생성은 sync 안에서 일어난다).
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));

    // 치지직이 원문을 지우고 블라인드 문구로 바꾸는 상황을 재현한다.
    const notice = dom.window.document.querySelector("._text_1vemp_1");
    notice.textContent = "메시지가 블라인드 처리되었습니다.";

    await waitForCondition(() => dom.window.document.querySelector(".bcct-blind-reveal"));

    const reveal = dom.window.document.querySelector(".bcct-blind-reveal");
    assert.equal(reveal.textContent, "원래 하려던 말");
    assert.equal(notice.getAttribute("data-bcct-blind-masked"), "1");
    assert.equal(reveal.previousElementSibling, notice);
});

test("cleanbot notice with a hidden original is restored on the initial scan", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="cleanbot-initial">',
            '<span class="nickname">viewer</span>',
            '<span class="message">클린봇이 부적절한 표현을 감지했습니다.</span>',
            '<span class="original-text" data-message-original="숨겨진 클린봇 원문" style="display:none">숨겨진 클린봇 원문</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));

    const row = dom.window.document.querySelector('[data-chat-id="cleanbot-initial"]');
    const notice = row.querySelector(".message");
    const reveal = row.querySelector(".bcct-blind-reveal");
    assert.equal(reveal?.textContent, "숨겨진 클린봇 원문");
    assert.equal(notice.getAttribute("data-bcct-blind-masked"), "1");
    assert.equal(reveal?.previousElementSibling, notice);
});

test("ordinary chat mentioning cleanbot is not classified as a blind notice", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="cleanbot-mention">',
            '<span class="nickname">viewer</span>',
            '<span class="message">오늘 클린봇 설정을 바꿨나요?</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));

    const row = dom.window.document.querySelector('[data-chat-id="cleanbot-mention"]');
    const parsed = dom.window.CheeseSpanner.chatTools.parseChatMessage(row);
    assert.equal(parsed.isBlind, false);
    assert.equal(row.querySelector(".bcct-blind-reveal"), null);
    assert.equal(row.querySelector("[data-bcct-blind-masked]"), null);
});

test("a pinned wrapper cache never leaks one chat original into another blind chat", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));

    const { wrapper } = installRealChzzkPinnedWrapper(
        dom.window.document,
        [
            '<div class="pinned-entry-shell">',
            '<span class="nickname">첫 시청자</span>',
            '<span class="message">A의 캐시된 원문</span>',
            "</div>",
        ].join("")
    );
    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));

    wrapper.insertAdjacentHTML(
        "beforeend",
        [
            '<div class="chat-row">',
            '<span class="nickname">둘째 시청자</span>',
            '<span class="message">블라인드 처리된 메시지입니다.</span>',
            "</div>",
        ].join("")
    );
    await new Promise((resolve) => setTimeout(resolve, 300));

    const blindRow = wrapper.querySelector(".chat-row");
    const notice = blindRow.querySelector(".message");
    assert.equal(blindRow.querySelector(".bcct-blind-reveal"), null);
    assert.equal(notice.getAttribute("data-bcct-blind-masked"), null);
    assert.doesNotMatch(blindRow.textContent, /A의 캐시된 원문/);
});

test("reusing a chat row for a new message id invalidates the previous original cache", async (t) => {
    const { dom } = createPageDom(
        realChzzkChatRow({ chatId: "reused-a", nickname: "viewer", text: "재사용 전 A 원문" })
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));

    const row = dom.window.document.querySelector('[data-chat-id="reused-a"]');
    const notice = row.querySelector("._text_1vemp_1");
    row.setAttribute("data-chat-id", "reused-b");
    notice.textContent = "블라인드 처리된 메시지입니다.";

    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.equal(row.querySelector(".bcct-blind-reveal"), null);
    assert.equal(notice.getAttribute("data-bcct-blind-masked"), null);
    assert.doesNotMatch(row.textContent, /재사용 전 A 원문/);
});

test("id-less moderator rows with identical content keep distinct message identities", async (t) => {
    const repeated = realChzzkChatRow({
        badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
        nickname: "같은 운영자",
        text: "반복 안내",
    });
    const { dom } = createPageDom(`${repeated}${repeated}`);
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(dom.window.document).length === 2);

    assert.deepEqual(
        moderatorRows(dom.window.document).map((row) => row.querySelector(".bcct-moderator-row__text")?.textContent),
        ["반복 안내", "반복 안내"]
    );
});

test("reusing an id-less moderator row with a new virtual index collects the next message", async (t) => {
    const { dom } = createPageDom(
        realChzzkChatRow({
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
            nickname: "첫 운영자",
            text: "첫 안내",
        })
    );
    t.after(() => closeChatToolsDom(dom));

    const row = dom.window.document.querySelector("._item_sg7hy_7");
    row.setAttribute("data-virtual-index", "1");
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(dom.window.document).length === 1);

    row.setAttribute("data-virtual-index", "2");
    row.querySelector("._nickname_o04z9_57").textContent = "다음 운영자";
    row.querySelector("._text_1vemp_1").textContent = "다음 안내";

    await waitForCondition(() => moderatorRows(dom.window.document).length === 2);

    assert.deepEqual(
        moderatorRows(dom.window.document).map((item) => item.querySelector(".bcct-moderator-row__text")?.textContent),
        ["첫 안내", "다음 안내"]
    );
});

test("a long-lived mixed reuse state is retracted when the same generation becomes a viewer", async (t) => {
    const originalText = "이미 정상 수집된 운영자 안내";
    const { dom } = createPageDom(
        realChzzkChatRow({
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
            nickname: "기존 운영자",
            text: originalText,
        })
    );
    t.after(() => closeChatToolsDom(dom));

    const document = dom.window.document;
    const row = document.querySelector("._item_sg7hy_7");
    let scrollCalls = 0;
    row.scrollIntoView = () => {
        scrollCalls += 1;
    };
    row.setAttribute("data-virtual-index", "1");

    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);

    row.setAttribute("data-virtual-index", "2");
    row.querySelector("._nickname_o04z9_57").textContent = "일반 시청자";

    // 현재 안정화 기준을 넘어 잘못된 전환 항목이 실제로 만들어진 뒤에도
    // 500ms 이상 같은 혼합 상태를 유지한다.
    await waitForCondition(() => moderatorRows(document).length === 2);
    const staleTransitionRow = moderatorRows(document)[1];
    await new Promise((resolve) => setTimeout(resolve, 550));

    row.querySelector('img[alt="채팅 운영자"]')?.remove();
    row.querySelector("._text_1vemp_1").textContent = "일반 시청자의 최종 채팅";

    await waitForCondition(
        () =>
            moderatorRows(document).length === 1 &&
            document.querySelector(".bcct-moderator-trigger__count")?.textContent === "1"
    );

    const collected = moderatorRows(document);
    assert.equal(collected[0].querySelector(".bcct-moderator-row__author")?.textContent, "기존 운영자");
    assert.equal(collected[0].querySelector(".bcct-moderator-row__text")?.textContent, originalText);
    assert.doesNotMatch(document.querySelector(".bcct-moderator-box__list")?.textContent || "", /일반 시청자/);
    assert.doesNotMatch(document.querySelector(".bcct-moderator-box__list")?.textContent || "", /최종 채팅/);
    assert.equal(row.hasAttribute("data-bcct-moderator-collected"), false);

    staleTransitionRow.click();
    collected[0].click();
    assert.equal(scrollCalls, 0);
});

test("an open profile card inside a chat row is not blinded or collected", async (t) => {
    const { dom } = createPageDom(realChzzkChatRow({ nickname: "일반 시청자", text: "그냥 채팅" }));
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));

    // 닉네임 클릭으로 프로필 카드가 행 안에 펼쳐진 상황을 재현한다.
    const nicknameButton = dom.window.document.querySelector("._nickname_1vemp_37");
    nicknameButton.setAttribute("aria-expanded", "true");
    nicknameButton.insertAdjacentHTML(
        "afterend",
        [
            '<div class="_layer_profile_1abc_1">',
            '<strong class="_nickname_profile_1abc_5">일반 시청자</strong>',
            "<div>메시지 6 임시 제한 0 활동 제한 0</div>",
            '<button type="button">메시지 상단 고정</button>',
            '<button type="button">채팅 운영자 임명</button>',
            '<button type="button">임시 제한</button>',
            '<button type="button">활동 제한</button>',
            '<button type="button">메시지 신고</button>',
            '<button type="button">메시지 삭제</button>',
            "</div>",
        ].join("")
    );

    await new Promise((resolve) => setTimeout(resolve, 300));

    // 카드가 블라인드로 오인되어 가려지거나 원문 취소선이 붙으면 안 된다.
    assert.equal(dom.window.document.querySelector(".bcct-blind-reveal"), null);
    assert.equal(dom.window.document.querySelector("[data-bcct-blind-masked]"), null);
    // 카드 내용("운영자" 등)이 방송자/매니저 메시지로 수집되어도 안 된다.
    assert.equal(moderatorRows(dom.window.document).length, 0);
});

test("normal user messages are not collected but manager and broadcaster messages are", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="normal-1">',
            '<span class="nickname">viewer</span>',
            '<span class="message">일반 채팅</span>',
            "</div>",
            '<div class="chat-row" data-chat-id="manager-1">',
            '<span class="badge" aria-label="매니저"></span>',
            '<span class="nickname">manager</span>',
            '<span class="message">관리자 안내</span>',
            "</div>",
            '<div class="chat-row" data-chat-id="owner-1">',
            '<span class="badge" aria-label="스트리머"></span>',
            '<span class="nickname">streamer</span>',
            '<span class="message">방송자 공지</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    await waitForCondition(() => moderatorRows(dom.window.document).length === 2);

    const trigger = dom.window.document.querySelector(".bcct-moderator-trigger");
    const menuButton = dom.window.document.querySelector(".chat-more");
    const header = dom.window.document.querySelector(".chat-header");
    assert.equal(trigger.tagName, "BUTTON");
    assert.equal(trigger.parentElement, menuButton.parentElement);
    assert.equal(trigger.parentElement.getAttribute("data-bcct-moderator-actions"), "1");
    assert.equal(trigger.parentElement.parentElement, header);
    assert.equal(trigger.nextElementSibling, menuButton);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(dom.window.document.querySelector(".bcct-moderator-box").dataset.open, "0");

    trigger.click();

    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.equal(dom.window.document.querySelector(".bcct-moderator-box").dataset.open, "1");

    const collectedText = moderatorRows(dom.window.document)
        .map((row) => row.textContent)
        .join("\n");
    assert.doesNotMatch(collectedText, /일반 채팅/);
    assert.match(collectedText, /관리자 안내/);
    assert.match(collectedText, /방송자 공지/);
});

// 실제 치지직 라이브 채팅 마크업 (2026-07 실측): 역할 신호는 img alt뿐이고,
// 클래스는 전부 해시이며 닉네임 버튼 내부 컨테이너에 _is_message_ 클래스가 있다.
// 닉네임과 본문을 함께 감싸는 _chatting_message_ 컨테이너 때문에 본문 파싱이
// 닉네임을 포함하지 않는지도 이 중첩 구조로 검증한다.
function realChzzkChatRow({ badgeImg = "", nickname, text, chatId = "", nicknameColor = "rgb(217, 176, 79)" }) {
    return [
        `<div class="_item_sg7hy_7"${chatId ? ` data-chat-id="${chatId}"` : ""}>`,
        '<div class="_container_1vemp_1">',
        '<div class="_chatting_message_1vemp_21">',
        '<button type="button" class="_nickname_1vemp_37" aria-haspopup="true" aria-expanded="false">',
        '<span class="_container_o04z9_2 _is_message_o04z9_5 _is_ellipsis_o04z9_86" style="margin-right: 4px;">',
        badgeImg
            ? [
                  '<span class="_wrapper_o04z9_23">',
                  '<span class="_icon_o04z9_15" style="width: 18px; height: 18px;">',
                  `<span class="_container_1jo9t_2">${badgeImg}</span>`,
                  "</span>",
                  "</span>",
              ].join("")
            : "",
        `<span class="_nickname_o04z9_57"${nicknameColor ? ` style="color: ${nicknameColor};"` : ""}>${nickname}</span>`,
        "</span>",
        "</button>",
        `<span class="_text_1vemp_1">${text}</span>`,
        "</div>",
        "</div>",
        "</div>",
    ].join("");
}

function installRealChzzkPinnedWrapper(document, rows = "") {
    const root = document.querySelector(".chat-list");
    root.className = "chat-list _container_sg7hy_1 _exist_fixed_message_sg7hy_83";
    root.innerHTML = `<div class="_wrapper_sg7hy_25">${rows}</div>`;
    return {
        root,
        wrapper: root.querySelector("._wrapper_sg7hy_25"),
    };
}

// 2026-09-06 /live/c0d9723cbb75dc223c6aa8a9d4f56002 실측 구조.
// 고정 메시지를 펼치면 본문 뒤에 역할 배지·닉네임·고정 안내 footer가 따로 붙는다.
function installNativePinnedChat(document, rows = "") {
    const aside = document.querySelector("aside");
    aside.id = "aside-chatting";
    aside.className = "_container_b8csn_2";
    const header = aside.querySelector(".chat-header");
    header.className = "_container_1e2su_2";
    const { root, wrapper } = installRealChzzkPinnedWrapper(document, rows);
    root.className = "_container_8lqsk_1 _exist_fixed_message_8lqsk_12";
    wrapper.className = "_wrapper_8lqsk_25";
    const fixed = document.createElement("div");
    fixed.className = "_fixed_8lqsk_16";
    fixed.innerHTML =
        '<div class="_container_85wp6_1"><div class="_wrapper_85wp6_7">' +
        '<div class="_header_85wp6_30"><div class="_message_85wp6_47">고정할 안내</div>' +
        '<div class="_control_85wp6_64"><button aria-label="더보기 메뉴">⋮</button>' +
        '<button aria-label="고정 메시지 펼치기" aria-expanded="false">펼치기</button></div></div></div></div>';
    root.prepend(fixed);
    return { aside, header, root, wrapper, fixed };
}

test("expanding pinned message attribution never collects it as a new broadcaster chat", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    const { fixed, root, wrapper, header } = installNativePinnedChat(
        document,
        realChzzkChatRow({
            nickname: "안내 담당",
            text: "고정 전 안내",
            badgeImg: '<img alt="채팅 운영자">',
        })
    );
    fixed.remove();
    root.classList.remove("_exist_fixed_message_8lqsk_12");
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const trigger = document.querySelector(".bcct-moderator-trigger");
    assert.ok(header.contains(trigger));
    installModeratorViewport(dom);
    openModeratorPanel(document);
    await waitForCondition(() => unreadCount(document) === 0);
    openModeratorPanel(document);

    root.classList.add("_exist_fixed_message_8lqsk_12");
    root.prepend(fixed);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(moderatorRows(document).length, 1);
    assert.equal(unreadCount(document), 0);

    const pinBody = fixed.querySelector("._wrapper_85wp6_7");
    for (let pass = 0; pass < 2; pass += 1) {
        const body = document.createElement("div");
        body.className = "_message_85wp6_47";
        body.textContent = "고정할 안내";
        const footer = document.createElement("div");
        footer.className = "_footer_85wp6_78";
        footer.innerHTML =
            '<div class="_cell_85wp6_86"><div class="_name_85wp6_91">' +
            '<span class="_container_zw6kq_2 _is_ellipsis_zw6kq_86">' +
            '<img src="https://ssl.pstatic.net/static/nng/glive/icon/streamer.png" alt="스트리머">' +
            '<span class="_nickname_zw6kq_57">고정 안내 작성자</span></span></div>' +
            '<span class="_word_85wp6_95">님의 메시지를 고정함</span></div>';
        pinBody.appendChild(body);
        pinBody.appendChild(footer);
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(moderatorRows(document).length, 1, "pin attribution must never enter the collection");
        assert.equal(unreadCount(document), 0);
        assert.equal(document.querySelector(".bcct-moderator-trigger"), trigger);
        body.remove();
        footer.remove();
        await new Promise((resolve) => setTimeout(resolve, 200));
    }

    wrapper.insertAdjacentHTML("beforeend", activityChat("after-pin"));
    await waitForCondition(() => moderatorRows(document).length === 2);
    assert.equal(unreadCount(document), 1);
    openModeratorPanel(document);
    await waitForCondition(() => unreadCount(document) === 0);
    fixed.remove();
    root.classList.remove("_exist_fixed_message_8lqsk_12");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(moderatorRows(document).length, 2);
    assert.ok(header.contains(trigger));
});

test("a pinned native chat without a log role keeps its collection controls in the chat header", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    const { root, header, wrapper } = installNativePinnedChat(
        document,
        activityChat("first-native") + activityChat("second-native")
    );
    root.removeAttribute("role");
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    assert.ok(header.contains(document.querySelector(".bcct-moderator-trigger")));
    assert.equal(wrapper.querySelector("[data-bcct-moderator-actions]"), null);
    await waitForCondition(() => moderatorRows(document).length === 2);
});

test("real chzzk pinned root dynamically collects a manager row without data-chat-id", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));

    const { root, wrapper } = installRealChzzkPinnedWrapper(dom.window.document);
    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-box"));

    wrapper.insertAdjacentHTML(
        "beforeend",
        realChzzkChatRow({
            badgeImg:
                '<img src="https://nng-phinf.pstatic.net/chzzk-role-pinned.png" alt="채팅 운영자" width="18" height="18">',
            nickname: "고정 공지 매니저",
            text: "고정 공지 아래에서 추가된 안내",
        })
    );

    await waitForCondition(() => moderatorRows(dom.window.document).length === 1);

    const sourceRow = wrapper.querySelector("._item_sg7hy_7");
    assert.equal(sourceRow.hasAttribute("data-chat-id"), false);
    assert.equal(sourceRow.getAttribute("data-bcct-moderator-collected"), "1");
    assert.equal(wrapper.hasAttribute("data-bcct-moderator-collected"), false);
    assert.equal(root.hasAttribute("data-bcct-moderator-collected"), false);
    assert.equal(
        moderatorRows(dom.window.document)[0].querySelector(".bcct-moderator-row__text").textContent,
        "고정 공지 아래에서 추가된 안내"
    );
});

test("real chzzk markup: badge img alt collects broadcaster and manager, not viewers", async (t) => {
    const { dom } = createPageDom(
        [
            realChzzkChatRow({ nickname: "일반 시청자", text: "그냥 일반 채팅" }),
            realChzzkChatRow({
                badgeImg:
                    '<img src="https://nng-phinf.pstatic.net/chzzk-role-a.png" alt="스트리머" width="18" height="18">',
                nickname: "부지런한 휴먼 989",
                text: "asd",
            }),
            realChzzkChatRow({
                badgeImg: [
                    '<img src="https://nng-phinf.pstatic.net/chzzk-role-b.png" alt="방송 매니저" width="18" height="18">',
                    '<img src="https://nng-phinf.pstatic.net/subscription/badge3.png" alt="3개월 구독" width="18" height="18">',
                ].join(""),
                nickname: "성실한 부계정",
                text: "매니저 안내 메시지",
            }),
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    await waitForCondition(() => moderatorRows(dom.window.document).length === 2);

    openModeratorPanel(dom.window.document);
    const rows = moderatorRows(dom.window.document);
    const collectedText = rows.map((row) => row.textContent).join("\n");
    assert.doesNotMatch(collectedText, /그냥 일반 채팅/);
    assert.match(collectedText, /부지런한 휴먼 989/);
    assert.match(collectedText, /asd/);
    assert.match(collectedText, /성실한 부계정/);
    assert.match(collectedText, /매니저 안내 메시지/);
    // 닉네임+본문을 함께 감싸는 컨테이너를 본문으로 오인해 닉네임이 섞이면 안 된다.
    const texts = rows.map((row) => row.querySelector(".bcct-moderator-row__text").textContent);
    assert.deepEqual(texts, ["asd", "매니저 안내 메시지"]);
    // 본 채팅창과 같은 실제 뱃지 아이콘이 순서대로 함께 표시된다.
    const broadcasterBadges = rows[0].querySelectorAll(".bcct-moderator-row__badge");
    assert.equal(broadcasterBadges.length, 1);
    assert.equal(broadcasterBadges[0].getAttribute("src"), "https://nng-phinf.pstatic.net/chzzk-role-a.png");
    assert.equal(broadcasterBadges[0].getAttribute("alt"), "스트리머");
    const managerBadges = rows[1].querySelectorAll(".bcct-moderator-row__badge");
    assert.equal(managerBadges.length, 2);
    assert.equal(managerBadges[0].getAttribute("src"), "https://nng-phinf.pstatic.net/chzzk-role-b.png");
    assert.match(managerBadges[1].getAttribute("src"), /subscription\/badge3\.png$/);
    assert.equal(managerBadges[1].getAttribute("alt"), "3개월 구독");
    // 닉네임 색상도 본 채팅창과 동일하게 복원된다.
    const broadcasterAuthor = rows[0].querySelector(".bcct-moderator-row__author");
    assert.equal(broadcasterAuthor.textContent, "부지런한 휴먼 989");
    assert.equal(broadcasterAuthor.style.color, "rgb(217, 176, 79)");
});

test("real chzzk markup: the renamed 채팅 운영자 badge is collected as manager", async (t) => {
    // 치지직이 매니저 칭호를 "채팅 운영자"로 바꾼 마크업. 아이콘 URL 이 함께
    // 바뀌어도 alt 텍스트만으로 감지되어야 한다.
    const { dom } = createPageDom(
        [
            realChzzkChatRow({ nickname: "일반 시청자", text: "그냥 일반 채팅" }),
            realChzzkChatRow({
                badgeImg:
                    '<img src="https://nng-phinf.pstatic.net/chzzk-role-c.png" alt="채팅 운영자" width="18" height="18">',
                nickname: "부지런한 봇지기",
                text: "운영자 공지입니다",
                chatId: "chat-operator-rename-1",
            }),
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    await waitForCondition(() => moderatorRows(dom.window.document).length === 1);

    openModeratorPanel(dom.window.document);
    const row = moderatorRows(dom.window.document)[0];
    assert.match(row.textContent, /운영자 공지입니다/);
    assert.doesNotMatch(row.textContent, /그냥 일반 채팅/);
    assert.equal(row.querySelector(".bcct-moderator-row__author").textContent, "부지런한 봇지기");
    const badge = row.querySelector(".bcct-moderator-row__badge");
    assert.equal(badge.getAttribute("alt"), "채팅 운영자");
    assert.equal(badge.getAttribute("src"), "https://nng-phinf.pstatic.net/chzzk-role-c.png");
});

test("sr-only badge descriptions are not mixed into the collected nickname or text", async (t) => {
    // 실측(대형 방송, dtc6c 계열 닉네임 컨테이너): 아이콘의 <span class="blind">
    // 는 네이버 공통 sr-only 클래스로 clip/absolute 처리라 화면에 안 보이지만
    // display:none 이 아니어서 예전에는 getVisibleText 가 "명예훈장"/"인증 마크"
    // 를 닉네임에 섞어 수집했다.
    const { dom } = createPageDom(
        [
            '<div class="_item_sg7hy_7" data-chat-id="sronly-badge-1">',
            '<div class="_container_1vemp_1">',
            '<div class="_chatting_message_1vemp_21">',
            '<button type="button" class="_nickname_1vemp_37" aria-haspopup="true" aria-expanded="false">',
            '<strong class="_name_1hyev_92">',
            '<span class="_truncate_dtc6c_2" style="overflow-wrap: break-word;">',
            '<img src="https://nng-phinf.pstatic.net/chzzk-role-d.png" alt="스트리머" width="18" height="18">',
            '<i class="_icon_dtc6c_17" style="width: 16px; height: 16px; margin-top: 1px;">',
            '<span class="blind">명예훈장</span>',
            "</i>",
            '<i class="_icon_dtc6c_17" style="width: 16px; margin-top: 1px; background-image: url(\'https://nng-phinf.pstatic.net/badge.PNG\');">',
            '<span class="blind">인증 마크</span>',
            "</i>",
            '<span class="_text_dtc6c_2">앰큐베이터</span>',
            "</span>",
            "</strong>",
            "</button>",
            '<span class="_text_1vemp_1">2025 치지직컵 2위 소감입니다</span>',
            "</div>",
            "</div>",
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    await waitForCondition(() => moderatorRows(dom.window.document).length === 1);

    openModeratorPanel(dom.window.document);
    const row = moderatorRows(dom.window.document)[0];
    // sr-only 뱃지 설명 없이 실제 닉네임만 수집된다.
    assert.equal(row.querySelector(".bcct-moderator-row__author").textContent, "앰큐베이터");
    // 본문에도 sr-only 텍스트가 섞이지 않는다.
    assert.equal(row.querySelector(".bcct-moderator-row__text").textContent, "2025 치지직컵 2위 소감입니다");
    assert.doesNotMatch(row.textContent, /명예훈장|인증 마크/);
});

test("role words in normal message text are not collected", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="normal-role-words" aria-label="viewer: 방장 텍스트">',
            '<span class="nickname">viewer</span>',
            '<span class="message" aria-label="방장이라고 말한 채팅">방장 streamer owner broadcaster words in chat only</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-box"));
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.equal(moderatorRows(dom.window.document).length, 0);
});

test("moderator trigger does not move into the chat input controls", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="manager-input-menu">',
            '<span class="badge" aria-label="manager"></span>',
            '<span class="nickname">manager</span>',
            '<span class="message">input controls should not own the trigger</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    dom.window.document
        .querySelector(".chat-list")
        .insertAdjacentHTML(
            "afterend",
            [
                '<div class="chat-input-controls" aria-label="chat input">',
                '<button class="chat-input-menu" type="button" aria-label="emoji menu">menu</button>',
                '<textarea aria-label="chat input"></textarea>',
                "</div>",
            ].join("")
        );

    loadChatTools(dom);

    await waitForCondition(() => moderatorRows(dom.window.document).length === 1);

    const trigger = dom.window.document.querySelector(".bcct-moderator-trigger");
    const menuButton = dom.window.document.querySelector(".chat-more");
    const inputControls = dom.window.document.querySelector(".chat-input-controls");
    assert.equal(inputControls.querySelector(".bcct-moderator-trigger"), null);
    assert.equal(trigger.parentElement, menuButton.parentElement);
    assert.equal(trigger.nextElementSibling, menuButton);
});

test("standalone chat places collection on the left without reparenting zoom or menu controls", async (t) => {
    const { dom, chrome } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    dom.reconfigure({ url: `https://chzzk.naver.com/live/${"a".repeat(32)}/chat` });
    const document = dom.window.document;
    const header = document.querySelector(".chat-header");
    header.style.position = "relative";
    header.innerHTML =
        '<h2>채팅</h2><div class="zoom"><button aria-label="채팅 크기 마이너스">−</button><span>100%</span><button aria-label="채팅 크기 플러스">+</button></div><div class="menu"><button class="chat-more" aria-label="더보기 메뉴">⋮</button></div>';
    const menu = header.querySelector(".menu");
    const nativeChildren = [...header.children];
    const nativeMarkup = header.innerHTML;
    const more = menu.firstElementChild;
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    const trigger = document.querySelector(".bcct-moderator-trigger");
    assert.equal(trigger.parentElement, header);
    assert.equal(trigger.dataset.bcctPopup, "1");
    assert.equal(more.parentElement, menu);
    assert.deepEqual(
        [...header.children].filter((node) => node !== trigger),
        nativeChildren
    );
    const style = dom.window.getComputedStyle(trigger);
    assert.equal(style.position, "absolute");
    assert.equal(style.left, "8px");
    assert.equal(style.top, "50%");
    trigger.click();
    const box = document.querySelector(".bcct-moderator-box");
    assert.equal(box.dataset.open, "1");
    assert.equal(dom.window.getComputedStyle(box).left, "8px");
    assert.equal(dom.window.getComputedStyle(box).right, "auto");
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsModeratorBoxEnabled: { newValue: false } }, "sync");
    }
    await waitForCondition(() => !document.querySelector(".bcct-moderator-trigger"));
    assert.deepEqual([...header.children], nativeChildren);
    assert.equal(more.parentElement, menu);
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsModeratorBoxEnabled: { newValue: true } }, "sync");
    }
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    assert.equal(document.querySelectorAll(".bcct-moderator-trigger").length, 1);
    assert.equal(document.querySelector(".bcct-moderator-trigger").parentElement, header);
    const replacement = document.createElement("div");
    replacement.className = "chat-header";
    replacement.style.position = "relative";
    replacement.innerHTML = nativeMarkup;
    header.replaceWith(replacement);
    document
        .querySelector(".chat-list")
        .insertAdjacentHTML("beforeend", '<div class="chat-row"><span class="message">새 채팅</span></div>');
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger")?.parentElement === replacement);
    assert.equal(document.querySelectorAll(".bcct-moderator-trigger").length, 1);
    assert.equal(replacement.querySelector(".chat-more").parentElement.className, "menu");
    dom.window.history.pushState({}, "", `/live/${"a".repeat(32)}`);
    await waitForCondition(
        () =>
            document.querySelector(".bcct-moderator-trigger")?.nextElementSibling ===
            replacement.querySelector(".chat-more")
    );
    assert.equal(document.querySelector(".bcct-moderator-trigger").hasAttribute("data-bcct-popup"), false);
});

for (const popup of [false, true]) {
    test(`idle ${popup ? "popup" : "live"} header replacements reconnect one working trigger and keep the open collection`, async (t) => {
        const { dom, chrome } = createPageDom(activityChat("header-test"));
        t.after(() => closeChatToolsDom(dom));
        if (popup) dom.reconfigure({ url: `https://chzzk.naver.com/live/${"a".repeat(32)}/chat` });
        const { document } = dom.window;
        const header = document.querySelector(".chat-header");
        const native = header.cloneNode(true);
        loadChatTools(dom);
        await waitForCondition(() => moderatorRows(document).length === 1);
        const box = document.querySelector(".bcct-moderator-box");
        const list = document.querySelector(".chat-list");
        const row = moderatorRows(document)[0];
        openModeratorPanel(document);
        assert.equal(box.dataset.open, "1");

        const replacement = native.cloneNode(true);
        header.replaceWith(replacement);
        await waitForCondition(() => replacement.querySelector(".bcct-moderator-trigger"));
        replacement.replaceChildren(...native.cloneNode(true).childNodes);
        await waitForCondition(() => replacement.querySelector(".bcct-moderator-trigger"));
        assert.equal(document.querySelector(".chat-list"), list);
        assert.equal(document.querySelector(".bcct-moderator-box"), box);
        assert.equal(moderatorRows(document)[0], row);
        assert.equal(document.querySelectorAll(".bcct-moderator-trigger").length, 1);
        const trigger = replacement.querySelector(".bcct-moderator-trigger");
        assert.equal(trigger.getAttribute("aria-expanded"), "true");
        assert.equal(
            popup ? trigger.parentElement : trigger.nextElementSibling,
            popup ? replacement : replacement.querySelector(".chat-more")
        );
        trigger.click();
        assert.equal(box.dataset.open, "0");

        replacement.replaceWith(native);
        await Promise.resolve();
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ chatToolsModeratorBoxEnabled: { newValue: false } }, "sync");
        }
        // A repair queued before OFF must not restore the trigger on the next 120 ms scan.
        await new Promise((resolve) => setTimeout(resolve, 220));
        assert.equal(document.querySelector(".bcct-moderator-trigger"), null);
        assert.equal(document.querySelector(".bcct-moderator-box"), null);
        assert.equal(native.querySelector(".chat-more").parentElement, native);
    });
}

test("moderator trigger moves to a native chat header that mounts later", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));

    const document = dom.window.document;
    const panelRoot = document.querySelector("aside.live_chatting_area");
    document.querySelector(".chat-header").remove();

    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    assert.equal(document.querySelector(".bcct-moderator-trigger").parentElement, panelRoot);

    panelRoot.insertAdjacentHTML(
        "afterbegin",
        [
            '<div class="chat-header">',
            "<strong>채팅</strong>",
            '<button class="chat-more" type="button" aria-label="더보기">⋮</button>',
            "</div>",
        ].join("")
    );
    document
        .querySelector(".chat-list")
        .insertAdjacentHTML("beforeend", '<div class="chat-row"><span class="message">새 채팅</span></div>');

    const mountedHeader = document.querySelector(".chat-header");
    await waitForCondition(() => mountedHeader.querySelector(".bcct-moderator-trigger"));

    const trigger = mountedHeader.querySelector(".bcct-moderator-trigger");
    const menuButton = mountedHeader.querySelector(".chat-more");
    assert.equal(trigger.nextElementSibling, menuButton);
});

test("a temporary header gap leaves native nickname buttons inside their messages", async (t) => {
    const { dom } = createPageDom(managerChat("매니저", "채팅", "header-gap"));
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    const header = document.querySelector(".chat-header");
    const next = header.cloneNode(true);
    const author = document.querySelector(".chat-list button");
    author.setAttribute("aria-label", "프로필 더보기");
    const originalParent = author.parentElement;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    header.remove();
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    assert.ok(author.parentElement === originalParent, "the original profile button must not become a header menu");
    assert.equal(document.querySelector(".chat-list .bcct-moderator-trigger"), null);
    document.querySelector("aside").prepend(next);
    await waitForCondition(() => next.querySelector(".bcct-moderator-trigger"));
    assert.equal(document.querySelectorAll(".bcct-moderator-trigger").length, 1);
    assert.equal(moderatorRows(document).length, 1);
});

test("cloning the active chat header and then turning collection off leaves only native controls", async (t) => {
    const { dom, chrome } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    const header = document.querySelector(".chat-header");
    loadChatTools(dom);
    await waitForCondition(() => header.querySelector(".bcct-moderator-trigger"));
    const copy = header.cloneNode(true);
    header.replaceWith(copy);
    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsModeratorBoxEnabled: { newValue: false } }, "sync");
    }
    assert.equal(copy.querySelector(".bcct-moderator-trigger"), null);
    assert.equal(copy.querySelector("[data-bcct-moderator-actions]"), null);
    assert.equal(copy.querySelector(".chat-more").parentElement, copy);
});

test("a cloned live aside replaces copied collection controls without duplicating rows", async (t) => {
    const { dom } = createPageDom(managerChat("매니저", "기존 안내", "copied"));
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const aside = document.querySelector("aside");
    const copy = aside.cloneNode(true);
    const inactive = copy.querySelector(".bcct-moderator-trigger");
    aside.replaceWith(copy);
    await waitForCondition(() => !inactive.isConnected && copy.querySelector(".bcct-moderator-trigger"));
    assert.equal(document.querySelectorAll(".bcct-moderator-trigger").length, 1);
    assert.equal(document.querySelectorAll(".bcct-moderator-box").length, 1);
    assert.deepEqual(collectedTexts(document), ["기존 안내"]);
    openModeratorPanel(document);
    assert.equal(copy.querySelector(".bcct-moderator-box").dataset.open, "1");
});

test("removing only the collection box recovers it without waiting for another message", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    loadChatTools(dom);
    await waitForCondition(() => document.querySelector(".bcct-moderator-box"));
    document.querySelector(".bcct-moderator-box").remove();
    await waitForCondition(() => document.querySelector(".bcct-moderator-box"));
    assert.equal(document.querySelectorAll(".bcct-moderator-trigger").length, 1);
    openModeratorPanel(document);
    assert.equal(document.querySelector(".bcct-moderator-box").dataset.open, "1");
});

test("a detached live aside releases its collection UI before the next same-channel chat log", async (t) => {
    const rows = managerChat("매니저", "그대로인 공지");
    const { dom } = createPageDom(rows);
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    const aside = document.querySelector("aside");
    const replacement = aside.cloneNode(true);
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    aside.remove();
    await waitForCondition(() => !aside.querySelector(".bcct-moderator-box"));
    assert.equal(aside.querySelector(".bcct-moderator-trigger"), null);
    assert.equal(aside.querySelector("[data-bcct-moderator-collected]"), null);
    document.body.append(replacement);
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    assert.deepEqual(collectedTexts(document), ["그대로인 공지"]);
    replacement.querySelector(".chat-list").insertAdjacentHTML("beforeend", rows);
    await waitForCondition(() => moderatorRows(document).length === 2);
    assert.deepEqual(collectedTexts(document), ["그대로인 공지", "그대로인 공지"]);
});

test("context loss at a late chat bridge event detaches bridge and page listeners", async (t) => {
    const { dom, chrome } = createPageDom(managerChat("운영자", "첫 공지", "first"));
    t.after(() => closeChatToolsDom(dom));
    const w = dom.window;
    chrome.runtime.id = "a".repeat(32);
    const added = t.mock.method(w, "addEventListener");
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(w.document).length === 1);
    const removed = t.mock.method(w, "removeEventListener");
    const bridge = "cheese-spanner:chat-timestamp-page-ready";
    chrome.runtime.id = undefined;
    w.dispatchEvent(new w.Event(bridge));
    assert.equal(w.document.querySelector(".bcct-moderator-box"), null);
    for (const event of [bridge, "cheese-spanner:chat-list-layout-page-ready", "pagehide", "pageshow"]) {
        const registration = added.mock.calls.find(({ arguments: [type, , options] }) => type === event && !options);
        assert.ok(registration, event);
        assert.ok(
            removed.mock.calls.some(
                ({ arguments: [type, listener] }) => type === event && listener === registration.arguments[1]
            ),
            event
        );
    }
});

test("an invalidated extension document releases chat filters, timers and collection without reactivation", async (t) => {
    const viewer = (id) =>
        `<div class="chat-row" data-chat-id="${id}"><span class="nickname">시청자</span><span class="message">숨길단어</span></div>`;
    const { dom, chrome } = createPageDom(viewer(1) + managerChat("운영자", "첫 공지", "first"), {
        chatKeywordFilterEnabled: true,
        chatKeywordFilterWords: "숨길단어",
    });
    t.after(() => closeChatToolsDom(dom));
    const { document, Event } = dom.window;
    const list = document.querySelector(".chat-list");
    const runtimeId = "a".repeat(32);
    chrome.runtime.id = runtimeId;
    const reads = [];
    loadChatTools(dom, { onParse: (row) => reads.push(row.dataset.chatId) });
    await waitForCondition(() => moderatorRows(document).length === 1);
    assert.ok(list.querySelector("[data-bcct-keyword-filtered]"));
    reads.length = 0;
    chrome.runtime.id = undefined;
    list.insertAdjacentHTML("afterbegin", viewer(2));
    await waitForCondition(() => !document.querySelector(".bcct-moderator-box"));
    assert.deepEqual(reads, []);
    assert.equal(list.querySelector("[data-bcct-keyword-filtered], [data-bcct-moderator-collected]"), null);
    assert.equal(document.querySelector(".bcct-moderator-box, .bcct-moderator-trigger"), null);
    chrome.runtime.id = runtimeId;
    dom.window.dispatchEvent(new Event("pageshow"));
    list.insertAdjacentHTML("beforeend", viewer(3) + managerChat("운영자", "둘째 공지", "second"));
    // 역할 재확인(100ms)과 목록 동기화(120ms + 다음 프레임)가 다시 예약되지 않아야 한다.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(reads, []);
    assert.equal(document.querySelector("[data-bcct-keyword-filtered], .bcct-moderator-box"), null);
});

test("added chat rows are processed without reparsing the whole list", async (t) => {
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="normal-before-add">',
            '<span class="nickname">viewer</span>',
            '<span class="message">기존 일반 채팅</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    let oldRowParses = 0;
    loadChatTools(dom, {
        onParse: (row) => {
            if (row.dataset.chatId === "normal-before-add") oldRowParses++;
        },
    });
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-box"));
    assert.ok(oldRowParses > 0, "initial rows are parsed before measuring incremental work");
    oldRowParses = 0;

    dom.window.document
        .querySelector(".chat-list")
        .insertAdjacentHTML(
            "beforeend",
            [
                '<div class="chat-row" data-chat-id="manager-added-incremental">',
                '<span class="badge" aria-label="매니저"></span>',
                '<span class="nickname">manager</span>',
                '<span class="message">증분 추가 수집</span>',
                "</div>",
            ].join("")
        );

    await waitForCondition(() => moderatorRows(dom.window.document).length === 1);

    assert.match(moderatorRows(dom.window.document)[0].textContent, /증분 추가 수집/);
    assert.equal(oldRowParses, 0, "existing rows are not parsed again while collecting the added row");
});

test("a new chat subtree skips extension UI, visits its next row and stops before an existing sibling", async (t) => {
    const { dom } = createPageDom(
        '<div class="chat-row" data-chat-id="existing"><span class="nickname">손님</span><span class="message">기존 본문</span></div>'
    );
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    let existingReads = 0;
    loadChatTools(dom, {
        onParse(row) {
            if (row.dataset.chatId === "existing") existingReads++;
        },
    });
    await waitForCondition(() => document.querySelector(".bcct-moderator-box") && existingReads > 0);
    existingReads = 0;
    const list = document.querySelector(".chat-list");
    list.insertAdjacentHTML(
        "afterbegin",
        "<section><section>" +
            managerChat("운영자", "첫 번째", "first") +
            '<div class="bcct-blind-reveal">' +
            managerChat("운영자", "도구 안쪽", "internal") +
            "</div></section><section>" +
            managerChat("운영자", "두 번째", "second") +
            "</section></section>"
    );
    await waitForCondition(() => moderatorRows(document).length >= 2);
    const seen = moderatorRows(document).map((row) => row.textContent);
    assert.equal(seen.length, 2);
    assert.ok(seen.some((text) => text.includes("첫 번째")));
    assert.ok(seen.some((text) => text.includes("두 번째")));
    assert.equal(existingReads, 0);
});

test("a unique structural row with an explicit id needs no discovery text walk on insertion or timestamp updates", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    let walks = 0;
    loadChatTools(dom, {
        onVisibleText: (element) => {
            if (element.dataset?.chatId === "explicit") walks++;
        },
    });
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger"));
    const list = document.querySelector(".chat-list");
    list.insertAdjacentHTML("beforeend", managerChat("운영자", "첫 공지", "explicit"));
    const message = list.querySelector('[class*="_chatting_message_"]');
    message.setAttribute("data-bcmt-time", "12:34");
    await waitForCondition(() => moderatorRows(document).length === 1);
    assert.deepEqual(collectedTexts(document), ["첫 공지"]);
    assert.equal(walks, 0);
});

test("panel toggles do not create a mutation feedback loop on the broad chat root", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));

    const chatList = dom.window.document.querySelector(".chat-list");
    chatList.removeAttribute("role");
    chatList.className = "_container_sg7hy_1";

    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));
    await new Promise((resolve) => setTimeout(resolve, 300));

    const trigger = dom.window.document.querySelector(".bcct-moderator-trigger");
    const originalGetAttribute = trigger.getAttribute.bind(trigger);
    let moderatorStateReads = 0;
    trigger.getAttribute = (name) => {
        if (name === "aria-expanded" || name === "aria-label") moderatorStateReads += 1;
        return originalGetAttribute(name);
    };

    trigger.click();
    await new Promise((resolve) => setTimeout(resolve, 700));

    assert.equal(moderatorStateReads, 2);
});

test("unrelated saves and collection display changes do not reparse chat, but changing a filter does", async (t) => {
    const rows = Array.from(
        { length: 24 },
        (_, i) =>
            `<div class="chat-row" data-chat-id="item-${i}"><span class="nickname">viewer</span><span class="message">${i % 2 ? "일반" : "숨김"}</span></div>`
    ).join("");
    const { dom, chrome } = createPageDom(rows, { chatToolsShowBlindEnabled: false });
    t.after(() => {
        dom.window.dispatchEvent(new dom.window.Event("pagehide"));
        dom.window.close();
    });
    const { document } = dom.window;
    let parses = 0;
    loadChatTools(dom, { onParse: () => parses++ });
    await waitForCondition(() => document.querySelector(".bcct-moderator-trigger") && parses >= 24);
    const box = document.querySelector(".bcct-moderator-box");
    const change = (key, newValue) => {
        parses = 0;
        for (const listener of chrome.testState.storageChangeListeners) listener({ [key]: { newValue } }, "sync");
        return parses;
    };
    const work = [
        change("skipSeconds", 17),
        change("chatToolsModeratorBoxHeight", 600),
        change("chatToolsMaxModeratorMessages", 50),
    ];
    assert.equal(box.style.getPropertyValue("--bcct-box-height"), "600px");
    // A delayed full chat scan would run after the 120 ms collection throttle.
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.deepEqual(work, [0, 0, 0]);
    assert.equal(parses, 0);
    assert.equal(document.querySelector(".bcct-moderator-box"), box);
    assert.equal(change("chatKeywordFilterWords", "숨김"), 24);
    assert.equal(document.querySelectorAll("[data-bcct-keyword-filtered]").length, 12);
    change("chatKeywordFilterEnabled", false);
    assert.equal(document.querySelectorAll("[data-bcct-keyword-filtered]").length, 0);
});

test("a capped batch of moderator messages renders the final list once", async (t) => {
    const initialRows = Array.from({ length: 20 }, (_, index) =>
        realChzzkChatRow({
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
            nickname: `manager-${index}`,
            text: `기존 운영자 안내 ${index}`,
            chatId: `manager-existing-${index}`,
        })
    ).join("");
    const { dom } = createPageDom(initialRows, {
        chatToolsShowBlindEnabled: false,
        chatToolsMaxModeratorMessages: 20,
    });
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(dom.window.document).length === 20);

    const list = dom.window.document.querySelector(".bcct-moderator-box__list");
    const originalAppendChild = list.appendChild.bind(list);
    let appendedRows = 0;
    list.appendChild = (node) => {
        if (node.classList?.contains("bcct-moderator-row")) appendedRows += 1;
        return originalAppendChild(node);
    };

    const addedRows = Array.from({ length: 10 }, (_, index) =>
        realChzzkChatRow({
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
            nickname: `new-manager-${index}`,
            text: `새 운영자 안내 ${index}`,
            chatId: `manager-added-batch-${index}`,
        })
    ).join("");
    dom.window.document.querySelector(".chat-list").insertAdjacentHTML("beforeend", addedRows);

    await waitForCondition(() =>
        moderatorRows(dom.window.document).some(
            (row) => row.querySelector(".bcct-moderator-row__text")?.textContent === "새 운영자 안내 9"
        )
    );

    assert.equal(moderatorRows(dom.window.document).length, 20);
    assert.ok(appendedRows <= 20, `expected one final render, got ${appendedRows} row appends`);
    assert.deepEqual(
        moderatorRows(dom.window.document).map((row) => row.querySelector(".bcct-moderator-row__text")?.textContent),
        [
            ...Array.from({ length: 10 }, (_, index) => `기존 운영자 안내 ${index + 10}`),
            ...Array.from({ length: 10 }, (_, index) => `새 운영자 안내 ${index}`),
        ]
    );
});

test("moderator box trims old messages at the configured maximum", async (t) => {
    const rows = Array.from({ length: 25 }, (_, index) =>
        [
            `<div class="chat-row" data-chat-id="manager-${index}">`,
            '<span class="badge" aria-label="매니저"></span>',
            `<span class="nickname">manager-${index}</span>`,
            `<span class="message">관리자 메시지 ${index}</span>`,
            "</div>",
        ].join("")
    ).join("");
    const { dom } = createPageDom(rows, { chatToolsMaxModeratorMessages: 20 });
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    await waitForCondition(() => moderatorRows(dom.window.document).length === 20);

    const collectedText = moderatorRows(dom.window.document)
        .map((row) => row.textContent)
        .join("\n");
    assert.doesNotMatch(collectedText, /관리자 메시지 0/);
    assert.match(collectedText, /관리자 메시지 24/);
});

test("moderator box height follows its option without changing the chat or the default stylesheet", async (t) => {
    const rows = Array.from({ length: 2 }, (_, index) =>
        [
            `<div class="chat-row" data-chat-id="manager-${index}">`,
            '<span class="badge" aria-label="매니저"></span>',
            `<span class="nickname">manager-${index}</span>`,
            `<span class="message">관리자 메시지 ${index}</span>`,
            "</div>",
        ].join("")
    ).join("");
    const { chrome, dom } = createPageDom(rows, { chatToolsModeratorBoxHeight: 600 });
    t.after(() => closeChatToolsDom(dom));
    loadChatTools(dom);
    const document = dom.window.document;
    await waitForCondition(() => moderatorRows(document).length === 2);
    const height = () => document.querySelector(".bcct-moderator-box")?.style.getPropertyValue("--bcct-box-height");
    await waitForCondition(() => height() === "600px");
    const chat = document.querySelector(".live_chatting_area");
    assert.equal(chat.getAttribute("style"), null, "the native chat keeps its own size");
    const css = document.getElementById("cheese-spanner-chat-tools-style").textContent;
    assert.match(css, /max-height:min\(var\(--bcct-box-height,420px\), calc\(100vh - 120px\)\)/);
    assert.match(css, /max-height:calc\(var\(--bcct-box-height,420px\) - 144px\)/);
    for (const [value, expected] of [
        [420, ""],
        [240, "240px"],
        [9999, "720px"],
    ]) {
        for (const listener of [...chrome.testState.storageChangeListeners])
            listener({ chatToolsModeratorBoxHeight: { newValue: value } }, "sync");
        await waitForCondition(() => height() === expected);
    }
});

test("feature init removes the legacy moderator cache key from storage.local", async (t) => {
    // 제거된 「방송 중 모아보기 유지」 옵션이 storage.local 에 남긴 잔존 캐시가
    // 기능 초기화 시 한 번 지워져야 한다.
    const { chrome, dom } = createPageDom("", undefined, {
        [MODERATOR_CACHE_STORAGE_KEY]: { version: 1, entries: { "live:test-channel": { messages: [] } } },
        keepThisKey: 1,
    });
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    await waitForCondition(() => !Object.hasOwn(chrome.testState.local, MODERATOR_CACHE_STORAGE_KEY));
    // 다른 키는 건드리지 않는다.
    assert.equal(chrome.testState.local.keepThisKey, 1);
});

test("chat tools toggle independently and stop the runtime when both are disabled", async (t) => {
    const { chrome, dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="manager-enabled">',
            '<span class="badge" aria-label="매니저"></span>',
            '<span class="nickname">manager</span>',
            '<span class="message">활성 상태 메시지</span>',
            "</div>",
            '<div class="chat-row" data-chat-id="blind-enabled">',
            '<span class="message">블라인드 처리된 메시지입니다.</span>',
            '<span style="display:none">숨겨진 원문</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(
        () => moderatorRows(dom.window.document).length === 1 && dom.window.document.querySelector(".bcct-blind-reveal")
    );

    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsShowBlindEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.ok(dom.window.document.querySelector(".bcct-moderator-box"));
    assert.equal(dom.window.document.querySelector(".bcct-blind-reveal"), null);

    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ chatToolsModeratorBoxEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.equal(dom.window.document.querySelector(".bcct-moderator-box"), null);
    assert.equal(dom.window.document.querySelector(".bcct-moderator-trigger"), null);
    assert.equal(dom.window.document.querySelector("[data-bcct-moderator-actions]"), null);
    assert.equal(dom.window.document.querySelector(".chat-more").parentElement.className, "chat-header");

    dom.window.document
        .querySelector(".chat-list")
        .insertAdjacentHTML(
            "beforeend",
            [
                '<div class="chat-row" data-chat-id="manager-disabled">',
                '<span class="badge" aria-label="매니저"></span>',
                '<span class="message">비활성 상태 메시지</span>',
                "</div>",
            ].join("")
        );
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.equal(dom.window.document.querySelector(".bcct-moderator-box"), null);
});

test("moderator collection reconnects after a pinned chat root is wholly replaced", async (t) => {
    // 재현: 채팅 접기/펼치기·플레이어 모드 전환 등으로 채팅 메시지 목록(chat root)
    // 노드가 통째로 새 노드로 교체되면, 옛 root를 관찰하던 observer는 새 메시지
    // mutation을 못 받아 syncChatTools가 영영 안 돌고 트리거가 복구되지 않았다.
    const { dom } = createPageDom(
        [
            '<div class="chat-row" data-chat-id="seed-1">',
            '<span class="nickname">viewer</span>',
            '<span class="message">첫 메시지</span>',
            "</div>",
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);

    // 첫 sync에서 트리거가 붙는다.
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));

    const document = dom.window.document;
    const area = document.querySelector(".live_chatting_area");
    const oldList = document.querySelector(".chat-list");

    // 트리거/액션 그룹을 제거해 "버튼이 사라진" 상태를 만든다. 재연결 로직이
    // 없으면 이 뒤로 새 메시지가 와도 옛 분리 노드만 관찰해 복구되지 않는다.
    document.querySelector("[data-bcct-moderator-actions]")?.remove();
    assert.equal(document.querySelector(".bcct-moderator-trigger"), null);

    // chat root 노드를 통째로 새 노드로 교체한다(옛 노드는 DOM에서 분리).
    oldList.remove();
    const newList = document.createElement("div");
    newList.className = "chat-list _container_sg7hy_1 _exist_fixed_message_sg7hy_83";
    newList.setAttribute("role", "log");
    newList.innerHTML = '<div class="_wrapper_sg7hy_25"></div>';
    area.appendChild(newList);

    // 새 pinned root의 wrapper에 data-chat-id 없는 실제 매니저 행이 도착한다.
    const wrapper = newList.querySelector("._wrapper_sg7hy_25");
    wrapper.insertAdjacentHTML(
        "beforeend",
        realChzzkChatRow({
            badgeImg:
                '<img src="https://nng-phinf.pstatic.net/chzzk-role-reconnect.png" alt="채팅 운영자" width="18" height="18">',
            nickname: "교체 후 매니저",
            text: "교체 후 실제 수집",
        })
    );

    // 재연결 감시가 분리를 감지해 새 root로 옮겨 타고 full-scan이 돌아
    // 트리거가 다시 붙고 새 매니저 메시지가 실제로 수집되어야 한다.
    await waitForCondition(
        () => document.querySelector(".bcct-moderator-trigger") && moderatorRows(document).length === 1
    );

    const trigger = document.querySelector(".bcct-moderator-trigger");
    assert.equal(trigger.tagName, "BUTTON");
    const sourceRow = wrapper.querySelector("._item_sg7hy_7");
    const collectedSource = wrapper.querySelector("[data-bcct-moderator-collected]");
    assert.equal(sourceRow.hasAttribute("data-chat-id"), false);
    assert.ok(collectedSource);
    assert.ok(sourceRow.contains(collectedSource));
    assert.equal(wrapper.hasAttribute("data-bcct-moderator-collected"), false);
    assert.equal(newList.hasAttribute("data-bcct-moderator-collected"), false);
    const collected = moderatorRows(document)[0];
    assert.equal(collected.querySelector(".bcct-moderator-row__author").textContent, "교체 후 매니저");
    assert.equal(collected.querySelector(".bcct-moderator-row__text").textContent, "교체 후 실제 수집");
});

test("blind originals retain role words, including exact role names", async (t) => {
    for (const text of ["운영자 뭐함", "방송자", "manager"]) {
        const { dom } = createPageDom(
            '<div class="chat-row" data-chat-id="role-original"><span class="nickname">viewer</span><span class="message">블라인드 처리된 메시지입니다.</span><span class="original-text" hidden>' +
                text +
                '</span><span class="nickname" hidden>다른 배지 설명</span></div>'
        );
        t.after(() => closeChatToolsDom(dom));
        loadChatTools(dom);
        await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));
        assert.equal(dom.window.document.querySelector(".bcct-blind-reveal")?.textContent, text);
    }
});

test("late original attributes reveal and update only the affected blind row", async (t) => {
    const { dom } = createPageDom(
        '<div class="chat-row" data-chat-id="late-original"><span class="nickname">viewer</span><span class="message">블라인드 처리된 메시지입니다.</span></div>'
    );
    t.after(() => closeChatToolsDom(dom));
    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));
    const row = dom.window.document.querySelector('[data-chat-id="late-original"]');
    row.setAttribute("data-message-original", "뒤늦게 전달된 원문");
    await waitForCondition(() => row.querySelector(".bcct-blind-reveal")?.textContent === "뒤늦게 전달된 원문");
    row.setAttribute("data-message-original", "변경된 원문");
    await waitForCondition(() => row.querySelector(".bcct-blind-reveal")?.textContent === "변경된 원문");
    row.removeAttribute("data-message-original");
    await waitForCondition(() => !row.querySelector(".bcct-blind-reveal"));
    assert.equal(row.querySelector("[data-bcct-blind-masked]"), null);
});

test("blind originals survive row replacement only with matching message identity and author", async (t) => {
    for (const variant of ["same", "different-id", "different-author", "no-id", "different-index"]) {
        const id = variant === "no-id" ? "" : 'data-chat-id="remount-original"';
        const { dom } = createPageDom(
            '<div class="chat-row" ' +
                id +
                ' data-index="1"><span class="nickname">viewer</span><span class="message">교체 전 원문</span></div>'
        );
        t.after(() => closeChatToolsDom(dom));
        loadChatTools(dom);
        await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));
        const row = dom.window.document.querySelector(".chat-row");
        const replacement = row.cloneNode(true);
        replacement.querySelector(".message").textContent = "블라인드 처리된 메시지입니다.";
        if (variant === "different-id") replacement.dataset.chatId = "another";
        if (variant === "different-author") replacement.querySelector(".nickname").textContent = "another viewer";
        if (variant === "different-index") replacement.dataset.index = "2";
        row.replaceWith(replacement);
        // Observer sync is throttled at 120ms; wait beyond it for negative assertions.
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(
            replacement.querySelector(".bcct-blind-reveal")?.textContent || null,
            variant === "same" ? "교체 전 원문" : null,
            variant
        );
    }
});

test("original cache is bounded and is cleared on root replacement and runtime reset", async (t) => {
    const { dom } = createPageDom("");
    t.after(() => closeChatToolsDom(dom));
    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));
    const store = dom.window.CheeseSpanner.chatTools.createMessageStore();
    const list = dom.window.document.querySelector(".chat-list");
    store.adoptRoot(list);
    const row = dom.window.document.createElement("div");
    row.innerHTML = '<span class="message"></span>';
    const textEl = row.firstElementChild;
    for (let index = 0; index <= 500; index++) {
        row.dataset.chatId = String(index);
        store.cacheOriginal(row, { author: "viewer", text: "원문 " + index, textEl, isBlind: false });
    }
    const replacement = row.cloneNode(true);
    const parsed = { author: "viewer", textEl: replacement.firstElementChild, isBlind: true };
    replacement.dataset.chatId = "0";
    assert.equal(store.originalText(replacement, parsed), "", "oldest identity is evicted");
    replacement.dataset.chatId = "500";
    assert.equal(store.originalText(replacement, parsed), "원문 500");
    store.resetRoot();
    store.adoptRoot(list);
    assert.equal(store.originalText(replacement, parsed), "", "reset cannot reuse the old session");
    store.cacheOriginal(row, { author: "viewer", text: "새 원문", textEl, isBlind: false });
    store.adoptRoot(dom.window.document.createElement("div"));
    assert.equal(store.originalText(replacement, parsed), "", "another root cannot reuse an original");
});

test("changing only a message ID cannot seed the next identity with the old original", async (t) => {
    const { dom } = createPageDom(
        '<div class="chat-row" data-chat-id="old"><span class="message">이전 원문</span></div>'
    );
    t.after(() => closeChatToolsDom(dom));
    loadChatTools(dom);
    await waitForCondition(() => dom.window.document.querySelector(".bcct-moderator-trigger"));
    const store = dom.window.CheeseSpanner.chatTools.createMessageStore();
    store.adoptRoot(dom.window.document.querySelector(".chat-list"));
    const row = dom.window.document.querySelector(".chat-row");
    const parsed = { author: "viewer", text: "이전 원문", textEl: row.firstElementChild, isBlind: false };
    store.cacheOriginal(row, parsed);
    row.dataset.chatId = "new";
    store.cacheOriginal(row, parsed);
    const replacement = row.cloneNode(true);
    assert.equal(
        store.originalText(replacement, { ...parsed, isBlind: true, textEl: replacement.firstElementChild }),
        ""
    );
});

// 2026-10-30 실측: 이모티콘만 보낸 본문은 span > button > img(alt="", title 없음)뿐이에요.
function renderedBodySummary(textEl) {
    return Array.from(textEl.childNodes, (node) =>
        node.nodeType === 1 && node.tagName === "IMG"
            ? { src: node.getAttribute("src"), alt: node.getAttribute("alt"), referrer: node.referrerPolicy }
            : node.nodeValue
    );
}

test("an emoticon-only moderator chat reaches the panel with inline emoticon images and safe fallbacks", async (t) => {
    const icon = "https://ssl.pstatic.net/static/nng/glive/icon";
    const emoticon = (file) =>
        `<button type="button" class="_button_w9pvh_18"><img alt="" width="24" height="24" src="${icon}/${file}.png"></button>`;
    const untrusted =
        '<button type="button" class="_button_w9pvh_18"><img alt="외부" width="24" height="24" src="https://evil.example/a.png"></button>';
    const { dom } = createPageDom(
        [
            activityChat("emo-1", "안내 담당", emoticon("c_57").repeat(2)),
            activityChat("emo-2", "안내 담당", `반가워요 ${emoticon("f_32")}`),
            activityChat("emo-3", "안내 담당", `확인 ${untrusted}`),
        ].join("")
    );
    t.after(() => closeChatToolsDom(dom));

    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(dom.window.document).length === 3);

    openModeratorPanel(dom.window.document);
    const rows = moderatorRows(dom.window.document);
    assert.deepEqual(
        rows.map((row) => [
            row.querySelector(".bcct-moderator-row__author").textContent,
            renderedBodySummary(row.querySelector(".bcct-moderator-row__text")),
        ]),
        [
            [
                "안내 담당",
                [
                    { src: `${icon}/c_57.png`, alt: "[이모티콘:c_57]", referrer: "no-referrer" },
                    { src: `${icon}/c_57.png`, alt: "[이모티콘:c_57]", referrer: "no-referrer" },
                ],
            ],
            ["안내 담당", ["반가워요 ", { src: `${icon}/f_32.png`, alt: "[이모티콘:f_32]", referrer: "no-referrer" }]],
            ["안내 담당", ["확인 [이모티콘:외부]"]],
        ]
    );

    // 이미지 로딩 실패 시 alt 토큰 텍스트로 안전하게 폴백한다.
    const failedImg = rows[1].querySelector("img.bcct-moderator-row__emoticon");
    failedImg.dispatchEvent(new dom.window.Event("error"));
    assert.equal(rows[1].querySelector("img.bcct-moderator-row__emoticon"), null);
    assert.equal(rows[1].querySelector(".bcct-moderator-row__text").textContent, "반가워요 [이모티콘:f_32]");
});

// 이름도 src도 없던 본문 이미지에 src가 늦게 붙으면, 첫 파싱의 빈 토큰과 채워진 토큰을 두 메시지로 기록하지 않아요.
// src 속성은 현재 observer 감시 대상이 아니므로 안정화 확인의 재파싱이 마지막 상태를 읽어야 해요.
test("a moderator emoticon whose src arrives late reaches the panel once with its final image", async (t) => {
    const iconSrc = "https://ssl.pstatic.net/static/nng/glive/icon/c_57.png";
    const { dom } = createPageDom(
        realChzzkChatRow({
            nickname: "안내 담당",
            text: '<button type="button" class="_button_w9pvh_18"><img alt="" width="24" height="24"></button>',
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
            nicknameColor: "",
        })
    );
    t.after(() => closeChatToolsDom(dom));
    let filled = false;
    loadChatTools(dom, {
        onParse(row) {
            if (filled) return;
            filled = true;
            dom.window.setTimeout(() => {
                row.querySelector("._text_1vemp_1 img").setAttribute("src", iconSrc);
            }, 0);
        },
    });
    await waitForCondition(() => moderatorRows(dom.window.document).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 400));

    openModeratorPanel(dom.window.document);
    assert.deepEqual(
        moderatorRows(dom.window.document).map((row) =>
            renderedBodySummary(row.querySelector(".bcct-moderator-row__text"))
        ),
        [[{ src: iconSrc, alt: "[이모티콘:c_57]", referrer: "no-referrer" }]]
    );
});

test("a moderator emoticon initially collected with alt only updates its panel row when a valid src arrives on remount", async (t) => {
    const iconSrc = "https://ssl.pstatic.net/static/nng/glive/icon/face.png";
    const rowHtml = (src) =>
        realChzzkChatRow({
            chatId: "late-emoticon-remount",
            nickname: "안내 담당",
            text: `공지 <button type="button" class="_button_w9pvh_18"><img alt="face" width="24" height="24"${src ? ` src="${src}"` : ""}></button>`,
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
            nicknameColor: "",
        });
    const { dom } = createPageDom(rowHtml(""));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    const panelRow = moderatorRows(document)[0];
    assert.deepEqual(renderedBodySummary(panelRow.querySelector(".bcct-moderator-row__text")), [
        "공지 [이모티콘:face]",
    ]);

    const list = document.querySelector(".chat-list");
    list.innerHTML = rowHtml(iconSrc);
    await waitForCondition(() =>
        Boolean(moderatorRows(document)[0]?.querySelector("img.bcct-moderator-row__emoticon"))
    );
    assert.equal(moderatorRows(document).length, 1);
    assert.equal(moderatorRows(document)[0], panelRow);
    assert.deepEqual(renderedBodySummary(panelRow.querySelector(".bcct-moderator-row__text")), [
        "공지 ",
        { src: iconSrc, alt: "[이모티콘:face]", referrer: "no-referrer" },
    ]);
});

// 행·img 노드를 그대로 두고 본문 이모티콘 src만 바꾸는 재사용도 실제 observer가 그 행을 다시 처리해야 해요.
// 닉네임 영역 배지 src 변경은 본문 정체성을 바꾸지 않으므로 같은 기록으로 남아요(대조).
test("a src-only body emoticon change is reparsed through the chat observer, unlike a nickname badge change", async (t) => {
    const icon = "https://ssl.pstatic.net/static/nng/glive";
    const { dom } = createPageDom(
        realChzzkChatRow({
            nickname: "안내 담당",
            text: `<button type="button" class="_button_w9pvh_18"><img alt="" width="24" height="24" src="${icon}/icon/c_57.png"></button>`,
            badgeImg: [
                '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
                `<img src="${icon}/badge/cheatkey_24m.png" alt="">`,
            ].join(""),
            nicknameColor: "",
        })
    );
    t.after(() => closeChatToolsDom(dom));
    loadChatTools(dom);
    const document = dom.window.document;
    const panelEmoticons = () =>
        moderatorRows(document).map((row) =>
            Array.from(row.querySelectorAll(".bcct-moderator-row__text img"), (img) => img.getAttribute("src"))
        );
    await waitForCondition(() => moderatorRows(document).length === 1);
    const row = document.querySelector("._item_sg7hy_7");
    const bodyImg = row.querySelector("._text_1vemp_1 img");

    row.querySelector("img[src*='cheatkey']").setAttribute("src", `${icon}/badge/cheatkey_36m.png`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(panelEmoticons(), [[`${icon}/icon/c_57.png`]], "a nickname badge src change is the same message");

    // 같은 파일 이름의 다른 경로: 표시는 같아도 다른 이미지예요.
    bodyImg.setAttribute("src", `${icon}/other/c_57.png`);
    await waitForCondition(() => moderatorRows(document).length === 2, { timeoutMs: 1500 });
    bodyImg.setAttribute("src", `${icon}/icon/f_32.png`);
    await waitForCondition(() => moderatorRows(document).length === 3, { timeoutMs: 1500 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    openModeratorPanel(document);
    assert.deepEqual(panelEmoticons(), [
        [`${icon}/icon/c_57.png`],
        [`${icon}/other/c_57.png`],
        [`${icon}/icon/f_32.png`],
    ]);
});

// 목록 root가 통째로 다시 그려질 때 ID 없는 운영자 메시지의 본문 이미지가 이름·src 없이 먼저 붙으면 안정화를
// 기다려요. 그 사이 실제 scan이 끝나도 같은 메시지의 기록·읽음이 이어지고, 그 뒤 도착한 같은 내용은 새 기록이에요.
test("a redrawn id-less moderator row with a loading body image keeps its read record through the observer", async (t) => {
    const icon = "https://ssl.pstatic.net/static/nng/glive";
    const loadingRow = () =>
        realChzzkChatRow({
            nickname: "안내 담당",
            text: '<button type="button" class="_button_w9pvh_18"><img alt="" width="24" height="24"></button>',
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
        });
    const { dom } = createPageDom(
        realChzzkChatRow({
            nickname: "안내 담당",
            text: `<button type="button" class="_button_w9pvh_18"><img alt="" width="24" height="24" src="${icon}/icon/c_57.png"></button>`,
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
        })
    );
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 1);
    installModeratorViewport(dom);
    openModeratorPanel(document);
    await waitForCondition(() => unreadCount(document) === 0);
    openModeratorPanel(document);

    const oldList = document.querySelector(".chat-list");
    const nextList = oldList.cloneNode(false);
    nextList.innerHTML = loadingRow();
    oldList.replaceWith(nextList);
    await new Promise((resolve) => setTimeout(resolve, 350));
    nextList.querySelector("._text_1vemp_1 img").setAttribute("src", `${icon}/icon/c_57.png`);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(moderatorRows(document).length, 1, "the redrawn row is the existing record");
    assert.equal(unreadCount(document), 0, "read state is kept");

    // 대조: 첫 hydration 뒤 실제로 도착한 같은 내용의 메시지는 새 미확인 기록이에요.
    nextList.insertAdjacentHTML("beforeend", loadingRow());
    await new Promise((resolve) => setTimeout(resolve, 350));
    nextList.lastElementChild.querySelector("._text_1vemp_1 img").setAttribute("src", `${icon}/icon/c_57.png`);
    await waitForCondition(() => moderatorRows(document).length === 2 && unreadCount(document) === 1);
});

test("redrawn identical id-less moderator rows keep their own originals when the first image loads late", async (t) => {
    const icon = "https://ssl.pstatic.net/static/nng/glive";
    const imageRow = (src) =>
        realChzzkChatRow({
            nickname: "안내 담당",
            nicknameColor: "",
            text: `<button type="button" class="_button_w9pvh_18"><img alt="" width="24" height="24"${src ? ` src="${src}"` : ""}></button>`,
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
        });
    const { dom } = createPageDom(imageRow(`${icon}/icon/c_57.png`) + imageRow(`${icon}/icon/c_57.png`));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 2);
    installModeratorViewport(dom);

    // 같은 백로그를 새 root로 다시 그리면서 첫 행만 본문 이미지가 아직 로딩 중이에요.
    const oldList = document.querySelector(".chat-list");
    const nextList = oldList.cloneNode(false);
    nextList.innerHTML = imageRow("") + imageRow(`${icon}/icon/c_57.png`);
    oldList.replaceWith(nextList);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const [first, second] = nextList.children;
    first.querySelector("._text_1vemp_1 img").setAttribute("src", `${icon}/icon/c_57.png`);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(moderatorRows(document).length, 2, "the redrawn rows are the existing records");

    first.querySelector("._nickname_o04z9_57").style.color = "rgb(11, 22, 33)";
    second.querySelector("._nickname_o04z9_57").style.color = "rgb(44, 55, 66)";
    await waitForCondition(
        () =>
            moderatorRows(document)[0].querySelector(".bcct-moderator-row__author").style.color === "rgb(11, 22, 33)" &&
            moderatorRows(document)[1].querySelector(".bcct-moderator-row__author").style.color === "rgb(44, 55, 66)"
    );
});

test("an id-less list emptied row by row in one observer batch does not merge a repeated notice", async (t) => {
    // 행을 하나씩 지우면 한 observer 배치에 제거 레코드가 여러 개 와요. 다시 받은 백로그가 "나"부터 시작하면
    // 그 뒤의 "가"는 빠진 앞 기록이 아니라 같은 문구의 새 공지예요.
    const notice = (text) =>
        realChzzkChatRow({
            nickname: "같은 관리자",
            nicknameColor: "",
            text,
            badgeImg: '<img src="https://nng-phinf.pstatic.net/manager.png" alt="채팅 운영자">',
        });
    const { dom } = createPageDom(notice("공지 가") + notice("공지 나"));
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 2);
    installModeratorViewport(dom);
    const list = document.querySelector(".chat-list");

    for (const row of Array.from(list.children)) row.remove();
    await new Promise((resolve) => setTimeout(resolve, 150));
    list.innerHTML = notice("공지 나") + notice("공지 가");
    await waitForCondition(() => moderatorRows(document).length === 3);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(collectedTexts(document), ["공지 가", "공지 나", "공지 가"]);
    assert.equal(unreadCount(document), 3);

    const [redrawn, repeated] = list.children;
    redrawn.querySelector("._nickname_o04z9_57").style.color = "rgb(11, 22, 33)";
    repeated.querySelector("._nickname_o04z9_57").style.color = "rgb(44, 55, 66)";
    await waitForCondition(
        () =>
            moderatorRows(document)[1].querySelector(".bcct-moderator-row__author").style.color === "rgb(11, 22, 33)" &&
            moderatorRows(document)[2].querySelector(".bcct-moderator-row__author").style.color === "rgb(44, 55, 66)"
    );
    assert.equal(moderatorRows(document)[0].querySelector(".bcct-moderator-row__author").style.color, "");
});

test("an id-less list emptied row by row keeps one record per message when refilled in the same order", async (t) => {
    // 대조: 같은 순서로 다시 받은 백로그는 제거 레코드가 여러 개여도 기존 기록으로 이어요.
    const notice = (text) => managerChat("같은 관리자", text);
    const backlog = notice("공지 가") + notice("공지 나") + notice("공지 가");
    const { dom } = createPageDom(backlog);
    t.after(() => closeChatToolsDom(dom));
    const document = dom.window.document;
    loadChatTools(dom);
    await waitForCondition(() => moderatorRows(document).length === 3);
    const list = document.querySelector(".chat-list");

    for (const row of Array.from(list.children)) row.remove();
    await new Promise((resolve) => setTimeout(resolve, 150));
    list.innerHTML = backlog;
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(collectedTexts(document), ["공지 가", "공지 나", "공지 가"]);
    assert.equal(unreadCount(document), 3);
});

test("same-broadcast fragment navigation keeps a detached notice and does not mark read messages unread", async (t) => {
    const { dom } = createPageDom(activityChat("detached") + activityChat("visible"));
    t.after(() => closeChatToolsDom(dom));
    const { document } = dom.window;
    loadChatTools(dom);
    evalRepoScript(dom, "features", "routeBridgePage.js");
    await waitForCondition(() => collectedTexts(document).length === 2);
    const viewport = installModeratorViewport(dom);
    openModeratorPanel(document);
    await waitForCondition(() => unreadCount(document) === 1);
    viewport.scrollTop = viewport.scrollTop ? 0 : 40;
    viewport.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => unreadCount(document) === 0);
    openModeratorPanel(document);
    document.querySelector('.chat-list [data-chat-id="detached"]').remove();
    const detected = new Promise((resolve) =>
        dom.window.addEventListener("cheese-spanner:routechange:detected", resolve, { once: true })
    );
    dom.window.location.hash = "#same-live";
    await detected;
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.deepEqual(collectedTexts(document).sort(), ["detached", "visible"]);
    assert.equal(unreadCount(document), 0);
});
