(() => {
    function createDateTime() {
        const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
        const DAY_MS = 24 * 60 * 60 * 1000;
        const MAX_DATE_MS = 8.64e15;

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
        return {
            KST_OFFSET_MS,
            DAY_MS,
            MAX_DATE_MS,
            parseChzzkDate,
            pad2,
            getKstParts,
            formatKstDateKey,
            getKstDateKey,
            formatKstMonthKey,
            getKstDayStartMs,
            getKstDateScopeBounds,
            getKstMonthStartMs,
            getNextKstDayStartMs,
            isSameKstDate,
            formatKstDateTime,
            formatKstTime,
        };
    }
    const modules = (globalThis.CheeseSpannerData ??= {});
    modules.createDateTime = createDateTime;
})();
