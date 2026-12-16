/** 전체 방송의 정렬 탭과 새로고침 버튼에서 활성 목록과 라이브 썸네일을 갱신한다. */
(() => {
    const FLAG = "__cheeseSpannerLiveListRefreshInstalled";
    const ID = "cheese-spanner-live-list-refresh";
    const LABEL = "현재 정렬 기준으로 방송 목록, 시청자 수, 썸네일 새로고침";
    const SORT_SELECTOR = ':is(#POPULAR, #UNPOPULAR, #LATEST, #RECOMMEND)[role="tab"]';
    const THUMBNAIL_SELECTOR =
        'a[class*="_thumbnail_"][href^="/live/"] > img[src^="https://livecloud-thumb.akamaized.net/"]:not([srcset])';
    const LIVE_THUMBNAIL_PATH =
        /^\/chzzk\/livecloud\/KR\/stream\/\d+\/live\/\d+\/record\/\d+\/thumbnail\/image_(\d+)\.jpg$/;
    const THUMBNAIL_LIMIT = 2000;
    if (window[FLAG]) return;
    window[FLAG] = true;
    const refreshedThumbnails = new Map();
    let button = null;
    let anchor = null;
    let frame = 0;
    let sortFrame = 0;
    let requestedSort = null;
    let thumbnailFrame = 0;
    let thumbnailObserver = null;
    let observer = null;
    let generation = 0;
    let pendingRevision = null;
    let cooldown = 0;
    let listRevision = 0;
    let stopQueryWatch = null;
    let moreButton = null;
    let moreCache = null;
    let stopMoreWatch = null;
    let moreQuery = null;
    let loadingMore = false;

    // 2026-11-08 공개 index-BcgE118t.js: all-lives, [queryName, routeKey, filters].
    // QueryClientProvider의 client를 현재 정렬 버튼의 조상에서만 찾는다.
    function getClient(node) {
        const key = Object.getOwnPropertyNames(node).find((name) => name.startsWith("__reactFiber$"));
        let fiber = key ? node[key] : null;
        for (let depth = 0; fiber && depth < 100; depth++, fiber = fiber.return) {
            const client = fiber.memoizedProps?.client;
            if (typeof client?.getQueryCache === "function" && typeof client.refetchQueries === "function")
                return client;
        }
        return null;
    }

    function activeListQuery(cache) {
        const matches = cache
            ?.findAll({ type: "active" })
            .filter(
                (query) =>
                    Array.isArray(query.queryKey) && query.queryKey.length === 3 && query.queryKey[0] === "all-lives"
            );
        return matches?.length === 1 ? matches[0] : null;
    }

    function queryIdentity(query) {
        return query ? (query.queryHash ?? JSON.stringify(query.queryKey)) : "";
    }

    function selectedSort() {
        return anchor?.closest('[role="tablist"]')?.querySelector(`${SORT_SELECTOR}[aria-selected="true"]`)?.id;
    }

    function syncRefreshButton() {
        if (!button) return;
        if (moreButton) schedule();
        button.disabled = pendingRevision !== null || Boolean(cooldown);
        if (button.disabled) button.setAttribute("data-refreshing", "1");
        else button.removeAttribute("data-refreshing");
    }

    function clearRefreshFeedback() {
        listRevision++;
        pendingRevision = null;
        syncRefreshButton();
        if (sortFrame) cancelAnimationFrame(sortFrame);
        sortFrame = 0;
        if (thumbnailFrame) cancelAnimationFrame(thumbnailFrame);
        thumbnailFrame = 0;
        stopQueryWatch?.();
        stopQueryWatch = null;
        if (button) button.title = LABEL;
    }

    function onSortClick(event) {
        const sort = event.target.closest?.(SORT_SELECTOR);
        if (!sort || !anchor?.isConnected || anchor.closest('[role="tablist"]') !== sort.closest('[role="tablist"]'))
            return;
        const changed = sort.id !== selectedSort();
        if (!changed && pendingRevision !== null) return;
        clearRefreshFeedback();
        requestedSort = { id: sort.id, changed, clickedAt: Date.now() };
        if (!changed) refreshSelectedSort();
    }

    // 치지직의 탭 선택과 활성 쿼리 교체가 같은 시점에 끝나지 않을 수 있다.
    function refreshSelectedSort() {
        if (!requestedSort || sortFrame || selectedSort() !== requestedSort.id) return;
        sortFrame = requestAnimationFrame(() => {
            sortFrame = 0;
            if (!requestedSort || selectedSort() !== requestedSort.id || !anchor?.isConnected) return;
            refresh(requestedSort);
        });
    }

    function newerThumbnailSrc(src, date, expected) {
        const url = new URL(src);
        const previousDate = url.searchParams.get("date");
        const match = LIVE_THUMBNAIL_PATH.exec(url.pathname);
        if (!match || !/^\d{13}$/.test(previousDate) || previousDate >= date) return null;
        url.searchParams.set("date", date);
        if (expected && url.href !== expected.replace("{type}", match[1])) return null;
        return url.href;
    }

    function rememberThumbnail(href, src, date) {
        refreshedThumbnails.delete(href);
        refreshedThumbnails.set(href, { date, src });
        if (refreshedThumbnails.size > THUMBNAIL_LIMIT)
            refreshedThumbnails.delete(refreshedThumbnails.keys().next().value);
    }

    // 정렬 복귀 시 치지직이 새 카드에 이전 date를 다시 넣는다. 링크와 date 외 주소가 모두 같을 때만 복원한다.
    function restoreThumbnail(image) {
        if (!image.matches(THUMBNAIL_SELECTOR)) return;
        const saved = refreshedThumbnails.get(image.parentElement.getAttribute("href"));
        if (!saved) return;
        const src = image.getAttribute("src");
        if (src === saved.src) return;
        const refreshed = newerThumbnailSrc(src, saved.date, saved.src);
        if (refreshed) image.src = refreshed;
    }

    function watchThumbnails(list) {
        if (thumbnailObserver || !refreshedThumbnails.size) return;
        function check(node) {
            if (node.nodeType !== Node.ELEMENT_NODE || !list.contains(node)) return;
            if (node.localName === "img") restoreThumbnail(node);
            else if (node.firstElementChild) node.querySelectorAll("img").forEach(restoreThumbnail);
        }
        thumbnailObserver = new MutationObserver((records) => {
            if (!list.isConnected || anchor?.closest("section") !== list || location.pathname !== "/lives") return;
            for (const record of records) {
                if (record.type === "attributes") check(record.target);
                else record.addedNodes.forEach(check);
            }
        });
        thumbnailObserver.observe(list, { childList: true, subtree: true, attributeFilter: ["src", "href"] });
    }

    // 정렬 직후에는 응답이 끝나도 카드가 없을 수 있다. 응답 주소는 DOM의 현재 이미지와 대조하는 데만 쓴다.
    function refreshQueryThumbnails(list, pages) {
        const date = String(Date.now());
        for (const page of pages) {
            if (!Array.isArray(page?.data)) continue;
            for (const row of page.data) {
                const id = row?.channel?.channelId;
                if (typeof id !== "string" || !id || typeof row.liveImageUrl !== "string" || !row.liveImageUrl)
                    continue;
                rememberThumbnail(`/live/${id}`, `${row.liveImageUrl}?date=${date}`, date);
            }
        }
        list.querySelectorAll(THUMBNAIL_SELECTOR).forEach(restoreThumbnail);
        watchThumbnails(list);
    }

    function refreshThumbnails(list, thumbnails) {
        const date = String(Date.now());
        for (const { image, link, href, src } of thumbnails) {
            if (
                image.parentElement !== link ||
                !list.contains(link) ||
                link.getAttribute("href") !== href ||
                image.getAttribute("src") !== src ||
                !image.matches(THUMBNAIL_SELECTOR)
            )
                continue;
            const refreshed = newerThumbnailSrc(src, date);
            if (!refreshed) continue;
            rememberThumbnail(href, refreshed, date);
            image.src = refreshed;
        }
        watchThumbnails(list);
    }

    function readThumbnails(list) {
        return Array.from(list.querySelectorAll(THUMBNAIL_SELECTOR), (image) => ({
            image,
            link: image.parentElement,
            href: image.parentElement.getAttribute("href"),
            src: image.getAttribute("src"),
        }));
    }

    async function refresh(sortClick) {
        if (
            pendingRevision !== null ||
            (!sortClick && cooldown) ||
            location.pathname !== "/lives" ||
            !anchor?.isConnected
        )
            return;
        clearRefreshFeedback();
        const current = button;
        const token = generation;
        const listToken = listRevision;
        const sort = selectedSort();
        let stillActive = () => true;
        const canReport = () =>
            token === generation &&
            listToken === listRevision &&
            sort === selectedSort() &&
            location.pathname === "/lives" &&
            current.isConnected &&
            stillActive();
        try {
            const client = getClient(anchor);
            const cache = client?.getQueryCache();
            const query = activeListQuery(cache);
            if (sortClick && query?.queryKey[2]?.sortType !== sortClick.id) {
                stopQueryWatch = cache?.subscribe?.((event) => {
                    if (event.query && event.query.queryKey?.[0] !== "all-lives") return;
                    if (["observerAdded", "observerOptionsUpdated"].includes(event.type)) refreshSelectedSort();
                });
                return;
            }
            requestedSort = null;
            pendingRevision = listToken;
            if (cooldown) clearTimeout(cooldown);
            cooldown = window.setTimeout(() => {
                cooldown = 0;
                syncRefreshButton();
            }, 1000);
            syncRefreshButton();
            if (!query) throw new Error("Current live list unavailable");
            const identity = queryIdentity(query);
            stillActive = () => {
                try {
                    return queryIdentity(activeListQuery(cache)) === identity;
                } catch (_) {
                    return false;
                }
            };
            // The displayed result still belongs to this query after the request settles.
            stopQueryWatch = cache.subscribe?.((event) => {
                if (token !== generation || listToken !== listRevision) return;
                if (!["observerAdded", "observerRemoved", "observerOptionsUpdated"].includes(event?.type)) return;
                if (event.query && event.query.queryKey?.[0] !== "all-lives") return;
                if (!stillActive()) clearRefreshFeedback();
            });
            const list = anchor.closest("section");
            const thumbnails =
                list && !sortClick?.changed && !Array.isArray(query.state?.data?.pages) ? readThumbnails(list) : null;
            // 정렬 전환으로 이미 끝난 조회는 재사용하고, 진행 중이면 취소하지 않고 같은 응답을 기다린다.
            const alreadyFetched =
                sortClick?.changed &&
                query.state?.status === "success" &&
                query.state.fetchStatus === "idle" &&
                query.state.dataUpdatedAt >= sortClick.clickedAt;
            if (!alreadyFetched) {
                await client.refetchQueries(
                    { queryKey: query.queryKey, exact: true, type: "active" },
                    { throwOnError: true, cancelRefetch: false }
                );
            }
            if (!canReport()) return;
            const pages = query.state?.data?.pages;
            if (list && anchor.closest("section") === list && Array.isArray(pages)) {
                refreshQueryThumbnails(list, pages);
            } else if (list && (sortClick?.changed || thumbnails?.length)) {
                // 정렬 전환 때는 로딩 중 카드를 모두 지우므로 새 정렬의 렌더 이후에 읽는다.
                thumbnailFrame = requestAnimationFrame(() => {
                    thumbnailFrame = requestAnimationFrame(() => {
                        thumbnailFrame = 0;
                        if (canReport() && anchor?.closest("section") === list)
                            refreshThumbnails(list, thumbnails ?? readThumbnails(list));
                    });
                });
            }
            current.title = "방송 목록 새로고침 완료";
            window.dispatchEvent(new CustomEvent("cheese-spanner:live-list-refreshed"));
        } catch (_) {
            if (canReport()) {
                current.title = "방송 목록 새로고침 실패. 다시 시도";
            }
        } finally {
            if (pendingRevision === listToken) {
                pendingRevision = null;
                syncRefreshButton();
            }
        }
    }

    function resetMore() {
        stopMoreWatch?.();
        moreCache = stopMoreWatch = moreQuery = null;
        loadingMore = false;
        moreButton?.remove();
        moreButton = null;
    }

    // 필터가 원본 카드를 모두 가리면 하단 감지점까지 스크롤할 수 없다.
    // 현재 정렬에 연결된 원본 무한 목록만 한 페이지씩 진행한다.
    function nextPage() {
        const sort = selectedSort();
        if (!["UNPOPULAR", "LATEST"].includes(sort)) return null;
        const query = activeListQuery(moreCache);
        if (!query || query.queryKey[2]?.sortType !== sort) return null;
        const observers = query.observers?.filter((item) => item.getCurrentQuery?.() === query);
        if (observers?.length !== 1) return null;
        const result = observers[0].getCurrentResult?.();
        if (!result?.hasNextPage || typeof result.fetchNextPage !== "function") return null;
        return { query, result };
    }

    async function loadMore(event) {
        const current = event.currentTarget;
        if (
            current !== moreButton ||
            loadingMore ||
            current.getAttribute("aria-disabled") === "true" ||
            !current.isConnected ||
            current.parentElement.hidden ||
            location.pathname !== "/lives" ||
            !anchor?.isConnected
        )
            return;
        try {
            const page = nextPage();
            if (
                !page ||
                page.query !== moreQuery ||
                page.query.state?.fetchStatus !== "idle" ||
                pendingRevision !== null
            )
                return;
            loadingMore = true;
            current.setAttribute("aria-disabled", "true");
            current.textContent = "불러오는 중…";
            await page.result.fetchNextPage({ cancelRefetch: false });
        } catch (_) {
            // 네이티브 오류 상태에서 다음 요청을 다시 시도할 수 있다.
        } finally {
            if (current === moreButton) {
                loadingMore = false;
                schedule();
            }
        }
    }

    function syncMore() {
        const group = document.getElementById("cheese-spanner-category-filter-chips");
        if (
            !group ||
            group.hidden ||
            !["UNPOPULAR", "LATEST"].includes(selectedSort()) ||
            !anchor.closest("section")?.contains(group)
        )
            return resetMore();
        try {
            if (!moreCache) {
                moreCache = getClient(anchor)?.getQueryCache();
                stopMoreWatch = moreCache?.subscribe?.((event) => {
                    if (event.query?.queryKey?.[0] === "all-lives" || !event.query) schedule();
                });
            }
            const page = nextPage();
            if (moreQuery !== (page?.query ?? null)) {
                moreButton?.remove();
                moreButton = null;
                moreQuery = page?.query ?? null;
                loadingMore = false;
            }
            if (!page) return;
            if (!moreButton) {
                moreButton = document.createElement("button");
                moreButton.id = "cheese-spanner-live-list-more";
                moreButton.className = "bcgt-more";
                moreButton.type = "button";
                moreButton.addEventListener("click", loadMore);
            }
            const busy = pendingRevision !== null || page.query.state?.fetchStatus !== "idle" || loadingMore;
            // 연속해서 다음 쪽을 키보드로 찾을 수 있도록 요청 중에도 초점을 유지한다.
            if (moreButton.getAttribute("aria-disabled") !== String(busy))
                moreButton.setAttribute("aria-disabled", String(busy));
            const text = busy
                ? "불러오는 중…"
                : page.result.isFetchNextPageError
                  ? "다시 불러오기"
                  : "다음 방송 더 보기";
            if (moreButton.textContent !== text) moreButton.textContent = text;
            if (moreButton.parentElement !== group) group.append(moreButton);
        } catch (_) {
            resetMore();
        }
    }

    function remove() {
        generation++;
        resetMore();
        requestedSort = null;
        clearRefreshFeedback();
        thumbnailObserver?.disconnect();
        thumbnailObserver = null;
        if (cooldown) clearTimeout(cooldown);
        cooldown = 0;
        button?.remove();
        button = anchor = null;
    }

    function mount() {
        frame = 0;
        if (location.pathname !== "/lives") return;
        const next = document.querySelector('button#RECOMMEND[role="tab"]');
        const group = next?.closest('[role="tablist"]');
        if (!next || !group?.querySelector("button#POPULAR") || !group.querySelector("button#LATEST")) {
            if (button) remove();
            return;
        }
        if (anchor !== next) remove();
        anchor = next;
        if (!button) {
            if (!document.getElementById(`${ID}-style`)) {
                const style = document.createElement("style");
                style.id = `${ID}-style`;
                style.textContent = `
                    #${ID}{display:inline-flex;align-items:center;gap:4px;margin-left:8px;vertical-align:middle}
                    #${ID}:focus-visible{outline:2px solid var(--bct-focus-ring,var(--sem-color-content-brand-strong,#00ffa3));outline-offset:2px}
                    #${ID} svg{width:14px;height:14px;flex:none}
                    #${ID}[data-refreshing="1"] svg{animation:cheese-spanner-list-refresh-spin 1s linear infinite}
                    @keyframes cheese-spanner-list-refresh-spin{to{transform:rotate(360deg)}}
                    @media(prefers-reduced-motion:reduce){#${ID}[data-refreshing="1"] svg{animation:none}}
                `;
                document.head.appendChild(style);
            }
            button = document.createElement("button");
            button.id = ID;
            button.type = "button";
            button.innerHTML =
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" stroke-linecap="round" stroke-linejoin="round"><path d="M20 4v6h-6M4 20v-6h6M20 10a8.2 8.2 0 0 0-15-2M4 14a8.2 8.2 0 0 0 15 2"/></svg><span>새로고침</span>';
            button.setAttribute("aria-label", "방송 목록 새로고침");
            button.title = LABEL;
            button.addEventListener("click", () => refresh());
            const list = anchor.closest("section");
            if (list && refreshedThumbnails.size) {
                list.querySelectorAll(THUMBNAIL_SELECTOR).forEach(restoreThumbnail);
                watchThumbnails(list);
            }
        }
        // 원본 정렬 버튼의 스타일을 따르되 선택 상태와 tab 역할은 복제하지 않는다.
        if (button.className !== next.className) button.className = next.className;
        if (next.nextSibling !== button) next.after(button);
        syncMore();
    }

    function schedule() {
        if (!frame) frame = requestAnimationFrame(mount);
    }

    function syncRoute() {
        if (!["/lives", "/videos"].includes(location.pathname)) refreshedThumbnails.clear();
        observer?.disconnect();
        observer = null;
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        remove();
        if (location.pathname !== "/lives" || !document.body) return;
        observer = new MutationObserver((records) => {
            if (
                records.some(
                    (record) =>
                        record.type === "attributes" &&
                        record.target.matches(SORT_SELECTOR) &&
                        anchor?.closest('[role="tablist"]')?.contains(record.target) &&
                        record.oldValue !== record.target.getAttribute("aria-selected")
                )
            ) {
                clearRefreshFeedback();
                const selected = selectedSort();
                if (selected && requestedSort?.id !== selected) requestedSort = null;
                refreshSelectedSort();
                schedule();
            }
            if (records.some((record) => record.type === "childList" && !button?.contains(record.target))) schedule();
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributeFilter: ["aria-selected"],
            attributeOldValue: true,
        });
        schedule();
    }

    window.addEventListener("cheese-spanner:routechange", syncRoute);
    document.addEventListener("click", onSortClick, true);
    window.addEventListener("pagehide", () => {
        refreshedThumbnails.clear();
        observer?.disconnect();
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        remove();
    });
    window.addEventListener("pageshow", syncRoute);
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", syncRoute, { once: true });
    else syncRoute();
})();
