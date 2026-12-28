/**
 * features/videoSearch.js — 채널 다시보기(/videos) 탭에 제목·댓글 검색 바를 주입한다.
 *
 * 동작 위치: https://chzzk.naver.com/<channelId>/videos 경로의 영상 그리드
 * 하는 일: 설정한 페이지 범위의 채널 영상을 인덱싱해 제목/댓글 텍스트로 필터링한다.
 *   기존 그리드 카드를 템플릿으로 복제해 검색 결과 카드를 만들고, 원본 카드는 숨긴다.
 *   댓글 검색은 입력 대기 후 영상별 인기 댓글을 묶음 단위로 조회하고, 일치 결과를 표시한다.
 *   MutationObserver와 라우트 변경 감지로 SPA 네비게이션에도 검색 바를 재마운트한다.
 * 의존: CheeseSpannerSettings, CheeseSpanner.utils, CheeseSpanner.videoSearchModel/videoSearchRepository
 * 옵션 키: videoSearchEnabled, videoSearchCommentEnabled, videoSearchMaxPages,
 *   videoSearchRenderBatchSize, videoSearchCommentDelayMs, videoSearchCommentMaxVideos,
 *   videoSearchCommentMaxPagesPerVideo
 * DOM 마커: #cheese-spanner-video-search-bar, data-bcvs-grid, data-bcvs-card, data-bcvs-hide,
 *   data-bcvs-injected, data-bcvs-load-more, data-bcvs-comment-icon, data-bcvs-comment-tooltip,
 *   data-bcvs-comment-video-no
 * 구조:
 *   - 옵션/상태 변수 선언, CheeseSpanner.utils 구조분해 (파일 상단)
 *   - videoSearch/model.js: 영상·댓글 정규화, 검색 일치와 시청 진행률 계산.
 *   - videoSearch/repository.js: 채널 인덱스·캐시·요청 취소·댓글 검색. 런타임은 변경 콜백으로 렌더링.
 *   - 카드 템플릿 캡처/적용: captureTemplate, buildInjectedCard, applyPlaybackProgress
 *   - 검색 바 UI: buildBar, findFilterPillGroup, syncBarWithHostUi
 *   - 필터 적용/렌더: applyFilter, buildLoadMoreControl, updateStatus
 *   - 댓글 히트 아이콘/툴팁: attachCommentMatch, showCommentTooltip, alignCommentIconsToTagRows
 *   - 마운트 수명주기: ensureBarMounted, removeBar, startObserver, installRuntime, applyOptions
 */
(() => {
    const BAR_ID = "cheese-spanner-video-search-bar";
    const STYLE_ID = "cheese-spanner-video-search-style";
    const GRID_MARK_ATTR = "data-bcvs-grid";
    const CARD_MARK_ATTR = "data-bcvs-card";
    const HIDE_ATTR = "data-bcvs-hide";
    const INJECTED_ATTR = "data-bcvs-injected";
    const LOAD_MORE_ATTR = "data-bcvs-load-more";
    const COMMENT_ICON_ATTR = "data-bcvs-comment-icon";
    const COMMENT_TOOLTIP_ATTR = "data-bcvs-comment-tooltip";
    const COMMENT_VIDEO_ATTR = "data-bcvs-comment-video-no";

    const INDEX_APPLY_INTERVAL_MS = 260;

    const loadingReasons = new Set();
    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let currentChannelId = null;
    let currentList = { sortType: "LATEST", videoType: "" };
    let currentQuery = "";
    let observer = null;
    let themeObserver = null;
    let lastUrl = location.href;

    let currentGrid = null;
    const hiddenPaginations = new Set();
    let cardTemplate = null;
    const resultBindings = new WeakMap();
    let loadMoreControl = null;
    let searchControl = null;
    let visibleMatchLimit = featureOptions.videoSearchRenderBatchSize;
    let commentTooltip = null;
    let commentTooltipHideTimer = 0;
    let activeCommentTooltipIcon = null;
    let commentTooltipOpenedAt = 0;
    let lastIndexApplyAt = 0;
    let lastCommentApplyAt = 0;
    let commentApplyTimer = 0;
    let checkedCommentVideos = 0;
    let commentResultsDirty = false;
    let commentProgressMatchCount;
    let completedCommentSearchEntry = null;
    let commentAlignFrame = 0;

    let runtimeInstalled = false;
    let routeListenersInstalled = false;
    let removePageChangeDetection = null;
    let commentTooltipListenersInstalled = false;
    let filterPillGroupCache = null;
    const {
        bindFeatureOptions,
        createMutationObserverSync,
        createThrottledDomSync,
        fetchChzzkCommentPage,
        fetchJson,
        normSpace,
        normalizeCompact: normalize,
        onReady,
        setLoadingReason,
        startPageChangeDetection,
    } = CheeseSpanner.utils;
    const { filterVideosByNormalizedQuery, hasCommentMatchNorm, getCommentMatchTexts, getWatchProgressRatio } =
        CheeseSpanner.videoSearchModel;
    const repository = CheeseSpanner.videoSearchRepository.createRepository({
        fetchJson,
        channelPages: CheeseSpanner.utils.channelVideoPages,
        fetchChzzkCommentPage,
        onLoading: setLoading,
        onIndexStart: () => {
            lastIndexApplyAt = 0;
            commentProgressMatchCount = undefined;
        },
        onIndexProgress: applyFilterDuringIndex,
        onIndexSettled: refreshResults,
        onCommentProgress: scheduleCommentSearchFilterApply,
    });
    const { shouldStartIndexBuild } = repository;
    function syncSearchContext() {
        repository.setContext(currentChannelId, currentQuery, featureOptions, currentList);
    }
    function resetCommentSearchView() {
        if (commentApplyTimer) {
            window.clearTimeout(commentApplyTimer);
            commentApplyTimer = 0;
        }
        commentResultsDirty = false;
        commentProgressMatchCount = undefined;
        completedCommentSearchEntry = null;
    }
    const scheduleThrottledMount = createThrottledDomSync(runScheduledMount, 160, "영상 검색");

    function isFeatureEnabled() {
        return featureOptions.videoSearchEnabled;
    }

    function isCommentSearchEnabled() {
        return isFeatureEnabled() && featureOptions.videoSearchCommentEnabled;
    }

    function getRenderBatchSize() {
        return featureOptions.videoSearchRenderBatchSize;
    }

    // A query of only spaces is not a search: fetching already stops for it, so the original list must stay.
    function hasActiveQuery() {
        return Boolean(normalize(currentQuery));
    }

    // Cached comments only count while comment search is on, even if they were fetched earlier.
    function findMatches(entry, normalizedQuery) {
        return filterVideosByNormalizedQuery(entry.videos, normalizedQuery, {
            includeComments: isCommentSearchEnabled(),
        });
    }

    function isVideosTab() {
        return /^\/[^/]+\/videos\/?($|\?)/.test(location.pathname);
    }

    function hasMountedSearch() {
        return Boolean(
            document.getElementById(BAR_ID) ||
            currentGrid ||
            currentChannelId ||
            document.querySelector(
                `[${GRID_MARK_ATTR}="1"],[${CARD_MARK_ATTR}="1"],[${HIDE_ATTR}="1"],[${INJECTED_ATTR}="1"],[${LOAD_MORE_ATTR}="1"],[${COMMENT_ICON_ATTR}="1"]`
            )
        );
    }

    function removeBarIfMounted() {
        if (hasMountedSearch()) removeBar();
    }

    function getChannelIdFromUrl() {
        const m = location.pathname.match(/^\/([^/]+)\/videos/);
        return m ? m[1] : null;
    }

    function selectedVideoList() {
        const params = new URLSearchParams(location.search);
        const tabs = document.querySelectorAll('#videos-PANEL [role="tab"][aria-selected="true"]');
        let videoType = params.get("videoType");
        let sortType = params.get("sortType");
        for (const tab of tabs) {
            if (["REPLAY", "UPLOAD", ""].includes(tab.id)) videoType = tab.id;
            if (["LATEST", "POPULAR"].includes(tab.id)) sortType = tab.id;
        }
        return {
            videoType: ["REPLAY", "UPLOAD"].includes(videoType) ? videoType : "",
            sortType: sortType === "POPULAR" ? "POPULAR" : "LATEST",
        };
    }

    function injectStyleOnce() {
        CheeseSpanner.utils.ensureUiTheme?.();
        CheeseSpanner.utils.injectStyleOnce(
            STYLE_ID,
            `
#${BAR_ID}{
  /* 공통 테마(shared/uiTheme.js)의 --bct-* 변수만 가리킨다. 원본 필터 칩 옆에서는 syncBarWithHostUi가
     비선택 칩의 크기·모서리·색을 덮어써 원본과 맞추고, 글꼴은 확장 Pretendard를 쓴다. */
  --bcvs-accent:var(--bct-brand-text);
  --bcvs-bg:var(--bct-surface-base);
  --bcvs-border:var(--bct-border);
  --bcvs-border-strong:var(--bct-border-strong);
  --bcvs-text:var(--bct-text-muted);
  --bcvs-text-strong:var(--bct-text);
  --bcvs-hover:var(--bct-hover);
  --bcvs-focus:var(--bct-focus-ring);
  --bcvs-font-size:13px;
  --bcvs-font-weight:400;
  --bcvs-line-height:16px;
  --bcvs-height:28px;
  --bcvs-radius:var(--bct-radius-full);

  position:relative;
  display:inline-flex;
  align-items:center;
  gap:6px;
  margin:0;
  padding:0;
  background:transparent;
  border:0;
  color:var(--bcvs-text);
  font-family:var(--bcvs-font-family,inherit);
  font-size:var(--bcvs-font-size);
  font-weight:var(--bcvs-font-weight);
  line-height:var(--bcvs-line-height);
  box-sizing:border-box;
  vertical-align:middle;
}
#${BAR_ID} .bcvs-input-wrap{
  position:relative;
  flex:0 0 auto;
  width:220px;
  display:flex;
  align-items:center;
  height:var(--bcvs-height);
  padding:0 10px;
  background-color:var(--bcvs-bg);
  border:1px solid var(--bcvs-border);
  border-radius:var(--bcvs-radius);
  transition:border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease;
  box-sizing:border-box;
}
#${BAR_ID}[data-mode="inline"]{align-self:center;margin-left:6px;}
#${BAR_ID}[data-mode="block"]{display:flex;width:100%;margin:16px 0 20px;font-size:14px;}
#${BAR_ID}[data-mode="block"] .bcvs-input-wrap{flex:1 1 auto;width:auto;height:36px;padding:0 12px;border-radius:var(--bct-radius-md);}
#${BAR_ID} .bcvs-input-wrap:hover{border-color:var(--bcvs-border-strong);background-image:linear-gradient(var(--bcvs-hover),var(--bcvs-hover));}
#${BAR_ID} .bcvs-input-wrap:focus-within{
  border-color:var(--bcvs-focus);
  box-shadow:0 0 0 1px var(--bcvs-focus);
  color:var(--bcvs-text-strong);
}
#${BAR_ID} .bcvs-icon{width:16px;height:16px;flex:0 0 auto;opacity:0.75;margin-right:4px;color:currentColor;}
#${BAR_ID}[data-mode="block"] .bcvs-icon{margin-right:8px;}
#${BAR_ID} .bcvs-input-wrap:focus-within .bcvs-icon{opacity:1;}
#${BAR_ID} input[type="search"]{
  flex:1 1 auto;min-width:0;height:100%;padding:0;margin:0;
  border:0;background:transparent;color:var(--bcvs-text-strong);font:inherit;outline:none;
  -webkit-appearance:none;appearance:none;
}
#${BAR_ID} input[type="search"]::-webkit-search-cancel-button{display:none;}
#${BAR_ID} input[type="search"]::placeholder{color:var(--bcvs-text);}
#${BAR_ID} .bcvs-clear{
  display:none;flex:0 0 auto;width:24px;height:24px;margin-left:6px;
  border:0;background:transparent;color:var(--bcvs-text);
  cursor:pointer;padding:0;border-radius:50%;
  align-items:center;justify-content:center;
}
#${BAR_ID} .bcvs-clear:hover{color:var(--bcvs-text-strong);background:var(--bcvs-hover);}
#${BAR_ID}[data-has-query="1"] .bcvs-clear{display:inline-flex;}
#${BAR_ID} .bcvs-clear:focus-visible{outline:2px solid var(--bcvs-focus);outline-offset:2px;}
#${BAR_ID} .bcvs-status{font-variant-numeric:tabular-nums;}
#${BAR_ID} .bcvs-meter{
  display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;
  color:var(--bct-text-muted);white-space:nowrap;
  min-height:var(--bcvs-height);
}
#${BAR_ID} .bcvs-spinner{
  width:12px;height:12px;border-radius:50%;
  border:2px solid var(--bct-border-alpha);
  border-top-color:var(--bcvs-accent);
  animation:bcvs-spin 0.8s linear infinite;flex:0 0 auto;
  visibility:hidden;
}
#${BAR_ID}[data-loading="1"] .bcvs-spinner{visibility:visible;}
@media (max-width:720px){
  :has(> #${BAR_ID}[data-mode="inline"]){flex-wrap:wrap;}
  #${BAR_ID}[data-mode="inline"]{flex-basis:100%;margin-inline-start:0;}
  #${BAR_ID}[data-mode]{display:grid;grid-template-columns:minmax(0,220px);gap:4px;}
  #${BAR_ID}[data-mode] .bcvs-input-wrap{width:100%;min-width:0;}
  #${BAR_ID} .bcvs-meter{min-height:0;white-space:normal;overflow-wrap:anywhere;}
  #${BAR_ID}[data-loading="0"] .bcvs-spinner{display:none;}
  #${BAR_ID} .bcvs-meter:has(.bcvs-status:empty){display:none;}
}
@keyframes bcvs-spin{to{transform:rotate(360deg);}}
@media (prefers-reduced-motion:reduce){#${BAR_ID} .bcvs-spinner{animation:none;}}
[${HIDE_ATTR}="1"]{display:none !important;}
[${LOAD_MORE_ATTR}]{
  display:flex;
  align-items:center;
  justify-content:center;
  min-height:72px;
}
[${LOAD_MORE_ATTR}] button{
  height:36px;
  padding:0 16px;
  border:1px solid var(--bct-border);
  border-radius:var(--bct-radius-md);
  background-color:var(--bct-surface-base);
  color:var(--bct-text-body);
  font:inherit;
  cursor:pointer;
}
[${LOAD_MORE_ATTR}] button:hover{
  border-color:var(--bct-border-strong);
  background-image:linear-gradient(var(--bct-hover),var(--bct-hover));
  color:var(--bct-text);
}
[${LOAD_MORE_ATTR}] button:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:2px;
}
.bcvs-comment-card,
.bcvs-comment-host{
  position:relative !important;
  align-self:start !important;
}
.bcvs-result-tags{display:flex;flex-wrap:wrap;gap:4px 8px;}
.bcvs-comment-hit{
  display:inline-flex !important;
  align-items:center;
  justify-content:center;
  position:absolute !important;
  left:auto !important;
  top:auto !important;
  right:6px !important;
  bottom:0 !important;
  width:30px !important;
  height:30px !important;
  min-width:30px !important;
  min-height:30px !important;
  max-width:30px !important;
  max-height:30px !important;
  margin:0 !important;
  padding:0 !important;
  border:1px solid var(--bct-border-alpha);
  border-radius:50%;
  background:var(--bct-surface);
  color:var(--bct-text-muted);
  box-shadow:var(--bct-shadow);
  box-sizing:border-box;
  cursor:default;
  pointer-events:auto !important;
  user-select:none;
  font-size:0 !important;
  line-height:0 !important;
  transform:none !important;
  z-index:60;
}
.bcvs-comment-hit svg{
  display:block;
  width:19px;
  height:19px;
  flex:0 0 auto;
}
.bcvs-comment-hit:hover,
.bcvs-comment-hit:focus-visible,
.bcvs-comment-hit[data-active="1"]{
  border-color:var(--bct-brand-text);
  background:var(--bct-brand-weak);
  color:var(--bct-brand-text);
  outline:none;
}
.bcvs-comment-hit:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:2px;
}
.bcvs-comment-tooltip{
  display:none;
  position:fixed;
  left:0;
  top:0;
  width:max-content;
  box-sizing:border-box;
  max-width:min(460px, calc(100vw - 16px));
  padding:8px 10px;
  border:1px solid var(--bct-border);
  border-radius:var(--bct-radius-sm);
  background:var(--bct-surface);
  color:var(--bct-text);
  box-shadow:var(--bct-shadow);
  font-family:var(--bct-font);
  font-size:12px;
  font-weight:500;
  line-height:17px;
  white-space:normal;
  text-align:left;
  word-break:break-word;
  max-height:min(320px, calc(100vh - 16px));
  overflow-y:auto;
  z-index:var(--bct-z-toast);
  pointer-events:auto;
}
.bcvs-comment-tooltip ul{list-style:none;margin:0;padding:0}
.bcvs-comment-tooltip li + li{margin-top:6px;border-top:1px solid var(--bct-border);padding-top:6px}
.bcvs-comment-tooltip a{color:inherit;text-decoration:underline}
.bcvs-comment-tooltip-line{
  display:block;
  min-height:17px;
  margin:1px 0;
  padding:1px 4px;
  border:1px solid transparent;
  border-radius:var(--bct-radius-sm);
  white-space:pre-wrap;
  box-sizing:border-box;
}
/* 작은 브랜드 글자는 라이트의 옅은 브랜드 면 위에서 4.5:1에 못 미쳐, 일치 줄은 면과 테두리로 표시한다. */
.bcvs-comment-tooltip-line[data-hit="1"]{
  border-color:var(--bct-brand-text-base);
  background:var(--bct-brand-weak);
  color:var(--bct-text);
}
.bcvs-comment-tooltip[data-show="1"]{
  display:block;
}
@media (max-width: 520px){
  .bcvs-comment-tooltip{
    max-height:min(260px, calc(100vh - 16px));
  }
}
`
        );
    }

    function findCardLinks(root = document) {
        const links = [];
        for (const a of root.querySelectorAll('a[href*="/video/"]')) {
            if (getVideoNoFromHref(a.getAttribute("href"))) links.push(a);
        }
        return links;
    }

    function getVideoNoFromHref(href) {
        const m = (href || "").match(/^(?:https:\/\/chzzk\.naver\.com)?\/video\/([1-9]\d{0,14})\/?(?:[?#].*)?$/);
        return m ? m[1] : null;
    }

    function findGrid() {
        const scope = document.getElementById("videos-PANEL") || document.querySelector("main") || document;
        const links = findCardLinks(scope).filter((link) => !link.closest(`[${INJECTED_ATTR}]`));
        const firstCard = links[0]?.closest("li, article");
        if (
            firstCard &&
            scope.contains(firstCard) &&
            links.every((link) => link.closest("li, article")?.parentElement === firstCard.parentElement)
        )
            return firstCard.parentElement;
        if (links.length < 2) return null;

        const counts = new Map();
        for (const a of links) {
            let p = a.parentElement;
            let depth = 0;
            while (p && scope.contains(p) && depth < 8) {
                counts.set(p, (counts.get(p) || 0) + 1);
                p = p.parentElement;
                depth++;
            }
        }

        let bestParent = null;
        let bestCount = 0;
        for (const [el, count] of counts) {
            if (count <= bestCount) continue;
            if ((el.children?.length || 0) < 2) continue;
            bestParent = el;
            bestCount = count;
        }

        if (!bestParent) return null;

        let grid = bestParent;
        while (grid.parentElement && grid.children.length === 1) {
            grid = grid.parentElement;
        }
        return grid;
    }

    function buildIndex(channelId) {
        syncSearchContext();
        return repository.buildIndex(channelId);
    }

    function refreshResults() {
        const matchCount = applyFilter();
        updateStatus(matchCount);
    }

    function applyFilterDuringIndex() {
        const now = performance.now();
        if (now - lastIndexApplyAt < INDEX_APPLY_INTERVAL_MS) return updateStatus();

        lastIndexApplyAt = now;
        refreshResults();
    }

    function setLoading(on, reason = "index") {
        if (loadingReasons.has(reason) === on) return;
        if (on && reason === "comments") checkedCommentVideos = 0;
        setLoadingReason(loadingReasons, on, reason, () => {
            const bar = document.getElementById(BAR_ID);
            if (bar) bar.setAttribute("data-loading", loadingReasons.size ? "1" : "0");
            if (reason === "comments") updateStatus(commentProgressMatchCount);
        });
    }

    function stopActiveFetch() {
        syncSearchContext();
        resetCommentSearchView();
        repository.stopActiveFetch();
    }

    function getEntry() {
        return currentChannelId ? repository.getIndex(currentChannelId) : null;
    }

    function cancelCommentSearch() {
        syncSearchContext();
        resetCommentSearchView();
        repository.cancelCommentSearch();
    }

    function applyCommentSearchFilter() {
        if (commentApplyTimer) {
            window.clearTimeout(commentApplyTimer);
            commentApplyTimer = 0;
        }
        lastCommentApplyAt = performance.now();
        if (commentResultsDirty) {
            commentResultsDirty = false;
            return refreshResults();
        }
        updateStatus(commentProgressMatchCount);
    }

    function scheduleCommentSearchFilterApply({ force = false, checked, matchesChanged = false }) {
        checkedCommentVideos = checked;
        if (matchesChanged) {
            commentResultsDirty = true;
            commentProgressMatchCount = undefined;
        }
        if (force) {
            completedCommentSearchEntry = getEntry();
            applyCommentSearchFilter();
            return;
        }

        const now = performance.now();
        const remaining = INDEX_APPLY_INTERVAL_MS - (now - lastCommentApplyAt);
        if (remaining <= 0) {
            applyCommentSearchFilter();
            return;
        }
        if (commentApplyTimer) return;
        commentApplyTimer = window.setTimeout(applyCommentSearchFilter, remaining);
    }

    function scheduleCommentSearch() {
        syncSearchContext();
        resetCommentSearchView();
        repository.scheduleCommentSearch();
    }

    function updateStatus(matchCount) {
        const bar = document.getElementById(BAR_ID);
        if (!bar) return;
        const status = bar.querySelector(".bcvs-status");
        if (!status) return;
        const show = (text) => {
            if (status.textContent !== text) status.textContent = text;
        };
        const entry = getEntry();
        if (!currentGrid?.isConnected || !entry || (!entry.videos.length && !entry.error && !entry.limitReached)) {
            return show("");
        }
        const total = entry.videos.length;
        if (!hasActiveQuery()) {
            return show(
                entry.complete && !entry.limitReached && !shouldStartIndexBuild(entry) && total ? `${total}개` : ""
            );
        }
        if (entry.error && !total) return show(`오류: ${entry.error}`);
        const query = normalize(currentQuery);
        const count = matchCount ?? findMatches(entry, query).length;
        // 댓글 진행률만 바뀔 때는 본문을 다시 검색하지 않는다. 새 페이지와 검색 조건 변경은 항상 다시 센다.
        commentProgressMatchCount = count;
        // A failed, cut-off or comment-failed lookup must not read like a complete "no more results" answer.
        const notes = [];
        if (entry.loading) notes.push("로딩중");
        else if (!entry.complete && entry.error) notes.push("일부 조회 실패");
        const commentsEnabled = isCommentSearchEnabled();
        let commentFailures = 0;
        let limited = false;
        if (commentsEnabled) {
            if (loadingReasons.has("comments")) notes.push(`댓글 검색 중 · 영상 ${checkedCommentVideos}개 조회`);
            for (const video of entry.videos) {
                if (!video.commentError && (limited || !video.commentLimitReached)) continue;
                if (video.titleNorm.includes(query)) continue;
                if (video.commentError) commentFailures++;
                else limited = true;
            }
        }
        if (entry.complete && entry.limitReached) notes.push(limited ? "영상·댓글 조회 상한까지" : "조회 상한까지");
        else if (limited) notes.push("댓글 조회 상한까지");
        if (commentFailures) notes.push(`댓글 ${commentFailures}개 조회 실패`);
        if (!notes.length && entry.complete && (!commentsEnabled || completedCommentSearchEntry === entry)) {
            notes.push("검색 완료");
        }
        show(`${count} / ${total}${notes.length ? ` (${notes.join(", ")})` : ""}`);
    }

    function computePath(root, target) {
        const path = [];
        let node = target;
        while (node && node !== root) {
            const parent = node.parentElement;
            if (!parent) return null;
            const idx = Array.prototype.indexOf.call(parent.children, node);
            if (idx < 0) return null;
            path.unshift(idx);
            node = parent;
        }
        return node === root ? path : null;
    }

    function applyPath(root, path) {
        if (!path) return null;
        let node = root;
        for (const i of path) {
            if (!node || !node.children || !node.children[i]) return null;
            node = node.children[i];
        }
        return node;
    }

    function getMetadataLeaves(root, titleEl) {
        return Array.from(root.querySelectorAll("*")).filter(
            (el) => el.children.length === 0 && !titleEl?.contains(el)
        );
    }

    function findElementByPredicate(root, predicate) {
        let best = null;
        let bestChildCount = Infinity;

        for (const el of root.querySelectorAll("*")) {
            if (!predicate(normSpace(el.textContent || ""))) continue;

            const childCount = el.children.length;
            if (childCount < bestChildCount) {
                best = el;
                bestChildCount = childCount;
                if (childCount === 0) break;
            }
        }

        return best;
    }

    function findElementByExactText(root, text) {
        const target = normSpace(text);
        if (!target) return null;
        return findElementByPredicate(root, (t) => t === target);
    }

    function findElementByContainsText(root, text) {
        const target = normSpace(text);
        if (!target) return null;
        return findElementByPredicate(root, (t) => {
            return t.length >= 5 && (t.includes(target) || target.includes(t));
        });
    }

    function findCardTitle(card, links, video) {
        const nativeTitle = links.find((link) => link.matches('[class*="_title_"]'));
        if (nativeTitle) return nativeTitle;
        for (const link of links) {
            const heading = link.querySelector("strong, h2, h3");
            if (heading) return heading;
            if (video) {
                const title = findElementByExactText(link, video.title) || findElementByContainsText(link, video.title);
                if (title) return title;
            }
            if (
                !link.querySelector("img") &&
                Array.from(link.childNodes).some(
                    (node) => node.nodeType === Node.TEXT_NODE && normSpace(node.textContent)
                )
            )
                return link;
        }
        // Some card layouts keep the visible title beside the thumbnail link.
        const isStandalone = (el) => el && !el.closest("a, button") && !el.querySelector("a, img, button");
        if (video) {
            const title = findElementByExactText(card, video.title) || findElementByContainsText(card, video.title);
            if (isStandalone(title)) return title;
        }
        const headings = Array.from(card.querySelectorAll("strong, h2, h3")).filter(
            (el) => isStandalone(el) && normSpace(el.textContent)
        );
        return headings.length === 1 ? headings[0] : null;
    }

    function findDurationLeaf(leaves) {
        return leaves.find((el) => /^\d{1,2}:\d{2}(:\d{2})?$/.test(normSpace(el.textContent || "")));
    }

    function findDateLeaf(leaves) {
        return leaves.find((el) => looksLikeDateText(normSpace(el.textContent || "")));
    }

    function looksLikePlaybackStateText(text) {
        return /이어\s*보기|시청\s*중|재생\s*기록|보던\s*곳|남은\s*시간|%/.test(text);
    }

    function findViewCountElements(leaves, video) {
        const candidates = [];

        for (const el of leaves) {
            const text = normSpace(el.textContent || "");
            if (!text || el.closest('a[href^="/videos?tags="]') || looksLikePlaybackStateText(text)) continue;
            if (
                (/(조회수|views?)/i.test(text) && /\d/.test(text)) ||
                /^[\d,]+(?:\.\d+)?\s*(?:천|만|억)?\s*회$/.test(text)
            )
                candidates.push(el);
        }

        if (candidates.length) return candidates;

        if (!video || typeof video.readCount !== "number" || !Number.isFinite(video.readCount)) return [];
        const n = Math.max(0, Math.floor(video.readCount));
        const variants = [formatCountNumber(n), n.toLocaleString("ko-KR"), String(n)].map((v) => normalize(v));

        for (const el of leaves) {
            const raw = normSpace(el.textContent || "");
            if (!/(회|views?)/i.test(raw) || looksLikePlaybackStateText(raw)) continue;
            const text = normalize(raw);
            if (variants.some((v) => v && text.includes(v))) candidates.push(el);
        }

        return candidates;
    }

    function findViewCountElement(root, titleEl) {
        const candidate = findElementByPredicate(root, (t) => {
            if (looksLikePlaybackStateText(t)) return false;
            if (!/(조회수|views?)/i.test(t) || !/\d/.test(t)) return false;
            const text = normalize(t);
            return !/\d+\s*(분|시간|일|주|개월|년)\s*전/.test(text);
        });
        return candidate && !titleEl?.contains(candidate) && !candidate.contains(titleEl) ? candidate : null;
    }

    function findLivePvElements(leaves) {
        return leaves.filter((el) => {
            const text = normSpace(el.textContent || "");
            return /\d/.test(text) && /시청된\s*라이브/.test(text);
        });
    }

    function formatCountNumber(value) {
        const n = Math.max(0, Math.floor(value));
        return n.toLocaleString("ko-KR");
    }

    function trimDecimal(value) {
        const text = value.toFixed(1);
        return text.endsWith(".0") ? text.slice(0, -2) : text;
    }

    function formatLivePvNumber(value) {
        const n = Math.max(0, Math.floor(value));
        if (n >= 10000) return `${trimDecimal(Math.floor(n / 1000) / 10)}만`;
        return n.toLocaleString("ko-KR");
    }

    function formatReadCountText(readCount, fallbackText) {
        if (typeof readCount !== "number" || !Number.isFinite(readCount)) return "";
        const countText = formatCountNumber(readCount);
        const original = normSpace(fallbackText);
        if (/조회수/.test(original)) {
            const replaced = original.replace(/조회수\s*[\d,.]+(?:\s*회)?/, `조회수 ${countText}회`);
            return replaced === original ? `조회수 ${countText}회` : replaced;
        }
        if (/views?/i.test(original) && !/[가-힣]/.test(original)) {
            return original.replace(/[\d,.]+/, countText) || `${countText} views`;
        }
        return `조회수 ${countText}회`;
    }

    function formatLivePvText(livePv, fallbackText) {
        if (typeof livePv !== "number" || !Number.isFinite(livePv) || livePv < 10000) return "";
        const countText = formatLivePvNumber(livePv);
        const original = normSpace(fallbackText);
        if (/시청된\s*라이브/.test(original)) {
            const replaced = original.replace(
                /[\d,.]+(?:\.\d+)?\s*만?\s*회\s*시청된\s*라이브/,
                `${countText}회 시청된 라이브`
            );
            return replaced === original ? `${countText}회 시청된 라이브` : replaced;
        }
        return `${countText}회 시청된 라이브`;
    }

    function getPlaybackStateElements(card, titleEl) {
        const progressSelector = [
            "progress",
            '[role="progressbar"]',
            "[aria-valuenow][aria-valuemax]",
            '[class*="progress" i]',
            '[class*="history" i]',
            '[class*="played" i]',
            '[class*="playback" i]',
            '[class*="resume" i]',
        ].join(",");

        const candidates = [];
        for (const el of card.querySelectorAll("*")) {
            if (!(el instanceof HTMLElement)) continue;
            if (el.matches("a") || el.querySelector("a, img") || titleEl?.contains(el) || el.contains(titleEl))
                continue;
            if (el.matches(progressSelector) || looksLikePlaybackStateText(normSpace(el.textContent || "")))
                candidates.push(el);
        }

        return candidates;
    }

    function removeClonedPlaybackState(card, titleEl) {
        const candidates = getPlaybackStateElements(card, titleEl);
        for (const el of candidates) {
            if (!(el instanceof HTMLElement)) continue;
            if (el === card) continue;

            el.removeAttribute("aria-valuenow");
            el.removeAttribute("aria-valuetext");
            el.removeAttribute("aria-valuemin");
            el.removeAttribute("aria-valuemax");

            el.remove();
        }
    }

    function capturePlaybackTemplates(root, titleEl) {
        return getPlaybackStateElements(root, titleEl)
            .map((el) => {
                const parent = el.parentElement;
                if (!parent) return null;
                return {
                    node: el.cloneNode(true),
                    parentPath: computePath(root, parent),
                    index: Array.prototype.indexOf.call(parent.children, el),
                };
            })
            .filter((item) => item && item.parentPath && item.index >= 0);
    }

    function updatePlaybackElementProgress(root, ratio) {
        const clampedRatio = Math.max(0, Math.min(1, ratio));
        const percent = Math.round(clampedRatio * 1000) / 10;

        const updateElement = (el) => {
            if (el instanceof HTMLProgressElement) {
                el.max = 100;
                el.value = percent;
            }

            if (el.hasAttribute("aria-valuenow") || el.getAttribute("role") === "progressbar") {
                el.setAttribute("aria-valuemin", "0");
                el.setAttribute("aria-valuemax", "100");
                el.setAttribute("aria-valuenow", String(percent));
                el.setAttribute("aria-valuetext", `${percent}%`);
            }

            const className = String(el.className || "");
            const style = el.getAttribute("style") || "";
            if (/progress|played|playback|resume|history/i.test(className) || /width\s*:|scaleX\(/i.test(style)) {
                if (/scaleX\(/i.test(style)) {
                    el.style.transform = `scaleX(${clampedRatio})`;
                } else {
                    el.style.width = `${percent}%`;
                }
            }
        };

        if (root instanceof HTMLElement) updateElement(root);
        for (const el of root.querySelectorAll("*")) {
            if (el instanceof HTMLElement) updateElement(el);
        }
    }

    function applyPlaybackProgress(card, tpl, video) {
        const ratio = getWatchProgressRatio(video.watchTimeline, video.duration) ?? video.progressRatio;
        if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0) return;

        const template = (tpl.playbackTemplates || []).find(
            (item) => !looksLikePlaybackStateText(normSpace(item.node.textContent || ""))
        );
        if (!template) return;

        const parent = applyPath(card, template.parentPath);
        if (!parent) return;

        const node = template.node.cloneNode(true);
        updatePlaybackElementProgress(node, ratio);
        const before = parent.children[template.index] || null;
        parent.insertBefore(node, before);
    }

    function captureTemplate() {
        if (cardTemplate && cardTemplate.node) return cardTemplate;
        if (!currentGrid) return null;
        const entry = getEntry();
        if (!entry || !entry.videos.length) return null;

        for (const child of currentGrid.children) {
            if (!(child instanceof HTMLElement)) continue;
            if (child.getAttribute(INJECTED_ATTR) === "1") continue;
            // Template images remain inert until the result's validated sources and referrer policy are ready.
            const cloned = document.createElement("template").content.ownerDocument.importNode(child, true);
            const links = findCardLinks(cloned);
            const videoNo = getVideoNoFromHref(links[0]?.getAttribute("href"));
            if (!videoNo || links.some((link) => getVideoNoFromHref(link.getAttribute("href")) !== videoNo)) continue;
            const tplVideo = entry.videos.find((v) => v.videoNo === videoNo);
            // The displayed page (or native sort order) can be entirely outside the configured search range.
            const titleEl = findCardTitle(cloned, links, tplVideo);
            if (!titleEl) continue;
            const titlePath = computePath(cloned, titleEl);
            const metadataLeaves = getMetadataLeaves(cloned, titleEl);

            const durEl = findDurationLeaf(metadataLeaves);
            const durPath = durEl ? computePath(cloned, durEl) : null;

            const dateEl = findDateLeaf(metadataLeaves);
            const datePath = dateEl ? computePath(cloned, dateEl) : null;

            const viewEls = findViewCountElements(metadataLeaves, tplVideo);
            const viewPaths = viewEls.map((el) => computePath(cloned, el)).filter(Boolean);
            const viewEl = viewEls[0] || findViewCountElement(cloned, titleEl);
            const viewPath = viewEl ? computePath(cloned, viewEl) : null;
            const livePvPaths = findLivePvElements(metadataLeaves)
                .map((el) => computePath(cloned, el))
                .filter(Boolean);
            const playbackTemplates = capturePlaybackTemplates(cloned, titleEl);

            cardTemplate = {
                node: cloned,
                videoNo,
                titlePath,
                durPath,
                datePath,
                livePvPaths,
                viewPaths,
                viewPath,
                playbackTemplates,
            };
            return cardTemplate;
        }
        return null;
    }

    function formatDuration(sec) {
        if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return "";
        const s = Math.floor(sec);
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const r = s % 60;
        const pad = (n) => String(n).padStart(2, "0");
        return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
    }

    function formatDate(iso) {
        if (!iso) return "";
        const raw = String(iso).trim();
        const direct = raw.match(/(\d{2}|\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/);
        if (direct) {
            const y = direct[1].slice(-2);
            const m = String(direct[2]).padStart(2, "0");
            const day = String(direct[3]).padStart(2, "0");
            return `${y}.${m}.${day}`;
        }

        const dateValue = typeof iso === "number" || /^\d{11,}$/.test(raw) ? Number(raw) : raw.replace(" ", "T");
        const d = new Date(dateValue);
        if (Number.isNaN(d.getTime())) return raw;
        const y = String(d.getFullYear()).slice(-2);
        const m = String(d.getMonth() + 1).padStart(2, "0");
        const day = String(d.getDate()).padStart(2, "0");
        return `${y}.${m}.${day}`;
    }

    function looksLikeDateText(text) {
        const t = String(text || "").trim();
        const absolute = t.match(/^(?:(\d{2}|\d{4})[.\-/])?(\d{1,2})[.\-/](\d{1,2})$/);
        if (absolute) {
            const hasYear = Boolean(absolute[1]);
            const month = Number(absolute[2]);
            const day = Number(absolute[3]);
            if (!hasYear && !/^\d{2}[.\-/]\d{2}$/.test(t)) return false;
            return month >= 1 && month <= 12 && day >= 1 && day <= 31;
        }
        return /^\d+\s*(?:\uBD84|\uC2DC\uAC04|\uC77C|\uC8FC|\uAC1C\uC6D4|\uB144)\s*\uC804$/.test(t);
    }

    function clearCommentTooltipClose() {
        if (!commentTooltipHideTimer) return;
        window.clearTimeout(commentTooltipHideTimer);
        commentTooltipHideTimer = 0;
    }

    function hideCommentTooltip() {
        clearCommentTooltipClose();
        if (activeCommentTooltipIcon) {
            activeCommentTooltipIcon.removeAttribute("data-active");
            activeCommentTooltipIcon.setAttribute("aria-expanded", "false");
        }
        commentTooltip?.removeAttribute("data-show");
        activeCommentTooltipIcon = null;
    }

    function scheduleCommentTooltipClose() {
        clearCommentTooltipClose();
        commentTooltipHideTimer = window.setTimeout(() => {
            if (!commentTooltip?.contains(document.activeElement)) hideCommentTooltip();
        }, 650);
    }

    function handleCommentTooltipScroll(event) {
        if (!activeCommentTooltipIcon) return;
        if (!activeCommentTooltipIcon.isConnected) return hideCommentTooltip();
        // 댓글창 자체를 스크롤해도 고정된 창과 아이콘 사이의 거리는 변하지 않는다.
        if (event.target !== commentTooltip) positionCommentTooltip(activeCommentTooltipIcon);
    }

    function handleCommentTooltipResize() {
        scheduleCommentIconAlign();
    }

    function installCommentTooltipListeners() {
        if (commentTooltipListenersInstalled) return;
        commentTooltipListenersInstalled = true;
        window.addEventListener("scroll", handleCommentTooltipScroll, true);
        window.addEventListener("resize", handleCommentTooltipResize);
        document.addEventListener("pointermove", handleCommentTooltipPointerMove, true);
        document.addEventListener("pointerdown", handleCommentTooltipPointerDown, true);
    }

    function uninstallCommentTooltipListeners() {
        if (!commentTooltipListenersInstalled) return;
        commentTooltipListenersInstalled = false;
        window.removeEventListener("scroll", handleCommentTooltipScroll, true);
        window.removeEventListener("resize", handleCommentTooltipResize);
        document.removeEventListener("pointermove", handleCommentTooltipPointerMove, true);
        document.removeEventListener("pointerdown", handleCommentTooltipPointerDown, true);
    }

    function removeCommentTooltip() {
        hideCommentTooltip();
        if (commentTooltip) commentTooltip.remove();
        commentTooltip = null;
        uninstallCommentTooltipListeners();
    }

    function getOpenCommentTooltipState() {
        if (!activeCommentTooltipIcon || commentTooltip?.getAttribute("data-show") !== "1") return null;
        const focused = document.activeElement;
        const item =
            focused instanceof HTMLAnchorElement && commentTooltip.contains(focused) ? focused.closest("li") : null;
        return {
            videoNo: activeCommentTooltipIcon.__bcvsVideoNo,
            query: activeCommentTooltipIcon.__bcvsCommentQuery || currentQuery,
            scrollTop: commentTooltip.scrollTop,
            iconFocused: focused === activeCommentTooltipIcon,
            focusedLink: item && {
                comment: item.textContent,
                index: Array.from(item.querySelectorAll("a")).indexOf(focused),
                href: focused.getAttribute("href"),
            },
        };
    }

    function isPointInRect(x, y, rect, padding = 0) {
        return (
            x >= rect.left - padding &&
            x <= rect.right + padding &&
            y >= rect.top - padding &&
            y <= rect.bottom + padding
        );
    }

    function isPointerInCommentSurface(e) {
        if (!activeCommentTooltipIcon || !commentTooltip?.getAttribute("data-show")) return false;
        if (performance.now() - commentTooltipOpenedAt < 800) return true;
        const iconRect = activeCommentTooltipIcon.getBoundingClientRect();
        const tooltipRect = commentTooltip.getBoundingClientRect();
        const bridgeRect = {
            left: Math.min(iconRect.left, tooltipRect.left),
            right: Math.max(iconRect.right, tooltipRect.right),
            top: Math.min(iconRect.top, tooltipRect.top),
            bottom: Math.max(iconRect.bottom, tooltipRect.bottom),
        };
        return (
            isPointInRect(e.clientX, e.clientY, iconRect, 6) ||
            isPointInRect(e.clientX, e.clientY, tooltipRect, 6) ||
            isPointInRect(e.clientX, e.clientY, bridgeRect, 10)
        );
    }

    function handleCommentTooltipPointerMove(e) {
        if (!activeCommentTooltipIcon) return;
        if (isPointerInCommentSurface(e)) {
            clearCommentTooltipClose();
        } else {
            scheduleCommentTooltipClose();
        }
    }

    function handleCommentTooltipPointerDown(e) {
        if (!activeCommentTooltipIcon) return;
        if (
            e.target instanceof Node &&
            (activeCommentTooltipIcon.contains(e.target) || commentTooltip?.contains(e.target))
        ) {
            return;
        }
        hideCommentTooltip();
    }

    function positionCommentTooltip(anchor) {
        if (!commentTooltip || !anchor?.isConnected) return;

        const margin = 8;
        const gap = 4;
        const anchorRect = anchor.getBoundingClientRect();
        const tipRect = commentTooltip.getBoundingClientRect();
        const maxLeft = Math.max(margin, window.innerWidth - tipRect.width - margin);
        const left = Math.min(Math.max(margin, anchorRect.right - tipRect.width), maxLeft);
        let top = anchorRect.top - tipRect.height - gap;

        if (top < margin) top = anchorRect.bottom + gap;
        if (top + tipRect.height > window.innerHeight - margin) {
            top = Math.max(margin, window.innerHeight - tipRect.height - margin);
        }

        const position = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
        if (commentTooltip.style.transform !== position) commentTooltip.style.transform = position;
    }

    function getCommentTooltip() {
        if (commentTooltip?.isConnected) return commentTooltip;

        const tooltip = document.createElement("div");
        tooltip.className = "bcvs-comment-tooltip";
        tooltip.setAttribute(COMMENT_TOOLTIP_ATTR, "1");
        tooltip.setAttribute("role", "region");
        tooltip.setAttribute("aria-label", "일치한 댓글");
        tooltip.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            const icon = activeCommentTooltipIcon;
            hideCommentTooltip();
            icon?.focus();
        });
        document.body.appendChild(tooltip);
        commentTooltip = tooltip;
        installCommentTooltipListeners();

        return tooltip;
    }

    function renderCommentTooltipText(tooltip, texts, query, icon) {
        tooltip.replaceChildren();
        const q = normalize(query);
        const list = document.createElement("ul");
        for (const text of texts) {
            const item = document.createElement("li");
            for (const line of text.split("\n")) {
                const lineEl = document.createElement("span");
                lineEl.className = "bcvs-comment-tooltip-line";
                if (q && normalize(line).includes(q)) lineEl.setAttribute("data-hit", "1");
                let cursor = 0;
                for (const { label, seconds, index } of CheeseSpanner.utils.commentTimecodes(
                    line,
                    icon.__bcvsDuration
                )) {
                    lineEl.append(line.slice(cursor, index));
                    const link = document.createElement("a");
                    link.textContent = label;
                    link.href = `/video/${icon.__bcvsVideoNo}?currentTime=${seconds}`;
                    lineEl.append(link);
                    cursor = index + label.length;
                }
                lineEl.append(line.slice(cursor));
                item.append(lineEl);
            }
            list.append(item);
        }
        tooltip.append(list);
    }

    function scrollCommentTooltipToHit(tooltip) {
        const hit = tooltip.querySelector('.bcvs-comment-tooltip-line[data-hit="1"]');
        if (!(hit instanceof HTMLElement)) {
            tooltip.scrollTop = 0;
            return;
        }

        const targetTop = hit.offsetTop - Math.max(0, (tooltip.clientHeight - hit.offsetHeight) / 2);
        tooltip.scrollTop = Math.max(0, targetTop);
    }

    function showCommentTooltip(anchor, text, query, scrollTop = null) {
        if (!text?.length) {
            hideCommentTooltip();
            return;
        }
        clearCommentTooltipClose();
        if (activeCommentTooltipIcon && activeCommentTooltipIcon !== anchor) {
            activeCommentTooltipIcon.removeAttribute("data-active");
            activeCommentTooltipIcon.setAttribute("aria-expanded", "false");
        }
        const tooltip = getCommentTooltip();
        renderCommentTooltipText(tooltip, text, query, anchor);
        activeCommentTooltipIcon = anchor;
        commentTooltipOpenedAt = performance.now();
        anchor.setAttribute("data-active", "1");
        anchor.setAttribute("aria-expanded", "true");
        tooltip.setAttribute("data-show", "1");
        positionCommentTooltip(anchor);
        if (scrollTop === null) scrollCommentTooltipToHit(tooltip);
        else tooltip.scrollTop = scrollTop;
    }

    function restoreCommentTooltipState(state) {
        if (!state) return;
        if (!state.videoNo || !currentGrid?.isConnected || normalize(state.query) !== normalize(currentQuery)) {
            hideCommentTooltip();
            return;
        }
        let icon = null;
        for (const card of currentGrid.children) {
            const binding = resultBindings.get(card);
            if (binding?.video.videoNo !== state.videoNo || binding.icon?.parentElement !== card) continue;
            icon = binding.icon;
            break;
        }
        if (!(icon instanceof HTMLElement)) {
            hideCommentTooltip();
            return;
        }
        showCommentTooltip(icon, icon.__bcvsReadCommentTexts(), currentQuery, state.scrollTop);
        if (state.focusedLink) {
            const { comment, index, href } = state.focusedLink;
            const item = Array.from(commentTooltip.querySelectorAll("li")).find((row) => row.textContent === comment);
            const link = item?.querySelectorAll("a")[index];
            (activeCommentTooltipIcon === icon && link?.getAttribute("href") === href ? link : icon).focus({
                preventScroll: true,
            });
        } else if (state.iconFocused) {
            icon.focus({ preventScroll: true });
        }
    }

    function toggleCommentTooltip(anchor, text, query) {
        if (activeCommentTooltipIcon === anchor && commentTooltip?.getAttribute("data-show") === "1") {
            hideCommentTooltip();
            return;
        }
        showCommentTooltip(anchor, text, query);
    }

    function getCommentTagLineBottom(card, icon) {
        let imageBottom = 0;
        for (const img of card.querySelectorAll("img")) {
            const bottom = img.getBoundingClientRect().bottom;
            if (Number.isFinite(bottom)) imageBottom = Math.max(imageBottom, bottom);
        }
        const titleText = normSpace(card.querySelector('a[href*="/video/"]')?.getAttribute("aria-label") || "");
        let bottom = 0;

        for (const el of card.querySelectorAll("button, a, span, div")) {
            if (!(el instanceof HTMLElement)) continue;
            if (el === icon || el.closest(`[${COMMENT_ICON_ATTR}="1"]`)) continue;
            if (el.querySelector("img")) continue;

            const text = normSpace(el.textContent || "");
            if (!text || text.length > 24) continue;
            if (titleText && text === titleText) continue;
            if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(text)) continue;
            if (/^\d+(?:\.\d+)?\s*만?회/.test(text) || text.includes("\uC870\uD68C\uC218")) continue;
            if (looksLikeDateText(text)) continue;

            const rect = el.getBoundingClientRect();
            if (rect.width < 12 || rect.width > 120 || rect.height < 14 || rect.height > 34) continue;
            if (imageBottom && rect.top < imageBottom + 18) continue;

            bottom = Math.max(bottom, rect.bottom);
        }

        return bottom;
    }

    function alignCommentIconsToTagRows() {
        if (!currentGrid?.isConnected) return;
        const updates = [];
        for (const card of currentGrid.querySelectorAll(`[${INJECTED_ATTR}="1"]`)) {
            if (!(card instanceof HTMLElement)) continue;
            const icon = card.querySelector(`[${COMMENT_ICON_ATTR}="1"]`);
            if (!(icon instanceof HTMLElement)) continue;

            const tagBottom = getCommentTagLineBottom(card, icon);
            if (!tagBottom) {
                updates.push({ icon, top: null });
                continue;
            }

            const cardRect = card.getBoundingClientRect();
            const iconHeight = icon.getBoundingClientRect().height || 30;
            updates.push({ icon, top: Math.round(tagBottom - cardRect.top - iconHeight) });
        }
        for (const { icon, top } of updates) {
            if (top === null) {
                icon.style.removeProperty("top");
                icon.style.setProperty("bottom", "0px", "important");
            } else {
                icon.style.setProperty("top", `${top}px`, "important");
                icon.style.setProperty("bottom", "auto", "important");
            }
        }
        if (activeCommentTooltipIcon?.isConnected) positionCommentTooltip(activeCommentTooltipIcon);
    }

    function scheduleCommentIconAlign() {
        if (commentAlignFrame) return;
        commentAlignFrame = requestAnimationFrame(() => {
            commentAlignFrame = 0;
            alignCommentIconsToTagRows();
            if (!activeCommentTooltipIcon?.isConnected) hideCommentTooltip();
        });
    }

    function attachCommentMatch(card, video) {
        card.classList.add("bcvs-comment-card");
        const icon = document.createElement("span");
        icon.className = "bcvs-comment-hit";
        icon.setAttribute(COMMENT_ICON_ATTR, "1");
        icon.setAttribute(COMMENT_VIDEO_ATTR, video.videoNo);
        icon.setAttribute("aria-label", "\uB9E4\uCE6D\uB41C \uB313\uAE00 \uBCF4\uAE30");
        icon.setAttribute("role", "button");
        icon.setAttribute("aria-expanded", "false");
        icon.tabIndex = 0;
        icon.innerHTML = `
<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <path d="M7.25 5.25h9.5A3.25 3.25 0 0 1 20 8.5v3a3.25 3.25 0 0 1-3.25 3.25h-4.3L8.2 17.9A.75.75 0 0 1 7 17.3v-2.6a3.25 3.25 0 0 1-3-3.2v-3a3.25 3.25 0 0 1 3.25-3.25Z" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M8.45 9.2h7.1M8.45 11.85h4.9" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round"/>
</svg>
`;
        icon.__bcvsVideoNo = video.videoNo;
        icon.__bcvsDuration = video.duration;
        icon.__bcvsReadCommentTexts = () => getCommentMatchTexts(video, currentQuery);
        icon.__bcvsCommentQuery = currentQuery;
        const isCurrent = () =>
            currentGrid?.isConnected &&
            card.parentElement === currentGrid &&
            icon.parentElement === card &&
            resultBindings.get(card)?.icon === icon;
        icon.addEventListener("pointerdown", (e) => {
            e.stopPropagation();
        });
        icon.addEventListener("click", (e) => {
            if (!isCurrent()) return;
            e.preventDefault();
            e.stopPropagation();
            toggleCommentTooltip(icon, icon.__bcvsReadCommentTexts(), currentQuery);
        });
        icon.addEventListener("keydown", (e) => {
            if (!isCurrent()) return;
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                toggleCommentTooltip(icon, icon.__bcvsReadCommentTexts(), currentQuery);
                if (activeCommentTooltipIcon === icon) commentTooltip.querySelector("a")?.focus();
            } else if (
                e.key === "Tab" &&
                !e.shiftKey &&
                activeCommentTooltipIcon === icon &&
                commentTooltip.querySelector("a")
            ) {
                e.preventDefault();
                commentTooltip.querySelector("a").focus();
            } else if (e.key === "Escape") {
                hideCommentTooltip();
            }
        });
        card.appendChild(icon);
        return icon;
    }

    function setOwnTextOrHide(el, text) {
        el.textContent = text || "";
        el.style.visibility = text ? "" : "hidden";
    }

    function replaceTemplateLabels(card, video, sameVideo) {
        const tagLinks = card.querySelectorAll('a[href^="/videos?tags="]');
        const sample = tagLinks[0];
        if ((!sameVideo || !sample) && (sample || video.tags.length)) {
            const container = sample?.parentElement || card.appendChild(card.ownerDocument.createElement("div"));
            if (!sample) container.className = "bcvs-result-tags";
            for (const tag of video.tags) {
                const link = sample ? sample.cloneNode(true) : card.ownerDocument.createElement("a");
                link.setAttribute("href", `/videos?${new URLSearchParams({ tags: tag })}`);
                (link.querySelector("span") || link).textContent = tag;
                if (link.hasAttribute("title")) link.title = tag;
                if (link.hasAttribute("aria-label")) link.setAttribute("aria-label", tag);
                container.insertBefore(link, sample || null);
            }
            for (const link of tagLinks) link.remove();
        }
        if (sameVideo) return;
        for (const link of card.querySelectorAll('a[href^="/category/"]')) link.remove();
        for (const badge of card.querySelectorAll('[class*="_badge_"] > *')) {
            const text = normSpace(badge.textContent);
            if (text === "다시보기" && video.type === "REPLAY") continue;
            if (video.livePv >= 10000 && /시청된\s*라이브/.test(text)) continue;
            badge.remove();
        }
    }

    function buildInjectedCard(video) {
        if (!/^[1-9]\d{0,14}$/.test(String(video.videoNo))) return null;
        const tpl = captureTemplate();
        if (!tpl) return null;
        const card = tpl.node.cloneNode(true);
        card.removeAttribute(HIDE_ATTR);
        card.setAttribute(INJECTED_ATTR, "1");

        const links = findCardLinks(card);
        for (const a of links) {
            a.setAttribute("href", `/video/${video.videoNo}`);
            if (a.hasAttribute("aria-label")) a.setAttribute("aria-label", video.title);
            if (a.hasAttribute("title")) a.setAttribute("title", video.title);
        }

        // The clone carries the template video's thumbnail, duration and date; a missing value must clear them
        // instead of showing another video's data.
        for (const img of card.querySelectorAll("img")) {
            img.referrerPolicy = "no-referrer";
            img.removeAttribute("srcset");
            if (video.thumb) {
                img.setAttribute("src", video.thumb);
                img.setAttribute("alt", video.title);
                img.style.visibility = "";
            } else {
                img.removeAttribute("src");
                img.setAttribute("alt", "");
                img.style.visibility = "hidden";
            }
        }

        for (const source of card.querySelectorAll("source")) {
            source.removeAttribute("srcset");
        }

        const titleEl = applyPath(card, tpl.titlePath);
        if (titleEl) titleEl.textContent = video.title;

        const durEl = applyPath(card, tpl.durPath);
        if (durEl) setOwnTextOrHide(durEl, formatDuration(video.duration));

        const dateEl = applyPath(card, tpl.datePath) || findDateLeaf(getMetadataLeaves(card, titleEl));
        if (dateEl) setOwnTextOrHide(dateEl, video.publishDate ? formatDate(video.publishDate) : "");

        const viewPaths = tpl.viewPaths?.length ? tpl.viewPaths : tpl.viewPath ? [tpl.viewPath] : [];
        for (const viewPath of viewPaths) {
            const viewEl = applyPath(card, viewPath);
            if (!viewEl) continue;
            const readCountText = formatReadCountText(video.readCount, viewEl.textContent);
            if (readCountText) {
                viewEl.textContent = readCountText;
                viewEl.style.visibility = "";
            } else {
                viewEl.textContent = "";
                viewEl.style.visibility = "hidden";
            }
        }

        // Resolve sibling positions before removing any live-view labels.
        const livePvElements = tpl.livePvPaths.map((path) => applyPath(card, path));
        for (const livePvEl of livePvElements) {
            if (!livePvEl) continue;
            const livePvText = formatLivePvText(video.livePv, livePvEl.textContent);
            if (livePvText) {
                livePvEl.textContent = livePvText;
            } else {
                livePvEl.remove();
            }
        }

        removeClonedPlaybackState(card, titleEl);
        applyPlaybackProgress(card, tpl, video);
        replaceTemplateLabels(card, video, video.videoNo === tpl.videoNo);
        resultBindings.set(card, { video, links, icon: null });
        return card;
    }

    function clearInjectedCards() {
        loadMoreControl = null;
        if (!currentGrid) return;
        hideCommentTooltip();
        for (const c of currentGrid.querySelectorAll(`[${INJECTED_ATTR}="1"], [${LOAD_MORE_ATTR}="1"]`)) {
            c.remove();
        }
    }

    function buildLoadMoreControl() {
        const wrap = document.createElement("div");
        wrap.setAttribute(LOAD_MORE_ATTR, "1");

        const button = document.createElement("button");
        button.type = "button";
        button.addEventListener("click", () => {
            if (
                loadMoreControl?.button !== button ||
                button.parentElement !== wrap ||
                wrap.parentElement !== currentGrid
            )
                return;
            const firstNew = visibleMatchLimit;
            const focused = document.activeElement === button;
            visibleMatchLimit += getRenderBatchSize();
            refreshResults();
            if (focused) {
                const card = currentGrid.querySelectorAll(`[${INJECTED_ATTR}="1"]`)[firstNew];
                resultBindings.get(card)?.links[0]?.focus();
            }
        });

        wrap.appendChild(button);
        return { wrap, button };
    }

    function findPagination() {
        if (!currentGrid) return null;
        const parent = currentGrid.parentElement;
        // Current channel videos use a sibling container with an ordered numeric list,
        // without pagination class names or next/previous buttons on short lists.
        for (const candidate of parent?.children || []) {
            if (candidate === currentGrid || candidate.contains(document.getElementById(BAR_ID))) continue;
            if (candidate.querySelector('input, article, a[href*="/video/"]')) continue;
            const list = candidate.matches("ol") ? candidate : candidate.querySelector("ol");
            if (!list || !list.children.length) continue;
            const numbers = Array.from(list.children).map((item) => {
                const controls = item.querySelectorAll("button, a");
                if (item.tagName !== "LI" || controls.length !== 1) return null;
                const text = controls[0].textContent.trim();
                return /^[1-9]\d*$/.test(text) ? Number(text) : null;
            });
            if (numbers.every((number) => Number.isSafeInteger(number)) && new Set(numbers).size === numbers.length)
                return candidate;
        }
        const root = parent?.parentElement || parent;
        if (!root) return null;

        const byClass = root.querySelector(
            '[class*="pagination" i], [class*="Pagination"], [class*="paging" i], [class*="Paging"], [class*="paginator" i], nav[aria-label*="페이지"]'
        );
        if (
            byClass &&
            !byClass.contains(currentGrid) &&
            !currentGrid.contains(byClass) &&
            !byClass.contains(document.getElementById(BAR_ID))
        )
            return byClass;

        const buttons = Array.from(root.querySelectorAll("button, a"));
        for (const b of buttons) {
            const t = (b.textContent || "").trim();
            const aria = b.getAttribute("aria-label") || "";
            if (/다음 페이지|이전 페이지|next page|prev/i.test(aria) || /^(이전|다음|<|>)$/.test(t)) {
                let p = b.parentElement;
                let depth = 0;
                while (p && p !== root && depth < 5) {
                    const siblings = p.querySelectorAll("button, a");
                    if (siblings.length >= 3) return p;
                    p = p.parentElement;
                    depth++;
                }
            }
        }
        return null;
    }

    function setPaginationHidden(hidden) {
        const pag = hidden ? findPagination() : null;
        for (const previous of hiddenPaginations) {
            if (previous === pag) continue;
            previous.removeAttribute(HIDE_ATTR);
            hiddenPaginations.delete(previous);
        }
        if (!pag) return;
        hiddenPaginations.add(pag);
        if (pag.getAttribute(HIDE_ATTR) !== "1") pag.setAttribute(HIDE_ATTR, "1");
    }

    function applyFilter() {
        if (!currentGrid || !currentGrid.isConnected) {
            setPaginationHidden(false);
            return;
        }

        const entry = getEntry();

        if (!entry || !hasActiveQuery()) {
            clearInjectedCards();
            for (const child of currentGrid.children) {
                if (child instanceof HTMLElement) child.removeAttribute(HIDE_ATTR);
            }
            setPaginationHidden(false);
            return;
        }

        setPaginationHidden(true);
        const normalizedQuery = normalize(currentQuery);

        const tpl = captureTemplate();
        if (!tpl) {
            setPaginationHidden(false);
            return;
        }

        const matches = findMatches(entry, normalizedQuery);
        const renderedMatches = matches.slice(0, visibleMatchLimit);
        const remainingMatches = Math.max(0, matches.length - renderedMatches.length);
        syncResults(renderedMatches, remainingMatches, normalizedQuery);
        return matches.length;
    }

    function retainResultCards(videos) {
        // 한 인덱스의 영상 객체는 정렬 순서대로 추가된다. 새 조회의 같은 번호는
        // 제목·썸네일 등이 다를 수 있어 이전 객체의 카드를 재사용하지 않는다.
        const wanted = new Set(videos);
        const retained = new Map();
        for (const child of Array.from(currentGrid.children)) {
            if (child === loadMoreControl?.wrap) continue;
            if (child.getAttribute(INJECTED_ATTR) === "1") {
                const binding = resultBindings.get(child);
                if (
                    binding &&
                    wanted.has(binding.video) &&
                    binding.links.every(
                        (link) =>
                            child.contains(link) &&
                            getVideoNoFromHref(link.getAttribute("href")) === binding.video.videoNo
                    )
                ) {
                    retained.set(binding.video, child);
                } else child.remove();
            } else if (child.getAttribute(LOAD_MORE_ATTR) === "1") child.remove();
            else if (child.getAttribute(HIDE_ATTR) !== "1") child.setAttribute(HIDE_ATTR, "1");
        }
        return retained;
    }

    function syncResultComment(card, query) {
        const binding = resultBindings.get(card);
        const { video, icon } = binding;
        const hit = isCommentSearchEnabled() && hasCommentMatchNorm(video, query);
        if (!icon && !hit) return false;
        if (hit && icon?.parentElement === card && binding.comments === video.commentTexts) {
            // 본문은 열 때 현재 검색어로 고른다. 같은 영상의 표시와 키보드 초점은 유지한다.
            icon.__bcvsCommentQuery = currentQuery;
            return false;
        }

        // 복제본에는 클릭·키보드 처리가 없으므로 원래 아이콘이 교체된 카드만 정리한다.
        if (icon && icon.parentElement !== card) {
            card.querySelectorAll(`[${COMMENT_ICON_ATTR}="1"]`).forEach((copy) => copy.remove());
        }
        icon?.remove();
        card.classList.remove("bcvs-comment-card");
        binding.icon = hit ? attachCommentMatch(card, video) : null;
        binding.comments = hit ? video.commentTexts : null;
        return true;
    }

    function syncLoadMore(remaining, cursor) {
        if (!remaining) {
            loadMoreControl?.wrap.remove();
            loadMoreControl = null;
            return;
        }
        // cloneNode로 복제한 버튼에는 클릭 처리가 없다. 실제로 연결한 버튼만 재사용한다.
        if (!loadMoreControl || loadMoreControl.wrap.firstElementChild !== loadMoreControl.button) {
            if (loadMoreControl?.wrap === cursor) cursor = cursor.nextElementSibling;
            loadMoreControl?.wrap.remove();
            loadMoreControl = buildLoadMoreControl();
        }
        const { wrap, button } = loadMoreControl;
        const label = `더 보기 (${remaining}개 남음)`;
        if (button.textContent !== label) button.textContent = label;
        if (wrap !== cursor) currentGrid.insertBefore(wrap, cursor);
    }

    function syncResults(videos, remaining, query) {
        const openCommentTooltipState = getOpenCommentTooltipState();
        const retained = retainResultCards(videos);
        // 그대로 있는 결과를 다시 삽입하면 링크의 키보드 초점이 사라진다.
        // 원본 카드가 결과 사이에 추가되어도 숨겨진 원본은 순서 비교에서 제외한다.
        let cursor = retained.values().next().value || currentGrid.firstElementChild;
        const fragment = document.createDocumentFragment();
        let changed = false;
        let hasCommentIcons = false;
        for (const video of videos) {
            const card = retained.get(video) || buildInjectedCard(video);
            if (!card) continue;
            if (syncResultComment(card, query)) changed = true;
            if (resultBindings.get(card).icon) hasCommentIcons = true;
            if (card === cursor) {
                if (fragment.childElementCount) currentGrid.insertBefore(fragment, cursor);
                cursor = card.nextElementSibling;
                while (cursor?.getAttribute(HIDE_ATTR) === "1") cursor = cursor.nextElementSibling;
            } else {
                fragment.appendChild(card);
                changed = true;
            }
        }
        if (fragment.childElementCount) currentGrid.insertBefore(fragment, cursor);
        syncLoadMore(remaining, cursor);
        if (openCommentTooltipState && !activeCommentTooltipIcon?.isConnected) {
            restoreCommentTooltipState(openCommentTooltipState);
        }
        if (!changed || !hasCommentIcons) return;
        requestAnimationFrame(alignCommentIconsToTagRows);
        window.setTimeout(alignCommentIconsToTagRows, 120);
    }

    function ownsSearchBar(bar) {
        return searchControl?.bar === bar && bar.contains(searchControl.input) && bar.contains(searchControl.clearBtn);
    }

    function buildBar() {
        injectStyleOnce();

        const bar = document.createElement("div");
        bar.id = BAR_ID;
        bar.setAttribute("data-loading", "0");
        bar.innerHTML = `
<div class="bcvs-input-wrap">
  <svg class="bcvs-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
    <circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4.5 4.5"/>
  </svg>
  <input type="search" autocomplete="off" spellcheck="false" />
  <button type="button" class="bcvs-clear" aria-label="검색어 지우기">
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
  </button>
</div>
<span class="bcvs-meter">
  <span class="bcvs-spinner" aria-hidden="true"></span>
  <span class="bcvs-status" aria-live="polite"></span>
</span>
`;

        const input = bar.querySelector("input");
        const clearBtn = bar.querySelector(".bcvs-clear");
        searchControl = { bar, input, clearBtn };

        const setQuery = (val) => {
            if (!bar.isConnected || !ownsSearchBar(bar)) return;
            const prevNorm = normalize(currentQuery);
            const nextNorm = normalize(val);
            if (prevNorm !== nextNorm) {
                hideCommentTooltip();
                visibleMatchLimit = getRenderBatchSize();
            }
            currentQuery = val;
            bar.setAttribute("data-has-query", val ? "1" : "0");
            if (!nextNorm) {
                stopActiveFetch();
            } else if (currentGrid?.isConnected) {
                const entry = getEntry();
                if (currentChannelId && shouldStartIndexBuild(entry)) {
                    buildIndex(currentChannelId);
                }
                scheduleCommentSearch();
            }
            refreshResults();
        };

        input.addEventListener("input", () => setQuery(input.value));

        clearBtn.addEventListener("click", () => {
            input.value = "";
            setQuery("");
            input.focus();
        });

        input.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && currentQuery) {
                input.value = "";
                setQuery("");
            }
        });

        return bar;
    }

    function findFilterPillGroup() {
        if (filterPillGroupCache?.isConnected) return filterPillGroupCache;
        filterPillGroupCache = null;

        const labels = ["전체", "지난 방송", "업로드한 영상"];
        const candidates = Array.from(document.querySelectorAll("button, a, span, div")).filter((el) => {
            const t = (el.textContent || "").trim();
            return labels.includes(t);
        });
        if (candidates.length < 2) return null;

        const counts = new Map();
        for (const el of candidates) {
            let p = el.parentElement;
            let depth = 0;
            while (p && depth < 6) {
                counts.set(p, (counts.get(p) || 0) + 1);
                p = p.parentElement;
                depth++;
            }
        }

        let best = null;
        let bestCount = 0;
        for (const [el, count] of counts) {
            if (count <= bestCount) continue;
            if ((el.children?.length || 0) < 2) continue;
            best = el;
            bestCount = count;
        }
        filterPillGroupCache = best;
        return filterPillGroupCache;
    }

    function parseCssRgb(value) {
        const m = String(value || "").match(/rgba?\(([^)]+)\)/i);
        if (!m) return null;
        const parts = m[1].split(",").map((v) => Number.parseFloat(v));
        if (parts.length < 3 || parts.some((n, i) => i < 3 && !Number.isFinite(n))) return null;
        return {
            r: parts[0],
            g: parts[1],
            b: parts[2],
            a: parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1,
        };
    }

    function isTransparentColor(value) {
        const rgb = parseCssRgb(value);
        return !rgb || rgb.a === 0;
    }

    function getVisibleControls(root) {
        if (!root) return [];
        return Array.from(root.querySelectorAll("button, a")).filter((el) => {
            if (!(el instanceof HTMLElement)) return false;
            if (el.closest(`#${BAR_ID}`)) return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        });
    }

    function syncBarWithHostUi(bar, host) {
        if (!bar || !host) return;
        const controls = getVisibleControls(host);
        if (!controls.length) return;

        const fontSource = controls[0];
        const fontStyle = getComputedStyle(fontSource);
        bar.style.setProperty("--bcvs-font-family", fontStyle.fontFamily);
        bar.style.setProperty("--bcvs-font-size", fontStyle.fontSize);
        bar.style.setProperty("--bcvs-font-weight", fontStyle.fontWeight);
        bar.style.setProperty("--bcvs-line-height", fontStyle.lineHeight);

        const styleSource =
            controls.find((el) => {
                const cs = getComputedStyle(el);
                return el.getAttribute("aria-selected") === "false" && !isTransparentColor(cs.backgroundColor);
            }) || controls.find((el) => !isTransparentColor(getComputedStyle(el).backgroundColor));

        if (!styleSource) return;

        const cs = getComputedStyle(styleSource);
        const rect = styleSource.getBoundingClientRect();
        if (rect.height > 0) bar.style.setProperty("--bcvs-height", `${Math.round(rect.height)}px`);
        if (cs.borderRadius) bar.style.setProperty("--bcvs-radius", cs.borderRadius);
        if (!isTransparentColor(cs.backgroundColor)) {
            bar.style.setProperty("--bcvs-bg", cs.backgroundColor);
            // 마우스 올림·초점은 CSS가 공통 테마의 hover 겹침과 초점 고리로 처리하므로 여기서 덮어쓰지 않는다.
        }
        if (cs.borderColor) bar.style.setProperty("--bcvs-border", cs.borderColor);
        if (cs.color) bar.style.setProperty("--bcvs-text", cs.color);
    }

    function releaseGrid() {
        setPaginationHidden(false);
        clearInjectedCards();
        currentGrid?.removeAttribute(GRID_MARK_ATTR);
        for (const child of currentGrid?.children || []) {
            child.removeAttribute(HIDE_ATTR);
            child.removeAttribute(CARD_MARK_ATTR);
        }
        currentGrid = null;
        cardTemplate = null;
    }

    function syncVideoSelection(channelId) {
        const list = selectedVideoList();
        const channelChanged = currentChannelId !== channelId;
        if (!channelChanged && currentList.videoType === list.videoType && currentList.sortType === list.sortType)
            return;
        stopActiveFetch();
        releaseGrid();
        if (channelChanged) currentQuery = "";
        currentChannelId = channelId;
        currentList = list;
        visibleMatchLimit = getRenderBatchSize();
        syncSearchContext();
        updateStatus();
    }

    function ensureBarMounted() {
        if (!isFeatureEnabled()) {
            removeBar();
            return;
        }

        if (!isVideosTab()) {
            removeBar();
            return;
        }

        const channelId = getChannelIdFromUrl();
        if (!channelId) return;

        const channelChanged = currentChannelId !== channelId;
        syncVideoSelection(channelId);
        const grid = findGrid();
        const restart = !currentGrid;
        const gridChanged = currentGrid !== grid;
        if (!grid && currentGrid) stopActiveFetch();
        if (gridChanged && currentGrid) releaseGrid();
        let bar = document.getElementById(BAR_ID);
        // 등록된 영상이 없는 탭에서는 이전 결과 수와 원본의 빈 상태를 함께 표시하지 않는다.
        if (!grid) {
            searchControl = null;
            bar?.remove();
            return;
        }
        if (bar && !ownsSearchBar(bar)) {
            bar.remove();
            bar = null;
        }
        currentGrid = grid;
        grid.setAttribute(GRID_MARK_ATTR, "1");
        if (!bar || channelChanged) {
            if (!bar) bar = buildBar();
            bar.querySelector("input").value = currentQuery;
            bar.setAttribute("data-has-query", currentQuery ? "1" : "0");
            bar.setAttribute("data-loading", loadingReasons.size ? "1" : "0");
        }

        const input = bar.querySelector("input");
        const label = isCommentSearchEnabled() ? "이 채널의 영상 제목·댓글 검색" : "이 채널의 영상 제목 검색";
        if (input.placeholder !== label) {
            input.placeholder = label;
            input.setAttribute("aria-label", label);
        }
        const pillGroup = findFilterPillGroup();
        if (pillGroup) {
            bar.setAttribute("data-mode", "inline");
            syncBarWithHostUi(bar, pillGroup);
            if (bar.parentElement !== pillGroup) {
                pillGroup.appendChild(bar);
            }
        } else {
            bar.setAttribute("data-mode", "block");
            const desiredParent = grid.parentElement || grid;
            if (bar.parentElement !== desiredParent || bar.nextSibling !== grid) {
                desiredParent.insertBefore(bar, grid);
            }
        }

        if (restart && hasActiveQuery()) {
            if (shouldStartIndexBuild(getEntry())) buildIndex(channelId);
            scheduleCommentSearch();
        }
        if (restart || gridChanged || currentQuery) refreshResults();
    }

    function removeBar() {
        releaseGrid();
        removeCommentTooltip();
        searchControl = null;
        const bar = document.getElementById(BAR_ID);
        if (bar) bar.remove();
        document.querySelectorAll(`[${INJECTED_ATTR}="1"]`).forEach((el) => el.remove());
        document.querySelectorAll(`[${HIDE_ATTR}="1"]`).forEach((el) => el.removeAttribute(HIDE_ATTR));
        document.querySelectorAll(`[${GRID_MARK_ATTR}="1"]`).forEach((el) => el.removeAttribute(GRID_MARK_ATTR));
        document.querySelectorAll(`[${CARD_MARK_ATTR}="1"]`).forEach((el) => el.removeAttribute(CARD_MARK_ATTR));
        currentQuery = "";
        visibleMatchLimit = getRenderBatchSize();
        currentChannelId = null;
        filterPillGroupCache = null;
        stopActiveFetch();
    }

    function isOurNode(node) {
        if (!node || node.nodeType !== 1) return false;
        if (node.id === BAR_ID) return true;
        if (node.getAttribute && node.getAttribute(INJECTED_ATTR) === "1") return true;
        if (node.getAttribute && node.getAttribute(LOAD_MORE_ATTR) === "1") return true;
        if (node.getAttribute && node.getAttribute(COMMENT_ICON_ATTR) === "1") return true;
        if (node.getAttribute && node.getAttribute(COMMENT_TOOLTIP_ATTR) === "1") return true;
        if (node.getAttribute && node.getAttribute(COMMENT_VIDEO_ATTR)) return true;
        if (typeof node.closest === "function") {
            if (node.closest(`#${BAR_ID}`)) return true;
            if (node.closest(`[${INJECTED_ATTR}="1"]`)) return true;
            if (node.closest(`[${LOAD_MORE_ATTR}="1"]`)) return true;
            if (node.closest(`[${COMMENT_ICON_ATTR}="1"]`)) return true;
            if (node.closest(`[${COMMENT_TOOLTIP_ATTR}="1"]`)) return true;
            if (node.closest(`[${COMMENT_VIDEO_ATTR}]`)) return true;
        }
        return false;
    }

    function isIgnorableMutationNode(node) {
        return node.nodeType !== 1 || isOurNode(node);
    }

    function isOurMutation(m) {
        if (loadMoreControl) {
            const { wrap, button } = loadMoreControl;
            if (m.target === wrap && wrap.firstElementChild !== button) return false;
            if (m.target === currentGrid && wrap.parentElement !== currentGrid) return false;
        }
        if (
            searchControl &&
            m.removedNodes?.length &&
            (!searchControl.bar.isConnected || !ownsSearchBar(searchControl.bar))
        )
            return false;
        const binding = resultBindings.get(m.target);
        if (binding?.icon && binding.icon.parentElement !== m.target) return false;
        if (isOurNode(m.target)) return true;
        const added = m.addedNodes || [];
        const removed = m.removedNodes || [];
        if (!added.length && !removed.length) {
            if (
                m.type === "attributes" &&
                (m.attributeName === HIDE_ATTR ||
                    m.attributeName === CARD_MARK_ATTR ||
                    m.attributeName === INJECTED_ATTR ||
                    m.attributeName === LOAD_MORE_ATTR)
            ) {
                return true;
            }
            return false;
        }
        for (const n of added) {
            if (m.target === currentGrid && n.getAttribute?.(INJECTED_ATTR) === "1" && !resultBindings.has(n))
                return false;
            if (!isIgnorableMutationNode(n)) return false;
        }
        for (const n of removed) {
            if (!isIgnorableMutationNode(n)) return false;
        }
        return true;
    }

    function runScheduledMount() {
        if (!isFeatureEnabled() || !isVideosTab()) {
            removeBarIfMounted();
            return;
        }
        ensureBarMounted();
    }

    function schedule() {
        if (!isFeatureEnabled()) {
            removeBarIfMounted();
            return;
        }
        if (!isVideosTab()) {
            removeBarIfMounted();
            return;
        }
        scheduleThrottledMount();
    }

    function isVideoTabChange(mutation) {
        return mutation.type === "attributes" && mutation.target.matches('#videos-PANEL [role="tab"]');
    }

    function startObserver() {
        if (observer) return;
        themeObserver = new MutationObserver(() => {
            const bar = document.getElementById(BAR_ID);
            if (bar?.parentElement && bar.dataset.mode === "inline") syncBarWithHostUi(bar, bar.parentElement);
        });
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
        let urlChanged = false;
        observer = createMutationObserverSync({
            feature: "영상 검색",
            target: () => document.body || document.documentElement,
            options: { childList: true, subtree: true, attributeFilter: ["aria-selected"] },
            onMutations: (mutations) => {
                urlChanged = location.href !== lastUrl;
                if (urlChanged) {
                    lastUrl = location.href;
                    const newChannel = getChannelIdFromUrl();
                    if (newChannel !== currentChannelId) removeBar();
                }
                // 탭 선택과 원본 카드 교체 사이에도 이전 결과를 한 프레임 더 보여 주지 않는다.
                if (currentChannelId && (urlChanged || mutations.some(isVideoTabChange)))
                    syncVideoSelection(currentChannelId);
            },
            shouldIgnoreMutations(mutations) {
                if (urlChanged) return false;
                if (!isVideosTab()) return true;
                const sidebar = document.getElementById("sidebar");
                const separateSidebar =
                    sidebar &&
                    currentGrid?.isConnected &&
                    document.getElementById(BAR_ID) &&
                    !sidebar.contains(currentGrid) &&
                    !currentGrid.contains(sidebar);
                return mutations.every((m) =>
                    m.type === "attributes"
                        ? !isVideoTabChange(m)
                        : (separateSidebar && sidebar.contains(m.target)) || isOurMutation(m)
                );
            },
            shouldSchedule: () => {
                if (!isFeatureEnabled() || !isVideosTab()) {
                    if (urlChanged) removeBarIfMounted();
                    return false;
                }
                return true;
            },
            schedule,
        });
    }

    function removeCommentSurfaces() {
        if (commentAlignFrame) {
            cancelAnimationFrame(commentAlignFrame);
            commentAlignFrame = 0;
        }
        removeCommentTooltip();
        document.querySelectorAll(`[${COMMENT_ICON_ATTR}="1"]`).forEach((el) => el.remove());
    }

    function stopObserver() {
        if (!observer) return;
        themeObserver?.disconnect();
        themeObserver = null;
        observer.disconnectAll?.();
        observer.disconnect();
        observer = null;
    }

    function installRouteListeners() {
        if (routeListenersInstalled) return;
        routeListenersInstalled = true;
        removePageChangeDetection = startPageChangeDetection(schedule);
    }

    function uninstallRouteListeners() {
        if (!routeListenersInstalled) return;
        routeListenersInstalled = false;
        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }
    }

    function installRuntime() {
        if (runtimeInstalled) return;
        runtimeInstalled = true;
        startObserver();
        installRouteListeners();
        schedule();
    }

    function teardownRuntime() {
        runtimeInstalled = false;
        stopActiveFetch();
        removeBarIfMounted();
        removeCommentTooltip();
        stopObserver();
        uninstallRouteListeners();
    }

    function applyOptions(options) {
        const wasEnabled = isFeatureEnabled();
        const wasCommentEnabled = isCommentSearchEnabled();
        const previousOptions = featureOptions;
        featureOptions = options;

        // The repository cache outlives tab changes and OFF, and previousOptions is consumed here, so data built
        // under the old limits is invalidated before any early return below.
        const videoPageLimitChanged = previousOptions.videoSearchMaxPages !== options.videoSearchMaxPages;
        if (videoPageLimitChanged) {
            repository.clearIndex();
        }

        const commentBatchSizeChanged =
            previousOptions.videoSearchCommentMaxVideos !== options.videoSearchCommentMaxVideos;
        const commentLimitsChanged =
            previousOptions.videoSearchCommentMaxPagesPerVideo !== options.videoSearchCommentMaxPagesPerVideo ||
            previousOptions.videoSearchCommentDelayMs !== options.videoSearchCommentDelayMs;

        if (commentLimitsChanged) {
            cancelCommentSearch();
            repository.resetComments();
        }

        if (!isFeatureEnabled()) {
            teardownRuntime();
            return;
        }

        installRuntime();

        if (!isVideosTab()) {
            removeBarIfMounted();
            return;
        }

        if (!wasEnabled) {
            visibleMatchLimit = getRenderBatchSize();
        }

        if (previousOptions.videoSearchRenderBatchSize !== options.videoSearchRenderBatchSize) {
            visibleMatchLimit = getRenderBatchSize();
        }

        if (wasCommentEnabled && !isCommentSearchEnabled()) {
            cancelCommentSearch();
            removeCommentSurfaces();
        }

        if (
            (!wasCommentEnabled || videoPageLimitChanged || commentLimitsChanged || commentBatchSizeChanged) &&
            currentGrid?.isConnected &&
            isCommentSearchEnabled() &&
            hasActiveQuery()
        ) {
            scheduleCommentSearch();
        }

        if (hasActiveQuery() && currentChannelId && currentGrid?.isConnected) {
            const entry = getEntry();
            if (shouldStartIndexBuild(entry)) buildIndex(currentChannelId);
        }

        schedule();
    }

    bindFeatureOptions(applyOptions);

    onReady(() => {
        if (isFeatureEnabled()) installRuntime();
    });
})();
