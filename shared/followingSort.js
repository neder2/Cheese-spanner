/** 팔로잉 종료순의 프로필 선택과 공개 종료 시각 캐시. 조회·캐시 쓰기는 워커 한 곳에서 처리한다. */
(() => {
    "use strict";
    const MODE_KEY = "cheese-spanner:following-sort";
    const LIVE_KEY = "cheese-spanner:following-sort-include-live";
    const CACHE_KEY = "cheese-spanner:following-close-dates";
    const SEEN_KEY = "cheese-spanner:following-sort-observations";
    const TYPE = "cheese-spanner:following-sort-snapshot";
    const BATCH_SIZE = 18;
    const MAX_ENTRIES = 800;
    const MAX_GAP = 3 * 60_000;
    const RETRY_MS = 60_000;
    const CHANNEL_ID = /^[0-9a-f]{32}$/;

    function bounded(map) {
        return Object.fromEntries(Array.from(map).slice(-MAX_ENTRIES));
    }

    function touch(map, id, value) {
        map.delete(id);
        map.set(id, value);
    }

    function install(chrome) {
        const { fetchJson, parseChzzkDate, storageGet, storageSet, startStorageChangeListener } = CheeseSpanner.utils;
        let queue = Promise.resolve();
        let generation = 0;
        let active = null;
        startStorageChangeListener(
            (changes) => {
                if (changes[MODE_KEY] && changes[MODE_KEY].newValue !== "recent") {
                    generation++;
                    active?.abort();
                }
            },
            "local",
            chrome.storage
        );

        async function resolve(message, token) {
            if (token !== generation) return;
            const { local, session } = chrome.storage;
            const [stored, observations] = await Promise.all([
                storageGet(local, [MODE_KEY, CACHE_KEY]),
                storageGet(session, SEEN_KEY),
            ]);
            if (token !== generation || stored[MODE_KEY] !== "recent") return;
            const dates = new Map(Object.entries(stored[CACHE_KEY] || {}));
            // 같은 브라우저 세션의 연속 관측만 재사용한다. 브라우저가 종료되면 날짜만 남는다.
            const seen = new Map(Object.entries(observations[SEEN_KEY] || {}));
            const { sampledAt, channels } = message;
            const pending = [];
            let changed = false;
            let observed = false;
            const controller = new AbortController();
            active = controller;
            for (const { id, live } of channels) {
                const previous = seen.get(id);
                if (previous?.at >= sampledAt && previous.at <= Date.now()) continue;
                observed = true;
                if (live) touch(seen, id, { at: sampledAt, state: "live" });
                else if (previous?.state === "retry" && previous.retryAt > Date.now() && previous.at <= sampledAt)
                    touch(seen, id, { ...previous, at: sampledAt });
                else if (
                    previous?.state === "closed" &&
                    sampledAt >= previous.at &&
                    sampledAt - previous.at < MAX_GAP &&
                    Number.isSafeInteger(dates.get(id))
                )
                    touch(seen, id, { at: sampledAt, state: "closed" });
                else pending.push(id);
            }
            function retry(id) {
                touch(seen, id, { at: sampledAt, state: "retry", retryAt: Date.now() + RETRY_MS });
            }
            async function readNext() {
                while (pending.length && !controller.signal.aborted) {
                    const id = pending.shift();
                    try {
                        const json = await fetchJson(
                            `https://api.chzzk.naver.com/service/v3/channels/${id}/live-detail`,
                            {
                                signal: controller.signal,
                                credentials: "omit",
                                cache: "no-store",
                                redirect: "error",
                                timeoutMs: 6000,
                            }
                        );
                        const info = json?.content;
                        const close = parseChzzkDate(info?.closeDate)?.getTime();
                        if (
                            json?.code !== 200 ||
                            info?.channel?.channelId !== id ||
                            info.status !== "CLOSE" ||
                            !Number.isSafeInteger(close) ||
                            close <= 0 ||
                            close > Date.now()
                        ) {
                            retry(id);
                            continue;
                        }
                        changed ||= dates.get(id) !== close;
                        touch(dates, id, close);
                        touch(seen, id, { at: sampledAt, state: "closed" });
                    } catch {
                        // 실패는 기존 날짜를 덮지 않고 다음 정상 목록에서 재시도한다.
                        retry(id);
                    }
                }
            }
            try {
                await Promise.all(Array.from({ length: Math.min(3, pending.length) }, readNext));
                if (controller.signal.aborted || token !== generation) return;
                if (changed) await storageSet(local, { [CACHE_KEY]: bounded(dates) });
                if (observed && token === generation) await storageSet(session, { [SEEN_KEY]: bounded(seen) });
            } finally {
                active = null;
            }
        }

        chrome.runtime.onMessage.addListener((message, sender, reply) => {
            if (message?.type !== TYPE) return false;
            const rows = message.channels;
            if (
                !CheeseSpannerSettings.isChzzkTopFrameSender(sender, chrome.runtime.id) ||
                Object.keys(message).length !== 3 ||
                !Array.isArray(rows) ||
                !rows.length ||
                rows.length > BATCH_SIZE ||
                !Number.isSafeInteger(message.sampledAt) ||
                message.sampledAt <= 0 ||
                message.sampledAt > Date.now() ||
                !rows.every(
                    (row) =>
                        typeof row?.id === "string" &&
                        CHANNEL_ID.test(row.id) &&
                        typeof row.live === "boolean" &&
                        Object.keys(row).length === 2
                ) ||
                new Set(rows.map((row) => row.id)).size !== rows.length
            ) {
                reply({ ok: false });
                return false;
            }
            const token = generation;
            const run = queue.then(() => resolve(message, token));
            queue = run.catch(() => {});
            run.then(
                () => reply({ ok: true }),
                () => reply({ ok: false })
            );
            return true;
        });
    }
    globalThis.CheeseSpannerFollowingSort = { MODE_KEY, LIVE_KEY, CACHE_KEY, TYPE, BATCH_SIZE, install };
})();
