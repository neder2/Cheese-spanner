// 네이버 공유 창의 기본 URL복사 행 아래에 현재 장면 링크를 추가한다 (isolated world).
(() => {
    "use strict";
    if (window.top !== window) return;
    const root = window.CheeseSpanner;
    if (!root?.utils || root.vodShareTime) return;

    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMediaRouteGuard,
        ensureUiTheme,
        getMainVideoElement,
        getVodVideoNoFromPath,
        injectStyleOnce,
        isNativeAdBreakActive,
        onReady,
        startPageChangeDetection,
    } = root.utils;
    const ID = "cheese-spanner-vod-share-time";
    const LABEL = "현재 시간 링크 복사";
    // 공유 카드는 치지직 테마와 관계없이 흰 바탕이다.
    const CSS = `
        #naver-splugin-wrap #${ID} {
            --ink: color-mix(in srgb, var(--bct-brand) 38%, var(--bct-on-brand));
            display: flex; align-items: center; justify-content: center; gap: 7px;
            box-sizing: border-box; width: calc(100% - 42px); min-height: 42px; margin: 10px auto 0;
            padding: 6px; border-radius: var(--bct-radius-md); cursor: pointer;
            border: 1px solid color-mix(in srgb, var(--ink) 24%, var(--bct-viewer-fg));
            color: var(--ink); background: color-mix(in srgb, var(--bct-brand) 7%, var(--bct-viewer-fg));
            font: 600 13px/20px var(--bct-font); white-space: nowrap;
        }
        #naver-splugin-wrap #${ID} span { color: inherit; font: inherit; }
        #naver-splugin-wrap #${ID} time { color: inherit; font: inherit; font-variant-numeric: tabular-nums; }
        #naver-splugin-wrap #${ID}:hover:enabled {
            background: color-mix(in srgb, var(--bct-brand) 14%, var(--bct-viewer-fg));
        }
        #naver-splugin-wrap #${ID}:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
        #naver-splugin-wrap #${ID}:disabled { cursor: default; opacity: .65; }
    `;
    const ownsMedia = createMediaRouteGuard();
    const sources = new WeakMap();
    const observer = new MutationObserver(sync);
    const contextLost = createContextLossGuard(stop);
    let removeRoute;
    let style;
    let view;

    function timeText(seconds) {
        return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
            .map((part) => String(part).padStart(2, "0"))
            .join(":");
    }

    function position({ video, ad, beforePlay }) {
        if (ad || beforePlay) return null;
        if (!video?.isConnected || video.readyState < 1 || video.error || !Number.isFinite(video.duration)) return null;
        const seconds = video.currentTime;
        return Number.isFinite(seconds) && seconds >= 0 && seconds < video.duration ? Math.floor(seconds) : null;
    }

    function updateTime() {
        if (!view || view.busy || view.feedback) return;
        const seconds = position(view);
        const label = seconds !== null ? LABEL : view.ad ? "광고 재생 중" : "재생 시간 확인 중";
        const time = seconds !== null ? timeText(seconds) : "";
        if (view.label.data === label && view.time.data === time) return;
        view.button.disabled = seconds === null;
        if (view.label.data !== label) view.label.data = label;
        if (view.time.data !== time) view.time.data = time;
    }

    async function copy(event) {
        const current = view;
        if (!event.isTrusted || !current || event.currentTarget !== current.button || current.busy) return;
        event.stopPropagation();
        sync();
        if (current !== view) return;
        const seconds = position(current);
        if (seconds === null) return;

        clearTimeout(current.feedback);
        current.busy = true;
        current.label.data = "링크 복사 중";
        current.time.data = timeText(seconds);
        let message;
        try {
            await navigator.clipboard.writeText(`https://chzzk.naver.com/video/${current.no}?currentTime=${seconds}`);
            message = "링크 복사됨";
        } catch {
            message = "복사 실패 · 다시 시도";
        }
        if (view !== current) return;
        sync();
        if (view !== current) return;
        current.busy = false;
        current.label.data = message;
        current.feedback = setTimeout(() => {
            current.feedback = 0;
            if (view === current) updateTime();
        }, 1800);
    }

    function unmount() {
        if (!view) return;
        clearTimeout(view.feedback);
        view.button.removeEventListener("click", copy);
        view.button.remove();
        view = null;
    }

    function mount(row, no, video) {
        ensureUiTheme?.();
        style ||= injectStyleOnce(ID + "-style", CSS);
        const button = document.createElement("button");
        button.id = ID;
        button.type = "button";
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("width", "17");
        svg.setAttribute("height", "17");
        svg.setAttribute("aria-hidden", "true");
        const path = document.createElementNS(svg.namespaceURI, "path");
        path.setAttribute("d", "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3.5 2");
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", "currentColor");
        path.setAttribute("stroke-width", "1.8");
        path.setAttribute("stroke-linecap", "round");
        svg.append(path);
        const status = document.createElement("span");
        status.setAttribute("role", "status");
        const label = document.createTextNode("");
        status.append(label);
        const clock = document.createElement("time");
        const time = document.createTextNode("");
        clock.append(time);
        button.append(svg, status, clock);
        button.addEventListener("click", copy);
        row.after(button);
        view = { button, label, time, no, video, source: video?.currentSrc };
    }

    function onMedia(event) {
        if (event.target === view?.video && event.type === "timeupdate" && event.target.currentSrc === view.source)
            updateTime();
        else if (event.target.closest?.("#player_layout .pzp-pc--vod")) sync();
    }

    function close() {
        unmount();
        document.removeEventListener("timeupdate", onMedia, true);
        document.removeEventListener("loadedmetadata", onMedia, true);
        document.removeEventListener("emptied", onMedia, true);
    }

    function findShareRow(no) {
        // 네이버가 body에 직접 붙인 공유 창을 닫아도 제거하지 않고 다시 사용한다.
        observer.observe(document.body, { childList: true, attributeFilter: ["class"] });
        const wrap = document.getElementById("naver-splugin-wrap");
        if (!wrap || !document.body.classList.contains("spi_stop_scrolling")) return null;
        observer.observe(wrap, { childList: true, subtree: true, attributeFilter: ["style", "hidden"] });
        const trigger = document.querySelector("button#spi_button.naver-splugin");
        if (!trigger) return null;
        observer.observe(trigger, { attributeFilter: ["data-url"] });
        const card = wrap.querySelector("._spi_card_ly");
        const row = card?.querySelector(":scope > .spi_copyurl");
        if (!row?.querySelector("button._spi_copyurl")) return null;
        if ([wrap, card, row].some((el) => el.hidden || el.style.display === "none")) return null;
        const url = trigger.dataset.url?.split(/[?#]/)[0].replace(/\/$/, "");
        return url === `https://chzzk.naver.com/video/${no}` ? row : null;
    }

    function sync() {
        observer.disconnect();
        const no = getVodVideoNoFromPath();
        if (!removeRoute || contextLost() || !no || !document.body) return close();
        const row = findShareRow(no);
        if (!row) return close();

        const video = getMainVideoElement();
        const player = video?.closest("#player_layout .pzp-pc--vod");
        const changedSource = Boolean(video?.currentSrc && sources.get(video) !== video.currentSrc);
        const valid = player && !video.closest("[data-bcvm]") && ownsMedia(video, player, no, changedSource);
        if (valid && video.currentSrc) sources.set(video, video.currentSrc);
        const main = valid ? video : null;
        if (player) observer.observe(player, { attributeFilter: ["class"] });
        document.addEventListener("timeupdate", onMedia, true);
        document.addEventListener("loadedmetadata", onMedia, true);
        document.addEventListener("emptied", onMedia, true);
        const ad = isNativeAdBreakActive();
        const beforePlay = player?.classList.contains("pzp-pc--beforeplay");
        if (
            view?.button.previousElementSibling !== row ||
            view.no !== no ||
            view.video !== main ||
            view.source !== main?.currentSrc ||
            view.ad !== ad ||
            view.beforePlay !== beforePlay
        ) {
            unmount();
            mount(row, no, main);
            view.ad = ad;
            view.beforePlay = beforePlay;
        }
        updateTime();
    }

    function suspend() {
        observer.disconnect();
        close();
    }

    function stop() {
        suspend();
        removeRoute?.();
        removeRoute = null;
        window.removeEventListener("pagehide", suspend);
        window.removeEventListener("pageshow", sync);
        style?.remove();
        style = null;
    }

    root.vodShareTime = { stop };
    onReady(() => {
        bindFeatureOptions(({ vodShareTimeEnabled }) => {
            if (!vodShareTimeEnabled || contextLost()) return stop();
            if (removeRoute) return;
            removeRoute = startPageChangeDetection(sync);
            window.addEventListener("pagehide", suspend);
            window.addEventListener("pageshow", sync);
            sync();
        });
    });
})();
