/**
 * features/autoQualityPage.js — 자동 화질 기능의 페이지 측(MAIN world) 실행부: 실제 화질 트랙 전환.
 *
 * 실행 컨텍스트: manifest의 MAIN world(페이지) 콘텐츠 스크립트로 직접 로드된다. 확장 URL로 자기 자신을
 *   다시 주입하지 않으며 web_accessible_resources에 등록하지 않는다.
 * 동작 위치: PLAYBACK_ROUTE_RE(/^\/(?:live|video)(?:\/|$)/)에 매칭하는 라이브/VOD 재생 라우트의 video 및
 *   pzp 계열 플레이어 요소.
 * 하는 일: 라이브의 검증된 React 소유 플레이어와 화질 메뉴를 먼저 찾고, 메뉴의 선택 이벤트를 통해
 *   화질을 적용한다. 실측한 1080p·720p 저지연 선택의 취소 결과만 보정하며 재생 메타데이터는 바꾸지 않는다.
 *   첫 재생 전 자동 선택은 playing까지 기다려 네이티브 초기 play 요청과 겹치지 않게 한다.
 *   첫 재생·선택 Promise 대기 중에는 완료 신호로 재개하고, 두 world의 반복 조회를 중단한다.
 *   그 밖의 기존 플레이어 객체(_corePlayer 등)와 videoTracks를 탐색해
 *   원하는 해상도 트랙을 직접 선택한다. 화질 전환 후 재생 시간/재생 상태를 복원하고, VOD 시작 시점의
 *   이어보기 유도 UI, URL의 currentTime 파라미터, 댓글 타임라인 클릭 탐색과 화질 적용 타이밍이 겹치지
 *   않도록 여러 지연/재시도 창을 관리한다. Object.defineProperty 등을 패치해 플레이어가 나중에
 *   videoTracks를 정의하는 경우도 추적한다.
 * 의존: 없음 (isolated world 전역에 접근 불가). window/document만 사용한다.
 * 옵션 키: 없음 — 자동 화질 활성 상태는 STATE_ATTR로 전달받는다.
 * DOM 마커: document.documentElement에 data-cheese-spanner-auto-quality-status(진단용 결과) 속성을 쓴다.
 * 통신: isolated world의 features/autoQuality.js가 쓰는 data-cheese-spanner-auto-quality-request를 읽고
 *   data-cheese-spanner-auto-quality-result에 결과를 써서 응답하며, window Event
 *   cheese-spanner:auto-quality:apply(요청 트리거)를 수신한다. 활성화 상태는
 *   data-cheese-spanner-auto-quality-state 속성 + cheese-spanner:auto-quality:state 이벤트로 받는다.
 *   라우트 변경은 features/routeBridgePage.js가 보내는 cheese-spanner:routechange 이벤트로 받는다.
 *   스트림 정보는 현재 메인 video의 data-bcsi-request와 cheese-spanner:stream-info:read로 요청하며,
 *   제어 옵션과 독립적으로 읽은 최소 현재 트랙 정보를 data-bcsi-result에 동기로 반환한다.
 * 주요 진입점: syncAutoQualityState(설정/라우트), getLiveQualityPlayer(라이브 연결),
 *   applyLiveQualitySelection(메뉴 선택), applyQualityToPlayer(기존 트랙), clearPageAutoApply(정리).
 */
(() => {
    const INSTALL_FLAG = "__cheeseSpannerAutoQualityPageInstalled";

    if (window[INSTALL_FLAG]) return;
    try {
        Object.defineProperty(window, INSTALL_FLAG, { value: true });
    } catch (_) {
        window[INSTALL_FLAG] = true;
    }

    const APPLY_EVENT = "cheese-spanner:auto-quality:apply";
    const REQUEST_ATTR = "data-cheese-spanner-auto-quality-request";
    const RESULT_ATTR = "data-cheese-spanner-auto-quality-result";
    const STATE_EVENT = "cheese-spanner:auto-quality:state";
    const ROUTE_CHANGE_EVENT = "cheese-spanner:routechange";
    const STATE_ATTR = "data-cheese-spanner-auto-quality-state";
    const STATUS_ATTR = "data-cheese-spanner-auto-quality-status";
    const STREAM_INFO_READ_EVENT = "cheese-spanner:stream-info:read";
    const STREAM_INFO_REQUEST_ATTR = "data-bcsi-request";
    const STREAM_INFO_RESULT_ATTR = "data-bcsi-result";
    const DEFAULT_QUALITY = "1080p";
    const PLAYBACK_ROUTE_RE = /^\/(?:live|video)(?:\/|$)/;
    const PAGE_APPLY_WINDOW_MS = 8000;
    const TRACK_RECOVERY_WINDOW_MS = 5000;
    const PAGE_FAST_RETRY_WINDOW_MS = 3000;
    const PAGE_FAST_RETRY_DELAY_MS = 90;
    const PAGE_SLOW_RETRY_DELAY_MS = 350;
    const PAGE_VERIFY_DELAY_MS = 180;
    const FULL_PLAYER_SCAN_INTERVAL_MS = 1200;
    const NEARBY_PLAYER_CANDIDATE_LIMIT = 160;
    const PLAYBACK_RESTORE_DELAY_MS = 250;
    const PLAYBACK_RESTORE_RETRY_MS = 180;
    const PLAYBACK_RESTORE_MAX_ATTEMPTS = 12;
    const STARTUP_AUTOPLAY_GRACE_MS = 3500;
    const RESTORE_TIME_EPSILON_SECONDS = 1.5;
    const RESTORE_TIME_ALLOWED_DRIFT_SECONDS = 2.5;
    const VOD_STARTUP_READY_SECONDS = 1.25;
    const VOD_STARTUP_MAX_WAIT_MS = 1500;
    const VOD_STARTUP_SEEK_SETTLE_MS = 180;
    const VOD_RESUME_CONTROL_TEXT_RE = /(?:이어\s*보기|이어서\s*보기|마지막\s*시청|보던\s*위치|시청\s*중인\s*위치)/;
    const USER_MEDIA_INTENT_WINDOW_MS = 1500;
    const COMMENT_TIMELINE_SEEK_EPSILON_SECONDS = 1.25;
    const COMMENT_TIMELINE_SEEK_STABLE_MS = 450;
    const COMMENT_TIMELINE_SEEK_INTENT_WINDOW_MS = 5000;
    const COMMENT_TIMELINE_SEEK_RETRIES = [500, 1000, 1700, 2600, 3400];
    const COMMENT_TIMELINE_SEEK_CLEANUP_MS =
        COMMENT_TIMELINE_SEEK_RETRIES[COMMENT_TIMELINE_SEEK_RETRIES.length - 1] + COMMENT_TIMELINE_SEEK_STABLE_MS + 100;
    const URL_START_PARAM = "currentTime";
    const URL_START_SEEK_EPSILON_SECONDS = 1.25;
    const URL_START_SEEK_STABLE_MS = 650;
    const URL_START_SEEK_INTENT_WINDOW_MS = 12000;
    const URL_START_SEEK_RETRIES = [250, 700, 1200, 2000, 3200, 5000, 7500, 10500];
    const URL_START_SEEK_CLEANUP_MS =
        URL_START_SEEK_RETRIES[URL_START_SEEK_RETRIES.length - 1] + URL_START_SEEK_STABLE_MS + 100;
    const MAX_TRACKED_QUALITY_TARGETS = 40;
    const TIMECODE_TEXT_RE = /^(?:\d{1,2}:)?\d{1,2}:\d{2}$/;
    const QUALITY_TARGET_KEYS = [
        "_corePlayer",
        "corePlayer",
        "_player",
        "player",
        "_controller",
        "controller",
        "_mediaController",
        "mediaController",
    ];
    const PLAYER_INTERACTION_SELECTOR = [
        "video",
        "pzp-pc",
        "pzp-player",
        "pzp-core-player",
        "pzp-pc-player",
        "[class^='pzp']",
        "[class*=' pzp']",
    ].join(", ");
    const PLAYER_DISCOVERY_SELECTORS = Object.freeze([
        "pzp-pc",
        "pzp-player",
        "pzp-core-player",
        "pzp-pc-player",
        "[class^='pzp']",
        "[class*=' pzp']",
    ]);
    const PLAYER_MUTATION_SELECTOR = `video, :is(${PLAYER_DISCOVERY_SELECTORS.join(", ")}):not(.cheese-spanner-player-tooltip)`;
    const EXTENSION_PREVIEW_VIDEO_SELECTOR =
        "[data-bcfp-player-mount], .bcfp-player, [data-bcfp-tooltip], [data-bcmv-video]";
    // MAIN world라 content.js를 쓸 수 없어 같은 이름·같은 문자열 사본을 둔다(release-safety 테스트가 일치 확인).
    // 2026-11-05 공개 번들 기준 라이브 프리롤·미드롤 wrapper 아래 광고 영상과 광고용 contentVideo 더미를 뺀다.
    const NATIVE_AD_MEDIA_SELECTOR =
        '[data-role="imaAdContainerEl"], [data-role="gvAdContainerEl"], #preAdPlayerWrapper, #midAdPlayerWrapper';
    const ROUTE_MEDIA_LOAD_EVENTS = ["emptied", "loadstart", "loadedmetadata"];
    const VOD_AUXILIARY_EVENT = "cheese-spanner:vod-multiview:auxiliary";

    let cachedPlayer = null;
    let liveQualityBinding = null;
    let nativeLivePlayerSeen = false;
    let preferredQuality = DEFAULT_QUALITY;
    let pageApplyTimer = 0;
    let pageApplyDueAt = 0;
    let pageApplyStartedAt = 0;
    let pageApplyDeadline = 0;
    let pageApplyWindowSeq = 0;
    let observedTrackList = null;
    let pageObserver = null;
    let lastFullPlayerScanAt = 0;
    let playerSearchMisses = 0;
    let autoQualityEnabled = true;
    let liveQualityIntentKey = "";
    const nativeSelectionLocks = new WeakMap();
    const auxiliaryQualityBindings = new Map();
    const streamInfoSources = new WeakMap();
    let streamInfoSourceSequence = 0;
    let commentTimelineSeekSeq = 0;
    let activeCommentTimelineSeek = null;
    let lastCommentTimelineSeekAt = 0;
    let lastCommentTimelineSeekRoute = "";
    let lastUserMediaIntentAt = 0;
    let vodGuardVideo = null;
    let vodStartupHref = "";
    let vodStartupFirstSeenAt = 0;
    let vodStartupMediaReadyAt = 0;
    let vodStartupLastSeekAt = 0;
    let vodStartupSettled = false;
    let stableVodApplyKey = "";
    let stableVodApplyVideo = null;
    let stableVodApplyPlayer = null;
    let stableVodApplyVerifyWindow = 0;
    let stableVodHeight = 0;
    let stableVodSelectionAt = -Infinity;
    let vodEntryOpenedAt = performance.now();
    let stableLiveApplyKey = "";
    let stableLiveApplyPlayer = null;
    let stableLiveApplyVideo = null;
    let stableLiveApplyReason = "";
    let stableLiveApplyVerifyWindow = 0;
    let urlStartSeekSeq = 0;
    let activeUrlStartSeek = null;
    let lastUrlStartSeekAt = 0;
    let lastUrlStartSeekKey = "";
    let pageEventListenersInstalled = false;
    const trackedQualityTargets = [];
    let cachedRoutePathname = "";
    let cachedIsPlaybackRoute = false;
    let cachedIsVodRoute = false;
    let resumeControlCacheHref = "";
    let resumeControlCacheExpiresAt = 0;
    let resumeControlCacheValue = false;
    let qualityTargetRouteKey = location.pathname;
    let awaitingRouteApplyRequest = false;
    let playbackRestoreSeq = 0;
    let playbackRestoreTimer = 0;
    let routeMediaGate = null;
    // video → { source, route }: 지금 요소에 남은 매체가 어느 재생 경로의 것인지. 홈·목록을 거친 라이브 PiP처럼
    // 같은 매체를 그대로 이어 보는 원래 경로로 돌아오면 이전 경로의 스트림으로 보지 않는다.
    const routeMediaOwners = new WeakMap();

    const nativeDefineProperty = Object.defineProperty;
    const nativeDefineProperties = Object.defineProperties;
    const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
    const nativeReflectGet = Reflect?.get;
    const nativeReflectDefineProperty = Reflect?.defineProperty;
    const DEFINE_PATCH_FLAG = "__cheeseSpannerAutoQualityDefinePatch";
    const DEFINE_PATCH_NATIVE = "__cheeseSpannerAutoQualityDefineNative";
    let qualityTargetInterceptorInstalled = false;

    function refreshRouteCache() {
        if (cachedRoutePathname === location.pathname) return;
        cachedRoutePathname = location.pathname;
        cachedIsPlaybackRoute = PLAYBACK_ROUTE_RE.test(cachedRoutePathname);
        cachedIsVodRoute = /^\/video(?:\/|$)/.test(cachedRoutePathname);
    }

    function clearQualityTargetRouteState() {
        detachLiveQualityBinding();
        nativeLivePlayerSeen = false;
        cachedPlayer = null;
        trackedQualityTargets.length = 0;
        lastFullPlayerScanAt = 0;
        playerSearchMisses = 0;
        clearStableVodApply();
        clearStableLiveApply();
    }

    function clearRouteMediaGate() {
        const gate = routeMediaGate;
        routeMediaGate = null;
        const video = gate?.videoRef.deref();
        if (!video) return;
        for (const type of ROUTE_MEDIA_LOAD_EVENTS) video.removeEventListener(type, gate.onLoad, true);
    }

    // URL이 먼저 바뀌면 같은 video에 이전 방송·영상이 남아 있다. 새 매체가 실제로 로드되기 전(소스 변경이나
    // emptied·loadstart·loadedmetadata 전)의 트랙을 새 경로의 입장 적용 완료로 기록하지 않는다.
    function rememberRouteMediaOwner(video, route = location.pathname) {
        if (!(video instanceof HTMLVideoElement) || !PLAYBACK_ROUTE_RE.test(route)) return;
        routeMediaOwners.set(video, { source: readLooseProp(video, "currentSrc"), route });
    }

    function armRouteMediaGate(previousRouteKey, nextRouteKey) {
        const previousGate = routeMediaGate;
        clearRouteMediaGate();
        const video = getMainVideo();
        if (!(video instanceof HTMLVideoElement)) return;
        const source = readLooseProp(video, "currentSrc");
        // 아직 이전 경로의 스트림으로 막혀 있던 매체는 그 경로의 것으로 남기고, 아니면 떠나는 경로의 매체로 기억한다.
        const stillGated = previousGate?.videoRef.deref() === video && previousGate.source === source;
        if (!stillGated) rememberRouteMediaOwner(video, previousRouteKey);
        const owner = routeMediaOwners.get(video);
        if (owner?.source === source && owner.route === nextRouteKey) return;
        // 영상이 일시적으로 분리됐다가 돌아오면 같은 매체인지 계속 확인한다.
        // 로드 이벤트 없이 버린 영상과 그 부모의 채팅 목록까지 붙잡지는 않는다.
        const gate = { videoRef: new WeakRef(video), source, onLoad: null, withheldSelection: false };
        gate.onLoad = () => {
            if (routeMediaGate !== gate) return;
            releaseRouteMediaGate(gate);
            // VOD는 releaseRouteMediaGate가 다시 시작한 시작 대기가 적용한다. 라이브는 보류한 선택을 새 매체에서 다시 판정한다.
            if (gate.withheldSelection && autoQualityEnabled && isPlaybackRoute() && !isVodRoute())
                startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
        };
        for (const type of ROUTE_MEDIA_LOAD_EVENTS) video.addEventListener(type, gate.onLoad, true);
        routeMediaGate = gate;
    }

    // 새 매체가 로드되면 gate를 풀고, 이전 스트림의 위치·요청으로 끝났을 수 있는 VOD 시작 대기를 다시 시작한다.
    function releaseRouteMediaGate(gate) {
        if (routeMediaGate !== gate) return;
        clearRouteMediaGate();
        if (vodGuardVideo && vodGuardVideo === gate.videoRef.deref()) restartVodStartupWait(vodGuardVideo);
    }

    function isStaleRouteMedia(video) {
        const gate = routeMediaGate;
        if (!video || gate?.videoRef.deref() !== video) return false;
        if (readLooseProp(video, "currentSrc") === gate.source) return true;
        releaseRouteMediaGate(gate);
        return false;
    }

    function syncQualityTargetRouteState() {
        const nextRouteKey = location.pathname;
        if (qualityTargetRouteKey === nextRouteKey) return false;

        const previousRouteKey = qualityTargetRouteKey;
        qualityTargetRouteKey = nextRouteKey;
        awaitingRouteApplyRequest = true;
        if (activeCommentTimelineSeek) finishCommentTimelineSeek(activeCommentTimelineSeek.seq);
        clearPageAutoApply();
        detachVodPlaybackGuard();
        cancelPlaybackRestore();
        clearQualityTargetRouteState();
        armRouteMediaGate(previousRouteKey, nextRouteKey);
        return true;
    }

    function isPlaybackRoute() {
        refreshRouteCache();
        return cachedIsPlaybackRoute;
    }

    function isVodRoute() {
        refreshRouteCache();
        return cachedIsVodRoute;
    }

    function getCompactText(el) {
        if (!(el instanceof Element)) return "";
        return String(el.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
    }

    function parseTimecodeSeconds(text) {
        const parts = String(text || "")
            .trim()
            .split(":")
            .map(Number);
        if ((parts.length !== 2 && parts.length !== 3) || parts.some((value) => !Number.isFinite(value))) {
            return NaN;
        }

        const hasHours = parts.length === 3;
        const seconds = parts.pop();
        const minutes = parts.pop();
        const hours = parts.pop() || 0;
        if (seconds < 0 || seconds >= 60 || minutes < 0 || (hasHours && minutes >= 60) || hours < 0) return NaN;
        return hours * 3600 + minutes * 60 + seconds;
    }

    function isVideoNavigationControl(control) {
        if (!(control instanceof Element)) return false;

        const anchor = control.matches?.("a[href]") ? control : control.closest?.("a[href]");
        const href = anchor?.getAttribute?.("href") || "";
        return /(?:^|\/\/chzzk\.naver\.com)?\/video\/\d+(?:[/?#]|$)/.test(href);
    }

    function getCommentTimelineSeekSeconds(target) {
        if (!isVodRoute() || !(target instanceof Element)) return NaN;

        let el = target;
        for (let depth = 0; el && el !== document.documentElement && depth < 6; depth += 1) {
            const control = el.matches?.("button, a, [role='button'], [onclick]")
                ? el
                : el.closest?.("button, a, [role='button'], [onclick]");
            if (control instanceof Element) {
                if (isVideoNavigationControl(control)) return NaN;

                const text = getCompactText(control);
                if (TIMECODE_TEXT_RE.test(text)) {
                    const seconds = parseTimecodeSeconds(text);
                    if (Number.isFinite(seconds)) return seconds;
                }
            }
            el = el.parentElement;
        }

        return NaN;
    }

    function isCommentTimelineSeekSatisfied(video, currentTime, targetSeconds, clickedAt) {
        if (!Number.isFinite(currentTime)) return false;
        if (Math.abs(currentTime - targetSeconds) <= COMMENT_TIMELINE_SEEK_EPSILON_SECONDS) return true;
        if (currentTime < targetSeconds) return false;

        const elapsedSeconds = Math.max(0, (performance.now() - clickedAt) / 1000);
        const playbackRate = Number(video?.playbackRate);
        const expectedProgress =
            elapsedSeconds * (Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1);
        return currentTime <= targetSeconds + expectedProgress + COMMENT_TIMELINE_SEEK_EPSILON_SECONDS;
    }

    // 댓글 타임코드 클릭은 누른 VOD 경로의 의도다. 뒤로/앞으로 등으로 다른 VOD로 옮긴 뒤에는 의도로 보지 않는다.
    function hasRecentCommentTimelineSeekIntent(now = performance.now()) {
        return (
            isVodRoute() &&
            lastCommentTimelineSeekAt > 0 &&
            lastCommentTimelineSeekRoute === location.pathname &&
            now - lastCommentTimelineSeekAt <= COMMENT_TIMELINE_SEEK_INTENT_WINDOW_MS
        );
    }

    function finishCommentTimelineSeek(seq) {
        if (seq !== commentTimelineSeekSeq) return;
        activeCommentTimelineSeek = null;
        commentTimelineSeekSeq += 1;
    }

    function getUrlStartSeekSeconds() {
        if (!isVodRoute()) return NaN;

        try {
            const raw = new URL(location.href).searchParams.get(URL_START_PARAM);
            if (!raw) return NaN;

            const seconds = Number(raw);
            return Number.isFinite(seconds) && seconds >= 0 ? seconds : NaN;
        } catch (_) {
            return NaN;
        }
    }

    function isUrlStartSeekSatisfied(video, currentTime, targetSeconds, startedAt) {
        if (!Number.isFinite(currentTime)) return false;
        if (Math.abs(currentTime - targetSeconds) <= URL_START_SEEK_EPSILON_SECONDS) return true;
        if (currentTime < targetSeconds) return false;

        const elapsedSeconds = Math.max(0, (performance.now() - startedAt) / 1000);
        const playbackRate = Number(video?.playbackRate);
        const expectedProgress =
            elapsedSeconds * (Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1);
        return currentTime <= targetSeconds + expectedProgress + URL_START_SEEK_EPSILON_SECONDS;
    }

    function hasRecentUrlStartSeekIntent(now = performance.now()) {
        return isVodRoute() && lastUrlStartSeekAt > 0 && now - lastUrlStartSeekAt <= URL_START_SEEK_INTENT_WINDOW_MS;
    }

    function finishUrlStartSeek(seq) {
        if (seq !== urlStartSeekSeq) return;
        activeUrlStartSeek = null;
        lastUrlStartSeekAt = 0;
        urlStartSeekSeq += 1;
    }

    function canCorrectVodPosition(video) {
        // 로드 전 currentTime 쓰기는 새 소스의 기본 시작점이 되어 네이티브 첫 탐색을 막을 수 있어요.
        return (
            video instanceof HTMLVideoElement &&
            video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
            !video.seeking &&
            !isStaleRouteMedia(video) &&
            !isNativeAdBreakActive(video)
        );
    }

    function enforceUrlStartSeek(targetSeconds, seq, startedAt) {
        const state = activeUrlStartSeek;
        if (!state || state.seq !== seq || seq !== urlStartSeekSeq || !isVodRoute()) return;
        if (location.href !== state.href) {
            finishUrlStartSeek(seq);
            return;
        }

        const video = getMainVideo();
        if (!canCorrectVodPosition(video)) return;
        if (Number.isFinite(video.duration) && video.duration > 0 && targetSeconds > video.duration + 1) {
            finishUrlStartSeek(seq);
            return;
        }

        const currentTime = Number(video.currentTime);
        const now = performance.now();
        if (isUrlStartSeekSatisfied(video, currentTime, targetSeconds, startedAt)) {
            state.satisfiedAt = state.satisfiedAt || now;
            if (now - state.satisfiedAt >= URL_START_SEEK_STABLE_MS) {
                finishUrlStartSeek(seq);
            }
            return;
        }

        state.satisfiedAt = 0;

        try {
            video.currentTime = targetSeconds;
        } catch (_) {
            // The player can reject seeks until metadata has settled; scheduled retries cover that.
        }
    }

    function scheduleUrlStartSeekFix(targetSeconds, href = location.href) {
        if (!Number.isFinite(targetSeconds) || targetSeconds < 0) return;

        const seq = ++urlStartSeekSeq;
        const startedAt = performance.now();
        lastUrlStartSeekAt = startedAt;
        activeUrlStartSeek = { seq, href, targetSeconds, startedAt, satisfiedAt: 0 };
        for (const delay of URL_START_SEEK_RETRIES) {
            setTimeout(() => enforceUrlStartSeek(targetSeconds, seq, startedAt), delay);
        }
        setTimeout(() => finishUrlStartSeek(seq), URL_START_SEEK_CLEANUP_MS);
    }

    function syncUrlStartSeekIntent() {
        const href = location.href;
        const targetSeconds = getUrlStartSeekSeconds();
        if (!Number.isFinite(targetSeconds)) {
            lastUrlStartSeekKey = "";
            lastUrlStartSeekAt = 0;
            if (activeUrlStartSeek) finishUrlStartSeek(activeUrlStartSeek.seq);
            return;
        }

        // A completed or cancelled URL intent belongs to this entry, not every quality request.
        const key = `${location.pathname}|${targetSeconds}`;
        if (lastUrlStartSeekKey === key) return;

        lastUrlStartSeekKey = key;
        scheduleUrlStartSeekFix(targetSeconds, href);
    }

    function enforceCommentTimelineSeek(targetSeconds, seq, clickedAt) {
        const state = activeCommentTimelineSeek;
        if (!state || state.seq !== seq || seq !== commentTimelineSeekSeq || !isVodRoute()) return;
        // 페이지 안 클릭·키 외의 이동(브라우저 뒤로/앞으로, 스와이프, Enter 링크 이동)도 다른 VOD를 옮기지 않는다.
        if (location.pathname !== state.route) {
            finishCommentTimelineSeek(seq);
            return;
        }

        const video = getMainVideo();
        if (!canCorrectVodPosition(video)) return;
        if (Number.isFinite(video.duration) && video.duration > 0 && targetSeconds > video.duration + 1) return;

        const currentTime = Number(video.currentTime);
        const now = performance.now();
        if (isCommentTimelineSeekSatisfied(video, currentTime, targetSeconds, clickedAt)) {
            state.satisfiedAt = state.satisfiedAt || now;
            return;
        }

        state.satisfiedAt = 0;

        try {
            video.currentTime = targetSeconds;
        } catch (_) {
            // Some player states reject direct seeks briefly; later retries cover that.
        }
    }

    function scheduleCommentTimelineSeekFix(targetSeconds) {
        if (!Number.isFinite(targetSeconds) || targetSeconds < 0) return;

        const seq = ++commentTimelineSeekSeq;
        const clickedAt = performance.now();
        lastCommentTimelineSeekAt = clickedAt;
        lastCommentTimelineSeekRoute = location.pathname;
        activeCommentTimelineSeek = { seq, targetSeconds, clickedAt, satisfiedAt: 0, route: location.pathname };
        for (const delay of COMMENT_TIMELINE_SEEK_RETRIES) {
            setTimeout(() => enforceCommentTimelineSeek(targetSeconds, seq, clickedAt), delay);
        }
        setTimeout(() => finishCommentTimelineSeek(seq), COMMENT_TIMELINE_SEEK_CLEANUP_MS);
    }

    function handleCommentTimelineClick(event) {
        const targetSeconds = getCommentTimelineSeekSeconds(event.target);
        if (!Number.isFinite(targetSeconds)) return;
        if (activeUrlStartSeek) {
            lastUrlStartSeekAt = 0;
            finishUrlStartSeek(activeUrlStartSeek.seq);
        }
        scheduleCommentTimelineSeekFix(targetSeconds);
    }

    function isEditableTarget(target) {
        return (
            target instanceof Element &&
            Boolean(target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']"))
        );
    }

    function isPlayerInteractionTarget(target) {
        return target instanceof Element && Boolean(target.closest(PLAYER_INTERACTION_SELECTOR));
    }

    function isVodMultiviewInput(event) {
        const target = event.composedPath?.()[0] || event.target;
        return target instanceof Element && Boolean(target.closest("[data-bcvm]"));
    }

    function cancelCommentTimelineSeekOnUserIntent(event) {
        if (isVodMultiviewInput(event)) return;
        const shouldCancelUrlStartSeek =
            Boolean(activeUrlStartSeek) && (event.type === "keydown" || isPlayerInteractionTarget(event.target));
        if (!activeCommentTimelineSeek && !shouldCancelUrlStartSeek) return;

        if (event.type === "keydown") {
            if (isEditableTarget(event.target)) return;
            if (
                !["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "j", "J", "l", "L"].includes(
                    event.key
                )
            ) {
                return;
            }
        }

        if (activeCommentTimelineSeek) finishCommentTimelineSeek(activeCommentTimelineSeek.seq);
        if (shouldCancelUrlStartSeek && activeUrlStartSeek) {
            lastUrlStartSeekAt = 0;
            finishUrlStartSeek(activeUrlStartSeek.seq);
        }
    }

    function rememberUserMediaIntent(event) {
        // VOD startup readiness reads this only on VOD; playback restore also uses it on live.
        if (!isPlaybackRoute() || isVodMultiviewInput(event)) return;

        if (event.type === "keydown") {
            if (isEditableTarget(event.target)) return;
            if (
                ![
                    "ArrowLeft",
                    "ArrowRight",
                    "Home",
                    "End",
                    "PageUp",
                    "PageDown",
                    " ",
                    "k",
                    "K",
                    "j",
                    "J",
                    "l",
                    "L",
                ].includes(event.key)
            ) {
                return;
            }
            // 광고 구간의 Space/K는 네이티브가 광고 일시정지·재개에 쓰므로 본영상 의도가 아니다.
            // 화살표·J/L·Home/End는 네이티브 시크 가능성이 있어 기존대로 기록한다(결과는 복원 취소 방향).
            if ((event.key === " " || event.key === "k" || event.key === "K") && isNativeAdBreakActive()) return;
        }

        const now = performance.now();
        lastUserMediaIntentAt = now;
    }

    function hasRecentUserMediaIntent(now = performance.now()) {
        return lastUserMediaIntentAt > 0 && now - lastUserMediaIntentAt <= USER_MEDIA_INTENT_WINDOW_MS;
    }

    function readAutoQualityState() {
        const raw = document.documentElement.getAttribute(STATE_ATTR);
        if (!raw) return;

        try {
            const state = JSON.parse(raw);
            autoQualityEnabled = Boolean(state?.enabled);
            preferredQuality = state?.quality || DEFAULT_QUALITY;
        } catch {
            autoQualityEnabled = false;
        }
    }

    function syncAutoQualityState() {
        syncQualityTargetRouteState();
        readAutoQualityState();
        syncAuxiliaryQuality();
        liveQualityIntentKey = [location.pathname, autoQualityEnabled, preferredQuality].join("|");
        if (!autoQualityEnabled) {
            // Re-enabling is a settings change: the next entry applies again on both live and VOD.
            clearStableVodApply();
            clearStableLiveApply();
            clearRouteMediaGate();
        }
        if (!autoQualityEnabled || !isPlaybackRoute() || isVodRoute()) detachLiveQualityBinding();
        if (autoQualityEnabled && isPlaybackRoute()) installQualityTargetInterceptor();
        else uninstallQualityTargetInterceptor();

        if (autoQualityEnabled) {
            syncUrlStartSeekIntent();
            installPageEventListeners();
        } else {
            uninstallPageEventListeners();
        }

        if (!isPlaybackRoute()) {
            cancelPlaybackRestore();
            clearPageAutoApply();
            detachVodPlaybackGuard();
            return;
        }

        if (!autoQualityEnabled) {
            cancelPlaybackRestore();
            clearPageAutoApply();
            detachVodPlaybackGuard();
            return;
        }

        ensureVodPlaybackGuardAttached();
        if (awaitingRouteApplyRequest) return;
        if (isVodRoute() && hasStableVodApply()) return;
        startPageAutoApply();
    }

    function syncAuxiliaryQuality() {
        const pathname = location.pathname;
        const slots =
            autoQualityEnabled && isVodRoute() && document.documentElement.hasAttribute(STATE_ATTR)
                ? window.CheeseSpannerVodNative?.getAuxiliaries?.() || []
                : [];
        for (const [slot, binding] of auxiliaryQualityBindings) {
            if (
                slots.includes(slot) &&
                binding.videoNo === slot.root.dataset.bcvmVideoNo &&
                binding.quality === preferredQuality
            )
                continue;
            binding.listeners.abort();
            auxiliaryQualityBindings.delete(slot);
        }

        for (const slot of slots) {
            if (auxiliaryQualityBindings.has(slot)) continue;
            const { root, media, player } = slot;
            const binding = {
                videoNo: root.dataset.bcvmVideoNo,
                quality: preferredQuality,
                listeners: new AbortController(),
            };
            auxiliaryQualityBindings.set(slot, binding);
            const { signal } = binding.listeners;
            const apply = () => {
                if (
                    location.pathname !== pathname ||
                    media.readyState < 2 ||
                    media.seeking ||
                    !root.isConnected ||
                    !root.contains(media) ||
                    root.dataset.bcvmVideoNo !== binding.videoNo
                )
                    return;
                const trackList = getTrackListFromTarget(player);
                const tracks = toTrackArray(trackList);
                const selected = getSelectedTrack(tracks, trackList);
                const target = pickTargetTrack(tracks, selected, getPreferredHeight(binding.quality));
                if (!target) return;
                // Stop listening once this entry has a track choice. Later manual selections belong to the viewer.
                binding.listeners.abort();
                if (!selected || !trackMatchesQuality(selected, getTrackHeight(target)))
                    selectTrack(trackList, tracks, target);
            };
            for (const event of ["loadedmetadata", "canplay", "seeked"])
                media.addEventListener(event, apply, { signal });
            apply();
        }
    }

    function installPageEventListeners() {
        if (pageEventListenersInstalled) return;
        pageEventListenersInstalled = true;
        document.addEventListener("click", handleCommentTimelineClick, true);
        document.addEventListener("pointerdown", cancelCommentTimelineSeekOnUserIntent, true);
        document.addEventListener("mousedown", cancelCommentTimelineSeekOnUserIntent, true);
        document.addEventListener("touchstart", cancelCommentTimelineSeekOnUserIntent, true);
        window.addEventListener("keydown", cancelCommentTimelineSeekOnUserIntent, true);
        document.addEventListener("pointerdown", rememberUserMediaIntent, true);
        document.addEventListener("mousedown", rememberUserMediaIntent, true);
        document.addEventListener("touchstart", rememberUserMediaIntent, true);
        window.addEventListener("keydown", rememberUserMediaIntent, true);
        document.addEventListener("cheese-spanner:vod-user-seek", onVodUserSeek, true);
    }

    function onVodUserSeek(event) {
        if (!isVodRoute() || event.target !== getMainVideo()) return;
        cancelCommentTimelineSeekOnUserIntent(event);
        rememberUserMediaIntent(event);
    }

    function isLiveRoute() {
        return /^\/live\/[^/]+\/?$/.test(location.pathname);
    }

    function uninstallPageEventListeners() {
        if (!pageEventListenersInstalled) return;
        pageEventListenersInstalled = false;
        if (activeCommentTimelineSeek) finishCommentTimelineSeek(activeCommentTimelineSeek.seq);
        if (activeUrlStartSeek) {
            lastUrlStartSeekAt = 0;
            finishUrlStartSeek(activeUrlStartSeek.seq);
        }
        document.removeEventListener("click", handleCommentTimelineClick, true);
        document.removeEventListener("pointerdown", cancelCommentTimelineSeekOnUserIntent, true);
        document.removeEventListener("mousedown", cancelCommentTimelineSeekOnUserIntent, true);
        document.removeEventListener("touchstart", cancelCommentTimelineSeekOnUserIntent, true);
        window.removeEventListener("keydown", cancelCommentTimelineSeekOnUserIntent, true);
        document.removeEventListener("pointerdown", rememberUserMediaIntent, true);
        document.removeEventListener("mousedown", rememberUserMediaIntent, true);
        document.removeEventListener("touchstart", rememberUserMediaIntent, true);
        window.removeEventListener("keydown", rememberUserMediaIntent, true);
        document.removeEventListener("cheese-spanner:vod-user-seek", onVodUserSeek, true);
    }

    function rememberQualityTarget(target) {
        if (!target || (typeof target !== "object" && typeof target !== "function")) return;
        if (isAuxiliaryQualityTarget(target)) return;
        if (trackedQualityTargets.includes(target)) return;

        trackedQualityTargets.push(target);
        if (trackedQualityTargets.length > MAX_TRACKED_QUALITY_TARGETS) {
            trackedQualityTargets.shift();
        }
    }

    function findTrackedQualityTarget() {
        for (let index = trackedQualityTargets.length - 1; index >= 0; index -= 1) {
            const target = trackedQualityTargets[index];
            if (hasQualityControlTarget(target)) return target;
        }

        return null;
    }

    function readLooseProp(target, prop) {
        try {
            return target?.[prop];
        } catch {
            return null;
        }
    }

    function collectQualityTargets(root, includeTracked = true) {
        const targets = [];
        const seen = new WeakSet();

        const add = (target, depth) => {
            if (!target || (typeof target !== "object" && typeof target !== "function")) return;
            if (seen.has(target)) return;
            seen.add(target);
            targets.push(target);

            if (depth <= 0) return;
            for (const key of QUALITY_TARGET_KEYS) {
                add(readLooseProp(target, key), depth - 1);
            }
        };

        add(root, 2);
        if (includeTracked) {
            for (const target of trackedQualityTargets) add(target, 1);
        }

        return targets;
    }

    function getTrackListFromTarget(target) {
        const tracks = readLooseProp(target, "videoTracks");
        return tracks && Number.isFinite(Number(tracks.length)) && Number(tracks.length) > 0 ? tracks : null;
    }

    function findVideoTrackListTarget(player, includeTracked = true) {
        if (!isElement(player) || player.isConnected) {
            const directTracks = getTrackListFromTarget(player);
            if (directTracks) {
                rememberQualityTarget(player);
                return { target: player, trackList: directTracks };
            }
        }
        for (const target of collectQualityTargets(player, includeTracked)) {
            if (target === player) continue;
            if (isElement(target) && !target.isConnected) continue;
            if (isAuxiliaryQualityTarget(target)) continue;
            const trackList = getTrackListFromTarget(target);
            if (!trackList) continue;
            rememberQualityTarget(target);
            return { target, trackList };
        }

        return null;
    }

    function wrapVideoTracksDescriptor(prop, descriptor) {
        if (
            prop !== "videoTracks" ||
            !descriptor ||
            (typeof descriptor !== "object" && typeof descriptor !== "function") ||
            typeof Proxy !== "function" ||
            !nativeReflectGet
        ) {
            return descriptor;
        }

        let originalWrappedGet = null;
        let wrappedGet = null;
        let originalWrappedSet = null;
        let wrappedSet = null;

        function markWrappedAccessor(accessor) {
            try {
                nativeDefineProperty(accessor, "__cheeseSpannerVideoTracksWrapped", { value: true });
            } catch (_) {
                accessor.__cheeseSpannerVideoTracksWrapped = true;
            }
            return accessor;
        }

        function wrapAccessor(source, key, accessor) {
            if (typeof accessor !== "function" || accessor.__cheeseSpannerVideoTracksWrapped) return accessor;

            const ownDescriptor = nativeGetOwnPropertyDescriptor.call(Object, source, key);
            if (
                ownDescriptor &&
                "value" in ownDescriptor &&
                ownDescriptor.configurable === false &&
                ownDescriptor.writable === false
            ) {
                return accessor;
            }

            if (key === "get") {
                if (originalWrappedGet === accessor) return wrappedGet;
                originalWrappedGet = accessor;
                wrappedGet = markWrappedAccessor(function () {
                    const tracks = accessor.call(this);
                    if (tracks && Number.isFinite(Number(tracks.length)) && Number(tracks.length) > 0) {
                        rememberQualityTarget(this);
                    }
                    return tracks;
                });
                return wrappedGet;
            }

            if (originalWrappedSet === accessor) return wrappedSet;
            originalWrappedSet = accessor;
            wrappedSet = markWrappedAccessor(function (value) {
                rememberQualityTarget(this);
                return accessor.call(this, value);
            });
            return wrappedSet;
        }

        // Native ToPropertyDescriptor reads inherited and non-enumerable fields through Get.
        // A view keeps that behavior while replacing only callable get/set values.
        return new Proxy(descriptor, {
            get(source, key) {
                const value = nativeReflectGet.call(Reflect, source, key, source);
                return key === "get" || key === "set" ? wrapAccessor(source, key, value) : value;
            },
        });
    }

    function wrapQualityDescriptor(prop, descriptor) {
        return wrapVideoTracksDescriptor(prop, descriptor);
    }

    function safeWrapQualityDescriptor(prop, descriptor) {
        try {
            return wrapQualityDescriptor(prop, descriptor);
        } catch (_) {
            return descriptor;
        }
    }

    function createQualityDescriptorMapView(descriptors) {
        const mapDescriptor = nativeGetOwnPropertyDescriptor.call(Object, descriptors, "videoTracks");
        if (!mapDescriptor?.enumerable || typeof Proxy !== "function" || !nativeReflectGet) return descriptors;

        // Let native defineProperties observe the original map's prototype, own-key descriptors,
        // symbols, non-enumerable entries, and __proto__ key. Only the value read for the one
        // intercepted key is changed; rebuilding the map with assignments changes those semantics.
        if ("value" in mapDescriptor && mapDescriptor.configurable === false && mapDescriptor.writable === false) {
            return descriptors;
        }

        return new Proxy(descriptors, {
            get(source, prop) {
                const descriptor = nativeReflectGet.call(Reflect, source, prop, source);
                if (prop !== "videoTracks") return descriptor;

                const currentMapDescriptor = nativeGetOwnPropertyDescriptor.call(Object, source, prop);
                if (
                    currentMapDescriptor &&
                    "value" in currentMapDescriptor &&
                    currentMapDescriptor.configurable === false &&
                    currentMapDescriptor.writable === false
                ) {
                    return descriptor;
                }
                return safeWrapQualityDescriptor(prop, descriptor);
            },
        });
    }

    function markDefinePatch(fn, nativeFn) {
        try {
            nativeDefineProperty(fn, DEFINE_PATCH_FLAG, { value: true });
            nativeDefineProperty(fn, DEFINE_PATCH_NATIVE, { value: nativeFn });
        } catch (_) {
            fn[DEFINE_PATCH_FLAG] = true;
            fn[DEFINE_PATCH_NATIVE] = nativeFn;
        }
        return fn;
    }

    function isOwnDefinePatch(fn) {
        return Boolean(fn?.[DEFINE_PATCH_FLAG]);
    }

    function canInstallDefinePatch(current, nativeFn) {
        return current === nativeFn || isOwnDefinePatch(current) || current?.__cheeseSpannerAdVideoDefinePatch === true;
    }

    function installQualityTargetInterceptor() {
        if (qualityTargetInterceptorInstalled) return;
        if (!canInstallDefinePatch(Object.defineProperty, nativeDefineProperty)) return;
        if (nativeDefineProperties && !canInstallDefinePatch(Object.defineProperties, nativeDefineProperties)) return;
        if (nativeReflectDefineProperty && !canInstallDefinePatch(Reflect.defineProperty, nativeReflectDefineProperty))
            return;

        try {
            const previousDefineProperty = Object.defineProperty;
            Object.defineProperty = markDefinePatch(function (target, prop, descriptor) {
                if (prop !== "videoTracks" || !autoQualityEnabled || !isPlaybackRoute()) {
                    return previousDefineProperty.call(Object, target, prop, descriptor);
                }
                return previousDefineProperty.call(Object, target, prop, safeWrapQualityDescriptor(prop, descriptor));
            }, previousDefineProperty);
        } catch (_) {
            // If the runtime blocks patching, the normal videoTracks path still runs.
            return;
        }

        if (nativeDefineProperties) {
            try {
                Object.defineProperties = markDefinePatch(function (target, descriptors) {
                    if (descriptors == null || !autoQualityEnabled || !isPlaybackRoute()) {
                        return nativeDefineProperties.call(Object, target, descriptors);
                    }
                    let nextDescriptors = descriptors;
                    try {
                        nextDescriptors = createQualityDescriptorMapView(descriptors);
                    } catch (_) {
                        return nativeDefineProperties.call(Object, target, descriptors);
                    }
                    if (nextDescriptors === descriptors) {
                        return nativeDefineProperties.call(Object, target, descriptors);
                    }
                    return nativeDefineProperties.call(Object, target, nextDescriptors);
                }, nativeDefineProperties);
            } catch (_) {
                // Keep Object.defineProperty interception even if defineProperties cannot be patched.
            }
        }

        if (nativeReflectDefineProperty) {
            try {
                Reflect.defineProperty = markDefinePatch(function (target, prop, descriptor) {
                    if (prop !== "videoTracks")
                        return nativeReflectDefineProperty.call(Reflect, target, prop, descriptor);
                    if (!autoQualityEnabled || !isPlaybackRoute())
                        return nativeReflectDefineProperty.call(Reflect, target, prop, descriptor);
                    return nativeReflectDefineProperty.call(
                        Reflect,
                        target,
                        prop,
                        safeWrapQualityDescriptor(prop, descriptor)
                    );
                }, nativeReflectDefineProperty);
            } catch (_) {
                // Reflect.defineProperty patching is opportunistic.
            }
        }

        qualityTargetInterceptorInstalled = true;
    }

    function uninstallQualityTargetInterceptor() {
        if (!qualityTargetInterceptorInstalled) return;

        try {
            if (isOwnDefinePatch(Object.defineProperty)) {
                Object.defineProperty = Object.defineProperty[DEFINE_PATCH_NATIVE] || nativeDefineProperty;
            }
        } catch (_) {
            // Leave the current page implementation untouched if restoring is blocked.
        }

        try {
            if (nativeDefineProperties && isOwnDefinePatch(Object.defineProperties)) {
                Object.defineProperties = Object.defineProperties[DEFINE_PATCH_NATIVE] || nativeDefineProperties;
            }
        } catch (_) {
            // Leave the current page implementation untouched if restoring is blocked.
        }

        try {
            if (nativeReflectDefineProperty && isOwnDefinePatch(Reflect.defineProperty)) {
                Reflect.defineProperty = Reflect.defineProperty[DEFINE_PATCH_NATIVE] || nativeReflectDefineProperty;
            }
        } catch (_) {
            // Leave the current page implementation untouched if restoring is blocked.
        }

        qualityTargetInterceptorInstalled = false;
    }

    syncAutoQualityState();
    window.addEventListener(STATE_EVENT, syncAutoQualityState);
    window.addEventListener(ROUTE_CHANGE_EVENT, syncAutoQualityState);
    window.addEventListener("pageshow", syncAutoQualityState, true);
    document.addEventListener(STREAM_INFO_READ_EVENT, onStreamInfoRead, true);
    document.addEventListener(VOD_AUXILIARY_EVENT, syncAuxiliaryQuality);

    function isElement(value) {
        return value instanceof HTMLElement;
    }

    function isVisible(el) {
        if (!isElement(el) || !el.isConnected) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse";
    }

    function visibleArea(el) {
        if (!isVisible(el)) return 0;
        const rect = el.getBoundingClientRect();
        return rect.width * rect.height;
    }

    function isExtensionPreviewVideo(video) {
        return video instanceof HTMLVideoElement && Boolean(video.closest?.(EXTENSION_PREVIEW_VIDEO_SELECTOR));
    }

    // content.js isNativeAdBreakActive의 MAIN world 사본: 라이브 프리롤 wrapper 마운트, 미드롤 wrapper 표시,
    // 다시보기 본영상 pzp 루트의 pzp-pc--adbreak 중.
    function isNativeAdBreakActive(video = null) {
        if (document.getElementById("preAdPlayerWrapper")) return true;
        const mid = document.getElementById("midAdPlayerWrapper");
        if (mid instanceof HTMLElement && getComputedStyle(mid).display !== "none") return true;
        const root = (video || getMainVideo())?.closest(".pzp-pc");
        return Boolean(root && (root.matches(".pzp-pc--adbreak") || root.querySelector(".pzp-pc--adbreak")));
    }

    function getMainVideo() {
        const videos = Array.from(document.querySelectorAll("video")).filter(
            (video) => !isExtensionPreviewVideo(video) && !video.closest(NATIVE_AD_MEDIA_SELECTOR)
        );
        if (!videos.length) return null;
        videos.sort((a, b) => visibleArea(b) - visibleArea(a));
        return videos[0];
    }

    function createApplyContext() {
        return {
            mainVideoResolved: false,
            mainVideo: null,
            trackTextCache: new WeakMap(),
        };
    }

    function getMainVideoForContext(context = null) {
        if (!context) return getMainVideo();
        if (!context.mainVideoResolved) {
            context.mainVideo = getMainVideo();
            context.mainVideoResolved = true;
        }
        return context.mainVideo;
    }

    function hasVideoTrackList(el) {
        return Boolean(findVideoTrackListTarget(el, false));
    }

    function hasQualityControlTarget(el) {
        if ((isElement(el) && !el.isConnected) || isAuxiliaryQualityTarget(el)) return false;
        return hasVideoTrackList(el);
    }

    function isAuxiliaryQualityTarget(target) {
        const root = isElement(target) ? target : readLooseProp(target, "shadowRoot");
        return isElement(root) && Boolean(root.closest(EXTENSION_PREVIEW_VIDEO_SELECTOR));
    }

    function getNativeVodHost(video) {
        return (
            video?.matches("video.webplayer-internal-video") && video.closest("#player_layout.chzzk_player.type_vod")
        );
    }

    function findPlayerBySelectorOnly() {
        for (const selector of PLAYER_DISCOVERY_SELECTORS) {
            for (const el of document.querySelectorAll(selector)) {
                if (hasQualityControlTarget(el)) return el;
            }
        }

        return null;
    }

    function elementContainsVideo(el, video) {
        if (!isElement(el) || !isElement(video)) return false;
        if (el.contains(video)) return true;
        try {
            return Boolean(el.shadowRoot?.contains(video));
        } catch {
            return false;
        }
    }

    function overlapsVideo(el, video) {
        if (!isVisible(el) || !isVisible(video)) return false;
        const rect = el.getBoundingClientRect();
        const videoRect = video.getBoundingClientRect();
        return (
            rect.right >= videoRect.left - 80 &&
            rect.left <= videoRect.right + 80 &&
            rect.bottom >= videoRect.top - 80 &&
            rect.top <= videoRect.bottom + 80
        );
    }

    function findPlayerFromAncestors(video) {
        let node = video;
        let depth = 0;

        while (node && node !== document.body && depth < 16) {
            if (hasQualityControlTarget(node)) return node;
            node = node.parentElement || node.getRootNode?.()?.host || null;
            depth += 1;
        }

        return null;
    }

    function collectNearbyPlayerCandidates(video) {
        const candidates = [];
        const seen = new WeakSet();

        function add(node) {
            if (!(node instanceof HTMLElement)) return false;
            if (seen.has(node)) return false;
            seen.add(node);
            candidates.push(node);
            return candidates.length < NEARBY_PLAYER_CANDIDATE_LIMIT;
        }

        function addChildren(node) {
            for (const child of Array.from(node?.children || [])) {
                if (!add(child)) return false;
            }
            return true;
        }

        let node = video;
        let depth = 0;
        while (node && node !== document.body && depth < 12 && candidates.length < NEARBY_PLAYER_CANDIDATE_LIMIT) {
            add(node);
            addChildren(node);

            const parent = node.parentElement || node.getRootNode?.()?.host || null;
            if (parent instanceof HTMLElement) {
                add(parent);
                for (const sibling of Array.from(parent.children)) {
                    if (sibling === node) continue;
                    if (!add(sibling)) break;
                }
            }

            node = parent;
            depth += 1;
        }

        return candidates;
    }

    function findPlayerFromDocument(video) {
        for (const selector of PLAYER_DISCOVERY_SELECTORS) {
            for (const el of document.querySelectorAll(selector)) {
                if (!hasQualityControlTarget(el)) continue;
                if (elementContainsVideo(el, video) || overlapsVideo(el, video)) {
                    playerSearchMisses = 0;
                    return el;
                }
            }
        }

        playerSearchMisses += 1;
        if (playerSearchMisses < 3) return null;

        const now = performance.now();
        if (now - lastFullPlayerScanAt < FULL_PLAYER_SCAN_INTERVAL_MS) return null;
        lastFullPlayerScanAt = now;

        for (const el of collectNearbyPlayerCandidates(video)) {
            if (!hasQualityControlTarget(el)) continue;
            if (elementContainsVideo(el, video) || overlapsVideo(el, video)) {
                playerSearchMisses = 0;
                return el;
            }
        }

        return null;
    }

    function getPlayer(context = null) {
        if (!isPlaybackRoute()) return null;

        const video = getMainVideoForContext(context);
        if (isVodRoute()) {
            const host = getNativeVodHost(video);
            if (host) return window.CheeseSpannerVodNative?.find(host, video) || null;
            if (document.querySelector("#player_layout.chzzk_player.type_vod")) return null;
        }
        if (
            !isVodRoute() &&
            video?.matches("video.webplayer-internal-video") &&
            video.closest(".chzzk_player.type_live")
        )
            nativeLivePlayerSeen = true;
        const livePlayer = getLiveQualityPlayer(video);
        if (livePlayer || (nativeLivePlayerSeen && !isVodRoute())) return livePlayer;
        if (!video) {
            if (hasQualityControlTarget(cachedPlayer)) return cachedPlayer;
            cachedPlayer = findTrackedQualityTarget() || findPlayerBySelectorOnly();
            return cachedPlayer;
        }

        if (
            hasQualityControlTarget(cachedPlayer) &&
            (elementContainsVideo(cachedPlayer, video) || overlapsVideo(cachedPlayer, video))
        ) {
            return cachedPlayer;
        }

        cachedPlayer = findPlayerFromAncestors(video) || findTrackedQualityTarget() || findPlayerFromDocument(video);
        return cachedPlayer;
    }

    function isCurrentLivePlayerOwnership(binding, allowSourceChange = false, allowProviderChange = false) {
        if (!binding) return false;
        try {
            return (
                binding.route === location.pathname &&
                binding.host.isConnected &&
                binding.host.contains(binding.video) &&
                binding.host.querySelector("video.webplayer-internal-video") === binding.video &&
                binding.host[binding.fiberKey] === binding.fiber &&
                (readLooseProp(binding.hook, "memoizedState") === binding.player ||
                    readLooseProp(readLooseProp(binding.hook, "memoizedState"), "current") === binding.player) &&
                getMainVideo() === binding.video &&
                binding.player.shadowRoot === binding.shadowRoot &&
                binding.player.shadowRoot.contains(binding.video) &&
                binding.player.querySelector("pzp-setting-quality-pane") === binding.pane &&
                (allowProviderChange || readLooseProp(binding.player, "srcObject") === binding.provider) &&
                (allowSourceChange || binding.video.currentSrc === binding.source) &&
                // Native getters above can replace ownership while a diagnostic read is in progress.
                binding.host[binding.fiberKey] === binding.fiber &&
                (readLooseProp(binding.hook, "memoizedState") === binding.player ||
                    readLooseProp(readLooseProp(binding.hook, "memoizedState"), "current") === binding.player) &&
                binding.route === location.pathname &&
                getMainVideo() === binding.video
            );
        } catch {
            return false;
        }
    }

    function isCurrentLiveQualityBinding(binding) {
        // 첫 재생 전에는 네이티브가 같은 플레이어에 스트림 소스·provider를 붙일 수 있다. 첫 playing에서 새 값으로 고정한다.
        const beforeStart = Boolean(binding) && !binding.started;
        return (
            autoQualityEnabled &&
            isPlaybackRoute() &&
            !isVodRoute() &&
            isCurrentLivePlayerOwnership(
                binding,
                Boolean(binding?.pending || binding?.applying || beforeStart),
                beforeStart
            )
        );
    }

    function detachLiveQualityBinding() {
        const binding = liveQualityBinding;
        liveQualityBinding = null;
        if (binding?.onPlaying) binding.video.removeEventListener("playing", binding.onPlaying, true);
        if (!binding || binding.pane.$dispatch !== binding.wrapper) return;
        try {
            if (binding.descriptor) nativeDefineProperty(binding.pane, "$dispatch", binding.descriptor);
            else delete binding.pane.$dispatch;
        } catch (_) {
            // 다른 코드가 속성을 잠갔더라도 남은 래퍼는 binding 동일성 검사로 개입을 멈춘다.
        }
    }

    function findLivePlayerOwnership(video, { requireUniquePlayer = false } = {}) {
        const host = video?.closest?.(".chzzk_player.type_live");
        if (!host || !video.matches("video.webplayer-internal-video")) return { reason: "player-missing" };

        const key = Object.getOwnPropertyNames(host).find((name) => name.startsWith("__reactFiber$"));
        const identity = {
            host,
            video,
            fiberKey: key,
            fiber: key ? host[key] : null,
            route: location.pathname,
            source: video.currentSrc,
        };
        const seen = new Set();
        const matches = [];
        const consider = (player, hook) => {
            if (!player || typeof player !== "object" || seen.has(player)) return;
            seen.add(player);
            try {
                const shadowRoot = player.shadowRoot;
                if (
                    typeof player.getPreProcessorControl !== "function" ||
                    typeof player.querySelector !== "function" ||
                    !(shadowRoot instanceof Element) ||
                    !shadowRoot.contains(video)
                )
                    return;
                const provider = readLooseProp(player, "srcObject");
                const pane = player.querySelector("pzp-setting-quality-pane");
                if (
                    typeof pane?.$dispatch === "function" &&
                    typeof pane.selectVideoTrack === "function" &&
                    // Control keeps its existing pane identity policy; diagnostics require a unique player.
                    (requireUniquePlayer || !matches.some((match) => match.pane === pane))
                )
                    matches.push({ ...identity, player, pane, hook, provider, shadowRoot });
            } catch (_) {
                // 접근할 수 없는 후보는 채택하지 않는다.
            }
        };
        let owner = identity.fiber;
        for (let depth = 0; owner && depth < 8; depth++, owner = readLooseProp(owner, "return")) {
            for (const fiber of [owner, readLooseProp(owner, "alternate")]) {
                let hook = readLooseProp(fiber, "memoizedState");
                for (let index = 0; hook && index < 48; index++, hook = readLooseProp(hook, "next")) {
                    const value = readLooseProp(hook, "memoizedState");
                    consider(value, hook);
                    consider(readLooseProp(value, "current"), hook);
                }
            }
        }
        if (
            identity.route !== location.pathname ||
            identity.source !== video.currentSrc ||
            (key ? host[key] : null) !== identity.fiber ||
            !host.isConnected ||
            getMainVideo() !== video
        )
            return { reason: "player-changed" };
        if (matches.length !== 1) return { reason: matches.length ? "ambiguous-player" : "player-missing" };
        const ownership = matches[0];
        return isCurrentLivePlayerOwnership(ownership) ? { reason: "ok", ownership } : { reason: "player-changed" };
    }

    function getLiveQualityPlayer(video) {
        if (!autoQualityEnabled || !isPlaybackRoute() || isVodRoute()) return null;
        if (isCurrentLiveQualityBinding(liveQualityBinding) && liveQualityBinding.video === video)
            return liveQualityBinding.player;
        detachLiveQualityBinding();
        const { ownership } = findLivePlayerOwnership(video);
        if (!ownership) return null;
        const { player, pane } = ownership;
        const descriptor = nativeGetOwnPropertyDescriptor(pane, "$dispatch");
        if (descriptor && !descriptor.configurable) return null;
        const binding = {
            ...ownership,
            descriptor,
            original: pane.$dispatch,
            wrapper: null,
            pending: null,
            failed: null,
            applying: false,
            started: video.played.length > 0,
            onPlaying: null,
        };
        binding.onPlaying = () => {
            if (liveQualityBinding !== binding) return;
            if (!isCurrentLiveQualityBinding(binding)) {
                // 1회 대기를 조용히 버리면 입장 적용을 이어 줄 계기가 사라진다. 소유가 바뀌었으면 새 binding으로 다시 판정한다.
                detachLiveQualityBinding();
                if (autoQualityEnabled && isPlaybackRoute() && !isVodRoute())
                    startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
                return;
            }
            binding.source = video.currentSrc;
            binding.provider = readLooseProp(player, "srcObject");
            binding.started = true;
            if (autoQualityEnabled) startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
        };
        binding.wrapper = function (...args) {
            if (liveQualityBinding !== binding || !isCurrentLiveQualityBinding(binding)) {
                if (liveQualityBinding === binding) detachLiveQualityBinding();
                return Reflect.apply(binding.original, this, args);
            }
            const track = args[1]?.track;
            if (!binding.applying && this === pane && args[0] === "change") {
                binding.failed = null;
                // 첫 재생 뒤 메뉴에서 직접 고른 화질은 같은 플레이어에서 다시 덮어쓰지 않는다.
                if (binding.started) rememberStableLiveApply(binding.player, binding.video, "manual-choice");
            }
            const result = Reflect.apply(binding.original, this, args);
            const requestedHeight = getPreferredHeight(preferredQuality);
            // 2026-12-10 공개 라이브 실측(32fb866e323242b770cdc790f991a6f6) 및 이슈 #7: HEVC 송출은 1080p-hevc·720p-hevc ID를 사용한다.
            const trackId = track?.dataset?.encodingTrackId;
            const measuredTrack =
                (track?.width === 1920 &&
                    track?.height === 1080 &&
                    (trackId === "1080p" || trackId === "1080p-hevc")) ||
                (track?.width === 1280 && track?.height === 720 && (trackId === "720p" || trackId === "720p-hevc"));
            if (
                liveQualityBinding === binding &&
                autoQualityEnabled &&
                isCurrentLiveQualityBinding(binding) &&
                this === pane &&
                args[0] === "change" &&
                measuredTrack &&
                (track.height === requestedHeight || (binding.applying && track.height < requestedHeight)) &&
                track?.kind === "low-latency" &&
                result === false
            )
                return true;
            return result;
        };
        try {
            nativeDefineProperty(pane, "$dispatch", { configurable: true, writable: true, value: binding.wrapper });
            liveQualityBinding = binding;
            if (!binding.started) video.addEventListener("playing", binding.onPlaying, { capture: true, once: true });
            return player;
        } catch (_) {
            return null;
        }
    }

    function normalizeStreamInfoCodec(value) {
        if (typeof value !== "string") return null;
        const trimmed = value.trim().toUpperCase();
        return /^[A-Z0-9._-]{1,32}$/.test(trimmed) ? trimmed : null;
    }

    function readStreamInfoTrack(player) {
        const list = getTrackListFromTarget(player);
        if (!list || !Number.isInteger(list.length) || list.length > 256) return null;
        const tracks = toTrackArray(list);
        const selected = tracks.filter((track) => isSelectedTrackValue(readLooseProp(track, "selected")));
        if (selected.length > 1) return null;
        const index = readLooseProp(list, "selectedIndex");
        const indexed = Number.isInteger(index) && index >= 0 ? tracks[index] : null;
        if (selected.length === 1 && indexed && indexed !== selected[0]) return null;
        const track = selected[0] || indexed;
        if (!track) return null;
        const id = readLooseProp(track, "id");
        const dataset = readLooseProp(track, "dataset");
        return {
            track,
            id: typeof id === "string" && id ? id : null,
            kind: readLooseProp(track, "kind"),
            width: readLooseProp(track, "width"),
            height: readLooseProp(track, "height"),
            codec: normalizeStreamInfoCodec(readLooseProp(dataset, "videoCodec")),
        };
    }

    function getStreamInfoSourceToken(ownership) {
        const previous = streamInfoSources.get(ownership.video);
        if (previous?.provider === ownership.provider && previous.source === ownership.source) return previous.token;
        const token = `bcsi-${++streamInfoSourceSequence}`;
        streamInfoSources.set(ownership.video, { provider: ownership.provider, source: ownership.source, token });
        return token;
    }

    function readVodStreamQualities(video) {
        if (routeMediaGate?.videoRef.deref() === video) return null;
        const native = window.CheeseSpannerVodNative;
        const host = getNativeVodHost(video);
        const player = host && native?.find(host, video);
        if (!player) return null;
        const context = createApplyContext();
        const trackList = getTrackListFromTarget(player);
        const count = trackList?.length;
        if (!Number.isInteger(count) || count < 1 || count > 256) return null;
        const tracks = toTrackArray(trackList);
        if (tracks.length !== count) return null;
        const heights = tracks
            .filter((track) => !isAutomaticTrack(track, context))
            .map((track) => getTrackHeight(track, context));
        if (!heights.length || heights.some((value) => !Number.isSafeInteger(value) || value < 1 || value > 16384))
            return null;
        const info = { candidateHeights: [...new Set(heights)].sort((a, b) => b - a) };
        if (autoQualityEnabled && preferredQuality === "480p") {
            const selected = getSelectedTrack(tracks, trackList);
            const target = pickTargetTrack(tracks, selected, 480, context);
            const height = target && getTrackHeight(target, context);
            if (height > 0 && height < 480 && selected && trackMatchesQuality(selected, height, context))
                info.qualityFallback = height;
        }
        if (
            getMainVideo() !== video ||
            native.find(host, video) !== player ||
            getTrackListFromTarget(player) !== trackList
        )
            return null;
        return info;
    }

    function onStreamInfoRead(event) {
        const video = event.target;
        if (!(video instanceof HTMLVideoElement) || video !== getMainVideo()) return;
        let request;
        try {
            const raw = video.getAttribute(STREAM_INFO_REQUEST_ATTR);
            if (!raw || raw.length > 1024) return;
            request = JSON.parse(raw);
        } catch {
            return;
        }
        if (
            !request ||
            Array.isArray(request) ||
            request.version !== 1 ||
            typeof request.requestId !== "string" ||
            request.requestId.length < 1 ||
            request.requestId.length > 128 ||
            Object.keys(request).some((key) => key !== "version" && key !== "requestId")
        )
            return;
        const result = {
            version: 1,
            requestId: request.requestId,
            route: location.pathname,
            status: "unavailable",
            reason: "unsupported-route",
            mode: "unknown",
            trackId: null,
            sourceToken: null,
            trackWidth: null,
            trackHeight: null,
            trackCodec: null,
            onLive: null,
        };
        if (isLiveRoute()) {
            let ownership;
            try {
                const found = findLivePlayerOwnership(video, { requireUniquePlayer: true });
                ownership = found.ownership;
                result.reason = found.reason;
                if (ownership) {
                    const selected = readStreamInfoTrack(ownership.player);
                    const onLive = readLooseProp(
                        readLooseProp(readLooseProp(ownership.pane, "$store"), "getters"),
                        "onLive"
                    );
                    const current = readStreamInfoTrack(ownership.player);
                    const sameTrack =
                        selected &&
                        current &&
                        selected.track === current.track &&
                        selected.id === current.id &&
                        selected.kind === current.kind &&
                        Object.is(selected.width, current.width) &&
                        Object.is(selected.height, current.height) &&
                        selected.codec === current.codec;
                    const verified = findLivePlayerOwnership(video, { requireUniquePlayer: true }).ownership;
                    if (
                        !verified ||
                        verified.player !== ownership.player ||
                        verified.pane !== ownership.pane ||
                        verified.hook !== ownership.hook ||
                        verified.shadowRoot !== ownership.shadowRoot ||
                        verified.provider !== ownership.provider ||
                        verified.source !== ownership.source ||
                        !isCurrentLivePlayerOwnership(ownership)
                    )
                        result.reason = "player-changed";
                    else if (!selected && !current) result.reason = "track-missing";
                    else if (!sameTrack) result.reason = "player-changed";
                    else {
                        result.status = "ready";
                        result.reason = "ok";
                        result.mode = ["low-latency", "low-latency-p2p"].includes(selected.kind)
                            ? "low-latency"
                            : ["main", "p2p"].includes(selected.kind)
                              ? "standard"
                              : "unknown";
                        result.trackId = selected.id;
                        result.sourceToken = getStreamInfoSourceToken(ownership);
                        result.trackWidth =
                            Number.isFinite(selected.width) && selected.width > 0 ? selected.width : null;
                        result.trackHeight =
                            Number.isFinite(selected.height) && selected.height > 0 ? selected.height : null;
                        result.trackCodec = selected.codec;
                        result.onLive = typeof onLive === "boolean" ? onLive : null;
                    }
                }
            } catch {
                result.reason = ownership
                    ? isCurrentLivePlayerOwnership(ownership)
                        ? "track-missing"
                        : "player-changed"
                    : "player-missing";
            }
        }
        if (isVodRoute()) {
            try {
                const qualities = readVodStreamQualities(video);
                if (qualities && result.route === location.pathname) {
                    result.status = "ready";
                    result.reason = "ok";
                    Object.assign(result, qualities);
                }
            } catch (_) {
                // Unknown or changing track lists have no confirmed explanation.
            }
        }
        if (result.status === "unavailable") streamInfoSources.delete(video);
        result.route = location.pathname;
        video.setAttribute(STREAM_INFO_RESULT_ATTR, JSON.stringify(result));
    }

    function applyLiveQualitySelection(binding, track, quality) {
        if (!isCurrentLiveQualityBinding(binding) || typeof track.id !== "string" || !track.id)
            return { status: "blocked", reason: "native-quality-unavailable" };
        // 현재 공식 코드의 loadedmetadata → CY → Vf는 초기 play를 요청한다. 트랙 변경이
        // 겹쳐 AbortError가 나면 네이티브에서 재시도하지 않으므로 첫 playing 이후에 선택한다.
        if (!binding.started) return { status: "pending", reason: "native-playback-start", waitForEvent: true };
        if (binding.pending || nativeSelectionLocks.has(binding.pane))
            return { status: "pending", reason: "native-quality-pending", waitForEvent: true };
        if (binding.failed?.trackId === track.id && binding.failed.quality === quality)
            return { status: "blocked", reason: binding.failed.reason };
        binding.failed = null;
        binding.applying = true;
        let selection;
        try {
            if (!binding.pane.$dispatch("change", { track })) {
                binding.failed = { trackId: track.id, quality, reason: "native-quality-cancelled" };
                return { status: "blocked", reason: binding.failed.reason };
            }
            if (!isCurrentLiveQualityBinding(binding)) {
                detachLiveQualityBinding();
                return { status: "blocked", reason: "native-player-changed" };
            }
            selection = binding.pane.selectVideoTrack(track.id);
        } catch (_) {
            binding.failed = { trackId: track.id, quality, reason: "native-quality-failed" };
            return { status: "blocked", reason: binding.failed.reason };
        } finally {
            binding.applying = false;
        }
        const pending = Promise.resolve(selection);
        binding.pending = pending;
        nativeSelectionLocks.set(binding.pane, pending);
        const settle = (failed) => {
            if (nativeSelectionLocks.get(binding.pane) === pending) nativeSelectionLocks.delete(binding.pane);
            if (liveQualityBinding !== binding || binding.pending !== pending) return;
            // 소유는 pending인 채로 판정해 선택 자체가 바꾼 같은 플레이어의 소스 변화를 허용한다. 그다음 끝난 선택을
            // 반드시 정리한다. pending으로 남기면 소유 검사가 소스 변화를 계속 허용하고 완료된 Promise에 즉시 재시도가 걸린다.
            const owned = isCurrentLiveQualityBinding(binding);
            binding.pending = null;
            if (!owned) {
                detachLiveQualityBinding();
                if (autoQualityEnabled && isPlaybackRoute() && !isVodRoute())
                    startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
                return;
            }
            binding.source = binding.video.currentSrc;
            const list = getTrackListFromTarget(binding.player);
            const selected = getSelectedTrack(toTrackArray(list), list);
            if (failed || selected?.id !== track.id)
                binding.failed = { trackId: track.id, quality, reason: "native-quality-unconfirmed" };
            if (autoQualityEnabled) startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
        };
        pending.then(
            () => settle(false),
            () => settle(true)
        );
        return { status: "pending", reason: "native-quality-pending", waitForEvent: true };
    }

    function toTrackArray(trackList) {
        const tracks = [];
        const length = Number(trackList?.length) || 0;

        for (let index = 0; index < length; index += 1) {
            const track = trackList[index] || trackList.item?.(index);
            if (track) tracks.push(track);
        }

        return tracks;
    }

    function pushTrackTextPart(parts, value) {
        if (value == null || value === "") return;
        if (typeof value === "object") {
            const width = Number(readLooseProp(value, "width") || readLooseProp(value, "videoWidth"));
            const height = Number(readLooseProp(value, "height") || readLooseProp(value, "videoHeight"));
            if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
                parts.push(`${Math.round(width)}x${Math.round(height)}`);
            }
            return;
        }
        parts.push(String(value));
    }

    function pushTrackTextProp(parts, target, prop) {
        pushTrackTextPart(parts, readLooseProp(target, prop));
    }

    function trackText(track) {
        const parts = [];
        [
            "id",
            "label",
            "kind",
            "videoQuality",
            "qualityLabel",
            "quality",
            "resolution",
            "displayResolution",
            "height",
            "width",
            "videoHeight",
            "videoWidth",
            "videoBitrate",
            "encodingOptionID",
            "encodingOptionId",
            "src",
            "baseUrl",
            "url",
        ].forEach((prop) => pushTrackTextProp(parts, track, prop));

        const dataset = readLooseProp(track, "dataset");
        [
            "encodingTrackId",
            "encodingOptionID",
            "encodingOptionId",
            "quality",
            "qualityLabel",
            "label",
            "resolution",
            "height",
            "videoHeight",
            "width",
            "videoWidth",
        ].forEach((prop) => pushTrackTextProp(parts, dataset, prop));

        const attributes = readLooseProp(track, "attributes");
        ["RESOLUTION", "resolution", "height", "videoHeight", "BANDWIDTH", "bandwidth"].forEach((prop) =>
            pushTrackTextProp(parts, attributes, prop)
        );

        return parts.join(" ").toLowerCase();
    }

    function getTrackText(track, context = null) {
        if (!context?.trackTextCache || !track || typeof track !== "object") return trackText(track);
        if (context.trackTextCache.has(track)) return context.trackTextCache.get(track);
        const text = trackText(track);
        context.trackTextCache.set(track, text);
        return text;
    }

    function isAutomaticTrack(track, context = null) {
        const text = getTrackText(track, context);
        return text.includes("abr") || text.includes("auto") || text.includes("\uC790\uB3D9");
    }

    function getPreferredHeight(quality) {
        const match = String(quality || DEFAULT_QUALITY).match(/\d{3,4}/);
        return match ? Number(match[0]) : 1080;
    }

    function hasVideoPlaybackStarted(video) {
        const played = Number(readLooseProp(readLooseProp(video, "played"), "length"));
        return Number.isFinite(played) && played > 0;
    }

    function shouldResumeAfterQualityChange(video, wasPaused) {
        if (!(video instanceof HTMLVideoElement)) return false;
        if (!wasPaused) return true;
        // Startup recovery only covers an autoplay that never started; a pause after playback is not ours.
        if (hasVideoPlaybackStarted(video)) return false;
        if (video.autoplay) return true;
        if (document.visibilityState === "hidden") return false;

        const elapsedSinceAutoApply = pageApplyStartedAt
            ? performance.now() - pageApplyStartedAt
            : Number.POSITIVE_INFINITY;
        return elapsedSinceAutoApply <= STARTUP_AUTOPLAY_GRACE_MS;
    }

    function shouldRestorePlaybackTime(video, capturedTime) {
        if (!(video instanceof HTMLVideoElement) || !Number.isFinite(capturedTime) || capturedTime <= 0) return false;
        if (hasRecentCommentTimelineSeekIntent()) return false;
        if (hasRecentUrlStartSeekIntent()) return false;

        const currentTime = Number(video.currentTime);
        if (!Number.isFinite(currentTime)) return false;

        return currentTime < RESTORE_TIME_EPSILON_SECONDS && capturedTime > RESTORE_TIME_EPSILON_SECONDS;
    }

    function isPlaybackTimeNearExpected(video, currentTime, capturedTime, startedAt) {
        if (!Number.isFinite(currentTime) || !Number.isFinite(capturedTime)) return false;

        const elapsedSeconds = Math.max(0, (performance.now() - startedAt) / 1000);
        const playbackRate = Number(video?.playbackRate);
        const expectedProgress =
            elapsedSeconds * (Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1);
        return Math.abs(currentTime - (capturedTime + expectedProgress)) <= RESTORE_TIME_ALLOWED_DRIFT_SECONDS;
    }

    function shouldCancelPlaybackTimeRestore(video, capturedTime, startedAt) {
        if (!(video instanceof HTMLVideoElement) || !Number.isFinite(capturedTime) || capturedTime <= 0) return true;
        if (hasRecentCommentTimelineSeekIntent()) return true;
        if (lastUserMediaIntentAt >= startedAt) return true;

        const currentTime = Number(video.currentTime);
        if (!Number.isFinite(currentTime)) return false;
        if (shouldRestorePlaybackTime(video, capturedTime)) return false;
        return !isPlaybackTimeNearExpected(video, currentTime, capturedTime, startedAt);
    }

    function cancelPlaybackRestore() {
        playbackRestoreSeq += 1;
        if (!playbackRestoreTimer) return;
        clearTimeout(playbackRestoreTimer);
        playbackRestoreTimer = 0;
    }

    function schedulePlaybackRestore(callback, delayMs, seq) {
        playbackRestoreTimer = setTimeout(() => {
            playbackRestoreTimer = 0;
            if (seq !== playbackRestoreSeq) return;
            callback();
        }, delayMs);
    }

    function restorePlaybackAfterQualityChange(video, currentTime, shouldResume, ownsVideo) {
        cancelPlaybackRestore();
        let attemptCount = 0;
        let timeRestoreCancelled = false;
        const startedAt = performance.now();
        const restoreHref = location.href;
        const seq = playbackRestoreSeq;

        const runRestore = () => {
            if (
                seq !== playbackRestoreSeq ||
                location.href !== restoreHref ||
                !autoQualityEnabled ||
                !isPlaybackRoute() ||
                (ownsVideo && !ownsVideo())
            ) {
                return;
            }

            const nextVideo = getMainVideo() || video;
            if (!(nextVideo instanceof HTMLVideoElement)) return;

            attemptCount += 1;

            if (!timeRestoreCancelled && shouldCancelPlaybackTimeRestore(nextVideo, currentTime, startedAt)) {
                timeRestoreCancelled = true;
            }

            if (!timeRestoreCancelled && shouldRestorePlaybackTime(nextVideo, currentTime)) {
                try {
                    nextVideo.currentTime = currentTime;
                } catch (_) {
                    // Some streams reject seeks until metadata is ready.
                }
            }

            let shouldRetry = !timeRestoreCancelled;

            // A pause, seek or media key after the switch belongs to the user; never resume it late.
            if (shouldResume && nextVideo.paused && lastUserMediaIntentAt < startedAt) {
                const playResult = nextVideo.play?.();
                playResult?.catch?.(() => {});
                shouldRetry = shouldRetry || nextVideo.paused;
            }

            if (shouldRetry && attemptCount < PLAYBACK_RESTORE_MAX_ATTEMPTS) {
                schedulePlaybackRestore(runRestore, PLAYBACK_RESTORE_RETRY_MS, seq);
            }
        };

        schedulePlaybackRestore(runRestore, PLAYBACK_RESTORE_DELAY_MS, seq);
    }

    function clearVodGuardState() {
        vodStartupHref = "";
        vodStartupFirstSeenAt = 0;
        vodStartupMediaReadyAt = 0;
        vodStartupLastSeekAt = 0;
        vodStartupSettled = false;
    }

    function detachVodPlaybackGuard() {
        if (!vodGuardVideo) return;
        vodGuardVideo.removeEventListener("loadedmetadata", onVodStartupProgress, true);
        vodGuardVideo.removeEventListener("playing", onVodStartupProgress, true);
        vodGuardVideo.removeEventListener("seeking", onVodStartupProgress, true);
        vodGuardVideo.removeEventListener("seeked", onVodStartupProgress, true);
        vodGuardVideo.removeEventListener("timeupdate", onVodStartupProgress, true);
        vodGuardVideo = null;
        clearVodGuardState();
    }

    function detachVodStartupTimeUpdate(video = vodGuardVideo) {
        if (video instanceof HTMLVideoElement) {
            video.removeEventListener("timeupdate", onVodStartupProgress, true);
        }
    }

    function ensureVodPlaybackGuardAttached(context = null) {
        if (!autoQualityEnabled || !isVodRoute()) {
            detachVodPlaybackGuard();
            return;
        }

        const video = getMainVideoForContext(context);
        if (!(video instanceof HTMLVideoElement)) {
            detachVodPlaybackGuard();
            return;
        }

        if (vodGuardVideo === video) return;
        detachVodPlaybackGuard();
        vodGuardVideo = video;
        resetVodStartupState(video);
        vodGuardVideo.addEventListener("loadedmetadata", onVodStartupProgress, true);
        vodGuardVideo.addEventListener("playing", onVodStartupProgress, true);
        vodGuardVideo.addEventListener("seeking", onVodStartupProgress, true);
        vodGuardVideo.addEventListener("seeked", onVodStartupProgress, true);
        vodGuardVideo.addEventListener("timeupdate", onVodStartupProgress, true);
    }

    function getVodTime(video) {
        const value = Number(video?.currentTime);
        return Number.isFinite(value) ? value : NaN;
    }

    function resetVodStartupState(video) {
        vodStartupHref = location.href;
        vodStartupFirstSeenAt = performance.now();
        vodStartupMediaReadyAt = 0;
        vodStartupLastSeekAt = 0;
        vodStartupSettled = !isVodRoute() || !(video instanceof HTMLVideoElement);
    }

    function restartVodStartupWait(video) {
        resetVodStartupState(video);
        video.addEventListener("timeupdate", onVodStartupProgress, true);
    }

    function ensureVodStartupState(video) {
        if (vodGuardVideo !== video || vodStartupHref !== location.href || !vodStartupFirstSeenAt) {
            resetVodStartupState(video);
        }
    }

    function getResumeControlText(el) {
        if (!(el instanceof Element)) return "";
        return [el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")]
            .filter(Boolean)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();
    }

    function hasVisibleVodResumeControl() {
        if (!isVodRoute()) return false;
        const now = performance.now();
        if (resumeControlCacheHref === location.href && now < resumeControlCacheExpiresAt) {
            return resumeControlCacheValue;
        }

        resumeControlCacheHref = location.href;
        resumeControlCacheExpiresAt = now + 200;
        resumeControlCacheValue = false;

        const controls = document.querySelectorAll("button, a, [role='button']");
        for (const el of controls) {
            if (!isVisible(el)) continue;
            if (VOD_RESUME_CONTROL_TEXT_RE.test(getResumeControlText(el))) {
                resumeControlCacheValue = true;
                return true;
            }
        }
        return resumeControlCacheValue;
    }

    function isVodStartupQualityReady(video) {
        if (!isVodRoute()) return true;
        if (!(video instanceof HTMLVideoElement)) return false;

        ensureVodStartupState(video);
        if (vodStartupSettled) return true;

        const now = performance.now();
        const currentTime = getVodTime(video);
        const mediaReady =
            video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA ||
            (Number.isFinite(Number(video.duration)) && Number(video.duration) > 0);
        if (mediaReady && !vodStartupMediaReadyAt) vodStartupMediaReadyAt = now;

        if (hasVisibleVodResumeControl()) return false;
        if (video.seeking) return false;
        if (vodStartupLastSeekAt && now - vodStartupLastSeekAt < VOD_STARTUP_SEEK_SETTLE_MS) return false;
        if (!mediaReady && (!Number.isFinite(currentTime) || currentTime < RESTORE_TIME_EPSILON_SECONDS)) return false;

        if (
            hasRecentUserMediaIntent(now) &&
            Number.isFinite(currentTime) &&
            currentTime > RESTORE_TIME_EPSILON_SECONDS
        ) {
            vodStartupSettled = true;
        } else if (Number.isFinite(currentTime) && currentTime >= VOD_STARTUP_READY_SECONDS) {
            vodStartupSettled = true;
        } else if (vodStartupMediaReadyAt && now - vodStartupMediaReadyAt >= VOD_STARTUP_MAX_WAIT_MS) {
            vodStartupSettled = true;
        }

        return vodStartupSettled;
    }

    function shouldDeferVodStartupQuality(context = null) {
        if (!autoQualityEnabled || !isVodRoute()) return false;

        const video = getMainVideoForContext(context);
        if (!(video instanceof HTMLVideoElement)) return true;
        ensureVodPlaybackGuardAttached(context);
        return !isVodStartupQualityReady(video);
    }

    function onVodStartupProgress(event) {
        const video = event.currentTarget;
        if (!(video instanceof HTMLVideoElement) || video !== vodGuardVideo) return;
        // 경로가 바뀐 뒤 같은 요소에 남은 이전 VOD의 진행 이벤트로 새 경로의 시작 준비·적용을 판정하지 않는다.
        if (isStaleRouteMedia(video)) return;

        if (event.type === "seeking" || event.type === "seeked") {
            vodStartupLastSeekAt = performance.now();
        }

        if (!isVodStartupQualityReady(video)) return;
        if (vodStartupSettled) detachVodStartupTimeUpdate(video);
        if (hasStableVodApply(video)) return;
        startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
    }

    function readNumericHeight(target, props) {
        for (const prop of props) {
            const value = Number(readLooseProp(target, prop));
            if (Number.isFinite(value) && value > 0) return Math.round(value);
        }

        return NaN;
    }

    function getTrackHeight(track, context = null) {
        const directHeight = readNumericHeight(track, ["height", "videoHeight"]);
        if (Number.isFinite(directHeight)) return directHeight;

        const datasetHeight = readNumericHeight(readLooseProp(track, "dataset"), ["height", "videoHeight"]);
        if (Number.isFinite(datasetHeight)) return datasetHeight;

        const attributesHeight = readNumericHeight(readLooseProp(track, "attributes"), ["height", "videoHeight"]);
        if (Number.isFinite(attributesHeight)) return attributesHeight;

        const text = getTrackText(track, context);
        const resolutionMatch = text.match(/\b\d{3,5}\s*x\s*(\d{3,4})\b/);
        if (resolutionMatch) return Number(resolutionMatch[1]);

        const labelMatch = text.match(/(?:^|[^\d])(\d{3,4})\s*p(?:\b|[^\d])/);
        return labelMatch ? Number(labelMatch[1]) : NaN;
    }

    function trackMatchesQuality(track, preferredHeight, context = null) {
        return !isAutomaticTrack(track, context) && getTrackHeight(track, context) === preferredHeight;
    }

    function getSelectableTrackCandidates(tracks, context = null) {
        const candidates = [];
        for (const track of tracks) {
            if (isAutomaticTrack(track, context)) continue;
            const height = getTrackHeight(track, context);
            if (!Number.isFinite(height)) continue;
            candidates.push({ track, height });
        }
        return candidates;
    }

    function isSelectedTrackValue(value) {
        if (value === true || value === 1) return true;
        if (typeof value !== "string") return false;

        const normalized = value.trim().toLowerCase();
        return ["1", "true", "selected", "active", "current", "enabled", "showing"].includes(normalized);
    }

    function getSingleSelectedTrackByProps(tracks, props) {
        for (const prop of props) {
            const matches = tracks.filter((track) => isSelectedTrackValue(readLooseProp(track, prop)));
            if (matches.length === 1) return matches[0];
        }

        return null;
    }

    function getSelectedTrack(tracks, trackList) {
        const selectedTrack = getSingleSelectedTrackByProps(tracks, [
            "selected",
            "isSelected",
            "active",
            "isActive",
            "current",
            "isCurrent",
            "enabled",
        ]);
        if (selectedTrack) return selectedTrack;

        const selectedIndex = Number(trackList?.selectedIndex);
        if (Number.isInteger(selectedIndex) && selectedIndex >= 0 && tracks[selectedIndex]) {
            return tracks[selectedIndex];
        }

        return null;
    }

    function selectTrack(trackList, tracks, targetTrack) {
        const targetIndex = tracks.indexOf(targetTrack);

        for (const track of tracks) {
            if (track === targetTrack) continue;
            try {
                if (track?.selected) track.selected = false;
            } catch (_) {
                // Some player adapters expose selected as readonly.
            }
        }

        try {
            targetTrack.selected = true;
        } catch (_) {
            // Fall back to selectedIndex when the track object rejects writes.
        }

        try {
            if (targetIndex >= 0 && Number(trackList?.selectedIndex) !== targetIndex) {
                trackList.selectedIndex = targetIndex;
            }
        } catch (_) {
            // selectedIndex is not writable on every PZP adapter.
        }

        const selectedIndex = Number(trackList?.selectedIndex);
        const selectedTrack =
            Number.isInteger(selectedIndex) && selectedIndex >= 0
                ? tracks[selectedIndex]
                : getSelectedTrack(tracks, trackList);

        return selectedTrack === targetTrack || targetTrack.selected === true;
    }

    function scoreTrack(track, selectedTrack, context = null) {
        let score = 0;
        const text = getTrackText(track, context);

        if (track?.kind && selectedTrack?.kind && track.kind === selectedTrack.kind) score += 20;
        if (!text.includes("p2p")) score += 8;
        if (text.includes("low-latency")) score += 4;
        if (Number.isFinite(Number(track?.videoBitrate))) score += Math.min(Number(track.videoBitrate) / 1000000, 10);

        return score;
    }

    function pickTargetTrack(tracks, selectedTrack, preferredHeight, context = null) {
        const candidates = getSelectableTrackCandidates(tracks, context);
        if (!candidates.length) return null;

        const exactCandidates = candidates.filter((candidate) => candidate.height === preferredHeight);
        if (exactCandidates.length) {
            exactCandidates.sort(
                (a, b) => scoreTrack(b.track, selectedTrack, context) - scoreTrack(a.track, selectedTrack, context)
            );
            return exactCandidates[0].track;
        }

        const lowerCandidates = candidates.filter((candidate) => candidate.height < preferredHeight);
        if (!lowerCandidates.length) return null;

        const fallbackHeight = Math.max(...lowerCandidates.map((candidate) => candidate.height));
        const fallbackCandidates = lowerCandidates.filter((candidate) => candidate.height === fallbackHeight);
        fallbackCandidates.sort(
            (a, b) => scoreTrack(b.track, selectedTrack, context) - scoreTrack(a.track, selectedTrack, context)
        );
        return fallbackCandidates[0].track;
    }

    function describeTrack(track, context = null) {
        if (!track) return null;
        const height = getTrackHeight(track, context);
        return {
            id: String(track.id || ""),
            label: String(track.label || ""),
            kind: String(track.kind || ""),
            qualityLabel: String(track.qualityLabel || ""),
            height: Number.isFinite(height) ? height : null,
            automatic: isAutomaticTrack(track, context),
            selected: Boolean(track.selected),
        };
    }

    function describeTarget(target) {
        if (!target) return "";
        if (isElement(target)) {
            return [
                target.localName,
                target.id ? `#${target.id}` : "",
                target.className ? `.${String(target.className).trim().replace(/\s+/g, ".")}` : "",
            ].join("");
        }

        return String(target.constructor?.name || typeof target);
    }

    function applyQualityToPlayer(player, quality, context, trackTarget) {
        if (!player) return { status: "pending", reason: "player-missing" };

        ensureVodPlaybackGuardAttached(context);
        const preferredHeight = getPreferredHeight(quality);
        const video = getMainVideoForContext(context);
        const currentTime = Number(video?.currentTime);
        const wasPaused = video?.paused !== false;
        const shouldResume = shouldResumeAfterQualityChange(video, wasPaused);
        const trackList = trackTarget?.trackList || null;
        const tracks = toTrackArray(trackList);
        if (!tracks.length) {
            return { status: "pending", reason: "tracks-missing" };
        }

        const selectedTrack = getSelectedTrack(tracks, trackList);
        const targetTrack = pickTargetTrack(tracks, selectedTrack, preferredHeight, context);
        if (!targetTrack) {
            return {
                status: "unavailable",
                selected: describeTrack(selectedTrack, context),
                targetType: describeTarget(trackTarget?.target),
                trackCount: tracks.length,
            };
        }

        const targetHeight = getTrackHeight(targetTrack, context);
        if (
            liveQualityBinding?.player === player &&
            liveQualityBinding.failed?.trackId === targetTrack.id &&
            liveQualityBinding.failed.quality === quality
        ) {
            return { status: "blocked", reason: liveQualityBinding.failed.reason };
        }
        if (selectedTrack && trackMatchesQuality(selectedTrack, targetHeight, context)) {
            return {
                status: "already",
                selected: describeTrack(selectedTrack, context),
                targetType: describeTarget(trackTarget?.target),
                trackCount: tracks.length,
            };
        }

        if (liveQualityBinding?.player === player) {
            return {
                ...applyLiveQualitySelection(liveQualityBinding, targetTrack, quality),
                selected: describeTrack(selectedTrack, context),
                requested: describeTrack(targetTrack, context),
                targetType: "native-live-quality-pane",
                trackCount: tracks.length,
            };
        }
        // 경로가 바뀐 뒤 요소에 남은 이전 경로의 매체에는 선택하지 않는다. 선택 자체가 소스·로드 이벤트를 바꾸면
        // 새 매체 준비로 오인해 이전 위치를 다음 영상에 되돌려 쓰고 그 트랙을 새 경로의 입장 완료로 기록한다.
        // 새 매체가 로드되면 gate가 풀리고 VOD 시작 대기 또는 적용 창이 새 매체 기준으로 다시 적용한다.
        if (isStaleRouteMedia(video)) {
            routeMediaGate.withheldSelection = true;
            return { status: "pending", reason: "route-media-pending" };
        }
        const host = isVodRoute() && getNativeVodHost(video);
        const ownsVideo = host
            ? () => getMainVideo() === video && window.CheeseSpannerVodNative?.find(host, video) === player
            : null;
        if (ownsVideo && (!ownsVideo() || getTrackListFromTarget(trackTarget.target) !== trackList))
            return { status: "pending", reason: "player-changed" };
        const selected = selectTrack(trackList, tracks, targetTrack);
        if (ownsVideo && !ownsVideo()) return { status: "pending", reason: "player-changed" };
        if (selected)
            restorePlaybackAfterQualityChange(video, isVodRoute() ? currentTime : NaN, shouldResume, ownsVideo);

        return {
            status: selected ? "selected" : "pending",
            selected: describeTrack(targetTrack, context),
            previous: describeTrack(selectedTrack, context),
            targetType: describeTarget(trackTarget?.target),
            trackCount: tracks.length,
        };
    }

    // pageWindowSeq is set only by the page's own apply pass; external requests pass 0.
    function applyQuality(quality, pageWindowSeq = 0) {
        const context = createApplyContext();
        if (shouldDeferVodStartupQuality(context)) {
            return { status: "pending", reason: "vod-resume-wait" };
        }

        const player = getPlayer(context);
        if (!player) {
            bindTrackList(null);
            return { status: "pending", reason: "player-missing" };
        }
        const video = getMainVideoForContext(context);
        // The window that produced 'selected' re-checks its own selection; everyone else sees the entry as done.
        const verifyingEntry = pageWindowSeq > 0 && getEntryVerifyWindow() === pageWindowSeq;
        if (!verifyingEntry && (isVodRoute() ? hasStableVodApply(video, player) : hasStableLiveApply(player, video))) {
            return { status: "already", reason: isVodRoute() ? "entry-applied" : stableLiveApplyReason };
        }
        if (liveQualityBinding?.player === player) {
            if (!liveQualityBinding.started) {
                bindTrackList(null);
                return { status: "pending", reason: "native-playback-start", waitForEvent: true };
            }
            if (liveQualityBinding.pending || nativeSelectionLocks.has(liveQualityBinding.pane)) {
                const binding = liveQualityBinding;
                const pending = binding.pending || nativeSelectionLocks.get(binding.pane);
                const intentKey = liveQualityIntentKey;
                if (binding.waitingQualityIntent !== intentKey) {
                    binding.waitingQualityIntent = intentKey;
                    const resume = () => {
                        if (binding.waitingQualityIntent === intentKey) binding.waitingQualityIntent = null;
                        if (
                            autoQualityEnabled &&
                            liveQualityIntentKey === intentKey &&
                            liveQualityBinding === binding &&
                            isCurrentLiveQualityBinding(binding)
                        )
                            startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
                    };
                    pending.then(resume, resume);
                }
                return { status: "pending", reason: "native-quality-pending", waitForEvent: true };
            }
        }
        const trackTarget = findVideoTrackListTarget(player, !(isVodRoute() && getNativeVodHost(video)));
        bindTrackList(trackTarget?.trackList || null);
        const result = applyQualityToPlayer(player, quality, context, trackTarget);
        // A matching track completes this entry and a selection makes it provisional until its own window
        // verifies it; the same request re-sent from outside must not overwrite a quality the user picked since.
        if ((result.status === "already" || result.status === "selected") && video instanceof HTMLVideoElement) {
            const verifyWindow = result.status === "selected" ? pageWindowSeq : 0;
            if (isVodRoute()) {
                const firstChoice = !hasStableVodApply(video, player);
                rememberStableVodPlayerApply(player, video, verifyWindow);
                stableVodHeight = result.selected?.height || 0;
                if (result.status === "selected" || firstChoice)
                    stableVodSelectionAt =
                        stableVodHeight && video.videoHeight !== stableVodHeight ? performance.now() : -Infinity;
            } else rememberStableLiveApply(player, video, "entry-applied", verifyWindow);
        }
        return result;
    }

    function removeTrackListListeners() {
        if (!observedTrackList?.removeEventListener) return;
        observedTrackList.removeEventListener("addtrack", onTrackListChanged, true);
        observedTrackList.removeEventListener("change", onTrackListChanged, true);
        observedTrackList.removeEventListener("removetrack", onTrackListChanged, true);
    }

    function bindTrackList(trackList) {
        if (observedTrackList === trackList) return;

        removeTrackListListeners();
        observedTrackList = trackList;

        if (!observedTrackList?.addEventListener) return;
        observedTrackList.addEventListener("addtrack", onTrackListChanged, true);
        observedTrackList.addEventListener("change", onTrackListChanged, true);
        observedTrackList.addEventListener("removetrack", onTrackListChanged, true);
    }

    function clearPageAutoApply() {
        if (pageApplyTimer) {
            clearTimeout(pageApplyTimer);
            pageApplyTimer = 0;
        }
        pageApplyDueAt = 0;

        pageApplyStartedAt = 0;
        pageApplyDeadline = 0;
        finalizeEntryVerification();
        removeTrackListListeners();
        observedTrackList = null;
        stopPageObserver();
    }

    function getEntryVerifyWindow() {
        return isVodRoute() ? stableVodApplyVerifyWindow : stableLiveApplyVerifyWindow;
    }

    // A provisional entry is verified only by the page window that selected it; ending that window finalizes it.
    function isPageEntryVerifying() {
        return pageApplyDeadline > 0 && pageApplyWindowSeq > 0 && getEntryVerifyWindow() === pageApplyWindowSeq;
    }

    function finalizeEntryVerification() {
        stableVodApplyVerifyWindow = 0;
        stableLiveApplyVerifyWindow = 0;
    }

    // Query/hash changes (timecode links, comment anchors) stay on the same VOD entry; link times are handled
    // by the URL start-seek intent, not by re-applying quality.
    function getStableVodApplyKey() {
        return isVodRoute() ? `${location.pathname}|${preferredQuality}` : "";
    }

    function hasStableVodApply(video = getMainVideo(), player = stableVodApplyPlayer) {
        const key = getStableVodApplyKey();
        if (!key || stableVodApplyKey !== key) return false;
        return stableVodApplyVideo === video && stableVodApplyPlayer === player;
    }

    function rememberStableVodApply(result) {
        if (isVodRoute() && result?.status === "already" && !isStaleRouteMedia(getMainVideo())) {
            stableVodApplyKey = getStableVodApplyKey();
            stableVodApplyVideo = getMainVideo();
        }
    }

    function clearStableVodApply() {
        stableVodApplyKey = "";
        stableVodApplyVideo = null;
        stableVodApplyPlayer = null;
        stableVodApplyVerifyWindow = 0;
        stableVodHeight = 0;
        stableVodSelectionAt = -Infinity;
        vodEntryOpenedAt = performance.now();
    }

    // Read-only hint for a viewer's pending record-button press. This never requests a quality selection.
    document.addEventListener(
        "cheese-spanner:vod-entry-quality:read",
        (event) => {
            const video = event.target;
            if (
                !autoQualityEnabled ||
                !isVodRoute() ||
                !(video instanceof HTMLVideoElement) ||
                video !== getMainVideo()
            )
                return;
            const now = performance.now();
            let state = now < pageApplyDeadline && now - vodEntryOpenedAt < PAGE_APPLY_WINDOW_MS ? "pending" : "idle";
            if (hasStableVodApply(video)) {
                if (stableVodHeight > 0 && video.videoHeight === stableVodHeight) state = String(stableVodHeight);
                else state = now - stableVodSelectionAt < PAGE_APPLY_WINDOW_MS ? "switching" : "idle";
            }
            video.setAttribute("data-cheese-spanner-vod-entry-quality", state);
        },
        true
    );

    // Once the selected frame arrived, later manual changes on this player are outside entry preparation.
    document.addEventListener(
        "resize",
        (event) => {
            if (event.isTrusted && event.target === stableVodApplyVideo && event.target.videoHeight === stableVodHeight)
                stableVodSelectionAt = -Infinity;
        },
        true
    );

    // VOD 입장 적용도 같은 경로·선호 화질·플레이어·영상에서 한 번 끝난다. 경로·설정·플레이어·영상 교체만 다시 적용한다.
    function rememberStableVodPlayerApply(player, video, verifyWindow = 0) {
        if (isStaleRouteMedia(video)) return;
        rememberRouteMediaOwner(video);
        stableVodApplyKey = getStableVodApplyKey();
        stableVodApplyVideo = video;
        stableVodApplyPlayer = player;
        stableVodApplyVerifyWindow = verifyWindow;
    }

    // 라이브 입장 적용은 같은 경로·선호 화질·플레이어·영상에서 한 번 끝난다. 이후 사용자가 고른 화질을
    // DOM·트랙 변화나 무관한 옵션 갱신으로 되돌리지 않고, 경로·설정·플레이어 교체 때만 다시 적용한다.
    function getStableLiveApplyKey() {
        return isPlaybackRoute() && !isVodRoute() ? `${location.pathname}|${preferredQuality}` : "";
    }

    function clearStableLiveApply() {
        stableLiveApplyKey = "";
        stableLiveApplyPlayer = null;
        stableLiveApplyVideo = null;
        stableLiveApplyReason = "";
        stableLiveApplyVerifyWindow = 0;
    }

    function rememberStableLiveApply(player, video, reason, verifyWindow = 0) {
        const key = getStableLiveApplyKey();
        if (!key || !player || !(video instanceof HTMLVideoElement) || isStaleRouteMedia(video)) return;
        rememberRouteMediaOwner(video);
        stableLiveApplyKey = key;
        stableLiveApplyPlayer = player;
        stableLiveApplyVideo = video;
        stableLiveApplyReason = reason;
        stableLiveApplyVerifyWindow = verifyWindow;
    }

    function hasStableLiveApply(player, video) {
        const key = getStableLiveApplyKey();
        return (
            Boolean(key) &&
            stableLiveApplyKey === key &&
            stableLiveApplyPlayer === player &&
            stableLiveApplyVideo === video
        );
    }

    function settlePageApplyWindow({ stopObserver = false, stopTrackList = false } = {}) {
        if (pageApplyTimer) {
            clearTimeout(pageApplyTimer);
            pageApplyTimer = 0;
        }
        pageApplyDueAt = 0;
        pageApplyStartedAt = 0;
        pageApplyDeadline = 0;
        finalizeEntryVerification();
        if (stopTrackList) {
            removeTrackListListeners();
            observedTrackList = null;
        }
        if (stopObserver) stopPageObserver();
    }

    function schedulePageApply(delayMs) {
        if (!isPlaybackRoute()) {
            clearPageAutoApply();
            return;
        }

        const dueAt = performance.now() + delayMs;
        if (pageApplyTimer) {
            if (pageApplyDueAt <= dueAt) return;
            clearTimeout(pageApplyTimer);
        }

        pageApplyDueAt = dueAt;
        pageApplyTimer = setTimeout(runPageApply, delayMs);
    }

    function startPageAutoApply(windowMs = PAGE_APPLY_WINDOW_MS) {
        if (!autoQualityEnabled) return;
        if (!isPlaybackRoute()) {
            clearPageAutoApply();
            return;
        }

        if (isVodRoute() && hasStableVodApply() && !isPageEntryVerifying()) {
            settlePageApplyWindow({ stopObserver: true, stopTrackList: true });
            return;
        }

        extendPageApplyWindow(windowMs);
        ensurePageObserver();
        schedulePageApply(0);
    }

    function extendPageApplyWindow(windowMs = PAGE_APPLY_WINDOW_MS) {
        const now = performance.now();
        if (!pageApplyDeadline || now > pageApplyDeadline) {
            pageApplyStartedAt = now;
            pageApplyWindowSeq += 1;
        }
        pageApplyDeadline = Math.max(pageApplyDeadline, now + windowMs);
    }

    function scheduleNextPageApply(result) {
        if (result.status === "blocked" || result.waitForEvent) {
            settlePageApplyWindow();
            return;
        }
        if (result.status === "already") {
            rememberStableVodApply(result);
            settlePageApplyWindow({ stopObserver: isVodRoute(), stopTrackList: isVodRoute() });
            return;
        }
        if (performance.now() >= pageApplyDeadline) {
            settlePageApplyWindow({ stopObserver: isVodRoute(), stopTrackList: isVodRoute() });
            return;
        }

        if (result.status === "selected") {
            schedulePageApply(PAGE_VERIFY_DELAY_MS);
            return;
        }

        const elapsed = performance.now() - pageApplyStartedAt;
        schedulePageApply(elapsed < PAGE_FAST_RETRY_WINDOW_MS ? PAGE_FAST_RETRY_DELAY_MS : PAGE_SLOW_RETRY_DELAY_MS);
    }

    function runPageApply() {
        pageApplyTimer = 0;
        pageApplyDueAt = 0;
        if (!autoQualityEnabled || !isPlaybackRoute()) {
            clearPageAutoApply();
            return;
        }

        const result = applyQuality(preferredQuality, pageApplyWindowSeq);
        writeStatus(result);
        scheduleNextPageApply(result);
    }

    function onTrackListChanged() {
        startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
    }

    function mutationCouldAffectPlayer(mutation) {
        if (mutation.type !== "childList") return false;
        if (mutation.target?.closest?.("#aside-chatting, #vod-aside, #sidebar")) return false;
        for (const node of mutation.addedNodes || []) {
            if (!(node instanceof Element)) continue;
            if (node.closest(EXTENSION_PREVIEW_VIDEO_SELECTOR)) continue;
            if (isVodRoute()) {
                if (node.matches("video")) return true;
                if (node.querySelector?.("video")) return true;
                continue;
            }
            if (node.matches(PLAYER_MUTATION_SELECTOR)) return true;
            if (node.querySelector?.(PLAYER_MUTATION_SELECTOR)) return true;
        }
        return false;
    }

    function ensurePageObserver() {
        if (pageObserver || !document.documentElement) return;

        pageObserver = new MutationObserver((mutations) => {
            if (!isPlaybackRoute()) {
                detachLiveQualityBinding();
                clearPageAutoApply();
                return;
            }
            const playerChanged = mutations.some(mutationCouldAffectPlayer);
            const binding = liveQualityBinding;
            // A detached player must be released even for removal-only mutations. Keep full ownership
            // checks on player changes and immediately before native actions, not on every chat row.
            if (
                binding &&
                (binding.route !== location.pathname ||
                    !binding.host.isConnected ||
                    !binding.host.contains(binding.video) ||
                    (playerChanged && !isCurrentLiveQualityBinding(binding)))
            )
                detachLiveQualityBinding();
            if (playerChanged) startPageAutoApply(TRACK_RECOVERY_WINDOW_MS);
        });

        pageObserver.observe(document.documentElement, {
            childList: true,
            subtree: true,
        });
    }

    function stopPageObserver() {
        if (!pageObserver) return;
        pageObserver.disconnect();
        pageObserver = null;
    }

    function readRequest() {
        const raw = document.documentElement.getAttribute(REQUEST_ATTR);
        if (!raw) return null;

        try {
            return JSON.parse(raw);
        } catch {
            return null;
        }
    }

    function writeResult(result) {
        document.documentElement.setAttribute(RESULT_ATTR, JSON.stringify(result));
    }

    function writeStatus(result) {
        try {
            document.documentElement.setAttribute(
                STATUS_ATTR,
                JSON.stringify({
                    href: location.href,
                    enabled: autoQualityEnabled,
                    at: Date.now(),
                    ...result,
                })
            );
        } catch (_) {
            // Diagnostics only.
        }
    }

    window.addEventListener(APPLY_EVENT, () => {
        const request = readRequest();
        if (!request?.requestId) return;
        syncQualityTargetRouteState();
        awaitingRouteApplyRequest = false;
        preferredQuality = request.quality || DEFAULT_QUALITY;
        autoQualityEnabled = true;
        syncUrlStartSeekIntent();
        ensurePageObserver();

        try {
            const result = applyQuality(preferredQuality);
            writeStatus(result);
            writeResult({
                requestId: request.requestId,
                ...result,
            });
            if (result.status === "already" || result.status === "blocked" || result.waitForEvent) {
                rememberStableVodApply(result);
                // An external answer must not cancel the page window still verifying its own selection.
                if (!isPageEntryVerifying())
                    settlePageApplyWindow({ stopObserver: isVodRoute(), stopTrackList: isVodRoute() });
            }
        } catch (error) {
            writeStatus({
                status: "error",
                reason: error?.message || String(error),
            });
            writeResult({
                requestId: request.requestId,
                status: "error",
                reason: error?.message || String(error),
            });
        }
    });
})();
