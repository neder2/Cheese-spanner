/** Auto-hide the live chat input box until hovered, focused, composing or holding a draft (isolated world). */
(() => {
    "use strict";
    if (window.top !== window) return;

    const root = window.CheeseSpanner;
    if (root.chatInputAutoHide) return;

    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        createThrottledDomSync,
        injectStyleOnce,
        onReady,
        startPageChangeDetection,
    } = root.utils;

    const STYLE_ID = "cheese-spanner-chat-input-auto-hide-style";
    const OFFSET_STYLE_ID = "cheese-spanner-chat-input-auto-hide-offset-style";
    const SENSOR_ID = "cheese-spanner-chat-input-sensor";
    const ACTIVE_ATTR = "data-bcia-active";
    const OPEN_ATTR = "data-bcia-open";
    const RELATIVE_ATTR = "data-bcia-relative";
    const INPUT_ATTR = "data-bcia-input";
    const ASIDE_SELECTOR = "aside#aside-chatting";
    const HIDDEN_ASIDE_SELECTOR = `${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"]:not([${OPEN_ATTR}="1"])`;
    const HIDDEN_INPUT_SELECTOR = `${HIDDEN_ASIDE_SELECTOR} > [${INPUT_ATTR}="1"]`;
    const FLOATING_SELECTOR = '[role="log"] > :is([class^="_floating_"], [class*=" _floating_"])';
    const INPUT_AREA_SELECTOR = ':is([class^="_area_"], [class*=" _area_"])';
    const EDITABLE_SELECTOR = 'textarea, input[type="text"], [contenteditable]:not([contenteditable="false"])';
    const POPUP_SELECTOR =
        '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tabpanel"], button[aria-expanded="true"], [role="button"][aria-expanded="true"]';
    const DIALOG_SELECTOR = '[role="alertdialog"], [role="dialog"]';
    const WATCH_NOTICE_LABEL_RE = /^\d+시간시청통나무파워배달완료!$/;
    const WATCH_NOTICE_BUTTON_RE = /^\d+시간시청통나무파워배달완료!\d[\d,.]*받기$/;
    const CLOSE_DELAY_MS = 1000;

    let options = CheeseSpannerSettings.normalizeOptions();
    let ready = false;
    let active = false;
    let hidden = false;
    let disposed = false;

    let aside = null;
    let inputArea = null;
    let sensor = null;
    let pointerOnSensor = false;
    let pointerOnInput = false;
    let composing = false;
    let closeTimer = 0;

    let discovery = null;
    let inputObserver = null;
    let offsetObserver = null;
    let observedOffsetNodes = new Set();
    let lastOffsetCss = "";
    let routeCleanup = null;

    const schedule = createThrottledDomSync(sync, 80, "채팅 입력창");
    const stopIfContextLost = createContextLossGuard(stop);

    function enabled() {
        return options.chatInputAutoHideEnabled === true;
    }

    function styles() {
        root.utils.ensureUiTheme?.();
        injectStyleOnce(
            STYLE_ID,
            `
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"][${RELATIVE_ATTR}="1"]{position:relative!important}
#${SENSOR_ID}{position:absolute;left:0;right:0;bottom:0;height:24px;z-index:98;margin:0;padding:0;border:0;background:transparent;pointer-events:auto}
${ASIDE_SELECTOR}[${OPEN_ATTR}="1"] > #${SENSOR_ID}{pointer-events:none}
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"] ${FLOATING_SELECTOR}{
  z-index:99;
  transform:translateY(0);
  transition:transform 180ms ease;
}
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"][${OPEN_ATTR}="1"] ${FLOATING_SELECTOR}{
  transform:translateY(calc(-1 * var(--bcia-input-offset, 102px)));
}
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"] > [${INPUT_ATTR}="1"]{
  position:absolute!important;left:0!important;right:0!important;bottom:0!important;z-index:1000!important;
  background-color:var(--bct-bg)!important;
  transform:translateY(0)!important;
  transition:opacity 180ms ease,transform 180ms ease;
}
${HIDDEN_INPUT_SELECTOR}{opacity:0!important}
/* 채팅 팝업에서는 아래로 이동한 만큼 문서가 늘어나 하단 감지 영역이 스크롤로 밀린다. */
@media (prefers-reduced-motion:no-preference){
  ${HIDDEN_ASIDE_SELECTOR}:not([class*="_is_popup_chat_"]) > [${INPUT_ATTR}="1"]{transform:translateY(12px)!important}
}
${HIDDEN_INPUT_SELECTOR}:not([data-bcia-pointer-check]){pointer-events:none!important}
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"][${OPEN_ATTR}="1"] > [${INPUT_ATTR}="1"]{
  opacity:1!important;pointer-events:auto!important;
}
@media (prefers-reduced-motion:reduce){
  ${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"] ${FLOATING_SELECTOR}{transition:none!important}
  ${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"] > [${INPUT_ATTR}="1"]{transition:none!important;transform:none!important}
}
`
        );
    }

    function clearCloseTimer() {
        if (closeTimer) clearTimeout(closeTimer);
        closeTimer = 0;
    }

    function clearInputOffsetStyle() {
        lastOffsetCss = "";
        document.getElementById(OFFSET_STYLE_ID)?.remove();
    }

    function measureInputOffsetPx() {
        if (!aside?.isConnected || !inputArea?.isConnected) return null;
        const inputRect = inputArea.getBoundingClientRect();
        const inputHeight = inputRect.height > 0 ? inputRect.height : inputArea.offsetHeight;
        if (!(inputHeight > 0)) return null;
        const log = aside.querySelector('[role="log"]');
        let bottomGap = 0;
        if (log) {
            const asideRect = aside.getBoundingClientRect();
            const logRect = log.getBoundingClientRect();
            if (asideRect.height > 0 && logRect.height > 0) {
                const borderBottom = parseFloat(getComputedStyle(aside).borderBottomWidth) || 0;
                bottomGap = Math.max(0, asideRect.bottom - borderBottom - logRect.bottom);
            }
        }
        return Math.round(Math.max(0, inputHeight - bottomGap) * 100) / 100;
    }

    function syncInputOffset() {
        const offsetPx = measureInputOffsetPx();
        if (offsetPx === null) return;
        const nextCss = `${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"]{--bcia-input-offset:${offsetPx}px}`;
        const existing = document.getElementById(OFFSET_STYLE_ID);
        if (nextCss === lastOffsetCss && existing) return;
        let style = existing;
        if (!style) {
            if (!document.documentElement) return;
            style = document.createElement("style");
            style.id = OFFSET_STYLE_ID;
            document.documentElement.appendChild(style);
        }
        style.textContent = nextCss;
        lastOffsetCss = nextCss;
    }

    function observeOffsetTargets() {
        if (!offsetObserver || !aside?.isConnected || !inputArea?.isConnected) return;
        const nextTargets = new Set([aside, inputArea, aside.querySelector('[role="log"]')].filter(Boolean));
        if (
            nextTargets.size === observedOffsetNodes.size &&
            Array.from(nextTargets).every((node) => observedOffsetNodes.has(node))
        ) {
            return;
        }
        offsetObserver.disconnect();
        observedOffsetNodes = nextTargets;
        for (const node of nextTargets) offsetObserver.observe(node);
    }

    function containsFeverCard(node) {
        if (!(node instanceof Element)) return false;
        return node.hasAttribute("data-fever-card") || Boolean(node.querySelector("[data-fever-card]"));
    }

    function addedFeverCard(row) {
        if (row.attributeName === "data-fever-card") return true;
        return row.type === "childList" && Array.from(row.addedNodes).some(containsFeverCard);
    }

    function isExcludedChild(node) {
        if (!(node instanceof Element)) return true;
        if (
            node.id === SENSOR_ID ||
            node.id?.startsWith("cheese-spanner-") ||
            node.hasAttribute("data-bcpr-handle") ||
            node.classList.contains("bcct-moderator-box")
        )
            return true;
        if (
            node.matches('[role="log"], [role="alertdialog"], [role="dialog"], div:first-child:has(> h2)') ||
            node.querySelector('[role="log"]') ||
            containsFeverCard(node)
        )
            return true;
        return false;
    }

    function findInputArea(container) {
        if (!(container instanceof Element)) return null;
        const children = Array.from(container.children).filter((child) => !isExcludedChild(child));
        // 피버타임과 입력창 모두 _area_를 쓴다. 후보가 여럿이면 실제 입력 요소로 구별한다.
        const areas = children.filter((child) => child.matches(INPUT_AREA_SELECTOR));
        if (areas.length === 1) return areas[0];
        const candidates = areas.length ? areas : children;
        return candidates.find((child) => child.querySelector(EDITABLE_SELECTOR)) || null;
    }

    function hasDraftText() {
        if (!inputArea?.isConnected) return false;
        for (const field of inputArea.querySelectorAll(EDITABLE_SELECTOR)) {
            const raw = "value" in field && typeof field.value === "string" ? field.value : field.textContent;
            if (typeof raw === "string" && raw.trim().length > 0) return true;
        }
        return false;
    }

    function isNodeVisible(node) {
        if (!(node instanceof Element) || !node.isConnected) return false;
        if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") return false;
        const css = getComputedStyle(node);
        return css.display !== "none" && css.visibility !== "hidden";
    }

    function isVisibleWithin(node, boundary) {
        for (let cur = node; cur instanceof Element && cur !== boundary; cur = cur.parentElement) {
            if (!isNodeVisible(cur)) return false;
        }
        return true;
    }

    function compactText(value) {
        return String(value || "")
            .toLowerCase()
            .replace(/[\s_-]+/g, "");
    }

    function hasClassPrefix(node, prefix) {
        return Array.from(node.classList).some((name) => name.startsWith(prefix));
    }

    function isWatchRewardNoticeButton(node) {
        if (
            !(node instanceof Element) ||
            node.tagName !== "BUTTON" ||
            node.getAttribute("type") !== "button" ||
            node.hasAttribute("aria-haspopup") ||
            node.hasAttribute("aria-expanded") ||
            hasClassPrefix(node, "_ranking_button_") ||
            !hasClassPrefix(node, "_button_")
        )
            return false;
        if (!WATCH_NOTICE_BUTTON_RE.test(compactText(node.textContent))) return false;
        const children = Array.from(node.children);
        return (
            children.length === 2 &&
            children[0].tagName === "SPAN" &&
            hasClassPrefix(children[0], "_text_") &&
            WATCH_NOTICE_LABEL_RE.test(compactText(children[0].textContent)) &&
            children[1].localName === "svg" &&
            (hasClassPrefix(children[1], "_icon_power_") || hasClassPrefix(children[1], "icon_power_"))
        );
    }

    function hasManualWatchRewardNotice() {
        if (options.rewardAutoCollectEnabled === true || !inputArea?.isConnected) return false;
        // 이모티콘 선택창의 버튼마다 조상을 훑지 않는다. 수령 알림에 필요한
        // 아이콘부터 찾고 버튼 구조·문구·비활성·표시 조건을 모두 다시 확인한다.
        for (const icon of inputArea.querySelectorAll('button[type="button"] > svg[class*="icon_power_"]')) {
            const button = icon.parentElement;
            if (!isWatchRewardNoticeButton(button)) continue;
            if (button.closest('[disabled], [aria-disabled="true"], [inert]')) continue;
            if (isVisibleWithin(button, inputArea)) return true;
        }
        return false;
    }

    function hasOpenPopup() {
        if (inputArea?.isConnected) {
            for (const candidate of inputArea.querySelectorAll(POPUP_SELECTOR)) {
                if (isNodeVisible(candidate)) return true;
            }
        }
        if (aside?.isConnected) {
            for (const candidate of aside.children) {
                if (candidate.matches(DIALOG_SELECTOR) && isNodeVisible(candidate)) return true;
            }
        }
        return false;
    }

    function isResizingHeight() {
        return Boolean(aside?.querySelector('[data-bcpr-dragging="1"]'));
    }

    function shouldStayOpen() {
        if (!active || !aside?.isConnected || !inputArea?.isConnected) return false;
        if ((pointerOnSensor || pointerOnInput) && !isResizingHeight()) return true;
        if (inputArea.contains(document.activeElement)) return true;
        if (composing || hasDraftText()) return true;
        if (hasOpenPopup()) return true;
        return hasManualWatchRewardNotice() && (aside.hasAttribute(OPEN_ATTR) || !isResizingHeight());
    }

    function applyOpenAttribute(open) {
        if (!aside) return;
        if (open) {
            if (aside.getAttribute(OPEN_ATTR) !== "1") aside.setAttribute(OPEN_ATTR, "1");
        } else if (aside.hasAttribute(OPEN_ATTR)) {
            aside.removeAttribute(OPEN_ATTR);
        }
    }

    function syncOpenState({ immediate = false } = {}) {
        if (stopIfContextLost()) return;
        if (shouldStayOpen()) {
            clearCloseTimer();
            applyOpenAttribute(true);
            return;
        }
        if (immediate) {
            clearCloseTimer();
            applyOpenAttribute(false);
            return;
        }
        if (closeTimer || !aside?.hasAttribute(OPEN_ATTR)) return;
        closeTimer = setTimeout(() => {
            closeTimer = 0;
            if (stopIfContextLost()) return;
            applyOpenAttribute(shouldStayOpen());
        }, CLOSE_DELAY_MS);
    }

    function onSensorEnter() {
        pointerOnSensor = true;
        syncOpenState({ immediate: true });
    }

    function onSensorLeave(event) {
        if (event.relatedTarget instanceof Node && inputArea?.contains(event.relatedTarget)) {
            pointerOnSensor = false;
            return;
        }
        pointerOnSensor = false;
        syncOpenState();
    }

    function onInputEnter() {
        pointerOnInput = true;
        syncOpenState({ immediate: true });
    }

    function onInputLeave(event) {
        if (event.relatedTarget instanceof Node && sensor?.contains(event.relatedTarget)) {
            pointerOnInput = false;
            return;
        }
        pointerOnInput = false;
        syncOpenState();
    }

    function onAsideMove(event) {
        if (!pointerOnSensor && !pointerOnInput) return;
        const target = event.target;
        if (target instanceof Node && (inputArea?.contains(target) || sensor?.contains(target))) return;
        pointerOnSensor = false;
        pointerOnInput = false;
        syncOpenState();
    }

    function onAsideLeave() {
        if (!pointerOnSensor && !pointerOnInput) return;
        pointerOnSensor = false;
        pointerOnInput = false;
        syncOpenState();
    }

    function onInputFocusIn() {
        syncOpenState({ immediate: true });
    }

    function onInputFocusOut(event) {
        if (event.relatedTarget instanceof Node && inputArea?.contains(event.relatedTarget)) return;
        syncOpenState();
    }

    function onInputChange() {
        syncOpenState();
    }

    function onCompositionStart() {
        composing = true;
        syncOpenState({ immediate: true });
    }

    function onCompositionEnd() {
        composing = false;
        syncOpenState();
    }

    function detachBinding() {
        clearCloseTimer();
        inputObserver?.disconnect();
        inputObserver = null;
        offsetObserver?.disconnect();
        offsetObserver = null;
        observedOffsetNodes.clear();
        clearInputOffsetStyle();
        if (sensor) {
            if (sensor.parentElement !== aside) aside.querySelector(`:scope > #${SENSOR_ID}`)?.remove();
            sensor.removeEventListener("pointerenter", onSensorEnter);
            sensor.removeEventListener("pointerleave", onSensorLeave);
            sensor.remove();
            sensor = null;
        }
        if (inputArea) {
            inputArea.removeEventListener("pointerenter", onInputEnter);
            inputArea.removeEventListener("pointerleave", onInputLeave);
            inputArea.removeEventListener("focusin", onInputFocusIn);
            inputArea.removeEventListener("focusout", onInputFocusOut);
            inputArea.removeEventListener("input", onInputChange);
            inputArea.removeEventListener("compositionstart", onCompositionStart);
            inputArea.removeEventListener("compositionend", onCompositionEnd);
            inputArea.removeAttribute(INPUT_ATTR);
            inputArea = null;
        }
        if (aside) {
            aside.removeEventListener("pointermove", onAsideMove);
            aside.removeEventListener("pointerleave", onAsideLeave);
            aside.removeAttribute(ACTIVE_ATTR);
            aside.removeAttribute(OPEN_ATTR);
            aside.removeAttribute(RELATIVE_ATTR);
            aside = null;
        }
        pointerOnSensor = false;
        pointerOnInput = false;
        composing = false;
    }

    function attachSensor() {
        if (sensor.parentElement === aside) return;
        pointerOnSensor = false;
        aside.querySelector(`:scope > #${SENSOR_ID}`)?.remove();
        aside.append(sensor);
    }

    function observeInputState() {
        if (!inputObserver) return;
        inputObserver.disconnect();
        inputObserver.observe(inputArea, {
            childList: true,
            subtree: true,
            characterData: true,
            attributeFilter: [
                "role",
                "type",
                "aria-haspopup",
                "aria-expanded",
                "hidden",
                "aria-hidden",
                "style",
                "class",
                "disabled",
                "aria-disabled",
                "inert",
                "data-fever-card",
            ],
        });
        // 입력 영역 밖의 높이 핸들이 드래그를 끝내면 남아 있는 수동 수령 알림을 다시 확인한다.
        inputObserver.observe(aside, { subtree: true, attributeFilter: ["data-bcpr-dragging"] });
        // 채팅 행에는 연결하지 않고, 입력창과 나란히 놓이는 대화상자만 표시 상태를 관찰한다.
        for (const child of aside.children) {
            if (child === inputArea || child === sensor) continue;
            inputObserver.observe(child, {
                attributeFilter: child.matches(DIALOG_SELECTOR)
                    ? ["role", "hidden", "aria-hidden", "style", "class"]
                    : ["role"],
            });
        }
    }

    function attachBinding(nextAside, nextInput) {
        aside = nextAside;
        inputArea = nextInput;
        if (getComputedStyle(aside).position === "static") aside.setAttribute(RELATIVE_ATTR, "1");
        aside.setAttribute(ACTIVE_ATTR, "1");
        inputArea.setAttribute(INPUT_ATTR, "1");

        sensor = document.createElement("div");
        sensor.id = SENSOR_ID;
        sensor.setAttribute("aria-hidden", "true");
        attachSensor();

        sensor.addEventListener("pointerenter", onSensorEnter);
        sensor.addEventListener("pointerleave", onSensorLeave);
        aside.addEventListener("pointermove", onAsideMove);
        aside.addEventListener("pointerleave", onAsideLeave);
        inputArea.addEventListener("pointerenter", onInputEnter);
        inputArea.addEventListener("pointerleave", onInputLeave);
        inputArea.addEventListener("focusin", onInputFocusIn);
        inputArea.addEventListener("focusout", onInputFocusOut);
        inputArea.addEventListener("input", onInputChange);
        inputArea.addEventListener("compositionstart", onCompositionStart);
        inputArea.addEventListener("compositionend", onCompositionEnd);

        if (typeof MutationObserver === "function") {
            inputObserver = new MutationObserver((rows) => {
                // 빈 영역을 먼저 잡은 뒤 카드나 그 표식이 붙는 경우도 다시 판별한다.
                if (rows.some(addedFeverCard)) {
                    schedule();
                    return;
                }
                if (rows.some((row) => row.attributeName === "role" && row.target.parentElement === aside)) {
                    observeInputState();
                    observeOffsetTargets();
                    syncInputOffset();
                }
                syncOpenState();
            });
            observeInputState();
        }
        if (typeof ResizeObserver === "function") {
            offsetObserver = new ResizeObserver(() => {
                if (!active || stopIfContextLost()) return;
                syncInputOffset();
            });
            observeOffsetTargets();
        }
        syncInputOffset();
        syncOpenState({ immediate: true });
    }

    function sync() {
        if (!active || stopIfContextLost()) return;
        const nextAside = document.querySelector(ASIDE_SELECTOR);
        const nextInput = nextAside ? findInputArea(nextAside) : null;
        if (!nextAside || !nextInput) {
            detachBinding();
            return;
        }
        if (aside === nextAside && inputArea === nextInput) {
            attachSensor();
            observeInputState();
            observeOffsetTargets();
            syncInputOffset();
            syncOpenState();
            return;
        }
        detachBinding();
        attachBinding(nextAside, nextInput);
    }

    function isSensorNode(node) {
        return node === sensor || (node instanceof Element && node.id === SENSOR_ID);
    }

    function relevantMutations(rows) {
        if (stopIfContextLost()) return false;
        if (sensor && sensor.parentElement !== aside) return true;
        return rows.some((row) => {
            if (row.type === "attributes") return row.target === aside || row.target.matches(ASIDE_SELECTOR);
            if (isSensorNode(row.target) || sensor?.contains(row.target)) return false;
            if (
                row.target instanceof Element &&
                (row.target.closest(`${ASIDE_SELECTOR} [role="log"]`) || row.target.closest(".bcct-moderator-box"))
            )
                return false;
            const touched = [...row.addedNodes, ...row.removedNodes];
            if (row.target === aside || (row.target instanceof Element && row.target.matches(ASIDE_SELECTOR))) {
                return touched.some((node) => !isSensorNode(node));
            }
            if (row.target instanceof Element && row.target.closest(ASIDE_SELECTOR)) {
                if (inputArea?.isConnected && inputArea.matches(INPUT_AREA_SELECTOR) && inputArea.contains(row.target))
                    return false;
                return touched.some((node) => node instanceof Element && !isSensorNode(node));
            }
            return touched.some(
                (node) =>
                    node instanceof Element &&
                    !isSensorNode(node) &&
                    (node.matches(ASIDE_SELECTOR) || Boolean(node.querySelector(ASIDE_SELECTOR)))
            );
        });
    }

    function start() {
        if (!ready || !enabled() || active || hidden || disposed || stopIfContextLost()) return;
        active = true;
        styles();
        discovery = createMutationObserverSync({
            feature: "채팅 입력창",
            target: () => document.body,
            options: { childList: true, subtree: true, attributeFilter: ["id"] },
            shouldSchedule: relevantMutations,
            schedule,
            onBodyReady: () => schedule(),
        });
        routeCleanup = startPageChangeDetection(() => schedule());
        sync();
    }

    function stopUI() {
        if (!active) return;
        active = false;
        schedule.cancel();
        discovery?.disconnectAll();
        discovery = null;
        routeCleanup?.();
        routeCleanup = null;
        detachBinding();
        clearInputOffsetStyle();
        document.getElementById(STYLE_ID)?.remove();
    }

    function stop() {
        if (disposed) return;
        disposed = true;
        unbindOptions?.();
        window.removeEventListener("pagehide", handlePageHide);
        window.removeEventListener("pageshow", handlePageShow);
        stopUI();
    }

    function handlePageHide() {
        hidden = true;
        stopUI();
    }

    function handlePageShow() {
        hidden = false;
        start();
    }

    root.chatInputAutoHide = { stop };
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
    const unbindOptions = bindFeatureOptions((next) => {
        if (disposed) return;
        const rewardChanged = options.rewardAutoCollectEnabled !== next.rewardAutoCollectEnabled;
        options = next;
        if (!enabled()) stopUI();
        else if (!active) start();
        else if (rewardChanged) syncOpenState();
    });
    onReady(() => {
        ready = true;
        start();
    });
})();
