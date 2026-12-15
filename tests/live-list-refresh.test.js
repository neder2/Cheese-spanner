const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const firstSrc =
    "https://livecloud-thumb.akamaized.net/chzzk/livecloud/KR/stream/100/live/200/record/300/thumbnail/image_480.jpg?date=1795940670000";

async function fixture(t, refetch = async () => {}) {
    const dom = new JSDOM(
        '<section><div role="tablist"><button id="POPULAR" role="tab">시청자순</button><button id="UNPOPULAR" role="tab">시청자역순</button><button id="LATEST" role="tab">최신순</button><button id="RECOMMEND" role="tab" class="native-sort">추천순</button></div><ul id="live-list"></ul></section>',
        {
            url: "https://chzzk.naver.com/lives",
            runScripts: "outside-only",
            pretendToBeVisual: true,
        }
    );
    t.after(() => dom.window.close());
    const { window } = dom;
    await new Promise((resolve) => window.addEventListener("load", resolve, { once: true }));
    await new Promise((resolve) => setImmediate(resolve));
    const frames = new Map();
    const timers = new Map();
    let id = 0;
    window.requestAnimationFrame = (fn) => {
        frames.set(++id, fn);
        return id;
    };
    window.cancelAnimationFrame = (key) => frames.delete(key);
    window.setTimeout = (fn, delay) => {
        timers.set(++id, { fn, delay });
        return id;
    };
    window.clearTimeout = (key) => timers.delete(key);
    const calls = [];
    const queryKey = ["all-lives", "/lives", { sortType: "RECOMMEND" }];
    let activeQuery = { queryKey, observers: [] };
    const listeners = new Set();
    const cache = {
        findAll: () => [activeQuery, { queryKey: ["following-live"] }],
        subscribe(handler) {
            listeners.add(handler);
            return () => listeners.delete(handler);
        },
    };
    window.document.getElementById("RECOMMEND").__reactFiber$test = {
        return: {
            memoizedProps: {
                client: {
                    getQueryCache: () => cache,
                    refetchQueries: (...args) => {
                        calls.push(args);
                        return refetch();
                    },
                },
            },
        },
    };
    window.eval(fs.readFileSync(path.join(__dirname, "../features/liveListRefreshPage.js"), "utf8"));
    const flushFrames = () => {
        const pending = [...frames.values()];
        frames.clear();
        for (const fn of pending) fn();
    };
    flushFrames();
    const { document } = window;
    return {
        window,
        calls,
        timers,
        queryKey,
        flushFrames,
        addThumbnail(id, src, container = document.getElementById("live-list")) {
            const link = document.createElement("a");
            link.className = "_thumbnail_example";
            link.href = `/live/${id}`;
            const img = document.createElement("img");
            img.src = src;
            link.append(img);
            container.append(link);
            return img;
        },
        changeQuery(next, state, observers = []) {
            activeQuery = { queryKey: next, state, observers };
            for (const handler of [...listeners]) handler({ type: "observerOptionsUpdated" });
            return activeQuery;
        },
        notify: () => {
            for (const handler of [...listeners]) handler({ type: "updated", query: activeQuery });
        },
        listeners,
        selectTab(sortType) {
            for (const tab of document.querySelectorAll('[role="tab"]')) {
                tab.setAttribute("aria-selected", String(tab.id === sortType));
            }
        },
        button: window.document.getElementById("cheese-spanner-live-list-refresh"),
    };
}

test("successful refresh reloads a reused live thumbnail without changing its card", async (t) => {
    const f = await fixture(t, async () => {
        moved.parentElement.href = "/live/another-channel";
        updated.src = firstSrc.replace("/record/300/", "/record/301/");
    });
    const { window, button, timers, addThumbnail } = f;
    const { document } = window;
    const stable = addThumbnail("same-channel", firstSrc);
    const moved = addThumbnail("moved-channel", firstSrc);
    const updated = addThumbnail("updated-channel", firstSrc);
    const blurred = addThumbnail("restricted-channel", "https://nng-phinf.pstatic.net/blur.jpg?type=blur");
    const sidebar = addThumbnail("side-channel", firstSrc, document.body);
    const responsive = addThumbnail("responsive-channel", firstSrc);
    responsive.srcset = `${firstSrc} 1x`;
    const link = stable.parentElement;

    window.Date.now = () => 1795940690538;
    button.click();
    await new Promise((resolve) => setImmediate(resolve));
    f.flushFrames();
    f.flushFrames();

    assert.equal(stable.src, firstSrc.replace("1795940670000", "1795940690538"));
    assert.equal(stable.parentElement, link);
    assert.equal(link.getAttribute("href"), "/live/same-channel");
    assert.equal(moved.src, firstSrc);
    assert.equal(updated.src, firstSrc.replace("/record/300/", "/record/301/"));
    assert.equal(blurred.src, "https://nng-phinf.pstatic.net/blur.jpg?type=blur");
    assert.equal(sidebar.src, firstSrc);
    assert.equal(responsive.src, firstSrc);

    [...timers.values()].at(-1).fn();
    window.Date.now = () => 1795940692500;
    button.click();
    await new Promise((resolve) => setImmediate(resolve));
    f.flushFrames();
    f.changeQuery(["all-lives", "/lives", { sortType: "LATEST" }]);
    f.flushFrames();
    assert.equal(stable.src, firstSrc.replace("1795940670000", "1795940690538"), "skip a superseded refresh");
});

test("a programmatic viewer sort round trip restores the last refresh without simulating user clicks", async (t) => {
    const { window, button, addThumbnail, changeQuery, selectTab, flushFrames, calls } = await fixture(t);
    const { document } = window;
    const list = document.getElementById("live-list");
    const selectSort = async (sortType) => {
        selectTab(sortType);
        changeQuery(["all-lives", "/lives", { sortType }]);
        list.replaceChildren();
        await new Promise((resolve) => setImmediate(resolve));
        flushFrames();
    };
    await selectSort("POPULAR");
    const original = addThumbnail("channel", firstSrc);
    window.Date.now = () => 1795940690538;
    button.click();
    await new Promise((resolve) => setImmediate(resolve));
    flushFrames();
    flushFrames();
    const refreshed = original.src;
    assert.notEqual(refreshed, firstSrc);

    window.Date.now = () => 1795940692500;
    await selectSort("UNPOPULAR");
    const other = addThumbnail("another-channel", firstSrc);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(other.src, firstSrc);
    await selectSort("POPULAR");
    const row = document.createElement("li");
    const returned = addThumbnail("channel", firstSrc, row);
    list.append(row);
    await new Promise((resolve) => setImmediate(resolve));
    flushFrames();
    assert.equal(returned.src, refreshed);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(button.title, /완료/);
});

async function renderRefresh(f) {
    await new Promise((resolve) => setImmediate(resolve));
    f.flushFrames();
    await new Promise((resolve) => setImmediate(resolve));
    f.flushFrames();
    f.flushFrames();
}

test("each sort click refreshes the selected list, including repeats during button cooldown", async (t) => {
    const f = await fixture(t);
    const { document } = f.window;
    const list = document.getElementById("live-list");
    let now = 1795940690538;
    f.window.Date.now = () => now;
    let completed = 0;
    f.window.addEventListener("cheese-spanner:live-list-refreshed", () => completed++);
    f.selectTab("RECOMMEND");
    await renderRefresh(f);
    const expected = [];
    for (const sortType of ["POPULAR", "UNPOPULAR", "LATEST", "RECOMMEND", "POPULAR"]) {
        const tab = document.getElementById(sortType);
        const queryKey = ["all-lives", "default", { sortType, tags: ["tag"] }];
        for (const repeat of [false, true]) {
            now += 150;
            tab.click();
            if (!repeat) {
                f.selectTab(sortType);
                f.changeQuery(queryKey);
                list.replaceChildren();
                f.addThumbnail(sortType, firstSrc);
            }
            await renderRefresh(f);
            expected.push(sortType);
            assert.deepEqual(
                f.calls.map(([filter]) => filter.queryKey[2].sortType),
                expected
            );
            const [filter, options] = f.calls.at(-1);
            assert.equal(filter.queryKey, queryKey);
            assert.equal(filter.exact, true);
            assert.equal(filter.type, "active");
            assert.equal(options.cancelRefetch, false);
            assert.equal(completed, expected.length);
            assert.equal(list.querySelector("img").src, firstSrc.replace("1795940670000", String(now)));
            assert.equal(tab.getAttribute("aria-selected"), "true");
            assert.equal(f.button.disabled, true);
        }
    }
    [...f.timers.values()].at(-1).fn();
    f.button.click();
    await renderRefresh(f);
    assert.equal(f.calls.length, expected.length + 1);
    assert.equal(completed, expected.length + 1);
});

test("a native sort response that arrived before the next frame refreshes new cards only once", async (t) => {
    const f = await fixture(t);
    const { document } = f.window;
    f.window.Date.now = () => 1795940690538;
    f.selectTab("RECOMMEND");
    await renderRefresh(f);
    document.getElementById("POPULAR").click();
    f.selectTab("POPULAR");
    f.changeQuery(["all-lives", "default", { sortType: "POPULAR" }], {
        dataUpdatedAt: f.window.Date.now(),
        status: "success",
        fetchStatus: "idle",
    });
    await new Promise((resolve) => setImmediate(resolve));
    f.flushFrames();
    const image = f.addThumbnail("channel", firstSrc);
    await renderRefresh(f);
    assert.equal(f.calls.length, 0);
    assert.match(f.button.title, /완료/);
    assert.equal(image.src, firstSrc.replace("1795940670000", "1795940690538"));
});

test("late cards use the selected query's response even after the initial render frames", async (t) => {
    const f = await fixture(t);
    const { document } = f.window;
    const row = {
        channel: { channelId: "channel" },
        liveImageUrl: firstSrc.split("?")[0].replace("480", "{type}"),
    };
    const state = { fetchStatus: "fetching" };
    f.window.Date.now = () => 1795940690538;
    f.selectTab("RECOMMEND");
    await renderRefresh(f);
    document.getElementById("POPULAR").click();
    f.selectTab("POPULAR");
    f.changeQuery(["all-lives", "default", { sortType: "POPULAR" }], state);
    state.data = { pages: [{ data: [row] }] };
    await renderRefresh(f);
    assert.equal(f.calls.length, 1);
    const image = f.addThumbnail("channel", firstSrc);
    const other = f.addThumbnail("another-channel", firstSrc);
    const differentStream = firstSrc.replace("/record/300/", "/record/301/");
    const replaced = f.addThumbnail("channel", differentStream);
    await renderRefresh(f);
    assert.equal(image.src, firstSrc.replace("1795940670000", "1795940690538"));
    assert.equal(other.src, firstSrc);
    assert.equal(replaced.src, differentStream);

    [...f.timers.values()].at(-1).fn();
    f.window.Date.now = () => 1795940692538;
    f.button.click();
    image.parentElement.remove();
    await renderRefresh(f);
    const remounted = f.addThumbnail("channel", firstSrc);
    await renderRefresh(f);
    assert.equal(remounted.src, firstSrc.replace("1795940670000", "1795940692538"));
});

test("sort clicks wait for the matching active query and ignore superseded responses", async (t) => {
    const pending = Promise.withResolvers();
    const f = await fixture(t, () => (f.calls.length === 1 ? pending.promise : Promise.resolve()));
    const { document } = f.window;
    let completed = 0;
    f.window.addEventListener("cheese-spanner:live-list-refreshed", () => completed++);
    f.selectTab("RECOMMEND");
    await renderRefresh(f);
    document.getElementById("POPULAR").click();
    f.selectTab("POPULAR");
    await renderRefresh(f);
    assert.equal(f.calls.length, 0, "the previous query is still active");
    f.changeQuery(["all-lives", "default", { sortType: "POPULAR" }]);
    await renderRefresh(f);
    document.getElementById("POPULAR").click();
    await renderRefresh(f);
    assert.equal(f.calls.length, 1, "share the pending request");
    document.getElementById("LATEST").click();
    f.selectTab("LATEST");
    f.changeQuery(["all-lives", "default", { sortType: "LATEST" }]);
    await renderRefresh(f);
    assert.deepEqual(
        f.calls.map(([filter]) => filter.queryKey[2].sortType),
        ["POPULAR", "LATEST"]
    );
    assert.equal(completed, 1);
    pending.resolve();
    await renderRefresh(f);
    assert.equal(completed, 1);
    assert.match(f.button.title, /완료/);
});

test("thumbnail restoration checks the current link, image URL, native date and list lifetime", async (t) => {
    const { window, button, addThumbnail, flushFrames } = await fixture(t);
    const { document } = window;
    const image = addThumbnail("channel", firstSrc);
    window.Date.now = () => 1795940690538;
    button.click();
    await new Promise((resolve) => setImmediate(resolve));
    flushFrames();
    flushFrames();
    const refreshed = image.src;
    const nextStream = firstSrc.replace("/record/300/", "/record/301/");
    const newer = firstSrc.replace("1795940670000", "1795940700000");
    const sidebar = addThumbnail("channel", firstSrc, document.body);
    const responsive = addThumbnail("channel", firstSrc);
    responsive.srcset = `${firstSrc} 1x`;
    const reset = async (src) => {
        image.src = src;
        await new Promise((resolve) => setImmediate(resolve));
    };
    await reset(firstSrc);
    assert.equal(image.src, refreshed);
    await reset(nextStream);
    assert.equal(image.src, nextStream);
    assert.equal(sidebar.src, firstSrc);
    assert.equal(responsive.src, firstSrc);
    await reset(`${firstSrc}&variant=other`);
    assert.equal(image.src, `${firstSrc}&variant=other`);
    await reset(newer);
    assert.equal(image.src, newer);
    image.parentElement.href = "/live/different-channel";
    await reset(firstSrc);
    assert.equal(image.src, firstSrc);
    image.parentElement.href = "/live/channel";
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(image.src, refreshed);

    window.history.pushState({}, "", "/videos");
    window.dispatchEvent(new window.Event("cheese-spanner:routechange"));
    await reset(firstSrc);
    assert.equal(image.src, firstSrc);
    window.history.pushState({}, "", "/lives");
    window.dispatchEvent(new window.Event("cheese-spanner:routechange"));
    flushFrames();
    assert.equal(image.src, refreshed);
    const reentered = addThumbnail("channel", firstSrc);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reentered.src, refreshed);
    window.history.pushState({}, "", "/category/ETC/talk/lives");
    window.dispatchEvent(new window.Event("cheese-spanner:routechange"));
    reentered.src = firstSrc;
    window.history.pushState({}, "", "/lives");
    window.dispatchEvent(new window.Event("cheese-spanner:routechange"));
    flushFrames();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reentered.src, firstSrc);
    const afterExit = addThumbnail("channel", firstSrc);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(afterExit.src, firstSrc);
});

test("filtered native sorts offer another page on demand, never from a stale or busy query", async (t) => {
    const f = await fixture(t);
    const { document } = f.window;
    const group = document.createElement("div");
    group.id = "cheese-spanner-category-filter-chips";
    group.innerHTML = '<span class="bcgt-status">확인한 40개 중 0개</span>';
    document.querySelector("section").append(group);
    const more = () => document.getElementById("cheese-spanner-live-list-more");
    const calls = [];
    const state = { fetchStatus: "idle" };
    const result = {
        hasNextPage: true,
        fetchNextPage(options) {
            calls.push(options);
            return new Promise((resolve) => {
                finish = resolve;
            });
        },
    };
    let finish, query;
    const observer = { getCurrentQuery: () => query, getCurrentResult: () => result };
    const change = (sort) => {
        query = f.changeQuery(["all-lives", "/lives", { sortType: sort }], state, [observer]);
    };
    const flush = async () => {
        await new Promise((resolve) => setImmediate(resolve));
        f.flushFrames();
    };
    for (const sort of ["POPULAR", "RECOMMEND", "UNPOPULAR", "LATEST"]) {
        f.selectTab(sort);
        change(sort);
        await flush();
        if (sort === "POPULAR" || sort === "RECOMMEND") {
            assert.equal(more(), null);
            continue;
        }
        assert.ok(more());
        assert.equal(more().getAttribute("aria-disabled"), "false");
        more().focus();
        const previousCalls = calls.length;
        more().click();
        more().click();
        assert.equal(document.activeElement, more());
        assert.equal(more().getAttribute("aria-disabled"), "true");
        assert.equal(calls.length, previousCalls + 1);
        assert.equal(calls.at(-1).cancelRefetch, false);
        finish();
        await flush();
        state.fetchStatus = "fetching";
        f.notify();
        await flush();
        assert.equal(more().getAttribute("aria-disabled"), "true");
        more().click();
        assert.equal(calls.length, previousCalls + 1);
        state.fetchStatus = "idle";
        f.notify();
        await flush();
        assert.equal(more().getAttribute("aria-disabled"), "false");
    }
    const sameSort = more();
    change("LATEST");
    sameSort.click();
    await flush();
    assert.equal(calls.length, 2);
    assert.notEqual(more(), sameSort);
    const stale = more();
    change("POPULAR");
    stale.click();
    await flush();
    assert.equal(calls.length, 2);
    assert.equal(more(), null);
    change("LATEST");
    await flush();
    assert.ok(more());
    result.hasNextPage = false;
    f.notify();
    await flush();
    assert.equal(more(), null);
    assert.equal(f.calls.length, 0);
    group.remove();
    await flush();
    assert.equal(f.listeners.size, 0);
});

test("refresh follows recommend, preserves sort and suppresses clicks during one-second spin", async (t) => {
    const { window, button, calls, timers, queryKey } = await fixture(t);
    let refreshed = 0;
    window.addEventListener("cheese-spanner:live-list-refreshed", () => refreshed++);
    assert.equal(button.previousElementSibling.id, "RECOMMEND");
    assert.match(
        window.document.getElementById("cheese-spanner-live-list-refresh-style")?.textContent || "",
        /#cheese-spanner-live-list-refresh:focus-visible\{outline:2px solid var\(--bct-focus-ring,var\(--sem-color-content-brand-strong,#00ffa3\)\);outline-offset:2px\}/
    );
    button.click();
    button.click();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0].queryKey, queryKey);
    assert.equal(calls[0][0].exact, true);
    assert.equal(button.getAttribute("data-refreshing"), "1");
    assert.equal(window.location.pathname, "/lives");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(refreshed, 1);
    const timer = [...timers.values()][0];
    assert.equal(timer.delay, 1000);
    timer.fn();
    assert.equal(button.disabled, false);
    assert.equal(button.hasAttribute("data-refreshing"), false);
    assert.equal(button.textContent, "새로고침");
});

test("failed refresh keeps the button reusable without announcing success", async (t) => {
    const { window, button, timers } = await fixture(t, async () => {
        throw new Error("offline");
    });
    let refreshed = 0;
    window.addEventListener("cheese-spanner:live-list-refreshed", () => refreshed++);
    button.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(refreshed, 0);
    assert.match(button.title, /다시 시도/);
    [...timers.values()][0].fn();
    assert.equal(button.disabled, false);
});

test("a slow refresh stays locked after the spin finishes and unlocks only after its response", async (t) => {
    let resolve;
    const { button, calls, timers } = await fixture(
        t,
        () =>
            new Promise((done) => {
                resolve = done;
            })
    );
    button.click();
    [...timers.values()][0].fn();
    assert.equal(button.disabled, true);
    button.click();
    assert.equal(calls.length, 1);
    resolve();
    await new Promise((done) => setImmediate(done));
    assert.equal(button.disabled, false);
    assert.equal(button.hasAttribute("data-refreshing"), false);
});

test("a new sort can refresh after cooldown while the old response is pending", async (t) => {
    const oldRequest = Promise.withResolvers();
    const newRequest = Promise.withResolvers();
    let requests = 0;
    const { button, timers, calls, changeQuery } = await fixture(t, () =>
        ++requests === 1 ? oldRequest.promise : newRequest.promise
    );
    button.click();
    changeQuery(["all-lives", "/lives", { sortType: "LATEST" }]);
    assert.equal(button.disabled, true);
    [...timers.values()][0].fn();
    button.click();
    assert.deepEqual(
        calls.map(([filter]) => filter.queryKey[2].sortType),
        ["RECOMMEND", "LATEST"]
    );
    [...timers.values()].at(-1).fn();
    oldRequest.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(button.disabled, true);
    assert.doesNotMatch(button.title, /완료/);
    newRequest.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(button.disabled, false);
    assert.match(button.title, /완료/);
});

test("leaving the list removes the button and ignores a late response", async (t) => {
    let resolve;
    const { window, button, timers } = await fixture(
        t,
        () =>
            new Promise((done) => {
                resolve = done;
            })
    );
    let refreshed = 0;
    window.addEventListener("cheese-spanner:live-list-refreshed", () => refreshed++);
    button.click();
    window.history.pushState({}, "", "/videos");
    window.dispatchEvent(new window.Event("cheese-spanner:routechange"));
    resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(button.isConnected, false);
    assert.equal(timers.size, 0);
    assert.equal(refreshed, 0);
});

test("sort and filter changes suppress completion, including returning to the starting query", async (t) => {
    for (const returnToStart of [false, true]) {
        await t.test(`return ${returnToStart}`, async (t) => {
            let resolve;
            const { window, button, timers, queryKey, changeQuery } = await fixture(
                t,
                () =>
                    new Promise((done) => {
                        resolve = done;
                    })
            );
            let refreshed = 0;
            window.addEventListener("cheese-spanner:live-list-refreshed", () => refreshed++);
            button.click();
            changeQuery(["all-lives", "/lives", { sortType: "LATEST", tags: ["tag"] }]);
            if (returnToStart) changeQuery(queryKey);
            resolve();
            await new Promise((done) => setImmediate(done));
            [...timers.values()][0].fn();
            assert.equal(refreshed, 0);
            assert.doesNotMatch(button.title, /완료/);
            assert.equal(button.disabled, false);
        });
    }
});

test("a new refresh or a filter change clears the previous result for the same sort", async (t) => {
    let finish;
    let requests = 0;
    const f = await fixture(t, () =>
        ++requests === 3
            ? new Promise((resolve) => {
                  finish = resolve;
              })
            : Promise.resolve()
    );
    const { window, button, timers, queryKey, changeQuery } = f;
    const label = button.title;
    let completed = 0;
    window.addEventListener("cheese-spanner:live-list-refreshed", () => completed++);
    const settle = async () => {
        await new Promise((resolve) => setImmediate(resolve));
        [...timers.values()].at(-1).fn();
    };
    const filtered = ["all-lives", "/lives", { sortType: "RECOMMEND", tags: ["tag"] }];
    button.click();
    await settle();
    assert.match(button.title, /완료/);
    changeQuery(filtered);
    assert.equal(button.title, label, "a settled result belongs only to its filter");
    button.click();
    await settle();
    assert.match(button.title, /완료/);
    button.click();
    assert.equal(button.title, label, "the next request clears the old result immediately");
    changeQuery(queryKey);
    changeQuery(filtered);
    finish();
    await settle();
    assert.equal(button.title, label);
    assert.equal(completed, 2);
    assert.equal(button.disabled, false);
});
