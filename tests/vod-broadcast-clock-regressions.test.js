const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { createFakeChrome, evalRepoScript, waitForCondition } = require("./helpers/extension-page-fixture.js");

const VIDEO_NO = "12345";
const CLOCK_ID = "cheese-spanner-vod-broadcast-clock";
const TOGGLE_ID = "cheese-spanner-vod-title-history-toggle";
const PANEL_ID = "cheese-spanner-vod-title-history-panel";
const RETRY_DELAYS_MS = new Set([5000, 30000, 120000]);

const openDoms = new Set();
test.afterEach(() => {
    for (const dom of openDoms) {
        for (const listener of [...dom.window.chrome.testState.storageChangeListeners]) {
            listener({ vodBroadcastClockEnabled: { oldValue: true, newValue: false } }, "sync");
        }
        dom.window.close();
    }
    openDoms.clear();
});

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function rect(width, height, left, top) {
    return () => ({ width, height, left, top, right: left + width, bottom: top + height });
}

async function createFixture({ detail, watchHistory = [], fetchDetail, retryDelayMs = null, waitForClock = true }) {
    const chrome = createFakeChrome({
        local: { betterChzzkLiveWatchHistory: { entries: watchHistory } },
        sync: { liveWatchHistoryEnabled: true, vodBroadcastClockEnabled: true },
    });
    const dom = new JSDOM(
        [
            "<!doctype html><body><main>",
            '<video id="video"></video>',
            '<div class="pzp-vod-time" id="time">0:00 / 1:00</div>',
            '<div class="_container_17x81_2"><div class="_row_17x81_8">',
            `<h1 id="title">${detail.videoTitle}</h1>`,
            "</div></div></main></body>",
        ].join(""),
        { url: `https://chzzk.naver.com/video/${VIDEO_NO}`, runScripts: "outside-only", pretendToBeVisual: true }
    );
    openDoms.add(dom);
    dom.window.chrome = chrome;
    const observers = new Set();
    const NativeObserver = dom.window.MutationObserver;
    dom.window.MutationObserver = class extends NativeObserver {
        constructor(callback) {
            super(callback);
            observers.add(this);
        }
    };
    const close = dom.window.close.bind(dom.window);
    dom.window.close = () => {
        for (const observer of observers) observer.disconnect();
        observers.clear();
        close();
    };
    if (retryDelayMs !== null) {
        const nativeSetTimeout = dom.window.setTimeout.bind(dom.window);
        dom.window.setTimeout = (callback, delay = 0, ...args) =>
            nativeSetTimeout(callback, RETRY_DELAYS_MS.has(delay) ? retryDelayMs : delay, ...args);
    }

    const { document } = dom.window;
    const video = document.getElementById("video");
    video.currentTime = 2;
    video.getBoundingClientRect = rect(640, 360, 0, 0);
    document.getElementById("time").getBoundingClientRect = rect(120, 24, 16, 324);
    document.getElementById("title").getBoundingClientRect = rect(480, 36, 16, 372);

    const requests = [];
    dom.window.fetch = async (url) => {
        const videoNo = decodeURIComponent(String(url).split("/").pop());
        requests.push(videoNo);
        const content = fetchDetail ? await fetchDetail(videoNo, requests.length) : detail;
        return { ok: true, json: async () => ({ content: { videoNo, ...content } }) };
    };

    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "shared", "data.js");
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "shared", "vodTimeline.js");
    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "features", "vodBroadcastClock.js");
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    if (waitForClock) {
        await waitForCondition(() =>
            Boolean(document.getElementById(CLOCK_ID)?.querySelector(".bcbc-time")?.textContent)
        );
    }
    return { chrome, dom, document, requests, video };
}

const SAME_CHANNEL = { channelId: "same-channel", channelName: "같은 채널" };
const A_OPEN_MS = Date.parse("2026-10-25T17:30:00+09:00");
const B_OPEN_MS = Date.parse("2026-10-25T20:00:00+09:00");
const B_DETAIL = {
    ...SAME_CHANNEL,
    videoTitle: "B 방송 새 방제",
    videoType: "REPLAY",
    liveOpenDate: "2026-10-25 20:00:00",
    duration: 3 * 60 * 60,
    publishDate: "2026-10-25 23:05:00",
};

// Native replay shape. Only timestamps are needed, even with the timestamp option disabled.
function attachChat({ dom, document }, start, positions = [48, 58, 138], id = Number(VIDEO_NO)) {
    evalRepoScript(dom, "features", "chatTools", "listLayoutPage.js");
    const aside = document.createElement("aside");
    aside.id = "vod-aside";
    aside.innerHTML = '<div role="log"><div class="_list_chat"><div class="_list_bottom_chat"></div></div></div>';
    const list = aside.querySelector("._list_chat");
    const root = { tag: 3, stateNode: {} };
    root.stateNode.current = root;
    const owner = { memoizedProps: { videoNo: id }, return: root };
    list.__reactFiber$clock = { stateNode: list, return: owner };
    list.__reactProps$clock = {};
    const add = (position, origin = start) => {
        const row = document.createElement("div");
        row.className = "_item_chat";
        const chatMessage = { time: origin + position, playerMessageTime: position };
        row.__reactProps$clock = { children: { props: { chatMessage } } };
        list.append(row);
        return row;
    };
    positions.forEach((value) => add(value));
    let reads = 0;
    list.addEventListener("cheese-spanner:vod-chat-clock-request", () => reads++);
    document.body.append(aside);
    return { list, owner, add, reads: () => reads };
}

const SPLIT_OPEN = Date.parse("2025-12-23T19:55:57+09:00");
const PART_FOUR = SPLIT_OPEN + 51 * 3600000 + 4000;
const SPLIT_DETAIL = {
    ...B_DETAIL,
    liveOpenDate: "2025-12-23 19:55:57",
    publishDate: "2025-12-27 01:02:06",
    publishDateAt: Date.parse("2025-12-27T01:02:06+09:00"),
    videoChatEnabled: true,
    duration: 61201,
    nextVideo: { videoNo: 12344, duration: 7039 },
};

test("out-of-order fourth part uses native chat time for both displays, including a paused late mount and midnight", async () => {
    const f = await createFixture({ detail: SPLIT_DETAIL });
    const { document, dom, video } = f;
    const clock = document.getElementById(CLOCK_ID);
    const range = document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.equal(clock.querySelector(".bcbc-time").textContent, "19:55:59");
    assert.equal(document.querySelector(".bcbc-correction"), null);
    const chat = attachChat(f, PART_FOUR);
    await waitForCondition(() => range.querySelector(".bcbc-correction"));
    assert.equal(clock.querySelector(".bcbc-time").textContent, "22:56:03");
    assert.match(clock.title, /2025-12-25 22:56:01 KST/);
    assert.equal(clock.getAttribute("aria-label"), "현재 방송 시각 22:56:03");
    assert.doesNotMatch(clock.textContent, /보정됨/);
    assert.doesNotMatch(clock.title, /보정됨/);
    assert.match(range.getAttribute("aria-label"), /보정됨/);
    assert.equal(range.querySelector(".bcbc-correction").textContent, "보정됨");
    assert.equal(range.querySelector("time").dateTime, new Date(PART_FOUR).toISOString());
    assert.equal(range.querySelector(".bcbc-range-end").dateTime, new Date(PART_FOUR + 61201000).toISOString());
    assert.equal(chat.list.hasAttribute("data-bcbc-chat-clock"), false);
    assert.equal(chat.list.querySelector("[data-bcmt-time], [data-bcmt-source-time]"), null);
    assert.equal(video.currentTime, 2);
    chat.add(3900);
    video.currentTime = 30570;
    video.dispatchEvent(new dom.window.Event("seeked"));
    await waitForCondition(() => clock.querySelector(".bcbc-time").textContent === "12/26 07:25:31");
    assert.equal(chat.reads(), 1);
    assert.equal(document.querySelectorAll(".bcbc-correction").length, 1);
    assert.equal(range.querySelector(".bcbc-correction").textContent, "보정됨");
    assert.deepEqual(f.requests, [VIDEO_NO]);

    dom.window.history.pushState({}, "", "/video/12346");
    dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
    await waitForCondition(
        () => f.requests.includes("12346") && document.querySelector("#" + CLOCK_ID + " .bcbc-time")
    );
    assert.equal(document.querySelector(".bcbc-correction"), null, "the old chat still belongs to the last video");
    assert.equal(document.querySelector(".bcbc-range-start").dateTime, new Date(SPLIT_OPEN).toISOString());
});

test("the fifth part corrects a plausible but incomplete 51-hour link calculation and restores on option changes", async () => {
    const detail = {
        ...SPLIT_DETAIL,
        duration: 1825,
        publishDateAt: Date.parse("2025-12-26T16:41:36+09:00"),
        nextVideo: { videoNo: 12343, duration: 61200 },
    };
    const f = await createFixture({
        detail,
        fetchDetail: async (no) =>
            no === VIDEO_NO
                ? detail
                : {
                      ...SPLIT_DETAIL,
                      duration: 61200,
                      nextVideo: Number(no) > 12341 ? { videoNo: Number(no) - 1, duration: 61200 } : null,
                  },
    });
    const { document, chrome } = f;
    assert.match(document.getElementById(CLOCK_ID).title, /분할 VOD 보정: \+51:00:00/);
    const chat = attachChat(f, PART_FOUR + 17 * 3600000);
    await waitForCondition(() => document.querySelector(".bcbc-correction"));
    assert.equal(document.querySelector(".bcbc-time").textContent, "15:56:03");
    assert.doesNotMatch(document.getElementById(CLOCK_ID).title, /분할 VOD 보정/);
    const toggle = (enabled) => {
        chrome.testState.sync.vodBroadcastClockEnabled = enabled;
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ vodBroadcastClockEnabled: { newValue: enabled } }, "sync");
        }
    };
    toggle(false);
    await waitForCondition(() => !document.getElementById(CLOCK_ID));
    assert.equal(document.querySelector(".bcbc-correction"), null);
    chat.add(700);
    toggle(true);
    await waitForCondition(() => document.querySelector("#cheese-spanner-vod-broadcast-range .bcbc-correction"));
    assert.equal(document.querySelectorAll(".bcbc-correction").length, 1);
    assert.equal(document.querySelector(".bcbc-time").textContent, "15:56:03");
    assert.equal(chat.reads(), 2);
    assert.deepEqual(f.requests, [VIDEO_NO, "12343", "12342", "12341"]);
});

test("inconsistent, stale and out-of-bounds chat times leave the original clock and timestamps untouched", async () => {
    const f = await createFixture({ detail: SPLIT_DETAIL });
    const chat = attachChat(f, PART_FOUR, [10, 10, 20]);
    const { list, add } = chat;
    list.lastElementChild.setAttribute("data-bcmt-time", "22:56");
    const unchanged = async (reads) => {
        await waitForCondition(() => chat.reads() >= reads);
        assert.equal(f.document.querySelector(".bcbc-time").textContent, "19:55:59");
        assert.equal(f.document.querySelector(".bcbc-correction"), null);
        assert.equal(list.hasAttribute("data-bcbc-chat-clock"), false);
        assert.equal(list.querySelector("[data-bcmt-time]").dataset.bcmtTime, "22:56");
    };
    await unchanged(1);
    const conflict = add(30, PART_FOUR + 1000);
    add(40);
    await unchanged(2);
    conflict.remove();
    const invalid = add(61202000);
    await unchanged(3);
    invalid.remove();
    chat.owner.memoizedProps.videoNo = 555;
    add(50);
    await unchanged(4);
    chat.owner.memoizedProps.videoNo = Number(VIDEO_NO);
    add(60);
    await waitForCondition(() => f.document.querySelector(".bcbc-time").textContent === "22:56:03");
    assert.equal(list.querySelector("[data-bcmt-time]").dataset.bcmtTime, "22:56");
});

test("unchanged chat time has no correction label and a replaced list cannot supply a stale clock", async () => {
    const f = await createFixture({ detail: SPLIT_DETAIL });
    const chat = attachChat(f, SPLIT_OPEN);
    await waitForCondition(() => chat.reads() === 1);
    assert.equal(f.document.querySelector(".bcbc-correction"), null);
    assert.equal(f.document.querySelector(".bcbc-time").textContent, "19:55:59");
    chat.list.closest("aside").remove();
    const other = attachChat(f, PART_FOUR);
    f.video.currentTime = 5;
    f.video.dispatchEvent(new f.dom.window.Event("timeupdate"));
    await waitForCondition(() => f.document.querySelector(".bcbc-time").textContent === "19:56:02");
    assert.equal(other.reads(), 0);
    assert.equal(f.document.querySelector(".bcbc-correction"), null);
});

test("an ordinary replay heading is checked on each tick without cloning its subtree", async () => {
    const { document, video, dom } = await createFixture({ detail: B_DETAIL });
    const title = document.getElementById("title");
    const range = document.getElementById("cheese-spanner-vod-broadcast-range");
    assert.ok(range);
    const original = title.cloneNode.bind(title);
    let clones = 0;
    title.cloneNode = (...args) => {
        clones++;
        return original(...args);
    };
    const clock = document.querySelector(".bcbc-time");
    const old = clock.textContent;
    video.currentTime += 10;
    video.dispatchEvent(new dom.window.Event("timeupdate"));
    await waitForCondition(() => clock.textContent !== old);
    assert.equal(clones, 0);
    assert.equal(range.isConnected, true);
    title.textContent = "다른 방송 제목";
    video.dispatchEvent(new dom.window.Event("timeupdate"));
    await waitForCondition(() => !range.isConnected);
});

for (const placement of ["right-controls", "left-controls", "time-inline"]) {
    test(`VOD broadcast clock follows native control visibility immediately in ${placement}`, async () => {
        const { dom, document, video } = await createFixture({ detail: B_DETAIL });
        const player = document.querySelector("main");
        const time = document.getElementById("time");
        const clock = document.getElementById(CLOCK_ID);
        player.className = "pzp-pc pzp-pc--controls";
        time.classList.add("pzp-pc__vod-time");
        // Current PZP time text uses ease; the surrounding buttons use ease-in.
        const nativeStyle = document.createElement("style");
        nativeStyle.textContent = `
            .pzp-pc__vod-time { opacity:0; transition:opacity .2s ease; font-size:17px; }
            .pzp-button { opacity:0; transition:opacity .2s ease-in; font-size:17px; }
            .pzp-pc.pzp-pc--controls :is(.pzp-pc__vod-time, .pzp-button) { opacity:1; }
        `;
        document.head.append(nativeStyle);
        let container = player;
        if (placement !== "time-inline") {
            container = document.createElement("div");
            container.className = `pzp-pc__bottom-buttons-${placement === "right-controls" ? "right" : "left"}`;
            container.style.fontSize = "17px";
            container.getBoundingClientRect = rect(180, 36, placement === "right-controls" ? 440 : 16, 320);
            const button = document.createElement("button");
            button.type = "button";
            button.className = "pzp-button";
            button.getBoundingClientRect = rect(36, 36, placement === "right-controls" ? 500 : 16, 320);
            container.append(button);
            player.append(container);
            // Replace the old anchor as a native player remount does.
            const replacement = time.cloneNode(true);
            replacement.getBoundingClientRect = time.getBoundingClientRect;
            time.replaceWith(replacement);
            if (placement === "left-controls") container.append(replacement);
        }
        video.dispatchEvent(new dom.window.Event("timeupdate"));
        await waitForCondition(() => clock.dataset.bcbcPlacement === placement && clock.style.fontSize === "17px");
        assert.equal(clock.parentElement, container);
        const nativeTime = document.getElementById("time");
        const style = () => dom.window.getComputedStyle(clock);
        assert.equal(style().opacity, "1");
        player.classList.remove("pzp-pc--controls");
        assert.equal(style().opacity, "0", "clock hides in the same style update without a media event or timer");
        assert.equal(style().transition, dom.window.getComputedStyle(nativeTime).transition);
        player.classList.add("pzp-pc--controls");
        assert.equal(style().opacity, "1", "clock reappears immediately even while playback is paused");
    });
}

test("the raised VOD clock reserves the chapter rail and gap only in the player that owns them", async () => {
    const { dom, document } = await createFixture({ detail: B_DETAIL });
    evalRepoScript(dom, "features", "vodComments", "model.js");
    evalRepoScript(dom, "features", "vodComments", "chapters.js");
    const { utils, vodComments } = dom.window.CheeseSpanner;
    const chapters = vodComments.chapters.createCommentChapters({
        getMainVideoElement: utils.getMainVideoElement,
        getVideoNo: () => VIDEO_NO,
        injectStyleOnce: utils.injectStyleOnce,
    });
    chapters.refresh(VIDEO_NO);
    try {
        const player = document.querySelector("main");
        player.className = "pzp-pc pzp-pc--controls pzp-pc--seekable";
        const bottom = document.createElement("div");
        bottom.className = "pzp-pc__bottom";
        player.append(bottom);
        const other = bottom.cloneNode();
        player.append(other);
        const rail = document.createElement("div");
        rail.setAttribute("data-bcvc-chapter-controls", "");
        const reserved = (node) => {
            const style = dom.window.getComputedStyle(node);
            return ["--bcvc-chapter-height", "--bcvc-chapter-rail-gap"].reduce(
                (sum, name) => sum + (parseFloat(style.getPropertyValue(name)) || 0),
                0
            );
        };
        assert.equal(reserved(bottom), 0);
        bottom.append(rail);
        assert.ok(reserved(bottom) > 13, "the measured 13px intersection must be fully cleared");
        assert.equal(reserved(other), 0);
        const clock = document.getElementById(CLOCK_ID);
        clock.setAttribute("data-bcbc-above-controls", "");
        const raised = dom.window.getComputedStyle(clock).bottom;
        assert.match(raised, /--bcvc-chapter-height/);
        assert.match(raised, /--bcvc-chapter-rail-gap/);
        rail.remove();
        assert.equal(reserved(bottom), 0);
    } finally {
        chapters.refresh(null);
    }
});

test("VOD clock clears overflowing time controls and returns inline when the paused player widens", async () => {
    const { chrome, dom, document } = await createFixture({ detail: B_DETAIL });
    const clock = document.getElementById(CLOCK_ID);
    const originalTime = document.getElementById("time");
    const time = originalTime.cloneNode(true);
    const row = document.createElement("div");
    row.className = "pzp-pc__bottom-buttons";
    const left = document.createElement("div");
    left.className = "pzp-pc__bottom-buttons-left";
    left.getBoundingClientRect = rect(150, 36, 16, 320);
    time.getBoundingClientRect = rect(100, 20, 110, 328);
    const skip = document.createElement("button");
    skip.id = "cheese-spanner-skip-pill";
    skip.getBoundingClientRect = rect(36, 24, 218, 326);
    left.append(time, skip);
    const right = document.createElement("div");
    right.className = "pzp-pc__bottom-buttons-right";
    right.getBoundingClientRect = rect(170, 36, 176, 320);
    const settings = document.createElement("button");
    settings.getBoundingClientRect = rect(36, 36, 350, 320);
    right.append(settings);
    row.append(left, right);
    clock.getBoundingClientRect = rect(100, 24, 176, 326);
    Object.defineProperty(clock, "offsetParent", { get: () => row });

    let resize;
    const observations = [];
    let disconnects = 0;
    dom.window.ResizeObserver = class {
        constructor(callback) {
            resize = callback;
        }
        observe(element) {
            observations.push(element);
        }
        disconnect() {
            disconnects += 1;
        }
    };
    originalTime.replaceWith(row);
    await waitForCondition(() => clock.hasAttribute("data-bcbc-above-controls"));
    assert.equal(clock.parentElement, right);
    assert.deepEqual(observations, [row]);

    settings.getBoundingClientRect = rect(36, 36, 440, 320);
    resize();
    await waitForCondition(() => !clock.hasAttribute("data-bcbc-above-controls"));
    settings.getBoundingClientRect = rect(36, 36, 350, 320);
    resize();
    await waitForCondition(() => clock.hasAttribute("data-bcbc-above-controls"));
    assert.deepEqual(observations, [row], "resizing does not register the same row again");

    skip.remove();
    await waitForCondition(() => !clock.hasAttribute("data-bcbc-above-controls"));

    for (const listener of chrome.testState.storageChangeListeners) {
        listener({ vodBroadcastClockEnabled: { oldValue: true, newValue: false } }, "sync");
    }
    await waitForCondition(() => !clock.isConnected);
    assert.equal(disconnects, 1);
});

function previousBroadcastRecord(overrides = {}) {
    return {
        id: "live:a",
        ...SAME_CHANNEL,
        liveId: "100",
        title: "A 방송 둘째 방제",
        liveOpenDate: "2026-10-25 17:30:00",
        firstWatchedAt: A_OPEN_MS + 5 * 60 * 1000,
        lastWatchedAt: Date.parse("2026-10-25T19:40:00+09:00"),
        titleHistory: [
            { title: "A 방송 첫 방제", firstSeenAt: A_OPEN_MS, lastSeenAt: A_OPEN_MS + 3600000 },
            { title: "A 방송 둘째 방제", firstSeenAt: A_OPEN_MS + 3600000, lastSeenAt: A_OPEN_MS + 7800000 },
        ],
        ...overrides,
    };
}

test("VOD previous titles never adopt the same channel's earlier broadcast that ended before this replay began", async () => {
    for (const [label, record] of [
        ["with its own live open time", previousBroadcastRecord()],
        ["without a live open time", previousBroadcastRecord({ liveOpenDate: "" })],
    ]) {
        const { document, dom } = await createFixture({ detail: B_DETAIL, watchHistory: [record] });
        await wait(400);
        assert.equal(document.getElementById(TOGGLE_ID), null, `A's record ${label} is not B's title history`);
        assert.doesNotMatch(document.getElementById(PANEL_ID)?.textContent || "", /A 방송/);
        dom.window.close();
        openDoms.delete(dom);
    }
});

test("VOD previous titles still adopt the replay's own broadcast record without a replay video number", async () => {
    // Contrast: same channel and the same live open time is this broadcast even without liveId in the detail.
    const own = previousBroadcastRecord({
        id: "live:b",
        liveId: "200",
        title: "B 방송 새 방제",
        liveOpenDate: "2026-10-25 20:00:00",
        firstWatchedAt: B_OPEN_MS + 60000,
        lastWatchedAt: B_OPEN_MS + 3600000,
        titleHistory: [
            { title: "B 방송 첫 방제", firstSeenAt: B_OPEN_MS, lastSeenAt: B_OPEN_MS + 1800000 },
            { title: "B 방송 새 방제", firstSeenAt: B_OPEN_MS + 1800000, lastSeenAt: B_OPEN_MS + 3600000 },
        ],
    });
    const { document } = await createFixture({ detail: B_DETAIL, watchHistory: [previousBroadcastRecord(), own] });
    await waitForCondition(() => document.getElementById(TOGGLE_ID));
    document.getElementById(TOGGLE_ID).click();
    await waitForCondition(() => document.getElementById(PANEL_ID)?.hidden === false);
    const panelText = document.getElementById(PANEL_ID).textContent;
    assert.match(panelText, /B 방송 첫 방제/);
    assert.doesNotMatch(panelText, /A 방송/);
});

test("VOD previous-title panel stays open and focused while an unrelated watch-history write is re-read", async () => {
    const startMs = Date.parse("2026-10-25T12:00:00+09:00");
    const record = {
        id: "live:own",
        ...SAME_CHANNEL,
        replayVideoNo: VIDEO_NO,
        title: "현재 방제",
        firstWatchedAt: startMs,
        lastWatchedAt: startMs + 3600000,
        titleHistory: [
            { title: "처음 방제", firstSeenAt: startMs, lastSeenAt: startMs + 1000 },
            { title: "현재 방제", firstSeenAt: startMs + 1000, lastSeenAt: startMs + 3600000 },
        ],
    };
    const { chrome, document, dom, video } = await createFixture({
        detail: { ...SAME_CHANNEL, videoTitle: "현재 방제", liveOpenDate: "2026-10-25 12:00:00", duration: 3600 },
        watchHistory: [record],
    });
    await waitForCondition(() => document.getElementById(TOGGLE_ID));
    const button = document.getElementById(TOGGLE_ID);
    button.focus();
    button.click();
    await waitForCondition(() => button.getAttribute("aria-expanded") === "true");
    assert.equal(document.activeElement, button);

    // Another tab's live watch flush: the re-read is slow and unrelated to this replay.
    const local = chrome.storage.local;
    const fastGet = local.get.bind(local);
    let reads = 0;
    local.get = (keys, callback) => {
        reads += 1;
        setTimeout(() => fastGet(keys, callback), 300);
    };
    const otherEntry = {
        id: "live:other",
        channelId: "other",
        title: "다른 방송",
        firstWatchedAt: 1,
        lastWatchedAt: 2,
    };
    local.data.betterChzzkLiveWatchHistory = { entries: [record, otherEntry] };
    for (const listener of [...chrome.testState.storageChangeListeners]) {
        listener({ betterChzzkLiveWatchHistory: { newValue: local.data.betterChzzkLiveWatchHistory } }, "local");
    }
    for (let index = 0; index < 4; index += 1) {
        video.dispatchEvent(new dom.window.Event("timeupdate"));
        await wait(60);
        assert.equal(document.getElementById(TOGGLE_ID), button, "the button node survives the pending re-read");
        assert.equal(button.getAttribute("aria-expanded"), "true");
    }
    await waitForCondition(() => reads === 1);
    await wait(400);
    assert.equal(document.getElementById(TOGGLE_ID), button);
    assert.equal(button.getAttribute("aria-expanded"), "true");
    assert.equal(document.getElementById(PANEL_ID).hidden, false);
    assert.equal(document.activeElement, button, "keyboard focus stays on the toggle");
});

test("VOD previous titles match mixed-case hex channel IDs and survive a failed refresh", async () => {
    const channelId = "ab".repeat(16);
    const record = previousBroadcastRecord({ channelId, replayVideoNo: VIDEO_NO });
    const { chrome, document } = await createFixture({
        detail: {
            ...B_DETAIL,
            channelId: channelId.toUpperCase(),
            videoTitle: record.title,
            liveOpenDate: record.liveOpenDate,
        },
        watchHistory: [record],
    });
    await waitForCondition(() => document.getElementById(TOGGLE_ID));
    const button = document.getElementById(TOGGLE_ID);
    button.click();
    await waitForCondition(() => button.getAttribute("aria-expanded") === "true");
    const key = "betterChzzkLiveWatchHistory";
    const marker = { database: "cheese-spanner:watch-history:v1", updatedAt: 21 };
    chrome.storage.local.data[key] = marker;
    let reads = 0;
    chrome.runtime.sendMessage = (_message, reply) => {
        reads++;
        queueMicrotask(() => reply({ ok: false }));
    };
    for (const listener of chrome.testState.storageChangeListeners) listener({ [key]: { newValue: marker } }, "local");
    await waitForCondition(() => reads === 1);
    await wait(300);
    assert.equal(document.getElementById(TOGGLE_ID), button);
    assert.equal(document.getElementById(PANEL_ID).hidden, false);
});

test("VOD previous-title panel still clears when the re-read no longer finds the record", async () => {
    // Contrast: keeping the rows during a re-read must not resurrect a deleted record afterwards.
    const startMs = Date.parse("2026-10-25T12:00:00+09:00");
    const record = {
        id: "live:own",
        ...SAME_CHANNEL,
        replayVideoNo: VIDEO_NO,
        title: "현재 방제",
        firstWatchedAt: startMs,
        lastWatchedAt: startMs + 3600000,
        titleHistory: [
            { title: "처음 방제", firstSeenAt: startMs, lastSeenAt: startMs + 1000 },
            { title: "현재 방제", firstSeenAt: startMs + 1000, lastSeenAt: startMs + 3600000 },
        ],
    };
    const { chrome, document } = await createFixture({
        detail: { ...SAME_CHANNEL, videoTitle: "현재 방제", liveOpenDate: "2026-10-25 12:00:00", duration: 3600 },
        watchHistory: [record],
    });
    await waitForCondition(() => document.getElementById(TOGGLE_ID));
    chrome.storage.local.data.betterChzzkLiveWatchHistory = { entries: [] };
    for (const listener of [...chrome.testState.storageChangeListeners]) {
        listener({ betterChzzkLiveWatchHistory: { newValue: { entries: [] } } }, "local");
    }
    await waitForCondition(() => document.getElementById(TOGGLE_ID) === null);
});

test("VOD broadcast clock retries a failed first detail request on the same replay", async () => {
    const detail = { videoTitle: "재시도 영상", liveOpenDate: "2026-10-25 12:00:00", duration: 3600 };
    const { document, requests } = await createFixture({
        detail,
        retryDelayMs: 20,
        waitForClock: false,
        fetchDetail: async (_videoNo, attempt) => {
            if (attempt === 1) throw new TypeError("Failed to fetch");
            return detail;
        },
    });
    await waitForCondition(() => Boolean(document.getElementById(CLOCK_ID)?.querySelector(".bcbc-time")?.textContent));
    assert.deepEqual(requests, [VIDEO_NO, VIDEO_NO]);
});

test("VOD broadcast clock bounds retries when the detail keeps failing", async () => {
    const { document, requests } = await createFixture({
        detail: { videoTitle: "계속 실패" },
        retryDelayMs: 10,
        waitForClock: false,
        fetchDetail: async () => {
            throw new TypeError("Failed to fetch");
        },
    });
    await waitForCondition(() => requests.length === 4);
    await wait(300);
    assert.equal(requests.length, 4, "three bounded retries after the first failure");
    assert.equal(document.getElementById(CLOCK_ID), null);
});

// R2-125: same channel and a start a few minutes away is a quick restart, not this broadcast.
const RESTART_OPEN_MS = B_OPEN_MS - 15 * 60 * 1000;

function restartRecord(overrides = {}) {
    return previousBroadcastRecord({
        id: "live:restart",
        liveId: "150",
        replayVideoNo: "99999",
        liveOpenDate: "2026-10-25 19:45:00",
        firstWatchedAt: RESTART_OPEN_MS + 60 * 1000,
        lastWatchedAt: B_OPEN_MS - 11 * 60 * 1000,
        titleHistory: [
            { title: "A 방송 첫 방제", firstSeenAt: RESTART_OPEN_MS, lastSeenAt: RESTART_OPEN_MS + 120000 },
            { title: "B 방송 새 방제", firstSeenAt: RESTART_OPEN_MS + 120000, lastSeenAt: B_OPEN_MS - 11 * 60000 },
        ],
        ...overrides,
    });
}

test("VOD previous titles never adopt a same-channel broadcast that restarted 15 minutes earlier", async () => {
    for (const [label, record] of [
        ["linked to another replay", restartRecord()],
        ["without a replay link", restartRecord({ replayVideoNo: "" })],
        [
            "without a replay link, watched until five minutes before",
            restartRecord({ replayVideoNo: "", lastWatchedAt: B_OPEN_MS - 5 * 60000 }),
        ],
        [
            "without a replay link or live open time",
            restartRecord({ replayVideoNo: "", liveOpenDate: "", lastWatchedAt: B_OPEN_MS - 5 * 60000 }),
        ],
    ]) {
        const { document, dom } = await createFixture({ detail: B_DETAIL, watchHistory: [record] });
        await wait(400);
        assert.equal(document.getElementById(TOGGLE_ID), null, `the restarted broadcast's record ${label}`);
        assert.doesNotMatch(document.getElementById(PANEL_ID)?.textContent || "", /A 방송/);
        dom.window.close();
        openDoms.delete(dom);
    }
});

// R2-125 (r3): no overlap grace; a record that ended 54 seconds before this broadcast began did not watch it.
test("VOD previous titles never adopt a same-channel broadcast that ended 54 seconds before this one began", async () => {
    const quickOpenMs = B_OPEN_MS - 223 * 1000;
    const quickRecord = (overrides) =>
        restartRecord({
            id: "live:quick",
            liveId: "",
            replayVideoNo: "",
            liveOpenDate: "2026-10-25 19:56:17",
            firstWatchedAt: quickOpenMs,
            lastWatchedAt: B_OPEN_MS - 54 * 1000,
            titleHistory: [
                { title: "A 방송 첫 방제", firstSeenAt: quickOpenMs, lastSeenAt: quickOpenMs + 60000 },
                { title: "B 방송 새 방제", firstSeenAt: quickOpenMs + 60000, lastSeenAt: B_OPEN_MS - 54 * 1000 },
            ],
            ...overrides,
        });
    for (const [label, record] of [
        ["with its own live open time", quickRecord()],
        ["without a live open time", quickRecord({ liveOpenDate: "" })],
    ]) {
        const { document, dom } = await createFixture({ detail: B_DETAIL, watchHistory: [record] });
        await wait(400);
        assert.equal(document.getElementById(TOGGLE_ID), null, `the quickly restarted broadcast's record ${label}`);
        dom.window.close();
        openDoms.delete(dom);
    }

    // Contrast: this broadcast's own record without a live open time that joined 30 seconds in is adopted.
    const own = previousBroadcastRecord({
        id: "live:b-joined-late",
        liveId: "",
        title: "B 방송 새 방제",
        liveOpenDate: "",
        firstWatchedAt: B_OPEN_MS + 30 * 1000,
        lastWatchedAt: B_OPEN_MS + 20 * 60000,
        titleHistory: [
            { title: "B 방송 첫 방제", firstSeenAt: B_OPEN_MS + 30 * 1000, lastSeenAt: B_OPEN_MS + 9 * 60000 },
            { title: "B 방송 새 방제", firstSeenAt: B_OPEN_MS + 9 * 60000, lastSeenAt: B_OPEN_MS + 20 * 60000 },
        ],
    });
    const { document, dom } = await createFixture({ detail: B_DETAIL, watchHistory: [quickRecord(), own] });
    await waitForCondition(() => document.getElementById(TOGGLE_ID));
    document.getElementById(TOGGLE_ID).click();
    await waitForCondition(() => document.getElementById(PANEL_ID)?.hidden === false);
    const panelText = document.getElementById(PANEL_ID).textContent;
    assert.match(panelText, /B 방송 첫 방제/);
    assert.doesNotMatch(panelText, /A 방송/);
    dom.window.close();
    openDoms.delete(dom);
});

test("VOD previous titles still adopt this broadcast's records that lack a live open time or match its open", async () => {
    // Contrast: an older record without liveOpenDate that watched this broadcast, and one whose live open
    // time is this replay's start, are the same broadcast.
    for (const record of [
        previousBroadcastRecord({
            id: "live:b-old",
            liveId: "",
            title: "B 방송 새 방제",
            liveOpenDate: "",
            firstWatchedAt: B_OPEN_MS + 2 * 60000,
            lastWatchedAt: B_OPEN_MS + 30 * 60000,
            titleHistory: [
                { title: "B 방송 첫 방제", firstSeenAt: B_OPEN_MS + 2 * 60000, lastSeenAt: B_OPEN_MS + 9 * 60000 },
                { title: "B 방송 새 방제", firstSeenAt: B_OPEN_MS + 9 * 60000, lastSeenAt: B_OPEN_MS + 30 * 60000 },
            ],
        }),
        previousBroadcastRecord({
            id: "live:b-linked-elsewhere",
            liveId: "",
            title: "B 방송 새 방제",
            replayVideoNo: "99999",
            liveOpenDate: "2026-10-25 20:00:20",
            firstWatchedAt: B_OPEN_MS + 2 * 60000,
            lastWatchedAt: B_OPEN_MS + 30 * 60000,
            titleHistory: [
                { title: "B 방송 첫 방제", firstSeenAt: B_OPEN_MS + 2 * 60000, lastSeenAt: B_OPEN_MS + 9 * 60000 },
                { title: "B 방송 새 방제", firstSeenAt: B_OPEN_MS + 9 * 60000, lastSeenAt: B_OPEN_MS + 30 * 60000 },
            ],
        }),
    ]) {
        const { document, dom } = await createFixture({ detail: B_DETAIL, watchHistory: [restartRecord(), record] });
        await waitForCondition(() => document.getElementById(TOGGLE_ID), { message: record.id });
        document.getElementById(TOGGLE_ID).click();
        await waitForCondition(() => document.getElementById(PANEL_ID)?.hidden === false);
        const panelText = document.getElementById(PANEL_ID).textContent;
        assert.match(panelText, /B 방송 첫 방제/, record.id);
        assert.doesNotMatch(panelText, /A 방송/, record.id);
        dom.window.close();
        openDoms.delete(dom);
    }
});

test("VOD previous titles adopt a split broadcast's record through the replay's confirmed segment links", async () => {
    const splitOpenMs = Date.parse("2026-10-07T10:37:59+09:00");
    const segmentMs = 17 * 60 * 60 * 1000;
    const finalSegment = {
        ...SAME_CHANNEL,
        videoTitle: "분할 방송 마지막 방제",
        videoType: "REPLAY",
        liveOpenDate: "2026-10-07 10:37:59",
        duration: 2836,
        publishDate: "2026-10-08 04:51:03",
        nextVideo: { videoNo: "12344", duration: 61201 },
    };
    const firstSegment = {
        ...SAME_CHANNEL,
        videoTitle: "분할 방송 마지막 방제",
        videoType: "REPLAY",
        liveOpenDate: "2026-10-07 10:37:59",
        duration: 61201,
        publishDate: "2026-10-08 03:52:57",
        nextVideo: { videoNo: "12000", duration: 3600 },
    };
    const watchedTitles = [
        { title: "분할 방송 첫 방제", firstSeenAt: splitOpenMs + 60000, lastSeenAt: splitOpenMs + segmentMs },
        {
            title: "분할 방송 마지막 방제",
            firstSeenAt: splitOpenMs + segmentMs,
            lastSeenAt: splitOpenMs + segmentMs + 40 * 60000,
        },
    ];
    for (const record of [
        // Linked to the first segment, with a live open time minutes from the replay's start.
        {
            id: "live:split-linked",
            ...SAME_CHANNEL,
            replayVideoNo: "12344",
            liveOpenDate: "2026-10-07 10:41:00",
            firstWatchedAt: splitOpenMs + segmentMs + 5 * 60000,
            lastWatchedAt: splitOpenMs + segmentMs + 40 * 60000,
            titleHistory: watchedTitles,
        },
        // No link or open time; it watched only during this final segment.
        {
            id: "live:split-watched",
            ...SAME_CHANNEL,
            firstWatchedAt: splitOpenMs + segmentMs + 5 * 60000,
            lastWatchedAt: splitOpenMs + segmentMs + 40 * 60000,
            titleHistory: watchedTitles,
        },
    ]) {
        const { document, dom, requests } = await createFixture({
            detail: finalSegment,
            watchHistory: [record],
            fetchDetail: async (videoNo) => (videoNo === "12344" ? firstSegment : finalSegment),
        });
        await waitForCondition(() => document.getElementById(TOGGLE_ID), { message: record.id });
        assert.deepEqual(requests, [VIDEO_NO, "12344"]);
        document.getElementById(TOGGLE_ID).click();
        await waitForCondition(() => document.getElementById(PANEL_ID)?.hidden === false);
        assert.match(document.getElementById(PANEL_ID).textContent, /분할 방송 첫 방제/, record.id);
        dom.window.close();
        openDoms.delete(dom);
    }
});

test("VOD previous-title panel follows its toggle below the header and closes once the toggle scrolls away", async () => {
    const startMs = Date.parse("2026-10-25T12:00:00+09:00");
    const record = {
        id: "live:own",
        ...SAME_CHANNEL,
        replayVideoNo: VIDEO_NO,
        title: "현재 방제",
        firstWatchedAt: startMs,
        lastWatchedAt: startMs + 3600000,
        titleHistory: [
            { title: "처음 방제", firstSeenAt: startMs, lastSeenAt: startMs + 1000 },
            { title: "현재 방제", firstSeenAt: startMs + 1000, lastSeenAt: startMs + 3600000 },
        ],
    };
    const { document, dom } = await createFixture({
        detail: { ...SAME_CHANNEL, videoTitle: "현재 방제", liveOpenDate: "2026-10-25 12:00:00", duration: 3600 },
        watchHistory: [record],
    });
    await waitForCondition(() => document.getElementById(TOGGLE_ID));
    // CHZZK's fixed 60px top bar (#header, z-index 10000).
    const header = document.createElement("div");
    header.id = "header";
    header.getBoundingClientRect = rect(1024, 60, 0, 0);
    document.body.prepend(header);
    // CHZZK's fixed expanded sidebar (aside#sidebar, left 0, 240px, z-index 9999) that the panel sits below.
    const sidebar = document.createElement("div");
    sidebar.id = "sidebar";
    sidebar.getBoundingClientRect = rect(240, 768, 0, 0);
    document.body.prepend(sidebar);
    const wrap = document.getElementById("cheese-spanner-vod-title-history");
    let wrapTop = 200;
    let wrapLeft = 500;
    wrap.getBoundingClientRect = () => rect(24, 24, wrapLeft, wrapTop)();
    const button = document.getElementById(TOGGLE_ID);
    const panel = document.getElementById(PANEL_ID);
    const panelTop = () => panel.style.getPropertyValue("--bcbc-title-history-top");

    let leakedSpace = false;
    document.addEventListener("keydown", () => (leakedSpace = true), { once: true });
    const space = new dom.window.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    button.dispatchEvent(space);
    assert.equal(space.defaultPrevented, true);
    assert.equal(leakedSpace, false);
    await waitForCondition(() => button.getAttribute("aria-expanded") === "true" && panelTop() === "230px");
    assert.equal(panel.hidden, false);

    wrapTop = 120;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => panelTop() === "150px", { message: "the panel did not follow its toggle" });
    assert.equal(panel.hidden, false);

    const originalRect = panel.getBoundingClientRect;
    panel.getBoundingClientRect = rect(300, 100, 0, 0);
    const panelLeft = () => panel.style.getPropertyValue("--bcbc-title-history-left");
    wrapTop = 700;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    await waitForCondition(() => panelTop() === "656px" && panelLeft() === "530px");
    wrapLeft = 900;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => panelLeft() === "594px");
    wrapLeft = 500;
    wrapTop = 120;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    await waitForCondition(() => panelTop() === "150px" && panelLeft() === "500px");
    assert.equal(button.getAttribute("aria-expanded"), "true");
    panel.getBoundingClientRect = originalRect;

    // The toggle slid under the header: the panel closes instead of staying pinned at the top over the header.
    wrapTop = 20;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => button.getAttribute("aria-expanded") === "false", {
        message: "the panel stayed open after its toggle scrolled under the header",
    });
    assert.equal(panel.hidden, true);
    await wait(300);
    assert.equal(panel.hidden, true, "a later sync does not reopen it");

    // The same holds when the toggle leaves the bottom of the viewport.
    wrapTop = 300;
    button.click();
    await waitForCondition(() => button.getAttribute("aria-expanded") === "true" && panelTop() === "330px");
    wrapTop = 900;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    await waitForCondition(() => button.getAttribute("aria-expanded") === "false", {
        message: "the panel stayed open after its toggle left the viewport",
    });
    assert.equal(panel.hidden, true);

    // In a narrow window the right-edge clamp would push a wide panel (jsdom 0 rect -> max width) to left 28px
    // under the sidebar; it narrows and starts just right of the sidebar instead.
    Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 800 });
    wrapTop = 200;
    button.click();
    await waitForCondition(() => button.getAttribute("aria-expanded") === "true" && panelTop() === "230px");
    assert.equal(panel.style.getPropertyValue("--bcbc-title-history-left"), "246px", "the panel is under the sidebar");
    assert.equal(panel.style.maxWidth, "542px");
    // A toggle behind the sidebar has left the visible area too.
    wrapLeft = 100;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => button.getAttribute("aria-expanded") === "false", {
        message: "the panel stayed open after its toggle went behind the sidebar",
    });
    assert.equal(panel.hidden, true);

    // With the sidebar moved to the right (panelResize.js right:0) the visible area ends at its left edge: the
    // panel still opens beside its toggle, and only a toggle behind the right sidebar closes it.
    sidebar.getBoundingClientRect = rect(240, 768, 560, 0);
    wrapLeft = 300;
    button.click();
    await waitForCondition(() => button.getAttribute("aria-expanded") === "true" && panelTop() === "230px");
    await wait(300);
    assert.equal(button.getAttribute("aria-expanded"), "true", "a right sidebar does not close the panel at once");
    assert.equal(panel.style.getPropertyValue("--bcbc-title-history-left"), "12px");
    assert.equal(panel.style.maxWidth, "542px");
    wrapLeft = 600;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await waitForCondition(() => button.getAttribute("aria-expanded") === "false", {
        message: "the panel stayed open after its toggle went behind the right sidebar",
    });

    // Below the mini player (1000), the ad mini layers (1001), the header (10000) and PiP/modals (20000).
    const css = document.getElementById("cheese-spanner-vod-broadcast-clock-style").textContent;
    const zIndex = Number(css.match(/#cheese-spanner-vod-title-history-panel\{[^}]*z-index:(\d+);/)?.[1]);
    assert.ok(zIndex < 1000, `panel z-index ${zIndex} paints over CHZZK's floating player`);
});

test("VOD previous titles keep legacy prefixes and show an unknown time without inferring a duplicate", async () => {
    const record = {
        id: "live:own",
        ...SAME_CHANNEL,
        replayVideoNo: VIDEO_NO,
        title: "방송",
        titleHistory: ["같은 채널 - 방송", "방송"],
    };
    const { document } = await createFixture({
        detail: { ...SAME_CHANNEL, videoTitle: "다시보기", liveOpenDate: "2026-10-25 12:00:00", duration: 3600 },
        watchHistory: [record],
    });
    await waitForCondition(() => document.getElementById(TOGGLE_ID));
    document.getElementById(TOGGLE_ID).click();
    await waitForCondition(() => document.getElementById(PANEL_ID)?.hidden === false);
    const panel = document.getElementById(PANEL_ID);
    assert.deepEqual(
        Array.from(panel.querySelectorAll(".bcbc-title-history-title"), (el) => el.textContent),
        record.titleHistory
    );
    assert.deepEqual(
        Array.from(panel.querySelectorAll(".bcbc-title-history-time"), (el) => el.textContent),
        ["기록 시각 없음", "기록 시각 없음"]
    );
});

test("VOD excludes the current prefixed title while preserving a different prefixed title", async () => {
    const current = "ABC - same title";
    const previous = "ABC - earlier title";
    const record = {
        id: "live:own",
        channelId: "channel-a",
        channelName: "ABC",
        replayVideoNo: VIDEO_NO,
        title: current,
        titleHistory: [previous, current],
    };
    const { chrome, document } = await createFixture({
        detail: { ...B_DETAIL, channelId: record.channelId, channelName: "ABC", videoTitle: current },
        watchHistory: [record],
    });
    await waitForCondition(() => document.getElementById(TOGGLE_ID));
    document.getElementById(TOGGLE_ID).click();
    await waitForCondition(() => document.getElementById(PANEL_ID)?.hidden === false);
    const panel = document.getElementById(PANEL_ID);
    assert.deepEqual(
        Array.from(panel.querySelectorAll(".bcbc-title-history-title"), (el) => el.textContent),
        [previous]
    );
    assert.equal(panel.querySelector(".bcbc-title-history-time").textContent, "기록 시각 없음");

    const key = "betterChzzkLiveWatchHistory";
    const currentOnly = { entries: [{ ...record, titleHistory: [current] }] };
    chrome.storage.local.data[key] = currentOnly;
    for (const listener of chrome.testState.storageChangeListeners)
        listener({ [key]: { newValue: currentOnly } }, "local");
    await waitForCondition(() => !document.getElementById(TOGGLE_ID));
    assert.equal(document.getElementById(PANEL_ID), null);
});
