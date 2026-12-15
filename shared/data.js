/**
 * shared/data.js — DOM에 의존하지 않는 데이터 유틸 (CheeseSpanner.utils에 병합 등록)
 *
 * 실행 컨텍스트: isolated world 콘텐츠 스크립트 + 확장 페이지(history.html) + background service worker.
 *   content.js보다 먼저 로드되고, content.js는 여기 등록된 동명 유틸(compactSpaces, normalizeCompact,
 *   isLastPage)을 재사용한다. service worker에서도 쓰므로 DOM 전역을 무가드로 참조하지 않는다.
 * 하는 일:
 *   - 치지직 API 응답 파싱: pickArray, pickChzzkVideoNo, pickVideoStartDateText/pickVideoEndDateText,
 *     isLastPage(페이지네이션 종료 판정), parseChzzkDate(KST 가정 날짜 파싱).
 *   - 제목 정리·매칭: cleanTitle(페이지 제목 끝 사이트 이름 제거)/cleanEntryTitle(채널명 접두 제거), normalizeForMatch.
 *   - KST 날짜 계산: getKstParts, getKstDateKey, getKstDateScopeBounds, formatKstDateTime 등.
 *   - 시청 구간 집계: mergeWatchRanges, getWatchSessionRanges(watchedRanges 없으면 dailySeconds로 폴백),
 *     collectWatchSessionRanges, addWatchRangeToRangesByDate, sumWatchRangesByDate.
 *   - 제목 이력: normalizeTitleHistory, addTitleHistory.
 *   - 인프라: fetchJson(타임아웃+credentials include), storageGet/storageSet/storageRemove 프라미스 래퍼,
 *     getCommentDeviceId/fetchChzzkCommentPage(공용 댓글 읽기), startStorageChangeListener,
 *     touchMapEntry(LRU 캐시 헬퍼).
 * 소비자: background.js, liveWatchHistory.js, vodBroadcastClock.js, monthlyBroadcastTime.js, history.js 등
 *   시청 기록 계열 중심.
 */
(() => {
    const root = (globalThis.CheeseSpanner = globalThis.CheeseSpanner || {});
    const ARRAY_RESPONSE_KEYS = Object.freeze(["data", "videos", "list", "items", "content"]);
    // Only the display may group nearby intervals. Stored ranges and duration totals retain every pause.
    const DEFAULT_WATCH_RANGE_MERGE_GAP_MS = 0;
    const COMMENT_API_BASE = "https://apis.naver.com/nng_main/nng_comment_api/v1";
    const COMMENT_DEVICE_ID_STORAGE_KEY = "betterchzzkCommentDeviceId";
    const CHZZK_WEB_ORIGIN = "https://chzzk.naver.com";
    const CHZZK_CHANNEL_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
    const TRUSTED_IMAGE_HOSTS = Object.freeze(["pstatic.net"]);
    const TRUSTED_EXACT_IMAGE_HOSTS = Object.freeze(["livecloud-thumb.akamaized.net"]);
    const TRUSTED_MEDIA_HOSTS = Object.freeze(["pstatic.net"]);
    const TRUSTED_EXACT_MEDIA_HOSTS = Object.freeze(["ex-nlive-streaming.navercdn.com"]);
    const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const MAX_DATE_MS = 8.64e15;
    const MAX_WATCH_RANGE_DAYS = 366;
    const MAX_SESSION_WATCH_RANGES = 200;
    const MAX_FUTURE_WATCH_SKEW_MS = 5 * 60 * 1000;
    const MAX_TITLE_LENGTH = 500;
    const MAX_TITLE_HISTORY_INPUT = 200;
    let commentDeviceId = "";
    let commentDeviceIdPromise = null;

    // Public nickname renderers observed on 2026-11-11 and 2026-11-14.
    // Keep class parsing DOM-free so chat, list cards and nickname display share the same evidence.
    const verifiedMarkFamilies = Object.freeze([
        Object.freeze({
            id: "8bw0p",
            PARTNER: "_is_partner_8bw0p_75",
            CHALLENGER: "_is_challenger_8bw0p_78",
            OFFICIAL: "_is_official_8bw0p_81",
        }),
        Object.freeze({
            id: "1pcsq",
            PARTNER: "_is_partner_1pcsq_81",
            CHALLENGER: "_is_challenger_1pcsq_84",
            OFFICIAL: "_is_official_1pcsq_87",
        }),
    ]);
    const verifiedMarkRules = verifiedMarkFamilies.map((family) => ({
        family,
        mark: new RegExp(`^_mark_${family.id}_\\d+$`),
        grades: ["PARTNER", "CHALLENGER", "OFFICIAL"].map((grade) => ({
            grade,
            pattern: new RegExp(`^_is_${grade.toLowerCase()}_${family.id}_\\d+$`),
        })),
    }));
    const verifiedMarks = Object.freeze({
        families: verifiedMarkFamilies,
        selector: verifiedMarkFamilies.map(({ id }) => `i[class*="_mark_${id}_"]`).join(","),
        read(className) {
            if (typeof className !== "string") return null;
            const classes = className.split(/\s+/);
            const rules = verifiedMarkRules.filter(({ mark }) => classes.some((name) => mark.test(name)));
            if (rules.length !== 1) return null;
            const rule = rules[0];
            const grades = rule.grades.filter(({ pattern }) => classes.some((name) => pattern.test(name)));
            return { family: rule.family, grade: grades.length === 1 ? grades[0].grade : "" };
        },
    });

    function pickArray(obj, keys = ARRAY_RESPONSE_KEYS) {
        if (!obj || typeof obj !== "object") return null;
        if (Array.isArray(obj)) return obj;

        for (const key of keys) {
            if (Array.isArray(obj[key])) return obj[key];
        }

        for (const value of Object.values(obj)) {
            if (Array.isArray(value) && value.length && typeof value[0] === "object") return value;
        }

        return null;
    }

    function isLastPage(json, rows, pageSize) {
        const content = json?.content ?? json;
        if (!content) return true;
        if (typeof content.totalPages === "number" && typeof content.page?.number === "number") {
            return content.page.number >= content.totalPages - 1;
        }
        if (typeof content.last === "boolean") return content.last;
        return rows.length < pageSize;
    }

    function compactSpaces(value) {
        return String(value || "")
            .replace(/\s+/g, " ")
            .trim();
    }

    function normalizeCompact(value) {
        return String(value || "")
            .toLowerCase()
            .replace(/\s+/g, "");
    }

    function pickString(...values) {
        for (const value of values) {
            const text = compactSpaces(value);
            if (text) return text;
        }
        return "";
    }

    function normalizeChzzkChannelId(value) {
        const channelId = String(value ?? "").trim();
        return CHZZK_CHANNEL_ID_PATTERN.test(channelId) ? channelId : "";
    }

    function isSameOrSubdomain(hostname, domain) {
        const normalizedHostname = String(hostname || "").toLowerCase();
        const normalizedDomain = String(domain || "").toLowerCase();
        return normalizedHostname === normalizedDomain || normalizedHostname.endsWith(`.${normalizedDomain}`);
    }

    function normalizeTrustedHttpsUrl(
        value,
        { baseUrl = CHZZK_WEB_ORIGIN, allowedHosts = [], allowedExactHosts = [] } = {}
    ) {
        const raw = String(value ?? "").trim();
        if (!raw) return "";

        let parsed;
        try {
            parsed = new URL(raw, baseUrl);
        } catch {
            return "";
        }

        if (
            parsed.protocol !== "https:" ||
            parsed.port ||
            parsed.username ||
            parsed.password ||
            (!allowedHosts.some((domain) => isSameOrSubdomain(parsed.hostname, domain)) &&
                !allowedExactHosts.some((hostname) => parsed.hostname.toLowerCase() === String(hostname).toLowerCase()))
        ) {
            return "";
        }

        parsed.hash = "";
        return parsed.href;
    }

    function normalizeChzzkMediaUrl(value, baseUrl = CHZZK_WEB_ORIGIN) {
        return normalizeTrustedHttpsUrl(value, {
            baseUrl,
            allowedHosts: TRUSTED_MEDIA_HOSTS,
            allowedExactHosts: TRUSTED_EXACT_MEDIA_HOSTS,
        });
    }

    function normalizeChzzkImageUrl(value, baseUrl = CHZZK_WEB_ORIGIN) {
        const normalized = normalizeTrustedHttpsUrl(value, {
            baseUrl,
            allowedHosts: [...TRUSTED_IMAGE_HOSTS, "chzzk.naver.com"],
            allowedExactHosts: TRUSTED_EXACT_IMAGE_HOSTS,
        });
        return normalized;
    }

    function normalizeHistoryThumbnailUrl(value) {
        if (typeof value !== "string" || value.length > 2000 || !/^https:\/\//i.test(value.trim())) return "";
        const url = normalizeChzzkImageUrl(value);
        if (!url || url.length > 2000) return "";
        for (const key of new URL(url).searchParams.keys()) {
            if (/^(?:token|access_token|authorization|cookie|password|secret|credential|api_key)$/i.test(key))
                return "";
        }
        return url;
    }

    function buildChzzkLiveUrl(value) {
        const channelId = normalizeChzzkChannelId(value);
        return channelId ? `${CHZZK_WEB_ORIGIN}/live/${encodeURIComponent(channelId)}` : "";
    }

    function normalizeChzzkLiveUrl(value) {
        const raw = String(value ?? "").trim();
        if (!raw) return "";

        let parsed;
        try {
            parsed = new URL(raw);
        } catch {
            return "";
        }

        if (
            parsed.protocol !== "https:" ||
            parsed.hostname.toLowerCase() !== "chzzk.naver.com" ||
            parsed.port ||
            parsed.username ||
            parsed.password
        ) {
            return "";
        }

        const match = parsed.pathname.match(/^\/live\/([^/]+)\/?$/);
        if (!match) return "";

        let channelId;
        try {
            channelId = decodeURIComponent(match[1]);
        } catch {
            return "";
        }
        return buildChzzkLiveUrl(channelId);
    }

    function normalizeChzzkVideoNo(value) {
        if (typeof value !== "string" && !Number.isSafeInteger(value)) return "";
        const text = String(value).trim();
        return /^[1-9]\d{0,14}$/.test(text) ? text : "";
    }

    function pickChzzkVideoNo(value) {
        return (
            normalizeChzzkVideoNo(value?.videoNo) ||
            normalizeChzzkVideoNo(value?.videoId) ||
            normalizeChzzkVideoNo(value?.id)
        );
    }

    function pickVideoStartDateText(value) {
        return pickString(
            value?.liveOpenDate,
            value?.openDate,
            value?.broadcastOpenDate,
            value?.liveStartDate,
            value?.startDate,
            value?.broadcastStartDate,
            value?.live?.liveOpenDate,
            value?.live?.openDate,
            value?.live?.liveStartDate,
            value?.live?.startDate
        );
    }

    function pickVideoEndDateText(value) {
        return pickString(
            value?.liveCloseDate,
            value?.closeDate,
            value?.broadcastCloseDate,
            value?.liveEndDate,
            value?.endDate,
            value?.broadcastEndDate,
            value?.live?.liveCloseDate,
            value?.live?.closeDate,
            value?.live?.liveEndDate,
            value?.live?.endDate,
            value?.publishDateAt,
            value?.publishDate,
            value?.createdDate
        );
    }

    // document.title 끝의 사이트 이름 ' - CHZZK'·' - 치지직'을 한 번만 떼요. 그 앞의 같은 글자는 방제예요(og:title에는 붙지 않아요).
    function cleanTitle(value) {
        return compactSpaces(value)
            .replace(/\s+-\s+(?:CHZZK|\uCE58\uC9C0\uC9C1)$/, "")
            .trim();
    }

    // 1.4.3까지의 접미사 제거예요. 제목 중간의 '- 치지직'·'| CHZZK' 뒤까지 잘랐으므로 그때 저장한 팔로잉 제목을 알아볼 때만 써요.
    function cleanLegacyTitle(value) {
        return compactSpaces(value)
            .replace(/\s*[-|]\s*CHZZK.*$/i, "")
            .replace(/\s*[-|]\s*\uCE58\uC9C0\uC9C1.*$/i, "")
            .trim();
    }

    function escapeRegExp(value) {
        return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function stripChannelPrefix(title, channel, clean) {
        if (!title || !channel) return title;

        const match = title.match(new RegExp(`^${escapeRegExp(channel)}\\s*[-|:\u00B7]\\s*(.+)$`, "i"));
        return match ? clean(match[1]) || title : title;
    }

    // API·저장 제목 안의 '- 치지직'·'| CHZZK'도 방제의 일부라 공백과 채널명 접두사만 정리해요.
    // suffix "page"는 document.title에만 써요. 사이트 이름은 끝에 한 번 붙으므로 처음 한 번만 떼고 채널명·접두사 뒤 방제에는 다시 적용하지 않아요.
    // suffix "legacy"는 1.4.3 팔로잉 저장 제목 해석 전용이라 그때처럼 제목·채널명·접두사 뒤 방제를 모두 손실 정규식으로 정리해요.
    function cleanEntryTitle(value, channelName = "", { suffix = "" } = {}) {
        if (suffix === "legacy")
            return stripChannelPrefix(cleanLegacyTitle(value), cleanLegacyTitle(channelName), cleanLegacyTitle);
        const title = suffix === "page" ? cleanTitle(value) : compactSpaces(value);
        return stripChannelPrefix(title, compactSpaces(channelName), compactSpaces);
    }

    function normalizeForMatch(value) {
        return compactSpaces(value)
            .toLowerCase()
            .replace(/[^\p{Letter}\p{Number}]+/gu, "");
    }

    function parseChzzkDate(value) {
        if (!value) return null;
        if (typeof value === "number") {
            const ms = value > 100000000000 ? value : value * 1000;
            const date = new Date(ms);
            return Number.isNaN(date.getTime()) ? null : date;
        }

        const raw = String(value).trim();
        if (!raw) return null;
        // pickString returns an epoch such as publishDateAt as digits; it is a timestamp, not a KST date text.
        if (/^\d{10,13}$/.test(raw)) return parseChzzkDate(Number(raw));

        const isoLike = raw.includes("T") ? raw : raw.replace(" ", "T");
        const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(isoLike) ? isoLike : `${isoLike}+09:00`;
        const date = new Date(withZone);
        return Number.isNaN(date.getTime()) ? null : date;
    }

    function pad2(value) {
        return String(value).padStart(2, "0");
    }

    function getKstParts(ms = Date.now()) {
        const date = new Date(Number(ms) + KST_OFFSET_MS);
        return {
            year: date.getUTCFullYear(),
            month: date.getUTCMonth() + 1,
            day: date.getUTCDate(),
            weekday: date.getUTCDay(),
            hours: date.getUTCHours(),
            minutes: date.getUTCMinutes(),
            seconds: date.getUTCSeconds(),
        };
    }

    function formatKstDateKey(parts) {
        return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
    }

    function getKstDateKey(ms = Date.now()) {
        return formatKstDateKey(getKstParts(ms));
    }

    function formatKstMonthKey(year, month) {
        return `${year}-${pad2(month)}`;
    }

    function parseKstDateKeyParts(dateKey) {
        const parts = String(dateKey || "")
            .split("-")
            .map(Number);
        if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) return null;
        return { year: parts[0], month: parts[1], day: parts[2] };
    }

    function getKstDayStartMsFromParts(parts) {
        if (!parts) return NaN;
        return Date.UTC(parts.year, parts.month - 1, parts.day) - KST_OFFSET_MS;
    }

    function getKstDayStartMs(dateKey) {
        return getKstDayStartMsFromParts(parseKstDateKeyParts(dateKey));
    }

    function getKstDateScopeBounds(dateKey) {
        const startMs = getKstDayStartMs(dateKey);
        return Number.isFinite(startMs) ? { startMs, endMs: startMs + DAY_MS } : null;
    }

    function getKstMonthStartMs(year, month) {
        return Date.UTC(year, month - 1, 1) - KST_OFFSET_MS;
    }

    function getNextKstDayStartMs(ms) {
        const parts = getKstParts(ms);
        return Date.UTC(parts.year, parts.month - 1, parts.day + 1) - KST_OFFSET_MS;
    }

    function isSameKstDate(a, b) {
        const first = getKstParts(a);
        const second = getKstParts(b);
        return first.year === second.year && first.month === second.month && first.day === second.day;
    }

    function formatKstDateTime(ms, { seconds = false } = {}) {
        const parts = getKstParts(ms);
        const secondText = seconds ? `:${pad2(parts.seconds)}` : "";
        return `${parts.year}.${pad2(parts.month)}.${pad2(parts.day)} ${pad2(parts.hours)}:${pad2(parts.minutes)}${secondText}`;
    }

    function formatKstTime(ms, { seconds = false } = {}) {
        const parts = getKstParts(ms);
        const secondText = seconds ? `:${pad2(parts.seconds)}` : "";
        return `${pad2(parts.hours)}:${pad2(parts.minutes)}${secondText}`;
    }

    function mergeWatchRanges(ranges, mergeGapMs = DEFAULT_WATCH_RANGE_MERGE_GAP_MS) {
        const normalized = (Array.isArray(ranges) ? ranges : [])
            .map((range) => {
                const startAt = Math.round(Number(range?.startAt) || Number(range?.start) || 0);
                const endAt = Math.round(Number(range?.endAt) || Number(range?.end) || 0);
                return Number.isFinite(startAt) &&
                    Number.isFinite(endAt) &&
                    startAt > 0 &&
                    endAt <= MAX_DATE_MS &&
                    endAt > startAt
                    ? { startAt, endAt }
                    : null;
            })
            .filter(Boolean)
            .sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);

        const merged = [];
        for (const range of normalized) {
            const last = merged[merged.length - 1];
            if (last && range.startAt <= last.endAt + mergeGapMs) {
                last.endAt = Math.max(last.endAt, range.endAt);
            } else {
                merged.push({ ...range });
            }
        }
        return merged;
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
        return mergeWatchRanges(rows, 0)
            .map((range) => ({ startAt: Math.max(lower, range.startAt), endAt: Math.min(upper, range.endAt) }))
            .filter(
                (range) => range.endAt > range.startAt && range.endAt - range.startAt <= MAX_WATCH_RANGE_DAYS * DAY_MS
            )
            .reduce((merged, range) => {
                const last = merged[merged.length - 1];
                if (
                    last &&
                    range.startAt <= last.endAt + mergeGapMs &&
                    range.endAt - last.startAt <= MAX_WATCH_RANGE_DAYS * DAY_MS
                )
                    last.endAt = Math.max(last.endAt, range.endAt);
                else merged.push(range);
                return merged;
            }, []);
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

    // 방송별로 상세 구간과 구간이 남지 않은 누적초를 구분한 뒤, 필요한 범위(방송·채널)에서 겹침을 제거한다.
    function getEntryWatchTimeParts(record, sessionDetails, collectSessionDays) {
        const allRanges = [];
        let representedSeconds = 0;
        let residualSeconds = 0;
        for (const session of Array.isArray(sessionDetails) ? sessionDetails : []) {
            if (!session || typeof session !== "object") continue;
            const storedSeconds = Math.max(0, Number(session.watchedSeconds) || 0);
            const ranges = normalizeSessionWatchRanges(session);
            const rangeSeconds = sumWatchRanges(ranges);
            representedSeconds += Math.max(storedSeconds, rangeSeconds);
            residualSeconds += Math.max(0, storedSeconds - rangeSeconds);
            allRanges.push(...ranges);
            collectSessionDays?.(session, ranges);
        }
        const storedSeconds = Math.max(0, Number(record?.watchedSeconds) || 0);
        residualSeconds += Math.max(0, storedSeconds - representedSeconds);
        return { ranges: allRanges, residualSeconds };
    }

    // UI용 연속 세션으로 합치기 전의 원본 세션을 전달한다.
    function getUniqueWatchTotals(record, sessionDetails) {
        const exactRangesByDate = {};
        const representedDailySeconds = {};
        const residualDailySeconds = {};
        const parts = getEntryWatchTimeParts(record, sessionDetails, (session, ranges) => {
            const sessionRangesByDate = {};
            for (const range of ranges) {
                addWatchRangeToRangesByDate(exactRangesByDate, range);
                addWatchRangeToRangesByDate(sessionRangesByDate, range);
            }
            const sessionRangeDailySeconds = sumWatchRangesByDate(sessionRangesByDate);
            const sessionDailySeconds = normalizeDailySeconds(session.dailySeconds);
            const sessionDateKeys = new Set([
                ...Object.keys(sessionDailySeconds),
                ...Object.keys(sessionRangeDailySeconds),
            ]);
            for (const dateKey of sessionDateKeys) {
                const seconds = Number(sessionDailySeconds[dateKey]) || 0;
                const rangeDailySeconds = Number(sessionRangeDailySeconds[dateKey]) || 0;
                representedDailySeconds[dateKey] =
                    (Number(representedDailySeconds[dateKey]) || 0) + Math.max(seconds, rangeDailySeconds);
                residualDailySeconds[dateKey] =
                    (Number(residualDailySeconds[dateKey]) || 0) + Math.max(0, seconds - rangeDailySeconds);
            }
        });
        const watchedSeconds = sumWatchRanges(parts.ranges) + parts.residualSeconds;
        const exactDailySeconds = sumWatchRangesByDate(exactRangesByDate);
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

        return { watchedSeconds, dailySeconds };
    }

    function getChannelWatchSecondsById(history) {
        const groups = new Map();
        const entries = history?.entries;
        for (const entry of entries && typeof entries === "object" ? Object.values(entries) : []) {
            const id = normalizeChzzkChannelId(entry?.channelId);
            if (!id) continue;
            const { ranges, residualSeconds } = getEntryWatchTimeParts(entry, entry.sessionDetails);
            if (!Number.isFinite(residualSeconds) || (!ranges.length && !residualSeconds)) continue;
            if (!groups.has(id)) groups.set(id, { ranges: [], residualSeconds: 0 });
            const group = groups.get(id);
            group.residualSeconds += residualSeconds;
            for (const range of ranges) group.ranges.push(range);
        }
        const seconds = new Map();
        for (const [id, group] of groups) seconds.set(id, sumWatchRanges(group.ranges, 0) + group.residualSeconds);
        return seconds;
    }

    function trimMapToSize(map, maxSize) {
        while (map.size > maxSize) {
            const oldestKey = map.keys().next().value;
            if (oldestKey === undefined) break;
            map.delete(oldestKey);
        }
    }

    function touchMapEntry(map, key, value, maxSize) {
        map.delete(key);
        map.set(key, value);
        trimMapToSize(map, maxSize);
        return value;
    }

    function normalizeWatchMetadataTime(value, now = Date.now()) {
        const at = Math.round(Number(value));
        return Number.isSafeInteger(at) &&
            at > 0 &&
            at <= now + MAX_FUTURE_WATCH_SKEW_MS &&
            at < Date.UTC(10000, 0, 1) - KST_OFFSET_MS
            ? at
            : 0;
    }

    function normalizeTitleHistory(value, channelName = "", maxSize = 20, now = Date.now()) {
        const rows = Array.isArray(value) ? value.slice(-MAX_TITLE_HISTORY_INPUT) : [];
        const byTitle = new Map();

        for (const row of rows) {
            let title = "";
            let firstSeenAt = 0;
            let lastSeenAt = 0;

            if (typeof row === "string") {
                title = cleanEntryTitle(row.slice(0, MAX_TITLE_LENGTH), channelName);
            } else if (row && typeof row === "object") {
                title = cleanEntryTitle(
                    pickString(
                        ...[row.title, row.name, row.value].map((value) =>
                            String(value ?? "").slice(0, MAX_TITLE_LENGTH)
                        )
                    ),
                    channelName
                );
                firstSeenAt = Number(row.firstSeenAt) || Number(row.seenAt) || Number(row.createdAt) || 0;
                lastSeenAt = Number(row.lastSeenAt) || Number(row.updatedAt) || firstSeenAt;
            }

            if (!title || title === "\uC81C\uBAA9 \uC5C6\uB294 \uB77C\uC774\uBE0C") continue;
            if (!firstSeenAt) firstSeenAt = lastSeenAt || now;
            if (!lastSeenAt) lastSeenAt = firstSeenAt;

            const existing = byTitle.get(title);
            if (existing) {
                existing.firstSeenAt = Math.min(existing.firstSeenAt, firstSeenAt);
                existing.lastSeenAt = Math.max(existing.lastSeenAt, lastSeenAt);
            } else {
                byTitle.set(title, { title, firstSeenAt, lastSeenAt });
            }
        }

        return Array.from(byTitle.values())
            .sort((a, b) => a.firstSeenAt - b.firstSeenAt || a.lastSeenAt - b.lastSeenAt)
            .slice(-maxSize);
    }

    function addTitleHistory(target, title, firstSeenAt = Date.now(), lastSeenAt = firstSeenAt, maxSize = 20) {
        if (!target) return;

        const clean = cleanEntryTitle(String(title ?? "").slice(0, MAX_TITLE_LENGTH), target.channelName);
        if (!clean || clean === "\uC81C\uBAA9 \uC5C6\uB294 \uB77C\uC774\uBE0C") return;

        const first = Number(firstSeenAt) || Date.now();
        const last = Number(lastSeenAt) || first;
        const history = normalizeTitleHistory(target.titleHistory, target.channelName, maxSize);
        const existing = history.find((row) => row.title === clean);

        if (existing) {
            existing.firstSeenAt = Math.min(existing.firstSeenAt, first);
            existing.lastSeenAt = Math.max(existing.lastSeenAt, last);
        } else {
            history.push({ title: clean, firstSeenAt: first, lastSeenAt: last });
        }

        target.titleHistory = history
            .sort((a, b) => a.firstSeenAt - b.firstSeenAt || a.lastSeenAt - b.lastSeenAt)
            .slice(-maxSize);
    }

    async function fetchJson(url, { signal, timeoutMs = 12000, ...init } = {}) {
        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();

        if (signal) {
            if (signal.aborted) controller.abort();
            else signal.addEventListener("abort", onExternalAbort, { once: true });
        }

        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
            const res = await fetch(url, {
                credentials: "include",
                ...init,
                signal: controller.signal,
            });
            if (!res.ok) {
                const error = new Error(`HTTP ${res.status}`);
                error.retryAfter = res.headers?.get("Retry-After");
                throw error;
            }
            return await res.json();
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener("abort", onExternalAbort);
        }
    }

    function readChzzkChannelList(items) {
        const results = new Map();
        for (const item of items) {
            const channel = item?.channel;
            const id = channel?.channelId;
            if (typeof id !== "string" || !/^[a-f0-9]{32}$/i.test(id) || typeof channel.channelName !== "string")
                continue;
            const name = channel.channelName.trim().slice(0, 100);
            const key = id.toLowerCase();
            if (name && !results.has(key))
                results.set(key, {
                    id: channel.channelId,
                    name,
                    image: normalizeChzzkImageUrl(channel.channelImageUrl),
                });
        }
        return [...results.values()];
    }

    async function fetchChzzkFollowingChannels({ signal }) {
        const maxFollowingChannels = 505;
        const params = new URLSearchParams({ page: "0", size: maxFollowingChannels, sortType: "FOLLOW" });
        try {
            const response = await fetchJson(`https://api.chzzk.naver.com/service/v1/channels/followings?${params}`, {
                signal,
            });
            if (response?.code === 401) return { status: "login-required" };
            if (response?.code !== 200 || !Array.isArray(response.content?.followingList))
                return { status: "lookup-error" };
            return {
                status: "ok",
                channels: readChzzkChannelList(response.content.followingList.slice(0, maxFollowingChannels)),
            };
        } catch (error) {
            if (signal?.aborted) throw error;
            return { status: error?.message === "HTTP 401" ? "login-required" : "lookup-error" };
        }
    }

    function mediaFileNamePart(value, maxLength, maxBytes, fallback) {
        const clean = String(value || "")
            // eslint-disable-next-line no-control-regex -- strip characters disallowed in local file names.
            .replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "_")
            .replace(/\s+/g, " ")
            .trim();
        let result = "";
        let bytes = 0;
        for (const char of clean) {
            const code = char.codePointAt(0);
            const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
            if (result.length + char.length > maxLength || bytes + size > maxBytes) break;
            result += char;
            bytes += size;
        }
        return result.replace(/[. ]+$/, "") || fallback;
    }

    async function getMediaFileNameLabel({ live, id, signal, credentials = "include" }) {
        let title = mediaFileNamePart(`${live ? "라이브" : "다시보기"} ${id}`, 90, 150, "영상");
        let channelName = "스트리머 정보 없음";
        try {
            const endpoint = live
                ? `service/v3/channels/${encodeURIComponent(id)}/live-detail`
                : `service/v2/videos/${encodeURIComponent(id)}`;
            const json = await fetchJson(`https://api.chzzk.naver.com/${endpoint}`, {
                signal,
                timeoutMs: 3500,
                credentials,
            });
            const detail = json?.content;
            const verified =
                json?.code === 200 &&
                (live
                    ? detail?.channel?.channelId === id && detail.status === "OPEN"
                    : String(detail?.videoNo) === String(id));
            if (verified) {
                title = mediaFileNamePart(live ? detail.liveTitle : detail.videoTitle, 90, 150, title);
                channelName = mediaFileNamePart(detail.channel?.channelName, 40, 60, channelName);
            }
        } catch (_) {
            // The current route ID is safer than a DOM title retained across SPA navigation.
        }
        return `${title} - ${channelName}`;
    }

    function createCommentDeviceId() {
        return globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    }

    async function getCommentDeviceId() {
        if (commentDeviceId) return commentDeviceId;
        if (commentDeviceIdPromise) return commentDeviceIdPromise;

        commentDeviceIdPromise = (async () => {
            const storage = globalThis.chrome?.storage?.local;
            try {
                const data = await storageGet(storage, COMMENT_DEVICE_ID_STORAGE_KEY);
                const existing = compactSpaces(data?.[COMMENT_DEVICE_ID_STORAGE_KEY]);
                if (existing) return existing;

                const next = createCommentDeviceId();
                await storageSet(storage, { [COMMENT_DEVICE_ID_STORAGE_KEY]: next });
                return next;
            } catch (_) {
                return createCommentDeviceId();
            }
        })()
            .then((value) => {
                commentDeviceId = value;
                return value;
            })
            .finally(() => {
                commentDeviceIdPromise = null;
            });

        return commentDeviceIdPromise;
    }

    // 원본 VOD 댓글은 `comments` 키 없이 `commentActive`만 담은 성공 응답을 빈 목록으로 다뤄요.
    // 키가 아예 없을 때만 빈 목록으로 보고, 키가 있는데 형식이 다르면 오류로 남겨요.
    function isCommentListOmitted(content) {
        return !Object.hasOwn(content, "comments") && typeof content.commentActive === "boolean";
    }

    function validateChzzkCommentResponse(content) {
        if (!content || typeof content !== "object") throw new Error("댓글 응답 형식 확인 불가.");
        if (isCommentListOmitted(content)) {
            if (content.bestComments != null && !Array.isArray(content.bestComments)) {
                throw new Error("인기 댓글 응답 형식 확인 불가.");
            }
            return content;
        }
        if (!content.comments || typeof content.comments !== "object" || !Array.isArray(content.comments.data)) {
            throw new Error("댓글 목록 응답 형식 확인 불가.");
        }
        if (content.bestComments != null && !Array.isArray(content.bestComments)) {
            throw new Error("인기 댓글 응답 형식 확인 불가.");
        }
        return content;
    }

    function forEachChzzkComment(rows, visit) {
        const seen = new Set();
        function walk(row) {
            if (!row || typeof row !== "object" || seen.has(row)) return;
            seen.add(row);
            if (Array.isArray(row)) {
                row.forEach(walk);
                return;
            }
            const comment = row.comment || (row.commentType && row);
            if (comment && typeof comment === "object") visit(comment, row);
            if (Array.isArray(row.replyComments)) walk(row.replyComments);
            if (Array.isArray(comment?.replyComments)) walk(comment.replyComments);
        }
        walk(rows);
    }

    function parseCommentOffset(value) {
        const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
        return Number.isSafeInteger(number) && number >= 0 ? number : null;
    }

    function parseChzzkCommentPage(content, { offset = 0, pageSize = 10, visitedOffsets } = {}) {
        validateChzzkCommentResponse(content);
        const comments = isCommentListOmitted(content) ? { data: [] } : content.comments;
        const rows = [...comments.data];
        const normalizedOffset = parseCommentOffset(offset);
        if (normalizedOffset === null) throw new Error("댓글 조회 위치 확인 불가.");
        const bestRows = normalizedOffset === 0 && Array.isArray(content.bestComments) ? [...content.bestComments] : [];
        const normalizedPageSize = Number.isFinite(Number(pageSize)) ? Math.max(1, Math.trunc(pageSize)) : 10;
        const totalCountValue = Number(comments.totalCount ?? comments.commentCount);
        const totalCount = Number.isFinite(totalCountValue) && totalCountValue >= 0 ? totalCountValue : null;
        const page = comments.page;
        let nextOffset = normalizedOffset + rows.length;
        let hasMore = rows.length >= normalizedPageSize;
        let paginationError = "";

        // 인기순·최신순의 다음 위치는 앞쪽 숫자로도 이동해요. 빠진 필드에만 행 수를 더하는 대체 계산을 써요.
        if (page && Object.hasOwn(page, "next")) {
            nextOffset = page.next === null ? 0 : parseCommentOffset(page.next);
            hasMore = rows.length > 0 && nextOffset !== 0;
        }
        if (
            hasMore &&
            (!Number.isSafeInteger(nextOffset) || nextOffset === normalizedOffset || visitedOffsets?.has(nextOffset))
        ) {
            paginationError = "댓글 다음 페이지 확인 불가.";
            hasMore = false;
            nextOffset = normalizedOffset;
        }

        return {
            bestRows,
            commentActive: content.commentActive !== false,
            hasMore,
            nextOffset,
            paginationError,
            rows,
            totalCount,
        };
    }

    async function fetchChzzkCommentPage({
        objectId,
        objectType = "STREAMING_VIDEO",
        limit = 10,
        offset = 0,
        orderType = "ASC",
        originalLoungeId = "",
        signal,
    } = {}) {
        const normalizedObjectId = compactSpaces(objectId);
        if (!normalizedObjectId) throw new Error("댓글 대상 없음.");
        const normalizedOffset = parseCommentOffset(offset);
        if (normalizedOffset === null) throw new Error("댓글 조회 위치 확인 불가.");

        const deviceId = await getCommentDeviceId();
        const params = new URLSearchParams({
            limit: String(Math.max(1, Math.trunc(Number(limit) || 10))),
            offset: String(normalizedOffset),
            orderType: compactSpaces(orderType) || "ASC",
        });
        if (originalLoungeId) params.set("originalLoungeId", compactSpaces(originalLoungeId));

        const url = `${COMMENT_API_BASE}/type/${encodeURIComponent(objectType)}/id/${encodeURIComponent(
            normalizedObjectId
        )}/comments?${params.toString()}`;
        const json = await fetchJson(url, {
            headers: {
                Accept: "application/json",
                "Cache-Control": "no-cache",
                "Front-Client-Platform-Type": "PC",
                "Front-Client-Product-Type": "web",
                "If-Modified-Since": "Mon, 26 Jul 1997 05:00:00 GMT",
                Pragma: "no-cache",
                deviceId,
            },
            signal,
        });
        if (json?.code && json.code !== 200) throw new Error(json.message || `code ${json.code}`);
        return json?.content || null;
    }

    const TIMECODE_RE = /^(?:\d{1,2}:)?\d{1,2}:\d{2}$/;
    const TIMECODE_SCAN_RE = /(?:^|[\s([{])((?:\d{1,2}:)?\d{1,2}:\d{2})(?=$|[\s)\]},.!?])/g;

    function parseTimecodeSeconds(value) {
        const text = String(value ?? "").trim();
        if (!TIMECODE_RE.test(text)) return NaN;

        const parts = text.split(":").map(Number);
        if (parts.some((part) => !Number.isFinite(part))) return NaN;
        if (parts.length === 2) {
            const [minutes, seconds] = parts;
            return seconds < 60 ? minutes * 60 + seconds : NaN;
        }
        if (parts.length === 3) {
            const [hours, minutes, seconds] = parts;
            return minutes < 60 && seconds < 60 ? hours * 3600 + minutes * 60 + seconds : NaN;
        }
        return NaN;
    }

    function* commentTimecodes(text, duration = null) {
        for (const match of text.matchAll(TIMECODE_SCAN_RE)) {
            const label = match[1];
            const seconds = parseTimecodeSeconds(label);
            if (Number.isFinite(seconds) && !(Number.isFinite(duration) && seconds > duration)) {
                yield { label, seconds, index: match.index + match[0].lastIndexOf(label) };
            }
        }
    }

    function getStorageError() {
        return globalThis.chrome?.runtime?.lastError || null;
    }

    function storageGet(area, key, fallback = {}) {
        return new Promise((resolve, reject) => {
            if (!area) {
                resolve(fallback);
                return;
            }
            area.get(key, (data) => {
                const error = getStorageError();
                if (error) reject(error);
                else resolve(data || fallback);
            });
        });
    }

    function storageSet(area, value) {
        return new Promise((resolve, reject) => {
            if (!area) {
                resolve();
                return;
            }
            area.set(value, () => {
                const error = getStorageError();
                if (error) reject(error);
                else resolve();
            });
        });
    }

    function storageRemove(area, key) {
        return new Promise((resolve, reject) => {
            if (!area) {
                resolve();
                return;
            }
            area.remove(key, () => {
                const error = getStorageError();
                if (error) reject(error);
                else resolve();
            });
        });
    }

    function runtimeSendMessage(message) {
        return new Promise((resolve, reject) => {
            const runtime = globalThis.chrome?.runtime;
            if (typeof runtime?.sendMessage !== "function") {
                reject(new Error("Extension messaging is unavailable"));
                return;
            }
            runtime.sendMessage(message, (response) => {
                const error = getStorageError();
                if (error) reject(error);
                else resolve(response);
            });
        });
    }

    const SETTINGS_STORE_MESSAGE_TYPE = "cheese-spanner:settings-store";

    function settingsStoreError(code, current) {
        const error = new Error(`Settings store: ${code}`);
        error.code = code;
        if (current) error.current = current;
        return error;
    }

    /**
     * Chzzk pages write backup-target settings through the worker's settings lock instead of chrome.storage.
     * expected: optional {key: {value} | {absent: true}}; a different stored value rejects with code "conflict".
     */
    function settingsStoreSet(area, values, expected) {
        return new Promise((resolve, reject) => {
            const runtime = globalThis.chrome?.runtime;
            if (typeof runtime?.sendMessage !== "function") {
                reject(settingsStoreError("unavailable"));
                return;
            }
            const message = { type: SETTINGS_STORE_MESSAGE_TYPE, version: 1, area, values };
            if (expected !== undefined) message.expected = expected;
            try {
                runtime.sendMessage(message, (response) => {
                    // Read lastError in this callback even when a response explains the failure.
                    const messagingError = runtime.lastError;
                    if (response?.ok === true && !messagingError) resolve();
                    else if (typeof response?.error === "string")
                        reject(settingsStoreError(response.error, response.current));
                    else reject(settingsStoreError(messagingError ? "unavailable" : "storage-write-failed"));
                });
            } catch (_) {
                reject(settingsStoreError("unavailable"));
            }
        });
    }

    function startStorageChangeListener(listener) {
        const onChanged = globalThis.chrome?.storage?.onChanged;
        if (!onChanged || typeof listener !== "function") return null;
        onChanged.addListener(listener);
        return () => onChanged.removeListener?.(listener);
    }

    root.utils = {
        ...(root.utils || {}),
        verifiedMarks,
        addTitleHistory,
        addWatchRangeToRangesByDate,
        buildChzzkLiveUrl,
        cleanEntryTitle,
        cleanTitle,
        collectWatchSessionRanges,
        compactSpaces,
        fetchChzzkCommentPage,
        fetchChzzkFollowingChannels,
        readChzzkChannelList,
        parseChzzkCommentPage,
        forEachChzzkComment,
        parseTimecodeSeconds,
        commentTimecodes,
        validateChzzkCommentResponse,
        fetchJson,
        formatKstDateKey,
        formatKstDateTime,
        formatKstMonthKey,
        formatKstTime,
        getKstDateKey,
        getMediaFileNameLabel,
        mediaFileNamePart,
        getKstDateScopeBounds,
        getKstDayStartMs,
        getKstMonthStartMs,
        getKstParts,
        getCommentDeviceId,
        getNextKstDayStartMs,
        getWatchSessionRanges,
        getUniqueWatchTotals,
        getChannelWatchSecondsById,
        isLastPage,
        isSameKstDate,
        mergeDailySeconds,
        mergeDailySecondsMax,
        mergeWatchRanges,
        normalizeDailySeconds,
        normalizeChzzkChannelId,
        normalizeChzzkImageUrl,
        normalizeHistoryThumbnailUrl,
        normalizeChzzkLiveUrl,
        normalizeChzzkMediaUrl,
        normalizeCompact,
        normalizeForMatch,
        normalizeTitleHistory,
        normalizeWatchMetadataTime,
        normalizeSessionWatchRanges,
        pad2,
        parseChzzkDate,
        pickArray,
        normalizeChzzkVideoNo,
        pickChzzkVideoNo,
        pickString,
        pickVideoEndDateText,
        pickVideoStartDateText,
        storageGet,
        storageRemove,
        storageSet,
        runtimeSendMessage,
        settingsStoreSet,
        startStorageChangeListener,
        sumWatchRanges,
        sumWatchRangesByDate,
        touchMapEntry,
    };
})();
