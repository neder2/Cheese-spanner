/**
 * shared/data.js — DOM에 의존하지 않는 데이터 유틸 (CheeseSpanner.utils에 병합 등록)
 *
 * 실행 컨텍스트: isolated world·옵션·기록 페이지·서비스 워커. shared/data/의 팩토리를 조립한다.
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

    const CHZZK_WEB_ORIGIN = "https://chzzk.naver.com";
    const CHZZK_CHANNEL_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
    const TRUSTED_IMAGE_HOSTS = Object.freeze(["pstatic.net"]);
    const TRUSTED_EXACT_IMAGE_HOSTS = Object.freeze(["livecloud-thumb.akamaized.net"]);
    const TRUSTED_MEDIA_HOSTS = Object.freeze(["pstatic.net"]);
    const TRUSTED_EXACT_MEDIA_HOSTS = Object.freeze(["ex-nlive-streaming.navercdn.com"]);

    // 한 탭의 전송량과 워커가 여러 번에 걸쳐 받은 상세 보관량은 서로 다르다.
    const MAX_SNAPSHOT_RANGES = 200;
    const MAX_SESSION_WATCH_RANGES = 8192;

    const MAX_FUTURE_WATCH_SKEW_MS = 5 * 60 * 1000;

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
        // 채널 영상은 0부터 시작하는 숫자 page를 준다. 중간에 짧은 페이지가 올 수도 있다.
        if (Number.isInteger(content.page) && Number.isInteger(content.totalPages) && content.totalPages >= 0) {
            return content.page + 1 >= content.totalPages;
        }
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

    function normalizeForMatch(value) {
        return compactSpaces(value)
            .toLowerCase()
            .replace(/[^\p{Letter}\p{Number}]+/gu, "");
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
                monitorFeature: "팔로잉 목록",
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
                monitorFeature: "미디어 파일명",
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

    const {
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
    } = globalThis.CheeseSpannerData.createDateTime();

    const {
        cleanTitle,
        cleanEntryTitle,
        normalizeWatchMetadataTime,
        normalizeWatchOpenDate,
        storedTitleRow,
        storedTitleHistory,
        displayTitleHistory,
        normalizeTitleHistory,
        addTitleHistory,
    } = globalThis.CheeseSpannerData.createTitleHistory({
        KST_OFFSET_MS,
        MAX_FUTURE_WATCH_SKEW_MS,
        compactSpaces,
        pickString,
        parseChzzkDate,
    });

    const { fetchJson, createAbortError, defaultTimeoutMs } = globalThis.CheeseSpannerData.createRequest();

    const {
        touchMapEntry,
        isReusableCacheEntry,
        fetchCachedRequest,
        CHANNEL_VIDEO_PAGE_SIZE,
        createChannelVideoPages,
        fetchChannelVideoPage,
    } = globalThis.CheeseSpannerData.createRequestCache({ pickArray, createAbortError, defaultTimeoutMs });

    const {
        getCommentDeviceId,
        validateChzzkCommentResponse,
        forEachChzzkComment,
        parseChzzkCommentPage,
        fetchChzzkCommentPage,
        parseTimecodeSeconds,
        commentTimecodes,
    } = globalThis.CheeseSpannerData.createComments({ compactSpaces, fetchJson, storageGet, storageSet });

    const { watchHistoryStorage } = globalThis.CheeseSpannerData.createWatchHistoryReader({
        MAX_DATE_MS,
        MAX_SNAPSHOT_RANGES,
        MAX_SESSION_WATCH_RANGES,
        storageGet,
        runtimeSendMessage,
    });

    const {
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
    } = globalThis.CheeseSpannerData.createWatchRanges({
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
    });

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
        createAbortError,
        isReusableCacheEntry,
        fetchCachedRequest,
        createChannelVideoPages,
        fetchChannelVideoPage,
        CHANNEL_VIDEO_PAGE_SIZE,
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
