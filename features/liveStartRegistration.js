/* Header channel search and device-local live notification registration. Isolated world. */
(() => {
    const ID = "cheese-spanner-live-start-registration";
    const CHAT_ENTRY_ID = "cheese-spanner-chat-multiview";
    const PANEL_ID = ID + "-panel";
    const STYLE_ID = ID + "-style";
    const ENTRY_LABEL = "방송 알림";
    // Non-bell broadcast signal icon so it stays visually distinct from Chzzk's native notification bell.
    const ENTRY_ICON =
        '<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">' +
        '<circle cx="12" cy="12" r="2.1" fill="currentColor" stroke="none"/>' +
        '<path d="M8.3 8.3a5.2 5.2 0 0 0 0 7.4"/>' +
        '<path d="M15.7 8.3a5.2 5.2 0 0 1 0 7.4"/>' +
        '<path d="M5.4 5.4a9.3 9.3 0 0 0 0 13.2"/>' +
        '<path d="M18.6 5.4a9.3 9.3 0 0 1 0 13.2"/>' +
        "</svg>";
    const { CHANNELS_KEY, FAST_WAIT_KEY, MAX_CHANNELS, supportsFastWait, normalizeChannels, parseChannelId } =
        globalThis.CheeseSpannerLiveStart;
    const {
        bindFeatureOptions,
        createMutationObserverSync,
        fetchJson,
        fetchChzzkFollowingChannels,
        injectStyleOnce,
        normalizeChzzkImageUrl,
        onReady,
        runtimeSendMessage,
        startPageChangeDetection,
        startStorageChangeListener,
        storageGet,
    } = CheeseSpanner.utils;
    const part = (name) => '[class^="_' + name + '_"], [class*=" _' + name + '_"]';
    const WATCH = "#" + ID + ", " + part("container") + ", " + part("section");
    let running = false,
        active = false,
        ready = false;
    let options = {},
        channels = [],
        loadError = "";
    let loadVersion = 0,
        lifecycle = 0,
        frame = 0;
    let entry = null,
        panel = null,
        observer = null,
        removeOptions = null,
        removeRoute = null,
        removeStorageListener = null;
    const pending = new Set();
    const FAST_WAIT_LABEL = "5초 주기 대기";
    let fastWait = null;
    let waitVersion = 0;
    const profileCache = new Map();
    const ACTIONS = [
        {
            key: "notify",
            label: "데스크톱 알림",
            kind: "set-notify",
            option: "liveStartNotificationsEnabled",
            icon:
                '<svg class="bcls-fill" aria-hidden="true" focusable="false" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
                '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/>' +
                '<path d="M13.73 21a2 2 0 0 1-3.46 0"/>' +
                "</svg>",
        },
        {
            key: "autoOpen",
            label: "자동 탭 열기",
            kind: "set-auto-open",
            option: "liveStartAutoOpenEnabled",
            icon:
                '<svg aria-hidden="true" focusable="false" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
                '<path d="M11 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-6M15 3h6v6M21 3l-7 7"/>' +
                '<path d="M8 10v8l6-4Z" fill="currentColor" stroke="none"/>' +
                "</svg>",
        },
    ];

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text) node.textContent = text;
        return node;
    }
    function button(text, label = text) {
        const node = el("button", "", text);
        node.type = "button";
        node.setAttribute("aria-label", label);
        return node;
    }
    function findControl() {
        const header = document.getElementById("header");
        if (!header) return null;
        // 2026-09-19: the right toolbar is a section directly inside the header's container.
        const matches = [];
        for (const container of header.children) {
            if (!container.matches(part("container"))) continue;
            for (const section of container.children) if (section.matches(part("section"))) matches.push(section);
        }
        return matches.length === 1 ? matches[0] : null;
    }
    function cancelSearch(target) {
        target.controller?.abort();
        target.controller = null;
        target.searching = false;
    }
    function closePanel(restoreFocus = false) {
        if (!panel) return;
        cancelSearch(panel);
        cancelProfiles(panel);
        panel.channelController?.abort();
        panel.node.remove();
        panel = null;
        entry?.button.setAttribute("aria-expanded", "false");
        window.removeEventListener("resize", positionPanel);
        window.removeEventListener("scroll", positionPanel, true);
        if (restoreFocus && entry?.button.isConnected) entry.button.focus();
    }
    function positionPanel() {
        if (!panel || !entry?.node.isConnected) return;
        const rect = entry.button.getBoundingClientRect();
        const width = Math.min(360, Math.max(0, window.innerWidth - 24));
        const top = Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - 100));
        panel.node.style.width = width + "px";
        panel.node.style.left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12)) + "px";
        panel.node.style.top = top + "px";
        panel.node.style.maxHeight = Math.max(0, window.innerHeight - top - 12) + "px";
    }
    function showMessage(target, text) {
        if (panel === target) target.message.textContent = text;
    }
    function register(target, channel, action) {
        if (!active || panel !== target || !ready || pending.has(channel.channelId)) return;
        const id = channel.channelId;
        if (target.path !== location.pathname) return;
        const removing = action.kind === "remove";
        if (!removing && channels.length >= MAX_CHANNELS && !channels.some((item) => item.channelId === id)) {
            showMessage(target, `최대 ${MAX_CHANNELS}개 채널까지 등록할 수 있어요.`);
            return;
        }
        if (removing && !channels.some((item) => item.channelId === id)) return;
        const enabled = !removing && !channels.some((item) => item.channelId === id && item[action.key]);
        const version = loadVersion,
            cycle = lifecycle;
        pending.add(id);
        showMessage(target, "");
        render();
        const finish = (response, error) => {
            if (!active || cycle !== lifecycle) return;
            pending.delete(id);
            if (error || !response?.ok || !Array.isArray(response.channels)) {
                showMessage(target, response?.error || "채널 설정 저장 실패. 다시 시도 필요.");
            } else {
                if (version === loadVersion) channels = normalizeChannels(response.channels);
                const saved = channels.some((item) => item.channelId === id && (removing || item[action.key]));
                showMessage(
                    target,
                    saved !== enabled
                        ? "현재 저장된 채널 설정 반영됨."
                        : removing
                          ? "채널 등록 해제됨."
                          : action.label + (enabled ? " 등록 완료" : " 등록 해제")
                );
            }
            render();
        };
        try {
            chrome.runtime.sendMessage(
                {
                    type: "cheese-spanner:live-start:channels",
                    kind: action.kind,
                    channel: { channelId: id, ...(!removing ? { [action.key]: enabled } : {}) },
                },
                (response) => {
                    const error = chrome.runtime.lastError;
                    finish(response, error);
                }
            );
        } catch (error) {
            finish(null, error);
        }
    }
    function syncAvatar(row, imageUrl) {
        if (row.imageUrl === imageUrl) return;
        row.imageUrl = imageUrl;
        row.avatar.replaceChildren();
        if (imageUrl) {
            const image = el("img");
            image.alt = "";
            image.width = image.height = 32;
            image.loading = "lazy";
            image.decoding = "async";
            image.referrerPolicy = "no-referrer";
            image.src = imageUrl;
            image.addEventListener("error", () => image.remove(), { once: true });
            row.avatar.append(image);
        }
    }
    function canUseFastWait(channel) {
        return Boolean(supportsFastWait && channel?.autoOpen && options.liveStartAutoOpenEnabled);
    }
    async function toggleFastWait(target, id) {
        if (!active || panel !== target || target.path !== location.pathname || !ready || pending.has(id)) return;
        const stop = fastWait?.channelId === id;
        const saved = channels.find((item) => item.channelId === id);
        if (!canUseFastWait(saved) || (!stop && fastWait)) return;
        const cycle = lifecycle;
        pending.add(id);
        render();
        try {
            const result = await runtimeSendMessage({
                type: "cheese-spanner:live-start:channels",
                kind: stop ? "stop-wait" : "start-wait",
                channel: { channelId: id },
            });
            showMessage(target, result?.ok ? "" : result?.error || "빠른 대기 설정 실패.");
        } catch (_) {
            showMessage(target, "빠른 대기 설정 실패. 다시 시도해 주세요.");
        } finally {
            if (cycle === lifecycle) {
                pending.delete(id);
                render();
            }
        }
    }
    function cacheProfile(id, imageUrl) {
        profileCache.delete(id);
        profileCache.set(id, imageUrl);
        while (profileCache.size > MAX_CHANNELS) profileCache.delete(profileCache.keys().next().value);
    }
    function cancelProfiles(target) {
        target.profileController?.abort();
        target.profileController = null;
        target.profileLoading = false;
        target.profileAttempts.clear();
    }
    async function loadMissingProfiles(target) {
        if (target.profileLoading) return;
        const missing = channels.filter(
            (item) =>
                !item.channelImageUrl &&
                !profileCache.has(item.channelId) &&
                !target.profileAttempts.has(item.channelId)
        );
        if (!missing.length) return;
        target.profileLoading = true;
        const controller = new AbortController();
        target.profileController = controller;
        const current = () =>
            active && panel === target && target.profileController === controller && !controller.signal.aborted;
        let index = 0;
        const next = async () => {
            while (current() && index < missing.length) {
                const id = missing[index++].channelId;
                if (!channels.some((item) => item.channelId === id)) continue;
                target.profileAttempts.add(id);
                try {
                    const json = await fetchJson("https://api.chzzk.naver.com/service/v1/channels/" + id, {
                        monitorFeature: "방송 알림 관리",
                        signal: controller.signal,
                        timeoutMs: 8000,
                    });
                    if (!current()) return;
                    if (json?.code !== 200 || json.content?.channelId !== id) continue;
                    if (!channels.some((item) => item.channelId === id)) continue;
                    cacheProfile(id, normalizeChzzkImageUrl(json.content.channelImageUrl));
                    render();
                } catch (_) {
                    // A profile lookup must not disable the saved notification/entry controls.
                    if (!current()) return;
                }
            }
        };
        await Promise.all([next(), next()]);
        if (current()) {
            target.profileController = null;
            target.profileLoading = false;
            render();
        }
    }
    function createRow(target, channel) {
        const node = el("li", "bcls-row"),
            avatar = el("span", "bcls-avatar");
        const info = el("span", "bcls-info"),
            name = el("span", "bcls-name");
        const detail = el("span", "bcls-detail");
        info.append(name, detail);
        const controls = el("div", "bcls-actions");
        const actions = ACTIONS.map((action) => {
            const toggle = button("");
            toggle.dataset.channelId = channel.channelId;
            toggle.dataset.action = action.key;
            toggle.innerHTML = action.icon;
            const actionTip = el("span", "bcls-tip", action.label);
            actionTip.setAttribute("aria-hidden", "true");
            toggle.append(actionTip);
            toggle.addEventListener("click", (event) => {
                if (!event.isTrusted) return;
                register(target, channel, action);
            });
            controls.append(toggle);
            return { ...action, toggle };
        });
        const remove = button("", "등록 해제");
        remove.innerHTML =
            '<svg aria-hidden="true" focusable="false" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10M6 2.5h4M4 4.5l.5 9h7l.5-9M6.5 7v4M9.5 7v4"/></svg>';
        const removeTip = el("span", "bcls-tip", "등록 해제");
        removeTip.setAttribute("aria-hidden", "true");
        remove.append(removeTip);
        remove.className = "bcls-remove";
        remove.dataset.channelId = channel.channelId;
        remove.dataset.action = "remove";
        remove.addEventListener("click", (event) => {
            if (!event.isTrusted) return;
            register(target, channel, { kind: "remove" });
        });
        const wait = button("", FAST_WAIT_LABEL);
        wait.className = "bcls-fast";
        wait.dataset.action = "fastWait";
        wait.dataset.channelId = channel.channelId;
        wait.innerHTML =
            '<svg class="bcls-fill" aria-hidden="true" focusable="false" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="m14 2-10 12h7l-1 8 10-13h-7l1-7Z"/></svg>';
        const tip = el("span", "bcls-tip bcls-fast-tip", FAST_WAIT_LABEL);
        tip.setAttribute("aria-hidden", "true");
        wait.append(tip);
        wait.addEventListener("click", (event) => {
            if (event.isTrusted) void toggleFastWait(target, channel.channelId);
        });
        node.append(avatar, info, wait, controls, remove);
        return { node, name, detail, actions, remove, wait, waitTip: tip, avatar, imageUrl: "" };
    }
    function updateRow(row, channel) {
        row.name.textContent = channel.channelName || channel.channelId;
        row.detail.textContent =
            Number.isSafeInteger(channel.followerCount) && channel.followerCount >= 0
                ? "팔로워 " + channel.followerCount.toLocaleString("ko-KR") + "명"
                : "";
        row.name.title = [row.name.textContent, row.detail.textContent].filter(Boolean).join(" · ");
        row.detail.title = row.detail.textContent;
        syncAvatar(row, normalizeChzzkImageUrl(channel.channelImageUrl) || profileCache.get(channel.channelId) || "");
        const saved = channels.find((item) => item.channelId === channel.channelId);
        const waiting = fastWait?.channelId === channel.channelId;
        const eligible = canUseFastWait(saved);
        if ((!eligible && document.activeElement === row.wait) || (!saved && document.activeElement === row.remove))
            row.restoreFocus = true;
        row.wait.hidden = !eligible;
        row.wait.setAttribute("aria-pressed", String(waiting));
        row.wait.setAttribute("aria-label", `${row.name.textContent} ${FAST_WAIT_LABEL} ${waiting ? "해제" : "시작"}`);
        row.wait.setAttribute(
            "aria-disabled",
            String(!ready || pending.has(channel.channelId) || (!!fastWait && !waiting))
        );
        row.waitTip.textContent = waiting
            ? `${FAST_WAIT_LABEL} 해제`
            : fastWait
              ? "다른 채널 5초 대기 중"
              : FAST_WAIT_LABEL;
        row.remove.hidden = !saved;
        row.remove.disabled = !ready || pending.has(channel.channelId);
        row.remove.setAttribute("aria-label", (channel.channelName || channel.channelId) + " 등록 해제");
        row.remove.setAttribute("aria-busy", String(pending.has(channel.channelId)));
        for (const action of row.actions) {
            const enabled = saved?.[action.key] === true;
            action.toggle.disabled =
                !ready || pending.has(channel.channelId) || (!saved && channels.length >= MAX_CHANNELS);
            action.toggle.setAttribute("aria-pressed", String(enabled));
            action.toggle.setAttribute("aria-busy", String(pending.has(channel.channelId)));
            action.toggle.setAttribute(
                "aria-label",
                (channel.channelName || channel.channelId) + " " + action.label + (enabled ? " 끄기" : " 켜기")
            );
        }
        if (row.restoreFocus && !pending.has(channel.channelId)) {
            if ([row.remove, row.wait, document.body].includes(document.activeElement)) row.actions[0].toggle.focus();
            row.restoreFocus = false;
        }
    }
    function currentChannelId() {
        if (location.pathname.startsWith("/live/") && !/^\/live\/[a-f0-9]{32}\/?$/i.test(location.pathname)) return "";
        return parseChannelId(location.href);
    }

    async function loadCurrentChannel(target) {
        const id = currentChannelId();
        if (!id) return;
        target.currentSection.hidden = false;
        target.currentStatus.textContent = "현재 채널 확인 중…";
        const controller = new AbortController();
        target.channelController = controller;
        const current = () =>
            panel === target &&
            !controller.signal.aborted &&
            location.pathname === target.path &&
            currentChannelId() === id;
        try {
            const json = await fetchJson("https://api.chzzk.naver.com/service/v1/channels/" + id, {
                monitorFeature: "방송 알림 관리",
                signal: controller.signal,
                timeoutMs: 8000,
            });
            if (!current()) return;
            const channel = json?.content;
            if (
                json?.code !== 200 ||
                channel?.channelId !== id ||
                typeof channel.channelName !== "string" ||
                !channel.channelName.trim()
            )
                throw new Error("Invalid channel response");
            target.current = {
                channelId: id,
                channelName: channel.channelName.trim().slice(0, 100),
                channelImageUrl: normalizeChzzkImageUrl(channel.channelImageUrl),
                followerCount: channel.followerCount,
            };
            target.currentRow = createRow(target, target.current);
            target.currentList.append(target.currentRow.node);
            target.currentStatus.hidden = true;
            render();
        } catch (_) {
            if (current())
                target.currentStatus.textContent = "현재 채널을 확인하지 못했어요. 채널명으로 검색할 수 있어요.";
        } finally {
            if (target.channelController === controller) target.channelController = null;
        }
    }

    async function loadFollowing(target) {
        if (panel !== target || !target.following || target.searching) return;
        const controller = new AbortController();
        target.controller = controller;
        target.results = [];
        target.searching = true;
        target.searchError = "";
        target.limit = 32;
        render();
        const result = await fetchChzzkFollowingChannels({ signal: controller.signal }).catch(() => ({
            status: "lookup-error",
        }));
        if (!active || panel !== target || target.controller !== controller || controller.signal.aborted) return;
        if (result.status === "ok") {
            target.results = result.channels.map(({ id, name, image }) => ({
                channelId: id.toLowerCase(),
                channelName: name,
                channelImageUrl: image,
            }));
        } else {
            target.searchError =
                result.status === "login-required"
                    ? "치지직에 로그인한 뒤 새로고침해 주세요."
                    : "팔로잉 목록을 불러오지 못했어요. 새로고침해 주세요.";
        }
        target.searching = false;
        target.controller = null;
        render();
    }

    function setMode(target, following) {
        if (panel !== target || target.following === following) return;
        cancelSearch(target);
        cancelProfiles(target);
        target.following = following;
        target.input.value = "";
        target.searched = false;
        target.results = [];
        target.searchError = "";
        target.label.textContent = following ? "팔로잉 채널 이름" : "채널명 검색";
        target.input.placeholder = following ? "팔로잉 채널 찾기" : "채널명 입력";
        target.submit.type = following ? "button" : "submit";
        target.submit.textContent = following ? "새로고침" : "검색";
        target.submit.setAttribute("aria-label", target.submit.textContent);
        target.searchMode.setAttribute("aria-pressed", String(!following));
        target.followingMode.setAttribute("aria-pressed", String(following));
        showMessage(target, "");
        if (following) void loadFollowing(target);
        else render();
    }

    function syncEntryState() {
        if (!entry?.button) return;
        const waiting = Boolean(fastWait);
        entry.button.toggleAttribute("data-fast-wait", waiting);
        const label = waiting ? `${ENTRY_LABEL} · 5초 빠른 대기 중` : ENTRY_LABEL;
        if (entry.button.getAttribute("aria-label") !== label) entry.button.setAttribute("aria-label", label);
        if (entry.tip && entry.tip.textContent !== label) entry.tip.textContent = label;
    }

    function render() {
        syncEntryState();
        const target = panel;
        if (!target) return;
        const keyword = target.input.value.trim();
        const filtered = target.following
            ? target.results.filter((c) =>
                  c.channelName.toLocaleLowerCase("ko-KR").includes(keyword.toLocaleLowerCase("ko-KR"))
              )
            : keyword
              ? target.results
              : channels;
        const data = target.following ? filtered.slice(0, target.limit) : filtered;
        target.more.hidden = !target.following || data.length === filtered.length;
        if (target.currentRow) updateRow(target.currentRow, target.current);
        const registered = ready && !loadError ? `등록 채널 ${channels.length}개` : "등록 채널";
        target.heading.textContent = target.following ? "팔로잉 채널" : keyword ? "검색 결과" : registered;
        const disabled = ACTIONS.filter((action) => !options[action.option]).map((action) => action.label);
        if (disabled.length) {
            target.hint.replaceChildren(
                el("strong", "", `${disabled.join("·")} 꺼짐`),
                "설정 → 방송 알림에서 원하는 기능을 켠 뒤 ‘설정 저장’ 선택."
            );
        } else {
            target.hint.textContent = "채널별로 데스크톱 알림과 자동 탭 열기 선택. 기본 약 1분마다 확인.";
        }
        if (channels.length >= MAX_CHANNELS) target.hint.append(` 등록 한도 ${MAX_CHANNELS}개에 도달했어요.`);
        if (fastWait) {
            const channel = channels.find((item) => item.channelId === fastWait.channelId);
            const until = new Date(fastWait.expiresAt).toLocaleTimeString("ko-KR", {
                hour: "numeric",
                minute: "2-digit",
            });
            const retry = fastWait.retryAt > Date.now();
            target.hint.append(
                ` ${channel?.channelName || "선택한 채널"} 빠른 대기 중 · ${until}까지.${retry ? " 조회 실패로 잠시 쉬어요." : ""}`
            );
        }
        target.submit.disabled = target.searching || (!target.following && !keyword);
        target.list.setAttribute("aria-busy", String(target.searching));
        target.empty.textContent =
            loadError ||
            (!ready
                ? "등록 채널 불러오는 중…"
                : target.searching
                  ? target.following
                      ? "팔로잉 목록을 불러오는 중…"
                      : "검색 중…"
                  : target.following
                    ? target.searchError ||
                      (target.results.length ? "일치하는 팔로잉 채널이 없어요." : "팔로잉한 채널이 없어요.")
                    : keyword
                      ? target.searchError || (target.searched ? "검색 결과 없음." : "채널명 입력 후 검색 클릭.")
                      : "채널을 검색하거나 팔로잉에서 추가.");
        target.empty.hidden = data.length > 0 && !loadError;
        const ids = new Set(data.map((item) => item.channelId));
        for (const [id, row] of target.rows) {
            if (ids.has(id)) continue;
            if (row.node.contains(document.activeElement)) target.input.focus();
            row.node.remove();
            target.rows.delete(id);
        }
        let nextRow = target.list.firstElementChild;
        for (const channel of data) {
            let row = target.rows.get(channel.channelId);
            if (!row) {
                row = createRow(target, channel);
                target.rows.set(channel.channelId, row);
            }
            if (row.node !== nextRow) target.list.insertBefore(row.node, nextRow);
            nextRow = row.node.nextElementSibling;
            updateRow(row, channel);
        }
        if (ready && !keyword && !target.following) void loadMissingProfiles(target);
    }
    async function search(target) {
        const keyword = target.input.value.trim();
        if (panel !== target || !keyword || target.searching) return;
        cancelSearch(target);
        target.results = [];
        target.searched = false;
        target.searchError = "";
        target.searching = true;
        const controller = new AbortController();
        target.controller = controller;
        showMessage(target, "");
        render();
        const current = () =>
            active && panel === target && target.controller === controller && !controller.signal.aborted;
        try {
            const params = new URLSearchParams({ keyword, offset: "0", size: "5", withFirstChannelContent: "false" });
            const response = await fetchJson("https://api.chzzk.naver.com/service/v1/search/channels?" + params, {
                monitorFeature: "방송 알림 관리",
                signal: controller.signal,
                timeoutMs: 8000,
            });
            if (!current()) return;
            if (response?.code !== 200 || !Array.isArray(response.content?.data))
                throw new Error("Invalid channel search response");
            const seen = new Set();
            target.results = response.content.data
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
                });
            target.searched = true;
            for (const channel of target.results)
                cacheProfile(channel.channelId, normalizeChzzkImageUrl(channel.channelImageUrl));
        } catch (_) {
            if (!current()) return;
            target.searchError = "채널 검색 실패. 잠시 후 재시도 필요.";
        } finally {
            if (current()) {
                target.controller = null;
                target.searching = false;
                render();
            }
        }
    }
    function openPanel() {
        if (!active || !entry?.node.isConnected) return;
        if (panel) {
            closePanel();
            return;
        }
        const node = el("section");
        node.id = PANEL_ID;
        node.setAttribute("role", "dialog");
        node.setAttribute("aria-labelledby", PANEL_ID + "-title");
        const top = el("div", "bcls-top"),
            title = el("h2", "", "방송 알림");
        title.id = PANEL_ID + "-title";
        const close = button("", "방송 알림 닫기");
        close.innerHTML = CheeseSpanner.utils.panelCloseIcon;
        close.addEventListener("click", () => closePanel(true));
        top.append(title, close);
        const hint = el("p", "bcls-hint bcls-settings"),
            form = el("form", "bcls-search");
        const label = el("label", "", "채널명 검색"),
            input = el("input");
        input.id = PANEL_ID + "-input";
        label.htmlFor = input.id;
        input.type = "search";
        input.placeholder = "채널명 입력";
        input.autocomplete = "off";
        input.maxLength = 100;
        const submit = button("검색");
        submit.type = "submit";
        form.append(label, input, submit);
        const heading = el("h3"),
            empty = el("p", "bcls-hint"),
            list = el("ul", "bcls-list");
        empty.setAttribute("role", "status");
        list.setAttribute("aria-label", "방송 알림 채널");
        const currentSection = el("section"),
            currentStatus = el("p", "bcls-hint"),
            currentList = el("ul", "bcls-list");
        currentSection.hidden = true;
        currentSection.setAttribute("aria-label", "현재 채널");
        currentStatus.setAttribute("role", "status");
        currentSection.append(el("h3", "", "현재 채널"), currentStatus, currentList);
        const modes = el("div", "bcls-modes"),
            searchMode = button("채널 검색"),
            followingMode = button("팔로잉"),
            more = button("더 보기");
        modes.setAttribute("role", "group");
        modes.setAttribute("aria-label", "채널 찾기");
        searchMode.setAttribute("aria-pressed", "true");
        followingMode.setAttribute("aria-pressed", "false");
        modes.append(searchMode, followingMode);
        const message = el("p", "bcls-message");
        message.setAttribute("role", "status");
        node.append(top, currentSection, modes, form, heading, empty, list, more, hint, message);
        const target = {
            node,
            hint,
            input,
            submit,
            heading,
            empty,
            list,
            message,
            path: location.pathname,
            currentSection,
            currentStatus,
            currentList,
            current: null,
            currentRow: null,
            channelController: null,
            following: false,
            limit: 32,
            searchMode,
            followingMode,
            label,
            more,
            rows: new Map(),
            results: [],
            searching: false,
            searched: false,
            searchError: "",
            controller: null,
            profileController: null,
            profileLoading: false,
            profileAttempts: new Set(),
        };
        panel = target;
        searchMode.addEventListener("click", (event) => {
            if (event.isTrusted) setMode(target, false);
        });
        followingMode.addEventListener("click", (event) => {
            if (event.isTrusted) setMode(target, true);
        });
        more.addEventListener("click", (event) => {
            const hadFocus = document.activeElement === more;
            const previousCount = list.childElementCount;
            target.limit += 32;
            render();
            if (hadFocus && (more.hidden || event.detail === 0)) {
                const firstAdded = list.children[previousCount];
                if (firstAdded) firstAdded.tabIndex = -1;
                (firstAdded || input).focus();
            }
        });
        input.addEventListener("input", () => {
            if (target.following) {
                target.limit = 32;
                render();
                return;
            }
            cancelSearch(target);
            cancelProfiles(target);
            target.results = [];
            target.searched = false;
            target.searchError = "";
            showMessage(target, "");
            render();
        });
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            if (!target.following) void search(target);
        });
        submit.addEventListener("click", (event) => {
            if (!target.following) return;
            if (event.isTrusted) void loadFollowing(target);
        });
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && event.isComposing) event.preventDefault();
        });
        const stopSpaceShortcut = (event) => {
            if (event.code === "Space" || event.key === " ") event.stopPropagation();
        };
        node.addEventListener("keydown", stopSpaceShortcut);
        node.addEventListener("keyup", stopSpaceShortcut);
        document.body.append(node);
        entry.button.setAttribute("aria-expanded", "true");
        render();
        positionPanel();
        window.addEventListener("resize", positionPanel);
        window.addEventListener("scroll", positionPanel, true);
        input.focus();
        void loadCurrentChannel(target);
    }
    function removeEntry() {
        closePanel();
        entry?.node.remove();
        entry = null;
    }
    function sync() {
        frame = 0;
        if (!active) return;
        const control = findControl();
        if (!control) {
            removeEntry();
            return;
        }
        if (entry?.control !== control) {
            removeEntry();
            const node = el("span"),
                trigger = button("", ENTRY_LABEL),
                tip = el("span", "bcls-entry-tip", ENTRY_LABEL);
            tip.setAttribute("aria-hidden", "true");
            node.id = ID;
            trigger.innerHTML = ENTRY_ICON;
            trigger.append(tip);
            trigger.setAttribute("aria-haspopup", "dialog");
            trigger.setAttribute("aria-expanded", "false");
            trigger.setAttribute("aria-controls", PANEL_ID);
            trigger.addEventListener("click", openPanel);
            node.append(trigger);
            entry = { node, button: trigger, tip, control };
        }
        syncEntryState();
        if (entry.node.parentElement !== control) {
            closePanel();
            control.prepend(entry.node);
        }
    }
    function schedule() {
        if (active && !frame) frame = requestAnimationFrame(sync);
    }
    function shouldSchedule(mutations) {
        return mutations.some((mutation) => {
            if (entry?.node.contains(mutation.target)) return false;
            if (mutation.type === "attributes") return mutation.target.matches(WATCH);
            return [...mutation.addedNodes, ...mutation.removedNodes].some(
                (node) =>
                    node instanceof Element &&
                    !(node === entry?.node && Array.from(mutation.addedNodes).includes(node)) &&
                    (node.matches(WATCH) || node.querySelector(WATCH))
            );
        });
    }
    function onRoute() {
        closePanel();
        schedule();
    }
    function dismiss(event) {
        if (!panel) return;
        if (event.type === "keydown") {
            if (event.key === "Escape") {
                event.preventDefault();
                closePanel(true);
            }
        } else if (!panel.node.contains(event.target) && !entry?.node.contains(event.target)) closePanel();
    }
    function onStorageChange(changes, area) {
        if (area !== "local") return;
        if (Object.hasOwn(changes, FAST_WAIT_KEY)) {
            waitVersion++;
            fastWait = (supportsFastWait && changes[FAST_WAIT_KEY].newValue) || null;
            render();
        }
        if (!Object.hasOwn(changes, CHANNELS_KEY)) return;
        loadVersion++;
        channels = normalizeChannels(changes[CHANNELS_KEY].newValue);
        ready = true;
        loadError = "";
        render();
    }
    async function loadChannels() {
        const version = ++loadVersion;
        const initialWaitVersion = waitVersion;
        try {
            const data = await storageGet(chrome.storage.local, [CHANNELS_KEY, FAST_WAIT_KEY]);
            if (active && initialWaitVersion === waitVersion)
                fastWait = (supportsFastWait && data[FAST_WAIT_KEY]) || null;
            if (!active || version !== loadVersion) return;
            channels = normalizeChannels(data[CHANNELS_KEY]);
            ready = true;
        } catch (_) {
            if (!active || version !== loadVersion) return;
            loadError = "채널 설정 불러오기 실패. 페이지 새로고침 필요.";
        }
        render();
    }
    function activate() {
        if (active) return;
        active = true;
        lifecycle++;
        ready = false;
        loadError = "";
        observer = createMutationObserverSync({
            feature: "방송 알림 관리",
            target: () => document.getElementById("header"),
            options: { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "id"] },
            shouldSchedule,
            schedule,
            onObserved: schedule,
            onBodyReady: schedule,
        });
        removeStorageListener = startStorageChangeListener(onStorageChange, "local");
        document.addEventListener("pointerdown", dismiss);
        document.addEventListener("keydown", dismiss);
        document.addEventListener("focusin", dismiss);
        removeRoute = startPageChangeDetection(onRoute);
        void loadChannels();
        schedule();
    }
    function deactivate() {
        active = false;
        fastWait = null;
        waitVersion++;
        lifecycle++;
        loadVersion++;
        pending.clear();
        profileCache.clear();
        observer?.disconnectAll();
        observer = null;
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        removeRoute?.();
        removeRoute = null;
        // 확장을 새로고침한 뒤 남은 이 스크립트에는 chrome.storage가 없어요. 등록할 때 잡아 둔 해제 함수만 써요.
        removeStorageListener?.();
        removeStorageListener = null;
        document.removeEventListener("pointerdown", dismiss);
        document.removeEventListener("keydown", dismiss);
        document.removeEventListener("focusin", dismiss);
        removeEntry();
    }
    function start() {
        if (running || !globalThis.chrome?.runtime?.sendMessage) return;
        running = true;
        CheeseSpanner.utils.ensureUiTheme?.();
        injectStyleOnce(STYLE_ID, CSS);
        removeOptions = bindFeatureOptions((next) => {
            if (!running) return;
            options = next;
            if (next.liveStartButtonEnabled) activate();
            else deactivate();
            render();
        });
    }
    function stop() {
        running = false;
        removeOptions?.();
        removeOptions = null;
        deactivate();
        document.getElementById(STYLE_ID)?.remove();
    }
    // Colors, radii, the popover shadow and the bundled Pretendard face come from shared/uiTheme.js (--bct-*).
    // 2026-11-04 bundle: the in-page PiP (._type_pip_*) is fixed at z-index 20000 and covered the panel's lower rows.
    // The panel is a user-opened dialog appended to <body>, so it uses the extension's dialog layer like the other panels.
    // 2026-12-08 header measurement: native icon buttons are 40x40 (30x30 compact) with 6px radius, and between 1220px
    // and 950px min-width only ~70px remains between the centered search bar and the native logged-in toolbar.
    const CSS = `
#${ID}{display:inline-flex;align-items:center;align-self:center;flex:none;font-family:inherit;font-size:14px;font-style:normal;font-weight:400;line-height:1.4}
#${ID}:has(+ #${CHAT_ENTRY_ID}){margin-right:-6px}
#${ID}:not(:has(+ #${CHAT_ENTRY_ID})):has(+ *)::after{content:"";display:block;width:1px;height:18px;margin-left:6px;background:var(--bct-border-alpha);flex:none}
#${ID}>button{position:relative;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;padding:0;border:1px solid transparent;border-radius:var(--bct-radius-sm);background:transparent;color:var(--bct-text-cool-stronger);font:inherit;cursor:pointer}
#${ID}>button>svg{width:26px;height:26px;flex:none;pointer-events:none}
#${ID}>button:hover{background-color:var(--bct-hover);color:var(--bct-text)}
#${ID}>button:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:2px}
#${ID}>button[aria-expanded="true"]{background-color:var(--bct-brand-weak);border-color:var(--bct-brand-border);color:var(--bct-brand-text)}
#${ID}>button[data-fast-wait]::after{content:"";position:absolute;top:5px;right:5px;width:7px;height:7px;border-radius:50%;background:var(--bct-brand);box-shadow:0 0 0 2px var(--bct-bg);pointer-events:none}
#${ID} .bcls-entry-tip{position:absolute;top:calc(100% + 2px);left:50%;transform:translateX(-50%);z-index:var(--bct-z-popover);display:inline-flex;justify-content:center;align-items:center;height:27px;padding:0 9px;border-radius:var(--bct-radius-sm);background:var(--bct-surface-base);color:var(--bct-text-cool-stronger);box-shadow:var(--bct-shadow);font-family:-apple-system,BlinkMacSystemFont,"Malgun Gothic","맑은 고딕",Helvetica,Arial,sans-serif;font-size:12px;font-weight:400;line-height:17px;letter-spacing:-.3px;white-space:nowrap;pointer-events:none;opacity:0;visibility:hidden}
#${ID}>button:is(:hover,:focus-visible):not([aria-expanded="true"]) .bcls-entry-tip{opacity:1;visibility:visible}
@media(max-width:1320px){
    #${ID}:has(+ #${CHAT_ENTRY_ID}){margin-right:-8px}
    #${ID}:not(:has(+ #${CHAT_ENTRY_ID})){margin-right:-8px}
    #${ID}::after{display:none}
    #${ID}>button{width:34px;height:34px}
    #${ID}>button>svg{width:22px;height:22px}
    #${ID}>button[data-fast-wait]::after{top:3px;right:3px;width:6px;height:6px}
}
#${PANEL_ID} button{box-sizing:border-box;min-height:34px;padding:6px 12px;border:1px solid var(--bct-border-strong);border-radius:var(--bct-radius-md);background-color:var(--bct-surface-weak);color:var(--bct-text);font:inherit;font-size:14px;font-weight:600;line-height:1.4;white-space:nowrap;cursor:pointer}
#${PANEL_ID} button:not(.bcls-remove):not(:disabled):not([aria-disabled="true"]):hover{border-color:currentColor;background-image:linear-gradient(var(--bct-hover),var(--bct-hover))}
#${PANEL_ID} :is(button,input):focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:2px}
#${PANEL_ID} button[aria-pressed="true"]{color:var(--bct-text);border-color:var(--bct-brand-border);background-color:var(--bct-brand-weak)}
#${PANEL_ID}{position:fixed;z-index:var(--bct-z-dialog);box-sizing:border-box;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-gutter:stable;padding:16px;border:1px solid var(--bct-border);border-radius:var(--bct-radius-lg);box-shadow:var(--bct-shadow);background-color:var(--bct-surface);color:var(--bct-text);font-family:var(--bct-font);font-size:14px;font-style:normal;font-weight:400;line-height:1.5}
#${PANEL_ID} h2,#${PANEL_ID} h3,#${PANEL_ID} p{margin:0}
#${PANEL_ID} h2{font-size:15px;font-weight:700}
#${PANEL_ID} h3{font-size:13px;margin:16px 0 8px}
#${PANEL_ID} .bcls-top{display:flex;align-items:center;justify-content:space-between;gap:12px}
#${PANEL_ID} .bcls-top button{display:inline-grid;place-items:center;width:28px;height:28px;min-height:28px;padding:0;border:0;border-radius:var(--bct-radius-sm);background:transparent}
#${PANEL_ID} .bcls-hint,#${PANEL_ID} .bcls-message{font-size:12px;word-break:keep-all;overflow-wrap:anywhere;margin-top:10px;color:var(--bct-text-body)}
#${PANEL_ID} .bcls-settings{padding:11px 12px;margin-top:16px;border-radius:var(--bct-radius-md);background-color:var(--bct-surface-weak);line-height:1.75}
#${PANEL_ID} .bcls-settings strong{display:block;font-weight:600;font-size:13px;color:var(--bct-text)}
#${PANEL_ID} .bcls-message:empty{display:none}
#${PANEL_ID} .bcls-modes{display:flex;gap:4px;margin-top:16px;padding:3px;border-radius:var(--bct-radius-md);background:var(--bct-surface-weak)}
#${PANEL_ID} .bcls-modes button{flex:1;min-width:0;min-height:30px;padding:4px 8px;border:1px solid transparent;border-radius:var(--bct-radius-sm);background:transparent;color:var(--bct-text-muted);font-size:13px;font-weight:400}
#${PANEL_ID} .bcls-modes button[aria-pressed="true"]{border-color:var(--bct-brand-text);background-color:var(--bct-brand-weak);color:var(--bct-text);font-weight:700}
#${PANEL_ID} .bcls-search{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;margin-top:13px}
#${PANEL_ID} .bcls-search label{position:absolute;width:1px;height:1px;clip-path:inset(50%);overflow:hidden}
#${PANEL_ID} .bcls-search input::placeholder{color:var(--bct-text-muted);opacity:1}
#${PANEL_ID} .bcls-search input{box-sizing:border-box;min-width:0;width:100%;height:36px;padding:6px 8px;border:1px solid var(--bct-border-strong);border-radius:var(--bct-radius-sm);background:var(--bct-surface-weak);color:inherit;font:inherit;font-size:12px}
#${PANEL_ID} .bcls-search button{min-width:54px;min-height:30px;padding:4px 8px;border-radius:var(--bct-radius-sm);font-size:13px}
#${PANEL_ID} .bcls-search button[type="submit"]{border:0;background:var(--bct-brand);color:var(--bct-on-brand);font-weight:600}
#${PANEL_ID} .bcls-search button[type="submit"]:not(:disabled):hover{background:var(--bct-brand-hover)}
#${PANEL_ID} .bcls-list{box-sizing:content-box;list-style:none;margin:-4px;padding:4px;max-height:245px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}
/* Reserve the bolt and remove columns even when their buttons are hidden. */
#${PANEL_ID} .bcls-row{display:grid;grid-template-columns:auto minmax(0,1fr) 28px auto 26px;grid-template-areas:"avatar info wait actions remove";align-items:center;gap:5px;padding:7px 0;border-bottom:1px solid var(--bct-border-alpha-weaker);anchor-scope:--bcls-wait-button,--bcls-notify-button,--bcls-open-button,--bcls-remove-button}
#${PANEL_ID} .bcls-row:last-child{border-bottom:0}
#${PANEL_ID} .bcls-actions{grid-area:actions;display:flex;align-items:center;gap:4px}
#${PANEL_ID} .bcls-actions button,#${PANEL_ID} .bcls-fast,#${PANEL_ID} .bcls-remove{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;min-height:28px;padding:0;border:1px solid transparent;border-radius:var(--bct-radius-sm);background-color:var(--bct-surface-weak);color:var(--bct-text-muted);transition:background-color .12s ease,border-color .12s ease,color .12s ease}
/* Transforming the button would make it the containing block for the fixed tooltip. */
#${PANEL_ID} .bcls-row button>svg{transition:transform .09s ease}
#${PANEL_ID} .bcls-row button:active:not(:disabled):not([aria-disabled="true"])>svg{transform:scale(.96)}
#${PANEL_ID} :is(.bcls-actions button,.bcls-fast):not(:disabled):not([aria-disabled="true"]):hover{border-color:var(--bct-border-strong);color:var(--bct-text)}
#${PANEL_ID} .bcls-actions button[aria-pressed="true"],#${PANEL_ID} .bcls-fast[aria-pressed="true"]{color:var(--bct-brand-text);border-color:var(--bct-brand-border);background-color:var(--bct-brand-weak)}
#${PANEL_ID} .bcls-actions button[aria-pressed="true"]:not(:disabled):hover,#${PANEL_ID} .bcls-fast[aria-pressed="true"]:not([aria-disabled="true"]):hover{border-color:var(--bct-brand-text);color:var(--bct-brand-text)}
#${PANEL_ID} :is(.bcls-actions button,.bcls-fast)[aria-pressed="true"] svg.bcls-fill{fill:currentColor}
@media(prefers-reduced-motion:reduce){#${PANEL_ID} .bcls-row :is(button,button>svg){transition:none}}
#${PANEL_ID} .bcls-fast{grid-area:wait;background-color:transparent;anchor-name:--bcls-wait-button}
#${PANEL_ID} .bcls-fast[aria-disabled="true"]{color:var(--bct-text-dim);opacity:.45;cursor:default}
#${PANEL_ID} .bcls-actions button[data-action="notify"]{anchor-name:--bcls-notify-button}
#${PANEL_ID} .bcls-actions button[data-action="autoOpen"]{anchor-name:--bcls-open-button}
#${PANEL_ID} .bcls-remove{grid-area:remove;width:26px;background-color:transparent;color:var(--bct-text-dim);anchor-name:--bcls-remove-button}
#${PANEL_ID} .bcls-remove:not(:disabled):hover{color:var(--bct-danger);background-color:color-mix(in srgb,var(--bct-danger) 14%,transparent)}
#${PANEL_ID} .bcls-tip{position:absolute;z-index:1;left:50%;bottom:calc(100% + 4px);transform:translateX(-50%);visibility:hidden;pointer-events:none;padding:4px 8px;border:1px solid var(--bct-border-alpha);border-radius:var(--bct-radius-sm);background:var(--bct-surface-base);color:var(--bct-text-cool-stronger);box-shadow:var(--bct-shadow);font-size:12px;font-weight:500;line-height:1.4;white-space:nowrap}
#${PANEL_ID} .bcls-remove .bcls-tip{left:auto;right:0;transform:none}
/* Chrome 151 supports scoped anchors but not the newer anchor-visible keyword. */
@supports (anchor-scope:--bcls-wait-button){
    #${PANEL_ID} .bcls-tip{position:fixed;position-visibility:anchor-visible;inset:auto;left:anchor(center);bottom:anchor(top);transform:translate(-50%,-4px)}
    #${PANEL_ID} .bcls-fast .bcls-tip{position-anchor:--bcls-wait-button}
    #${PANEL_ID} .bcls-actions button[data-action="notify"] .bcls-tip{position-anchor:--bcls-notify-button}
    #${PANEL_ID} .bcls-actions button[data-action="autoOpen"] .bcls-tip{position-anchor:--bcls-open-button}
    #${PANEL_ID} .bcls-remove .bcls-tip{position-anchor:--bcls-remove-button;left:auto;right:anchor(right);transform:translateY(-4px)}
}
#${PANEL_ID} .bcls-row button:hover .bcls-tip,
#${PANEL_ID} .bcls-row:not(:has(button:hover)) button:focus-visible .bcls-tip{visibility:visible}
#${PANEL_ID} .bcls-avatar{grid-area:avatar;width:28px;height:28px;border-radius:50%;overflow:hidden;background-color:var(--bct-surface-weak);outline:1px solid var(--bct-border-alpha-weaker);outline-offset:-1px}
#${PANEL_ID} .bcls-avatar img{display:block;width:100%;height:100%;object-fit:cover}
#${PANEL_ID} .bcls-info{grid-area:info;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#${PANEL_ID} .bcls-name{font-size:13px;font-weight:600}
#${PANEL_ID} .bcls-detail:not(:empty){margin-inline-start:5px;font-size:11px;color:var(--bct-text-muted)}
@media(max-width:320px){
    #${PANEL_ID}{padding-inline:10px}
    #${PANEL_ID} .bcls-row{grid-template-columns:auto minmax(0,1fr) 26px auto 24px;gap:3px}
    #${PANEL_ID} .bcls-avatar{width:24px;height:24px}
    #${PANEL_ID} .bcls-actions{gap:3px}
    #${PANEL_ID} .bcls-actions button,#${PANEL_ID} .bcls-fast{width:26px;height:26px;min-height:26px}
    #${PANEL_ID} .bcls-remove{width:24px;height:26px;min-height:26px}
}
#${PANEL_ID} button:disabled{opacity:.55;cursor:default}
#${PANEL_ID} [hidden]{display:none!important}
`;
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", start);
    onReady(start);
})();
