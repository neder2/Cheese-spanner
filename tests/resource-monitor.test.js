const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const {
    createFakeChrome,
    dispatchTrusted,
    evalRepoScript,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const HEADER =
    '<header id="header"><div class="_container_test"><form></form><div class="_section_test"><span id="cheese-spanner-live-start-registration"></span><span id="cheese-spanner-chat-multiview"></span><button>기존 메뉴</button></div></div></header>';
const ENTRY = "#cheese-spanner-resource-entry";
const PANEL = "#cheese-spanner-resource-monitor";

function setup(t, { ui = false, enabled = true } = {}) {
    const dom = new JSDOM("<!doctype html><body>" + HEADER + '<div class="pzp-pc"><video></video></div>', {
        url: "https://chzzk.naver.com/video/111",
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    const { window } = dom;
    const { document } = window;
    const calls = [];
    const responses = [];
    const entries = [];
    const fetch = async (url, init) => {
        calls.push({ url, init });
        const status = responses.shift() || 200;
        if (status === "fail") throw new Error("offline");
        if (status === "delay")
            return new Promise((_, reject) =>
                init.signal.addEventListener("abort", () => reject(new window.DOMException("Canceled", "AbortError")))
            );
        return { status, ok: status === 200, json: async () => ({ value: "private text" }) };
    };
    window.fetch = fetch;
    const chrome = createFakeChrome({ sync: { resourceMonitorButtonEnabled: enabled } });
    window.chrome = chrome;
    const storageReads = [];
    for (const area of ["local", "sync"])
        chrome.storage[area].getBytesInUse = (key, cb) => {
            storageReads.push([area, key]);
            cb(1000);
        };
    window.PerformanceObserver = class {
        static supportedEntryTypes = ["resource", "longtask", "event"];
        constructor(callback) {
            this.callback = callback;
            entries.push(this);
        }
        observe({ type }) {
            this.type = type;
        }
        disconnect() {
            this.disconnected = true;
        }
        fire(item) {
            this.callback({ getEntries: () => [item] });
        }
    };
    const copied = [];
    Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async (text) => copied.push(text) } });
    for (const file of [
        "shared/settings.js",
        "shared/data.js",
        "content.js",
        "shared/uiTheme.js",
        "shared/liveTiming.js",
        "features/streamInfoModel.js",
        "features/resourceMonitor/model.js",
    ])
        evalRepoScript(dom, file);
    if (ui)
        for (const file of [
            "features/routeBridgePage.js",
            "features/resourceMonitor/sampler.js",
            "features/resourceMonitor/view.js",
            "features/resourceMonitor.js",
        ])
            evalRepoScript(dom, file);
    document.dispatchEvent(new window.Event("DOMContentLoaded"));
    const root = window.CheeseSpanner;
    const options = (value) => {
        const state = chrome.testState;
        const key = "resourceMonitorButtonEnabled";
        const change = { oldValue: state.sync[key], newValue: value };
        state.sync[key] = value;
        for (const cb of [...state.storageChangeListeners]) cb({ [key]: change }, "sync");
    };
    const click = (el) => dispatchTrusted(el, new window.MouseEvent("click", { bubbles: true, composed: true }));
    const entry = () => document.querySelector(ENTRY + " > button");
    const panel = () => document.querySelector(PANEL);
    const find = (query) => panel().shadowRoot.querySelector(query);
    const open = async () => {
        await waitForCondition(entry);
        click(entry());
        await waitForCondition(panel);
    };
    t.after(() => {
        window.dispatchEvent(new window.Event("pagehide"));
        window.close();
        assert.equal(window.fetch, fetch);
        assert.deepEqual(chrome.testState.local, {});
        assert.deepEqual(chrome.testState.runtimeMessages, []);
    });
    return {
        window,
        document,
        root,
        chrome,
        calls,
        responses,
        entries,
        storageReads,
        copied,
        options,
        entry,
        panel,
        find,
        click,
        open,
    };
}

test("resource metrics count exclusive synchronous work and roll over with bounded, gap-aware samples", (t) => {
    const { root } = setup(t);
    let clock = 0;
    const model = root.resourceMonitorModel.create(() => clock);
    model.resume();
    const outer = model.hooks.task("채팅 도구", 12);
    clock = 3;
    const inner = model.hooks.task("목록", 5);
    clock = 11;
    inner();
    clock = 20;
    outer();
    model.hooks.chatRow();
    model.hooks.fragment("보조 1", 1800);
    model.hooks.fragment("보조 1", 200);
    model.hooks.fragment("untrusted", 200);
    model.hooks.fragment("보조 2", -1);
    model.hooks.cache(true, true);
    model.hooks.cache(true, false);
    model.hooks.cache(false, false);
    clock = 1000;
    model.sample(58);
    const view = model.read();
    assert.equal(view.work, 20);
    assert.equal(view.features[0].work, 12);
    assert.equal(view.mutations, 17);
    assert.equal(view.last.fps, 58);
    assert.equal(view.last.chat, 1);
    assert.equal(view.last.duration, 1000);
    assert.deepEqual(Object.fromEntries(view.last.workFeatures), { "채팅 도구": 12, 목록: 8 });
    assert.equal(view.fragments.length, 1);
    assert.equal(view.fragments[0].bytes, 2000);
    assert.deepEqual([view.cacheHits, view.joined, view.cacheMisses], [1, 1, 1]);
    const late = model.hooks.request("늦은 요청");
    const partial = model.hooks.task("중단 직전");
    clock += 4;
    partial();
    model.pause();
    clock += 60000;
    model.resume();
    late("error");
    clock += 1000;
    model.sample(30);
    assert.equal(model.read().elapsed, 2004);
    assert.equal(model.read().last.duration, 1000);
    assert.equal(model.read().last.workFeatures.length, 0);
    assert.equal(model.read().pending, 0);
    assert.equal(model.read().failed, 0);
    assert.equal(model.read().last.gap, true);
    assert.equal(model.read().last.requestFeatures, null);
    for (let i = 0; i < 1850; i++) {
        clock += 1000;
        model.sample(60);
    }
    assert.equal(model.read().samples.length, 1800);
});

test("resource timing preserves unknown sizes, real cache zeros and separate page responsiveness", (t) => {
    const { root } = setup(t);
    let clock = 0;
    const model = root.resourceMonitorModel.create(() => clock);
    model.resume();
    const entry = {
        entryType: "resource",
        name: "https://api.chzzk.naver.com/private-id",
        transferSize: 0,
        decodedBodySize: 0,
    };
    model.observe(entry);
    model.observe({ ...entry, name: "chrome-extension://secret/file.js", transferSize: 300 });
    clock += 1000;
    model.sample(0);
    assert.equal(model.read().resources, 1);
    assert.equal(model.read().measured, 0);
    assert.equal(model.read().last.bytes, null);
    assert.equal(model.read().last.fps, null);
    model.observe({ ...entry, decodedBodySize: 120 });
    clock += 1000;
    model.sample(60);
    assert.equal(model.read().last.bytes, 0);
    model.observe({ ...entry, transferSize: 3800 });
    model.observe({ entryType: "longtask", duration: 82 });
    model.observe({ entryType: "longtask", duration: 12 });
    model.observe({ entryType: "event", processingStart: 1001, startTime: 980 });
    clock += 2000;
    model.sample(120);
    const view = model.read();
    assert.equal(view.measured, 2);
    assert.equal(view.last.bytes, 1900);
    assert.equal(view.longTasks, 1);
    assert.equal(view.blocking, 32);
    assert.equal(view.maxDelay, 21);
    assert.doesNotMatch(JSON.stringify(view), /private-id|secret/);
});

test("the shared request path strips instrumentation, counts each fetch once and preserves failures and cancellation", async (t) => {
    const f = setup(t);
    const root = f.root;
    const model = root.resourceMonitorModel.create(() => f.window.performance.now());
    const url = "https://api.chzzk.naver.com/private-video?secret";
    const options = { monitorFeature: "영상 검색", headers: { Accept: "application/json" } };
    const send = (extra = {}) => root.utils.fetchJson(url, { ...options, ...extra });
    await send();
    model.resume();
    root.resourceMetrics = model.hooks;
    const cache = new Map();
    const read = () => root.utils.fetchCachedRequest(cache, "secret", () => send(), { maxEntries: 5, ttlMs: 10000 });
    const [a, b] = await Promise.all([read(), read()]);
    assert.equal(a, b);
    assert.equal(a.value, "private text");
    await read();
    assert.equal(f.calls.length, 2);
    assert.equal("monitorFeature" in f.calls[0].init, false);
    assert.equal(f.calls[1].init.credentials, "include");
    assert.equal(f.calls[1].init.headers.Accept, "application/json");
    f.responses.push(429, "fail", "delay", "delay");
    await assert.rejects(send(), /HTTP 429/);
    await assert.rejects(send(), /offline/);
    const abort = new f.window.AbortController();
    const pending = send({ signal: abort.signal });
    abort.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await assert.rejects(send({ timeoutMs: 2 }), { name: "AbortError" });
    const view = model.read();
    assert.deepEqual(
        [view.requests, view.responses, view.pending, view.failed, view.canceled, view.limited, view.timedOut],
        [5, 4, 0, 3, 1, 1, 1]
    );
    assert.equal(view.features[0].requests, 5);
    assert.deepEqual([view.cacheHits, view.joined, view.cacheMisses], [1, 1, 1]);
    assert.doesNotMatch(JSON.stringify(view), /private|secret/);
});

test("monitor is idle until a trusted click, can be hidden independently and cleans up on extension loss", async (t) => {
    const f = setup(t, { ui: true });
    await waitForCondition(f.entry);
    assert.equal(f.entry().parentElement.nextElementSibling.id, "cheese-spanner-live-start-registration");
    assert.equal(f.root.resourceMetrics, undefined);
    f.entry().click();
    assert.equal(f.panel(), null);
    assert.equal(f.entries.length, 0);
    assert.equal(f.storageReads.length, 0);
    await f.open();
    assert.equal(f.entries.length, 3);
    assert.equal(f.storageReads.length, 2);
    assert.equal(f.calls.length, 0);
    assert.equal(f.entry().getAttribute("aria-expanded"), "true");
    f.options(false);
    assert.equal(f.panel(), null);
    assert.equal(f.entry(), null);
    assert.equal(f.root.resourceMetrics, undefined);
    assert.ok(f.entries.every((e) => e.disconnected));
    f.options(true);
    await f.open();
    f.window.chrome.runtime.id = undefined;
    f.window.dispatchEvent(new f.window.Event("cheese-spanner:routechange:detected"));
    await waitForCondition(() => !f.panel(), { timeoutMs: 2200 });
    assert.equal(f.entry(), null);
    assert.equal(f.root.resourceMetrics, undefined);
});

function graphFixture(t, motion = { matches: false }) {
    const f = setup(t);
    f.window.matchMedia = () => motion;
    const dom = { window: f.window };
    evalRepoScript(dom, "features/resourceMonitor/view.js");
    const view = f.root.resourceMonitorView.create({ close() {}, reset() {}, toggle() {} });
    f.document.body.append(view.host);
    t.after(() => view.destroy());
    const plot = f.find(".plot");
    const probe = f.find(".probe");
    const tooltip = f.find(".tooltip");
    plot.getBoundingClientRect = () => ({ width: 360, left: 50 });
    const hover = (x) => plot.dispatchEvent(new f.window.MouseEvent("pointermove", { clientX: 50 + x }));
    const key = (key) =>
        plot.dispatchEvent(
            new f.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, composed: true })
        );
    let clock = 0;
    const model = f.root.resourceMonitorModel.create(() => clock);
    model.resume();
    const sample = (at, fps = 60) => {
        clock = at;
        model.sample(fps);
        view.render({ ...model.read(), support: { resource: true } });
    };
    function task(name, ms) {
        const finish = model.hooks.task(name);
        clock += ms;
        finish();
    }
    return { ...f, view, model, plot, probe, tooltip, hover, key, sample, task };
}

test("work and request shares include all features in the chart period, independent of the session totals", (t) => {
    const f = graphFixture(t);
    const first = () => f.find(".ranking .line");
    const period = f.find("select");
    const setRange = (seconds) => {
        period.value = String(seconds);
        period.dispatchEvent(new f.window.Event("change"));
    };
    f.task("채팅 도구", 12);
    f.task("재생 조작", 4);
    f.task("시청 안내", 3);
    f.task("패널 조절", 1);
    f.model.hooks.request("영상 검색")("ok");
    f.model.hooks.request("영상 검색")("limit");
    f.model.hooks.request("방송 목록")("cancel");
    f.sample(1000);
    assert.equal(f.find(".ranking").children.length, 3);
    assert.match(f.find(".breakdown").textContent, /총 20 ms/);
    assert.match(f.find(".explain").textContent, /평균 20 ms/);
    assert.equal(first().querySelector("span").textContent, "채팅 도구");
    assert.equal(first().querySelector("small").textContent, "60%");
    assert.equal(first().querySelector("i").style.width, "60%");
    f.hover(358);
    assert.match(f.find(".topWork").textContent, /채팅 도구 12 ms/);
    assert.match(f.find(".origins").textContent, /영상 검색 2건/);
    f.sample(3000);
    assert.match(f.find(".explain").textContent, /평균 6.7 ms/);
    f.sample(62000);
    assert.equal(first(), null);
    f.task("재생 조작", 2);
    f.sample(63000);
    assert.match(first().textContent, /재생 조작100%2 ms/);
    f.click(f.find(".card.requests"));
    assert.equal(f.find(".ranking").textContent, "선택 구간에 확장 요청 없음");
    assert.equal(f.find(".card.requests b").textContent, "3");
    assert.match(f.find(".card.requests small").textContent, /1건 실패/);
    setRange(300);
    assert.match(first().textContent, /영상 검색66.7%2건/);
    f.click(f.find(".card.work"));
    assert.match(first().textContent, /채팅 도구54.5%12 ms/);
    f.click(f.find(".more"));
    assert.equal(f.find(".details .insight"), null);
    assert.match(f.find(".details > table:first-child tbody .item th").textContent, /채팅 도구54.5%/);
    f.click(f.find("nav button"));
    f.click(f.find(".card.requests"));
    f.click(f.find(".more"));
    assert.equal(f.find(".insight").textContent, "확장 요청 3건 중 1건 실패");
    f.click(f.find("nav button:last-child"));
    assert.equal(f.find(".insight").textContent, "서버 요청 제한 · 잠시 후 재시도");
});

test("feature explanations follow the current ranking and clear on keyboard dismissal, regrouping and suspension", (t) => {
    const f = graphFixture(t);
    const tip = f.find(".featureTip");
    const pointer = (el, type = "pointerover") => el.dispatchEvent(new f.window.MouseEvent(type, { bubbles: true }));
    f.task("앰비언트 효과", 8);
    f.task("채팅 도구", 1);
    f.sample(1000);
    const rank = f.find(".ranking .featureName");
    assert.equal(tip.hidden, true);
    pointer(rank);
    assert.equal(tip.hidden, false);
    assert.equal(tip.getAttribute("role"), "tooltip");
    assert.equal(rank.getAttribute("aria-describedby"), tip.id);
    assert.match(tip.textContent, /앰비언트 효과.*플레이어에서 꺼도.*설정 스위치/);
    f.task("채팅 도구", 12);
    f.sample(2000);
    assert.match(tip.textContent, /채팅 도구.*모아보기/);
    assert.doesNotMatch(tip.textContent, /앰비언트/);
    pointer(rank, "pointerout");
    assert.equal(tip.hidden, true);
    assert.equal(rank.hasAttribute("aria-describedby"), false);
    f.click(f.find(".more"));
    const label = f.find('.item[data-name="앰비언트 효과"] .featureName');
    label.focus();
    assert.equal(tip.hidden, false);
    const escape = new f.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        composed: true,
    });
    label.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(tip.hidden, true);
    assert.equal(f.panel().shadowRoot.activeElement, label);
    pointer(label);
    f.click(f.find(".toggleAll"));
    assert.equal(tip.hidden, true);
    f.click(f.find(".flat"));
    pointer(f.find(".item .featureName"));
    assert.equal(tip.hidden, false);
    f.view.setMini(true);
    assert.equal(tip.hidden, true);
    f.view.setMini(false);
    pointer(f.find(".item .featureName"));
    f.view.clearActivity();
    assert.equal(tip.hidden, true);
    assert.equal(f.calls.length, 0);
});

test("network feature explanations follow reused cells, hide on blur and never include request data", (t) => {
    const f = graphFixture(t);
    f.model.hooks.request("댓글 조회 · 공용")("ok");
    f.sample(1000);
    f.click(f.find("nav button:nth-child(3)"));
    const label = f.find("tbody .featureName");
    const tip = f.find(".featureTip");
    label.focus();
    assert.match(tip.textContent, /댓글 조회 · 공용.*댓글 탭.*영상 검색/);
    f.model.hooks.request("영상 검색")("ok");
    f.model.hooks.request("영상 검색")("ok");
    f.sample(2000);
    assert.equal(label.textContent, "영상 검색");
    assert.match(tip.textContent, /영상 검색.*다시보기 제목/);
    label.blur();
    assert.equal(tip.hidden, true);
    label.focus();
    f.click(f.find("nav button"));
    assert.equal(tip.hidden, true);
    assert.equal(f.calls.length, 0);
});

test("feature groups total each measurement once, collapse independently and keep updating across views", (t) => {
    const f = graphFixture(t);
    f.task("채팅 도구", 4);
    f.task("채팅 시각", 3);
    f.task("채팅 시각", 2);
    f.task("화면 밝기", 8);
    f.model.hooks.request("채팅 도구")("ok");
    f.model.hooks.request("추가 조회")("ok");
    f.sample(1000);
    f.click(f.find(".more"));
    const rows = (cls) => Array.from(f.find(".features tbody").querySelectorAll(cls), (r) => r.dataset.name);
    const chats = () => f.find('.group[data-name="채팅"]');
    const toggle = () => f.click(chats().querySelector("button"));
    const cells = (row) =>
        Array.from(row.cells)
            .slice(1)
            .map((td) => td.textContent);
    assert.equal(f.find(".byGroup").getAttribute("aria-pressed"), "true");
    assert.deepEqual(rows(".group"), ["채팅", "화면·효과", "기타"]);
    assert.deepEqual(rows(".item"), ["채팅 시각", "채팅 도구", "화면 밝기", "추가 조회"]);
    assert.deepEqual(cells(chats()), ["9", "4", "3", "1"]);
    assert.deepEqual(cells(f.find('.group[data-name="기타"]')), ["—", "—", "0", "1"]);
    assert.equal(f.find(".item small").textContent, "29.4%", "grouping keeps the total time denominator");
    toggle();
    assert.equal(chats().querySelector("button").getAttribute("aria-expanded"), "false");
    assert.deepEqual(rows(".item"), ["화면 밝기", "추가 조회"]);
    f.task("채팅 도구", 3);
    f.task("앰비언트 효과", 10);
    f.sample(2000);
    assert.deepEqual(rows(".group"), ["화면·효과", "채팅", "기타"]);
    assert.deepEqual(cells(chats()), ["12", "4", "4", "1"]);
    assert.equal(chats().querySelectorAll(".changed").length, 2);
    assert.deepEqual(rows(".item"), ["앰비언트 효과", "화면 밝기", "추가 조회"]);
    f.click(f.find(".flat"));
    assert.deepEqual(rows(".item"), ["앰비언트 효과", "화면 밝기", "채팅 도구", "채팅 시각", "추가 조회"]);
    assert.equal(f.find(".toggleAll").hidden, true);
    assert.equal(f.find(".features .changed"), null);
    f.click(f.find(".byGroup"));
    assert.equal(chats().querySelector("button").getAttribute("aria-expanded"), "false");
    f.click(f.find(".toggleAll"));
    assert.deepEqual(rows(".item"), []);
    f.task("이어보기 핀", 2);
    f.sample(3000);
    assert.deepEqual(rows(".item"), [], "new categories respect collapse all");
    toggle();
    assert.deepEqual(rows(".item"), ["채팅 도구", "채팅 시각"]);
    assert.equal(f.find(".features .changed"), null);
    f.view.setMini(true);
    f.view.setMini(false);
    f.click(f.find("nav button"));
    f.click(f.find(".more"));
    assert.deepEqual(rows(".item"), ["채팅 도구", "채팅 시각"]);
    f.click(f.find(".toggleAll"));
    f.click(f.find(".toggleAll"));
    assert.equal(rows(".item").length, 6);
    assert.equal(f.calls.length, 0);
});

test("column buttons rank groups, members and all features independently from the network list", (t) => {
    const f = graphFixture(t);
    f.task("채팅 도구", 6);
    f.task("채팅 시각", 10);
    f.task("채팅 도구", 5);
    f.task("재생 조작", 3);
    for (let i = 0; i < 3; i++) f.model.hooks.request("재생 조작")("ok");
    f.model.hooks.request("채팅 도구")("limit");
    f.model.hooks.request("영상 검색")("ok");
    f.sample(1000);
    f.click(f.find(".more"));
    const sort = (index) => f.click(f.find("thead").rows[0].cells[index].querySelector("button"));
    const order = (cls) => Array.from(f.find("tbody").querySelectorAll(cls), (r) => r.dataset.name);
    const direction = () => {
        assert.equal(f.find("thead").querySelectorAll("[aria-sort]").length, 1);
        return f.find("th[aria-sort]").getAttribute("aria-sort");
    };
    assert.deepEqual(order(".item"), ["채팅 도구", "채팅 시각", "재생 조작", "영상 검색"]);
    sort(2);
    assert.equal(direction(), "descending");
    assert.deepEqual(order(".item"), ["채팅 시각", "채팅 도구", "재생 조작", "영상 검색"]);
    sort(2);
    assert.equal(direction(), "ascending");
    assert.deepEqual(order(".group"), ["재생·화질", "채팅", "방송 탐색"]);
    assert.deepEqual(order(".item"), ["재생 조작", "채팅 도구", "채팅 시각", "영상 검색"]);
    sort(4);
    assert.equal(order(".group")[0], "재생·화질");
    f.click(f.find(".flat"));
    sort(0);
    assert.equal(direction(), "ascending");
    assert.deepEqual(order(".item"), ["영상 검색", "재생 조작", "채팅 도구", "채팅 시각"]);
    sort(0);
    assert.equal(order(".item")[0], "채팅 시각");
    sort(3);
    assert.equal(order(".item")[0], "채팅 도구");
    sort(1);
    assert.deepEqual(order(".item"), ["채팅 도구", "채팅 시각", "재생 조작", "영상 검색"]);
    sort(1);
    assert.deepEqual(order(".item"), ["재생 조작", "채팅 시각", "채팅 도구", "영상 검색"]);
    assert.equal(f.find(".changed"), null);
    f.task("재생 조작", 12);
    f.sample(2000);
    assert.deepEqual(order(".item"), ["채팅 시각", "채팅 도구", "재생 조작", "영상 검색"]);
    assert.equal(f.model.read().features[0].name, "재생 조작", "table order never mutates the snapshot ranking");
    f.click(f.find("nav button:nth-child(3)"));
    assert.equal(f.find("tbody td").textContent, "재생 조작");
    sort(2);
    assert.equal(f.find("tbody td").textContent, "채팅 도구");
    assert.equal(direction(), "descending");
    f.click(f.find("nav button:nth-child(2)"));
    assert.equal(direction(), "ascending");
    assert.equal(f.find(".flat").getAttribute("aria-pressed"), "true");
    assert.equal(f.find("tbody .item").dataset.name, "채팅 시각");
});

test("feature table flashes only the changed measurements for each feature, even when ranks swap", (t) => {
    const f = graphFixture(t);
    f.task("채팅 도구", 10);
    f.task("재생 조작", 5);
    f.sample(1000);
    assert.equal(f.find(".card.work .caption").textContent, "확장 지연");
    assert.equal(f.find(".card.fps small").textContent, "FPS");
    f.click(f.find(".more"));
    f.click(f.find(".flat"));
    const table = f.find(".details table");
    const rows = table.tBodies[0].rows;
    const changed = (tr) => Array.from(tr.querySelectorAll(".changed"), (el) => el.parentElement.cellIndex);
    const end = (type) => {
        for (const el of table.querySelectorAll(".changed")) {
            const event = new f.window.Event(type, { bubbles: true });
            Object.defineProperty(event, "animationName", { value: "value-change" });
            el.dispatchEvent(event);
        }
    };
    assert.equal(table.tHead.rows[0].cells[1].getAttribute("aria-sort"), "descending");
    const [chat, player] = rows;
    assert.equal(table.querySelector(".changed"), null);
    f.task("재생 조작", 8);
    f.sample(2000);
    assert.equal(rows[0], player);
    assert.equal(rows[1], chat);
    assert.deepEqual(changed(chat), [], "share and position changes do not signal new work");
    assert.deepEqual(changed(player), [1, 2, 3]);
    end("animationend");
    assert.equal(table.querySelector(".changed"), null);
    f.model.hooks.request("채팅 도구")("ok");
    f.model.hooks.request("영상 검색")("ok");
    f.task("재생 조작", 2);
    f.sample(3000);
    assert.deepEqual(changed(player), [1, 3]);
    assert.deepEqual(changed(chat), [4]);
    assert.deepEqual(changed(rows[2]), [4]);
    end("animationcancel");
    f.sample(4000);
    assert.equal(table.querySelector(".changed"), null);
    f.task("재생 조작", 1);
    f.sample(5000);
    assert.deepEqual(changed(player), [1, 3]);
    f.view.setMini(true);
    assert.equal(table.querySelector(".changed"), null);
    f.task("채팅 도구", 4);
    f.sample(6000);
    assert.match(f.find(".mini").textContent, /60 FPS.*확장 지연/);
    f.view.setMini(false);
    assert.equal(table.querySelector(".changed"), null);
    assert.equal(chat.cells[1].textContent, "14");
    f.view.clearActivity();
    f.task("채팅 도구", 3);
    f.sample(7000);
    assert.equal(table.querySelector(".changed"), null);
    assert.equal(chat.cells[1].textContent, "17");
});

test("feature values keep updating without flashes when reduced motion is on", (t) => {
    const f = graphFixture(t, { matches: true });
    f.sample(1000);
    f.click(f.find(".more"));
    assert.equal(f.find(".features tbody tr"), null);
    f.task("다시보기 시각", 7);
    f.sample(2000);
    f.task("다시보기 시각", 2);
    f.sample(3000);
    assert.equal(f.find(".features tbody .item td").textContent, "9");
    assert.equal(f.find(".features .changed"), null);
});

test("summary separates observed playback, interruptions, page responsiveness and missing traffic sizes", (t) => {
    const f = graphFixture(t);
    const summary = () => f.find(".summary").textContent;
    const support = { resource: true, longtask: true };
    const render = (media) => f.view.render({ ...f.model.read(), support, media, mediaState: "측정 대기" });
    const video = {
        current: { state: "measuring", buffer: 9.4 },
        observedSeconds: 12.3,
        stalls: { count: 0, seconds: 0, ongoing: false },
        frames: { fps: 60, percent: null },
    };
    render();
    assert.doesNotMatch(summary(), /없음/);
    const resource = { entryType: "resource", name: "https://example.org/hidden", transferSize: 0, decodedBodySize: 0 };
    f.model.observe(resource);
    f.model.observe({ entryType: "longtask", duration: 63 });
    f.sample(1000, 120);
    render();
    assert.match(summary(), /최근 1초간 긴 작업 1회/);
    assert.match(f.find(".card.bytes").textContent, /크기 미확인/);
    f.click(f.find(".card.bytes"));
    assert.match(f.find(".ranking").textContent, /0 \/ 1건/);
    f.model.observe({ ...resource, decodedBodySize: 120 });
    f.sample(2000, 120);
    assert.equal(f.find(".card.bytes b").textContent, "0 B");
    assert.match(f.find(".card.bytes small").textContent, /일부 집계/);
    render({ ...video, observedSeconds: 0 });
    assert.doesNotMatch(summary(), /버퍼링 없이/);
    render(video);
    assert.match(summary(), /12초간 버퍼링 없이.*60 FPS.*9.4초/);
    f.click(f.find(".card.fps"));
    assert.match(f.find(".ranking").textContent, /탭 화면 갱신120 FPS.*메인 영상 재생60 FPS/);
    const waiting = { ...video, stalls: { count: 2, seconds: 3.5, ongoing: true } };
    render(waiting);
    assert.match(summary(), /버퍼링 중.*총 대기 3.5초/);
    for (const state of ["ad", "seeking", "paused", "ended"]) {
        render({ ...waiting, current: { state } });
        assert.doesNotMatch(summary(), /버퍼링 중|버퍼링 없이/);
    }
    render({ ...video, stalls: { ...waiting.stalls, ongoing: false } });
    assert.match(summary(), /버퍼링 2회.*총 3.5초 대기 · 현재 재생 중/);
    f.click(f.find(".summary"));
    assert.match(f.find(".details").textContent, /미리 받은 분량9.4초/);
    f.click(f.find("nav button"));
    f.model.pause();
    f.model.resume();
    f.sample(3000);
    render();
    assert.match(summary(), /최근 1초간 긴 작업 없음/);
    assert.equal(f.calls.length, 0);
});

test("chart inspection associates the exact sample with its measurements, requests, gaps and keyboard cursor", (t) => {
    const f = graphFixture(t);
    const { hooks } = f.model;
    f.sample(1000, 50);
    for (const label of ["영상 검색", "채팅 멀티뷰", "방송 목록", "영상 검색", "채팅 멀티뷰", "영상 검색"])
        hooks.request(label)("ok");
    hooks.task("채팅 도구")();
    f.model.observe({ entryType: "resource", name: "https://example.org/secret", transferSize: 4500 });
    f.sample(2000, 57);
    f.sample(3000, 59);
    f.hover(5);
    assert.equal(f.probe.hidden, true, "an unobserved lead-in is not a measurement");
    f.hover(322);
    assert.equal(f.probe.hidden, false);
    assert.equal(f.find(".stamp b").textContent, "00:00:02");
    assert.match(f.tooltip.textContent, /57 FPS/);
    assert.match(f.tooltip.textContent, /4.5 KB\/s/);
    assert.match(f.tooltip.textContent, /6건\/s/);
    assert.equal(f.find(".origins").textContent, "영상 검색 3건 · 채팅 멀티뷰 2건 · 외 1건");
    assert.doesNotMatch(f.tooltip.textContent, /secret/);
    f.plot.dispatchEvent(new f.window.Event("pointerleave"));
    assert.equal(f.probe.hidden, true);
    f.plot.focus();
    assert.equal(f.find(".stamp b").textContent, "00:00:03");
    assert.equal(f.find(".origins").hidden, true);
    f.key("ArrowLeft");
    assert.equal(f.find(".stamp b").textContent, "00:00:02");
    f.key("Home");
    assert.equal(f.find(".stamp b").textContent, "00:00:01");
    assert.equal(f.tooltip.querySelector("div:nth-child(5) b").textContent, "—");
    f.key("End");
    assert.equal(f.find(".stamp b").textContent, "00:00:03");
    f.key("Escape");
    assert.equal(f.probe.hidden, true);
    f.click(f.find(".card.bytes"));
    f.hover(286);
    assert.equal(f.probe.hidden, true);
    f.hover(322);
    assert.match(f.find(".chosen").textContent, /4.5 KB\/s/);
    f.model.pause();
    f.model.resume();
    f.sample(4000);
    f.hover(338);
    assert.equal(f.probe.hidden, true, "no interpolation across an observation break");
    f.hover(358);
    assert.equal(f.probe.hidden, false);
    f.view.setMini(true);
    assert.equal(f.probe.hidden, true);
});

test("long chart ranges inspect the displayed peak rather than the last value in the same bucket", (t) => {
    const f = graphFixture(t);
    f.find("select").value = "1800";
    f.click(f.find(".card.requests"));
    f.model.hooks.request("영상 검색")("ok");
    f.model.hooks.request("방송 목록")("cancel");
    f.sample(1000, 40);
    f.sample(2000, 60);
    f.sample(1800000, 60);
    f.hover(1);
    assert.equal(f.find(".stamp b").textContent, "00:00:01");
    assert.match(f.find(".chosen").textContent, /2건\/s/);
    assert.match(f.tooltip.textContent, /40 FPS/);
    assert.match(f.find(".origins").textContent, /영상 검색 1건/);
    f.find("select").value = "60";
    f.find("select").dispatchEvent(new f.window.Event("change"));
    assert.equal(f.probe.hidden, true);
    f.hover(1);
    assert.equal(f.probe.hidden, true);
});

test("only extension request starts pulse the counter, grouped until the effect expires, including mini mode", async (t) => {
    const f = setup(t, { ui: true });
    await f.open();
    const hooks = f.root.resourceMetrics;
    const card = f.find(".card.requests");
    const box = f.find("section");
    const active = () => box.classList.contains("burst");
    hooks.cache(true, true);
    f.entries[0].fire({
        entryType: "resource",
        startTime: f.window.performance.now(),
        name: "https://example.org",
        transferSize: 3300,
    });
    await new Promise((resolve) => f.window.requestAnimationFrame(resolve));
    assert.equal(active(), false);
    const done = hooks.request("영상 검색");
    hooks.request("영상 검색")("ok");
    await waitForCondition(active);
    assert.equal(card.dataset.burst, "+2");
    assert.equal(card.querySelector("b").textContent, "2");
    hooks.request("채팅 멀티뷰")("error");
    await waitForCondition(() => card.dataset.burst === "+3");
    f.click(f.find(".miniButton"));
    assert.equal(f.find(".mini .requests b").textContent, "3");
    await waitForCondition(() => !active(), { timeoutMs: 1800 });
    done("ok");
    await new Promise((resolve) => f.window.requestAnimationFrame(resolve));
    assert.equal(active(), false);
    hooks.request("영상 검색")("cancel");
    await waitForCondition(active);
    assert.equal(card.dataset.burst, "+1");
    assert.equal(f.find(".mini .requests b").textContent, "4");
    f.click(f.find(".miniButton"));
    f.click(f.find(".reset"));
    assert.equal(active(), false);
    assert.equal(card.dataset.burst, undefined);
    assert.equal(card.querySelector("b").textContent, "0");
    f.root.resourceMetrics.request("방송 목록");
    for (const hidden of [true, false]) {
        Object.defineProperty(f.document, "hidden", { value: hidden, configurable: true });
        f.document.dispatchEvent(new f.window.Event("visibilitychange"));
    }
    await new Promise((resolve) => f.window.requestAnimationFrame(resolve));
    assert.equal(active(), false, "a request before suspension does not flash on return");
});

test("monitor keeps a single open panel across header replacement, SPA and fullscreen, and isolates keyboard controls", async (t) => {
    const f = setup(t, { ui: true });
    await f.open();
    const panel = f.panel();
    const title = f.find(".title");
    const button = f.find(".miniButton");
    const hooks = f.root.resourceMetrics;
    assert.ok(title.closest(f.root.utils.PLAYER_SHORTCUT_PANEL_SELECTOR));
    assert.equal(f.root.utils.isSpaceConsumerTarget(panel), true);
    f.click(button);
    assert.equal(panel.style.height, "48px");
    assert.equal(f.root.resourceMetrics, hooks);
    f.document.getElementById("header").outerHTML = HEADER;
    f.window.history.pushState({}, "", "/lives");
    await waitForCondition(() => f.entry()?.getAttribute("aria-expanded") === "true");
    assert.equal(f.document.querySelectorAll(ENTRY).length, 1);
    assert.equal(f.panel(), panel);
    const player = f.document.querySelector(".pzp-pc");
    Object.defineProperty(f.document, "fullscreenElement", { value: player, configurable: true });
    f.document.dispatchEvent(new f.window.Event("fullscreenchange"));
    assert.equal(panel.parentElement, player);
    Object.defineProperty(f.document, "fullscreenElement", { value: null });
    f.document.dispatchEvent(new f.window.Event("fullscreenchange"));
    assert.equal(panel.parentElement, f.document.body);
    f.click(button);
    const box = () => ({
        left: parseFloat(panel.style.left),
        top: parseFloat(panel.style.top),
        width: parseFloat(panel.style.width),
        height: parseFloat(panel.style.height),
    });
    panel.getBoundingClientRect = box;
    const key = (el, code) =>
        el.dispatchEvent(
            new f.window.KeyboardEvent("keydown", { key: code, bubbles: true, composed: true, cancelable: true })
        );
    const initial = box();
    key(title, "ArrowRight");
    assert.equal(box().left, initial.left + 8);
    key(f.find(".size"), "ArrowRight");
    assert.equal(box().width, initial.width + 8);
    Object.defineProperties(f.window, { innerWidth: { value: 350 }, innerHeight: { value: 378 } });
    f.window.dispatchEvent(new f.window.Event("resize"));
    const { left, top, width, height } = box();
    assert.ok(left >= 0 && left + width <= 350 && top >= 0 && top + height <= 378);
    key(title, "Escape");
    assert.equal(f.panel(), null);
    assert.equal(f.document.activeElement, f.entry());
    assert.equal(f.root.resourceMetrics, undefined);
});

test("hidden tabs suspend observers, reset discards pending data, and diagnostics do not copy user fields", async (t) => {
    const f = setup(t, { ui: true });
    await f.open();
    const old = f.entries[0];
    const late = f.root.resourceMetrics.request("영상 검색");
    const resource = {
        name: "https://api.chzzk.naver.com/user-id?secret=1",
        entryType: "resource",
        transferSize: 2020,
        startTime: f.window.performance.now(),
    };
    const hidden = (value) => {
        Object.defineProperty(f.document, "hidden", { value, configurable: true });
        f.document.dispatchEvent(new f.window.Event("visibilitychange"));
    };
    hidden(true);
    assert.ok(f.entries.every((o) => o.disconnected));
    assert.equal(f.root.resourceMetrics, undefined);
    hidden(false);
    assert.equal(f.entries.length, 6);
    f.click(f.find(".reset"));
    late("error");
    old.fire(resource);
    f.root.resourceMetrics.request("방송 목록")("limit");
    f.entries.at(-3).fire({ ...resource, startTime: f.window.performance.now() });
    f.find(".copy").click();
    assert.equal(f.copied.length, 0);
    await waitForCondition(() => f.find(".status").textContent !== "00:00:00", { timeoutMs: 2500 });
    f.click(f.find(".copy"));
    assert.equal(f.copied.length, 1);
    assert.match(f.copied[0], /방송 목록/);
    assert.match(f.copied[0], /429 1/);
    assert.match(f.copied[0], /2 KB \(1\/1\)/);
    assert.doesNotMatch(f.copied[0], /영상 검색|user-id|secret|https:/);
    f.window.dispatchEvent(new f.window.Event("pagehide"));
    assert.ok(f.entries.every((o) => o.disconnected));
    assert.equal(f.panel(), null);
    assert.equal(f.root.resourceMetrics, undefined);
    f.window.dispatchEvent(new f.window.Event("pageshow"));
    await waitForCondition(f.entry);
    assert.equal(f.panel(), null);
    assert.equal(f.root.resourceMetrics, undefined);
});
