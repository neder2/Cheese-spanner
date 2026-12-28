/** Read-only observations for one open panel. No page hooks, resource names or identities are retained. */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    const u = root.utils;
    const mediaEvents = ["waiting", "playing", "seeking", "seeked", "pause", "ended", "error", "emptied", "ratechange"];
    const readRanges = (ranges) =>
        Array.from({ length: ranges.length }, (_, i) => ({ start: ranges.start(i), end: ranges.end(i) }));

    function create(view, lost) {
        const model = root.resourceMonitorModel.create(() => performance.now());
        const player = root.streamInfoModel.create();
        const support = {};
        const sizes = {};
        const observers = [];
        let frame = 0,
            frames = 0,
            timer = 0,
            generation = 0;
        let running = false,
            disposed = false;
        let displayedRequests = 0;
        let media = null,
            source = null,
            mediaView = null,
            mediaState = "",
            sourceVersion = 0;
        let route = location.pathname;

        function clearMedia() {
            if (media) for (const type of mediaEvents) media.removeEventListener(type, handleMedia);
            media = null;
            source = null;
            mediaView = null;
            player.reset();
        }

        function handleMedia(event) {
            if (!running || event.target !== media || !media.isConnected || route !== location.pathname) return;
            if (event.type === "emptied") {
                player.reset();
                mediaView = null;
                return;
            }
            if (event.target === u.getMainVideoElement()) readVideo(event.type);
        }

        function readVideo(type) {
            try {
                if (route !== location.pathname) {
                    clearMedia();
                    route = location.pathname;
                }
                if (!type) {
                    const next = u.isVodRoute() || u.isLiveRoute() ? u.getMainVideoElement() : null;
                    if (next !== media) {
                        clearMedia();
                        if (!next?.closest(".pzp-pc")) return;
                        media = next;
                        for (const event of mediaEvents) media.addEventListener(event, handleMedia);
                    }
                }
                if (!media) return;
                if (media.currentSrc !== source) {
                    sourceVersion++;
                    source = media.currentSrc;
                    player.reset();
                }
                const ad = u.isNativeAdBreakActive();
                const input = {
                    now: performance.now(),
                    sourceToken: "media-" + sourceVersion,
                    currentTime: media.currentTime,
                    buffered: readRanges(media.buffered),
                    seekable: u.isLiveRoute() ? readRanges(media.seekable) : [],
                    paused: media.paused,
                    seeking: media.seeking,
                    ended: media.ended,
                    error: media.error,
                    readyState: media.readyState,
                    playbackRate: media.playbackRate,
                    ad,
                    framesSupported: typeof media.getVideoPlaybackQuality === "function",
                    frames: media.getVideoPlaybackQuality?.(),
                };
                mediaState = ad
                    ? "광고 중"
                    : media.ended
                      ? "종료"
                      : media.paused
                        ? "일시정지"
                        : media.seeking
                          ? "탐색 중"
                          : "측정 대기";
                mediaView = type ? player.event(type, input) : player.sample(input);
            } catch {
                clearMedia();
            }
        }

        function paint() {
            if (running && !disposed)
                view.render({
                    ...model.read(),
                    support,
                    ...sizes,
                    media: mediaView,
                    mediaState,
                    live: u.isLiveRoute(),
                });
        }
        function tick() {
            if (!running || lost()) return;
            if (document.hidden) {
                pause();
                return;
            }
            model.sample(frames);
            frames = 0;
            readVideo();
            paint();
        }
        function countFrame() {
            if (!running) return;
            frames++;
            // Coalesce starts within a frame without touching the DOM on the request path.
            if (model.requestCount !== displayedRequests) {
                const added = model.requestCount - displayedRequests;
                displayedRequests = model.requestCount;
                view.noteRequests(displayedRequests, added);
            }
            frame = requestAnimationFrame(countFrame);
        }
        function watch(type, epoch, start) {
            support[type] = false;
            if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes(type)) return;
            try {
                const observer = new PerformanceObserver((records) => {
                    if (!running || generation !== epoch) return;
                    for (const entry of records.getEntries()) if (entry.startTime >= start) model.observe(entry);
                });
                observer.observe(type === "event" ? { type, durationThreshold: 16 } : { type });
                observers.push(observer);
                support[type] = true;
            } catch {
                // Entries depend on browser support. Missing data is never counted as zero.
            }
        }
        function resume() {
            if (running || disposed || document.hidden || lost()) return;
            running = true;
            model.resume();
            displayedRequests = model.requestCount;
            root.resourceMetrics = model.hooks;
            const start = performance.now();
            for (const type of ["resource", "longtask", "event"]) watch(type, generation, start);
            frames = 0;
            frame = requestAnimationFrame(countFrame);
            timer = setInterval(tick, 1000);
            readVideo();
            paint();
        }
        function pause() {
            if (!running) return;
            running = false;
            generation++;
            if (root.resourceMetrics === model.hooks) delete root.resourceMetrics;
            model.pause();
            view.clearActivity();
            clearInterval(timer);
            cancelAnimationFrame(frame);
            for (const observer of observers.splice(0)) observer.disconnect();
            clearMedia();
        }
        function visibility() {
            if (document.hidden) pause();
            else resume();
        }
        document.addEventListener("visibilitychange", visibility);
        for (const area of ["local", "sync"]) {
            try {
                globalThis.chrome?.storage?.[area]?.getBytesInUse?.(null, (n) => {
                    const error = chrome.runtime.lastError;
                    if (!disposed && !error && Number.isSafeInteger(n) && n >= 0) sizes[area] = n;
                });
            } catch {
                // Storage totals are optional and never require reading stored records.
            }
        }
        resume();
        return {
            routeChanged() {
                if (route === location.pathname) return;
                clearMedia();
                route = location.pathname;
                paint();
            },
            stop() {
                disposed = true;
                document.removeEventListener("visibilitychange", visibility);
                pause();
            },
        };
    }

    root.resourceMonitorSampler = Object.freeze({ create });
})();
