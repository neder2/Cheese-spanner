/** 현재 다시보기의 네이티브 채팅에서 확인한 메시지만 보관한다. */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    const { getVodVideoNoFromPath, getMainVideoElement, isNativeAdBreakActive } = root.utils;
    const POSITION = "data-bcct-vod-position";
    const MAX_MESSAGES = 10000;

    function readPosition(parsed, message, videoNo) {
        const row = parsed.textEl.closest('aside#vod-aside [role="log"] > [class*="_list_"] > [class*="_item_"]');
        const log = row?.parentElement?.parentElement;
        if (!row?.isConnected || log.getAttribute("aria-hidden") === "true") return null;
        row.removeAttribute(POSITION);
        let raw;
        try {
            row.dispatchEvent(
                new CustomEvent("cheese-spanner:vod-chat-position-request", {
                    bubbles: true,
                    detail: JSON.stringify([videoNo, message.key, message.user, message.time]),
                })
            );
            raw = row.getAttribute(POSITION);
        } finally {
            row.removeAttribute(POSITION);
        }
        if (
            !/^\d{1,12}$/.test(raw) ||
            !row.isConnected ||
            !row.contains(parsed.textEl) ||
            !row.contains(parsed.authorEl) ||
            row.parentElement?.parentElement !== log ||
            videoNo !== getVodVideoNoFromPath()
        )
            return null;
        return Number(raw);
    }

    function copyParts(parts) {
        return Object.freeze(parts.map((part) => Object.freeze({ ...part })));
    }

    root.chatTools.createVodCollection = function createVodCollection(videoNo, onChange) {
        const seen = new Set();
        const provisional = new Map();
        const messages = [];
        let nextId = 0;
        let changed = false;
        let full = false;

        function collect(parsed) {
            const message = parsed.pageSource?.message;
            if (
                !parsed.text ||
                parsed.hasPendingBodyImage ||
                parsed.isBlind ||
                parsed.nativeTextMatches !== true ||
                message?.status !== "NORMAL" ||
                videoNo !== getVodVideoNoFromPath()
            )
                return;
            const pending = provisional.get(parsed.nativeIdentity);
            if (!parsed.role && !pending) return;
            const position = readPosition(parsed, message, videoNo);
            if (position === null) return;
            // A seek may rebuild the list with new React keys. The server timestamp and body
            // distinguish actual repetitions. Neither the hash nor the native key goes into panel DOM.
            const identity = JSON.stringify([message.user, message.time, position, message.normalText]);
            const confirmed = root.chatTools.parser.hasNativeCollectionRole(parsed);
            if (pending?.identity === identity) {
                if (confirmed) provisional.delete(parsed.nativeIdentity);
                else if (!parsed.role && message.roleState === "known" && message.verifiedState === "known") {
                    provisional.delete(parsed.nativeIdentity);
                    seen.delete(identity);
                    const index = messages.findIndex((entry) => entry.id === pending.id);
                    if (index >= 0) messages.splice(index, 1);
                    full = false;
                    changed = true;
                }
            }
            if (!parsed.role) return;
            if (seen.has(identity)) return;
            if (messages.length >= MAX_MESSAGES) {
                if (!full) changed = true;
                full = true;
                return;
            }
            seen.add(identity);
            const id = "vod-" + ++nextId;
            if (!confirmed) provisional.set(parsed.nativeIdentity, { identity, id });
            const entry = Object.freeze({
                id,
                recordId: id,
                position,
                unread: true,
                author: parsed.author,
                role: parsed.role,
                text: parsed.text,
                bodyParts: copyParts(parsed.bodyParts),
                badges: copyParts(parsed.badges.slice(0, root.chatTools.parser.MAX_AUTHOR_BADGES)),
                authorColor: parsed.authorColor,
            });
            let index = messages.length;
            while (index && messages[index - 1].position > position) index--;
            messages.splice(index, 0, entry);
            changed = true;
        }

        function publish() {
            if (!changed || videoNo !== getVodVideoNoFromPath()) return;
            changed = false;
            onChange(messages.slice(), full);
        }

        function markRead(ids) {
            const read = new Set(ids);
            for (let i = 0; i < messages.length; i++) {
                const message = messages[i];
                if (!message.unread || !read.has(message.id)) continue;
                messages[i] = Object.freeze({ ...message, unread: false });
                changed = true;
            }
            publish();
        }

        function currentVideo() {
            if (videoNo !== getVodVideoNoFromPath()) return null;
            const video = getMainVideoElement();
            return video?.isConnected &&
                video.closest(".pzp-pc--vod") &&
                Number.isFinite(video.duration) &&
                video.duration > 0 &&
                !isNativeAdBreakActive()
                ? video
                : null;
        }

        function seek(message) {
            const video = currentVideo();
            const seconds = message.position / 1000;
            if (!video || seconds >= video.duration || !messages.includes(message)) return;
            try {
                video.currentTime = seconds;
            } catch (_) {
                return;
            }
            video.dispatchEvent(new Event("cheese-spanner:vod-user-seek", { bubbles: true }));
        }

        return { collect, publish, markRead, currentVideo, seek, hasProvisional: () => provisional.size > 0 };
    };
})();
