/** 채팅 기능의 옵션·SPA·observer 수명주기와 dirty 행 처리를 연결한다.
 * isolated world: badgeSettings → badges → parser → messageStore → vodCollection → panel → chatTools.js 순서로 로드한다.
 * 원본 DOM 변경을 store에 전달하고, 패널에는 store의 불변 스냅샷만 넘긴다.
 * 외부 계약: CheeseSpanner.chatTools.parseChatMessage / renderModeratorBox / syncBlindReveal.
 * 옵션은 bindFeatureOptions, SPA는 startPageChangeDetection으로 동기화한다.
 * 배지 종류 캐시는 badges.js가 관리하고 채팅 내용은 저장하지 않는다.
 */
(() => {
    "use strict";
    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    const namespace = (root.chatTools = root.chatTools || {});
    const {
        bindFeatureOptions,
        createContextLossGuard,
        CHAT_ROW_REUSE_ATTRIBUTES,
        createMutationObserverSync,
        createThrottledDomSync,
        getLiveChannelIdFromPath,
        getVodVideoNoFromPath,
        injectStyleOnce,
        isLiveRoute,
        isVodRoute,
        onReady,
        startPageChangeDetection,
    } = root.utils;
    const {
        BLIND_MASKED_ATTR,
        KEYWORD_FILTERED_ATTR,
        MODERATOR_COLLECTED_ATTR,
        MESSAGE_ID_ATTRS,
        BLIND_SIGNAL_RE,
        CHAT_TIMESTAMP_ATTR,
        isOwnUi,
        matchesOwnUi,
        getAttr,
        getClassText,
        getElementAttrText,
        hasVisibleText,
        getVisibleText,
        hasNativeMessageStructure,
        getCacheMessageIdentity,
        getCacheRowReuseSignal,
        isBlindNoticeText,
        parseChatRow,
        enrichChatRole,
        readPageMessage,
        clearPageOriginalCache,
        resolveMutationElement,
        getTopLevelMutationElements,
        renderBodyParts,
    } = namespace.parser;
    const WELCOME_MESSAGE_STYLE_ID = "cheese-spanner-chat-welcome-message-style";

    const KEYWORD_FILTER_STYLE_ID = "cheese-spanner-chat-keyword-filter-style";
    const KEYWORD_LAYOUT_COUNT_ATTR = "data-bcct-hidden-count";
    const LIST_LAYOUT_REQUEST = "cheese-spanner:chat-list-layout-request";
    const LIVE_LIST_SELECTOR = 'aside#aside-chatting [role="log"] > [class*="_wrapper_"]';
    const KEYWORD_LIST_SELECTOR = LIVE_LIST_SELECTOR + ', aside#vod-aside [role="log"] > [class*="_list_"]';

    const BLIND_PROCESSED_ATTR = "data-bcct-blind-processed";
    const OPEN_PROFILE_SELECTOR = "[aria-haspopup='true'][aria-expanded='true']";

    const PAGE_READY_EVENT = "cheese-spanner:chat-timestamp-page-ready";
    const LIST_LAYOUT_READY_EVENT = "cheese-spanner:chat-list-layout-page-ready";

    const MODERATOR_CACHE_STORAGE_KEY = globalThis.CheeseSpannerLegacyIdentifiers.retired.moderatorCache;

    const CHAT_SYNC_THROTTLE_MS = 120;
    const BLIND_SOURCE_RECHECK_MS = 300;
    const MAX_BLIND_SOURCE_RECHECKS = 4;
    const ROLE_RECHECK_MS = 100;
    const MAX_ROLE_RECHECKS = 2;
    const CHAT_ROW_OPTIONS = [
        "chatToolsShowBlindEnabled",
        "chatToolsModeratorBoxEnabled",
        "chatToolsCollectionBadges",
        "vodChatCollectionEnabled",
        "chatNicknameHidden",
        "chatKeywordFilterEnabled",
        "chatKeywordFilterWords",
        "chatKeywordFilterApplyMode",
        "chatKeywordFilterMatchMode",
        "chatKeywordFilterExactWords",
    ];

    const CHAT_DIRTY_ATTRIBUTE_FILTER = [
        "class",
        "style",
        "hidden",
        "aria-label",
        "title",
        "aria-hidden",
        "alt",
        "src",
        "aria-expanded",
        "data-message-original",
        CHAT_TIMESTAMP_ATTR,
        ...CHAT_ROW_REUSE_ATTRIBUTES,
    ];

    // Role-less lists in the older chat layout and the pinned-message layout are children of the chat aside.
    const ROLELESS_LIVE_CHAT_LIST_SELECTOR = [
        ":scope > [class*='_exist_fixed_message_']",
        ":scope > ._container_sg7hy_1",
        ":scope > [role='list'][class*='chat']",
        ":scope > [class*='chat'][class*='list']",
    ].join(",");

    // 2026-09-06 실측: _fixed_는 고정 메시지·미션 UI, _exist_fixed_message_는 목록 전체다.
    const NATIVE_FIXED_CHAT_SELECTOR = "#aside-chatting [class^='_fixed_'], #aside-chatting [class*=' _fixed_']";

    const CHAT_ROW_SELECTORS = [
        "[data-chat-id]",
        "[data-message-id]",
        "[data-testid*='chat']",
        "[role='listitem']",
        "[class*='chat'][class*='row']",
        "[class*='chat'][class*='item']",
        "[class*='chat'][class*='message']",
        "[class*='message']",
        "[class*='comment']",
        'button[class*="_nickname_"][aria-haspopup="true"]',
    ].join(",");

    // 큰 가상 목록 subtree는 전체 스캔 경로로 넘겨 wrapper를 메시지로 수집하지 않는다.
    const MAX_MUTATION_SUBTREE_ELEMENTS = 512;
    const MAX_PENDING_MODERATOR_ROWS = 500;
    const MAX_PENDING_BLIND_ROWS = 500;

    const WELCOME_ROWS = [
        '[class*="_item_"]:has(> [class*="_welcome_"])',
        '[class*="_item_"]:has(> [class*="_container_"][class*="_filter_"])',
    ];
    const welcomeSelectors = ["aside#aside-chatting", 'aside[class*="live_chatting"]'].flatMap((aside) => [
        ...WELCOME_ROWS.map((row) => `${aside} ${row}`),
        `${aside} [class*="_welcome_"]`,
        `${aside} [class*="_item_"] > [class*="_container_"][class*="_filter_"]`,
    ]);
    const WELCOME_MESSAGE_STYLE_TEXT = `${welcomeSelectors.join(",\n")}{display:none!important;}`;

    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let optionsReady = false;
    let chatRoot = null;
    let observer = null;
    let removePageChangeDetection = null;
    let legacyModeratorCachePurged = false;
    const dirtyChatRows = new Set();
    const dirtyImmediateChatRows = new Set();
    let pendingChatParses = new WeakMap();
    const pendingModeratorRows = new Map();
    const pendingRoleRows = new Map();
    let roleChecks = new WeakMap();
    let roleRecheckTimer = 0;
    const pendingBlindRows = new Set();
    let blindNoticeStates = new WeakMap();
    let blindSourceRecheckTimer = 0;
    let parsedChatRows = new WeakMap();
    let forceFullChatScan = true;
    let forceReparseChatRows = true;
    let forceFullImmediateScan = true;
    let chatMutationBatchShouldSchedule = false;
    let routeChannelId = "";
    let routePath = "";
    let pageHidden = false;
    let contextLost = false;
    let keywordPhrases = [];

    const scheduleSync = createThrottledDomSync(syncChatTools, CHAT_SYNC_THROTTLE_MS, "채팅 도구");
    let vodCollection = null;
    const panel = namespace.createPanel({
        onRead: (ids) => (vodCollection || store).markRead(ids),
        onRequestSync: scheduleSync,
    });
    const store = namespace.createMessageStore({
        onChange: (messages) => {
            if (!vodCollection) panel.render(messages);
        },
    });
    const {
        parseChatMessage,
        collect: collectModeratorMessage,
        cacheOriginal: cacheOriginalMessageText,
        pageMessageIdentity,
        originalContent: lookupCachedOriginalContent,
        removeHighlight: removeModeratorHighlight,
        collectedRow: getCollectedModeratorRow,
        noteMutation: bumpRowMutationRevision,
    } = store;
    const { remove: removeModeratorBox } = panel;

    const stopIfContextLost = createContextLossGuard(() => {
        contextLost = true;
        unbindOptions?.();
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        window.removeEventListener(PAGE_READY_EVENT, handlePageReady);
        window.removeEventListener(LIST_LAYOUT_READY_EVENT, handleListLayoutReady);
        window.removeEventListener("pagehide", handlePageHide);
        window.removeEventListener("pageshow", handlePageShow);
        uninstallRuntime();
        document.getElementById(WELCOME_MESSAGE_STYLE_ID)?.remove();
    });

    function needsMessageProcessing() {
        return (
            isBlindRevealEnabled() ||
            isModeratorBoxEnabled() ||
            isVodCollectionEnabled() ||
            isKeywordFilterEnabled() ||
            isNicknameHidden()
        );
    }

    function hasCssFilters() {
        return featureOptions.chatDonationMessagesHidden || featureOptions.chatWelcomeMessageRemovalEnabled;
    }

    function isFeatureEnabled() {
        return !contextLost && (needsMessageProcessing() || hasCssFilters() || featureOptions.vodChatCollectionEnabled);
    }

    function syncWelcomeMessageRemoval() {
        if (featureOptions.chatWelcomeMessageRemovalEnabled) {
            injectStyleOnce(WELCOME_MESSAGE_STYLE_ID, WELCOME_MESSAGE_STYLE_TEXT);
            return;
        }
        document.getElementById(WELCOME_MESSAGE_STYLE_ID)?.remove();
    }

    function isBlindRevealEnabled() {
        return Boolean(featureOptions.chatToolsShowBlindEnabled);
    }

    function isModeratorBoxEnabled() {
        return Boolean(featureOptions.chatToolsModeratorBoxEnabled);
    }

    function isVodCollectionEnabled() {
        return featureOptions.vodChatCollectionEnabled && Boolean(getVodVideoNoFromPath());
    }

    function canDiscoverBadges() {
        return (
            !contextLost &&
            !pageHidden &&
            routePath === location.pathname &&
            (isLiveRoute() ? isModeratorBoxEnabled() : isVodCollectionEnabled())
        );
    }

    function currentVodCollection() {
        if (!isVodCollectionEnabled() || routePath !== location.pathname || pageHidden) return null;
        return (vodCollection ??= namespace.createVodCollection(getVodVideoNoFromPath(), panel.render));
    }

    function isKeywordFilterEnabled() {
        return Boolean(featureOptions.chatKeywordFilterEnabled && keywordPhrases.length);
    }

    function isNicknameHidden() {
        return Boolean(featureOptions.chatNicknameHidden);
    }

    function needsImmediateChatRead() {
        return (
            isKeywordFilterEnabled() ||
            isNicknameHidden() ||
            isVodCollectionEnabled() ||
            (isLiveRoute() && isModeratorBoxEnabled())
        );
    }

    function matchesKeyword(text) {
        if (!isKeywordFilterEnabled() || !text) return false;
        const normalized = String(text).normalize("NFC").toLowerCase();
        return keywordPhrases.some(({ phrase, matchMode }) =>
            matchMode === "exact" ? normalized === phrase : normalized.includes(phrase)
        );
    }

    function clearKeywordMarkers(container) {
        if (container instanceof Element) container.removeAttribute(KEYWORD_FILTERED_ATTR);
        for (const row of container.querySelectorAll?.(`[${KEYWORD_FILTERED_ATTR}]`) || []) {
            row.removeAttribute(KEYWORD_FILTERED_ATTR);
        }
    }

    function clearKeywordFilters(container = document) {
        clearKeywordMarkers(container);
        const lists = Array.from(container.querySelectorAll?.(`[${KEYWORD_LAYOUT_COUNT_ATTR}]`) || []);
        if (container instanceof Element && container.hasAttribute(KEYWORD_LAYOUT_COUNT_ATTR)) lists.push(container);
        for (const list of lists) {
            list.removeAttribute(KEYWORD_LAYOUT_COUNT_ATTR);
            list.dispatchEvent(new Event(LIST_LAYOUT_REQUEST, { bubbles: true }));
        }
    }

    function hiddenRowSelector({ keyword, welcome, donations }) {
        // Count only whole rows hidden by this extension. A row can match more than one rule.
        const rows = [];
        if (keyword) rows.push(`[${KEYWORD_FILTERED_ATTR}="1"]`);
        if (welcome) rows.push(...WELCOME_ROWS);
        if (donations) rows.push(...(root.chatDonationMessages?.ROW_SELECTORS || []));
        return rows.map((row) => `:scope > ${row}`).join(",");
    }

    function syncHiddenRowLayout(rootEl) {
        const selector = hiddenRowSelector({
            keyword: isKeywordFilterEnabled(),
            welcome: featureOptions.chatWelcomeMessageRemovalEnabled && isLiveRoute(),
            donations: featureOptions.chatDonationMessagesHidden,
        });
        for (const list of rootEl.querySelectorAll(KEYWORD_LIST_SELECTOR)) {
            if (!list.querySelector(':scope > [class*="_list_bottom_"]')) continue;
            const hidden = selector ? list.querySelectorAll(selector).length : 0;
            if (!hidden && !list.hasAttribute(KEYWORD_LAYOUT_COUNT_ATTR)) continue;
            if (hidden) {
                if (list.getAttribute(KEYWORD_LAYOUT_COUNT_ATTR) !== String(hidden))
                    list.setAttribute(KEYWORD_LAYOUT_COUNT_ATTR, String(hidden));
            } else list.removeAttribute(KEYWORD_LAYOUT_COUNT_ATTR);
            list.dispatchEvent(new Event(LIST_LAYOUT_REQUEST, { bubbles: true }));
        }
    }

    // Multiview owns frame navigation. Only send a count to the top document's layout bridge.
    function watchFrameLayout(frame, doc, verify) {
        let list = null;
        let selector = "";
        let previous = 0;
        let stopped = false;
        const request = (detail) =>
            frame.dispatchEvent(new CustomEvent(LIST_LAYOUT_REQUEST, { bubbles: true, detail }));
        const schedule = createThrottledDomSync(
            () => {
                if (stopped || !selector || !verify() || frame.contentDocument !== doc) return;
                const lists = doc.querySelectorAll(LIVE_LIST_SELECTOR);
                const next = lists.length === 1 ? lists[0] : null;
                if (next !== list) {
                    size?.disconnect();
                    list = next;
                    if (list) size?.observe(list);
                }
                if (!list?.querySelector(':scope > [class*="_list_bottom_"]')) return;
                const hidden = list.querySelectorAll(selector).length;
                if (hidden || previous) request(hidden);
                previous = hidden;
            },
            CHAT_SYNC_THROTTLE_MS,
            "채팅 멀티뷰"
        );
        const changes = new MutationObserver(schedule);
        const size = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
        changes.observe(doc.body, { childList: true, subtree: true, attributeFilter: ["class", "role"] });
        return {
            doc,
            update({ welcome, donations }) {
                const next = hiddenRowSelector({ welcome, donations });
                if (next === selector) return;
                selector = next;
                schedule();
            },
            stop({ restore = false } = {}) {
                stopped = true;
                changes.disconnect();
                size?.disconnect();
                schedule.cancel();
                if (restore && previous && frame.contentDocument === doc) request(0);
            },
        };
    }

    function syncKeywordFilter(row, parsed) {
        // A fallback row-wide text includes nicknames and controls; only a recognized body is filterable.
        const body = parsed.textEl instanceof Element && parsed.textEl !== row ? parsed.textEl : null;
        const revealEl = isBlindRevealEnabled() ? row.querySelector(".bcct-blind-reveal") : null;
        const revealed = revealEl ? revealEl.getAttribute("data-bcct-reveal-text") || revealEl.textContent : "";
        // Use the current collection role, not a stale collected marker or whether the panel is enabled.
        const hidden =
            parsed.nativeCoherent !== false && !parsed.role && !!body && matchesKeyword(revealed || parsed.text);
        if (hidden) {
            if (row.getAttribute(KEYWORD_FILTERED_ATTR) !== "1") row.setAttribute(KEYWORD_FILTERED_ATTR, "1");
        } else row.removeAttribute(KEYWORD_FILTERED_ATTR);
    }

    function readChatRow(row, parsed) {
        root.resourceMetrics?.chatRow();
        const live = isLiveRoute();
        const keepOriginal = live && isBlindRevealEnabled();
        if (!parsed) {
            const filterOnly =
                isKeywordFilterEnabled() &&
                !isNicknameHidden() &&
                !isModeratorBoxEnabled() &&
                !isVodCollectionEnabled() &&
                !isBlindRevealEnabled();
            parsed = parseChatMessage(row, keepOriginal, filterOnly ? matchesKeyword : null);
        }
        if (parsed.discoveredBadges && canDiscoverBadges()) namespace.badges.remember(parsed.discoveredBadges);
        if (live && isModeratorBoxEnabled() && getLiveChannelIdFromPath() === routeChannelId) store.observe(parsed);
        if (!live && (parsed.role || vodCollection?.hasProvisional())) currentVodCollection()?.collect(parsed);
        root.chatNicknameDisplay?.syncRole(parsed);
        if (live) {
            const source = keepOriginal
                ? Object.hasOwn(parsed, "pageSource")
                    ? parsed.pageSource
                    : readPageMessage(row, parsed, true)
                : null;
            if (keepOriginal) cacheOriginalMessageText(row, parsed, source);
            syncBlindReveal(row, parsed, source);
        }
        return parsed;
    }

    function needsRoleRecheck(parsed) {
        const message = parsed.pageSource?.message;
        return (
            parsed.nativeCoherent === true &&
            parsed.nativeTextMatches === true &&
            (message.roleState === "missing" || message.verifiedState === "missing")
        );
    }

    function queueRoleRecheck(row, parsed) {
        if (!needsRoleRecheck(parsed)) {
            pendingRoleRows.delete(row);
            return;
        }
        let check = roleChecks.get(row);
        if (check?.id !== parsed.nativeIdentity) {
            check = { id: parsed.nativeIdentity, attempts: 0 };
            roleChecks.set(row, check);
        }
        if (check.attempts >= MAX_ROLE_RECHECKS) return;
        pendingRoleRows.set(row, check);
        if (pendingRoleRows.size > MAX_PENDING_MODERATOR_ROWS)
            pendingRoleRows.delete(pendingRoleRows.keys().next().value);
        if (!roleRecheckTimer) roleRecheckTimer = setTimeout(recheckRoles, ROLE_RECHECK_MS);
    }

    function clearRoleRechecks() {
        if (roleRecheckTimer) clearTimeout(roleRecheckTimer);
        roleRecheckTimer = 0;
        pendingRoleRows.clear();
        roleChecks = new WeakMap();
    }

    function recheckRoles() {
        roleRecheckTimer = 0;
        if (stopIfContextLost()) return;
        const candidates = new Map(pendingRoleRows);
        pendingRoleRows.clear();
        if (pageHidden || !needsImmediateChatRead() || !chatRoot?.isConnected) return;
        if (isLiveRoute() && getLiveChannelIdFromPath() !== routeChannelId) return;
        const rootEl = chatRoot;
        syncRowFilters(rootEl, [...candidates.keys()], (row) => {
            if (!rootEl.contains(row) || row.querySelector(OPEN_PROFILE_SELECTOR)) return false;
            const check = candidates.get(row);
            check.attempts += 1;
            const parsed = parseChatMessage(row, isLiveRoute() && isBlindRevealEnabled());
            if (parsed.nativeIdentity !== check.id || parsed.nativeCoherent !== true) return false;
            readChatRow(row, parsed);
            queueRoleRecheck(row, parsed);
            pendingChatParses.set(row, parsed);
            rememberPendingModeratorRow(row, parsed, rootEl);
            dirtyChatRows.add(row);
            return true;
        });
        if (dirtyChatRows.size) scheduleSync();
    }

    function rememberPendingModeratorRow(row, parsed, rootEl) {
        if (
            !isLiveRoute() ||
            !isModeratorBoxEnabled() ||
            !parsed.role ||
            !parsed.text ||
            parsed.nativeCoherent === false ||
            parsed.hasPendingBodyImage ||
            store.hasBinding(row)
        ) {
            pendingModeratorRows.delete(row);
            return;
        }
        pendingModeratorRows.set(row, {
            parsed,
            root: rootEl,
            reuseSignal: getCacheRowReuseSignal(row),
            cacheIdentity: getCacheMessageIdentity(row, parsed.textEl),
        });
        if (pendingModeratorRows.size > MAX_PENDING_MODERATOR_ROWS)
            pendingModeratorRows.delete(pendingModeratorRows.keys().next().value);
    }

    // 가상 목록이 여러 숨김 행을 재사용하면 한 행씩 표시를 풀고 복원할 때마다
    // 다음 가시성 읽기가 레이아웃을 다시 계산한다. 같은 동기 처리 안에서만 묶어 판독한다.
    function syncRowFilters(rootEl, rows, readRow) {
        const pending = new Set();
        if (isKeywordFilterEnabled()) {
            for (const row of rows) {
                if (!row.hasAttribute(KEYWORD_FILTERED_ATTR) || !rootEl.contains(row)) continue;
                pending.add(row);
                row.removeAttribute(KEYWORD_FILTERED_ATTR);
            }
        }
        const current = () =>
            !pageHidden && rootEl === chatRoot && rootEl.isConnected && routePath === location.pathname;
        try {
            const checked = rows.filter(readRow);
            if (!current()) return;
            for (const row of checked) {
                if (!rootEl.contains(row)) continue;
                const parsed = pendingChatParses.get(row);
                if (parsed) syncKeywordFilter(row, parsed);
                else row.removeAttribute(KEYWORD_FILTERED_ATTR);
                pending.delete(row);
            }
        } finally {
            // 역할 재확인 중 정체성이 달라져 보류한 행과 판독 오류가 난 행은 기존 표시를 지킨다.
            if (pending.size && current() && isKeywordFilterEnabled()) {
                for (const row of pending) if (rootEl.contains(row)) row.setAttribute(KEYWORD_FILTERED_ATTR, "1");
            }
        }
    }

    function syncImmediateChatRows(rootEl = chatRoot, discovered = null) {
        if (!needsImmediateChatRead() || pageHidden || !isCurrentChatRoot(rootEl) || routePath !== location.pathname)
            return;
        if (!isLiveRoute() && !isVodRoute()) return;
        // Hide before paint and retain complete candidates until the collection batch or their removal.
        const rows = forceFullImmediateScan
            ? findChatRows(rootEl)
            : expandDirtyChatRows(dirtyImmediateChatRows, rootEl, discovered) || findChatRows(rootEl);
        dirtyImmediateChatRows.clear();
        forceFullImmediateScan = false;
        syncRowFilters(rootEl, rows, (row) => {
            if (row.querySelector(OPEN_PROFILE_SELECTOR)) {
                pendingChatParses.delete(row);
                pendingModeratorRows.delete(row);
                return true;
            }
            const parsed = readChatRow(row);
            pendingChatParses.set(row, parsed);
            queueRoleRecheck(row, parsed);
            rememberPendingModeratorRow(row, parsed, rootEl);
            return true;
        });
    }

    function collectDetachedModeratorCandidates(removedRoots) {
        if (!isModeratorBoxEnabled() || pageHidden || !isLiveRoute() || getLiveChannelIdFromPath() !== routeChannelId)
            return;
        for (const [row, candidate] of pendingModeratorRows) {
            let removed = false;
            for (let node = row; node; node = node.parentElement) {
                if (removedRoots.has(node)) {
                    removed = true;
                    break;
                }
            }
            if (!removed) continue;
            if (row.isConnected) {
                if (!chatRoot?.contains(row)) pendingModeratorRows.delete(row);
                continue;
            }
            pendingModeratorRows.delete(row);
            pendingChatParses.delete(row);
            dirtyChatRows.delete(row);
            dirtyImmediateChatRows.delete(row);
            if (candidate.root !== chatRoot || store.hasBinding(row)) continue;
            if (row.querySelector("[aria-haspopup='true'][aria-expanded='true']")) continue;
            if (candidate.reuseSignal !== getCacheRowReuseSignal(row)) continue;
            // A removal batch can also recycle or clear the detached row. Only the last observed identity
            // and unchanged body/author/role are eligible; the store retains its reuse and remount guards.
            const parsed = candidate.parsed;
            // A detached container cannot send the synchronous MAIN request to document. A previously
            // coherent native snapshot is already a complete message; only revalidate its DOM here.
            const nativeSnapshot = parsed.nativeCoherent === true && !!parsed.nativeIdentity;
            const current = nativeSnapshot ? parseChatRow(row) : parseChatMessage(row);
            if (
                (nativeSnapshot
                    ? getCacheMessageIdentity(row, current.textEl) !== candidate.cacheIdentity
                    : current.id !== parsed.id) ||
                current.author !== parsed.author ||
                current.badgeKey !== parsed.badgeKey ||
                current.role !== (nativeSnapshot ? parsed.domRole : parsed.role) ||
                current.textEl !== parsed.textEl ||
                current.isBlind !== parsed.isBlind ||
                current.hasPendingBodyImage ||
                (current.textKey || current.text) !== (parsed.textKey || parsed.text)
            )
                continue;
            if (collectModeratorMessage(parsed, { deferNotify: true })) chatMutationBatchShouldSchedule = true;
        }
    }

    function removeBlindReveal(row) {
        row.querySelector(".bcct-blind-reveal")?.remove();
        for (const el of Array.from(row.querySelectorAll(`[${BLIND_MASKED_ATTR}]`))) {
            el.removeAttribute(BLIND_MASKED_ATTR);
        }
        row.removeAttribute(BLIND_PROCESSED_ATTR);
    }

    function forgetBlindNotice(row) {
        pendingBlindRows.delete(row);
        blindNoticeStates.delete(row);
    }

    function syncBlindReveal(row, parsed, source = readPageMessage(row, parsed, isBlindRevealEnabled())) {
        if (!isBlindRevealEnabled() || !parsed.isBlind) {
            forgetBlindNotice(row);
            removeBlindReveal(row);
            return false;
        }

        // 프로필 카드 같은 다른 UI 를 본문으로 오인해 가리지 않도록,
        // 실제 블라인드 안내 문구가 표시된 요소일 때만 원문으로 교체한다.
        const target = parsed.textEl instanceof Element && parsed.textEl !== row ? parsed.textEl : null;
        if (!target || !isBlindNoticeText(getVisibleText(target))) {
            forgetBlindNotice(row);
            removeBlindReveal(row);
            return false;
        }

        const pending = blindNoticeStates.get(row);
        const identity = pageMessageIdentity(source);
        const needsRecheck = Boolean(identity) && !source.original;
        const noticeFingerprint =
            pending || needsRecheck
                ? JSON.stringify([
                      parsed.author,
                      parsed.text,
                      getCacheMessageIdentity(row, target),
                      getCacheRowReuseSignal(row),
                  ])
                : "";
        // A full rescan can arrive while React has updated the next message's props but still shows the old notice.
        const sameNotice = pending?.target === target && pending.noticeFingerprint === noticeFingerprint;
        if (sameNotice && pending.identity !== identity) {
            removeBlindReveal(row);
            return false;
        }
        if (!sameNotice && pending) forgetBlindNotice(row);

        // A present page message must validate; it cannot borrow an unrelated DOM original.
        const resolved = source
            ? lookupCachedOriginalContent(row, parsed, source)
            : parsed.hiddenText
              ? { text: parsed.hiddenText, bodyParts: [] }
              : lookupCachedOriginalContent(row, parsed);
        const original = resolved.text;
        const originalParts = resolved.bodyParts;
        if (!original) {
            // 원문을 모르면 치지직의 블라인드 문구를 그대로 둔다.
            removeBlindReveal(row);
            if (needsRecheck) {
                const state = sameNotice ? pending : { target, identity, noticeFingerprint, attempts: 0 };
                blindNoticeStates.set(row, state);
                // A rescan of the same notice must not reset its retry budget or identity check.
                if (state.attempts < MAX_BLIND_SOURCE_RECHECKS) {
                    pendingBlindRows.add(row);
                    if (pendingBlindRows.size > MAX_PENDING_BLIND_ROWS) {
                        pendingBlindRows.delete(pendingBlindRows.values().next().value);
                    }
                    scheduleBlindSourceRecheck();
                }
            } else {
                pendingBlindRows.delete(row);
            }
            return false;
        }
        forgetBlindNotice(row);

        let reveal = row.querySelector(".bcct-blind-reveal");
        if (!reveal) {
            reveal = document.createElement("span");
            reveal.className = "bcct-blind-reveal";
            reveal.title = "블라인드 메시지 원문";
        }
        const revealKey = `${original}\u001f${originalParts
            .map((part) => (part.type === "image" ? `i:${part.src}|${part.alt}` : `t:${part.value}`))
            .join("\u001e")}`;
        if (reveal.getAttribute("data-bcct-reveal-key") !== revealKey) {
            const hasImages = renderBodyParts(reveal, original, originalParts, "bcct-blind-reveal__emoticon");
            reveal.setAttribute("data-bcct-reveal-key", revealKey);
            if (hasImages) reveal.setAttribute("data-bcct-reveal-text", original);
            else reveal.removeAttribute("data-bcct-reveal-text");
        }

        // React 가 className 을 재설정해도 data 속성은 살아남는다 (재렌더 깜빡임 방지).
        target.setAttribute(BLIND_MASKED_ATTR, "1");
        if (reveal.previousElementSibling !== target || reveal.parentElement !== target.parentElement) {
            target.after(reveal);
        }
        row.setAttribute(BLIND_PROCESSED_ATTR, "1");
        return true;
    }

    function scheduleBlindSourceRecheck() {
        if (!blindSourceRecheckTimer && pendingBlindRows.size) {
            blindSourceRecheckTimer = window.setTimeout(recheckBlindSources, BLIND_SOURCE_RECHECK_MS);
        }
    }

    function clearBlindSourceRechecks() {
        window.clearTimeout(blindSourceRecheckTimer);
        blindSourceRecheckTimer = 0;
        pendingBlindRows.clear();
        blindNoticeStates = new WeakMap();
    }

    function recheckBlindSources() {
        blindSourceRecheckTimer = 0;
        if (stopIfContextLost()) return;
        const rootEl = chatRoot;
        if (
            !rootEl?.isConnected ||
            pageHidden ||
            !isBlindRevealEnabled() ||
            !isLiveRoute() ||
            getLiveChannelIdFromPath() !== routeChannelId
        ) {
            pendingBlindRows.clear();
            return;
        }

        let layoutChanged = false;
        for (const row of pendingBlindRows) {
            const pending = blindNoticeStates.get(row);
            if (!pending || !rootEl.contains(row) || row.querySelector(OPEN_PROFILE_SELECTOR)) {
                pendingBlindRows.delete(row);
                continue;
            }
            pending.attempts += 1;
            if (pending.attempts >= MAX_BLIND_SOURCE_RECHECKS) pendingBlindRows.delete(row);
            const domParsed = parseChatRow(row);
            if (!domParsed.isBlind) {
                forgetBlindNotice(row);
                continue;
            }
            const source = readPageMessage(row, domParsed, true);
            if (blindNoticeStates.get(row) !== pending) continue;
            if (!source) {
                pendingBlindRows.delete(row);
                continue;
            }

            const parsed = enrichChatRole(domParsed, source);
            if (source.original && syncBlindReveal(row, parsed, source)) {
                cacheOriginalMessageText(row, parsed, source);
                root.chatNicknameDisplay?.syncRole(parsed);
                const wasFiltered = row.hasAttribute(KEYWORD_FILTERED_ATTR);
                syncKeywordFilter(row, parsed);
                if (row.hasAttribute(KEYWORD_FILTERED_ATTR) !== wasFiltered) layoutChanged = true;
            }
        }
        if (layoutChanged) syncHiddenRowLayout(rootEl);
        scheduleBlindSourceRecheck();
    }

    function purgeLegacyModeratorCache() {
        if (legacyModeratorCachePurged) return;
        legacyModeratorCachePurged = true;
        try {
            globalThis.chrome?.storage?.local?.remove(MODERATOR_CACHE_STORAGE_KEY, () => {
                // Callback 안에서만 유효한 lastError 를 읽어 잔존 캐시 정리 실패가
                // 처리되지 않은 확장 오류로 남지 않게 한다.
                void globalThis.chrome?.runtime?.lastError;
            });
        } catch (_) {
            // 잔존 캐시 정리는 best-effort 라 실패는 조용히 무시한다.
        }
    }

    function removeAllBlindReveals(container = document) {
        for (const row of container.querySelectorAll(`[${BLIND_PROCESSED_ATTR}]`)) {
            removeBlindReveal(row);
        }
    }

    function removeInjectedUi({ clearMessages = true } = {}) {
        store.cancelPending();
        removeAllBlindReveals();
        clearKeywordFilters();
        document.getElementById(KEYWORD_FILTER_STYLE_ID)?.remove();
        removeModeratorBox();
        if (clearMessages) clearModeratorState();
        panel.removeStyles();
    }

    function hasChatRowSignal(el) {
        const marker = getElementAttrText(el);
        return /chat|message|comment|채팅|댓글|blind|hidden|deleted|blocked|manager|moderator|owner|streamer/i.test(
            marker
        );
    }

    function createRowDiscoveryContext() {
        // Only the current synchronous search shares text and visibility. A recycled row is read again.
        return { presenceCache: new WeakMap(), hiddenCache: new WeakMap() };
    }

    function normalizeCandidateRow(el, rootEl, context) {
        if (el.closest(NATIVE_FIXED_CHAT_SELECTOR)) return null;
        // 목록의 직속 자식에는 대신 고를 상위 행이 없다.
        if (el.parentElement === rootEl) return el;
        const ancestors = [];
        for (
            let node = el;
            node instanceof Element && node !== rootEl && ancestors.length < 8;
            node = node.parentElement
        ) {
            ancestors.push(node);
        }
        // Prefer the outermost visible row, then the outermost explicit identity. Only an
        // unrecognized chain needs the message text or native nickname/body fallback.
        ancestors.reverse();
        const identity = ancestors.find(hasExplicitChatRowIdentity);
        const structural = ancestors.filter((node) => /(^|[\s_-])(row|item)(?=$|[\s_-])/i.test(getClassText(node)));
        // 구조상 후보가 하나뿐이고 명시된 행과 같으면 표시 여부에 따라 선택이 바뀌지 않아요.
        if (structural.length === 1 && structural[0] === identity) return identity;

        return (
            structural.find((node) => hasVisibleText(node, context)) ||
            identity ||
            ancestors.find(
                (node) =>
                    (/(^|[\s_-])(message|chat|comment)(?=$|[\s_-])/i.test(getClassText(node)) &&
                        hasVisibleText(node, context)) ||
                    hasNativeMessageStructure(node)
            ) ||
            el
        );
    }

    function hasCandidateAncestor(row, candidateRows, rootEl) {
        for (let current = row?.parentElement; current && current !== rootEl; current = current.parentElement) {
            if (candidateRows.has(current)) return true;
        }
        return false;
    }

    function hasExplicitChatRowIdentity(row) {
        return (
            row instanceof Element &&
            (MESSAGE_ID_ATTRS.some((attr) => getAttr(row, attr)) || getAttr(row, "role") === "listitem")
        );
    }

    function filterNestedCandidateRows(rows, rootEl) {
        const distinctRows = Array.from(new Set(rows));
        // 서로 다른 실제 행을 품은 후보는 행이 아니라 가상 목록 컨테이너다. 클래스에
        // chat/message 같은 넓은 신호가 붙더라도 자식 행보다 우선되지 않게 한다. 다만
        // 명시적인 메시지 ID/역할을 가진 행은 자식의 구조 클래스만으로 버리지 않는다.
        const allCandidateRows = new Set(distinctRows.filter((row) => row instanceof Element));
        const containerRows = new Set();
        for (const row of allCandidateRows) {
            for (let current = row.parentElement; current && current !== rootEl; current = current.parentElement) {
                if (allCandidateRows.has(current) && !hasExplicitChatRowIdentity(current)) {
                    containerRows.add(current);
                }
            }
        }
        const rowList = distinctRows.filter((row) => !containerRows.has(row));
        const candidateRows = new Set(rowList.filter((row) => row instanceof Element));
        return rowList.filter((row) => {
            if (!(row instanceof HTMLElement) || row === rootEl || isOwnUi(row)) return false;
            if (!rootEl.contains(row) || hasCandidateAncestor(row, candidateRows, rootEl)) return false;
            return true;
        });
    }

    function resetChatProcessingState({ reparse = true } = {}) {
        clearBlindSourceRechecks();
        clearRoleRechecks();
        dirtyChatRows.clear();
        dirtyImmediateChatRows.clear();
        pendingChatParses = new WeakMap();
        pendingModeratorRows.clear();
        parsedChatRows = new WeakMap();
        store.clearRemounts();
        forceFullChatScan = true;
        forceReparseChatRows = reparse;
        forceFullImmediateScan = true;
        chatMutationBatchShouldSchedule = false;
    }

    function requestFullChatScan({ reparse = false } = {}) {
        forceFullChatScan = true;
        forceFullImmediateScan = true;
        if (reparse) {
            forceReparseChatRows = true;
            pendingChatParses = new WeakMap();
            pendingModeratorRows.clear();
        }
    }

    function markChatRowDirty(row) {
        bumpRowMutationRevision(row);
        dirtyChatRows.add(row);
        pendingChatParses.delete(row);
        pendingModeratorRows.delete(row);
        if (needsImmediateChatRead()) dirtyImmediateChatRows.add(row);
    }

    function findChatRowsInMutationSubtree(node, rootEl = chatRoot) {
        const el = resolveMutationElement(node);
        if (!(el instanceof Element) || !(rootEl instanceof Element) || el === rootEl) {
            return { rows: [], overflow: false };
        }
        if (!rootEl.contains(el) || isOwnUi(el)) return { rows: [], overflow: false };
        if (el.closest(NATIVE_FIXED_CHAT_SELECTOR)) return { rows: [], overflow: false };

        const rows = new Set();
        const pending = [el];
        const context = createRowDiscoveryContext();
        let visited = 0;
        while (pending.length > 0) {
            const current = pending.pop();
            // 깊이 우선으로 진행할 때 다음 형제만 남긴다. 넓은 목록 전체를 배열로
            // 복사하기 전에 방문 수 상한에서 멈추고, 시작 노드 바깥은 방문하지 않는다.
            if (current !== el) {
                if (current.nextElementSibling) pending.push(current.nextElementSibling);
                if (matchesOwnUi(current)) continue;
            }

            visited += 1;
            if (visited > MAX_MUTATION_SUBTREE_ELEMENTS) return { rows: [], overflow: true };

            if (current.hasAttributes() && current.matches(CHAT_ROW_SELECTORS)) {
                const row = normalizeCandidateRow(current, rootEl, context);
                if (row instanceof HTMLElement && row !== rootEl && !isOwnUi(row)) rows.add(row);
                // 명시적 ID의 행 안쪽은 중첩 후보 정리에서도 별도 행이 되지 않는다.
                if (row === current && hasExplicitChatRowIdentity(row)) continue;
            }

            if (current.firstElementChild) pending.push(current.firstElementChild);
        }

        return {
            rows: filterNestedCandidateRows(rows, rootEl),
            overflow: false,
        };
    }

    function getChatRowForNode(node, rootEl = chatRoot) {
        const el = resolveMutationElement(node);
        if (!(el instanceof Element) || !(rootEl instanceof Element) || el === rootEl) return null;
        if (!rootEl.contains(el) || isOwnUi(el)) return null;

        const closestRow = el.closest(CHAT_ROW_SELECTORS);
        const candidate = closestRow && closestRow !== rootEl && rootEl.contains(closestRow) ? closestRow : el;
        const row = normalizeCandidateRow(candidate, rootEl);
        if (!(row instanceof HTMLElement) || row === rootEl || isOwnUi(row)) return null;
        return row;
    }

    function markDirtyChatRow(node, rootEl, discovered) {
        const subtreeRows = findChatRowsInMutationSubtree(node, rootEl);
        if (subtreeRows.overflow) {
            requestFullChatScan({ reparse: false });
            chatMutationBatchShouldSchedule = true;
            return true;
        }

        const fallbackRow = subtreeRows.rows.length === 0 ? getChatRowForNode(node, rootEl) : null;
        const rows = subtreeRows.rows.length > 0 ? subtreeRows.rows : fallbackRow ? [fallbackRow] : [];
        if (rows.length === 0) return false;

        // 추가된 요소 자체가 유일한 행이면 이 콜백의 즉시 판정에서만 탐색을 생략한다.
        // 상위 행 안의 일부가 바뀌었거나 목록 전체가 들어온 경우에는 다시 범위를 확인한다.
        if (rows.length === 1 && rows[0] === node) discovered.add(node);
        for (const row of rows) markChatRowDirty(row);
        chatMutationBatchShouldSchedule = true;
        return true;
    }

    function getMutationSignalText(row, target) {
        const el = target instanceof Element ? target : target?.parentElement;
        return [
            el ? getElementAttrText(el) : "",
            el?.textContent || "",
            row instanceof Element ? getElementAttrText(row) : "",
            row?.textContent || "",
        ].join(" ");
    }

    function shouldTrackChatAttributeMutation(mutation, row) {
        const attrName = String(mutation.attributeName || "").toLowerCase();
        if (!CHAT_DIRTY_ATTRIBUTE_FILTER.includes(attrName)) return false;
        if (attrName === "aria-expanded" && getAttr(mutation.target, "aria-haspopup") === "true") return true;
        if (CHAT_ROW_REUSE_ATTRIBUTES.includes(attrName)) return true;
        // Native role metadata may settle with any observed author/body attribute. Re-read only the
        // changed row, without requiring an old CSS role name or an existing collection binding.
        if (
            isKeywordFilterEnabled() ||
            isNicknameHidden() ||
            isVodCollectionEnabled() ||
            isModeratorBoxEnabled() ||
            row?.hasAttribute(BLIND_PROCESSED_ATTR)
        )
            return true;

        const signalText = getMutationSignalText(row, mutation.target);
        if (isBlindRevealEnabled() && BLIND_SIGNAL_RE.test(signalText)) return true;
        return false;
    }

    function shouldTrackChatTextMutation(mutation, row) {
        if (
            isKeywordFilterEnabled() ||
            isNicknameHidden() ||
            isVodCollectionEnabled() ||
            isModeratorBoxEnabled() ||
            row?.hasAttribute(BLIND_PROCESSED_ATTR)
        )
            return true;

        const signalText = getMutationSignalText(row, mutation.target);
        if (isBlindRevealEnabled() && BLIND_SIGNAL_RE.test(signalText)) return true;
        return false;
    }

    function markDirtyChatMutationTarget(mutation, rootEl, shouldTrack) {
        const row = getChatRowForNode(mutation.target, rootEl);
        if (!row || !shouldTrack(mutation, row)) return false;
        // 안쪽 컨테이너에는 본문이 없어 재파싱해도 백필로 이어지지 않으므로,
        // 수집 표시가 붙은 바깥 wrapper 가 있으면 그쪽을 dirty 에 넣는다.
        const collectedRow = getCollectedModeratorRow(row);
        const dirtyRow = collectedRow instanceof HTMLElement ? collectedRow : row;
        markChatRowDirty(dirtyRow);
        chatMutationBatchShouldSchedule = true;
        return true;
    }

    function getContainingChatRow(node, rootEl) {
        const el = resolveMutationElement(node);
        if (!(el instanceof Element) || !(rootEl instanceof Element) || el === rootEl || isOwnUi(el)) return null;

        for (let current = el; current instanceof Element && current !== rootEl; current = current.parentElement) {
            const classText = getClassText(current);
            const isStructuralRow = /(^|[\s_-])(row|item)(?=$|[\s_-])/i.test(classText);
            if (!hasExplicitChatRowIdentity(current) && !isStructuralRow) continue;

            const row = normalizeCandidateRow(current, rootEl);
            if (row instanceof HTMLElement && row !== rootEl && rootEl.contains(row) && !isOwnUi(row)) return row;
            return null;
        }
        return null;
    }

    function markDirtyContainingChatRow(node, rootEl) {
        const row = getContainingChatRow(node, rootEl);
        if (!row) return false;
        markChatRowDirty(row);
        chatMutationBatchShouldSchedule = true;
        return true;
    }

    function collectDirtyChatRowsFromMutations(mutations) {
        chatMutationBatchShouldSchedule = false;
        if (stopIfContextLost()) return;
        if (!isCurrentChatRoot(chatRoot) || routePath !== location.pathname) return;
        const rootEl = chatRoot;

        const mutationList = Array.from(mutations || []);
        if (hasCssFilters()) {
            chatMutationBatchShouldSchedule = mutationList.some(
                (mutation) => mutation.type === "childList" || mutation.attributeName === "class"
            );
        }
        if (!needsMessageProcessing()) {
            for (const mutation of mutationList) {
                for (const node of mutation.removedNodes || []) {
                    if (node instanceof Element && node.hasAttribute(KEYWORD_LAYOUT_COUNT_ATTR))
                        clearKeywordFilters(node);
                }
            }
            return;
        }
        const removedRoots = new Set();
        for (const mutation of mutationList) {
            if (mutation.type !== "childList") continue;
            for (const node of mutation.removedNodes) if (node instanceof Element) removedRoots.add(node);
        }
        if (removedRoots.size) {
            collectDetachedModeratorCandidates(removedRoots);
            // 숨긴 탭은 다음 프레임이 오지 않을 수 있다. 수집 후보를 먼저 확인한 뒤 한 배치에서
            // 목록을 떠난 행만 해제한다. 부모 교체와 같은 배치 안의 이동·재사용도 최종 위치로 구별한다.
            for (const row of dirtyChatRows) {
                if (rootEl.contains(row)) continue;
                dirtyChatRows.delete(row);
                dirtyImmediateChatRows.delete(row);
                pendingChatParses.delete(row);
                pendingRoleRows.delete(row);
            }
        }
        const addedNodes = [];
        const changedAttributeTargets = new Set();
        // 수집 기록이 떨어져 나간 제거 배치에서만, 목록이 완전히 비었는지 배치당 한 번 확인한다.
        let listCleared = null;
        const isListCleared = () => {
            if (listCleared === null) listCleared = findChatRows(rootEl).length === 0;
            return listCleared;
        };
        for (const mutation of mutationList) {
            if (mutation.type === "attributes") {
                // 탭 복귀나 옵션 변경으로 시각 표시가 나중에 연결돼도 표시용 문구·닉네임을
                // 다시 판정하지 않는다. 라이브 모아보기만 늦게 도착한 작성 시각을 보관한다.
                if (mutation.attributeName === CHAT_TIMESTAMP_ATTR && !(isModeratorBoxEnabled() && isLiveRoute()))
                    continue;
                if (mutation.target === rootEl && mutation.attributeName === "aria-hidden" && isVodRoute()) {
                    if (isVodCollectionEnabled() && rootEl.getAttribute("aria-hidden") === "true") removeModeratorBox();
                    // The comments tab hides the whole log. Rows received there have no readable body until it reopens.
                    if (rootEl.getAttribute("aria-hidden") !== "true") {
                        requestFullChatScan({ reparse: true });
                        chatMutationBatchShouldSchedule = true;
                    }
                    continue;
                }
                // 같은 요소에서 무시한 속성 다음에 실제 메시지 변경이 올 수 있다.
                if (changedAttributeTargets.has(mutation.target)) continue;
                if (markDirtyChatMutationTarget(mutation, rootEl, shouldTrackChatAttributeMutation))
                    changedAttributeTargets.add(mutation.target);
                continue;
            }

            if (mutation.type === "characterData") {
                markDirtyChatMutationTarget(mutation, rootEl, shouldTrackChatTextMutation);
                continue;
            }

            if (mutation.type !== "childList") continue;

            const mutationAddedNodes = [];
            for (const node of mutation.addedNodes || []) {
                if (isOwnUi(node)) continue;
                addedNodes.push(node);
                mutationAddedNodes.push(node);
            }
            const removedNodes = [];
            for (const node of mutation.removedNodes || []) {
                if (isOwnUi(node)) continue;
                removedNodes.push(node);
                if (node instanceof Element) {
                    clearKeywordFilters(node);
                    root.chatNicknameDisplay?.clearNativeRoles(node);
                }
            }
            if (removedNodes.length) {
                store.removeSubtrees(removedNodes, getTopLevelMutationElements(mutationAddedNodes), { isListCleared });
                markDirtyContainingChatRow(mutation.target, rootEl);
                if (mutation.target instanceof Element && mutation.target.hasAttribute(KEYWORD_LAYOUT_COUNT_ATTR))
                    chatMutationBatchShouldSchedule = true;
            }
        }

        const discovered = new Set();
        for (const node of getTopLevelMutationElements(addedNodes)) markDirtyChatRow(node, rootEl, discovered);
        syncImmediateChatRows(rootEl, discovered);
    }

    function findChatRows(rootEl = chatRoot) {
        if (!(rootEl instanceof Element)) return [];

        const rows = new Set();
        const context = createRowDiscoveryContext();
        for (const child of Array.from(rootEl.children)) {
            if (isOwnUi(child)) continue;
            if (child.closest(NATIVE_FIXED_CHAT_SELECTOR)) continue;
            if (child.querySelector(CHAT_ROW_SELECTORS)) continue;
            // A list wrapper is not a message; avoid walking all hidden descendants just to discard it.
            if (!hasVisibleText(child, context)) continue;
            rows.add(child);
        }

        for (const el of Array.from(rootEl.querySelectorAll(CHAT_ROW_SELECTORS))) {
            if (el === rootEl || isOwnUi(el)) continue;
            rows.add(normalizeCandidateRow(el, rootEl, context));
        }

        // Recognized rows are parsed below. Only weak candidates need a preliminary visible-text check.
        return filterNestedCandidateRows(rows, rootEl).filter(
            (row) => hasChatRowSignal(row) || hasVisibleText(row, context)
        );
    }

    function expandDirtyChatRows(rows, rootEl, discovered = null) {
        const expandedRows = new Set();
        for (const candidate of rows) {
            if (discovered?.has(candidate)) {
                expandedRows.add(candidate);
                continue;
            }
            const subtreeRows = findChatRowsInMutationSubtree(candidate, rootEl);
            if (subtreeRows.overflow) return null;
            if (subtreeRows.rows.length === 0) {
                expandedRows.add(candidate);
                continue;
            }
            for (const row of subtreeRows.rows) expandedRows.add(row);
        }
        return filterNestedCandidateRows(expandedRows, rootEl);
    }

    function isCurrentChatRoot(node) {
        return !!node?.isConnected && findChatRoot() === node;
    }

    function findChatRoot() {
        if (!needsMessageProcessing() && !hasCssFilters()) return null;
        if (isLiveRoute()) {
            // The live URL can precede its DOM. Wait for the chat list while the previous channel's posts are mounted.
            const nativePanel = document.getElementById("aside-chatting");
            const panel =
                nativePanel?.tagName === "ASIDE"
                    ? nativePanel
                    : document.querySelector("aside#aside-chatting") ||
                      document.querySelector("aside[class*='live_chatting']:not([id])");
            if (!panel) return null;
            return panel.querySelector("[role='log']") || panel.querySelector(ROLELESS_LIVE_CHAT_LIST_SELECTOR);
        }
        return (isKeywordFilterEnabled() ||
            isNicknameHidden() ||
            isVodCollectionEnabled() ||
            featureOptions.chatDonationMessagesHidden) &&
            isVodRoute()
            ? document.querySelector("aside#vod-aside [role='log']")
            : null;
    }

    function getRowsToProcess(rootEl) {
        if (forceFullChatScan) {
            const rows = findChatRows(rootEl);
            dirtyChatRows.clear();
            forceFullChatScan = false;
            if (forceReparseChatRows) {
                forceReparseChatRows = false;
                return rows;
            }
            return rows.filter((row) => !isProcessedChatRow(row));
        }

        const rows = Array.from(dirtyChatRows).filter(
            (row) => row instanceof HTMLElement && row.isConnected && row !== rootEl && rootEl.contains(row)
        );
        dirtyChatRows.clear();
        const expandedRows = expandDirtyChatRows(rows, rootEl);
        if (expandedRows) return expandedRows;
        return findChatRows(rootEl).filter((row) => !isProcessedChatRow(row));
    }

    function isProcessedChatRow(row) {
        if (!(row instanceof HTMLElement)) return false;
        if (parsedChatRows.has(row)) return true;
        if (row.hasAttribute(MODERATOR_COLLECTED_ATTR) && !store.hasBinding(row)) {
            row.removeAttribute(MODERATOR_COLLECTED_ATTR);
            removeModeratorHighlight(row);
        }
        return row.hasAttribute(BLIND_PROCESSED_ATTR) || store.hasBinding(row);
    }

    function syncChatTools() {
        if (stopIfContextLost()) return;
        if (!isFeatureEnabled() || pageHidden || routePath !== location.pathname) {
            store.cancelPending();
            return;
        }

        const rootEl = findChatRoot();
        if (!rootEl) {
            if (chatRoot) store.cancelPending();
            return;
        }
        if (chatRoot !== rootEl) {
            // A queued scan can beat reconnect delivery. Observe the new list before processing it.
            startObserver();
            return;
        }

        if (!needsMessageProcessing()) {
            syncHiddenRowLayout(rootEl);
            return;
        }
        panel.installStyles();
        ensureModeratorBox(rootEl);

        let processedChatRows = false;
        try {
            const rows = getRowsToProcess(rootEl);
            processedChatRows = rows.length > 0;
            for (const row of rows) {
                // 닉네임 클릭 프로필 카드 등 팝업이 펼쳐진 행은 팝업 내용이 파싱을
                // 오염시키므로 팝업이 닫힌 뒤(다음 mutation)에 처리한다.
                if (row.querySelector(OPEN_PROFILE_SELECTOR)) {
                    pendingChatParses.delete(row);
                    pendingModeratorRows.delete(row);
                    removeModeratorHighlight(row);
                    row.removeAttribute(KEYWORD_FILTERED_ATTR);
                    continue;
                }
                const parsed = pendingChatParses.get(row) || readChatRow(row);
                pendingChatParses.delete(row);
                pendingModeratorRows.delete(row);
                // The nickname option callback follows this controller in the manifest. A cached
                // immediate read must also apply its role after that callback has enabled the style.
                root.chatNicknameDisplay?.syncRole(parsed);
                if (isLiveRoute()) collectModeratorMessage(parsed, { deferNotify: true });
                syncKeywordFilter(row, parsed);
                parsedChatRows.set(row, parsed.role);
            }
        } finally {
            store.finishScan(processedChatRows);
            vodCollection?.publish();
            syncHiddenRowLayout(rootEl);
        }
    }

    function startObserver() {
        if (observer) observer.disconnectAll?.();
        // When replay collection alone is enabled, only the route listener is needed outside a replay.
        if (!needsMessageProcessing() && !hasCssFilters()) {
            observer = null;
            return;
        }
        observer = createMutationObserverSync({
            feature: "채팅 도구",
            target: () => {
                const node = findChatRoot();
                if (!node && chatRoot) {
                    scheduleSync.cancel();
                    adoptObservedChatRoot(null);
                    removeModeratorBox();
                }
                return node;
            },
            isCurrentTarget: isCurrentChatRoot,
            targetAttributeFilter: ["role", "id"],
            options: {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true,
                attributeFilter: CHAT_DIRTY_ATTRIBUTE_FILTER,
            },
            onMutations: collectDirtyChatRowsFromMutations,
            shouldSchedule: () => chatMutationBatchShouldSchedule,
            schedule: scheduleSync,
            onObserved: (_observer, node) => {
                if (stopIfContextLost()) return;
                adoptObservedChatRoot(node);
                requestFullChatScan({ reparse: false });
                syncImmediateChatRows(node);
                scheduleSync();
            },
        });
    }

    function restartRuntime({ clearMessages = false, retiredRows = null } = {}) {
        if (chatRoot) clearKeywordFilters(chatRoot);
        clearKeywordFilters();
        root.chatNicknameDisplay?.clearNativeRoles();
        if (!isFeatureEnabled()) {
            uninstallRuntime();
            return;
        }
        chatRoot = null;
        store.resetRoot();
        removeModeratorBox();
        resetChatProcessingState({ reparse: true });
        // 수집 기록을 비우기 전에 은퇴시켜야 이전 채널에서 확인한 ID도 함께 넘어간다.
        if (retiredRows) store.retireRows(retiredRows, routeChannelId);
        if (clearMessages) clearModeratorState();
        startObserver();
        scheduleSync();
    }

    function handlePageChange() {
        if (stopIfContextLost()) return;
        const channelId = getLiveChannelIdFromPath();
        // Search parameters and fragments do not change this chat surface or its collection.
        if (routePath === location.pathname) return;
        routePath = location.pathname;
        // The old list can remain after the route changes. Retire uncertain rows, while allowing
        // a message already confirmed by the current native chat client.
        let retiredRows = null;
        if (channelId !== routeChannelId) {
            retiredRows = needsMessageProcessing() && chatRoot?.isConnected ? findChatRows(chatRoot) : [];
            store.retirePageMessages();
            removeAllBlindReveals();
        }
        routeChannelId = channelId;
        restartRuntime({ clearMessages: true, retiredRows });
    }

    function installRuntime() {
        if (pageHidden || stopIfContextLost()) return;
        // 표시 전용 기능은 복귀 시 현재 목록부터 다시 판정한다. 사라지는 행도 필요한
        // 모아보기와 블라인드 원문 보관은 숨긴 탭에서도 계속 처리한다.
        if (
            document.hidden &&
            !isModeratorBoxEnabled() &&
            !featureOptions.vodChatCollectionEnabled &&
            !isBlindRevealEnabled()
        ) {
            if (observer || removePageChangeDetection) uninstallRuntime();
            return;
        }
        if (needsMessageProcessing()) {
            panel.installStyles();
            // 제거된 「방송 중 모아보기 유지」 옵션이 storage.local 에 남긴 캐시를 한 번 지운다.
            purgeLegacyModeratorCache();
        }
        if (isKeywordFilterEnabled())
            injectStyleOnce(KEYWORD_FILTER_STYLE_ID, `[${KEYWORD_FILTERED_ATTR}="1"]{display:none!important;}`);
        if (!removePageChangeDetection) {
            routeChannelId = getLiveChannelIdFromPath();
            routePath = location.pathname;
            removePageChangeDetection = startPageChangeDetection(handlePageChange);
        }
        if (!observer) startObserver();
        scheduleSync();
    }

    function uninstallRuntime({ preserveMessages = false } = {}) {
        scheduleSync.cancel();
        if (observer) {
            observer.disconnectAll?.();
            observer = null;
        }
        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }
        if (chatRoot) clearKeywordFilters(chatRoot);
        root.chatNicknameDisplay?.clearNativeRoles();
        chatRoot = null;
        store.resetRoot();
        store.clearPageMessages();
        resetChatProcessingState({ reparse: true });
        removeInjectedUi({ clearMessages: !preserveMessages });
    }

    function applyOptions(options) {
        if (contextLost) return;
        const previous = optionsReady ? featureOptions : null;
        featureOptions = options;
        optionsReady = true;
        if (previous?.chatToolsCollectionBadges !== options.chatToolsCollectionBadges) {
            namespace.badgeTargets = namespace.badges?.targets(options.chatToolsCollectionBadges, canDiscoverBadges);
        }
        if (vodCollection && !options.vodChatCollectionEnabled) {
            removeModeratorBox();
            vodCollection = null;
            panel.reset();
        }
        if (previous?.chatWelcomeMessageRemovalEnabled !== options.chatWelcomeMessageRemovalEnabled) {
            syncWelcomeMessageRemoval();
        }
        if (
            previous?.chatToolsModeratorBoxEnabled !== options.chatToolsModeratorBoxEnabled ||
            previous?.chatToolsMaxModeratorMessages !== options.chatToolsMaxModeratorMessages
        ) {
            store.configure({
                enabled: isModeratorBoxEnabled(),
                maximum: Number(options.chatToolsMaxModeratorMessages),
            });
        }
        if (
            previous?.chatTimestampEnabled !== options.chatTimestampEnabled ||
            previous?.chatToolsModeratorBoxHeight !== options.chatToolsModeratorBoxHeight
        ) {
            panel.configure({
                showTimestamp: options.chatTimestampEnabled,
                boxHeight: options.chatToolsModeratorBoxHeight,
            });
        }
        if (previous && CHAT_ROW_OPTIONS.every((key) => previous[key] === options[key])) {
            if (
                previous.chatWelcomeMessageRemovalEnabled !== options.chatWelcomeMessageRemovalEnabled ||
                previous.chatDonationMessagesHidden !== options.chatDonationMessagesHidden
            ) {
                if (!isFeatureEnabled()) uninstallRuntime();
                else if (observer) scheduleSync();
                else installRuntime();
            }
            return;
        }

        keywordPhrases = globalThis.CheeseSpannerSettings.getChatKeywordFilterRules(options).map((rule) => ({
            ...rule,
            phrase: rule.phrase.toLowerCase(),
        }));
        if (!isKeywordFilterEnabled()) {
            dirtyImmediateChatRows.clear();
            pendingChatParses = new WeakMap();
            // Other hidden rows still occupy native slots when just the keyword filter is switched off.
            if (hasCssFilters()) clearKeywordMarkers(document);
            else clearKeywordFilters();
            document.getElementById(KEYWORD_FILTER_STYLE_ID)?.remove();
        }
        if (!isFeatureEnabled()) {
            uninstallRuntime();
            return;
        }

        requestFullChatScan({ reparse: true });
        installRuntime();
        if (!isModeratorBoxEnabled() && !isVodCollectionEnabled()) {
            removeModeratorBox();
        }
        if (!needsImmediateChatRead()) clearRoleRechecks();
        if (!isBlindRevealEnabled()) {
            clearBlindSourceRechecks();
            removeAllBlindReveals();
            store.clearPageMessages();
        }
        syncImmediateChatRows();
    }

    function clearModeratorState() {
        vodCollection = null;
        store.clear();
        panel.reset();
    }

    function adoptObservedChatRoot(node) {
        if (chatRoot !== node) {
            clearBlindSourceRechecks();
            clearRoleRechecks();
            if (chatRoot) {
                clearPageOriginalCache();
                collectDetachedModeratorCandidates(new Set([chatRoot]));
                if (isBlindRevealEnabled()) removeAllBlindReveals(chatRoot);
                clearKeywordFilters(chatRoot);
                root.chatNicknameDisplay?.clearNativeRoles(chatRoot);
            }
            dirtyChatRows.clear();
            dirtyImmediateChatRows.clear();
            pendingChatParses = new WeakMap();
            pendingModeratorRows.clear();
            if (!node) {
                parsedChatRows = new WeakMap();
                forceReparseChatRows = true;
            }
            forceFullImmediateScan = true;
        }
        chatRoot = node;
        store.adoptRoot(node);
    }

    function ensureModeratorBox(rootEl) {
        if (isLiveRoute() && isModeratorBoxEnabled()) panel.mount(rootEl);
        else if (isVodCollectionEnabled() && rootEl.getAttribute("aria-hidden") !== "true")
            panel.mount(rootEl, currentVodCollection());
        else panel.remove();
    }

    const unbindOptions = bindFeatureOptions(applyOptions);
    function handleVisibilityChange() {
        if (pageHidden || stopIfContextLost() || !isFeatureEnabled()) return;
        if (
            document.hidden &&
            (isModeratorBoxEnabled() || featureOptions.vodChatCollectionEnabled || isBlindRevealEnabled())
        )
            return;
        if (document.hidden || !observer) installRuntime();
    }
    // A late MAIN bridge upgrades collection, keyword exceptions and nickname display together.
    function handlePageReady() {
        if (stopIfContextLost() || !observer || pageHidden || !isFeatureEnabled()) return;
        requestFullChatScan({ reparse: true });
        syncImmediateChatRows();
        scheduleSync();
    }
    function handleListLayoutReady() {
        if (isVodCollectionEnabled()) handlePageReady();
        else if (!stopIfContextLost() && observer && (isKeywordFilterEnabled() || hasCssFilters())) scheduleSync();
    }
    function handlePageHide(event) {
        pageHidden = true;
        uninstallRuntime({ preserveMessages: event.persisted === true && !vodCollection });
    }
    function handlePageShow() {
        pageHidden = false;
        if (!isFeatureEnabled()) return;
        if (routePath && routePath !== location.pathname) handlePageChange();
        installRuntime();
    }
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener(PAGE_READY_EVENT, handlePageReady);
    window.addEventListener(LIST_LAYOUT_READY_EVENT, handleListLayoutReady);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
    onReady(() => {
        if (isFeatureEnabled()) installRuntime();
    });
    Object.assign(namespace, {
        WELCOME_MESSAGE_STYLE_TEXT,
        watchFrameLayout,
        parseChatMessage,
        renderModeratorBox: ensureModeratorBox,
        syncBlindReveal,
    });
})();
