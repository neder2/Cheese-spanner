(() => {
    function createWatchRanges({
        KST_OFFSET_MS,
        DAY_MS,
        MAX_DATE_MS,
        MAX_SESSION_WATCH_RANGES,
        MAX_FUTURE_WATCH_SKEW_MS,
        normalizeChzzkChannelId,
        getKstDateKey,
        getKstDateScopeBounds,
        getNextKstDayStartMs,
        watchHistoryStorage,
    }) {
        // Only the display may group nearby intervals. Stored ranges and duration totals retain every pause.
        const DEFAULT_WATCH_RANGE_MERGE_GAP_MS = 0;

        const MAX_WATCH_RANGE_DAYS = 366;

        function mergeWatchRanges(ranges, mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS) {
            return mergeBoundedWatchRanges(ranges, mergeGapMs, Infinity, 0, MAX_DATE_MS);
        }

        function mergeSessionWatchRanges(ranges) {
            return mergeBoundedWatchRanges(ranges, 0, MAX_WATCH_RANGE_DAYS * DAY_MS, 0, MAX_DATE_MS);
        }

        function mergeBoundedWatchRanges(ranges, mergeGapMs, maxDuration, lower, upper) {
            if (!Array.isArray(ranges)) return [];
            const normalized = [];
            let ordered = true;
            let needsMerge = false;
            for (const range of ranges) {
                const start = Math.round(Number(range?.startAt) || Number(range?.start) || 0);
                const end = Math.round(Number(range?.endAt) || Number(range?.end) || 0);
                if (!(start > 0 && end > start && end <= MAX_DATE_MS)) continue;
                const startAt = Math.max(lower, start);
                const endAt = Math.min(upper, end);
                if (endAt <= startAt || endAt - startAt > maxDuration) continue;
                const last = normalized[normalized.length - 1];
                if (last && (startAt < last.startAt || (startAt === last.startAt && endAt < last.endAt)))
                    ordered = false;
                if (last && startAt <= last.endAt + mergeGapMs) needsMerge = true;
                normalized.push({ startAt, endAt });
            }
            if (ordered && !needsMerge) return normalized;
            if (!ordered) normalized.sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);

            // 대부분은 이미 시간순이다. 방금 만든 배열에서만 겹친 구간을 합친다.
            let count = 0;
            for (const range of normalized) {
                const last = normalized[count - 1];
                if (last && range.startAt <= last.endAt + mergeGapMs) {
                    if (range.endAt - last.startAt <= maxDuration) {
                        last.endAt = Math.max(last.endAt, range.endAt);
                        continue;
                    }
                    // 각 구간은 유효해도 합치면 세션 구간 한도를 넘을 수 있다. 겹친 부분만 뺀다.
                    range.startAt = Math.max(last.endAt, range.startAt);
                }
                normalized[count++] = range;
            }
            normalized.length = count;
            return normalized;
        }

        function sumWatchRanges(ranges, mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS) {
            return mergeWatchRanges(ranges, mergeGapMs).reduce(
                (sum, range) => sum + Math.max(0, range.endAt - range.startAt) / 1000,
                0
            );
        }

        // Bound untrusted session snapshots before sorting or splitting them into dates.
        // Clipping preserves the valid portion of an otherwise out-of-session range.
        function normalizeSessionWatchRanges(
            session,
            { now = Date.now(), mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS } = {}
        ) {
            const enteredAt = Number(session?.enteredAt) || Number(session?.startedAt) || 0;
            const leftAt = Number(session?.leftAt) || Number(session?.endedAt) || Number(session?.lastWatchedAt) || 0;
            const upper = Math.min(now + MAX_FUTURE_WATCH_SKEW_MS, leftAt > 0 ? leftAt : Infinity);
            const lower = Math.max(0, enteredAt);
            if (!Number.isFinite(lower) || !Number.isFinite(upper) || upper > MAX_DATE_MS || upper <= lower) return [];
            const rows = Array.isArray(session?.watchedRanges)
                ? session.watchedRanges.slice(-MAX_SESSION_WATCH_RANGES)
                : [];
            return mergeBoundedWatchRanges(rows, mergeGapMs, MAX_WATCH_RANGE_DAYS * DAY_MS, lower, upper);
        }

        function normalizeDailySeconds(value) {
            return Object.fromEntries(
                Object.entries(value && typeof value === "object" ? value : {})
                    .map(([key, seconds]) => [key, Math.max(0, Number(seconds) || 0)])
                    .filter(([, seconds]) => seconds > 0)
            );
        }

        function mergeDailySeconds(target, source, { round = false } = {}) {
            const next = target && typeof target === "object" ? target : {};
            for (const [dateKey, seconds] of Object.entries(source && typeof source === "object" ? source : {})) {
                const number = Number(seconds) || 0;
                const value = round ? Math.round(number) : Math.max(0, number);
                if (value <= 0) continue;
                next[dateKey] = Math.max(0, Number(next[dateKey]) || 0) + value;
            }
            return next;
        }

        function mergeDailySecondsMax(target, source, { round = false } = {}) {
            const next = target && typeof target === "object" ? target : {};
            for (const [dateKey, seconds] of Object.entries(source && typeof source === "object" ? source : {})) {
                const number = Math.max(0, Number(seconds) || 0);
                const value = round ? Math.round(number) : number;
                if (value <= 0) continue;
                next[dateKey] = Math.max(Math.max(0, Number(next[dateKey]) || 0), value);
            }
            return next;
        }

        function getFallbackWatchSessionRange(session, mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS) {
            const watchedSeconds = Math.max(0, Number(session?.watchedSeconds) || 0);
            if (watchedSeconds <= 0) return null;

            const durationMs = watchedSeconds * 1000;
            let startAt = Number(session?.enteredAt) || Number(session?.startedAt) || 0;
            let endAt = Number(session?.leftAt) || Number(session?.endedAt) || Number(session?.lastWatchedAt) || 0;

            if (!endAt && startAt) endAt = startAt + durationMs;
            if (!startAt && endAt) startAt = Math.max(0, endAt - durationMs);
            if (!startAt || !endAt) return null;
            if (endAt <= startAt) endAt = startAt + durationMs;
            if (endAt - startAt > durationMs + mergeGapMs) {
                startAt = Math.max(startAt, endAt - durationMs);
            }
            return endAt > startAt ? { startAt: Math.round(startAt), endAt: Math.round(endAt) } : null;
        }

        function getFallbackWatchSessionRangeForDate(session, dateKey, seconds) {
            const bounds = getKstDateScopeBounds(dateKey);
            const watchedSeconds = Math.max(0, Number(seconds) || 0);
            if (!bounds || watchedSeconds <= 0) return null;

            const durationMs = watchedSeconds * 1000;
            const enteredAt = Number(session?.enteredAt) || Number(session?.startedAt) || 0;
            const leftAt = Number(session?.leftAt) || Number(session?.endedAt) || Number(session?.lastWatchedAt) || 0;
            let startAt = bounds.startMs;
            let endAt = Math.min(bounds.endMs, startAt + durationMs);

            if (leftAt >= bounds.startMs && leftAt <= bounds.endMs) {
                endAt = leftAt;
                startAt = Math.max(bounds.startMs, endAt - durationMs);
            } else if (enteredAt >= bounds.startMs && enteredAt < bounds.endMs) {
                startAt = enteredAt;
                endAt = Math.min(bounds.endMs, startAt + durationMs);
            }

            return endAt > startAt ? { startAt: Math.round(startAt), endAt: Math.round(endAt) } : null;
        }

        function getFallbackWatchSessionRanges(session, mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS) {
            const dailyEntries = Object.entries(normalizeDailySeconds(session?.dailySeconds));
            if (dailyEntries.length) {
                return mergeWatchRanges(
                    dailyEntries
                        .map(([dateKey, seconds]) => getFallbackWatchSessionRangeForDate(session, dateKey, seconds))
                        .filter(Boolean),
                    mergeGapMs
                );
            }

            const fallback = getFallbackWatchSessionRange(session, mergeGapMs);
            return fallback ? [fallback] : [];
        }

        function getWatchSessionRanges(session, mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS) {
            const ranges = normalizeSessionWatchRanges(session, { mergeGapMs });
            if (ranges.length) return ranges;
            return normalizeSessionWatchRanges(
                { ...session, watchedRanges: getFallbackWatchSessionRanges(session, mergeGapMs) },
                { mergeGapMs }
            );
        }

        function collectWatchSessionRanges(
            sessionDetails,
            { scopeStartMs = -Infinity, scopeEndMs = Infinity, mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS } = {}
        ) {
            const ranges = [];
            for (const session of sessionDetails || []) {
                for (const range of getWatchSessionRanges(session, mergeGapMs)) {
                    const startAt = Math.max(range.startAt, scopeStartMs);
                    const endAt = Math.min(range.endAt, scopeEndMs);
                    if (endAt > startAt) ranges.push({ startAt, endAt });
                }
            }
            return ranges;
        }

        function addWatchRangeToRangesByDate(
            rangesByDate,
            range,
            { scopeStartMs = -Infinity, scopeEndMs = Infinity } = {}
        ) {
            let cursor = Math.max(Number(range?.startAt), scopeStartMs);
            const endAt = Math.min(Number(range?.endAt), scopeEndMs);
            if (
                !Number.isFinite(cursor) ||
                !Number.isFinite(endAt) ||
                cursor <= 0 ||
                endAt > MAX_DATE_MS ||
                endAt - cursor > MAX_WATCH_RANGE_DAYS * DAY_MS
            )
                return;
            for (let day = 0; cursor < endAt && day <= MAX_WATCH_RANGE_DAYS; day++) {
                const dateKey = getKstDateKey(cursor);
                const next = Math.min(endAt, getNextKstDayStartMs(cursor));
                if (!Number.isFinite(next) || next <= cursor) return;
                if (!rangesByDate[dateKey]) rangesByDate[dateKey] = [];
                rangesByDate[dateKey].push({ startAt: cursor, endAt: next });
                cursor = next;
            }
        }

        function sumWatchRangesByDate(rangesByDate, mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS) {
            const dailySeconds = {};
            for (const [dateKey, ranges] of Object.entries(rangesByDate || {})) {
                const seconds = sumWatchRanges(ranges, mergeGapMs);
                if (seconds > 0) dailySeconds[dateKey] = seconds;
            }
            return dailySeconds;
        }

        // 저장·연결·백업이 같은 기준을 사용한다. 날짜 형식과 정수·범위는 각 입력 경계에서 검사한다.
        function consistentSessionTime({ enteredAt, leftAt, watchedSeconds, dailySeconds }) {
            let exceedsWallTime = watchedSeconds > Math.ceil((leftAt - enteredAt) / 1000);
            let total = 0;
            let maxDaily = 0;
            let days = 0;
            for (const [date, seconds] of Object.entries(dailySeconds)) {
                if (!seconds) continue;
                const start = Date.parse(date + "T00:00:00Z") - KST_OFFSET_MS;
                if (!Number.isFinite(start) || start + DAY_MS <= enteredAt || start > leftAt) return false;
                const available = Math.min(leftAt, start + DAY_MS) - Math.max(enteredAt, start);
                if (seconds > Math.ceil(available / 1000) + 1) exceedsWallTime = true;
                total += seconds;
                maxDaily = Math.max(maxDaily, seconds);
                days++;
            }
            // 구버전의 일별 반올림과 전체 버림으로 생기는 오차만 허용한다.
            const rounding = Math.ceil(days / 2);
            if (total - watchedSeconds > rounding) return false;
            if (!exceedsWallTime) return true;
            // 단조 시계의 재생량이 기기 시각의 폭을 넘을 때는 일별 합계가 그 차이를 설명해야 한다.
            const dayCount =
                Math.floor((leftAt + KST_OFFSET_MS) / DAY_MS) - Math.floor((enteredAt + KST_OFFSET_MS) / DAY_MS) + 1;
            return (
                maxDaily <= DAY_MS / 1000 &&
                watchedSeconds <= dayCount * (DAY_MS / 1000) &&
                watchedSeconds - total <= rounding
            );
        }

        function rangeTotals(ranges) {
            const exact = mergeSessionWatchRanges(ranges);
            const byDate = {};
            for (const range of exact) addWatchRangeToRangesByDate(byDate, range);
            return { seconds: sumWatchRanges(exact, 0), daily: sumWatchRangesByDate(byDate, 0) };
        }

        function incompatibleRangeGrowth(before, incoming, mergedRanges) {
            const a = rangeTotals(before.watchedRanges || []);
            const b = rangeTotals(incoming.watchedRanges || []);
            const merged = rangeTotals(mergedRanges);
            // Legacy ranges may already contain pauses. Compare growth against the original ranges
            // and the absolute counters, allowing one second for rounded counters.
            if (
                merged.seconds >
                Math.max(a.seconds, b.seconds) + Math.abs(before.watchedSeconds - incoming.watchedSeconds) + 1
            )
                return true;
            for (const [date, seconds] of Object.entries(merged.daily)) {
                if (
                    seconds >
                    Math.max(a.daily[date] || 0, b.daily[date] || 0) +
                        Math.abs((before.dailySeconds?.[date] || 0) - (incoming.dailySeconds?.[date] || 0)) +
                        1
                )
                    return true;
            }
            return false;
        }

        // 세션 하나의 검증된 구간과 그 날짜별 조각은 이미 오름차순이고 겹치지 않는다.
        // 세션 경계로 자를 때 생길 수 있는 소수 밀리초도 mergeWatchRanges와 같이 반올림한다.
        function sumSessionRanges(ranges) {
            let seconds = 0;
            for (const { startAt, endAt } of ranges) seconds += (Math.round(endAt) - Math.round(startAt)) / 1000;
            return seconds;
        }

        // 서로 다른 세션도 시각순으로 떨어져 있으면 복제·정렬 없이 합산한다.
        // 구간이 맞닿거나 겹치거나 순서가 바뀌면 기존 합집합 계산을 사용한다.
        function sumCollectedRanges(ranges) {
            let end = 0;
            let seconds = 0;
            for (const range of ranges) {
                const startAt = Math.round(range.startAt);
                const endAt = Math.round(range.endAt);
                if (startAt <= end || endAt <= startAt) return sumWatchRanges(ranges);
                seconds += (endAt - startAt) / 1000;
                end = endAt;
            }
            return seconds;
        }

        // 방송별로 상세 구간과 구간이 남지 않은 누적초를 구분한 뒤, 필요한 범위(방송·채널)에서 겹침을 제거한다.
        function getEntryWatchTimeParts(record, sessionDetails, collectSessionDays) {
            const allRanges = [];
            let representedSeconds = 0;
            let residualSeconds = 0;
            for (const session of Array.isArray(sessionDetails) ? sessionDetails : []) {
                if (!session || typeof session !== "object") continue;
                const storedSeconds = Math.max(0, Number(session.watchedSeconds) || 0);
                const ranges = normalizeSessionWatchRanges(session);
                const rangeSeconds = sumSessionRanges(ranges);
                representedSeconds += Math.max(storedSeconds, rangeSeconds);
                const residual = Math.max(0, storedSeconds - rangeSeconds);
                residualSeconds += residual;
                allRanges.push(...ranges);
                collectSessionDays?.(session, ranges, rangeSeconds + residual);
            }
            const storedSeconds = Math.max(0, Number(record?.watchedSeconds) || 0);
            residualSeconds += Math.max(0, storedSeconds - representedSeconds);
            return { ranges: allRanges, residualSeconds };
        }

        // UI용 연속 세션으로 합치기 전의 원본 세션을 전달한다.
        function getWatchTimeBreakdown(record, sessionDetails, sessionTotals) {
            const exactRangesByDate = {};
            const representedDailySeconds = {};
            const residualDailySeconds = {};
            let lastDay, lastDateKey;
            const parts = getEntryWatchTimeParts(record, sessionDetails, (session, ranges, secondsForSession) => {
                const sessionRangesByDate = {};
                for (const range of ranges) {
                    // 한 KST 날짜 안의 구간은 그대로 묶는다. 자정을 넘는 구간은 한 번만
                    // 나눈 뒤 세션별·방송별 계산이 같은 조각을 사용한다.
                    const day = Math.floor((range.startAt + KST_OFFSET_MS) / DAY_MS);
                    if (range.endAt > (day + 1) * DAY_MS - KST_OFFSET_MS) {
                        addWatchRangeToRangesByDate(sessionRangesByDate, range);
                        continue;
                    }
                    if (day !== lastDay) {
                        lastDay = day;
                        lastDateKey = getKstDateKey(range.startAt);
                    }
                    (sessionRangesByDate[lastDateKey] ||= []).push(range);
                }
                const sessionRangeDailySeconds = {};
                for (const [dateKey, dayRanges] of Object.entries(sessionRangesByDate)) {
                    (exactRangesByDate[dateKey] ||= []).push(...dayRanges);
                    sessionRangeDailySeconds[dateKey] = sumSessionRanges(dayRanges);
                }
                const sessionDailySeconds = normalizeDailySeconds(session.dailySeconds);
                // 기록 화면에서 다시 반올림하거나 장기 구간을 합칠 필요가 없는 세션만 따로 넘긴다.
                const reusable =
                    sessionTotals &&
                    Number.isInteger(session.enteredAt) &&
                    Number.isInteger(session.leftAt) &&
                    session.leftAt > session.enteredAt &&
                    session.leftAt - session.enteredAt <= MAX_WATCH_RANGE_DAYS * DAY_MS;
                const sessionDateKeys = new Set([
                    ...Object.keys(sessionDailySeconds),
                    ...Object.keys(sessionRangeDailySeconds),
                ]);
                for (const dateKey of sessionDateKeys) {
                    const seconds = Number(sessionDailySeconds[dateKey]) || 0;
                    const rangeDailySeconds = Number(sessionRangeDailySeconds[dateKey]) || 0;
                    representedDailySeconds[dateKey] =
                        (Number(representedDailySeconds[dateKey]) || 0) + Math.max(seconds, rangeDailySeconds);
                    const residual = Math.max(0, seconds - rangeDailySeconds);
                    residualDailySeconds[dateKey] = (Number(residualDailySeconds[dateKey]) || 0) + residual;
                    if (reusable) sessionRangeDailySeconds[dateKey] = rangeDailySeconds + residual;
                }
                if (reusable) {
                    sessionTotals.set(session, {
                        watchedSeconds: secondsForSession,
                        dailySeconds: sessionRangeDailySeconds,
                    });
                }
            });
            const exactSeconds = sumCollectedRanges(parts.ranges);
            const watchedSeconds = exactSeconds + parts.residualSeconds;
            const exactDailySeconds = {};
            const days = Object.keys(exactRangesByDate);
            for (const key of days) {
                const seconds = days.length === 1 ? exactSeconds : sumCollectedRanges(exactRangesByDate[key]);
                if (seconds > 0) exactDailySeconds[key] = seconds;
            }
            const storedDailySeconds = normalizeDailySeconds(record?.dailySeconds);
            const dailySeconds = {};
            const dateKeys = new Set([
                ...Object.keys(exactDailySeconds),
                ...Object.keys(residualDailySeconds),
                ...Object.keys(storedDailySeconds),
            ]);

            for (const dateKey of dateKeys) {
                const legacyOrRetiredDailySeconds = Math.max(
                    0,
                    (Number(storedDailySeconds[dateKey]) || 0) - (Number(representedDailySeconds[dateKey]) || 0)
                );
                const seconds =
                    (Number(exactDailySeconds[dateKey]) || 0) +
                    (Number(residualDailySeconds[dateKey]) || 0) +
                    legacyOrRetiredDailySeconds;
                if (seconds > 0) dailySeconds[dateKey] = seconds;
            }

            return {
                watchedSeconds,
                dailySeconds,
                rangesByDate: exactRangesByDate,
                exactDailySeconds,
                residualSeconds: parts.residualSeconds,
            };
        }

        function getUniqueWatchTotals(record, sessionDetails) {
            const { watchedSeconds, dailySeconds } = getWatchTimeBreakdown(record, sessionDetails);
            return { watchedSeconds, dailySeconds };
        }

        // 정렬이 보이는 동안 방송별 구간만 보관한다. 한 채널의 여러 방송이 겹칠 수 있어
        // 바뀐 방송의 초를 더하는 대신 해당 채널의 합집합을 다시 계산한다.
        function getChannelWatchSecondsById(history, index = new Map(), previous) {
            const affected = new Set();
            const entries = history?.entries;
            for (const [key, entry] of entries && typeof entries === "object" ? Object.entries(entries) : []) {
                if (index.has(key)) {
                    affected.add(index.get(key).id);
                    index.delete(key);
                }
                const id = watchHistoryStorage.channelKey(normalizeChzzkChannelId(entry?.channelId));
                if (!id) continue;
                const { ranges, residualSeconds } = getEntryWatchTimeParts(entry, entry.sessionDetails);
                if (!Number.isFinite(residualSeconds) || (!ranges.length && !residualSeconds)) continue;
                index.set(key, { id, ranges, residualSeconds });
                affected.add(id);
            }
            const seconds = new Map(previous);
            for (const id of affected) seconds.delete(id);
            const groups = new Map();
            for (const { id, ranges, residualSeconds } of index.values()) {
                if (!affected.has(id)) continue;
                if (!groups.has(id)) groups.set(id, { ranges: [], residualSeconds: 0 });
                const group = groups.get(id);
                group.residualSeconds += residualSeconds;
                for (const range of ranges) group.ranges.push(range);
            }
            for (const [id, group] of groups) seconds.set(id, sumWatchRanges(group.ranges, 0) + group.residualSeconds);
            return seconds;
        }
        return {
            mergeWatchRanges,
            mergeSessionWatchRanges,
            sumWatchRanges,
            normalizeSessionWatchRanges,
            normalizeDailySeconds,
            mergeDailySeconds,
            mergeDailySecondsMax,
            getWatchSessionRanges,
            collectWatchSessionRanges,
            addWatchRangeToRangesByDate,
            sumWatchRangesByDate,
            consistentSessionTime,
            incompatibleRangeGrowth,
            getWatchTimeBreakdown,
            getUniqueWatchTotals,
            getChannelWatchSecondsById,
        };
    }
    const modules = (globalThis.CheeseSpannerData ??= {});
    modules.createWatchRanges = createWatchRanges;
})();
