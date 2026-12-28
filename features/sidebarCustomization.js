/**
 * features/sidebarCustomization.js — 치지직 사이드바의 배너 숨김과 팔로잉 채널 고정·정렬을 관리한다.
 *
 * 동작 위치: isolated world, chzzk.naver.com 전역의 #sidebar.
 * 하는 일: 옵션에 따라 사이드바의 치즈팜·N커넥트 배너와 선택한 구역을 숨기고, 팔로잉 새로고침 버튼 왼쪽에 고정
 *   모드 토글을 붙인다. 고정된 채널명 옆에 상태 핀을 표시하고, 고정 모드에서 채널을 선택해 저장한다.
 *   CSS order로 고정 라이브는 최상단, 고정 오프라인은 오프라인 그룹 상단에 배치한다. 옵션을 켜면
 *   고정 오프라인도 최상단에 모은다. 접힌 목록의 네이티브 상위 5개 밖에 고정 채널이 있으면 치지직이
 *   사용하는 팔로잉 API 순서에서 확인한 채널만 확장 소유 행으로 보충한다. React가 소유한 행은 이동하지
 *   않으며, 목록 갱신·DOM 재마운트·노드 재사용 때 현재 href를 다시 검증한다.
 *   같은 고정 그룹 안에서 오프라인 채널을 종료 시각이나 누적 시청 시간으로 정렬하며,
 *   온라인 채널 포함을 켜면 내가 많이 본 순에서 방송 중 채널도 함께 정렬한다. 원본 목록이
 *   일부만 보일 때는 전체 팔로잉에서 현재 표시 개수만큼 선택한다.
 *   보충 행의 일반 클릭은 routeBridgePage.js에 DOM 이벤트로 전달해 치지직 라우터로 이동한다.
 *   팔로잉 링크 드래그는 고정 옵션과 독립적으로 URL 데이터를 전달하며, 드래그 종료 때 원래 속성을 복구한다.
 * 의존: CheeseSpannerSettings.normalizeOptions, CheeseSpanner.utils(bindFeatureOptions,
 *   createMutationObserverSync, ensureUiTheme(선택), fetchJson, injectStyleOnce, normSpace,
 *   normalizeChzzkChannelId, normalizeChzzkImageUrl,
 *   settingsStoreSet, startPageChangeDetection, startStorageChangeListener, storageGet), CheeseSpanner.selectors(CHZZK, queryChain).
 *   고정 목록 저장은 워커의 설정 저장 잠금을 거쳐 설정 파일 적용·다른 문서와 직렬화돼요. 마지막으로 읽은
 *   저장값을 기대값으로 보내고, 충돌하면 워커가 돌려준 최신 목록에 고정·해제 하나만 다시 적용해요(최대 3회).
 * 옵션 키: sidebarCheeseFarmHidden, followingPinEnabled, followingPinOfflineToTopEnabled, followingOfflineHidden.
 *   sidebarPopularCategoriesHidden, sidebarUpcomingScheduleHidden, sidebarPartnerStreamersHidden,
 *   sidebarServiceLinksHidden.
 * 저장 키: chrome.storage.sync의 고정 채널 목록 (채널 ID 배열, 최대 64개).
 * DOM 마커: #cheese-spanner-sidebar-customization-style, #cheese-spanner-following-pin-mode, data-bcsf-* 속성.
 */
(() => {
    const { normalizeOptions } = CheeseSpannerSettings;
    const { CHZZK, queryChain } = CheeseSpanner.selectors;
    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        fetchJson,
        injectStyleOnce,
        mutationMatchesSelector,
        normSpace,
        normalizeChzzkChannelId,
        normalizeChzzkImageUrl,
        settingsStoreSet,
        startStorageChangeListener,
        storageGet,
        startPageChangeDetection,
    } = CheeseSpanner.utils;

    const STORAGE_KEY = globalThis.CheeseSpannerLegacyIdentifiers.sync.pinnedChannels;
    const MAX_PINNED_CHANNELS = 64;
    const MAX_PIN_WRITE_ATTEMPTS = 3;
    const STYLE_ID = "cheese-spanner-sidebar-customization-style";
    const MODE_BUTTON_ID = "cheese-spanner-following-pin-mode";
    const BANNERS_HIDDEN_ATTR = "data-bcsf-banners-hidden";
    // 2026-11-29 치지직 홈에서 펼친 배너와 접힌 아이콘의 링크가 같음을 확인했다.
    const BANNER_LINK_SELECTOR =
        'a:is([href="/cheezefarm"], [href^="https://ncon.nexon.com?web_referer_service=chzzk"][href$="web_referer_session=side_bar"])';
    const SECTION_HIDDEN_ATTR = "data-bcsf-section-hidden";
    const OFFLINE_HIDDEN_ATTR = "data-bcsf-offline-hidden";
    const SECTION_OPTIONS = new Map([
        ["인기 카테고리", "sidebarPopularCategoriesHidden"],
        ["다가오는 방송 일정", "sidebarUpcomingScheduleHidden"],
        ["파트너 스트리머", "sidebarPartnerStreamersHidden"],
        ["서비스 바로가기", "sidebarServiceLinksHidden"],
    ]);
    const LIST_ATTR = "data-bcsf-list";
    const ROW_ATTR = "data-bcsf-row";
    const ORDER_GROUP_ATTR = "data-bcsf-order-group";
    const PINNED_ATTR = "data-bcsf-pinned";
    const PIN_INDICATOR_ATTR = "data-bcsf-pin-indicator";
    const PIN_MODE_ATTR = "data-bcsf-pin-mode";
    const PIN_TARGET_ATTR = "data-bcsf-pin-target";
    const MODE_BUTTON_ATTR = "data-bcsf-pin-mode-button";
    const CHANNEL_ATTR = "data-bcsf-channel-id";
    const SOURCE_ROW_ATTR = "data-bcsf-source-row";
    const SOURCE_HIDDEN_ATTR = "data-bcsf-source-hidden";
    const SOURCE_FINGERPRINT_ATTR = "data-bcsf-source-fingerprint";
    const SOURCE_BADGE_ATTR = "data-bcsf-channel-badge";
    const COLLAPSED_ROW_COUNT = 5;
    const SORT_ATTR = "data-bcsf-sort";
    const SORT_RANK = "--bcsf-sort-rank";
    const FOLLOWING_FETCH_SIZE = 505;
    const SOURCE_CACHE_TTL_MS = 60000;
    const SOURCE_RETRY_DELAY_MS = 30000;
    const FOLLOWING_API_BASE = "https://api.chzzk.naver.com/service/v1/channels";
    const BADGE_ASSET_API_URL =
        "https://api.chzzk.naver.com/service/v1/badges/assets?badgeType=CHANNEL_ACHIEVEMENT&size=100&page=0";
    // 2026-12-10 치지직 사이드바 CSS(_mark_1pcsq_81) 실측 기준 등급별 인증 마크 이미지.
    const VERIFIED_MARK_IMAGE_URL = "https://ssl.pstatic.net/static/nng/glive/image/icon_official_mark.png";
    const VERIFIED_MARK_IMAGE_URLS = Object.freeze({
        PARTNER: "https://ssl.pstatic.net/static/nng/glive/image/icon_partner_mark.png",
        CHALLENGER: "https://ssl.pstatic.net/static/nng/glive/image/icon_challenger_mark.png",
        OFFICIAL: VERIFIED_MARK_IMAGE_URL,
    });
    const REFRESH_BUTTON_SELECTOR = 'button[aria-label], [role="button"][aria-label]';
    const FOLLOWING_STRUCTURE = `nav, section, header, strong, ul, [role="list"], a[href], ${REFRESH_BUTTON_SELECTOR}`;
    const REFRESH_LABEL_RE = /새로고침|refresh/i;
    const FOLLOWING_HREF_RE = /^\/following\/?$/i;
    const FOLLOWING_TEXT_RE = /팔로(잉|우)|following|follow/i;
    const PIN_ICON_SVG =
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 4.5 19 9l-2 2-1.1-1.1-3.2 3.2.3 3.4-1.4 1.4-2.8-2.8-3.3 3.3-.9-.9 3.3-3.3-2.8-2.8L6.5 10l3.4.3 3.2-3.2L12 6l2.5-1.5Z"/></svg>';
    let followingDrag = null;
    const RESERVED_ROOT_PATHS = new Set([
        "category",
        "cheezefarm",
        "clips",
        "following",
        "lives",
        "partner",
        "schedule",
        "search",
        "studio",
        "video",
    ]);
    // Pin marks sit among native rows: they keep the native font and take brand colors from shared/uiTheme.js.
    // CHZZK's border-brand-alpha-base (brand at 30%) has no shared variable, so the local line mixes the brand text.
    const BRAND_LINE_PROPERTY = "--bcsf-brand-line:var(--bct-brand-border)";
    const STYLE_TEXT = `
#sidebar [${OFFLINE_HIDDEN_ATTR}="1"],
#sidebar [${SECTION_HIDDEN_ATTR}="1"]{
  display:none!important;
}
html[${BANNERS_HIDDEN_ATTR}] #sidebar li:has(${BANNER_LINK_SELECTOR}),
html[${BANNERS_HIDDEN_ATTR}] #sidebar ${BANNER_LINK_SELECTOR}{
  display:none!important;
}
#sidebar [${LIST_ATTR}="1"]{
  display:flex!important;
  flex-direction:column!important;
  align-items:stretch!important;
}
#sidebar [${ORDER_GROUP_ATTR}="pinned"]{
  order:-3!important;
}
#sidebar [${ORDER_GROUP_ATTR}="live"]{
  order:-2!important;
}
#sidebar [${ORDER_GROUP_ATTR}="offline-pinned"]{
  order:-1!important;
}
#sidebar [${ORDER_GROUP_ATTR}="offline"]{
  order:0!important;
}
#sidebar [${SORT_ATTR}]>[${ROW_ATTR}="1"]{order:var(${SORT_RANK}, 505)!important}
#sidebar [${SOURCE_HIDDEN_ATTR}="1"]{
  display:none!important;
}
#sidebar [${SOURCE_BADGE_ATTR}]{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 1em;
  width:1em;
  height:1em;
  margin-inline-start:4px;
  vertical-align:top;
}
#sidebar [${SOURCE_BADGE_ATTR}] img{
  display:block;
  width:100%;
  height:100%;
  object-fit:contain;
}
#sidebar [${PIN_INDICATOR_ATTR}="1"]{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 12px;
  width:12px;
  height:12px;
  margin-inline-start:4px;
  vertical-align:middle;
  color:var(--bct-brand-text);
}
#sidebar [${PIN_INDICATOR_ATTR}="1"] svg{
  width:100%;
  height:100%;
  fill:currentColor;
  pointer-events:none;
}
#sidebar [${LIST_ATTR}="1"][${PIN_MODE_ATTR}="1"] [${ROW_ATTR}="1"]{
  cursor:pointer;
}
#sidebar [${LIST_ATTR}="1"][${PIN_MODE_ATTR}="1"] [${ROW_ATTR}="1"][${PINNED_ATTR}="1"]{
  border-radius:var(--bct-radius-md);
  ${BRAND_LINE_PROPERTY};
  box-shadow:inset 0 0 0 1px var(--bcsf-brand-line)!important;
}
#${MODE_BUTTON_ID}{
  align-items:center;
  justify-content:center;
}
#${MODE_BUTTON_ID}:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:1px;
}
#${MODE_BUTTON_ID}[aria-pressed="true"]{
  color:var(--bct-brand-text)!important;
  ${BRAND_LINE_PROPERTY};
  box-shadow:inset 0 0 0 1px var(--bcsf-brand-line)!important;
}
#${MODE_BUTTON_ID} svg{
  width:16px;
  height:16px;
  fill:currentColor;
  pointer-events:none;
}
`;

    const storage = globalThis.chrome?.storage?.sync;
    let featureOptions = normalizeOptions();
    let pinnedChannelIds = new Set();
    let pinnedIdsLoaded = false;
    let persistedChannelIds = [];
    // The stored value as last read (undefined = absent) is the expected value each pin write is compared against.
    let persistedRawValue;
    let pinChangeEpoch = 0;
    // Pin/unpin operations waiting for the worker; the sidebar shows them on top of the stored list.
    const pendingPinOperations = [];
    let runtimeInstalled = false;
    let domObserver = null;
    let sectionObserver = null;
    let sectionFrame = 0;
    const hiddenSections = new Set();
    const hiddenOfflineRows = new Set();
    let offlineList = null;
    let pinList = null;
    let removeStorageChangeListener = null;
    let syncFrame = 0;
    let runtimeGeneration = 0;
    let writeChain = Promise.resolve();
    let pinModeEnabled = false;
    let sourceSnapshot = [];
    let sourceFetchedAt = 0;
    let sourceForSort = false;
    let checkRefreshedRows = false;
    let sourceNextRetryAt = 0;
    let sourceFetchPromise = null;
    let sourceFetchController = null;
    let sourceBadgeAssets = new Map();
    const originalLinkStates = new WeakMap();
    let sortTimer = 0;
    let lastSortSample = 0;
    let lastSortSignature = "";
    let sortScope = null;
    const followingSort = CheeseSpanner.followingSort?.create(resetSort, syncSort);

    function sortsLive() {
        return Boolean(followingSort && followingSort.mode === "watched" && followingSort.includeLive);
    }

    function customSort() {
        if (!followingSort || followingSort.mode === "native") return false;
        return !featureOptions.followingOfflineHidden || sortsLive();
    }

    function syncSort() {
        if (stopIfContextLost()) return;
        syncStyle();
        scheduleSync();
    }

    function stopSortObservation() {
        clearTimeout(sortTimer);
        sortTimer = 0;
        lastSortSample = 0;
        lastSortSignature = "";
        followingSort?.cancel();
    }

    function resetSort() {
        stopSortObservation();
        resetSourceSnapshot();
        syncStyle();
        scheduleSync();
    }

    function sampleSort(entries, sampledAt, fromDom = false) {
        if (document.hidden || followingSort?.mode !== "recent" || !entries.length) return;
        const signature = entries.map((entry) => entry.channelId + (entry.isLive ? "+" : "-")).join(",");
        if (fromDom && signature !== lastSortSignature) sampledAt = Date.now();
        if (!sampledAt || (signature === lastSortSignature && sampledAt - lastSortSample < SOURCE_CACHE_TTL_MS)) return;
        lastSortSample = sampledAt;
        lastSortSignature = signature;
        void followingSort.observe(entries, sampledAt);
    }

    function getOrderGroup(channelId, isLive) {
        if (featureOptions.followingPinEnabled && pinnedChannelIds.has(channelId))
            return isLive || featureOptions.followingPinOfflineToTopEnabled ? "pinned" : "offline-pinned";
        return isLive ? "live" : "offline";
    }

    function normalizePinnedIds(value) {
        const rows = Array.isArray(value) ? value : [];
        const seen = new Set();
        const normalized = [];
        for (const row of rows) {
            const channelId = normalizeChzzkChannelId(row);
            if (!channelId || seen.has(channelId)) continue;
            seen.add(channelId);
            normalized.push(channelId);
            if (normalized.length >= MAX_PINNED_CHANNELS) break;
        }
        return normalized;
    }

    function pickSourceText(...values) {
        for (const value of values) {
            const text = normSpace(value);
            if (text) return text;
        }
        return "";
    }

    function getSourceFollowingList(json) {
        const list = json?.content?.followingList;
        return Array.isArray(list) ? list : [];
    }

    function normalizeSourceBadgeIds(value) {
        if (!Array.isArray(value)) return [];
        return value
            .map((badgeId) => normSpace(badgeId))
            .filter((badgeId, index, values) => badgeId && badgeId.length <= 128 && values.indexOf(badgeId) === index);
    }

    function normalizeSourceBadgeAssets(json) {
        const rows = json?.content?.data;
        if (!Array.isArray(rows)) return new Map();
        const assets = new Map();
        for (const row of rows) {
            const badgeId = normSpace(row?.badgeId);
            const imageUrl = normalizeChzzkImageUrl(row?.imageUrl);
            if (!badgeId || badgeId.length > 128 || !imageUrl || assets.has(badgeId)) continue;
            assets.set(badgeId, {
                badgeId,
                imageUrl,
                title: pickSourceText(row?.title, row?.badgeName, "채널 배지"),
            });
        }
        return assets;
    }

    function normalizeSourceVerifiedMarkType(value, channel) {
        const raw = channel?.verifiedMarkType ?? value?.verifiedMarkType;
        return typeof raw === "string" && Object.hasOwn(VERIFIED_MARK_IMAGE_URLS, raw) ? raw : "";
    }

    function normalizeSourceEntry(value, isLive) {
        const channel = value?.channel || {};
        const liveInfo = value?.liveInfo || {};
        const channelId = normalizeChzzkChannelId(value?.channelId || channel.channelId);
        if (!channelId) return null;

        const concurrentUserCount = Number(liveInfo.concurrentUserCount);
        return {
            channelId,
            isLive: Boolean(isLive),
            channelName: pickSourceText(channel.channelName, value?.channelName, channelId),
            channelImageUrl: normalizeChzzkImageUrl(channel.channelImageUrl || value?.channelImageUrl),
            verifiedMark: channel.verifiedMark === true || value?.verifiedMark === true,
            verifiedMarkType: normalizeSourceVerifiedMarkType(value, channel),
            activatedChannelBadgeIds: normalizeSourceBadgeIds(
                channel.activatedChannelBadgeIds || value?.activatedChannelBadgeIds
            ),
            liveCategoryValue: pickSourceText(liveInfo.liveCategoryValue, value?.liveCategoryValue),
            concurrentUserCount: Number.isFinite(concurrentUserCount)
                ? Math.max(0, Math.floor(concurrentUserCount))
                : null,
            cvExposure: liveInfo.cvExposure !== false,
        };
    }

    function mergeSourceFollowingEntries(liveJson, followingJson, forSorting) {
        if (forSorting) {
            // 팔로우 관계와 현재 상태는 전체 목록 한 응답에서 결정한다. 라이브 목록은 순서만 제공한다.
            const members = new Map();
            for (const row of getSourceFollowingList(followingJson).slice(0, FOLLOWING_FETCH_SIZE)) {
                if (typeof row?.streamer?.openLive !== "boolean") throw new Error("팔로잉 방송 상태 누락");
                const entry = normalizeSourceEntry(row, row.streamer.openLive);
                if (entry) members.set(entry.channelId, entry);
            }
            if (followingJson.content.totalCount > members.size) throw new Error("팔로잉 목록 일부 누락");
            const entries = [];
            for (const row of getSourceFollowingList(liveJson)) {
                const id = row?.channelId || row?.channel?.channelId;
                const member = members.get(id);
                if (member?.isLive) {
                    const liveEntry = normalizeSourceEntry(row, true);
                    entries.push(
                        liveEntry
                            ? {
                                  ...member,
                                  verifiedMarkType: liveEntry.verifiedMarkType || member.verifiedMarkType,
                                  liveCategoryValue: liveEntry.liveCategoryValue || member.liveCategoryValue,
                                  concurrentUserCount: liveEntry.concurrentUserCount ?? member.concurrentUserCount,
                                  cvExposure: row?.liveInfo ? liveEntry.cvExposure : member.cvExposure,
                              }
                            : member
                    );
                    members.delete(id);
                }
            }
            return entries.concat(Array.from(members.values()));
        }
        const seen = new Set();
        const merged = [];
        const append = (values, isLive) => {
            for (const value of values) {
                const entry = normalizeSourceEntry(value, isLive);
                if (!entry || seen.has(entry.channelId)) continue;
                seen.add(entry.channelId);
                merged.push(entry);
                if (merged.length >= FOLLOWING_FETCH_SIZE) return;
            }
        };
        append(getSourceFollowingList(liveJson), true);
        if (merged.length < FOLLOWING_FETCH_SIZE) append(getSourceFollowingList(followingJson), false);
        return merged;
    }

    function getMainSourceBadgeAsset(entry) {
        const badgeId = entry.activatedChannelBadgeIds.find((value) => value !== "none");
        return badgeId ? sourceBadgeAssets.get(badgeId) || null : null;
    }

    function getSourceOrderRank(entry) {
        const pinned = featureOptions.followingPinEnabled && pinnedChannelIds.has(entry.channelId);
        if (pinned && (entry.isLive || featureOptions.followingPinOfflineToTopEnabled)) return 0;
        if (entry.isLive) return 1;
        if (pinned) return 2;
        return 3;
    }

    function orderedEntries(entries) {
        const sorted = customSort();
        const sortLive = sortsLive();
        return entries
            .filter((entry) => !featureOptions.followingOfflineHidden || entry.isLive)
            .map((entry, index) => ({
                entry,
                index,
                rank: getSourceOrderRank(entry),
                score: sorted && (!entry.isLive || sortLive) ? followingSort.score(entry.channelId) : 0,
            }))
            .sort(
                (a, b) =>
                    a.rank - b.rank ||
                    (sorted && Number(b.entry.isLive) - Number(a.entry.isLive)) ||
                    b.score - a.score ||
                    a.index - b.index
            )
            .map(({ entry }) => entry);
    }

    function getSourceFingerprint(entry) {
        const mainBadge = getMainSourceBadgeAsset(entry);
        return [
            entry.channelId,
            entry.isLive ? "1" : "0",
            entry.channelName,
            entry.channelImageUrl,
            entry.verifiedMark ? "1" : "0",
            entry.verifiedMarkType,
            entry.activatedChannelBadgeIds[0] || "",
            mainBadge?.imageUrl || "",
            mainBadge?.title || "",
            entry.liveCategoryValue,
            entry.concurrentUserCount ?? "",
            entry.cvExposure ? "1" : "0",
        ].join("\u001f");
    }

    function getDirectSourceRows(list) {
        if (!(list instanceof HTMLElement)) return [];
        return Array.from(list.children).filter(
            (row) => row instanceof HTMLElement && row.hasAttribute(SOURCE_ROW_ATTR)
        );
    }

    function clearSourcePresentation(list = null) {
        const scope = list instanceof HTMLElement ? list : document;
        scope.querySelectorAll(`[${SOURCE_HIDDEN_ATTR}]`).forEach((row) => row.removeAttribute(SOURCE_HIDDEN_ATTR));
        scope.querySelectorAll(`[${SOURCE_ROW_ATTR}]`).forEach((row) => {
            cleanupRow(row);
            row.remove();
        });
    }

    function findSourceNameTextNode(nameNode) {
        const candidates = [nameNode, ...nameNode.querySelectorAll("span, strong")];
        const element = candidates.find(
            (node) =>
                node instanceof HTMLElement &&
                !node.matches(".blind, [class*='badge'], [class*='verified']") &&
                !node.hasAttribute(PIN_INDICATOR_ATTR) &&
                !node.hasAttribute(SOURCE_BADGE_ATTR) &&
                !node.children.length &&
                normSpace(node.textContent)
        );
        if (element) return element;

        const text = Array.from(nameNode.childNodes).find(
            (node) => node.nodeType === Node.TEXT_NODE && normSpace(node.textContent)
        );
        if (!text) return null;
        const wrapper = document.createElement("span");
        text.replaceWith(wrapper);
        return wrapper;
    }

    function createSourceChannelBadge(type, imageUrl, label) {
        const badge = document.createElement("span");
        badge.setAttribute(SOURCE_BADGE_ATTR, type);
        badge.setAttribute("role", "img");
        badge.setAttribute("aria-label", label);
        badge.title = label;
        const image = document.createElement("img");
        image.src = imageUrl;
        image.alt = "";
        image.setAttribute("aria-hidden", "true");
        badge.append(image);
        return badge;
    }

    function syncSourceChannelName(nameNode, entry) {
        const textNode = findSourceNameTextNode(nameNode);
        if (!(textNode instanceof HTMLElement)) return false;

        nameNode
            .querySelectorAll(
                `i, img, [class*='badge'], [class*='verified'], [${PIN_INDICATOR_ATTR}], [${SOURCE_BADGE_ATTR}]`
            )
            .forEach((node) => node.remove());
        textNode.textContent = entry.channelName;

        let insertionPoint = textNode;
        if (entry.verifiedMark) {
            const verifiedUrl = VERIFIED_MARK_IMAGE_URLS[entry.verifiedMarkType] || VERIFIED_MARK_IMAGE_URL;
            const verified = createSourceChannelBadge("verified", verifiedUrl, "인증 마크");
            insertionPoint.after(verified);
            insertionPoint = verified;
        }
        const mainBadge = getMainSourceBadgeAsset(entry);
        if (mainBadge) {
            const achievement = createSourceChannelBadge("achievement", mainBadge.imageUrl, mainBadge.title);
            insertionPoint.after(achievement);
        }
        return true;
    }

    // 템플릿 행에 다른 기능이 잠깐 붙인 표식(미리보기 호버 강조·폴더 끌기 원본)은 그 행의 것이라 복제본에 남기지 않아요.
    const TRANSIENT_ROW_ATTRS = ["data-bcfp-active", "data-bcff-drag-source"];

    function createSourceRow(entry, templateMeta) {
        if (!(templateMeta?.row instanceof HTMLElement)) return null;
        const row = templateMeta.row.cloneNode(true);
        if (!(row instanceof HTMLElement)) return null;

        // 고정 모드 중 복제한 링크는 고정 대상 role·aria-pressed까지 복사해요. 복제본은 원래 값 기록이 없으므로
        // 템플릿 링크에 기록한 원래 값으로 먼저 되돌려 둬야 고정 모드를 꺼도 토글 버튼으로 남지 않아요.
        const templateLinks = templateMeta.row.querySelectorAll("a");
        row.querySelectorAll("a").forEach((link, index) => {
            const original = originalLinkStates.get(templateLinks[index]);
            if (!original) return;
            restoreOriginalAttribute(link, "role", original.role);
            restoreOriginalAttribute(link, "aria-pressed", original.ariaPressed);
        });
        for (const name of TRANSIENT_ROW_ATTRS) {
            row.removeAttribute(name);
            row.querySelectorAll(`[${name}]`).forEach((node) => node.removeAttribute(name));
        }
        cleanupRow(row);
        row.removeAttribute("id");
        row.removeAttribute(SOURCE_HIDDEN_ATTR);
        row.removeAttribute(OFFLINE_HIDDEN_ATTR);
        row.setAttribute(SOURCE_ROW_ATTR, "1");
        row.setAttribute(SOURCE_FINGERPRINT_ATTR, getSourceFingerprint(entry));
        row.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
        row.querySelectorAll("button, [class*='tooltip']").forEach((node) => node.remove());
        row.querySelectorAll(".blind").forEach((node) => node.remove());
        // Party participants and the profile icon describe the template channel, not this source entry.
        row.querySelectorAll("a[class*='participant'], svg[class*='icon_party']").forEach((node) => node.remove());

        const href = entry.isLive
            ? `/live/${encodeURIComponent(entry.channelId)}`
            : `/${encodeURIComponent(entry.channelId)}`;
        const channelLinks = Array.from(row.querySelectorAll("a[href]")).filter((link) =>
            parseChannelHref(link.getAttribute("href") || "")
        );
        if (!channelLinks.length) return null;
        for (const link of channelLinks) {
            link.setAttribute("href", href);
            link.setAttribute("aria-label", `${entry.channelName} ${entry.isLive ? "LIVE" : "오프라인"}`);
            link.removeAttribute("aria-current");
        }

        const nameNode = queryChain(row, CHZZK.channelName);
        if (!(nameNode instanceof HTMLElement)) return null;
        if (!syncSourceChannelName(nameNode, entry)) return null;

        const image = Array.from(row.querySelectorAll("img")).find(
            (candidate) => !candidate.closest(`[${SOURCE_BADGE_ATTR}]`)
        );
        if (image instanceof HTMLImageElement) {
            image.alt = "";
            image.removeAttribute("srcset");
            if (entry.channelImageUrl) image.src = entry.channelImageUrl;
            else image.removeAttribute("src");
        }

        const description = row.querySelector("[class*='description'], [class*='category']");
        if (description instanceof HTMLElement) description.textContent = entry.isLive ? entry.liveCategoryValue : "";
        const count = row.querySelector("em[class*='count'], [class*='viewer_count'], [class*='viewerCount']");
        if (count instanceof HTMLElement) {
            if (entry.isLive && entry.cvExposure && entry.concurrentUserCount !== null) {
                count.textContent = entry.concurrentUserCount.toLocaleString("ko-KR");
            } else if (entry.isLive) {
                count.textContent = "LIVE";
            } else {
                count.remove();
            }
        }
        return row;
    }

    function hasMissingPinnedChannel(rows) {
        if (!featureOptions.followingPinEnabled || rows.length !== COLLAPSED_ROW_COUNT || !pinnedChannelIds.size)
            return false;
        const renderedIds = new Set(rows.map((meta) => meta.channelId));
        return Array.from(pinnedChannelIds).some((channelId) => !renderedIds.has(channelId));
    }

    function hasFreshSource(now) {
        return sourceFetchedAt > 0 && now >= sourceFetchedAt && now - sourceFetchedAt < SOURCE_CACHE_TTL_MS;
    }

    function maybeLoadSourceSnapshot(rows, needFullSort) {
        if ((!hasMissingPinnedChannel(rows) && !needFullSort) || sourceFetchPromise) return;
        const now = Date.now();
        if (hasFreshSource(now) && (!needFullSort || sourceForSort)) return;
        if (sourceNextRetryAt > now) return;
        checkRefreshedRows = false;

        const generation = runtimeGeneration;
        const controller = new AbortController();
        sourceFetchController = controller;
        const headers = { Accept: "application/json" };
        const badgeAssetsPromise =
            needFullSort && sourceBadgeAssets.size
                ? null
                : fetchJson(BADGE_ASSET_API_URL, {
                      monitorFeature: "사이드바",
                      headers,
                      signal: controller.signal,
                  }).catch((error) => {
                      if (!controller.signal.aborted)
                          console.warn("[Cheese Spanner] 팔로잉 채널 배지 자산 조회 실패", error);
                      return null;
                  });
        sourceFetchPromise = Promise.all([
            fetchJson(`${FOLLOWING_API_BASE}/followings/live`, {
                monitorFeature: "사이드바",
                headers,
                signal: controller.signal,
            }),
            fetchJson(`${FOLLOWING_API_BASE}/followings?page=0&size=${FOLLOWING_FETCH_SIZE}&sortType=FOLLOW`, {
                monitorFeature: "사이드바",
                headers,
                signal: controller.signal,
            }),
            badgeAssetsPromise,
        ])
            .then(([liveJson, followingJson, badgeAssetsJson]) => {
                if (!runtimeInstalled || generation !== runtimeGeneration || controller.signal.aborted) return;
                if (
                    needFullSort &&
                    (liveJson?.code !== 200 ||
                        followingJson?.code !== 200 ||
                        !Array.isArray(liveJson.content?.followingList) ||
                        !Array.isArray(followingJson.content?.followingList))
                ) {
                    throw new Error("팔로잉 목록 응답을 확인할 수 없습니다.");
                }
                sourceSnapshot = mergeSourceFollowingEntries(liveJson, followingJson, needFullSort);
                sourceForSort = needFullSort;
                if (badgeAssetsJson) sourceBadgeAssets = normalizeSourceBadgeAssets(badgeAssetsJson);
                sourceFetchedAt = now;
                sourceNextRetryAt = 0;
            })
            .catch((error) => {
                if (!runtimeInstalled || generation !== runtimeGeneration || controller.signal.aborted) return;
                if (needFullSort) sourceSnapshot = [];
                sourceNextRetryAt = Date.now() + SOURCE_RETRY_DELAY_MS;
                console.warn("[Cheese Spanner] 팔로잉 고정용 전체 목록 조회 실패", error);
            })
            .finally(() => {
                if (sourceFetchController !== controller) return;
                sourceFetchController = null;
                sourceFetchPromise = null;
                if (runtimeInstalled && generation === runtimeGeneration) scheduleSync();
            });
    }

    function rankedSourceForSort(rows) {
        if (!sourceForSort) return [];
        const byId = new Map(sourceSnapshot.map((entry) => [entry.channelId, entry.isLive]));
        if (!rows.every((row) => byId.get(row.channelId) === row.isLive)) {
            // 원본 응답으로 행이 뒤늦게 바뀔 수 있다. 불일치 때만 한 번 보충하고 재조회가 반복되지 않게 한다.
            if (checkRefreshedRows) {
                invalidateSourceSnapshot();
                scheduleSync();
            }
            return [];
        }
        sampleSort(sourceSnapshot, sourceFetchedAt);
        return orderedEntries(sourceSnapshot);
    }

    function syncSourceRows(following, rankedSource) {
        const { list, rows } = following;
        const candidates = rankedSource ?? (hasMissingPinnedChannel(rows) ? orderedEntries(sourceSnapshot) : []);
        if (!candidates.length) {
            clearSourcePresentation(list);
            return rows;
        }

        const desiredEntries = candidates.slice(0, rows.length);
        const desiredIds = new Set(desiredEntries.map((entry) => entry.channelId));
        const nativeById = new Map(rows.map((meta) => [meta.channelId, meta]));
        const missingEntries = desiredEntries.filter((entry) => !nativeById.has(entry.channelId));
        if (
            !missingEntries.length ||
            (!rankedSource && !missingEntries.some((entry) => pinnedChannelIds.has(entry.channelId)))
        ) {
            clearSourcePresentation(list);
            return rows;
        }

        for (const meta of rows) {
            if (desiredIds.has(meta.channelId)) meta.row.removeAttribute(SOURCE_HIDDEN_ATTR);
            else if (!meta.row.hasAttribute(SOURCE_HIDDEN_ATTR)) meta.row.setAttribute(SOURCE_HIDDEN_ATTR, "1");
        }

        const existingRows = new Map(
            getDirectSourceRows(list).map((row) => [normalizeChzzkChannelId(row.getAttribute(CHANNEL_ATTR)), row])
        );
        const activeSourceRows = [];
        for (const entry of missingEntries) {
            const fingerprint = getSourceFingerprint(entry);
            let row = existingRows.get(entry.channelId) || null;
            if (!row || row.getAttribute(SOURCE_FINGERPRINT_ATTR) !== fingerprint) {
                const sameStateTemplate = rows.find((meta) => meta.isLive === entry.isLive) || rows[0];
                const replacement = createSourceRow(entry, sameStateTemplate);
                if (!replacement) continue;
                if (row) row.replaceWith(replacement);
                else list.append(replacement);
                row = replacement;
            }
            row.setAttribute(CHANNEL_ATTR, entry.channelId);
            activeSourceRows.push(row);
            existingRows.delete(entry.channelId);
        }
        for (const row of existingRows.values()) {
            cleanupRow(row);
            row.remove();
        }

        const sourceMetas = activeSourceRows.map((row) => getRowMeta(row)).filter(Boolean);
        if (sourceMetas.length !== missingEntries.length) {
            clearSourcePresentation(list);
            return rows;
        }
        return [...rows, ...sourceMetas];
    }

    function invalidateSourceSnapshot() {
        checkRefreshedRows = false;
        sourceFetchedAt = 0;
        sourceNextRetryAt = 0;
    }

    function resetSourceSnapshot() {
        sourceFetchController?.abort();
        sourceFetchController = null;
        sourceFetchPromise = null;
        sourceSnapshot = [];
        sourceBadgeAssets = new Map();
        sourceForSort = false;
        invalidateSourceSnapshot();
    }

    function ensureStyle() {
        CheeseSpanner.utils.ensureUiTheme?.();
        injectStyleOnce(STYLE_ID, STYLE_TEXT);
    }

    function syncStyle() {
        if (
            featureOptions.sidebarCheeseFarmHidden ||
            sectionObserver ||
            (runtimeInstalled &&
                (featureOptions.followingPinEnabled || featureOptions.followingOfflineHidden || customSort()))
        )
            ensureStyle();
        else document.getElementById(STYLE_ID)?.remove();
    }

    function getDirectSectionText(element) {
        return normSpace(
            Array.from(element?.childNodes || [])
                .filter((node) => node.nodeType === Node.TEXT_NODE)
                .map((node) => node.textContent)
                .join("")
        );
    }

    function syncSections() {
        sectionFrame = 0;
        const next = new Set();
        // 2026-09-11 https://chzzk.naver.com/lives: 파트너 제목은 strong의 직접 텍스트이고 a는 아이콘 링크다.
        // strong에 텍스트가 없을 때만 이전 링크형 제목을 읽어 새 창 안내 span과 구분한다.
        for (const section of getSidebar()?.querySelectorAll("nav") || []) {
            const title = section.querySelector(":scope > div > strong");
            const text = getDirectSectionText(title) || getDirectSectionText(title?.querySelector("a"));
            const key = SECTION_OPTIONS.get(text);
            if (key && featureOptions[key]) next.add(section);
        }
        for (const section of hiddenSections) {
            if (!next.has(section)) section.removeAttribute(SECTION_HIDDEN_ATTR);
        }
        hiddenSections.clear();
        for (const section of next) {
            if (section.getAttribute(SECTION_HIDDEN_ATTR) !== "1") section.setAttribute(SECTION_HIDDEN_ATTR, "1");
            hiddenSections.add(section);
        }
    }

    function scheduleSections() {
        if (!sectionFrame && !stopIfContextLost()) sectionFrame = window.requestAnimationFrame(syncSections);
    }

    function applySectionOptions() {
        if (Array.from(SECTION_OPTIONS.values()).some((key) => featureOptions[key])) {
            sectionObserver ||= createMutationObserverSync({
                feature: "사이드바",
                target: getSidebar,
                options: { childList: true, subtree: true, characterData: true },
                schedule: scheduleSections,
                onObserved: scheduleSections,
                onBodyReady: scheduleSections,
            });
            scheduleSections();
            return;
        }
        sectionObserver?.disconnectAll?.();
        sectionObserver = null;
        if (sectionFrame) window.cancelAnimationFrame(sectionFrame);
        sectionFrame = 0;
        for (const section of hiddenSections) section.removeAttribute(SECTION_HIDDEN_ATTR);
        hiddenSections.clear();
    }

    function applyBannerOption() {
        // 기존 치즈팜 숨김 설정을 통합 옵션에 이어서 사용한다.
        document.documentElement.toggleAttribute(BANNERS_HIDDEN_ATTR, featureOptions.sidebarCheeseFarmHidden);
    }

    function parseChannelHref(href) {
        try {
            const url = new URL(href, location.origin);
            if (url.origin !== location.origin) return null;
            const segments = url.pathname
                .split("/")
                .filter(Boolean)
                .map((segment) => decodeURIComponent(segment));
            if (segments.length === 2 && segments[0].toLowerCase() === "live") {
                const channelId = normalizeChzzkChannelId(segments[1]);
                return channelId ? { channelId, isLive: true } : null;
            }
            if (segments.length !== 1 || RESERVED_ROOT_PATHS.has(segments[0].toLowerCase())) return null;
            const channelId = normalizeChzzkChannelId(segments[0]);
            return channelId ? { channelId, isLive: false } : null;
        } catch (_) {
            return null;
        }
    }

    function getRowMeta(row) {
        if (!(row instanceof HTMLElement)) return null;
        const entries = Array.from(row.querySelectorAll("a[href]"), (link) => ({
            link,
            meta: parseChannelHref(link.getAttribute("href") || ""),
        })).filter((entry) => entry.meta);
        const entry = entries.find((candidate) => candidate.meta.isLive) || entries[0];
        if (!entry) return null;

        const nameNode = queryChain(row, CHZZK.channelName);
        const channelName = normSpace(
            nameNode?.textContent ||
                entry.link.getAttribute("aria-label") ||
                entry.link.querySelector("img[alt]")?.getAttribute("alt") ||
                entry.link.textContent ||
                ""
        );
        return { ...entry.meta, channelName, nameNode, link: entry.link, row };
    }

    function getDirectRows(list) {
        if (!(list instanceof HTMLElement)) return [];
        return Array.from(list.children)
            .filter((row) => row instanceof HTMLElement && !row.hasAttribute(SOURCE_ROW_ATTR))
            .map((row) => getRowMeta(row))
            .filter(Boolean);
    }

    function hasFollowingLink(root) {
        return Array.from(root.querySelectorAll("a[href]"), (anchor) => {
            try {
                const url = new URL(anchor.getAttribute("href") || "", location.origin);
                return url.origin === location.origin && FOLLOWING_HREF_RE.test(url.pathname);
            } catch (_) {
                return false;
            }
        }).some(Boolean);
    }

    function findFollowingList(sidebar, sectionWithTitle = null) {
        if (!(sidebar instanceof HTMLElement)) return null;
        const sections = sectionWithTitle ? [sectionWithTitle] : sidebar.querySelectorAll("nav, section");
        for (const section of sections) {
            if (!hasFollowingLink(section) && !FOLLOWING_TEXT_RE.test(normSpace(section.textContent))) continue;
            for (const list of section.querySelectorAll("ul, [role='list']")) {
                const rows = getDirectRows(list);
                if (rows.length) return { section, list, rows };
            }
        }
        return null;
    }

    function findFollowingRefreshButton(section) {
        if (!(section instanceof HTMLElement)) return null;
        const headerButtons = section.querySelectorAll('header button[aria-label], header [role="button"][aria-label]');
        const candidates = headerButtons.length ? headerButtons : section.querySelectorAll(REFRESH_BUTTON_SELECTOR);
        return (
            Array.from(candidates).find(
                (button) =>
                    button.id !== MODE_BUTTON_ID &&
                    !button.hasAttribute(MODE_BUTTON_ATTR) &&
                    REFRESH_LABEL_RE.test(normSpace(button.getAttribute("aria-label")))
            ) || null
        );
    }

    function getSidebar() {
        const sidebar = document.getElementById("sidebar");
        return sidebar instanceof HTMLElement ? sidebar : null;
    }

    function restoreOriginalAttribute(node, name, value) {
        if (value === null) node.removeAttribute(name);
        else node.setAttribute(name, value);
    }

    function restorePinTarget(link) {
        if (!(link instanceof HTMLAnchorElement)) return;
        const original = originalLinkStates.get(link);
        if (original) {
            restoreOriginalAttribute(link, "role", original.role);
            restoreOriginalAttribute(link, "aria-pressed", original.ariaPressed);
            originalLinkStates.delete(link);
        }
        link.removeAttribute(PIN_TARGET_ATTR);
        link.removeAttribute(CHANNEL_ATTR);
    }

    function applyPinTarget(link, channelId, isPinned) {
        if (!(link instanceof HTMLAnchorElement)) return;
        if (!originalLinkStates.has(link)) {
            originalLinkStates.set(link, {
                role: link.getAttribute("role"),
                ariaPressed: link.getAttribute("aria-pressed"),
            });
        }
        link.setAttribute(PIN_TARGET_ATTR, "1");
        link.setAttribute(CHANNEL_ATTR, channelId);
        link.setAttribute("role", "button");
        link.setAttribute("aria-pressed", String(isPinned));
    }

    function cleanupRow(row) {
        if (!(row instanceof HTMLElement)) return;
        row.querySelectorAll("a[href]").forEach((link) => {
            if (originalLinkStates.has(link)) restorePinTarget(link);
        });
        row.querySelectorAll(`[${PIN_TARGET_ATTR}]`).forEach(restorePinTarget);
        row.querySelectorAll(`[${PIN_INDICATOR_ATTR}]`).forEach((indicator) => indicator.remove());
        row.removeAttribute(ROW_ATTR);
        row.removeAttribute(ORDER_GROUP_ATTR);
        row.removeAttribute(PINNED_ATTR);
        row.removeAttribute(CHANNEL_ATTR);
        row.style.removeProperty(SORT_RANK);
    }

    function cleanupModeButtons(keep = null) {
        document.querySelectorAll(`[${MODE_BUTTON_ATTR}]`).forEach((button) => {
            if (button !== keep) button.remove();
        });
    }

    function cleanupUi({ resetMode = false } = {}) {
        if (resetMode) pinModeEnabled = false;
        cleanupModeButtons();
        clearSourcePresentation();
        document.querySelectorAll(`[${LIST_ATTR}]`).forEach((list) => {
            list.removeAttribute(LIST_ATTR);
            list.removeAttribute(PIN_MODE_ATTR);
            list.removeAttribute(SORT_ATTR);
        });
        document.querySelectorAll(`[${ROW_ATTR}]`).forEach(cleanupRow);
        document.querySelectorAll(`[${PIN_TARGET_ATTR}]`).forEach(restorePinTarget);
    }

    function createModeButton() {
        const button = document.createElement("button");
        button.id = MODE_BUTTON_ID;
        button.type = "button";
        button.setAttribute(MODE_BUTTON_ATTR, "1");
        button.innerHTML = PIN_ICON_SVG;
        return button;
    }

    function syncModeButton(refreshButton) {
        if (!(refreshButton instanceof HTMLElement) || !refreshButton.parentElement) {
            cleanupModeButtons();
            return;
        }

        let button = document.getElementById(MODE_BUTTON_ID);
        if (!(button instanceof HTMLButtonElement)) {
            button?.remove();
            button = createModeButton();
        }
        cleanupModeButtons(button);
        button.id = MODE_BUTTON_ID;
        button.type = "button";
        button.setAttribute(MODE_BUTTON_ATTR, "1");
        if (button.className !== refreshButton.className) button.className = refreshButton.className;
        if (button.style.cssText !== refreshButton.style.cssText) button.style.cssText = refreshButton.style.cssText;
        const action = pinModeEnabled ? "끄기" : "켜기";
        const label = `팔로잉 채널 고정 모드 ${action}`;
        button.setAttribute("aria-pressed", String(pinModeEnabled));
        button.setAttribute("aria-label", label);
        button.title = label;
        if (button.nextSibling !== refreshButton) refreshButton.before(button);
    }

    function syncPinIndicator({ row, nameNode }, isPinned) {
        const show = isPinned && nameNode instanceof HTMLElement;
        let indicator = show ? nameNode.lastChild : null;
        if (!(indicator instanceof HTMLElement) || !indicator.hasAttribute(PIN_INDICATOR_ATTR)) indicator = null;
        row.querySelectorAll(`[${PIN_INDICATOR_ATTR}]`).forEach((node) => {
            if (node !== indicator) node.remove();
        });
        if (!show || indicator) return;

        indicator = document.createElement("span");
        indicator.setAttribute(PIN_INDICATOR_ATTR, "1");
        indicator.setAttribute("role", "img");
        indicator.setAttribute("aria-label", "고정됨");
        indicator.title = "고정됨";
        indicator.innerHTML = PIN_ICON_SVG;
        nameNode.append(indicator);
    }

    function syncRow(meta) {
        const { channelId, isLive, link, row } = meta;
        if (row.getAttribute(CHANNEL_ATTR) !== channelId) cleanupRow(row);
        if (row.getAttribute(ROW_ATTR) !== "1") row.setAttribute(ROW_ATTR, "1");
        if (row.getAttribute(CHANNEL_ATTR) !== channelId) row.setAttribute(CHANNEL_ATTR, channelId);

        const isPinned = featureOptions.followingPinEnabled && pinnedChannelIds.has(channelId);
        row.querySelectorAll(`[${PIN_TARGET_ATTR}]`).forEach((target) => {
            if (target !== link) restorePinTarget(target);
        });
        if (pinModeEnabled) applyPinTarget(link, channelId, isPinned);
        else restorePinTarget(link);
        if (isPinned) {
            if (row.getAttribute(PINNED_ATTR) !== "1") row.setAttribute(PINNED_ATTR, "1");
        } else row.removeAttribute(PINNED_ATTR);
        const orderGroup = getOrderGroup(channelId, isLive);
        if (row.getAttribute(ORDER_GROUP_ATTR) !== orderGroup) row.setAttribute(ORDER_GROUP_ATTR, orderGroup);
        syncPinIndicator(meta, isPinned);
    }

    function syncPinUi() {
        if (stopIfContextLost()) return;
        const sidebar = getSidebar();
        const title = followingSort?.syncTitle(sidebar);
        const sorted = customSort() && Boolean(title);
        if (!runtimeInstalled || (!featureOptions.followingPinEnabled && !sorted)) {
            followingSort?.setWatchVisible(false);
            if (sortScope) {
                sortScope = null;
                resetSort();
            }
            pinList = null;
            cleanupUi();
            return;
        }
        if (featureOptions.followingPinEnabled && !pinnedIdsLoaded) return;

        const following = findFollowingList(sidebar, title?.closest("nav, section"));
        const scope = sorted && following?.section.contains(title) ? following.list : null;
        if (sortScope !== scope) {
            sortScope = scope;
            resetSort();
        }
        const visibleSort = Boolean(
            scope &&
            !document.hidden &&
            title.checkVisibility?.() !== false &&
            !following.section.querySelector('[aria-label="접힘, 펼치기"][aria-expanded="false"]')
        );
        followingSort?.setWatchVisible(visibleSort);
        const needFullSort =
            visibleSort &&
            followingSort.hasSortData &&
            Boolean(following.section.querySelector('button[aria-label="더보기"]'));
        pinList = following?.list || null;
        if (following) maybeLoadSourceSnapshot(following.rows, needFullSort);
        const rankedSource = needFullSort ? rankedSourceForSort(following.rows) : null;
        const rows = following ? syncSourceRows(following, rankedSource) : [];
        if (visibleSort && followingSort.mode === "recent") {
            // 반복 렌더링만으로 오래된 오프라인 상태를 새 목록 조회처럼 기록하지 않는다.
            if (!needFullSort || (!rankedSource.length && sourceNextRetryAt > Date.now()))
                sampleSort(following.rows, followingSort.nativeSampledAt, true);
            if (needFullSort && !sortTimer)
                sortTimer = setTimeout(() => {
                    sortTimer = 0;
                    scheduleSync();
                }, SOURCE_CACHE_TTL_MS);
        } else if (sortTimer) stopSortObservation();
        const activeRows = new Set(rows.map((meta) => meta.row));

        document.querySelectorAll(`[${LIST_ATTR}]`).forEach((list) => {
            if (list !== following?.list) {
                list.removeAttribute(LIST_ATTR);
                list.removeAttribute(PIN_MODE_ATTR);
                list.removeAttribute(SORT_ATTR);
            }
        });
        document.querySelectorAll(`[${ROW_ATTR}]`).forEach((row) => {
            if (!activeRows.has(row)) cleanupRow(row);
        });

        if (!following) {
            clearSourcePresentation();
            cleanupModeButtons();
            return;
        }
        if (following.list.getAttribute(LIST_ATTR) !== "1") following.list.setAttribute(LIST_ATTR, "1");
        for (const meta of rows) syncRow(meta);
        if (scope) {
            if (scope.getAttribute(SORT_ATTR) !== followingSort.mode) scope.setAttribute(SORT_ATTR, followingSort.mode);
            const ordered = rankedSource?.length ? rankedSource : orderedEntries(rows);
            const ranks = new Map(ordered.map((entry, index) => [entry.channelId, index]));
            for (const { row, channelId } of rows) {
                const rank = String(ranks.get(channelId) ?? FOLLOWING_FETCH_SIZE);
                if (row.style.getPropertyValue(SORT_RANK) !== rank) row.style.setProperty(SORT_RANK, rank);
            }
        } else if (following.list.hasAttribute(SORT_ATTR)) {
            following.list.removeAttribute(SORT_ATTR);
            for (const { row } of rows) row.style.removeProperty(SORT_RANK);
        }
        if (pinModeEnabled) {
            if (following.list.getAttribute(PIN_MODE_ATTR) !== "1") following.list.setAttribute(PIN_MODE_ATTR, "1");
        } else following.list.removeAttribute(PIN_MODE_ATTR);
        syncModeButton(featureOptions.followingPinEnabled ? findFollowingRefreshButton(following.section) : null);
    }

    function scheduleSync() {
        if (syncFrame || !runtimeInstalled) return;
        syncFrame = window.requestAnimationFrame(syncUi);
    }

    function syncOfflineRows(rows = []) {
        // 2026-09-11 /lives expanded following sidebar: offline rows link to /{channelId},
        // while live rows link to /live/{channelId}; reuse the pinning parser for both states.
        const next = new Set(
            featureOptions.followingOfflineHidden ? rows.filter((meta) => !meta.isLive).map((meta) => meta.row) : []
        );
        for (const row of hiddenOfflineRows) {
            if (!next.has(row)) row.removeAttribute(OFFLINE_HIDDEN_ATTR);
        }
        hiddenOfflineRows.clear();
        for (const row of next) {
            if (row.getAttribute(OFFLINE_HIDDEN_ATTR) !== "1") row.setAttribute(OFFLINE_HIDDEN_ATTR, "1");
            hiddenOfflineRows.add(row);
        }
    }

    function syncOfflineVisibility() {
        const following = featureOptions.followingOfflineHidden ? findFollowingList(getSidebar()) : null;
        offlineList = following?.list || null;
        const rows = following
            ? [...following.rows, ...getDirectSourceRows(following.list).map(getRowMeta).filter(Boolean)]
            : [];
        syncOfflineRows(rows);
    }

    function syncMutatedFollowingRows(mutations) {
        if (stopIfContextLost()) return;
        if (
            followingSort &&
            !featureOptions.followingPinEnabled &&
            !featureOptions.followingOfflineHidden &&
            !customSort()
        ) {
            followingSort.syncTitle(getSidebar());
            return;
        }
        const list = featureOptions.followingPinEnabled || customSort() ? pinList : offlineList;
        const section = list?.closest("nav, section");
        const sectionChanged = mutations.some((mutation) => {
            const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
            if (mutation.type === "attributes" || !section?.contains(target) || list.contains(target)) return false;
            // 목록을 식별하는 제목이 그대로라면 그 옆의 상태 표시는 예약된 프레임에서 한 번만 확인한다.
            if (
                target.closest("strong") ||
                section.querySelector("header strong")?.textContent.trim() !== "팔로잉 채널"
            )
                return true;
            return mutationMatchesSelector(mutation, FOLLOWING_STRUCTURE);
        });
        if (!list?.isConnected || !getSidebar()?.contains(list) || sectionChanged) {
            // Discover a replacement list once; ordinary row changes stay scoped below.
            syncPinUi();
            syncOfflineVisibility();
            return;
        }
        const rows = new Set();
        const addRow = (node) => {
            let row = node instanceof Element ? node : node?.parentElement;
            while (row && row !== list && row.parentElement !== list) row = row.parentElement;
            if (row?.parentElement === list) rows.add(row);
        };
        for (const mutation of mutations) {
            if (mutation.type === "attributes" || mutation.type === "characterData") addRow(mutation.target);
            if (mutation.type !== "childList") continue;
            addRow(mutation.target);
            if (mutation.target === list) {
                for (const node of mutation.addedNodes) addRow(node);
                for (const node of mutation.removedNodes) {
                    if (node.parentElement === list) continue;
                    if (featureOptions.followingPinEnabled || customSort()) cleanupRow(node);
                    if (hiddenOfflineRows.delete(node)) node.removeAttribute(OFFLINE_HIDDEN_ATTR);
                }
            }
        }
        // Apply only affected rows during mutation delivery, before the browser paints.
        // Our attributes are not observed; syncPinIndicator reuses an existing icon.
        for (const row of rows) {
            const meta = getRowMeta(row);
            if (featureOptions.followingPinEnabled || customSort()) {
                if (meta) syncRow(meta);
                else cleanupRow(row);
            }
            if (featureOptions.followingOfflineHidden && meta && !meta.isLive) {
                if (row.getAttribute(OFFLINE_HIDDEN_ATTR) !== "1") row.setAttribute(OFFLINE_HIDDEN_ATTR, "1");
                hiddenOfflineRows.add(row);
            } else {
                hiddenOfflineRows.delete(row);
                if (row.hasAttribute(OFFLINE_HIDDEN_ATTR)) row.removeAttribute(OFFLINE_HIDDEN_ATTR);
            }
        }
    }

    function shouldRescanFollowing(mutations) {
        if (!runtimeInstalled) return false;
        if (
            followingSort &&
            !featureOptions.followingPinEnabled &&
            !featureOptions.followingOfflineHidden &&
            !customSort()
        )
            return false;
        const list = pinList;
        if ((!featureOptions.followingPinEnabled && !customSort()) || !list?.isConnected) return true;
        const rows = Array.from(list.children);
        // Collapsed lists need source supplementation; only expanded native rows can settle locally.
        if (
            rows.some((row) => row.hasAttribute(SOURCE_ROW_ATTR)) ||
            rows.filter((row) => row.hasAttribute(ROW_ATTR)).length <= COLLAPSED_ROW_COUNT
        )
            return true;
        return mutations.some((mutation) => {
            if (mutation.type === "attributes" && ["href", "aria-expanded"].includes(mutation.attributeName))
                return true;
            let row = mutation.target instanceof Element ? mutation.target : mutation.target?.parentElement;
            while (row && row !== list && row.parentElement !== list) row = row.parentElement;
            return row?.parentElement !== list || !row.hasAttribute(ROW_ATTR);
        });
    }

    function observeSidebar() {
        syncPinUi();
        syncOfflineVisibility();
        scheduleSync();
    }

    function syncUi() {
        syncFrame = 0;
        syncPinUi();
        // Re-read hrefs after pin supplementation; DOM rows may have been reused or replaced.
        syncOfflineVisibility();
    }

    function applyPinOperation(ids, operation) {
        if (ids.includes(operation.channelId) === operation.pinned) return { ids, changed: false };
        if (!operation.pinned) return { ids: ids.filter((id) => id !== operation.channelId), changed: true };
        if (ids.length >= MAX_PINNED_CHANNELS) return { ids, changed: false, full: true };
        return { ids: [...ids, operation.channelId], changed: true };
    }

    // The sidebar shows the stored list with this document's unsaved pin operations applied on top.
    function renderPinnedIds() {
        let ids = persistedChannelIds;
        for (const operation of pendingPinOperations) ids = applyPinOperation(ids, operation).ids;
        pinnedChannelIds = new Set(ids);
        scheduleSync();
    }

    function rememberPersistedPins(rawValue) {
        persistedRawValue = rawValue;
        persistedChannelIds = normalizePinnedIds(rawValue);
    }

    function setPersistedPinnedIds(rawValue) {
        rememberPersistedPins(rawValue);
        pinnedIdsLoaded = true;
        renderPinnedIds();
    }

    // One pin/unpin is written with the last stored value as the expected value. When another tab or a settings
    // file changed the list first, the worker answers with the latest value and only this operation is applied
    // to it again, at most MAX_PIN_WRITE_ATTEMPTS times. The list is never written to chrome.storage directly.
    async function writePinOperation(operation) {
        let rawValue = persistedRawValue;
        for (let attempt = 0; attempt < MAX_PIN_WRITE_ATTEMPTS; attempt += 1) {
            const result = applyPinOperation(normalizePinnedIds(rawValue), operation);
            if (result.full) throw new Error(`팔로잉 채널은 최대 ${MAX_PINNED_CHANNELS}개까지 고정 가능.`);
            if (!result.changed) return;
            const epoch = pinChangeEpoch;
            const expected = rawValue === undefined ? { absent: true } : { value: rawValue };
            try {
                await settingsStoreSet("sync", { [STORAGE_KEY]: result.ids }, { [STORAGE_KEY]: expected });
            } catch (error) {
                const current = error?.code === "conflict" ? error.current?.[STORAGE_KEY] : null;
                if (current?.absent !== true && !Object.hasOwn(current || {}, "value")) throw error;
                rawValue = current.absent === true ? undefined : current.value;
                // A storage.onChanged that arrived meanwhile is at least as new as this answer.
                if (epoch === pinChangeEpoch) rememberPersistedPins(rawValue);
                continue;
            }
            if (epoch === pinChangeEpoch) rememberPersistedPins(result.ids);
            return;
        }
        throw Object.assign(new Error("Settings store: conflict"), { code: "conflict" });
    }

    function persistPinOperation(operation) {
        writeChain = writeChain
            .catch(() => {})
            .then(() => writePinOperation(operation))
            .catch((error) => {
                console.warn("[Cheese Spanner] 팔로잉 채널 고정 저장 실패", error);
            })
            .finally(() => {
                // Success shows the stored list; failure drops only this operation from the optimistic view.
                const index = pendingPinOperations.indexOf(operation);
                if (index >= 0) pendingPinOperations.splice(index, 1);
                renderPinnedIds();
            });
        return writeChain;
    }

    function togglePinned(channelId) {
        const normalizedId = normalizeChzzkChannelId(channelId);
        if (!normalizedId) return;
        const operation = { channelId: normalizedId, pinned: !pinnedChannelIds.has(normalizedId) };
        if (operation.pinned && pinnedChannelIds.size >= MAX_PINNED_CHANNELS) {
            console.warn(`[Cheese Spanner] 팔로잉 채널은 최대 ${MAX_PINNED_CHANNELS}개까지 고정할 수 있습니다.`);
            return;
        }
        pendingPinOperations.push(operation);
        renderPinnedIds();
        void persistPinOperation(operation);
    }

    function setPinMode(enabled) {
        pinModeEnabled = Boolean(enabled);
        scheduleSync();
    }

    function getPinTargetMeta(target) {
        if (!(target instanceof Element)) return null;
        const nativeControl = target.closest("button, input, select, textarea, [contenteditable='true']");
        if (nativeControl && !nativeControl.hasAttribute(PIN_TARGET_ATTR)) return null;
        const row = target.closest(`[${ROW_ATTR}]`);
        if (!(row instanceof HTMLElement)) return null;
        const meta = getRowMeta(row);
        if (!meta || row.getAttribute(CHANNEL_ATTR) !== meta.channelId) return null;
        return meta;
    }

    // 저장 직전에 현재 팔로잉 목록의 직접 행인지 다시 확인해요. 페이지가 복사·이동한 행의 표시 속성은 저장 근거가 아니에요.
    function isCurrentFollowingRow(row) {
        return row instanceof HTMLElement && row.parentElement === findFollowingList(getSidebar())?.list;
    }

    function hasNavigationModifier(event) {
        return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
    }

    function followingDragLink(target) {
        const link = target instanceof Element && target.closest("a[href]");
        if (!(link instanceof HTMLAnchorElement) || !getSidebar()?.contains(link)) return null;
        if (target.closest("button, input, textarea, select, [contenteditable='true']")) return null;
        const following = findFollowingList(getSidebar());
        if (!following?.list.contains(link) || !parseChannelHref(link.getAttribute("href"))) return null;
        const url = new URL(link.href);
        return url.username || url.password ? null : link;
    }

    // 2026-10-11 사용자 보고: 끄는 동안 치지직 행 툴팁(방송 제목, 행 안의 단일 클래스 _tooltip_*)이 그대로 남았어요.
    // 끄는 동안 마우스가 행을 떠났다는 신호가 오지 않으므로, 끌기 중에만 사이드바의 그 툴팁을 감춰요.
    const DRAG_STYLE_ID = "cheese-spanner-sidebar-drag-style";
    const DRAGGING_ATTR = "data-bcsf-link-dragging";
    const DRAG_STYLE_TEXT = `#sidebar[${DRAGGING_ATTR}] [class*="_item_"] [class^="_tooltip_"]{display:none!important}`;

    function setLinkDragging(active) {
        const sidebar = getSidebar();
        if (active) {
            injectStyleOnce(DRAG_STYLE_ID, DRAG_STYLE_TEXT);
            sidebar?.setAttribute(DRAGGING_ATTR, "1");
        } else document.querySelectorAll(`[${DRAGGING_ATTR}]`).forEach((node) => node.removeAttribute(DRAGGING_ATTR));
    }

    // 끄는 도중 목록 갱신으로 원본이 문서에서 빠지면 dragend가 window까지 오지 않아요(Chrome은 아예 보내지
    // 않기도 해요). 분리된 원본에서도 받도록 원본에 직접 듣고, 오지 않으면 끌기가 끝난 뒤에만 오는 포인터 이동
    // (끄는 동안에는 포인터 이벤트가 오지 않아요)이나 놓기에서 원본이 빠진 끌기를 정리해요.
    let dragSource = null;

    function watchDragSource(source) {
        unwatchDragSource();
        if (!(source instanceof Element)) return;
        dragSource = source;
        source.addEventListener("dragend", handleSourceDragEnd);
        window.addEventListener("pointermove", handleDetachedDragInput, true);
        window.addEventListener("drop", handleDetachedDragInput, true);
    }

    function unwatchDragSource() {
        if (!dragSource) return;
        dragSource.removeEventListener("dragend", handleSourceDragEnd);
        window.removeEventListener("pointermove", handleDetachedDragInput, true);
        window.removeEventListener("drop", handleDetachedDragInput, true);
        dragSource = null;
    }

    function handleSourceDragEnd(event) {
        if (event.currentTarget === dragSource) restoreFollowingDrag();
    }

    function handleDetachedDragInput() {
        if (dragSource && !dragSource.isConnected) restoreFollowingDrag();
    }

    function restoreFollowingDrag() {
        const active = followingDrag;
        followingDrag = null;
        unwatchDragSource();
        setLinkDragging(false);
        if (!active) return;
        if (active.link.getAttribute("draggable") === "true")
            restoreOriginalAttribute(active.link, "draggable", active.draggable);
        if (active.link.style.getPropertyValue("-webkit-user-drag") === "element") {
            if (active.style) active.link.style.setProperty("-webkit-user-drag", active.style, active.priority);
            else active.link.style.removeProperty("-webkit-user-drag");
        }
        if (!active.hadStyle && !active.link.style.length) active.link.removeAttribute("style");
    }

    function prepareFollowingDrag(event) {
        if (event.button !== 0 || event.isPrimary === false || event.altKey || stopIfContextLost()) return;
        // 일반 클릭에서는 문서 전체의 드래그 표시를 찾지 않는다.
        if (followingDrag || dragSource) restoreFollowingDrag();
        const link = followingDragLink(event.target);
        if (!link) return;
        // Native channel anchors currently set draggable=false (2026-09-06).
        // Prepare before the browser's mousedown default action; keep ordinary link navigation.
        followingDrag = {
            link,
            href: link.href,
            pointerId: event.pointerId,
            hadStyle: link.hasAttribute("style"),
            draggable: link.getAttribute("draggable"),
            style: link.style.getPropertyValue("-webkit-user-drag"),
            priority: link.style.getPropertyPriority("-webkit-user-drag"),
            started: false,
        };
        link.draggable = true;
        link.style.setProperty("-webkit-user-drag", "element", "important");
    }

    function startFollowingDrag(event) {
        const link = followingDragLink(event.target);
        if (!link || !event.dataTransfer || event.defaultPrevented) return;
        if (followingDrag && (followingDrag.link !== link || followingDrag.href !== link.href)) {
            event.preventDefault();
            restoreFollowingDrag();
            return;
        }
        if (followingDrag) followingDrag.started = true;
        watchDragSource(event.target);
        setLinkDragging(true);
        event.dataTransfer.setData("text/uri-list", link.href);
        event.dataTransfer.setData("text/plain", link.href);
        event.dataTransfer.effectAllowed = "copyLink";
    }

    function endFollowingPointer(event) {
        if (followingDrag && event.pointerId === followingDrag.pointerId && !followingDrag.started)
            restoreFollowingDrag();
    }

    function navigateSourceLink(event, meta) {
        const link = event.target.closest("a[href]");
        if (
            !meta.row.hasAttribute(SOURCE_ROW_ATTR) ||
            !(link instanceof HTMLAnchorElement) ||
            !meta.row.contains(link) ||
            (link.target && link.target !== "_self") ||
            link.hasAttribute("download")
        ) {
            return;
        }
        const handled = !link.dispatchEvent(
            new CustomEvent("cheese-spanner:following-navigate", { bubbles: true, cancelable: true })
        );
        if (!handled) return;
        event.preventDefault();
        event.stopPropagation();
    }

    function handleClick(event) {
        if (stopIfContextLost()) return;
        const button = event.target instanceof Element ? event.target.closest(`[${MODE_BUTTON_ATTR}]`) : null;
        if (button instanceof HTMLButtonElement) {
            event.preventDefault();
            event.stopPropagation();
            // 고정 모드는 고정 목록 저장으로 이어지므로 페이지 스크립트의 합성 클릭(isTrusted false)으로 켜지 않아요.
            if (event.isTrusted) setPinMode(!pinModeEnabled);
            return;
        }
        const refreshButton = event.target instanceof Element ? event.target.closest(REFRESH_BUTTON_SELECTOR) : null;
        if (
            refreshButton instanceof HTMLElement &&
            refreshButton.id !== MODE_BUTTON_ID &&
            REFRESH_LABEL_RE.test(normSpace(refreshButton.getAttribute("aria-label")))
        ) {
            const following = findFollowingList(getSidebar());
            if (following?.section.contains(refreshButton)) {
                const fresh = hasFreshSource(Date.now());
                if (!customSort()) {
                    invalidateSourceSnapshot();
                } else if (sourceForSort && fresh) {
                    // 수동 갱신도 치지직이 직접 조회한다. 보충용 자료의 원래 만료 시각은 연장하지 않는다.
                    checkRefreshedRows = true;
                } else if (event.isTrusted || !fresh) {
                    invalidateSourceSnapshot();
                    if (event.isTrusted) lastSortSignature = "";
                    scheduleSync();
                }
            }
        }
        if (event.defaultPrevented || event.button !== 0 || hasNavigationModifier(event)) return;
        const meta = getPinTargetMeta(event.target);
        if (!meta) return;
        if (!pinModeEnabled) {
            navigateSourceLink(event, meta);
            return;
        }
        if (!event.isTrusted || !isCurrentFollowingRow(meta.row)) return;
        event.preventDefault();
        event.stopPropagation();
        togglePinned(meta.channelId);
    }

    function handleKeyDown(event) {
        if (
            !pinModeEnabled ||
            stopIfContextLost() ||
            !event.isTrusted ||
            event.repeat ||
            hasNavigationModifier(event) ||
            (event.key !== " " && event.key !== "Spacebar")
        ) {
            return;
        }
        const meta = getPinTargetMeta(event.target);
        if (!meta || !isCurrentFollowingRow(meta.row)) return;
        event.preventDefault();
        event.stopPropagation();
        togglePinned(meta.channelId);
    }

    function handlePinnedStorageChange(changes, areaName) {
        if (areaName !== "sync" || !Object.hasOwn(changes || {}, STORAGE_KEY)) return;
        pinChangeEpoch += 1;
        setPersistedPinnedIds(changes[STORAGE_KEY]?.newValue);
    }

    function installRuntime() {
        if (runtimeInstalled) {
            scheduleSync();
            return;
        }
        runtimeInstalled = true;
        const generation = ++runtimeGeneration;
        syncStyle();
        document.addEventListener("click", handleClick, true);
        document.addEventListener("keydown", handleKeyDown, true);
        removeStorageChangeListener = startStorageChangeListener(handlePinnedStorageChange, "sync");
        domObserver = createMutationObserverSync({
            feature: "사이드바",
            target: getSidebar,
            options: {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: ["href", "class", "aria-expanded"],
            },
            schedule: scheduleSync,
            onMutations: syncMutatedFollowingRows,
            shouldSchedule: shouldRescanFollowing,
            onObserved: observeSidebar,
            onBodyReady: observeSidebar,
        });
        const epoch = pinChangeEpoch;
        storageGet(storage, STORAGE_KEY)
            .then((data) => {
                if (!runtimeInstalled || generation !== runtimeGeneration) return;
                // A storage.onChanged that arrived during this read is newer than the late read result.
                if (epoch === pinChangeEpoch) setPersistedPinnedIds(data?.[STORAGE_KEY]);
                if (featureOptions.followingPinEnabled) syncPinUi();
            })
            .catch((error) => {
                if (!runtimeInstalled || generation !== runtimeGeneration) return;
                console.warn("[Cheese Spanner] 팔로잉 채널 고정 목록 로드 실패", error);
                pinnedIdsLoaded = true;
                scheduleSync();
            });
        scheduleSync();
    }

    function uninstallRuntime() {
        if (!runtimeInstalled) return;
        runtimeInstalled = false;
        pinnedIdsLoaded = false;
        runtimeGeneration += 1;
        if (syncFrame) window.cancelAnimationFrame(syncFrame);
        syncFrame = 0;
        domObserver?.disconnectAll?.();
        domObserver = null;
        removeStorageChangeListener?.();
        removeStorageChangeListener = null;
        document.removeEventListener("click", handleClick, true);
        document.removeEventListener("keydown", handleKeyDown, true);
        cleanupUi({ resetMode: true });
        pinList = null;
        syncOfflineRows();
        offlineList = null;
        resetSourceSnapshot();
    }

    function applyOptions(options) {
        if (stopIfContextLost()) return;
        featureOptions = options;
        applyBannerOption();
        applySectionOptions();
        if (!featureOptions.followingPinEnabled) {
            pinModeEnabled = false;
            if (!customSort()) resetSourceSnapshot();
        }
        if (followingSort || featureOptions.followingPinEnabled || featureOptions.followingOfflineHidden)
            installRuntime();
        else uninstallRuntime();
        syncStyle();
    }

    // 접힌 목록 보충과 정렬 재조회는 확장 연결이 끊긴 문서에서 다시 시작하지 않는다.
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let unbindOptions = null;
    const stopIfContextLost = createContextLossGuard(() => {
        lifetime.abort();
        removeRouteListener();
        unbindOptions?.();
        restoreFollowingDrag();
        stopSortObservation();
        sortScope = null;
        featureOptions = { sidebarCheeseFarmHidden: false };
        uninstallRuntime();
        applySectionOptions();
        applyBannerOption();
        syncStyle();
        followingSort?.dispose();
    });

    // Link dragging is independent of pinning. Capture before document-level drag blockers.
    const capture = { capture: true, signal };
    window.addEventListener("pointerdown", prepareFollowingDrag, capture);
    window.addEventListener("pointerup", endFollowingPointer, capture);
    window.addEventListener("pointercancel", endFollowingPointer, capture);
    window.addEventListener("dragstart", startFollowingDrag, capture);
    window.addEventListener("dragend", restoreFollowingDrag, capture);
    window.addEventListener("pagehide", restoreFollowingDrag, { signal });
    if (followingSort) {
        document.addEventListener(
            "visibilitychange",
            () => {
                if (stopIfContextLost()) return;
                if (document.hidden) {
                    followingSort.close();
                    followingSort.setWatchVisible(false);
                    stopSortObservation();
                } else if (customSort()) {
                    invalidateSourceSnapshot();
                    scheduleSync();
                }
            },
            { signal }
        );
        window.addEventListener(
            "pagehide",
            () => {
                followingSort.close();
                followingSort.setWatchVisible(false);
                stopSortObservation();
                resetSourceSnapshot();
            },
            { signal }
        );
        window.addEventListener(
            "pageshow",
            () => {
                if (customSort()) scheduleSync();
            },
            { signal }
        );
    }
    window.addEventListener("blur", restoreFollowingDrag, { signal });
    const removeRouteListener = startPageChangeDetection(() => {
        if (stopIfContextLost()) return;
        followingSort?.close();
        if (customSort()) resetSort();
        restoreFollowingDrag();
    });
    unbindOptions = bindFeatureOptions(applyOptions);
})();
