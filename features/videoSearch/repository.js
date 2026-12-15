/** Owns channel indexes, request generations and comment search scheduling; reports data changes to the view. */
(() => {
    const root = (globalThis.CheeseSpanner = globalThis.CheeseSpanner || {});
    function createRepository({
        fetchJson,
        fetchChzzkCommentPage,
        onLoading: setLoading,
        onIndexStart,
        onIndexProgress,
        onIndexSettled,
        onCommentProgress,
    }) {
        const { isLastPage, pickArray, sleep, normalizeCompact: normalize, parseChzzkCommentPage } = root.utils;
        const {
            extractVideos,
            indexCommentRows,
            uniqueCommentTexts,
            buildCommentNorm,
            hasCommentMatchNorm,
            shouldFetchCommentsForQuery,
        } = root.videoSearchModel;
        let featureOptions = {};
        let currentChannelId = null;
        let currentQuery = "";
        let currentList = { sortType: "LATEST", videoType: "" };
        const API_BASE = "https://api.chzzk.naver.com/service/v1/channels";
        const PAGE_SIZE = 30;
        const COMMENT_PAGE_SIZE = 30;
        const COMMENT_FETCH_CONCURRENCY = 6;
        const INDEX_CACHE_TTL_MS = 5 * 60 * 1000;
        const MAX_INDEX_CACHE_CHANNELS = 8;
        // fetchJson aborts its own request on timeout with the same AbortError a caller's signal produces.
        const REQUEST_TIMEOUT_MESSAGE = "조회 시간 초과";
        const channelIndex = new Map();
        let commentFetchTimes = new WeakMap();
        let activeFetchToken = 0;
        let commentSearchTimer = 0;
        let commentSearchToken = 0;
        let commentSearchRunning = false;
        // Generation whose delay timer fired while an older run was still busy; 0 when none is waiting.
        let commentSearchPendingToken = 0;
        let activeIndexAbortController = null;
        let activeCommentAbortController = null;
        function isFeatureEnabled() {
            return featureOptions.videoSearchEnabled;
        }

        function isCommentSearchEnabled() {
            return isFeatureEnabled() && featureOptions.videoSearchCommentEnabled;
        }

        function getMaxPages() {
            return featureOptions.videoSearchMaxPages;
        }

        function getCommentDelayMs() {
            return featureOptions.videoSearchCommentDelayMs;
        }

        function getCommentMaxPagesPerVideo() {
            return featureOptions.videoSearchCommentMaxPagesPerVideo;
        }

        function abortController(controller) {
            try {
                controller?.abort();
            } catch (_) {
                // Already aborted or unavailable.
            }
        }

        function isFresh(timestamp, now = Date.now()) {
            const age = now - timestamp;
            return timestamp > 0 && age >= 0 && age < INDEX_CACHE_TTL_MS;
        }

        function isCompleteIndexFresh(entry) {
            return entry?.complete && isFresh(entry.completedAt);
        }

        function shouldStartIndexBuild(entry) {
            return (
                !entry || (!isCompleteIndexFresh(entry) && (!entry.loading || entry.loadingToken !== activeFetchToken))
            );
        }

        function indexKey(channelId) {
            return JSON.stringify([channelId, currentList.sortType, currentList.videoType]);
        }

        function touchChannelIndex(key, entry) {
            channelIndex.delete(key);
            channelIndex.set(key, entry);
            while (channelIndex.size > MAX_INDEX_CACHE_CHANNELS) {
                const oldestKey = channelIndex.keys().next().value;
                if (!oldestKey) break;
                channelIndex.delete(oldestKey);
            }
        }

        async function fetchPage(channelId, list, page, signal) {
            const filter = list.videoType ? `&videoType=${list.videoType}` : "";
            const url = `${API_BASE}/${encodeURIComponent(channelId)}/videos?sortType=${list.sortType}&pagingType=PAGE&page=${page}&size=${PAGE_SIZE}${filter}`;
            const json = await fetchJson(url, {
                headers: { Accept: "application/json" },
                signal,
            });
            const content = json?.content ?? json;
            const rows = pickArray(content);
            if (
                !rows ||
                (json?.code != null && json.code !== 200) ||
                (Number.isInteger(content.page) && content.page !== page)
            ) {
                throw new Error("영상 목록 응답 형식 확인 불가");
            }
            // A short page can still have a successor. Without metadata, count rows before filtering unusable titles.
            const lastPage =
                Number.isInteger(content.page) && Number.isInteger(content.totalPages) && content.totalPages >= 0
                    ? page + 1 >= content.totalPages
                    : isLastPage(json, rows, PAGE_SIZE);
            return { rows, lastPage };
        }

        async function fetchCommentPage(videoNo, offset, signal = undefined) {
            return fetchChzzkCommentPage({
                limit: COMMENT_PAGE_SIZE,
                objectId: videoNo,
                offset,
                orderType: "POPULAR",
                signal,
            });
        }

        // 탭과 정렬마다 영상의 순서는 달라도 같은 채널의 같은 영상은 댓글 조회를 공유한다.
        // 원래 조회 시각을 연장하지 않고, 댓글이 닫혔으면 다른 탭에 남아 있는 사본도 비운다.
        function shareComments(from, to) {
            if (!from || !to || from === to || !to.commentActive) return;
            const fetchedAt = commentFetchTimes.get(from);
            if (from.commentActive) {
                if (!fetchedAt || !isFresh(fetchedAt) || fetchedAt <= (commentFetchTimes.get(to) || 0)) return;
                commentFetchTimes.set(to, fetchedAt);
            } else {
                commentFetchTimes.delete(to);
                to.commentActive = false;
            }
            to.commentTexts = from.commentTexts;
            to.commentNorm = from.commentNorm;
            to.commentLimitReached = from.commentLimitReached;
            to.commentFetched = true;
            to.commentError = null;
        }

        function syncCommentCopies(channelId, video) {
            for (const cached of channelIndex.values()) {
                if (cached.channelId === channelId) shareComments(video, cached.byNumber.get(video.videoNo));
            }
        }

        async function hydrateVideoComments(video, token, signal = undefined) {
            if (!isCommentSearchEnabled()) return;
            if (!video || video.commentFetched || video.commentLoading || video.commentActive === false) return;

            video.commentLoading = true;
            const commentIndex = new Map();
            const visitedOffsets = new Set();
            try {
                let offset = 0;
                let limited = false;
                for (let page = 0; page < getCommentMaxPagesPerVideo(); page++) {
                    const content = await fetchCommentPage(video.videoNo, offset, signal);
                    if (token !== commentSearchToken || signal?.aborted) return;
                    const { commentActive, hasMore, nextOffset, paginationError } = parseChzzkCommentPage(content, {
                        offset,
                        pageSize: COMMENT_PAGE_SIZE,
                        visitedOffsets,
                    });
                    visitedOffsets.add(offset);
                    if (!commentActive) {
                        video.commentActive = false;
                        commentIndex.clear();
                        limited = false;
                        break;
                    }
                    indexCommentRows([content?.bestComments, content?.comments?.data], commentIndex);
                    if (paginationError) throw new Error(paginationError);
                    limited = hasMore;
                    if (!hasMore) break;
                    offset = nextOffset;
                }
                video.commentLimitReached = limited;
                video.commentError = null;
                if (video.commentActive) commentFetchTimes.set(video, Date.now());
            } catch (e) {
                // Only the caller's cancellation is silent; an internal timeout is a failure like any other.
                if (token !== commentSearchToken || signal?.aborted) return;
                video.commentError = e?.name === "AbortError" ? REQUEST_TIMEOUT_MESSAGE : e?.message || String(e);
            } finally {
                video.commentLoading = false;
            }
            if (visitedOffsets.size) {
                video.commentTexts = uniqueCommentTexts([...commentIndex.values()]);
                video.commentNorm = buildCommentNorm(video.commentTexts);
            }
            video.commentFetched = true;
            if (!video.commentError) syncCommentCopies(currentChannelId, video);
        }

        async function buildIndex(channelId) {
            const list = currentList;
            const key = indexKey(channelId);
            const existing = channelIndex.get(key);
            if (isCompleteIndexFresh(existing)) {
                touchChannelIndex(key, existing);
                return existing;
            }
            if (existing && existing.loading && existing.loadingToken === activeFetchToken) return existing;

            abortController(activeIndexAbortController);
            activeIndexAbortController = new AbortController();
            const signal = activeIndexAbortController.signal;
            const token = ++activeFetchToken;
            const previousLists = [...channelIndex.values()].filter((entry) => entry.channelId === channelId);
            // Each build restarts at page zero, including retries after a partial fetch.
            const entry = {
                channelId,
                videos: [],
                byNumber: new Map(),
                complete: false,
                completedAt: 0,
                error: null,
                failedAt: 0,
                limitReached: false,
                loading: true,
                loadingToken: token,
            };
            let reachedBoundary = false;
            let failed = false;
            touchChannelIndex(key, entry);

            setLoading(true);
            onIndexStart();
            try {
                for (let page = 0; page < getMaxPages(); page++) {
                    if (token !== activeFetchToken) return entry;
                    let videoPage;
                    try {
                        videoPage = await fetchPage(channelId, list, page, signal);
                    } catch (e) {
                        if (signal.aborted || token !== activeFetchToken) return entry;
                        entry.error = e?.name === "AbortError" ? REQUEST_TIMEOUT_MESSAGE : e?.message || String(e);
                        entry.failedAt = Date.now();
                        failed = true;
                        break;
                    }
                    if (token !== activeFetchToken || !normalize(currentQuery)) return entry;
                    for (const v of extractVideos(videoPage.rows)) {
                        if (list.videoType && v.type !== list.videoType) continue;
                        if (entry.byNumber.has(v.videoNo)) continue;
                        if (!v.commentActive) syncCommentCopies(channelId, v);
                        else
                            for (const cached of previousLists) {
                                const previous = cached.byNumber.get(v.videoNo);
                                if (previous?.commentActive) shareComments(previous, v);
                            }
                        entry.byNumber.set(v.videoNo, v);
                        entry.videos.push(v);
                    }
                    onIndexProgress();
                    if (videoPage.lastPage) {
                        reachedBoundary = true;
                        break;
                    }
                    if (page === getMaxPages() - 1) {
                        // Cached as complete for the TTL, but marked so the view does not present it as the whole channel.
                        reachedBoundary = true;
                        entry.limitReached = true;
                    }
                }
                entry.complete = !failed && reachedBoundary;
                entry.completedAt = entry.complete ? Date.now() : 0;
            } finally {
                if (entry.loadingToken === token) {
                    entry.loading = false;
                    entry.loadingToken = 0;
                }
                if (activeIndexAbortController?.signal === signal) {
                    activeIndexAbortController = null;
                }
                if (token === activeFetchToken) {
                    setLoading(false);
                    onIndexSettled();
                }
            }
            return entry;
        }

        function stopActiveFetch() {
            activeFetchToken++;
            abortController(activeIndexAbortController);
            activeIndexAbortController = null;
            // The stopped build settles later without callbacks; do not leave its entry reading as still loading.
            for (const entry of channelIndex.values()) {
                if (!entry.loading) continue;
                entry.loading = false;
                entry.loadingToken = 0;
            }
            setLoading(false, "index");
            cancelCommentSearch();
        }

        function getEntry() {
            return currentChannelId ? channelIndex.get(indexKey(currentChannelId)) : null;
        }

        function cancelCommentSearch() {
            commentSearchToken++;
            commentSearchPendingToken = 0;
            if (commentSearchTimer) {
                clearTimeout(commentSearchTimer);
                commentSearchTimer = 0;
            }
            abortController(activeCommentAbortController);
            activeCommentAbortController = null;
            setLoading(false, "comments");
        }

        function scheduleCommentSearch() {
            if (!isCommentSearchEnabled()) {
                cancelCommentSearch();
                return;
            }

            const query = normalize(currentQuery);
            if (!query) {
                cancelCommentSearch();
                return;
            }

            // A refreshed index can outlive comments carried over from its predecessor.
            const now = Date.now();
            for (const video of getEntry()?.videos || []) {
                const fetchedAt = commentFetchTimes.get(video);
                if (fetchedAt && !isFresh(fetchedAt, now)) {
                    commentFetchTimes.delete(video);
                    video.commentFetched = false;
                    video.commentLimitReached = false;
                    video.commentTexts = [];
                    video.commentNorm = "";
                }
            }
            if (commentSearchTimer) clearTimeout(commentSearchTimer);
            const token = ++commentSearchToken;
            // A start queued by an older generation is superseded; the new one starts from its own timer.
            commentSearchPendingToken = 0;
            abortController(activeCommentAbortController);
            activeCommentAbortController = null;
            setLoading(false, "comments");
            commentSearchTimer = setTimeout(() => {
                commentSearchTimer = 0;
                startCommentSearch(token);
            }, getCommentDelayMs());
        }

        function startCommentSearch(token) {
            if (commentSearchRunning) {
                commentSearchPendingToken = token;
                return;
            }
            runCommentSearch(token).catch(() => {});
        }

        async function runCommentSearch(token) {
            commentSearchRunning = true;
            abortController(activeCommentAbortController);
            activeCommentAbortController = new AbortController();
            const signal = activeCommentAbortController.signal;
            setLoading(true, "comments");
            const query = normalize(currentQuery);
            const batchSize = featureOptions.videoSearchCommentMaxVideos;
            const workerCount = Math.min(COMMENT_FETCH_CONCURRENCY, batchSize);
            let started = 0;
            let checked = 0;
            let currentEntry = null;
            let nextIndex = 0;
            let indexPoll = null;

            async function searchNextVideos() {
                while (token === commentSearchToken && query && started < batchSize) {
                    const entry = getEntry();
                    if (!entry) return;
                    if (currentEntry !== entry) {
                        currentEntry = entry;
                        nextIndex = 0;
                    }
                    if (nextIndex >= entry.videos.length) {
                        if (!entry.loading) return;
                        indexPoll ??= sleep(250).then(() => {
                            indexPoll = null;
                        });
                        await indexPoll;
                        continue;
                    }

                    const video = entry.videos[nextIndex++];
                    // The shared cursor visits each video once per search, including retries of earlier failures.
                    if (video.commentError) video.commentFetched = false;
                    if (!shouldFetchCommentsForQuery(video, query)) continue;
                    started++;
                    const previouslyMatched = hasCommentMatchNorm(video, query);
                    await hydrateVideoComments(video, token, signal);
                    if (token === commentSearchToken) {
                        onCommentProgress({
                            checked: ++checked,
                            matchesChanged: previouslyMatched || hasCommentMatchNorm(video, query),
                        });
                    }
                }
            }

            try {
                while (token === commentSearchToken && query) {
                    started = 0;
                    await Promise.all(Array.from({ length: workerCount }, searchNextVideos));
                    const entry = getEntry();
                    if (
                        token !== commentSearchToken ||
                        started < batchSize ||
                        !entry ||
                        (entry === currentEntry && !entry.loading && nextIndex >= entry.videos.length)
                    ) {
                        break;
                    }
                    // Yield between batches so pending input or navigation can cancel the next one.
                    await sleep(0);
                }
            } finally {
                if (token === commentSearchToken && normalize(currentQuery)) {
                    onCommentProgress({ force: true, checked });
                }
                if (activeCommentAbortController?.signal === signal) activeCommentAbortController = null;
                commentSearchRunning = false;
                setLoading(false, "comments");
                // Restart only the current generation, and only when its own delay timer already fired while this
                // run was busy. A newer generation that is still waiting for its delay starts from that timer.
                const pendingToken = commentSearchPendingToken;
                commentSearchPendingToken = 0;
                if (
                    pendingToken &&
                    pendingToken === commentSearchToken &&
                    isCommentSearchEnabled() &&
                    normalize(currentQuery)
                ) {
                    startCommentSearch(pendingToken);
                }
            }
        }
        function setContext(channelId, query, options, list = {}) {
            currentChannelId = channelId;
            currentList = {
                sortType: list.sortType === "POPULAR" ? "POPULAR" : "LATEST",
                videoType: ["UPLOAD", "REPLAY"].includes(list.videoType) ? list.videoType : "",
            };
            currentQuery = query;
            featureOptions = { ...options };
        }
        function clearIndex() {
            channelIndex.clear();
            activeFetchToken++;
        }
        function resetComments() {
            // An index rebuild may still hold references to videos from before this reset.
            commentFetchTimes = new WeakMap();
            for (const entry of channelIndex.values()) {
                for (const video of entry.videos || []) {
                    video.commentTexts = [];
                    video.commentNorm = "";
                    video.commentFetched = video.commentActive === false;
                    video.commentLimitReached = false;
                    video.commentLoading = false;
                    video.commentError = null;
                }
            }
        }
        return Object.freeze({
            setContext,
            buildIndex,
            shouldStartIndexBuild,
            getIndex: (channelId) => channelIndex.get(indexKey(channelId)),
            clearIndex,
            resetComments,
            stopActiveFetch,
            cancelCommentSearch,
            scheduleCommentSearch,
        });
    }
    root.videoSearchRepository = Object.freeze({ createRepository });
})();
