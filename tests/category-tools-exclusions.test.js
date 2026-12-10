const assert = require("node:assert/strict");
const test = require("node:test");
const { createCategoryUI, category, state, settle, CATEGORY_KEY } = require("./helpers/category-exclusions-ui.js");
const { dispatchTrusted } = require("./helpers/extension-page-fixture.js");
const {
    createCategoryExclusionsStorage,
    createCategoryExclusionsWorker,
} = require("./helpers/category-exclusions-worker.js");

const result = (items) => ({ code: 200, content: { results: items } });
const hidden = (ui, id) => ui.window.document.getElementById(id).getAttribute("data-bcgt-hide") === "1";
async function search(ui, keyword, categories) {
    ui.input(keyword);
    ui.runDelay();
    ui.searches.at(-1).resolve(result(categories));
    await settle();
}

function withState(revision, categories) {
    return createCategoryExclusionsWorker(
        createCategoryExclusionsStorage({ [CATEGORY_KEY]: state(revision, categories) })
    );
}

async function runEntryRetry(ui, delay) {
    const found = [...ui.timers].find(([, timer]) => timer.delay === delay);
    assert.ok(found, `expected an exclusion read retry after ${delay} ms`);
    const [id, timer] = found;
    ui.timers.delete(id);
    timer.callback();
    await settle();
    return timer.callback;
}

test("viewer-ranked search hides zero candidates while preserving saved exclusions and stores identity only", async (t) => {
    const worker = withState(1, [category()]);
    const ui = await createCategoryUI(t, { worker, categoryCounts: { A: 0, low: 5, high: 200 } });
    const menu = ui.open();
    await search(ui, "게임", [category(), category("GAME", "low", "낮음"), category("GAME", "high", "높음")]);
    assert.deepEqual(
        [...menu.querySelectorAll("[data-category-add]")].map((button) => button.getAttribute("aria-label")),
        ["높음 제외", "낮음 제외"]
    );
    assert.ok(ui.window.document.querySelector('button[aria-label="게임 하나 제외 해제"]'));
    assert.equal(
        worker.storage.local[CATEGORY_KEY].categories.length,
        1,
        "zero viewers never delete a saved exclusion"
    );
    ui.trustedClick(menu.querySelector("[data-category-add]"));
    await settle();
    const saved = worker.storage.local[CATEGORY_KEY].categories.find((item) => item.categoryId === "high");
    assert.deepEqual(Object.keys(saved).sort(), ["categoryId", "categoryType", "categoryValue"]);
    assert.equal(menu.querySelector("[data-category-add]").disabled, true);
});

async function deleteCategoryKey(worker) {
    await new Promise((resolve) => worker.storage.chrome.storage.local.remove(CATEGORY_KEY, resolve));
    assert.equal(Object.hasOwn(worker.storage.local, CATEGORY_KEY), false);
}

async function writeCategoryState(worker, value) {
    await new Promise((resolve) => worker.storage.chrome.storage.local.set({ [CATEGORY_KEY]: value }, resolve));
}

async function addSelectedCategory(ui, selected) {
    ui.open();
    await search(ui, selected.categoryValue, [selected]);
    ui.trustedClick(ui.window.document.querySelector("[data-category-add]"));
    await settle();
}

test("category exclusions mount only in global lives, restore exact identities, and numeric reset preserves them", async (t) => {
    const storage = createCategoryExclusionsStorage({ [CATEGORY_KEY]: state(3, [category()]) });
    const ui = await createCategoryUI(t, { worker: createCategoryExclusionsWorker(storage) });
    const menu = ui.open();
    assert.ok(menu.querySelector("[data-category-exclusions]"));
    assert.equal(menu.firstElementChild, menu.querySelector("[data-category-exclusions]"));
    assert.equal(ui.window.document.querySelector("[data-filter-reset]").disabled, true);
    assert.equal(ui.window.document.querySelector(".bcgt-filter-label").textContent, "필터");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.equal(hidden(ui, "b"), false, "the same ID in a different type is not excluded");
    assert.equal(hidden(ui, "c"), false, "a matching title is not a category identity");
    ui.hooks.numeric("views", 100);
    await ui.hooks.apply();
    assert.equal(ui.window.document.querySelector("[data-filter-reset]").disabled, false);
    ui.window.document.querySelector("[data-filter-reset]").click();
    await ui.hooks.apply();
    assert.equal(ui.window.document.querySelector("[data-filter-reset]").disabled, true);
    assert.equal(ui.window.document.querySelector(".bcgt-filter-label").textContent, "필터");
    assert.equal(hidden(ui, "a"), true);
    assert.equal(storage.local[CATEGORY_KEY].revision, 3);
    ui.dom.reconfigure({ url: "https://chzzk.naver.com/category/GAME/A/lives" });
    ui.hooks.pageChange();
    assert.equal(ui.window.document.querySelector("[data-category-exclusions]"), null);
    assert.equal(hidden(ui, "a"), false);
});

test("category search requires trusted explicit selection and commits only after storage succeeds", async (t) => {
    const ui = await createCategoryUI(t);
    const menu = ui.open();
    ui.input("게임");
    assert.match(menu.querySelector("[data-category-search-status]").textContent, /입력/);
    ui.runDelay();
    assert.equal(ui.searches.length, 1);
    ui.searches[0].resolve(
        result([category(), category("SPORTS", "A", "게임 하나"), category("ETC", "Talk", "이야기")])
    );
    await settle();
    let button = menu.querySelector("[data-category-add]");
    assert.ok(button);
    assert.equal(menu.querySelectorAll(".bcgt-category-type")[0].textContent, "게임 · 시청자 1명");
    assert.equal(menu.querySelectorAll(".bcgt-category-type")[1].textContent, "SPORTS · 시청자 1명");
    assert.equal(menu.querySelectorAll(".bcgt-category-type")[2].textContent, "기타 · 시청자 1명");
    button.click();
    button.dispatchEvent(new ui.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    assert.equal(
        ui.messages.filter((message) => message.operation.kind === "add").length,
        0,
        "page-generated events cannot issue storage mutations"
    );
    const gate = ui.worker.storage.pauseNext("set");
    ui.trustedClick(button);
    await gate.started;
    assert.equal(button.disabled, true);
    assert.match(button.textContent, /저장/);
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false, "pending storage does not commit a selection");
    gate.release();
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.ok(ui.window.document.querySelector('button[aria-label="게임 하나 제외 해제"]'));
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 1);
    button = menu.querySelector("[data-category-add]");
    assert.equal(button.disabled, true);
    assert.match(button.textContent, /제외 중/);
});

test("a trusted switch pauses both tabs while saved exclusions stay editable and restore on a new page", async (t) => {
    const worker = withState(3, [category()]);
    const first = await createCategoryUI(t, { worker });
    const second = await createCategoryUI(t, { worker });
    const switchOf = (ui) => ui.window.document.querySelector('#cheese-spanner-category-exclusions [role="switch"]');
    const toggle = switchOf(first);
    const plus = first.window.document.querySelector("[data-category-add-open]");
    assert.ok(plus.querySelector('svg[aria-hidden="true"]'));
    assert.equal(plus.getAttribute("title"), "제외 항목 추가");
    assert.equal(toggle.textContent.trim(), "");
    assert.ok(toggle.getAttribute("aria-label"));
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    toggle.click();
    await settle();
    assert.equal(worker.storage.categoryWrites.length, 0);

    const gate = worker.storage.pauseNext("set");
    toggle.setAttribute("aria-checked", "false");
    first.trustedClick(toggle);
    await gate.started;
    try {
        assert.equal(toggle.getAttribute("aria-checked"), "true", "the committed isolated state drives the switch");
        assert.equal(toggle.getAttribute("aria-disabled"), "true");
        first.trustedClick(toggle);
        assert.equal(first.messages.filter((message) => message.operation.kind === "setApplied").length, 1);
    } finally {
        gate.release();
    }
    await settle();
    for (const ui of [first, second]) {
        await ui.hooks.apply();
        assert.equal(switchOf(ui).getAttribute("aria-checked"), "false");
        assert.equal(hidden(ui, "a"), false);
    }
    first.hooks.listSearch("Beta");
    await first.hooks.apply();
    assert.equal(hidden(first, "a"), true, "pausing exclusions still respects the independent list search");
    assert.equal(hidden(first, "b"), false);
    first.hooks.listSearch("");
    const other = category("SPORTS", "A", "다른 게임");
    await addSelectedCategory(second, other);
    const fresh = await createCategoryUI(t, { worker });
    await fresh.hooks.apply();
    assert.equal(switchOf(fresh).getAttribute("aria-checked"), "false");
    assert.equal(hidden(fresh, "b"), false);
    assert.deepEqual(worker.storage.local[CATEGORY_KEY].categories, [category(), other]);

    worker.storage.failNext("set");
    fresh.trustedClick(switchOf(fresh));
    await settle();
    assert.equal(switchOf(fresh).getAttribute("aria-checked"), "false");
    assert.match(fresh.window.document.querySelector("[data-category-store-status]").textContent, /저장 실패/);
    fresh.trustedClick(switchOf(fresh));
    await settle();
    for (const ui of [first, second, fresh]) {
        await ui.hooks.apply();
        assert.equal(switchOf(ui).getAttribute("aria-checked"), "true");
        assert.equal(hidden(ui, "a"), true);
        assert.equal(hidden(ui, "b"), true);
        assert.equal(hidden(ui, "c"), false);
    }
});

for (const pending of [true, false]) {
    test(`Escape closes the category picker ${pending ? "while saving" : "after saving"} a focused result`, async (t) => {
        const ui = await createCategoryUI(t);
        const menu = ui.open();
        await search(ui, "게임", [category()]);
        const opener = ui.window.document.querySelector("[data-category-add-open]");
        const resultButton = menu.querySelector("[data-category-add]");
        resultButton.focus();
        const gate = ui.worker.storage.pauseNext("set");
        ui.trustedClick(resultButton);
        await gate.started;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            gate.release();
        };
        t.after(release);
        if (!pending) {
            release();
            await settle();
        }
        const active = ui.window.document.activeElement;
        assert.equal(active, menu.querySelector("[data-category-search]"));
        dispatchTrusted(active, new ui.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.equal(opener.getAttribute("aria-expanded"), "false");
        assert.equal(ui.window.document.activeElement, opener);
        release();
        await settle();
        assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 1);
    });
}

test("two open menus share sequential additions and individual removal through the packaged worker", async (t) => {
    const worker = withState(0, []);
    const first = await createCategoryUI(t, { worker });
    const second = await createCategoryUI(t, { worker });
    first.open();
    second.open();
    await search(first, "하나", [category()]);
    await search(second, "다른 유형", [category("SPORTS", "A", "게임 하나")]);
    const gate = worker.storage.pauseNext("set");
    first.trustedClick(first.window.document.querySelector("[data-category-add]"));
    await gate.started;
    t.after(() => {
        if (worker.storage.local[CATEGORY_KEY].revision === 0) gate.release();
    });
    second.trustedClick(second.window.document.querySelector("[data-category-add]"));
    await settle();
    assert.equal(worker.storage.local[CATEGORY_KEY].categories.length, 0);
    gate.release();
    await settle();
    assert.equal(worker.storage.local[CATEGORY_KEY].categories.length, 2);
    for (const ui of [first, second]) {
        assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 2);
        await ui.hooks.apply();
        assert.equal(hidden(ui, "a"), true);
        assert.equal(hidden(ui, "b"), true);
    }
    second.trustedClick(second.window.document.querySelector("[data-category-summary-remove]"));
    await settle();
    assert.equal(worker.storage.local[CATEGORY_KEY].categories.length, 1);
    for (const ui of [first, second]) {
        assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
        await ui.hooks.apply();
        assert.equal(hidden(ui, "a"), false);
        assert.equal(hidden(ui, "b"), true);
    }
});

test("search composition, empty input and close cancel only search work without erasing selections", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(1, [category()]) });
    const menu = ui.open();
    const input = menu.querySelector("[data-category-search]");
    input.value = "페이지가 입력한 검색어";
    input.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
    assert.equal(ui.timers.size, 0);
    ui.input("", "compositionstart");
    assert.equal(ui.timers.size, 0);
    ui.input("게");
    const firstTimer = [...ui.timers.keys()][0];
    assert.ok(ui.timers.has(firstTimer));
    ui.input("게임");
    assert.equal(ui.timers.has(firstTimer), false);
    assert.equal(ui.timers.size, 1, "only the latest edit waits for the search debounce");
    assert.equal(ui.searches.length, 0);
    assert.equal(ui.window.document.querySelector("[data-category-summary-remove]").disabled, false);
    ui.runDelay();
    const pending = ui.searches[0];
    assert.equal(new URL(pending.url).searchParams.get("keyword"), "게임");
    ui.input("게임", "compositionend");
    ui.input("게임");
    assert.equal(ui.timers.size, 0, "confirming the same text does not restart its lookup");
    assert.equal(pending.signal.aborted, false);
    assert.match(menu.querySelector("[data-category-search-status]").textContent, /카테고리 검색 중/);
    ui.input("");
    assert.equal(pending.signal.aborted, true);
    assert.equal(ui.searches.length, 1);
    pending.resolve(result([category("GAME", "Late", "이전 검색 결과")]));
    await settle();
    assert.equal(menu.querySelectorAll("[data-category-add]").length, 0);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
    ui.input("게임");
    ui.window.document.querySelector(".bcgt-filter").click();
    assert.equal(ui.timers.size, 0);
    assert.equal(menu.getAttribute("data-open"), "0");
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 1);
    ui.open();
    assert.equal(menu.querySelector("[data-category-search]").value, "");
    assert.equal(ui.searches.length, 1);
});

test("a composing Hangul query offers selectable categories and the next separate Enter saves the typed tag", async (t) => {
    const ui = await createCategoryUI(t);
    const menu = ui.open();
    const input = ui.input("", "compositionstart");
    const game = category("GAME", "MapleStory", "메이플스토리");
    input.value = "메이플";
    dispatchTrusted(input, new ui.window.InputEvent("input", { bubbles: true, isComposing: true }));
    ui.runDelay();
    ui.searches[0].resolve(result([game]));
    await settle();
    const button = menu.querySelector('button[aria-label="메이플스토리 제외"]');
    ui.trustedClick(button);
    await settle();
    assert.deepEqual(ui.worker.storage.local[CATEGORY_KEY].categories, [game]);

    ui.input("검증용태그");
    ui.trustedKey(input, "Enter", { isComposing: true, keyCode: 229 });
    // Chromium can deliver the final composition event without the trusted flag.
    input.value = "다른 값";
    input.dispatchEvent(new ui.window.CompositionEvent("compositionend", { bubbles: true }));
    ui.trustedKey(input, "Enter");
    await settle();
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 1);
    dispatchTrusted(input, new ui.window.KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    ui.trustedKey(input, "Enter");
    await settle();
    assert.deepEqual(ui.worker.storage.local[CATEGORY_KEY].categories, [
        game,
        category("CHEESE_SPANNER_TAG", "검증용태그", "검증용태그"),
    ]);
    assert.equal(input.value, "");
});

test("category search distinguishes empty results, malformed response and timeout; the same input can retry", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(1, [category()]) });
    const menu = ui.open();
    await search(ui, "없는 게임", []);
    assert.match(menu.querySelector("[data-category-search-status]").textContent, /검색 결과 없음/);
    ui.input("다른 게임");
    ui.runDelay();
    ui.searches.at(-1).resolve({ code: 200, content: { results: "private upstream body" } });
    await settle();
    assert.match(menu.querySelector("[data-category-search-status]").textContent, /실패/);
    assert.equal(menu.textContent.includes("private upstream body"), false);
    menu.querySelector("[data-category-search-retry]").click();
    ui.runDelay();
    const timeout = new Error("private network details");
    timeout.name = "AbortError";
    assert.equal(ui.searches.at(-1).signal.aborted, false);
    ui.searches.at(-1).reject(timeout);
    await settle();
    assert.match(menu.querySelector("[data-category-search-status]").textContent, /실패/);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
    menu.querySelector("[data-category-search-retry]").click();
    ui.runDelay();
    ui.searches.at(-1).resolve(result([category("GAME", "NoLive", "방송하지 않는 게임")]));
    await settle();
    assert.match(menu.querySelector("[data-category-results]").textContent, /방송하지 않는 게임/);
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 1);
});

test("out-of-order category searches and detached menus cannot publish an old result", async (t) => {
    const ui = await createCategoryUI(t);
    const menu = ui.open();
    ui.input("이전");
    ui.runDelay();
    const old = ui.searches[0];
    ui.input("현재");
    ui.runDelay();
    ui.searches[1].resolve(result([category("GAME", "Current", "현재 게임")]));
    old.resolve(result([category("GAME", "Old", "이전 게임")]));
    await settle();
    assert.match(menu.querySelector("[data-category-results]").textContent, /현재 게임/);
    assert.equal(menu.querySelector("[data-category-results]").textContent.includes("이전 게임"), false);
    ui.input("닫힘");
    ui.runDelay();
    const late = ui.searches.at(-1);
    menu.remove();
    ui.mutation({ type: "childList", target: ui.window.document.body, removedNodes: [menu], addedNodes: [] });
    assert.equal(late.signal.aborted, true);
    late.resolve(result([category("GAME", "Closed", "닫힌 메뉴")]));
    await settle();
    assert.equal(ui.window.document.getElementById(menu.id), null);
    await ui.hooks.apply();
    assert.equal(ui.window.document.querySelectorAll("[data-category-add]").length, 0);
});

test("a direct navigation retries the read once Chrome commits the trusted tab URL", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(2, [category()]), initialTabUrl: "about:blank" });
    assert.equal(hidden(ui, "a"), false);
    assert.equal(ui.messages.length, 1);
    ui.commitTabUrl();
    await runEntryRetry(ui, 200);
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.deepEqual(
        ui.messages.map((message) => message.operation.kind),
        ["get", "get"]
    );
});

test("a temporary first read failure restores a never-used or saved empty list without writing", async (t) => {
    for (const stored of [undefined, state(7)]) {
        await t.test(stored ? "saved empty list" : "no storage key", async (subtest) => {
            const worker = stored ? withState(stored.revision, []) : createCategoryExclusionsWorker();
            worker.storage.failNext("get");
            const ui = await createCategoryUI(subtest, { worker });
            const status = ui.window.document.querySelector("[data-category-store-status]");
            const retry = ui.window.document.querySelector("[data-category-store-retry]");
            assert.match(status.textContent, /불러오는 중/);
            assert.equal(retry.hidden, true);
            await runEntryRetry(ui, 200);
            assert.equal(status.textContent, "");
            assert.equal(retry.hidden, true);
            assert.equal(ui.window.document.querySelector("[data-category-selected]").childElementCount, 0);
            const menu = ui.open();
            await search(ui, "게임", [category()]);
            assert.equal(menu.querySelector("[data-category-add]").disabled, false);
            assert.deepEqual(
                ui.messages.map((message) => message.operation.kind),
                ["get", "get"]
            );
            assert.deepEqual(worker.storage.local[CATEGORY_KEY], stored);
            assert.equal(worker.storage.categoryWrites.length, 0);
        });
    }
});

test("a confirmed empty list clears loading and supersedes an earlier failed read", async (t) => {
    const worker = createCategoryExclusionsWorker();
    worker.storage.failNext("get");
    const gate = worker.storage.pauseNext("get");
    const ui = await createCategoryUI(t, { worker });
    await gate.started;
    const status = ui.window.document.querySelector("[data-category-store-status]");
    try {
        await writeCategoryState(worker, state(2));
        assert.equal(status.textContent, "");
    } finally {
        gate.release();
    }
    await settle();
    assert.equal(status.textContent, "");
    assert.equal(ui.window.document.querySelector("[data-category-store-retry]").hidden, true);
    assert.equal(ui.messages.length, 1);
    assert.deepEqual(worker.storage.local[CATEGORY_KEY], state(2));
});

test("initial exclusion retries are bounded and stale timers cannot read after leaving the list", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(2, [category()]), initialTabUrl: "about:blank" });
    let retry;
    for (const delay of [200, 800, 1800]) retry = await runEntryRetry(ui, delay);
    assert.equal(ui.messages.length, 4);
    assert.equal(hidden(ui, "a"), false);
    assert.equal(ui.window.document.querySelector("[data-category-store-retry]").hidden, false);
    ui.window.document.dispatchEvent(new ui.window.Event("visibilitychange"));
    await settle();
    assert.equal(ui.messages.length, 5);
    ui.window.document.dispatchEvent(new ui.window.Event("visibilitychange"));
    await settle();
    assert.equal(ui.messages.length, 5, "repeated visibility events do not restart a failed retry loop");
    ui.dom.reconfigure({ url: "https://chzzk.naver.com/" });
    ui.hooks.pageChange();
    retry();
    ui.window.dispatchEvent(new ui.window.Event("pageshow"));
    await settle();
    assert.equal(ui.messages.length, 5);
});

test("showing the list after a slow tab commit recovers a never-used list without a manual retry", async (t) => {
    const ui = await createCategoryUI(t, { initialTabUrl: "about:blank" });
    for (const delay of [200, 800, 1800]) await runEntryRetry(ui, delay);
    const status = ui.window.document.querySelector("[data-category-store-status]");
    assert.equal(status.textContent, "제외 목록 불러오기 실패.");
    ui.commitTabUrl();
    ui.window.dispatchEvent(new ui.window.Event("pageshow"));
    ui.window.document.dispatchEvent(new ui.window.Event("visibilitychange"));
    await settle();
    assert.equal(status.textContent, "");
    assert.equal(ui.window.document.querySelector("[data-category-store-retry]").hidden, true);
    assert.equal(ui.messages.length, 5);
    assert.equal(Object.hasOwn(ui.worker.storage.local, CATEGORY_KEY), false);
    assert.equal(ui.worker.storage.categoryWrites.length, 0);
});

test("the initial read completes before exclusion, and newer revisions beat late read and mutation responses", async (t) => {
    const worker = withState(2, [category()]);
    const gate = worker.storage.pauseNext("get");
    const ui = await createCategoryUI(t, { worker });
    await gate.started;
    let released = false;
    t.after(() => {
        if (!released) gate.release();
    });
    ui.open();
    assert.match(ui.window.document.querySelector("[data-category-store-status]").textContent, /제외 목록 불러오는 중/);
    assert.equal(hidden(ui, "a"), false);
    ui.emit(state(5, [category("SPORTS", "A", "같은 이름")]));
    gate.release();
    released = true;
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
    assert.equal(hidden(ui, "b"), true);
    assert.equal(ui.window.document.querySelector("[data-category-selected]").textContent.includes("같은 이름"), true);
    ui.emit(state(4, [category()]));
    ui.emit(state(99, [category()]), "sync");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "b"), true);
});

test("actual key deletion invalidates a paused get and OFF/ON restores a deleted default", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(3, [category()]) });
    ui.open();
    ui.emit({ version: 1, revision: 3, categories: "corrupt" });
    const delayed = ui.pauseResponse();
    ui.window.document.querySelector("[data-category-store-retry]").click();
    await settle();
    assert.equal(typeof delayed.release, "function");
    delete ui.worker.storage.local[CATEGORY_KEY];
    ui.emit(undefined);
    delayed.release();
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 0);
    ui.emit(state(5, [category()]));
    ui.options({ categoryToolsEnabled: false });
    assert.equal(ui.listeners.size, 0);
    ui.options({ categoryToolsEnabled: true });
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
    assert.equal(ui.worker.storage.categoryWrites.length, 0);
});

test("read, write and corrupt-state failures preserve known selections and reveal no external body", async (t) => {
    const worker = withState(3, [category()]);
    worker.storage.failNext("get");
    const ui = await createCategoryUI(t, { worker });
    const menu = ui.open();
    for (const delay of [200, 800, 1800]) {
        worker.storage.failNext("get");
        await runEntryRetry(ui, delay);
    }
    assert.equal(
        ui.window.document.querySelector("[data-category-store-status]").textContent,
        "제외 목록 불러오기 실패."
    );
    assert.equal(worker.storage.categoryWrites.length, 0);
    ui.window.document.querySelector("[data-category-store-retry]").click();
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    const remove = ui.window.document.querySelector("[data-category-summary-remove]");
    worker.storage.failNext("set");
    ui.trustedClick(remove);
    await settle();
    assert.equal(worker.storage.local[CATEGORY_KEY].categories.length, 1);
    assert.equal(remove.disabled, false);
    assert.match(ui.window.document.querySelector("[data-category-store-status]").textContent, /변경사항 저장 실패/);
    assert.equal(menu.textContent.includes("private response body"), false);
    worker.storage.local[CATEGORY_KEY] = { version: 99, revision: 5, categories: [] };
    ui.emit(worker.storage.local[CATEGORY_KEY]);
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
    assert.equal(worker.storage.categoryWrites.length, 0);
});

test("pending writes survive close, SPA and OFF without recreating their old menu", async (t) => {
    for (const boundary of ["close", "route", "off", "end"]) {
        await t.test(boundary, async (subtest) => {
            const ui = await createCategoryUI(subtest);
            const menu = ui.open();
            await search(ui, "게임", [category()]);
            const gate = ui.worker.storage.pauseNext("set");
            ui.trustedClick(menu.querySelector("[data-category-add]"));
            await gate.started;
            let released = false;
            subtest.after(() => {
                if (!released) gate.release();
            });
            if (boundary === "close") ui.window.document.querySelector(".bcgt-filter").click();
            if (boundary === "route") {
                ui.dom.reconfigure({ url: "https://chzzk.naver.com/" });
                ui.hooks.pageChange();
            }
            if (boundary === "off") ui.options({ categoryToolsEnabled: false });
            if (boundary === "end") ui.window.dispatchEvent(new ui.window.Event("pagehide"));
            gate.release();
            released = true;
            await settle();
            assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 1);
            if (boundary === "close") assert.equal(menu.getAttribute("data-open"), "0");
            else assert.equal(ui.window.document.getElementById(menu.id), null);
            if (boundary === "off") {
                ui.options({ categoryToolsEnabled: true });
                await settle();
                await ui.hooks.apply();
                assert.equal(hidden(ui, "a"), true);
                assert.equal(ui.listeners.size, 1);
            }
            if (boundary === "end") assert.equal(ui.listeners.size, 0);
        });
    }
});

test("original card links outrank stale API and mutations re-evaluate category or channel reuse", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(1, [category()]) });
    await ui.hooks.apply();
    const card = ui.window.document.getElementById("a");
    const link = card.querySelector(".category");
    assert.equal(hidden(ui, "a"), true);
    const before = ui.schedules();
    link.setAttribute("href", "/category/GAME/Current/lives");
    ui.mutation({ type: "attributes", target: link, attributeName: "href" });
    assert.equal(ui.schedules(), before + 1);
    assert.ok(ui.observer().options.attributeFilter.includes("href"));
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false, "stale GAME/A metadata must not override the current category link");
    link.setAttribute("href", "/category/GAME/A/lives");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    card.querySelectorAll('a[href^="/live/"]').forEach((anchor) => anchor.setAttribute("href", "/live/channel-reused"));
    link.setAttribute("href", "/category/GAME/Other/lives");
    await ui.hooks.apply();
    assert.equal(card.getAttribute("data-bcgt-card-id"), "channel-reused");
    assert.equal(hidden(ui, "a"), false);
    link.setAttribute("href", "/category/game/A/lives");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false, "unverified lowercase route variants are not silently case-folded");
});

test("category exclusion is an AND condition even for sticky viewer rows and the native latest or recommended order", async (t) => {
    const ui = await createCategoryUI(t);
    ui.hooks.numeric("views", 100, 150);
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
    ui.emit(state(1, [category()]));
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true, "a previously visible sticky row cannot bypass category exclusion");
    ui.emit(state(2));
    ui.hooks.listSearch("Beta");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true, "list search still participates in the combined predicate");
    ui.hooks.listSearch("");
    ui.hooks.numeric("views", 0);
    ui.emit(state(3, [category()]));
    for (const label of ["최신", "추천"]) {
        ui.window.document
            .querySelectorAll("#sort button")
            .forEach((button) => button.setAttribute("aria-selected", button.textContent === label ? "true" : "false"));
        const before = ui.fetches.length;
        await ui.hooks.apply();
        assert.equal(ui.fetches.length, before, "a non-popular list never borrows the popular metadata endpoint");
        assert.equal(ui.hooks.metadataState().size, 0);
        assert.equal(hidden(ui, "a"), true);
        assert.equal(hidden(ui, "b"), false);
        ui.window.document.querySelector(".bcgt-filter").click();
        assert.equal(ui.window.document.querySelector('[data-filter-group="duration"]').hidden, true);
        ui.window.document.querySelector(".bcgt-filter").click();
    }
});

test("injected cards use bound live metadata and rewrite the template's category link", async (t) => {
    const metadata = [
        {
            liveId: 1,
            liveTitle: "Alpha",
            concurrentUserCount: 100,
            categoryType: "GAME",
            liveCategory: "A",
            liveCategoryValue: "게임 하나",
            channel: { channelId: "channel-a" },
        },
        {
            liveId: 4,
            liveTitle: "새 방송",
            concurrentUserCount: 100,
            liveImageUrl: "https://example.com/new.jpg",
            categoryType: "GAME",
            liveCategory: "New",
            liveCategoryValue: "새 게임",
            channel: { channelId: "channel-new" },
        },
        {
            liveId: 5,
            liveTitle: "차단할 방송",
            concurrentUserCount: 100,
            liveImageUrl: "https://example.com/no.jpg",
            categoryType: "SPORTS",
            liveCategory: "A",
            liveCategoryValue: "게임 하나",
            channel: { channelId: "channel-block" },
        },
    ];
    const ui = await createCategoryUI(t, { worker: withState(1, [category()]), metadata });
    await ui.hooks.apply();
    let injected = ui.window.document.querySelector('[data-bcgt-injected="1"]');
    assert.ok(injected);
    assert.equal(
        injected.getAttribute("data-bcgt-hide"),
        null,
        "cloned GAME/A link cannot hide the GAME/New broadcast"
    );
    assert.equal(injected.querySelector(".category").getAttribute("href"), "/category/GAME/New/lives");
    assert.equal(injected.querySelector(".category").textContent, "새 게임");
    const before = ui.schedules();
    ui.mutation({ type: "attributes", target: injected.querySelector(".category"), attributeName: "href" });
    assert.equal(ui.schedules(), before, "extension-owned link writes do not feed another apply");
    ui.emit(state(2, [category("GAME", "New", "이름이 바뀐 게임")]));
    await ui.hooks.apply();
    assert.equal(ui.window.document.querySelector('[data-bcgt-card-id="channel-new"]'), null);
    ui.emit(state(3, [category("SPORTS", "A", "게임 하나")]));
    await ui.hooks.apply();
    assert.equal(ui.window.document.querySelector('[data-bcgt-card-id="channel-block"]'), null);
    injected = ui.window.document.querySelector('[data-bcgt-card-id="channel-new"]');
    assert.ok(injected);
    injected.querySelectorAll('a[href^="/live/"]').forEach((anchor) => anchor.setAttribute("href", "/live/tampered"));
    ui.emit(state(4, [category("GAME", "New", "새 게임")]));
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
});

test("result order, duplicate selection, fifty-result notice, long names and text safety are preserved", async (t) => {
    const ui = await createCategoryUI(t);
    const menu = ui.open();
    const longName = "긴 한글 이름 ".repeat(20) + '<img src=x onerror="malicious">';
    const items = Array.from({ length: 50 }, (_, i) =>
        category("GAME", `ID-${i}`, i === 0 ? longName : `카테고리 ${i}`)
    );
    await search(ui, "많은 게임", items);
    assert.match(menu.querySelector("[data-category-search-status]").textContent, /최대 50개.*구체화/);
    assert.equal(menu.querySelectorAll("[data-category-add]").length, 50);
    const rows = menu.querySelectorAll(".bcgt-category-row");
    assert.equal(rows[0].querySelector(".bcgt-category-name").textContent, longName);
    assert.equal(rows[1].querySelector(".bcgt-category-name").textContent, "카테고리 1");
    assert.equal(menu.querySelector("[onerror], img"), null);
    for (const button of menu.querySelectorAll("button")) assert.equal(button.type, "button");
    ui.trustedClick(menu.querySelector("[data-category-add]"));
    await settle();
    assert.equal(menu.querySelector("[data-category-add]").disabled, true);
    assert.equal(
        ui.window.document.querySelector("[data-category-summary-remove]").getAttribute("aria-label"),
        `${longName} 제외 해제`
    );
    const input = menu.querySelector("[data-category-search]");
    input.focus();
    input.dispatchEvent(new ui.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(menu.getAttribute("data-open"), "0");
    assert.equal(ui.window.document.activeElement, ui.window.document.querySelector("[data-category-add-open]"));
    assert.match(
        ui.window.document.getElementById("cheese-spanner-category-tools-style").textContent,
        /overflow-wrap:anywhere/
    );
    assert.match(
        ui.window.document.getElementById("cheese-spanner-category-tools-style").textContent,
        /\[data-category-search\]\{[^}]*background:var\(--bcgt-menu-field-bg\)/
    );
    // The field color is the shared theme's weak surface (shared/uiTheme.js), not a feature fallback.
    assert.match(
        ui.window.document.getElementById("cheese-spanner-category-tools-style").textContent,
        /--bcgt-menu-field-bg:var\(--bct-surface-weak\);/
    );
});

test("count-only and other routes never request exclusions, category search or modify cards", async (t) => {
    const ui = await createCategoryUI(t, {
        worker: withState(5, [category()]),
        options: { categoryToolsEnabled: false, globalLiveCountEnabled: true },
    });
    assert.equal(ui.messages.length, 0);
    assert.equal(ui.listeners.size, 0);
    assert.equal(ui.window.document.querySelector("[data-category-exclusions]"), null);
    assert.equal(ui.window.document.querySelector("[data-bcgt-card], [data-bcgt-hide]"), null);
    assert.equal(ui.searches.length, 0);
    assert.match(ui.window.document.querySelector(".bcgt-live-count").textContent, /방송 3개 · 시청자 합계 600명/);
    for (const pathname of [
        "/",
        "/following",
        "/category/GAME/A/lives",
        "/category/GAME/A/videos",
        "/category/GAME/A/clips",
        "/live/channel-a",
    ]) {
        const other = await createCategoryUI(t, { pathname });
        assert.equal(other.messages.length, 0);
        assert.equal(other.listeners.size, 0);
        assert.equal(other.window.document.querySelector("[data-category-exclusions]"), null);
        assert.equal(other.searches.length, 0);
    }
});

test("category-only filtering avoids follower requests for excluded candidates", async (t) => {
    const ui = await createCategoryUI(t, {
        worker: withState(1, [category()]),
        options: { categoryToolsFollowerBadgesEnabled: true },
    });
    await ui.hooks.apply();
    await settle();
    assert.equal(
        ui.fetches.some((request) => /\/channels\/channel-a\//.test(request.url)),
        false
    );
    assert.equal(
        ui.fetches.some((request) => /\/channels\/channel-b\//.test(request.url)),
        true
    );
    assert.equal(hidden(ui, "a"), true);
});

test("a late mutation response cannot overwrite a newer storage notification or another successful action", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(1, [category()]) });
    const menu = ui.open();
    const oldResponse = ui.pauseResponse();
    ui.trustedClick(ui.window.document.querySelector("[data-category-summary-remove]"));
    await settle();
    assert.equal(typeof oldResponse.release, "function");
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 0);
    await search(ui, "다른 유형", [category("SPORTS", "A", "스포츠")]);
    ui.trustedClick(menu.querySelector("[data-category-add]"));
    await settle();
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].revision, 3);
    oldResponse.release();
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
    assert.equal(hidden(ui, "b"), true);
    assert.equal(ui.window.document.querySelector("[data-category-selected]").textContent.includes("스포츠"), true);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
});

test("active category requests and input timers are cancelled on SPA, OFF and document termination", async (t) => {
    for (const boundary of ["route", "off", "end"]) {
        await t.test(boundary, async (subtest) => {
            const ui = await createCategoryUI(subtest);
            ui.open();
            ui.input("게임");
            ui.runDelay();
            const request = ui.searches[0];
            if (boundary === "route") {
                ui.dom.reconfigure({ url: "https://chzzk.naver.com/" });
                ui.hooks.pageChange();
            }
            if (boundary === "off") ui.options({ categoryToolsEnabled: false });
            if (boundary === "end") ui.window.dispatchEvent(new ui.window.Event("pagehide"));
            assert.equal(request.signal.aborted, true);
            assert.equal(ui.timers.size, 0);
            assert.equal(ui.frames.size, 0);
            assert.equal(ui.listeners.size, 0);
            request.resolve(result([category()]));
            await settle();
            assert.equal(ui.window.document.querySelector("[data-category-exclusions]"), null);
            assert.equal(ui.window.document.querySelector("[data-category-add]"), null);
        });
    }
});

test("owned button closures reject cloned buttons and ignore DOM category attributes during trusted selection", async (t) => {
    const ui = await createCategoryUI(t);
    const menu = ui.open();
    await search(ui, "게임", [category()]);
    const button = menu.querySelector("[data-category-add]");
    const clone = button.cloneNode(true);
    clone.dataset.categoryType = "SPORTS";
    clone.dataset.categoryId = "Injected";
    menu.querySelector("[data-category-results]").appendChild(clone);
    clone.click();
    await settle();
    assert.equal(ui.messages.filter((message) => message.operation.kind === "add").length, 0);
    button.dataset.categoryType = "SPORTS";
    button.dataset.categoryId = "Injected";
    button.dataset.categoryValue = "페이지가 바꾼 이름";
    ui.trustedClick(button);
    await settle();
    assert.deepEqual(ui.worker.storage.local[CATEGORY_KEY].categories, [category()]);
    const remove = ui.window.document.querySelector("[data-category-summary-remove]");
    remove.click();
    await settle();
    assert.equal(ui.messages.filter((message) => message.operation.kind === "remove").length, 0);
    ui.trustedClick(remove);
    await settle();
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 0);
});

test("the category limit preserves all selections and a new document restores the worker's durable state", async (t) => {
    const existing = Array.from({ length: 100 }, (_, i) => category("GAME", `Saved-${i}`, `저장한 게임 ${i}`));
    const worker = withState(100, existing);
    const ui = await createCategoryUI(t, { worker });
    const menu = ui.open();
    await search(ui, "한도 넘는 게임", [category()]);
    ui.trustedClick(menu.querySelector("[data-category-add]"));
    await settle();
    assert.match(ui.window.document.querySelector("[data-category-store-status]").textContent, /최대 100개/);
    assert.equal(worker.storage.local[CATEGORY_KEY].categories.length, 100);
    assert.equal(worker.storage.categoryWrites.length, 0);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 100);
    ui.cleanup();
    const reloadedWorker = createCategoryExclusionsWorker(worker.storage);
    const reloaded = await createCategoryUI(t, { worker: reloadedWorker });
    reloaded.open();
    assert.equal(reloaded.window.document.querySelectorAll("[data-category-summary-remove]").length, 100);
    assert.equal(reloaded.worker.storage.local[CATEGORY_KEY].revision, 100);
    assert.equal(reloaded.searches.length, 0, "restoration does not persist or replay a search keyword");
});

test("a category changed during row yielding is rechecked before final visibility", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(1, [category()]) });
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    const grid = ui.window.document.getElementById("grid");
    const template = ui.window.document.getElementById("b");
    for (let i = 0; i < 25; i++) {
        const card = template.cloneNode(true);
        card.id = `many-${i}`;
        for (const anchor of card.querySelectorAll('a[href^="/live/"]')) anchor.setAttribute("href", `/live/new-${i}`);
        grid.appendChild(card);
    }
    let yields = 0;
    ui.onYield(() => {
        if (++yields === 2)
            ui.window.document
                .getElementById("a")
                .querySelector(".category")
                .setAttribute("href", "/category/GAME/Allowed/lives");
    });
    await ui.hooks.apply();
    assert.ok(yields >= 2, "the category changes after the first row was scanned, during the bounded row loop");
    assert.equal(
        hidden(ui, "a"),
        false,
        "the current category link must override the earlier excluded candidate decision"
    );
    assert.equal(ui.window.document.getElementById("a").parentElement, grid);
    const original = ui.window.document.getElementById("a");
    original.querySelector(".category").setAttribute("href", "/category/GAME/A/lives");
    ui.onYield(null);
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    yields = 0;
    ui.onYield(() => {
        if (++yields !== 2) return;
        for (const anchor of original.querySelectorAll('a[href^="/live/"]'))
            anchor.setAttribute("href", "/live/new-broadcast");
        original.querySelector(".category").setAttribute("href", "/category/GAME/Allowed/lives");
    });
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false, "a reused card cannot retain the previous broadcast's exclusion");
});

test("fresh subscription restores a recreated lower revision after deletion while OFF or outside lives", async (t) => {
    for (const boundary of ["off", "route"]) {
        await t.test(boundary, async (subtest) => {
            const worker = withState(5, [category()]);
            const ui = await createCategoryUI(subtest, { worker });
            await ui.hooks.apply();
            assert.equal(hidden(ui, "a"), true);
            if (boundary === "off") ui.options({ categoryToolsEnabled: false });
            else {
                ui.dom.reconfigure({ url: "https://chzzk.naver.com/" });
                ui.hooks.pageChange();
            }
            assert.equal(ui.listeners.size, 0);
            await deleteCategoryKey(worker);
            const other = await createCategoryUI(subtest, { worker });
            await addSelectedCategory(other, category("SPORTS", "A", "다른 탭의 새 선택"));
            assert.equal(worker.storage.local[CATEGORY_KEY].revision, 1);
            if (boundary === "off") ui.options({ categoryToolsEnabled: true });
            else {
                ui.dom.reconfigure({ url: "https://chzzk.naver.com/lives" });
                ui.hooks.pageChange();
            }
            await settle();
            await ui.hooks.apply();
            ui.open();
            assert.equal(
                hidden(ui, "a"),
                false,
                "the old revision-five category must not survive authoritative restoration"
            );
            assert.equal(hidden(ui, "b"), true);
            assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
            assert.match(ui.window.document.querySelector("[data-category-selected]").textContent, /다른 탭의 새 선택/);
            assert.equal(worker.storage.categoryWrites.length, 1, "restoration performs no repair writes");
        });
    }
});

test("a mutation response from a stopped subscription cannot restore categories deleted while OFF", async (t) => {
    const worker = withState(5, [category()]);
    const ui = await createCategoryUI(t, { worker });
    ui.open();
    await search(ui, "새 스포츠", [category("SPORTS", "A", "새 스포츠")]);
    const delayed = ui.pauseResponse();
    let released = false;
    t.after(() => {
        if (!released && typeof delayed.release === "function") delayed.release();
    });
    ui.trustedClick(ui.window.document.querySelector("[data-category-add]"));
    await settle();
    assert.equal(typeof delayed.release, "function");
    assert.equal(worker.storage.local[CATEGORY_KEY].revision, 6);
    assert.equal(worker.storage.local[CATEGORY_KEY].categories.length, 2);
    ui.options({ categoryToolsEnabled: false });
    await deleteCategoryKey(worker);
    ui.options({ categoryToolsEnabled: true });
    await settle();
    await ui.hooks.apply();
    ui.open();
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 0);
    delayed.release();
    released = true;
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
    assert.equal(hidden(ui, "b"), false);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 0);
    assert.equal(Object.hasOwn(worker.storage.local, CATEGORY_KEY), false);
    assert.equal(worker.storage.categoryWrites.length, 1);
});

test("fresh low-revision notifications beat a delayed restore get while current-generation older revisions are ignored", async (t) => {
    const worker = withState(5, [category()]);
    const ui = await createCategoryUI(t, { worker });
    ui.options({ categoryToolsEnabled: false });
    await deleteCategoryKey(worker);
    const other = await createCategoryUI(t, { worker });
    await addSelectedCategory(other, category("SPORTS", "A", "새 스포츠"));
    const captured = structuredClone(worker.storage.local[CATEGORY_KEY]);
    const delayed = ui.pauseResponse();
    let released = false;
    t.after(() => {
        if (!released && typeof delayed.release === "function") delayed.release();
    });
    ui.options({ categoryToolsEnabled: true });
    await settle();
    assert.equal(typeof delayed.release, "function");
    other.input("새 게임");
    other.runDelay();
    other.searches.at(-1).resolve(result([category("GAME", "C", "새 게임")]));
    await settle();
    other.trustedClick(other.window.document.querySelector("[data-category-add]"));
    await settle();
    assert.equal(worker.storage.local[CATEGORY_KEY].revision, 2);
    await ui.hooks.apply();
    ui.open();
    assert.equal(hidden(ui, "a"), false);
    assert.equal(hidden(ui, "b"), true);
    assert.equal(
        ui.window.document.querySelectorAll("[data-category-summary-remove]").length,
        2,
        "the new subscription must accept its revision-two event before the old get arrives"
    );
    ui.emit(captured);
    delayed.release();
    released = true;
    await settle();
    await ui.hooks.apply();
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 2);
    assert.equal(ui.window.document.querySelector("[data-category-selected]").textContent.includes("새 게임"), true);
    assert.equal(worker.storage.local[CATEGORY_KEY].revision, 2);
});

test("a removed listener cannot become current again after resubscription", async (t) => {
    const worker = withState(5, [category()]);
    const ui = await createCategoryUI(t, { worker });
    const oldListener = [...ui.listeners][0];
    ui.options({ categoryToolsEnabled: false });
    assert.equal(ui.listeners.size, 0);
    ui.options({ categoryToolsEnabled: true });
    await settle();
    oldListener({ [CATEGORY_KEY]: { newValue: state(6, [category("SPORTS", "A", "옛 구독 통지")]) } }, "local");
    await ui.hooks.apply();
    ui.open();
    assert.equal(hidden(ui, "a"), true);
    assert.equal(hidden(ui, "b"), false);
    assert.equal(
        ui.window.document.querySelector("[data-category-selected]").textContent.includes("옛 구독 통지"),
        false
    );
    assert.deepEqual(worker.storage.local[CATEGORY_KEY], state(5, [category()]));
});

test("a fresh empty restore reply cannot erase the recreated revision-one notification that arrived first", async (t) => {
    const worker = withState(5, [category()]);
    const ui = await createCategoryUI(t, { worker });
    ui.options({ categoryToolsEnabled: false });
    await deleteCategoryKey(worker);
    const delayed = ui.pauseResponse();
    let released = false;
    t.after(() => {
        if (!released && typeof delayed.release === "function") delayed.release();
    });
    ui.options({ categoryToolsEnabled: true });
    await settle();
    assert.equal(typeof delayed.release, "function", "the fresh get captured the absent key's empty revision zero");
    assert.equal(Object.hasOwn(worker.storage.local, CATEGORY_KEY), false);
    const other = await createCategoryUI(t, { worker });
    await addSelectedCategory(other, category("SPORTS", "A", "새 스포츠"));
    assert.equal(worker.storage.local[CATEGORY_KEY].revision, 1);
    await ui.hooks.apply();
    ui.open();
    assert.equal(hidden(ui, "a"), false);
    assert.equal(hidden(ui, "b"), true, "the current subscription accepts revision one before its empty get returns");
    delayed.release();
    released = true;
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "b"), true);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
    assert.match(ui.window.document.querySelector("[data-category-selected]").textContent, /새 스포츠/);
    assert.equal(worker.storage.categoryWrites.length, 1);
});

test("an old mutation failure cannot display an error in a newly restored subscription", async (t) => {
    const worker = withState(5, [category()]);
    const ui = await createCategoryUI(t, { worker });
    ui.open();
    await search(ui, "새 스포츠", [category("SPORTS", "A", "새 스포츠")]);
    worker.storage.failNext("set");
    const delayed = ui.pauseResponse();
    let released = false;
    t.after(() => {
        if (!released && typeof delayed.release === "function") delayed.release();
    });
    ui.trustedClick(ui.window.document.querySelector("[data-category-add]"));
    await settle();
    assert.equal(typeof delayed.release, "function");
    ui.options({ categoryToolsEnabled: false });
    ui.options({ categoryToolsEnabled: true });
    await settle();
    await ui.hooks.apply();
    ui.open();
    assert.equal(ui.window.document.querySelector("[data-category-store-status]").textContent, "");
    delayed.release();
    released = true;
    await settle();
    assert.equal(ui.window.document.querySelector("[data-category-store-status]").textContent, "");
    assert.equal(hidden(ui, "a"), true);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
    assert.equal(worker.storage.categoryWrites.length, 0);
});

test("a fresh restore read failure preserves the last good state and a retry can adopt a recreated lower revision", async (t) => {
    const worker = withState(5, [category()]);
    const ui = await createCategoryUI(t, { worker });
    ui.options({ categoryToolsEnabled: false });
    await deleteCategoryKey(worker);
    const other = await createCategoryUI(t, { worker });
    await addSelectedCategory(other, category("SPORTS", "A", "새 스포츠"));
    worker.storage.failNext("get");
    ui.options({ categoryToolsEnabled: true });
    await settle();
    for (const delay of [200, 800, 1800]) {
        worker.storage.failNext("get");
        await runEntryRetry(ui, delay);
    }
    await ui.hooks.apply();
    ui.open();
    assert.equal(hidden(ui, "a"), true, "a real read failure preserves the last known good category");
    assert.equal(hidden(ui, "b"), false);
    assert.match(ui.window.document.querySelector("[data-category-store-status]").textContent, /실패/);
    assert.equal(worker.storage.categoryWrites.length, 1);
    ui.window.document.querySelector("[data-category-store-retry]").click();
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
    assert.equal(hidden(ui, "b"), true);
    assert.match(ui.window.document.querySelector("[data-category-selected]").textContent, /새 스포츠/);
    assert.equal(worker.storage.categoryWrites.length, 1);
});

test("a background write begun before OFF still persists and reaches the new subscription through current notifications", async (t) => {
    const worker = withState(5, [category()]);
    const ui = await createCategoryUI(t, { worker });
    ui.open();
    await search(ui, "새 스포츠", [category("SPORTS", "A", "새 스포츠")]);
    const gate = worker.storage.pauseNext("set");
    let released = false;
    t.after(() => {
        if (!released) gate.release();
    });
    ui.trustedClick(ui.window.document.querySelector("[data-category-add]"));
    await gate.started;
    ui.options({ categoryToolsEnabled: false });
    ui.options({ categoryToolsEnabled: true });
    gate.release();
    released = true;
    await settle();
    await ui.hooks.apply();
    ui.open();
    assert.equal(worker.storage.local[CATEGORY_KEY].revision, 6);
    assert.equal(worker.storage.local[CATEGORY_KEY].categories.length, 2);
    assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 2);
    assert.equal(hidden(ui, "a"), true);
    assert.equal(hidden(ui, "b"), true);
    assert.equal(ui.listeners.size, 1);
});

test("metadata category exclusion requires a valid live binding while original category links remain authoritative", async (t) => {
    const cases = [
        { name: "positive", liveId: 44, excluded: true },
        { name: "zero", liveId: 0, excluded: false },
        { name: "missing", excluded: false },
        { name: "negative", liveId: -1, excluded: false },
        { name: "unsafe", liveId: Number.MAX_SAFE_INTEGER + 1, excluded: false },
        { name: "fractional", liveId: 1.5, excluded: false },
    ];
    for (const example of cases) {
        await t.test(example.name, async (subtest) => {
            const metadata = [
                {
                    liveId: 0,
                    liveTitle: "원본 방송",
                    concurrentUserCount: 100,
                    categoryType: "GAME",
                    liveCategory: "A",
                    liveCategoryValue: "게임 하나",
                    channel: { channelId: "channel-a" },
                },
                {
                    ...("liveId" in example ? { liveId: example.liveId } : {}),
                    liveTitle: "추가 후보",
                    concurrentUserCount: 100,
                    liveImageUrl: "https://example.com/candidate.jpg",
                    categoryType: "GAME",
                    liveCategory: "A",
                    liveCategoryValue: "게임 하나",
                    channel: { channelId: "channel-candidate" },
                },
            ];
            const ui = await createCategoryUI(subtest, { worker: withState(5, [category()]), metadata });
            await ui.hooks.apply();
            assert.equal(
                hidden(ui, "a"),
                true,
                "a native category link does not require API liveId to exclude its original card"
            );
            const candidate = ui.window.document.querySelector('[data-bcgt-card-id="channel-candidate"]');
            if (example.excluded)
                assert.equal(candidate, null, "a verified live/category candidate is excluded before injection");
            else {
                assert.ok(
                    candidate,
                    "missing or invalid live association must not suppress an otherwise eligible metadata candidate"
                );
                assert.equal(candidate.getAttribute("data-bcgt-hide"), null);
            }
        });
    }
});

test("the newest corrupt storage notice survives older get success or failure and can recover by a current read or notification", async (t) => {
    for (const outcome of ["success", "failure"]) {
        await t.test(outcome, async (subtest) => {
            const worker = withState(5, [category()]);
            const ui = await createCategoryUI(subtest, { worker });
            ui.options({ categoryToolsEnabled: false });
            const delayed = ui.pauseResponse();
            let released = false;
            subtest.after(() => {
                if (!released && typeof delayed.release === "function") delayed.release();
            });
            if (outcome === "failure") worker.storage.failNext("get");
            ui.options({ categoryToolsEnabled: true });
            await settle();
            assert.equal(typeof delayed.release, "function");
            assert.equal(delayed.operation.kind, "get");
            assert.equal(delayed.response.ok, outcome === "success");
            if (outcome === "success") assert.deepEqual(delayed.response.state, state(5, [category()]));
            await ui.hooks.apply();
            ui.open();
            const unsupported = { version: 99, revision: 6, categories: [] };
            await writeCategoryState(worker, unsupported);
            const latestError = ui.window.document.querySelector("[data-category-store-status]").textContent;
            const retryEnabledDuringOldRead = !ui.window.document.querySelector("[data-category-store-retry]").disabled;
            assert.match(latestError, /제외 목록 확인 실패/);
            assert.equal(ui.window.document.querySelector("[data-category-store-retry]").hidden, false);
            const writesAfterNotice = worker.storage.categoryWrites.length;
            delayed.release();
            released = true;
            await settle();
            assert.equal(
                ui.window.document.querySelector("[data-category-store-status]").textContent,
                latestError,
                "an earlier read cannot clear or replace the newest corrupt-state error"
            );
            assert.equal(retryEnabledDuringOldRead, true, "a superseded read must not keep the error's retry disabled");
            assert.equal(ui.window.document.querySelector("[data-category-store-retry]").hidden, false);
            await ui.hooks.apply();
            assert.equal(hidden(ui, "a"), true);
            assert.equal(ui.window.document.querySelectorAll("[data-category-summary-remove]").length, 1);
            assert.deepEqual(worker.storage.local[CATEGORY_KEY], unsupported);
            ui.window.document.querySelector("[data-category-store-retry]").click();
            await settle();
            assert.equal(ui.window.document.querySelector("[data-category-store-status]").textContent, latestError);
            assert.equal(
                worker.storage.categoryWrites.length,
                writesAfterNotice,
                "a failed retry cannot repair or overwrite corrupt storage"
            );
            const repaired = state(6, [category("GAME", "A", "복구한 선택")]);
            if (outcome === "success") {
                // Withhold this fixture notification to exercise the real worker's get recovery independently.
                const listener = [...ui.listeners][0];
                ui.window.chrome.storage.onChanged.removeListener(listener);
                await writeCategoryState(worker, repaired);
                ui.window.chrome.storage.onChanged.addListener(listener);
                assert.equal(ui.window.document.querySelector("[data-category-store-status]").textContent, latestError);
                ui.window.document.querySelector("[data-category-store-retry]").click();
                await settle();
            } else await writeCategoryState(worker, repaired);
            assert.equal(ui.window.document.querySelector("[data-category-store-status]").textContent, "");
            assert.equal(ui.window.document.querySelector("[data-category-store-retry]").hidden, true);
            assert.match(ui.window.document.querySelector("[data-category-selected]").textContent, /복구한 선택/);
            assert.equal(worker.storage.categoryWrites.length, writesAfterNotice + 1);
        });
    }
});

test("the newest corrupt storage notice survives older mutation success or failure and releases same-item pending controls", async (t) => {
    for (const outcome of ["success", "failure"]) {
        await t.test(outcome, async (subtest) => {
            const worker = withState(5, [category()]);
            const ui = await createCategoryUI(subtest, { worker });
            const menu = ui.open();
            await search(ui, "새 스포츠", [category("SPORTS", "A", "새 스포츠")]);
            const delayed = ui.pauseResponse();
            let released = false;
            subtest.after(() => {
                if (!released && typeof delayed.release === "function") delayed.release();
            });
            if (outcome === "failure") worker.storage.failNext("set");
            ui.trustedClick(menu.querySelector("[data-category-add]"));
            await settle();
            assert.equal(typeof delayed.release, "function");
            const lastGood = structuredClone(worker.storage.local[CATEGORY_KEY]);
            assert.equal(delayed.operation.kind, "add");
            assert.equal(delayed.response.ok, outcome === "success");
            if (outcome === "success") assert.deepEqual(delayed.response.state, lastGood);
            assert.equal(lastGood.categories.length, outcome === "success" ? 2 : 1);
            const sameItemButton =
                outcome === "success"
                    ? ui.window.document.querySelector('button[aria-label="새 스포츠 제외 해제"]')
                    : menu.querySelector("[data-category-add]");
            assert.equal(sameItemButton.disabled, true);
            const malformed = { version: 1, revision: 7, categories: "private storage must not be exposed" };
            await writeCategoryState(worker, malformed);
            const latestError = ui.window.document.querySelector("[data-category-store-status]").textContent;
            const pendingReleasedAtNotice = !sameItemButton.disabled;
            assert.match(latestError, /제외 목록 확인 실패/);
            const writesAfterNotice = worker.storage.categoryWrites.length;
            delayed.release();
            released = true;
            await settle();
            assert.equal(
                ui.window.document.querySelector("[data-category-store-status]").textContent,
                latestError,
                "an earlier mutation's success, failure and finally cannot replace the latest corrupt-state error"
            );
            assert.equal(
                pendingReleasedAtNotice,
                true,
                "the corrupt-state notice releases pending ownership even if the old mutation response never returns"
            );
            assert.equal(sameItemButton.disabled, false);
            assert.equal(ui.window.document.querySelector("[data-category-store-retry]").hidden, false);
            assert.equal(
                ui.window.document.querySelectorAll("[data-category-summary-remove]").length,
                lastGood.categories.length
            );
            assert.equal(menu.textContent.includes("private storage"), false);
            assert.deepEqual(worker.storage.local[CATEGORY_KEY], malformed);
            assert.equal(worker.storage.categoryWrites.length, writesAfterNotice);
            ui.window.document.querySelector("[data-category-store-retry]").click();
            await settle();
            assert.equal(ui.window.document.querySelector("[data-category-store-status]").textContent, latestError);
            assert.deepEqual(worker.storage.local[CATEGORY_KEY], malformed);
            await writeCategoryState(worker, lastGood);
            assert.equal(ui.window.document.querySelector("[data-category-store-status]").textContent, "");
            assert.equal(ui.window.document.querySelector("[data-category-store-retry]").hidden, true);
            const retryButton =
                outcome === "success"
                    ? ui.window.document.querySelector('button[aria-label="새 스포츠 제외 해제"]')
                    : menu.querySelector("[data-category-add]");
            ui.trustedClick(retryButton);
            await settle();
            assert.equal(worker.storage.local[CATEGORY_KEY].categories.length, outcome === "success" ? 1 : 2);
            assert.equal(
                ui.window.document.querySelectorAll("[data-category-summary-remove]").length,
                outcome === "success" ? 1 : 2
            );
        });
    }
});

test("real option binding waits for saved count-only settings after DOM ready before excluding any category", async (t) => {
    const ui = await createCategoryUI(t, {
        bootstrapOptions: true,
        options: { categoryToolsEnabled: false, globalLiveCountEnabled: true },
    });
    ui.fireDOMReady();
    await settle();
    assert.equal(ui.optionsReads.length, 1);
    assert.equal(ui.optionsReadPending(), 1);
    assert.equal(ui.categorySubscriptions(), 0, "DOM ready does not confirm the saved feature options");
    assert.equal(ui.messages.length, 0, "no category get may precede the initial saved options callback");
    await new Promise((resolve) => ui.window.chrome.storage.sync.set({ volumeWheelEnabled: false }, resolve));
    await settle();
    assert.equal(ui.optionsReadPending(), 1);
    assert.equal(ui.optionsReads.length, 1);
    assert.equal(
        ui.categorySubscriptions(),
        0,
        "an unrelated option change is not the initial saved-options confirmation"
    );
    assert.equal(
        ui.messages.length,
        0,
        "shared defaults in a change callback cannot activate category tools while its get is pending"
    );
    await ui.hooks.apply();
    assert.equal(ui.fetches.length, 0);
    assert.equal(
        ui.window.document.querySelector(
            "[data-category-exclusions], .bcgt-filter, [data-bcgt-card], [data-bcgt-hide], [data-bcgt-follower-badge]"
        ),
        null
    );
    ui.releaseOptionsRead();
    await settle();
    await ui.hooks.apply();
    await settle();
    assert.equal(ui.categorySubscriptions(), 0);
    assert.equal(ui.messages.length, 0);
    assert.equal(ui.searches.length, 0);
    assert.equal(
        ui.window.document.querySelector(
            "[data-category-exclusions], .bcgt-filter, [data-bcgt-card], [data-bcgt-hide]"
        ),
        null
    );
    assert.match(ui.window.document.querySelector(".bcgt-live-count").textContent, /방송 3개 · 시청자 합계 600명/);
    await new Promise((resolve) => ui.window.chrome.storage.sync.set({ categoryToolsEnabled: true }, resolve));
    await settle();
    await ui.hooks.apply();
    assert.equal(ui.categorySubscriptions(), 1);
    assert.equal(ui.messages.length, 1);
    assert.equal(ui.messages[0].operation.kind, "get");
    assert.ok(ui.window.document.querySelector("[data-category-add-open]"));
    assert.ok(ui.window.document.querySelector(".bcgt-filter"));
    assert.equal(ui.searches.length, 0);
    await new Promise((resolve) => ui.window.chrome.storage.sync.set({ categoryToolsEnabled: false }, resolve));
    await settle();
    await ui.hooks.apply();
    assert.equal(ui.categorySubscriptions(), 0);
    assert.equal(ui.messages.length, 1);
    assert.equal(
        ui.window.document.querySelector("[data-category-exclusions], [data-bcgt-card], [data-bcgt-hide]"),
        null
    );
    assert.ok(ui.window.document.querySelector(".bcgt-live-count"));
});

test("real option binding starts an initially enabled category feature exactly once when its saved callback arrives", async (t) => {
    const ui = await createCategoryUI(t, {
        bootstrapOptions: true,
        options: { categoryToolsEnabled: true, globalLiveCountEnabled: false },
    });
    ui.fireDOMReady();
    await settle();
    assert.equal(ui.optionsReadPending(), 1);
    assert.equal(ui.messages.length, 0);
    assert.equal(ui.categorySubscriptions(), 0);
    ui.releaseOptionsRead();
    await settle();
    await ui.hooks.apply();
    ui.fireDOMReady();
    await settle();
    await ui.hooks.apply();
    assert.equal(ui.messages.length, 1);
    assert.equal(ui.messages[0].operation.kind, "get");
    assert.equal(ui.categorySubscriptions(), 1);
    assert.equal(ui.optionsReads.length, 1);
    assert.ok(ui.window.document.querySelector("[data-category-add-open]"));
    assert.equal(ui.window.document.querySelector(".bcgt-live-count"), null);
});

test("global list search keeps a draft until Enter, rejects IME and repeated submissions, and clear submits once", async (t) => {
    const ui = await createCategoryUI(t);
    const bar = ui.window.document.getElementById("cheese-spanner-category-tools");
    const input = bar.querySelector("input");
    assert.equal(bar.querySelector(".bcgt-search-apply"), null, "the toolbar has no separate apply button");
    const event = (type, options = {}) =>
        input.dispatchEvent(
            type.startsWith("key")
                ? new ui.window.KeyboardEvent(type, { key: "Enter", bubbles: true, cancelable: true, ...options })
                : new ui.window.Event(type, { bubbles: true })
        );
    const scheduled = ui.schedules();
    input.value = "Alpha";
    event("input");
    assert.equal(ui.hooks.appliedQuery(), "");
    assert.equal(ui.schedules(), scheduled);
    assert.equal(
        [...ui.timers.values()].some((timer) => timer.delay === 120),
        false
    );
    await ui.hooks.apply();
    assert.equal(hidden(ui, "b"), false, "unrelated refresh cannot apply draft");
    event("compositionstart");
    event("keydown", { isComposing: true });
    event("compositionend");
    event("keydown");
    assert.equal(ui.hooks.appliedQuery(), "");
    event("keyup");
    event("keydown", { keyCode: 229 });
    event("keyup");
    event("keydown", { repeat: true });
    assert.equal(ui.hooks.appliedQuery(), "");
    event("keydown");
    assert.equal(ui.hooks.appliedQuery(), "Alpha");
    const afterSubmit = ui.schedules();
    event("keyup");
    event("keydown");
    assert.equal(ui.schedules(), afterSubmit, "same query does not restart work");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "b"), true);
    input.value = "Beta";
    event("input");
    await ui.hooks.apply();
    assert.equal(ui.hooks.appliedQuery(), "Alpha");
    assert.equal(hidden(ui, "b"), true);
    event("keyup");
    event("keydown");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.equal(hidden(ui, "b"), false);
    bar.querySelector(".bcgt-clear").click();
    assert.equal(ui.hooks.appliedQuery(), "", "clear is one explicit submission of the empty query");
    assert.equal(input.value, "");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false);
});

test("global list draft survives menu close but route changes and new documents reset it", async (t) => {
    const ui = await createCategoryUI(t);
    const bar = ui.window.document.getElementById("cheese-spanner-category-tools");
    const input = bar.querySelector("input");
    input.value = "Alpha";
    input.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
    ui.open();
    ui.window.document.querySelector(".bcgt-filter").click();
    assert.equal(input.value, "Alpha");
    assert.equal(ui.hooks.appliedQuery(), "");
    input.dispatchEvent(new ui.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(input.value, "");
    input.value = "Beta";
    ui.dom.reconfigure({ url: "https://chzzk.naver.com/category/GAME/A/lives" });
    ui.hooks.pageChange();
    input.dispatchEvent(new ui.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    assert.equal(ui.hooks.appliedQuery(), "", "detached old toolbar cannot submit");
    const next = await createCategoryUI(t, { worker: ui.worker });
    assert.equal(next.hooks.appliedQuery(), "");
    assert.equal(next.window.document.querySelector('[aria-label="현재 목록 검색"]').value, "");
});

test("toolbar category boxes show stored exclusions without opening filters and remove only through trusted worker requests", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(1, [category(), category("SPORTS", "A", "게임 하나")]) });
    const bar = ui.window.document.getElementById("cheese-spanner-category-tools");
    const summary = bar.nextElementSibling;
    assert.equal(summary.hidden, false);
    assert.equal(summary.className, "bcgt-category-summary");
    assert.equal(bar.contains(summary), false, "summary cannot wrap the existing search toolbar");
    assert.equal(summary.querySelectorAll(".bcgt-category-row").length, 2);
    assert.equal(summary.id, "cheese-spanner-category-exclusions");
    assert.equal(summary.querySelector(".bcgt-category-type"), null, "compact boxes do not print the type");
    assert.deepEqual(
        [...summary.querySelectorAll(".bcgt-category-row")].map((row) => [row.textContent, row.title]),
        [
            ["게임 하나×", "게임 하나 · 게임"],
            ["게임 하나×", "게임 하나 · SPORTS"],
        ]
    );
    await ui.hooks.apply();
    const applied = ui.window.document.getElementById("cheese-spanner-category-filter-chips");
    assert.ok(!applied || applied.hidden, "exclusions alone do not show the applied-condition row");
    assert.equal(
        applied?.querySelector(".bcgt-status")?.textContent ?? "",
        "",
        "exclusions alone do not show a filter count"
    );
    assert.notEqual(
        ui.window.document.querySelector("[data-category-exclusions]")?.parentElement.getAttribute("data-open"),
        "1"
    );
    const button = summary.querySelector("[data-category-summary-remove]");
    button.click();
    await settle();
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 2);
    const gate = ui.worker.storage.pauseNext("set");
    ui.trustedClick(button);
    await gate.started;
    assert.equal(button.disabled, true);
    assert.equal(summary.querySelectorAll(".bcgt-category-row").length, 2);
    gate.release();
    await settle();
    assert.equal(summary.querySelectorAll(".bcgt-category-row").length, 1);
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories[0].categoryType, "SPORTS");
    ui.open();
    ui.window.document.querySelector(".bcgt-filter").click();
    assert.equal(summary.hidden, false);
    ui.trustedClick(summary.querySelector("[data-category-summary-remove]"));
    await settle();
    assert.equal(summary.hidden, false);
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 0);
    ui.emit(state(8, [category()]));
    assert.equal(summary.hidden, false);
    ui.dom.reconfigure({ url: "https://chzzk.naver.com/category/GAME/A/lives" });
    ui.hooks.pageChange();
    assert.equal(ui.window.document.querySelector(".bcgt-category-summary"), null);
});

test("empty exclusions expose an independent add panel with mutual dismissal and trusted outside clicks", async (t) => {
    const ui = await createCategoryUI(t);
    const document = ui.window.document;
    const button = document.querySelector("[data-category-add-open]");
    assert.ok(button);
    assert.equal(button.closest("section").hidden, false);
    assert.equal(button.getAttribute("aria-expanded"), "false");
    const panel = ui.open();
    assert.equal(button.getAttribute("aria-controls"), panel.id);
    assert.equal(button.getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement, panel.querySelector("input"));
    assert.equal(panel.querySelector("[data-category-selected]"), null);
    const filters = document.getElementById("cheese-spanner-category-filter-menu");
    assert.equal(filters.querySelector("[data-category-exclusions]"), null);
    ui.input("게임");
    ui.runDelay();
    const pending = ui.searches.at(-1);
    ui.outsideClick(document.body, false);
    assert.equal(panel.getAttribute("data-open"), "1");
    ui.outsideClick();
    assert.equal(panel.getAttribute("data-open"), "0");
    assert.equal(button.getAttribute("aria-expanded"), "false");
    assert.equal(pending.signal.aborted, true);
    pending.resolve(result([category()]));
    await settle();
    ui.open();
    assert.equal(panel.querySelectorAll("[data-category-add]").length, 0);
    document.querySelector(".bcgt-filter").click();
    assert.equal(panel.getAttribute("data-open"), "0");
    assert.equal(filters.getAttribute("data-open"), "1");
    ui.open();
    assert.equal(filters.getAttribute("data-open"), "0");
    ui.open();
    assert.equal(button.getAttribute("aria-expanded"), "false");
    assert.equal(panel.getAttribute("data-open"), "0");
});

test("add panel mutations do not rescan cards and a removed summary cancels its search", async (t) => {
    const ui = await createCategoryUI(t);
    const panel = ui.open();
    const before = ui.schedules();
    ui.mutation({ type: "childList", target: ui.window.document.body, addedNodes: [panel], removedNodes: [] });
    ui.mutation({ type: "childList", target: panel, addedNodes: [panel.firstElementChild], removedNodes: [] });
    assert.equal(ui.schedules(), before);
    ui.input("게임");
    ui.runDelay();
    const pending = ui.searches.at(-1);
    const summary = ui.window.document.querySelector(".bcgt-category-summary");
    summary.remove();
    const beforeRemoval = ui.schedules();
    ui.mutation({ type: "childList", target: ui.window.document.body, removedNodes: [summary], addedNodes: [] });
    assert.ok(ui.schedules() > beforeRemoval, "a natively removed exclusion row is restored by the next apply");
    assert.equal(pending.signal.aborted, true);
    assert.equal(panel.isConnected, false);
    pending.resolve(result([category()]));
    await settle();
    await ui.hooks.apply();
    assert.equal(ui.window.document.querySelectorAll("[data-category-add]").length, 0);
    assert.equal(ui.window.document.querySelector("[data-category-add-open]").getAttribute("aria-expanded"), "false");
    assert.equal(
        ui.window.document.getElementById("cheese-spanner-category-tools").nextElementSibling.id,
        "cheese-spanner-category-exclusions"
    );
});

test("Enter adds a typed streamer tag without category results and hides only exact tag matches", async (t) => {
    const ui = await createCategoryUI(t);
    const document = ui.window.document;
    const tagLink = document.createElement("a");
    tagLink.className = "tag";
    tagLink.setAttribute("href", `/videos?tags=${encodeURIComponent("롤토체스")}`);
    tagLink.textContent = "롤토체스";
    document.getElementById("b").append(tagLink);
    await ui.hooks.apply();
    const panel = ui.open();
    const status = panel.querySelector("[data-category-search-status]");
    const input = ui.input("#롤토체스");
    const adds = () => ui.messages.filter((message) => message.operation.kind === "add").length;
    input.dispatchEvent(new ui.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    ui.trustedKey(input, "Enter", { isComposing: true, keyCode: 229 });
    ui.trustedKey(input, "Enter");
    await settle();
    assert.equal(adds(), 0, "synthetic and IME-confirming Enter never save");
    input.dispatchEvent(new ui.window.KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    ui.trustedKey(input, "Enter", { repeat: true });
    await settle();
    assert.equal(adds(), 0, "a held Enter does not save");
    const gate = ui.worker.storage.pauseNext("set");
    const event = ui.trustedKey(input, "Enter");
    assert.equal(event.defaultPrevented, true);
    await gate.started;
    assert.equal(status.textContent, "태그 제외 저장 중…");
    gate.release();
    await settle();
    assert.equal(adds(), 1);
    assert.deepEqual(ui.worker.storage.local[CATEGORY_KEY].categories, [
        { categoryType: "CHEESE_SPANNER_TAG", categoryId: "롤토체스", categoryValue: "롤토체스" },
    ]);
    assert.equal(input.value, "");
    assert.equal(status.textContent, "‘롤토체스’ 태그 제외됨.");
    const chip = document.querySelector("#cheese-spanner-category-exclusions .bcgt-category-row");
    assert.equal(chip.textContent, "#롤토체스×");
    assert.equal(chip.title, "롤토체스 · 태그");
    await ui.hooks.apply();
    assert.equal(hidden(ui, "b"), true);
    assert.equal(hidden(ui, "a"), false);
    ui.input("롤토체스");
    ui.trustedKey(input, "Enter");
    await settle();
    assert.equal(adds(), 1);
    assert.equal(status.textContent, "이미 제외한 태그.");
    tagLink.setAttribute("href", `/videos?tags=${encodeURIComponent("롤토체스대회")}`);
    await ui.hooks.apply();
    assert.equal(hidden(ui, "b"), false, "a longer tag containing the word is not excluded");
    tagLink.setAttribute("href", `/videos?tags=${encodeURIComponent("롤토체스")}`);
    await ui.hooks.apply();
    assert.equal(hidden(ui, "b"), true);
    ui.trustedClick(document.querySelector("[data-category-summary-remove]"));
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "b"), false);
});

test("metadata tags exclude candidates and reserved tag types never appear as category results", async (t) => {
    const tag = { categoryType: "CHEESE_SPANNER_TAG", categoryId: "롤토체스", categoryValue: "롤토체스" };
    const metadata = [
        {
            liveId: 4,
            liveTitle: "태그 방송",
            concurrentUserCount: 100,
            liveImageUrl: "https://example.com/tag.jpg",
            categoryType: "GAME",
            liveCategory: "New",
            liveCategoryValue: "새 게임",
            tags: ["롤토체스"],
            channel: { channelId: "channel-tag" },
        },
        {
            liveId: 5,
            liveTitle: "다른 방송",
            concurrentUserCount: 100,
            liveImageUrl: "https://example.com/other.jpg",
            categoryType: "GAME",
            liveCategory: "New",
            liveCategoryValue: "새 게임",
            tags: ["롤토체스대회"],
            channel: { channelId: "channel-other" },
        },
    ];
    const ui = await createCategoryUI(t, { worker: withState(1, [tag]), metadata });
    await ui.hooks.apply();
    const injected = [...ui.window.document.querySelectorAll('[data-bcgt-injected="1"]')].map((card) =>
        card.getAttribute("data-bcgt-card-id")
    );
    assert.equal(injected.includes("channel-tag"), false);
    assert.equal(injected.includes("channel-other"), true);
    ui.open();
    ui.input("롤");
    ui.runDelay();
    ui.searches
        .at(-1)
        .resolve(result([category("CHEESE_SPANNER_TAG", "롤토체스", "예약"), category("GAME", "L", "롤")]));
    await settle();
    assert.deepEqual(
        [...ui.window.document.querySelectorAll("[data-category-results] .bcgt-category-name")].map(
            (name) => name.textContent
        ),
        ["#롤토체스", "#롤토체스대회", "롤"]
    );
});

test("live tag suggestions find gray tags and event badges, with separate exact exclusions for each name", async (t) => {
    const row = (id, extra) => ({
        liveId: id.charCodeAt(0),
        channel: { channelId: "channel-" + id },
        liveTitle: "중계",
        concurrentUserCount: 2,
        liveCategory: "Lol",
        categoryType: "GAME",
        liveCategoryValue: "게임",
        liveImageUrl: "https://example.com/live.jpg",
        ...extra,
    });
    const cup = { watchPartyNo: 569, watchPartyType: "NORMAL", watchPartyTag: "2026치지직컵" };
    const ui = await createCategoryUI(t, {
        metadata: [
            row("a", { ...cup, tags: ["스텔라이브"] }),
            row("b", { tags: ["스텔라이브팬", "치지직컵"] }),
            row("d", { ...cup, tags: ["다른태그"] }),
            row("e", { watchPartyNo: 571, watchPartyType: "NORMAL", watchPartyTag: "다른대회" }),
        ],
    });
    const doc = ui.window.document;
    const strip = doc.createElement("div");
    strip.className = "_information_fixture _link_fixture";
    strip.innerHTML =
        '<a href="/watchparty/all" class="_item_tag_fixture"><span>같이보기</span></a><a href="/watchparty/569" class="_item_tag_fixture"><span>2026치지직컵</span></a><a href="/lives?tags=스텔라이브" class="_item_tag_fixture"><span>스텔라이브</span></a>';
    doc.querySelector("#a .category").remove();
    doc.getElementById("a").append(strip);
    const panel = ui.open();
    const find = (label) =>
        [...panel.querySelectorAll("[data-category-add]")].find(
            (b) => b.getAttribute("aria-label") === label + " 태그 제외"
        );
    const added = (id) => doc.querySelector(`[data-bcgt-injected="1"][data-bcgt-card-id="channel-${id}"]`);
    const input = ui.input("스텔");
    input.value = "치지직컵";
    input.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
    ui.runDelay();
    const request = ui.searches.at(-1);
    assert.equal(new URL(request.url).searchParams.get("keyword"), "스텔");
    request.resolve(result([category("GAME", "stella", "스텔라이브")]));
    await settle();
    assert.deepEqual(
        [...panel.querySelectorAll(".bcgt-category-name")].map((n) => n.textContent),
        ["#스텔라이브", "#스텔라이브팬", "스텔라이브"]
    );
    ui.trustedClick(find("스텔라이브"));
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.equal(hidden(ui, "b"), false);
    assert.equal(added("d").querySelector('a[href="/category/GAME/Lol/lives"]').textContent, "게임");
    assert.ok(added("d").querySelector('a[href="/watchparty/569"]'));
    assert.ok(added("d").querySelector('a[href="/watchparty/all"]'));
    assert.equal(added("d").textContent.includes("스텔라이브"), false);
    ui.trustedClick(doc.querySelector("[data-category-summary-remove]"));
    await settle();
    await search(ui, "2026 치지직", []);
    ui.trustedClick(find("2026치지직컵"));
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.equal(added("d"), null);
    assert.ok(added("e"), "another event is still eligible");
    strip.querySelector('[href="/watchparty/569"]').textContent = "새 대회";
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), false, "a native card's current event label supersedes stale metadata");
    await search(ui, "같이", []);
    ui.trustedClick(find("같이보기"));
    await settle();
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.equal(added("d"), null);
    assert.equal(added("e"), null);
    assert.equal(hidden(ui, "b"), false);
});

test("every matching tag remains selectable past fifty and when the category service fails", async (t) => {
    const tags = Array.from({ length: 65 }, (_, i) => `대회종목${i + 1}`);
    const metadata = tags.map((name, i) => ({
        liveId: i + 1,
        concurrentUserCount: 0,
        tags: [name],
        channel: { channelId: `channel-${i}` },
    }));
    const ui = await createCategoryUI(t, { metadata });
    const panel = ui.open();
    ui.input("대회종목");
    ui.runDelay();
    ui.searches.at(-1).reject(new Error("offline"));
    await settle();
    assert.match(panel.querySelector("[data-category-search-status]").textContent, /실패/);
    assert.equal(panel.querySelectorAll("[data-category-add]").length, 50);
    const more = panel.querySelector("[data-category-more-tags]");
    assert.equal(more.hidden, false);
    more.click();
    assert.equal(more.hidden, true);
    assert.equal(panel.querySelectorAll("[data-category-add]").length, 65);
    ui.trustedClick(panel.querySelector('button[aria-label="대회종목65 태그 제외"]'));
    await settle();
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories[0].categoryId, "대회종목65");
    await search(ui, "#대회종목6", []);
    assert.equal(panel.querySelector(".bcgt-category-name").textContent, "#대회종목6");
});

test("recommended order reads native watch-party, drops and non-link badges without popular-list metadata", async (t) => {
    const ui = await createCategoryUI(t);
    const doc = ui.window.document;
    for (const b of doc.querySelectorAll("#sort button"))
        b.setAttribute("aria-selected", String(b.textContent === "추천"));
    const card = doc.getElementById("b");
    card.insertAdjacentHTML(
        "beforeend",
        '<div class="_information_fixture _link_fixture"><a href="/watchpartyPLUS/all">같이보기+</a><a href="/watchparty/57">농구 결승</a><a href="/category/SPORTS/A/lives#drops">드롭스</a><div class="_item_tag_fixture"><span>프라임</span></div></div>'
    );
    await ui.hooks.apply();
    const panel = ui.open();
    for (const name of ["같이보기+", "농구 결승", "드롭스", "프라임"]) {
        await search(ui, name, []);
        ui.trustedClick(panel.querySelector(`[aria-label="${name} 태그 제외"]`));
        await settle();
        await ui.hooks.apply();
        assert.equal(hidden(ui, "b"), true);
        assert.equal(hidden(ui, "a"), false);
        ui.trustedClick(doc.querySelector("[data-category-summary-remove]"));
        await settle();
        await ui.hooks.apply();
        assert.equal(hidden(ui, "b"), false);
    }
});

test("the exclusion option hides the row and stops filtering without erasing the saved list", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(1, [category()]) });
    const document = ui.window.document;
    await ui.hooks.apply();
    assert.equal(hidden(ui, "a"), true);
    assert.ok(document.getElementById("cheese-spanner-category-exclusions"));
    ui.open();
    ui.options({ categoryToolsExclusionsEnabled: false });
    await ui.hooks.apply();
    assert.equal(document.getElementById("cheese-spanner-category-exclusions"), null);
    assert.equal(document.getElementById("cheese-spanner-category-add-panel"), null);
    assert.equal(hidden(ui, "a"), false);
    assert.ok(document.getElementById("cheese-spanner-category-tools"), "search and filters stay available");
    assert.equal(ui.categorySubscriptions(), 0);
    const requests = ui.messages.length;
    ui.emit(state(2, [category(), category("SPORTS", "A", "게임 하나")]));
    await ui.hooks.apply();
    assert.equal(ui.messages.length, requests, "a disabled option neither reads nor writes exclusions");
    assert.equal(ui.worker.storage.local[CATEGORY_KEY].categories.length, 1);
    ui.options({ categoryToolsExclusionsEnabled: true });
    await settle();
    await ui.hooks.apply();
    assert.equal(document.querySelectorAll("[data-category-summary-remove]").length, 1);
    assert.equal(hidden(ui, "a"), true);
});

test("invalidated extension context switches the retry control to a trusted page reload instead of failing forever", async (t) => {
    const ui = await createCategoryUI(t, { worker: withState(1, [category()]), captureReload: true });
    const doc = ui.window.document;
    const status = doc.querySelector("[data-category-store-status]");
    const retry = doc.querySelector("[data-category-store-retry]");

    // Simulate Chrome invalidating the content script runtime after an extension reload.
    ui.window.chrome.runtime.id = undefined;
    ui.window.chrome.runtime.sendMessage = () => {
        throw new Error("Extension context invalidated.");
    };
    const countBefore = ui.messages.length;
    ui.trustedClick(doc.querySelector('[role="switch"]'));
    await settle();

    assert.equal(status.textContent, "확장이 새로고침되어 페이지 새로고침이 필요해요.");
    assert.equal(retry.hidden, false);
    assert.equal(retry.textContent, "페이지 새로고침");
    assert.equal(
        [...ui.timers.values()].some((timer) => timer.delay === 200),
        false,
        "context invalidation does not schedule futile read retries"
    );

    retry.click();
    await settle();
    assert.equal(ui.reloads(), 0, "untrusted clicks cannot reload the page");
    assert.equal(ui.messages.length, countBefore);

    ui.trustedClick(retry);
    assert.equal(ui.reloads(), 1, "trusted click reloads the page to reattach the updated extension");
});
