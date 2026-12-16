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
    const WATCH_HISTORY_KEY = "betterChzzkLiveWatchHistory";
    const WATCH_RECENT_KEY = "cheese-spanner:watch-history:recent:v1";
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
    // 한 탭의 전송량과 워커가 여러 번에 걸쳐 받은 상세 보관량은 서로 다르다.
    const MAX_SNAPSHOT_RANGES = 200;
    const MAX_SESSION_WATCH_RANGES = 8192;
    const EXTENDED_RANGE_BUDGET = 2 * 1024 * 1024;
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
            if (last && (startAt < last.startAt || (startAt === last.startAt && endAt < last.endAt))) ordered = false;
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
            residualSeconds += Math.max(0, storedSeconds - rangeSeconds);
            allRanges.push(...ranges);
            collectSessionDays?.(session, ranges);
        }
        const storedSeconds = Math.max(0, Number(record?.watchedSeconds) || 0);
        residualSeconds += Math.max(0, storedSeconds - representedSeconds);
        return { ranges: allRanges, residualSeconds };
    }

    // UI용 연속 세션으로 합치기 전의 원본 세션을 전달한다.
    function getWatchTimeBreakdown(record, sessionDetails) {
        const exactRangesByDate = {};
        const representedDailySeconds = {};
        const residualDailySeconds = {};
        let lastDay, lastDateKey;
        const parts = getEntryWatchTimeParts(record, sessionDetails, (session, ranges) => {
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

    // 방송 API가 주는 초·밀리초 시각도 형식 1이 읽을 수 있는 같은 순간의 ISO 문자열로 바꾼다.
    function normalizeWatchOpenDate(value, now = Date.now()) {
        const text = String(value ?? "");
        if (/^\d{10,13}$/.test(text)) {
            const at = parseChzzkDate(text);
            return normalizeWatchMetadataTime(at?.getTime(), now) ? at.toISOString() : "";
        }
        const day = text.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
        if (!day) return "";
        const utc = Date.parse(day + "T00:00:00Z");
        if (
            !Number.isFinite(utc) ||
            new Date(utc).toISOString().slice(0, 10) !== day ||
            utc < KST_OFFSET_MS ||
            utc - KST_OFFSET_MS > now + MAX_FUTURE_WATCH_SKEW_MS
        )
            return "";
        const dated = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(text)
            ? text.replace(" ", "T") + "+09:00"
            : text;
        return normalizeWatchMetadataTime(Date.parse(dated), now) ? text : "";
    }

    // 보관된 제목은 새로 관측한 제목이 아니다. 접두사와 시각 미상(0)을 그대로 유지한다.
    function storedTitleRow(row, now) {
        const title = typeof row === "string" ? row : (row?.title ?? row?.name ?? row?.value);
        const firstSeenAt = normalizeWatchMetadataTime(row?.firstSeenAt ?? row?.seenAt ?? row?.createdAt, now);
        const last = row?.lastSeenAt ?? row?.updatedAt;
        const lastSeenAt = last === 0 ? 0 : Math.max(firstSeenAt, normalizeWatchMetadataTime(last, now));
        return { title, firstSeenAt, lastSeenAt };
    }

    function storedTitleHistory(value, now = Infinity) {
        if (!Array.isArray(value)) return [];
        const rows = [];
        for (const item of value.slice(-20)) {
            const row = storedTitleRow(item, now);
            if (typeof row.title !== "string" || !row.title) continue;
            row.title = row.title.slice(0, MAX_TITLE_LENGTH);
            rows.push(row);
        }
        return rows;
    }

    // 원문끼리는 합치지 않는다. 현재 제목과 세션에서 추론한 줄은 원문과 겹치지 않는 경우에만 보충한다.
    function displayTitleHistory(value, inferred, channelName) {
        const stored = storedTitleHistory(value, Date.now());
        if (!stored.length) return inferred;
        if (stored.length === 20 || !inferred.length) return stored;
        const known = new Set(stored.map((row) => cleanEntryTitle(row.title, channelName)));
        const extra = inferred.filter((row) => !known.has(row.title)).slice(stored.length - 20);
        return extra.length ? stored.concat(extra).sort((a, b) => a.firstSeenAt - b.firstSeenAt) : stored;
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
    const watchHistoryStorage = Object.freeze({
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
            const request = runtimeSendMessage(message);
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

    function startStorageChangeListener(listener, areaName, storage = globalThis.chrome?.storage) {
        if (typeof listener !== "function") return null;
        const scoped = areaName && storage?.[areaName]?.onChanged;
        // 영역별 이벤트는 변경값만 전달한다. 공용 콜백에는 기존처럼 영역 이름도 넘긴다.
        if (typeof scoped?.addListener === "function" && typeof scoped.removeListener === "function") {
            const handleChange = (changes) => listener(changes, areaName);
            scoped.addListener(handleChange);
            return () => scoped.removeListener(handleChange);
        }
        const onChanged = storage?.onChanged;
        if (typeof onChanged?.addListener !== "function") return null;
        const handleChange = areaName
            ? (changes, area) => {
                  if (area === areaName) listener(changes, area);
              }
            : listener;
        onChanged.addListener(handleChange);
        return () => onChanged.removeListener?.(handleChange);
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
        getWatchTimeBreakdown,
        getChannelWatchSecondsById,
        isLastPage,
        isSameKstDate,
        mergeDailySeconds,
        mergeDailySecondsMax,
        mergeWatchRanges,
        mergeSessionWatchRanges,
        consistentSessionTime,
        incompatibleRangeGrowth,
        normalizeDailySeconds,
        normalizeChzzkChannelId,
        normalizeChzzkImageUrl,
        normalizeHistoryThumbnailUrl,
        normalizeChzzkLiveUrl,
        normalizeChzzkMediaUrl,
        normalizeCompact,
        normalizeForMatch,
        normalizeTitleHistory,
        displayTitleHistory,
        storedTitleHistory,
        storedTitleRow,
        normalizeWatchMetadataTime,
        normalizeWatchOpenDate,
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
        watchHistoryStorage,
        runtimeSendMessage,
        settingsStoreSet,
        startStorageChangeListener,
        sumWatchRanges,
        sumWatchRangesByDate,
        touchMapEntry,
    };
})();
