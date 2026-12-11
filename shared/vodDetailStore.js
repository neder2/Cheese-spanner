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
    const WATCH_HISTORY_STORAGE_KEY = "betterChzzkLiveWatchHistory";
    const FETCH_TIMEOUT_MS = 8000;
    const MAX_DETAIL_CACHE_ENTRIES = 100;

    const { fetchJson, startStorageChangeListener, storageGet, touchMapEntry } = root.utils || {};

    const detailCache = new Map();
    const inFlightDetails = new Map();
    let watchHistorySnapshot = null;
    let watchHistoryPromise = null;
    let watchHistoryGeneration = 0;
    let storageListenerInstalled = false;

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
            if (areaName !== "local" || !changes?.[WATCH_HISTORY_STORAGE_KEY]) return;
            invalidateWatchHistorySnapshot();
        });
    }

    function getWatchHistorySnapshot() {
        const storage = globalThis.chrome?.storage?.local;
        if (!storage || typeof storageGet !== "function") return Promise.resolve(null);
        ensureStorageInvalidation();
        if (watchHistorySnapshot) return Promise.resolve(watchHistorySnapshot);
        if (watchHistoryPromise) return watchHistoryPromise;

        const generation = watchHistoryGeneration;
        const request = storageGet(storage, WATCH_HISTORY_STORAGE_KEY)
            .then((data) => {
                if (watchHistoryPromise === request) watchHistoryPromise = null;
                if (generation !== watchHistoryGeneration) return getWatchHistorySnapshot();
                watchHistorySnapshot = data?.[WATCH_HISTORY_STORAGE_KEY] || null;
                return watchHistorySnapshot;
            })
            .catch((error) => {
                if (watchHistoryPromise === request) watchHistoryPromise = null;
                throw error;
            });

        watchHistoryPromise = request;
        return request;
    }

    function invalidateWatchHistorySnapshot() {
        watchHistoryGeneration += 1;
        watchHistorySnapshot = null;
        watchHistoryPromise = null;
    }

    root.vodDetailStore = Object.freeze({
        fetchVideoDetail,
        getWatchHistorySnapshot,
        invalidateWatchHistorySnapshot,
    });
})();
