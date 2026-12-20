const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

function createFixture(t) {
    const dom = new JSDOM(
        '<body><nav id="tabs"><button>라이브</button><button>동영상</button><button>클립</button></nav><main id="grid"><article id="card" data-bcgt-card="1" data-bcgt-card-id="channel-a"><a href="/live/channel-a">Alpha</a></article><article id="card-b"><a href="/live/channel-b">Beta</a></article></main></body>',
        { url: "https://chzzk.naver.com/category/game/test/lives", runScripts: "outside-only", pretendToBeVisual: true }
    );
    t.after(() => dom.window.close());
    const { window } = dom;
    window.chrome = { runtime: { id: "test-extension" } };
    function rect(element, left, top, width, height) {
        element.getBoundingClientRect = () => ({
            x: left,
            y: top,
            left,
            top,
            width,
            height,
            right: left + width,
            bottom: top + height,
        });
    }
    rect(window.document.getElementById("tabs"), 16, 20, 360, 40);
    window.document
        .querySelectorAll("#tabs button")
        .forEach((button, index) => rect(button, 24 + index * 80, 24, 70, 32));
    rect(window.document.getElementById("grid"), 16, 100, 760, 560);
    window.document.querySelectorAll("article").forEach((card, index) => {
        rect(card, 24 + index * 340, 120, 320, 180);
        rect(card.querySelector("a"), 24 + index * 340, 120, 320, 180);
    });
    const requests = [];
    let scheduledApplies = 0;
    const timers = new Map();
    let timerId = 0;
    let now = Date.now();
    window.Date.now = () => now;
    let observerConfig;
    let disconnected = false;
    const load = (file) => window.eval(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
    load("shared/settings.js");
    for (const file of dataScripts) load(file);
    load("content.js");
    load("shared/categoryExclusions.js");
    window.setTimeout = (callback) => {
        const id = ++timerId;
        timers.set(id, callback);
        return id;
    };
    window.clearTimeout = (id) => timers.delete(id);
    Object.assign(window.CheeseSpanner.utils, {
        bindFeatureOptions() {},
        createMutationObserverSync: (config) => {
            observerConfig = config;
            disconnected = false;
            return {
                disconnect() {
                    disconnected = true;
                },
            };
        },
        createThrottledDomSync: () => () => scheduledApplies++,
        fetchJson(url, options) {
            return new Promise((resolve, reject) => requests.push({ url, ...options, resolve, reject }));
        },
        normSpace: window.CheeseSpanner.utils.compactSpaces,
        injectStyleOnce() {},
        sleep: async () => {},
        onReady() {},
        startPageChangeDetection: () => () => {},
        setLoadingReason(reasons, on, reason, apply) {
            if (on) reasons.add(reason);
            else reasons.delete(reason);
            apply();
        },
    });
    for (const module of [
        "filterModel",
        "repository",
        "searchController",
        "filterSession",
        "cardReader",
        "exclusionController",
        "exclusionView",
        "filterView",
    ]) {
        load(`features/categoryTools/${module}.js`);
    }
    const source = fs.readFileSync(path.join(__dirname, "../features/categoryTools.js"), "utf8");
    const end = source.lastIndexOf("})();");
    assert.ok(end >= 0);
    window.eval(`${source.slice(0, end)}
        globalThis.categoryLifecycle = {
            buildCard: buildInjectedCard,
            mountCount: () => {
                history.replaceState({}, "", "/lives");
                applyOptions(CheeseSpannerSettings.normalizeOptions({ globalLiveCountEnabled: true }));
                if (!document.getElementById(BAR_ID)) document.body.appendChild(buildToolbar());
                syncGlobalLiveCount({ scope: "global-lives", tab: "lives" });
            },
            setFollowerMinimum: (min) =>
                setFilterState("followers", CheeseSpanner.categoryToolsFilterModel.filterStateFromRange(min, 0)),
            remember: (card) => rememberFollowerRefreshRows(getRoute(), [{
                entry: { card, id: "channel-a", domText: "Alpha" },
                meta: { channelId: "channel-a", views: 10 }
            }]),
            refresh: refreshFollowerHydrationRows,
            search: (query) => { mountToolbar(getRoute()); currentQuery = query; },
            scroll: handleAutoLoadScroll,
            apply: applyTools,
            applyScheduled: runApply,
            disable: () => applyOptions(CheeseSpannerSettings.normalizeOptions({ categoryToolsEnabled: false })),
            pageChange: handlePageChange,
            options: (options) => applyOptions(CheeseSpannerSettings.normalizeOptions(options))
        };
        ${source.slice(end)}`);
    const card = window.document.getElementById("card");
    window.categoryLifecycle.setFollowerMinimum(1000);
    window.categoryLifecycle.remember(card);
    return {
        dom,
        card,
        requests,
        timers,
        hooks: window.categoryLifecycle,
        scheduledApplies: () => scheduledApplies,
        advance: (ms) => {
            now += ms;
        },
        disconnected: () => disconnected,
        mutation(record) {
            observerConfig.onMutations([record]);
            if (!observerConfig.shouldIgnoreMutations([record]) && observerConfig.shouldSchedule())
                observerConfig.schedule();
        },
    };
}

const globalRow = (id, concurrentUserCount = 10) => ({
    liveId: id,
    concurrentUserCount,
    channel: { channelId: `channel-${id}` },
});
const globalPage = (data, next = null) => ({ content: { data, page: { next } } });
const countOnly = { categoryToolsEnabled: false, globalLiveCountEnabled: true };
async function settle() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}

test("supplemental live thumbnails share the last successful list refresh across rebuilds only on global lives", (t) => {
    const { dom, hooks, advance } = createFixture(t);
    const { window } = dom;
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.options({ categoryToolsFollowerBadgesEnabled: false, categoryToolsLiveElapsedEnabled: false });
    const template = window.document.createElement("article");
    template.innerHTML = '<a href="/live/channel-a"><img width="320" height="180"></a>';
    const base =
        "https://livecloud-thumb.akamaized.net/chzzk/livecloud/KR/stream/1/live/2/record/3/thumbnail/image_720.jpg";
    const image = (thumb = base, scope = "global-lives") =>
        hooks.buildCard({ scope, tab: "lives" }, template, { id: "channel-b", thumb }).querySelector("img").src;
    const refresh = () => window.dispatchEvent(new window.Event("cheese-spanner:live-list-refreshed"));
    assert.equal(image(), base);
    refresh();
    const first = window.Date.now();
    advance(5000);
    assert.equal(image(base.replace("720", "{type}")), base + "?date=" + first);
    assert.equal(image(base + "?date=" + (first - 5)), base + "?date=" + first);
    assert.equal(image(base + "?date=" + (first + 5)), base + "?date=" + (first + 5));
    assert.equal(image(base + "?date=unknown"), base + "?date=unknown");
    assert.equal(image(base, "category"), base);
    for (const other of [
        base.replace("/thumbnail/", "/blind/"),
        base.replace("livecloud-thumb.akamaized.net", "img.pstatic.net"),
    ]) {
        assert.equal(image(other), other);
    }
    refresh();
    assert.equal(image(), base + "?date=" + window.Date.now());
    hooks.disable();
});

test("global search without count never walks extra pages solely for the aggregate", async (t) => {
    const { dom, hooks, requests } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.options({ categoryToolsFollowerBadgesEnabled: false, categoryToolsLiveElapsedEnabled: false });
    const applying = hooks.apply();
    assert.equal(dom.window.document.querySelector(".bcgt-live-count"), null);
    requests[0].resolve(
        globalPage(
            [
                { ...globalRow(1), channel: { channelId: "channel-a" } },
                { ...globalRow(2), channel: { channelId: "channel-b" } },
            ],
            { liveId: 2, concurrentUserCount: 10 }
        )
    );
    await applying;
    await settle();
    assert.equal(requests.length, 1);
    assert.ok(dom.window.document.querySelector('input[type="search"]'));
    hooks.disable();
});

test("turning search off keeps an in-flight global count and removes all search UI", async (t) => {
    const { dom, hooks, requests } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.options({ globalLiveCountEnabled: true });
    const applying = hooks.apply();
    assert.equal(requests.length, 1);
    hooks.options(countOnly);
    await hooks.apply();
    assert.equal(requests[0].signal.aborted, false);
    assert.equal(
        dom.window.document.querySelector("input, .bcgt-filter, .bcgt-status, #cheese-spanner-category-filter-menu"),
        null
    );
    requests[0].resolve(globalPage([globalRow(1, 25)]));
    await applying;
    await settle();
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /시청자 합계 25명/);
    assert.equal(requests.length, 1);
    hooks.disable();
});

test("scheduled search teardown preserves visible count progress before the shared response arrives", async (t) => {
    const { dom, hooks, requests } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.options({ globalLiveCountEnabled: true });
    const applying = hooks.applyScheduled();
    assert.equal(requests.length, 1);
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /집계 중/);
    hooks.options(countOnly);
    await hooks.applyScheduled();
    assert.equal(requests[0].signal.aborted, false);
    const label = dom.window.document.querySelector(".bcgt-live-count");
    assert.ok(label, "count progress stays visible while the previous search is still awaiting the shared response");
    assert.match(label.textContent, /집계 중/);
    assert.equal(dom.window.document.querySelector("input, .bcgt-filter, .bcgt-status"), null);
    assert.equal(requests.length, 1);
    requests[0].resolve(globalPage([globalRow(1, 25)]));
    await applying;
    await settle();
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /시청자 합계 25명/);
    assert.equal(dom.window.document.querySelectorAll(".bcgt-live-count").length, 1);
    assert.equal(requests.length, 1);
    hooks.disable();
});

test("turning count off preserves an in-flight search without another aggregate page", async (t) => {
    const { dom, hooks, requests } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    const searchOptions = { categoryToolsFollowerBadgesEnabled: false, categoryToolsLiveElapsedEnabled: false };
    hooks.options({ ...searchOptions, globalLiveCountEnabled: true });
    const applying = hooks.apply();
    hooks.options(searchOptions);
    assert.equal(requests[0].signal.aborted, false);
    assert.equal(dom.window.document.querySelector(".bcgt-live-count"), null);
    requests[0].resolve(
        globalPage(
            [
                { ...globalRow(1), channel: { channelId: "channel-a" } },
                { ...globalRow(2), channel: { channelId: "channel-b" } },
            ],
            { liveId: 2, concurrentUserCount: 10 }
        )
    );
    await applying;
    await settle();
    assert.equal(requests.length, 1);
    assert.ok(dom.window.document.querySelector('input[type="search"]'));
    hooks.disable();
});

test("rapid count toggles and same-route return ignore stale responses", async (t) => {
    const { dom, hooks, requests, timers, disconnected } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.options(countOnly);
    await hooks.apply();
    hooks.disable();
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(disconnected(), true);
    hooks.options(countOnly);
    await hooks.apply();
    requests[0].resolve(globalPage([globalRow(1, 999)]));
    await settle();
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /집계 중/);
    dom.reconfigure({ url: "https://chzzk.naver.com/category/game/test/lives" });
    hooks.pageChange();
    await hooks.apply();
    assert.equal(requests[1].signal.aborted, true);
    assert.equal(dom.window.document.querySelector(".bcgt-live-count"), null);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.pageChange();
    await hooks.apply();
    requests[1].resolve(globalPage([globalRow(2, 888)]));
    requests[2].resolve(globalPage([]));
    await settle();
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /시청자 합계 0명/);
    hooks.disable();
    assert.equal(timers.size, 0);
});

test("count failure retries on toggling and completed cache expires only when started again", async (t) => {
    const { dom, hooks, requests, advance, timers } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.options(countOnly);
    await hooks.apply();
    requests[0].reject(new Error("offline"));
    await settle();
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /집계 실패/);
    assert.equal(timers.size, 0, "count failures do not schedule search retries");
    hooks.disable();
    hooks.options(countOnly);
    await hooks.apply();
    requests[1].resolve(globalPage([globalRow(1, 10)]));
    await settle();
    hooks.disable();
    hooks.options(countOnly);
    await hooks.apply();
    await settle();
    assert.equal(requests.length, 2);
    advance(5 * 60 * 1000);
    await hooks.apply();
    assert.equal(requests.length, 2, "visible counts do not refresh periodically");
    hooks.disable();
    hooks.options(countOnly);
    await hooks.apply();
    assert.equal(requests.length, 3);
    requests[2].resolve(globalPage([globalRow(2, 20)]));
    await settle();
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /시청자 합계 20명/);
    hooks.disable();
});

test("count-only never starts on category, video, clip or player routes", async (t) => {
    const { dom, hooks, requests } = createFixture(t);
    hooks.options(countOnly);
    for (const pathname of [
        "/category/game/test/lives",
        "/category/game/test/videos",
        "/category/game/test/clips",
        "/live/channel-a",
        "/video/1",
        "/videos",
    ]) {
        dom.reconfigure({ url: `https://chzzk.naver.com${pathname}` });
        hooks.pageChange();
        await hooks.apply();
        assert.equal(dom.window.document.querySelector("#cheese-spanner-category-tools"), null);
    }
    assert.equal(requests.length, 0);
    hooks.disable();
});

test("category context loss cancels pending list work and keeps the old page retired", async (t) => {
    const { dom, hooks, mutation, disconnected, requests } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.options(countOnly);
    const applying = hooks.apply();
    assert.equal(requests.length, 1);
    delete dom.window.chrome.runtime.id;
    const target = dom.window.document.getElementById("grid");
    mutation({ type: "childList", target, addedNodes: [], removedNodes: [] });
    assert.equal(disconnected(), true);
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve(globalPage([globalRow(1, 30)]));
    await applying;
    await settle();
    hooks.options(countOnly);
    hooks.pageChange();
    assert.equal(disconnected(), true);
    assert.equal(dom.window.document.querySelector(".bcgt-live-count"), null);
    assert.equal(requests.length, 1);
});

test("the listing observer skips chat rows after leaving a category for a live broadcast", (t) => {
    const { dom, hooks, mutation, scheduledApplies } = createFixture(t);
    hooks.options({ categoryToolsEnabled: true });
    dom.reconfigure({ url: "https://chzzk.naver.com/live/" + "a".repeat(32) });
    hooks.pageChange();
    const log = dom.window.document.createElement("aside");
    dom.window.document.body.append(log);
    const closest = t.mock.method(log, "closest");
    const before = scheduledApplies();
    mutation({
        type: "childList",
        target: log,
        addedNodes: [dom.window.document.createElement("div")],
        removedNodes: [],
    });
    assert.equal(closest.mock.callCount(), 0);
    assert.equal(scheduledApplies(), before);
});

test("observer restores a removed count bar once without restarting its request", async (t) => {
    const { dom, hooks, requests, mutation, scheduledApplies } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.pageChange();
    hooks.options(countOnly);
    await hooks.apply();
    const bar = dom.window.document.getElementById("cheese-spanner-category-tools");
    const host = bar.parentElement;
    bar.remove();
    const before = scheduledApplies();
    mutation({ type: "childList", target: host, removedNodes: [bar], addedNodes: [] });
    assert.equal(scheduledApplies(), before + 1);
    await hooks.apply();
    const current = dom.window.document.getElementById("cheese-spanner-category-tools");
    mutation({ type: "childList", target: host, removedNodes: [], addedNodes: [current] });
    assert.equal(scheduledApplies(), before + 1, "our insertion does not schedule another restoration");
    assert.equal(requests.length, 1);
    requests[0].resolve(globalPage([]));
    await settle();
    assert.equal(dom.window.document.querySelectorAll(".bcgt-live-count").length, 1);
    hooks.disable();
});

test("filter keyboard dismissal preserves values and returns focus to its trigger", (t) => {
    const { dom, hooks } = createFixture(t);
    hooks.search("");
    const { document, KeyboardEvent, Event } = dom.window;
    const trigger = document.querySelector(".bcgt-filter");
    trigger.click();
    const panel = document.getElementById(trigger.getAttribute("aria-controls"));
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.ok(panel.contains(document.activeElement));
    assert.equal(panel.getAttribute("role"), "group");
    const input = panel.querySelector('[data-filter-min-input="followers"]');
    assert.equal(input.getAttribute("aria-label"), "최소 팔로워 수");
    input.value = "2500";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(panel.getAttribute("data-open"), "0");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, trigger);
    trigger.click();
    assert.equal(input.value, "2500", "closing filters must not erase the entered range");
    hooks.disable();
});

test("global count alone mounts no search controls, card badges or tag-search hiding", async (t) => {
    const { dom, requests, timers, hooks } = createFixture(t);
    dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
    hooks.options({ categoryToolsEnabled: false, globalLiveCountEnabled: true });
    await hooks.apply();
    const { document } = dom.window;
    assert.equal(requests.length, 1);
    assert.ok(document.querySelector(".bcgt-live-count"));
    assert.equal(document.querySelector('input[type="search"], .bcgt-filter, .bcgt-status'), null);
    assert.equal(
        document.querySelector('[data-bcgt-hide="1"], [data-bcgt-follower-badge="1"], [data-bcgt-live-elapsed="1"]'),
        null
    );
    requests[0].resolve({ content: { data: [], page: { next: null } } });
    for (let i = 0; i < 40; i++) await Promise.resolve();
    assert.match(document.querySelector(".bcgt-live-count").textContent, /방송 0개 · 시청자 합계 0명/);
    assert.equal(requests.length, 1);
    hooks.disable();
    assert.equal(document.querySelector(".bcgt-live-count"), null);
    assert.equal(timers.size, 0);
});

test("category search displays matching cards while follower badges are still loading", async (t) => {
    const { dom, card, requests, hooks } = createFixture(t);
    hooks.search("Alpha");
    const applying = hooks.apply();
    requests[0].resolve({
        content: {
            data: [
                { liveTitle: "Alpha", channel: { channelId: "channel-a", channelName: "Alpha" } },
                { liveTitle: "Beta", channel: { channelId: "channel-b", channelName: "Beta" } },
            ],
            page: { next: null },
        },
    });
    let applied = false;
    void applying.then(() => {
        applied = true;
    });
    for (let i = 0; i < 40; i++) await Promise.resolve();
    assert.equal(applied, true, "display must not wait for a badge response");
    assert.equal(card.hasAttribute("data-bcgt-hide"), false);
    assert.equal(dom.window.document.getElementById("card-b").getAttribute("data-bcgt-hide"), "1");
    assert.equal(requests.length, 2, "only the matching visible channel needs a follower badge");
    hooks.disable();
    requests[1].resolve({ content: { followerCount: 100 } });
    await applying;
});

test("category scrolling with elapsed badges enabled does not schedule a full list apply", async (t) => {
    const env = createFixture(t);
    env.hooks.setFollowerMinimum(0);
    Object.defineProperty(env.dom.window.performance, "now", { value: () => 10000 });
    const before = env.scheduledApplies();
    env.hooks.scroll();
    assert.equal(env.scheduledApplies(), before, "scroll should only refresh remembered rows");
    env.hooks.disable();
    for (const request of env.requests) request.resolve({ content: { followerCount: 100 } });
});

test("category follower lookup failures are distinguished from an empty search result", async (t) => {
    const { dom, requests, hooks } = createFixture(t);
    hooks.search("");
    hooks.setFollowerMinimum(1);
    const applying = hooks.apply();
    requests[0].resolve({
        content: {
            data: [
                { liveTitle: "Alpha", channel: { channelId: "channel-a" } },
                { liveTitle: "Beta", channel: { channelId: "channel-b" } },
            ],
            page: { next: null },
        },
    });
    await applying;
    assert.match(dom.window.document.querySelector('[data-bcgt-empty="1"]').textContent, /조건에 맞는 방송 확인 중/);
    requests[1].resolve({ content: {} });
    requests[2].resolve({ content: {} });
    for (let i = 0; i < 40; i++) await Promise.resolve();
    await hooks.apply();
    assert.equal(dom.window.document.querySelector('[data-bcgt-empty="1"]').textContent, "팔로워 정보 확인 실패.");
    assert.equal(requests.length, 3, "failed lookups retain the existing retry cooldown");
    hooks.disable();
});

test("category keeps one trailing scroll check and cancels it when disabled", async (t) => {
    const env = createFixture(t);
    env.hooks.setFollowerMinimum(0);
    let now = 10000;
    Object.defineProperty(env.dom.window.performance, "now", { value: () => now });
    env.hooks.scroll();
    now += 100;
    env.hooks.scroll();
    env.hooks.scroll();
    assert.equal(env.timers.size, 1, "the end of a scroll burst must not be dropped");
    env.hooks.disable();
    assert.equal(env.timers.size, 0);
    for (const request of env.requests) request.resolve({ content: { followerCount: 100 } });
});

test("global count label survives toolbar remount without duplicate requests and cleans up on disable", async (t) => {
    const { dom, requests, hooks } = createFixture(t);
    hooks.mountCount();
    hooks.mountCount();
    assert.equal(requests.length, 1);
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /집계 중/);
    requests[0].resolve({ content: { data: [], page: { next: null } } });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /방송 0개/);
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /시청자 합계 0명/);
    dom.window.document.getElementById("cheese-spanner-category-tools").remove();
    hooks.mountCount();
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /방송 0개/);
    assert.match(dom.window.document.querySelector(".bcgt-live-count").textContent, /시청자 합계 0명/);
    assert.equal(requests.length, 1);
    hooks.disable();
    assert.equal(dom.window.document.querySelector(".bcgt-live-count"), null);
});

test("global count label displays the viewer total with its threshold and counting scope", async (t) => {
    const { dom, requests, hooks } = createFixture(t);
    hooks.mountCount();
    requests[0].resolve({
        content: {
            data: [
                { liveId: 1, concurrentUserCount: 12345, channel: { channelId: "a" } },
                { liveId: 2, concurrentUserCount: 10, channel: { channelId: "b" } },
                { liveId: 3, concurrentUserCount: 9, channel: { channelId: "c" } },
            ],
            page: { next: null },
        },
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const label = dom.window.document.querySelector(".bcgt-live-count");
    assert.equal(label.textContent, "시청자 10명 이상 · 방송 2개 · 시청자 합계 12,355명");
    assert.match(label.title, /중복 시청자 포함/);
    assert.equal(requests.length, 1);
    hooks.disable();
});

test("global count cancellation cannot restore its label after disable", async (t) => {
    const { dom, requests, hooks } = createFixture(t);
    hooks.mountCount();
    hooks.disable();
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve({ content: { data: [], page: { next: null } } });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(dom.window.document.querySelector(".bcgt-live-count"), null);
});

test("category follower refresh applies the count to the same card identity", async (t) => {
    const { card, requests, hooks } = createFixture(t);
    const pending = hooks.refresh();
    assert.equal(requests.length, 1);
    requests[0].resolve({ content: { followerCount: 500 } });
    await pending;
    assert.equal(card.getAttribute("data-bcgt-hide"), "1");
});

test("category follower refresh does not apply an old channel count after React reuses the card", async (t) => {
    const { card, requests, hooks } = createFixture(t);
    const pending = hooks.refresh();
    card.querySelector("a").setAttribute("href", "/live/channel-b");
    card.querySelector("a").textContent = "Beta";
    requests[0].resolve({ content: { followerCount: 500 } });
    await pending;
    assert.equal(card.hasAttribute("data-bcgt-hide"), false);
    assert.equal(requests.length, 1);
});

test("category follower refresh ignores a detached card after the list remounts", async (t) => {
    const { dom, card, requests, hooks } = createFixture(t);
    const pending = hooks.refresh();
    const replacement = card.cloneNode(true);
    card.replaceWith(replacement);
    requests[0].resolve({ content: { followerCount: 500 } });
    await pending;
    assert.equal(card.hasAttribute("data-bcgt-hide"), false);
    assert.equal(dom.window.document.getElementById("card"), replacement);
    assert.equal(replacement.hasAttribute("data-bcgt-hide"), false);
});

test("category option disable aborts follower work and prevents delayed DOM or timer updates", async (t) => {
    const { card, requests, timers, hooks } = createFixture(t);
    const pending = hooks.refresh();
    hooks.disable();
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve({ content: { followerCount: 500 } });
    await pending;
    assert.equal(card.hasAttribute("data-bcgt-card"), false);
    assert.equal(card.hasAttribute("data-bcgt-hide"), false);
    assert.equal(timers.size, 0);
});

test("category SPA navigation aborts follower work before the next list starts", async (t) => {
    const { dom, card, requests, timers, hooks } = createFixture(t);
    const pending = hooks.refresh();
    dom.reconfigure({ url: "https://chzzk.naver.com/category/game/next/lives" });
    hooks.pageChange();
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve({ content: { followerCount: 500 } });
    await pending;
    assert.equal(card.hasAttribute("data-bcgt-hide"), false);
    assert.equal(timers.size, 0);
});

test("category disable during initial metadata loading does not resume card or badge updates", async (t) => {
    const { dom, requests, timers, hooks } = createFixture(t);
    const pending = hooks.apply();
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/categories\/game\/test\/lives/);
    assert.ok(dom.window.document.getElementById("cheese-spanner-category-tools"));
    hooks.disable();
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve({
        content: { data: [{ channel: { channelId: "channel-a" }, liveTitle: "Late live" }], page: { next: null } },
    });
    await pending;
    assert.equal(requests.length, 1, "a late metadata response must not start follower requests");
    assert.equal(dom.window.document.getElementById("cheese-spanner-category-tools"), null);
    assert.equal(dom.window.document.querySelector('[data-bcgt-card="1"], [data-bcgt-follower-badge="1"]'), null);
    assert.equal(timers.size, 0);
});

for (const tab of ["lives", "videos", "clips"]) {
    test(`${tab} injected channel links reject malformed IDs and preserve content links`, (t) => {
        const f = createFixture(t);
        const document = f.dom.window.document;
        const template = document.createElement("article");
        const originalId = "a".repeat(32);
        const prefix = tab === "lives" ? "live" : tab === "videos" ? "video" : "clips";
        const originalItem = tab === "lives" ? originalId : tab === "videos" ? "123" : "originalClip";
        const itemId = tab === "lives" ? "b".repeat(32) : tab === "videos" ? "456" : "nextClip";
        template.innerHTML =
            `<a class="title" href="/${prefix}/${originalItem}">Original title</a>` +
            `<a class="profile" href="/${originalId}" aria-label="Original channel 채널로 이동" title="Original channel 채널로 이동">` +
            '<span class="name_text">Original channel</span><span class="blind">Original channel 채널로 이동</span></a>' +
            `<a href="/${originalId}">Original profile</a>`;
        const originalMarkup = template.innerHTML;
        const route = { scope: "category", tab };
        for (const channelId of [
            "/evil.example",
            "\\evil.example",
            "../other",
            "a".repeat(31),
            "",
            null,
            "a".repeat(32) + "/extra",
        ]) {
            const card = f.hooks.buildCard(route, template, {
                id: itemId,
                channelId,
                channelName: "Candidate",
            });
            for (const anchor of card.querySelectorAll("a:not(.title)"))
                assert.equal(anchor.hasAttribute("href"), false, String(channelId));
            const profile = card.querySelector("a.profile");
            assert.equal(profile.hasAttribute("aria-label"), false);
            assert.equal(profile.hasAttribute("title"), false);
            assert.equal(profile.querySelector(".blind"), null);
            assert.equal(profile.querySelector(".name_text").textContent, "Candidate");
            const title = card.querySelector("a.title");
            assert.equal(new URL(title.href).origin, "https://chzzk.naver.com");
            if (tab !== "lives") assert.equal(title.getAttribute("href"), `/${prefix}/${itemId}`);
            assert.equal(template.innerHTML, originalMarkup);
        }
        for (const channelId of ["b".repeat(32), "B".repeat(32)]) {
            const card = f.hooks.buildCard(route, template, { id: itemId, channelId, channelName: "Candidate" });
            for (const anchor of card.querySelectorAll("a:not(.title)"))
                assert.equal(anchor.getAttribute("href"), "/" + channelId);
            assert.equal(card.querySelector("a.profile").getAttribute("aria-label"), "Candidate 채널로 이동");
            assert.equal(
                card.querySelector("a.title").getAttribute("href"),
                `/${prefix}/${tab === "lives" ? channelId : itemId}`
            );
            assert.equal(template.innerHTML, originalMarkup);
        }
    });
}

for (const tab of ["lives", "videos", "clips"]) {
    test(`${tab} injected cards replace the template broadcast in hidden labels and attributes`, (t) => {
        const f = createFixture(t);
        const document = f.dom.window.document;
        const template = document.createElement("article");
        const prefix = tab === "lives" ? "live" : tab === "videos" ? "video" : "clips";
        const channelId = "a".repeat(32);
        const itemId = tab === "lives" ? channelId : tab === "videos" ? "456" : "nextClip";
        template.innerHTML =
            `<a class="thumbnail" href="/${prefix}/${tab === "videos" ? "123" : "originalItem"}" title="Original title">` +
            '<img alt="Original title" src="https://nng-phinf.pstatic.net/original.jpg">' +
            '<span class="blind">Original title로 이동</span></a>' +
            `<a class="title" href="/${prefix}/${tab === "videos" ? "123" : "originalItem"}">Original title</a>` +
            `<a class="profile" href="/${"c".repeat(32)}" aria-label="Original channel 채널로 이동">` +
            '<img alt="Original channel" src="https://nng-phinf.pstatic.net/profile.jpg">' +
            '<span class="blind">Original channel 채널로 이동</span></a>';
        const originalMarkup = template.innerHTML;
        const card = f.hooks.buildCard({ scope: "category", tab }, template, {
            id: itemId,
            channelId,
            channelName: "Next channel",
            title: "Next title",
            thumb: "https://nng-phinf.pstatic.net/next.jpg",
        });
        const labels = [];
        for (const element of card.querySelectorAll("*")) {
            for (const attr of ["aria-label", "title", "alt"]) {
                if (element.hasAttribute(attr)) labels.push(element.getAttribute(attr));
            }
        }
        for (const label of card.querySelectorAll(".blind")) labels.push(label.textContent);
        assert.equal(
            labels.some((label) => label.includes("Original")),
            false,
            JSON.stringify(labels)
        );
        assert.equal(card.querySelector("a.thumbnail .blind").textContent, "Next title로 이동");
        assert.equal(card.querySelector("a.profile").getAttribute("aria-label"), "Next channel 채널로 이동");
        assert.equal(template.innerHTML, originalMarkup);
    });
}

test("injected cards clear current renderer badges before assigning another channel", (t) => {
    const f = createFixture(t);
    const template = f.dom.window.document.createElement("article");
    template.innerHTML = `<a class="channel" href="/${"a".repeat(32)}"><span class="name_text">Original</span><i class="_icon_1pcsq_17 _mark_1pcsq_81 _is_partner_1pcsq_81"><span class="blind">인증 마크</span></i></a>`;
    const original = template.innerHTML;
    for (const tab of ["lives", "videos", "clips"]) {
        const meta = { id: tab === "lives" ? "b".repeat(32) : "456", channelId: "b".repeat(32), channelName: "Next" };
        assert.equal(f.hooks.buildCard({ scope: "category", tab }, template, meta).querySelector("i"), null);
        const card = f.hooks.buildCard({ scope: "category", tab }, template, {
            ...meta,
            verifiedMarkType: "CHALLENGER",
        });
        assert.ok(card.querySelector("._is_challenger_1pcsq_84"));
        assert.equal(card.querySelector("._is_partner_1pcsq_81"), null);
    }
    assert.equal(template.innerHTML, original);
});

test("injected cards remove or replace another channel's native verification mark", (t) => {
    const f = createFixture(t);
    const template = f.dom.window.document.createElement("article");
    template.innerHTML = `<a class="channel" href="/${"a".repeat(32)}"><span class="name_text">Original</span><i class="_icon_8bw0p_17 _mark_8bw0p_75 _is_partner_8bw0p_75"><span class="blind">인증 마크</span></i></a>`;
    const original = template.innerHTML;
    for (const tab of ["lives", "videos", "clips"]) {
        const meta = { id: tab === "lives" ? "b".repeat(32) : "456", channelId: "b".repeat(32), channelName: "Next" };
        const unknown = f.hooks.buildCard({ scope: "category", tab }, template, meta);
        assert.equal(unknown.querySelector("i"), null, `${tab}: unknown channels never inherit the template mark`);
        const challenger = f.hooks.buildCard({ scope: "category", tab }, template, {
            ...meta,
            verifiedMarkType: "CHALLENGER",
        });
        assert.ok(challenger.querySelector("._is_challenger_8bw0p_78"), tab);
        assert.equal(challenger.querySelector("._is_partner_8bw0p_75"), null);
    }
    assert.equal(template.innerHTML, original);
});

for (const tab of ["lives", "videos", "clips"]) {
    test(`${tab} identity repair preserves unrelated label substrings and supports short names`, (t) => {
        const f = createFixture(t);
        const template = f.dom.window.document.createElement("article");
        const prefix = tab === "lives" ? "live" : tab === "videos" ? "video" : "clips";
        template.innerHTML = `<a class="thumbnail" href="/${prefix}/123" title="LIVE"><span class="blind">김라이브 엔드로 이동</span></a>
            <a class="title" href="/${prefix}/123">LIVE</a><span class="name_text">김</span>
            <span class="badge" aria-label="LIVE 방송" title="LIVE 방송 안내"><span class="blind">LIVE 방송 안내</span></span>`;
        const card = f.hooks.buildCard({ scope: "category", tab }, template, {
            id: tab === "lives" ? "a".repeat(32) : "456",
            channelId: "a".repeat(32),
            channelName: "새 채널",
            title: "새 제목",
        });
        assert.equal(card.querySelector("a.thumbnail").title, "새 제목");
        assert.equal(card.querySelector("a.thumbnail .blind").textContent, "새 채널라이브 엔드로 이동");
        assert.equal(card.querySelector(".badge").getAttribute("aria-label"), "LIVE 방송");
        assert.equal(card.querySelector(".badge").title, "LIVE 방송 안내");
        assert.equal(card.querySelector(".badge .blind").textContent, "LIVE 방송 안내");
    });
}
