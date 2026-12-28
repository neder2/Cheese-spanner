/** 치지직 공통 배지와 검증된 작성자 배지를 관리한다. 구독·업적 API는 설정을 열 때만 조회한다. */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    const namespace = (root.chatTools ??= {});
    const { fetchCachedRequest, fetchJson, getLiveChannelIdFromPath, getVodVideoNoFromPath, normalizeChzzkImageUrl } =
        root.utils;
    const { isChatBadgeId, isDiscoveredBadgeId, CHAT_BADGE_AUTO_GROUPS } = globalThis.CheeseSpannerSettings;
    const API = "https://api.chzzk.naver.com";
    const STATIC = "https://ssl.pstatic.net/static/nng/glive/";
    const SUBSCRIPTION =
        /^https:\/\/nng-phinf\.pstatic\.net\/glive\/subscription\/badge\/([a-f0-9]{32})\/([12])\/(\d{1,3})(?:_\d+)?\.png$/;
    const DEFAULT_SUB = /^https:\/\/ssl\.pstatic\.net\/static\/nng\/glive\/icon\/(\d{1,3})m\.png$/;
    const cache = new Map();
    const common = [];
    const byImage = new Map();
    function add(group, id, label, file, role = false) {
        const src = new URL(file + ".png", STATIC).href;
        common.push({ group, id, label, src });
        // 역할·인증 아이콘은 이미지로 네이티브 역할 판정을 덮지 않는다.
        if (!role) byImage.set(src, id);
    }

    const roles = "역할·인증";
    add(roles, "broadcaster", "방송자", "icon/streamer", true);
    add(roles, "manager", "채널·채팅 운영자", "icon/manager", true);
    add(roles, "partner", "파트너", "image/icon_partner_mark", true);
    add(roles, "challenger", "챌린저", "image/icon_challenger_mark", true);
    add(roles, "operator", "치지직 운영자", "icon/owner", true);
    add(roles, "official", "공식 인증", "image/icon_official_mark", true);

    const rank = "후원 순위·피버타임";
    ["gold", "silver", "bronze"].forEach((name, i) =>
        add(rank, "rank" + (i + 1), "주간 후원 " + (i + 1) + "위", "icon/" + name)
    );
    add(rank, "feverDonation", "피버 후원 1위", "image/피버타임_후원리더_128px");
    add(rank, "feverSub", "피버 구독 1위", "image/피버타임_구독리더_128px");
    common.push({ group: "구독", id: "sub1", label: "1티어 전체" }, { group: "구독", id: "sub2", label: "2티어 전체" });
    add("구독·선물", "founder", "1호 팬", "icon/1st");
    for (const count of [1, 10, 50, 100, 250, 500, 1000])
        add("구독·선물", "gift" + count, "구독 선물 " + count + "개", "badge/gift_sub_" + count);

    ["방금 입덕 완료", "따끈한 입덕 완료", "입덕 완료"].forEach((name, i) =>
        add("후원", "fan" + (i + 1), name, "badge/fan_0" + (i + 1))
    );
    ["10만", "100만", "1,000만", "1억"].forEach((amount, i) => {
        add("후원", "cheese" + (i + 1), amount + " 치즈", "icon/cheese0" + (i + 1));
        add("후원", "hot" + (i + 1), amount + " · 최근 후원", "badge/recent_cheese0" + (i + 1));
    });
    for (const month of [1, 2, 3, 6, 9, 12, 18, 24, 30, 36])
        add("치트키", "cheat" + month, "치트키 " + month + "개월", "badge/cheatkey_" + month + "m");
    add("연말 결산", "recap24", "24년 올타임 시청자", "badge/recap_2024");
    add("연말 결산", "recap25", "25년 올타임 시청자", "badge/recap_25");
    add("연말 결산", "recap26", "26년 모범학생", "badge/recap_26");
    add("명예의 전당", "hallGold", "명예의 전당 마스터", "badge/hall_of_fame_master_2026_gold");
    add("명예의 전당", "hallSilver", "명예의 전당", "badge/hall_of_fame_2026_silver");
    ["김도", "레바", "서새봄냥", "칸나", "유니", "리제", "마시로", "타비", "히나", "옥냥이", "풍월량"].forEach(
        (name, i) => add("팝업스토어", "popup" + (i + 1), name, "icon/디지털뱃지_" + name)
    );

    const knownImages = new Set(common.map((item) => item.src).filter(Boolean));
    const CATALOG_KEY = "cheese-spanner:chat-badge-catalog:v1";
    const MAX_DISCOVERED = 128;
    const discovered = new Map();
    const listeners = new Set();
    const pending = new Set();

    function assetId(src) {
        if (typeof src !== "string" || src.length > 500) return "";
        const path = src.split("?")[0];
        if (!path.startsWith(STATIC) || knownImages.has(path) || DEFAULT_SUB.test(path)) return "";
        try {
            const file = decodeURIComponent(path.slice(STATIC.length));
            if (!file.includes("/")) return "";
            const id = "img." + file.replace("/", ".");
            if (!isDiscoveredBadgeId(id) || /[a-f0-9]{24}/i.test(id)) return "";
            return new URL(file, STATIC).href === path ? id : "";
        } catch {
            return "";
        }
    }

    function assetInfo(id) {
        if (!isDiscoveredBadgeId(id)) return null;
        const [, directory, stem, extension] = id.split(".");
        const src = new URL(directory + "/" + stem + "." + extension, STATIC).href;
        if (assetId(src) !== id) return null;
        let group = "기타 배지";
        let label = stem.replace(/[_-]+/g, " ");
        const cheat = /^cheatkey_(\d+)m$/.exec(stem);
        const gift = /^gift_sub_(\d+)$/.exec(stem);
        if (cheat) {
            group = "치트키";
            label = "치트키 " + cheat[1] + "개월";
        } else if (gift) {
            group = "구독·선물";
            label = "구독 선물 " + gift[1] + "개";
        } else if (/^(?:recent_cheese|cheese|fan_)\d+$/.test(stem)) group = "후원";
        else if (stem.startsWith("피버타임_")) group = "후원 순위·피버타임";
        else if (stem.startsWith("recap_")) group = "연말 결산";
        else if (stem.startsWith("hall_of_fame_")) group = "명예의 전당";
        else if (stem.startsWith("디지털뱃지_")) {
            group = "팝업스토어";
            label = stem.slice("디지털뱃지_".length);
        }
        return { group, id, label: label.trim() || stem, src };
    }

    function validCatalog(ids) {
        return Array.isArray(ids) && ids.length <= MAX_DISCOVERED && ids.every(isDiscoveredBadgeId);
    }

    // 채팅이나 계정 정보 없이 공용 이미지 식별자만 기기에 캐시한다.
    async function readCatalog() {
        if (globalThis.chrome?.extension?.inIncognitoContext) return [];
        const data = await root.utils.storageGet(globalThis.chrome?.storage?.local, [CATALOG_KEY]);
        const ids = data[CATALOG_KEY];
        if (ids === undefined) return [];
        if (!validCatalog(ids)) throw new Error("invalid-badge-catalog");
        return ids;
    }

    async function flushCatalog() {
        const batch = [...pending];
        pending.clear();
        for (const listener of listeners) listener();
        if (globalThis.chrome?.extension?.inIncognitoContext || !globalThis.chrome?.storage?.local?.set) return;
        try {
            // 같은 치지직 출처의 탭끼리만 공유하는 캐시다. 저장한 선택은 별도 워커 큐에서 처리한다.
            await navigator.locks.request(CATALOG_KEY, { signal: AbortSignal.timeout(3000) }, async () => {
                const prior = await readCatalog();
                const merged = new Set(prior);
                for (const id of batch) merged.add(id);
                if (merged.size !== prior.length)
                    await root.utils.storageSet(chrome.storage.local, {
                        [CATALOG_KEY]: [...merged].slice(-MAX_DISCOVERED),
                    });
            });
        } catch {
            // 읽기·잠금·쓰기 실패 시 현재 탭의 목록만 유지한다.
        }
    }

    function remember(ids) {
        for (const id of ids) {
            if (discovered.has(id) || discovered.size >= MAX_DISCOVERED) continue;
            const item = assetInfo(id);
            if (!item) continue;
            discovered.set(id, item);
            if (!pending.size) queueMicrotask(flushCatalog);
            pending.add(id);
        }
    }

    async function watchCatalog(publish, signal) {
        if (signal.aborted) return;
        let stored = null;
        function notify() {
            if (signal.aborted) return;
            const items = new Map(discovered);
            for (const id of stored || []) {
                if (items.has(id)) continue;
                const item = assetInfo(id);
                if (item) items.set(id, item);
            }
            publish([...items.values()]);
        }
        const privateWindow = globalThis.chrome?.extension?.inIncognitoContext;
        const unsubscribe = privateWindow
            ? null
            : root.utils.startStorageChangeListener((changes) => {
                  if (signal.aborted || !Object.hasOwn(changes, CATALOG_KEY)) return;
                  const ids = changes[CATALOG_KEY].newValue;
                  if (ids !== undefined && !validCatalog(ids)) return;
                  stored = ids || [];
                  notify();
              }, "local");
        listeners.add(notify);
        signal.addEventListener(
            "abort",
            () => {
                listeners.delete(notify);
                unsubscribe?.();
            },
            { once: true }
        );
        notify();
        if (privateWindow) return;
        const initial = await readCatalog();
        // 열자마자 다른 탭에서 갱신한 목록을 늦은 최초 읽기로 덮지 않는다.
        if (stored === null && !signal.aborted) {
            stored = initial;
            notify();
        }
    }

    function targets(value, shouldDiscover = () => false) {
        const selected = new Set(value.split(",").filter(Boolean));
        for (const item of common) if (selected.has(CHAT_BADGE_AUTO_GROUPS[item.group])) selected.add(item.id);
        const hasSubscription = [...selected].some((id) => id.startsWith("sub") || id.startsWith("auto-tier"));
        const images =
            hasSubscription ||
            [...selected].some((id) => id.startsWith("img.") || id.startsWith("auto-")) ||
            [...byImage.values()].some((id) => selected.has(id));
        const awards = selected.has("auto-awards") || [...selected].some((id) => id.startsWith("award-"));
        function matches(src, metadata) {
            const path = src.split("?")[0];
            const standard = hasSubscription && DEFAULT_SUB.exec(path);
            if (standard) {
                // 양쪽 티어가 기본 이미지를 공유하고 2개월도 1m.png를 쓰므로 같은 프로필로 구분한다.
                if (!metadata?.tier) return false;
                const tier = "sub" + metadata.tier;
                if (selected.has(tier) || selected.has("auto-tier" + metadata.tier)) return true;
                if (standard[1] === "1" && !metadata.months) return false;
                const month = standard[1] === "1" && metadata.months === 2 ? 2 : standard[1];
                return selected.has(tier + "-" + month);
            }
            const sub = SUBSCRIPTION.exec(path);
            if (!sub) {
                if (selected.has(byImage.get(path))) return true;
                // 파일명만으로 발견한 배지는 같은 메시지의 활성 이미지와 대조한 뒤에만 적용한다.
                if (!metadata) return false;
                const id = assetId(path);
                if (!id) return false;
                const item = discovered.get(id) || assetInfo(id);
                return selected.has(id) || selected.has(CHAT_BADGE_AUTO_GROUPS[item?.group]);
            }
            if (metadata?.tier && metadata.tier !== Number(sub[2])) return false;
            const tier = "sub" + sub[2];
            return selected.has(tier) || selected.has("auto-tier" + sub[2]) || selected.has(tier + "-" + sub[3]);
        }
        return {
            has: (key) => selected.has(key),
            images,
            awards,
            matches,
            shouldDiscover,
            candidate: (src) => Boolean(assetId(src)),
            needsTier: (src) => hasSubscription && DEFAULT_SUB.test(src.split("?")[0]),
            matchesAward: (id) =>
                Boolean(id && id !== "none" && (selected.has("auto-awards") || selected.has("award-" + id))),
        };
    }

    async function request(path, signal) {
        const response = await fetchJson(API + path, {
            credentials: "omit",
            redirect: "error",
            monitorFeature: "채팅 도구",
            signal,
        });
        if (response?.code !== 200 || !response.content) throw new Error("badge-list");
        return response.content;
    }

    function cached(key, signal, load) {
        return fetchCachedRequest(cache, key, load, { signal, ttlMs: 300000, maxEntries: 5, timeoutMs: 12000 });
    }

    async function subscriptions(signal) {
        const video = getVodVideoNoFromPath();
        const detail = video ? await root.vodDetailStore.fetchVideoDetail(video, { signal }) : null;
        const channel = video ? detail?.channel?.channelId || detail?.channelId : getLiveChannelIdFromPath();
        if (!/^[a-f0-9]{32}$/.test(channel)) throw new Error("channel");
        return cached(channel, signal, async (sharedSignal) => {
            const data = await request("/commercial/v1/channels/" + channel + "/subscription/tiers", sharedSignal);
            const entries = [];
            if (!Array.isArray(data.subscriptionTierInfoList)) throw new Error("tiers");
            for (const tier of data.subscriptionTierInfoList.slice(0, 2)) {
                if (!Array.isArray(tier?.subscriptionBadgeList)) continue;
                for (const badge of tier.subscriptionBadgeList.slice(0, 120)) {
                    const src = normalizeChzzkImageUrl(badge?.imageUrl);
                    const path = src.split("?")[0];
                    const match = SUBSCRIPTION.exec(path);
                    if (
                        !DEFAULT_SUB.test(path) &&
                        (!match ||
                            match[1] !== channel ||
                            Number(match[2]) !== tier.tier ||
                            Number(match[3]) !== badge.month)
                    )
                        continue;
                    const id = "sub" + tier.tier + "-" + badge.month;
                    if (![1, 2].includes(tier.tier) || !Number.isInteger(badge.month) || !isChatBadgeId(id)) continue;
                    entries.push({
                        group: "구독 · " + tier.tier + "티어",
                        id,
                        label: tier.tier + "티어 " + badge.month + "개월",
                        src,
                    });
                }
            }
            return entries;
        });
    }

    function achievements(signal) {
        return cached("awards", signal, async (sharedSignal) => {
            const entries = [];
            for (let page = 0; page < 4; page++) {
                const data = await request(
                    "/service/v1/badges/assets?badgeType=CHANNEL_ACHIEVEMENT&size=100&page=" + page,
                    sharedSignal
                );
                if (!Array.isArray(data.data) || data.data.length > 100) throw new Error("awards");
                for (const item of data.data) {
                    if (
                        item?.type !== "CHANNEL_ACHIEVEMENT" ||
                        typeof item.badgeId !== "string" ||
                        !isChatBadgeId("award-" + item.badgeId) ||
                        typeof item.title !== "string" ||
                        !item.title.trim()
                    )
                        continue;
                    const src = normalizeChzzkImageUrl(item.imageUrl);
                    if (!src.startsWith("https://nng-phinf.pstatic.net/") || src.length > 500) continue;
                    entries.push({
                        group: "스트리머 업적",
                        id: "award-" + item.badgeId,
                        label: item.title.trim().slice(0, 100),
                        src,
                    });
                }
                if (!(data.totalPages > page + 1)) return entries;
            }
            throw new Error("award-limit");
        });
    }

    namespace.badges = { common, targets, subscriptions, achievements, assetId, assetInfo, remember, watchCatalog };
})();
