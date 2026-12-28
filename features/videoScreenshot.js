/** Save the main player's decoded frame from a trusted press in the isolated world. */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    if (root.videoScreenshot) return;
    const u = root.utils;
    const ID = "cheese-spanner-video-screenshot";
    const CONTROLS = ".pzp-pc__bottom-buttons-right";
    const LABEL = "화면 캡처";
    const ACTION_LABELS = { file: "PNG 파일 저장", clipboard: "클립보드 복사", both: "PNG 파일 저장 및 복사" };
    const ICON =
        '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true" focusable="false" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h3l2-3h6l2 3h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z"/><circle cx="12" cy="13" r="3.6"/></svg>';
    let options = {};
    let ready = false;
    let hidden = false;
    let observer = null;
    let stopRoutes = null;
    let binding = null;
    let activeCapture = null;
    let status = null;
    let statusTimer = 0;
    const MEDIA = "video.webplayer-internal-video";
    const MEDIA_EVENTS = ["loadstart", "emptied", "loadeddata"];
    const MAX_SOURCE_URLS = 32;
    const urlRoutes = new Map();
    const streamRoutes = new WeakMap();
    const acceptMediaRoute = u.createMediaRouteGuard();
    const initialRoute = routeKey(location.pathname);
    let loads = new WeakMap();
    const schedule = u.createThrottledDomSync(sync, 120, "화면 캡처");
    const candidateClasses = [
        "chzzk_player",
        "type_live",
        "type_vod",
        "miniplayer",
        "pip_mode",
        "pzp-pc",
        "pzp-pc__bottom-buttons-right",
        "webplayer-internal-video",
        "bcfp-player",
    ];
    const eligibility = new MutationObserver((records) => {
        const changed = records.some(({ target, attributeName, oldValue }) => {
            if (attributeName !== "class") return oldValue !== target.getAttribute(attributeName);
            const before = (oldValue || "").split(/\s+/);
            return candidateClasses.some((token) => before.includes(token) !== target.classList.contains(token));
        });
        if (changed) schedule();
    });

    function watchEligibility(key) {
        eligibility.disconnect();
        if (!key) return;
        // Watch the native player subtree, but only the ancestor path outside it. A retained
        // video can lose both container classes before it becomes the main player again.
        const hosts = ".chzzk_player, #player_layout, #live_player_layout";
        const attributes = {
            attributeFilter: [
                "class",
                "id",
                "data-role",
                "data-bcfp-player-mount",
                "data-bcfp-tooltip",
                "data-bcmv-video",
            ],
            attributeOldValue: true,
        };
        const watched = new Set();
        for (const candidate of document.querySelectorAll(`${hosts}, .pzp-pc, video`)) {
            const host = candidate.matches(hosts);
            if (!host && candidate.closest(hosts)) continue;
            if (
                candidate instanceof HTMLVideoElement &&
                !candidate.matches(MEDIA) &&
                candidate !== binding?.video &&
                !loads.has(candidate)
            )
                continue;
            for (
                let node = candidate;
                node && node !== document.body && !watched.has(node);
                node = node.parentElement
            ) {
                eligibility.observe(node, host && node === candidate ? { ...attributes, subtree: true } : attributes);
                watched.add(node);
            }
        }
    }

    function clearStatus() {
        clearTimeout(statusTimer);
        status?.remove();
        status = null;
    }

    function report(text) {
        clearStatus();
        if (!binding) return;
        status = document.createElement("div");
        status.id = ID + "-status";
        status.setAttribute("role", "status");
        status.textContent = text;
        binding.player.append(status);
        statusTimer = setTimeout(clearStatus, 4500);
    }

    function cancel() {
        activeCapture?.controller.abort();
        activeCapture = null;
    }

    function hasVodFrameFor(capture, key) {
        return Boolean(capture?.vodKey && capture.vodKey === key);
    }

    function cancelForReload(target) {
        const capture = activeCapture;
        if (!capture || capture.controller.signal.aborted) return;
        if (capture.pendingAction && hasVodFrameFor(capture, routeKey(location.pathname))) return;
        capture.controller.abort();
        if (capture.pendingAction && isCurrent(target))
            report(
                `영상이 다시 로드되어 ${ACTION_LABELS[capture.pendingAction]}에 실패했습니다. 재생 후 카메라 버튼을 다시 눌러 주세요.`
            );
    }

    function routeKey(path) {
        if (/^\/live\/[^/]+(?:\/simple)?\/?$/.test(path)) {
            const id = u.getLiveChannelIdFromPath(path);
            return id && "live/" + id;
        }
        const id = /^\/video\/[1-9]\d*\/?$/.test(path) && u.getVodVideoNoFromPath(path);
        return id && "video/" + id;
    }

    function nativeVideo(key) {
        if (!key) return null;
        const selector = key.startsWith("live/") ? ".chzzk_player.type_live" : "#player_layout.chzzk_player.type_vod";
        const hosts = document.querySelectorAll(selector);
        if (hosts.length !== 1 || hosts[0].matches(".pip_mode, .miniplayer")) return null;
        const players = hosts[0].querySelectorAll(":scope > .pzp-pc");
        if (players.length !== 1) return null;
        const videos = Array.from(players[0].querySelectorAll(MEDIA)).filter(
            (v) =>
                v.closest(".pzp-pc") === players[0] &&
                !v.closest(u.NATIVE_AD_MEDIA_SELECTOR) &&
                !u.isExtensionPreviewVideo(v)
        );
        return videos.length === 1 ? videos[0] : null;
    }

    function controlsFor(player) {
        const bars = Array.from(player.querySelectorAll(CONTROLS)).filter((bar) => bar.closest(".pzp-pc") === player);
        return bars.length === 1 ? bars[0] : null;
    }

    function claimSourceForRoute(video, key) {
        const stream = video.srcObject;
        const routes = stream ? streamRoutes : urlRoutes;
        const source = stream || video.currentSrc;
        if (routes.has(source)) return routes.get(source) === key;
        // Never evict an earlier owner: its URL can reappear on a different broadcast's replacement video.
        if (!stream && urlRoutes.size >= MAX_SOURCE_URLS) return false;
        routes.set(source, key);
        return true;
    }

    function markUnobservedSource(video) {
        if (
            !video ||
            loads.has(video) ||
            video.readyState < 2 ||
            !video.videoWidth ||
            !video.videoHeight ||
            (!video.currentSrc && !video.srcObject)
        )
            return;
        // Replaying a source first seen after activation does not establish which broadcast supplied it.
        claimSourceForRoute(video, null);
    }

    // A connected, drawable video can still be the previous broadcast. Observe a native
    // load and its first decoded frame under the same route and player rather than adopting it on click.
    function onMedia(event) {
        const video = event.target;
        if (!event.isTrusted || !(video instanceof HTMLVideoElement)) return;
        if (hidden || !options.videoScreenshotEnabled || !video.matches(MEDIA)) {
            loads.delete(video);
            if (suspendedFrame?.video === video) suspendedFrame = null;
            return;
        }
        const load = loads.get(video);
        if (event.type === "loadeddata" && (!load || load.ready)) return;
        loads.delete(video);
        if (event.type !== "loadeddata" && binding?.video === video) cancelForReload(binding);
        if (event.type === "emptied") return;
        const key = routeKey(location.pathname);
        if (nativeVideo(key) !== video) return;
        const player = video.closest(".pzp-pc");
        const src = video.currentSrc;
        const stream = video.srcObject;
        if (event.type === "loadstart") {
            acceptMediaRoute(video, player, key);
            loads.set(video, { key, player, host: player.parentElement, src, stream, ready: false });
            return;
        }
        if (
            load.key !== key ||
            load.player !== player ||
            load.host !== player.parentElement ||
            (load.src && load.src !== src) ||
            (load.stream && load.stream !== stream)
        )
            return;
        if ((!src && !stream) || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        const sourceOwner = stream ? streamRoutes.get(stream) : urlRoutes.get(src);
        if (sourceOwner !== undefined && sourceOwner !== key) return;
        if (!acceptMediaRoute(video, player, key, sourceOwner === key)) {
            claimSourceForRoute(video, null);
            return;
        }
        if (!claimSourceForRoute(video, key)) return;
        loads.set(video, { ...load, src, stream, ready: true });
        if (binding?.video !== video && observer) schedule();
    }

    function hasOwnedFrame(target) {
        const load = loads.get(target.video);
        return (
            load?.ready &&
            load.key === target.key &&
            load.player === target.player &&
            load.host === target.player.parentElement &&
            load.src === target.video.currentSrc &&
            load.stream === target.video.srcObject
        );
    }

    function unmount(nextKey = null) {
        // The player controls may be rebuilt while a captured VOD frame is being saved.
        if (!hasVodFrameFor(activeCapture, nextKey)) cancel();
        clearStatus();
        if (!binding) return;
        binding.button.removeEventListener("click", onClick);
        binding.button.remove();
        binding = null;
    }

    function sync() {
        const path = location.pathname;
        const key = routeKey(path);
        watchEligibility(key);
        const video = nativeVideo(key);
        markUnobservedSource(video);
        const player = video?.closest(".pzp-pc");
        const controls = player && controlsFor(player);
        if (
            controls &&
            binding?.video === video &&
            binding.player === player &&
            binding.path === path &&
            binding.button.parentElement === controls
        )
            return;
        unmount(key);
        if (!controls) return;
        u.removeClonedPlayerControls(controls, ID);
        const button = document.createElement("button");
        button.id = ID;
        button.type = "button";
        button.className = "pzp-button";
        button.setAttribute("aria-label", LABEL);
        button.innerHTML = ICON;
        u.syncPlayerButtonTooltip(button, LABEL);
        binding = { path, key, id: key.slice(key.indexOf("/") + 1), video, player, button };
        button.addEventListener("click", onClick);
        const recorder = controls.querySelector(":scope > #cheese-spanner-video-recorder-toggle");
        if (recorder) recorder.after(button);
        else controls.prepend(button);
    }

    function isCurrent(target) {
        return (
            binding === target &&
            target.path === location.pathname &&
            target.video === nativeVideo(target.key) &&
            target.player === target.video.closest(".pzp-pc") &&
            target.button.parentElement === controlsFor(target.player) &&
            target.button.isConnected
        );
    }

    function framePng(video) {
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("canvas-unavailable");
        ctx.drawImage(video, 0, 0);
        // Some protected sources produce an empty or black frame without throwing. Read in strips
        // so checking a blank high-resolution frame does not allocate a second full-frame buffer.
        let hasColor = false;
        for (let y = 0; !hasColor && y < canvas.height; y += 128) {
            const { data } = ctx.getImageData(0, y, canvas.width, Math.min(128, canvas.height - y));
            for (let i = 0; i < data.length; i += 4) {
                if (data[i + 3] && (data[i] || data[i + 1] || data[i + 2])) {
                    hasColor = true;
                    break;
                }
            }
        }
        if (!hasColor) throw new Error("blank-frame");
        return new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (blob?.size && blob.type === "image/png") resolve(blob);
                else reject(new Error("encode-failed"));
            }, "image/png");
        });
    }

    async function copyFrame(frame) {
        try {
            // Submit the write in the original click's activation, while native PNG encoding finishes.
            await navigator.clipboard.write([new ClipboardItem({ "image/png": frame })]);
            return true;
        } catch (_) {
            return false;
        }
    }

    function download(blob, name) {
        const link = document.createElement("a");
        const url = URL.createObjectURL(blob);
        try {
            link.href = url;
            link.download = name;
            link.click();
        } finally {
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    }

    async function onClick(event) {
        if (!event.isTrusted || event.currentTarget !== binding?.button) return;
        event.stopPropagation();
        const target = binding;
        if (!isCurrent(target)) {
            sync();
            return;
        }
        const { video, path, id } = target;
        // A reload permits a retry even if the browser still owes the earlier clipboard result.
        if (activeCapture?.controller.signal.aborted) activeCapture = null;
        if (activeCapture) return;
        if (
            u.isLiveAdBreakActive() ||
            target.player.matches(".pzp-pc--adbreak") ||
            target.player.querySelector(".pzp-pc--adbreak")
        )
            return report("광고 재생 중에는 캡처할 수 없습니다.");
        if (video.mediaKeys) return report("보호된 영상은 캡처할 수 없습니다.");
        if (video.readyState < 2 || !video.videoWidth || !video.videoHeight)
            return report("영상이 준비되면 다시 눌러 주세요.");
        if (!hasOwnedFrame(target)) {
            if (
                !video.srcObject &&
                video.currentSrc &&
                urlRoutes.size >= MAX_SOURCE_URLS &&
                !urlRoutes.has(video.currentSrc)
            )
                return report(
                    "이 탭에서 확인할 수 있는 영상 주소 한도에 도달했습니다. 방송 페이지를 새로고침해 주세요."
                );
            return report(
                "이 방송의 영상이 새로 로드되면 캡처할 수 있습니다. 이미 재생 중이면 페이지를 새로고침해 주세요."
            );
        }
        const action = options.videoScreenshotAction;
        const capture = { controller: new AbortController(), pendingAction: action, vodKey: null };
        activeCapture = capture;
        const current = () => {
            if (capture.controller.signal.aborted) return false;
            if (capture.vodKey) return hasVodFrameFor(capture, routeKey(location.pathname));
            if (!isCurrent(target)) return false;
            if (hasOwnedFrame(target)) return true;
            cancelForReload(target);
            return false;
        };
        const canReport = () => activeCapture === capture && binding?.key === target.key && isCurrent(binding);
        const time = Date.now();
        try {
            const encoding = framePng(video);
            // drawImage has already copied the verified frame. A VOD can change source while this canvas encodes.
            if (target.key.startsWith("video/")) capture.vodKey = target.key;
            const frame = encoding.then((blob) => {
                if (!current()) throw new Error("source-changed");
                // Clipboard delivery now has the verified PNG. The file may still be waiting for its name.
                capture.pendingAction = action === "clipboard" ? null : "file";
                return blob;
            });
            const copying = action === "file" ? null : copyFrame(frame);
            const blob = await frame;
            let fileStatus = "";
            if (action !== "clipboard") {
                if (!current()) return;
                const label = await u.getMediaFileNameLabel({
                    live: u.isLiveRoute(path),
                    id,
                    signal: capture.controller.signal,
                    credentials: "omit",
                });
                if (!current()) return;
                const clock = u.formatKstTime(time, { seconds: true }).replaceAll(":", "-");
                try {
                    download(blob, `${u.getKstDateKey(time)} ${label} (${clock}).png`);
                    fileStatus = "PNG 다운로드 요청";
                } catch (_) {
                    fileStatus = "PNG 다운로드 실패";
                }
                capture.pendingAction = null;
            }
            const copyStatus = copying
                ? (await copying)
                    ? "클립보드에 복사했습니다."
                    : "클립보드 복사가 차단됐습니다."
                : "";
            if (canReport()) report([fileStatus, copyStatus].filter(Boolean).join(" · "));
        } catch (error) {
            if (!current() || !canReport()) return;
            if (error.name === "SecurityError") report("영상의 보안 정책으로 캡처할 수 없습니다.");
            else if (error.message === "blank-frame")
                report("검은색 또는 투명한 프레임입니다. 다른 장면에서 다시 눌러 주세요.");
            else report("현재 프레임을 PNG로 만들 수 없습니다.");
        } finally {
            if (activeCapture === capture) activeCapture = null;
        }
    }

    function update() {
        const enabled = !hidden && options.videoScreenshotEnabled;
        if (enabled && !observer) {
            const video = nativeVideo(routeKey(location.pathname));
            if (video && !loads.has(video) && video.readyState >= 2 && initialRoute) {
                // First activation after navigation can expose the initial route's retained player.
                acceptMediaRoute(video, video.closest(".pzp-pc"), initialRoute);
            }
            markUnobservedSource(video);
        }
        if (ready && enabled) {
            if (observer) return;
            u.ensureUiTheme?.();
            u.injectStyleOnce(
                ID + "-style",
                `
#${ID} { position:relative; display:inline-flex; align-items:center; justify-content:center; width:36px; height:36px; padding:6px; border:0; border-radius:50%; background:transparent; color:inherit; cursor:pointer; flex-shrink:0; }
#${ID}:hover { background:color-mix(in srgb,var(--bct-viewer-fg) 20%,transparent); }
#${ID}:focus-visible { outline:2px solid var(--bct-focus-ring); outline-offset:2px; }
.pzp-pc:not(.pzp-pc--controls) #${ID}:not(:focus-visible) { opacity:0; pointer-events:none; }
.pzp-pc:has(> #${ID}-status) #${ID} > .cheese-spanner-player-tooltip { visibility:hidden; }
#${ID}-status { position:absolute; right:16px; bottom:64px; z-index:51; box-sizing:border-box; max-width:calc(100% - 32px); overflow-wrap:anywhere; padding:6px 10px; border-radius:var(--bct-radius-md); background:rgba(0,0,0,.8); color:#fff; font:12px/1.5 var(--bct-font); pointer-events:none; }
`
            );
            observer = u.createMutationObserverSync({
                feature: "화면 캡처",
                target: () => document.body,
                options: { subtree: true, childList: true },
                shouldSchedule: (rows) =>
                    (binding && !binding.button.isConnected) ||
                    rows.some((r) => u.mutationMatchesSelector(r, `video, .chzzk_player, .pzp-pc, ${CONTROLS}`)),
                schedule,
            });
            stopRoutes = u.startPageChangeDetection(sync);
            sync();
        } else if (observer) {
            observer.disconnectAll();
            eligibility.disconnect();
            observer = null;
            stopRoutes();
            stopRoutes = null;
            schedule.cancel();
            unmount();
            document.getElementById(ID + "-style")?.remove();
        }
    }

    root.videoScreenshot = {};
    let suspendedFrame = null;
    window.addEventListener("pagehide", (event) => {
        suspendedFrame =
            event.persisted && binding && hasOwnedFrame(binding)
                ? { video: binding.video, load: loads.get(binding.video) }
                : null;
        loads = new WeakMap();
        hidden = true;
        update();
    });
    window.addEventListener("pageshow", (event) => {
        if (event.persisted && options.videoScreenshotEnabled && suspendedFrame) {
            const { video, load } = suspendedFrame;
            if (
                load.key === routeKey(location.pathname) &&
                nativeVideo(load.key) === video &&
                video.closest(".pzp-pc") === load.player &&
                load.player.parentElement === load.host &&
                video.currentSrc === load.src &&
                video.srcObject === load.stream
            )
                loads.set(video, load);
        }
        suspendedFrame = null;
        hidden = false;
        update();
    });
    u.bindFeatureOptions((next) => {
        if (next.videoScreenshotEnabled && !options.videoScreenshotEnabled) {
            // Keep watching once enabled so a load while the option is off invalidates an earlier frame.
            for (const type of MEDIA_EVENTS) document.addEventListener(type, onMedia, true);
        }
        options = next;
        if (!options.videoScreenshotEnabled) suspendedFrame = null;
        update();
    });
    u.onReady(() => {
        ready = true;
        update();
    });
})();
