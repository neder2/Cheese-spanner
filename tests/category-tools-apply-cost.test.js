const assert = require("node:assert/strict");
const test = require("node:test");

// 방송 목록 적용 한 번의 비용을 호출 횟수로 지킨다. 결과(보이는 카드)는 그대로여야 한다.
const { CATEGORIES, channelId, createFixture } = require("./helpers/category-tools-page");

function recordMutations(fixture, run) {
    const records = [];
    const observer = new fixture.window.MutationObserver((list) => records.push(...list));
    observer.observe(fixture.document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    return run().then(() => {
        records.push(...observer.takeRecords());
        observer.disconnect();
        return records;
    });
}

test("sidebar row churn does not schedule a known broadcast grid, while discovery and repair still do", async (t) => {
    const f = createFixture(t);
    await f.apply();
    const sidebar = f.document.createElement("aside");
    sidebar.id = "sidebar";
    sidebar.innerHTML = "<ul><li><span>팔로잉</span></li></ul>";
    f.document.body.prepend(sidebar);
    const row = sidebar.querySelector("li");
    const node = f.document.createElement("span");
    row.append(node);
    const change = { type: "childList", target: row, addedNodes: [node], removedNodes: [] };
    const ignored = (changes) => {
        f.observer().onMutations?.(changes);
        return f.observer().shouldIgnoreMutations(changes);
    };
    assert.equal(ignored([change]), true, "known unrelated sidebar changes cannot reapply every card");
    const toolbar = f.document.getElementById("cheese-spanner-category-tools");
    const host = toolbar.parentElement;
    toolbar.remove();
    const removed = { type: "childList", target: host, addedNodes: [], removedNodes: [toolbar] };
    assert.equal(ignored([change, removed]), false, "mixed batches must retain tool recovery");
    await f.apply();
    assert.ok(f.document.getElementById("cheese-spanner-category-tools"));
    const grid = f.document.getElementById("grid");
    grid.remove();
    assert.equal(ignored([change]), false, "a detached grid needs discovery again");
    f.document.body.append(grid);
    await f.apply();
    const card = grid.firstElementChild;
    assert.equal(
        ignored([{ type: "childList", target: card, addedNodes: [node.cloneNode()], removedNodes: [] }]),
        false
    );
});

test("steady cards keep their IDs and a plain text update invalidates only the changed card without filters", async (t) => {
    const f = createFixture(t);
    await f.apply();
    const records = await recordMutations(f, () => f.apply());
    assert.equal(records.filter((r) => r.attributeName === "data-bcgt-card-id").length, 0);
    const card = f.document.getElementById("card-1");
    const text = card.querySelector(".title strong").firstChild;
    text.data = "바뀐 방제";
    const update = { type: "characterData", target: text };
    const ignore = (list) => f.observer().shouldIgnoreMutations(list);
    assert.equal(ignore([update]), true);
    const replacement = { type: "childList", target: text.parentElement, addedNodes: [text], removedNodes: [] };
    assert.equal(ignore([replacement]), true);
    assert.equal(ignore([{ ...replacement, removedNodes: [f.document.createElement("img")] }]), false);
    const href = { type: "attributes", target: card.querySelector(".thumb"), attributeName: "href" };
    assert.equal(ignore([update, href]), false);
    const input = f.document.querySelector('#cheese-spanner-category-tools input[type="search"]');
    input.value = "바뀐";
    input.dispatchEvent(new f.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-1"]);
    text.data = "다른 방제";
    assert.equal(ignore([update]), false);
    assert.equal(ignore([replacement]), false);
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), []);
});

test("search-only text mutations skip the grid only while every positive and negative word has the same match", async (t) => {
    const f = createFixture(t, { cards: 5 });
    await f.apply();
    const input = f.document.querySelector('#cheese-spanner-category-tools input[type="search"]');
    const search = async (text) => {
        input.value = text;
        input.dispatchEvent(new f.window.Event("input", { bubbles: true }));
        input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await f.apply();
    };
    const ignore = (...records) => f.observer().shouldIgnoreMutations(records);
    const card = f.document.getElementById("card-2");
    const label = card.querySelector(".title strong");
    const viewers = Array.from(card.children).find((el) => el.textContent === "102명");
    assert.ok(viewers);
    const edit = (el, text) => {
        el.firstChild.data = text;
        return { type: "characterData", target: el.firstChild };
    };
    const replace = (el, text) => {
        const previous = el.firstChild;
        el.textContent = text;
        return { type: "childList", target: el, addedNodes: [el.firstChild], removedNodes: [previous] };
    };
    await search("channel 고유어 -제외어");
    assert.deepEqual(f.visibleCardIds(), []);
    assert.equal(ignore(edit(viewers, "510명")), true);
    assert.equal(ignore(replace(viewers, "511명")), true);
    assert.equal(ignore(edit(label, "고유어 입니다")), false);
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-2"]);
    assert.equal(ignore(edit(label, "고유어 변경"), edit(viewers, "512명")), true);
    assert.equal(ignore(replace(label, "고유어와 제외어")), false);
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), []);
    assert.equal(ignore(edit(label, "고유어 다시")), false);
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-2"]);
    assert.equal(
        ignore(edit(viewers, "513명"), {
            type: "attributes",
            target: card.querySelector(".thumb"),
            attributeName: "href",
        }),
        false
    );
    await search("513명");
    assert.deepEqual(f.visibleCardIds(), ["card-2"]);
    assert.equal(ignore(edit(viewers, "514명")), false);
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), []);
});

test("metadata may supply another word so a changed DOM hit needs evaluation even when DOM alone never matched", async (t) => {
    const f = createFixture(t, { cards: 4 });
    const card = f.document.getElementById("card-1");
    const label = card.querySelector(".title strong");
    label.textContent = "일반 방송";
    await f.apply();
    const input = f.document.querySelector('#cheese-spanner-category-tools input[type="search"]');
    input.value = "Title 추가검색";
    input.dispatchEvent(new f.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), []);
    label.firstChild.data = "추가검색을 위한 이름";
    assert.equal(f.observer().shouldIgnoreMutations([{ type: "characterData", target: label.firstChild }]), false);
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-1"]);
});

for (const wrapper of ["document", "stage"]) {
    test("short broadcast grids never treat the entire " + wrapper + " as a single card", async (t) => {
        const f = createFixture(t, { cards: 4 });
        const { document } = f;
        const grid = document.getElementById("grid");
        const outer = wrapper === "document" ? document.documentElement : document.createElement("div");
        if (wrapper === "stage") {
            grid.before(outer);
            outer.append(grid);
        }
        // Styles are direct children of HTML in the extension and toolbar wrappers can have unrelated children.
        for (let i = 0; i < 30; i++) outer.append(document.createElement(wrapper === "document" ? "style" : "div"));
        outer.getBoundingClientRect = () => grid.getBoundingClientRect();
        document.body.getBoundingClientRect = () => grid.getBoundingClientRect();
        await f.apply();
        const marked = () => Array.from(document.querySelectorAll('[data-bcgt-card="1"]'), (card) => card.id);
        assert.deepEqual(marked(), ["card-0", "card-1", "card-2", "card-3"]);
        const input = document.querySelector('#cheese-spanner-category-tools input[type="search"]');
        const search = async (query) => {
            input.value = query;
            input.dispatchEvent(new f.window.Event("input", { bubbles: true }));
            input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
            await f.apply();
            assert.equal(input.closest("[data-bcgt-hide]"), null);
            assert.equal(grid.closest("[data-bcgt-hide]"), null);
        };
        await search("없는방송");
        assert.deepEqual(f.visibleCardIds(), []);
        await search("Title");
        assert.equal(f.visibleCardIds().length, 4);
    });
}

test("steady global list applies reuse the found sort row and tab line instead of walking every page link", async (t) => {
    const fixture = createFixture(t);
    await fixture.apply();
    await fixture.apply();
    const toolbar = fixture.document.getElementById("cheese-spanner-category-tools");
    assert.equal(toolbar?.parentElement?.id, "tabs");

    fixture.reset();
    await fixture.apply();
    assert.equal(fixture.counts.pageScan, 0, "a steady apply validates the cached controls only");
    assert.equal(toolbar.parentElement.id, "tabs");

    // 사이트가 정렬 줄을 다시 그리면 떨어진 버튼을 버리고 새로 찾는다.
    const row = fixture.document.getElementById("sort-row");
    row.innerHTML = '<button aria-selected="true">인기</button><button>최신</button><button>추천</button>';
    fixture.layout();
    fixture.reset();
    await fixture.apply();
    assert.ok(fixture.counts.pageScan >= 1, "replaced sort buttons are searched again");
    fixture.reset();
    await fixture.apply();
    assert.equal(fixture.counts.pageScan, 0, "the new controls are reused on the next apply");
    assert.equal(fixture.visibleCardIds().length, 12);
});

test("category exclusion checks parse each card link once and read card links once per synchronous pass", async (t) => {
    const fixture = createFixture(t, { options: { categoryToolsFollowerBadgesEnabled: false } });
    await fixture.apply();
    fixture.hooks.exclude([fixture.categoryKey("GAME", "League_of_Legends")]);
    fixture.reset();
    await fixture.apply();
    const hrefs = new Set(
        Array.from(fixture.document.querySelectorAll("#grid a[href]"), (a) => a.getAttribute("href"))
    );
    assert.ok(fixture.counts.url <= hrefs.size * 2, `first exclusion pass parsed ${fixture.counts.url} URLs`);
    const hidden = Array.from({ length: 12 }, (_, index) => index)
        .filter((index) => index % CATEGORIES.length === 0)
        .map((index) => `card-${index}`);
    assert.deepEqual(
        fixture.visibleCardIds().sort(),
        Array.from({ length: 12 }, (_, index) => `card-${index}`)
            .filter((id) => !hidden.includes(id))
            .sort()
    );

    fixture.reset();
    await fixture.apply();
    assert.equal(fixture.counts.url, 0, "known card hrefs are not parsed again");
    assert.ok(
        fixture.counts.cardLinkQueries <= 12 * 3,
        `${fixture.counts.cardLinkQueries} card link reads for 12 cards in one apply`
    );
    assert.equal(fixture.visibleCardIds().length, 8);
});

test("hidden elapsed badges stay unchanged every second while a focused badge refreshes", async (t) => {
    const fixture = createFixture(t, { options: { categoryToolsFollowerBadgesEnabled: false } });
    await fixture.apply();
    await fixture.apply();
    const badges = Array.from(fixture.document.querySelectorAll('[data-bcgt-live-elapsed-badge="1"]'));
    assert.equal(badges.length, 12);
    const before = badges.map((badge) => badge.textContent);

    fixture.advance(5000);
    const records = await recordMutations(fixture, async () => fixture.hooks.tick());
    assert.equal(records.length, 0, "badges hidden by CSS are not rewritten every second");
    assert.deepEqual(
        badges.map((badge) => badge.textContent),
        before
    );

    const thumb = fixture.document.querySelector("#card-1 a.thumb");
    thumb.focus();
    const focusedBadge = thumb.querySelector('[data-bcgt-live-elapsed-badge="1"]');
    assert.equal(focusedBadge.textContent, "20:05", "a badge is refreshed when it becomes visible");
    fixture.advance(1000);
    fixture.hooks.tick();
    assert.equal(focusedBadge.textContent, "20:06");
    assert.equal(badges[0].textContent, before[0], "other hidden badges keep their text");
});

test("card badges read every card's image geometry before writing any badge", async (t) => {
    const fixture = createFixture(t, { cards: 8 });
    for (let index = 0; index < 8; index++) await fixture.hooks.followerCount(channelId(index));
    fixture.reset();
    await fixture.apply();
    const readsAfterWrite = fixture.trace.filter(
        (step, index) => step === "R" && fixture.trace[index - 1] === "W"
    ).length;
    assert.equal(fixture.document.querySelectorAll('[data-bcgt-follower-badge="1"]').length, 8);
    assert.equal(fixture.document.querySelectorAll('[data-bcgt-live-elapsed-badge="1"]').length, 8);
    // 카드 링크를 찾는 두 번과 배지 준비의 첫 읽기는 앞선 툴바·카드 표식 쓰기 뒤라 피할 수 없다.
    // 카드마다 읽기와 쓰기를 번갈아 하면 카드 수의 두 배 가까이(8장에 18번) 늘어난다.
    assert.ok(readsAfterWrite <= 3, `${readsAfterWrite} image reads came right after a DOM write`);
});

test("a placed toolbar beside the visible native tag search is not re-inserted on steady applies", async (t) => {
    const fixture = createFixture(t, {
        tabLine: false,
        tagSearch: true,
        options: { categoryToolsHideGlobalTagSearch: false },
    });
    await fixture.apply();
    await fixture.apply();
    const toolbar = fixture.document.getElementById("cheese-spanner-category-tools");
    assert.equal(toolbar.nextSibling?.id, "tag-box");
    assert.equal(fixture.document.getElementById("tag-box").getAttribute("data-bcgt-tag-search-anchor"), "1");

    const records = await recordMutations(fixture, () => fixture.apply());
    assert.equal(
        records.filter((record) => [...record.removedNodes].includes(toolbar)).length,
        0,
        "moving the toolbar to the same place would look like a site removal and schedule another apply"
    );
    assert.equal(records.filter((record) => record.attributeName === "data-bcgt-tag-search-anchor").length, 0);
});

test("a hidden native tag search keeps its mark without being restored and hidden again", async (t) => {
    const fixture = createFixture(t, { tabLine: false, tagSearch: true });
    await fixture.apply();
    await fixture.apply();
    assert.equal(fixture.document.getElementById("tag-box").getAttribute("data-bcgt-hidden-tag-search"), "1");

    const records = await recordMutations(fixture, () => fixture.apply());
    assert.equal(records.filter((record) => record.attributeName === "data-bcgt-hidden-tag-search").length, 0);
    assert.equal(fixture.document.getElementById("tag-box").getAttribute("data-bcgt-hidden-tag-search"), "1");
});
