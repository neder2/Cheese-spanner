(() => {
    function createCategoryToolsExclusionController(runtime) {
        const {
            CARD_ATTR,
            INJECTED_ATTR,
            exclusions,
            CATEGORY_ADD_ID,
            CATEGORY_SUMMARY_ID,
            TAG_RESULTS_PER_PAGE,
            dataRepository,
            isCategoryExclusionRoute,
            syncCategoryAdd,
            closeCategoryAdd,
            nativeCardTags,
            scheduleMenuPosition,
            updateUiState,
            scheduleApply,
        } = runtime;
        const {
            MESSAGE_TYPE: CATEGORY_MESSAGE_TYPE,
            STORAGE_KEY: CATEGORY_STORAGE_KEY,
            categoryKey,
            normalizeCategory,
            tagMatchKey,
            createTagExclusion,
            isTagExclusion,
            normalizeState: normalizeCategoryState,
            createEmptyState: createEmptyCategoryState,
        } = CheeseSpanner.categoryExclusions;
        const { normalizeSearchText } = CheeseSpanner.categoryToolsFilterModel;

        let categoryReadGeneration = 0;
        const CATEGORY_ENTRY_RETRY_DELAYS = [200, 800, 1800];
        let categoryReadRetryTimer = 0;

        let categorySubscription = null;
        let removeCategoryListener = null;

        let categorySearchGeneration = 0;

        function isContextInvalidatedError(error) {
            return (
                /Extension context invalidated/i.test(String(error?.message || error || "")) ||
                (Boolean(globalThis.chrome?.runtime) &&
                    Object.hasOwn(globalThis.chrome.runtime, "id") &&
                    !globalThis.chrome.runtime.id)
            );
        }

        function categoryErrorText(error) {
            if (!error) return "";
            if (error.code === "context-invalidated") return "확장이 새로고침되어 페이지 새로고침이 필요해요.";
            if (error.code === "limit-reached") return "카테고리는 최대 100개까지 제외 가능. 기존 항목 해제 후 재선택.";
            if (error.code === "invalid-stored-state" || error.code === "unsupported-version")
                return "제외 목록 확인 실패(기존 목록 보존됨, 다시 불러오기 가능).";
            return error.kind === "get"
                ? "제외 목록 불러오기 실패."
                : "제외 목록 변경사항 저장 실패. 다시 시도해 주세요.";
        }

        function sendCategoryOperation(operation) {
            return new Promise((resolve, reject) => {
                try {
                    if (typeof globalThis.chrome?.runtime?.sendMessage !== "function") {
                        reject(new Error("storage-unavailable"));
                        return;
                    }
                    if (Object.hasOwn(globalThis.chrome.runtime, "id") && !globalThis.chrome.runtime.id) {
                        reject(new Error("context-invalidated"));
                        return;
                    }
                    chrome.runtime.sendMessage({ type: CATEGORY_MESSAGE_TYPE, version: 1, operation }, (response) => {
                        const error = chrome.runtime.lastError;
                        if (error || response == null) {
                            reject(
                                new Error(
                                    isContextInvalidatedError(error) ? "context-invalidated" : "message-unavailable"
                                )
                            );
                            return;
                        }
                        const state = response?.ok === true ? normalizeCategoryState(response.state) : null;
                        if (!state) {
                            reject(
                                new Error(
                                    response?.ok === false && typeof response.error === "string"
                                        ? response.error
                                        : "invalid-stored-state"
                                )
                            );
                            return;
                        }
                        resolve(state);
                    });
                } catch (error) {
                    reject(new Error(isContextInvalidatedError(error) ? "context-invalidated" : "message-unavailable"));
                }
            });
        }

        function acceptCategoryState(state) {
            if (
                runtime.documentEnded ||
                (exclusions.stateRestored && exclusions.state && state.revision < exclusions.state.revision)
            )
                return;
            // 구독을 쉬는 동안 키가 삭제·재생성될 수 있어 새 구독의 첫 정상 자료부터 revision을 비교한다.
            exclusions.stateRestored = true;
            const changed = JSON.stringify(exclusions.state) !== JSON.stringify(state);
            exclusions.state = state;
            exclusions.keys = new Set(state.categories.map(categoryKey));
            exclusions.tagKeys = new Set(
                state.categories.filter(isTagExclusion).map((category) => tagMatchKey(category.categoryId))
            );
            exclusions.tagKeys.delete("");
            exclusions.storeError = null;
            exclusions.storeLoading = false;
            if (changed) exclusions.stateEpoch++;
            if (!isCategoryExclusionRoute()) return;
            updateUiState();
            if (changed) scheduleApply();
        }

        function cancelCategoryReadRetry() {
            if (categoryReadRetryTimer) window.clearTimeout(categoryReadRetryTimer);
            categoryReadRetryTimer = 0;
        }

        function readCategoryState(entryAttempt = -1) {
            cancelCategoryReadRetry();
            if (!isCategoryExclusionRoute()) return;
            const generation = ++categoryReadGeneration;
            const storeGeneration = exclusions.storeGeneration;
            const subscription = categorySubscription;
            // 읽는 동안 다른 탭에서 정상 목록을 받았다면 늦게 도착한 실패로 경고를 띄우지 않는다.
            const stateAtRequest = exclusions.state;
            exclusions.storeLoading = true;
            exclusions.storeError = null;
            syncCategoryAdd();
            void sendCategoryOperation({ kind: "get" }).then(
                (state) => {
                    if (
                        generation !== categoryReadGeneration ||
                        storeGeneration !== exclusions.storeGeneration ||
                        subscription !== categorySubscription ||
                        !isCategoryExclusionRoute()
                    )
                        return;
                    exclusions.storeLoading = false;
                    acceptCategoryState(state);
                    syncCategoryAdd();
                },
                (error) => {
                    if (
                        generation !== categoryReadGeneration ||
                        storeGeneration !== exclusions.storeGeneration ||
                        subscription !== categorySubscription ||
                        exclusions.state !== stateAtRequest ||
                        !isCategoryExclusionRoute()
                    )
                        return;
                    const transient = ["untrusted-sender", "message-unavailable", "storage-read-failed"].includes(
                        error.message
                    );
                    if (
                        transient &&
                        entryAttempt >= 0 &&
                        !exclusions.stateRestored &&
                        entryAttempt < CATEGORY_ENTRY_RETRY_DELAYS.length
                    ) {
                        categoryReadRetryTimer = window.setTimeout(() => {
                            if (generation === categoryReadGeneration && subscription === categorySubscription)
                                readCategoryState(entryAttempt + 1);
                        }, CATEGORY_ENTRY_RETRY_DELAYS[entryAttempt]);
                        return;
                    }
                    exclusions.storeLoading = false;
                    exclusions.storeError = {
                        kind: "get",
                        code: error.message,
                        retryOnShow: transient && entryAttempt >= 0,
                    };
                    syncCategoryAdd();
                }
            );
        }

        function handleCategoryStorageChange(changes, areaName) {
            if (!categorySubscription || areaName !== "local" || !Object.hasOwn(changes, CATEGORY_STORAGE_KEY)) return;
            if (categoryReadRetryTimer) {
                cancelCategoryReadRetry();
                categoryReadGeneration++;
                exclusions.storeLoading = false;
            }
            const value = changes[CATEGORY_STORAGE_KEY]?.newValue;
            if (value === undefined) {
                exclusions.storeGeneration++;
                categoryReadGeneration++;
                exclusions.storeLoading = false;
                exclusions.pending.clear();
                exclusions.state = null;
                acceptCategoryState(createEmptyCategoryState());
                return;
            }
            const state = normalizeCategoryState(value);
            if (!state) {
                exclusions.storeGeneration++;
                categoryReadGeneration++;
                exclusions.storeLoading = false;
                exclusions.pending.clear();
                exclusions.storeError = { kind: "get", code: "invalid-stored-state" };
                syncCategoryAdd();
                return;
            }
            acceptCategoryState(state);
        }

        function syncCategoryExclusionRuntime() {
            if (!isCategoryExclusionRoute()) {
                stopCategoryExclusionRuntime();
                return;
            }
            if (categorySubscription) return;
            const subscription = (changes, areaName) => {
                if (categorySubscription === subscription) handleCategoryStorageChange(changes, areaName);
            };
            categorySubscription = subscription;
            exclusions.stateRestored = false;
            removeCategoryListener = CheeseSpanner.utils.startStorageChangeListener(subscription, "local");
            readCategoryState(0);
        }

        function stopCategoryExclusionRuntime() {
            cancelCategoryReadRetry();
            removeCategoryListener?.();
            removeCategoryListener = null;
            categorySubscription = null;
            exclusions.stateRestored = false;
            exclusions.pending.clear();
            categoryReadGeneration++;
            exclusions.storeLoading = false;
            closeCategoryAdd();
        }

        function mutateCategory(category, kind, view, row, event) {
            const key = categoryKey(category);
            if (
                !event.isTrusted ||
                event.currentTarget !== row.button ||
                row.button.disabled ||
                !(kind === "remove" && view === exclusions.summaryView
                    ? isCategoryExclusionRoute() &&
                      view.root.isConnected &&
                      document.getElementById(CATEGORY_SUMMARY_ID) === view.root
                    : view === exclusions.addView && isCurrentCategoryAdd(view)) ||
                !view.root.contains(row.button) ||
                view[`${kind === "add" ? "result" : "selected"}Rows`].get(key) !== row ||
                !exclusions.state ||
                exclusions.pending.has(key)
            )
                return;
            if (kind === "add" && exclusions.keys.has(key)) return;
            if (kind === "remove" && !exclusions.keys.has(key)) return;
            const operation =
                kind === "add"
                    ? { kind, category: normalizeCategory(category) }
                    : { kind, categoryType: category.categoryType, categoryId: category.categoryId };
            if (kind === "add" && document.activeElement === row.button) view.input.focus({ preventScroll: true });
            commitCategoryOperation(key, operation);
        }

        function commitCategoryOperation(key, operation, { onSuccess, onSettled } = {}) {
            const storeGeneration = exclusions.storeGeneration;
            const subscription = categorySubscription;
            const token = {};
            exclusions.pending.set(key, token);
            exclusions.storeError = null;
            syncCategoryAdd();
            void sendCategoryOperation(operation)
                .then(
                    (state) => {
                        if (
                            runtime.documentEnded ||
                            storeGeneration !== exclusions.storeGeneration ||
                            subscription !== categorySubscription
                        )
                            return;
                        acceptCategoryState(state);
                        onSuccess?.();
                    },
                    (error) => {
                        if (
                            runtime.documentEnded ||
                            storeGeneration !== exclusions.storeGeneration ||
                            subscription !== categorySubscription
                        )
                            return;
                        exclusions.storeError = { kind: operation.kind, code: error.message };
                    }
                )
                .finally(() => {
                    if (exclusions.pending.get(key) === token) exclusions.pending.delete(key);
                    if (
                        !runtime.documentEnded &&
                        storeGeneration === exclusions.storeGeneration &&
                        subscription === categorySubscription
                    ) {
                        onSettled?.();
                        syncCategoryAdd();
                    }
                });
        }

        function handleCategoryAddKeydown(view, event) {
            if (event.key !== "Enter" || !event.isTrusted) return;
            if (event.isComposing || event.keyCode === 229) {
                // 한글 조합을 확정하는 Enter는 태그 추가로 쓰지 않는다. 확정 뒤 한 번 더 누르면 추가된다.
                view.compositionEnter = true;
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (
                event.currentTarget !== view.input ||
                event.repeat ||
                view.compositionEnter ||
                !isCurrentCategoryAdd(view) ||
                !exclusions.state
            )
                return;
            const typed = view.typed;
            const category = createTagExclusion(typed);
            if (!category) {
                view.searchStatus = typed.trim() ? "tag-invalid" : "idle";
                syncCategoryAdd();
                return;
            }
            const key = categoryKey(category);
            if (exclusions.pending.has(key)) return;
            if (exclusions.keys.has(key)) {
                view.searchStatus = "tag-duplicate";
                syncCategoryAdd();
                return;
            }
            cancelCategoryAddSearch();
            view.results = [];
            view.tagResults = [];
            view.searchStatus = "tag-saving";
            commitCategoryOperation(
                key,
                { kind: "add", category },
                {
                    onSuccess() {
                        if (!isCurrentCategoryAdd(view) || view.typed !== typed) return;
                        view.input.value = "";
                        view.typed = "";
                        view.addedTag = category.categoryValue;
                        view.searchStatus = "tag-added";
                    },
                    onSettled() {
                        if (view.searchStatus === "tag-saving") view.searchStatus = "idle";
                    },
                }
            );
        }

        function isCurrentCategoryAdd(view) {
            return Boolean(
                view &&
                view === exclusions.addView &&
                isCategoryExclusionRoute() &&
                view.menu.isConnected &&
                document.getElementById(CATEGORY_ADD_ID) === view.menu &&
                document.getElementById(CATEGORY_SUMMARY_ID) === exclusions.summaryView?.root &&
                view.menu.getAttribute("data-open") === "1" &&
                view.menu.contains(view.root)
            );
        }

        function cancelCategoryAddSearch() {
            categorySearchGeneration++;
            const view = exclusions.addView;
            if (view?.timer) window.clearTimeout(view.timer);
            if (view) {
                view.timer = 0;
                view.controller?.abort();
                view.controller = null;
            }
            dataRepository.cancelCategorySearch();
        }

        function scheduleCategoryAddSearch(view) {
            cancelCategoryAddSearch();
            view.results = [];
            view.tagResults = [];
            view.tagLimit = TAG_RESULTS_PER_PAGE;
            const keyword = view.typed.trim();
            view.searchStatus = keyword ? "typing" : "idle";
            if (keyword.length > 100) view.searchStatus = "long";
            syncCategoryAdd();
            if (!keyword || keyword.length > 100 || !isCurrentCategoryAdd(view)) return;
            const generation = categorySearchGeneration;
            view.timer = window.setTimeout(() => {
                view.timer = 0;
                void searchCategoryAdd(view, keyword, generation);
            }, 300);
        }

        async function searchCategoryAdd(view, keyword, generation = categorySearchGeneration) {
            if (!isCurrentCategoryAdd(view) || view.typed.trim() !== keyword || generation !== categorySearchGeneration)
                return;
            const controller = new AbortController();
            view.controller = controller;
            view.searchStatus = "loading";
            syncCategoryAdd();
            const isCurrent = () =>
                generation === categorySearchGeneration &&
                !controller.signal.aborted &&
                isCurrentCategoryAdd(view) &&
                view.typed.trim() === keyword;
            let categories = [];
            let categoryStatus = "loading";
            let tagStatus = "tags-loading";
            const query = tagMatchKey(keyword);
            const searchText = normalizeSearchText(query);
            const matches = new Map();
            const publish = () => {
                if (!isCurrent()) return;
                const exact = matches.get(query);
                const tags = [...matches.values()].filter((tag) => tag !== exact);
                if (exact) tags.unshift(exact);
                view.tagResults = tags;
                view.results = categories;
                if (categoryStatus === "error" || tagStatus === "error") view.searchStatus = "error";
                else if (categoryStatus === "loading") view.searchStatus = "loading";
                else if (tagStatus !== "done") view.searchStatus = tagStatus;
                else view.searchStatus = tags.length || categories.length ? "success" : "empty";
                syncCategoryAdd();
                scheduleMenuPosition();
            };
            const addTags = (names) => {
                if (!isCurrent() || !query) return;
                const previousSize = matches.size;
                for (const name of names) {
                    const key = tagMatchKey(name);
                    if (!normalizeSearchText(key).includes(searchText) || matches.has(key)) continue;
                    const tag = createTagExclusion(name);
                    if (tag) matches.set(key, tag);
                }
                if (matches.size !== previousSize) publish();
            };
            // 최신·추천 등 현재 정렬의 원본 태그를 먼저 보여 주고, 열린 검색에서만 화면 밖 방송도 찾는다.
            if (query) {
                const cards = document.querySelectorAll(`[${CARD_ATTR}="1"]:not([${INJECTED_ATTR}="1"])`);
                addTags(Array.from(cards).flatMap(nativeCardTags));
            }
            await Promise.all([
                dataRepository
                    .searchCategories(keyword, { signal: controller.signal })
                    .then(
                        (results) => {
                            categories = results;
                            categoryStatus = "done";
                        },
                        () => {
                            categoryStatus = "error";
                        }
                    )
                    .then(publish),
                (query ? dataRepository.loadLiveTagCatalog(controller.signal, addTags) : Promise.resolve(true))
                    .then(
                        (complete) => {
                            tagStatus = complete ? "done" : "more";
                        },
                        () => {
                            tagStatus = "error";
                        }
                    )
                    .then(publish),
            ]);
            if (isCurrent()) view.controller = null;
        }
        return {
            categoryErrorText,
            readCategoryState,
            syncCategoryExclusionRuntime,
            stopCategoryExclusionRuntime,
            mutateCategory,
            commitCategoryOperation,
            handleCategoryAddKeydown,
            isCurrentCategoryAdd,
            cancelCategoryAddSearch,
            scheduleCategoryAddSearch,
        };
    }
    CheeseSpanner.createCategoryToolsExclusionController = createCategoryToolsExclusionController;
})();
