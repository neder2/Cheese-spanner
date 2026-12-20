(() => {
    function createTitleHistory({
        KST_OFFSET_MS,
        MAX_FUTURE_WATCH_SKEW_MS,
        compactSpaces,
        pickString,
        parseChzzkDate,
    }) {
        const MAX_TITLE_LENGTH = 500;
        const MAX_TITLE_HISTORY_INPUT = 200;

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
        return {
            cleanTitle,
            cleanEntryTitle,
            normalizeWatchMetadataTime,
            normalizeWatchOpenDate,
            storedTitleRow,
            storedTitleHistory,
            displayTitleHistory,
            normalizeTitleHistory,
            addTitleHistory,
        };
    }
    const modules = (globalThis.CheeseSpannerData ??= {});
    modules.createTitleHistory = createTitleHistory;
})();
