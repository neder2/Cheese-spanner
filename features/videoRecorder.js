/** Main-player recording (isolated world).
 * A record button sits at the start of the player's bottom-right buttons. Pressing it records the main
 * <video> through MediaRecorder (MP4 when Chrome can encode it, otherwise WebM) until the
 * button is pressed again. Each chunk is streamed through our worker to a chosen directory or Chrome download.
 * - There is no duration limit. Only pending chunks stay in memory; stalled delivery stops further capture.
 * - An active main recording follows the same video into PiP. It stops and saves on other playback routes,
 *   when the main video element or its source is replaced, the
 *   recorder fails, the option is turned off, or the page is hidden for good. Leaving the page while
 *   recording asks the browser's leave-page confirmation first.
 * - A trusted press on the gear menu's folder row opens the extension's recording folder settings.
 *   The worker writes to that extension-owned directory or delivers the recording to Chrome Downloads.
 * - Encoded chunks pass to the extension worker and the user's own download, never to a remote server.
 */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    if (root.videoRecorder) return;
    const {
        bindFeatureOptions,
        createMutationObserverSync,
        createThrottledDomSync,
        ensureUiTheme,
        fetchJson,
        getMediaFileNameLabel,
        mediaFileNamePart,
        getKstDateKey,
        getLiveChannelIdFromPath,
        getMainVideoElement,
        getPlayerRoot,
        getVodVideoNoFromPath,
        injectStyleOnce,
        isLiveRoute,
        isPlaybackRoute,
        isVideoInPictureInPicture,
        onReady,
        startPageChangeDetection,
        syncPlayerButtonTooltip,
    } = root.utils;
    const settings = globalThis.CheeseSpannerSettings;

    const ID = "cheese-spanner-video-recorder";
    const BUTTON_ID = `${ID}-toggle`;
    const BADGE_ID = `${ID}-badge`;
    const STATUS_ID = `${ID}-status`;
    const STYLE_ID = `${ID}-style`;
    const ROW_ID = `${ID}-folder-row`;
    const MESSAGE_TYPE = "cheese-spanner:video-recorder";
    const CONTROLS = ".pzp-pc__bottom-buttons-right";
    // Same native home menu that ambient glow and stream info extend.
    const SETTINGS_MENU = ':scope > .pzp-pc__settings[role="menu"]';
    const MENU_ENTRY_ATTR = "data-cheese-spanner-menu-entry";
    const MENU_ITEM = '[role="menuitem"], [role="menuitemcheckbox"]';
    const PLAYER_TARGETS = `video, ${CONTROLS}, .pzp-pc__settings`;
    const MIME_TYPES = [
        ["video/mp4;codecs=avc1.640028,mp4a.40.2", "mp4"],
        ["video/mp4;codecs=avc1,mp4a.40.2", "mp4"],
        ["video/mp4", "mp4"],
        ["video/webm;codecs=vp9,opus", "webm"],
        ["video/webm;codecs=vp8,opus", "webm"],
        ["video/webm", "webm"],
    ];
    const HAVE_CURRENT_DATA = 2;
    const TIMESLICE_MS = 1000;
    const PREPARE_TIMEOUT_MS = 12_000;
    const VOD_ENTRY_WAIT_MS = 8000;
    const CHUNK_BYTES = 64 * 1024;
    const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
    const STATUS_MS = 5000;
    const SOURCE_EVENTS = ["emptied", "loadstart"];
    const FRAME_EVENTS = ["emptied", "loadstart", "loadeddata", "playing"];
    const NATIVE_BLOB_URL =
        /^blob:https:\/\/chzzk\.naver\.com\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const MAX_SOURCE_URLS = 64;
    const RECORD_ICON =
        '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="4" fill="currentColor"/></svg>';
    const STOP_ICON =
        '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" stroke-width="1.8"/><rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor"/></svg>';

    let options = {};
    let ready = false,
        active = false,
        hidden = false,
        disposed = false;
    let player = null,
        video = null,
        button = null,
        badge = null,
        status = null,
        statusTimer = 0;
    let menu = null,
        menuPlayer = null,
        menuRow = null,
        menuButton = null,
        menuValue = null,
        selectedDirectory = null,
        permissionRevision = 0;
    let recording = null;
    let lastVodPlayback = null;
    let sourceOwnershipCheck = null;
    const finishing = new Set();
    const auxiliaryButtons = new Map();
    const AUXILIARY = "cheese-spanner:vod-multiview:auxiliary";
    let discovery = null,
        routeCleanup = null,
        routeKey = "";
    const schedule = createThrottledDomSync(sync, 160, "녹화");

    const enabled = () => options.videoRecorderEnabled === true;
    const currentFolder = () => settings.normalizeDownloadFolder(options.videoRecorderFolder, "");
    const pathKey = () => location.pathname.replace(/\/+$/, "");
    const mediaRoute = () => {
        const live = getLiveChannelIdFromPath();
        if (live) return "/live/" + live;
        const vod = getVodVideoNoFromPath();
        return vod ? "/video/" + vod : "";
    };
    const mediaLoads = new WeakMap();
    const acceptMediaRoute = root.utils.createMediaRouteGuard();
    const sourceRoutes = new Map();
    // A later load of the same URL still needs fresh proof. This is a subset of the bounded source table.
    const recoveredSourceUrls = new Set();
    const streamRoutes = new WeakMap();
    const mediaSource = (target) => target.srcObject || target.currentSrc || null;

    function readNativeSource(path, source) {
        return sendRecorderMessage({ op: "source-proof", path, source });
    }

    function ownsMainFrame(target) {
        const key = mediaRoute();
        if (!key || target.readyState < HAVE_CURRENT_DATA) return false;
        const source = mediaSource(target);
        const routes = typeof source === "string" ? sourceRoutes : streamRoutes;
        const load = mediaLoads.get(target);
        // A player may load while detached, then remount an already verified URL or MediaStream.
        const player = target.closest(".pzp-pc") || getPlayerRoot(target);
        if (source && routes.has(source)) {
            return routes.get(source) === key && acceptMediaRoute(target, player, key, true);
        }
        if (!load?.ready || load.key !== key || load.source !== source || load.player !== player) return false;
        if (load.requiresProof) return false;
        // Forgetting an earlier URL would let a different route claim it on a replacement player.
        if (typeof source === "string" && sourceRoutes.size >= MAX_SOURCE_URLS) return false;
        const accepted = acceptMediaRoute(target, player, key);
        if (source) {
            // A reconnect on the previous broadcast cannot prove ownership after remount either.
            routes.set(source, accepted ? key : null);
        }
        return accepted;
    }

    async function verifyReusedMainFrame(target, targetPlayer, verifyEntryChange = false) {
        const load = mediaLoads.get(target);
        const key = mediaRoute();
        const path = location.pathname;
        if (!load?.ready || load.key !== key || load.player !== targetPlayer) return false;
        const { source } = load;
        const routes = sourceRoutes;
        const hasConflictingOwner = () =>
            routes.has(source) && routes.get(source) !== key && routes.get(source) !== load.unprovenSource;
        if (
            typeof source !== "string" ||
            !NATIVE_BLOB_URL.test(source) ||
            (!verifyEntryChange && !load.requiresProof && !recoveredSourceUrls.has(source)) ||
            hasConflictingOwner()
        )
            return false;
        const controller = new AbortController();
        sourceOwnershipCheck = controller;
        const stillCurrent = () =>
            !controller.signal.aborted &&
            active &&
            location.pathname === path &&
            target.readyState >= HAVE_CURRENT_DATA &&
            target.isConnected &&
            target === video &&
            target === getMainVideoElement() &&
            (target.closest(".pzp-pc") || getPlayerRoot(target)) === targetPlayer &&
            mediaLoads.get(target) === load &&
            mediaSource(target) === source &&
            !hasConflictingOwner();
        try {
            if (!stillCurrent()) return false;
            const nativeProof = await readNativeSource(path, source);
            if (controller.signal.aborted) return null;
            if (!nativeProof || !stillCurrent()) return false;
            const live = key.startsWith("/live/");
            const id = key.split("/")[2];
            const endpoint = live
                ? `channels/${encodeURIComponent(id)}/live-detail`
                : `videos/${encodeURIComponent(id)}`;
            const response = await fetchJson(`https://api.chzzk.naver.com/service/v3/${endpoint}`, {
                monitorFeature: "녹화",
                credentials: "omit",
                signal: controller.signal,
                timeoutMs: 3500,
            });
            if (controller.signal.aborted) return null;
            const detail = response?.content;
            const matchesDetail = live
                ? detail?.status === "OPEN" &&
                  detail.channel?.channelId === id &&
                  Number.isSafeInteger(detail.liveId) &&
                  String(detail.liveId) === nativeProof.id
                : String(detail?.videoNo) === id && detail.videoId === nativeProof.id;
            if (response?.code !== 200 || !matchesDetail || !stillCurrent()) return false;
            const current = await readNativeSource(path, source);
            if (controller.signal.aborted) return null;
            if (current?.id !== nativeProof.id || !stillCurrent()) return false;
            if (!routes.has(source) && routes.size >= MAX_SOURCE_URLS) return false;
            if (!acceptMediaRoute(target, targetPlayer, key, true)) return false;
            routes.set(source, key);
            recoveredSourceUrls.add(source);
            return nativeProof.id;
        } catch {
            return controller.signal.aborted ? null : false;
        } finally {
            if (sourceOwnershipCheck === controller) sourceOwnershipCheck = null;
        }
    }

    // Listen from document start, including before an option is enabled: the first frame can predate its button.
    function onMediaLoad(event) {
        const target = event.target;
        if (!event.isTrusted || !(target instanceof HTMLVideoElement)) return;
        if (event.type === "playing") {
            if (!active || !options.autoQualityEnabled || !getVodVideoNoFromPath() || target !== getMainVideoElement())
                return;
            const host = getPlayerRoot(target);
            const source = mediaSource(target);
            if (
                target.videoHeight > 0 &&
                host?.contains(target) &&
                !host.matches(".pzp-pc--adbreak") &&
                typeof source === "string" &&
                NATIVE_BLOB_URL.test(source) &&
                ownsMainFrame(target)
            )
                lastVodPlayback = { video: target, player: host, path: pathKey(), source, at: performance.now() };
            return;
        }
        if (event.type === "emptied") {
            if (target === video) sourceOwnershipCheck?.abort();
            mediaLoads.delete(target);
            return;
        }
        const key = mediaRoute();
        const player = target.closest(".pzp-pc") || getPlayerRoot(target);
        if (event.type === "loadstart") {
            if (target === video) sourceOwnershipCheck?.abort();
            const accepted = acceptMediaRoute(target, player, key);
            mediaLoads.set(target, {
                key,
                player,
                source: mediaSource(target),
                ready: false,
                requiresProof: !accepted,
            });
            return;
        }
        const load = mediaLoads.get(target);
        if (
            !key ||
            !load ||
            load.ready ||
            load.key !== key ||
            load.player !== player ||
            (load.source && load.source !== mediaSource(target))
        )
            return;
        // A reconnect observed on the previous route's retained player must not become a clean
        // source if the site reattaches it to a replacement element. Only this load can request proof.
        const source = mediaSource(target);
        const current = { ...load, source, ready: true };
        if (source && load.requiresProof) {
            if (typeof source === "string") {
                if (!sourceRoutes.has(source) && sourceRoutes.size < MAX_SOURCE_URLS) {
                    current.unprovenSource = {};
                    sourceRoutes.set(source, current.unprovenSource);
                }
            } else if (!streamRoutes.has(source)) streamRoutes.set(source, null);
        }
        // Keep the frame proof on its element even if a preceding main player is still being unmounted.
        mediaLoads.set(target, current);
        if (target === getMainVideoElement()) ownsMainFrame(target);
    }

    for (const type of FRAME_EVENTS) document.addEventListener(type, onMediaLoad, true);
    if (isPlaybackRoute()) {
        const initialVideo = getMainVideoElement();
        if (initialVideo?.readyState >= HAVE_CURRENT_DATA) {
            mediaLoads.set(initialVideo, {
                key: mediaRoute(),
                player: initialVideo.closest(".pzp-pc") || getPlayerRoot(initialVideo),
                source: mediaSource(initialVideo),
                ready: true,
            });
            ownsMainFrame(initialVideo);
        }
    }

    // ── Recording ──

    function pickMimeType() {
        const recorder = globalThis.MediaRecorder;
        if (typeof recorder?.isTypeSupported !== "function") return null;
        for (const [mimeType, extension] of MIME_TYPES) {
            if (recorder.isTypeSupported(mimeType)) return { mimeType, extension };
        }
        return null;
    }

    function videoBitsPerSecond(height) {
        if (height >= 1440) return 12_000_000;
        if (height >= 1080) return 8_000_000;
        if (height >= 720) return 5_000_000;
        return 2_500_000;
    }

    function pad(value) {
        return String(value).padStart(2, "0");
    }

    function formatElapsed(ms) {
        const total = Math.max(0, Math.floor(ms / 1000));
        const hours = Math.floor(total / 3600);
        const rest = `${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
        return hours ? `${hours}:${rest}` : rest;
    }

    async function recordingFileName(session) {
        if (session.auxiliary) {
            const { media, title, channelName } = session.auxiliary;
            const safeTitle = mediaFileNamePart(title, 90, 150, `다시보기 ${media.videoNo}`);
            const safeChannel = mediaFileNamePart(channelName, 40, 60, "스트리머 정보 없음");
            return `${getKstDateKey(session.startedAt)} ${safeTitle} - ${safeChannel}.${session.format.extension}`;
        }
        const live = isLiveRoute(session.path);
        const id = live ? getLiveChannelIdFromPath(session.path) : getVodVideoNoFromPath(session.path);
        const label = await getMediaFileNameLabel({ live, id, signal: session.metadataAbort.signal });
        return `${getKstDateKey(session.startedAt)} ${label}.${session.format.extension}`;
    }

    function readVodEntryQuality(target) {
        const attr = "data-cheese-spanner-vod-entry-quality";
        target.removeAttribute(attr);
        target.dispatchEvent(new Event("cheese-spanner:vod-entry-quality:read", { bubbles: true }));
        const state = target.getAttribute(attr);
        target.removeAttribute(attr);
        return state;
    }

    function waitForVodEntry(request) {
        const { video, player, entryWait } = request;
        const deadline = performance.now() + VOD_ENTRY_WAIT_MS;
        return new Promise((resolve) => {
            function finish(ready) {
                clearInterval(timer);
                entryWait.signal.removeEventListener("abort", onAbort);
                resolve(ready);
            }
            function onAbort() {
                finish(false);
            }
            const timer = window.setInterval(() => {
                if (
                    !active ||
                    !enabled() ||
                    !options.autoQualityEnabled ||
                    request.path !== pathKey() ||
                    !video.isConnected ||
                    !player.contains(video) ||
                    video !== getMainVideoElement()
                ) {
                    stopRecording(request);
                    return;
                }
                if (performance.now() >= deadline) {
                    showRecordingResult(
                        request,
                        "입장 화질을 확인하지 못했어요. 영상이 재생되면 녹화를 다시 눌러 주세요."
                    );
                    stopRecording(request);
                    return;
                }
                const state = readVodEntryQuality(video);
                const height = Number(state);
                const load = mediaLoads.get(video);
                const settled =
                    (height > 0 && video.videoHeight === height) ||
                    (state === "idle" && mediaSource(video) === request.originalSource);
                if (
                    settled &&
                    video.readyState >= HAVE_CURRENT_DATA &&
                    load?.ready &&
                    load.source === mediaSource(video)
                )
                    finish(true);
            }, 100);
            entryWait.signal.addEventListener("abort", onAbort, { once: true });
        });
    }

    // Native VOD adaptation may resize one source without a load event. AVC1 players need the
    // original coded size throughout the file. Only transform the recording's video, never its audio or the player.
    function fixedSizeVodCapture(input, width, height) {
        if (
            !width ||
            !height ||
            typeof MediaStreamTrackProcessor !== "function" ||
            typeof MediaStreamTrackGenerator !== "function" ||
            typeof VideoFrame !== "function" ||
            typeof OffscreenCanvas !== "function"
        )
            return null;
        let reader, writer, track, stream, canvas, context;
        let stopped = false;
        function stop() {
            if (stopped) return;
            stopped = true;
            void reader?.cancel().catch(() => {});
            void writer?.abort().catch(() => {});
            track?.stop();
        }
        try {
            track = new MediaStreamTrackGenerator({ kind: "video" });
            stream = new MediaStream([track, ...input.getAudioTracks()]);
            reader = new MediaStreamTrackProcessor({
                track: input.getVideoTracks()[0],
                maxBufferSize: 1,
            }).readable.getReader();
            writer = track.writable.getWriter();
        } catch (_) {
            stop();
            reader?.releaseLock();
            writer?.releaseLock();
            return null;
        }
        function fit(frame) {
            if (
                frame.codedWidth === width &&
                frame.codedHeight === height &&
                frame.displayWidth === width &&
                frame.displayHeight === height
            )
                return frame;
            if (!canvas) {
                canvas = new OffscreenCanvas(width, height);
                context = canvas.getContext("2d", { alpha: false });
            }
            const scale = Math.min(width / frame.displayWidth, height / frame.displayHeight);
            const w = Math.round(frame.displayWidth * scale),
                h = Math.round(frame.displayHeight * scale);
            if (w !== width || h !== height) context.fillRect(0, 0, width, height);
            context.drawImage(frame, (width - w) / 2, (height - h) / 2, w, h);
            const timing = { timestamp: frame.timestamp };
            if (frame.duration != null) timing.duration = frame.duration;
            return new VideoFrame(canvas, timing);
        }
        async function forward() {
            let interrupted;
            try {
                while (!stopped) {
                    const { done, value: frame } = await reader.read();
                    if (done) break;
                    let output;
                    try {
                        if (stopped) break;
                        output = fit(frame);
                        await writer.write(output);
                    } finally {
                        if (output !== frame) output?.close();
                        frame.close();
                    }
                }
            } catch (_) {
                // A lost input or encoder cannot produce further video. The caller drains the existing file.
            } finally {
                interrupted = !stopped;
                stop();
                reader.releaseLock();
                writer.releaseLock();
            }
            return interrupted;
        }
        return { stream, stop, ended: forward() };
    }

    async function startRecording(auxiliary) {
        const targetVideo = auxiliary?.video || video;
        const targetPlayer = auxiliary?.player || player;
        if (
            recording ||
            sourceOwnershipCheck ||
            finishing.size ||
            !active ||
            !targetVideo?.isConnected ||
            !targetPlayer?.contains(targetVideo)
        )
            return;
        const adaptiveVod = !auxiliary && !options.autoQualityEnabled && getVodVideoNoFromPath();
        const format = pickMimeType();
        if (!format || typeof targetVideo.captureStream !== "function") {
            showStatus("이 브라우저에서 녹화 불가", targetPlayer);
            return;
        }
        const entryState =
            !auxiliary && options.autoQualityEnabled && getVodVideoNoFromPath()
                ? readVodEntryQuality(targetVideo)
                : null;
        // The old verified frame may be gone a few milliseconds before the selected track decodes.
        // Never arm a first load, an ad or an unknown video solely because MAIN reports a switch.
        const betweenFrames =
            targetVideo.readyState < HAVE_CURRENT_DATA &&
            entryState === "switching" &&
            lastVodPlayback?.video === targetVideo &&
            lastVodPlayback.player === targetPlayer &&
            lastVodPlayback.path === pathKey() &&
            performance.now() - lastVodPlayback.at < VOD_ENTRY_WAIT_MS &&
            targetVideo === getMainVideoElement() &&
            !targetPlayer.matches(".pzp-pc--adbreak");
        if (targetVideo.readyState < HAVE_CURRENT_DATA && !betweenFrames) {
            showStatus("영상 재생 후 녹화 버튼 다시 누르기", targetPlayer);
            return;
        }
        let entryRequest = null;
        let verifyEntryChange = false;
        if (entryState === "pending" || entryState === "switching") {
            const originalSource = betweenFrames ? lastVodPlayback.source : mediaSource(targetVideo);
            entryRequest = {
                video: targetVideo,
                player: targetPlayer,
                path: pathKey(),
                originalSource,
                preparing: true,
                startedAt: Date.now(),
                entryWait: new AbortController(),
            };
            recording = entryRequest;
            renderRecording();
            if (!betweenFrames && (recoveredSourceUrls.has(originalSource) || !ownsMainFrame(targetVideo))) {
                const owner = await verifyReusedMainFrame(targetVideo, targetPlayer);
                if (!owner || recording !== entryRequest) {
                    if (recording === entryRequest) {
                        showRecordingResult(entryRequest, "현재 다시보기가 로드된 뒤 녹화를 다시 눌러 주세요.");
                        stopRecording(entryRequest);
                    }
                    return;
                }
            }
            const ready = await waitForVodEntry(entryRequest);
            if (!ready || recording !== entryRequest) return;
            verifyEntryChange = betweenFrames || mediaSource(targetVideo) !== originalSource;
        }
        const load = mediaLoads.get(targetVideo);
        const needsRenewedProof = recoveredSourceUrls.has(mediaSource(targetVideo));
        let recoveredSource = null;
        if (!auxiliary && (verifyEntryChange || needsRenewedProof || !ownsMainFrame(targetVideo))) {
            const requestedPath = pathKey();
            const requestedPathname = location.pathname;
            const verified =
                (verifyEntryChange || needsRenewedProof || load?.requiresProof) &&
                typeof load?.source === "string" &&
                NATIVE_BLOB_URL.test(load.source)
                    ? await verifyReusedMainFrame(targetVideo, targetPlayer, verifyEntryChange)
                    : false;
            if (
                verified === null ||
                !active ||
                requestedPath !== pathKey() ||
                targetVideo !== video ||
                load !== mediaLoads.get(targetVideo) ||
                (entryRequest && recording !== entryRequest)
            ) {
                if (entryRequest) stopRecording(entryRequest);
                return;
            }
            if (!verified) {
                if (entryRequest) stopRecording(entryRequest);
                showStatus(
                    "현재 방송 영상이 로드된 뒤 다시 눌러 주세요. 계속 표시되면 새로고침해 주세요.",
                    targetPlayer
                );
                return;
            }
            recoveredSource = { path: requestedPathname, source: load.source, id: verified };
        }
        if (entryRequest) stopRecording(entryRequest);
        if (!auxiliary && targetVideo !== getMainVideoElement()) return;
        // Chromium에서 MediaStream을 다시 captureStream() 하면 재생 중인 원본 트랙까지 종료될 수 있어요.
        // 검증된 원본 스트림은 녹화기에 빌려 주고, 직접 만든 캡처 트랙만 종료해요.
        const sourceStream =
            typeof MediaStream === "function" && targetVideo.srcObject instanceof MediaStream
                ? targetVideo.srcObject
                : null;
        const trackListeners = new AbortController();
        let stream = null;
        let input = null;
        let fixedSize = null;
        let recorder = null;
        function releaseCapture() {
            trackListeners.abort();
            fixedSize?.stop();
            if (!sourceStream) {
                for (const track of input?.getTracks() || []) track.stop();
            }
        }
        function createEncoder(mimeType) {
            return new MediaRecorder(stream, {
                mimeType,
                videoBitsPerSecond: videoBitsPerSecond(targetVideo.videoHeight),
                audioBitsPerSecond: 160_000,
            });
        }
        try {
            if (
                sourceStream &&
                (targetVideo.mediaKeys ||
                    sourceStream.getVideoTracks().length !== 1 ||
                    sourceStream.getAudioTracks().length > 1)
            ) {
                throw new Error("unsupported stream");
            }
            input = sourceStream || targetVideo.captureStream();
            if (!input.getVideoTracks().length) throw new Error("no video track");
            if (adaptiveVod && format.extension === "mp4")
                fixedSize = fixedSizeVodCapture(input, targetVideo.videoWidth, targetVideo.videoHeight);
            stream = fixedSize?.stream || input;
            recorder = createEncoder(format.mimeType);
        } catch (_) {
            releaseCapture();
            showStatus("녹화할 수 없는 영상", targetPlayer);
            return;
        }
        const session = {
            video: targetVideo,
            player: targetPlayer,
            auxiliary: auxiliary
                ? { media: auxiliary.media, title: auxiliary.title, channelName: auxiliary.channelName }
                : null,
            stream,
            releaseCapture,
            recorder,
            format,
            pending: Promise.resolve(),
            queuedBytes: 0,
            largeChunk: null,
            sequence: 0,
            preparing: true,
            route: null,
            writeFailed: false,
            startedAt: Date.now(),
            path: pathKey(),
            failed: false,
            stopping: false,
            timer: 0,
            metadataAbort: new AbortController(),
        };
        let receivedData = false;
        function onData(event) {
            if (event.currentTarget !== session.recorder || !event.data?.size || session.writeFailed) return;
            receivedData = true;
            // Chrome may flush one large Blob after paused/hidden capture. Keep it as a Blob and
            // read only 64KiB at a time; the rest of the queue still has the ordinary backlog bound.
            const largeChunk = event.data.size > MAX_QUEUED_BYTES && !session.largeChunk;
            if (largeChunk) session.largeChunk = event.data;
            else session.queuedBytes += event.data.size;
            session.pending = session.pending
                .then(async () => {
                    if (session.writeFailed) return;
                    for (let offset = 0; offset < event.data.size; offset += CHUNK_BYTES) {
                        const bytes = new Uint8Array(
                            await event.data.slice(offset, offset + CHUNK_BYTES).arrayBuffer()
                        );
                        const result = await sendRecorderMessage({
                            op: "write",
                            id: session.route.id,
                            sequence: session.sequence,
                            data: btoa(String.fromCharCode(...bytes)),
                        });
                        if (!result) throw new Error("download-interrupted");
                        session.sequence += 1;
                    }
                })
                .catch(() => {
                    session.writeFailed = true;
                    stopRecording(session);
                })
                .finally(() => {
                    if (largeChunk) session.largeChunk = null;
                    else session.queuedBytes -= event.data.size;
                });
            // Stop collecting if disk delivery stalls; drain what we already have instead of growing forever.
            if (session.queuedBytes > MAX_QUEUED_BYTES) {
                session.failed = true;
                stopRecording(session);
            }
        }

        function retryEmptyMp4() {
            // A supported H.264/AAC configuration can stop before producing any bytes.
            // Only an empty output can safely take a different encoder's MP4 header.
            if (receivedData || session.recorder !== recorder || format.extension !== "mp4") return false;
            if (format.mimeType === "video/mp4" || !MediaRecorder.isTypeSupported("video/mp4")) return false;
            if (recording !== session || session.stopping || session.writeFailed || !targetVideo.isConnected)
                return false;
            const samePlayback = session.path === pathKey();
            const carried = !auxiliary && !isPlaybackRoute() && isVideoInPictureInPicture(targetVideo);
            if ((!samePlayback && !carried) || stream.getTracks().some((track) => track.readyState === "ended"))
                return false;
            try {
                const fallback = createEncoder("video/mp4");
                session.recorder = fallback;
                watchEncoder(fallback);
                fallback.start(TIMESLICE_MS);
                session.failed = false;
                return true;
            } catch (_) {
                return false;
            }
        }

        function watchEncoder(encoder) {
            encoder.addEventListener("dataavailable", onData);
            encoder.addEventListener("error", () => {
                if (session.recorder === encoder) session.failed = true;
            });
            encoder.addEventListener(
                "stop",
                () => {
                    if (session.recorder === encoder && !retryEmptyMp4()) void finishRecording(session);
                },
                { once: true }
            );
        }
        watchEncoder(recorder);
        void fixedSize?.ended.then((interrupted) => {
            if (interrupted) stopRecording(session, "녹화용 영상 트랙이 종료됐어요.");
        });
        const onTrackEnd = () => stopRecording(session, "녹화 트랙이 종료됐어요.");
        for (const track of input.getTracks())
            track.addEventListener("ended", onTrackEnd, { signal: trackListeners.signal });
        if (sourceStream) {
            const onTrackChange = () => stopRecording(session, "영상 소스가 바뀌었어요.");
            for (const type of ["addtrack", "removetrack"])
                sourceStream.addEventListener(type, onTrackChange, { signal: trackListeners.signal });
        }
        for (const name of SOURCE_EVENTS) targetVideo.addEventListener(name, onSourceChange);
        recording = session;
        renderRecording();
        const source = mediaSource(targetVideo);
        const currentStart = () =>
            recording === session &&
            !session.stopping &&
            active &&
            session.path === pathKey() &&
            targetVideo.isConnected &&
            targetPlayer.contains(targetVideo) &&
            source === mediaSource(targetVideo) &&
            (Boolean(auxiliary) || (targetVideo === getMainVideoElement() && ownsMainFrame(targetVideo)));
        try {
            const fileName = await recordingFileName(session);
            if (!currentStart()) {
                stopRecording(session, source !== mediaSource(targetVideo) ? "영상 소스가 바뀌었어요." : "");
                return;
            }
            session.route = await sendRecorderMessage({ op: "start", fileName }, true);
            if (!session.route?.ok) throw new Error(session.route?.error || "download-unavailable");
            if (currentStart()) {
                if (session.route.destination !== "directory") {
                    const link = document.createElement("a");
                    link.href = session.route.url;
                    // An attachment navigation streams through our worker; a download attribute bypasses it.
                    link.click();
                }
                const opened = await sendRecorderMessage({ op: "ready", id: session.route.id });
                if (!opened) throw new Error("download-unavailable");
            }
            const stillOwned =
                !recoveredSource ||
                (currentStart() &&
                    (await readNativeSource(recoveredSource.path, recoveredSource.source))?.id === recoveredSource.id);
            if (!stillOwned || !currentStart()) {
                stopRecording(session, source !== mediaSource(targetVideo) ? "영상 소스가 바뀌었어요." : "");
                await sendRecorderMessage({ op: "abort", id: session.route.id });
                return;
            }
            try {
                recorder.start(TIMESLICE_MS);
            } catch (error) {
                if (!retryEmptyMp4()) throw error;
            }
            session.preparing = false;
            session.startedAt = Date.now();
            window.addEventListener("beforeunload", onBeforeUnload);
            session.lastPulse = Date.now();
            session.timer = window.setInterval(() => {
                if (!isPlaybackRoute() && !isVideoInPictureInPicture(session.video)) {
                    stopRecording(session);
                    return;
                }
                renderRecording();
                if (Date.now() - session.lastPulse < 10_000) return;
                session.lastPulse = Date.now();
                void sendRecorderMessage({ op: "pulse", id: session.route.id }).then((result) => {
                    if (!result && recording === session) {
                        session.writeFailed = true;
                        stopRecording(session);
                    }
                });
            }, 1000);
            if (adaptiveVod && format.extension === "mp4" && !fixedSize)
                showStatus(
                    "이 브라우저에서는 플레이어 화질을 고정해야 녹화 영상을 끝까지 재생할 수 있어요.",
                    targetPlayer
                );
            else hideStatus();
            renderRecording();
        } catch (error) {
            const reportFailure = currentStart();
            session.writeFailed = true;
            if (session.route?.id) void sendRecorderMessage({ op: "abort", id: session.route.id });
            stopRecording(session);
            if (reportFailure)
                showStatus(
                    error.message.startsWith("directory-")
                        ? "저장 폴더 접근 실패. ‘녹화 저장 폴더’에서 다시 지정"
                        : "녹화 시작 실패",
                    targetPlayer
                );
        }
    }

    function stopRecording(session = recording, interruption = "") {
        if (!session || session.stopping) return;
        session.stopping = true;
        if (session.entryWait) {
            if (recording === session) {
                recording = null;
                sourceOwnershipCheck?.abort();
            }
            session.entryWait.abort();
            renderRecording();
            return;
        }
        session.interruption = interruption;
        session.metadataAbort.abort();
        window.clearInterval(session.timer);
        for (const name of SOURCE_EVENTS) session.video.removeEventListener(name, onSourceChange);
        if (recording === session) {
            recording = null;
            if (!isPlaybackRoute()) schedule();
            if (session.preparing && !finishing.size) window.removeEventListener("beforeunload", onBeforeUnload);
        }
        if (session.preparing) {
            session.releaseCapture();
            if (interruption) showRecordingResult(session, "시작 전에 중단되어 녹화 파일이 없어요.");
            renderRecording();
            return;
        }
        finishing.add(session);
        try {
            if (session.recorder.state !== "inactive") session.recorder.stop();
            else finishRecording(session);
        } catch (_) {
            finishRecording(session);
        }
        renderRecording();
    }

    function showRecordingResult(session, text) {
        if (!active || !session.player.contains(session.video)) return;
        if (isPlaybackRoute()) {
            if (session.path !== pathKey()) return;
            if (
                session.auxiliary &&
                !root.vodMultiview
                    ?.getAuxiliaries()
                    .some(
                        (target) =>
                            target.video === session.video &&
                            target.player === session.player &&
                            target.media.videoNo === session.auxiliary.media.videoNo
                    )
            )
                return;
        } else if (session.auxiliary || !isVideoInPictureInPicture(session.video)) return;
        showStatus(
            session.interruption ? `${session.interruption} ${text} 재생 후 녹화를 다시 눌러 주세요.` : text,
            session.player
        );
    }

    async function finishRecording(session) {
        if (session.finished) return;
        session.finished = true;
        session.stopping = true;
        finishing.add(session);
        if (recording === session) recording = null;
        window.clearInterval(session.timer);
        for (const name of SOURCE_EVENTS) session.video.removeEventListener(name, onSourceChange);
        session.releaseCapture();
        renderRecording();
        try {
            await session.pending;
            if (!session.sequence && !session.writeFailed) {
                await sendRecorderMessage({ op: "abort", id: session.route.id });
                showRecordingResult(session, "녹화 데이터가 없어 파일을 저장하지 못했어요");
                return;
            }
            const result = session.writeFailed
                ? null
                : await sendRecorderMessage({
                      op: "finish",
                      id: session.route.id,
                      sequence: session.sequence,
                  });
            if (!result) {
                void sendRecorderMessage({ op: "abort", id: session.route.id });
                showRecordingResult(session, "저장이 중단되어 녹화 파일 완성 실패");
                return;
            }
            const where =
                session.route.destination === "directory"
                    ? `‘${session.route.folder}’ 폴더`
                    : session.route.routed
                      ? `다운로드 폴더의 ${session.route.folder}`
                      : "다운로드 폴더";
            const partial = session.failed || session.interruption;
            showRecordingResult(
                session,
                session.route.destination === "directory"
                    ? `${partial ? "중단 시점까지의 녹화 파일" : "녹화 파일"} ${where}에 저장 완료`
                    : partial
                      ? `중단 시점까지의 녹화 파일 다운로드 마무리 중 (${where})`
                      : `녹화 파일 다운로드 마무리 중 (${where})`
            );
        } finally {
            finishing.delete(session);
            if (!recording && !finishing.size) window.removeEventListener("beforeunload", onBeforeUnload);
            renderRecording();
        }
    }

    function sendRecorderMessage(message, includeError = false) {
        return new Promise((resolve) => {
            const runtime = globalThis.chrome?.runtime;
            if (typeof runtime?.sendMessage !== "function") {
                resolve(null);
                return;
            }
            const timer = window.setTimeout(() => resolve(null), PREPARE_TIMEOUT_MS);
            try {
                runtime.sendMessage({ type: MESSAGE_TYPE, version: 1, ...message }, (response) => {
                    void runtime.lastError;
                    window.clearTimeout(timer);
                    resolve(response?.ok || includeError ? response : null);
                });
            } catch (_) {
                window.clearTimeout(timer);
                resolve(null);
            }
        });
    }

    function onSourceChange(event) {
        // A new source on the element ends what this recording was capturing.
        if (recording && event.currentTarget === recording.video) stopRecording(recording, "영상 소스가 바뀌었어요.");
    }

    function onBeforeUnload(event) {
        if (!recording && !finishing.size) return;
        event.preventDefault();
        event.returnValue = "";
    }

    function onButtonClick(event) {
        event.stopPropagation();
        // Only a real press may start capturing; a page script could otherwise start a recording.
        if (!event.isTrusted) return;
        const auxiliary =
            event.currentTarget === button
                ? null
                : (CheeseSpanner.vodMultiview?.getAuxiliaries() || []).find(
                      (target) => auxiliaryButtons.get(target.video) === event.currentTarget
                  );
        if (event.currentTarget !== button && !auxiliary) return;
        if (recording) {
            if (recording.video === (auxiliary?.video || video)) stopRecording();
        } else if (isPlaybackRoute()) void startRecording(auxiliary);
    }

    // ── Player UI ──

    function styles() {
        ensureUiTheme?.();
        injectStyleOnce(
            STYLE_ID,
            `
:is(#${BUTTON_ID}, [data-bcvm-recorder]) { position:relative; display:inline-flex; align-items:center; justify-content:center; width:36px; height:36px; padding:6px; border:0; border-radius:50%; background:transparent; color:inherit; cursor:pointer; flex-shrink:0; }
:is(#${BUTTON_ID}, [data-bcvm-recorder]):hover { background:color-mix(in srgb,var(--bct-viewer-fg) 20%,transparent); }
:is(#${BUTTON_ID}, [data-bcvm-recorder])[aria-pressed="true"] { color:var(--bct-status-live); }
:is(#${BUTTON_ID}, [data-bcvm-recorder]):focus-visible { outline:2px solid var(--bct-focus-ring); outline-offset:2px; }
.pzp-pc:not(.pzp-pc--controls) :is(#${BUTTON_ID}, [data-bcvm-recorder]):not(:focus-visible) { opacity:0; pointer-events:none; }
#${BADGE_ID} { position:absolute; top:12px; left:12px; z-index:40; display:inline-flex; align-items:center; gap:6px; padding:3px 8px; border-radius:var(--bct-radius-lg); background:rgba(0,0,0,.6); color:#fff; font-family:var(--bct-font); font-size:12px; font-weight:600; line-height:1.5; font-variant-numeric:tabular-nums; pointer-events:none; }
#${BADGE_ID}::before { content:""; width:8px; height:8px; border-radius:50%; background:var(--bct-status-live); }
#${BADGE_ID}[hidden], #${STATUS_ID}[hidden] { display:none; }
#${STATUS_ID} { position:absolute; right:16px; bottom:64px; z-index:51; max-width:calc(100% - 32px); box-sizing:border-box; padding:6px 10px; border-radius:var(--bct-radius-md); background:rgba(0,0,0,.75); color:#fff; font-family:var(--bct-font); font-size:12px; line-height:1.5; pointer-events:none; }
.chzzk_player:is(.miniplayer, .pip_mode) #${STATUS_ID} { display:none; }
#${ROW_ID} { cursor:pointer; }
`
        );
    }

    function showStatus(text, target = player) {
        if (statusTimer) window.clearTimeout(statusTimer);
        statusTimer = 0;
        const host = target?.isConnected ? target : null;
        if (!host) return;
        if (!status || status.parentElement !== host) {
            status?.remove();
            status = document.createElement("div");
            status.id = STATUS_ID;
            status.setAttribute("role", "status");
            host.append(status);
        }
        status.textContent = text;
        status.hidden = false;
        statusTimer = window.setTimeout(hideStatus, STATUS_MS);
    }

    function hideStatus() {
        if (statusTimer) window.clearTimeout(statusTimer);
        statusTimer = 0;
        if (status) status.hidden = true;
    }

    function renderRecording() {
        const on = Boolean(recording);
        const elapsed = on ? formatElapsed(Date.now() - recording.startedAt) : "";
        const buttons = [...auxiliaryButtons];
        if (button) buttons.unshift([video, button]);
        for (const [target, control] of buttons) {
            const ownRecording = on && recording.video === target;
            const disabled = !ownRecording && (on || finishing.size > 0);
            if (control.disabled !== disabled) control.disabled = disabled;
            const label = ownRecording
                ? recording.preparing
                    ? "녹화 시작 취소"
                    : `녹화 중지 (${elapsed})`
                : "녹화 시작";
            if (control.getAttribute("aria-pressed") !== String(ownRecording)) {
                control.setAttribute("aria-pressed", String(ownRecording));
                control.innerHTML = ownRecording ? STOP_ICON : RECORD_ICON;
            }
            if (control.getAttribute("aria-label") !== label) control.setAttribute("aria-label", label);
            syncPlayerButtonTooltip(control, label);
        }
        const host = on && recording.player?.contains(recording.video) ? recording.player : null;
        if (!host) {
            badge?.remove();
            badge = null;
            return;
        }
        if (!badge || badge.parentElement !== host) {
            badge?.remove();
            badge = document.createElement("div");
            badge.id = BADGE_ID;
            badge.setAttribute("aria-hidden", "true");
            host.append(badge);
        }
        const text = recording.entryWait
            ? "입장 화질 적용 후 녹화 시작"
            : recording.preparing
              ? "녹화 준비 중"
              : `녹화 ${elapsed}`;
        if (badge.textContent !== text) badge.textContent = text;
    }

    function mountButton() {
        const container = player?.querySelector(CONTROLS) || null;
        if (container && button?.parentElement === container) return;
        removeButton();
        if (!container) return;
        root.utils.removeClonedPlayerControls(container, BUTTON_ID);
        button = document.createElement("button");
        button.id = BUTTON_ID;
        button.type = "button";
        button.className = "pzp-button";
        button.addEventListener("click", onButtonClick);
        container.prepend(button);
        renderRecording();
    }

    function removeButton() {
        button?.removeEventListener("click", onButtonClick);
        button?.remove();
        button = null;
    }

    function syncAuxiliaryButtons(targets) {
        for (const [video, control] of auxiliaryButtons) {
            const target = targets.find((item) => item.video === video);
            const container = target?.player.querySelector(CONTROLS);
            if (container && control.parentElement === container) continue;
            control.removeEventListener("click", onButtonClick);
            control.remove();
            auxiliaryButtons.delete(video);
        }
        for (const { video, player } of targets) {
            if (auxiliaryButtons.has(video)) continue;
            const container = player.querySelector(CONTROLS);
            if (!container) continue;
            container.querySelector(":scope > button[data-bcvm-recorder]")?.remove();
            const control = document.createElement("button");
            control.type = "button";
            control.className = "pzp-button";
            control.dataset.bcvmRecorder = "";
            control.addEventListener("click", onButtonClick);
            auxiliaryButtons.set(video, control);
            container.prepend(control);
        }
    }

    // ── Gear menu: save folder ──

    function folderLabel(folder) {
        return folder || "다운로드 폴더";
    }

    function renderMenu() {
        if (!menuRow) return;
        const folder = currentFolder();
        menuValue.textContent = selectedDirectory?.directory || folderLabel(folder);
    }

    function refreshPermission() {
        const revision = ++permissionRevision;
        void sendRecorderMessage({ op: "status" }).then((response) => {
            if (revision !== permissionRevision) return;
            selectedDirectory = response;
            renderMenu();
        });
    }

    function validMenuRow() {
        const host = menuPlayer || player;
        return (
            active && menuRow?.isConnected && host?.isConnected && host.contains(menu) && menuRow.parentElement === menu
        );
    }

    function refreshFolderOnFocus() {
        if (validMenuRow()) refreshPermission();
    }

    function onMenuRowClick(event) {
        event.stopPropagation();
        if (!event.isTrusted || !validMenuRow()) return;
        void openFolderSettings();
    }

    function onMenuButtonKeyDown(event) {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        if (event.isTrusted && !event.repeat && validMenuRow()) void openFolderSettings();
    }

    let openingFolderSettings = false;
    async function openFolderSettings() {
        if (openingFolderSettings) return;
        openingFolderSettings = true;
        const row = menuRow;
        try {
            const opened = await sendRecorderMessage({ op: "folder-settings" });
            if (!opened && menuRow === row && validMenuRow()) showStatus("녹화 저장 폴더 설정 열기 실패");
        } finally {
            openingFolderSettings = false;
        }
    }

    function stopInside(event) {
        event.stopPropagation();
    }

    function onMenuNavigation(event) {
        // Another feature's bridge may already have moved focus for this key.
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) || !menuRow?.isConnected) return;
        if (!(event.target instanceof Element)) return;
        const entry = event.target.closest(`[${MENU_ENTRY_ATTR}]`);
        const current = entry?.parentElement === menu ? entry : event.target;
        if (current.parentElement !== menu) return;
        const rows = Array.from(menu.children).filter(
            (row) =>
                (row.hasAttribute(MENU_ENTRY_ATTR) ||
                    ["menuitem", "menuitemcheckbox"].includes(row.getAttribute("role"))) &&
                row.getClientRects().length &&
                getComputedStyle(row).visibility !== "hidden"
        );
        const index = rows.indexOf(current);
        if (index < 0) return;
        const next =
            event.key === "Home"
                ? rows[0]
                : event.key === "End"
                  ? rows[rows.length - 1]
                  : rows[(index + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length];
        // The native keyboard list excludes injected rows; bridge only moves into or out of an injected entry.
        if (!current.hasAttribute(MENU_ENTRY_ATTR) && !next.hasAttribute(MENU_ENTRY_ATTR)) return;
        event.preventDefault();
        event.stopPropagation();
        const target = next.matches(MENU_ITEM) ? next : next.querySelector(MENU_ITEM) || next;
        target.focus();
    }

    function createRowShell(element, id) {
        element.id = id;
        element.className = "pzp-ui-setting-home-item";
        const top = document.createElement("span");
        top.className = "pzp-ui-setting-home-item__top";
        const left = document.createElement("span");
        left.className = "pzp-ui-setting-home-item__left";
        const right = document.createElement("span");
        right.className = "pzp-ui-setting-home-item__right";
        top.append(left, right);
        element.append(top);
        return { left, right };
    }

    function buildMenu(container) {
        root.utils.removeClonedPlayerControls(container, ROW_ID);
        menu = container;
        menuRow = document.createElement("div");
        menuRow.setAttribute("role", "none");
        menuRow.setAttribute(MENU_ENTRY_ATTR, "");
        const parts = createRowShell(menuRow, ROW_ID);
        menuButton = document.createElement("button");
        menuButton.type = "button";
        menuButton.id = `${ROW_ID}-button`;
        menuButton.setAttribute("role", "menuitem");
        menuButton.title = "확장 설정에서 녹화 저장 폴더 선택";
        const label = document.createElement("span");
        label.className = "pzp-ui-setting-home-item__label";
        label.textContent = "녹화 저장 폴더";
        menuButton.append(label);
        parts.left.append(menuButton);
        menuValue = document.createElement("span");
        menuValue.className = "pzp-ui-setting-home-item__value";
        parts.right.append(menuValue);

        menuRow.addEventListener("click", onMenuRowClick);
        menuButton.addEventListener("keydown", onMenuButtonKeyDown);
        for (const type of ["click", "pointerdown", "mousedown", "dblclick", "wheel"]) {
            menuRow.addEventListener(type, stopInside);
        }
        menu.addEventListener("keydown", onMenuNavigation, true);
        container.append(menuRow);
        renderMenu();
        refreshPermission();
    }

    function removeMenu() {
        menu?.removeEventListener("keydown", onMenuNavigation, true);
        menuRow?.remove();
        menu = menuRow = menuButton = menuValue = null;
        permissionRevision++;
    }

    function syncMenu() {
        const container = (menuPlayer || player)?.querySelector(SETTINGS_MENU) || null;
        if (menuRow && menu === container && menuRow.parentElement === container) return;
        removeMenu();
        if (container) buildMenu(container);
    }

    function onSettingsClick(event) {
        if (!(event.target instanceof Element)) return;
        if (
            recording?.entryWait &&
            event.isTrusted &&
            recording.player.contains(event.target) &&
            event.target.closest(".pzp-ui-setting-quality-item")
        )
            stopRecording();
        if (!event.target.closest(".pzp-setting-button")) return;
        const owner = event.target.closest(".pzp-pc");
        if (owner === player) menuPlayer = null;
        else {
            const auxiliary = CheeseSpanner.vodMultiview?.getAuxiliaries() || [];
            if (!auxiliary.some((item) => item.player === owner)) return;
            menuPlayer = owner;
        }
        schedule();
    }

    // ── Lifecycle ──

    function sync() {
        if (!active) return;
        let nextVideo = null,
            nextPlayer = null;
        const playback = isPlaybackRoute();
        const carried = recording && !recording.auxiliary && isVideoInPictureInPicture(recording.video);
        if (playback || carried) {
            const candidate = carried ? recording.video : getMainVideoElement();
            const candidatePlayer = candidate ? getPlayerRoot(candidate) : null;
            if (candidatePlayer?.contains(candidate)) {
                nextVideo = candidate;
                nextPlayer = candidatePlayer;
            }
        }
        // The element being recorded was removed or replaced: keep what was captured.
        const auxiliary = CheeseSpanner.vodMultiview?.getAuxiliaries() || [];
        if (menuPlayer && !auxiliary.some((item) => item.player === menuPlayer)) menuPlayer = null;
        if (recording) {
            const expected = recording.auxiliary
                ? auxiliary.find((item) => item.media.videoNo === recording.auxiliary.media.videoNo)?.video
                : nextVideo;
            if (
                !recording.video.isConnected ||
                recording.video !== expected ||
                (playback && pathKey() !== recording.path)
            )
                stopRecording();
        }
        if (nextPlayer !== player) {
            removeButton();
            removeMenu();
            status?.remove();
            status = null;
        }
        player = nextPlayer;
        video = nextVideo;
        if (playback && video) ownsMainFrame(video);
        mountButton();
        syncAuxiliaryButtons(auxiliary);
        syncMenu();
        renderRecording();
    }

    function onRouteChange() {
        const key = pathKey();
        if (key === routeKey) return;
        routeKey = key;
        lastVodPlayback = null;
        sourceOwnershipCheck?.abort();
        // The route event precedes the site's pip_mode class change. Check the original video on DOM sync.
        if (recording && (recording.preparing || recording.auxiliary || (isPlaybackRoute() && key !== recording.path)))
            stopRecording();
        hideStatus();
        schedule();
    }

    function relevantMutations(rows) {
        if ((button && !button.isConnected) || (menuRow && !menuRow.isConnected)) return true;
        for (const control of auxiliaryButtons.values()) {
            if (!control.isConnected) return true;
        }
        const owned = [button, badge, status, menuRow];
        return rows.some((row) => {
            if (!(row.target instanceof Node)) return false;
            if (owned.some((node) => node && (node === row.target || node.contains(row.target)))) return false;
            return [...row.addedNodes, ...row.removedNodes].some(
                (node) =>
                    node instanceof Element &&
                    !owned.includes(node) &&
                    (node.matches(PLAYER_TARGETS) || !!node.querySelector(PLAYER_TARGETS))
            );
        });
    }

    function start() {
        if (!ready || !enabled() || active || hidden || disposed) return;
        active = true;
        styles();
        routeKey = pathKey();
        discovery = createMutationObserverSync({
            feature: "녹화",
            target: () => document.body,
            options: { childList: true, subtree: true },
            shouldSchedule: relevantMutations,
            schedule,
        });
        routeCleanup = startPageChangeDetection(onRouteChange);
        window.addEventListener("focus", refreshFolderOnFocus);
        document.addEventListener(AUXILIARY, sync);
        document.addEventListener("click", onSettingsClick, true);
        sync();
    }

    function stopUI() {
        if (!active) return;
        lastVodPlayback = null;
        sourceOwnershipCheck?.abort();
        if (recording) stopRecording();
        active = false;
        window.removeEventListener("focus", refreshFolderOnFocus);
        document.removeEventListener(AUXILIARY, sync);
        document.removeEventListener("click", onSettingsClick, true);
        schedule.cancel();
        discovery?.disconnectAll();
        discovery = null;
        routeCleanup?.();
        routeCleanup = null;
        removeButton();
        syncAuxiliaryButtons([]);
        removeMenu();
        menuPlayer = null;
        hideStatus();
        badge?.remove();
        status?.remove();
        badge = status = null;
        player = video = null;
        document.getElementById(STYLE_ID)?.remove();
    }

    root.videoRecorder = {
        stop() {
            disposed = true;
            for (const type of FRAME_EVENTS) document.removeEventListener(type, onMediaLoad, true);
            stopUI();
        },
        isRecording: () => Boolean(recording),
    };
    window.addEventListener("pagehide", () => {
        // Leaving or freezing the page ends the recording; what was captured is handed to the download first.
        hidden = true;
        stopUI();
    });
    window.addEventListener("pageshow", () => {
        if (!hidden) return;
        hidden = false;
        start();
    });
    bindFeatureOptions((next) => {
        if (disposed) return;
        if (
            recording?.entryWait &&
            (!next.autoQualityEnabled || next.autoQualityPreferred !== options.autoQualityPreferred)
        )
            stopRecording();
        options = next;
        if (!enabled()) stopUI();
        else if (active) renderMenu();
        else start();
    });
    onReady(() => {
        ready = true;
        start();
    });
})();
