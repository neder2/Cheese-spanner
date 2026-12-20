const assert = require("node:assert/strict");
const test = require("node:test");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM, VirtualConsole } = require("jsdom");
const { createFakeChrome, waitForCondition } = require("./helpers/extension-page-fixture.js");
const { harness } = require("./helpers/watch-history-background.js");
const manifest = require("../manifest.json");
const read = (file) => readFileSync(path.join(__dirname, "..", file), "utf8");
const channel = "a".repeat(32);
const folderKey = "betterchzzk:following-folders:v1";
const sync = {
    optionsTheme: "dark",
    followingFoldersEnabled: true,
    categoryToolsEnabled: false,
    updateGuideEnabled: false,
    autoQualityEnabled: false,
    [folderKey]: { version: 1, folders: [{ id: "games", name: "게임", channelIds: [channel], collapsed: false }] },
};

// Only platform APIs are supplied. Each classic script runs in its declared order, with no dependency injection.
function page(t, html, url, extension = true) {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (error) => errors.push(error.message));
    // Isolating a failed subscriber must not turn a broken bootstrap into a passing smoke test.
    virtualConsole.on("warn", (message) => {
        if (/기능 설정 적용 실패|팔로잉 폴더 초기화 실패/.test(message)) errors.push(message);
    });
    const dom = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true, virtualConsole });
    const w = dom.window;
    w.fetch = async () => {
        throw new Error("No external requests in bootstrap tests");
    };
    w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    w.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    if (extension) {
        const chrome = createFakeChrome({ sync: structuredClone(sync) });
        chrome.runtime.getURL = (file) => "chrome-extension://cheese-spanner/" + file;
        chrome.runtime.getManifest = () => structuredClone(manifest);
        chrome.runtime.onMessage = { addListener() {}, removeListener() {} };
        w.chrome = chrome;
    }
    const context = dom.getInternalVMContext();
    assert.equal(w.CheeseSpanner, undefined);
    assert.equal(w.CheeseSpannerLegacyIdentifiers, undefined);
    const run = (files) => {
        assert.equal(new Set(files).size, files.length);
        for (const file of files) {
            const tag = Array.from(w.document.scripts).find((script) => script.getAttribute("src") === file);
            if (tag) Object.defineProperty(w.document, "currentScript", { value: tag, configurable: true });
            try {
                vm.runInContext(read(file), context, { filename: file });
            } finally {
                if (tag) delete w.document.currentScript;
            }
        }
    };
    t.after(() => {
        w.dispatchEvent(new w.Event("pagehide"));
        w.close();
        assert.deepEqual(errors, []);
    });
    return { w, run };
}

test("the declared service worker initializes its actual import graph without writing user history", () => {
    const worker = harness({ workerFile: manifest.background.service_worker });
    assert.equal(typeof worker.context.CheeseSpannerFollowingFoldersRecovery.install, "function");
    assert.equal(typeof worker.context.CheeseSpannerWatchHistoryRollback.merge, "function");
    assert.equal(worker.context.CheeseSpanner.utils.watchHistoryStorage.key, "betterChzzkLiveWatchHistory");
    assert.equal(worker.counts().writes, 0);
});

test("actual HTML entries load with independent classic script scopes and preserve existing settings", async (t) => {
    for (const file of new Set([
        manifest.action.default_popup,
        manifest.options_page,
        "history.html",
        "replay-pending.html",
    ])) {
        const { w, run } = page(t, read(file), "chrome-extension://cheese-spanner/" + file);
        const doc = w.document;
        run(Array.from(doc.scripts, (s) => s.getAttribute("src")));
        await waitForCondition(() => doc.documentElement.dataset.theme === "dark");
        if (file === manifest.options_page) {
            await waitForCondition(() => doc.querySelector('[data-option="followingFoldersEnabled"]').checked);
            assert.equal(doc.querySelector('[data-option="categoryToolsEnabled"]').checked, false);
            assert.equal(typeof w.CheeseSpannerSettingsBackup.planImport, "function");
        } else if (file === "history.html") {
            await waitForCondition(() => doc.querySelector("#calendarDays > *"));
            for (const name of ["ranking", "activity", "history"]) {
                const tab = doc.getElementById(name + "ViewTab");
                tab.click();
                assert.equal(tab.getAttribute("aria-selected"), "true");
            }
        }
        assert.deepEqual(w.chrome.testState.sync, sync);
    }
});

test("the complete manifest starts MAIN and isolated scripts separately and mounts a single saved folder", async (t) => {
    const html =
        '<aside id="sidebar"><nav aria-label="팔로우"><header><strong>팔로잉 채널</strong><a href="/following?tab=LIVE">전체보기</a><button aria-label="새로고침"></button></header><ul><li><a href="/live/' +
        channel +
        '"><span class="name_text">알파</span></a></li></ul></nav></aside>';
    for (const entry of manifest.content_scripts) {
        const isolated = entry.world !== "MAIN";
        const { w, run } = page(t, html, "https://chzzk.naver.com/lives", isolated);
        run(entry.js);
        if (!isolated) {
            assert.equal(w.CheeseSpannerLegacyIdentifiers, undefined);
            assert.equal(w.chrome, undefined);
            continue;
        }
        await waitForCondition(() => w.document.querySelector(".bcff-toggle"));
        assert.equal(w.CheeseSpanner.followingFoldersRuntime.ready, true);
        assert.equal(w.document.querySelectorAll(".bcff-toggle").length, 1);
        assert.match(w.document.querySelector(".bcff-name").textContent, /게임/);
        assert.equal(typeof w.CheeseSpanner.categoryToolsFilterSession.read, "function");
        assert.deepEqual(w.chrome.testState.sync, sync);
    }
});
