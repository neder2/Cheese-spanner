(() => {
    function createRequestCache({ pickArray, createAbortError, defaultTimeoutMs }) {
        function trimMapToSize(map, maxSize) {
            while (map.size > maxSize) {
                const oldestKey = map.keys().next().value;
                if (oldestKey === undefined) break;
                map.delete(oldestKey);
            }
        }

        function touchMapEntry(map, key, value, maxSize) {
            map.delete(key);
            map.set(key, value);
            trimMapToSize(map, maxSize);
            return value;
        }

        function isReusableCacheEntry(entry, ttlMs) {
            if (!entry || entry.controller.signal.aborted) return false;
            if (!entry.settled) return true;
            const age = Date.now() - entry.fetchedAt;
            return age >= 0 && age < ttlMs;
        }

        function fetchCachedRequest(cache, key, request, { signal, maxEntries, ttlMs, timeoutMs }) {
            if (signal?.aborted) return Promise.reject(createAbortError());
            let entry = cache.get(key);
            const reused = isReusableCacheEntry(entry, ttlMs);
            globalThis.CheeseSpanner?.resourceMetrics?.cache(reused, Boolean(entry?.settled));
            if (!reused) {
                entry = { controller: new AbortController(), consumers: 0, settled: false, fetchedAt: 0 };
                const pending = entry;
                pending.promise = Promise.resolve()
                    .then(() => {
                        if (pending.controller.signal.aborted) throw createAbortError();
                        return request(pending.controller.signal);
                    })
                    .then((value) => {
                        pending.settled = true;
                        pending.fetchedAt = Date.now();
                        return value;
                    })
                    .catch((error) => {
                        pending.settled = true;
                        if (cache.get(key) === pending) cache.delete(key);
                        throw error;
                    });
            }
            touchMapEntry(cache, key, entry, maxEntries);
            entry.consumers++;
            return new Promise((resolve, reject) => {
                let finished = false;
                let timer = null;
                const finish = (callback, value) => {
                    if (finished) return;
                    finished = true;
                    if (timer !== null) clearTimeout(timer);
                    signal?.removeEventListener("abort", abort);
                    entry.consumers--;
                    if (!entry.settled && entry.consumers === 0) {
                        if (cache.get(key) === entry) cache.delete(key);
                        entry.controller.abort();
                    }
                    callback(value);
                };
                const abort = () => finish(reject, createAbortError());
                signal?.addEventListener("abort", abort, { once: true });
                // 먼저 참여한 쪽의 시간 초과로 나중에 참여한 쪽의 요청까지 끊지 않는다.
                if (!entry.settled && timeoutMs != null) timer = setTimeout(abort, timeoutMs);
                entry.promise.then(
                    (value) => finish(resolve, value),
                    (error) => finish(reject, error)
                );
            });
        }

        const CHANNEL_VIDEO_PAGE_SIZE = 30;
        const CHANNEL_VIDEO_SHARE_MS = 30_000;
        const MAX_SHARED_VIDEO_PAGES = 120;

        // 한 문서에서 시작한 최신순 전체 목록 두 조회만 연결한다. 월간 집계가 쓰지
        // 않은 검색 페이지는 이 짧은 공유 구간이 끝날 때 함께 해제한다.
        function createChannelVideoPages() {
            let recent = null;
            let expiry = null;

            function clear() {
                if (expiry !== null) clearTimeout(expiry);
                expiry = null;
                if (recent) recent.pages = null;
                recent = null;
            }

            function open(channelId, owner) {
                const now = Date.now();
                if (
                    recent &&
                    recent.channelId === channelId &&
                    recent.owner !== owner &&
                    !recent.joined &&
                    now >= recent.started &&
                    now - recent.started < CHANNEL_VIDEO_SHARE_MS &&
                    (!recent.pages.size || isReusableCacheEntry(recent.pages.get(0), CHANNEL_VIDEO_SHARE_MS))
                ) {
                    recent.joined = true;
                    return recent;
                }
                clear();
                const offered = { channelId, owner, started: now, joined: false, pages: new Map() };
                recent = offered;
                expiry = setTimeout(() => {
                    if (recent === offered) clear();
                }, CHANNEL_VIDEO_SHARE_MS);
                return recent;
            }

            return Object.freeze({ open, clear });
        }

        function fetchChannelVideoPage(
            channelId,
            page,
            {
                request,
                signal,
                shared,
                monitorFeature,
                timeoutMs = defaultTimeoutMs,
                beforeFetch,
                sortType = "LATEST",
                videoType = "",
            }
        ) {
            const load = async (requestSignal, requestTimeoutMs) => {
                if (beforeFetch) await beforeFetch(page, requestSignal);
                const params = new URLSearchParams({
                    sortType,
                    pagingType: "PAGE",
                    page: String(page),
                    size: String(CHANNEL_VIDEO_PAGE_SIZE),
                });
                if (videoType) params.set("videoType", videoType);
                const url = `https://api.chzzk.naver.com/service/v1/channels/${encodeURIComponent(channelId)}/videos?${params}`;
                const json = await request(url, {
                    monitorFeature,
                    headers: { Accept: "application/json" },
                    signal: requestSignal,
                    timeoutMs: requestTimeoutMs,
                });
                const content = json?.content ?? json;
                if (
                    !pickArray(content) ||
                    (json?.code !== undefined && json.code !== 200) ||
                    (Number.isInteger(content.page) && content.page !== page)
                ) {
                    throw new Error("영상 목록 응답 형식 확인 불가");
                }
                return json;
            };
            if (
                !shared?.pages ||
                shared.channelId !== channelId ||
                sortType !== "LATEST" ||
                videoType ||
                page >= MAX_SHARED_VIDEO_PAGES ||
                Date.now() < shared.started ||
                Date.now() - shared.started >= CHANNEL_VIDEO_SHARE_MS
            )
                return load(signal, timeoutMs);
            return fetchCachedRequest(shared.pages, page, (requestSignal) => load(requestSignal, null), {
                signal,
                timeoutMs,
                maxEntries: MAX_SHARED_VIDEO_PAGES,
                ttlMs: CHANNEL_VIDEO_SHARE_MS,
            });
        }
        return {
            touchMapEntry,
            isReusableCacheEntry,
            fetchCachedRequest,
            CHANNEL_VIDEO_PAGE_SIZE,
            createChannelVideoPages,
            fetchChannelVideoPage,
        };
    }
    const modules = (globalThis.CheeseSpannerData ??= {});
    modules.createRequestCache = createRequestCache;
})();
