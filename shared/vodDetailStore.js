/**
 * shared/vodDetailStore.js — VOD 상세 API(/service/v2/videos/{videoNo})와 로컬 시청 기록 스냅샷의
 *   isolated world 공용 캐시.
 *
 * 실행 컨텍스트: isolated world 콘텐츠 스크립트 전용. content.js와 shared/vodTimeline.js 뒤에 로드되며
 *   features/vodBroadcastClock.js와 features/vodLiveResume.js가 같은 VOD 상세 요청과 시청 기록 읽기를
 *   중복 실행하지 않도록 공유한다.
 * 소비자가 각자 AbortSignal을 넘길 수 있고, 마지막 소비자가 취소될 때만 진행 중 요청을 중단한다.
 */
(() => {
    "use strict";

    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    if (root.vodDetailStore) return;

    const VIDEO_DETAIL_API_BASE = "https://api.chzzk.naver.com/service/v2/videos";
    const FETCH_TIMEOUT_MS = 8000;
    const MAX_DETAIL_CACHE_ENTRIES = 100;

    const { fetchJson, startStorageChangeListener, watchHistoryStorage, touchMapEntry } = root.utils || {};

    const detailCache = new Map();
    const inFlightDetails = new Map();
    let watchHistorySnapshot = null;
    let watchHistoryPromise = null;
    let watchHistoryGeneration = 0;
    let watchHistoryChannel = "";
    let pendingRevision = 0;
    let storageListenerInstalled = false;
    const resumeListeners = new Set();
    let removeResumeListener = null;

    function createAbortError() {
        try {
            return new DOMException("The operation was aborted.", "AbortError");
        } catch (_) {
            const error = new Error("The operation was aborted.");
            error.name = "AbortError";
            return error;
        }
    }

    function throwIfAborted(signal) {
        if (!signal?.aborted) return;
        if (typeof signal.throwIfAborted === "function") signal.throwIfAborted();
        throw createAbortError();
    }

    function fetchVideoDetail(videoNo, { signal, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
        if (signal?.aborted) return Promise.reject(createAbortError());
        const key = String(videoNo || "").trim();
        if (!key) return Promise.resolve(null);

        root.resourceMetrics?.cache(detailCache.has(key) || inFlightDetails.has(key), detailCache.has(key));
        if (detailCache.has(key)) {
            const cached = detailCache.get(key);
            touchMapEntry(detailCache, key, cached, MAX_DETAIL_CACHE_ENTRIES);
            return Promise.resolve(cached);
        }

        let entry = inFlightDetails.get(key);
        if (!entry) {
            const controller = new AbortController();
            entry = { controller, consumers: 0, settled: false, promise: null };
            const pending = entry;
            pending.promise = fetchJson(`${VIDEO_DETAIL_API_BASE}/${encodeURIComponent(key)}`, {
                monitorFeature: "다시보기 상세 · 공용",
                headers: { Accept: "application/json" },
                signal: controller.signal,
                timeoutMs,
            })
                .then((json) => {
                    pending.settled = true;
                    if (inFlightDetails.get(key) === pending) inFlightDetails.delete(key);
                    const detail = json?.content || null;
                    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
                        touchMapEntry(detailCache, key, detail, MAX_DETAIL_CACHE_ENTRIES);
                    }
                    return detail;
                })
                .catch((error) => {
                    pending.settled = true;
                    if (inFlightDetails.get(key) === pending) inFlightDetails.delete(key);
                    throw error;
                });
            inFlightDetails.set(key, pending);
        }

        entry.consumers += 1;
        return new Promise((resolve, reject) => {
            let finished = false;
            const finish = (callback, value) => {
                if (finished) return;
                finished = true;
                signal?.removeEventListener("abort", onAbort);
                entry.consumers -= 1;
                if (!entry.settled && entry.consumers <= 0) {
                    if (inFlightDetails.get(key) === entry) inFlightDetails.delete(key);
                    entry.controller.abort();
                }
                callback(value);
            };
            const onAbort = () => finish(reject, createAbortError());
            signal?.addEventListener("abort", onAbort, { once: true });
            entry.promise.then(
                (detail) => {
                    try {
                        throwIfAborted(signal);
                        finish(resolve, detail);
                    } catch (error) {
                        finish(reject, error);
                    }
                },
                (error) => finish(reject, error)
            );
        });
    }

    function ensureStorageInvalidation() {
        if (storageListenerInstalled || typeof startStorageChangeListener !== "function") return;
        storageListenerInstalled = true;
        startStorageChangeListener((changes, areaName) => {
            if (areaName !== "local" || !watchHistoryStorage.changed(changes)) return;
            invalidateWatchHistorySnapshot(changes);
        }, "local");
    }

    // 핀과 방송 시계의 이전 조회를 한 번에 무효화한다. 같은 채널에서
    // 두 소비자가 이어서 요청하면 새로 시작한 한 번의 조회를 공유한다.
    function onWatchHistoryResume(refresh) {
        resumeListeners.add(refresh);
        removeResumeListener ??= watchHistoryStorage.onResume(() => {
            watchHistoryGeneration++;
            watchHistoryPromise = null;
            // 0은 이미 확인한 상태, null은 아직 커밋 시각을 모르는 복귀 조회다.
            pendingRevision = null;
            for (const listener of resumeListeners) listener();
        });
        return () => {
            resumeListeners.delete(refresh);
            if (resumeListeners.size) return;
            removeResumeListener?.();
            removeResumeListener = null;
        };
    }

    function getWatchHistorySnapshot(channelId = watchHistoryChannel) {
        const storage = globalThis.chrome?.storage?.local;
        if (!storage || !watchHistoryStorage) return Promise.resolve(null);
        ensureStorageInvalidation();
        // 상세에 채널 ID가 없던 전체 조회는 어느 채널에도 쓸 수 있다. 한 채널만
        // 읽었다면 다른 채널로 옮길 때 이전 요청과 변경 시각을 함께 버린다.
        const channel = /^[0-9a-f]{32}$/i.test(channelId) ? watchHistoryStorage.channelKey(channelId) : "";
        if (watchHistoryChannel && watchHistoryChannel !== channel) {
            watchHistoryGeneration++;
            watchHistorySnapshot = null;
            watchHistoryPromise = null;
            pendingRevision = 0;
        }
        if (!watchHistorySnapshot && !watchHistoryPromise) watchHistoryChannel = channel;
        if (watchHistorySnapshot && pendingRevision === 0) return Promise.resolve(watchHistorySnapshot);
        if (watchHistoryPromise) return watchHistoryPromise;

        const generation = watchHistoryGeneration;
        const scope = watchHistoryChannel;
        const request = watchHistoryStorage
            .read(storage, {
                since: watchHistorySnapshot?.updatedAt || 0,
                channelId: scope,
                view: scope ? "vod" : undefined,
                resume: pendingRevision === null,
                revision: pendingRevision,
            })
            .then((history) => {
                if (watchHistoryPromise === request) watchHistoryPromise = null;
                if (scope !== watchHistoryChannel) return null;
                if (generation !== watchHistoryGeneration) return getWatchHistorySnapshot();
                watchHistorySnapshot = history?.partial
                    ? watchHistoryStorage.patch(watchHistorySnapshot, history)
                    : history || null;
                pendingRevision = 0;
                return watchHistorySnapshot;
            })
            .catch((error) => {
                if (watchHistoryPromise === request) watchHistoryPromise = null;
                throw error;
            });

        watchHistoryPromise = request;
        return request;
    }

    function invalidateWatchHistorySnapshot(changes) {
        // 다시보기 기능들과 공용 리스너가 같은 커밋을 관측해도 한 번만 읽는다.
        const revision = watchHistoryStorage.signal(changes)?.updatedAt || 0;
        // 이관은 기존 시각을 유지한다. 옛 세션 원본에 워커의 이어보기 요약을 섞지 않는다.
        if (revision && watchHistoryChannel && watchHistorySnapshot?.view !== "vod") watchHistorySnapshot = null;
        if (revision && (pendingRevision === revision || watchHistorySnapshot?.updatedAt === revision)) return;
        pendingRevision = revision;
        watchHistoryGeneration += 1;
        if (!revision) watchHistorySnapshot = watchHistoryStorage.update(watchHistorySnapshot, changes);
        watchHistoryPromise = null;
    }

    root.vodDetailStore = Object.freeze({
        fetchVideoDetail,
        getWatchHistorySnapshot,
        invalidateWatchHistorySnapshot,
        onWatchHistoryResume,
    });
})();
