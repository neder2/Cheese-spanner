/** Offline live-page start detection (isolated world).
 * Measured 2026-09-06 at /live/6c837d7222ccc4431ca7835a4340be8e:
 * #layout-body [class*='_player_'] contains p "다음 라이브를 기대해주세요!".
 * The 2026-11-21 native bundle also renders strong "다음 라이브를 기대해 주세요!" without recommendations.
 * /service/v3/channels/{channelId}/live-detail returned code 200, status CLOSE,
 * liveId 20936615 and channel.channelId matching the route. OPEN is the live status.
 */
(() => {
    const {
        bindFeatureOptions,
        createMutationObserverSync,
        fetchJson,
        startPageChangeDetection,
        startStorageChangeListener,
        storageGet,
    } = CheeseSpanner.utils;
    const FAST_WAIT_KEY = globalThis.CheeseSpannerLiveStart?.FAST_WAIT_KEY || "betterchzzk:live-start-fast-wait";
    const PLAYER_SELECTOR = "[class*='_player_']";
    const END_SELECTOR = `#layout-body ${PLAYER_SELECTOR} :is(p, strong)`;
    const POLL_MS = 30000;
    const FAST_POLL_MS = 5000;
    const FAST_RETRY_MIN_MS = 60000;
    let enabled = false;
    let suspended = false;
    let observer = null;
    let removeRouteListener = null;
    let removeStorageListener = null;
    let fastWait = null;
    let fastWaitVersion = 0;
    let session = null;

    function supportsFastWait() {
        return globalThis.CheeseSpannerLiveStart?.supportsFastWait === true;
    }

    function currentChannel() {
        return location.pathname.match(/^\/live\/([a-f0-9]{32})\/?$/i)?.[1] || "";
    }

    function hasEndedScreen() {
        return Array.from(document.querySelectorAll(END_SELECTOR)).some(
            (node) =>
                !node.closest("a, button, [role='button']") &&
                /^다음 라이브를 기대해 ?주세요!$/.test(node.textContent.trim())
        );
    }

    function isFastWaitActive(channelId, now = Date.now()) {
        return Boolean(
            supportsFastWait() &&
            channelId &&
            typeof fastWait?.channelId === "string" &&
            fastWait.channelId.toLowerCase() === channelId.toLowerCase() &&
            Number.isFinite(fastWait.expiresAt) &&
            fastWait.expiresAt > now
        );
    }

    function parseRetryAfter(retryAfter, now) {
        if (!retryAfter) return 0;
        const text = String(retryAfter).trim();
        if (/^\d+$/.test(text)) return now + Number(text) * 1000;
        const parsed = Date.parse(text);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    function computeDelay(state, now = Date.now()) {
        const fast = isFastWaitActive(state.channelId, now);
        const base = fast ? FAST_POLL_MS : POLL_MS;
        const workerRetryAt = fast && Number.isFinite(fastWait.retryAt) ? fastWait.retryAt : 0;
        const retryAt = Math.max(state.retryAt, workerRetryAt);
        return retryAt > now ? Math.max(base, retryAt - now) : base;
    }

    function stopSession() {
        if (!session) return;
        window.clearTimeout(session.timer);
        session.controller?.abort();
        session = null;
    }

    function isCurrent(state) {
        return enabled && !suspended && session === state && currentChannel() === state.channelId && hasEndedScreen();
    }

    function scheduleNext(state, delay) {
        if (!isCurrent(state) || state.reloaded || state.controller) return;
        window.clearTimeout(state.timer);
        state.timer = window.setTimeout(
            () => {
                state.timer = 0;
                void checkStatus(state);
            },
            Math.max(0, delay)
        );
    }

    async function checkStatus(state) {
        if (!isCurrent(state) || state.reloaded) return;
        const controller = new AbortController();
        state.controller = controller;
        try {
            const json = await fetchJson(
                `https://api.chzzk.naver.com/service/v3/channels/${state.channelId}/live-detail`,
                { signal: controller.signal, timeoutMs: 10000, cache: "no-store" }
            );
            if (controller.signal.aborted || !isCurrent(state)) return;
            const content = json?.content;
            if (json?.code === 200 && content?.channel?.channelId === state.channelId) {
                state.retryAt = 0;
                if (content.status === "CLOSE") state.sawClosed = true;
                if (content.status === "OPEN" && state.sawClosed) {
                    // A new document must observe CLOSE again, preventing a stale end screen reload loop.
                    state.reloaded = true;
                    location.reload();
                }
            }
        } catch (error) {
            // A timeout, denied request or malformed response never establishes a start.
            if (!controller.signal.aborted && isCurrent(state)) {
                const now = Date.now();
                const retryAt = parseRetryAfter(error?.retryAfter, now);
                if (retryAt > now) {
                    state.retryAt = Math.max(state.retryAt, retryAt);
                } else if (isFastWaitActive(state.channelId, now)) {
                    state.retryAt = Math.max(state.retryAt, Math.min(fastWait.expiresAt, now + FAST_RETRY_MIN_MS));
                }
            }
        } finally {
            state.controller = null;
            state.checkedAt = Date.now();
            if (isCurrent(state) && !state.reloaded) {
                scheduleNext(state, computeDelay(state, state.checkedAt));
            }
        }
    }

    function applyFastWait(next) {
        const now = Date.now();
        const wasFast = Boolean(session && isFastWaitActive(session.channelId, now));
        fastWait = supportsFastWait() && next && typeof next === "object" ? next : null;
        const nowFast = Boolean(session && isFastWaitActive(session.channelId, now));
        if (!session || !isCurrent(session) || session.reloaded || session.controller || !session.timer) return;
        if (wasFast && !nowFast && next === null && session.sawClosed) {
            // The worker clears fast wait as soon as it observes OPEN; check immediately instead of waiting 30s.
            window.clearTimeout(session.timer);
            session.timer = 0;
            void checkStatus(session);
            return;
        }
        if (!wasFast && nowFast) {
            const elapsed = session.checkedAt ? now - session.checkedAt : 0;
            const baseDelay = computeDelay(session, now);
            const remaining = baseDelay > FAST_POLL_MS ? baseDelay : Math.max(0, FAST_POLL_MS - elapsed);
            scheduleNext(session, remaining);
            return;
        }
        if (wasFast && nowFast) {
            const delay = computeDelay(session, now);
            if (delay > FAST_POLL_MS) scheduleNext(session, delay);
        }
    }

    function readFastWait() {
        if (!supportsFastWait() || typeof storageGet !== "function" || !globalThis.chrome?.storage?.local) return;
        const version = ++fastWaitVersion;
        storageGet(globalThis.chrome.storage.local, FAST_WAIT_KEY)
            .then((data) => {
                if (!enabled || suspended || version !== fastWaitVersion) return;
                applyFastWait(data?.[FAST_WAIT_KEY] || null);
            })
            .catch(() => {});
    }

    function onStorageChange(changes, area) {
        if (area !== "local" || !Object.hasOwn(changes, FAST_WAIT_KEY)) return;
        fastWaitVersion++;
        applyFastWait(changes[FAST_WAIT_KEY].newValue || null);
    }

    function sync() {
        const channelId = enabled && !suspended ? currentChannel() : "";
        if (!channelId || !hasEndedScreen()) {
            stopSession();
            return;
        }
        if (session?.channelId === channelId) return;
        stopSession();
        session = {
            channelId,
            sawClosed: false,
            reloaded: false,
            timer: 0,
            controller: null,
            checkedAt: 0,
            retryAt: 0,
        };
        void checkStatus(session);
    }

    function touchesPlayer(node) {
        const element = node instanceof Element ? node : node.parentElement;
        return element && (element.closest(PLAYER_SELECTOR) || element.querySelector(PLAYER_SELECTOR));
    }

    function onPageHide() {
        suspended = true;
        fastWaitVersion++;
        fastWait = null;
        stopSession();
    }

    function onPageShow() {
        suspended = false;
        readFastWait();
        sync();
    }

    bindFeatureOptions((options) => {
        enabled = options.offlineLiveReloadEnabled;
        if (enabled && !observer) {
            observer = createMutationObserverSync({
                target: () => document.getElementById("layout-body"),
                options: { childList: true, subtree: true, characterData: true },
                shouldSchedule: (mutations) =>
                    mutations.some(
                        (mutation) =>
                            touchesPlayer(mutation.target) ||
                            [...mutation.addedNodes, ...mutation.removedNodes].some(touchesPlayer)
                    ),
                schedule: sync,
                onObserved: sync,
                onBodyReady: sync,
            });
            removeRouteListener = startPageChangeDetection(() => {
                if (session?.channelId !== currentChannel()) stopSession();
                sync();
            });
            removeStorageListener = startStorageChangeListener?.(onStorageChange) || null;
            window.addEventListener("pagehide", onPageHide);
            window.addEventListener("pageshow", onPageShow);
            readFastWait();
        } else if (!enabled) {
            observer?.disconnectAll();
            observer = null;
            removeRouteListener?.();
            removeRouteListener = null;
            removeStorageListener?.();
            removeStorageListener = null;
            fastWaitVersion++;
            fastWait = null;
            window.removeEventListener("pagehide", onPageHide);
            window.removeEventListener("pageshow", onPageShow);
            stopSession();
        }
        sync();
    });
})();
