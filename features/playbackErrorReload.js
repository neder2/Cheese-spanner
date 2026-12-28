/** Playback error automatic reload (isolated world).
 * Verified 2026-12-09 against public CHZZK bundles (player-vendor-CZwc7ZVg.js, player-vendor-D9X_7Iln.css):
 * PZP keeps .pzp-pc__error-dialog (.pzp-pc-ui-error-dialog) mounted and hides it with
 * `.pzp-pc:not(.pzp-pc--error) .pzp-pc__error-dialog { display: none }`.
 * Reloads only when the main player shows a verified transient error message, with a short grace delay,
 * per-route sessionStorage attempt cap, and guards for recording, hidden tabs, and offline state.
 */
(() => {
    "use strict";

    const root = window.CheeseSpanner;
    if (!root?.utils || root.playbackErrorReload) return;

    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        elementMatchesOrContains,
        getLiveChannelIdFromPath,
        getVodVideoNoFromPath,
        NATIVE_AD_MEDIA_SELECTOR,
        normSpace,
        startPageChangeDetection,
    } = root.utils;

    const STORAGE_KEY = "cheese-spanner:playback-error-reload:v1";
    const RELOAD_DELAY_MS = 2000;
    const RETRY_WINDOW_MS = 120000;
    const MAX_RELOADS_PER_WINDOW = 3;
    const MAX_TRACKED_ROUTES = 16;

    const PLAYER_ERROR_SELECTOR = ".pzp-pc.pzp-pc--error";
    const ERROR_DIALOG_SELECTOR = ".pzp-pc__error-dialog, .pzp-pc-ui-error-dialog";
    const ERROR_MESSAGE_SELECTOR = ".pzp-pc-ui-error-dialog__message";
    const RECORDER_STATE_SELECTOR =
        "#cheese-spanner-video-recorder-toggle, #cheese-spanner-video-recorder-badge, [data-bcvm-recorder]";
    const RELEVANT_SELECTOR = `.pzp-pc, ${ERROR_DIALOG_SELECTOR}, ${RECORDER_STATE_SELECTOR}`;
    const IGNORED_TREE_SELECTOR = "#aside-chatting, #vod-aside, #sidebar";
    const AD_SELECTOR =
        NATIVE_AD_MEDIA_SELECTOR ||
        '[data-role="imaAdContainerEl"], [data-role="gvAdContainerEl"], #preAdPlayerWrapper, #midAdPlayerWrapper';
    const EXCLUDED_CONTAINER_SELECTOR = [
        AD_SELECTOR,
        "[data-bcfp-player-mount]",
        ".bcfp-player",
        "[data-bcfp-tooltip]",
        "[data-bcmv-video]",
        "[data-bcmv-tile]",
        "[data-bcvm]",
        "[data-bcvm-tile]",
        "aside",
        "#sidebar",
        '[role="dialog"]',
        '[role="alertdialog"]',
    ].join(", ");

    // Verified recoverable PZP messages (ko/en). Permanent states (age, copyright, violation, encoding,
    // unrecoverable, unsupported browser, another-window P2P session) are intentionally excluded.
    const RECOVERABLE_ERROR_MESSAGES = new Set([
        "죄송합니다. 문제가 발생했습니다. 다시 시도해 주세요.",
        "미디어 재생이 강제 중지 되었습니다.",
        "네트워크 오류가 발생했습니다.",
        "미디어 재생이 실패했습니다.",
        "페이지를 새로고침하여 주세요.",
        "영상을 불러오는 중 오류가 발생하였습니다.",
        "An unknown error has occurred.",
        "Media playback was forced to stop.",
        "A network error has occurred.",
        "Media playback failed.",
        "Refresh the page.",
        "An error occurred while loading the video.",
    ]);

    let unbindOptions = null;
    let enabled = false;
    let suspended = false;
    let reloaded = false;
    let lastRouteKey = "";
    let pending = null;
    let observer = null;
    let removeRouteListener = null;

    function compactSpace(value) {
        if (typeof normSpace === "function") return normSpace(value);
        return String(value || "")
            .replace(/\s+/g, " ")
            .trim();
    }

    function matchesOrContains(node, selector) {
        if (typeof elementMatchesOrContains === "function") return elementMatchesOrContains(node, selector);
        return node instanceof Element && (node.matches(selector) || Boolean(node.querySelector(selector)));
    }

    function currentPlaybackRouteKey(pathname = location.pathname) {
        const liveMatch = String(pathname || "").match(/^\/live\/([^/?#]+)(\/simple)?\/?$/);
        if (liveMatch) {
            const channelId =
                typeof getLiveChannelIdFromPath === "function" ? getLiveChannelIdFromPath(pathname) : liveMatch[1];
            return channelId ? `/live/${channelId}${liveMatch[2] ? "/simple" : ""}` : "";
        }
        const vodMatch = String(pathname || "").match(/^\/video\/([1-9]\d{0,14})\/?$/);
        if (vodMatch) {
            const videoNo = typeof getVodVideoNoFromPath === "function" ? getVodVideoNoFromPath(pathname) : vodMatch[1];
            return videoNo ? `/video/${videoNo}` : "";
        }
        return "";
    }

    function isShown(element) {
        if (!(element instanceof Element) || !element.isConnected) return false;
        for (let node = element; node instanceof Element; node = node.parentElement) {
            if (node.hidden || node.getAttribute("aria-hidden") === "true") return false;
            const style = getComputedStyle(node);
            if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                style.visibility === "collapse" ||
                parseFloat(style.opacity) <= 0
            ) {
                return false;
            }
        }
        return true;
    }

    function isRecordingActive() {
        try {
            return Boolean(window.CheeseSpanner?.videoRecorder?.isRecording?.());
        } catch {
            return false;
        }
    }

    function findRecoverableErrorDialog() {
        const players = document.querySelectorAll(PLAYER_ERROR_SELECTOR);
        for (const player of players) {
            if (player.closest(EXCLUDED_CONTAINER_SELECTOR) || !isShown(player)) continue;
            const dialogs = player.querySelectorAll(ERROR_DIALOG_SELECTOR);
            for (const dialog of dialogs) {
                if (dialog.closest(".pzp-pc") !== player || !isShown(dialog)) continue;
                // P2P_SESSION_CLOSED_BY_OTHER links to chzzk6.naver; reloading would fight the other window.
                if (dialog.querySelector('a.pzp-pc-ui-error-dialog__help[href*="chzzk6.naver"]')) continue;
                const messageNode = dialog.querySelector(ERROR_MESSAGE_SELECTOR) || dialog.querySelector("p");
                if (!messageNode || messageNode.closest(ERROR_DIALOG_SELECTOR) !== dialog || !isShown(messageNode)) {
                    continue;
                }
                const message = compactSpace(messageNode.textContent);
                if (RECOVERABLE_ERROR_MESSAGES.has(message)) {
                    return { player, dialog, message };
                }
            }
        }
        return null;
    }

    function pruneRoutes(rawRoutes, now) {
        const entries = [];
        if (rawRoutes && typeof rawRoutes === "object" && !Array.isArray(rawRoutes)) {
            for (const [route, times] of Object.entries(rawRoutes)) {
                if (!route || !Array.isArray(times)) continue;
                const recent = times
                    .filter((time) => Number.isFinite(time) && time <= now && now - time < RETRY_WINDOW_MS)
                    .sort((left, right) => left - right)
                    .slice(-MAX_RELOADS_PER_WINDOW);
                if (recent.length) entries.push([route, recent]);
            }
        }
        entries.sort((left, right) => right[1][right[1].length - 1] - left[1][left[1].length - 1]);
        const routes = {};
        for (const [route, recent] of entries.slice(0, MAX_TRACKED_ROUTES)) {
            routes[route] = recent;
        }
        return routes;
    }

    function readAttemptState(routeKey, now) {
        try {
            const raw = window.sessionStorage?.getItem(STORAGE_KEY);
            if (!raw) return { ok: true, routes: {}, recent: [] };
            let parsed = null;
            try {
                parsed = JSON.parse(raw);
            } catch {
                parsed = null;
            }
            const routes = pruneRoutes(parsed?.routes, now);
            return { ok: true, routes, recent: routes[routeKey] || [] };
        } catch {
            return { ok: false, routes: {}, recent: [] };
        }
    }

    function recordAttempt(routeKey, now) {
        const state = readAttemptState(routeKey, now);
        if (!state.ok || state.recent.length >= MAX_RELOADS_PER_WINDOW) return false;
        const nextRoutes = pruneRoutes({ ...state.routes, [routeKey]: [...state.recent, now] }, now);
        try {
            window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, routes: nextRoutes }));
            return true;
        } catch {
            return false;
        }
    }

    function cancelPending() {
        if (!pending) return;
        window.clearTimeout(pending.timer);
        pending = null;
    }

    const stopIfContextLost = createContextLossGuard(() => {
        enabled = false;
        detach();
        unbindOptions?.();
    });

    function canReloadNow(routeKey) {
        return Boolean(
            enabled &&
            !suspended &&
            !reloaded &&
            routeKey &&
            document.visibilityState !== "hidden" &&
            navigator.onLine !== false &&
            !isRecordingActive()
        );
    }

    function executeReload(state) {
        if (pending !== state || stopIfContextLost()) return;
        pending = null;
        const routeKey = currentPlaybackRouteKey();
        if (routeKey !== state.routeKey || !canReloadNow(routeKey)) return;
        if (!findRecoverableErrorDialog()) return;
        if (!recordAttempt(routeKey, Date.now())) return;
        reloaded = true;
        location.reload();
    }

    function sync() {
        if (stopIfContextLost()) return;
        const routeKey = currentPlaybackRouteKey();
        if (routeKey !== lastRouteKey) {
            lastRouteKey = routeKey;
            reloaded = false;
            cancelPending();
        }
        // 숨긴 탭은 원래 재시도 대상이 아니다. 화면을 다시 볼 때 현재 상태부터 확인한다.
        if (enabled && !suspended && routeKey && document.visibilityState !== "hidden") observePlayer();
        else stopObserving();
        if (!canReloadNow(routeKey)) {
            cancelPending();
            return;
        }
        if (!findRecoverableErrorDialog()) {
            cancelPending();
            return;
        }
        const attempts = readAttemptState(routeKey, Date.now());
        if (!attempts.ok || attempts.recent.length >= MAX_RELOADS_PER_WINDOW) {
            cancelPending();
            return;
        }
        if (pending && pending.routeKey === routeKey) return;
        cancelPending();
        const state = { routeKey, timer: 0 };
        pending = state;
        state.timer = window.setTimeout(() => executeReload(state), RELOAD_DELAY_MS);
    }

    function isMutationRelevant(mutation) {
        const target = mutation.target;
        const element = target instanceof Element ? target : target?.parentElement;
        if (!element || element.closest(IGNORED_TREE_SELECTOR)) return false;
        if (mutation.type === "characterData") {
            return Boolean(element.closest(ERROR_DIALOG_SELECTOR));
        }
        if (mutation.type === "attributes") {
            return (
                element.matches(RELEVANT_SELECTOR) ||
                Boolean(element.closest(ERROR_DIALOG_SELECTOR)) ||
                (mutation.attributeName !== "class" && Boolean(element.querySelector(PLAYER_ERROR_SELECTOR))) ||
                Boolean(pending && element.querySelector(ERROR_DIALOG_SELECTOR))
            );
        }
        if (mutation.type === "childList") {
            if (element.matches(RELEVANT_SELECTOR) || element.closest(ERROR_DIALOG_SELECTOR)) return true;
            for (const node of mutation.addedNodes || []) {
                if (matchesOrContains(node, RELEVANT_SELECTOR)) return true;
            }
            for (const node of mutation.removedNodes || []) {
                if (matchesOrContains(node, RELEVANT_SELECTOR)) return true;
            }
        }
        return false;
    }

    function onVisibilityChange() {
        sync();
    }

    function onOnline() {
        sync();
    }

    function onPageHide() {
        suspended = true;
        stopObserving();
        cancelPending();
    }

    function onPageShow() {
        suspended = false;
        reloaded = false;
        sync();
    }

    function observePlayer() {
        if (observer) return;
        observer = createMutationObserverSync({
            feature: "재생 오류 복구",
            target: () => document.body,
            options: {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ["class", "style", "hidden", "aria-hidden", "aria-pressed"],
                characterData: true,
            },
            shouldSchedule: (mutations) => !stopIfContextLost() && mutations.some(isMutationRelevant),
            schedule: sync,
            onBodyReady: sync,
        });
    }

    function stopObserving() {
        observer?.disconnectAll();
        observer = null;
    }

    function attach() {
        if (removeRouteListener) return;
        removeRouteListener = startPageChangeDetection(sync);
        document.addEventListener("visibilitychange", onVisibilityChange);
        window.addEventListener("online", onOnline);
        window.addEventListener("pagehide", onPageHide);
        window.addEventListener("pageshow", onPageShow);
    }

    function detach() {
        stopObserving();
        removeRouteListener?.();
        removeRouteListener = null;
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("online", onOnline);
        window.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("pageshow", onPageShow);
        cancelPending();
    }

    root.playbackErrorReload = {
        STORAGE_KEY,
        RELOAD_DELAY_MS,
        RETRY_WINDOW_MS,
        MAX_RELOADS_PER_WINDOW,
    };

    unbindOptions = bindFeatureOptions((options) => {
        if (stopIfContextLost()) return;
        enabled = options?.playbackErrorReloadEnabled === true;
        if (enabled) attach();
        else detach();
        sync();
    });
})();
