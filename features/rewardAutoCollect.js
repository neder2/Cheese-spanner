/**
 * features/rewardAutoCollect.js — 채팅 사이드바의 통나무 수령 버튼과 서버가 제공한 비시청 claim을 자동 수집한다.
 *
 * 동작 위치: 라이브와 채팅 팝업의 aside#aside-chatting(채팅 사이드바) 내부.
 * 하는 일:
 *   - aside#aside-chatting 하위에서 실측된 시청 보상 알림과 보상 창 수령 버튼만 클릭한다.
 *     문구만 비슷한 채팅·랭킹·프로필 버튼은 허용하지 않는다.
 *   - 구독/팔로우/로그인/결제 등(BLOCKED_ACTION_RE)에 해당하면 즉시 제외해 오클릭을 막는다.
 *   - 가장 점수가 높은 버튼을 지연 후 클릭하고, 보상 상태 서명당 한 번만 실행해 중복 클릭을 막는다.
 *   - MutationObserver를 채팅 aside에만 연결하고, 변경된 버튼 후보만 모아 증분 검사한다.
 *   - 라이브 채널의 log-power claim 목록을 주기적으로 확인하고 WATCH_1_HOUR를 제외한 claim만 API로 수령한다.
 *     1시간 시청 보상은 치지직이 표시한 버튼을 통해서만 수령한다.
 * 의존: CheeseSpanner.utils(bindFeatureOptions, createMutationObserverSync, isLiveRoute, normSpace, startPageChangeDetection).
 * 옵션 키: rewardAutoCollectEnabled.
 * DOM 마커: data-bcra-clicked(현재 보상 상태의 클릭 완료 표시 attribute).
 */
(() => {
    const {
        bindFeatureOptions,
        createContextLossGuard,
        createMutationObserverSync,
        isLiveRoute,
        normSpace,
        startPageChangeDetection,
    } = CheeseSpanner.utils;

    const CLICKED_ATTR = "data-bcra-clicked";
    const SCAN_ROOT_SELECTOR = "aside#aside-chatting";
    const CHAT_INPUT_HIDDEN_SELECTOR =
        'aside#aside-chatting[data-bcia-active="1"]:not([data-bcia-open="1"]) > [data-bcia-input="1"]';
    const POINTER_CHECK_ATTR = "data-bcia-pointer-check";
    const CANDIDATE_SELECTOR = 'button, [role="button"], a[href]';
    const ADDED_BUTTON_SELECTOR = 'button[type="button"]:not([aria-haspopup]):not([aria-expanded])';
    const SCAN_THROTTLE_MS = 250;
    const COMPLETED_SIGNATURE_RELEASE_MS = 750;
    const MAX_COMPLETED_SIGNATURES = 32;
    const MAX_COMPLETED_API_CLAIMS = 64;
    const CLICK_DELAY_MS = 800;
    const API_CLAIM_POLL_MS = 30000;
    const API_REQUEST_TIMEOUT_MS = 12000;
    const WATCH_CLAIM_TYPE = "WATCH_1_HOUR";
    const LOG_POWER_API_ORIGIN = "https://api.chzzk.naver.com";
    const ANCESTOR_STATE_ATTRIBUTES = new Set([
        "class",
        "style",
        "aria-disabled",
        "aria-hidden",
        "disabled",
        "hidden",
        "inert",
        "data-bcia-active",
        "data-bcia-open",
        "data-bcia-input",
    ]);

    const WATCH_REWARD_ROW_SIGNAL_RE = /^(?:1시간|60분)(?:라이브)?시청(?:후)?(?:보상|인증)$/;
    const WATCH_NOTICE_LABEL_RE = /^\d+시간시청통나무파워배달완료!$/;
    const WATCH_NOTICE_BUTTON_RE = /^\d+시간시청통나무파워배달완료!\d[\d,.]*받기$/;
    const POWER_AMOUNT_BUTTON_RE = /^\d[\d,.]*파워$/;
    const BLOCKED_ACTION_RE =
        /구독|팔로우|로그인|결제|쿠폰|선물|기프트|후원|충전|구매|subscribe|follow|login|payment|pay|coupon|gift|present|donate|donation|purchase|membership/;

    let unbindOptions = null;
    let enabled = false;
    let pageHidden = false;
    let routePath = "";
    let domObserver = null;
    let removePageChangeDetection = null;
    let scanRoot = null;
    let scanTimer = 0;
    let fullScanRequested = true;
    let apiPollTimer = 0;
    let apiCheckTimer = 0;
    let apiCheckInFlight = false;
    let apiRequestGeneration = 0;
    let apiAbortController = null;
    let apiChannelId = null;
    const dirtyCandidates = new Set();
    const knownRewardCandidates = new Set();
    const pendingClicks = new Map();
    const completedSignatures = new Map();
    const completedApiClaims = new Set();

    function compactSignal(value) {
        return String(value || "")
            .toLowerCase()
            .replace(/[\s_-]+/g, "");
    }

    const stopIfContextLost = createContextLossGuard(() => {
        enabled = false;
        syncRuntime();
        unbindOptions?.();
    });

    function isEnabled() {
        return enabled && !pageHidden && !stopIfContextLost() && isLiveRoute();
    }

    function getElementText(el) {
        return normSpace(el?.textContent || "");
    }

    function getAttributeSignal(el) {
        if (!(el instanceof Element)) return "";

        const parts = [];
        for (const name of el.getAttributeNames?.() || []) {
            const value = el.getAttribute(name);
            if (value) parts.push(`${name} ${value}`);
        }

        return normSpace(parts.join(" "));
    }

    function isPointerBlockedOnlyByChatInputAutoHide(el) {
        const hiddenInput = el.closest(CHAT_INPUT_HIDDEN_SELECTOR);
        if (!hiddenInput || hiddenInput.hasAttribute(POINTER_CHECK_ATTR)) return false;
        if (hiddenInput.style?.pointerEvents === "none") return false;
        if (hiddenInput.parentElement && getComputedStyle(hiddenInput.parentElement).pointerEvents === "none")
            return false;
        for (let node = el; node && node !== hiddenInput; node = node.parentElement) {
            if (node.style?.pointerEvents === "none") return false;
            if (node !== el) {
                const nodeStyle = getComputedStyle(node);
                if (nodeStyle.display === "none" || nodeStyle.visibility === "hidden") return false;
            }
        }
        // 자동 숨김의 포인터 규칙만 잠시 제외해 입력 영역 자체에 걸린 사이트의 차단도 확인한다.
        hiddenInput.setAttribute(POINTER_CHECK_ATTR, "1");
        try {
            return getComputedStyle(el).pointerEvents !== "none";
        } finally {
            hiddenInput.removeAttribute(POINTER_CHECK_ATTR);
        }
    }

    function isUsableButton(el) {
        if (!(el instanceof HTMLElement)) return false;
        if (!el.isConnected) return false;
        if (el.disabled === true || el.hasAttribute("disabled")) return false;
        if (el.closest('[aria-disabled="true"], [aria-hidden="true"], [disabled], [hidden], [inert]')) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        return style.pointerEvents !== "none" || isPointerBlockedOnlyByChatInputAutoHide(el);
    }

    function hasClassPrefix(el, prefix) {
        return Array.from(el.classList).some((name) => name.startsWith(prefix));
    }

    function getWatchRewardRowSignal(el) {
        const row = el?.parentElement;
        if (row?.tagName !== "LI" || row.parentElement?.tagName !== "UL" || !row.closest('[role="alertdialog"]'))
            return "";
        const labels = Array.from(row.children).filter((child) => child.tagName === "SPAN");
        if (labels.length !== 1) return "";
        return compactSignal(getElementText(labels[0]));
    }

    function isWatchRewardPowerButton(el, ownCompact) {
        return (
            hasClassPrefix(el, "_button_") &&
            POWER_AMOUNT_BUTTON_RE.test(ownCompact) &&
            WATCH_REWARD_ROW_SIGNAL_RE.test(getWatchRewardRowSignal(el))
        );
    }

    function isWatchRewardNoticeButton(el, ownCompact) {
        if (!WATCH_NOTICE_BUTTON_RE.test(ownCompact) || !hasClassPrefix(el, "_button_")) return false;
        const children = Array.from(el.children);
        // Recorded watch-reward notice: direct label span, power SVG, then amount/claim text.
        // Match semantic class prefixes, not the deployment-specific CSS hash or line suffix.
        return (
            children.length === 2 &&
            children[0].tagName === "SPAN" &&
            hasClassPrefix(children[0], "_text_") &&
            WATCH_NOTICE_LABEL_RE.test(compactSignal(getElementText(children[0]))) &&
            children[1].localName === "svg" &&
            (hasClassPrefix(children[1], "_icon_power_") || hasClassPrefix(children[1], "icon_power_"))
        );
    }

    function canBeRewardButton(el) {
        return (
            el.tagName === "BUTTON" &&
            el.getAttribute("type") === "button" &&
            !el.hasAttribute("aria-haspopup") &&
            !el.hasAttribute("aria-expanded") &&
            !hasClassPrefix(el, "_ranking_button_")
        );
    }

    function scoreRewardButton(el) {
        const ownText = getElementText(el);
        const ownCompact = compactSignal(`${ownText} ${getAttributeSignal(el)}`);
        const ownTextCompact = compactSignal(ownText);
        // Only the two recorded native button structures are authorized for automatic collection.
        // Recheck here at click time as React may reuse a previously valid node.
        if (
            !canBeRewardButton(el) ||
            BLOCKED_ACTION_RE.test(ownCompact) ||
            (!isWatchRewardNoticeButton(el, ownTextCompact) && !isWatchRewardPowerButton(el, ownTextCompact))
        ) {
            knownRewardCandidates.delete(el);
            return 0;
        }
        knownRewardCandidates.add(el);
        if (!isUsableButton(el)) return 0;
        return 6;
    }

    function getLiveChannelId() {
        const match = String(location.pathname || "").match(/^\/live\/([a-f0-9]{32})(?:\/|$)/i);
        return match ? match[1] : null;
    }

    function getLogPowerUrl(channelId) {
        return `${LOG_POWER_API_ORIGIN}/service/v1/channels/${encodeURIComponent(channelId)}/log-power`;
    }

    function getClaimUrl(channelId, claimId) {
        return `${getLogPowerUrl(channelId)}/claims/${encodeURIComponent(claimId)}`;
    }

    function rememberCompletedApiClaim(key) {
        completedApiClaims.delete(key);
        completedApiClaims.add(key);
        while (completedApiClaims.size > MAX_COMPLETED_API_CLAIMS) {
            completedApiClaims.delete(completedApiClaims.values().next().value);
        }
    }

    function isCurrentApiRequest(generation, channelId) {
        return (
            isEnabled() &&
            generation === apiRequestGeneration &&
            channelId === apiChannelId &&
            channelId === getLiveChannelId()
        );
    }

    function fetchReward(url, options) {
        const finish = CheeseSpanner.resourceMetrics?.request("통나무 보상");
        if (!finish) return fetch(url, options);
        try {
            const request = fetch(url, options);
            request.then(
                (response) => finish(response?.ok ? "ok" : response?.status === 429 ? "limit" : "error"),
                () => finish(options.signal.aborted ? "cancel" : "error")
            );
            return request;
        } catch (error) {
            finish("error");
            throw error;
        }
    }

    async function submitApiClaim(channelId, claimId, signal) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        const timeout = window.setTimeout(abort, API_REQUEST_TIMEOUT_MS);
        signal.addEventListener("abort", abort, { once: true });
        try {
            const canceled = new Promise((resolve) =>
                controller.signal.addEventListener("abort", () => resolve(null), { once: true })
            );
            return await Promise.race([
                canceled,
                fetchReward(getClaimUrl(channelId, claimId), {
                    method: "PUT",
                    credentials: "include",
                    signal: controller.signal,
                }),
            ]);
        } catch (_) {
            return null;
        } finally {
            window.clearTimeout(timeout);
            signal.removeEventListener("abort", abort);
        }
    }

    async function collectAvailableApiClaims() {
        if (!isEnabled() || apiCheckInFlight) return;
        const channelId = getLiveChannelId();
        if (!channelId) return;

        if (apiChannelId !== channelId) {
            apiChannelId = channelId;
            completedApiClaims.clear();
        }

        const generation = apiRequestGeneration;
        const controller = new AbortController();
        apiAbortController = controller;
        apiCheckInFlight = true;
        // The list deadline includes reading its JSON. Each claim has its own deadline.
        const deadline = window.setTimeout(() => {
            if (generation !== apiRequestGeneration) return;
            apiRequestGeneration += 1;
            apiCheckInFlight = false;
            apiAbortController = null;
            controller.abort();
        }, API_REQUEST_TIMEOUT_MS);
        controller.signal.addEventListener("abort", () => window.clearTimeout(deadline), { once: true });

        try {
            const response = await fetchReward(getLogPowerUrl(channelId), {
                credentials: "include",
                signal: controller.signal,
            });
            if (!response?.ok) return;

            const data = await response.json();
            window.clearTimeout(deadline);
            if (!isCurrentApiRequest(generation, channelId)) return;
            const claims = Array.isArray(data?.content?.claims) ? data.content.claims : [];
            if (claims.length > MAX_COMPLETED_API_CLAIMS) return;
            const attemptedClaimIds = new Set();

            for (const claim of claims) {
                if (!isCurrentApiRequest(generation, channelId)) return;
                if (String(claim?.claimType || "").toUpperCase() === WATCH_CLAIM_TYPE) continue;
                if (typeof claim?.claimType !== "string" || !claim.claimType.trim()) continue;
                if (typeof claim.claimId !== "string" && !Number.isSafeInteger(claim.claimId)) continue;

                const claimId = String(claim.claimId);
                if (!/^[A-Za-z0-9_-]{1,128}$/.test(claimId) || attemptedClaimIds.has(claimId)) continue;
                attemptedClaimIds.add(claimId);

                const claimKey = `${channelId}:${claimId}`;
                if (completedApiClaims.has(claimKey)) continue;

                const claimResponse = await submitApiClaim(channelId, claimId, controller.signal);
                if (!isCurrentApiRequest(generation, channelId)) return;
                if (claimResponse?.ok) rememberCompletedApiClaim(claimKey);
            }
        } catch (error) {
            if (error?.name !== "AbortError") return;
        } finally {
            window.clearTimeout(deadline);
            if (generation === apiRequestGeneration) {
                apiCheckInFlight = false;
                apiAbortController = null;
            }
        }
    }

    function scheduleApiClaimCheck() {
        if (!isEnabled() || apiCheckTimer || apiCheckInFlight || !getLiveChannelId()) return;
        apiCheckTimer = window.setTimeout(() => {
            apiCheckTimer = 0;
            void collectAvailableApiClaims();
        }, 0);
    }

    function startApiCollection() {
        const channelId = getLiveChannelId();
        if (!channelId) {
            stopApiCollection();
            return;
        }
        if (apiPollTimer && channelId === apiChannelId) return;
        if (apiChannelId !== channelId) {
            apiRequestGeneration += 1;
            apiAbortController?.abort();
            apiAbortController = null;
            apiCheckInFlight = false;
            apiChannelId = channelId;
            completedApiClaims.clear();
        }
        scheduleApiClaimCheck();
        apiPollTimer ||= window.setInterval(scheduleApiClaimCheck, API_CLAIM_POLL_MS);
    }

    function stopApiCollection(preserveCompleted = false) {
        apiRequestGeneration += 1;
        apiAbortController?.abort();
        apiAbortController = null;
        apiCheckInFlight = false;

        if (apiCheckTimer) window.clearTimeout(apiCheckTimer);
        if (apiPollTimer) window.clearInterval(apiPollTimer);
        apiCheckTimer = 0;
        apiPollTimer = 0;
        if (!preserveCompleted) {
            apiChannelId = null;
            completedApiClaims.clear();
        }
    }

    function getScanRoot() {
        const root = document.querySelector(SCAN_ROOT_SELECTOR);
        return root instanceof HTMLElement && root.isConnected ? root : null;
    }

    function getFullCandidateList(root = scanRoot) {
        if (!(root instanceof HTMLElement) || !root.isConnected) return [];
        return Array.from(root.querySelectorAll(CANDIDATE_SELECTOR));
    }

    function findRewardButtons(candidates, root = scanRoot) {
        if (!(root instanceof HTMLElement) || !root.isConnected) return [];
        const matches = [];

        for (const candidate of candidates || []) {
            if (!(candidate instanceof HTMLElement) || !root.contains(candidate)) continue;
            const score = scoreRewardButton(candidate);
            if (score > 0) matches.push({ button: candidate, score });
        }

        matches.sort((left, right) => right.score - left.score);
        return matches.map(({ button }) => button);
    }

    function getButtonSignal(button) {
        const stateSignal = normSpace(
            `${getElementText(button)} ${button.getAttribute("aria-label") || ""} ${getWatchRewardRowSignal(button)}`
        );
        return compactSignal(stateSignal).slice(0, 180);
    }

    function getButtonSignature(button, signal = getButtonSignal(button)) {
        // SPA 주소가 먼저 바뀌어도 같은 버튼의 완료된 상태는 새 방송의 보상이 아니다.
        for (const [signature, state] of completedSignatures) {
            if (state.button === button && state.signal === signal) return signature;
        }
        return `${normSpace(location.pathname || "/").slice(0, 120)}@${signal}`;
    }

    function clearCompletedSignatureState(state) {
        if (state?.releaseTimerId) window.clearTimeout(state.releaseTimerId);
    }

    function clearCompletedSignatures() {
        for (const state of completedSignatures.values()) clearCompletedSignatureState(state);
        completedSignatures.clear();
    }

    function hasCompletedSignature(signature, button) {
        const state = completedSignatures.get(signature);
        if (!state) return false;
        if (button instanceof HTMLElement) {
            state.button = button;
            clearCompletedSignatureState(state);
            state.releaseTimerId = 0;
        }
        completedSignatures.delete(signature);
        completedSignatures.set(signature, state);
        return true;
    }

    function rememberCompletedSignature(signature, button, signal) {
        clearCompletedSignatureState(completedSignatures.get(signature));
        completedSignatures.delete(signature);
        completedSignatures.set(signature, { button, signal, releaseTimerId: 0 });
        while (completedSignatures.size > MAX_COMPLETED_SIGNATURES) {
            const oldestSignature = completedSignatures.keys().next().value;
            clearCompletedSignatureState(completedSignatures.get(oldestSignature));
            completedSignatures.delete(oldestSignature);
        }
    }

    function isCompletedSignaturePresent(signature, state, root) {
        return (
            state?.button instanceof HTMLElement &&
            root instanceof HTMLElement &&
            root.contains(state.button) &&
            getButtonSignature(state.button) === signature &&
            isUsableButton(state.button)
        );
    }

    function refreshCompletedSignatureLifetimes(root = scanRoot) {
        const activeRoot = root?.isConnected ? root : getScanRoot();

        for (const [signature, state] of completedSignatures) {
            if (isCompletedSignaturePresent(signature, state, activeRoot)) {
                clearCompletedSignatureState(state);
                state.releaseTimerId = 0;
                continue;
            }
            if (state.releaseTimerId) continue;

            state.releaseTimerId = window.setTimeout(() => {
                state.releaseTimerId = 0;
                if (completedSignatures.get(signature) !== state) return;
                const currentRoot = scanRoot?.isConnected ? scanRoot : getScanRoot();
                if (isCompletedSignaturePresent(signature, state, currentRoot)) return;
                completedSignatures.delete(signature);
            }, COMPLETED_SIGNATURE_RELEASE_MS);
        }
    }

    function clickRewardButton(button, signature) {
        if (!isEnabled() || !(button instanceof HTMLElement)) return false;
        // A previous aside may still be connected after its id moved to the current chat.
        const root = getScanRoot();
        if (!(root instanceof HTMLElement) || !root.contains(button)) return false;
        const signal = getButtonSignal(button);
        if (getButtonSignature(button, signal) !== signature) {
            scheduleClick(button);
            return false;
        }
        if (hasCompletedSignature(signature, button)) return true;
        if (scoreRewardButton(button) <= 0) return false;

        button.click();
        button.setAttribute(CLICKED_ATTR, "1");
        rememberCompletedSignature(signature, button, signal);
        return true;
    }

    function scheduleClick(button) {
        const signature = getButtonSignature(button);
        if (!signature) return;
        if (hasCompletedSignature(signature, button)) return;

        const pending = pendingClicks.get(signature);
        if (pending) {
            pending.button = button;
            return;
        }

        const state = { button, timeoutId: 0 };
        state.timeoutId = window.setTimeout(() => {
            pendingClicks.delete(signature);
            if (!clickRewardButton(state.button, signature)) requestFullScan();
        }, CLICK_DELAY_MS);
        pendingClicks.set(signature, state);
    }

    function scanRewardButtons() {
        if (!isEnabled()) return;
        const root = scanRoot?.isConnected ? scanRoot : getScanRoot();
        if (!(root instanceof HTMLElement)) return;
        if (root !== scanRoot) {
            scanRoot = root;
            fullScanRequested = true;
            knownRewardCandidates.clear();
        }
        pruneKnownRewardCandidates(root);

        const candidates = fullScanRequested ? getFullCandidateList(root) : Array.from(dirtyCandidates);
        fullScanRequested = false;
        dirtyCandidates.clear();

        for (const button of findRewardButtons(candidates, root)) scheduleClick(button);
    }

    function scheduleScan() {
        if (!isEnabled() || scanTimer) return;
        scanTimer = window.setTimeout(() => {
            scanTimer = 0;
            scanRewardButtons();
        }, SCAN_THROTTLE_MS);
    }

    function requestFullScan(root = scanRoot) {
        if (root instanceof HTMLElement) scanRoot = root;
        fullScanRequested = true;
        scheduleScan();
    }

    function hasReplaceableCompletedSignature(root = scanRoot) {
        for (const state of completedSignatures.values()) {
            if (
                state.releaseTimerId ||
                !(state.button instanceof HTMLElement) ||
                !(root instanceof HTMLElement) ||
                !root.contains(state.button)
            ) {
                return true;
            }
        }
        return false;
    }

    function rememberDirtyCandidate(candidate, root = scanRoot, rebindCompleted = false) {
        if (!(candidate instanceof HTMLElement) || !(root instanceof HTMLElement) || !root.contains(candidate)) {
            return false;
        }
        if (!canBeRewardButton(candidate)) {
            knownRewardCandidates.delete(candidate);
            return false;
        }
        dirtyCandidates.add(candidate);
        if (!rebindCompleted) return false;
        const signature = getButtonSignature(candidate);
        return Boolean(signature && hasCompletedSignature(signature, candidate));
    }

    function addDirtyCandidatesFromNode(node, root = scanRoot, includeDescendants = false, rebindCompleted = false) {
        const element = node instanceof Element ? node : node?.parentElement;
        if (!(element instanceof Element) || !(root instanceof HTMLElement) || !root.contains(element)) return false;
        let reboundCompleted = false;

        const closest = element.tagName === "BUTTON" ? element : element.closest(CANDIDATE_SELECTOR);
        reboundCompleted = rememberDirtyCandidate(closest, root, rebindCompleted) || reboundCompleted;

        // 텍스트만 추가됐다면 가까운 버튼은 다시 판정하되 부모 아래의 기존 목록은 훑지 않는다.
        if (includeDescendants && node === element && element.firstElementChild) {
            for (const candidate of element.querySelectorAll(ADDED_BUTTON_SELECTOR)) {
                reboundCompleted = rememberDirtyCandidate(candidate, root, rebindCompleted) || reboundCompleted;
            }
        }

        return reboundCompleted;
    }

    function pruneKnownRewardCandidates(root = scanRoot) {
        for (const candidate of knownRewardCandidates) {
            if (!(candidate instanceof HTMLElement) || !(root instanceof HTMLElement) || !root.contains(candidate)) {
                knownRewardCandidates.delete(candidate);
            }
        }
    }

    function addKnownRewardCandidatesInside(element, root = scanRoot) {
        if (!(element instanceof Element) || !(root instanceof HTMLElement)) return;
        for (const candidate of knownRewardCandidates) {
            if (root.contains(candidate) && element.contains(candidate)) dirtyCandidates.add(candidate);
        }
    }

    function mutationsTouchCompletedState(mutations, root = scanRoot) {
        if (completedSignatures.size === 0) return false;
        for (const state of completedSignatures.values()) {
            if (
                !(state.button instanceof HTMLElement) ||
                !(root instanceof HTMLElement) ||
                !root.contains(state.button)
            ) {
                return true;
            }
        }

        for (const mutation of mutations || []) {
            const target = mutation.target instanceof Element ? mutation.target : mutation.target?.parentElement;
            if (!(target instanceof Element)) continue;

            for (const state of completedSignatures.values()) {
                const button = state.button;
                if (!(button instanceof HTMLElement)) return true;
                if (mutation.type === "attributes" && (target.contains(button) || button.contains(target))) return true;
                if (mutation.type === "characterData" && button.contains(target)) return true;
                if (mutation.type === "childList" && (target === button || button.contains(target))) return true;
            }
        }

        return false;
    }

    function collectDirtyCandidates(mutations) {
        if (stopIfContextLost()) return;
        const root = scanRoot?.isConnected ? scanRoot : null;
        if (!(root instanceof HTMLElement)) return;
        const rebindCompleted = hasReplaceableCompletedSignature(root);
        let reboundCompleted = false;

        for (const mutation of mutations || []) {
            if (mutation.type === "characterData" || mutation.type === "attributes") {
                reboundCompleted =
                    addDirtyCandidatesFromNode(mutation.target, root, false, rebindCompleted) || reboundCompleted;
                if (mutation.type === "attributes" && ANCESTOR_STATE_ATTRIBUTES.has(mutation.attributeName)) {
                    addKnownRewardCandidatesInside(mutation.target, root);
                }
                continue;
            }
            if (mutation.type !== "childList") continue;

            if (mutation.target instanceof Element && mutation.target.tagName === "BUTTON") {
                reboundCompleted =
                    addDirtyCandidatesFromNode(mutation.target, root, false, rebindCompleted) || reboundCompleted;
            }
            // 목록 안의 실제 보상 알림도 허용한다. 일반 메시지에서 버튼 목록을 만들기 전에
            // 후보 유무만 확인한다. type·aria 속성이 나중에 바뀌면 위의 속성 경로가 처리한다.
            const inLog = mutation.target.getAttribute("role") === "log";
            for (const node of mutation.addedNodes || []) {
                if (
                    inLog &&
                    node instanceof Element &&
                    node.tagName !== "BUTTON" &&
                    !node.querySelector(ADDED_BUTTON_SELECTOR)
                )
                    continue;
                reboundCompleted = addDirtyCandidatesFromNode(node, root, true, rebindCompleted) || reboundCompleted;
            }
        }

        pruneKnownRewardCandidates(root);
        if (reboundCompleted || mutationsTouchCompletedState(mutations, root)) {
            refreshCompletedSignatureLifetimes(root);
        }
    }

    function observeScanRoot(_observer, node) {
        if (!(node instanceof HTMLElement)) return;
        dirtyCandidates.clear();
        knownRewardCandidates.clear();
        refreshCompletedSignatureLifetimes(node);
        requestFullScan(node);
    }

    function clearPendingClicks() {
        for (const state of pendingClicks.values()) window.clearTimeout(state.timeoutId);
        pendingClicks.clear();
    }

    function handlePageChange() {
        if (!isEnabled()) {
            stopObserver();
            stopApiCollection();
            return;
        }
        if (domObserver && routePath === location.pathname) return;
        routePath = location.pathname;
        clearPendingClicks();
        dirtyCandidates.clear();
        startObserver();
        startApiCollection();
    }

    function startObserver() {
        if (domObserver) {
            requestFullScan();
            return;
        }

        domObserver = createMutationObserverSync({
            feature: "통나무 보상",
            target: SCAN_ROOT_SELECTOR,
            targetAttributeFilter: ["id"],
            onTargetLost: () => {
                clearScanRoot();
                refreshCompletedSignatureLifetimes();
            },
            options: {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true,
                attributeFilter: [
                    "class",
                    "style",
                    "aria-label",
                    "aria-haspopup",
                    "aria-expanded",
                    "aria-disabled",
                    "aria-hidden",
                    "disabled",
                    "hidden",
                    "inert",
                    "title",
                    "role",
                    "type",
                    "data-bcia-active",
                    "data-bcia-open",
                    "data-bcia-input",
                ],
            },
            onMutations: collectDirtyCandidates,
            shouldSchedule: () => dirtyCandidates.size > 0,
            schedule: scheduleScan,
            onObserved: observeScanRoot,
        });
    }

    function clearScanRoot() {
        if (scanTimer) window.clearTimeout(scanTimer);
        scanTimer = 0;
        scanRoot = null;
        fullScanRequested = true;
        dirtyCandidates.clear();
        knownRewardCandidates.clear();

        clearPendingClicks();
    }

    function stopObserver(preserveCompleted = false) {
        domObserver?.disconnectAll();
        domObserver = null;
        clearScanRoot();
        if (!preserveCompleted) {
            clearCompletedSignatures();
            return;
        }
        for (const state of completedSignatures.values()) {
            clearCompletedSignatureState(state);
            state.releaseTimerId = 0;
            state.button = null;
        }
    }

    function syncRuntime(preserveCompleted = false) {
        if (!enabled || pageHidden) {
            removePageChangeDetection?.();
            removePageChangeDetection = null;
            stopObserver(preserveCompleted);
            stopApiCollection(preserveCompleted);
            return;
        }
        removePageChangeDetection ||= startPageChangeDetection(handlePageChange);
        handlePageChange();
    }

    window.addEventListener("pagehide", (event) => {
        pageHidden = true;
        syncRuntime(event.persisted === true);
    });
    window.addEventListener("pageshow", () => {
        if (!pageHidden) return;
        pageHidden = false;
        syncRuntime();
    });
    unbindOptions = bindFeatureOptions((options) => {
        if (stopIfContextLost()) return;
        const next = options.rewardAutoCollectEnabled === true;
        if (enabled === next) return;
        enabled = next;
        syncRuntime();
    });
})();
