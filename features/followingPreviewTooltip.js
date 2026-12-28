/**
 * features/followingPreviewTooltip.js — 팔로잉과 라이브 목록의 호버 미리보기 재생·소리를 관리한다.
 *
 * 동작 위치: isolated world, 팔로잉 사이드바와 /lives·카테고리 라이브 목록.
 * 하는 일: 팔로잉 링크는 tooltip 미리보기를 띄우고, categoryTools가 필터 결과로 만든 복제 카드는
 *   auto-play-info의 실제 HLS를 썸네일 안에서 재생한다. 네이티브 목록 미리보기는 치지직 플레이어를
 *   그대로 사용한다. 옵션이 켜진 상태에서 우클릭하면 팔로잉은 소리를 토글하고 목록 미리보기는
 *   소리를 켜면서 CSS로 확대한다. 팔로잉 영상에는 소리 상태 아이콘과 전환 피드백을 표시하고,
 *   목록 영상에는 우클릭 동작 안내를 호버마다 1초만 표시한다. 페이지 이동·포인터 이탈·DOM 제거 시 정리한다.
 * 의존: 전역 CheeseSpannerSettings.normalizeOptions, CheeseSpanner.utils(bindFeatureOptions,
 *   cleanEntryTitle, compactSpaces, ensureUiTheme(선택), fetchJson, injectStyleOnce, normalizeChzzkImageUrl,
 *   normalizeChzzkMediaUrl, normSpace, onReady, parseChzzkDate, startPageChangeDetection,
 *   settingsStoreSet, touchMapEntry), vendor/hls.light.min.js가 제공하는 전역 window.Hls.
 * 옵션 키: followingPreviewTooltipEnabled, followingPreviewSoundEnabled,
 *   followingPreviewVolumePercent, livePreviewRightClickSoundEnabled.
 * DOM 마커: #cheese-spanner-following-preview 툴팁, data-bcfp-tooltip/data-bcfp-active/
 *   data-bcfp-player-mount/data-bcfp-player-state/data-bcfp-sound-feedback/data-bcfp-list-hint/
 *   data-bcfp-list-hint-surface 속성,
 *   .bcfp-* 클래스.
 * 통신: 우클릭으로 바꾼 팔로잉 소리 선호도를 chrome.storage.sync에 저장한다.
 *   livePreviewFastHoverPage.js에는 DOM attribute와 CustomEvent로 활성 상태를 전달한다.
 * 구조:
 *   - 상수/스타일: 셀렉터, 지연 시간, 캐시 TTL, STYLE_TEXT(툴팁 CSS) 정의.
 *   - fetchJson/텍스트 선택: 요청 취소 처리와 원본 메타데이터 문자열 선택. 날짜·제목·캐시는 공용 유틸 재사용.
 *   - DOM 추정: getImageUrl/resolveHoverInfo/extractDomMeta — 호버 링크에서 폴백 메타 추출.
 *   - API 메타: fetchPreviewMeta/fetchAutoPlayInfo/getPreviewMeta — live-detail·auto-play-info
 *     호출과 캐시(previewCache/pendingRequests).
 *   - 재생 소스 선택: selectHlsSource/getPlaybackSource — LLHLS 우선, HLS 그다음으로 고름.
 *   - 비디오 재생: startHlsPlayback/playVideo/requestPreviewVideo/stopPreviewPlayer — Hls
 *     인스턴스 부착, 볼륨/음소거 적용, 자동재생 실패 시 소리 배지 처리.
 *   - 렌더링: createMedia/createBody/renderPreview/positionTooltip — 툴팁 DOM 구성과 배치.
 *   - 이벤트 라이프사이클: scheduleOpen/openPreview/hidePreview/installListeners/
 *     uninstallListeners — 호버 오픈 지연, 옵션 on/off에 따른 리스너 설치·해제.
 */
(() => {
    const STYLE_ID = "cheese-spanner-following-preview-style";
    const TOOLTIP_ID = "cheese-spanner-following-preview";
    const TOOLTIP_ATTR = "data-bcfp-tooltip";
    const ACTIVE_ATTR = "data-bcfp-active";
    const HOVER_BRIDGE_ATTR = "data-bcfp-hover-bridge";
    const MULTIVIEW_LAYER_EVENT = "cheese-spanner:multiview-layer-change";
    const COLLAPSED_SOURCE_ROW_ATTR = "data-bcsf-source-row";
    const LIVE_LINK_SELECTOR = "a[href*='/live/']";
    const MAIN_CONTENT_SELECTOR = "main, [role='main'], #layout-body";
    const FOLLOWING_HREF_RE = /(^|\/)following(?:[/?#]|$)/i;
    const FOLLOWING_TEXT_RE = /\uD314\uB85C\uC789|following|follow/i;
    const SIDE_CONTAINER_SELECTOR = [
        "aside",
        "nav",
        "[class*='aside']",
        "[class*='sidebar']",
        "[class*='side_bar']",
        "[class*='navigation']",
        "[class*='following']",
        "[class*='follow']",
    ].join(", ");
    const DEDICATED_SIDE_CONTAINER_SELECTOR = [
        "aside",
        "[class*='aside']",
        "[class*='sidebar']",
        "[class*='side_bar']",
    ].join(", ");
    const ITEM_MARKER_RE = /(^|[\s_-])(item|channel|following|follow|live)([\s_-]|$)/i;
    const HIDDEN_TEXT_SELECTOR = ["script", "style", "noscript", "svg", "[hidden]", "[aria-hidden='true']"].join(", ");
    const VISUALLY_HIDDEN_TOKEN_RE = /(^|[\s_-])(blind|sr-only|screen-reader|visually-hidden|a11y-hidden)([\s_-]|$)/i;
    const THUMBNAIL_IMAGE_SELECTOR = [
        "img[src*='livecloud-thumb']",
        "img[src*='/thumbnail/image']",
        "img[data-src*='livecloud-thumb']",
        "img[data-src*='/thumbnail/image']",
        "[class*='thumb'] img[src], [class*='thumb'] img[data-src]",
        "[class*='thumbnail'] img[src], [class*='thumbnail'] img[data-src]",
        "[class*='live_image'] img[src], [class*='live_image'] img[data-src]",
        "[class*='liveImage'] img[src], [class*='liveImage'] img[data-src]",
        "img[class*='thumb'][src], img[class*='thumb'][data-src]",
        "img[class*='thumbnail'][src], img[class*='thumbnail'][data-src]",
        "img[class*='live_image'][src], img[class*='live_image'][data-src]",
        "img[class*='liveImage'][src], img[class*='liveImage'][data-src]",
    ].join(", ");
    const THUMBNAIL_MARKER_RE = /(^|[\s_-])(thumb|thumbnail|poster|live[_-]?image|live[_-]?thumb)([\s_-]|$)/i;
    const PROFILE_IMAGE_MARKER_RE =
        /(^|[\s_-])(avatar|profile|profile[_-]?image|image[_-]?profile|channel[_-]?image|channel[_-]?img)([\s_-]|$)|(?:avatar|profile|channel)Image/i;
    const DECORATIVE_IMAGE_MARKER_RE =
        /(^|[\s_-])(badge|verified|certified|certification|official|icon|mark|emblem|check)([\s_-]|$)|(?:verified|certified|official|badge|icon|mark)Image|\uC778\uC99D/i;
    const LIVE_THUMBNAIL_URL_RE = /(?:livecloud-thumb|\/thumbnail\/image|\/livecloud\/)/i;
    const LIVE_DETAIL_API_BASE = "https://api.chzzk.naver.com/service/v2/channels";
    const LIVE_AUTO_PLAY_API_BASE = "https://api.chzzk.naver.com/service/v1/live";
    const HOVER_OPEN_DELAY_MS = 0;
    const FAST_HOVER_CONFIG_EVENT = "cheese-spanner:live-preview-fast-hover-options";
    const FAST_HOVER_CONFIG_ATTR = "data-cheese-spanner-live-preview-fast-hover-options";
    const FOLLOWING_PREVIEW_FETCH_DELAY_MS = 100;
    const PREVIEW_PLAYBACK_DELAY_MS = 300;
    const PREVIEW_LIVE_SYNC_SECONDS = 3;
    const PREVIEW_MAX_LIVE_LATENCY_SECONDS = 15;
    const PREVIEW_MAX_HEIGHT = 480;
    const PREVIEW_FOCUS_MAX_HEIGHT = 1080;
    const PREVIEW_SOUND_VOLUME_DEFAULT = 15;
    const FETCH_TIMEOUT_MS = 8000;
    const CACHE_TTL_MS = 20000;
    const MAX_CACHE_ENTRIES = 80;
    const CARD_WIDTH = 460;
    const PLAYER_MOUNT_ATTR = "data-bcfp-player-mount";
    const PLAYER_STATE_ATTR = "data-bcfp-player-state";
    const FORCE_MUTED_ATTR = "data-bcfp-force-muted";
    const LIST_EXPANDED_ATTR = "data-bcfp-list-expanded";
    const LIST_HINT_ATTR = "data-bcfp-list-hint";
    const LIST_HINT_SURFACE_ATTR = "data-bcfp-list-hint-surface";
    const SOUND_FEEDBACK_ATTR = "data-bcfp-sound-feedback";
    const SOUND_FEEDBACK_DURATION_MS = 1000;
    const CATEGORY_CARD_ATTR = "data-bcgt-card";
    const CATEGORY_INJECTED_ATTR = "data-bcgt-injected";
    const CATEGORY_LIVE_ID_ATTR = "data-bcgt-live-id";
    const CATEGORY_CHANNEL_ID_ATTR = "data-bcgt-channel-id";
    const CATEGORY_PREVIEW_HOST_ATTR = "data-bcgt-live-preview-host";
    const CATEGORY_LIVE_ELAPSED_BADGE_ATTR = "data-bcgt-live-elapsed-badge";
    const ELAPSED_REFRESH_MS = 1000;
    const UNKNOWN_TITLE = "\uC81C\uBAA9 \uC5C6\uB294 \uB77C\uC774\uBE0C";
    const LOADING_TITLE = "\uBBF8\uB9AC\uBCF4\uAE30 \uBD88\uB7EC\uC624\uB294 \uC911";
    const ERROR_TITLE = "미리보기 불러오기 실패";
    // Colors, radii, the popover shadow and the bundled Pretendard face come from shared/uiTheme.js (--bct-*).
    // Marks drawn over the video or thumbnail keep fixed colors because they sit on the picture, not the theme.
    const STYLE_TEXT = `
#${TOOLTIP_ID}{
  position:fixed;
  left:0;
  top:0;
  display:none;
  width:${CARD_WIDTH}px;
  max-width:calc(100vw - 16px);
  overflow:hidden;
  border:1px solid var(--bct-border-alpha);
  border-radius:var(--bct-radius-md);
  background-color:var(--bct-bg);
  color:var(--bct-text);
  box-shadow:var(--bct-shadow);
  font-family:var(--bct-font);
  font-size:12px;
  line-height:1.35;
  z-index:2147483647;
  pointer-events:auto;
  box-sizing:border-box;
}
#${TOOLTIP_ID}[data-show="1"]{display:block;}
#${TOOLTIP_ID}[popover],[${HOVER_BRIDGE_ATTR}][popover]{inset:auto;margin:0;padding:0;max-height:none;}
#${TOOLTIP_ID}::backdrop,[${HOVER_BRIDGE_ATTR}]::backdrop{background:transparent;pointer-events:none;}
[${HOVER_BRIDGE_ATTR}="1"]{
  position:fixed;
  background:transparent;
  border:0;
  box-sizing:border-box;
  pointer-events:auto;
  z-index:2147483647;
}
#${TOOLTIP_ID} .bcfp-media{
  position:relative;
  aspect-ratio:16 / 9;
  overflow:hidden;
  background:#05070A;
}
#${TOOLTIP_ID} .bcfp-media img,
#${TOOLTIP_ID} video.bcfp-player{
  display:block;
  width:100%;
  height:100%;
}
#${TOOLTIP_ID} .bcfp-media img{
  object-fit:cover;
}
#${TOOLTIP_ID} video.bcfp-player{
  position:absolute;
  inset:0;
  border:0;
  background:#05070A;
  object-fit:cover;
}
#${TOOLTIP_ID} video.bcfp-player[${PLAYER_STATE_ATTR}="idle"],
#${TOOLTIP_ID} video.bcfp-player[${PLAYER_STATE_ATTR}="loading"],
#${TOOLTIP_ID} video.bcfp-player[${PLAYER_STATE_ATTR}="error"]{
  visibility:hidden;
}
[${CATEGORY_PREVIEW_HOST_ATTR}="1"]{
  position:relative;
  overflow:hidden;
  isolation:isolate;
}
[${CATEGORY_PREVIEW_HOST_ATTR}="1"] video.bcfp-list-player{
  position:absolute;
  inset:0;
  z-index:3;
  display:block;
  width:100%;
  height:100%;
  border:0;
  background:#05070A;
  object-fit:cover;
}
[${CATEGORY_PREVIEW_HOST_ATTR}="1"] video.bcfp-list-player[${PLAYER_STATE_ATTR}="idle"],
[${CATEGORY_PREVIEW_HOST_ATTR}="1"] video.bcfp-list-player[${PLAYER_STATE_ATTR}="loading"],
[${CATEGORY_PREVIEW_HOST_ATTR}="1"] video.bcfp-list-player[${PLAYER_STATE_ATTR}="error"]{
  visibility:hidden;
}
[${LIST_EXPANDED_ATTR}="1"]{
  position:relative !important;
  z-index:2147483646 !important;
  scale:1.45;
  transform-origin:var(--bcfp-expand-origin, center center);
  border-radius:var(--bct-radius-md);
  box-shadow:0 18px 48px rgba(0,0,0,0.38);
  transition:scale 120ms ease-out, box-shadow 120ms ease-out;
}
[${LIST_EXPANDED_ATTR}="1"] [${CATEGORY_LIVE_ELAPSED_BADGE_ATTR}="1"]{
  opacity:0 !important;
  visibility:hidden !important;
}
#${TOOLTIP_ID} .bcfp-sound-unlock{
  position:absolute;
  right:8px;
  bottom:8px;
  display:flex;
  align-items:center;
  justify-content:center;
  width:30px;
  height:30px;
  border:1px solid rgba(255,255,255,0.64);
  border-radius:var(--bct-radius-full);
  background:rgba(5,7,10,0.78);
  color:#FFFFFF;
  box-shadow:0 4px 12px rgba(0,0,0,0.32);
  cursor:pointer;
  font-family:inherit;
  font-size:15px;
  line-height:1;
}
#${TOOLTIP_ID} .bcfp-sound-unlock:focus-visible{
  outline:2px solid var(--bct-brand);
  outline-offset:2px;
}
.bcfp-sound-feedback-host{
  position:relative !important;
}
.bcfp-sound-feedback{
  position:absolute;
  left:8px;
  bottom:8px;
  z-index:2147483647;
  display:flex;
  align-items:center;
  gap:0;
  min-width:26px;
  min-height:26px;
  padding:5px;
  box-sizing:border-box;
  border:1px solid rgba(255,255,255,0.3);
  border-radius:var(--bct-radius-full);
  background:rgba(5,7,10,0.78);
  color:#FFFFFF;
  box-shadow:0 3px 12px rgba(0,0,0,0.34);
  backdrop-filter:blur(6px);
  pointer-events:auto;
  font-family:var(--bct-font);
  font-size:12px;
  font-weight:500;
  line-height:16px;
  white-space:nowrap;
  transition:gap 180ms ease, padding-right 180ms ease, background-color 180ms ease;
}
.bcfp-sound-feedback::after{
  content:attr(data-tooltip);
  position:absolute;
  left:0;
  bottom:calc(100% + 6px);
  width:max-content;
  max-width:180px;
  padding:5px 7px;
  border:1px solid rgba(255,255,255,0.24);
  border-radius:var(--bct-radius-sm);
  background:rgba(5,7,10,0.94);
  color:#FFFFFF;
  box-shadow:0 3px 12px rgba(0,0,0,0.34);
  font-size:12px;
  font-weight:700;
  line-height:15px;
  opacity:0;
  visibility:hidden;
  transform:translateY(3px);
  transition:opacity 120ms ease, transform 120ms ease, visibility 120ms ease;
}
.bcfp-sound-feedback:not([data-expanded="1"]):hover::after{
  opacity:1;
  visibility:visible;
  transform:translateY(0);
  transition-delay:180ms;
}
.bcfp-list-hint-host{
  position:relative !important;
}
.bcfp-list-hint{
  position:absolute;
  left:8px;
  bottom:8px;
  z-index:2147483647;
  max-width:calc(100% - 16px);
  padding:5px 8px;
  box-sizing:border-box;
  border:1px solid rgba(255,255,255,0.24);
  border-radius:var(--bct-radius-sm);
  background:rgba(5,7,10,0.9);
  color:#FFFFFF;
  box-shadow:0 3px 12px rgba(0,0,0,0.34);
  pointer-events:none;
  font-family:var(--bct-font);
  font-size:12px;
  font-weight:700;
  line-height:15px;
  white-space:nowrap;
  opacity:0;
  visibility:hidden;
  transform:translateY(3px);
  transition:opacity 120ms ease, transform 120ms ease, visibility 120ms ease;
}
[${LIST_HINT_SURFACE_ATTR}="1"]:hover > .bcfp-list-hint{
  opacity:1;
  visibility:visible;
  transform:translateY(0);
  animation:bcfp-list-hint-dismiss 1s step-end forwards;
}
@keyframes bcfp-list-hint-dismiss{
  from{opacity:1;visibility:visible;}
  to{opacity:0;visibility:hidden;}
}
.bcfp-sound-feedback .bcfp-sound-feedback-icon{
  display:block;
  width:16px;
  height:16px;
  flex:0 0 auto;
  color:#D8DCE3;
}
.bcfp-sound-feedback[data-sound="on"] .bcfp-sound-feedback-icon{
  color:var(--bct-brand);
}
.bcfp-sound-feedback .bcfp-sound-feedback-label{
  display:block;
  max-width:0;
  overflow:hidden;
  opacity:0;
  transform:translateX(-4px);
  transition:max-width 180ms ease, opacity 120ms ease, transform 180ms ease;
}
.bcfp-sound-feedback[data-expanded="1"]{
  gap:5px;
  padding-right:8px;
  background:rgba(5,7,10,0.88);
}
.bcfp-sound-feedback[data-expanded="1"] .bcfp-sound-feedback-label{
  max-width:80px;
  opacity:1;
  transform:translateX(0);
}
@media (prefers-reduced-motion: reduce){
  #${TOOLTIP_ID},
  .bcfp-sound-feedback,
  .bcfp-sound-feedback::after,
  .bcfp-sound-feedback .bcfp-sound-feedback-label,
  .bcfp-list-hint{transition:none;}
}
#${TOOLTIP_ID} .bcfp-body{
  display:flex;
  flex-direction:column;
  gap:6px;
  min-width:0;
  padding:12px;
}
#${TOOLTIP_ID} .bcfp-channel,
#${TOOLTIP_ID} .bcfp-title,
#${TOOLTIP_ID} .bcfp-meta{
  font-variant-numeric:tabular-nums;
  min-width:0;
  overflow:hidden;
  text-overflow:ellipsis;
}
#${TOOLTIP_ID} .bcfp-channel{
  color:var(--bct-text-muted);
  font-size:12px;
  font-weight:500;
  white-space:nowrap;
}
#${TOOLTIP_ID} a.bcfp-channel{display:flex;align-items:center;gap:4px;width:fit-content;max-width:100%;text-decoration:none;cursor:pointer;}
#${TOOLTIP_ID} .bcfp-channel-name{min-width:0;overflow:hidden;text-overflow:ellipsis;}
#${TOOLTIP_ID} .bcfp-channel-window{flex:none;width:14px;height:14px;}
#${TOOLTIP_ID} a.bcfp-channel:hover{text-decoration:underline;}
#${TOOLTIP_ID} a.bcfp-channel:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:-2px;text-decoration:underline;}
#${TOOLTIP_ID} .bcfp-title{
  display:-webkit-box;
  -webkit-box-orient:vertical;
  -webkit-line-clamp:2;
  color:var(--bct-text);
  font-size:14px;
  font-weight:600;
  line-height:1.5;
  overflow:hidden;
  word-break:keep-all;
  overflow-wrap:anywhere;
}
#${TOOLTIP_ID} .bcfp-meta{
  display:flex;
  align-items:center;
  gap:5px;
  color:var(--bct-text-muted);
  font-size:12px;
  font-weight:500;
  white-space:nowrap;
}
#${TOOLTIP_ID} .bcfp-category{
  display:inline-flex;
  align-items:center;
  min-width:0;
  min-height:24px;
  max-width:100%;
  padding:1px 9px;
  box-sizing:border-box;
  border:1px solid var(--bct-brand);
  border-radius:var(--bct-radius-sm);
  background-color:var(--bct-brand);
  color:var(--bct-on-brand);
  font:inherit;
  line-height:1.5;
  text-decoration:none;
  white-space:normal;
  word-break:keep-all;
  overflow-wrap:anywhere;
  cursor:pointer;
}
#${TOOLTIP_ID} .bcfp-category:hover{
  border-color:var(--bct-brand-hover);
  background-color:var(--bct-brand-hover);
}
#${TOOLTIP_ID} .bcfp-category:focus-visible{outline:2px solid currentColor;outline-offset:-2px;}
#${TOOLTIP_ID} .bcfp-meta > span:not([data-bcfp-elapsed]){
  min-width:0;
  overflow:hidden;
  text-overflow:ellipsis;
}
#${TOOLTIP_ID} [data-bcfp-elapsed]{
  flex:none;
  margin-left:auto;
  color:var(--bct-text);
  font-size:13px;
  font-weight:600;
  line-height:1.5;
  text-align:right;
}
#${TOOLTIP_ID}[data-state="loading"] .bcfp-title,
#${TOOLTIP_ID}[data-state="error"] .bcfp-title{
  color:var(--bct-text-muted);
}
[${ACTIVE_ATTR}="1"]:not([${CATEGORY_INJECTED_ATTR}="1"]){
  background-color:var(--bct-brand-weak) !important;
  border-radius:var(--bct-radius-sm);
  box-shadow:0 0 0 1px var(--bct-brand-border);
}
@media (max-width: 520px){
  #${TOOLTIP_ID}{
    width:calc(100vw - 16px);
  }
}
`;
    const {
        bindFeatureOptions,
        createContextLossGuard,
        cleanEntryTitle,
        compactSpaces,
        fetchJson: sharedFetchJson,
        injectStyleOnce,
        normalizeChzzkChannelId,
        normalizeChzzkImageUrl,
        normalizeChzzkMediaUrl,
        normSpace,
        onReady,
        parseChzzkDate,
        settingsStoreSet,
        startPageChangeDetection,
        touchMapEntry,
    } = CheeseSpanner.utils;

    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let listenersInstalled = false;
    let tooltip = null;
    let hoverBridge = null;
    let activeInfo = null;
    let anchorResizeObserver = null;
    let previewSourceObserver = null;
    let pendingInfo = null;
    let openTimer = 0;
    let requestToken = 0;
    let elapsedTimer = 0;
    let activeMeta = null;
    let activeFetchController = null;
    let previewFetchTimer = 0;
    let playerStartTimer = 0;
    let removePageChangeDetection = null;
    let videoRequestSeq = 0;
    let activeVideoRequestId = "";
    let activeVideoSession = null;
    let activeInjectedInfo = null;
    let injectedFetchController = null;
    let injectedRequestToken = 0;
    let injectedDisconnectObserver = null;
    let activeListExpansion = null;
    let listExpansionObserver = null;
    let soundFeedbackEl = null;
    let soundFeedbackSurface = null;
    let soundFeedbackTimer = 0;
    let listHintEl = null;
    let listHintSurface = null;

    const previewCache = new Map();
    const pendingRequests = new Map();

    async function fetchJson(url, { signal, timeoutMs = FETCH_TIMEOUT_MS, ...init } = {}) {
        if (sharedFetchJson) return sharedFetchJson(url, { monitorFeature: "미리보기", signal, timeoutMs, ...init });

        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();

        if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener("abort", onExternalAbort, { once: true });
        }

        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
            const res = await fetch(url, {
                credentials: "include",
                ...init,
                signal: controller.signal,
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return await res.json();
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener("abort", onExternalAbort);
        }
    }

    function pickString(...values) {
        for (const value of values) {
            const text = compactSpaces(value);
            if (text) return text;
        }
        return "";
    }

    function pickRawString(...values) {
        for (const value of values) {
            if (typeof value !== "string") continue;
            const text = value.trim();
            if (text) return text;
        }
        return "";
    }

    const stopIfContextLost = createContextLossGuard(() => {
        uninstallListeners();
        publishFastHoverOptions();
    });

    function isFeatureEnabled() {
        return !stopIfContextLost() && featureOptions.followingPreviewTooltipEnabled;
    }

    function isRightClickSoundEnabled() {
        return featureOptions.livePreviewRightClickSoundEnabled !== false;
    }

    function publishFastHoverOptions() {
        if (!document.documentElement) return;
        document.documentElement.setAttribute(
            FAST_HOVER_CONFIG_ATTR,
            JSON.stringify({ enabled: Boolean(isFeatureEnabled()) })
        );
        window.dispatchEvent(new CustomEvent(FAST_HOVER_CONFIG_EVENT));
    }

    function isLiveListRoute() {
        return /^\/lives\/?$/.test(location.pathname) || /^\/category\/[^/]+\/[^/]+\/lives\/?$/.test(location.pathname);
    }

    function getElementMarker(el) {
        if (!(el instanceof Element)) return "";
        return normSpace(
            `${el.tagName || ""} ${String(el.className || "")} ${el.id || ""} ${el.getAttribute("aria-label") || ""}`
        );
    }

    function isHiddenTextElement(el) {
        if (!(el instanceof Element)) return true;
        if (el.matches(HIDDEN_TEXT_SELECTOR)) return true;

        if (VISUALLY_HIDDEN_TOKEN_RE.test(getElementMarker(el))) return true;

        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return true;
        if (style.clip && style.clip !== "auto") return true;
        if (style.clipPath && style.clipPath !== "none") return true;

        return false;
    }

    function collectReadableText(node, chunks) {
        if (node.nodeType === Node.TEXT_NODE) {
            chunks.push(node.nodeValue || "");
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;

        const el = /** @type {Element} */ (node);
        if (isHiddenTextElement(el)) return;

        for (const child of el.childNodes) collectReadableText(child, chunks);
    }

    function getReadableText(root) {
        if (!root) return "";
        const chunks = [];
        collectReadableText(root, chunks);
        return normSpace(chunks.join(" "));
    }

    function getTextBySelectors(root, selectors) {
        if (!root) return "";
        for (const selector of selectors) {
            const text = getReadableText(root.querySelector(selector));
            if (text) return text;
        }
        return "";
    }

    function normalizeImageUrl(value) {
        const raw = pickString(value);
        if (!raw) return "";

        const withSize = raw.replace(/\{type\}|%7Btype%7D/gi, "480");
        return normalizeChzzkImageUrl(withSize, location.origin);
    }

    function getBackgroundImageUrl(el) {
        if (!(el instanceof Element)) return "";
        const value = getComputedStyle(el).backgroundImage || "";
        const match = value.match(/url\((["']?)(.*?)\1\)/i);
        return normalizeImageUrl(match?.[2] || "");
    }

    function getImageCandidateUrl(el) {
        if (!(el instanceof Element)) return "";

        if (el instanceof HTMLImageElement) {
            return normalizeImageUrl(
                el.currentSrc ||
                    el.getAttribute("src") ||
                    el.getAttribute("data-src") ||
                    el.getAttribute("data-lazy-src") ||
                    ""
            );
        }

        return getBackgroundImageUrl(el);
    }

    function getImageCandidateMarker(el) {
        const parts = [];
        for (let node = el; node instanceof Element && parts.length < 4; node = node.parentElement) {
            parts.push(getElementMarker(node));
        }
        if (el instanceof HTMLImageElement) {
            parts.push(el.getAttribute("alt") || "", el.getAttribute("title") || "", el.getAttribute("src") || "");
        }
        return normSpace(parts.join(" "));
    }

    function isLikelyLiveThumbnail(el, url) {
        if (LIVE_THUMBNAIL_URL_RE.test(url)) return true;
        return THUMBNAIL_MARKER_RE.test(getImageCandidateMarker(el));
    }

    function shouldUseImageCandidate(el, url, { requireThumbnail = true } = {}) {
        if (!url) return false;
        const marker = getImageCandidateMarker(el);
        if (DECORATIVE_IMAGE_MARKER_RE.test(marker)) return false;
        if (PROFILE_IMAGE_MARKER_RE.test(marker)) return false;
        if (isLikelyLiveThumbnail(el, url)) return true;
        return !requireThumbnail;
    }

    function getImageUrl(root) {
        if (!root) return "";

        for (const el of root.querySelectorAll(THUMBNAIL_IMAGE_SELECTOR)) {
            const url = getImageCandidateUrl(el);
            if (shouldUseImageCandidate(el, url, { requireThumbnail: true })) return url;
        }

        for (const img of root.querySelectorAll("img[src], img[data-src], img[data-lazy-src]")) {
            const url = getImageCandidateUrl(img);
            if (shouldUseImageCandidate(img, url, { requireThumbnail: true })) return url;
        }

        for (const el of root.querySelectorAll(
            "[class*='thumb'], [class*='thumbnail'], [class*='live_image'], [class*='liveImage']"
        )) {
            const url = getBackgroundImageUrl(el);
            if (shouldUseImageCandidate(el, url, { requireThumbnail: true })) return url;
        }

        const rootImage = getBackgroundImageUrl(root);
        return shouldUseImageCandidate(root, rootImage, { requireThumbnail: true }) ? rootImage : "";
    }

    function extractChannelIdFromHref(href) {
        try {
            const url = new URL(href, location.origin);
            const match = url.pathname.match(/^\/live\/([^/?#]+)/);
            return match ? decodeURIComponent(match[1]) : "";
        } catch (_) {
            return "";
        }
    }

    function hasFollowingSignal(root) {
        if (!(root instanceof Element)) return false;
        if (FOLLOWING_TEXT_RE.test(getElementMarker(root))) return true;
        if (FOLLOWING_TEXT_RE.test(normSpace(root.textContent))) return true;

        return Array.from(root.querySelectorAll("a[href]")).some((anchor) => {
            const href = anchor.getAttribute("href") || "";
            return FOLLOWING_HREF_RE.test(href);
        });
    }

    function getChildBranchContaining(container, descendant) {
        let branch = descendant;
        while (branch?.parentElement && branch.parentElement !== container) branch = branch.parentElement;
        return branch?.parentElement === container ? branch : null;
    }

    function hasLocalFollowingSignal(container, link) {
        if (FOLLOWING_TEXT_RE.test(getElementMarker(container))) return true;
        if (container.matches(DEDICATED_SIDE_CONTAINER_SELECTOR)) return hasFollowingSignal(container);

        const branch = getChildBranchContaining(container, link);
        return Boolean(branch && hasFollowingSignal(branch));
    }

    function getFollowingSidebarContainer(link) {
        for (let node = link.parentElement; node && node !== document.body; node = node.parentElement) {
            if (!(node instanceof HTMLElement)) continue;

            const marker = getElementMarker(node);
            const isSideLike = node.matches(SIDE_CONTAINER_SELECTOR) || FOLLOWING_TEXT_RE.test(marker);
            if (isSideLike && hasLocalFollowingSignal(node, link)) return node;
        }
        return null;
    }

    function isLikelyItemElement(el) {
        if (!(el instanceof HTMLElement)) return false;
        if (el.matches("li, [role='listitem']")) return true;
        return ITEM_MARKER_RE.test(getElementMarker(el));
    }

    function findItemElement(link, container) {
        let node = link;
        let best = link;

        for (let depth = 0; node?.parentElement && node.parentElement !== document.body && depth < 7; depth += 1) {
            const parent = node.parentElement;
            if (isLikelyItemElement(parent)) best = parent;
            if (parent === container) break;
            if (parent.querySelectorAll(LIVE_LINK_SELECTOR).length > 1 && best !== link) break;
            node = parent;
        }

        return best;
    }

    function extractDomMeta(item, link, channelId) {
        const rawText = getReadableText(item);
        const channelName = pickString(
            getTextBySelectors(item, [
                "[class*='name_text']",
                "[class*='channel_name']",
                "[class*='channelName']",
                "[class*='nickname']",
                "[class*='name']",
            ]),
            link.getAttribute("aria-label"),
            link.getAttribute("title"),
            getReadableText(link),
            channelId
        );
        const title = cleanEntryTitle(
            pickString(
                getTextBySelectors(item, [
                    "[class*='title_text']",
                    "[class*='live_title']",
                    "[class*='liveTitle']",
                    "[class*='title']",
                ]),
                rawText
            ),
            channelName
        );

        return {
            category: "",
            channelId,
            channelName,
            elapsedText: "",
            thumbnailUrl: getImageUrl(item) || getImageUrl(link),
            title: title && title !== channelName ? title : "",
        };
    }

    function resolveHoverInfo(target) {
        if (!(target instanceof Element)) return null;

        const link = target.closest(LIVE_LINK_SELECTOR);
        if (!(link instanceof HTMLAnchorElement)) return null;
        if (link.closest(MAIN_CONTENT_SELECTOR)) return null;

        const channelId = extractChannelIdFromHref(link.getAttribute("href") || "");
        if (!channelId) return null;

        const container = getFollowingSidebarContainer(link);
        if (!container) return null;

        const item = findItemElement(link, container);
        return {
            channelId,
            domMeta: extractDomMeta(item, link, channelId),
            item,
            link,
        };
    }

    function resolveInjectedPreviewInfo(target) {
        if (!(target instanceof Element) || !isLiveListRoute()) return null;

        const host = target.closest(`[${CATEGORY_PREVIEW_HOST_ATTR}="1"]`);
        if (!(host instanceof HTMLElement)) return null;

        const card = host.closest(
            `[${CATEGORY_CARD_ATTR}="1"][${CATEGORY_INJECTED_ATTR}="1"][${CATEGORY_LIVE_ID_ATTR}]`
        );
        if (!(card instanceof HTMLElement)) return null;

        const liveId = compactSpaces(card.getAttribute(CATEGORY_LIVE_ID_ATTR));
        const channelId = pickString(
            card.getAttribute(CATEGORY_CHANNEL_ID_ATTR),
            card.getAttribute("data-bcgt-card-id")
        );
        const link = Array.from(card.querySelectorAll(LIVE_LINK_SELECTOR)).find((anchor) => host.contains(anchor));
        if (!liveId || !channelId || !(link instanceof HTMLAnchorElement)) return null;

        return {
            card,
            channelId,
            domMeta: {
                ...extractDomMeta(card, link, channelId),
                liveId,
            },
            host,
            link,
            liveId,
        };
    }

    function getElapsedStartMs(value) {
        const date = value instanceof Date ? value : parseChzzkDate(value);
        const startMs = date?.getTime?.() || 0;
        return Number.isFinite(startMs) && startMs > 0 ? startMs : 0;
    }

    function formatElapsedFromMs(startMs) {
        if (!startMs) return "";
        const totalSeconds = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
        if (!Number.isFinite(totalSeconds)) return "";

        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        return [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
    }

    function getCategoryHref(type, id) {
        if (
            typeof type !== "string" ||
            !/^[A-Z][A-Z0-9_]*$/.test(type) ||
            typeof id !== "string" ||
            !id.trim() ||
            id === "." ||
            id === ".."
        )
            return "";
        try {
            // 2026-09-14 live-detail fields match the native /category/GAME|ETC/<id>/lives links.
            return `/category/${encodeURIComponent(type)}/${encodeURIComponent(id)}/lives`;
        } catch (_) {
            return "";
        }
    }

    function normalizePreviewMeta(source, fallback = {}) {
        const content = source?.content ?? source ?? {};
        const channel = content.channel || content.channelInfo || content.channelModel || {};
        const channelName = pickString(channel.channelName, channel.name, content.channelName, fallback.channelName);
        const livePlaybackJson = pickRawString(content.livePlaybackJson);
        const previewPlaybackJson = pickRawString(content.previewPlaybackJson);
        const title = cleanEntryTitle(
            pickString(content.liveTitle, content.title, content.broadcastTitle, fallback.title),
            channelName
        );
        const openDate = pickString(content.openDate, content.liveOpenDate, content.startedAt, content.startDate);
        const elapsedStartMs = getElapsedStartMs(openDate) || Number(fallback.elapsedStartMs) || 0;

        return {
            category: pickString(
                content.liveCategoryValue,
                content.liveCategory,
                content.categoryValue,
                content.categoryName,
                fallback.category
            ),
            categoryHref: getCategoryHref(content.categoryType, content.liveCategory),
            channelId: fallback.channelId,
            channelName,
            elapsedStartMs,
            elapsedText: formatElapsedFromMs(elapsedStartMs) || fallback.elapsedText || "",
            thumbnailUrl: normalizeImageUrl(
                pickString(
                    content.liveImageUrl,
                    content.thumbnailImageUrl,
                    content.defaultThumbnailImageUrl,
                    content.posterImageUrl,
                    fallback.thumbnailUrl
                )
            ),
            title: title || fallback.title,
            liveId: pickString(content.liveId, fallback.liveId),
            playbackJson: pickRawString(
                livePlaybackJson,
                previewPlaybackJson,
                content.playbackJson,
                fallback.playbackJson
            ),
            isPreviewPlayback: !livePlaybackJson && Boolean(previewPlaybackJson || fallback.isPreviewPlayback),
        };
    }

    function normalizeAutoPlayInfo(source, fallback = {}) {
        const content = source?.content ?? source ?? {};
        const livePlaybackJson = pickRawString(content.livePlaybackJson);
        const previewPlaybackJson = pickRawString(content.previewPlaybackJson);
        const playbackJson = pickRawString(
            livePlaybackJson,
            previewPlaybackJson,
            content.playbackJson,
            fallback.playbackJson
        );

        return {
            ...fallback,
            playbackJson,
            isPreviewPlayback: !livePlaybackJson && Boolean(previewPlaybackJson || fallback.isPreviewPlayback),
        };
    }

    async function fetchPreviewMeta(channelId, fallback, { signal } = {}) {
        const url = `${LIVE_DETAIL_API_BASE}/${encodeURIComponent(channelId)}/live-detail`;
        const json = await fetchJson(url, { signal, timeoutMs: FETCH_TIMEOUT_MS });
        return normalizePreviewMeta(json, fallback);
    }

    async function fetchAutoPlayInfo(liveId, { signal } = {}) {
        const url = `${LIVE_AUTO_PLAY_API_BASE}/${encodeURIComponent(liveId)}/auto-play-info`;
        const json = await fetchJson(url, { signal, timeoutMs: FETCH_TIMEOUT_MS });
        return normalizeAutoPlayInfo(json);
    }

    async function fetchPreviewData(channelId, fallback, { signal } = {}) {
        const meta = await fetchPreviewMeta(channelId, fallback, { signal });
        if (!meta.liveId) return meta;

        try {
            const playback = await fetchAutoPlayInfo(meta.liveId, { signal });
            const normalizedPlayback = normalizeAutoPlayInfo(playback, meta);
            const previewSource = getPlaybackSource(normalizedPlayback);
            if (!previewSource || (!previewSource.lowLatency && getPlaybackSource(meta)?.lowLatency)) return meta;
            return normalizedPlayback;
        } catch (error) {
            // fetchJson's own timeout also rejects with AbortError; only the caller's cancellation is a stop.
            if (signal?.aborted) throw error;
            return meta;
        }
    }

    async function getPreviewMeta(channelId, fallback, { signal } = {}) {
        const now = Date.now();
        const cached = previewCache.get(channelId);
        if (cached && now - cached.cachedAt <= CACHE_TTL_MS) return cached.value;

        if (signal) {
            const value = await fetchPreviewData(channelId, fallback, { signal });
            return touchMapEntry(previewCache, channelId, { cachedAt: Date.now(), value }, MAX_CACHE_ENTRIES).value;
        }

        if (!pendingRequests.has(channelId)) {
            const request = fetchPreviewData(channelId, fallback)
                .then((value) => {
                    touchMapEntry(previewCache, channelId, { cachedAt: Date.now(), value }, MAX_CACHE_ENTRIES);
                    return value;
                })
                .finally(() => pendingRequests.delete(channelId));
            pendingRequests.set(channelId, request);
        }

        return pendingRequests.get(channelId);
    }

    function getCachedPreviewMeta(channelId) {
        const cached = previewCache.get(channelId);
        if (!cached || Date.now() - cached.cachedAt > CACHE_TTL_MS) return null;
        return cached.value;
    }

    async function getInjectedPreviewMeta(info, { signal } = {}) {
        const cacheKey = `list:${info.liveId}`;
        const cached = previewCache.get(cacheKey);
        if (cached && Date.now() - cached.cachedAt <= CACHE_TTL_MS) return cached.value;

        const playback = await fetchAutoPlayInfo(info.liveId, { signal });
        const value = normalizeAutoPlayInfo(playback, {
            ...info.domMeta,
            channelId: info.channelId,
            liveId: info.liveId,
        });
        return touchMapEntry(previewCache, cacheKey, { cachedAt: Date.now(), value }, MAX_CACHE_ENTRIES).value;
    }

    function getTooltip() {
        if (tooltip?.isConnected) return tooltip;

        const el = document.createElement("div");
        el.id = TOOLTIP_ID;
        el.setAttribute(TOOLTIP_ATTR, "1");
        el.addEventListener("pointerleave", handleTooltipPointerLeave);
        document.body.appendChild(el);
        tooltip = el;
        return el;
    }

    function clearHoverBridge() {
        setPreviewLayer(hoverBridge, false);
        hoverBridge?.remove();
        hoverBridge = null;
    }

    function setPreviewLayer(node, raised, refresh = false) {
        if (!node) return;
        try {
            if (raised && node.isConnected && typeof node.togglePopover === "function") {
                if (refresh && node.hasAttribute("popover")) node.hidePopover();
                node.setAttribute("popover", "manual");
                node.togglePopover(true);
                return;
            }
            if (node.hasAttribute("popover")) node.hidePopover?.();
        } catch {
            // Detached preview nodes must still release their layer attributes during cleanup.
        }
        node.removeAttribute("popover");
    }

    function syncPreviewLayer(refresh = false) {
        const raised = Boolean(tooltip?.hasAttribute("data-show") && document.querySelector("[data-bcmv-viewport]"));
        setPreviewLayer(hoverBridge, raised, refresh);
        setPreviewLayer(tooltip, raised, refresh);
    }

    function handleMultiviewLayerChange() {
        if (activeInfo && !activeInfo.item?.isConnected) hidePreview();
        else syncPreviewLayer(true);
    }

    function syncHoverBridge(anchorRect, tipRect) {
        if (!activeInfo?.item?.hasAttribute(COLLAPSED_SOURCE_ROW_ATTR)) {
            clearHoverBridge();
            return;
        }

        let left = 0;
        let right = 0;
        if (tipRect.left >= anchorRect.right) {
            left = anchorRect.right;
            right = tipRect.left;
        } else if (tipRect.right <= anchorRect.left) {
            left = tipRect.right;
            right = anchorRect.left;
        }
        const top = Math.max(anchorRect.top, tipRect.top);
        const bottom = Math.min(anchorRect.bottom, tipRect.bottom);
        if (right <= left || bottom <= top) {
            clearHoverBridge();
            return;
        }

        if (!hoverBridge?.isConnected) {
            hoverBridge = document.createElement("div");
            hoverBridge.setAttribute(HOVER_BRIDGE_ATTR, "1");
            hoverBridge.setAttribute("aria-hidden", "true");
            document.body.appendChild(hoverBridge);
        }
        hoverBridge.style.left = `${Math.round(left)}px`;
        hoverBridge.style.top = `${Math.round(top)}px`;
        hoverBridge.style.width = `${Math.round(right - left)}px`;
        hoverBridge.style.height = `${Math.round(bottom - top)}px`;
    }

    function clearPlayerStartTimer() {
        if (!playerStartTimer) return;
        window.clearTimeout(playerStartTimer);
        playerStartTimer = 0;
    }

    function markPlayerState(video, state) {
        if (!video) return;
        video.setAttribute(PLAYER_STATE_ATTR, state);
    }

    function cleanupVideoElement(video) {
        if (!video) return;

        try {
            video.pause?.();
        } catch (_) {
            // Some test DOMs do not implement media methods.
        }
        try {
            video.removeAttribute("src");
            video.load?.();
        } catch (_) {
            // Some test DOMs do not implement media methods.
        }
    }

    function stopPreviewPlayer(requestId = activeVideoRequestId) {
        clearPlayerStartTimer();
        if (!requestId && !activeVideoSession) return;
        if (requestId && activeVideoRequestId && requestId !== activeVideoRequestId) return;

        const session = activeVideoSession;
        activeVideoSession = null;
        activeVideoRequestId = "";
        session?.listeners.abort();

        try {
            session?.hls?.destroy?.();
        } catch (_) {
            // Destroy should not block tooltip teardown.
        }
        cleanupVideoElement(session?.video);
        markPlayerState(session?.video, "idle");
    }

    function queuePreviewTask(fn) {
        if (typeof queueMicrotask === "function") {
            queueMicrotask(fn);
            return;
        }
        Promise.resolve().then(fn);
    }

    function parsePlaybackJson(value) {
        const raw = pickRawString(value);
        if (!raw) return null;
        try {
            return JSON.parse(raw);
        } catch (_) {
            return null;
        }
    }

    function getMediaHeight(media) {
        const heights = Array.isArray(media?.encodingTrack)
            ? media.encodingTrack
                  .map(
                      (track) =>
                          Number(track?.videoHeight) ||
                          Number(String(track?.encodingTrackId || "").match(/\d+/)?.[0]) ||
                          0
                  )
                  .filter((height) => height > 0)
            : [];
        return heights.length ? Math.min(...heights) : 0;
    }

    function selectHlsSource(playback) {
        const mediaList = Array.isArray(playback?.media) ? playback.media : [];
        const hlsMedia = mediaList
            .map((media) => {
                const path = pickRawString(media?.path);
                const marker = pickString(media?.mediaId, media?.protocol);
                if (!path || !(/HLS/i.test(marker) || /\.m3u8(?:[?#]|$)/i.test(path))) return null;

                const url = normalizeChzzkMediaUrl(path, location.origin);
                const lowLatency =
                    String(media?.mediaId || "").toUpperCase() === "LLHLS" ||
                    /lowLatency/i.test(String(media?.latency || ""));
                return url ? { media, url, lowLatency } : null;
            })
            .filter(Boolean);

        if (!hlsMedia.length) return null;

        // 저지연(LLHLS)을 먼저 고르고, 일반 HLS의 TARGETDURATION × 3 시작 지연은 재생 설정에서 제한해요.
        const lowLatency = hlsMedia.find((source) => source.lowLatency);
        const regularSources = hlsMedia.filter((source) => !source.lowLatency && source.url !== lowLatency?.url);
        const regular =
            regularSources.find(({ media }) => String(media?.mediaId || "").toUpperCase() === "HLS") ||
            regularSources.find(({ media }) => getMediaHeight(media) && getMediaHeight(media) <= PREVIEW_MAX_HEIGHT) ||
            regularSources[0];
        if (!lowLatency) return regular;
        return { ...lowLatency, fallback: regular };
    }

    function getPlaybackSource(meta) {
        return selectHlsSource(parsePlaybackJson(meta.playbackJson));
    }

    function canPlayNativeHls(video) {
        return Boolean(
            video.canPlayType?.("application/vnd.apple.mpegurl") || video.canPlayType?.("application/x-mpegURL")
        );
    }

    function setPreviewQualityCap(hls, maxHeight, { setStartLevel = false } = {}) {
        const levels = Array.isArray(hls?.levels) ? hls.levels : [];
        if (!levels.length) return null;

        const sorted = levels
            .map((level, index) => ({ height: Number(level?.height) || 0, index }))
            .sort((a, b) => a.height - b.height || a.index - b.index);
        const capped = [...sorted].reverse().find((level) => level.height && level.height <= maxHeight);
        const selected = capped || sorted[0];
        if (!selected) return null;

        hls.autoLevelCapping = selected.index;
        if (setStartLevel) hls.startLevel = selected.index;
        if ("nextAutoLevel" in hls) hls.nextAutoLevel = selected.index;
        return selected.index;
    }

    function getConfiguredPreviewVolume() {
        const raw = Number(featureOptions.followingPreviewVolumePercent);
        const percent = Number.isFinite(raw) ? Math.min(100, Math.max(1, raw)) : PREVIEW_SOUND_VOLUME_DEFAULT;
        return percent / 100;
    }

    function isPreviewSoundEnabled() {
        return Boolean(featureOptions.followingPreviewSoundEnabled);
    }

    function shouldStartPreviewWithSound(video) {
        return !video?.hasAttribute(FORCE_MUTED_ATTR) && isPreviewSoundEnabled();
    }

    function applyPreviewAudioState(video, soundEnabled, { ensureAudible = false } = {}) {
        if (!video) return;

        if (soundEnabled) {
            let volume = getConfiguredPreviewVolume();
            if (ensureAudible && (!(volume > 0) || !Number.isFinite(volume))) {
                volume = PREVIEW_SOUND_VOLUME_DEFAULT / 100;
            }
            video.muted = false;
            video.defaultMuted = false;
            video.volume = volume;
            video.removeAttribute("muted");
            return;
        }

        video.muted = true;
        video.defaultMuted = true;
        video.volume = 0;
        video.setAttribute("muted", "");
    }

    function isAutoplayBlockedError(error) {
        return error?.name === "NotAllowedError";
    }

    function removeSoundUnlockBadge(video) {
        video?.closest(".bcfp-media")?.querySelector(".bcfp-sound-unlock")?.remove();
    }

    function showSoundUnlockBadge(video, requestId) {
        const media = video?.closest(".bcfp-media");
        if (!media) return;

        removeSoundUnlockBadge(video);

        const button = document.createElement("button");
        button.type = "button";
        button.className = "bcfp-sound-unlock";
        button.textContent = "\uD83D\uDD07";
        button.title = "\uBBF8\uB9AC\uBCF4\uAE30 \uC18C\uB9AC \uCF1C\uAE30";
        button.setAttribute("aria-label", "\uBBF8\uB9AC\uBCF4\uAE30 \uC18C\uB9AC \uCF1C\uAE30");
        button.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            unlockPreviewSound(video, requestId);
        });
        media.appendChild(button);
    }

    function revealVideoWhenReady(video, requestId) {
        const session = activeVideoSession;
        const reveal = () => {
            if (activeVideoRequestId !== requestId || activeVideoSession !== session || !video.isConnected) return;
            markPlayerState(video, "ready");
        };

        const options = { once: true, signal: session.listeners.signal };
        video.addEventListener("playing", reveal, options);
        video.addEventListener("loadeddata", reveal, options);

        if (video.readyState >= 2) reveal();
    }

    function handlePreviewPlayError(video, requestId, error, attemptedSound) {
        if (activeVideoRequestId !== requestId || activeVideoSession?.video !== video || !video.isConnected) return;

        if (attemptedSound && isAutoplayBlockedError(error)) {
            applyPreviewAudioState(video, false);
            syncPreviewOverlayForVideo(video);
            showSoundUnlockBadge(video, requestId);
            runPreviewPlay(video, requestId, false);
            return;
        }

        markPlayerState(video, "error");
    }

    function runPreviewPlay(video, requestId, attemptedSound) {
        const session = activeVideoSession;
        if (!session || session.listeners.signal.aborted) return;
        let result = null;
        try {
            result = video.play?.();
        } catch (error) {
            handlePreviewPlayError(video, requestId, error, attemptedSound);
            return;
        }

        if (result?.catch) {
            result
                .then(() => {
                    if (activeVideoRequestId === requestId && activeVideoSession === session && attemptedSound)
                        removeSoundUnlockBadge(video);
                })
                .catch((error) => {
                    if (activeVideoSession === session && !session.listeners.signal.aborted)
                        handlePreviewPlayError(video, requestId, error, attemptedSound);
                });
        } else if (attemptedSound) {
            removeSoundUnlockBadge(video);
        }
    }

    function unlockPreviewSound(video, requestId) {
        if (activeVideoRequestId !== requestId || activeVideoSession?.video !== video || !video.isConnected) return;

        applyPreviewAudioState(video, true, { ensureAudible: true });
        syncPreviewOverlayForVideo(video);
        runPreviewPlay(video, requestId, true);
    }

    function startHlsPlayback(video, source, requestId, preserveAudio = false) {
        const HlsCtor = window.Hls;
        const useHls = HlsCtor?.isSupported?.();
        if (!useHls && !canPlayNativeHls(video)) return false;
        const session = { hls: null, video, listeners: new AbortController() };
        const { signal } = session.listeners;
        activeVideoSession = session;
        const isCurrent = () =>
            activeVideoRequestId === requestId && activeVideoSession === session && video.isConnected;
        const playVideo = () => {
            if (!isCurrent() || signal.aborted) return;
            if (session.hls) {
                const expanded = activeListExpansion?.video === video;
                setPreviewQualityCap(session.hls, expanded ? PREVIEW_FOCUS_MAX_HEIGHT : PREVIEW_MAX_HEIGHT, {
                    setStartLevel: true,
                });
                if (expanded) activeListExpansion.quality = getListExpansionQualityState(video);
            }
            revealVideoWhenReady(video, requestId);
            if (!preserveAudio) {
                const soundEnabled = shouldStartPreviewWithSound(video);
                applyPreviewAudioState(video, soundEnabled);
                syncPreviewOverlayForVideo(video);
                if (!soundEnabled) removeSoundUnlockBadge(video);
            }
            runPreviewPlay(video, requestId, !video.muted && video.volume > 0);
        };
        const onFatal = () => {
            if (!isCurrent() || signal.aborted) return;
            session.listeners.abort();
            if (!source.fallback) {
                markPlayerState(video, "error");
                return;
            }
            queuePreviewTask(() => {
                if (!isCurrent()) return;
                activeVideoSession = null;
                try {
                    session.hls?.destroy();
                } catch (_) {
                    // Still try the regular stream from the same response.
                }
                markPlayerState(video, "loading");
                if (!startHlsPlayback(video, source.fallback, requestId, true)) markPlayerState(video, "error");
            });
        };

        if (useHls) {
            const hls = (session.hls = new HlsCtor({
                backBufferLength: 0,
                // hls.js re-caps to the player size every second when this is on, which overrides the 480p limit.
                capLevelToPlayerSize: false,
                enableWorker: false,
                lowLatencyMode: source.lowLatency,
                // maxBufferLength is forward buffering, not a latency limit. Keep only this preview near live.
                liveSyncDuration: PREVIEW_LIVE_SYNC_SECONDS,
                liveMaxLatencyDuration: PREVIEW_MAX_LIVE_LATENCY_SECONDS,
                maxBufferLength: 12,
            }));
            const events = HlsCtor.Events || {};
            if (events.FRAG_LOADED)
                hls.on?.(events.FRAG_LOADED, (_event, data) => {
                    if (isCurrent() && !signal.aborted && session.hls === hls)
                        CheeseSpanner.resourceMetrics?.fragment("미리보기", data?.payload?.byteLength);
                });
            hls.on?.(events.MANIFEST_PARSED || "hlsManifestParsed", playVideo);
            hls.on?.(events.ERROR || "hlsError", (_event, data) => {
                if (data?.fatal) onFatal();
            });
            hls.attachMedia?.(video);
            hls.loadSource?.(source.url);
        } else {
            video.addEventListener("loadedmetadata", playVideo, { once: true, signal });
            video.addEventListener(
                "error",
                () => {
                    if (video.error && video.src === source.url) onFatal();
                },
                { signal }
            );
            video.src = source.url;
            try {
                video.load?.();
            } catch (_) {
                // Native HLS setup should still try play on metadata.
            }
        }
        return true;
    }

    function requestPreviewVideo(video, meta, { playbackDelayMs = PREVIEW_PLAYBACK_DELAY_MS } = {}) {
        if (!video?.isConnected || !meta.playbackJson) return;

        const source = getPlaybackSource(meta);
        if (!source?.url) {
            markPlayerState(video, "error");
            return;
        }

        const requestId = `bcfp${Date.now().toString(36)}${(videoRequestSeq += 1).toString(36)}`;
        activeVideoRequestId = requestId;
        video.setAttribute(PLAYER_MOUNT_ATTR, requestId);
        markPlayerState(video, "loading");

        const startPlayer = async () => {
            playerStartTimer = 0;
            if (stopIfContextLost() || activeVideoRequestId !== requestId || !video.isConnected) return;

            if (!window.Hls) {
                await CheeseSpanner.utils.loadPackagedHls();
                if (stopIfContextLost() || activeVideoRequestId !== requestId || !video.isConnected) return;
            }
            stopPreviewPlayer();
            activeVideoRequestId = requestId;
            applyPreviewAudioState(video, shouldStartPreviewWithSound(video));
            video.autoplay = true;
            video.controls = false;
            video.playsInline = true;

            if (!startHlsPlayback(video, source, requestId)) markPlayerState(video, "error");
        };

        clearPlayerStartTimer();
        if (playbackDelayMs > 0) {
            playerStartTimer = window.setTimeout(startPlayer, playbackDelayMs);
            return;
        }

        queuePreviewTask(startPlayer);
    }

    function createTextEl(className, text) {
        const el = document.createElement("div");
        el.className = className;
        el.textContent = text;
        return el;
    }

    function createMetaRow(meta) {
        const row = document.createElement("div");
        row.className = "bcfp-meta";

        if (meta.category) {
            const channelId = normalizeChzzkChannelId(meta.channelId);
            const linked = Boolean(meta.categoryHref && channelId);
            const item = document.createElement(linked ? "a" : "span");
            item.textContent = meta.category;
            if (linked) {
                item.className = "bcfp-category";
                item.setAttribute("href", meta.categoryHref);
                item.setAttribute("aria-label", `${meta.category} 카테고리 방송 보기`);
                bindPreviewLink(item, channelId);
            }
            row.appendChild(item);
        }

        if (meta.elapsedText) {
            const item = document.createElement("span");
            item.dataset.bcfpElapsed = "1";
            item.textContent = meta.elapsedText;
            row.appendChild(item);
        }

        return row;
    }

    function createMedia(meta) {
        const media = document.createElement("div");
        media.className = "bcfp-media";

        if (meta.thumbnailUrl) {
            const img = document.createElement("img");
            img.alt = "";
            img.decoding = "async";
            img.referrerPolicy = "no-referrer";
            img.src = meta.thumbnailUrl;
            media.appendChild(img);
        }

        if (meta.playbackJson) {
            media.dataset.hasPlayer = "1";

            const video = document.createElement("video");
            video.className = "bcfp-player";
            applyPreviewAudioState(video, shouldStartPreviewWithSound(video));
            video.autoplay = true;
            video.controls = false;
            video.playsInline = true;
            video.setAttribute("playsinline", "");
            video.setAttribute(PLAYER_STATE_ATTR, "loading");
            media.appendChild(video);
            queuePreviewTask(() => requestPreviewVideo(video, meta));
        }

        return media;
    }

    function updateMedia(tip, meta) {
        const existingMedia = tip.querySelector(".bcfp-media");

        if (existingMedia?.querySelector(".bcfp-player")) stopPreviewPlayer();

        const media = createMedia(meta);
        if (existingMedia) existingMedia.replaceWith(media);
        else tip.prepend(media);
        syncPreviewOverlayForVideo(media.querySelector("video.bcfp-player"));

        if (meta.channelId) tip.dataset.channelId = meta.channelId;
        else delete tip.dataset.channelId;
    }

    function createChannelLink(meta) {
        const channelId = normalizeChzzkChannelId(meta.channelId);
        if (!channelId) return createTextEl("bcfp-channel", meta.channelName);
        const link = document.createElement("a");
        link.className = "bcfp-channel";
        const name = document.createElement("span");
        name.className = "bcfp-channel-name";
        name.textContent = meta.channelName;
        // Chzzk sidebar's 14px new-window glyph, observed 2026-09-06. See THIRD_PARTY_NOTICES.md.
        const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        icon.setAttribute("class", "bcfp-channel-window");
        icon.setAttribute("viewBox", "0 0 14 14");
        icon.setAttribute("aria-hidden", "true");
        icon.setAttribute("focusable", "false");
        icon.innerHTML = `<path fill="currentColor" fill-rule="evenodd" d="M3.996 3.004a.992.992 0 0 0-.992.992v6.008c0 .548.444.992.992.992h6.008a.992.992 0 0 0 .992-.992V8.562a.758.758 0 1 1 1.516 0v1.444a2.508 2.508 0 0 1-2.508 2.508H3.996a2.508 2.508 0 0 1-2.509-2.508V3.995a2.508 2.508 0 0 1 2.509-2.508h1.063a.758.758 0 0 1 0 1.516H3.996Z" clip-rule="evenodd"/><path fill="currentColor" fill-rule="evenodd" d="M9.97 3.006H8.05a.758.758 0 0 1 0-1.517h3.704a.758.758 0 0 1 .758.758v3.468a.758.758 0 1 1-1.517 0V4.128l-3.043 3.16A.758.758 0 1 1 6.86 6.238l3.11-3.231Z" clip-rule="evenodd"/>`;
        link.append(name, icon);
        link.setAttribute("href", `/${encodeURIComponent(channelId)}`);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.setAttribute("aria-label", `${meta.channelName} 채널 홈 새 탭에서 열기`);
        return bindPreviewLink(link, channelId);
    }

    function bindPreviewLink(link, channelId) {
        const validateTarget = (event) => {
            const current = activeInfo?.link?.isConnected ? resolveHoverInfo(activeInfo.link) : null;
            if (
                !link.isConnected ||
                !tooltip?.contains(link) ||
                !tooltip.hasAttribute("data-show") ||
                current?.channelId !== channelId ||
                current?.item !== activeInfo?.item
            ) {
                event.preventDefault();
                if (link.isConnected && tooltip?.contains(link)) hidePreview();
            }
        };
        link.addEventListener("click", validateTarget);
        link.addEventListener("auxclick", validateTarget);
        return link;
    }

    function createBody(meta) {
        const body = document.createElement("div");
        body.className = "bcfp-body";
        body.append(createChannelLink(meta), createTextEl("bcfp-title", meta.title), createMetaRow(meta));
        return body;
    }

    function updateBody(tip, meta) {
        const body = createBody(meta);
        const existingBody = tip.querySelector(".bcfp-body");
        if (existingBody) existingBody.replaceWith(body);
        else tip.appendChild(body);
    }

    function stopElapsedTimer() {
        if (elapsedTimer) {
            window.clearInterval(elapsedTimer);
            elapsedTimer = 0;
        }
        activeMeta = null;
    }

    function updateElapsedText() {
        if (stopIfContextLost() || !tooltip?.hasAttribute("data-show") || !activeMeta?.elapsedStartMs) return;

        const elapsed = tooltip.querySelector("[data-bcfp-elapsed='1']");
        if (!elapsed) return;

        const nextText = formatElapsedFromMs(activeMeta.elapsedStartMs);
        if (nextText && elapsed.textContent !== nextText) elapsed.textContent = nextText;
    }

    function startElapsedTimer(meta) {
        stopElapsedTimer();
        if (!meta.elapsedStartMs) return;

        activeMeta = meta;
        updateElapsedText();
        elapsedTimer = window.setInterval(updateElapsedText, ELAPSED_REFRESH_MS);
    }

    function renderPreview(meta, state) {
        const tip = getTooltip();
        const displayMeta = {
            ...meta,
            channelName: meta.channelName || meta.channelId || "",
            elapsedText: meta.elapsedStartMs ? formatElapsedFromMs(meta.elapsedStartMs) : meta.elapsedText,
            title: meta.title || (state === "loading" ? LOADING_TITLE : UNKNOWN_TITLE),
        };

        tip.dataset.state = state;
        updateMedia(tip, displayMeta);
        updateBody(tip, displayMeta);
        tip.setAttribute("data-show", "1");
        startElapsedTimer(displayMeta);
        positionTooltip(activeInfo?.item || activeInfo?.link);
    }

    function stopInjectedDisconnectObserver() {
        injectedDisconnectObserver?.disconnect();
        injectedDisconnectObserver = null;
    }

    function startInjectedDisconnectObserver() {
        stopInjectedDisconnectObserver();
        if (!document.body || !activeInjectedInfo) return;

        injectedDisconnectObserver = new MutationObserver(() => {
            if (stopIfContextLost()) return;
            if (
                !activeInjectedInfo?.card?.isConnected ||
                !activeInjectedInfo?.host?.isConnected ||
                (activeInjectedInfo.video && !activeInjectedInfo.video.isConnected)
            ) {
                hideInjectedPreview();
            }
        });
        injectedDisconnectObserver.observe(document.body, { childList: true, subtree: true });
    }

    function clearInjectedFetch() {
        if (injectedFetchController) {
            injectedFetchController.abort();
            injectedFetchController = null;
        }
    }

    function renderInjectedPreview(info, meta) {
        if (activeInjectedInfo !== info || !info.card.isConnected || !info.host.isConnected || !meta.playbackJson) {
            return;
        }

        info.host.querySelectorAll("video.bcfp-list-player").forEach((video) => video.remove());
        const video = document.createElement("video");
        video.className = "bcfp-player bcfp-list-player";
        video.autoplay = true;
        video.controls = false;
        video.playsInline = true;
        video.setAttribute("playsinline", "");
        video.setAttribute(FORCE_MUTED_ATTR, "1");
        video.setAttribute(PLAYER_STATE_ATTR, "loading");
        applyPreviewAudioState(video, false);
        info.video = video;
        info.host.appendChild(video);
        syncPreviewOverlayForVideo(video);
        requestPreviewVideo(video, meta, { playbackDelayMs: 0 });
    }

    function hideInjectedPreview() {
        clearInjectedFetch();
        injectedRequestToken += 1;
        stopInjectedDisconnectObserver();

        const info = activeInjectedInfo;
        activeInjectedInfo = null;
        if (!info) return;

        if (activeListExpansion?.card === info.card) restoreListExpansion();
        clearListPreviewHint(info.card);
        info.card.removeAttribute(ACTIVE_ATTR);
        const players = Array.from(
            new Set([info.video, ...info.host.querySelectorAll("video.bcfp-list-player")].filter(Boolean))
        );
        stopPreviewPlayer();
        for (const video of players) {
            cleanupVideoElement(video);
            video.remove();
        }
    }

    function openInjectedPreview(info) {
        if (activeInjectedInfo?.card === info.card && activeInjectedInfo?.liveId === info.liveId) return;

        hidePreview();
        hideInjectedPreview();
        activeInjectedInfo = info;
        info.card.setAttribute(ACTIVE_ATTR, "1");
        startInjectedDisconnectObserver();
        const token = ++injectedRequestToken;
        const controller = new AbortController();
        injectedFetchController = controller;

        getInjectedPreviewMeta(info, { signal: controller.signal })
            .then((meta) => {
                if (injectedFetchController === controller) injectedFetchController = null;
                if (stopIfContextLost() || token !== injectedRequestToken || activeInjectedInfo !== info) return;
                renderInjectedPreview(info, meta);
            })
            .catch(() => {
                if (injectedFetchController === controller) injectedFetchController = null;
                if (!controller.signal.aborted && token === injectedRequestToken && activeInjectedInfo === info) {
                    info.card.removeAttribute(ACTIVE_ATTR);
                }
            });
    }

    function positionTooltip(anchor) {
        if (!tooltip || !anchor?.isConnected) return;

        const margin = 8;
        const gap = 10;

        tooltip.style.left = "0px";
        tooltip.style.top = "0px";
        tooltip.style.visibility = "hidden";
        tooltip.setAttribute("data-show", "1");

        const anchorRect = anchor.getBoundingClientRect();
        const tipRect = tooltip.getBoundingClientRect();
        const width = tipRect.width || Math.min(CARD_WIDTH, window.innerWidth - margin * 2);
        const height = tipRect.height || 270;

        let left = anchorRect.right + gap;
        if (left + width > window.innerWidth - margin) left = anchorRect.left - width - gap;
        if (left < margin) left = Math.max(margin, window.innerWidth - width - margin);

        let top = anchorRect.top + (anchorRect.height - height) / 2;
        if (top < margin) top = margin;
        if (top + height > window.innerHeight - margin) top = Math.max(margin, window.innerHeight - height - margin);

        tooltip.style.left = `${Math.round(left)}px`;
        tooltip.style.top = `${Math.round(top)}px`;
        tooltip.style.visibility = "";
        syncHoverBridge(anchorRect, {
            bottom: top + height,
            left,
            right: left + width,
            top,
        });
        syncPreviewLayer();
    }

    function clearOpenTimer() {
        if (!openTimer) return;
        window.clearTimeout(openTimer);
        openTimer = 0;
        pendingInfo = null;
    }

    function clearPreviewFetchTimer() {
        if (!previewFetchTimer) return;
        window.clearTimeout(previewFetchTimer);
        previewFetchTimer = 0;
    }

    function abortActiveFetch() {
        if (!activeFetchController) return;
        activeFetchController.abort();
        activeFetchController = null;
    }

    function setActiveItem(item) {
        if (activeInfo?.item && activeInfo.item !== item) activeInfo.item.removeAttribute(ACTIVE_ATTR);
        if (item) item.setAttribute(ACTIVE_ATTR, "1");
    }

    // The row and link React rendered may be reused for another channel or removed while the card is open.
    function isPreviewSourceCurrent(info) {
        if (!info || activeInfo !== info) return false;
        const { item, link } = info;
        if (!item?.isConnected || !link?.isConnected || (item !== link && !item.contains(link))) return false;
        return extractChannelIdFromHref(link.getAttribute("href") || "") === info.channelId;
    }

    function isPreviewRequestCurrent(info, token) {
        if (stopIfContextLost() || token !== requestToken || activeInfo !== info) return false;
        if (isPreviewSourceCurrent(info)) return true;
        hidePreview();
        return false;
    }

    function stopPreviewSourceObserver() {
        previewSourceObserver?.disconnect();
        previewSourceObserver = null;
    }

    function startPreviewSourceObserver(info) {
        stopPreviewSourceObserver();
        if (typeof MutationObserver !== "function" || !document.body) return;

        previewSourceObserver = new MutationObserver(() => {
            if (stopIfContextLost()) return;
            if (activeInfo === info && !isPreviewSourceCurrent(info)) hidePreview();
        });
        previewSourceObserver.observe(document.body, {
            attributeFilter: ["href"],
            attributes: true,
            childList: true,
            subtree: true,
        });
    }

    function startPreviewMetaRequest(info, token) {
        if (!isPreviewRequestCurrent(info, token)) return;

        const fetchController = new AbortController();
        activeFetchController = fetchController;

        getPreviewMeta(info.channelId, info.domMeta, { signal: fetchController.signal })
            .then((meta) => {
                if (activeFetchController === fetchController) activeFetchController = null;
                if (!isPreviewRequestCurrent(info, token)) return;
                renderPreview(meta, "ready");
            })
            .catch(() => {
                if (activeFetchController === fetchController) activeFetchController = null;
                // A timeout inside fetchJson is an AbortError too, but only our own abort means "stop quietly".
                if (fetchController.signal.aborted) return;
                if (!isPreviewRequestCurrent(info, token)) return;
                renderPreview({ ...info.domMeta, title: info.domMeta.title || ERROR_TITLE }, "error");
            });
    }

    function openPreview(info) {
        clearPreviewFetchTimer();
        abortActiveFetch();
        stopPreviewPlayer();
        requestToken += 1;
        const token = requestToken;

        setActiveItem(info.item);
        activeInfo = info;
        startPreviewSourceObserver(info);
        renderPreview(info.domMeta, "loading");
        anchorResizeObserver?.disconnect();
        if (typeof ResizeObserver === "function") {
            anchorResizeObserver = new ResizeObserver(() => {
                if (activeInfo === info && info.item.isConnected) positionTooltip(info.item);
            });
            anchorResizeObserver.observe(info.item);
        }

        const cachedMeta = getCachedPreviewMeta(info.channelId);
        if (cachedMeta) {
            renderPreview(cachedMeta, "ready");
            return;
        }

        previewFetchTimer = window.setTimeout(() => {
            previewFetchTimer = 0;
            startPreviewMetaRequest(info, token);
        }, FOLLOWING_PREVIEW_FETCH_DELAY_MS);
    }

    function hidePreview() {
        anchorResizeObserver?.disconnect();
        anchorResizeObserver = null;
        stopPreviewSourceObserver();
        clearOpenTimer();
        clearHoverBridge();
        clearPreviewFetchTimer();
        abortActiveFetch();
        stopElapsedTimer();
        stopPreviewPlayer();
        requestToken += 1;

        if (activeInfo?.item) activeInfo.item.removeAttribute(ACTIVE_ATTR);
        activeInfo = null;

        if (tooltip) {
            clearSoundFeedback(tooltip);
            tooltip.removeAttribute("data-show");
            setPreviewLayer(tooltip, false);
            tooltip.removeAttribute("data-state");
            delete tooltip.dataset.channelId;
            tooltip.replaceChildren();
        }
    }

    function scheduleOpen(info) {
        if (activeInfo?.channelId === info.channelId && activeInfo.item === info.item) {
            positionTooltip(info.item);
            return;
        }

        clearOpenTimer();
        if (HOVER_OPEN_DELAY_MS <= 0) {
            if (!info.item.isConnected || !info.link.isConnected) return;
            openPreview(info);
            return;
        }

        pendingInfo = info;
        openTimer = window.setTimeout(() => {
            openTimer = 0;
            if (!pendingInfo || !pendingInfo.item.isConnected || !pendingInfo.link.isConnected) return;
            openPreview(pendingInfo);
            pendingInfo = null;
        }, HOVER_OPEN_DELAY_MS);
    }

    function isVisiblePreviewVideo(video) {
        if (!(video instanceof HTMLVideoElement) || !video.isConnected) return false;
        if (video.classList.contains("bcfp-player")) {
            return video.getAttribute(PLAYER_STATE_ATTR) === "ready";
        }
        if (video.paused || video.readyState < 2) return false;
        const rect = video.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 45) return false;
        const style = getComputedStyle(video);
        return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
    }

    function findLiveListCard(target) {
        if (!(target instanceof Element) || !isLiveListRoute()) return null;
        const marked = target.closest(`[${CATEGORY_CARD_ATTR}="1"]`);
        if (marked instanceof HTMLElement) return marked;

        const directAnchor = target.closest(LIVE_LINK_SELECTOR);
        if (directAnchor instanceof HTMLElement && directAnchor.querySelector("video")) return directAnchor;

        let node = target;
        for (let depth = 0; node instanceof HTMLElement && node !== document.body && depth < 7; depth += 1) {
            if (node.querySelector("video") && node.querySelector(LIVE_LINK_SELECTOR)) return node;
            node = node.parentElement;
        }
        return null;
    }

    function findListPreviewVideo(card, target) {
        const direct = target instanceof Element ? target.closest("video") : null;
        if (direct instanceof HTMLVideoElement && card.contains(direct) && isVisiblePreviewVideo(direct)) return direct;
        return Array.from(card.querySelectorAll("video")).find(isVisiblePreviewVideo) || null;
    }

    function getListPreviewSurface(card, video) {
        return (
            video.closest(`[${CATEGORY_PREVIEW_HOST_ATTR}="1"]`) ||
            video.closest(LIVE_LINK_SELECTOR) ||
            video.parentElement ||
            card
        );
    }

    function restoreVideoAudioState(video, state) {
        if (!(video instanceof HTMLVideoElement) || !state) return;
        video.muted = state.muted;
        video.defaultMuted = state.defaultMuted;
        video.volume = state.volume;
        if (state.hadMutedAttribute) video.setAttribute("muted", "");
        else video.removeAttribute("muted");
    }

    function getListExpansionQualityState(video) {
        const session = activeVideoSession;
        if (session?.video !== video || !session?.hls) return null;
        return {
            capLevelToPlayerSize: session.hls.capLevelToPlayerSize !== false,
            hls: session.hls,
            video,
        };
    }

    function applyListFocusQuality(state) {
        if (!state?.hls || activeVideoSession?.hls !== state.hls || activeVideoSession?.video !== state.video) return;
        try {
            state.hls.capLevelToPlayerSize = false;
            setPreviewQualityCap(state.hls, PREVIEW_FOCUS_MAX_HEIGHT);
        } catch (_) {
            // A disappearing preview may destroy its HLS instance during focus teardown.
        }
    }

    function restoreListPreviewQuality(state) {
        if (!state?.hls || activeVideoSession?.hls !== state.hls || activeVideoSession?.video !== state.video) return;
        try {
            state.hls.capLevelToPlayerSize = state.capLevelToPlayerSize;
            setPreviewQualityCap(state.hls, PREVIEW_MAX_HEIGHT);
        } catch (_) {
            // HLS teardown owns the remaining cleanup when the preview is already gone.
        }
    }

    function stopListExpansionObserver() {
        listExpansionObserver?.disconnect();
        listExpansionObserver = null;
    }

    function startListExpansionObserver(state) {
        stopListExpansionObserver();
        if (!(state?.card instanceof HTMLElement)) return;
        listExpansionObserver = new MutationObserver(() => {
            if (stopIfContextLost() || activeListExpansion !== state) return;
            if (!state.card.isConnected || !state.surface?.isConnected || !state.video?.isConnected) {
                restoreListExpansion();
            }
        });
        listExpansionObserver.observe(state.card, { childList: true, subtree: true });
    }

    function restoreListExpansion() {
        const state = activeListExpansion;
        activeListExpansion = null;
        stopListExpansionObserver();
        if (!state) return;

        const previewConnected = state.surface?.isConnected && state.video?.isConnected;
        if (!previewConnected) clearListPreviewHint(state.surface);
        state.surface?.removeAttribute(LIST_EXPANDED_ATTR);
        state.surface?.style?.removeProperty("--bcfp-expand-origin");
        restoreListPreviewQuality(state.quality);
        restoreVideoAudioState(state.video, state.audio);
        if (previewConnected) ensureListPreviewHint(state.surface, false);
    }

    function getExpansionOrigin(surface) {
        const rect = surface.getBoundingClientRect();
        const center = rect.left + rect.width / 2;
        if (center < window.innerWidth / 3) return "left center";
        if (center > (window.innerWidth * 2) / 3) return "right center";
        return "center center";
    }

    function expandListPreview(card, video, surface) {
        restoreListExpansion();
        const audio = {
            defaultMuted: video.defaultMuted,
            hadMutedAttribute: video.hasAttribute("muted"),
            muted: video.muted,
            volume: video.volume,
        };
        const quality = getListExpansionQualityState(video);
        const soundApplied = isRightClickSoundEnabled();

        activeListExpansion = { audio, card, quality, soundApplied, surface, video };
        startListExpansionObserver(activeListExpansion);
        surface.style.setProperty("--bcfp-expand-origin", getExpansionOrigin(surface));
        surface.setAttribute(LIST_EXPANDED_ATTR, "1");
        ensureListPreviewHint(surface, true);
        applyListFocusQuality(quality);
        if (!soundApplied) return;

        applyPreviewAudioState(video, true, { ensureAudible: true });
        if (activeVideoSession?.video === video && activeVideoRequestId) {
            runPreviewPlay(video, activeVideoRequestId, true);
        }
    }

    function disableListExpansionSound() {
        const state = activeListExpansion;
        if (!state?.soundApplied) return;
        state.soundApplied = false;
        restoreVideoAudioState(state.video, state.audio);
        ensureListPreviewHint(state.surface, true);
    }

    function syncAudibleActivePreviewVolume() {
        const volume = getConfiguredPreviewVolume();
        const sessionVideo = activeVideoSession?.video;
        if (sessionVideo?.isConnected && !sessionVideo.muted) sessionVideo.volume = volume;

        const focused = activeListExpansion;
        if (
            focused?.soundApplied &&
            focused.video !== sessionVideo &&
            focused.video?.isConnected &&
            !focused.video.muted
        ) {
            focused.video.volume = volume;
        }
    }

    function persistFollowingPreviewSound(enabled) {
        featureOptions = { ...featureOptions, followingPreviewSoundEnabled: enabled };
        if (typeof settingsStoreSet !== "function") return;
        void settingsStoreSet("sync", { followingPreviewSoundEnabled: enabled }).catch(() => {});
    }

    function clearSoundFeedback(container = null) {
        if (container && soundFeedbackEl && !container.contains(soundFeedbackEl)) return;
        if (soundFeedbackTimer) {
            window.clearTimeout(soundFeedbackTimer);
            soundFeedbackTimer = 0;
        }
        soundFeedbackSurface?.classList.remove("bcfp-sound-feedback-host");
        soundFeedbackEl?.remove();
        soundFeedbackEl = null;
        soundFeedbackSurface = null;
    }

    function clearListPreviewHint(container = null) {
        if (container && listHintEl && !container.contains(listHintEl)) return;
        listHintSurface?.classList.remove("bcfp-list-hint-host");
        listHintSurface?.removeAttribute(LIST_HINT_SURFACE_ATTR);
        listHintEl?.remove();
        listHintEl = null;
        listHintSurface = null;
    }

    function getListPreviewHintText() {
        return isRightClickSoundEnabled() ? "우클릭 시 확대 및 소리 재생" : "우클릭 시 확대";
    }

    function ensureListPreviewHint(surface, expanded = surface?.hasAttribute?.(LIST_EXPANDED_ATTR)) {
        if (!(surface instanceof HTMLElement) || !surface.isConnected) return null;
        if (expanded) {
            clearListPreviewHint();
            return null;
        }
        if (listHintSurface !== surface || !listHintEl?.isConnected) clearListPreviewHint();

        if (!listHintEl) {
            const hint = document.createElement("div");
            hint.className = "bcfp-list-hint";
            hint.setAttribute(LIST_HINT_ATTR, "1");
            hint.setAttribute("aria-hidden", "true");

            // Showing the hint must not depend on the static-position fix: injected hosts are already relative.
            const surfacePosition = window.getComputedStyle(surface).position;
            if (!surfacePosition || surfacePosition === "static") {
                surface.classList.add("bcfp-list-hint-host");
            }
            surface.setAttribute(LIST_HINT_SURFACE_ATTR, "1");
            surface.appendChild(hint);
            listHintEl = hint;
            listHintSurface = surface;
        }

        listHintEl.textContent = getListPreviewHintText();
        return listHintEl;
    }

    function createSoundFeedbackIcon(soundOn) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.classList.add("bcfp-sound-feedback-icon");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");

        const speaker = document.createElementNS("http://www.w3.org/2000/svg", "path");
        speaker.setAttribute("fill", "currentColor");
        speaker.setAttribute("d", "M4 9v6h4l5 4V5L8 9H4Z");
        svg.appendChild(speaker);

        const state = document.createElementNS("http://www.w3.org/2000/svg", "path");
        state.setAttribute("fill", "none");
        state.setAttribute("stroke", "currentColor");
        state.setAttribute("stroke-linecap", "round");
        state.setAttribute("stroke-linejoin", "round");
        state.setAttribute("stroke-width", "2");
        state.setAttribute("d", soundOn ? "M16 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11" : "m16 9 5 5m0-5-5 5");
        svg.appendChild(state);
        return svg;
    }

    function updateSoundFeedbackState(feedback, soundOn) {
        feedback.setAttribute("data-sound", soundOn ? "on" : "off");
        feedback.setAttribute("data-tooltip", soundOn ? "우클릭으로 소리 끄기" : "우클릭으로 소리 켜기");
        feedback.setAttribute(
            "aria-label",
            soundOn ? "미리보기 소리 켜짐, 우클릭으로 소리 끄기" : "미리보기 소리 꺼짐, 우클릭으로 소리 켜기"
        );
        feedback.querySelector(".bcfp-sound-feedback-icon")?.replaceWith(createSoundFeedbackIcon(soundOn));
        const label = feedback.querySelector(".bcfp-sound-feedback-label");
        if (label) label.textContent = soundOn ? "소리 켜짐" : "소리 꺼짐";
    }

    function ensureSoundFeedback(surface, soundOn) {
        if (!isRightClickSoundEnabled() || !(surface instanceof HTMLElement) || !surface.isConnected) return null;
        if (soundFeedbackSurface !== surface || !soundFeedbackEl?.isConnected) clearSoundFeedback();

        if (!soundFeedbackEl) {
            const feedback = document.createElement("div");
            feedback.className = "bcfp-sound-feedback";
            feedback.setAttribute(SOUND_FEEDBACK_ATTR, "1");
            feedback.setAttribute("aria-atomic", "true");

            const label = document.createElement("span");
            label.className = "bcfp-sound-feedback-label";
            feedback.append(createSoundFeedbackIcon(soundOn), label);

            const surfacePosition = window.getComputedStyle(surface).position;
            if (!surfacePosition || surfacePosition === "static") {
                surface.classList.add("bcfp-sound-feedback-host");
            }
            surface.appendChild(feedback);
            soundFeedbackEl = feedback;
            soundFeedbackSurface = surface;
        }

        updateSoundFeedbackState(soundFeedbackEl, soundOn);
        return soundFeedbackEl;
    }

    function syncPreviewOverlayForVideo(video) {
        if (!(video instanceof HTMLVideoElement) || !video.isConnected) return null;
        const followingMedia = video.closest(`#${TOOLTIP_ID} .bcfp-media`);
        if (followingMedia instanceof HTMLElement) {
            clearListPreviewHint();
            return ensureSoundFeedback(followingMedia, !video.muted && video.volume > 0);
        }

        const card = findLiveListCard(video);
        const surface = card ? getListPreviewSurface(card, video) : null;
        if (!(surface instanceof HTMLElement)) return null;
        clearSoundFeedback();
        return ensureListPreviewHint(surface);
    }

    function showSoundFeedback(surface, soundOn) {
        const feedback = ensureSoundFeedback(surface, soundOn);
        if (!feedback) return;

        feedback.setAttribute("role", "status");
        feedback.setAttribute("aria-live", "polite");
        feedback.setAttribute("data-expanded", "1");
        if (soundFeedbackTimer) window.clearTimeout(soundFeedbackTimer);
        soundFeedbackTimer = window.setTimeout(() => {
            if (soundFeedbackEl !== feedback) return;
            soundFeedbackTimer = 0;
            feedback.removeAttribute("data-expanded");
        }, SOUND_FEEDBACK_DURATION_MS);
    }

    function toggleFollowingPreviewSound(video) {
        const soundOn = !video.muted && video.volume > 0;
        const nextSoundOn = !soundOn;
        applyPreviewAudioState(video, nextSoundOn, { ensureAudible: nextSoundOn });
        if (nextSoundOn && activeVideoSession?.video === video && activeVideoRequestId) {
            runPreviewPlay(video, activeVideoRequestId, true);
        } else if (!nextSoundOn) {
            removeSoundUnlockBadge(video);
        }
        tooltip?.setAttribute("data-sound", nextSoundOn ? "on" : "off");
        persistFollowingPreviewSound(nextSoundOn);
        return nextSoundOn;
    }

    function handleContextMenu(event) {
        if (stopIfContextLost()) return;
        if (!(event.target instanceof Element)) return;

        const followingTip = event.target.closest(`#${TOOLTIP_ID}`);
        if (followingTip && followingTip === tooltip) {
            // Toggling sound saves the synced choice, so only a real right click (or menu key) may do it.
            if (!event.isTrusted || !isRightClickSoundEnabled()) return;
            const media = event.target.closest(".bcfp-media");
            const video = media?.querySelector("video.bcfp-player");
            if (!media || !followingTip.contains(media) || !isVisiblePreviewVideo(video)) return;
            event.preventDefault();
            event.stopPropagation();
            showSoundFeedback(media, toggleFollowingPreviewSound(video));
            return;
        }

        const card = findLiveListCard(event.target);
        if (!card) return;
        const video = findListPreviewVideo(card, event.target);
        if (!video) return;
        const surface = getListPreviewSurface(card, video);
        if (!(surface instanceof HTMLElement) || !surface.contains(event.target)) return;

        event.preventDefault();
        event.stopPropagation();
        if (activeListExpansion?.video === video) {
            restoreListExpansion();
            return;
        }
        expandListPreview(card, video, surface);
    }

    function handleKeyDown(event) {
        if (event.key === "Escape") restoreListExpansion();
    }

    function handlePointerDown(event) {
        if (!activeListExpansion || !(event.target instanceof Node)) return;
        if (!activeListExpansion.surface?.contains(event.target)) restoreListExpansion();
    }

    function handleFollowingDragStart(event) {
        if (resolveHoverInfo(event.target)) hidePreview();
    }

    function handlePageChange() {
        clearSoundFeedback();
        restoreListExpansion();
        clearListPreviewHint();
        hideInjectedPreview();
        hidePreview();
    }

    // A background tab gets no pointerout, so hidden or unloading pages end hover previews and their audio here.
    function handleVisibilityChange() {
        if (document.visibilityState === "hidden") handlePageChange();
    }

    function handlePageHide() {
        handlePageChange();
    }

    function handlePointerOver(event) {
        if (stopIfContextLost()) return;
        const injectedInfo = resolveInjectedPreviewInfo(event.target);
        if (injectedInfo) {
            openInjectedPreview(injectedInfo);
            return;
        }
        const info = resolveHoverInfo(event.target);
        if (!info) {
            const card = findLiveListCard(event.target);
            const video = card ? findListPreviewVideo(card, event.target) : null;
            if (video) syncPreviewOverlayForVideo(video);
            return;
        }
        hideInjectedPreview();
        scheduleOpen(info);
    }

    function handlePointerOut(event) {
        const related = event.relatedTarget;
        if (
            listHintSurface?.contains(event.target) &&
            !(related instanceof Node && listHintSurface.contains(related)) &&
            !activeInjectedInfo?.card?.contains(listHintSurface)
        ) {
            clearListPreviewHint(listHintSurface);
        }
        if (activeListExpansion && !(related instanceof Node && activeListExpansion.surface?.contains(related))) {
            restoreListExpansion();
        }

        if (activeInjectedInfo) {
            if (related instanceof Node && activeInjectedInfo.card.contains(related)) return;
            const movedToSameCard =
                related instanceof Element && resolveInjectedPreviewInfo(related)?.card === activeInjectedInfo.card;
            if (movedToSameCard) return;
            hideInjectedPreview();
        }

        if (!activeInfo && !pendingInfo) return;

        const current = activeInfo || pendingInfo;
        if (related instanceof Node && current.item?.contains(related)) return;
        if (related instanceof Node && tooltip?.contains(related)) return;
        if (related instanceof Node && hoverBridge?.contains(related)) return;

        const movedToSameItem = related instanceof Element && resolveHoverInfo(related)?.item === current.item;
        if (movedToSameItem) return;

        hidePreview();
    }

    function handleTooltipPointerLeave(event) {
        const related = event.relatedTarget;
        if (related instanceof Node && activeInfo?.item?.contains(related)) return;
        if (related instanceof Node && hoverBridge?.contains(related)) return;
        hidePreview();
    }

    function handlePreviewPlaying(event) {
        if (event.target instanceof HTMLVideoElement) syncPreviewOverlayForVideo(event.target);
    }

    function handleViewportChange(event) {
        restoreListExpansion();
        if (activeInjectedInfo && (!activeInjectedInfo.card.isConnected || !activeInjectedInfo.host.isConnected)) {
            hideInjectedPreview();
        }
        if (activeInfo?.item?.isConnected) {
            const unrelatedScroll =
                event?.type === "scroll" && event.target instanceof Element && !event.target.contains(activeInfo.item);
            if (!unrelatedScroll) positionTooltip(activeInfo.item);
        } else if (activeInfo) hidePreview();
    }

    function installListeners() {
        if (listenersInstalled) return;

        listenersInstalled = true;
        CheeseSpanner.utils.ensureUiTheme?.();
        injectStyleOnce(STYLE_ID, STYLE_TEXT);
        document.addEventListener("pointerover", handlePointerOver, true);
        document.addEventListener("pointerout", handlePointerOut, true);
        document.addEventListener("pointerdown", handlePointerDown, true);
        window.addEventListener("dragstart", handleFollowingDragStart, true);
        document.addEventListener("contextmenu", handleContextMenu, true);
        document.addEventListener("keydown", handleKeyDown, true);
        document.addEventListener("playing", handlePreviewPlaying, true);
        window.addEventListener("scroll", handleViewportChange, true);
        window.addEventListener("resize", handleViewportChange);
        document.addEventListener("visibilitychange", handleVisibilityChange);
        window.addEventListener("pagehide", handlePageHide);
        document.addEventListener(MULTIVIEW_LAYER_EVENT, handleMultiviewLayerChange);
        removePageChangeDetection = startPageChangeDetection(handlePageChange);
    }

    function uninstallListeners() {
        if (!listenersInstalled) return;

        listenersInstalled = false;
        document.removeEventListener("pointerover", handlePointerOver, true);
        document.removeEventListener("pointerout", handlePointerOut, true);
        document.removeEventListener("pointerdown", handlePointerDown, true);
        window.removeEventListener("dragstart", handleFollowingDragStart, true);
        document.removeEventListener("contextmenu", handleContextMenu, true);
        document.removeEventListener("keydown", handleKeyDown, true);
        document.removeEventListener("playing", handlePreviewPlaying, true);
        window.removeEventListener("scroll", handleViewportChange, true);
        window.removeEventListener("resize", handleViewportChange);
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        window.removeEventListener("pagehide", handlePageHide);
        document.removeEventListener(MULTIVIEW_LAYER_EVENT, handleMultiviewLayerChange);

        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }

        handlePageChange();
        clearSoundFeedback();
        clearListPreviewHint();
        if (tooltip) {
            tooltip.remove();
            tooltip = null;
        }
        document.getElementById(STYLE_ID)?.remove();
    }

    function applyOptions(options) {
        if (stopIfContextLost()) return;
        const previousOptions = featureOptions;
        featureOptions = options;
        publishFastHoverOptions();
        if (previousOptions.livePreviewRightClickSoundEnabled !== false && !isRightClickSoundEnabled()) {
            disableListExpansionSound();
            clearSoundFeedback();
        }
        if (previousOptions.livePreviewRightClickSoundEnabled !== options.livePreviewRightClickSoundEnabled) {
            if (listHintSurface?.isConnected) {
                ensureListPreviewHint(listHintSurface, activeListExpansion?.surface === listHintSurface);
            }
            syncPreviewOverlayForVideo(activeVideoSession?.video || activeInjectedInfo?.video);
        }
        if (previousOptions.followingPreviewVolumePercent !== options.followingPreviewVolumePercent) {
            syncAudibleActivePreviewVolume();
        }
        if (isFeatureEnabled()) installListeners();
        else uninstallListeners();
    }

    bindFeatureOptions(applyOptions);
    onReady(() => {
        publishFastHoverOptions();
        if (isFeatureEnabled()) installListeners();
    });
})();
