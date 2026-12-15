(() => {
    "use strict";

    const MEDIA = "video.webplayer-internal-video";
    const HOST = "#player_layout.chzzk_player.type_vod";
    const SOURCE = /^vod3:\/\/2099:[\w-]+@([\w-]+)\?env=real(?:&[^#]*)?(?:#.*)?$/;
    const VERIFIED_VERSIONS = new Set(["1.16.3", "1.17.0", "1.17.4", "1.17.6"]);
    // Same five auxiliary positions as live multiview. Each core keeps its SDK heartbeat.
    const maxAuxiliary = 5;
    const slots = Array(maxAuxiliary).fill(undefined);

    const { readRewindSource } = window.CheeseSpannerVodRewind;

    function find(host, video) {
        return host?.matches(HOST) ? findOwnedPlayer(host, video) : null;
    }

    function findOwnedPlayer(host, video) {
        if (!host?.isConnected || !video?.matches(MEDIA) || !host.contains(video)) return null;
        const key = Object.getOwnPropertyNames(host).find((name) => name.startsWith("__reactFiber$"));
        const fiber = host[key];
        if (!fiber) return null;

        const matches = new Set();
        function consider(player) {
            const root = player?.shadowRoot;
            if (
                root instanceof Element &&
                root.parentElement === host &&
                root.querySelector(MEDIA) === video &&
                typeof player.querySelector === "function" &&
                typeof player.constructor?.upgrade === "function"
            )
                matches.add(player);
        }

        try {
            for (let owner = fiber, depth = 0; owner && depth < 10; owner = owner.return, depth++) {
                for (const candidate of [owner, owner.alternate]) {
                    for (
                        let hook = candidate?.memoizedState, index = 0;
                        hook && index < 48;
                        hook = hook.next, index++
                    ) {
                        consider(hook.memoizedState);
                        consider(hook.memoizedState?.current);
                    }
                }
            }
        } catch {
            return null;
        }
        return host[key] === fiber && matches.size === 1 ? matches.values().next().value : null;
    }

    // Native media events update the Vue mixer and also trigger the site's shared preference
    // writer. For temporary multiview edits only run the former, using the SDK's own view.
    document.addEventListener("cheese-spanner:multiview:refresh-volume-display", (event) => {
        const video = event.target;
        if (!(video instanceof HTMLVideoElement)) return;
        const host = video.closest(".chzzk_player.type_live, #player_layout.chzzk_player.type_vod");
        const view = findOwnedPlayer(host, video)?._view;
        if (typeof view?.notifyVideoStateChanged !== "function") return;
        view.notifyVideoStateChanged("setVolume", video.volume);
        view.notifyVideoStateChanged("setMuted", video.muted);
    });

    function mediaId(player, video) {
        if (!video.isConnected || player.shadowRoot?.querySelector(MEDIA) !== video) return null;
        const provider = player.srcObject;
        if (provider?.protocol === "live:") {
            const meta = provider.data?.meta;
            return provider.player === player._corePlayer && meta?.liveRewind === true ? meta.videoId : null;
        }
        return provider?.protocol === "vod3:" ? SOURCE.exec(player.src)?.[1] : null;
    }

    function ownsMedia(player, video, id) {
        return typeof id === "string" && mediaId(player, video) === id;
    }

    const recorderSources = new WeakMap();
    function recorderMediaId(player, video, vod) {
        const provider = player.srcObject;
        const core = player._corePlayer;
        const controller = core?.player?._mediaController;
        if (!provider || provider.player !== core || controller?._hls?.media !== video) return null;
        if (vod) {
            const id = mediaId(player, video);
            return provider.protocol === "vod3:" && provider.data?.["@nvod:videoId"] !== id ? null : id;
        }
        if (provider.protocol !== "live:") return null;
        const id = provider.data?.meta?.liveId;
        return typeof id === "string" && /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id)) ? id : null;
    }

    function observeRecorderSource(event) {
        const video = event.target;
        if (!event.isTrusted || !(video instanceof HTMLVideoElement)) return;
        if (event.type === "emptied" || event.type === "loadstart") recorderSources.delete(video);
        if (event.type === "emptied") return;
        const route = location.pathname;
        const vod = /^\/video\/[1-9]\d{0,14}\/?$/.test(route);
        if (!vod && !/^\/live\/[a-f0-9]{32}(?:\/simple)?\/?$/i.test(route)) return;
        const host = video.closest(vod ? HOST : ".chzzk_player.type_live");
        const player = findOwnedPlayer(host, video);
        const root = player?.shadowRoot;
        const provider = player?.srcObject;
        const core = player?._corePlayer;
        const controller = core?.player?._mediaController;
        const source = video.currentSrc;
        const stream = video.srcObject;
        if (
            !player ||
            !provider ||
            (!source && !stream) ||
            host.matches(".pip_mode, .miniplayer") ||
            root.matches(".pzp-pc--adbreak")
        )
            return;
        const id = recorderMediaId(player, video, vod);
        if (
            !/^[A-Za-z0-9_-]{1,128}$/.test(id || "") ||
            route !== location.pathname ||
            player !== findOwnedPlayer(host, video) ||
            root !== player.shadowRoot ||
            provider !== player.srcObject ||
            core !== player._corePlayer ||
            controller !== core?.player?._mediaController ||
            source !== video.currentSrc ||
            stream !== video.srcObject ||
            id !== recorderMediaId(player, video, vod)
        )
            return;
        if (event.type === "loadstart") {
            recorderSources.set(video, { route, player, root, provider, controller, source, stream, id, ready: false });
            return;
        }
        const snapshot = recorderSources.get(video);
        if (
            snapshot?.route !== route ||
            snapshot.player !== player ||
            snapshot.root !== root ||
            snapshot.provider !== provider ||
            snapshot.controller !== controller ||
            snapshot.source !== source ||
            snapshot.stream !== stream ||
            snapshot.id !== id
        )
            return;
        snapshot.ready = true;
    }

    const recorderFrameReader = "__cheeseSpannerRecorderOwnsFrame";
    if (!Object.hasOwn(window, recorderFrameReader)) {
        Object.defineProperty(window, recorderFrameReader, {
            value(video, route, player, provider, id, source) {
                const snapshot = recorderSources.get(video);
                return (
                    snapshot?.ready === true &&
                    snapshot.route === route &&
                    snapshot.player === player &&
                    snapshot.root === player.shadowRoot &&
                    snapshot.provider === provider &&
                    snapshot.controller === player._corePlayer?.player?._mediaController &&
                    snapshot.id === id &&
                    snapshot.source === source &&
                    snapshot.stream === video.srcObject
                );
            },
        });
        for (const type of ["emptied", "loadstart", "loadeddata"])
            document.addEventListener(type, observeRecorderSource, true);
    }

    function canAllocate(player) {
        return (
            VERIFIED_VERSIONS.has(player.constructor?.version) &&
            typeof player.constructor.upgrade === "function" &&
            typeof player._corePlayer?._loadSrcObject === "function"
        );
    }

    function acquire(main, index = 0) {
        if (!Number.isInteger(index) || index < 0 || index >= maxAuxiliary || !canAllocate(main)) return null;
        const existing = slots[index];
        if (existing !== undefined) return existing?.constructor === main.constructor ? existing : null;
        // The SDK registers each core with a shared heartbeat and offers no instance disposal.
        // Cap allocation even if construction only partially succeeds.
        slots[index] = null;
        const layout = document.createElement("pzp-pc-layout");
        layout.setAttribute("feature", "replay");
        // The default SDK layout uses the live clock. Give the owned player the native VOD controls.
        layout.innerHTML = `
            <div class="pzp-pc__bottom-buttons" slot="functions">
                <div class="pzp-pc__bottom-buttons-left">
                    <pzp-playback-switch class="pzp-pc__playback-switch"></pzp-playback-switch>
                    <div class="pzp-pc__volume-control">
                        <pzp-pc-volume-button class="pzp-pc__volume-button"></pzp-pc-volume-button>
                        <pzp-pc-volume-slider class="pzp-pc__volume-slider"></pzp-pc-volume-slider>
                    </div>
                    <pzp-pc-vod-time class="pzp-pc__vod-time"></pzp-pc-vod-time>
                </div>
                <div class="pzp-pc__bottom-buttons-right">
                    <pzp-pc-pip-button class="pzp-pc__pip-button" slot="pip-button"></pzp-pc-pip-button>
                    <pzp-pc-setting-button class="pzp-pc__setting-button"></pzp-pc-setting-button>
                    <pzp-pc-fullscreen-button class="pzp-pc__fullscreen-button"></pzp-pc-fullscreen-button>
                </div>
            </div>
            <pzp-pc-settings slot="settings" class="pzp-pc__settings">
                <pzp-pc-setting-intro-quality></pzp-pc-setting-intro-quality>
                <pzp-pc-setting-intro-playbackrate></pzp-pc-setting-intro-playbackrate>
                <pzp-pc-setting-intro-subtitle></pzp-pc-setting-intro-subtitle>
            </pzp-pc-settings>
        `;
        const player = main.constructor.upgrade(layout);
        const root = player.shadowRoot;
        const media = root?.querySelector(MEDIA);
        if (!media || typeof player.play !== "function" || typeof player.pause !== "function") return null;

        root.tabIndex = 0;
        root.dataset.bcmvVideo = "1";
        root.setAttribute("aria-label", "보조 다시보기 플레이어");
        player.autoplay = false;
        const slot = { constructor: main.constructor, player, root, media, idle: Promise.resolve(true), load: null };
        slots[index] = slot;
        return slot;
    }

    function assign(slot, info, source) {
        const { player, media } = slot;
        player.muted = true;
        media.muted = true;
        player.volume = 1;
        const core = player._corePlayer;
        const load = core._loadSrcObject;
        let preparingRewind = info.rewind;
        // Observe the exact load promise on this owned core. The SDK clears its pending pointer
        // before an aborted provider's load callback settles.
        core._loadSrcObject = function (...args) {
            if (preparingRewind) throw new Error("The rewind source is not ready to load");
            const pending = load.apply(this, args);
            slot.load = pending;
            const clearPending = () => {
                if (slot.load === pending) slot.load = null;
            };
            Promise.resolve(pending).then(clearPending, clearPending);
            return pending;
        };
        try {
            if (info.rewind) {
                // Use the SDK's live provider factory without loading the live broadcast.
                player.preload = "none";
                player.src = `live://${source.meta.liveId}?devt=HTML5_PC&country-code=kr&p2p-disabled=true&env=real`;
                const provider = player.srcObject;
                if (
                    provider?.protocol !== "live:" ||
                    provider.player !== core ||
                    typeof provider._injectPlaybackResponse !== "function"
                )
                    throw new Error("The native rewind provider is unavailable");
                provider._injectPlaybackResponse(source, {
                    devt: "HTML5_PC",
                    serviceId: 2099,
                    countryCode: "kr",
                    startLevel: 720,
                    maxLevel: 1080,
                    p2pConfigServer: "real",
                    p2pDisabled: true,
                    audioSyncFixer: true,
                    disableAudioTrack: false,
                });
                preparingRewind = false;
                player.preload = "auto";
            } else {
                const { key, aes } = source;
                player.preload = "auto";
                player.src = `vod3://2099:${key}@${info.id}?env=real${aes ? "" : "&st=13"}#start-level=720&max-level=1080`;
            }
        } finally {
            delete core._loadSrcObject;
        }
    }

    function release(slot, play) {
        if (!slot || !slots.includes(slot)) return;
        const { player, root, media, load } = slot;
        const core = player._corePlayer;
        let closedSource = player.srcObject;
        if (closedSource?.player !== core || !["vod3:", "live:"].includes(closedSource.protocol)) closedSource = null;
        slot.load = null;
        slot.idle = new Promise((resolve) => {
            let settled = false;
            function isEmpty() {
                return (
                    player.src === "" &&
                    player.srcObject == null &&
                    media.paused &&
                    !media.srcObject &&
                    !media.hasAttribute("src") &&
                    media.readyState === 0 &&
                    media.buffered.length === 0
                );
            }
            const preventLatePlay = (event) => event.preventDefault();
            const finish = (ready) => {
                closedSource = null;
                clearTimeout(deadline);
                media.removeEventListener("emptied", check);
                if (play) core.removeEventListener("play", preventLatePlay);
                resolve(ready);
            };
            function check() {
                if (!settled || !isEmpty()) return;
                // PZP updates this cache on loadstart. Clearing src emits no loadstart for the empty source.
                const lastSource = Object.getOwnPropertyDescriptor(player, "_lastSrcObj");
                if (closedSource && lastSource?.writable && lastSource.value === closedSource)
                    player._lastSrcObj = null;
                finish(true);
            }
            function clearSource() {
                try {
                    player.pause();
                    player.preload = "none";
                } finally {
                    try {
                        player.src = "";
                    } finally {
                        media.pause();
                        if (media.srcObject) media.srcObject = null;
                        media.removeAttribute("src");
                        media.load();
                    }
                }
            }
            const deadline = setTimeout(() => finish(false), 15000);
            // Chrome can clear the media on the subsequent emptied event, after the SDK load has settled.
            media.addEventListener("emptied", check);
            try {
                // A pending play can finish warming up after pause() and try to play the empty source.
                if (play) core.addEventListener("play", preventLatePlay);
                media.muted = true;
                try {
                    if (document.pictureInPictureElement === media) document.exitPictureInPicture().catch(() => {});
                } finally {
                    clearSource();
                }
            } catch {
                finish(false);
                return;
            } finally {
                root.remove();
            }
            // The site can replace window.Promise with a version without allSettled.
            const completions = [load, play].map((pending) => Promise.resolve(pending).catch(() => {}));
            Promise.all(completions)
                .then(() => {
                    // Track setup can subscribe to the core after the source was cleared. Abort those
                    // subscriptions, then reset the native abort state before reusing the slot.
                    if (load && closedSource && player.srcObject == null && typeof core._handleAbort === "function") {
                        try {
                            // The rewind provider can finish wiring its playback monitoring after close.
                            if (closedSource.protocol === "live:") closedSource.close();
                            core._handleAbort();
                        } finally {
                            clearSource();
                        }
                    } else if (!player.paused || !isEmpty()) clearSource();
                    settled = true;
                    check();
                })
                .catch(() => finish(false));
        });
    }

    const isAttached = (slot) => slot?.root.isConnected && slot.root.dataset.bcvmVideoNo;

    function auxiliaryAt(target) {
        if (!(target instanceof Element)) return null;
        return slots.find((slot) => isAttached(slot) && slot.root.contains(target));
    }

    window.CheeseSpannerVodNative = Object.freeze({
        find,
        mediaId,
        ownsMedia,
        canAllocate,
        acquire,
        readRewindSource,
        assign,
        release,
        auxiliaryAt,
        getAuxiliaries: () => slots.filter(isAttached),
        maxAuxiliary,
    });
})();
