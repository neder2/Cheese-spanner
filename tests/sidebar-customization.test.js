const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { waitForCondition: waitForSharedCondition } = require("./helpers/wait-for-condition.js");
const { forwardSettingsStore } = require("./helpers/settings-store-emulation.js");
const { assertUsesSharedTheme, colorLiterals, computedThemeValue } = require("./helpers/bct-theme-assertions.js");

const repoRoot = path.join(__dirname, "..");
const STORAGE_KEY = "betterchzzkPinnedFollowingChannelIds";

test("offline hiding is independent of pinning and follows href reuse, routes, and remounts", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: false, followingOfflineHidden: true });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const originalSidebar = document.getElementById("sidebar").outerHTML;
    let requests = 0;
    dom.window.fetch = async () => {
        requests += 1;
        throw new Error("Unexpected request");
    };
    evalSidebarScripts(dom);
    const hidden = (id) => dom.window.getComputedStyle(document.getElementById(id)).display === "none";
    await waitForCondition(() => hidden("offlineB"));
    assert.equal(hidden("liveA"), false);
    assert.equal(hidden("mainLive"), false);
    assert.equal(document.querySelector("[data-bcsf-pin-mode-button]"), null);
    const row = document.getElementById("offlineB");
    row.querySelector("a").href = "/live/channel-b";
    await waitForCondition(() => !hidden("offlineB"));
    row.querySelector("a").href = "/channel-b";
    await waitForCondition(() => hidden("offlineB"));
    row.querySelector("a").href = "/video/123";
    await waitForCondition(() => !hidden("offlineB"));
    document.getElementById("sidebar").outerHTML = originalSidebar;
    dom.window.history.pushState({}, "", "/following");
    await waitForCondition(() => hidden("offlineB"));
    chrome.testState.emitSync({ followingOfflineHidden: { newValue: false } });
    await waitForCondition(() => !hidden("offlineB"));
    assert.equal(document.querySelector("[data-bcsf-offline-hidden]"), null);
    assert.equal(document.getElementById("cheese-spanner-sidebar-customization-style"), null);
    chrome.testState.emitSync({ followingOfflineHidden: { newValue: true } });
    await waitForCondition(() => hidden("offlineB"));
    assert.equal(requests, 0);
});

test("unrelated status changes by the following title never rescan other rows before a frame or delay link reuse", async (t) => {
    const dom = createSidebarDom(createFakeChrome({ followingOfflineHidden: true, [STORAGE_KEY]: ["channel-b"] }));
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const section = document.getElementById("followingSection");
    const header = section.querySelector("header");
    const status = document.createElement("span");
    status.textContent = "1명";
    header.append(status);
    evalSidebarScripts(dom);
    const row = document.getElementById("offlineB");
    const untouched = document.getElementById("liveA");
    await waitForCondition(() => row.hasAttribute("data-bcsf-pinned") && row.hasAttribute("data-bcsf-offline-hidden"));
    await new Promise((resolve) => dom.window.requestAnimationFrame(() => dom.window.requestAnimationFrame(resolve)));
    const frames = [];
    dom.window.requestAnimationFrame = (fn) => frames.push(fn);
    let reads = 0;
    const query = untouched.querySelectorAll.bind(untouched);
    untouched.querySelectorAll = (...args) => {
        if (args[0] === "a[href]") reads++;
        return query(...args);
    };
    status.firstChild.data = "2명";
    await Promise.resolve();
    status.textContent = "3명";
    await Promise.resolve();
    status.innerHTML = "<span><b>4명</b></span>";
    await Promise.resolve();
    status.textContent = "5명";
    row.querySelector("a").href = "/live/channel-c";
    await Promise.resolve();
    assert.equal(reads, 0);
    assert.equal(row.hasAttribute("data-bcsf-offline-hidden"), false);
    assert.equal(row.hasAttribute("data-bcsf-pinned"), false);
    assert.equal(row.getAttribute("data-bcsf-channel-id"), "channel-c");
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.ok(reads > 0);
    const button = document.getElementById("followingRefresh");
    const next = button.cloneNode(true);
    button.remove();
    header.append(next);
    await Promise.resolve();
    assert.equal(next.previousElementSibling?.hasAttribute("data-bcsf-pin-mode-button"), true);
    header.querySelector("a").href = "/video";
    header.querySelector("strong").textContent = "추천 채널";
    await Promise.resolve();
    assert.equal(untouched.hasAttribute("data-bcsf-row"), false);
    header.querySelector("strong").textContent = "팔로잉 채널";
    await Promise.resolve();
    assert.equal(untouched.hasAttribute("data-bcsf-row"), true);
});

test("offline rows stay hidden before the next frame during repeated native row replacement", async (t) => {
    const dom = createSidebarDom(createFakeChrome({ followingOfflineHidden: true }));
    t.after(() => dom.window.close());
    const { document } = dom.window;
    evalSidebarScripts(dom);
    await waitForCondition(() => document.getElementById("offlineB").hasAttribute("data-bcsf-offline-hidden"));
    // Hold the next animation frame: native DOM replacement must be filtered before paint.
    dom.window.requestAnimationFrame = () => 12345;
    const list = document.getElementById("followingList");
    for (let update = 0; update < 3; update += 1) {
        list.innerHTML =
            '<li><a href="/live/channel-a">Live</a></li>' +
            ["b", "c", "d"].map((id) => `<li><a href="/channel-${id}">${id}</a></li>`).join("");
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(list.firstElementChild.hasAttribute("data-bcsf-offline-hidden"), false);
        for (const row of Array.from(list.children).slice(1)) {
            assert.equal(dom.window.getComputedStyle(row).display, "none", "replacement must not wait for RAF");
        }
    }
    const reused = list.lastElementChild;
    reused.querySelector("a").href = "/live/channel-d";
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(reused.hasAttribute("data-bcsf-offline-hidden"), false);
    reused.querySelector("a").href = "/channel-d";
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(reused.getAttribute("data-bcsf-offline-hidden"), "1");
    const liveClone = reused.cloneNode(true);
    liveClone.querySelector("a").href = "/live/channel-e";
    list.append(liveClone);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(liveClone.hasAttribute("data-bcsf-offline-hidden"), false);

    const replacementList = list.cloneNode(true);
    for (const row of replacementList.children) row.removeAttribute("data-bcsf-offline-hidden");
    list.replaceWith(replacementList);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(replacementList.children[1].getAttribute("data-bcsf-offline-hidden"), "1");
    assert.equal(replacementList.lastElementChild.hasAttribute("data-bcsf-offline-hidden"), false);
});

test("expanded following pins recover replaced rows before RAF without changing saved pins", async (t) => {
    const pins = ["channel-b", "channel-c"];
    const chrome = createFakeChrome({ [STORAGE_KEY]: pins });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.insertAdjacentHTML(
        "beforeend",
        ["d", "e", "f", "g", "h"]
            .map((id) => `<li><a href="/live/channel-${id}"><span class="name_text">${id}</span></a></li>`)
            .join("")
    );
    const nativeRows = list.innerHTML;
    let writes = 0;
    let requests = 0;
    chrome.storage.sync.set = () => writes++;
    dom.window.fetch = () => {
        requests++;
        throw new Error("Expanded pin repair must not fetch a replacement list");
    };
    evalSidebarScripts(dom);
    await waitForCondition(() => document.getElementById("liveC").hasAttribute("data-bcsf-pinned"));
    // Let frames already queued by initial icon insertion drain before replacing RAF.
    await new Promise((resolve) => dom.window.requestAnimationFrame(() => dom.window.requestAnimationFrame(resolve)));
    // Deliberately hold RAF so this checks mutation delivery, not eventual restoration.
    dom.window.requestAnimationFrame = () => 12345;
    for (let update = 0; update < 3; update++) {
        list.innerHTML = nativeRows;
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(document.getElementById("liveC").getAttribute("data-bcsf-order-group"), "pinned");
        assert.equal(document.getElementById("offlineB").getAttribute("data-bcsf-order-group"), "offline-pinned");
        assert.equal(list.querySelectorAll("[data-bcsf-pin-indicator]").length, 2);
        assert.equal(dom.window.getComputedStyle(document.getElementById("liveC")).order, "-3");
    }

    const untouched = document.getElementById("liveA");
    const query = untouched.querySelectorAll.bind(untouched);
    let untouchedReads = 0;
    untouched.querySelectorAll = (...args) => {
        untouchedReads++;
        return query(...args);
    };
    const row = document.getElementById("liveC");
    row.querySelector(".name_text").outerHTML = '<span class="name_text">감마 갱신</span>';
    await new Promise((resolve) => setTimeout(resolve, 0));
    const icon = row.querySelector("[data-bcsf-pin-indicator]");
    assert.ok(icon, "a replaced name restores its pin before RAF");
    document.getElementById("liveCViewer").textContent = "456명";
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(row.querySelector("[data-bcsf-pin-indicator]"), icon);
    assert.equal(untouchedReads, 0, "row updates must not immediately rescan the full list");
    assert.equal(requests, 0);
    assert.equal(writes, 0);
    assert.deepEqual(chrome.testState.sync[STORAGE_KEY], pins);
});

test("immediate pin repair revalidates reused links and restores replaced lists", async (t) => {
    const chrome = createFakeChrome({ [STORAGE_KEY]: ["channel-c"], followingOfflineHidden: true });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const nativeSidebar = document.getElementById("sidebar").outerHTML;
    evalSidebarScripts(dom);
    await waitForCondition(() => document.getElementById("liveC").hasAttribute("data-bcsf-pinned"));
    dispatchClick(dom, document.getElementById("cheese-spanner-following-pin-mode"));
    await waitForCondition(() => document.querySelector("#liveC a").getAttribute("aria-pressed") === "true");
    dom.window.requestAnimationFrame = () => 12345;
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    const row = document.getElementById("liveC");
    const link = row.querySelector("a");
    link.href = "/live/channel-z";
    await tick();
    assert.equal(row.hasAttribute("data-bcsf-pinned"), false);
    assert.equal(link.getAttribute("aria-pressed"), "false");
    assert.equal(row.querySelector("[data-bcsf-pin-indicator]"), null);
    link.href = "/channel-c";
    await tick();
    assert.equal(row.getAttribute("data-bcsf-order-group"), "offline-pinned");
    assert.equal(link.getAttribute("aria-pressed"), "true");
    assert.equal(row.getAttribute("data-bcsf-offline-hidden"), "1");
    link.href = "/video/123";
    await tick();
    assert.equal(row.hasAttribute("data-bcsf-pinned"), false);
    assert.equal(link.hasAttribute("role"), false);
    assert.equal(row.hasAttribute("data-bcsf-offline-hidden"), false);

    const list = document.getElementById("followingList");
    const replacement = document.createElement("ul");
    replacement.innerHTML =
        '<li id="replacementPin"><a href="/live/channel-c"><span class="name_text">감마</span></a></li>';
    list.replaceWith(replacement);
    await tick();
    assert.equal(replacement.getAttribute("data-bcsf-list"), "1");
    assert.equal(document.getElementById("replacementPin").getAttribute("data-bcsf-pinned"), "1");
    assert.equal(document.querySelector("#replacementPin a").getAttribute("aria-pressed"), "true");
    document.getElementById("sidebar").outerHTML = nativeSidebar;
    dom.window.history.pushState({}, "", "/following");
    await waitForCondition(() => document.getElementById("liveC").getAttribute("data-bcsf-pinned") === "1");
    assert.equal(document.querySelectorAll("#liveC [data-bcsf-pin-indicator]").length, 1);
});

test("initial saved pins apply without RAF and immediate repair stops when pinning is disabled", async (t) => {
    const chrome = createFakeChrome({ [STORAGE_KEY]: ["channel-c"], followingOfflineHidden: true });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const read = chrome.storage.sync.get.bind(chrome.storage.sync);
    let finishPinRead;
    chrome.storage.sync.get = (keys, callback) => {
        if (keys === STORAGE_KEY) finishPinRead = () => callback({ [STORAGE_KEY]: ["channel-c"] });
        else read(keys, callback);
    };
    const frames = new Map();
    let nextFrame = 0;
    dom.window.requestAnimationFrame = (callback) => {
        frames.set(++nextFrame, callback);
        return nextFrame;
    };
    dom.window.cancelAnimationFrame = (id) => frames.delete(id);
    const flushFrame = () => {
        const pending = Array.from(frames.values());
        frames.clear();
        pending.forEach((callback) => callback());
    };
    evalSidebarScripts(dom);
    await waitForCondition(() => finishPinRead);
    flushFrame();
    assert.equal(document.getElementById("cheese-spanner-following-pin-mode"), null);
    finishPinRead();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(document.getElementById("liveC").getAttribute("data-bcsf-pinned"), "1");
    chrome.testState.emitSync({ followingPinEnabled: { newValue: false } });
    flushFrame();
    const row = document.getElementById("liveC");
    row.querySelector(".name_text").textContent = "감마 갱신";
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(row.hasAttribute("data-bcsf-pinned"), false);
    assert.equal(row.querySelector("[data-bcsf-pin-indicator]"), null);
    assert.equal(document.getElementById("cheese-spanner-following-pin-mode"), null);
    chrome.testState.emitSync({ followingPinEnabled: { newValue: true } });
    flushFrame();
    assert.equal(row.getAttribute("data-bcsf-pinned"), "1");
    assert.equal(row.querySelectorAll("[data-bcsf-pin-indicator]").length, 1);
});

test("offline hiding takes precedence over offline pin order without losing saved pins", async (t) => {
    const pins = ["channel-b"];
    const chrome = createFakeChrome({
        followingOfflineHidden: true,
        followingPinOfflineToTopEnabled: true,
        [STORAGE_KEY]: pins,
    });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    evalSidebarScripts(dom);
    const row = document.getElementById("offlineB");
    await waitForCondition(() => row.hasAttribute("data-bcsf-pinned") && row.hasAttribute("data-bcsf-offline-hidden"));
    assert.equal(dom.window.getComputedStyle(row).display, "none");
    chrome.testState.emitSync({ followingPinEnabled: { newValue: false } });
    await waitForCondition(() => !row.hasAttribute("data-bcsf-pinned"));
    assert.equal(dom.window.getComputedStyle(row).display, "none");
    chrome.testState.emitSync({ followingPinEnabled: { newValue: true }, followingOfflineHidden: { newValue: false } });
    await waitForCondition(() => row.hasAttribute("data-bcsf-pinned") && !row.hasAttribute("data-bcsf-offline-hidden"));
    assert.notEqual(dom.window.getComputedStyle(row).display, "none");
    assert.deepEqual(chrome.testState.sync[STORAGE_KEY], pins);
});

test("sidebar sections hide independently, restore reused nodes, and survive sidebar remounts", async (t) => {
    const entries = [
        ["sidebarPopularCategoriesHidden", "인기 카테고리"],
        ["sidebarUpcomingScheduleHidden", "다가오는 방송 일정"],
        ["sidebarPartnerStreamersHidden", "파트너 스트리머"],
        ["sidebarServiceLinksHidden", "서비스 바로가기"],
    ];
    const chrome = createFakeChrome({ followingPinEnabled: false });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    // 2026-09-06 https://chzzk.naver.com/에서 확인한 nav/div/strong과 새 창 안내 구조.
    const markup = entries
        .map(
            ([key, title], index) =>
                `<nav id="${key}"><div><strong>${index === 2 ? `<a href="/partner">${title}<span class="blind">새 창으로 열림</span></a>` : title + (index === 3 ? '<span class="blind">새 창으로 열림</span>' : "")}</strong></div><ul><li>목록</li></ul></nav>`
        )
        .join("");
    document.getElementById("sidebar").insertAdjacentHTML("beforeend", markup);
    evalSidebarScripts(dom);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(document.querySelector("[data-bcsf-section-hidden]"), null);
    for (const [key] of entries) {
        chrome.testState.emitSync({ [key]: { newValue: true } });
        await waitForCondition(() => document.getElementById(key).hasAttribute("data-bcsf-section-hidden"));
        assert.equal(dom.window.getComputedStyle(document.getElementById(key)).display, "none");
        assert.equal(document.querySelectorAll("[data-bcsf-section-hidden]").length, 1);
        chrome.testState.emitSync({ [key]: { newValue: false } });
        await waitForCondition(() => !document.querySelector("[data-bcsf-section-hidden]"));
        assert.notEqual(dom.window.getComputedStyle(document.getElementById(key)).display, "none");
    }
    chrome.testState.emitSync(Object.fromEntries(entries.map(([key]) => [key, { newValue: true }])));
    await waitForCondition(() => document.querySelectorAll("[data-bcsf-section-hidden]").length === 4);
    const reused = document.getElementById(entries[0][0]);
    reused.querySelector("strong").firstChild.textContent = "팔로잉 채널";
    await waitForCondition(() => !reused.hasAttribute("data-bcsf-section-hidden"));
    assert.equal(document.getElementById("mainMenu").hasAttribute("data-bcsf-section-hidden"), false);
    document.getElementById("sidebar").outerHTML = `<aside id="sidebar">${markup}</aside>`;
    await waitForCondition(() => document.querySelectorAll("[data-bcsf-section-hidden]").length === 4);
    chrome.testState.emitSync(Object.fromEntries(entries.map(([key]) => [key, { newValue: false }])));
    await waitForCondition(() => !document.querySelector("[data-bcsf-section-hidden]"));
    assert.equal(document.getElementById("cheese-spanner-sidebar-customization-style"), null);
});

test("partner section recognizes the current title outside its icon link and clears reused sections", async (t) => {
    const chrome = createFakeChrome({ sidebarPartnerStreamersHidden: true, followingPinEnabled: false });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    // 2026-09-11 https://chzzk.naver.com/lives: strong owns the title text; a only owns the icon and blind label.
    const markup = `<nav id="partnerSection"><div><strong><i></i>파트너 스트리머<a href="/partner" rel="noreferrer" target="_blank"><svg aria-hidden="true"></svg><span class="blind">파트너 스트리머 새 창으로 열림</span></a></strong></div><ul><li>목록</li></ul></nav>`;
    document.getElementById("sidebar").insertAdjacentHTML("beforeend", markup);
    evalSidebarScripts(dom);
    const section = document.getElementById("partnerSection");
    await waitForCondition(() => section.hasAttribute("data-bcsf-section-hidden"));
    assert.equal(dom.window.getComputedStyle(section).display, "none");
    assert.equal(document.getElementById("followingSection").hasAttribute("data-bcsf-section-hidden"), false);
    chrome.testState.emitSync({ sidebarPartnerStreamersHidden: { newValue: false } });
    await waitForCondition(() => !section.hasAttribute("data-bcsf-section-hidden"));
    assert.notEqual(dom.window.getComputedStyle(section).display, "none");
    chrome.testState.emitSync({ sidebarPartnerStreamersHidden: { newValue: true } });
    await waitForCondition(() => section.hasAttribute("data-bcsf-section-hidden"));
    section.querySelector("strong").childNodes[1].textContent = "팔로잉 채널";
    await waitForCondition(() => !section.hasAttribute("data-bcsf-section-hidden"));
    section.outerHTML = markup;
    dom.window.history.pushState({}, "", "/following");
    await waitForCondition(() => document.getElementById("partnerSection").hasAttribute("data-bcsf-section-hidden"));
    document.getElementById("sidebar").outerHTML = `<aside id="sidebar">${markup}</aside>`;
    await waitForCondition(() => document.getElementById("partnerSection").hasAttribute("data-bcsf-section-hidden"));
    chrome.testState.emitSync({ sidebarPartnerStreamersHidden: { newValue: false } });
    await waitForCondition(() => !document.querySelector("[data-bcsf-section-hidden]"));
    assert.equal(document.getElementById("cheese-spanner-sidebar-customization-style"), null);
});

function readRepoFile(...parts) {
    return fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
}

function createStorageArea(initialData, runtime) {
    const data = { ...initialData };
    const state = { failNextSet: false };
    return {
        data,
        state,
        get(keys, callback) {
            const result = {};
            for (const key of Array.isArray(keys) ? keys : [keys]) {
                if (Object.hasOwn(data, key)) result[key] = data[key];
            }
            setTimeout(() => callback(result), 0);
        },
        set(values, callback) {
            setTimeout(() => {
                if (state.failNextSet) {
                    state.failNextSet = false;
                    runtime.lastError = { message: "sync write failed" };
                    callback?.();
                    delete runtime.lastError;
                    return;
                }
                Object.assign(data, values || {});
                callback?.();
            }, 0);
        },
    };
}

function createFakeChrome(sync = {}) {
    const runtime = {
        sendMessage(message, callback) {
            forwardSettingsStore(fake, message, callback);
        },
    };
    const syncArea = createStorageArea(sync, runtime);
    const storageChangeListeners = [];
    const fake = {
        runtime,
        storage: {
            sync: syncArea,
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
            syncArea,
            storageChangeListeners,
            emitSync(changes) {
                for (const [key, change] of Object.entries(changes)) {
                    if (Object.hasOwn(change || {}, "newValue")) syncArea.data[key] = change.newValue;
                }
                for (const listener of [...storageChangeListeners]) listener(changes, "sync");
            },
        },
    };
    return fake;
}

function createSidebarDom(chrome) {
    const dom = new JSDOM(
        [
            "<!doctype html>",
            "<body>",
            '<header><a id="headerCheese" href="/cheezefarm">헤더 치즈</a></header>',
            '<aside id="sidebar">',
            '<nav id="mainMenu"><ul>',
            '<li><a href="/following">팔로잉</a></li>',
            '<li id="cheeseItem"><a href="/cheezefarm">치즈팜</a></li>',
            "</ul></nav>",
            '<nav id="followingSection">',
            '<header><strong>팔로잉 채널</strong><a href="/following?tab=LIVE">전체보기</a>',
            '<button id="followingRefresh" class="native-icon-button" type="button" aria-label="새로고침"></button>',
            "</header>",
            '<ul id="followingList">',
            '<li id="liveA"><a href="/live/channel-a"><span class="name_text">알파</span></a></li>',
            '<li id="offlineB"><a href="/channel-b"><span class="name_text">베타</span></a></li>',
            '<li id="liveC"><a href="/live/channel-c"><span class="name_text">감마</span></a>',
            '<span id="liveCViewer">321명</span><button id="liveCNativeControl" type="button">메뉴</button></li>',
            "</ul>",
            "</nav>",
            "</aside>",
            '<main><ul><li id="mainLive"><a href="/live/main-channel">본문 방송</a></li></ul></main>',
            "</body>",
        ].join(""),
        {
            url: "https://chzzk.naver.com/lives",
            runScripts: "outside-only",
            pretendToBeVisual: true,
        }
    );
    dom.window.chrome = chrome;
    return dom;
}

function evalRepoScript(dom, ...parts) {
    dom.window.eval(readRepoFile(...parts));
}

function evalSidebarScripts(dom) {
    evalRepoScript(dom, "features", "routeBridgePage.js");
    evalRepoScript(dom, "shared", "settings.js");
    for (const file of dataScripts) evalRepoScript(dom, ...file.split("/"));
    evalRepoScript(dom, "shared", "selectors.js");
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "shared", "followingSort.js");
    evalRepoScript(dom, "features", "followingSort.js");
    evalRepoScript(dom, "features", "sidebarCustomization.js");
}

function installSortHarness(dom, initial = {}) {
    const chrome = dom.window.chrome;
    const local = createStorageArea(initial, chrome.runtime);
    const session = createStorageArea({}, chrome.runtime);
    chrome.storage.local = local;
    chrome.storage.session = session;
    const writeLocal = local.set.bind(local);
    local.set = (values, callback) =>
        writeLocal(values, () => {
            if (chrome.runtime.lastError) {
                callback?.();
                return;
            }
            const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }]));
            for (const listener of chrome.testState.storageChangeListeners) listener(changes, "local");
            callback?.();
        });
    const sender = { id: "sort-test", frameId: 0, tab: { id: 1 }, url: "https://chzzk.naver.com/lives" };
    let handler;
    chrome.runtime.id = sender.id;
    chrome.runtime.onMessage = {
        addListener(fn) {
            handler = fn;
        },
    };
    chrome.runtime.sendMessage = (message, from = sender) => new Promise((resolve) => handler(message, from, resolve));
    evalSidebarScripts(dom);
    dom.window.CheeseSpannerFollowingSort.install(chrome);
    return { local, session, send: chrome.runtime.sendMessage };
}

function sortChoice(document, label) {
    return Array.from(document.querySelectorAll('#cheese-spanner-following-sort-menu [role="menuitemradio"]')).find(
        (button) => button.textContent === label
    );
}

function sortIncludeLiveToggle(document) {
    return document.querySelector('#cheese-spanner-following-sort-menu [role="menuitemcheckbox"]');
}

test("most watched ranks offline channels by local unique time, updates on deletion, and keeps live, pin and tie order", async (t) => {
    const ids = "abcdef12".split("").map((c) => c.repeat(32));
    const dom = createSidebarDom(createFakeChrome({ [STORAGE_KEY]: [ids[2]], liveWatchHistoryEnabled: false }));
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.innerHTML = ids
        .map((id, i) => `<li><a href="/${i < 2 ? "live/" : ""}${id}"><span class="name_text">동명 채널</span></a></li>`)
        .join("");
    const historyKey = "betterChzzkLiveWatchHistory";
    const modeKey = "cheese-spanner:following-sort";
    const start = Date.UTC(2026, 0, 1);
    function session(from, to) {
        const enteredAt = start + from * 1000,
            leftAt = start + to * 1000;
        return { enteredAt, leftAt, watchedSeconds: to - from, watchedRanges: [{ startAt: enteredAt, endAt: leftAt }] };
    }
    const history = {
        entries: {
            live: { id: "live:1", channelId: ids[1], watchedSeconds: 9999 },
            d1: {
                id: "live:2",
                channelId: ids[3],
                watchedSeconds: 260,
                sessionDetails: [session(0, 120), session(60, 180)],
            },
            d2: { id: "live:3", channelId: ids[3], watchedSeconds: 120, sessionDetails: [session(120, 240)] },
            e: { id: "live:4", channelId: ids[4], watchedSeconds: 270 },
            f: { id: "live:5", channelId: ids[5], watchedSeconds: 260 },
            unknown: { id: "live:6", channelName: "동명 채널", watchedSeconds: 9999 },
        },
    };
    const { local } = installSortHarness(dom, { [historyKey]: history });
    const reads = [];
    const get = local.get.bind(local);
    local.get = (keys, callback) => {
        reads.push(...[keys].flat());
        get(keys, callback);
    };
    const requests = [];
    dom.window.fetch = async (url) => {
        requests.push(url);
        throw Error("unexpected request");
    };
    const title = document.querySelector("#followingSection strong");
    const ranks = () =>
        Array.from(list.children)
            .sort(
                (a, b) =>
                    Number(a.style.getPropertyValue("--bcsf-sort-rank")) -
                    Number(b.style.getPropertyValue("--bcsf-sort-rank"))
            )
            .map((row) => row.querySelector("a").getAttribute("href").split("/").at(-1));
    await waitForCondition(() => title.hasAttribute("data-bcsf-sort-title"));
    dispatchClick(dom, title);
    assert.ok(!reads.includes(historyKey));
    dispatchClick(dom, sortChoice(document, "내가 많이 본 순"));
    await waitForCondition(() => ranks()[3] === ids[4]);
    assert.equal(list.getAttribute("data-bcsf-sort"), "watched");
    assert.deepEqual(ranks(), [ids[0], ids[1], ids[2], ids[4], ids[3], ids[5], ids[6], ids[7]]);
    assert.equal(dom.window.CheeseSpanner.utils.getChannelWatchSecondsById(history).get(ids[3]), 260);
    assert.equal(reads.filter((key) => key === historyKey).length, 1);
    assert.deepEqual(local.data[historyKey], history);
    const updated = { entries: [{ id: "live:new", channelId: ids[7], watchedSeconds: 500 }] };
    await new Promise((resolve) => local.set({ [historyKey]: updated }, resolve));
    await waitForCondition(() => ranks()[3] === ids[7]);
    await new Promise((resolve) => local.set({ [historyKey]: undefined }, resolve));
    await waitForCondition(() => ranks().join() === ids.join());
    assert.deepEqual(requests, []);
    assert.deepEqual(Object.keys(local.data).sort(), [historyKey, modeKey].sort());
    assert.ok(!reads.includes("cheese-spanner:following-close-dates"));
});

test("most watched replaces a recent record while retaining the channel's other broadcasts", async (t) => {
    const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
    t.after(() => dom.window.close());
    const [a, b] = ["a".repeat(32), "b".repeat(32)];
    const list = dom.window.document.getElementById("followingList");
    list.innerHTML = [a, b].map((id) => `<li><a href="/${id}">채널</a></li>`).join("");
    const key = "betterChzzkLiveWatchHistory";
    const row = (id, channelId, watchedSeconds) => ({ id, channelId, watchedSeconds });
    const history = {
        updatedAt: 10,
        entries: {
            "live:1": row("live:1", a, 100),
            "live:2": row("live:2", a, 200),
            "live:3": row("live:3", b, 400),
        },
    };
    const { local } = installSortHarness(dom, { "cheese-spanner:following-sort": "watched", [key]: history });
    const { recentKey } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
    const rank = (i) => list.children[i].style.getPropertyValue("--bcsf-sort-rank");
    await waitForCondition(() => rank(1) === "0");
    const get = local.get.bind(local);
    let reads = 0;
    local.get = (keys, callback) => {
        if ([keys].flat().includes(key)) reads++;
        get(keys, callback);
    };
    const recent = { baseUpdatedAt: 10, updatedAt: 11, entries: { "live:1": row("live:1", a, 250) } };
    await new Promise((resolve) => local.set({ [recentKey]: recent }, resolve));
    await waitForCondition(() => rank(0) === "0");
    assert.equal(reads, 0);
    await new Promise((resolve) => local.set({ [key]: { ...history, updatedAt: 12 }, [recentKey]: null }, resolve));
    await waitForCondition(() => rank(1) === "0");
    assert.equal(reads, 0);
});

test("most watched requests only channel totals and discards replies received after hiding", async (t) => {
    const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
    t.after(() => dom.window.close());
    const { document, chrome } = dom.window;
    const list = document.getElementById("followingList");
    const [a, b] = ["a".repeat(32), "b".repeat(32)];
    list.innerHTML = [a, b].map((id) => `<li><a href="/${id}">채널</a></li>`).join("");
    const key = "betterChzzkLiveWatchHistory";
    const marker = (updatedAt) => ({ database: "cheese-spanner:watch-history:v1", updatedAt });
    const { local, send } = installSortHarness(dom, { "cheese-spanner:following-sort": "watched", [key]: marker(10) });
    const requests = [];
    chrome.runtime.sendMessage = (message, respond) => {
        if (message.type !== "cheese-spanner:watch-history-read") return send(message, respond);
        requests.push({ message, respond });
    };
    const rank = (i) => list.children[i].style.getPropertyValue("--bcsf-sort-rank");
    const answer = (updatedAt, seconds) => requests.shift().respond({ ok: true, history: { updatedAt, seconds } });
    const notify = (updatedAt) => new Promise((resolve) => local.set({ [key]: marker(updatedAt) }, resolve));
    const show = (visible) => {
        Object.defineProperty(document, "hidden", { configurable: true, value: !visible });
        document.dispatchEvent(new dom.window.Event("visibilitychange"));
    };
    await waitForCondition(() => requests.length === 1);
    assert.equal(requests[0].message.view, "ranking");
    answer(10, [
        [a, 60],
        [b, 120],
    ]);
    await waitForCondition(() => rank(1) === "0");
    await notify(11);
    assert.equal(requests[0].message.since, 10);
    show(false);
    await notify(12);
    assert.equal(requests.length, 1);
    show(true);
    await waitForCondition(() => requests.length === 2);
    const late = requests.shift();
    assert.equal(requests[0].message.view, "ranking");
    answer(12, [[a, 120]]);
    await waitForCondition(() => rank(0) === "0");
    late.respond({ ok: true, history: { updatedAt: 11, seconds: [[b, 800]] } });
    await new Promise((resolve) => dom.window.requestAnimationFrame(() => dom.window.requestAnimationFrame(resolve)));
    assert.equal(rank(0), "0");
});

test("restoring most watched ignores an older history read that completes after a newer record change", async (t) => {
    const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
    t.after(() => dom.window.close());
    const ids = ["a", "b", "c"].map((c) => c.repeat(32));
    const list = dom.window.document.getElementById("followingList");
    list.innerHTML = ids.map((id) => `<li><a href="/${id}">채널</a></li>`).join("");
    const key = "betterChzzkLiveWatchHistory";
    const { local } = installSortHarness(dom, { "cheese-spanner:following-sort": "watched" });
    let finishOldRead;
    const get = local.get.bind(local);
    local.get = (keys, callback) => {
        if ([keys].flat().includes(key))
            finishOldRead = () =>
                callback({ [key]: { entries: [{ id: "live:old", channelId: ids[1], watchedSeconds: 1000 }] } });
        else get(keys, callback);
    };
    const rank = (i) => list.children[i].style.getPropertyValue("--bcsf-sort-rank");
    await waitForCondition(() => finishOldRead);
    await new Promise((resolve) =>
        local.set({ [key]: { entries: [{ id: "live:new", channelId: ids[2], watchedSeconds: 90 }] } }, resolve)
    );
    await waitForCondition(() => rank(2) === "0");
    finishOldRead();
    await waitForSync();
    assert.equal(rank(2), "0");
    assert.equal(rank(1), "2");
});

test("sidebar title selects recent ends on demand and restores the native order with pins disabled", async (t) => {
    const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    const ids = ["a", "b", "c", "d"].map((c) => c.repeat(32));
    list.innerHTML = ids
        .map((id, i) => `<li><a href="/${i === 0 ? "live/" : ""}${id}"><span class="name_text">${i}</span></a></li>`)
        .join("");
    const requested = [];
    dom.window.fetch = async (url, init) => {
        const id = new URL(url).pathname.split("/")[4];
        requested.push(id);
        assert.equal(init.credentials, "omit");
        return {
            ok: true,
            json: async () => ({
                code: 200,
                content: {
                    channel: { channelId: id },
                    status: "CLOSE",
                    closeDate: id === ids[3] ? null : `2026-01-0${ids.indexOf(id) + 1} 12:00:00`,
                },
            }),
        };
    };
    const { local } = installSortHarness(dom);
    const title = document.querySelector("#followingSection strong");
    const menu = () => document.getElementById("cheese-spanner-following-sort-menu");
    await waitForCondition(() => title.getAttribute("role") === "button");
    assert.equal(title.tabIndex, 0);
    dispatchClick(dom, title);
    assert.equal(menu().querySelector('[aria-checked="true"]').textContent, "치지직 기본순");
    untrustedClick(dom, sortChoice(document, "최근 방송 종료순"));
    assert.deepEqual(requested, []);
    assert.equal(local.data["cheese-spanner:following-sort"], undefined);
    local.state.failNextSet = true;
    dispatchClick(dom, sortChoice(document, "최근 방송 종료순"));
    await waitForCondition(() => menu()?.querySelector('[role="status"]'));
    assert.deepEqual(requested, []);
    assert.equal(local.data["cheese-spanner:following-sort"], undefined);
    dispatchClick(dom, sortChoice(document, "최근 방송 종료순"));
    await waitForCondition(() => Number(list.children[2].style.getPropertyValue("--bcsf-sort-rank")) === 1);
    assert.deepEqual(requested.sort(), ids.slice(1));
    assert.equal(list.children[3].style.getPropertyValue("--bcsf-sort-rank"), "3");
    assert.equal(list.children[0].style.getPropertyValue("--bcsf-sort-rank"), "0");
    assert.deepEqual(
        Array.from(list.children, (r) => r.querySelector("a").getAttribute("href")),
        ids.map((id, i) => "/" + (i === 0 ? "live/" : "") + id)
    );
    dispatchClick(dom, title);
    dispatchClick(dom, menu().querySelector("button"));
    await waitForCondition(() => !list.hasAttribute("data-bcsf-sort") && !list.querySelector("[data-bcsf-row]"));
    assert.equal(requested.length, 3);
    dispatchTrusted(title, new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(document.activeElement.textContent, "치지직 기본순");
    document.activeElement.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(menu(), null);
    assert.equal(document.activeElement, title);
});

test("closed-date cache coalesces tabs, revalidates live transitions and session gaps, and rejects unrelated responses", async (t) => {
    const dom = createSidebarDom(createFakeChrome());
    t.after(() => dom.window.close());
    const a = "a".repeat(32),
        b = "b".repeat(32);
    const { local, session, send } = installSortHarness(dom);
    const { TYPE, MODE_KEY, CACHE_KEY } = dom.window.CheeseSpannerFollowingSort;
    const at = Date.now() - 600_000;
    const req = (sampledAt, live = false, id = a) => ({ type: TYPE, channels: [{ id, live }], sampledAt });
    const reads = [];
    dom.window.fetch = async (url) => {
        reads.push(url);
        return {
            ok: true,
            json: async () => ({
                code: 200,
                content: { channel: { channelId: a }, status: "CLOSE", closeDate: "2026-01-05 12:00:00" },
            }),
        };
    };
    await send(req(at));
    assert.equal(reads.length, 0);
    await new Promise((resolve) => local.set({ [MODE_KEY]: "recent" }, resolve));
    await Promise.all([send(req(at)), send(req(at + 1))]);
    assert.equal(reads.length, 1);
    assert.equal(local.data[CACHE_KEY][a], Date.parse("2026-01-05T12:00:00+09:00"));
    await send(req(at + 2, true));
    await send(req(at + 3));
    assert.equal(reads.length, 2);
    await send(req(at + 4, false, b));
    assert.equal(local.data[CACHE_KEY][b], undefined);
    await send(req(at + 240_000));
    assert.equal(reads.length, 4);
    for (const key of Object.keys(session.data)) delete session.data[key];
    await send(req(at + 240_001));
    assert.equal(reads.length, 5);
    assert.equal(
        (await send(req(at + 240_002), { id: "other", frameId: 0, tab: { id: 1 }, url: "https://chzzk.naver.com/" }))
            .ok,
        false
    );
    assert.equal(reads.length, 5);
});

for (const mode of ["native", "recent"]) {
    test(`disconnected sidebar stops supplemental requests and sorting in ${mode} mode`, async (t) => {
        const chrome = createFakeChrome({ [STORAGE_KEY]: mode === "native" ? ["f".repeat(32)] : [] });
        const dom = createSidebarDom(chrome);
        t.after(() => dom.window.close());
        const { document } = dom.window;
        const list = document.getElementById("followingList");
        list.innerHTML = ["a", "b", "c", "d", "e", "1"]
            .map((id) => `<li><a href="/live/${id.repeat(32)}">${id}</a></li>`)
            .join("");
        let calls = 0;
        dom.window.fetch = async () => {
            calls++;
            return { ok: true, json: async () => ({ code: 200, content: { followingList: [] } }) };
        };
        installSortHarness(dom, { "cheese-spanner:following-sort": mode });
        const sortTitle = () => document.querySelector("[data-bcsf-sort-title]");
        await waitForCondition(() => sortTitle() && (mode === "native" || list.dataset.bcsfSort === mode));
        assert.equal(calls, 0);
        delete chrome.runtime.id;
        list.lastElementChild.remove();
        list.insertAdjacentHTML("afterend", '<button aria-label="더보기">더보기</button>');
        await new Promise((resolve) =>
            dom.window.requestAnimationFrame(() => dom.window.requestAnimationFrame(resolve))
        );
        assert.equal(calls, 0);
        assert.equal(sortTitle(), null);
        assert.equal(document.querySelector("[data-bcsf-channel-id]"), null);
        assert.equal(list.children.length, 5);
    });
}

test("disconnected sidebar aborts all outstanding supplemental requests when a result arrives late", async (t) => {
    const chrome = createFakeChrome({ [STORAGE_KEY]: ["f".repeat(32)] });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.innerHTML = ["a", "b", "c", "d", "e"].map((id) => `<li><a href="/${id.repeat(32)}">${id}</a></li>`).join("");
    const pending = [];
    dom.window.fetch = (_, { signal }) => new Promise((resolve) => pending.push({ resolve, signal }));
    installSortHarness(dom);
    await waitForCondition(() => pending.length === 3);
    delete chrome.runtime.id;
    list.firstElementChild.textContent = "교체";
    await Promise.resolve();
    const aborted = pending.map(({ signal }) => signal.aborted);
    for (const { resolve } of pending) resolve({ ok: true, json: async () => ({ content: { followingList: [] } }) });
    await new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
    assert.deepEqual(aborted, [true, true, true]);
    assert.equal(list.children.length, 5);
    assert.equal(pending.length, 3);
});

test("recent and most-watched sorting fill the native five from the whole membership and respect pinned offline priority", async (t) => {
    const ids = "abcdef12".split("").map((c) => c.repeat(32));
    const dom = createSidebarDom(createFakeChrome({ [STORAGE_KEY]: [ids[3]] }));
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.replaceChildren(
        ...ids.slice(0, 5).map((id, i) => {
            const row = createNativePartyRow(document, id);
            if (i > 0) row.querySelector("a").href = "/" + id;
            return row;
        })
    );
    list.insertAdjacentHTML("afterend", '<button aria-label="더보기">더보기</button>');
    const source = ids.map((id, i) => ({
        channelId: id,
        channel: { channelId: id, channelName: "채널 " + i },
        streamer: { openLive: i === 0 },
    }));
    const calls = [];
    dom.window.fetch = async (url) => {
        const p = new URL(url).pathname;
        let content;
        if (p.endsWith("/followings/live")) content = { followingList: [source[0]] };
        else if (p.endsWith("/followings")) content = { followingList: source, totalCount: source.length };
        else if (p.endsWith("/assets")) content = { data: [] };
        else {
            const id = p.split("/")[4];
            calls.push(id);
            content = {
                channel: { channelId: id },
                status: "CLOSE",
                closeDate: `2026-01-0${ids.indexOf(id) + 1} 00:00:00`,
            };
        }
        return { ok: true, json: async () => ({ code: 200, content }) };
    };
    installSortHarness(dom, {
        betterChzzkLiveWatchHistory: {
            entries: [1, 6, 4].map((i, rank) => ({
                id: `live:${i}`,
                channelId: ids[i],
                watchedSeconds: 300 - rank * 60,
            })),
        },
    });
    const title = document.querySelector("#followingSection strong");
    await waitForCondition(() => title.hasAttribute("data-bcsf-sort-title"));
    dispatchClick(dom, title);
    dispatchClick(dom, sortChoice(document, "최근 방송 종료순"));
    const shown = () =>
        Array.from(list.querySelectorAll("li:not([data-bcsf-source-hidden])"))
            .sort(
                (a, b) =>
                    Number(a.style.getPropertyValue("--bcsf-sort-rank")) -
                    Number(b.style.getPropertyValue("--bcsf-sort-rank"))
            )
            .map((r) => r.getAttribute("data-bcsf-channel-id"));
    await waitForCondition(() => shown().includes(ids[7]));
    assert.deepEqual(shown(), [ids[0], ids[3], ids[7], ids[6], ids[5]]);
    assert.deepEqual(calls.sort(), ids.slice(1).sort());
    dispatchClick(dom, title);
    dispatchClick(dom, sortChoice(document, "내가 많이 본 순"));
    await waitForCondition(() => shown().join() === [ids[0], ids[3], ids[1], ids[6], ids[4]].join());
    assert.deepEqual(calls.sort(), ids.slice(1).sort());
    dispatchClick(dom, title);
    dispatchClick(dom, document.querySelector("#cheese-spanner-following-sort-menu button"));
    await waitForCondition(() => !list.querySelector("[data-bcsf-source-row]"));
    assert.equal(list.querySelector("[data-bcsf-source-hidden]"), null);
    assert.equal(list.querySelectorAll("li").length, 5);
});

test("returning to native aborts outstanding end lookups and prevents queued or late cache writes", async (t) => {
    const dom = createSidebarDom(createFakeChrome());
    t.after(() => dom.window.close());
    const { local, send } = installSortHarness(dom);
    const { TYPE, MODE_KEY, CACHE_KEY } = dom.window.CheeseSpannerFollowingSort;
    await new Promise((resolve) => local.set({ [MODE_KEY]: "recent" }, resolve));
    const requests = [];
    dom.window.fetch = (url, { signal }) =>
        new Promise((resolve) => {
            const id = new URL(url).pathname.split("/")[4];
            requests.push({
                signal,
                finish: () =>
                    resolve({
                        ok: true,
                        json: async () => ({
                            code: 200,
                            content: { channel: { channelId: id }, status: "CLOSE", closeDate: "2026-01-01 00:00:00" },
                        }),
                    }),
            });
        });
    const snapshot = {
        type: TYPE,
        sampledAt: Date.now(),
        channels: "abcde".split("").map((c) => ({ id: c.repeat(32), live: false })),
    };
    const current = send(snapshot),
        queued = send(snapshot);
    await waitForCondition(() => requests.length === 3);
    await new Promise((resolve) => local.set({ [MODE_KEY]: "native" }, resolve));
    assert.ok(requests.every((r) => r.signal.aborted));
    requests.forEach((r) => r.finish());
    await Promise.all([current, queued]);
    assert.equal(requests.length, 3);
    assert.equal(local.data[CACHE_KEY], undefined);
});

test("following sort button overrides native flex-1 expansion and renders a compact 14px SVG icon", async (t) => {
    const dom = createSidebarDom(createFakeChrome());
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const header = document.querySelector("#followingSection header");
    const title = header.querySelector("strong");
    header.className = "native-header";
    title.className = "native-title";
    const nativeStyle = document.createElement("style");
    nativeStyle.textContent =
        ".native-header{display:flex;align-items:center}.native-header .native-title{display:flex;flex:1;align-items:center;gap:4px}";
    document.head.append(nativeStyle);

    installSortHarness(dom);
    await waitForCondition(() => title.hasAttribute("data-bcsf-sort-title"));

    const computed = dom.window.getComputedStyle(title);
    assert.equal(computed.display, "inline-flex");
    assert.equal(computed.alignItems, "center");
    assert.equal(computed.flexGrow, "0");
    assert.equal(computed.flexShrink, "1");
    assert.equal(computed.flexBasis, "auto");
    assert.equal(title.textContent.trim(), "팔로잉 채널");
    assert.equal(title.children.length, 0);
    assert.equal(title.getAttribute("data-bcsf-sort-title"), "1");
    assert.equal(title.matches("[data-bcsf-sort-title]:not(:last-child)"), true);

    const sortStyle = document.getElementById("cheese-spanner-following-sort-style")?.textContent || "";
    assert.match(sortStyle, /\[data-bcsf-sort-title\]:not\(:last-child\)\{margin-inline-end:auto\}/);
    assert.match(
        sortStyle,
        /\[data-bcsf-sort-title\]::after\{content:"";position:relative;flex:none;width:14px;height:14px;margin-inline:5px;background-color:var\(--bct-text-muted\);-webkit-mask:url\("data:image\/svg\+xml,/
    );
    assert.match(
        sortStyle,
        /\[data-bcsf-sort-title\]:hover::before\{content:"";position:absolute;inset-inline-end:0;top:50%;width:24px;height:24px;transform:translateY\(-50%\);border-radius:var\(--bct-radius-sm\);background-color:var\(--bct-overlay-hover\);pointer-events:none\}/
    );
    assert.doesNotMatch(sortStyle, /\[data-bcsf-sort-title\][^{]*\{[^}]*var\(--bct-brand-text\)/);
    assert.doesNotMatch(sortStyle, /\[data-bcsf-sort-title\][^{]*aria-expanded/);
    assert.doesNotMatch(sortStyle, /\[data-bcsf-sort-title\][^{]*\{color:/);
    assert.match(sortStyle, /#cheese-spanner-following-sort-menu\{position:fixed;z-index:var\(--bct-z-popover\);/);
    assert.match(
        document.getElementById("cheese-spanner-sidebar-customization-style")?.textContent || "",
        /#cheese-spanner-following-pin-mode:focus-visible\{\s*outline:2px solid var\(--bct-focus-ring\);\s*outline-offset:1px;\s*\}/
    );
    assert.match(
        sortStyle,
        /#cheese-spanner-following-sort-menu button\[aria-checked="true"\]::after\{content:"";flex:none;width:14px;height:14px;background-color:var\(--bct-brand-text\);-webkit-mask:url\("data:image\/svg\+xml,/
    );
    assert.equal(sortStyle.includes("✓"), false);
    assert.equal(sortStyle.includes("↑↓"), false);
    assert.equal(sortStyle.includes("margin-inline-start:3px"), false);

    dispatchClick(dom, title);
    dispatchClick(dom, sortChoice(document, "내가 많이 본 순"));
    await waitForCondition(() => title.getAttribute("aria-label") === "팔로잉 채널 정렬, 내가 많이 본 순");
    assert.equal(title.getAttribute("data-bcsf-sort-title"), "1");

    while (title.nextSibling) title.nextSibling.remove();
    assert.equal(title.matches("[data-bcsf-sort-title]:not(:last-child)"), false);
});

test("most watched optionally includes live channels via sort menu toggle, respects pin and offline hiding, and handles errors", async (t) => {
    const ids = "abcdef12".split("").map((c) => c.repeat(32));
    // ids[0..1]: pinned live, ids[2..4]: normal live, ids[5]: pinned offline, ids[6..7]: normal offline
    const chrome = createFakeChrome({ [STORAGE_KEY]: [ids[0], ids[1], ids[5]], liveWatchHistoryEnabled: false });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.innerHTML = ids
        .map((id, i) => `<li><a href="/${i < 5 ? "live/" : ""}${id}"><span class="name_text">채널 ${i}</span></a></li>`)
        .join("");
    const historyKey = "betterChzzkLiveWatchHistory";
    const liveKey = "cheese-spanner:following-sort-include-live";
    const history = {
        entries: [
            { id: "live:0", channelId: ids[0], watchedSeconds: 100 },
            { id: "live:1", channelId: ids[1], watchedSeconds: 600 },
            { id: "live:2", channelId: ids[2], watchedSeconds: 50 },
            { id: "live:3", channelId: ids[3], watchedSeconds: 400 },
            { id: "live:4", channelId: ids[4], watchedSeconds: 900 },
            { id: "live:6", channelId: ids[6], watchedSeconds: 200 },
            { id: "live:7", channelId: ids[7], watchedSeconds: 800 },
        ],
    };
    const requestedClose = [];
    dom.window.fetch = async (url) => {
        const id = new URL(url).pathname.split("/")[4];
        requestedClose.push(id);
        return {
            ok: true,
            json: async () => ({
                code: 200,
                content: {
                    channel: { channelId: id },
                    status: "CLOSE",
                    closeDate: `2026-01-0${ids.indexOf(id) + 1} 12:00:00`,
                },
            }),
        };
    };
    const { local } = installSortHarness(dom, { [historyKey]: history });
    const title = document.querySelector("#followingSection strong");
    const menu = () => document.getElementById("cheese-spanner-following-sort-menu");
    const ranks = () =>
        Array.from(list.children)
            .sort(
                (a, b) =>
                    Number(a.style.getPropertyValue("--bcsf-sort-rank")) -
                    Number(b.style.getPropertyValue("--bcsf-sort-rank"))
            )
            .map((row) => row.querySelector("a").getAttribute("href").split("/").at(-1));
    await waitForCondition(() => title.hasAttribute("data-bcsf-sort-title"));

    const sortStyle = document.getElementById("cheese-spanner-following-sort-style")?.textContent || "";
    assert.deepEqual(colorLiterals(sortStyle), [], "sort menu styles must use shared theme tokens only");

    dispatchClick(dom, title);
    const liveToggle = sortIncludeLiveToggle(document);
    assert.ok(liveToggle);
    assert.equal(liveToggle.getAttribute("aria-checked"), "false");
    untrustedClick(dom, liveToggle);
    assert.equal(local.data[liveKey], undefined);

    local.state.failNextSet = true;
    dispatchClick(dom, liveToggle);
    await waitForCondition(() => menu()?.querySelector('[role="status"]'));
    assert.equal(liveToggle.getAttribute("aria-checked"), "false");
    assert.equal(local.data[liveKey], undefined);

    // Toggle online inclusion ON (menu stays open so mode can be selected right after).
    dispatchClick(dom, liveToggle);
    await waitForCondition(() => liveToggle.getAttribute("aria-checked") === "true");
    assert.ok(menu(), "toggling online inclusion keeps the sort menu open");
    assert.equal(local.data[liveKey], true);
    assert.equal(menu().querySelector('[role="status"]'), null);

    dispatchClick(dom, sortChoice(document, "내가 많이 본 순"));
    await waitForCondition(() => ranks()[0] === ids[1] && ranks()[2] === ids[4]);
    assert.equal(title.getAttribute("aria-label"), "팔로잉 채널 정렬, 내가 많이 본 순, 온라인 포함");
    assert.deepEqual(ranks(), [ids[1], ids[0], ids[4], ids[3], ids[2], ids[5], ids[7], ids[6]]);

    // Even with offline channels hidden, online channels stay sorted by watch time.
    chrome.testState.emitSync({ followingOfflineHidden: { newValue: true } });
    await waitForCondition(() => list.children[5].getAttribute("data-bcsf-offline-hidden") === "1");
    assert.equal(list.getAttribute("data-bcsf-sort"), "watched");
    const liveRanks = () =>
        Array.from(list.children)
            .slice(0, 5)
            .sort(
                (a, b) =>
                    Number(a.style.getPropertyValue("--bcsf-sort-rank")) -
                    Number(b.style.getPropertyValue("--bcsf-sort-rank"))
            )
            .map((row) => row.querySelector("a").getAttribute("href").split("/").at(-1));
    assert.deepEqual(liveRanks(), [ids[1], ids[0], ids[4], ids[3], ids[2]]);

    // Turning online inclusion OFF while offline is hidden disables sorting cleanly.
    dispatchClick(dom, title);
    dispatchClick(dom, sortIncludeLiveToggle(document));
    await waitForCondition(() => !list.hasAttribute("data-bcsf-sort"));
    assert.equal(local.data[liveKey], false);
    assert.equal(title.getAttribute("aria-label"), "팔로잉 채널 정렬, 내가 많이 본 순");
    assert.ok(menu(), "menu remains open after toggling online inclusion off");
    dispatchKey(dom, document.activeElement, "Escape");
    assert.equal(menu(), null);
    assert.equal(document.activeElement, title);

    // Restoring offline visibility sorts offline channels only while live stays native.
    chrome.testState.emitSync({ followingOfflineHidden: { newValue: false } });
    await waitForCondition(() => list.getAttribute("data-bcsf-sort") === "watched" && ranks()[6] === ids[7]);
    assert.deepEqual(ranks(), [ids[0], ids[1], ids[2], ids[3], ids[4], ids[5], ids[7], ids[6]]);

    // Re-enabling online inclusion in recent mode does not sort or fetch live channels.
    await new Promise((resolve) => local.set({ [liveKey]: true }, resolve));
    await waitForCondition(() => ranks()[0] === ids[1]);
    dispatchClick(dom, title);
    dispatchClick(dom, sortChoice(document, "최근 방송 종료순"));
    await waitForCondition(
        () => list.getAttribute("data-bcsf-sort") === "recent" && requestedClose.length === 3 && ranks()[6] === ids[7]
    );
    assert.equal(title.getAttribute("aria-label"), "팔로잉 채널 정렬, 최근 방송 종료순");
    assert.deepEqual(requestedClose.sort(), ids.slice(5).sort());
    assert.deepEqual(ranks(), [ids[0], ids[1], ids[2], ids[3], ids[4], ids[5], ids[7], ids[6]]);
});

test("most watched with online inclusion fills collapsed list from live followings and preserves live info", async (t) => {
    const ids = "abcdef12".split("").map((c) => c.repeat(32));
    const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.replaceChildren(
        ...ids.slice(0, 5).map((id) => {
            const row = createNativePartyRow(document, id);
            row.querySelector("a").href = "/live/" + id;
            return row;
        })
    );
    list.insertAdjacentHTML("afterend", '<button aria-label="더보기">더보기</button>');
    // All 7 first channels are live; ids[7] is offline. /followings omits liveInfo, /followings/live provides it.
    let now = dom.window.Date.now();
    dom.window.Date.now = () => now;
    const calls = [];
    const followingRows = ids.map((id, i) => ({
        channelId: id,
        channel: { channelId: id, channelName: "채널 " + i },
        streamer: { openLive: i < 7 },
    }));
    const liveRows = ids.slice(0, 7).map((id, i) => ({
        channelId: id,
        channel: { channelId: id, channelName: "채널 " + i },
        liveInfo: {
            liveCategoryValue: `카테고리 ${i}`,
            concurrentUserCount: 1000 + i * 111,
            cvExposure: true,
        },
    }));
    dom.window.fetch = async (url) => {
        const p = new URL(url).pathname;
        let content;
        if (p.includes("/followings")) calls.push(p);
        if (p.endsWith("/followings/live")) content = { followingList: liveRows };
        else if (p.endsWith("/followings"))
            content = { followingList: followingRows, totalCount: followingRows.length };
        else content = { data: [] };
        return { ok: true, json: async () => ({ code: 200, content }) };
    };
    installSortHarness(dom, {
        "cheese-spanner:following-sort": "watched",
        "cheese-spanner:following-sort-include-live": true,
        betterChzzkLiveWatchHistory: {
            entries: [
                { id: "live:6", channelId: ids[6], watchedSeconds: 900 },
                { id: "live:5", channelId: ids[5], watchedSeconds: 600 },
                { id: "live:2", channelId: ids[2], watchedSeconds: 300 },
            ],
        },
    });
    const shown = () =>
        Array.from(list.querySelectorAll("li:not([data-bcsf-source-hidden])"))
            .sort(
                (a, b) =>
                    Number(a.style.getPropertyValue("--bcsf-sort-rank")) -
                    Number(b.style.getPropertyValue("--bcsf-sort-rank"))
            )
            .map((r) => r.getAttribute("data-bcsf-channel-id"));
    await waitForCondition(() => shown().includes(ids[6]) && shown().includes(ids[5]));
    assert.deepEqual(shown(), [ids[6], ids[5], ids[2], ids[0], ids[1]]);
    const supplemented = list.querySelector(`li[data-bcsf-source-row][data-bcsf-channel-id="${ids[6]}"]`);
    assert.ok(supplemented);
    assert.equal(supplemented.querySelector("[class*='description']").textContent, "카테고리 6");
    assert.equal(supplemented.querySelector("em").textContent, "1,666");

    const refresh = document.getElementById("followingRefresh");
    let nativeClicks = 0;
    refresh.addEventListener("click", () => nativeClicks++);
    const frame = () => new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
    assert.equal(calls.length, 2);
    dispatchClick(dom, refresh);
    refresh.click();
    await frame();
    await frame();
    assert.equal(nativeClicks, 2);
    assert.equal(calls.length, 2, "manual and automatic clicks reuse fresh supplemental data");
    assert.equal(supplemented.isConnected, true);
    const first = list.querySelector("li:not([data-bcsf-source-row]) a");
    dispatchClick(dom, refresh);
    await frame();
    followingRows[0].streamer.openLive = false;
    first.href = "/" + ids[0];
    await waitForCondition(() => calls.length === 4 && shown().includes(ids[6]) && !shown().includes(ids[0]));
    await frame();
    assert.equal(calls.length, 4, "reused native rows with a different live state trigger one new lookup");
    followingRows[0].streamer.openLive = true;
    first.href = "/live/" + ids[0];
    now += 60_001;
    dispatchClick(dom, refresh);
    await waitForCondition(() => calls.length === 6 && shown().includes(ids[0]) && shown().includes(ids[6]));
    assert.deepEqual(shown(), [ids[6], ids[5], ids[2], ids[0], ids[1]]);
    assert.equal(calls.length, 6, "manual refresh must not extend the cache lifetime");

    // Toggling online inclusion OFF restores the native 5 live rows and cleans supplemented rows.
    const title = document.querySelector("#followingSection strong");
    dispatchClick(dom, title);
    dispatchClick(dom, sortIncludeLiveToggle(document));
    await waitForCondition(() => !list.querySelector("[data-bcsf-source-row]"));
    assert.deepEqual(shown(), ids.slice(0, 5));
});

test("stable following metadata does not rewrite row or list attributes", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, [STORAGE_KEY]: [] });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    for (let index = 3; index < 100; index++) {
        const li = document.createElement("li");
        li.innerHTML = `<a href="/live/channel-${index}"><span class="name_text">채널 ${index}</span></a>`;
        list.append(li);
    }
    evalSidebarScripts(dom);
    await waitForCondition(() => list.querySelectorAll("[data-bcsf-row]").length === 100);
    await waitForSync();
    const records = [];
    const observer = new dom.window.MutationObserver((mutations) => records.push(...mutations));
    observer.observe(list, {
        subtree: true,
        attributes: true,
        attributeFilter: [
            "data-bcsf-row",
            "data-bcsf-channel-id",
            "data-bcsf-order-group",
            "data-bcsf-list",
            "data-bcsf-pinned",
            "data-bcsf-pin-mode",
        ],
    });
    t.after(() => observer.disconnect());
    let unrelatedHrefReads = 0;
    for (const link of list.querySelectorAll("a[href]")) {
        if (link.closest("#liveC")) continue;
        const getAttribute = link.getAttribute.bind(link);
        link.getAttribute = (name) => {
            if (name === "href") unrelatedHrefReads++;
            return getAttribute(name);
        };
    }
    document.getElementById("liveCViewer").textContent = "322명";
    await waitForSync();
    assert.equal(records.length, 0, "stable values must not wake other sidebar observers");
    assert.equal(unrelatedHrefReads, 0, "one expanded row change must not reread other channel links");
    assert.equal(list.querySelectorAll("[data-bcsf-row]").length, 100);
    document.querySelector("#liveC a").href = "/live/new-channel";
    await waitForCondition(
        () => document.getElementById("liveC").getAttribute("data-bcsf-channel-id") === "new-channel"
    );
    assert.ok(records.some((record) => record.attributeName === "data-bcsf-channel-id"));
    chrome.testState.emitSync({ followingPinEnabled: { newValue: false } });
    await waitForCondition(() => !list.hasAttribute("data-bcsf-list"));
    assert.equal(list.querySelectorAll("[data-bcsf-row]").length, 0);
});

function waitForSync(delayMs = 60) {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function waitForCondition(predicate, { timeoutMs = 2000, intervalMs = 20 } = {}) {
    return waitForSharedCondition(predicate, {
        timeoutMs,
        intervalMs,
        message: "Timed out waiting for sidebar customization state",
    });
}

// JSDOM marks dispatchEvent() and click() as untrusted; its internal dispatch keeps the flag like a real user event.
function dispatchTrusted(target, event) {
    const impl = Object.getOwnPropertySymbols(event).find((symbol) => symbol.description === "impl");
    event[impl].isTrusted = true;
    target[impl]._dispatch(event[impl]);
    return event;
}

// Models a real mouse click; untrustedClick() below is the page-script equivalent.
function dispatchClick(dom, element, init = {}) {
    return dispatchTrusted(
        element,
        new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init })
    );
}

function untrustedClick(dom, element, init = {}) {
    const event = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
    element.dispatchEvent(event);
    return event;
}

function dispatchKey(dom, element, key, { trusted = true } = {}) {
    const event = new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    if (trusted) return dispatchTrusted(element, event);
    element.dispatchEvent(event);
    return event;
}

function getVisualRowIds(dom, list) {
    return Array.from(list.children)
        .sort(
            (left, right) =>
                Number(dom.window.getComputedStyle(left).order) - Number(dom.window.getComputedStyle(right).order)
        )
        .map((row) => row.id);
}

test("pressing a chat message with no drag skips the document-wide drag marker search", async (t) => {
    const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
    t.after(() => dom.window.close());
    const d = dom.window.document;
    const chat = d.createElement("span");
    d.body.append(chat);
    evalSidebarScripts(dom);
    await waitForSync();
    const scan = t.mock.method(d, "querySelectorAll");
    chat.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    assert.equal(
        scan.mock.calls.some((call) => call.arguments[0].includes("data-bcsf-link-dragging")),
        false
    );
});

test("following links export native drag URLs with pinning off and restore their original attributes", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: false });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const d = dom.window.document,
        link = d.querySelector("#liveA a");
    // jsdom drops the nonstandard WebKit drag property; retain it on this fixture's style object.
    const style = link.style,
        vendor = new Map();
    const set = style.setProperty.bind(style),
        get = style.getPropertyValue.bind(style),
        priority = style.getPropertyPriority.bind(style),
        remove = style.removeProperty.bind(style);
    style.setProperty = (name, value, weight) =>
        name === "-webkit-user-drag" ? vendor.set(name, [value, weight || ""]) : set(name, value, weight);
    style.getPropertyValue = (name) => (name === "-webkit-user-drag" ? vendor.get(name)?.[0] || "" : get(name));
    style.getPropertyPriority = (name) => (name === "-webkit-user-drag" ? vendor.get(name)?.[1] || "" : priority(name));
    style.removeProperty = (name) => (name === "-webkit-user-drag" ? vendor.delete(name) : remove(name));
    link.draggable = false;
    link.style.setProperty("-webkit-user-drag", "none", "important");
    link.style.color = "red";
    link.insertAdjacentHTML("afterbegin", '<img alt="" draggable="false">');
    evalSidebarScripts(dom);
    await waitForSync();
    const pointer = (type, target = link) =>
        target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
    const data = new Map(),
        transfer = {
            setData(type, value) {
                data.set(type, value);
            },
            effectAllowed: "uninitialized",
        };
    const start = (target) => {
        const event = new dom.window.Event("dragstart", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: transfer });
        target.dispatchEvent(event);
        return event;
    };
    d.addEventListener("dragstart", (event) => event.stopPropagation(), true);
    pointer("pointerdown", link.querySelector("img"));
    assert.equal(link.draggable, true);
    assert.equal(link.style.getPropertyValue("-webkit-user-drag"), "element");
    assert.equal(start(link).defaultPrevented, false);
    assert.equal(data.get("text/uri-list"), "https://chzzk.naver.com/live/channel-a");
    assert.equal(data.get("text/plain"), data.get("text/uri-list"));
    assert.equal(transfer.effectAllowed, "copyLink");
    // The native row tooltip (broadcast title) stays open during a drag because no pointerleave arrives.
    const sidebar = d.getElementById("sidebar");
    assert.equal(sidebar.getAttribute("data-bcsf-link-dragging"), "1");
    assert.match(
        d.getElementById("cheese-spanner-sidebar-drag-style").textContent,
        /#sidebar\[data-bcsf-link-dragging\] \[class\*="_item_"\] \[class\^="_tooltip_"\]\{display:none!important\}/
    );
    pointer("pointercancel");
    assert.equal(link.draggable, true, "native drag pointercancel must not discard the active drag");
    link.dispatchEvent(new dom.window.Event("dragend", { bubbles: true }));
    assert.equal(sidebar.hasAttribute("data-bcsf-link-dragging"), false, "tooltips come back after the drag");
    assert.equal(link.draggable, false);
    assert.equal(link.style.getPropertyValue("-webkit-user-drag"), "none");
    assert.equal(link.style.getPropertyPriority("-webkit-user-drag"), "important");
    assert.equal(link.style.color, "red");
    pointer("pointerdown");
    pointer("pointerup");
    assert.equal(link.draggable, false, "ordinary clicks leave no drag override");
    const owned = d.querySelector("#offlineB").cloneNode(true);
    owned.setAttribute("data-bcsf-source-row", "1");
    owned.removeAttribute("id");
    const ownedLink = owned.querySelector("a");
    ownedLink.href = "/channel-owned";
    d.querySelector("#followingList").append(owned);
    pointer("pointerdown", ownedLink);
    start(ownedLink);
    assert.equal(data.get("text/uri-list"), "https://chzzk.naver.com/channel-owned");
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    assert.equal(ownedLink.hasAttribute("draggable"), false);
    const outside = d.querySelector("#mainLive a");
    outside.draggable = false;
    pointer("pointerdown", outside);
    data.clear();
    start(outside);
    assert.equal(outside.draggable, false);
    assert.equal(data.size, 0);
    assert.deepEqual(chrome.testState.sync, { followingPinEnabled: false });
});

test("following drag rejects a reused link and works again after sidebar replacement", async (t) => {
    const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
    t.after(() => dom.window.close());
    const d = dom.window.document;
    evalSidebarScripts(dom);
    await waitForSync();
    let link = d.querySelector("#liveA a");
    link.draggable = false;
    const prepare = () => link.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    const data = new Map();
    const start = () => {
        const event = new dom.window.Event("dragstart", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: { setData: (k, v) => data.set(k, v) } });
        link.dispatchEvent(event);
        return event;
    };
    prepare();
    link.href = "/live/channel-next";
    assert.equal(start().defaultPrevented, true);
    assert.equal(data.size, 0);
    assert.equal(link.draggable, false);
    d.querySelector("#sidebar").replaceWith(d.querySelector("#sidebar").cloneNode(true));
    link = d.querySelector("#liveA a");
    prepare();
    assert.equal(start().defaultPrevented, false);
    assert.equal(data.get("text/uri-list"), "https://chzzk.naver.com/live/channel-next");
    dom.window.history.pushState({}, "", "/video/123");
    await waitForCondition(() => !link.draggable);
    assert.equal(link.draggable, false);
});

test("following pins preserve native row DOM and never request a replacement list", async (t) => {
    const savedPins = ["channel-c", "not-rendered-yet"];
    const chrome = createFakeChrome({ [STORAGE_KEY]: savedPins });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    const nativeRows = Array.from(list.children);
    const nativeElements = Array.from(list.querySelectorAll("*"), (node) => ({
        node,
        parent: node.parentElement,
        className: node.className,
        style: node.getAttribute("style"),
    }));
    let sourceRequests = 0;
    let networkRequests = 0;
    document.addEventListener("cheese-spanner:following-source-request", () => sourceRequests++);
    dom.window.fetch = () => {
        networkRequests++;
        throw new Error("Pin sorting must not fetch a replacement list");
    };
    evalSidebarScripts(dom);
    await waitForCondition(() => document.getElementById("liveC").hasAttribute("data-bcsf-pinned"));
    assert.equal(document.getElementById("followingList"), list);
    assert.deepEqual(Array.from(list.children), nativeRows);
    for (const { node, parent, className, style } of nativeElements) {
        assert.equal(node.parentElement, parent);
        assert.equal(node.className, className);
        assert.equal(node.getAttribute("style"), style);
    }
    assert.equal(document.getElementById("liveCViewer").textContent, "321명");
    assert.deepEqual(getVisualRowIds(dom, list), ["liveC", "liveA", "offlineB"]);
    assert.equal(document.getElementById("cheese-spanner-following-list"), null);
    assert.equal(document.querySelector("[data-bcsf-native-hidden], [data-bcsf-source-state]"), null);
    assert.equal(sourceRequests, 0);
    assert.equal(networkRequests, 0);
    assert.deepEqual(chrome.testState.sync[STORAGE_KEY], savedPins);
    const manifest = JSON.parse(readRepoFile("manifest.json"));
    assert.ok(manifest.content_scripts.every((entry) => !entry.js.includes("features/followingSnapshotPage.js")));
});

test("collapsed offline pins cannot displace live rows while offline hiding is enabled", async (t) => {
    const chrome = createFakeChrome({
        [STORAGE_KEY]: ["channel-offline"],
        followingPinOfflineToTopEnabled: true,
    });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.innerHTML = ["a", "b", "c", "d", "e"]
        .map((id) => `<li><a href="/live/channel-${id}"><span class="name_text">${id}</span></a></li>`)
        .join("");
    const nativeRows = Array.from(list.children);
    dom.window.fetch = async (url) => ({
        ok: true,
        status: 200,
        async json() {
            return {
                content: {
                    followingList: (String(url).includes("/followings/live")
                        ? ["a", "b", "c", "d", "e"]
                        : ["offline"]
                    ).map((id) => ({ channel: { channelId: `channel-${id}`, channelName: id } })),
                },
            };
        },
    });
    evalSidebarScripts(dom);
    await waitForCondition(() => list.querySelector("[data-bcsf-source-row]"));
    chrome.testState.emitSync({ followingOfflineHidden: { newValue: true } });
    await waitForCondition(() => !list.querySelector("[data-bcsf-source-row]"));
    assert.equal(list.querySelector("[data-bcsf-source-hidden]"), null);
    assert.deepEqual(Array.from(list.children), nativeRows);
    for (const row of nativeRows) assert.notEqual(dom.window.getComputedStyle(row).display, "none");
    chrome.testState.emitSync({ followingOfflineHidden: { newValue: false } });
    await waitForCondition(() => list.querySelector("[data-bcsf-source-row]"));
    assert.equal(list.querySelector("[data-bcsf-source-row]").hasAttribute("data-bcsf-offline-hidden"), false);
});

test("collapsed pinned source rows format viewer counts without a name suffix", async (t) => {
    const pinnedChannelId = "channel-pinned";
    const chrome = createFakeChrome({ [STORAGE_KEY]: [pinnedChannelId] });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");

    document.querySelector("#offlineB a").href = "/live/channel-b";
    document.getElementById("liveA").insertAdjacentHTML("beforeend", '<span class="viewer_count">10</span>');
    for (const channelId of ["channel-d", "channel-e"]) {
        const row = document.createElement("li");
        row.innerHTML = `<a href="/live/${channelId}"><span class="name_text">${channelId}</span></a>`;
        list.appendChild(row);
    }

    const liveEntries = [pinnedChannelId, "channel-a", "channel-b", "channel-c", "channel-d", "channel-e"].map(
        (channelId, index) => ({
            channel: { channelId, channelName: channelId },
            liveInfo: {
                concurrentUserCount: channelId === pinnedChannelId ? 1234 : 100 - index,
                cvExposure: true,
                liveCategoryValue: "게임",
            },
        })
    );
    dom.window.fetch = async (url) => ({
        ok: true,
        status: 200,
        async json() {
            if (String(url).includes("/followings/live")) return { content: { followingList: liveEntries } };
            if (String(url).includes("/followings?")) return { content: { followingList: [] } };
            return { content: { data: [] } };
        },
    });

    evalSidebarScripts(dom);
    const sourceRowSelector = `[data-bcsf-source-row][data-bcsf-channel-id="${pinnedChannelId}"]`;
    await waitForCondition(() => document.querySelector(sourceRowSelector));

    const sourceViewer = document.querySelector(`${sourceRowSelector} .viewer_count`);
    assert.ok(sourceViewer);
    assert.equal(sourceViewer.textContent, "1,234");
    assert.equal(document.getElementById("liveCViewer").textContent, "321명");
});

function createNativePartyRow(document, channelId, channelName = channelId) {
    // 2026-09-30 public sidebar renderer: party participants are a separate
    // link in the name line, and the party icon belongs to the profile.
    const row = document.createElement("li");
    row.innerHTML = [
        '<div class="_item_partyFixture_1">',
        '<div class="_profile_partyFixture_70">',
        '<img src="https://nng-phinf.pstatic.net/native-profile.png" alt="" width="26" height="26">',
        '<span class="blind">LIVE</span></div>',
        '<div class="_information_partyFixture_207">',
        `<strong class="_name_partyFixture_102"><span>${channelName}</span>`,
        '<i class="_verified_partyFixture_1"></i><span class="_badge_partyFixture_1"></span></strong>',
        '<span class="_description_partyFixture_250">원본 카테고리</span></div>',
        '<em class="_count_partyFixture_1">987</em>',
        `<a class="_item_link_partyFixture_1" href="/live/${channelId}" draggable="false"></a>`,
        "</div>",
    ].join("");
    return row;
}

function addNativeParty(row, count = 3, partyNo = 41) {
    row.querySelector("strong").insertAdjacentHTML(
        "beforeend",
        `<a class="_participant_partyFixture_233" href="/party-lives/${partyNo}">` +
            `<span class="blind">파티 참여 인원</span>+${count}<span class="blind">파티 방송으로 이동</span></a>`
    );
    row.querySelector("[class*='profile']").insertAdjacentHTML(
        "beforeend",
        '<svg class="_icon_party_partyFixture_80" width="12" height="12" aria-hidden="true">' +
            '<path d="M1 1h10v10H1z"/></svg><span class="blind">파티 진행 중</span>'
    );
    return {
        link: row.querySelector("a[class*='participant']"),
        icon: row.querySelector("svg[class*='icon_party']"),
    };
}

async function createCollapsedPartyDom(t, pinnedIds = ["channel-pinned-a", "channel-pinned-b"]) {
    const chrome = createFakeChrome({ [STORAGE_KEY]: pinnedIds });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.replaceChildren(...["a", "b", "c", "d", "e"].map((id) => createNativePartyRow(document, `channel-${id}`)));
    const template = list.firstElementChild;
    const templateParty = addNativeParty(template);
    const pinnedNative = list.children[1];
    const pinnedNativeParty = addNativeParty(pinnedNative, 1, 42);
    const nativeRows = Array.from(list.children);
    const nativeChildren = nativeRows.map((row) => Array.from(row.querySelectorAll("*")));
    const entries = ["a", "b", "c", "d", "e", "pinned-a", "pinned-b"].map((id, index) => ({
        channel: {
            channelId: `channel-${id}`,
            channelName: id === "pinned-a" ? "고정 +3" : id === "pinned-b" ? "고정 +1" : id,
            channelImageUrl: `https://nng-phinf.pstatic.net/${id}.png`,
            verifiedMark: true,
            activatedChannelBadgeIds: ["party-test-badge"],
        },
        liveInfo: { concurrentUserCount: 1234 + index, cvExposure: true, liveCategoryValue: `게임 ${id}` },
    }));
    const requests = [];
    dom.window.fetch = async (url) => {
        requests.push(String(url));
        return {
            ok: true,
            status: 200,
            async json() {
                if (String(url).includes("/followings/live")) return { content: { followingList: entries } };
                if (String(url).includes("/followings?")) return { content: { followingList: [] } };
                return {
                    content: {
                        data: [
                            {
                                badgeId: "party-test-badge",
                                imageUrl: "https://nng-phinf.pstatic.net/achievement.png",
                                title: "채널 업적",
                            },
                        ],
                    },
                };
            },
        };
    };
    evalSidebarScripts(dom);
    await waitForCondition(() => list.querySelector("[data-bcsf-source-row]"));
    return {
        dom,
        chrome,
        list,
        template,
        templateParty,
        pinnedNative,
        pinnedNativeParty,
        nativeRows,
        nativeChildren,
        entries,
        requests,
    };
}

function assertSourcePartyIsolation(list, entries, expectedIds, pinnedIds = expectedIds) {
    const rows = Array.from(list.querySelectorAll("[data-bcsf-source-row]"));
    assert.deepEqual(
        rows.map((row) => row.getAttribute("data-bcsf-channel-id")),
        expectedIds
    );
    for (const row of rows) {
        const channelId = row.getAttribute("data-bcsf-channel-id");
        const entry = entries.find((candidate) => candidate.channel.channelId === channelId);
        assert.equal(
            row.querySelectorAll("a[class*='participant'], a[href*='/party-lives/']").length,
            0,
            "source rows cannot link to a template party"
        );
        assert.equal(
            row.querySelectorAll("svg[class*='icon_party']").length,
            0,
            "source profiles cannot inherit a party icon"
        );
        assert.equal(
            row.querySelector("strong").textContent,
            entry.channel.channelName,
            "+numbers in names stay intact"
        );
        assert.equal(row.querySelector("[class*='profile'] img").src, entry.channel.channelImageUrl);
        assert.equal(row.querySelector("[data-bcsf-channel-badge='verified']").getAttribute("aria-label"), "인증 마크");
        const achievement = row.querySelector("[data-bcsf-channel-badge='achievement']");
        assert.equal(achievement.getAttribute("aria-label"), "채널 업적");
        assert.equal(achievement.querySelector("img").src, "https://nng-phinf.pstatic.net/achievement.png");
        assert.equal(row.querySelectorAll("[data-bcsf-pin-indicator]").length, pinnedIds.includes(channelId) ? 1 : 0);
        assert.equal(row.querySelector("[class*='description']").textContent, entry.liveInfo.liveCategoryValue);
        assert.equal(row.querySelector("em").textContent, entry.liveInfo.concurrentUserCount.toLocaleString("ko-KR"));
        assert.equal(row.querySelector("a").getAttribute("href"), `/live/${channelId}`);
    }
}

function assertNativeParty(row, party, href, count) {
    assert.equal(row.querySelector("a[class*='participant']"), party.link);
    assert.equal(row.querySelector("svg[class*='icon_party']"), party.icon);
    assert.equal(party.link.getAttribute("href"), href);
    assert.ok(Array.from(party.link.childNodes).some((node) => node.textContent === `+${count}`));
}

test("one or several supplemental pins discard template parties while preserving native parties and channel details", async (t) => {
    for (const sourceIds of [["channel-pinned-a"], ["channel-pinned-a", "channel-pinned-b"]]) {
        await t.test(`${sourceIds.length} supplemental rows`, async (t) => {
            const {
                dom,
                list,
                template,
                templateParty,
                pinnedNative,
                pinnedNativeParty,
                nativeRows,
                nativeChildren,
                entries,
                requests,
            } = await createCollapsedPartyDom(t, [...sourceIds, "channel-b"]);

            assertSourcePartyIsolation(list, entries, sourceIds);
            assertNativeParty(template, templateParty, "/party-lives/41", 3);
            assertNativeParty(pinnedNative, pinnedNativeParty, "/party-lives/42", 1);
            assert.equal(pinnedNative.getAttribute("data-bcsf-pinned"), "1");
            assert.equal(template.hasAttribute("data-bcsf-pinned"), false);
            let partyClicks = 0;
            templateParty.link.addEventListener("click", (event) => {
                partyClicks += 1;
                assert.equal(event.defaultPrevented, false, "native party clicks keep their original path");
                event.preventDefault();
            });
            dispatchClick(dom, templateParty.link);
            assert.equal(partyClicks, 1);
            assert.deepEqual(
                Array.from(list.children).filter((row) => !row.hasAttribute("data-bcsf-source-row")),
                nativeRows
            );
            nativeRows.forEach((row, index) =>
                assert.deepEqual(
                    Array.from(row.querySelectorAll("*:not([data-bcsf-pin-indicator], [data-bcsf-pin-indicator] *)")),
                    nativeChildren[index]
                )
            );
            assert.equal(requests.length, 3, "supplemental rows share the existing three source requests");
        });
    }
});

test("template party additions, count changes and removals stay local through source regeneration", async (t) => {
    const { dom, chrome, list, template, templateParty, entries, requests } = await createCollapsedPartyDom(t);
    const sourceIds = ["channel-pinned-a", "channel-pinned-b"];
    assertSourcePartyIsolation(list, entries, sourceIds);
    const sourceRows = Array.from(list.querySelectorAll("[data-bcsf-source-row]"));
    const countNode = Array.from(templateParty.link.childNodes).find(
        (node) => node.nodeType === dom.window.Node.TEXT_NODE
    );
    countNode.textContent = "+1";
    templateParty.link.href = "/party-lives/43";
    // Let the mutation-driven sync settle before checking that existing sources stay unchanged.
    await new Promise((resolve) => dom.window.requestAnimationFrame(resolve));
    assertNativeParty(template, templateParty, "/party-lives/43", 1);
    assertSourcePartyIsolation(list, entries, sourceIds);
    assert.deepEqual(Array.from(list.querySelectorAll("[data-bcsf-source-row]")), sourceRows);

    templateParty.link.remove();
    templateParty.icon.remove();
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: [] } });
    await waitForCondition(() => !list.querySelector("[data-bcsf-source-row]"));
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: sourceIds } });
    await waitForCondition(() => list.querySelectorAll("[data-bcsf-source-row]").length === 2);
    assertSourcePartyIsolation(list, entries, sourceIds);
    const addedParty = addNativeParty(template, 7, 44);
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: [] } });
    await waitForCondition(() => !list.querySelector("[data-bcsf-source-row]"));
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: sourceIds } });
    await waitForCondition(() => list.querySelectorAll("[data-bcsf-source-row]").length === 2);
    assertSourcePartyIsolation(list, entries, sourceIds);
    assertNativeParty(template, addedParty, "/party-lives/44", 7);
    assert.equal(requests.length, 3, "party changes and pin edits do not add source requests");
});

test("party isolation survives href reuse, row and sidebar replacement, OFF/ON and expanded-list restoration", async (t) => {
    const { dom, chrome, template, templateParty, entries } = await createCollapsedPartyDom(t);
    const { document } = dom.window;
    const sourceIds = ["channel-pinned-a", "channel-pinned-b"];
    let list = document.getElementById("followingList");
    assertSourcePartyIsolation(list, entries, sourceIds);
    const channelLink = template.querySelector("a[class*='item_link']");
    channelLink.href = "/live/channel-reused";
    await waitForCondition(
        () =>
            template.getAttribute("data-bcsf-channel-id") === "channel-reused" &&
            list.querySelectorAll("[data-bcsf-source-row]").length === 3
    );
    assertNativeParty(template, templateParty, "/party-lives/41", 3);
    assertSourcePartyIsolation(list, entries, [...sourceIds, "channel-a"], sourceIds);
    channelLink.href = "/live/channel-a";
    await waitForCondition(
        () =>
            template.getAttribute("data-bcsf-channel-id") === "channel-a" &&
            list.querySelectorAll("[data-bcsf-source-row]").length === 2
    );

    const replacement = createNativePartyRow(document, "channel-a", "교체 +5");
    const replacementParty = addNativeParty(replacement, 5, 45);
    template.replaceWith(replacement);
    await waitForCondition(() => replacement.getAttribute("data-bcsf-channel-id") === "channel-a");
    assertNativeParty(replacement, replacementParty, "/party-lives/45", 5);
    assertSourcePartyIsolation(list, entries, sourceIds);

    const sidebar = document.getElementById("sidebar");
    const remountedSidebar = sidebar.cloneNode(true);
    remountedSidebar.querySelectorAll("[data-bcsf-source-row]").forEach((row) => row.remove());
    sidebar.replaceWith(remountedSidebar);
    list = remountedSidebar.querySelector("#followingList");
    const remountedTemplate = list.firstElementChild;
    const remountedParty = {
        link: remountedTemplate.querySelector("a[class*='participant']"),
        icon: remountedTemplate.querySelector("svg[class*='icon_party']"),
    };
    await waitForCondition(() => list.querySelectorAll("[data-bcsf-source-row]").length === 2);
    assertSourcePartyIsolation(list, entries, sourceIds);
    assertNativeParty(remountedTemplate, remountedParty, "/party-lives/45", 5);

    chrome.testState.emitSync({ followingPinEnabled: { newValue: false } });
    await waitForCondition(() => !list.querySelector("[data-bcsf-source-row]"));
    assert.equal(list.querySelector("[data-bcsf-source-hidden], [data-bcsf-pin-indicator]"), null);
    assertNativeParty(remountedTemplate, remountedParty, "/party-lives/45", 5);
    chrome.testState.emitSync({ followingPinEnabled: { newValue: true } });
    await waitForCondition(() => list.querySelectorAll("[data-bcsf-source-row]").length === 2);
    assertSourcePartyIsolation(list, entries, sourceIds);

    const expandedRows = sourceIds.map((channelId) => {
        const row = createNativePartyRow(
            document,
            channelId,
            entries.find((entry) => entry.channel.channelId === channelId).channel.channelName
        );
        const party = addNativeParty(row, 2, channelId === sourceIds[0] ? 46 : 47);
        return { row, party };
    });
    list.append(...expandedRows.map(({ row }) => row));
    await waitForCondition(() => !list.querySelector("[data-bcsf-source-row]"));
    assert.equal(list.querySelector("[data-bcsf-source-hidden]"), null);
    assertNativeParty(remountedTemplate, remountedParty, "/party-lives/45", 5);
    expandedRows.forEach(({ row, party }, index) => {
        assertNativeParty(row, party, `/party-lives/${46 + index}`, 2);
        assert.equal(row.getAttribute("data-bcsf-pinned"), "1");
    });
    expandedRows.forEach(({ row }) => row.remove());
    await waitForCondition(() => list.querySelectorAll("[data-bcsf-source-row]").length === 2);
    assertSourcePartyIsolation(list, entries, sourceIds);
    assertNativeParty(remountedTemplate, remountedParty, "/party-lives/45", 5);
});

async function createCollapsedNavigationDom(t) {
    const chrome = createFakeChrome({ [STORAGE_KEY]: ["channel-pinned"] });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    for (const id of ["channel-d", "channel-e"]) {
        list.insertAdjacentHTML("beforeend", `<li><a href="/live/${id}"><span class="name_text">${id}</span></a></li>`);
    }
    dom.window.fetch = async (url) => ({
        ok: true,
        status: 200,
        async json() {
            return {
                content: {
                    followingList: String(url).includes("/followings/live")
                        ? ["channel-pinned", "channel-a", "channel-c", "channel-d", "channel-e"].map((channelId) => ({
                              channel: { channelId, channelName: channelId },
                              liveInfo: { concurrentUserCount: 10 },
                          }))
                        : [],
                },
            };
        },
    });
    const navigations = [];
    // 2026-09-05 chzzk.naver.com common-vendor-C8-rxCMl.js:
    // BrowserRouter exposes { basename, navigator } on its NavigationContext provider.
    // Its navigator.push/replace notifies the router as well as updating browser history.
    const navigator = {
        createHref: ({ pathname, search = "", hash = "" }) => pathname + search + hash,
        go: (delta) => dom.window.history.go(delta),
        push(to) {
            navigations.push({ method: "push", to });
            dom.window.history.pushState({ idx: navigations.length }, "", this.createHref(to));
            document.querySelector("main").textContent = to.pathname;
        },
        replace(to) {
            navigations.push({ method: "replace", to });
            dom.window.history.replaceState(dom.window.history.state, "", this.createHref(to));
            document.querySelector("main").textContent = to.pathname;
        },
    };
    document.getElementById("sidebar").__reactFiber$navigationTest = {
        return: { memoizedProps: { value: { basename: "/", navigator } } },
    };
    evalSidebarScripts(dom);
    await waitForCondition(() => document.querySelector("[data-bcsf-source-row] a"));
    return { dom, chrome, navigations, navigator };
}

test("collapsed source channel clicks use the native router without replacing the document", async (t) => {
    const { dom, navigations } = await createCollapsedNavigationDom(t);
    const { document } = dom.window;
    const sidebar = document.getElementById("sidebar");
    const link = document.querySelector("[data-bcsf-source-row] a");
    const routeChanges = [];
    dom.window.addEventListener("cheese-spanner:routechange", (event) => routeChanges.push(event.detail.href));
    const length = dom.window.history.length;

    assert.equal(dispatchClick(dom, link.querySelector("span")).defaultPrevented, true);
    await waitForCondition(() => routeChanges.length === 1);
    assert.equal(navigations.length, 1);
    assert.equal(navigations[0].method, "push");
    assert.equal(dom.window.location.pathname, "/live/channel-pinned");
    assert.equal(document.querySelector("main").textContent, "/live/channel-pinned");
    assert.equal(document.getElementById("sidebar"), sidebar);
    assert.equal(dom.window.history.length, length + 1);

    // Enter on an anchor generates a click with detail 0, just like this event.
    assert.equal(dispatchClick(dom, link, { detail: 0 }).defaultPrevented, true);
    assert.equal(navigations[1].method, "replace");
    assert.equal(dom.window.history.length, length + 1);

    dom.window.history.back();
    await waitForCondition(() => dom.window.location.pathname === "/lives");
    dom.window.history.forward();
    await waitForCondition(() => dom.window.location.pathname === "/live/channel-pinned");

    link.href = "/channel-pinned";
    assert.equal(dispatchClick(dom, link).defaultPrevented, true);
    assert.equal(dom.window.location.pathname, "/channel-pinned");
});

test("source navigation preserves native links, modifiers and pin editing, and cleans up on disable", async (t) => {
    const { dom, chrome, navigations } = await createCollapsedNavigationDom(t);
    const { document } = dom.window;
    let link = document.querySelector("[data-bcsf-source-row] a");
    // Prevent jsdom's unimplemented document navigation only after observing feature cancellation.
    document.addEventListener("click", (event) => event.preventDefault());
    function wasIntercepted(element, init = {}) {
        let intercepted = null;
        element.addEventListener("click", (event) => (intercepted = event.defaultPrevented), { once: true });
        dispatchClick(dom, element, init);
        return intercepted === null;
    }
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
        assert.equal(wasIntercepted(link, init), false);
    }
    assert.equal(wasIntercepted(document.querySelector("#liveA a")), false);
    link.target = "_blank";
    assert.equal(wasIntercepted(link), false);
    link.removeAttribute("target");
    link.setAttribute("download", "");
    assert.equal(wasIntercepted(link), false);
    link.removeAttribute("download");
    link.href = "/live/another-channel";
    assert.equal(wasIntercepted(link), false, "a reused row cannot navigate using its previous channel marker");
    link.href = "/live/channel-pinned";
    assert.equal(navigations.length, 0);

    dispatchClick(dom, document.getElementById("cheese-spanner-following-pin-mode"));
    assert.equal(wasIntercepted(link), true);
    await waitForCondition(() => chrome.testState.sync[STORAGE_KEY].length === 0);
    assert.equal(navigations.length, 0, "pin mode toggles the pin without navigating");
    dispatchClick(dom, document.getElementById("cheese-spanner-following-pin-mode"));
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: ["channel-pinned"] } });
    await waitForCondition(() => document.querySelector("[data-bcsf-source-row] a"));
    link = document.querySelector("[data-bcsf-source-row] a");

    chrome.testState.emitSync({ followingPinEnabled: { newValue: false } });
    await waitForCondition(() => !document.querySelector("[data-bcsf-source-row]"));
    assert.equal(link.isConnected, false);
    chrome.testState.emitSync({ followingPinEnabled: { newValue: true } });
    await waitForCondition(() => document.querySelector("[data-bcsf-source-row] a"));
    assert.equal(wasIntercepted(document.querySelector("[data-bcsf-source-row] a")), true);
    assert.equal(navigations.length, 1, "reenabling must not duplicate navigation listeners");
});

test("source navigation resolves the current sidebar router after remount and rejects invalid requests", async (t) => {
    const { dom, navigations, navigator } = await createCollapsedNavigationDom(t);
    const { document } = dom.window;
    const sidebar = document.getElementById("sidebar");
    const replacement = sidebar.cloneNode(true);
    sidebar.replaceWith(replacement);
    const link = replacement.querySelector("[data-bcsf-source-row] a");
    const request = () =>
        link.dispatchEvent(
            new dom.window.CustomEvent("cheese-spanner:following-navigate", {
                bubbles: true,
                cancelable: true,
            })
        );
    assert.equal(request(), true, "missing router leaves native link behavior available");
    replacement.__reactFiber$navigationTest = {
        return: { memoizedProps: { value: { basename: "/", navigator } } },
    };
    for (const href of ["https://example.com/live/channel-pinned", "/live/wrong-channel", "/video/123"]) {
        link.href = href;
        assert.equal(request(), true);
    }
    link.href = "/live/channel-pinned";
    assert.equal(request(), false);
    assert.equal(navigations.length, 1);
    assert.equal(document.getElementById("sidebar"), replacement);
});

test("offline pins lead their offline group by default and optionally join all pins at the top", async (t) => {
    const pinnedIds = ["channel-h", "channel-d", "channel-b", "channel-a"];
    const chrome = createFakeChrome({ [STORAGE_KEY]: pinnedIds });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    let list = document.getElementById("followingList");
    const nativeIds = ["liveC", "liveA", "liveD", "liveE", "offlineF", "offlineB", "offlineG", "offlineH"];
    list.innerHTML = nativeIds
        .map((id) => {
            const channelId = `channel-${id.slice(-1).toLowerCase()}`;
            const href = `${id.startsWith("live") ? "/live/" : "/"}${channelId}`;
            return `<li id="${id}"><a href="${href}"><span class="name_text">${id}</span></a></li>`;
        })
        .join("");
    const nativeNodes = Array.from(list.children);
    const defaultOrder = ["liveA", "liveD", "liveC", "liveE", "offlineB", "offlineH", "offlineF", "offlineG"];
    const allPinsOrder = ["liveA", "liveD", "offlineB", "offlineH", "liveC", "liveE", "offlineF", "offlineG"];

    evalSidebarScripts(dom);
    await waitForCondition(() => document.getElementById("liveA").hasAttribute("data-bcsf-pinned"));
    assert.deepEqual(getVisualRowIds(dom, list), defaultOrder);
    assert.deepEqual(Array.from(list.children), nativeNodes, "sorting must not move React-owned nodes");
    assert.equal(document.getElementById("cheese-spanner-following-pin-mode").getAttribute("aria-pressed"), "false");

    chrome.testState.emitSync({ followingPinOfflineToTopEnabled: { newValue: true } });
    await waitForCondition(() => getVisualRowIds(dom, list).join() === allPinsOrder.join());
    assert.deepEqual(getVisualRowIds(dom, list), allPinsOrder, "pins retain native relative order, not storage order");
    assert.deepEqual(Array.from(list.children), nativeNodes);
    assert.deepEqual(chrome.testState.sync[STORAGE_KEY], pinnedIds, "the option must not rewrite saved pins");

    chrome.testState.emitSync({ followingPinOfflineToTopEnabled: { newValue: false } });
    await waitForCondition(() => getVisualRowIds(dom, list).join() === defaultOrder.join());
    document.querySelector("#liveA a").href = "/channel-a";
    const endedOrder = ["liveD", "liveC", "liveE", "liveA", "offlineB", "offlineH", "offlineF", "offlineG"];
    await waitForCondition(() => getVisualRowIds(dom, list).join() === endedOrder.join());
    document.querySelector("#offlineH a").href = "/live/channel-h";
    const startedOrder = ["liveD", "offlineH", "liveC", "liveE", "liveA", "offlineB", "offlineF", "offlineG"];
    await waitForCondition(() => getVisualRowIds(dom, list).join() === startedOrder.join());

    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: ["channel-a", "channel-d", "channel-h"] } });
    const unpinnedOrder = ["liveD", "offlineH", "liveC", "liveE", "liveA", "offlineF", "offlineB", "offlineG"];
    await waitForCondition(() => getVisualRowIds(dom, list).join() === unpinnedOrder.join());
    document.querySelector("#liveA a").href = "/channel-z";
    const reusedOrder = ["liveD", "offlineH", "liveC", "liveE", "liveA", "offlineF", "offlineB", "offlineG"];
    await waitForCondition(() => !document.getElementById("liveA").hasAttribute("data-bcsf-pinned"));
    assert.deepEqual(getVisualRowIds(dom, list), reusedOrder);

    const remountedList = list.cloneNode(true);
    list.replaceWith(remountedList);
    list = remountedList;
    dom.window.history.pushState({}, "", "/following");
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: ["channel-z", "channel-b"] } });
    const remountedOrder = ["liveC", "liveD", "liveE", "offlineH", "liveA", "offlineB", "offlineF", "offlineG"];
    await waitForCondition(() => getVisualRowIds(dom, list).join() === remountedOrder.join());
    chrome.testState.emitSync({ followingPinEnabled: { newValue: false } });
    await waitForCondition(() => !list.hasAttribute("data-bcsf-list"));
    assert.deepEqual(getVisualRowIds(dom, list), nativeIds, "disabling restores the native order");
    assert.equal(document.querySelector("[data-bcsf-order-group]"), null);

    chrome.testState.emitSync({
        followingPinEnabled: { newValue: true },
        followingPinOfflineToTopEnabled: { newValue: true },
    });
    const restoredOrder = ["liveA", "offlineB", "liveC", "liveD", "liveE", "offlineH", "offlineF", "offlineG"];
    await waitForCondition(() => getVisualRowIds(dom, list).join() === restoredOrder.join());
    assert.deepEqual(
        Array.from(list.children, (row) => row.id),
        nativeIds
    );
});

test("offline pin ordering also handles offline-only lists and a persisted top option", async (t) => {
    for (const offlineToTop of [false, true]) {
        await t.test(`stored top option: ${offlineToTop}`, async (t) => {
            const chrome = createFakeChrome({
                followingPinOfflineToTopEnabled: offlineToTop,
                [STORAGE_KEY]: ["channel-b", "channel-c"],
            });
            const dom = createSidebarDom(chrome);
            t.after(() => dom.window.close());
            const { document } = dom.window;
            const list = document.getElementById("followingList");
            document.querySelector("#liveA a").href = "/channel-a";
            document.querySelector("#liveC a").href = "/channel-c";
            evalSidebarScripts(dom);
            await waitForCondition(() => document.getElementById("offlineB").hasAttribute("data-bcsf-pinned"));
            assert.deepEqual(getVisualRowIds(dom, list), ["offlineB", "liveC", "liveA"]);

            document.querySelector("#liveA a").href = "/live/channel-a";
            await waitForCondition(
                () => document.getElementById("liveA").getAttribute("data-bcsf-order-group") === "live"
            );
            assert.deepEqual(
                getVisualRowIds(dom, list),
                offlineToTop ? ["offlineB", "liveC", "liveA"] : ["liveA", "offlineB", "liveC"]
            );
            chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: [] } });
            await waitForCondition(() => !document.querySelector("[data-bcsf-pinned]"));
            assert.deepEqual(getVisualRowIds(dom, list), ["liveA", "offlineB", "liveC"]);
        });
    }
});

test("sidebar customization scopes banner hiding and exposes pin mode beside native refresh", async (t) => {
    const fillers = Array.from({ length: 62 }, (_, index) => `filler-${index}`);
    const chrome = createFakeChrome({
        sidebarCheeseFarmHidden: true,
        followingPinEnabled: true,
        [STORAGE_KEY]: ["channel-a", "channel-b", ...fillers, "channel-c", "channel-a", null],
    });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());

    const { document } = dom.window;
    const nconnectHref = "https://ncon.nexon.com?web_referer_service=chzzk&web_referer_session=side_bar";
    document.querySelector("#mainMenu ul").insertAdjacentHTML(
        "beforeend",
        `<li id="nconnectItem"><div><a href="${nconnectHref}">N-CONNECT</a></div></li>
        <li id="otherPromotion"><a href="https://ncon.nexon.com/event/season-quest/chzzk/1">시즌 퀘스트</a></li>`
    );
    document
        .querySelector("main")
        .insertAdjacentHTML("beforeend", `<a id="mainNconnect" href="${nconnectHref}">N커넥트</a>`);

    evalSidebarScripts(dom);
    await waitForCondition(() => dom.window.document.getElementById("followingList")?.hasAttribute("data-bcsf-list"));

    const style = document.getElementById("cheese-spanner-sidebar-customization-style");
    const display = (id) => dom.window.getComputedStyle(document.getElementById(id)).display;
    const list = document.getElementById("followingList");
    const liveA = document.getElementById("liveA");
    const offlineB = document.getElementById("offlineB");
    const liveC = document.getElementById("liveC");
    const refreshButton = document.getElementById("followingRefresh");
    const modeButton = document.getElementById("cheese-spanner-following-pin-mode");

    assert.equal(display("cheeseItem"), "none");
    assert.equal(display("nconnectItem"), "none");
    assert.notEqual(display("mainMenu"), "none");
    assert.notEqual(display("headerCheese"), "none");
    assert.notEqual(display("mainNconnect"), "none");
    assert.notEqual(display("otherPromotion"), "none");

    const nconnectIcon = document.createElement("li");
    nconnectIcon.id = "nconnectItem";
    nconnectIcon.innerHTML = `<a href="${nconnectHref}">N커넥트</a>`;
    document.getElementById("nconnectItem").replaceWith(nconnectIcon);
    assert.equal(display("nconnectItem"), "none", "the collapsed sidebar remount is hidden too");
    assert.equal(list.getAttribute("data-bcsf-list"), "1");
    assert.equal(document.querySelector("[data-bcsf-pin-button]"), null);
    assert.equal(modeButton.nextElementSibling, refreshButton);
    assert.equal(modeButton.className, refreshButton.className);
    assert.equal(modeButton.getAttribute("aria-pressed"), "false");
    assert.match(modeButton.getAttribute("aria-label"), /고정 모드 켜기/);
    assert.equal(liveA.getAttribute("data-bcsf-order-group"), "pinned");
    assert.equal(liveA.getAttribute("data-bcsf-pinned"), "1");
    assert.equal(offlineB.getAttribute("data-bcsf-order-group"), "offline-pinned");
    assert.equal(offlineB.getAttribute("data-bcsf-pinned"), "1");
    assert.equal(liveC.getAttribute("data-bcsf-order-group"), "live", "the normalized pin list is capped at 64");
    assert.deepEqual(
        Array.from(list.children, (row) => row.id),
        ["liveA", "offlineB", "liveC"],
        "React-owned rows must not be moved"
    );
    assert.deepEqual(getVisualRowIds(dom, list), ["liveA", "liveC", "offlineB"]);
    assert.match(style.textContent, /data-bcsf-pin-mode[^}]+data-bcsf-pinned/s);
    // Pin marks sit among native rows: brand colors come from the shared theme and the native font is kept.
    assertUsesSharedTheme(assert, dom.window, style, "sidebar pins");
    assert.deepEqual(colorLiterals(style.textContent), [], "no static theme colors remain in the feature");
    assert.doesNotMatch(style.textContent, /font-family|font:/);
    const pinIcon = liveA.querySelector("[data-bcsf-pin-indicator]");
    assert.equal(computedThemeValue(dom.window, pinIcon, "color"), "#00ffa3");

    liveA.querySelector("a").setAttribute("role", "link");
    dispatchClick(dom, modeButton);
    await waitForCondition(() => list.getAttribute("data-bcsf-pin-mode") === "1");
    assert.equal(modeButton.getAttribute("aria-pressed"), "true");
    const pinRing = "inset 0 0 0 1px color-mix(in srgb, #00ffa3 40%, transparent)";
    assert.equal(computedThemeValue(dom.window, modeButton, "color"), "#00ffa3");
    assert.equal(computedThemeValue(dom.window, modeButton, "box-shadow"), pinRing);
    assert.equal(computedThemeValue(dom.window, liveA, "box-shadow"), pinRing);
    assert.equal(computedThemeValue(dom.window, liveC, "box-shadow"), "", "only pinned rows are ringed");
    document.documentElement.className = "light";
    document.documentElement.setAttribute("data-theme", "light");
    assert.equal(computedThemeValue(dom.window, pinIcon, "color"), "#23815a");
    assert.equal(computedThemeValue(dom.window, modeButton, "color"), "#23815a");
    assert.equal(computedThemeValue(dom.window, liveA, "box-shadow"), pinRing.replace("#00ffa3", "#23815a"));
    document.documentElement.removeAttribute("class");
    document.documentElement.removeAttribute("data-theme");
    assert.match(modeButton.getAttribute("aria-label"), /고정 모드 끄기/);
    assert.equal(liveA.querySelector("a").getAttribute("role"), "button");
    assert.equal(liveA.querySelector("a").getAttribute("aria-pressed"), "true");
    assert.equal(liveC.querySelector("a").getAttribute("aria-pressed"), "false");

    dispatchClick(dom, modeButton);
    await waitForCondition(() => !list.hasAttribute("data-bcsf-pin-mode"));
    assert.equal(liveA.querySelector("a").getAttribute("role"), "link");
    assert.equal(liveA.querySelector("a").hasAttribute("aria-pressed"), false);

    refreshButton.remove();
    await waitForCondition(() => !document.getElementById("cheese-spanner-following-pin-mode"));
    assert.equal(
        document.querySelector("[data-bcsf-pin-mode-button]"),
        null,
        "no fallback mounts without native refresh"
    );

    chrome.testState.emitSync({ sidebarCheeseFarmHidden: { oldValue: true, newValue: false } });
    await waitForCondition(() => display("nconnectItem") !== "none");
    assert.notEqual(display("cheeseItem"), "none");
    assert.ok(document.getElementById("cheese-spanner-sidebar-customization-style"), "pin styles stay installed");
});

test("following pins persist, sync across tabs, survive remounts, and clean up when disabled", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, [STORAGE_KEY]: [] });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());

    evalSidebarScripts(dom);
    await waitForCondition(() => dom.window.document.getElementById("cheese-spanner-following-pin-mode"));

    const { document } = dom.window;
    const liveCLink = document.querySelector("#liveC a");
    const liveCViewer = document.getElementById("liveCViewer");
    const liveCNativeControl = document.getElementById("liveCNativeControl");
    let nativeClicks = 0;
    let rowClicks = 0;
    let lastNativeDefaultPrevented = null;
    liveCLink.addEventListener("click", (event) => {
        nativeClicks += 1;
        lastNativeDefaultPrevented = event.defaultPrevented;
        event.preventDefault();
    });
    document.getElementById("liveC").addEventListener("click", () => {
        rowClicks += 1;
    });

    dispatchClick(dom, liveCLink);
    assert.equal(nativeClicks, 1);
    assert.equal(rowClicks, 1);
    assert.equal(lastNativeDefaultPrevented, false, "pin mode off keeps native channel navigation");
    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), []);

    dispatchClick(dom, document.getElementById("cheese-spanner-following-pin-mode"));
    await waitForCondition(() => document.getElementById("followingList").hasAttribute("data-bcsf-pin-mode"));
    dispatchClick(dom, liveCViewer);
    await waitForCondition(() => chrome.testState.sync[STORAGE_KEY]?.includes("channel-c"));

    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), ["channel-c"]);
    assert.equal(nativeClicks, 1, "pin mode clicks must not reach the native following link");
    assert.equal(rowClicks, 1, "viewer-count clicks must be intercepted at the verified following row");
    assert.equal(document.getElementById("cheese-spanner-following-pin-mode").getAttribute("aria-pressed"), "true");
    assert.equal(document.getElementById("liveC").getAttribute("data-bcsf-order-group"), "pinned");

    dispatchClick(dom, liveCLink, { ctrlKey: true });
    dispatchClick(dom, liveCLink, { button: 1 });
    assert.equal(nativeClicks, 3, "modified and middle clicks keep native navigation");
    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), ["channel-c"]);

    dispatchClick(dom, liveCNativeControl);
    assert.equal(rowClicks, 4, "native row controls keep their own click path");
    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), ["channel-c"]);

    dispatchClick(dom, liveCLink, { detail: 0 });
    await waitForCondition(() => !chrome.testState.sync[STORAGE_KEY]?.includes("channel-c"));
    dispatchClick(dom, liveCLink, { detail: 0 });
    await waitForCondition(() => chrome.testState.sync[STORAGE_KEY]?.includes("channel-c"));
    assert.equal(document.getElementById("cheese-spanner-following-pin-mode").getAttribute("aria-pressed"), "true");

    const offlineLink = document.querySelector("#offlineB a");
    dispatchKey(dom, offlineLink, " ");
    await waitForCondition(() => chrome.testState.sync[STORAGE_KEY]?.includes("channel-b"));
    assert.equal(document.getElementById("offlineB").getAttribute("data-bcsf-order-group"), "offline-pinned");
    assert.equal(document.getElementById("offlineB").getAttribute("data-bcsf-pinned"), "1");

    chrome.testState.emitSync({
        [STORAGE_KEY]: { oldValue: ["channel-c", "channel-b"], newValue: ["channel-a", "channel-b"] },
    });
    await waitForCondition(() => document.getElementById("liveA").getAttribute("data-bcsf-order-group") === "pinned");

    assert.equal(document.getElementById("liveA").getAttribute("data-bcsf-order-group"), "pinned");
    assert.equal(document.getElementById("offlineB").getAttribute("data-bcsf-order-group"), "offline-pinned");
    assert.equal(document.querySelector("#liveC a").getAttribute("aria-pressed"), "false");

    const reusedLink = document.querySelector("#liveA a");
    reusedLink.setAttribute("href", "/live/channel-z");
    await waitForCondition(() => document.getElementById("liveA").getAttribute("data-bcsf-channel-id") === "channel-z");
    assert.equal(document.getElementById("liveA").getAttribute("data-bcsf-channel-id"), "channel-z");
    assert.equal(document.getElementById("liveA").getAttribute("data-bcsf-order-group"), "live");

    document.getElementById("followingSection").innerHTML = [
        '<header><strong>팔로잉 채널</strong><a href="/following">전체보기</a>',
        '<button id="followingRefresh2" class="replacement-icon-button" type="button" aria-label="새로고침"></button>',
        "</header>",
        '<ul id="followingList2"><li id="remountedA">',
        '<a href="/live/channel-a"><span class="name_text">알파</span></a>',
        "</li></ul>",
    ].join("");
    await waitForCondition(
        () =>
            document.getElementById("cheese-spanner-following-pin-mode")?.nextElementSibling?.id === "followingRefresh2"
    );
    assert.equal(document.getElementById("cheese-spanner-following-pin-mode").className, "replacement-icon-button");
    assert.equal(document.getElementById("cheese-spanner-following-pin-mode").getAttribute("aria-pressed"), "true");
    assert.equal(document.querySelector("#remountedA a").getAttribute("aria-pressed"), "true");
    assert.equal(document.getElementById("remountedA").getAttribute("data-bcsf-order-group"), "pinned");

    chrome.testState.emitSync({ followingPinEnabled: { oldValue: true, newValue: false } });
    await waitForCondition(() => !document.getElementById("cheese-spanner-following-pin-mode"));
    assert.equal(document.querySelector("[data-bcsf-pin-mode-button]"), null);
    assert.equal(document.querySelector("[data-bcsf-list]"), null);
    assert.equal(document.querySelector("[data-bcsf-row]"), null);
    assert.equal(document.querySelector("[data-bcsf-pin-target]"), null);
    assert.equal(document.querySelector("#remountedA a").hasAttribute("role"), false);
    assert.equal(document.querySelector("#remountedA a").hasAttribute("aria-pressed"), false);
    assert.equal(document.getElementById("cheese-spanner-sidebar-customization-style"), null);
    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), ["channel-a", "channel-b"]);
});

test("pinned status icons follow channel names outside edit mode and track row updates", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, [STORAGE_KEY]: ["channel-a", "channel-b"] });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const iconSelector = "[data-bcsf-pin-indicator]";
    const liveA = document.getElementById("liveA");
    const offlineB = document.getElementById("offlineB");
    const liveC = document.getElementById("liveC");
    const nameA = liveA.querySelector(".name_text");
    const nameB = offlineB.querySelector(".name_text");
    const nameC = liveC.querySelector(".name_text");
    const viewer = document.getElementById("liveCViewer");

    evalSidebarScripts(dom);
    await waitForCondition(() => liveA.getAttribute("data-bcsf-order-group") === "pinned");
    const modeButton = document.getElementById("cheese-spanner-following-pin-mode");
    const iconA = liveA.querySelector(iconSelector);
    assert.ok(iconA, "pinned live channels show a status icon without entering edit mode");
    assert.equal(nameA.lastChild, iconA, "the icon stays inside the native name line");
    assert.equal(nameA.textContent, "알파", "the native name and tooltip text stay unchanged");
    assert.equal(iconA.tagName, "SPAN");
    assert.equal(iconA.getAttribute("role"), "img");
    assert.equal(iconA.getAttribute("aria-label"), "고정됨");
    assert.equal(iconA.hasAttribute("tabindex"), false, "status is not another interactive control");
    assert.equal(iconA.querySelector("svg").getAttribute("aria-hidden"), "true");
    assert.equal(nameB.lastChild, offlineB.querySelector(iconSelector), "offline pins show the same status");
    assert.equal(document.querySelectorAll(iconSelector).length, 2);
    assert.equal(modeButton.getAttribute("aria-pressed"), "false");
    assert.equal(liveC.querySelector(iconSelector), null);
    assert.equal(document.querySelector("main").querySelector(iconSelector), null);
    const iconStyle = dom.window.getComputedStyle(iconA);
    assert.equal(iconStyle.display, "inline-flex");
    assert.notEqual(iconStyle.position, "absolute", "status must not overlay the viewer count");
    assert.equal(iconStyle.flexShrink, "0");

    let nativeClicks = 0;
    liveA.querySelector("a").addEventListener("click", (event) => {
        nativeClicks += 1;
        event.preventDefault();
    });
    dispatchClick(dom, iconA);
    assert.equal(nativeClicks, 1, "status keeps normal navigation while edit mode is off");
    dispatchClick(dom, modeButton);
    await waitForCondition(() => modeButton.getAttribute("aria-pressed") === "true");
    assert.equal(liveA.querySelector(iconSelector), iconA, "mode changes do not duplicate or replace icons");
    dispatchClick(dom, iconA);
    await waitForCondition(() => !liveA.querySelector(iconSelector));
    assert.equal(nativeClicks, 1, "status clicks in edit mode unpin without navigating");
    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), ["channel-b"]);
    dispatchClick(dom, modeButton);
    await waitForCondition(() => modeButton.getAttribute("aria-pressed") === "false");
    assert.equal(document.querySelectorAll(iconSelector).length, 1);

    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: ["channel-c"] } });
    await waitForCondition(() => liveC.querySelector(iconSelector));
    assert.equal(offlineB.querySelector(iconSelector), null);
    assert.equal(nameC.lastChild, liveC.querySelector(iconSelector));
    assert.equal(document.getElementById("liveCViewer"), viewer);
    assert.equal(viewer.textContent, "321명");

    liveC.querySelector("a").href = "/live/channel-z";
    await waitForCondition(() => !liveC.querySelector(iconSelector));
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: ["channel-z"] } });
    await waitForCondition(() => liveC.querySelector(iconSelector));
    const replacementName = document.createElement("span");
    replacementName.className = "name_text";
    replacementName.textContent = "새 채널";
    nameC.replaceWith(replacementName);
    await waitForCondition(() => replacementName.lastChild === liveC.querySelector(iconSelector));
    assert.equal(liveC.querySelectorAll(iconSelector).length, 1);
    replacementName.remove();
    await waitForCondition(() => !liveC.querySelector(iconSelector));
    liveC.querySelector("a").append(replacementName);
    await waitForCondition(() => liveC.querySelector(iconSelector));

    chrome.testState.emitSync({ followingPinEnabled: { newValue: false } });
    await waitForCondition(() => !document.querySelector(iconSelector));
    assert.equal(liveC.querySelector(".name_text"), replacementName, "cleanup preserves native name nodes");
    chrome.testState.emitSync({ followingPinEnabled: { newValue: true } });
    await waitForCondition(() => liveC.querySelector(iconSelector));
    assert.equal(document.querySelectorAll(iconSelector).length, 1);
    assert.equal(document.getElementById("cheese-spanner-following-pin-mode").getAttribute("aria-pressed"), "false");
});

test("native flex name lines keep the status icon inside the line after badges", async (t) => {
    const chrome = createFakeChrome({ [STORAGE_KEY]: ["pinned-short", "pinned-long"] });
    const dom = new JSDOM(readRepoFile("tests", "fixtures", "sidebar-pin-layout.html"), {
        url: "https://chzzk.naver.com/lives",
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    dom.window.chrome = chrome;
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const names = Array.from(document.querySelectorAll("#sidebar .name"));
    const nativeChildren = names.map((name) => Array.from(name.children));
    evalSidebarScripts(dom);
    await waitForCondition(() => document.querySelectorAll("[data-bcsf-pin-indicator]").length === 2);
    for (let index = 0; index < names.length; index += 1) {
        const name = names[index];
        const icon = name.querySelector("[data-bcsf-pin-indicator]");
        assert.ok(icon);
        assert.equal(icon.previousElementSibling, name.querySelector(".badge"));
        assert.equal(dom.window.getComputedStyle(name).display, "flex");
        assert.equal(dom.window.getComputedStyle(name).alignItems, "center");
        assert.equal(name.nextElementSibling.className, "description");
        assert.deepEqual(Array.from(name.children).slice(0, -1), nativeChildren[index]);
    }
    chrome.testState.emitSync({ followingPinEnabled: { newValue: false } });
    await waitForCondition(() => !document.querySelector("[data-bcsf-pin-indicator]"));
    names.forEach((name, index) => assert.deepEqual(Array.from(name.children), nativeChildren[index]));
});

test("a failed sync write rolls the optimistic pin state back", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, [STORAGE_KEY]: [] });
    const dom = createSidebarDom(chrome);
    const warnings = [];
    dom.window.console.warn = (...args) => warnings.push(args.join(" "));
    t.after(() => dom.window.close());

    evalSidebarScripts(dom);
    await waitForCondition(() => dom.window.document.getElementById("cheese-spanner-following-pin-mode"));
    const { document } = dom.window;
    dispatchClick(dom, document.getElementById("cheese-spanner-following-pin-mode"));
    await waitForCondition(() => document.querySelector("#liveA a").getAttribute("role") === "button");
    chrome.testState.syncArea.state.failNextSet = true;
    dispatchClick(dom, document.querySelector("#liveA a"));
    await waitForCondition(() => warnings.some((message) => message.includes("고정 저장 실패")));
    await waitForCondition(() => document.querySelector("#liveA a").getAttribute("aria-pressed") === "false");

    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), []);
    assert.equal(document.querySelector("#liveA a").getAttribute("aria-pressed"), "false");
    assert.equal(document.getElementById("liveA").getAttribute("data-bcsf-order-group"), "live");
    assert.equal(document.querySelector("#liveA [data-bcsf-pin-indicator]"), null);
    assert.equal(
        warnings.some((message) => message.includes("고정 저장 실패")),
        true
    );
});

test("synthetic clicks, Space and rows outside the following list cannot start a pin save", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, [STORAGE_KEY]: [] });
    const dom = createSidebarDom(chrome);
    const settingsWrites = [];
    const forward = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (message, callback) => {
        if (message?.type === "cheese-spanner:settings-store") settingsWrites.push(message);
        forward(message, callback);
    };
    t.after(() => dom.window.close());
    evalSidebarScripts(dom);
    await waitForCondition(() => dom.window.document.getElementById("cheese-spanner-following-pin-mode"));
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    const modeButton = document.getElementById("cheese-spanner-following-pin-mode");
    // Nothing is expected to change: give a scheduled sync and any write a chance to run before checking.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
    // Prevent jsdom's unimplemented document navigation after the feature has seen each click.
    document.addEventListener("click", (event) => event.preventDefault());

    for (const click of [() => modeButton.click(), () => untrustedClick(dom, modeButton)]) {
        click();
        await settle();
        assert.equal(modeButton.getAttribute("aria-pressed"), "false", "a page script cannot enter pin mode");
        assert.equal(list.hasAttribute("data-bcsf-pin-mode"), false);
    }

    dispatchClick(dom, modeButton);
    await waitForCondition(() => list.getAttribute("data-bcsf-pin-mode") === "1");
    const liveCLink = document.querySelector("#liveC a");
    let nativeClicks = 0;
    liveCLink.addEventListener("click", () => (nativeClicks += 1));
    liveCLink.click();
    untrustedClick(dom, document.getElementById("liveCViewer"));
    dispatchKey(dom, document.querySelector("#offlineB a"), " ", { trusted: false });
    await settle();
    assert.equal(settingsWrites.length, 0, "synthetic input must not request a pin save");
    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), []);
    assert.equal(liveCLink.getAttribute("aria-pressed"), "false");
    assert.equal(nativeClicks, 1, "the synthetic click still reaches the page without saving");

    // A copied row carrying the extension markers is not a row of the current following list.
    const copy = document.getElementById("liveA").cloneNode(true);
    copy.id = "copiedRow";
    document.querySelector("main ul").append(copy);
    copy.setAttribute("data-bcsf-row", "1");
    copy.setAttribute("data-bcsf-channel-id", "channel-a");
    dispatchClick(dom, copy.querySelector(".name_text"));
    dispatchKey(dom, copy.querySelector("a"), " ");
    await settle();
    assert.equal(settingsWrites.length, 0, "rows outside the following list must not request a pin save");

    dispatchClick(dom, liveCLink);
    await waitForCondition(() => chrome.testState.sync[STORAGE_KEY]?.includes("channel-c"));
    dispatchKey(dom, liveCLink, " ");
    await waitForCondition(() => !chrome.testState.sync[STORAGE_KEY]?.includes("channel-c"));
    assert.equal(settingsWrites.length, 2, "real mouse and keyboard input still pin and unpin");
    dispatchClick(dom, modeButton);
    await waitForCondition(() => !list.hasAttribute("data-bcsf-pin-mode"));
});

async function openPinMode(chrome) {
    const dom = createSidebarDom(chrome);
    const settingsWrites = [];
    const forward = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (message, callback) => {
        if (message?.type === "cheese-spanner:settings-store") settingsWrites.push(JSON.parse(JSON.stringify(message)));
        forward(message, callback);
    };
    evalSidebarScripts(dom);
    await waitForCondition(() => dom.window.document.getElementById("cheese-spanner-following-pin-mode"));
    const { document } = dom.window;
    dispatchClick(dom, document.getElementById("cheese-spanner-following-pin-mode"));
    await waitForCondition(() => document.querySelector("#liveA a").getAttribute("role") === "button");
    return { dom, document, settingsWrites };
}

test("a pin re-applies to the latest stored list when another tab changed it first", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, [STORAGE_KEY]: ["channel-b"] });
    const { dom, document, settingsWrites } = await openPinMode(chrome);
    t.after(() => dom.window.close());
    // Another tab pinned channel-x; this document has not received storage.onChanged yet.
    chrome.testState.sync[STORAGE_KEY] = ["channel-b", "channel-x"];
    dispatchClick(dom, document.querySelector("#liveA a"));
    await waitForCondition(() => chrome.testState.sync[STORAGE_KEY].includes("channel-a"));

    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), ["channel-b", "channel-x", "channel-a"]);
    assert.deepEqual(
        settingsWrites.map((message) => [message.area, message.values, message.expected]),
        [
            ["sync", { [STORAGE_KEY]: ["channel-b", "channel-a"] }, { [STORAGE_KEY]: { value: ["channel-b"] } }],
            [
                "sync",
                { [STORAGE_KEY]: ["channel-b", "channel-x", "channel-a"] },
                { [STORAGE_KEY]: { value: ["channel-b", "channel-x"] } },
            ],
        ],
        "the conflicting write is not applied and only the user's pin is added to the latest list"
    );
    await waitForCondition(() => document.getElementById("liveA").getAttribute("data-bcsf-order-group") === "pinned");

    // The next unpin starts from the confirmed list, so it needs no conflict round trip.
    dispatchClick(dom, document.querySelector("#liveA a"));
    await waitForCondition(() => !chrome.testState.sync[STORAGE_KEY].includes("channel-a"));
    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), ["channel-b", "channel-x"]);
    assert.equal(settingsWrites.length, 3);
    assert.deepEqual(settingsWrites[2].expected, {
        [STORAGE_KEY]: { value: ["channel-b", "channel-x", "channel-a"] },
    });
});

test("pin conflicts retry a bounded number of times and then roll back without a direct write", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, [STORAGE_KEY]: [] });
    const { dom, document, settingsWrites } = await openPinMode(chrome);
    t.after(() => dom.window.close());
    const warnings = [];
    dom.window.console.warn = (...args) => warnings.push(args.join(" "));
    let directWrites = 0;
    const set = chrome.storage.sync.set;
    chrome.storage.sync.set = (values, callback) => {
        directWrites += 1;
        set(values, callback);
    };
    // Another writer changes the list again before every attempt reaches storage.
    const forward = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (message, callback) => {
        chrome.testState.sync[STORAGE_KEY] = [`channel-other${settingsWrites.length}`];
        forward(message, callback);
    };
    dispatchClick(dom, document.querySelector("#liveA a"));
    await waitForCondition(() => warnings.some((message) => message.includes("고정 저장 실패")));

    assert.equal(settingsWrites.length, 3, "the operation is retried at most three times");
    assert.equal(directWrites, 0, "conflicts never fall back to a direct storage write");
    assert.deepEqual(Array.from(chrome.testState.sync[STORAGE_KEY]), ["channel-other2"]);
    await waitForCondition(() => document.querySelector("#liveA a").getAttribute("aria-pressed") === "false");
    assert.equal(document.getElementById("liveA").getAttribute("data-bcsf-order-group"), "live");
});

test("a pin change that arrives during the first pin read wins over the late read", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, [STORAGE_KEY]: ["channel-b"] });
    const get = chrome.storage.sync.get;
    let raced = false;
    chrome.storage.sync.get = (keys, callback) =>
        get(keys, (result) => {
            if (!raced && Object.hasOwn(result, STORAGE_KEY)) {
                raced = true;
                // Another tab or a settings file replaced the pins while this document's first read was in flight.
                chrome.testState.emitSync({ [STORAGE_KEY]: { oldValue: ["channel-b"], newValue: ["channel-c"] } });
            }
            callback(result);
        });
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    evalSidebarScripts(dom);
    const { document } = dom.window;

    await waitForCondition(() => raced && document.getElementById("liveC").hasAttribute("data-bcsf-order-group"));
    await waitForSync();
    assert.equal(document.getElementById("liveC").getAttribute("data-bcsf-order-group"), "pinned");
    assert.equal(document.getElementById("offlineB").getAttribute("data-bcsf-order-group"), "offline");
});

test("pin mode does not intercept the native following refresh control", async (t) => {
    const chrome = createFakeChrome({ followingPinEnabled: true, followingRefreshSeconds: 10 });
    const dom = createSidebarDom(chrome);
    const intervals = [];
    dom.window.setInterval = (fn, ms) => {
        intervals.push({ fn, ms });
        return intervals.length;
    };
    dom.window.clearInterval = () => {};
    t.after(() => dom.window.close());

    let refreshClicks = 0;
    dom.window.document.getElementById("followingRefresh").addEventListener("click", () => {
        refreshClicks += 1;
    });
    evalSidebarScripts(dom);
    evalRepoScript(dom, "features", "followingRefresh.js");
    await waitForCondition(() => dom.window.document.getElementById("cheese-spanner-following-pin-mode"));

    dispatchClick(dom, dom.window.document.getElementById("cheese-spanner-following-pin-mode"));
    await waitForCondition(
        () =>
            dom.window.document.getElementById("cheese-spanner-following-pin-mode").getAttribute("aria-pressed") ===
            "true"
    );
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, 10000);
    intervals[0].fn();

    assert.equal(refreshClicks, 1);
    assert.equal(
        dom.window.document.getElementById("cheese-spanner-following-pin-mode").getAttribute("aria-pressed"),
        "true"
    );
});

function createCollapsedPinDom(t, chrome) {
    const dom = createSidebarDom(chrome);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.innerHTML = ["a", "b", "c", "d", "e"]
        .map((id) => `<li><a href="/live/channel-${id}"><span class="name_text">${id}</span></a></li>`)
        .join("");
    dom.window.fetch = async (url) => ({
        ok: true,
        status: 200,
        async json() {
            return {
                content: {
                    followingList: (String(url).includes("/followings/live")
                        ? ["a", "b", "c", "d", "e"]
                        : ["offline"]
                    ).map((id) => ({ channel: { channelId: `channel-${id}`, channelName: id } })),
                },
            };
        },
    });
    return { dom, document, list, nativeRows: Array.from(list.children) };
}

test("supplemental rows leave out the template's hover highlight and pin-mode link role", async (t) => {
    const chrome = createFakeChrome({ [STORAGE_KEY]: ["channel-offline"], followingPinOfflineToTopEnabled: true });
    const { dom, document, list, nativeRows } = createCollapsedPinDom(t, chrome);
    // The following preview marks the hovered row while a supplemental row is cloned from it.
    for (const row of nativeRows) {
        row.setAttribute("data-bcfp-active", "1");
        row.querySelector("a").setAttribute("data-bcfp-active", "1");
    }
    evalSidebarScripts(dom);
    await waitForCondition(() => list.querySelector("[data-bcsf-source-row]"));
    const source = () => list.querySelector("[data-bcsf-source-row]");
    assert.equal(source().hasAttribute("data-bcfp-active"), false, "the clone has no hover highlight");
    assert.equal(source().querySelector("[data-bcfp-active]"), null);
    assert.equal(nativeRows[0].getAttribute("data-bcfp-active"), "1", "the native row keeps its own mark");
    for (const row of nativeRows) {
        row.removeAttribute("data-bcfp-active");
        row.querySelector("a").removeAttribute("data-bcfp-active");
    }

    // Clone while pin mode turns the template links into toggle buttons.
    const modeButton = document.getElementById("cheese-spanner-following-pin-mode");
    dispatchClick(dom, modeButton);
    await waitForCondition(() => list.getAttribute("data-bcsf-pin-mode") === "1");
    assert.equal(nativeRows[0].querySelector("a").getAttribute("role"), "button");
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: [] } });
    await waitForCondition(() => !source());
    chrome.testState.emitSync({ [STORAGE_KEY]: { newValue: ["channel-offline"] } });
    await waitForCondition(() => source());
    assert.equal(source().querySelector("a").getAttribute("role"), "button", "pin mode applies to the clone too");

    dispatchClick(dom, modeButton);
    await waitForCondition(() => !list.hasAttribute("data-bcsf-pin-mode"));
    assert.ok(source(), "the supplemental row stays after pin mode");
    assert.equal(source().querySelector("a").hasAttribute("role"), false, "the clone's link is a link again");
    assert.equal(source().querySelector("a").hasAttribute("aria-pressed"), false);
    assert.equal(nativeRows[0].querySelector("a").hasAttribute("role"), false);
});

test("a following link drag whose row a list refresh removed still lets row tooltips come back", async (t) => {
    for (const ending of ["detached-dragend", "pointer", "drop"]) {
        const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
        t.after(() => dom.window.close());
        const d = dom.window.document;
        evalSidebarScripts(dom);
        await waitForSync();
        const link = d.querySelector("#liveA a");
        link.draggable = false;
        link.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
        const event = new dom.window.Event("dragstart", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: { setData() {}, effectAllowed: "all" } });
        link.dispatchEvent(event);
        const sidebar = d.getElementById("sidebar");
        assert.equal(sidebar.getAttribute("data-bcsf-link-dragging"), "1");
        // The site's refresh replaces the row while the link is being dragged.
        d.getElementById("liveA").replaceWith(
            Object.assign(d.createElement("li"), { innerHTML: '<a href="/live/channel-a">알파</a>' })
        );
        assert.equal(link.isConnected, false);
        if (ending === "detached-dragend") link.dispatchEvent(new dom.window.Event("dragend", { bubbles: true }));
        else if (ending === "pointer")
            d.body.dispatchEvent(new dom.window.MouseEvent("pointermove", { bubbles: true }));
        else d.getElementById("mainLive").dispatchEvent(new dom.window.Event("drop", { bubbles: true }));
        assert.equal(sidebar.hasAttribute("data-bcsf-link-dragging"), false, `${ending} brings the tooltips back`);
        assert.equal(link.draggable, false, `${ending} restores the link's drag attributes`);
    }
});

test("supplemental collapsed rows use grade-specific verified mark images for PARTNER, CHALLENGER, OFFICIAL and fallbacks", async (t) => {
    const ids = "abcdef1234".split("").map((c) => c.repeat(32));
    const dom = createSidebarDom(createFakeChrome({ followingPinEnabled: false }));
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const list = document.getElementById("followingList");
    list.replaceChildren(
        ...ids.slice(0, 5).map((id) => {
            const row = createNativePartyRow(document, id);
            row.querySelector("a").href = "/live/" + id;
            return row;
        })
    );
    list.insertAdjacentHTML("afterend", '<button aria-label="더보기">더보기</button>');

    const cases = [
        { id: ids[5], verifiedMark: true, verifiedMarkType: "PARTNER" },
        { id: ids[6], verifiedMark: true, verifiedMarkType: "CHALLENGER" },
        { id: ids[7], verifiedMark: true, verifiedMarkType: "OFFICIAL" },
        { id: ids[8], verifiedMark: true, verifiedMarkType: null },
        { id: ids[9], verifiedMark: false, verifiedMarkType: "PARTNER" },
    ];
    const followingRows = [
        ...ids.slice(0, 5).map((id, i) => ({
            channelId: id,
            channel: { channelId: id, channelName: "원본 " + i, verifiedMark: true, verifiedMarkType: "PARTNER" },
            streamer: { openLive: true },
        })),
        ...cases.map((item, i) => ({
            channelId: item.id,
            channel: {
                channelId: item.id,
                channelName: "보충 " + i,
                verifiedMark: item.verifiedMark,
                verifiedMarkType: item.verifiedMarkType,
            },
            streamer: { openLive: true },
        })),
    ];
    const liveRows = followingRows.map((row, i) => ({
        channelId: row.channelId,
        channel: row.channel,
        liveInfo: { liveCategoryValue: `카테고리 ${i}`, concurrentUserCount: 1000 + i, cvExposure: true },
    }));

    dom.window.fetch = async (url) => {
        const p = new URL(url).pathname;
        let content;
        if (p.endsWith("/followings/live")) content = { followingList: liveRows };
        else if (p.endsWith("/followings"))
            content = { followingList: followingRows, totalCount: followingRows.length };
        else content = { data: [] };
        return { ok: true, json: async () => ({ code: 200, content }) };
    };

    installSortHarness(dom, {
        "cheese-spanner:following-sort": "watched",
        "cheese-spanner:following-sort-include-live": true,
        betterChzzkLiveWatchHistory: {
            entries: cases.map((item, i) => ({
                id: `live:case-${i}`,
                channelId: item.id,
                watchedSeconds: 1000 - i * 100,
            })),
        },
    });

    await waitForCondition(() => list.querySelectorAll("li[data-bcsf-source-row]").length === 5);

    const badgeImgSrc = (channelId) =>
        list.querySelector(
            `li[data-bcsf-source-row][data-bcsf-channel-id="${channelId}"] [data-bcsf-channel-badge="verified"] img`
        )?.src || null;

    assert.equal(badgeImgSrc(ids[5]), "https://ssl.pstatic.net/static/nng/glive/image/icon_partner_mark.png");
    assert.equal(badgeImgSrc(ids[6]), "https://ssl.pstatic.net/static/nng/glive/image/icon_challenger_mark.png");
    assert.equal(badgeImgSrc(ids[7]), "https://ssl.pstatic.net/static/nng/glive/image/icon_official_mark.png");
    assert.equal(badgeImgSrc(ids[8]), "https://ssl.pstatic.net/static/nng/glive/image/icon_official_mark.png");
    assert.equal(badgeImgSrc(ids[9]), null);
});
