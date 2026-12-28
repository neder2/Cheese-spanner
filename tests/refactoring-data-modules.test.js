const { dataSource } = require("./helpers/data-scripts.js");
const { readRelease } = require("./helpers/release-source.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const repoRoot = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadDataModules(folder, globals = {}) {
    const context = vm.createContext({
        AbortController,
        DOMException,
        URLSearchParams,
        setTimeout,
        clearTimeout,
        ...globals,
    });
    vm.runInContext(dataSource(), context);
    vm.runInContext(read("shared/categoryExclusions.js"), context);
    context.CheeseSpanner.utils.normSpace = context.CheeseSpanner.utils.compactSpaces;
    // The existing timeline module uses window only for namespace registration.
    context.window = context;
    vm.runInContext(read("shared/vodTimeline.js"), context);
    delete context.window;
    for (const file of [`features/${folder}/model.js`, `features/${folder}/repository.js`]) {
        vm.runInContext(read(file), context);
    }
    return context.CheeseSpanner;
}

test("data factories load once before the facade in every isolated, worker and extension page entry", () => {
    const expected = [
        "shared/legacyIdentifiers.js",
        ...[
            "shared/data/dateTime.js",
            "shared/data/titleHistory.js",
            "shared/data/request.js",
            "shared/data/requestCache.js",
            "shared/data/comments.js",
            "shared/data/watchHistoryReader.js",
            "shared/data/watchRanges.js",
        ],
        "shared/data.js",
    ];
    const check = (files) =>
        assert.deepEqual(
            files.filter((f) => expected.includes(f) || f.startsWith("shared/data/")),
            expected
        );
    const manifest = JSON.parse(read("manifest.json"));
    for (const entry of manifest.content_scripts) {
        if (entry.world === "MAIN")
            assert.deepEqual(
                entry.js.filter((f) => expected.includes(f)),
                []
            );
        else if (entry.js.includes("content.js")) check(entry.js);
    }
    for (const page of ["options.html", "history.html"])
        check([...read(page).matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]));
    for (const f of ["background.js", "shared/followingFoldersRecovery.js"])
        check([...read(f).matchAll(/^\s*"(shared\/[\w/]+\.js)"/gm)].map((match) => match[1]));
    const marker = {};
    const context = vm.createContext({ CheeseSpanner: { utils: { marker } } });
    for (const file of expected) vm.runInContext(read(file), context, { filename: file });
    const { utils } = context.CheeseSpanner;
    assert.equal(utils.marker, marker);
    for (const name of [
        "getKstParts",
        "getWatchTimeBreakdown",
        "normalizeTitleHistory",
        "fetchJson",
        "fetchCachedRequest",
        "fetchChzzkCommentPage",
        "storageGet",
    ])
        assert.equal(typeof utils[name], "function", name);
    assert.equal(typeof utils.watchHistoryStorage.read, "function");
    assert.equal(utils.watchHistoryStorage.key, "betterChzzkLiveWatchHistory");
});

test("refactored feature modules precede their consumers in the isolated world", () => {
    const manifest = JSON.parse(read("manifest.json"));
    const scripts = manifest.content_scripts.find((entry) => entry.world !== "MAIN").js;
    for (const [folder, consumer, modules] of [
        [
            "chatTools",
            "features/chatTools.js",
            ["badgeSettings", "badges", "parser", "messageStore", "vodCollection", "panel"],
        ],
        ["resourceMonitor", "features/resourceMonitor.js", ["model", "sampler", "view"]],
        [
            "categoryTools",
            "features/categoryTools.js",
            [
                "filterModel",
                "repository",
                "searchController",
                "filterSession",
                "cardReader",
                "exclusionController",
                "exclusionView",
                "filterView",
            ],
        ],
        [
            "liveMultiview",
            "features/liveMultiview/runtime.js",
            ["model", "view", "playback", "layoutControls", "settingsPanel"],
        ],
        ["monthlyBroadcastTime", "features/monthlyBroadcastTime.js", ["model", "repository"]],
        ["videoSearch", "features/videoSearch.js", ["model", "repository"]],
    ]) {
        let previous = -1;
        for (const module of modules) {
            const file = `features/${folder}/${module}.js`;
            const index = scripts.indexOf(file);
            assert.ok(index > previous && index < scripts.indexOf(consumer), file);
            assert.ok(fs.existsSync(path.join(repoRoot, file)));
            previous = index;
        }
    }
});

test("broadcast model computes KST month and watch matches without DOM or runtime state", () => {
    const model = loadDataModules("monthlyBroadcastTime").monthlyBroadcastModel;
    const now = Date.parse("2026-07-20T12:00:00+09:00");
    const month = model.getKstMonthInfo(now, 2026, 7);
    assert.equal(month.daysInMonth, 31);
    assert.equal(month.startMs, Date.parse("2026-07-01T00:00:00+09:00"));
    const videos = model.extractVideos({
        content: {
            data: [
                {
                    videoNo: 12,
                    videoType: "REPLAY",
                    duration: 3600,
                    liveOpenDate: "2026-07-10 23:30:00",
                    videoTitle: "  Test   broadcast ",
                },
            ],
        },
    });
    assert.equal(videos[0].title, "Test broadcast");
    model.addMonthStart(videos[0], month, now);
    model.finalizeMonthInfo(month);
    assert.equal(month.broadcastDayCount, 2);
    assert.equal(month.dailySeconds["2026-07-10"], 3600);
    assert.equal(month.broadcastSecondsByDate["2026-07-10"], 1800);
    assert.equal(month.broadcastSecondsByDate["2026-07-11"], 1800);
    const entries = model.normalizeWatchHistory({
        entries: [{ id: "live:A", channelId: "a", liveId: "A", replayVideoNo: "12", watchedSeconds: 180 }],
    });
    assert.deepEqual(plain(model.getStartWatchInfo(entries, "a", { duration: 600, videoNos: ["12"] })), {
        seconds: 180,
        percent: 30,
    });
    assert.deepEqual(plain(model.getStartWatchInfo(entries, "b", { duration: 600, videoNos: ["12"] })), {
        seconds: 0,
        percent: 0,
    });
});

test("broadcast calculations share a page while each caller retains cancellation and query limits", async () => {
    const root = loadDataModules("monthlyBroadcastTime");
    let resolvePage;
    let calls = 0;
    let requestSignal;
    const repository = root.monthlyBroadcastRepository.createRepository({
        fetchJson: (_url, { signal }) => {
            calls++;
            requestSignal = signal;
            return new Promise((resolve) => {
                resolvePage = resolve;
            });
        },
    });
    const first = new AbortController();
    const stats = repository.calculateStats(
        "a",
        { windowDays: 30, maxPages: 1, maxCalendarPages: 1, calendarEnabled: true },
        { signal: first.signal }
    );
    const cancelled = assert.rejects(stats, { name: "AbortError" });
    const calendar = repository.calculateCalendarMonth("a", 2026, 7, { maxCalendarPages: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    first.abort();
    await cancelled;
    assert.equal(requestSignal.aborted, false);
    resolvePage({ content: { data: [], last: true } });
    const result = await calendar;
    assert.equal(result.pagesLoaded, 1);
    assert.equal(result.partial, false);
    assert.equal(
        await repository.calculateStats(
            "a",
            { windowDays: 30, maxPages: 2, maxCalendarPages: 1 },
            { isCurrent: () => false }
        ),
        null
    );
    assert.equal(calls, 1);
});

test("video model preserves multiline comment matching and only observed playback progress", () => {
    const model = loadDataModules("videoSearch").videoSearchModel;
    const comments = model.extractCommentTexts({
        bestComments: [{ comment: { content: " 첫 줄\r\n둘째 줄 " } }],
        comments: { data: [{ comment: { content: "첫 줄\n둘째 줄" } }] },
    });
    assert.deepEqual(plain(comments), ["첫 줄\n둘째 줄"]);
    const video = model.extractVideos({
        content: { data: [{ videoNo: 7, videoTitle: "제목", duration: 100, watchTimeline: { lastPlaybackTime: 25 } }] },
    })[0];
    assert.equal(video.progressRatio, 0.25);
    assert.equal(model.getWatchProgressRatio(null, 100), null);
    video.commentTexts = comments;
    video.commentNorm = "첫줄둘째줄";
    assert.deepEqual(Array.from(model.getCommentMatchTexts(video, "둘째")), ["첫 줄\n둘째 줄"]);
    assert.equal(model.filterVideosByNormalizedQuery([video], "둘째").length, 1);
    assert.equal(model.filterVideosByNormalizedQuery([video], "없음").length, 0);
});

function searchRepository(root, fetchJson, extra = {}) {
    return root.videoSearchRepository.createRepository({
        fetchJson,
        fetchChzzkCommentPage: async () => ({}),
        onLoading() {},
        onIndexStart() {},
        onIndexProgress() {},
        onIndexSettled() {},
        onCommentProgress() {},
        ...extra,
    });
}

const searchOptions = Object.freeze({
    videoSearchEnabled: true,
    videoSearchCommentEnabled: true,
    videoSearchMaxPages: 2,
    videoSearchCommentDelayMs: 0,
    videoSearchCommentMaxVideos: 10,
    videoSearchCommentMaxPagesPerVideo: 1,
});

function sharedVideoLists(fetchJson, globals) {
    const root = loadDataModules("monthlyBroadcastTime", globals);
    fetchJson ??= root.utils.fetchJson;
    const context = vm.createContext({
        CheeseSpanner: root,
        AbortController,
        DOMException,
        URLSearchParams,
        setTimeout,
        clearTimeout,
    });
    for (const file of ["model", "repository"]) vm.runInContext(read("features/videoSearch/" + file + ".js"), context);
    const pages = root.utils.createChannelVideoPages();
    const monthly = root.monthlyBroadcastRepository.createRepository({ fetchJson, channelPages: pages });
    const search = searchRepository(root, fetchJson, { channelPages: pages });
    const build = (channel = "one", list) => {
        search.setContext(channel, "needle", searchOptions, list);
        return search.buildIndex(channel);
    };
    return { monthly, search, build, pages };
}

// 1.5.4 fetched the same list independently. Exercise both of its original repositories and fetchJson.
async function releasedVideoLists() {
    const deadlines = [];
    const context = vm.createContext({
        AbortController,
        DOMException,
        URLSearchParams,
        setTimeout(callback, delay) {
            if (delay >= 1000) deadlines.push(delay);
            return setTimeout(callback, delay);
        },
        clearTimeout,
        async fetch(url) {
            const page = Number(new URL(url).searchParams.get("page"));
            return { ok: true, json: () => numericPage(page) };
        },
    });
    context.window = context;
    for (const file of [
        "shared/data.js",
        "shared/vodTimeline.js",
        "features/monthlyBroadcastTime/model.js",
        "features/monthlyBroadcastTime/repository.js",
        "features/videoSearch/model.js",
        "features/videoSearch/repository.js",
    ])
        vm.runInContext(readRelease("1.5.4", file), context, { filename: file });
    const root = context.CheeseSpanner;
    root.utils.normSpace = root.utils.compactSpaces;
    const { fetchJson } = root.utils;
    const monthly = root.monthlyBroadcastRepository.createRepository({ fetchJson });
    await monthly.fetchVideoPageCached("one", 0);
    const search = searchRepository(root, fetchJson);
    search.setContext("one", "needle", searchOptions);
    const index = await search.buildIndex("one");
    return { deadlines, index };
}

function numericPage(page) {
    const data = Array.from({ length: page === 0 ? 1 : 30 }, (_, index) => ({
        videoNo: 1 + page + index,
        videoType: page === 1 && !index ? "REPLAY" : "UPLOAD",
        videoTitle: "needle",
        duration: 120,
        liveOpenDate: "2026-07-09 10:00:00",
    }));
    return { content: { page, totalPages: 2, data } };
}

test("numeric channel pagination keeps short middle pages and stops at a full last page for both views", async (t) => {
    const released = await releasedVideoLists();
    assert.deepEqual(released.deadlines, [15_000, 12_000, 12_000]);
    const calls = [];
    const { monthly, build, pages } = sharedVideoLists(
        async (url) => {
            const page = Number(new URL(url).searchParams.get("page"));
            calls.push(page);
            return numericPage(page);
        },
        {
            Date: class extends Date {
                static now() {
                    return Date.parse("2026-07-10T12:00:00+09:00");
                }
            },
        }
    );
    t.after(() => pages.clear());
    const limits = { windowDays: 7, maxPages: 3, maxCalendarPages: 3, calendarEnabled: true };
    const limited = await monthly.calculateStats("one", { ...limits, maxPages: 1, maxCalendarPages: 1 });
    assert.equal(limited.complete, false);
    assert.equal(limited.month.partial, true);
    const stats = await monthly.calculateStats("one", limits);
    assert.equal(stats.complete, true);
    assert.equal(stats.totalSeconds, 120);
    const month = await monthly.calculateCalendarMonth("one", 2026, 7, limits);
    assert.equal(month.partial, false);
    assert.equal(month.broadcastSecondsByDate["2026-07-09"], 120);
    const index = await build();
    assert.equal(index.videos.length, 31);
    assert.deepEqual(
        Array.from(index.videos, (video) => video.videoNo),
        Array.from(released.index.videos, (video) => video.videoNo)
    );
    assert.equal(index.limitReached, false);
    assert.deepEqual(calls, [0, 1]);
});

// Use the real fetchJson wrapper as well as both cache layers. Only transport and time are controlled.
function timedVideoLists(t) {
    const requests = [];
    const timers = new Map();
    let now = 100_000;
    const lists = sharedVideoLists(null, {
        Date: class extends Date {
            static now() {
                return now;
            }
        },
        setTimeout(callback, delay) {
            timers.set(callback, now + delay);
            return callback;
        },
        clearTimeout(callback) {
            timers.delete(callback);
        },
        fetch(url, { signal }) {
            return new Promise((resolve) => {
                // A late transport may still reply after the last consumer has left.
                const reply = (videoNo) =>
                    resolve({
                        ok: true,
                        json: () => ({ content: { last: true, data: [{ videoNo, videoTitle: "needle" }] } }),
                    });
                requests.push({ url, signal, reply });
            });
        },
    });
    t.after(() => lists.pages.clear());
    async function advance(ms) {
        await new Promise((resolve) => setImmediate(resolve));
        now += ms;
        for (const [callback, deadline] of timers) {
            if (deadline > now) continue;
            timers.delete(callback);
            callback();
        }
    }
    return { ...lists, requests, timers, advance };
}

test("a search joining after 14 seconds keeps its own budget when the monthly caller times out", async (t) => {
    const { monthly, build, pages, requests, timers, advance } = timedVideoLists(t);
    const first = monthly.fetchVideoPageCached("one", 0);
    const timeout = assert.rejects(first, { name: "AbortError" });
    await advance(14_000);
    const search = build();
    await advance(1_000);
    await timeout;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, false);
    await advance(10_999);
    requests[0].reply(1);
    assert.equal((await search).videos[0].videoNo, "1");
    pages.clear();
    assert.equal(timers.size, 0);
});

test("a search timeout is visible but does not cancel a late monthly reader or its cached result", async (t) => {
    const { monthly, build, requests, advance } = timedVideoLists(t);
    const search = build();
    await advance(11_000);
    const month = monthly.fetchVideoPageCached("one", 0);
    await advance(1_000);
    const result = await search;
    assert.equal(result.error, "조회 시간 초과");
    assert.equal(result.complete, false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, false);
    await advance(13_999);
    requests[0].reply(2);
    const response = await month;
    assert.equal(response.content.data[0].videoNo, 2);
    assert.equal(await monthly.fetchVideoPageCached("one", 0), response);
    assert.equal(requests.length, 1);
});

test("monthly readers expire separately and a timed-out transport cannot replace a fresh page", async (t) => {
    const { monthly, requests, advance } = timedVideoLists(t);
    const read = () => monthly.fetchVideoPageCached("one", 0);
    const first = assert.rejects(read(), { name: "AbortError" });
    await advance(10_000);
    const second = assert.rejects(read(), { name: "AbortError" });
    await advance(5_000);
    await first;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, false);
    await advance(10_000);
    await second;
    assert.equal(requests[0].signal.aborted, true);
    const replacement = read();
    await advance(0);
    requests[0].reply(1);
    requests[1].reply(2);
    assert.equal((await replacement).content.data[0].videoNo, 2);
    assert.equal((await read()).content.data[0].videoNo, 2);
    assert.equal(requests.length, 2);
});

test("channel lists share only one current latest/all walk with independent limits and ordering", async (t) => {
    const urls = [];
    const { monthly, build, pages } = sharedVideoLists(async (url) => {
        urls.push(url);
        const page = Number(new URL(url).searchParams.get("page"));
        return { content: { page, totalPages: 2, data: [{ videoNo: page + 1, videoTitle: "needle" }] } };
    });
    t.after(() => pages.clear());
    await monthly.fetchVideoPageCached("one", 0);
    await monthly.fetchVideoPageCached("one", 1);
    assert.equal((await build()).videos.length, 2);
    assert.equal(urls.length, 2, "search should reuse both recent pages");
    await build("one", { sortType: "POPULAR" });
    await build("one", { videoType: "REPLAY" });
    await build("two");
    assert.equal(urls.length, 8);
    assert.match(urls[2], /sortType=POPULAR/);
    assert.match(urls[4], /videoType=REPLAY/);
    assert.match(urls[6], /channels\/two\//);
    await monthly.fetchVideoPageCached("two", 0);
    assert.equal(urls.length, 8, "the opposite consumer order shares too");
});

test("an expired or cleared page offer never replaces fresh search data, even with a delayed expiry callback", async (t) => {
    let now = 100_000;
    const timers = [];
    let calls = 0;
    const { monthly, build, pages } = sharedVideoLists(
        async () => ({
            content: { data: [{ videoNo: ++calls, videoTitle: "needle" }], last: true },
        }),
        {
            Date: class extends Date {
                static now() {
                    return now;
                }
            },
            setTimeout(fn) {
                timers.push(fn);
                return timers.length;
            },
            clearTimeout() {},
        }
    );
    t.after(() => pages.clear());
    await monthly.fetchVideoPageCached("one", 0);
    now += 30_001;
    assert.equal((await build()).videos[0].videoNo, "2");
    await monthly.fetchVideoPageCached("two", 0);
    timers[0]();
    assert.equal((await build("two")).videos[0].videoNo, "3");
    await monthly.fetchVideoPageCached("three", 0);
    pages.clear();
    assert.equal((await build("three")).videos[0].videoNo, "5");
});

test("closing the shared window retains only pages actually requested by monthly statistics", async (t) => {
    const calls = [];
    const { monthly, build, pages } = sharedVideoLists(async (url) => {
        const page = Number(new URL(url).searchParams.get("page"));
        calls.push(page);
        return { content: { page, totalPages: 2, data: [{ videoNo: page + 1, videoTitle: "needle" }] } };
    });
    t.after(() => pages.clear());
    await monthly.fetchVideoPageCached("one", 0);
    await build();
    assert.deepEqual(calls, [0, 1]);
    pages.clear();
    await monthly.fetchVideoPageCached("one", 0);
    await monthly.fetchVideoPageCached("one", 1);
    assert.deepEqual(calls, [0, 1, 1]);
});

test("monthly cancellation leaves a shared search alive and a new search starts at page zero", async (t) => {
    const requests = [];
    const { monthly, build, search, pages } = sharedVideoLists(
        (url, { signal }) => new Promise((resolve) => requests.push({ url, signal, resolve }))
    );
    t.after(() => pages.clear());
    const abort = new AbortController();
    const first = monthly.fetchVideoPageCached("one", 0, { signal: abort.signal });
    const pending = build();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1);
    abort.abort();
    await assert.rejects(first, { name: "AbortError" });
    assert.equal(requests[0].signal.aborted, false);
    requests[0].resolve({ content: { last: true, data: [{ videoNo: 1, videoTitle: "첫 영상" }] } });
    assert.equal((await pending).videos[0].title, "첫 영상");
    search.clearIndex();
    const fresh = build();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 2);
    requests[1].resolve({ content: { last: true, data: [{ videoNo: 1, videoTitle: "수정 제목" }] } });
    assert.equal((await fresh).videos[0].title, "수정 제목");
});

test("a shared channel list aborts only on the last departure and cannot retain a failed first page", async (t) => {
    const calls = [];
    const { monthly, search, build, pages } = sharedVideoLists(
        (url, { signal }) => new Promise((resolve) => calls.push({ url, resolve, signal }))
    );
    t.after(() => pages.clear());
    const pending = build();
    const a = new AbortController();
    const other = monthly.fetchVideoPageCached("one", 0, { signal: a.signal });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    search.stopActiveFetch();
    assert.equal(calls[0].signal.aborted, false);
    a.abort();
    await assert.rejects(other, { name: "AbortError" });
    assert.equal(calls[0].signal.aborted, true);
    await pending;
    const retry = build();
    await new Promise((resolve) => setImmediate(resolve));
    calls[1].resolve({ content: { page: 2, data: [], last: true } });
    assert.equal((await retry).complete, false);
    const fresh = monthly.fetchVideoPageCached("one", 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 3);
    calls[0].resolve({ content: { page: 0, data: [{ videoNo: "1" }] } });
    calls[2].resolve({ content: { page: 0, data: [{ videoNo: "2" }] } });
    assert.equal((await fresh).content.data[0].videoNo, "2");
});

test("video index cancellation rejects stale results and another repository owns an independent cache", async () => {
    const root = loadDataModules("videoSearch");
    let resolveOld;
    let oldSignal;
    let settled = 0;
    const repository = searchRepository(
        root,
        (_url, { signal }) => {
            oldSignal = signal;
            return new Promise((resolve) => {
                resolveOld = resolve;
            });
        },
        { onIndexSettled: () => settled++ }
    );
    repository.setContext("a", "old", searchOptions);
    const pending = repository.buildIndex("a");
    repository.setContext(null, "", searchOptions);
    repository.stopActiveFetch();
    assert.equal(oldSignal.aborted, true);
    resolveOld({ content: { data: [{ videoNo: 1, videoTitle: "old" }], last: true } });
    await pending;
    assert.equal(repository.getIndex("a").videos.length, 0);
    assert.equal(repository.getIndex("a").complete, false);
    assert.equal(settled, 0);
    const other = searchRepository(root, async () => ({
        content: { data: [{ videoNo: 2, videoTitle: "fresh" }], last: true },
    }));
    other.setContext("a", "fresh", searchOptions);
    assert.equal((await other.buildIndex("a")).videos[0].videoNo, "2");
    assert.equal(repository.getIndex("a").videos.length, 0);
});

test("video comment search reports completed data through callbacks and resets its own cached fields", async () => {
    const timers = [];
    const root = loadDataModules("videoSearch", {
        setTimeout: (callback) => {
            timers.push(callback);
            return timers.length;
        },
        clearTimeout: (id) => {
            timers[id - 1] = null;
        },
    });
    let complete;
    const finished = new Promise((resolve) => {
        complete = resolve;
    });
    const loading = [];
    const repository = searchRepository(
        root,
        async () => ({ content: { data: [{ videoNo: 1, videoTitle: "ordinary title" }], last: true } }),
        {
            fetchChzzkCommentPage: async () => ({
                comments: { data: [{ comment: { content: "needle in comment" } }] },
            }),
            onLoading: (active, reason) => loading.push({ active, reason }),
            onCommentProgress: (options) => {
                if (options?.force) complete();
            },
        }
    );
    repository.setContext("a", "needle", searchOptions);
    await repository.buildIndex("a");
    repository.scheduleCommentSearch();
    timers.find(Boolean)();
    await finished;
    const video = repository.getIndex("a").videos[0];
    assert.equal(video.commentFetched, true);
    assert.equal(video.commentLoading, false);
    assert.equal(video.commentNorm, "needleincomment");
    assert.ok(loading.some((row) => row.reason === "comments" && row.active));
    assert.ok(loading.some((row) => row.reason === "comments" && !row.active));
    repository.resetComments();
    assert.equal(video.commentFetched, false);
    assert.equal(video.commentNorm, "");
    repository.setContext(null, "", searchOptions);
    repository.stopActiveFetch();
});

test("cancelled comment responses cannot repopulate reset data or publish stale progress", async () => {
    const timers = [];
    const root = loadDataModules("videoSearch", {
        setTimeout: (callback) => {
            timers.push(callback);
            return timers.length;
        },
        clearTimeout: (id) => {
            timers[id - 1] = null;
        },
    });
    let resolveComment;
    let signal;
    const progress = [];
    const repository = searchRepository(
        root,
        async () => ({ content: { data: [{ videoNo: 1, videoTitle: "title" }], last: true } }),
        {
            fetchChzzkCommentPage: (request) => {
                signal = request.signal;
                return new Promise((resolve) => {
                    resolveComment = resolve;
                });
            },
            onCommentProgress: (options) => progress.push(options),
        }
    );
    repository.setContext("a", "needle", searchOptions);
    await repository.buildIndex("a");
    repository.scheduleCommentSearch();
    timers.find(Boolean)();
    assert.equal(repository.getIndex("a").videos[0].commentLoading, true);
    repository.setContext("a", "needle", { ...searchOptions, videoSearchCommentEnabled: false });
    repository.cancelCommentSearch();
    repository.resetComments();
    assert.equal(signal.aborted, true);
    resolveComment({ comments: { data: [{ comment: { content: "stale needle" } }] } });
    await new Promise((resolve) => setImmediate(resolve));
    const video = repository.getIndex("a").videos[0];
    assert.equal(video.commentFetched, false);
    assert.equal(video.commentLoading, false);
    assert.equal(video.commentNorm, "");
    assert.deepEqual(plain(video.commentTexts), []);
    assert.equal(progress.length, 0);
});
