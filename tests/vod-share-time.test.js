const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const {
    createFakeChrome,
    dispatchTrusted,
    evalRepoScript,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const siteOrigin = "https://chzzk.naver.com";
const id = "cheese-spanner-vod-share-time";
const nativeRow = '<div class="spi_copyurl"><button class="_spi_copyurl">URL복사</button></div>';

async function fixture(t, { route = "/video/123?currentTime=4&from=chat#comment", enabled = true } = {}) {
    const dom = new JSDOM(
        `<body class="spi_stop_scrolling">
            <div data-bcmv-video><video></video></div>
            <div id="player_layout"><div class="pzp-pc pzp-pc--vod">
                <div data-role="imaAdContainerEl"><video></video></div>
                <video id="main"></video>
            </div></div>
            <button class="naver-splugin" id="spi_button" data-url="${siteOrigin}${route}">공유하기</button>
            <div id="naver-splugin-wrap"><div class="_spi_card_ly">${nativeRow}<button>닫기</button></div></div>
        </body>`,
        { url: siteOrigin + route, runScripts: "outside-only", pretendToBeVisual: true }
    );
    const w = dom.window;
    const doc = w.document;
    t.after(() => {
        w.CheeseSpanner?.vodShareTime?.stop();
        w.close();
    });
    const writes = [];
    w.navigator.clipboard = { writeText: async (value) => writes.push(value) };
    w.chrome = createFakeChrome({ sync: { vodShareTimeEnabled: enabled } });
    const video = doc.getElementById("main");
    function media(el, time, src) {
        Object.defineProperties(el, {
            readyState: { configurable: true, value: 4 },
            duration: { configurable: true, value: 61200 },
            currentSrc: { configurable: true, value: src },
        });
        el.currentTime = time;
    }
    media(video, 83.72, "blob:first");
    for (const path of ["shared/settings.js", "content.js", "shared/uiTheme.js", "features/vodShareTime.js"])
        evalRepoScript(dom, ...path.split("/"));
    await new Promise((resolve) => w.CheeseSpannerSettings.getOptions(resolve));
    const button = () => doc.getElementById(id);
    return {
        w,
        doc,
        video,
        writes,
        media,
        button,
        share: doc.getElementById("spi_button"),
        wrap: doc.getElementById("naver-splugin-wrap"),
        click(target = button()) {
            dispatchTrusted(target, new w.MouseEvent("click", { bubbles: true }));
        },
        go(path) {
            w.history.pushState({}, "", path);
            w.dispatchEvent(new w.Event("popstate"));
        },
        toggle(value) {
            w.chrome.testState.sync.vodShareTimeEnabled = value;
            for (const listener of w.chrome.testState.storageChangeListeners)
                listener({ vodShareTimeEnabled: { newValue: value } }, "sync");
        },
    };
}

test("the new row tracks the main VOD and only a trusted click copies the current whole second", async (t) => {
    const { w, doc, button, video, click, writes } = await fixture(t);
    const native = doc.querySelector("._spi_copyurl");
    assert.equal(native.parentElement.nextElementSibling, button());
    assert.equal(button().type, "button");
    assert.equal(button().querySelector("time").textContent, "00:01:23");
    let nativeClicks = 0;
    native.addEventListener("click", () => nativeClicks++);
    click(native);
    button().click();
    assert.equal(nativeClicks, 1);
    assert.deepEqual(writes, []);
    video.currentTime = 3661;
    video.dispatchEvent(new w.Event("timeupdate"));
    assert.equal(button().querySelector("time").textContent, "01:01:01");
    video.currentTime = 3662.98;
    click();
    await waitForCondition(() => button().textContent.includes("링크 복사됨"));
    assert.deepEqual(writes, [siteOrigin + "/video/123?currentTime=3662"]);
    assert.match(button().textContent, /링크 복사됨.*01:01:02/);
    assert.equal(video.currentTime, 3662.98);
    assert.equal(w.location.search, "?currentTime=4&from=chat");
    video.currentTime = 0;
    click();
    assert.equal(writes[1], siteOrigin + "/video/123?currentTime=0");
});

test("a closed, rebuilt, disabled or unrelated share dialog cannot use the previous action", async (t) => {
    const { doc, button, click, wrap, share, toggle, go, writes } = await fixture(t, { enabled: false });
    assert.equal(button(), null);
    toggle(true);
    const old = button();
    wrap.style.display = "none";
    await Promise.resolve();
    assert.equal(button(), null);
    wrap.style.display = "block";
    await Promise.resolve();
    assert.ok(button() && button() !== old);
    const card = wrap.firstElementChild;
    card.innerHTML = nativeRow;
    await Promise.resolve();
    assert.equal(doc.querySelectorAll("#" + id).length, 1);
    click(old);
    share.dataset.url = "https://other.example/video/123";
    click();
    assert.equal(button(), null);
    share.dataset.url = siteOrigin + "/video/123";
    await Promise.resolve();
    assert.ok(button());
    toggle(false);
    assert.equal(button(), null);
    toggle(true);
    assert.ok(button());
    go("/live/other");
    assert.equal(button(), null);
    doc.body.classList.toggle("spi_stop_scrolling");
    await Promise.resolve();
    assert.equal(button(), null);
    assert.deepEqual(writes, []);
});

test("ads, invalid positions, replaced players and stale routes cannot contribute a timestamp", async (t) => {
    const { w, doc, video, go, share, media, button, click, writes } = await fixture(t);
    const player = video.parentElement;
    player.classList.add("pzp-pc--beforeplay");
    video.currentTime = 0;
    await Promise.resolve();
    assert.ok(button().disabled);
    click();
    player.classList.remove("pzp-pc--beforeplay");
    player.classList.add("pzp-pc--adbreak");
    click();
    assert.ok(button().disabled);
    player.classList.remove("pzp-pc--adbreak");
    await Promise.resolve();
    assert.equal(button().disabled, false);
    video.currentTime = 61201;
    click();
    assert.deepEqual(writes, []);
    video.currentTime = 58;
    go("/video/456");
    assert.equal(button(), null);
    share.dataset.url = siteOrigin + "/video/456";
    await Promise.resolve();
    assert.ok(button().disabled);
    click();
    const next = doc.createElement("video");
    media(next, 51, "blob:second");
    video.replaceWith(next);
    next.dispatchEvent(new w.Event("loadedmetadata"));
    assert.equal(button().disabled, false);
    click();
    assert.deepEqual(writes, [siteOrigin + "/video/456?currentTime=51"]);
});

test("clipboard failures are visible, pending writes do not repeat or affect a reopened dialog", async (t) => {
    const { w, button, click, toggle } = await fixture(t);
    w.navigator.clipboard.writeText = async () => {
        throw new Error("denied");
    };
    click();
    await waitForCondition(() => button().textContent.includes("복사 실패"));
    assert.match(button().textContent, /복사 실패/);
    let pending;
    let calls = 0;
    w.navigator.clipboard.writeText = () => {
        calls++;
        return new Promise((resolve) => (pending = resolve));
    };
    click();
    click();
    assert.equal(calls, 1);
    toggle(false);
    toggle(true);
    pending();
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(button().textContent, /현재 시간 링크 복사/);
    w.dispatchEvent(new w.Event("pagehide"));
    assert.equal(button(), null);
    w.dispatchEvent(new w.Event("pageshow"));
    assert.ok(button());
});
