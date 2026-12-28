/**
 * MAIN world / document_start. 광고 옵션을 켠 경우에만 동적으로 주입한다.
 * 과거 실측의 구형 두 boolean과 배포 코드에서 확인한 명시적 광고 판단을 구분한다.
 * 명시적 playerAdDisplayResponse는 부가 필드를 유지하며 preRoll/midRoll만 끈다.
 * 현재 CHZZK 소유와 광고 API·서비스가 맞는 라이브/VOD 요청은 새 ID도 처리한다.
 * 직접 소스는 최초 네이티브 초기화 전에만 비우며 NLiveCast 바깥 객체는 보존한다.
 * 라이브 일정은 등록·React 소유·현재 표시 정보를 확인하고 adSources만 비운다.
 * 일정 항목·순서·시간·원본과 네이티브 완료, 본영상 소스·암호화 바이트는 유지한다.
 * 지원 경계에 도달하지 않거나 현재 소유를 확인할 수 없으면 원본을 통과시킨다.
 */
(() => {
    "use strict";

    const INSTALLED = "__cheeseSpannerAdVideoPageInstalled";
    const STATE_ATTR = "data-cheese-spanner-ad-video-state";
    const STATUS_ATTR = "data-cheese-spanner-ad-video-status";
    const STATE_EVENT = "cheese-spanner:ad-video:state";
    if (window[INSTALLED]) return;

    const previousParse = JSON.parse;
    const previousDefineProperty = Object.defineProperty;
    const previousWeakMapSet = WeakMap.prototype.set;
    const previousWeakMapGet = WeakMap.prototype.get;
    const enqueueMicrotask =
        typeof queueMicrotask === "function"
            ? queueMicrotask.bind(window)
            : (callback) => Promise.resolve().then(callback);
    let active = false;
    let stopped = false;
    let changedParses = 0;
    let reloadRequired = false;
    let blockedVodSources = 0;
    let blockedLiveSources = 0;
    let blockedLiveSchedules = 0;
    let blockedLivePreRollSchedules = 0;
    let blockedWrappedLiveRequests = 0;
    const wrappedLiveRequests = new WeakMap();
    const sourceInitializations = new WeakMap();
    const guardedControllers = new Set();
    const unconfirmedDirectSources = new WeakSet();
    const initializedSources = new WeakSet();
    const scheduleManagers = new WeakMap();
    const MAX_PENDING_OBSERVATIONS = 32;
    const pendingScheduleRegistrations = [];
    const pendingSourceAssignments = [];
    const EXPLICIT_DECISION_LIMIT = 65536;
    const LEGACY_DECISION_LIMIT = 2048;

    function publishStatus() {
        document.documentElement?.setAttribute(
            STATUS_ATTR,
            JSON.stringify({
                active,
                changedParses,
                blockedVodSources,
                blockedLiveSources,
                blockedLiveSchedules,
                blockedLivePreRollSchedules,
                blockedWrappedLiveRequests,
                reloadRequired,
            })
        );
    }

    function isAdController(controller) {
        return (
            typeof controller?._attachSourceObject === "function" &&
            typeof controller.initAd === "function" &&
            typeof controller.stopAd === "function"
        );
    }

    function ownData(object, key) {
        return object && (typeof object === "object" || typeof object === "function")
            ? Object.getOwnPropertyDescriptor(object, key)?.value
            : undefined;
    }

    function isRecord(value) {
        return value !== null && typeof value === "object" && !Array.isArray(value);
    }

    function isNonemptyString(value) {
        return typeof value === "string" && value.trim().length > 0;
    }

    function matchesKnownAdSchedule(info, pathname) {
        if (!isRecord(info) || !isRecord(ownData(info, "adScheduleParam")) || !isRecord(ownData(info, "customParam")))
            return false;
        const id = ownData(ownData(info, "adScheduleParam"), "adScheduleId");
        const service = ownData(ownData(info, "customParam"), "svc");
        return (
            isNonemptyString(id) &&
            ((/^\/video\//.test(pathname) && service === "chzzk_video") ||
                (/^\/live\//.test(pathname) && service === "chzzk_live"))
        );
    }

    function hasDirectSourceApi(source) {
        return (
            isRecord(source) &&
            typeof source.setVideoScheduleInfo === "function" &&
            typeof source.handshakeVersion === "function" &&
            typeof source.initAd === "function"
        );
    }

    function isKnownAdSource(controller, source) {
        return (
            active &&
            isAdController(controller) &&
            hasDirectSourceApi(source) &&
            matchesKnownAdSchedule(ownData(source, "_videoScheduleInfo"), location.pathname)
        );
    }

    function getControllerVideo(controller) {
        let element = controller.videoSlot;
        if (!(element instanceof Element)) {
            // 2026-09-19 CHZZK's media adapter owns a video inside an Element-valued shadowRoot.
            const slot = element;
            if (!slot || typeof slot !== "object" || controller.contentVideoElement !== slot) return false;
            const video = Object.getOwnPropertyDescriptor(slot, "_videoElement")?.value;
            const root = Object.getOwnPropertyDescriptor(slot, "shadowRoot")?.value;
            if (
                !(video instanceof HTMLVideoElement) ||
                !(root instanceof Element) ||
                !root.contains(video) ||
                slot.video !== video ||
                ownData(slot, "_videoElement") !== video ||
                ownData(slot, "shadowRoot") !== root ||
                controller.contentVideoElement !== slot
            )
                return null;
            element = video;
        }
        return element instanceof HTMLVideoElement && element.ownerDocument === document ? element : null;
    }

    function getChzzkPlayerRoot(video) {
        if (!(video instanceof HTMLVideoElement) || !video.isConnected || video.closest("[data-bcmv-video]"))
            return null;
        let element = video;
        for (let depth = 0; element instanceof Element && depth < 16; depth++) {
            if (element.matches(".chzzk_player")) return element;
            element = element.parentElement || element.getRootNode()?.host;
        }
        return null;
    }

    function hasChzzkPlayerSlot(controller) {
        return Boolean(getChzzkPlayerRoot(getControllerVideo(controller)));
    }

    function isNativeAdUri(controller, value) {
        return (
            active &&
            /^\/(?:live|video)\//.test(location.pathname) &&
            isAdController(controller) &&
            typeof value === "string" &&
            value.startsWith("glad:") &&
            hasChzzkPlayerSlot(controller)
        );
    }

    function isWrappedLiveSource(source) {
        return (
            source?.constructor?.Constants?.NLIVECAST_ID === "ncast.advertisement" &&
            Object.getPrototypeOf(source) === source.constructor.prototype &&
            typeof source.handshakeVersion === "function" &&
            typeof source.initAd === "function"
        );
    }

    function getWrappedLiveInit(controller, source) {
        if (
            !active ||
            !/^\/live\//.test(location.pathname) ||
            !isAdController(controller) ||
            !isWrappedLiveSource(source) ||
            !hasChzzkPlayerSlot(controller)
        )
            return null;
        const init = Object.getOwnPropertyDescriptor(source, "_init")?.value;
        if (!init || typeof init !== "object" || Array.isArray(init)) return null;
        const fields = Object.getOwnPropertyDescriptors(init);
        return matchesWrappedLiveInit(fields) ? init : null;
    }

    function matchesWrappedLiveInit(fields) {
        return (
            fields.playerType?.value === "LIVE_PW" &&
            Array.isArray(fields.uiElements?.value) &&
            typeof fields.disableTrackingCors?.value === "boolean" &&
            Boolean(fields.linearAdRequest)
        );
    }

    function canOmitWrappedLiveRequest(state, source, receiver) {
        return (
            receiver === state.init &&
            getWrappedLiveInit(state.controller, source) === state.init &&
            state.controller.srcObject === source &&
            typeof state.request?.initAd === "function" &&
            isKnownAdSource(state.controller, state.request)
        );
    }

    // 2026-09-14 배포 NLiveCastAdRequest는 내부 요청이 없으면 바깥 클라이언트 초기화를 계속한다.
    // 외부 객체·메서드와 원래 요청은 유지한다. WeakMap은 살아 있는 래퍼의 중복 등록만 구분한다.
    function guardWrappedLiveRequest(controller, source) {
        const init = getWrappedLiveInit(controller, source);
        if (!init) return;
        const descriptor = Object.getOwnPropertyDescriptor(init, "linearAdRequest");
        const existing = wrappedLiveRequests.get(source);
        if (existing?.init === init && descriptor.get === existing.get) {
            existing.controller = controller;
            return;
        }
        if (
            !Object.hasOwn(descriptor, "value") ||
            !descriptor.configurable ||
            !descriptor.writable ||
            typeof descriptor.value?.initAd !== "function" ||
            !isKnownAdSource(controller, descriptor.value)
        )
            return;
        const state = { init, controller, request: descriptor.value };
        state.get = function () {
            try {
                if (canOmitWrappedLiveRequest(state, source, this)) {
                    blockedWrappedLiveRequests++;
                    publishStatus();
                    return null;
                }
            } catch (_) {
                // 조건이 달라진 래퍼는 원래 요청을 전달한다.
            }
            return state.request;
        };
        previousDefineProperty(init, "linearAdRequest", {
            configurable: descriptor.configurable,
            enumerable: descriptor.enumerable,
            get: state.get,
            set(value) {
                if (this === init) state.request = value;
                else
                    previousDefineProperty(this, "linearAdRequest", {
                        value,
                        writable: true,
                        enumerable: true,
                        configurable: true,
                    });
            },
        });
        wrappedLiveRequests.set(source, state);
    }

    function recordBlockedSource(source) {
        if (source) unconfirmedDirectSources.delete(source);
        if (/^\/video\//.test(location.pathname)) blockedVodSources++;
        else blockedLiveSources++;
        publishStatus();
    }

    const LIVE_PRE_ROLL_UNITS = new Set(["w_live_chzzk_naver_va", "event_w_live_chzzk_naver_va"]);

    // 입력 변환만 계산한다. 호출 문맥 확인과 처리 집계는 연결부가 소유한다.
    function getLiveScheduleChange(schedule) {
        let removed = false;
        let removedPreRoll = false;
        const adBreaks = schedule.adBreaks.map((entry) => {
            const preRoll = LIVE_PRE_ROLL_UNITS.has(entry?.adUnitId);
            if (
                !isRecord(entry) ||
                !isNonemptyString(entry.adUnitId) ||
                !Array.isArray(entry.adSources) ||
                entry.adSources.length === 0
            )
                return entry;
            removed = true;
            removedPreRoll ||= preRoll;
            return { ...entry, adSources: [] };
        });
        return removed ? { schedule: { ...schedule, adBreaks }, preRoll: removedPreRoll } : null;
    }

    function captureEmptiedSchedule(schedule) {
        if (!isRecord(schedule)) return null;
        const adBreaks = ownData(schedule, "adBreaks");
        if (!Array.isArray(adBreaks) || adBreaks.length === 0) return null;
        const entries = [];
        for (let index = 0; index < adBreaks.length; index++) {
            if (!Object.hasOwn(adBreaks, index)) return null;
            const entry = ownData(adBreaks, index);
            if (!isRecord(entry)) return null;
            const sources = ownData(entry, "adSources");
            if (!Array.isArray(sources) || sources.length !== 0) return null;
            entries.push({ entry, sources });
        }
        return { schedule, adBreaks, entries };
    }

    function matchesEmptiedSchedule(captured) {
        if (!captured) return false;
        const adBreaks = ownData(captured.schedule, "adBreaks");
        if (adBreaks !== captured.adBreaks || adBreaks.length !== captured.entries.length) return false;
        for (let index = 0; index < captured.entries.length; index++) {
            if (!Object.hasOwn(adBreaks, index)) return false;
            const expected = captured.entries[index];
            const entry = ownData(adBreaks, index);
            if (entry !== expected.entry) return false;
            const sources = ownData(entry, "adSources");
            if (sources !== expected.sources || !Array.isArray(sources) || sources.length !== 0) return false;
        }
        return true;
    }

    function recordBlockedSchedule(preRoll) {
        blockedLiveSchedules++;
        if (preRoll) blockedLivePreRollSchedules++;
        publishStatus();
    }

    function hasScheduleApi(manager) {
        return (
            typeof manager?.loadWithAdSchedule === "function" &&
            typeof manager.startAdSchedule === "function" &&
            typeof manager.getAdDisplayContainerInfo === "function"
        );
    }

    function getHostFiber(element) {
        const key = Object.getOwnPropertyNames(element).find((name) => name.startsWith("__reactFiber$"));
        const fiber = key && ownData(element, key);
        return ownData(fiber, "stateNode") === element ? { key, fiber } : null;
    }

    function hasLiveOwnerProps(props, channelId) {
        if (ownData(props, "channelId") !== channelId || !Number.isSafeInteger(ownData(props, "liveId"))) return false;
        if (ownData(props, "liveId") <= 0) return false;
        const playerDescriptor = Object.getOwnPropertyDescriptor(props, "player");
        if (playerDescriptor && !Object.hasOwn(playerDescriptor, "value")) return false;
        const parameterDescriptor = Object.getOwnPropertyDescriptor(props, "adParameter");
        if (parameterDescriptor && !Object.hasOwn(parameterDescriptor, "value")) return false;
        const parameter = parameterDescriptor?.value;
        if (parameter == null) return true;
        if (!isRecord(parameter)) return false;
        const service = Object.getOwnPropertyDescriptor(parameter, "svc");
        return !service || (Object.hasOwn(service, "value") && service.value === "chzzk_live");
    }

    function getPipSchedulePlayer(container, props) {
        const controller = ownData(props, "player")?.adsController;
        if (!isAdController(controller)) return null;
        const video = getControllerVideo(controller);
        const root = getChzzkPlayerRoot(video);
        // 네이티브 PiP는 본영상과 중간 광고 wrapper를 같은 부모 아래 유지한다.
        // 중간 광고의 miniMode는 스크롤 축소용이므로 PiP의 판별 값으로 사용하지 않는다.
        if (!root?.matches(".type_live.pip_mode") || root.parentElement !== container.parentElement?.parentElement)
            return null;
        return { controller, video, root };
    }

    function hasCurrentPipSchedulePlayer(owner) {
        const current = getPipSchedulePlayer(owner.container, owner.props);
        return (
            current &&
            current.controller === owner.pip.controller &&
            current.video === owner.pip.video &&
            current.root === owner.pip.root
        );
    }

    function getScheduleHookRef(hook) {
        if (!isRecord(hook)) return null;
        const state = Object.getOwnPropertyDescriptor(hook, "memoizedState");
        if (!state || !Object.hasOwn(state, "value")) return null;
        const ref = state.value;
        const current = isRecord(ref) ? Object.getOwnPropertyDescriptor(ref, "current") : null;
        if (current && !Object.hasOwn(current, "value")) return null;
        return { hook, ref, current: current?.value };
    }

    function getScheduleRefs(fiber, container) {
        const state = Object.getOwnPropertyDescriptor(fiber, "memoizedState");
        if (!state) return null;
        if (!Object.hasOwn(state, "value")) return { invalid: true };
        if (state.value == null) return null;
        const first = getScheduleHookRef(state.value);
        const firstNext = isRecord(state.value) && Object.getOwnPropertyDescriptor(state.value, "next");
        const second = firstNext?.value == null ? null : getScheduleHookRef(firstNext.value);
        if (!first || !firstNext || !Object.hasOwn(firstNext, "value"))
            return { invalid: true, matched: second?.current === container };
        if (firstNext.value != null && !second) return { invalid: true };
        // 실측된 첫 두 ref 경로는 뒤의 custom hook 개수·형식에 새 조건을 붙이지 않는다.
        if (second?.current === container) return { videoRef: first.ref, containerRef: second.ref, hooks: null };

        // 같은 컴포넌트 앞에 일반 hook이 추가돼도 기존 순서의 유일한 인접 ref만 허용한다.
        // 읽을 수 없는 첫 후보·중복·순환·긴 목록에서 다른 후보를 골라 승인하지 않는다.
        const hooks = [];
        const seen = new Set();
        let match = null;
        let hook = state.value;
        while (hook != null) {
            if (hooks.length >= 48 || seen.has(hook)) return { invalid: true, matched: Boolean(match) };
            seen.add(hook);
            const entry = getScheduleHookRef(hook);
            const next = entry && Object.getOwnPropertyDescriptor(hook, "next");
            if (!entry || !next || !Object.hasOwn(next, "value")) return { invalid: true, matched: Boolean(match) };
            if (entry.current === container) {
                const previous = hooks.at(-1);
                if (match || !(previous?.current instanceof HTMLVideoElement)) return { invalid: true, matched: true };
                match = { videoRef: previous.ref, containerRef: entry.ref, hooks };
            }
            hooks.push({ ...entry, next: next.value });
            hook = next.value;
        }
        return match;
    }

    function hasCurrentScheduleRefs(fiber, container, refs) {
        const current = getScheduleRefs(fiber, container);
        return (
            current &&
            !current.invalid &&
            current.videoRef === refs.videoRef &&
            current.containerRef === refs.containerRef &&
            (refs.hooks === null
                ? current.hooks === null
                : current.hooks?.length === refs.hooks.length &&
                  refs.hooks.every((entry, index) => {
                      const next = current.hooks[index];
                      return (
                          next.hook === entry.hook &&
                          next.ref === entry.ref &&
                          next.current === entry.current &&
                          next.next === entry.next
                      );
                  }))
        );
    }

    function isScheduleRefCandidate(refs) {
        return Boolean(refs && (!refs.invalid || refs.matched));
    }

    function getScheduleOwner(container) {
        const route = location.pathname;
        const routeChannelId = /^\/live\/([^/]+)(?:\/simple)?\/?$/.exec(route)?.[1];
        const host = getHostFiber(container);
        if (
            (!routeChannelId && route.startsWith("/live/")) ||
            !host ||
            !container.isConnected ||
            container.ownerDocument !== document
        )
            return null;
        let found = null;
        const candidates = [];
        const chain = [];
        let owner = ownData(host.fiber, "return");
        for (let depth = 0; owner && depth < 8; depth++, owner = ownData(owner, "return")) {
            const alternate = ownData(owner, "alternate");
            const peers = (alternate ? [owner, alternate] : [owner]).map((fiber) => ({
                fiber,
                refs: getScheduleRefs(fiber, container),
            }));
            chain.push({
                fiber: owner,
                parent: ownData(owner, "return"),
                alternate,
                peers: peers.map(({ fiber, refs }) => ({ fiber, candidate: isScheduleRefCandidate(refs) })),
            });
            if (!peers.some(({ refs }) => isScheduleRefCandidate(refs))) continue;
            if (peers.some(({ refs }) => refs?.invalid)) return null;
            // 어느 쪽이 최신인지 추측하지 않는다. 같은 컴포넌트의 후보가 모순되면 모두 통과시킨다.
            for (const { fiber, refs } of peers) {
                if (!refs) return null;
                const { videoRef, containerRef } = refs;
                if (ownData(containerRef, "current") !== container) return null;
                const video = ownData(videoRef, "current");
                const props = ownData(fiber, "memoizedProps");
                const channelId = routeChannelId || ownData(props, "channelId");
                if (
                    !(video instanceof HTMLVideoElement) ||
                    !video.isConnected ||
                    video.ownerDocument !== document ||
                    video.parentElement !== container.parentElement ||
                    !isNonemptyString(channelId) ||
                    !hasLiveOwnerProps(props, channelId)
                )
                    return null;
                const videoHost = getHostFiber(video);
                const videoParent = ownData(videoHost?.fiber, "return");
                if (
                    !videoHost ||
                    ownData(videoParent, "stateNode") !== container.parentElement ||
                    ownData(ownData(host.fiber, "return"), "stateNode") !== container.parentElement
                )
                    return null;
                const liveId = ownData(props, "liveId");
                const player = ownData(props, "player");
                const pip = routeChannelId ? null : getPipSchedulePlayer(container, props);
                if (!routeChannelId && !pip) return null;
                // 라이브 중간 광고 컴포넌트는 첫 마운트(player: null) 직후 player가 채워지는 커밋에서 즉시
                // loadWithAdSchedule을 호출할 수 있다. 같은 채널·방송의 null→인스턴스 전이는 허용하되 서로 다른
                // non-null player 충돌은 거절한다.
                const playerConflict =
                    found && found.player !== player && !(routeChannelId && (found.player == null || player == null));
                if (
                    found &&
                    (found.video !== video ||
                        found.channelId !== channelId ||
                        found.liveId !== liveId ||
                        playerConflict ||
                        found.pip?.controller !== pip?.controller ||
                        found.pip?.video !== pip?.video ||
                        found.pip?.root !== pip?.root)
                )
                    return null;
                candidates.push({ fiber, props, videoRef, containerRef, refs, player });
                if (found && found.player == null && player != null) {
                    found.player = player;
                    found.props = props;
                }
                found ||= {
                    container,
                    video,
                    host,
                    videoHost,
                    videoParent,
                    fiber,
                    props,
                    videoRef,
                    containerRef,
                    channelId,
                    liveId,
                    player,
                    pip,
                    route,
                    candidates,
                    chain,
                };
            }
        }
        return found;
    }

    function isCurrentScheduleOwner(owner) {
        return (
            (!owner.pip || hasCurrentPipSchedulePlayer(owner)) &&
            active &&
            location.pathname === owner.route &&
            owner.container.isConnected &&
            owner.video.isConnected &&
            owner.container.parentElement === owner.video.parentElement &&
            ownData(owner.container, owner.host.key) === owner.host.fiber &&
            ownData(owner.video, owner.videoHost.key) === owner.videoHost.fiber &&
            ownData(owner.host.fiber, "stateNode") === owner.container &&
            ownData(owner.videoHost.fiber, "stateNode") === owner.video &&
            ownData(owner.host.fiber, "return") === owner.chain[0]?.fiber &&
            ownData(owner.chain[0]?.fiber, "stateNode") === owner.container.parentElement &&
            ownData(owner.videoHost.fiber, "return") === owner.videoParent &&
            ownData(owner.videoParent, "stateNode") === owner.video.parentElement &&
            owner.chain.every(
                ({ fiber, parent, alternate, peers }) =>
                    ownData(fiber, "return") === parent &&
                    ownData(fiber, "alternate") === alternate &&
                    // 처음엔 무관했던 조상이 같은 컨테이너의 소유를 주장하기 시작해도 다시 판단한다.
                    peers.every(
                        ({ fiber: peer, candidate }) =>
                            isScheduleRefCandidate(getScheduleRefs(peer, owner.container)) === candidate
                    )
            ) &&
            owner.candidates.every(({ fiber, props, videoRef, containerRef, refs, player }) => {
                return (
                    hasCurrentScheduleRefs(fiber, owner.container, refs) &&
                    ownData(videoRef, "current") === owner.video &&
                    ownData(containerRef, "current") === owner.container &&
                    ownData(fiber, "memoizedProps") === props &&
                    ownData(props, "liveId") === owner.liveId &&
                    ownData(props, "player") === player &&
                    hasLiveOwnerProps(props, owner.channelId)
                );
            })
        );
    }

    function getRegisteredScheduleManager(container, registration = scheduleManagers.get(container)) {
        return registration && Reflect.apply(previousWeakMapGet, registration.map, [container]) === registration.manager
            ? registration.manager
            : null;
    }

    function hasSharedDisplayOwner(owner, manager, info) {
        const player = ownData(owner.props, "player");
        const controller = player?.adsController;
        const viewSlot = controller?.viewSlot;
        if (
            !isAdController(controller) ||
            !(viewSlot instanceof Element) ||
            viewSlot.ownerDocument !== document ||
            !viewSlot.isConnected ||
            ownData(info, "adVideoContainer") !== viewSlot ||
            !hasChzzkPlayerSlot(controller)
        )
            return false;
        const video = getControllerVideo(controller);
        if (ownData(info, "contentVideo") !== video && ownData(info, "contentVideo") !== controller.videoSlot)
            return false;
        const shared = getRegisteredScheduleManager(viewSlot);
        return shared && shared !== manager && shared.getAdDisplayContainerInfo() === info;
    }

    function ownsScheduleDisplay(owner, manager, info) {
        if (!isCurrentScheduleOwner(owner) || getRegisteredScheduleManager(owner.container) !== manager) return false;
        if (ownData(info, "adVideoContainer") === owner.container && ownData(info, "contentVideo") === owner.video)
            return true;
        return hasSharedDisplayOwner(owner, manager, info) && isCurrentScheduleOwner(owner);
    }

    function captureScheduleSnapshot(owner, manager, info) {
        const registration = scheduleManagers.get(owner.container);
        if (!registration || getRegisteredScheduleManager(owner.container, registration) !== manager) return null;
        const adVideoContainer = ownData(info, "adVideoContainer");
        const contentVideo = ownData(info, "contentVideo");
        const directDisplay = adVideoContainer === owner.container && contentVideo === owner.video;
        const controller = ownData(owner.props, "player")?.adsController ?? null;
        const viewSlot = directDisplay ? null : (controller?.viewSlot ?? null);
        const sharedRegistration = viewSlot instanceof Element ? scheduleManagers.get(viewSlot) : null;
        const sharedManager = sharedRegistration ? getRegisteredScheduleManager(viewSlot, sharedRegistration) : null;
        if (!directDisplay && (!sharedManager || sharedManager === manager)) return null;
        return {
            container: owner.container,
            video: owner.video,
            route: owner.route,
            channelId: owner.channelId,
            liveId: owner.liveId,
            player: owner.player,
            pipController: owner.pip?.controller ?? null,
            pipVideo: owner.pip?.video ?? null,
            pipRoot: owner.pip?.root ?? null,
            registration,
            info,
            adVideoContainer,
            contentVideo,
            directDisplay,
            controller,
            viewSlot,
            sharedRegistration,
            sharedManager,
        };
    }

    function matchesScheduleSnapshot(snapshot, manager) {
        if (!snapshot || !active || stopped) return false;
        if (scheduleManagers.get(snapshot.container) !== snapshot.registration) return false;
        if (getRegisteredScheduleManager(snapshot.container, snapshot.registration) !== manager) return false;
        const owner = getScheduleOwner(snapshot.container);
        if (!owner) return false;
        if (
            owner.container !== snapshot.container ||
            owner.video !== snapshot.video ||
            owner.route !== snapshot.route ||
            owner.channelId !== snapshot.channelId ||
            owner.liveId !== snapshot.liveId ||
            (snapshot.player != null && owner.player !== snapshot.player) ||
            (owner.pip?.controller ?? null) !== snapshot.pipController ||
            (owner.pip?.video ?? null) !== snapshot.pipVideo ||
            (owner.pip?.root ?? null) !== snapshot.pipRoot
        )
            return false;
        const info = manager.getAdDisplayContainerInfo();
        if (
            info !== snapshot.info ||
            ownData(info, "adVideoContainer") !== snapshot.adVideoContainer ||
            ownData(info, "contentVideo") !== snapshot.contentVideo
        )
            return false;
        if (!snapshot.directDisplay) {
            if (
                ownData(owner.props, "player")?.adsController !== snapshot.controller ||
                snapshot.controller?.viewSlot !== snapshot.viewSlot ||
                scheduleManagers.get(snapshot.viewSlot) !== snapshot.sharedRegistration ||
                getRegisteredScheduleManager(snapshot.viewSlot, snapshot.sharedRegistration) !==
                    snapshot.sharedManager ||
                snapshot.sharedManager.getAdDisplayContainerInfo() !== info
            )
                return false;
        }
        return (
            ownsScheduleDisplay(owner, manager, info) &&
            manager.getAdDisplayContainerInfo() === info &&
            ownsScheduleDisplay(owner, manager, info)
        );
    }

    function wrapLiveSchedule(container, manager) {
        const load = manager?.loadWithAdSchedule;
        if (typeof load !== "function" || load.__cheeseSpannerLiveAdSchedule || !hasScheduleApi(manager)) return;
        const loadDescriptor = Object.getOwnPropertyDescriptor(manager, "loadWithAdSchedule");
        if (
            loadDescriptor &&
            (!Object.hasOwn(loadDescriptor, "value") || !loadDescriptor.configurable || !loadDescriptor.writable)
        )
            return;
        const start = manager.startAdSchedule;
        const startDescriptor = Object.getOwnPropertyDescriptor(manager, "startAdSchedule");
        const canWrapStart =
            typeof start === "function" &&
            !start.__cheeseSpannerLiveAdScheduleStart &&
            (!startDescriptor ||
                (Object.hasOwn(startDescriptor, "value") && startDescriptor.configurable && startDescriptor.writable));
        const scheduleState = {
            generation: 0,
            callerStartedGeneration: 0,
            autoStarted: null,
        };
        let wrappedStart = null;
        // load 래퍼를 잃으면 같은 manager가 다음 일정을 받아도 세대가 바뀌지 않는다.
        const hasScheduleWrappers = () =>
            wrappedStart !== null &&
            ownData(manager, "loadWithAdSchedule") === wrappedLoad &&
            ownData(manager, "startAdSchedule") === wrappedStart;
        const canUseAutoStart = (auto, expected = auto) => {
            const isCurrent = () =>
                active &&
                !stopped &&
                hasScheduleWrappers() &&
                scheduleState.generation === auto.generation &&
                scheduleState.callerStartedGeneration !== auto.generation &&
                scheduleState.autoStarted === expected &&
                matchesEmptiedSchedule(auto.schedule);
            try {
                // 표시 정보 조회 도중 SDK가 새 일정을 로드하거나 메서드를 교체할 수 있다.
                return isCurrent() && matchesScheduleSnapshot(auto.snapshot, manager) && isCurrent();
            } catch (_) {
                return false;
            }
        };

        const settleAutoStart = async (auto) => {
            try {
                return await auto.result;
            } catch (error) {
                // 대기 중 실제 호출이 들어온 경우에만 첫 호출의 인자로 한 번 넘긴다.
                const retry = auto.callerArgs && canUseAutoStart(auto);
                if (scheduleState.autoStarted === auto) scheduleState.autoStarted = null;
                if (!retry) throw error;
                scheduleState.callerStartedGeneration = auto.generation;
                return Reflect.apply(start, manager, auto.callerArgs);
            } finally {
                auto.pending = null;
                auto.callerArgs = null;
            }
        };

        const runAutoStart = (generation, snapshot, emptied) => {
            const auto = {
                generation,
                snapshot,
                schedule: emptied,
                result: undefined,
                pending: null,
                callerArgs: null,
            };
            if (!canUseAutoStart(auto, null)) return;
            try {
                auto.result = Reflect.apply(start, manager, []);
                if (typeof auto.result?.then === "function") {
                    auto.pending = settleAutoStart(auto);
                    // 타이머가 반환값을 사용하지 않아도 거부를 처리한다. 호출자는 같은 Promise로 결과를 받는다.
                    auto.pending.catch(() => {});
                }
                if (scheduleState.generation === generation && scheduleState.callerStartedGeneration !== generation) {
                    scheduleState.autoStarted = auto;
                }
            } catch (_) {
                // 상태 확인이나 조기 시작이 실패하면 원래 네이티브 호출에 맡긴다.
            }
        };

        const wrappedLoad = function (schedule, ...rest) {
            let filtered = schedule;
            let snapshot = null;
            let emptied = null;
            const generation = this === manager ? ++scheduleState.generation : 0;
            if (this === manager) {
                scheduleState.autoStarted = null;
            }
            try {
                if (active && this === manager && Array.isArray(schedule?.adBreaks)) {
                    const owner = getScheduleOwner(container);
                    const info = owner && manager.getAdDisplayContainerInfo();
                    const change =
                        owner && ownsScheduleDisplay(owner, manager, info) && getLiveScheduleChange(schedule);
                    if (
                        change &&
                        manager.getAdDisplayContainerInfo() === info &&
                        ownsScheduleDisplay(owner, manager, info)
                    ) {
                        filtered = change.schedule;
                        recordBlockedSchedule(change.preRoll);
                        if (hasScheduleWrappers()) {
                            emptied = captureEmptiedSchedule(filtered);
                            snapshot = emptied && captureScheduleSnapshot(owner, manager, info);
                        }
                    }
                }
            } catch (_) {
                // SDK 소유 관계나 스케줄을 확인할 수 없으면 원래 입력을 전달한다.
                filtered = schedule;
                snapshot = null;
                emptied = null;
            }
            // 빈 광고 항목의 완료 처리는 네이티브 스케줄러가 수행한다.
            const result = Reflect.apply(load, this, [filtered, ...rest]);
            if (snapshot && emptied) {
                try {
                    if (
                        active &&
                        !stopped &&
                        hasScheduleWrappers() &&
                        scheduleState.generation === generation &&
                        scheduleState.callerStartedGeneration !== generation &&
                        matchesEmptiedSchedule(emptied)
                    ) {
                        // 중간 광고는 시작을 무작위 setTimeout으로 미루는 동안 1초 암전·카운트다운을 먼저 띄우므로,
                        // 로드 완료 뒤 동기·즉시 시작이 없고 시작 래퍼·방송 정체성·빈 일정이 그대로일 때만 완료 흐름을 시작한다.
                        const scheduleAutoStart = () =>
                            enqueueMicrotask(() => runAutoStart(generation, snapshot, emptied));
                        const then = result?.then;
                        if (typeof then === "function") {
                            Reflect.apply(then, result, [() => enqueueMicrotask(scheduleAutoStart), () => {}]);
                        } else {
                            scheduleAutoStart();
                        }
                    }
                } catch (_) {
                    // 비정상 thenable이나 예약 실패는 원래 로드 반환값에 영향을 주지 않는다.
                }
            }
            return result;
        };
        if (canWrapStart) {
            wrappedStart = function (...args) {
                if (this === manager) {
                    const currentGeneration = scheduleState.generation;
                    const auto = scheduleState.autoStarted;
                    if (auto && auto.generation === currentGeneration) {
                        if (canUseAutoStart(auto)) {
                            if (auto.pending) {
                                auto.callerArgs ??= args;
                                return auto.pending;
                            }
                            return auto.result;
                        }
                        if (scheduleState.autoStarted === auto) {
                            scheduleState.autoStarted = null;
                        }
                    }
                    scheduleState.callerStartedGeneration = currentGeneration;
                }
                return Reflect.apply(start, this, args);
            };
            previousDefineProperty(wrappedStart, "__cheeseSpannerLiveAdScheduleStart", { value: true });
            previousDefineProperty(manager, "startAdSchedule", {
                value: wrappedStart,
                configurable: true,
                writable: true,
                enumerable: startDescriptor?.enumerable ?? false,
            });
        }
        previousDefineProperty(wrappedLoad, "__cheeseSpannerLiveAdSchedule", { value: true });
        previousDefineProperty(manager, "loadWithAdSchedule", {
            value: wrappedLoad,
            configurable: true,
            writable: true,
            enumerable: loadDescriptor?.enumerable ?? false,
        });
    }

    function registerScheduleManager(map, container, manager, requireDisplayMatch = true) {
        if (
            !active ||
            !(container instanceof Element) ||
            !hasScheduleApi(manager) ||
            Reflect.apply(previousWeakMapGet, map, [container]) !== manager ||
            (requireDisplayMatch && manager.getAdDisplayContainerInfo()?.adVideoContainer !== container)
        )
            return;
        const registration = scheduleManagers.get(container);
        if (!registration || registration.map === map || !getRegisteredScheduleManager(container, registration)) {
            Reflect.apply(previousWeakMapSet, scheduleManagers, [container, { map, manager }]);
            wrapLiveSchedule(container, manager);
        }
    }

    function recordPendingScheduleRegistration(map, container, manager) {
        const existing = pendingScheduleRegistrations.find((entry) => entry.container === container);
        if (existing) {
            // 다른 map의 중복 등록을 보관하면 설정 확정 전에 삭제된 원래 등록이 되살아난다.
            if (existing.map !== map && getRegisteredScheduleManager(container, existing)) return;
            existing.map = map;
            existing.manager = manager;
            return;
        }
        if (pendingScheduleRegistrations.length < MAX_PENDING_OBSERVATIONS) {
            pendingScheduleRegistrations.push({ map, container, manager });
        }
    }

    // 현재 GFP는 광고 컨테이너를 키로 WeakMap에 스케줄러를 등록한 후 loadWithAdSchedule을 호출한다.
    // 공유 표시 정보의 출처는 이 경계에서 관측한 등록만 약한 참조로 보관한다.
    // 옵션 확정 직전 등록은 객체 변경 없이 대기열에 기록했다가 활성 확정 시 검증 후 반영한다.
    const wrappedWeakMapSet = function (key, value) {
        const result = Reflect.apply(previousWeakMapSet, this, arguments);
        try {
            if (!stopped && key instanceof Element && hasScheduleApi(value)) {
                if (active) {
                    registerScheduleManager(this, key, value);
                } else if (value.getAdDisplayContainerInfo()?.adVideoContainer === key) {
                    recordPendingScheduleRegistration(this, key, value);
                }
            }
        } catch (_) {
            // 지원하지 않는 스케줄러는 원래 등록 결과를 유지한다.
        }
        return result;
    };

    function canGuardDirectSource(controller, source) {
        if (initializedSources.has(source)) return false;
        if (!unconfirmedDirectSources.has(source)) return true;
        // 설정 대기 중에는 initAd를 가로채지 않는다. SDK는 클라이언트를 할당하기 전에
        // 모듈 로딩과 handshake를 시작하므로, 확인된 초기 데이터가 모두 남아 있을 때만 처리한다.
        if (ownData(controller, "_client") !== null || ownData(source, "_pendingLoadModulePromise") !== null)
            return false;
        return ["_handshakeVersion", "_lastRequest", "_client"].every((key) => {
            const field = Object.getOwnPropertyDescriptor(source, key);
            return field && Object.hasOwn(field, "value") && field.value === undefined;
        });
    }

    function prepareSourceInitialization(controller) {
        if (!active) return null;
        let state = sourceInitializations.get(controller);
        if (state) return state;
        const originalInit = controller.initAd;
        const descriptor = Object.getOwnPropertyDescriptor(controller, "initAd");
        if (descriptor && (!Object.hasOwn(descriptor, "value") || !descriptor.configurable || !descriptor.writable))
            return null;
        state = { pending: null, wrapper: null, observed: new WeakSet(), descriptor };
        state.wrapper = function (...args) {
            if (!active) return Reflect.apply(originalInit, this, args);
            let pendingToBlock = null;
            if (this === controller) {
                const pending = state.pending;
                state.pending = null;
                try {
                    const current = controller.srcObject;
                    if (isRecord(current)) {
                        const canGuard = canGuardDirectSource(controller, current);
                        initializedSources.add(current);
                        const pathname = location.pathname;
                        if (
                            canGuard &&
                            pending?.source === current &&
                            controller.initAd === state.wrapper &&
                            isKnownAdSource(controller, current) &&
                            !isWrappedLiveSource(current) &&
                            hasChzzkPlayerSlot(controller) &&
                            active &&
                            location.pathname === pathname
                        ) {
                            pendingToBlock = pending;
                            initializedSources.delete(current);
                        }
                    }
                } catch (_) {
                    // 소유를 확인하지 못한 최초 초기화는 그대로 진행하고 후보를 종료한다.
                    if (pending) initializedSources.add(pending.source);
                }
            } else {
                try {
                    if (isRecord(this?.srcObject)) initializedSources.add(this.srcObject);
                } catch (_) {
                    // 다른 receiver의 원래 호출과 예외는 아래에서 유지한다.
                }
            }
            if (pendingToBlock) {
                Reflect.apply(pendingToBlock.setter, controller, [null]);
                recordBlockedSource(pendingToBlock.source);
            }
            return Reflect.apply(originalInit, this, args);
        };
        if (!active) return null;
        previousDefineProperty(controller, "initAd", {
            configurable: true,
            writable: true,
            enumerable: descriptor?.enumerable ?? false,
            value: state.wrapper,
        });
        sourceInitializations.set(controller, state);
        for (const ref of guardedControllers) {
            if (!ref.deref()) guardedControllers.delete(ref);
        }
        guardedControllers.add(new WeakRef(controller));
        return state;
    }

    function restoreSourceInitializations() {
        for (const ref of guardedControllers) {
            const controller = ref.deref();
            const state = sourceInitializations.get(controller);
            if (!state) continue;
            sourceInitializations.delete(controller);
            state.pending = null;
            try {
                if (ownData(controller, "initAd") !== state.wrapper) continue;
                if (state.descriptor) previousDefineProperty(controller, "initAd", state.descriptor);
                else Reflect.deleteProperty(controller, "initAd");
            } catch (_) {
                // 이후 잠긴 래퍼도 OFF에서는 원래 호출을 그대로 전달한다.
            }
        }
        guardedControllers.clear();
    }

    function recordPendingSourceAssignment(assignment) {
        if (!assignment.wrapped) unconfirmedDirectSources.add(assignment.source);
        const index = pendingSourceAssignments.findIndex((entry) => entry.controller === assignment.controller);
        if (index !== -1) pendingSourceAssignments[index] = assignment;
        else if (pendingSourceAssignments.length < MAX_PENDING_OBSERVATIONS) pendingSourceAssignments.push(assignment);
    }

    function shouldBlockDirectSource(controller, source, setter) {
        if (!canGuardDirectSource(controller, source)) return false;
        const pathname = location.pathname;
        const current = controller.srcObject;
        const initialization = prepareSourceInitialization(controller);
        // 설정 전에 붙은 같은 소스의 재대입은 기존 initAd 직전 검사를 유지한다.
        if (current === source && initialization?.pending?.source === source && unconfirmedDirectSources.has(source))
            return false;
        if (current !== source) initialization?.observed.add(source);
        const guarded = initialization && controller.initAd === initialization.wrapper;
        // 이미 연결돼 있던 출처 불명의 소스에는 새로 차단을 예약하지 않는다.
        if (current === source && !(guarded && initialization.observed.has(source))) return false;
        if (!isKnownAdSource(controller, source)) return false;
        if (hasChzzkPlayerSlot(controller) && active && location.pathname === pathname) {
            if (initialization) initialization.pending = null;
            return true;
        }
        if (guarded && active) initialization.pending = { source, setter };
        return false;
    }

    function applySourceAssignment(controller, key, value, originalSet) {
        if (stopped) return Reflect.apply(originalSet, controller, [value]);
        let block = false;
        let wrapped = false;
        let pending = null;
        try {
            if (key === "srcObject") {
                wrapped = isWrappedLiveSource(value);
                const initialization = sourceInitializations.get(controller);
                if (initialization && initialization.pending?.source !== value) initialization.pending = null;
                if (wrapped && !active && isAdController(controller)) {
                    pending = { controller, source: value, wrapped };
                } else if (
                    !wrapped &&
                    isAdController(controller) &&
                    hasDirectSourceApi(value) &&
                    getControllerVideo(controller)
                ) {
                    if (active) block = shouldBlockDirectSource(controller, value, originalSet);
                    else if (controller.srcObject !== value)
                        pending = {
                            controller,
                            source: value,
                            setter: originalSet,
                            wrapped,
                            initAd: controller.initAd,
                        };
                }
            } else block = isNativeAdUri(controller, value);
        } catch (_) {
            // 확인할 수 없는 소스는 원래 setter로 전달한다.
        }
        if (block && key === "src") {
            // src setter가 광고 팩토리를 실행하기 전에 동일한 소스 해제 경로로 전달한다.
            controller._attachSourceObject(null);
            controller._srcUri = "";
            recordBlockedSource();
            return;
        }
        const result = Reflect.apply(originalSet, controller, [block ? null : value]);
        if (block) {
            recordBlockedSource(value);
        } else if (pending && !active && !stopped) {
            recordPendingSourceAssignment(pending);
        } else if (key === "srcObject" && wrapped) {
            // 바깥 연결을 보존한 뒤 내부 요청의 독립된 처리 경로를 설치한다.
            try {
                guardWrappedLiveRequest(controller, value);
            } catch (_) {
                // 쓰기 불가 등 미확인 구조는 연결된 원래 소스를 유지한다.
            }
        }
        return result;
    }

    // 배포 플레이어의 AdsPlayer는 null을 광고 소스 없음으로 처리하고 initAd에서 반환한다.
    // 정의 시점에 잡아 광고 준비·AdBreakReady·암전보다 먼저 소스 연결을 막는다.
    const wrappedDefineProperty = function (target, key, descriptor) {
        if (
            (key !== "srcObject" && key !== "src") ||
            !descriptor ||
            (typeof descriptor !== "object" && typeof descriptor !== "function")
        ) {
            return Reflect.apply(previousDefineProperty, this, arguments);
        }
        const view = new Proxy(descriptor, {
            get(source, field) {
                const originalSet = Reflect.get(source, field, source);
                if (field !== "set" || typeof originalSet !== "function") return originalSet;
                const own = Object.getOwnPropertyDescriptor(source, field);
                if (own && "value" in own && !own.configurable && !own.writable) return originalSet;
                return function (value) {
                    return applySourceAssignment(this, key, value, originalSet);
                };
            },
        });
        return Reflect.apply(previousDefineProperty, this, [target, key, view]);
    };
    previousDefineProperty(wrappedDefineProperty, "__cheeseSpannerAdVideoDefinePatch", { value: true });

    function getAdDecisionChange(value, length) {
        if (value?.code !== 200 || value.message !== null) return null;
        const content = value.content;
        if (!isRecord(content)) return null;
        const explicit = Object.hasOwn(content, "playerAdDisplayResponse");
        if (!explicit && (length > LEGACY_DECISION_LIMIT || Object.keys(content).length !== 1)) return null;
        const key = explicit ? "playerAdDisplayResponse" : "livePlaybackJson";
        const preKey = explicit ? "preRoll" : "liveId";
        const midKey = explicit ? "midRoll" : "chatChannelId";
        const flags = content[key];
        if (
            !isRecord(flags) ||
            (!explicit && Object.keys(flags).length !== 2) ||
            typeof flags[preKey] !== "boolean" ||
            typeof flags[midKey] !== "boolean" ||
            (!flags[preKey] && !flags[midKey])
        ) {
            return null;
        }
        return { content, flags, key, preKey, midKey };
    }

    function applyAdDecision(value, change) {
        const { content, flags, key, preKey, midKey } = change;
        changedParses += 1;
        publishStatus();
        return { ...value, content: { ...content, [key]: { ...flags, [preKey]: false, [midKey]: false } } };
    }

    const wrappedParse = function (...args) {
        const value = Reflect.apply(previousParse, this, args);
        if (
            !active ||
            !/^\/(?:live|video)\//.test(location.pathname) ||
            typeof args[0] !== "string" ||
            args[0].length > EXPLICIT_DECISION_LIMIT ||
            typeof args[1] === "function"
        ) {
            return value;
        }
        try {
            const change = getAdDecisionChange(value, args[0].length);
            return change ? applyAdDecision(value, change) : value;
        } catch (_) {
            return value;
        }
    };

    function clearPendingObservations() {
        pendingScheduleRegistrations.length = 0;
        pendingSourceAssignments.length = 0;
    }

    function flushPendingObservations() {
        const schedules = pendingScheduleRegistrations.splice(0);
        const sources = pendingSourceAssignments.splice(0);
        for (const { map, container, manager } of schedules) {
            try {
                // 등록 시점에 자기 컨테이너 매칭을 이미 확인했다. 설정 확정 전 공유 슬롯으로 전환된
                // 중간 광고 매니저도 놓치지 않도록 여기서는 원래 WeakMap 유지 여부만 확인하고,
                // 현재 표시 대상의 소유 검증은 loadWithAdSchedule 호출 시점의 기존 검사에 맡긴다.
                registerScheduleManager(map, container, manager, false);
            } catch (_) {
                // 확인 불가한 대기 등록은 건너뛴다.
            }
        }
        for (const { controller, source, setter, wrapped, initAd } of sources) {
            try {
                if (!active || controller.srcObject !== source || initializedSources.has(source)) continue;
                if (wrapped) {
                    guardWrappedLiveRequest(controller, source);
                    continue;
                }
                if (controller.initAd !== initAd || !canGuardDirectSource(controller, source)) {
                    initializedSources.add(source);
                    continue;
                }
                if (!isAdController(controller) || !hasDirectSourceApi(source) || !getControllerVideo(controller))
                    continue;
                const initialization = prepareSourceInitialization(controller);
                if (initialization && controller.initAd === initialization.wrapper) {
                    initialization.observed.add(source);
                    if (isKnownAdSource(controller, source)) initialization.pending = { source, setter };
                }
            } catch (_) {
                // 확인 불가한 대기 소스는 원본 상태를 유지한다.
            }
        }
    }

    function syncState() {
        const state = document.documentElement?.getAttribute(STATE_ATTR);
        if (state === "0") {
            active = false;
            stopped = true;
            clearPendingObservations();
            restoreSourceInitializations();
            // 나중에 다른 처리가 덧씌워졌으면 그 함수를 덮어쓰지 않고 원본을 통과시킨다.
            if (JSON.parse === wrappedParse) JSON.parse = previousParse;
            if (Object.defineProperty === wrappedDefineProperty) Object.defineProperty = previousDefineProperty;
            if (WeakMap.prototype.set === wrappedWeakMapSet) WeakMap.prototype.set = previousWeakMapSet;
            reloadRequired =
                changedParses > 0 ||
                blockedVodSources > 0 ||
                blockedLiveSources > 0 ||
                blockedLiveSchedules > 0 ||
                blockedWrappedLiveRequests > 0;
        } else if (state === "1") {
            if (stopped) reloadRequired = true;
            else if (!active) {
                active = true;
                flushPendingObservations();
            }
        }
        publishStatus();
    }

    try {
        JSON.parse = wrappedParse;
        if (JSON.parse !== wrappedParse) return;
        Object.defineProperty = wrappedDefineProperty;
        WeakMap.prototype.set = wrappedWeakMapSet;
        if (Object.defineProperty !== wrappedDefineProperty || WeakMap.prototype.set !== wrappedWeakMapSet)
            throw new Error("Ad hooks unavailable");
        Object.defineProperty(window, INSTALLED, { value: true });
        document.addEventListener(STATE_EVENT, syncState);
        syncState();
        if (!document.documentElement) document.addEventListener("DOMContentLoaded", syncState, { once: true });
    } catch (_) {
        active = false;
        reloadRequired = true;
        clearPendingObservations();
        if (JSON.parse === wrappedParse) JSON.parse = previousParse;
        if (Object.defineProperty === wrappedDefineProperty) Object.defineProperty = previousDefineProperty;
        if (WeakMap.prototype.set === wrappedWeakMapSet) WeakMap.prototype.set = previousWeakMapSet;
        publishStatus();
    }
})();
