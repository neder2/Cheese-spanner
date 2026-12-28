// Read-only playback diagnostics. Sampling and live metadata requests run only while open.
(function install(auxiliaryIndex) {
    "use strict";
    const auxiliary = Number.isInteger(auxiliaryIndex);
    if (!auxiliary) {
        if (CheeseSpanner.streamInfo) return;
        CheeseSpanner.streamInfo = {};
    }
    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        getMainVideoElement,
        getPlayerRoot,
        isPlaybackRoute,
        isLiveAdBreakActive,
        startPageChangeDetection,
        mutationMatchesSelector,
        playerMutations,
        injectStyleOnce,
        fetchJson,
        NATIVE_AD_MEDIA_SELECTOR,
    } = CheeseSpanner.utils;
    const ID = auxiliary ? `cheese-spanner-stream-info-aux-${auxiliaryIndex}` : "cheese-spanner-stream-info";
    const AUXILIARY = "cheese-spanner:vod-multiview:auxiliary";
    const SETTINGS_MENU = ':scope > .pzp-pc__settings[role="menu"]';
    // Shared with ambientGlow.js: every injected gear-menu row is marked so each key bridge sees all of them.
    const MENU_ENTRY_ATTR = "data-cheese-spanner-menu-entry";
    const MENU_ITEM = '[role="menuitem"], [role="menuitemcheckbox"]';
    // content.js의 공용 광고 영상 기준(2026-11-05 공개 번들: 라이브 프리롤·미드롤 wrapper 포함)을 그대로 쓴다.
    const AD_VIDEO = NATIVE_AD_MEDIA_SELECTOR;
    const PREVIEW_VIDEO = "[data-bcfp-player-mount], .bcfp-player, [data-bcfp-tooltip], [data-bcmv-video]";
    const UNKNOWN = "측정 불가";
    const WAITING = "측정 대기";
    const MEDIA_EVENTS = [
        "waiting",
        "stalled",
        "playing",
        "pause",
        "seeking",
        "seeked",
        "emptied",
        "loadedmetadata",
        "error",
        "ended",
        "ratechange",
    ];
    const MODE_LABELS = { "low-latency": "저지연", standard: "일반", unknown: "확인 불가" };
    const CODEC_LABELS = { H264: "H.264", AVC: "H.264", HEVC: "HEVC", H265: "HEVC", AV1: "AV1", VP9: "VP9" };
    const STATE_LABELS = {
        waiting: "측정 준비 중",
        measuring: "측정 중",
        buffering: "버퍼 대기",
        hidden: "탭 숨김",
        paused: "일시정지",
        seeking: "탐색 중",
        ad: "광고 재생 중",
        transition: "영상 전환 중",
        error: "재생 오류",
        ended: "재생 종료",
        "invalid-rate": "배속 확인 불가",
    };
    let enabled = false;
    const stopIfContextLost = createContextLossGuard(() => {
        enabled = false;
        window.removeEventListener("pagehide", pageHide);
        window.removeEventListener("pageshow", pageShow);
        document.removeEventListener(AUXILIARY, onAuxiliaryChange);
        stopRuntime();
    });
    let preferredQuality = null;
    let suspended = false;
    let observer = null;
    let removeRoute = null;
    let video = null;
    let videoNo = null;
    let player = null;
    let settingsMenu = null;
    let settingsItem = null;
    let panel = null;
    let timer = null;
    let previous = null;
    let request = null;
    let tracks = [];
    let metadataState = "";
    let metadataNeeded = true;
    let livePanel = false;
    let panelRoute = "";
    let liveId = null;
    let pendingIdentity = null;
    let transitioning = false;
    let model = null;
    let view = null;
    let lastSource = null;
    let sourceSequence = 0;
    let sourceToken = "";
    let requestSequence = 0;
    let currentNative = null;
    let lastNativeIdentity = null;
    let lastInput = null;
    const values = new Map();
    const diagnosticMetrics = { buffer: WAITING, fps: WAITING };
    const isLiveRoute = () => /^\/live\/[^/]+\/?$/.test(location.pathname);

    function normalizeCodec(value) {
        if (typeof value !== "string") return null;
        const trimmed = value.trim().toUpperCase();
        return /^[A-Z0-9._-]{1,32}$/.test(trimmed) ? trimmed : null;
    }

    function formatCodec(codec) {
        return CODEC_LABELS[codec] || codec;
    }

    function formatLiveCodec() {
        if (!livePanel || view?.current?.state === "ad" || isAdvertisement()) return "확인 불가";
        const activeCodec = currentNative?.trackCodec ? formatCodec(currentNative.trackCodec) : null;
        const apiCodecs = [
            ...new Set(
                tracks
                    .map((track) => normalizeCodec(track.videoCodec))
                    .filter(Boolean)
                    .map(formatCodec)
            ),
        ];
        if (activeCodec) {
            const extraCodecs = apiCodecs.filter((codec) => codec !== activeCodec && codec !== "H.264");
            return extraCodecs.length > 0 ? `${activeCodec} (${extraCodecs.join("·")} 제공)` : activeCodec;
        }
        if (currentNative && apiCodecs.length > 0) return `확인 불가 (${apiCodecs.join("·")} 제공)`;
        return "확인 불가";
    }

    function setValue(key, value) {
        if (Object.hasOwn(diagnosticMetrics, key)) diagnosticMetrics[key] = value;
        const element = values.get(key);
        if (element && element.textContent !== value) element.textContent = value;
    }

    function inspectGraphicsAcceleration() {
        let context;
        try {
            const canvas = document.createElement("canvas");
            context = canvas.getContext("webgl");
            const extension = context?.getExtension("WEBGL_debug_renderer_info");
            if (!extension) return "확인 불가";
            const renderer = String(context.getParameter(extension.UNMASKED_RENDERER_WEBGL) || "").trim();
            if (!renderer) return "확인 불가";
            return /swiftshader|llvmpipe|software|basic render/i.test(renderer) ? "미사용 (소프트웨어)" : "사용 중";
        } catch {
            return "확인 불가";
        } finally {
            try {
                context?.getExtension("WEBGL_lose_context")?.loseContext();
            } catch {
                // A lost or restricted context must not prevent opening diagnostics.
            }
        }
    }

    function stopSampling() {
        clearInterval(timer);
        timer = null;
        previous = null;
        if (request) metadataNeeded = true;
        request?.abort();
        request = null;
    }

    function closePanel(focus = false) {
        stopSampling();
        panel?.remove();
        panel = null;
        model = view = lastSource = currentNative = pendingIdentity = lastNativeIdentity = lastInput = null;
        liveId = null;
        transitioning = livePanel = false;
        tracks = [];
        metadataState = "";
        metadataNeeded = true;
        values.clear();
        diagnosticMetrics.buffer = diagnosticMetrics.fps = WAITING;
        updateSettingsItem();
        if (focus) focusPlayer();
    }

    function focusPlayer() {
        const target =
            player?.querySelector(".pzp-setting-button") ||
            (player?.hasAttribute("tabindex") ? player : player?.querySelector("button") || video);
        target?.focus({ preventScroll: true });
    }

    function updateSettingsItem() {
        if (!settingsItem) return;
        const label = settingsItem.querySelector(".pzp-ui-setting-home-item__label");
        const text = panel ? "스트림 정보 닫기" : "스트림 정보 열기";
        if (label.textContent !== text) label.textContent = text;
        const expanded = String(Boolean(panel));
        if (settingsItem.getAttribute("aria-expanded") !== expanded) {
            settingsItem.setAttribute("aria-expanded", expanded);
        }
    }

    function onSettingsItemClick(event) {
        if (stopIfContextLost()) return;
        event.stopPropagation();
        if (
            !enabled ||
            suspended ||
            !isPlaybackRoute() ||
            !video?.isConnected ||
            !player?.isConnected ||
            !player.contains(video) ||
            event.currentTarget !== settingsItem ||
            settingsItem.parentElement !== player.querySelector(SETTINGS_MENU)
        )
            return;
        player.querySelector('.pzp-setting-button[aria-expanded="true"]')?.click();
        togglePanel(event);
    }

    function onSettingsItemKeyDown(event) {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) event.currentTarget.click();
    }

    function onSettingsNavigation(event) {
        // Another feature's bridge may already have moved focus for this key.
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        if (!settingsItem?.isConnected || !(event.target instanceof Element)) return;
        // Injected rows of every feature carry MENU_ENTRY_ATTR; a row may hold its menu items inside it.
        const entry = event.target.closest(`[${MENU_ENTRY_ATTR}]`);
        const current = entry?.parentElement === settingsMenu ? entry : event.target;
        if (current.parentElement !== settingsMenu) return;
        const items = Array.from(settingsMenu.children).filter(
            (item) =>
                (item.hasAttribute(MENU_ENTRY_ATTR) ||
                    ["menuitem", "menuitemcheckbox"].includes(item.getAttribute("role"))) &&
                item.getClientRects().length &&
                getComputedStyle(item).visibility !== "hidden"
        );
        const index = items.indexOf(current);
        if (index < 0) return;
        const next =
            event.key === "Home"
                ? items[0]
                : event.key === "End"
                  ? items[items.length - 1]
                  : items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length];
        // The native keyboard list excludes injected rows; bridge only transitions involving an injected entry.
        if (!current.hasAttribute(MENU_ENTRY_ATTR) && !next.hasAttribute(MENU_ENTRY_ATTR)) return;
        event.preventDefault();
        event.stopPropagation();
        const target = next.matches(MENU_ITEM) ? next : next.querySelector(MENU_ITEM) || next;
        target.focus();
    }

    function removeSettingsItem() {
        settingsMenu?.removeEventListener("keydown", onSettingsNavigation, true);
        settingsMenu = null;
        settingsItem?.removeEventListener("click", onSettingsItemClick);
        settingsItem?.removeEventListener("keydown", onSettingsItemKeyDown);
        settingsItem?.remove();
        settingsItem = null;
    }

    function syncSettingsItem() {
        const container = player.querySelector(SETTINGS_MENU);
        if (container && settingsItem?.parentElement === container) return;
        removeSettingsItem();
        if (!container) return;
        CheeseSpanner.utils.removeClonedPlayerControls(container, `${ID}-settings-item`);
        settingsMenu = container;
        settingsItem = document.createElement("button");
        settingsItem.id = `${ID}-settings-item`;
        settingsItem.className = "pzp-ui-setting-home-item";
        settingsItem.type = "button";
        settingsItem.setAttribute("role", "menuitem");
        settingsItem.setAttribute(MENU_ENTRY_ATTR, "");
        settingsItem.setAttribute("aria-controls", ID);
        const top = document.createElement("span");
        top.className = "pzp-ui-setting-home-item__top";
        const left = document.createElement("span");
        left.className = "pzp-ui-setting-home-item__left";
        const label = document.createElement("span");
        label.className = "pzp-ui-setting-home-item__label";
        left.append(label);
        top.append(left);
        settingsItem.append(top);
        updateSettingsItem();
        settingsItem.addEventListener("click", onSettingsItemClick);
        settingsItem.addEventListener("keydown", onSettingsItemKeyDown);
        settingsMenu.addEventListener("keydown", onSettingsNavigation, true);
        container.append(settingsItem);
    }

    function onKeyDown(event) {
        // Keys pressed inside the panel are for the panel: CHZZK treats Space on a focused button as its
        // play shortcut (findings 2026-10-20), so nothing bubbles on to the player or the page.
        event.stopPropagation();
        if (event.key === "Escape") {
            event.preventDefault();
            closePanel(true);
            return;
        }
        const close = event.target instanceof Element ? event.target.closest("button") : null;
        if (close?.dataset.bcsiCopy !== undefined) return;
        if (!close || !panel?.contains(close) || (event.key !== "Enter" && event.key !== " ")) return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        if (!event.repeat) close.click();
    }

    function stopInsidePanel(event) {
        // Selecting values, scrolling the panel and clicking it must not reach player controls (fullscreen
        // double-click, wheel handlers). Default actions such as text selection and panel scrolling stay.
        event.stopPropagation();
    }

    function readTracks(content) {
        if (content?.status !== "OPEN") return [];
        const playback = JSON.parse(content.livePlaybackJson);
        return (Array.isArray(playback?.media) ? playback.media : []).flatMap((media) =>
            Array.isArray(media.encodingTrack) ? media.encodingTrack : []
        );
    }

    async function loadMetadata() {
        const channel = location.pathname.match(/^\/live\/([a-zA-Z0-9_-]+)\/?$/)?.[1];
        if (!channel || !panel || document.hidden || !video?.isConnected || request || !metadataNeeded) return;
        const target = video;
        const source = target.currentSrc;
        const route = location.pathname;
        const controller = new AbortController();
        request = controller;
        metadataNeeded = false;
        metadataState = "불러오는 중";
        render();
        try {
            const json = await fetchJson(
                `https://api.chzzk.naver.com/service/v3/channels/${encodeURIComponent(channel)}/live-detail`,
                { monitorFeature: "스트림 정보", signal: controller.signal }
            );
            if (stopIfContextLost() || controller.signal.aborted || request !== controller || !panel) return;
            if (video !== target || target.currentSrc !== source || location.pathname !== route || document.hidden) {
                metadataNeeded = true;
                return;
            }
            const verifiedBroadcast =
                json?.code === 200 && json.content?.status === "OPEN" && json.content.channel?.channelId === channel;
            const id = verifiedBroadcast ? json.content.liveId : null;
            const nextId = Number.isSafeInteger(id) && id > 0 ? String(id) : null;
            if (
                (pendingIdentity && (!nextId || nextId !== pendingIdentity.liveId)) ||
                (liveId && nextId && liveId !== nextId)
            )
                model?.reset();
            liveId = nextId;
            pendingIdentity = null;
            transitioning = false;
            tracks = verifiedBroadcast ? readTracks(json.content) : [];
            metadataState = verifiedBroadcast ? "" : "방송 정보 확인 불가";
        } catch {
            if (controller.signal.aborted || request !== controller) return;
            if (pendingIdentity) model?.reset();
            pendingIdentity = null;
            liveId = null;
            transitioning = false;
            metadataState = "정보 조회 실패";
        } finally {
            if (request === controller) request = null;
        }
        if (model) view = model.read(performance.now());
        render();
    }

    function beginSourceTransition() {
        if (!panel || !livePanel) return;
        pendingIdentity ||= { liveId };
        transitioning = true;
        request?.abort();
        request = null;
        metadataNeeded = true;
        tracks = [];
        currentNative = null;
        lastNativeIdentity = null;
        lastSource = {
            video: video?.isConnected ? video : null,
            src: video?.isConnected ? video.currentSrc : null,
            token: null,
        };
        sourceToken = `stream-${++sourceSequence}`;
        view = model.switchSource(performance.now());
        void loadMetadata();
    }

    function readCurrentNative(target) {
        const requestId = `stream-info-${++requestSequence}`;
        const route = location.pathname;
        try {
            target.removeAttribute("data-bcsi-result");
            target.setAttribute("data-bcsi-request", JSON.stringify({ version: 1, requestId }));
            target.dispatchEvent(new Event("cheese-spanner:stream-info:read"));
            const raw = target.getAttribute("data-bcsi-result");
            if (!raw || raw.length > 4096) return null;
            const result = JSON.parse(raw);
            const dimension = (value) => value === null || (Number.isFinite(value) && value > 0);
            const validCodec = (value) =>
                value === null || (typeof value === "string" && /^[A-Z0-9._-]{1,32}$/.test(value));
            if (
                !result ||
                result.version !== 1 ||
                result.requestId !== requestId ||
                result.route !== route ||
                location.pathname !== route ||
                video !== target ||
                !target.isConnected ||
                result.status !== "ready" ||
                result.reason !== "ok" ||
                !Object.hasOwn(MODE_LABELS, result.mode) ||
                !(result.trackId === null || typeof result.trackId === "string") ||
                !(
                    result.sourceToken === null ||
                    (typeof result.sourceToken === "string" && result.sourceToken.length <= 128)
                ) ||
                !dimension(result.trackWidth) ||
                !dimension(result.trackHeight) ||
                !validCodec(result.trackCodec) ||
                !(result.onLive === null || typeof result.onLive === "boolean")
            )
                return null;
            return result;
        } catch {
            return null;
        } finally {
            target.removeAttribute("data-bcsi-request");
            target.removeAttribute("data-bcsi-result");
        }
    }

    function readRanges(ranges) {
        try {
            return Array.from({ length: ranges.length }, (_, index) => ({
                start: ranges.start(index),
                end: ranges.end(index),
            }));
        } catch {
            return null;
        }
    }

    function isAdvertisement() {
        return Boolean(
            video?.closest(AD_VIDEO) ||
            (!auxiliary && isLiveAdBreakActive()) ||
            player?.matches(".pzp-pc--adbreak") ||
            Array.from(player?.querySelectorAll(".pzp-pc--adbreak") || []).some(
                (node) => !node.closest(PREVIEW_VIDEO) && node.closest(".pzp-pc") === player
            )
        );
    }

    function snapshot(readNative = false) {
        const target = video?.isConnected && !video.closest(`${AD_VIDEO}, ${PREVIEW_VIDEO}`) ? video : null;
        const ad = isAdvertisement();
        let native = target && !ad ? (readNative ? readCurrentNative(target) : currentNative) : null;
        const src = target?.currentSrc ?? null;
        let token = native?.sourceToken ?? null;
        if (
            lastSource &&
            (lastSource.video !== target ||
                lastSource.src !== src ||
                (readNative && token && lastNativeIdentity?.video === target && lastNativeIdentity.token !== token))
        ) {
            lastSource = { video: target, src, token };
            beginSourceTransition();
            if (!readNative) native = token = null;
        }
        if (!lastSource || (readNative && lastSource.token !== token)) sourceToken = `stream-${++sourceSequence}`;
        lastSource = { video: target, src, token };
        if (readNative && token) lastNativeIdentity = { video: target, token };
        currentNative = native;
        let frames = null;
        const framesSupported = typeof target?.getVideoPlaybackQuality === "function";
        try {
            frames = framesSupported ? target.getVideoPlaybackQuality() : null;
        } catch {
            /* Unreadable counters remain missing. */
        }
        return {
            now: performance.now(),
            sourceToken,
            currentTime: target?.currentTime ?? null,
            seekable: target ? readRanges(target.seekable) : null,
            buffered: target ? readRanges(target.buffered) : null,
            readyState: target?.readyState ?? 0,
            paused: target?.paused ?? false,
            seeking: target?.seeking ?? false,
            ended: target?.ended ?? false,
            error: target?.error ?? null,
            ad,
            transitioning: transitioning || !target,
            hidden: document.hidden,
            playbackRate: target?.playbackRate ?? null,
            framesSupported,
            frames,
            mode: ad ? "unknown" : (native?.mode ?? "unknown"),
            onLive: ad ? null : (native?.onLive ?? null),
        };
    }

    function collect(type = null) {
        if (!panel || stopIfContextLost() || document.hidden) return;
        if (livePanel) {
            const input = snapshot(!type);
            if (!panel || !model || panelRoute !== location.pathname) return;
            lastInput = input;
            view = type ? model.event(type, input) : model.sample(input);
        }
        if (metadataNeeded) void loadMetadata();
        render();
    }

    function render() {
        if (!panel || document.hidden) return;
        if (!video?.isConnected) {
            for (const key of ["quality", "bitrate", "speed", "fps"]) setValue(key, WAITING);
            if (livePanel) renderLive();
            return;
        }
        const width = video.videoWidth;
        const height = video.videoHeight;
        const fallback =
            !livePanel &&
            !auxiliary &&
            preferredQuality === "480p" &&
            height > 0 &&
            height < 480 &&
            readCurrentNative(video)?.qualityFallback === height;
        setValue(
            "quality",
            fallback
                ? `목표 480p · 현재 ${height}p · 480p 미제공`
                : width && height
                  ? `${width} × ${height}`
                  : "영상 준비 중"
        );
        const matches = tracks.filter(
            (track) => Number(track.videoWidth) === width && Number(track.videoHeight) === height
        );
        const activeCodec =
            livePanel && view?.current?.state !== "ad" && !isAdvertisement() && currentNative?.trackCodec
                ? formatCodec(currentNative.trackCodec)
                : null;
        const bitrateMatches =
            activeCodec && matches.some((track) => normalizeCodec(track.videoCodec))
                ? matches.filter((track) => {
                      const codec = normalizeCodec(track.videoCodec);
                      return codec && formatCodec(codec) === activeCodec;
                  })
                : matches;
        const rates = [
            ...new Set(
                bitrateMatches
                    .map((track) => Number(track.videoBitRate))
                    .filter((rate) => Number.isFinite(rate) && rate > 0)
            ),
        ];
        setValue(
            "bitrate",
            rates.length === 1
                ? `${Math.round(rates[0] / 1000).toLocaleString("en-US")} kbps`
                : metadataState || UNKNOWN
        );
        if (!livePanel) {
            let buffered = null;
            for (let i = 0; i < video.buffered.length; i++) {
                if (video.buffered.start(i) <= video.currentTime && video.currentTime <= video.buffered.end(i)) {
                    buffered = video.buffered.end(i) - video.currentTime;
                    break;
                }
            }
            setValue("buffer", buffered === null ? "현재 위치에 버퍼 없음" : `${buffered.toFixed(2)}초`);
        }
        const media = livePanel ? lastInput : video;
        setValue(
            "state",
            media?.error
                ? "재생 오류"
                : media?.ended
                  ? "재생 종료"
                  : media?.paused
                    ? "일시정지"
                    : media?.readyState < 3
                      ? "버퍼 대기"
                      : "재생 중"
        );
        setValue("speed", Number.isFinite(media?.playbackRate) ? `${media.playbackRate.toFixed(2)}배` : UNKNOWN);
        if (livePanel) {
            renderLive();
            return;
        }
        const quality = video.getVideoPlaybackQuality?.();
        const total = quality?.totalVideoFrames;
        const dropped = quality?.droppedVideoFrames;
        const valid = Number.isFinite(total) && Number.isFinite(dropped) && total >= dropped && dropped >= 0;
        const now = performance.now();
        const source = video.currentSrc;
        if (previous && (previous.source !== source || !valid || total < previous.total || dropped < previous.dropped))
            previous = null;
        const elapsed = previous ? (now - previous.time) / 1000 : 0;
        if (
            valid &&
            previous &&
            previous.source === source &&
            elapsed >= 0.5 &&
            total >= previous.total &&
            dropped >= previous.dropped
        ) {
            const presented = total - previous.total - (dropped - previous.dropped);
            setValue(
                "fps",
                video.paused || video.seeking ? "측정 대기" : `${Math.max(0, presented / elapsed).toFixed(1)} FPS`
            );
        } else if (!previous) setValue("fps", valid ? "측정 중" : UNKNOWN);
        if (valid && (!previous || elapsed >= 0.5)) previous = { time: now, total, dropped, source };
    }

    function renderLive() {
        if (!view) return;
        const seconds = (value) => (Number.isFinite(value) ? `${value.toFixed(1)}초` : WAITING);
        setValue("mode", MODE_LABELS[view.current.state === "ad" ? "unknown" : (currentNative?.mode ?? "unknown")]);
        setValue("codec", formatLiveCodec());
        setValue("delay", seconds(view.current.delay));
        setValue("buffer", seconds(view.current.buffer));
        setValue(
            "stalls",
            view.observedSeconds > 0
                ? `${view.stalls.count}회 · ${view.stalls.seconds.toFixed(1)}초${view.stalls.ongoing ? " (대기 중)" : ""}`
                : WAITING
        );
        setValue(
            "drops",
            view.frames.state === "unsupported"
                ? UNKNOWN
                : view.frames.state === "ready"
                  ? `${view.frames.dropped}개 · ${view.frames.percent.toFixed(1)}%`
                  : WAITING
        );
        setValue(
            "fps",
            view.frames.state === "unsupported"
                ? UNKNOWN
                : Number.isFinite(view.frames.fps)
                  ? `${view.frames.fps.toFixed(1)} FPS`
                  : WAITING
        );
        if (["ad", "transition"].includes(view.current.state)) setValue("state", STATE_LABELS[view.current.state]);
        setValue(
            "observation",
            `최근 60초 중 ${view.observedSeconds.toFixed(1)}초 관측 · ${STATE_LABELS[view.current.state] || WAITING}${currentNative?.onLive === false && view.current.state !== "ad" ? " · 되감기 시청 중" : ""}`
        );
        renderGraph();
    }

    function svgElement(name, attributes = {}) {
        const element = document.createElementNS("http://www.w3.org/2000/svg", name);
        for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
        return element;
    }

    function renderGraph() {
        const graph = panel.querySelector(".bcsi-graph");
        if (!graph || !view) return;
        const maximum = Math.max(
            1,
            ...view.samples.flatMap((point) => [point.delay, point.buffer]).filter(Number.isFinite)
        );
        const top = Math.ceil(maximum);
        const x = (at) => 30 + 262 * Math.max(0, Math.min(1, (at - view.now + view.windowMs) / view.windowMs));
        const y = (value) => 92 - (80 * value) / top;
        const nodes = [];
        const axis = svgElement("path", { d: "M30 12V92H292", class: "bcsi-axis" });
        nodes.push(axis);
        for (const [label, atX, atY, anchor] of [
            [`${top}초`, 26, 16, "end"],
            ["0", 26, 95, "end"],
            ["60초 전", 30, 112, "start"],
            ["현재", 292, 112, "end"],
        ]) {
            const text = svgElement("text", { x: atX, y: atY, "text-anchor": anchor });
            text.textContent = label;
            nodes.push(text);
        }
        for (const key of ["delay", "buffer"]) {
            let previousPoint = null;
            const commands = [];
            for (const point of view.samples) {
                if (!Number.isFinite(point[key])) {
                    previousPoint = null;
                    continue;
                }
                const connected = previousPoint && !point.gap && point.segment === previousPoint.segment;
                commands.push(`${connected ? "L" : "M"}${x(point.at).toFixed(1)} ${y(point[key]).toFixed(1)}`);
                previousPoint = point;
            }
            nodes.push(svgElement("path", { "data-series": key, d: commands.join(" "), class: `bcsi-${key}` }));
        }
        let previousMode = null;
        for (const point of view.samples) {
            if (point.mode === "unknown") continue;
            if (previousMode && point.mode !== previousMode) {
                const marker = svgElement("line", {
                    x1: x(point.at),
                    x2: x(point.at),
                    y1: 12,
                    y2: 92,
                    "data-mode-change": point.mode,
                    class: "bcsi-mode-marker",
                });
                const title = svgElement("title");
                title.textContent = `${MODE_LABELS[point.mode]}으로 변경`;
                marker.append(title);
                nodes.push(marker);
            }
            previousMode = point.mode;
        }
        graph.replaceChildren(...nodes);
        setValue(
            "graph-description",
            `가로축: 최근 60초. 세로축: 0~${top}초. 실선: 추정 라이브 지연 ${values.get("delay").textContent}. 점선: 재생 버퍼 ${diagnosticMetrics.buffer}. 관측 ${view.observedSeconds.toFixed(1)}초. 미측정 구간은 비워 둠.`
        );
    }

    function startSampling() {
        if (stopIfContextLost() || !panel || document.hidden || timer) return;
        collect();
        void loadMetadata();
        timer = setInterval(collect, 1000);
    }

    function diagnosticText() {
        const region = panel;
        sync();
        if (!region || panel !== region || panelRoute !== location.pathname) return null;
        collect();
        if (panel !== region || panelRoute !== location.pathname) return null;
        const measured = video?.isConnected && video.readyState > 0 && !isAdvertisement() && !transitioning;
        const native = measured && !livePanel && !auxiliary ? readCurrentNative(video) : null;
        const isCandidateHeight = (height) => Number.isSafeInteger(height) && height > 0 && height <= 16384;
        // The live API can also return tracks with no video dimensions.
        const heights = livePanel
            ? tracks.map((track) => Number(track.videoHeight)).filter(isCandidateHeight)
            : native?.candidateHeights;
        const candidates =
            measured &&
            Array.isArray(heights) &&
            heights.length > 0 &&
            heights.length <= 256 &&
            heights.every(isCandidateHeight)
                ? [...new Set(heights)]
                      .sort((a, b) => b - a)
                      .map((height) => `${height}p`)
                      .join(", ")
                : "미측정";
        const unavailable480 =
            measured &&
            preferredQuality === "480p" &&
            video.videoHeight > 0 &&
            video.videoHeight < 480 &&
            native?.qualityFallback === video.videoHeight;
        return [
            `확장 버전: ${globalThis.chrome?.runtime?.getManifest?.().version || "확인 불가"}`,
            `영상: ${livePanel ? "라이브" : "다시보기"}`,
            `목표 화질: ${auxiliary ? "적용 대상 외" : preferredQuality || "자동 화질 꺼짐"}`,
            `재생 해상도: ${measured && video.videoWidth && video.videoHeight ? `${video.videoWidth} × ${video.videoHeight}` : "미측정"}`,
            ...(livePanel ? [`영상 코덱: ${measured ? formatLiveCodec() : "미측정"}`] : []),
            `화질 후보: ${candidates}${unavailable480 ? " (480p 미제공)" : ""}`,
            `재생 버퍼: ${measured ? diagnosticMetrics.buffer : "미측정"}`,
            `FPS: ${measured ? diagnosticMetrics.fps : "미측정"}`,
        ].join("\n");
    }

    async function copyDiagnostics(event) {
        if (!event.isTrusted) return;
        const button = event.currentTarget;
        if (button.getAttribute("aria-busy") === "true") return;
        const region = panel;
        const text = diagnosticText();
        const target = video;
        const source = target?.currentSrc;
        const broadcast = liveId;
        const ad = isAdvertisement();
        if (!text) return;
        button.setAttribute("aria-busy", "true");
        button.textContent = "진단 복사";
        region.querySelector("[data-bcsi-copy-fallback]")?.remove();
        try {
            await navigator.clipboard.writeText(text);
            if (panel === region) button.textContent = "복사됨";
        } catch (error) {
            if (
                panel !== region ||
                panelRoute !== location.pathname ||
                video !== target ||
                video?.currentSrc !== source ||
                liveId !== broadcast ||
                isAdvertisement() !== ad
            )
                return;
            const fallback = document.createElement("div");
            fallback.dataset.bcsiCopyFallback = "";
            const help = document.createElement("p");
            help.id = `${ID}-copy-help`;
            help.textContent =
                error?.name === "NotAllowedError"
                    ? "브라우저가 자동 복사를 허용하지 않았어요. 선택된 내용을 Ctrl+C(맥은 ⌘C)로 복사해 주세요."
                    : "자동 복사에 실패했어요. 선택된 내용을 Ctrl+C(맥은 ⌘C)로 복사해 주세요.";
            const field = document.createElement("textarea");
            field.readOnly = true;
            field.rows = text.split("\n").length;
            field.setAttribute("aria-label", "직접 복사할 스트림 진단");
            field.setAttribute("aria-describedby", help.id);
            field.value = text;
            fallback.append(help, field);
            region.querySelector("header").after(fallback);
            field.focus();
            field.select();
        } finally {
            button.removeAttribute("aria-busy");
        }
    }

    function togglePanel(event) {
        event.stopPropagation();
        if (panel) {
            closePanel(true);
            return;
        }
        panel = document.createElement("section");
        panelRoute = location.pathname;
        livePanel = !auxiliary && isLiveRoute();
        model = livePanel
            ? CheeseSpanner.streamInfoModel.create({ sampleIntervalMs: 1000, stallThresholdMs: 500 })
            : null;
        panel.id = ID;
        panel.setAttribute("role", "region");
        panel.setAttribute("aria-label", "스트림 정보 (치즈 스패너)");
        panel.addEventListener("keydown", onKeyDown);
        for (const type of ["keyup", "click", "dblclick", "pointerdown", "mousedown", "wheel"])
            panel.addEventListener(type, stopInsidePanel, { passive: true });
        const header = document.createElement("header");
        const title = document.createElement("strong");
        title.textContent = "스트림 정보";
        const close = document.createElement("button");
        close.type = "button";
        close.className = "bcsi-close";
        close.innerHTML = CheeseSpanner.utils.panelCloseIcon;
        close.setAttribute("aria-label", "스트림 정보 닫기");
        close.addEventListener("click", () => closePanel(true));
        const copy = document.createElement("button");
        copy.type = "button";
        copy.dataset.bcsiCopy = "";
        copy.textContent = "진단 복사";
        copy.addEventListener("click", copyDiagnostics);
        header.append(title, copy, close);
        panel.append(header);
        const appendList = (items, className = "") => {
            const list = document.createElement("dl");
            list.className = className;
            for (const [key, label] of items) {
                const term = document.createElement("dt");
                term.textContent = label;
                const value = document.createElement("dd");
                value.textContent = UNKNOWN;
                value.dataset.bcsiValue = key;
                values.set(key, value);
                list.append(term, value);
            }
            panel.append(list);
        };
        if (livePanel) {
            appendList(
                [
                    ["mode", "현재 재생 방식"],
                    ["delay", "라이브 지연(추정)"],
                ],
                "bcsi-current"
            );
            values.get("delay").title = "플레이어의 라이브 끝 기준 추정값. 촬영부터 화면까지의 전체 지연 제외";
            const figure = document.createElement("figure");
            const legend = document.createElement("div");
            legend.className = "bcsi-legend";
            for (const [key, label] of [
                ["delay", "라이브 지연(추정) · 실선"],
                ["buffer", "재생 버퍼 · 점선"],
            ]) {
                const item = document.createElement("span");
                item.className = `bcsi-${key}`;
                item.textContent = label;
                legend.append(item);
            }
            const graph = svgElement("svg", {
                class: "bcsi-graph",
                viewBox: "0 0 300 120",
                role: "img",
                "aria-label": "최근 60초의 라이브 지연과 재생 버퍼",
                "aria-describedby": `${ID}-graph-description`,
            });
            const caption = document.createElement("figcaption");
            caption.id = `${ID}-graph-description`;
            values.set("graph-description", caption);
            figure.append(legend, graph, caption);
            const markerLegend = document.createElement("span");
            markerLegend.textContent = "세로 점선: 재생 방식 변경";
            legend.append(markerLegend);
            panel.append(figure);
            const observation = document.createElement("p");
            observation.className = "bcsi-observation";
            values.set("observation", observation);
            panel.append(observation);
            appendList([
                ["buffer", "남은 재생 버퍼"],
                ["stalls", "관측 끊김"],
                ["drops", "프레임 누락"],
                ["fps", "FPS"],
            ]);
        }
        appendList([
            ["quality", "현재 해상도"],
            ...(livePanel ? [["codec", "영상 코덱"]] : []),
            ["bitrate", livePanel ? "비트레이트 (API 설정값)" : "비트레이트"],
            ...(!livePanel
                ? [
                      ["buffer", "남은 재생 버퍼"],
                      ["fps", "FPS"],
                  ]
                : []),
            ["hardware", "하드웨어 가속"],
            ["state", "재생 상태"],
            ["speed", "재생 속도"],
        ]);
        if (livePanel) {
            values.get("codec").title =
                "현재 선택 트랙의 영상 코덱. 자동 화질 등 트랙 코덱 미확인 시 방송 제공 코덱 표시";
        }
        setValue("hardware", inspectGraphicsAcceleration());
        values.get("hardware").title = "WebGL 렌더러 기준. 현재 영상의 디코딩 방식과 다를 수 있음";
        player.append(panel);
        updateSettingsItem();
        startSampling();
        close.focus();
    }

    function unmount() {
        removeSettingsItem();
        closePanel();
        for (const type of MEDIA_EVENTS) video?.removeEventListener(type, onMediaEvent);
        video = player = null;
    }

    function onMediaEvent(event) {
        if (event.currentTarget !== video || !panel) return;
        if (!livePanel) {
            if (event.type === "emptied") closePanel();
            return;
        }
        if (event.type === "emptied") beginSourceTransition();
        collect(event.type);
    }

    function sync() {
        if (stopIfContextLost()) return;
        if (!enabled || suspended || !isPlaybackRoute()) {
            unmount();
            return;
        }
        const target = auxiliary
            ? CheeseSpanner.vodMultiview?.getAuxiliaries().find(({ index }) => index === auxiliaryIndex)
            : null;
        const nextVideo = auxiliary ? target?.video : getMainVideoElement();
        const nextPlayer = auxiliary ? target?.player : getPlayerRoot(nextVideo);
        const nextNo = target?.media.videoNo ?? null;
        if (!nextVideo || !nextPlayer?.contains(nextVideo)) {
            if (panel && livePanel && panelRoute === location.pathname) {
                if (video) {
                    for (const type of MEDIA_EVENTS) video.removeEventListener(type, onMediaEvent);
                    video = null;
                    beginSourceTransition();
                }
                removeSettingsItem();
                view = model.suspend(performance.now(), isAdvertisement() ? "ad" : "transition");
                render();
                return;
            }
            unmount();
            return;
        }
        if (video !== nextVideo || player !== nextPlayer || videoNo !== nextNo || (panel && !panel.isConnected)) {
            const changedVideo = video !== nextVideo;
            if (!(panel && livePanel && panelRoute === location.pathname)) unmount();
            else {
                removeSettingsItem();
                for (const type of MEDIA_EVENTS) video?.removeEventListener(type, onMediaEvent);
            }
            video = nextVideo;
            player = nextPlayer;
            videoNo = nextNo;
            for (const type of MEDIA_EVENTS) video.addEventListener(type, onMediaEvent);
            if (panel) {
                if (panel.parentElement !== player) player.append(panel);
                if (changedVideo) {
                    lastNativeIdentity = null;
                    lastSource = { video, src: video.currentSrc, token: null };
                    beginSourceTransition();
                }
            }
        }
        syncSettingsItem();
    }

    function routeChanged() {
        unmount();
        sync();
    }
    function visibilityChanged() {
        if (document.hidden) {
            stopSampling();
            if (model) view = model.suspend(performance.now());
        } else startSampling();
    }
    function pageHide() {
        suspended = true;
        stopRuntime();
    }
    function pageShow() {
        suspended = false;
        if (enabled) startRuntime();
    }

    function startRuntime() {
        if (observer || suspended || stopIfContextLost()) return;
        // Colors, radii, shadow and Pretendard come from shared/uiTheme.js (--bct-*), which follows CHZZK's root theme.
        CheeseSpanner.utils.ensureUiTheme?.();
        injectStyleOnce(
            `${ID}-style`,
            `
.pzp-ui-setting-home-item:where(#${ID}-settings-item){display:block;width:100%;border:0;background:transparent;text-align:start}
#${ID}{position:absolute;z-index:var(--bct-z-player-panel);inset-block-start:8px;inset-inline-end:8px;box-sizing:border-box;inline-size:400px;max-inline-size:calc(100% - 16px);max-block-size:calc(100% - 64px);overflow:auto;overscroll-behavior:contain;padding:0 16px 16px;border:1px solid var(--bct-border);border-radius:var(--bct-radius-lg);background:var(--bct-surface);color:var(--bct-text);font:13px/1.5 var(--bct-font);box-shadow:var(--bct-shadow);cursor:auto;user-select:text;--bcsi-delay:var(--bct-brand-text);--bcsi-buffer:var(--bct-text-muted)}
#${ID} header{position:sticky;inset-block-start:0;z-index:1;background:inherit;display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 -16px;padding:12px 16px;border-bottom:1px solid var(--bct-border-weaker)}#${ID} strong{font-size:15px;font-weight:700}
#${ID} header strong{margin-inline-end:auto}#${ID} [data-bcsi-copy-fallback]{margin-top:12px}#${ID} textarea{display:block;box-sizing:border-box;width:100%;padding:8px 10px;font:inherit;line-height:1.5;color:inherit;background:var(--bct-surface-weak);border:1px solid var(--bct-border-strong);border-radius:var(--bct-radius-sm);resize:vertical}#${ID} textarea:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:2px}
#${ID}-copy-help{margin:0 0 8px;overflow-wrap:anywhere}
#${ID} button{background:transparent;color:inherit;border:1px solid var(--bct-border-strong);border-radius:var(--bct-radius-md);min-height:32px;padding:4px 10px;font:inherit;cursor:pointer}
#${ID} .bcsi-close{display:inline-grid;place-items:center;flex:none;min-height:28px;height:28px;width:28px;padding:0;border:0;border-radius:var(--bct-radius-sm)}
#${ID} button:hover{background:var(--bct-hover)}
#${ID} button:focus-visible,#${ID}-settings-item:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:-2px}
#${ID} dl{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px 12px;margin:16px 0 0}#${ID} dt,#${ID} dd{margin:0;overflow-wrap:anywhere}#${ID} dd{text-align:end;font-variant-numeric:tabular-nums}
#${ID} .bcsi-current{margin-block-start:8px}#${ID} .bcsi-current dd{font-weight:700}
#${ID} figure{margin:16px 0 0}#${ID} .bcsi-legend{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px}
#${ID} .bcsi-legend span:before{content:"";display:inline-block;inline-size:18px;border-block-start:2px solid;vertical-align:middle;margin-inline-end:4px}
#${ID} .bcsi-delay{color:var(--bcsi-delay);stroke:var(--bcsi-delay)}#${ID} .bcsi-buffer{color:var(--bcsi-buffer);stroke:var(--bcsi-buffer);stroke-dasharray:5 4}
#${ID} .bcsi-legend .bcsi-buffer:before{border-block-start-style:dashed}
#${ID} .bcsi-graph{display:block;inline-size:100%;block-size:auto;overflow:visible;pointer-events:none;margin-block-start:8px}
#${ID} .bcsi-graph path{fill:none;stroke-width:2;vector-effect:non-scaling-stroke}#${ID} .bcsi-graph text{fill:currentColor;font-size:10px;font-variant-numeric:tabular-nums}
#${ID} .bcsi-axis,#${ID} .bcsi-mode-marker{stroke:currentColor;opacity:.35;stroke-width:1}#${ID} .bcsi-mode-marker{opacity:.75;stroke-dasharray:2 3}
#${ID} figcaption{font-size:12px;overflow-wrap:anywhere}#${ID} .bcsi-observation{margin:16px 0 0;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
`
        );
        removeRoute = startPageChangeDetection(routeChanged);
        document.addEventListener("visibilitychange", visibilityChanged);
        observer = createMutationObserverSync({
            feature: "스트림 정보",
            onBodyReady: sync,
            onMutations(mutations) {
                if (stopIfContextLost() || !isPlaybackRoute()) return;
                if (
                    (video && !video.isConnected) ||
                    (panel && !panel.isConnected) ||
                    (settingsItem && !settingsItem.isConnected) ||
                    playerMutations(mutations).some((mutation) =>
                        mutationMatchesSelector(mutation, "video, .pzp-pc, .pzp-pc__settings")
                    )
                )
                    sync();
            },
        });
        sync();
    }

    function stopRuntime() {
        observer?.disconnectAll();
        observer = null;
        removeRoute?.();
        removeRoute = null;
        document.removeEventListener("visibilitychange", visibilityChanged);
        unmount();
        document.getElementById(`${ID}-style`)?.remove();
    }

    bindFeatureOptions((options) => {
        if (stopIfContextLost()) return;
        enabled = options.streamInfoEnabled !== false && (!auxiliary || options.vodMultiviewEnabled === true);
        preferredQuality = options.autoQualityEnabled === true ? options.autoQualityPreferred : null;
        window.removeEventListener("pagehide", pageHide);
        window.removeEventListener("pageshow", pageShow);
        if (enabled) {
            window.addEventListener("pagehide", pageHide);
            window.addEventListener("pageshow", pageShow);
            startRuntime();
        } else stopRuntime();
    });
    const installed = new Set();
    function onAuxiliaryChange() {
        if (stopIfContextLost()) return;
        if (auxiliary) return sync();
        for (const { index } of CheeseSpanner.vodMultiview?.getAuxiliaries() || []) {
            if (installed.has(index)) continue;
            installed.add(index);
            install(index);
        }
    }
    document.addEventListener(AUXILIARY, onAuxiliaryChange);
})();
