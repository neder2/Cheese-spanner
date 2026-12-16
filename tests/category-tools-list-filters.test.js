const assert = require("node:assert/strict");
const test = require("node:test");
const { createFixture, channelId, apiItem } = require("./helpers/category-tools-page");

// 방송 목록 필터 1단계: 적용 조건 줄, 검색 단어, 이상·이하·범위 메뉴, 탭 동안의 조건 유지.
const QUIET = { categoryToolsFollowerBadgesEnabled: false, categoryToolsLiveElapsedEnabled: false };
const GLOBAL_KEY = "global-lives/lives";

function gradeProfiles() {
    return Object.fromEntries(
        ["PARTNER", "CHALLENGER", "PRO", "GENERAL"].map((grade, index) => [
            channelId(index),
            {
                channelId: channelId(index),
                verifiedMarkType: index < 2 ? grade : null,
                verifiedMark: index < 2,
                officialChannel: false,
                subscriptionAvailability: grade !== "GENERAL",
            },
        ])
    );
}

test("streamer grades combine as OR with other filters, persist and reset without deleting exclusions", async (t) => {
    const f = createFixture(t, { cards: 5, options: QUIET, channelProfiles: gradeProfiles() });
    await f.apply();
    const pick = (grade) => menu(f).querySelector(`[data-streamer-grade="${grade}"]`).click();
    pick("PARTNER");
    pick("CHALLENGER");
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-0", "card-1"]);
    assert.deepEqual(chips(f), ["등급 파트너·챌린저"]);
    assert.deepEqual(f.storedSession().routes[GLOBAL_KEY].streamerGrades, ["PARTNER", "CHALLENGER"]);
    viewersAtLeast(f, 5000);
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-0"]);
    await f.navigate("https://chzzk.naver.com/live/00000000000000000000000000000001");
    await f.navigate("https://chzzk.naver.com/lives");
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-0"]);
    assert.equal(menu(f).querySelector('[data-streamer-grade="CHALLENGER"]').getAttribute("aria-pressed"), "true");
    menu(f).querySelector("[data-filter-reset]").click();
    pick("PRO");
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-2"]);
    pick("PRO");
    pick("GENERAL");
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-3"], "missing/malformed grade is not a general streamer");
    appliedRow(f).querySelector('[data-remove-kind="streamerGrades"]').click();
    await f.apply();
    assert.equal(f.visibleCardIds().length, 5);
    assert.equal(f.storedSession().routes[GLOBAL_KEY], undefined);
});

test("latest list looks up the grade only for the one card that matches the other filters", async (t) => {
    const channelProfiles = { [channelId(19)]: { ...gradeProfiles()[channelId(2)], channelId: channelId(19) } };
    const f = createFixture(t, { cards: 20, options: QUIET, channelProfiles });
    await f.apply();
    const [popular, latest] = f.document.querySelectorAll("#sort-row button");
    popular.removeAttribute("aria-selected");
    latest.setAttribute("aria-selected", "true");
    search(f, "19");
    menu(f).querySelector('[data-streamer-grade="PRO"]').click();
    await f.apply();
    assert.deepEqual(f.gradeRequests, [channelId(19)]);
    assert.deepEqual(f.visibleCardIds(), ["card-19"]);
});

test("latest sort suspends duration filtering and other changes preserve it when returning or reloading", async (t) => {
    const f = createFixture(t, { cards: 8, options: QUIET });
    await f.apply();
    const panel = menu(f);
    panel.querySelector('[data-filter-kind="duration"][data-filter-mode="min"]').click();
    panel.querySelector('[data-filter-kind="duration"][data-filter-value="3600"]').click();
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-5", "card-6", "card-7"]);
    const [popular, latest] = f.document.querySelectorAll("#sort-row button");
    popular.removeAttribute("aria-selected");
    latest.setAttribute("aria-selected", "true");
    await f.apply();
    assert.equal(f.visibleCardIds().length, 8);
    assert.deepEqual(chips(f), []);
    search(f, "Title");
    await f.apply();
    assert.equal(f.storedSession().routes[GLOBAL_KEY].filters.duration.min, 3600);
    latest.removeAttribute("aria-selected");
    popular.setAttribute("aria-selected", "true");
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-5", "card-6", "card-7"]);
    const reloaded = createFixture(t, { cards: 8, options: QUIET, session: JSON.stringify(f.storedSession()) });
    await reloaded.apply();
    assert.deepEqual(reloaded.visibleCardIds(), f.visibleCardIds());
});

test("native title and viewer changes refresh the same channel's cached card text", async (t) => {
    const f = createFixture(t, { cards: 4, options: QUIET });
    await f.apply();
    const [popular, latest] = f.document.querySelectorAll("#sort-row button");
    popular.removeAttribute("aria-selected");
    latest.setAttribute("aria-selected", "true");
    search(f, "새방제");
    const panel = menu(f);
    panel.querySelector('[data-filter-kind="views"][data-filter-mode="min"]').click();
    const input = panel.querySelector('[data-filter-value-input="views"]');
    input.value = "150";
    input.dispatchEvent(new f.window.Event("input", { bubbles: true }));
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), []);
    const card = f.document.querySelector("#card-0");
    card.querySelector(".title strong").textContent = "새방제";
    card.querySelector(":scope > span").firstChild.data = "200명";
    f.window.dispatchEvent(new f.window.Event("cheese-spanner:live-list-refreshed"));
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-0"]);
    const title = card.querySelector(".title strong");
    title.firstChild.data = "다른 방송";
    assert.equal(f.observer().shouldIgnoreMutations([{ type: "characterData", target: title.firstChild }]), false);
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), []);
    const previous = title.firstChild;
    title.textContent = "새방제";
    assert.equal(
        f
            .observer()
            .shouldIgnoreMutations([
                { type: "childList", target: title, removedNodes: [previous], addedNodes: [title.firstChild] },
            ]),
        false
    );
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-0"]);
});

function selectCategoryScope(f, ids) {
    const controls = f.document.getElementById("sort-row");
    controls.setAttribute("role", "tablist");
    const buttons = controls.querySelectorAll("button");
    ids.forEach((id, index) => {
        buttons[index].id = id;
        buttons[index].setAttribute("role", "tab");
        buttons[index].setAttribute("aria-selected", "true");
    });
}

test("clip search changes its result set when the native period or order changes at the same address", async (t) => {
    const requests = [];
    const f = createFixture(t, {
        cards: 4,
        options: QUIET,
        url: "https://chzzk.naver.com/category/GAME/A/clips",
        categoryPage(url) {
            const period = url.searchParams.get("filterType");
            const order = url.searchParams.get("orderType");
            requests.push([period, order]);
            const data =
                period === "WITHIN_THIRTY_DAYS"
                    ? [{ clipUID: "older", clipTitle: "일치", ownerChannelId: channelId(9) }]
                    : [];
            return { content: { data, page: { next: null } } };
        },
    });
    for (const [index, card] of [...f.document.querySelectorAll("#grid .card")].entries()) {
        for (const link of card.querySelectorAll('a[href^="/live/"]'))
            link.setAttribute("href", "/clips/native-" + index);
    }
    selectCategoryScope(f, ["WITHIN_THIRTY_DAYS", "POPULAR"]);
    await f.apply();
    search(f, "일치");
    await new Promise((resolve) => f.window.setTimeout(resolve, 150));
    await f.apply();
    assert.ok(f.document.querySelector('#grid [data-bcgt-injected] a[href="/clips/older"]'));
    selectCategoryScope(f, ["WITHIN_ONE_DAY", "RECENT"]);
    await f.apply();
    assert.deepEqual(requests, [
        ["WITHIN_THIRTY_DAYS", "POPULAR"],
        ["WITHIN_ONE_DAY", "RECENT"],
    ]);
    assert.equal(f.document.querySelector('#grid a[href="/clips/older"]'), null);
    assert.equal(searchInput(f).value, "일치");
    selectCategoryScope(f, ["UNKNOWN", "RECENT"]);
    await f.apply();
    assert.equal(requests.length, 2, "unrecognized scope searches only the native cards");
});

test("CSS background clips render matches beyond the native page and follow the period", async (t) => {
    const f = createFixture(t, {
        cards: 4,
        options: QUIET,
        url: "https://chzzk.naver.com/category/ETC/talk/clips",
        categoryPage(url) {
            const day = url.searchParams.get("filterType") === "WITHIN_ONE_DAY";
            const data = Array.from({ length: 5 }, (_, i) => ({
                clipUID: "clip" + i,
                clipTitle: "클립 " + i,
                ownerChannelId: channelId(i),
                ownerChannel: { channelName: "소유자 " + i },
                thumbnailImageUrl: "https://video-phinf.pstatic.net/clip-" + i + ".jpg",
                readCount: i === 4 && day ? 345 : 2300,
            }));
            return { content: { data, page: { next: null } } };
        },
    });
    for (const [i, card] of [...f.document.querySelectorAll("#grid .card")].entries()) {
        const link = card.querySelector("a.thumb");
        link.href = "/clips/clip" + i;
        link.innerHTML = `<div class="_container_example" style="background-image:url(https://video-phinf.pstatic.net/clip-${i}.jpg)">
          <div class="_wrapper_"><strong class="_title_example">클립 ${i}</strong>
          <span class="_information_native">소유자 ${i}</span>
          <span class="_information_native _-play_native"><svg></svg><span class="blind">재생 수</span>2,300</span></div></div>`;
        card.replaceChildren(link);
    }
    selectCategoryScope(f, ["WITHIN_ONE_DAY", "POPULAR"]);
    await f.apply();
    const panel = menu(f);
    panel.querySelector('[data-filter-kind="views"][data-filter-mode="max"]').click();
    panel.querySelector('[data-filter-kind="views"][data-filter-value="500"]').click();
    for (const period of ["WITHIN_ONE_DAY", "WITHIN_SEVEN_DAYS", "WITHIN_ONE_DAY"]) {
        selectCategoryScope(f, [period, "POPULAR"]);
        await f.apply();
        const injected = f.document.querySelector('#grid [data-bcgt-injected] a[href="/clips/clip4"]');
        if (period === "WITHIN_SEVEN_DAYS") {
            assert.equal(injected, null);
            continue;
        }
        assert.ok(injected);
        assert.equal(injected.querySelector("strong").textContent, "클립 4");
        assert.equal(injected.querySelector("._information_native").textContent, "소유자 4");
        assert.equal(injected.querySelector("._-play_native").textContent, "재생 수345");
        assert.ok(injected.querySelector("svg"));
        assert.match(injected.firstElementChild.style.backgroundImage, /clip-4\.jpg/);
        assert.equal(f.document.querySelectorAll("#grid [data-bcgt-injected]").length, 1);
        assert.equal(f.document.querySelector(".bcgt-status").textContent, "확인한 5개 중 1개");
    }
});

test("injected videos use the current view count, date and live badge with either native information layout", async (t) => {
    for (const withViews of [false, true]) {
        const data = Array.from({ length: 6 }, (_, i) => ({
            videoNo: 101 + i,
            videoTitle: "영상 " + i,
            videoType: i === 5 ? "UPLOAD" : "REPLAY",
            channel: { channelId: channelId(i), channelName: "채널 " + i },
            thumbnailImageUrl: "https://video-phinf.pstatic.net/video-" + i + ".jpg",
            duration: i === 5 ? null : 6789,
            readCount: i >= 4 ? 12030 : 3,
            livePv: i === 4 ? 191781 : i === 5 ? null : 2904,
            publishDate: i === 4 ? "2026-10-15 14:00:00" : i === 5 ? "" : "2026-10-17 20:56:00",
        }));
        const f = createFixture(t, {
            cards: 4,
            options: QUIET,
            url: "https://chzzk.naver.com/category/ETC/talk/videos",
            categoryPage: () => ({ content: { data, page: { next: null } } }),
        });
        for (const [i, card] of [...f.document.querySelectorAll("#grid .card")].entries()) {
            const cover = card.querySelector(".thumb");
            cover.href = card.querySelector("a.title").href = "/video/" + data[i].videoNo;
            cover.insertAdjacentHTML(
                "beforeend",
                '<div class="_badge_native"><em>다시보기</em><span>2.9천회 시청된 라이브</span></div><span class="_time_native">03:20:59</span><span class="blind">채널 0동영상 엔드로 이동</span>'
            );
            card.querySelector(".channel").innerHTML =
                '<span class="_ellipsis_native"><span class="_text_native">원본 이름</span></span><span class="blind">스트리머 채널로 이동</span>';
            if (!withViews) card.querySelector("._badge_native").replaceChildren();
            card.insertAdjacentHTML(
                "beforeend",
                `<div class="_information_native">${withViews ? '<span class="_item_native">조회수 3회</span>' : ""}<span class="_item_native">4분 전</span></div>`
            );
        }
        await f.apply();
        const panel = menu(f);
        panel.querySelector('[data-filter-kind="views"][data-filter-mode="min"]').click();
        panel.querySelector('[data-filter-kind="views"][data-filter-value="1000"]').click();
        await f.apply();
        const added = (id) =>
            f.document.querySelector(`#grid [data-bcgt-injected] a[href="/video/${id}"]`).closest("[data-bcgt-card]");
        assert.deepEqual(
            [...added(105).querySelectorAll("._item_native")].map((n) => n.textContent),
            ["조회수 12,030회", "26.10.15"]
        );
        assert.match(added(105).textContent, /19\.1만회 시청된 라이브/);
        assert.equal(added(105).querySelector("._badge_native em")?.textContent, "다시보기");
        assert.equal(added(105).querySelector("._ellipsis_native ._text_native")?.textContent, "채널 4");
        assert.match(added(105).querySelector(".channel .blind")?.textContent, /채널로 이동/);
        assert.equal(added(106).querySelector("._time_native"), null);
        assert.equal(added(105).querySelector(".thumb .blind").textContent, "채널 4동영상 엔드로 이동");
        assert.doesNotMatch(added(106).textContent, /다시보기|시청된 라이브|03:20:59|4분 전/);
        assert.equal(added(106).querySelector("._information_native").textContent, "조회수 12,030회");
        assert.match(f.document.querySelector("#card-0").textContent, /4분 전/);
    }
});

test("drops campaign search uses the selected drops endpoint and excludes other campaigns and non-drops", async (t) => {
    const requests = [];
    const f = createFixture(t, {
        cards: 4,
        options: QUIET,
        url: "https://chzzk.naver.com/category/GAME/A/lives#drops_17",
        categoryPage(url) {
            requests.push(url);
            const data = [null, 16, 17].map((dropsCampaignNo, i) => ({
                ...apiItem(10 + i, Date.now()),
                liveTitle: "일치",
                dropsCampaignNo,
            }));
            return { content: { data, page: { next: null } } };
        },
    });
    selectCategoryScope(f, ["DROPS", "LATEST"]);
    await f.apply();
    search(f, "일치");
    await new Promise((resolve) => f.window.setTimeout(resolve, 150));
    await f.apply();
    assert.ok(requests.length > 0);
    for (const url of requests) {
        assert.equal(url.pathname, "/service/v1/categories/GAME/A/drops-lives");
        assert.equal(url.searchParams.get("campaignNo"), "17");
        assert.equal(url.searchParams.get("sortType"), "LATEST");
    }
    const injected = [...f.document.querySelectorAll('#grid [data-bcgt-injected="1"]')];
    assert.deepEqual(
        injected.map((card) => card.getAttribute("data-bcgt-card-id")),
        [channelId(12)]
    );
});

test("refreshing the same live list retries an expired grade failure and preserves its filters", async (t) => {
    const id = channelId(0);
    const profiles = {};
    const f = createFixture(t, { cards: 3, options: QUIET, channelProfiles: profiles });
    await f.apply();
    search(f, "tag0");
    menu(f).querySelector('[data-streamer-grade="PRO"]').click();
    await f.apply();
    assert.deepEqual(f.gradeRequests, [id]);
    assert.deepEqual(f.visibleCardIds(), []);

    profiles[id] = { ...gradeProfiles()[channelId(2)], channelId: id };
    f.advance(300_001);
    await f.apply();
    assert.deepEqual(f.gradeRequests, [id]);
    f.window.dispatchEvent(new f.window.Event("cheese-spanner:live-list-refreshed"));
    await f.apply();
    assert.deepEqual(f.gradeRequests, [id, id]);
    assert.deepEqual(f.visibleCardIds(), ["card-0"]);
    assert.equal(searchInput(f).value, "tag0");
    assert.deepEqual(f.storedSession().routes[GLOBAL_KEY].streamerGrades, ["PRO"]);
});

test("latest list grades use the current channel badge and recheck reused cards", async (t) => {
    const f = createFixture(t, { cards: 4, options: QUIET, channelProfiles: gradeProfiles() });
    await f.apply();
    f.document.querySelector("#sort-row [aria-selected]").removeAttribute("aria-selected");
    f.document.querySelectorAll("#sort-row button")[1].setAttribute("aria-selected", "true");
    const mark = f.document.createElement("i");
    mark.className = "_mark_8bw0p_75 _is_partner_8bw0p_75";
    f.document.querySelector("#card-3 .channel").append(mark);
    menu(f).querySelector('[data-streamer-grade="PARTNER"]').click();
    await f.apply();
    assert.deepEqual(f.visibleCardIds().sort(), ["card-0", "card-3"]);
    mark.remove();
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-0"]);
    menu(f).querySelector('[data-streamer-grade="PARTNER"]').click();
    menu(f).querySelector('[data-streamer-grade="GENERAL"]').click();
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-3"]);
    mark.className = "_mark_8bw0p_75 _is_official_8bw0p_81";
    f.document.querySelector("#card-3 .channel").append(mark);
    await f.apply();
    assert.deepEqual(
        f.visibleCardIds(),
        [],
        "a current official mark overrides a cached subscription-based classification"
    );
});

test("current nickname renderer marks override subscription-based grades on reused list cards", async (t) => {
    const f = createFixture(t, { cards: 4, options: QUIET, channelProfiles: gradeProfiles() });
    await f.apply();
    f.document.querySelector("#sort-row [aria-selected]").removeAttribute("aria-selected");
    f.document.querySelectorAll("#sort-row button")[1].setAttribute("aria-selected", "true");
    const mark = f.document.createElement("i");
    mark.className = "_mark_1pcsq_81 _is_partner_1pcsq_81";
    f.document.querySelector("#card-3 .channel").append(mark);
    menu(f).querySelector('[data-streamer-grade="PARTNER"]').click();
    await f.apply();
    assert.deepEqual(f.visibleCardIds().sort(), ["card-0", "card-3"]);
    mark.className = "_mark_1pcsq_81 _is_challenger_1pcsq_84";
    await f.apply();
    assert.deepEqual(f.visibleCardIds(), ["card-0"]);
    menu(f).querySelector('[data-streamer-grade="CHALLENGER"]').click();
    await f.apply();
    assert.deepEqual(f.visibleCardIds().sort(), ["card-0", "card-1", "card-3"]);
});

function appliedRow(fixture) {
    return fixture.document.getElementById("cheese-spanner-category-filter-chips");
}

function chips(fixture) {
    const row = appliedRow(fixture);
    if (!row || row.hidden) return [];
    return Array.from(row.querySelectorAll(".bcgt-chip-body"), (chip) => chip.textContent);
}

function appliedLabel(fixture) {
    return appliedRow(fixture)?.querySelector(".bcgt-applied-label")?.textContent;
}

function searchInput(fixture) {
    return fixture.document.querySelector('#cheese-spanner-category-tools input[type="search"]');
}

function search(fixture, query) {
    const input = searchInput(fixture);
    input.value = query;
    input.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new fixture.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}

function menu(fixture) {
    const bar = fixture.document.getElementById("cheese-spanner-category-tools");
    if (bar.getAttribute("data-menu-open") !== "1") bar.querySelector(".bcgt-filter").click();
    return fixture.document.getElementById("cheese-spanner-category-filter-menu");
}

function viewersAtLeast(fixture, value) {
    const panel = menu(fixture);
    panel.querySelector('.bcgt-mode[data-filter-kind="views"][data-filter-mode="min"]').click();
    panel.querySelector(`.bcgt-quick[data-filter-kind="views"][data-filter-value="${value}"]`).click();
}

test("Escape restores the applied global search before Chrome can clear the search input", async (t) => {
    const fixture = createFixture(t, { options: QUIET });
    await fixture.apply();
    search(fixture, "talk");
    await fixture.apply();
    const input = searchInput(fixture);
    const bar = input.closest("[data-search-draft]");
    const cards = fixture.visibleCardIds();
    const saved = fixture.storedSession();
    input.value = "draft";
    input.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
    assert.equal(bar.dataset.searchDraft, "1");

    const escape = new fixture.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    input.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, true, "Chrome would otherwise clear a nonempty search input after keydown");
    assert.equal(input.value, "talk");
    assert.equal(bar.dataset.searchDraft, "0");
    assert.deepEqual(chips(fixture), ["“talk” 포함"]);
    assert.deepEqual(fixture.visibleCardIds(), cards);
    assert.deepEqual(fixture.storedSession(), saved);

    input.value = "조합";
    const composingEscape = new fixture.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        isComposing: true,
    });
    input.dispatchEvent(composingEscape);
    assert.equal(composingEscape.defaultPrevented, false);
    assert.equal(input.value, "조합", "Escape during IME composition belongs to the input method");
});

test("search words and the applied-condition row filter together and return after leaving the list", async (t) => {
    const fixture = createFixture(t, { options: QUIET });
    await fixture.apply();
    assert.deepEqual(chips(fixture), [], "no row before any condition");

    search(fixture, "리그 -Channel3");
    await fixture.apply();
    assert.deepEqual(fixture.visibleCardIds().sort(), ["card-0", "card-6", "card-9"]);
    assert.deepEqual(chips(fixture), ["“리그” 포함", "“Channel3” 빼기"]);
    assert.equal(appliedLabel(fixture), "적용 중");
    assert.match(appliedRow(fixture).querySelector(".bcgt-status").textContent, /^확인한 \d+개 중 3개$/);

    viewersAtLeast(fixture, 5000);
    await fixture.apply();
    assert.deepEqual(fixture.visibleCardIds(), ["card-0"]);
    assert.deepEqual(chips(fixture), ["시청자 5천명 이상", "“리그” 포함", "“Channel3” 빼기"]);
    assert.deepEqual(fixture.storedSession().routes[GLOBAL_KEY], {
        savedAt: fixture.storedSession().routes[GLOBAL_KEY].savedAt,
        query: "리그 -Channel3",
        filters: { views: { mode: "min", min: 5000, max: 0 } },
    });

    await fixture.navigate("https://chzzk.naver.com/live/00000000000000000000000000000001");
    assert.equal(appliedRow(fixture), null, "leaving the list removes the row");
    assert.ok(fixture.storedSession().routes[GLOBAL_KEY], "leaving does not erase the tab record");

    await fixture.navigate("https://chzzk.naver.com/lives");
    await fixture.apply();
    assert.equal(searchInput(fixture).value, "리그 -Channel3");
    assert.deepEqual(fixture.visibleCardIds(), ["card-0"]);
    assert.equal(appliedLabel(fixture), "이어서 적용 중");
    assert.equal(
        fixture.document.querySelector("#cheese-spanner-category-tools .bcgt-filter-label").textContent,
        "필터 1"
    );

    const viewersChip = appliedRow(fixture).querySelector('[data-remove-kind="views"]');
    assert.equal(viewersChip.getAttribute("aria-label"), "시청자 5천명 이상 해제");
    viewersChip.click();
    await fixture.apply();
    assert.equal(appliedLabel(fixture), "적용 중", "the first change ends the restored state");
    assert.deepEqual(fixture.visibleCardIds().sort(), ["card-0", "card-6", "card-9"]);
    assert.deepEqual(fixture.storedSession().routes[GLOBAL_KEY].filters, {});

    // 단어 칩 해제는 Enter 없이 바로 적용한다.
    appliedRow(fixture).querySelector('[data-remove-term="1"]').click();
    assert.equal(searchInput(fixture).value, "리그");
    await fixture.apply();
    assert.deepEqual(fixture.visibleCardIds().sort(), ["card-0", "card-3", "card-6", "card-9"]);
});

test("a reloaded tab restores its list conditions while other list addresses keep their own", async (t) => {
    const first = createFixture(t, { options: QUIET });
    await first.apply();
    search(first, "리그");
    viewersAtLeast(first, 5000);
    await first.apply();
    const stored = JSON.stringify(first.storedSession());

    const reloaded = createFixture(t, { options: QUIET, session: stored });
    await reloaded.apply();
    assert.equal(searchInput(reloaded).value, "리그");
    assert.deepEqual(reloaded.visibleCardIds(), ["card-0"]);
    assert.equal(appliedLabel(reloaded), "이어서 적용 중");

    await reloaded.navigate("https://chzzk.naver.com/category/GAME/League_of_Legends/lives");
    await reloaded.apply();
    assert.equal(searchInput(reloaded).value, "", "another list does not inherit the conditions");
    assert.deepEqual(chips(reloaded), []);
    search(reloaded, "Title");
    // 카테고리 목록은 Enter 없이 입력 0.12초 뒤에 적용한다.
    await new Promise((resolve) => reloaded.window.setTimeout(resolve, 200));
    await reloaded.apply();
    assert.deepEqual(Object.keys(reloaded.storedSession().routes).sort(), ["GAME/League_of_Legends/lives", GLOBAL_KEY]);

    await reloaded.navigate("https://chzzk.naver.com/lives");
    await reloaded.apply();
    assert.equal(searchInput(reloaded).value, "리그");
    assert.deepEqual(chips(reloaded), ["시청자 5천명 이상", "“리그” 포함"]);
});

test("automatic resets keep the tab record and clear-all removes it without touching exclusions", async (t) => {
    const fixture = createFixture(t, { options: QUIET });
    await fixture.apply();
    fixture.hooks.exclude([fixture.categoryKey("GAME", "League_of_Legends")]);
    search(fixture, "Title");
    viewersAtLeast(fixture, 5000);
    await fixture.apply();
    assert.deepEqual(fixture.visibleCardIds(), [], "card-0 is excluded by category and the rest by viewers");

    fixture.hooks.ready({ ...QUIET, categoryToolsEnabled: false, categoryToolsExclusionsEnabled: true });
    assert.equal(appliedRow(fixture), null);
    assert.ok(fixture.storedSession().routes[GLOBAL_KEY], "turning the feature off does not erase the record");
    fixture.hooks.ready({ ...QUIET, categoryToolsEnabled: true, categoryToolsExclusionsEnabled: true });
    await fixture.apply();
    assert.deepEqual(chips(fixture), ["시청자 5천명 이상", "“Title” 포함"], "turning it back on restores the record");

    appliedRow(fixture).querySelector(".bcgt-applied-clear").click();
    await fixture.apply();
    assert.equal(searchInput(fixture).value, "");
    assert.equal(appliedRow(fixture).hidden, true);
    assert.equal(fixture.storedSession().routes[GLOBAL_KEY], undefined);
    assert.deepEqual(
        fixture.visibleCardIds().sort(),
        ["card-1", "card-10", "card-11", "card-2", "card-4", "card-5", "card-7", "card-8"],
        "category exclusions stay after clearing every condition"
    );
});

test("damaged tab records are ignored and blocked tab storage keeps filters working from memory", async (t) => {
    const damaged = createFixture(t, { options: QUIET, session: "{not json" });
    await damaged.apply();
    assert.deepEqual(chips(damaged), []);
    search(damaged, "Title1");
    await damaged.apply();
    assert.equal(damaged.storedSession().version, 1);
    assert.equal(damaged.storedSession().routes[GLOBAL_KEY].query, "Title1");

    const blocked = createFixture(t, { options: QUIET, blockSessionStorage: true });
    await blocked.apply();
    search(blocked, "Title1");
    viewersAtLeast(blocked, 5000);
    await blocked.apply();
    assert.deepEqual(blocked.visibleCardIds(), [], "Title1x cards have fewer than 5,000 viewers");
    assert.deepEqual(chips(blocked), ["시청자 5천명 이상", "“Title1” 포함"]);
});

test("filter menu modes show matching inputs and reset keeps keyboard focus inside the menu", async (t) => {
    const fixture = createFixture(t, { options: QUIET });
    await fixture.apply();
    const panel = menu(fixture);
    const views = panel.querySelector('[data-filter-group="views"]');
    const pressedMode = () => views.querySelector('.bcgt-mode[aria-pressed="true"]').getAttribute("data-filter-mode");
    const single = views.querySelector('[data-filter-body="single"]');
    const range = views.querySelector('[data-filter-body="range"]');
    assert.equal(views.querySelector(".bcgt-filter-title").textContent, "시청자 수");
    assert.equal(pressedMode(), "none");
    assert.equal(single.hidden, true);
    assert.equal(range.hidden, true);

    views.querySelector('.bcgt-mode[data-filter-mode="max"]').click();
    assert.equal(pressedMode(), "max");
    assert.equal(single.hidden, false);
    assert.equal(views.querySelector('[data-filter-suffix="views"]').textContent, "명 이하");
    assert.deepEqual(
        Array.from(views.querySelectorAll(".bcgt-quick"), (button) => button.textContent),
        ["100명", "500명", "1천명", "3천명", "5천명", "1만명"]
    );
    assert.equal(
        fixture.document.querySelector(".bcgt-filter-label").textContent,
        "필터",
        "a mode alone is no condition"
    );

    const value = views.querySelector('[data-filter-value-input="views"]');
    value.value = "2천";
    value.dispatchEvent(new fixture.window.Event("input", { bubbles: true }));
    assert.equal(fixture.document.querySelector(".bcgt-filter-label").textContent, "필터 1");
    assert.deepEqual(chips(fixture), ["시청자 2천명 이하"]);

    views.querySelector('.bcgt-mode[data-filter-mode="range"]').click();
    assert.equal(range.hidden, false);
    assert.equal(single.hidden, true);
    assert.equal(views.querySelector('[data-filter-min-input="views"]').value, "");
    assert.equal(views.querySelector('[data-filter-max-input="views"]').value, "2,000");

    views.querySelector('.bcgt-mode[data-filter-mode="min"]').click();
    assert.equal(value.value, "2천", "the typed text stays while the value is the same");

    const reset = panel.querySelector("[data-filter-reset]");
    reset.focus();
    reset.click();
    assert.equal(reset.disabled, true);
    assert.ok(fixture.document.activeElement.classList.contains("bcgt-mode"), "focus moves to the first mode button");
    fixture.document.activeElement.dispatchEvent(
        new fixture.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    );
    assert.equal(panel.getAttribute("data-open"), "0");
    assert.equal(
        fixture.document.activeElement,
        fixture.document.querySelector("#cheese-spanner-category-tools .bcgt-filter")
    );
});

test("the applied-condition row and the exclusion row keep their places without moving each other", async (t) => {
    for (const tabLine of [true, false]) {
        const fixture = createFixture(t, { options: QUIET, tabLine });
        await fixture.apply();
        fixture.hooks.exclude([fixture.categoryKey("GAME", "VALORANT")]);
        search(fixture, "Title");
        await fixture.apply();
        await fixture.apply();
        const row = appliedRow(fixture);
        const summary = fixture.document.getElementById("cheese-spanner-category-exclusions");
        assert.ok(row && !row.hidden && summary, `both rows are mounted (tab line: ${tabLine})`);

        const records = [];
        const observer = new fixture.window.MutationObserver((list) => records.push(...list));
        observer.observe(fixture.document.body, { childList: true, subtree: true });
        await fixture.apply();
        records.push(...observer.takeRecords());
        observer.disconnect();
        const moved = records.filter((record) =>
            [...record.removedNodes].some((node) => node === row || node === summary)
        );
        assert.equal(moved.length, 0, `a steady apply moves neither row (tab line: ${tabLine})`);
    }
});

test("the search hint floats outside the clipped tool row and only while the search box has focus", async (t) => {
    const fixture = createFixture(t, { options: QUIET });
    await fixture.apply();
    const input = searchInput(fixture);
    const hint = fixture.document.getElementById("cheese-spanner-category-search-hint");
    assert.ok(hint, "the hint exists so aria-describedby resolves");
    assert.equal(input.getAttribute("aria-describedby"), hint.id);
    assert.equal(hint.parentElement, fixture.document.body, "it is not inside a site row that can clip it");
    assert.equal(hint.getAttribute("data-open"), "0");
    input.focus();
    assert.equal(hint.getAttribute("data-open"), "1");
    assert.equal(hint.textContent, "띄어쓰기: 모두 포함, -단어: 제외(Enter 적용).");
    input.blur();
    assert.equal(hint.getAttribute("data-open"), "0");

    await fixture.navigate("https://chzzk.naver.com/category/GAME/League_of_Legends/lives");
    await fixture.apply();
    const categoryHint = fixture.document.getElementById("cheese-spanner-category-search-hint");
    assert.equal(categoryHint.textContent, "띄어쓰기: 모두 포함, -단어: 제외.", "category lists apply as you type");
});

test("returning through the back-forward cache marks the remaining conditions as carried over", async (t) => {
    const fixture = createFixture(t, { options: QUIET });
    await fixture.apply();
    search(fixture, "Title");
    await fixture.apply();
    assert.equal(appliedLabel(fixture), "적용 중");
    const pageshow = new fixture.window.Event("pageshow");
    Object.defineProperty(pageshow, "persisted", { value: true });
    fixture.window.dispatchEvent(pageshow);
    assert.equal(appliedLabel(fixture), "이어서 적용 중");

    const fresh = new fixture.window.Event("pageshow");
    Object.defineProperty(fresh, "persisted", { value: false });
    searchInput(fixture).value = "Title2";
    search(fixture, "Title2");
    fixture.window.dispatchEvent(fresh);
    assert.equal(appliedLabel(fixture), "적용 중", "a normal page show does not relabel");
});
