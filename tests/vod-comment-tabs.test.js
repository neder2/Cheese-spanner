const { dataScripts } = require("./helpers/data-scripts.js");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { createFakeChrome, dispatchTrusted } = require("./helpers/extension-page-fixture.js");
const { waitForCondition: waitForSharedCondition } = require("./helpers/wait-for-condition.js");

const ROOT = path.resolve(__dirname, "..");
const AUTO_DISMISSAL_KEY = "cheese-spanner:vod-comment-auto-chapters-dismissed:12345";

function evalRepoScript(dom, ...parts) {
    dom.window.eval(fs.readFileSync(path.join(ROOT, ...parts), "utf8"));
}

function politeCopyLiterals(source) {
    const literals = [];
    for (const match of source.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
        if (/(?:[가-힣](?<![필주개중수소강요])요|(?:습|합|됩|입)니다|십시오)(?=[.?!…\s]|$)/.test(match[2]))
            literals.push(match[2]);
    }
    return literals;
}

// Colors must come from the shared CHZZK theme (shared/uiTheme.js), not from a local light/dark fallback table.
function assertSharedThemePalette(css) {
    assert.doesNotMatch(css, /var\(--bct-[\w-]+,/, "shared theme variables carry no local fallback");
    assert.doesNotMatch(
        css,
        /var\(--(?:sem|Content|Surface|Background|Border)-/,
        "palette reads CHZZK tokens only through --bct-*"
    );
    assert.doesNotMatch(
        css,
        /(?:html\[dark\]|body\[theme="dark"\]|\.theme_dark) #cheese-spanner-vod-comment-(?:panel|aside|tabs)/,
        "no theme-specific palette blocks"
    );
    assert.doesNotMatch(css, /color-scheme:\s*light/, "the panel inherits CHZZK's root color-scheme");
    const withoutAllowed = css.replace(/url\("[^"]*"\)/g, "");
    assert.doesNotMatch(withoutAllowed, /#[0-9a-f]{3,8}\b|rgba?\(/i, "no static color fallback");
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, reject, resolve };
}

function apiComment(
    id,
    content,
    {
        attaches = null,
        buffCount = null,
        createdDate = "20260104225405",
        hideByCleanBot = false,
        nickname = `작성자 ${id}`,
        profileImageUrl = null,
        writer = false,
    } = {}
) {
    const row = {
        comment: {
            attaches,
            commentId: id,
            content,
            createdDate,
            deleted: false,
            hideByCleanBot,
        },
        user: {
            profileImageUrl,
            userIdHash: `user-${id}`,
            userNickname: nickname,
            writer,
        },
    };
    if (Number.isFinite(buffCount)) row.buffNerf = { buffCount, nerfCount: 0 };
    return row;
}

function apiContent({ active = true, best = [], next = null, rows = [], totalCount = rows.length } = {}) {
    return {
        bestComments: best,
        commentActive: active,
        comments: {
            commentCount: totalCount,
            data: rows,
            page: { next, prev: null },
            totalCount,
        },
    };
}

function chatAsideHtml({ includeLog = true } = {}) {
    return [
        '<aside id="vod-aside">',
        '<div class="native-chat-container">',
        '<div class="native-chat-header" style="height:44px">',
        '<h2 style="font-family:Arial,sans-serif;font-size:17px;font-weight:700;line-height:22px;letter-spacing:-0.2px">라이브 채팅 다시보기</h2>',
        '<button id="native-close" type="button">닫기</button>',
        "</div>",
        includeLog ? '<div class="native-chat-log" role="log">현재 채팅</div>' : "",
        "</div>",
        "</aside>",
    ].join("");
}

function createFixture({
    chrome,
    fetchComments,
    includeAside = true,
    includeLog = true,
    initialOptions = {},
    nativeCommentsHtml = null,
    videoNo = "12345",
    trackLifecycle = false,
    withIdleCallback = true,
    withIntersectionObserver = false,
} = {}) {
    const pageHtml = includeAside
        ? [
              '<section id="player-layout"><video id="video"></video>',
              chatAsideHtml({ includeLog }),
              "</section>",
              `<main id="below-player">${nativeCommentsHtml ?? "하단 댓글 DOM 없음"}</main>`,
          ]
        : [
              '<section id="player-layout"><div class="native-vod-wrapper">',
              '<div class="native-player-row"><div id="player_layout"><video id="video"></video></div></div>',
              '<div class="native-content-row">',
              `<main class="native-content-left" id="below-player">${
                  nativeCommentsHtml ?? "하단 댓글 DOM 없음"
              }</main>`,
              '<div class="native-vod-column" style="margin-top:-378px">',
              '<div class="native-vod-list"><div class="native-vod-header"><h2 style="font-family:Verdana,sans-serif;font-size:18px;font-weight:650;line-height:24px;letter-spacing:-0.4px">영상 더보기</h2></div>',
              "<ul><li>다음 VOD</li></ul></div></div></div>",
              "</div></section>",
          ];
    const dom = new JSDOM(["<!doctype html><html><head></head><body>", ...pageHtml, "</body></html>"].join(""), {
        url: `https://chzzk.naver.com/video/${videoNo}`,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    const { window } = dom;
    const { document } = window;
    if (chrome) window.chrome = chrome;
    document.body.style.fontFamily = "system-ui, sans-serif";
    const options = { vodCommentTabsEnabled: true, vodCommentAutoChaptersEnabled: true, ...initialOptions };
    const optionListeners = [];
    const routeListeners = [];
    const requests = [];
    const intersectionObservers = [];
    const idleCallbacks = [];
    const lifecycle = {
        adapterAttach: 0,
        adapterDetach: 0,
        adapterRefresh: 0,
        idleCancel: 0,
        viewDestroy: 0,
    };
    const video = document.getElementById("video");
    const mediaState = { currentTime: 100, paused: false };

    if (withIdleCallback) {
        let nextIdleId = 1;
        window.requestIdleCallback = (callback) => {
            const record = { callback, cancelled: false, id: nextIdleId };
            nextIdleId += 1;
            idleCallbacks.push(record);
            return record.id;
        };
        window.cancelIdleCallback = (id) => {
            const record = idleCallbacks.find((entry) => entry.id === id);
            if (record && !record.cancelled) {
                record.cancelled = true;
                lifecycle.idleCancel += 1;
            }
        };
    }

    Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => mediaState.currentTime,
        set: (value) => {
            mediaState.currentTime = Number(value);
        },
    });
    Object.defineProperty(video, "duration", { configurable: true, get: () => 7200 });
    Object.defineProperty(video, "paused", { configurable: true, get: () => mediaState.paused });

    const aside = document.getElementById("vod-aside");
    const container = document.querySelector(".native-chat-container");
    const header = document.querySelector(".native-chat-header");
    if (aside && container && header) {
        aside.getBoundingClientRect = () => ({
            bottom: 540,
            height: 540,
            left: 0,
            right: 353,
            top: 0,
            width: 353,
        });
        container.getBoundingClientRect = () => ({
            bottom: 1803,
            height: 1803,
            left: 0,
            right: 353,
            top: 0,
            width: 353,
        });
        header.getBoundingClientRect = () => ({
            bottom: 44,
            height: 44,
            left: 0,
            right: 353,
            top: 0,
            width: 353,
        });
    }

    if (withIntersectionObserver) {
        window.IntersectionObserver = class FakeIntersectionObserver {
            constructor(callback, observerOptions) {
                this.callback = callback;
                this.options = observerOptions;
                this.targets = [];
                this.disconnected = false;
                intersectionObservers.push(this);
            }
            observe(target) {
                this.targets.push(target);
            }
            disconnect() {
                this.disconnected = true;
                this.targets = [];
            }
            trigger(isIntersecting = true) {
                this.callback(this.targets.map((target) => ({ isIntersecting, target })));
            }
        };
    }

    window.CheeseSpannerSettings = {
        normalizeOptions: () => ({ ...options }),
    };
    for (const file of dataScripts) evalRepoScript(dom, ...file.split("/"));
    evalRepoScript(dom, "content.js");
    const fetchPage = window.CheeseSpanner.utils.fetchChzzkCommentPage;
    window.CheeseSpanner = {
        utils: {
            ...window.CheeseSpanner.utils,
            bindFeatureOptions(callback) {
                optionListeners.push(callback);
                callback({ ...options });
                return () => {};
            },
            async fetchChzzkCommentPage(request) {
                requests.push(request);
                if (fetchComments) return fetchComments(request, requests.length - 1, fetchPage);
                return apiContent();
            },
            getMainVideoElement: () => document.querySelector("video"),
            getVodVideoNoFromPath(pathname = window.location.pathname) {
                return pathname.match(/^\/video\/([^/?#]+)/)?.[1] || "";
            },
            injectStyleOnce(id, css) {
                if (document.getElementById(id)) return;
                const style = document.createElement("style");
                style.id = id;
                style.textContent = css;
                document.head.appendChild(style);
            },
            isVodRoute: () => /^\/video(?:\/|$)/.test(window.location.pathname),
            startPageChangeDetection(callback) {
                routeListeners.push(callback);
                return () => {};
            },
        },
    };

    evalRepoScript(dom, "shared", "uiTheme.js");
    evalRepoScript(dom, "features", "vodComments", "model.js");
    evalRepoScript(dom, "features", "vodComments", "repository.js");
    evalRepoScript(dom, "features", "vodComments", "nativeAdapter.js");
    evalRepoScript(dom, "features", "vodComments", "view.js");
    evalRepoScript(dom, "features", "vodComments", "chapters.js");
    if (trackLifecycle) {
        const nativeAdapterModule = window.CheeseSpanner.vodComments.nativeAdapter;
        const viewModule = window.CheeseSpanner.vodComments.view;
        window.CheeseSpanner.vodComments.nativeAdapter = Object.freeze({
            createNativeAdapter(config) {
                const adapter = nativeAdapterModule.createNativeAdapter(config);
                return Object.freeze({
                    ...adapter,
                    attach(...args) {
                        lifecycle.adapterAttach += 1;
                        return adapter.attach(...args);
                    },
                    detach(...args) {
                        lifecycle.adapterDetach += 1;
                        return adapter.detach(...args);
                    },
                    refresh(...args) {
                        lifecycle.adapterRefresh += 1;
                        return adapter.refresh(...args);
                    },
                });
            },
        });
        window.CheeseSpanner.vodComments.view = Object.freeze({
            createCommentView(config) {
                const view = viewModule.createCommentView(config);
                return Object.freeze({
                    ...view,
                    destroy(...args) {
                        lifecycle.viewDestroy += 1;
                        return view.destroy(...args);
                    },
                });
            },
        });
    }
    evalRepoScript(dom, "features", "vodCommentTabs.js");

    return {
        document,
        dom,
        intersectionObservers,
        lifecycle,
        mediaState,
        options,
        requests,
        video,
        window,
        runIdleCallbacks() {
            const pending = idleCallbacks.splice(0);
            for (const record of pending) {
                if (!record.cancelled) record.callback({ didTimeout: false, timeRemaining: () => 50 });
            }
            return pending.filter((record) => !record.cancelled).length;
        },
        emitOptions(patch) {
            Object.assign(options, patch);
            optionListeners.forEach((listener) => listener({ ...options }));
        },
        emitRoute(pathname) {
            window.history.pushState({}, "", pathname);
            routeListeners.forEach((listener) => listener());
        },
    };
}

function delay(ms = 0) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForCondition(predicate, { timeoutMs = 1000, intervalMs = 10 } = {}) {
    return waitForSharedCondition(predicate, { timeoutMs, intervalMs });
}

function createChapterFixture(t, rows, { chrome, fetchComments, folded = false, initialOptions = {}, videoNo } = {}) {
    const nativeRow = ([id, text]) => `<div id="commentBox-${id}">
        <div class="_header_19chc_66"><div class="_more_19chc_53"><button type="button">더보기</button>
        <ul class="_layer_19chc_155"><li><button type="button" class="_option_19chc_166">신고</button></li></ul>
        </div></div><div class="_content_19chc_40"><div class="_text_19chc_193">${text}</div></div>
    </div>`;
    const fixture = createFixture({
        chrome,
        fetchComments,
        includeAside: false,
        initialOptions: { ...initialOptions, ...(folded ? { vodCommentTabsEnabled: false } : {}) },
        nativeCommentsHtml: `<div id="commentArea">${rows.map(nativeRow).join("")}</div>`,
        videoNo,
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.window.close();
    });
    const { document, video } = fixture;
    const layout = document.getElementById("player_layout");
    const player = document.createElement("div");
    player.className = "pzp-pc pzp-pc--controls pzp-pc--seekable";
    player.innerHTML = `<div class="pzp-pc__bottom">
        <div class="pzp-pc__progress-slider" role="slider" tabindex="0"><div class="pzp-ui-slider__wrap"></div></div>
    </div>`;
    player.prepend(video);
    layout.append(player);
    if (folded) {
        player.insertAdjacentHTML(
            "afterbegin",
            '<div class="header_info"><button class="_folded_button_fixture_18">채팅 다시보기 열기</button></div>'
        );
        fixture.emitOptions({ vodCommentTabsEnabled: true });
    }
    const menuAction = (id) => document.querySelector(`#commentBox-${id} [data-bcvc-chapter-action]`);
    const controls = () => player.querySelector("[data-bcvc-chapter-controls]");
    const segments = () => [...controls().querySelectorAll(".bcvc-chapter-segment")];
    return { ...fixture, controls, menuAction, player, segments };
}

test("a hidden duplicate masks BEST text, attachments and chapters even when it arrives on a later page", async (t) => {
    const text = "0:00 시작\n0:20 추천 댓글\n0:40 마지막 장면";
    for (const delayed of [false, true]) {
        await t.test(delayed ? "later page" : "same page", async (t) => {
            const visible = apiComment(3, text, {
                buffCount: 10,
                attaches: [{ attachType: "PHOTO", attachValue: "https://nng-phinf.pstatic.net/sample.jpg" }],
            });
            const hidden = apiComment(3, "", { hideByCleanBot: true });
            const f = createChapterFixture(t, [[3, text]], {
                fetchComments: ({ offset }) =>
                    offset
                        ? apiContent({ rows: [hidden] })
                        : apiContent({
                              best: [visible],
                              rows: [apiComment(1, "대조"), ...(delayed ? [] : [hidden])],
                              next: delayed ? 1 : null,
                          }),
            });
            clickCommentTab(f.document);
            const getRow = () => f.document.querySelector("[data-bcvc-comment-key='id:3']");
            await waitForCondition(getRow);
            if (delayed) {
                await waitForCondition(f.controls);
                assert.ok(getRow().textContent.includes("추천 댓글"));
                f.document.querySelector("[data-bcvc-action='load-more']").click();
            }
            await waitForCondition(() => getRow().textContent.includes("클린봇 감지"));
            assert.equal(getRow().textContent.includes("추천 댓글"), false);
            assert.equal(getRow().querySelector(".bcvc-photo"), null);
            assert.equal(f.controls(), null);
        });
    }
});

test("a folded replay chat applies automatic chapters when the video becomes visible", async (t) => {
    const preview = '긴 댓글... <button type="button" class="_button_more_19chc_53">더보기</button>';
    const full = "0:00 시작\n0:20 추천 댓글\n0:40 마지막 장면";
    const fixture = createChapterFixture(
        t,
        [
            [1, "추천이 많은 일반 댓글"],
            [2, "0:05 다른 댓글\n0:10 중간\n0:15 끝"],
            [3, preview],
        ],
        {
            folded: true,
            initialOptions: { vodCommentAutoChaptersEnabled: false },
            fetchComments: async () =>
                apiContent({
                    best: [apiComment(1, "추천이 많은 일반 댓글", { buffCount: 120 })],
                    rows: [
                        apiComment(2, "0:05 다른 댓글\n0:10 중간\n0:15 끝", { buffCount: 5 }),
                        apiComment(3, full, { buffCount: 30 }),
                    ],
                }),
        }
    );
    const { controls, document, mediaState, menuAction, requests, segments, window } = fixture;
    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel"), null);
    assert.equal(
        fixture.runIdleCallbacks(),
        0,
        "a folded panel has no automatic-only prefetch while the switch is off"
    );
    fixture.emitOptions({ vodCommentAutoChaptersEnabled: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.equal(fixture.runIdleCallbacks(), 0);
    assert.equal(requests.length, 0);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new window.Event("visibilitychange"));
    assert.equal(fixture.runIdleCallbacks(), 1);
    await waitForCondition(controls);
    assert.deepEqual(
        segments().map((button) => button.getAttribute("aria-label")),
        ["0:00 시작", "0:20 추천 댓글", "0:40 마지막 장면"]
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].orderType, "POPULAR");
    assert.equal(mediaState.currentTime, 100);
    assert.ok(document.querySelector("#commentBox-3 ._text_19chc_193 button"), "the native comment stays collapsed");
    assert.equal(menuAction(3).textContent, "챕터 해제");
    menuAction(3).click();
    assert.equal(controls(), null);
});

test("the automatic chapter switch hides only automatic chapters and honors a saved opt-out", async (t) => {
    const full = "0:00 시작\n0:20 자동 추천\n0:40 마지막 장면";
    const fixture = createChapterFixture(t, [[1, "0:15 직접 선택"]], {
        initialOptions: { vodCommentAutoChaptersEnabled: false },
        fetchComments: () => apiContent({ best: [apiComment(1, full, { buffCount: 30 })] }),
    });
    const { controls, document, menuAction, requests, segments } = fixture;
    await waitForCondition(() => document.querySelector(".bcvc-comment[data-bcvc-comment-id='1']"));
    assert.equal(controls(), null);
    assert.equal(menuAction(1).textContent, "챕터 추가");

    fixture.emitOptions({ vodCommentAutoChaptersEnabled: true });
    await waitForCondition(controls);
    assert.equal(segments()[1].getAttribute("aria-label"), "0:20 자동 추천");
    assert.equal(requests.length, 1, "turning on the feature uses the cached first response");
    fixture.emitOptions({ vodCommentAutoChaptersEnabled: false });
    assert.equal(controls(), null);
    assert.equal(menuAction(1).textContent, "챕터 추가");
    fixture.emitOptions({ vodCommentAutoChaptersEnabled: true });
    assert.equal(segments()[1].getAttribute("aria-label"), "0:20 자동 추천");

    fixture.emitOptions({ vodCommentAutoChaptersEnabled: false });
    menuAction(1).click();
    assert.equal(segments()[1].getAttribute("aria-label"), "0:15 직접 선택");
    fixture.emitOptions({ vodCommentAutoChaptersEnabled: true });
    fixture.emitOptions({ vodCommentAutoChaptersEnabled: false });
    assert.equal(segments()[1].getAttribute("aria-label"), "0:15 직접 선택");
    menuAction(1).click();
    fixture.emitOptions({ vodCommentAutoChaptersEnabled: true });
    assert.equal(controls(), null);
});

test("dismissing automatic chapters remembers just that video in a fresh document", async (t) => {
    const chrome = createFakeChrome({ local: { existing: true } });
    const full = "0:00 시작\n0:20 자동 추천\n0:40 마지막 장면";
    const fetchComments = () => apiContent({ best: [apiComment(1, full, { buffCount: 30 })] });
    const first = createChapterFixture(t, [[1, full]], { chrome, fetchComments });
    await waitForCondition(first.controls);
    dispatchTrusted(first.menuAction(1), new first.window.MouseEvent("click", { bubbles: true }));
    assert.equal(first.controls(), null);
    await waitForCondition(() => chrome.testState.local[AUTO_DISMISSAL_KEY] === true);
    assert.deepEqual(chrome.testState.local, { existing: true, [AUTO_DISMISSAL_KEY]: true });

    const getLocal = chrome.storage.local.get.bind(chrome.storage.local);
    let finishStoredRead;
    chrome.storage.local.get = (key, callback) => {
        finishStoredRead = () => getLocal(key, callback);
    };
    const reloaded = createChapterFixture(t, [[1, full]], { chrome, fetchComments });
    await waitForCondition(() => reloaded.document.querySelector(".bcvc-comment[data-bcvc-comment-id='1']"));
    assert.equal(reloaded.controls(), null, "automatic chapters wait for the saved preference");
    finishStoredRead();
    chrome.storage.local.get = getLocal;
    await delay();
    assert.equal(reloaded.controls(), null);
    assert.equal(reloaded.menuAction(1).textContent, "챕터 추가");
    reloaded.menuAction(1).click();
    assert.ok(reloaded.controls(), "the saved preference still allows a manual selection");

    const next = createChapterFixture(t, [[1, full]], { chrome, fetchComments, videoNo: "54321" });
    await waitForCondition(next.controls);
    assert.equal(next.menuAction(1).textContent, "챕터 해제");
});

test("synthetic clicks, manual clears, and incognito dismissals do not write a video preference", async (t) => {
    const chrome = createFakeChrome();
    const full = "0:00 시작\n0:20 자동 추천\n0:40 마지막 장면";
    const fetchComments = () => apiContent({ best: [apiComment(1, full, { buffCount: 30 })] });
    const regular = createChapterFixture(t, [[1, full]], { chrome, fetchComments });
    await waitForCondition(regular.controls);
    regular.menuAction(1).click();
    assert.equal(regular.controls(), null);
    assert.equal(chrome.testState.local[AUTO_DISMISSAL_KEY], undefined);
    regular.menuAction(1).click();
    dispatchTrusted(regular.menuAction(1), new regular.window.MouseEvent("click", { bubbles: true }));
    assert.equal(regular.controls(), null);
    assert.equal(chrome.testState.local[AUTO_DISMISSAL_KEY], undefined);

    const incognitoChrome = createFakeChrome({ local: { [AUTO_DISMISSAL_KEY]: true } });
    incognitoChrome.extension = { inIncognitoContext: true };
    incognitoChrome.storage.local.set = () => assert.fail("incognito must not write a dismissal");
    const incognito = createChapterFixture(t, [[1, full]], { chrome: incognitoChrome, fetchComments });
    await waitForCondition(incognito.controls);
    dispatchTrusted(incognito.menuAction(1), new incognito.window.MouseEvent("click", { bubbles: true }));
    assert.equal(incognito.controls(), null);
});

test("a failed dismissal write keeps the current chapters cleared and exposes the storage error", async (t) => {
    const chrome = createFakeChrome();
    chrome.storage.local.set = (_, callback) => {
        chrome.runtime.lastError = { message: "Quota exceeded" };
        callback();
        delete chrome.runtime.lastError;
    };
    const full = "0:00 시작\n0:20 자동 추천\n0:40 마지막 장면";
    const fixture = createChapterFixture(t, [[1, full]], {
        chrome,
        fetchComments: () => apiContent({ best: [apiComment(1, full, { buffCount: 30 })] }),
    });
    await waitForCondition(fixture.controls);
    dispatchTrusted(fixture.menuAction(1), new fixture.window.MouseEvent("click", { bubbles: true }));
    await waitForCondition(() => fixture.document.querySelector(".bcvc-chapter-storage-error"));
    assert.equal(fixture.controls(), null);
    assert.equal(chrome.testState.local[AUTO_DISMISSAL_KEY], undefined);
});

test("a manual choice and clear take precedence over delayed and refreshed automatic candidates", async (t) => {
    const first = deferred();
    const full = "0:00 시작\n0:20 추천 댓글\n0:40 마지막 장면";
    const fixture = createChapterFixture(
        t,
        [
            [1, "0:35 직접 추가"],
            [2, full],
        ],
        {
            fetchComments: (_, index) =>
                index === 0 ? first.promise : apiContent({ best: [apiComment(3, full, { buffCount: 70 })] }),
        }
    );
    const { controls, document, menuAction, requests, segments } = fixture;
    menuAction(1).click();
    await waitForCondition(controls);
    first.resolve(apiContent({ best: [apiComment(2, full, { buffCount: 60 })] }));
    await waitForCondition(() => document.querySelector(".bcvc-comment[data-bcvc-comment-id='2']"));
    assert.equal(segments().at(-1).getAttribute("aria-label"), "0:35 직접 추가");
    menuAction(1).click();
    assert.equal(controls(), null);
    document.querySelector("[data-bcvc-action='refresh']").click();
    await waitForCondition(() => document.querySelector(".bcvc-comment[data-bcvc-comment-id='3']"));
    assert.equal(requests.length, 2);
    assert.equal(controls(), null);
});

test("automatic chapters defer to official chapters and wait for the next video's own media", async (t) => {
    const full = "0:00 시작\n0:20 추천 댓글\n0:40 마지막 장면";
    const fixture = createChapterFixture(t, [[1, full]], {
        fetchComments: ({ objectId }) =>
            apiContent({
                best: [apiComment(objectId === "12345" ? 1 : 2, full, { buffCount: 20 })],
            }),
    });
    const { controls, document, player, video, segments } = fixture;
    player.classList.add("pzp-pc--chapter");
    await waitForCondition(() => document.querySelector(".bcvc-comment[data-bcvc-comment-id='1']"));
    assert.equal(controls(), null);
    fixture.emitRoute("/video/54321");
    await waitForCondition(() => document.querySelector(".bcvc-comment[data-bcvc-comment-id='2']"));
    player.classList.remove("pzp-pc--chapter");
    await delay();
    assert.equal(controls(), null);
    const nextMedia = document.createElement("video");
    Object.defineProperty(nextMedia, "duration", { value: 60 });
    video.replaceWith(nextMedia);
    await waitForCondition(controls);
    assert.equal(segments().at(-1).getAttribute("aria-label"), "0:40 마지막 장면");
});

test("native comment menus select, replace and clear VOD chapters without changing the native seek control", async (t) => {
    const fixture = createChapterFixture(t, [
        [1, "0:03 첫 장면\n1:24:30 보스전\n2:00:00 영상 끝"],
        [2, "0:20 다른 댓글"],
        [3, "일반 댓글"],
    ]);
    const { controls, document, mediaState, menuAction, player, segments, window } = fixture;
    let slider = player.querySelector("[role='slider']");
    await waitForCondition(() => menuAction(1)?.textContent === "챕터 추가");

    assert.equal(menuAction(1).parentElement.previousElementSibling.textContent, "신고");
    assert.equal(menuAction(3), null);
    menuAction(1).click();
    assert.equal(menuAction(1).textContent, "챕터 해제");
    assert.equal(slider.nextElementSibling, controls());
    assert.deepEqual(
        segments().map((button) => button.getAttribute("aria-label")),
        ["0:00 영상 시작", "0:03 첫 장면", "1:24:30 보스전"]
    );
    assert.equal(segments()[2].querySelector(".bcvc-chapter-tooltip").textContent, "1:24:30 보스전");
    assert.equal(mediaState.currentTime, 100, "adding chapters must preserve position");
    mediaState.paused = true;
    segments()[2].click();
    assert.equal(mediaState.currentTime, 5070);
    assert.equal(mediaState.paused, true);

    const oldSlider = slider;
    slider = slider.cloneNode(true);
    slider.removeAttribute("data-bcvc-chapter-slider");
    oldSlider.replaceWith(slider);
    await waitForCondition(() => slider.nextElementSibling === controls());
    assert.equal(oldSlider.hasAttribute("data-bcvc-chapter-slider"), false);
    assert.equal(slider.getAttribute("role"), "slider");
    menuAction(2).click();
    assert.equal(menuAction(1).textContent, "챕터 추가");
    assert.equal(segments()[1].getAttribute("aria-label"), "0:20 다른 댓글");

    player.classList.add("pzp-pc--chapter");
    await waitForCondition(() => !controls() && menuAction(1)?.disabled);
    assert.equal(slider.hasAttribute("data-bcvc-chapter-slider"), false);
    assert.equal(menuAction(1).textContent, "공식 챕터 사용 중");
    assert.equal(menuAction(2).textContent, "챕터 해제");
    player.classList.remove("pzp-pc--chapter");
    await waitForCondition(controls);
    assert.equal(controls().querySelector(".bcvc-chapter-clear"), null);
    const clear = menuAction(2);
    clear.focus();
    clear.click();
    assert.equal(document.activeElement, clear);
    assert.equal(clear.textContent, "챕터 추가");
    assert.equal(controls(), null);

    menuAction(1).click();
    assert.ok(controls());
    const previousMenuAction = menuAction(1);
    fixture.emitRoute("/video/54321");
    assert.equal(controls(), null);
    previousMenuAction.click();
    assert.equal(controls(), null, "an old video's still-open menu cannot select chapters in the new video");
    assert.equal(menuAction(1), null);
    const oldMenu = document.querySelector("#commentBox-1 ul");
    oldMenu.replaceWith(oldMenu.cloneNode(true));
    await waitForCondition(() => menuAction(1)?.textContent === "챕터 추가");
    assert.equal(menuAction(1).textContent, "챕터 추가");
    menuAction(1).click();
    assert.ok(controls());
    fixture.emitOptions({ vodCommentTabsEnabled: false });
    assert.equal(menuAction(1), null);
    assert.equal(controls(), null);
    assert.equal(slider.hasAttribute("data-bcvc-chapter-slider"), false);
    assert.equal(document.getElementById("cheese-spanner-vod-comment-chapters-style"), null);
    assert.equal(window.location.pathname, "/video/54321");
});

test("selecting a collapsed native comment waits for its full text and ignores a stale expansion after navigation", async (t) => {
    const more = '<button type="button" class="_button_more_19chc_53">더보기</button>';
    const fixture = createChapterFixture(t, [
        [1, `0:03 첫 장면\n긴 댓글... ${more}`],
        [2, `앞부분에 시각이 없는 긴 댓글... ${more}`],
        [3, `타임스탬프 없는 댓글... ${more}`],
    ]);
    const { controls, document, mediaState, menuAction, segments } = fixture;
    const body = (id) => document.querySelector(`#commentBox-${id} ._text_19chc_193`);
    const onExpand = (id, callback) => body(id).querySelector("button").addEventListener("click", callback);

    onExpand(1, () =>
        queueMicrotask(() => {
            body(1).textContent = "0:03 첫 장면\n1:24:30 숨겨진 보스전";
        })
    );
    menuAction(1).click();
    assert.equal(controls(), null, "the collapsed preview must never become the selected chapters");
    await waitForCondition(controls);
    assert.deepEqual(
        segments().map((button) => button.getAttribute("aria-label")),
        ["0:00 영상 시작", "0:03 첫 장면", "1:24:30 숨겨진 보스전"]
    );
    segments().at(-1).click();
    assert.equal(mediaState.currentTime, 5070);
    menuAction(1).click();
    assert.equal(controls(), null);

    onExpand(3, () => {
        body(3).textContent = "타임스탬프 없는 댓글의 전체 본문";
    });
    menuAction(3).click();
    assert.equal(controls(), null);
    assert.equal(menuAction(3).textContent, "표시할 챕터 없음");

    let revealSecond;
    onExpand(2, () => {
        revealSecond = () => {
            body(2).textContent = "0:20 숨겨진 챕터";
        };
    });
    assert.equal(menuAction(2).textContent, "챕터 추가");
    menuAction(2).click();
    assert.equal(typeof revealSecond, "function", "a comment with all timestamps below the fold can be selected");
    fixture.emitRoute("/video/54321");
    revealSecond();
    await delay();
    assert.equal(controls(), null);
    assert.equal(menuAction(2), null);
});

test("chapter hover follows the native frame preview and only forwards hover events", async (t) => {
    const { controls, document, mediaState, menuAction, player, segments, window } = createChapterFixture(t, [
        [1, "0:03 첫 장면\n1:24:30 보스전"],
    ]);
    const slider = player.querySelector("[role='slider']");
    const preview = document.createElement("div");
    preview.className = "pzp-pc__seeking-preview";
    preview.innerHTML =
        '<div class="pzp-seeking-preview__description"><div class="pzp-seeking-preview__time"></div></div>';
    player.prepend(preview);
    const description = preview.firstElementChild;
    const previewTitle = () => description.getAttribute("data-bcvc-chapter-preview-title");
    const events = [];
    for (const type of ["mouseover", "mousemove", "mouseleave", "mousedown", "click"]) {
        slider.addEventListener(type, (event) => events.push([event.type, event.clientX, event.clientY]));
    }
    menuAction(1).click();
    await waitForCondition(controls);
    const [, first, second] = segments();
    const move = (target, clientX, buttons = 0) => {
        target.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX, clientY: 480, buttons }));
    };
    const leave = (relatedTarget = null) => {
        controls().dispatchEvent(new window.MouseEvent("mouseleave", { relatedTarget }));
    };

    move(first, 130);
    assert.equal(previewTitle(), "첫 장면");
    move(second, 920);
    assert.equal(previewTitle(), "보스전");
    move(second, 925, 1);
    assert.deepEqual(events, [
        ["mouseover", 130, 480],
        ["mousemove", 130, 480],
        ["mousemove", 920, 480],
    ]);
    assert.equal(mediaState.currentTime, 100);

    leave(slider);
    assert.equal(previewTitle(), null);
    assert.equal(events.length, 3, "crossing to native scrub space leaves the native preview available");
    move(first, 145);
    leave();
    assert.equal(previewTitle(), null);
    assert.equal(events.at(-1)[0], "mouseleave");

    move(first, 145);
    menuAction(1).click();
    assert.equal(previewTitle(), null);
    assert.equal(controls(), null);
    assert.equal(events.at(-1)[0], "mouseleave");
});

function clickCommentTab(document) {
    document.getElementById("cheese-spanner-vod-comment-comment-tab").click();
}

test("VOD split shows chat and comments together, swaps their order and retains cache and scroll across layout changes", async (t) => {
    const fixture = createFixture({
        initialOptions: { vodCommentLayout: "split", vodCommentSplitTop: "chat" },
        fetchComments: async () => apiContent({ rows: [apiComment(1, "분할 댓글")] }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.window.close();
    });
    const { document, window } = fixture;
    const chat = document.querySelector('[role="log"]');
    const parent = chat.parentElement;
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    const splitter = document.getElementById("cheese-spanner-vod-comment-splitter");
    await waitForCondition(() => panel.querySelector("[data-bcvc-comment-key='id:1']"));
    assert.equal(fixture.requests.length, 1, "split loads visible comments without a tab click");
    assert.equal(fixture.runIdleCallbacks(), 0);
    assert.equal(panel.hidden, false);
    assert.equal(splitter.hidden, false);
    assert.equal(chat.getAttribute("aria-hidden"), null);
    assert.equal(chat.parentElement, parent, "native React nodes are never reparented");
    assert.equal(parent.style.getPropertyValue("--bcvc-chat-top"), "44px");
    assert.equal(parent.style.getPropertyValue("--bcvc-chat-height"), "244px");
    assert.equal(parent.style.getPropertyValue("--bcvc-comment-top"), "296px");
    assert.equal(document.getElementById("cheese-spanner-vod-comment-tabs").getAttribute("role"), "group");
    assert.equal(document.getElementById("cheese-spanner-vod-comment-chat-tab").hidden, true);
    const row = panel.querySelector("[data-bcvc-comment-key='id:1']");
    panel.scrollTop = 132;
    panel.dispatchEvent(new window.Event("scroll"));
    chat.scrollTop = 64;
    fixture.emitOptions({ vodCommentSplitTop: "comments" });
    assert.equal(parent.style.getPropertyValue("--bcvc-comment-top"), "44px");
    assert.equal(parent.style.getPropertyValue("--bcvc-chat-top"), "296px");
    assert.equal(panel.scrollTop, 132);
    assert.equal(chat.scrollTop, 64);
    assert.equal(panel.querySelector("[data-bcvc-comment-key='id:1']"), row);
    fixture.emitOptions({ vodCommentLayout: "tabs" });
    assert.equal(panel.hidden, true);
    assert.equal(splitter.hidden, true);
    assert.equal(chat.hasAttribute("data-bcvc-split-chat"), false);
    assert.equal(document.getElementById("cheese-spanner-vod-comment-chat-tab").hidden, false);
    clickCommentTab(document);
    assert.equal(panel.hidden, false);
    assert.equal(chat.getAttribute("aria-hidden"), "true");
    assert.equal(panel.scrollTop, 132);
    fixture.emitOptions({ vodCommentLayout: "split" });
    assert.equal(chat.getAttribute("aria-hidden"), null);
    assert.equal(fixture.requests.length, 1, "changing display mode reuses the loaded comments");
    fixture.emitOptions({ vodCommentTabsEnabled: false });
    assert.equal(chat.parentElement, parent);
    assert.equal(chat.hasAttribute("data-bcvc-split-chat"), false);
    assert.equal(chat.hasAttribute("aria-hidden"), false);
    assert.equal(parent.style.getPropertyValue("--bcvc-chat-height"), "");
    assert.equal(splitter.isConnected, false);
});

test("VOD split divider resizes, clamps, cancels and retains its ratio without leaking drag listeners", (t) => {
    const fixture = createFixture({ initialOptions: { vodCommentLayout: "split" } });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.window.close();
    });
    const { document, window } = fixture;
    const splitter = document.getElementById("cheese-spanner-vod-comment-splitter");
    const container = document.querySelector(".native-chat-container");
    const pointer = (target, type, y, pointerId = 1) =>
        target.dispatchEvent(
            new window.PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                isPrimary: true,
                pointerId,
                pointerType: "mouse",
                button: 0,
                buttons: type === "pointerup" ? 0 : 1,
                clientY: y,
            })
        );
    pointer(splitter, "pointerdown", 288);
    pointer(window, "pointermove", 386, 9);
    assert.equal(splitter.getAttribute("aria-valuenow"), "50");
    pointer(window, "pointerup", 386);
    assert.equal(splitter.getAttribute("aria-valuenow"), "70");
    pointer(splitter, "pointerdown", 386);
    pointer(window, "pointermove", 900);
    assert.equal(splitter.getAttribute("aria-valuenow"), "80");
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    assert.equal(splitter.getAttribute("aria-valuenow"), "70");
    pointer(window, "pointermove", 50);
    assert.equal(splitter.getAttribute("aria-valuenow"), "70");
    splitter.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    assert.equal(splitter.getAttribute("aria-valuenow"), "75");
    fixture.emitOptions({ vodCommentLayout: "tabs" });
    fixture.emitOptions({ vodCommentLayout: "split", vodCommentSplitTop: "comments" });
    assert.equal(splitter.getAttribute("aria-valuenow"), "75");
    assert.equal(container.style.getPropertyValue("--bcvc-comment-height"), "366px");
    splitter.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
    assert.equal(splitter.getAttribute("aria-valuenow"), "50");
    pointer(splitter, "pointerdown", 288);
    pointer(window, "pointermove", 0);
    assert.equal(splitter.getAttribute("aria-valuenow"), "20");
    fixture.emitOptions({ vodCommentTabsEnabled: false });
    pointer(window, "pointerup", 900);
    assert.equal(container.style.getPropertyValue("--bcvc-chat-height"), "");
    fixture.emitOptions({ vodCommentTabsEnabled: true });
    assert.equal(document.getElementById("cheese-spanner-vod-comment-splitter").getAttribute("aria-valuenow"), "50");
});

test("VOD split supports nested native chat, remounts and fullscreen without moving native nodes or refetching comments", async (t) => {
    const fixture = createFixture({
        includeLog: false,
        initialOptions: { vodCommentLayout: "split", vodCommentSplitTop: "comments" },
        fetchComments: async () => apiContent({ rows: [apiComment(1, "유지할 댓글")] }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.window.close();
    });
    const { document, window } = fixture;
    const native = document.querySelector(".native-chat-container");
    const wrapper = document.createElement("div");
    wrapper.innerHTML = '<div style="height:100%"><div role="log" style="overflow-y:auto">채팅</div></div>';
    native.append(wrapper);
    const chat = wrapper.querySelector('[role="log"]');
    const parent = chat.parentElement;
    const originalStyle = chat.getAttribute("style");
    await waitForCondition(() => document.querySelector("[data-bcvc-comment-key='id:1']"));
    assert.equal(wrapper.getAttribute("data-bcvc-split-chat"), "1");
    assert.equal(chat.getAttribute("data-bcvc-split-chat-inner"), "1");
    assert.equal(chat.parentElement, parent);
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    panel.scrollTop = 91;
    panel.dispatchEvent(new window.Event("scroll"));
    const nativeAside = native.closest("aside");
    nativeAside.remove();
    const fullscreen = document.createElement("div");
    fullscreen.innerHTML = chatAsideHtml();
    document.body.append(fullscreen);
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: fullscreen });
    document.dispatchEvent(new window.Event("fullscreenchange"));
    await waitForCondition(() => fullscreen.contains(panel));
    assert.equal(panel.hidden, false);
    assert.equal(panel.scrollTop, 91);
    assert.equal(wrapper.hasAttribute("data-bcvc-split-chat"), false);
    assert.equal(chat.getAttribute("style"), originalStyle);
    assert.equal(chat.parentElement, parent);
    assert.equal(fixture.requests.length, 1);
    fullscreen.remove();
    document.getElementById("player-layout").append(nativeAside);
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
    document.dispatchEvent(new window.Event("fullscreenchange"));
    await waitForCondition(() => native.contains(panel));
    assert.equal(wrapper.getAttribute("data-bcvc-split-chat"), "1");
    assert.equal(fixture.requests.length, 1);
    fixture.emitRoute("/lives");
    assert.equal(panel.isConnected, false);
    assert.equal(chat.hasAttribute("data-bcvc-split-chat-inner"), false);
    assert.equal(chat.getAttribute("style"), originalStyle);
});

test("hiding a mounted chat log or its wrapper collapses the split and preserves its ratio on return", async (t) => {
    const fixture = createFixture({
        includeLog: false,
        initialOptions: { vodCommentLayout: "split", vodCommentSplitTop: "comments" },
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.window.close();
    });
    const { document, window } = fixture;
    const native = document.querySelector(".native-chat-container");
    native.insertAdjacentHTML("beforeend", '<div id="native-chat-wrapper"><div role="log">채팅</div></div>');
    const wrapper = document.getElementById("native-chat-wrapper");
    const chat = wrapper.querySelector('[role="log"]');
    const splitter = () => document.getElementById("cheese-spanner-vod-comment-splitter");
    const panel = () => document.getElementById("cheese-spanner-vod-comment-panel");
    await waitForCondition(() => splitter() && !splitter().hidden);
    splitter().dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const ratio = splitter().getAttribute("aria-valuenow");
    for (const node of [chat, wrapper]) {
        node.style.display = "none";
        await waitForCondition(() => splitter().hidden);
        assert.equal(panel().hidden, false);
        assert.equal(native.hasAttribute("data-bcvc-layout"), false);
        node.style.removeProperty("display");
        await waitForCondition(() => !splitter().hidden);
        assert.equal(splitter().getAttribute("aria-valuenow"), ratio);
        assert.equal(chat.parentElement, wrapper);
        assert.equal(document.querySelector(".bcvc-split-title").textContent, "댓글 · 채팅");
    }
});

test("split follows the current ancestors when the site moves the same chat log", async (t) => {
    const f = createFixture({ initialOptions: { vodCommentLayout: "split" }, trackLifecycle: true });
    t.after(() => {
        f.emitOptions({ vodCommentTabsEnabled: false });
        f.window.close();
    });
    const { document } = f;
    const chat = document.querySelector('[role="log"]');
    const splitter = document.getElementById("cheese-spanner-vod-comment-splitter");
    await waitForCondition(() => splitter && !splitter.hidden);
    splitter.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const ratio = splitter.getAttribute("aria-valuenow");
    const parent = document.createElement("div");
    chat.before(parent);
    parent.append(chat);
    await waitForCondition(() => parent.hasAttribute("data-bcvc-split-chat"));
    parent.hidden = true;
    await waitForCondition(() => splitter.hidden);
    const refreshes = f.lifecycle.adapterRefresh;
    const outer = document.createElement("div");
    outer.style.display = "none";
    parent.before(outer);
    outer.append(parent);
    parent.hidden = false;
    await waitForCondition(() => f.lifecycle.adapterRefresh > refreshes);
    assert.equal(splitter.hidden, true);
    outer.style.removeProperty("display");
    await waitForCondition(() => !splitter.hidden && outer.hasAttribute("data-bcvc-split-chat"));
    assert.equal(splitter.getAttribute("aria-valuenow"), ratio);
    assert.equal(chat.parentNode, parent);
});

test("VOD split keeps pagination active and falls back to a full comment pane when chat is unavailable", async (t) => {
    const fixture = createFixture({
        initialOptions: { vodCommentLayout: "split" },
        withIntersectionObserver: true,
        fetchComments: async (_request, index) =>
            index === 0
                ? apiContent({ rows: [apiComment(1, "첫 댓글")], totalCount: 2, next: 2 })
                : apiContent({ rows: [apiComment(2, "다음 댓글")], totalCount: 2 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.window.close();
    });
    await waitForCondition(() => fixture.intersectionObservers.some((observer) => !observer.disconnected));
    fixture.intersectionObservers.find((observer) => !observer.disconnected).trigger();
    await waitForCondition(() => fixture.document.querySelector("[data-bcvc-comment-key='id:2']"));
    assert.equal(fixture.requests.length, 2);
    const noChat = createFixture({ includeAside: false, initialOptions: { vodCommentLayout: "split" } });
    t.after(() => {
        noChat.emitOptions({ vodCommentTabsEnabled: false });
        noChat.window.close();
    });
    assert.equal(noChat.document.getElementById("cheese-spanner-vod-comment-splitter").hidden, true);
    assert.equal(noChat.document.getElementById("cheese-spanner-vod-comment-panel").hidden, false);
    assert.equal(noChat.document.querySelector('[data-bcvc-layout="split"]'), null);
});

test("VOD comment tabs preserve the native chat heading treatment and defer prefetch until after mount", async (t) => {
    const fixture = createFixture();
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    const heading = document.querySelector(".native-chat-header h2");
    const close = document.getElementById("native-close");
    const chatLog = document.querySelector("[role='log']");
    const tablist = document.getElementById("cheese-spanner-vod-comment-tabs");
    const commentPanel = document.getElementById("cheese-spanner-vod-comment-panel");
    const container = document.querySelector(".native-chat-container");

    assert.ok(tablist);
    assert.equal(document.getElementById("cheese-spanner-vod-comment-chat-tab").textContent, "채팅");
    assert.equal(heading.textContent, "라이브 채팅 다시보기", "the native title must remain intact for option cleanup");
    assert.equal(document.getElementById("cheese-spanner-vod-comment-comment-tab").textContent, "댓글");
    assert.equal(
        heading.parentElement.querySelector("h2"),
        heading,
        "native heading must stay in its React-owned tree"
    );
    assert.equal(document.getElementById("native-close"), close, "native header controls must be preserved");
    assert.equal(chatLog.getAttribute("data-bcvc-tab-hidden"), null);
    assert.equal(fixture.requests.length, 0, "comment prefetch must not block the synchronous native mount");

    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-font-family"), "Arial, sans-serif");
    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-font-size"), "17px");
    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-font-weight"), "700");
    assert.equal(commentPanel.style.getPropertyValue("--bcvc-font-family"), "system-ui, sans-serif");
    assert.equal(commentPanel.style.getPropertyValue("--bcvc-toolbar-font-family"), "");
    assert.equal(container.style.getPropertyValue("--bcvc-panel-height"), "496px");
    const commentStyle = document.getElementById("cheese-spanner-vod-comment-tabs-style");
    const css = commentStyle.textContent;
    const themeStyle = document.getElementById("cheese-spanner-ui-theme");
    assert.ok(themeStyle, "the comment view requests the shared CHZZK theme");
    assert.ok(
        themeStyle.compareDocumentPosition(commentStyle) & fixture.window.Node.DOCUMENT_POSITION_FOLLOWING,
        "the shared theme is requested before the comment style"
    );
    assert.match(
        css,
        /#cheese-spanner-vod-comment-panel\{[^}]*--bcvc-surface:var\(--bct-bg\);[^}]*--bcvc-text:var\(--bct-text-body\);[^}]*--bcvc-text-weak:var\(--bct-text-muted\);[^}]*--bcvc-brand:var\(--bct-brand-text\);/s
    );
    assert.match(
        css,
        /#cheese-spanner-vod-comment-tabs\{[^}]*--bcvc-text:var\(--bct-text-body\);[^}]*--bcvc-hover:var\(--bct-hover\);/s
    );
    assertSharedThemePalette(css);
    assert.match(css, /font-family:var\(--bcvc-font-family,inherit\)/);
    assert.match(
        css,
        /\.bcvc-count\{[^}]*font-family:var\(--bcvc-toolbar-font-family,var\(--bcvc-font-family,inherit\)\)/s
    );
    assert.match(
        css,
        /\.bcvc-sort-button\{[^}]*font-family:var\(--bcvc-toolbar-font-family,"Sandoll Nemony2",sans-serif\)/s
    );
    assert.doesNotMatch(css, /"Malgun Gothic"|"맑은 고딕"/);
    assert.match(css, /button\[aria-selected="true"\]\{\s*color:var\(--bcvc-text/);
    assert.match(css, /container-type:size/);
    assert.match(css, /\.bcvc-toolbar\{[^}]*flex-wrap:wrap/s);
    assert.match(css, /@container\s*\(max-height:110px\)\{\.bcvc-toolbar\{position:static\}\}/);
    assert.match(
        css,
        /#cheese-spanner-vod-comment-chat-tab,\s*#cheese-spanner-vod-comment-comment-tab\{[^}]*flex:0 0 auto[^}]*padding:0 2px/s
    );
    assert.match(
        css,
        /#cheese-spanner-vod-comment-tabs\{[^}]*flex:1 1 auto[^}]*justify-content:flex-start[^}]*gap:16px/s
    );
    assert.doesNotMatch(css, /@container bcvc-tabs/);
    assert.match(css, /height:var\(--bcvc-panel-height/);
    assert.doesNotMatch(css, /\[data-bcvc-container="1"\]\{[^}]*position:relative!important/s);
    assert.doesNotMatch(css, /\[data-bcvc-container="1"\]\{[^}]*height:100%!important/s);
    assert.match(css, /\[data-bcvc-native-log="1"\]\{[^}]*min-height:0!important/s);
    assert.doesNotMatch(css, /#cheese-spanner-vod-comment-panel\{[^}]*bottom:0/s);
    assert.doesNotMatch(css, /font:\s*\d/);

    assert.equal(fixture.runIdleCallbacks(), 1);
    await waitForCondition(() => fixture.requests.length === 1);
    assert.equal(document.getElementById("cheese-spanner-vod-comment-chat-tab").getAttribute("aria-selected"), "true");
    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel").hidden, true);
});

test("VOD comment option updates only run lifecycle work on enabled transitions", async (t) => {
    const fixture = createFixture({ trackLifecycle: true });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });

    await waitForCondition(() => fixture.document.getElementById("cheese-spanner-vod-comment-tabs"));
    const initialPanel = fixture.document.getElementById("cheese-spanner-vod-comment-panel");
    const afterInitialMount = { ...fixture.lifecycle };

    fixture.emitOptions({ autoQualityEnabled: false });

    assert.strictEqual(fixture.document.getElementById("cheese-spanner-vod-comment-panel"), initialPanel);
    assert.deepEqual(
        fixture.lifecycle,
        afterInitialMount,
        "an unrelated option update must not refresh or rebuild the VOD comment lifecycle"
    );

    fixture.emitOptions({ vodCommentTabsEnabled: false });

    assert.equal(fixture.document.getElementById("cheese-spanner-vod-comment-tabs"), null);
    assert.equal(fixture.lifecycle.adapterDetach, afterInitialMount.adapterDetach + 1);
    assert.equal(fixture.lifecycle.viewDestroy, afterInitialMount.viewDestroy + 1);
    assert.equal(fixture.lifecycle.idleCancel, afterInitialMount.idleCancel + 1);

    const afterDisable = { ...fixture.lifecycle };
    fixture.emitOptions({ autoQualityEnabled: true });
    assert.deepEqual(fixture.lifecycle, afterDisable, "unrelated updates while disabled must not repeat teardown work");

    fixture.emitOptions({ vodCommentTabsEnabled: true });
    await waitForCondition(() => fixture.document.getElementById("cheese-spanner-vod-comment-tabs"));
    assert.notStrictEqual(fixture.document.getElementById("cheese-spanner-vod-comment-panel"), initialPanel);
    assert.equal(fixture.lifecycle.adapterAttach, afterDisable.adapterAttach + 1);
});

test("VOD comment tab shares an in-flight first-page prefetch instead of starting a duplicate request", async (t) => {
    const pending = deferred();
    const fixture = createFixture({ fetchComments: () => pending.promise });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });

    assert.equal(fixture.runIdleCallbacks(), 1);
    await waitForCondition(() => fixture.requests.length === 1);
    clickCommentTab(fixture.document);

    const panel = fixture.document.getElementById("cheese-spanner-vod-comment-panel");
    assert.ok(panel.querySelector(".bcvc-skeleton-list"));
    assert.equal(fixture.requests.length, 1, "tab open must share the prefetch request already in progress");

    pending.resolve(apiContent({ rows: [apiComment(1, "진행 중 프리페치")], totalCount: 1 }));
    await waitForCondition(() => /진행 중 프리페치/.test(panel.textContent));
    assert.equal(fixture.requests.length, 1);
});

test("VOD comments mount a comment-only side panel when replay chat is unavailable", async (t) => {
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "채팅 없이 보는 댓글")], totalCount: 1 }),
        includeAside: false,
        nativeCommentsHtml: '<div id="commentArea"></div>',
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    await waitForCondition(() => /채팅 없이 보는 댓글/.test(document.body.textContent));
    const ownedAside = document.getElementById("cheese-spanner-vod-comment-aside");
    const commentTab = document.getElementById("cheese-spanner-vod-comment-comment-tab");
    const tablist = document.getElementById("cheese-spanner-vod-comment-tabs");
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    let vodColumn = document.querySelector(".native-vod-column");
    const vodColumnParent = vodColumn.parentElement;
    assert.ok(ownedAside);
    assert.equal(ownedAside.parentElement, document.querySelector(".native-player-row"));
    assert.equal(document.getElementById("cheese-spanner-vod-comment-chat-tab"), null);
    assert.equal(commentTab.getAttribute("aria-selected"), "true");
    assert.equal(panel.hidden, false);
    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-font-family"), "Verdana, sans-serif");
    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-font-size"), "18px");
    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-font-weight"), "650");
    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-line-height"), "24px");
    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-letter-spacing"), "-0.4px");
    const css = document.getElementById("cheese-spanner-vod-comment-tabs-style").textContent;
    assert.match(
        css,
        /#cheese-spanner-vod-comment-aside #cheese-spanner-vod-comment-comment-tab\{[^}]*justify-content:center[^}]*text-align:center[^}]*cursor:default/s
    );
    assert.doesNotMatch(
        css,
        /#cheese-spanner-vod-comment-aside #cheese-spanner-vod-comment-comment-tab::after\{\s*display:none;\s*\}/
    );
    assert.match(
        css,
        /#cheese-spanner-vod-comment-aside\{[^}]*--bcvc-surface:var\(--bct-bg\);[^}]*--bcvc-border:var\(--bct-border-alpha\);/s
    );
    assertSharedThemePalette(css);
    assert.equal(vodColumn.getAttribute("data-bcvc-comment-only-vod-column"), "1");
    assert.equal(fixture.window.getComputedStyle(vodColumn).marginTop, "0px");
    assert.equal(vodColumn.parentElement, vodColumnParent, "the native VOD column must stay in its React-owned tree");
    assert.equal(fixture.requests.length, 1);

    const oldVodColumn = vodColumn;
    vodColumn = document.createElement("div");
    vodColumn.className = "native-vod-column";
    vodColumn.style.marginTop = "-378px";
    vodColumn.innerHTML =
        '<div><h2 style="font-family:Tahoma,sans-serif;font-size:16px;font-weight:600;line-height:22px;letter-spacing:-0.2px">영상 더보기</h2><ul><li>교체된 다음 VOD</li></ul></div>';
    oldVodColumn.replaceWith(vodColumn);
    await waitForCondition(() => vodColumn.getAttribute("data-bcvc-comment-only-vod-column") === "1");
    await waitForCondition(() => tablist.style.getPropertyValue("--bcvc-heading-font-family") === "Tahoma, sans-serif");
    assert.equal(oldVodColumn.getAttribute("data-bcvc-comment-only-vod-column"), null);
    assert.equal(fixture.window.getComputedStyle(vodColumn).marginTop, "0px");
    assert.equal(vodColumn.parentElement, vodColumnParent);
    assert.equal(tablist.style.getPropertyValue("--bcvc-heading-font-size"), "16px");

    document.querySelector(".native-player-row").insertAdjacentHTML("beforeend", chatAsideHtml());
    await waitForCondition(
        () =>
            !document.getElementById("cheese-spanner-vod-comment-aside") &&
            document.getElementById("cheese-spanner-vod-comment-chat-tab")
    );

    assert.equal(document.querySelector(".native-player-row").hasAttribute("data-bcvc-comment-only-host"), false);
    assert.equal(vodColumn.getAttribute("data-bcvc-comment-only-vod-column"), null);
    assert.equal(vodColumn.style.marginTop, "-378px");
    assert.equal(vodColumn.parentElement, vodColumnParent);
    assert.equal(
        document.getElementById("cheese-spanner-vod-comment-comment-tab").getAttribute("aria-selected"),
        "true"
    );
    assert.match(document.getElementById("cheese-spanner-vod-comment-panel").textContent, /채팅 없이 보는 댓글/);
    assert.equal(document.querySelector("[role='log']").getAttribute("data-bcvc-tab-hidden"), "1");
    assert.equal(fixture.requests.length, 1, "native chat appearing later must reuse the loaded comment state");
});

test("VOD comments do not replace temporarily hidden native chat with the comment-only panel", async (t) => {
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "숨김 전 댓글")], totalCount: 1 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    await waitForCondition(() => document.getElementById("cheese-spanner-vod-comment-tabs"));
    const section = document.getElementById("player-layout");
    const playerRow = document.createElement("div");
    playerRow.className = "native-player-row";
    const player = document.createElement("div");
    player.id = "player_layout";
    playerRow.appendChild(player);
    section.insertBefore(playerRow, section.firstChild);
    document.getElementById("vod-aside").remove();

    await delay(750);
    assert.equal(
        document.getElementById("cheese-spanner-vod-comment-aside"),
        null,
        "a collapsed native chat must not be mistaken for a chatless VOD"
    );

    section.insertAdjacentHTML("beforeend", chatAsideHtml());
    await waitForCondition(() => document.getElementById("cheese-spanner-vod-comment-chat-tab"));

    assert.equal(document.getElementById("cheese-spanner-vod-comment-aside"), null);
    assert.equal(fixture.requests.length, 0, "restoring native chat must not fetch comments before the tab is opened");
});

test("the folded native replay chat button stays above player overlays and visible on focus before the aside mounts", async (t) => {
    const fixture = createFixture({ includeAside: false, initialOptions: { vodCommentTabsEnabled: false } });
    const { document, window } = fixture;
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        window.close();
    });
    const player = document.getElementById("player_layout");
    player.className = "chzzk_player type_vod";
    player.insertAdjacentHTML(
        "beforeend",
        '<div class="pzp-pc"><div class="player_header"><div class="header_info">' +
            '<button type="button" class="_folded_button_fixture_18"><svg></svg></button></div></div></div>'
    );
    const nativeStyle = document.createElement("style");
    nativeStyle.textContent = ".player_header{position:absolute;z-index:auto}.header_info{opacity:0}";
    document.head.appendChild(nativeStyle);
    const header = player.querySelector(".player_header");
    const info = header.querySelector(".header_info");
    const nativeButton = info.querySelector("button");
    nativeButton.addEventListener("click", () => {
        nativeButton.remove();
        player.parentElement.insertAdjacentHTML("beforeend", chatAsideHtml());
    });

    nativeButton.focus();
    assert.equal(window.getComputedStyle(info).opacity, "0");
    fixture.emitOptions({ vodCommentTabsEnabled: true });
    assert.ok(Number(window.getComputedStyle(header).zIndex) > 0);
    assert.equal(window.getComputedStyle(info).opacity, "1");
    assert.equal(document.getElementById("cheese-spanner-vod-comment-aside"), null);

    fixture.emitOptions({ vodCommentTabsEnabled: false });
    assert.equal(window.getComputedStyle(header).zIndex, "auto");
    assert.equal(window.getComputedStyle(info).opacity, "0");
    fixture.emitOptions({ vodCommentTabsEnabled: true, vodCommentLayout: "split" });
    assert.equal(window.getComputedStyle(info).opacity, "1");
    assert.deepEqual([...player.querySelectorAll("button")], [nativeButton]);

    nativeButton.click();
    await waitForCondition(() => document.querySelector("#vod-aside [data-bcvc-layout='split']"));
    assert.equal(window.getComputedStyle(header).zIndex, "auto");
});

test("VOD comment tabs mount after a delayed chat log and reuse cached comments after an aside remount", async (t) => {
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "유지할 댓글")], totalCount: 1 }),
        includeLog: false,
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    assert.equal(document.getElementById("cheese-spanner-vod-comment-tabs"), null);
    const log = document.createElement("div");
    log.className = "native-chat-log";
    log.setAttribute("role", "log");
    log.textContent = "뒤늦게 마운트된 채팅";
    document.querySelector(".native-chat-container").appendChild(log);
    await waitForCondition(() => document.getElementById("cheese-spanner-vod-comment-tabs"));

    clickCommentTab(document);
    await waitForCondition(() =>
        /유지할 댓글/.test(document.getElementById("cheese-spanner-vod-comment-panel").textContent)
    );
    assert.equal(fixture.requests.length, 1);

    const oldPanel = document.getElementById("cheese-spanner-vod-comment-panel");
    const oldRow = document.querySelector("[data-bcvc-comment-key='id:1']");
    oldPanel.scrollTop = 137;
    // 실제 브라우저처럼 사용자 스크롤은 scroll 이벤트로 저장돼요. 분리된 패널의 scrollTop은 다시 읽지 않아요.
    oldPanel.dispatchEvent(new fixture.dom.window.Event("scroll"));

    const oldAside = document.getElementById("vod-aside");
    const host = document.createElement("div");
    host.innerHTML = chatAsideHtml();
    oldAside.replaceWith(host.firstElementChild);
    await waitForCondition(
        () =>
            document.getElementById("vod-aside") !== oldAside &&
            document.getElementById("cheese-spanner-vod-comment-comment-tab")?.getAttribute("aria-selected") === "true"
    );

    assert.match(document.getElementById("cheese-spanner-vod-comment-panel").textContent, /유지할 댓글/);
    assert.equal(
        document.getElementById("cheese-spanner-vod-comment-panel"),
        oldPanel,
        "same-VOD timeline shell replacement must move the existing comment panel"
    );
    assert.equal(
        document.querySelector("[data-bcvc-comment-key='id:1']"),
        oldRow,
        "same-VOD timeline shell replacement must preserve existing comment rows"
    );
    assert.equal(fixture.requests.length, 1, "same-VOD remount must reuse the loaded order state");
    assert.equal(document.getElementById("cheese-spanner-vod-comment-chat-tab").textContent, "채팅");
    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel").scrollTop, 137);
    assert.equal(document.querySelector("#vod-aside [role='log']").getAttribute("data-bcvc-tab-hidden"), "1");
    assert.equal(oldAside.hasAttribute("data-bcvc-mounted"), false);
});

test("VOD comments reattach extension-owned nodes removed by a native timeline render", async (t) => {
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "노드 유지")], totalCount: 1 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-comment-key='id:1']"));
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    const row = document.querySelector("[data-bcvc-comment-key='id:1']");
    const tablist = document.getElementById("cheese-spanner-vod-comment-tabs");

    panel.remove();
    tablist.remove();
    await waitForCondition(
        () =>
            document.getElementById("cheese-spanner-vod-comment-panel") === panel &&
            document.getElementById("cheese-spanner-vod-comment-tabs") === tablist
    );

    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1']"), row);
    assert.equal(fixture.requests.length, 1);
});

test("VOD comments load from the API without a lower comment DOM and render safe mobile-style rows", async (t) => {
    const pending = deferred();
    const best = apiComment(1, "첫 골 19:10", {
        attaches: [
            { attachType: "PHOTO", attachValue: "https://nng-phinf.pstatic.net/photo.jpg?type=original#photo" },
            { attachType: "PHOTO", attachValue: "javascript:alert(1)" },
        ],
        buffCount: 2,
        createdDate: "20260101003000",
        nickname: "방송자",
        profileImageUrl: "https://nng-phinf.pstatic.net/avatar.jpg",
        writer: true,
    });
    const fixture = createFixture({ fetchComments: () => pending.promise });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    fixture.dom.window.Date.now = () => Date.UTC(2026, 0, 2, 0, 30, 0);

    assert.equal(document.getElementById("commentArea"), null);
    clickCommentTab(document);
    assert.equal(fixture.requests.length, 1);
    assert.deepEqual(
        {
            limit: fixture.requests[0].limit,
            objectId: fixture.requests[0].objectId,
            offset: fixture.requests[0].offset,
            orderType: fixture.requests[0].orderType,
        },
        { limit: 10, objectId: "12345", offset: 0, orderType: "POPULAR" }
    );
    assert.ok(document.querySelector(".bcvc-skeleton-list"));
    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel").getAttribute("aria-busy"), "true");

    pending.resolve(
        apiContent({
            best: [best],
            rows: [best, apiComment(2, "일반 댓글", { buffCount: 0, hideByCleanBot: true })],
            totalCount: 2,
        })
    );
    await waitForCondition(() => document.querySelectorAll("[data-bcvc-comment-key]").length === 2);

    assert.match(document.querySelector("[data-bcvc-count='1']").textContent, /댓글 2/);
    assert.equal(document.querySelectorAll(".bcvc-best").length, 1, "BEST and page duplicates must be merged");
    const badge = document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-message > svg.bcvc-best:first-child");
    assert.ok(badge, "BEST badge must lead the message even without the native comment DOM");
    assert.equal(badge.getAttribute("viewBox"), "0 0 39 18");
    assert.equal(badge.getAttribute("aria-hidden"), "true");
    const badgeStyle = fixture.dom.window.getComputedStyle(badge);
    assert.deepEqual(
        [badgeStyle.width, badgeStyle.height, badgeStyle.margin, badgeStyle.verticalAlign],
        ["39px", "18px", "1px 6px 0px 0px", "top"]
    );
    assert.equal(badge.querySelector("rect").getAttribute("fill"), "#41BD53");
    assert.equal(badge.querySelector("path").getAttribute("fill"), "white");
    assert.equal(badge.nextElementSibling.className, "bcvc-sr-only");
    assert.equal(badge.nextElementSibling.textContent, "BEST");
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-meta .bcvc-best"), null);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-date").textContent, "01.01");
    assert.match(document.querySelector("[data-bcvc-comment-key='id:1']").textContent, /방송자/);
    assert.ok(document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-writer"));
    assert.equal(document.querySelectorAll(".bcvc-attachment").length, 1, "unsafe attachment URLs must be dropped");
    const photo = document.querySelector(".bcvc-attachment");
    assert.equal(photo.src, "https://nng-phinf.pstatic.net/photo.jpg?type=w375");
    const photoStyle = fixture.window.getComputedStyle(photo);
    assert.deepEqual([photoStyle.width, photoStyle.maxWidth, photoStyle.maxHeight], ["215px", "100%", "440px"]);
    assert.equal(
        document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-avatar > .bcvc-avatar-image")?.src,
        "https://nng-phinf.pstatic.net/avatar.jpg",
        "profile images must use the same framed image structure as native Chzzk comments"
    );
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-avatar").disabled, true);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-author").disabled, true);
    assert.equal(document.querySelectorAll(".bcvc-buff").length, 1, "CleanBot-hidden rows must not expose actions");
    assert.equal(
        document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-buff").getAttribute("aria-label"),
        "버프 2"
    );
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-buff-count").textContent, "2");
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-buff").disabled, true);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:2'] .bcvc-buff-count"), null);
    const fallbackAvatar = document.querySelector("[data-bcvc-comment-key='id:2'] .bcvc-avatar-fallback");
    assert.equal(fallbackAvatar.textContent, "");
    const injectedStyle = document.getElementById("cheese-spanner-vod-comment-tabs-style").textContent;
    assert.match(injectedStyle, /default_profile_light\.png/);
    assert.match(injectedStyle, /default_profile_dark\.png/);
    assert.doesNotMatch(injectedStyle, /\.bcvc-avatar-fallback::before/);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-buff-label").textContent, "버프");
    assert.match(document.querySelector("[data-bcvc-comment-key='id:2']").textContent, /클린봇/);
    assert.equal(
        document.querySelector("[data-bcvc-comment-key='id:2'] .bcvc-message").textContent,
        "클린봇 감지: 부적절한 표현"
    );
    assert.equal(
        document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-avatar").title,
        "하단 원본 댓글이 표시될 때 프로필 보기 가능."
    );
    assert.equal(
        document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-author").title,
        "하단 원본 댓글이 표시될 때 프로필 보기 가능."
    );
    assert.equal(
        document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-buff").title,
        "하단 원본 댓글이 표시될 때 버프 가능."
    );

    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    const firstRow = document.querySelector("[data-bcvc-comment-key='id:1']");
    let bubbledClicks = 0;
    const onBubbledClick = () => {
        bubbledClicks += 1;
    };
    document.getElementById("vod-aside").addEventListener("click", onBubbledClick);
    panel.scrollTop = 91;
    document.querySelector(".bcvc-timecode").click();
    document.getElementById("vod-aside").removeEventListener("click", onBubbledClick);
    assert.equal(fixture.mediaState.currentTime, 1150);
    assert.equal(fixture.mediaState.paused, false);
    assert.equal(panel.scrollTop, 91);
    assert.equal(bubbledClicks, 0, "timecode controls must not bubble into the native React tree");
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1']"), firstRow);

    document.getElementById("cheese-spanner-vod-comment-chat-tab").click();
    document.getElementById("cheese-spanner-vod-comment-comment-tab").click();
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1']"), firstRow);
    assert.equal(panel.scrollTop, 91);
    document.getElementById("cheese-spanner-vod-comment-comment-tab").click();
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1']"), firstRow);
});

test("VOD comment rows reuse native Chzzk profile and buff visuals without cloning native controls", async (t) => {
    const nativeProfileUrl = "https://nng-phinf.pstatic.net/native-avatar.jpg";
    const fixture = createFixture({
        fetchComments: async () =>
            apiContent({
                rows: [
                    apiComment(1, "원본 자산", {
                        buffCount: 3,
                        profileImageUrl: "https://nng-phinf.pstatic.net/api-avatar.jpg",
                    }),
                ],
                totalCount: 1,
            }),
        nativeCommentsHtml: [
            '<style>._buff_icon_fixture_5{display:block;width:47px;height:23px;background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27/%3E")}</style>',
            '<div id="commentArea">',
            '<div id="commentBox-1">',
            '<button id="native-avatar-1" class="_thumbnail_fixture_76" type="button">',
            `<span style="display:inline-block;width:36px;height:36px;background-image:url('${nativeProfileUrl}');background-position:center;background-repeat:no-repeat;background-size:cover"></span>`,
            "</button>",
            '<button id="native-author-1" class="_information_fixture_101" type="button"><strong>작성자 1</strong><span>01.04</span></button>',
            '<button id="native-more-1" class="_button_more_fixture_53" type="button">더보기</button>',
            '<button id="native-time-1" class="_time_fixture_108" type="button">00:01</button>',
            '<button id="native-reply-1" class="_button_reply_fixture_275" type="button">답글 쓰기</button>',
            '<div class="_status_fixture_306"><button id="native-buff-1" class="_buff_button_fixture_1" type="button" aria-pressed="false"><i class="_buff_icon_fixture_5"><span class="blind">버프</span></i></button><span id="native-buff-count-1" class="_buff_count_fixture_27">3</span></div>',
            "</div>",
            "</div>",
        ].join(""),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document, window } = fixture;
    const nativeAvatarButton = document.getElementById("native-avatar-1");
    const nativeAuthorButton = document.getElementById("native-author-1");
    const nativeBuffButton = document.getElementById("native-buff-1");
    let avatarClicks = 0;
    let authorClicks = 0;
    let buffClicks = 0;
    nativeAvatarButton.addEventListener("click", () => {
        avatarClicks += 1;
    });
    nativeAuthorButton.addEventListener("click", () => {
        authorClicks += 1;
    });
    nativeBuffButton.addEventListener("click", () => {
        buffClicks += 1;
        nativeBuffButton.setAttribute("aria-pressed", "true");
        window.setTimeout(() => {
            document.getElementById("native-buff-count-1").firstChild.nodeValue = "4";
        }, 20);
        window.setTimeout(() => nativeBuffButton.setAttribute("aria-pressed", "false"), 80);
    });

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-comment-key='id:1']"));

    const nativeAvatar = document.querySelector("#native-avatar-1 > span");
    const mirroredAvatar = document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-avatar");
    const mirroredAuthor = document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-author");
    const reusedAvatar = document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-avatar-image");
    assert.equal(mirroredAvatar.tagName, "BUTTON");
    assert.equal(mirroredAvatar.disabled, false);
    assert.equal(mirroredAuthor.tagName, "BUTTON");
    assert.equal(mirroredAuthor.disabled, false);
    assert.equal(reusedAvatar.src, nativeProfileUrl);
    assert.equal(reusedAvatar.referrerPolicy, "no-referrer");
    assert.equal(mirroredAvatar.hasAttribute("data-bcvc-api-avatar-url"), false);
    assert.notEqual(reusedAvatar, nativeAvatar);
    assert.equal(nativeAvatar.closest("#commentBox-1")?.id, "commentBox-1");

    const nativeRow = document.getElementById("commentBox-1");
    const originalNativeRowQuerySelectorAll = nativeRow.querySelectorAll;
    let profileControlScans = 0;
    nativeRow.querySelectorAll = function (selector) {
        if (selector === "button, a[href], [role='button']") profileControlScans += 1;
        return originalNativeRowQuerySelectorAll.call(this, selector);
    };
    nativeAvatarButton.setAttribute("aria-disabled", "true");
    await waitForCondition(() => mirroredAvatar.disabled);
    nativeRow.querySelectorAll = originalNativeRowQuerySelectorAll;
    assert.equal(profileControlScans, 1, "each dirty mirrored row sync must resolve native profile controls only once");

    nativeAvatarButton.removeAttribute("aria-disabled");
    await waitForCondition(() => !mirroredAvatar.disabled);
    nativeAvatar.style.backgroundImage = "none";
    await waitForCondition(() => mirroredAvatar.querySelector(".bcvc-avatar-image")?.src.endsWith("/api-avatar.jpg"));
    assert.equal(
        mirroredAvatar.querySelector(".bcvc-avatar-image").src,
        "https://nng-phinf.pstatic.net/api-avatar.jpg",
        "a removed native background must fall back to the API profile image instead of staying stale"
    );

    const nativeBuffIcon = document.querySelector("#commentBox-1 i");
    const mirroredBuff = document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-buff");
    const reusedBuffIcon = document.querySelector("[data-bcvc-comment-key='id:1'] .bcvc-buff-native-icon");
    assert.equal(mirroredBuff.tagName, "BUTTON");
    assert.equal(mirroredBuff.disabled, false);
    assert.equal(mirroredBuff.getAttribute("aria-pressed"), "false");
    assert.ok(mirroredBuff.classList.contains("_buff_button_fixture_1"));
    assert.ok(reusedBuffIcon);
    assert.notEqual(reusedBuffIcon, nativeBuffIcon);
    assert.ok(reusedBuffIcon.classList.contains("_buff_icon_fixture_5"));
    assert.equal(reusedBuffIcon.children.length, 0);
    assert.equal(reusedBuffIcon.closest("button"), mirroredBuff);
    assert.equal(nativeBuffIcon.closest("button").getAttribute("aria-pressed"), "false");
    assert.equal(
        window.getComputedStyle(reusedBuffIcon).backgroundImage,
        window.getComputedStyle(nativeBuffIcon).backgroundImage
    );

    mirroredAvatar.click();
    mirroredAuthor.click();
    mirroredBuff.click();
    assert.equal(avatarClicks, 1, "the avatar must delegate only to the native thumbnail control");
    assert.equal(authorClicks, 1, "the author must delegate only to the native information control");
    assert.equal(buffClicks, 1, "the mirrored buff control must delegate exactly one native action");
    await waitForCondition(() => mirroredBuff.getAttribute("aria-pressed") === "true");
    await waitForCondition(() => mirroredBuff.getAttribute("aria-label") === "버프 4");
    await waitForCondition(() => mirroredBuff.getAttribute("aria-pressed") === "false");
    assert.equal(mirroredBuff.getAttribute("aria-label"), "버프 4");
    assert.equal(mirroredBuff.querySelector(".bcvc-buff-count").textContent, "4");
    assert.equal(mirroredBuff.title, "버프 4");
    assert.equal(nativeAvatarButton.closest("#commentBox-1")?.id, "commentBox-1");
    assert.equal(nativeAuthorButton.closest("#commentBox-1")?.id, "commentBox-1");
    assert.equal(nativeBuffButton.closest("#commentBox-1")?.id, "commentBox-1");

    nativeAvatarButton.setAttribute("aria-disabled", "true");
    await waitForCondition(() => mirroredAvatar.disabled);
    assert.equal(mirroredAuthor.disabled, false, "the author control must remain independently available");
    assert.equal(mirroredAvatar.getAttribute("aria-describedby"), "cheese-spanner-vod-comment-native-action-hint");
    document.getElementById("commentArea").remove();
    await waitForCondition(() => mirroredAuthor.disabled && mirroredBuff.disabled);
    assert.equal(mirroredBuff.getAttribute("aria-describedby"), "cheese-spanner-vod-comment-native-action-hint");

    const replacementArea = document.createElement("div");
    replacementArea.id = "commentArea";
    replacementArea.innerHTML = [
        '<div id="commentBox-1">',
        '<button id="replacement-avatar-1" class="_thumbnail_fixture_76" type="button"><span style="background-image:url(\'https://nng-phinf.pstatic.net/replacement-avatar.jpg\')"></span></button>',
        '<button id="replacement-author-1" class="_information_fixture_101" type="button"><strong>작성자 1</strong></button>',
        '<button id="replacement-buff-1" type="button" aria-pressed="false" aria-label="버프 5"><i class="_buff_icon_fixture_5"></i></button>',
        "</div>",
    ].join("");
    let replacementClicks = 0;
    for (const control of replacementArea.querySelectorAll("button")) {
        control.addEventListener("click", () => {
            replacementClicks += 1;
        });
    }
    document.getElementById("below-player").appendChild(replacementArea);

    await waitForCondition(() => !mirroredAvatar.disabled && !mirroredAuthor.disabled && !mirroredBuff.disabled);
    mirroredAvatar.click();
    mirroredAuthor.click();
    mirroredBuff.click();
    assert.equal(replacementClicks, 3, "replacement native controls must receive the next delegated actions");
    await waitForCondition(() => mirroredBuff.getAttribute("aria-label") === "버프 5");
    assert.match(mirroredAvatar.querySelector(".bcvc-avatar-image").src, /replacement-avatar/);
    assert.equal(fixture.requests.length, 1, "native control remounts must not reload API comments");
});

test("VOD comment native actions stay isolated to the matching native comment row", async (t) => {
    const fixture = createFixture({
        fetchComments: async () =>
            apiContent({
                rows: [apiComment(1, "원본 있음", { buffCount: 1 }), apiComment(2, "원본 없음", { buffCount: 2 })],
                totalCount: 2,
            }),
        nativeCommentsHtml: [
            '<div id="commentArea"><div id="commentBox-1">',
            '<button id="native-avatar-isolated" class="_thumbnail_fixture_76" type="button"><span></span></button>',
            '<button id="native-author-isolated" class="_information_fixture_101" type="button"><strong>작성자 1</strong></button>',
            '<button id="native-buff-isolated" type="button" aria-pressed="false"><span class="blind">버프</span></button>',
            "</div></div>",
        ].join(""),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    let nativeClicks = 0;
    for (const control of document.querySelectorAll("#commentBox-1 button")) {
        control.addEventListener("click", () => {
            nativeClicks += 1;
        });
    }

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-comment-key='id:2']"));

    const firstRow = document.querySelector("[data-bcvc-comment-key='id:1']");
    const secondRow = document.querySelector("[data-bcvc-comment-key='id:2']");
    assert.equal(firstRow.querySelector(".bcvc-avatar").disabled, false);
    assert.equal(firstRow.querySelector(".bcvc-author").disabled, false);
    assert.equal(firstRow.querySelector(".bcvc-buff").disabled, false);
    assert.equal(secondRow.querySelector(".bcvc-avatar").disabled, true);
    assert.equal(secondRow.querySelector(".bcvc-author").disabled, true);
    assert.equal(secondRow.querySelector(".bcvc-buff").disabled, true);

    secondRow.querySelector(".bcvc-avatar").click();
    secondRow.querySelector(".bcvc-author").click();
    secondRow.querySelector(".bcvc-buff").click();
    assert.equal(nativeClicks, 0, "an API-only row must never borrow another comment's native actions");
});

test("VOD comment rows render observed replies and tolerate nullable or deleted API rows", async (t) => {
    const parent = apiComment(1, "부모 댓글");
    const directReply = {
        buffNerf: { buffCount: 2, nerfCount: 0 },
        commentId: 7,
        commentType: "COMMENT",
        content: "직접 답글 00:45",
        createdDate: "20260104225505",
        deleted: false,
        hideByCleanBot: false,
        user: {
            profileImageUrl: null,
            userIdHash: "user-7",
            userNickname: "직접 답글 작성자",
            writer: false,
        },
    };
    parent.replyComments = [apiComment(2, "답글 00:30", { buffCount: 1 }), directReply];
    parent.comment.replyComments = [{ ...directReply, user: { ...directReply.user } }];
    const nullUser = apiComment(3, "탈퇴 사용자 댓글");
    nullUser.user = null;
    const nullComment = apiComment(4, "사용되지 않는 본문");
    nullComment.comment = null;
    const deleted = apiComment(5, "삭제 전 본문", { buffCount: 9 });
    deleted.comment.deleted = true;
    const invalidDate = apiComment(6, "잘못된 날짜", { createdDate: "20260231010101" });
    const cappedReplies = apiComment(8, "답글 제한 확인");
    cappedReplies.replyComments = Array.from({ length: 51 }, (_, index) => ({
        commentId: 100 + index,
        commentType: "COMMENT",
        content: `제한 답글 ${index + 1}`,
        createdDate: "20260104225605",
        deleted: false,
        hideByCleanBot: false,
        user: { userIdHash: `reply-user-${index}`, userNickname: `답글 ${index + 1}` },
    }));

    const fixture = createFixture({
        fetchComments: async () =>
            apiContent({ rows: [parent, nullUser, nullComment, deleted, invalidDate, cappedReplies], totalCount: 6 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-reply='1']"));

    const replyToggle = document.querySelector("[data-bcvc-comment-key='id:1'] [data-bcvc-action='reply-toggle']");
    const replyList = document.querySelector("[data-bcvc-comment-key='id:1'] > .bcvc-replies");
    assert.equal(
        replyToggle.closest(".bcvc-comment-footer")?.parentElement?.getAttribute("data-bcvc-comment-key"),
        "id:1"
    );
    assert.equal(replyToggle.textContent.trim(), "답글 2");
    assert.equal(replyToggle.querySelector("svg")?.getAttribute("viewBox"), "0 0 14 14");
    assert.equal(replyToggle.querySelector("path")?.getAttribute("d"), "M10 8.2002L7 5.2002L4 8.2002");
    assert.equal(replyToggle.getAttribute("aria-expanded"), "false");
    assert.equal(replyList.hidden, true);
    replyToggle.click();
    assert.equal(replyToggle.getAttribute("aria-expanded"), "true");
    assert.equal(replyToggle.textContent.trim(), "답글 2");
    assert.equal(replyList.hidden, false);

    const reply = document.querySelector("[data-bcvc-reply='1']");
    assert.match(reply.textContent, /답글 00:30/);
    assert.equal(reply.closest(".bcvc-replies")?.getAttribute("role"), "list");
    assert.equal(reply.querySelector(".bcvc-mention")?.textContent, "작성자 1");
    assert.equal(reply.querySelector(".bcvc-message")?.textContent.trim(), "작성자 1답글 00:30");
    const injectedStyle = document.getElementById("cheese-spanner-vod-comment-tabs-style").textContent;
    assert.match(injectedStyle, /\.bcvc-replies\{[^}]*margin:4px 0 0 12px[^}]*\}/s);
    assert.match(injectedStyle, /\.bcvc-replies \.bcvc-comment\{[^}]*padding-block:9px 5px;padding-inline-start:30px/s);
    assert.match(injectedStyle, /\.bcvc-replies \.bcvc-avatar\{[^}]*width:22px[^}]*height:22px[^}]*\}/s);
    const directReplyRow = document.querySelector("[data-bcvc-comment-id='7']");
    assert.match(directReplyRow.textContent, /직접 답글 00:45/);
    assert.equal(directReplyRow.querySelector(".bcvc-mention")?.textContent, "작성자 1");
    assert.match(directReplyRow.textContent, /직접 답글 작성자/);
    assert.ok(directReplyRow.querySelector("[data-bcvc-seconds='45']"));
    assert.equal(
        document.querySelectorAll("[data-bcvc-comment-id='7']").length,
        1,
        "separately materialized reply sources must deduplicate by commentId"
    );
    const cappedRow = document.querySelector("[data-bcvc-comment-key='id:8']");
    assert.equal(cappedRow.querySelectorAll("[data-bcvc-reply='1']").length, 50);
    assert.match(cappedRow.querySelector(".bcvc-reply-limit").textContent, /50개 표시\./);
    assert.match(document.querySelector("[data-bcvc-comment-key='id:3']").textContent, /알 수 없음/);
    assert.match(document.querySelector("[data-bcvc-comment-key*='fallback:']").textContent, /표시할 수 없는 댓글/);
    assert.equal(
        document.querySelector("[data-bcvc-comment-key*='fallback:'] .bcvc-message").textContent,
        "표시할 수 없는 댓글"
    );
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:5'] .bcvc-message").textContent, "삭제된 댓글");
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:5'] .bcvc-avatar"), null);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:5'] .bcvc-buff"), null);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:6'] .bcvc-date").textContent, "20260231010101");

    replyToggle.click();
    assert.equal(replyToggle.getAttribute("aria-expanded"), "false");
    assert.equal(replyToggle.textContent.trim(), "답글 2");
    assert.equal(replyList.hidden, true);
});

test("VOD long comments expand inline once, preserving focus and linking only complete timecodes", async (t) => {
    const prefix = "01:00 첫 장면\n".padEnd(244, "가") + " ";
    const longText = prefix + "01:02:03 다음 장면\n30:00 마지막 장면";
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, longText)], totalCount: 1 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-action='message-toggle']"));
    const toggle = document.querySelector("[data-bcvc-action='message-toggle']");
    const content = document.querySelector(".bcvc-message-content");

    assert.equal(toggle.textContent, "더보기");
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(content.nextElementSibling, toggle);
    assert.equal(content.parentElement.className, "bcvc-message");
    assert.equal(content.textContent, prefix + "01:02...");
    const times = () => Array.from(content.querySelectorAll(".bcvc-timecode"), (button) => button.textContent);
    assert.deepEqual(times(), ["01:00"]);

    toggle.focus();
    toggle.click();
    assert.equal(document.activeElement, content);
    assert.equal(content.tabIndex, -1);
    assert.equal(toggle.isConnected, false);
    assert.equal(content.parentElement.querySelector(".bcvc-message-toggle"), null);
    assert.equal(content.textContent, longText);
    assert.deepEqual(times(), ["01:00", "01:02:03", "30:00"]);
});

test("VOD comment rendering caps total nested replies without hiding the limit", async (t) => {
    const parents = Array.from({ length: 7 }, (_, parentIndex) => {
        const parent = apiComment(parentIndex + 1, `부모 ${parentIndex + 1}`);
        parent.replyComments = Array.from({ length: 50 }, (_, replyIndex) => ({
            commentId: 1000 + parentIndex * 50 + replyIndex,
            commentType: "COMMENT",
            content: `답글 ${parentIndex + 1}-${replyIndex + 1}`,
            createdDate: "20260104225605",
            deleted: false,
            hideByCleanBot: false,
            user: { userIdHash: `reply-${parentIndex}-${replyIndex}`, userNickname: "답글 작성자" },
        }));
        return parent;
    });
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: parents, totalCount: parents.length }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelectorAll("[data-bcvc-reply='1']").length === 300);
    assert.equal(document.querySelectorAll("[data-bcvc-reply='1']").length, 300);
    assert.match(
        document.querySelector("[data-bcvc-comment-key='id:7'] .bcvc-reply-limit").textContent,
        /300개 표시\./
    );
});

test("VOD mirrored timecodes invoke the matching native comment control", async (t) => {
    // 같은 초로 확인한 원본 버튼이면 표시 표기는 원본(`0:19:10`)을 따르고 이동은 원본 버튼에 맡겨요.
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "원본 이동 19:10")], totalCount: 1 }),
        nativeCommentsHtml: [
            '<div id="commentArea"><div id="commentBox-1">',
            '<button id="native-time-1" class="_time_fixture_108" type="button">0:19:10</button>',
            "</div></div>",
        ].join(""),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    let nativeClicks = 0;
    document.getElementById("native-time-1").addEventListener("click", () => {
        nativeClicks += 1;
    });

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector(".bcvc-timecode"));
    const mirrored = document.querySelector(".bcvc-timecode");
    await waitForCondition(() => mirrored.textContent === "0:19:10");
    assert.equal(mirrored.getAttribute("data-bcvc-seconds"), String(19 * 60 + 10));
    assert.equal(mirrored.getAttribute("aria-label"), "0:19:10로 이동");

    mirrored.click();
    assert.equal(nativeClicks, 1);
    assert.equal(fixture.mediaState.currentTime, 100, "native control ownership must avoid a competing direct seek");
});

test("VOD mirrored timecodes never adopt a different native token just because the counts match", async (t) => {
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "원본 이동 19:10")], totalCount: 1 }),
        nativeCommentsHtml: [
            '<div id="commentArea"><div id="commentBox-1">',
            '<button id="native-time-1" class="_time_fixture_108" type="button">19:12</button>',
            "</div></div>",
        ].join(""),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    let nativeClicks = 0;
    document.getElementById("native-time-1").addEventListener("click", () => {
        nativeClicks += 1;
    });

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector(".bcvc-timecode"));
    await delay(30);
    const mirrored = document.querySelector(".bcvc-timecode");
    assert.equal(mirrored.textContent, "19:10", "a native button for another time must not relabel the comment");
    assert.equal(mirrored.getAttribute("data-bcvc-seconds"), String(19 * 60 + 10));

    mirrored.click();
    assert.equal(nativeClicks, 0, "the click must not be forwarded to a different native timecode");
    assert.equal(fixture.mediaState.currentTime, 19 * 60 + 10, "the comment's own time is used for a direct seek");
});

test("VOD comment initial errors expose retry and distinguish empty or disabled comments", async (t) => {
    let call = 0;
    const fixture = createFixture({
        fetchComments: async () => {
            call += 1;
            if (call === 1) throw new Error("temporary");
            if (call === 2) return apiContent({ rows: [], totalCount: 0 });
            return apiContent({ active: false, rows: [], totalCount: 0 });
        },
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-action='retry-initial']"));
    assert.match(document.getElementById("cheese-spanner-vod-comment-panel").textContent, /댓글 불러오기 실패./);

    document.querySelector("[data-bcvc-action='retry-initial']").click();
    await waitForCondition(() =>
        /등록된 댓글 없음\./.test(document.getElementById("cheese-spanner-vod-comment-panel").textContent)
    );
    document.querySelector("[data-bcvc-action='refresh']").click();
    await waitForCondition(() =>
        /댓글을 사용할 수 없는 영상\./.test(document.getElementById("cheese-spanner-vod-comment-panel").textContent)
    );
    assert.equal(call, 3);
});

test("VOD comment notices and replacement text use short phrases without polite endings", () => {
    const found = [];
    for (const parts of [
        ["features", "vodComments", "view.js"],
        ["features", "vodComments", "nativeAdapter.js"],
        ["features", "vodComments", "model.js"],
        ["features", "vodCommentTabs.js"],
        ...dataScripts.map((file) => file.split("/")),
    ]) {
        const source = fs.readFileSync(path.join(ROOT, ...parts), "utf8");
        for (const literal of politeCopyLiterals(source)) found.push(`${parts.join("/")}: ${literal}`);
    }
    assert.deepEqual(found, []);
});

test("VOD comment pagination coalesces observer requests and appends without replacing existing rows", async (t) => {
    const secondPage = deferred();
    const firstRows = Array.from({ length: 10 }, (_, index) => apiComment(index + 1, `댓글 ${index + 1}`));
    const fixture = createFixture({
        withIntersectionObserver: true,
        fetchComments: ({ offset }) =>
            offset === 0 ? apiContent({ next: 10, rows: firstRows, totalCount: 11 }) : secondPage.promise,
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelectorAll("[data-bcvc-comment-key]").length === 10);
    const firstRow = document.querySelector("[data-bcvc-comment-key='id:1']");
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    const focusTarget = document.querySelector("[data-bcvc-action='refresh']");
    panel.scrollTop = 80;
    focusTarget.focus();
    await delay(30);
    const originalPanelQuerySelectorAll = panel.querySelectorAll;
    let mirroredRowScans = 0;
    panel.querySelectorAll = function (selector) {
        if (selector === "[data-bcvc-comment-id]") mirroredRowScans += 1;
        return originalPanelQuerySelectorAll.call(this, selector);
    };

    const activeObserver = fixture.intersectionObservers.find((observer) => observer.targets.length);
    assert.ok(activeObserver);
    activeObserver.trigger();
    activeObserver.trigger();
    document.querySelector("[data-bcvc-action='load-more']")?.click();
    assert.equal(fixture.requests.filter((request) => request.offset === 10).length, 1);
    assert.equal(mirroredRowScans, 0, "a loading-only footer update must not rescan mirrored native assets");

    secondPage.resolve(
        apiContent({
            next: null,
            rows: [apiComment(10, "중복"), apiComment(11, "추가 댓글 1:41:55")],
            totalCount: 11,
        })
    );
    await waitForCondition(() => document.querySelectorAll("[data-bcvc-comment-key]").length === 11);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1']"), firstRow);
    assert.equal(document.activeElement, focusTarget);
    assert.equal(panel.scrollTop, 80);
    assert.equal(document.querySelector("[data-bcvc-action='load-more']"), null);
    panel.querySelectorAll = originalPanelQuerySelectorAll;
    assert.equal(mirroredRowScans, 1, "appending a page must sync native assets once for the new rows");
});

test("a malformed comment cursor keeps the page and waits for a manual retry of its actual offset", async (t) => {
    for (const [failureOffset, badNext] of [
        [0, 0.5],
        [900, "900.5"],
    ]) {
        await t.test(String(badNext), async (t) => {
            const fixture = createFixture({
                withIntersectionObserver: true,
                fetchComments: (request, index, fetchPage) => fetchPage(request),
            });
            t.after(() => {
                fixture.emitOptions({ vodCommentTabsEnabled: false });
                fixture.window.close();
            });
            let repaired = false;
            const { document, window } = fixture;
            const sent = [];
            window.fetch = async (url) => {
                const offset = Number(new URL(url).searchParams.get("offset"));
                sent.push(offset);
                const start = { 0: 0, 900: 10, 780: 20 }[offset];
                const rows = Array.from({ length: start === 20 ? 1 : 10 }, (_, i) => apiComment(start + i + 1, "표본"));
                const next = offset === failureOffset && !repaired ? badNext : { 0: 900, 900: 780, 780: null }[offset];
                return {
                    ok: true,
                    json: async () => ({ code: 200, content: apiContent({ rows, next, totalCount: 21 }) }),
                };
            };
            const panel = document.getElementById("cheese-spanner-vod-comment-panel");
            const active = () => fixture.intersectionObservers.find((observer) => observer.targets.length);
            const loaded = () => panel.getAttribute("aria-busy") === "false";
            clickCommentTab(document);
            await waitForCondition(() => loaded() && panel.querySelector("[data-bcvc-comment-key]"));
            let stale;
            if (failureOffset) {
                const observer = active();
                const [target] = observer.targets;
                stale = () => observer.callback([{ isIntersecting: true, target }]);
                observer.trigger();
                await waitForCondition(() => sent.length === 2 && loaded());
            }
            const first = panel.querySelector("[data-bcvc-comment-key]");
            assert.equal(panel.querySelectorAll("[data-bcvc-comment-key]").length, failureOffset ? 20 : 10);
            assert.equal(panel.querySelector("[data-bcvc-action='load-more']"), null);
            assert.equal(active(), undefined);
            const retry = panel.querySelector("[data-bcvc-action='retry-more']");
            assert.ok(retry);
            stale?.();
            assert.equal(retry.isConnected, true);
            repaired = true;
            retry.click();
            await waitForCondition(() => loaded() && active());
            for (let i = 0; i < (failureOffset ? 1 : 2); i++) {
                active().trigger();
                await waitForCondition(loaded);
            }
            const expected = failureOffset ? [0, 900, 900, 780] : [0, 0, 900, 780];
            assert.deepEqual(sent, expected);
            assert.deepEqual(
                fixture.requests.map(({ offset }) => offset),
                expected
            );
            assert.equal(panel.querySelector("[data-bcvc-comment-key]"), first);
            assert.equal(panel.querySelectorAll("[data-bcvc-comment-key]").length, 21);
            assert.equal(panel.querySelector(".bcvc-more-button"), null);
        });
    }
});

test("VOD comment stickers use the native width and retain their source aspect ratio and URL", async (t) => {
    const sticker = {
        attachType: "STICKER",
        attachValue: "https://storep-phinf.pstatic.net/pack/sticker.png?type=p100_100",
        extraJson: JSON.stringify({ width: 96, height: 96 }),
    };
    const photo = { attachType: "PHOTO", attachValue: "https://other.pstatic.net/photo.png?type=original" };
    const fixture = createFixture({
        fetchComments: () =>
            apiContent({
                rows: [
                    apiComment(1, "", { attaches: [sticker] }),
                    apiComment(2, "", { attaches: [sticker, photo] }),
                    apiComment(3, "", { attaches: [photo] }),
                ],
                totalCount: 3,
            }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.window.close();
    });
    clickCommentTab(fixture.document);
    await waitForCondition(() => fixture.document.querySelectorAll(".bcvc-attachment").length === 4);
    const stickers = fixture.document.querySelectorAll('.bcvc-attachment[data-type="STICKER"]');
    assert.equal(stickers.length, 2);
    for (const image of stickers) {
        const style = fixture.window.getComputedStyle(image);
        assert.equal(image.src, sticker.attachValue);
        assert.equal(image.alt, "댓글 스티커");
        assert.deepEqual(
            [style.width, style.height, style.maxWidth, style.borderRadius],
            ["103px", "auto", "100%", "0px"]
        );
        assert.equal(style.backgroundColor, "rgba(0, 0, 0, 0)");
        assert.equal(fixture.window.getComputedStyle(image.parentElement).marginTop, "5px");
    }
    for (const image of fixture.document.querySelectorAll('.bcvc-attachment[data-type="PHOTO"]')) {
        assert.equal(image.src, photo.attachValue, "other image hosts keep their query parameters");
    }
});

test("VOD photo rows keep native thumbnail sizes, count badges and the source photo order", async (t) => {
    const photo = (id, width, height) => ({
        attachType: "PHOTO",
        attachValue: `https://nng-phinf.pstatic.net/${id}.jpg?type=original`,
        extraJson: JSON.stringify({ width, height }),
    });
    const sticker = { attachType: "STICKER", attachValue: "https://storep-phinf.pstatic.net/sticker.png" };
    const landscape = Array.from({ length: 5 }, (_, i) => photo(i + 1, 800, 450));
    const mixed = [photo(1, 400, 700), ...landscape.slice(1)];
    const fixture = createFixture({
        fetchComments: () =>
            apiContent({
                rows: [
                    apiComment(1, "", { attaches: landscape }),
                    apiComment(2, "", { attaches: mixed }),
                    apiComment(3, "", { attaches: [sticker, ...landscape] }),
                    apiComment(4, "", { attaches: [sticker, ...mixed] }),
                    apiComment(5, "", { attaches: [photo(1, 240, 1200)] }),
                ],
            }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.window.close();
    });
    clickCommentTab(fixture.document);
    await waitForCondition(() => fixture.document.querySelector('[data-bcvc-comment-id="5"] .bcvc-photo'));
    const attachments = (id) => fixture.document.querySelector(`[data-bcvc-comment-id="${id}"] .bcvc-attachments`);
    const combinations = [
        [1, "wide", 2, "+3"],
        [2, "square", 5, null],
        [3, "wide", 1, "+4"],
        [4, "square", 4, null],
        [5, "single", 1, null],
    ];
    for (const [id, layout, count, more] of combinations) {
        const wrapper = attachments(id);
        const buttons = Array.from(wrapper.querySelectorAll("button.bcvc-photo"));
        assert.equal(buttons.length, count);
        assert.ok(buttons.every((button) => button.dataset.layout === layout));
        assert.equal(buttons.at(-1).querySelector(".bcvc-photo-more")?.textContent ?? null, more);
        assert.equal(fixture.window.getComputedStyle(wrapper).overflowX, "auto");
        for (const [i, button] of buttons.entries()) {
            assert.equal(button.getAttribute("aria-haspopup"), "dialog");
            assert.equal(button.querySelector("img").src, `https://nng-phinf.pstatic.net/${i + 1}.jpg?type=w375`);
        }
    }
    assert.ok(attachments(3).firstElementChild.matches('img[data-type="STICKER"]'));
    assert.equal(attachments(3).querySelector("button").getAttribute("aria-label"), "첨부 사진 1/5 크게 보기");
    assert.equal(attachments(5).querySelector("img").style.aspectRatio, "240 / 1200");
    assert.equal(fixture.window.getComputedStyle(attachments(2).querySelector("img")).aspectRatio, "1 / 1");
    assert.equal(fixture.window.getComputedStyle(attachments(1).querySelector("img")).height, "103px");

    const strip = attachments(2);
    Object.defineProperties(strip, { clientWidth: { value: 293 }, scrollWidth: { value: 547 } });
    strip.getBoundingClientRect = () => ({ left: 0, right: 293 });
    strip.scrollLeft = 238;
    const last = strip.lastElementChild;
    last.getBoundingClientRect = () => ({ left: 206, right: 309 });
    last.focus();
    assert.equal(strip.scrollLeft, 254, "the last tile and its focus outline are fully visible");
    const first = strip.firstElementChild;
    first.getBoundingClientRect = () => ({ left: -254, right: -151 });
    first.focus();
    assert.equal(strip.scrollLeft, 0);
});

test("VOD photo viewers keep playback keys away from page shortcuts and preserve button defaults", (t) => {
    const fixture = createFixture();
    const { document, window } = fixture;
    t.after(() => window.close());
    const windowKeys = [];
    const recordKey = (event) => windowKeys.push(event.type);
    window.addEventListener("keydown", recordKey);
    window.addEventListener("keyup", recordKey);
    function press(target, key, modifiers = {}) {
        windowKeys.length = 0;
        const targetKeys = [];
        for (const type of ["keydown", "keyup"]) {
            target.addEventListener(type, () => targetKeys.push(type), { once: true });
            const event = new window.KeyboardEvent(type, { key, ...modifiers, bubbles: true, cancelable: true });
            assert.equal(target.dispatchEvent(event), true, `${key} keeps its browser default`);
        }
        assert.deepEqual(targetKeys, ["keydown", "keyup"], "the focused viewer control gets both phases");
        return [...windowKeys];
    }
    const pageKeys = ["keydown", "keyup"];
    for (const viewer of [
        '<div class="yarl__portal" role="dialog" aria-label="Lightbox"><button>다음</button></div>',
        '<dialog class="bcvc-photo-viewer" open><button>다음</button></dialog>',
    ]) {
        document.body.insertAdjacentHTML("beforeend", viewer);
        const dialog = document.body.lastElementChild;
        for (const key of [" ", "f", "k", "m", "t", "c", "ㄹ", "ㅏ", "ㅡ", "ㅅ", "ㅊ"]) {
            assert.deepEqual(press(dialog, key), []);
        }
        const button = dialog.querySelector("button");
        assert.deepEqual(press(button, " "), []);
        for (const key of ["Enter", "Tab", "Escape", "ArrowRight", "+"]) {
            assert.deepEqual(press(button, key), pageKeys);
        }
        assert.deepEqual(press(button, "f", { ctrlKey: true }), pageKeys);
        dialog.remove();
    }
    document.body.insertAdjacentHTML("beforeend", '<div role="dialog" aria-label="다른 패널"></div>');
    assert.deepEqual(press(document.body.lastElementChild, "f"), pageKeys);
    const portal = document.createElement("div");
    portal.className = "yarl__portal";
    portal.setAttribute("role", "dialog");
    portal.setAttribute("aria-label", "Lightbox");
    document.body.append(portal);
    fixture.emitRoute("/");
    assert.deepEqual(press(portal, "f"), pageKeys);
    fixture.emitRoute("/video/456");
    assert.deepEqual(press(portal, "f"), []);
    fixture.emitOptions({ vodCommentTabsEnabled: false });
    assert.deepEqual(press(portal, "f"), pageKeys);
});

test("VOD photo buttons delegate only the matching native gallery and open missing photos in a modal", async (t) => {
    const src = (name) => `https://nng-phinf.pstatic.net/${name}.jpg`;
    const fixture = createFixture({
        fetchComments: () =>
            apiContent({
                rows: [
                    apiComment(42, "사진", {
                        attaches: ["first", "second"].map((name) => ({ attachType: "PHOTO", attachValue: src(name) })),
                    }),
                ],
            }),
        nativeCommentsHtml: `<div id="commentArea"><div id="commentBox-42"><div class="_attachment_test_1">
            <button class="_image_button_test"><img src="${src("first")}?type=w375"></button>
            <button class="_image_button_test"><span style='background-image:url("${src("second")}?type=w375")'></span></button>
            </div><div id="commentBox-43"><div class="_attachment_reply_1"><button class="_image_button_reply">
            <img src="${src("other")}?type=w375"></button></div></div></div></div>`,
    });
    const { document, window } = fixture;
    // JSDOM does not implement the HTML dialog methods. Chrome's top layer is checked separately.
    window.HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
    };
    window.HTMLDialogElement.prototype.close = function () {
        this.open = false;
        this.dispatchEvent(new window.Event("close"));
    };
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        window.close();
    });
    clickCommentTab(document);
    await waitForCondition(() => document.querySelectorAll(".bcvc-photo").length === 2);
    const [first, second] = document.querySelectorAll(".bcvc-photo");
    const nativeButtons = document.querySelectorAll("#commentBox-42 button");
    const clicks = [];
    nativeButtons.forEach((button, index) => button.addEventListener("click", () => clicks.push(index)));
    second.click();
    assert.deepEqual(clicks, [1]);
    assert.equal(document.querySelector(".bcvc-photo-viewer"), null);

    // A reused row still has this ID and second thumbnail, but its first photo now belongs to another album.
    nativeButtons[0].querySelector("img").src = src("replacement") + "?type=w375";
    second.click();
    const dialog = document.querySelector("dialog.bcvc-photo-viewer[open]");
    assert.ok(dialog);
    assert.deepEqual(clicks, [1]);
    const previousImage = dialog.querySelector("img");
    assert.equal(previousImage.src, src("second"));
    assert.equal(dialog.querySelector(".bcvc-photo-counter").textContent, "2 / 2");
    assert.equal(dialog.querySelector("[data-direction='next']").disabled, true);
    const prev = dialog.querySelector("[data-direction='prev']");
    prev.focus();
    prev.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    assert.equal(dialog.querySelector("img").src, src("first"));
    previousImage.dispatchEvent(new window.Event("error"));
    assert.equal(dialog.querySelector(".bcvc-photo-status").textContent, "사진 불러오는 중");
    dialog.querySelector("img").dispatchEvent(new window.Event("load"));
    assert.equal(dialog.querySelector(".bcvc-photo-status").hidden, true);
    assert.equal(prev.disabled, true);
    assert.equal(document.activeElement, dialog.querySelector(".bcvc-photo-stage"));
    document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    assert.equal(dialog.querySelector("img").src, src("second"));
    dialog.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(document.querySelector(".bcvc-photo-viewer"), null);
    assert.equal(document.activeElement, second);

    document.getElementById("commentArea").remove();
    first.click();
    assert.equal(document.querySelector("dialog[open] img").src, src("first"));
    fixture.emitOptions({ vodCommentTabsEnabled: false });
    assert.equal(document.querySelector(".bcvc-photo-viewer"), null);
    first.click();
    assert.equal(document.querySelector(".bcvc-photo-viewer"), null, "detached thumbnails cannot reopen a viewer");
});

test("VOD comment sorts cache loaded rows while refresh reloads only the active order", async (t) => {
    const fixture = createFixture({
        fetchComments: ({ orderType }, index) =>
            apiContent({ rows: [apiComment(index + 1, `${orderType} 댓글`)], totalCount: 1 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() =>
        /POPULAR 댓글/.test(document.getElementById("cheese-spanner-vod-comment-panel").textContent)
    );
    const sort = document.querySelector(".bcvc-sort");
    const summary = sort.previousElementSibling;
    assert.equal(summary.firstElementChild.getAttribute("data-bcvc-count"), "1");
    assert.equal(summary.lastElementChild.getAttribute("data-bcvc-action"), "refresh");
    assert.equal(fixture.window.getComputedStyle(sort).gap, "8px");
    const style = fixture.window.getComputedStyle(sort.firstElementChild);
    assert.deepEqual(
        [style.fontSize, style.lineHeight, style.fontWeight, style.padding, style.minHeight],
        ["13px", "14px", "400", "4px 6px", "28px"]
    );
    assert.deepEqual(
        Array.from(document.querySelectorAll("[data-bcvc-action='sort']")).map((button) => ({
            label: button.textContent,
            order: button.getAttribute("data-bcvc-order"),
            pressed: button.getAttribute("aria-pressed"),
        })),
        [
            { label: "인기순", order: "POPULAR", pressed: "true" },
            { label: "최신순", order: "DESC", pressed: "false" },
            { label: "등록순", order: "ASC", pressed: "false" },
        ]
    );
    const desc = document.querySelector("[data-bcvc-action='sort'][data-bcvc-order='DESC']");
    desc.focus();
    desc.click();
    await waitForCondition(() =>
        /DESC 댓글/.test(document.getElementById("cheese-spanner-vod-comment-panel").textContent)
    );
    assert.equal(document.activeElement, document.querySelector("[data-bcvc-action='sort'][data-bcvc-order='DESC']"));
    const popular = document.querySelector("[data-bcvc-action='sort'][data-bcvc-order='POPULAR']");
    popular.focus();
    popular.click();
    assert.match(document.getElementById("cheese-spanner-vod-comment-panel").textContent, /POPULAR 댓글/);
    assert.equal(
        document.activeElement,
        document.querySelector("[data-bcvc-action='sort'][data-bcvc-order='POPULAR']")
    );
    assert.equal(fixture.requests.length, 2, "returning to a loaded sort must use memory state");

    const refresh = document.querySelector("[data-bcvc-action='refresh']");
    refresh.focus();
    refresh.click();
    await waitForCondition(() => fixture.requests.length === 3);
    await waitForCondition(() => document.activeElement === document.querySelector("[data-bcvc-action='refresh']"));
    assert.equal(fixture.requests[2].orderType, "POPULAR");
    assert.equal(fixture.requests[2].offset, 0);
});

test("returning to a comment order restores the first readable row after estimated heights settle", async (t) => {
    const rows = Array.from({ length: 63 }, (_, i) => apiComment(i + 1, `본문 ${i + 1}`));
    const earlier = { attaches: [{ attachType: "PHOTO", attachValue: "https://nng-phinf.pstatic.net/earlier.jpg" }] };
    rows[27] = apiComment(28, "사진이 있는 앞 댓글", earlier);
    rows[28].replyComments = [
        apiComment(290, "사진이 있는 답글", {
            attaches: [{ attachType: "PHOTO", attachValue: "https://nng-phinf.pstatic.net/reply.jpg" }],
        }),
    ];
    rows[32] = apiComment(33, "아래에 있는 사진", earlier);
    rows[29] = apiComment(30, "긴 댓글 ".repeat(80), {
        attaches: [{ attachType: "PHOTO", attachValue: "https://nng-phinf.pstatic.net/sample.jpg" }],
    });
    rows[29].replyComments = [apiComment(300, "답글 ".repeat(110))];
    const f = createFixture({
        fetchComments: ({ orderType }) =>
            apiContent({ rows: orderType === "POPULAR" ? rows : [apiComment(90, "다른 정렬")] }),
    });
    t.after(() => {
        f.emitOptions({ vodCommentTabsEnabled: false });
        f.window.close();
    });
    const { document, window } = f;
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    const target = () => panel.querySelector("[data-bcvc-comment-key='id:30']");
    const sort = (order) => panel.querySelector(`[data-bcvc-action='sort'][data-bcvc-order='${order}']`).click();
    const frame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));
    clickCommentTab(document);
    await waitForCondition(target);
    target().querySelector(".bcvc-message-toggle").click();
    target().querySelector(".bcvc-reply-toggle").click();
    target().querySelector(".bcvc-replies .bcvc-message-toggle").click();

    const firstList = panel.querySelector(".bcvc-list");
    const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
    let measuredExtra = 0;
    let restoredHeight = 93;
    panel.getBoundingClientRect = () => ({ top: 100, bottom: 635, height: 535 });
    window.HTMLElement.prototype.getBoundingClientRect = function () {
        if (this.matches(".bcvc-toolbar")) return { top: 100, bottom: 177, height: 77 };
        if (!this.matches(".bcvc-list > .bcvc-comment")) return originalRect.call(this);
        const index = Number(this.getAttribute("data-bcvc-comment-id")) - 1;
        const oldList = this.parentNode === firstList;
        const estimate = oldList ? 143 : 93;
        const height = !oldList && index === 29 ? restoredHeight : estimate;
        const shift = oldList ? 0 : (index > 0 ? measuredExtra : 0) + (index > 29 ? restoredHeight - estimate : 0);
        const top = 177 + index * estimate + shift - panel.scrollTop;
        return { top, bottom: top + height, height };
    };
    // The previous row is still behind the 77px sticky toolbar. Row 30 is the first readable row.
    panel.scrollTop = 4200;
    panel.dispatchEvent(new window.Event("scroll"));
    assert.equal(target().getBoundingClientRect().top, 124);
    sort("DESC");
    await waitForCondition(() => panel.querySelector("[data-bcvc-comment-key='id:90']"));
    window.requestAnimationFrame(() => {
        measuredExtra = 160;
    });
    sort("POPULAR");
    await frame();
    await frame();
    assert.equal(target().getBoundingClientRect().top, 124, "the same row is still 53px under the toolbar");
    assert.equal(panel.scrollTop, 2910);
    assert.equal(target().querySelector(".bcvc-replies").hidden, false);
    assert.equal(target().querySelector(".bcvc-message-toggle"), null);
    assert.equal(document.activeElement.getAttribute("data-bcvc-order"), "POPULAR");
    assert.equal(f.requests.length, 2);

    // A row can be scrolled deeper than its initial intrinsic size. Simulate Chromium adjusting the
    // scroll position as offscreen rows get measured, unless native anchoring is suspended for restoration.
    restoredHeight = 250;
    panel.scrollTop += 59.3;
    const deepTop = target().getBoundingClientRect().top;
    sort("DESC");
    measuredExtra = 0;
    restoredHeight = 93;
    window.requestAnimationFrame(() => {
        measuredExtra = 160;
        restoredHeight = 250;
        if (panel.style.getPropertyValue("overflow-anchor") !== "none") panel.scrollTop += 88.8;
    });
    sort("POPULAR");
    await frame();
    await frame();
    assert.ok(
        Math.abs(target().getBoundingClientRect().top - deepTop) < 1,
        "preserve deep offsets after native anchoring"
    );
    assert.equal(panel.style.getPropertyValue("overflow-anchor"), "");

    // A previously viewed photo may still be waiting for its lazy load after both animation frames.
    const attachment = (id) => panel.querySelector(`[data-bcvc-comment-id="${id}"] img.bcvc-attachment`);
    for (const id of [28, 290]) {
        Object.defineProperties(attachment(id), { naturalWidth: { value: 430 }, naturalHeight: { value: id } });
    }
    const photo = target().querySelector("img.bcvc-attachment");
    Object.defineProperties(photo, { naturalWidth: { value: 500 }, naturalHeight: { value: 281 } });
    sort("DESC");
    restoredHeight = 69;
    sort("POPULAR");
    const restoredPhoto = target().querySelector("img.bcvc-attachment");
    assert.notEqual(restoredPhoto, photo);
    assert.equal(restoredPhoto.width, 500, "the same attachment reserves its intrinsic dimensions");
    assert.equal(restoredPhoto.height, 281);
    assert.equal(restoredPhoto.loading, "lazy");
    assert.equal(attachment(28).height, 28, "reserve the preceding photo before the first layout");
    assert.equal(attachment(290).height, 290, "a reply above the reading line can also shift it");
    assert.equal(attachment(33).hasAttribute("width"), false, "later rows do not affect the anchor");
    // An author CSS rule of aspect-ratio:auto would override the HTML width/height ratio before decoding.
    const sheet = document.getElementById("cheese-spanner-vod-comment-tabs-style").sheet;
    const overrides = [...sheet.cssRules].filter(
        (rule) => rule.style?.getPropertyValue("aspect-ratio") && restoredPhoto.matches(rule.selectorText)
    );
    assert.equal(overrides.length, 0, "single photos use the intrinsic attribute ratio until loaded");
    await frame();
    restoredHeight = 250;
    await frame();
    assert.ok(Math.abs(target().getBoundingClientRect().top - deepTop) < 1);

    // The layout from the previous picture must not be applied to a different source.
    restoredPhoto.src = "https://nng-phinf.pstatic.net/different.jpg";
    Object.defineProperties(restoredPhoto, { naturalWidth: { value: 10 }, naturalHeight: { value: 40 } });
    sort("DESC");
    sort("POPULAR");
    assert.equal(target().querySelector("img.bcvc-attachment").hasAttribute("width"), false);
    assert.equal(attachment(28).height, 28, "preserve measurements across another sort before decoding");
    panel.scrollTop = 700;
    panel.dispatchEvent(new window.Event("scroll"));
    measuredExtra = 270;
    await frame();
    await frame();
    assert.equal(panel.scrollTop, 700, "a user scroll cancels any pending correction");
    assert.equal(panel.style.getPropertyValue("overflow-anchor"), "");
    sort("DESC");
    sort("POPULAR");
    document.getElementById("cheese-spanner-vod-comment-chat-tab").click();
    assert.equal(panel.style.getPropertyValue("overflow-anchor"), "", "hiding a panel restores native scrolling");
    clickCommentTab(document);
    panel.scrollTop = 0;
    sort("DESC");
    sort("POPULAR");
    await frame();
    await frame();
    assert.equal(panel.scrollTop, 0, "a return to the top discards the old anchor");
    assert.equal(f.requests.length, 2);
});

test("VOD comment tabs abort stale VOD work and clean up on route exit or disable", async (t) => {
    const firstRequest = deferred();
    const fixture = createFixture({
        fetchComments: ({ objectId }) =>
            objectId === "12345"
                ? firstRequest.promise
                : apiContent({ rows: [apiComment(9, "새 VOD 댓글")], totalCount: 1 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    const oldSignal = fixture.requests[0].signal;
    fixture.emitRoute("/video/67890");
    assert.equal(oldSignal.aborted, true);
    await waitForCondition(() => document.getElementById("cheese-spanner-vod-comment-chat-tab"));
    assert.equal(document.getElementById("cheese-spanner-vod-comment-chat-tab").getAttribute("aria-selected"), "true");
    assert.equal(document.querySelector("[role='log']").getAttribute("data-bcvc-tab-hidden"), null);

    clickCommentTab(document);
    await waitForCondition(() =>
        /새 VOD 댓글/.test(document.getElementById("cheese-spanner-vod-comment-panel").textContent)
    );
    firstRequest.resolve(apiContent({ rows: [apiComment(1, "늦은 이전 댓글")] }));
    await delay();
    assert.doesNotMatch(document.getElementById("cheese-spanner-vod-comment-panel").textContent, /늦은 이전 댓글/);

    fixture.emitRoute("/lives");
    assert.equal(document.getElementById("cheese-spanner-vod-comment-tabs"), null);
    assert.equal(document.getElementById("vod-aside").hasAttribute("data-bcvc-mounted"), false);
    fixture.emitRoute("/video/99999");
    await waitForCondition(() => document.getElementById("cheese-spanner-vod-comment-tabs"));
    fixture.emitOptions({ vodCommentTabsEnabled: false });
    assert.equal(document.getElementById("cheese-spanner-vod-comment-tabs"), null);
    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel"), null);
    assert.equal(document.querySelector("[role='log']").getAttribute("aria-hidden"), null);
    assert.equal(document.querySelector(".native-chat-header h2").textContent, "라이브 채팅 다시보기");
    assert.equal(document.querySelector(".native-chat-header h2").hasAttribute("data-bcvc-heading"), false);
});

test("VOD comment tab keyboard navigation keeps roving tabindex", (t) => {
    const fixture = createFixture();
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document, window } = fixture;
    const chat = document.getElementById("cheese-spanner-vod-comment-chat-tab");
    const comments = document.getElementById("cheese-spanner-vod-comment-comment-tab");

    chat.focus();
    chat.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
    assert.equal(document.activeElement, comments);
    assert.equal(comments.tabIndex, 0);
    comments.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key: "Home" }));
    assert.equal(document.activeElement, chat);
    assert.equal(chat.tabIndex, 0);
    chat.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }));
    assert.equal(document.activeElement, comments, "ArrowLeft from the first tab must wrap to the last tab");
    comments.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
    assert.equal(document.activeElement, chat, "ArrowRight from the last tab must wrap to the first tab");
    chat.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key: "End" }));
    assert.equal(document.activeElement, comments);
});

test("VOD tabs survive fullscreen panel reopen and restore native panels outside fullscreen", async (t) => {
    const fixture = createFixture({ fetchComments: () => apiContent({ rows: [apiComment("fs", "전체화면 댓글")] }) });
    const { document, window } = fixture;
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    clickCommentTab(document);
    await waitForCondition(() =>
        document.getElementById("cheese-spanner-vod-comment-panel")?.textContent.includes("전체화면 댓글")
    );
    const root = document.getElementById("player-layout");
    let fullscreen = root;
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreen });
    document.dispatchEvent(new window.Event("fullscreenchange"));
    assert.ok(document.getElementById("cheese-spanner-vod-comment-comment-tab"));
    assert.equal(
        document.getElementById("cheese-spanner-vod-comment-comment-tab").getAttribute("aria-selected"),
        "true"
    );
    const oldAside = document.getElementById("vod-aside");
    oldAside.remove();
    await waitForCondition(() => !document.getElementById("cheese-spanner-vod-comment-panel"));
    root.insertAdjacentHTML("beforeend", chatAsideHtml());
    await waitForCondition(() => document.getElementById("cheese-spanner-vod-comment-comment-tab"));
    assert.equal(document.querySelectorAll("[role='tablist']").length, 1);
    document.getElementById("cheese-spanner-vod-comment-chat-tab").click();
    assert.equal(document.querySelector("#vod-aside [role='log']").hasAttribute("data-bcvc-tab-hidden"), false);
    clickCommentTab(document);
    assert.equal(fixture.requests.length, 1);
    fullscreen = fixture.video;
    document.dispatchEvent(new window.Event("fullscreenchange"));
    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel"), null);
    assert.equal(document.querySelector("#vod-aside [role='log']").hasAttribute("data-bcvc-tab-hidden"), false);
    fullscreen = null;
    document.dispatchEvent(new window.Event("fullscreenchange"));
    assert.ok(document.getElementById("cheese-spanner-vod-comment-panel"));
    fixture.emitRoute("/video/67890");
    await waitForCondition(
        () => document.getElementById("cheese-spanner-vod-comment-chat-tab")?.getAttribute("aria-selected") === "true"
    );
    fixture.emitOptions({ vodCommentTabsEnabled: false });
    assert.equal(document.querySelector("[data-bcvc-mounted]"), null);
});

test("VOD comment body keeps body typography before native comments arrive and after fullscreen remount", async (t) => {
    const fixture = createFixture();
    const { document, window } = fixture;
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const panel = () => document.getElementById("cheese-spanner-vod-comment-panel");
    assert.equal(panel().style.getPropertyValue("--bcvc-font-family"), "system-ui, sans-serif");
    document.getElementById("below-player").innerHTML =
        '<div id="commentArea" style="font-family:Verdana,sans-serif"><button style="font-family:Tahoma,serif">인기순</button><div id="commentBox-1">원본 댓글</div></div>';
    await waitForCondition(() => panel().style.getPropertyValue("--bcvc-font-family") === "Verdana, sans-serif");
    assert.equal(panel().style.getPropertyValue("--bcvc-toolbar-font-family"), "Tahoma, serif");
    document.getElementById("commentArea").remove();
    Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        value: document.getElementById("player-layout"),
    });
    document.getElementById("vod-aside").remove();
    document.dispatchEvent(new window.Event("fullscreenchange"));
    document.getElementById("player-layout").insertAdjacentHTML("beforeend", chatAsideHtml());
    await waitForCondition(() => panel());
    assert.equal(panel().style.getPropertyValue("--bcvc-font-family"), "system-ui, sans-serif");
    assert.equal(panel().style.getPropertyValue("--bcvc-toolbar-font-family"), "");
    assert.equal(
        document.getElementById("cheese-spanner-vod-comment-tabs").style.getPropertyValue("--bcvc-heading-font-family"),
        "Arial, sans-serif"
    );
});

test("VOD comments show an upload video's comments-less success response as an empty list", async (t) => {
    // 업로드 영상의 STREAMING_VIDEO 댓글 요청은 comments 키 없이 commentActive만 담은 code 200 응답을 받아요.
    let call = 0;
    const fixture = createFixture({
        fetchComments: async () => {
            call += 1;
            return call === 1 ? { commentActive: true } : { commentActive: false };
        },
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    const panelText = () => document.getElementById("cheese-spanner-vod-comment-panel")?.textContent || "";

    clickCommentTab(document);
    await waitForCondition(() => /등록된 댓글 없음\./.test(panelText()));
    assert.doesNotMatch(panelText(), /댓글 불러오기 실패./);
    assert.equal(document.querySelector("[data-bcvc-action='retry-initial']"), null);

    document.querySelector("[data-bcvc-action='refresh']").click();
    await waitForCondition(() => /댓글을 사용할 수 없는 영상\./.test(panelText()));
    assert.doesNotMatch(panelText(), /댓글 불러오기 실패./);
});

test("VOD comment rows capped by the per-order reply budget still show the reply limit notice", async (t) => {
    const parents = Array.from({ length: 7 }, (_, parentIndex) => {
        const parent = apiComment(parentIndex + 1, `부모 ${parentIndex + 1}`);
        parent.replyComments = Array.from({ length: parentIndex === 0 ? 51 : 50 }, (_, replyIndex) => ({
            commentId: 1000 + parentIndex * 100 + replyIndex,
            commentType: "COMMENT",
            content: `답글 ${parentIndex + 1}-${replyIndex + 1}`,
            createdDate: "20260104225605",
            deleted: false,
            hideByCleanBot: false,
            user: { userIdHash: `reply-${parentIndex}-${replyIndex}`, userNickname: "답글 작성자" },
        }));
        return parent;
    });
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: parents, totalCount: parents.length }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelectorAll("[data-bcvc-reply='1']").length === 300);
    const cappedRow = document.querySelector("[data-bcvc-comment-key='id:7']");
    const cappedLimit = cappedRow.querySelector(".bcvc-reply-limit");
    assert.equal(cappedRow.querySelector("[data-bcvc-action='reply-toggle']"), null);
    assert.match(cappedLimit.textContent, /이 정렬은 답글 최대 300개 표시\./);
    assert.equal(cappedLimit.hidden, false, "a row without a reply toggle must not hide its only limit notice");

    const perCommentRow = document.querySelector("[data-bcvc-comment-key='id:1']");
    const perCommentLimit = perCommentRow.querySelector(".bcvc-reply-limit");
    assert.match(perCommentLimit.textContent, /댓글당 답글 최대 50개 표시\./);
    assert.equal(perCommentLimit.hidden, true, "a limit under a reply toggle stays collapsed with its replies");
    perCommentRow.querySelector("[data-bcvc-action='reply-toggle']").click();
    assert.equal(perCommentLimit.hidden, false);
});

test("VOD comment load-more pages without new rows keep expanded replies and bodies in place", async (t) => {
    const longText = Array.from({ length: 30 }, (_, index) => `긴 본문 ${index + 1}줄 내용`).join("\n");
    const first = apiComment(1, longText);
    first.replyComments = [
        {
            commentId: 501,
            commentType: "COMMENT",
            content: "펼친 답글",
            createdDate: "20260104225605",
            deleted: false,
            hideByCleanBot: false,
            user: { userIdHash: "reply-501", userNickname: "답글 작성자" },
        },
    ];
    const firstRows = [first, ...Array.from({ length: 9 }, (_, index) => apiComment(index + 2, `댓글 ${index + 2}`))];
    const fixture = createFixture({
        fetchComments: ({ offset }) =>
            offset === 0
                ? apiContent({ next: 10, rows: firstRows, totalCount: 30 })
                : apiContent({ next: 20, rows: [apiComment(9, "댓글 9"), apiComment(10, "댓글 10")], totalCount: 30 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-comment-key='id:10']"));
    const renderedKeys = document.querySelectorAll("[data-bcvc-comment-key]").length;
    const firstRow = document.querySelector("[data-bcvc-comment-key='id:1']");
    const replyToggle = firstRow.querySelector("[data-bcvc-action='reply-toggle']");
    const messageToggle = firstRow.querySelector("[data-bcvc-action='message-toggle']");
    replyToggle.click();
    messageToggle.click();
    assert.equal(replyToggle.getAttribute("aria-expanded"), "true");
    assert.equal(messageToggle.isConnected, false);
    assert.equal(firstRow.querySelector(".bcvc-message-content").textContent, longText);

    document.querySelector("[data-bcvc-action='load-more']").click();
    await waitForCondition(() => fixture.requests.some((request) => request.offset === 10));
    await delay(30);

    assert.equal(document.querySelectorAll("[data-bcvc-comment-key]").length, renderedKeys);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1']"), firstRow);
    assert.equal(replyToggle.isConnected, true);
    assert.equal(replyToggle.getAttribute("aria-expanded"), "true");
    assert.equal(firstRow.querySelector(".bcvc-replies").hidden, false);
    assert.equal(firstRow.querySelector(".bcvc-message-toggle"), null);
    assert.equal(firstRow.querySelector(".bcvc-message-content").textContent, longText);
    assert.ok(document.querySelector("[data-bcvc-action='load-more']"), "the footer still offers the next offset");
});

test("VOD mirrored timecodes match native controls by seconds when the native row links more timecodes", async (t) => {
    // 원본은 `(\d+:)?\d+:\d\d`를 경계 없이 링크해 `12:34부터`도 버튼이 되지만 확장은 경계가 있는 표기만 링크해요.
    const fixture = createFixture({
        fetchComments: async () =>
            apiContent({ rows: [apiComment(1, "12:34부터 보세요 그리고 56:07")], totalCount: 1 }),
        nativeCommentsHtml: [
            '<div id="commentArea"><div id="commentBox-1">',
            '<button id="native-time-a" class="_time_fixture_108" type="button">12:34</button>',
            '<button id="native-time-b" class="_time_fixture_108" type="button">56:07</button>',
            "</div></div>",
        ].join(""),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    const clicks = [];
    for (const id of ["native-time-a", "native-time-b"]) {
        document.getElementById(id).addEventListener("click", () => clicks.push(id));
    }

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector(".bcvc-timecode"));
    await delay(30);
    const mirrored = Array.from(document.querySelectorAll(".bcvc-timecode"));
    assert.equal(mirrored.length, 1);
    assert.equal(mirrored[0].textContent, "56:07");
    assert.equal(mirrored[0].getAttribute("data-bcvc-seconds"), String(56 * 60 + 7));
    assert.match(document.querySelector(".bcvc-message").textContent, /12:34부터 보세요 그리고 56:07/);

    mirrored[0].click();
    assert.deepEqual(clicks, ["native-time-b"]);
    assert.equal(fixture.mediaState.currentTime, 100, "the matching native control owns the seek");
});

test("VOD mirrored timecodes recover their native control after a native button is removed and restored", async (t) => {
    const fixture = createFixture({
        fetchComments: async () =>
            apiContent({ rows: [apiComment(1, "12:34부터 보세요 그리고 56:07")], totalCount: 1 }),
        nativeCommentsHtml: [
            '<div id="commentArea"><div id="commentBox-1">',
            '<button id="native-time-a" class="_time_fixture_108" type="button">12:34</button>',
            '<button id="native-time-b" class="_time_fixture_108" type="button">56:07</button>',
            "</div></div>",
        ].join(""),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    const clicks = [];
    for (const id of ["native-time-a", "native-time-b"]) {
        document.getElementById(id).addEventListener("click", () => clicks.push(id));
    }

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector(".bcvc-timecode"));
    await delay(30);
    const mirrored = document.querySelector(".bcvc-timecode");
    assert.equal(mirrored.textContent, "56:07");

    // 원본 56:07 버튼만 빠지면 원본·확장 버튼 수가 1개로 같아지지만 남은 12:34는 다른 토큰이에요.
    const nativeRow = document.getElementById("commentBox-1");
    const removed = document.getElementById("native-time-b");
    removed.remove();
    await delay(40);
    assert.equal(mirrored.textContent, "56:07", "an equal count must not relabel the comment with another token");
    assert.equal(mirrored.getAttribute("data-bcvc-seconds"), String(56 * 60 + 7));
    mirrored.click();
    assert.deepEqual(clicks, [], "no native control is the same token while 56:07 is missing");
    assert.equal(fixture.mediaState.currentTime, 56 * 60 + 7, "the original seconds are used for a direct seek");

    fixture.mediaState.currentTime = 100;
    nativeRow.appendChild(removed);
    await delay(40);
    assert.equal(mirrored.textContent, "56:07");
    mirrored.click();
    assert.deepEqual(clicks, ["native-time-b"], "the restored native control is matched again");
    assert.equal(fixture.mediaState.currentTime, 100, "the restored native control owns the seek");
});

test("VOD comment shell replacement keeps the scroll position a detached panel can no longer report", async (t) => {
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "스크롤 유지")], totalCount: 1 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    const { window } = fixture.dom;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-comment-key='id:1']"));
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    // CSSOM View: 상자가 없는(문서에서 빠진) 요소의 scrollTop은 0이고 다시 붙여도 위치가 돌아오지 않아요.
    let layoutScrollTop = 0;
    Object.defineProperty(panel, "scrollTop", {
        configurable: true,
        get() {
            return this.isConnected ? layoutScrollTop : 0;
        },
        set(value) {
            if (this.isConnected) layoutScrollTop = Number(value) || 0;
        },
    });
    panel.scrollTop = 137;
    panel.dispatchEvent(new window.Event("scroll"));

    const oldAside = document.getElementById("vod-aside");
    const host = document.createElement("div");
    host.innerHTML = chatAsideHtml();
    oldAside.replaceWith(host.firstElementChild);
    layoutScrollTop = 0;
    await waitForCondition(() => panel.isConnected && document.getElementById("vod-aside") !== oldAside);
    await delay(30);

    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel"), panel);
    assert.equal(fixture.requests.length, 1);
    assert.equal(panel.scrollTop, 137, "the last connected scroll position must survive the shell swap");
});

test("VOD comment scroll events delivered to a detached panel do not overwrite the saved position", async (t) => {
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "지연 scroll")], totalCount: 1 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    const { window } = fixture.dom;

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-comment-key='id:1']"));
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    let layoutScrollTop = 0;
    Object.defineProperty(panel, "scrollTop", {
        configurable: true,
        get() {
            return this.isConnected ? layoutScrollTop : 0;
        },
        set(value) {
            if (this.isConnected) layoutScrollTop = Number(value) || 0;
        },
    });
    panel.scrollTop = 173;
    panel.dispatchEvent(new window.Event("scroll"));
    panel.scrollTop = 214;
    panel.dispatchEvent(new window.Event("scroll"));

    const oldAside = document.getElementById("vod-aside");
    const host = document.createElement("div");
    host.innerHTML = chatAsideHtml();
    oldAside.replaceWith(host.firstElementChild);
    layoutScrollTop = 0;
    // Chrome은 분리된 패널에도 지연된 scroll(scrollTop=0)을 보내요.
    assert.equal(panel.isConnected, false);
    panel.dispatchEvent(new window.Event("scroll"));
    await waitForCondition(() => panel.isConnected && document.getElementById("vod-aside") !== oldAside);
    await delay(30);

    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel"), panel);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1']").textContent.includes("지연 scroll"), true);
    assert.equal(fixture.requests.length, 1);
    assert.equal(panel.scrollTop, 214, "a late scroll from the detached panel must not replace the last position");

    // 다시 붙은 패널의 일반 scroll은 계속 저장돼요.
    panel.scrollTop = 250;
    panel.dispatchEvent(new window.Event("scroll"));
    document.getElementById("cheese-spanner-vod-comment-chat-tab").click();
    panel.scrollTop = 0;
    document.getElementById("cheese-spanner-vod-comment-comment-tab").click();
    assert.equal(panel.scrollTop, 250);
});

test("VOD comment scroll events delivered to a hidden panel do not overwrite the saved position", async (t) => {
    const fixture = createFixture({
        fetchComments: async () => apiContent({ rows: [apiComment(1, "숨김 scroll")], totalCount: 1 }),
    });
    t.after(() => {
        fixture.emitOptions({ vodCommentTabsEnabled: false });
        fixture.dom.window.close();
    });
    const { document } = fixture;
    const { window } = fixture.dom;
    const chatTab = () => document.getElementById("cheese-spanner-vod-comment-chat-tab");
    const commentTab = () => document.getElementById("cheese-spanner-vod-comment-comment-tab");

    clickCommentTab(document);
    await waitForCondition(() => document.querySelector("[data-bcvc-comment-key='id:1']"));
    const panel = document.getElementById("cheese-spanner-vod-comment-panel");
    let layoutScrollTop = 0;
    // display:none(hidden) 또는 문서에서 빠진 패널은 상자가 없어 scrollTop이 0이고 값을 받지 않아요.
    Object.defineProperty(panel, "scrollTop", {
        configurable: true,
        get() {
            return this.isConnected && !this.hidden ? layoutScrollTop : 0;
        },
        set(value) {
            if (this.isConnected && !this.hidden) layoutScrollTop = Number(value) || 0;
        },
    });
    panel.scrollTop = 214;
    panel.dispatchEvent(new window.Event("scroll"));

    chatTab().click();
    assert.equal(panel.hidden, true);
    assert.equal(panel.isConnected, true);
    layoutScrollTop = 0;
    // Chrome은 탭 전환으로 숨긴 패널에도 지연된 scroll(scrollTop=0)을 보내요.
    panel.dispatchEvent(new window.Event("scroll"));

    commentTab().click();
    assert.equal(panel.hidden, false);
    assert.equal(document.getElementById("cheese-spanner-vod-comment-panel"), panel);
    assert.equal(document.querySelector("[data-bcvc-comment-key='id:1']").textContent.includes("숨김 scroll"), true);
    assert.equal(fixture.requests.length, 1);
    assert.equal(panel.scrollTop, 214, "a late scroll from the hidden panel must not replace the last position");

    // 보이는 패널에서 맨 위로 올린 0은 정상 위치로 저장돼요.
    panel.scrollTop = 0;
    panel.dispatchEvent(new window.Event("scroll"));
    chatTab().click();
    commentTab().click();
    assert.equal(panel.scrollTop, 0, "a visible scroll to the top must still be saved");
});

test("a previous video's late chat shell does not suppress the next video's comment-only panel", async (t) => {
    for (const folded of [false, true]) {
        await t.test(folded ? "new video has a replay-chat reopen control" : "new video is chatless", async (t) => {
            const f = createFixture({
                fetchComments: async () => apiContent({ rows: [apiComment(1, "새 영상 댓글")] }),
            });
            t.after(() => {
                f.emitOptions({ vodCommentTabsEnabled: false });
                f.window.close();
            });
            const { document } = f;
            const old = document.getElementById("vod-aside");
            const section = document.getElementById("player-layout");
            const wrapper = document.createElement("div");
            wrapper.innerHTML = '<div><div id="player_layout"><div class="header_info"></div></div></div>';
            section.prepend(wrapper);
            const header = wrapper.querySelector(".header_info");
            assert.ok(old.querySelector("#cheese-spanner-vod-comment-tabs"));
            f.emitRoute("/video/23456");
            await waitForCondition(() => old.querySelector("#cheese-spanner-vod-comment-tabs"));
            old.querySelector('[role="log"]').insertAdjacentHTML(
                "beforeend",
                '<div class="_item_old_1">이전 영상의 마지막 채팅</div>'
            );
            await Promise.resolve();
            if (folded) header.innerHTML = '<button class="_folded_button_new_18">라이브 채팅 다시보기</button>';
            old.remove();
            if (folded) {
                await delay(750);
                assert.equal(document.getElementById("cheese-spanner-vod-comment-aside"), null);
                assert.equal(f.requests.length, 0);
                header.replaceChildren();
            }
            await waitForCondition(() =>
                document.getElementById("cheese-spanner-vod-comment-aside")?.textContent.includes("새 영상 댓글")
            );
            assert.deepEqual(
                f.requests.map((request) => request.objectId),
                ["23456"]
            );
        });
    }
});
