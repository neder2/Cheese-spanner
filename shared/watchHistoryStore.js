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
    const { maxSnapshotRanges, maxSessionRanges, channelKey, liveIdConflict, aliasChannelConflict } =
        utils.watchHistoryStorage;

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
        const merge =
            typeof utils.mergeSessionWatchRanges === "function"
                ? utils.mergeSessionWatchRanges
                : fallbackMergeWatchRanges;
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
            liveOpenDate: utils.normalizeWatchOpenDate(compactString(source.liveOpenDate, 240), now),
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
        let enteredAt = normalizeTimestamp(source.enteredAt, { required: true, now });
        const observedEnd = normalizeTimestamp(source.leftAt, { now });
        const leftAt = Math.max(enteredAt, observedEnd);
        const dailySeconds = normalizeDailySeconds(source.dailySeconds);
        const watchedRanges = Array.isArray(source.watchedRanges) ? source.watchedRanges.slice(-maxSnapshotRanges) : [];
        // 자정을 넘어 시계가 되감긴 경우 현재 전송분에 실제로 관측한 이전 날짜만 포함한다.
        // 원래의 입장 시각은 상한에 남겨 워커의 미래 시각 검사를 통과해야 하고, 새 하한은 삭제 장벽을 거친다.
        if (observedEnd && getKstDayNumber(observedEnd) < getKstDayNumber(enteredAt)) {
            const day = getKstDayNumber(observedEnd);
            for (const range of watchedRanges) {
                const start = Math.round(finiteNumber(range?.startAt));
                const end = Math.round(finiteNumber(range?.endAt));
                if (
                    start > 0 &&
                    end > start &&
                    end <= observedEnd &&
                    getKstDayNumber(start) === day &&
                    dailySeconds[utils.getKstDateKey(start)] > 0
                )
                    enteredAt = Math.min(enteredAt, start);
            }
        }
        const seconds = boundSessionSeconds(
            enteredAt,
            leftAt,
            Math.max(0, Math.round(finiteNumber(source.watchedSeconds))),
            dailySeconds
        );
        return {
            id: normalizeSessionId(source.id),
            title: compactString(source.title, 500),
            enteredAt,
            leftAt,
            watchedSeconds: seconds.watchedSeconds,
            dailySeconds: seconds.dailySeconds,
            // 탭의 한 번 전송량은 병합 전에 제한한다. 이전에 수신한 구간은 여기서 자르지 않는다.
            watchedRanges: normalizeSessionRanges({ enteredAt, leftAt, watchedRanges }, now),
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
            const operation = { kind, recordId: normalizeRecordId(value.recordId), videoNo };
            if (value.expected !== undefined) {
                const channelId = normalizeChannelId(value.expected?.channelId);
                const liveId = value.expected?.liveId;
                if (!channelId || typeof liveId !== "string" || liveId.length > 240)
                    throw new Error("Invalid replay lookup identity");
                operation.expected = { channelId, liveId };
            }
            return operation;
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
            title: String(source.title ?? "").slice(0, 500),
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
            title: String(source.title ?? "").slice(0, 500),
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

    function normalizeRetiredSessionCheckpoints(value, { retainOverflow = false } = {}) {
        const byId = new Map();
        for (const rawCheckpoint of Array.isArray(value) ? value : []) {
            const checkpoint = cloneRetiredSessionCheckpoint(rawCheckpoint);
            if (!checkpoint) continue;
            // 구형 저장값에 남은 상세 구간은 이관 중 버리지 않는다. 새 체크포인트에는 추가하지 않는다.
            if (Array.isArray(rawCheckpoint.watchedRanges))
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
                title: String(rawEntry.title ?? "").slice(0, 500),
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
            if (source.recordAliases?.[sourceId]?.deletionOnly === true)
                flattenedRecordAliases[sourceId].deletionOnly = true;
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
        if (previous?.targetRecordId === targetRecordId && previous.deletionOnly) alias.deletionOnly = true;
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
        rememberDeletedSessions(history, [recordId], cutoffAt);
        if (!entry || getEntryStartedAt(entry) > cutoffAt) return changed;
        const retainedEntry = retainEntryForMigration(entry, cutoffAt);
        if (retainedEntry) history.entries[recordId] = retainedEntry;
        else delete history.entries[recordId];
        changed = true;
        return changed;
    }

    // 정식 ID로 먼저 저장된 탭에도 아직 연결하지 않은 임시 ID가 있을 수 있다.
    // 제목·활동은 남기지 않는다. 세션 ID가 상한 밖으로 밀리면 방송 확인 전까지 보류한다.
    function rememberDeletedSessions(history, ids, cutoffAt, existingIds) {
        const deleted = { ...history.deletedLiveSessions };
        let space = HISTORY_MAX_RECORD_ALIASES - Object.keys(history.recordAliases).length;
        for (const id of ids) {
            const entry = history.entries[id];
            if (!id.startsWith("live:") || !entry?.channelId || !history.tombstones[id]) continue;
            const sessions = [...(entry.sessionDetails || []), ...(entry.retiredSessionCheckpoints || [])];
            const removed = sessions
                .filter(
                    (row) =>
                        row.enteredAt > 0 &&
                        row.enteredAt <= cutoffAt &&
                        typeof row.id === "string" &&
                        row.id.length > 0 &&
                        row.id.length <= 160
                )
                .map((row) => row.id);
            deleted[id] = {
                channelId: channelKey(entry.channelId),
                sessionIds: [...new Set([...removed, ...(deleted[id]?.sessionIds || [])])],
            };
            // 1.5.2~1.5.4도 해석하는 별칭으로 실제 삭제한 세션의 주소만 보호한다.
            // 확인되지 않은 연결 요청, 다른 임시 행, 기존 별칭을 근거로 추가하지 않는다.
            for (const sessionId of removed) {
                if (!space) break;
                const source = `channel:${entry.channelId}:provisional:${sessionId}`;
                if (
                    !utils.watchHistoryStorage.validRecordId(source) ||
                    history.entries[source] ||
                    existingIds?.has(source) ||
                    history.recordAliases[source] ||
                    history.tombstones[source] ||
                    history.pendingEntries?.[source]
                )
                    continue;
                history.recordAliases[source] = { ...createAlias(id, cutoffAt), deletionOnly: true };
                space--;
            }
        }
        let remaining = HISTORY_MAX_TOMBSTONES;
        const retained = createRecordMap();
        for (const id of Object.keys(history.tombstones)) {
            const row = deleted[id];
            if (!row) continue;
            const sessionIds = row.sessionIds.slice(0, remaining);
            retained[id] = { channelId: row.channelId, sessionIds };
            remaining -= sessionIds.length;
        }
        if (Object.keys(retained).length) history.deletedLiveSessions = retained;
        else delete history.deletedLiveSessions;
        if (history.pendingLinks) {
            history.pendingLinks = Object.fromEntries(
                Object.entries(history.pendingLinks).filter(
                    ([source, target]) => history.tombstones[target] && !history.tombstones[source]
                )
            );
            if (!Object.keys(history.pendingLinks).length) delete history.pendingLinks;
        }
    }

    // 구버전에서 삭제한 방송은 채널을 모를 수 있다. 첫 저장보다 먼저 온 연결 요청은
    // 해당 임시 주소의 보류 근거로만 쓰고, 방송·채널을 확정하거나 별칭을 만들지 않는다.
    function deferMissingSource(history, source, target) {
        if (
            !history.tombstones[target] ||
            history.deletedLiveSessions?.[target] ||
            !source.includes(":provisional:") ||
            history.pendingLinks?.[source] === target
        )
            return false;
        const links = { ...history.pendingLinks, [source]: target };
        if (Object.keys(links).length > HISTORY_MAX_RECORD_ALIASES) throw new Error("Pending link limit exceeded");
        history.pendingLinks = links;
        return true;
    }

    function provisionalDeletion(history, operation, previous) {
        const channel = channelKey(operation.recordId.split(":")[1]);
        const liveId = previous?.liveId || operation.entry.liveId;
        if (typeof liveId === "string" && /^[A-Za-z0-9_-]+$/.test(liveId))
            return { barrier: finiteNumber(history.tombstones[`live:${liveId}`]), confirmed: true };
        let barrier = 0;
        const possibleTarget = history.pendingLinks?.[operation.recordId];
        let pending = operation.session.enteredAt <= finiteNumber(history.tombstones[possibleTarget]);
        for (const [id, deleted] of Object.entries(history.deletedLiveSessions || {})) {
            if (deleted.channelId !== channel) continue;
            const cutoffAt = finiteNumber(history.tombstones[id]);
            if (operation.session.enteredAt > cutoffAt) continue;
            if (deleted.sessionIds.includes(operation.session.id)) barrier = Math.max(barrier, cutoffAt);
            else pending = true;
        }
        return { barrier, pending };
    }

    function setPendingEntry(history, id, entry) {
        const pending = { ...history.pendingEntries };
        if (entry) pending[id] = entry;
        else delete pending[id];
        const count = Object.keys(pending).length;
        if (count > HISTORY_MAX_ENTRIES) throw new Error("Pending watch history limit exceeded");
        if (count) history.pendingEntries = pending;
        else delete history.pendingEntries;
    }

    function dropDeletedPending(history, ids, deletedAt = 0) {
        if (!history.pendingEntries) return false;
        const retained = createRecordMap();
        let changed = false;
        for (const [id, entry] of Object.entries(history.pendingEntries)) {
            const cutoffAt = Math.max(
                history.clearedAt,
                ids?.has(id) ? deletedAt : 0,
                finiteNumber(history.tombstones[id]),
                finiteNumber(history.tombstones[resolveRecordId(history, id)])
            );
            if (getEntryStartedAt(entry) > cutoffAt) retained[id] = entry;
            else {
                const remaining = retainEntrySessionsAfter(entry, cutoffAt);
                if (remaining) retained[id] = remaining;
                changed = true;
            }
        }
        if (!changed) return false;
        if (Object.keys(retained).length) history.pendingEntries = retained;
        else delete history.pendingEntries;
        return true;
    }

    // 같은 DB를 쓰는 이전 워커가 삭제 뒤 추가한 임시 행만 재검사한다.
    // 기존 행, 사용자가 복원한 행, 세션을 구별할 수 없는 옛 누적값은 그대로 둔다.
    function isolateLateEntry(history, entry, now) {
        const session = entry.sessionDetails?.[0];
        if (
            entry.backupRestore ||
            !session ||
            entry.sessions !== 1 ||
            entry.sessionDetails.length !== 1 ||
            entry.id !== `channel:${entry.channelId}:provisional:${session.id}`
        )
            return false;
        const deletion = provisionalDeletion(history, { recordId: entry.id, entry, session });
        if (session.enteredAt <= deletion.barrier) return true;
        if (!deletion.pending) return false;
        const previous = history.pendingEntries?.[entry.id];
        if (previous && conflictingMigrationDetails(entry, previous))
            throw new Error("Conflicting provisional session");
        setPendingEntry(history, entry.id, previous ? mergeEntriesForMigration(entry, previous, entry.id, now) : entry);
        return true;
    }

    // A provisional record is named after the one page session that created it (channel:<id>:provisional:<session>).
    // Deleting it deletes that session wherever its late snapshots are addressed, including the live ID it moves to,
    // without touching other sessions of that live record.
    function getProvisionalSessionBarrier(history, sessionId, channelId) {
        const suffix = `:provisional:${sessionId}`;
        let barrier = 0;
        for (const [recordId, deletedAt] of Object.entries(history.tombstones || {})) {
            if (
                recordId.startsWith("channel:") &&
                recordId.endsWith(suffix) &&
                (!channelId || channelKey(recordId.split(":")[1]) === channelKey(channelId))
            )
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
        if (!entry || cutoffAt <= 0 || getEntryStartedAt(entry) > cutoffAt) return entry;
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
        // 상세 배열이 없는 두 구형 기록을 합칠 때도 이미 은퇴한 ID는 남겨야 한다.
        // 상세 배열로 올렸다가 배열만 지우면 늦은 스냅샷에서 시청량이 다시 더해진다.
        const hasDetails = Array.isArray(sourceEntry.sessionDetails) || Array.isArray(targetEntry?.sessionDetails);
        const sessionDetails = hasDetails ? allSessions.slice(0, HISTORY_MAX_SESSION_DETAILS_PER_ENTRY) : [];
        const retainedIds = new Set(sessionDetails.map((session) => session.id));
        const retiredSessionRows = normalizeRetiredSessionCheckpoints(
            allSessions
                .filter((session) => !retainedIds.has(session.id))
                .map((session) => {
                    if (session.checkpointedAt) return session;
                    const checkpoint = { ...session, checkpointedAt: now };
                    delete checkpoint.watchedRanges;
                    return checkpoint;
                }),
            { retainOverflow: true }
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
        // 임시 기록이 더 최근이어도 확인 전의 빈 값으로 기존 방송 정보를 지우지 않는다.
        for (const key of [
            "title",
            "channelName",
            "thumbnailUrl",
            "liveOpenDate",
            "replayVideoNo",
            "videoNo",
            "videoId",
        ]) {
            if (!entry[key] && older[key]) entry[key] = older[key];
        }
        entry.channelId = targetEntry?.channelId || sourceEntry.channelId;
        entry.liveUrl = normalizeEntryLiveUrl(entry, entry.channelId);
        if (targetRecordId.startsWith("live:")) entry.liveId = targetRecordId.slice("live:".length);
        if (!hasDetails) delete entry.sessionDetails;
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
        const visible = history.entries[resolvedRecordId];
        const pending = history.pendingEntries?.[resolvedRecordId];
        let previousEntry = visible || pending;
        if (liveIdConflict(resolvedRecordId, previousEntry, operation.entry)) {
            const reason = requestedRecordId !== resolvedRecordId ? "conflicting-alias" : "live-mismatch";
            return { changed: false, result: { status: "ignored", reason } };
        }
        const deletion = resolvedRecordId.startsWith("channel:")
            ? provisionalDeletion(history, operation, previousEntry)
            : { barrier: 0 };
        const barrier = Math.max(
            history.clearedAt,
            finiteNumber(history.compactedSessionBarrierAt),
            finiteNumber(history.tombstones[requestedRecordId]),
            finiteNumber(history.tombstones[resolvedRecordId]),
            deletion.barrier,
            getProvisionalSessionBarrier(
                history,
                operation.session.id,
                previousEntry?.channelId || operation.entry.channelId
            )
        );
        if (operation.session.enteredAt <= barrier) {
            // 확인된 방송 번호를 담은 스냅샷이 연결 요청보다 먼저 도착할 수도 있다.
            const confirmed = Boolean(
                pending &&
                deletion.barrier >= operation.session.enteredAt &&
                channelKey(pending.channelId) === channelKey(operation.entry.channelId) &&
                pending.sessions === 1 &&
                pending.sessionDetails[0].id === operation.session.id &&
                pending.sessionDetails[0].enteredAt === operation.session.enteredAt
            );
            if (confirmed) setPendingEntry(history, resolvedRecordId, null);
            return { changed: confirmed, result: { status: "ignored", reason: "deleted", barrier } };
        }

        const provisionalChannel = requestedRecordId.startsWith("channel:") ? requestedRecordId.split(":")[1] : "";
        const suppliedChannel = channelKey(operation.entry.channelId);
        if (
            (provisionalChannel && !normalizeChannelId(provisionalChannel)) ||
            (provisionalChannel &&
                previousEntry?.channelId &&
                channelKey(previousEntry.channelId) !== channelKey(provisionalChannel)) ||
            (!previousEntry?.channelId &&
                aliasChannelConflict(history.recordAliases, resolvedRecordId, suppliedChannel)) ||
            (suppliedChannel &&
                ((previousEntry?.channelId && channelKey(previousEntry.channelId) !== suppliedChannel) ||
                    (provisionalChannel && channelKey(provisionalChannel) !== suppliedChannel)))
        ) {
            return { changed: false, result: { status: "ignored", reason: "channel-mismatch" } };
        }
        // 구형 주소로 삭제 뒤 시작한 세션이 와도, 같은 주소에 보류 중이던
        // 삭제 전 시청량까지 새 세션의 기록으로 승격하지 않는다.
        if (!visible && pending && deletion.barrier > 0)
            previousEntry = retainEntrySessionsAfter(pending, deletion.barrier);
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
        // 대소문자만 다른 갱신은 기존 채널 ID와 그에 맞는 링크를 유지한다.
        const channelId = previousEntry?.channelId || provisionalChannel;
        const patch = operation.entry;
        mergeEntryMetadata(
            entry,
            channelId && patch.channelId !== channelId
                ? { ...patch, channelId, liveUrl: normalizeEntryLiveUrl(patch, channelId) }
                : patch
        );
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

        if (!utils.consistentSessionTime(nextSession))
            return { changed: false, result: { status: "ignored", reason: "identity-conflict" } };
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
        // 같은 채널만으로 방송을 확정하지 않는다. 기존에 보이던 다른 행은 그대로 두고
        // 뒤늦은 첫 저장만 별도 보관한다. 이후 연결 시에는 원래의 삭제·병합 검사를 거친다.
        if (!visible && (deletion.pending || (pending && !deletion.confirmed))) {
            const changed = sessionEntryChanged(pending, entry);
            if (changed) setPendingEntry(history, operation.recordId, entry);
            return { changed, result: { status: "applied", recordId: operation.recordId } };
        }
        if (pending) setPendingEntry(history, operation.recordId, null);
        mergeActivities(entry, operation.activities, operation.session);
        history.entries[operation.recordId] = entry;
        history.entries = pruneEntries(history.entries);

        return {
            changed: Boolean(pending) || sessionEntryChanged(previousEntry, entry),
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
        const id = resolveRecordId(history, recordId);
        const entry = history.entries[id] || history.pendingEntries?.[id];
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

    function applyMutation(value, rawOperation, now = Date.now(), existingIds) {
        return applyToHistory(normalizeStoredHistory(value), rawOperation, now, 0, existingIds);
    }

    // 최근 키는 방송별 절대값이다. 같은 ID인 두 행만 대조하고, 불완전한 행으로
    // 교체하거나 이전 활동을 끼워 넣어 삭제한 내용을 복원하지 않는다.
    function checkRecentReplacement(before, after, { allowRangeEviction = true } = {}) {
        function requireKept(ok) {
            if (!ok) throw new Error("Incomplete recent watch history record");
        }
        function checkTotals(previous, current) {
            for (const [key, value] of Object.entries(previous || {})) {
                if (Number(value) > 0) requireKept(Number(current?.[key]) >= Number(value));
            }
        }
        function checkWatch(previous, current) {
            if (previous.title?.trim()) requireKept(current.title?.trim());
            if (previous.watchedSeconds > 0) requireKept(current.watchedSeconds >= Number(previous.watchedSeconds));
            checkTotals(previous.dailySeconds, current.dailySeconds);
        }
        if (!before) {
            requireKept(Object.keys(after).length > 1);
            return;
        }
        requireKept(
            before.id === after.id &&
                !liveIdConflict(before.id, before, after) &&
                (!before.channelId || channelKey(before.channelId) === channelKey(after.channelId))
        );
        for (const key of [
            "sessions",
            "lastWatchedAt",
            "retiredSessionStartedAtBarrier",
            "activityCutoffAt",
            "chatCutoffAt",
        ]) {
            if (before[key] > 0) requireKept(after[key] >= Number(before[key]));
        }
        // 일반 세션 쓰기는 알려진 방송 정보를 빈 값으로 지우거나 다시보기 번호를 바꾸지 않는다.
        for (const key of ["liveId", "channelName", "liveOpenDate", "thumbnailUrl"]) {
            if (String(before[key] ?? "").trim()) requireKept(String(after[key] ?? "").trim());
        }
        for (const key of ["replayVideoNo", "videoNo", "videoId"]) {
            if (before[key]) requireKept(after[key] === before[key]);
        }
        if (before.backupRestore)
            requireKept(globalThis.CheeseSpannerWatchHistoryBackupMerge?.keepsRestoreScopes(before, after));
        if (before.titleHistory?.length) {
            const titles = new Map(
                collectTitles(utils.storedTitleHistory(after.titleHistory)).map((row) => [row.title, row])
            );
            // 한도에 닿으면 과거 제목이 밀려났다가 다시 관측될 수 있다. 그 전에는
            // 제목의 최초·최종 확인 범위가 줄지 않아야 한다.
            if (titles.size < TITLE_HISTORY_MAX) {
                for (const old of utils.storedTitleHistory(before.titleHistory)) {
                    const current = titles.get(old.title);
                    requireKept(current && current.lastSeenAt >= old.lastSeenAt);
                    if (old.firstSeenAt) requireKept(current.firstSeenAt > 0 && current.firstSeenAt <= old.firstSeenAt);
                }
            }
        }
        if (before.firstWatchedAt > 0)
            requireKept(after.firstWatchedAt > 0 && after.firstWatchedAt <= before.firstWatchedAt);
        checkWatch(before, after);
        for (const [day, counts] of Object.entries(before.activityDaily || {}))
            checkTotals(counts, after.activityDaily?.[day]);
        if (before.activities?.length) {
            const activities = new Map((after.activities || []).map((row) => [row.id, row]));
            for (const row of before.activities) {
                const saved = activities.get(row.id);
                requireKept(
                    saved &&
                        ["at", "kind", "text", "amount", "sessionStartedAt"].every(
                            (key) => row[key] === undefined || saved[key] === row[key]
                        )
                );
            }
        }
        if (!before.sessionDetails?.length && !before.retiredSessionCheckpoints?.length) return;
        const active = new Map((after.sessionDetails || []).map((row) => [row.id, row]));
        const retired = new Map((after.retiredSessionCheckpoints || []).map((row) => [row.id, row]));
        for (const old of [...(before.sessionDetails || []), ...(before.retiredSessionCheckpoints || [])]) {
            const current = active.get(old.id) || retired.get(old.id);
            if (!current) {
                requireKept(
                    old.enteredAt > 0 &&
                        old.enteredAt <= after.retiredSessionStartedAtBarrier &&
                        retired.size === HISTORY_MAX_RETIRED_SESSION_CHECKPOINTS_PER_ENTRY
                );
                continue;
            }
            checkWatch(old, current);
            if (old.closed === true) requireKept(current.closed === true);
            if (old.checkpointedAt > 0) requireKept(current.checkpointedAt >= old.checkpointedAt);
            if (old.enteredAt) requireKept(current.enteredAt > 0 && current.enteredAt <= old.enteredAt);
            if (old.leftAt) requireKept(current.leftAt >= old.leftAt);
            if (!old.watchedRanges?.length) continue;
            if (!active.has(old.id) && !old.checkpointedAt) {
                // 상세 세션 한도에 도달하면 오래된 세션이 체크포인트로 바뀐다.
                requireKept(active.size === HISTORY_MAX_SESSION_DETAILS_PER_ENTRY);
                continue;
            }
            // 200구간 창이 꽉 차면 앞쪽만 밀릴 수 있다. 중간에 새 공백이 생기면 손실이다.
            const earlier = utils.mergeWatchRanges(old.watchedRanges, 0);
            const ranges = utils.mergeWatchRanges(current.watchedRanges, 0);
            const full = allowRangeEviction && ranges.length >= Math.max(maxSnapshotRanges, earlier.length);
            let i = 0;
            for (const range of earlier) {
                if (full && range.endAt < ranges[0].startAt) continue;
                while (i < ranges.length && ranges[i].endAt < range.startAt) i++;
                requireKept(ranges[i]?.startAt <= range.startAt && ranges[i].endAt >= range.endAt);
            }
        }
    }

    function combineStoredHistory(base, recent) {
        return utils.watchHistoryStorage.combine(base, recent, checkRecentReplacement);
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
        if (history.pendingEntries !== state.base.pendingEntries) return { base: history };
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

    function conflictingMigrationDetails(source, target) {
        const replay = (entry) => utils.normalizeChzzkVideoNo(entry.replayVideoNo) || utils.pickChzzkVideoNo(entry);
        const sourceReplay = replay(source);
        const targetReplay = replay(target);
        if (sourceReplay && targetReplay && sourceReplay !== targetReplay) return true;
        const sessions = (entry) => [...(entry.sessionDetails || []), ...(entry.retiredSessionCheckpoints || [])];
        const byId = new Map(sessions(target).map((row) => [row.id, row]));
        for (const row of sessions(source)) {
            const previous = byId.get(row.id);
            if (!previous) continue;
            if (previous.enteredAt && row.enteredAt && Number(previous.enteredAt) !== Number(row.enteredAt))
                return true;
            const merged = mergeStoredSession(previous, row);
            if (!utils.consistentSessionTime(merged)) return true;
            if (!previous.watchedRanges?.length || !row.watchedRanges?.length) continue;
            const ranges = utils.mergeSessionWatchRanges([...previous.watchedRanges, ...row.watchedRanges]);
            if (ranges.length > maxSessionRanges || utils.incompatibleRangeGrowth(previous, row, ranges)) return true;
        }
        const activities = new Map((target.activities || []).map((row) => [row.id, row]));
        for (const row of source.activities || []) {
            const previous = activities.get(row.id);
            if (previous && ["at", "text", "kind", "amount"].some((key) => previous[key] !== row[key])) return true;
        }
        return false;
    }

    function migrationConflict(history, sourceId, resolvedSourceId, targetId) {
        if (!targetId.startsWith("live:")) return "invalid-target-alias";
        if (resolvedSourceId !== sourceId && resolvedSourceId !== targetId) return "conflicting-alias";
        const source = history.entries[sourceId] || history.pendingEntries?.[sourceId];
        const target = history.entries[targetId];
        const channel = channelKey(sourceId.split(":")[1]);
        if ([source, target].some((entry) => entry?.channelId && channelKey(entry.channelId) !== channel))
            return "channel-mismatch";
        if (liveIdConflict(targetId, source, target)) return "live-mismatch";
        if (resolvedSourceId === targetId) return null;
        // A deleted provisional entry still needs its existing tombstone linked to late snapshots.
        if (!source && !history.tombstones[sourceId]) return "missing-source";
        if (!target?.channelId && aliasChannelConflict(history.recordAliases, targetId, channel))
            return "channel-mismatch";
        const compacted = finiteNumber(history.compactedSessionBarrierAt);
        const known = Math.max(
            history.clearedAt,
            finiteNumber(history.tombstones[sourceId]),
            finiteNumber(history.tombstones[targetId])
        );
        // 압축으로 어떤 방송이 지워졌는지 알 수 없다. 연결하거나 기존 행을 버리지 않는다.
        if (source && compacted > known && getEntryStartedAt(source) <= compacted) return "ambiguous-history";
        return null;
    }

    function applyToHistory(history, rawOperation, now, extraRanges = 0, existingIds) {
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
            const sourceEntry = history.entries[sourceRecordId] || history.pendingEntries?.[sourceRecordId];
            const targetEntry = history.entries[targetRecordId];
            const sourceTombstone = finiteNumber(history.tombstones[sourceRecordId]);
            const aliased = resolvedSourceRecordId === targetRecordId;
            let reason = migrationConflict(history, sourceRecordId, resolvedSourceRecordId, targetRecordId);
            let retained;
            if (!reason && !aliased) {
                // 정식 방송을 지운 시각은 뒤늦게 연결된 임시 세션에도 적용한다.
                // 압축된 전역 장벽은 기존 정식 방송의 삭제 근거가 아니다.
                retained = retainEntryForMigration(
                    sourceEntry,
                    Math.max(history.clearedAt, finiteNumber(history.tombstones[targetRecordId]), sourceTombstone)
                );
                if ((retained || targetEntry) && !retained?.channelId && !targetEntry?.channelId)
                    reason = "channel-mismatch";
                else if (retained && targetEntry && conflictingMigrationDetails(retained, targetEntry))
                    reason = "identity-conflict";
            }
            if (reason) {
                outcome = {
                    changed: reason === "missing-source" && deferMissingSource(history, sourceRecordId, targetRecordId),
                    result: {
                        status: "ignored",
                        reason,
                        sourceRecordId,
                        recordId: resolvedSourceRecordId,
                    },
                };
            } else {
                // 이미 대상의 별칭인 출처가 그 뒤에 지워졌다면 같은 기록의 삭제라 대상 전체에 장벽을 둬요. 별칭을 만들 때
                // 이미 지워져 있던 출처는 그 임시 세션만의 삭제라 대상 전체에 퍼뜨리지 않아요(별칭의 sourceBarrierAt).
                // 같은 요청을 다시 보내도 한 번 정한 장벽을 다시 적용하지 않아요.
                if (aliased) {
                    const settledSourceBarrier = finiteNumber(history.recordAliases?.[sourceRecordId]?.sourceBarrierAt);
                    const newSourceBarrier = sourceTombstone > settledSourceBarrier ? sourceTombstone : 0;
                    // 대상에 이미 반영한 삭제를 다시 계산하면 이후 승인한 복원의 시각과
                    // 구형 누적 기록이 달라진다. 아직 처리하지 않은 출처의 삭제만 전파한다.
                    let changed =
                        newSourceBarrier >
                            Math.max(history.clearedAt, finiteNumber(history.tombstones[targetRecordId])) &&
                        applyRecordDeletionBarrier(history, targetRecordId, newSourceBarrier);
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
                    if (history.pendingLinks?.[sourceRecordId]) {
                        history.pendingLinks = { ...history.pendingLinks };
                        delete history.pendingLinks[sourceRecordId];
                        if (!Object.keys(history.pendingLinks).length) delete history.pendingLinks;
                    }
                    if (sourceEntry) {
                        const mergedEntry = mergeEntriesForMigration(retained, targetEntry, targetRecordId, now);
                        if (mergedEntry) history.entries[targetRecordId] = mergedEntry;
                        else delete history.entries[targetRecordId];
                        delete history.entries[sourceRecordId];
                        if (history.pendingEntries?.[sourceRecordId]) setPendingEntry(history, sourceRecordId, null);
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
            const expected = operation.expected;
            if (!entry || entry.replayVideoNo === operation.videoNo) {
                outcome = { changed: false, result: { status: entry ? "unchanged" : "missing" } };
            } else if (
                expected &&
                (recordId !== operation.recordId ||
                    channelKey(entry.channelId) !== channelKey(expected.channelId) ||
                    compactString(entry.liveId, 240) !== expected.liveId ||
                    [entry.replayVideoNo, entry.videoNo, entry.videoId].some(utils.normalizeChzzkVideoNo))
            ) {
                // 조회를 기다리던 사이 다른 화면이 연결한 번호나 새로 들어온 기록을 덮지 않는다.
                outcome = { changed: false, result: { status: "ignored", reason: "record-changed" } };
            } else {
                history.entries[recordId] = { ...entry, replayVideoNo: operation.videoNo };
                outcome = { changed: true, result: { status: "applied", recordId } };
            }
        } else if (operation.kind === "deleteEntries") {
            const ids = new Set(operation.entryIds.map((rawId) => resolveRecordId(history, rawId)));
            let changed = setTombstones(history, ids, operation.cutoffAt);
            rememberDeletedSessions(history, ids, operation.cutoffAt, existingIds);
            changed = dropDeletedPending(history, ids, operation.cutoffAt) || changed;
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
            changed = dropDeletedPending(history) || changed;
            rememberDeletedSessions(history, [], operation.cutoffAt);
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
        isolateLateEntry,
        dropDeletedPending,
        checkRecentReplacement,
        conflictingMigrationDetails,
        retainEntrySessionsAfter,
        retainEntryForMigration,
        resolveRecordId,
        getSessionStoragePlan,
        combineStoredHistory,
        prepareWatchHistoryBase,
        normalizeMutation,
        normalizeMutationEnvelope,
        normalizeStoredHistory,
    };
})();
