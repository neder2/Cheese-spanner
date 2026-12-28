/**
 * features/monthlyBroadcastTime.js — 채널 페이지에 최근 방송 시간/월간 캘린더 위젯을 붙인다.
 *
 * 동작 위치: chzzk.naver.com/{channelId}(및 about/chat/clips/community/info/videos 하위 경로) 채널 페이지.
 * 하는 일:
 *   - 채널의 다시보기(VOD) 목록 API를 페이지네이션 호출해 최근 N일 방송 시간, 이번 달 방송 통계를 계산한다.
 *   - 팔로우/구독 버튼 근처(action host)를 찾아 위젯을 mount하고, 없으면 팔로워 수 표시 영역 근처에 fallback mount한다.
 *   - hover/focus 시 펼쳐지는 월간 캘린더를 렌더링하며, 내 시청 표시 옵션(기본 꺼짐)이 켜져 있으면
 *     background 단일 writer가 저장한 라이브 시청 기록과 방송 시작 시각을 매칭해 하루/방송별
 *     "내 시청 시간"을 함께 보여준다.
 *   - 캘린더 날짜 셀을 클릭하면 그날 첫 방송 다시보기(/video/{videoNo})로 이동하고, 툴팁의 방송 항목은
 *     개별 앵커라 특정 방송으로 이동할 수 있다. 보조키(Ctrl/Cmd/Shift)·가운데 클릭은 새 탭.
 *   - 라우트 변경, DOM 변화, storage 변경을 감지해 위젯 mount/unmount와 재계산을 스케줄링한다.
 * 의존: 전역 CheeseSpannerSettings.normalizeOptions, CheeseSpanner.vodTimeline(normalizeVideoDetail,
 *   mergeBroadcastSegment), CheeseSpanner.monthlyBroadcastModel/monthlyBroadcastRepository,
 *   CheeseSpanner.utils(bindFeatureOptions, fetchJson,
 *   createMutationObserverSync, createThrottledDomSync, startPageChangeDetection, startStorageChangeListener,
 *   watchHistoryStorage, KST 날짜/시간 포맷 및 watch-range 유틸 등), chrome.storage.local.
 * 옵션 키: monthlyBroadcastTimeEnabled, monthlyBroadcastTimeCalendarEnabled, monthlyBroadcastTimeWatchEnabled,
 *   monthlyBroadcastTimeWindowDays, monthlyBroadcastTimeMaxPages, monthlyBroadcastTimeMaxCalendarPages.
 * DOM 마커: #cheese-spanner-monthly-broadcast-time(위젯 루트), #cheese-spanner-monthly-broadcast-time-style(스타일 태그),
 *   data-bcmb-host(위젯이 붙은 호스트 요소 표시).
 * 통신: 공용 기록 조회로 방송별 시청 시간을 읽고 방송 시작 시각과 매칭한다. 자체 DOM 변형은 옵저버
 *   재귀 트리거를 피하도록 별도로 식별한다.
 * 구조:
 *   - 상수/캐시 선언, 옵션 접근자(isFeatureEnabled 등) — 파일 상단.
 *   - injectStyleOnce/createWidget/installWidgetInteractions — 위젯 DOM과 스타일 생성.
 *   - findActionHost/findFallbackHost/mountWidget/removeWidget — 위젯을 페이지에 붙이고 뗀다.
 *   - monthlyBroadcastTime/model.js — 방송 데이터 정규화와 월간 집계 계산.
 *   - monthlyBroadcastTime/repository.js — 다시보기 목록·상세 API, 요청 공유와 캐시, 집계 조회.
 *   - normalizeWatchHistory/getStartWatchInfo/getChannelWatchSeconds — 시청 기록 정규화와 매칭 점수 계산.
 *   - calculateStats/calculateCalendarMonth/loadStats/loadCalendarMonth — 통계·월간 캘린더 계산 파이프라인.
 *   - renderCachedStats/renderCalendar/renderCalendarFoot/buildDayTipContent — 위젯·캘린더 렌더링.
 *   - startObserver/installRouteListeners/installStorageListener/installRuntime/teardownRuntime — 수명주기 배선.
 *   - applyOptions/bindFeatureOptions 호출 — 옵션 변경 반영 및 초기 구동.
 */
(() => {
    const WIDGET_ID = "cheese-spanner-monthly-broadcast-time";
    const STYLE_ID = "cheese-spanner-monthly-broadcast-time-style";
    const HOST_ATTR = "data-bcmb-host";

    const REFRESH_MS = 10 * 60 * 1000;

    const WEEKDAY_LABELS = ["일", "월", "화", "수", "목", "금", "토"];
    const CALENDAR_LEVEL_HOURS = 3;
    // Brand tint over the calendar surface per level, from the shared theme (shared/uiTheme.js) in either theme.
    // Levels 1-4 keep the primary text and 5-9 switch to the on-brand text; both keep 4.5:1 day numbers with the
    // shared dark/light fallbacks (tests/discovery-panel-theme.test.js). The text also colors the watch marker.
    const CALENDAR_LEVELS = [
        { mix: 12, text: "--bct-text" },
        { mix: 22, text: "--bct-text" },
        { mix: 32, text: "--bct-text" },
        { mix: 43, text: "--bct-text" },
        { mix: 58, text: "--bct-on-brand" },
        { mix: 66, text: "--bct-on-brand" },
        { mix: 74, text: "--bct-on-brand" },
        { mix: 82, text: "--bct-on-brand" },
        { mix: 90, text: "--bct-on-brand" },
    ];

    const MAX_STATS_CACHE_CHANNELS = 8;
    const MAX_MONTH_CACHE_ENTRIES = 36;

    const WATCH_HISTORY_STORAGE_CHANGE_DEBOUNCE_MS = 300;
    const HOST_RETRY_INITIAL_MS = 250;
    const HOST_RETRY_MAX_MS = 3000;

    const WIDGET_FONT_FAMILY =
        '"Sandoll Nemony2", "Sandoll Nemony", "Apple SD Gothic Neo", "Apple SD Gothic NEO", "Malgun Gothic", "맑은 고딕", sans-serif';
    const CALENDAR_FOOT_INNER_WIDTH_PX = 208;
    const CALENDAR_FOOT_GAP_PX = 8;
    const CALENDAR_FOOT_NOTE_MAX_FONT_PX = 10;
    const CALENDAR_FOOT_NOTE_MIN_FONT_PX = 7;

    const ROUTE_EXCLUSIONS = new Set([
        "category",
        "clips",
        "following",
        "live",
        "lives",
        "schedule",
        "search",
        "studio",
        "timetable",
        "video",
        "videos",
    ]);

    const channelStatsCache = new Map();
    const channelMonthCache = new Map();

    const loadingTokens = new Map();
    const calendarLoadingTokens = new Map();
    const loadingAbortControllers = new Map();
    const calendarLoadingAbortControllers = new Map();

    let currentChannelId = null;
    let observer = null;
    let lastUrl = location.href;
    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let watchHistoryEntries = [];
    let watchHistoryChannelId = null;
    let watchHistoryDeferred = false;
    let watchHistoryUpdatedAt = 0;
    let watchHistoryLoaded = false;
    let watchHistoryLoading = null;
    let removeWatchHistoryResume = null;
    // A refresh requested while a read is running; that read may predate the change behind the request.
    let watchHistoryRefreshPending = null;
    let watchHistoryRerenderTimer = 0;
    let watchHistoryNormalizeTimer = 0;
    let pendingWatchHistory = null;
    // Counts storage-change notifications, so a read can tell whether one arrived after it started.
    let watchHistoryNotifySeq = 0;
    let watchHistoryVersion = 0;
    let nextHostRetryAt = 0;
    let hostRetryDelayMs = HOST_RETRY_INITIAL_MS;
    let hostRetryTimer = 0;
    let runtimeInstalled = false;
    let routeListenersInstalled = false;
    let calendarCloseListenerInstalled = false;
    let removeStorageChangeListener = null;
    let removePageChangeDetection = null;
    const storage = globalThis.chrome?.storage?.local;
    const {
        bindFeatureOptions,
        createMutationObserverSync,
        fetchJson,
        formatKstDateKey: formatDateKey,
        formatKstMonthKey: formatMonthKey,
        formatKstTime: formatKstClock,
        getKstParts,
        isVisible,
        normSpace,
        onReady,
        createThrottledDomSync,
        startStorageChangeListener,
        startPageChangeDetection,
        watchHistoryStorage,
        touchMapEntry,
    } = CheeseSpanner.utils;
    const {
        getKstMonthInfo,
        normalizeWatchHistory,
        getMonthBroadcastSeconds,
        getMonthReplayCount,
        getMonthAverageSeconds,
        getMonthCalendarAverageSeconds,
        shiftMonth,
        isFutureMonth,
    } = CheeseSpanner.monthlyBroadcastModel;
    function getStartWatchInfo(channelId, start) {
        return CheeseSpanner.monthlyBroadcastModel.getStartWatchInfo(watchHistoryEntries, channelId, start);
    }
    function getChannelWatchSeconds(channelId) {
        return CheeseSpanner.monthlyBroadcastModel.getChannelWatchSeconds(watchHistoryEntries, channelId);
    }
    const repository = CheeseSpanner.monthlyBroadcastRepository.createRepository({
        fetchJson,
        channelPages: CheeseSpanner.utils.channelVideoPages,
    });
    const scheduleThrottledMount = createThrottledDomSync(runScheduledMount, 160, "방송 시간 통계");

    function isFeatureEnabled() {
        return featureOptions.monthlyBroadcastTimeEnabled;
    }

    function isCalendarEnabled() {
        return isFeatureEnabled() && featureOptions.monthlyBroadcastTimeCalendarEnabled;
    }

    function isWatchDisplayEnabled(options = featureOptions) {
        return Boolean(
            options.monthlyBroadcastTimeEnabled &&
            options.monthlyBroadcastTimeCalendarEnabled &&
            options.monthlyBroadcastTimeWatchEnabled
        );
    }

    function getWindowDays() {
        return featureOptions.monthlyBroadcastTimeWindowDays;
    }

    function getWindowLabel() {
        return `최근 ${getWindowDays()}일`;
    }

    function getMaxPages() {
        return featureOptions.monthlyBroadcastTimeMaxPages;
    }

    function getMaxCalendarPages() {
        return featureOptions.monthlyBroadcastTimeMaxCalendarPages;
    }

    function getChannelIdFromUrl() {
        const parts = location.pathname.split("/").filter(Boolean);
        const channelId = parts[0] || "";
        if (!channelId || ROUTE_EXCLUSIONS.has(channelId)) return null;
        if (!/^[a-f0-9]{32}$/i.test(channelId)) return null;
        if (parts.length > 2) return null;

        const subPath = parts[1] || "";
        if (subPath && !["about", "chat", "clips", "community", "info", "videos"].includes(subPath)) {
            return null;
        }

        return watchHistoryStorage.channelKey(channelId);
    }

    function isChannelRoute() {
        return Boolean(getChannelIdFromUrl());
    }

    function hasMountedWidget() {
        return Boolean(
            currentChannelId || document.getElementById(WIDGET_ID) || document.querySelector(`[${HOST_ATTR}="1"]`)
        );
    }

    function removeWidgetIfMounted() {
        if (hasMountedWidget()) {
            removeWidget();
            return;
        }
        clearHostRetryTimer();
        nextHostRetryAt = 0;
        hostRetryDelayMs = HOST_RETRY_INITIAL_MS;
    }

    function injectStyleOnce() {
        CheeseSpanner.utils.ensureUiTheme?.();
        CheeseSpanner.utils.injectStyleOnce(
            STYLE_ID,
            `
[${HOST_ATTR}="1"]{
  align-items:center !important;
}
#${WIDGET_ID}{
  ${CALENDAR_LEVELS.map(
      ({ mix, text }, index) =>
          `--bcmb-duration-${index + 1}-bg:color-mix(in srgb,var(--bct-brand-text) ${mix}%,var(--bct-surface));` +
          `--bcmb-duration-${index + 1}-fg:var(${text});`
  ).join("\n  ")}
  position:relative;
  display:inline-flex;
  align-items:center;
  gap:7px;
  flex:0 0 auto;
  width:max-content;
  max-width:270px;
  height:34px;
  min-height:34px;
  margin:0 10px 0 0;
  padding:0 11px 0 8px;
  border:1px solid var(--bct-border-alpha-weaker);
  border-radius:var(--bct-radius-full);
  background-color:var(--bct-surface-weak);
  color:var(--bct-text);
  box-shadow:none;
  box-sizing:border-box;
  font-family:${WIDGET_FONT_FAMILY};
  line-height:1;
  white-space:nowrap;
  pointer-events:auto;
  vertical-align:middle;
  -webkit-font-smoothing:antialiased;
  transition:background-color 120ms ease, border-color 120ms ease, color 120ms ease;
  cursor:pointer;
}
#${WIDGET_ID}:hover{
  border-color:var(--bct-border-alpha);
  background-image:linear-gradient(var(--bct-hover),var(--bct-hover));
}
#${WIDGET_ID}:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:2px;
}
#${WIDGET_ID}::after{
  content:"";
  display:none;
  position:absolute;
  left:0;
  right:0;
  top:100%;
  height:10px;
}
#${WIDGET_ID}[aria-expanded="true"]::after{
  display:block;
}
#${WIDGET_ID} .bcmb-icon{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  width:22px;
  height:22px;
  min-width:22px;
  border-radius:50%;
  color:var(--bct-on-brand);
  background:var(--bct-brand);
}
#${WIDGET_ID} .bcmb-icon svg{
  width:14px;
  height:14px;
}
#${WIDGET_ID} .bcmb-body{
  display:flex;
  align-items:center;
  gap:6px;
  min-width:0;
}
#${WIDGET_ID} .bcmb-label{
  color:var(--bct-text-muted);
  font-size:12px;
  font-weight:800;
  letter-spacing:0;
}
#${WIDGET_ID} .bcmb-value{
  overflow:hidden;
  color:currentColor;
  font-size:13px;
  font-weight:900;
  line-height:34px;
  text-overflow:ellipsis;
}
#${WIDGET_ID} .bcmb-meta{
  display:none;
}
#${WIDGET_ID} .bcmb-calendar{
  font-family:${WIDGET_FONT_FAMILY};
  display:none;
  position:absolute;
  top:calc(100% + 8px);
  right:var(--bcmb-calendar-right, 0px);
  width:min(232px, calc(100vw - 16px));
  padding:12px;
  border:1px solid var(--bct-border);
  border-radius:var(--bct-radius-lg);
  background:var(--bct-surface);
  color:var(--bct-text);
  box-shadow:var(--bct-shadow);
  box-sizing:border-box;
  z-index:var(--bct-z-popover);
  cursor:default;
}
#${WIDGET_ID} .bcmb-calendar:not([hidden]){
  display:block;
}
#${WIDGET_ID} .bcmb-calendar-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:6px;
  margin-bottom:10px;
}
#${WIDGET_ID} .bcmb-calendar-title{
  display:flex;
  flex:1 1 auto;
  min-width:0;
  flex-direction:column;
  align-items:center;
  gap:2px;
}
#${WIDGET_ID} .bcmb-calendar-month{
  font-size:13px;
  font-weight:900;
}
#${WIDGET_ID} .bcmb-calendar-count{
  color:var(--bct-brand-text);
  font-size:12px;
  font-weight:900;
}
#${WIDGET_ID} .bcmb-calendar-limit{
  display:block;
  margin-bottom:8px;
  font-size:11px;
  line-height:1.5;
  white-space:normal;
}
#${WIDGET_ID} .bcmb-calendar-limit[hidden]{
  display:none;
}
#${WIDGET_ID} .bcmb-nav{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 auto;
  width:26px;
  height:26px;
  margin:0;
  padding:0;
  border:1px solid var(--bct-border);
  border-radius:50%;
  background-color:var(--bct-surface-weak);
  color:var(--bct-text);
  cursor:pointer;
}
#${WIDGET_ID} .bcmb-nav svg{
  display:block;
  width:14px;
  height:14px;
}
#${WIDGET_ID} .bcmb-nav:hover:not(:disabled){
  border-color:var(--bct-border-strong);
  background-image:linear-gradient(var(--bct-hover),var(--bct-hover));
}
#${WIDGET_ID} .bcmb-nav:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:2px;
}
#${WIDGET_ID} .bcmb-nav:disabled{
  color:var(--bct-text-dim);
  cursor:default;
}
#${WIDGET_ID} .bcmb-weekdays,
#${WIDGET_ID} .bcmb-days{
  display:grid;
  grid-template-columns:repeat(7, 1fr);
  gap:4px;
  overflow:visible;
}
#${WIDGET_ID} .bcmb-weekday{
  display:flex;
  align-items:center;
  justify-content:center;
  height:18px;
  color:var(--bct-text-muted);
  font-size:11px;
  font-weight:800;
}
#${WIDGET_ID} .bcmb-day{
  position:relative;
  display:flex;
  align-items:center;
  justify-content:center;
  height:24px;
  border-radius:var(--bct-radius-sm);
  color:var(--bct-text-muted);
  font-size:12px;
  font-weight:800;
  box-sizing:border-box;
}
#${WIDGET_ID} .bcmb-day-tip{
  display:none;
  position:absolute;
  left:50%;
  bottom:calc(100% + 6px);
  width:max-content;
  min-width:176px;
  max-width:268px;
  padding:7px;
  border:1px solid var(--bct-border);
  border-radius:var(--bct-radius-md);
  background:var(--bct-surface);
  color:var(--bct-text);
  box-shadow:var(--bct-shadow);
  font-size:11px;
  font-weight:700;
  line-height:14px;
  text-align:left;
  white-space:normal;
  transform:translateX(-50%);
  z-index:var(--bct-z-toast);
  pointer-events:auto;
}
/* 셀과 툴팁 사이 6px 갭에서 hover가 끊기면 앵커를 클릭하러 갈 수 없다. */
#${WIDGET_ID} .bcmb-day-tip::before{
  content:"";
  position:absolute;
  left:0;
  right:0;
  top:100%;
  height:8px;
}
#${WIDGET_ID} .bcmb-day-tip-title{
  display:block;
  margin-bottom:6px;
  color:var(--bct-brand-text);
  font-size:11px;
  font-weight:900;
}
#${WIDGET_ID} .bcmb-day-tip-row{
  display:grid;
  grid-template-columns:48px minmax(0, 1fr);
  gap:7px;
  align-items:center;
  min-height:16px;
}
#${WIDGET_ID} .bcmb-day-tip-row + .bcmb-day-tip-row{
  margin-top:4px;
}
#${WIDGET_ID} .bcmb-day-tip-label{
  color:var(--bct-text-muted);
  font-weight:800;
}
#${WIDGET_ID} .bcmb-day-tip-value{
  color:var(--bct-text);
  font-weight:900;
  text-align:right;
  word-break:keep-all;
}
#${WIDGET_ID} .bcmb-day-tip-row-broadcast .bcmb-day-tip-label{
  color:var(--bct-text-body);
}
/* 방송 항목은 마우스 올림 면을 겹쳐 쓰므로, 라이트에서 4.5:1에 못 미치는 작은 브랜드 글자 대신 일반 글자를 쓴다. */
#${WIDGET_ID} .bcmb-day-tip-row-watch{
  padding-top:4px;
  border-top:1px solid var(--bct-border);
}
#${WIDGET_ID} .bcmb-day-tip-row-watch .bcmb-day-tip-value{
  font-weight:800;
}
#${WIDGET_ID} .bcmb-day-tip-item{
  display:block;
  position:relative;
  padding:7px 8px 7px 10px;
  border-left:2px solid var(--bct-brand-text-base);
  border-radius:var(--bct-radius-sm);
  background:var(--bct-hover);
  color:inherit;
  text-decoration:none;
}
#${WIDGET_ID} a.bcmb-day-tip-item:hover,
#${WIDGET_ID} a.bcmb-day-tip-item:focus{
  border-left-color:var(--bct-brand-text);
  background-image:linear-gradient(var(--bct-hover),var(--bct-hover));
}
#${WIDGET_ID} a.bcmb-day-tip-item:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:1px;
}
#${WIDGET_ID} .bcmb-day-tip-item + .bcmb-day-tip-item{
  margin-top:7px;
}
#${WIDGET_ID} .bcmb-day-tip::after{
  content:"";
  position:absolute;
  left:50%;
  top:100%;
  border:5px solid transparent;
  border-top-color:var(--bct-surface);
  transform:translateX(-50%);
}
#${WIDGET_ID} .bcmb-day:hover .bcmb-day-tip,
#${WIDGET_ID} .bcmb-day:focus .bcmb-day-tip,
#${WIDGET_ID} .bcmb-day:focus-within .bcmb-day-tip{
  display:block;
}
#${WIDGET_ID} .bcmb-day[data-video-no]{
  cursor:pointer;
}
#${WIDGET_ID} .bcmb-day:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:1px;
}
#${WIDGET_ID} .bcmb-day[data-has-broadcast="1"],
#${WIDGET_ID} .bcmb-day[data-live="1"]{
  color:var(--bcmb-duration-fg);
  background:var(--bcmb-duration-bg);
}
#${WIDGET_ID} .bcmb-day[data-watch="1"]::before{
  content:"";
  position:absolute;
  top:4px;
  right:4px;
  width:5px;
  height:5px;
  border-radius:50%;
  background:currentColor;
}
${CALENDAR_LEVELS.map(
    (_, index) => `#${WIDGET_ID} [data-level="${index + 1}"]{
  --bcmb-duration-bg:var(--bcmb-duration-${index + 1}-bg);
  --bcmb-duration-fg:var(--bcmb-duration-${index + 1}-fg);
}`
).join("\n")}
#${WIDGET_ID} .bcmb-day[data-today="1"]{
  box-shadow:inset 0 0 0 2px currentColor;
}
#${WIDGET_ID} .bcmb-day[data-future="1"]{
  color:var(--bct-text-dim);
  background:transparent;
}
#${WIDGET_ID} .bcmb-calendar-foot{
  display:flex;
  align-items:baseline;
  gap:${CALENDAR_FOOT_GAP_PX}px;
  margin-top:10px;
  color:var(--bct-text-muted);
  font-size:${CALENDAR_FOOT_NOTE_MAX_FONT_PX}px;
  font-weight:800;
  line-height:14px;
}
#${WIDGET_ID} .bcmb-calendar-legend{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:6px;
  margin-top:10px;
  font-size:10px;
  line-height:14px;
}
#${WIDGET_ID} .bcmb-calendar-legend-scale{
  display:flex;
  gap:2px;
}
#${WIDGET_ID} .bcmb-calendar-legend-step{
  width:8px;
  height:8px;
  border-radius:2px;
  background:var(--bcmb-duration-bg);
}
#${WIDGET_ID} .bcmb-calendar-foot-note{
  flex:0 1 auto;
  min-width:0;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
#${WIDGET_ID} .bcmb-calendar-watch-total{
  flex:0 0 auto;
  margin-left:auto;
  color:var(--bct-brand-text);
  font-weight:900;
  white-space:nowrap;
}
#${WIDGET_ID} .bcmb-calendar[data-loading="1"] .bcmb-days{
  opacity:0.42;
}
#${WIDGET_ID} .bcmb-calendar[data-loading="1"] .bcmb-calendar-count{
  color:var(--bct-text-muted);
}
#${WIDGET_ID}[data-state="loading"] .bcmb-icon svg{
  animation:bcmb-spin 0.8s linear infinite;
}
#${WIDGET_ID}[data-calendar-disabled="1"] .bcmb-calendar{
  display:none !important;
}
#${WIDGET_ID}[data-state="error"] .bcmb-icon,
#${WIDGET_ID}[data-state="empty"] .bcmb-icon{
  color:var(--bct-text-muted);
  background:var(--bct-surface-base);
}
@keyframes bcmb-spin{to{transform:rotate(360deg);}}
@media (max-width: 980px){
  #${WIDGET_ID}{
    max-width:210px;
    margin-right:6px;
    padding-right:9px;
  }
  #${WIDGET_ID} .bcmb-label{display:none;}
}
`
        );
    }

    function createWidget() {
        injectStyleOnce();

        const widget = document.createElement("div");
        widget.id = WIDGET_ID;
        widget.setAttribute("role", "status");
        widget.setAttribute("aria-live", "polite");
        widget.setAttribute("aria-expanded", "false");
        widget.setAttribute("data-calendar-disabled", isCalendarEnabled() ? "0" : "1");
        widget.tabIndex = 0;
        widget.innerHTML = `
<span class="bcmb-icon" aria-hidden="true">
  <svg viewBox="0 0 24 24">
    <path fill="currentColor" d="M12 2a10 10 0 1 0 10 10h-2a8 8 0 1 1-2.34-5.66L15 9h7V2l-2.93 2.93A9.96 9.96 0 0 0 12 2Zm1 5h-2v6l5 3 .99-1.73L13 11.9V7Z"/>
  </svg>
</span>
<span class="bcmb-body">
  <span class="bcmb-label">최근 30일</span>
  <span class="bcmb-value">계산 중</span>
  <span class="bcmb-meta">다시보기 기준</span>
</span>
<span class="bcmb-calendar" aria-hidden="true" hidden>
  <span class="bcmb-calendar-head">
    <button type="button" class="bcmb-nav" data-bcmb-nav="-1" aria-label="이전 달"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M15 18l-6-6 6-6"/></svg></button>
    <span class="bcmb-calendar-title">
      <span class="bcmb-calendar-month"></span>
      <span class="bcmb-calendar-count"></span>
    </span>
    <button type="button" class="bcmb-nav" data-bcmb-nav="1" aria-label="다음 달"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 18l6-6-6-6"/></svg></button>
  </span>
  <span class="bcmb-calendar-limit" hidden>조회 상한 도달로 일부만 표시.</span>
  <span class="bcmb-weekdays" aria-hidden="true"></span>
  <span class="bcmb-days"></span>
  <span class="bcmb-calendar-legend" role="img" aria-label="방송 시간을 3시간 단위 9단계로 표시(가장 진한 색은 24시간 이상).">
    <span aria-hidden="true">3시간 단위</span>
    <span class="bcmb-calendar-legend-scale" aria-hidden="true">${CALENDAR_LEVELS.map(
        (_, index) => `<span class="bcmb-calendar-legend-step" data-level="${index + 1}"></span>`
    ).join("")}</span>
    <span aria-hidden="true">24시간+</span>
  </span>
  <span class="bcmb-calendar-foot"></span>
</span>
`;
        installWidgetInteractions(widget);
        setWidgetState(widget, "loading");
        return widget;
    }

    function positionCalendar(widget) {
        const viewport = document.documentElement.clientWidth || window.innerWidth;
        const width = Math.min(232, viewport - 16);
        const right = widget.getBoundingClientRect().right;
        const offset = right - Math.max(8 + width, Math.min(right, viewport - 8));
        const value = offset + "px";
        if (widget.style.getPropertyValue("--bcmb-calendar-right") !== value)
            widget.style.setProperty("--bcmb-calendar-right", value);
    }

    function installWidgetInteractions(widget) {
        widget.addEventListener("click", (event) => {
            const navButton = event.target?.closest?.("[data-bcmb-nav]");
            if (navButton && widget.contains(navButton)) {
                event.preventDefault();
                event.stopPropagation();
                navigateCalendarMonth(widget, Number(navButton.getAttribute("data-bcmb-nav")) || 0);
                return;
            }
            // 툴팁 방송 항목은 실제 앵커라 보조키·새 탭 처리를 브라우저 기본 동작에 맡기고,
            // 툴팁의 앵커 밖 영역 클릭은 이동으로 치지 않는다.
            if (event.target?.closest?.(".bcmb-day-tip")) return;
            const dayEl = event.target?.closest?.(".bcmb-day[data-video-no]");
            if (dayEl && widget.contains(dayEl)) {
                event.preventDefault();
                event.stopPropagation();
                openDayVideo(dayEl.getAttribute("data-video-no"), event.ctrlKey || event.metaKey || event.shiftKey);
                return;
            }
            if (event.target?.closest?.(".bcmb-calendar")) return;
            if (!isCalendarEnabled()) return;
            const open = widget.getAttribute("data-open") === "1";
            setCalendarOpen(widget, !open);
        });

        widget.addEventListener("auxclick", (event) => {
            if (event.button !== 1) return;
            if (event.target?.closest?.(".bcmb-day-tip")) return;
            const dayEl = event.target?.closest?.(".bcmb-day[data-video-no]");
            if (!dayEl || !widget.contains(dayEl)) return;
            event.preventDefault();
            openDayVideo(dayEl.getAttribute("data-video-no"), true);
        });

        widget.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                if (event.target?.closest?.("a.bcmb-day-tip-item[href]")) return;
                const dayEl = event.target?.closest?.(".bcmb-day[data-video-no]");
                if (dayEl && widget.contains(dayEl)) {
                    event.preventDefault();
                    openDayVideo(dayEl.getAttribute("data-video-no"), event.ctrlKey || event.metaKey || event.shiftKey);
                    return;
                }
            }
            if (!isCalendarEnabled()) return;
            if ((event.key === "Enter" || event.key === " ") && event.target === widget) {
                event.preventDefault();
                setCalendarOpen(widget, widget.getAttribute("data-open") !== "1");
                return;
            }
            if (event.key === "Escape" && isCalendarInteractionActive(widget)) {
                event.preventDefault();
                widget.focus({ preventScroll: true });
                setCalendarOpen(widget, false);
            }
        });

        // data-open pins the calendar. A hover or focus preview ends when both leave.
        const preview = () => {
            if (isCalendarEnabled() && !isCalendarInteractionActive(widget)) showCalendar(widget, true);
        };
        widget.addEventListener("mouseenter", preview);
        widget.addEventListener("focusin", preview);
        widget.addEventListener("mouseleave", () => {
            if (widget.dataset.open !== "1" && !widget.contains(document.activeElement)) showCalendar(widget, false);
        });
        widget.addEventListener("focusout", (event) => {
            if (widget.dataset.open !== "1" && !widget.contains(event.relatedTarget) && !widget.matches(":hover")) {
                showCalendar(widget, false);
            }
        });

        installCalendarCloseListener();
    }

    function handleCalendarDocumentClick(event) {
        const current = document.getElementById(WIDGET_ID);
        if (!current || current.contains(event.target)) return;
        if (!isCalendarInteractionActive(current)) return;
        setCalendarOpen(current, false);
    }

    function installCalendarCloseListener() {
        if (calendarCloseListenerInstalled) return;
        calendarCloseListenerInstalled = true;
        document.addEventListener("click", handleCalendarDocumentClick, true);
    }

    function uninstallCalendarCloseListener() {
        if (!calendarCloseListenerInstalled) return;
        calendarCloseListenerInstalled = false;
        document.removeEventListener("click", handleCalendarDocumentClick, true);
    }

    function setCalendarOpen(widget, open) {
        if (!widget) return;
        if (!isCalendarEnabled()) open = false;
        widget.setAttribute("data-open", open ? "1" : "0");
        showCalendar(widget, open);
    }

    function showCalendar(widget, open) {
        const wasOpen = isCalendarInteractionActive(widget);
        if (open) positionCalendar(widget);
        widget.setAttribute("aria-expanded", open ? "true" : "false");
        const calendar = widget.querySelector(".bcmb-calendar");
        calendar.hidden = !open;
        calendar.setAttribute("aria-hidden", open ? "false" : "true");
        if (open) flushDeferredCalendarRerender(widget);
        else if (wasOpen) resetCalendarToCurrentMonth(widget);
    }

    function isCalendarInteractionActive(widget) {
        return widget?.getAttribute("aria-expanded") === "true";
    }

    function flushDeferredCalendarRerender(widget) {
        if (!widget || widget.dataset.watchHistoryDirty !== "1") return;
        delete widget.dataset.watchHistoryDirty;
        rerenderCurrentCalendar();
    }

    function resetCalendarToCurrentMonth(widget) {
        if (!widget || !isCalendarEnabled() || !currentChannelId) return;

        const now = getKstParts();
        const selected = getSelectedCalendarMonth(widget);
        if (!selected || (selected.year === now.year && selected.month === now.month)) return;

        setSelectedCalendarMonth(widget, now.year, now.month);
        cancelCalendarLoad(currentChannelId);

        const cached = getCachedMonthInfo(currentChannelId, now.year, now.month);
        if (cached) {
            renderCalendar(widget, cached);
            return;
        }

        void loadCalendarMonth(widget, currentChannelId, now.year, now.month);
    }

    function setWidgetState(widget, state, value = "계산 중", meta = "다시보기 기준", label = getWindowLabel()) {
        if (!widget) return;
        widget.setAttribute("data-state", state);

        const labelEl = widget.querySelector(".bcmb-label");
        const valueEl = widget.querySelector(".bcmb-value");
        const metaEl = widget.querySelector(".bcmb-meta");
        if (labelEl) labelEl.textContent = label;
        if (valueEl) valueEl.textContent = value;
        if (metaEl) metaEl.textContent = meta;
        widget.removeAttribute("title");
    }

    function getActionControls() {
        const keywords = ["팔로우", "팔로잉", "구독", "구독 선물"];
        return Array.from(document.querySelectorAll("button, a"))
            .map((el) => {
                if (!isVisible(el)) return false;
                if (el.closest("nav, aside")) return false;
                const text = normSpace(
                    [el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")].filter(Boolean).join(" ")
                );
                if (!keywords.some((keyword) => text.includes(keyword))) return false;
                const rect = el.getBoundingClientRect();
                if (rect.top < 0 || rect.top >= Math.min(window.innerHeight, 260) || rect.left <= 220) return false;
                return { el, rect };
            })
            .filter(Boolean)
            .sort((a, b) => a.rect.left - b.rect.left)
            .map((entry) => entry.el);
    }

    function scoreActionHost(host, controls) {
        if (!(host instanceof HTMLElement) || !isVisible(host)) return Number.NEGATIVE_INFINITY;
        const rect = host.getBoundingClientRect();
        if (rect.top < 0 || rect.top > 280 || rect.width < 80 || rect.height < 24) return Number.NEGATIVE_INFINITY;

        const contained = controls.filter((control) => host.contains(control)).length;
        if (!contained) return Number.NEGATIVE_INFINITY;

        const buttonCount = host.querySelectorAll("button, a").length;
        const areaPenalty = Math.round((rect.width * rect.height) / 1000);
        return contained * 1000 + Math.min(buttonCount, 5) * 20 - areaPenalty;
    }

    function findActionHost(controls = getActionControls()) {
        if (!controls.length) return null;

        const candidates = new Set();
        for (const control of controls) {
            let node = control.parentElement;
            let depth = 0;
            while (node && depth < 7) {
                candidates.add(node);
                node = node.parentElement;
                depth++;
            }
        }

        let best = null;
        let bestScore = Number.NEGATIVE_INFINITY;
        for (const candidate of candidates) {
            const score = scoreActionHost(candidate, controls);
            if (score > bestScore) {
                best = candidate;
                bestScore = score;
            }
        }

        return best;
    }

    function findFollowerInfo() {
        return (
            Array.from(document.querySelectorAll("span, strong, em, div, p"))
                .filter((el) => isVisible(el) && /팔로워\s*[\d,.]+/.test(normSpace(el.textContent)))
                .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0] || null
        );
    }

    function findFallbackHost() {
        const followerInfo = findFollowerInfo();
        if (!followerInfo) return null;

        let node = followerInfo.parentElement;
        let depth = 0;
        while (node && depth < 8) {
            if (node === document.body || node === document.documentElement) break;
            if (node instanceof HTMLElement && isVisible(node)) {
                const rect = node.getBoundingClientRect();
                if (rect.top < 260 && rect.width > 320 && rect.height > 40) return node;
            }
            node = node.parentElement;
            depth++;
        }
        return null;
    }

    function getDirectChildUnder(parent, descendant) {
        if (!parent || !descendant || parent === descendant) return null;

        let node = descendant;
        while (node && node.parentElement && node.parentElement !== parent) {
            node = node.parentElement;
        }

        return node?.parentElement === parent ? node : null;
    }

    function clearHostRetryTimer() {
        if (!hostRetryTimer) return;
        window.clearTimeout(hostRetryTimer);
        hostRetryTimer = 0;
    }

    function scheduleHostRetry(delayMs) {
        if (hostRetryTimer) return;
        hostRetryTimer = window.setTimeout(() => {
            hostRetryTimer = 0;
            if (!runtimeInstalled || !isFeatureEnabled() || !isChannelRoute()) return;
            nextHostRetryAt = 0;
            schedule();
        }, delayMs);
    }

    function mountWidget() {
        if (!isFeatureEnabled()) {
            removeWidget();
            return null;
        }

        const channelId = getChannelIdFromUrl();
        if (!channelId) {
            removeWidget();
            return null;
        }

        let widget = document.getElementById(WIDGET_ID);
        if (widget && currentChannelId === channelId && widget.isConnected && isVisible(widget)) {
            if (isCalendarInteractionActive(widget)) positionCalendar(widget);
            clearHostRetryTimer();
            nextHostRetryAt = 0;
            hostRetryDelayMs = HOST_RETRY_INITIAL_MS;
            widget.setAttribute("data-calendar-disabled", isCalendarEnabled() ? "0" : "1");
            if (!isCalendarEnabled()) setCalendarOpen(widget, false);
            renderCachedStats(widget, channelId);
            return widget;
        }

        const now = performance.now();
        if (now < nextHostRetryAt) return null;

        const controls = getActionControls();
        const host = findActionHost(controls);
        const fallbackHost = host ? null : findFallbackHost();
        if (!host && !fallbackHost) {
            const retryDelayMs = hostRetryDelayMs;
            nextHostRetryAt = now + retryDelayMs;
            hostRetryDelayMs = Math.min(HOST_RETRY_MAX_MS, Math.round(retryDelayMs * 1.6));
            scheduleHostRetry(retryDelayMs);
            return null;
        }
        clearHostRetryTimer();
        nextHostRetryAt = 0;
        hostRetryDelayMs = HOST_RETRY_INITIAL_MS;

        if (!widget) widget = createWidget();
        widget.setAttribute("data-calendar-disabled", isCalendarEnabled() ? "0" : "1");
        if (!isCalendarEnabled()) setCalendarOpen(widget, false);

        if (host && tryMountInActionHost(host, widget, controls)) {
            // Mounted next to the channel action buttons.
        } else if (fallbackHost && widget.parentElement !== fallbackHost) {
            widget.style.marginTop = "10px";
            fallbackHost.appendChild(widget);
        } else if (!fallbackHost && widget.parentElement !== host && host) {
            host.appendChild(widget);
        }

        if (currentChannelId !== channelId) {
            currentChannelId = channelId;
            resetSelectedCalendarMonth(widget);
            setWidgetState(widget, "loading");
            loadStats(channelId);
        } else {
            renderCachedStats(widget, channelId);
        }

        return widget;
    }

    function tryMountInActionHost(host, widget, controls = getActionControls()) {
        try {
            host.setAttribute(HOST_ATTR, "1");
            widget.style.marginTop = "";
            const firstControl = controls.find((control) => host.contains(control));
            const anchor = getDirectChildUnder(host, firstControl);
            if (anchor && anchor !== widget) {
                host.insertBefore(widget, anchor);
            } else if (widget.parentElement !== host) {
                host.insertBefore(widget, host.firstChild);
            }
            return widget.parentElement === host;
        } catch (_) {
            return false;
        }
    }

    function removeWidget() {
        if (currentChannelId) {
            abortControllerMap(loadingAbortControllers, currentChannelId);
            loadingTokens.delete(currentChannelId);
            cancelCalendarLoad(currentChannelId);
        }
        const widget = document.getElementById(WIDGET_ID);
        if (widget) widget.remove();
        document.querySelectorAll(`[${HOST_ATTR}="1"]`).forEach((el) => el.removeAttribute(HOST_ATTR));
        currentChannelId = null;
        clearHostRetryTimer();
        nextHostRetryAt = 0;
        hostRetryDelayMs = HOST_RETRY_INITIAL_MS;
    }

    function abortControllerFor(map, channelId) {
        const previous = map.get(channelId);
        if (previous && !previous.signal.aborted) previous.abort();
        const controller = new AbortController();
        map.set(channelId, controller);
        return controller;
    }

    function clearAbortController(map, channelId, controller) {
        if (map.get(channelId) === controller) map.delete(channelId);
    }

    function abortControllerMap(map, channelId) {
        const controller = map.get(channelId);
        if (controller && !controller.signal.aborted) controller.abort();
        map.delete(channelId);
    }

    function cancelCalendarLoad(channelId) {
        calendarLoadingTokens.delete(channelId);
        abortControllerMap(calendarLoadingAbortControllers, channelId);
    }

    function abortAllControllers() {
        for (const channelId of Array.from(loadingAbortControllers.keys())) {
            abortControllerMap(loadingAbortControllers, channelId);
        }
        for (const channelId of Array.from(calendarLoadingAbortControllers.keys())) {
            abortControllerMap(calendarLoadingAbortControllers, channelId);
        }
    }

    function syncWatchHistoryChannel() {
        const channelId = getChannelIdFromUrl();
        if (watchHistoryChannelId !== channelId) {
            discardWatchHistory();
            watchHistoryChannelId = channelId;
        }
        return channelId;
    }

    function refreshWatchHistory({ rerender = true, deferWhenVisible = false, changes } = {}) {
        if (!isWatchDisplayEnabled() || !storage) return;
        const channelId = syncWatchHistoryChannel();
        if (!channelId) return;
        if (document.visibilityState === "hidden") {
            watchHistoryDeferred = true;
            return;
        }
        watchHistoryDeferred = false;
        if (watchHistoryLoading) {
            // 요청이 끝날 때까지 알림을 합친다. 시각을 모르는 새로고침은 꼭 다시 읽는다.
            const pending = watchHistoryRefreshPending;
            const revision = watchHistoryStorage.signal(changes)?.updatedAt;
            watchHistoryRefreshPending = {
                revision: revision && (!pending || pending.revision) ? Math.max(pending?.revision || 0, revision) : 0,
                rerender: Boolean(pending?.rerender || rerender),
                deferWhenVisible: pending ? pending.deferWhenVisible && deferWhenVisible : deferWhenVisible,
            };
            return;
        }

        const request = {};
        watchHistoryLoading = request;
        // This read sees at least the state behind every notification received so far, so a notification still
        // waiting for its debounce is older than the read: drop it, or it would roll the display back later.
        // Notifications arriving after this point stay newer than the read and are kept.
        const supersededNotification = takePendingWatchHistoryStorageChange();
        const readNotifySeq = watchHistoryNotifySeq;
        const readVersion = watchHistoryVersion;
        watchHistoryStorage
            .read(storage, { since: watchHistoryUpdatedAt, changes, channelId })
            .then((history) => {
                if (
                    watchHistoryLoading !== request ||
                    watchHistoryVersion !== readVersion ||
                    channelId !== getChannelIdFromUrl()
                )
                    return;
                const pending = watchHistoryRefreshPending;
                if (pending) {
                    // 복귀 조회가 놓친 통지의 재발행을 유발해도 같은 커밋을 두 번 읽지 않는다.
                    if (!pending.revision || !(history?.updatedAt >= pending.revision)) return;
                    watchHistoryRefreshPending = null;
                    rerender ||= pending.rerender;
                    deferWhenVisible &&= pending.deferWhenVisible;
                }
                if (!applyWatchHistory(history, history?.partial === true)) return;
                if (rerender) rerenderCurrentCalendar({ deferWhenVisible });
            })
            .catch(() => {
                // Preserve the previous behavior: storage read failures only skip watch-history enrichment.
                // The notification dropped for this read is still the newest known state when nothing replaced it.
                if (
                    watchHistoryLoading === request &&
                    supersededNotification &&
                    isWatchDisplayEnabled() &&
                    channelId === getChannelIdFromUrl() &&
                    !watchHistoryRefreshPending &&
                    watchHistoryNotifySeq === readNotifySeq &&
                    watchHistoryVersion === readVersion
                ) {
                    pendingWatchHistory = supersededNotification;
                    flushPendingWatchHistoryStorageChange({ deferWhenVisible: true });
                }
            })
            .finally(() => {
                if (watchHistoryLoading !== request) return;
                watchHistoryLoading = null;
                const pending = watchHistoryRefreshPending;
                watchHistoryRefreshPending = null;
                if (pending) refreshWatchHistory(pending);
            });
    }

    function ensureWatchHistoryLoaded() {
        if (!isWatchDisplayEnabled() || !syncWatchHistoryChannel() || watchHistoryLoaded || watchHistoryLoading) return;
        refreshWatchHistory({ rerender: true, deferWhenVisible: true });
    }

    function handleWatchHistoryResume() {
        if (!watchHistoryLoaded && !watchHistoryDeferred && !watchHistoryLoading) return;
        // 동결 전 응답이 늦어지거나 사라져도 새 조회를 막거나 덮어쓰지 않는다.
        watchHistoryLoading = null;
        watchHistoryRefreshPending = null;
        refreshWatchHistory({ deferWhenVisible: true });
    }

    function discardWatchHistory() {
        takePendingWatchHistoryStorageChange();
        watchHistoryChannelId = null;
        watchHistoryDeferred = false;
        watchHistoryEntries = [];
        watchHistoryLoaded = false;
        watchHistoryUpdatedAt = 0;
        watchHistoryVersion++;
        if (watchHistoryLoading) watchHistoryRefreshPending = { rerender: true, deferWhenVisible: true };
    }

    function rerenderCurrentCalendar({ deferWhenVisible = false } = {}) {
        if (!currentChannelId) return;
        const widget = document.getElementById(WIDGET_ID);
        const selected = getSelectedCalendarMonth(widget);
        if (!widget || !selected) return;
        if (deferWhenVisible && isCalendarInteractionActive(widget)) {
            widget.dataset.watchHistoryDirty = "1";
            return;
        }
        const month = getCachedMonthInfo(currentChannelId, selected.year, selected.month);
        if (month) renderCalendar(widget, month);
    }

    function scheduleWatchHistoryRerender({ deferWhenVisible = false } = {}) {
        if (watchHistoryRerenderTimer) window.clearTimeout(watchHistoryRerenderTimer);
        watchHistoryRerenderTimer = window.setTimeout(() => {
            watchHistoryRerenderTimer = 0;
            rerenderCurrentCalendar({ deferWhenVisible });
        }, 300);
    }

    function flushPendingWatchHistoryStorageChange({ deferWhenVisible = true } = {}) {
        if (watchHistoryNormalizeTimer) {
            window.clearTimeout(watchHistoryNormalizeTimer);
            watchHistoryNormalizeTimer = 0;
        }
        const { raw, partial } = pendingWatchHistory;
        pendingWatchHistory = null;
        if (!isChannelRoute()) {
            discardWatchHistory();
            return;
        }
        if (applyWatchHistory(raw, partial)) scheduleWatchHistoryRerender({ deferWhenVisible });
    }

    function applyWatchHistory(raw, partial) {
        watchHistoryUpdatedAt = raw?.updatedAt || 0;
        if (
            partial &&
            !Object.values(raw.entries).some(Boolean) &&
            !watchHistoryEntries.some((entry) => Object.hasOwn(raw.entries, entry.id))
        )
            return false;
        const updated =
            raw?.view === "calendar" ? Object.values(raw.entries).filter(Boolean) : normalizeWatchHistory(raw);
        watchHistoryEntries = partial
            ? watchHistoryEntries.filter((entry) => !Object.hasOwn(raw.entries, entry.id)).concat(updated)
            : updated;
        watchHistoryVersion++;
        watchHistoryLoaded = true;
        return true;
    }

    function takePendingWatchHistoryStorageChange() {
        if (!watchHistoryNormalizeTimer) return null;
        window.clearTimeout(watchHistoryNormalizeTimer);
        watchHistoryNormalizeTimer = 0;
        const previous = pendingWatchHistory;
        pendingWatchHistory = null;
        return previous;
    }

    function scheduleWatchHistoryStorageChange(raw, partial = false) {
        watchHistoryNotifySeq++;
        pendingWatchHistory = { raw, partial };
        if (watchHistoryNormalizeTimer) window.clearTimeout(watchHistoryNormalizeTimer);
        watchHistoryNormalizeTimer = window.setTimeout(() => {
            flushPendingWatchHistoryStorageChange({ deferWhenVisible: true });
        }, WATCH_HISTORY_STORAGE_CHANGE_DEBOUNCE_MS);
    }

    function formatWatchPercent(percent) {
        const value = Number(percent) || 0;
        if (value > 0 && value < 1) return "<1%";
        return `${Math.round(value)}%`;
    }

    function formatWatchDuration(seconds) {
        const totalSeconds = Math.max(0, Math.round(Number(seconds) || 0));
        if (totalSeconds < 60) return `${totalSeconds}초`;
        return formatDuration(totalSeconds);
    }

    function formatWatchInfo(watchInfo) {
        if (!watchInfo || watchInfo.seconds <= 0) return "0분 (0%)";
        return `${formatWatchDuration(watchInfo.seconds)} (${formatWatchPercent(watchInfo.percent)})`;
    }

    function getCalendarMonthDisplayName(year, month) {
        const nowParts = getKstParts();
        return year === nowParts.year ? `${month}월` : `${year}년 ${month}월`;
    }

    function formatMonthBroadcastTotal(month) {
        return `총 방송 ${formatDuration(getMonthBroadcastSeconds(month))}`;
    }

    function updateWidgetMonthSummary(widget, month, state = null) {
        if (!widget || !month) return;

        const totalSeconds = getMonthBroadcastSeconds(month);
        const replayCount = getMonthReplayCount(month);
        const broadcastDays = Math.max(0, Number(month.broadcastDayCount) || 0);
        const monthName = getCalendarMonthDisplayName(month.year, month.month);
        const label = `${monthName} 방송: ${broadcastDays}일`;
        const value = `${formatDuration(getMonthAverageSeconds(month))}/일`;
        const limited = month.partial ? "+" : "";
        const meta =
            replayCount > 0
                ? `총 ${formatDuration(totalSeconds)} · ${replayCount}${limited}개 다시보기`
                : month.partial
                  ? "조회 범위 안에 다시보기 없음"
                  : "다시보기 없음";

        setWidgetState(widget, state || (totalSeconds > 0 ? "ready" : "empty"), value, meta, label);
    }

    function updateWidgetMonthLoadingSummary(widget, year, month, state, value, meta) {
        if (!widget) return;
        setWidgetState(widget, state, value, meta, `${getCalendarMonthDisplayName(year, month)} 조회 중`);
    }

    function formatChannelMonthKey(channelId, year, month) {
        return `${channelId}:${formatMonthKey(year, month)}`;
    }

    function getSelectedCalendarMonth(widget) {
        const year = Number(widget?.dataset?.calendarYear);
        const month = Number(widget?.dataset?.calendarMonth);
        if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
        return { year, month };
    }

    function setSelectedCalendarMonth(widget, year, month) {
        if (!widget) return;
        widget.dataset.calendarYear = String(year);
        widget.dataset.calendarMonth = String(month);
    }

    function resetSelectedCalendarMonth(widget) {
        if (!widget) return;
        delete widget.dataset.calendarYear;
        delete widget.dataset.calendarMonth;
    }

    function cacheMonthInfo(channelId, monthInfo, fetchedAt = Date.now()) {
        if (!channelId || !monthInfo) return;
        const key = formatChannelMonthKey(channelId, monthInfo.year, monthInfo.month);
        if (Date.now() - fetchedAt >= REFRESH_MS || (channelMonthCache.get(key)?.fetchedAt ?? -1) > fetchedAt) return;
        touchMapEntry(
            channelMonthCache,
            key,
            {
                month: monthInfo,
                fetchedAt,
            },
            MAX_MONTH_CACHE_ENTRIES
        );
    }

    function getCachedMonthInfo(channelId, year, month) {
        const key = formatChannelMonthKey(channelId, year, month);
        const cached = channelMonthCache.get(key);
        if (!cached) return null;
        if (Date.now() - cached.fetchedAt >= REFRESH_MS) {
            channelMonthCache.delete(key);
            return null;
        }
        touchMapEntry(channelMonthCache, key, cached, MAX_MONTH_CACHE_ENTRIES);
        return cached.month || null;
    }

    function formatKstMonthDay(ms) {
        const parts = getKstParts(ms);
        return `${parts.month}/${parts.day}`;
    }

    function calculateCalendarMonth(channelId, year, month, token, { signal } = {}) {
        return repository.calculateCalendarMonth(
            channelId,
            year,
            month,
            { maxCalendarPages: getMaxCalendarPages() },
            { signal, isCurrent: () => calendarLoadingTokens.get(channelId) === token }
        );
    }

    function calculateStats(channelId, token, { signal } = {}) {
        return repository.calculateStats(
            channelId,
            {
                windowDays: getWindowDays(),
                maxPages: getMaxPages(),
                maxCalendarPages: getMaxCalendarPages(),
                calendarEnabled: isCalendarEnabled(),
            },
            { signal, isCurrent: () => loadingTokens.get(channelId) === token }
        );
    }

    async function loadStats(channelId) {
        const cached = channelStatsCache.get(channelId);
        if (cached && Date.now() - cached.fetchedAt < REFRESH_MS) {
            touchMapEntry(channelStatsCache, channelId, cached, MAX_STATS_CACHE_CHANNELS);
            renderCachedStats(document.getElementById(WIDGET_ID), channelId);
            return;
        }

        const token = Symbol(channelId);
        const controller = abortControllerFor(loadingAbortControllers, channelId);
        loadingTokens.set(channelId, token);

        try {
            const stats = await calculateStats(channelId, token, { signal: controller.signal });
            if (!stats || loadingTokens.get(channelId) !== token) return;
            touchMapEntry(channelStatsCache, channelId, stats, MAX_STATS_CACHE_CHANNELS);
            loadingTokens.delete(channelId);
            renderCachedStats(document.getElementById(WIDGET_ID), channelId);
        } catch (error) {
            if (loadingTokens.get(channelId) !== token) return;
            loadingTokens.delete(channelId);
            if (controller.signal.aborted) return;
            const widget = document.getElementById(WIDGET_ID);
            if (widget && currentChannelId === channelId) {
                setWidgetState(widget, "error", "계산 실패", error?.message || "다시 시도 예정");
            }
        } finally {
            clearAbortController(loadingAbortControllers, channelId, controller);
        }
    }

    function renderCachedStats(widget, channelId) {
        if (!widget || currentChannelId !== channelId) return;

        const stats = channelStatsCache.get(channelId);
        if (!stats) {
            if (loadingTokens.has(channelId)) setWidgetState(widget, "loading");
            return;
        }

        cacheMonthInfo(channelId, stats.month, stats.fetchedAt);

        if (!isCalendarEnabled()) {
            // Only a complete empty window falls back to the month summary. A zero lower bound (replays left out
            // because their details failed) keeps the recent window's label and its "+" mark instead of
            // presenting the month, which has another denominator, as if it were the confirmed result.
            if (stats.complete !== false && (stats.replayCount <= 0 || stats.totalSeconds <= 0)) {
                updateWidgetMonthSummary(widget, stats.month, "empty");
                return;
            }
            const average = formatDuration(stats.averageSecondsPerDay);
            const total = formatDuration(stats.totalSeconds);
            const limited = stats.complete ? "" : "+";
            const monthCount = stats.month?.broadcastDayCount || 0;
            const meta = `총 ${total} · ${stats.replayCount}${limited}개 다시보기`;
            setWidgetState(widget, "ready", `${average}/일`, meta, `이번 달 ${monthCount}일`);
            return;
        }

        if (calendarLoadingTokens.has(channelId)) return;
        const selected = getSelectedCalendarMonth(widget);
        if (!selected) {
            setSelectedCalendarMonth(widget, stats.month.year, stats.month.month);
            const month = getCachedMonthInfo(channelId, stats.month.year, stats.month.month) || stats.month;
            updateWidgetMonthSummary(widget, month);
            renderCalendar(widget, month);
            return;
        }

        const selectedMonth = getCachedMonthInfo(channelId, selected.year, selected.month);
        if (selectedMonth) {
            updateWidgetMonthSummary(widget, selectedMonth);
            if (widget.dataset.watchHistoryDirty === "1" && isCalendarInteractionActive(widget)) {
                updateCalendarNav(widget, selectedMonth.year, selectedMonth.month);
                return;
            }
            renderCalendar(widget, selectedMonth);
        }
    }

    async function navigateCalendarMonth(widget, delta) {
        if (!isCalendarEnabled()) return;
        if (!widget || !delta || !currentChannelId) return;
        const selected = getSelectedCalendarMonth(widget) || getKstMonthInfo(Date.now());
        const next = shiftMonth(selected.year, selected.month, delta);
        if (isFutureMonth(next.year, next.month)) return;

        setSelectedCalendarMonth(widget, next.year, next.month);
        cancelCalendarLoad(currentChannelId);
        const cached = getCachedMonthInfo(currentChannelId, next.year, next.month);
        if (cached) {
            renderCalendar(widget, cached);
            return;
        }

        await loadCalendarMonth(widget, currentChannelId, next.year, next.month);
    }

    async function loadCalendarMonth(widget, channelId, year, month) {
        if (!widget || !channelId) return;
        const token = Symbol(`${channelId}:${formatMonthKey(year, month)}`);
        const controller = abortControllerFor(calendarLoadingAbortControllers, channelId);
        calendarLoadingTokens.set(channelId, token);
        renderCalendarLoading(widget, year, month);

        try {
            const monthInfo = await calculateCalendarMonth(channelId, year, month, token, {
                signal: controller.signal,
            });
            if (!monthInfo || calendarLoadingTokens.get(channelId) !== token) return;
            calendarLoadingTokens.delete(channelId);
            cacheMonthInfo(channelId, monthInfo);

            widget = document.getElementById(WIDGET_ID);
            if (!widget || currentChannelId !== channelId) return;
            const selected = getSelectedCalendarMonth(widget);
            if (selected && selected.year === year && selected.month === month) {
                renderCalendar(widget, monthInfo);
            }
        } catch (_) {
            if (calendarLoadingTokens.get(channelId) !== token) return;
            calendarLoadingTokens.delete(channelId);
            if (controller.signal.aborted) return;
            widget = document.getElementById(WIDGET_ID);
            if (!widget || currentChannelId !== channelId) return;
            const selected = getSelectedCalendarMonth(widget);
            if (!selected || selected.year !== year || selected.month !== month) return;
            renderCalendarError(widget, year, month);
        } finally {
            clearAbortController(calendarLoadingAbortControllers, channelId, controller);
        }
    }

    function renderCalendarLoading(widget, year, month) {
        if (!isCalendarEnabled()) return;
        const calendar = widget?.querySelector(".bcmb-calendar");
        const monthEl = widget?.querySelector(".bcmb-calendar-month");
        const countEl = widget?.querySelector(".bcmb-calendar-count");
        const footEl = widget?.querySelector(".bcmb-calendar-foot");
        const daysEl = widget?.querySelector(".bcmb-days");
        if (widget) delete widget.dataset.calendarRenderKey;
        if (calendar) calendar.setAttribute("data-loading", "1");
        const limitEl = widget?.querySelector(".bcmb-calendar-limit");
        if (limitEl) limitEl.hidden = true;
        if (monthEl) monthEl.textContent = `${year}.${String(month).padStart(2, "0")}`;
        if (countEl) countEl.textContent = "불러오는 중";
        if (daysEl) renderBlankCalendarDays(daysEl, getKstMonthInfo(Date.now(), year, month));
        if (footEl) footEl.textContent = "과거 다시보기 기록 조회 중";
        updateWidgetMonthLoadingSummary(widget, year, month, "loading", "계산 중", "과거 다시보기 기록 조회 중");
        updateCalendarNav(widget, year, month);
    }

    function renderCalendarError(widget, year, month) {
        if (!isCalendarEnabled()) return;
        const calendar = widget?.querySelector(".bcmb-calendar");
        const monthEl = widget?.querySelector(".bcmb-calendar-month");
        const countEl = widget?.querySelector(".bcmb-calendar-count");
        const footEl = widget?.querySelector(".bcmb-calendar-foot");
        if (widget) delete widget.dataset.calendarRenderKey;
        if (calendar) calendar.setAttribute("data-loading", "0");
        const limitEl = widget?.querySelector(".bcmb-calendar-limit");
        if (limitEl) limitEl.hidden = true;
        if (monthEl) monthEl.textContent = `${year}.${String(month).padStart(2, "0")}`;
        if (countEl) countEl.textContent = "조회 실패";
        renderBlankCalendarDays(
            widget?.querySelector(".bcmb-days"),
            getKstMonthInfo(Date.now(), year, month),
            "조회 실패"
        );
        if (footEl) footEl.textContent = "잠시 후 다시 시도";
        setWidgetState(
            widget,
            "error",
            "조회 실패",
            "잠시 후 다시 시도",
            `${getCalendarMonthDisplayName(year, month)} 조회 실패`
        );
        updateCalendarNav(widget, year, month);
    }

    function updateCalendarNav(widget, year, month) {
        if (!widget) return;
        const loading = widget.querySelector(".bcmb-calendar")?.getAttribute("data-loading") === "1";
        const prev = widget.querySelector('[data-bcmb-nav="-1"]');
        const next = widget.querySelector('[data-bcmb-nav="1"]');
        const shifted = shiftMonth(year, month, 1);
        const disableNext = loading || isFutureMonth(shifted.year, shifted.month);
        // 버튼을 먼저 비활성화하면 초점이 본문으로 빠져 달력에서 Escape를 받을 수 없어요.
        if (
            isCalendarInteractionActive(widget) &&
            ((loading && document.activeElement === prev) || (disableNext && document.activeElement === next))
        ) {
            widget.focus({ preventScroll: true });
        }
        if (prev) prev.disabled = loading;
        if (next) next.disabled = disableNext;
    }

    function renderBlankCalendarDays(daysEl, month, status = "조회 중") {
        if (!daysEl || !month) return;
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < month.firstWeekday; i++) {
            const empty = document.createElement("span");
            empty.className = "bcmb-day";
            empty.setAttribute("aria-hidden", "true");
            fragment.appendChild(empty);
        }
        for (let day = 1; day <= month.daysInMonth; day++) {
            const item = document.createElement("span");
            item.className = "bcmb-day";
            item.textContent = String(day);
            item.setAttribute("data-date-key", formatDateKey({ year: month.year, month: month.month, day }));
            item.setAttribute("aria-label", `${month.month}월 ${day}일 ${status}`);
            fragment.appendChild(item);
        }
        daysEl.replaceChildren(fragment);
    }

    function getCalendarDayInfo(month, key) {
        const starts = Array.isArray(month.startsByDate?.[key])
            ? [...month.startsByDate[key]].sort(
                  (a, b) =>
                      Number(a.startMs || 0) - Number(b.startMs || 0) || String(a.time).localeCompare(String(b.time))
              )
            : [];
        const seconds = Math.round(
            Number(month.dailySeconds?.[key]) ||
                Number(month.broadcastSecondsByDate?.[key]) ||
                starts.reduce((sum, start) => sum + Math.max(0, Number(start.duration) || 0), 0)
        );

        return {
            hasBroadcast: starts.length > 0 || seconds > 0,
            seconds,
            starts,
        };
    }

    function buildCalendarRenderKey(month) {
        const coverageKey = Object.entries(month.broadcastSecondsByDate || {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, seconds]) => `${key}:${Math.round(Number(seconds) || 0)}`)
            .join("|");
        const dailyKey = Object.entries(month.dailySeconds || {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, seconds]) => `${key}:${Math.round(Number(seconds) || 0)}`)
            .join("|");
        const startKey = Object.entries(month.startsByDate || {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, starts]) => {
                const rows = Array.isArray(starts) ? starts : [];
                return `${key}:${rows
                    .map((start) =>
                        [
                            start.startMs || 0,
                            start.endMs || 0,
                            Math.round(Number(start.duration) || 0),
                            start.exact ? 1 : 0,
                            (start.videoNos || []).join(","),
                        ].join("/")
                    )
                    .join(";")}`;
            })
            .join("|");
        const watchKey = buildCalendarWatchRenderKey(month);

        return [
            currentChannelId || "",
            month.year,
            month.month,
            month.today,
            month.pagesLoaded || 0,
            month.partial ? 1 : 0,
            month.broadcastDayCount || 0,
            watchKey,
            dailyKey,
            coverageKey,
            startKey,
        ].join("::");
    }

    function buildCalendarWatchRenderKey(month) {
        if (!isWatchDisplayEnabled()) return "off";
        if (
            month?.__bcmbWatchKeyVersion === watchHistoryVersion &&
            month?.__bcmbWatchKeyChannelId === currentChannelId &&
            typeof month?.__bcmbWatchKey === "string"
        ) {
            return month.__bcmbWatchKey;
        }
        const totalWatchKey = Math.round(getChannelWatchSeconds(currentChannelId));
        const startWatchKey = Object.entries(month?.startsByDate || {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, starts]) => {
                const rows = Array.isArray(starts) ? [...starts] : [];
                rows.sort((a, b) => Number(a.startMs || 0) - Number(b.startMs || 0));
                return `${key}:${rows
                    .map((start) => {
                        const watchInfo = getStartWatchInfo(currentChannelId, start);
                        return `${start.startMs || 0}/${formatWatchInfo(watchInfo)}`;
                    })
                    .join(";")}`;
            })
            .join("|");
        const key = `${totalWatchKey}|${startWatchKey}`;
        if (month) {
            month.__bcmbWatchKeyVersion = watchHistoryVersion;
            month.__bcmbWatchKeyChannelId = currentChannelId;
            month.__bcmbWatchKey = key;
        }
        return key;
    }

    function renderCalendar(widget, month, { force = false } = {}) {
        if (!isCalendarEnabled()) return;
        if (!widget || !month) return;
        ensureWatchHistoryLoaded();

        const calendar = widget.querySelector(".bcmb-calendar");
        const monthEl = widget.querySelector(".bcmb-calendar-month");
        const countEl = widget.querySelector(".bcmb-calendar-count");
        const weekdaysEl = widget.querySelector(".bcmb-weekdays");
        const daysEl = widget.querySelector(".bcmb-days");
        const footEl = widget.querySelector(".bcmb-calendar-foot");
        if (!monthEl || !countEl || !weekdaysEl || !daysEl || !footEl) return;
        if (calendar) calendar.setAttribute("data-loading", "0");
        const limitEl = widget.querySelector(".bcmb-calendar-limit");
        if (limitEl) limitEl.hidden = !month.partial;

        const renderKey = buildCalendarRenderKey(month);
        if (!force && widget.dataset.calendarRenderKey === renderKey) {
            delete widget.dataset.watchHistoryDirty;
            updateCalendarNav(widget, month.year, month.month);
            return;
        }
        widget.dataset.calendarRenderKey = renderKey;
        delete widget.dataset.watchHistoryDirty;
        updateWidgetMonthSummary(widget, month);

        monthEl.textContent = `${month.year}.${String(month.month).padStart(2, "0")}`;
        countEl.textContent = formatMonthBroadcastTotal(month);
        updateCalendarNav(widget, month.year, month.month);

        if (!weekdaysEl.children.length) {
            const weekdayFragment = document.createDocumentFragment();
            for (const label of WEEKDAY_LABELS) {
                const item = document.createElement("span");
                item.className = "bcmb-weekday";
                item.textContent = label;
                weekdayFragment.appendChild(item);
            }
            weekdaysEl.appendChild(weekdayFragment);
        }

        const fragment = document.createDocumentFragment();
        for (let i = 0; i < month.firstWeekday; i++) {
            const empty = document.createElement("span");
            empty.className = "bcmb-day";
            empty.setAttribute("aria-hidden", "true");
            fragment.appendChild(empty);
        }

        for (let day = 1; day <= month.daysInMonth; day++) {
            const parts = { year: month.year, month: month.month, day };
            const key = formatDateKey(parts);
            const dayInfo = getCalendarDayInfo(month, key);
            const { hasBroadcast, seconds, starts } = dayInfo;
            const item = document.createElement("span");
            item.className = "bcmb-day";
            item.textContent = String(day);
            item.setAttribute("data-date-key", key);

            if (month.today > 0 && day === month.today) item.setAttribute("data-today", "1");
            if (month.today > 0 && day > month.today) item.setAttribute("data-future", "1");

            if (hasBroadcast) {
                const hasWatchedStart =
                    isWatchDisplayEnabled() &&
                    starts.some((start) => {
                        const watchInfo = getStartWatchInfo(currentChannelId, start);
                        return watchInfo && watchInfo.seconds > 0;
                    });
                item.setAttribute("data-has-broadcast", "1");
                item.setAttribute("data-live", "1");
                item.setAttribute("data-level", getCalendarLevel(seconds));
                if (hasWatchedStart) item.setAttribute("data-watch", "1");
                if (starts.length) {
                    item.tabIndex = 0;
                    const primaryVideoNo = getStartPrimaryVideoNo(starts[0]);
                    if (primaryVideoNo) {
                        item.setAttribute("data-video-no", String(primaryVideoNo));
                        item.setAttribute("role", "link");
                    }
                    const tip = document.createElement("span");
                    tip.className = "bcmb-day-tip";
                    tip.appendChild(buildDayTipContent(month, day, starts));
                    item.appendChild(tip);
                    item.setAttribute(
                        "aria-label",
                        `${month.month}월 ${day}일 ${buildDayAriaLabel(starts)}${primaryVideoNo ? ", 클릭하면 다시보기로 이동" : ""}`
                    );
                } else {
                    const continuedText = `이전 날짜에서 이어진 방송 ${formatDuration(seconds)}`;
                    item.title = continuedText;
                    item.setAttribute("aria-label", `${month.month}월 ${day}일 ${continuedText}`);
                }
            } else {
                item.setAttribute(
                    "aria-label",
                    `${month.month}월 ${day}일 ${month.partial ? "방송 여부 미확인" : "방송 없음"}`
                );
            }
            fragment.appendChild(item);
        }

        daysEl.replaceChildren(fragment);
        renderCalendarFoot(footEl, month);
    }

    let footMeasureContext;

    function getFootMeasureContext() {
        if (footMeasureContext === undefined) {
            footMeasureContext = document.createElement("canvas").getContext("2d") || null;
        }
        return footMeasureContext;
    }

    function fitCalendarFootNoteFont(noteEl, totalEl) {
        const context = getFootMeasureContext();
        if (!context) return;
        const family = getComputedStyle(noteEl).fontFamily || "sans-serif";
        context.font = `900 ${CALENDAR_FOOT_NOTE_MAX_FONT_PX}px ${family}`;
        const availableWidth =
            CALENDAR_FOOT_INNER_WIDTH_PX - CALENDAR_FOOT_GAP_PX - context.measureText(totalEl.textContent).width - 1;
        let size = CALENDAR_FOOT_NOTE_MAX_FONT_PX;
        while (size > CALENDAR_FOOT_NOTE_MIN_FONT_PX) {
            context.font = `800 ${size}px ${family}`;
            if (context.measureText(noteEl.textContent).width <= availableWidth) break;
            size = Math.max(CALENDAR_FOOT_NOTE_MIN_FONT_PX, size - 0.5);
        }
        if (size < CALENDAR_FOOT_NOTE_MAX_FONT_PX) noteEl.style.fontSize = `${size}px`;
    }

    function renderCalendarFoot(footEl, month) {
        const noteEl = document.createElement("span");
        noteEl.className = "bcmb-calendar-foot-note";
        noteEl.textContent = `월평균 ${formatDuration(getMonthCalendarAverageSeconds(month))}${month.partial ? "+" : ""}/일`;
        if (month.partial) noteEl.title = "조회 상한으로 일부 방송 기록만 반영됨";

        const watchSeconds = isWatchDisplayEnabled() ? getChannelWatchSeconds(currentChannelId) : 0;
        if (watchSeconds <= 0) {
            footEl.replaceChildren(noteEl);
            return;
        }

        const totalEl = document.createElement("span");
        totalEl.className = "bcmb-calendar-watch-total";
        totalEl.textContent = `내 시청 시간 ${formatDuration(watchSeconds)}`;

        footEl.replaceChildren(noteEl, totalEl);
        fitCalendarFootNoteFont(noteEl, totalEl);
    }

    function getStartPrimaryVideoNo(start) {
        const videoNos = Array.isArray(start?.videoNos) ? start.videoNos.filter(Boolean) : [];
        if (!videoNos.length) return null;
        // 17시간 분할 VOD는 videoNo가 작은 쪽이 방송 앞부분 세그먼트다.
        const numeric = videoNos.map(Number);
        if (numeric.every((value) => Number.isFinite(value))) {
            return videoNos[numeric.indexOf(Math.min(...numeric))];
        }
        return videoNos[0];
    }

    function getVideoUrl(videoNo) {
        return `/video/${encodeURIComponent(videoNo)}`;
    }

    function openDayVideo(videoNo, newTab) {
        if (!videoNo) return;
        if (newTab) window.open(getVideoUrl(videoNo), "_blank", "noopener");
        else window.location.assign(getVideoUrl(videoNo));
    }

    function buildDayTipContent(month, day, starts) {
        const fragment = document.createDocumentFragment();
        const title = document.createElement("span");
        title.className = "bcmb-day-tip-title";
        title.textContent = `${month.month}월 ${day}일 방송`;
        fragment.appendChild(title);

        for (const start of starts) {
            const videoNo = getStartPrimaryVideoNo(start);
            const item = document.createElement(videoNo ? "a" : "span");
            item.className = "bcmb-day-tip-item";
            if (videoNo) item.setAttribute("href", getVideoUrl(videoNo));

            const startText = `${start.time}${start.exact ? "" : " 추정"}`;
            const endText = start.endMs
                ? `${formatKstClock(start.endMs)}${formatKstMonthDay(start.endMs) !== `${month.month}/${day}` ? ` (${formatKstMonthDay(start.endMs)})` : ""}`
                : "종료 미상";
            const durationText = formatDuration(start.duration);
            const broadcastText = `${startText} - ${endText} · ${durationText}`;

            appendTipRow(item, "방송", broadcastText, "broadcast");
            if (isWatchDisplayEnabled()) {
                const watchInfo = getStartWatchInfo(currentChannelId, start);
                if (watchInfo?.seconds > 0) appendTipRow(item, "내 시청", formatWatchInfo(watchInfo), "watch");
            }
            fragment.appendChild(item);
        }

        return fragment;
    }

    function appendTipRow(parent, label, value, type = "") {
        const row = document.createElement("span");
        row.className = `bcmb-day-tip-row${type ? ` bcmb-day-tip-row-${type}` : ""}`;
        if (type) row.setAttribute("data-tip-row", type);

        const labelEl = document.createElement("span");
        labelEl.className = "bcmb-day-tip-label";
        labelEl.textContent = label;

        const valueEl = document.createElement("span");
        valueEl.className = "bcmb-day-tip-value";
        valueEl.textContent = value;

        row.append(labelEl, valueEl);
        parent.appendChild(row);
    }

    function buildDayAriaLabel(starts) {
        return starts
            .map((start) => {
                const endText = start.endMs ? formatKstClock(start.endMs) : "알 수 없음";
                const base = `${start.time} 시작, ${endText} 종료, ${formatDuration(start.duration)} 진행`;
                if (!isWatchDisplayEnabled()) return base;
                const watchInfo = getStartWatchInfo(currentChannelId, start);
                if (!(watchInfo?.seconds > 0)) return base;
                return `${base}, 내 시청 ${formatWatchInfo(watchInfo)}`;
            })
            .join(", ");
    }

    function formatDuration(seconds) {
        const totalMinutes = Math.max(0, Math.round(Number(seconds) / 60));
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;

        if (hours <= 0) return `${minutes}분`;
        if (minutes <= 0) return `${hours}시간`;
        return `${hours}시간 ${minutes}분`;
    }

    function getCalendarLevel(seconds) {
        const level = Math.floor(Math.max(0, Number(seconds) || 0) / (CALENDAR_LEVEL_HOURS * 60 * 60)) + 1;
        return String(Math.min(CALENDAR_LEVELS.length, level));
    }

    function isOurNode(node) {
        if (!node || node.nodeType !== 1) return false;
        if (node.id === WIDGET_ID || node.id === STYLE_ID) return true;
        if (typeof node.closest === "function") {
            return Boolean(node.closest(`#${WIDGET_ID}`));
        }
        return false;
    }

    function isOurMutation(mutation) {
        if (isOurNode(mutation.target)) return true;
        const added = mutation.addedNodes ? Array.from(mutation.addedNodes) : [];
        const removed = mutation.removedNodes ? Array.from(mutation.removedNodes) : [];
        if (!added.length && !removed.length) {
            return mutation.type === "attributes" && mutation.attributeName === HOST_ATTR;
        }
        return [...added, ...removed].every((node) => isOurNode(node) || node.nodeType !== 1);
    }

    function hasActiveWidgetForCurrentRoute() {
        return Boolean(
            currentChannelId && currentChannelId === getChannelIdFromUrl() && document.getElementById(WIDGET_ID)
        );
    }

    function mutationShouldSchedule(mutation, activeWidget = hasActiveWidgetForCurrentRoute()) {
        if (isOurMutation(mutation)) return false;

        if (activeWidget && mutation.type === "attributes") {
            return mutation.target === document.body || mutation.target === document.documentElement;
        }

        return true;
    }

    function runScheduledMount() {
        if (!isFeatureEnabled()) {
            removeWidgetIfMounted();
            return;
        }
        if (!isChannelRoute()) {
            removeWidgetIfMounted();
            return;
        }
        mountWidget();
    }

    function schedule() {
        if (!isFeatureEnabled()) {
            removeWidgetIfMounted();
            return;
        }
        if (!isChannelRoute()) {
            removeWidgetIfMounted();
            return;
        }
        scheduleThrottledMount();
    }

    function startObserver() {
        if (observer) return;
        observer = createMutationObserverSync({
            feature: "방송 시간 통계",
            target: () => document.body || document.documentElement,
            options: {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ["class", "style", "hidden", HOST_ATTR],
            },
            onMutations: () => {
                const channelRoute = isChannelRoute();
                if (location.href !== lastUrl) {
                    lastUrl = location.href;
                    if (channelRoute) removeWidget();
                    else removeWidgetIfMounted();
                }
            },
            shouldSchedule: (mutations) => {
                if (!isFeatureEnabled() || !isChannelRoute()) return false;
                const activeWidget = hasActiveWidgetForCurrentRoute();
                return mutations.some((mutation) => mutationShouldSchedule(mutation, activeWidget));
            },
            schedule,
        });
    }

    function stopObserver() {
        if (!observer) return;
        observer.disconnectAll?.();
        observer.disconnect();
        observer = null;
    }

    function installRouteListeners() {
        if (routeListenersInstalled) return;
        routeListenersInstalled = true;
        removePageChangeDetection = startPageChangeDetection(() => {
            ensureWatchHistoryLoaded();
            schedule();
        });
        removeWatchHistoryResume = watchHistoryStorage.onResume(handleWatchHistoryResume);
        window.addEventListener("resize", schedule, true);
    }

    function uninstallRouteListeners() {
        if (!routeListenersInstalled) return;
        routeListenersInstalled = false;
        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }
        window.removeEventListener("resize", schedule, true);
        removeWatchHistoryResume?.();
        removeWatchHistoryResume = null;
    }

    function handleWatchHistoryStorageChange(changes, areaName) {
        if (!isWatchDisplayEnabled()) return;
        if (areaName !== "local" || !watchHistoryStorage.changed(changes)) return;
        if (!syncWatchHistoryChannel()) return;
        if (watchHistoryStorage.signal(changes)) return refreshWatchHistory({ deferWhenVisible: true, changes });
        if (changes[watchHistoryStorage.key]) {
            const base = changes[watchHistoryStorage.key].newValue;
            if (base?.recentRequired) refreshWatchHistory({ deferWhenVisible: true });
            else scheduleWatchHistoryStorageChange(base);
            return;
        }
        // 최근 값은 원본 이후의 모든 변경 행을 포함한다. 대기 중인 전체 교체를 놓치지 않는다.
        if (pendingWatchHistory && !pendingWatchHistory.partial) {
            const next = watchHistoryStorage.update(pendingWatchHistory.raw, changes);
            if (next) return scheduleWatchHistoryStorageChange(next);
        } else if (watchHistoryLoaded) {
            const recent = watchHistoryStorage.recentChange(
                pendingWatchHistory?.raw.updatedAt ?? watchHistoryUpdatedAt,
                changes
            );
            if (recent) {
                // 연속 알림을 모으는 동안 앞서 밀려난 행의 제거 표시도 유지한다.
                if (pendingWatchHistory) recent.entries = { ...pendingWatchHistory.raw.entries, ...recent.entries };
                return scheduleWatchHistoryStorageChange(recent, true);
            }
        }
        refreshWatchHistory({ deferWhenVisible: true });
    }

    function installStorageListener() {
        if (removeStorageChangeListener) return;
        removeStorageChangeListener = startStorageChangeListener(handleWatchHistoryStorageChange, "local");
    }

    function uninstallStorageListener() {
        if (!removeStorageChangeListener) return;
        removeStorageChangeListener();
        removeStorageChangeListener = null;
    }

    function clearRuntimeTimers() {
        clearHostRetryTimer();
        if (watchHistoryRerenderTimer) {
            window.clearTimeout(watchHistoryRerenderTimer);
            watchHistoryRerenderTimer = 0;
        }
        if (watchHistoryNormalizeTimer) {
            window.clearTimeout(watchHistoryNormalizeTimer);
            watchHistoryNormalizeTimer = 0;
        }
        pendingWatchHistory = null;
    }

    function installRuntime({ rerenderWatchHistory = false } = {}) {
        if (runtimeInstalled) return;
        runtimeInstalled = true;
        installRouteListeners();
        installStorageListener();
        startObserver();
        refreshWatchHistory({ rerender: rerenderWatchHistory });
        schedule();
    }

    function teardownRuntime() {
        runtimeInstalled = false;
        abortAllControllers();
        clearRuntimeTimers();
        stopObserver();
        uninstallRouteListeners();
        uninstallCalendarCloseListener();
        uninstallStorageListener();
        removeWidgetIfMounted();
    }

    function applyOptions(options) {
        const prev = featureOptions;
        featureOptions = options;
        // Changes are ignored while the display is off, so a notification still waiting from before is no longer
        // known to be the newest state; the read when the display turns back on replaces it.
        if (isWatchDisplayEnabled(prev) && !isWatchDisplayEnabled()) discardWatchHistory();
        if (
            prev.monthlyBroadcastTimeWindowDays !== options.monthlyBroadcastTimeWindowDays ||
            prev.monthlyBroadcastTimeMaxPages !== options.monthlyBroadcastTimeMaxPages ||
            prev.monthlyBroadcastTimeMaxCalendarPages !== options.monthlyBroadcastTimeMaxCalendarPages ||
            prev.monthlyBroadcastTimeCalendarEnabled !== options.monthlyBroadcastTimeCalendarEnabled
        ) {
            channelStatsCache.clear();
            channelMonthCache.clear();
            repository.clearPages();
            loadingTokens.clear();
            calendarLoadingTokens.clear();
            abortAllControllers();
            removeWidgetIfMounted();
        }

        if (!isFeatureEnabled()) {
            teardownRuntime();
            return;
        }

        // 꺼져 있는 동안의 storage 변경은 무시되므로, 켜질 때 시청 기록을 새로 읽는다.
        // 기능·달력·내 시청 중 어느 옵션으로 꺼졌든 표시가 다시 켜지는 전환이면 같은 기준이에요.
        // 위젯이 옛 값으로 먼저 그려질 수 있으므로 읽은 뒤 다시 그려요.
        const watchDisplayTurnedOn = !isWatchDisplayEnabled(prev) && isWatchDisplayEnabled();
        const wasInstalled = runtimeInstalled;
        installRuntime({ rerenderWatchHistory: watchDisplayTurnedOn });
        if (wasInstalled && watchDisplayTurnedOn) refreshWatchHistory({ rerender: true });

        if (!isChannelRoute()) {
            removeWidgetIfMounted();
            return;
        }

        const widget = document.getElementById(WIDGET_ID);
        if (widget) {
            widget.setAttribute("data-calendar-disabled", isCalendarEnabled() ? "0" : "1");
            if (!isCalendarEnabled()) setCalendarOpen(widget, false);
        }
        schedule();
    }

    bindFeatureOptions(applyOptions);

    onReady(() => {
        if (isFeatureEnabled()) installRuntime();
    });
})();
