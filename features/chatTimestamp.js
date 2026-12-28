/**
 * features/chatTimestamp.js — 라이브·다시보기 채팅 닉네임 왼쪽에 서버 작성 시각을 붙인다.
 *
 * 실행 컨텍스트: isolated world. 옵션·DOM 관찰·표시를 담당하며 React 내부 값은 직접 읽지 않는다.
 * 동작 위치: /live/* 의 aside#aside-chatting, /video/* 의 aside#vod-aside 내부.
 * 하는 일:
 *   - 현재 표시된 채팅과 새로 추가·재사용된 채팅마다 MAIN-world 브리지에 원본 시각을 요청한다.
 *   - 검증된 millisecond epoch를 브라우저 현지 HH:MM으로 바꿔 data-bcmt-time + ::before로 표시한다.
 *   - 원본 서버 시각이 없거나 잘못된 행에는 현재 시각을 대신 붙이지 않는다.
 * 의존: CheeseSpannerSettings.normalizeOptions, CheeseSpanner.utils(bindFeatureOptions, createMutationObserverSync,
 *   injectStyleOnce, isLiveRoute, isVodRoute, startPageChangeDetection).
 * 옵션 키: chatTimestampEnabled, vodChatTimestampEnabled, chatToolsModeratorBoxEnabled(각 기본값 false).
 * 통신: cheese-spanner:chat-timestamp-source-request/page-ready 이벤트와 data-bcmt-source-time DOM 속성.
 * DOM 마커: data-bcmt-time(표시용 HH:MM), data-bcmt-source-time(검증된 원본 millisecond epoch).
 */
(() => {
    "use strict";

    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    if (root.chatTimestamp) return;

    const { normalizeOptions } = CheeseSpannerSettings;
    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        injectStyleOnce,
        isLiveRoute,
        isVodRoute,
        startPageChangeDetection,
    } = root.utils;
    const SOURCE_REQUEST_EVENT = "cheese-spanner:chat-timestamp-source-request";
    const PAGE_READY_EVENT = "cheese-spanner:chat-timestamp-page-ready";
    const SOURCE_TIME_ATTR = "data-bcmt-source-time";
    const TIMESTAMP_ATTR = "data-bcmt-time";
    const STYLE_ID = "cheese-spanner-chat-timestamp-style";
    const LIVE_CHAT_LOG_SELECTOR = "aside#aside-chatting [role='log']";
    const VOD_CHAT_LOG_SELECTOR = "aside#vod-aside [role='log']";
    const NICKNAME_BUTTON_SELECTOR = "button[aria-haspopup='true']";
    const MESSAGE_CONTAINER_SELECTOR = "[class*='chatting_message'], [class*='chat-message']";
    // A detached row can return as a notice without its old message class.
    const TIMESTAMP_TARGET_SELECTOR = `${MESSAGE_CONTAINER_SELECTOR}, [${TIMESTAMP_ATTR}], [${SOURCE_TIME_ATTR}]`;
    const EARLIEST_MESSAGE_TIME_MS = Date.UTC(2020, 0, 1);
    // 서버 시각은 기기 시계와 무관하게 맞는 값이에요. 기기 시계가 늦은 PC(동기화 꺼짐, 듀얼 부팅의 시간대만큼
    // 어긋난 시계 등)에서도 방금 온 채팅을 버리지 않도록 기기 시각보다 12시간 넘게 앞선 값만 잘못된 값으로 봐요.
    // MAIN 브리지(features/chatTimestampPage.js)의 같은 상한과 맞춰요.
    const MAX_FUTURE_SKEW_MS = 12 * 60 * 60 * 1000;
    const OBSERVED_ATTRIBUTES = ["aria-haspopup", "class", ...root.utils.CHAT_ROW_REUSE_ATTRIBUTES];
    const STYLE_TEXT = `
[${TIMESTAMP_ATTR}]::before {
    content: attr(${TIMESTAMP_ATTR});
    display: inline-block;
    margin-right: 4px;
    color: var(--bct-text-muted);
    font-size: inherit;
    font-weight: 400;
    font-variant-numeric: tabular-nums;
    line-height: inherit;
    white-space: nowrap;
    vertical-align: baseline;
    user-select: none;
}
`;

    let featureOptions = normalizeOptions();
    let observer = null;
    let installPending = false;
    let removePageChangeDetection = null;
    const stopIfContextLost = createContextLossGuard(() => {
        window.removeEventListener(PAGE_READY_EVENT, handlePageReady);
        teardownRuntime();
    });

    function normalizeSourceTime(rawValue) {
        if (!/^\d{13}$/.test(rawValue || "")) return null;
        const value = Number(rawValue);
        if (!Number.isSafeInteger(value)) return null;
        if (value < EARLIEST_MESSAGE_TIME_MS || value > Date.now() + MAX_FUTURE_SKEW_MS) return null;
        return value;
    }

    function formatMessageTime(messageTime) {
        const date = new Date(messageTime);
        if (!Number.isFinite(date.getTime())) return "";
        const hours = String(date.getHours()).padStart(2, "0");
        const minutes = String(date.getMinutes()).padStart(2, "0");
        return `${hours}:${minutes}`;
    }

    function isEnabled() {
        return featureOptions.chatTimestampEnabled === true || featureOptions.vodChatTimestampEnabled === true;
    }

    function getChatLogSelector() {
        // 라이브 모아보기는 화면에서 사라진 행도 서버 작성 시각과 함께 보관한다.
        if (document.hidden && !(isLiveRoute() && featureOptions.chatToolsModeratorBoxEnabled)) return "";
        if (isLiveRoute() && featureOptions.chatTimestampEnabled) return LIVE_CHAT_LOG_SELECTOR;
        if (isVodRoute() && featureOptions.vodChatTimestampEnabled) return VOD_CHAT_LOG_SELECTOR;
        return "";
    }

    function isNicknameButton(button, messageContainer) {
        if (!(button instanceof HTMLButtonElement) || button.getAttribute("aria-haspopup") !== "true") return false;
        // A surrounding group can also match the message selector. Only the nearest message owns this button.
        if (button.parentElement?.closest(MESSAGE_CONTAINER_SELECTOR) !== messageContainer) return false;

        const ownClass = typeof button.className === "string" ? button.className : "";
        if (/nickname/i.test(ownClass)) return true;
        return Boolean(button.querySelector("[class*='nickname']"));
    }

    function getNicknameButton(messageContainer) {
        if (!(messageContainer instanceof Element)) return null;
        return Array.from(messageContainer.querySelectorAll(NICKNAME_BUTTON_SELECTOR)).find((button) =>
            isNicknameButton(button, messageContainer)
        );
    }

    function collectMessageContainers(node, chatLog, containers) {
        const element = node instanceof Element ? node : node?.parentElement;
        if (!(element instanceof Element) || !chatLog.contains(element)) return;

        collectClosestMessageContainer(element, chatLog, containers);

        for (const container of element.querySelectorAll(TIMESTAMP_TARGET_SELECTOR)) containers.add(container);
    }

    function collectClosestMessageContainer(node, chatLog, containers) {
        const element = node instanceof Element ? node : node?.parentElement;
        if (!(element instanceof Element) || !chatLog.contains(element)) return;

        const closestContainer = element.closest(TIMESTAMP_TARGET_SELECTOR);
        if (closestContainer && chatLog.contains(closestContainer)) containers.add(closestContainer);
    }

    function syncMessageContainer(messageContainer, chatLog) {
        if (!(messageContainer instanceof Element) || !chatLog.contains(messageContainer)) return;
        if (!getNicknameButton(messageContainer)) {
            messageContainer.removeAttribute(TIMESTAMP_ATTR);
            messageContainer.removeAttribute(SOURCE_TIME_ATTR);
            return;
        }

        messageContainer.dispatchEvent(new Event(SOURCE_REQUEST_EVENT, { bubbles: true }));
        const messageTime = normalizeSourceTime(messageContainer.getAttribute(SOURCE_TIME_ATTR));
        const formattedTime = messageTime === null ? "" : formatMessageTime(messageTime);

        if (formattedTime && messageContainer.getAttribute(TIMESTAMP_ATTR) !== formattedTime) {
            messageContainer.setAttribute(TIMESTAMP_ATTR, formattedTime);
        } else if (!formattedTime && messageContainer.hasAttribute(TIMESTAMP_ATTR)) {
            messageContainer.removeAttribute(TIMESTAMP_ATTR);
        }
    }

    function syncChatLog(chatLog) {
        if (stopIfContextLost()) return;
        if (!(chatLog instanceof Element)) return;
        const containers = new Set();
        collectMessageContainers(chatLog, chatLog, containers);
        for (const messageContainer of containers) syncMessageContainer(messageContainer, chatLog);
    }

    function handleChatMutations(mutations, chatLog) {
        if (stopIfContextLost()) return;
        const containers = new Set();
        for (const mutation of mutations) {
            if (mutation.type === "attributes") {
                const target = mutation.target;
                if (mutation.attributeName === "class" || mutation.attributeName === "aria-haspopup") {
                    // A message or nickname can lose its native role without a row or text change.
                    // Don't walk the backlog for class updates on a wrapper or scroll container.
                    if (target.matches(TIMESTAMP_TARGET_SELECTOR)) containers.add(target);
                    if (containers.has(target) || target.closest("button")) {
                        collectClosestMessageContainer(target.parentElement, chatLog, containers);
                    }
                    continue;
                }
                collectMessageContainers(target, chatLog, containers);
                continue;
            }

            collectClosestMessageContainer(mutation.target, chatLog, containers);
            if (mutation.type === "childList") {
                for (const addedNode of mutation.addedNodes) {
                    collectMessageContainers(addedNode, chatLog, containers);
                }
            }
        }

        for (const messageContainer of containers) syncMessageContainer(messageContainer, chatLog);
    }

    function startObserver() {
        const selector = getChatLogSelector();
        if (!selector) return;
        observer = createMutationObserverSync({
            feature: "채팅 시각",
            target: selector,
            targetAttributeFilter: ["role", "id"],
            onTargetLost: clearTimestampMarkers,
            options: {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true,
                attributeFilter: OBSERVED_ATTRIBUTES,
            },
            onMutations: (mutations, chatLog) => {
                if (selector === getChatLogSelector()) handleChatMutations(mutations, chatLog);
            },
            onObserved: (_observer, chatLog) => syncChatLog(chatLog),
        });
    }

    function stopObserver() {
        observer?.disconnectAll?.();
        observer = null;
    }

    function clearTimestampMarkers(root = document) {
        for (const messageContainer of root.querySelectorAll(`[${TIMESTAMP_ATTR}], [${SOURCE_TIME_ATTR}]`)) {
            messageContainer.removeAttribute(TIMESTAMP_ATTR);
            messageContainer.removeAttribute(SOURCE_TIME_ATTR);
        }
    }

    function restartRuntime() {
        if (stopIfContextLost()) return;
        stopObserver();
        clearTimestampMarkers();
        if (isEnabled()) startObserver();
    }

    function handleVisibilityChange() {
        if (stopIfContextLost() || Boolean(observer) === Boolean(getChatLogSelector())) return;
        restartRuntime();
    }

    function installRuntime() {
        if (stopIfContextLost()) return;
        if (!isEnabled() || removePageChangeDetection) return;
        if (!document.documentElement) {
            if (!installPending) {
                installPending = true;
                document.addEventListener("DOMContentLoaded", installRuntime, { once: true });
            }
            return;
        }

        installPending = false;
        root.utils.ensureUiTheme?.();
        injectStyleOnce(STYLE_ID, STYLE_TEXT);
        document.addEventListener("visibilitychange", handleVisibilityChange);
        startObserver();
        if (!removePageChangeDetection) {
            removePageChangeDetection = startPageChangeDetection(restartRuntime);
        }
    }

    function teardownRuntime() {
        document.removeEventListener("DOMContentLoaded", installRuntime);
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        installPending = false;
        stopObserver();
        removePageChangeDetection?.();
        removePageChangeDetection = null;
        clearTimestampMarkers();
        document.getElementById(STYLE_ID)?.remove();
    }

    function applyOptions(options) {
        const previousSelector = getChatLogSelector();
        featureOptions = options;
        if (!isEnabled()) {
            if (removePageChangeDetection || installPending) teardownRuntime();
        } else if (!removePageChangeDetection) installRuntime();
        else if (previousSelector !== getChatLogSelector()) restartRuntime();
    }

    function handlePageReady() {
        if (isEnabled()) restartRuntime();
    }
    window.addEventListener(PAGE_READY_EVENT, handlePageReady);
    root.chatTimestamp = { formatMessageTime, teardownRuntime };
    bindFeatureOptions(applyOptions);
})();
