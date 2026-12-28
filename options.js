/**
 * options.js — options.html(설정 페이지)의 스크립트로, 모든 기능 토글/수치를 폼으로 보여주고 저장한다.
 *
 * 실행 컨텍스트: manifest의 action.default_popup이자 options_page인 options.html에서 로드된다.
 * 확장 아이콘을 클릭하면 작은 팝업 창으로 여는 것이 1차 사용 환경이라, UI는 좁은 뷰포트를 기준으로
 * 짜여 있다(전체 탭으로 여는 것은 부차적 경로). options.html은 shared/settings.js를 같은 페이지에
 * script 태그로 먼저 로드하고 그다음 이 파일을 로드한다. content script가 아니다.
 * 하는 일: chrome.storage.sync에서 옵션을 불러와 폼에 채우고, 저장 버튼을 누르면 이 화면에서 바꾼 옵션만
 * 설정 저장 잠금 안에서 다시 읽은 최신 값 위에 저장한다. 다른 곳의 변경은 storage.onChanged로 폼에 반영한다.
 * 옵션 간 의존 관계(data-depends-on)에 따라 하위 컨트롤을 비활성화하고, 탭 전환과
 * 설정 검색(검색어로 카드 항목 필터링), 기본값 복원 버튼을 처리한다.
 * 의존: CheeseSpannerSettings(shared/settings.js가 노출하는 DEFAULT_OPTIONS, OPTION_KEYS,
 * normalizeOptions), globalThis.chrome.storage.sync, globalThis.chrome.permissions,
 * window.localStorage.
 * 통신: chrome.storage.sync에 각 data-option 키를 읽고 쓴다(다른 파일들이 같은 키를 구독해 기능을
 * 켜고 끔). followingPreviewTooltipEnabled를 켤 때만 optional_host_permissions로 선언된
 * PREVIEW_HOST_PERMISSION(https://*.pstatic.net/*)을 chrome.permissions.request로 요청한다.
 * 녹화 저장 폴더(videoRecorderFolder)를 새로 정해 저장할 때와 녹화 묶음의 권한 버튼에서만 선택 권한 downloads를 요청한다.
 * 마지막 탭은 window.localStorage에 ID로 저장하고, 이전 버전의 탭 순번은 복원할 때만 읽는다.
 * 옵션 묶음의 펼침/접힘 선택은 chrome.storage.local에 묶음 ID별로 자동 저장한다.
 */
if (globalThis.chrome?.extension?.getViews?.({ type: "popup" }).includes(window)) {
    document.documentElement.classList.add("options-popup");
}

const form = document.getElementById("optionsForm");
const optionInputs = Array.from(document.querySelectorAll("[data-option]"));
const optionByKey = new Map(optionInputs.map((input) => [input.dataset.option, input]));
// These groups and their option controls are static. Per-phrase selectors are created separately below.
const dependencyGroups = Array.from(document.querySelectorAll("[data-depends-on]"), (group) => ({
    group,
    keys: group.dataset.dependsOn.split(/\s+/).filter(Boolean),
    controls: group.querySelectorAll("[data-option], button"),
}));
const resetButton = document.getElementById("reset");
const resetPanelSizesButton = document.getElementById("resetPanelSizes");
const shortcutResetButton = document.getElementById("resetPlaybackSpeedShortcuts");
const playbackSpeedShortcutInputs = optionInputs.filter(isShortcutCodeInput);
const playbackSpeedShortcutKeys = playbackSpeedShortcutInputs.map((input) => input.dataset.option);
const chatKeywordRuleKeys = ["chatKeywordFilterWords", "chatKeywordFilterExactWords"];
const saveButton = document.getElementById("save");
const discardButton = document.getElementById("discardChanges");
const nonDefaultOnly = document.getElementById("nonDefaultOnly");
const headerMenu = document.getElementById("headerMenu");
const noticeEl = document.getElementById("notice");
const messageEl = document.getElementById("message");

const {
    DEFAULT_OPTIONS,
    OPTION_KEYS,
    STORAGE_OPTION_KEYS,
    getEffectSliderStep,
    snapEffectSliderEdit,
    getPlaybackSpeedShortcutLabel,
    isPlaybackSpeedShortcutCode,
    normalizeOptions,
    migrateLegacyChatToolsOption,
    withOptionsStorageLock,
} = CheeseSpannerSettings;

const storage = globalThis.chrome?.storage?.sync;
const OPTIONS_LOAD_ERROR_MESSAGE = "설정 불러오기 실패. 페이지를 새로고침한 뒤 다시 시도.";
const OPTIONS_LOAD_BLOCKED_SAVE_MESSAGE = "설정 불러오기 실패로 저장 중단. 페이지를 새로고침한 뒤 다시 시도.";
const OPTIONS_SAVE_ERROR_MESSAGE = "설정 저장 실패. 잠시 후 다시 시도.";
const optionsSaveConflictMessage = (count) => `다른 화면에서도 바뀐 항목 ${count}개는 이 화면의 값으로 저장.`;
const OPTION_THEMES = {
    system: { label: "시스템 설정", next: "화이트", icon: "M4 4h16v12H4z M8 20h8 M12 16v4" },
    light: {
        label: "화이트",
        next: "다크",
        icon: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.5 1.5 M17.5 17.5 19 19 M5 19l1.5-1.5 M17.5 6.5 19 5",
    },
    dark: { label: "다크", next: "시스템 설정", icon: "M20 14A8 8 0 0 1 10 4a8 8 0 1 0 10 10Z" },
};
const NOTICE_STATE_LABELS = {
    loading: "불러오는 중",
    dirty: "변경됨",
    saving: "저장 중",
    saved: "저장됨",
    error: "저장 실패",
};
const CAPTURE_ACTION_HELP = {
    file: "Chrome 다운로드 위치에 PNG 파일 저장.",
    clipboard: "클립보드에만 복사하고 파일은 저장하지 않음.",
    both: "Chrome 다운로드 위치에 PNG 파일 저장 및 클립보드 복사.",
};

// 팔로잉 미리보기 영상(HLS)은 pstatic.net에서 내려오므로 선택 권한으로 두고,
// 기능을 켜는 순간에만 요청한다. 이미 허용된 상태의 request는 팝업 없이 승인된다.
const PREVIEW_HOST_PERMISSION = { origins: ["https://*.pstatic.net/*"] };
// 녹화 파일을 다운로드 폴더 안의 하위 폴더로 보낼 때만 쓰는 선택 권한(shared/recordingDownloads.js).
const DOWNLOADS_PERMISSION = { permissions: ["downloads"] };
const SHORTCUT_KEY_UNAVAILABLE_MESSAGE = "기존 재생 단축키와 겹치는 키";
const SHORTCUT_KEY_DUPLICATE_MESSAGE = "배속 감소·증가·초기화는 서로 다른 키로 지정";

let hideMessageTimer = 0;
let savedOptions = null;
let saveInFlight = false;
let optionsLoadState = storage ? "loading" : "ready";
let initialOptionChanges = null;
// A settings file restore owns the stored options from file selection until its panel closes.
let externalBusy = false;
// A save writes only the options the user set on this form (touched controls or values that differ from
// savedOptions); every other option keeps the newest stored value, which storage.onChanged also shows here.
const touchedOptionKeys = new Set();
// User-set options whose stored value changed elsewhere before this form saved them.
const staleOwnedKeys = new Set();
let activeSave = null;

function isShortcutCodeInput(input) {
    return input?.hasAttribute?.("data-shortcut-code") === true;
}

// 슬라이더는 현재 값을 옆 output과 보조기기용 aria-valuetext에 퍼센트로 함께 보여준다.
function syncRangeLabel(input) {
    if (input.type !== "range") return;
    const text = `${input.value}%`;
    if (input.getAttribute("aria-valuetext") !== text) input.setAttribute("aria-valuetext", text);
    const output = input.id ? form.querySelector(`output[for="${input.id}"]`) : null;
    if (output && output.textContent !== text) output.textContent = text;
}

function setRangeValue(input, value) {
    const step = String(getEffectSliderStep(value));
    if (input.step !== step) input.step = step;
    if (input.valueAsNumber !== value) input.valueAsNumber = value;
}

function resumeRangeStep(input) {
    if (input.type !== "range" || input.step !== "1") return;
    setRangeValue(input, snapEffectSliderEdit(input.valueAsNumber, savedOptions[input.dataset.option]));
}

const compressorPreset = document.getElementById("compressorPreset");
const compressorKeys = ["Threshold", "Knee", "Ratio", "Attack", "Release", "MakeupGain"].map(
    (name) => "audioCompressor" + name
);
const compressorDefaults = Object.fromEntries(compressorKeys.map((key) => [key, DEFAULT_OPTIONS[key]]));
const compressorPresets = {
    default: compressorDefaults,
    light: { ...compressorDefaults, audioCompressorThreshold: -10, audioCompressorKnee: 4, audioCompressorRatio: 2 },
    night: {
        ...compressorDefaults,
        audioCompressorThreshold: -30,
        audioCompressorKnee: 18,
        audioCompressorMakeupGain: 0.6,
    },
};

function setInputValue(input, value) {
    if (input.type === "checkbox") {
        input.checked = Boolean(value);
        return;
    }
    if (isShortcutCodeInput(input)) {
        input.dataset.shortcutCode = String(value);
        input.value = getPlaybackSpeedShortcutLabel(value);
        return;
    }
    if (input.type === "range") {
        setRangeValue(input, value);
        syncRangeLabel(input);
        return;
    }
    input.value = String(value);
}

function getInputValue(input) {
    if (input.type === "checkbox") return input.checked;
    if (isShortcutCodeInput(input)) return input.dataset.shortcutCode || "";
    return input.value;
}

function setOptionValue(key, value) {
    const input = optionByKey.get(key);
    if (input) setInputValue(input, value);
}

function markOptionsTouched(keys) {
    for (const key of keys) {
        touchedOptionKeys.add(key);
        // The phrase list and its per-phrase conditions are one edit during cross-window saves.
        if (chatKeywordRuleKeys.includes(key)) {
            for (const related of chatKeywordRuleKeys) touchedOptionKeys.add(related);
        }
    }
}

function isUserOwnedOption(key, draft) {
    return touchedOptionKeys.has(key) || activeSave?.owned.has(key) || !Object.is(draft[key], savedOptions?.[key]);
}

function readOptionsFromForm() {
    const raw = {};

    for (const [key, input] of optionByKey) {
        // 입력 중 잠깐 비워진 숫자 칸은 기본값 대신 마지막 저장값을 유지한다. 빈 값이 뜻을 갖는 칸(녹화 폴더)은 예외다.
        if (
            input.type !== "checkbox" &&
            !input.hasAttribute("data-allow-empty") &&
            String(input.value).trim() === "" &&
            savedOptions
        ) {
            raw[key] = savedOptions[key];
            continue;
        }
        raw[key] = getInputValue(input);
    }

    return normalizeOptions(raw);
}

function areOptionsEqual(a, b) {
    if (!a || !b) return false;
    return OPTION_KEYS.every((key) => a[key] === b[key]);
}

function countChangedOptions(options) {
    return savedOptions ? OPTION_KEYS.filter((key) => options[key] !== savedOptions[key]).length : 0;
}

function applyDependencies(options) {
    const disabledControls = new Set();
    for (const { group, keys, controls } of dependencyGroups) {
        const disabled =
            group.dataset.dependencyMode === "any"
                ? !keys.some((key) => options[key])
                : keys.some((key) => !options[key]);
        if (disabled) for (const control of controls) disabledControls.add(control);
        if (group.getAttribute("aria-disabled") === String(disabled)) continue;
        group.classList.toggle("is-disabled", disabled);
        group.setAttribute("aria-disabled", String(disabled));
    }
    return disabledControls;
}

function setControlDisabled(control, disabled) {
    if (control.disabled !== disabled) control.disabled = disabled;
}

function hasInvalidChatKeywords() {
    const input = document.getElementById("chatKeywordFilterWords");
    return !!input && CheeseSpannerSettings.normalizeChatKeywordFilterWords(input.value) === null;
}

function setHelpText(id, text) {
    const note = document.getElementById(id);
    if (note.textContent !== text) note.textContent = text;
}

function renderPlayerHelp(options) {
    setHelpText("captureActionHelp", CAPTURE_ACTION_HELP[options.videoScreenshotAction]);
    const shortcut = options.playerZoomMode === "shortcut";
    const row = document.getElementById("zoomShortcutRow");
    const hint = document.getElementById("zoomShortcutHelp");
    if (row.hidden === shortcut) row.hidden = !shortcut;
    if (hint.hidden === shortcut) hint.hidden = !shortcut;
    if (shortcut) {
        setHelpText(
            "zoomShortcutHelp",
            options.playerZoomShortcutKey === "ctrl"
                ? "영상 위에서 Ctrl+휠로 영상만 확대. 키를 놓으면 페이지 스크롤."
                : "지정한 키를 누른 채 휠로 확대. 키를 놓으면 페이지 스크롤."
        );
    }
}

function renderChatKeywordRules(options, disabled, invalid) {
    const individual = options.chatKeywordFilterApplyMode === "individual";
    setHelpText(
        "chat-keyword-mode-help",
        individual ? "문구마다 ‘포함’ 또는 ‘완전 일치’ 선택." : "모든 문구에 같은 조건 적용."
    );
    setHelpText(
        "chat-keyword-match-help",
        individual
            ? "‘포함’은 문구가 들어간 채팅을, ‘완전 일치’는 내용 전체가 같은 채팅만 숨김."
            : options.chatKeywordFilterMatchMode === "exact"
              ? "채팅 내용 전체가 문구와 같으면 숨김."
              : "채팅 내용에 문구가 있으면 숨김."
    );
    const globalRow = document.getElementById("chatKeywordGlobalMatch");
    const individualRow = document.getElementById("chatKeywordIndividual");
    if (globalRow.hidden !== individual) globalRow.hidden = individual;
    if (individualRow.hidden === individual) individualRow.hidden = !individual;
    const list = document.getElementById("chatKeywordRules");
    // Keep the last valid list while an oversized phrase is being corrected.
    const rules = CheeseSpannerSettings.getChatKeywordFilterRules({
        ...options,
        chatKeywordFilterApplyMode: "individual",
    });
    const signature = JSON.stringify(rules.map((rule) => rule.phrase));
    if (!invalid && list.dataset.words !== signature) {
        list.dataset.words = signature;
        list.replaceChildren();
        for (const { phrase } of rules) {
            const label = document.createElement("label");
            const text = document.createElement("span");
            text.textContent = phrase;
            const select = document.createElement("select");
            select.className = "quality-select";
            select.dataset.keywordPhrase = phrase;
            select.setAttribute("aria-label", `${phrase} 일치 조건`);
            select.setAttribute("aria-describedby", "chat-keyword-match-help");
            select.innerHTML = '<option value="contains">포함</option><option value="exact">완전 일치</option>';
            label.append(text, select);
            list.append(label);
        }
        if (!rules.length) list.textContent = "숨길 문구 입력 후 문구별 조건 표시";
    }
    for (const select of list.querySelectorAll("select")) {
        const rule = rules.find((item) => item.phrase === select.dataset.keywordPhrase);
        if (rule && select.value !== rule.matchMode) select.value = rule.matchMode;
        setControlDisabled(select, disabled || !individual || invalid);
    }
}

function updateChatKeywordExactWords() {
    const rules = CheeseSpannerSettings.getChatKeywordFilterRules({
        ...readOptionsFromForm(),
        chatKeywordFilterApplyMode: "individual",
    });
    const exactWords = rules
        .filter((rule) => rule.matchMode === "exact")
        .map((rule) => rule.phrase)
        .join("\n");
    const input = optionByKey.get("chatKeywordFilterExactWords");
    if (input.value === exactWords) return;
    input.value = exactWords;
    markOptionsTouched([input.dataset.option]);
}

function applyControlStates(options) {
    const optionsUnavailable = optionsLoadState !== "ready" || externalBusy;
    const disabled = applyDependencies(options);
    renderPlayerHelp(options);
    for (const id of ["videoRecorderChooseDirectory", "videoRecorderClearDirectory", "videoRecorderPermission"]) {
        const control = document.getElementById(id);
        if (control)
            setControlDisabled(
                control,
                optionsUnavailable || disabled.has(control) || control.dataset.pickerBusy === "true"
            );
    }
    if (options.chatKeywordFilterApplyMode === "individual")
        disabled.add(optionByKey.get("chatKeywordFilterMatchMode"));
    for (const control of optionInputs) setControlDisabled(control, optionsUnavailable || disabled.has(control));
    setControlDisabled(compressorPreset, optionsUnavailable || saveInFlight || !options.audioCompressorEnabled);
    const preset =
        Object.keys(compressorPresets).find((name) =>
            compressorKeys.every((key) => options[key] === compressorPresets[name][key])
        ) || "custom";
    if (compressorPreset.value !== preset) compressorPreset.value = preset;
    const invalid = hasInvalidChatKeywords();
    renderChatKeywordRules(options, optionsUnavailable || !options.chatKeywordFilterEnabled, invalid);
    const changed = Math.max(countChangedOptions(options), invalid ? 1 : 0);
    const busy = optionsUnavailable || saveInFlight;
    setControlDisabled(nonDefaultOnly, optionsUnavailable);
    setControlDisabled(resetButton, busy);
    setControlDisabled(shortcutResetButton, busy || disabled.has(shortcutResetButton));
    setControlDisabled(saveButton, busy || !savedOptions || !changed);
    setControlDisabled(discardButton, busy || !changed);
    return changed;
}

function renderNotice(state, changedCount = 0) {
    const label = NOTICE_STATE_LABELS[state] || NOTICE_STATE_LABELS.saved;
    const text = state === "dirty" ? `변경 ${changedCount}개` : label;
    if (noticeEl.dataset.state !== state) noticeEl.dataset.state = state;
    if (noticeEl.textContent !== text) noticeEl.textContent = text;
}

function renderPageState(options, state = "saved") {
    const root = document.documentElement;
    if ((root.dataset.theme || "system") !== options.optionsTheme) {
        if (options.optionsTheme === "system") delete root.dataset.theme;
        else root.dataset.theme = options.optionsTheme;
    }
    const theme = OPTION_THEMES[options.optionsTheme];
    const themeButton = document.getElementById("optionsTheme");
    const themeLabel = `화면 테마: ${theme.label}. 누르면 ${theme.next}`;
    if (themeButton.title !== themeLabel) {
        themeButton.setAttribute("aria-label", themeLabel);
        themeButton.title = themeLabel;
        document.getElementById("optionsThemeIcon").setAttribute("d", theme.icon);
    }
    const changed = applyControlStates(options);
    renderNotice(state, changed);
    if (recorderStatusFolder !== options.videoRecorderFolder) renderRecorderFolderStatus(options.videoRecorderFolder);
    if (nonDefaultOnly.checked) applySearch(searchInput.value, options);
    else if (form.classList.contains("is-searching")) refreshSearchJumps();
}

function renderOptions(options, { state = "saved" } = {}) {
    const normalized = normalizeOptions(options);
    for (const [key, input] of optionByKey) setInputValue(input, normalized[key]);
    renderPageState(normalized, state);
    return normalized;
}

function syncNumberInputs(options) {
    for (const [key, input] of optionByKey) {
        if (input.type === "checkbox") continue;
        setInputValue(input, options[key]);
    }
}

function hideMessage() {
    clearTimeout(hideMessageTimer);
    hideMessageTimer = 0;
    const hadFocus = messageEl.contains(document.activeElement);
    messageEl.classList.remove("is-visible");
    messageEl.classList.add("hidden");
    if (hadFocus) (saveButton.disabled ? document.getElementById("settingsSearch") : saveButton)?.focus();
}

function showMessage(text, type = "success") {
    clearTimeout(hideMessageTimer);
    hideMessageTimer = 0;
    const hadFocus = messageEl.contains(document.activeElement);
    const copy = document.createElement("span");
    copy.className = "message-text";
    copy.textContent = text;
    messageEl.replaceChildren(copy);
    if (type === "error") {
        const dismiss = document.createElement("button");
        dismiss.type = "button";
        dismiss.className = "message-close";
        dismiss.setAttribute("aria-label", "오류 안내 닫기");
        dismiss.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>';
        dismiss.addEventListener("click", hideMessage);
        messageEl.append(dismiss);
    }
    messageEl.dataset.type = type;
    messageEl.classList.remove("hidden");
    messageEl.classList.add("is-visible");
    if (hadFocus) {
        const fallback = saveButton.disabled ? document.getElementById("settingsSearch") : saveButton;
        (messageEl.querySelector(".message-close") || fallback)?.focus({ preventScroll: true });
    }

    if (type !== "error") hideMessageTimer = setTimeout(hideMessage, 1800);
}

// The click fixes which options this save owns; edits made while it runs stay pending for the next save.
function createSaveSnapshot(normalized) {
    const owned = new Set(touchedOptionKeys);
    for (const key of OPTION_KEYS) {
        if (!Object.is(normalized[key], savedOptions?.[key])) owned.add(key);
    }
    // Writing one speed key could duplicate another stored key and reset all three, so they are saved together.
    if (playbackSpeedShortcutKeys.some((key) => owned.has(key))) {
        for (const key of playbackSpeedShortcutKeys) owned.add(key);
    }
    touchedOptionKeys.clear();
    return { draft: normalized, baseline: savedOptions, owned, conflicts: [], changesAfterRead: null };
}

function releaseSaveSnapshot(save) {
    if (activeSave === save) activeSave = null;
    markOptionsTouched(save.owned);
}

// Compares the click snapshot with the latest stored values read inside the settings lock.
function planSave(save, latestRaw) {
    const latest = normalizeOptions(latestRaw);
    const values = {};
    for (const key of OPTION_KEYS) {
        const stored = Object.hasOwn(latestRaw, key);
        if (!save.owned.has(key)) {
            // An option that was never stored is confirmed with its current effective value, as the full-form save did.
            if (!stored) values[key] = latest[key];
            continue;
        }
        if (stored && Object.is(latestRaw[key], save.draft[key])) continue;
        // Another writer changed an option the user also set here: the explicit choice wins and the message says so.
        const changedElsewhere = staleOwnedKeys.has(key) || !Object.is(latest[key], save.baseline?.[key]);
        if (changedElsewhere && !Object.is(latest[key], save.draft[key])) save.conflicts.push(key);
        values[key] = save.draft[key];
    }
    return { latest, values };
}

function finishSave(save, stored, message, error) {
    saveInFlight = false;
    if (error) {
        // Nothing was confirmed: keep the previous savedOptions and the user's ownership for an explicit retry.
        releaseSaveSnapshot(save);
        renderPageState(readOptionsFromForm(), "error");
        showMessage(OPTIONS_SAVE_ERROR_MESSAGE, "error");
        return;
    }
    if (activeSave === save) activeSave = null;

    // Fields not edited since the click follow the stored result, including values saved elsewhere meanwhile.
    // The speed keys follow it together unless the user picked one of them during the write.
    const current = readOptionsFromForm();
    const keepShortcuts = playbackSpeedShortcutKeys.some((key) => touchedOptionKeys.has(key));
    const keepKeywordRules = chatKeywordRuleKeys.some((key) => touchedOptionKeys.has(key));
    for (const key of OPTION_KEYS) {
        if (save.owned.has(key)) staleOwnedKeys.delete(key);
        const keep = playbackSpeedShortcutKeys.includes(key)
            ? keepShortcuts
            : chatKeywordRuleKeys.includes(key)
              ? keepKeywordRules ||
                chatKeywordRuleKeys.some((related) => !Object.is(current[related], save.draft[related]))
              : touchedOptionKeys.has(key) || !Object.is(current[key], save.draft[key]);
        if (!keep) setOptionValue(key, stored[key]);
    }
    savedOptions = stored;
    hideMessage();
    const conflictText = save.conflicts.length ? optionsSaveConflictMessage(save.conflicts.length) : "";
    const next = readOptionsFromForm();
    if (!areOptionsEqual(next, stored) || hasInvalidChatKeywords()) {
        renderPageState(next, "dirty");
        if (conflictText) showMessage(conflictText);
        return;
    }
    syncNumberInputs(stored);
    renderPageState(stored, "saved");
    const text = [message, conflictText].filter(Boolean).join(" ");
    if (text) showMessage(text);
}

function startSave(normalized, message, save = createSaveSnapshot(normalized)) {
    if (optionsLoadState !== "ready" || externalBusy) {
        releaseSaveSnapshot(save);
        return;
    }
    saveInFlight = true;
    activeSave = save;
    renderPageState(normalized, "saving");
    if (!storage) {
        finishSave(save, normalized, message);
        return;
    }
    void withOptionsStorageLock(
        () =>
            new Promise((resolve) =>
                // Re-read inside the lock so options this form did not set keep the newest stored value.
                storage.get(STORAGE_OPTION_KEYS, (data) => {
                    const readError = globalThis.chrome?.runtime?.lastError;
                    if (readError) {
                        resolve();
                        finishSave(save, null, message, readError);
                        return;
                    }
                    const latestRaw = data && typeof data === "object" ? data : {};
                    const { latest, values } = planSave(save, latestRaw);
                    if (!Object.keys(values).length) {
                        resolve();
                        finishSave(save, latest, message);
                        return;
                    }
                    save.changesAfterRead = {};
                    try {
                        storage.set(values, () => {
                            const error = globalThis.chrome?.runtime?.lastError;
                            resolve();
                            const stored = normalizeOptions({ ...latestRaw, ...values, ...save.changesAfterRead });
                            if (
                                error ||
                                !Object.hasOwn(values, "adVideoEnabled") ||
                                Object.is(latest.adVideoEnabled, values.adVideoEnabled)
                            ) {
                                finishSave(save, stored, message, error);
                                return;
                            }
                            const status = document.getElementById("adVideoStatus");
                            function finishAdVideoSave(result) {
                                if (status) {
                                    status.hidden = false;
                                    status.textContent =
                                        result?.ok && result.enabled !== values.adVideoEnabled
                                            ? "다른 화면에서 광고 설정 변경. 설정을 다시 열어 현재 값 확인."
                                            : result?.ok
                                              ? values.adVideoEnabled
                                                  ? "적용 준비 완료. 치지직 탭 새로고침."
                                                  : "동영상 광고 차단 꺼짐. 이미 적용된 차단은 치지직 탭 새로고침 후 해제."
                                              : "설정 저장 완료, 적용 준비 실패. 확장을 다시 로드한 뒤 설정 확인.";
                                }
                                // Changes saved elsewhere while the worker synced the ad registration are part of the
                                // stored result; the snapshot taken at the write callback would roll them back.
                                finishSave(
                                    save,
                                    normalizeOptions({ ...latestRaw, ...values, ...save.changesAfterRead }),
                                    message
                                );
                            }
                            if (!globalThis.chrome?.runtime?.sendMessage) {
                                finishAdVideoSave({ ok: false });
                                return;
                            }
                            try {
                                chrome.runtime.sendMessage({ type: "cheese-spanner:ad-video:sync" }, (result) => {
                                    const messageError = chrome.runtime.lastError;
                                    finishAdVideoSave(messageError ? null : result);
                                });
                            } catch (_) {
                                finishAdVideoSave(null);
                            }
                        });
                    } catch (error) {
                        resolve();
                        finishSave(save, null, message, error);
                    }
                })
            )
    ).catch((error) => finishSave(save, null, message, error));
}

// Other option pages, Chzzk pages (through the worker) and settings files change stored options while this
// form stays open. Untouched fields show the new value; a field the user set keeps the user's value.
function applyStoredOptionChanges(changes, areaName) {
    if (areaName !== "sync") return;
    if (initialOptionChanges) {
        for (const key of STORAGE_OPTION_KEYS) {
            if (Object.hasOwn(changes || {}, key)) initialOptionChanges.set(key, changes[key].newValue);
        }
        return;
    }
    if (optionsLoadState !== "ready" || !savedOptions) return;
    const changedKeys = OPTION_KEYS.filter((key) => Object.hasOwn(changes || {}, key));
    if (!changedKeys.length) return;
    const raw = { ...savedOptions };
    for (const key of changedKeys) {
        raw[key] = changes[key]?.newValue;
        if (activeSave?.changesAfterRead) activeSave.changesAfterRead[key] = changes[key]?.newValue;
    }
    const next = normalizeOptions(raw);
    if (areOptionsEqual(next, savedOptions)) return;
    const draft = readOptionsFromForm();
    // The three speed keys must stay distinct, so a change from elsewhere replaces all of them or none:
    // mixing it into keys the user set here could duplicate a key and reset all three on save.
    const shortcutsOwned = !externalBusy && playbackSpeedShortcutKeys.some((key) => isUserOwnedOption(key, draft));
    const keywordRulesOwned = !externalBusy && chatKeywordRuleKeys.some((key) => isUserOwnedOption(key, draft));
    for (const key of OPTION_KEYS) {
        if (Object.is(next[key], savedOptions[key])) continue;
        const owned = playbackSpeedShortcutKeys.includes(key)
            ? shortcutsOwned
            : chatKeywordRuleKeys.includes(key)
              ? keywordRulesOwned
              : !externalBusy && isUserOwnedOption(key, draft);
        if (!owned) setOptionValue(key, next[key]);
        else if (!Object.is(next[key], draft[key])) staleOwnedKeys.add(key);
    }
    savedOptions = next;
    const current = readOptionsFromForm();
    const state = saveInFlight
        ? "saving"
        : noticeEl.dataset.state === "error"
          ? "error"
          : areOptionsEqual(current, next) && !hasInvalidChatKeywords()
            ? "saved"
            : "dirty";
    renderPageState(current, state);
}

function commitSave(message) {
    if (externalBusy) return;
    if (optionsLoadState !== "ready") {
        if (optionsLoadState === "failed") {
            renderPageState(readOptionsFromForm(), "error");
            showMessage(OPTIONS_LOAD_BLOCKED_SAVE_MESSAGE, "error");
        }
        return;
    }

    const normalized = readOptionsFromForm();
    if (saveInFlight) return;

    if (savedOptions && areOptionsEqual(normalized, savedOptions)) {
        // The form already shows the stored values, so no earlier control choice remains pending.
        touchedOptionKeys.clear();
        staleOwnedKeys.clear();
        syncNumberInputs(normalized);
        renderPageState(normalized, "saved");
        if (message) showMessage(message);
        return;
    }

    startSave(normalized, message);
}

function requestOptionalPermissions(spec, callback) {
    const permissions = globalThis.chrome?.permissions;
    // 권한 API가 없는 환경(테스트, 구형 브라우저)에서는 기존처럼 그대로 저장한다.
    if (typeof permissions?.request !== "function") {
        callback(!spec.permissions?.includes("notifications"));
        return;
    }
    permissions.request(spec, (granted) => {
        // 사용자가 팝업에서 거부해도 lastError가 남을 수 있어 읽어서 경고를 지운다.
        const error = globalThis.chrome?.runtime?.lastError;
        callback(!error && Boolean(granted));
    });
}

// A bundled permissions.request is all-or-nothing. After a denial, keep the features whose own permission is
// already held and report only the rest as denied.
function filterUnheldPermissionKeys(keys, callback) {
    const permissions = globalThis.chrome?.permissions;
    if (typeof permissions?.contains !== "function") {
        callback(keys);
        return;
    }
    const remaining = [];
    let pending = keys.length;
    if (!pending) {
        callback(remaining);
        return;
    }
    for (const key of keys) {
        const spec =
            key === "liveStartNotificationsEnabled"
                ? { permissions: ["notifications"] }
                : key === "videoRecorderFolder"
                  ? DOWNLOADS_PERMISSION
                  : PREVIEW_HOST_PERMISSION;
        permissions.contains(spec, (held) => {
            void globalThis.chrome?.runtime?.lastError;
            if (!held) remaining.push(key);
            if (--pending === 0) callback(keys.filter((item) => remaining.includes(item)));
        });
    }
}

function getOptionInput(target) {
    const input = target instanceof Element ? target.closest("[data-option]") : null;
    return input && optionByKey.get(input.dataset.option) === input ? input : null;
}

function optionCaption(label) {
    return (label.querySelector("strong") || label.querySelector("span") || label).textContent.trim();
}

function renderFormChanges() {
    const normalized = readOptionsFromForm();
    renderPageState(
        normalized,
        areOptionsEqual(normalized, savedOptions) && !hasInvalidChatKeywords() ? "saved" : "dirty"
    );
    return normalized;
}

function needsFolderPermission(options) {
    return options.videoRecorderFolder !== "" && options.videoRecorderFolder !== savedOptions?.videoRecorderFolder;
}

function permissionDeniedMessage(deniedKeys, draft) {
    if (!deniedKeys.length) return "권한 요청 실패로 저장 중단. 잠시 후 다시 시도.";
    const unchecked = [];
    const kept = [];
    for (const key of deniedKeys) {
        if (key === "videoRecorderFolder") continue;
        (draft[key] ? kept : unchecked).push(optionCaption(optionByKey.get(key).labels[0]));
    }
    const downloads = deniedKeys.includes("videoRecorderFolder");
    const parts = [downloads ? "다운로드 권한 거부로 저장 중단." : "권한 거부로 저장 중단."];
    if (unchecked.length) parts.push(`권한이 없는 ${unchecked.join("·")} 선택 해제.`);
    if (kept.length) parts.push(`${kept.join("·")} 권한 없음. 이후 변경한 선택은 유지.`);
    if (downloads && needsFolderPermission(draft))
        parts.push("녹화 저장 폴더를 비우거나 이전 값으로 되돌린 뒤 저장. 그대로 저장하면 다운로드 권한 다시 요청.");
    return parts.join(" ");
}

function saveCurrentOptions() {
    if (optionsLoadState !== "ready" || saveInFlight || externalBusy) return;
    if (hasInvalidChatKeywords()) {
        showMessage("숨길 문구는 최대 50개, 한 문구 100자, 전체 2,000자", "error");
        document.getElementById("chatKeywordFilterWords").focus();
        return;
    }
    // normalizeOptions would silently replace duplicate speed keys with the defaults; keep the edit pending instead.
    const shortcutCodes = playbackSpeedShortcutInputs.map(getInputValue);
    if (new Set(shortcutCodes).size < shortcutCodes.length) {
        showMessage(SHORTCUT_KEY_DUPLICATE_MESSAGE, "error");
        return;
    }

    const normalized = readOptionsFromForm();
    const newlyEnabledMedia = ["followingPreviewTooltipEnabled", "liveMultiviewEnabled"].filter(
        (key) => normalized[key] && !savedOptions?.[key]
    );
    const needsNotifications = normalized.liveStartNotificationsEnabled;
    // A newly chosen recording folder asks for the downloads permission in this same click.
    const needsDownloads = needsFolderPermission(normalized);
    if (newlyEnabledMedia.length || needsNotifications || needsDownloads) {
        const permissionNames = [
            ...(needsNotifications ? ["notifications"] : []),
            ...(needsDownloads ? ["downloads"] : []),
        ];
        const permissionSpec = {
            ...(newlyEnabledMedia.length ? PREVIEW_HOST_PERMISSION : {}),
            ...(permissionNames.length ? { permissions: permissionNames } : {}),
        };
        const save = createSaveSnapshot(normalized);
        saveInFlight = true;
        activeSave = save;
        renderPageState(normalized, "saving");
        requestOptionalPermissions(permissionSpec, (granted) => {
            if (!granted) {
                const requestedKeys = [
                    ...newlyEnabledMedia,
                    ...(needsNotifications ? ["liveStartNotificationsEnabled"] : []),
                    ...(needsDownloads ? ["videoRecorderFolder"] : []),
                ];
                filterUnheldPermissionKeys(requestedKeys, (deniedKeys) => {
                    saveInFlight = false;
                    for (const key of deniedKeys) {
                        // Leave the typed folder and edits made after the request alone.
                        if (key === "videoRecorderFolder" || touchedOptionKeys.has(key)) continue;
                        if (!save.baseline[key]) {
                            // A cancelled opt-in must not later overwrite another window's saved choice.
                            save.owned.delete(key);
                            staleOwnedKeys.delete(key);
                            setOptionValue(key, savedOptions[key]);
                        } else setOptionValue(key, false);
                    }
                    releaseSaveSnapshot(save);
                    const draft = renderFormChanges();
                    showMessage(permissionDeniedMessage(deniedKeys, draft), "error");
                });
                return;
            }
            if (needsDownloads) renderRecorderFolderStatus(recorderStatusFolder);
            startSave(normalized, "설정 저장 완료.", save);
        });
        return;
    }

    commitSave("설정 저장 완료.");
}

// 검색창이나 숫자 입력에서 Enter를 눌러도 페이지가 다시 로드되지 않게 한다.
form.addEventListener("submit", (event) => {
    event.preventDefault();
});

form.addEventListener("keydown", (event) => {
    const input = getOptionInput(event.target);
    if (!isShortcutCodeInput(input) || event.code === "Tab") return;

    if (optionsLoadState !== "ready" || externalBusy || input.disabled || event.repeat || event.isComposing) return;
    if (event.code === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        input.blur();
        return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (!isPlaybackSpeedShortcutCode(event.code)) {
        showMessage(SHORTCUT_KEY_UNAVAILABLE_MESSAGE, "error");
        return;
    }

    event.preventDefault();
    event.stopPropagation();

    const duplicateShortcut = optionInputs.some(
        (candidate) => isShortcutCodeInput(candidate) && candidate !== input && getInputValue(candidate) === event.code
    );
    if (duplicateShortcut) {
        showMessage(SHORTCUT_KEY_DUPLICATE_MESSAGE, "error");
        return;
    }

    setInputValue(input, event.code);
    markOptionsTouched([input.dataset.option]);
    renderFormChanges();
});

form.addEventListener("input", (event) => {
    if (optionsLoadState !== "ready" || externalBusy) return;
    const input = getOptionInput(event.target);
    // 체크박스는 change에서 한 번만 처리한다.
    if (!input || input.type === "checkbox") return;
    resumeRangeStep(input);
    markOptionsTouched([input.dataset.option]);
    if (input.dataset.option === "chatKeywordFilterWords" && !hasInvalidChatKeywords()) updateChatKeywordExactWords();
    syncRangeLabel(input);
    renderFormChanges();
});

form.addEventListener("change", (event) => {
    if (optionsLoadState !== "ready" || externalBusy) return;
    const rule = event.target.closest?.("#chatKeywordRules select");
    if (rule) {
        if (rule.disabled) return;
        const exactWords = [...document.querySelectorAll("#chatKeywordRules select")]
            .filter((select) => select.value === "exact")
            .map((select) => select.dataset.keywordPhrase)
            .join("\n");
        setOptionValue("chatKeywordFilterExactWords", exactWords);
        markOptionsTouched(["chatKeywordFilterExactWords"]);
        renderFormChanges();
        return;
    }
    const input = getOptionInput(event.target);
    if (!input) return;
    resumeRangeStep(input);
    markOptionsTouched([input.dataset.option]);
    if (input.type !== "checkbox" && !(input.dataset.option === "chatKeywordFilterWords" && hasInvalidChatKeywords())) {
        // 범위를 벗어난 값은 입력을 마친 시점에 보정값을 되돌려 보여준다.
        const normalized = readOptionsFromForm();
        setInputValue(input, normalized[input.dataset.option]);
    }
    if (input.dataset.option === "chatKeywordFilterWords" && !hasInvalidChatKeywords()) updateChatKeywordExactWords();
    renderFormChanges();
});

saveButton.addEventListener("click", saveCurrentOptions);
// The appearance control lives in the header, outside the form's event subtree.
document.getElementById("optionsTheme").addEventListener("click", (event) => {
    if (optionsLoadState !== "ready" || externalBusy) return;
    const themes = ["system", "light", "dark"];
    const button = event.currentTarget;
    button.value = themes[(themes.indexOf(button.value) + 1) % themes.length];
    markOptionsTouched([button.dataset.option]);
    renderFormChanges();
});

compressorPreset.addEventListener("change", () => {
    if (compressorPreset.disabled || !Object.hasOwn(compressorPresets, compressorPreset.value)) return;
    for (const [key, value] of Object.entries(compressorPresets[compressorPreset.value])) setOptionValue(key, value);
    markOptionsTouched(compressorKeys);
    renderFormChanges();
});

shortcutResetButton.addEventListener("click", () => {
    if (optionsLoadState !== "ready" || saveInFlight || externalBusy || shortcutResetButton.disabled) return;
    for (const input of playbackSpeedShortcutInputs) {
        setInputValue(input, DEFAULT_OPTIONS[input.dataset.option]);
    }
    markOptionsTouched(playbackSpeedShortcutKeys);
    hideMessage();
    renderFormChanges();
});

discardButton.addEventListener("click", () => {
    if (optionsLoadState !== "ready" || saveInFlight || externalBusy || !savedOptions) return;
    const hadFocus = document.activeElement === discardButton;
    touchedOptionKeys.clear();
    staleOwnedKeys.clear();
    renderOptions(savedOptions);
    hideMessage();
    if (hadFocus) document.querySelector('.tab[aria-selected="true"]')?.focus({ preventScroll: true });
});

headerMenu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !headerMenu.open) return;
    event.preventDefault();
    headerMenu.open = false;
    headerMenu.querySelector("summary").focus();
});
headerMenu.addEventListener("focusout", (event) => {
    if (headerMenu.open && event.relatedTarget && !headerMenu.contains(event.relatedTarget)) headerMenu.open = false;
});
document.addEventListener("click", (event) => {
    if (headerMenu.open && !headerMenu.contains(event.target)) headerMenu.open = false;
});

resetButton.addEventListener("click", () => {
    if (optionsLoadState !== "ready" || saveInFlight || externalBusy) return;
    if (!window.confirm("모든 설정을 기본값으로 복원? 직접 지정한 키와 수치도 초기화.")) return;
    headerMenu.open = false;
    headerMenu.querySelector("summary").focus();
    renderOptions(DEFAULT_OPTIONS);
    // Restoring defaults is an explicit choice for every option, including ones changed elsewhere meanwhile.
    markOptionsTouched(OPTION_KEYS);
    commitSave("기본값 복원 완료");
});

// Recording folder: say where the next file goes and offer the downloads permission when a folder needs it.
const recorderPermissionButton = document.getElementById("videoRecorderPermission");
const recorderPermissionStatus = document.getElementById("videoRecorderPermissionStatus");
let recorderStatusRevision = 0;
let recorderStatusFolder = null;

function renderRecorderFolderStatus(folder) {
    if (!recorderPermissionButton || !recorderPermissionStatus) return;
    recorderStatusFolder = folder;
    const revision = ++recorderStatusRevision;
    const show = (text, needsPermission) => {
        if (revision !== recorderStatusRevision) return;
        if (recorderPermissionStatus.textContent !== text) recorderPermissionStatus.textContent = text;
        if (recorderPermissionButton.hidden === needsPermission) recorderPermissionButton.hidden = !needsPermission;
    };
    if (!folder) {
        show("", false);
        return;
    }
    const permissions = globalThis.chrome?.permissions;
    if (typeof permissions?.contains !== "function") {
        show(`다운로드 폴더 안의 ‘${folder}’ 폴더에 저장`, false);
        return;
    }
    permissions.contains(DOWNLOADS_PERMISSION, (held) => {
        const granted = !globalThis.chrome?.runtime?.lastError && held === true;
        show(
            granted ? `다운로드 폴더 안의 ‘${folder}’ 폴더에 저장` : "다운로드 권한이 없어 기본 다운로드 폴더에 저장",
            !granted
        );
    });
}

recorderPermissionButton?.addEventListener("click", () => {
    if (recorderPermissionButton.disabled) return;
    requestOptionalPermissions(DOWNLOADS_PERMISSION, (granted) => {
        if (!granted) showMessage("다운로드 권한 거부. 녹화 파일은 기본 다운로드 폴더에 저장.", "error");
        if (recorderStatusFolder) renderRecorderFolderStatus(recorderStatusFolder);
    });
});
for (const event of [globalThis.chrome?.permissions?.onAdded, globalThis.chrome?.permissions?.onRemoved]) {
    event?.addListener?.(() => {
        if (recorderStatusFolder) renderRecorderFolderStatus(recorderStatusFolder);
    });
}

if (storage) {
    renderNotice("loading");
    applyControlStates(readOptionsFromForm());
    if (storage?.onChanged?.addListener) {
        storage.onChanged.addListener((changes) => applyStoredOptionChanges(changes, "sync"));
    } else {
        globalThis.chrome?.storage?.onChanged?.addListener?.(applyStoredOptionChanges);
    }
    function finishOptionsLoad(data, error) {
        const changes = initialOptionChanges;
        initialOptionChanges = null;
        if (error) {
            optionsLoadState = "failed";
            renderOptions(DEFAULT_OPTIONS, { state: "error" });
            showMessage(OPTIONS_LOAD_ERROR_MESSAGE, "error");
            return;
        }
        optionsLoadState = "ready";
        const current = { ...data };
        for (const [key, value] of changes) {
            if (value === undefined) delete current[key];
            else current[key] = value;
        }
        savedOptions = renderOptions(current);
        migrateLegacyChatToolsOption(current, savedOptions);
    }
    void withOptionsStorageLock(() => {
        initialOptionChanges = new Map();
        return new Promise((resolve) =>
            storage.get(STORAGE_OPTION_KEYS, (data) => {
                const error = globalThis.chrome?.runtime?.lastError;
                resolve();
                finishOptionsLoad(data, error);
            })
        );
    }).catch((error) => finishOptionsLoad(null, error));
} else {
    savedOptions = renderOptions(DEFAULT_OPTIONS);
}

// Keyboard path for the mouse-only size boundaries: clear the profile-local choices under the settings lock.
resetPanelSizesButton?.addEventListener("click", () => {
    const local = globalThis.chrome?.storage?.local;
    const keys = Object.values(globalThis.CheeseSpannerSettingsBackup?.PANEL_KEYS || {});
    if (typeof local?.set !== "function" || !keys.length) {
        showMessage("저장한 크기 초기화 실패. 잠시 후 다시 시도.", "error");
        return;
    }
    resetPanelSizesButton.disabled = true;
    void withOptionsStorageLock(
        () =>
            new Promise((resolve) =>
                local.set(Object.fromEntries(keys.map((key) => [key, null])), () => {
                    const error = globalThis.chrome?.runtime?.lastError;
                    resolve();
                    resetPanelSizesButton.disabled = false;
                    if (error) showMessage("저장한 크기 초기화 실패. 잠시 후 다시 시도.", "error");
                    else showMessage("크기 초기화 완료. 새로 여는 치지직 화면부터 기본 크기 적용.");
                })
            )
    ).catch(() => {
        resetPanelSizesButton.disabled = false;
        showMessage("저장한 크기 초기화 실패. 잠시 후 다시 시도.", "error");
    });
});

function reloadSavedOptions() {
    return new Promise((resolve) => {
        if (!storage || saveInFlight) {
            resolve(false);
            return;
        }
        const baseline = savedOptions;
        void withOptionsStorageLock(
            () =>
                new Promise((done) =>
                    storage.get(STORAGE_OPTION_KEYS, (data) => {
                        const error = globalThis.chrome?.runtime?.lastError;
                        done();
                        if (error) {
                            resolve(false);
                            return;
                        }
                        const next = normalizeOptions(data);
                        const draft = readOptionsFromForm();
                        // Keep fields changed while the read was in flight; refresh every untouched field.
                        const merged = { ...next };
                        for (const key of OPTION_KEYS) {
                            if (baseline && !Object.is(draft[key], baseline[key])) {
                                merged[key] = draft[key];
                                if (!Object.is(next[key], baseline[key])) staleOwnedKeys.add(key);
                                continue;
                            }
                            touchedOptionKeys.delete(key);
                            staleOwnedKeys.delete(key);
                        }
                        optionsLoadState = "ready";
                        savedOptions = next;
                        renderOptions(merged, { state: areOptionsEqual(merged, next) ? "saved" : "dirty" });
                        resolve(true);
                    })
                )
        ).catch(() => resolve(false));
    });
}

function setExternalBusy(value) {
    externalBusy = Boolean(value);
    // A settings file takes over only a form without unsaved edits; it decides every option it restores.
    if (externalBusy) {
        touchedOptionKeys.clear();
        staleOwnedKeys.clear();
    }
    applyControlStates(readOptionsFromForm());
}

// The settings file UI (optionsSettingsBackup.js) reads page state, locks editing during a restore and asks for a reload.
globalThis.CheeseSpannerOptionsPage = Object.freeze({
    isReady: () => optionsLoadState === "ready" && !saveInFlight && !externalBusy,
    hasUnsavedChanges: () =>
        optionsLoadState === "ready" &&
        !!savedOptions &&
        (!areOptionsEqual(readOptionsFromForm(), savedOptions) || hasInvalidChatKeywords()),
    setExternalBusy,
    reloadSavedOptions,
    hideMessage,
    showMessage,
});

const versionBadge = document.getElementById("versionBadge");
const manifestVersion = globalThis.chrome?.runtime?.getManifest?.()?.version;
if (versionBadge && manifestVersion) {
    versionBadge.textContent = `v${manifestVersion}`;
    versionBadge.hidden = false;
}

const tabButtons = Array.from(document.querySelectorAll(".tab"));
const tabSections = Array.from(form.querySelectorAll(".settings-card"));
const tabBar = document.querySelector(".tab-bar");
const categoryPicker = document.getElementById("categoryPicker");
const pickerWrap = categoryPicker.parentElement;
const filterTools = form.querySelector(".filter-tools");
const LAST_TAB_STORAGE_KEY = globalThis.CheeseSpannerLegacyIdentifiers.options.lastTabId;
const LEGACY_LAST_TAB_STORAGE_KEY = globalThis.CheeseSpannerLegacyIdentifiers.options.lastTabIndex;
const LEGACY_TAB_IDS = ["player", "history", "chat", "appearance", "broadcast-time", "vod", "explore", "live-start"];
const reducedTabMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
let tabScrollTarget = null;

// 브라우저의 Tab 자동 스크롤이 끝난 뒤에도 고정 막대 밑에 남은 초점만 보정한다.
// 검색 바로가기와 포인터 조작은 각자의 이동 방식을 유지한다.
document.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
    requestAnimationFrame(() => {
        const field = document.activeElement;
        if (event.defaultPrevented || !field?.closest(".settings-card")) return;
        const rect = field.getBoundingClientRect();
        if (!rect.height) return;
        const top = form.querySelector(".settings-toolbar").getBoundingClientRect().bottom + 8;
        const bottom = saveButton.closest(".save-row").getBoundingClientRect().top - 8;
        if (bottom <= top) return;
        let delta = 0;
        if (rect.top < top) delta = rect.top - top;
        else if (rect.bottom > bottom) delta = Math.min(rect.bottom - bottom, rect.top - top);
        if (delta) window.scrollBy({ top: delta, behavior: "instant" });
    });
});

function tabScrollBehavior(animate = true) {
    return animate && !reducedTabMotion?.matches ? "smooth" : "instant";
}

function tabScrollBounds() {
    const max = Math.max(0, tabBar.scrollWidth - tabBar.clientWidth);
    return getComputedStyle(tabBar).direction === "rtl" ? { min: -max, max: 0 } : { min: 0, max };
}

function scrollTabBar(left, animate = true) {
    const bounds = tabScrollBounds();
    const target = Math.max(bounds.min, Math.min(bounds.max, left));
    if (typeof tabBar.scrollTo !== "function") {
        tabScrollTarget = null;
        tabBar.scrollLeft = target;
        return;
    }
    const behavior = tabScrollBehavior(animate);
    tabScrollTarget = behavior === "smooth" && Math.abs(target - tabBar.scrollLeft) > 0.5 ? target : null;
    tabBar.scrollTo({ left: target, behavior });
}

function stopTabScroll() {
    if (tabScrollTarget === null) return;
    tabScrollTarget = null;
    tabBar.scrollTo?.({ left: tabBar.scrollLeft, behavior: "instant" });
}

tabBar?.addEventListener("scrollend", () => {
    tabScrollTarget = null;
});
tabBar?.addEventListener("pointerdown", stopTabScroll);
window.addEventListener("pagehide", stopTabScroll);
reducedTabMotion?.addEventListener("change", () => {
    if (reducedTabMotion.matches && tabScrollTarget !== null) scrollTabBar(tabScrollTarget, false);
});

function readStoredTabIndex() {
    try {
        const storedId = window.localStorage.getItem(LAST_TAB_STORAGE_KEY);
        const currentIndex = tabButtons.findIndex((button) => button.dataset.tab === storedId);
        if (currentIndex >= 0) return currentIndex;
        const legacyIndex = window.localStorage.getItem(LEGACY_LAST_TAB_STORAGE_KEY);
        const legacyId = /^[0-7]$/.test(legacyIndex ?? "") ? LEGACY_TAB_IDS[Number(legacyIndex)] : "player";
        const migratedIndex = tabButtons.findIndex((button) => button.dataset.tab === legacyId);
        return migratedIndex >= 0 ? migratedIndex : 0;
    } catch {
        return 0;
    }
}

function storeTabIndex(index) {
    try {
        window.localStorage.setItem(LAST_TAB_STORAGE_KEY, tabButtons[index].dataset.tab);
    } catch {
        // 저장소를 쓸 수 없으면 마지막 탭 기억만 건너뛴다.
    }
}

function alignTabPanel(index) {
    const section = tabSections[index];
    if (!section || window.scrollY <= 0 || typeof window.scrollTo !== "function") return;

    const toolbar = document.querySelector(".settings-toolbar");
    const toolbarHeight =
        toolbar && getComputedStyle(toolbar).position === "sticky" ? toolbar.getBoundingClientRect().height : 0;
    const sectionTop = section.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: Math.max(0, sectionTop - toolbarHeight - 8), behavior: tabScrollBehavior() });
}

function revealTab(button, animate) {
    if (!tabBar || !button || tabBar.scrollWidth <= tabBar.clientWidth) return;
    const barRect = tabBar.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    // Scroll only the category strip so restoring a tab does not move the page.
    if (buttonRect.left < barRect.left + 4)
        scrollTabBar(tabBar.scrollLeft + buttonRect.left - barRect.left - 4, animate);
    else if (buttonRect.right > barRect.right - 4)
        scrollTabBar(tabBar.scrollLeft + buttonRect.right - barRect.right + 4, animate);
    else stopTabScroll();
}

function activateTab(index, { focus = false, align = false } = {}) {
    categoryPicker.selectedIndex = index;
    tabButtons.forEach((btn, i) => {
        const active = i === index;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
        btn.tabIndex = active ? 0 : -1;
        if (active && focus) btn.focus({ preventScroll: true });
    });
    tabSections.forEach((sec, i) => sec.classList.toggle("is-active", i === index));
    revealTab(tabButtons[index], focus || align);
    storeTabIndex(index);
    if (align) alignTabPanel(index);
}

// Measure against the full row, including the space the picker would give back.
function fitCategoryTabs() {
    if (!tabBar.clientWidth || !filterTools.clientWidth) return;
    const fits = tabBar.scrollWidth <= filterTools.clientWidth;
    if (pickerWrap.hidden !== fits) pickerWrap.hidden = fits;
    revealTab(tabButtons[categoryPicker.selectedIndex], false);
}

for (const button of tabButtons) {
    const option = new Option(button.textContent.trim(), button.dataset.tab);
    const icon = button.querySelector("svg");
    if (icon && globalThis.CSS?.supports("appearance", "base-select")) option.prepend(icon.cloneNode(true));
    categoryPicker.add(option);
}
categoryPicker.addEventListener("change", () => {
    const index = categoryPicker.selectedIndex;
    if (index < 0) return;
    clearSearch();
    activateTab(index, { align: true });
});
if (typeof ResizeObserver === "function") {
    new ResizeObserver(fitCategoryTabs).observe(tabBar);
}
document.fonts?.ready.then(fitCategoryTabs);

tabButtons.forEach((btn, i) => {
    btn.addEventListener("click", () => {
        clearSearch();
        activateTab(i, { align: true });
    });
});

tabBar?.addEventListener("keydown", (event) => {
    const currentIndex = tabButtons.indexOf(document.activeElement);
    if (currentIndex < 0) return;

    let nextIndex = null;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabButtons.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabButtons.length - 1;
    if (nextIndex === null) return;

    event.preventDefault();
    clearSearch();
    activateTab(nextIndex, { focus: true, align: true });
});

tabBar?.addEventListener(
    "wheel",
    (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
            stopTabScroll();
            return;
        }
        const maxScroll = tabBar.scrollWidth - tabBar.clientWidth;
        if (maxScroll <= 0 || !event.deltaY) return;
        const step =
            event.deltaMode === 1
                ? parseFloat(getComputedStyle(tabBar).lineHeight) || 16
                : event.deltaMode === 2
                  ? tabBar.clientWidth
                  : 1;
        const bounds = tabScrollBounds();
        const direction = bounds.min < 0 ? -1 : 1;
        const next = Math.max(
            bounds.min,
            Math.min(bounds.max, (tabScrollTarget ?? tabBar.scrollLeft) + event.deltaY * step * direction)
        );
        if (Math.abs(next - tabBar.scrollLeft) < 0.5 && tabScrollTarget === null) return;
        event.preventDefault();
        if (next === tabScrollTarget) return;
        scrollTabBar(next);
    },
    { passive: false }
);

if (tabButtons.length) activateTab(readStoredTabIndex());

const searchInput = document.getElementById("settingsSearch");
const searchJump = document.getElementById("settingsSearchJump");
const searchJumpSummary = searchJump.querySelector("summary");
const nonDefaultList = document.getElementById("nonDefaultList");
const jumpList = searchJump.querySelector(".search-jump-list");
let searchCandidates = [];
let firstSearchSection = null;
let highlightedRow = null;
let highlightTimer = 0;
const searchEmptyEl = document.getElementById("searchEmpty");
const searchStatusEl = document.getElementById("searchStatus");
const optionGroups = Array.from(form.querySelectorAll(".option-group"));
let searchOpenSnapshot = null;
const groupStateStorage = globalThis.chrome?.storage?.local;
const groupStorageKey = (id) => `${globalThis.CheeseSpannerLegacyIdentifiers.local.groupOpenPrefix}${id}`;
const legacyGroupSources = {
    "player-view": ["player-live-display", "player-multiview", "player-zoom"],
    "appearance-page": ["header-buttons", "explore-sidebar"],
    "appearance-player": ["player-live-display"],
    "appearance-blocking": ["player-ads", "popup-adblock"],
    "search-video": ["search-basic", "search-comments"],
    "explore-following": ["explore-channel", "explore-sidebar", "explore-refresh"],
    "explore-presets": ["explore-presets-followers", "explore-presets-views", "explore-presets-duration"],
};
const legacyOpenGroups = new Set([
    "header-buttons",
    "explore-sidebar",
    "popup-adblock",
    "search-basic",
    "explore-channel",
]);
const groupStates = new Map(
    optionGroups.map((group) => [
        group,
        {
            key: groupStorageKey(group.dataset.optionGroup),
            sources: (legacyGroupSources[group.dataset.optionGroup] || []).map((id) => ({
                key: groupStorageKey(id),
                open: legacyOpenGroups.has(id),
            })),
            open: group.open,
            changed: false,
        },
    ])
);

function restoredGroupOpen(state, stored) {
    if (typeof stored?.[state.key] === "boolean") return stored[state.key];
    if (!state.sources.some((source) => typeof stored?.[source.key] === "boolean")) return undefined;
    // 일부만 기억된 예전 묶음은 나머지 출처의 당시 기본값과 함께 해석한다.
    return state.sources.some((source) =>
        typeof stored?.[source.key] === "boolean" ? stored[source.key] : source.open
    );
}

function setGroupOpen(group, open) {
    // details의 toggle은 비동기로 전달되므로 검색·복원으로 바꾼 상태를 먼저 기록한다.
    groupStates.get(group).open = open;
    group.open = open;
}

function rememberGroupOpen(group) {
    const state = groupStates.get(group);
    if (state.open === group.open) return;
    state.open = group.open;
    state.changed = true;
    if (searchOpenSnapshot) {
        if (group.open) searchOpenSnapshot.add(group);
        else searchOpenSnapshot.delete(group);
    }
    try {
        groupStateStorage?.set({ [state.key]: group.open }, () => {
            const error = globalThis.chrome?.runtime?.lastError;
            if (error) console.warn("[CheeseSpanner] 옵션 묶음 상태 저장 실패:", error.message);
        });
    } catch (error) {
        console.warn("[CheeseSpanner] 옵션 묶음 상태 저장 실패:", error);
    }
}

for (const group of optionGroups) {
    group.addEventListener("toggle", () => rememberGroupOpen(group));
}
// 팝업을 바로 닫거나 검색을 시작해도 아직 전달되지 않은 사용자 toggle을 보존한다.
window.addEventListener("pagehide", () => optionGroups.forEach(rememberGroupOpen));
try {
    groupStateStorage?.get(
        [
            ...new Set(
                Array.from(groupStates.values()).flatMap((state) => [
                    state.key,
                    ...state.sources.map((source) => source.key),
                ])
            ),
        ],
        (stored) => {
            const error = globalThis.chrome?.runtime?.lastError;
            if (error) {
                console.warn("[CheeseSpanner] 옵션 묶음 상태 불러오기 실패:", error.message);
                return;
            }
            for (const [group, state] of groupStates) {
                rememberGroupOpen(group);
                const open = restoredGroupOpen(state, stored);
                if (state.changed || typeof open !== "boolean") continue;
                if (searchOpenSnapshot) {
                    if (open) searchOpenSnapshot.add(group);
                    else searchOpenSnapshot.delete(group);
                } else {
                    setGroupOpen(group, open);
                }
            }
        }
    );
} catch (error) {
    console.warn("[CheeseSpanner] 옵션 묶음 상태 불러오기 실패:", error);
}

function normalizeSearchText(text) {
    return String(text).toLowerCase().replace(/\s+/g, "");
}

// 접이식 그룹 안에서는 각 행·수치 묶음을 개별 검색 단위로 유지한다.
const searchUnits = tabSections.flatMap((section) => {
    const heading = section.querySelector(".section-heading");
    const category = heading.querySelector("h2").textContent.trim();
    const headingText = normalizeSearchText(category);
    return Array.from(section.children)
        .filter((child) => child !== heading)
        .flatMap((element) => {
            if (!element.matches(".option-group")) return [{ element, subheading: null }];
            const body = Array.from(element.children).find((child) => child.classList.contains("option-group-body"));
            let subheading = null;
            return body
                ? Array.from(body.children, (element) => {
                      if (element.matches(".option-subheading")) subheading = element;
                      return { element, subheading };
                  })
                : [];
        })
        .map(({ element, subheading }) => {
            const controls = Array.from(element.querySelectorAll("[data-option]"));
            const optionKeys = controls.map((control) => control.dataset.option);
            const jumpTargets = controls.flatMap((control) => {
                const label = control.labels?.[0];
                if (control.type === "hidden" || !label) return [];
                const caption = optionCaption(label);
                const aliases = (label.dataset.searchAliases || "").split(/\s+/).filter(Boolean);
                const fields = [caption, control.dataset.option, ...aliases].map(normalizeSearchText);
                return [{ control, label, caption, category, aliases, fields }];
            });
            const dependencyNodes = element.matches("[data-depends-on]")
                ? [element, ...element.querySelectorAll("[data-depends-on]")]
                : Array.from(element.querySelectorAll("[data-depends-on]"));
            const dependencyKeys = [
                ...new Set(
                    dependencyNodes.flatMap((node) =>
                        String(node.dataset.dependsOn || "")
                            .split(/\s+/)
                            .filter(Boolean)
                    )
                ),
            ];
            const group = element.closest(".option-group");
            const groupText = normalizeSearchText(
                `${group?.firstElementChild?.textContent || ""} ${group?.dataset.searchTerms || ""}`
            );
            return {
                dependencyKeys,
                element,
                group,
                groupText,
                headingText,
                optionKeys,
                jumpTargets,
                section,
                subheading,
                subheadingText: normalizeSearchText(
                    `${subheading?.textContent || ""} ${subheading?.dataset.searchTerms || ""}`
                ),
                text: normalizeSearchText(
                    `${element.textContent} ${element.dataset.searchTerms || ""} ${optionKeys.join(" ")} ${jumpTargets.flatMap((target) => target.aliases).join(" ")}`
                ),
            };
        });
});

const searchUnitByOptionKey = new Map();
const searchUnitByElement = new Map(searchUnits.map((unit) => [unit.element, unit]));
for (const unit of searchUnits) {
    for (const optionKey of unit.optionKeys) searchUnitByOptionKey.set(optionKey, unit);
    // A search for a control should keep its explanation, even when only the control's name matched.
    unit.helpUnits = unit.jumpTargets
        .flatMap(({ control }) => control.getAttribute("aria-describedby")?.split(/\s+/) || [])
        .map((id) => searchUnitByElement.get(document.getElementById(id)))
        .filter((help) => help?.element.matches(".setting-note"));
}

function includeSearchContext(directMatches) {
    const visibleUnits = new Set(directMatches);

    // 정적 소제목과 그 아래 설정·설명을 같은 문맥으로 유지한다.
    for (const unit of directMatches) {
        const wholeGroup = unit.group?.hasAttribute("data-search-together");
        if (!unit.subheading && !unit.element.matches(".setting-note") && !wholeGroup) continue;
        for (const candidate of searchUnits) {
            const sameContext = wholeGroup
                ? candidate.group === unit.group
                : unit.subheading
                  ? candidate.subheading === unit.subheading
                  : unit.group
                    ? candidate.group === unit.group
                    : candidate.section === unit.section;
            if (sameContext) visibleUnits.add(candidate);
        }
    }

    // 비활성화된 세부 설정을 검색해도 상위 토글을 켤 수 있도록 의존 관계를 끝까지 따라간다.
    const pending = [...visibleUnits];
    for (let index = 0; index < pending.length; index += 1) {
        const headingUnit = searchUnitByElement.get(pending[index].subheading);
        if (headingUnit) visibleUnits.add(headingUnit);
        for (const help of pending[index].helpUnits) visibleUnits.add(help);
        for (const optionKey of pending[index].dependencyKeys) {
            const masterUnit = searchUnitByOptionKey.get(optionKey);
            if (!masterUnit || visibleUnits.has(masterUnit)) continue;
            visibleUnits.add(masterUnit);
            pending.push(masterUnit);
        }
    }

    // 여러 수치 묶음이 공유하는 안내는 해당 그룹의 검색 결과와 함께 남긴다.
    const visibleGroups = new Set(Array.from(visibleUnits, (unit) => unit.group));
    for (const unit of searchUnits) {
        if (unit.group && visibleGroups.has(unit.group) && unit.element.hasAttribute("data-search-shared")) {
            visibleUnits.add(unit);
        }
    }

    return visibleUnits;
}

function jumpToSearchResult({ control, label }) {
    if (control.closest("[hidden]")) return;
    if (control.id === "optionsTheme") {
        clearSearch();
        control.focus();
        return;
    }
    if (control.disabled) label.tabIndex = -1;
    if (!revealOptionControl(control.disabled ? label : control)) return;
    highlightedRow?.classList.remove("search-target-highlight");
    clearTimeout(highlightTimer);
    highlightedRow = label;
    label.classList.add("search-target-highlight");
    highlightTimer = window.setTimeout(() => {
        label.classList.remove("search-target-highlight");
        highlightedRow = null;
    }, 1600);
}

function findSearchJumps(units, matches, normalized) {
    const candidates = units.flatMap(({ jumpTargets, optionKeys }) => {
        if (optionKeys.some((key) => normalizeSearchText(key) === normalized)) {
            return jumpTargets.filter(({ control }) => normalizeSearchText(control.dataset.option) === normalized);
        }
        const named = jumpTargets.filter((target) => matches(target.fields));
        return named.length ? named : jumpTargets;
    });
    // An exact alias takes precedence over incidental text such as “동시 시청자”.
    const exactAliases = candidates.filter((target) => target.aliases.includes(normalized));
    return exactAliases.length ? exactAliases : candidates;
}

function refreshSearchJumps() {
    const visible = searchCandidates.filter(({ control }) => !control.closest("[hidden]"));
    searchJump.hidden = !visible.length;
    if (searchJump.hidden) searchJump.open = false;
    const title = visible.length ? `설정 바로가기 ${visible.length}개` : "설정 바로가기";
    if (searchJumpSummary.textContent !== title) searchJumpSummary.textContent = title;
    renderResultButtons(jumpList, visible, (target) => `${target.category} · ${target.caption}`);
}

function renderResultButtons(list, targets, describe) {
    const focusedKey = list.contains(document.activeElement) && document.activeElement.dataset.jumpOption;
    if (
        targets.length === list.childElementCount &&
        targets.every(
            (target, i) =>
                list.children[i].dataset.jumpOption === target.control.dataset.option &&
                list.children[i].textContent === describe(target)
        )
    )
        return;

    const fragment = document.createDocumentFragment();
    for (const target of targets) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.jumpOption = target.control.dataset.option;
        button.textContent = describe(target);
        button.addEventListener("click", () => jumpToSearchResult(target));
        fragment.append(button);
    }
    list.replaceChildren(fragment);
    if (focusedKey) {
        const next = Array.from(list.children).find((button) => button.dataset.jumpOption === focusedKey);
        (next || searchInput).focus();
    }
}

const themeSearchTarget = {
    control: document.getElementById("optionsTheme"),
    category: "화면",
    caption: "화면 테마",
    fields: ["화면", "테마", "화면테마", "optionstheme"],
};

function describeNonDefault(target, options) {
    const control = target.control;
    const value = options[control.dataset.option];
    let display = String(value);
    if (control === themeSearchTarget.control) display = OPTION_THEMES[value].label;
    else if (control.type === "checkbox") display = value ? "켬" : "끔";
    else if (control.tagName === "SELECT") display = control.selectedOptions[0]?.textContent || display;
    else if (control.dataset.option === "chatKeywordFilterWords") {
        const rules = CheeseSpannerSettings.getChatKeywordFilterRules(options);
        display = `문구 ${rules.length}개`;
        if (hasInvalidChatKeywords()) display = "입력 확인 필요";
        else if (options.chatKeywordFilterApplyMode === "individual") {
            const exact = rules.filter((rule) => rule.matchMode === "exact").map((rule) => rule.phrase);
            display += exact.length ? ` · 완전 일치 ${exact.join(", ")}` : " · 모두 포함";
        }
    } else if (isShortcutCodeInput(control)) display = getPlaybackSpeedShortcutLabel(value);
    else if (control.type === "range") display = control.getAttribute("aria-valuetext") || display;
    else if (control.type === "number") display += target.label.querySelector("em")?.textContent || "";
    return `${target.category} · ${target.caption} · ${display}`;
}

// Move just the exact category match so visual, keyboard and screen reader order agree.
function prioritizeCategory(section) {
    if (section === firstSearchSection) return;
    if (firstSearchSection) {
        const next = tabSections[tabSections.indexOf(firstSearchSection) + 1] || saveButton.closest(".save-row");
        next.before(firstSearchSection);
    }
    if (section) tabSections[0].before(section);
    firstSearchSection = section;
}

function applySearch(query, draft) {
    if (!searchInput) return;
    optionGroups.forEach(rememberGroupOpen);
    const normalized = normalizeSearchText(query);
    const filtered = nonDefaultOnly.checked;
    const searching = normalized.length > 0 || filtered;
    const exactSection = normalized && searchUnits.find((unit) => unit.headingText === normalized)?.section;
    prioritizeCategory(!filtered && exactSection && exactSection !== tabSections[0] ? exactSection : null);
    form.classList.toggle("is-searching", searching);
    form.classList.toggle("shows-nondefaults", filtered);
    nonDefaultList.hidden = !filtered;
    if (!filtered && nonDefaultList.childElementCount) nonDefaultList.replaceChildren();

    if (!searching) {
        searchCandidates = [];
        refreshSearchJumps();
        for (const unit of searchUnits) unit.element.classList.remove("search-miss");
        for (const group of optionGroups) group.classList.remove("search-miss");
        for (const section of tabSections) section.classList.remove("search-miss");
        if (searchOpenSnapshot) {
            for (const group of optionGroups) setGroupOpen(group, searchOpenSnapshot.has(group));
            searchOpenSnapshot = null;
        }
        searchEmptyEl?.classList.add("hidden");
        if (searchStatusEl) searchStatusEl.hidden = true;
        return;
    }

    const words = query.toLowerCase().trim().split(/\s+/);
    const matches = (fields) =>
        fields.some((field) => field.includes(normalized)) ||
        words.every((word) => fields.some((field) => field.includes(word)));
    const directMatches = searchUnits.filter((unit) =>
        matches([unit.headingText, unit.groupText, unit.subheadingText, unit.text])
    );
    if (exactSection)
        directMatches.sort((a, b) => Number(b.section === exactSection) - Number(a.section === exactSection));
    const candidates = findSearchJumps(directMatches, matches, normalized);
    // The theme control lives in the header, outside the indexed setting cards.
    const themeMatches = matches(themeSearchTarget.fields);
    if (themeMatches) candidates.push(themeSearchTarget);
    searchCandidates = filtered ? [] : candidates;
    refreshSearchJumps();

    if (filtered) {
        const options = draft || readOptionsFromForm();
        const targets = candidates.filter(({ control }) => {
            const key = control.dataset.option;
            return (
                !control.closest("[hidden]") &&
                (!Object.is(options[key], DEFAULT_OPTIONS[key]) ||
                    (key === "chatKeywordFilterWords" && hasInvalidChatKeywords()))
            );
        });
        renderResultButtons(nonDefaultList, targets, (target) => describeNonDefault(target, options));
        searchStatusEl.hidden = false;
        searchStatusEl.textContent = `${targets.length}개 항목`;
        searchEmptyEl.textContent = normalized
            ? `‘${query.trim()}’에 해당하는 기본값과 다른 설정 없음`
            : "기본값과 다른 설정 없음";
        searchEmptyEl.classList.toggle("hidden", targets.length > 0);
        return;
    }
    if (!searchOpenSnapshot) searchOpenSnapshot = new Set(optionGroups.filter((group) => group.open));
    const visibleUnits = includeSearchContext(directMatches);
    const matchedGroups = new Set();
    const matchedSections = new Set();
    for (const unit of searchUnits) {
        const visible = visibleUnits.has(unit);
        unit.element.classList.toggle("search-miss", !visible);
        if (!visible) continue;
        matchedSections.add(unit.section);
        if (unit.group) {
            matchedGroups.add(unit.group);
            setGroupOpen(unit.group, true);
        }
    }
    for (const group of optionGroups) group.classList.toggle("search-miss", !matchedGroups.has(group));
    for (const section of tabSections) {
        section.classList.toggle("search-miss", !matchedSections.has(section));
    }

    const matchCount = directMatches.length + Number(themeMatches);
    if (themeMatches && !directMatches.length) searchJump.open = true;
    if (searchEmptyEl) {
        searchEmptyEl.textContent = `‘${query.trim()}’에 해당하는 설정 없음`;
        searchEmptyEl.classList.toggle("hidden", matchCount > 0);
    }
    if (searchStatusEl) {
        // Whole-text hits include descriptions. Only the actionable count belongs on the shortcut list.
        searchStatusEl.hidden = true;
        searchStatusEl.textContent = `${matchCount}개 항목`;
    }
}

function clearSearch() {
    if (!searchInput || (searchInput.value === "" && !nonDefaultOnly.checked)) return;
    nonDefaultOnly.checked = false;
    searchInput.value = "";
    applySearch("");
}

function restartSearch() {
    applySearch(searchInput.value);
    jumpList.scrollTop = 0;
    if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: "instant" });
}

nonDefaultOnly.addEventListener("change", restartSearch);
nonDefaultList.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    searchInput.focus();
});
searchInput?.addEventListener("input", restartSearch);
searchInput?.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (
        event.key === "ArrowDown" &&
        (!searchJump.hidden || (nonDefaultOnly.checked && nonDefaultList.childElementCount)) &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !event.metaKey
    ) {
        event.preventDefault();
        if (nonDefaultOnly.checked) nonDefaultList.firstElementChild.focus();
        else {
            searchJump.open = true;
            jumpList.firstElementChild.focus();
        }
        return;
    }
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (!searchInput.value) nonDefaultOnly.checked = false;
    searchInput.value = "";
    restartSearch();
});

searchJump.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    searchJump.open = false;
    searchInput.focus();
});

// Only authored guide destinations may reveal a setting; this never edits or saves option values.
function showGuideTarget(target) {
    const selectors = {
        panels: '[data-option="chatResizeEnabled"]',
        history: '[data-option="liveWatchHistoryEnabled"]',
        stream: '[data-option="streamInfoEnabled"]',
        categories: '[data-option="categoryToolsExclusionsEnabled"]',
        recording: "#videoRecorderChooseDirectory",
    };
    if (!Object.hasOwn(selectors, target)) return false;
    if (target === "history") openNavigationGroup(form.querySelector('a[href="history.html"]'));
    return revealOptionControl(form.querySelector(selectors[target]));
}

function openNavigationGroup(node) {
    const group = node?.closest(".option-group");
    if (!group) return;
    setGroupOpen(group, true);
    groupStates.get(group).changed = true;
}

function revealOptionControl(node) {
    if (!node) return false;
    const section = node.closest(".settings-card");
    const index = tabSections.indexOf(section);
    if (index < 0) return false;
    clearSearch();
    activateTab(index, { align: true });
    openNavigationGroup(node);
    node.scrollIntoView?.({ block: "center", behavior: tabScrollBehavior() });
    node.focus({ preventScroll: true });
    return true;
}
for (const button of form.querySelectorAll("button[data-related-option]")) {
    button.addEventListener("click", () => revealOptionControl(document.getElementById(button.dataset.relatedOption)));
}

globalThis.CheeseSpannerOptionsNavigation = Object.freeze({ showGuideTarget });
function revealGuideHash() {
    const match = location.hash.match(/^#update-guide-(panels|history|stream|categories)$/);
    if (match) showGuideTarget(match[1]);
}
window.addEventListener("hashchange", revealGuideHash);
revealGuideHash();
