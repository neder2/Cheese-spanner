/** 행 정체성, 블라인드 원문 캐시, 운영자 메시지와 재사용 안정화 상태를 소유한다.
 * isolated world. 의존: chatTools.parser, utils.normSpace.
 * createMessageStore는 개별 root·행 binding·timer를 캡슐화한다.
 * onChange에는 DOM 참조가 없는 불변 스냅샷을 보내고, 읽음은 명령으로 받는다.
 * recordId는 기존 message 객체의 정체성을 대신해 같은 네이티브 ID가 재등장해도 구분한다.
 */
(() => {
    "use strict";
    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    const namespace = (root.chatTools = root.chatTools || {});
    const parser = namespace.parser;
    const { normSpace } = root.utils;
    const {
        MODERATOR_COLLECTED_ATTR,
        MODERATOR_HIGHLIGHT_ATTR,
        MODERATOR_HIGHLIGHT_COLOR,
        MESSAGE_ID_ATTRS,
        getAttr,
        isBlindNoticeText,
        getCacheMessageIdentity,
        getCacheRowReuseSignal,
    } = namespace.parser;
    const DEFAULT_MAX_MODERATOR_MESSAGES = 100;
    const MAX_ORIGINAL_MESSAGES = 500;
    const MAX_RETIRED_MESSAGE_IDS = 500;
    const MAX_NATIVE_OBSERVATIONS = 500;
    // 보관 개수로 목록에서 밀려난 메시지의 정체성 상한이에요. DOM에 남은 백로그가 다시 그려질 때 새 기록으로
    // 되살아나지 않게 해요. 재마운트 후보도 보관 개수 + 이 상한까지 둬요.
    const MAX_EVICTED_MODERATOR_MESSAGES = 500;

    const MODERATOR_REUSE_STABILITY_CHECK_MS = 100;

    const MODERATOR_REUSE_REQUIRED_STABLE_PASSES = 2;

    const ID_ATTRS = [...MESSAGE_ID_ATTRS, "id"];

    namespace.createMessageStore = function createMessageStore({ onChange = () => {} } = {}) {
        let chatRoot = null;
        let moderatorEnabled = true;
        let maxModeratorMessages = DEFAULT_MAX_MODERATOR_MESSAGES;
        let moderatorMessages = [];
        // 보관 개수로 목록에서만 빠진 메시지(오래된 순)예요. 패널·읽음·알림에는 나오지 않고, 원본 행이
        // 새 노드나 새 root로 다시 그려질 때 같은 메시지로 다시 붙이는 데만 써요. 채널 정리 때 함께 비워요.
        let evictedModeratorMessages = [];
        // Native key/user/time identities stay private and live only as long as retained records.
        // Panel IDs remain local counters; a later render of the same native message reuses its record.
        const nativeModeratorMessages = new Map();
        const nativeObservationOrders = new Map();
        let rowObservationOrders = new WeakMap();
        let nextObservationOrder = 1;
        let moderatorRowBindings = new WeakMap();
        let pendingModeratorRemounts = [];
        const moderatorRowTransitions = new Map();
        const moderatorTransitionOwnerships = new Map();
        let rowMutationRevisions = new WeakMap();
        let rowIds = new WeakMap();
        // DOM 원문을 실제로 저장한 뒤에만 제거된 하위 트리의 캐시를 정리한다.
        let rowOriginalTexts = null;
        // Same-root remounts may reuse an explicit message ID. Keep only text and identity,
        // never detached DOM nodes, and discard this bounded cache with the root/session.
        const originalMessages = new Map();
        const pageMessageIds = new Set();
        let retiredPageMessageIds = new Set();
        // 채널 이동 직전 목록에 있던 행과 그때의 메시지 정체성이다. 치지직은 이전 채널 목록을
        // 연결 정리 때 늦게 비우므로, 같은 메시지로 남은 동안에는 새 채널 기록으로 수집하지 않는다.
        // 이전 목록 상태가 새 노드로 다시 그려질 수 있어 확인된 명시적 ID도 다음 채널 이동까지만 남긴다.
        let retiredRows = new WeakMap();
        let retiredMessageIds = new Set();
        let retiredNativeMessageIds = new Set();

        function clearOriginalMessages() {
            rowOriginalTexts = null;
            originalMessages.clear();
        }
        let nextRowId = 1;
        let nextModeratorTransitionId = 1;
        let nextModeratorRemountSequence = 1;
        let nextRecordId = 1;

        // 정체성 비교용 본문이에요. 이미지 토큰은 표시 이름이 겹칠 수 있어 parser의 textKey(원래 alt·title·src
        // 포함)로 비교하고, 표시·기록에는 text만 써요. textKey가 없는 입력은 text와 같게 다뤄요.
        function cloneBodyParts(bodyParts) {
            return Array.isArray(bodyParts) && bodyParts.length
                ? bodyParts.map((part) =>
                      part?.type === "image"
                          ? { type: "image", src: part.src, alt: part.alt }
                          : { type: "text", value: part?.value || "" }
                  )
                : [];
        }

        function getTextKey(parsed) {
            return typeof parsed?.textKey === "string" ? parsed.textKey : parsed?.text || "";
        }

        function getMessageFingerprint(parsed) {
            return `${parsed.role}:${parsed.author}:${getTextKey(parsed)}`;
        }

        function getExplicitMessageId(row) {
            for (const attr of ID_ATTRS) {
                const value = normSpace(getAttr(row, attr));
                if (value) return `${attr}:${value}`;
            }
            return "";
        }

        function hasNativeCollectionRole(parsed) {
            const message = parsed.pageSource?.message;
            return (
                parsed.nativeCoherent === true &&
                ((message?.roleState === "known" &&
                    (parsed.roomRole === "broadcaster" || parsed.roomRole === "manager")) ||
                    (message?.verifiedState === "known" &&
                        (parsed.verifiedMarkType === "PARTNER" || parsed.verifiedMarkType === "CHALLENGER")))
            );
        }

        function isCoherentNormalMessage(parsed) {
            return (
                parsed.nativeCoherent === true &&
                parsed.nativeIdentity &&
                parsed.pageSource?.message?.status === "NORMAL" &&
                parsed.text &&
                !parsed.isBlind &&
                !parsed.hasPendingBodyImage
            );
        }

        function observationOrder(parsed) {
            const previous = rowObservationOrders.get(parsed.node);
            const nativeId = parsed.nativeCoherent === true ? parsed.nativeIdentity : "";
            if (nativeId && nativeObservationOrders.has(nativeId)) return nativeObservationOrders.get(nativeId);
            const reuseSignal = getCacheRowReuseSignal(parsed.node);
            const sameRowMessage =
                previous &&
                previous.reuseSignal === reuseSignal &&
                (previous.id === parsed.id || (!previous.nativeId && nativeId)) &&
                previous.author === parsed.author &&
                previous.textKey === getTextKey(parsed);
            const order = sameRowMessage ? previous.order : nextObservationOrder++;
            rowObservationOrders.set(parsed.node, {
                id: parsed.id,
                nativeId,
                reuseSignal,
                author: parsed.author,
                textKey: getTextKey(parsed),
                order,
            });
            if (nativeId) {
                nativeObservationOrders.set(nativeId, order);
                if (nativeObservationOrders.size > MAX_NATIVE_OBSERVATIONS)
                    nativeObservationOrders.delete(nativeObservationOrders.keys().next().value);
            }
            return order;
        }

        function observeModeratorMessage(parsed) {
            const coherent = isCoherentNormalMessage(parsed);
            const metadata = parsed.pageSource?.message;
            if (
                (coherent && (metadata.roleState === "missing" || metadata.verifiedState === "missing")) ||
                (parsed.role && parsed.text && parsed.nativeCoherent !== false)
            )
                parsed.observationOrder = observationOrder(parsed);
            // Apply both provisional badges and later role corrections while this row still owns the message.
            if (coherent) collectModeratorMessage(parsed, { deferNotify: true });
        }

        function canRefineDomModeratorBinding(binding, parsed) {
            if (
                !binding ||
                binding.message.nativeRoleConfirmed ||
                !parsed.nativeIdentity ||
                (parsed.nativeCoherent !== true &&
                    !(parsed.nativeCoherent === null && parsed.roleSource === "dom" && binding.role === parsed.role)) ||
                (binding.message.nativeIdentity && binding.message.nativeIdentity !== parsed.nativeIdentity)
            )
                return false;
            // Identity-only bridge data keeps the existing DOM classification. Role changes still
            // require a coherent native body and metadata; an inconsistent snapshot never upgrades.
            const explicitId = getExplicitMessageId(parsed.node);
            return (
                binding.root === chatRoot &&
                binding.rowReuseSignal === getCacheRowReuseSignal(parsed.node) &&
                binding.author === parsed.author &&
                (binding.role === parsed.role || parsed.roleSource === "native") &&
                binding.textKey === getTextKey(parsed) &&
                (!explicitId || explicitId === binding.messageId)
            );
        }

        function getMessageId(row, parsed) {
            const explicitId = getExplicitMessageId(row);
            const rowReuseSignal = getCacheRowReuseSignal(row);
            const messageFingerprint = getMessageFingerprint(parsed);
            const cached = rowIds.get(row);
            const binding = moderatorRowBindings.get(row);
            if (parsed.nativeIdentity) {
                let id = nativeModeratorMessages.get(parsed.nativeIdentity)?.id;
                if (!id && canRefineDomModeratorBinding(binding, parsed)) {
                    // A late MAIN bridge may identify an already collected row. Upgrade its private
                    // identity without replacing the record, selection or read state.
                    id = binding.messageId;
                }
                if (!id && cached?.nativeIdentity === parsed.nativeIdentity) id = cached.id;
                if (!id) id = `native:${nextRowId++}`;
                rowIds.set(row, {
                    id,
                    nativeIdentity: parsed.nativeIdentity,
                    rowReuseSignal,
                    messageFingerprint,
                    role: parsed.role,
                    author: parsed.author,
                });
                return id;
            }
            if (explicitId) return explicitId;
            const keepsCollectedIdentity =
                cached &&
                cached.rowReuseSignal === rowReuseSignal &&
                cached.role === parsed.role &&
                cached.author === parsed.author &&
                parsed.isBlind === true &&
                binding?.messageId === cached.id;
            if (
                !cached ||
                cached.rowReuseSignal !== rowReuseSignal ||
                (!keepsCollectedIdentity && cached.messageFingerprint !== messageFingerprint)
            ) {
                rowIds.set(row, {
                    id: `row:${nextRowId}`,
                    rowReuseSignal,
                    messageFingerprint,
                    role: parsed.role,
                    author: parsed.author,
                });
                nextRowId += 1;
            } else if (keepsCollectedIdentity) {
                cached.messageFingerprint = messageFingerprint;
            }

            return rowIds.get(row)?.id || `${parsed.role}:${parsed.author}:${parsed.text}`;
        }

        function pageMessageIdentity(source) {
            const message = source?.message;
            return message ? JSON.stringify([message.key, message.user, message.time]) : "";
        }

        function clearPageMessages() {
            clearOriginalMessages();
            pageMessageIds.clear();
            retiredPageMessageIds.clear();
            parser.clearPageOriginalCache();
        }

        function retirePageMessages() {
            retiredPageMessageIds = new Set(pageMessageIds);
            pageMessageIds.clear();
            clearOriginalMessages();
            parser.clearPageOriginalCache();
        }

        function cacheOriginalMessageText(row, parsed, source = null) {
            if (source) {
                // Native props and rendered text can update in separate mutations. Never bind old DOM text
                // to a newly observed native identity; native messages use only their own validated original.
                rowOriginalTexts?.delete(row);
                const identity = getCacheMessageIdentity(row, parsed.textEl);
                if (identity) originalMessages.delete(identity);
                const pageIdentity = pageMessageIdentity(source);
                if (!pageIdentity || retiredPageMessageIds.has(pageIdentity)) return;
                pageMessageIds.delete(pageIdentity);
                pageMessageIds.add(pageIdentity);
                if (pageMessageIds.size > MAX_ORIGINAL_MESSAGES)
                    pageMessageIds.delete(pageMessageIds.values().next().value);
                return;
            }
            if (parsed.isBlind || !parsed.text || isBlindNoticeText(parsed.text)) return;
            const rowReuseSignal = getCacheRowReuseSignal(row);
            const cached = rowOriginalTexts?.get(row);
            const identity = getCacheMessageIdentity(row, parsed.textEl);
            if (
                cached &&
                (cached.rowReuseSignal !== rowReuseSignal || cached.identity !== identity) &&
                cached.author === parsed.author &&
                cached.sourceTextEl === parsed.textEl &&
                cached.textKey === getTextKey(parsed)
            ) {
                // 재사용 표식만 먼저 바뀐 행을 기존 메시지 상태로 다시 파싱해도
                // 낡은 원문을 새 행 소유 캐시로 덮어쓰지 않는다.
                rowOriginalTexts.delete(row);
                if (cached.identity) originalMessages.delete(cached.identity);
                return;
            }
            const bodyParts = cloneBodyParts(parsed.bodyParts);
            if (identity && parsed.author) {
                originalMessages.delete(identity);
                originalMessages.set(identity, { author: parsed.author, rowReuseSignal, text: parsed.text, bodyParts });
                if (originalMessages.size > MAX_ORIGINAL_MESSAGES) {
                    originalMessages.delete(originalMessages.keys().next().value);
                }
            }
            rowOriginalTexts ??= new WeakMap();
            rowOriginalTexts.set(row, {
                author: parsed.author,
                identity: getCacheMessageIdentity(row, parsed.textEl),
                rowReuseSignal,
                root: chatRoot,
                sourceTextEl: parsed.textEl instanceof Element ? parsed.textEl : null,
                text: parsed.text,
                textKey: getTextKey(parsed),
                bodyParts,
            });
        }

        function lookupCachedOriginal(row, parsed, source = null) {
            const pageIdentity = pageMessageIdentity(source);
            if (source) {
                if (!pageIdentity || source.message.status === "NORMAL" || retiredPageMessageIds.has(pageIdentity))
                    return { text: "", bodyParts: [] };
                const text = source.original || "";
                return {
                    text,
                    bodyParts: text ? parser.buildOriginalBodyParts(text, source.originalEmojis) : [],
                };
            }
            const cached = rowOriginalTexts?.get(row);
            const identity = getCacheMessageIdentity(row, parsed.textEl);
            if (!cached) {
                const original = identity && originalMessages.get(identity);
                return original &&
                    original.author === parsed.author &&
                    original.rowReuseSignal === getCacheRowReuseSignal(row)
                    ? { text: original.text, bodyParts: cloneBodyParts(original.bodyParts) }
                    : { text: "", bodyParts: [] };
            }
            const hasIdentityMismatch = cached.identity || identity ? cached.identity !== identity : false;
            const hasRowReuseSignalMismatch = cached.rowReuseSignal !== getCacheRowReuseSignal(row);
            const hasAuthorMismatch = cached.author && parsed.author && cached.author !== parsed.author;
            const hasUnownedTextElement =
                !cached.identity &&
                (!(cached.sourceTextEl instanceof Element) ||
                    !(parsed.textEl instanceof Element) ||
                    cached.sourceTextEl !== parsed.textEl);
            if (
                cached.root !== chatRoot ||
                hasIdentityMismatch ||
                hasRowReuseSignalMismatch ||
                hasAuthorMismatch ||
                hasUnownedTextElement
            ) {
                rowOriginalTexts.delete(row);
                if (cached.identity) originalMessages.delete(cached.identity);
                return { text: "", bodyParts: [] };
            }

            return { text: cached.text, bodyParts: cloneBodyParts(cached.bodyParts) };
        }

        function lookupCachedOriginalText(row, parsed, source = null) {
            return lookupCachedOriginal(row, parsed, source).text;
        }

        function buildModeratorSnapshot(parsed) {
            const rowReuseSignal = getCacheRowReuseSignal(parsed.node);
            const identityKey = [parsed.id, rowReuseSignal, parsed.author, parsed.role, getTextKey(parsed)]
                .map((value) => String(value || ""))
                .join("\u001f");
            return {
                messageId: parsed.id,
                nativeIdentity: parsed.nativeIdentity || "",
                identityKey,
                author: parsed.author,
                role: parsed.role,
                text: parsed.text,
                textKey: getTextKey(parsed),
                rowReuseSignal,
                root: chatRoot,
            };
        }

        function isExplicitModeratorMessageId(messageId) {
            return Boolean(messageId && !String(messageId).startsWith("row:"));
        }

        function finalizeModeratorTransitionOwnership(row, expectedOwnership = null) {
            const ownership = moderatorTransitionOwnerships.get(row);
            if (!ownership || (expectedOwnership && ownership !== expectedOwnership)) return;
            moderatorTransitionOwnerships.delete(row);
            const binding = moderatorRowBindings.get(row);
            if (binding?.transitionId === ownership.transitionId) delete binding.transitionId;
        }

        function clearModeratorTransitionOwnerships() {
            for (const [row, ownership] of moderatorTransitionOwnerships) {
                finalizeModeratorTransitionOwnership(row, ownership);
            }
        }

        function retractModeratorTransitionOwnerships({ deferNotify = false } = {}) {
            const messages = new Set(
                Array.from(moderatorTransitionOwnerships.values(), (ownership) => ownership.message).filter(Boolean)
            );
            let removed = false;
            for (const message of messages) {
                removed = removeModeratorMessage(message, { deferNotify: true }) || removed;
            }
            if (removed && !deferNotify) publish();
        }

        function cancelModeratorTransition(row) {
            const transition = moderatorRowTransitions.get(row);
            if (!transition) return;
            if (transition.timerId !== null) clearTimeout(transition.timerId);
            moderatorRowTransitions.delete(row);
        }

        function clearModeratorTransitions() {
            for (const transition of moderatorRowTransitions.values()) {
                if (transition.timerId !== null) clearTimeout(transition.timerId);
            }
            moderatorRowTransitions.clear();
        }

        function removeModeratorHighlight(row) {
            if (!(row instanceof HTMLElement)) return;
            if (row.hasAttribute(MODERATOR_HIGHLIGHT_ATTR)) row.removeAttribute(MODERATOR_HIGHLIGHT_ATTR);
            if (row.style.getPropertyValue(MODERATOR_HIGHLIGHT_COLOR))
                row.style.removeProperty(MODERATOR_HIGHLIGHT_COLOR);
        }

        function syncModeratorHighlight(parsed) {
            const row = parsed.node;
            if (!(row instanceof HTMLElement)) return;
            if (!isModeratorBoxEnabled()) {
                removeModeratorHighlight(row);
                return;
            }
            const color = parsed.authorColor || "currentColor";
            // style도 원본 채팅 observer가 보므로 실제 색이 달라진 경우에만 쓴다.
            if (row.style.getPropertyValue(MODERATOR_HIGHLIGHT_COLOR) !== color) {
                row.style.setProperty(MODERATOR_HIGHLIGHT_COLOR, color);
            }
            if (row.getAttribute(MODERATOR_HIGHLIGHT_ATTR) !== "1") row.setAttribute(MODERATOR_HIGHLIGHT_ATTR, "1");
        }

        function clearModeratorHighlights() {
            for (const row of document.querySelectorAll(`[${MODERATOR_HIGHLIGHT_ATTR}]`)) removeModeratorHighlight(row);
        }

        function detachModeratorRowBinding(row) {
            const binding = moderatorRowBindings.get(row);
            moderatorRowBindings.delete(row);
            row?.removeAttribute?.(MODERATOR_COLLECTED_ATTR);
            removeModeratorHighlight(row);
            binding?.message.nodes.delete(row);
            return binding || null;
        }

        function bindModeratorRow(row, message, snapshot) {
            const previous = moderatorRowBindings.get(row)?.message;
            if (previous && previous !== message) previous.nodes.delete(row);
            moderatorRowBindings.set(row, {
                ...snapshot,
                message,
            });
            row.setAttribute(MODERATOR_COLLECTED_ATTR, "1");
            message.nodes.add(row);
        }

        function registerModeratorTransitionOwnership(row, message, snapshot, transition) {
            if (!transition || !message) return;
            const ownership = {
                transitionId: transition.transitionId,
                sourceRow: row,
                sourceReuseSignal: snapshot.rowReuseSignal,
                sourceIdentityKey: snapshot.identityKey,
                nativeIdentity: snapshot.nativeIdentity,
                message,
                messageId: snapshot.messageId,
                author: snapshot.author,
                role: snapshot.role,
                text: snapshot.text,
                textKey: snapshot.textKey,
                root: chatRoot,
                retractable: true,
            };
            moderatorTransitionOwnerships.set(row, ownership);
            const binding = moderatorRowBindings.get(row);
            if (binding?.message === message) binding.transitionId = ownership.transitionId;
        }

        function getModeratorTransitionDisposition(ownership, parsed) {
            if (!ownership?.retractable || ownership.sourceRow !== parsed.node || ownership.root !== chatRoot) {
                return "retract";
            }

            // A new server message ends the previous row generation. Its local native ID is not
            // a correction to the old candidate, even when React reuses the very same DOM row.
            if (
                ownership.nativeIdentity &&
                parsed.nativeIdentity &&
                ownership.nativeIdentity !== parsed.nativeIdentity
            ) {
                return "finalize";
            }

            const snapshot = buildModeratorSnapshot(parsed);
            if (
                ownership.sourceReuseSignal !== snapshot.rowReuseSignal &&
                (ownership.sourceReuseSignal || snapshot.rowReuseSignal)
            ) {
                return "finalize";
            }

            const ownedExplicitId = isExplicitModeratorMessageId(ownership.messageId);
            const currentExplicitId = isExplicitModeratorMessageId(snapshot.messageId);
            if (
                (ownedExplicitId || currentExplicitId) &&
                String(ownership.messageId || "") !== String(snapshot.messageId || "")
            ) {
                return "retract";
            }
            if (!parsed.role || !parsed.text) return "retract";

            const matchesOwnedIdentity =
                ownership.author === parsed.author &&
                ownership.role === parsed.role &&
                ownership.textKey === getTextKey(parsed);
            if (matchesOwnedIdentity) return "keep";
            // With a verified native identity, a later body update still belongs to this candidate.
            // Retract its earlier mixed state instead of finalizing it as a separate message.
            if (ownership.nativeIdentity && ownership.nativeIdentity === parsed.nativeIdentity) return "retract";

            // 명시적인 재사용 신호가 같은데 역할·작성자·본문 조합이 달라졌다면
            // 이번 세대의 중간 혼합 상태로 수집된 항목이다. 신호가 없는 행은 별도
            // mutation batch의 완전히 다른 운영자 fingerprint를 다음 세대로 본다.
            return ownership.sourceReuseSignal || snapshot.rowReuseSignal ? "retract" : "finalize";
        }

        function removeModeratorMessage(message, { deferNotify = false } = {}) {
            const messages = moderatorMessages.includes(message) ? moderatorMessages : evictedModeratorMessages;
            const messageIndex = messages.indexOf(message);
            if (messageIndex < 0) return false;

            messages.splice(messageIndex, 1);
            if (nativeModeratorMessages.get(message.nativeIdentity) === message)
                nativeModeratorMessages.delete(message.nativeIdentity);

            for (const row of message.nodes) detachModeratorRowBinding(row);

            for (const [row, ownership] of moderatorTransitionOwnerships) {
                if (ownership.message !== message) continue;
                if (moderatorRowBindings.get(row)?.message === message) detachModeratorRowBinding(row);
                finalizeModeratorTransitionOwnership(row, ownership);
            }
            pendingModeratorRemounts = pendingModeratorRemounts.filter((candidate) => candidate.message !== message);

            if (!deferNotify) publish();
            return true;
        }

        function evictModeratorMessageForCapacity(message) {
            const messageIndex = moderatorMessages.indexOf(message);
            if (messageIndex < 0) return false;

            moderatorMessages.splice(messageIndex, 1);
            for (const [row, ownership] of moderatorTransitionOwnerships) {
                if (ownership.message === message) finalizeModeratorTransitionOwnership(row, ownership);
            }
            evictedModeratorMessages.push(message);
            if (evictedModeratorMessages.length > MAX_EVICTED_MODERATOR_MESSAGES) {
                const expired = evictedModeratorMessages.splice(
                    0,
                    evictedModeratorMessages.length - MAX_EVICTED_MODERATOR_MESSAGES
                );
                for (const item of expired) {
                    if (nativeModeratorMessages.get(item.nativeIdentity) === item)
                        nativeModeratorMessages.delete(item.nativeIdentity);
                }
            }
            return true;
        }

        // 같은 ID는 같은 메시지예요. 보관 중인 기록을 먼저 찾고, 밀려난 기록이면 목록에 다시 넣지 않고 행만 잇게 해요.
        function findKnownModeratorMessage(messageId) {
            if (!messageId) return null;
            return (
                moderatorMessages.find((item) => item.id === messageId) ||
                evictedModeratorMessages.find((item) => item.id === messageId) ||
                null
            );
        }

        function trimModeratorMessages() {
            const max = getMaxModeratorMessages();
            if (moderatorMessages.length <= max) return;

            const removed = moderatorMessages.slice(0, moderatorMessages.length - max);
            // 용량 제한은 목록에서만 오래된 항목을 내보낸다. 살아 있는 원본 행의
            // binding/marker까지 지우면 늦은 style·동일 본문 mutation이 그 항목을
            // 새 메시지로 다시 수집해 최근 항목을 밀어낼 수 있다.
            for (const message of removed) {
                evictModeratorMessageForCapacity(message);
            }
        }

        function isSameBoundModeratorMessage(binding, parsed) {
            if (parsed.nativeCoherent === false) return false;
            if (!binding || binding.messageId !== parsed.id) return false;
            if (binding.author !== parsed.author || binding.role !== parsed.role) return false;
            return binding.textKey === getTextKey(parsed) || parsed.isBlind === true;
        }

        function moderatorBadges(parsed) {
            if (parsed.domRole && parsed.domRole !== parsed.role) return [];
            return Array.isArray(parsed.badges) ? parsed.badges : [];
        }

        function backfillModeratorMessage(existing, parsed, { deferNotify = false } = {}) {
            if (!existing.nativeIdentity && parsed.nativeIdentity) {
                existing.nativeIdentity = parsed.nativeIdentity;
                nativeModeratorMessages.set(parsed.nativeIdentity, existing);
            }
            // Native identity can arrive before the role/grade fields. Keep DOM-based eligibility
            // correctable until native metadata independently confirms a collection target.
            if (hasNativeCollectionRole(parsed)) existing.nativeRoleConfirmed = true;
            // Keep the recorded author/body through blind transitions and partial DOM updates.
            // A coherent native snapshot may refine the role of the same server message without
            // replacing its record ID or making a read message unread again.
            let backfilled = false;
            const parsedBadges = moderatorBadges(parsed);
            if (
                parsed.nativeCoherent === true &&
                parsed.roleSource === "native" &&
                parsed.nativeIdentity === existing.nativeIdentity &&
                parsed.role &&
                existing.role !== parsed.role
            ) {
                existing.role = parsed.role;
                existing.badges = parsedBadges;
                backfilled = true;
            }
            const existingBadges = Array.isArray(existing.badges) ? existing.badges : [];
            if (!existingBadges.length && parsedBadges.length) {
                existing.badges = parsedBadges;
                backfilled = true;
            }
            if (!existing.authorColor && parsed.authorColor) {
                existing.authorColor = parsed.authorColor;
                backfilled = true;
            }
            if (
                parsed.timestamp &&
                existing.timestamp !== parsed.timestamp &&
                (!existing.timestamp || !String(existing.id || "").startsWith("row:"))
            ) {
                existing.timestamp = parsed.timestamp;
                backfilled = true;
            }
            if (
                !existing.bodyParts?.length &&
                Array.isArray(parsed.bodyParts) &&
                parsed.bodyParts.length &&
                existing.text === parsed.text
            ) {
                existing.bodyParts = cloneBodyParts(parsed.bodyParts);
                backfilled = true;
            }
            if (backfilled && !deferNotify) publish();
        }

        function isMatchingModeratorRemount(binding, parsed) {
            if (!binding?.message || !String(binding.message.id || "").startsWith("row:")) return false;
            if (!String(parsed.id || "").startsWith("row:") || binding.root !== chatRoot) return false;
            if (
                (binding.message.nativeIdentity || parsed.nativeIdentity) &&
                binding.message.nativeIdentity !== parsed.nativeIdentity
            )
                return false;
            if (
                binding.author !== parsed.author ||
                binding.role !== parsed.role ||
                binding.textKey !== getTextKey(parsed)
            )
                return false;
            // 원본 메시지 시각(분 단위)이 양쪽에 있고 다르면 같은 문구의 다른 메시지예요. 시각이 같거나 한쪽에
            // 없을 때는 같은 메시지라는 근거가 아니므로 기존 판단을 따라요.
            const knownTimestamp = binding.message.timestamp;
            if (knownTimestamp && parsed.timestamp && knownTimestamp !== parsed.timestamp) return false;

            const nextRowReuseSignal = getCacheRowReuseSignal(parsed.node);
            return !(binding.rowReuseSignal && nextRowReuseSignal && binding.rowReuseSignal !== nextRowReuseSignal);
        }

        function isRemountCandidateForRow(candidate, row) {
            return candidate.addedRoots.some((root) => root === row || root.contains(row));
        }

        function findModeratorRemount(parsed) {
            return (
                pendingModeratorRemounts.find(
                    (candidate) =>
                        isRemountCandidateForRow(candidate, parsed.node) &&
                        isMatchingModeratorRemount(candidate, parsed)
                ) || null
            );
        }

        // 안정화 대기 행이 scan 시점에 맡아 둔 후보예요. scan이 끝나 공용 후보가 비워진 뒤 최종 확인에서만 써요.
        // 다른 행이 이미 가져갔거나, 기록이 지워졌거나, 다른 원본 행에 다시 붙은 후보는 쓰지 않아요.
        function findReservedModeratorRemount(parsed, candidates) {
            if (!Array.isArray(candidates) || !candidates.length) return null;
            return (
                candidates.find((candidate) => {
                    if (candidate.claimed || !isRemountCandidateForRow(candidate, parsed.node)) return false;
                    const message = candidate.message;
                    if (!moderatorMessages.includes(message) && !evictedModeratorMessages.includes(message))
                        return false;
                    if (message.nodes.size) return false;
                    return isMatchingModeratorRemount(candidate, parsed);
                }) || null
            );
        }

        function findAnyModeratorRemount(parsed, transition = null) {
            return findModeratorRemount(parsed) || findReservedModeratorRemount(parsed, transition?.remountCandidates);
        }

        // 다시 그려진 백로그는 이전 목록과 같은 상대 순서예요. 같은 재마운트(후보 묶음)의 후보를 아직 맡고 있는
        // 앞쪽 안정화 대기 행이 있으면, 그 행이 확정될 때까지 뒤 행은 후보를 가져가지 않아요. 그래야 동기 확정·
        // 타이머 완료 순서와 관계없이 행 순서대로 후보가 소비되고, 앞 행의 후보가 뒤 행 확정만으로 폐기되지 않아요.
        function hasEarlierPendingRemountRow(row, group) {
            if (!(row instanceof Element) || !group) return false;
            for (const [otherRow, transition] of moderatorRowTransitions) {
                if (otherRow === row || !transition.remountCandidates.length) continue;
                if (!otherRow.isConnected || transition.root !== chatRoot || !chatRoot?.contains(otherRow)) continue;
                if (otherRow.contains(row) || row.contains(otherRow)) continue;
                if (!(otherRow.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
                if (transition.remountCandidates.some((candidate) => !candidate.claimed && candidate.group === group))
                    return true;
            }
            return false;
        }

        function isWaitingForEarlierRemountRow(parsed, transition = null) {
            if (!isModeratorBoxEnabled() || !parsed.role || !parsed.text) return false;
            if (findKnownModeratorMessage(parsed.id)) return false;
            const candidate = findAnyModeratorRemount(parsed, transition);
            return Boolean(candidate && hasEarlierPendingRemountRow(parsed.node, candidate.group));
        }

        function claimModeratorRemount(binding, parsed) {
            // 같은 내용의 행이 여러 개 함께 재마운트돼도 제거·추가 순서대로 한 번씩만
            // 넘겨준다. 후보는 같은 childList 교체의 추가 subtree 안에서만 쓸 수 있다.
            binding.claimed = true;
            if (binding.ordered) {
                // 비운 목록에 다시 받은 백로그는 이전 목록의 뒷부분이다. 이번 후보보다 앞선
                // 후보는 백로그에 없으므로 뒤에 오는 같은 문구의 새 메시지와 잇지 않는다.
                // 안정화 대기 행이 맡아 둔 후보도 같은 순서 규칙을 따라요.
                // 같은 재마운트 묶음 안에서만 적용하고, 앞쪽 대기 행이 맡은 후보가 남아 있으면 이 행은
                // 그 행이 확정될 때까지 기다리므로(hasEarlierPendingRemountRow) 여기서 앞 행 후보를 버리지 않아요.
                const dropEarlier = (candidate) => {
                    if (candidate.ordered && candidate.group === binding.group && candidate.sequence < binding.sequence)
                        candidate.claimed = true;
                };
                pendingModeratorRemounts.forEach(dropEarlier);
                for (const transition of moderatorRowTransitions.values()) {
                    transition.remountCandidates.forEach(dropEarlier);
                }
            }
            pendingModeratorRemounts = pendingModeratorRemounts.filter((candidate) => !candidate.claimed);
            const message = binding.message;
            const rowReuseSignal = getCacheRowReuseSignal(parsed.node);
            parsed.id = message.id;
            rowIds.set(parsed.node, {
                id: message.id,
                nativeIdentity: parsed.nativeIdentity,
                rowReuseSignal,
                messageFingerprint: getMessageFingerprint(parsed),
                role: parsed.role,
                author: parsed.author,
            });
            return message;
        }

        function commitModeratorMessage(parsed, { deferNotify = false, transition = null } = {}) {
            if (!isModeratorBoxEnabled() || !parsed.role || !parsed.text) return false;

            let message =
                (parsed.nativeIdentity && nativeModeratorMessages.get(parsed.nativeIdentity)) ||
                findKnownModeratorMessage(parsed.id);
            // Immediate reads can cache two new nodes before either is committed. Resolve the native
            // record again here so both pending parses converge on the first committed local ID.
            if (message && parsed.nativeIdentity && message.nativeIdentity === parsed.nativeIdentity) {
                parsed.id = message.id;
                const cached = rowIds.get(parsed.node);
                if (cached?.nativeIdentity === parsed.nativeIdentity) cached.id = message.id;
            }
            if (!message) {
                const candidate = findAnyModeratorRemount(parsed, transition);
                if (candidate) message = claimModeratorRemount(candidate, parsed);
            }
            const added = !message;
            if (message) {
                backfillModeratorMessage(message, parsed, { deferNotify });
            } else {
                message = {
                    id: parsed.id,
                    recordId: nextRecordId++,
                    author: parsed.author,
                    role: parsed.role,
                    text: parsed.text,
                    bodyParts: cloneBodyParts(parsed.bodyParts),
                    observationOrder: parsed.observationOrder ?? observationOrder(parsed),
                    badges: moderatorBadges(parsed),
                    authorColor: parsed.authorColor || "",
                    timestamp: parsed.timestamp || "",
                    nativeIdentity: parsed.nativeIdentity || "",
                    nativeRoleConfirmed: hasNativeCollectionRole(parsed),
                    nodes: new Set(),
                    unread: true,
                };
                if ((moderatorMessages.at(-1)?.observationOrder ?? 0) <= message.observationOrder)
                    moderatorMessages.push(message);
                else {
                    const following = moderatorMessages.findIndex(
                        (item) => item.observationOrder > message.observationOrder
                    );
                    moderatorMessages.splice(following, 0, message);
                }
                if (message.nativeIdentity) nativeModeratorMessages.set(message.nativeIdentity, message);
            }

            bindModeratorRow(parsed.node, message, buildModeratorSnapshot(parsed));
            syncModeratorHighlight(parsed);
            if (added && transition && parsed.nativeCoherent !== true) {
                registerModeratorTransitionOwnership(parsed.node, message, buildModeratorSnapshot(parsed), transition);
            }
            if (added) {
                trimModeratorMessages();
                if (!deferNotify) publish();
            }
            return added;
        }

        function scheduleModeratorTransitionCheck(row, transition) {
            if (transition.timerId !== null) clearTimeout(transition.timerId);
            transition.timerId = setTimeout(
                () => confirmReusedModeratorCandidate(row),
                MODERATOR_REUSE_STABILITY_CHECK_MS
            );
        }

        function stageReusedModeratorCandidate(parsed, sourceBinding = null, { reserveRemounts = false } = {}) {
            const row = parsed.node;
            if (!(row instanceof HTMLElement) || !parsed.role || !parsed.text) {
                cancelModeratorTransition(row);
                return false;
            }

            const snapshot = buildModeratorSnapshot(parsed);
            const revision = rowMutationRevisions.get(row) || 0;
            let transition = moderatorRowTransitions.get(row);
            if (
                transition &&
                transition.generationReuseSignal !== snapshot.rowReuseSignal &&
                (transition.generationReuseSignal || snapshot.rowReuseSignal)
            ) {
                cancelModeratorTransition(row);
                transition = null;
            }
            if (!transition) {
                transition = {
                    transitionId: nextModeratorTransitionId,
                    sourceRow: row,
                    previousReuseSignal: sourceBinding?.rowReuseSignal || "",
                    sourceIdentityKey: sourceBinding?.identityKey || "",
                    generationReuseSignal: snapshot.rowReuseSignal,
                    root: chatRoot,
                    snapshotKey: snapshot.identityKey,
                    mutationRevision: revision,
                    stablePasses: 0,
                    timerId: null,
                    remountCandidates: [],
                };
                nextModeratorTransitionId += 1;
                moderatorRowTransitions.set(row, transition);
            } else {
                transition.root = chatRoot;
                transition.generationReuseSignal = snapshot.rowReuseSignal;
                transition.snapshotKey = snapshot.identityKey;
                transition.mutationRevision = revision;
                transition.stablePasses = 0;
            }
            if (reserveRemounts) {
                // 이 scan의 재마운트 후보는 scan이 끝나면 비워져요. 안정화를 기다리는 행은 최종 확인이 그 뒤에
                // 오므로, 이 행을 덮는 후보를 행·세대(transition)에 맡겨 둬요. transition이 취소되면 함께 사라져요.
                const reserved = new Set(transition.remountCandidates);
                for (const candidate of pendingModeratorRemounts) {
                    if (candidate.claimed || reserved.has(candidate)) continue;
                    if (isRemountCandidateForRow(candidate, row)) transition.remountCandidates.push(candidate);
                }
            }
            scheduleModeratorTransitionCheck(row, transition);
            return false;
        }

        function confirmReusedModeratorCandidate(row) {
            const transition = moderatorRowTransitions.get(row);
            if (!transition) return;
            transition.timerId = null;

            if (!row.isConnected || transition.root !== chatRoot || !chatRoot?.contains(row)) {
                cancelModeratorTransition(row);
                return;
            }
            if (row.querySelector("[aria-haspopup='true'][aria-expanded='true']")) {
                scheduleModeratorTransitionCheck(row, transition);
                return;
            }

            const parsed = parseChatMessage(row);
            if (!parsed.role || !parsed.text) {
                cancelModeratorTransition(row);
                return;
            }

            const snapshot = buildModeratorSnapshot(parsed);
            const revision = rowMutationRevisions.get(row) || 0;
            if (snapshot.identityKey !== transition.snapshotKey || revision !== transition.mutationRevision) {
                transition.snapshotKey = snapshot.identityKey;
                transition.mutationRevision = revision;
                transition.stablePasses = 0;
                scheduleModeratorTransitionCheck(row, transition);
                return;
            }

            transition.stablePasses += 1;
            if (transition.stablePasses < MODERATOR_REUSE_REQUIRED_STABLE_PASSES) {
                scheduleModeratorTransitionCheck(row, transition);
                return;
            }
            // 먼저 안정화됐어도 앞쪽 대기 행이 같은 재마운트 후보를 맡고 있으면 그 행의 확정을 기다려요.
            if (isWaitingForEarlierRemountRow(parsed, transition)) {
                scheduleModeratorTransitionCheck(row, transition);
                return;
            }

            moderatorRowTransitions.delete(row);
            commitModeratorMessage(parsed, { transition });
        }

        function retireMessageId(messageId) {
            retiredMessageIds.delete(messageId);
            retiredMessageIds.add(messageId);
            if (retiredMessageIds.size > MAX_RETIRED_MESSAGE_IDS) {
                retiredMessageIds.delete(retiredMessageIds.values().next().value);
            }
        }

        // 메시지를 비우기 전에 호출한다. 목록이나 root가 이동 전에 먼저 사라져도 이전
        // 채널에서 이미 수집해 확인한 명시적 ID는 같은 세대로 넘긴다.
        function retireRows(rows, destinationChannel) {
            retiredRows = new WeakMap();
            retiredMessageIds = new Set();
            retiredNativeMessageIds = new Set(
                [...evictedModeratorMessages, ...moderatorMessages]
                    .map((message) => message.nativeIdentity)
                    .filter(Boolean)
                    .slice(-MAX_RETIRED_MESSAGE_IDS)
            );
            for (const message of moderatorMessages) {
                if (isExplicitModeratorMessageId(message.id)) retireMessageId(message.id);
            }
            for (const row of rows) {
                if (!(row instanceof HTMLElement)) continue;
                const before = parser.createRowParseContext(row);
                const parsed = parser.parseChatRow(row, before);
                const source = parser.readPageMessage(row, parsed, false, !!destinationChannel, before);
                const nativeIdentity = pageMessageIdentity(source);
                if (
                    destinationChannel &&
                    source?.message?.liveChannelId === destinationChannel &&
                    nativeIdentity &&
                    !retiredNativeMessageIds.has(nativeIdentity) &&
                    parser.enrichChatRole(parsed, source).nativeCoherent === true
                )
                    continue;
                if (nativeIdentity) {
                    retiredNativeMessageIds.delete(nativeIdentity);
                    retiredNativeMessageIds.add(nativeIdentity);
                    if (retiredNativeMessageIds.size > MAX_RETIRED_MESSAGE_IDS)
                        retiredNativeMessageIds.delete(retiredNativeMessageIds.values().next().value);
                }
                const explicitId = getExplicitMessageId(row);
                retiredRows.set(row, {
                    explicitId,
                    rowReuseSignal: getCacheRowReuseSignal(row),
                    author: parsed.author,
                    text: parsed.isBlind ? "" : parsed.text,
                    textKey: parsed.isBlind ? "" : getTextKey(parsed),
                });
                if (explicitId) retireMessageId(explicitId);
            }
        }

        function isRetiredRowMessage(retired, parsed) {
            const row = parsed.node;
            const explicitId = getExplicitMessageId(row);
            if (retired.explicitId || explicitId) return retired.explicitId === explicitId;
            if (retired.rowReuseSignal !== getCacheRowReuseSignal(row)) return false;
            // 늦게 붙는 배지·색·빈 본문 채우기·블라인드 전환은 같은 이전 메시지의 갱신이다.
            if (retired.author && parsed.author && retired.author !== parsed.author) return false;
            return !retired.text || !parsed.text || parsed.isBlind === true || retired.textKey === getTextKey(parsed);
        }

        function collectModeratorMessage(parsed, { deferNotify = false } = {}) {
            const row = parsed.node;
            // Metadata and the visible body can settle in separate React mutations. Wait for a
            // coherent snapshot; a temporarily incomplete row cannot invalidate an archived message.
            if (parsed.nativeCoherent === false) {
                cancelModeratorTransition(row);
                removeModeratorHighlight(row);
                return false;
            }
            if (parsed.nativeIdentity && retiredNativeMessageIds.has(parsed.nativeIdentity)) return false;
            const retired = retiredRows.get(row);
            if (retired && isRetiredRowMessage(retired, parsed)) return false;
            // 이전 채널에서 확인한 명시적 ID는 새 노드로 다시 그려져도 이전 채널 메시지다.
            if (isExplicitModeratorMessageId(parsed.id) && retiredMessageIds.has(parsed.id)) return false;
            if (retired) {
                // 이전 채널 행 노드를 다른 메시지로 재사용했다. 바인딩된 행의 재사용처럼
                // 혼합 상태가 안정된 뒤에만 새 메시지로 수집한다.
                retiredRows.delete(row);
                if (!parsed.role || !parsed.text) return false;
                return stageReusedModeratorCandidate(parsed);
            }
            let binding = moderatorRowBindings.get(row);
            const pageMessage = parsed.pageSource?.message;
            if (
                parsed.nativeIdentity &&
                parsed.nativeCoherent === true &&
                !parsed.role &&
                pageMessage?.roleState === "known" &&
                pageMessage.verifiedState === "known"
            ) {
                const provisional =
                    nativeModeratorMessages.get(parsed.nativeIdentity) ||
                    (canRefineDomModeratorBinding(binding, parsed) ? binding.message : null);
                if (provisional && !provisional.nativeRoleConfirmed) {
                    removeModeratorMessage(provisional, { deferNotify });
                    binding = moderatorRowBindings.get(row);
                }
            }
            if (binding?.messageId === parsed.id && canRefineDomModeratorBinding(binding, parsed)) {
                cancelModeratorTransition(row);
                if (!parsed.role) {
                    const message = parsed.pageSource?.message;
                    // Invalid or incomplete metadata cannot retract a previously collected record.
                    // A known non-target role and grade can correct this DOM-only classification.
                    if (message?.roleState === "known" && message.verifiedState === "known") {
                        removeModeratorMessage(binding.message, { deferNotify });
                    } else {
                        removeModeratorHighlight(row);
                    }
                    return false;
                }
                finalizeModeratorTransitionOwnership(row);
                backfillModeratorMessage(binding.message, parsed, { deferNotify });
                bindModeratorRow(row, binding.message, buildModeratorSnapshot(parsed));
                syncModeratorHighlight(parsed);
                return false;
            }
            if (binding && isSameBoundModeratorMessage(binding, parsed)) {
                cancelModeratorTransition(row);
                backfillModeratorMessage(binding.message, parsed, { deferNotify });
                row.setAttribute(MODERATOR_COLLECTED_ATTR, "1");
                syncModeratorHighlight(parsed);
                return false;
            }

            const ownership = moderatorTransitionOwnerships.get(row);
            const disposition = ownership ? getModeratorTransitionDisposition(ownership, parsed) : "";
            if (disposition === "finalize") {
                finalizeModeratorTransitionOwnership(row, ownership);
            } else if (ownership && binding?.message !== ownership.message) {
                removeModeratorMessage(ownership.message, { deferNotify });
                binding = moderatorRowBindings.get(row);
            } else if (ownership) {
                if (disposition === "retract") {
                    removeModeratorMessage(ownership.message, { deferNotify });
                    cancelModeratorTransition(row);
                    if (!parsed.role || !parsed.text) return false;
                    return stageReusedModeratorCandidate(parsed);
                }
            }

            if (parsed.role && isCoherentNormalMessage(parsed)) {
                if (binding && binding.message.nativeIdentity !== parsed.nativeIdentity) detachModeratorRowBinding(row);
                cancelModeratorTransition(row);
                return commitModeratorMessage(parsed, { deferNotify });
            }

            if (binding) {
                const sourceBinding = detachModeratorRowBinding(row);
                if (!parsed.role || !parsed.text) {
                    cancelModeratorTransition(row);
                    return false;
                }
                return stageReusedModeratorCandidate(parsed, sourceBinding);
            }

            if (moderatorRowTransitions.has(row)) {
                return stageReusedModeratorCandidate(parsed);
            }

            if (row?.hasAttribute?.(MODERATOR_COLLECTED_ATTR)) {
                row.removeAttribute(MODERATOR_COLLECTED_ATTR);
                removeModeratorHighlight(row);
            }
            // 이름도 src도 아직 없는 본문 이미지는 늦게 채워질 수 있어요. 바로 기록하면 채워진 뒤 다른 메시지로
            // 한 번 더 기록되므로, 재사용 후보와 같은 안정화 확인을 거친 마지막 상태로 한 번만 기록해요.
            if (parsed.hasPendingBodyImage && isModeratorBoxEnabled() && parsed.role && !parsed.isBlind) {
                return stageReusedModeratorCandidate(parsed, null, { reserveRemounts: true });
            }
            // 같은 재마운트의 앞쪽 행이 아직 안정화를 기다리면 이 행도 후보를 맡긴 채 기다렸다가 행 순서대로 확정해요.
            if (isWaitingForEarlierRemountRow(parsed)) {
                return stageReusedModeratorCandidate(parsed, null, { reserveRemounts: true });
            }
            return commitModeratorMessage(parsed, { deferNotify });
        }

        function clearModeratorState() {
            clearOriginalMessages();
            clearModeratorTransitions();
            clearModeratorTransitionOwnerships();
            clearModeratorHighlights();
            for (const row of Array.from(document.querySelectorAll(`[${MODERATOR_COLLECTED_ATTR}]`))) {
                row.removeAttribute(MODERATOR_COLLECTED_ATTR);
            }
            moderatorMessages = [];
            evictedModeratorMessages = [];
            nativeModeratorMessages.clear();
            nativeObservationOrders.clear();
            rowObservationOrders = new WeakMap();
            rowIds = new WeakMap();
            moderatorRowBindings = new WeakMap();
            pendingModeratorRemounts = [];
            rowMutationRevisions = new WeakMap();
            publish();
        }

        function bumpRowMutationRevision(row) {
            if (!(row instanceof HTMLElement)) return 0;
            const next = (rowMutationRevisions.get(row) || 0) + 1;
            rowMutationRevisions.set(row, next);
            return next;
        }

        function getCollectedModeratorRow(row) {
            if (!(row instanceof Element)) return null;
            // 수집 표시는 바깥 wrapper 에 붙는데 mutation 경로의 row 는 안쪽
            // 컨테이너로 정규화될 수 있어서 조상까지 확인한다 (closest 는 자신 포함).
            const collectedRow = row.closest(`[${MODERATOR_COLLECTED_ATTR}]`);
            if (!collectedRow) return null;
            if (moderatorRowBindings.has(collectedRow)) return collectedRow;
            collectedRow.removeAttribute(MODERATOR_COLLECTED_ATTR);
            return null;
        }

        function needsRemountCandidate(binding) {
            return String(binding?.message?.id || "").startsWith("row:");
        }

        function queueModeratorRemounts(
            bindings,
            addedNodes,
            root = chatRoot,
            { preserveAcrossEmptyScan = false, ordered = false } = {}
        ) {
            const addedRoots = Array.from(addedNodes || []);
            if (!addedRoots.length && root) return;

            // 한 번의 재마운트(제거·추가 또는 root 교체)에서 나온 후보 묶음이에요. 행 순서 대기와 앞선 후보 정리는
            // 같은 묶음 안에서만 비교해요. 비운 목록은 행을 하나씩 지워 제거 레코드가 여러 개(호출도 여러 번)로
            // 올 수 있어요. 같은 root에서 다음 첫 hydration 전까지 남은 순서 후보가 있으면 같은 비움으로 보고 그
            // 묶음을 이어 써요. 첫 hydration의 finishScan이 공용 후보를 비우면 다음 비움은 새 묶음이에요.
            const group =
                (ordered &&
                    pendingModeratorRemounts.find(
                        (candidate) =>
                            candidate.ordered &&
                            !candidate.claimed &&
                            candidate.root === root &&
                            candidate.preserveAcrossEmptyScan === preserveAcrossEmptyScan
                    )?.group) ||
                {};
            for (const binding of bindings) {
                if (!needsRemountCandidate(binding)) continue;
                if (pendingModeratorRemounts.some((candidate) => candidate.message === binding.message)) continue;
                pendingModeratorRemounts.push({
                    ...binding,
                    root,
                    addedRoots,
                    preserveAcrossEmptyScan,
                    ordered,
                    group,
                    sequence: nextModeratorRemountSequence++,
                    claimed: false,
                });
            }
            // 후보는 원본 행 binding에서만 나오므로 보관 개수로 자르면 밀려난 오래된 행이 새 기록으로 돌아와요.
            const maxCandidates = getMaxModeratorMessages() + MAX_EVICTED_MODERATOR_MESSAGES;
            if (pendingModeratorRemounts.length > maxCandidates) {
                pendingModeratorRemounts.splice(0, pendingModeratorRemounts.length - maxCandidates);
            }
        }

        function clearOriginalTextCachesInRemovedSubtree(node) {
            if (!(node instanceof Element)) return [];
            for (const row of Array.from(moderatorRowTransitions.keys())) {
                if (row === node || node.contains(row)) cancelModeratorTransition(row);
            }
            for (const [row, ownership] of moderatorTransitionOwnerships) {
                if (row === node || node.contains(row)) finalizeModeratorTransitionOwnership(row, ownership);
            }

            const boundRows = new Set();
            if (moderatorRowBindings.has(node) || node.hasAttribute(MODERATOR_COLLECTED_ATTR)) boundRows.add(node);
            for (const row of node.querySelectorAll(`[${MODERATOR_COLLECTED_ATTR}]`)) boundRows.add(row);
            const detachedBindings = [];
            for (const row of boundRows) {
                const binding = detachModeratorRowBinding(row);
                if (binding && !binding.message.nodes.size) detachedBindings.push(binding);
            }

            if (!rowOriginalTexts) return detachedBindings;
            rowOriginalTexts.delete(node);
            for (const el of node.querySelectorAll("*")) rowOriginalTexts.delete(el);
            return detachedBindings;
        }

        function adoptObservedChatRoot(node) {
            const rootChanged = chatRoot !== node;
            // 새 목록이 늦게 붙으면 그동안 root와 addedRoots를 비운 후보만 유지한다.
            const detachedBindings = !chatRoot && node ? pendingModeratorRemounts : [];
            if (rootChanged) {
                clearOriginalMessages();
                clearModeratorTransitions();
                clearModeratorTransitionOwnerships();
                pendingModeratorRemounts = [];
            }
            // 밀려난 기록도 원본 행 binding을 유지하므로 오래된 순서대로 함께 후보로 넘겨요.
            for (const message of [...evictedModeratorMessages, ...moderatorMessages]) {
                for (const row of message.nodes) {
                    if (!node?.contains(row)) {
                        const binding = detachModeratorRowBinding(row);
                        if (binding && !message.nodes.size) detachedBindings.push(binding);
                        continue;
                    }
                    if (rootChanged) {
                        const binding = moderatorRowBindings.get(row);
                        if (binding) binding.root = node;
                    }
                }
            }
            chatRoot = node;
            // 채팅 접기/펼치기나 플레이어 모드 전환은 목록 root를 통째로
            // 교체하면서 같은 id-less 백로그 행을 새 DOM으로 다시 만든다. 새 root의
            // 첫 full scan 안에서만 기존 binding을 후보로 넘겨 같은 메시지가 다시
            // 수집되지 않게 한다. 공용 후보는 sync 종료 시 폐기되므로 이후 실제로 도착한
            // 동일 문구 메시지는 별도 메시지로 계속 수집된다. 단, 새 root가 빈 채로
            // 먼저 sync되면 실제 채팅 행을 처리할 첫 hydration까지 후보를 유지한다.
            // 첫 hydration에서 안정화를 기다리는 행(과 그 뒤에서 순서를 기다리는 행)이 맡은
            // 후보만 그 행의 transition과 함께 최종 확인까지 남고, 취소 때 함께 사라진다.
            if (rootChanged && detachedBindings.length) {
                queueModeratorRemounts(detachedBindings, node ? [node] : [], node, {
                    preserveAcrossEmptyScan: true,
                });
            }
        }

        function removeSubtrees(removedNodes, addedRoots, { isListCleared = null } = {}) {
            const detachedBindings = [];
            for (const node of removedNodes) {
                detachedBindings.push(...clearOriginalTextCachesInRemovedSubtree(node));
            }
            // 네이티브·명시 ID가 있는 행은 자신의 ID로 연결한다. 목록 비움 검사는
            // 행 순서로 다시 연결할 후보가 있을 때만 필요하다.
            if (!detachedBindings.some(needsRemountCandidate)) return;
            if (addedRoots.length) {
                queueModeratorRemounts(detachedBindings, addedRoots);
                return;
            }
            // 같은 방송의 채팅 재연결은 목록을 먼저 비우고(close) 다음 배치에 최근 채팅을 다시
            // 붙인다. 목록이 완전히 빈 경우에만 id 없는 기록을 다음 hydration 한 번 동안 순서대로
            // 후보로 남긴다. 그 뒤 실제로 도착한 같은 문구 메시지는 새 메시지로 수집된다.
            // 행별 제거 레코드마다 호출돼도 같은 비움의 후보는 한 묶음으로 이어져 순서 규칙이 목록 전체에 적용된다.
            if (chatRoot?.isConnected && isListCleared?.()) {
                queueModeratorRemounts(detachedBindings, [chatRoot], chatRoot, {
                    preserveAcrossEmptyScan: true,
                    ordered: true,
                });
            }
        }

        function parseChatMessage(row, keepOriginal = false, needsRoleForText = null) {
            const before = parser.createRowParseContext(row);
            const domParsed = parser.parseChatRow(row, before);
            // 문구 숨김만 사용하면 일치하는 본문에만 역할 예외가 필요하다. 이전 수집 기록을
            // 보완하거나 다른 채널의 행을 구분하는 동안은 기존처럼 원본을 확인한다.
            const skipSource =
                typeof needsRoleForText === "function" &&
                !keepOriginal &&
                !moderatorEnabled &&
                !moderatorMessages.length &&
                !evictedModeratorMessages.length &&
                !retiredRows.has(row) &&
                !needsRoleForText(domParsed.text);
            // 수집·문구 예외·닉네임·원문은 DOM 배지와 무관하게 한 번의 검증 응답을 공유한다.
            // 응답 속성을 지운 뒤의 같은 동기 검사에서만 스타일 조회를 재사용한다.
            // 저장 객체와 나중의 역할 재검사에는 컨텍스트를 넘기지 않는다.
            const check = {};
            const source = skipSource
                ? null
                : parser.readPageMessage(row, domParsed, keepOriginal, false, before, check);
            const parsed = parser.enrichChatRole(domParsed, source, check.after);
            parsed.domRole = domParsed.role;
            parsed.pageSource = source;
            parsed.nativeIdentity = pageMessageIdentity(parsed.pageSource);
            parsed.id = getMessageId(row, parsed);
            return parsed;
        }

        function publish() {
            // 패널에는 DOM binding을 노출하지 않는다. 화면의 읽음 변경은 markRead로만 반영한다.
            onChange(
                moderatorMessages.map((message) =>
                    Object.freeze({
                        id: message.id,
                        recordId: message.recordId,
                        author: message.author,
                        role: message.role,
                        text: message.text,
                        bodyParts: Object.freeze((message.bodyParts || []).map((part) => Object.freeze({ ...part }))),
                        badges: Object.freeze(message.badges.map((badge) => Object.freeze({ ...badge }))),
                        authorColor: message.authorColor,
                        timestamp: message.timestamp,
                        unread: message.unread,
                    })
                )
            );
        }

        function markRead(messageIds) {
            const ids = new Set(messageIds);
            let changed = false;
            for (const message of moderatorMessages) {
                if (!message.unread || !ids.has(message.id)) continue;
                message.unread = false;
                changed = true;
            }
            if (changed) publish();
        }

        function cancelPending() {
            clearModeratorTransitions();
            clearModeratorTransitionOwnerships();
            pendingModeratorRemounts = [];
        }

        function resetRoot() {
            clearOriginalMessages();
            cancelPending();
            chatRoot = null;
        }

        function configure({ enabled, maximum }) {
            moderatorEnabled = enabled === true;
            maxModeratorMessages = Number.isFinite(maximum) && maximum > 0 ? maximum : DEFAULT_MAX_MODERATOR_MESSAGES;
            trimModeratorMessages();
            if (!moderatorEnabled) {
                pendingModeratorRemounts = [];
                nativeObservationOrders.clear();
                rowObservationOrders = new WeakMap();
                clearModeratorTransitions();
                retractModeratorTransitionOwnerships({ deferNotify: true });
                clearModeratorHighlights();
            }
            publish();
        }

        function finishScan(processedRows) {
            pendingModeratorRemounts = processedRows
                ? []
                : pendingModeratorRemounts.filter(
                      (candidate) =>
                          candidate.preserveAcrossEmptyScan === true &&
                          candidate.root === chatRoot &&
                          chatRoot?.isConnected
                  );
            trimModeratorMessages();
            publish();
        }

        function isModeratorBoxEnabled() {
            return moderatorEnabled;
        }
        function getMaxModeratorMessages() {
            return maxModeratorMessages;
        }

        return {
            parseChatMessage,
            observe: observeModeratorMessage,
            collect: collectModeratorMessage,
            cacheOriginal: cacheOriginalMessageText,
            pageMessageIdentity,
            clearOriginals: clearOriginalMessages,
            clearPageMessages,
            retirePageMessages,
            originalText: lookupCachedOriginalText,
            originalContent: lookupCachedOriginal,
            removeHighlight: removeModeratorHighlight,
            collectedRow: getCollectedModeratorRow,
            noteMutation: bumpRowMutationRevision,
            removeSubtrees,
            retireRows,
            adoptRoot: adoptObservedChatRoot,
            clear: clearModeratorState,
            configure,
            finishScan,
            cancelPending,
            resetRoot,
            markRead,
            hasBinding: (row) => moderatorRowBindings.has(row),
            boundRecordId: (row) => moderatorRowBindings.get(row)?.message?.recordId ?? null,
            clearRemounts: () => {
                pendingModeratorRemounts = [];
                for (const transition of moderatorRowTransitions.values()) transition.remountCandidates = [];
            },
        };
    };
})();
