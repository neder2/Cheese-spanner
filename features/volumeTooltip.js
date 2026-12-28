/**
 * features/volumeTooltip.js — 볼륨 컨트롤 주변 hover 시 설정된 볼륨(%)을 보여주는 툴팁 + 오디오 컴프레서 버튼.
 *
 * 실행 컨텍스트: isolated world(확장 컨텍스트).
 * 동작 위치: 메인 볼륨 컨트롤의 좌우 범위와 볼륨 바 상하 8px. 표시 중심은 볼륨 바 시작점에서 오른쪽 40px 위에 고정.
 * 하는 일: 이 파일은 서로 독립된 두 개의 IIFE로 구성된다.
 *   (1) 볼륨 툴팁 — 공용 판정으로 메인 소속을 확인한 볼륨 컨트롤 주변 hover 시 #cheese-spanner-volume-tooltip 요소를
 *       표시하고, video의 volumechange 이벤트를 구독해 텍스트를 갱신한다. 전체화면 시 fullscreenElement로 이동.
 *   (2) 오디오 컴프레서(cheese-knife 기반, 출처 주석은 코드 내 유지)와 메인 영상 휠 증폭.
 *       같은 미디어 소스에서 압축, 100% 초과 증폭과 피크 제한, 우회 출력 중 하나를 사용한다. MutationObserver와
 *       startPageChangeDetection으로 플레이어 재마운트에 맞춰 버튼과 그래프 상태를 재동기화하며,
 *       버튼 오른쪽 볼륨바로 압축 후 출력 크기를 조절하며, 첫 재생 화면 진입 때 background에서 선택을 복원한다.
 *       홈·목록에서는 탭 선택을 미리 확정하지 않고 현재 탭의 명시 조작과 출력 볼륨을 저장한다.
 * 의존: 전역 CheeseSpannerSettings.normalizeOptions, CheeseSpanner.utils(bindFeatureOptions, injectStyleOnce,
 *   getMainVideoElement, getVideoViewportRect, createMutationObserverSync, createThrottledDomSync, isPlaybackRoute, isVisible,
 *   mutationMatchesSelector, onReady, startPageChangeDetection, runtimeSendMessage, shared/uiTheme.js의 ensureUiTheme),
 *   브라우저 Web Audio API(AudioContext).
 * 옵션 키: volumeTooltipEnabled, volumeWheelEnabled, volumeWheelStep, volumeWheelBoostEnabled,
 *   audioCompressorEnabled, audioCompressorThreshold, audioCompressorKnee,
 *   audioCompressorRatio, audioCompressorAttack, audioCompressorRelease, audioCompressorMakeupGain,
 *   audioCompressorMaxVolume.
 * DOM 마커: #cheese-spanner-volume-tooltip, #cheese-spanner-volume-tooltip-style, #cheese-spanner-audio-compressor,
 *   #cheese-spanner-audio-compressor-control, #cheese-spanner-audio-compressor-volume,
 *   #cheese-spanner-audio-compressor-style, data-cheese-spanner-audio-compressor, data-cheese-spanner-ready.
 * 구조:
 *   - 볼륨 툴팁 IIFE (ensureTooltipElement, showTooltip/hideTooltip, watchVideo, applyOptions).
 *   - cheese-knife 출처 라이선스 주석(수정 금지).
 *   - 오디오 컴프레서 IIFE.
 *     - graphFor/connectGraph/disconnectGraph: Web Audio 그래프 생성과 압축/증폭/우회 모드 전환.
 *     - resumeContext/installResumeHandlers: 오디오 상태 변화·탭 복귀·사용자 조작 시 중단 상태 복구.
 *     - createButton/ensureButton/syncButtonState: 토글 버튼 DOM 삽입과 위치/라벨 동기화.
 *     - syncState: 옵션/라우트/비디오 변경에 따른 전체 상태 재계산 진입점.
 *     - installRuntime: 옵션이 켜지면 플레이어 교체를 관찰한다. 기존 오디오 연결은 꺼도 유지한다.
 */
(() => {
    const TOOLTIP_ID = "cheese-spanner-volume-tooltip";
    const STYLE_ID = "cheese-spanner-volume-tooltip-style";
    const { getVolumeControlCandidates, getVolumeControlForVideo, getMainVideoElement, isPlaybackRoute } =
        globalThis.CheeseSpannerVolumeControls;
    // Preserve the control row width; only narrow its vertical hover band.
    const VOLUME_SLIDER_SELECTOR = ".pzp-pc__volume-slider, .pzp-pc-volume-slider";
    const HOVER_VERTICAL_PADDING = 8;
    const TOOLTIP_HORIZONTAL_OFFSET = 40;
    const EXCLUDED_HOVER_SELECTOR =
        "#cheese-spanner-skip-pill, #cheese-spanner-live-fast-forward, [data-bcfp-player-mount], [data-bcfp-tooltip], .bcfp-player, .bcmv-cell";

    const { normalizeOptions } = CheeseSpannerSettings;
    const {
        bindFeatureOptions,
        createContextLossGuard,
        getVideoViewportRect,
        injectStyleOnce,
        startPageChangeDetection,
    } = CheeseSpanner.utils;

    let featureOptions = normalizeOptions();
    let tooltipEl = null;
    let hoverControl = null;
    let watchedVideo = null;
    let handlersInstalled = false;
    let removePageChangeDetection = null;
    let hoverObserver = null;
    let expansionObserver = null;
    let expansionPointer = null;
    const stopIfContextLost = createContextLossGuard(() => {
        uninstallHandlers();
        hideTooltip();
    });

    function isEnabled() {
        return featureOptions.volumeTooltipEnabled && !stopIfContextLost();
    }

    function injectStyle() {
        injectStyleOnce(
            STYLE_ID,
            `
#${TOOLTIP_ID}{
  position:fixed;
  z-index:2147483647;
  visibility:visible;
  white-space:nowrap;
  pointer-events:none;
  transform:translate(-50%, -100%);
  transform-origin:50% 100%;
  transition:opacity 100ms ease;
}
`
        );
    }

    function getVolumeText(video) {
        if (!(video instanceof HTMLVideoElement)) return "";
        const volume = CheeseSpanner.mainAudioOutput?.wheelVolume(video) ?? Number(video.volume);
        if (!Number.isFinite(volume)) return "";
        return `${Math.round(volume * 100)}%`;
    }

    function getTooltipMount() {
        return document.fullscreenElement || document.body;
    }

    function ensureTooltipElement() {
        if (tooltipEl?.isConnected && tooltipEl.parentElement === getTooltipMount()) return tooltipEl;
        injectStyle();
        if (!tooltipEl) {
            tooltipEl = CheeseSpanner.utils.createPlayerTooltip();
            tooltipEl.id = TOOLTIP_ID;
        }
        getTooltipMount().appendChild(tooltipEl);
        return tooltipEl;
    }

    function positionTooltip(tooltip, control, video) {
        const rect = control.getBoundingClientRect();
        const videoRect = getVideoViewportRect(video);
        const nativeTooltip = control
            .closest(".pzp-pc")
            ?.querySelector(".pzp-pc__volume-button .pzp-button__tooltip:not(.cheese-spanner-player-tooltip)");
        // This tooltip is mounted outside the scaled native control row. Copy its rendered scale too.
        const scaleTarget = nativeTooltip?.offsetWidth > 0 ? nativeTooltip : control;
        const ratio =
            scaleTarget.offsetWidth > 0 ? scaleTarget.getBoundingClientRect().width / scaleTarget.offsetWidth : 1;
        const scale = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
        tooltip.style.transform = `translate(-50%, -100%) scale(${scale})`;
        let tooltipBottom = rect.top - 10 * scale;
        if (nativeTooltip) {
            const nativeStyle = getComputedStyle(nativeTooltip);
            for (const property of [
                "fontFamily",
                "fontSize",
                "fontWeight",
                "lineHeight",
                "letterSpacing",
                "padding",
                "borderRadius",
                "backgroundColor",
                "color",
            ]) {
                tooltip.style[property] = nativeStyle[property];
            }
            const offset = Number.parseFloat(nativeStyle.top);
            if (Number.isFinite(offset)) {
                tooltipBottom =
                    nativeTooltip.parentElement.getBoundingClientRect().top +
                    offset * scale +
                    tooltip.getBoundingClientRect().height;
            }
        }
        const tipRect = tooltip.getBoundingClientRect();
        const left = Math.max(0, videoRect.left);
        const right = Math.min(window.innerWidth, videoRect.right);
        const top = Math.max(0, videoRect.top);
        const bottom = Math.min(window.innerHeight, videoRect.bottom);
        if (rect.width <= 0 || rect.height <= 0 || right - left < tipRect.width || bottom - top < tipRect.height) {
            return false;
        }
        // Keep the percentage centered at a fixed offset while the slider expands.
        tooltip.style.left = `${Math.max(left + tipRect.width / 2, Math.min(right - tipRect.width / 2, rect.left + TOOLTIP_HORIZONTAL_OFFSET * scale))}px`;
        tooltip.style.top = `${Math.max(top + tipRect.height, Math.min(bottom, tooltipBottom))}px`;
        return true;
    }

    function updateTooltipText() {
        if (!tooltipEl?.isConnected || !hoverControl) return;
        if (!hoverControl.isConnected || !watchedVideo?.isConnected) {
            hideTooltip();
            return;
        }
        const text = getVolumeText(watchedVideo);
        if (!text) {
            hideTooltip();
            return;
        }
        if (tooltipEl.textContent !== text) tooltipEl.textContent = text;
        if (!positionTooltip(tooltipEl, hoverControl, watchedVideo)) hideTooltip();
    }

    function onVolumeChange() {
        if (stopIfContextLost()) return;
        updateTooltipText();
    }

    function watchVideo(video) {
        if (watchedVideo === video) return;
        unwatchVideo();
        if (!(video instanceof HTMLVideoElement)) return;
        watchedVideo = video;
        watchedVideo.addEventListener("volumechange", onVolumeChange, true);
        CheeseSpanner.mainAudioOutput?.changes.addEventListener("change", onVolumeChange);
    }

    function unwatchVideo() {
        if (!watchedVideo) return;
        watchedVideo.removeEventListener("volumechange", onVolumeChange, true);
        CheeseSpanner.mainAudioOutput?.changes.removeEventListener("change", onVolumeChange);
        watchedVideo = null;
    }

    function watchHover(control, video) {
        if (hoverControl === control && watchedVideo === video) return;
        hideTooltip();
        hoverControl = control;
        watchVideo(video);
        const player = control.closest(".pzp-pc");
        const visible = () => player?.classList.contains("pzp-pc--controls");
        let controlsShown = visible();
        hoverObserver = new MutationObserver((records) => {
            if (stopIfContextLost()) return;
            const moved = records.some(({ removedNodes }) =>
                Array.from(removedNodes).some((node) => node.contains(control) || node.contains(video))
            );
            if (moved || !control.isConnected || !video.isConnected || (controlsShown && !visible())) hideTooltip();
            controlsShown = visible();
        });
        // Observe detachments without subscribing to unrelated chat and sidebar subtrees.
        for (const node of [control, video]) {
            for (let parent = node.parentElement; parent; parent = parent.parentElement) {
                hoverObserver.observe(
                    parent,
                    parent === player
                        ? { childList: true, attributes: true, attributeFilter: ["class"] }
                        : { childList: true }
                );
            }
        }
    }

    function showTooltip(control, video, pointer) {
        watchHover(control, video);
        if (!control.getBoundingClientRect().width) {
            // The first mouseover reaches us before the native width transition starts.
            if (typeof ResizeObserver !== "function") return;
            expansionPointer = { target: pointer.target, clientX: pointer.clientX, clientY: pointer.clientY };
            if (expansionObserver) return;
            const observer = new ResizeObserver(() => {
                if (expansionObserver !== observer || !control.getBoundingClientRect().width) return;
                const { target, clientX, clientY } = expansionPointer;
                const current = document.elementFromPoint ? document.elementFromPoint(clientX, clientY) : target;
                if (!control.isConnected || !video.isConnected || !current?.isConnected) {
                    hideTooltip();
                    return;
                }
                handleMouseOver({ target: current, clientX, clientY });
            });
            expansionObserver = observer;
            observer.observe(control);
            return;
        }
        expansionObserver?.disconnect();
        expansionObserver = null;
        expansionPointer = null;
        const tooltip = ensureTooltipElement();
        tooltip.style.opacity = "1";
        updateTooltipText();
    }

    function hideTooltip() {
        hoverControl = null;
        unwatchVideo();
        hoverObserver?.disconnect();
        hoverObserver = null;
        expansionObserver?.disconnect();
        expansionObserver = null;
        expansionPointer = null;
        if (tooltipEl?.isConnected) tooltipEl.remove();
    }

    function getTooltipSlider(event, video, controls) {
        const target = event.target;
        if (!(target instanceof Element) || target.closest(EXCLUDED_HOVER_SELECTOR)) return null;
        for (const control of controls) {
            const slider = control.matches(VOLUME_SLIDER_SELECTOR)
                ? control
                : control.querySelector(VOLUME_SLIDER_SELECTOR);
            if (!slider) continue;
            const rect = slider.getBoundingClientRect();
            if (!getVolumeControlForVideo([rect.width ? slider : control], video)) continue;
            if (
                rect.height > 0 &&
                event.clientY >= rect.top - HOVER_VERTICAL_PADDING &&
                event.clientY <= rect.bottom + HOVER_VERTICAL_PADDING
            )
                return slider;
        }
        return null;
    }

    function handleMouseOver(event) {
        if (!isEnabled() || !isPlaybackRoute()) return;
        const root = event.target instanceof Element && event.target.closest("[data-bcvm-video-no]");
        const aux = root && CheeseSpanner.vodMultiview?.getAuxiliaries().find(({ player }) => player === root);
        const controls = getVolumeControlCandidates(event, aux?.player);
        if (!controls.length) {
            if (hoverControl) hideTooltip();
            return;
        }
        const video = aux?.video || getMainVideoElement();
        const control = getTooltipSlider(event, video, controls);
        if (control) showTooltip(control, video, event);
        else if (hoverControl) hideTooltip();
    }

    function handleMouseOut(event) {
        if (!hoverControl || stopIfContextLost()) return;
        const pointer = { target: event.relatedTarget, clientX: event.clientX, clientY: event.clientY };
        const controls = getVolumeControlCandidates(pointer, watchedVideo?.closest("[data-bcvm-video-no]"));
        const next = getTooltipSlider(pointer, watchedVideo, controls);
        if (next) {
            showTooltip(next, watchedVideo, pointer);
            return;
        }
        hideTooltip();
    }

    function handleViewportChange() {
        if (hoverControl) hideTooltip();
    }

    function handleScroll(event) {
        // Only scrolling that can move the control matters; chat or sidebar lists scroll on their own.
        const target = event.target;
        if (!hoverControl) return;
        if (target === window || target === document || (target instanceof Node && target.contains(hoverControl)))
            hideTooltip();
    }

    function installHandlers() {
        if (handlersInstalled) return;
        handlersInstalled = true;
        window.addEventListener("mouseover", handleMouseOver, true);
        window.addEventListener("mousemove", handleMouseOver, true);
        window.addEventListener("mouseout", handleMouseOut, true);
        window.addEventListener("scroll", handleScroll, true);
        window.addEventListener("resize", handleViewportChange, true);
        window.addEventListener("pagehide", hideTooltip, true);
        document.addEventListener("fullscreenchange", handleViewportChange, true);
        removePageChangeDetection = startPageChangeDetection(hideTooltip);
    }

    function uninstallHandlers() {
        if (!handlersInstalled) return;
        handlersInstalled = false;
        window.removeEventListener("mouseover", handleMouseOver, true);
        window.removeEventListener("mousemove", handleMouseOver, true);
        window.removeEventListener("mouseout", handleMouseOut, true);
        window.removeEventListener("scroll", handleScroll, true);
        window.removeEventListener("resize", handleViewportChange, true);
        window.removeEventListener("pagehide", hideTooltip, true);
        document.removeEventListener("fullscreenchange", handleViewportChange, true);
        removePageChangeDetection?.();
        removePageChangeDetection = null;
    }

    function applyOptions(options) {
        featureOptions = options;
        if (!isEnabled()) {
            uninstallHandlers();
            hideTooltip();
            return;
        }
        installHandlers();
    }

    bindFeatureOptions(applyOptions);
})();

/*
 * The audio compressor below is derived from cheese-knife
 * (https://github.com/jebibot/cheese-knife) — Copyright (c) 2023- jebibot,
 * MIT License — and was modified for Cheese Spanner.
 * Full license text: THIRD_PARTY_NOTICES.md
 */
(function installCompressor(auxiliaryIndex, readMainSelection, outputChanges = new EventTarget()) {
    const auxiliary = Number.isInteger(auxiliaryIndex);
    const prefix = auxiliary
        ? `cheese-spanner-audio-compressor-aux-${auxiliaryIndex}`
        : "cheese-spanner-audio-compressor";
    const BUTTON_ID = prefix;
    const CONTROL_ID = `${prefix}-control`;
    const SLIDER_ID = `${prefix}-volume`;
    const STYLE_ID = `${prefix}-style`;
    const AUXILIARY = "cheese-spanner:vod-multiview:auxiliary";
    const STATE_MESSAGE = "cheese-spanner:audio-compressor-state";
    const RESUME_EVENTS = ["pointerdown", "keydown", "click"];
    const VOLUME_CONTROL_SELECTOR = [
        ".pzp-pc__volume-control",
        ".pzp-pc-volume-control",
        "[class*='pzp'][class*='volume-control']",
    ].join(", ");
    const VOLUME_BUTTON_SELECTOR = [
        ".pzp-pc__volume-button",
        ".pzp-pc-volume-button",
        "[class*='pzp'][class*='volume-button']",
    ].join(", ");
    const BUTTON_LABEL = "오디오 컴프레서";
    const EXTERNAL_COMPRESSOR_SELECTOR = ".knife-comp";
    const MEDIA_CONTROL_SELECTOR = [
        "video",
        VOLUME_CONTROL_SELECTOR,
        VOLUME_BUTTON_SELECTOR,
        EXTERNAL_COMPRESSOR_SELECTOR,
    ].join(", ");
    const SMOOTHING_SECONDS = 0.01;
    const LIMIT_THRESHOLD_DB = -2;
    const LIMIT_RATIO = 20;
    // Cancel the hard-knee DynamicsCompressor's automatic makeup gain (Web Audio, Dynamics Processing).
    const LIMIT_INPUT_SCALE = 10 ** ((LIMIT_THRESHOLD_DB * (1 - 1 / LIMIT_RATIO) * 0.6) / 20);
    const { applyVolumeWheel, cancelVolumeWheel, isNativeAdBreakActive } = globalThis.CheeseSpannerVolumeControls;

    const { normalizeOptions } = CheeseSpannerSettings;
    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        createThrottledDomSync,
        getMainVideoElement,
        getVodVideoNoFromPath,
        getVideoViewportRect,
        injectStyleOnce,
        isPlaybackRoute,
        isVisible,
        mutationMatchesSelector,
        playerMutations,
        isVideoInPictureInPicture,
        onReady,
        runtimeSendMessage,
        startPageChangeDetection,
    } = CheeseSpanner.utils;

    const graphs = new WeakMap();
    let outputHold = null;
    let featureOptions = normalizeOptions();
    let optionsReady = false;
    let stateReady = auxiliary;
    let stateRestorePending = false;
    let auxiliaryReplay = null;
    let compressorActive = false;
    let compressorVolume = 1;
    let boost = null;
    let boostListening = false;
    let activeVideo = null;
    let audioContext = null;
    let pendingResume = null;
    let removeResumeHandlers = null;
    let audioRecoveryStopped = false;
    let buttonEl = null;
    let controlEl = null;
    let volumeSlider = null;
    let domObserver = null;
    let removePageChangeDetection = null;
    const auxiliaryViews = new Map();
    const scheduleSync = createThrottledDomSync(syncState, 240, "볼륨 표시");
    const stopIfContextLost = createContextLossGuard(() => {
        stopPlayerWatch();
        endOutputHold(true);
        syncDisabledState();
        document.removeEventListener(AUXILIARY, onAuxiliaryChange);
    });
    const auxiliaryTarget = () =>
        CheeseSpanner.vodMultiview?.getAuxiliaries().find(({ index }) => index === auxiliaryIndex);
    function targetVideo() {
        if (auxiliary) return auxiliaryTarget()?.video;
        if (!isPlaybackRoute() && activeVideo && isVideoInPictureInPicture(activeVideo)) return activeVideo;
        return getMainVideoElement?.();
    }

    function featureEnabled() {
        return Boolean(featureOptions.audioCompressorEnabled && (!auxiliary || featureOptions.vodMultiviewEnabled));
    }

    function compressorEnabled() {
        return featureEnabled() && compressorActive;
    }

    function boostEnabled() {
        return !auxiliary && featureOptions.volumeWheelEnabled && featureOptions.volumeWheelBoostEnabled;
    }

    function wheelVolume(video) {
        return boost?.video === video && video.volume === 1 && graphs.get(video)?.mode === "boost"
            ? boost.level
            : video.volume;
    }

    function clearBoost() {
        if (!boost) return;
        const { video } = boost;
        boost = null;
        video.removeEventListener("volumechange", onNativeVolume);
        video.removeEventListener("emptied", onBoostSourceChange);
        video.removeEventListener("loadstart", onBoostSourceChange);
        cancelVolumeWheel();
        const graph = graphs.get(video);
        if (graph?.mode === "boost") connectGraph(graph, "bypass");
    }

    function onNativeVolume() {
        if (boost && boost.video.volume < 1) clearBoost();
    }

    function onBoostSourceChange() {
        // CHZZK can reload the source during entry into the same VOD. A live channel URL can span broadcasts.
        if (
            boost &&
            getVodVideoNoFromPath() &&
            location.pathname === boost.path &&
            boost.video.isConnected &&
            getMainVideoElement() === boost.video &&
            !isNativeAdBreakActive()
        )
            return;
        clearBoost();
    }

    function createLimiter(context) {
        const limiter = context.createDynamicsCompressor();
        limiter.threshold.value = LIMIT_THRESHOLD_DB;
        limiter.knee.value = 0;
        limiter.ratio.value = LIMIT_RATIO;
        limiter.attack.value = 0;
        limiter.release.value = 0.08;
        // Very short transients can still overshoot. Round only the last 4% of each peak.
        const guard = context.createWaveShaper();
        const curve = new Float32Array(2049);
        for (let i = 0; i < curve.length; i++) {
            const x = (2 * i) / (curve.length - 1) - 1;
            const excess = Math.max(0, Math.abs(x) - 0.96);
            curve[i] = x - (Math.sign(x) * excess ** 2) / 0.08;
        }
        guard.curve = curve;
        return { limiter, guard };
    }

    function applyBoost() {
        const { video, level } = boost;
        try {
            // A cross-origin media source without CORS would replace audible playback with silence.
            const src = video.currentSrc || video.src;
            if (src && video.crossOrigin == null && new URL(src, location.href).origin !== location.origin) {
                clearBoost();
                return;
            }
            const context = ensureAudioContext();
            // A wheel does not unlock autoplay. Don't take the media source while Chrome blocks audio.
            if (context.state === "suspended") {
                boost.pending = true;
                resumeContext();
                return;
            }
            if (context.state !== "running") return clearBoost();
            boost.pending = false;
            const graph = graphFor(video, true);
            if (!graph) return clearBoost();
            const wasBoosted = graph.mode === "boost";
            if (!connectGraph(graph, "boost")) {
                clearBoost();
                connectGraph(graph, "bypass");
                return;
            }
            setParam(graph.gain.gain, level * LIMIT_INPUT_SCALE, context);
            if (wasBoosted) outputChanges.dispatchEvent(new Event("change"));
        } catch {
            clearBoost();
        }
    }

    function adjustWheel(video, current, delta) {
        if (boost && (boost.video !== video || boost.path !== location.pathname || current !== 1)) clearBoost();
        // Do not accumulate an invisible boost while waiting for the first audio activation.
        const level = boost ? wheelVolume(video) : current;
        const next = Math.min(2, Math.round((level + delta) * 1000) / 1000);
        if (
            next <= 1 ||
            compressorEnabled() ||
            (featureEnabled() && !stateReady) ||
            findExternalCompressor() ||
            graphs.get(video)?.failed
        ) {
            clearBoost();
            return Math.min(1, next);
        }
        if (boost?.level === next) return next;
        if (!boost) {
            if (activeVideo !== video) releaseActiveGraph();
            activeVideo = video;
            boost = { video, path: location.pathname, level: 1, pending: false };
            video.addEventListener("volumechange", onNativeVolume);
            video.addEventListener("emptied", onBoostSourceChange);
            video.addEventListener("loadstart", onBoostSourceChange);
        }
        boost.level = next;
        applyBoost();
        return next;
    }

    function handleBoostWheel(event) {
        if (!event.isTrusted || !boostEnabled() || !isPlaybackRoute() || stopIfContextLost()) return;
        if (event.target instanceof Element && event.target.closest("[data-bcvm-video-no]")) return;
        applyVolumeWheel(event, featureOptions.volumeWheelStep, null, adjustWheel);
    }

    function syncBoostListener(enabled) {
        if (boostListening === enabled) return;
        boostListening = enabled;
        if (enabled) window.addEventListener("wheel", handleBoostWheel, { capture: true, passive: false });
        else {
            window.removeEventListener("wheel", handleBoostWheel, true);
            cancelVolumeWheel();
            clearBoost();
        }
    }

    function saveCompressorState() {
        if (auxiliary || stopIfContextLost()) return;
        void runtimeSendMessage({
            type: STATE_MESSAGE,
            kind: "set",
            state: { active: compressorActive, volume: compressorVolume },
        }).catch(() => {});
    }

    function setCompressorActive(active) {
        if (stopIfContextLost()) return;
        compressorActive = Boolean(active);
        saveCompressorState();
        syncState();
    }

    async function restoreCompressorState() {
        if (stateReady || stateRestorePending || audioRecoveryStopped) return;
        stateRestorePending = true;
        try {
            const response = await runtimeSendMessage({ type: STATE_MESSAGE, kind: "get" });
            const state = response?.ok ? response.state : null;
            compressorActive = state?.active === true;
            if (typeof state?.volume === "number" && Number.isFinite(state.volume)) {
                compressorVolume = normalizeCompressorVolume(state.volume);
            }
        } catch (_) {
            compressorActive = false;
        } finally {
            stateRestorePending = false;
            stateReady = true;
            syncState();
            for (const view of auxiliaryViews.values()) view.syncState();
        }
    }

    function maxCompressorVolume() {
        const percent = Number(featureOptions.audioCompressorMaxVolume);
        if (!Number.isFinite(percent)) return 1;
        return Math.min(3, Math.max(1, Math.round(percent) / 100));
    }

    function normalizeCompressorVolume(value) {
        return Math.round(Math.min(maxCompressorVolume(), Math.max(0, value)) * 100) / 100;
    }

    function setCompressorVolume(value) {
        if (!Number.isFinite(value) || stopIfContextLost()) return;
        endOutputHold(true);
        compressorVolume = normalizeCompressorVolume(value);
        saveCompressorState();
        const graph = activeVideo ? graphs.get(activeVideo) : null;
        if (graph?.mode === "compressed") {
            setParam(graph.gain.gain, featureOptions.audioCompressorMakeupGain * compressorVolume, graph.context);
        }
        syncVolumeControl();
    }

    function visibleArea(el) {
        if (!(el instanceof HTMLElement) || !el.isConnected) return 0;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return 0;
        const style = getComputedStyle(el);
        return style.display === "none" || style.visibility === "hidden" ? 0 : rect.width * rect.height;
    }

    function isControlNearVideo(el, video) {
        if (!(el instanceof HTMLElement) || !(video instanceof HTMLVideoElement) || !isVisible?.(video)) return false;
        const controlRect = el.getBoundingClientRect();
        const videoRect = getVideoViewportRect(video);
        const centerX = controlRect.left + controlRect.width / 2;
        const centerY = controlRect.top + controlRect.height / 2;
        return (
            centerX >= videoRect.left - 36 &&
            centerX <= videoRect.right + 36 &&
            centerY >= videoRect.bottom - 150 &&
            centerY <= videoRect.bottom + 110 &&
            controlRect.height <= 112
        );
    }

    function usableVideo(video) {
        return video instanceof HTMLVideoElement && video.isConnected;
    }

    function safeDisconnect(node) {
        try {
            node?.disconnect?.();
        } catch (_) {
            // Some browser media pipelines reject Web Audio graph edits; playback must survive.
        }
    }

    function setParam(param, value, context) {
        if (!param) return;
        try {
            if (typeof param.setTargetAtTime === "function") {
                param.setTargetAtTime(value, Number(context?.currentTime) || 0, SMOOTHING_SECONDS);
                return;
            }
        } catch (_) {
            // Fall back to direct assignment.
        }
        try {
            param.value = value;
        } catch (_) {
            // Ignore unsupported parameter writes.
        }
    }

    function applyGraphOptions(graph) {
        if (!graph?.compressor || !graph?.gain) return;
        const effectiveVolume = normalizeCompressorVolume(compressorVolume);
        setParam(graph.compressor.threshold, featureOptions.audioCompressorThreshold, graph.context);
        setParam(graph.compressor.knee, featureOptions.audioCompressorKnee, graph.context);
        setParam(graph.compressor.ratio, featureOptions.audioCompressorRatio, graph.context);
        setParam(graph.compressor.attack, featureOptions.audioCompressorAttack, graph.context);
        setParam(graph.compressor.release, featureOptions.audioCompressorRelease, graph.context);
        setParam(graph.gain.gain, featureOptions.audioCompressorMakeupGain * effectiveVolume, graph.context);
    }

    // Multiview can hold only an output already owned by this document, after any peak limiting.
    function canHoldOutput(video) {
        const graph = video && graphs.get(video);
        return Boolean(
            !audioRecoveryStopped &&
            !stopIfContextLost() &&
            usableVideo(video) &&
            activeVideo === video &&
            targetVideo() === video &&
            graph?.mode &&
            !graph.failed &&
            !graph.outputUnavailable &&
            graph.context.state === "running" &&
            !findExternalCompressor()
        );
    }
    function endOutputHold(lost = false) {
        if (!outputHold) return;
        const { graph, gate, onLost } = outputHold;
        outputHold = null;
        try {
            graph.output.connect(graph.context.destination);
            safeDisconnect(gate);
            graph.outputGate = null;
            // The direct path already works. Dropping the dormant input is best effort.
            try {
                graph.output.disconnect(gate);
            } catch {
                /* The graph may already be changing. */
            }
        } catch {
            // Preserve an audible output even when the media pipeline rejects reconnection.
            gate.gain.value = 1;
        }
        if (lost) onLost();
    }
    function holdOutput(video, onLost) {
        if (outputHold || !canHoldOutput(video)) return null;
        const graph = graphs.get(video);
        let gate = graph.outputGate;
        if (!gate) {
            try {
                gate = graph.context.createGain();
                gate.gain.value = 0;
                gate.connect(graph.context.destination);
                graph.output.connect(gate);
                graph.output.disconnect(graph.context.destination);
                graph.outputGate = gate;
            } catch {
                safeDisconnect(gate);
                if (gate) {
                    try {
                        graph.output.disconnect(gate);
                    } catch {
                        /* The connection may not exist. */
                    }
                }
                graph.outputUnavailable = true;
                outputChanges.dispatchEvent(new Event("change"));
                return null;
            }
        }
        gate.gain.value = 0;
        const hold = (outputHold = { graph, gate, onLost });
        return () => {
            if (outputHold === hold) endOutputHold();
        };
    }
    const output = { available: canHoldOutput, hold: holdOutput, syncState };
    if (!auxiliary) {
        const outputFor = (video) => {
            if (canHoldOutput(video)) return output;
            for (const auxiliaryOutput of auxiliaryViews.values())
                if (auxiliaryOutput.available(video)) return auxiliaryOutput;
            return null;
        };
        CheeseSpanner.mainAudioOutput = {
            wheelVolume,
            available: (video) => !!outputFor(video),
            hold: (video, onLost) => outputFor(video)?.hold(video, onLost) || null,
            changes: outputChanges,
        };
    }

    function disconnectGraph(graph) {
        if (graph && outputHold?.graph === graph) endOutputHold(true);
        safeDisconnect(graph?.outputGate);
        if (graph) graph.outputGate = null;
        safeDisconnect(graph?.source);
        safeDisconnect(graph?.compressor);
        safeDisconnect(graph?.gain);
        safeDisconnect(graph?.stage?.limiter);
        safeDisconnect(graph?.stage?.guard);
        if (graph) graph.mode = "";
    }

    function connectGraph(graph, mode) {
        if (!graph || graph.failed || graph.mode === mode) return Boolean(graph && !graph.failed);
        disconnectGraph(graph);
        try {
            graph.output = graph.gain;
            if (mode === "compressed") {
                graph.source.connect(graph.compressor);
                graph.compressor.connect(graph.gain);
            } else if (mode === "boost") {
                const { limiter, guard } = graph.stage;
                graph.source.connect(graph.gain);
                graph.gain.connect(limiter);
                limiter.connect(guard);
                graph.output = guard;
            } else {
                // A lingering boost ramp must never reach the output after removing the limiter.
                graph.gain.gain.cancelScheduledValues?.(graph.context.currentTime);
                graph.gain.gain.value = 1;
                graph.source.connect(graph.gain);
            }
            graph.output.connect(graph.context.destination);
            graph.mode = mode;
            outputChanges.dispatchEvent(new Event("change"));
            return true;
        } catch (_) {
            graph.mode = "";
            return false;
        }
    }

    function cleanupResumeHandlers() {
        removeResumeHandlers?.();
        removeResumeHandlers = null;
    }

    function installResumeHandlers() {
        if (
            audioRecoveryStopped ||
            !audioContext ||
            removeResumeHandlers ||
            audioContext.state === "running" ||
            audioContext.state === "closed"
        )
            return;
        const resume = () => resumeContext(true);
        for (const eventName of RESUME_EVENTS) window.addEventListener(eventName, resume, true);
        removeResumeHandlers = () => {
            for (const eventName of RESUME_EVENTS) window.removeEventListener(eventName, resume, true);
        };
    }

    function resumeContext(fromGesture = false) {
        const context = audioContext;
        if (audioRecoveryStopped || !context) return;
        if (context.state === "running" || context.state === "closed") {
            cleanupResumeHandlers();
            return;
        }
        installResumeHandlers();
        // A pending autoplay request may need a real user gesture. Allow that one
        // escalation, but share repeated focus/visibility/mutation requests.
        if (pendingResume && (!fromGesture || pendingResume.fromGesture)) return;
        const request = { fromGesture };
        pendingResume = request;
        const settle = () => {
            if (audioRecoveryStopped || pendingResume !== request) return;
            pendingResume = null;
            if (context.state === "running" || context.state === "closed") cleanupResumeHandlers();
            else installResumeHandlers();
        };
        try {
            Promise.resolve(context.resume()).then(settle, settle);
        } catch (_) {
            settle();
        }
    }

    function handleAudioStateChange() {
        if (outputHold && audioContext?.state !== "running") endOutputHold(true);
        if (boost && audioContext?.state === "running") syncState();
        outputChanges.dispatchEvent(new Event("change"));
        resumeContext();
    }

    function handleAudioVisibility() {
        if (!document.hidden) resumeContext();
    }

    function handleAudioFocus() {
        resumeContext();
    }

    function markFailed(video, graph = null) {
        if (graph) {
            connectGraph(graph, "bypass");
            graph.failed = true;
            return graph;
        }
        graphs.set(video, { failed: true });
        return null;
    }

    function ensureAudioContext() {
        if (audioContext) return audioContext;
        const AudioContextConstructor = globalThis.AudioContext || globalThis.webkitAudioContext || null;
        audioContext = new AudioContextConstructor();
        audioContext.addEventListener?.("statechange", handleAudioStateChange);
        document.addEventListener("visibilitychange", handleAudioVisibility);
        window.addEventListener("focus", handleAudioFocus);
        return audioContext;
    }

    function graphFor(video, forBoost = false) {
        const existing = graphs.get(video);
        if (existing?.failed) return null;
        try {
            const context = ensureAudioContext();
            const graph = existing || { context, gain: context.createGain(), mode: "", failed: false };
            if (forBoost) graph.stage ||= createLimiter(context);
            else graph.compressor ||= context.createDynamicsCompressor();
            // Attach only after preparing all nodes. The source belongs to the element for its lifetime.
            if (!existing) {
                graph.source = context.createMediaElementSource(video);
                graphs.set(video, graph);
            }
            return graph;
        } catch {
            // A missing limiter must not disable the independent compressor or take over native audio.
            if (!forBoost) markFailed(video, existing);
            return null;
        }
    }

    function releaseActiveGraph() {
        if (!activeVideo) return;
        clearBoost();
        endOutputHold(true);
        // Losing the main-player role does not mean the native video is destroyed.
        // Preserve its source in the WeakMap so the same element can return safely.
        if (auxiliary) disconnectGraph(graphs.get(activeVideo));
        else bypassActiveGraph();
        activeVideo = null;
    }

    function bypassActiveGraph() {
        const graph = activeVideo ? graphs.get(activeVideo) : null;
        if (!graph || graph.failed) return;
        connectGraph(graph, "bypass");
        resumeContext();
    }

    function handlePageHide(event) {
        if (event?.persisted) return;
        syncBoostListener(false);
        const graph = activeVideo ? graphs.get(activeVideo) : null;
        audioRecoveryStopped = true;
        pendingResume = null;
        cleanupResumeHandlers();
        audioContext?.removeEventListener?.("statechange", handleAudioStateChange);
        document.removeEventListener("visibilitychange", handleAudioVisibility);
        window.removeEventListener("focus", handleAudioFocus);
        disconnectGraph(graph);
        activeVideo = null;
        try {
            audioContext?.close?.();
        } catch (_) {
            // Only final document teardown can close the shared audio context.
        }
    }

    function handlePageShow(event) {
        if (event?.persisted) {
            resumeContext();
            syncState();
        }
    }

    function injectButtonStyle() {
        // Track and icon colors copy the native control row over the video; only the focus ring is shared.
        CheeseSpanner.utils.ensureUiTheme?.();
        injectStyleOnce(
            STYLE_ID,
            `
#${BUTTON_ID}{position:relative;overflow:visible;}
#${BUTTON_ID}:focus-visible{outline:none;}
#${BUTTON_ID}:disabled{opacity:0.35;cursor:default;pointer-events:none;}
#${BUTTON_ID} .bcac-icon{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:0 0 auto;color:currentColor;}
#${BUTTON_ID} .bcac-icon svg{display:block;width:36px;height:36px;}
#${BUTTON_ID} .bcac-icon svg.bcac-icon-on{display:none;}
#${BUTTON_ID}[aria-pressed="true"] .bcac-icon svg.bcac-icon-on{display:block;}
#${BUTTON_ID}[aria-pressed="true"] .bcac-icon svg.bcac-icon-off{display:none;}
#${CONTROL_ID}{position:relative;display:flex;align-items:center;flex:0 0 auto;color:inherit;}
#${CONTROL_ID} .bcac-volume{position:relative;display:flex;align-items:center;width:0;margin-right:0;opacity:0;pointer-events:none;transition:width .23s cubic-bezier(.33,1,.68,1),opacity .15s;}
#${CONTROL_ID}:hover .bcac-volume,#${CONTROL_ID}:focus-within .bcac-volume{width:72px;margin-right:10px;opacity:1;pointer-events:auto;}
#${SLIDER_ID}{appearance:none;-webkit-appearance:none;flex:0 0 72px;width:72px;height:max(14px,var(--bcac-thumb-size,10px));margin:0;padding:0;border:0;border-radius:0;background:transparent;color:inherit;cursor:pointer;}
#${SLIDER_ID}::-webkit-slider-runnable-track{height:var(--bcac-track-height,2px);background:linear-gradient(to right,var(--bcac-fill,#fff) var(--bcac-volume,100%),var(--bcac-track,rgba(255,255,255,.5)) var(--bcac-volume,100%));}
#${SLIDER_ID}::-webkit-slider-thumb{appearance:none;-webkit-appearance:none;width:var(--bcac-thumb-size,10px);height:var(--bcac-thumb-size,10px);margin-top:calc((var(--bcac-track-height,2px) - var(--bcac-thumb-size,10px))/2);border:0;border-radius:50%;background:var(--bcac-fill,#fff);}
#${SLIDER_ID}::-moz-range-track{height:var(--bcac-track-height,2px);background:var(--bcac-track,rgba(255,255,255,.5));}
#${SLIDER_ID}::-moz-range-progress{height:var(--bcac-track-height,2px);background:var(--bcac-fill,#fff);}
#${SLIDER_ID}::-moz-range-thumb{width:var(--bcac-thumb-size,10px);height:var(--bcac-thumb-size,10px);border:0;border-radius:50%;background:var(--bcac-fill,#fff);}
#${SLIDER_ID}:is(:hover,:focus-visible,:active)::-webkit-slider-thumb{transform:scale(1.4);}
#${SLIDER_ID}:is(:hover,:focus-visible,:active)::-moz-range-thumb{transform:scale(1.4);}
#${BUTTON_ID}:focus-visible,#${SLIDER_ID}:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:3px;}
#${SLIDER_ID}:disabled{opacity:.35;cursor:default;}
#${CONTROL_ID} .bcac-volume:hover > .cheese-spanner-player-tooltip,#${CONTROL_ID} .bcac-volume:focus-within > .cheese-spanner-player-tooltip{visibility:visible;}
#${CONTROL_ID}:has(.bcac-volume:hover,.bcac-volume:focus-within) #${BUTTON_ID} > .cheese-spanner-player-tooltip{visibility:hidden;}
@media(prefers-reduced-motion:reduce){#${CONTROL_ID} .bcac-volume{transition:none;}}
`
        );
    }

    function findVolumeControl() {
        if (auxiliary)
            return auxiliaryTarget()?.player.querySelector(".pzp-pc__bottom-buttons-left > .pzp-pc__volume-control");
        const video = targetVideo();
        const player = video?.closest(".pzp-pc");
        const candidates = [];
        for (const el of document.querySelectorAll(VOLUME_CONTROL_SELECTOR)) {
            if (el.id === CONTROL_ID || controlEl?.contains(el)) continue;
            if (el.closest("[data-bcvm-video-no]")) continue;
            if (player && el.closest(".pzp-pc") !== player) continue;
            if (!(el instanceof HTMLElement) || visibleArea(el) <= 0) continue;
            if (video instanceof HTMLVideoElement && !isControlNearVideo(el, video)) continue;
            const rect = el.getBoundingClientRect();
            candidates.push({ el, left: rect.left, width: rect.width });
        }
        candidates.sort((a, b) => a.left - b.left || a.width - b.width);
        return candidates[0]?.el || null;
    }

    function findVolumeButton(container) {
        if (auxiliary) return container?.querySelector(".pzp-pc__volume-button");
        const buttons = Array.from(container?.querySelectorAll?.(VOLUME_BUTTON_SELECTOR) || []).filter((el) => {
            return el instanceof HTMLElement && el.id !== BUTTON_ID && visibleArea(el) > 0;
        });
        buttons.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        return buttons[0] || null;
    }

    function findExternalCompressor() {
        if (auxiliary) return null;
        for (const el of document.querySelectorAll(EXTERNAL_COMPRESSOR_SELECTOR)) {
            if (el instanceof HTMLElement && el.id !== BUTTON_ID && !el.contains(buttonEl)) return el;
        }
        return null;
    }

    function setControlAttribute(element, name, value) {
        if (element.getAttribute(name) !== value) element.setAttribute(name, value);
    }

    function syncButtonLabels(button, failed = false) {
        const label = failed ? `${BUTTON_LABEL}(사용할 수 없음)` : BUTTON_LABEL;
        setControlAttribute(button, "label", label);
        setControlAttribute(button, "aria-label", label);
        setControlAttribute(button, "tooltip", label);
        CheeseSpanner.utils.syncPlayerButtonTooltip(button, label);
        button.removeAttribute("title");
    }

    function syncButtonClass(button, container) {
        const reference = findVolumeButton(container);
        const className = reference?.className || "";
        if (button.className !== className) button.className = className;
        button.style.order = "";
        button.style.marginLeft = "";
        if (!reference || auxiliary) return;
        const style = getComputedStyle(reference);
        button.style.opacity = reference.style.opacity || "";
        button.style.visibility = style.visibility === "hidden" ? "hidden" : "";
        button.style.pointerEvents = style.pointerEvents === "none" ? "none" : "";
        button.style.transition = reference.style.transition || "";
    }

    function syncButtonState(button = buttonEl) {
        if (!(button instanceof HTMLButtonElement)) return;
        const video = targetVideo();
        const active = compressorEnabled();
        const failed = active && video instanceof HTMLVideoElement && graphs.get(video)?.failed === true;
        const disabled = !isPlaybackRoute() || !usableVideo(video);
        if (button.disabled !== disabled) button.disabled = disabled;
        setControlAttribute(button, "aria-pressed", active ? "true" : "false");
        setControlAttribute(button, "data-cheese-spanner-audio-compressor", active ? "1" : "0");
        setControlAttribute(button, "data-cheese-spanner-ready", failed ? "0" : "1");
        setControlAttribute(button, "data-cheese-spanner-restore-trigger", "playback-entry");
        syncButtonLabels(button, failed);
        syncVolumeControl();
    }

    function syncVolumeControl() {
        const slider = volumeSlider;
        if (!slider) return;
        const maxPercent = Math.round(maxCompressorVolume() * 100);
        const maxValue = String(maxPercent);
        if (slider.max !== maxValue) slider.max = maxValue;
        const effectiveVolume = normalizeCompressorVolume(compressorVolume);
        const percent = Math.round(effectiveVolume * 100);
        const fillPercent = Math.round((percent / maxPercent) * 1000) / 10;
        if (slider.value !== String(percent)) slider.value = String(percent);
        if (slider.style.getPropertyValue("--bcac-volume") !== `${fillPercent}%`) {
            slider.style.setProperty("--bcac-volume", `${fillPercent}%`);
        }
        setControlAttribute(slider, "aria-valuetext", `${percent}%`);
        const disabled = Boolean(buttonEl?.disabled) || buttonEl?.dataset.cheeseSpannerReady === "0";
        if (slider.disabled !== disabled) slider.disabled = disabled;
        const tooltip = controlEl.querySelector(".bcac-volume .cheese-spanner-player-tooltip");
        const text = `컴프레서 볼륨 ${percent}%`;
        if (tooltip && tooltip.textContent !== text) tooltip.textContent = text;
    }

    function createControl(button) {
        const control = document.createElement("div");
        control.id = CONTROL_ID;
        control.setAttribute("data-cheese-spanner-audio-compressor-control", "");
        const volume = document.createElement("div");
        volume.className = "bcac-volume";
        const slider = document.createElement("input");
        slider.id = SLIDER_ID;
        slider.type = "range";
        slider.min = "0";
        slider.max = "100";
        slider.step = "1";
        slider.setAttribute("aria-label", "컴프레서 볼륨");
        slider.addEventListener("input", (event) => {
            if (!event.isTrusted) return;
            setCompressorVolume(Number(slider.value) / 100);
        });
        volume.append(slider, CheeseSpanner.utils.createPlayerTooltip());
        control.append(button, volume);
        for (const eventName of ["pointerdown", "pointerup", "click", "keydown", "keyup"]) {
            volume.addEventListener(eventName, (event) => event.stopPropagation());
        }
        control.addEventListener(
            "wheel",
            (event) => {
                // Ctrl+wheel and trackpad pinch stay with the browser zoom, as on the native volume.
                if (
                    !event.isTrusted ||
                    event.ctrlKey ||
                    !featureOptions.volumeWheelEnabled ||
                    slider.disabled ||
                    !Number.isFinite(event.deltaY) ||
                    !event.deltaY
                )
                    return;
                event.preventDefault();
                event.stopPropagation();
                setCompressorVolume(
                    compressorVolume + ((event.deltaY < 0 ? 1 : -1) * featureOptions.volumeWheelStep) / 100
                );
            },
            { passive: false }
        );
        volumeSlider = slider;
        controlEl = control;
        return control;
    }

    function syncControlAppearance(container) {
        if (controlEl.className !== container.className) controlEl.className = container.className;
        // Read untransformed dimensions: the shared native row already applies its fullscreen scale.
        for (const [property, selector, dimension] of [
            ["--bcac-thumb-size", ".pzp-ui-slider__handler-wrap", "width"],
            ["--bcac-track-height", ".pzp-ui-progress", "height"],
        ]) {
            const node = container.querySelector(selector);
            const value = node ? getComputedStyle(node)[dimension] : "";
            const size = Number.parseFloat(value);
            const next = Number.isFinite(size) && size > 0 && value.endsWith("px") ? value : "";
            if (controlEl.style.getPropertyValue(property) !== next) {
                if (next) controlEl.style.setProperty(property, next);
                else controlEl.style.removeProperty(property);
            }
        }
        // 2026-09-11: CHZZK's volume track and thumb stay white over the video in both themes.
        const fill = container.querySelector(".pzp-ui-progress__volume");
        const track = container.querySelector(".pzp-ui-progress__entire-background");
        for (const [property, node] of [
            ["--bcac-fill", fill],
            ["--bcac-track", track],
        ]) {
            const color = node ? getComputedStyle(node).backgroundColor : "";
            if (controlEl.style.getPropertyValue(property) !== color) controlEl.style.setProperty(property, color);
        }
    }

    function createButton() {
        injectButtonStyle();
        const button = document.createElement("button");
        button.id = BUTTON_ID;
        button.type = "button";
        syncButtonLabels(button);
        button.innerHTML = `
<ui-icon class="bcac-icon" aria-hidden="true">
  <svg class="bcac-icon-on" xmlns="http://www.w3.org/2000/svg" viewBox="-300 -300 1600 1600" focusable="false">
    <path fill="currentColor" d="M850 200C877.7 200 900 222.3 900 250V750C900 777.7 877.7 800 850 800S800 777.7 800 750V250C800 222.3 822.3 200 850 200ZM570 250C597.7 250 620 272.3 620 300V700C620 727.7 597.7 750 570 750S520 727.7 520 700V300C520 272.3 542.3 250 570 250ZM710 225C737.7 225 760 247.3 760 275V725C760 752.7 737.7 775 710 775S660 752.7 660 725V275C660 247.3 682.3 225 710 225ZM430 250C457.7 250 480 272.3 480 300V700C480 727.7 457.7 750 430 750S380 727.7 380 700V300C380 272.3 402.3 250 430 250ZM290 225C317.7 225 340 247.3 340 275V725C340 752.7 317.7 775 290 775S240 752.7 240 725V275C240 247.3 262.3 225 290 225ZM150 200C177.7 200 200 222.3 200 250V750C200 777.7 177.7 800 150 800S100 777.7 100 750V250C100 222.3 122.3 200 150 200Z"></path>
    <circle r="160" cx="900" cy="800" fill="#00ffa3"></circle>
  </svg>
  <svg class="bcac-icon-off" xmlns="http://www.w3.org/2000/svg" viewBox="-300 -300 1600 1600" focusable="false">
    <path fill="currentColor" d="M850 202.3C877.7 202.3 900 224.6 900 252.3V745.5C900 773.2 877.7 795.5 850 795.5S800 773.2 800 745.5V252.3C800 224.6 822.3 202.3 850 202.3ZM570 167.8C597.7 167.8 620 190.1 620 217.8V780C620 807.7 597.7 830 570 830S520 807.7 520 780V217.8C520 190.1 542.3 167.8 570 167.8ZM710 264.4C737.7 264.4 760 286.7 760 314.4V683.3C760 711 737.7 733.3 710 733.3S660 711 660 683.3V314.4C660 286.7 682.3 264.4 710 264.4ZM430 98.1C457.7 98.1 480 120.4 480 148.1V849.6C480 877.3 457.7 899.6 430 899.6S380 877.3 380 849.6V148.1C380 120.4 402.3 98.1 430 98.1ZM290 217.2C317.7 217.2 340 239.5 340 267.2V730.5C340 758.2 317.7 780.5 290 780.5S240 758.2 240 730.5V267.2C240 239.5 262.3 217.2 290 217.2ZM150 299.6C177.7 299.6 200 321.9 200 349.6V648.1C200 675.8 177.7 698.1 150 698.1S100 675.8 100 648.1V349.6C100 321.9 122.3 299.6 150 299.6Z"></path>
    <circle r="160" cx="900" cy="800" fill="#838285"></circle>
  </svg>
</ui-icon>
`;
        button.addEventListener(
            "click",
            (event) => {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation();
                if (!event.isTrusted) return;
                setCompressorActive(!compressorActive && featureEnabled());
            },
            true
        );
        buttonEl = button;
        return button;
    }

    function removeButton() {
        buttonEl?.remove();
        controlEl?.remove();
        controlEl = null;
        volumeSlider = null;
        buttonEl = null;
    }

    function ensureButton() {
        if (!featureEnabled() || !isPlaybackRoute()) {
            removeButton();
            return;
        }
        if (findExternalCompressor()) {
            removeButton();
            return;
        }
        const container = findVolumeControl();
        if (!container) {
            removeButton();
            return;
        }
        if (controlEl && !controlEl.contains(volumeSlider)) removeButton();
        const button = buttonEl || createButton();
        syncButtonClass(button, container);
        const control = controlEl || createControl(button);
        if (button.parentElement !== control) {
            CheeseSpanner.utils.removeClonedPlayerControls(control, BUTTON_ID);
            control.prepend(button);
        }
        if (control.parentElement !== container.parentElement) {
            CheeseSpanner.utils.removeClonedPlayerControls(container.parentElement, CONTROL_ID);
        }
        if (control.previousElementSibling !== container || control.parentElement !== container.parentElement) {
            container.insertAdjacentElement("afterend", control);
        }
        syncControlAppearance(container);
        syncButtonState(button);
    }

    function syncDisabledState() {
        removeButton();
        bypassActiveGraph();
    }

    function syncState() {
        if (!optionsReady || audioRecoveryStopped || stopIfContextLost()) return;
        syncBoostListener(boostEnabled() && isPlaybackRoute());
        if (!featureEnabled()) {
            removeButton();
            if (!audioContext) return;
        }
        const target = auxiliary ? auxiliaryTarget() : null;
        const video = auxiliary ? target?.video : targetVideo();
        if (activeVideo && activeVideo !== video) releaseActiveGraph();
        // Reused media still owns its source node. Adopt it before OFF/conflict paths restore bypass output.
        if (!activeVideo && usableVideo(video) && graphs.has(video)) activeVideo = video;
        if (auxiliary && !video) {
            auxiliaryReplay = null;
            removeButton();
            return;
        }
        if (boost) {
            if (
                !usableVideo(video) ||
                location.pathname !== boost.path ||
                video.volume < 1 ||
                compressorEnabled() ||
                findExternalCompressor() ||
                isNativeAdBreakActive()
            ) {
                clearBoost();
            } else if (boost.pending && audioContext?.state === "running") {
                applyBoost();
            }
        }
        if (!featureEnabled()) {
            if (!boost) bypassActiveGraph();
            return;
        }
        if (!stateReady) {
            // Reading also registers a tab snapshot; browse-only pages must wait for playback entry.
            if (isPlaybackRoute()) void restoreCompressorState();
            return;
        }
        if (auxiliary && auxiliaryReplay !== target.media.videoNo) {
            // Seed each new replay from the tab's remembered choice, then let its controls work independently.
            const remembered = readMainSelection();
            if (!remembered) return;
            auxiliaryReplay = target.media.videoNo;
            compressorActive = remembered.active;
            compressorVolume = normalizeCompressorVolume(remembered.volume);
        }
        if (findExternalCompressor()) {
            endOutputHold(true);
            removeButton();
            bypassActiveGraph();
            return;
        }
        ensureButton();
        if (!isPlaybackRoute() && (auxiliary || !graphs.has(video) || !isVideoInPictureInPicture(video))) {
            bypassActiveGraph();
            return;
        }
        if (!usableVideo(video)) {
            syncButtonState();
            return;
        }
        if (!compressorEnabled()) {
            const existing = graphs.get(video);
            if (existing && !existing.failed && !boost) {
                activeVideo = video;
                connectGraph(existing, "bypass");
                resumeContext();
            }
            syncButtonState();
            return;
        }
        activeVideo = video;
        const graph = graphFor(video);
        if (!graph || graph.failed) {
            syncButtonState();
            return;
        }
        applyGraphOptions(graph);
        if (!connectGraph(graph, "compressed")) markFailed(video, graph);
        resumeContext();
        syncButtonState();
    }

    function isOwnButtonMutation(mutation) {
        // 실제 상태·스타일 변경으로 생긴 자기 mutation이 sync를 다시 깨우지 않게 한다.
        if (!controlEl || !(mutation.target instanceof Node)) return false;
        return mutation.target === controlEl || controlEl.contains(mutation.target);
    }

    function stopPlayerWatch() {
        syncBoostListener(false);
        scheduleSync.cancel();
        domObserver?.disconnectAll();
        domObserver = null;
        removePageChangeDetection?.();
        removePageChangeDetection = null;
        // MediaElementSource를 이미 만든 영상은 원래 출력으로 되돌릴 수 없다.
        // 우회 출력과 복귀 시 오디오 재개, 최종 문서 종료 때의 정리는 계속 유지한다.
        if (!audioContext) {
            window.removeEventListener("pagehide", handlePageHide, true);
            window.removeEventListener("pageshow", handlePageShow, true);
        }
    }

    function installRuntime() {
        if (
            domObserver ||
            !optionsReady ||
            (!featureEnabled() && !boostEnabled()) ||
            audioRecoveryStopped ||
            stopIfContextLost()
        )
            return;
        if (!removePageChangeDetection) {
            removePageChangeDetection = startPageChangeDetection(() => {
                if (stopIfContextLost()) return;
                syncBoostListener(boostEnabled() && isPlaybackRoute());
                if (isPlaybackRoute()) syncState();
                else {
                    removeButton();
                    // The same video gets its PiP class after the route notification.
                    scheduleSync();
                }
            });
        }
        window.addEventListener("pagehide", handlePageHide, true);
        window.addEventListener("pageshow", handlePageShow, true);
        domObserver = createMutationObserverSync({
            feature: "볼륨 표시",
            // childList만으로는 플레이어 지연 로드를 놓친다: 컨트롤이 DOM에 들어온 뒤
            // 상태 변화가 class 토글로만 일어나면 재동기화 기회가 없어 버튼이 영영 안 생긴다.
            options: {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ["class", "style", "hidden", "aria-hidden"],
            },
            onMutations(mutations) {
                if (stopIfContextLost()) return;
                if (boost && !boost.video.isConnected) releaseActiveGraph();
                if (!featureEnabled() && !boost) return;
                const auxiliaryPlayer = auxiliary ? auxiliaryTarget()?.player : null;
                if (auxiliary && !auxiliaryPlayer) return;
                if (
                    controlEl &&
                    (!controlEl.isConnected ||
                        buttonEl?.parentElement !== controlEl ||
                        !controlEl.contains(volumeSlider))
                ) {
                    scheduleSync();
                    return;
                }
                if (
                    playerMutations(mutations).some(
                        (mutation) =>
                            (!auxiliary || auxiliaryPlayer.contains(mutation.target)) &&
                            (auxiliary ||
                                !(mutation.target instanceof Element) ||
                                !mutation.target.closest("[data-bcvm-video-no]")) &&
                            !isOwnButtonMutation(mutation) &&
                            (mutationMatchesSelector(mutation, MEDIA_CONTROL_SELECTOR) ||
                                (boost &&
                                    mutationMatchesSelector(
                                        mutation,
                                        "#preAdPlayerWrapper, #midAdPlayerWrapper, .pzp-pc--adbreak"
                                    )) ||
                                (mutation.target instanceof Element &&
                                    mutation.target.closest(VOLUME_CONTROL_SELECTOR) &&
                                    mutationMatchesSelector(
                                        mutation,
                                        ".pzp-ui-slider__handler-wrap, .pzp-ui-progress"
                                    )))
                    )
                ) {
                    scheduleSync();
                }
            },
            onBodyReady: syncState,
        });
    }

    bindFeatureOptions((options) => {
        if (stopIfContextLost()) return;
        if (featureOptions.audioCompressorEnabled !== options.audioCompressorEnabled) endOutputHold(true);
        featureOptions = options;
        optionsReady = true;
        const clamped = normalizeCompressorVolume(compressorVolume);
        if (clamped !== compressorVolume) {
            compressorVolume = clamped;
            if (stateReady && !auxiliary) saveCompressorState();
        }
        if (!featureEnabled() && !boostEnabled() && (!audioContext || !auxiliary)) {
            stopPlayerWatch();
            syncDisabledState();
            return;
        }
        installRuntime();
        syncState();
    });

    onReady(() => {
        installRuntime();
        syncState();
    });
    const readSelection = () => (stateReady ? { active: compressorActive, volume: compressorVolume } : null);
    function onAuxiliaryChange() {
        if (stopIfContextLost()) return;
        if (auxiliary) return syncState();
        for (const { index } of CheeseSpanner.vodMultiview?.getAuxiliaries() || []) {
            if (!auxiliaryViews.has(index))
                auxiliaryViews.set(index, installCompressor(index, readSelection, outputChanges));
        }
    }
    document.addEventListener(AUXILIARY, onAuxiliaryChange);
    if (auxiliary) return output;
})();
