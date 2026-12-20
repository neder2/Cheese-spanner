/* global formatKstDateTime, activityTypeEl, activityListEl, activitySummaryEl, donationImportRefresh,
   donationImportControls, donationImportPort, getPageRows, matchingHistoryEntries, beginHistoryViewRender,
   getHistoryScopeBounds, appendText, getEntryActivitiesForScope, createActivityTime, setChannelIconHost,
   requestChannelIcons, getActivityCounts, getDonationView, formatDonationTotals */
/* exported syncDonationImportVisibility, renderActivity */

// Consecutive rows from one broadcast or channel share a heading instead of repeating it on every row.
function appendActivityRows(fragment, rows) {
    let previousGroup = null;
    for (const row of rows) {
        const item = document.createElement("li");
        if (row.entry && row.id) item.dataset.activityKey = JSON.stringify([row.entry.id, row.id]);
        if (row.group !== previousGroup) {
            previousGroup = row.group;
            item.dataset.groupStart = "1";
            const heading = document.createElement("div");
            heading.className = "history-activity-group";
            appendText(heading, "history-activity-channel", row.channelName);
            if (row.title) appendText(heading, "history-activity-broadcast", row.title).title = row.title;
            setChannelIconHost(heading, row.channelId);
            item.appendChild(heading);
        }
        const line = document.createElement("div");
        line.className = "history-activity-line";
        line.appendChild(createActivityTime(row.entry, row.at, formatKstDateTime(row.at, { seconds: true })));
        appendText(line, "history-activity-text", row.text);
        if (row.amount !== undefined) {
            appendText(line, "history-ranking-time", `${Number(row.amount).toLocaleString()}치즈`);
        }
        item.appendChild(line);
        fragment.appendChild(item);
    }
}

function updateActivityList(fragment) {
    const focused = document.activeElement;
    const restore = activityListEl.contains(focused);
    const key = restore && focused.closest("[data-activity-key]")?.dataset.activityKey;
    activityListEl.replaceChildren(fragment);
    if (restore) {
        const row = Array.from(activityListEl.children).find((item) => key && item.dataset.activityKey === key);
        (row?.querySelector(".history-activity-replay") || activityTypeEl).focus({ preventScroll: true });
    }
    requestChannelIcons(activityListEl);
}

// Donation refresh tools only matter for the donation list, but a running refresh keeps its progress and cancel
// button reachable after switching to chats; the usual rule returns once it ends.
function syncDonationImportVisibility() {
    const isDonation = activityTypeEl.value === "donation";
    donationImportControls.hidden = !isDonation && !donationImportPort;
    donationImportRefresh.hidden = !isDonation;
    document.getElementById("donationImportDescription").hidden = !isDonation;
}

function renderActivity() {
    syncDonationImportVisibility();
    if (!beginHistoryViewRender("activity")) return;
    const bounds = getHistoryScopeBounds();
    const isDonation = activityTypeEl.value === "donation";
    const matching = matchingHistoryEntries();
    const donations = getDonationView(matching, bounds, { includeRows: isDonation });
    if (isDonation) {
        document.getElementById("donationImportDescription").textContent = donations.unknownCount
            ? "상세가 정리된 실시간 집계는 계정과 중복 여부를 확인할 수 없어 별도 표시."
            : "갱신한 내역과 이후 새 후원을 중복 없이 표시. 갱신한 내역은 채널명으로만 검색 가능.";
        activitySummaryEl.textContent = formatDonationTotals(donations);
        const fragment = document.createDocumentFragment();
        appendActivityRows(
            fragment,
            getPageRows("activity", donations.rows).map((row) => ({
                id: row.id,
                group: row.channelId || row.channelName,
                entry: row.entry,
                channelId: row.channelId,
                channelName: row.channelName,
                at: row.at,
                amount: row.amount,
                text: row.text || "메시지 없는 후원",
            }))
        );
        if (!donations.rows.length) {
            const empty = document.createElement("li");
            empty.className = "history-empty";
            empty.textContent =
                donations.count || donations.unknownCount
                    ? "이 조건에 보관된 후원 상세 없음."
                    : "이 조건에 보관된 후원 없음. ‘후원 내역 갱신’으로 확인.";
            fragment.appendChild(empty);
        }
        updateActivityList(fragment);
        return;
    }
    const chatCount = matching.reduce((sum, entry) => sum + getActivityCounts(entry, bounds).chatCount, 0);
    activitySummaryEl.textContent = `수집된 내 채팅 ${chatCount.toLocaleString()}개 · ${formatDonationTotals(donations)}`;
    const rows = matching
        .flatMap((entry) =>
            getEntryActivitiesForScope(entry, activityTypeEl.value, bounds).map((activity) => ({ entry, activity }))
        )
        .sort((a, b) => b.activity.at - a.activity.at || String(a.activity.id).localeCompare(String(b.activity.id)));
    const fragment = document.createDocumentFragment();
    appendActivityRows(
        fragment,
        getPageRows("activity", rows).map(({ entry, activity }) => ({
            id: activity.id,
            group: entry.id,
            entry,
            channelId: entry.channelId,
            channelName: entry.channelName,
            title: entry.title,
            at: activity.at,
            amount: activity.kind === "donation" ? activity.amount : undefined,
            text: String(activity.text || "") || (activity.kind === "donation" ? "메시지 없는 후원" : "내용 없는 채팅"),
        }))
    );
    if (!rows.length) {
        const empty = document.createElement("li");
        empty.className = "history-empty";
        empty.textContent = "이 조건에 보관된 내역 없음";
        fragment.appendChild(empty);
    }
    updateActivityList(fragment);
}
