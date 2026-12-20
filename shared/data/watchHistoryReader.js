(() => {
    function createWatchHistoryReader({
        MAX_DATE_MS,
        MAX_SNAPSHOT_RANGES,
        MAX_SESSION_WATCH_RANGES,
        storageGet,
        runtimeSendMessage,
    }) {
        const WATCH_HISTORY_KEY = globalThis.CheeseSpannerLegacyIdentifiers.local.watchHistory;
        const WATCH_RECENT_KEY = "cheese-spanner:watch-history:recent:v1";

        const EXTENDED_RANGE_BUDGET = 2 * 1024 * 1024;

        // 최근 값은 각 방송의 절대값이다. 원본의 이전 세대에 속한 값을 다시 얹지 않는다.
        const WATCH_RECENT_MAX_ENTRIES = 64;
        function validWatchRecordId(id) {
            return (
                typeof id === "string" &&
                id.length <= 240 &&
                /^(?:live|channel):[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*$/.test(id)
            );
        }

        function validRecentHistory(recent) {
            if (
                !Number.isSafeInteger(recent?.baseUpdatedAt) ||
                !Number.isSafeInteger(recent.updatedAt) ||
                recent.updatedAt < recent.baseUpdatedAt ||
                !recent.entries ||
                typeof recent.entries !== "object" ||
                Array.isArray(recent.entries)
            )
                return false;
            const rows = Object.entries(recent.entries);
            return (
                rows.length > 0 &&
                rows.length <= WATCH_RECENT_MAX_ENTRIES &&
                rows.every(([id, entry]) => entry?.id === id && validWatchRecordId(id))
            );
        }

        function mergeWatchEntries(base, recent) {
            const history = {
                ...base,
                updatedAt: recent.updatedAt,
                entries: Object.assign(Object.create(null), base.entries, recent.entries),
            };
            delete history.recentRequired;
            return history;
        }

        function combineWatchHistory(base, recent, checkReplacement) {
            if (base?.database) throw new Error("Watch history database required");
            if (recent == null || !base || recent.baseUpdatedAt !== base.updatedAt) {
                if (base?.recentRequired) throw new Error("Missing recent watch history");
                return base;
            }
            if (!validRecentHistory(recent)) throw new Error("Invalid recent watch history");
            if (checkReplacement) {
                for (const [id, row] of Object.entries(recent.entries)) {
                    checkReplacement(base.entries?.[id], row);
                }
            }
            return mergeWatchEntries(base, recent);
        }

        // 최근 200개보다 앞선 구간만 별도 예산으로 계산한다. 정규화한 구간은 숫자 두 개와
        // ASCII 필드명만 있다. 앞부분의 양쪽 괄호 대신 뒤 구간과 잇는 쉼표 하나를 센다.
        function extendedRangeBytes(entry) {
            let bytes = 0;
            for (const session of entry.sessionDetails || []) {
                const ranges = session.watchedRanges;
                if (ranges?.length > MAX_SNAPSHOT_RANGES)
                    bytes += JSON.stringify(ranges.slice(0, -MAX_SNAPSHOT_RANGES)).length - 1;
            }
            return bytes;
        }

        // local 통지를 못 받은 탭도 돌아오면 워커의 커밋을 한 번 확인한다.
        // 뒤로 가기는 visibilitychange와 pageshow가 연이어 올 수 있다.
        function onWatchHistoryResume(refresh) {
            const runtimeId = globalThis.chrome?.runtime?.id;
            let pending = true;
            const hide = () => {
                pending = true;
            };
            const show = (event) => {
                if (document.hidden) return hide();
                if (!pending || (event.type === "pageshow" && !event.persisted)) return;
                pending = false;
                if (runtimeId && globalThis.chrome?.runtime?.id !== runtimeId) return;
                refresh();
            };
            document.addEventListener("visibilitychange", show);
            window.addEventListener("pagehide", hide);
            window.addEventListener("pageshow", show);
            return () => {
                document.removeEventListener("visibilitychange", show);
                window.removeEventListener("pagehide", hide);
                window.removeEventListener("pageshow", show);
            };
        }

        // 통지 재발행이 복귀 조회의 응답보다 먼저 올 수 있다. 그 조회가 진행 중인
        // 동안만 보관하고, 같은 범위·기준 시각에서 필요한 커밋까지 포함할 때만 공유한다.
        const resumeReads = new Map();

        // 파일 교체 직후에는 새 기록 화면과 이전 워커가 함께 실행될 수 있다.
        // 실제 읽기를 재시도하지 않고, 이 문서에서 한 번만 지원 형식을 확인한다.
        let pageCapabilities;
        async function requestHistory(message) {
            if (
                message.view === "page" &&
                !message.channelId &&
                globalThis.top === globalThis &&
                typeof globalThis.chrome?.runtime?.getURL === "function" &&
                globalThis.location?.href === globalThis.chrome.runtime.getURL("history.html")
            ) {
                const plainRead = () =>
                    runtimeSendMessage({ type: message.type, version: message.version, since: message.since });
                // 기존 local 형식으로 읽던 화면에 DB 전환 통지가 오면 같은 기준으로
                // 즉시 조회한다. 이 경로에는 확장 구간을 위한 형식 확인이 필요 없다.
                if (!("indexedDB" in globalThis)) return plainRead();
                pageCapabilities ??= runtimeSendMessage({
                    type: message.type,
                    version: message.version,
                    since: 0,
                    view: "capabilities",
                })
                    .then((reply) => {
                        if (reply?.ok === true && reply.pageRanges === true) return true;
                        if (reply?.ok === false && Object.keys(reply).length === 1) return false;
                        throw new Error("Watch history capabilities unavailable");
                    })
                    .catch((error) => {
                        pageCapabilities = undefined;
                        throw error;
                    });
                if (!(await pageCapabilities)) return plainRead();
            }
            return runtimeSendMessage(message);
        }

        // 기록 화면이 요청한 긴 세션만 첫 시작 시각, 길이, 이후의 빈 간격과 길이(ms)로 보낸다.
        // 저장 형식·백업과 구버전 요청의 응답은 바꾸지 않는다.
        function packPageRanges(ranges) {
            if (
                !Array.isArray(ranges) ||
                ranges.length <= MAX_SNAPSHOT_RANGES ||
                ranges.length > MAX_SESSION_WATCH_RANGES
            )
                return ranges;
            let previous = 0;
            const deltaMs = new Array(ranges.length * 2);
            for (let i = 0; i < ranges.length; i++) {
                const { startAt, endAt } = ranges[i];
                if (
                    !Number.isSafeInteger(startAt) ||
                    !Number.isSafeInteger(endAt) ||
                    startAt <= 0 ||
                    startAt < previous ||
                    endAt <= startAt ||
                    endAt > MAX_DATE_MS
                )
                    return ranges;
                deltaMs[i * 2] = startAt - previous;
                deltaMs[i * 2 + 1] = endAt - startAt;
                previous = endAt;
            }
            return { deltaMs };
        }

        function unpackPageRanges(value) {
            if (value == null || Array.isArray(value)) return value;
            const pairs = value.deltaMs;
            if (
                !Array.isArray(pairs) ||
                !pairs.length ||
                pairs.length % 2 ||
                pairs.length > MAX_SESSION_WATCH_RANGES * 2
            )
                throw new Error("Invalid watch range pairs");
            let previous = 0;
            const ranges = new Array(pairs.length / 2);
            for (let i = 0; i < pairs.length; i += 2) {
                const gap = pairs[i];
                const length = pairs[i + 1];
                if (!Number.isSafeInteger(gap) || gap < 0 || !Number.isSafeInteger(length) || length <= 0)
                    throw new Error("Invalid watch range interval");
                const startAt = previous + gap;
                const endAt = startAt + length;
                if (!startAt || endAt > MAX_DATE_MS) throw new Error("Invalid watch range timestamp");
                ranges[i / 2] = { startAt, endAt };
                previous = endAt;
            }
            return ranges;
        }

        function mapPageRanges(history, convert) {
            let entries;
            for (const [id, entry] of Object.entries(history.entries)) {
                if (!entry?.sessionDetails?.length) continue;
                let details;
                for (const [index, session] of entry.sessionDetails.entries()) {
                    const watchedRanges = convert(session.watchedRanges);
                    if (watchedRanges === session.watchedRanges) continue;
                    details ??= entry.sessionDetails.slice();
                    details[index] = { ...session, watchedRanges };
                }
                if (!details) continue;
                entries ??= { ...history.entries };
                entries[id] = { ...entry, sessionDetails: details };
            }
            return entries ? { ...history, entries } : history;
        }

        const watchHistoryStorage = Object.freeze({
            packPage: (history) => mapPageRanges(history, packPageRanges),
            onResume: onWatchHistoryResume,
            channelKey(value) {
                return typeof value === "string" && /^[0-9a-f]{32}$/i.test(value) ? value.toLowerCase() : value;
            },
            // 방송 본문이 삭제돼도 늦은 요청을 막기 위한 별칭은 남아 있다.
            // 같은 방송 번호로 다른 채널을 등록하면 이 별칭까지 다른 방송에 연결된다.
            aliasChannelConflict(aliases, recordId, channelId, sources) {
                if (!recordId?.startsWith("live:")) return false;
                const channel = watchHistoryStorage.channelKey(channelId);
                for (const sourceId of sources ?? Object.keys(aliases)) {
                    const alias = aliases[sourceId];
                    const target = typeof alias === "string" ? alias : alias?.targetRecordId;
                    if (
                        target === recordId &&
                        sourceId.startsWith("channel:") &&
                        watchHistoryStorage.channelKey(sourceId.split(":")[1]) !== channel
                    )
                        return true;
                }
                return false;
            },
            liveIdConflict(recordId, ...entries) {
                let known = recordId?.startsWith("live:") ? recordId.slice(5) : "";
                if (known && !/^[A-Za-z0-9_-]+$/.test(known)) return true;
                for (const entry of entries) {
                    const id = String(entry?.liveId ?? "").trim();
                    if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
                    if (known && id !== known) return true;
                    known = id;
                }
                return false;
            },
            readType: "cheese-spanner:watch-history-read",
            database: "cheese-spanner:watch-history:v1",
            key: WATCH_HISTORY_KEY,
            recentKey: WATCH_RECENT_KEY,
            keys: Object.freeze([WATCH_HISTORY_KEY, WATCH_RECENT_KEY]),
            maxSnapshotRanges: MAX_SNAPSHOT_RANGES,
            maxSessionRanges: MAX_SESSION_WATCH_RANGES,
            extendedRangeBudget: EXTENDED_RANGE_BUDGET,
            extendedRangeBytes,
            maxRecentEntries: WATCH_RECENT_MAX_ENTRIES,
            validRecordId: validWatchRecordId,
            combine: combineWatchHistory,
            changed: (changes) => Boolean(changes?.[WATCH_HISTORY_KEY] || changes?.[WATCH_RECENT_KEY]),
            signal: (changes) => {
                const marker = changes?.[WATCH_HISTORY_KEY]?.newValue;
                return marker?.database === watchHistoryStorage.database ? marker : null;
            },
            // 연속한 알림만 부분 반영한다. 보관 상한으로 빠진 행은 화면에만 null로 전달한다.
            recentChange(updatedAt, changes) {
                const change = changes?.[WATCH_RECENT_KEY];
                const recent = change?.newValue;
                if (!updatedAt || changes?.[WATCH_HISTORY_KEY] || !validRecentHistory(recent)) return null;
                if (change.oldValue && change.oldValue.baseUpdatedAt !== recent.baseUpdatedAt) return null;
                if (updatedAt !== (change.oldValue?.updatedAt ?? recent.baseUpdatedAt) || recent.updatedAt <= updatedAt)
                    return null;
                const entries = { ...recent.entries };
                for (const id of Object.keys(change.oldValue?.entries || {}))
                    if (!Object.hasOwn(entries, id)) entries[id] = null;
                return { ...recent, entries };
            },
            update(snapshot, changes) {
                if (!snapshot || changes?.[WATCH_HISTORY_KEY]) return null;
                if (snapshot.updatedAt && snapshot.updatedAt === changes?.[WATCH_RECENT_KEY]?.newValue?.updatedAt)
                    return snapshot;
                const recent = watchHistoryStorage.recentChange(snapshot.updatedAt, changes);
                if (!recent) return null;
                return watchHistoryStorage.patch(snapshot, recent);
            },
            patch(snapshot, recent) {
                // 범위 밖의 변경은 시각만 전진시킨다. 소비자는 같은 행 묶음의 계산을 그대로 쓸 수 있다.
                if (
                    snapshot?.entries &&
                    Object.entries(recent.entries).every(([id, row]) => !row && !Object.hasOwn(snapshot.entries, id))
                ) {
                    return { ...snapshot, updatedAt: recent.updatedAt };
                }
                const updated = mergeWatchEntries(snapshot, recent);
                for (const [id, row] of Object.entries(recent.entries)) if (!row) delete updated.entries[id];
                return updated;
            },
            async read(area, { since = 0, changes, view, channelId, resume = false, revision } = {}) {
                // 이관 전에도 탭별로 원본 전체를 읽지 않는다. 이 출처에서 데이터베이스를
                // 열 필요는 없으며, 기존 값 확인과 전환은 같은 워커 큐에서 수행한다.
                if (!watchHistoryStorage.signal(changes) && !("indexedDB" in globalThis)) {
                    const data = await storageGet(area, watchHistoryStorage.keys);
                    if (data[WATCH_HISTORY_KEY]?.database !== watchHistoryStorage.database)
                        return combineWatchHistory(data[WATCH_HISTORY_KEY], data[WATCH_RECENT_KEY]);
                }
                // 통지는 깨울 때만 쓴다. 이전 통지를 놓쳤는지는 워커가 커밋한 이력과 비교한다.
                const message = { type: watchHistoryStorage.readType, version: 1, since };
                if (view) message.view = view;
                if (channelId) message.channelId = channelId;
                const required = revision ?? watchHistoryStorage.signal(changes)?.updatedAt;
                const readKey = resume || resumeReads.size ? JSON.stringify([since, view, channelId]) : null;
                const previous = !resume && required > 0 && resumeReads.get(readKey);
                if (previous) {
                    const result = await previous.catch(() => null);
                    if (result?.ok && result.history?.updatedAt >= required) return result.history;
                }
                // 복귀 조회와 변경 통지가 같은 응답을 쓸 때도 구간은 한 번만 복원한다.
                const request = requestHistory(message).then((response) => {
                    if (view !== "page" || !response?.ok || !response.history) return response;
                    return { ...response, history: mapPageRanges(response.history, unpackPageRanges) };
                });
                if (resume) resumeReads.set(readKey, request);
                try {
                    const response = await request;
                    if (!response?.ok || !response.history) {
                        const error = new Error("Watch history read failed");
                        if (response?.code === "MIGRATION_BLOCKED") error.code = response.code;
                        throw error;
                    }
                    return response.history;
                } finally {
                    if (resume && resumeReads.get(readKey) === request) resumeReads.delete(readKey);
                }
            },
        });
        return { watchHistoryStorage };
    }
    const modules = (globalThis.CheeseSpannerData ??= {});
    modules.createWatchHistoryReader = createWatchHistoryReader;
})();
