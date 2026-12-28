const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const {
    createFakeChrome,
    dispatchTrusted,
    evalRepoScript,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const channel = "a".repeat(32);
const key = "chatToolsCollectionBadges";
const subscription = "https://nng-phinf.pstatic.net/glive/subscription/badge/" + channel + "/1/6_1792229190640.png";
const award = {
    badgeId: "award1",
    type: "CHANNEL_ACHIEVEMENT",
    imageUrl: "https://nng-phinf.pstatic.net/award.png",
    title: "대회 우승",
};

function fixture(t, { sync, local, fetchList } = {}) {
    const dom = new JSDOM(
        '<aside id="aside-chatting"><header class="chat-header"><h2>채팅</h2><button aria-label="더보기">⋮</button></header><div role="log"></div></aside>',
        {
            url: "https://chzzk.naver.com/live/" + channel + "/chat",
            runScripts: "outside-only",
            pretendToBeVisual: true,
        }
    );
    const { window } = dom;
    const doc = window.document;
    const chrome = createFakeChrome({ sync, local });
    window.chrome = chrome;
    const calls = [];
    window.fetch = async (url, init) => {
        calls.push({ url, init });
        if (fetchList) return fetchList(url, init);
        const content = url.includes("/badges/assets")
            ? {
                  totalPages: 1,
                  data: [award, { ...award, badgeId: "unsafe", imageUrl: "https://example.com/award.png" }],
              }
            : {
                  subscriptionTierInfoList: [
                      {
                          tier: 1,
                          subscriptionBadgeList: [
                              { tier: 1, month: 6, imageUrl: subscription },
                              { tier: 1, month: 2, imageUrl: "https://ssl.pstatic.net/static/nng/glive/icon/1m.png" },
                              { tier: 1, month: 6, imageUrl: subscription.replace(channel, "b".repeat(32)) },
                          ],
                      },
                  ],
              };
        return { ok: true, status: 200, json: async () => ({ code: 200, content }) };
    };
    for (const file of [
        "shared/settings.js",
        "shared/data.js",
        "content.js",
        "shared/uiTheme.js",
        "features/chatTools/badgeSettings.js",
        "features/chatTools/badges.js",
        "features/chatTools/parser.js",
        "features/chatTools/panel.js",
    ])
        evalRepoScript(dom, file);
    const query = (selector) => doc.querySelector(selector);
    const ns = window.CheeseSpanner.chatTools;
    const read = [];
    const panel = ns.createPanel({ onRead: (ids) => read.push(...ids), onRequestSync: () => {} });
    panel.installStyles();
    panel.mount(query('[role="log"]'));
    query(".bcct-moderator-trigger").click();
    const click = (el) => dispatchTrusted(el, new window.MouseEvent("click", { bubbles: true }));
    const gear = query(".bcct-moderator-box__settings");
    const checkbox = (id) => query('input[value="' + id + '"]');
    t.after(() => {
        panel.remove();
        window.close();
    });
    return {
        window,
        doc,
        gear,
        panel,
        calls,
        read,
        click,
        checkbox,
        ns,
        query,
        state: chrome.testState,
        async open() {
            click(gear);
            await waitForCondition(() => checkbox("manager")?.disabled === false);
        },
        change(id, checked) {
            const box = checkbox(id);
            if (box.checked !== checked) click(box);
            assert.equal(box.checked, checked);
        },
    };
}

test("badge settings load public catalogs on demand, search locally, and save only trusted choices", async (t) => {
    const f = fixture(t);
    const settings = f.window.CheeseSpannerSettings;
    const common = f.ns.badges.common;
    assert.equal(settings.normalizeChatBadges(common.map((x) => x.id).join(",")), common.map((x) => x.id).join(","));
    assert.ok(common.length >= 56);
    assert.equal(f.calls.length, 0);
    f.gear.click();
    assert.equal(f.query(".bcct-badges"), null);
    await f.open();
    await waitForCondition(() => f.checkbox("award-award1") && f.checkbox("sub1-6"));
    assert.equal(f.checkbox("award-unsafe"), null);
    assert.ok(f.checkbox("sub1-2"));
    const sharedIcon = "https://ssl.pstatic.net/static/nng/glive/icon/1m.png";
    const picks = f.ns.badges.targets("sub1-2");
    assert.equal(picks.matches(sharedIcon), false);
    assert.equal(picks.matches(sharedIcon, { tier: 1, months: 2 }), true);
    assert.equal(picks.matches(sharedIcon, { tier: 1, months: 1 }), false);
    assert.equal(picks.matches(sharedIcon, { tier: 2, months: 2 }), false);
    assert.equal(f.calls.length, 2);
    for (const call of f.calls) {
        assert.equal(call.init.credentials, "omit");
        assert.equal(new URL(call.url).origin, "https://api.chzzk.naver.com");
    }
    assert.equal(f.doc.querySelectorAll("input:checked").length, 4);
    const search = f.query("input[type=search]");
    search.value = "주간 후원";
    search.dispatchEvent(new f.window.Event("input"));
    assert.equal(f.doc.querySelectorAll(".bcct-badges__row:not([hidden])").length, 3);
    f.checkbox("rank2").click();
    f.change("rank1", true);
    const save = f.query(".bcct-badges__save");
    save.click();
    assert.deepEqual(f.state.runtimeMessages, []);
    f.click(save);
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.equal(f.state.sync[key], settings.DEFAULT_OPTIONS[key] + ",rank1");
    assert.equal(f.state.runtimeMessages[0].expected[key].absent, true);
    assert.equal(f.doc.activeElement, f.gear);
    await f.open();
    assert.equal(f.checkbox("rank1").checked, true);
    assert.equal(f.calls.length, 2, "reopening reuses the catalogs");
    f.change("rank1", false);
    f.query("input[type=search]").dispatchEvent(
        new f.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    assert.equal(f.query(".bcct-badges"), null);
    assert.equal(f.state.runtimeMessages.length, 1);
    assert.equal(f.query(".bcct-moderator-box").dataset.open, "1");
});

test("badge categories fold independently, reveal matches and retain their checks across reopening", async (t) => {
    const f = fixture(t);
    await f.open();
    await waitForCondition(() => f.checkbox("award-award1") && f.checkbox("sub1-6"));
    const group = (id) => f.checkbox(id).closest(".bcct-badges__group");
    const toggle = (id) => group(id).querySelector("button");
    function assertOpen(id, open) {
        const control = toggle(id);
        const items = f.doc.getElementById(control.getAttribute("aria-controls"));
        assert.ok(items.contains(f.checkbox(id)));
        assert.equal(control.getAttribute("aria-expanded"), String(open));
        assert.equal(items.hidden, !open);
    }
    const search = f.query("input[type=search]");
    function filter(value) {
        search.value = value;
        search.dispatchEvent(new f.window.Event("input"));
    }
    assertOpen("manager", true);
    f.click(toggle("manager"));
    assertOpen("partner", false);
    assert.match(toggle("manager").textContent, /4개 선택/);
    assertOpen("rank1", true);
    f.change("sub1-6", true);
    f.click(toggle("sub1-6"));
    assertOpen("sub1-6", false);
    assertOpen("sub1", true);
    filter("파트너");
    assertOpen("partner", true);
    assert.equal(group("partner").hidden, false);
    assert.equal(group("rank1").hidden, true);
    f.click(toggle("partner"));
    assertOpen("partner", false);
    filter("운영자");
    assertOpen("manager", true);
    filter("");
    assertOpen("manager", false);
    const chosen = f.query(".bcct-badges__chosen");
    f.click(chosen);
    assertOpen("sub1-6", true);
    f.click(chosen);
    assertOpen("sub1-6", false);
    assert.deepEqual(f.state.runtimeMessages, []);
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.equal(f.state.sync[key], f.window.CheeseSpannerSettings.DEFAULT_OPTIONS[key] + ",sub1-6");
    await f.open();
    await waitForCondition(() => f.checkbox("sub1-6")?.checked);
    assertOpen("manager", false);
    assertOpen("sub1-6", false);
    f.click(toggle("manager"));
    assertOpen("manager", true);
    assert.equal(f.checkbox("partner").checked, true);
    assert.equal(f.calls.length, 2);
});

test("category actions apply to matching badges only, including folded and asynchronously loaded groups", async (t) => {
    const f = fixture(t);
    await f.open();
    await waitForCondition(() => f.checkbox("award-award1") && f.checkbox("sub1-6"));
    const group = (id) => f.checkbox(id).closest(".bcct-badges__group");
    const select = (id) => group(id).querySelector(".bcct-badges__select");
    const clear = (id) => group(id).querySelector(".bcct-badges__clear");
    const checked = (id) => group(id).querySelectorAll("input:checked").length;
    const filter = (value) => {
        const search = f.query("input[type=search]");
        search.value = value;
        search.dispatchEvent(new f.window.Event("input"));
    };
    const toggle = group("manager").querySelector(".bcct-badges__toggle");
    f.click(toggle);
    select("manager").click();
    assert.equal(checked("manager"), 4, "synthetic clicks cannot change the draft");
    assert.equal(clear("manager").disabled, false);
    f.click(clear("manager"));
    assert.equal(checked("manager"), 0);
    assert.equal(clear("manager").disabled, true);
    f.click(select("manager"));
    assert.equal(checked("manager"), 6);
    assert.equal(select("manager").disabled, true);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(checked("rank1"), 0);
    f.click(select("sub1-6"));
    assert.equal(checked("sub1-6"), 2);
    assert.equal(checked("sub1"), 0);
    f.click(select("award-award1"));
    assert.equal(checked("award-award1"), 1);
    filter("주간 후원");
    assert.equal(select("rank1").textContent, "결과 선택");
    f.click(select("rank1"));
    assert.equal(checked("rank1"), 3);
    filter("2위");
    f.click(clear("rank2"));
    assert.equal(checked("rank1"), 2);
    assert.equal(f.checkbox("rank2").checked, false);
    filter("");
    f.click(f.query(".bcct-badges__chosen"));
    f.click(clear("manager"));
    assert.equal(group("manager").hidden, true);
    assert.equal(f.doc.activeElement, f.query(".bcct-badges__chosen"));
    assert.deepEqual(f.state.runtimeMessages, []);
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.deepEqual(f.state.sync[key].split(",").sort(), ["award-award1", "rank1", "rank3", "sub1-2", "sub1-6"]);
});

test("a narrow badge editor wraps the action pair without splitting the heading and selection count", async (t) => {
    const f = fixture(t);
    await f.open();
    const style = (el) => f.window.getComputedStyle(el);
    const box = f.query(".bcct-moderator-box");
    const header = f.checkbox("rank1").closest("section").querySelector(".bcct-badges__group-head");
    const toggle = header.querySelector(".bcct-badges__toggle");
    const select = header.querySelector(".bcct-badges__select");
    const clear = header.querySelector(".bcct-badges__clear");
    f.click(select);
    assert.equal(toggle.querySelector(".bcct-badges__count").hidden, false);
    assert.equal(style(header).flexWrap, "wrap");
    assert.equal(style(toggle.closest("h3")).flexShrink, "0");
    assert.equal(style(toggle).flexWrap, "nowrap");
    assert.equal(select.parentElement, clear.parentElement);
    assert.equal(style(select.parentElement).flexWrap, "nowrap");
    assert.match(style(box).getPropertyValue("container"), /\/ size$/);
    assert.equal(style(f.query(".bcct-badges__list")).overflow, "auto");
    assert.equal(style(f.query(".bcct-badges__footer")).flexShrink, "0");
    f.click(f.gear);
    assert.doesNotMatch(style(box).getPropertyValue("container"), /\/ size$/);
});

test("the badge editor back button restores the panel and label without saving a draft", async (t) => {
    const f = fixture(t);
    const title = f.gear.getAttribute("aria-label");
    await f.open();
    assert.equal(f.gear.getAttribute("aria-label"), "모아보기로 돌아가기");
    assert.equal(f.query(".bcct-moderator-box__title").textContent, title);
    f.change("manager", false);
    assert.equal(f.query(".bcct-badges__total").textContent, "3");
    f.click(f.gear);
    assert.equal(f.query(".bcct-badges"), null);
    assert.equal(f.gear.getAttribute("aria-label"), title);
    assert.equal(f.query(".bcct-moderator-box").dataset.open, "1");
    assert.equal(f.doc.activeElement, f.gear);
    assert.deepEqual(f.state.runtimeMessages, []);
    await f.open();
    assert.equal(f.checkbox("manager").checked, true);
});

test("badge settings handle concurrent edits, preserve an unavailable choice, and never mark covered chats as read", async (t) => {
    const f = fixture(t, {
        sync: { [key]: "partner,award-missing" },
        fetchList: async () => {
            throw new Error("offline");
        },
    });
    await f.open();
    await waitForCondition(() => f.checkbox("award-missing")?.checked);
    assert.ok(f.query(".bcct-badges__list").textContent.includes("조회 실패"));
    f.panel.render([{ id: "id", recordId: 1, role: "partner", author: "작성자", text: "메시지", unread: true }]);
    assert.equal(f.query(".bcct-moderator-trigger").dataset.unread, "1");
    assert.deepEqual(f.read, []);
    f.change("sub1", true);
    f.state.sync[key] = "manager,award-new";
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => f.query(".bcct-badges__status")?.textContent.includes("다른 창"));
    assert.equal(f.query(".bcct-badges__save").textContent, "다시 불러오기");
    assert.equal(f.state.sync[key], "manager,award-new");
    assert.equal(f.checkbox("sub1").checked, true);
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => f.checkbox("manager").checked && !f.checkbox("manager").disabled);
    assert.equal(f.query(".bcct-badges__save").textContent, "저장");
    assert.equal(f.checkbox("sub1").checked, false);
    assert.equal(f.checkbox("award-new").checked, true);
    f.change("award-new", false);
    f.change("manager", false);
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.equal(f.state.sync[key], "");
});

test("clearing unavailable awards and tier badges disables their own rule and preserves the other picks", async (t) => {
    const f = fixture(t, {
        sync: { [key]: "manager,award-a,award-b,auto-awards,sub1-6,sub1-12,auto-tier1,auto-tier2" },
        fetchList: async () => {
            throw new Error("offline");
        },
    });
    await f.open();
    await waitForCondition(() => f.checkbox("award-a") && f.checkbox("sub1-12"));
    f.change("award-a", false);
    f.change("sub1-12", false);
    assert.ok(f.checkbox("award-b").checked);
    assert.ok(f.checkbox("sub1-6").checked);
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.deepEqual(f.state.sync[key].split(",").sort(), ["auto-tier2", "award-b", "manager", "sub1-6"]);
    const picks = f.ns.badges.targets(f.state.sync[key]);
    assert.equal(picks.matchesAward("a"), false);
    assert.equal(picks.matchesAward("b"), true);
    assert.equal(picks.matches(subscription.replace("/6_", "/12_"), { tier: 1 }), false);
    assert.equal(picks.matches(subscription, { tier: 1 }), true);
});

test("a compact rule can be cleared even if the catalog is unavailable and no individual IDs remain", async (t) => {
    const f = fixture(t, {
        sync: { [key]: "auto-awards" },
        fetchList: async () => {
            throw new Error("offline");
        },
    });
    await f.open();
    const section = f.query('[aria-label="스트리머 업적 추가 배지 자동 선택"]').closest("section");
    const clear = section.querySelector(".bcct-badges__clear");
    await waitForCondition(() => !section.hidden && !clear.hidden && !clear.disabled);
    assert.equal(f.query(".bcct-badges__total").textContent, "자동");
    f.click(f.query(".bcct-badges__chosen"));
    assert.equal(section.hidden, false);
    assert.equal(f.query(".bcct-badges__empty").hidden, true);
    f.click(clear);
    assert.equal(f.query(".bcct-badges__total").textContent, "0");
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.equal(f.state.sync[key], "");
});

test("a filtered opt-out from an automatic category keeps the items outside the search", async (t) => {
    const f = fixture(t, { sync: { [key]: "auto-roles" } });
    await f.open();
    const search = f.query("input[type=search]");
    search.value = "운영자";
    search.dispatchEvent(new f.window.Event("input"));
    f.click(f.checkbox("manager").closest("section").querySelector(".bcct-badges__clear"));
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.deepEqual(f.state.sync[key].split(",").sort(), ["broadcaster", "challenger", "official", "partner"]);
});

test("large automatic categories stay compact when saving an unrelated change or opting in", async (t) => {
    const ids = Array.from(
        { length: 128 },
        (_, i) => "img.badge.anniversary_chzzk_celebration_event_" + i + "_season_2027.png"
    );
    assert.ok(ids.join(",").length > 7500);
    const f = fixture(t, { sync: { [key]: "auto-other" }, local: { "cheese-spanner:chat-badge-catalog:v1": ids } });
    await f.open();
    await waitForCondition(() => f.checkbox(ids.at(-1))?.checked);
    f.change("manager", true);
    assert.equal(f.query(".bcct-badges__total").textContent, "129");
    f.click(f.query(".bcct-badges__save"));
    assert.equal(f.query(".bcct-badges__status")?.textContent || "", "");
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.equal(f.state.sync[key], "manager,auto-other");
    await f.open();
    await waitForCondition(() => f.checkbox(ids.at(-1))?.checked);
    const group = f.checkbox(ids[0]).closest("section");
    f.click(group.querySelector(".bcct-badges__clear"));
    f.click(group.querySelector(".bcct-badges__select"));
    f.click(group.querySelector(".bcct-badges__auto"));
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.equal(f.state.sync[key], "manager,auto-other");
});

test("an open editor follows valid local catalog changes without losing its draft or watching after close", async (t) => {
    const catalog = "cheese-spanner:chat-badge-catalog:v1";
    const f = fixture(t, { sync: { [key]: "auto-cheat" } });
    const listeners = f.state.storageChangeListeners;
    const before = listeners.length;
    const emit = (value, area = "local") => {
        for (const listener of [...listeners]) listener({ [catalog]: { newValue: value } }, area);
    };
    await f.open();
    await waitForCondition(() => f.checkbox("award-award1"));
    f.change("partner", true);
    const id = "img.badge.cheatkey_42m.png";
    emit([id], "sync");
    emit([id, "https://example.org/no.png"]);
    assert.equal(f.checkbox(id), null);
    emit([id]);
    await waitForCondition(() => f.checkbox(id)?.checked);
    emit([id, id]);
    assert.equal(f.doc.querySelectorAll('input[value="' + id + '"]').length, 1);
    assert.ok(f.checkbox("partner").checked);
    f.click(f.gear);
    assert.equal(listeners.length, before);
    assert.deepEqual(f.state.runtimeMessages, []);
});

test("an initial catalog read cannot undo a newer notification or drop the user's current selection", async (t) => {
    const catalog = "cheese-spanner:chat-badge-catalog:v1";
    const f = fixture(t);
    let answer;
    f.window.chrome.storage.local.get = (_keys, callback) => {
        answer = callback;
    };
    await f.open();
    const current = "img.icon.current.png";
    const emit = (ids) => {
        for (const listener of f.state.storageChangeListeners) listener({ [catalog]: { newValue: ids } }, "local");
    };
    emit([current]);
    f.change(current, true);
    answer({ [catalog]: ["img.icon.outdated.png"] });
    await waitForCondition(() => f.query(".bcct-badges__list").lastElementChild.hidden);
    assert.equal(f.checkbox("img.icon.outdated.png"), null);
    emit(["img.icon.replacement.png"]);
    assert.ok(f.checkbox(current).checked);
    assert.ok(f.checkbox("img.icon.replacement.png"));
    emit([]);
    assert.ok(f.checkbox(current).checked);
    assert.equal(f.checkbox("img.icon.replacement.png"), null);
});

test("private browsing explains unavailable saving and never submits a draft or observes the shared catalog", async (t) => {
    const f = fixture(t);
    f.window.chrome.extension = { inIncognitoContext: true };
    const before = f.state.storageChangeListeners.length;
    await f.open();
    assert.equal(f.state.storageChangeListeners.length, before);
    assert.match(f.query(".bcct-badges__status").textContent, /시크릿.*일반 창/);
    const save = f.query(".bcct-badges__save");
    assert.equal(save.disabled, true);
    f.change("manager", false);
    f.click(save);
    assert.deepEqual(f.state.runtimeMessages, []);
    assert.deepEqual(f.state.sync, {});
});

test("discovered badge images are classified by exact CDN paths with no author, query, or external address", (t) => {
    const { ns } = fixture(t);
    const { assetId, assetInfo, targets } = ns.badges;
    const cdn = "https://ssl.pstatic.net/static/nng/glive/";
    const future = cdn + "badge/cheatkey_42m.png";
    assert.equal(assetId(future + "?type=f40_40"), "img.badge.cheatkey_42m.png");
    assert.equal(assetInfo(assetId(future)).group, "치트키");
    assert.equal(assetInfo(assetId(cdn + "badge/gift_sub_2000.png")).group, "구독·선물");
    const special = cdn + "icon/" + encodeURIComponent("기념_배지") + ".webp";
    assert.equal(assetInfo(assetId(special)).group, "기타 배지");
    assert.equal(assetInfo(assetId(special)).label, "기념 배지");
    for (const path of [
        "icon/owner.png",
        "icon/manager.png",
        "badge/cheatkey_12m.png",
        "icon/1m.png",
        "emoji/heart.png",
        "badge/sub/fake.png",
        "icon/%2fthing.png",
        "icon/hidden.svg",
        "badge.other.png",
        "badge/" + channel + ".png",
    ])
        assert.equal(assetId(cdn + path), "", path);
    assert.equal(assetId(future.replace("ssl.pstatic.net", "ssl.pstatic.net.example.org")), "");
    assert.equal(targets("auto-cheat").matches(future), false, "DOM alone cannot confirm a dynamically learned badge");
    assert.equal(targets("auto-cheat").matches(future, {}), true);
    assert.equal(targets("auto-other").matches(future, {}), false);
    assert.equal(targets("auto-other").matches(special, {}), true);
    assert.equal(targets("auto-awards").matchesAward("future_award"), true);
    assert.equal(targets("auto-awards").matchesAward("none"), false);
    assert.equal(targets("auto-tier1").matches(subscription, { tier: 1 }), true);
    assert.equal(targets("auto-tier2").matches(subscription, { tier: 1 }), false);
});

test("auto-selection is opt-in, updates the open editor and stops on an individual opt-out", async (t) => {
    const catalog = "cheese-spanner:chat-badge-catalog:v1";
    const f = fixture(t, { local: { [catalog]: ["img.icon.기념_배지.png"] } });
    f.window.navigator.locks = { request: (_key, _opts, fn) => fn() };
    await f.open();
    await waitForCondition(() => f.checkbox("img.icon.기념_배지.png"));
    const other = f.checkbox("img.icon.기념_배지.png");
    assert.equal(other.checked, false);
    assert.equal(other.closest("section").querySelector("h3").textContent.includes("기타 배지"), true);
    const group = f.checkbox("cheat1").closest("section");
    const auto = group.querySelector(".bcct-badges__auto");
    assert.equal(auto.hidden, true);
    f.click(group.querySelector(".bcct-badges__select"));
    assert.equal(auto.hidden, false);
    auto.click();
    assert.equal(auto.getAttribute("aria-pressed"), "false");
    f.click(auto);
    f.ns.badges.remember(["img.badge.cheatkey_42m.png", "img.badge.cheatkey_42m.png", "img.icon.event_27.png"]);
    await waitForCondition(() => f.state.local[catalog].length === 3);
    assert.equal(f.checkbox("img.badge.cheatkey_42m.png").checked, true);
    assert.equal(f.checkbox("img.icon.event_27.png").checked, false);
    assert.equal(f.query(".bcct-badges").textContent.includes("NEW"), false);
    assert.deepEqual(f.state.runtimeMessages, []);
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.ok(f.state.sync[key].split(",").includes("auto-cheat"));
    assert.ok(!f.state.sync[key].includes("event_27"));
    await f.open();
    await waitForCondition(() => f.checkbox("img.badge.cheatkey_42m.png")?.checked);
    f.change("cheat1", false);
    f.ns.badges.remember(["img.badge.cheatkey_48m.png"]);
    await waitForCondition(() => f.checkbox("img.badge.cheatkey_48m.png"));
    assert.equal(f.checkbox("img.badge.cheatkey_48m.png").checked, false);
    assert.equal(f.checkbox("img.badge.cheatkey_42m.png").checked, true);
    f.click(f.query(".bcct-badges__save"));
    await waitForCondition(() => !f.query(".bcct-badges"));
    assert.ok(!f.state.sync[key].includes("auto-cheat"));
    assert.ok(f.state.sync[key].includes("img.badge.cheatkey_42m.png"));
});

test("an empty other group can opt in ahead of discovery without sharing a private window catalog", async (t) => {
    const keyLocal = "cheese-spanner:chat-badge-catalog:v1";
    const prior = ["img.badge.normal_profile.png"];
    const f = fixture(t, { local: { [keyLocal]: prior } });
    f.window.chrome.extension = { inIncognitoContext: true };
    let writes = 0;
    f.window.navigator.locks = { request: () => writes++ };
    await f.open();
    await waitForCondition(() => f.checkbox("award-award1"));
    const other = f.query('button[aria-label="기타 배지 추가 배지 자동 선택"]');
    assert.equal(other.hidden, false);
    assert.equal(f.checkbox(prior[0]), null);
    f.click(other);
    f.ns.badges.remember(["img.icon.festival.png"]);
    await waitForCondition(() => f.checkbox("img.icon.festival.png")?.checked);
    assert.equal(writes, 0);
    assert.deepEqual(f.state.local[keyLocal], prior);
    assert.deepEqual(f.state.runtimeMessages, []);
});

test("catalog read failure preserves damaged local data and still lets the open editor show the badge", async (t) => {
    const keyLocal = "cheese-spanner:chat-badge-catalog:v1";
    const f = fixture(t, { local: { [keyLocal]: ["https://example.org/invalid.png"] } });
    f.window.navigator.locks = { request: (_key, _opts, fn) => fn() };
    await f.open();
    await waitForCondition(() => f.query(".bcct-badges__list").textContent.includes("조회 실패"));
    f.ns.badges.remember(["img.icon.festival.png"]);
    await waitForCondition(() => f.checkbox("img.icon.festival.png"));
    assert.equal(f.checkbox("img.icon.festival.png").checked, false);
    assert.deepEqual(f.state.local[keyLocal], ["https://example.org/invalid.png"]);
});

test("panel removal cancels outstanding badge requests and cannot reopen stale settings", async (t) => {
    const f = fixture(t, {
        fetchList: (_url, { signal }) =>
            new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("abort")))),
    });
    await f.open();
    await waitForCondition(() => f.calls.length === 2);
    f.panel.remove();
    assert.ok(f.calls.every(({ init }) => init.signal.aborted));
    assert.equal(f.query(".bcct-badges"), null);
    assert.equal(f.state.runtimeMessages.length, 0);
});
