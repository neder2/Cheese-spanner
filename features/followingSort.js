/** 팔로잉 제목의 정렬 메뉴. 종료순에서만 현재 팔로잉 스냅샷을 워커에 전달한다. */
(() => {
    "use strict";
    const { MODE_KEY, LIVE_KEY, CACHE_KEY, TYPE, BATCH_SIZE } = globalThis.CheeseSpannerFollowingSort;
    const {
        storageGet,
        storageSet,
        startStorageChangeListener,
        injectStyleOnce,
        getChannelWatchSecondsById,
        watchHistoryStorage,
    } = CheeseSpanner.utils;
    const MENU = "cheese-spanner-following-sort-menu";
    const LIVE_HINT = "cheese-spanner-following-sort-live-hint";
    const TITLE = "data-bcsf-sort-title";
    const SORT_ICON =
        "data:image/svg+xml," +
        encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="black" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5.25 12.5V3.5M2.75 6l2.5-2.5L7.75 6M10.75 3.5v9M8.25 10l2.5 2.5 2.5-2.5"/></svg>'
        );
    const CHECK_ICON =
        "data:image/svg+xml," +
        encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.25 8.5 6.5 11.75 12.75 4.75"/></svg>'
        );
    const choices = { native: "치지직 기본순", recent: "최근 방송 종료순", watched: "내가 많이 본 순" };
    const css = `
#sidebar [${TITLE}]{position:relative;display:inline-flex;align-items:center;gap:2px;flex:0 1 auto;border-radius:var(--bct-radius-sm);cursor:pointer}
#sidebar [${TITLE}]:not(:last-child){margin-inline-end:auto}
#sidebar [${TITLE}]::after{content:"";position:relative;flex:none;width:14px;height:14px;margin-inline:5px;background-color:var(--bct-text-muted);-webkit-mask:url("${SORT_ICON}") no-repeat center/contain;mask:url("${SORT_ICON}") no-repeat center/contain}
#sidebar [${TITLE}]:hover::before{content:"";position:absolute;inset-inline-end:0;top:50%;width:24px;height:24px;transform:translateY(-50%);border-radius:var(--bct-radius-sm);background-color:var(--bct-overlay-hover);pointer-events:none}
#sidebar [${TITLE}]:focus-visible,#${MENU} button:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:1px}
#${MENU}{position:fixed;z-index:var(--bct-z-popover);box-sizing:border-box;min-width:172px;padding:5px;border:1px solid var(--bct-border-alpha);border-radius:var(--bct-radius-md);background:var(--bct-surface);color:var(--bct-text);box-shadow:var(--bct-shadow);font:13px/1.45 var(--bct-font)}
#${MENU} .bcsf-sort-label{padding:5px 8px;color:var(--bct-text-muted);font-size:12px}
#${MENU} .bcsf-sort-divider{height:1px;margin:4px 6px;background:var(--bct-border-alpha-weaker)}
#${MENU} .bcsf-sort-hint{padding:2px 8px 4px;color:var(--bct-text-muted);font-size:11px;line-height:1.35}
#${MENU} button{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-height:32px;padding:5px 8px;border:0;border-radius:var(--bct-radius-sm);background:transparent;color:inherit;text-align:start;font:inherit;cursor:pointer}
#${MENU} button:hover,#${MENU} button:focus-visible{background:var(--bct-hover)}
#${MENU} button[aria-checked="true"]::after{content:"";flex:none;width:14px;height:14px;background-color:var(--bct-brand-text);-webkit-mask:url("${CHECK_ICON}") no-repeat center/contain;mask:url("${CHECK_ICON}") no-repeat center/contain}
#${MENU} button[role="menuitemcheckbox"]::after{display:none}
#${MENU} .bcsf-sort-switch{position:relative;flex:none;box-sizing:border-box;width:28px;height:16px;border:1px solid var(--bct-border-strong);border-radius:var(--bct-radius-full);background:var(--bct-surface-base);transition:background-color 120ms ease,border-color 120ms ease}
#${MENU} .bcsf-sort-switch::before{content:"";position:absolute;top:1px;left:1px;width:12px;height:12px;border-radius:var(--bct-radius-full);background:var(--bct-text-muted);transition:transform 120ms ease,background-color 120ms ease}
#${MENU} button[role="menuitemcheckbox"][aria-checked="true"] .bcsf-sort-switch{border-color:var(--bct-brand);background:var(--bct-brand)}
#${MENU} button[role="menuitemcheckbox"][aria-checked="true"] .bcsf-sort-switch::before{transform:translateX(12px);background:var(--bct-on-brand)}
@media (prefers-reduced-motion:reduce){#${MENU} .bcsf-sort-switch,#${MENU} .bcsf-sort-switch::before{transition:none}}
`;

    function create(onMode, onRanking) {
        const area = chrome.storage?.local;
        if (!area || chrome.extension?.inIncognitoContext) return null;
        let mode = "native";
        let includeLive = false;
        let dates = {};
        let watchSeconds = new Map();
        const watchIndex = new Map();
        let watchUpdatedAt = 0;
        let watchActive = false;
        let watchRevision = 0;
        let title = null;
        let attributes = null;
        let menu = null;
        let modeRevision = 0;
        let liveRevision = 0;
        let dateRevision = 0;
        let sampleGeneration = 0;
        let nativeListObserver = null;
        let nativeSampledAt = 0;

        function close(restoreFocus = false) {
            if (!menu) return;
            menu.remove();
            menu = null;
            title?.setAttribute("aria-expanded", "false");
            document.removeEventListener("pointerdown", outside, true);
            document.removeEventListener("focusin", outside, true);
            window.removeEventListener("resize", onMove);
            window.removeEventListener("scroll", onMove, true);
            if (restoreFocus) title?.focus();
        }
        function outside(event) {
            if (!menu?.contains(event.target) && !title?.contains(event.target)) close();
        }
        function onMove(event) {
            if (
                event.type === "resize" ||
                event.target === window ||
                event.target === document ||
                (event.target instanceof Element && event.target.contains(title))
            )
                close();
        }
        function syncLabel() {
            if (!title) return;
            const suffix = mode === "watched" && includeLive ? ", 온라인 포함" : "";
            const label = `팔로잉 채널 정렬, ${choices[mode]}${suffix}`;
            if (title.getAttribute("aria-label") !== label) title.setAttribute("aria-label", label);
        }
        function syncMenuLiveToggle() {
            const toggleButton = menu?.querySelector('[role="menuitemcheckbox"]');
            if (toggleButton) toggleButton.setAttribute("aria-checked", String(includeLive));
        }
        function applyIncludeLive(value) {
            const next = value === true;
            if (next === includeLive) return;
            includeLive = next;
            syncMenuLiveToggle();
            syncLabel();
            onRanking();
        }
        function updateWatchSeconds(history, partial = false) {
            if (!partial) watchIndex.clear();
            watchUpdatedAt = history?.updatedAt || 0;
            const next = Array.isArray(history?.seconds)
                ? new Map(history.seconds)
                : getChannelWatchSecondsById(history, watchIndex, partial ? watchSeconds : undefined);
            if (
                next.size === watchSeconds.size &&
                Array.from(next).every(([id, seconds]) => watchSeconds.get(id) === seconds)
            )
                return;
            watchSeconds = next;
            onRanking();
        }
        function readWatchSeconds(changes) {
            const revision = ++watchRevision;
            watchHistoryStorage
                .read(area, { since: watchUpdatedAt, changes, view: "ranking" })
                .then((history) => {
                    if (revision !== watchRevision) return;
                    updateWatchSeconds(history, history?.partial === true);
                })
                .catch(() => {});
        }
        function setWatchVisible(visible) {
            const active = visible && mode === "watched";
            if (active === watchActive) return;
            watchActive = active;
            watchRevision++;
            watchSeconds.clear();
            watchIndex.clear();
            watchUpdatedAt = 0;
            if (active) readWatchSeconds();
        }
        function applyMode(value) {
            const next = typeof value === "string" && Object.hasOwn(choices, value) ? value : "native";
            if (next === mode) return;
            mode = next;
            setWatchVisible(false);
            nativeListObserver?.disconnect();
            nativeListObserver = null;
            nativeSampledAt = 0;
            if (next === "recent" && typeof PerformanceObserver === "function") {
                nativeListObserver = new PerformanceObserver((records) => {
                    for (const entry of records.getEntries()) {
                        if (
                            entry.responseStatus !== 200 ||
                            CheeseSpanner.followingListState?.nativeListReadPhase(entry) !== "list"
                        )
                            continue;
                        nativeSampledAt = Math.max(
                            nativeSampledAt,
                            Math.floor(performance.timeOrigin + entry.startTime)
                        );
                        onRanking();
                    }
                });
                nativeListObserver.observe({ type: "resource" });
            }
            sampleGeneration++;
            dates = {};
            close(Boolean(menu?.contains(document.activeElement)));
            syncLabel();
            onMode();
            if (mode === "recent") {
                const rev = ++dateRevision;
                storageGet(area, CACHE_KEY)
                    .then((data) => {
                        if (mode === "recent" && rev === dateRevision) {
                            dates = data[CACHE_KEY] || {};
                            onRanking();
                        }
                    })
                    .catch(() => {});
            }
        }
        function toggle(event) {
            if (!event.isTrusted || !title?.isConnected || !document.getElementById("sidebar")?.contains(title)) return;
            if (event.type === "keydown" && !["Enter", " ", "ArrowDown", "Escape"].includes(event.key)) return;
            if (event.key === "Escape" && !menu) return;
            event.preventDefault();
            event.stopPropagation();
            if (menu || event.key === "Escape") {
                close(true);
                return;
            }
            menu = document.createElement("div");
            menu.id = MENU;
            menu.setAttribute("role", "menu");
            menu.setAttribute("aria-label", "팔로잉 채널 정렬");
            const label = document.createElement("div");
            label.className = "bcsf-sort-label";
            label.textContent = "팔로잉 채널 정렬";
            menu.append(label);
            for (const [value, text] of Object.entries(choices)) {
                const button = document.createElement("button");
                button.type = "button";
                button.setAttribute("role", "menuitemradio");
                button.setAttribute("aria-checked", String(value === mode));
                button.tabIndex = -1;
                button.textContent = text;
                button.addEventListener("click", async (action) => {
                    if (!action.isTrusted || !menu?.contains(button) || !title?.isConnected) return;
                    if (menu.getAttribute("aria-busy") === "true") return;
                    if (mode === value) {
                        close(true);
                        return;
                    }
                    const pendingMenu = menu;
                    pendingMenu.setAttribute("aria-busy", "true");
                    try {
                        await storageSet(area, { [MODE_KEY]: value });
                        if (menu === pendingMenu) close(true);
                    } catch {
                        if (menu !== pendingMenu) return;
                        menu.removeAttribute("aria-busy");
                        label.setAttribute("role", "status");
                        label.textContent = "정렬을 저장하지 못했습니다. 다시 선택해 주세요.";
                    }
                });
                menu.append(button);
            }
            const divider = document.createElement("div");
            divider.className = "bcsf-sort-divider";
            divider.setAttribute("role", "separator");
            const liveButton = document.createElement("button");
            liveButton.type = "button";
            liveButton.setAttribute("role", "menuitemcheckbox");
            liveButton.setAttribute("aria-checked", String(includeLive));
            liveButton.setAttribute("aria-describedby", LIVE_HINT);
            liveButton.tabIndex = -1;
            const liveText = document.createElement("span");
            liveText.textContent = "온라인 채널 포함";
            const liveSwitch = document.createElement("span");
            liveSwitch.className = "bcsf-sort-switch";
            liveSwitch.setAttribute("aria-hidden", "true");
            liveButton.append(liveText, liveSwitch);
            liveButton.addEventListener("click", async (action) => {
                if (!action.isTrusted || !menu?.contains(liveButton) || !title?.isConnected) return;
                if (menu.getAttribute("aria-busy") === "true") return;
                const pendingMenu = menu;
                const next = !includeLive;
                pendingMenu.setAttribute("aria-busy", "true");
                try {
                    await storageSet(area, { [LIVE_KEY]: next });
                    if (menu !== pendingMenu) return;
                    menu.removeAttribute("aria-busy");
                    label.removeAttribute("role");
                    label.textContent = "팔로잉 채널 정렬";
                    if (includeLive !== next) {
                        liveRevision++;
                        applyIncludeLive(next);
                    }
                    liveButton.focus({ preventScroll: true });
                } catch {
                    if (menu !== pendingMenu) return;
                    menu.removeAttribute("aria-busy");
                    label.setAttribute("role", "status");
                    label.textContent = "정렬을 저장하지 못했습니다. 다시 선택해 주세요.";
                }
            });
            const liveHint = document.createElement("div");
            liveHint.id = LIVE_HINT;
            liveHint.className = "bcsf-sort-hint";
            liveHint.textContent = "내가 많이 본 순에 적용";
            menu.append(divider, liveButton, liveHint);
            menu.addEventListener("keydown", (event) => {
                if (event.key === "Escape" || event.key === "Tab") {
                    if (event.key === "Escape") event.preventDefault();
                    close(true);
                } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
                    event.preventDefault();
                    const buttons = Array.from(menu.querySelectorAll("button"));
                    const index =
                        event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? buttons.length - 1
                              : (buttons.indexOf(document.activeElement) +
                                    (event.key === "ArrowDown" ? 1 : -1) +
                                    buttons.length) %
                                buttons.length;
                    buttons[index].focus();
                }
            });
            document.body.append(menu);
            const anchor = title.getBoundingClientRect();
            const bounds = menu.getBoundingClientRect();
            menu.style.left = `${Math.max(4, Math.min(anchor.left, innerWidth - bounds.width - 4))}px`;
            menu.style.top = `${anchor.bottom + bounds.height + 4 <= innerHeight ? anchor.bottom + 3 : Math.max(4, anchor.top - bounds.height - 3)}px`;
            title.setAttribute("aria-expanded", "true");
            menu.querySelector('[role="menuitemradio"][aria-checked="true"]').focus({ preventScroll: true });
            document.addEventListener("pointerdown", outside, true);
            document.addEventListener("focusin", outside, true);
            window.addEventListener("resize", onMove);
            window.addEventListener("scroll", onMove, true);
        }
        function syncTitle(sidebar) {
            if (sidebar?.contains(title) && title?.textContent.trim() === "팔로잉 채널") return title;
            close();
            if (title) {
                title.removeEventListener("click", toggle);
                title.removeEventListener("keydown", toggle);
                for (const [key, value] of attributes) {
                    if (value === null) title.removeAttribute(key);
                    else title.setAttribute(key, value);
                }
            }
            title =
                Array.from(
                    sidebar?.querySelectorAll(
                        'nav[aria-label="팔로우"] strong, nav header strong, section header strong'
                    ) || []
                ).find((node) => node.textContent.trim() === "팔로잉 채널" && !node.closest("li,a,button")) || null;
            if (!title) return null;
            CheeseSpanner.utils.ensureUiTheme?.();
            injectStyleOnce("cheese-spanner-following-sort-style", css);
            attributes = [
                TITLE,
                "role",
                "tabindex",
                "aria-haspopup",
                "aria-expanded",
                "aria-label",
                "aria-controls",
            ].map((key) => [key, title.getAttribute(key)]);
            title.setAttribute(TITLE, "1");
            title.setAttribute("role", "button");
            title.tabIndex = 0;
            title.setAttribute("aria-haspopup", "menu");
            title.setAttribute("aria-controls", MENU);
            title.setAttribute("aria-expanded", "false");
            syncLabel();
            title.addEventListener("click", toggle);
            title.addEventListener("keydown", toggle);
            return title;
        }
        const removeStorageListener = startStorageChangeListener((changes, areaName) => {
            if (areaName !== "local") return;
            if (Object.hasOwn(changes, MODE_KEY)) {
                modeRevision++;
                applyMode(changes[MODE_KEY].newValue);
            }
            if (Object.hasOwn(changes, LIVE_KEY)) {
                liveRevision++;
                applyIncludeLive(changes[LIVE_KEY].newValue);
            }
            if (mode === "recent" && Object.hasOwn(changes, CACHE_KEY)) {
                dateRevision++;
                dates = changes[CACHE_KEY].newValue || {};
                onRanking();
            }
            if (watchActive && watchHistoryStorage.changed(changes)) {
                watchRevision++;
                const recent = watchHistoryStorage.recentChange(watchUpdatedAt, changes);
                if (recent) updateWatchSeconds(recent, true);
                else if (watchHistoryStorage.signal(changes)) readWatchSeconds(changes);
                else if (changes[watchHistoryStorage.key] && !changes[watchHistoryStorage.key].newValue?.recentRequired)
                    updateWatchSeconds(changes[watchHistoryStorage.key].newValue);
                else readWatchSeconds();
            }
        }, "local");
        const initialModeRevision = modeRevision;
        const initialLiveRevision = liveRevision;
        storageGet(area, [MODE_KEY, LIVE_KEY])
            .then((data) => {
                if (liveRevision === initialLiveRevision) applyIncludeLive(data[LIVE_KEY]);
                if (modeRevision === initialModeRevision) applyMode(data[MODE_KEY]);
            })
            .catch(() => {});
        async function observe(entries, sampledAt) {
            const token = ++sampleGeneration;
            const channels = Array.from(
                new Map(
                    entries
                        .filter((entry) => /^[0-9a-f]{32}$/.test(entry.channelId))
                        .map((entry) => [entry.channelId, { id: entry.channelId, live: entry.isLive }])
                ).values()
            );
            for (let i = 0; i < channels.length && token === sampleGeneration && mode === "recent"; i += BATCH_SIZE) {
                try {
                    const response = await chrome.runtime.sendMessage({
                        type: TYPE,
                        channels: channels.slice(i, i + BATCH_SIZE),
                        sampledAt,
                    });
                    if (!response?.ok) break;
                } catch {
                    break;
                }
            }
        }
        return {
            syncTitle,
            close,
            observe,
            setWatchVisible,
            cancel: () => {
                sampleGeneration++;
            },
            dispose() {
                sampleGeneration++;
                modeRevision++;
                liveRevision++;
                dateRevision++;
                nativeListObserver?.disconnect();
                nativeListObserver = null;
                setWatchVisible(false);
                syncTitle(null);
                removeStorageListener?.();
            },
            get mode() {
                return mode;
            },
            get includeLive() {
                return includeLive;
            },
            get hasSortData() {
                return mode === "recent" || watchSeconds.size > 0;
            },
            get nativeSampledAt() {
                return nativeSampledAt;
            },
            score(id) {
                if (mode === "watched") return watchSeconds.get(watchHistoryStorage.channelKey(id)) || 0;
                const value = dates[id];
                return Number.isSafeInteger(value) && value > 0 ? value : 0;
            },
        };
    }
    CheeseSpanner.followingSort = { create };
})();
