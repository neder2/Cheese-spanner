/**
 * features/liveWatchHistory.js — 라이브 재생 시간을 세션 단위로 추적한다.
 *
 * 실행 컨텍스트: https://chzzk.naver.com/live/{channelId}의 isolated content script.
 * 하는 일: 실제 media time이 전진한 구간만 누적하고 15초 간격·가시성 변경·pagehide에 flush한다.
 *   본인 채팅·일반 후원은 확인 즉시 저장하며, 최소 시청 시간에 미달하면 활동만 저장한다.
 *   live-detail이 현재 방송(OPEN)을 확인하기 전에는 세션·활동을 방송 기록에 연결하지 않는다.
 *   같은 방송의 종료(CLOSE)가 확인되면 시청 세션은 유지하고 다시 OPEN이 될 때까지 새 활동만 버린다.
 * 의존: CheeseSpannerSettings와 CheeseSpanner.utils의 DOM, 날짜, 범위 병합, runtime 메시지 유틸.
 * 통신: 누적 절대값 세션 스냅샷과 provisional→live ID migration을 background 단일 writer에 보낸다.
 * 삭제 barrier 응답을 받으면 기존 세션을 버리고 현재 시각부터 새 세션으로 다시 추적한다.
 */
(() => {
    // 시크릿 탭의 기록은 워커에서도 거절한다. 이 문서에서는 활동 수집과 계정 조회도 시작하지 않는다.
    if (globalThis.chrome?.extension?.inIncognitoContext) return;

    const WATCH_HISTORY_MESSAGE_TYPE = "cheese-spanner:watch-history-mutation";
    const WATCH_HISTORY_MESSAGE_VERSION = 1;
    const LIVE_DETAIL_API_BASE = "https://api.chzzk.naver.com/service/v2/channels";
    const TRACK_TICK_MS = 5000;
    const LATE_TICK_MS = TRACK_TICK_MS * 1.5;
    const FLUSH_MS = 15000;
    const FLUSH_RETRY_BASE_MS = 5000;
    const FLUSH_RETRY_MAX_ATTEMPTS = 5;
    const FLUSH_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
    const METADATA_REFRESH_MS = 60000;
    // 방송이 정해진 세션에서 이보다 오래 확인하지 못한 채 조회가 실패하면 새 활동을 멈춰요. 한 번의 실패는 넘기고
    // 연달아 실패하면 마지막으로 확인한 방송을 계속 현재 방송으로 보지 않아요.
    const LIVE_CONFIRMATION_STALE_MS = METADATA_REFRESH_MS * 1.5;
    const FETCH_TIMEOUT_MS = 10000;
    const MAX_TICK_SECONDS = 10;
    const { maxSnapshotRanges, maxSessionRanges, channelKey } = CheeseSpanner.utils.watchHistoryStorage;
    const MAX_EARLIER_RANGES = maxSessionRanges - maxSnapshotRanges;

    const {
        addTitleHistory,
        bindFeatureOptions,
        createContextLossGuard,
        cleanEntryTitle,
        compactSpaces,
        createMutationObserverSync,
        createThrottledDomSync,
        fetchJson,
        getLiveChannelIdFromPath,
        getKstDateKey,
        getMainVideoElement,
        getNextKstDayStartMs,
        mergeWatchRanges,
        mutationMatchesSelector,
        playerMutations,
        onReady,
        pickString,
        runtimeSendMessage,
        startPageChangeDetection,
    } = CheeseSpanner.utils;

    let trackingStopped = false;
    let inPageCache = false;
    // 설정을 읽기 전에는 기록 허용 여부와 최소 시청 시간을 알 수 없다.
    let featureOptions = null;
    let lastPath = location.pathname;
    let attachedVideo = null;
    let session = null;
    let tickTimer = 0;
    let flushTimer = 0;
    let metadataTimer = 0;
    let metadataRequestSeq = 0;
    let domObserver = null;
    let removePageChangeDetection = null;
    let runtimeInstalled = false;
    let lifecycleListenersInstalled = false;
    const pendingClosedSessions = new Set();
    const activityCollector = CheeseSpanner.watchActivity?.createCollector((activity, channelId) => {
        const current = session;
        if (!current || current.closed || current.channelId !== channelId || activity.at < current.enteredAt) return;
        if (
            activity.kind === "chat"
                ? !featureOptions.liveWatchHistoryChatEnabled
                : !featureOptions.liveWatchHistoryDonationEnabled
        )
            return;
        if (current.seenActivityIds.has(activity.id)) return;
        current.seenActivityIds.add(activity.id);
        if (current.seenActivityIds.size > 1000)
            current.seenActivityIds.delete(current.seenActivityIds.values().next().value);
        // 종료·미확인 응답 뒤의 활동은 버린다. 본 ID는 남겨 방송 재확인 뒤 다시 수집하지 않는다.
        // 절전·탭 정지 뒤에는 1분 타이머보다 채팅이 먼저 도착할 수 있다.
        if (
            current.liveUnconfirmed ||
            inPageCache ||
            isLiveConfirmationStale(current) ||
            (attachedVideo && !attachedVideo.isConnected)
        )
            return;
        current.activities.push(activity);
        if (current.activities.length > 500) current.activities.shift();
        current.lastSeenAt = Math.max(current.lastSeenAt, Date.now());
        void flushSession({ target: current });
    });

    function syncActivityCollector() {
        activityCollector?.configure(
            session && {
                channelId: session.channelId,
                sessionId: session.sessionId,
                since: session.enteredAt,
                chat: isFeatureEnabled() && featureOptions.liveWatchHistoryChatEnabled,
                donations: isFeatureEnabled() && featureOptions.liveWatchHistoryDonationEnabled,
            }
        );
    }

    const scheduleDomSync = createThrottledDomSync(syncTrackingState, 250, "시청 기록");

    function isFeatureEnabled() {
        return !trackingStopped && Boolean(featureOptions?.liveWatchHistoryEnabled);
    }

    const contextLost = createContextLossGuard(stopTracking);

    function stopIfContextLost() {
        return trackingStopped || contextLost();
    }

    function stopTracking() {
        if (trackingStopped) return;
        trackingStopped = true;
        if (session) {
            finalizeClosedSession(session);
            session = null;
        }
        for (const current of pendingClosedSessions) finalizeClosedSession(current);
        activityCollector?.stop();
        teardownRuntime();
        unbindOptions?.();
    }

    function getMinSessionSeconds() {
        return Math.max(1, Number(featureOptions.liveWatchHistoryMinMinutes) || 1) * 60;
    }

    function getLiveChannelIdFromUrl() {
        return CheeseSpanner.utils.normalizeChzzkChannelId(getLiveChannelIdFromPath());
    }

    function isLiveRoute() {
        return Boolean(getLiveChannelIdFromUrl());
    }

    function isEnabledForCurrentPage() {
        return isFeatureEnabled() && isLiveRoute();
    }

    function isVideoActive(video) {
        return (
            video instanceof HTMLVideoElement &&
            video.isConnected &&
            !video.paused &&
            !video.ended &&
            Number(video.playbackRate) > 0
        );
    }

    function getVideoMediaTime(video) {
        const value = Number(video?.currentTime);
        return Number.isFinite(value) ? value : null;
    }

    // Returns the seconds to count. A pause or end event arrives after the video stopped, so its final interval
    // counts only as far as the media actually advanced since the last tick, and only when that interval began
    // playing on the same video. Every pause takes a sample, so a seek made while paused is never counted.
    // Likewise the play event that starts playback ends an interval that began stopped on the same video (a pause, or
    // a paused tick, also one after a source reload), so that interval counts nothing even though the media time
    // moved (a seek or a new source while stopped).
    function getCountableWatchSeconds(video, current, deltaSeconds, { finalTick = false, playbackStart = false } = {}) {
        const mediaTime = getVideoMediaTime(video);
        const previousMediaTime = current.lastMediaTime;
        const sameVideo = current.lastSampleVideo === video;
        const sampleRate = current.lastSampleRate;
        const playedSinceSample = current.lastSampleActive === true && sameVideo;
        const stoppedSinceSample = current.lastSampleActive === false && sameVideo;
        if (mediaTime !== null) current.lastMediaTime = mediaTime;
        markMediaSample(current, video);

        if (!sameVideo || deltaSeconds <= 0 || mediaTime === null || previousMediaTime === null) return 0;
        if (!(mediaTime > previousMediaTime + 0.05)) return 0;
        if (video?.seeking || (playbackStart && stoppedSinceSample)) return 0;
        if (!isVideoActive(video) && (!finalTick || !playedSinceSample)) return 0;
        // A waiting event can arrive late. Only the part traversed at the sampled rate was spent watching.
        if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) return 0;
        return Math.min(deltaSeconds, (mediaTime - previousMediaTime) / sampleRate);
    }

    function markMediaSample(current, video) {
        current.lastSampleActive = isVideoActive(video);
        current.lastSampleVideo = video || null;
        current.lastSampleRate = Number(video?.playbackRate);
    }

    function addPendingRange(current, startAt, endAt) {
        if (!current || endAt <= startAt) return;
        // 최소 시간 전이나 긴 저장 실패 중에만, 최근 200개에서 밀려난 미확인 구간이
        // 생긴다. 이 구간은 매 표본마다 다시 정렬하지 않고 다음 성공 때 한 번 보충한다.
        const ranges = mergeWatchRanges([...current.watchedRanges, { startAt, endAt }]);
        if (ranges.length > maxSnapshotRanges) {
            const first = ranges.shift();
            if (!current.confirmedRanges.some((r) => r.startAt <= first.startAt && r.endAt >= first.endAt)) {
                current.earlierRanges.push(first);
                if (current.earlierRanges.length > MAX_EARLIER_RANGES) current.earlierRanges.shift();
            }
        }
        current.watchedRanges = ranges;

        let cursor = startAt;
        while (cursor < endAt) {
            const dateKey = getKstDateKey(cursor);
            const next = Math.min(endAt, getNextKstDayStartMs(cursor));
            const elapsedMs = next - cursor;
            if (elapsedMs > 0) {
                current.pendingByDate[dateKey] = (Number(current.pendingByDate[dateKey]) || 0) + elapsedMs / 1000;
                current.dailyMs[dateKey] = (current.dailyMs[dateKey] || 0) + elapsedMs;
            }
            cursor = next;
        }
    }

    function inferChannelNameFromDom(channelId) {
        if (!channelId) return "";
        const selectors = [
            `a[href="/${channelId}"]`,
            `a[href^="/${channelId}?"]`,
            `a[href^="https://chzzk.naver.com/${channelId}"]`,
        ];

        for (const el of document.querySelectorAll(selectors.join(", "))) {
            const text = compactSpaces(el.textContent);
            if (text && text.length <= 60) return text;
        }

        return "";
    }

    function inferMetadataFromPage(channelId) {
        const ogTitle = pickString(
            document.querySelector('meta[property="og:title"], meta[name="twitter:title"]')?.content
        );
        const channelName = inferChannelNameFromDom(channelId);
        // 2026-10-30 Chrome 실측: og:title은 방제 원문이고 document.title에만 ' - CHZZK'가 붙어요.
        // 메타 제목은 원문 그대로 두고, 사이트 이름은 document.title을 쓸 때만 떼요.
        const title = ogTitle
            ? cleanEntryTitle(ogTitle, channelName)
            : cleanEntryTitle(document.title, channelName, { suffix: "page" });
        const thumbnailUrl = pickString(
            document.querySelector('meta[property="og:image"], meta[name="twitter:image"]')?.content
        );

        return {
            channelId,
            liveId: "",
            title,
            channelName,
            thumbnailUrl,
            liveOpenDate: "",
        };
    }

    function normalizeApiContent(json) {
        return json?.content ?? json?.data ?? json ?? {};
    }

    function extractMetadataFromLiveDetail(json, channelId) {
        const content = normalizeApiContent(json);
        const live = content.live || content.liveDetail || {};
        const channel = content.channel || live.channel || {};
        const channelName = pickString(content.channelName, channel.channelName, channel.name);

        return {
            channelId: pickString(content.channelId, live.channelId, channel.channelId, channelId),
            liveId: pickString(content.liveId, content.liveNo, live.liveId, live.liveNo, content.id),
            status: pickString(content.status, live.status),
            title: cleanEntryTitle(
                pickString(content.liveTitle, content.title, live.liveTitle, live.title),
                channelName
            ),
            channelName,
            thumbnailUrl: pickString(
                content.liveImageUrl,
                content.defaultThumbnailImageUrl,
                content.thumbnailImageUrl,
                live.liveImageUrl,
                live.thumbnailImageUrl
            ),
            liveOpenDate: pickString(content.openDate, content.liveOpenDate, live.openDate, live.liveOpenDate),
        };
    }

    function mergeMetadata(target, metadata, { persistThumbnail = false, persistTitle = false } = {}) {
        if (!target || !metadata) return;
        const nextChannelName = pickString(metadata.channelName, target.channelName);
        for (const key of ["channelId", "liveId", "channelName", "title", "thumbnailUrl", "liveOpenDate"]) {
            const value = compactSpaces(metadata[key]);
            if (!value) continue;
            if (key === "channelName" && !persistTitle) continue;
            if (key === "title") {
                const title = cleanEntryTitle(value, nextChannelName);
                if (title && persistTitle) {
                    target.title = title;
                    target.titleVerified = true;
                    addTitleHistory(target, title);
                } else if (title) {
                    target.provisionalTitle = title;
                }
                continue;
            }
            if (key === "thumbnailUrl" && !persistThumbnail) {
                target.provisionalThumbnailUrl = value;
                continue;
            }
            target[key] = value;
        }
    }

    function createEmptyMetadata(channelId) {
        return {
            channelId,
            liveId: "",
            title: "",
            channelName: "",
            thumbnailUrl: "",
            liveOpenDate: "",
        };
    }

    function isCurrentMetadataRequest(current, requestId, channelId) {
        return (
            requestId === metadataRequestSeq &&
            session === current &&
            getLiveChannelIdFromUrl() === channelId &&
            (!current.channelId || current.channelId === channelId)
        );
    }

    function isLiveConfirmationStale(current) {
        return Date.now() - current.liveConfirmedAt > LIVE_CONFIRMATION_STALE_MS;
    }

    function scheduleMetadataRefresh(delayMs = METADATA_REFRESH_MS) {
        if (metadataTimer) clearTimeout(metadataTimer);
        if (inPageCache || !session || !isEnabledForCurrentPage()) return;
        metadataTimer = setTimeout(refreshMetadata, delayMs);
    }

    function suspendMediaTracking(current) {
        current.liveUnconfirmed = true;
        // 이전 영상의 마지막 시각을 고정하고, 새 영상의 시청 구간은 방송 확인까지 분리한다.
        current.mediaBoundaryAt ??= Date.now();
        current.mediaSamples = [];
    }

    function recheckMediaSource(replaced = true) {
        if (!session || inPageCache) return;
        // 같은 주소에서도 영상이 교체될 수 있다. 교체 전에 시작한 응답은 폐기하고,
        // 플레이어가 재시작을 반복할 때는 한 표본 간격에 한 번만 다시 요청한다.
        metadataRequestSeq++;
        if (replaced || getPinnedLiveId(session)) suspendMediaTracking(session);
        session.mediaCheckPending = true;
        scheduleMetadataRefresh(Math.max(0, (session.nextMediaCheckAt || 0) - performance.now()));
    }

    function acceptMediaSamples(current, samples) {
        if (!samples?.length) return;
        for (const { startAt, endAt, seconds } of samples) {
            current.startedAt = Math.min(current.startedAt, startAt);
            recordWatchTime(current, startAt, endAt, seconds);
        }
    }

    function switchBroadcast(current, metadata) {
        // 종료 표본까지 이전 세션의 대기열에 넣은 뒤 확인된 재생 구간만 넘긴다.
        endSession();
        startSession(metadata);
        if (!session) return;
        session.nextMediaCheckAt = current.nextMediaCheckAt;
        if (metadata && current.mediaSamples?.length) {
            acceptMediaSamples(session, current.mediaSamples);
            void flushSession({ force: true });
        }
    }

    async function refreshMetadata() {
        metadataTimer = 0;
        if (stopIfContextLost()) return;
        const current = session;
        if (!current || !isEnabledForCurrentPage()) return;

        if (current.mediaCheckPending) {
            current.mediaCheckPending = false;
            current.nextMediaCheckAt = performance.now() + TRACK_TICK_MS;
        }
        const requestId = ++metadataRequestSeq;
        const channelId = getLiveChannelIdFromUrl();
        if (!channelId || (current.channelId && current.channelId !== channelId)) return;
        const pageMetadata = inferMetadataFromPage(channelId);
        const requestedAt = Date.now();
        let retryImmediately = false;

        try {
            const url = `${LIVE_DETAIL_API_BASE}/${encodeURIComponent(channelId)}/live-detail`;
            const json = await fetchJson(url, { monitorFeature: "시청 기록", timeoutMs: FETCH_TIMEOUT_MS });
            if (!isCurrentMetadataRequest(current, requestId, channelId)) return;
            // 절전 중에는 요청 제한 타이머도 멈출 수 있다. 복귀 직후 도착한 옛 응답으로
            // 방송을 전환하거나 마지막 확인 시각을 갱신하지 않는다.
            if (Date.now() - requestedAt > LIVE_CONFIRMATION_STALE_MS) {
                current.liveUnconfirmed = true;
                retryImmediately = true;
                return;
            }
            const nextMetadata = extractMetadataFromLiveDetail(json, channelId);
            if (channelKey(nextMetadata.channelId) !== channelKey(channelId))
                throw new Error("Mismatched live-detail channel");
            nextMetadata.channelId = channelId;
            // CLOSE 응답의 liveId는 지난 방송이다. status가 없으면 실제 재생 중인 본영상만 현재 방송의 근거로 쓴다.
            const liveConfirmed =
                nextMetadata.status === "OPEN" || (!nextMetadata.status && isVideoActive(attachedVideo));
            if (liveConfirmed && !nextMetadata.liveId) throw new Error("Missing live-detail broadcast ID");
            const pinnedLiveId = getPinnedLiveId(current);
            if (pinnedLiveId && nextMetadata.liveId && nextMetadata.liveId !== pinnedLiveId) {
                switchBroadcast(current, liveConfirmed ? nextMetadata : null);
                return;
            }
            if (!pinnedLiveId && !liveConfirmed) {
                current.liveUnconfirmed = true;
                mergeMetadata(current, pageMetadata);
                return;
            }
            if (!pinnedLiveId && (current.liveUnconfirmed || isLiveConfirmationStale(current))) {
                // 방송 확인 전 세션의 시작 시각·활동은 나중에 확인된 방송에도 붙이지 않고 새 세션으로 시작한다.
                switchBroadcast(current, nextMetadata);
                return;
            }
            // 같은 방송의 종료·미확인 응답은 시청 세션과 기존 활동을 유지하고 새 활동 연결만 멈춘다.
            current.liveUnconfirmed = !liveConfirmed;
            if (liveConfirmed) current.liveConfirmedAt = requestedAt;
            mergeMetadata(current, pageMetadata);
            mergeMetadata(current, nextMetadata, { persistThumbnail: true, persistTitle: true });
            const samples = nextMetadata.liveId === pinnedLiveId ? current.mediaSamples : null;
            if (samples) {
                current.mediaSamples = null;
                current.mediaBoundaryAt = null;
                acceptMediaSamples(current, samples);
            }
            await promoteSessionRecordId(current);
            if (current.activities.length || samples?.length)
                void flushSession({ target: current, force: Boolean(samples?.length) });
        } catch (_) {
            if (isCurrentMetadataRequest(current, requestId, channelId)) {
                mergeMetadata(current, pageMetadata);
                // 조회가 실패하는 동안 같은 채널이 새 방송을 켰을 수 있어요. 다시 확인될 때까지 새 활동을 붙이지 않아요.
                // 방송 ID가 아직 없는 임시 세션은 시작 시각부터 같은 기준을 써요. 그래야 오프라인 채팅이 나중에 처음 확인된
                // 방송으로 옮겨지지 않고, 확인되면 새 세션으로 시작해요.
                if (isLiveConfirmationStale(current)) current.liveUnconfirmed = true;
                retryImmediately = Date.now() - requestedAt > LIVE_CONFIRMATION_STALE_MS;
            }
        } finally {
            if (session === current && requestId === metadataRequestSeq)
                scheduleMetadataRefresh(retryImmediately ? 0 : METADATA_REFRESH_MS);
        }
    }

    function getRecordId(current) {
        if (current.recordId) return current.recordId;
        if (current.liveId) return `live:${current.liveId}`;
        return `channel:${current.channelId}:provisional:${current.sessionId}`;
    }

    function getPinnedLiveId(current) {
        for (const recordId of [current?.pendingRecordMigrationTarget, current?.recordId]) {
            if (String(recordId || "").startsWith("live:")) return recordId.slice("live:".length);
        }
        return "";
    }

    function takePendingSnapshot(current) {
        const snapshot = {};
        for (const [dateKey, seconds] of Object.entries(current.pendingByDate || {})) {
            const value = Math.round(Number(seconds) || 0);
            if (value > 0) snapshot[dateKey] = value;
        }
        current.pendingByDate = {};
        return snapshot;
    }

    function restorePendingSnapshot(current, snapshot) {
        if (!current || !snapshot) return;
        for (const [dateKey, seconds] of Object.entries(snapshot)) {
            current.pendingByDate[dateKey] = (Number(current.pendingByDate[dateKey]) || 0) + seconds;
        }
    }

    function pendingTotal(snapshot) {
        return Object.values(snapshot || {}).reduce((sum, seconds) => sum + Math.max(0, Number(seconds) || 0), 0);
    }

    function getSessionLeftAt(current) {
        return current?.lastSeenAt || current?.lastWatchedAt || Date.now();
    }

    function hasStoredSessionStateChange(current) {
        if (!current?.storageSessionRecorded) return false;
        if ((current.closed === true) !== (current.storageClosed === true)) return true;
        return getSessionLeftAt(current) > (Number(current.storageLeftAt) || 0);
    }

    function createSessionId() {
        return `${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    }

    function buildSessionSnapshot(current) {
        const dailySeconds = {};
        // 초 단위 누적값은 전체와 같이 버림한다. 올림한 소수점은 자정을 넘긴
        // 동시 시청에서 상세 구간에 없는 시간으로 다시 더해질 수 있다.
        for (const [dateKey, ms] of Object.entries(current.dailyMs)) {
            const value = Math.floor(ms / 1000);
            if (value > 0) dailySeconds[dateKey] = value;
        }
        const storedTitle = current.titleVerified ? current.title || "" : "";
        const storedTitleHistory = current.titleVerified ? current.titleHistory || [] : [];
        return {
            kind: "upsertSessionSnapshot",
            recordId: getRecordId(current),
            activities: getRecordId(current).startsWith("live:") ? current.activities.slice() : [],
            entry: {
                channelId: current.channelId || "",
                liveId: current.liveId || "",
                title: storedTitle,
                channelName: current.channelName || "",
                thumbnailUrl: current.thumbnailUrl || "",
                liveOpenDate: current.liveOpenDate || "",
                firstWatchedAt: current.startedAt,
                lastWatchedAt: current.lastSeenAt || current.lastWatchedAt || Date.now(),
                titleHistory: storedTitleHistory,
            },
            session: {
                id: current.sessionId,
                title: storedTitle,
                enteredAt: current.startedAt || current.enteredAt,
                leftAt: current.lastSeenAt || current.lastWatchedAt || Date.now(),
                watchedSeconds: Math.max(0, Math.floor(current.watchedSeconds)),
                dailySeconds,
                watchedRanges: current.watchedRanges.slice(),
                closed: current.closed === true,
            },
        };
    }

    async function sendWatchHistoryMutation(operation) {
        const response = await runtimeSendMessage({
            type: WATCH_HISTORY_MESSAGE_TYPE,
            version: WATCH_HISTORY_MESSAGE_VERSION,
            operation,
        });
        if (!response?.ok) throw new Error(response?.error || "Watch history mutation failed");
        return response.result || {};
    }

    async function promoteSessionRecordId(current) {
        if (!current?.liveId) return;
        const pendingSourceRecordId = current.pendingRecordMigrationSource || "";
        const pendingTargetRecordId = current.pendingRecordMigrationTarget || "";
        const existingRecordId = getRecordId(current);
        if (!pendingSourceRecordId && existingRecordId.startsWith("live:")) {
            current.liveId = existingRecordId.slice("live:".length);
            return;
        }

        const sourceRecordId = pendingSourceRecordId || existingRecordId;
        if (!sourceRecordId.startsWith("channel:") || !sourceRecordId.includes(":provisional:")) return;
        const targetRecordId = pendingTargetRecordId || `live:${current.liveId}`;
        const shouldMigrate =
            Boolean(pendingSourceRecordId) || current.storageSessionRecorded || current.flushInProgress;
        current.liveId = targetRecordId.slice("live:".length);
        if (!shouldMigrate) {
            current.recordId = targetRecordId;
            return;
        }

        current.pendingRecordMigrationSource = sourceRecordId;
        current.pendingRecordMigrationTarget = targetRecordId;
        try {
            const result = await sendWatchHistoryMutation({
                kind: "migrateRecordId",
                sourceRecordId,
                targetRecordId,
            });
            if (
                current.pendingRecordMigrationSource === sourceRecordId &&
                current.pendingRecordMigrationTarget === targetRecordId
            ) {
                if (result.status === "ignored") {
                    current.recordId = sourceRecordId;
                    // An in-flight first snapshot can still establish the provisional record.
                    if (result.reason === "missing-source") return;
                } else {
                    current.recordId = targetRecordId;
                }
                current.pendingRecordMigrationSource = "";
                current.pendingRecordMigrationTarget = "";
            }
        } catch (_) {
            if (
                current.pendingRecordMigrationSource === sourceRecordId &&
                current.pendingRecordMigrationTarget === targetRecordId
            ) {
                current.recordId = sourceRecordId;
            }
            // 다음 metadata refresh에서 같은 직렬 migration을 다시 시도한다.
        }
    }

    function resetSessionAfterBarrier(current, barrier = 0) {
        if (!current || current.closed === true || session !== current) return;
        const now = Math.max(Date.now(), Math.round(Number(barrier) || 0) + 1);
        current.sessionId = createSessionId();
        if (current.mediaSamples) current.mediaSamples = [];
        current.enteredAt = now;
        current.startedAt = now;
        current.lastWatchedAt = now;
        current.lastSeenAt = now;
        current.watchedSeconds = 0;
        current.dailyMs = {};
        current.watchedRanges = [];
        current.confirmedRanges = [];
        current.earlierRanges = [];
        current.retryRecentOnly = false;
        current.pendingByDate = {};
        current.activities = [];
        current.seenActivityIds = new Set();
        current.storageSessionRecorded = false;
        current.storageClosed = false;
        current.storageLeftAt = 0;
        current.closed = false;
        current.lastTickAt = performance.now();
        current.lastTickWallAt = now;
        current.lastMediaTime = getVideoMediaTime(attachedVideo);
        markMediaSample(current, attachedVideo);
        current.titleHistory = [];
        current.pendingRecordMigrationSource = "";
        current.pendingRecordMigrationTarget = "";
        if (current.titleVerified) addTitleHistory(current, current.title, now);
        current.recordId = "";
        current.recordId = getRecordId(current);
        syncActivityCollector();
    }

    function clearFlushRetryTimer(current) {
        if (!current?.flushRetryTimer) return;
        clearTimeout(current.flushRetryTimer);
        current.flushRetryTimer = 0;
    }

    function resetFlushRetryState(current) {
        if (!current) return;
        clearFlushRetryTimer(current);
        current.flushRetryAttempts = 0;
    }

    function finalizeClosedSession(current) {
        if (!current) return;
        resetFlushRetryState(current);
        current.flushFinalized = true;
        pendingClosedSessions.delete(current);
    }

    function scheduleFlushRetry(current, retryForce) {
        if (!current || current.flushFinalized || current.flushRetryTimer) return;
        const burstExhausted = current.flushRetryAttempts >= FLUSH_RETRY_MAX_ATTEMPTS;
        const delayMs = burstExhausted
            ? FLUSH_RETRY_COOLDOWN_MS
            : FLUSH_RETRY_BASE_MS * 2 ** Math.max(0, current.flushRetryAttempts - 1);
        current.flushRetryTimer = setTimeout(() => {
            current.flushRetryTimer = 0;
            if (!current.flushFinalized) {
                // 장기 장애 중에는 첫 재시도 묶음을 반복하지 않는다. 성공하거나 다시 켜면 초기화한다.
                void flushSession({
                    force: retryForce || current.closed === true,
                    retryAttempt: true,
                    target: current,
                });
            }
        }, delayMs);
    }

    function acknowledgeRanges(current, operation) {
        if (!current.closed) current.confirmedRanges = operation.session.watchedRanges;
        // 대기 중 새 구간이 들어오거나 가장 오래된 구간이 한도로 빠질 수 있다.
        // 보낸 마지막 객체까지만 제거하고, 복구 확인 직후 남은 구간을 이어 보낸다.
        if (operation.earlierRanges) {
            const last = current.earlierRanges.indexOf(operation.earlierRanges.at(-1));
            if (last >= 0) current.earlierRanges.splice(0, last + 1);
        }
        if (current.retryRecentOnly && current.earlierRanges.length) current.flushAgainRequested = true;
        current.retryRecentOnly = false;
    }

    async function flushSession({ force = false, retryAttempt = false, target = session } = {}) {
        const current = target;
        if (!current || current.flushFinalized || stopIfContextLost()) return;
        if (current.flushInProgress) {
            current.flushAgainRequested = true;
            current.flushAgainForce = current.flushAgainForce || force || current.closed === true;
            return;
        }
        if (!retryAttempt) resetFlushRetryState(current);

        if (session === current && current.closed !== true) accrueWatchTime();

        const totalWatched = Math.floor(current.watchedSeconds);
        const hasActivities = current.activities.length > 0 && getRecordId(current).startsWith("live:");
        // Once this session is stored, keep updating it even if the minimum is raised later; otherwise its new
        // seconds, leftAt and closed state would stop being saved.
        const activityOnly = totalWatched < getMinSessionSeconds() && !current.storageSessionRecorded;
        if (activityOnly && !hasActivities) {
            if (force && current.closed === true) finalizeClosedSession(current);
            return;
        }

        const snapshot = takePendingSnapshot(current);
        const deltaSeconds = pendingTotal(snapshot);
        const shouldUpdateSession = (force || current.closed === true) && hasStoredSessionStateChange(current);
        const includeEarlier = !activityOnly && current.earlierRanges.length > 0 && (!current.retryRecentOnly || force);
        if (
            deltaSeconds <= 0 &&
            !includeEarlier &&
            !shouldUpdateSession &&
            !current.pendingRecordMigrationSource &&
            !hasActivities
        ) {
            if (current.closed === true && current.storageSessionRecorded && current.storageClosed === true) {
                finalizeClosedSession(current);
            }
            return;
        }

        current.flushInProgress = true;
        current.sendingWatch = !activityOnly;
        current.flushAgainRequested = false;
        current.flushAgainForce = false;
        let discardedByBarrier = false;
        let flushFailed = false;
        if (current.pendingRecordMigrationSource) await promoteSessionRecordId(current);
        if (current.flushFinalized) return;
        const operation = buildSessionSnapshot(current);
        if (activityOnly) operation.kind = "appendActivities";
        else if (includeEarlier) operation.earlierRanges = current.earlierRanges.slice();

        try {
            const result = await sendWatchHistoryMutation(operation);
            // 탭의 시크릿 표시를 읽을 수 없는 환경에서도 거절된 요청을 계속 확대·재전송하지 않는다.
            if (result.status === "ignored" && result.reason === "incognito") {
                stopTracking();
                return;
            }
            discardedByBarrier =
                result.status === "ignored" && (result.reason === "deleted" || result.reason === "retired");
            if (discardedByBarrier && operation.recordId === getRecordId(current)) {
                resetSessionAfterBarrier(current, result.barrier);
            } else if (discardedByBarrier) {
                restorePendingSnapshot(current, snapshot);
                current.flushAgainRequested = true;
                current.flushAgainForce = current.flushAgainForce || force;
            } else {
                if (!activityOnly) {
                    current.storageSessionRecorded = true;
                    current.storageLeftAt = operation.session.leftAt;
                    current.storageClosed = operation.session.closed;
                    if (result.status === "applied") acknowledgeRanges(current, operation);
                    else if (result.status === "ignored") current.retryRecentOnly = true;
                }
                const savedActivityIds = new Set(operation.activities.map((activity) => activity.id));
                current.activities = current.activities.filter((activity) => !savedActivityIds.has(activity.id));
                flushFailed = Boolean(current.pendingRecordMigrationSource);
            }
        } catch (_) {
            flushFailed = true;
            // 장애 중에는 기존 크기의 요청만 반복한다. 마감 시에는 남은 구간도 보낸다.
            if (!activityOnly) current.retryRecentOnly = true;
            restorePendingSnapshot(current, snapshot);
        } finally {
            current.flushInProgress = false;
            current.sendingWatch = false;
            const needsFollowUp = current.flushAgainRequested;
            const followUpForce = current.flushAgainForce || current.closed === true;
            current.flushAgainRequested = false;
            current.flushAgainForce = false;
            if (flushFailed) {
                if (needsFollowUp && followUpForce) {
                    void flushSession({ force: true, target: current });
                } else if (force || current.closed === true) {
                    current.flushRetryAttempts = Math.min(
                        FLUSH_RETRY_MAX_ATTEMPTS,
                        (Number(current.flushRetryAttempts) || 0) + 1
                    );
                    scheduleFlushRetry(current, force);
                } else {
                    resetFlushRetryState(current);
                }
            } else {
                resetFlushRetryState(current);
                if (needsFollowUp) {
                    void flushSession({ force: followUpForce, target: current });
                } else if (current.closed === true) {
                    finalizeClosedSession(current);
                }
            }
        }
    }

    function accrueWatchTime({ finalTick = false, playbackStart = false } = {}) {
        const current = session;
        if (!current || current.closed === true || inPageCache) return;

        const now = performance.now();
        const watchedAt = Date.now();
        const previousWallAt = current.lastTickWallAt;
        const elapsedMs = now - current.lastTickAt;
        const elapsedSeconds = Math.min(Math.max(0, elapsedMs / 1000), MAX_TICK_SECONDS);
        current.lastTickAt = now;
        current.lastTickWallAt = watchedAt;

        const deltaSeconds = getCountableWatchSeconds(attachedVideo, current, elapsedSeconds, {
            finalTick,
            playbackStart,
        });
        if (deltaSeconds <= 0) return;

        // 영상이 표본 사이 시간만큼 계속 진행했고 두 시계의 차이가 1ms 미만일 때만
        // 같은 경계를 재사용한다. 실제 정지·탐색이나 늦은 타이머의 빈틈은 합치지 않는다.
        const continuous =
            previousWallAt === (current.mediaSamples?.at(-1)?.endAt ?? current.lastWatchedAt) &&
            elapsedMs <= MAX_TICK_SECONDS * 1000 &&
            deltaSeconds === elapsedSeconds &&
            Math.abs(watchedAt - previousWallAt - elapsedMs) < 1;
        const rangeStartAt = continuous ? previousWallAt : Math.max(0, Math.round(watchedAt - deltaSeconds * 1000));
        const samples = current.mediaSamples;
        if (samples) {
            const last = samples.at(-1);
            if (last && last.endAt === rangeStartAt) {
                last.endAt = watchedAt;
                last.seconds += deltaSeconds;
            } else {
                samples.push({ startAt: rangeStartAt, endAt: watchedAt, seconds: deltaSeconds });
                if (samples.length > maxSessionRanges) samples.shift();
            }
            return;
        }
        recordWatchTime(current, rangeStartAt, watchedAt, deltaSeconds);
    }

    function recordWatchTime(current, rangeStartAt, watchedAt, deltaSeconds) {
        current.watchedSeconds += deltaSeconds;
        addPendingRange(current, rangeStartAt, watchedAt);
        // 시계가 전날로 되감겼다가 다시 자정을 넘어도 양쪽 날짜의 실제 관측 범위를 보낸다.
        // 활동 수집 시작 기준인 enteredAt은 바꾸지 않는다.
        if (
            rangeStartAt > 0 &&
            rangeStartAt < current.startedAt &&
            getKstDateKey(rangeStartAt) !== getKstDateKey(current.startedAt)
        )
            current.startedAt = rangeStartAt;
        current.lastWatchedAt = watchedAt;
        current.lastSeenAt = Math.max(current.lastSeenAt, watchedAt);
    }

    function startSession(initialMetadata = null) {
        if (session || !isEnabledForCurrentPage()) return;

        const channelId = getLiveChannelIdFromUrl();
        const pageMetadata = initialMetadata ? null : inferMetadataFromPage(channelId);
        const now = Date.now();

        session = {
            ...createEmptyMetadata(channelId),
            provisionalThumbnailUrl: "",
            provisionalTitle: "",
            titleVerified: false,
            sessionId: createSessionId(),
            enteredAt: now,
            startedAt: now,
            lastWatchedAt: now,
            lastSeenAt: now,
            liveConfirmedAt: now,
            watchedSeconds: 0,
            dailyMs: {},
            watchedRanges: [],
            confirmedRanges: [],
            earlierRanges: [],
            retryRecentOnly: false,
            pendingByDate: {},
            activities: [],
            seenActivityIds: new Set(),
            storageSessionRecorded: false,
            lastTickAt: performance.now(),
            lastTickWallAt: now,
            lastMediaTime: getVideoMediaTime(attachedVideo),
            titleHistory: [],
        };
        markMediaSample(session, attachedVideo);
        if (pageMetadata) mergeMetadata(session, pageMetadata);
        if (initialMetadata) {
            mergeMetadata(session, initialMetadata, { persistThumbnail: true, persistTitle: true });
        }
        session.recordId = getRecordId(session);
        syncActivityCollector();

        ensureTimers();
        // 방송이 바뀐 것을 방금 확인해 넘겨받았다면 같은 조회를 바로 반복하지 않는다.
        scheduleMetadataRefresh(initialMetadata ? METADATA_REFRESH_MS : 0);
    }

    function endSession({ terminal = false } = {}) {
        if (!session) return;
        const current = session;
        accrueWatchTime({ finalTick: true });
        current.closed = true;
        current.lastSeenAt = Math.max(current.lastSeenAt, current.mediaBoundaryAt ?? Date.now());
        // 저장 재시도에는 마지막 시청 값과 미전송 활동만 필요하다. 이전 채널의 영상과
        // 그 DOM 트리, 수집 중복 확인용 ID는 응답을 기다리는 동안에도 붙잡지 않는다.
        current.lastSampleVideo = null;
        current.confirmedRanges = [];
        current.seenActivityIds.clear();
        session = null;
        activityCollector?.stop();
        pendingClosedSessions.add(current);
        if (!terminal) void flushSession({ force: true, target: current });
        if (metadataTimer) {
            clearTimeout(metadataTimer);
            metadataTimer = 0;
        }
    }

    function ensureTimers() {
        if (!tickTimer) tickTimer = setInterval(runTrackingTick, TRACK_TICK_MS);
        if (!flushTimer) flushTimer = setInterval(() => flushSession({ force: session?.closed === true }), FLUSH_MS);
    }

    function clearTimers() {
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = 0;
        }
        if (flushTimer) {
            clearInterval(flushTimer);
            flushTimer = 0;
        }
        if (metadataTimer) {
            clearTimeout(metadataTimer);
            metadataTimer = 0;
        }
    }

    function onVideoPlay() {
        if (!isEnabledForCurrentPage()) return;
        if (!session) startSession();
        // play/playing start playback, so the interval they end did not play unless the last sample was playing.
        accrueWatchTime({ playbackStart: true });
    }

    function onVideoPause() {
        accrueWatchTime({ finalTick: true });
        void flushSession({ force: true });
    }

    function onVideoEnded() {
        endSession();
    }

    // Reloading the source (a new src or load()) resets the media time and stops playback without pause or waiting
    // (2026-10-30 Chrome measurement on a local media file: only emptied/loadstart fired). Nothing before it can be
    // measured against the new source, so the old playing sample is dropped and the first sample of the new source
    // only sets the media baseline; a final tick before that counts nothing.
    function onVideoEmptied() {
        const current = session;
        if (!current || current.closed === true) return;
        current.lastTickAt = performance.now();
        current.lastTickWallAt = 0;
        current.lastMediaTime = null;
        current.lastSampleActive = false;
        current.lastSampleVideo = attachedVideo;
        recheckMediaSource();
    }

    // currentTime can already be at the destination on seeking. Start a new sample on both boundaries.
    function resetSeekSample() {
        if (!session) return;
        session.lastTickAt = performance.now();
        session.lastTickWallAt = 0;
        session.lastMediaTime = getVideoMediaTime(attachedVideo);
        markMediaSample(session, attachedVideo);
    }

    function onRateChange() {
        accrueWatchTime({ finalTick: true });
    }

    // 숨긴 탭에서 타이머만 수십 초 늦어질 수 있다. 영상이 계속 보내는 진행 신호로
    // 다음 표본을 보완한다. 한 번의 집계 상한과 별도의 저장 주기는 유지한다.
    function onVideoTimeUpdate(event) {
        if (document.visibilityState !== "hidden" || !session || event.target !== attachedVideo) return;
        if (performance.now() - session.lastTickAt < LATE_TICK_MS) return;
        if (!isVideoActive(attachedVideo) || attachedVideo.seeking || session.channelId !== getLiveChannelIdFromUrl())
            return;
        accrueWatchTime();
    }

    function detachVideo() {
        if (!attachedVideo) return;
        attachedVideo.removeEventListener("play", onVideoPlay, true);
        attachedVideo.removeEventListener("playing", onVideoPlay, true);
        attachedVideo.removeEventListener("pause", onVideoPause, true);
        attachedVideo.removeEventListener("ended", onVideoEnded, true);
        attachedVideo.removeEventListener("waiting", onVideoPause, true);
        attachedVideo.removeEventListener("emptied", onVideoEmptied, true);
        attachedVideo.removeEventListener("seeking", resetSeekSample, true);
        attachedVideo.removeEventListener("seeked", resetSeekSample, true);
        attachedVideo.removeEventListener("ratechange", onRateChange, true);
        attachedVideo.removeEventListener("timeupdate", onVideoTimeUpdate, true);
        attachedVideo = null;
    }

    function attachVideo(video) {
        if (!(video instanceof HTMLVideoElement)) video = null;
        if (attachedVideo === video) return;
        const replaced = Boolean(attachedVideo);
        detachVideo();
        recheckMediaSource(replaced);
        if (!video) return;

        attachedVideo = video;
        attachedVideo.addEventListener("play", onVideoPlay, true);
        attachedVideo.addEventListener("playing", onVideoPlay, true);
        attachedVideo.addEventListener("pause", onVideoPause, true);
        attachedVideo.addEventListener("ended", onVideoEnded, true);
        attachedVideo.addEventListener("waiting", onVideoPause, true);
        attachedVideo.addEventListener("emptied", onVideoEmptied, true);
        attachedVideo.addEventListener("seeking", resetSeekSample, true);
        attachedVideo.addEventListener("seeked", resetSeekSample, true);
        attachedVideo.addEventListener("ratechange", onRateChange, true);
        attachedVideo.addEventListener("timeupdate", onVideoTimeUpdate, true);

        if (isVideoActive(video)) startSession();
    }

    function syncTrackingState() {
        handlePageChange();

        if (!isEnabledForCurrentPage()) {
            endSession();
            detachVideo();
            clearTimers();
            return;
        }

        ensureTimers();
        const video = getMainVideoElement?.();
        attachVideo(video);
        if (
            !session &&
            (featureOptions.liveWatchHistoryChatEnabled || featureOptions.liveWatchHistoryDonationEnabled)
        ) {
            startSession();
        }
        if (isVideoActive(video)) {
            if (!session) startSession();
            else accrueWatchTime();
        }
    }

    function runTrackingTick() {
        if (stopIfContextLost()) return;
        if (!isEnabledForCurrentPage()) {
            endSession();
            detachVideo();
            clearTimers();
            return;
        }

        if (!attachedVideo || !attachedVideo.isConnected) {
            attachVideo(getMainVideoElement?.());
        }

        if (isVideoActive(attachedVideo)) {
            if (!session) startSession();
            accrueWatchTime();
            return;
        }

        accrueWatchTime();
    }

    function handlePageChange() {
        if (location.pathname === lastPath) return;
        const wasLive = Boolean(getLiveChannelIdFromPath(lastPath));
        lastPath = location.pathname;
        const channelChanged = session?.channelId && session.channelId !== getLiveChannelIdFromUrl();

        if (wasLive || channelChanged || !isEnabledForCurrentPage()) {
            endSession();
            detachVideo();
        }
    }

    function startDomObserver() {
        if (domObserver) return;
        domObserver = createMutationObserverSync({
            feature: "시청 기록",
            options: { childList: true, subtree: true },
            onMutations: handlePageChange,
            shouldSchedule: (mutations) =>
                isFeatureEnabled() &&
                playerMutations(mutations).some((mutation) => mutationMatchesSelector(mutation, "video")),
            schedule: scheduleDomSync,
            onBodyReady: syncTrackingState,
        });
    }

    function stopDomObserver() {
        if (domObserver) {
            domObserver.disconnectAll?.();
            domObserver.disconnect();
            domObserver = null;
        }
    }

    function handleVisibilityChange() {
        accrueWatchTime();
        if (document.visibilityState === "hidden") void flushSession({ force: true });
    }

    // 문서가 사라지면 먼저 보낸 요청의 콜백은 오지 않을 수 있다. 같은 세션의 절대값과
    // 같은 활동 ID를 사용해 워커 큐에 마감까지 넣는다. 이 문서에서 재시도를 예약하지 않는다.
    function sendClosingSnapshot(current) {
        const operation = buildSessionSnapshot(current);
        const saveWatch =
            current.storageSessionRecorded ||
            current.sendingWatch ||
            operation.session.watchedSeconds >= getMinSessionSeconds();
        const send = (value) => void sendWatchHistoryMutation(value).catch(() => {});
        if (saveWatch) {
            if (current.earlierRanges.length) operation.earlierRanges = current.earlierRanges.slice();
            send(operation);
        } else if (operation.activities.length) {
            send({ ...operation, kind: "appendActivities" });
        }
        const sourceRecordId = current.pendingRecordMigrationSource;
        const targetRecordId = current.pendingRecordMigrationTarget;
        if (!sourceRecordId || !targetRecordId) return;
        // 첫 임시 저장의 응답보다 방송 확인이 빨랐을 수 있다. 연결은 임시 저장 뒤에 다시 요청하고,
        // 임시 스냅샷에 넣을 수 없는 활동은 확인된 방송으로만 보낸다.
        send({ kind: "migrateRecordId", sourceRecordId, targetRecordId });
        if (current.activities.length && operation.recordId === sourceRecordId) {
            send({
                ...operation,
                kind: "appendActivities",
                recordId: targetRecordId,
                activities: current.activities.slice(),
            });
        }
    }

    function handlePageHide(event) {
        if (stopIfContextLost()) return;
        if (event.persisted) {
            accrueWatchTime({ finalTick: true });
            inPageCache = true;
            if (session) suspendMediaTracking(session);
            metadataRequestSeq++;
            if (metadataTimer) clearTimeout(metadataTimer);
            metadataTimer = 0;
            void flushSession({ force: true });
            return;
        }
        const closing = session;
        endSession({ terminal: true });
        for (const current of pendingClosedSessions) {
            if (
                closing === current ||
                !current.flushInProgress ||
                current.flushAgainRequested ||
                current.pendingRecordMigrationSource
            )
                sendClosingSnapshot(current);
        }
        stopTracking();
    }

    function handlePageShow(event) {
        if (!event.persisted || !inPageCache || stopIfContextLost()) return;
        inPageCache = false;
        resetSeekSample();
        scheduleMetadataRefresh(0);
    }

    function installLifecycleListeners() {
        if (lifecycleListenersInstalled) return;
        lifecycleListenersInstalled = true;
        document.addEventListener("visibilitychange", handleVisibilityChange, true);
        window.addEventListener("pagehide", handlePageHide, true);
        window.addEventListener("pageshow", handlePageShow, true);
    }

    function uninstallLifecycleListeners() {
        if (!lifecycleListenersInstalled) return;
        lifecycleListenersInstalled = false;
        document.removeEventListener("visibilitychange", handleVisibilityChange, true);
        window.removeEventListener("pagehide", handlePageHide, true);
        window.removeEventListener("pageshow", handlePageShow, true);
    }

    function installRuntime() {
        if (runtimeInstalled) return;
        runtimeInstalled = true;
        installLifecycleListeners();
        if (!removePageChangeDetection) {
            removePageChangeDetection = startPageChangeDetection(syncTrackingState);
        }
        startDomObserver();
    }

    function teardownRuntime() {
        runtimeInstalled = false;
        endSession();
        detachVideo();
        clearTimers();
        stopDomObserver();
        uninstallLifecycleListeners();
        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }
    }

    function applyOptions(options) {
        featureOptions = options;
        if (!isFeatureEnabled()) {
            teardownRuntime();
            return;
        }

        const enabling = !runtimeInstalled;
        installRuntime();
        // 관계없는 옵션을 바꿀 때마다 모든 종료 세션의 대기 시간을 초기화하지 않는다.
        if (enabling) {
            for (const current of pendingClosedSessions) void flushSession({ force: true, target: current });
        }
        syncTrackingState();
        syncActivityCollector();
    }

    const unbindOptions = bindFeatureOptions(applyOptions);

    onReady(() => {
        if (isFeatureEnabled()) {
            installRuntime();
            syncTrackingState();
        }
    });
})();
