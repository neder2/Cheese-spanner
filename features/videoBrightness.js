/** Main player video brightness control inside the native gear menu (isolated world). */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    if (root.videoBrightness) return;

    const {
        NATIVE_AD_MEDIA_SELECTOR,
        bindFeatureOptions,
        createMutationObserverSync,
        createThrottledDomSync,
        getMainVideoElement,
        getPlayerRoot,
        injectStyleOnce,
        isPlaybackRoute,
        onReady,
        settingsStoreSet,
        startPageChangeDetection,
    } = root.utils;

    const STYLE_ID = "cheese-spanner-video-brightness-style";
    const ROW_ID = "cheese-spanner-brightness-row";
    const EXPAND_ID = "cheese-spanner-brightness-expand";
    const VALUE_ID = "cheese-spanner-brightness-value";
    const CONTROL_ROW_ID = "cheese-spanner-brightness-control";
    const SLIDER_ID = "cheese-spanner-brightness-slider";
    const RESET_ID = "cheese-spanner-brightness-reset";
    // Shared with streamInfo.js, ambientGlow.js and videoRecorder.js for gear-menu arrow navigation.
    const MENU_ENTRY_ATTR = "data-cheese-spanner-menu-entry";
    const MENU_ITEM = '[role="menuitem"], [role="menuitemcheckbox"]';
    const SETTINGS_MENU = ':scope > .pzp-pc__settings[role="menu"]';
    const VIDEO_ATTR = "data-bcvb-brightness";
    const VIDEO_VAR = "--bcvb-brightness";
    const TARGET_SELECTOR = "video, .pzp-pc__settings";
    const SLIDER_KEYS = new Set([
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "Home",
        "End",
        "PageUp",
        "PageDown",
    ]);

    const MIN_LEVEL = CheeseSpannerSettings.VIDEO_BRIGHTNESS_MIN || 50;
    const MAX_LEVEL = CheeseSpannerSettings.VIDEO_BRIGHTNESS_MAX || 200;
    const DEFAULT_LEVEL = CheeseSpannerSettings.VIDEO_BRIGHTNESS_DEFAULT || 100;
    const PERSIST_DELAY_MS = 250;

    let options = CheeseSpannerSettings.normalizeOptions();
    let ready = false;
    let active = false;
    let hidden = false;
    let disposed = false;
    let expanded = false;
    let levelOverride = null;
    let persistTimer = 0;
    let persistRevision = 0;

    let video = null;
    let player = null;
    let menu = null;
    let menuRow = null;
    let expandButton = null;
    let headerValue = null;
    let controlRow = null;
    let sliderInput = null;
    let resetButton = null;
    let discovery = null;
    let routeCleanup = null;

    const schedule = createThrottledDomSync(sync, 120, "화면 밝기");

    function enabled() {
        return options.videoBrightnessEnabled === true;
    }

    function clampLevel(value) {
        const number = Number(value);
        if (!Number.isFinite(number)) return DEFAULT_LEVEL;
        return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, Math.round(number)));
    }

    function currentLevel() {
        return levelOverride ?? clampLevel(options.videoBrightnessLevel);
    }

    function styles() {
        root.utils.ensureUiTheme?.();
        injectStyleOnce(
            STYLE_ID,
            `
video[${VIDEO_ATTR}="1"]{filter:brightness(var(${VIDEO_VAR}))!important}
.pzp-ui-setting-home-item:where(#${ROW_ID},#${CONTROL_ROW_ID}){display:block;width:100%;border:0;background:transparent;text-align:start}
:is(#${ROW_ID},#${CONTROL_ROW_ID})[hidden]{display:none!important}
#${ROW_ID} .pzp-ui-setting-home-item__left{flex:1 1 auto;min-width:0}
#${EXPAND_ID}{display:flex;align-items:center;width:100%;height:100%;margin:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:start;cursor:pointer}
#${EXPAND_ID}::after{content:"";flex:none;width:6px;height:6px;margin:0 0 3px 8px;border-right:1.5px solid #fff9;border-bottom:1.5px solid #fff9;transform:rotate(45deg);transition:transform .15s ease,margin .15s ease}
#${EXPAND_ID}[aria-expanded="true"]::after{margin:3px 0 0 8px;transform:rotate(-135deg)}
@media (prefers-reduced-motion:reduce){#${EXPAND_ID}::after{transition:none}}
#${VALUE_ID}{font-variant-numeric:tabular-nums;color:#fffc}
#${CONTROL_ROW_ID}{cursor:default}
#${CONTROL_ROW_ID} .pzp-ui-setting-home-item__top{gap:8px}
#${CONTROL_ROW_ID} .pzp-ui-setting-home-item__left{flex:1 1 auto;min-width:0}
#${CONTROL_ROW_ID} .pzp-ui-setting-home-item__right{flex:none;display:flex;align-items:center;gap:6px}
#${SLIDER_ID}{width:96px;margin:0;accent-color:var(--bct-brand);cursor:pointer}
#${RESET_ID}{padding:3px 8px;border:1px solid #fff4;border-radius:var(--bct-radius-sm);background:#ffffff14;color:#fff;font:inherit;font-size:12px;line-height:1.3;cursor:pointer;white-space:nowrap}
#${RESET_ID}:hover:not(:disabled){background:#ffffff24}
#${RESET_ID}:disabled{opacity:.4;cursor:default}
:is(#${EXPAND_ID},#${SLIDER_ID},#${RESET_ID}):focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:2px}
`
        );
    }

    function clearVideoFilter(target) {
        if (!target) return;
        target.style.removeProperty(VIDEO_VAR);
        target.removeAttribute(VIDEO_ATTR);
    }

    function applyVideoFilter() {
        if (!video?.isConnected) return;
        const level = currentLevel();
        if (!active || level === DEFAULT_LEVEL) {
            clearVideoFilter(video);
            return;
        }
        const ratio = String(level / 100);
        if (video.style.getPropertyValue(VIDEO_VAR) !== ratio) video.style.setProperty(VIDEO_VAR, ratio);
        if (video.getAttribute(VIDEO_ATTR) !== "1") video.setAttribute(VIDEO_ATTR, "1");
    }

    function bindVideo(next) {
        if (video === next) {
            applyVideoFilter();
            return;
        }
        clearVideoFilter(video);
        video = next;
        applyVideoFilter();
    }

    function validMenuRow(row) {
        return (
            active &&
            row?.isConnected &&
            player?.isConnected &&
            row.parentElement === player.querySelector(SETTINGS_MENU)
        );
    }

    function renderControl() {
        const level = currentLevel();
        const text = `${level}%`;
        if (headerValue && headerValue.textContent !== text) headerValue.textContent = text;
        if (sliderInput) {
            const step = String(CheeseSpannerSettings.getEffectSliderStep(level));
            if (sliderInput.step !== step) sliderInput.step = step;
            if (sliderInput.value !== String(level)) sliderInput.value = String(level);
            if (sliderInput.getAttribute("aria-valuetext") !== text) sliderInput.setAttribute("aria-valuetext", text);
        }
        const isDefault = level === DEFAULT_LEVEL;
        if (resetButton && resetButton.disabled !== isDefault) resetButton.disabled = isDefault;
    }

    function renderMenu() {
        if (!menuRow) return;
        const open = String(expanded);
        if (expandButton.getAttribute("aria-expanded") !== open) expandButton.setAttribute("aria-expanded", open);
        controlRow.hidden = !expanded;
        renderControl();
    }

    function persistLevel() {
        if (persistTimer) window.clearTimeout(persistTimer);
        persistTimer = 0;
        if (levelOverride === null) return;
        const value = levelOverride;
        const revision = ++persistRevision;
        settingsStoreSet("sync", { videoBrightnessLevel: value }).then(
            () => {
                if (revision === persistRevision && levelOverride === value) {
                    options = { ...options, videoBrightnessLevel: value };
                    levelOverride = null;
                    renderControl();
                }
            },
            () => {
                /* Keep the current level in this document; a later explicit change retries saving. */
            }
        );
    }

    function setExpanded(next) {
        if (next === expanded) return;
        expanded = next;
        renderMenu();
    }

    function onRowClick(event) {
        event.stopPropagation();
        if (event.currentTarget !== menuRow || !validMenuRow(menuRow)) return;
        setExpanded(!expanded);
    }

    function onRowButtonKeyDown(event) {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat && validMenuRow(menuRow)) setExpanded(!expanded);
        }
    }

    function onSliderInput(event) {
        event.stopPropagation();
        if (!event.isTrusted || event.currentTarget !== sliderInput || !validMenuRow(controlRow)) return;
        levelOverride = CheeseSpannerSettings.snapEffectSliderEdit(clampLevel(sliderInput.value), currentLevel());
        renderControl();
        applyVideoFilter();
        if (persistTimer) window.clearTimeout(persistTimer);
        persistTimer = window.setTimeout(persistLevel, PERSIST_DELAY_MS);
    }

    function onSliderChange(event) {
        event.stopPropagation();
        if (event.isTrusted) persistLevel();
    }

    function onSliderKeyDown(event) {
        if (SLIDER_KEYS.has(event.key)) event.stopPropagation();
    }

    function onResetClick(event) {
        event.stopPropagation();
        if (!event.isTrusted || event.currentTarget !== resetButton || !validMenuRow(controlRow)) return;
        levelOverride = DEFAULT_LEVEL;
        renderControl();
        applyVideoFilter();
        persistLevel();
    }

    function stopInside(event) {
        event.stopPropagation();
    }

    function onMenuNavigation(event) {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) || !menuRow?.isConnected) return;
        if (!(event.target instanceof Element)) return;
        const entry = event.target.closest(`[${MENU_ENTRY_ATTR}]`);
        const current = entry?.parentElement === menu ? entry : event.target;
        if (current.parentElement !== menu) return;
        const rows = Array.from(menu.children).filter(
            (row) =>
                (row.hasAttribute(MENU_ENTRY_ATTR) ||
                    ["menuitem", "menuitemcheckbox"].includes(row.getAttribute("role"))) &&
                row.getClientRects().length &&
                getComputedStyle(row).visibility !== "hidden"
        );
        const index = rows.indexOf(current);
        if (index < 0) return;
        const next =
            event.key === "Home"
                ? rows[0]
                : event.key === "End"
                  ? rows[rows.length - 1]
                  : rows[(index + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length];
        if (!current.hasAttribute(MENU_ENTRY_ATTR) && !next.hasAttribute(MENU_ENTRY_ATTR)) return;
        event.preventDefault();
        event.stopPropagation();
        const target = next.matches(MENU_ITEM) ? next : next.querySelector(MENU_ITEM) || next;
        target.focus();
    }

    function createRowShell(element, id) {
        element.id = id;
        element.className = "pzp-ui-setting-home-item";
        const top = document.createElement("span");
        top.className = "pzp-ui-setting-home-item__top";
        const left = document.createElement("span");
        left.className = "pzp-ui-setting-home-item__left";
        const right = document.createElement("span");
        right.className = "pzp-ui-setting-home-item__right";
        top.append(left, right);
        element.append(top);
        return { left, right };
    }

    function buildMenu(container) {
        root.utils.removeClonedPlayerControls(container, ROW_ID, CONTROL_ROW_ID);
        menu = container;
        menuRow = document.createElement("div");
        menuRow.setAttribute("role", "none");
        menuRow.setAttribute(MENU_ENTRY_ATTR, "");
        const rowParts = createRowShell(menuRow, ROW_ID);
        expandButton = document.createElement("button");
        expandButton.id = EXPAND_ID;
        expandButton.type = "button";
        expandButton.setAttribute("role", "menuitem");
        expandButton.setAttribute("aria-controls", CONTROL_ROW_ID);
        const label = document.createElement("span");
        label.className = "pzp-ui-setting-home-item__label";
        label.textContent = "화면 밝기";
        expandButton.append(label);
        rowParts.left.append(expandButton);

        headerValue = document.createElement("span");
        headerValue.id = VALUE_ID;
        headerValue.className = "pzp-ui-setting-home-item__value";
        headerValue.setAttribute("aria-hidden", "true");
        rowParts.right.append(headerValue);

        menuRow.addEventListener("click", onRowClick);
        expandButton.addEventListener("keydown", onRowButtonKeyDown);

        controlRow = document.createElement("div");
        controlRow.setAttribute("role", "group");
        controlRow.setAttribute("aria-label", "화면 밝기 조절");
        const controlParts = createRowShell(controlRow, CONTROL_ROW_ID);

        sliderInput = document.createElement("input");
        sliderInput.id = SLIDER_ID;
        sliderInput.type = "range";
        sliderInput.min = String(MIN_LEVEL);
        sliderInput.max = String(MAX_LEVEL);
        sliderInput.setAttribute("aria-label", "화면 밝기");
        controlParts.left.append(sliderInput);

        resetButton = document.createElement("button");
        resetButton.id = RESET_ID;
        resetButton.type = "button";
        resetButton.textContent = "초기화";
        resetButton.setAttribute("aria-label", "화면 밝기 초기화");
        controlParts.right.append(resetButton);

        sliderInput.addEventListener("input", onSliderInput);
        sliderInput.addEventListener("change", onSliderChange);
        sliderInput.addEventListener("keydown", onSliderKeyDown);
        resetButton.addEventListener("click", onResetClick);

        for (const type of ["click", "pointerdown", "mousedown", "dblclick", "wheel"]) {
            menuRow.addEventListener(type, stopInside);
            controlRow.addEventListener(type, stopInside);
        }
        menu.addEventListener("keydown", onMenuNavigation, true);
        container.append(menuRow, controlRow);
        renderMenu();
    }

    function removeMenu() {
        menu?.removeEventListener("keydown", onMenuNavigation, true);
        menu = null;
        menuRow?.remove();
        controlRow?.remove();
        menuRow = expandButton = headerValue = controlRow = sliderInput = resetButton = null;
    }

    function syncMenu() {
        const container = active && player ? player.querySelector(SETTINGS_MENU) : null;
        if (
            menuRow &&
            menu === container &&
            menuRow.parentElement === container &&
            controlRow.parentElement === container
        ) {
            if (menuRow.nextElementSibling !== controlRow) menuRow.after(controlRow);
            return;
        }
        removeMenu();
        if (container) buildMenu(container);
    }

    function sync() {
        if (!active) return;
        let nextVideo = null;
        let nextPlayer = null;
        if (isPlaybackRoute()) {
            const candidate = getMainVideoElement();
            const candidatePlayer =
                candidate && !candidate.closest(NATIVE_AD_MEDIA_SELECTOR) ? getPlayerRoot(candidate) : null;
            if (candidatePlayer?.contains(candidate)) {
                nextVideo = candidate;
                nextPlayer = candidatePlayer;
            }
        }
        if (player !== nextPlayer) {
            removeMenu();
            player = nextPlayer;
        }
        bindVideo(nextVideo);
        syncMenu();
    }

    function relevantMutations(rows) {
        if (menuRow && (!menuRow.isConnected || !controlRow.isConnected)) return true;
        return rows.some((row) =>
            [...row.addedNodes, ...row.removedNodes].some(
                (node) =>
                    node instanceof Element &&
                    node !== menuRow &&
                    node !== controlRow &&
                    (node.matches(TARGET_SELECTOR) || !!node.querySelector(TARGET_SELECTOR))
            )
        );
    }

    function start() {
        if (!ready || !enabled() || active || hidden || disposed) return;
        active = true;
        styles();
        discovery = createMutationObserverSync({
            feature: "화면 밝기",
            target: () => document.body,
            options: { childList: true, subtree: true },
            shouldSchedule: relevantMutations,
            schedule,
        });
        routeCleanup = startPageChangeDetection(() => schedule());
        sync();
    }

    function stopUI() {
        if (!active) return;
        if (persistTimer) persistLevel();
        active = false;
        schedule.cancel();
        discovery?.disconnectAll();
        discovery = null;
        routeCleanup?.();
        routeCleanup = null;
        removeMenu();
        player = null;
        bindVideo(null);
        document.getElementById(STYLE_ID)?.remove();
    }

    root.videoBrightness = {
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
        const changed = next.videoBrightnessLevel !== options.videoBrightnessLevel;
        options = next;
        if (!persistTimer && changed) levelOverride = null;
        if (!enabled()) stopUI();
        else if (!active) start();
        else if (changed) {
            renderControl();
            applyVideoFilter();
        }
    });
    onReady(() => {
        ready = true;
        start();
    });
})();
