/**
 * shared/watchHistoryStore.js — background service worker가 단독으로 소유하는 시청 기록 mutation 코어.
 * DOM에 의존하지 않으며, 동일 세션의 절대값 스냅샷을 멱등 병합하고 bounded 삭제·ID migration barrier를 유지한다.
 */
(() => {
    "use strict";

    const MESSAGE_TYPE = "cheese-spanner:watch-history-mutation";
    const MESSAGE_VERSION = 1;
    const HISTORY_VERSION = 3;
    const HISTORY_MAX_ENTRIES = 2000;
    const RECENT_MIN_RECORDS = 128;
    const RECENT_MAX_LENGTH = 128 * 1024;
    const EVICTION_BATCH = 16;
    const HISTORY_MAX_SESSION_DETAILS_PER_ENTRY = 300;
    const HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY = 1000;
    const HISTORY_MAX_TOMBSTONES = 2000;
    const HISTORY_MAX_RECORD_ALIASES = 2000;
    const TITLE_HISTORY_MAX = 20;
    const MAX_ENTRY_IDS_PER_MUTATION = 2000;
    const MAX_STRING_LENGTH = 2000;
    const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
    const MAX_ACTIVITIES_PER_ENTRY = 500;
    const MAX_ACTIVITIES_TOTAL = 3000;
    const DAY_SECONDS = 86400;
    const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
    const utils = globalThis.CheeseSpanner.utils;
    const STORAGE_KEY = utils.watchHistoryStorage.key;
    const { maxSnapshotRanges, maxSessionRanges } = utils.watchHistoryStorage;

    function compactString(value, maxLength = MAX_STRING_LENGTH) {
        return String(value ?? "")
            .trim()
            .slice(0, maxLength);
    }

    function finiteNumber(value, fallback = 0) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    }

    function normalizeTimestamp(value, { required = false, now = Date.now() } = {}) {
        const parsed = Math.round(finiteNumber(value));
        if (parsed <= 0) {
            if (required) throw new Error("watch history timestamp is required");
            return 0;
        }
        if (parsed > now + MAX_FUTURE_SKEW_MS) throw new Error("watch history timestamp is in the future");
        return parsed;
    }

    function normalizeRecordId(value) {
        const id = String(value ?? "").trim();
        if (!utils.watchHistoryStorage.validRecordId(id)) {
            throw new Error("invalid watch history record id");
        }
        return id;
    }

    function tryNormalizeRecordId(value) {
        try {
            return normalizeRecordId(value);
        } catch {
            return "";
        }
    }

    function createRecordMap(rows = []) {
        const map = Object.create(null);
        for (const [key, value] of rows) map[key] = value;
        return map;
    }

    function normalizeChannelId(value) {
        if (typeof utils.normalizeChzzkChannelId !== "function") return "";
        return utils.normalizeChzzkChannelId(value);
    }

    function normalizeEntryLiveUrl(source, channelId) {
        const canonicalUrl = typeof utils.buildChzzkLiveUrl === "function" ? utils.buildChzzkLiveUrl(channelId) : "";
        if (canonicalUrl) return canonicalUrl;
        return typeof utils.normalizeChzzkLiveUrl === "function" ? utils.normalizeChzzkLiveUrl(source?.liveUrl) : "";
    }

    function normalizeSessionId(value) {
        const id = compactString(value, 160);
        if (!id) throw new Error("invalid watch history session id");
        return id;
    }

    function fallbackMergeWatchRanges(value) {
        const rows = (Array.isArray(value) ? value : [])
            .map((range) => ({
                startAt: Math.round(finiteNumber(range?.startAt)),
                endAt: Math.round(finiteNumber(range?.endAt)),
            }))
            .filter((range) => range.startAt > 0 && range.endAt > range.startAt)
            .sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
        const merged = [];
        for (const row of rows) {
            const last = merged[merged.length - 1];
            if (!last || row.startAt > last.endAt) merged.push(row);
            else last.endAt = Math.max(last.endAt, row.endAt);
        }
        return merged;
    }

    function mergeRanges(value, limit = maxSessionRanges) {
        const merge = typeof utils.mergeWatchRanges === "function" ? utils.mergeWatchRanges : fallbackMergeWatchRanges;
        return merge((Array.isArray(value) ? value : []).slice(-2 * maxSessionRanges)).slice(-limit);
    }

    function normalizeSessionRanges(source, now = Date.now()) {
        if (typeof utils.normalizeSessionWatchRanges === "function")
            return utils.normalizeSessionWatchRanges(source, { now });
        const lower = Math.max(0, finiteNumber(source.enteredAt));
        const upper = Math.min(now + MAX_FUTURE_SKEW_MS, finiteNumber(source.leftAt) || now);
        return mergeRanges(source.watchedRanges)
            .map((range) => ({ startAt: Math.max(lower, range.startAt), endAt: Math.min(upper, range.endAt) }))
            .filter(
                (range) =>
                    range.startAt > 0 && range.endAt > range.startAt && range.endAt - range.startAt <= 366 * 86400000
            );
    }

    function normalizeDailySeconds(value) {
        const out = {};
        if (!value || typeof value !== "object" || Array.isArray(value)) return out;
        for (const [dateKey, rawSeconds] of Object.entries(value).slice(0, 400)) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
            const seconds = Math.max(0, Math.round(finiteNumber(rawSeconds)));
            if (seconds > 0) out[dateKey] = seconds;
        }
        return out;
    }

    function mergeDailyMax(target, source) {
        const out = { ...normalizeDailySeconds(target) };
        for (const [dateKey, seconds] of Object.entries(normalizeDailySeconds(source))) {
            out[dateKey] = Math.max(finiteNumber(out[dateKey]), seconds);
        }
        return out;
    }

    function getKstDayNumber(timestamp) {
        return Math.floor((timestamp + KST_OFFSET_MS) / (DAY_SECONDS * 1000));
    }

    // The session max-merge keeps the largest snapshot forever, so incoming totals are bounded to the KST days the
    // session covers before the first write. The bound is per day, not the exact span: watch time is counted on the
    // monotonic clock while enteredAt/leftAt come from the wall clock, which can be adjusted during a session.
    function boundSessionSeconds(enteredAt, leftAt, watchedSeconds, dailySeconds) {
        const firstDay = getKstDayNumber(enteredAt);
        const lastDay = getKstDayNumber(leftAt);
        const bounded = {};
        for (const [dateKey, seconds] of Object.entries(dailySeconds)) {
            const dayStartUtc = Date.parse(`${dateKey}T00:00:00Z`);
            // Date.parse rolls impossible dates such as 06-31 into the next month.
            if (!Number.isFinite(dayStartUtc) || new Date(dayStartUtc).toISOString().slice(0, 10) !== dateKey) continue;
            const day = dayStartUtc / (DAY_SECONDS * 1000);
            if (day >= firstDay && day <= lastDay) bounded[dateKey] = Math.min(seconds, DAY_SECONDS);
        }
        return {
            watchedSeconds: Math.min(watchedSeconds, (lastDay - firstDay + 1) * DAY_SECONDS),
            dailySeconds: bounded,
        };
    }

    function normalizeTitleHistory(value, channelName = "", now = Date.now()) {
        if (typeof utils.normalizeTitleHistory === "function") {
            return utils.normalizeTitleHistory(value, channelName, TITLE_HISTORY_MAX, now);
        }
        return (Array.isArray(value) ? value : [])
            .slice(-200)
            .map((row) => ({
                title: compactString(row?.title, 500),
                firstSeenAt: Math.max(0, Math.round(finiteNumber(row?.firstSeenAt))),
                lastSeenAt: Math.max(0, Math.round(finiteNumber(row?.lastSeenAt))),
            }))
            .filter((row) => row.title)
            .slice(-TITLE_HISTORY_MAX);
    }

    function mergeTitleHistory(existing, incoming) {
        return collectTitles([...utils.storedTitleHistory(existing), ...utils.storedTitleHistory(incoming)]);
    }

    function collectTitles(rows) {
        const byTitle = new Map();
        for (const row of rows) {
            const previous = byTitle.get(row.title);
            if (!previous) {
                byTitle.set(row.title, { ...row });
                continue;
            }
            previous.firstSeenAt = Math.min(
                previous.firstSeenAt || row.firstSeenAt,
                row.firstSeenAt || previous.firstSeenAt
            );
            previous.lastSeenAt = Math.max(previous.lastSeenAt, row.lastSeenAt);
        }
        return Array.from(byTitle.values())
            .sort((a, b) => a.firstSeenAt - b.firstSeenAt || a.lastSeenAt - b.lastSeenAt)
            .slice(-TITLE_HISTORY_MAX);
    }

    function normalizeEntryPatch(value = {}, now) {
        const source = value && typeof value === "object" ? value : {};
        const channelId = normalizeChannelId(source.channelId);
        return {
            channelId,
            liveId: compactString(source.liveId, 240),
            title: compactString(source.title, 500),
            channelName: compactString(source.channelName, 240),
            thumbnailUrl: utils.normalizeHistoryThumbnailUrl(source.thumbnailUrl),
            liveOpenDate: compactString(source.liveOpenDate, 240),
            liveUrl: normalizeEntryLiveUrl(source, channelId),
            firstWatchedAt: utils.normalizeWatchMetadataTime(source.firstWatchedAt, now),
            lastWatchedAt: utils.normalizeWatchMetadataTime(source.lastWatchedAt, now),
            titleHistory: normalizeTitleHistory(
                source.titleHistory,
                source.channelName,
                Number.isFinite(now) ? now : Date.now()
            ).map((row) => {
                const firstSeenAt = utils.normalizeWatchMetadataTime(row.firstSeenAt, now);
                const lastSeenAt = utils.normalizeWatchMetadataTime(row.lastSeenAt, now);
                const seenAt = firstSeenAt || lastSeenAt || (Number.isFinite(now) ? now : Date.now());
                return { ...row, firstSeenAt: seenAt, lastSeenAt: Math.max(seenAt, lastSeenAt) };
            }),
        };
    }

    function normalizeSessionSnapshot(value, now) {
        const source = value && typeof value === "object" ? value : {};
        const enteredAt = normalizeTimestamp(source.enteredAt, { required: true, now });
        const leftAt = Math.max(enteredAt, normalizeTimestamp(source.leftAt, { now }) || enteredAt);
        const seconds = boundSessionSeconds(
            enteredAt,
            leftAt,
            Math.max(0, Math.round(finiteNumber(source.watchedSeconds))),
            normalizeDailySeconds(source.dailySeconds)
        );
        return {
            id: normalizeSessionId(source.id),
            title: compactString(source.title, 500),
            enteredAt,
            leftAt,
            watchedSeconds: seconds.watchedSeconds,
            dailySeconds: seconds.dailySeconds,
            // 탭의 한 번 전송량은 병합 전에 제한한다. 이전에 수신한 구간은 여기서 자르지 않는다.
            watchedRanges: normalizeSessionRanges(
                {
                    enteredAt,
                    leftAt,
                    watchedRanges: Array.isArray(source.watchedRanges)
                        ? source.watchedRanges.slice(-maxSnapshotRanges)
                        : [],
                },
                now
            ),
            closed: source.closed === true,
        };
    }

    // Incoming rows pass the writer's clock; stored rows were bounded when written and are not cut by a clock that went back.
    function normalizeActivities(value, now = Number.POSITIVE_INFINITY) {
        const byId = new Map();
        for (const row of (Array.isArray(value) ? value : []).slice(-MAX_ACTIVITIES_PER_ENTRY)) {
            if (!row || !["chat", "donation"].includes(row.kind)) continue;
            if (!Number.isSafeInteger(row.at) || row.at < Date.UTC(2020, 0, 1) || row.at > now + MAX_FUTURE_SKEW_MS)
                continue;
            const id = compactString(row.id, 180);
            const match = id.match(/^([A-Za-z0-9_-]{1,128}):(\d{13}):(1|10)$/);
            if (!match || Number(match[2]) !== row.at || (match[3] === "1") !== (row.kind === "chat")) continue;
            if (typeof row.text !== "string") continue;
            if (row.kind === "donation" && (!Number.isSafeInteger(row.amount) || row.amount <= 0)) continue;
            byId.set(id, {
                id,
                at: row.at,
                kind: row.kind,
                text: row.text.slice(0, 400),
                amount: row.kind === "donation" ? row.amount : 0,
                ...(Number.isSafeInteger(row.sessionStartedAt) &&
                row.sessionStartedAt > 0 &&
                row.sessionStartedAt <= row.at
                    ? { sessionStartedAt: row.sessionStartedAt }
                    : {}),
            });
        }
        return Array.from(byId.values()).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    }

    function normalizeActivityDaily(value) {
        const out = {};
        for (const [date, counts] of Object.entries(value && typeof value === "object" ? value : {}).slice(-400)) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
            out[date] = {};
            for (const key of ["chatCount", "donationCount", "donationCheese"]) {
                out[date][key] = Number.isSafeInteger(counts?.[key]) && counts[key] >= 0 ? counts[key] : 0;
            }
        }
        return out;
    }

    function countActivity(daily, activity) {
        const date = utils.getKstDateKey(activity.at);
        const counts = daily[date] || (daily[date] = { chatCount: 0, donationCount: 0, donationCheese: 0 });
        if (activity.kind === "chat") counts.chatCount += 1;
        else {
            counts.donationCount += 1;
            counts.donationCheese = Math.min(Number.MAX_SAFE_INTEGER, counts.donationCheese + activity.amount);
        }
    }

    function getActivityCutoff(entry, kind) {
        return kind === "chat" && Object.hasOwn(entry, "chatCutoffAt")
            ? finiteNumber(entry.chatCutoffAt)
            : finiteNumber(entry.activityCutoffAt);
    }

    function retireActivity(entry, activity) {
        const key =
            activity.kind === "chat" && Object.hasOwn(entry, "chatCutoffAt") ? "chatCutoffAt" : "activityCutoffAt";
        entry[key] = Math.max(finiteNumber(entry[key]), activity.at);
    }

    function mergeActivities(entry, activities, session) {
        // Provisional records deliberately wait for a verified live ID before accepting activity.
        if (!entry.id.startsWith("live:") || !activities.length) return;
        const previous = normalizeActivities(entry.activities);
        const byId = new Map(previous.map((row) => [row.id, row]));
        const daily = normalizeActivityDaily(entry.activityDaily);
        for (const activity of activities) {
            if (activity.at < session.enteredAt || activity.at > session.leftAt + MAX_FUTURE_SKEW_MS) continue;
            if (activity.at <= getActivityCutoff(entry, activity.kind) || byId.has(activity.id)) continue;
            byId.set(activity.id, { ...activity, sessionStartedAt: session.enteredAt });
            countActivity(daily, activity);
        }
        const rows = Array.from(byId.values()).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
        const retired = rows.slice(0, Math.max(0, rows.length - MAX_ACTIVITIES_PER_ENTRY));
        entry.activityCutoffAt = finiteNumber(entry.activityCutoffAt);
        for (const activity of retired) retireActivity(entry, activity);
        entry.activities = rows.slice(-MAX_ACTIVITIES_PER_ENTRY);
        entry.activityDaily = daily;
    }

    function pruneActivityTranscripts(entries, limit = MAX_ACTIVITIES_TOTAL) {
        const rows = Object.values(entries).flatMap((entry) =>
            (entry.activities || []).map((activity) => ({ entry, activity }))
        );
        if (rows.length <= limit) return;
        rows.sort((a, b) => b.activity.at - a.activity.at || a.activity.id.localeCompare(b.activity.id));
        const retiredByEntry = new Map();
        for (const { entry, activity } of rows.slice(limit)) {
            if (!retiredByEntry.has(entry)) {
                // 다른 방송에서도 채팅이 밀려날 수 있다. 저장이 실패해도 이전 스냅샷은 그대로 둔다.
                entries[entry.id] = { ...entry };
                retiredByEntry.set(entry, new Set());
            }
            retiredByEntry.get(entry).add(activity.id);
            retireActivity(entries[entry.id], activity);
        }
        for (const [previous, ids] of retiredByEntry) {
            const entry = entries[previous.id];
            entry.activities = entry.activities.filter((row) => !ids.has(row.id));
            globalThis.CheeseSpannerWatchHistoryBackupMerge?.compactRestoreScope(entry);
        }
    }

    function normalizeMutation(value, now = Date.now()) {
        if (!value || typeof value !== "object") throw new Error("watch history mutation is required");
        const kind = compactString(value.kind, 80);

        if (kind === "upsertSessionSnapshot" || kind === "appendActivities") {
            const activities = normalizeActivities(value.activities, now);
            if (kind === "appendActivities" && !String(value.recordId).startsWith("live:")) {
                throw new Error("activity requires a verified live record id");
            }
            if (kind === "appendActivities" && !activities.length) throw new Error("activity is required");
            const session = normalizeSessionSnapshot(value.session, now);
            const operation = {
                kind,
                recordId: normalizeRecordId(value.recordId),
                entry: normalizeEntryPatch(value.entry, now),
                session,
                activities,
            };
            // 정상적인 전송은 항상 최근 200개뿐이다. 보충 구간도 동일한 세션 시각과
            // 보관 한도로 검사한다. 단독으로 시간을 늘리거나 별도 세션을 만들지 않는다.
            if (kind === "upsertSessionSnapshot" && Array.isArray(value.earlierRanges)) {
                operation.earlierRanges = normalizeSessionRanges(
                    { ...session, watchedRanges: value.earlierRanges.slice(-(maxSessionRanges - maxSnapshotRanges)) },
                    now
                );
            }
            return operation;
        }
        if (kind === "migrateRecordId") {
            const sourceRecordId = normalizeRecordId(value.sourceRecordId);
            const targetRecordId = normalizeRecordId(value.targetRecordId);
            if (sourceRecordId === targetRecordId) throw new Error("record migration target must be different");
            if (!sourceRecordId.startsWith("channel:") || !targetRecordId.startsWith("live:")) {
                throw new Error("invalid record migration direction");
            }
            return { kind, sourceRecordId, targetRecordId };
        }
        if (kind === "setReplayVideoNo") {
            const videoNo = String(value.videoNo ?? "").trim();
            if (!/^[1-9]\d{0,14}$/.test(videoNo)) throw new Error("replay video number is required");
            return { kind, recordId: normalizeRecordId(value.recordId), videoNo };
        }
        if (kind === "deleteEntries") {
            const entryIds = Array.from(new Set(Array.isArray(value.entryIds) ? value.entryIds : []))
                .slice(0, MAX_ENTRY_IDS_PER_MUTATION)
                .map(normalizeRecordId);
            if (!entryIds.length) throw new Error("watch history entry ids are required");
            return {
                kind,
                entryIds,
                cutoffAt: normalizeTimestamp(value.cutoffAt, { required: true, now }),
            };
        }
        if (kind === "replaceDonationMonths") {
            return { kind, snapshot: globalThis.CheeseSpannerDonationHistory.normalizeSnapshot(value.snapshot, now) };
        }
        if (kind === "clearHistory" || kind === "clearDonationImport") {
            return {
                kind,
                cutoffAt: normalizeTimestamp(value.cutoffAt, { required: true, now }),
            };
        }
        throw new Error("unsupported watch history mutation");
    }

    function cloneSession(value) {
        const source = value && typeof value === "object" ? value : {};
        return {
            ...source,
            title: compactString(source.title, 500),
            dailySeconds: normalizeDailySeconds(source.dailySeconds),
            // A stored session keeps ranges up to its own end even when the device clock is now earlier.
            watchedRanges: normalizeSessionRanges(source, Math.max(Date.now(), finiteNumber(source.leftAt))),
        };
    }

    function cloneRetiredSessionCheckpoint(value) {
        const source = value && typeof value === "object" ? value : {};
        const id = compactString(source.id, 160);
        if (!id) return null;
        const enteredAt = Math.max(0, Math.round(finiteNumber(source.enteredAt)));
        return {
            id,
            title: compactString(source.title, 500),
            enteredAt,
            leftAt: Math.max(enteredAt, Math.round(finiteNumber(source.leftAt))),
            watchedSeconds: Math.max(0, Math.round(finiteNumber(source.watchedSeconds))),
            dailySeconds: normalizeDailySeconds(source.dailySeconds),
            closed: source.closed === true,
            checkpointedAt: Math.max(
                enteredAt,
                Math.round(finiteNumber(source.checkpointedAt, source.leftAt || enteredAt))
            ),
        };
    }

    function mergeRetiredSessionCheckpoint(previous, incoming) {
        if (!previous) return incoming;
        return {
            ...previous,
            title: incoming.title || previous.title,
            enteredAt: Math.min(previous.enteredAt || incoming.enteredAt, incoming.enteredAt || previous.enteredAt),
            leftAt: Math.max(previous.leftAt, incoming.leftAt),
            watchedSeconds: Math.max(previous.watchedSeconds, incoming.watchedSeconds),
            dailySeconds: mergeDailyMax(previous.dailySeconds, incoming.dailySeconds),
            closed: previous.closed === true || incoming.closed === true,
            checkpointedAt: Math.max(previous.checkpointedAt, incoming.checkpointedAt),
        };
    }

    function normalizeRetiredSessionCheckpoints(value, { retainOverflow = false, retiring = false } = {}) {
        const byId = new Map();
        for (const rawCheckpoint of Array.isArray(value) ? value : []) {
            const checkpoint = cloneRetiredSessionCheckpoint(rawCheckpoint);
            if (!checkpoint) continue;
            // 구형 저장값에 남은 상세 구간은 이관 중 버리지 않는다. 새 체크포인트에는 추가하지 않는다.
            if (!retiring && Array.isArray(rawCheckpoint.watchedRanges))
                checkpoint.watchedRanges = normalizeSessionRanges(
                    rawCheckpoint,
                    Math.max(Date.now(), checkpoint.leftAt)
                );
            byId.set(checkpoint.id, mergeRetiredSessionCheckpoint(byId.get(checkpoint.id), checkpoint));
        }
        const rows = Array.from(byId.values()).sort((a, b) => b.checkpointedAt - a.checkpointedAt);
        return retainOverflow ? rows : rows.slice(0, HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY);
    }

    function upsertRetiredSessionCheckpoint(value, session, checkpointedAt) {
        const checkpoint = cloneRetiredSessionCheckpoint({ ...session, checkpointedAt });
        if (!checkpoint) {
            return { checkpoints: normalizeRetiredSessionCheckpoints(value), evicted: [] };
        }
        const rows = normalizeRetiredSessionCheckpoints(value);
        const index = rows.findIndex((row) => row.id === checkpoint.id);
        if (index >= 0) rows[index] = mergeRetiredSessionCheckpoint(rows[index], checkpoint);
        else rows.push(checkpoint);
        rows.sort((a, b) => b.checkpointedAt - a.checkpointedAt);
        return {
            checkpoints: rows.slice(0, HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY),
            evicted: rows.slice(HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY),
        };
    }

    function extendRetiredSessionStartedAtBarrier(value, evictedSessions) {
        return (Array.isArray(evictedSessions) ? evictedSessions : []).reduce(
            (barrier, session) => Math.max(barrier, finiteNumber(session?.enteredAt)),
            Math.max(0, Math.round(finiteNumber(value)))
        );
    }

    function upsertEntryRetiredSessionCheckpoint(entry, session, checkpointedAt) {
        const outcome = upsertRetiredSessionCheckpoint(entry.retiredSessionCheckpoints, session, checkpointedAt);
        entry.retiredSessionCheckpoints = outcome.checkpoints;
        entry.retiredSessionStartedAtBarrier = extendRetiredSessionStartedAtBarrier(
            entry.retiredSessionStartedAtBarrier,
            outcome.evicted
        );
    }

    function normalizeStoredHistory(value) {
        const source = value && typeof value === "object" ? value : {};
        const rawEntries = Array.isArray(source.entries)
            ? source.entries
            : source.entries && typeof source.entries === "object"
              ? Object.values(source.entries)
              : [];
        const entries = createRecordMap();
        for (const rawEntry of rawEntries) {
            if (!rawEntry || typeof rawEntry !== "object") continue;
            const id = tryNormalizeRecordId(rawEntry.id);
            if (!id) continue;
            const channelId = normalizeChannelId(rawEntry.channelId);
            const retiredSessionRows = normalizeRetiredSessionCheckpoints(rawEntry.retiredSessionCheckpoints, {
                retainOverflow: true,
            });
            const entry = {
                ...rawEntry,
                id,
                channelId,
                liveUrl: normalizeEntryLiveUrl(rawEntry, channelId),
                dailySeconds: normalizeDailySeconds(rawEntry.dailySeconds),
                retiredSessionCheckpoints: retiredSessionRows.slice(
                    0,
                    HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY
                ),
                retiredSessionStartedAtBarrier: extendRetiredSessionStartedAtBarrier(
                    rawEntry.retiredSessionStartedAtBarrier,
                    retiredSessionRows.slice(HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY)
                ),
                title: compactString(rawEntry.title, 500),
                titleHistory: utils.storedTitleHistory(rawEntry.titleHistory),
            };
            if (Array.isArray(rawEntry.sessionDetails)) {
                entry.sessionDetails = rawEntry.sessionDetails.map(cloneSession);
            } else {
                delete entry.sessionDetails;
            }
            if (rawEntry.activities || rawEntry.activityDaily) {
                entry.activities = normalizeActivities(rawEntry.activities);
                entry.activityDaily = normalizeActivityDaily(rawEntry.activityDaily);
                entry.activityCutoffAt = Math.max(0, finiteNumber(rawEntry.activityCutoffAt));
                if (Object.hasOwn(rawEntry, "chatCutoffAt"))
                    entry.chatCutoffAt = Math.max(0, finiteNumber(rawEntry.chatCutoffAt));
            }
            entries[id] = entry;
        }
        let compactedSessionBarrierAt = Math.max(
            0,
            Math.round(finiteNumber(source.compactedSessionBarrierAt, source.sessionResetAt))
        );
        const tombstones = createRecordMap();
        const normalizedTombstones = [];
        if (source.tombstones && typeof source.tombstones === "object") {
            for (const [id, deletedAt] of Object.entries(source.tombstones)) {
                const normalizedId = tryNormalizeRecordId(id);
                const timestamp = Math.max(0, Math.round(finiteNumber(deletedAt)));
                if (normalizedId && timestamp > 0) {
                    normalizedTombstones.push([normalizedId, timestamp]);
                }
            }
        }
        normalizedTombstones.sort(([, a], [, b]) => b - a);
        for (const [id, deletedAt] of normalizedTombstones.slice(0, HISTORY_MAX_TOMBSTONES)) {
            tombstones[id] = deletedAt;
        }
        for (const [, deletedAt] of normalizedTombstones.slice(HISTORY_MAX_TOMBSTONES)) {
            compactedSessionBarrierAt = Math.max(compactedSessionBarrierAt, deletedAt);
        }
        const recordAliases = createRecordMap();
        const aliases = [];
        if (source.recordAliases && typeof source.recordAliases === "object") {
            for (const [rawSourceId, rawAlias] of Object.entries(source.recordAliases)) {
                const sourceId = tryNormalizeRecordId(rawSourceId);
                const targetId = tryNormalizeRecordId(
                    rawAlias && typeof rawAlias === "object" ? rawAlias.targetRecordId : rawAlias
                );
                const migratedAt = Math.max(
                    0,
                    Math.round(
                        finiteNumber(rawAlias && typeof rawAlias === "object" ? rawAlias.migratedAt : source.updatedAt)
                    )
                );
                if (
                    !sourceId ||
                    !targetId ||
                    !sourceId.startsWith("channel:") ||
                    !targetId.startsWith("live:") ||
                    sourceId === targetId ||
                    migratedAt <= 0
                ) {
                    continue;
                }
                const sourceBarrierAt = Math.max(
                    0,
                    Math.round(finiteNumber(rawAlias && typeof rawAlias === "object" ? rawAlias.sourceBarrierAt : 0))
                );
                aliases.push({ sourceId, targetRecordId: targetId, migratedAt, sourceBarrierAt });
            }
        }
        aliases.sort((a, b) => b.migratedAt - a.migratedAt);
        for (const alias of aliases.slice(0, HISTORY_MAX_RECORD_ALIASES)) {
            recordAliases[alias.sourceId] = createAlias(alias.targetRecordId, alias.migratedAt, alias.sourceBarrierAt);
        }
        for (const alias of aliases.slice(HISTORY_MAX_RECORD_ALIASES)) {
            compactedSessionBarrierAt = Math.max(compactedSessionBarrierAt, alias.migratedAt);
        }
        const flattenedRecordAliases = createRecordMap();
        for (const [sourceId, alias] of Object.entries(recordAliases)) {
            const targetRecordId = resolveRecordId({ recordAliases }, sourceId);
            if (!targetRecordId || targetRecordId === sourceId) continue;
            flattenedRecordAliases[sourceId] = createAlias(targetRecordId, alias.migratedAt, alias.sourceBarrierAt);
        }
        return {
            ...source,
            version: Math.max(HISTORY_VERSION, Math.round(finiteNumber(source.version, HISTORY_VERSION))),
            updatedAt: Math.max(0, Math.round(finiteNumber(source.updatedAt))),
            clearedAt: Math.max(0, Math.round(finiteNumber(source.clearedAt))),
            compactedSessionBarrierAt,
            tombstones,
            recordAliases: flattenedRecordAliases,
            entries,
        };
    }

    function resolveRecordId(history, recordId) {
        let resolved = recordId;
        const path = [];
        const visitedIndexes = new Map();
        while (true) {
            if (visitedIndexes.has(resolved)) {
                return path.slice(visitedIndexes.get(resolved)).sort()[0] || resolved;
            }
            visitedIndexes.set(resolved, path.length);
            path.push(resolved);
            const next = compactString(history.recordAliases?.[resolved]?.targetRecordId, 240);
            if (!next || next === resolved) break;
            resolved = next;
        }
        return resolved;
    }

    // sourceBarrierAt is the source's deletion barrier already settled for this alias. A source deleted while it
    // was still a separate record covers only its own session, so a repeated migration must not reapply that
    // barrier to the whole target; only a newer deletion of the source is applied, and then once.
    function createAlias(targetRecordId, migratedAt, sourceBarrierAt = 0) {
        return sourceBarrierAt > 0 ? { targetRecordId, migratedAt, sourceBarrierAt } : { targetRecordId, migratedAt };
    }

    function setRecordAlias(history, sourceRecordId, targetRecordId, migratedAt, sourceBarrierAt = 0) {
        const before = JSON.stringify(history.recordAliases || {});
        const beforeBarrier = finiteNumber(history.compactedSessionBarrierAt);
        const previous = history.recordAliases?.[sourceRecordId];
        const alias =
            previous?.targetRecordId === targetRecordId
                ? createAlias(
                      targetRecordId,
                      previous.migratedAt,
                      Math.max(finiteNumber(previous.sourceBarrierAt), sourceBarrierAt)
                  )
                : createAlias(targetRecordId, migratedAt, sourceBarrierAt);
        const aliases = createRecordMap(Object.entries(history.recordAliases || {}));
        aliases[sourceRecordId] = alias;
        const rows = Object.entries(aliases).sort(
            ([, a], [, b]) => finiteNumber(b?.migratedAt) - finiteNumber(a?.migratedAt)
        );
        history.recordAliases = createRecordMap(rows.slice(0, HISTORY_MAX_RECORD_ALIASES));
        for (const [, alias] of rows.slice(HISTORY_MAX_RECORD_ALIASES)) {
            history.compactedSessionBarrierAt = Math.max(
                finiteNumber(history.compactedSessionBarrierAt),
                finiteNumber(alias?.migratedAt)
            );
        }
        return (
            before !== JSON.stringify(history.recordAliases) ||
            beforeBarrier !== finiteNumber(history.compactedSessionBarrierAt)
        );
    }

    function setTombstones(history, recordIds, deletedAt) {
        // 정규화한 삭제 시각은 이미 내림차순이다. 같은 시각의 삭제 요청은 순서대로
        // 붙이고, 더 오래된 장벽은 뒤에서 밀어내며 단건 삭제와 같은 상한을 지킨다.
        const newer = new Map();
        const older = new Map();
        for (const [id, at] of Object.entries(history.tombstones)) {
            (at >= deletedAt ? newer : older).set(id, at);
        }
        const oldest = Array.from(older.keys());
        const barrier = history.compactedSessionBarrierAt;
        let changed = false;
        for (const id of recordIds) {
            if (newer.has(id)) continue;
            if (newer.size === HISTORY_MAX_TOMBSTONES) {
                history.compactedSessionBarrierAt = Math.max(history.compactedSessionBarrierAt, deletedAt);
                break;
            }
            changed = true;
            older.delete(id);
            newer.set(id, deletedAt);
            if (newer.size + older.size <= HISTORY_MAX_TOMBSTONES) continue;
            // 앞에서 밀린 ID가 같은 요청 뒤쪽에서 다시 삭제되어도 이미 세운 장벽은 유지한다.
            let evicted = oldest.pop();
            while (oldest.length && !older.has(evicted)) evicted = oldest.pop();
            history.compactedSessionBarrierAt = Math.max(history.compactedSessionBarrierAt, older.get(evicted));
            older.delete(evicted);
        }
        if (changed) history.tombstones = createRecordMap([...newer, ...older]);
        return changed || barrier !== history.compactedSessionBarrierAt;
    }

    function applyRecordDeletionBarrier(history, recordId, cutoffAt) {
        if (cutoffAt <= 0) return false;
        let changed = setTombstones(history, [recordId], cutoffAt);
        const entry = history.entries[recordId];
        if (!entry || getEntryStartedAt(entry) > cutoffAt) return changed;
        const retainedEntry = retainEntryForMigration(entry, cutoffAt);
        if (retainedEntry) history.entries[recordId] = retainedEntry;
        else delete history.entries[recordId];
        changed = true;
        return changed;
    }

    // A provisional record is named after the one page session that created it (channel:<id>:provisional:<session>).
    // Deleting it deletes that session wherever its late snapshots are addressed, including the live ID it moves to,
    // without touching other sessions of that live record.
    function getProvisionalSessionBarrier(history, sessionId) {
        const suffix = `:provisional:${sessionId}`;
        let barrier = 0;
        for (const [recordId, deletedAt] of Object.entries(history.tombstones || {})) {
            if (recordId.startsWith("channel:") && recordId.endsWith(suffix))
                barrier = Math.max(barrier, finiteNumber(deletedAt));
        }
        return barrier;
    }

    function getEntryStartedAt(entry) {
        const sessionStarts = [
            ...(Array.isArray(entry?.sessionDetails) ? entry.sessionDetails : []),
            ...normalizeRetiredSessionCheckpoints(entry?.retiredSessionCheckpoints),
        ]
            .map((session) => finiteNumber(session?.enteredAt))
            .filter((timestamp) => timestamp > 0);
        const firstWatchedAt = finiteNumber(entry?.firstWatchedAt);
        if (firstWatchedAt > 0) sessionStarts.push(firstWatchedAt);
        return sessionStarts.length ? Math.min(...sessionStarts) : 0;
    }

    function retainEntrySessionsAfter(entry, cutoffAt) {
        const sessionDetails = (Array.isArray(entry?.sessionDetails) ? entry.sessionDetails : [])
            .map(cloneSession)
            .filter((session) => finiteNumber(session.enteredAt) > cutoffAt)
            .sort((a, b) => finiteNumber(b.enteredAt) - finiteNumber(a.enteredAt));
        const retainedDetailIds = new Set(sessionDetails.map((session) => session.id));
        const retiredSessionCheckpoints = normalizeRetiredSessionCheckpoints(entry?.retiredSessionCheckpoints).filter(
            (session) => finiteNumber(session.enteredAt) > cutoffAt && !retainedDetailIds.has(session.id)
        );
        const aggregateSessions = [...sessionDetails, ...retiredSessionCheckpoints];
        const activities = normalizeActivities(entry.activities).filter(
            (row) => row.at > cutoffAt && (!row.sessionStartedAt || row.sessionStartedAt > cutoffAt)
        );
        if (!aggregateSessions.length && !activities.length) return null;

        const dailySeconds = {};
        let watchedSeconds = 0;
        let firstWatchedAt = 0;
        let lastWatchedAt = 0;
        const titleHistory = [];
        for (const session of aggregateSessions) {
            const enteredAt = finiteNumber(session.enteredAt);
            const leftAt = Math.max(enteredAt, finiteNumber(session.leftAt));
            watchedSeconds += Math.max(0, finiteNumber(session.watchedSeconds));
            firstWatchedAt = firstWatchedAt ? Math.min(firstWatchedAt, enteredAt) : enteredAt;
            lastWatchedAt = Math.max(lastWatchedAt, leftAt);
            for (const [dateKey, seconds] of Object.entries(normalizeDailySeconds(session.dailySeconds))) {
                dailySeconds[dateKey] = finiteNumber(dailySeconds[dateKey]) + seconds;
            }
            if (session.title) {
                titleHistory.push({ title: session.title, firstSeenAt: enteredAt, lastSeenAt: leftAt });
            }
        }

        const latestSession = aggregateSessions.reduce(
            (latest, session) => (finiteNumber(session.enteredAt) > finiteNumber(latest?.enteredAt) ? session : latest),
            null
        );
        const latestTitle = compactString(latestSession?.title, 500);
        if (activities.length) {
            const firstActivityAt = Math.min(...activities.map((row) => row.sessionStartedAt || row.at));
            firstWatchedAt = firstWatchedAt ? Math.min(firstWatchedAt, firstActivityAt) : firstActivityAt;
            lastWatchedAt = Math.max(lastWatchedAt, ...activities.map((row) => row.at));
        }
        const activityDaily = {};
        for (const activity of activities) countActivity(activityDaily, activity);
        const retained = {
            ...entry,
            ...(latestTitle ? { title: latestTitle } : {}),
            watchedSeconds,
            dailySeconds,
            sessions: aggregateSessions.length,
            sessionDetails,
            retiredSessionCheckpoints,
            titleHistory: collectTitles(titleHistory),
            firstWatchedAt,
            lastWatchedAt,
            ...(entry.activityDaily
                ? {
                      activities,
                      activityDaily,
                      activityCutoffAt: Math.max(cutoffAt, finiteNumber(entry.activityCutoffAt)),
                      ...(Object.hasOwn(entry, "chatCutoffAt")
                          ? { chatCutoffAt: Math.max(cutoffAt, finiteNumber(entry.chatCutoffAt)) }
                          : {}),
                  }
                : {}),
        };
        delete retained.backupRestore;
        return retained;
    }

    function retainEntryForMigration(entry, cutoffAt) {
        if (!entry || getEntryStartedAt(entry) > cutoffAt) return entry;
        const retained = retainEntrySessionsAfter(entry, cutoffAt);
        return entry.backupRestore && globalThis.CheeseSpannerWatchHistoryBackupMerge
            ? globalThis.CheeseSpannerWatchHistoryBackupMerge.restoreAfterBarrier(entry, retained, cutoffAt)
            : retained;
    }

    // 최초 시각이 없던 옛 누적 기록도 마지막 시각까지는 이미 존재했다.
    // 새 세션의 시각으로 덮으면 그 사이에 요청된 삭제에서 옛 누적분까지 남는다.
    function earliestKnownWatch(entry) {
        return finiteNumber(entry?.firstWatchedAt) || finiteNumber(entry?.lastWatchedAt);
    }

    function mergeEntryMetadata(entry, patch) {
        for (const key of ["channelId", "liveId", "title", "channelName", "thumbnailUrl", "liveOpenDate", "liveUrl"]) {
            if (patch[key]) entry[key] = patch[key];
        }
        const first = earliestKnownWatch(entry);
        if (first > 0) entry.firstWatchedAt = patch.firstWatchedAt > 0 ? Math.min(first, patch.firstWatchedAt) : first;
        else if (patch.firstWatchedAt > 0) entry.firstWatchedAt = patch.firstWatchedAt;
        if (patch.lastWatchedAt > 0) {
            entry.lastWatchedAt = Math.max(finiteNumber(entry.lastWatchedAt), patch.lastWatchedAt);
        }
        entry.titleHistory = mergeTitleHistory(entry.titleHistory, patch.titleHistory);
    }

    function mergeStoredSession(previous, incoming) {
        if (!previous) return cloneSession(incoming);
        const next = cloneSession(incoming);
        return {
            ...previous,
            ...next,
            title: next.title || previous.title || "",
            enteredAt: Math.min(
                finiteNumber(previous.enteredAt) || finiteNumber(next.enteredAt),
                finiteNumber(next.enteredAt) || finiteNumber(previous.enteredAt)
            ),
            leftAt: Math.max(finiteNumber(previous.leftAt), finiteNumber(next.leftAt)),
            watchedSeconds: Math.max(finiteNumber(previous.watchedSeconds), finiteNumber(next.watchedSeconds)),
            dailySeconds: mergeDailyMax(previous.dailySeconds, next.dailySeconds),
            watchedRanges: mergeRanges([...(previous.watchedRanges || []), ...(next.watchedRanges || [])]),
            closed: previous.closed === true || next.closed === true,
        };
    }

    function getEntryKnownSessions(entry) {
        const byId = new Map();
        for (const checkpoint of normalizeRetiredSessionCheckpoints(entry?.retiredSessionCheckpoints)) {
            byId.set(checkpoint.id, cloneSession(checkpoint));
        }
        for (const session of Array.isArray(entry?.sessionDetails) ? entry.sessionDetails : []) {
            const cloned = cloneSession(session);
            if (!cloned.id) continue;
            byId.set(cloned.id, mergeStoredSession(byId.get(cloned.id), cloned));
        }
        return Array.from(byId.values());
    }

    function getEntryAggregateResidual(entry, knownSessions) {
        const representedSeconds = knownSessions.reduce(
            (sum, session) => sum + Math.max(0, finiteNumber(session.watchedSeconds)),
            0
        );
        const dailySeconds = {};
        for (const session of knownSessions) {
            for (const [dateKey, seconds] of Object.entries(normalizeDailySeconds(session.dailySeconds))) {
                dailySeconds[dateKey] = finiteNumber(dailySeconds[dateKey]) + seconds;
            }
        }
        const residualDailySeconds = {};
        for (const [dateKey, seconds] of Object.entries(normalizeDailySeconds(entry?.dailySeconds))) {
            const residual = Math.max(0, seconds - finiteNumber(dailySeconds[dateKey]));
            if (residual > 0) residualDailySeconds[dateKey] = residual;
        }
        return {
            watchedSeconds: Math.max(0, finiteNumber(entry?.watchedSeconds) - representedSeconds),
            dailySeconds: residualDailySeconds,
            sessions: Math.max(0, Math.round(finiteNumber(entry?.sessions)) - knownSessions.length),
        };
    }

    function mergeMigratedActivities(sourceEntry, targetEntry) {
        const entries = [sourceEntry, targetEntry].filter(Boolean);
        if (!entries.some((entry) => entry.activities || entry.activityDaily)) return {};
        const byId = new Map();
        const residual = {};
        for (const entry of entries) {
            const daily = normalizeActivityDaily(entry.activityDaily);
            for (const activity of normalizeActivities(entry.activities)) {
                if (!byId.has(activity.id)) byId.set(activity.id, activity);
                const date = utils.getKstDateKey(activity.at);
                const counts = daily[date];
                if (!counts) continue;
                if (activity.kind === "chat") counts.chatCount = Math.max(0, counts.chatCount - 1);
                else {
                    counts.donationCount = Math.max(0, counts.donationCount - 1);
                    counts.donationCheese = Math.max(0, counts.donationCheese - activity.amount);
                }
            }
            for (const [date, counts] of Object.entries(daily)) {
                if (!residual[date]) residual[date] = { chatCount: 0, donationCount: 0, donationCheese: 0 };
                for (const key of ["chatCount", "donationCount", "donationCheese"]) residual[date][key] += counts[key];
            }
        }
        const activities = Array.from(byId.values()).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
        for (const activity of activities) countActivity(residual, activity);
        const out = {
            activities,
            activityDaily: residual,
            activityCutoffAt: Math.max(...entries.map((entry) => finiteNumber(entry.activityCutoffAt))),
        };
        if (entries.some((entry) => Object.hasOwn(entry, "chatCutoffAt")))
            out.chatCutoffAt = Math.max(...entries.map((entry) => getActivityCutoff(entry, "chat")));
        for (const activity of activities.slice(0, Math.max(0, activities.length - MAX_ACTIVITIES_PER_ENTRY)))
            retireActivity(out, activity);
        out.activities = activities.slice(-MAX_ACTIVITIES_PER_ENTRY);
        return out;
    }

    function mergeEntriesForMigration(sourceEntry, targetEntry, targetRecordId, now) {
        if (!sourceEntry) return targetEntry || null;
        const sourceSessions = getEntryKnownSessions(sourceEntry);
        const targetSessions = getEntryKnownSessions(targetEntry);
        const sourceResidual = getEntryAggregateResidual(sourceEntry, sourceSessions);
        const targetResidual = getEntryAggregateResidual(targetEntry, targetSessions);
        const byId = new Map();
        for (const session of [...sourceSessions, ...targetSessions]) {
            if (!session.id) continue;
            byId.set(session.id, mergeStoredSession(byId.get(session.id), session));
        }
        const allSessions = Array.from(byId.values()).sort(
            (a, b) => finiteNumber(b.enteredAt) - finiteNumber(a.enteredAt)
        );
        const sessionDetails = allSessions.slice(0, HISTORY_MAX_SESSION_DETAILS_PER_ENTRY);
        const retainedIds = new Set(sessionDetails.map((session) => session.id));
        const retiredSessionRows = normalizeRetiredSessionCheckpoints(
            allSessions
                .filter((session) => !retainedIds.has(session.id))
                .map((session) => ({ ...session, checkpointedAt: now })),
            { retainOverflow: true, retiring: true }
        );
        const retiredSessionCheckpoints = retiredSessionRows.slice(
            0,
            HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY
        );
        const aggregateDailySeconds = {};
        let watchedSeconds = sourceResidual.watchedSeconds + targetResidual.watchedSeconds;
        for (const session of allSessions) {
            watchedSeconds += Math.max(0, finiteNumber(session.watchedSeconds));
            for (const [dateKey, seconds] of Object.entries(normalizeDailySeconds(session.dailySeconds))) {
                aggregateDailySeconds[dateKey] = finiteNumber(aggregateDailySeconds[dateKey]) + seconds;
            }
        }
        for (const residual of [sourceResidual.dailySeconds, targetResidual.dailySeconds]) {
            for (const [dateKey, seconds] of Object.entries(residual)) {
                aggregateDailySeconds[dateKey] = finiteNumber(aggregateDailySeconds[dateKey]) + seconds;
            }
        }

        const sourceLastWatchedAt = finiteNumber(sourceEntry.lastWatchedAt);
        const targetLastWatchedAt = finiteNumber(targetEntry?.lastWatchedAt);
        const newer = targetLastWatchedAt >= sourceLastWatchedAt ? targetEntry || {} : sourceEntry;
        const older = newer === sourceEntry ? targetEntry || {} : sourceEntry;
        const firstWatchedValues = [sourceEntry, targetEntry].map(earliestKnownWatch).filter((value) => value > 0);
        const entry = {
            ...older,
            ...newer,
            ...mergeMigratedActivities(sourceEntry, targetEntry),
            id: targetRecordId,
            watchedSeconds,
            dailySeconds: aggregateDailySeconds,
            sessions: allSessions.length + sourceResidual.sessions + targetResidual.sessions,
            sessionDetails,
            retiredSessionCheckpoints,
            retiredSessionStartedAtBarrier: extendRetiredSessionStartedAtBarrier(
                Math.max(
                    finiteNumber(sourceEntry.retiredSessionStartedAtBarrier),
                    finiteNumber(targetEntry?.retiredSessionStartedAtBarrier)
                ),
                retiredSessionRows.slice(HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY)
            ),
            titleHistory: mergeTitleHistory(sourceEntry.titleHistory, targetEntry?.titleHistory),
            firstWatchedAt: firstWatchedValues.length ? Math.min(...firstWatchedValues) : 0,
            lastWatchedAt: Math.max(sourceLastWatchedAt, targetLastWatchedAt),
        };
        if (targetRecordId.startsWith("live:")) entry.liveId = targetRecordId.slice("live:".length);
        if (!Array.isArray(sourceEntry.sessionDetails) && !Array.isArray(targetEntry?.sessionDetails)) {
            delete entry.sessionDetails;
        }
        const restoredScopes = globalThis.CheeseSpannerWatchHistoryBackupMerge?.mergeRestoreScopes(
            sourceEntry,
            targetEntry
        );
        if (restoredScopes) entry.backupRestore = restoredScopes;
        return entry;
    }

    function pruneEntries(entries) {
        const entryCount = Object.keys(entries).length;
        if (entryCount <= HISTORY_MAX_ENTRIES) return entries;

        const rows = Object.values(entries);
        rows.sort((a, b) => finiteNumber(b.lastWatchedAt) - finiteNumber(a.lastWatchedAt));
        return createRecordMap(rows.slice(0, HISTORY_MAX_ENTRIES).map((entry) => [entry.id, entry]));
    }

    function sessionEntryChanged(previous, entry) {
        if (!previous) return true;
        const { sessionDetails: oldSessions, ...before } = previous;
        const { sessionDetails: sessions, ...after } = entry;
        if (oldSessions?.length !== sessions?.length) return true;
        if (JSON.stringify(before) !== JSON.stringify(after)) return true;
        return Boolean(
            sessions?.some((session, index) => {
                const old = oldSessions[index];
                return session !== old && JSON.stringify(session) !== JSON.stringify(old);
            })
        );
    }

    function applySessionSnapshot(history, operation, now, extraRanges) {
        const requestedRecordId = operation.recordId;
        const resolvedRecordId = resolveRecordId(history, operation.recordId);
        if (resolvedRecordId !== operation.recordId) operation = { ...operation, recordId: resolvedRecordId };
        if (
            requestedRecordId !== resolvedRecordId &&
            /^[A-Za-z0-9_-]+$/.test(operation.entry.liveId) &&
            `live:${operation.entry.liveId}` !== resolvedRecordId
        ) {
            return { changed: false, result: { status: "ignored", reason: "conflicting-alias" } };
        }
        const barrier = Math.max(
            history.clearedAt,
            finiteNumber(history.compactedSessionBarrierAt),
            finiteNumber(history.tombstones[requestedRecordId]),
            finiteNumber(history.tombstones[resolvedRecordId]),
            getProvisionalSessionBarrier(history, operation.session.id)
        );
        if (operation.session.enteredAt <= barrier) {
            return { changed: false, result: { status: "ignored", reason: "deleted", barrier } };
        }

        const previousEntry = history.entries[operation.recordId] || null;
        const suppliedChannel = operation.entry.channelId;
        if (
            suppliedChannel &&
            ((previousEntry?.channelId && previousEntry.channelId !== suppliedChannel) ||
                (requestedRecordId.startsWith("channel:") && requestedRecordId.split(":")[1] !== suppliedChannel))
        ) {
            return { changed: false, result: { status: "ignored", reason: "channel-mismatch" } };
        }
        const entry = previousEntry
            ? {
                  ...previousEntry,
                  dailySeconds: normalizeDailySeconds(previousEntry.dailySeconds),
                  // 이미 정규화된 세션은 읽기 전용이다. 새 배열에서 순서를 정하고 대상만 교체한다.
                  sessionDetails: previousEntry.sessionDetails?.slice() || [],
                  retiredSessionCheckpoints: normalizeRetiredSessionCheckpoints(
                      previousEntry.retiredSessionCheckpoints
                  ),
                  retiredSessionStartedAtBarrier: Math.max(
                      0,
                      Math.round(finiteNumber(previousEntry.retiredSessionStartedAtBarrier))
                  ),
              }
            : {
                  id: operation.recordId,
                  watchedSeconds: 0,
                  dailySeconds: {},
                  sessions: 0,
                  sessionDetails: [],
                  retiredSessionCheckpoints: [],
                  retiredSessionStartedAtBarrier: 0,
                  titleHistory: [],
              };
        const sessionIndex = entry.sessionDetails.findIndex((row) => row?.id === operation.session.id);
        const retiredSessionIndex = entry.retiredSessionCheckpoints.findIndex((row) => row.id === operation.session.id);
        if (
            sessionIndex < 0 &&
            retiredSessionIndex < 0 &&
            operation.session.enteredAt <= finiteNumber(entry.retiredSessionStartedAtBarrier)
        ) {
            return {
                changed: false,
                result: {
                    status: "ignored",
                    reason: "retired",
                    barrier: entry.retiredSessionStartedAtBarrier,
                },
            };
        }
        const previousSessionCount = Math.max(
            0,
            Math.round(finiteNumber(entry.sessions)),
            entry.sessionDetails.length + entry.retiredSessionCheckpoints.length
        );
        mergeEntryMetadata(entry, operation.entry);
        if (operation.recordId.startsWith("live:")) {
            entry.liveId = operation.recordId.slice("live:".length);
        }

        if (operation.kind === "appendActivities") {
            mergeActivities(entry, operation.activities, operation.session);
            if (!previousEntry && !entry.activities?.length) {
                return { changed: false, result: { status: "ignored", reason: "empty" } };
            }
            // Activity must not turn legacy aggregate watch time into an empty session list.
            if (previousEntry && !Array.isArray(previousEntry.sessionDetails)) delete entry.sessionDetails;
            entry.firstWatchedAt = finiteNumber(entry.firstWatchedAt) || operation.session.enteredAt;
            entry.lastWatchedAt = Math.max(finiteNumber(entry.lastWatchedAt), ...entry.activities.map((row) => row.at));
            history.entries[operation.recordId] = entry;
            history.entries = pruneEntries(history.entries);
            return {
                changed: sessionEntryChanged(previousEntry, entry),
                result: { status: "applied", recordId: operation.recordId },
            };
        }

        const previousSession =
            sessionIndex >= 0
                ? cloneSession(entry.sessionDetails[sessionIndex])
                : retiredSessionIndex >= 0
                  ? cloneRetiredSessionCheckpoint(entry.retiredSessionCheckpoints[retiredSessionIndex])
                  : null;
        const isNewSession = !previousSession;
        // 상세 여유가 떨어져도 이미 배정된 개수만큼은 유지하며 최근 구간을 갱신한다.
        const retained = Math.max(maxSnapshotRanges, previousSession?.watchedRanges?.length || 0);
        const capacity = Math.min(maxSessionRanges, retained + extraRanges);
        const earlier = capacity > maxSnapshotRanges ? operation.earlierRanges : null;
        const watchedRanges =
            previousSession || earlier?.length
                ? mergeRanges(
                      [
                          ...(previousSession?.watchedRanges || []),
                          ...(earlier || []),
                          ...operation.session.watchedRanges,
                      ],
                      capacity
                  )
                : operation.session.watchedRanges;
        const nextSession = previousSession
            ? {
                  ...previousSession,
                  title: operation.session.title || previousSession.title || "",
                  enteredAt: Math.min(
                      finiteNumber(previousSession.enteredAt) || operation.session.enteredAt,
                      operation.session.enteredAt
                  ),
                  leftAt: Math.max(finiteNumber(previousSession.leftAt), operation.session.leftAt),
                  watchedSeconds: Math.max(
                      finiteNumber(previousSession.watchedSeconds),
                      operation.session.watchedSeconds
                  ),
                  dailySeconds: mergeDailyMax(previousSession.dailySeconds, operation.session.dailySeconds),
                  watchedRanges,
                  closed: previousSession.closed === true || operation.session.closed === true,
              }
            : { ...operation.session, watchedRanges };

        const previousSeconds = finiteNumber(previousSession?.watchedSeconds);
        const secondsDelta = Math.max(0, nextSession.watchedSeconds - previousSeconds);
        entry.watchedSeconds = Math.max(0, finiteNumber(entry.watchedSeconds)) + secondsDelta;
        entry.dailySeconds = normalizeDailySeconds(entry.dailySeconds);
        for (const [dateKey, nextSeconds] of Object.entries(nextSession.dailySeconds)) {
            const previousDailySeconds = finiteNumber(previousSession?.dailySeconds?.[dateKey]);
            const delta = Math.max(0, nextSeconds - previousDailySeconds);
            if (delta > 0) entry.dailySeconds[dateKey] = finiteNumber(entry.dailySeconds[dateKey]) + delta;
        }

        if (sessionIndex >= 0) entry.sessionDetails[sessionIndex] = nextSession;
        else if (retiredSessionIndex >= 0) {
            upsertEntryRetiredSessionCheckpoint(entry, nextSession, now);
        } else entry.sessionDetails.push(nextSession);

        const sortedSessionDetails = entry.sessionDetails.sort(
            (a, b) => finiteNumber(b.enteredAt) - finiteNumber(a.enteredAt)
        );
        for (const retiredSession of sortedSessionDetails.slice(HISTORY_MAX_SESSION_DETAILS_PER_ENTRY)) {
            upsertEntryRetiredSessionCheckpoint(entry, retiredSession, now);
        }
        entry.sessionDetails = sortedSessionDetails.slice(0, HISTORY_MAX_SESSION_DETAILS_PER_ENTRY);
        const retainedSessionIds = new Set(entry.sessionDetails.map((session) => session.id));
        entry.retiredSessionCheckpoints = normalizeRetiredSessionCheckpoints(entry.retiredSessionCheckpoints).filter(
            (checkpoint) => !retainedSessionIds.has(checkpoint.id)
        );

        const sessionSeconds = entry.sessionDetails.reduce(
            (sum, session) => sum + Math.max(0, finiteNumber(session.watchedSeconds)),
            0
        );
        entry.watchedSeconds = Math.max(entry.watchedSeconds, sessionSeconds);
        const sessionDailySeconds = {};
        for (const session of entry.sessionDetails) {
            for (const [dateKey, seconds] of Object.entries(normalizeDailySeconds(session.dailySeconds))) {
                sessionDailySeconds[dateKey] = finiteNumber(sessionDailySeconds[dateKey]) + seconds;
            }
        }
        entry.dailySeconds = mergeDailyMax(entry.dailySeconds, sessionDailySeconds);
        entry.firstWatchedAt = entry.firstWatchedAt
            ? Math.min(finiteNumber(entry.firstWatchedAt), nextSession.enteredAt)
            : nextSession.enteredAt;
        entry.lastWatchedAt = Math.max(finiteNumber(entry.lastWatchedAt), nextSession.leftAt);
        entry.sessions = Math.max(
            previousSessionCount + (isNewSession ? 1 : 0),
            entry.sessionDetails.length + entry.retiredSessionCheckpoints.length
        );
        mergeActivities(entry, operation.activities, operation.session);
        history.entries[operation.recordId] = entry;
        history.entries = pruneEntries(history.entries);

        return {
            changed: sessionEntryChanged(previousEntry, entry),
            result: { status: "applied", recordId: operation.recordId },
        };
    }

    // A session this writer already accepted keeps its own timestamps valid after the device clock goes back:
    // incoming values may reach the later of now + skew and that session's stored end. The skew is not added on top
    // of the stored end, so repeated snapshots cannot walk the allowed future forward under a fixed clock.
    function getAcceptedSessionClock(history, rawOperation, now) {
        if (!["upsertSessionSnapshot", "appendActivities"].includes(rawOperation?.kind)) return now;
        const recordId = tryNormalizeRecordId(rawOperation.recordId);
        const sessionId = compactString(rawOperation.session?.id, 160);
        if (!recordId || !sessionId) return now;
        const entry = history.entries[resolveRecordId(history, recordId)];
        const session = [
            ...(Array.isArray(entry?.sessionDetails) ? entry.sessionDetails : []),
            ...normalizeRetiredSessionCheckpoints(entry?.retiredSessionCheckpoints),
        ].find((row) => row?.id === sessionId);
        return Math.max(now, Math.round(finiteNumber(session?.leftAt)) - MAX_FUTURE_SKEW_MS);
    }

    // Shape and identity check for a message before it enters the writer queue. A session snapshot's timestamps depend
    // on the stored history, so applyMutation judges them inside the queue; every other kind is checked here as well.
    function normalizeMutationEnvelope(value, now = Date.now()) {
        const kind = compactString(value?.kind, 80);
        const sessionKind = kind === "upsertSessionSnapshot" || kind === "appendActivities";
        return normalizeMutation(value, sessionKind ? Number.POSITIVE_INFINITY : now);
    }

    function applyMutation(value, rawOperation, now = Date.now()) {
        return applyToHistory(normalizeStoredHistory(value), rawOperation, now);
    }

    // 배열이나 ID 키가 다른 구형 기록은 기존 경로에서 먼저 정규화한다. 작은 기록은 계속 한 덩어리로 쓴다.
    function prepareWatchHistoryBase(base) {
        if (!Number.isSafeInteger(base?.updatedAt) || !base.entries || Array.isArray(base.entries)) return null;
        const ids = Object.keys(base.entries);
        if (!base.recentRequired && ids.length < RECENT_MIN_RECORDS && JSON.stringify(base).length < RECENT_MAX_LENGTH)
            return null;
        if (ids.some((id) => base.entries[id]?.id !== id || !utils.watchHistoryStorage.validRecordId(id))) return null;
        return normalizeStoredHistory(base);
    }

    // 정규화한 원본을 재사용하는 세션 저장만 허용한다. 세션 병합과 활동 정리는 변경한 행을
    // 교체하므로, 전역 장벽과 나머지 행은 건드리지 않고 쓰기가 필요한 방송만 구분할 수 있다.
    function applySessionUpdate(previous, operation, now = Date.now(), extraRanges = 0) {
        if (operation.kind !== "upsertSessionSnapshot" && operation.kind !== "appendActivities")
            throw new Error("Expected a session update");
        const entries = Object.assign(createRecordMap(), previous.entries);
        const outcome = applyToHistory({ ...previous, entries }, operation, now, extraRanges);
        if (!outcome.changed) return outcome;
        const retained = outcome.history.entries;
        const updated = createRecordMap();
        for (const id of Object.keys(retained)) {
            if (retained[id] !== previous.entries[id]) updated[id] = retained[id];
        }
        const evicted = retained === entries ? [] : Object.keys(previous.entries).filter((id) => !retained[id]);
        return { ...outcome, updated, evicted };
    }

    // 원본에서 정리된 활동 본문을 남기지 않는다. 다음 정리 대상도 작은 키에 분리해 두면
    // 2,000건에 도달한 뒤에도 매번 전체를 교체하지 않고 한 방송씩 밀어낼 수 있다.
    function splitWatchHistory(history, movedIds) {
        const rows = Object.values(history.entries);
        if (rows.length === HISTORY_MAX_ENTRIES) {
            rows.sort((a, b) => finiteNumber(a.lastWatchedAt) - finiteNumber(b.lastWatchedAt));
            for (const row of rows.slice(0, EVICTION_BATCH)) movedIds.add(row.id);
        }
        if (!movedIds.size) return { base: history };
        const base = { ...history, recentRequired: true, entries: { ...history.entries } };
        const recent = { baseUpdatedAt: history.updatedAt, updatedAt: history.updatedAt, entries: createRecordMap() };
        // 다음에 들어올 방송을 위해 크기 예산의 절반을 남긴다.
        let remaining = RECENT_MAX_LENGTH / 2;
        let count = 0;
        for (const id of movedIds) {
            const row = history.entries[id];
            const size = JSON.stringify(row).length + id.length + 4;
            if (count >= utils.watchHistoryStorage.maxRecentEntries || (count && size > remaining)) break;
            recent.entries[id] = row;
            delete base.entries[id];
            remaining -= size;
            count++;
        }
        return { base, recent };
    }

    function getSessionStoragePlan(state, { history, updated, evicted }, { compact = false } = {}) {
        const movedIds = new Set();
        for (const [id, after] of Object.entries(updated)) {
            const before = state.base.entries[id];
            if (compact && before) movedIds.add(id);
            if (!before?.activities?.length) continue;
            const retained = new Set((after.activities || []).map((row) => row.id));
            if (before.activities.some((row) => !retained.has(row.id))) movedIds.add(id);
        }
        if (compact || movedIds.size || evicted.some((id) => state.base.entries[id]))
            return splitWatchHistory(history, movedIds);

        const recent = {
            baseUpdatedAt: state.base.updatedAt,
            updatedAt: history.updatedAt,
            entries: { ...state.entries, ...updated },
        };
        for (const id of evicted) delete recent.entries[id];
        const count = Object.keys(recent.entries).length;
        // 한 방송 자체가 큰 경우에도 갱신할 때마다 전체 기록까지 함께 쓰지 않는다.
        if (
            count === 1 ||
            (count > 0 &&
                count <= utils.watchHistoryStorage.maxRecentEntries &&
                JSON.stringify(recent).length <= RECENT_MAX_LENGTH)
        )
            return { recent };
        return splitWatchHistory(history, movedIds);
    }

    function applyToHistory(history, rawOperation, now, extraRanges = 0) {
        const operation = normalizeMutation(rawOperation, getAcceptedSessionClock(history, rawOperation, now));
        let outcome;

        if (operation.kind === "upsertSessionSnapshot" || operation.kind === "appendActivities") {
            outcome = applySessionSnapshot(history, operation, now, extraRanges);
        } else if (operation.kind === "replaceDonationMonths") {
            if (
                operation.snapshot.startedAt <=
                Math.max(history.clearedAt, finiteNumber(history.donationImportClearedAt))
            ) {
                outcome = { changed: false, result: { status: "ignored", reason: "deleted" } };
            } else {
                history.donationImport = globalThis.CheeseSpannerDonationHistory.mergeSnapshot(
                    history.donationImport,
                    operation.snapshot,
                    now
                );
                outcome = { changed: true, result: { status: "applied" } };
            }
        } else if (operation.kind === "clearDonationImport") {
            const remaining = globalThis.CheeseSpannerDonationHistory.clearBefore(
                history.donationImport,
                operation.cutoffAt
            );
            if (remaining) history.donationImport = remaining;
            else delete history.donationImport;
            history.donationImportClearedAt = Math.max(
                finiteNumber(history.donationImportClearedAt),
                operation.cutoffAt
            );
            outcome = { changed: true, result: { status: "applied" } };
        } else if (operation.kind === "migrateRecordId") {
            const sourceRecordId = operation.sourceRecordId;
            const targetRecordId = resolveRecordId(history, operation.targetRecordId);
            const resolvedSourceRecordId = resolveRecordId(history, sourceRecordId);
            const invalidCanonicalTarget = !targetRecordId.startsWith("live:");
            const conflictsWithExistingAlias =
                resolvedSourceRecordId !== sourceRecordId && resolvedSourceRecordId !== targetRecordId;
            const sourceChannel = sourceRecordId.split(":")[1];
            const channelMismatch = [history.entries[sourceRecordId], history.entries[targetRecordId]].some(
                (entry) => entry?.channelId && entry.channelId !== sourceChannel
            );
            // A deleted provisional entry still needs its existing tombstone linked to late snapshots.
            const missingSource =
                resolvedSourceRecordId === sourceRecordId &&
                !history.entries[sourceRecordId] &&
                !history.tombstones[sourceRecordId];
            if (invalidCanonicalTarget || conflictsWithExistingAlias || channelMismatch || missingSource) {
                outcome = {
                    changed: false,
                    result: {
                        status: "ignored",
                        reason: invalidCanonicalTarget
                            ? "invalid-target-alias"
                            : conflictsWithExistingAlias
                              ? "conflicting-alias"
                              : channelMismatch
                                ? "channel-mismatch"
                                : "missing-source",
                        sourceRecordId,
                        recordId: resolvedSourceRecordId,
                    },
                };
            } else {
                const sourceTombstone = finiteNumber(history.tombstones[sourceRecordId]);
                const aliased = resolvedSourceRecordId === targetRecordId;
                // 이미 대상의 별칭인 출처가 그 뒤에 지워졌다면 같은 기록의 삭제라 대상 전체에 장벽을 둬요. 별칭을 만들 때
                // 이미 지워져 있던 출처는 그 임시 세션만의 삭제라 대상 전체에 퍼뜨리지 않아요(별칭의 sourceBarrierAt).
                // 같은 요청을 다시 보내도 한 번 정한 장벽을 다시 적용하지 않아요.
                if (aliased) {
                    const settledSourceBarrier = finiteNumber(history.recordAliases?.[sourceRecordId]?.sourceBarrierAt);
                    const newSourceBarrier = sourceTombstone > settledSourceBarrier ? sourceTombstone : 0;
                    let changed = applyRecordDeletionBarrier(
                        history,
                        targetRecordId,
                        Math.max(newSourceBarrier, finiteNumber(history.tombstones[targetRecordId]))
                    );
                    if (newSourceBarrier > 0)
                        changed =
                            setRecordAlias(history, sourceRecordId, targetRecordId, now, newSourceBarrier) || changed;
                    outcome = {
                        changed,
                        result: {
                            status: changed ? "applied" : "unchanged",
                            sourceRecordId,
                            recordId: targetRecordId,
                        },
                    };
                } else {
                    let changed = setRecordAlias(history, sourceRecordId, targetRecordId, now, sourceTombstone);
                    const sourceEntry = history.entries[sourceRecordId];
                    const targetEntry = history.entries[targetRecordId];
                    if (sourceEntry) {
                        const sharedBarrier = Math.max(
                            history.clearedAt,
                            finiteNumber(history.compactedSessionBarrierAt)
                        );
                        const mergedEntry = mergeEntriesForMigration(
                            retainEntryForMigration(
                                sourceEntry,
                                Math.max(sharedBarrier, finiteNumber(history.tombstones[sourceRecordId]))
                            ),
                            retainEntryForMigration(
                                targetEntry,
                                Math.max(sharedBarrier, finiteNumber(history.tombstones[targetRecordId]))
                            ),
                            targetRecordId,
                            now
                        );
                        if (mergedEntry) history.entries[targetRecordId] = mergedEntry;
                        else delete history.entries[targetRecordId];
                        delete history.entries[sourceRecordId];
                        history.entries = pruneEntries(history.entries);
                        changed = true;
                    }
                    outcome = {
                        changed,
                        result: {
                            status: changed ? "applied" : "unchanged",
                            sourceRecordId,
                            recordId: targetRecordId,
                        },
                    };
                }
            }
        } else if (operation.kind === "setReplayVideoNo") {
            const recordId = resolveRecordId(history, operation.recordId);
            const entry = history.entries[recordId];
            if (!entry || entry.replayVideoNo === operation.videoNo) {
                outcome = { changed: false, result: { status: entry ? "unchanged" : "missing" } };
            } else {
                history.entries[recordId] = { ...entry, replayVideoNo: operation.videoNo };
                outcome = { changed: true, result: { status: "applied", recordId } };
            }
        } else if (operation.kind === "deleteEntries") {
            const ids = new Set(operation.entryIds.map((rawId) => resolveRecordId(history, rawId)));
            let changed = setTombstones(history, ids, operation.cutoffAt);
            for (const id of ids) {
                const entry = history.entries[id];
                if (entry && getEntryStartedAt(entry) <= operation.cutoffAt) {
                    const retainedEntry = retainEntrySessionsAfter(entry, operation.cutoffAt);
                    if (retainedEntry) history.entries[id] = retainedEntry;
                    else delete history.entries[id];
                    changed = true;
                }
            }
            outcome = { changed, result: { status: changed ? "applied" : "unchanged" } };
        } else {
            let changed = false;
            if (history.donationImport && globalThis.CheeseSpannerDonationHistory) {
                const remaining = globalThis.CheeseSpannerDonationHistory.clearBefore(
                    history.donationImport,
                    operation.cutoffAt
                );
                if (remaining) history.donationImport = remaining;
                else delete history.donationImport;
                history.donationImportClearedAt = Math.max(
                    finiteNumber(history.donationImportClearedAt),
                    operation.cutoffAt
                );
                changed = true;
            }
            for (const [id, entry] of Object.entries(history.entries)) {
                if (getEntryStartedAt(entry) <= operation.cutoffAt) {
                    const retainedEntry = retainEntrySessionsAfter(entry, operation.cutoffAt);
                    if (retainedEntry) history.entries[id] = retainedEntry;
                    else delete history.entries[id];
                    changed = true;
                }
            }
            if (history.clearedAt < operation.cutoffAt) {
                history.clearedAt = operation.cutoffAt;
                changed = true;
            }
            for (const [id, deletedAt] of Object.entries(history.tombstones)) {
                if (finiteNumber(deletedAt) > history.clearedAt) continue;
                delete history.tombstones[id];
                changed = true;
            }
            outcome = { changed, result: { status: changed ? "applied" : "unchanged" } };
        }

        if (outcome.changed) {
            if (
                (operation.kind === "upsertSessionSnapshot" || operation.kind === "appendActivities") &&
                operation.activities.length
            )
                pruneActivityTranscripts(history.entries);
            if (outcome.result.recordId)
                globalThis.CheeseSpannerWatchHistoryBackupMerge?.compactRestoreScope(
                    history.entries[outcome.result.recordId]
                );
            history.updatedAt = Math.max(Math.round(now), history.updatedAt + 1);
        }
        return { history, ...outcome };
    }

    globalThis.CheeseSpannerWatchHistoryStore = {
        HISTORY_MAX_ENTRIES,
        MAX_ACTIVITIES_TOTAL,
        HISTORY_MAX_RECORD_ALIASES,
        HISTORY_MAX_TOMBSTONES,
        HISTORY_VERSION,
        MESSAGE_TYPE,
        MESSAGE_VERSION,
        STORAGE_KEY,
        applyMutation,
        applySessionUpdate,
        pruneActivityTranscripts,
        resolveRecordId,
        getSessionStoragePlan,
        prepareWatchHistoryBase,
        normalizeMutation,
        normalizeMutationEnvelope,
        normalizeStoredHistory,
    };
})();
