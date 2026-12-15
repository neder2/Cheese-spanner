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
        "shared/data.js",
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

test("history descriptions and status messages omit polite endings", () => {
    for (const file of ["history.html", "history.js", "historyBackup.js"]) {
        const copySource = readRepoFile(file).replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|^\s*\/\/[^\r\n]*/gm, "");
        assert.doesNotMatch(
            copySource,
            /[가-힣](?<![필주개중수소강요])요(?=[.!?…"'\x60<])|(?:습|합|됩|입)니다|십시오/,
            file
        );
    }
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
