/**
 * MAIN-world entry for volumeControls.js. Chromium de-duplicates script paths across worlds.
 * Keep the implementation identical to volumeControls.js; the packaging regression test checks it.
 */
(() => {
    const EXTENSION_PREVIEW_VIDEO_SELECTOR =
        "[data-bcfp-player-mount], .bcfp-player, [data-bcfp-tooltip], [data-bcmv-video]";
    // 2026-11-05 public bundle: same literal as content.js (release-safety checks it). Ad videos and the live pre/mid-roll
    // content-video placeholders are never the main video whose volume the wheel or tooltip follows.
    const NATIVE_AD_MEDIA_SELECTOR =
        '[data-role="imaAdContainerEl"], [data-role="gvAdContainerEl"], #preAdPlayerWrapper, #midAdPlayerWrapper';
    // Skip controls copy native button classes for appearance, including volume classes.
    // Their identity takes precedence over those copied classes in both execution worlds.
    const NON_VOLUME_CONTROL_SELECTOR =
        "#cheese-spanner-skip-pill, #cheese-spanner-live-fast-forward, #cheese-spanner-audio-compressor-control, #cheese-spanner-audio-compressor, [data-cheese-spanner-audio-compressor-control]";
    const VOLUME_CONTROL_SELECTOR = [
        "[class*='pzp'][class*='volume']",
        ".pzp-pc__volume",
        ".pzp-pc__volume-control",
        ".pzp-pc__volume-button",
        ".pzp-pc__volume-slider",
        ".pzp-pc-volume",
        ".pzp-pc-volume-control",
        ".pzp-pc-volume-button",
        ".pzp-pc-volume-slider",
    ].join(", ");
    const VOLUME_BUTTON_SELECTOR = ["button", "[role='button']", "input[type='range']", "[role='slider']"].join(", ");
    const PLAYER_ROOT_SELECTOR = [
        ".pzp-pc",
        "[class*='pzp-pc']",
        "[class*='player']",
        "[id*='player']",
        "[class*='video_player']",
    ].join(", ");
    const PLAYBACK_ROUTE_RE = /^\/(?:live|video)(?:\/|$)/;
    const VOLUME_TERMS = ["volume", "mute", "muted", "speaker", "\uBCFC\uB968", "\uC74C\uB7C9", "\uC74C\uC18C\uAC70"];
    const DESCRIPTOR_ATTRS = [
        "id",
        "class",
        "aria-label",
        "label",
        "tooltip",
        "title",
        "data-testid",
        "data-test-id",
        "data-role",
    ];

    function compact(value) {
        return String(value || "")
            .toLowerCase()
            .replace(/\s+/g, "");
    }

    function isPlaybackRoute() {
        return PLAYBACK_ROUTE_RE.test(location.pathname);
    }

    function isVisible(el) {
        if (!(el instanceof HTMLElement)) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
    }

    function getElementDescriptor(el) {
        if (!(el instanceof Element)) return "";

        const parts = [];
        for (const attr of DESCRIPTOR_ATTRS) {
            parts.push(el.getAttribute(attr));
        }
        return compact(parts.filter(Boolean).join(" "));
    }

    function hasVolumeTerm(el) {
        const descriptor = getElementDescriptor(el);
        return VOLUME_TERMS.some((term) => descriptor.includes(compact(term)));
    }

    function getEventElements(event) {
        if (typeof event?.composedPath === "function") {
            return event.composedPath().filter((node) => node instanceof Element);
        }

        const elements = [];
        let node = event?.target;
        while (node instanceof Element) {
            elements.push(node);
            node = node.parentElement;
        }
        return elements;
    }

    function getVisibleVolumeElement(el) {
        if (!(el instanceof Element)) return null;

        const selectorMatch = el.closest?.(VOLUME_CONTROL_SELECTOR);
        if (selectorMatch instanceof HTMLElement && isVisible(selectorMatch)) return selectorMatch;

        const buttonMatch = el.closest?.(VOLUME_BUTTON_SELECTOR);
        if (buttonMatch instanceof HTMLElement && isVisible(buttonMatch) && hasVolumeTerm(buttonMatch)) {
            return buttonMatch;
        }

        // Player state classes such as pzp-pc--muted do not identify a volume control.
        // Descriptor matching is limited to the interactive controls above.
        return null;
    }

    function rectsOverlap(a, b, margin = 0) {
        return (
            a.left <= b.right + margin &&
            a.right >= b.left - margin &&
            a.top <= b.bottom + margin &&
            a.bottom >= b.top - margin
        );
    }

    function isVolumeControlInPlaybackContext(control, video) {
        if (!(control instanceof HTMLElement) || !(video instanceof HTMLVideoElement)) return false;

        const videoRoot = video.closest?.(PLAYER_ROOT_SELECTOR);
        if (videoRoot instanceof Element && videoRoot.contains(control)) return true;

        const controlRoot = control.closest?.(PLAYER_ROOT_SELECTOR);
        if (controlRoot instanceof Element && controlRoot.contains(video)) return true;

        const controlRect = control.getBoundingClientRect();
        const videoRect = video.getBoundingClientRect();
        if (controlRect.width <= 0 || controlRect.height <= 0 || videoRect.width <= 0 || videoRect.height <= 0) {
            return false;
        }

        return rectsOverlap(controlRect, videoRect, 12);
    }

    function getVolumeControlCandidates(event, auxiliaryRoot) {
        if (elementOrHostMatches(event?.target, NON_VOLUME_CONTROL_SELECTOR)) return [];
        if (
            !auxiliaryRoot?.contains(event?.target) &&
            elementOrHostMatches(
                event?.target,
                "[data-bcfp-player-mount], [data-bcfp-tooltip], .bcfp-player, .bcmv-cell, [data-bcmv-video]"
            )
        )
            return [];
        const controls = [];
        const seen = new Set();
        for (const el of getEventElements(event)) {
            const control = getVisibleVolumeElement(el);
            if (!control || seen.has(control)) continue;
            seen.add(control);
            controls.push(control);
        }

        return controls;
    }

    function getVolumeControlForVideo(controls, video) {
        for (const control of controls || []) {
            if (isVolumeControlInPlaybackContext(control, video)) return control;
        }
        return null;
    }

    function pickLargestVisible(nodes) {
        let best = null;
        let bestArea = -1;
        for (const el of nodes || []) {
            if (!isVisible(el)) continue;
            const rect = el.getBoundingClientRect();
            const area = Math.max(0, rect.width) * Math.max(0, rect.height);
            if (area > bestArea) {
                best = el;
                bestArea = area;
            }
        }
        return best || null;
    }

    function elementOrHostMatches(node, selector) {
        let current = node;
        while (current) {
            if (current instanceof Element && current.matches(selector)) return true;

            if (current.parentElement) {
                current = current.parentElement;
                continue;
            }

            const rootNode = current.getRootNode?.();
            if (
                typeof ShadowRoot !== "undefined" &&
                rootNode instanceof ShadowRoot &&
                rootNode.host &&
                rootNode.host !== current
            ) {
                current = rootNode.host;
                continue;
            }

            break;
        }
        return false;
    }

    function isExtensionPreviewVideo(video) {
        return video instanceof HTMLVideoElement && elementOrHostMatches(video, EXTENSION_PREVIEW_VIDEO_SELECTOR);
    }

    function getMainVideoElement() {
        const videos = Array.from(document.querySelectorAll("video")).filter(
            (video) => !isExtensionPreviewVideo(video) && !elementOrHostMatches(video, NATIVE_AD_MEDIA_SELECTOR)
        );
        return pickLargestVisible(videos) || videos[0] || null;
    }

    // Copy of content.js isNativeAdBreakActive (2026-11-05 public bundle): the live pre-roll wrapper is mounted, the
    // mid-roll wrapper is shown, or the main VOD pzp root carries pzp-pc--adbreak. The wheel then stays native.
    function isNativeAdBreakActive() {
        if (document.getElementById("preAdPlayerWrapper")) return true;
        const mid = document.getElementById("midAdPlayerWrapper");
        if (mid instanceof HTMLElement && getComputedStyle(mid).display !== "none") return true;
        const root = getMainVideoElement()?.closest(".pzp-pc");
        return Boolean(root && (root.matches(".pzp-pc--adbreak") || root.querySelector(".pzp-pc--adbreak")));
    }

    // Only one world owns a gesture. The isolated world also knows the level above 100%.
    let volumeApplyToken = 0;

    function cancelVolumeWheel() {
        volumeApplyToken++;
    }

    function commitVideoVolume(video, ratio) {
        if (ratio <= 0) {
            video.volume = 0;
            video.muted = true;
            return;
        }
        if (video.muted) video.muted = false;
        video.volume = ratio;
        if (video.muted) video.muted = false;
    }

    function scheduleVolumeCommit(video, ratio, token) {
        const path = location.pathname;
        const apply = () => {
            if (token !== volumeApplyToken || location.pathname !== path || !video.isConnected) return;
            commitVideoVolume(video, ratio);
        };
        queueMicrotask(apply);
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(apply);
        setTimeout(apply, 0);
    }

    function applyVolumeWheel(event, step, auxiliary, boost) {
        if (event.ctrlKey || !Number.isFinite(event.deltaY) || !event.deltaY) return;
        const controls = getVolumeControlCandidates(event, auxiliary?.root);
        if (!controls.length) return;
        const video = auxiliary?.media || getMainVideoElement();
        if (!(video instanceof HTMLVideoElement) || !getVolumeControlForVideo(controls, video)) return;
        if (auxiliary ? auxiliary.root.classList.contains("pzp-pc--adbreak") : isNativeAdBreakActive()) return;

        event.preventDefault();
        event.stopImmediatePropagation();
        const target = auxiliary?.player || video;
        const current = target.muted || !Number.isFinite(target.volume) ? 0 : target.volume;
        const delta = (event.deltaY < 0 ? step : -step) / 100;
        const requested = boost ? boost(video, current, delta) : current + delta;
        // Remove binary residue so repeated steps can reach the mute branch.
        const next = Math.min(1, Math.max(0, Math.round(requested * 1000) / 1000));
        const token = ++volumeApplyToken;
        if (boost && current === 1 && next === 1) return;
        commitVideoVolume(target, next);
        // Don't let a queued 100% write overwrite a manual slider edit after entering boost.
        if (target instanceof HTMLVideoElement && !(boost && requested > 1)) scheduleVolumeCommit(target, next, token);
    }

    const soloDisplayEvent = "cheese-spanner:multiview:refresh-volume-display";
    const temporaryChanges = new WeakMap();
    const manualChanges = new WeakSet();

    // The site's SDK saves forwarded volumechange events to the shared profile.
    // Isolate only the events caused by our writes; the SDK display is refreshed in MAIN.
    function setTemporaryMainAudio(video, field, value) {
        if (video[field] === value) return;
        let pending = temporaryChanges.get(video);
        if (pending && (pending.source !== video.currentSrc || pending.stream !== video.srcObject)) {
            pending.forget();
            pending = null;
        }
        if (!pending) {
            pending = {
                count: 0,
                active: true,
                muted: video.muted,
                volume: video.volume,
                source: video.currentSrc,
                stream: video.srcObject,
            };
            pending.forget = () => {
                video.removeEventListener("volumechange", onChange, true);
                temporaryChanges.delete(video);
            };
            const onChange = (event) => {
                if (manualChanges.has(event)) return;
                if (
                    video.muted !== pending.muted ||
                    video.volume !== pending.volume ||
                    video.currentSrc !== pending.source ||
                    video.srcObject !== pending.stream
                ) {
                    pending.forget();
                    return;
                }
                event.stopImmediatePropagation();
                if (!event.isTrusted) return;
                pending.count = Math.max(0, pending.count - 1);
                if (!pending.active && !pending.count) pending.forget();
            };
            video.addEventListener("volumechange", onChange, true);
            temporaryChanges.set(video, pending);
        }
        pending.active = true;
        pending.muted = video.muted;
        pending.volume = video.volume;
        pending[field] = value;
        pending.count++;
        try {
            video[field] = value;
        } catch (error) {
            pending.forget();
            throw error;
        }
        video.dispatchEvent(new Event(soloDisplayEvent, { bubbles: true }));
    }

    function finishTemporaryMainAudio(video) {
        const pending = temporaryChanges.get(video);
        if (!pending) return;
        pending.active = false;
        if (!pending.count) pending.forget();
    }

    globalThis.CheeseSpannerVolumeControls = Object.freeze({
        applyVolumeWheel,
        cancelVolumeWheel,
        finishTemporaryMainAudio,
        setTemporaryMainAudio,
        preserveManualVolumeEvent: (event) => manualChanges.add(event),
        getVolumeControlCandidates,
        getVolumeControlForVideo,
        getMainVideoElement,
        isNativeAdBreakActive,
        isPlaybackRoute,
    });
})();
