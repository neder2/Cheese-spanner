/**
 * features/categoryTools.js — 목록의 검색·필터와 배지, 독립 설정인 전체 라이브 집계를 표시한다.
 *
 * 동작 위치: /lives (전체 라이브) 및 /category/:categoryType/:categoryId/(lives|videos|clips) 라우트의 탭·정렬 줄.
 * 하는 일:
 *   - 전체 라이브의 방송 수·시청자 합계를 검색·필터와 독립적으로 표시하고 공유 조회의 소비자 수명을 관리한다.
 *   - /lives에서 직접 선택한 카테고리 제외를 프로필에 보관하고 현재 카드 정체성과 여러 탭의 최신 목록으로 판정한다.
 *   - 탭/정렬 줄 옆에 검색 입력과 필터(팔로워 수, 조회수/시청자 수, 진행 시간의 전체·이상·이하·범위) 버튼이 있는 툴바를,
 *     그 줄 아래에 적용 중인 조건 칩·모두 해제·결과 수를 보여 주는 적용 조건 줄을 DOM에 삽입한다.
 *   - 검색어와 숫자 조건을 이 탭의 사이트 sessionStorage에 목록 주소별로 두고 돌아오거나 새로고침하면 되살린다.
 *   - Chzzk API(v1/v2 lives, videos, clips, channels)에서 메타데이터를 페이지네이션으로 받아 캐싱하고,
 *     검색어/필터 조건에 맞는 카드를 기존 DOM 카드를 템플릿 삼아 추가로 주입한 뒤 조건에 안 맞는 카드는 숨긴다.
 *   - 검색 결과 카드는 24개 단위로 추가하고 바닥 근처에서 이어서 표시한다. 썸네일은 브라우저 지연 로딩을 사용한다.
 *   - 화면 근처 채널의 팔로워 수를 결과 표시와 별도로 조회해 프로필 이미지 옆에 배지로 표시하고, 라이브 카드에는
 *     방송 경과 시간 배지를 썸네일 위에 표시한다(1초 간격 갱신).
 *   - MutationObserver와 scroll 이벤트로 라우트 변화·무한 스크롤을 감지해 자동으로 다음 메타데이터 페이지를 불러온다.
 *   - 옵션 변경 시(bindFeatureOptions) 런타임을 설치/해체하고 배지·툴바 상태를 다시 동기화한다.
 * 의존: 전역 CheeseSpannerSettings.normalizeOptions/bindFeatureOptions, CheeseSpanner.categoryToolsFilterModel,
 *   CheeseSpanner.categoryToolsRepository/categoryToolsSearchController, 전역 CheeseSpanner.utils
 *   (createMutationObserverSync, createThrottledDomSync, fetchJson, normSpace, normalizeChzzkImageUrl,
 *   normalizeCompact, onReady, parseChzzkDate, setLoadingReason, sleep, startPageChangeDetection, touchMapEntry, injectStyleOnce).
 * 옵션 키: categoryToolsEnabled, globalLiveCountEnabled, categoryToolsMaxMetadataPages, categoryToolsHideGlobalTagSearch,
 *   categoryToolsFollowerBadgesEnabled, categoryToolsLiveElapsedEnabled, categoryToolsExclusionsEnabled,
 *   categoryToolsFollowerFilterPreset1~6, categoryToolsViewFilterPreset1~6, categoryToolsDurationFilterPreset1~6,
 *   categoryToolsFollowerFetchMaxPerPass, categoryToolsFollowerFetchConcurrency, categoryToolsFollowerFetchDelayMs.
 * DOM 마커: id cheese-spanner-category-tools(바), cheese-spanner-category-filter-menu(필터 메뉴),
 *   cheese-spanner-category-filter-chips(적용 조건 줄),
 *   cheese-spanner-category-tools-fallback(정렬 줄을 못 찾을 때 대체 호스트), cheese-spanner-category-tools-style;
 *   data-bcgt-* 프리픽스 속성들(카드/주입/숨김/순서/배지 마킹용).
 * 구조 (위→아래 순서):
 *   - 상수/전역 상태, CheeseSpanner.utils 구조분해, 옵션 게터 함수들.
 *   - 라우트 판별(getRoute)과 탭 줄·정렬 줄·콘텐츠 좌표 탐색 함수들.
 *   - 카드 링크/그리드 탐색과 카드 엔트리 생성(findGrid, getCardEntries 등).
 *   - repository.js가 소유하는 메타데이터·팔로워 조회를 화면의 대상 ID와 연결한다.
 *   - 종류별 필터 상태(filterStates의 mode·min·max)와 검색 단어, 팔로워 배지 갱신 대상 DOM을 관리한다.
 *   - 필터 모델(categoryTools/filterModel.js)의 모드·조건 문구·검색 단어·탭 기록 계산을 이용한 필터 메뉴
 *     빌드(buildMenu)와 위치 계산(positionMenu), 적용 조건 줄(syncAppliedConditions)과 탭 기록 저장·복원.
 *   - 주입 카드 생성(buildInjectedCard/buildInjectedLiveCard)과 팔로워·경과시간 배지 동기화.
 *   - 툴바 빌드/마운트(buildToolbar, mountToolbar)와 메인 적용 루프(applyTools).
 *     searchController.js는 다음 페이지 탐색·대기·취소를 소유하고 화면은 스크롤 여유를 전달한다.
 *   - MutationObserver 설정(startObserver)과 전역 리스너 설치/해체, 런타임 설치/해체(installRuntime/teardownRuntime).
 *   - 옵션 변경 반영(applyOptions)과 초기 구동(bindFeatureOptions, onReady).
 */
(() => {
    const BAR_ID = "cheese-spanner-category-tools";
    const MENU_ID = "cheese-spanner-category-filter-menu";
    const GLOBAL_FALLBACK_ID = "cheese-spanner-category-tools-fallback";
    const STYLE_ID = "cheese-spanner-category-tools-style";
    const TABS_ATTR = "data-bcgt-tabs";
    const GLOBAL_SORT_ATTR = "data-bcgt-global-sort";
    const CATEGORY_SUMMARY_HOST_ATTR = "data-bcgt-exclusion-host";
    const CARD_ATTR = "data-bcgt-card";
    const CARD_ID_ATTR = "data-bcgt-card-id";
    const INJECTED_ATTR = "data-bcgt-injected";
    const LIVE_ID_ATTR = "data-bcgt-live-id";
    const CHANNEL_ID_ATTR = "data-bcgt-channel-id";
    const LIVE_PREVIEW_HOST_ATTR = "data-bcgt-live-preview-host";
    const HIDE_ATTR = "data-bcgt-hide";
    const HIDDEN_TAG_SEARCH_ATTR = "data-bcgt-hidden-tag-search";
    const TAG_SEARCH_ANCHOR_ATTR = "data-bcgt-tag-search-anchor";
    const ORDER_ATTR = "data-bcgt-order";
    const EMPTY_ATTR = "data-bcgt-empty";
    const FOLLOWER_BADGE_ATTR = "data-bcgt-follower-badge";
    const FOLLOWER_BADGE_WRAP_ATTR = "data-bcgt-follower-wrap";
    const LIVE_ELAPSED_BADGE_ATTR = "data-bcgt-live-elapsed-badge";
    const LIVE_THUMB_HOST_ATTR = "data-bcgt-live-thumb-host";
    // CSS가 진행 시간 배지를 보여 주는 조건(썸네일 호버·초점)과 같아야 한다.
    const ACTIVE_LIVE_ELAPSED_BADGE_SELECTOR = [":hover", ":focus-within"]
        .map((state) => `[${LIVE_THUMB_HOST_ATTR}="1"]${state} [${LIVE_ELAPSED_BADGE_ATTR}="1"]`)
        .join(", ");
    const GLOBAL_SORT_LABELS = Object.freeze({
        인기: "인기",
        시청자순: "인기",
        시청자역순: "시청자역순",
        최신: "최신",
        최신순: "최신",
        추천: "추천",
        추천순: "추천",
    });
    // 정렬 버튼은 페이지 머리 부분에만 있다. 확장이 위에 끼운 줄의 높이는 빼고 비교한다.
    const GLOBAL_SORT_MAX_TOP_PX = 220;
    const DEFAULT_PROFILE_IMAGE_URL =
        "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2080%2080'%3E%3Crect%20width='80'%20height='80'%20rx='40'%20fill='%23E7EAEE'/%3E%3Ccircle%20cx='40'%20cy='31'%20r='14'%20fill='%239DA5B6'/%3E%3Cpath%20d='M18%2068c3-15%2015-24%2022-24s19%209%2022%2024'%20fill='%239DA5B6'/%3E%3C/svg%3E";
    const APPLIED_CONDITIONS_ID = "cheese-spanner-category-filter-chips";
    const SEARCH_HINT_ID = "cheese-spanner-category-search-hint";
    // 검색어·숫자·등급 조건은 이 탭의 사이트 sessionStorage에 목록 주소별로 둔다(탭을 닫으면 사라진다).
    const LIST_FILTER_SESSION_KEY = "betterChzzkListFilterSession";
    let currentQuery = "";
    let filterStates = null;
    let durationFilterAvailable = true;
    let streamerGrades = [];
    // 방송을 보고 돌아와 이전 조건을 되살린 뒤 사용자가 아직 조건을 바꾸지 않은 상태.
    let restoredConditionsPending = false;
    // 도구를 떼거나 목록 주소가 바뀌어 메모리 조건을 비운 뒤, 다음 장착에서 탭 기록을 다시 읽어야 하는 상태.
    let listFiltersNeedRestore = true;
    let searchTermsCache = { query: null, terms: null };
    let observer = null;
    let themeObserver = null;
    let applying = false;
    let applyQueued = false;
    let applyGeneration = 0;
    let lastUrl = location.href;
    let lastRouteKey = "";
    let liveListRefreshedAt = 0;
    let orderCounter = 0;
    let lastFollowerRefreshRouteKey = "";
    let lastFollowerRefreshRows = [];
    let menuPositionFrame = 0;
    let toolbarRescueFrame = 0;
    let toolbarRescueGeneration = 0;
    // 툴바가 보이지 않아 대체 위치로 옮긴 정렬 줄. 같은 줄이면 다음 적용도 대체 위치를 써서 왕복하지 않는다.
    let toolbarRescuedSortLine = null;
    let searchApplyTimer = 0;
    let liveElapsedTimer = 0;
    let durationFilterRefreshTimer = 0;
    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let featureOptionsReady = false;
    let viewFilterSnapshotKey = "";
    let viewFilterSnapshotIds = new Set();
    let viewFilterSnapshotOrder = new Map();
    let viewFilterSnapshotNextOrder = 0;
    let lastUserScrollAt = 0;
    let ignoreScrollTrackingUntil = 0;
    let lastListStateKey = "";
    let cachedGrid = null;
    let cachedGridKey = "";
    let globalSortControlCache = [];
    // 마지막으로 확인한 전체 라이브 정렬. 정렬 버튼을 잠시 못 읽어도 인기순으로 단정하지 않게 쓴다.
    // staleKey는 정렬을 누른 순간 버튼에 보이던 이전 선택이다. 사이트가 새 선택을 그리기 전 읽은
    // 그 값은 지금 판정에만 쓰고 기억을 덮지 않는다.
    let confirmedGlobalSort = { routeKey: "", key: "", staleKey: "" };
    const tabLineCache = new Map();
    // 카드 링크의 카테고리·태그 해석은 href 문자열에만 달려 있어 문자열마다 한 번만 한다.
    const HREF_PARSE_CACHE_LIMIT = 2000;
    const categoryHrefCache = new Map();
    const tagHrefCache = new Map();
    let cardHrefMemo = null;
    let tagSearchHiddenHost = null;
    let tagSearchAnchor = null;
    let runtimeInstalled = false;
    let globalListenersInstalled = false;
    let removePageChangeDetection = null;
    let injectedRenderKey = "";
    let injectedRenderLimit = 24;
    let pendingInjectedRender = false;
    let categoryState = null;
    let categoryKeys = new Set();
    let categoryTagKeys = new Set();
    let categoryStateEpoch = 0;
    let categoryStoreGeneration = 0;
    let categoryReadGeneration = 0;
    const CATEGORY_ENTRY_RETRY_DELAYS = [200, 800, 1800];
    let categoryReadRetryTimer = 0;
    let categoryStoreLoading = false;
    let categoryStoreError = null;
    let categorySubscription = null;
    let removeCategoryListener = null;
    let categoryStateRestored = false;
    const CATEGORY_ADD_ID = "cheese-spanner-category-add-panel";
    const CATEGORY_SUMMARY_ID = "cheese-spanner-category-exclusions";
    const CATEGORY_APPLY_KEY = Symbol("setApplied");
    const TAG_RESULTS_PER_PAGE = 50;
    let categorySummaryHost = null;
    let categoryAddView = null;
    let categorySummaryView = null;
    let categorySearchGeneration = 0;
    let documentEnded = false;
    const categoryPending = new Map();
    const injectedCategoryBindings = new WeakMap();
    const {
        MESSAGE_TYPE: CATEGORY_MESSAGE_TYPE,
        STORAGE_KEY: CATEGORY_STORAGE_KEY,
        TAG_TYPE: CATEGORY_TAG_TYPE,
        categoryKey,
        normalizeCategory,
        tagMatchKey,
        createTagExclusion,
        isTagExclusion,
        normalizeState: normalizeCategoryState,
        createEmptyState: createEmptyCategoryState,
    } = CheeseSpanner.categoryExclusions;

    // 검색/필터 자동 탐색은 화면 아래 여유가 생기면 멈췄다가 바닥 근처에서 이어서 탐색한다.
    const AUTO_LOAD_BOTTOM_MARGIN_PX = 600;
    const AUTO_LOAD_SCROLL_THROTTLE_MS = 200;
    const BADGE_SCROLL_THROTTLE_MS = 700;
    const UI_YIELD_EVERY_ITEMS = 24;
    const INJECTED_RENDER_BATCH_SIZE = 24;

    const loadingReasons = new Set();
    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        createThrottledDomSync,
        fetchJson,
        normSpace,
        normalizeChzzkImageUrl,
        normalizeCompact: normalize,
        onReady,
        parseChzzkDate,
        setLoadingReason,
        sleep,
        startPageChangeDetection,
        touchMapEntry,
    } = CheeseSpanner.utils;
    const {
        FILTER_KINDS,
        STREAMER_GRADES,
        STREAMER_GRADE_LABELS,
        normalizeStreamerGrades,
        passesCountRange,
        parseFilterInputForKind,
        formatFilterInputForKind,
        getFilterPresetValues,
        createFilterState,
        effectiveRange,
        isActiveRange,
        setFilterMode,
        setFilterSingleValue,
        setFilterRangeValue,
        formatConditionValue,
        formatConditionLabel,
        normalizeSearchText,
        parseSearchTerms,
        hasSearchTerms,
        matchesSearchTerms,
        removeSearchTerm,
        readListFilterSession,
        writeListFilterRoute,
        passesCategoryExclusions,
        passesTagExclusions,
    } = CheeseSpanner.categoryToolsFilterModel;
    filterStates = createFilterStates();
    const { routeKey, listAddressKey } = CheeseSpanner.categoryToolsRepository;
    const dataRepository = CheeseSpanner.categoryToolsRepository.createRepository({
        fetchJson,
        touchMapEntry,
        onRetryReady(key) {
            if (isFeatureEnabled() && routeKey(getMetadataRoute()) === key) scheduleApply();
        },
        onHydrationNeeded() {
            if (!isFeatureEnabled() || !getRoute()) return;
            if (hasFollowerFilter()) scheduleApply();
            else void refreshFollowerHydrationRows();
        },
        onFollowerLoading: (on) => setLoading(on, "followers"),
    });
    const { ensureMetadata, readFollowerCache, clearFollowerHydrationTimer } = dataRepository;
    let liveCountGeneration = 0;
    let liveCountStarted = false;
    let liveCountLabel = "시청자 10명 이상 · 집계 중…";
    let liveCountTitle = "전체 방송 목록 기준(검색·필터와 무관).";

    function resetGlobalLiveCount() {
        liveCountGeneration++;
        liveCountStarted = false;
        liveCountLabel = "시청자 10명 이상 · 집계 중…";
        liveCountTitle = "전체 방송 목록 기준(검색·필터와 무관).";
        dataRepository.cancelGlobalLiveCount();
    }

    function syncGlobalLiveCount(route) {
        let label = document.querySelector(`#${BAR_ID} .bcgt-live-count`);
        if (!isGlobalLiveCountEnabled(route)) {
            label?.remove();
            return;
        }
        const bar = document.getElementById(BAR_ID);
        if (!label && bar) {
            label = document.createElement("span");
            label.className = "bcgt-live-count";
            label.setAttribute("aria-live", "polite");
            bar.prepend(label);
        }
        if (!label) return;
        label.hidden = false;
        if (label.textContent !== liveCountLabel) label.textContent = liveCountLabel;
        if (label.title !== liveCountTitle) label.title = liveCountTitle;
        if (liveCountStarted) return;
        liveCountStarted = true;
        const generation = liveCountGeneration;
        void dataRepository.countGlobalLives().then(
            ({ count, totalViewers, measuredAt }) => {
                if (
                    generation !== liveCountGeneration ||
                    !isGlobalLiveCountEnabled() ||
                    routeKey(getRoute()) !== routeKey(route)
                )
                    return;
                liveCountLabel = `시청자 10명 이상 · 방송 ${count.toLocaleString("ko-KR")}개 · 시청자 합계 ${totalViewers.toLocaleString("ko-KR")}명`;
                liveCountTitle = `전체 방송 목록 기준 · ${new Date(measuredAt).toLocaleTimeString("ko-KR")} 집계 · 검색·필터와 무관. 방송별 동시 시청자 합계(중복 시청자 포함).`;
                syncGlobalLiveCount(route);
            },
            () => {
                if (
                    generation !== liveCountGeneration ||
                    !isGlobalLiveCountEnabled() ||
                    routeKey(getRoute()) !== routeKey(route)
                )
                    return;
                liveCountLabel = "방송 수 집계 실패";
                liveCountTitle = "전체 방송 탭 재진입 시 다시 집계.";
                syncGlobalLiveCount(route);
            }
        );
    }
    const metadataSearchController = CheeseSpanner.categoryToolsSearchController.createSearchController({
        repository: dataRepository,
        onApply: scheduleApply,
        onLoading: (on) => setLoading(on, "metadata"),
        isRouteCurrent: (route) =>
            isFeatureEnabled() && isAutoLoadActive() && routeKey(getMetadataRoute()) === routeKey(route),
        hasScrollRoom: hasPendingScrollRoom,
    });
    const scheduleThrottledApply = createThrottledDomSync(runScheduledApply, 160);
    const stopIfContextLost = createContextLossGuard(() => handleDocumentEnd({ persisted: false }));

    function isFeatureEnabled() {
        return featureOptionsReady && featureOptions.categoryToolsEnabled;
    }

    function isGlobalLiveCountEnabled(route = getRoute()) {
        return featureOptionsReady && featureOptions.globalLiveCountEnabled && route?.scope === "global-lives";
    }

    function isRuntimeEnabled() {
        return featureOptionsReady && (isFeatureEnabled() || featureOptions.globalLiveCountEnabled);
    }

    function shouldApplyTools() {
        return !documentEnded && Boolean(getRoute()) && (isFeatureEnabled() || isGlobalLiveCountEnabled());
    }

    function isCategoryExclusionRoute() {
        return (
            !documentEnded &&
            isFeatureEnabled() &&
            featureOptions.categoryToolsExclusionsEnabled &&
            getRoute()?.scope === "global-lives"
        );
    }

    function hasCategoryExclusions() {
        return (
            isCategoryExclusionRoute() &&
            categoryState !== null &&
            categoryState.applied !== false &&
            categoryKeys.size > 0
        );
    }

    function isContextInvalidatedError(error) {
        return (
            /Extension context invalidated/i.test(String(error?.message || error || "")) ||
            (Boolean(globalThis.chrome?.runtime) &&
                Object.hasOwn(globalThis.chrome.runtime, "id") &&
                !globalThis.chrome.runtime.id)
        );
    }

    function categoryErrorText(error) {
        if (!error) return "";
        if (error.code === "context-invalidated") return "확장이 새로고침되어 페이지 새로고침이 필요해요.";
        if (error.code === "limit-reached") return "카테고리는 최대 100개까지 제외 가능. 기존 항목 해제 후 재선택.";
        if (error.code === "invalid-stored-state" || error.code === "unsupported-version")
            return "제외 목록 확인 실패(기존 목록 보존됨, 다시 불러오기 가능).";
        return error.kind === "get" ? "제외 목록 불러오기 실패." : "제외 목록 변경사항 저장 실패. 다시 시도해 주세요.";
    }

    function sendCategoryOperation(operation) {
        return new Promise((resolve, reject) => {
            try {
                if (typeof globalThis.chrome?.runtime?.sendMessage !== "function") {
                    reject(new Error("storage-unavailable"));
                    return;
                }
                if (Object.hasOwn(globalThis.chrome.runtime, "id") && !globalThis.chrome.runtime.id) {
                    reject(new Error("context-invalidated"));
                    return;
                }
                chrome.runtime.sendMessage({ type: CATEGORY_MESSAGE_TYPE, version: 1, operation }, (response) => {
                    const error = chrome.runtime.lastError;
                    if (error || response == null) {
                        reject(
                            new Error(isContextInvalidatedError(error) ? "context-invalidated" : "message-unavailable")
                        );
                        return;
                    }
                    const state = response?.ok === true ? normalizeCategoryState(response.state) : null;
                    if (!state) {
                        reject(
                            new Error(
                                response?.ok === false && typeof response.error === "string"
                                    ? response.error
                                    : "invalid-stored-state"
                            )
                        );
                        return;
                    }
                    resolve(state);
                });
            } catch (error) {
                reject(new Error(isContextInvalidatedError(error) ? "context-invalidated" : "message-unavailable"));
            }
        });
    }

    function acceptCategoryState(state) {
        if (documentEnded || (categoryStateRestored && categoryState && state.revision < categoryState.revision))
            return;
        // 구독을 쉬는 동안 키가 삭제·재생성될 수 있어 새 구독의 첫 정상 자료부터 revision을 비교한다.
        categoryStateRestored = true;
        const changed = JSON.stringify(categoryState) !== JSON.stringify(state);
        categoryState = state;
        categoryKeys = new Set(state.categories.map(categoryKey));
        categoryTagKeys = new Set(
            state.categories.filter(isTagExclusion).map((category) => tagMatchKey(category.categoryId))
        );
        categoryTagKeys.delete("");
        categoryStoreError = null;
        categoryStoreLoading = false;
        if (changed) categoryStateEpoch++;
        if (!isCategoryExclusionRoute()) return;
        updateUiState();
        if (changed) scheduleApply();
    }

    function cancelCategoryReadRetry() {
        if (categoryReadRetryTimer) window.clearTimeout(categoryReadRetryTimer);
        categoryReadRetryTimer = 0;
    }

    function readCategoryState(entryAttempt = -1) {
        cancelCategoryReadRetry();
        if (!isCategoryExclusionRoute()) return;
        const generation = ++categoryReadGeneration;
        const storeGeneration = categoryStoreGeneration;
        const subscription = categorySubscription;
        // 읽는 동안 다른 탭에서 정상 목록을 받았다면 늦게 도착한 실패로 경고를 띄우지 않는다.
        const stateAtRequest = categoryState;
        categoryStoreLoading = true;
        categoryStoreError = null;
        syncCategoryAdd();
        void sendCategoryOperation({ kind: "get" }).then(
            (state) => {
                if (
                    generation !== categoryReadGeneration ||
                    storeGeneration !== categoryStoreGeneration ||
                    subscription !== categorySubscription ||
                    !isCategoryExclusionRoute()
                )
                    return;
                categoryStoreLoading = false;
                acceptCategoryState(state);
                syncCategoryAdd();
            },
            (error) => {
                if (
                    generation !== categoryReadGeneration ||
                    storeGeneration !== categoryStoreGeneration ||
                    subscription !== categorySubscription ||
                    categoryState !== stateAtRequest ||
                    !isCategoryExclusionRoute()
                )
                    return;
                const transient = ["untrusted-sender", "message-unavailable", "storage-read-failed"].includes(
                    error.message
                );
                if (
                    transient &&
                    entryAttempt >= 0 &&
                    !categoryStateRestored &&
                    entryAttempt < CATEGORY_ENTRY_RETRY_DELAYS.length
                ) {
                    categoryReadRetryTimer = window.setTimeout(() => {
                        if (generation === categoryReadGeneration && subscription === categorySubscription)
                            readCategoryState(entryAttempt + 1);
                    }, CATEGORY_ENTRY_RETRY_DELAYS[entryAttempt]);
                    return;
                }
                categoryStoreLoading = false;
                categoryStoreError = { kind: "get", code: error.message, retryOnShow: transient && entryAttempt >= 0 };
                syncCategoryAdd();
            }
        );
    }

    function handleCategoryStorageChange(changes, areaName) {
        if (!categorySubscription || areaName !== "local" || !Object.hasOwn(changes, CATEGORY_STORAGE_KEY)) return;
        if (categoryReadRetryTimer) {
            cancelCategoryReadRetry();
            categoryReadGeneration++;
            categoryStoreLoading = false;
        }
        const value = changes[CATEGORY_STORAGE_KEY]?.newValue;
        if (value === undefined) {
            categoryStoreGeneration++;
            categoryReadGeneration++;
            categoryStoreLoading = false;
            categoryPending.clear();
            categoryState = null;
            acceptCategoryState(createEmptyCategoryState());
            return;
        }
        const state = normalizeCategoryState(value);
        if (!state) {
            categoryStoreGeneration++;
            categoryReadGeneration++;
            categoryStoreLoading = false;
            categoryPending.clear();
            categoryStoreError = { kind: "get", code: "invalid-stored-state" };
            syncCategoryAdd();
            return;
        }
        acceptCategoryState(state);
    }

    function syncCategoryExclusionRuntime() {
        if (!isCategoryExclusionRoute()) {
            stopCategoryExclusionRuntime();
            return;
        }
        if (categorySubscription) return;
        const subscription = (changes, areaName) => {
            if (categorySubscription === subscription) handleCategoryStorageChange(changes, areaName);
        };
        categorySubscription = subscription;
        categoryStateRestored = false;
        removeCategoryListener = CheeseSpanner.utils.startStorageChangeListener(subscription, "local");
        readCategoryState(0);
    }

    function stopCategoryExclusionRuntime() {
        cancelCategoryReadRetry();
        removeCategoryListener?.();
        removeCategoryListener = null;
        categorySubscription = null;
        categoryStateRestored = false;
        categoryPending.clear();
        categoryReadGeneration++;
        categoryStoreLoading = false;
        closeCategoryAdd();
    }

    function mutateCategory(category, kind, view, row, event) {
        const key = categoryKey(category);
        if (
            !event.isTrusted ||
            event.currentTarget !== row.button ||
            row.button.disabled ||
            !(kind === "remove" && view === categorySummaryView
                ? isCategoryExclusionRoute() &&
                  view.root.isConnected &&
                  document.getElementById(CATEGORY_SUMMARY_ID) === view.root
                : view === categoryAddView && isCurrentCategoryAdd(view)) ||
            !view.root.contains(row.button) ||
            view[`${kind === "add" ? "result" : "selected"}Rows`].get(key) !== row ||
            !categoryState ||
            categoryPending.has(key)
        )
            return;
        if (kind === "add" && categoryKeys.has(key)) return;
        if (kind === "remove" && !categoryKeys.has(key)) return;
        const operation =
            kind === "add"
                ? { kind, category: normalizeCategory(category) }
                : { kind, categoryType: category.categoryType, categoryId: category.categoryId };
        if (kind === "add" && document.activeElement === row.button) view.input.focus({ preventScroll: true });
        commitCategoryOperation(key, operation);
    }

    function commitCategoryOperation(key, operation, { onSuccess, onSettled } = {}) {
        const storeGeneration = categoryStoreGeneration;
        const subscription = categorySubscription;
        const token = {};
        categoryPending.set(key, token);
        categoryStoreError = null;
        syncCategoryAdd();
        void sendCategoryOperation(operation)
            .then(
                (state) => {
                    if (
                        documentEnded ||
                        storeGeneration !== categoryStoreGeneration ||
                        subscription !== categorySubscription
                    )
                        return;
                    acceptCategoryState(state);
                    onSuccess?.();
                },
                (error) => {
                    if (
                        documentEnded ||
                        storeGeneration !== categoryStoreGeneration ||
                        subscription !== categorySubscription
                    )
                        return;
                    categoryStoreError = { kind: operation.kind, code: error.message };
                }
            )
            .finally(() => {
                if (categoryPending.get(key) === token) categoryPending.delete(key);
                if (
                    !documentEnded &&
                    storeGeneration === categoryStoreGeneration &&
                    subscription === categorySubscription
                ) {
                    onSettled?.();
                    syncCategoryAdd();
                }
            });
    }

    function handleCategoryAddKeydown(view, event) {
        if (event.key !== "Enter" || !event.isTrusted) return;
        if (event.isComposing || event.keyCode === 229) {
            // 한글 조합을 확정하는 Enter는 태그 추가로 쓰지 않는다. 확정 뒤 한 번 더 누르면 추가된다.
            view.compositionEnter = true;
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (
            event.currentTarget !== view.input ||
            event.repeat ||
            view.compositionEnter ||
            !isCurrentCategoryAdd(view) ||
            !categoryState
        )
            return;
        const typed = view.typed;
        const category = createTagExclusion(typed);
        if (!category) {
            view.searchStatus = typed.trim() ? "tag-invalid" : "idle";
            syncCategoryAdd();
            return;
        }
        const key = categoryKey(category);
        if (categoryPending.has(key)) return;
        if (categoryKeys.has(key)) {
            view.searchStatus = "tag-duplicate";
            syncCategoryAdd();
            return;
        }
        cancelCategoryAddSearch();
        view.results = [];
        view.tagResults = [];
        view.searchStatus = "tag-saving";
        commitCategoryOperation(
            key,
            { kind: "add", category },
            {
                onSuccess() {
                    if (!isCurrentCategoryAdd(view) || view.typed !== typed) return;
                    view.input.value = "";
                    view.typed = "";
                    view.addedTag = category.categoryValue;
                    view.searchStatus = "tag-added";
                },
                onSettled() {
                    if (view.searchStatus === "tag-saving") view.searchStatus = "idle";
                },
            }
        );
    }

    function isCurrentCategoryAdd(view) {
        return Boolean(
            view &&
            view === categoryAddView &&
            isCategoryExclusionRoute() &&
            view.menu.isConnected &&
            document.getElementById(CATEGORY_ADD_ID) === view.menu &&
            document.getElementById(CATEGORY_SUMMARY_ID) === categorySummaryView?.root &&
            view.menu.getAttribute("data-open") === "1" &&
            view.menu.contains(view.root)
        );
    }

    function cancelCategoryAddSearch() {
        categorySearchGeneration++;
        const view = categoryAddView;
        if (view?.timer) window.clearTimeout(view.timer);
        if (view) {
            view.timer = 0;
            view.controller?.abort();
            view.controller = null;
        }
        dataRepository.cancelCategorySearch();
    }

    function scheduleCategoryAddSearch(view) {
        cancelCategoryAddSearch();
        view.results = [];
        view.tagResults = [];
        view.tagLimit = TAG_RESULTS_PER_PAGE;
        const keyword = view.typed.trim();
        view.searchStatus = keyword ? "typing" : "idle";
        if (keyword.length > 100) view.searchStatus = "long";
        syncCategoryAdd();
        if (!keyword || keyword.length > 100 || !isCurrentCategoryAdd(view)) return;
        const generation = categorySearchGeneration;
        view.timer = window.setTimeout(() => {
            view.timer = 0;
            void searchCategoryAdd(view, keyword, generation);
        }, 300);
    }

    async function searchCategoryAdd(view, keyword, generation = categorySearchGeneration) {
        if (!isCurrentCategoryAdd(view) || view.typed.trim() !== keyword || generation !== categorySearchGeneration)
            return;
        const controller = new AbortController();
        view.controller = controller;
        view.searchStatus = "loading";
        syncCategoryAdd();
        const isCurrent = () =>
            generation === categorySearchGeneration &&
            !controller.signal.aborted &&
            isCurrentCategoryAdd(view) &&
            view.typed.trim() === keyword;
        let categories = [];
        let categoryStatus = "loading";
        let tagStatus = "tags-loading";
        const query = tagMatchKey(keyword);
        const searchText = normalizeSearchText(query);
        const matches = new Map();
        const publish = () => {
            if (!isCurrent()) return;
            const exact = matches.get(query);
            const tags = [...matches.values()].filter((tag) => tag !== exact);
            if (exact) tags.unshift(exact);
            view.tagResults = tags;
            view.results = categories;
            if (categoryStatus === "error" || tagStatus === "error") view.searchStatus = "error";
            else if (categoryStatus === "loading") view.searchStatus = "loading";
            else if (tagStatus !== "done") view.searchStatus = tagStatus;
            else view.searchStatus = tags.length || categories.length ? "success" : "empty";
            syncCategoryAdd();
            scheduleMenuPosition();
        };
        const addTags = (names) => {
            if (!isCurrent() || !query) return;
            const previousSize = matches.size;
            for (const name of names) {
                const key = tagMatchKey(name);
                if (!normalizeSearchText(key).includes(searchText) || matches.has(key)) continue;
                const tag = createTagExclusion(name);
                if (tag) matches.set(key, tag);
            }
            if (matches.size !== previousSize) publish();
        };
        // 최신·추천 등 현재 정렬의 원본 태그를 먼저 보여 주고, 열린 검색에서만 화면 밖 방송도 찾는다.
        if (query) {
            const cards = document.querySelectorAll(`[${CARD_ATTR}="1"]:not([${INJECTED_ATTR}="1"])`);
            addTags(Array.from(cards).flatMap(nativeCardTags));
        }
        await Promise.all([
            dataRepository
                .searchCategories(keyword, { signal: controller.signal })
                .then(
                    (results) => {
                        categories = results;
                        categoryStatus = "done";
                    },
                    () => {
                        categoryStatus = "error";
                    }
                )
                .then(publish),
            (query ? dataRepository.loadLiveTagCatalog(controller.signal, addTags) : Promise.resolve(true))
                .then(
                    (complete) => {
                        tagStatus = complete ? "done" : "more";
                    },
                    () => {
                        tagStatus = "error";
                    }
                )
                .then(publish),
        ]);
        if (isCurrent()) view.controller = null;
    }

    function syncCategoryRows(view, host, categories, mode) {
        const records = view[mode === "add" ? "resultRows" : "selectedRows"];
        const keys = new Set();
        for (const category of categories) {
            const key = categoryKey(category);
            keys.add(key);
            let row = records.get(key);
            if (!row) {
                const element = document.createElement("div");
                element.className = "bcgt-category-row";
                const name = document.createElement("span");
                name.className = "bcgt-category-name";
                // 제외 박스는 작게 유지하려고 유형을 화면 글자 대신 title로만 보여 준다.
                const type = mode === "add" ? document.createElement("span") : null;
                if (type) type.className = "bcgt-category-type";
                const button = document.createElement("button");
                button.type = "button";
                button.className = "bcgt-category-button";
                button.setAttribute(mode === "add" ? "data-category-add" : "data-category-remove", "");
                element.append(...[name, type, button].filter(Boolean));
                row = { element, name, type, button, category };
                records.set(key, row);
                button.addEventListener("click", (event) => mutateCategory(row.category, mode, view, row, event));
            }
            row.category = category;
            setText(row.name, isTagExclusion(category) ? `#${category.categoryValue}` : category.categoryValue);
            const typeLabel =
                category.categoryType === "GAME"
                    ? "게임"
                    : category.categoryType === "ETC"
                      ? "기타"
                      : category.categoryType === CATEGORY_TAG_TYPE
                        ? "태그"
                        : category.categoryType;
            if (row.type) {
                setText(
                    row.type,
                    isTagExclusion(category)
                        ? typeLabel
                        : typeLabel +
                              (Number.isSafeInteger(category.concurrentUserCount)
                                  ? ` · 시청자 ${category.concurrentUserCount.toLocaleString("ko-KR")}명`
                                  : " · 시청자 수 미확인")
                );
                row.type.title = row.type.textContent;
            } else {
                const title = `${category.categoryValue} · ${typeLabel}`;
                if (row.element.title !== title) row.element.title = title;
            }
            const pending = categoryPending.has(key);
            const selected = categoryKeys.has(key);
            row.button.disabled = !categoryState || pending || (mode === "add" && selected);
            const buttonName = isTagExclusion(category) ? `${category.categoryValue} 태그` : category.categoryValue;
            row.button.setAttribute("aria-label", `${buttonName} ${mode === "add" ? "제외" : "제외 해제"}`);
            row.button.setAttribute("aria-busy", pending ? "true" : "false");
            setText(
                row.button,
                pending
                    ? mode === "add"
                        ? "저장 중…"
                        : "해제 중…"
                    : mode === "add"
                      ? selected
                          ? "제외 중"
                          : "제외"
                      : "제외 해제"
            );
            if (host.children[keys.size - 1] !== row.element)
                host.insertBefore(row.element, host.children[keys.size - 1] || null);
        }
        for (const [key, row] of records) {
            if (keys.has(key)) continue;
            row.element.remove();
            records.delete(key);
        }
    }

    function setCategoryStatusText(element, text) {
        if (element.textContent !== text) element.textContent = text;
    }

    function releaseCategorySummaryHost() {
        categorySummaryHost?.removeAttribute(CATEGORY_SUMMARY_HOST_ATTR);
        categorySummaryHost = null;
    }

    function placeCategorySummary(root, bar, findHost) {
        let host = categorySummaryHost?.isConnected ? categorySummaryHost : null;
        // 정렬(인기·최신·추천) 줄을 찾으면 같은 줄 오른쪽에 두고, 찾지 못하면 검색 바 아래 줄로 둔다.
        // 문서 탐색은 툴바 장착 때와 줄이 떨어졌을 때만 해서 입력·상태 갱신마다 반복하지 않는다.
        if (!host && (findHost || !root.isConnected)) host = findGlobalSortLine();
        if (host !== categorySummaryHost) {
            releaseCategorySummaryHost();
            categorySummaryHost = host;
        }
        if (host) {
            if (host.getAttribute(CATEGORY_SUMMARY_HOST_ATTR) !== "1")
                host.setAttribute(CATEGORY_SUMMARY_HOST_ATTR, "1");
            if (root.getAttribute("data-placement") !== "sort-line") root.setAttribute("data-placement", "sort-line");
            if (host.lastElementChild !== root) host.appendChild(root);
            return;
        }
        if (root.hasAttribute("data-placement")) root.removeAttribute("data-placement");
        if (bar.nextElementSibling !== root) bar.after(root);
    }

    function syncCategorySummary({ findHost = false } = {}) {
        const bar = document.getElementById(BAR_ID);
        if (!bar || !isCategoryExclusionRoute()) {
            closeCategoryAdd();
            categoryAddView?.menu.remove();
            categoryAddView = null;
            categorySummaryView?.root.remove();
            categorySummaryView = null;
            releaseCategorySummaryHost();
            return;
        }
        if (!categorySummaryView) {
            categorySummaryView?.root.remove();
            const root = document.createElement("section");
            root.id = CATEGORY_SUMMARY_ID;
            root.className = "bcgt-category-summary";
            root.setAttribute("aria-label", "제외한 카테고리");
            root.innerHTML = `<span class="bcgt-category-summary-label">카테고리 제외</span>
<div class="bcgt-category-chips" data-category-selected></div>
<span class="bcgt-category-summary-status" data-category-store-status role="status"></span>
<button type="button" class="bcgt-category-button" data-category-store-retry hidden>제외 목록 다시 불러오기</button>
<div class="bcgt-category-actions">
  <button type="button" class="bcgt-category-button" data-category-add-open aria-label="카테고리·태그 제외 항목 추가" title="제외 항목 추가" aria-expanded="false"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M8 3v10M3 8h10"/></svg></button>
  <button type="button" class="bcgt-category-switch" role="switch" aria-label="저장한 제외 목록 적용" title="저장한 제외 목록 적용" aria-checked="true"><span aria-hidden="true"></span></button>
</div>`;
            const applySwitch = root.querySelector(".bcgt-category-switch");
            categorySummaryView = { root, applySwitch, selectedRows: new Map() };
            applySwitch.addEventListener("click", (event) => {
                if (
                    !event.isTrusted ||
                    !isCategoryExclusionRoute() ||
                    categorySummaryView?.applySwitch !== applySwitch ||
                    document.getElementById(CATEGORY_SUMMARY_ID) !== root ||
                    !root.contains(applySwitch) ||
                    !categoryStateRestored ||
                    !categoryState ||
                    categoryPending.has(CATEGORY_APPLY_KEY)
                )
                    return;
                closeCategoryAdd();
                commitCategoryOperation(CATEGORY_APPLY_KEY, {
                    kind: "setApplied",
                    applied: categoryState.applied === false,
                });
            });
            const button = root.querySelector("[data-category-add-open]");
            button.setAttribute("aria-controls", CATEGORY_ADD_ID);
            button.addEventListener("click", () => {
                if (categoryAddView?.menu.getAttribute("data-open") === "1") closeCategoryAdd();
                else {
                    closeMenu();
                    if (!categoryAddView) buildCategoryAddPanel();
                    categoryAddView.menu.setAttribute("data-open", "1");
                    button.setAttribute("aria-expanded", "true");
                    syncCategoryAdd();
                    scheduleMenuPosition();
                    categoryAddView.input.focus();
                }
            });
            root.querySelector("[data-category-store-retry]").addEventListener("click", (event) => {
                if (!isCategoryExclusionRoute() || categorySummaryView?.root !== root || !root.isConnected) return;
                if (categoryStoreError?.code === "context-invalidated") {
                    if (event.isTrusted) location.reload();
                    return;
                }
                readCategoryState();
            });
        }
        const view = categorySummaryView;
        placeCategorySummary(view.root, bar, findHost);
        const selected = categoryState?.categories || [];
        view.root.hidden = false;
        setAttributeIfChanged(view.applySwitch, "aria-checked", String(categoryState?.applied !== false));
        setAttributeIfChanged(
            view.applySwitch,
            "aria-disabled",
            String(!categoryStateRestored || categoryPending.has(CATEGORY_APPLY_KEY))
        );
        syncCategoryRows(view, view.root.querySelector(".bcgt-category-chips"), selected, "remove");
        for (const row of view.selectedRows.values()) {
            row.button.removeAttribute("data-category-remove");
            if (!row.button.hasAttribute("data-category-summary-remove"))
                row.button.setAttribute("data-category-summary-remove", "");
            setText(row.button, categoryPending.has(categoryKey(row.category)) ? "…" : "×");
        }
        setCategoryStatusText(
            view.root.querySelector(".bcgt-category-summary-status"),
            categoryErrorText(categoryStoreError) || (categoryStoreLoading ? "제외 목록 불러오는 중…" : "")
        );
        const retry = view.root.querySelector("[data-category-store-retry]");
        retry.hidden = !categoryStoreError;
        retry.disabled = categoryStoreLoading;
        setText(
            retry,
            categoryStoreError?.code === "context-invalidated" ? "페이지 새로고침" : "제외 목록 다시 불러오기"
        );
    }

    function syncCategoryAdd() {
        syncCategorySummary();
        const view = categoryAddView;
        if (!isCurrentCategoryAdd(view)) return;
        const messages = {
            idle: "",
            typing: "검색어 입력 중…",
            loading: "카테고리 검색 중…",
            empty: "검색 결과 없음. Enter를 누르면 입력한 단어를 태그로 제외.",
            "tags-loading": "전체 방송의 태그를 찾는 중…",
            error: "일부 검색 실패. 다시 시도할 수 있어요.",
            more: "확인한 방송의 태그를 표시했어요. 다음 방송에서도 이어서 찾을 수 있어요.",
            long: "검색어는 100자 이하로 입력 필요.",
            success: view.results.length >= 50 ? "카테고리 검색 결과 최대 50개 표시. 검색어 구체화 필요." : "",
            "tag-saving": "태그 제외 저장 중…",
            "tag-added": `‘${view.addedTag}’ 태그 제외됨.`,
            "tag-duplicate": "이미 제외한 태그.",
            "tag-invalid": "태그는 100자 이하로 입력 필요.",
        };
        setCategoryStatusText(view.searchStatusElement, messages[view.searchStatus]);
        view.searchRetry.hidden = view.searchStatus !== "error" && view.searchStatus !== "more";
        setText(view.searchRetry, view.searchStatus === "more" ? "태그 계속 찾기" : "검색 다시 시도");
        const tags = view.tagResults.slice(0, view.tagLimit);
        syncCategoryRows(view, view.resultsElement, [...tags, ...view.results], "add");
        view.moreTags.hidden = view.tagResults.length <= tags.length;
        if (!view.moreTags.hidden) setText(view.moreTags, `태그 더 보기 (${tags.length}/${view.tagResults.length})`);
    }

    function buildCategoryAddPanel() {
        if (!isCategoryExclusionRoute()) return;
        cancelCategoryAddSearch();
        const menu = document.createElement("div");
        menu.id = CATEGORY_ADD_ID;
        menu.setAttribute("data-open", "0");
        const root = document.createElement("section");
        root.className = "bcgt-category-exclusions";
        root.setAttribute("data-category-exclusions", "");
        root.setAttribute("aria-label", "카테고리 제외");
        root.innerHTML = `<div class="bcgt-filter-title">카테고리 제외</div>
<label class="bcgt-category-search-label">카테고리·태그 검색<input type="search" data-category-search aria-label="제외할 카테고리 또는 방송 태그 검색" placeholder="카테고리 또는 태그 이름" autocomplete="off" spellcheck="false" maxlength="100" /></label>
<div class="bcgt-category-hint">검색 결과에서 제외할 항목을 선택하세요. 목록에 없는 태그는 전체 이름을 입력하고 Enter를 누르세요.</div>
<div data-category-search-status role="status" aria-live="polite"></div><button type="button" class="bcgt-category-button" data-category-search-retry hidden>검색 다시 시도</button>
<div class="bcgt-category-list" data-category-results></div>
<button type="button" class="bcgt-category-button" data-category-more-tags hidden>태그 더 보기</button>`;
        menu.append(root);
        document.body.append(menu);
        const view = {
            menu,
            root,
            input: root.querySelector("[data-category-search]"),
            resultsElement: root.querySelector("[data-category-results]"),
            searchStatusElement: root.querySelector("[data-category-search-status]"),
            searchRetry: root.querySelector("[data-category-search-retry]"),
            moreTags: root.querySelector("[data-category-more-tags]"),
            results: [],
            tagResults: [],
            tagLimit: TAG_RESULTS_PER_PAGE,
            resultRows: new Map(),
            compositionEnter: false,
            addedTag: "",
            typed: "",
            timer: 0,
            controller: null,
            searchStatus: "idle",
        };
        categoryAddView = view;
        // 한글은 마지막 음절이 조합 중인 채로 입력이 멈출 수 있다. 바뀐 입력값으로 검색을 예약한다.
        const updateSearchInput = (event) => {
            if (!event.isTrusted || view.typed === view.input.value) return;
            view.typed = view.input.value;
            scheduleCategoryAddSearch(view);
        };
        view.input.addEventListener("input", updateSearchInput);
        view.input.addEventListener("compositionend", updateSearchInput);
        view.input.addEventListener("keydown", (event) => handleCategoryAddKeydown(view, event));
        view.input.addEventListener("keyup", (event) => {
            if (event.key === "Enter") view.compositionEnter = false;
        });
        view.input.addEventListener("blur", () => {
            view.compositionEnter = false;
        });
        view.searchRetry.addEventListener("click", () => scheduleCategoryAddSearch(view));
        view.moreTags.addEventListener("click", () => {
            view.tagLimit += TAG_RESULTS_PER_PAGE;
            syncCategoryAdd();
            scheduleMenuPosition();
        });
        menu.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closeCategoryAdd();
            categorySummaryView?.root.querySelector("[data-category-add-open]")?.focus();
        });
    }

    function closeCategoryAdd() {
        cancelCategoryAddSearch();
        const view = categoryAddView;
        categorySummaryView?.root.querySelector("[data-category-add-open]")?.setAttribute("aria-expanded", "false");
        if (!view) return;
        view.menu.setAttribute("data-open", "0");
        view.results = [];
        view.tagResults = [];
        view.typed = "";
        view.input.value = "";
        view.searchStatus = "idle";
        view.compositionEnter = false;
        view.resultsElement.replaceChildren();
        view.resultRows.clear();
        setCategoryStatusText(view.searchStatusElement, "");
    }

    function categoryFromMeta(meta) {
        return normalizeCategory({
            categoryType: meta?.categoryType,
            categoryId: meta?.categoryId,
            categoryValue: meta?.categoryName,
        });
    }

    function categoryIdentityFromMeta(meta) {
        return categoryKey(meta?.categoryType, meta?.categoryId)
            ? { categoryType: meta.categoryType, categoryId: meta.categoryId }
            : null;
    }

    function readCachedHref(cache, href, parse) {
        if (cache.has(href)) return cache.get(href);
        if (cache.size >= HREF_PARSE_CACHE_LIMIT) cache.clear();
        const value = parse(href);
        cache.set(href, value);
        return value;
    }

    function parseCategoryHref(href) {
        try {
            const url = new URL(href, location.origin);
            if (url.origin !== "https://chzzk.naver.com") return null;
            const match = url.pathname.match(/^\/category\/([^/]+)\/([^/]+)\/lives\/?$/);
            if (!match) return null;
            const categoryType = decodeURIComponent(match[1]);
            const categoryId = decodeURIComponent(match[2]);
            return categoryKey(categoryType, categoryId) ? Object.freeze({ categoryType, categoryId }) : null;
        } catch (_) {
            return null;
        }
    }

    function categoryFromHref(href) {
        return readCachedHref(categoryHrefCache, String(href ?? ""), parseCategoryHref);
    }

    function categoryFromLink(anchor) {
        return categoryFromHref(anchor.getAttribute("href"));
    }

    // 같은 동기 구간에서는 페이지가 카드 링크를 바꿀 수 없어 카드마다 링크 주소를 한 번만 읽는다.
    // 다음 microtask에서 비우므로 await로 화면에 양보한 뒤의 재판정은 언제나 현재 DOM을 새로 읽는다.
    function readCardLinks(card) {
        if (!cardHrefMemo) {
            cardHrefMemo = new WeakMap();
            queueMicrotask(() => {
                cardHrefMemo = null;
            });
        }
        let links = cardHrefMemo.get(card);
        if (!links) {
            const anchors = Array.from(card.querySelectorAll("a[href]"));
            links = { anchors, hrefs: anchors.map((anchor) => anchor.getAttribute("href") || "") };
            cardHrefMemo.set(card, links);
        }
        return links;
    }

    function readCardHrefs(card) {
        return readCardLinks(card).hrefs;
    }

    function currentRowCategory(row) {
        const card = row?.entry?.card;
        const route = getRoute();
        if (!card?.isConnected || !isCurrentFollowerRow(route, row)) return null;
        const binding = injectedCategoryBindings.get(card);
        if (binding) {
            const meta = row.meta;
            if (
                binding.id !== row.entry.id ||
                binding.channelId !== meta?.channelId ||
                !hasValidCategoryMetadataBinding(binding) ||
                !hasValidCategoryMetadataBinding(meta) ||
                binding.liveId !== meta?.liveId
            )
                return null;
            return categoryIdentityFromMeta(meta);
        }
        const categories = readCardHrefs(card).map(categoryFromHref).filter(Boolean);
        if (!categories.length || categories.some((category) => categoryKey(category) !== categoryKey(categories[0])))
            return null;
        return categories[0];
    }

    function parseTagHref(href) {
        try {
            const url = new URL(href, location.origin);
            if (url.origin !== "https://chzzk.naver.com") return "";
            if (url.pathname === "/watchparty/all") return "같이보기";
            if (url.pathname === "/watchpartyPLUS/all") return "같이보기+";
            // 대회 번호에는 이름이 없으므로 해당 카드의 현재 링크 글자를 읽는다.
            if (/^\/watchparty\/\d+\/?$/.test(url.pathname)) return true;
            if (url.hash === "#drops" && /^\/category\/[^/]+\/[^/]+\/lives\/?$/.test(url.pathname)) return "드롭스";
            return url.searchParams.get("tags") || "";
        } catch (_) {
            return "";
        }
    }

    function tagFromHref(href) {
        return readCachedHref(tagHrefCache, String(href ?? ""), parseTagHref);
    }

    function nativeCardTags(card) {
        const links = readCardLinks(card);
        if (!links.tags) {
            links.tags = [];
            links.hasTagStrip = Boolean(card.querySelector("[class*='information'][class*='link']"));
            links.hrefs.forEach((href, i) => {
                const tag = tagFromHref(href);
                if (tag) links.tags.push(tag === true ? links.anchors[i].textContent.trim() : tag);
            });
            // 프라임 등 링크 없는 배지도 네이티브 태그 요소 안의 이름만 사용한다.
            for (const badge of card.querySelectorAll('[class*="item_tag"]:not(a)'))
                links.tags.push(badge.textContent.trim());
        }
        return links.tags;
    }

    function currentRowTags(row) {
        const card = row?.entry?.card;
        const route = getRoute();
        if (!card?.isConnected || !isCurrentFollowerRow(route, row)) return [];
        const meta = row.meta;
        const metaTags =
            hasValidCategoryMetadataBinding(meta) && meta.id === row.entry.id && Array.isArray(meta.tags)
                ? meta.tags
                : [];
        const binding = injectedCategoryBindings.get(card);
        if (binding) {
            // 추가 카드의 템플릿 태그 링크는 옛 값일 수 있어 결합이 확인된 메타데이터 태그만 쓴다.
            return binding.id === row.entry.id &&
                binding.channelId === meta?.channelId &&
                hasValidCategoryMetadataBinding(binding) &&
                binding.liveId === meta?.liveId
                ? metaTags
                : [];
        }
        // 원본 카드는 현재 태그 링크를 읽고, 카드에 일부 태그만 보일 수 있어 같은 채널의 메타데이터 태그도 함께 본다.
        const nativeTags = nativeCardTags(card);
        // 원본 태그 줄이 바뀌었으면 이전 응답의 대회·드롭스 배지를 되살리지 않는다.
        const supplement =
            readCardLinks(card).hasTagStrip && metaTags.length && Array.isArray(meta.cardTags)
                ? meta.cardTags.filter((tag) => tag.kind === "tag").map((tag) => tag.name)
                : metaTags;
        return [...nativeTags, ...supplement];
    }

    function passesRowCategoryExclusions(row) {
        return (
            !hasCategoryExclusions() ||
            (passesCategoryExclusions(currentRowCategory(row), categoryKeys) &&
                (!categoryTagKeys.size || passesTagExclusions(currentRowTags(row), categoryTagKeys)))
        );
    }

    function passesMetaCategoryExclusions(meta) {
        return (
            !hasCategoryExclusions() ||
            !hasValidCategoryMetadataBinding(meta) ||
            (passesCategoryExclusions(categoryIdentityFromMeta(meta), categoryKeys) &&
                passesTagExclusions(meta.tags, categoryTagKeys))
        );
    }

    function hasValidCategoryMetadataBinding(meta) {
        return (
            typeof meta?.id === "string" &&
            meta.id.length > 0 &&
            meta.id === meta.channelId &&
            Number.isSafeInteger(meta.liveId) &&
            meta.liveId > 0
        );
    }

    function areFollowerBadgesEnabled() {
        return isFeatureEnabled() && featureOptions.categoryToolsFollowerBadgesEnabled;
    }

    function areLiveElapsedBadgesEnabled() {
        return isFeatureEnabled() && featureOptions.categoryToolsLiveElapsedEnabled;
    }

    function shouldHideGlobalTagSearch() {
        return isFeatureEnabled() && featureOptions.categoryToolsHideGlobalTagSearch;
    }

    function getMaxMetadataPages() {
        return featureOptions.categoryToolsMaxMetadataPages;
    }

    function getFollowerFetchMaxPerPass() {
        return featureOptions.categoryToolsFollowerFetchMaxPerPass;
    }

    function getFollowerFetchConcurrency() {
        return featureOptions.categoryToolsFollowerFetchConcurrency;
    }

    function getFollowerFetchDelayMs() {
        return featureOptions.categoryToolsFollowerFetchDelayMs;
    }

    function decodeRouteSegment(value) {
        try {
            return decodeURIComponent(value);
        } catch (_) {
            return value;
        }
    }

    function getRoute() {
        if (/^\/lives\/?$/.test(location.pathname)) {
            return {
                scope: "global-lives",
                tab: "lives",
            };
        }

        const match = location.pathname.match(/^\/category\/([^/]+)\/([^/]+)\/(lives|videos|clips)\/?$/);
        if (!match) return null;
        return {
            scope: "category",
            categoryType: decodeRouteSegment(match[1]),
            categoryId: decodeRouteSegment(match[2]),
            tab: match[3],
        };
    }

    function getMetadataRoute() {
        const route = getRoute();
        if (route?.scope !== "category" || route.tab === "videos") return route;
        // 치지직의 탭 ID가 실제 조회 조건이다. 클립 기간·정렬을 읽기 전에는 원본 카드만 검색한다.
        const selected = new Set(
            Array.from(
                document.querySelectorAll('[role="tablist"] [role="tab"][aria-selected="true"][id]'),
                (tab) => tab.id
            )
        );
        if (route.tab === "clips") {
            route.filterType = ["WITHIN_THIRTY_DAYS", "WITHIN_SEVEN_DAYS", "WITHIN_ONE_DAY", "ALL"].find((id) =>
                selected.has(id)
            );
            route.orderType = ["POPULAR", "RECENT"].find((id) => selected.has(id));
            route.renderedOnly = !route.filterType || !route.orderType;
        } else {
            route.sortType = ["POPULAR", "UNPOPULAR", "LATEST"].find((id) => selected.has(id));
            const drops = /^#drops(?:_(\d+))?$/.exec(location.hash);
            if (drops) {
                route.drops = true;
                route.campaignNo = drops[1] || "";
                route.renderedOnly = !selected.has("DROPS") || !route.sortType;
            } else if (selected.has("DROPS")) {
                // SPA 주소와 선택 표시가 따로 바뀌는 동안 일반 방송을 끼워 넣지 않는다.
                route.renderedOnly = true;
            }
        }
        return route;
    }

    function hasMountedTools() {
        return Boolean(
            document.getElementById(BAR_ID) ||
            document.getElementById(MENU_ID) ||
            document.getElementById(APPLIED_CONDITIONS_ID) ||
            document.getElementById(GLOBAL_FALLBACK_ID) ||
            document.querySelector(
                `[${CARD_ATTR}="1"],[${INJECTED_ATTR}="1"],[${EMPTY_ATTR}="1"],[${FOLLOWER_BADGE_ATTR}="1"],[${LIVE_ELAPSED_BADGE_ATTR}="1"]`
            )
        );
    }

    function removeToolsIfMounted() {
        if (hasMountedTools() || lastRouteKey || liveElapsedTimer || durationFilterRefreshTimer) removeTools();
    }

    function injectStyleOnce() {
        CheeseSpanner.utils.ensureUiTheme?.();
        CheeseSpanner.utils.injectStyleOnce(
            STYLE_ID,
            `
[${TABS_ATTR}="1"]{
  display:flex !important;
  align-items:center !important;
  flex-wrap:wrap !important;
  width:100% !important;
  overflow:visible !important;
}
[${INJECTED_ATTR}="1"] .bcgt-injected-tag{display:inline-flex;align-items:center;margin-right:4px;}
[${INJECTED_ATTR}="1"] .bcgt-video-label{
  padding:2px 5px;border-radius:var(--bct-radius-sm);background:var(--bct-surface-base);
  color:var(--bct-text);font-size:12px;line-height:16px;font-style:normal;
}
[${INJECTED_ATTR}="1"] .bcgt-injected-tag-label{display:inline-block;border-radius:4px;padding:0 5px;font-size:11px;line-height:18px;background:var(--bct-surface-weak);color:var(--bct-text-muted);}
[${INJECTED_ATTR}="1"] .bcgt-injected-tag-label:is(.bcgt-tag-highlight,.bcgt-tag-prime){color:var(--bct-brand-text);background:var(--bct-brand-weak);}
[${GLOBAL_SORT_ATTR}="1"], [${CATEGORY_SUMMARY_HOST_ATTR}="1"]{
  display:flex !important;
  align-items:center !important;
  flex-wrap:wrap !important;
  overflow:visible !important;
}
#${GLOBAL_FALLBACK_ID}{
  width:100%;
  margin:8px 0 12px;
  padding:0;
  box-sizing:border-box;
}
#${GLOBAL_FALLBACK_ID} #${BAR_ID}{margin-left:0;}
#${BAR_ID}, .bcgt-category-summary{
  /* 공통 테마(shared/uiTheme.js)의 --bct-* 변수만 가리킨다. 검색 바 글꼴만 원본 탭에서 복사한다. */
  --bcgt-accent:var(--bct-brand-text);
  --bcgt-bg:var(--bct-surface-weak);
  --bcgt-border:var(--bct-surface-weak);
  --bcgt-border-strong:var(--bct-border-strong);
  --bcgt-text:var(--bct-text-muted);
  --bcgt-text-strong:var(--bct-text);
  --bcgt-hover:var(--bct-hover);
  --bcgt-focus:var(--bct-focus-ring);
  --bcgt-font-family:inherit;
  --bcgt-font-size:13px;
  --bcgt-font-weight:400;
  --bcgt-line-height:16px;
  --bcgt-height:28px;
  --bcgt-radius:var(--bct-radius-full);
}
#${BAR_ID}{
  position:relative;
  display:inline-flex;
  align-items:center;
  gap:6px;
  flex:1 1 auto;
  min-width:0;
  margin:0;
  padding:0;
  background:transparent;
  border:0;
  color:var(--bcgt-text);
  font-family:var(--bcgt-font-family);
  font-size:var(--bcgt-font-size);
  font-weight:var(--bcgt-font-weight);
  line-height:var(--bcgt-line-height);
  box-sizing:border-box;
  vertical-align:middle;
  z-index:20;
}
#${BAR_ID}[data-mode="inline"]{
  align-self:center;
  flex:0 0 auto;
  width:auto;
  max-width:100%;
  margin-left:auto;
}
#${BAR_ID}:has(.bcgt-live-count:not([hidden])){flex-wrap:wrap;}
.bcgt-category-summary{flex:0 0 100%;width:100%;min-width:0;display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;padding:6px 0;box-sizing:border-box;font-family:var(--bct-font);font-size:12px;line-height:18px;font-weight:400;--bcgt-chip-bg:var(--bct-brand);--bcgt-chip-text:var(--bct-on-brand);}
.bcgt-category-summary[hidden]{display:none;}
.bcgt-category-summary:has(.bcgt-category-switch[aria-checked="false"]){--bcgt-chip-bg:var(--bct-surface-base);--bcgt-chip-text:var(--bct-text-body);}
.bcgt-category-summary[data-placement="sort-line"]{flex:0 1 auto;width:auto;max-width:100%;margin-left:auto;justify-content:flex-end;padding:0;}
.bcgt-category-summary[data-placement="sort-line"] .bcgt-category-chips{justify-content:flex-end;}
.bcgt-category-summary-label{flex:0 0 auto;color:var(--bcgt-text);font-size:12px;}
.bcgt-category-summary .bcgt-category-chips{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;}
.bcgt-category-summary .bcgt-category-row{display:inline-flex;align-items:center;gap:2px;max-width:100%;height:22px;padding:0 3px 0 10px;border:0;border-radius:var(--bct-radius-full);background:var(--bcgt-chip-bg);color:var(--bcgt-chip-text);font-weight:600;box-sizing:border-box;}
.bcgt-category-summary .bcgt-category-name{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}
.bcgt-category-summary .bcgt-category-button{position:relative;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;padding:0;border:0;border-radius:50%;background:color-mix(in srgb,var(--bcgt-chip-text) 14%,transparent);color:inherit;cursor:pointer;font:inherit;font-size:12px;line-height:16px;}
.bcgt-category-summary .bcgt-category-button::after{content:"";position:absolute;inset:-4px;border-radius:50%;}
.bcgt-category-summary .bcgt-category-button:hover{background:color-mix(in srgb,var(--bcgt-chip-text) 28%,transparent);}
.bcgt-category-summary .bcgt-category-button:disabled{opacity:0.6;cursor:default;}
.bcgt-category-summary .bcgt-category-button:focus-visible{outline:2px solid var(--bcgt-chip-text);outline-offset:1px;}
.bcgt-category-summary [data-category-store-retry]{position:static;width:auto;height:22px;padding:0 10px;border:1px solid var(--bcgt-border-strong);border-radius:var(--bct-radius-full);background:transparent;color:var(--bcgt-text-strong);font-weight:400;line-height:20px;white-space:nowrap;}
.bcgt-category-summary [data-category-store-retry]::after{content:none;}
.bcgt-category-summary [data-category-store-retry]:hover{background:var(--bct-brand-weak);}
.bcgt-category-actions{display:inline-flex;align-items:center;flex:0 0 auto;gap:10px;margin-left:auto;}
.bcgt-category-summary [data-category-add-open]{width:24px;height:24px;background:var(--bct-brand-weak);color:color-mix(in srgb,var(--bcgt-accent) 75%,var(--bcgt-text-strong));transition:background-color 120ms ease,scale 90ms ease;}
.bcgt-category-summary [data-category-add-open]:is(:hover,[aria-expanded="true"]){background:color-mix(in srgb,var(--bcgt-accent) 16%,var(--bct-brand-weak));}
.bcgt-category-summary [data-category-add-open]:active{scale:0.96;}
.bcgt-category-switch{position:relative;display:inline-flex;align-items:center;justify-content:flex-end;box-sizing:border-box;height:26px;min-width:0;margin:0;padding:0 0 0 11px;border:0;border-radius:4px;background:transparent;font:inherit;cursor:pointer;}
.bcgt-category-switch::before{content:"";position:absolute;left:0;width:1px;height:14px;background:var(--bcgt-border-strong);}
.bcgt-category-switch > span{position:relative;display:block;box-sizing:border-box;width:28px;height:16px;border:1px solid var(--bcgt-text);border-radius:var(--bct-radius-full);background:var(--bct-surface-base);}
.bcgt-category-switch > span::after{content:"";position:absolute;top:2px;left:2px;width:10px;height:10px;border-radius:50%;background:var(--bct-text-body);}
.bcgt-category-switch[aria-checked="true"] > span{border-color:var(--bcgt-accent);background:var(--bct-brand);}
.bcgt-category-switch[aria-checked="true"] > span::after{transform:translateX(12px);background:var(--bct-on-brand);}
.bcgt-category-switch[aria-disabled="true"]{opacity:0.6;cursor:default;}
.bcgt-category-summary :is([data-category-add-open],[data-category-store-retry],.bcgt-category-switch):focus-visible{outline:2px solid var(--bcgt-focus);outline-offset:2px;}
@media(prefers-reduced-motion:reduce){
  .bcgt-category-summary [data-category-add-open]{transition:none;}
  .bcgt-category-summary [data-category-add-open]:active{scale:1;}
}
@media(pointer:coarse){
  .bcgt-category-actions{min-height:44px;padding-inline-start:10px;}
  .bcgt-category-summary [data-category-add-open]::after{inset:-10px;}
  .bcgt-category-switch{min-width:44px;min-height:44px;}
}
.bcgt-category-summary [hidden]{display:none;}
.bcgt-category-summary-status{font-size:12px;color:var(--bcgt-text);}

#${BAR_ID} .bcgt-live-count{max-width:100%;white-space:normal;color:var(--bcgt-text);font-size:12px;line-height:20px;}
#${BAR_ID} .bcgt-live-count[hidden]{display:none;}
#${BAR_ID}[data-mode="category-inline"]{
  align-self:center;
  flex:0 0 auto;
  width:auto;
  max-width:100%;
  margin-left:auto;
  margin-bottom:8px;
}
#${BAR_ID}[data-mode="inline"] .bcgt-input-wrap{width:220px;}
#${BAR_ID}[data-mode="category-inline"] .bcgt-input-wrap{width:220px;}
#${BAR_ID}[data-mode="inline"] .bcgt-filter-wrap{margin-left:0;}
#${BAR_ID}[data-mode="category-inline"] .bcgt-filter-wrap{margin-left:0;}
#${BAR_ID}[data-mode="global-inline"]{
  align-self:center;
  flex:0 0 auto;
  width:auto;
  max-width:100%;
  margin-left:12px;
}
#${BAR_ID}[data-mode="global-inline"][data-tag-search-hidden="0"]{
  margin-left:auto;
}
#${BAR_ID}[data-mode="global-inline"] .bcgt-input-wrap{width:220px;}
#${BAR_ID}[data-mode="global-inline"][data-tag-search-hidden="0"] .bcgt-input-wrap{width:200px;}
#${BAR_ID}[data-mode="global-inline"] .bcgt-filter-wrap{margin-left:0;}
[${TAG_SEARCH_ANCHOR_ATTR}="1"]{
  flex:0 0 auto !important;
  margin-left:12px !important;
}
#${BAR_ID} .bcgt-input-wrap{
  position:relative;
  flex:0 0 auto;
  width:220px;
  display:flex;
  align-items:center;
  height:var(--bcgt-height);
  padding:0 10px;
  background-color:var(--bcgt-bg);
  border:1px solid var(--bcgt-border);
  border-radius:var(--bcgt-radius);
  box-sizing:border-box;
  transition:border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease;
}
#${BAR_ID} .bcgt-input-wrap:hover{border-color:var(--bcgt-border-strong);background-image:linear-gradient(var(--bcgt-hover),var(--bcgt-hover));}
#${BAR_ID} .bcgt-input-wrap:focus-within{
  border-color:var(--bcgt-focus);
  box-shadow:0 0 0 1px var(--bcgt-focus);
  color:var(--bcgt-text-strong);
}
#${BAR_ID} .bcgt-icon{width:14px;height:14px;flex:0 0 auto;opacity:0.75;margin-right:4px;color:currentColor;}
#${BAR_ID} .bcgt-input-wrap:focus-within .bcgt-icon{opacity:1;}
#${BAR_ID} input[type="search"]{
  flex:1 1 auto;min-width:0;height:100%;padding:0;margin:0;
  border:0;background:transparent;color:var(--bcgt-text-strong);font:inherit;outline:none;
  -webkit-appearance:none;appearance:none;
}
#${BAR_ID} input[type="search"]::-webkit-search-cancel-button{display:none;}
#${BAR_ID} input[type="search"]::placeholder{color:var(--bcgt-text);}
#${BAR_ID} .bcgt-clear{
  display:none;flex:0 0 auto;width:24px;height:24px;margin-left:6px;
  border:0;background:transparent;color:var(--bcgt-text);
  cursor:pointer;padding:0;border-radius:50%;
  align-items:center;justify-content:center;
}
#${BAR_ID} .bcgt-clear:hover{color:var(--bcgt-text-strong);background:var(--bcgt-hover);}
#${BAR_ID}[data-has-query="1"] .bcgt-clear{display:inline-flex;}
#${BAR_ID} :is(.bcgt-clear,.bcgt-filter):focus-visible{outline:2px solid var(--bcgt-focus);outline-offset:2px;}
/* 필터 버튼은 줄 오른쪽 끝이라 상위 요소가 바깥으로 나온 테두리를 잘라내므로 초점 테두리를 안쪽에 그린다. */
#${BAR_ID} .bcgt-filter:focus-visible{outline-offset:-2px;}
#${SEARCH_HINT_ID}{
  /* 툴바가 든 탭 줄의 상위 요소가 넘친 부분을 잘라내므로 메뉴처럼 문서에 고정 위치로 띄운다. */
  position:fixed;top:0;left:0;z-index:var(--bct-z-popover);
  display:none;width:max-content;max-width:min(320px, calc(100vw - 16px));padding:6px 10px;
  border:1px solid var(--bct-border);border-radius:var(--bct-radius-md);
  background:var(--bct-surface);box-shadow:var(--bct-shadow);color:var(--bct-text-body);
  font-family:inherit;font-size:12px;line-height:18px;font-weight:400;
  white-space:normal;word-break:keep-all;overflow-wrap:anywhere;pointer-events:none;
  box-sizing:border-box;
}
#${SEARCH_HINT_ID}[data-open="1"]{display:block;}
#${APPLIED_CONDITIONS_ID}{
  /* 툴바와 같은 줄 안에서 order로 맨 아래 줄을 차지한다. 이번 조건은 옅은 브랜드 면, 영구 제외는 채운 브랜드색이다. */
  order:1000;flex:0 0 100%;width:100%;min-width:0;
  display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin:4px 0 8px;
  color:var(--bct-text-muted);font-family:inherit;font-size:12px;line-height:18px;font-weight:400;
  box-sizing:border-box;
}
#${APPLIED_CONDITIONS_ID}[hidden]{display:none;}
#${APPLIED_CONDITIONS_ID} .bcgt-applied-label{flex:0 0 auto;font-weight:700;}
#${APPLIED_CONDITIONS_ID} .bcgt-applied-chips{display:contents;}
#${APPLIED_CONDITIONS_ID} .bcgt-chip{
  display:inline-flex;align-items:center;max-width:100%;height:26px;
  border:1px solid var(--bct-brand-text-base);border-radius:var(--bct-radius-full);
  background:var(--bct-brand-weak);color:var(--bct-text);box-sizing:border-box;
}
#${APPLIED_CONDITIONS_ID} .bcgt-chip[data-negative="1"]{border-color:var(--bct-danger);background:transparent;}
#${APPLIED_CONDITIONS_ID} .bcgt-chip-body{
  min-width:0;height:100%;padding:0 4px 0 10px;border:0;border-radius:var(--bct-radius-full);
  background:transparent;color:inherit;font:inherit;font-weight:700;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;
}
#${APPLIED_CONDITIONS_ID} .bcgt-chip-remove{
  flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;
  width:20px;height:20px;margin-right:3px;padding:0;border:0;border-radius:50%;
  background:transparent;color:inherit;cursor:pointer;
}
#${APPLIED_CONDITIONS_ID} :is(.bcgt-chip-body,.bcgt-chip-remove):hover{background:var(--bct-hover);}
#${APPLIED_CONDITIONS_ID} .bcgt-applied-clear{
  height:26px;padding:0 6px;border:0;background:transparent;color:var(--bct-text-muted);
  font:inherit;text-decoration:underline;text-underline-offset:3px;cursor:pointer;
}
#${APPLIED_CONDITIONS_ID} .bcgt-applied-clear:hover{color:var(--bct-text);}
#${APPLIED_CONDITIONS_ID} .bcgt-status{margin-left:auto;font-variant-numeric:tabular-nums;white-space:nowrap;}
#${APPLIED_CONDITIONS_ID} .bcgt-more{
  height:26px;padding:0 10px;border:1px solid var(--bct-brand-text-base);border-radius:var(--bct-radius-full);
  background:var(--bct-brand-weak);color:var(--bct-text);font:inherit;font-weight:700;cursor:pointer;
}
#${APPLIED_CONDITIONS_ID} .bcgt-more:hover{background:var(--bct-hover);}
#${APPLIED_CONDITIONS_ID} .bcgt-more[aria-disabled="true"]{opacity:.65;cursor:progress;}
#${APPLIED_CONDITIONS_ID} button:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:2px;}
#${BAR_ID} .bcgt-spinner{
  width:12px;height:12px;border-radius:50%;
  border:2px solid var(--bct-border-alpha);
  border-top-color:var(--bcgt-accent);
  animation:bcgt-spin 0.8s linear infinite;flex:0 0 auto;
  display:none;margin-left:6px;
}
#${BAR_ID}[data-loading="1"] .bcgt-spinner{display:block;}
@keyframes bcgt-spin{to{transform:rotate(360deg);}}
@media (prefers-reduced-motion:reduce){#${BAR_ID} .bcgt-spinner{animation:none;}}
#${BAR_ID} .bcgt-filter-wrap{position:relative;display:inline-flex;margin-left:auto;}
/* 접힘은 아래, 메뉴가 열리면 위를 가리킨다. */
#${BAR_ID} .bcgt-filter-caret{display:inline-flex;align-items:center;justify-content:center;transition:transform 120ms ease;}
#${BAR_ID} .bcgt-filter-caret svg{display:block;width:14px;height:14px;}
#${BAR_ID}[data-menu-open="1"] .bcgt-filter-caret{transform:rotate(180deg);}
@media (prefers-reduced-motion:reduce){#${BAR_ID} .bcgt-filter-caret{transition:none;}}
#${BAR_ID} .bcgt-filter{
  display:inline-flex;
  align-items:center;
  gap:5px;
  height:30px;
  padding:0 12px;
  border:1px solid var(--bcgt-border);
  border-radius:var(--bcgt-radius);
  background-color:var(--bcgt-bg);
  color:var(--bcgt-text);
  font:inherit;
  font-weight:700;
  cursor:pointer;
}
#${BAR_ID} .bcgt-filter:hover,
#${BAR_ID}[data-menu-open="1"] .bcgt-filter{
  background-image:linear-gradient(var(--bcgt-hover),var(--bcgt-hover));
  border-color:var(--bcgt-border-strong);
  color:var(--bcgt-text-strong);
}
#${MENU_ID}, #${CATEGORY_ADD_ID}{
  /* 메뉴는 BAR 밖 fixed 요소라 공통 테마 변수를 직접 다시 가리킨다. */
  --bcgt-menu-bg:var(--bct-surface);
  --bcgt-menu-border:var(--bct-border);
  --bcgt-menu-text:var(--bct-text);
  --bcgt-menu-text-sub:var(--bct-text-muted);
  --bcgt-menu-hover:var(--bct-hover);
  --bcgt-menu-field-bg:var(--bct-surface-weak);
  --bcgt-menu-button-bg:var(--bct-surface-weak);
  /* 라이트에서 브랜드 글자는 옅은 브랜드 면 위 대비가 4.5:1에 못 미쳐, 선택은 옅은 면과 브랜드 테두리로 표시한다. */
  --bcgt-menu-checked-bg:var(--bct-brand-weak);
  --bcgt-menu-brand-border:var(--bct-brand-text-base);
  --bcgt-menu-disabled:var(--bct-text-dim);
  --bcgt-menu-focus:var(--bct-focus-ring);

  position:fixed;
  top:0;
  left:0;
  right:auto;
  display:none;
  width:420px;
  max-width:calc(100vw - 16px);
  padding:8px;
  border:1px solid var(--bcgt-menu-border);
  border-radius:var(--bct-radius-lg);
  background:var(--bcgt-menu-bg);
  color:var(--bcgt-menu-text);
  box-shadow:var(--bct-shadow);
  font-family:var(--bct-font);
  font-size:13px;
  line-height:16px;
  overflow-y:auto;
  transform-origin:bottom right;
  box-sizing:border-box;
  z-index:var(--bct-z-popover);
}
#${MENU_ID}[data-open="1"], #${CATEGORY_ADD_ID}[data-open="1"]{display:block;}
/* 카테고리 제외의 추가 메뉴와 선택 목록은 패키지에 포함한 공통 글꼴을 쓴다. */
#${CATEGORY_ADD_ID}{width:400px;box-sizing:border-box;}
#${MENU_ID} .bcgt-filter-groups{
  display:flex;
  flex-direction:column;
}
#${MENU_ID} .bcgt-filter-group{
  display:flex;
  min-width:0;
  flex-direction:column;
  gap:8px;
  padding:10px 4px;
  border-top:1px solid var(--bct-border-weaker);
}
#${MENU_ID} .bcgt-filter-group:first-child{border-top:0;}
#${MENU_ID} .bcgt-filter-group[hidden]{display:none;}
#${MENU_ID} .bcgt-filter-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;}
#${MENU_ID} .bcgt-mode-list{display:inline-flex;flex:0 0 auto;gap:2px;padding:2px;border-radius:var(--bct-radius-full);background:var(--bct-surface-weak);}
#${MENU_ID} .bcgt-mode{
  height:26px;
  padding:0 10px;
  border:1px solid transparent;
  border-radius:var(--bct-radius-full);
  background:transparent;
  color:var(--bcgt-menu-text-sub);
  font:inherit;
  font-size:12px;
  font-weight:700;
  white-space:nowrap;
  cursor:pointer;
}
#${MENU_ID} .bcgt-mode:hover{color:var(--bcgt-menu-text);}
/* 라이트의 옅은 브랜드 면 위 브랜드 글자는 대비가 모자라, 선택은 옅은 면과 브랜드 테두리·본문 글자로 보인다. */
#${MENU_ID} .bcgt-mode[aria-pressed="true"]{
  border-color:var(--bcgt-menu-brand-border);
  background:var(--bcgt-menu-checked-bg);
  color:var(--bcgt-menu-text);
}
#${MENU_ID} .bcgt-filter-body{display:flex;flex-direction:column;gap:6px;min-width:0;}
#${MENU_ID} .bcgt-filter-body[hidden]{display:none;}
#${MENU_ID} .bcgt-quick-list{display:flex;flex-wrap:wrap;gap:6px;}
#${MENU_ID} .bcgt-quick{
  height:28px;
  padding:0 11px;
  border:1px solid var(--bcgt-menu-border);
  border-radius:var(--bct-radius-full);
  background:transparent;
  color:var(--bcgt-menu-text);
  font:inherit;
  font-weight:700;
  font-variant-numeric:tabular-nums;
  white-space:nowrap;
  cursor:pointer;
}
#${MENU_ID} .bcgt-quick:hover{background:var(--bcgt-menu-hover);}
#${MENU_ID} .bcgt-quick[aria-pressed="true"]{border-color:var(--bcgt-menu-brand-border);background:var(--bcgt-menu-checked-bg);}
#${CATEGORY_ADD_ID} .bcgt-category-exclusions{display:flex;flex-direction:column;gap:8px;min-width:0;}
#${CATEGORY_ADD_ID} .bcgt-category-search-label{display:flex;flex-direction:column;gap:4px;color:var(--bcgt-menu-text-sub);}
#${CATEGORY_ADD_ID} .bcgt-category-hint{color:var(--bcgt-menu-text-sub);font-size:12px;line-height:18px;overflow-wrap:anywhere;}
#${CATEGORY_ADD_ID} [data-category-search]{box-sizing:border-box;width:100%;min-width:0;padding:8px;border:1px solid var(--bcgt-menu-border);border-radius:var(--bct-radius-md);background:var(--bcgt-menu-field-bg);color:var(--bcgt-menu-text);font:inherit;}
#${CATEGORY_ADD_ID} [data-category-search]::placeholder{color:var(--bcgt-menu-text-sub);}
#${CATEGORY_ADD_ID} .bcgt-category-list{display:flex;flex-direction:column;gap:4px;max-height:176px;overflow-y:auto;min-width:0;}
#${CATEGORY_ADD_ID} .bcgt-category-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,max-content) auto;gap:8px;align-items:center;min-width:0;padding:4px;}
#${CATEGORY_ADD_ID} .bcgt-category-name{overflow-wrap:anywhere;line-height:20px;}
#${CATEGORY_ADD_ID} .bcgt-category-type{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--bcgt-menu-text-sub);font-size:12px;}
#${CATEGORY_ADD_ID} .bcgt-category-button{flex:0 0 auto;min-height:28px;padding:4px 8px;border:1px solid var(--bcgt-menu-border);border-radius:var(--bct-radius-md);background-color:var(--bcgt-menu-button-bg);color:var(--bcgt-menu-text);font:inherit;cursor:pointer;}
#${CATEGORY_ADD_ID} .bcgt-category-button:hover:not(:disabled){background-image:linear-gradient(var(--bcgt-menu-hover),var(--bcgt-menu-hover));}
#${CATEGORY_ADD_ID} .bcgt-category-button:disabled{color:var(--bcgt-menu-disabled);cursor:default;}
#${CATEGORY_ADD_ID} .bcgt-category-button[hidden]{display:none;}
#${CATEGORY_ADD_ID} :is(.bcgt-category-button,[data-category-search]):focus-visible{outline:2px solid var(--bcgt-menu-focus);outline-offset:2px;}
#${CATEGORY_ADD_ID} :is([data-category-search-status],[data-category-store-status],[data-category-selected-status]){color:var(--bcgt-menu-text-sub);overflow-wrap:anywhere;line-height:20px;}
#${MENU_ID} .bcgt-filter-title{
  color:var(--bcgt-menu-text);
  font-size:13px;
  font-weight:800;
  white-space:nowrap;
}
#${MENU_ID} .bcgt-custom{
  display:flex;
  align-items:center;
  gap:6px;
  min-width:0;
  height:34px;
  margin-top:4px;
  padding:0 10px;
  border:1px solid var(--bcgt-menu-border);
  border-radius:var(--bct-radius-md);
  background:var(--bcgt-menu-field-bg);
  color:var(--bcgt-menu-text);
  font:inherit;
  font-weight:700;
  box-sizing:border-box;
}
#${MENU_ID} .bcgt-custom[data-active="1"]{
  border-color:var(--bcgt-menu-brand-border);
  background:var(--bcgt-menu-checked-bg);
  color:var(--bcgt-menu-text);
}
#${MENU_ID} .bcgt-custom span{
  flex:0 0 auto;
  color:inherit;
  white-space:nowrap;
}
#${MENU_ID} .bcgt-custom input{
  flex:1 1 auto;
  min-width:0;
  width:0;
  height:100%;
  margin:0;
  padding:0;
  border:0;
  outline:0;
  background:transparent;
  color:var(--bcgt-menu-text);
  font:inherit;
  font-weight:700;
}
#${MENU_ID} .bcgt-custom input::placeholder{color:var(--bcgt-menu-text-sub);}
#${MENU_ID} :is(button,input):focus-visible{outline:2px solid var(--bcgt-menu-focus);outline-offset:2px;}
#${MENU_ID} .bcgt-reset-row{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  margin-top:4px;
  padding-top:8px;
  border-top:1px solid var(--bcgt-menu-border);
}
#${MENU_ID} .bcgt-filter-note{color:var(--bcgt-menu-text-sub);font-size:12px;line-height:16px;}
#${MENU_ID} .bcgt-reset{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  height:28px;
  padding:0 12px;
  border:1px solid var(--bcgt-menu-border);
  border-radius:var(--bct-radius-md);
  background:var(--bcgt-menu-button-bg);
  color:var(--bcgt-menu-text);
  font:inherit;
  font-weight:800;
  cursor:pointer;
}
#${MENU_ID} .bcgt-reset:hover:not(:disabled){
  border-color:var(--bcgt-menu-brand-border);
  background:var(--bcgt-menu-checked-bg);
}
#${MENU_ID} .bcgt-reset:disabled{
  color:var(--bcgt-menu-disabled);
  cursor:default;
  opacity:0.62;
}
@media (max-width: 520px){
  #${BAR_ID}[data-mode="global-inline"]{
    flex:1 1 100%;
    width:100%;
    margin:8px 0 0;
  }
  #${BAR_ID}[data-mode="global-inline"] .bcgt-input-wrap{
    flex:1 1 auto;
    width:auto;
    min-width:140px;
  }
  #${BAR_ID}[data-mode="global-inline"] .bcgt-filter-wrap{margin-left:auto;}
  #${MENU_ID}{
    width:calc(100vw - 16px);
    max-height:min(74vh, 560px);
  }
  #${MENU_ID} .bcgt-filter-head{flex-wrap:wrap;}
}
[${FOLLOWER_BADGE_WRAP_ATTR}="1"]{
  display:inline-flex !important;
  flex-direction:column !important;
  align-items:center !important;
  justify-content:flex-start !important;
  gap:2px !important;
  flex:0 0 auto !important;
  max-width:52px !important;
  vertical-align:top !important;
}
[${FOLLOWER_BADGE_ATTR}="1"]{
  display:inline-flex !important;
  align-items:center !important;
  justify-content:center !important;
  min-width:34px !important;
  max-width:48px !important;
  height:14px !important;
  padding:0 4px !important;
  border-radius:3px !important;
  background:#111827 !important;
  color:#DDE7F5 !important;
  font-family:"Sandoll Nemony2", "Apple SD Gothic NEO", "Helvetica Neue", Helvetica, "Malgun Gothic", "맑은 고딕", sans-serif !important;
  font-size:10px !important;
  font-weight:400 !important;
  line-height:14px !important;
  letter-spacing:0 !important;
  white-space:nowrap !important;
  box-sizing:border-box !important;
  overflow:hidden !important;
  text-overflow:ellipsis !important;
  pointer-events:none !important;
}
[${LIVE_THUMB_HOST_ATTR}="1"]{
  position:relative !important;
}
[${LIVE_ELAPSED_BADGE_ATTR}="1"]{
  position:absolute !important;
  right:8px !important;
  bottom:8px !important;
  display:inline-flex !important;
  align-items:center !important;
  justify-content:center !important;
  height:20px !important;
  min-width:48px !important;
  padding:0 7px !important;
  border-radius:4px !important;
  background:rgba(17,24,39,0.86) !important;
  color:#FFFFFF !important;
  font-family:inherit !important;
  font-size:12px !important;
  font-weight:700 !important;
  line-height:20px !important;
  letter-spacing:0 !important;
  white-space:nowrap !important;
  box-sizing:border-box !important;
  opacity:0 !important;
  transform:translateY(2px) !important;
  transition:opacity 120ms ease, transform 120ms ease !important;
  pointer-events:none !important;
  z-index:5 !important;
}
[${LIVE_THUMB_HOST_ATTR}="1"]:hover [${LIVE_ELAPSED_BADGE_ATTR}="1"],
[${LIVE_THUMB_HOST_ATTR}="1"]:focus-within [${LIVE_ELAPSED_BADGE_ATTR}="1"]{
  opacity:1 !important;
  transform:translateY(0) !important;
}
[${HIDE_ATTR}="1"]{display:none !important;}
[${HIDDEN_TAG_SEARCH_ATTR}="1"]{display:none !important;}
[${INJECTED_ATTR}="1"]{list-style:none;}
[${EMPTY_ATTR}="1"]{
  display:flex;
  align-items:center;
  justify-content:center;
  min-height:120px;
  color:var(--bct-text-muted);
  font:inherit;
  font-weight:700;
}
`
        );
    }

    function isCachedTabLineCurrent(cached, minWidth) {
        const { node, controls, minCount } = cached;
        if (!node.isConnected || controls.length < minCount) return false;
        if (
            !controls.every(({ el, text }) => el.isConnected && node.contains(el) && normSpace(el.textContent) === text)
        )
            return false;
        const rect = node.getBoundingClientRect();
        return rect.width >= minWidth && rect.height >= 24;
    }

    function findTabLineByLabels(labels, minCount, minWidth) {
        // 탭 줄과 그 안의 탭 문구가 그대로면 적용마다 문서의 모든 링크를 다시 세지 않는다.
        const cacheKey = labels.join("|");
        const cached = tabLineCache.get(cacheKey);
        if (cached && isCachedTabLineCurrent(cached, minWidth)) return cached.node;
        tabLineCache.delete(cacheKey);

        // 확장이 표시한 카드 안의 링크(태그 등)는 문구가 같아도 탭이 아니다.
        const controls = Array.from(document.querySelectorAll("button, a")).filter(
            (el) => labels.includes(normSpace(el.textContent)) && !el.closest(`[${CARD_ATTR}="1"]`)
        );
        if (controls.length < minCount) return null;

        const counts = new Map();
        for (const control of controls) {
            let node = control.parentElement;
            let depth = 0;
            while (node && depth < 8) {
                counts.set(node, (counts.get(node) || 0) + 1);
                node = node.parentElement;
                depth++;
            }
        }

        let best = null;
        let bestScore = Number.NEGATIVE_INFINITY;
        for (const [node, count] of counts) {
            if (count < minCount) continue;
            const rect = node.getBoundingClientRect();
            if (rect.width < minWidth || rect.height < 24) continue;
            const score = count * 10000 - Math.round(rect.width * rect.height);
            if (score > bestScore) {
                best = node;
                bestScore = score;
            }
        }
        if (best) {
            tabLineCache.set(cacheKey, {
                node: best,
                minCount,
                controls: controls
                    .filter((el) => best.contains(el))
                    .map((el) => ({ el, text: normSpace(el.textContent) })),
            });
        }
        return best;
    }

    function findTabLine(route = getRoute()) {
        if (route?.scope === "global-lives") return null;
        return findTabLineByLabels(["라이브", "동영상", "클립"], 3, 180);
    }

    function findGlobalTabLine() {
        return findTabLineByLabels(["라이브", "동영상"], 2, 100);
    }

    function findGlobalSortLine(context = null) {
        const controls = getGlobalSortControls(context);
        if (controls.length < 3) return null;

        const counts = new Map();
        for (const control of controls) {
            let node = control.parentElement;
            let depth = 0;
            while (node && depth < 8) {
                counts.set(node, (counts.get(node) || 0) + 1);
                node = node.parentElement;
                depth++;
            }
        }

        let best = null;
        let bestScore = Number.NEGATIVE_INFINITY;
        for (const [node, count] of counts) {
            if (count < 3) continue;
            const rect = node.getBoundingClientRect();
            // 정렬 칩의 최소 공통 행만 허용한다. 전체 섹션을 잡으면 툴바가 카드 목록
            // 끝으로 밀리고 네이티브 탭 레이아웃까지 flex로 바뀐다.
            if (rect.width < 100 || rect.height < 24 || rect.height > 120) continue;
            const score = count * 10000 - Math.round(rect.width * rect.height);
            if (score > bestScore) {
                best = node;
                bestScore = score;
            }
        }
        return best;
    }

    function createApplyScanContext(route) {
        return {
            route,
            globalSortControls: null,
            globalSortKey: "",
            globalSortRect: undefined,
            tabLines: new Map(),
            contentLeft: undefined,
            tabBottom: undefined,
            cardLinksByRoot: new WeakMap(),
        };
    }

    function getContextTabLine(context, route = context?.route) {
        if (!context) return findTabLine(route);
        const key = route ? routeKey(route) : "";
        if (!context.tabLines.has(key)) context.tabLines.set(key, findTabLine(route));
        return context.tabLines.get(key);
    }

    function readGlobalSortControl(el) {
        if (!(el instanceof HTMLElement) || !el.isConnected) return null;
        const text = normSpace(el.textContent);
        if (!Object.hasOwn(GLOBAL_SORT_LABELS, text)) return null;
        // 확장 UI와 확장이 표시한 카드 안의 링크(태그 등)는 문구가 같아도 정렬 버튼이 아니다.
        if (el.closest(`#${BAR_ID}, #${MENU_ID}, #${CATEGORY_ADD_ID}, #${CATEGORY_SUMMARY_ID}, [${CARD_ATTR}="1"]`))
            return null;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        if (rect.top >= GLOBAL_SORT_MAX_TOP_PX && rect.top - ownRowsHeightAbove(rect.top) >= GLOBAL_SORT_MAX_TOP_PX)
            return null;
        return { el, text, area: rect.width * rect.height };
    }

    // 확장이 정렬 줄 위에 끼운 줄(적용 조건·카테고리 제외)만큼 사이트 정렬 버튼이 아래로 밀린다.
    // 검색을 적용해 조건 줄이 보여도 같은 정렬 버튼을 찾도록 위치 기준에서 그 높이를 뺀다.
    function ownRowsHeightAbove(top) {
        let offset = 0;
        for (const id of [APPLIED_CONDITIONS_ID, CATEGORY_SUMMARY_ID]) {
            const row = document.getElementById(id);
            if (!(row instanceof HTMLElement) || row.hidden) continue;
            const rect = row.getBoundingClientRect();
            if (rect.height <= 0 || rect.bottom > top) continue;
            const style = getComputedStyle(row);
            const parentStyle = row.parentElement ? getComputedStyle(row.parentElement) : null;
            offset +=
                rect.height +
                (Number.parseFloat(style.marginTop) || 0) +
                (Number.parseFloat(style.marginBottom) || 0) +
                (Number.parseFloat(parentStyle?.rowGap) || 0);
        }
        return offset;
    }

    function getGlobalSortControls(context = null) {
        if (context?.globalSortControls) return context.globalSortControls;
        // 찾아 둔 정렬 버튼이 같은 문구로 계속 보이면 문서 전체를 다시 훑지 않는다.
        // 다시 그려져 떨어지거나 문구가 바뀌면 그때만 새로 찾는다.
        let controls =
            globalSortControlCache.length &&
            globalSortControlCache.every(({ el, text }) => readGlobalSortControl(el)?.text === text)
                ? globalSortControlCache.map(({ el }) => el)
                : null;
        if (!controls) {
            const byLabel = new Map();
            for (const el of document.querySelectorAll("button, a, [role='button'], [role='tab']")) {
                const candidate = readGlobalSortControl(el);
                if (!candidate) continue;
                const existing = byLabel.get(candidate.text);
                if (!existing || candidate.area < existing.area) byLabel.set(candidate.text, candidate);
            }
            const found = Object.keys(GLOBAL_SORT_LABELS)
                .map((label) => byLabel.get(label))
                .filter(Boolean);
            globalSortControlCache = found.length >= 3 ? found.map(({ el, text }) => ({ el, text })) : [];
            controls = found.map(({ el }) => el);
        }
        if (context) context.globalSortControls = controls;
        return controls;
    }

    function clearPageControlCaches() {
        globalSortControlCache = [];
        confirmedGlobalSort = { routeKey: "", key: "", staleKey: "" };
        tabLineCache.clear();
    }

    function rgbLuminance(value) {
        const match = String(value || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
        if (!match) return null;
        const alpha = match[4] === undefined ? 1 : Number(match[4]);
        if (!Number.isFinite(alpha) || alpha <= 0) return null;
        const r = Number(match[1]);
        const g = Number(match[2]);
        const b = Number(match[3]);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    function activeGlobalSortScore(control) {
        if (!(control instanceof HTMLElement)) return 0;
        let score = 0;
        let node = control;
        let depth = 0;
        while (node instanceof HTMLElement && depth < 4) {
            if (node.getAttribute("aria-selected") === "true") score += 100;
            if (node.getAttribute("aria-current")) score += 100;
            if (/\b(active|selected|current|is_active|is-active)\b/i.test(String(node.className || ""))) score += 80;

            const style = getComputedStyle(node);
            const bgLum = rgbLuminance(style.backgroundColor);
            const textLum = rgbLuminance(style.color);
            if (bgLum !== null && bgLum < 80) score += 30;
            if (textLum !== null && textLum > 180) score += 8;
            if ((Number.parseInt(style.fontWeight, 10) || 0) >= 700) score += 2;

            node = node.parentElement;
            depth++;
        }
        return score;
    }

    // 버튼에 보이는 선택을 읽기만 한다. 읽지 못하면 빈 문자열이다.
    function readActiveGlobalSortKey(controls) {
        const active = controls
            .map((control) => ({ control, score: activeGlobalSortScore(control) }))
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score)[0]?.control;
        return active ? GLOBAL_SORT_LABELS[normSpace(active.textContent)] || "" : "";
    }

    function getGlobalSortKey(context = null) {
        if (context?.globalSortKey) return context.globalSortKey;
        const controls = getGlobalSortControls(context);
        const route = context?.route || getRoute();
        const currentRouteKey = route ? routeKey(route) : "";
        let key = readActiveGlobalSortKey(controls);
        const pendingStale =
            confirmedGlobalSort.staleKey && confirmedGlobalSort.routeKey === currentRouteKey
                ? confirmedGlobalSort.staleKey
                : "";
        // 보이는 선택이 지금 판정을 정한다. 다만 누른 직후 아직 이전 선택이 보이면 그 값으로 누른 정렬의
        // 기억을 덮지 않는다. 사이트가 새 선택을 그리면서 정렬 줄을 숨겨도 누른 정렬을 유지하게 한다.
        if (key) {
            if (key !== pendingStale) confirmedGlobalSort = { routeKey: currentRouteKey, key, staleKey: "" };
        } else if (confirmedGlobalSort.key && confirmedGlobalSort.routeKey === currentRouteKey) {
            // 조건 줄·스크롤·사이트 재렌더로 정렬 버튼을 잠시 못 읽으면 같은 목록에서 확인한 정렬을 유지한다.
            key = confirmedGlobalSort.key;
        } else key = GLOBAL_SORT_LABELS[normSpace(controls[0]?.textContent)] || "인기";
        if (context) context.globalSortKey = key;
        return key;
    }

    function listStateKey(route, context = null) {
        if (!route) return "";
        if (route.scope === "global-lives") return `${routeKey(route)}|sort:${getGlobalSortKey(context)}`;
        return routeKey(route);
    }

    function canUseMetadataForCurrentList(route, context = null) {
        if (!route) return false;
        if (route.scope !== "global-lives") return !route.renderedOnly;
        return getGlobalSortKey(context) === "인기";
    }

    // 누른 정렬 버튼의 정렬 이름을 돌려준다. 정렬 버튼이 아니면 빈 문자열이다.
    function getGlobalSortClickKey(target) {
        if (getRoute()?.scope !== "global-lives") return "";
        let node = target instanceof HTMLElement ? target : target?.parentElement;
        let depth = 0;
        while (node instanceof HTMLElement && depth < 5) {
            if (node.closest(`#${BAR_ID}, #${MENU_ID}, #${CATEGORY_ADD_ID}, #${CATEGORY_SUMMARY_ID}`)) return "";
            const text = normSpace(node.textContent);
            if (Object.hasOwn(GLOBAL_SORT_LABELS, text)) return GLOBAL_SORT_LABELS[text];
            node = node.parentElement;
            depth++;
        }
        return "";
    }

    function handleGlobalSortClick(event) {
        if (!isFeatureEnabled()) return;
        const clickedKey = getGlobalSortClickKey(event.target);
        if (!clickedKey) return;
        const route = getRoute();
        // 이 처리기는 capture 단계라 버튼에는 아직 누르기 전 선택이 보인다. 누른 곳이 찾은 정렬 버튼이면
        // 그 이전 선택을 staleKey로 남겨, 사이트가 새 선택을 그리기 전 읽은 값이 누른 정렬을 덮지 않게 한다.
        const controls = getGlobalSortControls();
        const clickedControl =
            event.target instanceof Node && controls.some((control) => control.contains(event.target));
        const previousKey = clickedControl ? readActiveGlobalSortKey(controls) : "";
        // 정렬을 바꾸면 사이트가 정렬 줄을 다시 그릴 수 있어 찾아 둔 버튼을 버린다.
        clearPageControlCaches();
        // 다시 그린 버튼을 읽기 전에는 누른 정렬을 현재 정렬로 본다. 새 선택을 읽으면 그 선택이 우선한다.
        confirmedGlobalSort = {
            routeKey: routeKey(route),
            key: clickedKey,
            staleKey: previousKey && previousKey !== clickedKey ? previousKey : "",
        };
        const grid = findGrid(route);
        if (grid) clearInjectedCards(grid);
        resetSearchWork();
        dataRepository.resetSearchMetadata(routeKey(route));
        resetViewFilterSnapshot();
        clearFollowerHydrationTimer();
        clearLoading();
        lastListStateKey = "";
        appliedStatusText = "";
        syncAppliedConditions();
        scheduleApply();
    }

    function ensureGlobalFallbackHost(route) {
        const grid = findGrid(route);
        const parent = grid?.parentElement;
        if (!parent) return null;

        let fallback = document.getElementById(GLOBAL_FALLBACK_ID);
        if (!fallback) {
            fallback = document.createElement("div");
            fallback.id = GLOBAL_FALLBACK_ID;
        }
        fallback.setAttribute(GLOBAL_SORT_ATTR, "1");
        if (fallback.parentElement !== parent || fallback.nextSibling !== grid) {
            parent.insertBefore(fallback, grid);
        }
        return fallback;
    }

    function cleanupUnusedGlobalFallback(activeHost) {
        const fallback = document.getElementById(GLOBAL_FALLBACK_ID);
        if (!fallback || fallback === activeHost) return;
        if (fallback.contains(document.getElementById(BAR_ID))) return;
        fallback.remove();
    }

    function isElementVisibleOnPage(element) {
        if (!(element instanceof HTMLElement)) return false;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) return false;
        const style = getComputedStyle(element);
        return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
    }

    function rescueInvisibleGlobalToolbar(route, host, bar) {
        if (host?.id === GLOBAL_FALLBACK_ID) return;
        if (toolbarRescueFrame) cancelAnimationFrame(toolbarRescueFrame);
        const generation = ++toolbarRescueGeneration;
        toolbarRescueFrame = requestAnimationFrame(() => {
            if (generation !== toolbarRescueGeneration) return;
            toolbarRescueFrame = 0;
            if (getRoute()?.scope !== "global-lives") return;
            if (!bar.isConnected || bar.getAttribute("data-mode") !== "global-inline") return;
            if (isElementVisibleOnPage(bar)) return;

            const fallback = ensureGlobalFallbackHost(route);
            if (!fallback) return;
            toolbarRescuedSortLine = host || null;
            fallback.appendChild(bar);
            cleanupUnusedGlobalFallback(fallback);
            syncFontWithHostUi(bar, fallback);
        });
    }

    function getUnionRect(elements) {
        const rects = elements
            .map((el) => el?.getBoundingClientRect?.())
            .filter((rect) => rect && rect.width > 0 && rect.height > 0);
        if (!rects.length) return null;
        const left = Math.min(...rects.map((rect) => rect.left));
        const top = Math.min(...rects.map((rect) => rect.top));
        const right = Math.max(...rects.map((rect) => rect.right));
        const bottom = Math.max(...rects.map((rect) => rect.bottom));
        return {
            left,
            top,
            right,
            bottom,
            width: right - left,
            height: bottom - top,
        };
    }

    function getGlobalSortRect(context = null) {
        if (context?.globalSortRect !== undefined) return context.globalSortRect;
        const controls = getGlobalSortControls(context);
        const rect = getUnionRect(controls);
        if (context) context.globalSortRect = rect;
        return rect;
    }

    function findGlobalTagSearchInput() {
        const inputs = Array.from(document.querySelectorAll("input"));
        for (const input of inputs) {
            if (!(input instanceof HTMLElement)) continue;
            if (input.closest(`#${BAR_ID}`) || input.closest(`#${MENU_ID}, #${CATEGORY_ADD_ID}`)) continue;
            const label = [
                input.getAttribute("placeholder"),
                input.getAttribute("aria-label"),
                input.getAttribute("title"),
            ].join(" ");
            if (!/\uD0DC\uADF8/.test(label)) continue;
            const rect = input.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return input;
        }
        return null;
    }

    function getGlobalTagSearchHost(input) {
        if (!(input instanceof HTMLElement)) return null;
        const inputRect = input.getBoundingClientRect();
        let best = input;
        let node = input.parentElement;
        let depth = 0;

        while (node instanceof HTMLElement && depth < 5) {
            if (
                node.id === BAR_ID ||
                node.id === MENU_ID ||
                node.id === CATEGORY_ADD_ID ||
                node.id === GLOBAL_FALLBACK_ID ||
                node.getAttribute(GLOBAL_SORT_ATTR) === "1"
            ) {
                break;
            }

            const rect = node.getBoundingClientRect();
            const className = String(node.className || "");
            const looksLikeSearchBox =
                rect.width >= inputRect.width &&
                rect.width <= 520 &&
                rect.height >= inputRect.height &&
                rect.height <= 80;
            if (looksLikeSearchBox) best = node;
            if (looksLikeSearchBox && /search/i.test(className)) break;

            node = node.parentElement;
            depth++;
        }

        return best;
    }

    function getDirectChildWithin(parent, descendant) {
        if (!(parent instanceof HTMLElement) || !(descendant instanceof HTMLElement)) return null;
        let node = descendant;
        while (node.parentElement && node.parentElement !== parent) {
            node = node.parentElement;
        }
        return node.parentElement === parent ? node : null;
    }

    function getGlobalTagSearchAnchor(host) {
        const input = findGlobalTagSearchInput();
        const tagHost = getGlobalTagSearchHost(input);
        return getDirectChildWithin(host, tagHost);
    }

    function containsGlobalTagSearchInput(root) {
        if (!(root instanceof HTMLElement) || !root.isConnected) return false;
        const inputs = root.matches("input") ? [root] : Array.from(root.querySelectorAll("input"));
        return inputs.some((input) => {
            if (input.closest(`#${BAR_ID}`) || input.closest(`#${MENU_ID}, #${CATEGORY_ADD_ID}`)) return false;
            const label = [
                input.getAttribute("placeholder"),
                input.getAttribute("aria-label"),
                input.getAttribute("title"),
            ].join(" ");
            return /태그/.test(label);
        });
    }

    // 숨김·앞 칸 표식은 붙인 요소를 기억해 바뀐 곳만 고친다. 같은 값을 지웠다 다시 붙이거나
    // 적용마다 문서 전체에서 표식을 찾으면 그만큼 속성 변경과 탐색이 생긴다.
    function syncTagSearchMarks(hiddenHost = null, anchor = null) {
        if (tagSearchHiddenHost !== hiddenHost) {
            tagSearchHiddenHost?.removeAttribute(HIDDEN_TAG_SEARCH_ATTR);
            tagSearchHiddenHost = hiddenHost;
        }
        if (tagSearchAnchor !== anchor) {
            tagSearchAnchor?.removeAttribute(TAG_SEARCH_ANCHOR_ATTR);
            tagSearchAnchor = anchor;
        }
        if (hiddenHost) setAttributeIfChanged(hiddenHost, HIDDEN_TAG_SEARCH_ATTR, "1");
        if (anchor) setAttributeIfChanged(anchor, TAG_SEARCH_ANCHOR_ATTR, "1");
    }

    function hideGlobalTagSearch() {
        // 이미 숨긴 칸이 지금도 태그 검색 입력을 담고 있으면 그대로 둔다. 숨긴 입력은 크기가 0이라
        // 새로 찾으려면 숨김을 먼저 풀어야 하므로, 칸이 바뀌었을 때만 풀고 다시 찾는다.
        const hidden = tagSearchHiddenHost;
        if (
            hidden?.isConnected &&
            hidden.getAttribute(HIDDEN_TAG_SEARCH_ATTR) === "1" &&
            containsGlobalTagSearchInput(hidden)
        ) {
            syncTagSearchMarks(hidden, null);
            return;
        }
        restoreHiddenGlobalTagSearch();
        syncTagSearchMarks(getGlobalTagSearchHost(findGlobalTagSearchInput()), null);
    }

    function restoreHiddenGlobalTagSearch({ sweep = false } = {}) {
        syncTagSearchMarks(null, null);
        if (!sweep) return;
        // 도구를 뗄 때는 기억하지 못한 표식(이전 실행이 남긴 것 등)까지 문서에서 지운다.
        document
            .querySelectorAll(`[${HIDDEN_TAG_SEARCH_ATTR}="1"]`)
            .forEach((el) => el.removeAttribute(HIDDEN_TAG_SEARCH_ATTR));
        document
            .querySelectorAll(`[${TAG_SEARCH_ANCHOR_ATTR}="1"]`)
            .forEach((el) => el.removeAttribute(TAG_SEARCH_ANCHOR_ATTR));
    }

    function getVisibleHostControls(root) {
        if (!root) return [];
        return Array.from(root.querySelectorAll("button, a")).filter((el) => {
            if (!(el instanceof HTMLElement)) return false;
            if (el.closest(`#${BAR_ID}`) || el.closest(`#${MENU_ID}, #${CATEGORY_ADD_ID}`)) return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        });
    }

    // 같은 값을 다시 쓰면 속성 변경 기록과 스타일 재계산만 생기므로 바뀐 값만 쓴다.
    function setAttributeIfChanged(el, name, value) {
        if (el.getAttribute(name) !== value) el.setAttribute(name, value);
    }

    function setStyleIfChanged(style, name, value) {
        if (style.getPropertyValue(name) !== value) style.setProperty(name, value);
    }

    function clearToolbarPosition(bar) {
        for (const name of ["left", "top", "width"]) {
            if (bar.style.getPropertyValue(name)) bar.style.removeProperty(name);
        }
    }

    function syncFontWithHostUi(bar, host) {
        if (!bar || !host) return;
        const controls = getVisibleHostControls(host);
        const fontSource =
            controls.find((el) => {
                return ["라이브", "동영상", "클립"].includes(normSpace(el.textContent));
            }) || controls[0];
        if (!fontSource) return;

        const fontStyle = getComputedStyle(fontSource);
        setStyleIfChanged(bar.style, "--bcgt-font-family", fontStyle.fontFamily);
        setStyleIfChanged(bar.style, "--bcgt-font-weight", fontStyle.fontWeight);
        setStyleIfChanged(bar.style, "--bcgt-font-size", "13px");
        setStyleIfChanged(bar.style, "--bcgt-line-height", "16px");

        const menu = document.getElementById(MENU_ID);
        if (menu) {
            setStyleIfChanged(menu.style, "font-size", "13px");
            setStyleIfChanged(menu.style, "line-height", "16px");
        }
    }

    function getContentLeft(route = getRoute(), context = null) {
        if (context && context.contentLeft !== undefined) return context.contentLeft;
        let value;
        if (route?.scope === "global-lives") {
            const sortRect = getGlobalSortRect(context);
            value = sortRect ? Math.max(0, Math.floor(sortRect.left) - 8) : 0;
        } else {
            const tabs = getContextTabLine(context, route);
            value = tabs ? Math.max(0, Math.floor(tabs.getBoundingClientRect().left) - 8) : 240;
        }
        if (context) context.contentLeft = value;
        return value;
    }

    function getTabBottom(route = getRoute(), context = null) {
        if (context && context.tabBottom !== undefined) return context.tabBottom;
        let value;
        if (route?.scope === "global-lives") {
            const sortRect = getGlobalSortRect(context);
            value = sortRect ? Math.max(0, Math.floor(sortRect.bottom) - 8) : 0;
        } else {
            const tabs = getContextTabLine(context, route);
            value = tabs ? Math.floor(tabs.getBoundingClientRect().bottom) - 8 : 0;
        }
        if (context) context.tabBottom = value;
        return value;
    }

    function idPattern(route) {
        if (route.tab === "lives") return /\/live\/([^/?#]+)/;
        if (route.tab === "videos") return /\/video\/(\d+)/;
        return /\/clips\/([^/?#]+)/;
    }

    function getItemId(route, href) {
        const match = String(href || "").match(idPattern(route));
        return match ? match[1] : "";
    }

    function isCardLinkCandidate(route, link, rect) {
        if (route.scope !== "global-lives") return true;
        if (rect.width < 160 || rect.height < 90) return false;

        const media = link.querySelector("img, video, canvas");
        if (!media) return true;

        const mediaRect = media.getBoundingClientRect();
        return mediaRect.width >= 120 && mediaRect.height >= 70;
    }

    function findCardLinks(route, root = document, context = null) {
        if (context?.cardLinksByRoot?.has(root)) return context.cardLinksByRoot.get(root);
        const pattern = idPattern(route);
        const contentLeft = getContentLeft(route, context);
        const tabBottom = getTabBottom(route, context);
        const seen = new Set();
        // 격자 안에서는 카드(격자의 자식)마다 링크 하나만 남긴다. 같은 열의 다른 행에 같은 방송 카드가 붙어도
        // 각 카드가 수집되게 한다. 문서 전체에서 격자를 찾을 때는 카드 경계를 몰라 링크 주소와 열로 센다.
        const scopedToGrid = root instanceof HTMLElement;
        const links = Array.from(root.querySelectorAll("a[href]")).filter((link) => {
            const href = link.getAttribute("href") || "";
            if (!pattern.test(href)) return false;
            const id = getItemId(route, href);
            if (!id) return false;
            const card = scopedToGrid ? findGridChild(root, link) : null;
            if (scopedToGrid && (!card || seen.has(card))) return false;
            const rect = link.getBoundingClientRect();
            const seenKey = card || `${href}|${Math.round(rect.x)}`;
            if (!card && seen.has(seenKey)) return false;
            if (rect.width <= 0 || rect.height <= 0) return false;
            if (rect.left < contentLeft || rect.top < tabBottom) return false;
            if (!isCardLinkCandidate(route, link, rect)) return false;
            seen.add(seenKey);
            return true;
        });
        context?.cardLinksByRoot?.set(root, links);
        return links;
    }

    function findGridChild(grid, node) {
        let card = node;
        while (card && card.parentElement && card.parentElement !== grid) card = card.parentElement;
        return card instanceof HTMLElement && card.parentElement === grid ? card : null;
    }

    function findGrid(route, links = null, context = null) {
        if (!links) links = findCardLinks(route, document, context);
        if (links.length < 2) return null;

        const counts = new Map();
        for (const link of links) {
            let node = link.parentElement;
            let depth = 0;
            while (node && depth < 9) {
                counts.set(node, (counts.get(node) || 0) + 1);
                node = node.parentElement;
                depth++;
            }
        }

        let best = null;
        let bestScore = -1;
        for (const [node, count] of counts) {
            if (count < Math.min(links.length, 3)) continue;
            const rect = node.getBoundingClientRect();
            if (rect.width < 300 || rect.height < 80) continue;
            const childCount = node.children?.length || 0;
            const score = count * 1000 + childCount - Math.round(rect.height / 100);
            if (score > bestScore) {
                best = node;
                bestScore = score;
            }
        }
        if (best) {
            cachedGrid = best;
            cachedGridKey = listStateKey(route, context);
        }
        return best;
    }

    function getCachedGrid(route, context = null) {
        if (!cachedGrid?.isConnected || cachedGridKey !== listStateKey(route, context)) return null;
        if (findCardLinks(route, cachedGrid, context).length < 2) return null;
        return cachedGrid;
    }

    function readCardDomParts(card) {
        const parts = [];
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                const parent = node.parentElement;
                if (parent?.closest?.(`[${FOLLOWER_BADGE_ATTR}="1"]`)) return NodeFilter.FILTER_REJECT;
                if (parent?.closest?.(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`)) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            },
        });
        while (walker.nextNode()) parts.push(walker.currentNode.nodeValue || "");
        return parts;
    }

    function getCardDomText(card) {
        if (card.__bcgtDomText) return card.__bcgtDomText;

        const parts = readCardDomParts(card);
        card.__bcgtDomFields = parts.map(normalizeSearchText).filter(Boolean);
        const text = normSpace(parts.join(" "));
        card.__bcgtDomText = text;
        return text;
    }

    // 검색 단어는 카드 글자 조각마다 따로 찾는다. 조각을 이어 붙이면 칸 경계를 넘어 엉뚱하게 일치한다.
    function getCardDomFields(card) {
        if (!Array.isArray(card.__bcgtDomFields)) {
            card.__bcgtDomFields = readCardDomParts(card).map(normalizeSearchText).filter(Boolean);
        }
        return card.__bcgtDomFields;
    }

    function invalidateCardText(card) {
        delete card.__bcgtDomText;
        delete card.__bcgtDomFields;
    }

    function createCardEntry(card, id, link, meta = null) {
        const domText = meta?.id
            ? normSpace([getCardDomText(card), buildMetaSearchText(meta)].join(" "))
            : getCardDomText(card);
        if (meta?.id) card.__bcgtDomText = domText;
        return {
            id,
            card,
            link,
            order: Number(card.getAttribute(ORDER_ATTR)) || 0,
            domText,
        };
    }

    function prepareCardIdentity(card, id) {
        if (!(card instanceof HTMLElement) || !id) return;
        const previousId = card.getAttribute(CARD_ID_ATTR);
        if (previousId && previousId !== id) {
            invalidateCardText(card);
            card.removeAttribute(HIDE_ATTR);
            card.removeAttribute(ORDER_ATTR);
            removeFollowerBadge(card);
            removeLiveElapsedBadge(card);
        }
        card.setAttribute(CARD_ID_ATTR, id);
        if (!card.hasAttribute(ORDER_ATTR)) {
            card.setAttribute(ORDER_ATTR, String(orderCounter++));
        }
    }

    function isInjectedCard(card) {
        return card.getAttribute(INJECTED_ATTR) === "1";
    }

    // 같은 방송 id의 카드는 한 entry로 추적한다. 원본 카드가 추가 카드보다 우선하고,
    // 원본끼리 겹치면 뒤 카드를 duplicates에 남겨 첫 카드의 표시 판정을 함께 받게 한다.
    function addCardEntry(entries, byCard, indexById, card, id, link) {
        if (byCard.has(card)) return;
        const index = indexById.get(id);
        if (index === undefined) {
            prepareCardIdentity(card, id);
            setAttributeIfChanged(card, CARD_ATTR, "1");
            byCard.add(card);
            indexById.set(id, entries.length);
            entries.push(createCardEntry(card, id, link));
            return;
        }
        const primary = entries[index];
        if (isInjectedCard(card) && !isInjectedCard(primary.card)) {
            card.remove();
            return;
        }
        prepareCardIdentity(card, id);
        setAttributeIfChanged(card, CARD_ATTR, "1");
        byCard.add(card);
        if (isInjectedCard(primary.card) && !isInjectedCard(card)) {
            // 추가 카드로 보이던 방송의 원본 카드가 뒤 페이지로 붙으면 추가 카드를 지우고 원본을 판정한다.
            primary.card.remove();
            entries[index] = { ...createCardEntry(card, id, link), duplicates: primary.duplicates };
            return;
        }
        (primary.duplicates ||= []).push(card);
    }

    function getExistingCardEntries(route, entries, byCard, indexById) {
        for (const card of Array.from(document.querySelectorAll(`[${CARD_ATTR}="1"]`))) {
            if (!(card instanceof HTMLElement) || !card.isConnected) continue;
            const { anchors, hrefs } = readCardLinks(card);
            const index = hrefs.findIndex((href) => getItemId(route, href));
            const id = getItemId(route, hrefs[index]);
            if (!id) continue;
            addCardEntry(entries, byCard, indexById, card, id, anchors[index]);
        }
        return entries;
    }

    function getCardEntries(route, context = null) {
        const entries = [];
        const byCard = new Set();
        const indexById = new Map();
        getExistingCardEntries(route, entries, byCard, indexById);
        const cached = getCachedGrid(route, context);
        const grid = cached || findGrid(route, undefined, context);
        if (!grid) return entries;

        for (const link of findCardLinks(route, grid, context)) {
            const id = getItemId(route, link.getAttribute("href"));
            if (!id) continue;
            const card = findGridChild(grid, link);
            if (!card) continue;
            addCardEntry(entries, byCard, indexById, card, id, link);
        }
        return entries;
    }

    function parseCount(value) {
        const raw = String(value || "")
            .replace(/,/g, "")
            .trim();
        const match = raw.match(/([\d.]+)\s*(만|천)?/);
        if (!match) return 0;
        const base = Number(match[1]);
        if (!Number.isFinite(base)) return 0;
        if (match[2] === "만") return Math.round(base * 10000);
        if (match[2] === "천") return Math.round(base * 1000);
        return Math.round(base);
    }

    function parseViewsFromText(route, text) {
        const value = String(text || "");
        if (route.tab === "lives") {
            const live = value.match(/LIVE\s*([\d,.]+(?:만|천)?)\s*명/) || value.match(/([\d,.]+(?:만|천)?)\s*명/);
            return live ? parseCount(live[1]) : 0;
        }
        if (route.tab === "clips") {
            const clip = value.match(/재생\s*수\s*([\d,.]+(?:만|천)?)/);
            return clip ? parseCount(clip[1]) : 0;
        }
        const video = value.match(/조회수\s*([\d,.]+(?:만|천)?)\s*회/);
        return video ? parseCount(video[1]) : 0;
    }

    function clearSearchApplyTimer() {
        if (searchApplyTimer) window.clearTimeout(searchApplyTimer);
        searchApplyTimer = 0;
    }

    // 검색 입력의 지연 적용은 사용자의 입력이라 목록 상태 키 변경(첫 카드 렌더·정렬)에서는 남긴다.
    // 경로 이동·도구 해제·런타임 종료에서만 resetMetadata·removeTools가 취소한다.
    function resetSearchWork() {
        if (menuPositionFrame) cancelAnimationFrame(menuPositionFrame);
        menuPositionFrame = 0;
        if (autoLoadScrollTimer) window.clearTimeout(autoLoadScrollTimer);
        autoLoadScrollTimer = 0;
        lastAutoLoadScrollCheckAt = 0;
        injectedRenderKey = "";
        injectedRenderLimit = INJECTED_RENDER_BATCH_SIZE;
        pendingInjectedRender = false;
        applyGeneration++;
        metadataSearchController.reset();
        dataRepository.cancelMetadataSearch();
        dataRepository.cancelStreamerGrades();
    }

    function resetMetadata(key = "", options) {
        resetGlobalLiveCount();
        clearSearchApplyTimer();
        resetSearchWork();
        dataRepository.resetMetadata(key, options);
    }

    function ensureRenderedMetadata(route, entries) {
        return dataRepository.ensureRenderedMetadata(
            route,
            entries.map((entry) => entry?.id),
            {
                maxPages: getMaxMetadataPages(),
                isCurrent: () => isFeatureEnabled() && routeKey(getMetadataRoute()) === routeKey(route),
            }
        );
    }

    function syncLoadingIndicator() {
        const bar = document.getElementById(BAR_ID);
        if (bar) bar.setAttribute("data-loading", loadingReasons.size ? "1" : "0");
    }

    function setLoading(on, reason = "default") {
        setLoadingReason(loadingReasons, on, reason, syncLoadingIndicator);
    }

    function clearLoading() {
        loadingReasons.clear();
        syncLoadingIndicator();
    }

    function getFollowerHydrationOptions(clearWhenDone, force) {
        return {
            maxPerPass: getFollowerFetchMaxPerPass(),
            concurrency: getFollowerFetchConcurrency(),
            delayMs: getFollowerFetchDelayMs(),
            clearWhenDone,
            shouldContinue: () => force || hasFollowerFilter(),
        };
    }

    function rememberFollowerRefreshRows(route, rows) {
        lastFollowerRefreshRouteKey = route ? routeKey(route) : "";
        lastFollowerRefreshRows = rows
            .filter((row) => row?.entry?.card?.isConnected)
            .map((row) => {
                const channelId = row.meta?.channelId || inferChannelIdFromCard(route, row.entry);
                return {
                    ...row,
                    meta: { ...row.meta, channelId },
                };
            })
            .filter((row) => row.meta.channelId);
    }

    function getRememberedFollowerRefreshRows(route) {
        if (!route || lastFollowerRefreshRouteKey !== routeKey(route)) return [];
        lastFollowerRefreshRows = lastFollowerRefreshRows.filter((row) => row?.entry?.card?.isConnected);
        return lastFollowerRefreshRows;
    }

    function syncFollowerVisibilityRows(rows) {
        if (!hasFollowerFilter()) return;
        const terms = currentSearchTerms();
        for (const row of rows) {
            // 겹친 카드만 통과해 보이던 방송도 있어 대표 카드까지 카드마다 자기 글자·카테고리·태그로 판정한다.
            setEntryHidden(row.entry, isCardRowHidden(row, terms), (card) =>
                isCardRowHidden(cardRowFor(row, card), terms)
            );
        }
    }

    function setCardHidden(card, hidden) {
        if (!(card instanceof HTMLElement)) return;
        if (hidden) {
            if (card.getAttribute(HIDE_ATTR) !== "1") card.setAttribute(HIDE_ATTR, "1");
            return;
        }
        if (card.hasAttribute(HIDE_ATTR)) card.removeAttribute(HIDE_ATTR);
    }

    // 같은 방송의 겹친 원본 카드는 쓰기 직전에 카드마다 현재 정체성을 다시 확인한다. 다른 방송으로
    // 재사용된 카드는 entry에서 빼고 옛 판정을 쓰지 않는다(다음 적용이 새 정체성으로 다시 수집한다).
    // 판정을 넘기면 겹친 카드도 자기 카테고리·태그·글자로 따로 판정하고, 없으면 대표 카드 값을 쓴다.
    function setEntryHidden(entry, hidden, isDuplicateHidden = null) {
        setCardHidden(entry.card, hidden);
        if (!entry.duplicates?.length) return;
        const route = getRoute();
        entry.duplicates = entry.duplicates.filter(
            (card) =>
                Boolean(route) && card !== entry.card && isCurrentFollowerRow(route, { entry: { id: entry.id, card } })
        );
        for (const card of entry.duplicates) setCardHidden(card, isDuplicateHidden ? isDuplicateHidden(card) : hidden);
    }

    // 겹친 원본 카드 하나를 대표 행의 메타데이터와 함께 판정할 행이다. 검색 글자·카테고리·태그는 그 카드에서 읽는다.
    function cardRowFor(row, card) {
        return card === row.entry.card ? row : { ...row, entry: { ...row.entry, card, duplicates: undefined } };
    }

    function isCardRowHidden(cardRow, terms) {
        return !matchesSearchTerms(rowSearchFields(cardRow), terms) || !passesStickyFilters(cardRow);
    }

    // 대표 카드와 지금도 같은 방송을 가리키는 겹친 카드의 판정 행이다. 재사용된 겹친 카드는 entry에서 뺀다.
    function currentCardRows(route, row) {
        const { entry } = row;
        if (!entry.duplicates?.length) return [row];
        entry.duplicates = entry.duplicates.filter(
            (card) => card !== entry.card && isCurrentFollowerRow(route, { entry: { id: entry.id, card } })
        );
        return [row, ...entry.duplicates.map((card) => cardRowFor(row, card))];
    }

    // 저장소는 남은 회차를 예약하면 로딩을 다음 호출에 맡긴다. 소비자가 조회할 채널이 없어
    // 저장소를 부르지 않을 때 예약·진행 중 조회도 없으면 여기서 팔로워 로딩을 끈다.
    function settleFollowerLoading() {
        if (loadingReasons.has("followers") && !dataRepository.isFollowerHydrationPending())
            setLoading(false, "followers");
    }

    async function refreshFollowerHydrationRows() {
        const route = getMetadataRoute();
        const rememberedRows = getRememberedFollowerRefreshRows(route);
        if (!route || !rememberedRows.length || (!hasFollowerFilter() && !areFollowerBadgesEnabled())) {
            settleFollowerLoading();
            return;
        }
        const rows = (hasFollowerFilter() ? rememberedRows : getRowsNearViewport(rememberedRows)).filter(
            (row) =>
                currentCardRows(route, row).some(passesRowCategoryExclusions) &&
                !readFollowerCache(row.meta.channelId).hit
        );
        if (!rows.length) {
            settleFollowerLoading();
            return;
        }
        const generation = applyGeneration;
        const filterKey = getActiveFilterKey();
        const refreshed = await dataRepository.refreshFollowers(
            rows.map((row) => row.meta?.channelId),
            getFollowerHydrationOptions(true, true)
        );
        if (
            !refreshed ||
            generation !== applyGeneration ||
            filterKey !== getActiveFilterKey() ||
            !isFeatureEnabled() ||
            routeKey(getMetadataRoute()) !== routeKey(route)
        )
            return;
        const currentRows = rows.filter(
            (row) => readFollowerCache(row.meta.channelId).hit && isCurrentFollowerRow(route, row)
        );
        syncFollowerBadges(route, currentRows);
        syncFollowerVisibilityRows(currentRows);
    }

    function hydrateFilteredCandidates(route, metas, isCurrent) {
        const ids = [...new Set(metas.map((meta) => meta?.channelId).filter(Boolean))].filter(
            (id) => !readFollowerCache(id).hit
        );
        if (!ids.length) {
            settleFollowerLoading();
            return false;
        }
        void dataRepository.refreshFollowers(ids, getFollowerHydrationOptions(true, false)).then((refreshed) => {
            // A cooldown can finish without fetching anything. Only new answers require another apply.
            if (
                refreshed &&
                isCurrent() &&
                routeKey(getMetadataRoute()) === routeKey(route) &&
                ids.some((id) => readFollowerCache(id).hit)
            )
                scheduleApply();
        });
        return true;
    }

    function isCurrentFollowerRow(route, row) {
        const card = row?.entry?.card;
        if (!card?.isConnected || card.getAttribute(CARD_ID_ATTR) !== row.entry.id) return false;
        const href = readCardHrefs(card).find((item) => getItemId(route, item));
        return getItemId(route, href) === row.entry.id;
    }

    // 필터가 없을 때 팔로워 배지는 화면 근처 카드만 채운다.
    // 멀리 있는 카드는 스크롤로 가까워질 때 보충 조회한다.
    function getRowsNearViewport(rows) {
        const viewTop = -window.innerHeight * 0.5;
        const viewBottom = window.innerHeight * 2;
        return rows.filter((row) => {
            const card = row.entry?.card;
            if (!(card instanceof HTMLElement)) return false;
            const rect = card.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            return rect.bottom >= viewTop && rect.top <= viewBottom;
        });
    }

    function createFilterStates() {
        return Object.fromEntries(FILTER_KINDS.map((kind) => [kind, createFilterState()]));
    }

    function filterRange(kind) {
        if (kind === "duration" && !durationFilterAvailable) return { min: 0, max: 0 };
        return effectiveRange(filterStates[kind]);
    }

    function currentSearchTerms() {
        if (searchTermsCache.query !== currentQuery) {
            searchTermsCache = { query: currentQuery, terms: parseSearchTerms(currentQuery) };
        }
        return searchTermsCache.terms;
    }

    function buildMetaSearchFields(meta) {
        if (!meta) return [];
        if (Array.isArray(meta._bcgtSearchFields)) return meta._bcgtSearchFields;
        const fields = [meta.title, meta.channelName, meta.categoryName, ...(Array.isArray(meta.tags) ? meta.tags : [])]
            .map(normalizeSearchText)
            .filter(Boolean);
        if (meta.id) meta._bcgtSearchFields = fields;
        return fields;
    }

    function rowSearchFields(row) {
        const card = row.entry?.card;
        return [...(card ? getCardDomFields(card) : []), ...buildMetaSearchFields(row.meta)];
    }

    function hasFollowerFilter() {
        return isActiveRange(filterRange("followers"));
    }

    function hasViewFilter() {
        return isActiveRange(filterRange("views"));
    }

    function hasDurationFilter() {
        return isActiveRange(filterRange("duration"));
    }

    function hasActiveFilters() {
        return hasMenuFilters() || hasCategoryExclusions();
    }

    function hasMenuFilters() {
        return hasNumericFilters() || streamerGrades.length > 0;
    }

    function metaStreamerGrade(meta) {
        if (meta?.verifiedMarkType === "PARTNER" || meta?.verifiedMarkType === "CHALLENGER")
            return meta.verifiedMarkType;
        if (meta?.verifiedMarkType != null) return "";
        return dataRepository.readStreamerGrade(meta?.channelId).grade;
    }

    function rowStreamerGrade(row) {
        const id = row.meta?.channelId;
        if (/^[a-f0-9]{32}$/i.test(id) && row.entry?.card?.getAttribute(INJECTED_ATTR) !== "1") {
            // 인증 마크는 현재 채널 링크 안에서만 읽는다. 썸네일·방제·다른 채널의 마크는 제외한다.
            const marks =
                row.entry?.card?.querySelectorAll(
                    `a[href="/${id}"] :is(${CheeseSpanner.utils.verifiedMarks.selector})`
                ) || [];
            for (const mark of marks) {
                const grade = CheeseSpanner.utils.verifiedMarks.read(mark.className)?.grade;
                if (grade === "PARTNER" || grade === "CHALLENGER") return grade;
            }
            if (marks.length) return "";
        }
        return metaStreamerGrade(row.meta);
    }

    function passesStreamerGrade(meta, row = null) {
        return !streamerGrades.length || streamerGrades.includes(row ? rowStreamerGrade(row) : metaStreamerGrade(meta));
    }

    function needsStreamerGradeLookup(meta) {
        if (!streamerGrades.length || metaStreamerGrade(meta) || dataRepository.readStreamerGrade(meta?.channelId).hit)
            return false;
        if (typeof meta?.verifiedMarkType === "string") return false;
        return (
            meta?.verifiedMarkType === undefined || streamerGrades.includes("PRO") || streamerGrades.includes("GENERAL")
        );
    }

    function hasNumericFilters() {
        return hasFollowerFilter() || hasViewFilter() || hasDurationFilter();
    }

    function activeFilterCount() {
        return FILTER_KINDS.filter((kind) => isActiveRange(filterRange(kind))).length + (streamerGrades.length ? 1 : 0);
    }

    function passesViewFilter(meta) {
        const { min, max } = filterRange("views");
        return passesCountRange(meta?.views, min, max);
    }

    function getLiveElapsedSeconds(meta, now = Date.now()) {
        const start = parseDateTime(meta?.publishDate);
        if (!start || start > now) return null;
        return Math.max(0, Math.floor((now - start) / 1000));
    }

    function passesDurationFilter(meta) {
        if (!hasDurationFilter()) return true;
        const elapsed = getLiveElapsedSeconds(meta);
        if (elapsed === null) return false;
        const { min, max } = filterRange("duration");
        return passesCountRange(elapsed, min, max);
    }

    function clearDurationFilterRefreshTimer() {
        if (!durationFilterRefreshTimer) return;
        window.clearTimeout(durationFilterRefreshTimer);
        durationFilterRefreshTimer = 0;
    }

    function scheduleDurationFilterRefresh(metadata) {
        clearDurationFilterRefreshTimer();
        if (!hasDurationFilter()) return;

        const { min: durationMin, max: durationMax } = filterRange("duration");
        const now = Date.now();
        let nextAt = Number.POSITIVE_INFINITY;
        for (const meta of metadata || []) {
            const start = parseDateTime(meta?.publishDate);
            if (!start || start > now) continue;
            const elapsed = Math.floor((now - start) / 1000);
            if (durationMin > 0 && elapsed < durationMin) {
                nextAt = Math.min(nextAt, start + durationMin * 1000);
            }
            if (durationMax > 0 && elapsed <= durationMax) {
                nextAt = Math.min(nextAt, start + (durationMax + 1) * 1000);
            }
        }
        if (!Number.isFinite(nextAt)) return;

        const delay = Math.max(50, Math.min(nextAt - now + 50, 2_147_000_000));
        durationFilterRefreshTimer = window.setTimeout(() => {
            durationFilterRefreshTimer = 0;
            scheduleApply();
        }, delay);
    }

    function resetViewFilterSnapshot() {
        viewFilterSnapshotKey = "";
        viewFilterSnapshotIds = new Set();
        viewFilterSnapshotOrder = new Map();
        viewFilterSnapshotNextOrder = 0;
    }

    function filterRangesKey() {
        return (
            FILTER_KINDS.map((kind) => {
                const { min, max } = filterRange(kind);
                return `${min}-${max}`;
            }).join("|") + `|${streamerGrades.join(",")}`
        );
    }

    function getViewFilterSnapshotKey(route, searchKey = currentSearchTerms().key) {
        if (!hasViewFilter()) return "";
        return [routeKey(route), searchKey, filterRangesKey()].join("|");
    }

    function syncViewFilterSnapshot(route, searchKey = currentSearchTerms().key) {
        const key = getViewFilterSnapshotKey(route, searchKey);
        if (!key) {
            resetViewFilterSnapshot();
            return "";
        }
        if (key !== viewFilterSnapshotKey) {
            viewFilterSnapshotKey = key;
            viewFilterSnapshotIds = new Set();
            viewFilterSnapshotOrder = new Map();
            viewFilterSnapshotNextOrder = 0;
        }
        return key;
    }

    function rowSnapshotId(row) {
        return row?.entry?.id || row?.meta?.id || "";
    }

    function isViewFilterSnapshotId(id) {
        return Boolean(hasViewFilter() && id && viewFilterSnapshotIds.has(String(id)));
    }

    function isViewFilterSnapshotRow(row) {
        return isViewFilterSnapshotId(rowSnapshotId(row));
    }

    function passesStickyViewFilter(row) {
        return passesViewFilter(row.meta) || isViewFilterSnapshotRow(row);
    }

    function passesStickyFilters(row) {
        if (!passesRowCategoryExclusions(row)) return false;
        if (!passesStreamerGrade(row.meta, row)) return false;
        if (!passesStickyViewFilter(row)) return false;
        if (!passesDurationFilter(row.meta)) return false;
        return passesFollowerFilter(row.meta);
    }

    function rememberVisibleRows(rows) {
        if (!hasViewFilter() || !viewFilterSnapshotKey) return;
        for (const row of rows) {
            const id = rowSnapshotId(row);
            if (!id || viewFilterSnapshotIds.has(id)) continue;
            viewFilterSnapshotIds.add(id);
            viewFilterSnapshotOrder.set(id, viewFilterSnapshotNextOrder++);
        }
    }

    function getStableVisibleOrder(row) {
        const id = rowSnapshotId(row);
        if (id && viewFilterSnapshotOrder.has(id)) return viewFilterSnapshotOrder.get(id);
        if (hasViewFilter() && viewFilterSnapshotKey) {
            return viewFilterSnapshotNextOrder + (Number(row?.entry?.order) || 0);
        }
        return Number(row?.entry?.order) || 0;
    }

    function passesFollowerFilter(meta) {
        if (!hasFollowerFilter()) return true;
        const channelId = meta?.channelId;
        const cached = channelId ? readFollowerCache(channelId) : { hit: false };
        if (!cached.hit || cached.count === null) return false;
        const { min, max } = filterRange("followers");
        return passesCountRange(cached.count, min, max);
    }

    function passesMetaFilters(meta, terms = currentSearchTerms()) {
        if (!passesMetaCategoryExclusions(meta)) return false;
        if (!passesStreamerGrade(meta)) return false;
        if (!matchesSearchTerms(buildMetaSearchFields(meta), terms)) return false;
        if (!passesViewFilter(meta) && !isViewFilterSnapshotId(meta?.id)) return false;
        if (!passesDurationFilter(meta)) return false;
        return passesFollowerFilter(meta);
    }

    function setFilterState(kind, state) {
        if (!FILTER_KINDS.includes(kind)) return;
        filterStates = { ...filterStates, [kind]: state };
    }

    function resetFilterState() {
        filterStates = createFilterStates();
        streamerGrades = [];
        clearDurationFilterRefreshTimer();
        resetViewFilterSnapshot();
    }

    function buildMetaSearchText(meta) {
        meta = meta || {};
        if (meta?._bcgtSearchText) return meta._bcgtSearchText;
        const text = normalize(
            [meta.title, meta.channelName, meta.categoryName, ...(Array.isArray(meta.tags) ? meta.tags : [])].join(" ")
        );
        if (meta && meta.id) meta._bcgtSearchText = text;
        return text;
    }

    function channelHrefForId(channelId) {
        return typeof channelId === "string" && /^[a-f0-9]{32}$/i.test(channelId) ? `/${channelId}` : "";
    }

    function setInjectedChannelHref(anchor, href) {
        if (href) {
            anchor.setAttribute("href", href);
            return;
        }
        anchor.removeAttribute("href");
        for (const attr of ["aria-label", "title"]) {
            if (/채널로 이동$/.test(normSpace(anchor.getAttribute(attr)))) anchor.removeAttribute(attr);
        }
        for (const label of anchor.querySelectorAll(".blind, [class*='blind']")) {
            if (/채널로 이동$/.test(normSpace(label.textContent))) label.remove();
        }
    }

    function contentHref(route, meta) {
        if (route.tab === "lives") {
            const id = meta.channelId || meta.id;
            return /^[\w-]{1,100}$/.test(id) ? `/live/${id}` : "";
        }
        if (route.tab === "clips") return /^[\w-]{1,100}$/.test(meta.id) ? `/clips/${meta.id}` : "";
        return /^[1-9]\d{0,14}$/.test(meta.id) ? `/video/${meta.id}` : "";
    }

    function normalizeImageUrl(url) {
        const raw = String(url || "").replace(/\{type\}/gi, "720");
        if (raw === DEFAULT_PROFILE_IMAGE_URL) return raw;
        return normalizeChzzkImageUrl(raw, location.origin);
    }

    function formatDuration(seconds) {
        if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "";
        const total = Math.floor(seconds);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return h > 0
            ? `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
            : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }

    // 치지직 openDate는 시간대 표시 없는 KST 글자라 브라우저 시간대가 아니라 공용 KST 해석을 쓴다.
    function parseDateTime(value) {
        const time = parseChzzkDate(value)?.getTime();
        return Number.isFinite(time) ? time : 0;
    }

    function formatElapsedSince(value, now = Date.now()) {
        const start = parseDateTime(value);
        if (!start) return "";
        return formatDuration(Math.max(0, (now - start) / 1000));
    }

    function formatDate(value) {
        const date = new Date(String(value || "").replace(" ", "T"));
        if (Number.isNaN(date.getTime())) return "";
        const y = String(date.getFullYear()).slice(-2);
        const m = String(date.getMonth() + 1).padStart(2, "0");
        const d = String(date.getDate()).padStart(2, "0");
        return `${y}.${m}.${d}`;
    }

    function setText(el, text) {
        if (el && text) el.textContent = text;
    }

    function setImageSource(img, url, alt = "") {
        if (!img) return false;
        const normalizedUrl = normalizeImageUrl(url);
        const sourceAttributes = [
            "src",
            "srcset",
            "data-src",
            "data-original",
            "data-lazy-src",
            "data-srcset",
            "data-lazy-srcset",
        ];
        const pictureSources = Array.from(img.closest("picture")?.querySelectorAll("source") || []);
        if (!normalizedUrl) {
            for (const attr of sourceAttributes) img.removeAttribute(attr);
            for (const source of pictureSources) {
                for (const attr of sourceAttributes) source.removeAttribute(attr);
            }
            return false;
        }
        img.setAttribute("loading", "lazy");
        img.setAttribute("decoding", "async");
        img.removeAttribute("fetchpriority");
        img.setAttribute("src", normalizedUrl);
        img.removeAttribute("srcset");
        for (const attr of ["data-src", "data-original", "data-lazy-src", "data-srcset", "data-lazy-srcset"]) {
            if (img.hasAttribute(attr)) img.setAttribute(attr, normalizedUrl);
        }
        for (const source of pictureSources) {
            source.setAttribute("srcset", normalizedUrl);
            for (const attr of ["data-src", "data-original", "data-lazy-src", "data-srcset", "data-lazy-srcset"]) {
                if (source.hasAttribute(attr)) source.setAttribute(attr, normalizedUrl);
            }
        }
        if (alt && img.hasAttribute("alt")) img.setAttribute("alt", alt);
        return true;
    }

    function formatViewerCount(count) {
        const value = Number(count);
        if (!Number.isFinite(value) || value < 0) return "";
        return `${Math.round(value).toLocaleString("ko-KR")}명`;
    }

    function formatCompactFollowerUnit(value) {
        const compact = Math.floor(value * 10) / 10;
        return Number.isInteger(compact) ? String(compact) : compact.toFixed(1);
    }

    function formatCompactCount(count) {
        const value = Math.floor(Number(count) || 0);
        if (value >= 10000) return `${formatCompactFollowerUnit(value / 10000)}만`;
        if (value >= 1000) return `${formatCompactFollowerUnit(value / 1000)}천`;
        return value.toLocaleString("ko-KR");
    }

    function formatFollowerBadgeCount(count) {
        if (!(count > 0)) return "";
        return formatCompactCount(count) + (count < 1000 ? "명" : "");
    }

    function replaceViewerCountText(value, countText) {
        return String(value || "").replace(/([\d,.]+(?:만|천)?\s*명)/g, countText);
    }

    function updateLiveViewerCount(card, count) {
        const countText = formatViewerCount(count);
        if (!countText) return;

        const textNodes = [];
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) textNodes.push(walker.currentNode);

        const countPattern = /([\d,.]+(?:만|천)?\s*명)/;
        for (const node of textNodes) {
            const value = node.nodeValue || "";
            if (!countPattern.test(value)) continue;
            node.nodeValue = replaceViewerCountText(value, countText);
        }

        const compactCountPattern = /^(LIVE\s*)?[\d,.]+(?:만|천)?\s*명$/;
        const elements = Array.from(card.querySelectorAll("*")).filter((el) => {
            const text = normSpace(el.textContent);
            if (!compactCountPattern.test(text)) return false;
            return !Array.from(el.children).some((child) => compactCountPattern.test(normSpace(child.textContent)));
        });
        for (const el of elements) {
            el.textContent = replaceViewerCountText(el.textContent, countText);
        }

        for (const el of card.querySelectorAll("[aria-label], [title]")) {
            for (const attr of ["aria-label", "title"]) {
                const value = el.getAttribute(attr);
                if (value && countPattern.test(value)) el.setAttribute(attr, replaceViewerCountText(value, countText));
            }
        }
    }

    function getImageArea(img) {
        if (!img) return 0;
        const rect = img.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return rect.width * rect.height;
        const width = Number(img.getAttribute("width")) || img.naturalWidth || 0;
        const height = Number(img.getAttribute("height")) || img.naturalHeight || 0;
        return width * height;
    }

    function getImagePairs(template, card) {
        const templateImages = Array.from(template.querySelectorAll("img"));
        const cardImages = Array.from(card.querySelectorAll("img"));
        return templateImages
            .map((templateImg, index) => ({ templateImg, img: cardImages[index], index }))
            .filter((pair) => pair.img);
    }

    function pickThumbnailImage(pairs, card) {
        const best = pairs.slice().sort((a, b) => getImageArea(b.templateImg) - getImageArea(a.templateImg))[0];
        return best?.img || card.querySelector("img");
    }

    function pickCardThumbnailImage(card) {
        return (
            Array.from(card.querySelectorAll("img"))
                .filter((img) => !img.closest(`[${FOLLOWER_BADGE_WRAP_ATTR}="1"], [${FOLLOWER_BADGE_ATTR}="1"]`))
                .sort((a, b) => getImageArea(b) - getImageArea(a))[0] || null
        );
    }

    function imageAttrs(img) {
        return [
            img?.getAttribute("class"),
            img?.parentElement?.getAttribute("class"),
            img?.closest("a")?.getAttribute("class"),
            img?.closest("a")?.getAttribute("href"),
            img?.getAttribute("src"),
        ].join(" ");
    }

    function profileImageScore(img, thumbImg) {
        if (!img || img === thumbImg) return 0;
        const attrs = imageAttrs(img);
        const rect = img.getBoundingClientRect();
        const width = rect.width || Number(img.getAttribute("width")) || img.naturalWidth || 0;
        const height = rect.height || Number(img.getAttribute("height")) || img.naturalHeight || 0;
        const area = getImageArea(img);
        const scoreFromAttrs = /profile|avatar|channel|name|creator|streamer|nng-phinf/i.test(attrs) ? 100 : 0;
        const scoreFromShape =
            width > 0 && height > 0 && width <= 96 && height <= 96 && Math.abs(width - height) <= 24 ? 40 : 0;
        const scoreFromSize = area >= 24 * 24 && area <= 96 * 96 ? 20 : 0;
        return scoreFromAttrs + scoreFromShape + scoreFromSize;
    }

    function profileImagePairScore(pair, thumbImg) {
        if (!pair?.img || pair.img === thumbImg) return 0;
        const attrs = [imageAttrs(pair.templateImg), imageAttrs(pair.img)].join(" ");
        const attrScore = /profile|avatar|channel|name|creator|streamer|nng-phinf/i.test(attrs) ? 100 : 0;
        return attrScore + profileImageScore(pair.templateImg, null) + profileImageScore(pair.img, thumbImg);
    }

    function profileImageUrl(meta) {
        const url = normalizeImageUrl(meta?.channelImageUrl);
        if (!url) return DEFAULT_PROFILE_IMAGE_URL;
        const parsed = new URL(url);
        // Match the measured native avatar size instead of decoding multi-megapixel profile originals.
        if (parsed.hostname === "nng-phinf.pstatic.net" && !parsed.searchParams.has("type")) {
            parsed.searchParams.set("type", "f160_160_na");
        }
        return parsed.href;
    }

    function updateProfileImage(pairs, card, thumbImg, meta) {
        const url = profileImageUrl(meta);
        const profilePair = pairs
            .map((pair) => ({ pair, score: profileImagePairScore(pair, thumbImg) }))
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score)[0]?.pair;
        const profileImg =
            profilePair?.img ||
            Array.from(card.querySelectorAll("img"))
                .map((img) => ({ img, score: profileImageScore(img, thumbImg) }))
                .filter((entry) => entry.score > 0)
                .sort((a, b) => b.score - a.score)[0]?.img;
        setImageSource(profileImg, url, meta.channelName);
        return Boolean(profileImg);
    }

    function updateProfileBackgroundImage(card, meta) {
        const url = normalizeImageUrl(profileImageUrl(meta));
        const target = Array.from(card.querySelectorAll("*")).find((el) => {
            if (!(el instanceof HTMLElement)) return false;
            const attrs = [
                el.getAttribute("class"),
                el.parentElement?.getAttribute("class"),
                el.closest("a")?.getAttribute("href"),
                el.style.backgroundImage,
            ].join(" ");
            return /url\(/.test(el.style.backgroundImage) && /profile|avatar|channel|nng-phinf/i.test(attrs);
        });
        if (target && url) target.style.backgroundImage = `url("${url}")`;
    }

    function pickProfileImage(card) {
        const images = Array.from(card.querySelectorAll("img")).filter(
            (img) => !img.closest(`[${FOLLOWER_BADGE_ATTR}="1"]`)
        );
        if (!images.length) return null;

        const thumbImg = images.slice().sort((a, b) => getImageArea(b) - getImageArea(a))[0];
        return (
            images
                .filter((img) => img !== thumbImg)
                .map((img) => ({ img, score: profileImageScore(img, thumbImg) }))
                .filter((entry) => entry.score > 0)
                .sort((a, b) => b.score - a.score)[0]?.img || null
        );
    }

    function unwrapFollowerBadgeHost(wrap) {
        const parent = wrap?.parentNode;
        if (!parent) return;
        while (wrap.firstChild) parent.insertBefore(wrap.firstChild, wrap);
        wrap.remove();
    }

    function removeFollowerBadge(card) {
        delete card.__bcgtFollowerBadgeKey;
        card.querySelectorAll(`[${FOLLOWER_BADGE_ATTR}="1"]`).forEach((badge) => badge.remove());
        card.querySelectorAll(`[${FOLLOWER_BADGE_WRAP_ATTR}="1"]`).forEach((wrap) => {
            if (!wrap.querySelector(`[${FOLLOWER_BADGE_ATTR}="1"]`)) unwrapFollowerBadgeHost(wrap);
        });
    }

    function clearFollowerBadges(root = document) {
        root.querySelectorAll(`[${CARD_ATTR}="1"]`).forEach((card) => {
            delete card.__bcgtFollowerBadgeKey;
            delete card.__bcgtProfileImage;
        });
        root.querySelectorAll(`[${FOLLOWER_BADGE_ATTR}="1"]`).forEach((badge) => badge.remove());
        root.querySelectorAll(`[${FOLLOWER_BADGE_WRAP_ATTR}="1"]`).forEach(unwrapFollowerBadgeHost);
    }

    function ensureFollowerBadgeWrap(profileImg) {
        const existing = profileImg.closest(`[${FOLLOWER_BADGE_WRAP_ATTR}="1"]`);
        if (existing) return existing;

        let host = profileImg.closest("a[href], button");
        if (!host || host.querySelectorAll("img").length !== 1) {
            const picture = profileImg.closest("picture");
            if (picture && picture.querySelectorAll("img").length === 1) {
                host = picture;
            } else {
                const parent = profileImg.parentElement;
                host =
                    parent && parent.querySelectorAll("img").length === 1 && normSpace(parent.textContent).length <= 20
                        ? parent
                        : profileImg;
            }
        }

        const parent = host.parentNode;
        if (!parent) return null;
        const wrap = document.createElement("span");
        wrap.setAttribute(FOLLOWER_BADGE_WRAP_ATTR, "1");
        parent.insertBefore(wrap, host);
        wrap.appendChild(host);
        return wrap;
    }

    function getCachedProfileImage(card) {
        const cached = card.__bcgtProfileImage;
        if (cached?.isConnected && card.contains(cached) && !cached.closest(`[${FOLLOWER_BADGE_ATTR}="1"]`)) {
            return cached;
        }
        const profileImg = pickProfileImage(card);
        card.__bcgtProfileImage = profileImg || null;
        return profileImg;
    }

    function readFollowerBadgeCount(channelId) {
        const cached = channelId ? readFollowerCache(channelId) : { hit: false, count: 0 };
        return cached.hit ? cached.count : 0;
    }

    function syncFollowerBadge(card, meta) {
        const count = readFollowerBadgeCount(meta?.channelId);
        const label = formatFollowerBadgeCount(count);
        if (!label) {
            if (card.__bcgtFollowerBadgeKey || card.querySelector(`[${FOLLOWER_BADGE_ATTR}="1"]`)) {
                removeFollowerBadge(card);
            }
            return;
        }

        const profileImg = getCachedProfileImage(card);
        if (!profileImg) {
            removeFollowerBadge(card);
            return;
        }

        const wrap = ensureFollowerBadgeWrap(profileImg);
        if (!wrap) return;
        let badge = wrap.querySelector(`[${FOLLOWER_BADGE_ATTR}="1"]`);
        if (!badge) {
            badge = document.createElement("span");
            badge.setAttribute(FOLLOWER_BADGE_ATTR, "1");
            wrap.appendChild(badge);
        }
        const title = `팔로워 ${Math.round(Number(count) || 0).toLocaleString("ko-KR")}명`;
        const renderKey = `${label}|${title}`;
        if (card.__bcgtFollowerBadgeKey === renderKey && badge.textContent === label && badge.title === title) return;
        badge.textContent = label;
        badge.setAttribute("title", title);
        card.__bcgtFollowerBadgeKey = renderKey;
    }

    function inferChannelIdFromCard(route, entry) {
        if (entry?.meta?.channelId) return entry.meta.channelId;
        if (route.tab === "lives" && entry?.id) return entry.id;
        const channelHref = (entry?.card ? readCardHrefs(entry.card) : []).find((href) =>
            /^\/[a-f0-9]{32}(?:[/?#]|$)/i.test(href)
        );
        return channelHref ? channelHref.match(/^\/([a-f0-9]{32})/i)?.[1] || "" : "";
    }

    function prepareFollowerBadges(route, rows) {
        // 배지를 붙일 카드의 프로필 이미지를 먼저 모두 찾아 둔다. 찾는 동안 이미지 크기를 읽으므로
        // 쓰기와 섞으면 처음 보는 카드마다 레이아웃을 다시 계산하게 된다.
        const targets = rows.map((row) => ({
            card: row.entry.card,
            meta: { ...row.meta, channelId: row.meta?.channelId || inferChannelIdFromCard(route, row.entry) },
        }));
        for (const { card, meta } of targets) {
            if (formatFollowerBadgeCount(readFollowerBadgeCount(meta.channelId))) getCachedProfileImage(card);
        }
        return targets;
    }

    function writeFollowerBadges(targets) {
        for (const { card, meta } of targets) syncFollowerBadge(card, meta);
    }

    function syncFollowerBadges(route, rows) {
        if (!areFollowerBadgesEnabled()) {
            clearFollowerBadges();
            return;
        }
        writeFollowerBadges(prepareFollowerBadges(route, rows));
    }

    function clearLiveElapsedTimer() {
        if (!liveElapsedTimer) return;
        window.clearInterval(liveElapsedTimer);
        liveElapsedTimer = 0;
    }

    function refreshLiveElapsedBadge(badge, now = Date.now()) {
        const start = Number(badge.getAttribute("data-bcgt-live-start")) || 0;
        if (!start) return;
        const text = formatDuration(Math.max(0, (now - start) / 1000));
        if (!text) return;
        if (badge.textContent !== text) badge.textContent = text;
        setAttributeIfChanged(badge, "title", `방송 진행 시간 ${text}`);
    }

    function updateLiveElapsedBadgesNow(root = document) {
        if (stopIfContextLost()) return;
        if (!root.querySelector(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`)) {
            clearLiveElapsedTimer();
            return;
        }
        // 배지는 썸네일에 마우스를 올리거나 초점이 있을 때만 보이므로(CSS) 보이는 배지만 고친다.
        // 숨은 배지까지 매초 고치면 카드 수만큼 DOM 변경이 생겨 다른 기능의 변경 감시까지 깨운다.
        const now = Date.now();
        for (const badge of root.querySelectorAll(ACTIVE_LIVE_ELAPSED_BADGE_SELECTOR)) {
            refreshLiveElapsedBadge(badge, now);
        }
    }

    function handleLiveElapsedHostActivate(event) {
        // 보이기 시작하는 순간의 배지가 옛 값을 잠깐 보여 주지 않게 바로 맞춘다.
        const host = event.target?.closest?.(`[${LIVE_THUMB_HOST_ATTR}="1"]`);
        const badge = host?.querySelector(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`);
        if (badge) refreshLiveElapsedBadge(badge);
    }

    function ensureLiveElapsedTimer() {
        if (document.hidden) return;
        if (liveElapsedTimer) return;
        liveElapsedTimer = window.setInterval(() => updateLiveElapsedBadgesNow(), 1000);
    }

    function handleVisibilityChange() {
        if (stopIfContextLost()) return;
        if (document.hidden) {
            clearLiveElapsedTimer();
            return;
        }

        if (categoryStoreError?.retryOnShow) readCategoryState();
        if (document.querySelector(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`)) {
            updateLiveElapsedBadgesNow();
            ensureLiveElapsedTimer();
        }
    }

    function removeLiveElapsedBadge(card) {
        delete card.__bcgtLiveElapsedHost;
        delete card.__bcgtLiveElapsedKey;
        card.querySelectorAll(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`).forEach((badge) => badge.remove());
        card.querySelectorAll(`[${LIVE_THUMB_HOST_ATTR}="1"]`).forEach((host) => {
            if (!host.querySelector(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`)) {
                host.removeAttribute(LIVE_THUMB_HOST_ATTR);
            }
        });
    }

    function clearLiveElapsedBadges(root = document) {
        root.querySelectorAll(`[${CARD_ATTR}="1"]`).forEach((card) => {
            delete card.__bcgtLiveElapsedHost;
            delete card.__bcgtLiveElapsedKey;
        });
        root.querySelectorAll(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`).forEach((badge) => badge.remove());
        root.querySelectorAll(`[${LIVE_THUMB_HOST_ATTR}="1"]`).forEach((host) =>
            host.removeAttribute(LIVE_THUMB_HOST_ATTR)
        );
        clearLiveElapsedTimer();
    }

    function getLiveThumbnailHost(card, thumbImg) {
        if (!thumbImg) return null;
        const anchor = thumbImg.closest("a[href]");
        if (anchor && card.contains(anchor)) return anchor;
        const picture = thumbImg.closest("picture");
        if (picture?.parentElement && card.contains(picture.parentElement)) return picture.parentElement;
        return thumbImg.parentElement && card.contains(thumbImg.parentElement) ? thumbImg.parentElement : null;
    }

    function getCachedLiveThumbnailHost(card) {
        const cached = card.__bcgtLiveElapsedHost;
        if (cached?.isConnected && card.contains(cached)) return cached;
        const host = getLiveThumbnailHost(card, pickCardThumbnailImage(card));
        card.__bcgtLiveElapsedHost = host || null;
        return host;
    }

    function syncLiveElapsedBadge(card, meta, host = undefined) {
        const label = formatElapsedSince(meta?.publishDate);
        if (!label) {
            removeLiveElapsedBadge(card);
            return;
        }

        if (host === undefined) host = getCachedLiveThumbnailHost(card);
        if (!host) {
            removeLiveElapsedBadge(card);
            return;
        }

        if (host.getAttribute(LIVE_THUMB_HOST_ATTR) !== "1") host.setAttribute(LIVE_THUMB_HOST_ATTR, "1");
        let badge = host.querySelector(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`);
        if (!badge) {
            badge = document.createElement("span");
            badge.setAttribute(LIVE_ELAPSED_BADGE_ATTR, "1");
            host.appendChild(badge);
        }
        // 진행 시간 글자는 배지가 보일 때 고치므로, 방송 시작 시각이 바뀐 배지에만 처음 값을 쓴다.
        const start = String(parseDateTime(meta.publishDate));
        if (card.__bcgtLiveElapsedKey !== start || badge.getAttribute("data-bcgt-live-start") !== start) {
            const title = `방송 진행 시간 ${label}`;
            if (badge.textContent !== label) badge.textContent = label;
            if (badge.getAttribute("data-bcgt-live-start") !== start) badge.setAttribute("data-bcgt-live-start", start);
            if (badge.getAttribute("title") !== title) badge.setAttribute("title", title);
            card.__bcgtLiveElapsedKey = start;
        }
        ensureLiveElapsedTimer();
    }

    function prepareLiveElapsedBadges(rows) {
        // 썸네일 칸을 먼저 모두 찾아 둔다. 찾는 동안 이미지 크기를 읽으므로 쓰기와 섞지 않는다.
        return rows.map((row) => {
            const card = row.entry.card;
            const host = formatElapsedSince(row.meta?.publishDate) ? getCachedLiveThumbnailHost(card) : null;
            return { card, meta: row.meta, host };
        });
    }

    function writeLiveElapsedBadges(targets) {
        // 보이는 배지는 호버·초점이 시작될 때와 1초 타이머에서 고치므로 적용마다 다시 찾지 않는다.
        for (const { card, meta, host } of targets) syncLiveElapsedBadge(card, meta, host);
    }

    // 목록 적용에서는 두 배지의 읽기를 모두 마친 뒤 쓰기를 해서 레이아웃 계산을 한 번으로 묶는다.
    function syncCardBadges(route, rows) {
        const elapsedEnabled = areLiveElapsedBadgesEnabled() && route?.tab === "lives";
        const followerEnabled = areFollowerBadgesEnabled();
        const currentRows = [];
        const reusedCards = [];
        if (elapsedEnabled || followerEnabled) {
            for (const row of rows) {
                const { card, id, link } = row.entry;
                if (!card.isConnected) continue;
                // Re-read the tracked link after an await without enumerating all the links again.
                if (
                    card.getAttribute(CARD_ID_ATTR) === id &&
                    card.contains(link) &&
                    getItemId(route, link?.getAttribute("href")) === id
                )
                    currentRows.push(row);
                else reusedCards.push(card);
            }
        }
        const elapsedTargets = elapsedEnabled ? prepareLiveElapsedBadges(currentRows) : null;
        const followerTargets = followerEnabled ? prepareFollowerBadges(route, currentRows) : null;
        for (const card of reusedCards) {
            delete card.__bcgtProfileImage;
            removeFollowerBadge(card);
            removeLiveElapsedBadge(card);
        }
        if (elapsedTargets) writeLiveElapsedBadges(elapsedTargets);
        else clearLiveElapsedBadges();
        if (followerTargets) writeFollowerBadges(followerTargets);
        else clearFollowerBadges();
    }

    function applyCardAttrs(card, meta) {
        card.setAttribute(INJECTED_ATTR, "1");
        card.setAttribute(CARD_ATTR, "1");
        if (meta?.id) card.setAttribute(CARD_ID_ATTR, String(meta.id));
        if (meta?.liveId) card.setAttribute(LIVE_ID_ATTR, String(meta.liveId));
        else card.removeAttribute(LIVE_ID_ATTR);
        if (meta?.channelId) card.setAttribute(CHANNEL_ID_ATTR, String(meta.channelId));
        else card.removeAttribute(CHANNEL_ID_ATTR);
        card.removeAttribute(HIDE_ATTR);
        card.setAttribute(
            ORDER_ATTR,
            String(Number.isFinite(Number(meta.order)) ? Number(meta.order) : orderCounter++)
        );
    }

    function syncInjectedVerifiedMark(card, meta) {
        for (const mark of card.querySelectorAll(CheeseSpanner.utils.verifiedMarks.selector)) {
            const grade = meta?.verifiedMarkType;
            const family = CheeseSpanner.utils.verifiedMarks.read(mark.className)?.family;
            if (!family || !["PARTNER", "CHALLENGER", "OFFICIAL"].includes(grade)) {
                mark.remove();
                continue;
            }
            for (const name of Array.from(mark.classList)) {
                if (/^_is_(?:partner|challenger|official)_(?:8bw0p|1pcsq)_/.test(name)) mark.classList.remove(name);
            }
            // 현재 공통 렌더러에서 관측한 등급별 클래스. 원본 템플릿의 등급을 이어받지 않는다.
            mark.classList.add(family[grade]);
        }
    }

    function syncInjectedChannelIdentity(card, channelAnchors, meta) {
        const channelName = normSpace(meta?.channelName);
        if (!channelName) return;

        const explicitName =
            card.querySelector("[class*='name_text']") ||
            channelAnchors
                .map((anchor) =>
                    anchor.querySelector(
                        "[class*='channel_name'], [class*='name_text'], [class*='ellipsis'] > [class*='text']"
                    )
                )
                .find((element) => element && !element.matches(".blind, [class*='blind'], [aria-hidden='true']"));
        if (explicitName) setText(explicitName, channelName);

        for (const anchor of channelAnchors) {
            if (!explicitName) {
                const textTarget = Array.from(anchor.querySelectorAll("strong, span"))
                    .filter((element) => {
                        if (element.matches("[aria-hidden='true'], .blind, [class*='blind']")) return false;
                        return Boolean(normSpace(element.textContent));
                    })
                    .sort((a, b) => a.querySelectorAll("*").length - b.querySelectorAll("*").length)[0];
                if (textTarget) setText(textTarget, channelName);
            }
            if (anchor.hasAttribute("href")) anchor.setAttribute("aria-label", `${channelName} 채널로 이동`);
            if (anchor.hasAttribute("title")) anchor.setAttribute("title", channelName);
            for (const label of anchor.querySelectorAll(".blind, [class*='blind']")) {
                if (/채널로 이동/.test(normSpace(label.textContent))) setText(label, `${channelName} 채널로 이동`);
            }
        }
    }

    // 복제 직전 템플릿 카드가 보여 주던 방송 제목·채널명을 읽는다. 채널명은 표시 요소가 없으면 "채널로 이동" 안내에서 찾는다.
    function readTemplateIdentity(card, titleSelector) {
        const title = normSpace(card.querySelector(titleSelector)?.textContent);
        let channelName = normSpace(card.querySelector("[class*='name_text']")?.textContent);
        if (!channelName) {
            const labels = [
                ...Array.from(card.querySelectorAll("[aria-label]"), (el) => el.getAttribute("aria-label")),
                ...Array.from(card.querySelectorAll(".blind, [class*='blind']"), (el) => el.textContent),
            ];
            for (const label of labels) {
                const match = normSpace(label).match(/^(.+?)\s*채널로 이동$/);
                if (match) {
                    channelName = match[1];
                    break;
                }
            }
        }
        return { title, channelName };
    }

    // 접근성 이름에 쓰이는 숨은 안내와 aria-label·title·alt에 남은 템플릿 방송 값을 현재 방송 값으로 한 번에 바꾼다.
    function replaceTemplateIdentity(card, previous, meta) {
        const replacements = new Map();
        for (const [from, to] of [
            [previous.title, normSpace(meta?.title)],
            [previous.channelName, normSpace(meta?.channelName)],
        ]) {
            if (from && to && from !== to && !replacements.has(from)) replacements.set(from, to);
        }
        if (!replacements.size) return;
        // Replace complete identity labels and observed navigation suffixes, not words
        // embedded in unrelated badges (for example a broadcast titled "LIVE").
        const suffixes = new Set([
            "",
            "로 이동",
            " 채널로 이동",
            "라이브 엔드로 이동",
            " 라이브 엔드로 이동",
            "동영상 엔드로 이동",
            " 동영상 엔드로 이동",
        ]);
        const pairs = Array.from(replacements).sort((a, b) => b[0].length - a[0].length);
        const replace = (value) => {
            const text = normSpace(value);
            for (const [from, to] of pairs) {
                if (!text.startsWith(from)) continue;
                const suffix = text.slice(from.length);
                if (suffixes.has(suffix)) return to + suffix;
            }
            return text;
        };
        for (const element of [card, ...card.querySelectorAll("[aria-label], [title], [alt]")]) {
            for (const attr of ["aria-label", "title", "alt"]) {
                const value = element.getAttribute(attr);
                if (!value) continue;
                const next = replace(value);
                if (next !== normSpace(value)) element.setAttribute(attr, next);
            }
        }
        for (const label of card.querySelectorAll(".blind, [class*='blind']")) {
            if (label.children.length) continue;
            const next = replace(label.textContent);
            if (next !== normSpace(label.textContent)) label.textContent = next;
        }
    }

    function syncInjectedLiveTags(card, meta) {
        const groups = new Map();
        const info = card.querySelector("[class*='information'][class*='link']");
        if (info) groups.set(info, []);
        for (const node of card.querySelectorAll('a[href], [class*="item_tag"]')) {
            if (!node.matches('[class*="item_tag"]') && !tagFromHref(node.getAttribute("href"))) continue;
            const host = node.parentElement;
            if (!groups.has(host)) groups.set(host, []);
            groups.get(host).push(node);
        }
        if (!groups.size && meta.cardTags?.length) {
            const host = document.createElement("div");
            const category = card.querySelector('a[href^="/category/"]');
            (category?.parentElement || card).append(host);
            groups.set(host, []);
        }
        for (const [host, originals] of groups) {
            const wrapperClass = originals[0]?.className || "bcgt-injected-tag";
            const labelClasses = new Map();
            for (const node of originals) {
                const label = node.querySelector("span");
                if (label) {
                    const kind = label.className.includes("prime")
                        ? "prime"
                        : label.className.includes("highlight")
                          ? "highlight"
                          : "tag";
                    labelClasses.set(kind, label.className);
                }
            }
            const fragment = document.createDocumentFragment();
            for (const tag of meta.cardTags || []) {
                const node = document.createElement(tag.href ? "a" : "span");
                node.className = wrapperClass;
                if (tag.href) node.setAttribute("href", tag.href);
                const label = document.createElement("span");
                label.className = labelClasses.get(tag.kind) || `bcgt-injected-tag-label bcgt-tag-${tag.kind}`;
                label.textContent = tag.name;
                node.append(label);
                fragment.append(node);
            }
            host.insertBefore(fragment, originals[0] || null);
            for (const original of originals) original.remove();
        }
    }

    // 보충 목록은 원본 카드와 달리 date가 없다. 한 번의 새로고침으로 만든 카드는 같은 시각을 쓴다.
    function injectedLiveThumbnail(route, thumb) {
        if (!liveListRefreshedAt || route.scope !== "global-lives") return thumb;
        const src = normalizeImageUrl(thumb);
        if (!src) return "";
        const url = new URL(src);
        if (
            url.origin !== "https://livecloud-thumb.akamaized.net" ||
            !/^\/chzzk\/livecloud\/KR\/stream\/\d+\/live\/\d+\/record\/\d+\/thumbnail\/image_\d+\.jpg$/.test(
                url.pathname
            )
        )
            return src;
        const previous = url.searchParams.get("date");
        if (previous !== null && (!/^\d{13}$/.test(previous) || Number(previous) >= liveListRefreshedAt)) return src;
        url.searchParams.set("date", String(liveListRefreshedAt));
        return url.href;
    }

    function buildInjectedLiveCard(route, template, meta) {
        const card = template instanceof HTMLElement ? template.cloneNode(true) : document.createElement("article");
        syncInjectedVerifiedMark(card, meta);
        replaceTemplateIdentity(card, readTemplateIdentity(card, "a[class*='title'], [class*='title']"), meta);
        removeFollowerBadge(card);
        removeLiveElapsedBadge(card);
        applyCardAttrs(card, meta);

        const itemHref = contentHref(route, meta);
        const channelHref = channelHrefForId(meta.channelId);
        const channelAnchors = [];

        for (const anchor of card.querySelectorAll("a[href]")) {
            const href = anchor.getAttribute("href") || "";
            const hiddenLabels = Array.from(anchor.querySelectorAll(".blind, [class*='blind']"))
                .map((label) => label.textContent || "")
                .join(" ");
            const channelSignal = `${String(anchor.className || "")} ${anchor.getAttribute("aria-label") || ""} ${anchor.getAttribute("title") || ""} ${hiddenLabels}`;
            const isChannelAnchor = /channel|profile|name|채널로 이동/i.test(channelSignal);
            if (getItemId(route, href)) {
                anchor.setAttribute("href", itemHref);
                if (isChannelAnchor) channelAnchors.push(anchor);
            } else if (href.match(/^\/[a-f0-9]{32}/i) || isChannelAnchor) {
                setInjectedChannelHref(anchor, channelHref);
                channelAnchors.push(anchor);
            }
        }

        const itemAnchors = Array.from(card.querySelectorAll("a[href]")).filter(
            (anchor) => anchor.getAttribute("href") === itemHref
        );
        for (const anchor of itemAnchors) {
            anchor.addEventListener("click", (event) => {
                if (
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                )
                    return;
                event.preventDefault();
                window.location.assign(anchor.href);
            });
        }

        const imagePairs = getImagePairs(template, card);
        const thumbImg =
            pickThumbnailImage(imagePairs, card) ||
            itemAnchors.map((anchor) => anchor.querySelector("img")).find(Boolean) ||
            card.querySelector("img");
        setImageSource(thumbImg, injectedLiveThumbnail(route, meta.thumb), meta.title);
        const previewHost =
            (thumbImg && itemAnchors.find((anchor) => anchor.contains(thumbImg))) ||
            thumbImg?.closest?.("a[href]") ||
            thumbImg?.parentElement;
        if (previewHost instanceof HTMLElement) previewHost.setAttribute(LIVE_PREVIEW_HOST_ATTR, "1");
        if (!updateProfileImage(imagePairs, card, thumbImg, meta)) updateProfileBackgroundImage(card, meta);
        updateLiveViewerCount(card, meta.views);

        setText(card.querySelector("a[class*='title'], [class*='title']"), meta.title);
        syncInjectedChannelIdentity(card, channelAnchors, meta);

        const category = categoryFromMeta(meta);
        const categoryHref = category
            ? `/category/${category.categoryType}/${encodeURIComponent(category.categoryId.toWellFormed())}/lives`
            : "";
        const categoryAnchors = Array.from(card.querySelectorAll("a[href]")).filter(
            (anchor) => categoryFromLink(anchor) && !tagFromHref(anchor.getAttribute("href"))
        );
        if (route.scope === "global-lives") {
            injectedCategoryBindings.set(card, { id: meta.id, channelId: meta.channelId, liveId: meta.liveId });
            for (const anchor of categoryAnchors) {
                if (!category) {
                    anchor.remove();
                    continue;
                }
                anchor.setAttribute("href", categoryHref);
                setText(anchor.querySelector("span") || anchor, category.categoryValue);
            }
        }
        if (!categoryAnchors.length && meta.categoryName) {
            const info = card.querySelector("[class*='information'][class*='link']");
            if (info) {
                const label = document.createElement(categoryHref ? "a" : "span");
                if (categoryHref) label.setAttribute("href", categoryHref);
                label.textContent = meta.categoryName;
                info.prepend(label);
            }
        }

        syncInjectedLiveTags(card, meta);

        syncLiveElapsedBadge(card, meta);
        return card;
    }

    function clearInjectedCards(grid) {
        const root = grid || document;
        root.querySelectorAll(`[${INJECTED_ATTR}="1"]`).forEach((card) => card.remove());
    }

    function clipThumbnail(card) {
        return card.querySelector('a[href^="/clips/"] > [class*="_container_"][style*="background-image"]');
    }

    function syncClipCard(card, meta) {
        const background = clipThumbnail(card);
        if (background) {
            const url = normalizeImageUrl(meta.thumb);
            background.style.backgroundImage = url ? `url("${url}")` : "";
        }
        const title = card.querySelector('strong[class*="_title_"]');
        if (title) title.textContent = meta.title;
        const owner = card.querySelector('span[class*="_information_"]:not([class*="_-play_"])');
        if (owner) owner.textContent = meta.channelName;
        const plays = card.querySelector('span[class*="_-play_"]');
        if (plays) {
            for (const child of Array.from(plays.childNodes)) {
                if (child.nodeType === Node.TEXT_NODE) child.remove();
            }
            plays.append(formatCompactCount(meta.views));
        }
    }

    function syncVideoCard(card, meta, badgeClasses) {
        // 조회수 0인 원본에는 날짜 한 칸만 있다. 복제된 칸 수와 무관하게 이 영상의 값으로 채운다.
        const info = card.querySelector('[class*="_information_"]:not([class*="_link_"])');
        const item = info?.querySelector('span[class*="_item_"]');
        if (item) {
            const fields = [
                meta.views > 0 ? `조회수 ${meta.views.toLocaleString("ko-KR")}회` : "",
                formatDate(meta.publishDate),
            ];
            info.replaceChildren(
                ...fields.filter(Boolean).map((value) => {
                    const field = document.createElement("span");
                    field.className = item.className;
                    field.textContent = value;
                    return field;
                })
            );
        }
        const badge = card.querySelector('[class*="_badge_"]');
        if (badge) {
            badge.replaceChildren();
            if (meta.videoType === "REPLAY") {
                const replay = document.createElement("em");
                replay.className = badgeClasses?.replay || "bcgt-video-label";
                replay.textContent = "다시보기";
                badge.append(replay);
                if (meta.livePv) {
                    const count = document.createElement("span");
                    count.className = badgeClasses?.count || "bcgt-video-label";
                    count.textContent = `${formatCompactCount(meta.livePv)}회 시청된 라이브`;
                    badge.append(count);
                }
            }
        }
        for (const label of card.querySelectorAll('a[href^="/video/"] .blind')) {
            if (/동영상 엔드로 이동$/.test(label.textContent))
                label.textContent = `${meta.channelName || meta.title}동영상 엔드로 이동`;
        }
        for (const state of card.querySelectorAll('[class*="_progress_"], [role="progressbar"], progress'))
            state.remove();
    }

    function buildInjectedCard(route, template, meta, badgeClasses) {
        if (route.tab === "lives") return buildInjectedLiveCard(route, template, meta);

        const card = template.cloneNode(true);
        syncInjectedVerifiedMark(card, meta);
        replaceTemplateIdentity(card, readTemplateIdentity(card, "a[class*='title']"), meta);
        removeFollowerBadge(card);
        applyCardAttrs(card, meta);

        const itemHref = contentHref(route, meta);
        const channelHref = channelHrefForId(meta.channelId);
        for (const anchor of card.querySelectorAll("a[href]")) {
            const href = anchor.getAttribute("href") || "";
            if (getItemId(route, href)) {
                anchor.setAttribute("href", itemHref);
            } else if (href.match(/^\/[a-f0-9]{32}/i) || /channel|profile/i.test(anchor.className)) {
                setInjectedChannelHref(anchor, channelHref);
            }
        }

        const itemAnchors = Array.from(card.querySelectorAll("a[href]")).filter(
            (anchor) => anchor.getAttribute("href") === itemHref
        );
        for (const anchor of itemAnchors) {
            anchor.addEventListener("click", (event) => {
                if (
                    event.defaultPrevented ||
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                )
                    return;
                event.preventDefault();
                window.location.assign(anchor.href);
            });
        }
        const imagePairs = getImagePairs(template, card);
        const thumbImg =
            pickThumbnailImage(imagePairs, card) ||
            itemAnchors.map((anchor) => anchor.querySelector("img")).find(Boolean) ||
            card.querySelector("img");
        setImageSource(thumbImg, meta.thumb, meta.title);
        if (!updateProfileImage(imagePairs, card, thumbImg, meta) && route.tab === "videos")
            updateProfileBackgroundImage(card, meta);

        const title = card.querySelector("a[class*='title']");
        if (title) title.textContent = meta.title || "";
        const channelAnchor = card.querySelector("a[class*='channel']");
        const name =
            card.querySelector("[class*='name_text']") ||
            channelAnchor?.querySelector("[class*='ellipsis'] > [class*='text']") ||
            channelAnchor;
        if (name) name.textContent = meta.channelName || "";

        const time = card.querySelector("[class*='time']");
        const duration = formatDuration(meta.duration);
        if (time && duration) time.textContent = duration;
        else time?.remove();
        if (route.tab === "clips") syncClipCard(card, meta);
        else syncVideoCard(card, meta, badgeClasses);

        const tagContainer = card.querySelector("[class*='information'][class*='link']");
        if (tagContainer && Array.isArray(meta.tags)) {
            const tagAnchors = Array.from(tagContainer.querySelectorAll("a"));
            tagAnchors.forEach((anchor, index) => {
                const tag = meta.tags[index];
                if (!tag) {
                    anchor.remove();
                    return;
                }
                anchor.setAttribute("href", `/videos?tags=${encodeURIComponent(tag)}`);
                const label = anchor.querySelector("span") || anchor;
                label.textContent = tag;
            });
        }

        return card;
    }

    function captureScrollAnchor(grid) {
        if (!grid || window.scrollY <= 0) return null;
        const viewportTop = 0;
        const capturedScrollY = window.scrollY;
        const capturedUserScrollAt = lastUserScrollAt;
        const candidates = Array.from(grid.children).filter(
            (child) => child instanceof HTMLElement && child.getAttribute(EMPTY_ATTR) !== "1"
        );
        let best = null;
        for (const child of candidates) {
            const rect = child.getBoundingClientRect();
            if (rect.bottom <= viewportTop) continue;
            if (!best || rect.top < best.top) {
                best = {
                    element: child,
                    top: rect.top,
                    scrollY: capturedScrollY,
                    userScrollAt: capturedUserScrollAt,
                };
            }
        }
        return best;
    }

    function restoreScrollAnchor(anchor) {
        if (!anchor?.element?.isConnected) return;
        if (lastUserScrollAt !== anchor.userScrollAt) return;
        if (Math.abs(window.scrollY - anchor.scrollY) > 2) return;
        const nextTop = anchor.element.getBoundingClientRect().top;
        const delta = nextTop - anchor.top;
        if (Math.abs(delta) > 1) {
            ignoreScrollTrackingUntil = performance.now() + 120;
            window.scrollBy(0, delta);
        }
    }

    async function yieldToUi() {
        await sleep(0);
    }

    function cardImageSignature(card) {
        return Array.from(card?.querySelectorAll?.("img, source, [style]") || [])
            .map((el) =>
                [
                    el.getAttribute?.("src"),
                    el.getAttribute?.("srcset"),
                    el.getAttribute?.("data-src"),
                    el.getAttribute?.("data-original"),
                    el.getAttribute?.("data-lazy-src"),
                    el.getAttribute?.("style"),
                    el.getAttribute?.("class"),
                ].join(" ")
            )
            .join(" ");
    }

    function isRestrictedTemplateCard(card) {
        if (!(card instanceof HTMLElement)) return true;
        const text = normSpace(card.textContent);
        const signature = `${text} ${cardImageSignature(card)}`;
        // "19"\uB97C \uB9E8\uC22B\uC790\uB85C \uB9E4\uCE6D\uD558\uBA74 liveId(19xxxxxx)\uAC00 \uB4E4\uC5B4\uAC04 \uC378\uB124\uC77C URL\uAE4C\uC9C0 \uC804\uBD80 \uC81C\uD55C \uCE74\uB4DC\uB85C \uC624\uD310\uD55C\uB2E4.
        return /(\uC5F0\uB839|\uCCAD\uC18C\uB144|19\s*[+\uAE08]|adult|age[_-]?limit|restricted)/i.test(signature);
    }

    function hasUsableTemplateThumbnail(card) {
        const img = pickCardThumbnailImage(card);
        if (!img) return false;
        const src = [
            img.getAttribute("src"),
            img.getAttribute("srcset"),
            img.getAttribute("data-src"),
            img.getAttribute("data-original"),
            img.getAttribute("data-lazy-src"),
        ].join(" ");
        return getImageArea(img) >= 120 * 68 && !/(adult|age[_-]?limit|restricted)/i.test(src);
    }

    function pickInjectedCardTemplate(entries, route) {
        return (
            entries
                .filter((entry) => entry.card.getAttribute(INJECTED_ATTR) !== "1")
                .map((entry) => entry.card)
                .find(
                    (card) =>
                        !isRestrictedTemplateCard(card) &&
                        ((route.tab === "clips" && clipThumbnail(card)) || hasUsableTemplateThumbnail(card))
                ) || null
        );
    }

    async function syncInjectedCards(route, grid, entries, metadata, terms, isCurrent) {
        pendingInjectedRender = false;
        if (!isAutoLoadActive()) return [];

        if (!canUseMetadataForCurrentList(route)) return [];

        const template = pickInjectedCardTemplate(entries, route);
        if (!template) return [];

        // 첫 카드가 업로드 영상일 때도 같은 목록에서 다시보기 배지의 모양만 읽는다.
        const badgeClasses =
            route.tab === "videos"
                ? {
                      replay: grid.querySelector('[class*="_badge_"] > em[class*="_replay_"]')?.className,
                      count: grid.querySelector('[class*="_badge_"] > span[class*="_container_"]')?.className,
                  }
                : null;

        const renderedIds = new Set(entries.map((entry) => entry.id));
        const fragment = document.createDocumentFragment();
        const injectedEntries = [];
        const existingCount = entries.filter((entry) => entry.card.getAttribute(INJECTED_ATTR) === "1").length;
        let builtCount = 0;

        for (const meta of metadata.values()) {
            const href = contentHref(route, meta);
            if (!meta.id || renderedIds.has(meta.id) || !href || meta.restricted) continue;
            if (!passesMetaFilters(meta, terms)) continue;
            if (existingCount + builtCount >= injectedRenderLimit) {
                pendingInjectedRender = true;
                break;
            }
            const card = buildInjectedCard(route, template, meta, badgeClasses);
            fragment.appendChild(card);
            injectedEntries.push(createCardEntry(card, meta.id, card.querySelector(`a[href="${href}"]`), meta));
            renderedIds.add(meta.id);
            builtCount++;

            if (builtCount % UI_YIELD_EVERY_ITEMS === 0) {
                if (fragment.childNodes.length) grid.appendChild(fragment);
                await yieldToUi();
                if (!isCurrent()) return [];
            }
        }

        if (fragment.childNodes.length) grid.appendChild(fragment);
        return injectedEntries;
    }

    const FILTER_GROUP_TITLES = Object.freeze({ followers: "팔로워 수", views: "조회수", duration: "진행 시간" });
    const FILTER_MODE_LABELS = Object.freeze([
        ["none", "전체"],
        ["min", "이상"],
        ["max", "이하"],
        ["range", "범위"],
    ]);
    // 사용자가 직접 친 입력 원문. 값이 같으면 다시 그릴 때도 원문(예: 2천)을 그대로 보여 준다.
    const filterInputDrafts = new Map();

    function filterGroupHtml(kind) {
        const title = FILTER_GROUP_TITLES[kind];
        const inputMode = kind === "duration" ? "decimal" : "numeric";
        const example = kind === "duration" ? "예: 1.5" : "예: 2천";
        const modes = FILTER_MODE_LABELS.map(
            ([mode, label]) =>
                `<button type="button" class="bcgt-mode" data-filter-kind="${kind}" data-filter-mode="${mode}" aria-pressed="${mode === "none"}">${label}</button>`
        ).join("");
        return `
  <section class="bcgt-filter-group" data-filter-group="${kind}" aria-labelledby="bcgt-filter-title-${kind}">
    <div class="bcgt-filter-head">
      <div class="bcgt-filter-title" id="bcgt-filter-title-${kind}">${title}</div>
      <div class="bcgt-mode-list" role="group" aria-labelledby="bcgt-filter-title-${kind}">${modes}</div>
    </div>
    <div class="bcgt-filter-body" data-filter-body="single" hidden>
      <div class="bcgt-quick-list" data-filter-quick="${kind}"></div>
      <label class="bcgt-custom" data-custom-kind="${kind}">
        <span>직접</span>
        <input type="text" inputmode="${inputMode}" data-filter-value-input="${kind}" aria-label="${title} 기준값" placeholder="${example}" />
        <span data-filter-suffix="${kind}"></span>
      </label>
    </div>
    <div class="bcgt-filter-body" data-filter-body="range" hidden>
      <div class="bcgt-custom" data-custom-kind="${kind}">
        <input type="text" inputmode="${inputMode}" data-filter-min-input="${kind}" aria-label="최소 ${title}" placeholder="최소" />
        <span>~</span>
        <input type="text" inputmode="${inputMode}" data-filter-max-input="${kind}" aria-label="최대 ${title}" placeholder="최대" />
        <span data-filter-unit="${kind}"></span>
      </div>
    </div>
  </section>`;
    }

    function filterInputBound(input) {
        if (input.hasAttribute("data-filter-value-input")) return "value";
        if (input.hasAttribute("data-filter-max-input")) return "max";
        return input.hasAttribute("data-filter-min-input") ? "min" : "";
    }

    function filterInputKind(input) {
        return (
            input.getAttribute("data-filter-value-input") ||
            input.getAttribute("data-filter-min-input") ||
            input.getAttribute("data-filter-max-input") ||
            ""
        );
    }

    function clearFilterInputDrafts(kind = "") {
        for (const key of Array.from(filterInputDrafts.keys())) {
            if (!kind || key.startsWith(`${kind}:`)) filterInputDrafts.delete(key);
        }
    }

    function buildMenu() {
        const menu = document.createElement("div");
        menu.id = MENU_ID;
        menu.className = "bcgt-menu";
        menu.setAttribute("role", "group");
        menu.setAttribute("aria-label", "목록 필터");
        menu.setAttribute("data-open", "0");
        menu.innerHTML = `
<div class="bcgt-filter-groups">${FILTER_KINDS.map(filterGroupHtml).join("")}
  <section class="bcgt-filter-group" aria-labelledby="bcgt-streamer-grade-title">
    <div class="bcgt-filter-title" id="bcgt-streamer-grade-title">스트리머 등급</div>
    <div class="bcgt-quick-list" role="group" aria-labelledby="bcgt-streamer-grade-title">
      <button type="button" class="bcgt-quick" data-streamer-grade="" aria-pressed="true">전체</button>
      ${STREAMER_GRADES.map((grade) => `<button type="button" class="bcgt-quick" data-streamer-grade="${grade}" aria-pressed="false">${STREAMER_GRADE_LABELS[grade]}</button>`).join("")}
    </div>
    <p class="bcgt-filter-note">여러 등급 선택 가능 · 프로/일반은 공개 구독 지원 여부 기준</p>
  </section>
</div>
<div class="bcgt-reset-row">
  <span class="bcgt-filter-note">방송 시청 후 복귀해도 현재 탭에서 유지</span>
  <button type="button" class="bcgt-reset" data-filter-reset>필터 초기화</button>
</div>
`;
        menu.addEventListener("click", (event) => {
            const target = event.target?.closest?.("button, input");
            if (!target || !menu.contains(target)) return;
            event.stopPropagation();
            if (!(target instanceof HTMLButtonElement)) return;
            if (target.hasAttribute("data-streamer-grade")) {
                const grade = target.getAttribute("data-streamer-grade");
                streamerGrades = normalizeStreamerGrades(
                    !grade
                        ? []
                        : streamerGrades.includes(grade)
                          ? streamerGrades.filter((item) => item !== grade)
                          : [...streamerGrades, grade]
                );
                commitFilterChange();
                return;
            }
            const kind = target.getAttribute("data-filter-kind");
            if (target.classList.contains("bcgt-mode")) {
                setFilterState(kind, setFilterMode(filterStates[kind], target.getAttribute("data-filter-mode")));
                commitFilterChange();
                return;
            }
            if (target.classList.contains("bcgt-quick")) {
                const value = Number(target.getAttribute("data-filter-value")) || 0;
                const state = filterStates[kind];
                const current = state.mode === "max" ? state.max : state.min;
                // 고른 빠른 값을 다시 누르면 값만 비워 조건을 푼다.
                setFilterState(kind, setFilterSingleValue(state, current === value ? 0 : value));
                commitFilterChange();
                return;
            }
            if (target.hasAttribute("data-filter-reset")) {
                clearFilterInputDrafts();
                resetFilterState();
                commitFilterChange();
                // 초기화하면 이 버튼이 비활성화돼 초점이 빠지므로 첫 조건 버튼으로 옮겨 Escape가 메뉴에 계속 닿게 한다.
                menu.querySelector(".bcgt-mode")?.focus();
            }
        });
        menu.addEventListener("input", (event) => {
            const input = event.target;
            if (!(input instanceof HTMLInputElement) || !menu.contains(input)) return;
            const kind = filterInputKind(input);
            const bound = filterInputBound(input);
            if (!FILTER_KINDS.includes(kind) || !bound) return;
            const value = parseFilterInputForKind(kind, input.value);
            filterInputDrafts.set(`${kind}:${bound}`, input.value);
            const state = filterStates[kind];
            setFilterState(
                kind,
                bound === "value" ? setFilterSingleValue(state, value) : setFilterRangeValue(state, bound, value)
            );
            commitFilterChange();
        });
        menu.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closeMenu();
            document.getElementById(BAR_ID)?.querySelector(".bcgt-filter")?.focus();
        });
        return menu;
    }

    function ensureMenu() {
        let menu = document.getElementById(MENU_ID);
        if (!menu) {
            menu = buildMenu();
            document.body.appendChild(menu);
        }
        return menu;
    }

    function closeMenu() {
        const bar = document.getElementById(BAR_ID);
        const menu = document.getElementById(MENU_ID);
        if (bar) {
            bar.setAttribute("data-menu-open", "0");
            bar.querySelector(".bcgt-filter")?.setAttribute("aria-expanded", "false");
        }
        if (menu) menu.setAttribute("data-open", "0");
    }

    function positionMenu() {
        positionPopup(document.getElementById(MENU_ID), document.getElementById(BAR_ID)?.querySelector(".bcgt-filter"));
        positionPopup(categoryAddView?.menu, categorySummaryView?.root.querySelector("[data-category-add-open]"));
        positionSearchHint();
    }

    function ensureSearchHint() {
        let hint = document.getElementById(SEARCH_HINT_ID);
        if (!hint && document.body) {
            hint = document.createElement("div");
            hint.id = SEARCH_HINT_ID;
            hint.setAttribute("data-open", "0");
            document.body.appendChild(hint);
        }
        return hint;
    }

    function isSearchHintOpen() {
        return document.getElementById(SEARCH_HINT_ID)?.getAttribute("data-open") === "1";
    }

    function positionSearchHint() {
        const hint = document.getElementById(SEARCH_HINT_ID);
        const wrap = document.querySelector(`#${BAR_ID} .bcgt-input-wrap`);
        if (!hint || !wrap || !isSearchHintOpen()) return;
        const rect = wrap.getBoundingClientRect();
        const width = hint.offsetWidth;
        const height = hint.offsetHeight;
        // 입력칸 위에 띄워 아래의 적용 조건 줄·결과 수를 가리지 않는다. 위에 자리가 없을 때만 아래에 둔다.
        const above = rect.top - height - 6;
        const top = above >= 8 ? above : rect.bottom + 6;
        const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
        setStyleIfChanged(hint.style, "top", `${Math.round(top)}px`);
        setStyleIfChanged(hint.style, "left", `${Math.round(left)}px`);
    }

    function showSearchHint(open) {
        const hint = open ? ensureSearchHint() : document.getElementById(SEARCH_HINT_ID);
        if (!hint) return;
        setAttributeIfChanged(hint, "data-open", open ? "1" : "0");
        if (open) positionSearchHint();
    }

    function positionPopup(menu, button) {
        if (!button || !menu || menu.getAttribute("data-open") !== "1") return;

        const buttonRect = button.getBoundingClientRect();
        const scrollTop = menu.scrollTop;
        const menuRect = menu.getBoundingClientRect();
        const width = Math.max(menuRect.width || 560, 320);
        const naturalHeight = Math.max(menu.scrollHeight || menuRect.height || 300, 120);
        const availableAbove = Math.max(0, buttonRect.top - 14);
        const availableBelow = Math.max(0, window.innerHeight - buttonRect.bottom - 14);
        const openBelow = availableBelow > availableAbove;
        const availableHeight = Math.max(120, openBelow ? availableBelow : availableAbove);
        const height = Math.min(naturalHeight, availableHeight);
        const left = Math.min(Math.max(8, buttonRect.right - width), Math.max(8, window.innerWidth - width - 8));
        const top = openBelow
            ? Math.min(window.innerHeight - height - 8, buttonRect.bottom + 6)
            : Math.max(8, buttonRect.top - height - 6);
        const maxHeight = `${Math.floor(availableHeight)}px`;
        if (menu.style.maxHeight !== maxHeight) menu.style.maxHeight = maxHeight;
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
        if (menu.scrollTop !== scrollTop) menu.scrollTop = scrollTop;
    }

    function scheduleMenuPosition() {
        if (menuPositionFrame) return;
        const generation = applyGeneration;
        menuPositionFrame = requestAnimationFrame(() => {
            if (generation !== applyGeneration) return;
            menuPositionFrame = 0;
            positionMenu();
        });
    }

    function handleScrollPositionMenu(event) {
        const menu = document.getElementById(MENU_ID);
        if (!menu) return;
        if (menu && event?.target instanceof Node && menu.contains(event.target)) return;
        const now = performance.now();
        if (now > ignoreScrollTrackingUntil) lastUserScrollAt = now;
        if (
            menu.getAttribute("data-open") === "1" ||
            categoryAddView?.menu.getAttribute("data-open") === "1" ||
            isSearchHintOpen()
        )
            scheduleMenuPosition();
    }

    function handleViewportChange() {
        if (!document.getElementById(MENU_ID)) return;
        scheduleMenuPosition();
    }

    function isLiveListRoute(route = getRoute()) {
        return route?.tab === "lives";
    }

    function filterUnit(kind, liveList) {
        if (kind === "duration") return "시간";
        return kind === "views" && !liveList ? "회" : "명";
    }

    function syncQuickButtons(menu, liveList) {
        for (const kind of FILTER_KINDS) {
            const list = menu.querySelector(`[data-filter-quick="${kind}"]`);
            if (!list) continue;
            const unit = filterUnit(kind, liveList);
            const values = getFilterPresetValues(kind, featureOptions);
            const renderKey = `${unit}|${values.join(",")}`;
            if (list.__bcgtQuickKey === renderKey) continue;
            list.innerHTML = values
                .map(
                    (value) =>
                        `<button type="button" class="bcgt-quick" data-filter-kind="${kind}" data-filter-value="${value}" aria-pressed="false">${formatConditionValue(kind, value)}${unit}</button>`
                )
                .join("");
            list.__bcgtQuickKey = renderKey;
        }
    }

    function filterInputText(kind, bound, value) {
        const draft = filterInputDrafts.get(`${kind}:${bound}`);
        if (draft !== undefined && parseFilterInputForKind(kind, draft) === value) return draft;
        return value ? formatFilterInputForKind(kind, value) : "";
    }

    function syncMenuState(menu, route) {
        const liveList = isLiveListRoute(route);
        const viewTitle = liveList ? "시청자 수" : "조회수";
        syncQuickButtons(menu, liveList);
        for (const kind of FILTER_KINDS) {
            const group = menu.querySelector(`[data-filter-group="${kind}"]`);
            if (!group) continue;
            const title = kind === "views" ? viewTitle : FILTER_GROUP_TITLES[kind];
            if (kind === "views") {
                const titleEl = group.querySelector(".bcgt-filter-title");
                if (titleEl && titleEl.textContent !== viewTitle) titleEl.textContent = viewTitle;
            }
            if (kind === "duration") group.hidden = !durationFilterAvailable;
            const state = filterStates[kind];
            const unit = filterUnit(kind, liveList);
            const single = state.mode === "max" ? state.max : state.min;
            for (const button of group.querySelectorAll(".bcgt-mode")) {
                setAttributeIfChanged(
                    button,
                    "aria-pressed",
                    String(button.getAttribute("data-filter-mode") === state.mode)
                );
            }
            const singleBody = group.querySelector('[data-filter-body="single"]');
            const rangeBody = group.querySelector('[data-filter-body="range"]');
            if (singleBody) singleBody.hidden = state.mode !== "min" && state.mode !== "max";
            if (rangeBody) rangeBody.hidden = state.mode !== "range";
            for (const button of group.querySelectorAll(".bcgt-quick")) {
                const pressed = Number(button.getAttribute("data-filter-value")) === single && single > 0;
                setAttributeIfChanged(button, "aria-pressed", String(pressed));
            }
            const suffix = group.querySelector(`[data-filter-suffix="${kind}"]`);
            const suffixText = `${unit} ${state.mode === "max" ? "이하" : "이상"}`;
            if (suffix && suffix.textContent !== suffixText) suffix.textContent = suffixText;
            const unitEl = group.querySelector(`[data-filter-unit="${kind}"]`);
            if (unitEl && unitEl.textContent !== unit) unitEl.textContent = unit;
            const inputs = [
                [group.querySelector(`[data-filter-value-input="${kind}"]`), "value", single, `${title} 기준값`],
                [group.querySelector(`[data-filter-min-input="${kind}"]`), "min", state.min, `최소 ${title}`],
                [group.querySelector(`[data-filter-max-input="${kind}"]`), "max", state.max, `최대 ${title}`],
            ];
            for (const [input, bound, value, label] of inputs) {
                if (!input) continue;
                setAttributeIfChanged(input, "aria-label", label);
                if (document.activeElement !== input) input.value = filterInputText(kind, bound, value);
            }
            for (const custom of group.querySelectorAll("[data-custom-kind]")) {
                setAttributeIfChanged(custom, "data-active", isActiveRange(filterRange(kind)) ? "1" : "0");
            }
        }
        const resetButton = menu.querySelector("[data-filter-reset]");
        if (resetButton) resetButton.disabled = !hasMenuFilters();
        for (const button of menu.querySelectorAll("[data-streamer-grade]")) {
            const grade = button.getAttribute("data-streamer-grade");
            setAttributeIfChanged(
                button,
                "aria-pressed",
                String(grade ? streamerGrades.includes(grade) : !streamerGrades.length)
            );
        }
    }

    function updateUiState() {
        const bar = document.getElementById(BAR_ID);
        if (!bar) return;
        const input = bar.querySelector('input[type="search"]');
        const draft = input?.value || "";
        bar.setAttribute("data-has-query", draft || currentQuery ? "1" : "0");
        bar.setAttribute("data-search-draft", draft !== currentQuery ? "1" : "0");
        bar.setAttribute("data-has-filter", hasMenuFilters() ? "1" : "0");
        const label = bar.querySelector(".bcgt-filter-label");
        if (label) {
            const count = activeFilterCount();
            label.textContent = count ? `필터 ${count}` : "필터";
        }
        const route = getRoute();
        const hint = document.getElementById(SEARCH_HINT_ID);
        if (hint) {
            // 전체 방송은 Enter로만 적용하고 카테고리 목록은 입력하면 바로 적용한다.
            const hintText =
                route?.scope === "global-lives"
                    ? "띄어쓰기: 모두 포함, -단어: 제외(Enter 적용)."
                    : "띄어쓰기: 모두 포함, -단어: 제외.";
            if (hint.textContent !== hintText) hint.textContent = hintText;
        }
        const menu = document.getElementById(MENU_ID);
        if (menu) syncMenuState(menu, route);
        syncAppliedConditions();
        syncCategoryAdd();
    }

    function commitFilterChange() {
        dataRepository.cancelStreamerGrades();
        setLoading(false, "grades");
        restoredConditionsPending = false;
        updateUiState();
        scheduleApply();
        saveListFilters();
        scheduleMenuPosition();
    }

    function openFilterMenu({ focus = true } = {}) {
        const bar = document.getElementById(BAR_ID);
        const filter = bar?.querySelector(".bcgt-filter");
        if (!bar || !filter) return;
        closeCategoryAdd();
        const menu = ensureMenu();
        bar.setAttribute("data-menu-open", "1");
        filter.setAttribute("aria-expanded", "true");
        menu.setAttribute("data-open", "1");
        updateUiState();
        scheduleMenuPosition();
        if (!focus) return;
        // 켜진 조건이 있으면 그 조건 버튼으로, 없으면 첫 조건 버튼으로 초점을 옮긴다.
        const pressed = Array.from(menu.querySelectorAll('.bcgt-mode[aria-pressed="true"]')).find(
            (button) => button.getAttribute("data-filter-mode") !== "none" && !button.closest("[hidden]")
        );
        (pressed || menu.querySelector("button"))?.focus();
    }

    function buildToolbar() {
        const bar = document.createElement("div");
        bar.id = BAR_ID;
        bar.setAttribute("data-mode", "inline");
        bar.setAttribute("data-loading", "0");
        bar.setAttribute("data-has-query", "0");
        bar.setAttribute("data-menu-open", "0");
        bar.setAttribute("data-search-enabled", isFeatureEnabled() ? "1" : "0");
        if (!isFeatureEnabled()) return bar;
        bar.innerHTML = `
<div class="bcgt-input-wrap">
  <svg class="bcgt-icon" viewBox="0 0 24 24" aria-hidden="true">
    <path fill="currentColor" d="M10 4a6 6 0 1 0 3.74 10.7l4.28 4.29 1.42-1.42-4.29-4.28A6 6 0 0 0 10 4Zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z"/>
  </svg>
  <input type="search" aria-label="현재 목록 검색" placeholder="현재 목록 검색" autocomplete="off" spellcheck="false" maxlength="100" aria-describedby="${SEARCH_HINT_ID}" />
  <span class="bcgt-spinner" aria-hidden="true"></span>
  <button type="button" class="bcgt-clear" aria-label="검색어 지우기">
    <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M18.3 5.71 12 12.01l-6.3-6.3-1.41 1.41 6.3 6.3-6.3 6.3 1.41 1.41 6.3-6.3 6.3 6.3 1.41-1.41-6.3-6.3 6.3-6.3z"/>
    </svg>
  </button>
</div>
<span class="bcgt-filter-wrap">
  <button type="button" class="bcgt-filter" aria-expanded="false" aria-controls="${MENU_ID}">
    <span class="bcgt-filter-label">필터</span>
    <span class="bcgt-filter-caret" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M6 9l6 6 6-6"/></svg></span>
  </button>
</span>
`;
        const input = bar.querySelector("input");
        const clear = bar.querySelector(".bcgt-clear");
        const filter = bar.querySelector(".bcgt-filter");
        ensureSearchHint();
        let isComposing = false;
        let compositionEnter = false;
        const isExplicitSearch = () => getRoute()?.scope === "global-lives";
        const syncDraft = () => {
            bar.setAttribute("data-has-query", input.value || currentQuery ? "1" : "0");
            bar.setAttribute("data-search-draft", input.value !== currentQuery ? "1" : "0");
        };

        const applyInputValue = () => {
            if (searchApplyTimer) {
                window.clearTimeout(searchApplyTimer);
                searchApplyTimer = 0;
            }
            if (!bar.isConnected || document.getElementById(BAR_ID) !== bar || isComposing) return;
            if (input.value === currentQuery) return;
            currentQuery = input.value;
            commitFilterChange();
        };

        const scheduleInputApply = () => {
            if (searchApplyTimer) window.clearTimeout(searchApplyTimer);
            searchApplyTimer = window.setTimeout(applyInputValue, 120);
        };

        input.addEventListener("input", () => {
            syncDraft();
            if (isComposing || isExplicitSearch()) return;
            scheduleInputApply();
        });
        input.addEventListener("compositionstart", () => {
            isComposing = true;
        });
        input.addEventListener("compositionend", () => {
            isComposing = false;
            syncDraft();
            if (!isExplicitSearch()) applyInputValue();
        });
        input.addEventListener("keydown", (e) => {
            const composing = isComposing || e.isComposing || e.keyCode === 229;
            if (isExplicitSearch() && e.key === "Enter") {
                if (composing) {
                    compositionEnter = true;
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                if (!e.repeat && !compositionEnter) applyInputValue();
            }
            if (e.key === "Escape" && !composing) {
                if (isExplicitSearch()) {
                    // Chrome clears a search input after keydown unless its default action is canceled.
                    e.preventDefault();
                    input.value = currentQuery;
                    syncDraft();
                } else {
                    input.value = "";
                    applyInputValue();
                }
            }
        });
        input.addEventListener("keyup", (e) => {
            if (e.key === "Enter") compositionEnter = false;
        });
        input.addEventListener("blur", () => {
            compositionEnter = false;
            showSearchHint(false);
        });
        input.addEventListener("focus", () => showSearchHint(true));
        clear.addEventListener("click", () => {
            input.value = "";
            // 적용 버튼이 없으므로 지우기 클릭은 한 번의 명시적 제출로 검색을 해제한다.
            applyInputValue();
            syncDraft();
            input.focus();
        });
        filter.addEventListener("click", (e) => {
            e.stopPropagation();
            if (bar.getAttribute("data-menu-open") === "1") closeMenu();
            else openFilterMenu();
        });
        updateUiState();
        return bar;
    }

    function mountToolbar(route, context = null) {
        injectStyleOnce();
        let bar = document.getElementById(BAR_ID);
        if (bar && bar.getAttribute("data-search-enabled") !== (isFeatureEnabled() ? "1" : "0")) {
            bar.remove();
            bar = null;
        }
        if (!bar) bar = buildToolbar();
        if (isFeatureEnabled()) ensureMenu();

        if (route.scope === "global-lives") {
            const hideTagSearch = shouldHideGlobalTagSearch();
            const tabLine = findGlobalTabLine();
            if (tabLine) {
                // 카테고리 페이지와 동일한 모습이 되도록 콘텐츠 탭(라이브/동영상) 줄 오른쪽에 붙인다.
                if (hideTagSearch) hideGlobalTagSearch();
                else restoreHiddenGlobalTagSearch();
                setAttributeIfChanged(tabLine, TABS_ATTR, "1");
                setAttributeIfChanged(bar, "data-mode", "category-inline");
                bar.removeAttribute("data-tag-search-hidden");
                clearToolbarPosition(bar);
                if (bar.parentElement !== tabLine) tabLine.appendChild(bar);
                toolbarRescuedSortLine = null;
                cleanupUnusedGlobalFallback(null);
                document
                    .querySelectorAll(`[${GLOBAL_SORT_ATTR}="1"]`)
                    .forEach((el) => el.removeAttribute(GLOBAL_SORT_ATTR));
                syncFontWithHostUi(bar, tabLine);
            } else {
                const sortLine = findGlobalSortLine(context);
                // 툴바를 구출한 같은 정렬 줄이면 대체 위치를 유지한다. 정렬 줄이 바뀌었을 때만 다시 붙여 본다.
                if (toolbarRescuedSortLine && toolbarRescuedSortLine !== sortLine) toolbarRescuedSortLine = null;
                const host =
                    (sortLine && sortLine !== toolbarRescuedSortLine ? sortLine : null) ||
                    ensureGlobalFallbackHost(route);
                if (!host) return false;
                document.querySelectorAll(`[${TABS_ATTR}="1"]`).forEach((el) => el.removeAttribute(TABS_ATTR));
                document.querySelectorAll(`[${GLOBAL_SORT_ATTR}="1"]`).forEach((el) => {
                    if (el !== host || host.id !== GLOBAL_FALLBACK_ID) el.removeAttribute(GLOBAL_SORT_ATTR);
                });
                if (host.id === GLOBAL_FALLBACK_ID) setAttributeIfChanged(host, GLOBAL_SORT_ATTR, "1");
                else host.removeAttribute(GLOBAL_SORT_ATTR);
                setAttributeIfChanged(bar, "data-mode", "global-inline");
                setAttributeIfChanged(bar, "data-tag-search-hidden", hideTagSearch ? "1" : "0");
                clearToolbarPosition(bar);
                if (hideTagSearch) {
                    if (bar.parentElement !== host) host.appendChild(bar);
                    hideGlobalTagSearch();
                } else {
                    // 태그 검색 칸 크기를 읽기 전에 숨김은 풀되, 같은 앞 칸 표식은 지웠다 다시 붙이지 않는다.
                    syncTagSearchMarks(null, tagSearchAnchor);
                    const tagAnchor = getGlobalTagSearchAnchor(host);
                    if (tagAnchor && tagAnchor !== bar) {
                        syncTagSearchMarks(null, tagAnchor);
                        // 이미 제자리인 툴바를 다시 끼우면 툴바 제거 기록이 생겨 적용이 또 예약된다.
                        if (bar.parentElement !== host || bar.nextSibling !== tagAnchor)
                            host.insertBefore(bar, tagAnchor);
                    } else {
                        syncTagSearchMarks(null, null);
                        if (bar.parentElement !== host) host.appendChild(bar);
                    }
                }
                cleanupUnusedGlobalFallback(host);
                syncFontWithHostUi(bar, host);
                rescueInvisibleGlobalToolbar(route, host, bar);
            }
        } else {
            restoreHiddenGlobalTagSearch();
            const tabLine = getContextTabLine(context, route);
            if (!tabLine) return false;
            setAttributeIfChanged(tabLine, TABS_ATTR, "1");
            setAttributeIfChanged(bar, "data-mode", "category-inline");
            clearToolbarPosition(bar);
            if (bar.parentElement !== tabLine) tabLine.appendChild(bar);
            syncFontWithHostUi(bar, tabLine);
        }

        const key = listAddressKey(route);
        if (key !== lastRouteKey) {
            confirmedGlobalSort = { routeKey: "", key: "", staleKey: "" };
            currentQuery = "";
            resetFilterState();
            clearFilterInputDrafts();
            resetMetadata("");
            orderCounter = 0;
            dataRepository.cancelFollowers();
            clearFollowerHydrationTimer();
            clearLoading();
            restoredConditionsPending = false;
            appliedStatusText = "";
            listFiltersNeedRestore = true;
            const input = bar.querySelector('input[type="search"]');
            if (input) input.value = "";
            lastRouteKey = key;
            lastListStateKey = "";
            cachedGrid = null;
            cachedGridKey = "";
            updateUiState();
        }
        if (listFiltersNeedRestore && isFeatureEnabled()) {
            // 이 탭에서 같은 목록 주소에 두었던 조건을 되살린다(방송을 보고 돌아오기·새로고침·기능 OFF→ON).
            listFiltersNeedRestore = false;
            restoredConditionsPending = restoreListFilters(key);
            const input = bar.querySelector('input[type="search"]');
            if (input) input.value = currentQuery;
            updateUiState();
        }
        syncCategorySummary({ findHost: true });
        return true;
    }

    function ensureEmptyMessage(grid, message = "조건에 맞는 결과 없음.") {
        let empty = grid.querySelector(`:scope > [${EMPTY_ATTR}="1"]`);
        if (!empty) {
            empty = document.createElement("div");
            empty.setAttribute(EMPTY_ATTR, "1");
            grid.appendChild(empty);
        }
        if (empty.textContent !== message) empty.textContent = message;
        return empty;
    }

    function removeEmptyMessage(grid) {
        const empty = grid.querySelector(`:scope > [${EMPTY_ATTR}="1"]`);
        if (empty) empty.remove();
    }

    const CHIP_REMOVE_ICON =
        '<svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18.3 5.71 12 12.01l-6.3-6.3-1.41 1.41 6.3 6.3-6.3 6.3 1.41 1.41 6.3-6.3 6.3 6.3 1.41-1.41-6.3-6.3 6.3-6.3z"/></svg>';
    let appliedStatusText = "";

    function hasAppliedConditions() {
        return hasSearchTerms(currentSearchTerms()) || hasMenuFilters();
    }

    function appliedConditionItems() {
        const liveList = isLiveListRoute();
        const conditions = FILTER_KINDS.filter((kind) => isActiveRange(filterRange(kind))).map((kind) => ({
            label: formatConditionLabel(kind, filterRange(kind), { liveList }),
            removeKind: kind,
        }));
        const words = currentSearchTerms().tokens.map((token, index) => ({
            label: token.negative ? `“${token.raw.slice(1)}” 빼기` : `“${token.raw}” 포함`,
            removeTerm: index,
            negative: token.negative,
        }));
        if (streamerGrades.length)
            conditions.push({
                label: `등급 ${streamerGrades.map((grade) => STREAMER_GRADE_LABELS[grade]).join("·")}`,
                removeKind: "streamerGrades",
            });
        return [...conditions, ...words];
    }

    function buildAppliedChip(item) {
        const chip = document.createElement("span");
        chip.className = "bcgt-chip";
        if (item.negative) chip.setAttribute("data-negative", "1");
        const body = document.createElement("button");
        body.type = "button";
        body.className = "bcgt-chip-body";
        // 숫자 조건 칩은 필터 메뉴를, 검색 단어 칩은 검색창을 연다. 검색어는 사용자 입력이라 글자로만 넣는다.
        body.setAttribute(item.removeKind ? "data-open-filter" : "data-focus-search", "");
        body.textContent = item.label;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "bcgt-chip-remove";
        if (item.removeKind) remove.setAttribute("data-remove-kind", item.removeKind);
        else remove.setAttribute("data-remove-term", String(item.removeTerm));
        remove.setAttribute("aria-label", `${item.label} 해제`);
        remove.innerHTML = CHIP_REMOVE_ICON;
        chip.append(body, remove);
        return chip;
    }

    function createAppliedConditionsRoot() {
        const root = document.createElement("div");
        root.id = APPLIED_CONDITIONS_ID;
        root.className = "bcgt-applied";
        root.setAttribute("role", "group");
        root.setAttribute("aria-label", "적용 중인 검색·필터 조건");
        root.innerHTML =
            '<span class="bcgt-applied-label"></span><span class="bcgt-applied-chips"></span>' +
            '<button type="button" class="bcgt-applied-clear">모두 해제</button>' +
            '<span class="bcgt-status" aria-live="polite"></span>';
        root.addEventListener("click", handleAppliedConditionsClick);
        return root;
    }

    // 툴바와 같은 줄(host) 안에 두고 CSS order로 맨 아래 줄에 보인다. 제외 줄은 정렬 줄에서는 마지막 자리를,
    // 대체 위치에서는 툴바 바로 뒤 자리를 지키므로 그 자리를 비켜 끼워 두 요소가 서로 옮기며 적용을 다시
    // 예약하지 않게 한다.
    function ensureAppliedConditionsRoot() {
        const bar = document.getElementById(BAR_ID);
        const host = bar?.parentElement;
        if (!bar || !host || !isFeatureEnabled()) return null;
        const root = document.getElementById(APPLIED_CONDITIONS_ID) || createAppliedConditionsRoot();
        if (root.parentElement !== host) {
            const summary = document.getElementById(CATEGORY_SUMMARY_ID);
            if (summary?.parentElement !== host) host.appendChild(root);
            else if (summary.getAttribute("data-placement") === "sort-line") host.insertBefore(root, summary);
            else summary.after(root);
        }
        return root;
    }

    function syncAppliedConditions() {
        const existing = document.getElementById(APPLIED_CONDITIONS_ID);
        if (!hasAppliedConditions()) {
            if (existing) {
                if (!existing.hidden) existing.hidden = true;
                const status = existing.querySelector(".bcgt-status");
                if (status?.textContent) status.textContent = "";
            }
            return;
        }
        const root = ensureAppliedConditionsRoot();
        if (!root) return;
        if (root.hidden) root.hidden = false;
        const items = appliedConditionItems();
        const labelText = restoredConditionsPending ? "이어서 적용 중" : "적용 중";
        const renderKey = JSON.stringify([labelText, items.map((item) => item.label)]);
        if (root.__bcgtRenderKey !== renderKey) {
            const label = root.querySelector(".bcgt-applied-label");
            label.textContent = labelText;
            if (restoredConditionsPending) label.title = "방송 시청 후 복귀해도 현재 탭에서 조건 유지";
            else label.removeAttribute("title");
            root.querySelector(".bcgt-applied-chips").replaceChildren(...items.map(buildAppliedChip));
            root.__bcgtRenderKey = renderKey;
        }
        const status = root.querySelector(".bcgt-status");
        if (status && status.textContent !== appliedStatusText) status.textContent = appliedStatusText;
    }

    function searchInput() {
        return document.querySelector(`#${BAR_ID} input[type="search"]`);
    }

    function applySearchQuery(query) {
        currentQuery = query;
        const input = searchInput();
        if (input) input.value = query;
        commitFilterChange();
    }

    function focusAfterAppliedChange() {
        const root = document.getElementById(APPLIED_CONDITIONS_ID);
        const next = root && !root.hidden ? root.querySelector(".bcgt-chip-remove, .bcgt-applied-clear") : null;
        (next || document.querySelector(`#${BAR_ID} .bcgt-filter`))?.focus();
    }

    function handleAppliedConditionsClick(event) {
        const button = event.target?.closest?.("button");
        if (!button || !event.currentTarget.contains(button)) return;
        event.stopPropagation();
        if (button.classList.contains("bcgt-applied-clear")) {
            // 모두 해제는 검색어와 숫자 조건만 지운다. 카테고리·태그 제외와 집계 설정은 그대로 둔다.
            clearFilterInputDrafts();
            resetFilterState();
            applySearchQuery("");
            focusAfterAppliedChange();
            return;
        }
        const removeKind = button.getAttribute("data-remove-kind");
        if (removeKind) {
            clearFilterInputDrafts(removeKind);
            if (removeKind === "streamerGrades") streamerGrades = [];
            else setFilterState(removeKind, createFilterState());
            commitFilterChange();
            focusAfterAppliedChange();
            return;
        }
        if (button.hasAttribute("data-remove-term")) {
            // 단어 칩 해제는 명시한 조작이라 전체 방송에서도 Enter 없이 바로 적용한다.
            applySearchQuery(removeSearchTerm(currentQuery, Number(button.getAttribute("data-remove-term"))));
            focusAfterAppliedChange();
            return;
        }
        if (button.hasAttribute("data-open-filter")) {
            openFilterMenu();
            return;
        }
        if (button.hasAttribute("data-focus-search")) searchInput()?.focus();
    }

    function updateStatus(visible, total) {
        // 카테고리 제외는 독립된 줄에서 관리하므로 결과 수는 검색어·숫자 조건이 있을 때만 적용 조건 줄에 보인다.
        // 전체 수는 사이트 전체가 아니라 이번에 확인한 목록 범위다.
        appliedStatusText = hasAppliedConditions() ? `확인한 ${total}개 중 ${visible}개` : "";
        syncAppliedConditions();
    }

    function readStoredListFilters() {
        try {
            return readListFilterSession(window.sessionStorage.getItem(LIST_FILTER_SESSION_KEY));
        } catch (_) {
            return null;
        }
    }

    // 사용자가 조건을 바꿨을 때만 지금 목록 주소의 기록을 고친다. 경로 이동·도구 해제·기능 OFF 같은
    // 자동 초기화는 기록을 지우지 않는다. 저장소를 쓸 수 없으면 이 문서의 메모리 조건만으로 계속 동작한다.
    function saveListFilters() {
        const route = getRoute();
        const key = route ? routeKey(route) : "";
        if (!key || key !== lastRouteKey || !isFeatureEnabled()) return;
        const stored = readStoredListFilters();
        if (!stored) return;
        try {
            const next = writeListFilterRoute(
                stored,
                key,
                { query: currentQuery, filters: filterStates, streamerGrades },
                Date.now()
            );
            window.sessionStorage.setItem(LIST_FILTER_SESSION_KEY, JSON.stringify(next));
        } catch (_) {
            // 용량·차단 오류는 화면 조건을 바꾸지 않는다.
        }
    }

    function restoreListFilters(key) {
        const record = readStoredListFilters()?.routes?.[key];
        if (!record) return false;
        currentQuery = record.query;
        streamerGrades = normalizeStreamerGrades(record.streamerGrades);
        filterStates = createFilterStates();
        for (const kind of FILTER_KINDS) {
            if (record.filters[kind]) filterStates[kind] = { ...record.filters[kind] };
        }
        return hasAppliedConditions();
    }

    function isAutoLoadActive() {
        return hasSearchTerms(currentSearchTerms()) || hasActiveFilters();
    }

    function getActiveFilterKey() {
        return [
            lastListStateKey,
            currentSearchTerms().key,
            filterRangesKey(),
            hasCategoryExclusions() ? categoryStateEpoch : 0,
        ].join("|");
    }

    function queueMetadataSearch(route) {
        if (!route || !isAutoLoadActive()) {
            if (!isAutoLoadActive()) {
                metadataSearchController.cancel();
                clearFollowerHydrationTimer();
                clearLoading();
            }
            return;
        }
        if (pendingInjectedRender || hasPendingScrollRoom()) return;
        // 최신·추천 정렬은 메타데이터를 쓰지 않으므로 스크롤로도 인기 목록 페이지를 받지 않는다.
        if (!canUseMetadataForCurrentList(route)) return;
        metadataSearchController.request(route, {
            maxPages: getMaxMetadataPages(),
            pageDelayMs: hasFollowerFilter() ? 600 : 80,
        });
    }

    function hasPendingScrollRoom() {
        const grid = cachedGrid?.isConnected ? cachedGrid : null;
        if (grid) {
            return grid.getBoundingClientRect().bottom > window.innerHeight + AUTO_LOAD_BOTTOM_MARGIN_PX;
        }
        const doc = document.documentElement;
        return doc.scrollHeight - (window.scrollY + window.innerHeight) > AUTO_LOAD_BOTTOM_MARGIN_PX;
    }

    let lastAutoLoadScrollCheckAt = 0;
    let lastBadgeScrollCheckAt = 0;
    let autoLoadScrollTimer = 0;

    function handleAutoLoadScroll() {
        if (!isFeatureEnabled()) return;
        const remaining = AUTO_LOAD_SCROLL_THROTTLE_MS - (performance.now() - lastAutoLoadScrollCheckAt);
        if (remaining > 0) {
            if (!autoLoadScrollTimer) autoLoadScrollTimer = window.setTimeout(checkAutoLoadScroll, remaining);
            return;
        }
        if (autoLoadScrollTimer) window.clearTimeout(autoLoadScrollTimer);
        checkAutoLoadScroll();
    }

    function checkAutoLoadScroll() {
        autoLoadScrollTimer = 0;
        const now = performance.now();
        lastAutoLoadScrollCheckAt = now;

        if (!isFeatureEnabled()) return;

        if (!isAutoLoadActive()) {
            // 필터 미적용: 화면에 새로 들어온 카드의 진행 시간과 팔로워 배지를 보충한다.
            const route = getRoute();
            if (!route) return;
            if (now - lastBadgeScrollCheckAt < BADGE_SCROLL_THROTTLE_MS) return;
            lastBadgeScrollCheckAt = now;
            void refreshFollowerHydrationRows();
            return;
        }

        if (hasPendingScrollRoom()) return;
        if (pendingInjectedRender) {
            injectedRenderLimit += INJECTED_RENDER_BATCH_SIZE;
            scheduleApply();
            return;
        }

        const metadataState = dataRepository.metadataState();
        if (
            metadataSearchController.isRunning() ||
            metadataState.complete ||
            metadataState.pagesLoaded >= getMaxMetadataPages()
        )
            return;
        const route = getMetadataRoute();
        if (route) queueMetadataSearch(route);
    }

    async function applyTools() {
        syncCategoryExclusionRuntime();
        if (!shouldApplyTools()) {
            removeTools();
            return;
        }

        const route = getMetadataRoute();
        if (!route) {
            removeTools();
            return;
        }
        const scanContext = createApplyScanContext(route);
        if (!mountToolbar(route, scanContext)) return;
        if (!isFeatureEnabled()) {
            lastListStateKey = listStateKey(route, scanContext);
            syncGlobalLiveCount(route);
            return;
        }

        const canUseMetadata = canUseMetadataForCurrentList(route, scanContext);
        const durationAvailable = route.tab === "lives" && canUseMetadata;
        if (durationFilterAvailable !== durationAvailable) {
            durationFilterAvailable = durationAvailable;
            resetViewFilterSnapshot();
            updateUiState();
        }
        if (!hasDurationFilter()) clearDurationFilterRefreshTimer();

        let entries = getCardEntries(route, scanContext);
        if (!entries.length) {
            syncGlobalLiveCount(route);
            return;
        }
        const grid = entries[0].card.parentElement;
        if (!grid) return;

        const currentListStateKey = listStateKey(route, scanContext);
        if (currentListStateKey !== lastListStateKey) {
            clearInjectedCards(grid);
            resetSearchWork();
            dataRepository.resetSearchMetadata(routeKey(route));
            resetViewFilterSnapshot();
            clearFollowerHydrationTimer();
            clearLoading();
            lastListStateKey = currentListStateKey;
            cachedGrid = null;
            cachedGridKey = "";
            scanContext.cardLinksByRoot = new WeakMap();
            entries = getCardEntries(route, scanContext);
        }

        const generation = applyGeneration;
        const filterKey = getActiveFilterKey();
        syncGlobalLiveCount(route);
        const isCurrent = () =>
            generation === applyGeneration &&
            filterKey === getActiveFilterKey() &&
            grid.isConnected &&
            isFeatureEnabled() &&
            routeKey(getMetadataRoute()) === routeKey(route);

        if (!isAutoLoadActive()) {
            injectedRenderKey = "";
            pendingInjectedRender = false;
            resetViewFilterSnapshot();
            clearInjectedCards(grid);
            metadataSearchController.cancel();
            clearFollowerHydrationTimer();
            clearLoading();
            const metadata =
                route.tab === "lives" && canUseMetadata ? await ensureRenderedMetadata(route, entries) : new Map();
            if (!isCurrent()) return;
            const visibleRows = entries.map((entry) => ({
                entry,
                meta: {
                    ...(metadata.get(entry.id) || {}),
                    channelId: metadata.get(entry.id)?.channelId || inferChannelIdFromCard(route, entry),
                },
            }));
            rememberFollowerRefreshRows(route, visibleRows);
            syncCardBadges(route, visibleRows);
            for (const entry of entries) setEntryHidden(entry, false);
            removeEmptyMessage(grid);
            updateStatus(entries.length, entries.length);
            void refreshFollowerHydrationRows();
            return;
        }

        const metadata = canUseMetadata ? await ensureMetadata(route) : new Map();
        if (!isCurrent()) return;
        const terms = currentSearchTerms();
        syncViewFilterSnapshot(route, terms.key);
        let gradesPending = false;
        if (streamerGrades.length) {
            const renderedIds = new Set(entries.map((entry) => entry.id));
            const candidates = [
                ...entries.flatMap((entry) => {
                    const item = metadata.get(entry.id);
                    const meta = { ...item, channelId: item?.channelId || inferChannelIdFromCard(route, entry) };
                    const matches = currentCardRows(route, { entry, meta }).some(
                        (row) =>
                            passesRowCategoryExclusions(row) &&
                            (!terms.key || matchesSearchTerms(rowSearchFields(row), terms))
                    );
                    return matches ? [meta] : [];
                }),
                ...Array.from(metadata.values()).filter(
                    (meta) =>
                        !renderedIds.has(meta.id) &&
                        passesMetaCategoryExclusions(meta) &&
                        (!terms.key || matchesSearchTerms(buildMetaSearchFields(meta), terms)) &&
                        (passesViewFilter(meta) || isViewFilterSnapshotId(meta.id)) &&
                        passesDurationFilter(meta)
                ),
            ];
            const bounded = new Set();
            for (const meta of candidates) {
                if (bounded.size >= CheeseSpanner.categoryToolsRepository.MAX_STREAMER_GRADE_CHANNELS) break;
                if (meta.channelId && !bounded.has(meta.channelId) && needsStreamerGradeLookup(meta))
                    bounded.add(meta.channelId);
            }
            const ids = [...bounded];
            if (ids.length) {
                setLoading(true, "grades");
                gradesPending = await dataRepository.hydrateStreamerGrades(ids);
                if (!isCurrent()) return;
            }
            setLoading(gradesPending, "grades");
        }
        scheduleDurationFilterRefresh(metadata.values());
        const renderKey = getActiveFilterKey();
        if (renderKey !== injectedRenderKey) {
            injectedRenderKey = renderKey;
            injectedRenderLimit = INJECTED_RENDER_BATCH_SIZE;
            clearInjectedCards(grid);
            entries = entries.filter((entry) => entry.card.isConnected);
        }
        const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
        const passesCurrentMetadataCategory = (meta) => {
            const entry = entriesById.get(meta.id);
            return entry ? passesRowCategoryExclusions({ entry, meta }) : passesMetaCategoryExclusions(meta);
        };
        const metadataCandidates = Array.from(metadata.values()).filter((meta) => {
            if (!meta?.id) return false;
            if (!passesCurrentMetadataCategory(meta)) return false;
            if (!passesStreamerGrade(meta)) return false;
            if (!matchesSearchTerms(buildMetaSearchFields(meta), terms)) return false;
            if (!passesDurationFilter(meta)) return false;
            return passesViewFilter(meta) || isViewFilterSnapshotId(meta.id);
        });

        const scrollAnchor = captureScrollAnchor(grid);
        const injectedEntries = await syncInjectedCards(route, grid, entries, metadata, terms, isCurrent);
        await yieldToUi();
        if (!isCurrent()) return;
        if (injectedEntries.length) entries = entries.concat(injectedEntries);
        const rows = entries.map((entry) => {
            const meta = metadata.get(entry.id) || {};
            const views =
                Number.isFinite(Number(meta.views)) && Number(meta.views) > 0
                    ? Number(meta.views)
                    : parseViewsFromText(route, entry.domText);
            return {
                entry,
                meta: { ...meta, channelId: meta.channelId || inferChannelIdFromCard(route, entry), views },
            };
        });
        // 같은 방송의 겹친 원본 카드는 카드마다 자기 글자·카테고리·태그로 판정한다. 어느 카드든 통과하면
        // 그 방송을 한 번만 후보·결과 수·표시 이력·팔로워 조회 대상에 넣는다.
        const candidateRows = [];
        const matchedCardRows = new Map();
        let checkedRows = 0;
        let rowsBeforeLastYield = 0;
        for (const row of rows) {
            const matched =
                passesStickyViewFilter(row) && passesDurationFilter(row.meta)
                    ? currentCardRows(route, row).filter(
                          (cardRow) =>
                              matchesSearchTerms(rowSearchFields(cardRow), terms) &&
                              passesStreamerGrade(cardRow.meta, cardRow)
                      )
                    : [];
            if (matched.length) {
                candidateRows.push(row);
                matchedCardRows.set(row, matched);
            }
            checkedRows++;
            if (checkedRows % UI_YIELD_EVERY_ITEMS === 0) {
                await yieldToUi();
                if (!isCurrent()) return;
                rowsBeforeLastYield = checkedRows;
            }
        }

        // 행 순회가 UI에 양보한 동안 모아 둔 카드가 빠지거나 다른 방송으로 재사용될 수 있다. 확정 직전에
        // 마지막 양보 이전에 판정한 행은 연결·marker·현재 링크 정체성을, 그 뒤 행은 연결만 다시 확인한다
        // (마지막 양보 뒤로는 같은 동기 구간이라 링크가 바뀔 수 없어 카드마다 링크를 다시 읽지 않는다).
        // 남은 카드가 없는 방송은 이번 결과 수·표시 이력·팔로워 조회 후보에서 뺀다.
        const isStillCurrentCard = (cardRow, rowIndex) =>
            rowIndex < rowsBeforeLastYield
                ? isCurrentFollowerRow(route, cardRow)
                : Boolean(cardRow.entry.card?.isConnected);
        rows.forEach((row, rowIndex) => {
            const matched = matchedCardRows.get(row);
            if (!matched) return;
            const current = matched.filter((cardRow) => isStillCurrentCard(cardRow, rowIndex));
            if (current.length) matchedCardRows.set(row, current);
            else matchedCardRows.delete(row);
        });
        const currentCandidateRows = candidateRows.filter((row) => matchedCardRows.has(row));

        // 행 순회가 UI에 양보한 동안 카테고리 링크가 바뀔 수 있어 확정 직전에 다시 판정한다.
        const shownCards = new Set();
        const visible = currentCandidateRows
            .filter((row) => {
                let shown = false;
                for (const cardRow of matchedCardRows.get(row)) {
                    if (!passesStickyFilters(cardRow)) continue;
                    shownCards.add(cardRow.entry.card);
                    shown = true;
                }
                return shown;
            })
            .sort((a, b) => getStableVisibleOrder(a) - getStableVisibleOrder(b));
        rememberVisibleRows(visible);
        rememberFollowerRefreshRows(route, visible);

        syncCardBadges(route, rows);
        const isCardShown = (row, card) =>
            shownCards.has(card) &&
            passesRowCategoryExclusions(cardRowFor(row, card)) &&
            passesStreamerGrade(row.meta, cardRowFor(row, card));
        rows.forEach((row, rowIndex) => {
            // 양보 동안 대표 카드가 다른 방송으로 재사용됐으면 옛 방송의 판정을 그 카드에 남기지 않는다.
            // 정체성이 바뀐 카드의 숨김을 푸는 prepareCardIdentity와 같게 두고, 다음 적용이 새 정체성으로 판정한다.
            const primaryHidden =
                (rowIndex >= rowsBeforeLastYield || isCurrentFollowerRow(route, row)) &&
                !isCardShown(row, row.entry.card);
            setEntryHidden(row.entry, primaryHidden, (card) => !isCardShown(row, card));
        });

        const followerCandidates = hasFollowerFilter()
            ? [
                  ...metadataCandidates.filter(passesCurrentMetadataCategory),
                  ...currentCandidateRows
                      .filter((row) => matchedCardRows.get(row).some(passesRowCategoryExclusions))
                      .map((row) => row.meta),
              ]
            : [];
        const followerHydrationPending =
            hasFollowerFilter() && hydrateFilteredCandidates(route, followerCandidates, isCurrent);
        const followerLookupFailed = followerCandidates.some((meta) => {
            const cached = readFollowerCache(meta.channelId);
            return cached.hit && cached.count === null;
        });
        const metadataState = dataRepository.metadataState();
        const metadataPending =
            canUseMetadata && !metadataState.complete && metadataState.pagesLoaded < getMaxMetadataPages();
        if (visible.length) removeEmptyMessage(grid);
        else
            ensureEmptyMessage(
                grid,
                followerHydrationPending || metadataPending || gradesPending
                    ? "조건에 맞는 방송 확인 중…"
                    : streamerGrades.length && rows.some((row) => !rowStreamerGrade(row))
                      ? "조건에 맞는 결과 없음. 등급을 확인하지 못한 채널은 제외했어요."
                      : followerLookupFailed
                        ? "팔로워 정보 확인 실패."
                        : route.scope === "global-lives" && !canUseMetadata
                          ? "지금까지 불러온 방송 중 조건에 맞는 결과 없음."
                          : "조건에 맞는 결과 없음."
            );
        restoreScrollAnchor(scrollAnchor);
        updateStatus(visible.length, Math.max(rows.length, metadata.size));
        if (gradesPending) scheduleApply();
        if (!hasFollowerFilter()) void refreshFollowerHydrationRows();
        if (pendingInjectedRender && !hasPendingScrollRoom()) {
            injectedRenderLimit += INJECTED_RENDER_BATCH_SIZE;
            scheduleApply();
        } else if (canUseMetadata && !pendingInjectedRender) queueMetadataSearch(route);
        else {
            metadataSearchController.cancel();
            setLoading(false, "metadata");
        }
    }

    function restoreCards() {
        // 시간 모드는 카드로 마킹되지 않은 그리드 자식(사이트 로더 등)도 숨기므로 전부 되살린다.
        document.querySelectorAll(`[${HIDE_ATTR}="1"]`).forEach((el) => setCardHidden(el, false));
        const cards = Array.from(document.querySelectorAll(`[${CARD_ATTR}="1"]`));
        for (const card of cards) {
            setCardHidden(card, false);
            const parent = card.parentElement;
            if (parent) removeEmptyMessage(parent);
        }
    }

    function removeTools({ preserveCount = false } = {}) {
        closeCategoryAdd();
        categoryAddView?.menu.remove();
        categoryAddView = null;
        categorySummaryView?.root.remove();
        categorySummaryView = null;
        releaseCategorySummaryHost();
        scheduleThrottledApply.cancel?.();
        toolbarRescueGeneration++;
        if (toolbarRescueFrame) cancelAnimationFrame(toolbarRescueFrame);
        toolbarRescueFrame = 0;
        toolbarRescuedSortLine = null;
        const bar = document.getElementById(BAR_ID);
        const menu = document.getElementById(MENU_ID);
        const fallback = document.getElementById(GLOBAL_FALLBACK_ID);
        if (bar) bar.remove();
        if (menu) menu.remove();
        document.getElementById(APPLIED_CONDITIONS_ID)?.remove();
        document.getElementById(SEARCH_HINT_ID)?.remove();
        if (fallback) fallback.remove();
        restoreHiddenGlobalTagSearch({ sweep: true });
        clearInjectedCards();
        clearFollowerBadges();
        clearLiveElapsedBadges();
        restoreCards();
        document.querySelectorAll(`[${TABS_ATTR}="1"]`).forEach((el) => el.removeAttribute(TABS_ATTR));
        document.querySelectorAll(`[${GLOBAL_SORT_ATTR}="1"]`).forEach((el) => el.removeAttribute(GLOBAL_SORT_ATTR));
        document.querySelectorAll(`[${CARD_ATTR}="1"]`).forEach((el) => {
            invalidateCardText(el);
            el.removeAttribute(CARD_ATTR);
            el.removeAttribute(INJECTED_ATTR);
            el.removeAttribute(ORDER_ATTR);
        });
        document.querySelectorAll(`[${EMPTY_ATTR}="1"]`).forEach((el) => el.remove());
        currentQuery = "";
        resetFilterState();
        clearFilterInputDrafts();
        resetViewFilterSnapshot();
        restoredConditionsPending = false;
        appliedStatusText = "";
        listFiltersNeedRestore = true;
        if (!preserveCount) lastRouteKey = "";
        lastListStateKey = "";
        cachedGrid = null;
        cachedGridKey = "";
        clearPageControlCaches();
        clearSearchApplyTimer();
        if (preserveCount) resetSearchWork();
        else resetMetadata("");
        orderCounter = 0;
        dataRepository.cancelFollowers();
        lastFollowerRefreshRouteKey = "";
        lastFollowerRefreshRows = [];
        clearFollowerHydrationTimer();
        clearDurationFilterRefreshTimer();
        clearLoading();
        const route = getRoute();
        if (!isCategoryExclusionRoute()) stopCategoryExclusionRuntime();
        if (preserveCount && isGlobalLiveCountEnabled(route) && mountToolbar(route)) syncGlobalLiveCount(route);
    }

    function runScheduledApply() {
        if (!shouldApplyTools()) {
            removeToolsIfMounted();
            return;
        }
        runApply();
    }

    function scheduleApply() {
        if (documentEnded || stopIfContextLost()) return;
        if (!isRuntimeEnabled()) {
            removeToolsIfMounted();
            return;
        }
        if (!shouldApplyTools()) {
            removeToolsIfMounted();
            return;
        }
        scheduleThrottledApply();
    }

    async function runApply() {
        if (documentEnded || stopIfContextLost()) return;
        if (applying) {
            applyQueued = true;
            return;
        }
        applying = true;
        try {
            await applyTools();
        } catch (_) {
            // Keep observer-driven retries alive if the page reshapes during async filtering.
        } finally {
            applying = false;
            if (applyQueued) {
                applyQueued = false;
                scheduleApply();
            }
        }
    }

    function isOurNode(node) {
        if (!node || node.nodeType !== 1) return false;
        if (
            node.id === BAR_ID ||
            node.id === MENU_ID ||
            node.id === CATEGORY_ADD_ID ||
            node.id === GLOBAL_FALLBACK_ID ||
            node.id === APPLIED_CONDITIONS_ID ||
            node.id === SEARCH_HINT_ID
        )
            return true;
        if (node.getAttribute && node.getAttribute(EMPTY_ATTR) === "1") return true;
        if (node.getAttribute && node.getAttribute(INJECTED_ATTR) === "1") return true;
        if (node.getAttribute && node.getAttribute(FOLLOWER_BADGE_ATTR) === "1") return true;
        if (node.getAttribute && node.getAttribute(FOLLOWER_BADGE_WRAP_ATTR) === "1") return true;
        if (node.getAttribute && node.getAttribute(LIVE_ELAPSED_BADGE_ATTR) === "1") return true;
        if (typeof node.closest === "function") {
            if (node.closest(`#${BAR_ID}`)) return true;
            if (categorySummaryView?.root.contains(node)) return true;
            if (node.closest(`#${MENU_ID}, #${CATEGORY_ADD_ID}`)) return true;
            if (node.closest(`#${GLOBAL_FALLBACK_ID}`)) return true;
            if (node.closest(`#${APPLIED_CONDITIONS_ID}`)) return true;
            if (node.closest(`[${INJECTED_ATTR}="1"]`)) return true;
            if (node.closest(`[${EMPTY_ATTR}="1"]`)) return true;
            if (node.closest(`[${FOLLOWER_BADGE_ATTR}="1"]`)) return true;
            if (node.closest(`[${FOLLOWER_BADGE_WRAP_ATTR}="1"]`)) return true;
            if (node.closest(`[${LIVE_ELAPSED_BADGE_ATTR}="1"]`)) return true;
        }
        return false;
    }

    function isOurMutation(mutation) {
        for (const node of mutation.removedNodes || []) {
            if (
                node.id === BAR_ID ||
                node.id === MENU_ID ||
                node.id === CATEGORY_ADD_ID ||
                node.id === CATEGORY_SUMMARY_ID ||
                node.id === APPLIED_CONDITIONS_ID ||
                node.classList?.contains("bcgt-live-count")
            )
                return false;
        }
        if (isOurNode(mutation.target)) return true;
        if (mutation.type === "attributes" && mutation.attributeName === "aria-selected") {
            return !mutation.target.matches?.('[role="tablist"] [role="tab"]');
        }
        if (mutation.type === "characterData") {
            const parent = mutation.target.parentElement;
            return !parent?.closest(`[${CARD_ATTR}="1"]`) || isOurNode(parent);
        }
        if (mutation.type === "attributes" && mutation.attributeName === "href") {
            return !mutation.target.closest?.(`[${CARD_ATTR}="1"]`);
        }
        const added = mutation.addedNodes;
        const removed = mutation.removedNodes;
        if (
            mutation.target.closest?.(`[${CARD_ATTR}="1"]`) &&
            [...(added || []), ...(removed || [])].some((node) => node.nodeType === Node.TEXT_NODE)
        )
            return false;
        if ((!added || added.length === 0) && (!removed || removed.length === 0)) {
            return (
                mutation.type === "attributes" &&
                (mutation.attributeName === TABS_ATTR ||
                    mutation.attributeName === GLOBAL_SORT_ATTR ||
                    mutation.attributeName === CARD_ATTR ||
                    mutation.attributeName === CARD_ID_ATTR ||
                    mutation.attributeName === INJECTED_ATTR ||
                    mutation.attributeName === HIDE_ATTR ||
                    mutation.attributeName === HIDDEN_TAG_SEARCH_ATTR ||
                    mutation.attributeName === TAG_SEARCH_ANCHOR_ATTR ||
                    mutation.attributeName === ORDER_ATTR ||
                    mutation.attributeName === EMPTY_ATTR ||
                    mutation.attributeName === FOLLOWER_BADGE_ATTR ||
                    mutation.attributeName === FOLLOWER_BADGE_WRAP_ATTR ||
                    mutation.attributeName === LIVE_ELAPSED_BADGE_ATTR ||
                    mutation.attributeName === LIVE_THUMB_HOST_ATTR ||
                    mutation.attributeName === CATEGORY_SUMMARY_HOST_ATTR)
            );
        }
        for (const node of added || []) {
            if (node.nodeType === 1 && !isOurNode(node)) return false;
        }
        for (const node of removed || []) {
            if (node.nodeType !== 1) continue;
            if (!isOurNode(node)) return false;
            // 주입 카드 제거는 사이트 재렌더가 지운 것일 수 있어 무시하면 복구가 안 된다.
            // 우리가 지운 경우에도 재적용은 id-set 가드로 멱등이라 한 번 더 도는 비용뿐이다.
            if (node.getAttribute && node.getAttribute(INJECTED_ATTR) === "1") return false;
        }
        return true;
    }

    function isUnrelatedSidebarMutation(mutation, sidebar) {
        // Keep broad discovery until a separate, connected broadcast grid has been found.
        if (
            !cachedGrid?.isConnected ||
            !sidebar?.isConnected ||
            sidebar.contains(cachedGrid) ||
            cachedGrid.contains(sidebar)
        )
            return false;
        if (!sidebar.contains(mutation.target)) return false;
        // Tool/card removal still needs the existing repair path, even in a mixed mutation batch.
        return !Array.from(mutation.removedNodes || []).some(isOurNode);
    }

    function startObserver() {
        if (observer) return;
        themeObserver = new MutationObserver(() => {
            const bar = document.getElementById(BAR_ID);
            if (bar?.parentElement) syncFontWithHostUi(bar, bar.parentElement);
        });
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
        observer = createMutationObserverSync({
            target: () => document.body || document.documentElement,
            options: {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: [
                    "href",
                    "aria-selected",
                    TABS_ATTR,
                    CARD_ATTR,
                    CARD_ID_ATTR,
                    INJECTED_ATTR,
                    HIDE_ATTR,
                    HIDDEN_TAG_SEARCH_ATTR,
                    TAG_SEARCH_ANCHOR_ATTR,
                    ORDER_ATTR,
                    EMPTY_ATTR,
                    FOLLOWER_BADGE_ATTR,
                    FOLLOWER_BADGE_WRAP_ATTR,
                    LIVE_ELAPSED_BADGE_ATTR,
                    LIVE_THUMB_HOST_ATTR,
                ],
            },
            onMutations: () => {
                if (stopIfContextLost()) return;
                if (categoryAddView && (!categoryAddView.menu.isConnected || !categorySummaryView?.root.isConnected)) {
                    closeCategoryAdd();
                    categoryAddView.menu.remove();
                    categoryAddView = null;
                }
                const route = getRoute();
                if (location.href !== lastUrl) {
                    scheduleThrottledApply.cancel?.();
                    lastUrl = location.href;
                    if (route) removeTools();
                    else removeToolsIfMounted();
                }
            },
            shouldIgnoreMutations: (mutations) => {
                // 경로 전환 정리는 위에서 수행한다. 라이브 채팅을 방송 카드로 검사하지 않는다.
                if (!shouldApplyTools()) return true;
                const sidebar = document.getElementById("sidebar");
                let shouldIgnore = true;
                for (const mutation of mutations) {
                    if (isOurMutation(mutation) || isUnrelatedSidebarMutation(mutation, sidebar)) continue;
                    shouldIgnore = false;
                    if (mutation.type === "attributes") continue;
                    const target =
                        mutation.target.nodeType === Node.TEXT_NODE ? mutation.target.parentElement : mutation.target;
                    const card = target?.closest?.(`[${CARD_ATTR}="1"]`);
                    if (card && !isInjectedCard(card)) invalidateCardText(card);
                }
                return shouldIgnore;
            },
            shouldSchedule: shouldApplyTools,
            schedule: scheduleApply,
        });
    }

    function stopObserver() {
        if (!observer) return;
        themeObserver?.disconnect();
        themeObserver = null;
        observer.disconnectAll?.();
        observer.disconnect();
        observer = null;
    }

    function handleDocumentClick(event) {
        const bar = document.getElementById(BAR_ID);
        const menu = document.getElementById(MENU_ID);
        if (!bar && !menu && getRoute()?.scope !== "global-lives") return;
        handleGlobalSortClick(event);
        if (
            event.isTrusted &&
            !categorySummaryView?.root.contains(event.target) &&
            !categoryAddView?.menu.contains(event.target)
        )
            closeCategoryAdd();
        // Automatic sidebar refresh also emits clicks; only user input dismisses the filter menu.
        const filterButton = bar?.querySelector(".bcgt-filter");
        if (event.isTrusted && !filterButton?.contains(event.target) && !menu?.contains(event.target)) closeMenu();
    }

    function handleLiveListRefreshed() {
        if (getRoute()?.scope !== "global-lives") return;
        liveListRefreshedAt = Date.now();
        resetMetadata("", { invalidateLiveCount: true });
        clearInjectedCards();
        document.querySelectorAll(`[${CARD_ATTR}="1"]`).forEach(invalidateCardText);
        resetViewFilterSnapshot();
        scheduleApply();
    }

    function installGlobalListeners() {
        if (globalListenersInstalled) return;
        globalListenersInstalled = true;
        window.addEventListener("cheese-spanner:live-list-refreshed", handleLiveListRefreshed);
        document.addEventListener("click", handleDocumentClick, true);
        document.addEventListener("visibilitychange", handleVisibilityChange, true);
        document.addEventListener("pointerover", handleLiveElapsedHostActivate, true);
        document.addEventListener("focusin", handleLiveElapsedHostActivate, true);
        window.addEventListener("pageshow", handlePageShow, true);
        removePageChangeDetection = startPageChangeDetection(handlePageChange);
        window.addEventListener("resize", handleViewportChange, true);
        window.addEventListener("scroll", handleScrollPositionMenu, true);
        window.addEventListener("scroll", handleAutoLoadScroll, { capture: true, passive: true });
    }

    function handlePageChange() {
        if (documentEnded || stopIfContextLost()) return;
        if (location.href !== lastUrl) {
            if (!["/lives", "/videos"].includes(location.pathname)) liveListRefreshedAt = 0;
            scheduleThrottledApply.cancel?.();
            lastUrl = location.href;
            removeToolsIfMounted();
        }
        scheduleApply();
        syncCategoryExclusionRuntime();
    }

    function handlePageShow(event) {
        if (stopIfContextLost()) return;
        if (!document.hidden && categoryStoreError?.retryOnShow) readCategoryState();
        // 뒤로-앞으로 캐시에서 복귀하면 문서에 남아 있는 검색 조건을 '이어서 적용 중'으로 알린다.
        if (!event?.persisted || !isFeatureEnabled() || !hasAppliedConditions()) return;
        restoredConditionsPending = true;
        updateUiState();
    }

    function handleDocumentEnd(event) {
        if (documentEnded) return;
        liveListRefreshedAt = 0;
        if (event.persisted) {
            closeMenu();
            return;
        }
        documentEnded = true;
        categoryStoreGeneration++;
        categoryPending.clear();
        stopCategoryExclusionRuntime();
        teardownRuntime();
        window.removeEventListener("pagehide", handleDocumentEnd, true);
    }

    function uninstallGlobalListeners() {
        if (!globalListenersInstalled) return;
        globalListenersInstalled = false;
        window.removeEventListener("cheese-spanner:live-list-refreshed", handleLiveListRefreshed);
        document.removeEventListener("click", handleDocumentClick, true);
        document.removeEventListener("visibilitychange", handleVisibilityChange, true);
        document.removeEventListener("pointerover", handleLiveElapsedHostActivate, true);
        document.removeEventListener("focusin", handleLiveElapsedHostActivate, true);
        window.removeEventListener("pageshow", handlePageShow, true);
        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }
        window.removeEventListener("resize", handleViewportChange, true);
        window.removeEventListener("scroll", handleScrollPositionMenu, true);
        window.removeEventListener("scroll", handleAutoLoadScroll, true);
    }

    function installRuntime() {
        if (documentEnded || stopIfContextLost()) return;
        syncCategoryExclusionRuntime();
        if (runtimeInstalled) return;
        runtimeInstalled = true;
        startObserver();
        installGlobalListeners();
        scheduleApply();
    }

    function teardownRuntime() {
        stopCategoryExclusionRuntime();
        runtimeInstalled = false;
        scheduleThrottledApply.cancel?.();
        applyQueued = false;
        resetMetadata("");
        dataRepository.cancelFollowers();
        clearFollowerHydrationTimer();
        clearLiveElapsedTimer();
        clearDurationFilterRefreshTimer();
        clearLoading();
        removeToolsIfMounted();
        stopObserver();
        uninstallGlobalListeners();
    }

    function applyOptions(options) {
        if (documentEnded || stopIfContextLost()) return;
        const prev = featureOptions;
        featureOptions = options;
        syncCategoryExclusionRuntime();
        updateUiState();

        if (prev.categoryToolsMaxMetadataPages !== options.categoryToolsMaxMetadataPages) {
            resetSearchWork();
            dataRepository.resetSearchMetadata();
        }

        if (prev.globalLiveCountEnabled !== options.globalLiveCountEnabled) {
            resetGlobalLiveCount();
            if (!options.globalLiveCountEnabled) document.querySelector(`#${BAR_ID} .bcgt-live-count`)?.remove();
        }
        if (prev.categoryToolsEnabled && !isFeatureEnabled()) {
            removeTools({ preserveCount: isGlobalLiveCountEnabled() });
        }

        clearFollowerHydrationTimer();

        if (!isRuntimeEnabled()) {
            teardownRuntime();
            return;
        }

        installRuntime();

        if (!shouldApplyTools()) {
            removeToolsIfMounted();
            return;
        }

        if (!areFollowerBadgesEnabled()) clearFollowerBadges();
        if (!areLiveElapsedBadgesEnabled()) clearLiveElapsedBadges();
        scheduleApply();
    }

    function applyInitialOptions(options) {
        featureOptionsReady = true;
        applyOptions(options);
    }

    bindFeatureOptions((options) => {
        if (featureOptionsReady) applyOptions(options);
    });
    // 일반 변경 callback은 초기 읽기보다 먼저 올 수 있다. 공용 진행 조회에 초기 확인만 함께 등록한다.
    CheeseSpannerSettings.getOptions(applyInitialOptions);
    window.addEventListener("pagehide", handleDocumentEnd, true);

    onReady(() => {
        if (isRuntimeEnabled()) installRuntime();
    });
})();
