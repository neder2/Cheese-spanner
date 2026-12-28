/** 설정 패널 DOM·위치 관찰·목록 드래그·포커스 복원을 소유해요. */
(() => {
    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    const model = root.multiviewModel;
    const { el, text, button, delayButton, panelIcon } = root.multiviewView;
    const { STATES } = root.multiviewPlayback;
    const PANEL_ID = "cheese-spanner-multiview-panel",
        CHAT = "aside#aside-chatting";
    function create({
        state,
        players,
        persistSession,
        onLayout: positionCells,
        onSwap: swap,
        equalLayout,
        onAction,
        onAdd,
        onVisibility,
        cancelLayout,
    }) {
        const { moveSlotAudio } = players;
        let panel = null,
            panelId = null,
            panelAnchor = null,
            panelObserver = null;
        let host = null,
            routeId = null,
            chatButton = null,
            chatHeader = null,
            launcher = null;
        let panelDrag = null,
            panelScrollFrame = 0,
            panelNavigation = null,
            panelFocusId = null;
        let suppressPanelClick = false,
            generation = 0,
            message = "";
        let searchController = null;
        let addTab = "search",
            followingChannels = null;
        const searchResults = new Map();
        // 제거한 보조 한 개만 같은 방송의 열린 멀티뷰 안에서 잠시 되돌릴 수 있어요.
        const removedAudioLifetime = 5 * 60 * 1000;
        let removedAudio = null,
            removedAudioButton = null,
            removedAudioTimer = 0;
        function forgetRemovedAudio() {
            clearTimeout(removedAudioTimer);
            removedAudio = null;
            if (removedAudioButton && document.activeElement === removedAudioButton)
                panel?.querySelector('[data-action="add"]')?.focus({ preventScroll: true });
            removedAudioButton?.remove();
            removedAudioButton = null;
        }
        function rememberRemovedAudio(player, entry) {
            forgetRemovedAudio();
            if (!entry || !player.hls || !player.video?.isConnected || player.error) return;
            removedAudio = {
                id: entry.id,
                name: String(player.name || entry.id).slice(0, 80),
                volume: entry.volume,
                muted: entry.muted,
                expires: Date.now() + removedAudioLifetime,
            };
            removedAudioTimer = setTimeout(forgetRemovedAudio, removedAudioLifetime);
        }
        function cancelSearch() {
            searchController?.abort();
            searchController = null;
            searchResults.clear();
        }
        function searchNotice(value) {
            message = value;
            text(panel?.querySelector("[data-bcmv-notice]"), value);
            positionPanel();
        }
        function onSearchInput(event) {
            if (event.target.name === "followingFilter") {
                filterFollowing();
                return;
            }
            if (event.target.name !== "liveUrl") return;
            cancelSearch();
            panel?.querySelector(".bcmv-search-results")?.replaceChildren();
            const submit = panel?.querySelector('[data-action="submit-add"]');
            if (submit) {
                submit.disabled = false;
                text(submit, model.channelFromUrl(event.target.value.trim()) ? "추가" : "검색");
            }
            searchNotice("");
        }
        async function onSubmit(event) {
            event.preventDefault();
            if (panelId !== "add" || addTab !== "search" || !panel?.contains(event.target)) return;
            const input = panel.querySelector('input[name="liveUrl"]');
            const keyword = input.value.trim();
            if (searchController) return;
            cancelSearch();
            const list = panel.querySelector(".bcmv-search-results");
            list.replaceChildren();
            if (!keyword) {
                searchNotice("방송인 닉네임 또는 라이브 URL 입력 필요.");
                return;
            }
            if (model.channelFromUrl(keyword) || /^(?:https?:\/\/|chzzk\.naver\.com\/)/i.test(keyword)) {
                onAdd(keyword);
                return;
            }
            const controller = new AbortController();
            searchController = controller;
            const submit = panel.querySelector('[data-action="submit-add"]');
            submit.disabled = true;
            searchNotice("검색 중…");
            const current = () => searchController === controller && !controller.signal.aborted;
            try {
                const params = new URLSearchParams({
                    keyword,
                    offset: "0",
                    size: "5",
                    withFirstChannelContent: "false",
                });
                const response = await root.utils.fetchJson(
                    `https://api.chzzk.naver.com/service/v1/search/channels?${params}`,
                    { monitorFeature: "라이브 멀티뷰", signal: controller.signal }
                );
                if (!current()) return;
                if (response?.code !== 200 || !Array.isArray(response.content?.data))
                    throw new Error("Invalid channel search response");
                const seen = new Set();
                const channels = response.content.data
                    .slice(0, 5)
                    .map((item) => item?.channel)
                    .filter((channel) => {
                        if (
                            !/^[a-f0-9]{32}$/.test(channel?.channelId) ||
                            typeof channel.channelName !== "string" ||
                            !channel.channelName.trim() ||
                            seen.has(channel.channelId)
                        )
                            return false;
                        seen.add(channel.channelId);
                        return true;
                    })
                    .sort((a, b) => {
                        const count = (channel) =>
                            Number.isInteger(channel.followerCount) && channel.followerCount >= 0
                                ? channel.followerCount
                                : -1;
                        return count(b) - count(a);
                    });
                for (const channel of channels) appendSearchResult(list, channel);
                searchNotice(
                    channels.length
                        ? response.content.page?.next
                            ? "팔로워순 상위 5개 표시(자세한 닉네임 입력 권장)."
                            : "추가할 방송 선택."
                        : "검색 결과 없음."
                );
                // Search exposes openLive but no viewer count. Only live matches need a detail request.
                await Promise.allSettled(
                    Array.from(searchResults.values())
                        .filter((result) => result.live === true)
                        .map(async (result) => {
                            try {
                                const response = await root.utils.fetchJson(
                                    `https://api.chzzk.naver.com/service/v2/channels/${result.id}/live-detail`,
                                    { monitorFeature: "라이브 멀티뷰", signal: controller.signal }
                                );
                                if (!current()) return;
                                const live = response?.content;
                                if (response?.code === 200 && live === null) {
                                    result.live = false;
                                    return;
                                }
                                if (response?.code !== 200 || live?.channel?.channelId !== result.id) return;
                                if (live.status === "CLOSE") result.live = false;
                                if (
                                    live.status === "OPEN" &&
                                    Number.isInteger(live.concurrentUserCount) &&
                                    live.concurrentUserCount >= 0
                                )
                                    result.viewers = live.concurrentUserCount;
                            } catch {
                                // Keep the observed search state when the optional viewer lookup fails.
                            } finally {
                                if (current()) {
                                    result.loading = false;
                                    updateSearchResult(result);
                                }
                            }
                        })
                );
            } catch {
                if (current()) searchNotice("검색 실패. 잠시 후 다시 검색 필요.");
            } finally {
                if (current()) {
                    searchController = null;
                    submit.disabled = false;
                    positionPanel();
                }
            }
        }
        function appendSearchResult(list, channel, viewers = null, loading = channel.openLive === true) {
            const id = channel.channelId;
            const row = button("", "add-search-result", id);
            row.className = "bcmv-search-result";
            const detail = el("span", "bcmv-search-detail");
            const avatar = el("span", "bcmv-search-avatar");
            const imageUrl = root.utils.normalizeChzzkImageUrl(channel.channelImageUrl);
            if (imageUrl) {
                const image = el("img");
                image.alt = "";
                image.width = image.height = 32;
                image.loading = "lazy";
                image.decoding = "async";
                image.referrerPolicy = "no-referrer";
                image.addEventListener("error", () => image.remove(), { once: true });
                image.src = imageUrl;
                avatar.append(image);
            }
            const info = el("span", "bcmv-search-info");
            info.append(el("span", "bcmv-search-name", channel.channelName), detail);
            row.append(avatar, info);
            const result = { id, row, detail, live: channel.openLive, viewers, loading };
            searchResults.set(id, result);
            updateSearchResult(result);
            const item = el("li");
            item.append(row);
            list.append(item);
        }
        function filterFollowing() {
            if (panelId !== "add" || addTab !== "following" || !followingChannels) return;
            const input = panel.querySelector('[name="followingFilter"]');
            const list = panel.querySelector(".bcmv-following-results");
            const keyword = input.value.trim().toLocaleLowerCase("ko-KR");
            const rows = followingChannels.filter(({ channel }) =>
                channel.channelName.toLocaleLowerCase("ko-KR").includes(keyword)
            );
            list.replaceChildren();
            searchResults.clear();
            for (const { channel, viewers } of rows) appendSearchResult(list, channel, viewers, false);
            text(
                panel.querySelector(".bcmv-following-status"),
                !followingChannels.length
                    ? "방송 중인 팔로잉 채널이 없습니다."
                    : !rows.length
                      ? "일치하는 팔로잉 채널이 없습니다."
                      : `${rows.length}개 채널 · 방송 중인 팔로잉 채널을 추가할 수 있어요.`
            );
            positionPanel();
        }
        async function loadFollowing() {
            if (panelId !== "add" || addTab !== "following" || !panel?.isConnected) return;
            cancelSearch();
            followingChannels = null;
            const controller = (searchController = new AbortController());
            const currentRoute = routeId;
            const current = () =>
                searchController === controller &&
                !controller.signal.aborted &&
                panel?.isConnected &&
                panelId === "add" &&
                addTab === "following" &&
                routeId === currentRoute &&
                model.channelFromUrl(location.href) === currentRoute;
            const pane = panel.querySelector('[data-bcmv-add-pane="following"]');
            const status = pane.querySelector(".bcmv-following-status");
            const refresh = pane.querySelector('[data-action="refresh-following"]');
            pane.querySelector("ul").replaceChildren();
            pane.setAttribute("aria-busy", "true");
            refresh.disabled = true;
            text(status, "팔로잉 목록을 불러오고 있습니다.");
            try {
                const response = await root.utils.fetchJson(
                    "https://api.chzzk.naver.com/service/v1/channels/following-lives?sortType=RECOMMEND",
                    { monitorFeature: "라이브 멀티뷰", signal: controller.signal }
                );
                if (!current()) return;
                if (response?.code === 401 || response?.code === 403) {
                    text(status, "치지직에 로그인한 뒤 새로고침해 주세요.");
                    return;
                }
                if (response?.code !== 200 || !Array.isArray(response.content?.followingList))
                    throw new Error("Invalid following lives response");
                const seen = new Set();
                followingChannels = [];
                for (const { channel, liveInfo } of response.content.followingList.slice(0, 505).filter(Boolean)) {
                    const id = root.utils.normalizeChzzkChannelId(channel?.channelId);
                    const name =
                        typeof channel?.channelName === "string" ? channel.channelName.trim().slice(0, 100) : "";
                    if (
                        !/^[a-f0-9]{32}$/.test(id) ||
                        !name ||
                        !/^[1-9]\d*$/.test(String(liveInfo?.liveId)) ||
                        seen.has(id)
                    )
                        continue;
                    seen.add(id);
                    followingChannels.push({
                        channel: {
                            channelId: id,
                            channelName: name,
                            channelImageUrl: channel.channelImageUrl,
                            openLive: true,
                        },
                        viewers:
                            Number.isInteger(liveInfo.concurrentUserCount) && liveInfo.concurrentUserCount >= 0
                                ? liveInfo.concurrentUserCount
                                : null,
                    });
                }
                filterFollowing();
            } catch (error) {
                if (current())
                    text(
                        status,
                        /^HTTP (401|403)$/.test(error?.message)
                            ? "치지직에 로그인한 뒤 새로고침해 주세요."
                            : "팔로잉 목록을 불러오지 못했습니다. 새로고침해 주세요."
                    );
            } finally {
                if (current()) {
                    searchController = null;
                    pane.removeAttribute("aria-busy");
                    refresh.disabled = false;
                    positionPanel();
                }
            }
        }
        function setAddTab(name) {
            if (panelId !== "add" || addTab === name) return;
            cancelSearch();
            followingChannels = null;
            addTab = name;
            for (const tab of panel.querySelectorAll("[data-bcmv-add-tab]")) {
                const selected = tab.dataset.bcmvAddTab === name;
                tab.setAttribute("aria-selected", String(selected));
                tab.tabIndex = selected ? 0 : -1;
            }
            for (const pane of panel.querySelectorAll("[data-bcmv-add-pane]")) {
                pane.hidden = pane.dataset.bcmvAddPane !== name;
                pane.removeAttribute("aria-busy");
                pane.querySelector("ul").replaceChildren();
            }
            panel.querySelector('[data-action="submit-add"]').disabled = false;
            panel.querySelector('[data-action="refresh-following"]').disabled = false;
            searchNotice("");
            if (name === "following") void loadFollowing();
        }
        function renderAddArea(section) {
            const tabs = el("div", "bcmv-add-tabs");
            tabs.setAttribute("role", "tablist");
            tabs.setAttribute("aria-label", "방송 추가 방법");
            for (const [name, label] of [
                ["search", "검색·주소"],
                ["following", "팔로잉"],
            ]) {
                const tab = button(label, "add-tab");
                tab.id = `${PANEL_ID}-add-${name}-tab`;
                tab.dataset.bcmvAddTab = name;
                tab.setAttribute("role", "tab");
                tab.setAttribute("aria-selected", String(addTab === name));
                tab.setAttribute("aria-controls", `${PANEL_ID}-add-${name}-pane`);
                tab.tabIndex = addTab === name ? 0 : -1;
                tab.addEventListener("click", () => setAddTab(name));
                tabs.append(tab);
            }
            tabs.addEventListener("keydown", (event) => {
                const items = [...tabs.children];
                const index = items.indexOf(event.target);
                if (index < 0 || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index;
                setAddTab(items[next].dataset.bcmvAddTab);
                items[next].focus();
            });
            section.append(tabs);
            if (removedAudio && Date.now() < removedAudio.expires) {
                const { id, name, muted, volume } = removedAudio;
                const sound = `${muted ? "음소거, " : ""}음량 ${Math.round(volume * 100)}%`;
                removedAudioButton = button(`${name} · 이전 소리로 다시 추가 (${sound})`, "restore-audio", id);
                section.append(removedAudioButton);
            }
            for (const name of ["search", "following"]) {
                const pane = el("div", "bcmv-add-pane");
                pane.id = `${PANEL_ID}-add-${name}-pane`;
                pane.dataset.bcmvAddPane = name;
                pane.setAttribute("role", "tabpanel");
                pane.setAttribute("aria-labelledby", `${PANEL_ID}-add-${name}-tab`);
                pane.hidden = addTab !== name;
                if (name === "search") {
                    const form = el("form"),
                        input = el("input");
                    input.type = "search";
                    input.required = true;
                    input.maxLength = 2048;
                    input.name = "liveUrl";
                    input.placeholder = "채널 이름 또는 라이브 주소";
                    input.setAttribute("aria-label", input.placeholder);
                    input.autocomplete = "off";
                    const submit = button("검색", "submit-add");
                    submit.type = "submit";
                    form.append(input, submit);
                    const results = el("ul", "bcmv-search-results");
                    results.setAttribute("aria-label", "방송인 검색 결과");
                    pane.append(form, results);
                } else {
                    const filter = el("div", "bcmv-following-filter"),
                        input = el("input");
                    input.type = "search";
                    input.name = "followingFilter";
                    input.maxLength = 100;
                    input.placeholder = "팔로잉 채널 찾기";
                    input.setAttribute("aria-label", input.placeholder);
                    const refresh = button("새로고침", "refresh-following");
                    refresh.setAttribute("aria-label", "팔로잉 목록 새로고침");
                    refresh.addEventListener("click", () => void loadFollowing());
                    filter.append(input, refresh);
                    const status = el("p", "bcmv-following-status");
                    status.setAttribute("role", "status");
                    const list = el("ul", "bcmv-search-results bcmv-following-results");
                    list.setAttribute("aria-label", "방송 중인 팔로잉 채널");
                    pane.append(filter, status, list);
                }
                section.append(pane);
            }
        }
        function updateSearchResult(result) {
            const { row, detail, live, viewers, id, loading } = result;
            const problem =
                live !== true
                    ? "방송 중인 채널만 추가 가능."
                    : state.channels.some((entry) => entry.id === id)
                      ? "이미 추가된 방송."
                      : state.channels.length >= model.MAX_VIEWS
                        ? `최대 ${model.MAX_VIEWS}개 방송까지 추가 가능.`
                        : "";
            row.disabled = Boolean(problem);
            row.title = problem || "방송 추가";
            row.dataset.live = String(live === true);
            text(
                detail,
                live === true
                    ? `방송 중 · ${loading ? "시청자 수 확인 중…" : viewers === null ? "시청자 수 확인 불가" : `시청자 ${viewers.toLocaleString("ko-KR")}명`}`
                    : live === false
                      ? "오프라인"
                      : "방송 여부 확인 불가"
            );
        }
        // Only explicit clicks on owned controls read or change the one profile-local channel list.
        const presetActions = new WeakMap();
        let addingFromPreset = null;
        function presetSection() {
            const section = el("section", "bcmv-preset");
            const actions = el("div", "bcmv-preset-actions");
            const result = el("div");
            const status = el("p", "bcmv-notice");
            status.setAttribute("role", "status");
            const channel = routeId;
            const path = location.pathname;
            let busy = false;
            const current = () => panel?.contains(section) && routeId === channel && location.pathname === path;
            const capture = () =>
                state.channels.map(({ id }) => ({
                    id,
                    name: globalThis.CheeseSpannerChatMultiview.normalizeChannelName(players.get(id)?.name),
                }));
            function control(label, action, run) {
                const node = button(label, "preset-" + action);
                presetActions.set(node, () => {
                    if (current() && section.contains(node) && !busy && !node.disabled) run();
                });
                return node;
            }
            async function request(action, extra = {}) {
                busy = true;
                section.setAttribute("aria-busy", "true");
                let reply;
                try {
                    reply = await root.utils.runtimeSendMessage({
                        type: "cheese-spanner:live-multiview-preset",
                        action,
                        route: channel,
                        ...extra,
                    });
                    if (current() && !reply?.ok) {
                        const restoreFocus = result.contains(document.activeElement);
                        result.replaceChildren();
                        if (restoreFocus) open.focus();
                        text(
                            status,
                            reply?.conflict
                                ? "다른 탭에서 변경한 목록. 저장 목록을 다시 열어 확인."
                                : "저장 목록 처리 실패. 다시 시도."
                        );
                    }
                } catch {
                    if (current()) text(status, "저장 목록 처리 실패. 다시 시도.");
                } finally {
                    busy = false;
                    section.removeAttribute("aria-busy");
                }
                return current() && reply?.ok ? reply : null;
            }
            function list(saved) {
                result.replaceChildren();
                text(
                    status,
                    saved ? `저장된 방송 ${saved.length}개. 선택한 방송만 음소거로 추가.` : "저장된 구성 없음."
                );
                if (!saved) return;
                const ul = el("ul", "bcmv-preset-list");
                for (const entry of saved) {
                    const row = el("li");
                    const duplicate = state.channels.some((item) => item.id === entry.id);
                    const full = state.channels.length >= model.MAX_VIEWS;
                    const name = entry.name || entry.id;
                    const add = control(duplicate ? "추가됨" : full ? "빈 자리 없음" : "음소거로 추가", "add", () => {
                        addingFromPreset = saved;
                        try {
                            if (onAdd("https://chzzk.naver.com/live/" + entry.id)) {
                                const next = panel.querySelector('[data-action="preset-add"]:not(:disabled)');
                                (next || panel.querySelector('[data-action="preset-open"]'))?.focus();
                            }
                        } finally {
                            addingFromPreset = null;
                        }
                    });
                    add.disabled = duplicate || full;
                    add.setAttribute("aria-label", name + " " + add.textContent);
                    row.append(el("span", "", name), add);
                    ul.append(row);
                }
                result.append(
                    ul,
                    control("저장 목록 삭제", "delete", () => confirm("delete", saved, null))
                );
            }
            function confirm(action, saved, next) {
                const deleting = action === "delete";
                result.replaceChildren();
                text(
                    status,
                    deleting ? "이 프로필의 저장 목록 삭제 확인." : "기존 저장 목록을 현재 방송 구성으로 덮어쓰기."
                );
                const approve = control(deleting ? "삭제 확인" : "덮어쓰기 확인", "confirm", async () => {
                    if (!deleting && JSON.stringify(capture()) !== JSON.stringify(next)) {
                        result.replaceChildren();
                        text(status, "현재 구성이 변경됨. 저장할 구성을 다시 확인.");
                        save.focus();
                        return;
                    }
                    const reply = await request(action, { expected: saved, ...(deleting ? {} : { channels: next }) });
                    if (!reply) return;
                    list(reply.saved);
                    text(status, deleting ? "저장 목록 삭제 완료." : "현재 구성 저장 완료.");
                    open.focus();
                });
                if (deleting) approve.classList.add("bcmv-preset-delete-confirm");
                const cancel = control("취소", "cancel", () => {
                    list(saved);
                    open.focus();
                });
                result.append(
                    el("p", "bcmv-notice", "저장된 방송 · " + saved.map((entry) => entry.name || entry.id).join(" · ")),
                    approve,
                    cancel
                );
                cancel.focus();
            }
            function pickChat() {
                const target = root.previewLiveChatAddition?.();
                result.replaceChildren();
                if (!target) {
                    text(status, "채팅 멀티뷰 구성을 확인한 뒤 다시 시도.");
                    return;
                }
                const candidates = capture().filter((entry) => entry.id !== routeId);
                if (!candidates.length) {
                    text(status, "채팅에 추가할 보조 방송 없음.");
                    return;
                }
                const capacity = globalThis.CheeseSpannerChatMultiview.MAX_CHANNELS - target.existing.length;
                const selected = new Set();
                const ul = el("ul", "bcmv-preset-list");
                const choices = [];
                const confirmChat = control("선택한 채팅 추가·열기", "chat-confirm", async () => {
                    const channels = candidates
                        .filter((entry) => selected.has(entry.id))
                        .map((entry) => ({ channelId: entry.id, channelName: entry.name }));
                    const stillSelected = () =>
                        current() &&
                        result.contains(confirmChat) &&
                        channels.every((c) => state.channels.some((entry) => entry.id === c.channelId));
                    busy = true;
                    let outcome;
                    try {
                        outcome = await target.apply(channels, stillSelected);
                    } finally {
                        busy = false;
                    }
                    if (!current()) return;
                    result.replaceChildren();
                    text(
                        status,
                        outcome === "saved"
                            ? "선택한 채팅 추가 완료."
                            : "채팅 목록 변경 또는 저장 실패. 현재 목록을 다시 확인."
                    );
                    if (outcome !== "saved") chat.focus();
                });
                function update() {
                    for (const [node, id] of choices) {
                        const picked = selected.has(id);
                        node.setAttribute("aria-pressed", String(picked));
                        node.disabled = target.existing.includes(id) || (!picked && selected.size >= capacity);
                    }
                    confirmChat.disabled = selected.size === 0;
                }
                for (const entry of candidates) {
                    const name = entry.name || entry.id;
                    const row = el("li");
                    const node = control(
                        name + (target.existing.includes(entry.id) ? " · 추가됨" : ""),
                        "chat-select",
                        () => {
                            if (selected.has(entry.id)) selected.delete(entry.id);
                            else if (selected.size < capacity) selected.add(entry.id);
                            update();
                        }
                    );
                    choices.push([node, entry.id]);
                    row.append(node);
                    ul.append(row);
                }
                text(
                    status,
                    capacity
                        ? `빈 칸 ${capacity}개. 선택한 방송은 기존 목록에 추가되며 열려 있는 다른 채팅 멀티뷰에도 반영.`
                        : "채팅 4칸 사용 중. 현재 목록 유지."
                );
                const cancel = control("취소", "cancel", () => {
                    result.replaceChildren();
                    text(status, "");
                    chat.focus();
                });
                result.append(ul, confirmChat, cancel);
                update();
                (choices.find(([node]) => !node.disabled)?.[0] || cancel).focus();
            }
            const chat = control("보조 방송 채팅 선택", "chat", pickChat);
            const open = control("저장 목록 열기", "open", async () => {
                const reply = await request("list");
                if (reply) list(reply.saved);
            });
            const save = control("현재 구성 저장", "save", async () => {
                const next = capture();
                const reply = await request("list");
                if (!reply) return;
                if (JSON.stringify(capture()) !== JSON.stringify(next)) {
                    text(status, "현재 구성이 변경됨. 저장할 구성을 다시 확인.");
                    return;
                }
                if (reply.saved) return confirm("save", reply.saved, next);
                const created = await request("save", { expected: null, channels: next });
                if (created) {
                    list(created.saved);
                    text(status, "현재 구성 저장 완료.");
                }
            });
            actions.append(save, open);
            section.append(el("h4", "bcmv-section-title", "방송 구성"), actions);
            if (root.previewLiveChatAddition?.()) section.append(chat);
            section.append(status, result);
            if (addingFromPreset) list(addingFromPreset);
            return section;
        }

        function panelCells(cells = model.layout(state).cells) {
            return model.orderedCells(cells, routeId);
        }
        function syncPanelOrder(cells) {
            const list = panelId && panel?.querySelector(".bcmv-streams");
            if (!list) return;
            if (panelDrag && panelDrag.tree !== state.dockTree) endPanelDrag();
            const ordered = panelCells(cells);
            const focused = list.contains(document.activeElement) ? document.activeElement : null;
            const scrollTop = panel.scrollTop;
            for (const [index, cell] of ordered.entries()) {
                const row = list.querySelector(`[data-channel="${cell.id}"]`);
                if (row && row !== list.children[index]) list.insertBefore(row, list.children[index] || null);
                text(row?.querySelector(".bcmv-stream-role"), index ? `서브 ${index}` : "메인");
            }
            if (focused && document.activeElement !== focused) focused.focus({ preventScroll: true });
            panel.scrollTop = scrollTop;
        }
        function focusPanelStream(id) {
            panel
                ?.querySelector(`.bcmv-stream[data-channel="${id}"] .bcmv-stream-move`)
                ?.focus({ preventScroll: true });
        }
        function validPanelDrag() {
            return (
                panelDrag &&
                state.active &&
                panel?.isConnected &&
                !panel.hidden &&
                panelDrag.generation === generation &&
                panelDrag.mainId === routeId &&
                panelDrag.tree === state.dockTree &&
                panelDrag.free === state.freeLayoutEnabled &&
                panelDrag.windows === state.freeWindows &&
                panel.contains(panelDrag.row)
            );
        }
        function endPanelDrag(event) {
            if (
                ["pointercancel", "lostpointercapture"].includes(event?.type) &&
                event.pointerId !== panelDrag?.pointerId
            )
                return;
            const gesture = panelDrag;
            panelDrag = null;
            if (panelScrollFrame) cancelAnimationFrame(panelScrollFrame);
            panelScrollFrame = 0;
            if (gesture?.started) suppressPanelClick = true;
            window.removeEventListener("pointermove", onPanelPointerMove, true);
            window.removeEventListener("pointerup", onPanelPointerUp, true);
            window.removeEventListener("pointercancel", endPanelDrag, true);
            window.removeEventListener("keydown", onPanelDragKey, true);
            window.removeEventListener("blur", endPanelDrag);
            panel?.removeEventListener("lostpointercapture", endPanelDrag);
            if (gesture && panel?.hasPointerCapture?.(gesture.pointerId))
                panel.releasePointerCapture(gesture.pointerId);
            panel?.removeAttribute("data-list-dragging");
            for (const row of panel?.querySelectorAll(".bcmv-stream") || []) {
                row.removeAttribute("data-moving");
                row.removeAttribute("data-drop");
                row.querySelector(".bcmv-stream-move")?.setAttribute("aria-pressed", "false");
            }
            text(panel?.querySelector("[data-bcmv-move-status]"), "");
        }
        function startPanelDrag(row, event, keyboard = false) {
            endPanelDrag();
            if (!state.active || state.channels.length < 2 || !panel?.contains(row)) return;
            panelDrag = {
                row,
                source: row.dataset.channel,
                target: null,
                x: event.clientX,
                y: event.clientY,
                pointerId: event.pointerId,
                keyboard,
                started: keyboard,
                generation,
                mainId: routeId,
                tree: state.dockTree,
                free: state.freeLayoutEnabled,
                windows: state.freeWindows,
            };
            focusPanelStream(panelDrag.source);
            window.addEventListener("keydown", onPanelDragKey, true);
            window.addEventListener("blur", endPanelDrag);
            if (keyboard) markPanelDrag();
            else {
                window.addEventListener("pointermove", onPanelPointerMove, true);
                window.addEventListener("pointerup", onPanelPointerUp, true);
                window.addEventListener("pointercancel", endPanelDrag, true);
                panel.addEventListener("lostpointercapture", endPanelDrag);
            }
        }
        function markPanelDrag() {
            panel.dataset.listDragging = "1";
            panelDrag.row.dataset.moving = "1";
            panelDrag.row.querySelector(".bcmv-stream-move").setAttribute("aria-pressed", "true");
        }
        function onPanelPointerDown(event) {
            suppressPanelClick = false;
            if (
                event.button !== 0 ||
                event.isPrimary === false ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey
            )
                return;
            const row = event.target.closest(".bcmv-stream");
            const control = event.target.closest("button, select, label");
            if (!row || !panel?.contains(row) || (control && !control.matches(".bcmv-stream-move"))) return;
            event.preventDefault();
            event.stopPropagation();
            startPanelDrag(row, event);
        }
        function panelRowAt(event) {
            const bounds = panel.getBoundingClientRect();
            if (
                event.clientX < bounds.left ||
                event.clientX > bounds.right ||
                event.clientY < bounds.top ||
                event.clientY > bounds.bottom
            )
                return null;
            // At most six owned rows; test their visible rectangles instead of the captured event target.
            return (
                [...panel.querySelectorAll(".bcmv-stream")].find((row) => {
                    const rect = row.getBoundingClientRect();
                    return (
                        rect.width > 0 &&
                        rect.height > 0 &&
                        event.clientX >= rect.left &&
                        event.clientX <= rect.right &&
                        event.clientY >= rect.top &&
                        event.clientY <= rect.bottom
                    );
                }) || null
            );
        }
        function setPanelDrop(row) {
            const id = row?.dataset.channel;
            panelDrag.target = id && id !== panelDrag.source ? id : null;
            for (const item of panel.querySelectorAll("[data-drop]")) item.removeAttribute("data-drop");
            if (!panelDrag.target) {
                text(panel.querySelector("[data-bcmv-move-status]"), "");
                return;
            }
            const ids = panelCells().map((cell) => cell.id);
            const main = panelDrag.source === routeId || id === routeId;
            row.dataset.drop = main ? "swap" : ids.indexOf(panelDrag.source) < ids.indexOf(id) ? "after" : "before";
            const name = players.get(id)?.name || id.slice(0, 8);
            text(
                panel.querySelector("[data-bcmv-move-status]"),
                main ? `${name} 방송과 메인 교체` : `${name} ${row.dataset.drop === "before" ? "앞" : "뒤"}으로 이동`
            );
        }
        function onPanelPointerMove(event) {
            if (!panelDrag || event.pointerId !== panelDrag.pointerId) return;
            if (!validPanelDrag()) {
                endPanelDrag();
                return;
            }
            if (!panelDrag.started) {
                if (Math.hypot(event.clientX - panelDrag.x, event.clientY - panelDrag.y) < 5) return;
                panelDrag.started = true;
                markPanelDrag();
                if (Number.isFinite(event.pointerId)) panel.setPointerCapture?.(event.pointerId);
            }
            event.preventDefault();
            event.stopPropagation();
            panelDrag.point = { clientX: event.clientX, clientY: event.clientY };
            setPanelDrop(panelRowAt(event));
            if (!panelScrollFrame) panelScrollFrame = requestAnimationFrame(scrollPanelDrag);
        }
        function scrollPanelDrag() {
            panelScrollFrame = 0;
            if (!validPanelDrag() || !panelDrag.point) return;
            const point = panelDrag.point,
                bounds = panel.getBoundingClientRect();
            if (
                point.clientX < bounds.left ||
                point.clientX > bounds.right ||
                point.clientY < bounds.top ||
                point.clientY > bounds.bottom
            )
                return;
            const direction = point.clientY < bounds.top + 24 ? -1 : point.clientY > bounds.bottom - 24 ? 1 : 0;
            const next = Math.max(
                0,
                Math.min(panel.scrollHeight - panel.clientHeight, panel.scrollTop + direction * 6)
            );
            if (!direction || next === panel.scrollTop) return;
            panel.scrollTop = next;
            setPanelDrop(panelRowAt(point));
            panelScrollFrame = requestAnimationFrame(scrollPanelDrag);
        }
        function commitPanelMove() {
            const gesture = validPanelDrag() && panelDrag;
            endPanelDrag();
            if (!gesture?.target) return;
            const { source, target } = gesture;
            if (source === routeId || target === routeId) {
                swap(source, target, true);
            } else {
                const ids = panelCells()
                    .map((cell) => cell.id)
                    .filter((id) => id !== routeId);
                const ordered = [...ids];
                ordered.splice(ids.indexOf(target), 0, ordered.splice(ids.indexOf(source), 1)[0]);
                const positions = new Map(ids.map((id, index) => [id, ordered[index]]));
                if (state.freeLayoutEnabled) {
                    players.transferSlotAudio([...positions].map(([from, to]) => [to, from]));
                    state.freeWindows = model
                        .freeLayout(state)
                        .cells.map((cell) => ({ ...cell, id: positions.get(cell.id) || cell.id }));
                } else {
                    const next = model.mapTree(state.dockTree, (id) => positions.get(id) || id);
                    moveSlotAudio(state.dockTree, next, source, target, "center");
                    state.dockTree = next;
                    state.customLayout = true;
                }
                persistSession();
                positionCells();
            }
            focusPanelStream(source);
        }
        function onPanelPointerUp(event) {
            if (!panelDrag || event.pointerId !== panelDrag.pointerId) return;
            if (!validPanelDrag() || !panelDrag.started) {
                endPanelDrag();
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            setPanelDrop(panelRowAt(event));
            commitPanelMove();
        }
        function onPanelDragKey(event) {
            if (!panelDrag) return;
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                endPanelDrag();
                return;
            }
            if (event.key === "Tab") {
                endPanelDrag();
                return;
            }
            if (!panelDrag.keyboard || !["ArrowUp", "ArrowDown", " ", "Enter"].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (!validPanelDrag()) {
                endPanelDrag();
                return;
            }
            if (event.key === " " || event.key === "Enter") {
                commitPanelMove();
                return;
            }
            const rows = [...panel.querySelectorAll(".bcmv-stream")];
            const index = rows.findIndex((row) => row.dataset.channel === (panelDrag.target || panelDrag.source));
            const next = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowUp" ? -1 : 1)))];
            next.scrollIntoView?.({ block: "nearest" });
            setPanelDrop(next);
        }
        function stopPanelTracking() {
            endPanelDrag();
            panelObserver?.disconnect();
            panelObserver = panelAnchor = null;
            window.removeEventListener("resize", positionPanel);
            window.removeEventListener("scroll", onPanelScroll, true);
            window.removeEventListener("pointerdown", onPanelOutside, true);
        }
        function positionPanel() {
            if (!panelId || !panel?.isConnected || !host) return;
            // 2026-09-06: the native live chat is aside#aside-chatting, beside the video in both T modes.
            const chat = document.querySelector(CHAT),
                chatBounds = chat?.getBoundingClientRect();
            const visibleChat =
                chatBounds?.width > 0 &&
                chatBounds.height > 0 &&
                chatBounds.bottom > 0 &&
                chatBounds.top < window.innerHeight;
            const anchor = visibleChat ? chat : host;
            const bounds = anchor.getBoundingClientRect();
            const width = Math.min(360, bounds.width > 16 ? bounds.width - 16 : 360, window.innerWidth - 16);
            const left = Math.max(8, Math.min(bounds.right - width - 8 || 8, window.innerWidth - width - 8));
            const headerBottom = visibleChat && chatHeader?.getBoundingClientRect().bottom;
            const anchorTop = headerBottom > bounds.top && headerBottom < bounds.bottom ? headerBottom : bounds.top;
            const top = Math.max(8, Math.min(anchorTop + 8, window.innerHeight - 128));
            panel.dataset.placement = visibleChat ? "chat" : "player";
            panel.style.left = left + "px";
            panel.style.top = top + "px";
            panel.style.width = Math.max(0, width) + "px";
            panel.style.maxHeight =
                Math.max(
                    0,
                    Math.min(
                        520,
                        window.innerHeight * 0.6,
                        (bounds.bottom || window.innerHeight) - top - 8,
                        window.innerHeight - top - 8
                    )
                ) + "px";
            if (panelAnchor !== anchor) {
                panelObserver?.disconnect();
                panelAnchor = anchor;
                if (typeof ResizeObserver === "function") {
                    panelObserver = new ResizeObserver(positionPanel);
                    panelObserver.observe(anchor);
                    if (anchor !== host) panelObserver.observe(host);
                }
            }
        }
        function onPanelScroll(event) {
            if (!(event.target instanceof Node) || !panel?.contains(event.target)) positionPanel();
        }
        function onPanelOutside(event) {
            if (panel?.contains(event.target) || chatButton?.contains(event.target)) return;
            renderPanel(null);
        }
        function closePanel() {
            renderPanel(null);
            (chatButton || launcher)?.focus({ preventScroll: true });
        }
        function syncLayoutActions(toggle, equalize) {
            text(toggle, state.freeLayoutEnabled ? "켜짐" : "꺼짐");
            toggle.setAttribute("aria-checked", String(state.freeLayoutEnabled));
            equalize.disabled = !equalLayout();
            equalize.title = state.freeLayoutEnabled
                ? "자유 배치 해제 시 분할 영역별 정렬 가능"
                : equalize.disabled
                  ? "같은 영역에 보조 방송 2개 이상일 때 사용 가능"
                  : "메인 영역 유지, 보조 영역 방송들을 동일 크기로 정렬";
        }
        function syncLayer() {
            if (!panel?.isConnected) return;
            if (panelId && (document.fullscreenElement || host?.hasAttribute("data-bcmv-suspended"))) {
                renderPanel(null);
                return;
            }
            const toggle = panel.querySelector(".bcmv-layout-toggle");
            if (toggle && toggle.getAttribute("aria-checked") !== String(state.freeLayoutEnabled))
                syncLayoutActions(toggle, panel.querySelector('[data-action="equalize-layout"]'));
            if (panelId && host?.hasAttribute("data-bcmv-viewport")) {
                panel.setAttribute("popover", "manual");
                panel.togglePopover(true);
            } else if (panel.hasAttribute("popover")) {
                panel.hidePopover();
                panel.removeAttribute("popover");
            }
        }
        function renderPanel(id, focus = false) {
            const previousControl = id && id === panelId && !focus && root.multiviewView.action(document.activeElement);
            cancelSearch();
            if (id !== "add") followingChannels = null;
            if (panelId === "add" || id === "add") message = "";
            panelId = id;
            chatButton?.setAttribute("aria-expanded", String(Boolean(id)));
            onVisibility(Boolean(id));
            if (!panel) return;
            stopPanelTracking();
            panel.replaceChildren();
            panel.hidden = !id;
            if (!id) {
                syncLayer();
                panelNavigation = panelFocusId = null;
                return;
            }
            const header = el("div", "bcmv-panel-header");
            const heading = el("h3", "", "라이브 멀티뷰");
            heading.id = PANEL_ID + "-title";
            const close = button("", "close-panel");
            close.append(panelIcon("close"));
            close.setAttribute("aria-label", "닫기");
            const tools = el("div", "bcmv-panel-tools");
            const add = button("추가", "add");
            add.prepend(panelIcon("add"));
            add.setAttribute("aria-label", "방송 추가");
            add.setAttribute("aria-expanded", String(id === "add"));
            add.setAttribute("aria-controls", PANEL_ID + "-add");
            add.title = "방송 추가";
            tools.append(add);
            tools.append(close);
            header.append(heading, tools);
            panel.append(header);
            const addSection = el("section", "bcmv-add-section");
            addSection.id = PANEL_ID + "-add";
            addSection.setAttribute("aria-label", "방송 추가");
            addSection.hidden = id !== "add";
            panel.append(addSection);
            if (id === "add") renderAddArea(addSection);
            const option = el("div", "bcmv-layout-option");
            const description = el("div");
            const help = el("p", "", "창 위치·크기 자유 조절(해제 시 분할 배치 복귀).");
            help.id = PANEL_ID + "-free-help";
            description.append(el("strong", "", "자유 배치"), help);
            const toggle = button("", "free-layout");
            toggle.className = "bcmv-layout-toggle";
            toggle.setAttribute("role", "switch");
            toggle.setAttribute("aria-label", "자유 배치");
            toggle.setAttribute("aria-describedby", help.id);
            option.append(description, toggle);
            const actions = el("div", "bcmv-actions");
            const equalize = button("보조 방송 정렬", "equalize-layout");
            equalize.prepend(panelIcon("align"));
            syncLayoutActions(toggle, equalize);
            const reset = button("기본 배치", "reset-layout");
            reset.prepend(panelIcon("layout"));
            actions.append(reset, equalize);
            const list = el("ul", "bcmv-streams");
            list.setAttribute("aria-label", "방송 배치 목록");
            for (const entry of state.channels) {
                const row = el("li", "bcmv-stream");
                row.dataset.channel = entry.id;
                if (entry.id === routeId) row.dataset.main = "1";
                const move = button("", "move-stream", entry.id);
                move.className = "bcmv-stream-move";
                move.title = "드래그로 위치 변경 · Space로 선택, ↑↓로 대상 이동, Enter로 적용";
                move.setAttribute("aria-pressed", "false");
                move.disabled = state.channels.length < 2;
                const grip = el("span", "bcmv-stream-grip");
                grip.setAttribute("aria-hidden", "true");
                move.append(
                    grip,
                    el("span", "bcmv-stream-role"),
                    el("span", "bcmv-stream-name", players.get(entry.id)?.name || entry.id.slice(0, 8))
                );
                row.append(move);
                list.append(row);
                if (state.channels.length > 1) {
                    const audio = el("div", "bcmv-stream-audio");
                    const solo = button("이 방송만 듣기", "solo-audio", entry.id);
                    const hint = el("span", "bcmv-solo-hint", "영상 연결 대기");
                    hint.id = `${PANEL_ID}-solo-${entry.id}`;
                    solo.disabled = true;
                    solo.setAttribute("aria-label", `${entry.id.slice(0, 8)} 이 방송만 듣기`);
                    solo.setAttribute("aria-pressed", "false");
                    solo.setAttribute("aria-describedby", hint.id);
                    audio.append(solo, hint);
                    row.append(audio);
                }
                if (entry.id === routeId) {
                    row.append(el("p", "bcmv-quality-main", "화질은 메인 플레이어에서 조절."));
                    continue;
                }
                const qualityLabel = el("label", "bcmv-quality"),
                    quality = el("select");
                quality.setAttribute("aria-label", `${players.get(entry.id)?.name || entry.id} 화질`);
                quality.addEventListener("change", (event) => {
                    if (!event.isTrusted || !panel?.contains(quality)) return;
                    const player = players.get(entry.id);
                    if (player) players.setQuality(player, Number(quality.value));
                });
                const qualityControl = el("span", "bcmv-quality-control");
                qualityControl.append(quality);
                qualityLabel.append(el("span", "bcmv-quality-caption", "화질"), qualityControl);
                const qualityStatus = el("span", "bcmv-quality-status");
                qualityStatus.setAttribute("role", "status");
                qualityLabel.append(qualityStatus);
                row.append(qualityLabel);
                const timing = el("span", "bcmv-stream-timing"),
                    latency = el("span");
                latency.setAttribute("data-bcmv-latency", "");
                latency.title = "플레이어 라이브 기준 현재 추정 지연";
                const delay = el("span");
                delay.setAttribute("data-bcmv-delay", "");
                timing.append(latency, delay);
                const status = el("p");
                status.setAttribute("data-bcmv-status", "");
                const remove = button("", "remove", entry.id);
                remove.append(panelIcon("remove"));
                remove.title = "방송 제거";
                const sync = el("div", "bcmv-stream-sync"),
                    detail = el("div", "bcmv-stream-detail");
                sync.setAttribute("role", "group");
                sync.append(delayButton(-1, entry.id), delayButton(1, entry.id));
                detail.append(sync, status);
                row.append(timing, remove, detail);
            }
            panel.append(el("h4", "bcmv-section-title", "방송 목록"), list);
            syncPanelOrder();
            if (state.channels.length === 1) panel.append(el("p", "bcmv-notice", "추가한 서브 방송 없음."));
            const moveStatus = el("p", "bcmv-move-status");
            moveStatus.setAttribute("data-bcmv-move-status", "");
            moveStatus.setAttribute("role", "status");
            panel.append(moveStatus);
            panel.append(el("h4", "bcmv-section-title", "화면 배치"), option, actions);
            if (!globalThis.chrome?.extension?.inIncognitoContext) panel.append(presetSection());
            for (const player of players.values()) updatePlayer(player);
            const status = el("p", "bcmv-notice", message);
            status.setAttribute("data-bcmv-notice", "");
            status.setAttribute("role", "status");
            (id === "add" ? addSection : panel).append(status);
            if (id === "add" && addTab === "following") {
                if (followingChannels) filterFollowing();
                else void loadFollowing();
            }
            positionPanel();
            syncLayer();
            window.addEventListener("resize", positionPanel);
            window.addEventListener("scroll", onPanelScroll, true);
            window.addEventListener("pointerdown", onPanelOutside, true);
            if (focus)
                (panel.querySelector(`[data-bcmv-add-pane="${addTab}"] input`) || add).focus({ preventScroll: true });
            if (panelFocusId) {
                focusPanelStream(panelFocusId);
                panelFocusId = null;
            } else if (previousControl?.action === "solo-audio") {
                const replacement = list.querySelector(
                    `[data-action="solo-audio"][data-channel="${previousControl.channel}"]:not(:disabled)`
                );
                (replacement || add).focus({ preventScroll: true });
            }
        }
        function updateSoloButton(row, player, name) {
            const solo = row.querySelector('[data-action="solo-audio"]');
            if (!solo) return;
            const selected = players.soloId === player.id;
            const reason = players.soloUnavailable(player);
            const disabled = Boolean(reason);
            if (disabled && document.activeElement === solo) focusPanelStream(player.id);
            const description = reason || (selected ? "다시 눌러 해제" : players.soloId ? "이 방송으로 전환" : "");
            const label = `${name} 이 방송만 듣기`;
            const title = description || "다른 방송을 잠시 음소거";
            if (solo.disabled !== disabled) solo.disabled = disabled;
            if (solo.getAttribute("aria-pressed") !== String(selected))
                solo.setAttribute("aria-pressed", String(selected));
            if (solo.getAttribute("aria-label") !== label) solo.setAttribute("aria-label", label);
            if (solo.title !== title) solo.title = title;
            text(row.querySelector(".bcmv-solo-hint"), description);
        }
        function updatePlayer(player) {
            const row = panelId && panel?.querySelector(`.bcmv-stream[data-channel="${player.id}"]`);
            if (!row) return;
            const name = player.name || player.id.slice(0, 8);
            text(row.querySelector(".bcmv-stream-name"), name);
            row.querySelector(".bcmv-stream-name").title = name;
            row.querySelector(".bcmv-stream-move").setAttribute(
                "aria-label",
                `${player.main ? "메인" : "서브"} ${name} 위치 변경`
            );
            row.querySelector('[data-action="remove"]')?.setAttribute("aria-label", `${name} 제거`);
            updateSoloButton(row, player, name);
            if (player.main) return;
            const quality = row.querySelector(".bcmv-quality select");
            const heights = [...players.qualityLevels(player).keys()].sort((a, b) => b - a);
            const signature = heights.join(",");
            if (quality.dataset.levels !== signature) {
                quality.dataset.levels = signature;
                quality.replaceChildren(
                    ...[0, ...heights].map((height) => {
                        const option = el("option", "", height ? `${height}p` : "자동");
                        option.value = String(height);
                        return option;
                    })
                );
            }
            quality.value = String(heights.includes(player.quality) ? player.quality : 0);
            quality.disabled = !player.qualityLoaded || !heights.length;
            text(
                row.querySelector(".bcmv-quality-status"),
                player.qualityError ||
                    (player.qualitySaving
                        ? "저장 중"
                        : !player.qualityLoaded
                          ? "설정 읽기 대기"
                          : !heights.length
                            ? "화질 정보 대기"
                            : player.quality && !heights.includes(player.quality)
                              ? `저장된 ${player.quality}p 미제공 · 자동 재생`
                              : "")
            );
            row.querySelector(".bcmv-stream-sync").setAttribute("aria-label", `${name} 싱크 조절`);
            for (const control of row.querySelectorAll("[data-delta]")) control.disabled = !player.loaded;
            const delay = row.querySelector("[data-bcmv-delay]");
            const timing = !player.error && players.measureTiming(player);
            text(
                row.querySelector("[data-bcmv-latency]"),
                timing ? `현재 ${timing.latency.toFixed(1)}s` : "현재 측정 대기"
            );
            text(
                delay,
                player.loaded
                    ? `저장 ${player.savedDelay.toFixed(1)}s${player.savedBasis === "legacy" ? " · 이전 기준" : ""}${player.saving ? " · 저장 중" : ""}`
                    : player.saveError
                      ? "저장값 확인 불가"
                      : "저장값 불러오는 중"
            );
            const status = row.querySelector("[data-bcmv-status]"),
                statusText = player.saveError || player.error || STATES[player.status];
            text(status, statusText);
            status.title = statusText;
            delay.title = timing
                ? `현재 추정 지연 ${timing.latency.toFixed(1)}초`
                : "지연 측정 대기 · 라이브 시간 정보 확인 중";
        }
        function containButtonSpace(event) {
            if (event.key === " " && event.target.closest("button")) event.stopPropagation();
        }
        function onKey(event) {
            containButtonSpace(event);
            const move = event.target.closest(".bcmv-stream-move");
            if (move && panel?.contains(move) && (event.key === " " || event.key === "Enter")) {
                event.preventDefault();
                event.stopPropagation();
                if (!move.disabled) startPanelDrag(move.closest(".bcmv-stream"), event, true);
                return;
            }
            if (event.key === "Escape" && panelId) {
                event.preventDefault();
                event.stopPropagation();
                if (!cancelLayout()) {
                    if (panelId === "add") renderPanel("settings", true);
                    else closePanel();
                }
                return;
            }
        }

        function onClick(event) {
            if (suppressPanelClick && event.detail !== 0) {
                suppressPanelClick = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            onAction(event);
        }
        function mount() {
            if (panel?.isConnected) return;
            release();
            panel = el("div", "bcmv-panel");
            panel.id = PANEL_ID;
            panel.hidden = true;
            panel.setAttribute("role", "dialog");
            panel.setAttribute("aria-labelledby", PANEL_ID + "-title");
            panel.addEventListener("click", onClick, true);
            panel.addEventListener("submit", onSubmit);
            panel.addEventListener("input", onSearchInput);
            panel.addEventListener("keydown", onKey);
            panel.addEventListener("keyup", containButtonSpace);
            panel.addEventListener("pointerdown", onPanelPointerDown, true);
            document.body.append(panel);
        }
        function setContext(context) {
            if (routeId !== context.routeId) {
                endPanelDrag();
                cancelSearch();
                followingChannels = null;
            }
            ({ host, routeId, chatButton, chatHeader, launcher } = context);
            positionPanel();
        }
        function release() {
            cancelSearch();
            followingChannels = null;
            stopPanelTracking();
            panel?.removeEventListener("click", onClick, true);
            panel?.removeEventListener("submit", onSubmit);
            panel?.removeEventListener("input", onSearchInput);
            panel?.removeEventListener("keydown", onKey);
            panel?.removeEventListener("keyup", containButtonSpace);
            panel?.removeEventListener("pointerdown", onPanelPointerDown, true);
            if (panel?.hasAttribute("popover")) panel.hidePopover();
            panel?.remove();
            panel = null;
            host = chatButton = chatHeader = launcher = null;
        }
        function clear() {
            forgetRemovedAudio();
            release();
            generation += 1;
            panelId = panelNavigation = panelFocusId = null;
        }
        function prepareNavigation(to, focusId) {
            panelNavigation = { from: routeId, to, generation, focusId };
        }
        function routeNavigation(next) {
            return panelId &&
                panelNavigation?.from === routeId &&
                panelNavigation.to === next &&
                panelNavigation.generation === generation
                ? panelNavigation
                : null;
        }
        function restoreNavigation(navigation) {
            if (!navigation) return;
            panelId = navigation.from;
            panelFocusId = navigation.focusId;
        }
        function cancelPointer() {
            if (!panelDrag) return false;
            endPanelDrag();
            return true;
        }
        return {
            rememberRemovedAudio,
            forgetRemovedAudio,
            addedChannel(id) {
                if (removedAudio?.id === id) forgetRemovedAudio();
            },
            restoreAudio(control) {
                if (!removedAudio || control !== removedAudioButton || panelId !== "add" || !panel?.contains(control))
                    return;
                if (Date.now() >= removedAudio.expires || model.channelFromUrl(location.href) !== routeId) {
                    forgetRemovedAudio();
                    return;
                }
                onAdd(`https://chzzk.naver.com/live/${removedAudio.id}`, null, removedAudio);
            },
            presetAction(control) {
                presetActions.get(control)?.();
            },
            addSearchResult(id) {
                const result = searchResults.get(id);
                if (
                    panelId !== "add" ||
                    !result ||
                    !panel?.contains(result.row) ||
                    result.live !== true ||
                    result.row.disabled
                )
                    return;
                onAdd(`https://chzzk.naver.com/live/${id}`);
            },
            mount,
            setContext,
            release,
            clear,
            show: renderPanel,
            close: closePanel,
            position: positionPanel,
            syncOrder: syncPanelOrder,
            syncLayer,
            updatePlayer,
            cancelPointer,
            prepareNavigation,
            routeNavigation,
            restoreNavigation,
            cancelNavigation() {
                panelNavigation = null;
            },
            get id() {
                return panelId;
            },
            contains: (node) => Boolean(panel?.contains(node)),
            notice(value) {
                message = value;
                text(panel?.querySelector("[data-bcmv-notice]"), value);
            },
            focusAction(action) {
                panel?.querySelector('[data-action="' + action + '"]')?.focus({ preventScroll: true });
            },
            afterRemove(id) {
                if (panelId === id) panelId = state.channels[1]?.id || "settings";
            },
            focusAfterRemove() {
                (
                    panel?.querySelector('[data-action="remove"]') ||
                    panel?.querySelector('[data-action="close-panel"]')
                )?.focus({ preventScroll: true });
            },
        };
    }
    root.multiviewSettingsPanel = { create };
})();
