/* MV3 background only. Both polling intervals share the same live-ID writer. */
(() => {
    if (!globalThis.chrome?.alarms?.onAlarm) return;
    const {
        CHANNELS_KEY,
        STATE_KEY,
        STATUS_KEY,
        FAST_WAIT_KEY,
        API_HOST_PERMISSION,
        normalizeChannels,
        parseSnapshot,
    } = globalThis.CheeseSpannerLiveStart;
    const { storageGet, storageSet, fetchJson } = CheeseSpanner.utils;
    const { normalizeOptions, withOptionsStorageLock } = CheeseSpannerSettings;
    const OPTION_KEYS = ["liveStartNotificationsEnabled", "liveStartAutoOpenEnabled"];
    const ALARM = "betterchzzk:live-start";
    const NOTIFICATION_PREFIX = "betterchzzk:live-start:";
    const PERIOD_MINUTES = 1;
    const FAST_ALARM = "betterchzzk:live-start-fast";
    const FAST_PERIOD = 5 / 60;
    const FAST_MAX_MS = 60 * 60 * 1000;
    // Chrome 153 lowered the minimum repeat interval for packaged MV3 extensions.
    // Earlier versions can report the requested scheduledTime even when they throttle delivery.
    const FAST_MIN_CHROME_MAJOR = 153;
    const chromeMajor = Number(globalThis.navigator?.userAgent?.match(/\b(?:Headless)?Chrome\/(\d+)\./)?.[1]);
    const supportsFastWait = chromeMajor >= FAST_MIN_CHROME_MAJOR;
    const FAST_UNSUPPORTED =
        `5초 빠른 대기는 Chrome ${FAST_MIN_CHROME_MAJOR} 이상에서 사용할 수 있어요. 브라우저를 업데이트해 주세요. ` +
        "기본 방송 확인은 약 1분마다 계속돼요.";
    const MAX_SEEN = 16;
    const STATE_SAVE_ERROR = "방송 확인 상태 저장 실패로 알림·탭 열기 중지. 저장 공간 확인 필요.";
    const API_ACCESS_STATUS =
        "확장 사이트 액세스에서 api.chzzk.naver.com 접근이 꺼져 방송 확인 불가. 아래 ‘치지직 API 접근 허용’ 클릭.";
    const API_ACCESS_ERROR =
        "확장 사이트 액세스에서 api.chzzk.naver.com 접근이 꺼져 채널 확인 불가. 설정 ‘방송 알림’ 탭에서 ‘치지직 API 접근 허용’ 클릭.";
    const LOOKUP_ERROR = "채널 정보 확인 실패. 잠시 후 다시 시도 필요.";
    let queue = Promise.resolve();
    let tabQueue = Promise.resolve();
    let generation = 0;
    let controller = null;
    let pollPending = false;
    let fastWait = null;
    let fastCancelled = false;
    let fastPollPending = false;
    let fastDuringScan = null;
    let lastFastTick = 0;
    let clickListenerBound = false;
    let resetAll = false;
    const resetActions = new Set();
    const resetRules = new Set();
    // User-requested disables that arrived while this check was saving its live IDs.
    const pendingDisables = new Set();

    // Once a live ID is saved, only a change to that channel's own rule cancels its effects.
    function ruleChanged(channelId, action) {
        const rule = `${channelId}:${action}`;
        return resetAll || resetActions.has(action) || resetRules.has(rule) || pendingDisables.has(rule);
    }

    function enqueue(task) {
        const pending = queue.then(task);
        queue = pending.catch((error) => console.warn("[Cheese Spanner] 방송 시작 확인 실패", error));
        return pending;
    }

    // Registration replies show only these messages; raw fetch and storage errors get the generic reply.
    function userError(message) {
        return Object.assign(new Error(message), { userFacing: true });
    }

    async function readConfig() {
        const [rawOptions, local, permission, apiAccess] = await Promise.all([
            storageGet(chrome.storage.sync, OPTION_KEYS),
            storageGet(chrome.storage.local, [CHANNELS_KEY, STATE_KEY]),
            chrome.permissions.contains({ permissions: ["notifications"] }),
            chrome.permissions.contains(API_HOST_PERMISSION),
        ]);
        const options = normalizeOptions(rawOptions);
        const enabled = normalizeChannels(local[CHANNELS_KEY])
            .map((channel) => ({
                ...channel,
                notify: channel.notify && options.liveStartNotificationsEnabled && permission,
                autoOpen: channel.autoOpen && options.liveStartAutoOpenEnabled,
            }))
            .filter((channel) => channel.notify || channel.autoOpen);
        // Both actions read live-detail, so a withheld API host pauses every channel. Their saved live IDs
        // drop as when the feature is off, so restored access starts from a baseline.
        const channels = apiAccess ? enabled : [];
        const states = {};
        for (const channel of channels) {
            const saved = local[STATE_KEY]?.channels?.[channel.channelId];
            const state = {};
            for (const action of ["notify", "autoOpen"]) {
                if (channel[action] && Array.isArray(saved?.[action])) {
                    state[action] = saved[action]
                        .filter((id) => typeof id === "string" && /^\d{1,16}$/.test(id))
                        .slice(-MAX_SEEN);
                }
            }
            states[channel.channelId] = state;
        }
        return {
            channels,
            states,
            checkedAt: Number(local[STATE_KEY]?.checkedAt) || 0,
            permissionMissing: options.liveStartNotificationsEnabled && !permission,
            apiAccessMissing: !apiAccess && enabled.length > 0,
        };
    }

    function saveStates(config, checkedAt = config.checkedAt) {
        return storageSet(chrome.storage.local, { [STATE_KEY]: { checkedAt, channels: config.states } });
    }

    async function saveStatesOrReport(token, config, checkedAt) {
        try {
            await saveStates(config, checkedAt);
        } catch (error) {
            // The small status value may still fit when the larger state write fails; report it best-effort.
            if (token === generation) {
                await storageSet(chrome.storage.local, {
                    [STATUS_KEY]: {
                        checkedAt: config.checkedAt,
                        error: STATE_SAVE_ERROR,
                        activeChannels: config.channels.length,
                    },
                }).catch(() => {});
            }
            throw error;
        }
    }

    function liveChannel(url) {
        try {
            const parsed = new URL(url);
            return parsed.origin === "https://chzzk.naver.com"
                ? parsed.pathname.match(/^\/live\/([a-f0-9]{32})(?:\/simple)?\/?$/i)?.[1].toLowerCase() || ""
                : "";
        } catch (_) {
            return "";
        }
    }

    function openChannel(channelId, active, isCurrent = () => true) {
        const pending = tabQueue.then(async () => {
            if (!isCurrent()) return;
            const tabs = await chrome.tabs.query({ url: "https://chzzk.naver.com/*" });
            if (!isCurrent()) return;
            const existing = tabs.find((tab) => liveChannel(tab.pendingUrl || tab.url) === channelId);
            if (existing) {
                if (active) {
                    await chrome.tabs.update(existing.id, { active: true });
                    await chrome.windows.update(existing.windowId, { focused: true });
                } else if (existing.discarded) {
                    // A discarded waiting tab shows nothing until it loads again; load it instead of a duplicate.
                    await chrome.tabs.reload(existing.id);
                }
                return;
            }
            await chrome.tabs.create({ url: `https://chzzk.naver.com/live/${channelId}`, active });
        });
        tabQueue = pending.catch(() => {});
        return pending;
    }

    async function clearFastWait() {
        try {
            await storageSet(chrome.storage.local, { [FAST_WAIT_KEY]: null });
        } finally {
            fastCancelled = false;
        }
        fastWait = null;
        await chrome.alarms.clear(FAST_ALARM);
    }

    async function changeFastWait(id, start) {
        if (!start) {
            if (fastWait?.channelId === id) await clearFastWait();
            return;
        }
        if (fastWait && fastWait.expiresAt <= Date.now()) await clearFastWait();
        if (fastWait) {
            if (id === fastWait.channelId) return;
            throw userError("먼저 대기 중인 채널의 빠른 대기를 해제해 주세요.");
        }
        const config = await readConfig();
        if (config.apiAccessMissing) throw userError(API_ACCESS_ERROR);
        if (!config.channels.some((channel) => channel.channelId === id))
            throw userError("이 채널의 데스크톱 알림 또는 자동 입장을 먼저 켜 주세요.");
        const wait = { channelId: id, expiresAt: Date.now() + FAST_MAX_MS, retryAt: 0 };
        await chrome.alarms.create(FAST_ALARM, {
            delayInMinutes: FAST_PERIOD,
            periodInMinutes: FAST_PERIOD,
            persistAcrossSessions: false,
        });
        try {
            await storageSet(chrome.storage.local, { [FAST_WAIT_KEY]: wait });
            fastWait = wait;
            lastFastTick = Date.now();
            fastCancelled = false;
        } catch (error) {
            await chrome.alarms.clear(FAST_ALARM);
            throw error;
        }
    }

    async function checkChannels(config, token, baseline, fastTick = null) {
        // The 1 minute alarm is measured from when a check starts; storing the finish time would make a check that
        // took over 5 s look recent to the next alarm and skip it.
        const startedAt = Date.now();
        controller = new AbortController();
        const signal = controller.signal;
        const isCurrent = () => token === generation && !signal.aborted;
        let failed = false;
        let index = 0;
        const wait = fastWait;
        const regular = config.channels.filter((channel) => channel.channelId !== wait?.channelId);
        const fastChannel = wait && config.channels.find((channel) => channel.channelId === wait.channelId);
        const fastCurrent = () => fastWait === wait && !fastCancelled && Date.now() < wait.expiresAt;
        async function check(channel, fast) {
            try {
                const json = await fetchJson(
                    `https://api.chzzk.naver.com/service/v3/channels/${channel.channelId}/live-detail`,
                    {
                        signal,
                        timeoutMs: 8000,
                        cache: "no-store",
                    }
                );
                if (!isCurrent() || (fast && !fastCurrent())) return;
                const snapshot = parseSnapshot(json, channel.channelId);
                if (!snapshot) throw new Error("Invalid live status");
                const state = config.states[channel.channelId];
                const actions = [];
                let stateChanged = false;
                for (const action of ["notify", "autoOpen"]) {
                    if (!channel[action]) continue;
                    const seen = state[action];
                    if (seen?.at(-1) === snapshot.liveId) continue;
                    stateChanged = true;
                    if (!baseline && seen && snapshot.open && !seen.includes(snapshot.liveId)) actions.push(action);
                    state[action] = [...(seen || []).filter((id) => id !== snapshot.liveId), snapshot.liveId].slice(
                        -MAX_SEEN
                    );
                }
                // Persist before side effects: a terminated worker must not repeat an action.
                // A separate write queue avoids an older concurrent snapshot winning the race.
                if (stateChanged && !(await persist())) return;
                for (const action of actions) {
                    // A saved live ID is consumed, so an unrelated edit that only stops the remaining
                    // reads must not drop its effects; a change to this channel's own rule still does.
                    const canAct = () => isCurrent() || !ruleChanged(channel.channelId, action);
                    if (!canAct()) continue;
                    try {
                        if (action === "notify") {
                            await chrome.notifications.create(
                                `${NOTIFICATION_PREFIX}${channel.channelId}:${snapshot.liveId}`,
                                {
                                    type: "basic",
                                    iconUrl: chrome.runtime.getURL("icons/cheese-spanner128.png"),
                                    title: `${snapshot.channelName || channel.channelName || channel.channelId} 방송 시작`,
                                    message: snapshot.title || "라이브 방송 시작됨.",
                                }
                            );
                        } else {
                            await openChannel(channel.channelId, false, canAct);
                        }
                    } catch (_) {
                        failed = true;
                    }
                }
                if (fast && fastCurrent()) {
                    if (snapshot.open) await clearFastWait();
                    else if (wait.retryAt) {
                        wait.retryAt = 0;
                        await storageSet(chrome.storage.local, { [FAST_WAIT_KEY]: wait });
                    }
                }
            } catch (error) {
                if (!isCurrent()) return;
                failed = true;
                if (fast && fastCurrent()) {
                    const delay = error.retryAfter;
                    const now = Date.now();
                    const retryAt = /^\d+$/.test(delay) ? now + Number(delay) * 1000 : Date.parse(delay);
                    wait.retryAt = Math.min(wait.expiresAt, Math.max(now + 60000, retryAt || 0));
                    await storageSet(chrome.storage.local, { [FAST_WAIT_KEY]: wait });
                }
            }
        }
        async function worker() {
            while (isCurrent() && index < regular.length) {
                await check(regular[index++], false);
            }
        }
        async function checkFast(tick) {
            if (!isCurrent() || !wait || wait !== fastWait || fastCancelled) return;
            if (!fastChannel || Date.now() >= wait.expiresAt) {
                await clearFastWait();
            } else if (Date.now() >= wait.retryAt && tick > lastFastTick) {
                // A newer tick may have run inside a long minute sweep while this one waited in the queue.
                lastFastTick = tick;
                await check(fastChannel, true);
            }
        }
        let writes = Promise.resolve();
        let scanFastTask;
        let changed = 0;
        let saved = 0;
        // Resolves true once a finished write included the caller's state change, even if another
        // worker's write carried it; false when the check was cancelled before that change was saved.
        function persist() {
            const version = ++changed;
            const pending = writes.then(async () => {
                if (!isCurrent()) return;
                const saving = changed;
                await saveStates(config);
                saved = saving;
            });
            writes = pending.catch(() => {});
            return pending.then(() => saved >= version);
        }
        try {
            if (fastTick !== null) {
                await checkFast(fastTick);
                if (!failed) return;
            } else if (fastChannel) {
                // Reserve one of the two request slots for fast alarms during slow regular scans.
                fastDuringScan = (tick) => {
                    scanFastTask ??= checkFast(tick).finally(() => {
                        scanFastTask = null;
                    });
                    return scanFastTask;
                };
                await worker();
                fastDuringScan = null;
                await scanFastTask;
            } else await Promise.all([worker(), worker()]);
            if (!isCurrent()) return;
            if (fastTick === null) await saveStatesOrReport(token, config, startedAt);
            if (!isCurrent()) return;
            await storageSet(chrome.storage.local, {
                [STATUS_KEY]: {
                    checkedAt: fastTick === null ? Date.now() : config.checkedAt,
                    error: failed
                        ? "일부 채널 방송 확인·알림·탭 열기 실패. 네트워크·알림 권한 확인 필요."
                        : config.permissionMissing
                          ? "알림 권한이 없어 데스크톱 알림 중지. ‘알림 권한 허용’ 선택."
                          : "",
                    activeChannels: config.channels.length,
                },
            });
        } finally {
            fastDuringScan = null;
            controller = null;
            pendingDisables.clear();
        }
    }

    async function reconcile(token, { force = false, baseline = false } = {}) {
        const config = await readConfig();
        if (token !== generation) return;
        if (
            fastWait &&
            (resetAll ||
                fastWait.expiresAt <= Date.now() ||
                !config.channels.some((c) => c.channelId === fastWait.channelId))
        )
            await clearFastWait();
        if (token !== generation) return;
        for (const channel of config.channels) {
            for (const action of ["notify", "autoOpen"]) {
                if (resetAll || resetActions.has(action) || resetRules.has(`${channel.channelId}:${action}`)) {
                    delete config.states[channel.channelId][action];
                }
            }
        }
        await saveStatesOrReport(token, config);
        if (token !== generation) return;
        resetAll = false;
        resetActions.clear();
        resetRules.clear();
        if (!config.channels.length) {
            await chrome.alarms.clear(ALARM);
            await storageSet(chrome.storage.local, {
                [STATUS_KEY]: {
                    checkedAt: 0,
                    activeChannels: 0,
                    error: config.apiAccessMissing
                        ? API_ACCESS_STATUS
                        : config.permissionMissing
                          ? "알림 권한이 없어 데스크톱 알림 중지. ‘알림 권한 허용’ 선택."
                          : "",
                },
            });
            return;
        }
        const alarm = await chrome.alarms.get(ALARM);
        if (token !== generation) return;
        if (!alarm || alarm.periodInMinutes !== PERIOD_MINUTES) {
            await chrome.alarms.create(ALARM, { delayInMinutes: PERIOD_MINUTES, periodInMinutes: PERIOD_MINUTES });
        }
        if (token !== generation) return;
        const elapsed = Date.now() - config.checkedAt;
        if (force || elapsed < 0 || elapsed >= 55000) await checkChannels(config, token, baseline);
    }

    function refresh(options) {
        if (options?.baseline) resetAll = true;
        generation++;
        controller?.abort();
        const token = generation;
        void enqueue(() => reconcile(token, { force: true, ...options })).catch(() => {});
    }

    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name === FAST_ALARM) {
            const tick = alarm.scheduledTime ?? Date.now();
            if (fastDuringScan) {
                void fastDuringScan(tick).catch(() => {});
                return;
            }
            if (fastPollPending) return;
            fastPollPending = true;
            const token = generation;
            void enqueue(async () => {
                if (!fastWait || token !== generation) return;
                if (Date.now() < Math.min(fastWait.retryAt, fastWait.expiresAt)) return;
                const config = await readConfig();
                if (token === generation) await checkChannels(config, token, false, tick);
            })
                .finally(() => {
                    fastPollPending = false;
                })
                .catch(() => {});
            return;
        }
        if (alarm.name !== ALARM || pollPending) return;
        pollPending = true;
        const token = generation;
        void enqueue(() => reconcile(token))
            .finally(() => {
                pollPending = false;
            })
            .catch(() => {});
    });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "sync") {
            for (const [key, action] of [
                ["liveStartNotificationsEnabled", "notify"],
                ["liveStartAutoOpenEnabled", "autoOpen"],
            ]) {
                if (Object.hasOwn(changes, key)) resetActions.add(action);
            }
        }
        if (area === "local" && Object.hasOwn(changes, CHANNELS_KEY)) {
            const change = changes[CHANNELS_KEY];
            const previous = new Map(normalizeChannels(change.oldValue).map((channel) => [channel.channelId, channel]));
            for (const channel of normalizeChannels(change.newValue)) {
                for (const action of ["notify", "autoOpen"]) {
                    if (previous.get(channel.channelId)?.[action] !== channel[action])
                        resetRules.add(`${channel.channelId}:${action}`);
                }
                previous.delete(channel.channelId);
            }
            // Removed channels also cancel effects that an in-flight check has not run yet.
            for (const channelId of previous.keys()) {
                for (const action of ["notify", "autoOpen"]) resetRules.add(`${channelId}:${action}`);
            }
        }
        if (
            (area === "sync" && OPTION_KEYS.some((key) => Object.hasOwn(changes, key))) ||
            (area === "local" && Object.hasOwn(changes, CHANNELS_KEY))
        )
            refresh();
    });
    const changesApiAccess = (change) =>
        Boolean(change.origins?.some((origin) => API_HOST_PERMISSION.origins.includes(origin)));
    chrome.permissions.onAdded?.addListener((change) => {
        const notifications = change.permissions?.includes("notifications");
        if (!notifications && !changesApiAccess(change)) return;
        if (notifications) {
            resetActions.add("notify");
            bindNotificationClicks();
        }
        refresh();
    });
    chrome.permissions.onRemoved?.addListener((change) => {
        const notifications = change.permissions?.includes("notifications");
        if (!notifications && !changesApiAccess(change)) return;
        if (notifications) resetActions.add("notify");
        refresh();
    });
    chrome.runtime.onStartup?.addListener(() => refresh({ baseline: true }));
    chrome.runtime.onInstalled.addListener(() => refresh({ baseline: true }));
    function registrationKey(kind) {
        return kind === "set-notify" ? "notify" : kind === "set-auto-open" ? "autoOpen" : null;
    }
    function isChannelRegistration(message, sender) {
        const key = registrationKey(message.kind);
        if (
            !["remove", "start-wait", "stop-wait"].includes(message.kind) &&
            (!key || typeof message.channel?.[key] !== "boolean")
        )
            return false;
        return CheeseSpannerSettings.isChzzkTopFrameSender(sender, chrome.runtime.id);
    }
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message?.type !== "cheese-spanner:live-start:channels") return undefined;
        const fromOptions = CheeseSpannerSettings.isOptionsPageSender(sender);
        if (
            sender?.tab?.incognito ||
            sender?.id !== chrome.runtime.id ||
            (!fromOptions && !isChannelRegistration(message, sender))
        ) {
            sendResponse({ ok: false, error: "알림 설정 요청 출처 확인 불가." });
            return false;
        }
        const id = message.channel?.channelId;
        const key = registrationKey(message.kind);
        if (
            typeof id !== "string" ||
            !/^[a-f0-9]{32}$/.test(id) ||
            (!key && !["add", "update", "remove", "start-wait", "stop-wait"].includes(message.kind)) ||
            (key && typeof message.channel[key] !== "boolean")
        ) {
            sendResponse({ ok: false, error: "유효하지 않은 채널 설정." });
            return false;
        }
        if (message.kind === "start-wait" || message.kind === "stop-wait") {
            const start = message.kind === "start-wait";
            if (start && !supportsFastWait) {
                sendResponse({ ok: false, error: FAST_UNSUPPORTED });
                return false;
            }
            if (!start && fastWait?.channelId === id) fastCancelled = true;
            // A slow minute sweep must not keep a start/stop click queued behind all the other channels.
            const interrupted = controller && (start ? !fastWait : fastWait?.channelId === id);
            if (interrupted) controller.abort();
            void enqueue(() => changeFastWait(id, start)).then(
                () => sendResponse({ ok: true }),
                (error) =>
                    sendResponse({ ok: false, error: error?.userFacing ? error.message : "빠른 대기 설정 실패." })
            );
            if (interrupted) {
                const token = generation;
                void enqueue(() => reconcile(token)).catch(() => {});
            }
            return true;
        }
        // Both registration writes and polls use the same queue. Respect a pending disable before
        // the write can run, while allowing the other already-committed action to finish.
        if (controller) {
            for (const action of ["notify", "autoOpen"]) {
                if (
                    message.kind === "remove" ||
                    ((key === action || message.kind === "update") && message.channel[action] === false)
                )
                    pendingDisables.add(`${id}:${action}`);
            }
        }
        generation++;
        controller?.abort();
        void enqueue(async () => {
            const max = globalThis.CheeseSpannerLiveStart.MAX_CHANNELS;
            let profile = null;
            if (key && message.channel[key]) {
                // Look the channel up before taking the shared settings lock; the lock only covers storage.
                const data = await storageGet(chrome.storage.local, CHANNELS_KEY);
                const known = normalizeChannels(data[CHANNELS_KEY]);
                if (!known.some((channel) => channel.channelId === id)) {
                    if (known.length >= max) throw userError("최대 32개 채널까지 등록 가능.");
                    if (!(await chrome.permissions.contains(API_HOST_PERMISSION))) throw userError(API_ACCESS_ERROR);
                    const json = await fetchJson(`https://api.chzzk.naver.com/service/v1/channels/${id}`, {
                        timeoutMs: 8000,
                    }).catch(() => {
                        throw userError(LOOKUP_ERROR);
                    });
                    if (
                        json?.code !== 200 ||
                        json.content?.channelId !== id ||
                        typeof json.content.channelName !== "string" ||
                        !json.content.channelName.trim()
                    )
                        throw userError(LOOKUP_ERROR);
                    profile = json.content;
                }
            }
            // Read-modify-write under the settings lock shared with options pages and settings restores.
            return withOptionsStorageLock(async () => {
                const data = await storageGet(chrome.storage.local, CHANNELS_KEY);
                let channels = normalizeChannels(data[CHANNELS_KEY]);
                const existing = channels.find((channel) => channel.channelId === id);
                if (key) {
                    if (existing) existing[key] = message.channel[key];
                    else if (message.channel[key]) {
                        if (channels.length >= max) throw userError("최대 32개 채널까지 등록 가능.");
                        if (!profile) throw userError("채널 목록 변경됨. 다시 시도 필요.");
                        channels.push(
                            normalizeChannels([
                                {
                                    channelId: id,
                                    channelName: profile.channelName,
                                    channelImageUrl: profile.channelImageUrl,
                                    notify: false,
                                    autoOpen: false,
                                    [key]: true,
                                },
                            ])[0]
                        );
                    }
                } else if (message.kind === "remove") {
                    channels = channels.filter((channel) => channel.channelId !== id);
                } else if (message.kind === "add") {
                    if (existing) throw userError("이미 등록된 채널.");
                    if (channels.length >= max) throw userError("최대 32개 채널까지 등록 가능.");
                    const channel = normalizeChannels([message.channel])[0];
                    if (!channel.channelName) throw userError("채널 이름 확인 불가.");
                    channels.push(channel);
                } else {
                    if (!existing) throw userError("삭제된 채널. 목록 재확인 필요.");
                    for (const key of ["notify", "autoOpen"]) {
                        if (typeof message.channel[key] === "boolean") existing[key] = message.channel[key];
                    }
                }
                await storageSet(chrome.storage.local, { [CHANNELS_KEY]: channels });
                return channels;
            });
        }).then(
            (channels) => sendResponse({ ok: true, channels }),
            (error) =>
                sendResponse({
                    ok: false,
                    error: error?.userFacing ? error.message : "채널 설정 저장 실패.",
                })
        );
        return true;
    });
    function bindNotificationClicks() {
        if (clickListenerBound || !chrome.notifications?.onClicked) return;
        clickListenerBound = true;
        chrome.notifications.onClicked.addListener((id) => {
            const channelId = id.startsWith(NOTIFICATION_PREFIX)
                ? id.slice(NOTIFICATION_PREFIX.length).match(/^([a-f0-9]{32}):\d{1,16}$/)?.[1]
                : "";
            if (!channelId) return;
            void openChannel(channelId, true)
                .then(() => chrome.notifications.clear(id))
                .catch((error) => {
                    console.warn("[Cheese Spanner] 알림 방송 열기 실패", error);
                });
        });
    }
    bindNotificationClicks();
    async function restoreFastWait() {
        const data = await storageGet(chrome.storage.local, FAST_WAIT_KEY);
        const wait = data[FAST_WAIT_KEY];
        const alarm = await chrome.alarms.get(FAST_ALARM);
        if (
            supportsFastWait &&
            alarm &&
            /^[a-f0-9]{32}$/.test(wait?.channelId) &&
            Number.isFinite(wait.retryAt) &&
            wait.expiresAt > Date.now() &&
            wait.expiresAt <= Date.now() + FAST_MAX_MS
        )
            fastWait = wait;
        else if (wait || alarm) await clearFastWait();
    }
    const token = generation;
    void enqueue(async () => {
        try {
            await restoreFastWait();
        } finally {
            await reconcile(token);
        }
    }).catch(() => {});
})();
