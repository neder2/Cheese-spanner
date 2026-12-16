const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const repoRoot = path.join(__dirname, "..");

function readRepoFile(...parts) {
    return fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
}

test("context cleanup runs once after the original extension id is lost, even on re-entry", (t) => {
    const dom = new JSDOM("<body></body>", { runScripts: "outside-only" });
    t.after(() => dom.window.close());
    const w = dom.window;
    w.chrome = { runtime: { id: "original" } };
    w.eval(readRepoFile("content.js"));
    const { createContextLossGuard } = w.CheeseSpanner.utils;
    let cleanups = 0;
    let dormantCleanups = 0;
    const hiddenGuard = createContextLossGuard(() => dormantCleanups++);
    const stopIfLost = createContextLossGuard(() => {
        cleanups++;
        assert.equal(stopIfLost(), true);
    });
    assert.equal(stopIfLost(), false);
    w.chrome.runtime = { id: "original" };
    assert.equal(stopIfLost(), false);
    assert.equal(cleanups, 0);
    delete w.chrome.runtime.id;
    assert.equal(stopIfLost(), true);
    assert.equal(dormantCleanups, 1, "hidden features release even when they receive no more mutations");
    assert.equal(hiddenGuard(), true);
    w.chrome.runtime.id = "original";
    assert.equal(stopIfLost(), true);
    assert.equal(cleanups, 1);
    const next = createContextLossGuard(() => cleanups++);
    assert.equal(next(), false);
    w.chrome.runtime.id = "different";
    assert.equal(next(), true);
    assert.equal(cleanups, 2);
});

test("a context lost during an observer callback cannot restart document watching or queue another scan", async (t) => {
    for (const stage of ["waiting", "handoff", "mutation", "ignore", "filter"]) {
        await t.test(stage, async (t) => {
            const dom = new JSDOM("<body><aside></aside></body>", { runScripts: "outside-only" });
            const { window } = dom;
            const { document } = window;
            t.after(() => window.close());
            const active = new Set();
            window.MutationObserver = class extends window.MutationObserver {
                observe(node, options) {
                    super.observe(node, options);
                    active.add(this);
                }
                disconnect() {
                    super.disconnect();
                    active.delete(this);
                }
            };
            window.chrome = { runtime: { id: "installed" } };
            window.eval(readRepoFile("content.js"));
            const { createContextLossGuard, createMutationObserverSync } = window.CheeseSpanner.utils;
            const log = document.createElement("div");
            log.setAttribute("role", "log");
            const aside = document.querySelector("aside");
            if (stage !== "waiting") aside.append(log);
            const events = [];
            const stopIfLost = createContextLossGuard(() => {
                events.push("cleanup");
                observer.disconnectAll();
            });
            const observer = createMutationObserverSync({
                target: "aside [role=log]",
                onObserved: () => {
                    if (stage === "waiting") stopIfLost();
                    else if (!window.chrome.runtime.id) events.push("reinstalled");
                },
                onTargetLost: () => stopIfLost(),
                onBodyReady: () => events.push("ready"),
                onMutations: () => {
                    if (stage === "mutation") stopIfLost();
                },
                shouldIgnoreMutations: () => {
                    if (stage === "ignore") stopIfLost();
                    return false;
                },
                shouldSchedule: () => {
                    if (stage === "ignore") events.push("filtered");
                    if (stage === "filter") stopIfLost();
                    return true;
                },
                schedule: () => events.push("scheduled"),
            });
            delete window.chrome.runtime.id;
            if (stage === "waiting") aside.append(log);
            else if (stage === "handoff") log.replaceWith(log.cloneNode());
            else log.append("새 메시지");
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(active.size, 0, "no target or document observer remains after cleanup");
            assert.deepEqual(events, ["cleanup"]);
        });
    }
});

test("player and popup observers skip repeated chat rows without hiding mixed batches or moved videos", (t) => {
    const dom = new JSDOM(
        '<aside id="aside-chatting"><div role="log"><span>chat</span></div><footer></footer></aside>' +
            '<aside id="vod-aside"><div role="log"></div></aside><aside id="sidebar"></aside><main></main>',
        { runScripts: "outside-only" }
    );
    t.after(() => dom.window.close());
    const w = dom.window;
    w.eval(readRepoFile("content.js"));
    const { playerMutations, outsideMessageLogs } = w.CheeseSpanner.utils;
    const [live, vod] = w.document.querySelectorAll('[role="log"]');
    const sidebar = w.document.querySelector("#sidebar");
    const footer = w.document.querySelector("footer");
    const main = w.document.querySelector("main");
    const text = live.firstChild.firstChild;
    const closest = t.mock.method(live, "closest");
    const repeated = Array.from({ length: 150 }, () => ({ target: live }));
    const chat = [...repeated, { target: text }, { target: vod }];
    assert.deepEqual(playerMutations(chat), []);
    assert.equal(closest.mock.callCount(), 1, "same list target is only checked once per pass");
    const mixed = [...chat, { target: footer }, { target: main }, { target: sidebar }, { target: live }];
    assert.deepEqual(playerMutations(mixed), [{ target: main }]);
    assert.deepEqual(outsideMessageLogs(mixed), [{ target: footer }, { target: main }, { target: sidebar }]);
    const video = w.document.createElement("video");
    sidebar.append(video);
    const moved = { target: main, type: "childList", removedNodes: [video] };
    assert.deepEqual(playerMutations([{ target: sidebar }, moved]), [moved]);
    main.append(live);
    assert.deepEqual(playerMutations(repeated), repeated, "panel ownership is never cached across batches");
    assert.deepEqual(outsideMessageLogs(repeated), repeated);
});

test("live route parsing rejects malformed URI escapes without throwing", () => {
    const dom = new JSDOM("<!doctype html><body></body>", {
        url: "https://chzzk.naver.com/",
        runScripts: "outside-only",
    });
    dom.window.eval(readRepoFile("content.js"));

    const { getLiveChannelIdFromPath } = dom.window.CheeseSpanner.utils;
    assert.equal(getLiveChannelIdFromPath("/live/%E0%A4%A"), "");
    assert.equal(getLiveChannelIdFromPath("/live/%"), "");
    assert.equal(getLiveChannelIdFromPath("/live/%2F"), "");
    assert.equal(getLiveChannelIdFromPath("/live/%ED%85%8C%EC%8A%A4%ED%8A%B8"), "테스트");
    dom.window.close();
});

test("main video selection excludes native ad media and extension previews during replacement", (t) => {
    const dom = new JSDOM(
        '<!doctype html><video id="main"></video><div data-role="gvAdContainerEl"><video id="gv"></video></div><div data-role="imaAdContainerEl"><video id="ima"></video></div><div id="midAdPlayerWrapper"><video id="midPlayer"></video></div><div data-bcfp-tooltip="1"><video></video></div>' +
            // Live pre-roll (2026-11-05 public bundle): the IMA content video placeholder beside the ad container.
            '<div id="preAdPlayerWrapper"><video id="preAdContentPlayer"></video><div id="preAdVideoContainer"></div></div>',
        { url: "https://chzzk.naver.com/video/123", runScripts: "outside-only" }
    );
    t.after(() => dom.window.close());
    const w = dom.window;
    const main = w.document.getElementById("main");
    for (const video of w.document.querySelectorAll("video"))
        video.getBoundingClientRect = () => ({ width: video === main ? 320 : 1920, height: 1080 });
    w.eval(readRepoFile("content.js"));
    assert.equal(w.CheeseSpanner.utils.getMainVideoElement(), main);
    main.remove();
    assert.equal(w.CheeseSpanner.utils.getMainVideoElement(), null, "ads never become the fallback main video");
    const replacement = w.document.createElement("video");
    w.document.body.append(replacement);
    assert.equal(w.CheeseSpanner.utils.getMainVideoElement(), replacement);
});

test("native ad break signal follows the pre-roll mount and the mid-roll wrapper display", (t) => {
    const dom = new JSDOM("<!doctype html><body></body>", {
        url: "https://chzzk.naver.com/live/test-channel",
        runScripts: "outside-only",
    });
    t.after(() => dom.window.close());
    const w = dom.window;
    w.eval(readRepoFile("content.js"));
    const { isNativeAdBreakActive, NATIVE_AD_MEDIA_SELECTOR } = w.CheeseSpanner.utils;
    assert.equal(typeof isNativeAdBreakActive, "function");
    assert.equal(isNativeAdBreakActive(), false);

    // The mid-roll wrapper stays mounted and shows the ad break through its display.
    const mid = w.document.createElement("div");
    mid.id = "midAdPlayerWrapper";
    mid.style.display = "none";
    mid.innerHTML = '<video id="midPlayer"></video><div id="midAdVideoContainer"></div>';
    w.document.body.append(mid);
    assert.equal(isNativeAdBreakActive(), false, "a hidden mid-roll wrapper is not an ad break");
    mid.style.display = "block";
    assert.equal(isNativeAdBreakActive(), true, "a shown mid-roll wrapper is an ad break");
    mid.style.display = "none";
    assert.equal(isNativeAdBreakActive(), false, "the break ends when the wrapper hides again");

    // The pre-roll wrapper is mounted only for the pre-roll.
    const pre = w.document.createElement("div");
    pre.id = "preAdPlayerWrapper";
    pre.innerHTML = '<video id="preAdContentPlayer"></video><div id="preAdVideoContainer"></div>';
    w.document.body.append(pre);
    assert.equal(isNativeAdBreakActive(), true, "a mounted pre-roll wrapper is an ad break");
    pre.remove();
    assert.equal(isNativeAdBreakActive(), false, "the pre-roll ends at its unmount");

    for (const selector of [
        '[data-role="imaAdContainerEl"]',
        '[data-role="gvAdContainerEl"]',
        "#preAdPlayerWrapper",
        "#midAdPlayerWrapper",
    ]) {
        assert.ok(String(NATIVE_AD_MEDIA_SELECTOR).includes(selector), selector);
    }
});

test("a VOD ad break is an ad break for playback keys but not a live one for player buttons", (t) => {
    // 2026-11-05 public bundle: VOD IMA/GV ads play inside the player and mark its pzp root pzp-pc--adbreak.
    const dom = new JSDOM(
        '<!doctype html><body><div class="pzp pzp-pc" id="root"><video id="main"></video>' +
            '<div data-role="imaAdContainerEl"><video id="ad"></video></div></div></body>',
        { url: "https://chzzk.naver.com/video/123", runScripts: "outside-only" }
    );
    t.after(() => dom.window.close());
    const w = dom.window;
    w.eval(readRepoFile("content.js"));
    const { isNativeAdBreakActive, isLiveAdBreakActive } = w.CheeseSpanner.utils;
    const root = w.document.getElementById("root");
    assert.equal(isNativeAdBreakActive(), false);
    root.classList.add("pzp-pc--adbreak");
    assert.equal(isNativeAdBreakActive(), true, "the main player's ad break class marks the break");
    assert.equal(isLiveAdBreakActive(), false, "a VOD ad inside the player is not a live wrapper break");
    root.classList.remove("pzp-pc--adbreak");
    assert.equal(isNativeAdBreakActive(), false);

    // An ad break class on an unrelated player (e.g. a nested preview) does not mark the main one.
    const other = w.document.createElement("div");
    other.className = "pzp pzp-pc pzp-pc--adbreak";
    w.document.body.append(other);
    assert.equal(isNativeAdBreakActive(), false, "another player's ad break is ignored");
});

test("visible area ignores detached, hidden, and zero-sized controls", (t) => {
    const dom = new JSDOM("<!doctype html><body></body>", {
        url: "https://chzzk.naver.com/",
        runScripts: "outside-only",
    });
    t.after(() => dom.window.close());
    const w = dom.window;
    w.eval(readRepoFile("content.js"));
    const { getVisibleArea } = w.CheeseSpanner.utils;
    const control = w.document.createElement("button");
    control.getBoundingClientRect = () => ({ width: 40, height: 20 });
    assert.equal(getVisibleArea(control), 0);
    w.document.body.append(control);
    assert.equal(getVisibleArea(control), 800);
    for (const style of ["display: none", "visibility: hidden"]) {
        control.style.cssText = style;
        assert.equal(getVisibleArea(control), 0);
    }
    control.style.cssText = "";
    control.getBoundingClientRect = () => ({ width: 0, height: 20 });
    assert.equal(getVisibleArea(control), 0);
    assert.equal(getVisibleArea(null), 0);
    assert.equal(getVisibleArea(w.document.createTextNode("control")), 0);
});
