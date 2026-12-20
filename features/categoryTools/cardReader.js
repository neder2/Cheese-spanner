(() => {
    function createCategoryToolsCardReader({
        injectedCategoryBindings,
        hasValidCategoryMetadataBinding,
        getRoute,
        isCurrentFollowerRow,
    }) {
        const { categoryKey, normalizeCategory } = CheeseSpanner.categoryExclusions;

        // 카드 링크의 카테고리·태그 해석은 href 문자열에만 달려 있어 문자열마다 한 번만 한다.
        const HREF_PARSE_CACHE_LIMIT = 2000;
        const categoryHrefCache = new Map();
        const tagHrefCache = new Map();
        let cardHrefMemo = null;

        function categoryFromMeta(meta) {
            return normalizeCategory({
                categoryType: meta?.categoryType,
                categoryId: meta?.categoryId,
                categoryValue: meta?.categoryName,
            });
        }

        function categoryIdentityFromMeta(meta) {
            return categoryKey(meta?.categoryType, meta?.categoryId)
                ? { categoryType: meta.categoryType, categoryId: meta.categoryId }
                : null;
        }

        function readCachedHref(cache, href, parse) {
            if (cache.has(href)) return cache.get(href);
            if (cache.size >= HREF_PARSE_CACHE_LIMIT) cache.clear();
            const value = parse(href);
            cache.set(href, value);
            return value;
        }

        function parseCategoryHref(href) {
            try {
                const url = new URL(href, location.origin);
                if (url.origin !== "https://chzzk.naver.com") return null;
                const match = url.pathname.match(/^\/category\/([^/]+)\/([^/]+)\/lives\/?$/);
                if (!match) return null;
                const categoryType = decodeURIComponent(match[1]);
                const categoryId = decodeURIComponent(match[2]);
                return categoryKey(categoryType, categoryId) ? Object.freeze({ categoryType, categoryId }) : null;
            } catch (_) {
                return null;
            }
        }

        function categoryFromHref(href) {
            return readCachedHref(categoryHrefCache, String(href ?? ""), parseCategoryHref);
        }

        function categoryFromLink(anchor) {
            return categoryFromHref(anchor.getAttribute("href"));
        }

        // 같은 동기 구간에서는 페이지가 카드 링크를 바꿀 수 없어 카드마다 링크 주소를 한 번만 읽는다.
        // 다음 microtask에서 비우므로 await로 화면에 양보한 뒤의 재판정은 언제나 현재 DOM을 새로 읽는다.
        function readCardLinks(card) {
            if (!cardHrefMemo) {
                cardHrefMemo = new WeakMap();
                queueMicrotask(() => {
                    cardHrefMemo = null;
                });
            }
            let links = cardHrefMemo.get(card);
            if (!links) {
                const anchors = Array.from(card.querySelectorAll("a[href]"));
                links = { anchors, hrefs: anchors.map((anchor) => anchor.getAttribute("href") || "") };
                cardHrefMemo.set(card, links);
            }
            return links;
        }

        function readCardHrefs(card) {
            return readCardLinks(card).hrefs;
        }

        function currentRowCategory(row) {
            const card = row?.entry?.card;
            const route = getRoute();
            if (!card?.isConnected || !isCurrentFollowerRow(route, row)) return null;
            const binding = injectedCategoryBindings.get(card);
            if (binding) {
                const meta = row.meta;
                if (
                    binding.id !== row.entry.id ||
                    binding.channelId !== meta?.channelId ||
                    !hasValidCategoryMetadataBinding(binding) ||
                    !hasValidCategoryMetadataBinding(meta) ||
                    binding.liveId !== meta?.liveId
                )
                    return null;
                return categoryIdentityFromMeta(meta);
            }
            const categories = readCardHrefs(card).map(categoryFromHref).filter(Boolean);
            if (
                !categories.length ||
                categories.some((category) => categoryKey(category) !== categoryKey(categories[0]))
            )
                return null;
            return categories[0];
        }

        function parseTagHref(href) {
            try {
                const url = new URL(href, location.origin);
                if (url.origin !== "https://chzzk.naver.com") return "";
                if (url.pathname === "/watchparty/all") return "같이보기";
                if (url.pathname === "/watchpartyPLUS/all") return "같이보기+";
                // 대회 번호에는 이름이 없으므로 해당 카드의 현재 링크 글자를 읽는다.
                if (/^\/watchparty\/\d+\/?$/.test(url.pathname)) return true;
                if (url.hash === "#drops" && /^\/category\/[^/]+\/[^/]+\/lives\/?$/.test(url.pathname)) return "드롭스";
                return url.searchParams.get("tags") || "";
            } catch (_) {
                return "";
            }
        }

        function tagFromHref(href) {
            return readCachedHref(tagHrefCache, String(href ?? ""), parseTagHref);
        }

        function nativeCardTags(card) {
            const links = readCardLinks(card);
            if (!links.tags) {
                links.tags = [];
                links.hasTagStrip = Boolean(card.querySelector("[class*='information'][class*='link']"));
                links.hrefs.forEach((href, i) => {
                    const tag = tagFromHref(href);
                    if (tag) links.tags.push(tag === true ? links.anchors[i].textContent.trim() : tag);
                });
                // 프라임 등 링크 없는 배지도 네이티브 태그 요소 안의 이름만 사용한다.
                for (const badge of card.querySelectorAll('[class*="item_tag"]:not(a)'))
                    links.tags.push(badge.textContent.trim());
            }
            return links.tags;
        }

        function currentRowTags(row) {
            const card = row?.entry?.card;
            const route = getRoute();
            if (!card?.isConnected || !isCurrentFollowerRow(route, row)) return [];
            const meta = row.meta;
            const metaTags =
                hasValidCategoryMetadataBinding(meta) && meta.id === row.entry.id && Array.isArray(meta.tags)
                    ? meta.tags
                    : [];
            const binding = injectedCategoryBindings.get(card);
            if (binding) {
                // 추가 카드의 템플릿 태그 링크는 옛 값일 수 있어 결합이 확인된 메타데이터 태그만 쓴다.
                return binding.id === row.entry.id &&
                    binding.channelId === meta?.channelId &&
                    hasValidCategoryMetadataBinding(binding) &&
                    binding.liveId === meta?.liveId
                    ? metaTags
                    : [];
            }
            // 원본 카드는 현재 태그 링크를 읽고, 카드에 일부 태그만 보일 수 있어 같은 채널의 메타데이터 태그도 함께 본다.
            const nativeTags = nativeCardTags(card);
            // 원본 태그 줄이 바뀌었으면 이전 응답의 대회·드롭스 배지를 되살리지 않는다.
            const supplement =
                readCardLinks(card).hasTagStrip && metaTags.length && Array.isArray(meta.cardTags)
                    ? meta.cardTags.filter((tag) => tag.kind === "tag").map((tag) => tag.name)
                    : metaTags;
            return [...nativeTags, ...supplement];
        }
        return {
            categoryFromMeta,
            categoryIdentityFromMeta,
            categoryFromLink,
            readCardLinks,
            readCardHrefs,
            currentRowCategory,
            tagFromHref,
            nativeCardTags,
            currentRowTags,
        };
    }
    CheeseSpanner.createCategoryToolsCardReader = createCategoryToolsCardReader;
})();
