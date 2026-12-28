/**
 * features/vodBroadcastClock.js — 다시보기(VOD) 재생 위치를 실제 방송 시각으로 환산해 표시하고,
 *   제목 아래 상태 줄에 다시보기 구간의 시작·종료 시각을, 제목 옆에 같은 방송의 이전 방제 이력을 보여주는 기능.
 *
 * 동작 위치: https://chzzk.naver.com/video/{videoNo} 다시보기 시청 페이지 (isolated content script).
 * 하는 일: video-detail API로 방송 시작 시각과 길이를 가져와 currentTime에 더해 실시각 시계를
 *   렌더링하고(#cheese-spanner-vod-broadcast-clock), 17시간 단위로 분할된 장시간 VOD의 세그먼트
 *   오프셋을 계산한다. 현재 채팅 목록에서 확인한 시작 시각은 시계와 구간 표시에만 적용한다.
 *   시청 기록 스토리지를 읽어 현재 다시보기와 같은 방송으로 추정되는
 *   기록을 채널/liveId/방영 시간대/제목 유사도로 점수화해 매칭하고, 일치하면 방제 변경 이력을
 *   펼침 버튼(#cheese-spanner-vod-title-history-toggle)과 패널로 노출한다.
 * 의존: CheeseSpannerSettings.normalizeOptions, CheeseSpanner.vodTimeline, CheeseSpanner.utils (addTitleHistory, bindFeatureOptions,
 *   createMutationObserverSync, createThrottledDomSync, fetchJson, getVodVideoNoFromPath,
 *   injectStyleOnce, parseChzzkDate, startPageChangeDetection, startStorageChangeListener,
 *   watchHistoryStorage, touchMapEntry 등), chrome.storage.local.
 * 옵션 키: vodBroadcastClockEnabled, liveWatchHistoryEnabled(방제 이력 펼침 기능 노출 여부로 재사용).
 * DOM 마커: #cheese-spanner-vod-broadcast-clock(시계), #cheese-spanner-vod-broadcast-range(시작·종료),
 *   #cheese-spanner-vod-title-history(방제 이력 래퍼),
 *   #cheese-spanner-vod-title-history-toggle(펼침 버튼), #cheese-spanner-vod-title-history-panel(패널),
 *   data-bcbc-placement 속성으로 시계 삽입 위치 구분.
 * 통신: 공용 시청 기록 스냅샷을 읽기 전용으로 조회한다.
 *   features/liveWatchHistory.js가 채널/라이브 단위로 적재하며, chrome.storage.onChanged를 통해
 *   변경 시 자체 스냅샷·매칭 캐시를 무효화한다.
 * 구조: CLOCK_ID 등 상수/선택자 → 옵션 판정(isClockEnabled 등) → 컨트롤 영역 탐지(findLeftButtonsContainer 등) →
 *   시청 기록 스냅샷 조회 및 매칭 점수화(getWatchHistorySnapshot, scoreHistoryMatch, findHistoryInfo) →
 *   video-detail API 조회 및 공용 분할 VOD 시간축 계산(fetchVideoDetail, CheeseSpanner.vodTimeline) →
 *   시계 DOM 생성/배치(createClockElement, mountClock, updateClockText) →
 *   방제 이력 펼침 UI(syncTitleHistoryExpander, renderTitleHistoryPanel) →
 *   전체 동기화 진입점(syncVodBroadcastClock) → 라우트/DOM 변경 감지(handlePageChange, startDomObserver) →
 *   런타임 설치/해제(installRuntime, teardownRuntime) → 옵션 바인딩(applyOptions).
 */
(() => {
    const CLOCK_ID = "cheese-spanner-vod-broadcast-clock";
    const CHAT_LIST = 'aside#vod-aside [role="log"] > [class*="_list_"]';
    const CHAT_CLOCK_REQUEST = "cheese-spanner:vod-chat-clock-request";
    const CHAT_CLOCK_RESULT = "data-bcbc-chat-clock";
    const BROADCAST_RANGE_ID = "cheese-spanner-vod-broadcast-range";
    const NATIVE_DATE_HIDDEN_ATTR = "data-cheese-spanner-vod-date-hidden";
    const STYLE_ID = "cheese-spanner-vod-broadcast-clock-style";
    const TITLE_HISTORY_WRAP_ID = "cheese-spanner-vod-title-history";
    const TITLE_HISTORY_BUTTON_ID = "cheese-spanner-vod-title-history-toggle";
    const TITLE_HISTORY_PANEL_ID = "cheese-spanner-vod-title-history-panel";
    // 2026-11-04 bundle: the scroll/mid-ad mini player (.chzzk_player.miniplayer) is fixed at z-index 1000, the ad
    // mini layers at 1001, the sidebar at 9999, #header at 10000 and the in-page PiP and modals at 20000. The
    // previous-title panel stays below all of them so it never covers the floating player or the header.
    const TITLE_HISTORY_PANEL_Z_INDEX = 999;
    const VIDEO_DETAIL_API_BASE = "https://api.chzzk.naver.com/service/v2/videos";
    const VOD_TIME_SELECTOR = "div.pzp-vod-time, div.pzp-pc__vod-time, div.pzp-pc-vod-time";
    const BUTTON_ROW_SELECTOR = ".pzp-pc__bottom-buttons";
    const LEFT_BUTTONS_SELECTOR = [
        "div.pzp-pc__bottom-buttons--left",
        "div.pzp-pc-bottom-buttons--left",
        "div[class*='pzp'][class*='bottom-buttons'][class*='left']",
    ].join(", ");
    const RIGHT_BUTTONS_SELECTOR = [
        "div.pzp-pc__bottom-buttons--right",
        "div.pzp-pc-bottom-buttons--right",
        "div[class*='pzp'][class*='bottom-buttons'][class*='right']",
    ].join(", ");
    const BUTTON_SELECTOR = "button, [role='button']";
    const CLIP_BUTTON_TERMS = ["클립", "clip", "scissor", "가위"];
    const VOD_TITLE_SELECTOR = [
        "h1",
        "h2",
        "h3",
        "[class*='video_information_title']",
        "[class*='video-info-title']",
        "[class*='videoInfoTitle']",
        "[class*='VideoInfo_title']",
        "[class*='vod_title']",
    ].join(", ");
    const RELEVANT_DOM_SELECTOR = [
        "video",
        VOD_TIME_SELECTOR,
        LEFT_BUTTONS_SELECTOR,
        RIGHT_BUTTONS_SELECTOR,
        VOD_TITLE_SELECTOR,
        `#${CLOCK_ID}`,
        `#${BROADCAST_RANGE_ID}`,
        `#${TITLE_HISTORY_WRAP_ID}`,
        `#${TITLE_HISTORY_BUTTON_ID}`,
        `#${TITLE_HISTORY_PANEL_ID}`,
    ].join(", ");
    const FETCH_TIMEOUT_MS = 8000;
    const DOM_SYNC_THROTTLE_MS = 120;
    const PAGE_CHANGE_DELAY_MS = 500;
    const CONTROL_AREA_BEFORE_VIDEO_BOTTOM = 150;
    const CONTROL_AREA_AFTER_VIDEO_BOTTOM = 110;
    const CONTROL_AREA_MAX_HEIGHT = 96;
    // PZP leaves 4px between groups, then 8px for each adjacent inline margin.
    const CLOCK_INLINE_SPACING = 20;
    const HISTORY_START_TOLERANCE_MS = 3 * 60 * 60 * 1000;
    const HISTORY_SAME_OPEN_TOLERANCE_MS = 20 * 60 * 1000;
    // Same rule shared/vodTimeline.js uses to confirm split segments of one broadcast: the record's own
    // live open time must match the replay's start, not merely be near it (a restart can follow within minutes).
    const SAME_BROADCAST_OPEN_MS = 60 * 1000;
    const METADATA_RETRY_DELAYS_MS = Object.freeze([5000, 30000, 120000]);
    const MAX_DETAIL_CACHE_ENTRIES = 100;
    const MAX_HISTORY_INFO_CACHE_ENTRIES = 100;

    const {
        addTitleHistory,
        bindFeatureOptions,
        cleanEntryTitle,
        compactSpaces,
        createMutationObserverSync,
        createThrottledDomSync,
        getVisibleArea,
        fetchJson,
        getKstParts,
        getMainVideoElement: getMainVideo,
        getVodVideoNoFromPath,
        injectStyleOnce,
        isSameKstDate: sameKstDate,
        isVisible,
        mutationMatchesSelector,
        normalizeCompact,
        normalizeForMatch,
        displayTitleHistory,
        onReady,
        pad2,
        parseChzzkDate,
        pickVideoStartDateText,
        pickLargestVisible,
        pickString,
        positionAnchoredPanel,
        startPageChangeDetection,
        startStorageChangeListener,
        watchHistoryStorage,
        touchMapEntry,
    } = CheeseSpanner.utils;

    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let attachedVideo = null;
    let clockEl = null;
    let clockTextEl = null;
    let clockAnchorEl = null;
    let clockButtonRow = null;
    let clockResizeObserver = null;
    let broadcastRangeTitleEl = null;
    let hiddenNativeDateEl = null;
    let currentVideoNo = "";
    let currentStartMs = NaN;
    let chatStartMs = NaN;
    let chatClockPending = false;
    let currentOriginalStartMs = NaN;
    let currentSegmentOffsetMs = 0;
    let currentLinkedVideoNos = [];
    let currentStartSource = "";
    let currentHistoryInfo = null;
    let currentVideoDetail = null;
    let titleHistoryExpanded = false;
    let metadataState = "idle";
    let metadataToken = 0;
    let metadataAbortController = null;
    let metadataRetryCount = 0;
    let metadataRetryTimer = 0;
    let historyInfoToken = 0;
    let pageChangeTimer = 0;
    let lastUrl = location.href;
    let domObserver = null;
    let domObserverMode = "";
    let removePageChangeDetection = null;
    let runtimeInstalled = false;
    let pageListenersInstalled = false;
    let removeWatchHistoryResume = null;
    let removeStorageChangeListener = null;
    let startupSyncTimer = 0;
    const detailCache = new Map();
    let historyInfoByEntries = new WeakMap();
    const titleHistoryPanelRenderKeys = new WeakMap();
    const storage = globalThis.chrome?.storage?.local;
    let watchHistorySnapshot = null;
    let watchHistorySnapshotPromise = null;
    let watchHistorySnapshotGeneration = 0;

    const scheduleSync = createThrottledDomSync(syncVodBroadcastClock, DOM_SYNC_THROTTLE_MS, "다시보기 시각");

    function isClockEnabled() {
        return featureOptions.vodBroadcastClockEnabled === true;
    }

    function isTitleHistoryEnabled() {
        return featureOptions.liveWatchHistoryEnabled !== false;
    }

    function isVodFeatureEnabled() {
        return isClockEnabled() || isTitleHistoryEnabled();
    }

    function getVideoNoFromUrl() {
        return getVodVideoNoFromPath();
    }

    function isVodRoute() {
        return Boolean(getVideoNoFromUrl());
    }

    function isVideoUsable(video) {
        return video instanceof HTMLVideoElement && video.isConnected && getVisibleArea(video) > 0;
    }

    function isInLikelyVideoControlArea(el, video) {
        if (!(el instanceof HTMLElement) || !(video instanceof HTMLVideoElement)) return false;
        if (typeof isVisible === "function" && !isVisible(video)) return false;

        const elRect = el.getBoundingClientRect();
        const videoRect = video.getBoundingClientRect();
        if (elRect.width <= 0 || elRect.height <= 0) return false;

        const centerX = elRect.left + elRect.width / 2;
        const centerY = elRect.top + elRect.height / 2;
        const horizontallyInsideVideo = centerX >= videoRect.left - 36 && centerX <= videoRect.right + 36;
        const nearVideoBottom =
            centerY >= videoRect.bottom - CONTROL_AREA_BEFORE_VIDEO_BOTTOM &&
            centerY <= videoRect.bottom + CONTROL_AREA_AFTER_VIDEO_BOTTOM;

        return horizontallyInsideVideo && nearVideoBottom && elRect.height <= CONTROL_AREA_MAX_HEIGHT;
    }

    function findLeftButtonsContainer(video) {
        const candidates = [];
        for (const el of document.querySelectorAll(LEFT_BUTTONS_SELECTOR)) {
            if (!(el instanceof HTMLElement) || el.closest("[data-bcvm]") || getVisibleArea(el) <= 0) continue;
            if (video instanceof HTMLVideoElement && !isInLikelyVideoControlArea(el, video)) continue;

            const rect = el.getBoundingClientRect();
            candidates.push({ el, width: rect.width, left: rect.left });
        }

        if (!candidates.length) return null;
        candidates.sort((a, b) => a.left - b.left || a.width - b.width);
        return candidates[0].el;
    }

    function findRightButtonsContainer(video) {
        const candidates = [];
        for (const el of document.querySelectorAll(RIGHT_BUTTONS_SELECTOR)) {
            if (!(el instanceof HTMLElement) || el.closest("[data-bcvm]") || getVisibleArea(el) <= 0) continue;
            if (video instanceof HTMLVideoElement && !isInLikelyVideoControlArea(el, video)) continue;

            const rect = el.getBoundingClientRect();
            candidates.push({ el, width: rect.width, left: rect.left });
        }

        if (!candidates.length) return null;
        candidates.sort((a, b) => a.left - b.left || b.width - a.width);
        return candidates[0].el;
    }

    function containsAnyTerm(value, terms) {
        const text = normalizeCompact(value);
        return terms.some((term) => text.includes(normalizeCompact(term)));
    }

    function getHistoryEntries(raw, detail) {
        const source = raw && typeof raw === "object" ? raw : {};
        const rawEntries = Array.isArray(source.entries)
            ? source.entries
            : source.entries && typeof source.entries === "object"
              ? Object.values(source.entries)
              : [];

        const liveId = getVideoDetailLiveId(detail);
        return rawEntries
            .filter((row) => {
                if (!row || typeof row !== "object") return false;
                const rowLiveId = pickString(row.liveId);
                if (liveId && rowLiveId && liveId !== rowLiveId) return false;
                return getHistoryChannelMatch(row, detail) !== "different";
            })
            .map((row) => {
                const channelName = pickString(row.channelName);
                const entry = {
                    id: pickString(row.id),
                    channelId: pickString(row.channelId),
                    liveId: pickString(row.liveId),
                    replayVideoNo: pickString(row.replayVideoNo, row.videoNo, row.videoId),
                    title: cleanEntryTitle(pickString(row.title), channelName),
                    channelName,
                    liveOpenDate: pickString(row.liveOpenDate),
                    firstWatchedAt: Number(row.firstWatchedAt) || 0,
                    lastWatchedAt: Number(row.lastWatchedAt) || 0,
                    titleHistory: [],
                };
                addTitleHistory(entry, entry.title, entry.firstWatchedAt || entry.lastWatchedAt);
                entry.titleHistory = displayTitleHistory(row.titleHistory, entry.titleHistory, channelName);
                return entry;
            })
            .filter((entry) => entry.id && entry.titleHistory.length);
    }

    function getWatchHistorySnapshot(detail) {
        if (CheeseSpanner.vodDetailStore?.getWatchHistorySnapshot) {
            return CheeseSpanner.vodDetailStore.getWatchHistorySnapshot(getVideoDetailChannelId(detail));
        }
        if (!storage) return Promise.resolve(null);
        if (watchHistorySnapshot) return Promise.resolve(watchHistorySnapshot);
        if (watchHistorySnapshotPromise) return watchHistorySnapshotPromise;

        const generation = watchHistorySnapshotGeneration;
        const request = watchHistoryStorage
            .read(storage)
            .then((history) => {
                if (generation !== watchHistorySnapshotGeneration) return null;
                watchHistorySnapshot = history || null;
                return watchHistorySnapshot;
            })
            .finally(() => {
                if (watchHistorySnapshotPromise === request) watchHistorySnapshotPromise = null;
            });

        watchHistorySnapshotPromise = request;
        return request;
    }

    function invalidateWatchHistorySnapshot(changes) {
        if (changes) CheeseSpanner.vodDetailStore?.invalidateWatchHistorySnapshot?.(changes);
        watchHistorySnapshotGeneration += 1;
        watchHistorySnapshot = watchHistoryStorage.update(watchHistorySnapshot, changes);
        watchHistorySnapshotPromise = null;
        historyInfoToken += 1;
        if (isVodRoute() && currentVideoNo && metadataState !== "loading") {
            // Another tab writes this key every few seconds; keep the shown rows until the re-read settles
            // so an unrelated write does not collapse the open panel or drop the button's focus.
            loadHistoryInfo(currentVideoNo, currentVideoDetail, metadataToken, { keepCurrent: true });
            scheduleSync();
            return;
        }
        currentHistoryInfo = null;
        if (isVodRoute()) scheduleSync();
    }

    function clearWatchHistorySnapshotCache() {
        watchHistorySnapshotGeneration += 1;
        watchHistorySnapshot = null;
        watchHistorySnapshotPromise = null;
        historyInfoByEntries = new WeakMap();
        historyInfoToken += 1;
        currentHistoryInfo = null;
    }

    function getVideoDetailLiveId(detail) {
        return pickString(detail?.liveId, detail?.liveNo, detail?.live?.liveId, detail?.live?.liveNo);
    }

    function getVideoDetailChannelId(detail) {
        return pickString(
            detail?.channelId,
            detail?.channel?.channelId,
            detail?.channel?.id,
            detail?.channel?.channelNo
        );
    }

    function getVideoDetailChannelName(detail) {
        return pickString(detail?.channelName, detail?.channel?.channelName, detail?.channel?.name);
    }

    function getVideoDetailTitle(detail) {
        return cleanEntryTitle(
            pickString(detail?.videoTitle, detail?.title, detail?.liveTitle),
            getVideoDetailChannelName(detail)
        );
    }

    function getHistoryChannelMatch(entry, detail) {
        const entryChannelId = pickString(entry?.channelId);
        const detailChannelId = getVideoDetailChannelId(detail);
        if (entryChannelId && detailChannelId) {
            return watchHistoryStorage.channelKey(entryChannelId) === watchHistoryStorage.channelKey(detailChannelId)
                ? "same"
                : "different";
        }

        const entryChannelName = normalizeForMatch(entry?.channelName);
        const detailChannelName = normalizeForMatch(getVideoDetailChannelName(detail));
        if (entryChannelName && detailChannelName) {
            return entryChannelName === detailChannelName ? "same" : "different";
        }

        return "unknown";
    }

    function getVideoDurationSeconds(detail) {
        const duration = Number(detail?.duration);
        return Number.isFinite(duration) && duration > 0 ? duration : NaN;
    }

    function getEntryStartMs(entry) {
        const openMs = parseChzzkDate(entry?.liveOpenDate)?.getTime();
        if (Number.isFinite(openMs)) return openMs;
        const first = Number(entry?.firstWatchedAt) || 0;
        if (first > 0) return first;
        const last = Number(entry?.lastWatchedAt) || 0;
        return last > 0 ? last : NaN;
    }

    function getVideoEndMsFromDetail(detail) {
        const startMs = getStartMsFromDetail(detail);
        const duration = getVideoDurationSeconds(detail);
        if (Number.isFinite(startMs) && Number.isFinite(duration)) return startMs + duration * 1000;

        const publishMs = parseChzzkDate(detail?.publishDate)?.getTime();
        return Number.isFinite(publishMs) ? publishMs : NaN;
    }

    function entryOverlapsVideoWindow(entry, detail, segmentStartMs = NaN) {
        const videoStartMs = getStartMsFromDetail(detail);
        const duration = getVideoDurationSeconds(detail);
        // A later split segment ends one segment after its own start; the broadcast still began at videoStartMs.
        const videoEndMs =
            Number.isFinite(segmentStartMs) && Number.isFinite(duration)
                ? segmentStartMs + duration * 1000
                : getVideoEndMsFromDetail(detail);
        if (!Number.isFinite(videoStartMs) || !Number.isFinite(videoEndMs)) return false;

        const entryStartMs = Number(entry?.firstWatchedAt) || getEntryStartMs(entry);
        const entryEndMs = Number(entry?.lastWatchedAt) || entryStartMs;
        if (!Number.isFinite(entryStartMs) || !Number.isFinite(entryEndMs)) return false;

        // The detail's start is the broadcast's own open time, and a record can only have watched it while it was
        // live. Any grace would let a record that ended seconds before a quick restart count as watching it, so
        // only a real overlap is evidence.
        return entryEndMs > videoStartMs && entryStartMs < videoEndMs;
    }

    function scoreHistoryMatch(entry, videoNo, detail, { linkedVideoNos = [], segmentStartMs = NaN } = {}) {
        let score = 0;

        const channelMatch = getHistoryChannelMatch(entry, detail);
        if (channelMatch === "different") return Number.NEGATIVE_INFINITY;

        const liveId = getVideoDetailLiveId(detail);
        if (entry.liveId && liveId && entry.liveId !== liveId) return Number.NEGATIVE_INFINITY;

        const sameChannel = channelMatch === "same";
        const startMs = getStartMsFromDetail(detail);
        const entryOpenMs = parseChzzkDate(entry?.liveOpenDate)?.getTime();
        const hasEntryOpen = Number.isFinite(entryOpenMs) && Number.isFinite(startMs);
        const sameOpen = sameChannel && hasEntryOpen && Math.abs(entryOpenMs - startMs) <= SAME_BROADCAST_OPEN_MS;

        // An older split segment of this broadcast, confirmed through the replay's own segment links.
        const replayLinkedSegment = Boolean(entry.replayVideoNo && linkedVideoNos.includes(entry.replayVideoNo));
        const replayVideoNoMatches = Boolean(
            entry.replayVideoNo && (entry.replayVideoNo === videoNo || replayLinkedSegment)
        );
        // A record linked to another replay is another broadcast unless it opened at this broadcast's start.
        if (entry.replayVideoNo && !replayVideoNoMatches && !sameOpen) return Number.NEGATIVE_INFINITY;
        if (replayVideoNoMatches) score += 1000;

        const liveIdMatches = Boolean(entry.liveId && liveId && entry.liveId === liveId);
        if (liveIdMatches) score += 650;

        const hasIdentityMatch = replayVideoNoMatches || liveIdMatches;
        // Replay details carry no liveId, so a same-channel record recorded with another live open time
        // belongs to a different broadcast even when it ended just before this one started.
        if (!hasIdentityMatch && hasEntryOpen && Math.abs(entryOpenMs - startMs) > HISTORY_SAME_OPEN_TOLERANCE_MS) {
            return Number.NEGATIVE_INFINITY;
        }

        const overlapsVideo = sameChannel && entryOverlapsVideoWindow(entry, detail, segmentStartMs);
        // The same channel, a nearby start or a shared title is not this broadcast without one of these.
        if (!hasIdentityMatch && !sameOpen && !overlapsVideo) return Number.NEGATIVE_INFINITY;
        if (sameChannel) {
            score += 80;
            if (overlapsVideo) score += 360;
        }

        if (sameOpen) score += 300;
        else {
            const entryStartMs = getEntryStartMs(entry);
            const diff = Math.abs(startMs - entryStartMs);
            // A loosely close start alone is no evidence; it only adds weight to identity or watch overlap.
            if (Number.isFinite(diff) && diff <= HISTORY_START_TOLERANCE_MS) score += 120;
        }

        const videoTitleNorm = normalizeForMatch(getVideoDetailTitle(detail));
        if (videoTitleNorm) {
            let titleScore = 0;
            for (const row of entry.titleHistory) {
                const titleNorm = normalizeForMatch(row.title);
                if (!titleNorm) continue;
                if (titleNorm === videoTitleNorm) titleScore = Math.max(titleScore, 120);
                else if (titleNorm.includes(videoTitleNorm) || videoTitleNorm.includes(titleNorm)) {
                    titleScore = Math.max(titleScore, 60);
                }
            }
            score += titleScore;
        }

        return score;
    }

    function findHistoryInfo(videoNo, detail, entries, context = {}) {
        let best = null;

        for (const entry of entries) {
            const score = scoreHistoryMatch(entry, videoNo, detail, context);
            if (!best || score > best.score) best = { entry, score };
        }

        if (!best || best.score < 180) return null;
        const replayTitle = getVideoDetailTitle(detail);
        const channelName = best.entry.channelName || getVideoDetailChannelName(detail);
        return {
            entryId: best.entry.id,
            replayTitle,
            titleRows: getPreviousTitleRows(best.entry.titleHistory, replayTitle, channelName),
        };
    }

    function loadHistoryInfo(videoNo, detail, token, { keepCurrent = false } = {}) {
        const historyToken = ++historyInfoToken;
        if (!keepCurrent) currentHistoryInfo = null;
        if (!storage || !videoNo) {
            currentHistoryInfo = null;
            scheduleSync();
            return;
        }

        // Split links and the segment start come from the same metadata load as detail.
        const context = { linkedVideoNos: currentLinkedVideoNos, segmentStartMs: currentStartMs };
        const cacheKey = JSON.stringify([
            videoNo,
            getVideoDetailChannelId(detail),
            getVideoDetailChannelName(detail),
            getVideoDetailTitle(detail),
            getVideoDetailLiveId(detail),
            pickStartDateText(detail),
            context.linkedVideoNos,
            context.segmentStartMs,
        ]);
        getWatchHistorySnapshot(detail)
            .then((historySnapshot) => {
                if (metadataToken !== token || historyInfoToken !== historyToken || currentVideoNo !== videoNo) {
                    return;
                }
                // 다른 채널의 통지에서는 같은 행 묶음을 재사용한다. 삭제나 수정이
                // 있으면 새 묶음을 받으므로 예전 방송의 제목을 다시 표시하지 않는다.
                const rows = historySnapshot?.entries;
                if (!rows || typeof rows !== "object") {
                    currentHistoryInfo = null;
                    scheduleSync();
                    return;
                }
                let byVideo = historyInfoByEntries.get(rows);
                if (!byVideo) {
                    byVideo = new Map();
                    historyInfoByEntries.set(rows, byVideo);
                }
                const info = byVideo.has(cacheKey)
                    ? byVideo.get(cacheKey)
                    : findHistoryInfo(videoNo, detail, getHistoryEntries(historySnapshot, detail), context);
                currentHistoryInfo = touchMapEntry(byVideo, cacheKey, info, MAX_HISTORY_INFO_CACHE_ENTRIES);
                scheduleSync();
            })
            .catch(() => {
                // 새 영상은 진입 때 초기화한다. 같은 영상에서 조회가 실패하면 표시 중인 방제를 유지한다.
            });
    }

    function getCandidateText(el) {
        return [el?.getAttribute?.("aria-label"), el?.getAttribute?.("title"), el?.textContent].join(" ");
    }

    function getDirectChildUnder(host, target) {
        if (!(host instanceof HTMLElement) || !(target instanceof HTMLElement) || !host.contains(target)) return null;

        let node = target;
        while (node.parentElement && node.parentElement !== host) {
            node = node.parentElement;
        }
        return node.parentElement === host ? node : null;
    }

    function findRightClockReference(container) {
        if (!(container instanceof HTMLElement)) return null;

        const controls = Array.from(container.querySelectorAll(BUTTON_SELECTOR))
            .filter((el) => el instanceof HTMLElement && getVisibleArea(el) > 0)
            .map((el) => ({
                el,
                directChild: getDirectChildUnder(container, el),
                left: el.getBoundingClientRect().left,
                isClip: containsAnyTerm(getCandidateText(el), CLIP_BUTTON_TERMS),
            }))
            .filter((item) => item.directChild instanceof HTMLElement);

        if (controls.length) {
            controls.sort((a, b) => {
                if (a.isClip !== b.isClip) return a.isClip ? -1 : 1;
                return a.left - b.left;
            });
            return controls[0].directChild;
        }

        const children = Array.from(container.children || []).filter(
            (child) => child instanceof HTMLElement && child.id !== CLOCK_ID && getVisibleArea(child) > 0
        );
        children.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        return children[0] || null;
    }

    function findVodTimeElement() {
        return pickLargestVisible(
            [...document.querySelectorAll(VOD_TIME_SELECTOR)].filter((el) => !el.closest("[data-bcvm]"))
        );
    }

    function findClockAnchor(video) {
        return findRightButtonsContainer(video) || findLeftButtonsContainer(video) || findVodTimeElement();
    }

    function injectClockStyleOnce() {
        // The clock pill sits on the video controls: fixed overlay colors and the copied native control font.
        // The previous-title toggle and panel use shared/uiTheme.js (--bct-*), which follows CHZZK's root theme.
        CheeseSpanner.utils.ensureUiTheme?.();
        injectStyleOnce(
            STYLE_ID,
            `
#${CLOCK_ID}{
  display:inline-flex;
  align-items:center;
  gap:4px;
  height:24px;
  min-width:0;
  margin-left:8px;
  margin-right:0;
  padding:0 8px;
  color:#fff;
  background:rgba(0,0,0,0.38);
  border:1px solid rgba(255,255,255,0.2);
  border-radius:9999px;
  font-family:inherit;
  font-size:14px;
  font-weight:700;
  line-height:20px;
  letter-spacing:0;
  white-space:nowrap;
  pointer-events:none;
  user-select:none;
  font-variant-numeric:tabular-nums;
  flex:0 0 auto;
  align-self:center;
  order:9998;
  box-sizing:border-box;
  text-shadow:0 1px 2px rgba(0,0,0,0.45);
}
.pzp-pc #${CLOCK_ID}{
  opacity:0;
}
.pzp-pc.pzp-pc--controls #${CLOCK_ID}{
  opacity:1;
}
#${CLOCK_ID}[data-bcbc-placement="right-controls"]{
  margin-left:0;
  margin-right:8px;
  order:0;
}
#${CLOCK_ID}[data-bcbc-placement="left-controls"]{
  margin-left:8px;
  margin-right:0;
}
#${CLOCK_ID}[data-bcbc-placement="time-inline"]{
  margin-left:8px;
  margin-right:0;
}
#${CLOCK_ID}[data-bcbc-above-controls]{
  position:absolute;
  right:0;
  bottom:calc(100% + 24px + var(--bcvc-chapter-height, 0px) + var(--bcvc-chapter-rail-gap, 0px));
  margin:0;
}
#${CLOCK_ID} .bcbc-label{
  opacity:0.7;
  font-weight:600;
}
#${CLOCK_ID} .bcbc-time{
  min-width:0;
}
#${BROADCAST_RANGE_ID} .bcbc-correction{
  margin-left:4px;
}
#${BROADCAST_RANGE_ID}{
  display:block;
  flex:0 0 auto;
  margin:0;
  color:var(--bct-text-body);
  font-family:inherit;
  font-size:13px;
  font-weight:600;
  line-height:16px;
  letter-spacing:-0.3px;
  white-space:nowrap;
  font-variant-numeric:tabular-nums;
}
#${BROADCAST_RANGE_ID}[data-bcbc-placement="below-title"]{
  margin:6px 0;
}
[${NATIVE_DATE_HIDDEN_ATTR}]{
  display:none !important;
}
#${BROADCAST_RANGE_ID}[data-bcbc-separator],
#${BROADCAST_RANGE_ID}[data-bcbc-placement="native-date"] + [class*="_count_"]{
  position:relative;
  padding-left:8px;
}
/* The native "._count_ + ._count_" dot no longer reaches a badge that follows the range. */
#${BROADCAST_RANGE_ID}[data-bcbc-separator]::before,
#${BROADCAST_RANGE_ID}[data-bcbc-placement="native-date"] + [class*="_count_"]::before{
  content:"";
  position:absolute;
  top:7px;
  left:0;
  width:2px;
  height:2px;
  border-radius:50%;
  background-color:var(--bct-text-dim);
}
#${TITLE_HISTORY_WRAP_ID}{
  position:relative;
  display:inline-flex;
  align-items:center;
  flex:0 0 auto;
  align-self:center;
  width:24px;
  height:24px;
  margin-left:8px;
  vertical-align:middle;
  line-height:1;
  z-index:20;
}
#${TITLE_HISTORY_BUTTON_ID}{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  width:24px;
  height:24px;
  min-width:24px;
  margin:0;
  padding:0;
  border:1px solid var(--bct-border-alpha);
  border-radius:var(--bct-radius-full);
  color:var(--bct-text);
  background:var(--bct-surface-weak);
  font-family:inherit;
  font-size:0;
  font-weight:800;
  line-height:1;
  letter-spacing:0;
  vertical-align:middle;
  white-space:nowrap;
  cursor:pointer;
}
#${TITLE_HISTORY_BUTTON_ID} .bcbc-title-history-chevron{
  display:block;
  width:7px;
  height:7px;
  margin-top:-3px;
  border-right:2px solid currentColor;
  border-bottom:2px solid currentColor;
  transform:rotate(45deg);
  transition:transform 120ms ease, margin-top 120ms ease;
}
#${TITLE_HISTORY_BUTTON_ID}:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:2px;
}
#${TITLE_HISTORY_BUTTON_ID}:hover{
  background-image:linear-gradient(var(--bct-hover),var(--bct-hover));
}
#${TITLE_HISTORY_BUTTON_ID}[aria-expanded="true"]{
  color:var(--bct-brand-text);
  background-color:var(--bct-brand-weak);
  border-color:var(--bct-brand-border);
}
#${TITLE_HISTORY_BUTTON_ID}[aria-expanded="true"] .bcbc-title-history-chevron{
  margin-top:3px;
  transform:rotate(225deg);
}
#${TITLE_HISTORY_PANEL_ID}{
  position:fixed;
  left:var(--bcbc-title-history-left, 12px);
  top:var(--bcbc-title-history-top, 12px);
  z-index:${TITLE_HISTORY_PANEL_Z_INDEX};
  display:grid;
  gap:0;
  width:max-content;
  max-width:min(760px, calc(100vw - 24px));
  max-height:min(360px, calc(100vh - 24px));
  overflow:auto;
  margin:0;
  padding:6px 8px;
  border:1px solid var(--bct-border);
  border-radius:var(--bct-radius-lg);
  color:var(--bct-text);
  background:var(--bct-surface);
  box-shadow:var(--bct-shadow);
  font-family:var(--bct-font);
  box-sizing:border-box;
}
#${TITLE_HISTORY_PANEL_ID}[hidden]{
  display:none!important;
}
#${TITLE_HISTORY_PANEL_ID} .bcbc-title-history-row{
  display:grid;
  grid-template-columns:max-content max-content;
  gap:12px;
  align-items:center;
  min-width:0;
  padding:5px 0;
  border-top:1px solid var(--bct-border-weaker);
}
#${TITLE_HISTORY_PANEL_ID} .bcbc-title-history-row:first-of-type{
  border-top:0;
  padding-top:0;
}
#${TITLE_HISTORY_PANEL_ID} .bcbc-title-history-time,
#${TITLE_HISTORY_PANEL_ID} .bcbc-title-history-title{
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
#${TITLE_HISTORY_PANEL_ID} .bcbc-title-history-time{
  color:var(--bct-text-muted);
  font-size:12px;
  font-weight:600;
}
#${TITLE_HISTORY_PANEL_ID} .bcbc-title-history-title{
  display:block;
  max-width:min(560px, calc(100vw - 190px));
  color:var(--bct-text);
  font-size:13px;
  font-weight:700;
}
@media (max-width: 720px){
  #${CLOCK_ID} .bcbc-label{display:none;}
  #${TITLE_HISTORY_PANEL_ID}{
    max-width:calc(100vw - 24px);
  }
  #${TITLE_HISTORY_PANEL_ID} .bcbc-title-history-row{
    grid-template-columns:max-content minmax(0,1fr);
    gap:8px;
  }
  #${TITLE_HISTORY_PANEL_ID} .bcbc-title-history-title{
    max-width:calc(100vw - 130px);
  }
}
`
        );
    }

    function getClockElement() {
        if (clockEl?.isConnected) return clockEl;
        clockEl = document.getElementById(CLOCK_ID);
        clockTextEl = clockEl?.querySelector(".bcbc-time") || null;
        return clockEl;
    }

    function createClockElement() {
        injectClockStyleOnce();

        const el = document.createElement("span");
        el.id = CLOCK_ID;
        el.setAttribute("aria-live", "off");
        el.innerHTML = `<span class="bcbc-label">방송시각</span><span class="bcbc-time"></span>`;

        clockEl = el;
        clockTextEl = el.querySelector(".bcbc-time");
        return el;
    }

    function syncClockTypography(clock, anchorEl) {
        if (!(clock instanceof HTMLElement) || !(anchorEl instanceof HTMLElement)) return;
        const style = getComputedStyle(anchorEl);
        const player = anchorEl.closest(".pzp-pc");
        const time = player?.querySelector(VOD_TIME_SELECTOR);
        clock.style.fontFamily = style.fontFamily;
        clock.style.fontSize = style.fontSize;
        // PZP's controls class owns visibility; sampling a fading button delays and restarts the clock's fade.
        // Match the adjacent VOD time's easing as well as its duration, without copying its layout classes.
        clock.style.opacity = player ? "" : style.opacity;
        clock.style.visibility = player ? "" : style.visibility;
        clock.style.transition = time ? getComputedStyle(time).transition : style.transition;
    }

    function findClockInsertAfter(timeEl) {
        if (!(timeEl instanceof HTMLElement)) return timeEl;

        const next = timeEl.nextElementSibling;
        if (next instanceof HTMLElement && next.id === "cheese-spanner-skip-pill") return next;
        return timeEl;
    }

    function mountClock(clock, anchorEl) {
        if (!(clock instanceof HTMLElement) || !(anchorEl instanceof HTMLElement)) return false;

        clockAnchorEl = anchorEl;

        if (anchorEl.matches?.(RIGHT_BUTTONS_SELECTOR)) {
            const reference = findRightClockReference(anchorEl);
            syncClockTypography(clock, reference || anchorEl);
            clock.setAttribute("data-bcbc-placement", "right-controls");

            if (reference instanceof HTMLElement) {
                if (clock.parentElement !== anchorEl) {
                    if (clock.parentElement) clock.remove();
                    anchorEl.insertBefore(clock, reference);
                } else if (clock.nextElementSibling !== reference) {
                    anchorEl.insertBefore(clock, reference);
                }
                return true;
            }

            if (clock.parentElement !== anchorEl) {
                if (clock.parentElement) clock.remove();
                anchorEl.insertBefore(clock, anchorEl.firstChild);
            }
            return true;
        }

        syncClockTypography(clock, anchorEl);
        if (anchorEl.matches?.(LEFT_BUTTONS_SELECTOR)) {
            clock.setAttribute("data-bcbc-placement", "left-controls");
            if (clock.parentElement !== anchorEl) {
                if (clock.parentElement) clock.remove();
                anchorEl.appendChild(clock);
            }
            return true;
        }

        clock.setAttribute("data-bcbc-placement", "time-inline");
        const insertAfter = findClockInsertAfter(anchorEl);
        if (!insertAfter?.parentElement) return false;
        if (clock.parentElement === insertAfter.parentElement && clock.previousElementSibling === insertAfter)
            return true;

        if (clock.parentElement) clock.remove();
        insertAfter.insertAdjacentElement("afterend", clock);
        return true;
    }

    function removeClock() {
        const clock = getClockElement();
        if (clock) clock.remove();
        if (clock) clock.removeAttribute("data-bcbc-placement");
        clockEl = null;
        clockTextEl = null;
        clockAnchorEl = null;
        observeClockButtonRow(null);
    }

    function observeClockButtonRow(row) {
        if (row === clockButtonRow) return;
        clockResizeObserver?.disconnect();
        clockButtonRow = row;
        if (row && typeof ResizeObserver === "function") {
            clockResizeObserver ??= new ResizeObserver(scheduleSync);
            clockResizeObserver.observe(row);
        }
    }

    function controlRects(group, clock) {
        return Array.from(group.children)
            .filter((child) => child !== clock)
            .map((child) => child.getBoundingClientRect())
            .filter((rect) => rect.width > 0 && rect.height > 0);
    }

    function syncClockClearance(clock, anchorEl) {
        const row = anchorEl.matches(RIGHT_BUTTONS_SELECTOR) ? anchorEl.closest(BUTTON_ROW_SELECTOR) : null;
        const left = row && Array.from(row.children).find((child) => child.matches(LEFT_BUTTONS_SELECTOR));
        if (!left || clock.offsetParent !== row) {
            observeClockButtonRow(null);
            clock.removeAttribute("data-bcbc-above-controls");
            return;
        }
        observeClockButtonRow(row);
        // The left flex group can shrink while its time text and skip button overflow it.
        // Measure the controls themselves and exclude the clock so both placements use the same gap.
        const leftEnd = Math.max(...controlRects(left, clock).map((rect) => rect.right));
        const rightStart = Math.min(...controlRects(anchorEl, clock).map((rect) => rect.left));
        const required = clock.getBoundingClientRect().width + CLOCK_INLINE_SPACING;
        clock.toggleAttribute("data-bcbc-above-controls", rightStart - leftEnd < required);
    }

    function pickStartDateText(detail) {
        return pickVideoStartDateText(detail);
    }

    function getStartMsFromDetail(detail) {
        const startDate = parseChzzkDate(pickStartDateText(detail));
        const startMs = startDate?.getTime();
        return Number.isFinite(startMs) ? startMs : NaN;
    }

    function throwIfMetadataAborted(signal) {
        if (!signal?.aborted) return;
        if (typeof signal.throwIfAborted === "function") signal.throwIfAborted();

        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        throw error;
    }

    function abortMetadataRequest() {
        if (!metadataAbortController) return;
        metadataAbortController.abort();
        metadataAbortController = null;
    }

    async function fetchVideoDetail(videoNo, { signal } = {}) {
        if (CheeseSpanner.vodDetailStore?.fetchVideoDetail) {
            return CheeseSpanner.vodDetailStore.fetchVideoDetail(videoNo, { signal, timeoutMs: FETCH_TIMEOUT_MS });
        }
        throwIfMetadataAborted(signal);
        if (detailCache.has(videoNo)) {
            const cached = detailCache.get(videoNo);
            touchMapEntry(detailCache, videoNo, cached, MAX_DETAIL_CACHE_ENTRIES);
            return cached;
        }

        const json = await fetchJson(`${VIDEO_DETAIL_API_BASE}/${encodeURIComponent(videoNo)}`, {
            monitorFeature: "다시보기 시각",
            headers: { Accept: "application/json" },
            signal,
            timeoutMs: FETCH_TIMEOUT_MS,
        });
        throwIfMetadataAborted(signal);

        const detail = json?.content || null;
        if (detail && typeof detail === "object" && !Array.isArray(detail)) {
            touchMapEntry(detailCache, videoNo, detail, MAX_DETAIL_CACHE_ENTRIES);
        }
        return detail;
    }

    function clearMetadataRetry() {
        if (metadataRetryTimer) clearTimeout(metadataRetryTimer);
        metadataRetryTimer = 0;
        metadataRetryCount = 0;
    }

    function scheduleMetadataRetry(videoNo, token) {
        if (metadataRetryTimer || metadataRetryCount >= METADATA_RETRY_DELAYS_MS.length) return;
        const delayMs = METADATA_RETRY_DELAYS_MS[metadataRetryCount];
        metadataRetryCount += 1;
        metadataRetryTimer = setTimeout(() => {
            metadataRetryTimer = 0;
            // Route changes and option teardown advance the token, so only the same failed request retries.
            if (metadataToken !== token || currentVideoNo !== videoNo || metadataState !== "error") return;
            if (!runtimeInstalled || !isVodFeatureEnabled() || !isVodRoute()) return;
            loadMetadata(videoNo);
        }, delayMs);
    }

    function resetMetadata() {
        clearMetadataRetry();
        abortMetadataRequest();
        currentStartMs = NaN;
        chatStartMs = NaN;
        chatClockPending = false;
        currentOriginalStartMs = NaN;
        currentSegmentOffsetMs = 0;
        currentLinkedVideoNos = [];
        currentStartSource = "";
        currentHistoryInfo = null;
        currentVideoDetail = null;
        titleHistoryExpanded = false;
        metadataState = "idle";
        metadataToken += 1;
        historyInfoToken += 1;
    }

    function loadMetadata(videoNo) {
        abortMetadataRequest();
        const controller = new AbortController();
        metadataAbortController = controller;
        const { signal } = controller;
        const token = ++metadataToken;
        historyInfoToken += 1;
        currentStartMs = NaN;
        chatStartMs = NaN;
        chatClockPending = false;
        currentOriginalStartMs = NaN;
        currentSegmentOffsetMs = 0;
        currentLinkedVideoNos = [];
        currentStartSource = "";
        currentHistoryInfo = null;
        currentVideoDetail = null;
        titleHistoryExpanded = false;
        metadataState = "loading";

        fetchVideoDetail(videoNo, { signal })
            .then(async (detail) => {
                if (metadataToken !== token || currentVideoNo !== videoNo) return;

                currentVideoDetail = detail;
                const startInfo = await CheeseSpanner.vodTimeline.resolveSegmentStartInfo(detail, {
                    fetchDetail: fetchVideoDetail,
                    signal,
                });
                if (metadataToken !== token || currentVideoNo !== videoNo) return;
                if (Number.isFinite(startInfo.segmentStartMs)) {
                    currentStartMs = startInfo.segmentStartMs;
                    currentOriginalStartMs = startInfo.originalStartMs;
                    currentSegmentOffsetMs = startInfo.segmentOffsetMs;
                    currentLinkedVideoNos = Array.isArray(startInfo.linkedVideoNos) ? startInfo.linkedVideoNos : [];
                    currentStartSource = pickStartDateText(detail);
                    metadataState = "ready";
                    chatClockPending = true;
                } else {
                    currentStartMs = NaN;
                    currentOriginalStartMs = NaN;
                    currentSegmentOffsetMs = 0;
                    currentLinkedVideoNos = [];
                    currentStartSource = "";
                    metadataState = "unavailable";
                }
                loadHistoryInfo(videoNo, detail, token);
                scheduleSync();
            })
            .catch(() => {
                if (metadataToken !== token || currentVideoNo !== videoNo) return;
                currentStartMs = NaN;
                currentOriginalStartMs = NaN;
                currentSegmentOffsetMs = 0;
                currentLinkedVideoNos = [];
                currentStartSource = "";
                currentHistoryInfo = null;
                currentVideoDetail = null;
                metadataState = "error";
                loadHistoryInfo(videoNo, null, token);
                // A transient network error or the 8 second timeout must not hide the clock for the whole visit.
                scheduleMetadataRetry(videoNo, token);
                scheduleSync();
            })
            .finally(() => {
                if (metadataAbortController === controller) metadataAbortController = null;
            });
    }

    function ensureRouteMetadata(videoNo) {
        if (currentVideoNo === videoNo) return;
        currentVideoNo = videoNo;
        clockAnchorEl = null;
        clearMetadataRetry();
        removeClock();
        removeBroadcastRange();
        removeTitleHistoryExpander();
        loadMetadata(videoNo);
    }

    function canReadChatClock() {
        return (
            isClockEnabled() &&
            metadataState === "ready" &&
            !Number.isFinite(chatStartMs) &&
            currentVideoDetail?.videoType === "REPLAY" &&
            currentVideoDetail.videoChatEnabled !== false &&
            pickString(currentVideoDetail.videoNo) === currentVideoNo
        );
    }

    function syncChatClock() {
        if (!chatClockPending || !canReadChatClock()) return;
        chatClockPending = false;
        const lists = document.querySelectorAll(CHAT_LIST);
        if (lists.length !== 1) return;
        const list = lists[0];
        const videoNo = currentVideoNo;
        const token = metadataToken;
        const durationMs = getVideoDurationSeconds(currentVideoDetail) * 1000;
        if (!Number.isFinite(durationMs) || list.childElementCount < 4) return;
        list.removeAttribute(CHAT_CLOCK_RESULT);
        try {
            list.dispatchEvent(new Event(CHAT_CLOCK_REQUEST, { bubbles: true }));
            const result = JSON.parse(list.getAttribute(CHAT_CLOCK_RESULT));
            if (
                !result ||
                result.videoNo !== videoNo ||
                metadataToken !== token ||
                currentVideoNo !== videoNo ||
                getVideoNoFromUrl() !== videoNo ||
                !list.isConnected ||
                !list.matches(CHAT_LIST) ||
                !canReadChatClock()
            )
                return;
            const { start, last } = result;
            const published = Number(currentVideoDetail.publishDateAt);
            if (
                !Number.isSafeInteger(start) ||
                !Number.isSafeInteger(last) ||
                last <= 0 ||
                last > durationMs ||
                start < currentOriginalStartMs - SAME_BROADCAST_OPEN_MS ||
                start + last > Date.now() ||
                (published > 0 && start > published)
            )
                return;
            chatStartMs = start;
        } catch (_) {
            // Retain the detail-based clock if no trustworthy sample is available.
        } finally {
            list.removeAttribute(CHAT_CLOCK_RESULT);
        }
    }

    function displayStartMs() {
        return Number.isFinite(chatStartMs) ? chatStartMs : currentStartMs;
    }

    function syncCorrectionLabel(element, corrected) {
        const existing = element.querySelector(".bcbc-correction");
        if (!corrected) {
            existing?.remove();
        } else if (!existing) {
            const label = document.createElement("span");
            label.className = "bcbc-correction";
            label.textContent = "보정됨";
            label.title = `채팅 시각 기준으로 보정됨\n보정 전 시작: ${formatFullKst(currentStartMs)}\n보정 후 시작: ${formatFullKst(chatStartMs)}`;
            element.append(label);
        }
    }

    function formatKstClock(ms, startMs) {
        const parts = getKstParts(ms);
        const timeText = `${pad2(parts.hours)}:${pad2(parts.minutes)}:${pad2(parts.seconds)}`;
        if (sameKstDate(ms, startMs)) return timeText;
        return `${parts.month}/${parts.day} ${timeText}`;
    }

    function formatFullKst(ms) {
        const parts = getKstParts(ms);
        return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hours)}:${pad2(parts.minutes)}:${pad2(parts.seconds)} KST`;
    }

    function formatDuration(seconds) {
        const totalSeconds = Math.max(0, Math.floor(Number(seconds) || 0));
        const s = totalSeconds % 60;
        const m = Math.floor(totalSeconds / 60) % 60;
        const h = Math.floor(totalSeconds / 3600);
        if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
        return `${m}:${pad2(s)}`;
    }

    function formatShortKst(ms) {
        const value = Number(ms) || 0;
        if (value <= 0) return "";
        const parts = getKstParts(value);
        return `${parts.year}.${pad2(parts.month)}.${pad2(parts.day)} ${pad2(parts.hours)}:${pad2(parts.minutes)}`;
    }

    function formatShortKstTime(ms) {
        const value = Number(ms) || 0;
        if (value <= 0) return "";
        const parts = getKstParts(value);
        return `${pad2(parts.hours)}:${pad2(parts.minutes)}`;
    }

    function formatTitleSeenShortRange(row) {
        const first = Number(row.firstSeenAt) || 0;
        const last = Number(row.lastSeenAt) || 0;
        const firstText = formatShortKst(first);
        const lastText = formatShortKst(last);
        if (firstText && lastText && firstText !== lastText) {
            if (sameKstDate(first, last)) return `${firstText}-${formatShortKstTime(last)}`;
            return `${firstText} - ${lastText}`;
        }
        return firstText || lastText || "기록 시각 없음";
    }

    function getPreviousTitleRows(rows, replayTitle, channelName) {
        const currentTitleNorm = normalizeForMatch(replayTitle);
        const byTitle = new Map();
        for (const row of rows) {
            const key = normalizeForMatch(row.title);
            if (!key || key === currentTitleNorm) continue;
            // 접두사는 현재 제목과 비교할 때만 제거한다. 서로 다른 과거 원문과 시각은 유지한다.
            if (currentTitleNorm && normalizeForMatch(cleanEntryTitle(row.title, channelName)) === currentTitleNorm)
                continue;
            const existing = byTitle.get(key);
            if (existing) {
                existing.firstSeenAt = Math.min(existing.firstSeenAt, row.firstSeenAt);
                existing.lastSeenAt = Math.max(existing.lastSeenAt, row.lastSeenAt);
            } else {
                byTitle.set(key, { ...row });
            }
        }
        if (!currentTitleNorm && byTitle.size < 2) return [];
        return Array.from(byTitle.values()).sort(
            (a, b) => a.firstSeenAt - b.firstSeenAt || a.lastSeenAt - b.lastSeenAt
        );
    }

    function getElementTitleText(el) {
        if (!(el instanceof HTMLElement)) return "";
        const owned = `#${TITLE_HISTORY_WRAP_ID}, #${TITLE_HISTORY_BUTTON_ID}, #${TITLE_HISTORY_PANEL_ID}`;
        if (!el.firstElementChild || !el.querySelector(owned)) return compactSpaces(el.textContent || "");
        const clone = el.cloneNode(true);
        for (const node of clone.querySelectorAll(owned)) {
            node.remove();
        }
        // The page heading shows the API title as is, so text such as '- 치지직 대회' must stay for matching.
        return compactSpaces(clone.textContent || "");
    }

    function setAttributeIfChanged(el, name, value) {
        if (!(el instanceof Element)) return;
        const next = String(value);
        if (el.getAttribute(name) !== next) el.setAttribute(name, next);
    }

    function setElementTitleIfChanged(el, value) {
        if (!(el instanceof HTMLElement)) return;
        const next = String(value);
        if (el.title !== next) el.title = next;
    }

    function applyClockTitle(clock, lines) {
        setElementTitleIfChanged(clock, lines.join("\n"));
    }

    function findVodTitleElement(video, title = currentHistoryInfo?.replayTitle) {
        const expectedTitle = compactSpaces(title);
        const expectedNorm = normalizeForMatch(expectedTitle);
        if (!expectedNorm) return null;

        const videoRect = video instanceof HTMLVideoElement ? video.getBoundingClientRect() : null;
        const candidates = [];
        for (const el of document.querySelectorAll(VOD_TITLE_SELECTOR)) {
            if (!(el instanceof HTMLElement) || !el.isConnected || getVisibleArea(el) <= 0) continue;
            if (el.id === TITLE_HISTORY_BUTTON_ID || el.id === TITLE_HISTORY_PANEL_ID) continue;
            if (el.closest?.(`#${TITLE_HISTORY_PANEL_ID}`)) continue;

            const text = getElementTitleText(el);
            const textNorm = normalizeForMatch(text);
            if (!textNorm) continue;
            if (textNorm !== expectedNorm && !textNorm.includes(expectedNorm) && !expectedNorm.includes(textNorm))
                continue;

            const rect = el.getBoundingClientRect();
            const tagName = el.tagName.toUpperCase();
            const className = String(el.className || "").toLowerCase();
            const belowVideo = videoRect ? rect.top >= videoRect.bottom - 24 : true;
            const horizontalDistance = videoRect ? Math.abs(rect.left - videoRect.left) : rect.left;
            let score = 0;
            if (textNorm === expectedNorm) score += 600;
            if (tagName === "H1" || tagName === "H2") score += 160;
            if (className.includes("title") || className.includes("video")) score += 90;
            if (belowVideo) score += 80;
            score -= Math.max(0, horizontalDistance) / 20;
            score -= Math.max(0, rect.top) / 200;
            candidates.push({ el, score });
        }

        candidates.sort((a, b) => b.score - a.score);
        return candidates[0]?.el || null;
    }

    function removeBroadcastRange() {
        document.getElementById(BROADCAST_RANGE_ID)?.remove();
        broadcastRangeTitleEl = null;
        restoreNativeDate();
    }

    function hideNativeDate(el) {
        if (hiddenNativeDateEl !== el) restoreNativeDate();
        hiddenNativeDateEl = el;
        setAttributeIfChanged(el, NATIVE_DATE_HIDDEN_ATTR, "1");
    }

    function restoreNativeDate() {
        // Also clear replaced nodes that are no longer tracked, so a native date is never left hidden.
        for (const el of document.querySelectorAll(`[${NATIVE_DATE_HIDDEN_ATTR}]`)) {
            el.removeAttribute(NATIVE_DATE_HIDDEN_ATTR);
        }
        hiddenNativeDateEl?.removeAttribute(NATIVE_DATE_HIDDEN_ATTR);
        hiddenNativeDateEl = null;
    }

    function syncBroadcastRange(video) {
        if (
            !isClockEnabled() ||
            metadataState !== "ready" ||
            !Number.isFinite(currentStartMs) ||
            pickString(currentVideoDetail?.videoNo) !== currentVideoNo ||
            (currentVideoDetail?.videoType && currentVideoDetail.videoType !== "REPLAY")
        ) {
            removeBroadcastRange();
            return;
        }

        const title = getVideoDetailTitle(currentVideoDetail);
        const expectedTitle = normalizeForMatch(title);
        const matchesTitle = (el) =>
            el instanceof HTMLElement &&
            el.isConnected &&
            Boolean(expectedTitle) &&
            !el.closest("a, aside, #sidebar, [class*='pzp']") &&
            normalizeForMatch(getElementTitleText(el)) === expectedTitle;
        if (!matchesTitle(broadcastRangeTitleEl)) {
            broadcastRangeTitleEl = findVodTitleElement(video, title);
            if (!matchesTitle(broadcastRangeTitleEl)) {
                removeBroadcastRange();
                return;
            }
        }

        let range = document.getElementById(BROADCAST_RANGE_ID);
        if (!range) {
            range = document.createElement("div");
            range.id = BROADCAST_RANGE_ID;
            range.setAttribute("role", "group");
            const start = document.createElement("time");
            start.className = "bcbc-range-start";
            const end = document.createElement("time");
            end.className = "bcbc-range-end";
            range.append(start, " ~ ", end);
        }

        // The observed heading row is followed by a wrapping status row (category, tags, views, date).
        // Join that row as its own group; without it, fall back to a line below the heading.
        const titleRow = broadcastRangeTitleEl.parentElement;
        const container = titleRow.parentElement;
        const isNativeTitleRow = titleRow.matches("[class*='_row_']") && container?.matches("[class*='_container_']");
        const statusRow = isNativeTitleRow
            ? Array.from(container.children).find((el) => el !== titleRow && el.matches("[class*='_status_']"))
            : null;

        const duration = getVideoDurationSeconds(currentVideoDetail);
        const startMs = displayStartMs();
        const corrected = startMs !== currentStartMs;
        syncCorrectionLabel(range, corrected);
        setAttributeIfChanged(
            range,
            "aria-label",
            "다시보기 시작·종료 시각(한국 시간, 영상 길이 기준)" + (corrected ? ", 채팅 시각 기준 보정됨" : "")
        );
        const endMs = startMs + duration * 1000;
        // "10.25(일) 17:56 ~ 23:08", or "10.26(월) 17:59 ~ 10.27(화) 00:02" when the end falls on another day.
        const endValid = Number.isFinite(endMs) && Number.isFinite(new Date(endMs).getTime());
        for (const [kind, ms, text] of [
            ["start", startMs, `${formatRangeDate(startMs, Date.now())} ${formatRangeClock(startMs)}`],
            [
                "end",
                endMs,
                !endValid
                    ? "확인 불가"
                    : sameKstDate(startMs, endMs)
                      ? formatRangeClock(endMs)
                      : `${formatRangeDate(endMs, startMs)} ${formatRangeClock(endMs)}`,
            ],
        ]) {
            const time = range.querySelector(`.bcbc-range-${kind}`);
            if (time.textContent !== text) time.textContent = text;
            if (kind === "start" || endValid) setAttributeIfChanged(time, "datetime", new Date(ms).toISOString());
            else if (time.hasAttribute("datetime")) time.removeAttribute("datetime");
        }

        // The native date (absolute "10.25" or relative "17시간 전", by publish time) is hidden and the
        // dated range takes its place right after it, keeping the native dot separator. Items that follow
        // the date, such as the 19+ badge, keep their order; the group's hover label uses a descendant selector.
        const nativeDateEl = findNativeDateElement(statusRow);
        if (nativeDateEl) {
            hideNativeDate(nativeDateEl);
            setAttributeIfChanged(range, "data-bcbc-placement", "native-date");
            if (nativeDateEl.previousElementSibling?.matches("[class*='_count_']")) {
                setAttributeIfChanged(range, "data-bcbc-separator", "");
            } else if (range.hasAttribute("data-bcbc-separator")) range.removeAttribute("data-bcbc-separator");
            if (range.previousElementSibling !== nativeDateEl) nativeDateEl.insertAdjacentElement("afterend", range);
            return;
        }
        restoreNativeDate();
        if (range.hasAttribute("data-bcbc-separator")) range.removeAttribute("data-bcbc-separator");
        if (statusRow) {
            setAttributeIfChanged(range, "data-bcbc-placement", "status-row");
            if (range.parentElement !== statusRow || range.nextElementSibling) statusRow.appendChild(range);
            return;
        }
        setAttributeIfChanged(range, "data-bcbc-placement", "below-title");
        let anchor = broadcastRangeTitleEl;
        if (isNativeTitleRow) {
            anchor = titleRow;
        } else if (anchor.nextElementSibling?.id === TITLE_HISTORY_WRAP_ID) {
            anchor = anchor.nextElementSibling;
        }
        if (range.parentElement !== anchor.parentElement || range.previousElementSibling !== anchor) {
            anchor.insertAdjacentElement("afterend", range);
        }
    }

    const RANGE_WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

    // "10.25(일)", with the year ("2025.10.25(토)") outside the reference year.
    function formatRangeDate(ms, yearReferenceMs) {
        const parts = getKstParts(ms);
        const yearText = getKstParts(yearReferenceMs).year === parts.year ? "" : `${parts.year}.`;
        return `${yearText}${pad2(parts.month)}.${pad2(parts.day)}(${RANGE_WEEKDAYS[parts.weekday]})`;
    }

    function formatRangeClock(ms) {
        const parts = getKstParts(ms);
        return `${pad2(parts.hours)}:${pad2(parts.minutes)}`;
    }

    // The observed group is "조회수 N회", the date, then optional badges such as the 19+ icon (an svg with a
    // hidden "19" text). The date is the first text-only count after the view count; a lone view count or a
    // badge is never treated as the date.
    function findNativeDateElement(statusRow) {
        const counts = statusRow?.querySelectorAll("[class*='_data_'] > [class*='_count_']") || [];
        return Array.from(counts)
            .slice(1)
            .find((el) => !el.firstElementChild && el.textContent.trim());
    }

    function removeTitleHistoryExpander() {
        document.getElementById(TITLE_HISTORY_WRAP_ID)?.remove();
        document.getElementById(TITLE_HISTORY_BUTTON_ID)?.remove();
        document.getElementById(TITLE_HISTORY_PANEL_ID)?.remove();
    }

    function renderTitleHistoryPanel(panel, rows) {
        const renderKey = JSON.stringify(rows.map((row) => [row.title, row.firstSeenAt, row.lastSeenAt]));
        if (titleHistoryPanelRenderKeys.get(panel) !== renderKey) {
            const fragment = document.createDocumentFragment();

            for (const row of rows) {
                const item = document.createElement("div");
                item.className = "bcbc-title-history-row";

                const time = document.createElement("span");
                time.className = "bcbc-title-history-time";
                time.textContent = formatTitleSeenShortRange(row);

                const title = document.createElement("strong");
                title.className = "bcbc-title-history-title";
                title.textContent = row.title;

                item.append(time, title);
                fragment.appendChild(item);
            }

            panel.replaceChildren(fragment);
            titleHistoryPanelRenderKeys.set(panel, renderKey);
        }

        const shouldHide = !titleHistoryExpanded;
        if (panel.hidden !== shouldHide) panel.hidden = shouldHide;
    }

    function setPanelStyleValue(panel, name, value) {
        if (panel.style.getPropertyValue(name) !== value) {
            panel.style.setProperty(name, value);
        }
    }

    // 2026-11-04 bundle: #header is CHZZK's fixed top bar (60px, z-index 10000). The visible area starts below it.
    function getTitleHistoryVisibleTop() {
        const rect = document.getElementById("header")?.getBoundingClientRect();
        return rect && rect.height > 0 ? Math.max(0, rect.bottom) : 0;
    }

    // 2026-11-04 bundle: aside#sidebar is fixed, z-index 9999, 82px wide (240px expanded), at left:0 or, with the
    // extension's right placement (panelResize.js), at right:0. The panel sits below it, so the visible area ends at
    // the sidebar's inner edge on whichever side it is. The narrow-window overlay sidebar (z-index 20000 with a dim)
    // covers the whole page and needs no avoidance.
    function getTitleHistoryVisibleSpan(viewportWidth) {
        const rect = document.getElementById("sidebar")?.getBoundingClientRect();
        if (!rect || !(rect.width > 0) || rect.right <= 0 || rect.left >= viewportWidth)
            return { left: 0, right: viewportWidth };
        return rect.left + rect.width / 2 < viewportWidth / 2
            ? { left: Math.max(0, rect.right), right: viewportWidth }
            : { left: 0, right: Math.min(viewportWidth, rect.left) };
    }

    // An unmeasured (0x0) anchor keeps the earlier placement; a measured one under the header or outside the
    // viewport means the panel has lost its anchor (2026-11-04: it stayed pinned at top:12px over the header).
    function isTitleHistoryAnchorOutOfView(anchor) {
        const rect = anchor.getBoundingClientRect();
        if (!(rect.width > 0 || rect.height > 0)) return false;
        const viewportWidth = Math.max(document.documentElement.clientWidth || 0, window.innerWidth || 0);
        const viewportHeight = Math.max(document.documentElement.clientHeight || 0, window.innerHeight || 0);
        const span = getTitleHistoryVisibleSpan(viewportWidth);
        return (
            rect.bottom <= getTitleHistoryVisibleTop() ||
            rect.top >= viewportHeight ||
            rect.right <= span.left ||
            rect.left >= span.right
        );
    }

    function positionTitleHistoryPanel(anchor, panel) {
        if (!titleHistoryExpanded || !(anchor instanceof HTMLElement) || !(panel instanceof HTMLElement)) return;

        const anchorRect = anchor.getBoundingClientRect();
        const viewportWidth = Math.max(document.documentElement.clientWidth || 0, window.innerWidth || 0);
        const viewportHeight = Math.max(document.documentElement.clientHeight || 0, window.innerHeight || 0);
        const margin = 12;
        const minTop = Math.max(margin, getTitleHistoryVisibleTop() + 6);
        const span = getTitleHistoryVisibleSpan(viewportWidth);
        const minLeft = Math.max(margin, span.left + 6);
        const maxRight = Math.min(viewportWidth - margin, span.right - 6);
        const maxWidth = Math.max(180, Math.min(760, maxRight - minLeft));

        if (panel.style.maxWidth !== `${maxWidth}px`) panel.style.maxWidth = `${maxWidth}px`;

        const { left, top } = positionAnchoredPanel(panel, anchorRect, {
            minLeft,
            maxRight,
            minTop,
            maxBottom: viewportHeight - margin,
            fallbackWidth: maxWidth,
        });

        setPanelStyleValue(panel, "--bcbc-title-history-left", `${Math.round(left)}px`);
        setPanelStyleValue(panel, "--bcbc-title-history-top", `${Math.round(top)}px`);
    }

    function syncTitleHistoryExpander(video) {
        const rows = currentHistoryInfo?.titleRows || [];
        if (!rows.length) {
            titleHistoryExpanded = false;
            removeTitleHistoryExpander();
            return;
        }

        const titleEl = findVodTitleElement(video);
        if (!(titleEl instanceof HTMLElement)) {
            removeTitleHistoryExpander();
            return;
        }

        let wrap = document.getElementById(TITLE_HISTORY_WRAP_ID);
        if (!(wrap instanceof HTMLElement)) {
            wrap?.remove();
            wrap = document.createElement("span");
            wrap.id = TITLE_HISTORY_WRAP_ID;
        }
        if (wrap.parentElement !== titleEl.parentElement || wrap.previousElementSibling !== titleEl) {
            wrap.remove();
            titleEl.insertAdjacentElement("afterend", wrap);
        }

        let button = document.getElementById(TITLE_HISTORY_BUTTON_ID);
        if (!(button instanceof HTMLButtonElement)) {
            button?.remove();
            button = document.createElement("button");
            button.id = TITLE_HISTORY_BUTTON_ID;
            button.type = "button";
            button.addEventListener("keydown", (event) => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) button.click();
            });
            button.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
                titleHistoryExpanded = !titleHistoryExpanded;
                scheduleSync();
            });
        }
        if (!button.querySelector(".bcbc-title-history-chevron")) {
            const chevron = document.createElement("span");
            chevron.className = "bcbc-title-history-chevron";
            chevron.setAttribute("aria-hidden", "true");
            button.replaceChildren(chevron);
        }
        if (button.parentElement !== wrap) {
            button.remove();
            wrap.appendChild(button);
        }

        let panel = document.getElementById(TITLE_HISTORY_PANEL_ID);
        if (!(panel instanceof HTMLElement)) {
            panel = document.createElement("div");
            panel.id = TITLE_HISTORY_PANEL_ID;
        }
        if (panel.parentElement !== document.body) {
            panel.remove();
            document.body.appendChild(panel);
        }

        // Same rule as the live/following previous-title panel: once the toggle scrolls under the header or out of
        // the viewport, the panel closes instead of floating detached over the header or the mini player.
        if (titleHistoryExpanded && isTitleHistoryAnchorOutOfView(wrap)) titleHistoryExpanded = false;

        const titleHistoryLabel = titleHistoryExpanded ? "이전 방제 접기" : `이전 방제 ${rows.length}개 보기`;
        setAttributeIfChanged(button, "aria-controls", TITLE_HISTORY_PANEL_ID);
        setAttributeIfChanged(button, "aria-expanded", titleHistoryExpanded ? "true" : "false");
        setAttributeIfChanged(button, "aria-label", titleHistoryLabel);
        setElementTitleIfChanged(button, titleHistoryLabel);

        renderTitleHistoryPanel(panel, rows);
        positionTitleHistoryPanel(wrap, panel);
    }

    function getBroadcastTimeMs(video) {
        if (!Number.isFinite(currentStartMs)) return NaN;
        const currentTime = Number(video?.currentTime);
        if (!Number.isFinite(currentTime) || currentTime < 0) return NaN;
        return displayStartMs() + Math.floor(currentTime * 1000);
    }

    function updateClockText(clock, video) {
        const broadcastMs = getBroadcastTimeMs(video);
        const startMs = displayStartMs();
        if (!Number.isFinite(broadcastMs)) {
            const text = "--:--:--";
            if (!clockTextEl || !clock.contains(clockTextEl)) {
                clockTextEl = clock.querySelector(".bcbc-time");
            }
            if (clockTextEl && clockTextEl.textContent !== text) clockTextEl.textContent = text;

            const stateText = metadataState === "loading" ? "방송 시작 시간 확인 중…" : "방송 시작 시간 확인 불가.";
            applyClockTitle(clock, [stateText]);
            setAttributeIfChanged(clock, "aria-label", `현재 방송 시각 ${text}`);
            return true;
        }

        const text = formatKstClock(broadcastMs, startMs);
        if (!clockTextEl || !clock.contains(clockTextEl)) {
            clockTextEl = clock.querySelector(".bcbc-time");
        }
        if (clockTextEl && clockTextEl.textContent !== text) clockTextEl.textContent = text;

        const title = [
            `방송 기준 시작: ${formatFullKst(startMs)}`,
            `현재 재생 위치: ${formatDuration(video.currentTime)}`,
            `현재 방송 시각: ${formatFullKst(broadcastMs)}`,
        ];
        if (startMs === currentStartMs && currentSegmentOffsetMs > 0) {
            title.push(`분할 VOD 보정: +${formatDuration(currentSegmentOffsetMs / 1000)}`);

            if (Number.isFinite(currentOriginalStartMs)) {
                title.push(`원본 방송 시작: ${formatFullKst(currentOriginalStartMs)}`);
            }
        }
        if (currentStartSource) title.push(`원본 시작 시간: ${currentStartSource}`);
        applyClockTitle(clock, title);
        setAttributeIfChanged(clock, "aria-label", `현재 방송 시각 ${text}`);
        return true;
    }

    function detachVideoListeners() {
        if (!attachedVideo) return;
        attachedVideo.removeEventListener("timeupdate", scheduleSync, true);
        attachedVideo.removeEventListener("seeked", scheduleSync, true);
        attachedVideo.removeEventListener("loadedmetadata", scheduleSync, true);
        attachedVideo.removeEventListener("durationchange", scheduleSync, true);
        attachedVideo.removeEventListener("play", scheduleSync, true);
        attachedVideo.removeEventListener("pause", scheduleSync, true);
        attachedVideo = null;
    }

    function attachVideoListeners(video) {
        if (attachedVideo === video) return;
        detachVideoListeners();
        if (!(video instanceof HTMLVideoElement)) return;

        attachedVideo = video;
        attachedVideo.addEventListener("timeupdate", scheduleSync, true);
        attachedVideo.addEventListener("seeked", scheduleSync, true);
        attachedVideo.addEventListener("loadedmetadata", scheduleSync, true);
        attachedVideo.addEventListener("durationchange", scheduleSync, true);
        attachedVideo.addEventListener("play", scheduleSync, true);
        attachedVideo.addEventListener("pause", scheduleSync, true);
    }

    function clearRouteState() {
        currentVideoNo = "";
        resetMetadata();
        removeClock();
        removeBroadcastRange();
        removeTitleHistoryExpander();
        detachVideoListeners();
    }

    function syncVodBroadcastClock() {
        if (!isVodFeatureEnabled() || !isVodRoute()) {
            clearRouteState();
            return;
        }

        const videoNo = getVideoNoFromUrl();
        ensureRouteMetadata(videoNo);

        const video = getMainVideo();
        if (isTitleHistoryEnabled()) syncTitleHistoryExpander(video);
        else removeTitleHistoryExpander();
        syncChatClock();
        syncBroadcastRange(video);

        if (!isClockEnabled()) {
            removeClock();
            detachVideoListeners();
            return;
        }

        attachVideoListeners(video);

        if (!isVideoUsable(video)) {
            removeClock();
            return;
        }

        if (!Number.isFinite(currentStartMs)) {
            removeClock();
            return;
        }

        const anchorEl =
            clockAnchorEl?.isConnected && getVisibleArea(clockAnchorEl) > 0 ? clockAnchorEl : findClockAnchor(video);
        if (!(anchorEl instanceof HTMLElement)) {
            removeClock();
            return;
        }

        const clock = getClockElement() || createClockElement();
        if (!mountClock(clock, anchorEl)) {
            removeClock();
            return;
        }

        if (updateClockText(clock, video)) syncClockClearance(clock, anchorEl);
        else removeClock();
    }

    function handlePageChange() {
        if (location.href === lastUrl) return;
        lastUrl = location.href;
        clockAnchorEl = null;
        if (pageChangeTimer) clearTimeout(pageChangeTimer);

        if (!isVodRoute()) {
            clearRouteState();
            refreshDomObserverConfig();
            return;
        }

        const nextVideoNo = getVideoNoFromUrl();
        if (currentVideoNo && nextVideoNo !== currentVideoNo) {
            clearRouteState();
        }

        refreshDomObserverConfig();
        pageChangeTimer = setTimeout(() => {
            pageChangeTimer = 0;
            scheduleSync();
        }, PAGE_CHANGE_DELAY_MS);
    }

    function clearRuntimeTimers() {
        if (pageChangeTimer) {
            clearTimeout(pageChangeTimer);
            pageChangeTimer = 0;
        }
        if (startupSyncTimer) {
            clearTimeout(startupSyncTimer);
            startupSyncTimer = 0;
        }
    }

    function mutationCouldAffectClock(mutation) {
        if (mutationMatchesSelector(mutation, RELEVANT_DOM_SELECTOR)) return true;
        const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        // A status row or native date rendered after the heading changes the range placement and text.
        const infoContainer = broadcastRangeTitleEl?.parentElement?.parentElement;
        if (
            infoContainer?.matches("[class*='_container_']") &&
            infoContainer.contains(target) &&
            !target.closest(`#${BROADCAST_RANGE_ID}`)
        ) {
            return true;
        }
        return (
            target instanceof Element &&
            Boolean(target.closest(`${VOD_TITLE_SELECTOR}, ${LEFT_BUTTONS_SELECTOR}, ${RIGHT_BUTTONS_SELECTOR}`))
        );
    }

    function getDomObserverConfig(mode) {
        if (mode !== "vod") {
            return {
                childList: true,
                subtree: true,
            };
        }

        return {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ["class", "style", "hidden", "aria-hidden"],
        };
    }

    function refreshDomObserverConfig() {
        if (!domObserver || !document.body) return;
        const nextMode = isVodFeatureEnabled() && isVodRoute() ? "vod" : "idle";
        if (domObserverMode === nextMode) return;

        domObserver.disconnect();
        domObserver.observe(document.body, getDomObserverConfig(nextMode));
        domObserverMode = nextMode;
    }

    function startDomObserver() {
        if (domObserver) return;

        domObserver = createMutationObserverSync({
            feature: "다시보기 시각",
            onMutations(mutations) {
                handlePageChange();
                if (!isVodFeatureEnabled() || !isVodRoute()) return;
                // Also handle a late first chat batch while playback is paused. Once confirmed,
                // subsequent chat traffic does not cause any clock reads.
                const chatChanged =
                    canReadChatClock() &&
                    mutations.some(
                        (mutation) =>
                            mutation.type === "childList" &&
                            mutation.addedNodes.length &&
                            (mutation.target.matches?.(CHAT_LIST) || mutationMatchesSelector(mutation, CHAT_LIST))
                    );
                if (chatChanged) chatClockPending = true;
                if (chatChanged || mutations.some(mutationCouldAffectClock)) scheduleSync();
            },
            onBodyReady() {
                refreshDomObserverConfig();
                scheduleSync();
            },
        });

        refreshDomObserverConfig();
    }

    function stopDomObserver() {
        if (domObserver) {
            domObserver.disconnectAll?.();
            domObserver.disconnect();
            domObserver = null;
            domObserverMode = "";
        }
    }

    function handleVisibilityChange() {
        if (!document.hidden) scheduleSync();
    }

    function handleTitleHistoryViewportChange() {
        if (titleHistoryExpanded) scheduleSync();
    }

    function handleViewportResize() {
        if (clockAnchorEl || titleHistoryExpanded) scheduleSync();
    }

    function handleWatchHistoryStorageChange(changes, areaName) {
        if (areaName !== "local" || !watchHistoryStorage.changed(changes)) return;
        invalidateWatchHistorySnapshot(changes);
    }

    function installPageListeners() {
        if (pageListenersInstalled) return;
        pageListenersInstalled = true;
        removeWatchHistoryResume = CheeseSpanner.vodDetailStore?.onWatchHistoryResume?.(() => {
            if (isVodRoute() && currentVideoNo && metadataState !== "loading") invalidateWatchHistorySnapshot();
        });
        document.addEventListener("visibilitychange", handleVisibilityChange, true);
        window.addEventListener("resize", handleViewportResize, true);
        window.addEventListener("scroll", handleTitleHistoryViewportChange, true);
    }

    function uninstallPageListeners() {
        if (!pageListenersInstalled) return;
        pageListenersInstalled = false;
        removeWatchHistoryResume?.();
        removeWatchHistoryResume = null;
        document.removeEventListener("visibilitychange", handleVisibilityChange, true);
        window.removeEventListener("resize", handleViewportResize, true);
        window.removeEventListener("scroll", handleTitleHistoryViewportChange, true);
    }

    function installStorageChangeListener() {
        if (removeStorageChangeListener) return;
        removeStorageChangeListener = startStorageChangeListener(handleWatchHistoryStorageChange, "local");
    }

    function uninstallStorageChangeListener() {
        if (!removeStorageChangeListener) return;
        removeStorageChangeListener();
        removeStorageChangeListener = null;
    }

    function installRuntime() {
        if (runtimeInstalled) return;
        runtimeInstalled = true;
        injectClockStyleOnce();
        if (!removePageChangeDetection) {
            removePageChangeDetection = startPageChangeDetection(handlePageChange);
        }
        startDomObserver();
        installPageListeners();
        installStorageChangeListener();
        scheduleSync();
        if (!startupSyncTimer) {
            startupSyncTimer = setTimeout(() => {
                startupSyncTimer = 0;
                scheduleSync();
            }, 800);
        }
    }

    function teardownRuntime() {
        runtimeInstalled = false;
        clearRuntimeTimers();
        clearRouteState();
        clearWatchHistorySnapshotCache();
        stopDomObserver();
        uninstallPageListeners();
        uninstallStorageChangeListener();
        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }
    }

    function applyOptions(options) {
        if (isClockEnabled() !== (options.vodBroadcastClockEnabled === true)) {
            chatStartMs = NaN;
            chatClockPending = true;
        }
        featureOptions = options;
        if (!isVodFeatureEnabled()) {
            teardownRuntime();
            return;
        }

        installRuntime();
        refreshDomObserverConfig();

        scheduleSync();
    }

    bindFeatureOptions(applyOptions);

    onReady(() => {
        if (isVodFeatureEnabled()) installRuntime();
    });
})();
