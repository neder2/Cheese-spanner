/**
 * shared/vodLiveResumeModel.js — 로컬 라이브 시청 기록과 다시보기 시간축을 대조해
 *   생방송 시청이 끊긴 지점(재생바 핀 좌표)을 계산하는 순수 모델.
 *
 * 실행 컨텍스트: 서비스 워커, isolated world 콘텐츠 스크립트 및 Node 단위 테스트.
 *   DOM, chrome API, 네트워크 요청을 다루지 않고 CheeseSpanner.utils의 날짜·구간 정규화만 사용한다.
 * 공개 API: globalThis.CheeseSpanner.vodLiveResumeModel.
 */
(() => {
    "use strict";

    const root = (globalThis.CheeseSpanner = globalThis.CheeseSpanner || {});
    if (root.vodLiveResumeModel) return;

    const {
        normalizeChzzkChannelId,
        normalizeChzzkVideoNo,
        normalizeSessionWatchRanges,
        parseChzzkDate,
        pickString,
        pickVideoStartDateText,
        watchHistoryStorage,
    } = root.utils || {};

    const SAME_BROADCAST_OPEN_TOLERANCE_MS = 60 * 1000;
    const MIN_CUTOFF_SECONDS = 30;
    const COMPLETION_MARGIN_SECONDS = 90;
    const LEAD_IN_SECONDS = 8;
    const ALREADY_PASSED_MARGIN_SECONDS = 30;
    const REACH_CONSUME_MARGIN_SECONDS = 15;
    const MAX_DURATION_MISMATCH_RATIO = 0.1;
    const MIN_DURATION_MISMATCH_SECONDS = 60;

    function toPositiveFiniteNumber(value) {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
    }

    function toNonNegativeFiniteNumber(value) {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : NaN;
    }

    function normalizeHistoryChannel(value) {
        const id = typeof normalizeChzzkChannelId === "function" ? normalizeChzzkChannelId(value) : value;
        return watchHistoryStorage.channelKey(id);
    }

    function getDetailChannelId(detail) {
        const raw = pickString(
            detail?.channelId,
            detail?.channel?.channelId,
            detail?.channel?.id,
            detail?.channel?.channelNo
        );
        return normalizeHistoryChannel(raw);
    }

    function getDetailLiveId(detail) {
        return pickString(detail?.liveId, detail?.liveNo, detail?.live?.liveId, detail?.live?.liveNo);
    }

    function getDetailVideoNo(detail) {
        const raw = pickString(detail?.videoNo, detail?.videoId, detail?.id);
        return typeof normalizeChzzkVideoNo === "function" ? normalizeChzzkVideoNo(raw) : raw;
    }

    function getDetailOpenMs(detail) {
        const ms = parseChzzkDate(pickVideoStartDateText(detail))?.getTime();
        return Number.isFinite(ms) ? ms : NaN;
    }

    function isDetailEligibleForLiveResume(videoNo, detail) {
        const normalizedVideoNo =
            typeof normalizeChzzkVideoNo === "function" ? normalizeChzzkVideoNo(videoNo) : pickString(videoNo);
        if (!normalizedVideoNo || !detail || typeof detail !== "object" || Array.isArray(detail)) return false;

        const detailVideoNo = getDetailVideoNo(detail);
        if (detailVideoNo && detailVideoNo !== normalizedVideoNo) return false;
        if (String(detail.videoType || "").toUpperCase() !== "REPLAY") return false;
        if (!getDetailChannelId(detail)) return false;
        if (!Number.isFinite(toPositiveFiniteNumber(detail.duration))) return false;
        if (!Number.isFinite(getDetailOpenMs(detail))) return false;
        return true;
    }

    function getEntryLastCutoff(entry, { normalized = false } = {}) {
        if (!entry || typeof entry !== "object") return null;

        let latestRangeEndMs = 0;
        let latestSessionLeftMs = 0;

        if (Array.isArray(entry.sessionDetails)) {
            for (const session of entry.sessionDetails) {
                if (!session || typeof session !== "object") continue;
                const leftAt = Math.round(toPositiveFiniteNumber(session.leftAt || session.lastWatchedAt) || 0);
                const watchedSeconds = toNonNegativeFiniteNumber(session.watchedSeconds) || 0;
                // 워커가 보관한 구간은 이미 시각순으로 합쳐져 있다. 옛 local 형식은 여기서 검증한다.
                const ranges = normalized
                    ? session.watchedRanges
                    : normalizeSessionWatchRanges?.(session, { now: Math.max(Date.now(), leftAt) });
                const endAt = ranges?.at(-1)?.endAt;
                if (endAt > latestRangeEndMs) latestRangeEndMs = endAt;
                if (watchedSeconds > 0 && leftAt > latestSessionLeftMs) {
                    latestSessionLeftMs = leftAt;
                }
            }
        }

        if (latestRangeEndMs > 0) {
            return { cutoffMs: latestRangeEndMs, hasExactRanges: true };
        }

        if (Array.isArray(entry.retiredSessionCheckpoints)) {
            for (const checkpoint of entry.retiredSessionCheckpoints) {
                if (!checkpoint || typeof checkpoint !== "object") continue;
                const watchedSeconds = toNonNegativeFiniteNumber(checkpoint.watchedSeconds) || 0;
                const leftAt = Math.round(toPositiveFiniteNumber(checkpoint.leftAt) || 0);
                if (watchedSeconds > 0 && leftAt > latestSessionLeftMs) {
                    latestSessionLeftMs = leftAt;
                }
            }
        }

        if (latestSessionLeftMs > 0) {
            return { cutoffMs: latestSessionLeftMs, hasExactRanges: false };
        }

        const totalWatched = toNonNegativeFiniteNumber(entry.watchedSeconds) || 0;
        const lastWatchedAt = Math.round(toPositiveFiniteNumber(entry.lastWatchedAt) || 0);
        if (totalWatched > 0 && lastWatchedAt > 0) {
            return { cutoffMs: lastWatchedAt, hasExactRanges: false };
        }

        return null;
    }

    function extractHistoryEntries(rawHistory, { onlyChannel, matches } = {}) {
        onlyChannel = watchHistoryStorage.channelKey(onlyChannel);
        const source = rawHistory && typeof rawHistory === "object" ? rawHistory : {};
        const rawEntries = Array.isArray(source.entries)
            ? source.entries
            : source.entries && typeof source.entries === "object"
              ? Object.values(source.entries)
              : [];

        const entries = [];
        for (const row of rawEntries) {
            if (!row || typeof row !== "object") continue;
            const id = pickString(row.id);
            const channelId = normalizeHistoryChannel(pickString(row.channelId));
            if (!id || !channelId || (onlyChannel && channelId !== onlyChannel)) continue;

            const rawReplayNo = pickString(row.replayVideoNo, row.videoNo, row.videoId);
            const replayVideoNo =
                typeof normalizeChzzkVideoNo === "function" ? normalizeChzzkVideoNo(rawReplayNo) : rawReplayNo;
            const liveOpenMs = parseChzzkDate(row.liveOpenDate)?.getTime();

            const entry = {
                id,
                channelId,
                liveId: pickString(row.liveId),
                replayVideoNo,
                liveOpenMs: Number.isFinite(liveOpenMs) ? liveOpenMs : NaN,
            };
            // 다른 방송의 세션과 구간은 핀 위치에 영향을 주지 않는다.
            if (matches && !matches(entry)) continue;
            const cutoff = source.view === "vod" ? row.vodCutoff : getEntryLastCutoff(row);
            if (cutoff) entries.push({ ...entry, ...cutoff });
        }
        return entries;
    }

    function isMatchingHistoryEntry(entry, videoNo, detail, { originalStartMs, linkedVideoNos = [] } = {}) {
        const detailChannelId = getDetailChannelId(detail);
        if (!detailChannelId || entry.channelId !== detailChannelId) return false;

        const detailLiveId = getDetailLiveId(detail);
        if (entry.liveId && detailLiveId && entry.liveId !== detailLiveId) return false;

        const hasSameOpen =
            Number.isFinite(entry.liveOpenMs) &&
            Number.isFinite(originalStartMs) &&
            Math.abs(entry.liveOpenMs - originalStartMs) <= SAME_BROADCAST_OPEN_TOLERANCE_MS;
        const replayMatches = Boolean(
            entry.replayVideoNo && (entry.replayVideoNo === videoNo || linkedVideoNos.includes(entry.replayVideoNo))
        );

        // A record pointing to another replay cannot belong to this broadcast unless it shares the exact open time.
        if (entry.replayVideoNo && !replayMatches && !hasSameOpen) return false;
        // If both sides expose a liveOpenDate and they do not match within 60s, treat it as a different broadcast.
        if (Number.isFinite(entry.liveOpenMs) && Number.isFinite(originalStartMs) && !hasSameOpen) return false;

        const liveIdMatches = Boolean(entry.liveId && detailLiveId && entry.liveId === detailLiveId);
        return hasSameOpen || liveIdMatches || replayMatches;
    }

    function resolveEffectiveDuration(detailDurationSeconds, mediaDurationSeconds) {
        const detailDuration = toPositiveFiniteNumber(detailDurationSeconds);
        const mediaDuration = toPositiveFiniteNumber(mediaDurationSeconds);
        if (!Number.isFinite(detailDuration)) return NaN;
        if (!Number.isFinite(mediaDuration)) return detailDuration;

        const allowedDiff = Math.max(MIN_DURATION_MISMATCH_SECONDS, detailDuration * MAX_DURATION_MISMATCH_RATIO);
        if (Math.abs(mediaDuration - detailDuration) > allowedDiff) return NaN;
        return mediaDuration;
    }

    function computeLiveResumePin({ videoNo, detail, startInfo, rawHistory, mediaDurationSeconds = NaN } = {}) {
        const normalizedVideoNo =
            typeof normalizeChzzkVideoNo === "function" ? normalizeChzzkVideoNo(videoNo) : pickString(videoNo);
        if (!isDetailEligibleForLiveResume(normalizedVideoNo, detail)) return null;
        if (!startInfo || startInfo.linkedChainIncomplete === true) return null;

        const originalStartMs = Number(startInfo.originalStartMs);
        const segmentStartMs = Number(startInfo.segmentStartMs);
        if (!Number.isFinite(originalStartMs) || !Number.isFinite(segmentStartMs)) return null;

        const durationSeconds = resolveEffectiveDuration(detail.duration, mediaDurationSeconds);
        if (!Number.isFinite(durationSeconds) || durationSeconds <= MIN_CUTOFF_SECONDS + COMPLETION_MARGIN_SECONDS) {
            return null;
        }

        const linkedVideoNos = Array.isArray(startInfo.linkedVideoNos) ? startInfo.linkedVideoNos : [];
        const matches = extractHistoryEntries(rawHistory, {
            onlyChannel: getDetailChannelId(detail),
            matches: (entry) =>
                isMatchingHistoryEntry(entry, normalizedVideoNo, detail, { originalStartMs, linkedVideoNos }),
        });
        if (!matches.length) return null;

        // If the same broadcast has multiple matching local records (e.g. provisional + live),
        // take the latest live watch cutoff across all confirmed matches.
        let best = matches[0];
        for (const candidate of matches.slice(1)) {
            if (
                candidate.cutoffMs > best.cutoffMs ||
                (candidate.cutoffMs === best.cutoffMs && candidate.hasExactRanges && !best.hasExactRanges)
            ) {
                best = candidate;
            }
        }

        const cutoffSeconds = Math.floor((best.cutoffMs - segmentStartMs) / 1000);
        if (cutoffSeconds < MIN_CUTOFF_SECONDS) return null;
        if (cutoffSeconds > durationSeconds - COMPLETION_MARGIN_SECONDS) return null;

        return {
            videoNo: normalizedVideoNo,
            entryId: best.id,
            cutoffMs: best.cutoffMs,
            cutoffSeconds,
            seekTargetSeconds: Math.max(0, cutoffSeconds - LEAD_IN_SECONDS),
            durationSeconds,
            ratio: Math.max(0, Math.min(1, cutoffSeconds / durationSeconds)),
            hasExactRanges: best.hasExactRanges,
        };
    }

    function shouldHidePinForInitialPosition(pin, currentTime) {
        const time = toNonNegativeFiniteNumber(currentTime);
        if (!pin || !Number.isFinite(time)) return false;
        return time >= pin.cutoffSeconds - ALREADY_PASSED_MARGIN_SECONDS;
    }

    function shouldConsumePinAtPosition(pin, currentTime) {
        const time = toNonNegativeFiniteNumber(currentTime);
        if (!pin || !Number.isFinite(time)) return false;
        return time >= pin.cutoffSeconds - REACH_CONSUME_MARGIN_SECONDS;
    }

    root.vodLiveResumeModel = Object.freeze({
        SAME_BROADCAST_OPEN_TOLERANCE_MS,
        MIN_CUTOFF_SECONDS,
        COMPLETION_MARGIN_SECONDS,
        LEAD_IN_SECONDS,
        ALREADY_PASSED_MARGIN_SECONDS,
        REACH_CONSUME_MARGIN_SECONDS,
        getEntryLastCutoff,
        getDetailChannelId,
        isDetailEligibleForLiveResume,
        extractHistoryEntries,
        computeLiveResumePin,
        shouldHidePinForInitialPosition,
        shouldConsumePinAtPosition,
    });
})();
