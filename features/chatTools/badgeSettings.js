/** 모아보기 안의 배지 편집기. 닫으면 목록 요청과 저장 전 선택을 버린다. */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    const namespace = (root.chatTools ??= {});
    const { settingsStoreSet, storageGet } = root.utils;
    const settings = globalThis.CheeseSpannerSettings;
    const KEY = "chatToolsCollectionBadges";
    const DEFAULT = settings.DEFAULT_OPTIONS[KEY];
    const entriesOf = (value) => new Set(value.split(",").filter(Boolean));
    const collapsedGroups = new Set();
    let active = null;

    // 플레이어의 캡처 단축키보다 먼저 검색·체크박스의 키 입력을 분리한다.
    function handleKey(event) {
        if (!active || !(event.target instanceof Node) || !active.box.contains(event.target)) return;
        event.stopImmediatePropagation();
        if (event.type === "keydown" && event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            active.back();
        }
    }
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("keyup", handleKey, true);

    function element(tag, className, label) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (label) node.textContent = label;
        return node;
    }

    function button(className, label) {
        const control = element("button", className, label);
        control.type = "button";
        return control;
    }

    function open(box, back) {
        const controller = new AbortController();
        const { signal } = controller;
        const privateWindow = Boolean(globalThis.chrome?.extension?.inIncognitoContext);
        const path = location.pathname;
        const current = () => !signal.aborted && path === location.pathname && box.isConnected && box.contains(pane);
        const pane = element("div", "bcct-badges");
        const toolbar = element("div", "bcct-badges__toolbar");
        const searchField = element("label", "bcct-badges__field");
        searchField.innerHTML =
            '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.75"/><path d="m16 16 5 5"/></svg>';
        const search = element("input", "bcct-badges__search");
        search.type = "search";
        search.placeholder = "배지 검색";
        search.setAttribute("aria-label", search.placeholder);
        searchField.append(search);
        const chosen = button("bcct-badges__chosen", "선택만");
        const selectedCount = element("span", "bcct-badges__total");
        chosen.append(selectedCount);
        chosen.title = "선택한 배지만 보기";
        chosen.setAttribute("aria-pressed", "false");
        toolbar.append(searchField, chosen);
        const list = element("div", "bcct-badges__list");
        list.setAttribute("role", "group");
        list.setAttribute("aria-label", "라이브와 다시보기에서 선택한 배지 중 하나라도 있는 작성자의 채팅 수집");
        const empty = element("p", "bcct-badges__empty");
        const loading = element("p", "bcct-badges__hint", "구독·업적 배지 불러오는 중…");
        const status = element("p", "bcct-badges__status");
        status.setAttribute("role", "status");
        const footer = element("div", "bcct-badges__footer");
        const reset = button("bcct-badges__reset", "기본값");
        reset.insertAdjacentHTML(
            "afterbegin",
            '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4v6h6M3.5 10a8.5 8.5 0 1 1 1.2 7"/></svg>'
        );
        reset.title = "방송자·채널 및 채팅 운영자·파트너·챌린저로 되돌리기";
        const cancel = button("", privateWindow ? "닫기" : "취소");
        const save = button("bcct-badges__save", "저장");
        footer.append(reset, cancel, save);
        pane.append(toolbar, list, status, footer);
        box.append(pane);
        active = { box, back };

        const sections = new Map();
        const rows = new Map();
        let collapsed = collapsedGroups;
        let draft = new Set();
        let automatic = new Set();
        let expected;
        let selectedOnly = false;
        let saving = false;
        let reload = false;
        let catalogReady = false;

        function syncFold(section) {
            section.items.hidden = collapsed.has(section.group);
            section.toggle.setAttribute("aria-expanded", String(!section.items.hidden));
        }

        // 자동 선택을 끌 때만 현재 해당하는 배지를 개별 선택으로 전환한다.
        // 검색으로 가려진 항목도 유지하고, 해제할 항목은 호출부에서 뺀다.
        function keepCurrentPicks(autoKey) {
            if (!automatic.delete(autoKey)) return;
            for (const [id, row] of rows) {
                if (row.section.autoKey === autoKey) draft.add(id);
            }
        }

        function update() {
            const query = search.value.trim().toLowerCase().replace(/\s/g, "");
            const busy = !expected || saving;
            let hasResults = false;
            let total = draft.size;
            for (const section of sections.values()) {
                section.matches.length = 0;
                section.selected = 0;
            }
            for (const [id, row] of rows) {
                const manual = draft.has(id);
                row.input.checked = manual || automatic.has(row.section.autoKey);
                if (!manual && row.input.checked) total++;
                row.input.disabled = busy;
                row.label.hidden = (selectedOnly && !row.input.checked) || !row.term.includes(query);
                if (row.label.hidden) continue;
                row.section.matches.push(id);
                if (row.input.checked) row.section.selected++;
                hasResults = true;
            }
            for (const section of sections.values()) {
                const enabled = automatic.has(section.autoKey);
                const all = section.selected === section.matches.length;
                const offer =
                    !query &&
                    section.autoKey &&
                    (enabled ||
                        (!selectedOnly && all && (section.matches.length > 0 || section.group === "기타 배지")));
                // 조회에 실패한 카테고리도 선택만 보기에서 규칙을 해제할 수 있어야 한다.
                if (enabled && offer) hasResults = true;
                section.auto.hidden = !offer;
                section.auto.disabled = busy || (!catalogReady && !section.matches.length);
                section.auto.setAttribute("aria-pressed", String(enabled));
                section.container.hidden = !offer && section.matches.length === 0;
                section.count.hidden = !section.selected;
                section.number.textContent = String(section.selected);
                section.select.disabled = busy || all;
                section.clear.disabled = busy || (!section.selected && !(enabled && offer && catalogReady));
                section.select.hidden = !section.matches.length;
                section.clear.hidden = !section.matches.length && !enabled;
                const scope = query ? "결과" : "전체";
                section.select.textContent = scope + " 선택";
                section.clear.textContent = scope + " 해제";
                section.select.setAttribute("aria-label", section.group + " " + section.select.textContent);
                section.clear.setAttribute("aria-label", section.group + " " + section.clear.textContent);
                syncFold(section);
            }
            empty.hidden = hasResults;
            empty.textContent = selectedOnly && !total ? "선택한 배지 없음" : "검색 결과 없음";
            chosen.setAttribute("aria-pressed", String(selectedOnly));
            const onlyRules = total === 0 && automatic.size > 0;
            chosen.setAttribute(
                "aria-label",
                "선택한 배지만 보기, " + (onlyRules ? "자동 선택 켜짐" : total + "개 선택")
            );
            selectedCount.textContent = onlyRules ? "자동" : String(total);
            reset.disabled = busy;
            save.disabled = saving || (!reload && (privateWindow || !expected));
            save.textContent = reload ? "다시 불러오기" : saving ? "저장 중…" : "저장";
        }

        function addSection(group) {
            const container = element("section", "bcct-badges__group");
            const header = element("div", "bcct-badges__group-head");
            const heading = element("h3");
            const toggle = button("bcct-badges__toggle", group);
            const count = element("span", "bcct-badges__count");
            const number = element("span");
            count.append(number, element("span", "bcct-badges__count-unit", "개 선택"));
            const select = button("bcct-badges__select", "전체 선택");
            const clear = button("bcct-badges__clear", "전체 해제");
            const actions = element("div", "bcct-badges__actions");
            actions.append(select, clear);
            const items = element("div", "bcct-badges__items");
            const autoKey = settings.CHAT_BADGE_AUTO_GROUPS[group];
            const auto = button("bcct-badges__auto", "추가 배지 자동 선택");
            auto.setAttribute("aria-label", group + " 추가 배지 자동 선택");
            auto.title = "이 카테고리에 앞으로 추가되는 배지도 함께 수집";
            items.append(auto);
            if (group === "스트리머 업적" || group === "기존 선택") items.classList.add("bcct-badges__items--list");
            items.id = "cheese-spanner-badge-group-" + sections.size;
            toggle.setAttribute("aria-controls", items.id);
            toggle.append(count);
            heading.append(toggle);
            header.append(heading, actions);
            container.append(header, items);
            const section = {
                group,
                container,
                items,
                toggle,
                count,
                number,
                select,
                clear,
                auto,
                autoKey,
                matches: [],
                selected: 0,
            };
            auto.addEventListener("click", (event) => {
                if (!event.isTrusted || !expected || saving || !current() || !autoKey || auto.hidden) return;
                if (automatic.has(autoKey)) keepCurrentPicks(autoKey);
                else automatic.add(autoKey);
                update();
                if (auto.hidden) toggle.focus({ preventScroll: true });
            });
            function changeGroup(event) {
                if (!event.isTrusted || !expected || saving || !current() || event.currentTarget.disabled) return;
                const adding = event.currentTarget === select;
                if (!adding) keepCurrentPicks(autoKey);
                for (const id of section.matches) {
                    if (adding) draft.add(id);
                    else draft.delete(id);
                }
                const focused = document.activeElement === event.currentTarget;
                update();
                if (container.hidden) chosen.focus({ preventScroll: true });
                else if (focused) toggle.focus({ preventScroll: true });
            }
            select.addEventListener("click", changeGroup);
            clear.addEventListener("click", changeGroup);
            toggle.addEventListener("click", () => {
                if (!current()) return;
                if (collapsed.has(group)) collapsed.delete(group);
                else collapsed.add(group);
                syncFold(section);
            });
            if (group === "구독") {
                const note = element("p", "bcct-badges__hint", "모든 채널에 같은 티어와 배지 개월 수로 적용");
                items.append(note);
            }
            sections.set(group, section);
            list.insertBefore(container, empty);
            return section;
        }

        function append(items) {
            for (const { group, label: name, id, src } of items) {
                if (rows.has(id)) continue;
                const section = sections.get(group) || addSection(group);
                const label = element("label", "bcct-badges__row");
                const input = element("input");
                input.type = "checkbox";
                input.value = id;
                // 합성 클릭 뒤에도 신뢰된 change가 올 수 있으므로 원래 클릭을 확인한다.
                label.addEventListener("click", (event) => {
                    if (!event.isTrusted || !expected || saving || !current()) {
                        event.preventDefault();
                        return;
                    }
                    if (event.target !== input) return;
                    if (input.checked) draft.add(id);
                    else {
                        keepCurrentPicks(section.autoKey);
                        draft.delete(id);
                    }
                    update();
                    if (label.hidden) chosen.focus({ preventScroll: true });
                });
                label.append(input);
                if (src) {
                    const icon = element("img");
                    icon.alt = "";
                    icon.width = icon.height = 17;
                    icon.loading = "lazy";
                    icon.referrerPolicy = "no-referrer";
                    icon.addEventListener("error", () => icon.remove(), { once: true });
                    icon.src = src;
                    label.append(icon);
                }
                label.append(element("span", "", name));
                section.items.append(label);
                rows.set(id, { section, label, input, term: (group + name).toLowerCase().replace(/\s/g, "") });
            }
            update();
        }

        function savedBadge(id) {
            // 목록 조회가 실패하거나 다른 채널로 이동해도 해제는 원래 카테고리의 규칙에 적용한다.
            if (id.startsWith("award-")) return { id, group: "스트리머 업적", label: "업적 · " + id.slice(6) };
            const subscription = /^sub([12])-(\d+)$/.exec(id);
            if (subscription)
                return {
                    id,
                    group: "구독 · " + subscription[1] + "티어",
                    label: subscription[1] + "티어 " + subscription[2] + "개월",
                };
            return namespace.badges.assetInfo(id) || { id, group: "기존 선택", label: id };
        }

        function showSavedBadges() {
            append([...draft].filter((id) => !rows.has(id)).map(savedBadge));
        }

        function syncCatalog(items) {
            if (!current()) return;
            const ids = new Set(items.map((item) => item.id));
            let removed = false;
            for (const [id, row] of rows) {
                if (!settings.isDiscoveredBadgeId(id) || ids.has(id) || draft.has(id)) continue;
                row.label.remove();
                rows.delete(id);
                removed = true;
            }
            if (removed || items.some((item) => !rows.has(item.id))) append(items);
        }

        async function read() {
            expected = undefined;
            reload = false;
            status.classList.toggle("bcct-badges__preview", privateWindow);
            status.textContent = privateWindow ? "시크릿 창 미리보기 · 일반 창에서만 저장 가능" : "";
            update();
            try {
                const raw = await storageGet(chrome.storage.sync, [KEY]);
                if (!current()) return;
                expected = Object.hasOwn(raw, KEY) ? { value: raw[KEY] } : { absent: true };
                const ids = [...entriesOf(settings.normalizeOptions(raw)[KEY])];
                automatic = new Set(ids.filter((id) => id.startsWith("auto-")));
                draft = new Set(ids.filter((id) => !id.startsWith("auto-")));
                if (catalogReady) return showSavedBadges();
            } catch {
                if (!current()) return;
                reload = true;
                status.classList.remove("bcct-badges__preview");
                status.textContent = "저장된 선택을 불러오지 못했습니다.";
            }
            update();
        }

        async function submit(event) {
            if (!event.isTrusted || !current() || saving) return;
            if (reload) return read();
            if (!expected || privateWindow) return;
            // 기존 설정에 규칙과 개별 ID가 함께 있어도 규칙으로 선택되는 항목은 중복 저장하지 않는다.
            const manual = [...draft].filter((id) => {
                const group = rows.get(id)?.section.group ?? savedBadge(id).group;
                return !automatic.has(settings.CHAT_BADGE_AUTO_GROUPS[group]);
            });
            const value = settings.normalizeChatBadges([...manual, ...automatic].join(","));
            if (value === null) {
                status.textContent = "저장 한도를 초과했습니다. 선택 수를 줄여 주세요.";
                return;
            }
            saving = true;
            update();
            try {
                await settingsStoreSet("sync", { [KEY]: value }, { [KEY]: expected });
                if (current()) back();
            } catch (error) {
                if (!current()) return;
                saving = false;
                reload = error.code === "conflict";
                status.textContent = reload
                    ? "다른 창에서 변경했습니다. 다시 불러오면 현재 편집을 버립니다."
                    : "저장하지 못했습니다. 다시 시도해 주세요.";
                update();
            }
        }

        function applyFilter() {
            // 검색과 선택만 보기에서는 일치하는 항목을 펼치고 원래 접힘 상태는 보존한다.
            collapsed = selectedOnly || search.value.trim() ? new Set() : collapsedGroups;
            update();
            list.scrollTop = 0;
        }
        chosen.addEventListener("click", () => {
            selectedOnly = !selectedOnly;
            applyFilter();
        });
        search.addEventListener("input", applyFilter);
        reset.addEventListener("click", (event) => {
            if (!event.isTrusted || !expected || saving) return;
            draft = entriesOf(DEFAULT);
            automatic.clear();
            search.value = "";
            selectedOnly = false;
            applyFilter();
        });
        cancel.addEventListener("click", () => {
            if (current()) back();
        });
        save.addEventListener("click", submit);
        list.append(empty, loading);
        for (const group of new Set(namespace.badges.common.map((item) => item.group))) {
            addSection(group);
            if (group === "구독") {
                addSection("구독 · 1티어");
                addSection("구독 · 2티어");
            }
        }
        addSection("스트리머 업적");
        addSection("기타 배지");
        append(namespace.badges.common);
        const ready = read();
        search.focus({ preventScroll: true });

        const failed = [];
        async function load(name, get) {
            try {
                const items = await get(signal);
                if (current()) append(items);
            } catch {
                if (current()) failed.push(name);
            }
        }
        Promise.all([
            ready,
            namespace.badges.watchCatalog(syncCatalog, signal).catch(() => failed.push("기기")),
            load("구독", namespace.badges.subscriptions),
            load("업적", namespace.badges.achievements),
        ]).then(() => {
            if (!current()) return;
            loading.hidden = !failed.length;
            if (failed.length) loading.textContent = failed.join("·") + " 배지 조회 실패 · 설정을 다시 열어 재시도";
            catalogReady = true;
            showSavedBadges();
        });
        return () => {
            controller.abort();
            if (active?.box === box) active = null;
            pane.remove();
        };
    }

    namespace.badgeSettings = { open };
})();
