/* global WEEKDAY_LABELS, historyScopeEl, entries, watchTimeByEntry, watchDays, getScopeLabel,
   matchingHistoryEntries, summarizeWatchDay, getHistoryScopeBounds, appendText */
/* exported renderWatchPattern, getWatchPattern */

// Only recorded intervals can locate watch time within a KST day. Entry/exit
// timestamps can span pauses and are never used to fill in a missing interval.
function getWatchPattern(rows, { startMs, endMs }) {
    const weekdays = Array(7).fill(0);
    const hours = Array(4).fill(0);
    let unknownWeekday = 0;
    let unknownHour = 0;
    let liveCount = 0;
    let hasUndated = false;
    const allTime = startMs === -Infinity && endMs === Infinity;
    for (const entry of rows) {
        const { exactDailySeconds } = watchTimeByEntry.get(entry);
        let exactSeconds = 0;
        const datedResidual = Array(7).fill(0);
        let datedTotal = 0;
        let scopedDates = 0;
        for (const [date, seconds] of Object.entries(entry.dailySeconds)) {
            const { bounds, weekday } = watchDays.get(date);
            if (weekday < 0 || !Number.isFinite(seconds) || seconds <= 0) continue;
            datedTotal += seconds;
            if (bounds.startMs < startMs || bounds.endMs > endMs) continue;
            scopedDates += seconds;
            const exact = exactDailySeconds[date] || 0;
            exactSeconds += exact;
            datedResidual[weekday] += Math.max(0, seconds - exact);
        }
        if (entry.watchedSeconds > datedTotal + 0.001) hasUndated = true;
        const total = allTime && Number.isFinite(entry.watchedSeconds) ? entry.watchedSeconds : scopedDates;
        const residual = Math.max(0, total - exactSeconds);
        if (exactSeconds || residual) liveCount++;
        unknownHour += residual;
        const residualWithDate = datedResidual.reduce((sum, value) => sum + value, 0);
        // Conflicting old date totals cannot identify which days own the residual.
        if (residualWithDate <= residual + 0.001) {
            datedResidual.forEach((seconds, day) => (weekdays[day] += seconds));
            unknownWeekday += Math.max(0, residual - residualWithDate);
        } else {
            unknownWeekday += residual;
        }
    }
    // 검색 조건과 기간을 먼저 적용한다. 겹친 구간에서 제외할 초를 역산할 수 없다.
    const matching = rows.length === entries.length ? null : new Set(rows);
    let exactMs = 0;
    for (const [key, day] of watchDays) {
        if (!day.exactMs || day.weekday < 0 || day.bounds.startMs < startMs || day.bounds.endMs > endMs) continue;
        let selected = day;
        if (matching) {
            const included = [...day.entries].filter((entry) => matching.has(entry));
            if (!included.length) continue;
            if (included.length < day.entries.size) selected = summarizeWatchDay(key, included, day.bounds);
        }
        exactMs += selected.exactMs;
        weekdays[day.weekday] += selected.exactMs / 1000;
        for (let i = 0; i < hours.length; i++) hours[i] += selected.bandMs[i] / 1000;
    }
    return { weekdays, hours, unknownWeekday, unknownHour, total: exactMs / 1000 + unknownHour, liveCount, hasUndated };
}

function formatPatternDuration(seconds) {
    if (seconds > 0 && seconds < 1) return "1초 미만";
    const n = Math.floor(seconds);
    const parts = [];
    if (n >= 3600) parts.push(Math.floor(n / 3600).toLocaleString() + "시간");
    if (Math.floor(n / 60) % 60) parts.push((Math.floor(n / 60) % 60) + "분");
    if (n % 60 || !parts.length) parts.push((n % 60) + "초");
    return parts.join(" ");
}

function renderWatchPattern() {
    const pattern = getWatchPattern(matchingHistoryEntries(), getHistoryScopeBounds());
    const period = getScopeLabel();
    const hasTime = pattern.total > 0;
    document.getElementById("watchPatternSummary").textContent = hasTime
        ? `${period} · 라이브 ${pattern.liveCount.toLocaleString()}개 · 시청 ${formatPatternDuration(pattern.total)}`
        : `${period} · 선택한 조건의 시청 기록 없음`;
    document.getElementById("watchPatternCharts").hidden = !hasTime;
    const notes = [];
    if (hasTime) notes.push("한국 시간(KST) · 비율은 선택한 기록의 총 시청 시간 기준");
    if (pattern.unknownHour) notes.push("구간 없는 누적 시간은 시간대 미상에 포함 · 동시 시청 여부 확인 불가");
    if (pattern.unknownWeekday) notes.push("요일 미상은 날짜가 없거나 일별 합계가 맞지 않는 시간");
    if (pattern.hasUndated && historyScopeEl.value !== "all") notes.push("날짜가 없는 시간은 전체 기간에만 포함");
    document.getElementById("watchPatternNote").textContent = notes.join("\n");

    function renderBuckets(id, labels, seconds, unknownLabel, unknown) {
        const list = document.getElementById(id);
        const fragment = document.createDocumentFragment();
        const buckets = labels.map((label, index) => [label, seconds[index]]);
        if (unknown > 0) buckets.push([unknownLabel, unknown]);
        if (hasTime) {
            for (const [label, amount] of buckets) {
                const li = document.createElement("li");
                const share = Math.min(1, amount / pattern.total);
                const percent =
                    share > 0 && share < 0.001
                        ? "0.1% 미만"
                        : (share * 100).toLocaleString("ko-KR", { maximumFractionDigits: 1 }) + "%";
                appendText(li, "history-pattern-label", label);
                appendText(li, "history-pattern-value", `${formatPatternDuration(amount)} · ${percent}`);
                const bar = document.createElement("progress");
                bar.max = 1;
                bar.value = share;
                bar.setAttribute("aria-hidden", "true");
                li.appendChild(bar);
                fragment.appendChild(li);
            }
        }
        list.replaceChildren(fragment);
    }
    renderBuckets(
        "watchPatternWeekdays",
        WEEKDAY_LABELS.map((day) => day + "요일"),
        pattern.weekdays,
        "요일 미상",
        pattern.unknownWeekday
    );
    renderBuckets(
        "watchPatternHours",
        ["00–06시", "06–12시", "12–18시", "18–24시"],
        pattern.hours,
        "시간대 미상",
        pattern.unknownHour
    );
}
