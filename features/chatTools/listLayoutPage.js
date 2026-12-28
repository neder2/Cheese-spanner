/** 네이티브 채팅 목록의 표시 개수 보충, 다시보기 시작 시각과 개별 채팅의 영상 위치 확인. MAIN, DOM 요청 전용. */
(() => {
    "use strict";
    const FLAG = "CheeseSpannerChatListLayoutInstalled";
    if (window[FLAG]) return;
    window[FLAG] = true;

    const REQUEST = "cheese-spanner:chat-list-layout-request";
    const COUNT_ATTR = "data-bcct-hidden-count";
    const LIVE_LIST = 'aside#aside-chatting [role="log"] > [class*="_wrapper_"]';
    const VOD_LIST = 'aside#vod-aside [role="log"] > [class*="_list_"]';
    const CLOCK_REQUEST = "cheese-spanner:vod-chat-clock-request";
    const CLOCK_RESULT = "data-bcbc-chat-clock";
    const BOTTOM = ':scope > [class*="_list_bottom_"]';
    const MAX_MESSAGES = 500;
    // The 2026-11-11 and 2026-11-12 bundles use ceil(content height / 31), including chat scaling.
    const ROW_HEIGHT = 31;
    const states = new WeakMap();
    const own = (object, key) =>
        object && typeof object === "object" ? Object.getOwnPropertyDescriptor(object, key)?.value : undefined;

    function getFrameList(frame) {
        if (
            !frame.matches(
                '#cheese-spanner-chat-multiview-panel li.bccmv-cell[data-state="ready"] > .bccmv-cell-body > iframe.bccmv-frame[sandbox]'
            )
        )
            return null;
        const id = frame.closest(".bccmv-cell").dataset.channelId;
        const path = `/live/${id}/chat`;
        const origin = "https://chzzk.naver.com";
        if (!/^[a-f0-9]{32}$/.test(id) || frame.src !== origin + path || location.origin !== origin) return null;
        const doc = frame.contentDocument;
        if (
            doc?.location?.origin !== origin ||
            (doc.location.pathname !== path && doc.location.pathname !== path + "/") ||
            !doc.querySelector("style#cheese-spanner-chat-multiview-frame-style")
        )
            return null;
        const lists = doc.querySelectorAll(LIVE_LIST);
        return lists.length === 1 && lists[0].querySelector(BOTTOM) ? lists[0] : null;
    }

    function getList(target) {
        if (!(target instanceof HTMLElement) || !target.isConnected) return null;
        if (target instanceof HTMLIFrameElement) return getFrameList(target);
        const selector = /^\/live\/[^/]+(?:\/(?:chat|simple))?\/?$/.test(location.pathname)
            ? LIVE_LIST
            : /^\/video\/\d+\/?$/.test(location.pathname)
              ? VOD_LIST
              : "";
        return selector && target.matches(selector) && target.querySelector(BOTTOM) ? target : null;
    }

    function currentPath(fiber) {
        const seen = new Set();
        for (let node = fiber; node && seen.size < 80; node = own(node, "return")) {
            if (seen.has(node)) break;
            seen.add(node);
            if (own(node, "tag") === 3) return own(own(node, "stateNode"), "current") === node ? [...seen] : null;
        }
        return null;
    }

    // A paused VOD can share an ancestor between both alternates. Follow the committed
    // children back down from that root before consulting either branch's hooks.
    function committedPath(a, b) {
        if (a[0] === b[0] || a.length !== b.length || a.at(-1) !== b.at(-1) || own(b[0], "alternate") !== a[0])
            return null;
        const path = [a.at(-1)];
        let remaining = 2048;
        for (let i = a.length - 2; i >= 0; i--) {
            let match = null;
            for (let child = own(path.at(-1), "child"); child; child = own(child, "sibling")) {
                if (--remaining < 0) return null;
                if (child !== a[i] && child !== b[i]) continue;
                if (match) return null;
                match = child;
            }
            if (!match) return null;
            path.push(match);
        }
        return path.reverse();
    }

    function getCurrentPath(list) {
        for (const name of Object.getOwnPropertyNames(list)) {
            if (!name.startsWith("__reactFiber$")) continue;
            const fiber = own(list, name);
            const candidates = [fiber, own(fiber, "alternate")]
                .filter((candidate) => own(candidate, "stateNode") === list)
                .map(currentPath)
                .filter(Boolean);
            if (candidates.length === 1) return candidates[0];
            if (candidates.length === 2) return committedPath(candidates[0], candidates[1]);
        }
        return null;
    }

    function currentVodProps(list, videoNo) {
        const path = getCurrentPath(list);
        if (!path) return null;
        let confirmed = false;
        for (const fiber of path.slice(0, 12)) {
            const id = own(own(fiber, "memoizedProps"), "videoNo");
            if (id === undefined) continue;
            if (id !== videoNo && id !== Number(videoNo)) return null;
            confirmed = true;
        }
        if (!confirmed) return null;
        return Object.getOwnPropertyNames(list).find((name) => name.startsWith("__reactProps$"));
    }

    // Check the exact native item, including after React has recycled its DOM for another video.
    document.addEventListener("cheese-spanner:vod-chat-position-request", (event) => {
        try {
            const videoNo = /^\/video\/([1-9]\d{0,14})\/?$/.exec(location.pathname)?.[1];
            const row = event.target;
            if (!videoNo || !(row instanceof HTMLElement) || !row.matches('[class*="_item_"]')) return;
            const list = getList(row.parentElement);
            if (!list || document.querySelectorAll(VOD_LIST).length !== 1) return;
            const props = currentVodProps(list, videoNo);
            if (!props) return;
            const child = own(own(row, props), "children");
            const message = own(own(child, "props"), "chatMessage");
            const position = own(message, "playerMessageTime");
            if (!Number.isSafeInteger(position) || position < 0 || own(message, "status") !== "NORMAL") return;
            const identity = [videoNo, own(message, "key"), own(message, "user"), own(message, "time")];
            if (
                identity.every((value) => typeof value === "string" || typeof value === "number") &&
                event.detail === JSON.stringify(identity)
            )
                row.setAttribute("data-bcct-vod-position", String(position));
        } catch (_) {
            // An unconfirmed item has no usable replay position.
        }
    });

    // Native VOD rows carry both the server timestamp and the media position in ms.
    // Read only the committed list for this route, independently of timestamp display or filtering.
    function readChatClock(list, videoNo) {
        const props = currentVodProps(list, videoNo);
        if (!props) return null;
        const positions = new Set();
        let start = null;
        for (let i = 0; i < Math.min(list.children.length, 24); i++) {
            const row = list.children[i];
            if (!row.matches('[class*="_item_"]')) continue;
            const child = own(own(row, props), "children");
            const message = own(own(child, "props"), "chatMessage");
            const time = own(message, "time");
            const position = own(message, "playerMessageTime");
            if (!Number.isSafeInteger(time) || !Number.isSafeInteger(position) || position < 0) continue;
            const origin = time - position;
            if (start !== null && start !== origin) return null;
            start = origin;
            positions.add(position);
        }
        return positions.size >= 3 ? { videoNo, start, last: Math.max(...positions) } : null;
    }

    document.addEventListener(CLOCK_REQUEST, (event) => {
        try {
            const videoNo = /^\/video\/([1-9]\d*)\/?$/.exec(location.pathname)?.[1];
            const list = event.target;
            if (!videoNo || !(list instanceof HTMLElement) || !list.matches(VOD_LIST) || !getList(list)) return;
            const result = readChatClock(list, videoNo);
            if (result) list.setAttribute(CLOCK_RESULT, JSON.stringify(result));
        } catch (_) {
            // A detached or unfamiliar list cannot establish a replay time.
        }
    });

    function getHooks(fiber) {
        const hooks = [];
        const seen = new Set();
        for (let hook = own(fiber, "memoizedState"); hook; hook = own(hook, "next")) {
            if (seen.has(hook) || hooks.length >= 512) return [];
            seen.add(hook);
            hooks.push(hook);
        }
        return hooks;
    }

    function getBinding(list) {
        const path = getCurrentPath(list);
        if (!path) return null;
        for (const fiber of path.slice(0, 12)) {
            const hooks = getHooks(fiber);
            if (!hooks.some((hook) => own(own(hook, "memoizedState"), "current") === list)) continue;
            const stateHooks = hooks.filter((hook) => typeof own(own(hook, "queue"), "dispatch") === "function");
            const bindings = [];
            // Both measured components keep [backlog, row limit, paused] on their slice effect.
            // Match references and a unique numeric state, never a positional hook index.
            for (const hook of hooks) {
                const effect = own(hook, "memoizedState");
                const deps = own(effect, "deps");
                if (!Array.isArray(deps) || deps.length !== 3 || typeof own(effect, "create") !== "function") continue;
                const [messages, limit, paused] = deps;
                if (
                    !Array.isArray(messages) ||
                    messages.length > MAX_MESSAGES ||
                    !Number.isSafeInteger(limit) ||
                    limit <= 0 ||
                    limit > MAX_MESSAGES ||
                    typeof paused !== "boolean" ||
                    !messages.every((message) => typeof own(message, "key") === "string") ||
                    !stateHooks.some((state) => own(state, "memoizedState") === messages)
                )
                    continue;
                const limitHooks = stateHooks.filter((state) => own(state, "memoizedState") === limit);
                if (limitHooks.length !== 1) continue;
                const renderedLength = paused ? messages.length : Math.min(limit, messages.length);
                const rendered = stateHooks.some((state) => {
                    const rows = own(state, "memoizedState");
                    return (
                        Array.isArray(rows) &&
                        (rows !== messages || paused) &&
                        rows.length === renderedLength &&
                        rows.every((message, index) => message === messages[index])
                    );
                });
                if (!rendered) continue;
                bindings.push({
                    limit,
                    paused,
                    size: messages.length,
                    dispatch: own(own(limitHooks[0], "queue"), "dispatch"),
                });
            }
            // An unrecognized owner must not fall through to an unrelated ancestor's state.
            return bindings.length === 1 ? bindings[0] : null;
        }
        return null;
    }

    function sync(event) {
        const list = getList(event.target);
        if (!list) return;
        const frame = event.target !== list;
        const raw = frame ? event.detail : list.getAttribute(COUNT_ATTR);
        const previous = states.get(list);
        if (frame) {
            if (!Number.isSafeInteger(raw) || raw < 0 || raw >= list.childElementCount) return;
        } else if (raw !== null && !/^[1-9]\d{0,2}$/.test(raw)) return;
        const hidden = Number(raw);
        if (hidden > MAX_MESSAGES || (!hidden && !previous)) return;
        const style = list.ownerDocument.defaultView.getComputedStyle(list);
        const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
        const borders = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
        const styledHeight = parseFloat(style.height);
        const height = Number.isFinite(styledHeight)
            ? styledHeight - (style.boxSizing === "border-box" ? padding + borders : 0)
            : list.clientHeight - padding;
        const base = Math.ceil(height / ROW_HEIGHT);
        if (base <= 0 || base > MAX_MESSAGES) return;
        const binding = getBinding(list);
        if (!binding || (binding.paused && hidden > 0)) return;
        const { limit, dispatch } = binding;
        const owned = previous?.dispatch === dispatch ? previous : null;
        if (!owned && (hidden === 0 || limit !== base)) return;
        const wanted = Math.max(base, Math.min(base + hidden, binding.size, MAX_MESSAGES));
        if (owned?.wanted === wanted && owned.observed === limit) return;
        states.set(list, { dispatch, wanted, observed: limit });
        // A restore also cancels a previous request that React has not committed yet.
        if (limit !== wanted || (owned && owned.wanted !== wanted && owned.observed === limit)) dispatch(wanted);
    }

    document.addEventListener(REQUEST, (event) => {
        try {
            sync(event);
        } catch (_) {
            // Native ownership can change during a render; leave an unknown list alone.
        }
    });
    window.dispatchEvent(new Event("cheese-spanner:chat-list-layout-page-ready"));
})();
