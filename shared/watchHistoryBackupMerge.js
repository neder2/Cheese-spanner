/** Pure backup merge planning. The background writer owns every storage operation. */
(() => {
    "use strict";
    const backup = globalThis.CheeseSpannerWatchHistoryBackup;
    const { LIMITS } = backup;
    const { incompatibleRangeGrowth } = globalThis.CheeseSpanner.utils;
    const { channelKey, liveIdConflict, aliasChannelConflict } = globalThis.CheeseSpanner.utils.watchHistoryStorage;
    const DEFAULT_MAX_STORAGE_BYTES = 10 * 1024 * 1024;
    const clone = (value) => JSON.parse(JSON.stringify(value));
    const number = (value) => Number(value) || 0;

    function fail(code = "INVALID_FILE") {
        const error = new Error(
            code === "LIMIT_EXCEEDED"
                ? "병합 결과가 보관 개수·용량 한도 초과(기존 기록 미변경)."
                : "현재 기록과 백업 파일 병합 불가(기존 기록 미변경)."
        );
        error.code = code;
        throw error;
    }

    function stable(value) {
        if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
        if (value && typeof value === "object")
            return `{${Object.keys(value)
                .sort()
                .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
                .join(",")}}`;
        return JSON.stringify(value);
    }

    function equal(a, b) {
        return stable(a) === stable(b);
    }
    function add(a, b) {
        const n = a + b;
        if (!Number.isSafeInteger(n)) fail();
        return n;
    }
    function sumDaily(rows, key = "dailySeconds") {
        const out = {};
        for (const row of rows)
            for (const [date, n] of Object.entries(row[key] || {})) if (n) out[date] = add(out[date] || 0, n);
        return out;
    }
    function positiveMap(value) {
        return Object.fromEntries(Object.entries(value).filter(([, n]) => n > 0));
    }
    function knownSessions(watch) {
        return [...(watch.sessionDetails || []), ...watch.retiredSessionCheckpoints];
    }
    function sorted(rows) {
        return rows.slice().sort((a, b) => a.id.localeCompare(b.id));
    }
    function watchValue(watch) {
        // 이관·복원 시 생략한 0초 날짜와 합친 구간만 다른 파일은 재적용하지 않는다.
        const comparable = (row) => ({
            ...row,
            dailySeconds: positiveMap(row.dailySeconds),
            ...(row.watchedRanges ? { watchedRanges: mergeRanges(row.watchedRanges, []) } : {}),
        });
        return {
            ...watch,
            dailySeconds: positiveMap(watch.dailySeconds),
            sessionDetails: watch.sessionDetails === null ? null : sorted(watch.sessionDetails).map(comparable),
            retiredSessionCheckpoints: sorted(watch.retiredSessionCheckpoints).map(comparable),
            retiredSessionStartedAtBarrier: 0,
        };
    }
    function chatValue(chat) {
        return { messages: sorted(chat.messages), dailyCounts: positiveMap(chat.dailyCounts) };
    }
    function fullyRepresentedWatch(watch) {
        const rows = knownSessions(watch);
        return (
            watch.sessions === rows.length &&
            watch.watchedSeconds === rows.reduce((sum, row) => add(sum, row.watchedSeconds), 0) &&
            equal(positiveMap(watch.dailySeconds), sumDaily(rows))
        );
    }
    function messageDaily(messages) {
        const counts = {};
        for (const row of messages) {
            const date = globalThis.CheeseSpanner.utils.getKstDateKey(row.at);
            counts[date] = (counts[date] || 0) + 1;
        }
        return counts;
    }
    function fullyRepresentedChat(chat) {
        return equal(positiveMap(chat.dailyCounts), messageDaily(chat.messages));
    }
    function maxDaily(a, b) {
        const out = { ...a };
        for (const [date, seconds] of Object.entries(b)) out[date] = Math.max(out[date] || 0, seconds);
        return out;
    }

    function mergeRanges(a, b) {
        const out = globalThis.CheeseSpanner.utils.mergeSessionWatchRanges([...a, ...b]);
        if (out.length > LIMITS.watchedRanges) fail("LIMIT_EXCEEDED");
        return out;
    }

    function mergeWatch(current, incoming) {
        if (equal(watchValue(current), watchValue(incoming)))
            return {
                value: {
                    ...current,
                    retiredSessionStartedAtBarrier: Math.max(
                        current.retiredSessionStartedAtBarrier,
                        incoming.retiredSessionStartedAtBarrier
                    ),
                },
            };
        if (!fullyRepresentedWatch(current) || !fullyRepresentedWatch(incoming)) return { reason: "ambiguous-history" };
        const sessions = new Map();
        for (const row of knownSessions(current)) sessions.set(row.id, clone(row));
        for (const row of knownSessions(incoming)) {
            const before = sessions.get(row.id);
            if (!before) {
                sessions.set(row.id, clone(row));
                continue;
            }
            if (before.enteredAt !== row.enteredAt) return { reason: "identity-conflict" };
            const hasDetails = Array.isArray(before.watchedRanges) || Array.isArray(row.watchedRanges);
            const next = {
                id: row.id,
                title: row.leftAt > before.leftAt ? row.title || before.title : before.title || row.title,
                enteredAt: row.enteredAt,
                leftAt: Math.max(before.leftAt, row.leftAt),
                watchedSeconds: Math.max(before.watchedSeconds, row.watchedSeconds),
                dailySeconds: maxDaily(before.dailySeconds, row.dailySeconds),
                ...(hasDetails
                    ? { watchedRanges: mergeRanges(before.watchedRanges || [], row.watchedRanges || []) }
                    : {}),
                closed: before.closed || row.closed,
                ...(!hasDetails ? { checkpointedAt: Math.max(before.checkpointedAt, row.checkpointedAt) } : {}),
            };
            if (hasDetails && incompatibleRangeGrowth(before, row, next.watchedRanges))
                return { reason: "identity-conflict" };
            sessions.set(row.id, next);
        }
        const rows = Array.from(sessions.values()).sort(
            (a, b) => b.enteredAt - a.enteredAt || a.id.localeCompare(b.id)
        );
        const sessionDetails = rows.filter((row) => Array.isArray(row.watchedRanges));
        const retiredSessionCheckpoints = rows.filter((row) => !Array.isArray(row.watchedRanges));
        if (
            sessionDetails.length > LIMITS.sessionDetails ||
            retiredSessionCheckpoints.length > LIMITS.retiredSessionCheckpoints
        )
            fail("LIMIT_EXCEEDED");
        return {
            value: {
                watchedSeconds: rows.reduce((sum, row) => add(sum, row.watchedSeconds), 0),
                dailySeconds: sumDaily(rows),
                sessions: rows.length,
                sessionDetails:
                    current.sessionDetails === null && incoming.sessionDetails === null ? null : sessionDetails,
                retiredSessionCheckpoints,
                retiredSessionStartedAtBarrier: Math.max(
                    current.retiredSessionStartedAtBarrier,
                    incoming.retiredSessionStartedAtBarrier
                ),
            },
        };
    }

    function mergeChat(current, incoming) {
        if (equal(chatValue(current), chatValue(incoming)))
            return { value: { ...current, cutoffAt: Math.max(current.cutoffAt, incoming.cutoffAt) } };
        const messages = new Map(current.messages.map((row) => [row.id, { ...row }]));
        for (const row of incoming.messages) {
            const before = messages.get(row.id);
            if (
                before &&
                (before.at !== row.at ||
                    before.text !== row.text ||
                    (before.sessionStartedAt &&
                        row.sessionStartedAt &&
                        before.sessionStartedAt !== row.sessionStartedAt))
            )
                return { reason: "identity-conflict" };
        }
        if (!fullyRepresentedChat(current) || !fullyRepresentedChat(incoming)) return { reason: "ambiguous-history" };
        for (const row of incoming.messages) {
            const before = messages.get(row.id);
            messages.set(row.id, before ? { ...row, ...before } : { ...row });
        }
        const rows = Array.from(messages.values()).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
        if (rows.length > LIMITS.messagesPerRecord) fail("LIMIT_EXCEEDED");
        return {
            value: {
                messages: rows,
                dailyCounts: messageDaily(rows),
                cutoffAt: Math.max(current.cutoffAt, incoming.cutoffAt),
            },
        };
    }

    function mergeTitles(current, incoming) {
        if (equal(current, incoming)) return current;
        const titles = new Map(current.map((row) => [row.title, { ...row }]));
        for (const row of incoming) {
            const old = titles.get(row.title);
            if (!old) titles.set(row.title, { ...row });
            else {
                old.firstSeenAt = Math.min(old.firstSeenAt || row.firstSeenAt, row.firstSeenAt || old.firstSeenAt);
                old.lastSeenAt = Math.max(old.lastSeenAt, row.lastSeenAt);
            }
        }
        if (titles.size > LIMITS.titleHistory) fail("LIMIT_EXCEEDED");
        return Array.from(titles.values()).sort(
            (a, b) => a.firstSeenAt - b.firstSeenAt || a.title.localeCompare(b.title)
        );
    }

    function mergeProjection(current, incoming, now) {
        if (current.channelId && incoming.channelId && channelKey(current.channelId) !== channelKey(incoming.channelId))
            return { reason: "identity-conflict" };
        const chat = mergeChat(current.chat, incoming.chat);
        if (chat.reason) return chat;
        const watch = mergeWatch(current.watch, incoming.watch);
        if (watch.reason) return watch;
        const newer = incoming.lastWatchedAt > current.lastWatchedAt;
        const value = { ...current, watch: watch.value, chat: chat.value };
        for (const key of ["channelId", "channelName", "title", "liveOpenDate", "liveUrl", "thumbnailUrl"]) {
            if (incoming[key] && (newer || !value[key])) value[key] = incoming[key];
        }
        value.replayVideoNo = current.replayVideoNo || incoming.replayVideoNo;
        value.firstWatchedAt = Math.min(
            current.firstWatchedAt || incoming.firstWatchedAt,
            incoming.firstWatchedAt || current.firstWatchedAt
        );
        value.lastWatchedAt = Math.max(current.lastWatchedAt, incoming.lastWatchedAt);
        value.titleHistory = mergeTitles(current.titleHistory, incoming.titleHistory);
        try {
            backup.validateBackup(
                {
                    kind: backup.KIND,
                    formatVersion: 1,
                    extensionVersion: "0",
                    createdAt: now,
                    records: [value],
                    recordAliases: [],
                },
                { now }
            );
        } catch (error) {
            if (error.code === "LIMIT_EXCEEDED") throw error;
            return { reason: "identity-conflict" };
        }
        return { value };
    }

    function resolve(history, id) {
        const seen = new Set();
        let current = id;
        while (Object.hasOwn(history.recordAliases || {}, current)) {
            if (seen.has(current)) return null;
            seen.add(current);
            const alias = history.recordAliases[current];
            current = typeof alias === "string" ? alias : alias?.targetRecordId;
            if (typeof current !== "string") return null;
        }
        return current;
    }

    function projection(raw, id, now) {
        return backup.projectStoredRecord({ ...raw, id, liveId: id.startsWith("live:") ? id.slice(5) : "" }, { now });
    }

    // 파일의 별칭은 삭제 전 임시 기록 전체에 대한 복원 허가가 아니다. 이미 승인한
    // 복원 범위와 파일만으로 같은 시청·채팅이 남을 때에만 뒤늦은 연결을 허용한다.
    function aliasRestoresExtra(history, key, incoming, merged, now) {
        if (key === incoming.id) return false;
        const barrier = deletionBarrier(history, [key, incoming.id]);
        if (!barrier) return false;
        const source = history.entries[key];
        const retained = globalThis.CheeseSpannerWatchHistoryStore.retainEntryForMigration(source, barrier);
        if (retained === source) return false;
        const allowed = retained
            ? mergeProjection(projection(retained, incoming.id, now), incoming, now).value
            : incoming;
        return (
            !allowed ||
            !equal(watchValue(allowed.watch), watchValue(merged.watch)) ||
            !equal(chatValue(allowed.chat), chatValue(merged.chat))
        );
    }

    function hasDonations(raw) {
        return (
            (raw.activities || []).some((row) => row.kind === "donation") ||
            Object.values(raw.activityDaily || {}).some(
                (row) => number(row.donationCount) > 0 || number(row.donationCheese) > 0
            )
        );
    }

    // 파일 형식에는 은퇴 체크포인트의 구간이 없다. 검증된 방송 안에서만 같은
    // 세션을 찾아 로컬 구간을 보존하고, 파일의 삭제 복원 범위에는 추가하지 않는다.
    function retainCheckpointRanges(watch, sources) {
        let sessions;
        for (const entry of sources) {
            for (const saved of entry?.retiredSessionCheckpoints || []) {
                if (saved.watchedRanges == null) continue;
                if (!Array.isArray(saved.watchedRanges)) return false;
                sessions ??= new Map(knownSessions(watch).map((row) => [row.id, row]));
                const row = sessions.get(String(saved.id));
                if (!row || row.enteredAt !== (number(saved.enteredAt) || number(saved.startedAt))) return false;
                if (!row.watchedRanges?.length) {
                    row.watchedRanges = clone(saved.watchedRanges);
                } else if (saved.watchedRanges.length) {
                    const merged = mergeRanges(row.watchedRanges, saved.watchedRanges);
                    if (incompatibleRangeGrowth(saved, row, merged)) return false;
                    row.watchedRanges = merged;
                }
            }
        }
        return true;
    }

    function toStored(record, previous, sources = [previous]) {
        const out = { ...(previous || {}), ...record };
        // 임시 ID 파일에는 liveId가 없지만 로컬에서 연결 대기 중인 방송 번호는 유지한다.
        if (record.id.startsWith("channel:") && previous?.liveId) out.liveId = previous.liveId;
        delete out.watch;
        delete out.chat;
        Object.assign(out, clone(record.watch));
        if (record.watch.sessionDetails === null) delete out.sessionDetails;
        if (!retainCheckpointRanges(out, sources)) return null;
        const donations = (previous?.activities || []).filter((row) => row.kind === "donation");
        out.activities = [
            ...donations,
            ...record.chat.messages.map((row) => ({ ...row, kind: "chat", amount: 0 })),
        ].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
        out.activityDaily = clone(previous?.activityDaily || {});
        for (const [date, counts] of Object.entries(out.activityDaily)) {
            if (Object.hasOwn(record.chat.dailyCounts, date)) counts.chatCount = record.chat.dailyCounts[date];
            else counts.chatCount = 0;
        }
        for (const [date, count] of Object.entries(record.chat.dailyCounts)) {
            if (!out.activityDaily[date])
                out.activityDaily[date] = { chatCount: count, donationCount: 0, donationCheese: 0 };
        }
        out.activityCutoffAt = number(previous?.activityCutoffAt);
        out.chatCutoffAt = Math.max(number(previous?.chatCutoffAt ?? previous?.activityCutoffAt), record.chat.cutoffAt);
        return out;
    }

    function checkCounts(history) {
        const entries = Object.values(history.entries);
        if (entries.length > LIMITS.records || Object.keys(history.recordAliases || {}).length > LIMITS.recordAliases)
            fail("LIMIT_EXCEEDED");
        let activities = 0;
        for (const entry of entries) {
            for (const [key, max] of [
                ["sessionDetails", LIMITS.sessionDetails],
                ["retiredSessionCheckpoints", LIMITS.retiredSessionCheckpoints],
                ["titleHistory", LIMITS.titleHistory],
                ["activities", LIMITS.messagesPerRecord],
            ]) {
                if ((entry[key]?.length || 0) > max) fail("LIMIT_EXCEEDED");
            }
            if (
                Object.keys(entry.dailySeconds || {}).length > LIMITS.dailyEntries ||
                Object.keys(entry.activityDaily || {}).length > LIMITS.dailyEntries
            )
                fail("LIMIT_EXCEEDED");
            activities += entry.activities?.length || 0;
        }
        if (activities > LIMITS.messagesTotal) fail("LIMIT_EXCEEDED");
    }

    function checkStorageBytes(history, maxStorageBytes, extendedRangeBudget) {
        let extended = 0;
        if (extendedRangeBudget) {
            for (const entry of Object.values(history.entries))
                extended += globalThis.CheeseSpanner.utils.watchHistoryStorage.extendedRangeBytes(entry);
        }
        const bytes = backup.byteLength(JSON.stringify(history)) - Math.min(extended, extendedRangeBudget);
        if (bytes > maxStorageBytes) fail("LIMIT_EXCEEDED");
    }

    function deletionBarrier(history, relatedIds) {
        return Math.max(
            number(history.clearedAt),
            number(history.compactedSessionBarrierAt ?? history.sessionResetAt),
            ...relatedIds.map((id) => number(history.tombstones?.[id]))
        );
    }

    function restoredByBarrier(history, record, relatedIds) {
        const barrier = deletionBarrier(history, relatedIds);
        if (!barrier) return false;
        const times = [
            ...knownSessions(record.watch).map((row) => row.enteredAt),
            ...record.chat.messages.map((row) => row.sessionStartedAt || row.at),
        ].filter((at) => at > 0);
        const residual = residualWatch(record.watch);
        if (residual.watchedSeconds || residual.sessions) {
            if (record.firstWatchedAt) times.push(record.firstWatchedAt);
            if (record.lastWatchedAt) times.push(record.lastWatchedAt);
        }
        const representedWatch = sumDaily(knownSessions(record.watch));
        const representedChat = messageDaily(record.chat.messages);
        for (const [date, seconds] of Object.entries(record.watch.dailySeconds))
            if (seconds > (representedWatch[date] || 0)) times.push(Date.parse(`${date}T00:00:00+09:00`));
        for (const [date, count] of Object.entries(record.chat.dailyCounts))
            if (count > (representedChat[date] || 0)) times.push(Date.parse(`${date}T00:00:00+09:00`));
        return !times.length || times.some((at) => at <= barrier);
    }

    function residualWatch(watch) {
        const rows = knownSessions(watch);
        const represented = sumDaily(rows);
        return {
            watchedSeconds: Math.max(0, watch.watchedSeconds - rows.reduce((sum, row) => sum + row.watchedSeconds, 0)),
            sessions: Math.max(0, watch.sessions - rows.length),
            dailySeconds: Object.fromEntries(
                Object.entries(watch.dailySeconds)
                    .map(([date, seconds]) => [date, Math.max(0, seconds - (represented[date] || 0))])
                    .filter(([, seconds]) => seconds > 0)
            ),
        };
    }

    function restoreWatchUnion(a, b, sameResidual = false) {
        const residualA = residualWatch(a);
        const residualB = residualWatch(b);
        if (
            sameResidual &&
            (residualA.watchedSeconds || residualA.sessions || Object.keys(residualA.dailySeconds).length) &&
            (residualB.watchedSeconds || residualB.sessions || Object.keys(residualB.dailySeconds).length) &&
            !equal(residualA, residualB)
        )
            fail();
        const toExact = (watch) => {
            const rows = knownSessions(watch);
            return {
                ...watch,
                watchedSeconds: rows.reduce((sum, row) => sum + row.watchedSeconds, 0),
                sessions: rows.length,
                dailySeconds: sumDaily(rows),
            };
        };
        const merged = mergeWatch(toExact(a), toExact(b));
        if (merged.reason) fail();
        const residual = sameResidual
            ? {
                  watchedSeconds: Math.max(residualA.watchedSeconds, residualB.watchedSeconds),
                  sessions: Math.max(residualA.sessions, residualB.sessions),
                  dailySeconds: maxDaily(residualA.dailySeconds, residualB.dailySeconds),
              }
            : {
                  watchedSeconds: add(residualA.watchedSeconds, residualB.watchedSeconds),
                  sessions: add(residualA.sessions, residualB.sessions),
                  dailySeconds: sumDaily([residualA, residualB]),
              };
        merged.value.watchedSeconds = add(merged.value.watchedSeconds, residual.watchedSeconds);
        merged.value.sessions = add(merged.value.sessions, residual.sessions);
        merged.value.dailySeconds = sumDaily([merged.value, residual]);
        return merged.value;
    }

    function restoreScopes(entry) {
        const saved = entry?.backupRestore;
        if (!saved) return [];
        return (Array.isArray(saved.scopes) ? saved.scopes : [saved]).map((scope) => ({
            ...clone(scope),
            recordId: scope.recordId || entry.id,
        }));
    }

    function mergeRestoreScopes(...entries) {
        const scopes = new Map();
        for (const entry of entries) for (const scope of restoreScopes(entry)) scopes.set(stable(scope), scope);
        return scopes.size ? { scopes: Array.from(scopes.values()) } : undefined;
    }

    function retainUncoveredScopes(state, coversWatch, coversChat) {
        if (!state) return undefined;
        const scopes = clone(state.scopes)
            .map((scope) => ({
                ...scope,
                watch: coversWatch
                    ? {
                          watchedSeconds: 0,
                          dailySeconds: {},
                          sessions: 0,
                          sessionDetails: [],
                          retiredSessionCheckpoints: [],
                          retiredSessionStartedAtBarrier: 0,
                      }
                    : scope.watch,
                chat: coversChat ? { messages: [], dailyCounts: {}, cutoffAt: 0 } : scope.chat,
            }))
            .filter(
                (scope) =>
                    scope.watch.watchedSeconds ||
                    scope.watch.sessions ||
                    knownSessions(scope.watch).length ||
                    Object.values(scope.watch.dailySeconds).some(Boolean) ||
                    scope.chat.messages.length ||
                    Object.values(scope.chat.dailyCounts).some(Boolean)
            );
        return scopes.length ? { scopes } : undefined;
    }

    function scopeForFile(record, barrier, now) {
        const watch = clone(record.watch);
        const residual = residualWatch(watch);
        if (watch.sessionDetails !== null)
            watch.sessionDetails = watch.sessionDetails.filter((row) => row.enteredAt <= barrier);
        watch.retiredSessionCheckpoints = watch.retiredSessionCheckpoints.filter((row) => row.enteredAt <= barrier);
        const rows = knownSessions(watch);
        watch.watchedSeconds = residual.watchedSeconds + rows.reduce((sum, row) => sum + row.watchedSeconds, 0);
        watch.sessions = residual.sessions + rows.length;
        watch.dailySeconds = sumDaily([...rows, residual]);
        // Store only necessary numeric snapshots and IDs. Message bodies and display strings remain in their normal fields.
        for (const row of rows) row.title = "";
        const allMessageCounts = messageDaily(record.chat.messages);
        const messages = record.chat.messages
            .filter((row) => (row.sessionStartedAt || row.at) <= barrier)
            .map(({ id, at, sessionStartedAt }) => ({ id, at, ...(sessionStartedAt ? { sessionStartedAt } : {}) }));
        const dailyCounts = messageDaily(messages);
        for (const [date, count] of Object.entries(record.chat.dailyCounts)) {
            const remaining = count - (allMessageCounts[date] || 0);
            if (remaining > 0 && Date.parse(`${date}T00:00:00+09:00`) <= barrier)
                dailyCounts[date] = (dailyCounts[date] || 0) + remaining;
        }
        return { at: now, recordId: record.id, watch, chat: { messages, dailyCounts, cutoffAt: record.chat.cutoffAt } };
    }

    function activeScopeGroups(scopes) {
        const groups = new Map();
        for (const scope of scopes) {
            const previous = groups.get(scope.recordId);
            if (!previous) {
                groups.set(scope.recordId, clone(scope));
                continue;
            }
            previous.watch = restoreWatchUnion(previous.watch, scope.watch, true);
            const oldCounts = messageDaily(previous.chat.messages);
            const nextCounts = messageDaily(scope.chat.messages);
            const messages = new Map([...previous.chat.messages, ...scope.chat.messages].map((row) => [row.id, row]));
            const dailyCounts = messageDaily(Array.from(messages.values()));
            for (const date of new Set([
                ...Object.keys(previous.chat.dailyCounts),
                ...Object.keys(scope.chat.dailyCounts),
            ])) {
                const a = Math.max(0, (previous.chat.dailyCounts[date] || 0) - (oldCounts[date] || 0));
                const b = Math.max(0, (scope.chat.dailyCounts[date] || 0) - (nextCounts[date] || 0));
                if (a && b && a !== b) fail();
                dailyCounts[date] = (dailyCounts[date] || 0) + Math.max(a, b);
            }
            previous.chat = {
                messages: Array.from(messages.values()),
                dailyCounts,
                cutoffAt: Math.max(previous.chat.cutoffAt, scope.chat.cutoffAt),
            };
        }
        return Array.from(groups.values());
    }

    function restoreAfterBarrier(original, retained, cutoffAt) {
        // Different confirmations authorize different snapshots at different times. Filter before unioning
        // their stable IDs; never promote an old scope to another file's newer restoration timestamp.
        const scopes = restoreScopes(original).filter((scope) => scope.at >= cutoffAt);
        if (!scopes.length) return retained;
        const now = Math.max(Date.now(), ...scopes.map((scope) => scope.at));
        const originalProjection = backup.projectStoredRecord(original, { now });
        const metadata = Object.fromEntries(
            [
                "id",
                "channelId",
                "liveId",
                "title",
                "channelName",
                "titleHistory",
                "liveOpenDate",
                "liveUrl",
                "thumbnailUrl",
                "replayVideoNo",
            ].map((key) => [key, originalProjection[key]])
        );
        const cutoffs = {
            activityCutoffAt: number(original.activityCutoffAt),
            chatCutoffAt: number(original.chatCutoffAt ?? original.activityCutoffAt),
        };
        const base = retained || {
            ...metadata,
            ...cutoffs,
            retiredSessionStartedAtBarrier: originalProjection.watch.retiredSessionStartedAtBarrier,
        };
        const current = backup.projectStoredRecord(base, { now });
        const currentSessions = new Map(knownSessions(originalProjection.watch).map((row) => [row.id, row]));
        const available = new Map(
            (original.activities || []).filter((row) => row.kind === "chat").map((row) => [row.id, row])
        );
        const messages = new Map(current.chat.messages.map((row) => [row.id, row]));
        const residualDailyCounts = {};
        for (const scope of activeScopeGroups(scopes)) {
            const restoredWatch = clone(scope.watch);
            for (const row of knownSessions(restoredWatch)) row.title = currentSessions.get(row.id)?.title || "";
            current.watch = restoreWatchUnion(current.watch, restoredWatch);
            const protectedMessages = scope.chat.messages.map((row) => available.get(row.id)).filter(Boolean);
            for (const { id, at, text, sessionStartedAt } of protectedMessages) {
                if (!messages.has(id))
                    messages.set(id, { id, at, text, ...(sessionStartedAt ? { sessionStartedAt } : {}) });
            }
            const protectedCounts = messageDaily(protectedMessages);
            for (const [date, count] of Object.entries(scope.chat.dailyCounts))
                residualDailyCounts[date] =
                    (residualDailyCounts[date] || 0) + Math.max(0, count - (protectedCounts[date] || 0));
            current.chat.cutoffAt = Math.max(current.chat.cutoffAt, scope.chat.cutoffAt);
        }
        current.chat.messages = Array.from(messages.values());
        current.chat.dailyCounts = messageDaily(current.chat.messages);
        for (const [date, count] of Object.entries(residualDailyCounts))
            current.chat.dailyCounts[date] = (current.chat.dailyCounts[date] || 0) + count;
        const sessions = knownSessions(current.watch);
        const first = [
            ...sessions.map((row) => row.enteredAt),
            ...current.chat.messages.map((row) => row.sessionStartedAt || row.at),
        ].filter(Boolean);
        current.firstWatchedAt = first.length ? Math.min(...first) : original.firstWatchedAt || 0;
        current.lastWatchedAt = Math.max(
            0,
            ...sessions.map((row) => row.leftAt),
            ...current.chat.messages.map((row) => row.at)
        );
        const out = toStored(current, retained || cutoffs);
        if (!out) fail();
        out.backupRestore = { scopes };
        return out;
    }

    // 세션·활동 갱신은 기존 복원 범위를 현재 보관 한도에 맞게 줄일 수만 있다.
    function keepsRestoreScopes(before, after) {
        if (!after.backupRestore) return false;
        const expected = { ...after, backupRestore: before.backupRestore };
        compactRestoreScope(expected);
        return equal(expected.backupRestore.scopes, restoreScopes(after));
    }

    function compactRestoreScope(entry) {
        if (!entry?.backupRestore) return;
        const details = new Set((entry.sessionDetails || []).map((row) => row.id));
        const retired = new Map((entry.retiredSessionCheckpoints || []).map((row) => [row.id, row]));
        const messageIds = new Set((entry.activities || []).filter((row) => row.kind === "chat").map((row) => row.id));
        const scopes = restoreScopes(entry);
        for (const scope of scopes) {
            const checkpoints = new Map();
            for (const row of [...(scope.watch.sessionDetails || []), ...scope.watch.retiredSessionCheckpoints]) {
                if (details.has(row.id) || !retired.has(row.id)) continue;
                const checkpoint = { ...row, checkpointedAt: retired.get(row.id).checkpointedAt };
                delete checkpoint.watchedRanges;
                checkpoints.set(row.id, checkpoint);
            }
            if (scope.watch.sessionDetails !== null)
                scope.watch.sessionDetails = scope.watch.sessionDetails.filter((row) => details.has(row.id));
            scope.watch.retiredSessionCheckpoints = Array.from(checkpoints.values());
            scope.chat.messages = scope.chat.messages.filter((row) => messageIds.has(row.id));
        }
        entry.backupRestore = { scopes };
    }

    function groupByTarget(values, targetOf) {
        const groups = new Map();
        for (const value of values) {
            const target = targetOf(value);
            if (!groups.has(target)) groups.set(target, []);
            groups.get(target).push(value);
        }
        return groups;
    }

    function mergeBackup(
        rawHistory,
        rawBackup,
        { now = Date.now(), maxStorageBytes = DEFAULT_MAX_STORAGE_BYTES, extendedRangeBudget = 0, prepareHistory } = {}
    ) {
        const file = backup.validateBackup(rawBackup, { now });
        if (rawHistory !== undefined && (!rawHistory || typeof rawHistory !== "object" || Array.isArray(rawHistory)))
            fail();
        let history = clone(rawHistory || {});
        const rawEntries =
            history.entries === undefined
                ? []
                : Array.isArray(history.entries)
                  ? history.entries
                  : Object.values(history.entries);
        history.entries = Object.fromEntries(rawEntries.map((row) => [row.id, row]));
        if (Object.keys(history.entries).length !== rawEntries.length) fail();
        history.recordAliases = history.recordAliases || {};
        const canonicalIds = file.records.map((row) => resolve(history, row.id));
        // 파일의 별칭 출처는 파일 안의 방송 ID와 겹칠 수 없고 대상 ID도 유일해야 한다.
        // 병합 전에 한 번씩 묶어 각 방송에서 원본과 별칭 전체를 다시 훑지 않는다.
        const fileIds = groupByTarget(canonicalIds, (id) => id);
        const fileAliases = groupByTarget(file.recordAliases, (alias) => alias.targetRecordId);
        const localIds = groupByTarget(Object.keys(history.entries), (id) => resolve(history, id));
        const localAliases = groupByTarget(Object.keys(history.recordAliases), (sourceId) =>
            resolve(history, sourceId)
        );
        const items = [];
        let changed = false;
        for (let index = 0; index < file.records.length; index++) {
            const record = file.records[index];
            const id = canonicalIds[index];
            const aliases = fileAliases.get(record.id) || [];
            let reason = !id || fileIds.get(id).length > 1 ? "identity-conflict" : null;
            const related = new Set([record.id, id, ...aliases.map((row) => row.sourceRecordId)]);
            for (const alias of aliases) {
                const target = resolve(history, alias.sourceRecordId);
                if (target !== alias.sourceRecordId && target !== id) reason = "identity-conflict";
            }
            for (const key of localIds.get(id) || []) related.add(key);
            // 파일의 별칭은 다른 탭의 미확정 세션을 대신 확인할 수 없다.
            if ([...related].some((key) => history.pendingEntries?.[key])) reason = "ambiguous-history";
            const currentIds = [...related].filter((key) => Object.hasOwn(history.entries, key));
            if (
                currentIds.some(
                    (key) =>
                        liveIdConflict(id, history.entries[key]) || (key !== id && hasDonations(history.entries[key]))
                )
            )
                reason = "identity-conflict";
            let value = clone(record);
            if (id && id !== record.id) {
                value.id = id;
                value.liveId = id.startsWith("live:") ? id.slice(5) : "";
            }
            let currentProjection;
            if (!reason) {
                const currentProjections = currentIds.map((currentId) =>
                    projection(history.entries[currentId], id, now)
                );
                if (currentIds.length === 1) currentProjection = currentProjections[0];
                // A verified alias identifies the broadcast, not the origin of already compacted totals.
                // Equal numbers on two different stored rows cannot prove that their residuals are duplicates.
                if (
                    currentProjections.length > 1 &&
                    currentProjections.some(
                        (row) => !fullyRepresentedWatch(row.watch) || !fullyRepresentedChat(row.chat)
                    )
                )
                    reason = "ambiguous-history";
                for (const [index, current] of currentProjections.entries()) {
                    if (reason) break;
                    if (
                        (record.id !== id || currentIds[index] !== id || currentIds.length > 1) &&
                        current.replayVideoNo &&
                        value.replayVideoNo &&
                        current.replayVideoNo !== value.replayVideoNo
                    ) {
                        reason = "identity-conflict";
                        break;
                    }
                    const result = mergeProjection(current, value, now);
                    if (result.reason) {
                        reason = result.reason;
                        break;
                    }
                    if (aliasRestoresExtra(history, currentIds[index], value, result.value, now)) {
                        reason = "ambiguous-history";
                        break;
                    }
                    value = result.value;
                }
            }
            if (
                !reason &&
                !history.entries[id]?.channelId &&
                aliasChannelConflict(history.recordAliases, id, value.channelId, localAliases.get(id) || [])
            )
                reason = "identity-conflict";
            const aliasChanges = aliases.some((alias) => resolve(history, alias.sourceRecordId) !== id);
            const unchanged =
                !reason &&
                currentIds.length === 1 &&
                currentIds[0] === id &&
                !aliasChanges &&
                equal(currentProjection, value);
            let stored;
            if (!reason && !unchanged) {
                const sources = currentIds.map((key) => history.entries[key]);
                const previous = history.entries[id] || (sources.length === 1 ? sources[0] : null);
                stored = toStored(value, previous, sources);
                if (!stored) reason = "identity-conflict";
            }
            const disposition = reason ? "skipped" : unchanged ? "unchanged" : currentIds.length ? "updated" : "added";
            const applies = Boolean(stored);
            const restoresDeleted = applies && restoredByBarrier(history, record, [...related]);
            items.push({
                recordId: record.id,
                title: record.title,
                channelName: record.channelName,
                disposition,
                restoresDeleted,
                reason,
            });
            if (!applies) continue;
            let restoredScopes = mergeRestoreScopes(...currentIds.map((key) => history.entries[key]));
            history.entries[id] = stored;
            if (restoresDeleted) {
                const incomingScope = scopeForFile(record, deletionBarrier(history, [...related]), now);
                // A file may cover the complete watch snapshot while containing only some current chats,
                // or vice versa. Replace only the covered permission; preserve the other part's original time.
                const uncoveredScopes = retainUncoveredScopes(
                    restoredScopes,
                    equal(watchValue(record.watch), watchValue(value.watch)),
                    equal(chatValue(record.chat), chatValue(value.chat))
                );
                restoredScopes = mergeRestoreScopes(
                    { id, backupRestore: uncoveredScopes },
                    {
                        id: record.id,
                        backupRestore: incomingScope,
                    }
                );
            }
            if (restoredScopes) history.entries[id].backupRestore = restoredScopes;
            for (const key of currentIds) if (key !== id) delete history.entries[key];
            for (const alias of aliases)
                if (!Object.hasOwn(history.recordAliases, alias.sourceRecordId)) {
                    // The source's local tombstone predates this first local alias, so it deleted only that
                    // provisional session. It is recorded as already settled (as migrateRecordId does) so a later
                    // migration does not apply it to the whole live record. Only the local value is used: the file
                    // cannot settle or lower a local deletion barrier.
                    const sourceBarrierAt = number(history.tombstones?.[alias.sourceRecordId]);
                    history.recordAliases[alias.sourceRecordId] =
                        sourceBarrierAt > 0
                            ? { targetRecordId: id, migratedAt: alias.migratedAt, sourceBarrierAt }
                            : { targetRecordId: id, migratedAt: alias.migratedAt };
                }
            changed = true;
        }
        if (changed) {
            history.version = Math.max(number(history.version), 3);
            history.updatedAt = Math.max(now, number(history.updatedAt) + 1);
            // 정규화로 초과분이 잘리기 전에 건수를 확인한다. 바이트는 미리보기와
            // 승인 모두 워커가 실제로 쓸 형식으로 계산한다.
            checkCounts(history);
            if (prepareHistory) history = prepareHistory(history);
            checkStorageBytes(history, maxStorageBytes, extendedRangeBudget);
        }
        const summary = {
            ...backup.summarizeBackup(file),
            added: 0,
            updated: 0,
            unchanged: 0,
            skipped: 0,
            restored: 0,
        };
        for (const item of items) {
            summary[item.disposition]++;
            if (item.restoresDeleted) summary.restored++;
        }
        const confirmationMeaning = stable({
            clearedAt: history.clearedAt || 0,
            compactedSessionBarrierAt: history.compactedSessionBarrierAt || history.sessionResetAt || 0,
            tombstones: rawHistory?.tombstones || {},
            items: items.map((item, index) => ({
                recordId: item.recordId,
                targetId: canonicalIds[index],
                reason: item.reason,
                restoresDeleted: item.restoresDeleted,
                disposition:
                    item.disposition === "updated" || item.disposition === "unchanged" ? "existing" : item.disposition,
            })),
        });
        return { history: changed ? history : clone(rawHistory || {}), changed, summary, items, confirmationMeaning };
    }

    globalThis.CheeseSpannerWatchHistoryBackupMerge = Object.freeze({
        mergeBackup,
        restoreAfterBarrier,
        compactRestoreScope,
        keepsRestoreScopes,
        mergeRestoreScopes,
        DEFAULT_MAX_STORAGE_BYTES,
    });
})();
