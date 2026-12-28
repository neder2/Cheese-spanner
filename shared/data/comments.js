(() => {
    function createComments({ compactSpaces, fetchJson, storageGet, storageSet }) {
        const COMMENT_API_BASE = "https://apis.naver.com/nng_main/nng_comment_api/v1";
        const COMMENT_DEVICE_ID_STORAGE_KEY = globalThis.CheeseSpannerLegacyIdentifiers.local.commentDeviceId;

        let commentDeviceId = "";
        let commentDeviceIdPromise = null;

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
            const bestRows =
                normalizedOffset === 0 && Array.isArray(content.bestComments) ? [...content.bestComments] : [];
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
                (!Number.isSafeInteger(nextOffset) ||
                    nextOffset === normalizedOffset ||
                    visitedOffsets?.has(nextOffset))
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
                monitorFeature: "댓글 조회 · 공용",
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
        return {
            getCommentDeviceId,
            validateChzzkCommentResponse,
            forEachChzzkComment,
            parseChzzkCommentPage,
            fetchChzzkCommentPage,
            parseTimecodeSeconds,
            commentTimecodes,
        };
    }
    const modules = (globalThis.CheeseSpannerData ??= {});
    modules.createComments = createComments;
})();
