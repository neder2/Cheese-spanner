const { dataScripts, dataSource } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { evalFeatureModules } = require("./helpers/extension-page-fixture.js");

const repoRoot = path.join(__dirname, "..");

function evaluateFeature(fileName, { url, options = {}, utils = {}, namespaces = {}, hooks }) {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
        url,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    const { window } = dom;
    const source = fs.readFileSync(path.join(repoRoot, "features", fileName), "utf8");
    const closeIndex = source.lastIndexOf("})();");
    assert.notEqual(closeIndex, -1, `${fileName} should end with an IIFE`);

    window.CheeseSpannerSettings = {
        getOptions(callback) {
            callback(this.normalizeOptions());
        },
        normalizeOptions: () => ({
            adblockPopupEnabled: true,
            categoryToolsEnabled: true,
            categoryToolsMaxMetadataPages: 12,
            categoryToolsFollowerBadgesEnabled: false,
            categoryToolsLiveElapsedEnabled: false,
            categoryToolsHideGlobalTagSearch: false,
            categoryToolsFollowerFetchMaxPerPass: 6,
            categoryToolsFollowerFetchConcurrency: 2,
            categoryToolsFollowerFetchDelayMs: 0,
            monthlyBroadcastTimeEnabled: true,
            monthlyBroadcastTimeCalendarEnabled: false,
            monthlyBroadcastTimeWatchEnabled: false,
            monthlyBroadcastTimeWindowDays: 30,
            monthlyBroadcastTimeMaxPages: 2,
            monthlyBroadcastTimeMaxCalendarPages: 2,
            videoSearchEnabled: true,
            videoSearchCommentEnabled: false,
            videoSearchMaxPages: 2,
            videoSearchRenderBatchSize: 80,
            videoSearchCommentDelayMs: 0,
            videoSearchCommentMaxVideos: 60,
            videoSearchCommentMaxPagesPerVideo: 1,
            ...options,
        }),
    };
    window.eval(dataSource());
    window.eval(fs.readFileSync(path.join(repoRoot, "content.js"), "utf8"));
    window.CheeseSpanner = {
        ...namespaces,
        utils: {
            ...window.CheeseSpanner.utils,
            addWatchRangeToRangesByDate() {},
            bindFeatureOptions() {},
            collectWatchSessionRanges: () => [],
            createMutationObserverSync: () => ({ disconnect() {} }),
            createThrottledDomSync: () => () => {},
            fetchJson: async () => ({ content: { data: [], last: true } }),
            formatKstDateKey: ({ year, month, day }) =>
                `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
            formatKstMonthKey: ({ year, month }) => `${year}-${String(month).padStart(2, "0")}`,
            formatKstTime: () => "00:00",
            getKstDateKey: () => "2026-07-10",
            getKstParts: () => ({ year: 2026, month: 7, day: 10, hour: 0, minute: 0, second: 0 }),
            injectStyleOnce() {},
            isLastPage: (json, rows, pageSize) => Boolean(json?.content?.last) || rows.length < pageSize,
            isVisible: (element) => {
                const rect = element?.getBoundingClientRect?.();
                return Boolean(rect && rect.width > 0 && rect.height > 0);
            },
            mergeDailySeconds(target, source) {
                for (const [dateKey, seconds] of Object.entries(source || {})) {
                    target[dateKey] = (Number(target[dateKey]) || 0) + (Number(seconds) || 0);
                }
                return target;
            },
            mergeDailySecondsMax(target, source) {
                const result = { ...(target || {}) };
                for (const [dateKey, seconds] of Object.entries(source || {})) {
                    result[dateKey] = Math.max(Number(result[dateKey]) || 0, Number(seconds) || 0);
                }
                return result;
            },
            mergeWatchRanges: (ranges) => ranges || [],
            mutationMatchesSelector: () => false,
            normSpace: (value) =>
                String(value || "")
                    .replace(/\s+/g, " ")
                    .trim(),
            normalizeCompact: (value) =>
                String(value || "")
                    .replace(/\s+/g, "")
                    .toLowerCase(),
            normalizeDailySeconds: (value) => ({ ...(value || {}) }),
            onReady() {},
            pickArray: (content) => (Array.isArray(content?.data) ? content.data : null),
            pickChzzkVideoNo: (video) => String(video?.videoNo || ""),
            pickVideoEndDateText: (video) => video?.endDate || "",
            pickVideoStartDateText: (video) => video?.publishDate || "",
            parseChzzkDate: (value) => {
                if (!value) return null;
                const date = new Date(value);
                return Number.isNaN(date.getTime()) ? null : date;
            },
            setLoadingReason(reasons, on, reason, apply) {
                if (on) reasons.add(reason);
                else reasons.delete(reason);
                apply();
            },
            sleep: async () => {},
            startPageChangeDetection: () => () => {},
            startStorageChangeListener: () => () => {},
            storageGet: async () => ({}),
            storageSet: async () => {},
            sumWatchRanges: () => 0,
            sumWatchRangesByDate: () => ({}),
            touchMapEntry(map, key, value, maxEntries) {
                map.delete(key);
                map.set(key, value);
                while (map.size > maxEntries) map.delete(map.keys().next().value);
            },
            ...utils,
        },
    };

    evalFeatureModules(dom, fileName.replace(/\.js$/, ""));

    const instrumented = `${source.slice(0, closeIndex)}globalThis.__navigationDataHooks = ${hooks};\n${source.slice(
        closeIndex
    )}`;
    window.eval(instrumented);
    return { dom, hooks: window.__navigationDataHooks };
}

test("channel video pages are released on navigation, page hide and the last route subscriber leaving", (t) => {
    const { window } = new JSDOM("<!doctype html>", {
        url: "https://chzzk.naver.com/one/videos",
        runScripts: "outside-only",
    });
    t.after(() => window.close());
    for (const file of [...dataScripts, "content.js"]) {
        window.eval(fs.readFileSync(path.join(repoRoot, file), "utf8"));
    }
    const { channelVideoPages, startPageChangeDetection } = window.CheeseSpanner.utils;
    const stopFirst = startPageChangeDetection(() => {});
    const stopLast = startPageChangeDetection(() => {});
    const current = channelVideoPages.open("one", "search");
    stopFirst();
    assert.equal(channelVideoPages.open("one", "monthly"), current);
    window.history.replaceState({}, "", "/two/videos");
    window.dispatchEvent(new window.Event("popstate"));
    assert.equal(current.pages, null);
    const next = channelVideoPages.open("two", "monthly");
    window.dispatchEvent(new window.Event("pagehide"));
    assert.equal(next.pages, null);
    const restored = channelVideoPages.open("two", "search");
    stopLast();
    assert.equal(restored.pages, null);
});

test("category metadata backs off persistent failures and recovers", async () => {
    let requestCount = 0;
    let retryScheduleCount = 0;
    const { dom, hooks } = evaluateFeature("categoryTools.js", {
        url: "https://chzzk.naver.com/category/game/test/lives",
        utils: {
            createThrottledDomSync: () => () => {
                retryScheduleCount += 1;
            },
            fetchJson: async () => {
                requestCount += 1;
                if (requestCount <= 2) throw new Error("temporary metadata failure");
                return {
                    content: {
                        data: [
                            {
                                liveTitle: "Recovered live",
                                channel: { channelId: "channel-a", channelName: "Alpha" },
                            },
                        ],
                        page: { next: null },
                    },
                };
            },
        },
        hooks: `{
            ensureMetadata,
            getMetadataState: () => dataRepository.metadataState()
        }`,
    });
    // 초기 옵션 적용 예약과 구분해, 메타데이터 조회 이후의 재시도 예약만 센다.
    retryScheduleCount = 0;
    const route = { scope: "category", categoryType: "game", categoryId: "test", tab: "lives" };
    let now = 10000;
    const timers = [];
    dom.window.Date.now = () => now;
    dom.window.setTimeout = (callback, delay) => {
        const timer = { id: timers.length + 1, callback, delay, cleared: false };
        timers.push(timer);
        return timer.id;
    };
    dom.window.clearTimeout = (id) => {
        const timer = timers.find((candidate) => candidate.id === id);
        if (timer) timer.cleared = true;
    };

    try {
        await hooks.ensureMetadata(route);
        assert.equal(hooks.getMetadataState().complete, false);
        assert.equal(hooks.getMetadataState().size, 0);
        assert.equal(hooks.getMetadataState().retryAt, 11000);
        assert.equal(hooks.getMetadataState().retryDelayMs, 2000);
        assert.equal(timers[0].delay, 1000);

        for (let index = 0; index < 5; index++) {
            now += 160;
            await hooks.ensureMetadata(route);
        }
        assert.equal(requestCount, 1, "160ms apply passes must not hammer the failed endpoint");

        now = 11000;
        timers[0].callback();
        assert.equal(retryScheduleCount, 1);
        await hooks.ensureMetadata(route);
        assert.equal(requestCount, 2);
        assert.equal(hooks.getMetadataState().retryAt, 13000);
        assert.equal(hooks.getMetadataState().retryDelayMs, 4000);
        assert.equal(timers[1].delay, 2000);

        for (let index = 0; index < 12; index++) {
            now += 160;
            await hooks.ensureMetadata(route);
        }
        assert.equal(requestCount, 2);

        now = 13000;
        timers[1].callback();
        assert.equal(retryScheduleCount, 2);
        const metadata = await hooks.ensureMetadata(route);
        assert.equal(requestCount, 3);
        assert.equal(metadata.get("channel-a")?.title, "Recovered live");
        assert.equal(hooks.getMetadataState().complete, true);
        assert.equal(hooks.getMetadataState().size, 1);
        assert.equal(hooks.getMetadataState().retryAt, 0);
        assert.equal(hooks.getMetadataState().retryDelayMs, 1000);
    } finally {
        dom.window.close();
    }
});

test("category route parsing tolerates malformed percent encoding", () => {
    const { dom, hooks } = evaluateFeature("categoryTools.js", {
        url: "https://chzzk.naver.com/category/%E0%A4%A/%E0%A4%A/lives",
        hooks: "{ getRoute }",
    });

    try {
        const route = hooks.getRoute();
        assert.equal(route.scope, "category");
        assert.equal(route.categoryType, "%E0%A4%A");
        assert.equal(route.categoryId, "%E0%A4%A");
        assert.equal(route.tab, "lives");
    } finally {
        dom.window.close();
    }
});

test("video search uses the unselected native pill colors in either theme and after selection changes", (t) => {
    const { dom, hooks } = evaluateFeature("videoSearch.js", {
        url: "https://chzzk.naver.com/channel-a/videos",
        hooks: "{ syncBarWithHostUi }",
    });
    t.after(() => dom.window.close());
    const { document } = dom.window;
    document.body.innerHTML = `<nav id="filters">
        <button aria-selected="true">전체</button>
        <button aria-selected="false">지난 방송</button>
        <div id="cheese-spanner-video-search-bar"></div>
    </nav>`;
    const host = document.getElementById("filters");
    const bar = document.getElementById("cheese-spanner-video-search-bar");
    const controls = Array.from(host.querySelectorAll("button"));
    controls.forEach((button) => {
        button.getBoundingClientRect = () => ({ width: 70, height: 28 });
    });
    // 2026-09-11 채널 동영상 탭의 선택/비선택 버튼에서 실측한 색상.
    for (const theme of [
        {
            selectedBg: "rgb(20, 21, 23)",
            selectedText: "rgb(255, 255, 255)",
            bg: "rgb(225, 225, 229)",
            text: "rgb(77, 77, 77)",
        },
        {
            selectedBg: "rgb(223, 226, 234)",
            selectedText: "rgb(14, 15, 16)",
            bg: "rgb(46, 48, 51)",
            text: "rgb(157, 165, 182)",
        },
    ]) {
        for (const selectedIndex of [0, 1]) {
            controls.forEach((button, index) => {
                const selected = index === selectedIndex;
                button.setAttribute("aria-selected", String(selected));
                button.style.backgroundColor = selected ? theme.selectedBg : theme.bg;
                button.style.color = selected ? theme.selectedText : theme.text;
            });
            hooks.syncBarWithHostUi(bar, host);
            assert.equal(bar.style.getPropertyValue("--bcvs-bg"), theme.bg);
            assert.equal(bar.style.getPropertyValue("--bcvs-text"), theme.text);
        }
    }
});

test("video search refreshes a completed index after its freshness window", async () => {
    let requestCount = 0;
    const { dom, hooks } = evaluateFeature("videoSearch.js", {
        url: "https://chzzk.naver.com/channel-a/videos",
        utils: {
            fetchJson: async () => {
                requestCount += 1;
                return {
                    content: {
                        data: [{ videoNo: String(requestCount), videoTitle: `Video ${requestCount}` }],
                        last: true,
                    },
                };
            },
        },
        hooks: `{
            buildIndex,
            getIndex: (channelId) => repository.getIndex(channelId),
            setSearchContext: (channelId, query) => {
                currentChannelId = channelId;
                currentQuery = query;
            }
        }`,
    });

    try {
        hooks.setSearchContext("channel-a", "video");
        const first = await hooks.buildIndex("channel-a");
        assert.equal(first.complete, true);
        assert.ok(first.completedAt > 0);

        const cached = await hooks.buildIndex("channel-a");
        assert.strictEqual(cached, first);
        assert.equal(requestCount, 1);

        first.completedAt = 1;
        const refreshed = await hooks.buildIndex("channel-a");
        assert.notStrictEqual(refreshed, first);
        assert.equal(requestCount, 2);
        assert.deepEqual(
            Array.from(refreshed.videos, (video) => video.videoNo),
            ["2"]
        );
    } finally {
        dom.window.close();
    }
});

test("adblock popup leaves native scroll ownership intact across option changes", () => {
    let applyOptions;
    const { dom, hooks } = evaluateFeature("adblockPopup.js", {
        url: "https://chzzk.naver.com/live/channel-a",
        utils: {
            bindFeatureOptions(callback) {
                applyOptions = callback;
            },
        },
        hooks: "{ closeAdsPopups }",
    });
    const { document } = dom.window;
    try {
        document.body.innerHTML = '<div role="alertdialog">광고 차단 안내</div>';
        document.body.style.cssText = "overflow:hidden;padding-right:17px;color:red";
        hooks.closeAdsPopups();
        applyOptions({ adblockPopupEnabled: false });
        assert.equal(document.body.style.overflow, "hidden");
        assert.equal(document.body.style.paddingRight, "17px");
        applyOptions({ adblockPopupEnabled: true });
        document.body.style.overflowY = "auto";
        document.body.style.paddingRight = "23px";
        applyOptions({ adblockPopupEnabled: false });
        assert.equal(document.body.style.overflowY, "auto");
        assert.equal(document.body.style.paddingRight, "23px");
        assert.equal(document.body.style.color, "red");
    } finally {
        dom.window.close();
    }
});

test("monthly video detail merge reuses the shared timeline normalization without changing title fallback", () => {
    const normalizedStartMs = Date.parse("2026-07-10T10:20:30+09:00");
    const normalizedEndMs = normalizedStartMs + 42 * 1000;
    const missingEndDetail = {
        duration: 0,
        liveTitle: "  Live title fallback  ",
    };
    const detail = {
        duration: 999,
        endDate: "2026-07-12T00:00:00Z",
        publishDate: "2026-07-11T00:00:00Z",
        title: "  Detail   fallback title  ",
        videoTitle: "",
    };
    let normalizedSource = null;
    const { dom, hooks } = evaluateFeature("monthlyBroadcastTime.js", {
        url: `https://chzzk.naver.com/${"c".repeat(32)}`,
        namespaces: {
            vodTimeline: {
                normalizeVideoDetail(source) {
                    normalizedSource = source;
                    if (source === missingEndDetail) {
                        return {
                            durationSeconds: NaN,
                            endMs: NaN,
                            startMs: NaN,
                            title: "Live title fallback",
                        };
                    }
                    return {
                        durationSeconds: 42,
                        endMs: normalizedEndMs,
                        startMs: normalizedStartMs,
                        title: "normalized title must not replace the existing fallback",
                    };
                },
            },
        },
        hooks: "{ mergeVideoDetail: CheeseSpanner.monthlyBroadcastModel.mergeVideoDetail }",
    });
    const video = {
        duration: 1,
        endedAt: new Date(0),
        startedAt: new Date(0),
        startIsExact: false,
        title: "List title",
    };

    try {
        hooks.mergeVideoDetail(video, detail);

        assert.strictEqual(normalizedSource, detail);
        assert.equal(video.duration, 42);
        assert.equal(video.startedAt.getTime(), normalizedStartMs);
        assert.equal(video.endedAt.getTime(), normalizedEndMs);
        assert.equal(video.startIsExact, true);
        assert.equal(video.title, "Detail fallback title");

        const existingStart = new Date("2026-07-09T00:00:00Z");
        const existingEnd = new Date("2026-07-09T01:00:00Z");
        const videoWithoutNormalizedEnd = {
            duration: 3600,
            endedAt: existingEnd,
            startedAt: existingStart,
            startIsExact: false,
            title: "List title",
        };
        hooks.mergeVideoDetail(videoWithoutNormalizedEnd, missingEndDetail);

        assert.equal(videoWithoutNormalizedEnd.duration, 3600);
        assert.strictEqual(videoWithoutNormalizedEnd.startedAt, existingStart);
        assert.strictEqual(videoWithoutNormalizedEnd.endedAt, existingEnd);
        assert.equal(videoWithoutNormalizedEnd.startIsExact, false);
        assert.equal(videoWithoutNormalizedEnd.title, "Live title fallback");
    } finally {
        dom.window.close();
    }
});

test("monthly watch matching uses replay video number instead of live id", () => {
    const channelId = "b".repeat(32);
    const { dom, hooks } = evaluateFeature("monthlyBroadcastTime.js", {
        url: `https://chzzk.naver.com/${channelId}`,
        hooks: `{
            loadWatchHistory: (raw) => { watchHistoryEntries = normalizeWatchHistory(raw); },
            getStartWatchInfo
        }`,
    });

    try {
        hooks.loadWatchHistory({
            entries: [
                {
                    id: "live:A",
                    channelId,
                    liveId: "A",
                    replayVideoNo: "B",
                    watchedSeconds: 180,
                },
            ],
        });

        const liveIdVod = hooks.getStartWatchInfo(channelId, {
            duration: 600,
            startMs: Date.parse("2026-07-10T00:00:00Z"),
            videoNos: ["A"],
        });
        const replayVod = hooks.getStartWatchInfo(channelId, {
            duration: 600,
            startMs: Date.parse("2026-07-11T00:00:00Z"),
            videoNos: ["B"],
        });

        assert.equal(liveIdVod.seconds, 0);
        assert.equal(replayVod.seconds, 180);
        assert.equal(replayVod.percent, 30);
    } finally {
        dom.window.close();
    }
});
