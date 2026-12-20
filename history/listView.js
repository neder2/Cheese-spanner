/* global DISPLAY_WATCH_RANGE_MERGE_GAP_MS, formatKstDateTime, formatKstTime, getKstDateKey, isSameKstDate,
   mergeWatchRanges, pickString, listDescriptionEl, historyListEl, historySearchEl, historyScopeEl, entries,
   selectedYear, selectedMonth, selectedDateKey, pageSelectionControls, expandedEntryIds, expandedChatLimits,
   resolvingReplayEntryIds, getPageRows, getScopeLabel, beginHistoryViewRender, getEntryTitleRows, getReplayUrl,
   formatDateLabel, formatWatchRange, formatDuration, formatKstRange, getMonthDateKeys, getHistoryScopeBounds,
   appendText, getVisibleRows, syncHistoryManagementControls, updatePageSelection, setEntrySelected,
   toggleEntryExpanded, toggleEntryChats, buildEntryChatPanel, handleTitleClick, setChannelIconHost,
   requestChannelIcons, showRecordingHint, getActivityCounts, deleteSingleEntry */
/* exported renderList */

function getEntryDateLabel(entry) {
    if (selectedDateKey) return formatDateLabel(selectedDateKey);

    // '전체 기간' lists every month, so each record shows its own dates rather than the calendar's month.
    if (historyScopeEl?.value === "all") {
        const keys = Object.keys(entry.dailySeconds || {}).sort();
        const fallback = [entry.firstWatchedAt, entry.lastWatchedAt]
            .map((at) => Number(at) || 0)
            .filter((at) => at > 0)
            .map((at) => getKstDateKey(at));
        const dates = keys.length ? keys : fallback.sort();
        if (!dates.length) return "날짜 정보 없음";
        if (dates[0] === dates[dates.length - 1]) return formatDateLabel(dates[0]);
        return `${formatDateLabel(dates[0])} - ${formatDateLabel(dates[dates.length - 1])}`;
    }

    const keys = getMonthDateKeys(selectedYear, selectedMonth)(entry).sort();
    if (!keys.length) return `${selectedYear}.${String(selectedMonth).padStart(2, "0")}`;
    if (keys.length === 1) return formatDateLabel(keys[0]);
    return `${formatDateLabel(keys[0])} - ${formatDateLabel(keys[keys.length - 1])}`;
}

function formatSessionLeftText(session) {
    if (!session.leftAt) return "알 수 없음";
    const leftText = isSameKstDate(session.enteredAt, session.leftAt)
        ? formatKstTime(session.leftAt)
        : formatKstDateTime(session.leftAt);
    return session.closed ? leftText : `${leftText} 기준`;
}

function appendSessionCell(parent, label, value) {
    const cell = document.createElement("span");
    cell.className = "history-session-cell";

    const labelEl = document.createElement("span");
    labelEl.textContent = label;

    const valueEl = document.createElement("strong");
    valueEl.textContent = value;

    cell.append(labelEl, valueEl);
    parent.appendChild(cell);
}

function formatTitleSeenRange(row) {
    const first = Number(row.firstSeenAt) || 0;
    const last = Number(row.lastSeenAt) || 0;
    if (first > 0 && last > 0 && Math.abs(last - first) >= 60000) {
        return formatKstRange(Math.min(first, last), Math.max(first, last));
    }
    if (first > 0) return formatKstDateTime(first);
    if (last > 0) return formatKstDateTime(last);
    return "기록 시각 없음";
}

function getTitleHistorySummary(entry) {
    const rows = getEntryTitleRows(entry);
    if (rows.length <= 1) return "";

    const preview = rows
        .slice(0, 2)
        .map((row) => row.title)
        .join(" / ");
    const suffix = rows.length > 2 ? ` 외 ${rows.length - 2}개` : "";
    return `방송 제목 ${rows.length}개 기록됨: ${preview}${suffix}`;
}

function buildTitleHistoryList(entry) {
    const rows = getEntryTitleRows(entry);
    if (rows.length <= 1) return null;

    const list = document.createElement("div");
    list.className = "history-title-list";

    const heading = document.createElement("strong");
    heading.className = "history-title-list-heading";
    heading.textContent = "방송 제목 이력";
    list.appendChild(heading);

    for (const row of rows) {
        const item = document.createElement("div");
        item.className = "history-title-row";

        const time = document.createElement("span");
        time.textContent = formatTitleSeenRange(row);

        const title = document.createElement("strong");
        title.textContent = row.title;

        item.append(time, title);
        list.appendChild(item);
    }

    return list;
}

function hasStoredWatchRanges(session) {
    return mergeWatchRanges(session?.watchedRanges).length > 0;
}

function buildSessionWatchRangeList({ session, scopeRanges }) {
    const exactRanges = mergeWatchRanges(scopeRanges);
    const ranges = mergeWatchRanges(exactRanges, DISPLAY_WATCH_RANGE_MERGE_GAP_MS);
    if (!ranges.length) return null;

    const wrap = document.createElement("div");
    wrap.className = "history-watch-range-list";

    const heading = document.createElement("span");
    heading.className = "history-watch-range-heading";
    heading.textContent = hasStoredWatchRanges(session) ? "시청 시간대" : "추정 시청 시간대";

    const values = document.createElement("span");
    values.className = "history-watch-range-values";

    const rangeTexts = ranges.map(formatWatchRange).filter(Boolean);
    const visible = rangeTexts.slice(0, 4);
    if (rangeTexts.length > visible.length) {
        visible.push(`외 ${rangeTexts.length - visible.length}개`);
    }
    values.textContent = visible.join(" · ");
    values.title = rangeTexts.join("\n");

    wrap.append(heading, values);
    return wrap;
}

function buildSessionList(row) {
    const list = document.createElement("div");
    list.className = "history-session-list";

    for (const scoped of row.sessionsForScope) {
        const { session, scopeSeconds } = scoped;
        const item = document.createElement("div");
        item.className = "history-session-item";
        if (session.legacy) item.dataset.legacy = "1";

        // The row heading already shows the broadcast title; repeat it only when this visit differed.
        const titleText = pickString(session.title);
        if (titleText && titleText !== row.entry?.title) appendSessionCell(item, "방송 제목", titleText);
        appendSessionCell(item, session.legacy ? "이전 기록" : "입장", formatKstDateTime(session.enteredAt));
        appendSessionCell(item, "퇴장", session.legacy ? "세부 시간 없음" : formatSessionLeftText(session));
        appendSessionCell(item, "시청", formatDuration(scopeSeconds));

        const rangeList = buildSessionWatchRangeList(scoped);
        if (rangeList) item.appendChild(rangeList);

        list.appendChild(item);
    }

    return list;
}

function buildHistoryEmptyState() {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    const headline = document.createElement("p");
    headline.textContent = entries.length ? "조건에 맞는 시청 기록 없음" : "아직 시청 기록 없음";
    const hint = document.createElement("p");
    hint.className = "history-empty-hint";
    empty.append(headline, hint);
    if (entries.length) {
        hint.textContent = "다른 검색어·기간·날짜로 다시 확인";
    } else {
        empty.classList.add("history-first-visit");
        void showRecordingHint(hint);
        const link = document.createElement("a");
        link.href = "options.html#update-guide-history";
        link.textContent = "시청 기록 설정 보기";
        empty.append(link);
    }
    return empty;
}

function renderList() {
    if (!beginHistoryViewRender("history")) {
        syncHistoryManagementControls();
        return;
    }
    // Capture focus when rendering, not when an earlier async request started.
    const active = document.activeElement;
    const hadListFocus = historyListEl.contains(active);
    const focusedEntryId = hadListFocus ? active.closest(".history-item")?.dataset.entryId : null;
    const focusedChatId = hadListFocus ? active.closest("[data-chat-id]")?.dataset.chatId : null;
    const chatScrollPositions = new Map(
        Array.from(historyListEl.querySelectorAll(".history-entry-chat-panel")).map((panel) => [
            panel.id,
            panel.querySelector("ol")?.scrollTop || 0,
        ])
    );
    let focusTarget = null;
    const allRows = getVisibleRows();
    const rows = getPageRows("history", allRows);
    pageSelectionControls.clear();
    const fragment = document.createDocumentFragment();
    listDescriptionEl.textContent = `${getScopeLabel()} · ${allRows.length.toLocaleString()}개 기록`;

    if (!rows.length) {
        updatePageSelection();
        fragment.appendChild(buildHistoryEmptyState());
        historyListEl.replaceChildren(fragment);
        if (hadListFocus) historySearchEl.focus({ preventScroll: true });
        return;
    }

    for (const row of rows) {
        const entry = row.entry;
        const expanded = expandedEntryIds.has(entry.id);
        const item = document.createElement("div");
        item.className = "history-item";
        item.dataset.entryId = entry.id;
        item.dataset.expanded = expanded ? "1" : "0";

        const selectLabel = document.createElement("label");
        selectLabel.className = "history-item-select";
        selectLabel.setAttribute("aria-label", `${entry.title} 선택`);
        const selectInput = document.createElement("input");
        selectInput.type = "checkbox";
        pageSelectionControls.set(entry.id, { item, selectLabel, selectInput });
        selectInput.addEventListener("change", () => {
            if (pageSelectionControls.get(entry.id)?.selectInput === selectInput)
                setEntrySelected(entry.id, selectInput.checked);
        });
        selectLabel.appendChild(selectInput);

        const body = document.createElement("span");
        body.className = "history-item-main";
        const replayUrl = getReplayUrl(entry);
        // A middle click or "open in new tab" skips the lookup; it lands on the channel's video list, not history.html#.
        // Only a real 32-hex channel ID builds that address; other stored IDs keep the inert "#".
        const channelVideosUrl = /^[a-f0-9]{32}$/i.test(entry.channelId || "")
            ? `https://chzzk.naver.com/${entry.channelId.toLowerCase()}/videos`
            : "";
        const fallbackUrl = replayUrl || (entry.channelId ? channelVideosUrl || "#" : entry.liveUrl);
        const title = document.createElement(fallbackUrl ? "a" : "strong");
        if (fallbackUrl) {
            title.className = "history-item-title-link";
            title.href = fallbackUrl;
            title.target = "_blank";
            title.rel = "noopener";
            title.title = replayUrl ? "다시보기 열기" : entry.channelId ? "다시보기 찾기" : "방송국 열기";
            if (entry.channelId) title.addEventListener("click", (event) => handleTitleClick(event, entry));
            if (resolvingReplayEntryIds.has(entry.id)) title.dataset.loading = "1";
        }
        title.textContent = entry.title;
        if (title.tagName === "A") title.title = `${entry.title} · ${title.title}`;
        const activityCounts = getActivityCounts(entry, getHistoryScopeBounds());
        const meta = document.createElement("small");
        meta.className = "history-item-meta";
        appendText(meta, "history-item-channel", entry.channelName);
        appendText(meta, "history-item-date", getEntryDateLabel(entry));
        if (row.sessionsForScope.length > 1) {
            appendText(meta, "history-item-visits", `${row.sessionsForScope.length}회 입장`);
        }
        const time = document.createElement("span");
        time.className = "history-item-time";
        time.textContent = row.seconds > 0 ? formatDuration(row.seconds) : "활동만 기록";
        const watchMeta = document.createElement("span");
        watchMeta.className = "history-item-watch";
        if (row.seconds > 0) watchMeta.append("시청 ");
        watchMeta.appendChild(time);
        meta.appendChild(watchMeta);
        if (activityCounts.donationCount) {
            appendText(
                meta,
                "history-item-donation",
                `내 후원 ${activityCounts.donationCheese.toLocaleString()}치즈 (${activityCounts.donationCount.toLocaleString()}회)`
            );
        }
        body.append(title, meta);

        const chatPanelId = `history-chats-${encodeURIComponent(entry.id)}`;
        const chatButton = document.createElement("button");
        chatButton.type = "button";
        chatButton.className = "history-entry-chats";
        const chatsExpanded = expandedChatLimits.has(entry.id);
        chatButton.hidden = !activityCounts.chatCount && !chatsExpanded && !expanded;
        chatButton.textContent = `내 채팅 ${activityCounts.chatCount.toLocaleString()}개`;
        chatButton.setAttribute("aria-expanded", String(chatsExpanded));
        chatButton.setAttribute("aria-controls", chatPanelId);
        chatButton.setAttribute("aria-label", `${entry.title} 내 채팅 ${chatsExpanded ? "접기" : "보기"}`);
        chatButton.addEventListener("click", () => toggleEntryChats(entry.id));

        const expandButton = document.createElement("button");
        expandButton.className = "history-entry-detail";
        expandButton.type = "button";
        expandButton.textContent = "세부";
        expandButton.title = getTitleHistorySummary(entry) || "방송 제목 이력·입장 기록·삭제";
        const detailPanelId = `history-details-${encodeURIComponent(entry.id)}`;
        expandButton.setAttribute("aria-controls", detailPanelId);
        expandButton.setAttribute("aria-expanded", expanded ? "true" : "false");
        expandButton.setAttribute("aria-label", `${entry.title} 세부 기록 ${expanded ? "접기" : "보기"}`);
        expandButton.addEventListener("click", () => toggleEntryExpanded(entry.id));

        const deleteButton = document.createElement("button");
        deleteButton.className = "history-entry-delete";
        deleteButton.type = "button";
        deleteButton.textContent = "이 기록 삭제";
        deleteButton.disabled = !expanded;
        deleteButton.setAttribute("aria-label", `${entry.title} 기록 삭제`);
        deleteButton.addEventListener("click", () => deleteSingleEntry(entry));

        const actions = document.createElement("span");
        actions.className = "history-item-actions";
        actions.append(chatButton, expandButton);

        if (entry.id === focusedEntryId) {
            if (active.matches(".history-item-select input")) focusTarget = selectInput;
            else if (active.matches(".history-entry-detail")) focusTarget = expandButton;
            else if (active.matches(".history-entry-chats"))
                focusTarget = chatButton.hidden ? expandButton : chatButton;
            else if (active.matches(".history-entry-delete")) focusTarget = deleteButton;
            else if (active.matches(".history-item-title-link") && title.tagName === "A") focusTarget = title;
        }

        item.append(selectLabel, body, actions);
        setChannelIconHost(item, entry.channelId);
        const chatPanel = buildEntryChatPanel(entry, activityCounts, chatPanelId);
        item.appendChild(chatPanel);
        if (entry.id === focusedEntryId) {
            if (active.matches(".history-entry-chat-more"))
                focusTarget = chatPanel.querySelector(".history-entry-chat-more") || chatButton;
            else if (active.matches(".history-entry-chat-list"))
                focusTarget = chatPanel.querySelector("ol") || chatButton;
            else if (focusedChatId) {
                const chatRow = Array.from(chatPanel.querySelectorAll("[data-chat-id]")).find(
                    (row) => row.dataset.chatId === focusedChatId
                );
                focusTarget =
                    (active.matches(".history-activity-replay") &&
                        chatRow?.querySelector(".history-activity-replay")) ||
                    chatRow ||
                    chatButton;
            }
        }
        const detailPanel = document.createElement("section");
        detailPanel.id = detailPanelId;
        detailPanel.className = "history-entry-details";
        detailPanel.hidden = !expanded;
        detailPanel.setAttribute("aria-label", `${entry.title} 세부 기록`);
        if (expanded) {
            const titleHistoryList = buildTitleHistoryList(entry);
            if (titleHistoryList) detailPanel.appendChild(titleHistoryList);
            if (row.sessionsForScope.length) detailPanel.appendChild(buildSessionList(row));
        }
        detailPanel.appendChild(deleteButton);
        item.appendChild(detailPanel);
        fragment.appendChild(item);
    }

    updatePageSelection();
    historyListEl.replaceChildren(fragment);
    for (const [panelId, scrollTop] of chatScrollPositions) {
        const list = document.getElementById(panelId)?.querySelector("ol");
        if (list && scrollTop > 0) list.scrollTop = scrollTop;
    }
    if (hadListFocus) (focusTarget || historySearchEl).focus({ preventScroll: true });
    requestChannelIcons(historyListEl);
}
