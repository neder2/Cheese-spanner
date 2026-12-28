const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const {
    createDom,
    evalRepoScript,
    dispatch,
    queryOption,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const repoRoot = path.join(__dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

function buildPlayerMarkup({ kind = "live", wide = false, beforeplay = false, pip = false } = {}) {
    const id = kind === "live" ? "live_player_layout" : "player_layout";
    const typeClass = kind === "live" ? "type_live" : "type_vod";
    const hostClasses = ["chzzk_player", typeClass, "has_shortcut", wide ? "is_large" : "", pip ? "pip_mode" : ""]
        .filter(Boolean)
        .join(" ");
    const pzpClasses = ["pzp", "pzp-pc", beforeplay ? "pzp-pc--beforeplay" : "pzp-pc--playing"].join(" ");
    const btnClasses = [
        "pzp-viewmode-button",
        "pzp-pc-viewmode-button",
        "pzp-pc__viewmode-button",
        "pzp-button",
        wide ? "pzp-button--clicked" : "",
    ]
        .filter(Boolean)
        .join(" ");
    const label = wide ? "좁은 화면" : "넓은 화면";
    const checked = wide ? ' checked=""' : "";
    return [
        `<div id="${id}" class="${hostClasses}">`,
        `<div class="${pzpClasses}">`,
        '<video class="webplayer-internal-video" src="blob:https://chzzk.naver.com/stream-1"></video>',
        '<div class="pzp-pc__bottom-buttons-right">',
        `<button type="button" class="${btnClasses}" aria-label="${label}"${checked}>${label}</button>`,
        '<button type="button" class="pzp-pc__fullscreen-button" aria-label="전체 화면">전체 화면</button>',
        "</div>",
        "</div>",
        "</div>",
    ].join("");
}

function wireNativeViewmodeToggle(doc) {
    let clicks = 0;
    doc.addEventListener("click", (event) => {
        const button =
            event.target instanceof doc.defaultView.Element ? event.target.closest(".pzp-pc__viewmode-button") : null;
        if (!button) return;
        clicks += 1;
        const host = button.closest(".chzzk_player");
        const nextWide = host ? !host.classList.contains("is_large") : !button.hasAttribute("checked");
        if (host) host.classList.toggle("is_large", nextWide);
        button.classList.toggle("pzp-button--clicked", nextWide);
        if (nextWide) {
            button.setAttribute("checked", "");
            button.setAttribute("aria-label", "좁은 화면");
        } else {
            button.removeAttribute("checked");
            button.setAttribute("aria-label", "넓은 화면");
        }
    });
    return () => clicks;
}

function createFixture(
    t,
    {
        url = "https://chzzk.naver.com/live/aaaa1111bbbb2222cccc3333dddd4444",
        html = `<!doctype html><body><style>.pzp-pc--beforeplay .pzp-pc__viewmode-button,.pzp-pc--ended .pzp-pc__viewmode-button,.pzp-pc--fullscreen .pzp-pc__viewmode-button{display:none}.pzp-pc__viewmode-button{display:flex;opacity:0}</style>${buildPlayerMarkup()}</body>`,
        options = {},
    } = {}
) {
    const dom = new JSDOM(html, { url, pretendToBeVisual: true, runScripts: "outside-only" });
    const w = dom.window;
    const doc = w.document;
    const activeTimers = new Set();
    const nativeSetTimeout = w.setTimeout.bind(w);
    const nativeClearTimeout = w.clearTimeout.bind(w);
    w.setTimeout = (fn, delay, ...args) => {
        const id = nativeSetTimeout(
            (...cbArgs) => {
                activeTimers.delete(id);
                fn(...cbArgs);
            },
            delay,
            ...args
        );
        activeTimers.add(id);
        return id;
    };
    w.clearTimeout = (id) => {
        activeTimers.delete(id);
        nativeClearTimeout(id);
    };
    t.after(() => {
        w.CheeseSpanner?.autoWideScreen?.stop?.();
        for (const id of activeTimers) nativeClearTimeout(id);
        activeTimers.clear();
        dom.window.close();
    });
    const listeners = new Set();
    let runtimeId = "cheese-spanner";
    let current = null;
    w.chrome = {
        runtime: {
            get id() {
                return runtimeId;
            },
        },
        storage: {
            sync: {
                get(_keys, cb) {
                    cb(current);
                },
            },
            onChanged: {
                addListener(fn) {
                    listeners.add(fn);
                },
                removeListener(fn) {
                    listeners.delete(fn);
                },
            },
        },
    };
    w.eval(read("shared", "settings.js"));
    current = w.CheeseSpannerSettings.normalizeOptions(options);
    for (const file of [
        ["shared", "legacyIdentifiers.js"],
        ["shared", "data", "dateTime.js"],
        ["shared", "data", "titleHistory.js"],
        ["shared", "data", "request.js"],
        ["shared", "data", "requestCache.js"],
        ["shared", "data", "comments.js"],
        ["shared", "data", "watchHistoryReader.js"],
        ["shared", "data", "watchRanges.js"],
        ["shared", "data.js"],
        ["content.js"],
    ]) {
        w.eval(read(...file));
    }

    const patchVideoRect = (root = doc) => {
        for (const video of root.querySelectorAll("video")) {
            video.getBoundingClientRect = () => ({
                width: 1280,
                height: 720,
                left: 0,
                top: 0,
                right: 1280,
                bottom: 720,
            });
        }
    };
    patchVideoRect();
    const clickCount = wireNativeViewmodeToggle(doc);
    w.eval(read("features", "autoWideScreen.js"));

    return {
        w,
        doc,
        clickCount,
        patchVideoRect,
        host: () => doc.querySelector(".chzzk_player"),
        player: () => doc.querySelector(".pzp-pc"),
        video: () => doc.querySelector("video.webplayer-internal-video"),
        button: () => doc.querySelector(".pzp-pc__viewmode-button"),
        isWide: () => Boolean(doc.querySelector(".chzzk_player")?.classList.contains("is_large")),
        navigate(pathname) {
            w.history.pushState({}, "", pathname);
            w.dispatchEvent(new w.CustomEvent("cheese-spanner:routechange", { detail: { source: "pushState" } }));
        },
        changeOptions(patch) {
            const changes = {};
            for (const [key, newValue] of Object.entries(patch)) {
                changes[key] = { oldValue: current[key], newValue };
            }
            current = w.CheeseSpannerSettings.normalizeOptions({ ...current, ...patch });
            for (const fn of [...listeners]) fn(changes, "sync");
        },
        loseContext() {
            runtimeId = "";
        },
    };
}

test("live and VOD auto wide-screen options default off, stay independent in options UI, and register in isolated world", (t) => {
    const dom = createDom("options.html", "options.html");
    t.after(() => dom.window.close());
    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "options.js");

    const { document, CheeseSpannerSettings } = dom.window;
    for (const key of ["liveAutoWideScreenEnabled", "vodAutoWideScreenEnabled"]) {
        assert.equal(CheeseSpannerSettings.DEFAULT_OPTIONS[key], false, key);
        assert.equal(CheeseSpannerSettings.FEATURE_KEYS.includes(key), true, key);
        const input = queryOption(document, key);
        assert.ok(input, key);
        assert.equal(input.type, "checkbox");
        assert.equal(input.checked, false);
        assert.equal(input.closest("[data-depends-on]"), null);
        assert.equal(input.closest(".option-group")?.dataset.optionGroup, "player-auto");
    }

    const search = document.getElementById("settingsSearch");
    search.value = "넓은 화면";
    dispatch(dom, search, "input");
    assert.equal(queryOption(document, "liveAutoWideScreenEnabled").closest(".search-miss"), null);
    assert.equal(queryOption(document, "vodAutoWideScreenEnabled").closest(".search-miss"), null);

    const manifest = JSON.parse(read("manifest.json"));
    const isolated = manifest.content_scripts.find((entry) => entry.world !== "MAIN");
    assert.ok(isolated.js.includes("features/autoWideScreen.js"));
    assert.ok(isolated.js.indexOf("content.js") < isolated.js.indexOf("features/autoWideScreen.js"));
});

test("stays off by default and applies live vs VOD toggles independently", async (t) => {
    const offLive = createFixture(t);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(offLive.isWide(), false);
    assert.equal(offLive.clickCount(), 0);

    const liveOnlyOnVod = createFixture(t, {
        url: "https://chzzk.naver.com/video/16836394",
        html: `<!doctype html><body>${buildPlayerMarkup({ kind: "vod" })}</body>`,
        options: { liveAutoWideScreenEnabled: true, vodAutoWideScreenEnabled: false },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(liveOnlyOnVod.isWide(), false);
    assert.equal(liveOnlyOnVod.clickCount(), 0);

    const vodOnlyOnLive = createFixture(t, {
        options: { liveAutoWideScreenEnabled: false, vodAutoWideScreenEnabled: true },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(vodOnlyOnLive.isWide(), false);
    assert.equal(vodOnlyOnLive.clickCount(), 0);

    const liveOn = createFixture(t, {
        options: { liveAutoWideScreenEnabled: true, vodAutoWideScreenEnabled: false },
    });
    await waitForCondition(() => liveOn.isWide());
    assert.equal(liveOn.clickCount(), 1);

    const vodOn = createFixture(t, {
        url: "https://chzzk.naver.com/video/16836394",
        html: `<!doctype html><body>${buildPlayerMarkup({ kind: "vod" })}</body>`,
        options: { liveAutoWideScreenEnabled: false, vodAutoWideScreenEnabled: true },
    });
    await waitForCondition(() => vodOn.isWide());
    assert.equal(vodOn.clickCount(), 1);
});

test("waits for beforeplay and live ad breaks to clear before entering wide screen once", async (t) => {
    const f = createFixture(t, {
        html: `<!doctype html><body><style>.pzp-pc--beforeplay .pzp-pc__viewmode-button{display:none}.pzp-pc__viewmode-button{display:flex;opacity:0}</style><div id="preAdPlayerWrapper"><video></video></div>${buildPlayerMarkup({ beforeplay: true })}</body>`,
        options: { liveAutoWideScreenEnabled: true },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(f.isWide(), false);
    assert.equal(f.clickCount(), 0);

    // Clearing beforeplay while preroll ad wrapper is still mounted keeps waiting.
    f.player().classList.remove("pzp-pc--beforeplay");
    f.player().classList.add("pzp-pc--playing");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(f.isWide(), false);
    assert.equal(f.clickCount(), 0);

    // Removing the live preroll wrapper allows wide mode to activate even while controls opacity is 0.
    f.doc.getElementById("preAdPlayerWrapper").remove();
    await waitForCondition(() => f.isWide());
    assert.equal(f.clickCount(), 1);
});

test("preserves already-wide broadcasts and never overrides a manual return to default view", async (t) => {
    const alreadyWide = createFixture(t, {
        html: `<!doctype html><body>${buildPlayerMarkup({ wide: true })}</body>`,
        options: { liveAutoWideScreenEnabled: true },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(alreadyWide.isWide(), true);
    assert.equal(alreadyWide.clickCount(), 0);

    const f = createFixture(t, {
        options: { liveAutoWideScreenEnabled: true },
    });
    await waitForCondition(() => f.isWide());
    assert.equal(f.clickCount(), 1);

    // User manually clicks viewmode button to exit wide screen.
    f.button().click();
    assert.equal(f.isWide(), false);
    assert.equal(f.clickCount(), 2);

    // Player mutations, query/hash updates on the same channel, and unrelated option edits must not re-force wide mode.
    f.player().classList.toggle("pzp-pc--controls");
    f.navigate("/live/aaaa1111bbbb2222cccc3333dddd4444?tab=chat");
    f.changeOptions({ volumeWheelStep: 10 });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(f.isWide(), false);
    assert.equal(f.clickCount(), 2);
});

test("handles SPA browse pip round-trips and ignores outgoing stale players until the new channel mounts or loads", async (t) => {
    const f = createFixture(t, {
        options: { liveAutoWideScreenEnabled: true },
    });
    await waitForCondition(() => f.isWide());
    assert.equal(f.clickCount(), 1);

    // Leave to /lives with CHZZK mini-player (pip_mode) resetting wide mode to false.
    f.host().classList.remove("is_large");
    f.host().classList.add("pip_mode");
    f.button().removeAttribute("checked");
    f.button().classList.remove("pzp-button--clicked");
    f.button().setAttribute("aria-label", "넓은 화면");
    f.navigate("/lives");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(f.isWide(), false);
    assert.equal(f.clickCount(), 1);

    // Returning to the same channel exits pip_mode and re-applies wide screen.
    f.host().classList.remove("pip_mode");
    f.navigate("/live/aaaa1111bbbb2222cccc3333dddd4444");
    await waitForCondition(() => f.isWide());
    assert.equal(f.clickCount(), 2);

    // User manually returns to normal screen, then clicks an offline channel B before React unmounts A's player.
    f.button().click();
    assert.equal(f.isWide(), false);
    assert.equal(f.clickCount(), 3);

    f.navigate("/live/bbbb2222cccc3333dddd4444eeee5555");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(f.isWide(), false, "must not click outgoing channel A player before channel B mounts or loads");
    assert.equal(f.clickCount(), 3);

    // Now channel B mounts a fresh player -> switches channel B to wide screen once.
    f.host().outerHTML = buildPlayerMarkup({ kind: "live", wide: false });
    f.patchVideoRect();
    await waitForCondition(() => f.isWide());
    assert.equal(f.clickCount(), 4);

    // Reused player across channel B -> channel C waits for new media load before applying wide screen.
    f.button().click();
    assert.equal(f.isWide(), false);
    assert.equal(f.clickCount(), 5);

    f.navigate("/live/cccc3333dddd4444eeee5555ffff6666");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(f.isWide(), false);
    assert.equal(f.clickCount(), 5);

    f.video().setAttribute("src", "blob:https://chzzk.naver.com/stream-2");
    f.video().dispatchEvent(new f.w.Event("loadstart", { bubbles: false }));
    await waitForCondition(() => f.isWide());
    assert.equal(f.clickCount(), 6);
});

test("skips simple live, chat popup, subframes, fullscreen, PiP, and supports live option enablement", async (t) => {
    for (const excludedUrl of [
        "https://chzzk.naver.com/live/aaaa1111bbbb2222cccc3333dddd4444/simple",
        "https://chzzk.naver.com/live/aaaa1111bbbb2222cccc3333dddd4444/chat",
        "https://chzzk.naver.com/clips/clip123",
        "https://chzzk.naver.com/lives",
    ]) {
        const skipped = createFixture(t, {
            url: excludedUrl,
            options: { liveAutoWideScreenEnabled: true, vodAutoWideScreenEnabled: true },
        });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(skipped.clickCount(), 0, excludedUrl);
    }

    // Subframes (window.top !== window) never initialize autoWideScreen.
    const parentFixture = createFixture(t, { options: { liveAutoWideScreenEnabled: false } });
    const iframe = parentFixture.doc.createElement("iframe");
    parentFixture.doc.body.append(iframe);
    const subWin = iframe.contentWindow;
    subWin.CheeseSpanner = { utils: parentFixture.w.CheeseSpanner.utils };
    subWin.CheeseSpannerSettings = parentFixture.w.CheeseSpannerSettings;
    subWin.eval(read("features", "autoWideScreen.js"));
    assert.equal(subWin.CheeseSpanner.autoWideScreen, undefined);

    // Fullscreen and native Picture-in-Picture block auto wide-screen clicks.
    const inFullscreen = createFixture(t, {
        html: `<!doctype html><body>${buildPlayerMarkup()}</body>`,
        options: { liveAutoWideScreenEnabled: false },
    });
    inFullscreen.player().classList.add("pzp-pc--fullscreen");
    inFullscreen.changeOptions({ liveAutoWideScreenEnabled: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(inFullscreen.clickCount(), 0);

    const inPip = createFixture(t, {
        options: { liveAutoWideScreenEnabled: false },
    });
    Object.defineProperty(inPip.doc, "pictureInPictureElement", {
        configurable: true,
        get: () => inPip.video(),
    });
    inPip.changeOptions({ liveAutoWideScreenEnabled: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(inPip.clickCount(), 0);

    // Enabling the option while already watching switches the current broadcast once; context loss stops cleanly.
    const liveToggle = createFixture(t, {
        options: { liveAutoWideScreenEnabled: false },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(liveToggle.isWide(), false);

    liveToggle.changeOptions({ liveAutoWideScreenEnabled: true });
    await waitForCondition(() => liveToggle.isWide());
    assert.equal(liveToggle.clickCount(), 1);

    liveToggle.button().click();
    assert.equal(liveToggle.isWide(), false);
    liveToggle.loseContext();
    liveToggle.navigate("/live/dddd4444eeee5555ffff6666aaaa1111");
    liveToggle.host().outerHTML = buildPlayerMarkup({ kind: "live", wide: false });
    liveToggle.patchVideoRect();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(liveToggle.isWide(), false);
});
