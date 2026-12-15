/**
 * features/titleTooltip.js — 잘림(ellipsis) 처리된 영상/방송 카드 제목에 전체 텍스트 툴팁을 띄운다.
 *
 * 동작 위치: chzzk.naver.com 전역의 카드형 UI (제목이 클래스명에 "title"을 포함하는 요소)
 * 하는 일: pointerover 시 대상이 실제로 잘려 있는지(scrollWidth/scrollHeight 초과) 확인해
 *   150ms 지연 후 커스텀 툴팁을 표시한다. 숨김 텍스트(sr-only 등)는 제외하고 읽을 수 있는
 *   텍스트만 모아 전체 제목으로 사용하며, 스크롤/리사이즈 시 위치를 재계산한다.
 *   라우트 변경 시 툴팁을 숨기고, 옵션 변경에 따라 리스너를 설치/제거한다.
 * 의존: CheeseSpannerSettings(shared/settings.js), CheeseSpanner.utils(content.js, 공통 테마 ensureUiTheme은 shared/uiTheme.js)
 * 옵션 키: titleTooltipEnabled
 * DOM 마커: .bctt-tooltip, data-bctt-tooltip, data-bctt-active
 */
(() => {
    const STYLE_ID = "cheese-spanner-title-tooltip-style";
    const TOOLTIP_CLASS = "bctt-tooltip";
    const TOOLTIP_ATTR = "data-bctt-tooltip";
    const ACTIVE_ATTR = "data-bctt-active";
    const TITLE_SELECTOR = "a[class*='title'], [class*='title']";
    const ITEM_LINK_SELECTOR = "a[href]";
    const ITEM_PATH_RE = /^\/(?:live|video|clips)\//;
    const CHANNEL_PATH_RE = /^\/[a-f0-9]{32}(?:\/|$)/i;
    const CARD_SELECTOR = "article, li, [class*='card'], [class*='item'], [class*='video']";
    const IGNORED_TEXT_SELECTOR = ["script", "style", "noscript", "svg", "[hidden]", "[aria-hidden='true']"].join(", ");
    const VISUALLY_HIDDEN_TOKEN_RE = /(^|[\s_-])(blind|sr-only|screen-reader|visually-hidden|a11y-hidden)([\s_-]|$)/i;
    const HOVER_OPEN_DELAY_MS = 150;
    const TOOLTIP_MAX_WIDTH = 420;
    // Colors, radius, shadow and the bundled font come from the shared CHZZK theme (shared/uiTheme.js).
    const STYLE_TEXT = `
.bctt-tooltip{
  display:none;
  position:fixed;
  left:0; top:0;
  width:max-content;
  max-width:min(420px, calc(100vw - 32px));
  padding:8px 10px;
  border:1px solid var(--bct-border);
  border-radius:var(--bct-radius-sm);
  background:var(--bct-surface);
  color:var(--bct-text);
  box-shadow:var(--bct-shadow);
  font-family:var(--bct-font);
  font-size:13px;
  font-weight:600;
  line-height:18px;
  white-space:normal;
  word-break:break-word;
  z-index:2147483647;
  pointer-events:none;
}
.bctt-tooltip[data-show="1"]{ display:block; }
[data-bctt-active="1"]{
  background:var(--bct-brand-weak) !important;
  border-radius:var(--bct-radius-sm);
  box-shadow:0 0 0 1px var(--bct-brand-border);
}
@media (max-width: 520px){
  .bctt-tooltip{ max-width:calc(100vw - 16px); }
}
`;

    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let tooltip = null;
    let activeTitleEl = null;
    let pendingTitleEl = null;
    let openTimer = 0;
    let positionRaf = 0;
    let titleObserver = null;
    let refreshTitle = false;
    let listenersInstalled = false;
    let removePageChangeDetection = null;

    const { bindFeatureOptions, injectStyleOnce, normSpace, onReady, startPageChangeDetection } = CheeseSpanner.utils;

    function isFeatureEnabled() {
        return featureOptions.titleTooltipEnabled;
    }

    function injectStyle() {
        CheeseSpanner.utils.ensureUiTheme?.();
        injectStyleOnce(STYLE_ID, STYLE_TEXT);
    }

    function getCardContext(el) {
        let card = el.closest(CARD_SELECTOR);
        if (card === el && !hasItemLink(el)) {
            card = el.parentElement?.closest(CARD_SELECTOR) || el.parentElement;
        }
        return card || el.parentElement;
    }

    function isItemLink(anchor) {
        if (!(anchor instanceof HTMLAnchorElement)) return false;

        let path = "";
        try {
            path = new URL(anchor.getAttribute("href") || "", location.origin).pathname;
        } catch (_) {
            return false;
        }

        return ITEM_PATH_RE.test(path) || CHANNEL_PATH_RE.test(path);
    }

    function hasItemLink(root) {
        if (!(root instanceof Element)) return false;
        if (root instanceof HTMLAnchorElement && isItemLink(root)) return true;
        return Array.from(root.querySelectorAll(ITEM_LINK_SELECTOR)).some(isItemLink);
    }

    function resolveTitleElement(target) {
        if (!(target instanceof Element)) return null;

        const el = target.closest(TITLE_SELECTOR);
        if (!(el instanceof HTMLElement)) return null;
        if (el.closest(`[${TOOLTIP_ATTR}="1"]`)) return null;

        const card = getCardContext(el);
        const ownLink = el.closest(ITEM_LINK_SELECTOR);
        if (card && !hasItemLink(card) && !hasItemLink(ownLink)) return null;
        return el;
    }

    function isTruncated(el) {
        return el.scrollWidth - el.clientWidth > 1 || el.scrollHeight - el.clientHeight > 1;
    }

    function isVisuallyHiddenTextElement(el) {
        if (!(el instanceof Element)) return true;
        if (el.matches(IGNORED_TEXT_SELECTOR)) return true;

        const marker = `${el.className || ""} ${el.id || ""}`;
        if (VISUALLY_HIDDEN_TOKEN_RE.test(marker)) return true;

        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return true;
        if (style.clip && style.clip !== "auto") return true;
        if (style.clipPath && style.clipPath !== "none") return true;

        return false;
    }

    function collectReadableText(node, out) {
        if (node.nodeType === Node.TEXT_NODE) {
            out.push(node.nodeValue || "");
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;

        const el = /** @type {Element} */ (node);
        if (isVisuallyHiddenTextElement(el)) return;

        for (const child of el.childNodes) collectReadableText(child, out);
    }

    function getReadableTitleText(el) {
        const chunks = [];
        collectReadableText(el, chunks);
        return normSpace(chunks.join(" "));
    }

    function getFullTitle(el) {
        const text = getReadableTitleText(el);
        if (text) return text;

        const anchor = el.closest("a[aria-label], a[title]") || el.querySelector("a[aria-label], a[title]");
        return normSpace(anchor?.getAttribute("aria-label") || anchor?.getAttribute("title") || "");
    }

    function getTooltip() {
        if (tooltip?.isConnected) return tooltip;

        const el = document.createElement("div");
        el.className = TOOLTIP_CLASS;
        el.setAttribute(TOOLTIP_ATTR, "1");
        document.body.appendChild(el);
        tooltip = el;
        return el;
    }

    function showTooltip(titleEl) {
        const text = getFullTitle(titleEl);
        if (!text) return;

        if (activeTitleEl && activeTitleEl !== titleEl) activeTitleEl.removeAttribute(ACTIVE_ATTR);

        const tip = getTooltip();
        tip.textContent = text;
        activeTitleEl = titleEl;
        titleEl.setAttribute(ACTIVE_ATTR, "1");
        titleObserver?.disconnect();
        titleObserver = new MutationObserver((records) => {
            if (!titleEl.isConnected) {
                hideTooltip();
                return;
            }
            // A title update and a move to another list can arrive in either order in the same batch.
            let changed = false;
            for (const record of records) {
                if (Array.from(record.removedNodes).some((node) => node.contains(titleEl))) {
                    hideTooltip();
                    return;
                }
                if (record.type !== "childList" || titleEl.contains(record.target)) changed = true;
            }
            if (changed) handleTitleChange();
        });
        titleObserver.observe(titleEl, {
            childList: true,
            characterData: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["aria-label", "aria-hidden", "class", "hidden", "href", "style", "title"],
        });
        // A removed card or whole grid does not receive pointerout. Watch only its direct ancestry.
        const parentLink = titleEl.parentElement?.closest("a");
        for (let parent = titleEl.parentElement; parent; parent = parent.parentElement) {
            titleObserver.observe(
                parent,
                parent === parentLink
                    ? { childList: true, attributes: true, attributeFilter: ["aria-label", "href", "title"] }
                    : { childList: true }
            );
        }
        positionTooltip(titleEl);
        tip.setAttribute("data-show", "1");
    }

    function hideTooltip() {
        clearOpenTimer();
        cancelScheduledTooltipPosition();
        titleObserver?.disconnect();
        titleObserver = null;
        refreshTitle = false;
        if (activeTitleEl) activeTitleEl.removeAttribute(ACTIVE_ATTR);
        activeTitleEl = null;
        if (tooltip) tooltip.removeAttribute("data-show");
    }

    function clearOpenTimer() {
        if (!openTimer) return;
        window.clearTimeout(openTimer);
        openTimer = 0;
        pendingTitleEl = null;
    }

    function requestFrame(callback) {
        return typeof window.requestAnimationFrame === "function"
            ? window.requestAnimationFrame(callback)
            : window.setTimeout(callback, 16);
    }

    function cancelFrame(id) {
        if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(id);
        else window.clearTimeout(id);
    }

    function cancelScheduledTooltipPosition() {
        if (!positionRaf) return;
        cancelFrame(positionRaf);
        positionRaf = 0;
    }

    function positionTooltip(anchor) {
        if (!tooltip || !anchor?.isConnected) return;

        const margin = 8;
        const gap = 4;
        const maxWidth = Math.max(160, Math.min(TOOLTIP_MAX_WIDTH, window.innerWidth - margin * 2));

        tooltip.style.maxWidth = `${maxWidth}px`;
        tooltip.style.left = "0px";
        tooltip.style.top = "0px";
        tooltip.style.visibility = "hidden";
        tooltip.setAttribute("data-show", "1");

        const a = anchor.getBoundingClientRect();
        const t = tooltip.getBoundingClientRect();
        const maxLeft = Math.max(margin, window.innerWidth - t.width - margin);
        const left = Math.min(Math.max(margin, a.left), maxLeft);

        let top = a.top - t.height - gap;
        if (top < margin) top = a.bottom + gap;
        if (top + t.height > window.innerHeight - margin) {
            top = Math.max(margin, window.innerHeight - t.height - margin);
        }

        tooltip.style.left = `${Math.round(left)}px`;
        tooltip.style.top = `${Math.round(top)}px`;
        tooltip.style.visibility = "";
    }

    function handlePointerOver(event) {
        const titleEl = resolveTitleElement(event.target);
        if (!titleEl) return;
        if (titleEl === activeTitleEl) return;
        if (titleEl === pendingTitleEl) return;
        if (!isTruncated(titleEl)) return;

        clearOpenTimer();
        pendingTitleEl = titleEl;
        openTimer = window.setTimeout(() => {
            openTimer = 0;
            if (pendingTitleEl === titleEl && titleEl.isConnected && isTruncated(titleEl)) showTooltip(titleEl);
            pendingTitleEl = null;
        }, HOVER_OPEN_DELAY_MS);
    }

    function handlePointerOut(event) {
        if (!activeTitleEl && !openTimer) return;

        const currentTitleEl = activeTitleEl || pendingTitleEl || resolveTitleElement(event.target);
        const related = event.relatedTarget;
        if (related instanceof Node && currentTitleEl?.contains(related)) return;

        const movedToSameTitle = related instanceof Element && resolveTitleElement(related) === currentTitleEl;
        if (movedToSameTitle) return;

        hideTooltip();
    }

    // Scrolling elsewhere (e.g. the chat list) must not cancel a pending open; only a scroller that moves the
    // pending title does.
    function handleScroll(event) {
        if (pendingTitleEl && event?.target instanceof Node && event.target.contains(pendingTitleEl)) clearOpenTimer();
        scheduleTooltipPosition();
    }

    function handleResize() {
        clearOpenTimer();
        handleTitleChange();
    }

    function handleTitleChange() {
        if (!activeTitleEl) return;
        refreshTitle = true;
        scheduleTooltipPosition();
    }

    function scheduleTooltipPosition() {
        if (positionRaf || !activeTitleEl) return;

        positionRaf = requestFrame(() => {
            positionRaf = 0;

            if (!activeTitleEl) return;
            if (!activeTitleEl.isConnected) {
                hideTooltip();
                return;
            }
            if (refreshTitle) {
                refreshTitle = false;
                const text =
                    resolveTitleElement(activeTitleEl) === activeTitleEl && isTruncated(activeTitleEl)
                        ? getFullTitle(activeTitleEl)
                        : "";
                if (!text) {
                    hideTooltip();
                    return;
                }
                if (tooltip.textContent !== text) tooltip.textContent = text;
            }
            positionTooltip(activeTitleEl);
        });
    }

    function installListeners() {
        if (listenersInstalled) return;

        listenersInstalled = true;
        injectStyle();
        document.addEventListener("pointerover", handlePointerOver, true);
        document.addEventListener("pointerout", handlePointerOut, true);
        window.addEventListener("scroll", handleScroll, true);
        window.addEventListener("resize", handleResize);
        removePageChangeDetection = startPageChangeDetection(hideTooltip);
    }

    function uninstallListeners() {
        if (!listenersInstalled) return;

        listenersInstalled = false;
        document.removeEventListener("pointerover", handlePointerOver, true);
        document.removeEventListener("pointerout", handlePointerOut, true);
        window.removeEventListener("scroll", handleScroll, true);
        window.removeEventListener("resize", handleResize);
        cancelScheduledTooltipPosition();

        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }

        hideTooltip();
        if (tooltip) {
            tooltip.remove();
            tooltip = null;
        }
        document.getElementById(STYLE_ID)?.remove();
    }

    function applyOptions(options) {
        featureOptions = options;
        if (isFeatureEnabled()) installListeners();
        else uninstallListeners();
    }

    bindFeatureOptions(applyOptions);
    onReady(() => {
        if (isFeatureEnabled()) installListeners();
    });
})();
