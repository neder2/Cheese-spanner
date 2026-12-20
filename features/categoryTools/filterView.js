(() => {
    function createCategoryToolsFilterView(runtime) {
        const {
            BAR_ID,
            MENU_ID,
            setAttributeIfChanged,
            filterRange,
            hasMenuFilters,
            setFilterState,
            resetFilterState,
            closeMenu,
            isLiveListRoute,
            commitFilterChange,
        } = runtime;
        const {
            FILTER_KINDS,
            STREAMER_GRADES,
            STREAMER_GRADE_LABELS,
            normalizeStreamerGrades,
            parseFilterInputForKind,
            formatFilterInputForKind,
            getFilterPresetValues,
            isActiveRange,
            setFilterMode,
            setFilterSingleValue,
            setFilterRangeValue,
            formatConditionValue,
        } = CheeseSpanner.categoryToolsFilterModel;

        const FILTER_GROUP_TITLES = Object.freeze({ followers: "팔로워 수", views: "조회수", duration: "진행 시간" });
        const FILTER_MODE_LABELS = Object.freeze([
            ["none", "전체"],
            ["min", "이상"],
            ["max", "이하"],
            ["range", "범위"],
        ]);
        // 사용자가 직접 친 입력 원문. 값이 같으면 다시 그릴 때도 원문(예: 2천)을 그대로 보여 준다.
        const filterInputDrafts = new Map();

        function filterGroupHtml(kind) {
            const title = FILTER_GROUP_TITLES[kind];
            const inputMode = kind === "duration" ? "decimal" : "numeric";
            const example = kind === "duration" ? "예: 1.5" : "예: 2천";
            const modes = FILTER_MODE_LABELS.map(
                ([mode, label]) =>
                    `<button type="button" class="bcgt-mode" data-filter-kind="${kind}" data-filter-mode="${mode}" aria-pressed="${mode === "none"}">${label}</button>`
            ).join("");
            return `
  <section class="bcgt-filter-group" data-filter-group="${kind}" aria-labelledby="bcgt-filter-title-${kind}">
    <div class="bcgt-filter-head">
      <div class="bcgt-filter-title" id="bcgt-filter-title-${kind}">${title}</div>
      <div class="bcgt-mode-list" role="group" aria-labelledby="bcgt-filter-title-${kind}">${modes}</div>
    </div>
    <div class="bcgt-filter-body" data-filter-body="single" hidden>
      <div class="bcgt-quick-list" data-filter-quick="${kind}"></div>
      <label class="bcgt-custom" data-custom-kind="${kind}">
        <span>직접</span>
        <input type="text" inputmode="${inputMode}" data-filter-value-input="${kind}" aria-label="${title} 기준값" placeholder="${example}" />
        <span data-filter-suffix="${kind}"></span>
      </label>
    </div>
    <div class="bcgt-filter-body" data-filter-body="range" hidden>
      <div class="bcgt-custom" data-custom-kind="${kind}">
        <input type="text" inputmode="${inputMode}" data-filter-min-input="${kind}" aria-label="최소 ${title}" placeholder="최소" />
        <span>~</span>
        <input type="text" inputmode="${inputMode}" data-filter-max-input="${kind}" aria-label="최대 ${title}" placeholder="최대" />
        <span data-filter-unit="${kind}"></span>
      </div>
    </div>
  </section>`;
        }

        function filterInputBound(input) {
            if (input.hasAttribute("data-filter-value-input")) return "value";
            if (input.hasAttribute("data-filter-max-input")) return "max";
            return input.hasAttribute("data-filter-min-input") ? "min" : "";
        }

        function filterInputKind(input) {
            return (
                input.getAttribute("data-filter-value-input") ||
                input.getAttribute("data-filter-min-input") ||
                input.getAttribute("data-filter-max-input") ||
                ""
            );
        }

        function clearFilterInputDrafts(kind = "") {
            for (const key of Array.from(filterInputDrafts.keys())) {
                if (!kind || key.startsWith(`${kind}:`)) filterInputDrafts.delete(key);
            }
        }

        function buildMenu() {
            const menu = document.createElement("div");
            menu.id = MENU_ID;
            menu.className = "bcgt-menu";
            menu.setAttribute("role", "group");
            menu.setAttribute("aria-label", "목록 필터");
            menu.setAttribute("data-open", "0");
            menu.innerHTML = `
<div class="bcgt-filter-groups">${FILTER_KINDS.map(filterGroupHtml).join("")}
  <section class="bcgt-filter-group" aria-labelledby="bcgt-streamer-grade-title">
    <div class="bcgt-filter-title" id="bcgt-streamer-grade-title">스트리머 등급</div>
    <div class="bcgt-quick-list" role="group" aria-labelledby="bcgt-streamer-grade-title">
      <button type="button" class="bcgt-quick" data-streamer-grade="" aria-pressed="true">전체</button>
      ${STREAMER_GRADES.map((grade) => `<button type="button" class="bcgt-quick" data-streamer-grade="${grade}" aria-pressed="false">${STREAMER_GRADE_LABELS[grade]}</button>`).join("")}
    </div>
    <p class="bcgt-filter-note">여러 등급 선택 가능 · 프로/일반은 공개 구독 지원 여부 기준</p>
  </section>
</div>
<div class="bcgt-reset-row">
  <span class="bcgt-filter-note">방송 시청 후 복귀해도 현재 탭에서 유지</span>
  <button type="button" class="bcgt-reset" data-filter-reset>필터 초기화</button>
</div>
`;
            menu.addEventListener("click", (event) => {
                const target = event.target?.closest?.("button, input");
                if (!target || !menu.contains(target)) return;
                event.stopPropagation();
                if (!(target instanceof HTMLButtonElement)) return;
                if (target.hasAttribute("data-streamer-grade")) {
                    const grade = target.getAttribute("data-streamer-grade");
                    runtime.streamerGrades = normalizeStreamerGrades(
                        !grade
                            ? []
                            : runtime.streamerGrades.includes(grade)
                              ? runtime.streamerGrades.filter((item) => item !== grade)
                              : [...runtime.streamerGrades, grade]
                    );
                    commitFilterChange();
                    return;
                }
                const kind = target.getAttribute("data-filter-kind");
                if (target.classList.contains("bcgt-mode")) {
                    setFilterState(
                        kind,
                        setFilterMode(runtime.filterStates[kind], target.getAttribute("data-filter-mode"))
                    );
                    commitFilterChange();
                    return;
                }
                if (target.classList.contains("bcgt-quick")) {
                    const value = Number(target.getAttribute("data-filter-value")) || 0;
                    const state = runtime.filterStates[kind];
                    const current = state.mode === "max" ? state.max : state.min;
                    // 고른 빠른 값을 다시 누르면 값만 비워 조건을 푼다.
                    setFilterState(kind, setFilterSingleValue(state, current === value ? 0 : value));
                    commitFilterChange();
                    return;
                }
                if (target.hasAttribute("data-filter-reset")) {
                    clearFilterInputDrafts();
                    resetFilterState();
                    commitFilterChange();
                    // 초기화하면 이 버튼이 비활성화돼 초점이 빠지므로 첫 조건 버튼으로 옮겨 Escape가 메뉴에 계속 닿게 한다.
                    menu.querySelector(".bcgt-mode")?.focus();
                }
            });
            menu.addEventListener("input", (event) => {
                const input = event.target;
                if (!(input instanceof HTMLInputElement) || !menu.contains(input)) return;
                const kind = filterInputKind(input);
                const bound = filterInputBound(input);
                if (!FILTER_KINDS.includes(kind) || !bound) return;
                const value = parseFilterInputForKind(kind, input.value);
                filterInputDrafts.set(`${kind}:${bound}`, input.value);
                const state = runtime.filterStates[kind];
                setFilterState(
                    kind,
                    bound === "value" ? setFilterSingleValue(state, value) : setFilterRangeValue(state, bound, value)
                );
                commitFilterChange();
            });
            menu.addEventListener("keydown", (event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                closeMenu();
                document.getElementById(BAR_ID)?.querySelector(".bcgt-filter")?.focus();
            });
            return menu;
        }

        function filterUnit(kind, liveList) {
            if (kind === "duration") return "시간";
            return kind === "views" && !liveList ? "회" : "명";
        }

        function syncQuickButtons(menu, liveList) {
            for (const kind of FILTER_KINDS) {
                const list = menu.querySelector(`[data-filter-quick="${kind}"]`);
                if (!list) continue;
                const unit = filterUnit(kind, liveList);
                const values = getFilterPresetValues(kind, runtime.featureOptions);
                const renderKey = `${unit}|${values.join(",")}`;
                if (list.__bcgtQuickKey === renderKey) continue;
                list.innerHTML = values
                    .map(
                        (value) =>
                            `<button type="button" class="bcgt-quick" data-filter-kind="${kind}" data-filter-value="${value}" aria-pressed="false">${formatConditionValue(kind, value)}${unit}</button>`
                    )
                    .join("");
                list.__bcgtQuickKey = renderKey;
            }
        }

        function filterInputText(kind, bound, value) {
            const draft = filterInputDrafts.get(`${kind}:${bound}`);
            if (draft !== undefined && parseFilterInputForKind(kind, draft) === value) return draft;
            return value ? formatFilterInputForKind(kind, value) : "";
        }

        function syncMenuState(menu, route) {
            const liveList = isLiveListRoute(route);
            const viewTitle = liveList ? "시청자 수" : "조회수";
            syncQuickButtons(menu, liveList);
            for (const kind of FILTER_KINDS) {
                const group = menu.querySelector(`[data-filter-group="${kind}"]`);
                if (!group) continue;
                const title = kind === "views" ? viewTitle : FILTER_GROUP_TITLES[kind];
                if (kind === "views") {
                    const titleEl = group.querySelector(".bcgt-filter-title");
                    if (titleEl && titleEl.textContent !== viewTitle) titleEl.textContent = viewTitle;
                }
                if (kind === "duration") group.hidden = !runtime.durationFilterAvailable;
                const state = runtime.filterStates[kind];
                const unit = filterUnit(kind, liveList);
                const single = state.mode === "max" ? state.max : state.min;
                for (const button of group.querySelectorAll(".bcgt-mode")) {
                    setAttributeIfChanged(
                        button,
                        "aria-pressed",
                        String(button.getAttribute("data-filter-mode") === state.mode)
                    );
                }
                const singleBody = group.querySelector('[data-filter-body="single"]');
                const rangeBody = group.querySelector('[data-filter-body="range"]');
                if (singleBody) singleBody.hidden = state.mode !== "min" && state.mode !== "max";
                if (rangeBody) rangeBody.hidden = state.mode !== "range";
                for (const button of group.querySelectorAll(".bcgt-quick")) {
                    const pressed = Number(button.getAttribute("data-filter-value")) === single && single > 0;
                    setAttributeIfChanged(button, "aria-pressed", String(pressed));
                }
                const suffix = group.querySelector(`[data-filter-suffix="${kind}"]`);
                const suffixText = `${unit} ${state.mode === "max" ? "이하" : "이상"}`;
                if (suffix && suffix.textContent !== suffixText) suffix.textContent = suffixText;
                const unitEl = group.querySelector(`[data-filter-unit="${kind}"]`);
                if (unitEl && unitEl.textContent !== unit) unitEl.textContent = unit;
                const inputs = [
                    [group.querySelector(`[data-filter-value-input="${kind}"]`), "value", single, `${title} 기준값`],
                    [group.querySelector(`[data-filter-min-input="${kind}"]`), "min", state.min, `최소 ${title}`],
                    [group.querySelector(`[data-filter-max-input="${kind}"]`), "max", state.max, `최대 ${title}`],
                ];
                for (const [input, bound, value, label] of inputs) {
                    if (!input) continue;
                    setAttributeIfChanged(input, "aria-label", label);
                    if (document.activeElement !== input) input.value = filterInputText(kind, bound, value);
                }
                for (const custom of group.querySelectorAll("[data-custom-kind]")) {
                    setAttributeIfChanged(custom, "data-active", isActiveRange(filterRange(kind)) ? "1" : "0");
                }
            }
            const resetButton = menu.querySelector("[data-filter-reset]");
            if (resetButton) resetButton.disabled = !hasMenuFilters();
            for (const button of menu.querySelectorAll("[data-streamer-grade]")) {
                const grade = button.getAttribute("data-streamer-grade");
                setAttributeIfChanged(
                    button,
                    "aria-pressed",
                    String(grade ? runtime.streamerGrades.includes(grade) : !runtime.streamerGrades.length)
                );
            }
        }
        return { clearFilterInputDrafts, buildMenu, syncMenuState };
    }
    CheeseSpanner.createCategoryToolsFilterView = createCategoryToolsFilterView;
})();
