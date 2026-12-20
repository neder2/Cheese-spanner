const { dataScripts } = require("./helpers/data-scripts.js");
require("../shared/legacyIdentifiers.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM, VirtualConsole } = require("jsdom");

const repo = path.join(__dirname, "..");
const KEY = "betterchzzk:following-list-state";
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
function userClick(page, kind) {
    const event = new page.dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    // Only explicit user actions use this fixture; native restoration keeps its synthetic .click().
    const impl = Object.getOwnPropertySymbols(event).find((symbol) => symbol.description === "impl");
    event[impl].isTrusted = true;
    page.button(kind)[impl]._dispatch(event[impl]);
}
async function until(check) {
    for (let i = 0; i < 80; i++) {
        if (check()) return;
        await wait(20);
    }
    assert.fail("Following list state did not settle");
}

function createChrome({ saved, enabled = true, deferRead = false } = {}) {
    const listeners = [];
    const pendingReads = [];
    const writes = [];
    const local = saved === undefined ? {} : { [KEY]: saved };
    const options = { followingListStateEnabled: enabled, followingPinEnabled: false };
    const runtime = { id: "cheese-spanner-test" };
    const state = {
        local,
        writes,
        pendingReads,
        failReads: 0,
        releaseReads() {
            for (const done of pendingReads.splice(0)) done();
        },
        enable(value) {
            options.followingListStateEnabled = value;
            for (const fn of listeners) fn({ followingListStateEnabled: { newValue: value } }, "sync");
        },
        externalPreference(value) {
            local[KEY] = value;
            for (const fn of listeners) fn({ [KEY]: { newValue: value } }, "local");
        },
    };
    const chrome = {
        runtime,
        storage: {
            sync: {
                get(_keys, callback) {
                    setTimeout(() => callback({ ...options }), 0);
                },
            },
            local: {
                get(_keys, callback) {
                    const snapshot = structuredClone(local);
                    const failed = state.failReads > 0;
                    if (failed) state.failReads -= 1;
                    const done = () => {
                        if (!failed) return callback(snapshot);
                        runtime.lastError = { message: "read failed" };
                        try {
                            callback(undefined);
                        } finally {
                            delete runtime.lastError;
                        }
                    };
                    if (deferRead) pendingReads.push(done);
                    else setTimeout(done, 0);
                },
                set(values, callback) {
                    Object.assign(local, structuredClone(values));
                    writes.push(structuredClone(values));
                    setTimeout(() => callback?.(), 0);
                },
            },
            onChanged: {
                addListener(fn) {
                    listeners.push(fn);
                },
                removeListener(fn) {
                    const i = listeners.indexOf(fn);
                    if (i >= 0) listeners.splice(i, 1);
                },
            },
        },
        state,
    };
    require("../shared/settings.js");
    require("../shared/settingsBackup.js");
    require("../shared/settingsStore.js");
    const controller = globalThis.CheeseSpannerSettingsStore.createController({ chrome, withLock: (work) => work() });
    runtime.sendMessage = (message, callback) =>
        controller.handleMessage(
            JSON.parse(JSON.stringify(message)),
            {
                id: runtime.id,
                tab: { id: 1 },
                frameId: 0,
                url: "https://chzzk.naver.com/lives",
            },
            callback
        );
    return chrome;
}

// Web Locks keeps one holder per name across same-origin tabs; this fake grants requests in order.
function createLockManager() {
    const tails = new Map();
    return {
        request(name, work) {
            const run = (tails.get(name) || Promise.resolve()).then(() => work());
            tails.set(
                name,
                run.then(
                    () => {},
                    () => {}
                )
            );
            return run;
        },
    };
}

function createPage(
    t,
    chrome,
    {
        section = true,
        list = false,
        moreAvailable = true,
        ignoreList = false,
        delayed = false,
        deferRender = false,
        locks = null,
        timings,
        url = "https://chzzk.naver.com/lives",
    } = {}
) {
    const dom = new JSDOM(
        '<body><aside id="sidebar"></aside><main><button aria-label="더보기" aria-expanded="false">본문 더보기</button></main></body>',
        {
            url,
            runScripts: "outside-only",
            pretendToBeVisual: true,
            virtualConsole: new VirtualConsole(),
        }
    );
    t.after(() => {
        chrome.state.enable(false);
        dom.window.close();
    });
    dom.window.chrome = chrome;
    timings?.install(dom.window);
    dom.window.fetch = () => {
        throw new Error("No extension fetch is needed for following list state");
    };
    const document = dom.window.document;
    const model = { section, list, moreAvailable, ignoreList };
    const clicks = { section: 0, list: 0, refresh: 0 };
    function render() {
        const nav = document.querySelector('nav[aria-label="팔로우"]');
        if (!nav) return;
        nav.innerHTML = `<div><strong>팔로잉 채널</strong>${model.section ? '<button type="button" aria-label="새로고침">새로고침</button>' : ""}<button type="button" data-kind="section" aria-expanded="${model.section}" aria-label="${model.section ? "펼쳐짐, 접기" : "접힘, 펼치기"}">구역</button></div>${model.section ? `<ul>${Array.from({ length: model.list ? 8 : 5 }, (_, i) => `<li><a href="/live/channel-${i}">채널 ${i}</a></li>`).join("")}</ul>${model.moreAvailable ? `<div><button type="button" data-kind="list" aria-expanded="${model.list}" aria-label="${model.list ? "접기" : "더보기"}">${model.list ? "접기" : "더보기"}</button></div>` : ""}` : ""}`;
    }
    function mount() {
        document.getElementById("sidebar").innerHTML =
            '<nav aria-label="인기 카테고리"><button aria-expanded="false" aria-label="더보기">더보기</button></nav><nav aria-label="팔로우"></nav>';
        render();
    }
    document.addEventListener("click", (event) => {
        const button = event.target.closest("button");
        if (!button?.closest('nav[aria-label="팔로우"]')) return;
        const kind = button.dataset.kind;
        if (kind) {
            clicks[kind]++;
            if (kind === "list" && model.ignoreList) return;
            model[kind] = !model[kind];
        } else clicks.refresh++;
        if (!deferRender) render();
    });
    if (!delayed) mount();
    if (locks) Object.defineProperty(dom.window.navigator, "locks", { value: locks, configurable: true });
    for (const file of ["shared/settings.js", ...dataScripts, "content.js", "features/followingListState.js"]) {
        dom.window.eval(fs.readFileSync(path.join(repo, file), "utf8"));
    }
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
    return {
        dom,
        document,
        model,
        clicks,
        mount,
        render,
        button: (kind) => document.querySelector(`[data-kind="${kind}"]`),
        navigate() {
            dom.window.history.pushState({}, "", "/live/channel-a");
            dom.window.dispatchEvent(new dom.window.Event("cheese-spanner:routechange"));
        },
    };
}

test("following state never saves an untouched native default when enabled", async (t) => {
    const chrome = createChrome();
    const page = createPage(t, chrome);
    await wait(80);
    assert.deepEqual(page.clicks, { section: 0, list: 0, refresh: 0 });
    assert.deepEqual(chrome.state.local, {});
    page.document.querySelector('nav[aria-label="인기 카테고리"] button').click();
    page.document.querySelector("main button").click();
    await wait();
    assert.equal(chrome.state.writes.length, 0);
    assert.equal(page.model.list, false);
});

test("synthetic following clicks may change native UI but cannot persist that choice", async (t) => {
    const chrome = createChrome();
    const page = createPage(t, chrome);
    await wait(60);
    const nativeToggle = page.button("list");
    nativeToggle.click();
    assert.equal(page.model.list, true);
    // The native mutation, the next animation frame and the asynchronous storage callback can all run.
    await wait(120);
    assert.equal(chrome.state.writes.length, 0);
    assert.deepEqual(chrome.state.local, {});
    userClick(page, "list");
    await until(() => chrome.state.local[KEY]?.list === false);
    assert.equal(chrome.state.writes.length, 1);
});

test("following section and full-list choices persist independently and restore through native controls", async (t) => {
    const chrome = createChrome();
    const page = createPage(t, chrome);
    await wait(60);
    userClick(page, "list");
    await until(() => chrome.state.local[KEY]?.list === true);
    userClick(page, "section");
    await until(() => chrome.state.local[KEY]?.section === false);
    assert.deepEqual(chrome.state.local[KEY], { list: true, section: false });
    const reloaded = createPage(t, chrome);
    await until(() => reloaded.model.section === false);
    assert.equal(reloaded.clicks.section, 1);
    assert.equal(reloaded.clicks.list, 0, "a closed section must not be opened just to reach its list button");
    userClick(reloaded, "section");
    await until(() => reloaded.model.list && chrome.state.local[KEY].section === true);
    assert.equal(reloaded.clicks.list, 1);
    userClick(reloaded, "list");
    await until(() => chrome.state.local[KEY].list === false);
    assert.equal(reloaded.model.section, true);
    assert.equal(page.model.section, false, "another already-open tab is not expanded by the stored preference");
});

test("following state survives delayed controls, sidebar replacement and SPA navigation", async (t) => {
    const chrome = createChrome({ saved: { section: true, list: true } });
    const page = createPage(t, chrome, { delayed: true, moreAvailable: false });
    await wait();
    page.mount();
    await wait();
    assert.equal(page.clicks.list, 0);
    page.model.moreAvailable = true;
    page.render();
    await until(() => page.model.list);
    assert.equal(page.clicks.list, 1);
    page.document.getElementById("sidebar").outerHTML = '<aside id="sidebar"></aside>';
    page.model.list = false;
    page.mount();
    page.navigate();
    await until(() => page.model.list);
    assert.equal(page.clicks.list, 2);
    assert.equal(chrome.state.writes.length, 0, "restoring does not write new preferences");
});

test("a new tab with a folded section never shows its rows or opens the list while the native fold is committing", async (t) => {
    const chrome = createChrome({ saved: { section: false, list: true } });
    const page = createPage(t, chrome, { delayed: true, deferRender: true });
    await wait();
    page.mount();
    await until(() => page.clicks.section === 1);
    const nativeList = page.document.querySelector("ul");
    assert.equal(
        page.dom.window.getComputedStyle(nativeList).display,
        "none",
        "the first five rows stay out of layout"
    );
    page.render();
    assert.equal(page.document.querySelector("ul"), null);
    assert.deepEqual(page.clicks, { section: 1, list: 0, refresh: 0 });
    assert.equal(chrome.state.writes.length, 0);
});

test("the first rows stay hidden when the saved full list's button mounts later", async (t) => {
    const chrome = createChrome({ saved: { section: true, list: true } });
    const page = createPage(t, chrome, { delayed: true, moreAvailable: false });
    await until(() => page.dom.window.CheeseSpanner.followingListState.canExpandForFolder());
    page.mount();
    const list = page.document.querySelector("ul");
    await until(() => page.document.getElementById("cheese-spanner-following-initial-view"));
    assert.equal(page.dom.window.getComputedStyle(list).display, "none");
    assert.equal(page.clicks.list, 0);
    page.model.moreAvailable = true;
    page.render();
    await until(() => page.model.list && !page.document.getElementById("cheese-spanner-following-initial-view"));
    assert.equal(page.dom.window.getComputedStyle(page.document.querySelector("ul")).display, "block");
    assert.equal(page.clicks.list, 1);
    assert.equal(chrome.state.writes.length, 0);
});

const followings = "https://api.chzzk.naver.com/service/v1/channels/followings";
const liveList = followings + "/live";
const fullList = followings + "?page=0&size=505&sortType=FOLLOW";

function resourceTimings() {
    let observer;
    let now;
    const earlyEntries = [];
    return {
        install(window) {
            now = () => window.performance.now();
            window.PerformanceObserver = class {
                constructor(callback) {
                    this.callback = callback;
                }
                observe({ buffered }) {
                    observer = this;
                    if (buffered && earlyEntries.length) {
                        const entries = earlyEntries.splice(0);
                        window.queueMicrotask(() => this.callback({ getEntries: () => entries }));
                    }
                }
                takeRecords() {
                    return [];
                }
                disconnect() {
                    observer = null;
                }
            };
        },
        finish(name, { initiatorType = "xmlhttprequest", responseStatus = 200, startTime = now() } = {}) {
            const entry = { name, initiatorType, responseStatus, startTime, responseEnd: now() };
            if (observer) observer.callback({ getEntries: () => [entry] });
            else earlyEntries.push(entry);
        },
    };
}

test("returning from wide mode waits for both native reads before expanding once", async (t) => {
    const chrome = createChrome({ saved: { list: true } });
    const timings = resourceTimings();
    const page = createPage(t, chrome, { timings, url: "https://chzzk.naver.com/live/test" });
    await until(() => page.model.list);
    page.document.getElementById("sidebar").remove();
    await wait(200);
    page.document.body.insertAdjacentHTML("afterbegin", '<aside id="sidebar"></aside>');
    timings.finish(liveList);
    page.model.list = false;
    page.mount();
    timings.finish(fullList);
    // The second live lookup can finish after the first full response. Pin fetches and
    // other native list queries do not finish the sidebar's second read.
    timings.finish(fullList, { initiatorType: "fetch" });
    timings.finish(followings + "?page=0&size=1&sortType=FOLLOW");
    timings.finish(fullList, { startTime: 0 });
    await wait(70);
    assert.equal(page.model.list, false, "no temporary expansion on the first set of five rows");
    timings.finish(liveList);
    await wait(340);
    assert.equal(page.model.list, false, "a confirmed second read keeps restoration on hold");
    timings.finish(fullList);
    await until(() => page.model.list);
    assert.equal(page.clicks.list, 2, "one initial click and one click on return");
    assert.equal(chrome.state.writes.length, 0);
});

test("returning from wide mode with one native read restores without waiting for the request timeout", async (t) => {
    const chrome = createChrome({ saved: { list: true } });
    const timings = resourceTimings();
    const page = createPage(t, chrome, { timings, url: "https://chzzk.naver.com/live/test" });
    await until(() => page.model.list);
    page.document.getElementById("sidebar").remove();
    await wait();
    page.document.body.insertAdjacentHTML("afterbegin", '<aside id="sidebar"></aside>');
    timings.finish(liveList);
    page.model.list = false;
    page.mount();
    timings.finish(fullList);
    await until(() => page.model.list);
    assert.equal(page.clicks.list, 2);
    assert.equal(chrome.state.writes.length, 0);
});

test("a user can fold while a native refresh is pending and the late result cannot replace that choice", async (t) => {
    const chrome = createChrome({ saved: { list: true }, deferRead: true });
    const timings = resourceTimings();
    const page = createPage(t, chrome, { timings });
    await until(() => chrome.state.pendingReads.length);
    timings.finish(liveList);
    timings.finish(fullList);
    chrome.state.releaseReads();
    await until(() => page.model.list);
    timings.finish(liveList);
    userClick(page, "list");
    await until(() => {
        chrome.state.releaseReads();
        return chrome.state.local[KEY]?.list === false;
    });
    page.model.list = true;
    page.render();
    timings.finish(fullList);
    await until(() => !page.model.list);
    assert.equal(chrome.state.writes.length, 1);
    assert.equal(page.clicks.list, 3);
});

test("a failed native live lookup releases restoration and disabling drops pending work", async (t) => {
    const chrome = createChrome({ saved: { list: true }, deferRead: true });
    const timings = resourceTimings();
    const page = createPage(t, chrome, { timings });
    await until(() => chrome.state.pendingReads.length);
    timings.finish(liveList, { responseStatus: 503 });
    chrome.state.releaseReads();
    await until(() => page.model.list);
    timings.finish(liveList);
    chrome.state.enable(false);
    page.model.list = false;
    page.render();
    timings.finish(fullList);
    await wait(80);
    assert.equal(page.clicks.list, 1);
    assert.equal(page.model.list, false);
    assert.equal(chrome.state.writes.length, 0);
});

test("following state records the native result of a click without fighting a new user choice", async (t) => {
    const chrome = createChrome({ saved: { list: true } });
    const page = createPage(t, chrome);
    await until(() => page.model.list);
    userClick(page, "list");
    await until(() => chrome.state.local[KEY]?.list === false);
    page.document.querySelector('nav[aria-label="팔로우"] button[aria-label="새로고침"]').click();
    await wait(80);
    assert.equal(page.model.list, false);
    assert.equal(page.clicks.list, 2);
    userClick(page, "list");
    userClick(page, "list");
    await wait();
    assert.equal(page.model.list, false, "rapid clicks keep the final native result");
    assert.equal(chrome.state.local[KEY].list, false);
});

test("following state never repeatedly clicks a native button that rejects restoration", async (t) => {
    const chrome = createChrome({ saved: { list: true } });
    const page = createPage(t, chrome, { ignoreList: true });
    await until(() => page.clicks.list === 1);
    for (let i = 0; i < 5; i++) page.button("list").setAttribute("aria-expanded", "false");
    await wait(100);
    assert.equal(page.clicks.list, 1);
    assert.equal(page.model.list, false);
    assert.equal(chrome.state.writes.length, 0);
    const display = () => page.dom.window.getComputedStyle(page.document.querySelector("ul")).display;
    await until(() => display() !== "none");
    page.render();
    await until(() => page.clicks.list === 2);
    assert.notEqual(display(), "none", "a stalled restore never hides an already revealed list again");
    await wait(60);
    assert.equal(page.clicks.list, 2);
});

test("following state stops on disable and ignores a late initial storage response", async (t) => {
    const chrome = createChrome({ saved: { list: true }, deferRead: true });
    const page = createPage(t, chrome);
    await until(() => chrome.state.pendingReads.length === 1);
    const display = () => page.dom.window.getComputedStyle(page.document.querySelector("ul")).display;
    assert.equal(display(), "none");
    chrome.state.enable(false);
    assert.notEqual(display(), "none", "turning the feature off immediately releases the native rows");
    chrome.state.releaseReads();
    userClick(page, "list");
    await wait();
    assert.equal(chrome.state.writes.length, 0);
    page.model.list = false;
    page.render();
    await wait();
    assert.equal(page.clicks.list, 1, "disabled features do not restore remounted buttons");
    chrome.state.enable(true);
    await until(() => chrome.state.pendingReads.length === 1);
    chrome.state.releaseReads();
    await until(() => page.model.list);
    assert.equal(page.clicks.list, 2);
});

test("an invalidated extension context leaves the native following section in control", async (t) => {
    const chrome = createChrome({ saved: { section: true } });
    const page = createPage(t, chrome, { section: false });
    await until(() => page.model.section);

    delete chrome.runtime.id;
    let staleReads = 0;
    chrome.storage.local.get = () => {
        staleReads += 1;
        throw new Error("Extension context invalidated.");
    };

    userClick(page, "section");
    await wait();
    assert.equal(page.model.section, false, "the native button can still close the section");

    page.model.section = true;
    page.mount();
    await wait();
    assert.equal(page.model.section, true, "the old script leaves the remounted section alone");
    assert.equal(page.clicks.section, 2);
    assert.equal(staleReads, 0);
    assert.equal(chrome.state.writes.length, 0);
});

test("following state prioritizes a user's click over a stale initial preference", async (t) => {
    const chrome = createChrome({ saved: { list: false, section: true }, deferRead: true });
    const page = createPage(t, chrome);
    await until(() => chrome.state.pendingReads.length === 1);
    userClick(page, "list");
    await wait();
    chrome.state.releaseReads();
    // Saving reads the latest stored value first, and this fixture holds every read until released.
    await until(() => {
        chrome.state.releaseReads();
        return chrome.state.local[KEY]?.list === true;
    });
    assert.equal(page.model.list, true);
    assert.equal(page.clicks.list, 1);
    assert.deepEqual(chrome.state.local[KEY], { list: true, section: true });
    chrome.state.externalPreference({ section: false, list: false });
    await wait();
    assert.equal(page.model.list, true);
    assert.equal(page.model.section, true);
});

test("following state ignores malformed values and cannot operate on a recycled non-following section", async (t) => {
    const chrome = createChrome({ saved: { list: "true", section: 0 } });
    const page = createPage(t, chrome);
    await wait(60);
    assert.equal(page.clicks.list, 0);
    const nav = page.document.querySelector('nav[aria-label="팔로우"]');
    nav.setAttribute("aria-label", "인기 카테고리");
    userClick(page, "list");
    await wait();
    assert.equal(page.clicks.list, 0);
    assert.equal(chrome.state.writes.length, 0);
});

// Like the site (2026-10-13 public bundle, scaled down): the same 더보기 button stays, each click adds a step of rows,
// and only a fully built list turns it into 접기. refresh() cuts the list back to its length after the first click.
function createSteppedPage(t, chrome, { total = 11, step = 2, collapsed = 5, endless = false, timings } = {}) {
    const dom = new JSDOM(
        '<body><aside id="sidebar"><nav aria-label="팔로우"><div><strong>팔로잉 채널</strong><button type="button" data-kind="section" aria-expanded="true" aria-label="펼쳐짐, 접기">구역</button></div><ul></ul><div><button type="button" data-kind="list" aria-expanded="false" aria-label="더보기">더보기</button></div></nav></aside></body>',
        {
            url: "https://chzzk.naver.com/lives",
            runScripts: "outside-only",
            pretendToBeVisual: true,
            virtualConsole: new VirtualConsole(),
        }
    );
    t.after(() => {
        chrome.state.enable(false);
        dom.window.close();
    });
    dom.window.chrome = chrome;
    timings?.install(dom.window);
    const document = dom.window.document;
    const list = document.querySelector("ul");
    const more = document.querySelector('[data-kind="list"]');
    const page = { document, clicks: 0, rows: () => list.children.length, more };
    let firstLength = null;
    const render = (count) => {
        while (list.children.length > count) list.lastElementChild.remove();
        while (list.children.length < count) {
            const row = document.createElement("li");
            row.innerHTML = `<a href="/live/channel-${list.children.length}">채널</a>`;
            list.append(row);
        }
        const all = !endless && count >= total;
        if (more.getAttribute("aria-expanded") === String(all)) return;
        more.setAttribute("aria-expanded", String(all));
        more.setAttribute("aria-label", all ? "접기" : "더보기");
    };
    more.addEventListener("click", () => {
        page.clicks += 1;
        if (more.getAttribute("aria-expanded") === "true") {
            firstLength = null;
            render(collapsed);
            return;
        }
        render(Math.min(endless ? Infinity : total, list.children.length + step));
        firstLength ??= list.children.length;
    });
    page.refresh = () => render(firstLength ?? collapsed);
    render(collapsed);
    for (const file of ["shared/settings.js", ...dataScripts, "content.js", "features/followingListState.js"]) {
        dom.window.eval(fs.readFileSync(path.join(repo, file), "utf8"));
    }
    document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
    return page;
}

test("a long following list waits at the first page until the native refresh for that step finishes", async (t) => {
    const chrome = createChrome({ saved: { list: true }, deferRead: true });
    const timings = resourceTimings();
    const page = createSteppedPage(t, chrome, { total: 205, step: 50, timings });
    const partyLink = page.document.createElement("a");
    partyLink.href = "/live/party-member";
    page.document.querySelector("li").append(partyLink);
    await until(() => chrome.state.pendingReads.length);
    timings.finish(liveList);
    timings.finish(fullList);
    chrome.state.releaseReads();
    await until(() => page.clicks > 0);
    timings.finish(liveList);
    await wait(85);
    assert.equal(page.rows(), 55, "one native row can contain more than one link");
    page.refresh();
    timings.finish(fullList);
    await until(() => page.rows() === 205);
    assert.equal(page.clicks, 4);
    assert.equal(chrome.state.writes.length, 0);
});

test("a new tab first displays the remembered full list after its native pages have been restored", async (t) => {
    const chrome = createChrome({ saved: { list: true }, deferRead: true });
    const timings = resourceTimings();
    const page = createSteppedPage(t, chrome, { total: 205, step: 50, timings });
    const list = page.document.querySelector("ul");
    // Chrome can hold animation frames until a tab opened in the background becomes visible.
    page.document.defaultView.requestAnimationFrame = () => 1;
    const display = () => page.document.defaultView.getComputedStyle(list).display;
    // Cached native data can arrive before the extension's first options read installs its observer.
    timings.finish(liveList);
    timings.finish(fullList);
    await until(() => chrome.state.pendingReads.length);
    chrome.state.releaseReads();
    await until(() => page.rows() === 55);
    assert.equal(display(), "none", "the partial page must not move the sections below it");
    assert.notEqual(
        page.document.defaultView.getComputedStyle(page.document.querySelector("strong").parentNode).display,
        "none"
    );
    timings.finish(liveList);
    page.refresh();
    timings.finish(fullList);
    await until(() => page.rows() === 205 && display() !== "none");
    assert.equal(page.clicks, 4);
    assert.deepEqual(chrome.state.writes, []);
});

test("following state keeps pressing a kept 더보기 until the whole list is restored, also after a site refresh", async (t) => {
    const chrome = createChrome({ saved: { section: true, list: true } });
    const page = createSteppedPage(t, chrome);
    await until(() => page.more.getAttribute("aria-expanded") === "true");
    assert.equal(page.rows(), 11);
    assert.equal(page.clicks, 3, "one click per step");
    page.refresh();
    assert.equal(page.rows(), 7, "the site's refresh cut the list back");
    await until(() => page.more.getAttribute("aria-expanded") === "true");
    assert.equal(page.rows(), 11);
    assert.equal(page.clicks, 5);
    await wait(80);
    assert.equal(page.clicks, 5);
    assert.equal(chrome.state.writes.length, 0, "restoring does not write new preferences");

    const endless = createSteppedPage(t, createChrome({ saved: { list: true } }), { endless: true });
    await until(() => endless.clicks >= 12);
    await wait(120);
    assert.equal(endless.clicks, 12, "a list that never finishes is pressed a bounded number of times");
});

test("following state resumes a long restore once the click limit runs out, without another list change", async (t) => {
    // The site's shape (2026-10-13 public bundle): 5 rows, 50 more per click, at most 505.
    const shape = { total: 505, step: 50, collapsed: 5 };
    const chrome = createChrome({ saved: { section: true, list: true } });
    const page = createSteppedPage(t, chrome, shape);
    const offChrome = createChrome({ saved: { section: true, list: true } });
    const off = createSteppedPage(t, offChrome, shape);
    await until(() => page.rows() === 505 && off.rows() === 505);
    assert.equal(page.clicks, 10);
    // A refresh right after the restore cuts the list back while the earlier clicks still count.
    page.refresh();
    off.refresh();
    await until(() => page.clicks === 12 && off.clicks === 12);
    await wait(200);
    assert.equal(page.rows(), 155, "the click limit holds the restore for now");
    assert.equal(page.clicks, 12);
    offChrome.state.enable(false);
    await wait(5200);
    await until(() => page.rows() === 505);
    assert.equal(page.more.getAttribute("aria-expanded"), "true");
    assert.equal(page.clicks, 19, "the restore goes on once the limit runs out");
    assert.equal(off.clicks, 12, "turning the feature off cancels the pending restore");
    assert.equal(off.rows(), 155);
    assert.equal(chrome.state.writes.length, 0, "restoring does not write new preferences");
});

test("following state saves only the changed choice over what another tab saved meanwhile", async (t) => {
    const chrome = createChrome({ saved: { section: true, list: true } });
    const first = createPage(t, chrome);
    const second = createPage(t, chrome);
    await until(() => first.model.list && second.model.list);
    userClick(first, "list");
    await until(() => chrome.state.local[KEY]?.list === false);
    assert.deepEqual(chrome.state.local[KEY], { section: true, list: false });
    userClick(second, "section");
    await until(() => chrome.state.local[KEY]?.section === false);
    await wait();
    assert.deepEqual(chrome.state.local[KEY], { section: false, list: false }, "the other tab's list choice is kept");
    assert.equal(first.model.section, true, "an open tab is not changed by the other tab's choice");
});

test("following state keeps both tabs' choices when their saves read the stored value at the same time", async (t) => {
    const chrome = createChrome({ saved: { section: true, list: true }, deferRead: true });
    const locks = createLockManager();
    const first = createPage(t, chrome, { locks });
    const second = createPage(t, chrome, { locks });
    await until(() => {
        chrome.state.releaseReads();
        return first.model.list && second.model.list;
    });
    userClick(first, "list");
    userClick(second, "section");
    await until(() => chrome.state.pendingReads.length > 0);
    await wait();
    // Release every read that is waiting now, as if both tabs read before either saved.
    chrome.state.releaseReads();
    await until(() => {
        chrome.state.releaseReads();
        return chrome.state.writes.length === 2;
    });
    await wait();
    assert.deepEqual(chrome.state.local[KEY], { section: false, list: false }, "neither tab's choice is lost");
    assert.equal(first.model.section, true, "an open tab is not changed by the other tab's choice");
});

test("following state writes nothing when it cannot read the latest stored choices", async (t) => {
    const chrome = createChrome({ saved: { section: true, list: true } });
    const page = createPage(t, chrome);
    await until(() => page.model.list);
    // Another tab folded the list meanwhile, and this tab cannot read that.
    chrome.state.local[KEY] = { section: true, list: false };
    chrome.state.failReads = 1;
    userClick(page, "section");
    await until(() => chrome.state.failReads === 0);
    await wait(80);
    assert.equal(chrome.state.writes.length, 0, "a failed read does not save this tab's older choices");
    assert.deepEqual(chrome.state.local[KEY], { section: true, list: false });

    userClick(page, "section");
    await until(() => chrome.state.writes.length === 1);
    assert.deepEqual(chrome.state.local[KEY], { section: true, list: false }, "the next save merges again");
});
