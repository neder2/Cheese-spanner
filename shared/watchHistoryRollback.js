/** 1.5.2의 프로필 내부 전환. 입출력은 기록 큐가 맡고 이 모듈은 두 저장본만 대조한다. */
(() => {
    "use strict";

    const store = globalThis.CheeseSpannerWatchHistoryStore;
    const donations = globalThis.CheeseSpannerDonationHistory;
    const { watchHistoryStorage: storage, normalizeChzzkChannelId } = globalThis.CheeseSpanner.utils;
    const fields = [
        "version",
        "updatedAt",
        "entries",
        "tombstones",
        "recordAliases",
        "clearedAt",
        "compactedSessionBarrierAt",
        "donationImport",
        "donationImportClearedAt",
    ];
    const map = (value) => value && typeof value === "object" && !Array.isArray(value);
    const time = (value) => Number.isSafeInteger(value) && value >= 0;

    function requireMatch(ok) {
        if (!ok) throw new Error("Conflicting rollback history");
    }

    function matches(value) {
        return (
            value?.database === storage.database &&
            value.version === store.HISTORY_VERSION &&
            time(value.updatedAt) &&
            value.updatedAt < Number.MAX_SAFE_INTEGER &&
            time(value.clearedAt) &&
            time(value.compactedSessionBarrierAt) &&
            (value.donationImportClearedAt === undefined || time(value.donationImportClearedAt)) &&
            map(value.entries) &&
            map(value.tombstones) &&
            map(value.recordAliases) &&
            Object.keys(value).every((key) => fields.includes(key) || key === "database" || key === "rollbackBase")
        );
    }

    // local 저장 시 객체 키 순서가 달라진다. 배열 순서와 값은 그대로 비교한다.
    function same(a, b) {
        if (a === b) return true;
        if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b))
            return false;
        const keys = Object.keys(a);
        return (
            keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
        );
    }

    function project(current) {
        const copy = { database: storage.database };
        for (const key of fields) if (current[key] !== undefined) copy[key] = current[key];
        return copy;
    }

    function checkCapacity(copy) {
        for (const entry of Object.values(copy.entries))
            for (const session of entry.sessionDetails || [])
                requireMatch((session.watchedRanges?.length || 0) <= storage.maxSnapshotRanges);
    }

    function apply(history, operation, now) {
        const session = operation.kind === "upsertSessionSnapshot" || operation.kind === "appendActivities";
        const outcome = session
            ? store.applySessionUpdate(history, operation, now)
            : store.applyMutation(history, operation, now);
        const { result } = outcome;
        requireMatch(
            result.status === "applied" ||
                result.status === "unchanged" ||
                (session && result.status === "ignored" && ["deleted", "retired"].includes(result.reason))
        );
        requireMatch(!outcome.evicted?.length);
        return outcome.history;
    }

    function applyDeletions(history, source, prepared, now) {
        if (source.clearedAt > history.clearedAt) {
            // 준비하지 않은 구버전은 DB 내용을 볼 수 없었다. 보이지 않던 DB까지 지우지 않는다.
            requireMatch(
                prepared || (!Object.keys(history.entries).length && !history.pendingEntries && !history.donationImport)
            );
            history = apply(history, { kind: "clearHistory", cutoffAt: source.clearedAt }, now);
        }
        if (source.donationImportClearedAt > (history.donationImportClearedAt || 0)) {
            requireMatch(prepared || !history.donationImport);
            history = apply(history, { kind: "clearDonationImport", cutoffAt: source.donationImportClearedAt }, now);
        }
        const groups = new Map();
        for (const [id, cutoffAt] of Object.entries(source.tombstones)) {
            if (cutoffAt <= Math.max(history.clearedAt, history.tombstones[id] || 0)) continue;
            requireMatch(prepared || !history.entries[store.resolveRecordId(history, id)]);
            if (!groups.has(cutoffAt)) groups.set(cutoffAt, []);
            groups.get(cutoffAt).push(id);
        }
        for (const [cutoffAt, entryIds] of groups)
            history = apply(history, { kind: "deleteEntries", entryIds, cutoffAt }, now);
        return history;
    }

    function checkNewRow(entry) {
        const full = store.retainEntrySessionsAfter(entry, 0);
        requireMatch(full && !entry.activityCutoffAt && !entry.chatCutoffAt && !entry.retiredSessionStartedAtBarrier);
        for (const key of ["sessions", "watchedSeconds", "dailySeconds", "activityDaily"])
            requireMatch(same(entry[key], full[key]));
    }

    function replayRow(history, entry, prepared, now) {
        const id = store.resolveRecordId(history, entry.id);
        const previous = history.entries[id];
        // 1.5.2는 다른 방송만 저장해도 모든 퇴역 체크포인트에서 watchedRanges를 뺀다.
        // 준비한 같은 행의 나머지 필드와 순서가 모두 일치할 때만 DB의 구간을 유지한다.
        const saved = previous?.retiredSessionCheckpoints;
        if (prepared && id === entry.id && saved?.some((row) => Array.isArray(row.watchedRanges))) {
            const restored = entry.retiredSessionCheckpoints.map((row, index) => {
                const ranges = saved[index]?.watchedRanges;
                return ranges && !Object.hasOwn(row, "watchedRanges") ? { ...row, watchedRanges: ranges } : row;
            });
            requireMatch(same(restored, saved));
            entry = { ...entry, retiredSessionCheckpoints: saved };
        }
        if (same(previous, entry)) return history;
        // 1.5.2에서 추가된 세션·활동을 절대값으로 다시 검증한다. 합계만 남은 변경이나
        // 복원 예외를 근거로 현재 DB의 삭제 장벽을 넘지 않는다.
        requireMatch(!entry.backupRestore || (prepared && same(entry.backupRestore, previous?.backupRestore)));
        requireMatch(
            !entry.retiredSessionCheckpoints.length ||
                (prepared && same(entry.retiredSessionCheckpoints, previous?.retiredSessionCheckpoints))
        );
        if (!prepared || !previous) checkNewRow(entry);
        const cutoff = Math.max(
            history.clearedAt,
            history.compactedSessionBarrierAt,
            history.tombstones[entry.id] || 0,
            history.tombstones[id] || 0
        );
        const patch =
            cutoff && (entry.firstWatchedAt <= cutoff || entry.sessionDetails?.some((s) => s.enteredAt <= cutoff))
                ? store.retainEntrySessionsAfter(entry, cutoff)
                : entry;
        if (!patch) return history;
        requireMatch(!previous || !store.conflictingMigrationDetails(patch, previous));
        const groups = new Map();
        for (const row of patch.activities || []) {
            requireMatch(row.sessionStartedAt);
            if (!groups.has(row.sessionStartedAt)) groups.set(row.sessionStartedAt, []);
            groups.get(row.sessionStartedAt).push(row);
        }
        for (const session of patch.sessionDetails || []) {
            requireMatch(session.watchedRanges.length <= storage.maxSnapshotRanges);
            const operation = {
                kind: "upsertSessionSnapshot",
                recordId: entry.id,
                entry: patch,
                session,
                activities: groups.get(session.enteredAt) || [],
            };
            const normalized = store.normalizeMutationEnvelope(operation, now);
            requireMatch(same(normalized.session, session));
            history = apply(history, operation, now);
            groups.delete(session.enteredAt);
        }
        for (const [enteredAt, rows] of groups) {
            // 최소 시청 시간 전에 저장된 본인 활동은 시청 세션으로 올리지 않는다.
            const session = { id: "activity-" + enteredAt, enteredAt, leftAt: Math.max(...rows.map((row) => row.at)) };
            history = apply(
                history,
                { kind: "appendActivities", recordId: entry.id, entry: patch, session, activities: rows },
                now
            );
        }
        if (entry.replayVideoNo && history.entries[id] && !history.entries[id].replayVideoNo)
            history = apply(history, { kind: "setReplayVideoNo", recordId: id, videoNo: entry.replayVideoNo }, now);
        if (prepared && previous && id === entry.id && patch === entry)
            store.checkRecentReplacement(entry, history.entries[id]);
        return history;
    }

    function mergeLedger(history, ledger, prepared) {
        if (!ledger || same(ledger, history.donationImport)) return;
        const incoming = donations.normalizeLedger(ledger);
        requireMatch(same(ledger, incoming) && incoming.owner);
        const cutoff = Math.max(history.clearedAt, history.donationImportClearedAt || 0);
        const original = history.donationImport;
        let merged = original;
        for (const month of Object.keys(incoming.months).sort(
            (a, b) => incoming.monthStartedAt[a] - incoming.monthStartedAt[b]
        )) {
            const startedAt = incoming.monthStartedAt[month];
            const rows = incoming.months[month];
            if (startedAt <= cutoff) continue;
            if (original?.months[month]) {
                requireMatch(original.owner === incoming.owner);
                if (original.monthStartedAt[month] === startedAt && same(original.months[month], rows)) continue;
                requireMatch(prepared && startedAt > original.monthStartedAt[month]);
            }
            requireMatch(startedAt <= ledger.updatedAt && ledger.updatedAt <= Date.now());
            merged = donations.mergeSnapshot(
                merged,
                {
                    owner: incoming.owner,
                    startedAt,
                    startMonth: month,
                    endMonth: month,
                    months: { [month]: rows },
                },
                startedAt
            );
        }
        if (merged !== original) history.donationImport = { ...merged, updatedAt: incoming.updatedAt };
    }

    function recoverAlias(history, sourceRecordId, alias, source, initial, now) {
        const { targetRecordId } = alias;
        if (
            history.recordAliases[sourceRecordId] ||
            history.entries[sourceRecordId] ||
            history.pendingEntries?.[sourceRecordId] ||
            history.tombstones[sourceRecordId]
        )
            return apply(history, { kind: "migrateRecordId", sourceRecordId, targetRecordId }, now);
        // 구버전에서 처음 연결한 임시 주소는 정식 행의 같은 채널·세션으로 확인한다.
        const rawChannel = sourceRecordId.split(":")[1];
        const channel = storage.channelKey(rawChannel);
        const prefix = `channel:${rawChannel}:provisional:`;
        const session = sourceRecordId.slice(prefix.length);
        const matchesSession = (entry) =>
            entry?.channelId &&
            channel === storage.channelKey(entry.channelId) &&
            entry.sessionDetails?.some((row) => row.id === session);
        const current = history.entries[targetRecordId];
        const original = source.entries[targetRecordId];
        const deletedChannel = history.deletedLiveSessions?.[targetRecordId]?.channelId;
        requireMatch(
            sourceRecordId.startsWith(prefix) &&
                normalizeChzzkChannelId(rawChannel) &&
                session.length > 0 &&
                session.length <= 160 &&
                targetRecordId.startsWith("live:") &&
                !storage.liveIdConflict(targetRecordId) &&
                (!deletedChannel || deletedChannel === channel) &&
                (!current?.channelId || storage.channelKey(current.channelId) === channel) &&
                (!original?.channelId || storage.channelKey(original.channelId) === channel) &&
                !storage.aliasChannelConflict(history.recordAliases, targetRecordId, channel)
        );
        const recovered = { targetRecordId, migratedAt: alias.migratedAt };
        if (!matchesSession(current) && !matchesSession(original)) {
            // 1.5.2에서 연결 뒤 삭제하면 대상 세션은 사라져도 별칭은 남는다.
            // 전체 삭제는 이미 모든 주소에 적용됐고, 선택 삭제는 이 주소의 늦은 저장만 막는다.
            const freshDeletion = (cutoff, previous) => {
                if (!initial || cutoff <= initial.updatedAt || cutoff <= previous) return false;
                return [current, original].every((entry) => {
                    if (!entry) return true;
                    if (!(entry.firstWatchedAt > cutoff)) return false;
                    const rows = [...(entry.sessionDetails || []), ...(entry.retiredSessionCheckpoints || [])];
                    if (rows.some((row) => !(row.enteredAt > cutoff) || row.id === session)) return false;
                    // 재입장 후 최소 시청 시간 전에 나가면 본인 활동만 남을 수 있다.
                    const activities = entry.activities || [];
                    if (activities.some((row) => !(row.sessionStartedAt > cutoff && row.at > cutoff))) return false;
                    return (
                        rows.length > 0 || (entry.sessions === 0 && entry.watchedSeconds === 0 && activities.length > 0)
                    );
                });
            };
            if (
                history.clearedAt >= source.clearedAt &&
                (source.clearedAt >= alias.migratedAt || freshDeletion(source.clearedAt, initial?.clearedAt))
            )
                return history;
            const cutoff = source.tombstones[targetRecordId];
            requireMatch(cutoff > 0 && history.tombstones[targetRecordId] >= cutoff);
            // 삭제 기준은 화면에서 정하지만 연결 시각은 워커가 쓴다. 요청 대기 중 순서가
            // 역전된 경우, 전환 뒤 새로 확인한 삭제만 임시 주소에 적용하고 연결은 만들지 않는다.
            if (cutoff < alias.migratedAt) {
                requireMatch(
                    freshDeletion(cutoff, initial?.tombstones[targetRecordId] || 0) &&
                        Object.keys(history.tombstones).length < store.HISTORY_MAX_TOMBSTONES
                );
                return apply(history, { kind: "deleteEntries", entryIds: [sourceRecordId], cutoffAt: cutoff }, now);
            }
            recovered.deletionOnly = true;
        }
        requireMatch(Object.keys(history.recordAliases).length < store.HISTORY_MAX_RECORD_ALIASES);
        return {
            ...history,
            recordAliases: {
                ...history.recordAliases,
                [sourceRecordId]: recovered,
            },
        };
    }

    function merge(current, source, initial, now = Date.now()) {
        const prepared = Boolean(initial);
        requireMatch(source.updatedAt > current.updatedAt);
        requireMatch(Object.keys(source.entries).length <= store.HISTORY_MAX_ENTRIES);
        requireMatch(source.compactedSessionBarrierAt <= current.compactedSessionBarrierAt);
        let history = applyDeletions(current, source, prepared, now);
        const before = history.entries;
        for (const entry of Object.values(source.entries)) {
            requireMatch(source.entries[entry.id] === entry);
            history = replayRow(history, entry, prepared, now);
        }
        for (const [sourceRecordId, alias] of Object.entries(source.recordAliases)) {
            if (initial && same(initial.recordAliases[sourceRecordId], alias)) continue;
            history = recoverAlias(history, sourceRecordId, alias, source, initial, now);
        }
        // 기존 본문이 보관 한도 때문에 밀려났거나 서로 다른 방송이 섞이면 두 원본을 남긴다.
        for (const [id, entry] of Object.entries(before)) {
            if (entry === history.entries[id] || history.recordAliases[id]) continue;
            requireMatch(history.entries[id]);
            store.checkRecentReplacement(entry, history.entries[id]);
        }
        mergeLedger(history, source.donationImport, prepared);
        return history;
    }

    globalThis.CheeseSpannerWatchHistoryRollback = Object.freeze({ matches, project, checkCapacity, merge, same });
})();
