const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { countRetainedReferences, releaseDisconnectedTargets } = require("./helpers/extension-page-fixture.js");
const { waitForCondition: waitForSharedCondition } = require("./helpers/wait-for-condition.js");

const repoRoot = path.join(__dirname, "..");
const candidateSelector = 'button, [role="button"], a[href]';
const productionClickDelayMs = 800;
const activeDoms = new Set();

test.afterEach(() => {
    for (const dom of activeDoms) {
        dom.window.chrome?.testState?.emitSyncChange({ rewardAutoCollectEnabled: false });
        dom.window.CheeseSpanner.chatInputAutoHide?.stop();
        dom.window.close();
    }
    activeDoms.clear();
});

function readRepoFile(...parts) {
    return fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
}

function createStorageArea(initialData = {}) {
    const data = { ...initialData };

    return {
        data,
        get(keys, callback) {
            const result = {};
            if (Array.isArray(keys)) {
                for (const key of keys) {
                    if (Object.hasOwn(data, key)) result[key] = data[key];
                }
            } else {
                Object.assign(result, data);
            }

            setTimeout(() => callback(result), 0);
        },
        set(values, callback) {
            Object.assign(data, values || {});
            setTimeout(() => callback?.(), 0);
        },
    };
}

function createFakeChrome({ sync = {} } = {}) {
    const syncArea = createStorageArea(sync);
    const storageChangeListeners = [];

    return {
        runtime: {},
        storage: {
            sync: syncArea,
            onChanged: {
                addListener(listener) {
                    storageChangeListeners.push(listener);
                },
                removeListener(listener) {
                    const index = storageChangeListeners.indexOf(listener);
                    if (index >= 0) storageChangeListeners.splice(index, 1);
                },
            },
        },
        testState: {
            emitSyncChange(values) {
                const changes = {};
                for (const [key, newValue] of Object.entries(values)) {
                    changes[key] = {
                        oldValue: syncArea.data[key],
                        newValue,
                    };
                    syncArea.data[key] = newValue;
                }
                for (const listener of [...storageChangeListeners]) listener(changes, "sync");
            },
        },
    };
}

function createJsonResponse(data, { ok = true, status = 200 } = {}) {
    return {
        ok,
        status,
        async json() {
            return data;
        },
    };
}

function createRewardDom(syncOptions = {}, { fetchImpl, clickDelayMs = 0, runtimeId } = {}) {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
        url: "https://chzzk.naver.com/live/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });

    dom.window.chrome = createFakeChrome({
        sync: {
            rewardAutoCollectEnabled: true,
            ...syncOptions,
        },
    });
    if (runtimeId) dom.window.chrome.runtime.id = runtimeId;
    const nativeSetTimeout = dom.window.setTimeout.bind(dom.window);
    dom.window.setTimeout = (callback, delay = 0, ...args) =>
        nativeSetTimeout(callback, delay === productionClickDelayMs ? clickDelayMs : delay, ...args);
    dom.window.fetch =
        fetchImpl || (async () => createJsonResponse({ content: { active: true, amount: 0, claims: [] } }));
    activeDoms.add(dom);

    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "features", "rewardAutoCollect.js");

    return dom;
}

function evalRepoScript(dom, ...parts) {
    dom.window.eval(readRepoFile(...parts));
}

function makeVisible(element) {
    element.getBoundingClientRect = () => ({
        width: 160,
        height: 40,
        left: 0,
        top: 0,
        right: 160,
        bottom: 40,
    });
}

function createRewardScope(dom) {
    const aside = dom.window.document.createElement("aside");
    aside.id = "aside-chatting";
    makeVisible(aside);
    dom.window.document.body.appendChild(aside);
    return aside;
}

function trackButton(button) {
    makeVisible(button);

    let clicks = 0;
    button.addEventListener("click", () => {
        clicks += 1;
    });

    return {
        button,
        get clicks() {
            return clicks;
        },
    };
}

function createTrackedButton(dom, text) {
    const button = dom.window.document.createElement("button");
    button.textContent = text;
    return trackButton(button);
}

function createScreenshotRewardButton(dom, { hours = 1, amount = 100 } = {}) {
    const button = dom.window.document.createElement("button");
    button.type = "button";
    button.className = "_button_3fvos_21";

    const label = dom.window.document.createElement("span");
    label.className = "_text_3fvos_13";
    label.textContent = `${hours}시간 시청 통나무 파워 배달 완료!`;

    const icon = dom.window.document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "icon_power_3fvos_17");
    icon.setAttribute("width", "16");
    icon.setAttribute("height", "16");

    button.append(label, icon, `${amount} 받기`);
    return trackButton(button);
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

test("reward auto collect accepts the current native power icon class and still ignores rankings", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    // 2026-09-12 native notice component: _icon_power_1v78k_17.
    const reward = createScreenshotRewardButton(dom);
    reward.button.querySelector("svg").setAttribute("class", "_icon_power_1v78k_17");
    const ranking = createScreenshotRewardButton(dom);
    ranking.button.querySelector("svg").setAttribute("class", "_icon_power_1v78k_17");
    ranking.button.classList.add("_ranking_button_wl8bq_141");
    ranking.button.setAttribute("aria-expanded", "false");
    scope.append(reward.button, ranking.button);
    await waitForCondition(() => reward.clicks === 1);
    await wait(350);
    assert.equal(reward.clicks, 1);
    assert.equal(ranking.clicks, 0);
    assert.equal(ranking.button.hasAttribute("data-bcra-clicked"), false);
});

function waitForCondition(predicate, { timeoutMs = 1200, intervalMs = 20 } = {}) {
    return waitForSharedCondition(predicate, {
        timeoutMs,
        intervalMs,
        message: "Timed out waiting for reward auto collect condition",
    });
}

test("reward auto collect clicks a visible verified watch reward button once", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const tracked = createScreenshotRewardButton(dom);

    scope.appendChild(tracked.button);

    await waitForCondition(() => tracked.clicks === 1 && tracked.button.getAttribute("data-bcra-clicked") === "1");
    await wait(350);

    assert.equal(tracked.clicks, 1);
});

test("automatic reward collection waits for valid type and aria-haspopup before clicking", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const submit = createScreenshotRewardButton(dom);
    const menu = createScreenshotRewardButton(dom, { hours: 2, amount: 200 });
    const control = createScreenshotRewardButton(dom, { hours: 3, amount: 300 });
    submit.button.type = "submit";
    menu.button.setAttribute("aria-haspopup", "menu");
    scope.append(submit.button, menu.button, control.button);
    await waitForCondition(() => control.clicks === 1);
    assert.equal(submit.clicks + menu.clicks, 0);
    submit.button.type = "button";
    await waitForCondition(() => submit.clicks === 1);
    assert.equal(menu.clicks, 0);
    menu.button.removeAttribute("aria-haspopup");
    await waitForCondition(() => menu.clicks === 1);
    assert.deepEqual([submit.clicks, menu.clicks, control.clicks], [1, 1, 1]);
});

test("reward auto collect rejects executable URL schemes hidden by ASCII whitespace", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const anchor = dom.window.document.createElement("a");
    anchor.setAttribute("href", "java\nscript:globalThis.__cheeseSpannerRemoteCodeRan = true");
    anchor.setAttribute("role", "button");
    anchor.textContent = "통나무 받기";
    anchor.addEventListener("click", (event) => event.preventDefault());
    const tracked = trackButton(anchor);
    const control = createScreenshotRewardButton(dom);

    scope.append(tracked.button, control.button);
    await waitForCondition(() => control.clicks === 1);
    await wait(350);

    assert.equal(tracked.clicks, 0);
    assert.equal(dom.window.__cheeseSpannerRemoteCodeRan, undefined);
});

test("reward auto collect completes the real two-step watch reward flow", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const opener = createScreenshotRewardButton(dom);
    let balance = 3650;
    let powerClicks = 0;
    let powerButton = null;

    opener.button.addEventListener("click", () => {
        opener.button.remove();

        const dialog = dom.window.document.createElement("div");
        dialog.setAttribute("role", "alertdialog");
        const list = dom.window.document.createElement("ul");
        const row = dom.window.document.createElement("li");
        const label = dom.window.document.createElement("span");
        label.textContent = "1시간 시청 보상";
        powerButton = dom.window.document.createElement("button");
        powerButton.type = "button";
        powerButton.className = "_button_nsb6t_140";
        powerButton.textContent = "100 파워";
        makeVisible(powerButton);
        powerButton.addEventListener("click", () => {
            powerClicks += 1;
            balance += 100;
            dialog.remove();
        });
        row.append(label, powerButton);
        list.appendChild(row);
        dialog.appendChild(list);
        scope.appendChild(dialog);
    });

    scope.appendChild(opener.button);

    await waitForCondition(() => balance === 3750);
    assert.equal(opener.clicks, 1, "the chat reward button should open the power dialog once");
    assert.equal(powerClicks, 1, "the nested 100 파워 button should perform the actual claim once");
    assert.equal(powerButton.getAttribute("data-bcra-clicked"), "1");
});

test("disconnected reward collection drops a late list, stops polling and ignores subsequent channel changes", async () => {
    let finishList;
    let signal;
    const requests = [];
    const dom = createRewardDom(
        {},
        {
            runtimeId: "test-extension",
            fetchImpl: (_url, options) => {
                requests.push(options.method || "GET");
                if (options.method === "PUT") return Promise.resolve(createJsonResponse({}));
                signal = options.signal;
                return new Promise((resolve) => {
                    finishList = resolve;
                });
            },
        }
    );
    const { window } = dom;
    const cleared = [];
    const clear = window.clearInterval.bind(window);
    window.clearInterval = (id) => {
        cleared.push(id);
        clear(id);
    };
    await waitForCondition(() => finishList);
    assert.equal(signal.aborted, false);
    window.chrome.runtime.id = undefined;
    finishList(createJsonResponse({ content: { claims: [{ claimType: "FOLLOW", claimId: "example" }] } }));
    await wait(0);
    assert.deepEqual(requests, ["GET"]);
    assert.equal(signal.aborted, true);
    assert.equal(cleared.length, 1);
    window.history.pushState({}, "", `/live/${"b".repeat(32)}`);
    window.dispatchEvent(new window.PopStateEvent("popstate"));
    window.dispatchEvent(new window.Event("pagehide"));
    window.dispatchEvent(new window.Event("pageshow"));
    await wait(30);
    assert.deepEqual(requests, ["GET"]);
});

test("disconnected reward collection cancels a pending click and ignores new buttons", async () => {
    const dom = createRewardDom({}, { runtimeId: "test-extension", clickDelayMs: productionClickDelayMs });
    const { window } = dom;
    const scope = createRewardScope(dom);
    const first = createScreenshotRewardButton(dom);
    const later = createScreenshotRewardButton(dom, { hours: 2 });
    const schedule = window.setTimeout.bind(window);
    const clicks = [];
    window.setTimeout = (fn, delay, ...args) => {
        if (delay !== productionClickDelayMs) return schedule(fn, delay, ...args);
        clicks.push(fn);
        return 0;
    };
    scope.append(first.button);
    await waitForCondition(() => clicks.length);
    window.chrome.runtime.id = undefined;
    clicks[0]();
    assert.equal(first.clicks, 0);
    scope.append(later.button);
    await wait(350);
    assert.equal(clicks.length, 1);
    assert.equal(later.clicks, 0);
    assert.equal(later.button.hasAttribute("data-bcra-clicked"), false);
});

test("reward auto collect claims non-watch API rewards and leaves WATCH_1_HOUR to the page button", async () => {
    const requests = [];
    const dom = createRewardDom(
        {},
        {
            fetchImpl: async (url, options = {}) => {
                const method = options.method || "GET";
                requests.push({ credentials: options.credentials, method, url: String(url) });
                if (method === "GET") {
                    return createJsonResponse({
                        content: {
                            active: true,
                            amount: 100,
                            claims: [
                                { amount: 100, claimId: "watch-claim", claimType: "WATCH_1_HOUR" },
                                { amount: 300, claimId: "follow-claim", claimType: "FOLLOW" },
                            ],
                        },
                    });
                }
                return createJsonResponse({ content: { amount: 400 } });
            },
        }
    );

    await waitForCondition(() => requests.some((request) => request.method === "PUT"));

    const getRequests = requests.filter((request) => request.method === "GET");
    const putRequests = requests.filter((request) => request.method === "PUT");
    assert.equal(getRequests.length, 1);
    assert.equal(
        getRequests[0].url,
        "https://api.chzzk.naver.com/service/v1/channels/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/log-power"
    );
    assert.equal(putRequests.length, 1);
    assert.equal(
        putRequests[0].url,
        "https://api.chzzk.naver.com/service/v1/channels/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/log-power/claims/follow-claim"
    );
    assert.equal(putRequests[0].credentials, "include");
    assert.equal(
        requests.some((request) => request.url.includes("watch-claim")),
        false
    );

    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    await wait(250);
    assert.equal(
        requests.filter((request) => request.method === "PUT").length,
        1,
        "the same successful claim must not be submitted twice"
    );
});

test("reward auto collect discards an in-flight API result after the option is disabled", async () => {
    let resolveGet;
    const requests = [];
    const dom = createRewardDom(
        {},
        {
            fetchImpl: (url, options = {}) => {
                const method = options.method || "GET";
                requests.push({ method, url: String(url) });
                if (method !== "GET") return Promise.resolve(createJsonResponse({ content: { amount: 300 } }));
                return new Promise((resolve) => {
                    resolveGet = resolve;
                });
            },
        }
    );

    await waitForCondition(() => typeof resolveGet === "function");
    dom.window.chrome.testState.emitSyncChange({ rewardAutoCollectEnabled: false });
    resolveGet(
        createJsonResponse({
            content: {
                claims: [{ amount: 300, claimId: "follow-after-disable", claimType: "FOLLOW" }],
            },
        })
    );
    await wait(100);

    assert.equal(
        requests.some((request) => request.method === "PUT"),
        false
    );
});

test("reward auto collect retires a stalled list and ignores its body after polling resumes", async () => {
    let listCount = 0;
    const claims = [];
    let releaseBody, signal, expire, poll;
    const response = (id) => ({ content: { claims: [{ claimId: id, claimType: "FOLLOW" }] } });
    const dom = createRewardDom(
        {},
        {
            fetchImpl: async (url, init) => {
                if (init.method === "PUT") {
                    claims.push(String(url).split("/").at(-1));
                    return createJsonResponse({});
                }
                listCount++;
                if (listCount === 1) {
                    signal = init.signal;
                    return {
                        ok: true,
                        json: () =>
                            new Promise((resolve) => {
                                releaseBody = resolve;
                            }),
                    };
                }
                return createJsonResponse(response("available"));
            },
        }
    );
    const nativeTimeout = dom.window.setTimeout.bind(dom.window);
    dom.window.setTimeout = (fn, ms, ...args) => {
        if (ms === 12000) expire = fn;
        return nativeTimeout(fn, ms, ...args);
    };
    const nativeInterval = dom.window.setInterval.bind(dom.window);
    dom.window.setInterval = (fn, ms, ...args) => {
        if (ms === 30000) poll = fn;
        return nativeInterval(fn, ms, ...args);
    };
    await waitForCondition(() => releaseBody && expire && poll);
    expire();
    assert.equal(signal.aborted, true);
    poll();
    await waitForCondition(() => claims.includes("available"));
    releaseBody(response("stale"));
    await wait(20);
    poll();
    await waitForCondition(() => listCount === 3);
    await wait(20);
    assert.deepEqual(claims, ["available"]);
});

test("a stalled claim expires independently and later rewards and polls continue", async () => {
    const calls = [];
    let expire, poll, signal, finishFirst;
    const dom = createRewardDom(
        {},
        {
            fetchImpl: async (url, init) => {
                if (init.method !== "PUT") {
                    calls.push("GET");
                    return createJsonResponse({
                        content: { claims: ["first", "second"].map((claimId) => ({ claimId, claimType: "FOLLOW" })) },
                    });
                }
                const id = String(url).split("/").at(-1);
                calls.push(id);
                if (id === "first" && !finishFirst) {
                    signal = init.signal;
                    return new Promise((resolve) => {
                        finishFirst = resolve;
                    });
                }
                return createJsonResponse({});
            },
        }
    );
    const setTimer = dom.window.setTimeout.bind(dom.window);
    dom.window.setTimeout = (fn, delay, ...args) => {
        if (delay === 12000) expire = fn;
        return setTimer(fn, delay, ...args);
    };
    const setInterval = dom.window.setInterval.bind(dom.window);
    dom.window.setInterval = (fn, delay, ...args) => {
        if (delay === 30000) poll = fn;
        return setInterval(fn, delay, ...args);
    };
    await waitForCondition(() => finishFirst && poll && expire);
    expire();
    await waitForCondition(() => calls.includes("second"));
    assert.equal(signal.aborted, true);
    finishFirst(createJsonResponse({}));
    poll();
    await waitForCondition(() => calls.length === 5);
    assert.deepEqual(calls, ["GET", "first", "second", "GET", "first"]);
});

test("a repeatedly rejected claim does not block later rewards or retry a successful one", async () => {
    const attempts = [];
    const dom = createRewardDom(
        {},
        {
            fetchImpl: async (url, options = {}) => {
                if (options.method !== "PUT") {
                    return createJsonResponse({
                        content: {
                            claims: [
                                { claimId: "first", claimType: "FOLLOW" },
                                { claimId: "second", claimType: "WATCH_5_MIN" },
                            ],
                        },
                    });
                }
                const claim = String(url).split("/").at(-1);
                attempts.push(claim);
                if (claim === "first") throw new TypeError("Network failure");
                return createJsonResponse({});
            },
        }
    );
    const setInterval = dom.window.setInterval.bind(dom.window);
    let poll;
    dom.window.setInterval = (callback, delay, ...args) => {
        if (delay === 30000) poll = callback;
        return setInterval(callback, delay, ...args);
    };
    await waitForCondition(() => attempts.length >= 2);
    poll();
    await waitForCondition(() => attempts.length >= 3);
    assert.deepEqual(attempts, ["first", "second", "first"]);
});

test("reward auto collect observes a reward added after the initial empty aside scan", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const originalQuerySelectorAll = scope.querySelectorAll.bind(scope);
    let initialFullScans = 0;
    scope.querySelectorAll = (selector) => {
        if (selector === candidateSelector) initialFullScans += 1;
        return originalQuerySelectorAll(selector);
    };

    await waitForCondition(() => initialFullScans >= 1);

    const tracked = createScreenshotRewardButton(dom);
    scope.appendChild(tracked.button);

    await waitForCondition(() => tracked.clicks === 1);
});

test("reward auto collect follows the latest button when it is re-rendered during the click delay", async () => {
    const dom = createRewardDom({}, { clickDelayMs: 500 });
    const scope = createRewardScope(dom);
    const first = createScreenshotRewardButton(dom);
    const originalQuerySelectorAll = scope.querySelectorAll.bind(scope);
    let initialFullScans = 0;
    scope.querySelectorAll = (selector) => {
        if (selector === candidateSelector) initialFullScans += 1;
        return originalQuerySelectorAll(selector);
    };

    scope.appendChild(first.button);
    await waitForCondition(() => initialFullScans >= 1);

    const replacement = createScreenshotRewardButton(dom);
    first.button.replaceWith(replacement.button);

    await waitForCondition(() => replacement.clicks === 1, { timeoutMs: 1800 });
    assert.equal(first.clicks, 0);
    assert.equal(replacement.button.getAttribute("data-bcra-clicked"), "1");
});

test("reward auto collect treats a reused button with a new reward amount as a new claim", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const tracked = createScreenshotRewardButton(dom);

    scope.appendChild(tracked.button);
    await waitForCondition(() => tracked.clicks === 1);

    tracked.button.querySelector("span").textContent = "2시간 시청 통나무 파워 배달 완료!";
    tracked.button.lastChild.nodeValue = "200 받기";

    await waitForCondition(() => tracked.clicks === 2);
    await wait(400);
    assert.equal(tracked.clicks, 2);
    assert.equal(tracked.button.getAttribute("data-bcra-clicked"), "1");
});

test("a pending reward cannot click in an aside that lost the live chat id", async () => {
    const dom = createRewardDom({}, { clickDelayMs: 400 });
    const first = createRewardScope(dom);
    const next = dom.window.document.createElement("aside");
    first.after(next);
    const oldReward = createScreenshotRewardButton(dom);
    const newReward = createScreenshotRewardButton(dom, { hours: 2 });
    first.append(oldReward.button);
    next.append(newReward.button);
    let scanned = false;
    const query = first.querySelectorAll.bind(first);
    first.querySelectorAll = (selector) => {
        if (selector === candidateSelector) scanned = true;
        return query(selector);
    };
    await waitForCondition(() => scanned);
    first.removeAttribute("id");
    next.id = "aside-chatting";
    await waitForCondition(() => oldReward.clicks || newReward.clicks);
    assert.deepEqual([oldReward.clicks, newReward.clicks], [0, 1]);
    assert.equal(oldReward.button.hasAttribute("data-bcra-clicked"), false);
});

test("reward auto collect reschedules a pending reward when the live route changes in place", async () => {
    const dom = createRewardDom({}, { clickDelayMs: 500 });
    const scope = createRewardScope(dom);
    const tracked = createScreenshotRewardButton(dom);
    const originalQuerySelectorAll = scope.querySelectorAll.bind(scope);
    let initialFullScans = 0;
    scope.querySelectorAll = (selector) => {
        if (selector === candidateSelector) initialFullScans += 1;
        return originalQuerySelectorAll(selector);
    };

    scope.appendChild(tracked.button);
    await waitForCondition(() => initialFullScans >= 1);

    dom.window.history.pushState({}, "", "/live/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));

    await waitForCondition(() => tracked.clicks === 1, { timeoutMs: 1800 });
    await wait(400);
    assert.equal(tracked.clicks, 1);
});

test("leaving live chat stops reward clicks even before the old aside disappears and returning resumes them", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const first = createScreenshotRewardButton(dom);
    scope.append(first.button);
    await waitForCondition(() => first.clicks === 1);

    dom.window.history.pushState({}, "", "/lives");
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    const late = createScreenshotRewardButton(dom, { hours: 2, amount: 200 });
    scope.append(late.button);
    // The old DOM survives a complete 250 ms rewards scan and the fixture's immediate click timer.
    await wait(420);
    assert.deepEqual([first.clicks, late.clicks], [1, 0]);

    scope.remove();
    dom.window.history.pushState({}, "", "/live/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/chat");
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    const next = createScreenshotRewardButton(dom);
    createRewardScope(dom).append(next.button);
    await waitForCondition(() => next.clicks === 1);
    assert.deepEqual([first.clicks, late.clicks], [1, 0]);
});

test("a live channel change does not click an unchanged completed button again or block a new channel's button", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const previous = createScreenshotRewardButton(dom);
    scope.append(previous.button);
    await waitForCondition(() => previous.clicks === 1);
    dom.window.history.pushState({}, "", "/live/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    // Give the new route's first scan time to inspect the previous, still-connected button.
    await wait(420);
    assert.equal(previous.clicks, 1);
    const next = createScreenshotRewardButton(dom);
    previous.button.replaceWith(next.button);
    await waitForCondition(() => next.clicks === 1);
    assert.equal(previous.clicks, 1);
});

test("pagehide pauses pending rewards and BFCache return honors completed button and API claims", async () => {
    const methods = [];
    const dom = createRewardDom(
        {},
        {
            clickDelayMs: 300,
            fetchImpl: async (_url, options = {}) => {
                methods.push(options.method || "GET");
                return createJsonResponse({
                    content: { claims: [{ amount: 300, claimId: "saved", claimType: "FOLLOW" }] },
                });
            },
        }
    );
    const scope = createRewardScope(dom);
    const completed = createScreenshotRewardButton(dom);
    scope.append(completed.button);
    await waitForCondition(() => completed.clicks === 1);
    const pending = createScreenshotRewardButton(dom, { hours: 2 });
    scope.append(pending.button);
    dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pagehide", { persisted: true }));
    // Let one full scan and the delayed click expire while the document is parked.
    await wait(720);
    assert.equal(pending.clicks, 0);
    assert.deepEqual(methods, ["GET", "PUT"]);
    dom.window.dispatchEvent(new dom.window.PageTransitionEvent("pageshow", { persisted: true }));
    await waitForCondition(() => pending.clicks === 1);
    assert.equal(completed.clicks, 1);
    assert.deepEqual(methods, ["GET", "PUT", "GET"]);
});

for (const navigate of [true, false]) {
    test(`the reward observer releases detached rows after ${navigate ? "leaving live" : "losing the chat aside"}`, async () => {
        const dom = createRewardDom();
        if (!navigate) releaseDisconnectedTargets(dom.window);
        async function closeChat() {
            const scope = createRewardScope(dom);
            const reward = createScreenshotRewardButton(dom);
            scope.append(reward.button);
            const log = dom.window.document.createElement("div");
            log.setAttribute("role", "log");
            for (let i = 0; i < 150; i++) log.append(dom.window.document.createElement("div"));
            scope.append(log);
            await waitForCondition(() => reward.clicks === 1);
            const rows = [...log.children].map((row) => new WeakRef(row));
            scope.remove();
            if (navigate) {
                dom.window.history.pushState({}, "", "/lives");
                dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
            }
            return rows;
        }
        const rows = await closeChat();
        // Reconnection (160 ms) and completed signature grace (750 ms) have both elapsed.
        await wait(1100);
        // jsdom caches the last query root and mouse event separately from the runtime.
        const { body } = dom.window.document;
        body.querySelectorAll(candidateSelector);
        body.dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true }));
        assert.equal(await countRetainedReferences(rows), 0);
        if (!navigate) {
            const next = createScreenshotRewardButton(dom);
            createRewardScope(dom).append(next.button);
            await waitForCondition(() => next.clicks === 1);
        }
    });
}

test("unrelated settings do not rescan all reward candidates after the initial pass", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const original = scope.querySelectorAll.bind(scope);
    let scans = 0;
    scope.querySelectorAll = (selector) => {
        if (selector === candidateSelector) scans++;
        return original(selector);
    };
    await waitForCondition(() => scans === 1);
    dom.window.chrome.testState.emitSyncChange({ skipSeconds: 12 });
    // Wait past the full scan throttle so a redundant schedule would be observed.
    await wait(420);
    assert.equal(scans, 1);
    const next = createScreenshotRewardButton(dom);
    scope.append(next.button);
    await waitForCondition(() => next.clicks === 1);
    assert.equal(scans, 1);
});

test("changing a live query or hash does not poll claims or rescan chat before the next channel", async () => {
    const requests = [];
    const dom = createRewardDom(
        {},
        {
            fetchImpl: async (url) => {
                requests.push(String(url));
                return createJsonResponse({ content: { claims: [] } });
            },
        }
    );
    const scope = createRewardScope(dom);
    const query = scope.querySelectorAll.bind(scope);
    let scans = 0;
    scope.querySelectorAll = (selector) => {
        if (selector === candidateSelector) scans++;
        return query(selector);
    };
    const go = (path) => {
        dom.window.history.pushState({}, "", path);
        dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    };
    await waitForCondition(() => scans === 1 && requests.length === 1);
    go("?from=search");
    await wait(30);
    go("#chat");
    // The original route observer would have scheduled a scan and immediate GET by now.
    await wait(420);
    assert.deepEqual([requests.length, scans], [1, 1]);
    go("/live/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    await waitForCondition(() => scans === 2 && requests.length === 2);
    assert.match(requests[1], /\/channels\/b{32}\/log-power$/);
});

test("reward auto collect releases a completed reward after it stays hidden past the grace period", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const wrapper = dom.window.document.createElement("div");
    const tracked = createScreenshotRewardButton(dom);

    wrapper.appendChild(tracked.button);
    scope.appendChild(wrapper);
    await waitForCondition(() => tracked.clicks === 1);

    wrapper.hidden = true;
    await wait(900);
    wrapper.hidden = false;

    await waitForCondition(() => tracked.clicks === 2);
    assert.equal(tracked.button.getAttribute("data-bcra-clicked"), "1");
});

test("reward auto collect ignores 통나무 claim buttons outside the live chat scope", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const tracked = createScreenshotRewardButton(dom);
    const control = createScreenshotRewardButton(dom);

    dom.window.document.body.appendChild(tracked.button);
    scope.appendChild(control.button);
    await waitForCondition(() => control.clicks === 1);
    await wait(350);

    assert.equal(tracked.clicks, 0);
    assert.equal(tracked.button.hasAttribute("data-bcra-clicked"), false);
});

test("reward auto collect ignores generic claim buttons without a 통나무 signal", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const tracked = createTrackedButton(dom, "받기");
    const control = createScreenshotRewardButton(dom);

    scope.append(tracked.button, control.button);
    await waitForCondition(() => control.clicks === 1);
    await wait(350);

    assert.equal(tracked.clicks, 0);
    assert.equal(tracked.button.hasAttribute("data-bcra-clicked"), false);
});

test("ordinary chat nickname buttons never schedule delayed reward scans", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const control = createScreenshotRewardButton(dom);
    scope.append(control.button);
    await waitForCondition(() => control.clicks === 1);
    const log = dom.window.document.createElement("div");
    log.setAttribute("role", "log");
    scope.append(log);
    const schedule = dom.window.setTimeout.bind(dom.window);
    let scans = 0;
    dom.window.setTimeout = (callback, delay, ...args) => {
        scans++;
        return schedule(callback, delay, ...args);
    };
    for (let i = 0; i < 14; i++) {
        const nickname = dom.window.document.createElement("button");
        nickname.type = "button";
        nickname.className = "_nickname_test_6";
        nickname.setAttribute("aria-haspopup", "true");
        log.append(nickname);
        await Promise.resolve();
        nickname.setAttribute("aria-label", "프로필");
    }
    await Promise.resolve();
    assert.equal(scans, 0);
    const next = createScreenshotRewardButton(dom, { hours: 2 });
    scope.append(next.button);
    // The click itself schedules separate route checks, so count only the mutation turn.
    await Promise.resolve();
    assert.equal(scans, 1);
    await waitForCondition(() => next.clicks === 1);
});

test("chat text additions leave existing buttons alone while inserted and hydrated rewards inside a log still work", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const { document } = dom.window;
    const log = document.createElement("div");
    log.setAttribute("role", "log");
    const control = createScreenshotRewardButton(dom);
    log.innerHTML = '<button type="button" aria-haspopup="true">프로필</button>'.repeat(30);
    scope.append(log, control.button);
    await waitForCondition(() => control.clicks === 1);

    let existingScans = 0,
        broadScans = 0;
    const query = log.querySelectorAll.bind(log);
    log.querySelectorAll = (selector) => {
        existingScans++;
        return query(selector);
    };
    const row = document.createElement("div");
    const rowQuery = row.querySelectorAll.bind(row);
    row.querySelectorAll = (selector) => {
        if (selector === candidateSelector) broadScans++;
        return rowQuery(selector);
    };
    const notice = createScreenshotRewardButton(dom, { hours: 2 });
    const late = createScreenshotRewardButton(dom, { hours: 3 });
    const label = late.button.firstElementChild;
    const text = label.textContent;
    label.textContent = "";
    const menu = createScreenshotRewardButton(dom, { hours: 4 });
    menu.button.setAttribute("aria-haspopup", "true");
    row.append(menu.button, notice.button, late.button);
    log.append("새 메시지", row);
    await waitForCondition(() => notice.clicks === 1);
    assert.equal(late.clicks, 0);
    label.append(text);
    await waitForCondition(() => late.clicks === 1);
    assert.deepEqual([notice.clicks, late.clicks, menu.clicks], [1, 1, 0]);
    assert.deepEqual([existingScans, broadScans], [0, 0]);
});

test("reward auto collect scans only mutated candidates after the initial aside pass", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const wrapper = dom.window.document.createElement("div");
    wrapper.hidden = true;
    const hiddenReward = createScreenshotRewardButton(dom);
    const textContentDescriptor = Object.getOwnPropertyDescriptor(dom.window.Node.prototype, "textContent");
    let genericTextReads = 0;
    const originalQuerySelectorAll = scope.querySelectorAll.bind(scope);
    let fullCandidateScans = 0;
    scope.querySelectorAll = (selector) => {
        if (selector === candidateSelector) fullCandidateScans += 1;
        return originalQuerySelectorAll(selector);
    };

    for (let index = 0; index < 80; index += 1) {
        const genericButton = createTrackedButton(dom, `일반 채팅 버튼 ${index}`).button;
        Object.defineProperty(genericButton, "textContent", {
            configurable: true,
            get() {
                genericTextReads += 1;
                return textContentDescriptor.get.call(this);
            },
        });
        wrapper.appendChild(genericButton);
    }
    wrapper.appendChild(hiddenReward.button);
    scope.appendChild(wrapper);
    await waitForCondition(() => fullCandidateScans >= 1);
    fullCandidateScans = 0;

    const originalWrapperQuerySelectorAll = wrapper.querySelectorAll.bind(wrapper);
    let descendantCandidateScans = 0;
    wrapper.querySelectorAll = (selector) => {
        if (selector === candidateSelector) descendantCandidateScans += 1;
        return originalWrapperQuerySelectorAll(selector);
    };
    wrapper.hidden = false;
    await waitForCondition(() => hiddenReward.clicks === 1);

    assert.equal(fullCandidateScans, 0);
    assert.equal(descendantCandidateScans, 0);
    assert.equal(genericTextReads, 80);
});

test("reward auto collect does not immediately repeat the same re-rendered reward", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const first = createScreenshotRewardButton(dom);

    scope.appendChild(first.button);
    await waitForCondition(() => first.clicks === 1);

    first.button.remove();
    const second = createScreenshotRewardButton(dom);
    scope.appendChild(second.button);
    await wait(450);

    assert.equal(first.clicks, 1);
    assert.equal(second.clicks, 0);
});

test("reward auto collect stops observer and pending clicks when the option is disabled", async () => {
    const dom = createRewardDom({}, { clickDelayMs: 500 });
    const scope = createRewardScope(dom);
    const first = createScreenshotRewardButton(dom);
    const originalQuerySelectorAll = scope.querySelectorAll.bind(scope);
    let initialFullScans = 0;
    scope.querySelectorAll = (selector) => {
        if (selector === candidateSelector) initialFullScans += 1;
        return originalQuerySelectorAll(selector);
    };

    scope.appendChild(first.button);
    await waitForCondition(() => initialFullScans >= 1);

    dom.window.chrome.testState.emitSyncChange({ rewardAutoCollectEnabled: false });
    await wait(650);

    const second = createScreenshotRewardButton(dom);
    scope.appendChild(second.button);
    await wait(450);

    assert.equal(first.clicks, 0);
    assert.equal(second.clicks, 0);
    assert.equal(first.button.hasAttribute("data-bcra-clicked"), false);
    assert.equal(second.button.hasAttribute("data-bcra-clicked"), false);
});

test("reward auto collect leaves the observed collapsed ranking and verification badges alone", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    // 2026-09-09 Flame live: the collapsed button contains both ranking slides,
    // including a verified channel badge and the log-power ranking text.
    const ranking = createTrackedButton(
        dom,
        "0등강소연인증 마크치즈60,0001등라이트닝카운텨치즈50,0002등DK99치즈44,8700등섹시여캠이호종통나무 파워4,032"
    );
    ranking.button.className = "_ranking_button_wl8bq_141 _is_shrunk_wl8bq_148";
    ranking.button.setAttribute("aria-expanded", "false");
    const badge = createTrackedButton(dom, "통나무 인증 마크");
    const reward = createScreenshotRewardButton(dom);
    scope.append(ranking.button, badge.button, reward.button);
    await waitForCondition(() => reward.clicks === 1);
    await wait(350);
    assert.equal(ranking.clicks, 0);
    assert.equal(badge.clicks, 0);
    assert.equal(ranking.button.hasAttribute("data-bcra-clicked"), false);
    ranking.button.remove();
    const remounted = trackButton(ranking.button.cloneNode(true));
    remounted.button.textContent += " 1등통나무받기통나무 파워3,668";
    scope.append(remounted.button);
    await wait(650);
    assert.equal(remounted.clicks, 0, "a ranking nickname containing claim words must not trigger collection");
    assert.equal(remounted.button.getAttribute("aria-expanded"), "false");
});

test("reward auto collect rejects matching words outside verified reward structures", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const impostors = ["통나무 받기", "1시간 시청 인증", "1시간 시청 통나무 파워 배달 완료!100 받기"].map((text) =>
        createTrackedButton(dom, text)
    );
    const nickname = createScreenshotRewardButton(dom);
    nickname.button.setAttribute("aria-haspopup", "true");
    impostors.push(nickname);
    const dialog = dom.window.document.createElement("div");
    dialog.setAttribute("role", "alertdialog");
    dialog.innerHTML =
        '<ul><li><span>닉네임 1시간 시청 보상</span><button type="button" class="_button_nsb6t_140">100 파워</button></li></ul>';
    const fakePower = trackButton(dialog.querySelector("button"));
    impostors.push(fakePower);
    scope.append(...impostors.slice(0, -1).map((item) => item.button), dialog);
    const real = createScreenshotRewardButton(dom);
    scope.append(real.button);
    await waitForCondition(() => real.clicks === 1);
    await wait(350);
    for (const item of impostors) {
        assert.equal(item.clicks, 0);
        assert.equal(item.button.hasAttribute("data-bcra-clicked"), false);
    }
});

test("reward auto collect revalidates reward structure before a delayed click", async () => {
    const dom = createRewardDom({}, { clickDelayMs: 500 });
    const scope = createRewardScope(dom);
    const reward = createScreenshotRewardButton(dom);
    scope.append(reward.button);
    await wait(300);
    reward.button.querySelector("svg").remove();
    await wait(650);
    assert.equal(reward.clicks, 0);
    assert.equal(reward.button.hasAttribute("data-bcra-clicked"), false);

    const control = createScreenshotRewardButton(dom, { amount: 200 });
    scope.append(control.button);
    await waitForCondition(() => control.clicks === 1);
    assert.equal(reward.clicks, 0);
});

test("reward auto collect leaves unrelated option changes to the poll timer instead of re-requesting log-power", async () => {
    const requests = [];
    const dom = createRewardDom(
        {},
        {
            fetchImpl: async (url, options = {}) => {
                const method = options.method || "GET";
                requests.push({ method, url: String(url) });
                if (method === "GET") {
                    return createJsonResponse({
                        content: { claims: [{ amount: 300, claimId: "pending-claim", claimType: "FOLLOW" }] },
                    });
                }
                // The claim stays unrecorded, so any extra check would also repeat this PUT.
                return createJsonResponse({}, { ok: false, status: 500 });
            },
        }
    );

    await waitForCondition(() => requests.some((request) => request.method === "PUT"));
    await wait(50);
    assert.deepEqual(
        requests.map((request) => request.method),
        ["GET", "PUT"]
    );

    for (const ambientIntensity of [20, 30, 40, 50, 70]) {
        dom.window.chrome.testState.emitSyncChange({ ambientIntensity });
        await wait(30);
    }
    assert.deepEqual(
        requests.map((request) => request.method),
        ["GET", "PUT"],
        "unrelated options must not add log-power checks or claim retries before the 30 second poll"
    );

    // Contrast: an off→on transition still checks right away.
    dom.window.chrome.testState.emitSyncChange({ rewardAutoCollectEnabled: false });
    await wait(30);
    dom.window.chrome.testState.emitSyncChange({ rewardAutoCollectEnabled: true });
    await waitForCondition(() => requests.filter((request) => request.method === "GET").length === 2);
});

test("reward auto collect clicks watch reward buttons hidden only by chat input auto-hide without opening the input", async () => {
    const dom = createRewardDom({ chatInputAutoHideEnabled: true });
    const scope = createRewardScope(dom);
    const inputArea = dom.window.document.createElement("div");
    inputArea.className = "_area_nu1j9_49";
    makeVisible(inputArea);
    scope.appendChild(inputArea);
    evalRepoScript(dom, "features", "chatInputAutoHide.js");
    await waitForCondition(() => inputArea.getAttribute("data-bcia-input") === "1");
    assert.equal(scope.getAttribute("data-bcia-active"), "1");

    // 1) Notice button inside collapsed chat input auto-hide inherits pointer-events: none and should still be clicked.
    const wrapper = dom.window.document.createElement("div");
    wrapper.className = "_container_1v78k_1";
    const notice = createScreenshotRewardButton(dom);
    wrapper.appendChild(notice.button);
    inputArea.appendChild(wrapper);

    assert.equal(dom.window.getComputedStyle(notice.button).pointerEvents, "none");
    await waitForCondition(() => notice.clicks === 1 && notice.button.getAttribute("data-bcra-clicked") === "1");
    assert.equal(scope.hasAttribute("data-bcia-open"), false);

    // 2) A button explicitly disabled via inline/CSS pointer-events: none or hidden ancestor must still be ignored.
    const siteStyle = dom.window.document.createElement("style");
    siteStyle.textContent = `
        .site-pointer-blocked-btn { pointer-events: none !important; }
        .site-pointer-blocked-ancestor { pointer-events: none; }
    `;
    dom.window.document.head.appendChild(siteStyle);

    const ownBlocked = createScreenshotRewardButton(dom, { hours: 2, amount: 200 });
    ownBlocked.button.style.pointerEvents = "none";
    const cssBlocked = createScreenshotRewardButton(dom, { hours: 5, amount: 500 });
    cssBlocked.button.classList.add("site-pointer-blocked-btn");
    const cssBlockedAncestor = dom.window.document.createElement("div");
    cssBlockedAncestor.className = "site-pointer-blocked-ancestor";
    const cssBlockedChild = createScreenshotRewardButton(dom, { hours: 6, amount: 600 });
    cssBlockedAncestor.appendChild(cssBlockedChild.button);
    const hiddenAncestor = dom.window.document.createElement("div");
    hiddenAncestor.style.display = "none";
    const hiddenChild = createScreenshotRewardButton(dom, { hours: 3, amount: 300 });
    hiddenAncestor.appendChild(hiddenChild.button);
    const outsideBlocked = createScreenshotRewardButton(dom, { hours: 4, amount: 400 });
    outsideBlocked.button.style.pointerEvents = "none";

    inputArea.append(ownBlocked.button, cssBlocked.button, cssBlockedAncestor, hiddenAncestor);
    scope.appendChild(outsideBlocked.button);
    await wait(350);

    assert.equal(ownBlocked.clicks, 0);
    assert.equal(cssBlocked.clicks, 0);
    assert.equal(cssBlockedChild.clicks, 0);
    assert.equal(hiddenChild.clicks, 0);
    assert.equal(outsideBlocked.clicks, 0);

    // A site rule on the input itself must survive checking the extension's inherited pointer block.
    inputArea.classList.add("site-pointer-blocked-ancestor");
    const inputBlocked = createScreenshotRewardButton(dom, { hours: 7, amount: 700 });
    inputArea.append(inputBlocked.button);
    await wait(350);
    assert.equal(inputBlocked.clicks, 0);
    inputArea.classList.remove("site-pointer-blocked-ancestor");
    await waitForCondition(() => inputBlocked.clicks === 1);
    assert.equal(scope.hasAttribute("data-bcia-open"), false);
    // Verify the auto-hide CSS rule's pointer-events: none was faithfully restored after checks.
    assert.equal(dom.window.getComputedStyle(notice.button).pointerEvents, "none");
});

test("reward auto collect rescans cached reward buttons when data-bcia-open changes on aside", async () => {
    const dom = createRewardDom();
    const scope = createRewardScope(dom);
    const style = dom.window.document.createElement("style");
    style.textContent = `
        aside#aside-chatting:not([data-bcia-open="1"]) .delayed-reward-host {
            pointer-events: none !important;
        }
    `;
    dom.window.document.head.appendChild(style);

    const host = dom.window.document.createElement("div");
    host.className = "delayed-reward-host";
    const notice = createScreenshotRewardButton(dom);
    host.appendChild(notice.button);
    scope.appendChild(host);

    await wait(350);
    assert.equal(notice.clicks, 0);

    scope.setAttribute("data-bcia-open", "1");
    await waitForCondition(() => notice.clicks === 1 && notice.button.getAttribute("data-bcra-clicked") === "1");
});
