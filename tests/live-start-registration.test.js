const { dataScripts } = require("./helpers/data-scripts.js");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { createFakeChrome, waitForCondition } = require("./helpers/extension-page-fixture.js");
const {
    assertUsesSharedTheme,
    colorLiterals,
    computedThemeValue,
    cssBlocks,
} = require("./helpers/bct-theme-assertions.js");
const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const CHANNEL = "a".repeat(32),
    SECOND = "b".repeat(32);
const KEY = "betterchzzk:live-start-channels",
    ID = "cheese-spanner-live-start-registration";
const clone = (value) => JSON.parse(JSON.stringify(value));
const channel = (id = CHANNEL) => ({
    channelId: id,
    channelName: "채널 " + id.slice(0, 1),
    followerCount: 100,
    channelImageUrl: "https://nng-phinf.pstatic.net/" + id + "/profile.png",
});
const searchResponse = (...items) => ({ code: 200, content: { data: items.map((channel) => ({ channel })) } });
const header = () =>
    '<header id="header"><div class="_menu_logo_qz74s_1"></div><div class="_container_mzph5_1"><div class="_section_mzph5_8"><div class="_box_mzph5_15"><button>네이티브 버튼</button></div></div></div></header>';
function fixture(
    t,
    { channels = [], enabled = true, autoOpenEnabled, visible = true, withHeader = true, chromeMajor = 153 } = {}
) {
    const chrome = createFakeChrome({
        sync: {
            liveStartNotificationsEnabled: enabled,
            ...(autoOpenEnabled !== undefined ? { liveStartAutoOpenEnabled: autoOpenEnabled } : {}),
            liveStartButtonEnabled: visible,
        },
        local: { [KEY]: channels },
    });
    const dom = new JSDOM(
        (withHeader ? header() : "") +
            '<main id="layout-body"><div class="_control_native"><button id="spi_button">공유</button></div></main>',
        {
            url: "https://chzzk.naver.com/",
            runScripts: "outside-only",
            pretendToBeVisual: true,
        }
    );
    const w = dom.window;
    Object.defineProperty(w.navigator, "userAgent", { value: `Mozilla/5.0 Chrome/${chromeMajor}.0.0.0` });
    const clickListeners = new WeakMap();
    const addListener = w.EventTarget.prototype.addEventListener;
    w.EventTarget.prototype.addEventListener = function (type, callback, ...rest) {
        if (type === "click") {
            const listeners = clickListeners.get(this) || [];
            listeners.push(callback);
            clickListeners.set(this, listeners);
        }
        return addListener.call(this, type, callback, ...rest);
    };
    chrome.runtime.getURL = (file) => "chrome-extension://cheese-spanner/" + file;
    w.chrome = chrome;
    const requests = [],
        sent = [];
    let fetcher = async () => searchResponse(channel(), channel(SECOND));
    w.fetch = async (url, init) => {
        requests.push({ url, signal: init.signal });
        const json = await fetcher(url, init);
        return { ok: true, json: async () => json };
    };
    function change(values, area = "local") {
        const changes = {};
        for (const [key, newValue] of Object.entries(values)) {
            const oldValue = chrome.testState[area][key];
            chrome.testState[area][key] = clone(newValue);
            changes[key] = { oldValue, newValue: clone(newValue) };
        }
        for (const listener of [...chrome.testState.storageChangeListeners]) listener(changes, area);
    }
    let send = (message, callback) => {
        let rules = clone(chrome.testState.local[KEY] || []);
        if (message.kind === "remove") {
            rules = rules.filter((item) => item.channelId !== message.channel.channelId);
            change({ [KEY]: rules });
            callback({ ok: true, channels: rules });
            return;
        }
        let rule = rules.find((item) => item.channelId === message.channel.channelId);
        if (!rule) {
            rule = {
                channelId: message.channel.channelId,
                channelName: channel(message.channel.channelId).channelName,
                channelImageUrl: channel(message.channel.channelId).channelImageUrl,
                notify: false,
                autoOpen: false,
            };
            rules.push(rule);
        }
        const key = message.kind === "set-auto-open" ? "autoOpen" : "notify";
        rule[key] = message.channel[key];
        change({ [KEY]: rules });
        callback({ ok: true, channels: rules });
    };
    chrome.runtime.sendMessage = (message, callback) => {
        sent.push(clone(message));
        send(message, callback);
    };
    const wanted = [
        "shared/settings.js",
        ...dataScripts,
        "content.js",
        "shared/uiTheme.js",
        "shared/liveStart.js",
        "features/liveStartRegistration.js",
    ];
    for (const entry of JSON.parse(read("manifest.json")).content_scripts.filter((item) => item.world !== "MAIN"))
        for (const file of entry.js.filter((item) => wanted.includes(item))) w.eval(read(file));
    t.after(() => {
        w.dispatchEvent(new w.Event("pagehide"));
        w.close();
    });
    const panel = () => w.document.getElementById(ID + "-panel");
    const trigger = () => w.document.querySelector("#" + ID + ">button");
    const input = () => panel().querySelector("input");
    return {
        w,
        // JSDOM cannot create trusted events; model user input at the registered listener.
        trustedClick(button) {
            assert.ok(button && button.isConnected);
            if (button.disabled) return;
            for (const callback of clickListeners.get(button) || [])
                callback.call(button, { isTrusted: true, target: button, currentTarget: button });
        },
        chrome,
        requests,
        sent,
        change,
        panel,
        trigger,
        input,
        setFetch: (fn) => {
            fetcher = fn;
        },
        setSend: (fn) => {
            send = fn;
        },
        action: (id = CHANNEL, key = "notify") =>
            panel()?.querySelector('button[data-channel-id="' + id + '"][data-action="' + key + '"]'),
        message: () => panel()?.querySelector(".bcls-message"),
        async open() {
            await waitForCondition(() => trigger());
            trigger().click();
            await waitForCondition(() => panel() && !panel().textContent.includes("불러오는 중"));
        },
        type(value) {
            input().value = value;
            input().dispatchEvent(new w.Event("input", { bubbles: true }));
        },
        submit() {
            panel()
                .querySelector("form")
                .dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
        },
        async search(value = "채널") {
            this.type(value);
            this.submit();
            await waitForCondition(() => this.action());
        },
        navigate(url) {
            w.history.pushState({}, "", url);
            w.dispatchEvent(new w.Event("cheese-spanner:routechange"));
        },
    };
}
test("fast wait uses a trusted click on an auto-open registered channel and follows worker state", async (t) => {
    const f = fixture(t, {
        autoOpenEnabled: true,
        channels: [CHANNEL, SECOND].map((id) => ({ ...channel(id), notify: true, autoOpen: true })),
    });
    await f.open();
    const key = "betterchzzk:live-start-fast-wait";
    const wait = f.action(CHANNEL, "fastWait");
    const otherWait = f.action(SECOND, "fastWait");
    const bolt = wait.querySelector('svg[aria-hidden="true"]');
    assert.ok(bolt);
    assert.equal(wait.querySelector(".bcls-fast-tip").textContent, "5초 주기 대기");
    assert.deepEqual(
        [...wait.closest("li").querySelectorAll("button")].map((button) => button.dataset.action),
        ["fastWait", "notify", "autoOpen", "remove"],
        "keyboard order follows the bolt, the notification controls, then unregister"
    );
    f.setSend((message, reply) => {
        f.change({
            [key]:
                message.kind === "start-wait"
                    ? { channelId: CHANNEL, expiresAt: Date.now() + 3600000, retryAt: 0 }
                    : null,
        });
        reply({ ok: true });
    });
    wait.click();
    assert.equal(f.sent.length, 0);
    wait.dataset.channelId = SECOND;
    f.trustedClick(wait);
    await waitForCondition(
        () => wait.getAttribute("aria-disabled") === "false" && wait.getAttribute("aria-pressed") === "true"
    );
    assert.deepEqual(f.sent[0].channel, { channelId: CHANNEL });
    assert.equal(wait.querySelector("svg"), bolt);
    assert.match(wait.getAttribute("aria-label"), /해제/);
    assert.equal(wait.querySelector(".bcls-fast-tip").textContent, "5초 주기 대기 해제");
    assert.equal(otherWait.querySelector(".bcls-fast-tip").textContent, "다른 채널 5초 대기 중");
    f.trustedClick(otherWait);
    assert.equal(f.sent.length, 1);
    f.trustedClick(wait);
    await waitForCondition(() => wait.getAttribute("aria-pressed") === "false");
    assert.equal(wait.querySelector(".bcls-fast-tip").textContent, "5초 주기 대기");
    assert.equal(otherWait.querySelector(".bcls-fast-tip").textContent, "5초 주기 대기");
    assert.deepEqual(
        f.sent.map((msg) => msg.kind),
        ["start-wait", "stop-wait"]
    );
});

test("Chrome 152 keeps channel actions available without offering a five-second wait", async (t) => {
    const f = fixture(t, {
        chromeMajor: 152,
        autoOpenEnabled: true,
        channels: [{ ...channel(), notify: true, autoOpen: true }],
    });
    await f.open();
    const wait = f.action(CHANNEL, "fastWait");
    assert.equal(wait.hidden, true);
    f.trustedClick(wait);
    assert.equal(f.sent.length, 0);
    assert.equal(f.action().getAttribute("aria-pressed"), "true");
    f.change({ "betterchzzk:live-start-fast-wait": { channelId: CHANNEL, expiresAt: Date.now() + 60000 } });
    assert.doesNotMatch(f.panel().querySelector(".bcls-hint").textContent, /빠른 대기 중/);
    f.trustedClick(f.action());
    await waitForCondition(() => f.action().getAttribute("aria-pressed") === "false");
});

test("the fast-wait icon follows each channel's effective auto-open action even before a stopped wait clears", async (t) => {
    const registered = (notify, autoOpen) => ({ ...channel(), notify, autoOpen });
    const f = fixture(t, { channels: [registered(false, false)] });
    await f.open();
    const wait = f.action(CHANNEL, "fastWait");
    assert.equal(wait.hidden, true);
    f.change({ [KEY]: [registered(true, false)] });
    assert.equal(wait.hidden, true, "desktop notification alone never offers fast wait");
    f.change({ [KEY]: [registered(true, true)] });
    assert.equal(wait.hidden, true, "auto-open is still disabled in the global options");
    f.change({ liveStartAutoOpenEnabled: true }, "sync");
    assert.equal(wait.hidden, false);
    f.change({ "betterchzzk:live-start-fast-wait": { channelId: CHANNEL, expiresAt: Date.now() + 60000, retryAt: 0 } });
    wait.focus();
    f.change({ [KEY]: [registered(true, false)] });
    assert.equal(wait.hidden, true, "turning off auto-open hides fast wait even while notify stays on");
    assert.equal(f.w.document.activeElement, f.action());
    f.trustedClick(wait);
    assert.equal(f.sent.length, 0);
    f.change({ [KEY]: [registered(false, true)] });
    assert.equal(wait.hidden, false);
    f.change({ liveStartAutoOpenEnabled: false }, "sync");
    assert.equal(wait.hidden, true);
    await f.search();
    assert.equal(f.action(SECOND, "fastWait").hidden, true, "an unregistered search result has no bolt");
});

test("one header button opens search on any page and never adds a channel-area button", async (t) => {
    const f = fixture(t);
    await f.open();
    assert.equal(f.trigger().textContent, "방송 알림");
    assert.equal(f.trigger().getAttribute("aria-expanded"), "true");
    assert.equal(f.panel().getAttribute("role"), "dialog");
    assert.equal(f.w.document.activeElement, f.input());
    assert.equal(f.w.document.querySelector("#layout-body #" + ID), null);
    assert.equal(f.requests.length, 0);
    f.type("채널");
    assert.equal(f.requests.length, 0, "typing alone does not query");
    await f.search();
    assert.equal(f.requests.length, 1);
    const url = new URL(f.requests[0].url);
    assert.equal(url.pathname, "/service/v1/search/channels");
    assert.equal(url.searchParams.get("keyword"), "채널");
    assert.equal(url.searchParams.get("size"), "5");
    assert.equal(url.searchParams.get("withFirstChannelContent"), "false");
    assert.match(f.panel().textContent, /팔로워 100명/);
    assert.equal(f.action(SECOND).closest("li").querySelector("img").src, channel(SECOND).channelImageUrl);
    f.trustedClick(f.action(SECOND));
    assert.deepEqual(f.sent[0], {
        type: "cheese-spanner:live-start:channels",
        kind: "set-notify",
        channel: { channelId: SECOND, notify: true },
    });
    assert.equal(f.action(SECOND).getAttribute("aria-pressed"), "true");
    f.trustedClick(f.action(SECOND));
    assert.equal(f.action(SECOND).getAttribute("aria-pressed"), "false");
    assert.equal(f.requests.length, 1);
    f.navigate("/live/" + CHANNEL);
    assert.equal(f.panel(), null);
    await f.open();
    assert.equal(f.w.document.querySelectorAll("#" + ID).length, 1);
    assert.equal(f.action(SECOND).closest("li").querySelector("img")?.src, channel(SECOND).channelImageUrl);
});
test("the current channel uses verified route details and ignores clicks after navigation", async (t) => {
    const f = fixture(t);
    f.setFetch(async () => ({ code: 200, content: channel() }));
    f.navigate("/live/" + CHANNEL);
    await f.open();
    const current = () => f.panel().querySelector('section[aria-label="현재 채널"]');
    await waitForCondition(() => current().querySelector('[data-action="notify"]'));
    assert.equal(new URL(f.requests[0].url).pathname, "/service/v1/channels/" + CHANNEL);
    assert.match(current().textContent, /현재 채널/);
    const toggle = current().querySelector('[data-action="notify"]');
    toggle.click();
    assert.equal(f.sent.length, 0);
    f.trustedClick(toggle);
    assert.equal(f.sent[0].channel.channelId, CHANNEL);
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
    f.w.history.replaceState({}, "", "/" + SECOND + "/videos");
    f.trustedClick(toggle);
    assert.equal(f.sent.length, 1, "a changed location rejects the old row before the route listener runs");
    f.w.dispatchEvent(new f.w.Event("cheese-spanner:routechange"));
    await f.open();
    await waitForCondition(() => current().textContent.includes("확인하지 못"));
    assert.equal(current().querySelector("button"), null, "mismatched details cannot arm the current row");
});

test("a late channel detail response cannot populate a reopened panel on a different channel", async (t) => {
    const f = fixture(t);
    const replies = [];
    f.setFetch(() => new Promise((resolve) => replies.push(resolve)));
    f.navigate("/" + CHANNEL + "/about");
    await f.open();
    f.navigate("/" + SECOND + "/videos");
    assert.equal(f.requests[0].signal.aborted, true);
    await f.open();
    replies[1]({ code: 200, content: channel(SECOND) });
    await waitForCondition(() => f.action(SECOND));
    replies[0]({ code: 200, content: channel() });
    await new Promise(setImmediate);
    assert.equal(f.action(), null);
    assert.ok(f.action(SECOND));
    f.navigate("/live/" + CHANNEL + "/chat");
    await f.open();
    assert.equal(f.requests.length, 2, "unrelated subroutes do not request a current channel");
});

test("following channels load only on explicit selection or refresh, filter locally and reuse the action writer", async (t) => {
    const f = fixture(t);
    const rows = Array.from({ length: 70 }, (_, i) => ({
        channel: { ...channel((i + 1).toString(16).padStart(32, "0")), channelName: "팔로잉 " + i },
    }));
    const invalid = { channel: { ...channel(), channelId: [CHANNEL] } };
    f.setFetch(async () => ({ code: 200, content: { followingList: [invalid, ...rows] } }));
    await f.open();
    const mode = () => f.panel().querySelector(".bcls-modes button:last-child");
    mode().click();
    assert.equal(f.requests.length, 0);
    f.trustedClick(mode());
    await waitForCondition(() => f.panel().querySelectorAll(".bcls-list:last-of-type li").length >= 32);
    assert.equal(f.requests.length, 1);
    assert.equal(new URL(f.requests[0].url).pathname, "/service/v1/channels/followings");
    const more = [...f.panel().querySelectorAll("button")].find((el) => el.textContent === "더 보기");
    assert.equal(more.hidden, false);
    more.focus();
    more.click();
    assert.equal(more.hidden, false);
    assert.equal(f.w.document.activeElement, f.action(rows[32].channel.channelId).closest("li"));
    more.focus();
    more.click();
    assert.equal(more.hidden, true);
    assert.equal(f.w.document.activeElement, f.action(rows[64].channel.channelId).closest("li"));
    const last = rows.at(-1).channel;
    assert.ok(f.action(last.channelId));
    f.type(last.channelName);
    assert.equal(f.requests.length, 1);
    assert.equal(f.action(rows[0].channel.channelId), null);
    f.action(last.channelId).click();
    assert.equal(f.sent.length, 0);
    f.trustedClick(f.action(last.channelId));
    assert.equal(f.sent[0].kind, "set-notify");
    f.type(rows[17].channel.channelName);
    const retained = f.action(rows[17].channel.channelId);
    f.type("");
    assert.deepEqual(
        Array.from(f.panel().querySelectorAll(".bcls-list:last-of-type .bcls-name"), (el) => el.textContent),
        rows.slice(0, 32).map(({ channel }) => channel.channelName)
    );
    assert.equal(f.action(rows[17].channel.channelId), retained);
    const submit = f.panel().querySelector("form button");
    f.setFetch(async () => ({ code: 401 }));
    f.trustedClick(submit);
    await waitForCondition(() => f.panel().textContent.includes("로그인한 뒤"));
    assert.equal(f.sent.length, 1);
    f.setFetch(async () => ({ code: 200, content: { followingList: [] } }));
    f.trustedClick(submit);
    await waitForCondition(() => f.panel().textContent.includes("팔로잉한 채널이 없어요"));
});

test("space stays in the alert dialog without cancelling its default keyboard action", async (t) => {
    const f = fixture(t);
    await f.open();
    const received = [];
    f.w.document.addEventListener("keydown", (event) => received.push(event.code));
    f.w.document.addEventListener("keyup", (event) => received.push(event.code));
    const button = f.panel().querySelector(".bcls-modes button:last-child");
    for (const target of [button, f.input()]) {
        target.focus();
        for (const type of ["keydown", "keyup"]) {
            const event = new f.w.KeyboardEvent(type, { key: " ", code: "Space", bubbles: true, cancelable: true });
            assert.equal(target.dispatchEvent(event), true);
        }
    }
    button.dispatchEvent(new f.w.KeyboardEvent("keydown", { key: "Tab", code: "Tab", bubbles: true }));
    assert.deepEqual(received, ["Tab"]);
});

test("switching away cancels following requests and unregistered channels stay disabled at the limit", async (t) => {
    const f = fixture(t, {
        channels: Array.from({ length: 32 }, (_, i) => ({
            ...channel((i + 1).toString(16).padStart(32, "0")),
            notify: true,
        })),
    });
    await f.open();
    let finish;
    f.setFetch(
        () =>
            new Promise((resolve) => {
                finish = resolve;
            })
    );
    const [search, following] = f.panel().querySelectorAll(".bcls-modes button");
    f.trustedClick(following);
    const request = f.requests.at(-1);
    f.trustedClick(search);
    assert.equal(request.signal.aborted, true);
    finish({ code: 200, content: { followingList: [{ channel: channel() }] } });
    await new Promise(setImmediate);
    assert.equal(f.action(), null);
    f.setFetch(async () => searchResponse(channel()));
    await f.search();
    assert.equal(f.action().disabled, true);
    assert.match(f.panel().textContent, /등록 한도 32개/);
    assert.equal(f.sent.length, 0);
});

test("following lookup handles fetch rejection on tab switch and panel close, then allows retry", async (t) => {
    const f = fixture(t);
    await f.open();
    f.setFetch(
        (_url, { signal }) =>
            new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    );
    const [search, following] = f.panel().querySelectorAll(".bcls-modes button");
    f.trustedClick(following);
    const first = f.requests.at(-1);
    f.trustedClick(search);
    assert.equal(first.signal.aborted, true);
    f.trustedClick(following);
    const second = f.requests.at(-1);
    assert.notEqual(first, second);
    await new Promise(setImmediate);
    assert.equal(f.panel().querySelector(":scope > .bcls-list").getAttribute("aria-busy"), "true");
    f.trigger().click();
    assert.equal(second.signal.aborted, true);
    await new Promise(setImmediate);
    assert.equal(f.panel(), null);

    await f.open();
    f.setFetch(async () => {
        throw new Error("offline");
    });
    f.trustedClick(f.panel().querySelector(".bcls-modes button:last-child"));
    await waitForCondition(() => f.panel().textContent.includes("팔로잉 목록을 불러오지 못했어요"));
    f.setFetch(async () => ({ code: 200, content: { followingList: [{ channel: channel() }] } }));
    f.trustedClick(f.panel().querySelector("form button"));
    await waitForCondition(() => f.action());
});

test("registration removal deletes both channel actions and stays synchronized with search and settings", async (t) => {
    const saved = { ...channel(), notify: true, autoOpen: true };
    const other = { ...channel(SECOND), notify: true, autoOpen: false };
    const f = fixture(t, { channels: [saved, other] });
    await f.open();
    f.trustedClick(f.action(CHANNEL, "remove"));
    assert.deepEqual(f.sent[0], {
        type: "cheese-spanner:live-start:channels",
        kind: "remove",
        channel: { channelId: CHANNEL },
    });
    assert.equal(f.action(), null);
    assert.deepEqual(f.chrome.testState.local[KEY], [other]);
    assert.match(f.message().textContent, /등록 해제됨/);
    await f.search();
    assert.equal(f.action(CHANNEL, "remove").hidden, true);
    assert.equal(f.action().getAttribute("aria-pressed"), "false");
    f.trustedClick(f.action());
    assert.equal(f.action(CHANNEL, "remove").hidden, false);
    f.action(CHANNEL, "remove").focus();
    f.trustedClick(f.action(CHANNEL, "remove"));
    assert.equal(f.action(CHANNEL, "remove").hidden, true);
    assert.equal(f.w.document.activeElement, f.action());
    assert.equal(f.action(CHANNEL, "autoOpen").getAttribute("aria-pressed"), "false");
    assert.equal(f.chrome.testState.sync.liveStartNotificationsEnabled, true);
});

test("failed removals preserve the registration and pending removal blocks duplicate actions", async (t) => {
    const saved = { ...channel(), notify: true, autoOpen: true };
    const f = fixture(t, { channels: [saved] });
    await f.open();
    let reply;
    f.setSend((_message, callback) => {
        reply = callback;
    });
    f.trustedClick(f.action(CHANNEL, "remove"));
    for (const key of ["notify", "autoOpen", "remove"]) assert.equal(f.action(CHANNEL, key).disabled, true);
    f.trustedClick(f.action(CHANNEL, "remove"));
    assert.equal(f.sent.length, 1);
    reply({ ok: false, error: "저장 실패" });
    assert.deepEqual(f.chrome.testState.local[KEY], [saved]);
    assert.equal(f.action(CHANNEL, "remove").hidden, false);
    assert.equal(f.action(CHANNEL, "remove").disabled, false);
    assert.match(f.message().textContent, /저장 실패/);
});

test("saved profile images update on reused rows without reloading them for toggle changes", async (t) => {
    const saved = { ...channel(), notify: true, autoOpen: false };
    const f = fixture(t, { channels: [saved] });
    await f.open();
    const avatar = () => f.action().closest("li").querySelector("img");
    const first = avatar();
    assert.equal(first.src, saved.channelImageUrl);
    f.change({ [KEY]: [{ ...saved, autoOpen: true }] });
    assert.equal(avatar(), first);
    const image = "https://nng-phinf.pstatic.net/updated/profile.png";
    f.change({ [KEY]: [{ ...saved, channelImageUrl: image }] });
    assert.equal(avatar().src, image);
    assert.notEqual(avatar(), first);
    avatar().dispatchEvent(new f.w.Event("error"));
    assert.equal(avatar(), null);
    f.change({ [KEY]: [{ ...saved, channelImageUrl: image, autoOpen: true }] });
    assert.equal(avatar(), null, "failed image URLs do not reload on every render");
    assert.equal(f.requests.length, 0);
});

test("legacy registrations load missing profiles once with bounded concurrency and reuse the cache", async (t) => {
    const ids = [CHANNEL, SECOND, "c".repeat(32)];
    const f = fixture(t, {
        channels: ids.map((id) => ({ channelId: id, channelName: "이전 채널", notify: true, autoOpen: false })),
    });
    const replies = new Map();
    f.setFetch((url) => new Promise((resolve) => replies.set(url.split("/").pop(), resolve)));
    await f.open();
    assert.equal(f.requests.length, 2);
    replies.get(CHANNEL)({ code: 200, content: channel() });
    await waitForCondition(() => f.action().closest("li").querySelector("img"));
    await waitForCondition(() => replies.has(ids[2]));
    assert.equal(f.requests.length, 3);
    replies.get(SECOND)({ code: 200, content: channel(SECOND) });
    replies.get(ids[2])({ code: 200, content: channel(ids[2]) });
    await waitForCondition(() => f.panel().querySelectorAll("img").length === 3);
    f.trigger().click();
    await f.open();
    assert.equal(f.panel().querySelectorAll("img").length, 3);
    assert.equal(f.requests.length, 3);
    assert.equal(f.sent.length, 0, "profile loading does not change channel actions");
});

test("closing cancels legacy profile lookups and mismatched replies never supply a photo", async (t) => {
    const f = fixture(t, {
        channels: [{ channelId: CHANNEL, channelName: "이전 채널", notify: true, autoOpen: false }],
    });
    let reply;
    f.setFetch(
        () =>
            new Promise((resolve) => {
                reply = resolve;
            })
    );
    await f.open();
    const oldReply = reply;
    f.trigger().click();
    assert.equal(f.requests[0].signal.aborted, true);
    oldReply({ code: 200, content: channel() });
    await new Promise(setImmediate);
    await f.open();
    assert.equal(f.requests.length, 2);
    reply({ code: 200, content: channel(SECOND) });
    await new Promise(setImmediate);
    assert.equal(f.panel().querySelector("img"), null);
    assert.equal(f.action().disabled, false);
    assert.equal(f.requests.length, 2, "a failed profile does not trigger an automatic retry loop");
});

test("registered channels synchronize with settings and keep global options and auto-open", async (t) => {
    const saved = { ...channel(), notify: true, autoOpen: true };
    const f = fixture(t, { enabled: false, channels: [saved] });
    await f.open();
    assert.match(f.panel().textContent, /데스크톱 알림·자동 탭 열기 꺼짐/);
    assert.equal(f.panel().querySelector(".bcls-modes button").textContent, "채널 검색");
    assert.equal(f.panel().querySelector(":scope > h3").textContent, "등록 채널 1개");
    assert.match(f.panel().querySelector(".bcls-settings").textContent, /설정 → 방송 알림.*‘설정 저장’/);
    f.trustedClick(f.action());
    assert.equal(f.action().getAttribute("aria-pressed"), "false");
    assert.equal(f.action(CHANNEL, "autoOpen").getAttribute("aria-pressed"), "true");
    assert.equal(f.chrome.testState.local[KEY][0].autoOpen, true);
    assert.equal(f.chrome.testState.sync.liveStartNotificationsEnabled, false);
    f.change({ [KEY]: [saved] });
    assert.ok(f.action());
    await f.search();
    f.change({ [KEY]: [{ ...saved, notify: false }] });
    assert.equal(f.action().getAttribute("aria-pressed"), "false");
    f.type("");
    assert.equal(f.action().getAttribute("aria-pressed"), "false");
    assert.equal(f.action(CHANNEL, "autoOpen").getAttribute("aria-pressed"), "true");
});
test("desktop notifications and automatic entry can each register a channel and preserve the other selection", async (t) => {
    const f = fixture(t, { enabled: false });
    await f.open();
    await f.search();
    for (const key of ["notify", "autoOpen"])
        assert.equal(f.action(CHANNEL, key).getAttribute("aria-pressed"), "false");
    f.trustedClick(f.action(CHANNEL, "autoOpen"));
    assert.deepEqual(f.sent[0], {
        type: "cheese-spanner:live-start:channels",
        kind: "set-auto-open",
        channel: { channelId: CHANNEL, autoOpen: true },
    });
    assert.equal(f.action().getAttribute("aria-pressed"), "false");
    assert.equal(f.action(CHANNEL, "autoOpen").getAttribute("aria-pressed"), "true");
    f.type("");
    assert.ok(f.action(), "auto-entry-only channels stay in the registered list");
    f.trustedClick(f.action());
    assert.equal(f.action(CHANNEL, "autoOpen").getAttribute("aria-pressed"), "true");
    f.trustedClick(f.action(CHANNEL, "autoOpen"));
    assert.equal(f.action().getAttribute("aria-pressed"), "true");
    f.trustedClick(f.action());
    assert.ok(f.action(), "turning off both retains the channel for later re-enabling");
    assert.equal(f.chrome.testState.sync.liveStartNotificationsEnabled, false);
    assert.equal(f.chrome.testState.sync.liveStartAutoOpenEnabled, undefined);
    assert.equal(f.chrome.testState.local[KEY][0].notify, false);
    assert.equal(f.chrome.testState.local[KEY][0].autoOpen, false);
});
test("search discards old responses on input edits, close, route change and hiding", async (t) => {
    const f = fixture(t);
    await f.open();
    const responses = [];
    f.setFetch(() => new Promise((resolve) => responses.push(resolve)));
    f.type("이전");
    f.submit();
    f.submit();
    assert.equal(f.requests.length, 1, "duplicate submit while pending is ignored");
    f.type("다음");
    assert.equal(f.requests[0].signal.aborted, true);
    f.submit();
    responses[1](searchResponse(channel(SECOND)));
    await waitForCondition(() => f.action(SECOND));
    responses[0](searchResponse(channel()));
    await new Promise(setImmediate);
    assert.equal(f.action(), null);
    for (const dismiss of [
        () => f.w.document.dispatchEvent(new f.w.KeyboardEvent("keydown", { key: "Escape" })),
        () => f.navigate("/" + SECOND),
        () => f.change({ liveStartButtonEnabled: false }, "sync"),
    ]) {
        if (!f.panel()) await f.open();
        f.type("새 검색");
        f.submit();
        const index = f.requests.length - 1;
        dismiss();
        assert.equal(f.requests[index].signal.aborted, true);
        assert.equal(f.panel(), null);
        responses[index](searchResponse(channel()));
        await new Promise(setImmediate);
        assert.equal(f.panel(), null);
    }
    assert.equal(f.trigger(), null);
});
test("search handles empty, invalid and failed responses without inventing results", async (t) => {
    const f = fixture(t);
    await f.open();
    f.setFetch(async () => searchResponse());
    f.type("없음");
    f.submit();
    await waitForCondition(() => f.panel().textContent.includes("검색 결과 없음"));
    f.setFetch(async () => {
        throw new Error("network");
    });
    f.type("실패");
    f.submit();
    await waitForCondition(() => f.panel().textContent.includes("채널 검색 실패"));
    f.setFetch(async () => ({ code: 200, content: {} }));
    f.type("형식");
    f.submit();
    await waitForCondition(() => f.panel().textContent.includes("채널 검색 실패"));
    f.setFetch(async () =>
        searchResponse(
            channel(),
            channel(),
            { channelId: "../bad", channelName: "오류" },
            { ...channel(SECOND), channelName: "" },
            channel(SECOND),
            channel("c".repeat(32))
        )
    );
    await f.search();
    assert.equal(f.panel().querySelectorAll(".bcls-row").length, 2);
    assert.equal(f.action("c".repeat(32)), null, "results are bounded to the requested five entries");
});
test("display option removes UI and listeners without deleting registration and restores one button", async (t) => {
    const saved = { ...channel(), notify: true, autoOpen: true };
    const f = fixture(t, { channels: [saved] });
    await f.open();
    f.change({ liveStartButtonEnabled: false }, "sync");
    assert.equal(f.trigger(), null);
    assert.equal(f.panel(), null);
    assert.deepEqual(f.chrome.testState.local[KEY], [saved]);
    f.change({ liveStartButtonEnabled: true }, "sync");
    await f.open();
    assert.ok(f.action());
    f.w.document.getElementById(ID).remove();
    await waitForCondition(() => f.trigger());
    assert.equal(f.panel(), null);
    f.w.document.getElementById("header").outerHTML = header();
    await waitForCondition(() => f.trigger());
    assert.equal(f.w.document.querySelectorAll("#" + ID).length, 1);
    f.w.dispatchEvent(new f.w.Event("pagehide"));
    assert.equal(f.trigger(), null);
    f.w.dispatchEvent(new f.w.Event("pageshow"));
    await f.open();
    f.trustedClick(f.action());
    assert.equal(f.sent.length, 1);
});
test("disabled initial option and late header mounting do not create stray UI", async (t) => {
    const f = fixture(t, { visible: false, withHeader: false });
    await new Promise((resolve) => f.w.requestAnimationFrame(resolve));
    assert.equal(f.trigger(), null);
    f.w.document.body.insertAdjacentHTML("afterbegin", header());
    f.change({ liveStartButtonEnabled: true }, "sync");
    await f.open();
    assert.equal(f.requests.length, 0);
    f.w.document.body.dispatchEvent(new f.w.Event("pointerdown", { bubbles: true }));
    assert.equal(f.panel(), null);
    await f.open();
    f.w.document.dispatchEvent(new f.w.KeyboardEvent("keydown", { key: "Escape" }));
    assert.equal(f.w.document.activeElement, f.trigger());
});
test("late save acknowledgements preserve newer storage and do not reopen panels", async (t) => {
    const f = fixture(t);
    await f.open();
    await f.search();
    let reply;
    f.setSend((_message, callback) => {
        reply = callback;
    });
    f.trustedClick(f.action());
    assert.equal(f.action().disabled, true);
    assert.equal(f.action(CHANNEL, "autoOpen").disabled, true);
    f.trustedClick(f.action());
    assert.equal(f.sent.length, 1);
    const saved = { ...channel(), notify: true, autoOpen: false };
    f.change({ [KEY]: [saved] });
    f.change({ [KEY]: [{ ...saved, notify: false }] });
    reply({ ok: true, channels: [saved] });
    assert.equal(f.action().getAttribute("aria-pressed"), "false");
    assert.match(f.message().textContent, /현재 저장된/);
    f.trustedClick(f.action());
    f.navigate("/lives");
    reply({ ok: true, channels: [saved] });
    assert.equal(f.panel(), null);
});
test("failed saves and runtime errors remain unregistered and unrelated DOM changes do not scan", async (t) => {
    const f = fixture(t);
    await f.open();
    await f.search();
    f.setSend((_message, callback) => callback({ ok: false, error: "최대 32개 채널까지 등록 가능." }));
    f.trustedClick(f.action());
    assert.equal(f.action().getAttribute("aria-pressed"), "false");
    assert.match(f.message().textContent, /32개/);
    f.setSend((_message, callback) => {
        f.chrome.runtime.lastError = { message: "Worker unavailable" };
        callback();
        f.chrome.runtime.lastError = undefined;
    });
    f.trustedClick(f.action());
    assert.equal(f.action().disabled, false);
    assert.match(f.message().textContent, /채널 설정 저장 실패/);
    const doc = f.w.document,
        get = doc.getElementById.bind(doc);
    let scans = 0;
    doc.getElementById = (id) => {
        if (id === "header") scans++;
        return get(id);
    };
    const unrelated = doc.createElement("div");
    doc.getElementById("layout-body").append(unrelated);
    for (let i = 0; i < 30; i++) unrelated.append(doc.createElement("span"));
    await new Promise((resolve) => f.w.requestAnimationFrame(resolve));
    assert.equal(scans, 0);
});

test("synthetic registration clicks cannot change notification, auto-entry or removal", async (t) => {
    const saved = { ...channel(), notify: true, autoOpen: true };
    const f = fixture(t, { channels: [saved] });
    await f.open();
    for (const key of ["notify", "autoOpen", "remove"]) {
        const button = f.action(CHANNEL, key);
        button.click();
        button.dispatchEvent(new f.w.MouseEvent("click", { bubbles: true }));
    }
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.chrome.testState.local[KEY], [saved]);
    await f.search();
    f.action(SECOND).click();
    f.action(SECOND, "autoOpen").click();
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.chrome.testState.local[KEY], [saved]);
    const button = f.action(SECOND);
    button.dataset.channelId = CHANNEL;
    button.dataset.action = "remove";
    f.trustedClick(button);
    assert.deepEqual(f.sent[0], {
        type: "cheese-spanner:live-start:channels",
        kind: "set-notify",
        channel: { channelId: SECOND, notify: true },
    });
});

test("the header entry and panel use the shared theme and the shared bundled Pretendard face", async (t) => {
    const saved = { ...channel(), notify: true, autoOpen: false };
    const f = fixture(t, { channels: [saved] });
    await f.open();
    const { document } = f.w;
    const style = document.getElementById(ID + "-style");
    assertUsesSharedTheme(assert, f.w, style, "live-start registration");
    assert.deepEqual(colorLiterals(style.textContent), [], "no static theme colors remain in the feature");

    const themes = document.querySelectorAll("#cheese-spanner-ui-theme");
    assert.equal(themes.length, 1);
    const faces = Array.from(themes[0].sheet.cssRules).filter((rule) => rule.type === 5);
    assert.equal(faces.length, 1);
    assert.equal(faces[0].style.getPropertyValue("font-family").replace(/["']/g, ""), "CheeseSpanner Pretendard");
    assert.ok(
        themes[0].textContent.includes('url("chrome-extension://cheese-spanner/vendor/fonts/PretendardVariable.woff2")')
    );
    const entry = document.getElementById(ID);
    entry.parentElement.style.fontFamily = "NativeHeader";
    for (const node of [entry, f.trigger()]) assert.equal(f.w.getComputedStyle(node).fontFamily, "NativeHeader");
    for (const node of [f.panel(), f.input(), f.action()]) {
        const family = computedThemeValue(f.w, node, "font-family");
        assert.match(family, /^"CheeseSpanner Pretendard", -apple-system/, node.id || node.tagName);
    }

    const value = (node, property) => computedThemeValue(f.w, node, property);
    const root = document.documentElement;
    const hint = f.panel().querySelector(".bcls-hint");
    const pressed = f.action(CHANNEL, "notify");
    const idle = f.action(CHANNEL, "autoOpen");
    const selectedTab = f.panel().querySelector('.bcls-modes button[aria-pressed="true"]');
    const selectedTabRule = cssBlocks(style.textContent).find(({ selector }) =>
        selector.endsWith('.bcls-modes button[aria-pressed="true"]')
    );
    assert.match(selectedTabRule.declarations, /border-color:var\(--bct-brand-text\)/);
    assert.equal(pressed.getAttribute("aria-pressed"), "true");
    for (const [label, mark, expected] of [
        ["default dark", () => {}, ["#1c1d1f", "#ffffff", "#c9cedc", "#00ffa3", "#00ffa326", "#9da5b6", "#202224"]],
        [
            "light",
            () => {
                root.className = "light";
                root.setAttribute("data-theme", "light");
            },
            ["#ffffff", "#0e0f10", "#2e3033", "#23815a", "#1bb37326", "#4d4d4d", "#f0f1f2"],
        ],
    ]) {
        mark();
        assert.deepEqual(
            [
                value(f.panel(), "background-color"),
                value(f.panel(), "color"),
                value(hint, "color"),
                value(pressed, "color"),
                value(pressed, "background-color"),
                value(idle, "color"),
                value(idle, "background-color"),
            ],
            expected,
            label
        );
        assert.equal(value(selectedTab, "color"), value(root, "--bct-text"));
        assert.equal(value(selectedTab, "background-color"), value(root, "--bct-brand-weak"));
        assert.equal(value(f.panel(), "box-shadow"), value(root, "--bct-shadow"), `${label} shares the popover shadow`);
    }
});
test("channel tooltips escape the scrolling list without requiring the new visibility keyword", async (t) => {
    const f = fixture(t, { autoOpenEnabled: true, channels: [{ ...channel(), notify: true, autoOpen: true }] });
    await f.open();
    // Chrome 151 supports scoped anchors but rejects position-visibility:anchor-visible.
    const { cssRules } = f.w.document.getElementById(ID + "-style").sheet;
    const scoped = Array.from(cssRules).find((rule) => rule.conditionText?.includes("anchor-scope"));
    assert.ok(scoped);
    assert.doesNotMatch(scoped.conditionText, /position-visibility/);
    for (const action of ["fastWait", "notify", "autoOpen", "remove"]) {
        const button = f.action(CHANNEL, action);
        const tip = button.querySelector(".bcls-tip");
        const rules = Array.from(scoped.cssRules).filter((rule) => tip.matches(rule.selectorText));
        const anchor = f.w.getComputedStyle(button).getPropertyValue("anchor-name");
        assert.ok(anchor && rules.some((rule) => rule.style.getPropertyValue("position-anchor") === anchor), action);
        assert.ok(
            rules.some((rule) => rule.style.position === "fixed"),
            action
        );
    }
});
test("the open panel stacks above the native in-page PiP instead of under it", async (t) => {
    const f = fixture(t, { channels: [{ ...channel(), notify: true }] });
    await f.open();
    const { document } = f.w;
    // 2026-11-04 bundle: ._container_*._type_pip_* is position:fixed with z-index 20000 at the bottom right.
    const NATIVE_PIP_Z = 20000;
    const style = f.w.getComputedStyle(f.panel());
    assert.equal(style.getPropertyValue("position"), "fixed");
    const z = Number(computedThemeValue(f.w, f.panel(), "z-index"));
    assert.ok(Number.isInteger(z) && z > NATIVE_PIP_Z, "panel z-index " + z + " is above the PiP");
    // A stacking-context ancestor would cap the value, so the panel stays a direct child of <body>.
    assert.equal(f.panel().parentElement, document.body);
});
test("header entry renders an accessible broadcast icon button that reflects fast-wait state and compact rules", async (t) => {
    const f = fixture(t, { channels: [{ ...channel(), notify: true, autoOpen: false }] });
    await waitForCondition(() => f.trigger());
    const trigger = f.trigger();
    const svg = trigger.querySelector('svg[aria-hidden="true"]');
    const tip = trigger.querySelector('.bcls-entry-tip[aria-hidden="true"]');
    assert.ok(svg, "renders decorative icon svg");
    assert.ok(svg.querySelector("circle") && svg.querySelectorAll("path").length === 4, "uses broadcast waves icon");
    assert.ok(tip, "renders hover/focus tooltip");
    assert.equal(trigger.getAttribute("aria-label"), "방송 알림");
    assert.equal(tip.textContent, "방송 알림");
    assert.equal(trigger.hasAttribute("data-fast-wait"), false);

    // Fast-wait state reflects on the header button even while the panel is closed.
    const fastKey = "betterchzzk:live-start-fast-wait";
    f.change({ [fastKey]: { channelId: CHANNEL, expiresAt: Date.now() + 60000, retryAt: 0 } });
    assert.equal(trigger.hasAttribute("data-fast-wait"), true);
    assert.equal(trigger.getAttribute("aria-label"), "방송 알림 · 5초 빠른 대기 중");
    assert.equal(tip.textContent, "방송 알림 · 5초 빠른 대기 중");

    f.change({ [fastKey]: null });
    assert.equal(trigger.hasAttribute("data-fast-wait"), false);
    assert.equal(trigger.getAttribute("aria-label"), "방송 알림");
    assert.equal(tip.textContent, "방송 알림");

    const css = f.w.document.getElementById(ID + "-style").textContent;
    assert.match(css, /button>svg\{width:26px;height:26px/);
    assert.match(css, /@media\(max-width:1320px\)\{[\s\S]*width:34px;height:34px[\s\S]*width:22px;height:22px/);
    assert.match(
        css,
        /\.bcls-entry-tip\{[^}]*font-family:-apple-system,BlinkMacSystemFont,"Malgun Gothic","맑은 고딕",Helvetica,Arial,sans-serif;font-size:12px;font-weight:400;line-height:17px/
    );

    await f.open();
    const notifyToggle = f.action(CHANNEL, "notify");
    const autoOpenToggle = f.action(CHANNEL, "autoOpen");
    const removeButton = f.action(CHANNEL, "remove");
    assert.ok(notifyToggle.querySelector('svg.bcls-fill[aria-hidden="true"]'));
    assert.ok(autoOpenToggle.querySelector('svg[aria-hidden="true"]:not(.bcls-fill)'));
    assert.ok(removeButton.querySelector('svg[aria-hidden="true"]'));
    assert.equal(notifyToggle.querySelector('.bcls-tip[aria-hidden="true"]').textContent, "데스크톱 알림");
    assert.equal(autoOpenToggle.querySelector('.bcls-tip[aria-hidden="true"]').textContent, "자동 탭 열기");
    assert.equal(removeButton.querySelector('.bcls-tip[aria-hidden="true"]').textContent, "등록 해제");
    assert.equal(notifyToggle.querySelector(".bcls-switch"), null);
    assert.equal(autoOpenToggle.querySelector(".bcls-switch"), null);
});

test("leaving a page after the extension reloaded cleans up without the storage API", async (t) => {
    const f = fixture(t, { channels: [{ ...channel(), notify: true }] });
    await f.open();
    const errors = [];
    f.w.addEventListener("error", (event) => errors.push(event.error || event.message));
    // 확장을 새로고침하면 이미 열린 탭에 남은 이전 스크립트에서는 chrome.storage가 사라져요.
    delete f.w.chrome.storage;
    f.w.dispatchEvent(new f.w.Event("pagehide"));
    assert.deepEqual(errors, []);
    assert.equal(f.trigger(), null);
    assert.equal(f.panel(), null);
});
