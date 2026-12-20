/* global WEEKDAY_LABELS, formatMonthKey, getKstParts, calendarTitleEl, weekdaysEl, calendarDaysEl,
   calendarFootEl, clearDateFilterButton, historyScopeEl, prevMonthButton, nextMonthButton, selectedYear,
   selectedMonth, selectedDateKey:writable, resetViewPages, formatDateLabel, formatDuration,
   formatCalendarDuration, buildMonthDayEntryMap, getDayTotals, appendText, renderAll */
/* exported renderCalendar */

function getCalendarLevel(seconds) {
    if (seconds >= 5 * 60 * 60) return "3";
    if (seconds >= 2 * 60 * 60) return "2";
    return "1";
}

function isFutureMonth(year, month) {
    const now = getKstParts();
    return year > now.year || (year === now.year && month > now.month);
}

function renderWeekdays() {
    if (weekdaysEl.children.length) return;
    const fragment = document.createDocumentFragment();
    for (const label of WEEKDAY_LABELS) {
        const item = document.createElement("span");
        item.className = "history-weekday";
        item.textContent = label;
        fragment.appendChild(item);
    }
    weekdaysEl.appendChild(fragment);
}

function renderCalendar() {
    historyScopeEl.options[0].textContent = selectedDateKey
        ? formatDateLabel(selectedDateKey)
        : `${selectedYear}.${String(selectedMonth).padStart(2, "0")}`;
    clearDateFilterButton.disabled = !selectedDateKey;
    clearDateFilterButton.hidden = !selectedDateKey;
    renderWeekdays();
    const focusedDate = calendarDaysEl.contains(document.activeElement) ? document.activeElement.dataset.date : null;
    let focusTarget = null;

    const monthKey = formatMonthKey(selectedYear, selectedMonth);
    const totals = getDayTotals(selectedYear, selectedMonth);
    const dayEntriesByDate = buildMonthDayEntryMap(selectedYear, selectedMonth);
    const firstWeekday = new Date(Date.UTC(selectedYear, selectedMonth - 1, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(selectedYear, selectedMonth, 0)).getUTCDate();
    const today = getKstParts();
    const fragment = document.createDocumentFragment();

    calendarTitleEl.textContent = `${selectedYear}년 ${selectedMonth}월`;
    nextMonthButton.disabled = isFutureMonth(selectedYear, selectedMonth + 1);
    const todayIndex = today.year * 10000 + today.month * 100 + today.day;

    for (let i = 0; i < firstWeekday; i++) {
        const empty = document.createElement("span");
        empty.className = "history-day";
        empty.setAttribute("aria-hidden", "true");
        fragment.appendChild(empty);
    }

    for (let day = 1; day <= daysInMonth; day++) {
        const dateKey = `${monthKey}-${String(day).padStart(2, "0")}`;
        const seconds = Math.round(totals[dateKey] || 0);
        const dayEntries = dayEntriesByDate.get(dateKey) || [];
        const item = document.createElement("button");
        item.type = "button";
        item.className = "history-day";
        item.dataset.date = dateKey;
        item.setAttribute("aria-pressed", String(selectedDateKey === dateKey));
        if (dateKey === focusedDate) focusTarget = item;
        item.setAttribute(
            "aria-label",
            `${formatDateLabel(dateKey)} ${seconds > 0 ? formatDuration(seconds) : "시청 기록 없음"}`
        );

        if (today.year === selectedYear && today.month === selectedMonth && today.day === day) {
            item.dataset.today = "1";
            item.setAttribute("aria-current", "date");
        }
        if (selectedDateKey === dateKey) item.dataset.selected = "1";
        if (seconds <= 0 && selectedYear * 10000 + selectedMonth * 100 + day > todayIndex) {
            item.dataset.future = "1";
            item.disabled = true;
        }

        appendText(item, "history-day-number", String(day));
        if (seconds > 0) {
            item.dataset.watched = "1";
            item.dataset.level = getCalendarLevel(seconds);
            appendText(item, "history-day-time", formatCalendarDuration(seconds));
            item.title = [
                `${formatDateLabel(dateKey)} · ${formatDuration(seconds)}`,
                ...dayEntries.slice(0, 5).map((row) => `${row.entry.channelName} · ${formatDuration(row.seconds)}`),
            ].join("\n");
        }

        item.addEventListener("click", () => {
            resetViewPages();
            historyScopeEl.value = "month";
            selectedDateKey = selectedDateKey === dateKey ? "" : dateKey;
            renderAll();
            calendarDaysEl.querySelector(`[data-date="${dateKey}"]`)?.focus({ preventScroll: true });
        });
        fragment.appendChild(item);
    }

    calendarDaysEl.replaceChildren(fragment);
    if (focusedDate) (focusTarget || prevMonthButton).focus({ preventScroll: true });

    const [, selectedDateMonth, selectedDateDay] = selectedDateKey.split("-").map(Number);
    calendarFootEl.textContent = selectedDateKey
        ? `${selectedDateMonth}월 ${selectedDateDay}일 기록만 표시`
        : "날짜 선택 시 그날 기록만 표시";
}
