const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { evalFeatureModules, waitForCondition } = require("./helpers/extension-page-fixture.js");

const repoRoot = path.join(__dirname, "..");
const CHANNEL = "a".repeat(32);
const NOW = Date.parse("2026-07-20T12:00:00+09:00");

function replay(videoNo, day = 10) {
    return {
        videoNo,
        videoType: "REPLAY",
        duration: 3600,
        liveOpenDate: `2026-07-${String(day).padStart(2, "0")} 01:00:00`,
        publishDate: `2026-07-${String(day).padStart(2, "0")} 02:00:00`,
    };
}

function pageRows(page) {
    return Array.from({ length: 30 }, (_, index) => replay(page * 30 + index + 1, 10 - page));
}

function fixture({ options = {}, fetchJson, nowMs = NOW } = {}) {
    const dom = new JSDOM("<!doctype html><body></body>", {
        url: `https://chzzk.naver.com/${CHANNEL}`,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    const { window } = dom;
    window.Date.now = () => nowMs;
    window.HTMLCanvasElement.prototype.getContext = () => null;
    for (const file of ["shared/settings.js", ...dataScripts, "shared/vodTimeline.js"]) {
        window.eval(fs.readFileSync(path.join(repoRoot, file), "utf8"));
    }
    const calls = [];
    Object.assign(window.CheeseSpanner.utils, {
        normSpace: (value) => String(value || "").trim(),
        injectStyleOnce() {},
        bindFeatureOptions() {},
        onReady() {},
        createThrottledDomSync: (callback) => callback,
        createMutationObserverSync: () => ({ disconnect() {} }),
        startPageChangeDetection: () => () => {},
        startStorageChangeListener: () => () => {},
        isVisible: (element) => element.isConnected,
        fetchJson(url, init) {
            calls.push({ url, signal: init.signal });
            return fetchJson ? fetchJson(url, init) : Promise.resolve({ content: { data: [], last: true } });
        },
    });
    evalFeatureModules(dom, "monthlyBroadcastTime");
    const source = fs.readFileSync(path.join(repoRoot, "features/monthlyBroadcastTime.js"), "utf8");
    const end = source.lastIndexOf("})();");
    window.eval(
        `${source.slice(0, end)}window.hooks = {
            calculateStats, calculateCalendarMonth, loadStats, createWidget,
            renderCachedStats, renderCalendar, navigateCalendarMonth, resetCalendarToCurrentMonth,
            getSelectedCalendarMonth, setSelectedCalendarMonth, getKstMonthInfo,
            cacheMonthInfo, getCachedMonthInfo,
            fetchVideoPageCached: repository.fetchVideoPageCached, fetchVideoDetail: repository.fetchVideoDetail,
            channelStatsCache, loadingTokens, calendarLoadingTokens, applyOptions,
            removeWidget, mountWidget,
            configure(options) { featureOptions = CheeseSpannerSettings.normalizeOptions(options); },
            setChannel(channelId) { currentChannelId = channelId; }
        };${source.slice(end)}`
    );
    const hooks = window.hooks;
    hooks.configure({ ...options, monthlyBroadcastTimeWatchEnabled: false });
    hooks.setChannel(CHANNEL);
    return { dom, window, hooks, calls };
}

async function stats(f) {
    const token = Symbol();
    f.hooks.loadingTokens.set(CHANNEL, token);
    return f.hooks.calculateStats(CHANNEL, token);
}

async function calendar(f, year = 2026, month = 7) {
    const token = Symbol();
    f.hooks.calendarLoadingTokens.set(CHANNEL, token);
    return f.hooks.calculateCalendarMonth(CHANNEL, year, month, token);
}

function mount(f) {
    const widget = f.hooks.createWidget();
    f.window.document.body.append(widget);
    return widget;
}

function flush() {
    return new Promise((resolve) => setImmediate(resolve));
}

test("an unsuccessful broadcast list cannot cache an empty calendar or statistics", async (t) => {
    let response = { code: 503, content: { data: [], last: true } };
    const f = fixture({ fetchJson: async () => response });
    t.after(() => f.dom.window.close());
    const widget = mount(f);
    await f.hooks.loadStats(CHANNEL);
    assert.equal(widget.dataset.state, "error");
    assert.equal(f.hooks.channelStatsCache.has(CHANNEL), false);

    response = { code: 200, content: {} };
    await assert.rejects(calendar(f));
    response = { code: 200, content: { data: [], last: true } };
    await f.hooks.loadStats(CHANNEL);
    assert.equal(f.hooks.channelStatsCache.get(CHANNEL).month.broadcastDayCount, 0);
    assert.equal((await calendar(f)).partial, false);
    assert.equal(f.calls.length, 3, "only the valid empty result is shared");
});

test("a calendar start estimated in another broadcast's start minute keeps its own replay", async (t) => {
    const estimated = {
        videoNo: 101,
        videoType: "REPLAY",
        videoTitle: "첫 방송",
        duration: 3600,
        publishDate: "2026-07-10 21:00:00",
    };
    const exact = {
        videoNo: 102,
        videoType: "REPLAY",
        videoTitle: "두 번째 방송",
        duration: 3600,
        liveOpenDate: "2026-07-10 20:00:30",
    };
    const f = fixture({
        fetchJson: async (url) =>
            url.includes("/v2/videos/")
                ? { code: 503, content: null }
                : { code: 200, content: { data: [exact, estimated], last: true } },
    });
    t.after(() => f.dom.window.close());
    const month = await calendar(f);
    const rows = month.startsByDate["2026-07-10"];
    assert.deepEqual(
        Array.from(rows, (row) => [row.title, row.exact, Array.from(row.videoNos)]),
        [
            ["두 번째 방송", true, ["102"]],
            ["첫 방송", false, ["101"]],
        ]
    );
    const widget = mount(f);
    f.hooks.renderCalendar(widget, month);
    const links = widget.querySelectorAll('[data-date-key="2026-07-10"] .bcmb-day-tip-item');
    assert.deepEqual(Array.from(links, (link) => new URL(link.href).pathname).sort(), ["/video/101", "/video/102"]);
});

for (const calculate of [stats, calendar]) {
    test(`monthly ${calculate.name} colors the days covered by Arisa's split replays while keeping totals on the start date`, async (t) => {
        // Public API fields measured on 2026-09-15; publication time is not the broadcast end.
        const videos = [
            { videoNo: 15195598, duration: 61201, publishDate: "2026-09-15 07:37:03" },
            { videoNo: 15188564, duration: 61200, publishDate: "2026-09-14 13:00:01" },
            { videoNo: 15173970, duration: 61199, publishDate: "2026-09-13 12:17:10" },
        ].map((video) => ({ ...video, videoType: "REPLAY" }));
        const f = fixture({
            nowMs: Date.parse("2026-09-15T15:00:00+09:00"),
            fetchJson: async (url) => {
                if (url.includes("/service/v2/videos/")) {
                    const video = videos.find((row) => String(row.videoNo) === url.split("/").pop());
                    assert.ok(video);
                    return { content: { ...video, liveOpenDate: "2026-09-12 19:00:57" } };
                }
                return { content: { data: videos, last: true } };
            },
        });
        t.after(() => {
            f.hooks.removeWidget();
            f.dom.window.close();
        });
        const result = await calculate(f, 2026, 9);
        const month = calculate === stats ? result.month : result;
        const widget = mount(f);
        f.hooks.renderCalendar(widget, month);

        for (const day of [12, 13, 14]) {
            assert.equal(
                widget.querySelector(`[data-date-key="2026-09-${day}"]`).dataset.hasBroadcast,
                "1",
                `September ${day} must be colored`
            );
        }
        for (const day of [11, 15, 16]) {
            assert.equal(widget.querySelector(`[data-date-key="2026-09-${day}"]`).dataset.hasBroadcast, undefined);
        }
        assert.equal(month.broadcastDayCount, 3);
        assert.deepEqual(JSON.parse(JSON.stringify(month.dailySeconds)), { "2026-09-12": 51 * 3600 });
        const startDay = widget.querySelector('[data-date-key="2026-09-12"]');
        assert.equal(startDay.querySelectorAll(".bcmb-day-tip-item").length, 1);
        assert.match(startDay.textContent, /19:00 - 22:00 \(9\/14\) · 51시간/);
        assert.equal(startDay.dataset.videoNo, "15173970");
        assert.equal(widget.querySelector(".bcmb-calendar-count").textContent, "총 방송 51시간");
        assert.equal(widget.querySelector('[data-date-key="2026-09-13"]').dataset.level, "9");
        assert.equal(f.calls.length, 4, "coverage must reuse the existing list and detail requests");
    });
}

test("monthly calendar carries split broadcast colors across months without moving the start-date totals", async (t) => {
    const f = fixture({
        fetchJson: async () => ({
            content: {
                data: [3, 2, 1].map((videoNo) => ({
                    videoNo,
                    videoType: "REPLAY",
                    duration: 17 * 3600,
                    liveOpenDate: "2026-06-29 19:00:00",
                })),
                last: true,
            },
        }),
    });
    t.after(() => {
        f.hooks.removeWidget();
        f.dom.window.close();
    });
    const widget = mount(f);
    const june = await calendar(f, 2026, 6);
    const july = await calendar(f);
    f.hooks.renderCalendar(widget, july);
    assert.equal(widget.querySelector('[data-date-key="2026-07-01"]').dataset.hasBroadcast, "1");
    assert.equal(widget.querySelector('[data-date-key="2026-07-02"]').dataset.hasBroadcast, undefined);
    assert.equal(july.broadcastDayCount, 1);
    assert.equal(july.dailySeconds["2026-07-01"], undefined);
    assert.equal(july.startsByDate["2026-07-01"], undefined);
    assert.equal(june.dailySeconds["2026-06-29"], 51 * 3600);
    assert.equal(june.broadcastDayCount, 2);
    assert.equal(f.calls.length, 1, "changing months must reuse the fetched page");
});

test("monthly broadcast coverage excludes the ending midnight and future dates", (t) => {
    const f = fixture();
    t.after(() => f.dom.window.close());
    const model = f.window.CheeseSpanner.monthlyBroadcastModel;
    const month = model.getKstMonthInfo();
    const videos = model.extractVideos({
        content: {
            data: [
                { ...replay(1), liveOpenDate: "2026-07-10 23:00:00", duration: 3600 },
                { ...replay(2), liveOpenDate: "2026-07-20 11:00:00", duration: 48 * 3600 },
            ],
        },
    });
    for (const video of videos) model.addMonthStart(video, month, NOW);
    model.finalizeMonthInfo(month);
    const widget = mount(f);
    f.hooks.renderCalendar(widget, month);
    assert.equal(widget.querySelector('[data-date-key="2026-07-10"]').dataset.hasBroadcast, "1");
    assert.equal(widget.querySelector('[data-date-key="2026-07-11"]').dataset.hasBroadcast, undefined);
    assert.equal(widget.querySelector('[data-date-key="2026-07-20"]').dataset.hasBroadcast, "1");
    assert.equal(widget.querySelector('[data-date-key="2026-07-21"]').dataset.hasBroadcast, undefined);
    assert.equal(month.broadcastDayCount, 2);
});

test("calendar Escape dismisses focus and hover previews and returns focus from the previous month button", (t) => {
    const f = fixture();
    t.after(() => {
        f.hooks.removeWidget();
        f.dom.window.close();
    });
    const widget = mount(f);
    const calendar = widget.querySelector(".bcmb-calendar");
    const previous = widget.querySelector('[data-bcmb-nav="-1"]');
    const key = (target, name) =>
        target.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    function check(open) {
        assert.equal(widget.getAttribute("aria-expanded"), String(open));
        assert.equal(calendar.getAttribute("aria-hidden"), String(!open));
        assert.equal(calendar.hidden, !open);
    }
    check(false);
    widget.focus();
    check(true);
    key(widget, "Enter");
    check(true);
    widget.dispatchEvent(new f.window.Event("mouseenter"));
    previous.focus();
    key(previous, "Escape");
    assert.equal(f.window.document.activeElement, widget);
    check(false);
    widget.dispatchEvent(new f.window.Event("mouseleave"));
    check(false);
    key(widget, " ");
    check(true);
    key(widget, "Escape");
    check(false);
    widget.blur();
    widget.dispatchEvent(new f.window.Event("mouseenter"));
    check(true);
    widget.dispatchEvent(new f.window.Event("mouseleave"));
    check(false);
});

test("leaving a preview resets only a selected past month and never starts an initial lookup", async (t) => {
    const f = fixture();
    t.after(() => {
        f.hooks.removeWidget();
        f.dom.window.close();
    });
    const widget = mount(f);
    const calendar = widget.querySelector(".bcmb-calendar");
    const hover = (type) => widget.dispatchEvent(new f.window.Event(type));
    hover("mouseenter");
    hover("mouseleave");
    await flush();
    assert.equal(f.calls.length, 0);
    assert.equal(f.hooks.getSelectedCalendarMonth(widget), null);

    f.hooks.setSelectedCalendarMonth(widget, 2026, 7);
    f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo());
    f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo(NOW, 2026, 6));
    for (const focus of [false, true]) {
        hover("mouseenter");
        if (focus) widget.focus();
        const previous = widget.querySelector('[data-bcmb-nav="-1"]');
        previous.click();
        previous.dispatchEvent(
            new f.window.MouseEvent("mouseout", { bubbles: true, relatedTarget: f.window.document.body })
        );
        hover("mouseleave");
        if (focus) {
            assert.equal(calendar.hidden, false);
            assert.equal(widget.dataset.calendarMonth, "6");
            widget.blur();
        }
        assert.equal(calendar.hidden, true);
        assert.equal(widget.dataset.calendarMonth, "7");
    }
    assert.equal(f.calls.length, 0);
});

function pendingCalendarFixture() {
    return fixture({
        fetchJson: (_url, { signal }) =>
            new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
                    once: true,
                });
            }),
    });
}

test("closing a calendar preview cancels a pending past month and restores the current summary", async (t) => {
    const f = pendingCalendarFixture();
    t.after(() => {
        f.hooks.removeWidget();
        f.dom.window.close();
    });
    const widget = mount(f);
    const calendar = widget.querySelector(".bcmb-calendar");
    const previous = widget.querySelector('[data-bcmb-nav="-1"]');
    f.hooks.setSelectedCalendarMonth(widget, 2026, 7);
    f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo());
    widget.dispatchEvent(new f.window.Event("mouseenter"));
    previous.click();
    await flush();
    assert.equal(calendar.dataset.loading, "1");
    assert.notEqual(widget.dataset.open, "1");
    f.window.document.body.click();
    await flush();
    assert.ok(calendar.hidden);
    assert.equal(f.calls[0].signal.aborted, true);
    assert.equal(f.hooks.calendarLoadingTokens.has(CHANNEL), false);
    assert.equal(widget.querySelector(".bcmb-calendar-month").textContent, "2026.07");
    assert.match(widget.querySelector(".bcmb-label").textContent, /^7월/);
});

test("calendar navigation keeps Escape available when loading or returning to the current month", async (t) => {
    const f = fixture();
    t.after(() => {
        f.hooks.removeWidget();
        f.dom.window.close();
    });
    const widget = mount(f);
    const calendar = widget.querySelector(".bcmb-calendar");
    const previous = widget.querySelector('[data-bcmb-nav="-1"]');
    const next = widget.querySelector('[data-bcmb-nav="1"]');
    const escape = () =>
        f.window.document.activeElement.dispatchEvent(
            new f.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
        );
    f.hooks.setSelectedCalendarMonth(widget, 2026, 7);
    f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo());
    widget.focus();
    previous.focus();
    previous.click();
    assert.ok(previous.disabled);
    assert.ok(f.window.document.activeElement === widget);
    escape();
    await flush();
    assert.ok(calendar.hidden);
    assert.equal(widget.dataset.calendarMonth, "7");

    f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo(NOW, 2026, 6));
    widget.click();
    previous.focus();
    previous.click();
    assert.ok(f.window.document.activeElement === previous, "enabled navigation keeps its focus");
    next.focus();
    next.click();
    assert.ok(next.disabled);
    assert.ok(f.window.document.activeElement === widget);
    escape();
    assert.ok(calendar.hidden);
});

test("calendar navigation keys keep the calendar open and allow native button activation", async (t) => {
    const f = fixture();
    t.after(() => {
        f.hooks.removeWidget();
        f.dom.window.close();
    });
    const widget = mount(f);
    f.hooks.setSelectedCalendarMonth(widget, 2026, 7);
    f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo(NOW, 2026, 6));
    widget.click();
    assert.equal(widget.getAttribute("data-open"), "1");
    const previous = widget.querySelector('[data-bcmb-nav="-1"]');
    for (const key of ["Enter", " "]) {
        const event = new f.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        previous.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false, "native navigation activation must remain available");
        assert.equal(widget.getAttribute("data-open"), "1");
    }
    previous.click();
    await flush();
    assert.equal(widget.querySelector(".bcmb-calendar-month").textContent, "2026.06");
    assert.equal(widget.getAttribute("data-open"), "1");
});

for (const [averageLimit, calendarLimit] of [
    [1, 3],
    [3, 1],
]) {
    test(`monthly average cap ${averageLimit} and calendar cap ${calendarLimit} stay independent`, async () => {
        const f = fixture({
            options: {
                monthlyBroadcastTimeMaxPages: averageLimit,
                monthlyBroadcastTimeMaxCalendarPages: calendarLimit,
            },
            fetchJson: async (url) => ({
                content: { data: pageRows(Number(new URL(url).searchParams.get("page"))), last: false },
            }),
        });
        try {
            const result = await stats(f);
            assert.equal(result.totalSeconds, averageLimit * 30 * 3600);
            assert.equal(
                Object.values(result.month.dailySeconds).reduce((a, b) => a + b, 0),
                calendarLimit * 30 * 3600
            );
            assert.equal(result.pagesLoaded, averageLimit);
            assert.equal(result.month.pagesLoaded, calendarLimit);
            assert.equal(result.month.partial, true);
            assert.equal(result.complete, false);
            assert.equal(f.calls.length, Math.max(averageLimit, calendarLimit));
        } finally {
            f.dom.window.close();
        }
    });
}

for (const calculate of [stats, calendar]) {
    test(`monthly ${calculate.name} continues after filtering an invalid row and recognizes the final capped page`, async () => {
        const f = fixture({
            options: { monthlyBroadcastTimeMaxPages: 2, monthlyBroadcastTimeMaxCalendarPages: 2 },
            fetchJson: async (url) => {
                const page = Number(new URL(url).searchParams.get("page"));
                const data = pageRows(page);
                if (page === 0) data[0].duration = 0;
                // Exercise the existing row-count contract when pagination metadata is absent.
                return { content: page === 0 ? { data } : { data, last: true } };
            },
        });
        try {
            const result = await calculate(f);
            const month = calculate === stats ? result.month : result;
            assert.equal(f.calls.length, 2);
            assert.equal(
                Object.values(month.dailySeconds).reduce((a, b) => a + b, 0),
                59 * 3600
            );
            assert.equal(month.partial, false);
            if (calculate === stats) assert.equal(result.complete, true);
        } finally {
            f.dom.window.close();
        }
    });
}

test("monthly channel with no recent replays preserves its selected past month on rerender", () => {
    const f = fixture();
    try {
        const widget = mount(f);
        f.hooks.channelStatsCache.set(CHANNEL, {
            month: f.hooks.getKstMonthInfo(),
            replayCount: 0,
            totalSeconds: 0,
            fetchedAt: NOW,
        });
        f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo(NOW, 2026, 6));
        f.hooks.setSelectedCalendarMonth(widget, 2026, 6);
        f.hooks.renderCachedStats(widget, CHANNEL);
        assert.equal(f.hooks.getSelectedCalendarMonth(widget).month, 6);
        assert.equal(widget.querySelector(".bcmb-calendar-month").textContent, "2026.06");
    } finally {
        f.dom.window.close();
    }
});

test("monthly list timeout displays an error instead of leaving an idle loading state", async () => {
    const f = fixture({
        fetchJson: async () => {
            const error = new Error("timeout");
            error.name = "AbortError";
            throw error;
        },
    });
    try {
        const widget = mount(f);
        await f.hooks.loadStats(CHANNEL);
        assert.equal(widget.dataset.state, "error");
        assert.equal(f.hooks.loadingTokens.has(CHANNEL), false);
    } finally {
        f.dom.window.close();
    }
});

for (const resource of ["page", "detail"]) {
    test(`monthly shared ${resource} request survives one consumer cancelling`, async () => {
        let resolve;
        const f = fixture({
            fetchJson: (_url, { signal }) =>
                new Promise((done, reject) => {
                    resolve = done;
                    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
                        once: true,
                    });
                }),
        });
        const request = (signal) =>
            resource === "page"
                ? f.hooks.fetchVideoPageCached(CHANNEL, 0, { signal })
                : f.hooks.fetchVideoDetail("123", { signal });
        try {
            const first = new AbortController();
            const second = new AbortController();
            const firstPromise = request(first.signal);
            const secondPromise = request(second.signal);
            const rejection = assert.rejects(firstPromise, { name: "AbortError" });
            first.abort();
            await rejection;
            assert.equal(f.calls.length, 1);
            assert.equal(f.calls[0].signal.aborted, false);
            resolve({ content: { data: [], last: true } });
            await secondPromise;
            await request(second.signal);
            assert.equal(f.calls.length, 1);
        } finally {
            f.dom.window.close();
        }
    });
}

test("monthly month cache expires and older stats cannot replace a refreshed calendar", () => {
    const f = fixture();
    try {
        const widget = mount(f);
        const oldMonth = f.hooks.getKstMonthInfo();
        const refreshedMonth = f.hooks.getKstMonthInfo();
        refreshedMonth.dailySeconds["2026-07-10"] = 3600;
        f.hooks.channelStatsCache.set(CHANNEL, { month: oldMonth, replayCount: 0, totalSeconds: 0, fetchedAt: NOW });
        f.window.Date.now = () => NOW + 1000;
        f.hooks.cacheMonthInfo(CHANNEL, refreshedMonth);
        f.hooks.renderCachedStats(widget, CHANNEL);
        assert.strictEqual(f.hooks.getCachedMonthInfo(CHANNEL, 2026, 7), refreshedMonth);
        f.window.Date.now = () => NOW + 11 * 60 * 1000;
        assert.equal(f.hooks.getCachedMonthInfo(CHANNEL, 2026, 7), null);
    } finally {
        f.dom.window.close();
    }
});

test("monthly cached page traversal does not repeat requests or page pacing delays", async () => {
    const f = fixture({
        fetchJson: async (url) => {
            const page = Number(new URL(url).searchParams.get("page"));
            return { content: { data: pageRows(page), last: page === 1 } };
        },
    });
    let delays = 0;
    const setTimeout = f.window.setTimeout.bind(f.window);
    f.window.setTimeout = (callback, delay) => {
        if (delay === 80) delays++;
        return setTimeout(callback, delay);
    };
    try {
        await stats(f);
        const firstCalls = f.calls.length;
        const firstDelays = delays;
        const month = await calendar(f);
        assert.equal(month.partial, false);
        assert.equal(firstCalls, 2);
        assert.equal(firstDelays, 1);
        assert.equal(f.calls.length, firstCalls);
        assert.equal(delays, firstDelays);
    } finally {
        f.dom.window.close();
    }
});

for (const resource of ["page", "detail"]) {
    test(`monthly cancelled ${resource} request cannot evict its replacement`, async () => {
        const pending = [];
        const f = fixture({
            fetchJson: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
        });
        const request = (signal) =>
            resource === "page"
                ? f.hooks.fetchVideoPageCached(CHANNEL, 0, { signal })
                : f.hooks.fetchVideoDetail("123", { signal });
        try {
            const controller = new AbortController();
            const first = request(controller.signal);
            const rejected = assert.rejects(first, { name: "AbortError" });
            await flush();
            controller.abort();
            await rejected;
            assert.equal(f.calls[0].signal.aborted, true);
            const replacement = request();
            await flush();
            assert.equal(f.calls.length, 2);
            pending[0].reject(new DOMException("Aborted", "AbortError"));
            await flush();
            pending[1].resolve({ content: { data: [], last: true } });
            await replacement;
            await request();
            assert.equal(f.calls.length, 2);
        } finally {
            f.dom.window.close();
        }
    });
}

test("monthly closing a pending past month restores the cached current month and cancels unused work", async () => {
    const f = pendingCalendarFixture();
    try {
        const widget = mount(f);
        f.hooks.setSelectedCalendarMonth(widget, 2026, 7);
        f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo());
        const pending = f.hooks.navigateCalendarMonth(widget, -1);
        await flush();
        assert.equal(widget.querySelector(".bcmb-calendar").dataset.loading, "1");
        f.hooks.resetCalendarToCurrentMonth(widget);
        await pending;
        assert.equal(f.calls[0].signal.aborted, true);
        assert.equal(f.hooks.calendarLoadingTokens.has(CHANNEL), false);
        assert.equal(widget.querySelector(".bcmb-calendar-month").textContent, "2026.07");
        assert.equal(widget.querySelector(".bcmb-calendar").dataset.loading, "0");
    } finally {
        f.dom.window.close();
    }
});

test("monthly displays partial coverage even when no replay in the requested month was reached", async () => {
    const f = fixture({
        options: { monthlyBroadcastTimeMaxCalendarPages: 1 },
        fetchJson: async () => ({ content: { data: pageRows(0), last: false } }),
    });
    try {
        const widget = mount(f);
        f.hooks.setSelectedCalendarMonth(widget, 2026, 7);
        await f.hooks.navigateCalendarMonth(widget, -1);
        assert.equal(widget.querySelector(".bcmb-calendar-month").textContent, "2026.06");
        assert.equal(widget.querySelector(".bcmb-calendar-limit").hidden, false);
        assert.match(widget.querySelector(".bcmb-calendar-limit").textContent, /일부만 표시/);
        assert.equal(widget.querySelectorAll('.bcmb-day[aria-label$="방송 여부 미확인"]').length, 30);
        assert.equal(widget.querySelectorAll(".bcmb-day[data-video-no]").length, 0);
        f.hooks.cacheMonthInfo(CHANNEL, f.hooks.getKstMonthInfo());
        f.hooks.resetCalendarToCurrentMonth(widget);
        assert.equal(widget.querySelector(".bcmb-calendar-limit").hidden, true);
    } finally {
        f.dom.window.close();
    }
});

test("monthly disabling the calendar avoids scanning beyond the average cap", async () => {
    const f = fixture({
        options: {
            monthlyBroadcastTimeCalendarEnabled: false,
            monthlyBroadcastTimeMaxPages: 1,
            monthlyBroadcastTimeMaxCalendarPages: 3,
        },
        fetchJson: async () => ({ content: { data: pageRows(0), last: false } }),
    });
    try {
        const result = await stats(f);
        assert.equal(f.calls.length, 1);
        assert.equal(result.totalSeconds, 30 * 3600);
    } finally {
        f.dom.window.close();
    }
});

test("monthly average stops at its date boundary while the calendar continues without duplicate requests", async () => {
    const f = fixture({
        options: {
            monthlyBroadcastTimeWindowDays: 1,
            monthlyBroadcastTimeMaxPages: 5,
            monthlyBroadcastTimeMaxCalendarPages: 3,
        },
        fetchJson: async (url) => {
            const page = Number(new URL(url).searchParams.get("page"));
            const data = pageRows(page).map((video) => replay(video.videoNo, page === 0 ? 20 : 18 - page));
            return { content: { data, last: false } };
        },
    });
    try {
        const result = await stats(f);
        assert.equal(result.complete, true);
        assert.equal(result.pagesLoaded, 2);
        assert.equal(result.totalSeconds, 30 * 3600);
        assert.equal(result.month.pagesLoaded, 3);
        assert.equal(result.month.partial, true);
        assert.equal(
            Object.values(result.month.dailySeconds).reduce((a, b) => a + b, 0),
            90 * 3600
        );
        assert.equal(f.calls.length, 3);
    } finally {
        f.dom.window.close();
    }
});

test("monthly applying a new page limit remounts and reloads without duplicating the widget", async () => {
    const f = fixture({
        options: { monthlyBroadcastTimeMaxPages: 1, monthlyBroadcastTimeMaxCalendarPages: 1 },
        fetchJson: async (url) => {
            const page = Number(new URL(url).searchParams.get("page"));
            return { content: { data: pageRows(page), last: page === 1 } };
        },
    });
    try {
        f.window.document.body.innerHTML =
            '<main><section><div><button type="button">팔로우</button></div></section></main>';
        for (const element of f.window.document.querySelectorAll("main, section, div, button")) {
            element.getBoundingClientRect = () => ({
                width: 280,
                height: 42,
                top: 24,
                left: 300,
                right: 580,
                bottom: 66,
            });
        }
        f.hooks.setChannel(null);
        f.hooks.mountWidget();
        await flush();
        const oldWidget = f.window.document.getElementById("cheese-spanner-monthly-broadcast-time");
        assert.ok(oldWidget);
        const options = f.window.CheeseSpannerSettings.normalizeOptions({
            monthlyBroadcastTimeMaxPages: 1,
            monthlyBroadcastTimeMaxCalendarPages: 2,
        });
        f.hooks.applyOptions(options);
        assert.equal(oldWidget.isConnected, false);
        await waitForCondition(
            () => f.window.document.getElementById("cheese-spanner-monthly-broadcast-time")?.dataset.state === "ready"
        );
        const widgets = f.window.document.querySelectorAll("#cheese-spanner-monthly-broadcast-time");
        assert.equal(widgets.length, 1);
        assert.equal(widgets[0].dataset.state, "ready");
        assert.equal(widgets[0].querySelector(".bcmb-calendar-limit").hidden, true);
        assert.equal(f.calls.length, 3);
        f.hooks.applyOptions({ ...options, monthlyBroadcastTimeEnabled: false });
        assert.equal(f.window.document.getElementById("cheese-spanner-monthly-broadcast-time"), null);
    } finally {
        f.hooks.removeWidget();
        f.dom.window.close();
    }
});

// R1-25 (r5): two 17-hour segments of one broadcast inside the current month, 07-15 10:00 ~ 07-16 20:00.
function splitWidgetFixture({ failDetails }) {
    const startMs = Date.parse("2026-07-15T10:00:00+09:00");
    const kst = (ms) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
    const rows = [0, 1].map((index) => ({
        videoNo: 700 + index,
        videoType: "REPLAY",
        duration: 61200,
        publishDate: kst(startMs + (index + 1) * 61200 * 1000 + 5 * 60000),
    }));
    return fixture({
        options: { monthlyBroadcastTimeCalendarEnabled: false, monthlyBroadcastTimeWindowDays: 30 },
        fetchJson: async (url) => {
            if (url.includes("/service/v2/videos/")) {
                if (failDetails) throw new Error("detail unavailable");
                const videoNo = Number(url.split("/").pop());
                const row = rows.find((candidate) => candidate.videoNo === videoNo);
                return {
                    content: {
                        ...row,
                        liveOpenDate: kst(startMs),
                        nextVideo: videoNo === 701 ? { videoNo: 700, duration: 61200 } : null,
                    },
                };
            }
            return { content: { data: [...rows].reverse(), last: true } };
        },
    });
}

function widgetText(widget) {
    return {
        state: widget.dataset.state,
        value: widget.querySelector(".bcmb-value").textContent,
        meta: widget.querySelector(".bcmb-meta").textContent,
    };
}

test("monthly recent total keeps a zero lower bound visibly incomplete instead of the month summary", async (t) => {
    const f = splitWidgetFixture({ failDetails: true });
    t.after(() => f.dom.window.close());
    const widget = mount(f);
    await f.hooks.loadStats(CHANNEL);

    const stats = f.hooks.channelStatsCache.get(CHANNEL);
    assert.equal(stats.totalSeconds, 0);
    assert.equal(stats.complete, false);
    const shown = widgetText(widget);
    assert.notEqual(shown.state, "empty", "an unconfirmed window is not an empty one");
    assert.equal(shown.value, "0분/일", "the recent window's own average, not the month's");
    assert.match(shown.meta, /\+/, "the zero is shown as a lower bound");
    assert.doesNotMatch(shown.meta, /34시간/, "the month estimate does not replace the recent total");
});

test("monthly recent total shows the exact recent average when the same split details are read", async (t) => {
    // Contrast: readable details give the complete 34 hours over the 30-day window.
    const f = splitWidgetFixture({ failDetails: false });
    t.after(() => f.dom.window.close());
    const widget = mount(f);
    await f.hooks.loadStats(CHANNEL);

    assert.equal(f.hooks.channelStatsCache.get(CHANNEL).complete, true);
    assert.deepEqual(widgetText(widget), {
        state: "ready",
        value: "1시간 8분/일",
        meta: "총 34시간 · 2개 다시보기",
    });
});

test("monthly recent total keeps the month summary for an exactly empty window", async (t) => {
    // Contrast: no replays at all is complete, so the existing empty month summary stays.
    const f = fixture({ options: { monthlyBroadcastTimeCalendarEnabled: false } });
    t.after(() => f.dom.window.close());
    const widget = mount(f);
    await f.hooks.loadStats(CHANNEL);

    assert.equal(f.hooks.channelStatsCache.get(CHANNEL).complete, true);
    assert.equal(widgetText(widget).state, "empty");
    assert.equal(widgetText(widget).meta, "다시보기 없음");
});
