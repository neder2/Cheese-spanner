(() => {
    function createCategoryToolsExclusionView({
        BAR_ID,
        CATEGORY_SUMMARY_HOST_ATTR,
        exclusions,
        CATEGORY_ADD_ID,
        CATEGORY_SUMMARY_ID,
        TAG_RESULTS_PER_PAGE,
        isCategoryExclusionRoute,
        categoryErrorText,
        readCategoryState,
        mutateCategory,
        commitCategoryOperation,
        handleCategoryAddKeydown,
        isCurrentCategoryAdd,
        cancelCategoryAddSearch,
        scheduleCategoryAddSearch,
        findGlobalSortLine,
        setAttributeIfChanged,
        setText,
        closeMenu,
        scheduleMenuPosition,
    }) {
        const { TAG_TYPE: CATEGORY_TAG_TYPE, categoryKey, isTagExclusion } = CheeseSpanner.categoryExclusions;

        const CATEGORY_APPLY_KEY = Symbol("setApplied");

        let categorySummaryHost = null;

        function syncCategoryRows(view, host, categories, mode) {
            const records = view[mode === "add" ? "resultRows" : "selectedRows"];
            const keys = new Set();
            for (const category of categories) {
                const key = categoryKey(category);
                keys.add(key);
                let row = records.get(key);
                if (!row) {
                    const element = document.createElement("div");
                    element.className = "bcgt-category-row";
                    const name = document.createElement("span");
                    name.className = "bcgt-category-name";
                    // 제외 박스는 작게 유지하려고 유형을 화면 글자 대신 title로만 보여 준다.
                    const type = mode === "add" ? document.createElement("span") : null;
                    if (type) type.className = "bcgt-category-type";
                    const button = document.createElement("button");
                    button.type = "button";
                    button.className = "bcgt-category-button";
                    button.setAttribute(mode === "add" ? "data-category-add" : "data-category-remove", "");
                    element.append(...[name, type, button].filter(Boolean));
                    row = { element, name, type, button, category };
                    records.set(key, row);
                    button.addEventListener("click", (event) => mutateCategory(row.category, mode, view, row, event));
                }
                row.category = category;
                setText(row.name, isTagExclusion(category) ? `#${category.categoryValue}` : category.categoryValue);
                const typeLabel =
                    category.categoryType === "GAME"
                        ? "게임"
                        : category.categoryType === "ETC"
                          ? "기타"
                          : category.categoryType === CATEGORY_TAG_TYPE
                            ? "태그"
                            : category.categoryType;
                if (row.type) {
                    setText(
                        row.type,
                        isTagExclusion(category)
                            ? typeLabel
                            : typeLabel +
                                  (Number.isSafeInteger(category.concurrentUserCount)
                                      ? ` · 시청자 ${category.concurrentUserCount.toLocaleString("ko-KR")}명`
                                      : " · 시청자 수 미확인")
                    );
                    row.type.title = row.type.textContent;
                } else {
                    const title = `${category.categoryValue} · ${typeLabel}`;
                    if (row.element.title !== title) row.element.title = title;
                }
                const pending = exclusions.pending.has(key);
                const selected = exclusions.keys.has(key);
                row.button.disabled = !exclusions.state || pending || (mode === "add" && selected);
                const buttonName = isTagExclusion(category) ? `${category.categoryValue} 태그` : category.categoryValue;
                row.button.setAttribute("aria-label", `${buttonName} ${mode === "add" ? "제외" : "제외 해제"}`);
                row.button.setAttribute("aria-busy", pending ? "true" : "false");
                setText(
                    row.button,
                    pending
                        ? mode === "add"
                            ? "저장 중…"
                            : "해제 중…"
                        : mode === "add"
                          ? selected
                              ? "제외 중"
                              : "제외"
                          : "제외 해제"
                );
                if (host.children[keys.size - 1] !== row.element)
                    host.insertBefore(row.element, host.children[keys.size - 1] || null);
            }
            for (const [key, row] of records) {
                if (keys.has(key)) continue;
                row.element.remove();
                records.delete(key);
            }
        }

        function setCategoryStatusText(element, text) {
            if (element.textContent !== text) element.textContent = text;
        }

        function releaseCategorySummaryHost() {
            categorySummaryHost?.removeAttribute(CATEGORY_SUMMARY_HOST_ATTR);
            categorySummaryHost = null;
        }

        function placeCategorySummary(root, bar, findHost) {
            let host = categorySummaryHost?.isConnected ? categorySummaryHost : null;
            // 정렬(인기·최신·추천) 줄을 찾으면 같은 줄 오른쪽에 두고, 찾지 못하면 검색 바 아래 줄로 둔다.
            // 문서 탐색은 툴바 장착 때와 줄이 떨어졌을 때만 해서 입력·상태 갱신마다 반복하지 않는다.
            if (!host && (findHost || !root.isConnected)) host = findGlobalSortLine();
            if (host !== categorySummaryHost) {
                releaseCategorySummaryHost();
                categorySummaryHost = host;
            }
            if (host) {
                if (host.getAttribute(CATEGORY_SUMMARY_HOST_ATTR) !== "1")
                    host.setAttribute(CATEGORY_SUMMARY_HOST_ATTR, "1");
                if (root.getAttribute("data-placement") !== "sort-line")
                    root.setAttribute("data-placement", "sort-line");
                if (host.lastElementChild !== root) host.appendChild(root);
                return;
            }
            if (root.hasAttribute("data-placement")) root.removeAttribute("data-placement");
            if (bar.nextElementSibling !== root) bar.after(root);
        }

        function syncCategorySummary({ findHost = false } = {}) {
            const bar = document.getElementById(BAR_ID);
            if (!bar || !isCategoryExclusionRoute()) {
                closeCategoryAdd();
                exclusions.addView?.menu.remove();
                exclusions.addView = null;
                exclusions.summaryView?.root.remove();
                exclusions.summaryView = null;
                releaseCategorySummaryHost();
                return;
            }
            if (!exclusions.summaryView) {
                exclusions.summaryView?.root.remove();
                const root = document.createElement("section");
                root.id = CATEGORY_SUMMARY_ID;
                root.className = "bcgt-category-summary";
                root.setAttribute("aria-label", "제외한 카테고리");
                root.innerHTML = `<span class="bcgt-category-summary-label">카테고리 제외</span>
<div class="bcgt-category-chips" data-category-selected></div>
<span class="bcgt-category-summary-status" data-category-store-status role="status"></span>
<button type="button" class="bcgt-category-button" data-category-store-retry hidden>제외 목록 다시 불러오기</button>
<div class="bcgt-category-actions">
  <button type="button" class="bcgt-category-button" data-category-add-open aria-label="카테고리·태그 제외 항목 추가" title="제외 항목 추가" aria-expanded="false"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M8 3v10M3 8h10"/></svg></button>
  <button type="button" class="bcgt-category-switch" role="switch" aria-label="저장한 제외 목록 적용" title="저장한 제외 목록 적용" aria-checked="true"><span aria-hidden="true"></span></button>
</div>`;
                const applySwitch = root.querySelector(".bcgt-category-switch");
                exclusions.summaryView = { root, applySwitch, selectedRows: new Map() };
                applySwitch.addEventListener("click", (event) => {
                    if (
                        !event.isTrusted ||
                        !isCategoryExclusionRoute() ||
                        exclusions.summaryView?.applySwitch !== applySwitch ||
                        document.getElementById(CATEGORY_SUMMARY_ID) !== root ||
                        !root.contains(applySwitch) ||
                        !exclusions.stateRestored ||
                        !exclusions.state ||
                        exclusions.pending.has(CATEGORY_APPLY_KEY)
                    )
                        return;
                    closeCategoryAdd();
                    commitCategoryOperation(CATEGORY_APPLY_KEY, {
                        kind: "setApplied",
                        applied: exclusions.state.applied === false,
                    });
                });
                const button = root.querySelector("[data-category-add-open]");
                button.setAttribute("aria-controls", CATEGORY_ADD_ID);
                button.addEventListener("click", () => {
                    if (exclusions.addView?.menu.getAttribute("data-open") === "1") closeCategoryAdd();
                    else {
                        closeMenu();
                        if (!exclusions.addView) buildCategoryAddPanel();
                        exclusions.addView.menu.setAttribute("data-open", "1");
                        button.setAttribute("aria-expanded", "true");
                        syncCategoryAdd();
                        scheduleMenuPosition();
                        exclusions.addView.input.focus();
                    }
                });
                root.querySelector("[data-category-store-retry]").addEventListener("click", (event) => {
                    if (!isCategoryExclusionRoute() || exclusions.summaryView?.root !== root || !root.isConnected)
                        return;
                    if (exclusions.storeError?.code === "context-invalidated") {
                        if (event.isTrusted) location.reload();
                        return;
                    }
                    readCategoryState();
                });
            }
            const view = exclusions.summaryView;
            placeCategorySummary(view.root, bar, findHost);
            const selected = exclusions.state?.categories || [];
            view.root.hidden = false;
            setAttributeIfChanged(view.applySwitch, "aria-checked", String(exclusions.state?.applied !== false));
            setAttributeIfChanged(
                view.applySwitch,
                "aria-disabled",
                String(!exclusions.stateRestored || exclusions.pending.has(CATEGORY_APPLY_KEY))
            );
            syncCategoryRows(view, view.root.querySelector(".bcgt-category-chips"), selected, "remove");
            for (const row of view.selectedRows.values()) {
                row.button.removeAttribute("data-category-remove");
                if (!row.button.hasAttribute("data-category-summary-remove"))
                    row.button.setAttribute("data-category-summary-remove", "");
                setText(row.button, exclusions.pending.has(categoryKey(row.category)) ? "…" : "×");
            }
            setCategoryStatusText(
                view.root.querySelector(".bcgt-category-summary-status"),
                categoryErrorText(exclusions.storeError) || (exclusions.storeLoading ? "제외 목록 불러오는 중…" : "")
            );
            const retry = view.root.querySelector("[data-category-store-retry]");
            retry.hidden = !exclusions.storeError;
            retry.disabled = exclusions.storeLoading;
            setText(
                retry,
                exclusions.storeError?.code === "context-invalidated" ? "페이지 새로고침" : "제외 목록 다시 불러오기"
            );
        }

        function syncCategoryAdd() {
            syncCategorySummary();
            const view = exclusions.addView;
            if (!isCurrentCategoryAdd(view)) return;
            const messages = {
                idle: "",
                typing: "검색어 입력 중…",
                loading: "카테고리 검색 중…",
                empty: "검색 결과 없음. Enter를 누르면 입력한 단어를 태그로 제외.",
                "tags-loading": "전체 방송의 태그를 찾는 중…",
                error: "일부 검색 실패. 다시 시도할 수 있어요.",
                more: "확인한 방송의 태그를 표시했어요. 다음 방송에서도 이어서 찾을 수 있어요.",
                long: "검색어는 100자 이하로 입력 필요.",
                success: view.results.length >= 50 ? "카테고리 검색 결과 최대 50개 표시. 검색어 구체화 필요." : "",
                "tag-saving": "태그 제외 저장 중…",
                "tag-added": `‘${view.addedTag}’ 태그 제외됨.`,
                "tag-duplicate": "이미 제외한 태그.",
                "tag-invalid": "태그는 100자 이하로 입력 필요.",
            };
            setCategoryStatusText(view.searchStatusElement, messages[view.searchStatus]);
            view.searchRetry.hidden = view.searchStatus !== "error" && view.searchStatus !== "more";
            setText(view.searchRetry, view.searchStatus === "more" ? "태그 계속 찾기" : "검색 다시 시도");
            const tags = view.tagResults.slice(0, view.tagLimit);
            syncCategoryRows(view, view.resultsElement, [...tags, ...view.results], "add");
            view.moreTags.hidden = view.tagResults.length <= tags.length;
            if (!view.moreTags.hidden)
                setText(view.moreTags, `태그 더 보기 (${tags.length}/${view.tagResults.length})`);
        }

        function buildCategoryAddPanel() {
            if (!isCategoryExclusionRoute()) return;
            cancelCategoryAddSearch();
            const menu = document.createElement("div");
            menu.id = CATEGORY_ADD_ID;
            menu.setAttribute("data-open", "0");
            const root = document.createElement("section");
            root.className = "bcgt-category-exclusions";
            root.setAttribute("data-category-exclusions", "");
            root.setAttribute("aria-label", "카테고리 제외");
            root.innerHTML = `<div class="bcgt-filter-title">카테고리 제외</div>
<label class="bcgt-category-search-label">카테고리·태그 검색<input type="search" data-category-search aria-label="제외할 카테고리 또는 방송 태그 검색" placeholder="카테고리 또는 태그 이름" autocomplete="off" spellcheck="false" maxlength="100" /></label>
<div class="bcgt-category-hint">검색 결과에서 제외할 항목을 선택하세요. 목록에 없는 태그는 전체 이름을 입력하고 Enter를 누르세요.</div>
<div data-category-search-status role="status" aria-live="polite"></div><button type="button" class="bcgt-category-button" data-category-search-retry hidden>검색 다시 시도</button>
<div class="bcgt-category-list" data-category-results></div>
<button type="button" class="bcgt-category-button" data-category-more-tags hidden>태그 더 보기</button>`;
            menu.append(root);
            document.body.append(menu);
            const view = {
                menu,
                root,
                input: root.querySelector("[data-category-search]"),
                resultsElement: root.querySelector("[data-category-results]"),
                searchStatusElement: root.querySelector("[data-category-search-status]"),
                searchRetry: root.querySelector("[data-category-search-retry]"),
                moreTags: root.querySelector("[data-category-more-tags]"),
                results: [],
                tagResults: [],
                tagLimit: TAG_RESULTS_PER_PAGE,
                resultRows: new Map(),
                compositionEnter: false,
                addedTag: "",
                typed: "",
                timer: 0,
                controller: null,
                searchStatus: "idle",
            };
            exclusions.addView = view;
            // 한글은 마지막 음절이 조합 중인 채로 입력이 멈출 수 있다. 바뀐 입력값으로 검색을 예약한다.
            const updateSearchInput = (event) => {
                if (!event.isTrusted || view.typed === view.input.value) return;
                view.typed = view.input.value;
                scheduleCategoryAddSearch(view);
            };
            view.input.addEventListener("input", updateSearchInput);
            view.input.addEventListener("compositionend", updateSearchInput);
            view.input.addEventListener("keydown", (event) => handleCategoryAddKeydown(view, event));
            view.input.addEventListener("keyup", (event) => {
                if (event.key === "Enter") view.compositionEnter = false;
            });
            view.input.addEventListener("blur", () => {
                view.compositionEnter = false;
            });
            view.searchRetry.addEventListener("click", () => scheduleCategoryAddSearch(view));
            view.moreTags.addEventListener("click", () => {
                view.tagLimit += TAG_RESULTS_PER_PAGE;
                syncCategoryAdd();
                scheduleMenuPosition();
            });
            menu.addEventListener("keydown", (event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                closeCategoryAdd();
                exclusions.summaryView?.root.querySelector("[data-category-add-open]")?.focus();
            });
        }

        function closeCategoryAdd() {
            cancelCategoryAddSearch();
            const view = exclusions.addView;
            exclusions.summaryView?.root
                .querySelector("[data-category-add-open]")
                ?.setAttribute("aria-expanded", "false");
            if (!view) return;
            view.menu.setAttribute("data-open", "0");
            view.results = [];
            view.tagResults = [];
            view.typed = "";
            view.input.value = "";
            view.searchStatus = "idle";
            view.compositionEnter = false;
            view.resultsElement.replaceChildren();
            view.resultRows.clear();
            setCategoryStatusText(view.searchStatusElement, "");
        }
        return { releaseCategorySummaryHost, syncCategorySummary, syncCategoryAdd, closeCategoryAdd };
    }
    CheeseSpanner.createCategoryToolsExclusionView = createCategoryToolsExclusionView;
})();
