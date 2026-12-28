/**
 * features/followingTitleHistory.js — 라이브 시청 화면의 방송 제목과 팔로잉 본문의 라이브 카드에 이전 방제를
 *   다시보기와 같은 버튼·패널로 보여 준다.
 *
 * 동작 위치: isolated world, https://chzzk.naver.com/live/{channelId}의 방송 제목,
 *   https://chzzk.naver.com/following 본문의 라이브 카드.
 * 하는 일: 서비스 워커(shared/followingTitleCollector.js)가 1분마다 모은 방송별 제목 이력을 읽기만 한다.
 *   저장된 이전 방제가 있는 카드만 live-detail로 현재 라이브 ID를 확인하고(카드 제목·주소가 바뀌면 다시 확인),
 *   저장된 이력의 라이브 ID와 같을 때만 현재 제목을 뺀 이전 방제를 제목 오른쪽 버튼으로 시각과 함께 펼쳐 보여 준다.
 *   라이브 화면은 저장된 제목과 글자가 같은 방송 제목 요소를 찾아 그 뒤에 버튼을 두고, 그 요소의 제목 변경을 따라간다.
 *   확인값은 2분 동안만 쓰고 1분 30초가 지나면 미리 다시 확인한다. 만료된 뒤 확인 중·실패 구간에는 보여 주지 않는다.
 *   다른 방송의 제목은 보이지 않는다.
 * 수명주기: 옵션을 끄거나 라우트가 바뀌면 observer·listener·요청·UI를 정리하고, SPA 이동 후 재설치한다.
 * 옵션 키: followingTitleHistoryEnabled.
 * DOM 마커: #cheese-spanner-following-title-history-style/panel, #cheese-spanner-live-title-history,
 *   [data-bcfth-host], [data-bcfth-title], [data-bcfth-toggle].
 */
(() => {
    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        createThrottledDomSync,
        fetchJson,
        formatKstDateTime,
        formatKstTime,
        injectStyleOnce,
        isSameKstDate,
        normalizeChzzkChannelId,
        positionAnchoredPanel,
        startPageChangeDetection,
        startStorageChangeListener,
        storageGet,
    } = CheeseSpanner.utils;
    const { STORAGE_KEY, archiveKey, joinArchive, getPreviousRows, normalizeId, normalizeStore, normalizeTitle } =
        globalThis.CheeseSpannerFollowingTitleHistory;

    const STYLE_ID = "cheese-spanner-following-title-history-style";
    const PANEL_ID = "cheese-spanner-following-title-history-panel";
    const LIVE_WRAP_ID = "cheese-spanner-live-title-history";
    const HOST_ATTR = "data-bcfth-host";
    const TITLE_ATTR = "data-bcfth-title";
    const BUTTON_ATTR = "data-bcfth-toggle";
    const CHANNEL_ATTR = "data-bcfth-channel-id";
    const COUNT_ATTR = "data-bcfth-count";
    const LIVE_DETAIL_API_BASE = "https://api.chzzk.naver.com/service/v3/channels";
    const MAX_FETCH_CONCURRENCY = 3;
    const VERIFY_TTL_MS = 2 * 60 * 1000;
    // 같은 방송이면 유효기간 안에 새 확인이 끝나도록 미리 다시 확인해요. 만료로 버튼·열린 패널이 끊기지 않아요.
    const VERIFY_REFRESH_MS = 90 * 1000;
    const RETRY_COOLDOWN_MS = 15 * 1000;
    const FETCH_TIMEOUT_MS = 8000;
    // 라이브 화면 제목 요소는 실측 클래스가 없어 저장된 제목과 글자가 같은 요소만 써요(다시보기 이전 방제와 같은 방식).
    const LIVE_TITLE_SELECTOR = [
        "h1",
        "h2",
        "h3",
        "[class*='video_information_title']",
        "[class*='live_information'] [class*='title']",
        "[class*='live_title']",
        "[class*='liveTitle']",
    ].join(", ");
    const LIVE_TITLE_EXCLUDE_SELECTOR = `aside, nav, a[href], [class*='pzp'], #${PANEL_ID}, #${LIVE_WRAP_ID}`;
    const LIVE_SEARCH_THROTTLE_MS = 300;
    // 2026-11-04 bundle: the live scroll/mid-ad mini player (.chzzk_player.miniplayer) is fixed at z-index 1000,
    // the ad mini layers at 1001, the sidebar at 9999, #header at 10000 and the in-page PiP and modals at 20000.
    // The previous-title panel stays below all of them so it never covers the floating player or the header.
    const PANEL_Z_INDEX = 999;

    const storage = globalThis.chrome?.storage?.local;
    let unbindOptions = null;
    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let runtimeInstalled = false;
    let domObserver = null;
    let removePageChangeDetection = null;
    let removeStorageChangeListener = null;
    let syncFrame = 0;
    let runtimeGeneration = 0;
    let storeLoaded = false;
    let storeLoadPromise = null;
    let storeRevision = 0;
    let storeEntries = new Map();
    let pendingStore;
    let archives = new Map();
    let activeChannelId = "";
    let lastCardSyncAt = 0;
    let nextCardCheckAt = 0;
    let liveTitleEl = null;
    let liveTimer = 0;
    let liveSearchSync = null;
    const fetchQueue = new Map();
    const fetchControllers = new Map();
    const lastFetches = new Map();
    const verifiedLives = new Map();
    const panelRenderKeys = new WeakMap();
    const followingButtonLinks = new WeakMap();
    let followingCards = new Map();

    const stopIfContextLost = createContextLossGuard(() => {
        teardownRuntime();
        unbindOptions?.();
    });

    function isEnabled() {
        return Boolean(featureOptions.followingTitleHistoryEnabled && storage && !stopIfContextLost());
    }

    function isFollowingRoute() {
        return location.pathname.replace(/\/+$/, "") === "/following";
    }

    function getLiveRouteChannelId() {
        const match = location.pathname.match(/^\/live\/([^/]+)\/?$/);
        try {
            return normalizeChzzkChannelId(match ? decodeURIComponent(match[1]) : "");
        } catch (_) {
            return "";
        }
    }

    function isSupportedRoute() {
        return isFollowingRoute() || Boolean(getLiveRouteChannelId());
    }

    function extractChannelId(href) {
        try {
            const url = new URL(href, location.origin);
            const match = url.origin === location.origin ? url.pathname.match(/^\/live\/([^/?#]+)\/?$/) : null;
            return normalizeChzzkChannelId(match ? decodeURIComponent(match[1]) : "");
        } catch (_) {
            return "";
        }
    }

    function invalidateStore(raw) {
        storeRevision += 1;
        storeLoadPromise = null;
        storeLoaded = false;
        pendingStore = raw;
        storeEntries.clear();
        followingCards.clear();
        fetchQueue.clear();
    }

    async function readStore(revision) {
        const raw = pendingStore ?? (await storageGet(storage, STORAGE_KEY))?.[STORAGE_KEY];
        if (revision !== storeRevision) return;
        const live = getLiveRouteChannelId();
        const entries = normalizeStore(raw).entries.filter((entry) => !live || entry.channelId === live);
        const used = new Map();
        const current = new Map();
        const needed = [];
        function useArchive(entry, archive) {
            const full = joinArchive(entry, archive);
            if (!full) return false;
            current.set(entry.channelId, full);
            used.set(archiveKey(entry), archive);
            return true;
        }
        // 목록 변경만 도착한 경우에도 같은 위치의 다른 방송·이력 번호를 다시 읽는다.
        for (const entry of entries) {
            if (!entry.archive) current.set(entry.channelId, entry);
            else if (!useArchive(entry, archives.get(archiveKey(entry)))) needed.push(entry);
        }
        if (needed.length) {
            const loaded = await storageGet(storage, needed.map(archiveKey));
            if (revision !== storeRevision) return;
            for (const entry of needed) useArchive(entry, loaded[archiveKey(entry)]);
        }
        archives = used;
        storeEntries = current;
        pendingStore = undefined;
        storeLoaded = true;
    }

    function loadStore() {
        if (!storage || storeLoaded) return Promise.resolve();
        if (storeLoadPromise) return storeLoadPromise;

        // 읽는 사이 변경 알림으로 더 새 값이 들어왔으면 늦게 도착한 읽기 결과로 되돌리지 않아요.
        const request = readStore(storeRevision).finally(() => {
            if (storeLoadPromise === request) storeLoadPromise = null;
        });
        storeLoadPromise = request;
        return request;
    }

    function getMainRoot() {
        return document.querySelector("main, [role='main'], #layout-body");
    }

    function getTitleText(element) {
        if (!(element instanceof HTMLElement)) return "";
        if (!element.firstElementChild) return normalizeTitle(element.textContent);
        const clone = element.cloneNode(true);
        clone.querySelectorAll(`.blind, [aria-hidden="true"], [${BUTTON_ATTR}]`).forEach((node) => node.remove());
        return normalizeTitle(clone.textContent || "");
    }

    function isTitleLink(link, card) {
        if (!(link instanceof HTMLAnchorElement) || !(card instanceof HTMLElement)) return false;
        if (/title/i.test(String(link.className || ""))) return true;
        if (link.querySelector("img, picture, video")) return false;
        const href = link.getAttribute("href") || "";
        const matchingLinks = Array.from(card.querySelectorAll("a[href]")).filter(
            (candidate) => candidate.getAttribute("href") === href
        );
        return matchingLinks.length > 1;
    }

    function collectCandidates() {
        const byChannel = new Map();
        if (!isFollowingRoute() || !storeEntries.size) return byChannel;
        const root = getMainRoot();
        if (!(root instanceof HTMLElement)) return byChannel;
        for (const link of root.querySelectorAll("a[href*='/live/']")) {
            const channelId = extractChannelId(link.getAttribute("href") || "");
            if (!storeEntries.has(channelId)) continue;
            const card = link.closest("li, [role='listitem']");
            if (!(card instanceof HTMLElement) || !isTitleLink(link, card)) continue;
            const title = getTitleText(link);
            if (!title) continue;
            byChannel.set(channelId, { card, channelId, link, title });
        }
        return byChannel;
    }

    function formatSeenRange(row) {
        const first = Number(row.firstSeenAt) || 0;
        const last = Number(row.lastSeenAt) || 0;
        if (first > 0 && last > 0 && first !== last) {
            return isSameKstDate(first, last)
                ? `${formatKstDateTime(first)}-${formatKstTime(last)}`
                : `${formatKstDateTime(first)} - ${formatKstDateTime(last)}`;
        }
        return first > 0 || last > 0 ? formatKstDateTime(first || last) : "기록 시각 없음";
    }

    function getPanel() {
        const panel = document.getElementById(PANEL_ID);
        return panel instanceof HTMLElement ? panel : null;
    }

    function setButtonExpanded(button, expanded) {
        const count = Number(button.getAttribute(COUNT_ATTR)) || 0;
        const label = expanded ? "이전 방제 접기" : `이전 방제 ${count}개 보기`;
        if (button.getAttribute("aria-expanded") !== String(expanded)) {
            button.setAttribute("aria-expanded", String(expanded));
        }
        if (button.getAttribute("aria-label") !== label) button.setAttribute("aria-label", label);
        if (button.title !== label) button.title = label;
    }

    function closePanel() {
        activeChannelId = "";
        for (const button of document.querySelectorAll(`[${BUTTON_ATTR}]`)) setButtonExpanded(button, false);
        const panel = getPanel();
        if (panel) panel.hidden = true;
    }

    // 2026-11-04 bundle: #header is CHZZK's fixed top bar (60px, z-index 10000). The visible area starts below it.
    function getVisibleTop() {
        const rect = document.getElementById("header")?.getBoundingClientRect();
        return rect && rect.height > 0 ? Math.max(0, rect.bottom) : 0;
    }

    // 2026-11-04 bundle: aside#sidebar is fixed, z-index 9999, 82px wide (240px expanded), at left:0 or, with the
    // extension's right placement (panelResize.js), at right:0. The panel sits below it, so the visible area ends at
    // the sidebar's inner edge on whichever side it is. The narrow-window overlay sidebar (z-index 20000 with a dim)
    // covers the whole page and needs no avoidance.
    function getVisibleSpan(viewportWidth) {
        const rect = document.getElementById("sidebar")?.getBoundingClientRect();
        if (!rect || !(rect.width > 0) || rect.right <= 0 || rect.left >= viewportWidth)
            return { left: 0, right: viewportWidth };
        return rect.left + rect.width / 2 < viewportWidth / 2
            ? { left: Math.max(0, rect.right), right: viewportWidth }
            : { left: 0, right: Math.min(viewportWidth, rect.left) };
    }

    // An unmeasured (0x0) button keeps the earlier placement; a measured one under the header or outside the
    // viewport means the panel has lost its anchor (2026-11-04: it stayed pinned at top:12px over the header).
    function isAnchorOutOfView(rect, viewportHeight, visibleTop, span) {
        if (!(rect.width > 0 || rect.height > 0)) return false;
        return (
            rect.bottom <= visibleTop ||
            rect.top >= viewportHeight ||
            rect.right <= span.left ||
            rect.left >= span.right
        );
    }

    function positionPanel(button, panel) {
        if (!(button instanceof HTMLElement) || !(panel instanceof HTMLElement) || panel.hidden) return;
        const buttonRect = button.getBoundingClientRect();
        const viewportWidth = Math.max(document.documentElement.clientWidth || 0, window.innerWidth || 0);
        const viewportHeight = Math.max(document.documentElement.clientHeight || 0, window.innerHeight || 0);
        const visibleTop = getVisibleTop();
        const span = getVisibleSpan(viewportWidth);
        // Same rule as the replay previous-title panel: once its button scrolls away, the panel closes instead of
        // floating detached over the header or the live scroll mini player.
        if (isAnchorOutOfView(buttonRect, viewportHeight, visibleTop, span)) {
            closePanel();
            return;
        }
        const margin = 12;
        const minLeft = Math.max(margin, span.left + 6);
        const maxRight = Math.min(viewportWidth - margin, span.right - 6);
        const maxWidth = Math.max(220, Math.min(760, maxRight - minLeft));
        if (panel.style.maxWidth !== `${maxWidth}px`) panel.style.maxWidth = `${maxWidth}px`;
        const { left, top } = positionAnchoredPanel(panel, buttonRect, {
            minLeft,
            maxRight,
            minTop: Math.max(margin, visibleTop + 6),
            maxBottom: viewportHeight - margin,
            fallbackWidth: Math.min(560, maxWidth),
            alignRight: true,
        });
        panel.style.setProperty("--bcfth-left", `${Math.round(left)}px`);
        panel.style.setProperty("--bcfth-top", `${Math.round(top)}px`);
    }

    function renderPanel(button, entry, currentTitle) {
        const rows = getPreviousRows(entry, currentTitle);
        if (!rows.length) {
            closePanel();
            return;
        }

        let panel = getPanel();
        if (!panel) {
            panel = document.createElement("div");
            panel.id = PANEL_ID;
            panel.hidden = true;
            panel.setAttribute("role", "region");
            panel.setAttribute("aria-label", "이전 방제");
            document.body.appendChild(panel);
        }

        // 열린 패널은 화면 동기화마다 다시 불려요. 같은 내용이면 다시 그리지 않아야 자기 변경이 본문 관찰을 깨워
        // 매 프레임 다시 그리는 반복이 생기지 않고, 펼친 제목을 선택할 수도 있어요(다시보기 이전 방제와 같은 방식).
        const renderKey = JSON.stringify(rows.map((row) => [row.title, row.firstSeenAt, row.lastSeenAt]));
        if (panelRenderKeys.get(panel) !== renderKey) {
            const fragment = document.createDocumentFragment();
            for (const row of rows) {
                const item = document.createElement("div");
                item.className = "bcfth-row";
                const time = document.createElement("span");
                time.className = "bcfth-time";
                time.textContent = formatSeenRange(row);
                const title = document.createElement("strong");
                title.className = "bcfth-title";
                title.textContent = row.title;
                item.append(time, title);
                fragment.appendChild(item);
            }
            panel.replaceChildren(fragment);
            panelRenderKeys.set(panel, renderKey);
        }
        panel.hidden = false;
        positionPanel(button, panel);
    }

    function clearHostIfUnused(host) {
        if (!(host instanceof HTMLElement) || host.querySelector(`[${BUTTON_ATTR}]`)) return;
        host.removeAttribute(HOST_ATTR);
        host.querySelectorAll(`[${TITLE_ATTR}]`).forEach((title) => title.removeAttribute(TITLE_ATTR));
    }

    function findCandidateButton(host, channelId) {
        if (!(host instanceof HTMLElement)) return null;
        return (
            Array.from(host.querySelectorAll(`[${BUTTON_ATTR}]`)).find(
                (button) => button.getAttribute(CHANNEL_ATTR) === channelId
            ) || null
        );
    }

    function removeCandidateButton(candidate) {
        const host = candidate.link.parentElement;
        const button = findCandidateButton(host, candidate.channelId);
        if (button?.getAttribute("aria-expanded") === "true") closePanel();
        button?.remove();
        clearHostIfUnused(host);
    }

    function renderCandidate(candidate, entry) {
        const rows = getPreviousRows(entry, candidate.title);
        if (!rows.length) {
            removeCandidateButton(candidate);
            return;
        }

        const host = candidate.link.parentElement;
        if (!(host instanceof HTMLElement)) return;
        if (host.getAttribute(HOST_ATTR) !== "1") host.setAttribute(HOST_ATTR, "1");
        if (candidate.link.getAttribute(TITLE_ATTR) !== "1") candidate.link.setAttribute(TITLE_ATTR, "1");

        let button = findCandidateButton(host, candidate.channelId);
        if (!(button instanceof HTMLButtonElement)) {
            button?.remove();
            // 치지직이 같은 제목 링크의 주소만 다른 채널로 바꿨을 수 있어요. 만든 때의 채널을 쓰기 전에 다시 읽어요.
            button = createToggleButton(candidate.channelId, {
                isCurrent: (toggle) => isCandidateCurrent(candidate, toggle),
                readTitle: () => getTitleText(candidate.link),
            });
            followingButtonLinks.set(button, candidate.link);
            candidate.link.insertAdjacentElement("afterend", button);
        }
        syncToggle(button, candidate, entry, rows.length);
    }

    function createToggleButton(channelId, { isCurrent, readTitle }) {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute(BUTTON_ATTR, "1");
        button.setAttribute(CHANNEL_ATTR, channelId);
        button.innerHTML = '<span class="bcfth-chevron" aria-hidden="true"></span>';
        // 방송 화면에서는 치지직이 Space를 재생 단축키로 가져가 버튼 대신 영상이 멈췄어요(2026-10-20 실측).
        // 버튼에 초점이 있을 때 Enter·Space는 여기서 직접 처리하고 페이지로 넘기지 않아요.
        button.addEventListener("keydown", (event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) button.click();
        });
        button.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!isCurrent(button)) {
                closePanel();
                scheduleSync();
                return;
            }
            const shouldOpen = activeChannelId !== channelId || button.getAttribute("aria-expanded") !== "true";
            closePanel();
            if (!shouldOpen) return;
            const title = readTitle();
            const verifiedEntry = getVerifiedEntry(channelId, title);
            if (!verifiedEntry) {
                scheduleSync();
                return;
            }
            activeChannelId = channelId;
            setButtonExpanded(button, true);
            renderPanel(button, verifiedEntry, title);
        });
        return button;
    }

    function syncToggle(button, candidate, entry, count) {
        if (button.getAttribute("aria-controls") !== PANEL_ID) button.setAttribute("aria-controls", PANEL_ID);
        if (button.getAttribute(COUNT_ATTR) !== String(count)) button.setAttribute(COUNT_ATTR, String(count));
        setButtonExpanded(button, activeChannelId === candidate.channelId);
        if (activeChannelId === candidate.channelId) renderPanel(button, entry, candidate.title);
    }

    function isCandidateCurrent(candidate, button) {
        return (
            candidate.link.isConnected &&
            button.parentElement === candidate.link.parentElement &&
            extractChannelId(candidate.link.getAttribute("href") || "") === candidate.channelId
        );
    }

    // 시계가 뒤로 간 확인값도 지금 방송의 근거로 쓰지 않아요.
    function verificationAge(verified, now = Date.now()) {
        const age = now - verified.verifiedAt;
        return age >= 0 ? age : Infinity;
    }

    // 지금 카드 제목으로 2분 안에 확인한 live-detail 라이브 ID가 저장된 이력의 라이브 ID와 같을 때만 그 이력을 써요.
    // 만료된 확인값은 다시 확인하는 중이거나 확인이 실패해도 지금 방송의 근거가 아니에요.
    function getVerifiedEntry(channelId, title) {
        const verified = verifiedLives.get(channelId);
        const entry = storeEntries.get(channelId);
        if (!verified || !entry || verificationAge(verified) > VERIFY_TTL_MS) return null;
        return verified.title === title && verified.liveId === entry.liveId ? entry : null;
    }

    // 카드의 채널이 지금 어떤 방송인지만 확인해요. 제목은 서비스 워커가 모은 이력을 쓰고 여기서 저장하지 않아요.
    // 같은 채널이 방송을 다시 켜면 카드 제목이 먼저 바뀔 수 있고, 같은 제목으로 다시 켜도 2분 안에 다시 확인해요.
    function shouldVerify(candidate) {
        const verified = verifiedLives.get(candidate.channelId);
        if (!verified || verified.title !== candidate.title) return true;
        if (verificationAge(verified) > VERIFY_REFRESH_MS) return true;
        const entryLiveId = storeEntries.get(candidate.channelId)?.liveId || "";
        return Boolean(entryLiveId) && entryLiveId !== verified.liveId && entryLiveId !== verified.entryLiveId;
    }

    function queueVerification(candidate) {
        if (!shouldVerify(candidate) || fetchControllers.has(candidate.channelId)) return;
        // 실패한 확인만 잠시 쉬어요. 성공한 뒤 저장된 라이브 ID가 바뀐 경우는 바로 한 번 다시 확인해요.
        const last = lastFetches.get(candidate.channelId);
        const verifiedAt = verifiedLives.get(candidate.channelId)?.verifiedAt || 0;
        if (last && last.requestedAt > verifiedAt && Date.now() - last.requestedAt < RETRY_COOLDOWN_MS) return;
        fetchQueue.set(candidate.channelId, candidate);
        pumpFetchQueue();
    }

    function pumpFetchQueue() {
        if (!storeLoaded || !runtimeInstalled || !isEnabled() || !isSupportedRoute()) return;
        while (fetchControllers.size < MAX_FETCH_CONCURRENCY && fetchQueue.size) {
            const [channelId, candidate] = fetchQueue.entries().next().value;
            fetchQueue.delete(channelId);
            verifyCandidate(candidate);
        }
    }

    function verifyCandidate(candidate) {
        const generation = runtimeGeneration;
        const controller = new AbortController();
        const entryLiveId = storeEntries.get(candidate.channelId)?.liveId || "";
        fetchControllers.set(candidate.channelId, controller);
        lastFetches.set(candidate.channelId, { requestedAt: Date.now() });

        fetchJson(`${LIVE_DETAIL_API_BASE}/${encodeURIComponent(candidate.channelId)}/live-detail`, {
            monitorFeature: "방제 이력",
            signal: controller.signal,
            timeoutMs: FETCH_TIMEOUT_MS,
        })
            .then((json) => {
                if (generation !== runtimeGeneration || controller.signal.aborted) return;
                const liveId = normalizeId(json?.content?.liveId);
                if (!liveId) return;
                verifiedLives.set(candidate.channelId, {
                    liveId,
                    entryLiveId,
                    title: candidate.title,
                    verifiedAt: Date.now(),
                });
                syncVerifiedCandidate(candidate);
            })
            .catch(() => {})
            .finally(() => {
                // 껐다 다시 켠 뒤의 새 요청은 이전 요청의 종료 처리와 무관하다.
                if (fetchControllers.get(candidate.channelId) !== controller) return;
                fetchControllers.delete(candidate.channelId);
                pumpFetchQueue();
            });
    }

    // 저장된 제목과 글자가 같은 방송 제목 요소 중 다른 일치 요소를 품지 않은 가장 안쪽 요소를 골라요.
    // 사이드바·링크·플레이어 안의 같은 글자는 다른 채널 카드이거나 화면 위 겹침이라 쓰지 않아요.
    function findLiveTitleElement(entry) {
        const titles = new Set(entry.titleHistory.map((row) => row.title));
        const matches = [];
        for (const element of document.querySelectorAll(LIVE_TITLE_SELECTOR)) {
            if (!(element instanceof HTMLElement) || element.closest(LIVE_TITLE_EXCLUDE_SELECTOR)) continue;
            if (titles.has(getTitleText(element))) matches.push(element);
        }
        return (
            matches.find((element) => !matches.some((other) => other !== element && element.contains(other))) || null
        );
    }

    function isLiveTitleCurrent(channelId, button) {
        const wrap = document.getElementById(LIVE_WRAP_ID);
        return (
            getLiveRouteChannelId() === channelId &&
            liveTitleEl instanceof HTMLElement &&
            liveTitleEl.isConnected &&
            wrap?.previousElementSibling === liveTitleEl &&
            button.parentElement === wrap
        );
    }

    function removeLiveToggle() {
        const wrap = document.getElementById(LIVE_WRAP_ID);
        if (!wrap) return;
        if (wrap.querySelector(`[${BUTTON_ATTR}][aria-expanded="true"]`)) closePanel();
        wrap.remove();
    }

    function renderLiveToggle(candidate, entry) {
        const rows = getPreviousRows(entry, candidate.title);
        let wrap = document.getElementById(LIVE_WRAP_ID);
        if (!(wrap instanceof HTMLElement)) {
            wrap?.remove();
            wrap = document.createElement("span");
            wrap.id = LIVE_WRAP_ID;
        }
        if (wrap.previousElementSibling !== liveTitleEl) liveTitleEl.insertAdjacentElement("afterend", wrap);

        let button = wrap.querySelector(`[${BUTTON_ATTR}]`);
        if (!(button instanceof HTMLButtonElement) || button.getAttribute(CHANNEL_ATTR) !== candidate.channelId) {
            if (button?.getAttribute("aria-expanded") === "true") closePanel();
            button?.remove();
            button = createToggleButton(candidate.channelId, {
                isCurrent: (toggle) => isLiveTitleCurrent(candidate.channelId, toggle),
                readTitle: () => getTitleText(liveTitleEl),
            });
            wrap.appendChild(button);
        }
        syncToggle(button, candidate, entry, rows.length);
    }

    function clearLiveTimer() {
        if (liveTimer) clearTimeout(liveTimer);
        liveTimer = 0;
    }

    // 갱신·만료·실패 후 재시도 중 가장 이른 시각이다. 다음 확인이 없으면 Infinity를 반환한다.
    function nextVerificationAt(channelId, now) {
        const verifiedAt = verifiedLives.get(channelId)?.verifiedAt || 0;
        const requestedAt = lastFetches.get(channelId)?.requestedAt || 0;
        const deadlines = [
            verifiedAt && verifiedAt + VERIFY_REFRESH_MS + 1,
            verifiedAt && verifiedAt + VERIFY_TTL_MS + 1,
            requestedAt > verifiedAt && requestedAt + RETRY_COOLDOWN_MS + 1,
        ].filter((time) => time && time > now);
        return Math.min(...deadlines);
    }

    // 라이브 화면은 카드 목록처럼 화면 변경이 이어지지 않아 한 번만 예약해요.
    function scheduleLiveTimer(channelId) {
        clearLiveTimer();
        const now = Date.now();
        const next = nextVerificationAt(channelId, now);
        if (!Number.isFinite(next) || next <= now) return;
        liveTimer = setTimeout(() => {
            liveTimer = 0;
            scheduleSync();
        }, next - now);
    }

    function syncLiveTitle() {
        const channelId = getLiveRouteChannelId();
        const entry = storeEntries.get(channelId);
        if (!entry) {
            liveTitleEl = null;
            clearLiveTimer();
            removeLiveToggle();
            return;
        }
        // 한 번 찾은 제목 요소는 글자가 저장된 제목과 달라져도(방제 변경) 계속 따라가요.
        if (!(liveTitleEl instanceof HTMLElement) || !liveTitleEl.isConnected) {
            liveTitleEl = findLiveTitleElement(entry);
        }
        const title = getTitleText(liveTitleEl);
        // 저장된 이전 방제가 없으면 버튼을 만들 수 없으니 방송 확인 요청도 보내지 않아요.
        if (!title || !getPreviousRows(entry, title).length) {
            clearLiveTimer();
            removeLiveToggle();
            return;
        }
        const candidate = { channelId, title };
        const verifiedEntry = getVerifiedEntry(channelId, title);
        if (verifiedEntry) renderLiveToggle(candidate, verifiedEntry);
        else removeLiveToggle();
        queueVerification(candidate);
        scheduleLiveTimer(channelId);
    }

    // 라이브 화면은 채팅이 계속 바뀌어요. 찾은 제목 요소와 그 자리의 변경만 받고, 아직 못 찾았을 때만 묶어서 다시 찾아요.
    function handleLiveMutations(mutations) {
        const entry = storeEntries.get(getLiveRouteChannelId());
        if (!entry) return;
        if (liveTitleEl instanceof HTMLElement && liveTitleEl.isConnected) {
            const wrap = document.getElementById(LIVE_WRAP_ID);
            if (
                (wrap && wrap.previousElementSibling !== liveTitleEl) ||
                mutations.some(
                    (mutation) => liveTitleEl.contains(mutation.target) || mutation.target === liveTitleEl.parentElement
                )
            ) {
                scheduleSync();
            }
            return;
        }
        // 저장된 제목이 하나뿐이면 그 제목을 보이는 요소에는 이전 방제가 없어요. 다음 수집에서 줄이 늘면 다시 찾아요.
        if (entry.titleHistory.length > 1 || liveTitleEl) liveSearchSync?.();
    }

    async function syncCandidates() {
        if (!runtimeInstalled || !isEnabled() || !isSupportedRoute()) {
            cleanupUi();
            return;
        }

        try {
            await loadStore();
        } catch (error) {
            console.warn("[Cheese Spanner] 팔로잉 방제 이력 로드 실패", error);
            if (!storeLoaded) cleanupUi();
            return;
        }
        if (!storeLoaded || !runtimeInstalled || !isEnabled() || !isSupportedRoute()) return;

        if (isFollowingRoute()) syncFollowingCards();
        else syncLiveTitle();

        if (activeChannelId && !document.querySelector(`[${BUTTON_ATTR}][aria-expanded="true"]`)) closePanel();
    }

    function syncVerifiedCandidate(candidate) {
        // 응답마다 다른 카드까지 다시 읽지 않는다. 마지막 응답에서만 목록 전체의 다음 확인 시각을 갱신한다.
        const { channelId, link } = candidate;
        if (syncFrame) return;
        if (!link || document.hidden || activeChannelId || !isFollowingRoute() || !storeLoaded || !isEnabled()) {
            scheduleSync();
            return;
        }
        const lastResponse = fetchControllers.size === 1 && !fetchQueue.size;
        if (
            lastResponse ||
            followingCards.get(channelId)?.link !== link ||
            !link.isConnected ||
            !candidate.card.contains(link) ||
            extractChannelId(link.getAttribute("href")) !== channelId ||
            getTitleText(link) !== candidate.title ||
            shouldVerify(candidate)
        ) {
            scheduleSync();
            return;
        }
        const entry = getVerifiedEntry(channelId, candidate.title);
        if (entry) renderCandidate(candidate, entry);
        else removeCandidateButton(candidate);
    }

    function syncFollowingCards() {
        lastCardSyncAt = Date.now();
        nextCardCheckAt = Infinity;
        followingCards = collectCandidates();
        // 복제된 버튼에는 클릭 처리가 없고, 제목 링크가 교체되면 기존 처리는 이전 링크를 참조한다.
        for (const button of document.querySelectorAll(`[${BUTTON_ATTR}]`)) {
            const host = button.parentElement;
            const candidate = followingCards.get(button.getAttribute(CHANNEL_ATTR));
            if (
                !candidate ||
                candidate.link.parentElement !== host ||
                followingButtonLinks.get(button) !== candidate.link
            ) {
                if (button.getAttribute("aria-expanded") === "true") closePanel();
                button.remove();
                clearHostIfUnused(host);
            }
        }

        for (const candidate of followingCards.values()) {
            // 저장된 이전 방제가 없으면 버튼을 만들 수 없으니 방송 확인 요청도 보내지 않아요.
            if (!getPreviousRows(storeEntries.get(candidate.channelId), candidate.title).length) {
                removeCandidateButton(candidate);
                continue;
            }
            const entry = getVerifiedEntry(candidate.channelId, candidate.title);
            if (entry) renderCandidate(candidate, entry);
            else removeCandidateButton(candidate);
            queueVerification(candidate);
            // 대기 중인 요청은 실제로 시작해야 재시도 시각을 알 수 있다.
            nextCardCheckAt = fetchQueue.has(candidate.channelId)
                ? 0
                : Math.min(nextCardCheckAt, nextVerificationAt(candidate.channelId, lastCardSyncAt));
        }
    }

    function scheduleSync() {
        if (syncFrame || stopIfContextLost()) return;
        syncFrame = requestAnimationFrame(() => {
            syncFrame = 0;
            syncCandidates();
        });
    }

    function cleanupUi() {
        followingCards.clear();
        closePanel();
        liveTitleEl = null;
        clearLiveTimer();
        document.getElementById(LIVE_WRAP_ID)?.remove();
        document.querySelectorAll(`[${BUTTON_ATTR}]`).forEach((button) => button.remove());
        document.querySelectorAll(`[${HOST_ATTR}]`).forEach((host) => host.removeAttribute(HOST_ATTR));
        document.querySelectorAll(`[${TITLE_ATTR}]`).forEach((title) => title.removeAttribute(TITLE_ATTR));
        getPanel()?.remove();
    }

    function abortFetches() {
        fetchQueue.clear();
        for (const controller of fetchControllers.values()) controller.abort();
        fetchControllers.clear();
    }

    function handlePageChange() {
        runtimeGeneration += 1;
        invalidateStore();
        archives.clear();
        // 확인한 방송은 2분 동안 유효해 팔로잉을 잠시 떠났다 돌아와도 다시 묻지 않아요. 지난 확인만 버려요.
        const now = Date.now();
        for (const [channelId, verified] of verifiedLives) {
            if (verificationAge(verified, now) > VERIFY_TTL_MS) verifiedLives.delete(channelId);
        }
        lastFetches.clear();
        abortFetches();
        cleanupUi();
        scheduleSync();
    }

    function handleViewportChange() {
        if (!activeChannelId) return;
        const button = document.querySelector(`[${BUTTON_ATTR}][aria-expanded="true"]`);
        const panel = getPanel();
        if (button instanceof HTMLElement && panel) positionPanel(button, panel);
    }

    function handleStorageChange(changes, areaName) {
        if (areaName !== "local" || !changes[STORAGE_KEY]) return;
        if (!isSupportedRoute()) return;
        // 시각만 바뀌면 이전 제목을 다시 읽지 않는다. 숨긴 탭은 다음 렌더링에서 최신 목록만 처리한다.
        for (const key of archives.keys()) if (changes[key]) archives.delete(key);
        invalidateStore(changes[STORAGE_KEY].newValue ?? {});
        scheduleSync();
    }

    function injectStyles() {
        // Colors, radii, shadow and Pretendard come from shared/uiTheme.js (--bct-*), which follows CHZZK's root theme.
        CheeseSpanner.utils.ensureUiTheme?.();
        injectStyleOnce(
            STYLE_ID,
            `
[${HOST_ATTR}="1"]{position:relative!important}
[${TITLE_ATTR}="1"]{box-sizing:border-box!important;padding-right:30px!important}
#${LIVE_WRAP_ID}{position:relative;display:inline-flex;flex:0 0 auto;align-self:center;width:24px;height:24px;margin-left:8px;vertical-align:middle;line-height:1;z-index:20}
[${BUTTON_ATTR}="1"]{
  position:absolute;top:0;right:0;z-index:2;display:inline-flex;align-items:center;justify-content:center;
  width:24px;height:24px;min-width:24px;margin:0;padding:0;border:1px solid var(--bct-border-alpha);
  border-radius:var(--bct-radius-full);color:var(--bct-text);background:var(--bct-surface-weak);
  font:inherit;font-size:0;line-height:1;cursor:pointer
}
[${BUTTON_ATTR}="1"]:hover{background-image:linear-gradient(var(--bct-hover),var(--bct-hover))}
[${BUTTON_ATTR}="1"]:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:2px}
[${BUTTON_ATTR}="1"][aria-expanded="true"]{color:var(--bct-brand-text);background-color:var(--bct-brand-weak);border-color:var(--bct-brand-border)}
[${BUTTON_ATTR}="1"] .bcfth-chevron{display:block;width:7px;height:7px;margin-top:-3px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:rotate(45deg);transition:transform 120ms ease,margin-top 120ms ease}
[${BUTTON_ATTR}="1"][aria-expanded="true"] .bcfth-chevron{margin-top:3px;transform:rotate(225deg)}
#${PANEL_ID}{position:fixed;left:var(--bcfth-left,12px);top:var(--bcfth-top,12px);z-index:${PANEL_Z_INDEX};display:grid;width:max-content;max-width:min(760px,calc(100vw - 24px));max-height:min(360px,calc(100vh - 24px));overflow:auto;margin:0;padding:6px 8px;border:1px solid var(--bct-border);border-radius:var(--bct-radius-lg);color:var(--bct-text);background:var(--bct-surface);box-shadow:var(--bct-shadow);font-family:var(--bct-font);box-sizing:border-box}
#${PANEL_ID}[hidden]{display:none!important}
#${PANEL_ID} .bcfth-row{display:grid;grid-template-columns:max-content max-content;gap:12px;align-items:center;min-width:0;padding:5px 0;border-top:1px solid var(--bct-border-weaker)}
#${PANEL_ID} .bcfth-row:first-child{border-top:0;padding-top:0}
#${PANEL_ID} .bcfth-time,#${PANEL_ID} .bcfth-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#${PANEL_ID} .bcfth-time{color:var(--bct-text-muted);font-size:12px;font-weight:600}
#${PANEL_ID} .bcfth-title{display:block;max-width:min(560px,calc(100vw - 190px));color:var(--bct-text);font-size:13px;font-weight:700}
@media(max-width:720px){#${PANEL_ID} .bcfth-row{grid-template-columns:max-content minmax(0,1fr);gap:8px}#${PANEL_ID} .bcfth-title{max-width:calc(100vw - 150px)}}
`
        );
    }

    function isOwnToggleInsertion(mutation) {
        if (mutation.type !== "childList" || mutation.removedNodes.length || mutation.addedNodes.length !== 1)
            return false;
        const link = followingButtonLinks.get(mutation.addedNodes[0]);
        return link?.parentElement === mutation.target;
    }

    function isTextOutsideLink(mutation) {
        if (mutation.type === "attributes") return false;
        if (
            mutation.type === "childList" &&
            [...mutation.addedNodes, ...mutation.removedNodes].some((node) => node.nodeType !== Node.TEXT_NODE)
        )
            return false;
        const parent = mutation.type === "characterData" ? mutation.target.parentElement : mutation.target;
        return parent instanceof Element && !parent.closest("a");
    }

    function installRuntime() {
        if (runtimeInstalled) return;
        runtimeInstalled = true;
        runtimeGeneration += 1;
        injectStyles();
        liveSearchSync = createThrottledDomSync(syncCandidates, LIVE_SEARCH_THROTTLE_MS, "방제 이력");
        removePageChangeDetection = startPageChangeDetection(handlePageChange);
        domObserver = createMutationObserverSync({
            feature: "방제 이력",
            onMutations(mutations) {
                if (stopIfContextLost()) return;
                if (!isFollowingRoute()) {
                    if (getLiveRouteChannelId()) handleLiveMutations(mutations);
                    return;
                }
                // 새로 만든 버튼과 제목 밖 시청자 수만 바뀌었다면 본문은 그대로다.
                // 열린 패널의 위치와 갱신·재시도 시각이 된 방송 확인은 유지한다.
                if (mutations.every(isOwnToggleInsertion)) return;
                const now = Date.now();
                const sidebar = document.getElementById("sidebar");
                if (
                    storeLoaded &&
                    !activeChannelId &&
                    now >= lastCardSyncAt &&
                    now < nextCardCheckAt &&
                    mutations.every((mutation) => sidebar?.contains(mutation.target) || isTextOutsideLink(mutation))
                )
                    return;
                // 제목은 그대로 두고 링크 주소만 다른 채널로 바뀌어도 이전 채널의 버튼·패널을 정리해야 해요.
                if (
                    mutations.some(
                        (mutation) =>
                            mutation.type === "childList" ||
                            mutation.type === "characterData" ||
                            (mutation.type === "attributes" && mutation.target instanceof HTMLAnchorElement)
                    )
                ) {
                    scheduleSync();
                }
            },
            onBodyReady: scheduleSync,
            options: {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: ["href"],
            },
        });
        removeStorageChangeListener = startStorageChangeListener(handleStorageChange, "local");
        window.addEventListener("resize", handleViewportChange, true);
        window.addEventListener("scroll", handleViewportChange, true);
        scheduleSync();
    }

    function teardownRuntime() {
        if (!runtimeInstalled) return;
        runtimeInstalled = false;
        runtimeGeneration += 1;
        if (syncFrame) cancelAnimationFrame(syncFrame);
        syncFrame = 0;
        liveSearchSync?.cancel();
        liveSearchSync = null;
        abortFetches();
        domObserver?.disconnectAll?.();
        domObserver?.disconnect();
        domObserver = null;
        removePageChangeDetection?.();
        removePageChangeDetection = null;
        removeStorageChangeListener?.();
        removeStorageChangeListener = null;
        window.removeEventListener("resize", handleViewportChange, true);
        window.removeEventListener("scroll", handleViewportChange, true);
        verifiedLives.clear();
        lastFetches.clear();
        // 꺼져 있는 동안은 변경 알림을 받지 않으니 다시 켤 때 저장값을 새로 읽어요.
        invalidateStore();
        archives.clear();
        cleanupUi();
        document.getElementById(STYLE_ID)?.remove();
    }

    function applyOptions(options) {
        featureOptions = options;
        if (isEnabled()) installRuntime();
        else teardownRuntime();
    }

    unbindOptions = bindFeatureOptions(applyOptions);
})();
