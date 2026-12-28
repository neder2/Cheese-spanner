/** One tab, one user-opened monitor. Navigation changes the player, not the measurement session. */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    const u = root.utils;
    const ENTRY = "cheese-spanner-resource-entry";
    const STYLE = ENTRY + "-style";
    const live = "#cheese-spanner-live-start-registration";
    const chat = "#cheese-spanner-chat-multiview";
    const css = `
#${ENTRY}{display:inline-flex;flex:none;position:relative;align-self:center;align-items:center;font:inherit}
#${ENTRY}:has(+ :is(${live},${chat})){margin-right:-6px}
#${ENTRY}:not(:has(+ :is(${live},${chat})))::after{content:"";height:18px;width:1px;margin-left:6px;background:var(--bct-border-alpha)}
#${ENTRY}>button{display:inline-grid;place-items:center;box-sizing:border-box;width:40px;height:40px;background:transparent;color:var(--bct-text-cool-stronger);border:1px solid transparent;border-radius:var(--bct-radius-sm);padding:0;cursor:pointer}
#${ENTRY}>button>svg{width:25px;height:25px;pointer-events:none}
#${ENTRY}>button:hover{background:var(--bct-hover);color:var(--bct-text)}
#${ENTRY}>button:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:1px}
#${ENTRY}>button[aria-expanded=true]{color:var(--bct-brand-text);background:var(--bct-brand-weaker);border-color:var(--bct-brand-border)}
#${ENTRY}>button>span{position:absolute;top:calc(100% + 3px);left:50%;transform:translateX(-50%);padding:5px 9px;border-radius:var(--bct-radius-sm);background:var(--bct-surface-base);box-shadow:var(--bct-shadow);font:12px/17px var(--bct-font);color:var(--bct-text);visibility:hidden;white-space:nowrap;pointer-events:none;z-index:var(--bct-z-popover)}
#${ENTRY}>button[aria-expanded=false]:is(:hover,:focus-visible)>span{visibility:visible}
@media(max-width:1320px){
#${ENTRY},#${ENTRY}:has(+ :is(${live},${chat})){margin-right:-8px}
#${ENTRY}::after{display:none}
#${ENTRY}>button{width:34px;height:34px}
#${ENTRY}>button>svg{width:22px;height:22px}
}
#${ENTRY}[data-bcrm-tight]>button,#${ENTRY}[data-bcrm-tight] ~ :is(${live},${chat})>button{width:24px;height:30px}
#${ENTRY}[data-bcrm-tight]>button>svg,#${ENTRY}[data-bcrm-tight] ~ :is(${live},${chat})>button>svg{width:19px;height:19px}
#${ENTRY}[data-bcrm-tight],#${ENTRY}[data-bcrm-tight] ~ :is(${live},${chat}){margin-right:-10px!important}
#${ENTRY}[data-bcrm-tight="small"],#${ENTRY}[data-bcrm-tight="small"] ~ :is(${live},${chat}){margin-right:-6px!important}
#${ENTRY}[data-bcrm-tight]::after,#${ENTRY}[data-bcrm-tight] ~ :is(${live},${chat})::after{display:none}
`;
    const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
    let observer,
        resize,
        removeRoute,
        button,
        entry,
        panel,
        sampler,
        move,
        enabled = false,
        suspended = false,
        mini = false;
    let position;
    const lost = u.createContextLossGuard(() => {
        stop();
        unbind?.();
        window.removeEventListener("pagehide", hide);
        window.removeEventListener("pageshow", show);
    });
    function layout() {
        if (!panel) return;
        const inset = 8;
        const maxWidth = Math.max(1, innerWidth - 2 * inset);
        const maxHeight = Math.max(1, innerHeight - 2 * inset);
        const width = mini ? Math.min(310, maxWidth) : clamp(position.width, 320, maxWidth);
        const height = mini ? 48 : clamp(position.height, 300, maxHeight);
        const x = clamp(position.x, inset, innerWidth - inset - width);
        const y = clamp(position.y, inset, innerHeight - inset - height);
        Object.assign(panel.host.style, { left: x + "px", top: y + "px", width: width + "px", height: height + "px" });
    }
    function attachPanel() {
        if (!panel) return;
        const parent = document.fullscreenElement || document.body;
        if (parent && panel.host.parentNode !== parent) parent.append(panel.host);
        layout();
    }
    function stopMove(cancel = false) {
        if (!move) return;
        const { target, id, initial } = move;
        move = null;
        if (target.hasPointerCapture?.(id)) target.releasePointerCapture(id);
        if (cancel) {
            position = initial;
            layout();
        }
    }
    function adjust(rect, dx, dy, size) {
        if (size) {
            position.width = clamp(rect.width + dx, 320, innerWidth - rect.left - 8);
            position.height = clamp(rect.height + dy, 300, innerHeight - rect.top - 8);
        } else {
            position.x = clamp(rect.left + dx, 8, innerWidth - rect.width - 8);
            position.y = clamp(rect.top + dy, 8, innerHeight - rect.height - 8);
        }
        layout();
    }
    function grip(target, size = false) {
        target.addEventListener("pointerdown", (e) => {
            if (!panel || move || e.button !== 0 || !e.isPrimary) return;
            e.preventDefault();
            target.focus({ preventScroll: true });
            target.setPointerCapture(e.pointerId);
            move = {
                target,
                id: e.pointerId,
                x: e.clientX,
                y: e.clientY,
                rect: panel.host.getBoundingClientRect(),
                initial: { ...position },
            };
        });
        target.addEventListener("pointermove", (e) => {
            if (move?.target !== target || move.id !== e.pointerId) return;
            adjust(move.rect, e.clientX - move.x, e.clientY - move.y, size);
        });
        for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
            target.addEventListener(name, (e) => {
                if (move?.id === e.pointerId) stopMove(name === "pointercancel");
            });
        }
        target.addEventListener("keydown", (e) => {
            if (!panel || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
            e.preventDefault();
            const by = e.shiftKey ? 32 : 8;
            adjust(
                panel.host.getBoundingClientRect(),
                e.key === "ArrowLeft" ? -by : e.key === "ArrowRight" ? by : 0,
                e.key === "ArrowUp" ? -by : e.key === "ArrowDown" ? by : 0,
                size
            );
        });
    }
    function syncButton() {
        if (!button) return;
        const expanded = String(!!panel);
        if (button.getAttribute("aria-expanded") === expanded) return;
        button.setAttribute("aria-expanded", expanded);
        const label = panel ? "리소스 모니터 닫기" : "리소스 모니터";
        button.setAttribute("aria-label", label);
        button.lastElementChild.textContent = label;
    }
    function close(focus = true) {
        if (!panel) return;
        stopMove();
        sampler?.stop();
        sampler = null;
        panel.destroy();
        panel = null;
        mini = false;
        document.removeEventListener("fullscreenchange", attachPanel);
        window.removeEventListener("resize", layout);
        syncButton();
        if (focus && button?.isConnected && !document.fullscreenElement) button.focus({ preventScroll: true });
    }
    function reset() {
        sampler?.stop();
        if (panel && !lost()) sampler = root.resourceMonitorSampler.create(panel, lost);
    }
    function toggle() {
        if (!panel) return;
        stopMove();
        const rect = panel.host.getBoundingClientRect();
        mini = !mini;
        panel.setMini(mini);
        const width = mini ? 310 : position.width;
        position.x = rect.left + rect.width / 2 > innerWidth / 2 ? rect.right - width : rect.left;
        position.y = rect.top;
        layout();
    }
    function open(event) {
        if (!event.isTrusted || lost() || !enabled || suspended || event.currentTarget !== button) return;
        if (panel) {
            close();
            return;
        }
        const rect = button.getBoundingClientRect();
        position = { x: rect.right - 400, y: rect.bottom + 10, width: 400, height: 594 };
        panel = root.resourceMonitorView.create({ close: () => close(), reset, toggle });
        panel.handles.forEach((handle) => grip(handle));
        grip(panel.size, true);
        panel.host.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Escape") {
                e.preventDefault();
                if (move) stopMove(true);
                else close();
            }
        });
        document.addEventListener("fullscreenchange", attachPanel);
        window.addEventListener("resize", layout);
        attachPanel();
        syncButton();
        reset();
        panel?.focus();
    }

    function fit() {
        if (!entry?.isConnected) return;
        const group = entry.parentElement;
        const search = group.closest("#header")?.querySelector("form");
        if (!search) return;
        const tools = Array.from(group.children).filter((el) => el === entry || el.matches(live + "," + chat));
        const last = tools.at(-1).getBoundingClientRect();
        const available = last.right - search.getBoundingClientRect().right;
        const nominal = innerWidth <= 1320 ? 36 : 44;
        const tight = available > 0 && available < nominal * tools.length + 6;
        if (tight) {
            const gap = parseFloat(getComputedStyle(group).columnGap) || 0;
            const mode = gap < 8 ? "small" : "normal";
            if (entry.dataset.bcrmTight !== mode) entry.dataset.bcrmTight = mode;
        } else entry.removeAttribute("data-bcrm-tight");
    }
    function detach() {
        resize?.disconnect();
        resize = null;
        entry?.remove();
        entry = button = null;
    }
    function mount() {
        if (!enabled || suspended || lost()) return;
        attachPanel();
        const controls = document.querySelectorAll(
            '#header > :is([class^="_container_"], [class*=" _container_"]) > :is([class^="_section_"], [class*=" _section_"])'
        );
        if (controls.length !== 1) {
            detach();
            return;
        }
        const group = controls[0];
        if (entry?.parentElement !== group) {
            detach();
            group.querySelector(":scope > #" + ENTRY)?.remove();
            entry = document.createElement("span");
            entry.id = ENTRY;
            button = document.createElement("button");
            button.type = "button";
            button.innerHTML = root.resourceMonitorView.activity + '<span aria-hidden="true"></span>';
            button.setAttribute("aria-haspopup", "dialog");
            button.setAttribute("aria-controls", "cheese-spanner-resource-monitor");
            button.addEventListener("click", open);
            entry.append(button);
            syncButton();
            if (typeof ResizeObserver === "function") {
                resize = new ResizeObserver(fit);
                resize.observe(group);
                const form = group.closest("#header")?.querySelector("form");
                if (form) resize.observe(form);
            }
        }
        if (group.firstElementChild !== entry) group.prepend(entry);
        fit();
    }
    const schedule = u.createThrottledDomSync(mount, 100);
    function start() {
        if (observer || !enabled || suspended || lost()) return;
        u.ensureUiTheme();
        u.injectStyleOnce(STYLE, css);
        removeRoute = u.startPageChangeDetection(() => {
            sampler?.routeChanged();
            schedule();
        });
        observer = u.createMutationObserverSync({
            target: "#header",
            options: { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] },
            shouldSchedule: (mutations) =>
                !entry?.isConnected ||
                mutations.some(
                    (m) => m.target === entry.parentElement || m.target === entry.parentElement.parentElement
                ),
            onObserved: schedule,
            onTargetLost: detach,
            schedule,
        });
    }
    function stop() {
        schedule.cancel();
        observer?.disconnectAll();
        observer = null;
        removeRoute?.();
        removeRoute = null;
        close(false);
        detach();
        document.getElementById(STYLE)?.remove();
    }
    function hide() {
        suspended = true;
        stop();
    }
    function show() {
        suspended = false;
        start();
    }
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    const unbind = u.bindFeatureOptions((options) => {
        enabled = options.resourceMonitorButtonEnabled === true;
        if (enabled) u.onReady(start);
        else stop();
    });
})();
