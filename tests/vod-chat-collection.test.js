const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const {
    createFakeChrome,
    evalRepoScript,
    dispatchTrusted,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const TRIGGER = ".bcct-moderator-trigger";
const TIME = ".bcct-moderator-row__time";
const ROW = ".bcct-moderator-row";
const DIVIDER = ".bcct-moderator-unread-divider";
const USER = "c".repeat(32);
const START = Date.UTC(2025, 4, 5);

function fixture(t, options = {}) {
    const dom = new JSDOM(
        `<!doctype html><body>
        <div class="pzp-pc pzp-pc--vod"><video></video></div>
        <aside id="vod-aside"><div class="_container_tdctj_2">
            <div class="_header_tdctj_9"><h2>채팅</h2><div class="_buttons_tdctj_29"><button class="_menu_button_tdctj_36">더보기 메뉴</button></div></div>
            <div role="log"></div>
        </div></aside></body>`,
        { url: "https://chzzk.naver.com/video/111", runScripts: "outside-only", pretendToBeVisual: true }
    );
    const { window } = dom;
    const { document } = window;
    const query = (selector) => document.querySelector(selector);
    const all = (selector) => Array.from(document.querySelectorAll(selector));
    const video = query("video");
    Object.defineProperty(video, "duration", { value: 7200 });
    video.currentTime = 15;
    const chrome = createFakeChrome({
        sync: { vodChatCollectionEnabled: true, chatToolsMaxModeratorMessages: 20, ...options },
    });
    window.chrome = chrome;
    const requests = [];
    window.fetch = (url) => requests.push(url);
    const set = (values) => {
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
            changes[key] = { oldValue: chrome.testState.sync[key], newValue: value };
            chrome.testState.sync[key] = value;
        }
        for (const listener of [...chrome.testState.storageChangeListeners]) listener(changes, "sync");
    };
    function mount(videoNo) {
        const log = document.createElement("div");
        log.setAttribute("role", "log");
        log.innerHTML = '<div class="_list_tdctj_127"><div class="_list_bottom_tdctj_154"></div></div>';
        const list = log.firstElementChild;
        const root = { tag: 3, stateNode: {} };
        root.stateNode.current = root;
        const owner = { memoizedProps: { videoNo }, return: root };
        list.__reactFiber$vod = { stateNode: list, return: owner };
        list.__reactProps$vod = {};
        query('[role="log"]').replaceWith(log);
        return { list, owner, log };
    }
    const native = mount(111);
    function append(
        position,
        {
            text = "공지",
            nickname = "운영진",
            role = "streaming_chat_manager",
            grade = null,
            status = "NORMAL",
            key = "k" + position,
            user = USER,
            body = text,
            reuse = null,
        } = {}
    ) {
        const row = reuse || document.createElement("div");
        row.className = "_item_tdctj_142";
        row.innerHTML = `<div class="_container_jbnq0_1"><div class="_chatting_message_jbnq0_21">
            <button class="_nickname_jbnq0_33" type="button" aria-haspopup="true" aria-expanded="false"><span class="_is_message_a6uv5_5"><span class="_nickname_a6uv5_43">${nickname}</span></span></button>
            <span class="_text_jbnq0_1">${body}</span></div></div>`;
        row.__reactProps$vod = {
            children: {
                props: {
                    chatMessage: {
                        user,
                        key,
                        time: START + position,
                        playerMessageTime: position,
                        status,
                        originalContent: text,
                        content: text,
                        profile: {
                            userIdHash: user,
                            nickname,
                            userRoleCode: role,
                            verifiedMark: Boolean(grade),
                            verifiedMarkType: grade,
                        },
                    },
                },
            },
        };
        if (!reuse) query("._list_tdctj_127").append(row);
        return row;
    }
    for (const file of [
        "shared/settings.js",
        "shared/data.js",
        "content.js",
        "shared/uiTheme.js",
        "features/routeBridgePage.js",
        "features/chatTimestampPage.js",
        "features/chatTools/listLayoutPage.js",
        "features/chatTools/badges.js",
        "features/chatTools/parser.js",
        "features/chatTools/messageStore.js",
        "features/chatTools/vodCollection.js",
        "features/chatTools/panel.js",
        "features/chatTools.js",
    ])
        evalRepoScript(dom, file);
    document.dispatchEvent(new window.Event("DOMContentLoaded"));
    t.after(() => {
        window.dispatchEvent(new window.Event("pagehide"));
        window.close();
        assert.deepEqual(requests, []);
        assert.deepEqual(chrome.testState.local, {});
        assert.deepEqual(chrome.testState.runtimeMessages, []);
    });
    return {
        dom,
        window,
        document,
        query,
        all,
        video,
        set,
        mount,
        append,
        ...native,
        async open(count) {
            await waitForCondition(() =>
                query(TRIGGER)
                    ?.getAttribute("aria-label")
                    ?.includes("모아보기 " + count + "개")
            );
            if (query(TRIGGER).getAttribute("aria-expanded") !== "true") query(TRIGGER).click();
            assert.equal(query(".bcct-moderator-box").dataset.open, "1");
        },
        times: () => all(TIME).map((node) => node.textContent),
        click: (node) => dispatchTrusted(node, new window.MouseEvent("click", { bubbles: true })),
    };
}

test("VOD uses the same badge selection, validates the subscription and preserves collected messages on deselection", async (t) => {
    const f = fixture(t);
    const src = "https://nng-phinf.pstatic.net/glive/subscription/badge/" + "d".repeat(32) + "/2/12_1792590578964.png";
    function subscriber(position) {
        const row = f.append(position, { role: "common_user" });
        row.querySelector("button").insertAdjacentHTML("afterbegin", '<img src="' + src + '?type=f40_40" alt="">');
        row.__reactProps$vod.children.props.chatMessage.profile.streamingProperty = {
            subscription: { badge: { imageUrl: src } },
        };
    }
    subscriber(11000);
    await f.open(0);
    f.set({ chatToolsCollectionBadges: "sub2-12" });
    await f.open(1);
    subscriber(9000);
    await f.open(2);
    assert.deepEqual(f.times(), ["00:00:09", "00:00:11"]);
    f.set({ chatToolsCollectionBadges: "manager" });
    subscriber(17000);
    f.append(18000);
    await f.open(3);
    assert.deepEqual(f.times(), ["00:00:09", "00:00:11", "00:00:18"]);
});

test("a replay preserves the ninth active badge and bounds additional images", async (t) => {
    const f = fixture(t, { chatToolsCollectionBadges: "cheat12" });
    const row = f.append(1000, { role: "common_user" });
    const cdn = "https://ssl.pstatic.net/static/nng/glive/badge/";
    const images = [1, 2, 3, 6, 9, 18, 24, 30, 12, 36].map((n) => cdn + "cheatkey_" + n + "m.png");
    row.querySelector("button").insertAdjacentHTML(
        "afterbegin",
        images.map((url) => '<img src="' + url + '" alt="">').join("")
    );
    row.__reactProps$vod.children.props.chatMessage.profile.viewerBadges = images.map((imageUrl) => ({
        badge: { imageUrl },
    }));
    await f.open(1);
    const icons = f.all(".bcct-moderator-row__badge");
    assert.equal(icons.length, 9);
    assert.equal(icons[8].src, images[8]);
});

test("native VOD rows are chronological, backfill gaps once and keep the read state through a seek", async (t) => {
    const f = fixture(t);
    const later = f.append(20001);
    f.append(20002);
    const early = f.append(5000, { role: "streamer", nickname: "치즈방송" });
    await f.open(3);
    assert.deepEqual(f.times(), ["00:00:05", "00:00:20", "00:00:20"]);
    assert.equal(f.query(DIVIDER).textContent, "현재 위치 00:00:15");
    assert.equal(f.all(DIVIDER + " ~ " + ROW).length, 2);
    assert.equal(f.query(".bcct-moderator-box").outerHTML.includes(USER), false);
    const list = f.query(".bcct-moderator-box__list");
    const bounds = () => ({ top: 10, bottom: 90, left: 10, right: 290, height: 80 });
    list.getBoundingClientRect = bounds;
    f.all(ROW)[1].getBoundingClientRect = bounds;
    list.dispatchEvent(new f.window.Event("scroll"));
    await waitForCondition(() => f.all(ROW)[1].dataset.unread === "0");
    later.remove();
    early.remove();
    f.append(20001, { key: "remounted" });
    f.append(11000, { role: "common_user", grade: "PARTNER", nickname: "치즈친구" });
    await waitForCondition(() => f.times().length === 4);
    assert.deepEqual(f.times(), ["00:00:05", "00:00:11", "00:00:20", "00:00:20"]);
    assert.equal(f.all(ROW)[2].dataset.unread, "0");
    assert.equal(f.all(ROW)[3].dataset.unread, "1");
    f.video.currentTime = 3;
    f.video.dispatchEvent(new f.window.Event("timeupdate"));
    assert.equal(f.all(DIVIDER + " ~ " + ROW).length, 4);
    f.video.currentTime = 21;
    f.video.dispatchEvent(new f.window.Event("seeked"));
    assert.equal(f.all(DIVIDER + " ~ " + ROW).length, 0);
    f.all(".bcct-moderator-author")
        .find((b) => b.textContent.startsWith("운영진"))
        .click();
    assert.deepEqual(f.times(), ["00:00:20", "00:00:20"]);
    assert.equal(f.query("[data-bcct-vod-position], [data-bcct-source-message]"), null);
});

test("VOD rejects wrong owners, mismatched bodies, blind notices, invalid times and ordinary viewers", async (t) => {
    const f = fixture(t);
    f.owner.memoizedProps.videoNo = 999;
    const stale = f.append(1500);
    await f.open(0);
    stale.remove();
    f.owner.memoizedProps.videoNo = "111";
    f.append(4000, { body: "이전 본문" });
    f.append(5000, { status: "HIDDEN" });
    f.append(-1);
    f.append(7000, { role: "manager" });
    f.append(8000, { role: "common_user", grade: "OFFICIAL" });
    f.append(9000, { role: "common_user" });
    const reused = f.append(10000, { role: "common_user", grade: "CHALLENGER" });
    await waitForCondition(() => f.times().length > 0);
    assert.deepEqual(f.times(), ["00:00:10"]);
    f.append(3000, { reuse: reused, role: "streaming_channel_manager", text: "새 메시지" });
    await waitForCondition(() => f.times().length === 2);
    assert.deepEqual(f.times(), ["00:00:03", "00:00:10"]);
    assert.equal(f.query(".bcct-blind-reveal"), null);
});

test("VOD releases a provisional badge when native metadata confirms a viewer", async (t) => {
    const f = fixture(t);
    const row = f.append(5000);
    const msg = row.__reactProps$vod.children.props.chatMessage;
    delete msg.profile.userRoleCode;
    row.querySelector("button").insertAdjacentHTML(
        "afterbegin",
        '<img alt="채팅 운영자" src="https://ssl.pstatic.net/badge/manager.png">'
    );
    await f.open(1);
    msg.profile.userRoleCode = "common_user";
    row.setAttribute("title", "settled");
    await waitForCondition(() => f.times().length === 0);
    assert.equal(f.query(TRIGGER).dataset.unread, "0");
});

test("only a trusted timestamp moves the current main VOD and notifies manual seek without playing", async (t) => {
    const f = fixture(t);
    f.append(12345);
    f.append(7500000);
    await f.open(2);
    let seeks = 0;
    f.video.addEventListener("cheese-spanner:vod-user-seek", () => seeks++);
    const button = f.query(TIME);
    button.click();
    f.click(f.all(TIME)[1]);
    f.video.parentElement.classList.add("pzp-pc--adbreak");
    f.click(button);
    assert.equal(seeks, 0);
    f.video.parentElement.classList.remove("pzp-pc--adbreak");
    f.click(button);
    assert.equal(f.video.currentTime, 12.345);
    assert.equal(f.video.paused, true);
    assert.equal(seeks, 1);
    f.window.history.pushState({}, "", "/video/222");
    f.click(button);
    assert.equal(seeks, 1);
    await waitForCondition(() => !button.isConnected);
    await f.open(0);
    assert.deepEqual(f.times(), []);
    f.mount(222);
    f.append(49000);
    await waitForCondition(() => f.times()[0] === "00:00:49");
    assert.deepEqual(f.times(), ["00:00:49"]);
});

test("a separate opt-in keeps the native menu, survives remount and comments, and clears on OFF", async (t) => {
    const f = fixture(t, { vodChatCollectionEnabled: false, chatToolsModeratorBoxEnabled: true });
    const menu = f.query("._menu_button_tdctj_36");
    const parent = menu.parentElement;
    f.append(3000);
    f.set({ vodChatCollectionEnabled: true });
    await f.open(1);
    assert.equal(menu.parentElement, parent);
    f.log.setAttribute("aria-hidden", "true");
    await waitForCondition(() => !f.query(TRIGGER));
    f.log.removeAttribute("aria-hidden");
    await f.open(1);
    f.mount(111);
    f.append(6000);
    await f.open(2);
    assert.deepEqual(f.times(), ["00:00:03", "00:00:06"]);
    f.set({ chatToolsModeratorBoxEnabled: false });
    await f.open(2);
    f.set({ vodChatCollectionEnabled: false });
    await waitForCondition(() => !f.query(TRIGGER));
    assert.equal(f.query(".bcct-moderator-box"), null);
    assert.equal(menu.parentElement, parent);
    f.set({ vodChatCollectionEnabled: true });
    await f.open(1);
    assert.deepEqual(f.times(), ["00:00:06"]);
});

test("a delayed list bridge and a missing position never substitute the current playback time", async (t) => {
    const f = fixture(t);
    const row = f.append(33000);
    const msg = row.__reactProps$vod.children.props.chatMessage;
    delete msg.playerMessageTime;
    await f.open(0);
    msg.playerMessageTime = 33000;
    f.window.dispatchEvent(new f.window.Event("cheese-spanner:chat-list-layout-page-ready"));
    await waitForCondition(() => f.times()[0] === "00:00:33");
    row.remove();
    f.window.dispatchEvent(new f.window.PageTransitionEvent("pagehide", { persisted: true }));
    assert.equal(f.query(TRIGGER), null);
    f.window.dispatchEvent(new f.window.PageTransitionEvent("pageshow", { persisted: true }));
    await f.open(0);
    assert.deepEqual(f.times(), []);
});

test("a short VOD panel reserves message space and only reads a meaningful portion of each row", async (t) => {
    const f = fixture(t);
    const host = f.log.parentElement;
    let height = 240;
    Object.defineProperty(host, "clientHeight", { get: () => height });
    f.append(5000);
    f.append(7000, { nickname: "다른 운영자" });
    await f.open(2);
    const box = f.query(".bcct-moderator-box");
    const list = f.query(".bcct-moderator-box__list");
    const [short, tall] = f.all(ROW);
    const bounds = (height) => ({ top: 10, bottom: 10 + height, height, left: 10, right: 232 });
    short.getBoundingClientRect = () => bounds(61);
    const expose = async (pixels) => {
        list.getBoundingClientRect = () => bounds(pixels);
        list.dispatchEvent(new f.window.Event("scroll"));
        await new Promise((resolve) => f.window.requestAnimationFrame(resolve));
    };
    await expose(11);
    assert.equal(short.dataset.unread, "1");
    assert.equal(box.hasAttribute("data-bcct-compact"), true);
    assert.equal(f.window.getComputedStyle(box.querySelector(".bcct-moderator-authors")).maxHeight, "35px");
    await expose(30);
    assert.equal(short.dataset.unread, "1", "less than half of a regular row is visible");
    await expose(31);
    await waitForCondition(() => short.dataset.unread === "0");
    tall.getBoundingClientRect = () => bounds(300);
    await expose(35);
    assert.equal(tall.dataset.unread, "1");
    height = 580;
    f.window.dispatchEvent(new f.window.Event("resize"));
    await expose(90);
    await waitForCondition(() => tall.dataset.unread === "0");
    assert.equal(box.hasAttribute("data-bcct-compact"), false);
    assert.equal(f.window.getComputedStyle(box.querySelector(".bcct-moderator-authors")).maxHeight, "84px");
});

test("VOD retention is independent of the live limit and navigates long lists without mounting all rows", async (t) => {
    const f = fixture(t);
    const messages = Array.from({ length: 205 }, (_, i) => ({
        id: String(i),
        recordId: i,
        author: "방송자",
        role: "broadcaster",
        text: "내용",
        unread: true,
        position: i * 1000,
    }));
    const ns = f.window.CheeseSpanner.chatTools;
    await f.open(0);
    for (let i = 0; i < 22; i++) f.append(i * 1000);
    await waitForCondition(() => f.times().length === 22, { timeoutMs: 3000 });
    f.set({ vodChatCollectionEnabled: false });
    await waitForCondition(() => !f.query(TRIGGER));
    const panel = ns.createPanel({ onRead() {}, onRequestSync() {} });
    try {
        panel.mount(f.log, { currentVideo: () => f.video });
        panel.render(messages);
        await f.open(205);
        assert.equal(f.times().length, 200);
        f.query(".bcct-moderator-pages").lastElementChild.click();
        assert.equal(f.times().length, 5);
        f.query(".bcct-moderator-pages").firstElementChild.click();
        assert.equal(f.times().length, 200);
    } finally {
        panel.remove();
    }
});
