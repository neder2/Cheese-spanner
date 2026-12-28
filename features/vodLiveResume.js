/**
 * features/vodLiveResume.js — 다시보기 재생바 위에 로컬 생방송 시청이 끊긴 지점을 핀으로 표시하고,
 *   해당 위치로 이동하거나 도달하면 핀을 제거한다.
 *
 * 실행 컨텍스트: https://chzzk.naver.com/video/{videoNo}의 isolated world 콘텐츠 스크립트.
 * 하는 일:
 *   - 공용 vodDetailStore·vodTimeline·vodLiveResumeModel로 현재 다시보기와 로컬 라이브 시청 기록을 대조한다.
 *   - 유효한 끊긴 지점이 있으면 .pzp-pc__progress-slider 앞에 확장 소유 핀 레이어를 붙여 위치 핀을 표시한다.
 *     (slider.after에 두지 않아 vodComments/chapters.js의 인접 형제 선택자와 충돌하지 않는다.)
 *   - 네이티브 시작 위치(watchTimeline·currentTime)를 자동으로 덮어쓰지 않는다.
 *   - 신뢰된 핀 클릭 또는 재생/탐색 도달 시 핀을 제거하고 일반 탭 local에 소비 상태를 기록한다.
 * 의존: CheeseSpannerSettings, CheeseSpanner.utils, CheeseSpanner.vodTimeline,
 *   CheeseSpanner.vodDetailStore, CheeseSpanner.vodLiveResumeModel.
 * 옵션 키: vodLiveResumeEnabled.
 * DOM 마커: #cheese-spanner-vod-live-resume-layer, #cheese-spanner-vod-live-resume-pin, data-bclr-pin.
 */
(() => {
    "use strict";

    const STYLE_ID = "cheese-spanner-vod-live-resume-style";
    const LAYER_ID = "cheese-spanner-vod-live-resume-layer";
    const PIN_ID = "cheese-spanner-vod-live-resume-pin";
    const CONSUMED_KEY_PREFIX = "cheese-spanner:vod-live-resume-consumed:";
    const SLIDER_SELECTOR = ".pzp-pc__bottom > .pzp-pc__progress-slider";
    const SLIDER_TRACK_SELECTOR = ".pzp-ui-slider__wrap";
    const SLIDER_BAR_BG_SELECTOR = ".pzp-ui-progress__wrap .pzp-ui-progress__bg";
    const SLIDER_BAR_FALLBACK_SELECTOR = ".pzp-ui-progress__wrap .pzp-ui-progress";
    const PLAYER_STATE_BLOCKED_SELECTOR = ".pzp-pc--adbreak, .pzp-pc--beforeplay, .pzp-pc--ended";
    const RELEVANT_DOM_SELECTOR = "#player_layout, .pzp-pc, .pzp-pc__bottom, .pzp-pc__progress-slider, video";
    const MEDIA_EVENTS = ["loadedmetadata", "durationchange", "timeupdate", "seeked", "emptied", "playing"];
    const DOM_SYNC_THROTTLE_MS = 100;
    const FETCH_TIMEOUT_MS = 8000;
    const METADATA_RETRY_DELAYS_MS = Object.freeze([5000, 30000]);

    const {
        bindFeatureOptions,
        createMutationObserverSync,
        createThrottledDomSync,
        getKstParts,
        getMainVideoElement,
        getVodVideoNoFromPath,
        injectStyleOnce,
        mutationMatchesSelector,
        normalizeChzzkVideoNo,
        onReady,
        pad2,
        startPageChangeDetection,
        startStorageChangeListener,
        storageGet,
        watchHistoryStorage,
        storageSet,
    } = CheeseSpanner.utils;
    const { resolveSegmentStartInfo } = CheeseSpanner.vodTimeline;
    const { fetchVideoDetail, getWatchHistorySnapshot, invalidateWatchHistorySnapshot } = CheeseSpanner.vodDetailStore;
    const { getDetailChannelId, computeLiveResumePin, shouldConsumePinAtPosition, shouldHidePinForInitialPosition } =
        CheeseSpanner.vodLiveResumeModel;

    // 썸네일·영상 위 오버레이는 치지직 테마와 무관한 고정 고대비 색을 유지한다(features/AGENTS.md).
    const STYLE = `
.pzp-pc .pzp-pc__bottom > #${LAYER_ID}{
  position:absolute;
  inset-inline:0;
  height:0;
  z-index:3;
  pointer-events:none;
  direction:ltr;
  opacity:0;
  visibility:hidden;
  transition:opacity 180ms ease;
}
.pzp-pc.pzp-pc--controls:not(.pzp-pc--adbreak, .pzp-pc--dialog, .pzp-pc--beforeplay, .pzp-pc--ended)
  .pzp-pc__bottom > #${LAYER_ID}{
  opacity:1;
  visibility:visible;
}
#${PIN_ID}{
  position:absolute;
  bottom:2px;
  left:var(--bclr-pin-percent, 0%);
  transform:translateX(-50%);
  transform-origin:50% 100%;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  width:26px;
  height:26px;
  margin:0;
  padding:2px 4px 1px;
  border:0;
  border-radius:8px;
  background:transparent;
  cursor:pointer;
  pointer-events:auto;
  appearance:none;
  box-sizing:border-box;
  transition:transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
}
#${PIN_ID}:is(:hover, :focus-visible){
  transform:translateX(-50%) translateY(-2px) scale(1.08);
}
#${PIN_ID}:active{
  transform:translateX(-50%) translateY(0) scale(0.96);
  transition-duration:80ms;
}
#${PIN_ID}:focus-visible{
  outline:2px solid #00ffa3;
  outline-offset:2px;
}
#${PIN_ID} svg{
  display:block;
  width:18px;
  height:22px;
  overflow:visible;
  filter:drop-shadow(0 2px 4px rgba(0,0,0,0.65));
  transition:filter 160ms ease;
  pointer-events:none;
}
#${PIN_ID}:is(:hover, :focus-visible) svg{
  filter:drop-shadow(0 4px 7px rgba(0,0,0,0.72));
}
#${LAYER_ID} .bclr-pin-anchor{
  position:absolute;
  top:0;
  left:var(--bclr-pin-percent, 0%);
  transform:translateX(-50%);
  width:2px;
  height:var(--bclr-track-height, 5px);
  border-radius:0;
  background:#00ffa3;
  pointer-events:none;
}
#${LAYER_ID} .bclr-pin-tooltip{
  position:absolute;
  bottom:35px;
  left:clamp(min(9.5rem, 45%), var(--bclr-pin-percent, 50%), max(calc(100% - 9.5rem), 55%));
  transform:translateX(-50%) translateY(4px);
  display:inline-flex;
  align-items:center;
  gap:6px;
  max-width:min(22rem, calc(100% - 16px));
  padding:6px 10px;
  border:1px solid rgba(0,255,163,0.32);
  border-radius:8px;
  background:rgba(20,21,23,0.94);
  backdrop-filter:blur(8px);
  -webkit-backdrop-filter:blur(8px);
  color:#ffffff;
  font-family:inherit;
  font-size:12px;
  font-weight:500;
  line-height:1.35;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  font-variant-numeric:tabular-nums;
  box-shadow:0 6px 16px rgba(0,0,0,0.48);
  pointer-events:none;
  opacity:0;
  visibility:hidden;
  transition:opacity 150ms ease, transform 160ms cubic-bezier(0.22, 1, 0.36, 1), visibility 150ms ease;
}
#${LAYER_ID} .bclr-pin-dot{
  width:6px;
  height:6px;
  border-radius:50%;
  background:#00ffa3;
  flex:0 0 auto;
}
#${LAYER_ID} .bclr-pin-label{
  color:#dfe2ea;
  font-weight:500;
}
#${LAYER_ID} .bclr-pin-time{
  color:#00ffa3;
  font-weight:700;
  letter-spacing:0.01em;
}
#${LAYER_ID} .bclr-pin-meta{
  color:#9da5b6;
  font-size:11px;
  font-weight:500;
}
#${PIN_ID}:is(:hover, :focus-visible) ~ .bclr-pin-tooltip{
  opacity:1;
  visibility:visible;
  transform:translateX(-50%) translateY(0);
}
@media (prefers-reduced-motion:reduce){
  .pzp-pc .pzp-pc__bottom > #${LAYER_ID},
  #${PIN_ID},
  #${PIN_ID} svg,
  #${LAYER_ID} .bclr-pin-anchor,
  #${LAYER_ID} .bclr-pin-tooltip{
    transition:none;
  }
}
`;

    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let runtimeInstalled = false;
    let removePageChangeDetection = null;
    let removeStorageChangeListener = null;
    let removeWatchHistoryResume = null;
    let domObserver = null;
    let playerObserver = null;
    let resizeObserver = null;
    let lastUrl = location.href;

    let currentVideoNo = "";
    let currentDetail = null;
    let currentStartInfo = null;
    let currentHistorySnapshot = null;
    let historyRevision = 0;
    let pinCalculation = null;
    let metadataState = "idle";
    let metadataToken = 0;
    let metadataAbortController = null;
    let metadataRetryTimer = 0;
    let metadataRetryCount = 0;

    let consumedReady = false;
    let consumed = false;
    let consumedGeneration = 0;
    let initialPositionEvaluated = false;
    let activePin = null;
    let pinRendered = false;
    let previousVideoMedia = null;

    let attachedPlayer = null;
    let attachedSlider = null;
    let attachedBar = null;
    let attachedMedia = null;
    let layerEl = null;
    let pinButtonEl = null;
    let tooltipTimeEl = null;
    let tooltipMetaEl = null;

    const scheduleSync = createThrottledDomSync(syncLiveResumePin, DOM_SYNC_THROTTLE_MS, "이어보기 핀");

    function isFeatureEnabled() {
        return featureOptions.vodLiveResumeEnabled === true;
    }

    function isVodRoute() {
        return Boolean(getVodVideoNoFromPath());
    }

    function getConsumedKey(videoNo) {
        const id = normalizeChzzkVideoNo(videoNo);
        return id && !globalThis.chrome?.extension?.inIncognitoContext ? CONSUMED_KEY_PREFIX + id : "";
    }

    function formatDuration(seconds) {
        const total = Math.max(0, Math.floor(Number(seconds) || 0));
        const s = total % 60;
        const m = Math.floor(total / 60) % 60;
        const h = Math.floor(total / 3600);
        return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
    }

    function formatKstShortTime(ms) {
        const parts = getKstParts(ms);
        return `${pad2(parts.hours)}:${pad2(parts.minutes)}`;
    }

    function abortMetadataRequest() {
        if (!metadataAbortController) return;
        metadataAbortController.abort();
        metadataAbortController = null;
    }

    function clearMetadataRetry() {
        if (!metadataRetryTimer) return;
        clearTimeout(metadataRetryTimer);
        metadataRetryTimer = 0;
    }

    function removePinLayer() {
        layerEl?.remove();
        document.getElementById(LAYER_ID)?.remove();
        layerEl = null;
        pinButtonEl = null;
        tooltipTimeEl = null;
        tooltipMetaEl = null;
        pinRendered = false;
    }

    function detachPlayerTargets() {
        playerObserver?.disconnect();
        attachedPlayer = null;
        resizeObserver?.disconnect();
        attachedSlider = null;
        attachedBar = null;
        if (attachedMedia) {
            for (const type of MEDIA_EVENTS) attachedMedia.removeEventListener(type, handleMediaEvent, true);
            attachedMedia = null;
        }
    }

    function resetVideoState({ keepPreviousMedia = false } = {}) {
        clearMetadataRetry();
        abortMetadataRequest();
        removePinLayer();
        metadataRetryCount = 0;
        metadataState = "idle";
        metadataToken += 1;
        consumedGeneration += 1;
        currentDetail = null;
        currentStartInfo = null;
        currentHistorySnapshot = null;
        pinCalculation = null;
        consumedReady = false;
        consumed = false;
        initialPositionEvaluated = false;
        activePin = null;
        if (!keepPreviousMedia) previousVideoMedia = null;
    }

    function persistConsumed(videoNo) {
        const key = getConsumedKey(videoNo);
        const local = globalThis.chrome?.storage?.local;
        if (!key || !local) return;
        storageSet(local, { [key]: true }).catch(() => {});
    }

    function consumeCurrentPin({ persist = true } = {}) {
        const videoNo = currentVideoNo;
        consumed = true;
        activePin = null;
        removePinLayer();
        if (persist && videoNo) persistConsumed(videoNo);
    }

    function readConsumedState(videoNo) {
        const generation = ++consumedGeneration;
        const key = getConsumedKey(videoNo);
        const local = globalThis.chrome?.storage?.local;
        if (!key || !local) {
            consumedReady = true;
            consumed = false;
            return;
        }
        consumedReady = false;
        consumed = false;
        storageGet(local, key).then(
            (values) => {
                if (generation !== consumedGeneration || currentVideoNo !== videoNo) return;
                consumed = values?.[key] === true;
                consumedReady = true;
                scheduleSync();
            },
            () => {
                if (generation !== consumedGeneration || currentVideoNo !== videoNo) return;
                consumed = false;
                consumedReady = true;
                scheduleSync();
            }
        );
    }

    function scheduleMetadataRetry(videoNo, token) {
        if (metadataRetryTimer || metadataRetryCount >= METADATA_RETRY_DELAYS_MS.length) return;
        const delayMs = METADATA_RETRY_DELAYS_MS[metadataRetryCount];
        metadataRetryCount += 1;
        metadataRetryTimer = setTimeout(() => {
            metadataRetryTimer = 0;
            if (metadataToken !== token || currentVideoNo !== videoNo || metadataState !== "error") return;
            if (!runtimeInstalled || !isFeatureEnabled() || !isVodRoute()) return;
            loadVideoMetadata(videoNo);
        }, delayMs);
    }

    function loadVideoMetadata(videoNo) {
        abortMetadataRequest();
        const controller = new AbortController();
        metadataAbortController = controller;
        const { signal } = controller;
        const token = ++metadataToken;
        metadataState = "loading";
        currentDetail = null;
        currentStartInfo = null;
        activePin = null;

        fetchVideoDetail(videoNo, { signal, timeoutMs: FETCH_TIMEOUT_MS })
            .then(async (detail) => {
                if (signal.aborted || metadataToken !== token || currentVideoNo !== videoNo) return;
                if (!detail) {
                    metadataState = "unavailable";
                    scheduleSync();
                    return;
                }
                currentDetail = detail;
                const initialRevision = historyRevision;
                const [startInfo, historySnapshot] = await Promise.all([
                    resolveSegmentStartInfo(detail, {
                        fetchDetail: (olderNo, options) =>
                            fetchVideoDetail(olderNo, {
                                signal: options?.signal || signal,
                                timeoutMs: FETCH_TIMEOUT_MS,
                            }),
                        signal,
                    }),
                    getWatchHistorySnapshot(getDetailChannelId(detail)).catch(() => null),
                ]);
                if (metadataToken !== token || currentVideoNo !== videoNo) return;
                currentStartInfo = startInfo;
                if (historyRevision === initialRevision) currentHistorySnapshot = historySnapshot;
                metadataState = "ready";
                scheduleSync();
            })
            .catch(() => {
                if (metadataToken !== token || currentVideoNo !== videoNo) return;
                currentDetail = null;
                currentStartInfo = null;
                metadataState = "error";
                scheduleMetadataRetry(videoNo, token);
                scheduleSync();
            })
            .finally(() => {
                if (metadataAbortController === controller) metadataAbortController = null;
            });
    }

    function ensureVideoLoaded(videoNo) {
        if (currentVideoNo === videoNo) return;
        const nextPreviousMedia =
            currentVideoNo && videoNo && attachedMedia
                ? { element: attachedMedia, source: attachedMedia.currentSrc }
                : null;
        currentVideoNo = videoNo;
        resetVideoState({ keepPreviousMedia: true });
        previousVideoMedia = nextPreviousMedia;
        if (!videoNo) return;
        readConsumedState(videoNo);
        loadVideoMetadata(videoNo);
    }

    function findPlayerContext() {
        const mainVideo = getMainVideoElement();
        if (!(mainVideo instanceof HTMLVideoElement) || !mainVideo.isConnected) {
            return { player: null, slider: null, media: null };
        }
        const player = mainVideo.closest(".pzp-pc");
        if (!(player instanceof HTMLElement) || player.closest("[data-bcvm]")) {
            return { player: null, slider: null, media: null };
        }
        const slider = player.querySelector(SLIDER_SELECTOR);
        if (!(slider instanceof HTMLElement) || !slider.isConnected || !slider.parentElement) {
            return { player, slider: null, media: mainVideo };
        }
        return { player, slider, media: mainVideo };
    }

    function syncPlayerTargets() {
        const { player, slider, media } = findPlayerContext();

        if (attachedPlayer !== player) {
            playerObserver?.disconnect();
            attachedPlayer = player;
            if (player) {
                playerObserver ??= new MutationObserver(() => scheduleSync());
                playerObserver.observe(player, { attributes: true, attributeFilter: ["class"] });
            }
        }

        if (attachedSlider !== slider) {
            removePinLayer();
            resizeObserver?.disconnect();
            attachedSlider = slider;
            attachedBar = null;
            if (slider && typeof ResizeObserver === "function") {
                resizeObserver ??= new ResizeObserver(positionPinLayer);
                resizeObserver.observe(slider);
            }
        }

        if (attachedMedia !== media) {
            if (attachedMedia) {
                for (const type of MEDIA_EVENTS) attachedMedia.removeEventListener(type, handleMediaEvent, true);
            }
            attachedMedia = media;
            if (media) {
                for (const type of MEDIA_EVENTS) media.addEventListener(type, handleMediaEvent, true);
            }
        }
    }

    function isStillPreviousVideoStream(media) {
        if (!previousVideoMedia) return false;
        if (media && previousVideoMedia.element === media && previousVideoMedia.source === media.currentSrc) {
            return true;
        }
        if (media) previousVideoMedia = null;
        return false;
    }

    function isPlayerBlocked(player) {
        return !(player instanceof HTMLElement) || player.matches(PLAYER_STATE_BLOCKED_SELECTOR);
    }

    function handleMediaEvent(event) {
        if (!runtimeInstalled || !isFeatureEnabled() || !isVodRoute()) return;
        const media = attachedMedia;
        if (!(media instanceof HTMLVideoElement) || event.target !== media) return;
        if (event.type === "loadedmetadata" || event.type === "emptied") {
            if (previousVideoMedia?.element === media) previousVideoMedia = null;
        }
        if (
            (event.type === "seeked" || event.type === "timeupdate") &&
            pinRendered &&
            activePin &&
            !consumed &&
            !isStillPreviousVideoStream(media) &&
            !isPlayerBlocked(attachedPlayer) &&
            shouldConsumePinAtPosition(activePin, media.currentTime)
        ) {
            consumeCurrentPin({ persist: true });
            return;
        }
        scheduleSync();
    }

    function stopPinKeyPropagation(event) {
        if (event.key === " " || event.key === "Enter") event.stopPropagation();
    }

    function stopPinPointerPropagation(event) {
        event.stopPropagation();
    }

    function handlePinClick(event) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.isTrusted) return;
        if (
            !runtimeInstalled ||
            !isFeatureEnabled() ||
            !pinButtonEl?.isConnected ||
            !activePin ||
            activePin.videoNo !== currentVideoNo ||
            currentVideoNo !== getVodVideoNoFromPath() ||
            isPlayerBlocked(attachedPlayer)
        ) {
            return;
        }
        const media = getMainVideoElement();
        if (!(media instanceof HTMLVideoElement) || media !== attachedMedia || isStillPreviousVideoStream(media)) {
            return;
        }
        const duration = Number(media.duration);
        const maxTarget = Number.isFinite(duration) && duration > 1 ? duration - 1 : duration;
        const target =
            Number.isFinite(maxTarget) && maxTarget >= 0
                ? Math.min(activePin.seekTargetSeconds, maxTarget)
                : activePin.seekTargetSeconds;
        try {
            media.currentTime = Math.max(0, target);
            media.dispatchEvent(new Event("cheese-spanner:vod-user-seek", { bubbles: true }));
        } catch (_) {
            return;
        }
        consumeCurrentPin({ persist: true });
    }

    function createSvgElement(tag, attrs) {
        const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
        for (const [key, value] of Object.entries(attrs)) {
            el.setAttribute(key, value);
        }
        return el;
    }

    function createPinSvg() {
        const svg = createSvgElement("svg", {
            viewBox: "0 0 20 24",
            fill: "none",
            "aria-hidden": "true",
        });

        const body = createSvgElement("path", {
            d: "M10 1.25C5.444 1.25 1.75 4.944 1.75 9.5C1.75 14.3 6.95 19.35 9.18 22.05C9.61 22.57 10.39 22.57 10.82 22.05C13.05 19.35 18.25 14.3 18.25 9.5C18.25 4.944 14.556 1.25 10 1.25Z",
            fill: "#00ffa3",
            stroke: "#0e0f10",
            "stroke-width": "1.35",
            "stroke-linejoin": "round",
        });

        const hole = createSvgElement("circle", {
            cx: "10",
            cy: "9.5",
            r: "3.2",
            fill: "#0e0f10",
        });

        svg.append(body, hole);
        return svg;
    }

    function findSliderBarElement(slider, track) {
        if (!slider) return null;
        const bgBars = slider.querySelectorAll(SLIDER_BAR_BG_SELECTOR);
        const bars = bgBars.length > 0 ? bgBars : slider.querySelectorAll(SLIDER_BAR_FALLBACK_SELECTOR);
        if (bars.length === 1) return bars[0];
        if (bars.length > 1 && activePin && track) {
            const trackRect = track.getBoundingClientRect();
            if (trackRect.width > 0) {
                const targetX = trackRect.left + trackRect.width * activePin.ratio;
                for (const bar of bars) {
                    const rect = bar.getBoundingClientRect();
                    if (rect.width > 0 && targetX >= rect.left - 1 && targetX <= rect.right + 1) return bar;
                }
            }
        }
        return bars[0] || track || slider;
    }

    function syncObservedBar(bar) {
        if (attachedBar === bar) return;
        if (attachedBar && attachedBar !== attachedSlider) {
            resizeObserver?.unobserve(attachedBar);
        }
        attachedBar = bar;
        if (attachedBar && attachedBar !== attachedSlider && typeof ResizeObserver === "function") {
            resizeObserver ??= new ResizeObserver(positionPinLayer);
            resizeObserver.observe(attachedBar);
        }
    }

    function positionPinLayer() {
        if (!layerEl?.isConnected || !attachedSlider?.isConnected || !attachedSlider.parentElement) return;
        const bottom = attachedSlider.parentElement;
        const track = attachedSlider.querySelector(SLIDER_TRACK_SELECTOR) || attachedSlider;
        // .pzp-ui-progress__entire-background는 호버 시 전환 없이 즉시 커지므로,
        // 실제 height 전환(.1s ease-in)이 적용되는 .pzp-ui-progress__wrap 내부의 __bg를 추적한다.
        const bar = findSliderBarElement(attachedSlider, track);
        syncObservedBar(bar);
        const bottomRect = bottom.getBoundingClientRect();
        const trackRect = track.getBoundingClientRect();
        const barRect = bar.getBoundingClientRect();
        if (bottomRect.width > 0 && trackRect.width > 0) {
            const verticalRect = barRect.height > 0 ? barRect : trackRect;
            layerEl.style.top = `${(verticalRect.top - bottomRect.top).toFixed(2)}px`;
            layerEl.style.left = `${(trackRect.left - bottomRect.left).toFixed(2)}px`;
            layerEl.style.right = "auto";
            layerEl.style.width = `${trackRect.width.toFixed(2)}px`;
            if (verticalRect.height > 0) {
                layerEl.style.setProperty("--bclr-track-height", `${verticalRect.height.toFixed(2)}px`);
            }
            return;
        }
        layerEl.style.top = `${attachedSlider.offsetTop}px`;
        layerEl.style.left = "0";
        layerEl.style.right = "0";
        layerEl.style.width = "";
        layerEl.style.removeProperty("--bclr-track-height");
    }

    function renderPin(pin) {
        if (!attachedSlider?.isConnected || !attachedSlider.parentElement) return;
        injectStyleOnce(STYLE_ID, STYLE);

        if (!layerEl?.isConnected) {
            document.getElementById(LAYER_ID)?.remove();
            layerEl = document.createElement("div");
            layerEl.id = LAYER_ID;
            layerEl.setAttribute("data-bclr-layer", "1");

            pinButtonEl = document.createElement("button");
            pinButtonEl.id = PIN_ID;
            pinButtonEl.type = "button";
            pinButtonEl.setAttribute("data-bclr-pin", "1");
            pinButtonEl.append(createPinSvg());
            pinButtonEl.addEventListener("pointerdown", stopPinPointerPropagation);
            pinButtonEl.addEventListener("mousedown", stopPinPointerPropagation);
            pinButtonEl.addEventListener("keydown", stopPinKeyPropagation);
            pinButtonEl.addEventListener("keyup", stopPinKeyPropagation);
            pinButtonEl.addEventListener("click", handlePinClick);

            const anchor = document.createElement("span");
            anchor.className = "bclr-pin-anchor";
            anchor.setAttribute("aria-hidden", "true");

            const tooltip = document.createElement("span");
            tooltip.className = "bclr-pin-tooltip";
            tooltip.setAttribute("aria-hidden", "true");
            const dot = document.createElement("span");
            dot.className = "bclr-pin-dot";
            const label = document.createElement("span");
            label.className = "bclr-pin-label";
            label.textContent = "생방 이어보기";
            tooltipTimeEl = document.createElement("span");
            tooltipTimeEl.className = "bclr-pin-time";
            tooltipMetaEl = document.createElement("span");
            tooltipMetaEl.className = "bclr-pin-meta";
            tooltip.append(dot, label, tooltipTimeEl, tooltipMetaEl);

            layerEl.append(pinButtonEl, anchor, tooltip);
        }

        // slider.before로 배치해 vodComments/chapters.js의 `[data-bcvc-chapter-slider] + [data-bcvc-chapter-controls]`를 유지한다.
        if (layerEl.parentElement !== attachedSlider.parentElement || layerEl.nextElementSibling !== attachedSlider) {
            attachedSlider.before(layerEl);
        }

        const percent = `${(pin.ratio * 100).toFixed(4)}%`;
        if (layerEl.style.getPropertyValue("--bclr-pin-percent") !== percent) {
            layerEl.style.setProperty("--bclr-pin-percent", percent);
        }

        const cutoffText = formatDuration(pin.cutoffSeconds);
        const kstText = formatKstShortTime(pin.cutoffMs);
        const metaText = `· 당시 ${kstText}`;
        const ariaLabel = `생방송 끊긴 지점 ${cutoffText}(당시 ${kstText})로 이동`;
        if (tooltipTimeEl && tooltipTimeEl.textContent !== cutoffText) tooltipTimeEl.textContent = cutoffText;
        if (tooltipMetaEl && tooltipMetaEl.textContent !== metaText) tooltipMetaEl.textContent = metaText;
        if (pinButtonEl.getAttribute("aria-label") !== ariaLabel) pinButtonEl.setAttribute("aria-label", ariaLabel);
        if (pinButtonEl.dataset.bclrCutoffSeconds !== String(pin.cutoffSeconds)) {
            pinButtonEl.dataset.bclrCutoffSeconds = String(pin.cutoffSeconds);
        }

        positionPinLayer();
        pinRendered = true;
    }

    function syncLiveResumePin() {
        if (!runtimeInstalled || !isFeatureEnabled() || !isVodRoute()) {
            currentVideoNo = "";
            resetVideoState();
            detachPlayerTargets();
            return;
        }

        const videoNo = getVodVideoNoFromPath();
        ensureVideoLoaded(videoNo);
        syncPlayerTargets();

        if (!consumedReady || consumed || metadataState !== "ready") {
            removePinLayer();
            return;
        }

        if (
            !attachedPlayer ||
            !attachedSlider?.isConnected ||
            !(attachedMedia instanceof HTMLVideoElement) ||
            !attachedMedia.isConnected ||
            isStillPreviousVideoStream(attachedMedia) ||
            isPlayerBlocked(attachedPlayer)
        ) {
            removePinLayer();
            return;
        }

        const mediaDuration = Number(attachedMedia.duration);
        if (!Number.isFinite(mediaDuration) || mediaDuration <= 0) {
            removePinLayer();
            return;
        }

        // 시간 진행·플레이어 DOM 변경은 도달 여부와 위치만 바꾼다. 일치하는 방송이 없던 경우도 재사용한다.
        if (
            pinCalculation?.token !== metadataToken ||
            pinCalculation.history !== currentHistorySnapshot ||
            pinCalculation.duration !== mediaDuration
        ) {
            pinCalculation = {
                token: metadataToken,
                history: currentHistorySnapshot,
                duration: mediaDuration,
                pin: computeLiveResumePin({
                    videoNo,
                    detail: currentDetail,
                    startInfo: currentStartInfo,
                    rawHistory: currentHistorySnapshot,
                    mediaDurationSeconds: mediaDuration,
                }),
            };
        }
        const pin = pinCalculation.pin;
        activePin = pin;
        if (!pin) {
            removePinLayer();
            return;
        }

        if (!initialPositionEvaluated) {
            initialPositionEvaluated = true;
            if (shouldHidePinForInitialPosition(pin, attachedMedia.currentTime)) {
                consumed = true;
                activePin = null;
                removePinLayer();
                return;
            }
        } else if (pinRendered && shouldConsumePinAtPosition(pin, attachedMedia.currentTime)) {
            consumeCurrentPin({ persist: true });
            return;
        }

        renderPin(pin);
    }

    function handlePageChange() {
        if (location.href === lastUrl) return;
        lastUrl = location.href;
        if (!isVodRoute()) {
            currentVideoNo = "";
            resetVideoState();
            detachPlayerTargets();
            return;
        }
        scheduleSync();
    }

    function refreshWatchHistory() {
        const revision = ++historyRevision;
        if (!isVodRoute() || !currentVideoNo || !currentDetail) return;
        const videoNo = currentVideoNo;
        const token = metadataToken;
        getWatchHistorySnapshot(getDetailChannelId(currentDetail))
            .then((snapshot) => {
                if (revision !== historyRevision || token !== metadataToken || currentVideoNo !== videoNo) return;
                if (snapshot?.entries && currentHistorySnapshot?.entries === snapshot.entries) return;
                currentHistorySnapshot = snapshot;
                pinCalculation = null;
                scheduleSync();
            })
            .catch(() => {
                // 조회 실패는 삭제 확인이 아니다. 다음 변경·복귀 조회가 성공할 때까지 기존 핀을 유지한다.
            });
    }

    function handleStorageChange(changes, areaName) {
        if (areaName !== "local" || !runtimeInstalled || !isFeatureEnabled()) return;

        if (watchHistoryStorage.changed(changes)) {
            invalidateWatchHistorySnapshot(changes);
            refreshWatchHistory();
        }

        if (currentVideoNo) {
            const consumedKey = getConsumedKey(currentVideoNo);
            if (consumedKey && changes[consumedKey]?.newValue === true) {
                consumed = true;
                activePin = null;
                removePinLayer();
            }
        }
    }

    function mutationCouldAffectPin(mutation) {
        const target = mutation.target instanceof Element ? mutation.target : mutation.target?.parentElement;
        if (target?.closest?.(`#${LAYER_ID}`)) return false;
        return mutationMatchesSelector(mutation, RELEVANT_DOM_SELECTOR);
    }

    function installRuntime() {
        if (runtimeInstalled) return;
        runtimeInstalled = true;
        removeWatchHistoryResume = CheeseSpanner.vodDetailStore.onWatchHistoryResume(refreshWatchHistory);
        lastUrl = location.href;
        if (!removePageChangeDetection) {
            removePageChangeDetection = startPageChangeDetection(handlePageChange);
        }
        if (!removeStorageChangeListener) {
            removeStorageChangeListener = startStorageChangeListener(handleStorageChange, "local");
        }
        if (!domObserver) {
            domObserver = createMutationObserverSync({
                feature: "이어보기 핀",
                onMutations(mutations) {
                    handlePageChange();
                    if (!isFeatureEnabled() || !isVodRoute()) return;
                    if (mutations.some(mutationCouldAffectPin)) scheduleSync();
                },
                onBodyReady() {
                    scheduleSync();
                },
            });
        }
        scheduleSync();
    }

    function teardownRuntime() {
        runtimeInstalled = false;
        removeWatchHistoryResume?.();
        removeWatchHistoryResume = null;
        currentVideoNo = "";
        resetVideoState();
        detachPlayerTargets();
        document.getElementById(STYLE_ID)?.remove();
        if (domObserver) {
            domObserver.disconnectAll?.();
            domObserver.disconnect();
            domObserver = null;
        }
        if (removeStorageChangeListener) {
            removeStorageChangeListener();
            removeStorageChangeListener = null;
        }
        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }
    }

    function applyOptions(options) {
        featureOptions = options;
        if (!isFeatureEnabled()) {
            teardownRuntime();
            return;
        }
        installRuntime();
        scheduleSync();
    }

    bindFeatureOptions(applyOptions);

    onReady(() => {
        if (isFeatureEnabled()) installRuntime();
    });
})();
