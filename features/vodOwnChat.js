/**
 * features/vodOwnChat.js — 다시보기 채팅에서 지금 로그인한 계정이 쓴 채팅을 강조한다.
 *
 * 실행 컨텍스트: isolated world. React 값은 직접 읽지 않고 MAIN 브리지(features/chatTimestampPage.js)가
 *   요청받은 메시지의 chatMessage.user를 data-bcoc-source-user로 넘긴다.
 * 동작 위치: /video/* 의 aside#vod-aside [role='log'].
 * 하는 일: getUserStatus로 로그인 계정의 userIdHash를 받아 메모리에만 두고, 메시지의 작성 계정 해시와 같으면
 *   data-bcoc-own을 붙여 강조한다. 다시보기 채팅은 작성 당시 닉네임을 보여 주므로(2026-10-21 실측) 닉네임은
 *   비교하지 않는다. 로그인하지 않았거나 확인에 실패하면 아무것도 표시하지 않고, 아무것도 저장하지 않는다.
 * 수명주기: 옵션 OFF·다시보기 밖으로 이동하면 observer·요청·표식을 정리하고, 계정 변경 신호에 다시 확인한다.
 * 옵션 키: vodOwnChatHighlightEnabled(기본 true).
 * DOM 마커: #cheese-spanner-vod-own-chat-style, data-bcoc-own, data-bcoc-source-user.
 */
(() => {
    "use strict";

    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    if (root.vodOwnChat) return;

    const { bindFeatureOptions, createMutationObserverSync, fetchJson, injectStyleOnce, isVodRoute } = root.utils;
    const USER_URL = "https://comm-api.game.naver.com/nng_main/v1/user/getUserStatus";
    const USER_REQUEST_EVENT = "cheese-spanner:chat-user-source-request";
    const PAGE_READY_EVENT = "cheese-spanner:chat-timestamp-page-ready";
    const SOURCE_USER_ATTR = "data-bcoc-source-user";
    const OWN_ATTR = "data-bcoc-own";
    const STYLE_ID = "cheese-spanner-vod-own-chat-style";
    const VOD_CHAT_LOG_SELECTOR = "aside#vod-aside [role='log']";
    const MESSAGE_CONTAINER_SELECTOR = "[class*='chatting_message'], [class*='chat-message']";
    const USER_HASH_RE = /^[A-Za-z0-9_-]{1,128}$/;
    const OBSERVED_ATTRIBUTES = ["class", ...root.utils.CHAT_ROW_REUSE_ATTRIBUTES];
    const MARKER_SELECTOR = `[${OWN_ATTR}], [${SOURCE_USER_ATTR}]`;
    const CANDIDATE_SELECTOR = `${MESSAGE_CONTAINER_SELECTOR}, ${MARKER_SELECTOR}`;

    let enabled = false;
    let userId = "";
    let generation = 0;
    let controller = null;
    let observer = null;
    let removePageChangeDetection = null;

    function getChatLog() {
        return isVodRoute() ? document.querySelector(VOD_CHAT_LOG_SELECTOR) : null;
    }

    function syncContainer(container) {
        // A group and its message can both match the selector. A group must not inherit a child's author.
        if (
            !userId ||
            !container.matches(MESSAGE_CONTAINER_SELECTOR) ||
            container.querySelector(MESSAGE_CONTAINER_SELECTOR)
        ) {
            container.removeAttribute(OWN_ATTR);
            container.removeAttribute(SOURCE_USER_ATTR);
            return;
        }
        container.dispatchEvent(new Event(USER_REQUEST_EVENT, { bubbles: true }));
        const own = container.getAttribute(SOURCE_USER_ATTR) === userId;
        if (own && !container.hasAttribute(OWN_ATTR)) container.setAttribute(OWN_ATTR, "");
        else if (!own && container.hasAttribute(OWN_ATTR)) container.removeAttribute(OWN_ATTR);
    }

    // 행 추가 mutation의 target은 목록 컨테이너예요. target 아래를 모두 훑으면 새 행 하나마다 목록 전체에
    // 작성자 확인을 다시 요청하므로, target은 자신을 감싼 메시지만 보고 하위 탐색은 추가된 노드·재사용 신호가
    // 바뀐 행에만 해요(chatTimestamp.js와 같은 범위).
    function collect(node, chatLog, containers, { descendants = true } = {}) {
        const element = node instanceof Element ? node : node?.parentElement;
        if (!(element instanceof Element) || !chatLog.contains(element)) return;
        const closest = element.closest(CANDIDATE_SELECTOR);
        if (closest && chatLog.contains(closest)) containers.add(closest);
        if (!descendants) return;
        for (const container of element.querySelectorAll(CANDIDATE_SELECTOR)) containers.add(container);
    }

    function syncAll(chatLog = getChatLog()) {
        if (!(chatLog instanceof Element)) return;
        for (const container of chatLog.querySelectorAll(CANDIDATE_SELECTOR)) syncContainer(container);
    }

    function handleMutations(mutations, chatLog) {
        if (!isVodRoute()) return;
        const containers = new Set();
        for (const mutation of mutations) {
            if (mutation.attributeName === "class") {
                if (mutation.target.matches(CANDIDATE_SELECTOR) && chatLog.contains(mutation.target)) {
                    containers.add(mutation.target);
                    collect(mutation.target.parentElement, chatLog, containers, { descendants: false });
                }
                continue;
            }
            collect(mutation.target, chatLog, containers, { descendants: mutation.type === "attributes" });
            if (mutation.type === "childList") {
                for (const node of mutation.addedNodes) collect(node, chatLog, containers);
            }
        }
        for (const container of containers) syncContainer(container);
    }

    function clearMarkers(root = document) {
        for (const container of root.querySelectorAll(MARKER_SELECTOR)) {
            container.removeAttribute(OWN_ATTR);
            container.removeAttribute(SOURCE_USER_ATTR);
        }
    }

    // 로그인 계정만 비교 기준이에요. 실패·비로그인·늦은 응답은 강조를 모두 지운 상태로 둬요.
    async function identifyUser() {
        controller?.abort();
        controller = new AbortController();
        const currentGeneration = ++generation;
        userId = "";
        syncAll();
        if (!enabled || !isVodRoute()) return;
        try {
            const json = await fetchJson(USER_URL, {
                monitorFeature: "내 채팅 강조",
                credentials: "include",
                signal: controller.signal,
                timeoutMs: 8000,
            });
            if (!enabled || currentGeneration !== generation) return;
            const user = json?.content;
            if (json?.code !== 200 || user?.loggedIn !== true || !USER_HASH_RE.test(user.userIdHash || "")) return;
            userId = user.userIdHash;
            syncAll();
        } catch (_) {
            // Logged-out or network failure leaves the replay unmarked.
        }
    }

    function handleIdentityChange(event) {
        if (event.type === "storage" && event.key !== "userStatus.idhash") return;
        if (event.type === "visibilitychange" && document.hidden) return;
        void identifyUser();
    }

    function stopRoute() {
        generation += 1;
        controller?.abort();
        controller = null;
        userId = "";
        observer?.disconnectAll?.();
        observer = null;
        clearMarkers();
    }

    function startRoute() {
        stopRoute();
        if (!enabled || !isVodRoute()) return;
        observer = createMutationObserverSync({
            feature: "내 채팅 강조",
            target: VOD_CHAT_LOG_SELECTOR,
            targetAttributeFilter: ["role", "id"],
            onTargetLost: clearMarkers,
            options: {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: OBSERVED_ATTRIBUTES,
            },
            onMutations: handleMutations,
            onObserved: (_observer, chatLog) => syncAll(chatLog),
        });
        void identifyUser();
    }

    function install() {
        if (removePageChangeDetection) return;
        // Colors come from shared/uiTheme.js (--bct-*), which follows CHZZK's light and dark themes.
        root.utils.ensureUiTheme?.();
        injectStyleOnce(
            STYLE_ID,
            `
[${OWN_ATTR}]{border-radius:var(--bct-radius-sm);background-color:var(--bct-brand-weak);box-shadow:inset 3px 0 0 var(--bct-brand-text)}
`
        );
        removePageChangeDetection = root.utils.startPageChangeDetection(startRoute);
        window.addEventListener("storage", handleIdentityChange);
        document.addEventListener("visibilitychange", handleIdentityChange);
        window.addEventListener(PAGE_READY_EVENT, startRoute);
        startRoute();
    }

    function teardown() {
        stopRoute();
        removePageChangeDetection?.();
        removePageChangeDetection = null;
        window.removeEventListener("storage", handleIdentityChange);
        document.removeEventListener("visibilitychange", handleIdentityChange);
        window.removeEventListener(PAGE_READY_EVENT, startRoute);
        document.getElementById(STYLE_ID)?.remove();
    }

    root.vodOwnChat = { teardown };
    bindFeatureOptions((options) => {
        const next = options.vodOwnChatHighlightEnabled === true;
        if (next === enabled) return;
        enabled = next;
        if (enabled) install();
        else teardown();
    });
})();
