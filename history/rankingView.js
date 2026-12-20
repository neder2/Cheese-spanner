/* global watchHistoryStorage, sumWatchRanges, channelRankingEl, VIEW_PAGE_SIZE, viewPages, getPageRows,
   getScopeLabel, matchingHistoryEntries, beginHistoryViewRender, formatDuration, getStoredWatchSecondsForScope,
   getRecordedEntryRangesForScope, getHistoryScopeBounds, appendText, setChannelIconHost, requestChannelIcons,
   getActivityCounts, getDonationView, formatDonationTotals */
/* exported renderRanking */

function renderRanking() {
    if (!beginHistoryViewRender("ranking")) return;
    const bounds = getHistoryScopeBounds();
    const groups = new Map();
    // 최소 시청 시간 전의 후원도 합산하되, 시청 시간이 있는 방송만 순위와 방송 수에 반영해요.
    const matching = matchingHistoryEntries();
    for (const entry of matching) {
        const seconds = getStoredWatchSecondsForScope(entry, bounds.startMs, bounds.endMs);
        if (seconds <= 0) continue;
        const id = watchHistoryStorage.channelKey(entry.channelId) || `entry:${entry.id}`;
        if (!groups.has(id))
            groups.set(id, {
                id,
                name: entry.channelName,
                count: 0,
                ranges: [],
                residual: 0,
                chatCount: 0,
            });
        const group = groups.get(id);
        const ranges = getRecordedEntryRangesForScope(entry, bounds.startMs, bounds.endMs);
        let recordedSeconds = 0;
        for (const range of ranges) {
            group.ranges.push(range);
            recordedSeconds += (range.endAt - range.startAt) / 1000;
        }
        group.residual += Math.max(0, seconds - recordedSeconds);
        group.count += 1;
        group.chatCount += getActivityCounts(entry, bounds).chatCount;
    }
    const donations = getDonationView(matching, bounds);
    const compareChannelNames = new Intl.Collator("ko").compare;
    const ranked = Array.from(groups.values())
        .map((group) => ({ ...group, seconds: sumWatchRanges(group.ranges, 0) + group.residual }))
        .sort((a, b) => b.seconds - a.seconds || compareChannelNames(a.name, b.name) || a.id.localeCompare(b.id));
    const fragment = document.createDocumentFragment();
    document.getElementById("rankingDescription").textContent =
        `${getScopeLabel()} · ${ranked.length}개 채널 · 시청 시간순 (같은 채널의 겹친 시간 제외)`;
    const pageRows = getPageRows("ranking", ranked);
    const maxSeconds = ranked[0]?.seconds || 0;
    channelRankingEl.start = viewPages.ranking * VIEW_PAGE_SIZE + 1;
    pageRows.forEach((group, index) => {
        const item = document.createElement("li");
        item.dataset.channelId = group.id;
        appendText(item, "history-ranking-position", String(viewPages.ranking * VIEW_PAGE_SIZE + index + 1));
        const copy = document.createElement("div");
        copy.className = "history-ranking-copy";
        appendText(copy, "history-ranking-name", group.name);
        const meta = [`${group.count}개 방송`];
        if (group.chatCount) meta.push(`내 채팅 ${group.chatCount.toLocaleString()}개`);
        const donated = donations.groups.get(group.id);
        if (donated?.count || donated?.unknownCount) meta.push(formatDonationTotals(donated));
        appendText(copy, "history-activity-meta", meta.join(" · "));
        item.appendChild(copy);
        appendText(item, "history-ranking-time", formatDuration(group.seconds));
        // The bar spans the name and time columns so a long duration does not shorten it.
        const bar = document.createElement("span");
        bar.className = "history-ranking-bar";
        bar.setAttribute("aria-hidden", "true");
        bar.style.setProperty("--ratio", String(maxSeconds > 0 ? Math.min(1, group.seconds / maxSeconds) : 0));
        item.appendChild(bar);
        setChannelIconHost(item, group.id);
        fragment.appendChild(item);
    });
    if (!ranked.length) {
        const empty = document.createElement("li");
        empty.className = "history-empty";
        empty.textContent = "이 기간에 저장된 시청 기록 없음";
        fragment.appendChild(empty);
    }
    channelRankingEl.replaceChildren(fragment);
    requestChannelIcons(channelRankingEl);
}
