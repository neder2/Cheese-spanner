const { dataScripts } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const test = require("node:test");
const {
    createDom,
    createFakeChrome,
    evalRepoScript,
    dispatch,
    readRepoFile,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const STORAGE_KEY = "betterChzzkLiveWatchHistory";
const NOW = Date.parse("2026-09-14T12:00:00+09:00");

function entry(id, title, date, seconds) {
    const start = Date.parse(`${date}T10:00:00+09:00`);
    return {
        id,
        channelId: id.slice(5),
        channelName: title,
        title,
        firstWatchedAt: start,
        lastWatchedAt: start + seconds * 1000,
        watchedSeconds: seconds,
        dailySeconds: { [date]: seconds },
        sessions: 1,
    };
}

async function openHistory(t, amendHistory = () => {}, expectedVisibleCount = 2) {
    const history = {
        entries: {
            "live:alpha": entry("live:alpha", "같은 방송 제목", "2026-09-10", 600),
            "live:beta": entry("live:beta", "같은 방송 제목", "2026-09-11", 300),
            "live:august": entry("live:august", "지난달 기록", "2026-08-10", 900),
        },
    };
    amendHistory(history);
    const chrome = createFakeChrome({ local: { [STORAGE_KEY]: history } });
    const dom = createDom("history.html", "history.html", chrome);
    t.after(async () => {
        // Fake Chrome delivers callbacks on the next task, including after a failed assertion.
        await new Promise((resolve) => setTimeout(resolve, 0));
        dom.window.close();
    });
    dom.window.Date.now = () => NOW;
    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "shared", "data.js");
    evalRepoScript(dom, "shared", "donationHistory.js");
    evalRepoScript(dom, "shared", "vodTimeline.js");
    evalRepoScript(dom, "history.js");
    await waitForCondition(() => dom.window.document.querySelectorAll(".history-item").length === expectedVisibleCount);
    const document = dom.window.document;
    const row = (id) =>
        Array.from(document.querySelectorAll(".history-item")).find((item) => item.dataset.entryId === id);
    return { dom, chrome, document, row, history };
}

test("an open history page applies recent updates without re-reading unrelated rows and honors a full deletion", async (t) => {
    const { dom, chrome, row } = await openHistory(t, (history) => {
        history.updatedAt = 10;
    });
    const { recentKey } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
    const get = chrome.storage.local.get.bind(chrome.storage.local);
    let reads = 0;
    chrome.storage.local.get = (keys, callback) => {
        if ([keys].flat().includes(STORAGE_KEY)) reads++;
        get(keys, callback);
    };
    const notify = (changes) => {
        for (const listener of chrome.testState.storageChangeListeners) listener(changes, "local");
    };
    const recent = {
        baseUpdatedAt: 10,
        updatedAt: 11,
        entries: { "live:alpha": entry("live:alpha", "새 방송 제목", "2026-09-10", 750) },
    };
    chrome.testState.local[recentKey] = recent;
    notify({ [recentKey]: { newValue: recent } });
    await waitForCondition(() => row("live:alpha")?.textContent.includes("새 방송 제목"));
    assert.ok(row("live:beta"));
    assert.equal(reads, 0);
    const empty = { updatedAt: 12, entries: {} };
    chrome.testState.local[STORAGE_KEY] = empty;
    chrome.testState.local[recentKey] = null;
    notify({ [STORAGE_KEY]: { newValue: empty }, [recentKey]: { oldValue: recent, newValue: null } });
    await waitForCondition(() => !row("live:alpha") && !row("live:beta"));
    assert.equal(reads, 1);
});

test("history checks for a missed deletion on return without rebuilding unchanged rows", async (t) => {
    const { dom, chrome, document, row } = await openHistory(t, (history) => {
        history.updatedAt = 10;
    });
    const { database, readType } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
    // The database commit succeeds but the local revision stays at 10. No onChanged event.
    chrome.testState.local[STORAGE_KEY] = { database, updatedAt: 10 };
    const requests = [];
    chrome.runtime.sendMessage = (message, respond) => {
        assert.equal(message.type, readType);
        requests.push({ since: message.since, respond });
    };
    const visibility = (hidden) => {
        Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
        document.dispatchEvent(new dom.window.Event("visibilitychange"));
    };
    const before = row("live:alpha");
    visibility(true);
    await new Promise(setImmediate);
    assert.equal(requests.length, 0);
    visibility(false);
    await waitForCondition(() => requests.length === 1);
    requests[0].respond({ ok: true, history: { updatedAt: 10, partial: true, entries: {} } });
    await new Promise(setImmediate);
    assert.equal(row("live:alpha"), before);

    dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pagehide", { persisted: true }));
    visibility(true);
    visibility(false);
    dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pageshow", { persisted: true }));
    await waitForCondition(() => requests.length === 2);
    requests[1].respond({ ok: true, history: { updatedAt: 11, partial: true, entries: { "live:alpha": null } } });
    await waitForCondition(() => !row("live:alpha"));
    assert.ok(row("live:beta"));
    assert.equal(dom.window.getUniqueWatchSecondsForScope(), 1200);
    assert.deepEqual(
        requests.map((request) => request.since),
        [10, 10]
    );
});

test("a reissued notice joins the return read only when it covers the requested revision", async (t) => {
    const { dom, chrome, document, row } = await openHistory(t, (history) => {
        history.updatedAt = 10;
    });
    const { database } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
    const requests = [];
    chrome.runtime.sendMessage = (message, respond) => requests.push({ message, respond });
    const resumeAndNotify = async (revision) => {
        const state = chrome.testState.local;
        state[STORAGE_KEY] = { database, updatedAt: revision - 1 };
        const event = (name) => new dom.window.PageTransitionEvent(name, { persisted: true });
        dom.window.dispatchEvent(event("pagehide"));
        dom.window.dispatchEvent(event("pageshow"));
        await waitForCondition(() => requests.length === 1);
        const newValue = { database, updatedAt: revision };
        state[STORAGE_KEY] = newValue;
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ [STORAGE_KEY]: { newValue } }, "local");
        }
        await new Promise(setImmediate);
        assert.equal(requests.length, 1);
        return requests.shift();
    };
    const first = await resumeAndNotify(11);
    assert.equal(first.message.since, 10);
    first.respond({ ok: true, history: { updatedAt: 11, partial: true, entries: { "live:alpha": null } } });
    await waitForCondition(() => !row("live:alpha"));
    assert.ok(row("live:beta"));
    const second = await resumeAndNotify(12);
    assert.equal(second.message.since, 11);
    second.respond({ ok: true, history: { updatedAt: 11, partial: true, entries: {} } });
    await waitForCondition(() => requests.length === 1);
    assert.equal(requests[0].message.since, 11);
    requests.shift().respond({ ok: true, history: { updatedAt: 12, entries: {} } });
    await waitForCondition(() => !document.querySelector(".history-item"));
    assert.equal(dom.window.getUniqueWatchSecondsForScope(), 0);
});

test("a hidden history page defers database notices, catches up once and discards a late read after deletion", async (t) => {
    const { dom, chrome, document, row } = await openHistory(t, (history) => {
        history.updatedAt = 10;
    });
    const { database, readType } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
    let hidden = true;
    Object.defineProperty(document, "hidden", { get: () => hidden });
    const notify = (updatedAt) => {
        const marker = { database, updatedAt };
        chrome.testState.local[STORAGE_KEY] = marker;
        for (const listener of chrome.testState.storageChangeListeners) {
            listener({ [STORAGE_KEY]: { newValue: marker } }, "local");
        }
    };
    const requests = [];
    chrome.runtime.sendMessage = (message, reply) => {
        assert.equal(message.type, readType);
        requests.push({ since: message.since, reply });
    };
    for (let time = 11; time <= 19; time++) notify(time);
    await new Promise(setImmediate);
    assert.equal(requests.length, 0);
    assert.ok(row("live:alpha"));
    hidden = false;
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await waitForCondition(() => requests.length);
    assert.deepEqual(
        requests.map((r) => r.since),
        [10]
    );
    const newer = entry("live:beta", "누적 반영", "2026-09-11", 400);
    requests[0].reply({
        ok: true,
        history: {
            updatedAt: 19,
            partial: true,
            entries: {
                "live:alpha": null,
                "live:beta": newer,
            },
        },
    });
    await waitForCondition(() => !row("live:alpha") && row("live:beta")?.textContent.includes("누적 반영"));
    assert.equal(dom.window.getUniqueWatchSecondsForScope(), 1300);
    assert.equal(dom.window.getUniqueWatchSecondsForMonth(2026, 9), 400);
    notify(20);
    await waitForCondition(() => requests.length === 2);
    notify(21);
    await waitForCondition(() => requests.length === 3);
    requests[2].reply({ ok: true, history: { updatedAt: 21, entries: {} } });
    await waitForCondition(() => !row("live:beta"));
    requests[1].reply({ ok: true, history: { updatedAt: 20, partial: true, entries: { "live:beta": newer } } });
    await new Promise(setImmediate);
    assert.equal(dom.window.getUniqueWatchSecondsForScope(), 0);
    assert.equal(row("live:beta"), undefined);
    assert.equal(Object.keys(dom.window.getDayTotals(2026, 9)).length, 0);
});

for (const clearAll of [false, true]) {
    const action = clearAll ? "clear history" : "delete selection";
    test(`${action} keeps a session from after the cutoff when the storage notice is missed`, async (t) => {
        const { dom, chrome, history, row } = await openHistory(t);
        dom.window.confirm = () => true;
        const old = history.entries["live:alpha"];
        // The other tab started a session while the deletion was waiting for the writer.
        const start = NOW + 1;
        const next = {
            id: "newer",
            enteredAt: start,
            leftAt: start + 125000,
            watchedSeconds: 125,
            dailySeconds: { "2026-09-14": 125 },
            watchedRanges: [{ startAt: start, endAt: start + 125000 }],
        };
        history.entries[old.id] = {
            ...old,
            sessions: 2,
            watchedSeconds: 725,
            lastWatchedAt: next.leftAt,
            sessionDetails: [next, { ...old, id: "older", enteredAt: old.firstWatchedAt, leftAt: old.lastWatchedAt }],
            dailySeconds: { ...old.dailySeconds, ...next.dailySeconds },
        };
        if (clearAll) await dom.window.clearHistory();
        else await dom.window.deleteEntriesByIds([old.id]);
        const retained = chrome.testState.local[STORAGE_KEY].entries[old.id];
        assert.equal(retained.watchedSeconds, 125);
        assert.deepEqual(
            Array.from(retained.sessionDetails, (s) => s.id),
            ["newer"]
        );
        assert.equal(dom.window.getUniqueWatchSecondsForScope(), clearAll ? 125 : 1325);
        assert.ok(row(old.id));
        assert.equal(Boolean(row("live:beta")), !clearAll);
    });
}

test("starting a deletion retires both an earlier read and a queued notice before the writer replies", async (t) => {
    const { dom, chrome, row } = await openHistory(t, (history) => {
        history.updatedAt = 10;
    });
    const w = dom.window;
    const { database, readType } = w.CheeseSpanner.utils.watchHistoryStorage;
    const marker = { database, updatedAt: 11 };
    chrome.testState.local[STORAGE_KEY] = marker;
    const reads = [];
    let finish;
    chrome.runtime.sendMessage = (message, reply) => {
        if (message.type === readType) reads.push(reply);
        else finish = reply;
    };
    const stale = w.loadHistory({ silent: true });
    await waitForCondition(() => reads.length === 1);
    const original = row("live:alpha");
    for (const notify of chrome.testState.storageChangeListeners)
        notify({ [STORAGE_KEY]: { newValue: marker } }, "local");
    const deletion = w.deleteEntriesByIds(["live:alpha"]);
    reads[0]({
        ok: true,
        history: { updatedAt: 11, entries: { "live:alpha": entry("live:alpha", "이전 조회", "2026-09-10", 123) } },
    });
    assert.equal(await stale, false);
    assert.equal(reads.length, 1, "the queued reload waits for the delete acknowledgement");
    assert.equal(row("live:alpha"), original);
    finish({ ok: true, result: { status: "applied" } });
    await waitForCondition(() => reads.length === 2);
    reads[1]({ ok: true, history: { updatedAt: 12, partial: true, entries: { "live:alpha": null } } });
    assert.equal(await deletion, true);
    assert.equal(row("live:alpha"), undefined);
    assert.ok(row("live:beta"));
});

test("a read started before local deletion cannot restore the deleted row on a missed notice", async (t) => {
    const { dom, chrome, row } = await openHistory(t);
    const local = chrome.storage.local;
    const get = local.get.bind(local);
    let deliver;
    local.get = (keys, reply) => {
        local.get = get;
        get(keys, (old) => {
            deliver = () => reply(old);
        });
    };
    const stale = dom.window.loadHistory({ silent: true });
    await waitForCondition(() => deliver);
    assert.ok(await dom.window.deleteEntriesByIds(["live:alpha"]));
    assert.equal(row("live:alpha"), undefined);
    deliver();
    await stale;
    assert.equal(chrome.testState.local[STORAGE_KEY].entries["live:alpha"], undefined);
    assert.equal(row("live:alpha"), undefined);
    assert.equal(dom.window.getUniqueWatchSecondsForScope(), 1200);
});

test("a suspended history normalization cannot publish while the delete response is still pending", async (t) => {
    const { dom, chrome, row } = await openHistory(t);
    const w = dom.window;
    const original = row("live:alpha");
    chrome.testState.local[STORAGE_KEY] = denseHistory();
    let resume;
    w.scheduler = { yield: () => new Promise((resolve) => (resume = resolve)) };
    const stale = w.loadHistory({ silent: true });
    await waitForCondition(() => resume);
    let finish;
    chrome.runtime.sendMessage = (_message, reply) => {
        finish = reply;
    };
    w.confirm = () => true;
    const deletion = w.clearHistory();
    w.scheduler.yield = async () => {};
    resume();
    assert.equal(await stale, false);
    assert.equal(row("live:alpha"), original);
    assert.equal(w.getUniqueWatchSecondsForScope(), 1800);
    chrome.testState.local[STORAGE_KEY] = { updatedAt: 56, entries: {} };
    finish({ ok: true, result: { status: "applied" } });
    assert.equal(await deletion, true);
    assert.equal(w.getUniqueWatchSecondsForScope(), 0);
});

test("only slow normalization yields before publishing the calendar and a superseding deletion wins", async (t) => {
    const { dom, row } = await openHistory(t);
    const w = dom.window;
    let clock = 0;
    let nextCost = 1;
    let resume;
    let yields = 0;
    const normalize = w.normalizeHistory;
    w.performance.now = () => clock;
    w.normalizeHistory = (raw) => {
        const entries = normalize(raw);
        clock += nextCost;
        nextCost = 1;
        return entries;
    };
    w.scheduler = {
        yield() {
            yields++;
            return new Promise((resolve) => {
                resume = resolve;
            });
        },
    };
    assert.equal(await w.loadHistory({ silent: true }), true);
    assert.equal(yields, 0);
    nextCost = 25;
    const stale = w.loadHistory({ silent: true });
    await waitForCondition(() => resume);
    assert.equal(yields, 1);
    assert.ok(row("live:alpha"));
    assert.equal(w.getUniqueWatchSecondsForScope(), 1800);
    assert.ok(await w.deleteEntriesByIds(["live:alpha"]));
    assert.equal(row("live:alpha"), undefined);
    resume();
    assert.equal(await stale, false);
    assert.equal(row("live:alpha"), undefined);
    assert.equal(w.getUniqueWatchSecondsForScope(), 1200);
    assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 300);
    assert.equal(yields, 1);
});

function denseHistory() {
    const enteredAt = Date.parse("2026-09-10T23:00:00+09:00");
    const watchedRanges = Array.from({ length: 4200 }, (_, i) => {
        const startAt = enteredAt + i * 2000;
        return { startAt, endAt: startAt + 1000 };
    });
    const leftAt = watchedRanges.at(-1).endAt;
    const record = {
        ...entry("live:dense", "자정을 넘긴 방송", "2026-09-10", 8400),
        firstWatchedAt: enteredAt,
        lastWatchedAt: leftAt,
        sessions: 2,
        dailySeconds: {},
        sessionDetails: ["a", "b"].map((id) => ({ id, enteredAt, leftAt, watchedSeconds: 4200, watchedRanges })),
    };
    return { entries: { [record.id]: record }, updatedAt: 55 };
}

test("single sessions reuse the broadcast pass while overlapping visits keep their own union", async (t) => {
    const { dom } = await openHistory(t);
    const w = dom.window;
    const start = Date.parse("2026-09-10T23:59:00+09:00");
    const visit = (id, offset) => ({
        id,
        enteredAt: start + offset,
        leftAt: start + offset + 120000,
        watchedSeconds: 120,
        watchedRanges: [{ startAt: start + offset, endAt: start + offset + 120000 }],
    });
    const raw = {
        id: "live:visits",
        title: "여러 번 본 방송",
        watchedSeconds: 540,
        sessionDetails: [visit("third", 360000), visit("first", 0), visit("second", 300000)],
    };
    const [prepared] = w.prepareHistoryRows([raw]);
    const first = prepared.sourceSessionDetails.find((session) => session.id === "first");
    const totals = prepared.sessionTotals.get(first);
    const [current] = w.finishHistoryRows([prepared]);
    assert.equal(current.sessionDetails.length, 2);
    const [overlap, single] = current.sessionDetails;
    assert.equal(single.watchedRanges, first.watchedRanges);
    assert.equal(single.dailySeconds, totals.dailySeconds);
    assert.deepEqual({ ...single.dailySeconds }, { "2026-09-10": 60, "2026-09-11": 60 });
    assert.equal(single.watchedSeconds, 120);
    assert.equal(overlap.watchedSeconds, 180);
    assert.equal(overlap.watchedRanges.length, 1);
    assert.deepEqual({ ...overlap.dailySeconds }, { "2026-09-11": 180 });
    assert.equal(current.watchedSeconds, 480, "retired time belongs to the broadcast, not an individual visit");
    assert.deepEqual({ ...current.dailySeconds }, { "2026-09-10": 60, "2026-09-11": 240 });
    assert.equal("sessionTotals" in current, false);
});

test("a slow calendar pass yields without exposing new rows or restoring a superseded view", async (t) => {
    const { dom, chrome, row } = await openHistory(t);
    const w = dom.window;
    const prepare = w.updateWatchDays;
    let time = 0;
    let resume;
    w.performance.now = () => time;
    w.updateWatchDays = (...args) => {
        prepare(...args);
        time += 18;
    };
    w.scheduler = { yield: () => new Promise((resolve) => (resume = resolve)) };
    const old = entry("live:stale", "늦은 방송", "2026-09-10", 360);
    chrome.testState.local[STORAGE_KEY] = { entries: [old], updatedAt: 12 };
    const waiting = w.loadHistory({ silent: true });
    await waitForCondition(() => resume);
    assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 900);
    assert.ok(row("live:alpha"));
    assert.equal(row(old.id), undefined);
    const current = entry("live:current", "최신 방송", "2026-09-11", 120);
    chrome.testState.local[STORAGE_KEY] = { entries: [current], updatedAt: 13 };
    w.updateWatchDays = prepare;
    assert.equal(await w.loadHistory({ silent: true }), true);
    resume();
    assert.equal(await waiting, false);
    assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 120);
    assert.ok(row(current.id));
    assert.equal(row(old.id), undefined);
});

test("a dense broadcast lets input through before both date totals and session merging", async (t) => {
    const { dom, row, chrome } = await openHistory(t);
    const w = dom.window;
    chrome.testState.local[STORAGE_KEY] = denseHistory();
    const steps = [];
    for (const key of ["normalizeSessionDetails", "mergeContinuousSessionDetails"]) {
        const original = w[key];
        w[key] = (...args) => {
            steps.push(key);
            return original(...args);
        };
    }
    w.performance.now = () => 0;
    w.scheduler = {
        async yield() {
            steps.push("input");
            assert.ok(row("live:alpha"));
            assert.equal(row("live:dense"), undefined);
            assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 900);
        },
    };
    assert.ok(await w.loadHistory({ silent: true }));
    assert.deepEqual(steps, ["input", "normalizeSessionDetails", "input", "mergeContinuousSessionDetails"]);
    const [{ entry: current, seconds, sessionsForScope }] = w.getVisibleRows();
    assert.equal(current.id, "live:dense");
    assert.equal(seconds, 4200);
    assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 4200);
    assert.deepEqual({ ...current.dailySeconds }, { "2026-09-10": 1800, "2026-09-11": 2400 });
    assert.equal(sessionsForScope.length, 1);
    assert.equal(sessionsForScope[0].scopeRanges.length, 4200);
});

test("a newer read cancels a dense broadcast at either pause without restoring its old data", async (t) => {
    const { dom, chrome, row } = await openHistory(t);
    const w = dom.window;
    w.performance.now = () => 0;
    const original = w.mergeContinuousSessionDetails;
    let mergedOld = false;
    w.mergeContinuousSessionDetails = (sessions) => {
        if (sessions[0]?.watchedRanges.length === 4200) mergedOld = true;
        return original(sessions);
    };
    for (const interruptAt of [1, 2]) {
        let count = 0;
        const next = entry("live:new" + interruptAt, "다른 방송", "2026-09-11", 330);
        chrome.testState.local[STORAGE_KEY] = denseHistory();
        w.scheduler = {
            async yield() {
                if (++count !== interruptAt) return;
                chrome.testState.local[STORAGE_KEY] = { entries: { [next.id]: next }, updatedAt: 55 + interruptAt };
                assert.ok(await w.loadHistory({ silent: true }));
            },
        };
        assert.equal(await w.loadHistory({ silent: true }), false);
        assert.equal(count, interruptAt);
        assert.equal(mergedOld, false);
        assert.ok(row(next.id));
        assert.equal(row("live:dense"), undefined);
        assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 330);
    }
});

test("a large history load handles input between batches without publishing intermediate rows or changing ties", async (t) => {
    const { dom, row, chrome } = await openHistory(t);
    const w = dom.window;
    const rows = Array.from({ length: 393 }, (_, i) =>
        entry("live:many-" + i, "기록 " + i, "2026-09-10", 110 + (i % 7))
    );
    const source = { updatedAt: 34, entries: Object.fromEntries(rows.map((v) => [v.id, v])) };
    chrome.testState.local[STORAGE_KEY] = source;
    const expected = Array.from(w.normalizeHistory(source), (v) => v.id);
    const normalize = w.normalizeHistory;
    const replace = w.replaceHistoryEntries;
    const published = [];
    const pauses = [];
    let processed = 0;
    w.performance.now = () => processed / 10;
    w.normalizeHistory = (raw) => {
        const batch = normalize(raw);
        processed += batch.length;
        return batch;
    };
    w.replaceHistoryEntries = (entries) => {
        published.push(Array.from(entries, (v) => v.id));
        replace(entries);
    };
    w.scheduler = {
        async yield() {
            pauses.push(processed);
            assert.equal(published.length, 0);
            assert.ok(row("live:alpha"));
            assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 900);
        },
    };
    assert.equal(await w.loadHistory({ silent: true }), true);
    assert.ok(pauses.filter((n) => n < rows.length).length >= 2);
    assert.equal(processed, rows.length);
    assert.deepEqual(published, [expected]);
    assert.equal(row("live:alpha"), undefined);
    assert.equal(w.getVisibleRows().length, rows.length);
    assert.equal(
        w.getUniqueWatchSecondsForMonth(2026, 9),
        rows.reduce((total, v) => total + v.watchedSeconds, 0)
    );
});

test("a replacement while normalizing a large response cancels the remaining work and leaves only the new rows", async (t) => {
    const { dom, row, chrome } = await openHistory(t);
    const w = dom.window;
    const normalize = w.normalizeHistory;
    const rows = Array.from({ length: 300 }, (_, i) => entry("live:old-" + i, "이전 기록", "2026-09-10", 120));
    chrome.testState.local[STORAGE_KEY] = { entries: rows, updatedAt: 42 };
    let resume;
    let processed = 0;
    w.performance.now = () => processed;
    w.normalizeHistory = (raw) => {
        const batch = normalize(raw);
        if (batch[0]?.id.startsWith("live:old-")) processed += batch.length;
        return batch;
    };
    w.scheduler = { yield: () => new Promise((resolve) => (resume = resolve)) };
    const stale = w.loadHistory({ silent: true });
    await waitForCondition(() => resume);
    const atPause = processed;
    assert.ok(atPause > 0 && atPause < rows.length);
    const current = entry("live:current", "현재 기록", "2026-09-11", 330);
    chrome.testState.local[STORAGE_KEY] = { entries: { [current.id]: current }, updatedAt: 43 };
    assert.equal(await w.loadHistory({ silent: true }), true);
    resume();
    assert.equal(await stale, false);
    assert.equal(processed, atPause);
    assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 330);
    assert.ok(row(current.id));
    assert.equal(w.getVisibleRows().length, 1);
});

test("selecting a date and a broadcast during a full reload keeps both on the updated view", async (t) => {
    const { dom, row, chrome, document } = await openHistory(t);
    const w = dom.window;
    const source = chrome.testState.local[STORAGE_KEY];
    const extra = Array.from({ length: 170 }, (_, i) => entry("live:extra-" + i, "지난달", "2026-08-10", 90));
    const updated = entry("live:beta", "갱신한 제목", "2026-09-11", 470);
    chrome.testState.local[STORAGE_KEY] = {
        entries: { ...source.entries, ...Object.fromEntries(extra.map((v) => [v.id, v])), [updated.id]: updated },
        updatedAt: 35,
    };
    let time = 0;
    let changed = false;
    w.performance.now = () => (time += 15);
    w.scheduler = {
        async yield() {
            if (changed) return;
            changed = true;
            document.querySelector('[data-date="2026-09-11"]').click();
            document.getElementById("historySelectionToggle").click();
            assert.equal(row(updated.id).querySelector("input").disabled, false);
            row(updated.id).querySelector("input").click();
            assert.equal(row(updated.id).querySelector("input").checked, true);
            assert.equal(row("live:alpha"), undefined);
        },
    };
    assert.equal(await w.loadHistory({ silent: true }), true);
    assert.equal(changed, true);
    assert.equal(document.querySelector('[data-date="2026-09-11"]').getAttribute("aria-pressed"), "true");
    assert.equal(row(updated.id).querySelector("input").checked, true);
    assert.match(row(updated.id).textContent, /갱신한 제목/);
    assert.equal(row("live:alpha"), undefined);
    assert.equal(w.getUniqueWatchSecondsForMonth(2026, 9), 1070);
    assert.equal(w.getVisibleRows().length, 1);
});

test("a failed read after an acknowledged deletion does not replay the mutation or accept older data", async (t) => {
    const { dom, chrome, row, document } = await openHistory(t, (history) => {
        history.updatedAt = 10;
    });
    const { database, readType } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
    chrome.testState.local[STORAGE_KEY] = { database, updatedAt: 11 };
    const reads = [],
        mutations = [];
    chrome.runtime.sendMessage = (message, reply) => {
        if (message.type === readType) reads.push({ since: message.since, reply });
        else {
            mutations.push(message.operation.kind);
            reply({ ok: true, result: { status: "applied" } });
        }
    };
    const stale = dom.window.loadHistory({ silent: true });
    await waitForCondition(() => reads.length === 1);
    const action = dom.window.deleteEntriesByIds(["live:alpha"]);
    await waitForCondition(() => reads.length === 2);
    assert.equal(reads[1].since, 10);
    reads[1].reply({ ok: false });
    assert.equal(await action, true);
    reads[0].reply({
        ok: true,
        history: { updatedAt: 10, entries: { "live:alpha": entry("live:alpha", "지난 조회", "2026-09-10", 600) } },
    });
    await stale;
    assert.equal(row("live:alpha"), undefined);
    assert.ok(row("live:beta"));
    assert.equal(document.getElementById("notice").dataset.state, "dirty");
    assert.match(document.getElementById("message").textContent, /삭제.*불러오기 실패/);
    const retry = dom.window.refreshHistory();
    await waitForCondition(() => reads.length === 3);
    assert.equal(reads[2].since, 0);
    reads[2].reply({
        ok: true,
        history: { updatedAt: 11, entries: { "live:beta": entry("live:beta", "남은 방송", "2026-09-11", 300) } },
    });
    await retry;
    assert.equal(dom.window.getUniqueWatchSecondsForScope(), 300);
    assert.equal(document.getElementById("notice").dataset.state, "saved");
    assert.deepEqual(mutations, ["deleteEntries"]);
});

test("a newer notice while a deletion read is pending supersedes its reply and keeps the new session", async (t) => {
    const { dom, chrome, row } = await openHistory(t, (history) => {
        history.updatedAt = 10;
    });
    const { database, readType } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
    chrome.testState.local[STORAGE_KEY] = { database, updatedAt: 11 };
    const reads = [];
    chrome.runtime.sendMessage = (message, reply) => {
        if (message.type === readType) reads.push({ since: message.since, reply });
        else reply({ ok: true, result: { status: "applied" } });
    };
    const action = dom.window.deleteEntriesByIds(["live:alpha"]);
    await waitForCondition(() => reads.length === 1);
    const marker = { database, updatedAt: 12 };
    chrome.testState.local[STORAGE_KEY] = marker;
    for (const notify of chrome.testState.storageChangeListeners)
        notify({ [STORAGE_KEY]: { newValue: marker } }, "local");
    await waitForCondition(() => reads.length === 2);
    assert.deepEqual(
        reads.map((r) => r.since),
        [10, 10]
    );
    const next = {
        ...entry("live:alpha", "새 세션", "2026-09-14", 125),
        firstWatchedAt: NOW + 1,
        lastWatchedAt: NOW + 125001,
    };
    reads[1].reply({ ok: true, history: { updatedAt: 12, partial: true, entries: { "live:alpha": next } } });
    await waitForCondition(() => row("live:alpha")?.textContent.includes("새 세션"));
    reads[0].reply({ ok: true, history: { updatedAt: 11, partial: true, entries: { "live:alpha": null } } });
    assert.equal(await action, true);
    assert.ok(row("live:alpha")?.textContent.includes("새 세션"));
    assert.equal(dom.window.getUniqueWatchSecondsForScope(), 1325);
});

for (const accepted of [true, false]) {
    test("a notice during a pending delete is read once after " + (accepted ? "success" : "rejection"), async (t) => {
        const { dom, chrome, row, document } = await openHistory(t, (history) => {
            history.updatedAt = 10;
        });
        const { database, readType } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
        const reads = [];
        let finish;
        chrome.runtime.sendMessage = (message, reply) => {
            if (message.type === readType) reads.push({ since: message.since, reply });
            else finish = reply;
        };
        const action = dom.window.deleteEntriesByIds(["live:alpha"]);
        const marker = { database, updatedAt: 11 };
        chrome.testState.local[STORAGE_KEY] = marker;
        for (const notify of chrome.testState.storageChangeListeners)
            notify({ [STORAGE_KEY]: { newValue: marker } }, "local");
        await new Promise(setImmediate);
        assert.equal(reads.length, 0);
        finish({ ok: accepted, result: { status: accepted ? "applied" : "ignored" } });
        await waitForCondition(() => reads.length === 1);
        assert.equal(reads[0].since, 10);
        const entries = { "live:beta": entry("live:beta", "다른 탭의 변경", "2026-09-11", 325) };
        if (accepted) entries["live:alpha"] = null;
        reads[0].reply({ ok: true, history: { partial: true, updatedAt: 11, entries } });
        assert.equal(await action, accepted);
        await waitForCondition(() => row("live:beta")?.textContent.includes("다른 탭의 변경"));
        assert.equal(Boolean(row("live:alpha")), !accepted);
        assert.equal(reads.length, 1);
        assert.match(document.getElementById("message").textContent, accepted ? /삭제 완료/ : /삭제 실패/);
    });
}

test("incremental calendar matches a full range union after overlapping KST month boundaries, removals and restores", async (t) => {
    const { dom } = await openHistory(t);
    const w = dom.window;
    const { sumWatchRanges, getKstDateScopeBounds } = w.CheeseSpanner.utils;
    const midnight = Date.parse("2026-09-01T00:00:00+09:00");
    const rows = new Map();
    const sample = (index) => {
        const id = "live:case-" + (index % 9);
        const start = midnight + ((index % 7) - 4) * 90_037;
        const end = start + 120_019 + (index % 4) * 30_013;
        const known = (end - start) / 1000;
        const times = { "2026-08-31": index % 5 ? 200 : 50, "2026-09-01": index % 4 ? 85 : 300 };
        const sessions = Array.from({ length: 3 }, (_, j) => ({
            id: "session-" + j,
            enteredAt: start + j * 53_291,
            leftAt: end + j * 53_291,
            watchedSeconds: known + ((index + j) % 12),
            dailySeconds: j === 2 ? {} : times,
            watchedRanges: index % 5 === j ? [] : [{ startAt: start + j * 53_291, endAt: end + j * 53_291 }],
        }));
        return {
            id,
            firstWatchedAt: start,
            lastWatchedAt: end,
            watchedSeconds: index % 2 ? 1000 : 155,
            dailySeconds: times,
            ...(index % 6 ? { sessionDetails: sessions } : {}),
        };
    };
    function fullUnion(list, { startMs = -Infinity, endMs = Infinity } = {}) {
        let remaining = 0;
        const all = [];
        for (const row of list) {
            const ranges = w.getRecordedEntryRangesForScope(row, startMs, endMs);
            all.push(...ranges);
            remaining += Math.max(0, w.getStoredWatchSecondsForScope(row, startMs, endMs) - sumWatchRanges(ranges, 0));
        }
        return remaining + sumWatchRanges(all, 0);
    }
    const ms = (seconds) => Math.round(1000 * seconds);
    for (let i = 0; i < 55; i++) {
        const raw = sample(i);
        if (i === 18) rows.clear();
        else if (i % 5 === 4) rows.delete(raw.id);
        else rows.set(raw.id, w.normalizeHistory({ entries: [raw] })[0]);
        const list = [...rows.values()];
        w.replaceHistoryEntries(list);
        assert.equal(ms(w.getUniqueWatchSecondsForScope()), ms(fullUnion(list)), "overall step " + i);
        for (const [month, date] of [
            [8, "2026-08-31"],
            [9, "2026-09-01"],
        ]) {
            assert.equal(
                ms(w.getUniqueWatchSecondsForMonth(2026, month)),
                ms(fullUnion(list, w.getMonthScopeBounds(2026, month))),
                "month step " + i
            );
            assert.equal(
                ms(w.getDayTotals(2026, month)[date] || 0),
                ms(fullUnion(list, getKstDateScopeBounds(date))),
                "date step " + i
            );
        }
    }
});

test("a displayed group of consecutive sessions keeps the earliest intervals past the per-session limit", async (t) => {
    const date = "2026-09-10";
    const record = entry("live:joined", "긴 시청", date, 9000);
    record.sessions = 2;
    record.sessionDetails = [0, 1].map((index) => {
        const enteredAt = record.firstWatchedAt + index * 4500 * 1001;
        const watchedRanges = Array.from({ length: 4500 }, (_, i) => {
            const startAt = enteredAt + i * 1001;
            return { startAt, endAt: startAt + 1000 };
        });
        return {
            id: String(index + 1),
            enteredAt,
            leftAt: watchedRanges.at(-1).endAt,
            watchedSeconds: 4500,
            dailySeconds: { [date]: 4500 },
            watchedRanges,
        };
    });
    record.lastWatchedAt = record.sessionDetails[1].leftAt;
    const { dom } = await openHistory(
        t,
        (history) => {
            history.entries = { [record.id]: record };
        },
        1
    );
    const { sessionsForScope } = dom.window.getVisibleRows()[0];
    assert.equal(sessionsForScope.length, 1);
    const [group] = sessionsForScope;
    assert.equal(group.scopeRanges.length, 9000);
    assert.equal(group.scopeSeconds, 9000);
    assert.equal(group.scopeRanges[0].startAt, record.firstWatchedAt);
    assert.equal(dom.window.getSessionLatestScopeWatchedAt(group), record.lastWatchedAt);
    assert.match(dom.window.buildSessionWatchRangeList(group).textContent, /10:00/);
});

test("each history sort calculates a row's watched-at key once while preserving all four orders", async (t) => {
    const { dom, document } = await openHistory(
        t,
        (history) => {
            history.entries = Object.fromEntries(
                Array.from({ length: 200 }, (_, index) => {
                    const id = `live:sort-${index}`;
                    const value = entry(
                        id,
                        `기록 ${index}`,
                        `2026-09-${String(1 + (index % 12)).padStart(2, "0")}`,
                        100 + (index % 17)
                    );
                    return [id, value];
                })
            );
        },
        10
    );
    const w = dom.window;
    const actualTime = w.getRowActualWatchedAt;
    let calls = 0;
    w.getRowActualWatchedAt = (row) => {
        calls++;
        return actualTime(row);
    };
    for (const mode of ["recent", "oldest", "longest", "shortest"]) {
        document.getElementById("historySort").value = mode;
        const expected = Array.from(w.getVisibleRows())
            .sort(w.compareVisibleRows)
            .map((row) => row.entry.id);
        calls = 0;
        const actual = Array.from(w.getVisibleRows());
        assert.deepEqual(
            actual.map((row) => row.entry.id),
            expected,
            mode
        );
        assert.ok(calls <= actual.length, `${mode}: ${calls} key calculations for ${actual.length} rows`);
    }
    document.getElementById("prevMonth").click();
    assert.equal(w.getVisibleRows().length, 0, "a later month scope cannot reuse the previous sort keys");
});

function addChats(record, date, count, text = "내 채팅") {
    record.activities ||= [];
    record.activityDaily ||= {};
    const start = Date.parse(`${date}T10:00:00+09:00`);
    for (let index = 0; index < count; index++) {
        const at = start + index * 1000;
        record.activities.push({ id: `viewer:${at}:1`, at, kind: "chat", text: `${text} ${index + 1}`, amount: 0 });
    }
    record.activityDaily[date] = { chatCount: count, donationCount: 0, donationCheese: 0 };
}

function addDonation(record, date, amount) {
    const at = Date.parse(`${date}T10:01:00+09:00`);
    record.activities ||= [];
    record.activityDaily ||= {};
    record.activityDaily[date] ||= { chatCount: 0, donationCount: 0, donationCheese: 0 };
    record.activities.push({ id: `viewer:${at}:10`, at, kind: "donation", text: "", amount });
    record.activityDaily[date].donationCount++;
    record.activityDaily[date].donationCheese += amount;
}

test("ranking and activity totals follow the matching broadcast, title history and selected date", async (t) => {
    const { dom, document, chrome } = await openHistory(t, (history) => {
        for (const [id, title, date, amount] of [
            ["live:alpha", "가을 낚시", "2026-09-10", 300],
            ["live:beta", "겨울 여행", "2026-09-11", 600],
        ]) {
            const record = entry(id, title, date, 600);
            record.channelId = "same-channel";
            record.channelName = "합성 채널";
            addChats(record, date, 1);
            addDonation(record, date, amount);
            history.entries[id] = record;
        }
        history.entries["live:alpha"].titleHistory = ["이전 방제"];
    });
    const search = document.getElementById("historySearch");
    const result = (query) => {
        search.value = query;
        dispatch(dom, search, "input");
        return document.querySelector("#channelRanking .history-activity-meta")?.textContent;
    };
    document.getElementById("rankingViewTab").click();
    const both = "2개 방송 · 내 채팅 2개 · 내 후원 900치즈 (2회)";
    const first = "1개 방송 · 내 채팅 1개 · 내 후원 300치즈 (1회)";
    assert.equal(result(""), both);
    assert.equal(result("합성 채널"), both);
    assert.equal(result("가을 낚시"), first);
    assert.equal(result("이전 방제"), first);
    assert.equal(result("겨울 여행"), "1개 방송 · 내 채팅 1개 · 내 후원 600치즈 (1회)");
    assert.equal(result("없는 제목"), undefined);
    assert.equal(result(""), both);
    document.querySelector('[data-date="2026-09-10"]').click();
    assert.equal(result(""), first);
    assert.equal(result("가을 낚시"), first);
    document.getElementById("activityViewTab").click();
    assert.match(document.getElementById("activitySummary").textContent, /내 채팅 1개 · 내 후원 300치즈 \(1회\)/);
    const type = document.getElementById("activityType");
    type.value = "donation";
    dispatch(dom, type, "change");
    assert.equal(document.getElementById("activitySummary").textContent, "내 후원 300치즈 (1회)");
    assert.equal(document.querySelectorAll("#activityList li[data-activity-key]").length, 1);
    assert.equal(chrome.testState.runtimeMessages.length, 0);
});

test("ranking includes donations from activity-only broadcasts without ranking unwatched broadcasts", async (t) => {
    const { dom, document } = await openHistory(t, (history) => {
        const watched = history.entries["live:alpha"];
        const activityOnly = history.entries["live:beta"];
        watched.channelName = "합성 채널";
        watched.title = "가을 낚시";
        Object.assign(activityOnly, {
            channelId: watched.channelId,
            channelName: watched.channelName,
            title: "겨울 여행",
            titleHistory: ["가을 준비"],
            watchedSeconds: 0,
            dailySeconds: {},
            sessions: 0,
        });
        addDonation(watched, "2026-09-10", 300);
        addDonation(activityOnly, "2026-09-11", 600);
    });
    const search = document.getElementById("historySearch");
    document.getElementById("rankingViewTab").click();
    for (const [query, expected] of [
        ["", "1개 방송 · 내 후원 900치즈 (2회)"],
        ["합성 채널", "1개 방송 · 내 후원 900치즈 (2회)"],
        ["가을", "1개 방송 · 내 후원 900치즈 (2회)"],
        ["낚시", "1개 방송 · 내 후원 300치즈 (1회)"],
        ["겨울", undefined],
    ]) {
        search.value = query;
        dispatch(dom, search, "input");
        assert.equal(document.querySelector("#channelRanking .history-activity-meta")?.textContent, expected, query);
    }
    document.getElementById("activityViewTab").click();
    assert.match(document.getElementById("activitySummary").textContent, /내 후원 600치즈 \(1회\)/);
});

test("title searches keep the import cutoff without assigning channel-only purchases to a broadcast", async (t) => {
    const { dom, document } = await openHistory(t, (history) => {
        const record = history.entries["live:alpha"];
        record.channelName = "합성 채널";
        record.title = "가을 낚시";
        addChats(record, "2026-09-10", 1);
        addDonation(record, "2026-09-10", 300);
        const at = record.activities.at(-1).at;
        record.activities.push({
            id: `viewer:${at + 2000}:10`,
            at: at + 2000,
            kind: "donation",
            text: "",
            amount: 200,
        });
        record.activityDaily["2026-09-10"] = { chatCount: 1, donationCount: 3, donationCheese: 550 };
        history.donationImport = {
            owner: "viewer",
            updatedAt: at + 1000,
            months: { "2026-09": [{ at, channelId: "alpha", channelName: record.channelName, amount: 300, text: "" }] },
        };
    });
    document.getElementById("rankingViewTab").click();
    const search = document.getElementById("historySearch");
    for (const [query, amount] of [
        ["합성 채널", "500치즈 (2회)"],
        ["가을 낚시", "200치즈 (1회)"],
        ["", "500치즈 (2회)"],
    ]) {
        search.value = query;
        dispatch(dom, search, "input");
        const meta = document.querySelector('#channelRanking [data-channel-id="alpha"] .history-activity-meta');
        assert.equal(
            meta.textContent,
            `1개 방송 · 내 채팅 1개 · 내 후원 ${amount} · 계정 미확인 실시간 집계 50치즈 (1회)`
        );
    }
});

test("hidden history views render on selection and common delete controls track storage while hidden", async (t) => {
    const { dom, document, chrome } = await openHistory(t, (history) => {
        addChats(history.entries["live:alpha"], "2026-09-10", 1, "새 활동");
    });
    assert.equal(document.getElementById("channelRanking").children.length, 0);
    assert.equal(document.getElementById("activityList").children.length, 0);
    document.getElementById("rankingViewTab").click();
    assert.equal(document.querySelectorAll("#channelRanking li[data-channel-id]").length, 2);
    const listBefore = document.getElementById("historyList").innerHTML;
    document.getElementById("historySearch").value = "일치하지 않는 검색";
    dispatch(dom.window, document.getElementById("historySearch"), "input");
    assert.equal(document.querySelectorAll("#channelRanking li[data-channel-id]").length, 0);
    assert.equal(document.getElementById("historyList").innerHTML, listBefore, "hidden list stays untouched");
    document.getElementById("historyViewTab").click();
    assert.equal(document.querySelectorAll(".history-item").length, 0, "selected view uses the latest search");
    document.getElementById("historySearch").value = "";
    dispatch(dom.window, document.getElementById("historySearch"), "input");
    document.getElementById("activityViewTab").click();
    assert.match(document.getElementById("activityList").textContent, /새 활동/);
    assert.equal(document.getElementById("clearHistory").disabled, false);
    chrome.testState.local[STORAGE_KEY] = { entries: {} };
    for (const listener of chrome.testState.storageChangeListeners) listener({ [STORAGE_KEY]: {} }, "local");
    await waitForCondition(() => document.getElementById("clearHistory").disabled);
    document.getElementById("historyViewTab").click();
    assert.equal(document.querySelectorAll(".history-item").length, 0);
});

test("history keeps the calendar available across views and reveals selection and row actions on demand", async (t) => {
    const { dom, document, row, chrome } = await openHistory(t);
    assert.equal(document.getElementById("historyPanel").hidden, false);
    for (const view of ["ranking", "activity"]) assert.equal(document.getElementById(`${view}Panel`).hidden, true);
    assert.equal(document.getElementById("historySelectionControls").hidden, true);
    assert.equal(row("live:alpha").querySelector(".history-entry-chats").hidden, true);
    assert.equal(row("live:alpha").querySelector(".history-entry-delete").disabled, true);
    assert.equal(row("live:alpha").querySelector("input").disabled, true);
    const calendar = document.querySelector('[aria-label="날짜 선택"]');
    assert.equal(calendar.closest("[hidden], details:not([open])"), null);
    const tab = document.getElementById("historyViewTab");
    tab.focus();
    tab.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    assert.equal(document.activeElement, document.getElementById("rankingViewTab"));
    assert.equal(document.getElementById("rankingPanel").hidden, false);
    assert.equal(document.getElementById("historyPanel").hidden, true);
    assert.equal(document.getElementById("historySort").hidden, true);
    document.activeElement.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true }));
    assert.equal(document.getElementById("activityPanel").hidden, false);
    assert.equal(document.getElementById("activityViewTab").tabIndex, 0);
    assert.equal(tab.tabIndex, -1);
    document.activeElement.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    assert.equal(document.getElementById("historyPanel").hidden, false);
    const date = calendar.querySelector('[data-date="2026-09-10"]');
    date.click();
    assert.equal(document.activeElement.dataset.date, "2026-09-10");
    document.getElementById("rankingViewTab").click();
    assert.equal(calendar.querySelector('[aria-pressed="true"]').dataset.date, "2026-09-10");
    const search = document.getElementById("historySearch");
    search.focus();
    search.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(document.activeElement, search);
    assert.equal(calendar.closest("[hidden], details:not([open])"), null);
    tab.click();
    row("live:alpha").querySelector(".history-entry-detail").click();
    assert.equal(row("live:alpha").querySelector(".history-entry-delete").disabled, false);
    assert.equal(row("live:alpha").querySelector(".history-entry-chats").hidden, false);
    assert.equal(chrome.testState.runtimeMessages.length, 0);
});

test("paging selects only current rows, keeps other selections visible in status, and clamps after deletion", async (t) => {
    const { dom, document, chrome } = await openHistory(
        t,
        (history) => {
            history.entries = {};
            for (let i = 0; i < 22; i++)
                history.entries[`live:page-${i}`] = entry(`live:page-${i}`, `방송 ${i}`, "2026-09-10", 120 + i);
        },
        10
    );
    const ids = () => Array.from(document.querySelectorAll(".history-item"), (node) => node.dataset.entryId);
    const firstPage = ids();
    assert.equal(document.getElementById("historyPrevPage").disabled, true);
    assert.match(document.getElementById("historyPageStatus").textContent, /1 \/ 3페이지.*22개/);
    document.getElementById("historySelectionToggle").click();
    document.getElementById("selectVisibleHistory").click();
    document.getElementById("historyNextPage").click();
    assert.ok(ids().every((id) => !firstPage.includes(id)));
    assert.equal(document.getElementById("selectionStatus").textContent, "선택 10개 · 현재 목록 밖 10개");
    assert.equal(document.getElementById("selectVisibleHistory").checked, false);
    document.getElementById("rankingViewTab").click();
    document.getElementById("rankingNextPage").click();
    assert.equal(document.querySelector(".history-ranking-position").textContent, "11");
    document.getElementById("historyViewTab").click();
    assert.match(document.getElementById("historyPageStatus").textContent, /2 \/ 3페이지/);
    const search = document.getElementById("historySearch");
    search.value = "방송 21";
    dispatch(dom, search, "input");
    assert.deepEqual(ids(), ["live:page-21"]);
    assert.equal(document.getElementById("historyNextPage").closest("nav").hidden, true);
    document.getElementById("rankingViewTab").click();
    assert.equal(document.querySelector("#channelRanking li").dataset.channelId, "page-21");
    document.getElementById("historyViewTab").click();
    assert.equal(document.getElementById("selectionStatus").textContent, "선택 10개 · 현재 목록 밖 9개");
    search.value = "";
    dispatch(dom, search, "input");
    document.getElementById("historySelectionToggle").click();
    assert.equal(document.getElementById("selectionStatus").textContent, "선택 0개");
    document.getElementById("historyNextPage").click();
    document.getElementById("historyNextPage").click();
    assert.equal(ids().length, 2);
    const lastPage = ids();
    document.getElementById("historySelectionToggle").click();
    document.getElementById("selectVisibleHistory").click();
    document.getElementById("deleteSelectedHistory").click();
    await waitForCondition(
        () => ids().length === 10 && document.getElementById("historyPageStatus").textContent.includes("20개")
    );
    assert.equal(Object.keys(chrome.testState.local[STORAGE_KEY].entries).length, 20);
    assert.equal(ids().length, 10);
    assert.match(document.getElementById("historyPageStatus").textContent, /2 \/ 2페이지.*20개/);
    assert.equal(document.getElementById("historyNextPage").disabled, true);
    assert.deepEqual(Array.from(chrome.testState.runtimeMessages.at(-1).operation.entryIds).sort(), lastPage.sort());
    assert.ok(firstPage.every((id) => chrome.testState.local[STORAGE_KEY].entries[id]));
});

test("period and search apply to every view and activity pages do not grow into a long feed", async (t) => {
    const { dom, document, chrome } = await openHistory(t, (history) => {
        addChats(history.entries["live:alpha"], "2026-09-10", 22);
        addChats(history.entries["live:august"], "2026-08-10", 1, "지난달 채팅");
    });
    document.getElementById("activityViewTab").click();
    assert.equal(document.querySelectorAll("#activityList li").length, 10);
    document.getElementById("activityNextPage").click();
    document.getElementById("activityNextPage").click();
    assert.equal(document.querySelectorAll("#activityList li").length, 2);
    const scope = document.getElementById("historyScope");
    scope.value = "all";
    dispatch(dom, scope, "change");
    assert.match(document.getElementById("activityPageStatus").textContent, /1 \/ 3페이지.*23개/);
    document.getElementById("rankingViewTab").click();
    assert.equal(document.querySelector("#channelRanking li").dataset.channelId, "august");
    const search = document.getElementById("historySearch");
    search.value = "지난달";
    dispatch(dom, search, "input");
    assert.equal(document.querySelectorAll("#channelRanking li").length, 1);
    document.getElementById("activityViewTab").click();
    assert.match(document.getElementById("activityList").textContent, /지난달 채팅/);
    assert.equal(document.querySelectorAll("#activityList li").length, 1);
    document.getElementById("prevMonth").click();
    document.querySelector('[data-date="2026-08-10"]').click();
    assert.equal(document.activeElement.dataset.date, "2026-08-10");
    assert.equal(scope.value, "month");
    assert.equal(scope.selectedOptions[0].textContent, "2026.08.10");
    assert.equal(document.getElementById("historySearch").value, "지난달");
    assert.equal(chrome.testState.runtimeMessages.length, 0);
});

test("a broadcast's own chat disclosure is independent, safe, and follows the date filter", async (t) => {
    const { document, row } = await openHistory(t, (history) => {
        const alpha = history.entries["live:alpha"];
        addChats(alpha, "2026-09-10", 1, "<img src=x onerror=alert(1)>");
        addChats(alpha, "2026-09-11", 1, "다음 날 채팅");
        alpha.activities.push({
            id: "donation",
            kind: "donation",
            at: alpha.activities[0].at,
            text: "후원 메시지",
            amount: 1000,
        });
        addChats(history.entries["live:beta"], "2026-09-11", 1, "다른 방송 채팅");
    });
    const button = row("live:alpha").querySelector(".history-entry-chats");
    assert.equal(button.getAttribute("aria-expanded"), "false");
    assert.equal(document.getElementById(button.getAttribute("aria-controls")).hidden, true);
    button.focus();
    button.click();
    let panel = row("live:alpha").querySelector(".history-entry-chat-panel");
    assert.equal(panel.hidden, false);
    assert.equal(document.activeElement, row("live:alpha").querySelector(".history-entry-chats"));
    assert.deepEqual(
        Array.from(panel.querySelectorAll(".history-activity-text"), (node) => node.textContent),
        ["다음 날 채팅 1", "<img src=x onerror=alert(1)> 1"]
    );
    assert.equal(panel.querySelector("img"), null);
    assert.equal(panel.querySelector("time").dateTime, "2026-09-11T01:00:00.000Z");
    assert.equal(row("live:beta").querySelector(".history-entry-chat-panel").hidden, true);
    row("live:alpha").querySelector(".history-entry-detail").click();
    assert.equal(row("live:alpha").querySelector(".history-entry-chats").getAttribute("aria-expanded"), "true");
    document.querySelector('[data-date="2026-09-10"]').click();
    panel = row("live:alpha").querySelector(".history-entry-chat-panel");
    assert.equal(panel.querySelectorAll("li").length, 1);
    assert.match(panel.textContent, /내 채팅 1개/);
    const close = row("live:alpha").querySelector(".history-entry-chats");
    close.focus();
    close.click();
    assert.equal(row("live:alpha").querySelector(".history-entry-chat-panel").hidden, true);
    assert.equal(row("live:alpha").querySelector(".history-entry-detail").getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement, row("live:alpha").querySelector(".history-entry-chats"));
});

test("expanded broadcast chats paginate and retain focus, scroll, and expansion during new activity", async (t) => {
    const { document, row, chrome, history } = await openHistory(t, (history) =>
        addChats(history.entries["live:alpha"], "2026-09-10", 55)
    );
    row("live:alpha").querySelector(".history-entry-chats").click();
    assert.equal(row("live:alpha").querySelectorAll(".history-entry-chat-list li").length, 50);
    row("live:alpha").querySelector(".history-entry-chat-more").click();
    assert.equal(row("live:alpha").querySelectorAll(".history-entry-chat-list li").length, 55);
    assert.equal(row("live:alpha").querySelector(".history-entry-chat-more"), null);
    const focusedId = document.activeElement.dataset.chatId;
    assert.equal(focusedId, row("live:alpha").querySelectorAll(".history-entry-chat-list li")[50].dataset.chatId);
    row("live:alpha").querySelector(".history-entry-chat-list").scrollTop = 120;
    addChats(history.entries["live:alpha"], "2026-09-12", 1, "새 채팅");
    for (const listener of chrome.testState.storageChangeListeners)
        listener({ [STORAGE_KEY]: { newValue: history } }, "local");
    await waitForCondition(() => row("live:alpha").querySelectorAll(".history-entry-chat-list li").length === 56);
    assert.equal(row("live:alpha").querySelector(".history-entry-chats").getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement.dataset.chatId, focusedId);
    assert.equal(row("live:alpha").querySelector(".history-entry-chat-list").scrollTop, 120);
    row("live:alpha").querySelector(".history-entry-detail").click();
    row("live:alpha").querySelector(".history-entry-delete").click();
    await waitForCondition(() => !row("live:alpha"));
    assert.equal(document.querySelectorAll(".history-entry-chat-list").length, 0);
});

test("broadcast chat empty states distinguish retained counts from no collected chat", async (t) => {
    const { row } = await openHistory(t, (history) => {
        history.entries["live:alpha"].activityDaily = {
            "2026-09-10": { chatCount: 7, donationCount: 0, donationCheese: 0 },
        };
    });
    row("live:alpha").querySelector(".history-entry-chats").click();
    const archived = row("live:alpha").querySelector(".history-entry-chat-panel");
    assert.match(archived.textContent, /내 채팅 7개.*내용 보관 0개/);
    assert.match(archived.textContent, /누적 개수 유지/);
    assert.equal(archived.querySelector("ol"), null);
    row("live:beta").querySelector(".history-entry-detail").click();
    row("live:beta").querySelector(".history-entry-chats").click();
    assert.match(row("live:beta").querySelector(".history-entry-chat-panel").textContent, /저장된 내 채팅 없음/);
});

test("history filters before clipping sessions and selection preserves the current page without recalculating", async (t) => {
    const { dom, document, row } = await openHistory(t, (history) => {
        history.entries["live:beta"].title = "찾을 방송";
    });
    const w = dom.window;
    const inspected = [];
    const original = w.getEntrySessionsForScope;
    w.getEntrySessionsForScope = (entry, ...args) => {
        inspected.push(entry.id);
        return original(entry, ...args);
    };
    const search = document.getElementById("historySearch");
    search.value = "찾을";
    dispatch(dom, search, "input");
    assert.deepEqual(inspected, ["live:beta"]);
    inspected.length = 0;
    const item = row("live:beta");
    document.getElementById("historySelectionToggle").click();
    const toggle = item.querySelector(".history-item-select input");
    toggle.click();
    assert.equal(item.dataset.selected, "1");
    document.getElementById("selectVisibleHistory").click();
    assert.equal(toggle.checked, false);
    assert.equal(row("live:beta"), item);
    assert.deepEqual(inspected, []);
    search.value = "없는 방송";
    dispatch(dom, search, "input");
    assert.equal(row("live:beta"), undefined);
    assert.deepEqual(inspected, []);
});

test("history reuses time ranges for detail, page and sort, then recalculates a changed record with the same id", async (t) => {
    const { dom, document, row } = await openHistory(
        t,
        (history) => {
            for (let i = 0; i < 12; i++) {
                const id = "live:other-" + i;
                history.entries[id] = entry(id, "추가 기록 " + i, "2026-09-10", 65 + i);
            }
        },
        10
    );
    const w = dom.window;
    const read = w.getSessionRangesForScope;
    const calls = [];
    w.getSessionRangesForScope = (session, bounds) => {
        calls.push(session.id);
        return read(session, bounds);
    };
    row("live:alpha").querySelector(".history-entry-detail").click();
    document.getElementById("historyNextPage").click();
    document.getElementById("historyPrevPage").click();
    const sort = document.getElementById("historySort");
    sort.value = "longest";
    dispatch(dom, sort, "change");
    assert.equal(calls.length, 0);
    const oldRows = w.getVisibleRows().map((result) => result.entry);
    const [fresh] = w.normalizeHistory({ entries: [entry("live:alpha", "갱신한 제목", "2026-09-10", 1800)] });
    w.replaceHistoryEntries(oldRows.map((value) => (value.id === fresh.id ? fresh : value)));
    w.renderAll();
    assert.equal(calls.length, 1);
    assert.equal(w.getVisibleRows()[0].seconds, 1800);
    assert.match(row("live:alpha").textContent, /갱신한 제목/);
    assert.match(row("live:alpha").querySelector(".history-session-list").textContent, /30분/);
    document.querySelector('[data-date="2026-09-11"]').click();
    assert.equal(row("live:alpha"), undefined);
    assert.equal(w.getVisibleRows().length, 1);
    document.querySelector('[data-date="2026-09-11"]').click();
    assert.equal(w.getVisibleRows()[0].seconds, 1800);
    w.replaceHistoryEntries(oldRows.filter((value) => value.id !== fresh.id));
    w.renderAll();
    assert.equal(row("live:alpha"), undefined);
    assert.ok(w.getVisibleRows().every(({ entry }) => entry.id !== fresh.id));
});

test("month and date views clip only the boundary of a session without changing its original ranges", async (t) => {
    const midnight = Date.parse("2026-09-01T00:00:00+09:00");
    const watchedRanges = [-240, -60, 120].map((offset) => ({
        startAt: midnight + offset * 1000,
        endAt: midnight + (offset + 120) * 1000,
    }));
    const record = entry("live:boundary", "하루 경계", "2026-09-01", 360);
    record.firstWatchedAt = watchedRanges[0].startAt;
    record.lastWatchedAt = watchedRanges[2].endAt;
    record.dailySeconds = { "2026-08-31": 180, "2026-09-01": 180 };
    record.sessionDetails = [
        {
            id: "crossing",
            enteredAt: record.firstWatchedAt,
            leftAt: record.lastWatchedAt,
            watchedSeconds: 360,
            watchedRanges,
            dailySeconds: record.dailySeconds,
            closed: true,
        },
    ];
    const { dom, document } = await openHistory(
        t,
        (history) => {
            history.entries = { [record.id]: record };
        },
        1
    );
    const current = () => dom.window.getVisibleRows()[0];
    const { entry: original } = current();
    assert.equal(current().seconds, 180);
    assert.equal(current().sessionsForScope[0].scopeRanges[0].startAt, midnight);
    document.getElementById("prevMonth").click();
    assert.equal(current().seconds, 180);
    assert.equal(current().sessionsForScope[0].scopeRanges.at(-1).endAt, midnight);
    const scope = document.getElementById("historyScope");
    scope.value = "all";
    dispatch(dom, scope, "change");
    assert.equal(current().seconds, 360);
    assert.deepEqual(structuredClone(current().sessionsForScope[0].scopeRanges), watchedRanges);
    assert.deepEqual(structuredClone(original.sessionDetails[0].watchedRanges), watchedRanges);
});

test("ranking preserves Korean name order and stable id ties when watch times match", async (t) => {
    const names = ["가나다 2", "김", "나", "가나다 10", "서울", "가나다 2", "서울", "ABC"];
    const rows = names.map((name, i) => ({
        ...entry("live:" + i, name, "2026-09-10", 600),
        channelId: (i + 1).toString(16).padStart(32, "0"),
    }));
    const { document } = await openHistory(
        t,
        (history) => {
            history.entries = Object.fromEntries(rows.map((r) => [r.id, r]).reverse());
        },
        rows.length
    );
    document.getElementById("rankingViewTab").click();
    const expected = rows
        .slice()
        .sort((a, b) => a.channelName.localeCompare(b.channelName, "ko") || a.channelId.localeCompare(b.channelId));
    const rendered = Array.from(document.querySelectorAll("#channelRanking > li"));
    assert.deepEqual(
        rendered.map((item) => item.querySelector(".history-ranking-name").textContent),
        expected.map((r) => r.channelName)
    );
    assert.deepEqual(
        rendered.map((item) => item.dataset.channelId),
        expected.map((r) => r.channelId)
    );
});

test("history selection, details, and date filtering preserve keyboard focus on the same identity", async (t) => {
    const { document, row } = await openHistory(t);
    document.getElementById("historySelectionToggle").click();
    const selected = row("live:beta").querySelector("input");
    selected.focus();
    selected.click();
    assert.equal(document.activeElement, row("live:beta").querySelector("input"));
    assert.equal(document.activeElement.checked, true);
    for (const expanded of [true, false]) {
        const detail = row("live:beta").querySelector(".history-entry-detail");
        detail.focus();
        detail.click();
        assert.equal(document.activeElement, row("live:beta").querySelector(".history-entry-detail"));
        assert.equal(document.activeElement.getAttribute("aria-expanded"), String(expanded));
    }
    const date = document.querySelector('[data-date="2026-09-11"]');
    date.focus();
    date.click();
    assert.equal(document.activeElement, document.querySelector('[data-date="2026-09-11"]'));
    assert.equal(document.querySelectorAll(".history-item").length, 1);
});

test("a reordered async history refresh restores by record ID without stealing newer outside focus", async (t) => {
    const { dom, chrome, document, row, history } = await openHistory(t);
    const scheduled = new Map();
    let timerId = 0;
    dom.window.setTimeout = (callback) => {
        scheduled.set(++timerId, callback);
        return timerId;
    };
    dom.window.clearTimeout = (id) => scheduled.delete(id);
    let complete;
    chrome.storage.local.get = (_keys, callback) => {
        complete = callback;
    };
    const reload = async () => {
        complete = null;
        for (const listener of chrome.testState.storageChangeListeners)
            listener({ [STORAGE_KEY]: { newValue: history } }, "local");
        for (const [id, callback] of scheduled) {
            scheduled.delete(id);
            callback();
        }
        await waitForCondition(() => Boolean(complete));
    };
    row("live:alpha").querySelector(".history-entry-detail").focus();
    await reload();
    history.entries["live:beta"] = entry("live:beta", "같은 방송 제목", "2026-09-11", 1200);
    const original = document.activeElement;
    complete({ [STORAGE_KEY]: history });
    await waitForCondition(() => !original.isConnected);
    assert.equal(document.querySelector(".history-item").dataset.entryId, "live:beta");
    assert.equal(document.activeElement, row("live:alpha").querySelector(".history-entry-detail"));
    await reload();
    const search = document.getElementById("historySearch");
    search.focus();
    const oldRow = row("live:alpha");
    complete({ [STORAGE_KEY]: history });
    await waitForCondition(() => !oldRow.isConnected);
    assert.equal(document.activeElement, search);
});

test("hidden selections are explained in the page and delete confirmation, and can all be cleared", async (t) => {
    const { dom, chrome, document, row } = await openHistory(t);
    document.getElementById("historySelectionToggle").click();
    row("live:alpha").querySelector("input").click();
    row("live:beta").querySelector("input").click();
    const search = document.getElementById("historySearch");
    search.value = "없는 결과";
    dispatch(dom, search, "input");
    assert.equal(document.querySelectorAll(".history-item").length, 0);
    assert.equal(document.getElementById("selectionStatus").textContent, "선택 2개 · 현재 목록 밖 2개");
    const confirmations = [];
    dom.window.confirm = (text) => {
        confirmations.push(text);
        return false;
    };
    document.getElementById("deleteSelectedHistory").click();
    assert.match(confirmations[0], /현재 목록 밖의 기록 2개도 함께 삭제/);
    assert.equal(chrome.testState.runtimeMessages.length, 0);
    const clear = document.getElementById("clearSelection");
    clear.focus();
    clear.click();
    assert.equal(document.getElementById("selectionStatus").textContent, "선택 0개");
    assert.equal(document.getElementById("deleteSelectedHistory").disabled, true);
    assert.equal(clear.disabled, true);
    assert.equal(document.activeElement, search);
    assert.equal(search.value, "없는 결과");
    assert.equal(chrome.testState.runtimeMessages.length, 0);
});

test("deleting a hidden selection writes only the selected record IDs", async (t) => {
    const { dom, chrome, document, row } = await openHistory(t);
    document.getElementById("historySelectionToggle").click();
    row("live:alpha").querySelector("input").click();
    document.getElementById("prevMonth").click();
    assert.equal(document.getElementById("selectionStatus").textContent, "선택 1개 · 현재 목록 밖 1개");
    dom.window.confirm = () => true;
    document.getElementById("deleteSelectedHistory").click();
    await waitForCondition(() => document.getElementById("selectionStatus").textContent === "선택 0개");
    const mutations = chrome.testState.runtimeMessages.filter((message) => message.operation?.kind === "deleteEntries");
    assert.equal(mutations.length, 1);
    assert.deepEqual(Array.from(mutations[0].operation.entryIds), ["live:alpha"]);
    assert.ok(chrome.testState.local[STORAGE_KEY].entries["live:beta"]);
    assert.ok(chrome.testState.local[STORAGE_KEY].entries["live:august"]);
});

test("the calendar names the selected month and shows its total once, including months with no records", async (t) => {
    const { document } = await openHistory(t);
    for (const [month, duration] of [
        [9, "15분"],
        [8, "15분"],
        [7, "0분"],
    ]) {
        if (month !== 9) document.getElementById("prevMonth").click();
        assert.equal(document.getElementById("calendarTitle").textContent, `2026년 ${month}월`);
        assert.equal(document.getElementById("monthWatchLabel").textContent, `${month}월 시청`);
        assert.equal(document.getElementById("monthWatchTime").textContent, duration);
        assert.ok(document.getElementById("monthWatchTime").closest(".history-calendar-card"));
        assert.equal(document.getElementById("calendarFoot").textContent.includes(duration), false);
    }
});

test("month overview preserves filters and selection and returns focus to the previously selected date", async (t) => {
    const { dom, document, row, chrome } = await openHistory(t);
    document.getElementById("historySelectionToggle").click();
    const overview = document.getElementById("clearDateFilter");
    const dateHint = document.getElementById("calendarFoot");
    assert.equal(overview.disabled, true);
    assert.equal(dateHint.textContent, "날짜 선택 시 그날 기록만 표시");
    row("live:beta").querySelector("input").click();
    const search = document.getElementById("historySearch");
    search.value = "같은 방송";
    dispatch(dom, search, "input");
    const sort = document.getElementById("historySort");
    assert.equal(document.querySelector(".history-item").dataset.entryId, "live:beta");
    sort.value = "longest";
    dispatch(dom, sort, "change");
    assert.equal(document.querySelector(".history-item").dataset.entryId, "live:alpha");
    document.querySelector('[data-date="2026-09-11"]').click();
    assert.equal(document.querySelectorAll(".history-item").length, 1);
    assert.equal(dateHint.textContent, "9월 11일 기록만 표시");
    assert.equal(overview.disabled, false);
    assert.equal(overview.hidden, false);
    assert.equal(document.querySelector('[data-date="2026-09-11"]').getAttribute("aria-pressed"), "true");
    overview.focus();
    overview.click();
    assert.equal(document.querySelectorAll(".history-item").length, 2);
    assert.equal(document.querySelector(".history-item").dataset.entryId, "live:alpha");
    assert.equal(row("live:beta").querySelector("input").checked, true);
    assert.equal(search.value, "같은 방송");
    assert.equal(sort.value, "longest");
    assert.equal(overview.disabled, true);
    assert.equal(overview.hidden, true);
    assert.equal(dateHint.textContent, "날짜 선택 시 그날 기록만 표시");
    assert.equal(document.activeElement, document.querySelector('[data-date="2026-09-11"]'));
    assert.equal(document.querySelector('[data-date="2026-09-11"]').getAttribute("aria-pressed"), "false");
    assert.equal(chrome.testState.runtimeMessages.length, 0);
    document.querySelector('[data-date="2026-09-11"]').click();
    document.getElementById("prevMonth").click();
    assert.equal(overview.disabled, true);
});

test("history load errors persist until dismissal or successful reload", async (t) => {
    const { dom, chrome, document, history } = await openHistory(t);
    const scheduled = new Map();
    let timerId = 0;
    dom.window.setTimeout = (callback, delay) => {
        scheduled.set(++timerId, { callback, delay });
        return timerId;
    };
    dom.window.clearTimeout = (id) => scheduled.delete(id);
    chrome.storage.local.get = (_keys, callback) => {
        chrome.runtime.lastError = { message: "read failed" };
        callback({});
        chrome.runtime.lastError = null;
    };
    const refresh = document.getElementById("refresh");
    const message = document.getElementById("message");
    refresh.click();
    await waitForCondition(() => message.dataset.type === "error");
    assert.match(message.textContent, /‘새로고침’으로 다시 시도/);
    assert.equal(
        [...scheduled.values()].some(({ delay }) => delay === 1800),
        false
    );
    let dismiss = message.querySelector(".message-close");
    refresh.click();
    dismiss.focus();
    await waitForCondition(() => !dismiss.isConnected);
    dismiss = message.querySelector(".message-close");
    assert.equal(document.activeElement, dismiss, "repeated load failures retain dismiss-button focus");
    dismiss.focus();
    dismiss.click();
    assert.equal(message.classList.contains("hidden"), true);
    assert.equal(document.activeElement, refresh);
    refresh.click();
    await waitForCondition(() => !message.classList.contains("hidden"));
    chrome.storage.local.get = (_keys, callback) => callback({ [STORAGE_KEY]: history });
    for (const listener of chrome.testState.storageChangeListeners) listener({ [STORAGE_KEY]: {} }, "local");
    for (const [id, { callback }] of scheduled) {
        scheduled.delete(id);
        callback();
    }
    await waitForCondition(() => message.classList.contains("hidden"));
    assert.equal(document.getElementById("notice").dataset.state, "saved");
});

function visit(id, title, startText, minutes) {
    const enteredAt = Date.parse(startText);
    const leftAt = enteredAt + minutes * 60000;
    const date = startText.slice(0, 10);
    return {
        id,
        title,
        enteredAt,
        leftAt,
        watchedSeconds: minutes * 60,
        dailySeconds: { [date]: minutes * 60 },
        watchedRanges: [{ startAt: enteredAt, endAt: leftAt }],
        closed: true,
    };
}

test("records stay compact: single visits omit the count, actions sit beside the facts, details skip repeats", async (t) => {
    const { row } = await openHistory(t, (history) => {
        const alpha = history.entries["live:alpha"];
        alpha.sessionDetails = [
            visit("first", "같은 방송 제목", "2026-09-10T10:00:00+09:00", 5),
            visit("second", "중간에 바뀐 제목", "2026-09-10T12:00:00+09:00", 5),
        ];
    });
    assert.match(row("live:alpha").querySelector(".history-item-meta").textContent, /2회 입장/);
    assert.doesNotMatch(row("live:beta").querySelector(".history-item-meta").textContent, /회 입장/);
    const actions = row("live:alpha").querySelector(".history-item-actions");
    assert.equal(actions.parentElement, row("live:alpha"));
    assert.equal(actions.closest(".history-item-meta"), null);
    const detail = row("live:alpha").querySelector(".history-entry-detail");
    detail.click();
    assert.equal(row("live:alpha").querySelector(".history-entry-detail").textContent, "세부");
    const panel = row("live:alpha").querySelector(".history-entry-details");
    const cells = (label) =>
        Array.from(panel.querySelectorAll(".history-session-cell"))
            .filter((cell) => cell.firstChild.textContent === label)
            .map((cell) => cell.lastChild.textContent);
    assert.deepEqual(cells("방송 제목"), ["중간에 바뀐 제목"]);
    assert.ok(
        cells("퇴장").every((text) => /^\d{2}:\d{2}$/.test(text)),
        "same-day exits omit the date"
    );
    assert.equal(panel.querySelector(":scope > strong"), null, "the expanded panel does not repeat the row title");
});

test("calendar disables future days and the activity tab groups rows and shows donation tools only for donations", async (t) => {
    const { dom, document, row } = await openHistory(t, (history) => {
        addChats(history.entries["live:alpha"], "2026-09-10", 3);
        addChats(history.entries["live:beta"], "2026-09-11", 1, "다른 방송 채팅");
    });
    assert.equal(document.querySelector('[data-date="2026-09-20"]').disabled, true);
    assert.equal(document.querySelector('[data-date="2026-09-13"]').disabled, false);
    row("live:alpha").querySelector(".history-entry-chats").click();
    const chatPanel = row("live:alpha").querySelector(".history-entry-chat-panel");
    assert.match(chatPanel.querySelector(".history-activity-meta").textContent, /2026\.09\.10/);
    assert.match(chatPanel.querySelector("time").textContent, /^\d{2}:\d{2}:\d{2}$/);
    document.getElementById("activityViewTab").click();
    assert.equal(document.getElementById("donationImportControls").hidden, true);
    assert.equal(document.getElementById("donationImportRefresh").hidden, true);
    assert.equal(document.querySelectorAll("#activityList li").length, 4);
    assert.deepEqual(
        Array.from(document.querySelectorAll("#activityList .history-activity-group"), (node) => node.textContent),
        ["같은 방송 제목같은 방송 제목", "같은 방송 제목같은 방송 제목"]
    );
    assert.equal(document.querySelectorAll('#activityList li[data-group-start="1"]').length, 2);
    const type = document.getElementById("activityType");
    type.value = "donation";
    dispatch(dom, type, "change");
    assert.equal(document.getElementById("donationImportControls").hidden, false);
    assert.equal(document.getElementById("donationImportRefresh").hidden, false);
});

test("an empty history explains how records appear and offers one refresh action", async (t) => {
    const { document } = await openHistory(t, (history) => (history.entries = {}), 0);
    await waitForCondition(() => document.querySelector(".history-empty"));
    assert.match(document.querySelector(".history-empty").textContent, /아직 시청 기록 없음/);
    await waitForCondition(() => document.querySelector(".history-empty-hint strong")?.textContent === "1분 이상");
    assert.equal(document.querySelector(".history-empty a").getAttribute("href"), "options.html#update-guide-history");
    assert.equal(document.querySelector(".history-empty a").textContent, "시청 기록 설정 보기");
    assert.equal(document.getElementById("historySelectionToggle").disabled, true);
    assert.equal(document.getElementById("totalWatchTime").textContent, "0분");
    assert.equal(document.querySelectorAll("#refresh, #calendarRefresh").length, 1);
});

test("empty history reads the current recording settings without writing and ignores stale responses", async (t) => {
    const chrome = createFakeChrome({ sync: { liveWatchHistoryEnabled: false, liveWatchHistoryMinMinutes: 15 } });
    const reads = [];
    chrome.storage.sync.get = (keys, cb) => {
        assert.deepEqual(Array.from(keys), ["liveWatchHistoryEnabled", "liveWatchHistoryMinMinutes"]);
        reads.push(cb);
    };
    const dom = createDom("history.html", "history.html", chrome);
    t.after(() => dom.window.close());
    for (const src of [
        "shared/settings.js",
        ...dataScripts,
        "shared/donationHistory.js",
        "shared/vodTimeline.js",
        "history.js",
    ])
        evalRepoScript(dom, src);
    const { document } = dom.window;
    const notify = () => {
        for (const listener of chrome.testState.storageChangeListeners)
            listener({ liveWatchHistoryEnabled: { newValue: false } }, "sync");
    };
    await waitForCondition(() => reads.length === 1);
    const stale = reads.shift();
    notify();
    reads.shift()({ liveWatchHistoryEnabled: false, liveWatchHistoryMinMinutes: 15 });
    await waitForCondition(() => document.querySelector(".history-empty-hint").textContent.includes("꺼져"));
    stale({ liveWatchHistoryEnabled: true, liveWatchHistoryMinMinutes: 1 });
    await new Promise(setImmediate);
    assert.equal(document.querySelector(".history-empty-hint strong"), null);
    notify();
    reads.shift()({ liveWatchHistoryEnabled: true, liveWatchHistoryMinMinutes: 15 });
    await waitForCondition(() => document.querySelector(".history-empty-hint strong")?.textContent === "15분 이상");
    assert.deepEqual(chrome.testState.runtimeMessages, []);
    assert.deepEqual(chrome.testState.local, {});
    assert.deepEqual(chrome.testState.sync, { liveWatchHistoryEnabled: false, liveWatchHistoryMinMinutes: 15 });
});

const REPLAY_CHANNEL = "0123456789abcdef0123456789abcdef";

// A record without a stored replay; its title link starts the replay lookup.
async function openReplayLookup(t, fetchImpl) {
    const f = await openHistory(t, (history) => {
        history.entries["live:alpha"] = {
            ...history.entries["live:alpha"],
            channelId: REPLAY_CHANNEL,
            liveId: "777",
            liveOpenDate: "2026-09-10 10:00:00",
        };
    });
    const opened = [];
    f.dom.window.open = () => {
        const pending = { closed: false, opener: {}, location: { href: "" }, document: { title: "", body: {} } };
        pending.close = () => (pending.closed = true);
        opened.push(pending);
        return pending;
    };
    const requests = [];
    f.dom.window.fetch = async (url, options) => {
        requests.push(String(url));
        return fetchImpl(String(url), options);
    };
    const link = () => f.row("live:alpha").querySelector(".history-item-title-link");
    return { ...f, opened, requests, link };
}

test("replay lookup keeps paging when the first video page holds only uploads", async (t) => {
    const uploads = Array.from({ length: 30 }, (_, index) => ({
        videoNo: 5000 + index,
        videoType: "UPLOAD",
        videoTitle: `업로드 ${index}`,
        publishDate: "2026-09-13 10:00:00",
    }));
    const f = await openReplayLookup(t, (url) => {
        if (url.includes("/videos?") && url.includes("page=0"))
            return { ok: true, json: async () => ({ code: 200, content: { data: uploads } }) };
        if (url.includes("/videos?")) return { ok: true, json: async () => ({ code: 200, content: { data: [] } }) };
        throw new Error("unexpected request");
    });
    f.link().click();
    await waitForCondition(() => f.requests.some((url) => url.includes("page=1")));
});

test("activity playback uses the verified broadcast segment in either direction and keeps the end exclusive", async (t) => {
    const { dom } = await openHistory(t);
    const split = 17 * 3600;
    const start = "2026-09-10 10:00:00";
    const at = Date.parse("2026-09-10T10:00:00+09:00");
    const record = { channelId: REPLAY_CHANNEL, liveId: "10", liveOpenDate: start };
    const detail = (no, duration, links = {}) => ({
        videoNo: no,
        videoType: "REPLAY",
        channel: { channelId: REPLAY_CHANNEL },
        liveOpenDate: start,
        duration,
        ...links,
    });
    const rows = {
        100: detail(100, split, { prevVideo: { videoNo: 200 } }),
        200: detail(200, 120, { nextVideo: { videoNo: 100, duration: split } }),
    };
    dom.window.fetch = async (url) => ({
        ok: true,
        json: async () => ({ code: 200, content: rows[url.split("/").at(-1)] }),
    });
    const link = (no, seconds) => dom.window.resolveActivityReplay(record, String(no), at + seconds * 1000);
    assert.equal(await link(100, 42.8), "https://chzzk.naver.com/video/100?currentTime=42");
    assert.equal(await link(100, split), "https://chzzk.naver.com/video/200?currentTime=0");
    assert.equal(await link(200, split + 7), "https://chzzk.naver.com/video/200?currentTime=7");
    assert.equal(await link(200, 14), "https://chzzk.naver.com/video/100?currentTime=14");
    assert.equal(await link(200, split + 120), null);
    assert.equal(await link(100, -1), null);
    rows[200].duration = 119.5;
    assert.equal(await link(200, split + 119.4), "https://chzzk.naver.com/video/200?currentTime=119");
    assert.equal(await link(200, split + 119.5), null);
    rows[100].duration = String(split);
    rows[200].duration = "119.5";
    assert.equal(await link(100, 42), "https://chzzk.naver.com/video/100?currentTime=42");
    assert.equal(await link(100, split + 119.4), "https://chzzk.naver.com/video/200?currentTime=119");
    assert.equal(await link(200, split + 119.5), null);
    for (const invalid of ["", "unknown", "Infinity", true, [120]]) {
        rows[200].duration = invalid;
        assert.equal(await link(200, split), null);
    }
    rows[200].duration = 119.5;
    rows[100].nextVideo = { videoNo: 200, duration: split };
    assert.equal(await link(200, split + 1), null, "cyclic broadcast metadata cannot authorize a seek");
    rows[100].nextVideo = { videoNo: 50 };
    assert.equal(await link(200, split + 1), null, "a confirmed link can still have an unconfirmed older neighbour");
    delete rows[100].nextVideo;
    rows[200].nextVideo = { videoNo: 100 };
    assert.equal(
        await link(200, 10),
        null,
        "an older neighbour of unknown length cannot mark the current replay as first"
    );
    rows[200].nextVideo = { videoNo: 999, duration: split };
    assert.equal(await link(200, 10), null, "an incomplete chain cannot locate an activity");
    rows[100].liveId = "11";
    assert.equal(await link(100, 10), null, "same start but a conflicting live ID");
    rows[100].liveId = "10";
    rows[100].channel.channelId = "a".repeat(32);
    assert.equal(await link(100, 10), null, "same clock on another channel");
    delete record.liveOpenDate;
    assert.equal(await link(100, 10), null);
});

test("stored chat and live donation times open verified positions without writing a different replay cache", async (t) => {
    const { document, dom, chrome, row } = await openHistory(t, (history) => {
        const value = history.entries["live:alpha"];
        Object.assign(value, {
            channelId: REPLAY_CHANNEL,
            replayVideoNo: "4321",
            liveId: "777",
            liveOpenDate: "2026-09-10 10:00:00",
        });
        addChats(value, "2026-09-10", 2);
        const at = value.activities[0].at + 10000;
        value.activities.push({ id: `viewer:${at}:10`, at, kind: "donation", amount: 100, text: "후원" });
    });
    const detail = {
        videoNo: 4321,
        videoType: "REPLAY",
        duration: 600,
        channel: { channelId: REPLAY_CHANNEL },
        liveOpenDate: "2026-09-10 10:00:00",
        liveId: "777",
    };
    dom.window.fetch = async () => ({ ok: true, json: async () => ({ code: 200, content: detail }) });
    let pending;
    dom.window.open = () => (pending = { closed: false, location: { href: "" } });
    const open = async (element, expected, middle = false) => {
        pending = null;
        if (middle)
            element.dispatchEvent(
                new dom.window.MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true })
            );
        else element.click();
        await waitForCondition(() => pending?.location.href === expected);
    };
    row("live:alpha").querySelector(".history-entry-chats").click();
    await open(
        row("live:alpha").querySelector(".history-activity-replay"),
        "https://chzzk.naver.com/video/4321?currentTime=1"
    );
    document.getElementById("activityViewTab").click();
    await open(
        document.querySelector("#activityList .history-activity-replay"),
        "https://chzzk.naver.com/video/4321?currentTime=1",
        true
    );
    document.getElementById("activityType").value = "donation";
    dispatch(dom.window, document.getElementById("activityType"), "change");
    await open(
        document.querySelector("#activityList .history-activity-replay"),
        "https://chzzk.naver.com/video/4321?currentTime=10"
    );
    detail.duration = 3;
    await open(document.querySelector("#activityList .history-activity-replay"), "https://chzzk.naver.com/video/4321");
    assert.equal(
        chrome.testState.runtimeMessages.filter((message) => message.operation?.kind === "setReplayVideoNo").length,
        0
    );
});

test("a resolved replay opens even when saving its link to history fails", async (t) => {
    const video = { videoNo: 4321, videoType: "REPLAY", liveId: "777" };
    const f = await openReplayLookup(t, (url) => ({
        ok: true,
        json: async () => ({ code: 200, content: url.includes("/videos?") ? { data: [video] } : video }),
    }));
    let reply;
    f.chrome.runtime.sendMessage = (message, callback) => {
        assert.equal(message.operation.kind, "setReplayVideoNo");
        reply = callback;
    };
    f.link().click();
    await waitForCondition(() => reply);
    const [pending] = f.opened;
    assert.equal(pending.location.href, "https://chzzk.naver.com/video/4321");
    reply({ ok: false, error: "quota" });
    await waitForCondition(() => f.document.getElementById("message").textContent.includes("링크 저장 실패"));
    assert.equal(pending.closed, false);
    assert.equal(f.opened.length, 1);
    assert.equal(f.link().getAttribute("href"), `https://chzzk.naver.com/${REPLAY_CHANNEL}/videos`);
});

test("Enter on a title that is still looking up its replay opens no second waiting tab", async (t) => {
    const f = await openReplayLookup(t, () => new Promise(() => {}));
    const link = f.link();
    link.click();
    await waitForCondition(() => f.requests.length === 1);
    // Focus stays on the re-rendered link; Enter fires another click on it.
    f.link().click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.opened.length, 1);
    assert.equal(f.requests.length, 1);
});

test("a replay title opened in a new tab goes to the channel's videos instead of history.html#", async (t) => {
    const f = await openReplayLookup(t, () => new Promise(() => {}));
    assert.equal(f.link().getAttribute("href"), `https://chzzk.naver.com/${REPLAY_CHANNEL}/videos`);
});

test("the all-period list shows each record's own dates instead of the calendar month", async (t) => {
    const { dom, document, row } = await openHistory(t);
    const scope = document.getElementById("historyScope");
    scope.value = "all";
    dispatch(dom, scope, "change");
    await waitForCondition(() => row("live:august"));
    assert.equal(row("live:august").querySelector(".history-item-date").textContent, "2026.08.10");
    assert.equal(row("live:alpha").querySelector(".history-item-date").textContent, "2026.09.10");
});

test("history views declare functions before the page binds listeners and keep writes in the worker", () => {
    const { historyViews } = require("./helpers/history-scripts.js");
    const html = readRepoFile("history.html");
    assert.deepEqual(historyViews, [
        "history/formatters.js",
        "history/calendarView.js",
        "history/patternView.js",
        "history/rankingView.js",
        "history/activityView.js",
        "history/listView.js",
    ]);
    for (const file of historyViews) {
        assert.ok(html.indexOf('src="' + file + '"') < html.indexOf('src="history.js"'));
        const source = readRepoFile(file);
        assert.doesNotMatch(source, /chrome\.storage|indexedDB|\.addListener\(|\bfetch\(/, file);
        require("node:vm").runInNewContext(source, {}, { filename: file });
    }
});

test("history descriptions and status messages omit polite endings", () => {
    for (const file of [
        "history.html",
        "history.js",
        "historyBackup.js",
        ...require("./helpers/history-scripts.js").historyViews,
    ]) {
        const copySource = readRepoFile(file).replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|^\s*\/\/[^\r\n]*/gm, "");
        assert.doesNotMatch(
            copySource,
            /[가-힣](?<![필주개중수소강요])요(?=[.!?…"'\x60<])|(?:습|합|됩|입)니다|십시오/,
            file
        );
    }
});

test("pattern and ranking reuse unchanged sessions, with filtered overlaps split at KST midnight and 06:00", async (t) => {
    const { dom } = await openHistory(t);
    const w = dom.window;
    const midnight = Date.parse("2026-09-01T00:00:00+09:00");
    const morning = midnight + 6 * 3600_000;
    const broadcast = (id, startAt, endAt) => {
        const session = {
            id: "tab-" + id,
            enteredAt: startAt,
            leftAt: endAt,
            watchedSeconds: (endAt - startAt) / 1000,
            watchedRanges: [{ startAt, endAt }],
        };
        return w.normalizeHistory({ entries: [{ id: "live:" + id, sessionDetails: [session] }] })[0];
    };
    const a = broadcast("1", midnight - 60000, midnight + 60000);
    const b = broadcast("2", midnight, midnight + 120000);
    const c = broadcast("3", morning - 30000, morning + 30000);
    const rows = [a, b, c];
    const all = { startMs: -Infinity, endMs: Infinity };
    w.replaceHistoryEntries(rows);
    const session = a.sessionDetails[0];
    const ranges = session.watchedRanges;
    let reads = 0;
    Object.defineProperty(session, "watchedRanges", {
        get() {
            reads++;
            return ranges;
        },
    });
    const pattern = w.getWatchPattern(rows, all);
    assert.equal(pattern.total, 240);
    assert.deepEqual([...pattern.hours], [150, 30, 0, 60]);
    assert.deepEqual([...pattern.weekdays], [0, 60, 180, 0, 0, 0, 0]);
    assert.equal(w.getWatchPattern([a, c], all).total, 180);
    assert.equal(w.getWatchPattern([b], all).total, 120);
    assert.equal(w.getWatchPattern([], all).total, 0);
    assert.equal(w.getWatchPattern(rows, w.getMonthScopeBounds(2026, 9)).total, 180);
    assert.equal(reads, 0);
    assert.equal(w.getRecordedEntryRangesForScope(a, -Infinity, Infinity).length, 1);
    assert.equal(reads, 1);
    const later = broadcast("2", midnight + 120000, midnight + 210000);
    w.replaceHistoryEntries([a, later, c]);
    assert.equal(w.getWatchPattern([a, later, c], all).total, 270);
    assert.equal(w.getRecordedEntryRangesForScope(a, midnight, morning)[0].startAt, midnight);
    assert.equal(reads, 1);
    w.replaceHistoryEntries([c]);
    assert.deepEqual([...w.getWatchPattern([c], all).hours], [30, 30, 0, 0]);
});

test("watch patterns split recorded KST ranges, count overlapping channels once and preserve unknown time", async (t) => {
    const sunday = "2026-09-06";
    const monday = "2026-09-07";
    const at = (date, time) => Date.parse(date + "T" + time + ":00+09:00");
    const r = (date, start, endDate, end) => ({ startAt: at(date, start), endAt: at(endDate, end) });
    const a1 = r(sunday, "23:59", monday, "00:03");
    const a2 = r(monday, "05:59", monday, "06:01");
    const b = r(monday, "00:01", monday, "00:04");
    const { dom, document, chrome } = await openHistory(
        t,
        (history) => {
            const actual = (id, title, dates, seconds, ranges) => {
                const record = entry("live:" + id, title, monday, seconds);
                record.dailySeconds = dates;
                record.firstWatchedAt = ranges[0].startAt;
                record.lastWatchedAt = ranges.at(-1).endAt;
                record.sessionDetails = [
                    {
                        id,
                        enteredAt: record.firstWatchedAt,
                        leftAt: record.lastWatchedAt,
                        watchedSeconds: seconds,
                        dailySeconds: dates,
                        watchedRanges: ranges,
                    },
                ];
                return record;
            };
            const undated = entry("live:undated", "날짜 미상", monday, 120);
            undated.dailySeconds = {};
            history.entries = {
                a: actual("a", "선택 방송", { [sunday]: 60, [monday]: 300 }, 360, [a1, a2]),
                b: actual("b", "동시 방송", { [monday]: 210 }, 210, [b]),
                dated: entry("live:dated", "일별 기록", monday, 90),
                undated,
            };
        },
        3
    );
    const pattern = document.getElementById("watchPattern"),
        summary = document.getElementById("watchPatternSummary");
    assert.equal(pattern.open, false);
    assert.equal(document.querySelectorAll("#watchPatternHours li").length, 0);
    pattern.querySelector("summary").click();
    await waitForCondition(() => document.querySelectorAll("#watchPatternHours li").length > 0);
    const bucket = (id, label) =>
        [...document.getElementById(id).querySelectorAll("li")]
            .find((row) => row.querySelector(".history-pattern-label").textContent === label)
            ?.querySelector(".history-pattern-value").textContent;
    const week = (label) => bucket("watchPatternWeekdays", label),
        band = (label) => bucket("watchPatternHours", label);
    const scope = document.getElementById("historyScope"),
        search = document.getElementById("historySearch");
    assert.match(summary.textContent, /2026.09 · 라이브 3개 · 시청 9분/);
    assert.equal(week("일요일"), "1분 · 11.1%");
    assert.equal(week("월요일"), "8분 · 88.9%");
    assert.equal(band("00–06시"), "5분 · 55.6%");
    assert.equal(band("06–12시"), "1분 · 11.1%");
    assert.equal(band("12–18시"), "0초 · 0%");
    assert.equal(band("18–24시"), "1분 · 11.1%");
    assert.equal(band("시간대 미상"), "2분 · 22.2%");
    assert.match(document.getElementById("watchPatternNote").textContent, /전체 기간/);
    scope.value = "all";
    dispatch(dom.window, scope, "change");
    assert.match(summary.textContent, /전체 기간 · 라이브 4개 · 시청 11분/);
    assert.equal(week("요일 미상"), "2분 · 18.2%");
    assert.equal(band("시간대 미상"), "4분 · 36.4%");
    search.value = "선택 방송";
    dispatch(dom.window, search, "input");
    assert.match(summary.textContent, /라이브 1개 · 시청 6분/);
    assert.equal(band("시간대 미상"), undefined);
    assert.equal(band("00–06시"), "4분 · 66.7%");
    search.value = "아무 일치 없음";
    dispatch(dom.window, search, "input");
    assert.match(summary.textContent, /기록 없음/);
    assert.equal(document.getElementById("watchPatternCharts").hidden, true);
    search.value = "";
    dispatch(dom.window, search, "input");
    document.querySelector('#calendarDays [data-date="2026-09-07"]').click();
    assert.match(summary.textContent, /2026.09.07 · 라이브 3개 · 시청 8분/);
    assert.equal(week("월요일"), "8분 · 100%");
    assert.equal(week("일요일"), "0초 · 0%");
    assert.equal(band("18–24시"), "0초 · 0%");
    assert.equal(chrome.testState.runtimeMessages.length, 0);
});

test("watch patterns exclude unverified dates and do not spread legacy totals across entry and exit hours", async (t) => {
    const { dom, document } = await openHistory(
        t,
        (history) => {
            const record = entry("live:legacy", "합계만 보관", "2026-09-10", 180);
            record.dailySeconds = { "2026-08-40": 120 };
            record.lastWatchedAt = record.firstWatchedAt + 8 * 60 * 60 * 1000;
            history.entries = { legacy: record };
        },
        0
    );
    await waitForCondition(() => document.getElementById("totalLiveCount").textContent === "1개");
    document.querySelector("#watchPattern summary").click();
    await waitForCondition(() => document.getElementById("watchPatternSummary").textContent.includes("기록 없음"));
    const scope = document.getElementById("historyScope");
    scope.value = "all";
    dispatch(dom.window, scope, "change");
    const hours = document.getElementById("watchPatternHours").textContent,
        days = document.getElementById("watchPatternWeekdays").textContent;
    assert.match(hours, /시간대 미상3분 · 100%/);
    assert.match(days, /요일 미상3분 · 100%/);
    assert.match(days, /목요일0초 · 0%/);
});

test("month navigation splits a single broadcast at KST midnight without counting other days of the session", async (t) => {
    const { document } = await openHistory(
        t,
        (history) => {
            const value = entry("live:boundary", "월 경계", "2026-08-31", 180);
            const start = Date.parse("2026-08-31T23:59:00+09:00"),
                end = start + 180000;
            value.firstWatchedAt = start;
            value.lastWatchedAt = end;
            value.dailySeconds = { "2026-08-31": 60, "2026-09-01": 120 };
            value.sessionDetails = [
                {
                    id: "cross",
                    enteredAt: start,
                    leftAt: end,
                    dailySeconds: value.dailySeconds,
                    watchedSeconds: 180,
                    watchedRanges: [{ startAt: start, endAt: end }],
                },
            ];
            history.entries = { boundary: value };
        },
        1
    );
    const summary = document.getElementById("watchPatternSummary"),
        hours = document.getElementById("watchPatternHours");
    document.querySelector("#watchPattern summary").click();
    await waitForCondition(() => summary.textContent.includes("2026.09"));
    assert.match(summary.textContent, /라이브 1개 · 시청 2분/);
    assert.match(hours.textContent, /00–06시2분 · 100%/);
    document.getElementById("prevMonth").click();
    assert.match(summary.textContent, /2026.08 · 라이브 1개 · 시청 1분/);
    assert.match(hours.textContent, /18–24시1분 · 100%/);
    assert.match(document.getElementById("watchPatternWeekdays").textContent, /월요일1분 · 100%/);
});

test("conflicting dated totals do not inflate an older all-time watch record or invent its weekday", async (t) => {
    const { document, dom } = await openHistory(
        t,
        (history) => {
            const value = entry("live:conflict", "예전 기록", "2026-09-07", 120);
            value.dailySeconds = { "2026-09-07": 100, "2026-09-08": 100 };
            history.entries = { conflict: value };
        },
        1
    );
    const scope = document.getElementById("historyScope");
    scope.value = "all";
    dispatch(dom.window, scope, "change");
    document.querySelector("#watchPattern summary").click();
    await waitForCondition(() => document.querySelectorAll("#watchPatternWeekdays li").length > 0);
    assert.match(document.getElementById("watchPatternSummary").textContent, /시청 2분/);
    assert.match(document.getElementById("watchPatternWeekdays").textContent, /요일 미상2분 · 100%/);
    assert.match(document.getElementById("watchPatternHours").textContent, /시간대 미상2분 · 100%/);
});

test("history warns that blocked migration preserves the original and clears the notice after recovery", async (t) => {
    const { dom, chrome, document, history } = await openHistory(t);
    const { database } = dom.window.CheeseSpanner.utils.watchHistoryStorage;
    chrome.testState.local[STORAGE_KEY] = { database, updatedAt: 1 };
    chrome.runtime.sendMessage = (_, reply) => reply({ ok: false, code: "MIGRATION_BLOCKED" });
    assert.equal(await dom.window.loadHistory(), false);
    const message = document.getElementById("message");
    assert.match(message.textContent, /이전.*중단.*원본.*보존/);
    assert.match(message.textContent, /초기화.*원본/);
    chrome.runtime.sendMessage = (_, reply) => reply({ ok: true, history });
    assert.equal(await dom.window.loadHistory(), true);
    assert.equal(message.classList.contains("hidden"), true);
});

test("stored title spellings and unknown timestamps survive the history page display", async (t) => {
    const { dom } = await openHistory(t, (history) => {
        const row = history.entries["live:alpha"];
        row.channelName = "채널";
        row.title = "방송";
        row.titleHistory = ["채널 - 방송", "방송"];
    });
    const w = dom.window;
    const { entry: row } = w.getVisibleRows().find(({ entry }) => entry.id === "live:alpha");
    const panel = w.buildTitleHistoryList(row);
    assert.deepEqual(
        Array.from(panel.querySelectorAll(".history-title-row strong"), (el) => el.textContent),
        ["채널 - 방송", "방송"]
    );
    assert.deepEqual(
        Array.from(panel.querySelectorAll(".history-title-row span"), (el) => el.textContent),
        ["기록 시각 없음", "기록 시각 없음"]
    );
});

test("an inferred title cannot duplicate a prefixed stored spelling or displace a stored title", async (t) => {
    const { dom } = await openHistory(t, (history) => {
        const row = history.entries["live:alpha"];
        row.channelName = "채널";
        row.title = "채널 - 방송";
        row.titleHistory = ["채널 - 방송"];
        history.entries["live:beta"].titleHistory = Array.from({ length: 20 }, (_, i) => "기존 제목 " + i);
    });
    const rows = dom.window.getVisibleRows().map(({ entry }) => entry);
    const titles = (id) =>
        Array.from(dom.window.getEntryTitleRows(rows.find((row) => row.id === id)), (item) => item.title);
    assert.deepEqual(titles("live:alpha"), ["채널 - 방송"]);
    assert.deepEqual(
        titles("live:beta"),
        Array.from({ length: 20 }, (_, i) => "기존 제목 " + i)
    );
});

test("a full title history still matches the displayed current title and the oldest stored title", async (t) => {
    const titles = Array.from({ length: 20 }, (_, i) => `구형 방제 ${i + 1}회`);
    const { dom, document, row } = await openHistory(t, (history) => {
        const current = history.entries["live:alpha"];
        current.channelName = "채널";
        current.title = "채널 - 마지막 방송";
        current.titleHistory = titles;
    });
    const search = document.getElementById("historySearch");
    for (const query of ["마지막 방송", titles[0], titles.at(-1)]) {
        search.value = query;
        dispatch(dom, search, "input");
        assert.ok(row("live:alpha"), query);
        assert.equal(row("live:beta"), undefined);
    }
    const [{ entry }] = dom.window.getVisibleRows();
    assert.deepEqual(
        Array.from(dom.window.getEntryTitleRows(entry), (item) => item.title),
        titles
    );
});

for (const [reason, listPatch, detailPatch] of [
    ["different list channel", { channel: { channelId: "cd".repeat(16) } }, {}],
    ["different detail channel", {}, { channelId: "cd".repeat(16) }],
    ["different detail video", {}, { videoNo: 6543 }],
    ["an upload in the detail", {}, { videoType: "UPLOAD" }],
]) {
    test("replay lookup rejects a matching live ID with " + reason + " before opening or saving", async (t) => {
        const candidate = { videoNo: 4321, videoType: "REPLAY", liveId: "777", channel: { channelId: REPLAY_CHANNEL } };
        const f = await openReplayLookup(t, (url) => ({
            ok: true,
            json: async () => ({
                code: 200,
                content: url.includes("/videos?")
                    ? { data: [{ ...candidate, ...listPatch }] }
                    : { ...candidate, ...detailPatch },
            }),
        }));
        f.link().click();
        await waitForCondition(() => f.opened[0]?.closed || f.opened[0]?.location.href);
        assert.equal(f.opened[0].location.href, "");
        assert.equal(f.opened[0].closed, true);
        assert.equal(
            f.chrome.testState.runtimeMessages.some((m) => m.operation?.kind === "setReplayVideoNo"),
            false
        );
    });
}

test("a replay lookup completed after another tab replaced the record never opens or saves the previous link", async (t) => {
    const video = { videoNo: 4321, videoType: "REPLAY", liveId: "777" };
    let finish;
    const f = await openReplayLookup(t, (url) =>
        url.includes("/videos?")
            ? { ok: true, json: async () => ({ content: { data: [video] } }) }
            : url.endsWith("/videos/4321")
              ? new Promise((resolve) => {
                    finish = resolve;
                })
              : { ok: true, json: async () => ({ content: {} }) }
    );
    f.link().click();
    await waitForCondition(() => finish);
    const replacement = {
        ...f.chrome.testState.local[STORAGE_KEY].entries["live:alpha"],
        channelId: "ab".repeat(16),
        title: "교체된 방송",
        liveId: "888",
        replayVideoNo: "999",
    };
    f.chrome.testState.local[STORAGE_KEY].entries["live:alpha"] = replacement;
    await f.dom.window.loadHistory();
    assert.equal(f.link().href, "https://chzzk.naver.com/video/999");
    finish({ ok: true, json: async () => ({ content: video }) });
    await waitForCondition(() => f.opened[0]?.closed || f.opened[0]?.location.href);
    assert.equal(f.opened[0].location.href, "");
    assert.equal(f.opened[0].closed, true);
    assert.equal(
        f.chrome.testState.runtimeMessages.some((m) => m.operation?.kind === "setReplayVideoNo"),
        false
    );
    assert.equal(f.chrome.testState.local[STORAGE_KEY].entries["live:alpha"].replayVideoNo, "999");
});

test("ranking counts one hex channel across mixed-case views and includes activity-only donation totals", async (t) => {
    const f = await openHistory(
        t,
        (history) => {
            history.entries["live:alpha"].channelId = REPLAY_CHANNEL;
            history.entries["live:beta"].channelId = REPLAY_CHANNEL.toUpperCase();
            const donation = entry("live:gift", "활동만", "2026-09-12", 0);
            donation.channelId = REPLAY_CHANNEL.toUpperCase();
            donation.activityDaily = { "2026-09-12": { donationCheese: 1500, donationCount: 1, chatCount: 0 } };
            history.entries["live:gift"] = donation;
        },
        3
    );
    f.document.getElementById("rankingViewTab").click();
    const list = f.document.querySelectorAll("#channelRanking li");
    assert.equal(list.length, 1);
    assert.equal(list[0].dataset.channelId, REPLAY_CHANNEL);
    assert.match(list[0].textContent, /2개 방송/);
    assert.match(list[0].textContent, /1,500치즈/);
    assert.match(list[0].textContent, /15분/);
});

test("history shows a legacy aggregate and checkpoint even with an empty active session list", async (t) => {
    const f = await openHistory(t);
    const raw = entry("live:retired", "이전 합계", "2026-09-10", 600);
    raw.sessionDetails = [];
    raw.retiredSessionCheckpoints = [
        {
            id: "old",
            enteredAt: raw.firstWatchedAt,
            leftAt: raw.lastWatchedAt,
            watchedSeconds: 600,
            dailySeconds: raw.dailySeconds,
            closed: true,
            checkpointedAt: raw.lastWatchedAt,
        },
    ];
    const visible = f.dom.window.normalizeHistory({ entries: [raw] });
    assert.equal(visible.length, 1);
    assert.equal(visible[0].watchedSeconds, 600);
    assert.equal(visible[0].dailySeconds["2026-09-10"], 600);
});
