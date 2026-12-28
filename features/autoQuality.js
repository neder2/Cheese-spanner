/**
 * features/autoQuality.js — 자동 화질 기능의 확장 측(isolated world) 오케스트레이터.
 *
 * 실행 컨텍스트: isolated world(확장) — shared/settings.js, shared/data.js, content.js 이후 로드된다.
 * 동작 위치: CheeseSpanner.utils.isPlaybackRoute()가 true인 라이브/VOD 재생 라우트.
 * 하는 일: 옵션(autoQualityEnabled)과 라우트 상태를 관찰해 언제 화질을 적용할지 타이밍을 결정한다.
 *   MutationObserver와 페이지 변경 감지로 재생 화면 DOM 변화를 감지해 재적용을 예약하고,
 *   광고 차단 안내 팝업(adblockPopupEnabled) 준비 완료를 기다렸다가 적용을 시작하는 게이트를 둔다.
 *   실제 화질 선택 로직은 갖고 있지 않으며, MAIN world 쪽에 적용을 요청만 한다.
 * 의존: 전역 CheeseSpannerSettings(옵션 정규화/기본 화질), CheeseSpanner.utils(라우트 판별, DOM 옵저버,
 *   페이지 변경 감지, throttle 유틸).
 * 옵션 키: autoQualityEnabled, adblockPopupEnabled(광고 차단 팝업 게이트 대기 여부에만 사용).
 * DOM 마커: document.documentElement에 data-cheese-spanner-auto-quality-request/result/state 속성을 쓰고,
 *   data-cheese-spanner-adblock-popup-ready 속성을 읽는다.
 * 통신: MAIN world의 features/autoQualityPage.js에 window Event cheese-spanner:auto-quality:apply로
 *   적용을 요청하고, 요청/결과는 REQUEST_ATTR/RESULT_ATTR(JSON 직렬화)로 주고받는다. 자신의 활성화
 *   상태는 cheese-spanner:auto-quality:state 이벤트 + STATE_ATTR로 페이지 측에 알린다. 광고 차단 팝업
 *   기능(features/adblockPopup.js)이 보내는 cheese-spanner:adblock-popup:ready 이벤트를 대기해 게이트로 쓴다.
 */
(() => {
    const APPLY_EVENT = "cheese-spanner:auto-quality:apply";
    const REQUEST_ATTR = "data-cheese-spanner-auto-quality-request";
    const RESULT_ATTR = "data-cheese-spanner-auto-quality-result";
    const STATE_EVENT = "cheese-spanner:auto-quality:state";
    const STATE_ATTR = "data-cheese-spanner-auto-quality-state";
    const ADBLOCK_READY_EVENT = "cheese-spanner:adblock-popup:ready";
    const ADBLOCK_READY_ATTR = "data-cheese-spanner-adblock-popup-ready";
    const APPLY_BURST_WINDOW_MS = 6000;
    const RECOVERY_BURST_WINDOW_MS = 3000;
    const FAST_RETRY_WINDOW_MS = 1000;
    const FAST_RETRY_DELAY_MS = 400;
    const SLOW_RETRY_DELAY_MS = 1000;
    const DOM_APPLY_THROTTLE_MS = 300;
    const PAGE_CHANGE_APPLY_DELAY_MS = 0;
    const VOD_STARTUP_APPLY_DELAY_MS = 1800;
    const VOD_SHARED_TIME_APPLY_DELAY_MS = 3600;
    const ADBLOCK_GATE_TIMEOUT_MS = 1200;
    let featureOptions = CheeseSpannerSettings.normalizeOptions();
    let preferredQuality = CheeseSpannerSettings.DEFAULT_QUALITY;
    let lastUrl = location.href;
    let pageChangeTimer = 0;
    let applyTimer = 0;
    let applyDueAt = 0;
    let applyBurstStartedAt = 0;
    let applyBurstDeadline = 0;
    let applyInProgress = false;
    let applyAgainRequested = false;
    let adblockReady = false;
    let adblockGateTimer = 0;
    let adblockGateTimedOut = false;
    let pendingAdblockGateWindowMs = 0;
    let requestSeq = 0;
    let domObserver = null;
    let removePageChangeDetection = null;
    let runtimeInstalled = false;
    let optionsLoaded = false;
    let adblockReadyListenerInstalled = false;
    let playbackStartupHref = "";
    let playbackStartupReadyAt = 0;

    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        createThrottledDomSync,
        isPlaybackRoute,
        isVodRoute,
        mutationMatchesSelector,
        playerMutations,
        onReady,
        startPageChangeDetection,
    } = CheeseSpanner.utils;
    const scheduleDomApply = createThrottledDomSync(
        () => requestQualityApplyBurst(RECOVERY_BURST_WINDOW_MS),
        DOM_APPLY_THROTTLE_MS,
        "자동 화질"
    );
    const stopIfContextLost = createContextLossGuard(() => {
        teardownRuntime();
        publishState(false);
    });

    function isSupportedRoute() {
        return isPlaybackRoute();
    }

    function isEnabled() {
        return !stopIfContextLost() && featureOptions.autoQualityEnabled && isSupportedRoute();
    }

    function getSharedStartTimeSeconds() {
        if (!isVodRoute()) return NaN;

        try {
            const seconds = Number(new URL(location.href).searchParams.get("currentTime"));
            return Number.isFinite(seconds) && seconds > 0 ? seconds : NaN;
        } catch (_) {
            return NaN;
        }
    }

    function markPlaybackStartupWindow() {
        if (!isEnabled()) {
            playbackStartupHref = location.href;
            playbackStartupReadyAt = 0;
            return;
        }

        if (playbackStartupHref === location.href) return;

        playbackStartupHref = location.href;
        if (!isVodRoute()) {
            playbackStartupReadyAt = 0;
            return;
        }

        const delayMs = Number.isFinite(getSharedStartTimeSeconds())
            ? VOD_SHARED_TIME_APPLY_DELAY_MS
            : VOD_STARTUP_APPLY_DELAY_MS;
        playbackStartupReadyAt = performance.now() + delayMs;
    }

    function getStartupApplyDelay(delayMs) {
        const remainingMs = playbackStartupReadyAt ? Math.ceil(playbackStartupReadyAt - performance.now()) : 0;
        return Math.max(delayMs, remainingMs > 0 ? remainingMs : 0);
    }

    function publishState(enabled = isEnabled()) {
        const state = {
            enabled,
            quality: preferredQuality,
        };
        const serializedState = JSON.stringify(state);

        document.documentElement.setAttribute(STATE_ATTR, serializedState);
        window.dispatchEvent(new Event(STATE_EVENT));
    }

    function isAdblockReadyForCurrentUrl() {
        const raw = document.documentElement.getAttribute(ADBLOCK_READY_ATTR);
        if (!raw) return false;

        try {
            const state = JSON.parse(raw);
            return state?.href === location.href;
        } catch {
            return false;
        }
    }

    function clearAdblockGateTimer() {
        if (!adblockGateTimer) return;
        clearTimeout(adblockGateTimer);
        adblockGateTimer = 0;
    }

    function flushPendingAdblockGateApply() {
        if (!pendingAdblockGateWindowMs) return;

        const windowMs = pendingAdblockGateWindowMs;
        pendingAdblockGateWindowMs = 0;
        if (isEnabled()) startQualityApplyBurst(windowMs);
    }

    function markAdblockReady() {
        if (featureOptions.adblockPopupEnabled && !isAdblockReadyForCurrentUrl()) return;

        adblockReady = true;
        adblockGateTimedOut = false;
        clearAdblockGateTimer();
        flushPendingAdblockGateApply();
    }

    function resetAdblockGate() {
        clearAdblockGateTimer();
        pendingAdblockGateWindowMs = 0;
        adblockGateTimedOut = false;
        adblockReady = !featureOptions.adblockPopupEnabled || isAdblockReadyForCurrentUrl();
    }

    function shouldWaitForAdblock() {
        return featureOptions.adblockPopupEnabled && !adblockReady && !adblockGateTimedOut;
    }

    // 콜백 인자(예: onBodyReady의 observer)가 창 길이로 들어와도 마감이 NaN이 되지 않게 기본 창으로 되돌린다.
    function normalizeBurstWindowMs(windowMs) {
        return Number.isFinite(windowMs) && windowMs > 0 ? windowMs : APPLY_BURST_WINDOW_MS;
    }

    function requestQualityApplyBurst(windowMs = APPLY_BURST_WINDOW_MS) {
        if (!isEnabled()) return;
        windowMs = normalizeBurstWindowMs(windowMs);

        if (!shouldWaitForAdblock()) {
            startQualityApplyBurst(windowMs);
            return;
        }

        pendingAdblockGateWindowMs = Math.max(pendingAdblockGateWindowMs, windowMs);
        if (adblockGateTimer) return;

        adblockGateTimer = setTimeout(() => {
            adblockGateTimer = 0;
            adblockGateTimedOut = true;
            flushPendingAdblockGateApply();
        }, ADBLOCK_GATE_TIMEOUT_MS);
    }

    function parseResult(requestId) {
        const raw = document.documentElement.getAttribute(RESULT_ATTR);
        if (!raw) return null;

        try {
            const result = JSON.parse(raw);
            return result?.requestId === requestId ? result : null;
        } catch {
            return null;
        }
    }

    function applyQualityInPageContext() {
        const requestId = `${Date.now()}:${++requestSeq}`;
        const payload = {
            requestId,
            quality: preferredQuality,
        };

        document.documentElement.setAttribute(REQUEST_ATTR, JSON.stringify(payload));
        window.dispatchEvent(new Event(APPLY_EVENT));

        return (
            parseResult(requestId) || {
                requestId,
                status: "pending",
                reason: "page-handler-missing",
            }
        );
    }

    async function applyPreferredQuality() {
        if (!isEnabled()) return "disabled";
        if (applyInProgress) {
            applyAgainRequested = true;
            return "pending";
        }

        applyInProgress = true;
        applyAgainRequested = false;

        try {
            const result = applyQualityInPageContext();
            return result.waitForEvent ? "waiting" : result.status || "pending";
        } finally {
            applyInProgress = false;
            if (applyAgainRequested && isEnabled()) scheduleQualityApplyRun(0);
        }
    }

    function scheduleQualityApplyRun(delayMs) {
        delayMs = getStartupApplyDelay(delayMs);
        const dueAt = performance.now() + delayMs;

        if (applyTimer) {
            if (applyDueAt <= dueAt) return;
            clearTimeout(applyTimer);
        }

        applyDueAt = dueAt;
        applyTimer = setTimeout(runQualityApply, delayMs);
    }

    function startQualityApplyBurst(windowMs = APPLY_BURST_WINDOW_MS) {
        if (!isEnabled()) return;
        windowMs = normalizeBurstWindowMs(windowMs);

        const now = performance.now();
        if (!applyBurstDeadline || now > applyBurstDeadline) applyBurstStartedAt = now;
        applyBurstDeadline = Math.max(applyBurstDeadline, now + windowMs);
        scheduleQualityApplyRun(0);
    }

    async function runQualityApply() {
        applyTimer = 0;
        applyDueAt = 0;
        if (!isEnabled()) return;

        const result = await applyPreferredQuality();
        if (!isEnabled()) return;

        if (result === "already" || result === "blocked" || result === "waiting") return;
        if (performance.now() >= applyBurstDeadline) return;

        const elapsed = performance.now() - applyBurstStartedAt;
        if (result === "selected") return;

        scheduleQualityApplyRun(elapsed < FAST_RETRY_WINDOW_MS ? FAST_RETRY_DELAY_MS : SLOW_RETRY_DELAY_MS);
    }

    function clearAutoQualityTimers() {
        if (applyTimer) {
            clearTimeout(applyTimer);
            applyTimer = 0;
        }
        applyDueAt = 0;
        if (pageChangeTimer) {
            clearTimeout(pageChangeTimer);
            pageChangeTimer = 0;
        }
        applyBurstDeadline = 0;
        applyBurstStartedAt = 0;
        clearAdblockGateTimer();
        pendingAdblockGateWindowMs = 0;
    }

    function handlePageChange() {
        if (stopIfContextLost()) return;
        if (location.href === lastUrl) return;
        lastUrl = location.href;
        resetAdblockGate();
        publishState();
        markPlaybackStartupWindow();

        if (!isEnabled()) {
            clearAutoQualityTimers();
            return;
        }

        if (pageChangeTimer) clearTimeout(pageChangeTimer);
        pageChangeTimer = setTimeout(() => {
            pageChangeTimer = 0;
            requestQualityApplyBurst();
        }, PAGE_CHANGE_APPLY_DELAY_MS);
    }

    function mutationCouldAffectQuality(mutation) {
        if (isVodRoute()) return mutationMatchesSelector(mutation, "video");
        return mutationMatchesSelector(
            mutation,
            "video, :is([class*='pzp'], [id*='player'], [class*='player']):not(.cheese-spanner-player-tooltip)"
        );
    }

    function startDomObserver() {
        if (domObserver) return;

        domObserver = createMutationObserverSync({
            feature: "자동 화질",
            onMutations(mutations) {
                handlePageChange();
                if (!isEnabled()) return;
                if (!playerMutations(mutations).some(mutationCouldAffectQuality)) return;
                scheduleDomApply();
            },
            // onBodyReady(observer, target)의 인자를 창 길이로 넘기지 않는다.
            onBodyReady: () => requestQualityApplyBurst(),
        });
    }

    function stopDomObserver() {
        if (domObserver) {
            domObserver.disconnectAll?.();
            domObserver.disconnect();
            domObserver = null;
        }
    }

    function installAdblockReadyListener() {
        if (adblockReadyListenerInstalled) return;
        adblockReadyListenerInstalled = true;
        window.addEventListener(ADBLOCK_READY_EVENT, markAdblockReady);
    }

    function uninstallAdblockReadyListener() {
        if (!adblockReadyListenerInstalled) return;
        adblockReadyListenerInstalled = false;
        window.removeEventListener(ADBLOCK_READY_EVENT, markAdblockReady);
    }

    function installRuntime() {
        if (runtimeInstalled || stopIfContextLost()) return;
        runtimeInstalled = true;
        installAdblockReadyListener();
        if (!removePageChangeDetection) {
            removePageChangeDetection = startPageChangeDetection(handlePageChange);
        }
        startDomObserver();
        markPlaybackStartupWindow();
        if (isEnabled()) requestQualityApplyBurst();
    }

    function teardownRuntime() {
        runtimeInstalled = false;
        scheduleDomApply.cancel();
        clearAutoQualityTimers();
        stopDomObserver();
        uninstallAdblockReadyListener();
        if (removePageChangeDetection) {
            removePageChangeDetection();
            removePageChangeDetection = null;
        }
    }

    // bindFeatureOptions가 옵션 변경 시 호출하는 진입점으로, 런타임 설치/해제 여부를 여기서 결정한다.
    function applyOptions(options) {
        if (stopIfContextLost()) return;
        if (
            optionsLoaded &&
            featureOptions.autoQualityEnabled === options.autoQualityEnabled &&
            featureOptions.autoQualityPreferred === options.autoQualityPreferred &&
            featureOptions.adblockPopupEnabled === options.adblockPopupEnabled
        )
            return;
        optionsLoaded = true;
        featureOptions = options;
        preferredQuality = options.autoQualityPreferred;
        if (!featureOptions.adblockPopupEnabled || isAdblockReadyForCurrentUrl()) {
            markAdblockReady();
        }
        publishState();
        if (!featureOptions.autoQualityEnabled) {
            teardownRuntime();
            return;
        }

        // Enabled installs runtime listeners; route support only gates scheduled work.
        installRuntime();
        if (isEnabled()) {
            requestQualityApplyBurst();
            return;
        }

        clearAutoQualityTimers();
    }

    bindFeatureOptions(applyOptions);

    onReady(() => {
        if (featureOptions.autoQualityEnabled) installRuntime();
    });
})();
