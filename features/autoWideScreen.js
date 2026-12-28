/**
 * features/autoWideScreen.js — 라이브·다시보기 입장 시 자동 넓은 화면 전환 (isolated world).
 *
 * 최상위 프레임의 일반 라이브(/live/{channelId})와 다시보기(/video/{videoNo})에서 각각의 설정이 켜져 있을 때
 * 입장당 한 번 네이티브 넓은 화면(.pzp-pc__viewmode-button)을 활성화한다. 이미 넓은 화면이거나 사용자가
 * 시청 중 기본(좁은) 화면으로 되돌린 경우에는 다시 강제하지 않는다.
 */
(() => {
    "use strict";
    if (window.top !== window) return;

    const root = window.CheeseSpanner;
    if (!root?.utils || root.autoWideScreen) return;

    const {
        NATIVE_AD_MEDIA_SELECTOR,
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        createThrottledDomSync,
        getLiveChannelIdFromPath,
        getMainVideoElement,
        getPlayerRoot,
        getVodVideoNoFromPath,
        isExtensionPreviewVideo,
        isLiveAdBreakActive,
        isVideoInPictureInPicture,
        mutationMatchesSelector,
        onReady,
        playerMutations,
        startPageChangeDetection,
    } = root.utils;

    const VIEWMODE_BUTTON_SELECTOR = ".pzp-pc__viewmode-button";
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
    const WATCHED_MUTATION_SELECTOR = [".chzzk_player", ".pzp-pc", VIEWMODE_BUTTON_SELECTOR, "video", AD_SELECTOR].join(
        ", "
    );
    const MEDIA_LOAD_EVENTS = ["loadstart", "loadedmetadata", "loadeddata"];
    const MAX_CLICK_ATTEMPTS = 3;
    const VERIFY_RETRY_MS = 250;
    const NARROW_PLAYER_GIVE_UP_MS = 5000;

    let options = CheeseSpannerSettings.normalizeOptions();
    let optionsInitialized = false;
    let ready = false;
    let hidden = false;
    let disposed = false;

    let lastObservedRouteKey = "";
    let lastLiveOrVodRouteKey = "";
    let handledRouteKey = "";
    let attemptRouteKey = "";
    let attemptCount = 0;
    let verifyTimer = 0;
    let giveUpTimer = 0;
    let giveUpRouteKey = "";

    let routeCleanup = null;
    let watchingActive = false;
    let observer = null;

    const playerRouteOwners = new WeakMap();
    const schedule = createThrottledDomSync(sync, 60, "넓은 화면");
    const stopIfContextLost = createContextLossGuard(stop);

    function getTargetRoute(pathname = location.pathname) {
        if (/^\/live\/[^/?#]+\/?$/.test(pathname)) {
            const channelId = getLiveChannelIdFromPath(pathname);
            return channelId ? { kind: "live", key: `live:${channelId}` } : null;
        }
        if (/^\/video\/[1-9]\d{0,14}\/?$/.test(pathname)) {
            const videoNo = getVodVideoNoFromPath(pathname);
            return videoNo ? { kind: "vod", key: `vod:${videoNo}` } : null;
        }
        return null;
    }

    function anyEnabled(targetOptions = options) {
        return targetOptions.liveAutoWideScreenEnabled === true || targetOptions.vodAutoWideScreenEnabled === true;
    }

    function isEnabledForRoute(route, targetOptions = options) {
        if (!route) return false;
        return route.kind === "live"
            ? targetOptions.liveAutoWideScreenEnabled === true
            : targetOptions.vodAutoWideScreenEnabled === true;
    }

    function getMediaSource(video) {
        if (!(video instanceof HTMLVideoElement)) return "";
        return video.srcObject || video.currentSrc || video.getAttribute("src") || "";
    }

    function findPlayerVideo(player) {
        const videos = Array.from(player.querySelectorAll("video")).filter(
            (video) =>
                video.closest(".pzp-pc") === player &&
                !isExtensionPreviewVideo(video) &&
                !video.closest(EXCLUDED_CONTAINER_SELECTOR)
        );
        return videos[0] || null;
    }

    function snapshotExistingPlayers(ownerRouteKey) {
        if (!ownerRouteKey) return;
        for (const player of document.querySelectorAll(".pzp-pc")) {
            if (player.closest(EXCLUDED_CONTAINER_SELECTOR)) continue;
            const existing = playerRouteOwners.get(player);
            if (!existing || existing.routeKey === ownerRouteKey) {
                const video = findPlayerVideo(player);
                playerRouteOwners.set(player, {
                    routeKey: ownerRouteKey,
                    snapshotSrc: getMediaSource(video),
                    freshMediaLoaded: false,
                });
            }
        }
    }

    function isStaleOutgoingPlayer(player, video, routeKey) {
        const owner = playerRouteOwners.get(player);
        if (!owner || owner.routeKey === routeKey) return false;
        const currentSrc = getMediaSource(video);
        if (owner.freshMediaLoaded || (currentSrc && currentSrc !== owner.snapshotSrc)) {
            playerRouteOwners.set(player, {
                routeKey,
                snapshotSrc: currentSrc,
                freshMediaLoaded: false,
            });
            return false;
        }
        return true;
    }

    function resolveMainPlayerContext(route) {
        const hostSelector = route.kind === "live" ? ".chzzk_player.type_live" : ".chzzk_player.type_vod";
        const oppositeClass = route.kind === "live" ? "type_vod" : "type_live";
        const hosts = Array.from(document.querySelectorAll(hostSelector)).filter(
            (node) => !node.closest(EXCLUDED_CONTAINER_SELECTOR)
        );

        if (hosts.length === 1) {
            const chzzkPlayer = hosts[0];
            if (chzzkPlayer.matches(".pip_mode, .miniplayer, .scroll_pip")) return null;
            const player = Array.from(chzzkPlayer.querySelectorAll(".pzp-pc")).find(
                (node) => !node.closest(EXCLUDED_CONTAINER_SELECTOR)
            );
            if (!player) return null;
            const video = findPlayerVideo(player);
            if (!video) return null;
            return { chzzkPlayer, player, video };
        }

        const video = getMainVideoElement();
        if (!(video instanceof HTMLVideoElement) || !video.isConnected || video.closest(EXCLUDED_CONTAINER_SELECTOR)) {
            return null;
        }
        const player = getPlayerRoot(video);
        if (
            !(player instanceof HTMLElement) ||
            !player.contains(video) ||
            player.closest(EXCLUDED_CONTAINER_SELECTOR)
        ) {
            return null;
        }
        const chzzkPlayer = player.closest(".chzzk_player");
        if (chzzkPlayer) {
            if (chzzkPlayer.classList.contains(oppositeClass)) return null;
            if (chzzkPlayer.matches(".pip_mode, .miniplayer, .scroll_pip")) return null;
        }
        return { chzzkPlayer, player, video };
    }

    function findViewmodeButton(player) {
        const buttons = Array.from(player.querySelectorAll(VIEWMODE_BUTTON_SELECTOR)).filter(
            (node) => node.closest(".pzp-pc") === player
        );
        const button = buttons[0] || null;
        return button instanceof HTMLButtonElement ? button : null;
    }

    function isButtonAvailable(button, player) {
        if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") return false;
        for (let node = button; node && node instanceof Element; node = node.parentElement) {
            if (node.hidden) return false;
            const style = getComputedStyle(node);
            if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
                return false;
            }
            if (node === player) break;
        }
        return true;
    }

    function isWideScreenActive(chzzkPlayer, button) {
        if (chzzkPlayer) return chzzkPlayer.classList.contains("is_large");
        if (!button) return false;
        const label = button.getAttribute("aria-label") || "";
        return (
            button.hasAttribute("checked") ||
            button.checked === true ||
            button.classList.contains("pzp-button--clicked") ||
            button.getAttribute("aria-pressed") === "true" ||
            label === "좁은 화면" ||
            label === "기본 화면"
        );
    }

    function clearVerifyTimer() {
        if (verifyTimer) clearTimeout(verifyTimer);
        verifyTimer = 0;
    }

    function clearGiveUpTimer() {
        if (giveUpTimer) clearTimeout(giveUpTimer);
        giveUpTimer = 0;
        giveUpRouteKey = "";
    }

    function resetAttemptState() {
        attemptRouteKey = "";
        attemptCount = 0;
        clearVerifyTimer();
        clearGiveUpTimer();
    }

    function finishRoute(routeKey, player, video) {
        handledRouteKey = routeKey;
        lastLiveOrVodRouteKey = routeKey;
        if (player) {
            playerRouteOwners.set(player, {
                routeKey,
                snapshotSrc: getMediaSource(video),
                freshMediaLoaded: false,
            });
        }
        resetAttemptState();
        stopActiveWatch();
    }

    function onMediaLoad(event) {
        if (stopIfContextLost()) return;
        const video = event.target;
        if (!(video instanceof HTMLVideoElement)) return;
        const player = video.closest(".pzp-pc");
        const route = getTargetRoute();
        if (!player || !route) return;
        const owner = playerRouteOwners.get(player);
        if (owner && owner.routeKey !== route.key) {
            playerRouteOwners.set(player, {
                routeKey: route.key,
                snapshotSrc: getMediaSource(video),
                freshMediaLoaded: true,
            });
        }
        schedule();
    }

    function onVisibilityOrFullscreenChange() {
        if (stopIfContextLost() || hidden) return;
        schedule();
    }

    function startActiveWatch() {
        if (watchingActive || disposed) return;
        watchingActive = true;
        observer = createMutationObserverSync({
            feature: "넓은 화면",
            target: () => document.body,
            options: {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ["class", "style", "hidden", "disabled", "aria-disabled", "aria-label", "checked"],
            },
            onMutations(mutations) {
                if (stopIfContextLost()) return;
                if (!playerMutations(mutations).some((m) => mutationMatchesSelector(m, WATCHED_MUTATION_SELECTOR))) {
                    return;
                }
                schedule();
            },
            onBodyReady: () => schedule(),
        });
        for (const type of MEDIA_LOAD_EVENTS) document.addEventListener(type, onMediaLoad, true);
        document.addEventListener("playing", onVisibilityOrFullscreenChange, true);
        document.addEventListener("visibilitychange", onVisibilityOrFullscreenChange, true);
        document.addEventListener("fullscreenchange", onVisibilityOrFullscreenChange, true);
    }

    function stopActiveWatch() {
        schedule.cancel();
        clearVerifyTimer();
        clearGiveUpTimer();
        if (!watchingActive) return;
        watchingActive = false;
        observer?.disconnectAll();
        observer = null;
        for (const type of MEDIA_LOAD_EVENTS) document.removeEventListener(type, onMediaLoad, true);
        document.removeEventListener("playing", onVisibilityOrFullscreenChange, true);
        document.removeEventListener("visibilitychange", onVisibilityOrFullscreenChange, true);
        document.removeEventListener("fullscreenchange", onVisibilityOrFullscreenChange, true);
    }

    function armNarrowPlayerGiveUp(routeKey, player, video) {
        if (document.hidden) {
            clearGiveUpTimer();
            return;
        }
        if (giveUpTimer && giveUpRouteKey === routeKey) return;
        clearGiveUpTimer();
        giveUpRouteKey = routeKey;
        giveUpTimer = setTimeout(() => {
            giveUpTimer = 0;
            giveUpRouteKey = "";
            if (disposed || hidden || stopIfContextLost()) return;
            const currentRoute = getTargetRoute();
            if (!currentRoute || currentRoute.key !== routeKey || handledRouteKey === routeKey) return;
            finishRoute(routeKey, player, video);
        }, NARROW_PLAYER_GIVE_UP_MS);
    }

    function syncRouteTracking() {
        const route = getTargetRoute();
        const nextKey = route ? route.key : "";
        if (nextKey !== lastObservedRouteKey) {
            const previousPlaybackKey = lastObservedRouteKey || lastLiveOrVodRouteKey;
            if (previousPlaybackKey && previousPlaybackKey !== nextKey) {
                snapshotExistingPlayers(previousPlaybackKey);
            }
            lastObservedRouteKey = nextKey;
            if (nextKey) {
                lastLiveOrVodRouteKey = nextKey;
            } else {
                handledRouteKey = "";
            }
            if (attemptRouteKey && attemptRouteKey !== nextKey) {
                resetAttemptState();
            }
        }
        return route;
    }

    function sync() {
        if (disposed || hidden || stopIfContextLost()) return;
        const route = syncRouteTracking();
        if (!route || !isEnabledForRoute(route)) {
            resetAttemptState();
            stopActiveWatch();
            return;
        }
        if (handledRouteKey === route.key) {
            stopActiveWatch();
            return;
        }

        startActiveWatch();

        const context = resolveMainPlayerContext(route);
        if (!context) {
            clearGiveUpTimer();
            return;
        }
        const { chzzkPlayer, player, video } = context;
        if (isVideoInPictureInPicture(video) || isStaleOutgoingPlayer(player, video, route.key)) {
            clearGiveUpTimer();
            return;
        }
        if (route.kind === "live" && isLiveAdBreakActive()) {
            clearGiveUpTimer();
            return;
        }

        const button = findViewmodeButton(player);
        if (isWideScreenActive(chzzkPlayer, button)) {
            finishRoute(route.key, player, video);
            return;
        }

        if (document.fullscreenElement || player.classList.contains("pzp-pc--fullscreen")) {
            clearGiveUpTimer();
            return;
        }
        if (player.matches(".pzp-pc--beforeplay, .pzp-pc--ended, .pzp-pc--error")) {
            clearGiveUpTimer();
            return;
        }

        if (!isButtonAvailable(button, player)) {
            // Player is ready outside beforeplay/ads/fullscreen, so viewmode is hidden (e.g. narrow size).
            armNarrowPlayerGiveUp(route.key, player, video);
            return;
        }
        clearGiveUpTimer();

        if (verifyTimer) return;
        if (attemptRouteKey !== route.key) {
            attemptRouteKey = route.key;
            attemptCount = 0;
        }

        attemptCount += 1;
        button.click();

        if (isWideScreenActive(chzzkPlayer, button)) {
            finishRoute(route.key, player, video);
            return;
        }
        if (attemptCount >= MAX_CLICK_ATTEMPTS) {
            finishRoute(route.key, player, video);
            return;
        }

        verifyTimer = setTimeout(() => {
            verifyTimer = 0;
            sync();
        }, VERIFY_RETRY_MS);
    }

    function onRouteChange() {
        if (disposed || stopIfContextLost()) return;
        sync();
    }

    function onPageHide() {
        hidden = true;
        stopActiveWatch();
    }

    function onPageShow() {
        hidden = false;
        if (!disposed && ready && anyEnabled()) sync();
    }

    function installLifecycle() {
        if (routeCleanup) return;
        routeCleanup = startPageChangeDetection(onRouteChange);
        window.addEventListener("pagehide", onPageHide, true);
        window.addEventListener("pageshow", onPageShow, true);
    }

    function uninstallLifecycle() {
        stopActiveWatch();
        resetAttemptState();
        routeCleanup?.();
        routeCleanup = null;
        window.removeEventListener("pagehide", onPageHide, true);
        window.removeEventListener("pageshow", onPageShow, true);
    }

    function stop() {
        if (disposed) return;
        disposed = true;
        unbindOptions?.();
        uninstallLifecycle();
    }

    root.autoWideScreen = { stop };

    const unbindOptions = bindFeatureOptions((nextOptions) => {
        if (disposed) return;
        const prevOptions = options;
        const hadInitial = optionsInitialized;
        options = nextOptions;
        optionsInitialized = true;

        if (hadInitial) {
            const route = getTargetRoute();
            if (
                route &&
                !isEnabledForRoute(route, prevOptions) &&
                isEnabledForRoute(route, nextOptions) &&
                handledRouteKey === route.key
            ) {
                handledRouteKey = "";
            }
        }

        if (!anyEnabled(nextOptions)) {
            handledRouteKey = "";
            uninstallLifecycle();
            return;
        }
        if (ready) {
            installLifecycle();
            sync();
        }
    });

    onReady(() => {
        ready = true;
        if (!disposed && anyEnabled()) {
            installLifecycle();
            sync();
        }
    });
})();
