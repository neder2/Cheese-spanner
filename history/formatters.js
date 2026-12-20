/* global formatKstDateTime, formatKstTime, isSameKstDate */
/* exported formatDateLabel, formatWatchRange, formatDuration, formatCalendarDuration, formatKstRange */

function formatDateLabel(dateKey) {
    const parts = String(dateKey).split("-").map(Number);
    if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) return dateKey;
    return `${parts[0]}.${String(parts[1]).padStart(2, "0")}.${String(parts[2]).padStart(2, "0")}`;
}

function formatWatchRange(range) {
    const startAt = Number(range?.startAt) || 0;
    const endAt = Number(range?.endAt) || 0;
    if (startAt <= 0 || endAt <= startAt) return "";
    const showSeconds = endAt - startAt < 60 * 1000 || formatKstDateTime(startAt) === formatKstDateTime(endAt);
    return formatKstRange(startAt, endAt, { seconds: showSeconds });
}

function formatDuration(seconds) {
    const totalSeconds = Math.max(0, Math.round(Number(seconds) || 0));
    const totalMinutes = Math.round(totalSeconds / 60);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    if (totalSeconds <= 0) return "0분";
    if (hours <= 0 && totalMinutes <= 0) return `${totalSeconds}초`;
    if (hours <= 0) return `${totalMinutes}분`;
    if (minutes <= 0) return `${hours}시간`;
    return `${hours}시간 ${minutes}분`;
}

// Calendar cells only fit one unit; the full duration stays in the label and tooltip.
function formatCalendarDuration(seconds) {
    const totalMinutes = Math.max(0, Math.round((Number(seconds) || 0) / 60));
    if (totalMinutes < 60) return `${totalMinutes}분`;
    return `${Math.floor(totalMinutes / 60)}시간`;
}

function formatKstRange(startAt, endAt, options) {
    const endText = isSameKstDate(startAt, endAt) ? formatKstTime(endAt, options) : formatKstDateTime(endAt, options);
    return `${formatKstDateTime(startAt, options)} - ${endText}`;
}
