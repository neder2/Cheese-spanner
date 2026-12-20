const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const source = readFileSync(path.join(root, "shared/followingFoldersRecovery.js"), "utf8");
const siteOrigin = "https://chzzk.naver.com";
const readyTab = { id: 7, url: `${siteOrigin}/lives`, active: true, status: "complete" };

function setup() {
    const listeners = {};
    const requests = [];
    const queries = [];
    const harness = {
        tab: { ...readyTab },
        page: { location: { origin: siteOrigin }, document: { visibilityState: "visible", readyState: "complete" } },
        enabled: true,
        documentId: "original-document",
        frameId: 0,
        attach: async () => [],
    };
    const event = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
    const chrome = {
        runtime: { onInstalled: event("installed") },
        windows: { onFocusChanged: event("focused") },
        tabs: {
            onActivated: event("activated"),
            get: async () => harness.tab,
            query: async (query) => {
                queries.push(query);
                return [harness.tab];
            },
        },
        scripting: {
            executeScript(request) {
                requests.push(request);
                if (request.files) return harness.attach();
                return Promise.resolve([
                    {
                        result: vm.isContext(harness.page)
                            ? vm.runInContext(`(${request.func})()`, harness.page)
                            : vm.runInNewContext(`(${request.func})()`, harness.page),
                        documentId: harness.documentId,
                        frameId: harness.frameId,
                    },
                ]);
            },
        },
        storage: { sync: {} },
    };
    const worker = vm.createContext({
        CheeseSpanner: { utils: { storageGet: async () => ({ followingFoldersEnabled: harness.enabled }) } },
    });
    vm.runInContext(source, worker);
    worker.CheeseSpannerFollowingFoldersRecovery.install(chrome);
    return Object.assign(harness, {
        requests,
        queries,
        activate: () => listeners.activated({ tabId: readyTab.id }),
        focus: (windowId) => listeners.focused(windowId),
        install: (reason) => listeners.installed({ reason }),
    });
}

test("folder recovery targets only an enabled, active, loaded Chzzk tab", async () => {
    const h = setup();
    for (const change of [
        { active: false },
        { discarded: true },
        { status: "loading" },
        { pendingUrl: `${siteOrigin}/following` },
        { url: "https://api.chzzk.naver.com/" },
        { url: "https://chzzk.naver.com.example.org/" },
    ]) {
        h.tab = { ...readyTab, ...change };
        await h.activate();
    }
    h.tab = { ...readyTab };
    h.enabled = false;
    await h.activate();
    await h.focus(-1);
    assert.equal(h.requests.length, 0);
    assert.equal(h.queries.length, 0);
});

test("the document probe rejects a live runtime, a changed origin, and non-top-frame results", async () => {
    const h = setup();
    h.page.CheeseSpanner = { utils: { bindFeatureOptions() {} }, followingFoldersRuntime: { ready: true } };
    await h.activate();
    delete h.page.CheeseSpanner;
    h.page.location.origin = "https://api.chzzk.naver.com";
    await h.activate();
    h.page.location.origin = siteOrigin;
    h.frameId = 1;
    await h.activate();
    assert.equal(h.requests.length, 3);
    assert.ok(h.requests.every((request) => request.func && !request.files));
});

test("recovery loads bundled folder scripts in the probed isolated document", async () => {
    const h = setup();
    await h.activate();
    const [probe, injection] = structuredClone(h.requests.map(({ func: _func, ...request }) => request));
    assert.deepEqual(probe.target, { tabId: readyTab.id, frameIds: [0] });
    assert.deepEqual(injection.target, { tabId: readyTab.id, documentIds: [h.documentId] });
    assert.equal(probe.world, "ISOLATED");
    assert.equal(injection.world, "ISOLATED");

    const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
    const contentScripts = manifest.content_scripts.find((entry) => entry.js.includes("features/followingFolders.js"));
    assert.notEqual(contentScripts.world, "MAIN");
    assert.deepEqual(
        injection.files,
        contentScripts.js.filter((file) => injection.files.includes(file))
    );
    assert.equal(injection.files.at(-1), "features/followingFolders.js");
    assert.deepEqual(
        injection.files.filter((file) => file.startsWith("features/")),
        [
            "features/followingFolders/dragController.js",
            "features/followingFolders/headerView.js",
            "features/followingFolders/menuView.js",
            "features/followingFolders/pickerView.js",
            "features/followingFolders.js",
        ]
    );
});

async function isolatedFolder(t) {
    const { JSDOM } = require("jsdom");
    const { createFakeChrome, waitForCondition } = require("./helpers/extension-page-fixture.js");
    const h = setup();
    await h.activate();
    const injection = h.requests.find((r) => r.files);
    const channel = "a".repeat(32);
    const dom = new JSDOM(
        '<aside id="sidebar"><nav aria-label="팔로우"><header><strong>팔로잉 채널</strong><a href="/following?tab=LIVE">전체보기</a><button aria-label="새로고침"></button></header><ul><li><a href="/live/' +
            channel +
            '"><span class="name_text">알파</span></a></li></ul></nav></aside>',
        { url: readyTab.url, runScripts: "outside-only", pretendToBeVisual: true }
    );
    t.after(() => dom.window.close());
    const sync = {
        followingFoldersEnabled: true,
        "betterchzzk:following-folders:v1": {
            version: 1,
            folders: [{ id: "games", name: "게임", channelIds: [channel], collapsed: false }],
        },
    };
    const chrome = createFakeChrome({ sync: structuredClone(sync) });
    dom.window.chrome = chrome;
    const context = dom.getInternalVMContext();
    const load = (files) => {
        for (const file of files)
            vm.runInContext(readFileSync(path.join(root, file), "utf8"), context, { filename: file });
    };
    const doc = dom.window.document;
    await waitForCondition(() => doc.readyState === "complete");
    h.page = context;
    h.requests.length = 0;
    const reconnect = async () => {
        h.requests.length = 0;
        await h.activate();
        const files = h.requests.find((request) => request.files)?.files;
        if (files) load(files);
        return files;
    };
    return { doc, chrome, sync, context, load, reconnect, files: injection.files, waitForCondition, h };
}
test("recovery scripts alone restore one folder UI in a fresh isolated context without writing sync", async (t) => {
    const { doc, chrome, sync, load, files, waitForCondition } = await isolatedFolder(t);
    load(files);
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    assert.equal(doc.querySelectorAll(".bcff-toggle").length, 1);
    assert.match(doc.querySelector(".bcff-name").textContent, /게임/);
    assert.deepEqual(chrome.testState.sync, sync);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});

test("overlapping foreground events share an attempt and a navigation failure can recover on the next activation", async () => {
    const h = setup();
    let failAttachment;
    h.attach = () => new Promise((_, reject) => (failAttachment = reject));
    const activation = h.activate();
    await h.focus(4);
    await h.install("update");
    assert.equal(h.requests.length, 2);
    assert.deepEqual(structuredClone(h.queries), [
        { windowId: 4, active: true, url: `${siteOrigin}/*` },
        { lastFocusedWindow: true, active: true, url: `${siteOrigin}/*` },
    ]);
    failAttachment(new Error("No document with id original-document"));
    await activation;

    h.documentId = "returning-document";
    h.attach = async () => [];
    await h.activate();
    assert.equal(h.requests.length, 4);
    assert.equal(h.requests.at(-1).target.documentIds[0], "returning-document");
});

test("a failed folder factory is repaired without reinstalling the content runtime, duplicating listeners or changing data", async (t) => {
    const { doc, chrome, sync, context, load, reconnect, files, waitForCondition } = await isolatedFolder(t);
    const entry = files.at(-1);
    load(files.slice(0, -1).filter((file) => !file.endsWith("/pickerView.js")));
    const utils = context.CheeseSpanner.utils,
        settings = context.CheeseSpannerSettings;
    assert.throws(() => load([entry]), /createFollowingFoldersPickerView/);
    assert.equal(doc.querySelector(".bcff-toggle"), null);
    const repair = await reconnect();
    assert.ok(repair);
    assert.deepEqual(Array.from(repair), Array.from(files.slice(files.indexOf("shared/followingFolders.js"))));
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    const button = doc.querySelector(".bcff-toggle");
    const watchers = chrome.testState.storageChangeListeners.length;
    assert.equal(context.CheeseSpanner.utils, utils);
    assert.equal(context.CheeseSpannerSettings, settings);
    assert.equal(await reconnect(), undefined);
    load(repair);
    assert.equal(doc.querySelector(".bcff-toggle"), button);
    assert.equal(chrome.testState.storageChangeListeners.length, watchers);
    assert.deepEqual(chrome.testState.sync, sync);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});
test("a failed first options read can resume on activation with no duplicate reads while pending", async (t) => {
    const { doc, chrome, context, load, reconnect, files, waitForCondition } = await isolatedFolder(t);
    const get = chrome.storage.sync.get;
    const reads = [];
    chrome.storage.sync.get = (keys, done) => {
        if (Array.isArray(keys) && keys.includes("followingFoldersEnabled")) reads.push(done);
        else get(keys, done);
    };
    load(files);
    assert.equal(reads.length, 1);
    assert.equal(await reconnect(), undefined);
    assert.equal(reads.length, 1);
    chrome.runtime.lastError = { message: "read failed" };
    reads[0]({});
    delete chrome.runtime.lastError;
    assert.equal(doc.querySelector(".bcff-toggle"), null);
    assert.equal(await reconnect(), undefined);
    assert.equal(reads.length, 2);
    assert.equal(await reconnect(), undefined);
    assert.equal(reads.length, 2);
    reads[1](chrome.testState.sync);
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    assert.equal(context.CheeseSpanner.followingFoldersRuntime.ready, true);
    assert.equal(await reconnect(), undefined);
    assert.equal(reads.length, 2);
});
test("a failure after installing folder listeners cleans up before a new attempt", async (t) => {
    const { doc, chrome, sync, context, load, reconnect, files, waitForCondition } = await isolatedFolder(t);
    load(files.slice(0, -1));
    await new Promise((resolve) => context.CheeseSpannerSettings.getOptions(resolve));
    const warnings = [];
    context.console.warn = (message) => warnings.push(message);
    const original = context.CheeseSpanner.utils.createMutationObserverSync;
    context.CheeseSpanner.utils.createMutationObserverSync = () => {
        throw new Error("fixture mount failure");
    };
    load([files.at(-1)]);
    assert.equal(context.CheeseSpanner.followingFoldersRuntime, undefined);
    assert.equal(doc.querySelector("#cheese-spanner-following-folders-style"), null);
    assert.deepEqual(warnings, ["[Cheese Spanner] 팔로잉 폴더 초기화 실패"]);
    context.CheeseSpanner.utils.createMutationObserverSync = original;
    await reconnect();
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    assert.equal(doc.querySelectorAll(".bcff-toggle").length, 1);
    assert.deepEqual(chrome.testState.sync, sync);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});

test("recovery repairs a missing selector dependency without resetting options or shared caches", async (t) => {
    const { doc, context, load, reconnect, files, waitForCondition } = await isolatedFolder(t);
    load(files.slice(0, -1).filter((file) => file !== "shared/selectors.js"));
    const utils = context.CheeseSpanner.utils,
        settings = context.CheeseSpannerSettings;
    const selected = await reconnect();
    assert.ok(selected.includes("shared/selectors.js"));
    assert.ok(!selected.includes("content.js"));
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    assert.equal(context.CheeseSpanner.utils, utils);
    assert.equal(context.CheeseSpannerSettings, settings);
});
test("only the first failed folder read is retried, and a later OFF wins over a delayed result", async (t) => {
    const { doc, chrome, sync, context, load, reconnect, files, waitForCondition } = await isolatedFolder(t);
    const key = "betterchzzk:following-folders:v1";
    const reads = [],
        get = chrome.storage.sync.get;
    chrome.storage.sync.get = (keys, done) => (keys === key ? reads.push(done) : get(keys, done));
    load(files);
    await waitForCondition(() => reads.length === 1);
    chrome.runtime.lastError = { message: "fixture read error" };
    reads[0]({});
    delete chrome.runtime.lastError;
    await new Promise(setImmediate);
    assert.equal(context.CheeseSpanner.followingFoldersRuntime.ready, false);
    assert.equal(await reconnect(), undefined);
    assert.equal(reads.length, 2);
    assert.equal(await reconnect(), undefined);
    assert.equal(reads.length, 2);
    const toggle = (value) => {
        for (const listener of [...chrome.testState.storageChangeListeners])
            listener({ followingFoldersEnabled: { newValue: value } }, "sync");
    };
    toggle(false);
    reads[1](sync);
    await new Promise(setImmediate);
    assert.equal(doc.querySelector(".bcff-toggle"), null);
    toggle(true);
    assert.equal(reads.length, 3);
    reads[2](sync);
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    assert.equal(context.CheeseSpanner.followingFoldersRuntime.ready, true);
    assert.deepEqual(chrome.testState.sync, sync);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});
test("retired callbacks cannot revive a disconnected folder instance", async (t) => {
    const { doc, chrome, sync, context, load, files } = await isolatedFolder(t);
    let release;
    chrome.storage.sync.get = (_keys, callback) => {
        release = callback;
    };
    load(files);
    delete chrome.runtime.id;
    doc.dispatchEvent(new context.Event("cheese-spanner:following-folders:retire"));
    release(sync);
    await new Promise(setImmediate);
    assert.equal(context.CheeseSpanner.followingFoldersRuntime, undefined);
    assert.equal(doc.querySelector("#cheese-spanner-following-folders-style"), null);
    assert.equal(doc.querySelector(".bcff-toggle"), null);
    assert.deepEqual(chrome.testState.sync, sync);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});

test("a failed synchronous options read does not leave the next activation stuck in loading", async (t) => {
    const { doc, chrome, sync, context, load, reconnect, files, waitForCondition } = await isolatedFolder(t);
    const get = chrome.storage.sync.get;
    chrome.storage.sync.get = () => {
        throw new Error("fixture rejected read");
    };
    assert.throws(() => load(files), /fixture rejected read/);
    assert.equal(context.CheeseSpanner.followingFoldersRuntime, undefined);
    chrome.storage.sync.get = get;
    await reconnect();
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    assert.equal(doc.querySelectorAll(".bcff-toggle").length, 1);
    assert.deepEqual(chrome.testState.sync, sync);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});
test("a handoff blocked by an older live style resumes only after its owner has released it", async (t) => {
    const { doc, chrome, sync, context, load, reconnect, files, waitForCondition } = await isolatedFolder(t);
    const prior = doc.createElement("style");
    prior.id = "cheese-spanner-following-folders-style";
    doc.head.append(prior);
    let retireRequests = 0;
    doc.addEventListener("cheese-spanner:following-folders:retire", () => retireRequests++);
    load(files);
    await waitForCondition(() => retireRequests === 1);
    assert.equal(doc.querySelector(".bcff-toggle"), null);
    assert.equal(await reconnect(), undefined);
    assert.equal(retireRequests, 1);
    assert.equal(prior.isConnected, true);
    prior.remove();
    assert.equal(await reconnect(), undefined);
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    assert.equal(context.CheeseSpanner.followingFoldersRuntime.ready, true);
    assert.deepEqual(chrome.testState.sync, sync);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});
test("activation preserves invalid data and never silently resets it or sends a command", async (t) => {
    const { doc, chrome, context, load, reconnect, files, waitForCondition } = await isolatedFolder(t);
    const key = "betterchzzk:following-folders:v1";
    const invalid = { version: 999, folders: [{ name: "unreadable" }] };
    chrome.testState.sync[key] = structuredClone(invalid);
    const get = chrome.storage.sync.get;
    let reads = 0;
    chrome.storage.sync.get = (keys, callback) => {
        if (keys === key) reads++;
        get(keys, callback);
    };
    load(files);
    await waitForCondition(() => context.CheeseSpanner.followingFoldersRuntime.ready);
    for (let i = 0; i < 4; i++) assert.equal(await reconnect(), undefined);
    assert.equal(reads, 1);
    assert.equal(doc.querySelector(".bcff-toggle"), null);
    assert.deepEqual(chrome.testState.sync[key], invalid);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});

test("a failing sibling cannot prevent folders from mounting or turning off", async (t) => {
    const { chrome, context, load, files, doc, waitForCondition } = await isolatedFolder(t);
    const warnings = [];
    context.console.warn = (...args) => warnings.push(args);
    load(files.slice(0, -1));
    let release;
    const original = chrome.storage.sync.get;
    chrome.storage.sync.get = (keys, cb) => (Array.isArray(keys) ? (release = cb) : original(keys, cb));
    const bind = context.CheeseSpanner.utils.bindFeatureOptions;
    const stop = bind(() => {
        throw new Error("sibling fixture");
    });
    let retiredCalls = 0;
    const cancel = bind(() => retiredCalls++);
    cancel();
    load([files.at(-1)]);
    release(chrome.testState.sync);
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    for (const listener of [...chrome.testState.storageChangeListeners])
        listener({ followingFoldersEnabled: { newValue: false } }, "sync");
    assert.equal(doc.querySelector(".bcff-toggle"), null);
    assert.equal(warnings.length, 2);
    assert.equal(retiredCalls, 0);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
    stop();
});

test("foreground recovery can deliver a missed loaded snapshot once without a second read or subscription", async (t) => {
    const { chrome, context, doc, load, files, reconnect, waitForCondition } = await isolatedFolder(t);
    load(files.slice(0, -1));
    const settings = context.CheeseSpannerSettings;
    await new Promise((done) => settings.getOptions(done));
    const original = settings.getOptions;
    settings.getOptions = () => {};
    load([files.at(-1)]);
    settings.getOptions = original;
    let optionReads = 0;
    const get = chrome.storage.sync.get;
    chrome.storage.sync.get = (keys, cb) => {
        if (Array.isArray(keys)) optionReads++;
        get(keys, cb);
    };
    assert.equal(context.CheeseSpanner.followingFoldersRuntime.ready, false);
    assert.equal(await reconnect(), undefined);
    await waitForCondition(() => doc.querySelector(".bcff-toggle"));
    const count = chrome.testState.storageChangeListeners.length;
    const button = doc.querySelector(".bcff-toggle");
    assert.equal(await reconnect(), undefined);
    assert.equal(doc.querySelector(".bcff-toggle"), button);
    assert.equal(chrome.testState.storageChangeListeners.length, count);
    assert.equal(optionReads, 0);
    assert.deepEqual(chrome.testState.runtimeMessages, []);
});
