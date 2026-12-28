/**
 * content.js — isolated world 공용 유틸 모음 (window.CheeseSpanner.utils)
 *
 * 실행 컨텍스트: isolated world. shared/settings.js, shared/data.js 다음이자 모든 features/* 이전에 로드된다.
 * 하는 일: feature들이 공유하는 DOM·라우트·옵저버 유틸을 window.CheeseSpanner.utils에 등록한다.
 *   - 라우트 감지: routeBridgePage.js(MAIN world)가 쏘는 "cheese-spanner:routechange"와 popstate/click 등을 모아
 *     "cheese-spanner:routechange:detected"로 feature들에 재배포한다 (startPageChangeDetection).
 *   - getMainVideoElement: 확장이 만든 미리보기 video(data-bcfp-* 계열)와 네이티브 광고 영상
 *     (NATIVE_AD_MEDIA_SELECTOR)을 제외하고 가장 큰 가시 video를 고른다.
 *   - isNativeAdBreakActive: 라이브 프리롤 wrapper 마운트·미드롤 wrapper 표시·다시보기 pzp-pc--adbreak 중이면 참
 *     (재생 단축키와 볼륨 휠 통과 기준). isLiveAdBreakActive는 그중 라이브 wrapper 두 경우(화면 단축키 F/T 기준).
 *   - getVideoViewportRect/setVideoViewportTransform: 확장 확대 변환을 기록·해제하고 컨트롤용 표시 영역을 구한다.
 *   - createMutationObserverSync: 대상 노드 대기(startBodyWatch)와 분리 후 재연결 감시가 붙은 옵저버 팩토리.
 *   - bindFeatureOptions: 옵션 최초 로드 + 변경 구독을 한 번에 거는 헬퍼.
 * 의존: CheeseSpannerSettings(shared/settings.js). shared/data.js가 먼저 등록한 utils는 스프레드로 보존·재사용한다.
 * 통신: window 이벤트 "cheese-spanner:routechange"(수신, MAIN world발) → "cheese-spanner:routechange:detected"(발신).
 * 구조: 문자열·가시성 판별 유틸 → 플레이어/편집 대상 판별(getPlayerRoot 등) → 라우트 감지 설치/해제 →
 *   injectStyleOnce → 라우트 판별(isLiveRoute/isVodRoute 등) → createMutationObserverSync →
 *   bindFeatureOptions → root.utils 병합 등록.
 */
(() => {
    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    const existingUtils = root.utils || {};
    const channelVideoPages = existingUtils.createChannelVideoPages?.();
    const PAGE_ROUTE_CHANGE_EVENT = "cheese-spanner:routechange";
    const FEATURE_ROUTE_CHANGE_EVENT = "cheese-spanner:routechange:detected";
    const EXTENSION_PREVIEW_VIDEO_SELECTOR =
        "[data-bcfp-player-mount], .bcfp-player, [data-bcfp-tooltip], [data-bcmv-video]";
    const COMMENT_PHOTO_VIEWER_SELECTOR =
        "dialog.bcvc-photo-viewer[open], .yarl__portal[role='dialog'][aria-label='Lightbox']";
    // Capture listeners may see either the shadow host or the control at the start of the composed path.
    const MONITOR_SELECTOR = "#cheese-spanner-resource-monitor, [data-bcrm-panel]";
    const PLAYER_SHORTCUT_PANEL_SELECTOR =
        "#cheese-spanner-stream-info, " + MONITOR_SELECTOR + ", " + COMMENT_PHOTO_VIEWER_SELECTOR;
    const SPACE_CONSUMER_SELECTOR =
        "button, input, textarea, select, summary, a[href], [contenteditable]:not([contenteditable='false']), " +
        "[role='button'], [role='link'], [role='checkbox'], [role='menuitem'], [role='menuitemcheckbox'], [role='menuitemradio'], [role='option'], " +
        "[role='radio'], [role='slider'], [role='switch'], [role='tab'], [role='textbox'], " +
        "[role='combobox'], [role='searchbox'], [role='spinbutton'], [role='treeitem'], " +
        MONITOR_SELECTOR +
        ", " +
        COMMENT_PHOTO_VIEWER_SELECTOR;
    const ROUTE_CHECK_DELAYS_MS = [0, 80, 250, 800];
    const RECONNECT_CHECK_THROTTLE_MS = 160;
    // A virtual row can acquire another message without changing its text or replacing any child.
    const CHAT_ROW_REUSE_ATTRIBUTES = Object.freeze([
        "data-chat-id",
        "data-message-id",
        "data-id",
        "data-key",
        "data-index",
        "data-position",
        "data-virtual-key",
        "data-virtual-index",
        "data-virtual-position",
        "data-row-key",
        "data-row-index",
        "data-row-position",
        "data-item-key",
        "data-item-index",
        "data-item-position",
        "data-list-key",
        "data-list-index",
        "data-list-position",
        "aria-posinset",
    ]);
    const videoViewportTransforms = new WeakMap();
    let routeDetectionUsers = 0;
    let routeDetectionInstalled = false;
    let routeDetectionLastHref = location.href;

    function onReady(fn) {
        if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", fn, { once: true });
            return;
        }
        fn();
    }

    const normSpace =
        existingUtils.compactSpaces ||
        ((value) =>
            String(value || "")
                .replace(/\s+/g, " ")
                .trim());

    const normalizeCompact =
        existingUtils.normalizeCompact ||
        ((value) =>
            String(value || "")
                .toLowerCase()
                .replace(/\s+/g, ""));

    let hlsLoading = null;
    function loadPackagedHls() {
        if (window.Hls) return Promise.resolve(window.Hls);
        if (!hlsLoading) {
            hlsLoading = root.utils
                .runtimeSendMessage({ type: "cheese-spanner:load-hls" })
                .then((result) => (result?.ok ? window.Hls : null))
                .catch(() => null)
                .finally(() => {
                    hlsLoading = null;
                });
        }
        return hlsLoading;
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // Inspect native hiding attributes, including a hide/reveal within one observer batch.
    // Extension concealment markers and arbitrary class changes are not display cycles.
    function hasNativeHideMutation(mutations, element) {
        let oldStyle;
        const hides = (style) =>
            style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse";
        return mutations.some(({ type, target, attributeName, oldValue }) => {
            if (type !== "attributes" || !(target instanceof HTMLElement) || !target.contains(element)) return false;
            if (attributeName === "hidden") return oldValue !== null || target.hasAttribute("hidden");
            if (attributeName === "aria-hidden")
                return oldValue === "true" || target.getAttribute("aria-hidden") === "true";
            if (attributeName !== "style") return false;
            if (hides(target.style)) return true;
            oldStyle ||= document.createElement("span").style;
            oldStyle.cssText = oldValue || "";
            return hides(oldStyle);
        });
    }

    // Owned visual zoom changes the media rect, but controls stay in its original viewport.
    function setVideoViewportTransform(video, transform) {
        if (!transform) {
            videoViewportTransforms.delete(video);
            return;
        }
        const { scale, x, y } = transform;
        if (![scale, x, y].every(Number.isFinite) || scale <= 0) return;
        videoViewportTransforms.set(video, { scale, x, y });
    }

    function getVideoViewportRect(video) {
        const rect = video.getBoundingClientRect();
        const transform = videoViewportTransforms.get(video);
        if (!transform) return rect;
        const left = rect.left - transform.x;
        const top = rect.top - transform.y;
        const width = rect.width / transform.scale;
        const height = rect.height / transform.scale;
        return { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
    }

    function isVisible(el) {
        if (!(el instanceof HTMLElement)) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
    }

    function getVisibleArea(el) {
        if (!(el instanceof HTMLElement) || !el.isConnected) return 0;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return 0;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return 0;
        return rect.width * rect.height;
    }

    // Keep the normal alignment until clamping the panel to the viewport would cover its toggle.
    function positionAnchoredPanel(
        panel,
        anchor,
        { minLeft, maxRight, minTop, maxBottom, fallbackWidth, alignRight = false }
    ) {
        const gap = 6;
        const rect = panel.getBoundingClientRect();
        const width = rect.width || fallbackWidth;
        // Recover the unshortened height after a previous placement limited the scrolling panel.
        const naturalHeight = panel.style.maxHeight
            ? Math.min(360, Math.max(rect.height, panel.scrollHeight + rect.height - panel.clientHeight))
            : rect.height;
        const height = Math.min(naturalHeight, Math.max(0, maxBottom - minTop));
        const preferredLeft = alignRight ? anchor.right - width : anchor.left;
        let left = Math.max(minLeft, Math.min(preferredLeft, maxRight - width));
        let top = Math.max(minTop, Math.min(anchor.bottom + gap, maxBottom - height));
        let maxHeight = height < naturalHeight ? `${height}px` : "";
        if (top < anchor.bottom && top + height > anchor.top && left < anchor.right && left + width > anchor.left) {
            const before = anchor.left - gap - width;
            const after = anchor.right + gap;
            if (before >= minLeft && (alignRight || after + width > maxRight)) left = before;
            else if (after + width <= maxRight) left = after;
            else {
                const above = anchor.top - gap - minTop;
                const below = maxBottom - anchor.bottom - gap;
                if (above >= below) top = Math.max(minTop, anchor.top - gap - height);
                else top = anchor.bottom + gap;
                if (height > Math.max(above, below)) maxHeight = `${Math.max(0, above, below)}px`;
            }
        }
        if (panel.style.maxHeight !== maxHeight) panel.style.maxHeight = maxHeight;
        return { left, top };
    }

    function pickLargestVisible(nodes) {
        let best = null;
        let bestArea = -1;
        for (const el of nodes || []) {
            if (!isVisible(el)) continue;
            const rect = el.getBoundingClientRect();
            const area = Math.max(0, rect.width) * Math.max(0, rect.height);
            if (area > bestArea) {
                best = el;
                bestArea = area;
            }
        }
        return best || null;
    }

    function elementOrHostMatches(node, selector) {
        let current = node;
        while (current) {
            if (current instanceof Element && current.matches(selector)) return true;
            if (current.parentElement) {
                current = current.parentElement;
                continue;
            }

            const rootNode = current.getRootNode?.();
            if (
                typeof ShadowRoot !== "undefined" &&
                rootNode instanceof ShadowRoot &&
                rootNode.host &&
                rootNode.host !== current
            ) {
                current = rootNode.host;
                continue;
            }

            break;
        }
        return false;
    }

    function isExtensionPreviewVideo(video) {
        return video instanceof HTMLVideoElement && elementOrHostMatches(video, EXTENSION_PREVIEW_VIDEO_SELECTOR);
    }

    function isVodMultiviewInput(event) {
        return elementOrHostMatches(event.composedPath?.()[0] || event.target, "[data-bcvm]");
    }

    // 2026-11-05 공개 번들 기준: 라이브 프리롤은 #preAdPlayerWrapper 안에 IMA contentVideo(#preAdContentPlayer)와
    // 광고 컨테이너를 두고, 미드롤은 #live_player_layout 바깥 형제인 #midAdPlayerWrapper에 #midPlayer를 둔다.
    // 광고 영상과 광고용 contentVideo 더미는 본영상 후보가 아니다. autoQualityPage.js(MAIN)에 같은 리터럴 사본이 있다.
    const NATIVE_AD_MEDIA_SELECTOR =
        '[data-role="imaAdContainerEl"], [data-role="gvAdContainerEl"], #preAdPlayerWrapper, #midAdPlayerWrapper';

    function getMainVideoElement() {
        const videos = Array.from(document.querySelectorAll("video")).filter(
            (video) => !isExtensionPreviewVideo(video) && !elementOrHostMatches(video, NATIVE_AD_MEDIA_SELECTOR)
        );
        return pickLargestVisible(videos) || videos[0] || null;
    }

    // Check the media already owned by the caller; browse pages can have larger preview videos.
    function isVideoInPictureInPicture(video) {
        return Boolean(
            video?.isConnected &&
            (document.pictureInPictureElement === video || video.closest(".chzzk_player.pip_mode"))
        );
    }

    // 광고 구간 신호(2026-11-05 공개 번들 기준): 라이브 프리롤 wrapper는 광고 동안만 마운트되고, 미드롤 wrapper는
    // 남아 있으면서 표시 여부(display)로 광고 구간을 나타낸다. 다시보기는 IMA·GV 광고 동안 본영상 pzp 루트에
    // pzp-pc--adbreak가 붙는다. 이 구간에는 화면의 영상이 광고라 재생·화면 단축키와 볼륨 휠을 소비하지 않고 넘긴다.
    // 라이브 광고는 본영상 플레이어 바깥 wrapper에서 재생되고(미드롤 동안 본영상은 미니플레이어), 다시보기 광고는
    // 플레이어 안에서 재생된다. 본영상 플레이어 버튼을 누르는 단축키는 라이브 광고 구간만 넘긴다.
    function isLiveAdBreakActive() {
        if (document.getElementById("preAdPlayerWrapper")) return true;
        const mid = document.getElementById("midAdPlayerWrapper");
        return mid instanceof HTMLElement && getComputedStyle(mid).display !== "none";
    }

    function isNativeAdBreakActive() {
        if (isLiveAdBreakActive()) return true;
        const root = getMainVideoElement()?.closest(".pzp-pc");
        return Boolean(root && (root.matches(".pzp-pc--adbreak") || root.querySelector(".pzp-pc--adbreak")));
    }

    function isSpaceConsumerTarget(target) {
        return target instanceof Element && Boolean(target.closest(SPACE_CONSUMER_SELECTOR));
    }

    function isEditableTarget(target) {
        if (!target) return false;
        if (target.isContentEditable) return true;
        if (typeof target.closest === "function") {
            return !!target.closest("input, textarea, select, [contenteditable='true'], [role='separator']");
        }
        return false;
    }

    // A new URL on the same player can be a reconnect of the previous broadcast.
    // Allow a reused video to switch routes after its native player changes, or when
    // the feature has already verified the current source on the destination route.
    function createMediaRouteGuard() {
        const owners = new WeakMap();
        return (video, player, route, verifiedSource = false) => {
            if (!player || !route) return false;
            const previous = owners.get(video);
            if (previous?.player === player && previous.route !== route && !verifiedSource) return false;
            owners.set(video, { player, route });
            return true;
        };
    }

    function getPlayerRoot(video) {
        let node = video?.closest?.("[class*='pzp']") || null;
        while (node) {
            const parent = node.parentElement?.closest?.("[class*='pzp']");
            if (!parent) break;
            node = parent;
        }
        if (node instanceof HTMLElement) return node;
        const fallback = document.querySelector(".pzp-pc, [class*='pzp-pc']");
        return fallback instanceof HTMLElement ? fallback : null;
    }

    function elementMatchesOrContains(node, selector) {
        if (!(node instanceof Element)) return false;
        return node.matches(selector) || Boolean(node.querySelector(selector));
    }

    // 추가·제거된 노드는 콜백 시점에 다른 부모로 이동했을 수 있다. 변경이 일어난
    // 부모를 기준으로 거르고, 한 배치에서 연속으로 같은 목록을 변경할 때만 판정을 공유한다.
    function outsideRegions(mutations, selector) {
        let previous;
        let excluded = false;
        return mutations.filter((mutation) => {
            const target = mutation.target instanceof Element ? mutation.target : mutation.target?.parentElement;
            if (target !== previous) {
                previous = target;
                excluded = Boolean(target?.closest(selector));
            }
            return !excluded;
        });
    }

    function playerMutations(mutations) {
        return outsideRegions(mutations, "#aside-chatting, #vod-aside, #sidebar");
    }

    // 안내창이 메시지 목록과 같은 패널 안에 나타나는 경우는 계속 관찰한다.
    function outsideMessageLogs(mutations) {
        return outsideRegions(mutations, '#aside-chatting [role="log"], #vod-aside [role="log"]');
    }

    function mutationMatchesSelector(mutation, selector) {
        if (mutation.type === "attributes") {
            return elementMatchesOrContains(mutation.target, selector);
        }
        if (mutation.type !== "childList") return false;
        for (const node of mutation.addedNodes || []) {
            if (elementMatchesOrContains(node, selector)) return true;
        }
        for (const node of mutation.removedNodes || []) {
            if (elementMatchesOrContains(node, selector)) return true;
        }
        return false;
    }

    function createThrottledDomSync(run, throttleMs = 160, feature) {
        let scheduled = false;
        let lastRunAt = 0;
        let timer = 0;
        let frame = 0;
        let generation = 0;
        function scheduleDomSync() {
            if (scheduled) return;

            const elapsed = performance.now() - lastRunAt;
            const delay = Math.max(0, throttleMs - elapsed);
            scheduled = true;
            const currentGeneration = generation;

            const queue = () => {
                if (currentGeneration !== generation) return;
                timer = 0;
                frame = requestAnimationFrame(() => {
                    if (currentGeneration !== generation) return;
                    frame = 0;
                    scheduled = false;
                    lastRunAt = performance.now();
                    const finish = feature && root.resourceMetrics?.task(feature);
                    try {
                        run();
                    } finally {
                        finish?.();
                    }
                });
            };

            if (delay > 0) {
                timer = window.setTimeout(queue, delay);
                return;
            }

            queue();
        }
        scheduleDomSync.cancel = () => {
            generation++;
            if (timer) window.clearTimeout(timer);
            if (frame) window.cancelAnimationFrame(frame);
            timer = 0;
            frame = 0;
            scheduled = false;
        };
        return scheduleDomSync;
    }

    function publishRouteChange(source = "fallback") {
        const href = location.href;
        if (href === routeDetectionLastHref) return false;
        routeDetectionLastHref = href;
        channelVideoPages?.clear();
        window.dispatchEvent(
            new CustomEvent(FEATURE_ROUTE_CHANGE_EVENT, {
                detail: { href, source },
            })
        );
        return true;
    }

    function scheduleRouteChecks(source = "scheduled") {
        for (const delay of ROUTE_CHECK_DELAYS_MS) {
            window.setTimeout(() => publishRouteChange(source), delay);
        }
    }

    function onPageRouteChange(event) {
        publishRouteChange(event?.detail?.source || "page-bridge");
    }

    function onRoutePageshow() {
        scheduleRouteChecks("pageshow");
    }

    function onRouteClick() {
        scheduleRouteChecks("click");
    }

    function installRouteDetection() {
        if (routeDetectionInstalled) return;
        routeDetectionInstalled = true;
        routeDetectionLastHref = location.href;
        window.addEventListener(PAGE_ROUTE_CHANGE_EVENT, onPageRouteChange, true);
        window.addEventListener("popstate", onPageRouteChange, true);
        window.addEventListener("hashchange", onPageRouteChange, true);
        if (channelVideoPages) window.addEventListener("pagehide", channelVideoPages.clear, true);
        window.addEventListener("pageshow", onRoutePageshow, true);
        document.addEventListener("click", onRouteClick, true);
    }

    function uninstallRouteDetection() {
        if (!routeDetectionInstalled) return;
        routeDetectionInstalled = false;
        window.removeEventListener(PAGE_ROUTE_CHANGE_EVENT, onPageRouteChange, true);
        window.removeEventListener("popstate", onPageRouteChange, true);
        window.removeEventListener("hashchange", onPageRouteChange, true);
        if (channelVideoPages) {
            window.removeEventListener("pagehide", channelVideoPages.clear, true);
            channelVideoPages.clear();
        }
        window.removeEventListener("pageshow", onRoutePageshow, true);
        document.removeEventListener("click", onRouteClick, true);
    }

    // Feature runtimes stay installed while enabled; route-specific handlers decide mount/unmount/no-op.
    function startPageChangeDetection(handlePageChange) {
        if (typeof handlePageChange !== "function") return () => {};
        routeDetectionUsers += 1;
        installRouteDetection();
        window.addEventListener(FEATURE_ROUTE_CHANGE_EVENT, handlePageChange, true);
        return () => {
            window.removeEventListener(FEATURE_ROUTE_CHANGE_EVENT, handlePageChange, true);
            routeDetectionUsers = Math.max(0, routeDetectionUsers - 1);
            if (routeDetectionUsers === 0) uninstallRouteDetection();
        };
    }

    function injectStyleOnce(id, cssText) {
        if (document.getElementById(id)) return null;
        const style = document.createElement("style");
        style.id = id;
        style.textContent = cssText;
        document.documentElement.appendChild(style);
        return style;
    }

    const isLastPage =
        existingUtils.isLastPage ||
        ((json, rows, pageSize) => {
            const content = json?.content ?? json;
            if (!content) return true;
            if (typeof content.totalPages === "number" && typeof content.page?.number === "number") {
                return content.page.number >= content.totalPages - 1;
            }
            if (typeof content.last === "boolean") return content.last;
            return rows.length < pageSize;
        });

    function isPlaybackRoute(pathname = location.pathname) {
        return /^\/(?:live|video)(?:\/|$)/.test(pathname);
    }

    function isLiveRoute(pathname = location.pathname) {
        return /^\/live(?:\/|$)/.test(pathname);
    }

    function getLiveChannelIdFromPath(pathname = location.pathname) {
        const match = pathname.match(/^\/live\/([^/?#]+)/);
        if (!match) return "";
        try {
            const channelId = decodeURIComponent(match[1]);
            return /^[\p{L}\p{N}_-]{1,100}$/u.test(channelId) ? channelId : "";
        } catch (_) {
            return "";
        }
    }

    function isVodRoute(pathname = location.pathname) {
        return /^\/video(?:\/|$)/.test(pathname);
    }

    function getVodVideoNoFromPath(pathname = location.pathname) {
        const match = pathname.match(/^\/video\/([1-9]\d{0,14})(?:[/?#]|$)/);
        return match ? match[1] : "";
    }

    function setLoadingReason(reasons, on, reason, sync) {
        if (on) reasons.add(reason);
        else reasons.delete(reason);
        sync?.();
    }

    function createMutationObserverSync({
        feature,
        target = () => document.body,
        options = { childList: true, subtree: true },
        onMutations,
        shouldIgnoreMutations,
        shouldSchedule,
        schedule,
        onObserved,
        onTargetLost,
        onBodyReady,
        isCurrentTarget,
        targetAttributeFilter,
    } = {}) {
        let bodyObserver = null;
        let reconnectObserver = null;
        let reconnectTimer = 0;
        let observedNode = null;
        let disconnectedAll = false;
        const selector = typeof target === "string" ? target : null;
        // 선택자로 지정한 단일 영역은 역할이 바뀌거나 분리되기 전까지 현재 노드에서만 확인해요.
        // 채팅이 추가될 때마다 문서 조회나 재연결 타이머를 예약하지 않아요.
        const matchesTarget = () => observedNode?.isConnected && (!selector || observedNode.matches(selector));
        const observer = new MutationObserver((mutations) => {
            if (disconnectedAll || (selector && !matchesTarget())) return;
            const finish = feature && root.resourceMetrics?.task(feature, mutations.length);
            try {
                onMutations?.(mutations, observedNode);
                // 기능 콜백이 확장 연결 해제를 감지해 같은 호출 안에서 감시를 종료할 수 있다.
                if (disconnectedAll || !schedule) return;
                if (shouldIgnoreMutations?.(mutations) || disconnectedAll) return;
                if (shouldSchedule && !shouldSchedule(mutations)) return;
                if (!disconnectedAll) schedule();
            } finally {
                finish?.();
            }
        });
        const disconnectObserver = observer.disconnect.bind(observer);

        const stopReconnectWatch = () => {
            if (reconnectTimer) window.clearTimeout(reconnectTimer);
            reconnectTimer = 0;
            if (reconnectObserver) {
                reconnectObserver.disconnect();
                reconnectObserver = null;
            }
        };

        observer.disconnect = () => {
            disconnectObserver();
            observedNode = null;
            stopReconnectWatch();
            if (bodyObserver) {
                bodyObserver.disconnect();
                bodyObserver = null;
            }
        };
        observer.disconnectAll = () => {
            disconnectedAll = true;
            observer.disconnect();
        };

        const resolveTarget = () => {
            if (selector) return document.querySelector(selector);
            return typeof target === "function" ? target() : target;
        };
        const resolveOptions = () => (typeof options === "function" ? options() : options);

        const shouldWatchForReconnect = (node) =>
            (selector || typeof target === "function") && node !== document.body && node !== document.documentElement;

        // A caller may also reject a still-connected node that lost ownership.
        const checkReconnect = () => {
            reconnectTimer = 0;
            if (disconnectedAll || !observedNode) return;
            if (isCurrentTarget ? isCurrentTarget(observedNode) : matchesTarget()) return;
            if (disconnectedAll) return;
            disconnectObserver();
            const previous = observedNode;
            observedNode = null;
            stopReconnectWatch();
            onTargetLost?.(previous);
            if (disconnectedAll) return;
            const readyTarget = resolveTarget();
            if (readyTarget) {
                observeTarget(readyTarget, readyTarget !== previous);
                return;
            }
            // 새 대상을 아직 못 찾으면 대상 대기 폴백으로 되돌아간다.
            startBodyWatch();
        };
        const scheduleReconnectCheck = () => {
            if (reconnectTimer || disconnectedAll) return;
            // Clear a lost role before the same element can reappear with different content.
            if (selector) {
                checkReconnect();
                return;
            }
            if (!isCurrentTarget && observedNode?.isConnected) return;
            // A hidden tab may pause rAF. Defer the more expensive function-based discovery.
            reconnectTimer = window.setTimeout(checkReconnect, RECONNECT_CHECK_THROTTLE_MS);
        };

        const startReconnectWatch = () => {
            if (reconnectObserver) return;
            reconnectObserver = new MutationObserver(scheduleReconnectCheck);
            reconnectObserver.observe(document.documentElement, targetWatchOptions);
        };

        const targetWatchOptions = { childList: true, subtree: true };
        if (targetAttributeFilter?.length) targetWatchOptions.attributeFilter = targetAttributeFilter;

        const observeTarget = (node, notifyReady = false) => {
            if (disconnectedAll) return;
            const config = resolveOptions();
            if (disconnectedAll) return;
            observedNode = node;
            observer.observe(node, config);
            onObserved?.(observer, node);
            if (disconnectedAll) return;
            if (shouldWatchForReconnect(node)) startReconnectWatch();
            if (notifyReady) onBodyReady?.(observer, node);
        };

        const startBodyWatch = () => {
            if (bodyObserver || disconnectedAll) return;
            bodyObserver = new MutationObserver(() => {
                if (disconnectedAll) return;
                const readyTarget = resolveTarget();
                if (!readyTarget || !bodyObserver) return;
                bodyObserver.disconnect();
                bodyObserver = null;
                observeTarget(readyTarget, true);
            });
            bodyObserver.observe(document.documentElement, targetWatchOptions);
        };

        const initialTarget = resolveTarget();
        if (initialTarget) {
            observeTarget(initialTarget);
            return observer;
        }

        startBodyWatch();
        return observer;
    }

    // 2026-09-06 CHZZK player-vendor CSS: native .pzp-button__tooltip.
    // Low-specificity defaults also work before the native stylesheet is available.
    function createPlayerTooltip(label = "") {
        injectStyleOnce(
            "cheese-spanner-player-tooltip-style",
            `
:where(.cheese-spanner-player-tooltip){position:absolute;top:-40px;left:50%;transform:translateX(-50%);margin:0;padding:6px 12px;border:0;border-radius:14px;background:rgba(0,0,0,.6);color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Segoe UI","Malgun Gothic","맑은 고딕",helvetica,Roboto,Arial,sans-serif;font-size:13px;font-weight:400;line-height:normal;letter-spacing:normal;text-align:center;white-space:nowrap;visibility:hidden;-webkit-font-smoothing:antialiased}
.cheese-spanner-player-tooltip{pointer-events:none;z-index:2147483647;font-weight:400}
[data-bc-player-tooltip]:not(:disabled):hover > .cheese-spanner-player-tooltip,
[data-bc-player-tooltip]:not(:disabled):focus-visible > .cheese-spanner-player-tooltip{visibility:visible}
[data-bc-player-tooltip]:disabled > .cheese-spanner-player-tooltip{visibility:hidden!important}
`
        );
        const tooltip = document.createElement("span");
        tooltip.className = "pzp-button__tooltip pzp-button__tooltip--top cheese-spanner-player-tooltip";
        tooltip.setAttribute("aria-hidden", "true");
        tooltip.textContent = label;
        return tooltip;
    }

    // Native bars and menus can be cloned with extension markup but without its listeners.
    // Pass an ID when remounting, or the live node to keep when it may already be in this bar.
    function removeClonedPlayerControls(container, ...controls) {
        for (const child of Array.from(container.children)) {
            if (!child.id) continue;
            if (controls.some((control) => control !== child && (control.id ?? control) === child.id)) child.remove();
        }
    }

    function syncPlayerButtonTooltip(button, label) {
        if (!button.hasAttribute("data-bc-player-tooltip")) button.setAttribute("data-bc-player-tooltip", "");
        let tooltip = button.querySelector(":scope > .cheese-spanner-player-tooltip");
        if (!tooltip) {
            tooltip = createPlayerTooltip(label);
            button.appendChild(tooltip);
        } else if (tooltip.textContent !== label) tooltip.textContent = label;
        button.removeAttribute("title");
    }

    // 한 기능이 연결 해제를 먼저 확인하면, 숨김 상태라 더 이상 깨어나지 않는 기능도
    // 함께 정리한다. 페이지 이벤트와 분리하고 워커 재시작 때 유지되는 확장 ID만 확인한다.
    let extensionContext = null;
    function createContextLossGuard(cleanup) {
        const runtimeId = globalThis.chrome?.runtime?.id;
        if (!runtimeId) return () => extensionContext?.lost === true;
        if (!extensionContext || extensionContext.lost || extensionContext.id !== runtimeId)
            extensionContext = { id: runtimeId, lost: false, listeners: new window.EventTarget() };
        const context = extensionContext;
        context.listeners.addEventListener("lost", () => cleanup(), { once: true });
        return () => {
            if (context.lost) return true;
            if (globalThis.chrome?.runtime?.id === runtimeId) return false;
            context.lost = true;
            context.listeners.dispatchEvent(new window.Event("lost"));
            return true;
        };
    }

    function bindFeatureOptions(applyOptions) {
        // 최초 읽기 대기열에 남은 콜백도 구독 해제 뒤에는 실행하지 않는다.
        let active = true;
        const deliver = (options) => (active ? applyOptions(options) : undefined);
        CheeseSpannerSettings.getOptions(deliver);
        const unsubscribe = CheeseSpannerSettings.addOptionsChangeListener(deliver);
        return () => {
            if (!active) return;
            active = false;
            unsubscribe?.();
        };
    }

    root.utils = {
        ...(root.utils || {}),
        channelVideoPages,
        onReady,
        hasNativeHideMutation,
        loadPackagedHls,
        normSpace,
        normalizeCompact,
        sleep,
        isVisible,
        getVisibleArea,
        positionAnchoredPanel,
        pickLargestVisible,
        getMainVideoElement,
        isVideoInPictureInPicture,
        NATIVE_AD_MEDIA_SELECTOR,
        isNativeAdBreakActive,
        isLiveAdBreakActive,
        getVideoViewportRect,
        setVideoViewportTransform,
        isExtensionPreviewVideo,
        isVodMultiviewInput,
        isEditableTarget,
        isSpaceConsumerTarget,
        COMMENT_PHOTO_VIEWER_SELECTOR,
        PLAYER_SHORTCUT_PANEL_SELECTOR,
        getPlayerRoot,
        createMediaRouteGuard,
        elementMatchesOrContains,
        mutationMatchesSelector,
        playerMutations,
        outsideMessageLogs,
        createThrottledDomSync,
        startPageChangeDetection,
        injectStyleOnce,
        createPlayerTooltip,
        removeClonedPlayerControls,
        syncPlayerButtonTooltip,
        isLastPage,
        getLiveChannelIdFromPath,
        isLiveRoute,
        isPlaybackRoute,
        isVodRoute,
        getVodVideoNoFromPath,
        setLoadingReason,
        CHAT_ROW_REUSE_ATTRIBUTES,
        createMutationObserverSync,
        createContextLossGuard,
        bindFeatureOptions,
    };
})();
