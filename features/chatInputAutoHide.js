/** Auto-hide the live chat input box until hovered, focused, composing or holding a draft (isolated world). */
(() => {
    "use strict";
    if (window.top !== window) return;

    const root = window.CheeseSpanner;
    if (root.chatInputAutoHide) return;

    const {
        bindFeatureOptions,
        createMutationObserverSync,
        createThrottledDomSync,
        injectStyleOnce,
        onReady,
        startPageChangeDetection,
    } = root.utils;

    const STYLE_ID = "cheese-spanner-chat-input-auto-hide-style";
    const SENSOR_ID = "cheese-spanner-chat-input-sensor";
    const ACTIVE_ATTR = "data-bcia-active";
    const OPEN_ATTR = "data-bcia-open";
    const RELATIVE_ATTR = "data-bcia-relative";
    const INPUT_ATTR = "data-bcia-input";
    const ASIDE_SELECTOR = "aside#aside-chatting";
    const INPUT_AREA_SELECTOR = ':is([class^="_area_"], [class*=" _area_"])';
    const EDITABLE_SELECTOR = 'textarea, input[type="text"], [contenteditable]:not([contenteditable="false"])';
    const POPUP_SELECTOR =
        '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tabpanel"], button[aria-expanded="true"], [role="button"][aria-expanded="true"]';
    const ASIDE_POPUP_SELECTOR = ':scope > [role="alertdialog"], :scope > [role="dialog"]';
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
    let routeCleanup = null;

    const schedule = createThrottledDomSync(sync, 80);

    function enabled() {
        return options.chatInputAutoHideEnabled === true;
    }

    function styles() {
        root.utils.ensureUiTheme?.();
        injectStyleOnce(
            STYLE_ID,
            `
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"][${RELATIVE_ATTR}="1"]{position:relative!important}
#${SENSOR_ID}{position:absolute;left:0;right:0;bottom:0;height:24px;z-index:999;margin:0;padding:0;border:0;background:transparent;pointer-events:auto}
${ASIDE_SELECTOR}[${OPEN_ATTR}="1"] > #${SENSOR_ID}{pointer-events:none}
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"] > [${INPUT_ATTR}="1"]{
  position:absolute!important;left:0!important;right:0!important;bottom:0!important;z-index:1000!important;
  background-color:var(--bct-bg)!important;
  transition:opacity 180ms ease,transform 180ms ease;
}
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"]:not([${OPEN_ATTR}="1"]) > [${INPUT_ATTR}="1"]{
  opacity:0!important;pointer-events:none!important;transform:translateY(12px)!important;
}
${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"][${OPEN_ATTR}="1"] > [${INPUT_ATTR}="1"]{
  opacity:1!important;pointer-events:auto!important;transform:translateY(0)!important;
}
@media (prefers-reduced-motion:reduce){
  ${ASIDE_SELECTOR}[${ACTIVE_ATTR}="1"] > [${INPUT_ATTR}="1"]{transition:none!important;transform:none!important}
}
`
        );
    }

    function clearCloseTimer() {
        if (closeTimer) clearTimeout(closeTimer);
        closeTimer = 0;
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
            node.querySelector('[role="log"]')
        )
            return true;
        return false;
    }

    function findInputArea(container) {
        if (!(container instanceof Element)) return null;
        const children = Array.from(container.children).filter((child) => !isExcludedChild(child));
        const byArea = children.find((child) => child.matches(INPUT_AREA_SELECTOR));
        if (byArea) return byArea;
        return children.find((child) => Boolean(child.querySelector(EDITABLE_SELECTOR))) || null;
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

    function hasOpenPopup() {
        if (inputArea?.isConnected) {
            for (const candidate of inputArea.querySelectorAll(POPUP_SELECTOR)) {
                if (isNodeVisible(candidate)) return true;
            }
        }
        if (aside?.isConnected) {
            for (const candidate of aside.querySelectorAll(ASIDE_POPUP_SELECTOR)) {
                if (isNodeVisible(candidate)) return true;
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
        return false;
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
        if (sensor) {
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

    function attachBinding(nextAside, nextInput) {
        aside = nextAside;
        inputArea = nextInput;
        if (getComputedStyle(aside).position === "static") aside.setAttribute(RELATIVE_ATTR, "1");
        aside.setAttribute(ACTIVE_ATTR, "1");
        inputArea.setAttribute(INPUT_ATTR, "1");

        sensor = document.createElement("div");
        sensor.id = SENSOR_ID;
        sensor.setAttribute("aria-hidden", "true");
        aside.append(sensor);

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
            inputObserver = new MutationObserver(() => syncOpenState());
            inputObserver.observe(inputArea, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ["aria-expanded", "hidden", "aria-hidden", "style", "class"],
            });
        }
        syncOpenState({ immediate: true });
    }

    function sync() {
        if (!active) return;
        const nextAside = document.querySelector(ASIDE_SELECTOR);
        const nextInput = nextAside ? findInputArea(nextAside) : null;
        if (!nextAside || !nextInput) {
            detachBinding();
            return;
        }
        if (aside === nextAside && inputArea === nextInput) {
            if (!sensor?.isConnected || sensor.parentElement !== aside) {
                detachBinding();
                attachBinding(nextAside, nextInput);
            } else {
                syncOpenState({ immediate: shouldStayOpen() });
            }
            return;
        }
        detachBinding();
        attachBinding(nextAside, nextInput);
    }

    function isSensorNode(node) {
        return node === sensor || (node instanceof Element && node.id === SENSOR_ID);
    }

    function relevantMutations(rows) {
        return rows.some((row) => {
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
        if (!ready || !enabled() || active || hidden || disposed) return;
        active = true;
        styles();
        discovery = createMutationObserverSync({
            target: () => document.body,
            options: { childList: true, subtree: true },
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
        document.getElementById(STYLE_ID)?.remove();
    }

    root.chatInputAutoHide = {
        stop() {
            disposed = true;
            stopUI();
        },
    };
    window.addEventListener("pagehide", () => {
        hidden = true;
        stopUI();
    });
    window.addEventListener("pageshow", () => {
        hidden = false;
        start();
    });
    bindFeatureOptions((next) => {
        if (disposed) return;
        options = next;
        if (!enabled()) stopUI();
        else if (!active) start();
    });
    onReady(() => {
        ready = true;
        start();
    });
})();
