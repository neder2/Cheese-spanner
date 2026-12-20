/* Channel rules shared by options, page registration controls and the live-start service worker. */
(() => {
    const CHANNELS_KEY = globalThis.CheeseSpannerLegacyIdentifiers.local.liveStartChannels;
    const STATE_KEY = globalThis.CheeseSpannerLegacyIdentifiers.local.liveStartState;
    const STATUS_KEY = globalThis.CheeseSpannerLegacyIdentifiers.local.liveStartStatus;
    const FAST_WAIT_KEY = globalThis.CheeseSpannerLegacyIdentifiers.local.fastWait;
    const MAX_CHANNELS = 32;
    // Earlier Chrome versions can report a five-second alarm while throttling its delivery.
    const FAST_MIN_CHROME_MAJOR = 153;
    const chromeMajor = Number(globalThis.navigator?.userAgent?.match(/\b(?:Headless)?Chrome\/(\d+)\./)?.[1]);
    const supportsFastWait = chromeMajor >= FAST_MIN_CHROME_MAJOR;
    const CHANNEL_ID = /^[a-f0-9]{32}$/i;
    // Declared in host_permissions, but the browser's site access setting can withhold it. Without it the
    // worker's and options page's lookups become CORS requests that the API rejects.
    const API_HOST_PERMISSION = Object.freeze({ origins: Object.freeze(["https://api.chzzk.naver.com/*"]) });

    function parseChannelId(value) {
        const text = typeof value === "string" ? value.trim() : "";
        if (CHANNEL_ID.test(text)) return text.toLowerCase();
        try {
            const url = new URL(text);
            if (url.origin !== "https://chzzk.naver.com" || url.username || url.password) return "";
            return (
                url.pathname
                    .match(/^\/(?:live\/)?([a-f0-9]{32})(?:\/(?:videos|clips|community|about))?\/?$/i)?.[1]
                    .toLowerCase() || ""
            );
        } catch (_) {
            return "";
        }
    }

    function normalizeChannels(value) {
        const result = [];
        const seen = new Set();
        for (const item of Array.isArray(value) ? value.slice(0, MAX_CHANNELS) : []) {
            if (
                typeof item?.channelId !== "string" ||
                !CHANNEL_ID.test(item.channelId) ||
                seen.has(item.channelId.toLowerCase())
            )
                continue;
            const channelId = item.channelId.toLowerCase();
            const channelImageUrl = CheeseSpanner.utils.normalizeChzzkImageUrl(item.channelImageUrl);
            seen.add(channelId);
            result.push({
                channelId,
                channelName: typeof item.channelName === "string" ? item.channelName.trim().slice(0, 100) : "",
                ...(channelImageUrl ? { channelImageUrl } : {}),
                notify: item.notify === true,
                autoOpen: item.autoOpen === true,
            });
        }
        return result;
    }

    function parseSnapshot(json, channelId) {
        const content = json?.content;
        if (json?.code !== 200 || content?.channel?.channelId !== channelId) return null;
        if (content.status !== "OPEN" && content.status !== "CLOSE") return null;
        if (!Number.isSafeInteger(content.liveId) || content.liveId <= 0) return null;
        return {
            liveId: String(content.liveId),
            open: content.status === "OPEN",
            title: typeof content.liveTitle === "string" ? content.liveTitle.trim().slice(0, 300) : "",
            channelName:
                typeof content.channel.channelName === "string" ? content.channel.channelName.trim().slice(0, 100) : "",
        };
    }

    globalThis.CheeseSpannerLiveStart = Object.freeze({
        CHANNELS_KEY,
        STATE_KEY,
        STATUS_KEY,
        FAST_WAIT_KEY,
        FAST_MIN_CHROME_MAJOR,
        supportsFastWait,
        MAX_CHANNELS,
        API_HOST_PERMISSION,
        parseChannelId,
        normalizeChannels,
        parseSnapshot,
    });
})();
