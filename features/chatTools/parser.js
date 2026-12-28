/** 채팅 행에서 현재 작성자·본문·역할·원문 후보를 읽는 DOM 파서. 수집 상태는 보관하지 않는다.
 * isolated world. 의존: utils.normSpace, 현재 DOM과 computed style.
 * parseChatRow의 파싱 캐시는 호출 내에서만 사용하며 행 ID·수집 여부는 messageStore가 결정한다.
 * runtime·store·panel이 함께 쓰는 DOM 마커와 읽기 전용 DOM 판별 함수도 여기에서 공개한다.
 * readPageMessage는 MAIN 브리지(features/chatTimestampPage.js)에 현재 메시지의 정체성과 원문을 동기 요청하고
 * 행·본문·작성자를 다시 확인한다. 이벤트: cheese-spanner:chat-blind-source-request.
 * data-bcct-source-message·data-bcct-source-original 응답 속성은 요청 전후에 지운다.
 */
(() => {
    "use strict";
    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    const namespace = (root.chatTools = root.chatTools || {});
    const { normSpace } = root.utils;
    // React가 className을 다시 설정해도 유지되는 data 속성으로 원문 표시 상태를 연결한다.
    const BLIND_MASKED_ATTR = "data-bcct-blind-masked";

    const MODERATOR_COLLECTED_ATTR = "data-bcct-moderator-collected";

    const MODERATOR_HIGHLIGHT_ATTR = "data-bcct-moderator-highlight";

    const MODERATOR_HIGHLIGHT_COLOR = "--bcct-moderator-highlight-color";

    const MODERATOR_BOX_ATTR = "data-bcct-moderator-box";

    const MODERATOR_TRIGGER_ATTR = "data-bcct-moderator-trigger";

    const MODERATOR_ACTION_GROUP_ATTR = "data-bcct-moderator-actions";

    const CHAT_TIMESTAMP_ATTR = "data-bcmt-time";

    const CHAT_TIMESTAMP_VALUE_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

    const PLACEHOLDER_TEXT = "[블라인드 메시지: 원문 없음]";
    const PAGE_ORIGINAL_REQUEST_EVENT = "cheese-spanner:chat-blind-source-request";
    const PAGE_ORIGINAL_CLEAR_EVENT = "cheese-spanner:chat-blind-originals-clear";
    const PAGE_ORIGINAL_ATTR = "data-bcct-source-original";
    const PAGE_MESSAGE_ATTR = "data-bcct-source-message";
    const PAGE_MESSAGE_STATUSES = new Set(["NORMAL", "BLIND", "CBOTBLIND", "HIDDEN", "RECLAIM", "FILTERED"]);
    const PAGE_METADATA_STATES = new Set(["known", "missing", "invalid"]);
    const PAGE_ROOM_ROLES = Object.freeze({
        streamer: "broadcaster",
        streaming_channel_manager: "manager",
        streaming_chat_manager: "manager",
        manager: "operator",
        common_user: "viewer",
    });
    const PAGE_VERIFIED_MARK_TYPES = new Set(["PARTNER", "CHALLENGER", "OFFICIAL"]);
    const PAGE_MESSAGE_MAX_LENGTH = 32768;
    const MAX_AUTHOR_BADGES = 9;
    const MESSAGE_CONTAINER_SELECTOR = "[class*='chatting_message'], [class*='chat-message']";
    const NATIVE_NICKNAME_BUTTON = 'button[class*="_nickname_"][aria-haspopup="true"]';
    const NATIVE_MESSAGE_BODY = 'span[class*="_text_"]';
    const ROLE_POPUP_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"], [popover], [class*="popover"]';

    const ROLE_SCORE_THRESHOLD = 80;
    const ROLE_DATA_SELECTOR = "[data-role],[data-badge],[data-author-type],[data-user-role],[alt]";
    const ROLE_SOURCE_SELECTOR = "[class],[id],[data-testid]," + ROLE_DATA_SELECTOR;

    const MESSAGE_ID_ATTRS = ["data-chat-id", "data-message-id", "data-id"];

    const ROW_REUSE_SIGNAL_ATTR_RE = /^(?:data-(?:(?:virtual|row|item|list)-)?(?:key|index|position)|aria-posinset)$/i;

    const MESSAGE_DATA_SELECTOR = "[data-message-text],[data-chat-text],[data-content]";
    const AUTHOR_DATA_SELECTOR = "[data-author-name]";
    const TEXT_DATA_SELECTOR = AUTHOR_DATA_SELECTOR + "," + MESSAGE_DATA_SELECTOR;

    const MESSAGE_TEXT_SELECTORS = [
        MESSAGE_DATA_SELECTOR,
        "[class*='message']",
        "[class*='content']",
        "[class*='text']",
        "[class*='comment']",
    ].join(",");

    const AUTHOR_SELECTORS = [
        AUTHOR_DATA_SELECTOR,
        "[class*='nickname']",
        "[class*='nick']",
        "[class*='author']",
        "[class*='name']",
    ].join(",");

    const OWN_UI_SELECTOR = `[${MODERATOR_BOX_ATTR}], [${MODERATOR_TRIGGER_ATTR}], [${MODERATOR_ACTION_GROUP_ATTR}], #cheese-spanner-multiview-chat-settings, .bcct-blind-reveal`;
    const EXCLUDED_TEXT_SELECTOR = [
        "script",
        "style",
        "noscript",
        "svg",
        OWN_UI_SELECTOR,
        // 치지직(네이버)의 sr-only 클래스. clip/absolute 로 화면에 보이지 않는
        // 뱃지 설명 텍스트("명예훈장" 등)라 닉네임/본문에 섞이면 안 된다.
        // display:none 이 아니어서 isElementHidden 으로는 걸러지지 않는다.
        // 우리 확장의 블라인드 기능(bcct-blind-*)과는 이름만 비슷할 뿐 무관하다.
        ".blind",
    ].join(",");

    const ROLE_ATTR_RE = /방장|방송자|스트리머|streamer|owner|broadcaster|매니저|운영자|manager|moderator|\bmod\b/i;

    const ROLE_LABEL_EXACT_RE =
        /^(?:방장|방송자|스트리머|매니저|운영자|채팅 운영자|채팅 매니저|방송 매니저|streamer|owner|broadcaster|manager|moderator|mod)$/i;

    const BROADCASTER_RE = /방장|방송자|스트리머|streamer|owner|broadcaster/i;

    const MANAGER_RE = /매니저|운영자|manager|moderator|\bmod\b/i;

    const ROLE_CLASS_RE = /(^|[\s_-])(manager|moderator|mod|owner|streamer|broadcaster)([\s_-]|$)/i;

    const ROLE_SIGNAL_ELEMENT_RE = /badge|role|manager|moderator|owner|streamer|broadcaster/i;

    const KEYWORD_FILTERED_ATTR = "data-bcct-keyword-filtered";

    const BLIND_SIGNAL_RE =
        /블라인드|숨김|삭제|차단|가림|클린봇이\s*부적절한\s*표현을\s*감지|blind|hidden|deleted|blocked|moderated/i;

    const SERVICE_BLIND_NOTICE_RE =
        /^(?:클린봇이\s*부적절한\s*표현을\s*감지했습니다|(?:관리자|운영자)에\s*의해\s*(?:블라인드|숨김|삭제|차단|가림)(?:\s*처리)?된\s*(?:메시지|채팅)입니다)[\s.!?…]*$/i;

    const BLIND_NOTICE_PREFIX_RE =
        /^\[?\s*(?:(?:메시지가|채팅이)\s*)?(?:블라인드|숨김|삭제|차단|가림|blind|hidden|deleted|blocked|moderated)/i;
    const BLIND_NOTICE_WORD_RE =
        /\s*(?:처리된|처리|되었습니다|됩니다|입니다|됨|된|메시지|채팅|message|chat|글|내용|원문 없음|no text|unavailable)/iy;

    const CLIENT_TEXT_ATTR_RE = /message|content|text|body|comment|original/i;

    // 본문 이모티콘 img는 텍스트 노드가 없어 텍스트만 모으면 사라진다(2026-10-30 실측: 본문 span > button > img,
    // alt="" · title 없음, src는 ssl.pstatic.net/static/nng/glive/icon/<파일>.png). 종류·순서·개수를 남기도록
    // 이름(alt/title) 또는 검증한 pstatic src의 파일 이름으로 토큰을 만든다. 파일 이름은 원문 코드({:이름:})가 아니다.
    // 표시 토큰은 이름을 줄이므로 같은 파일 이름·같은 alt의 다른 이미지가 겹칠 수 있다. 정체성 비교에는 표시와 별개로
    // alt·title·src 원래 값을 순서대로 담은 textKey를 쓴다(표시·저장에는 쓰지 않는다).
    const BODY_IMAGE_TOKEN_PREFIX = "이모티콘";
    const BODY_IMAGE_LABEL_MAX_LENGTH = 40;
    const BODY_IMAGE_FILE_STEM_RE = /^[\w-]{1,64}$/;
    const BODY_IMAGE_MAX_COUNT = 64;

    const HIDDEN_NON_MESSAGE_UI_RE =
        /profile|popover|tooltip|menu|toolbar|control|action|button|dialog|nickname|author|avatar|프로필|메뉴|도구|버튼/i;

    const HIDDEN_NON_MESSAGE_UI_SELECTOR =
        "button,a,input,textarea,select,option,[role='button'],[role='menu'],[role='menuitem'],[role='dialog'],[aria-haspopup]";

    // MAIN 브리지 응답 속성은 요청 직후 지우지만, 남아 있더라도 DOM 원문 후보로 쓰지 않는다.
    function isClientTextAttrName(name) {
        return name !== PAGE_ORIGINAL_ATTR && name !== PAGE_MESSAGE_ATTR && CLIENT_TEXT_ATTR_RE.test(name);
    }

    function isOwnUi(node) {
        const el = node instanceof Element ? node : node?.parentElement;
        return Boolean(el?.closest(OWN_UI_SELECTOR));
    }

    // 부모를 이미 확인하며 내려오는 탐색에서만 사용한다.
    function matchesOwnUi(el) {
        return el.hasAttributes() && el.matches(OWN_UI_SELECTOR);
    }

    function getAttr(el, name) {
        return el instanceof Element ? el.getAttribute(name) || "" : "";
    }

    function getClassText(el) {
        return getAttr(el, "class");
    }

    const SIGNAL_ATTRIBUTES = new Set([
        "class",
        "id",
        "role",
        "aria-label",
        "title",
        "data-role",
        "data-badge",
        "data-author-type",
        "data-user-role",
        "data-message-type",
        "alt",
    ]);

    function getElementAttrText(el) {
        if (!(el instanceof Element)) return "";
        if (el.attributes.length === 1) {
            const name = el.getAttributeNames()[0];
            return SIGNAL_ATTRIBUTES.has(name) ? el.getAttribute(name) : "";
        }
        const values = [];
        for (const name of SIGNAL_ATTRIBUTES) values.push(el.getAttribute(name));
        return values.join(" ");
    }

    function isExplicitHiddenOriginalElement(el) {
        if (!(el instanceof Element)) return false;
        const marker = [getClassText(el), getAttr(el, "id"), getAttr(el, "data-testid")].join(" ");
        if (
            /(?:message|chat|comment|content|text)[\s_-]*(?:original|hidden)|(?:original|hidden)[\s_-]*(?:message|chat|comment|content|text)/i.test(
                marker
            )
        ) {
            return true;
        }
        return Array.from(el.attributes).some((attr) => /original/i.test(attr.name));
    }

    function isHiddenNonMessageUi(el, row, context = null) {
        if (!(el instanceof Element)) return false;
        const explicitOriginal = isExplicitHiddenOriginalElement(el);
        const interactive = el.closest(HIDDEN_NON_MESSAGE_UI_SELECTOR);
        if (interactive && interactive !== row && row.contains(interactive)) return true;

        for (let current = el; current instanceof Element && current !== row; current = current.parentElement) {
            if (
                HIDDEN_NON_MESSAGE_UI_RE.test(getElementAttrText(current)) ||
                (!explicitOriginal &&
                    isElementHidden(current, context) &&
                    current.querySelector(HIDDEN_NON_MESSAGE_UI_SELECTOR))
            ) {
                return true;
            }
        }
        return false;
    }

    function createRowParseContext(row, { identityOnly = false } = {}) {
        const elements = [];
        if (row instanceof Element) {
            elements.push(row);
            const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_ELEMENT);
            while (elements.length <= 160 && walker.nextNode()) elements.push(walker.currentNode);
        }
        return {
            row,
            identityOnly,
            elements,
            hiddenCache: new WeakMap(),
            hiddenWithinRow: new WeakMap(),
            visibleTextCache: new WeakMap(),
            rawTextCache: new WeakMap(),
            messageTextCache: new WeakMap(),
        };
    }

    // 작성자·본문·역할 후보는 같은 행에서 한 번에 찾는다. MAIN 요청 전후에는 서로 다른
    // 컨텍스트로 다시 읽어, 동기 이벤트 중 행이 바뀌거나 숨겨진 경우도 검증한다.
    function scanRowSignals(row, context) {
        const authorElements = [];
        const messageElements = [];
        const roleCandidates = [];
        const attrChunks = [];
        let firstMessageEl = null;
        let excluded = null;

        for (const el of context.elements) {
            // TreeWalker는 부모부터 방문한다. 확장 UI의 하위 요소는 후보에 넣지 않는다.
            if (excluded?.contains(el)) continue;
            excluded = null;
            if (el !== row && !el.hasAttributes()) continue;
            if (el === row ? isOwnUi(el) : el.matches(OWN_UI_SELECTOR)) {
                excluded = el;
                continue;
            }
            // class도 역할 속성도 없으면 전용 data 속성만 작성자·본문 후보가 된다.
            // title 등 블라인드 단서는 첫 판독에서 계속 수집한다.
            if (el.matches(ROLE_SOURCE_SELECTOR)) roleCandidates.push(el);
            else if (!el.matches(TEXT_DATA_SELECTOR)) {
                if (!context.identityOnly) attrChunks.push(getElementAttrText(el));
                continue;
            }

            const author = el !== row && el.matches(AUTHOR_SELECTORS);
            const message = !author && isMessageTextCandidate(el, row);
            if (!firstMessageEl && message && !ROLE_ATTR_RE.test(getRoleDataText(el))) firstMessageEl = el;
            if (context.identityOnly && !author && !message) continue;
            const marker = getElementAttrText(el);
            if (!context.identityOnly) attrChunks.push(marker);
            if ((!author && !message) || isRoleDecoration(el, context, marker) || isHiddenWithin(el, row, context))
                continue;
            if (author) authorElements.push(el);
            else messageElements.push(el);
        }

        const roleElements = roleCandidates.filter((el) =>
            isRoleSignalElement(el, row, authorElements, firstMessageEl, context)
        );
        return { authorElements, messageElements, roleElements, treeAttrText: attrChunks.join(" ") };
    }

    const VISIBLE_OPTIONS = { checkOpacity: true, checkVisibilityCSS: true };
    function isElementHidden(el, context = null) {
        if (!(el instanceof HTMLElement)) return false;
        const cached = context?.hiddenCache?.get(el);
        if (cached !== undefined) return cached;
        // 우리가 가린 블라인드 문구는 파싱 관점에서는 계속 보이는 것으로 취급해야
        // 재파싱 때 블라인드 판정과 본문 선택이 흔들리지 않는다.
        if (el.hasAttribute(BLIND_MASKED_ATTR)) {
            context?.hiddenCache?.set(el, false);
            return false;
        }
        if (el.hidden || el.getAttribute("aria-hidden") === "true") {
            context?.hiddenCache?.set(el, true);
            return true;
        }
        // Read native visibility without our reversible row filter, so a recycled hidden row can be reparsed.
        const filtered = el.getAttribute(KEYWORD_FILTERED_ATTR);
        if (filtered !== null) el.removeAttribute(KEYWORD_FILTERED_ATTR);
        let hidden;
        try {
            // 보이는 경우만 바로 확정한다. display:contents, 분리된 행, 숨은 조상 때문에
            // false여도 이 요소 자체가 숨겨진 것은 아니므로 아래에서 다시 판단한다.
            if (el.checkVisibility?.(VISIBLE_OPTIONS)) {
                context?.hiddenCache?.set(el, false);
                return false;
            }
            const style = getComputedStyle(el);
            const opacity = style.opacity;
            hidden =
                style.display === "none" ||
                style.visibility === "hidden" ||
                style.visibility === "collapse" ||
                (opacity !== "" && Number(opacity) === 0);
        } finally {
            if (filtered !== null) el.setAttribute(KEYWORD_FILTERED_ATTR, filtered);
        }
        context?.hiddenCache?.set(el, hidden);
        return hidden;
    }

    function isHiddenWithin(el, boundary, context = null) {
        const cache = context?.row === boundary ? context?.hiddenWithinRow : null;
        let current = el;
        let hidden = false;
        while (current && current instanceof Element && current !== boundary.parentElement) {
            const known = cache?.get(current);
            hidden = known ?? isElementHidden(current, context);
            if (known !== undefined || hidden || current === boundary) break;
            current = current.parentElement;
        }
        cache?.set(el, hidden);
        return hidden;
    }

    function getBodyImageSrcStem(src) {
        let url;
        try {
            url = new URL(src);
        } catch (_) {
            return "";
        }
        if (url.protocol !== "https:") return "";
        if (url.hostname !== "pstatic.net" && !url.hostname.endsWith(".pstatic.net")) return "";
        const segment = url.pathname.split("/").pop() || "";
        const stem = segment.replace(/\.[a-z0-9]{1,5}$/i, "");
        return BODY_IMAGE_FILE_STEM_RE.test(stem) ? stem : "";
    }

    // 본문 요소 안 이미지 하나를 토큰으로 바꾼다. 역할 배지로 보이는 이미지는 본문으로 쓰지 않는다.
    // key는 표시 토큰에 원래 alt·title·src를 붙인 정체성 값이고, pending은 이름도 src도 아직 없는 이미지다.
    function bodyImageName(alt, title) {
        const name = normSpace(alt) || normSpace(title);
        return ROLE_ATTR_RE.test(name) ? null : name;
    }

    function getBodyImageToken(img) {
        const alt = getAttr(img, "alt");
        const title = getAttr(img, "title");
        const src = getAttr(img, "src");
        const name = bodyImageName(alt, title);
        if (name === null) return null;
        const label = (
            name.replace(/[[\]]/g, "").slice(0, BODY_IMAGE_LABEL_MAX_LENGTH) || getBodyImageSrcStem(src)
        ).trim();
        const text = label ? `[${BODY_IMAGE_TOKEN_PREFIX}:${label}]` : `[${BODY_IMAGE_TOKEN_PREFIX}]`;
        return {
            text,
            key: `${text.slice(0, -1)}\u001f${JSON.stringify([alt, title, src])}]`,
            pending: !name && !normSpace(src),
        };
    }

    function normalizeBodyParts(parts) {
        const normalized = [];
        let hasImage = false;
        for (const part of parts) {
            if (part.type === "image") {
                hasImage = true;
                normalized.push(part);
                continue;
            }
            const value = String(part.value || "").replace(/\s+/g, " ");
            if (!value) continue;
            const prev = normalized[normalized.length - 1];
            if (prev?.type === "text") prev.value = `${prev.value}${value}`.replace(/\s+/g, " ");
            else normalized.push({ type: "text", value });
        }
        if (!hasImage) return [];
        while (normalized[0]?.type === "text") {
            normalized[0].value = normalized[0].value.replace(/^\s+/, "");
            if (normalized[0].value) break;
            normalized.shift();
        }
        while (normalized[normalized.length - 1]?.type === "text") {
            const last = normalized[normalized.length - 1];
            last.value = last.value.replace(/\s+$/, "");
            if (last.value) break;
            normalized.pop();
        }
        return normalized;
    }

    function buildOriginalBodyParts(text, emojis) {
        if (typeof text !== "string" || !text || !emojis || typeof emojis !== "object" || Array.isArray(emojis))
            return [];
        const parts = [];
        let start = 0;
        let imageCount = 0;
        for (const match of text.matchAll(/\{:\w+:\}/g)) {
            if (match.index > start) parts.push({ type: "text", value: text.slice(start, match.index) });
            const token = match[0];
            const src =
                imageCount < BODY_IMAGE_MAX_COUNT && Object.hasOwn(emojis, token)
                    ? getNativeEmojiUrl(emojis[token], true)
                    : "";
            if (src) {
                parts.push({ type: "image", src, alt: token });
                imageCount += 1;
            } else {
                parts.push({ type: "text", value: token });
            }
            start = match.index + token.length;
        }
        if (start < text.length) parts.push({ type: "text", value: text.slice(start) });
        return normalizeBodyParts(parts);
    }

    function renderBodyParts(container, text, bodyParts, imgClass) {
        const validParts = Array.isArray(bodyParts) ? bodyParts : [];
        const hasImage = validParts.some((part) => part?.type === "image" && Boolean(getNativeEmojiUrl(part.src)));
        if (!hasImage) {
            if (
                container.childNodes.length !== 1 ||
                container.firstChild?.nodeType !== Node.TEXT_NODE ||
                container.textContent !== text
            ) {
                container.textContent = text;
            }
            return false;
        }
        const doc = container.ownerDocument;
        const fragment = doc.createDocumentFragment();
        for (const part of validParts) {
            if (part?.type === "image") {
                const src = getNativeEmojiUrl(part.src);
                const alt = normSpace(part.alt || "") || `[${BODY_IMAGE_TOKEN_PREFIX}]`;
                if (src) {
                    const img = doc.createElement("img");
                    img.className = imgClass;
                    img.referrerPolicy = "no-referrer";
                    img.src = src;
                    img.alt = alt;
                    img.draggable = false;
                    img.addEventListener(
                        "error",
                        () => {
                            if (img.isConnected) img.replaceWith(doc.createTextNode(alt));
                        },
                        { once: true }
                    );
                    fragment.appendChild(img);
                    continue;
                }
                fragment.appendChild(doc.createTextNode(alt));
                continue;
            }
            if (part?.type === "text" && part.value) {
                fragment.appendChild(doc.createTextNode(part.value));
            }
        }
        container.replaceChildren(fragment);
        return true;
    }

    function collectText(node, out, options) {
        const { includeHidden, boundary, context, imageSink, firstOnly } = options;
        if (node.nodeType === Node.TEXT_NODE) {
            const value = node.nodeValue || "";
            if (firstOnly && !/\S/.test(value)) return;
            out.push(value);
            if (imageSink?.keys) {
                imageSink.keys.push(value);
                if (context?.identityOnly) appendNativeBodyPart(imageSink.parts, "text", value);
                else imageSink.parts.push({ type: "text", value });
            }
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;

        const el = /** @type {Element} */ (node);
        if ((el === boundary && isOwnUi(el)) || el.matches(EXCLUDED_TEXT_SELECTOR)) return;
        if (!includeHidden && isElementHidden(el, context)) return;
        if (imageSink && el.tagName === "IMG") {
            const token = getBodyImageToken(el);
            if (token) {
                // 첫 이미지까지는 out 자체가 원문 조각이다. 글자만 있는 행에는 이미지용
                // 키·표시 조각을 만들거나 나중에 버릴 조각의 공백을 다시 정리하지 않는다.
                if (!imageSink.keys) {
                    imageSink.keys = out.slice();
                    imageSink.parts = context?.identityOnly
                        ? [{ type: "text", value: out.join("") }]
                        : out.map((value) => ({ type: "text", value }));
                }
                out.push(` ${token.text} `);
                imageSink.keys.push(` ${token.key} `);
                if (context?.identityOnly) {
                    // 정체성 검사는 표시 개수 제한 밖의 이미지와 허용되지 않은 URL 자리도 대조한다.
                    appendNativeBodyPart(imageSink.parts, "image", getNativeEmojiUrl(getAttr(el, "src")));
                    return;
                }
                if (token.pending) imageSink.pending = true;
                const src = imageSink.imageCount < BODY_IMAGE_MAX_COUNT ? getNativeEmojiUrl(getAttr(el, "src")) : "";
                if (src) {
                    imageSink.parts.push({ type: "image", src, alt: token.text });
                    imageSink.imageCount += 1;
                } else {
                    imageSink.parts.push({ type: "text", value: ` ${token.text} ` });
                }
            }
            return;
        }

        for (let child = el.firstChild; child; child = child.nextSibling) {
            collectText(child, out, options);
            if (firstOnly && out.length) return;
        }
    }

    // 본문 후보 전용: 보이는 텍스트와 본문 이미지 토큰을 DOM 순서대로 합친다.
    // 닉네임·역할·숨은 원문 판정은 이미지가 섞이지 않는 getVisibleText를 계속 쓴다.
    // 이미지가 없으면 key는 text와 같고 bodyParts는 빈 배열이다.
    function getMessageText(el, context = null) {
        if (!(el instanceof Element)) return { text: "", key: "", pendingImage: false, bodyParts: [] };
        if (context?.messageTextCache?.has(el)) return context.messageTextCache.get(el);
        const chunks = [];
        // MAIN 응답 직후에는 본문과 이미지의 정체성만 대조한다. 표시용 조각은 처음에만 만든다.
        const imageSink = { keys: null, parts: null, imageCount: 0, pending: false };
        collectText(el, chunks, { boundary: el, context, imageSink });
        const text = normSpace(chunks.join(" "));
        const result = {
            text,
            key: imageSink.keys ? normSpace(imageSink.keys.join(" ")) : text,
            nativeText: context?.identityOnly && !imageSink.keys ? chunks.join("") : null,
            nativeParts: context?.identityOnly ? imageSink.parts : null,
            pendingImage: imageSink.pending,
            bodyParts: imageSink.imageCount ? normalizeBodyParts(imageSink.parts) : [],
        };
        context?.messageTextCache?.set(el, result);
        // src를 읽지 못한 이미지도 본문에는 대체 문자가 붙는다. 일반 텍스트 캐시에 섞지 않는다.
        if (!imageSink.keys) context?.visibleTextCache?.set(el, result.text);
        return result;
    }

    // 행 탐색에는 표시 문자의 유무만 필요하다. 본문 파싱용 텍스트와 구별한다.
    function hasVisibleText(el, context) {
        if (!(el instanceof Element)) return false;
        if (context?.presenceCache?.has(el)) return context.presenceCache.get(el);
        const chunks = [];
        collectText(el, chunks, { boundary: el, context, firstOnly: true });
        const found = chunks.length > 0;
        context?.presenceCache?.set(el, found);
        return found;
    }

    function getVisibleText(el, context = null) {
        if (!(el instanceof Element)) return "";
        if (context?.visibleTextCache?.has(el)) return context.visibleTextCache.get(el);
        const chunks = [];
        collectText(el, chunks, { boundary: el, context });
        const text = normSpace(chunks.join(" "));
        context?.visibleTextCache?.set(el, text);
        return text;
    }

    function getRawText(el, context = null) {
        if (!(el instanceof Element)) return "";
        if (context?.rawTextCache?.has(el)) return context.rawTextCache.get(el);
        const chunks = [];
        collectText(el, chunks, { includeHidden: true, boundary: el, context });
        const text = normSpace(chunks.join(" "));
        context?.rawTextCache?.set(el, text);
        return text;
    }

    function isRoleDecoration(el, context = null, marker = getElementAttrText(el)) {
        if (!(el instanceof Element)) return false;
        if (!/badge|role|manager|moderator|owner|streamer|broadcaster|닉네임|nickname|author|name/i.test(marker))
            return false;
        if (ROLE_ATTR_RE.test(marker)) return true;
        return ROLE_LABEL_EXACT_RE.test(getVisibleText(el, context));
    }

    function pickMessageTextTarget(candidates, context) {
        let bestEl = null;
        let best = { text: "", key: "", pendingImage: false, bodyParts: [] };

        for (const el of candidates) {
            const message = getMessageText(el, context);
            if (message.text.length > best.text.length) {
                bestEl = el;
                best = message;
            }
        }

        return {
            el: bestEl,
            text: best.text,
            textKey: best.key,
            pendingImage: best.pendingImage,
            bodyParts: best.bodyParts,
        };
    }

    function pickAuthorTarget(row, context = createRowParseContext(row), candidates) {
        const attrAuthor = normSpace(getAttr(row, "data-author-name"));
        if (attrAuthor) return { el: null, text: attrAuthor };

        for (const el of candidates ?? scanRowSignals(row, context).authorElements) {
            const dataAuthor = normSpace(getAttr(el, "data-author-name"));
            if (dataAuthor) return { el, text: dataAuthor };
            const text = getVisibleText(el, context);
            if (text) return { el, text };
        }

        return { el: null, text: "" };
    }

    function getAuthorBadges(authorEl, row, context = null) {
        if (!(authorEl instanceof Element)) return [];
        const badges = [];
        for (const img of authorEl.querySelectorAll("img")) {
            const src = root.utils.normalizeChzzkImageUrl(getAttr(img, "src"));
            if (
                !src ||
                src.length > 500 ||
                img.closest(ROLE_POPUP_SELECTOR) ||
                img.closest(".blind") ||
                isHiddenWithin(img, row, context)
            )
                continue;
            badges.push({ src, alt: normSpace(getAttr(img, "alt")).slice(0, 80) });
            if (badges.length === MAX_AUTHOR_BADGES) break;
        }
        return badges;
    }

    function getAuthorColor(authorEl) {
        if (!(authorEl instanceof Element)) return "";
        const candidates = [authorEl, ...Array.from(authorEl.querySelectorAll("[style]")).slice(0, 20)];
        for (const el of candidates) {
            const inlineColor = normSpace(el.style?.color || "");
            if (!inlineColor) continue;
            // 치지직이 color: var(--...) 형태를 쓰면 모아보기 박스 컨텍스트에서
            // 변수가 해석되지 않으므로, rgb 로 해석된 computed 값을 우선 저장한다.
            // 인라인 color 가 없는 요소는 계속 건너뛴다 (기본 텍스트색을 잘못
            // 저장하면 다크모드 채팅색이 라이트 박스에서 안 보일 수 있음).
            try {
                const computedColor = normSpace(getComputedStyle(el).color || "");
                if (computedColor) return computedColor.slice(0, 60);
            } catch (_) {
                // computed style 조회가 실패하면 인라인 원문으로 폴백한다.
            }
            return inlineColor.slice(0, 60);
        }
        return "";
    }

    function getChatTimestamp(row, textEl) {
        if (!(row instanceof Element)) return "";

        let timestampTarget = null;
        if (textEl instanceof Element) {
            const closestTarget = textEl.closest(`[${CHAT_TIMESTAMP_ATTR}]`);
            if (closestTarget && row.contains(closestTarget)) timestampTarget = closestTarget;
        }
        if (!timestampTarget) {
            timestampTarget = row.hasAttribute(CHAT_TIMESTAMP_ATTR)
                ? row
                : row.querySelector(`[${CHAT_TIMESTAMP_ATTR}]`);
        }

        const timestamp = normSpace(timestampTarget?.getAttribute(CHAT_TIMESTAMP_ATTR));
        return CHAT_TIMESTAMP_VALUE_RE.test(timestamp) ? timestamp : "";
    }

    function parseClientTextValue(value, out, depth = 0) {
        const text = normSpace(value);
        if (!text || text.length > 2000) return;

        if (depth < 2 && /^[{[]/.test(text)) {
            try {
                const parsed = JSON.parse(text);
                collectClientTextFromValue(parsed, out, depth + 1);
                return;
            } catch (_) {
                // Non-JSON strings are still valid client-side text candidates.
            }
        }

        out.push(text);
    }

    function collectClientTextFromValue(value, out, depth = 0) {
        if (typeof value === "string") {
            parseClientTextValue(value, out, depth);
            return;
        }
        if (!value || typeof value !== "object" || depth > 2) return;

        if (Array.isArray(value)) {
            for (const item of value.slice(0, 20)) collectClientTextFromValue(item, out, depth + 1);
            return;
        }

        for (const [key, item] of Object.entries(value)) {
            if (!CLIENT_TEXT_ATTR_RE.test(key)) continue;
            collectClientTextFromValue(item, out, depth + 1);
        }
    }

    function isBlindNoticeText(text) {
        const normalized = normSpace(text);
        if (!normalized) return false;
        if (SERVICE_BLIND_NOTICE_RE.test(normalized) || normalized === PLACEHOLDER_TEXT) return true;
        const prefix = BLIND_NOTICE_PREFIX_RE.exec(normalized);
        if (!prefix) return false;
        let end = prefix[0].length;
        BLIND_NOTICE_WORD_RE.lastIndex = end;
        while (BLIND_NOTICE_WORD_RE.test(normalized)) end = BLIND_NOTICE_WORD_RE.lastIndex;
        return /^[\]\s.:：-]*$/.test(normalized.slice(end));
    }

    function isRoleOnlyText(text) {
        return Boolean(text) && ROLE_LABEL_EXACT_RE.test(normSpace(text));
    }

    function isAuthorCandidateElement(el) {
        return el instanceof Element && el.matches(AUTHOR_SELECTORS);
    }

    function getRoleDataText(el) {
        if (!(el instanceof Element) || !el.matches(ROLE_DATA_SELECTOR)) return "";
        return [
            getAttr(el, "data-role"),
            getAttr(el, "data-badge"),
            getAttr(el, "data-author-type"),
            getAttr(el, "data-user-role"),
            getAttr(el, "alt"),
        ]
            .filter(isRoleOnlyText)
            .join(" ");
    }

    function getRoleLabelText(el) {
        if (!(el instanceof Element)) return "";
        return [getAttr(el, "aria-label"), getAttr(el, "title")].filter(isRoleOnlyText).join(" ");
    }

    function getRoleSignalAttrText(el) {
        if (!(el instanceof Element)) return "";
        return [getClassText(el), getAttr(el, "id"), getAttr(el, "data-testid")].join(" ");
    }

    function hasAuthorAncestor(el, row) {
        let current = el instanceof Element ? el.parentElement : null;
        while (current instanceof Element && current !== row) {
            if (isAuthorCandidateElement(current)) return true;
            current = current.parentElement;
        }
        return false;
    }

    function isMessageTextCandidate(el, row) {
        if (el === row || !el.matches(MESSAGE_TEXT_SELECTORS)) return false;
        return !hasAuthorAncestor(el, row) && !el.querySelector(AUTHOR_SELECTORS);
    }

    function isInsideMessageTextElement(el, row) {
        const messageEl = el instanceof Element ? el.closest(MESSAGE_TEXT_SELECTORS) : null;
        return Boolean(
            messageEl &&
            !isAuthorCandidateElement(messageEl) &&
            isMessageTextCandidate(messageEl, row) &&
            !ROLE_ATTR_RE.test(getRoleDataText(messageEl))
        );
    }

    function isBeforeElement(el, target) {
        return Boolean(
            el instanceof Element &&
            target instanceof Element &&
            el !== target &&
            el.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING
        );
    }

    function isAuthorRoleAreaElement(el, authorElements, firstMessageEl) {
        if (authorElements.some((authorEl) => el === authorEl || el.contains(authorEl) || authorEl.contains(el))) {
            return true;
        }
        return Boolean(firstMessageEl && isBeforeElement(el, firstMessageEl));
    }

    function isRoleSignalElement(el, row, authorElements, firstMessageEl, context = null) {
        const directRole = ROLE_CLASS_RE.test(getClassText(el)) || ROLE_ATTR_RE.test(getRoleDataText(el));
        if (!directRole && !ROLE_SIGNAL_ELEMENT_RE.test(getRoleSignalAttrText(el))) return false;
        if (el.closest(ROLE_POPUP_SELECTOR) || isHiddenWithin(el, row, context)) return false;
        if (isInsideMessageTextElement(el, row)) return false;
        if (el !== row && !isAuthorRoleAreaElement(el, authorElements, firstMessageEl)) return false;

        if (directRole) return true;
        if (ROLE_ATTR_RE.test(getRoleLabelText(el))) return true;
        return isRoleOnlyText(getVisibleText(el, context));
    }

    function pickHiddenOriginalText(row, visibleText, author, context = null) {
        const candidates = [];
        const hiddenElements = [];
        for (const el of context.elements) {
            if (isOwnUi(el) || (el.hasAttributes() && isRoleDecoration(el, context))) continue;
            const hidden = el !== row && isHiddenWithin(el, row, context);
            if (hidden && isHiddenNonMessageUi(el, row, context)) continue;
            if (hidden) hiddenElements.push(el);
            if (!el.hasAttributes()) continue;
            for (const attr of Array.from(el.attributes)) {
                const name = attr.name.toLowerCase();
                if (!isClientTextAttrName(name) && name !== "aria-label" && name !== "title") continue;
                if ((name === "aria-label" || name === "title") && !hidden && !BLIND_SIGNAL_RE.test(attr.value)) {
                    continue;
                }
                parseClientTextValue(attr.value, candidates);
            }
        }

        for (const el of hiddenElements) {
            const text = getRawText(el, context);
            if (text) candidates.push(text);
        }

        const seen = new Set();
        let best = "";
        for (const candidate of candidates) {
            const text = normSpace(candidate);
            if (!text || seen.has(text)) continue;
            seen.add(text);
            if (isBlindNoticeText(text)) continue;
            if (author && text === author) continue;
            if (visibleText && text === visibleText) continue;
            if (text.length > best.length) best = text;
        }

        return best;
    }

    function clearPageOriginalCache() {
        window.dispatchEvent(new Event(PAGE_ORIGINAL_CLEAR_EVENT));
    }

    function getNativeEmojiUrl(value, rendered = false) {
        if (typeof value !== "string" || value.length > 2048) return "";
        let url;
        try {
            url = new URL(value);
        } catch (_) {
            return "";
        }
        if (url.protocol !== "https:" || url.username || url.password || url.port) return "";
        if (
            (url.hostname !== "ssl.pstatic.net" || !url.pathname.startsWith("/static/nng/glive/")) &&
            url.hostname !== "nng-phinf.pstatic.net" &&
            url.hostname !== "beta-nng.ssl.phinf.net"
        )
            return "";
        // 현재 네이티브 렌더러의 yc(url, 'f60_60')은 이 호스트의 query/hash만 교체한다.
        return rendered && url.hostname === "nng-phinf.pstatic.net"
            ? `${url.origin}${url.pathname}?type=f60_60`
            : url.href;
    }

    function isValidEmojiMap(emojis) {
        if (emojis === undefined || emojis === null) return true;
        if (typeof emojis !== "object" || Array.isArray(emojis)) return false;
        const entries = Object.entries(emojis);
        return (
            entries.length <= BODY_IMAGE_MAX_COUNT &&
            entries.every(([token, src]) => /^\{:\w+:\}$/.test(token) && Boolean(getNativeEmojiUrl(src)))
        );
    }

    function isValidPageMetadata(message) {
        const badges = message.badges;
        if (
            badges !== undefined &&
            (!Array.isArray(badges?.images) ||
                badges.images.length > MAX_AUTHOR_BADGES ||
                ![null, 1, 2].includes(badges.tier) ||
                (badges.months !== null &&
                    (!Number.isInteger(badges.months) || badges.months < 1 || badges.months > 1200)) ||
                !badges.images.every((src) => typeof src === "string" && src.length <= 500 && getNativeEmojiUrl(src)) ||
                (badges.award !== null &&
                    (typeof badges.award !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(badges.award))))
        )
            return false;
        for (const field of ["roleState", "verifiedState"]) {
            if (message[field] !== undefined && !PAGE_METADATA_STATES.has(message[field])) return false;
        }
        for (const field of ["roleCode", "verifiedMarkType"]) {
            const value = message[field];
            if (value !== undefined && value !== null && (typeof value !== "string" || value.length > 128))
                return false;
        }
        if (
            message.verifiedMark !== undefined &&
            message.verifiedMark !== null &&
            typeof message.verifiedMark !== "boolean"
        )
            return false;
        if (
            message.normalText !== undefined &&
            message.normalText !== null &&
            (typeof message.normalText !== "string" || message.normalText.length > 2000)
        )
            return false;
        return isValidEmojiMap(message.normalEmojis) && isValidEmojiMap(message.originalEmojis);
    }

    function hasNativeMessageStructure(container) {
        const nickname = container?.querySelector(`:scope > ${NATIVE_NICKNAME_BUTTON}`);
        const body = container?.querySelector(`:scope > ${NATIVE_MESSAGE_BODY}`);
        return Boolean(nickname && body && isBeforeElement(nickname, body));
    }

    function readPageMessage(
        row,
        parsed,
        keepOriginal = false,
        verifyLiveChannel = false,
        before = null,
        check = null
    ) {
        const textEl = parsed?.textEl;
        if (!(row instanceof Element) || !(textEl instanceof Element) || !row.contains(textEl)) return null;
        const byClass = textEl.closest(MESSAGE_CONTAINER_SELECTOR);
        const container =
            byClass ||
            (textEl.matches(NATIVE_MESSAGE_BODY) && hasNativeMessageStructure(textEl.parentElement)
                ? textEl.parentElement
                : null);
        if (!container || !row.contains(container)) return null;
        const chatLog = container.closest("[role='log']");
        const path = location.pathname;
        const identity = getCacheMessageIdentity(row, textEl);
        const reuseSignal = getCacheRowReuseSignal(row);
        const visibleText = getVisibleText(textEl, before);
        const roomRole = Object.hasOwn(parsed, "domRoomRole") ? parsed.domRoomRole : parsed.roomRole;
        const verifiedMarkType = Object.hasOwn(parsed, "domVerifiedMarkType")
            ? parsed.domVerifiedMarkType
            : parsed.verifiedMarkType;
        // 재사용된 노드에 남은 이전 응답을 쓰지 않도록 요청 전후로 지운다.
        container.removeAttribute(PAGE_ORIGINAL_ATTR);
        container.removeAttribute(PAGE_MESSAGE_ATTR);
        try {
            const detail = parsed.author
                ? JSON.stringify(
                      verifyLiveChannel
                          ? [parsed.author, visibleText, false, true]
                          : parsed.badgeKey || namespace.badgeTargets?.awards
                            ? [parsed.author, visibleText, keepOriginal === true, false, true]
                            : [parsed.author, visibleText, keepOriginal === true]
                  )
                : null;
            // 임시 속성 정리도 DOM·스타일을 바꿀 수 있어, 정리가 끝난 뒤의 행으로 검증한다.
            let raw, original;
            try {
                container.dispatchEvent(new CustomEvent(PAGE_ORIGINAL_REQUEST_EVENT, { bubbles: true, detail }));
                raw = container.getAttribute(PAGE_MESSAGE_ATTR);
                original = normSpace((container.getAttribute(PAGE_ORIGINAL_ATTR) || "").slice(0, 2000));
            } finally {
                container.removeAttribute(PAGE_ORIGINAL_ATTR);
                container.removeAttribute(PAGE_MESSAGE_ATTR);
            }
            if (raw === null)
                return document.documentElement.hasAttribute("data-cheese-spanner-chat-timestamp-page-ready")
                    ? { message: null }
                    : null;
            if (raw.length > PAGE_MESSAGE_MAX_LENGTH) return { message: null };
            const message = JSON.parse(raw);
            if (
                !message ||
                typeof message.key !== "string" ||
                !message.key ||
                message.key.length > 256 ||
                typeof message.user !== "string" ||
                !/^[A-Za-z0-9_-]{1,128}$/.test(message.user) ||
                !Number.isSafeInteger(message.time) ||
                message.time < Date.UTC(2020, 0, 1) ||
                message.time > Date.now() + 12 * 60 * 60 * 1000 ||
                !PAGE_MESSAGE_STATUSES.has(message.status) ||
                typeof message.nickname !== "string" ||
                message.nickname.length > 200 ||
                !parsed.author ||
                normSpace(message.nickname) !== parsed.author ||
                !isValidPageMetadata(message)
            )
                return { message: null };
            // MAIN 요청은 동기여도 네이티브 핸들러가 행을 교체하거나 숨길 수 있다.
            // 요청 전후 읽기를 분리하고, 각각의 한 번의 읽기 안에서만 가시성을 공유한다.
            const after = createRowParseContext(row, { identityOnly: true });
            const current = parseChatRow(row, after);
            if (
                !row.isConnected ||
                !row.contains(container) ||
                !container.contains(textEl) ||
                container.closest("[role='log']") !== chatLog ||
                location.pathname !== path ||
                current.textEl !== textEl ||
                current.author !== parsed.author ||
                current.authorEl !== parsed.authorEl ||
                current.roomRole !== roomRole ||
                current.verifiedMarkType !== verifiedMarkType ||
                current.badgeKey !== parsed.badgeKey ||
                current.textKey !== parsed.textKey ||
                getCacheMessageIdentity(row, textEl) !== identity ||
                getCacheRowReuseSignal(row) !== reuseSignal ||
                getVisibleText(textEl, after) !== visibleText
            )
                return { message: null };
            if (check) check.after = after;
            const cleanOriginal = isBlindNoticeText(original) ? "" : original;
            return {
                message,
                original: cleanOriginal,
                originalEmojis: cleanOriginal && message.originalEmojis ? message.originalEmojis : null,
            };
        } catch (_) {
            return { message: null };
        }
    }

    function readPageOriginalText(row, textEl) {
        const parsed = parseChatRow(row);
        if (parsed.textEl !== textEl) return "";
        return readPageMessage(row, parsed, true)?.original || "";
    }

    function getRoleBadgeSrc(roleElements) {
        for (const el of roleElements) {
            if (el.tagName !== "IMG" || !isRoleOnlyText(getAttr(el, "alt"))) continue;
            const src = root.utils.normalizeChzzkImageUrl(getAttr(el, "src"));
            if (src && src.length <= 500) return src;
        }
        return "";
    }

    function detectDomRoomRole(roleElements, context) {
        let managerScore = 0;
        let broadcasterScore = 0;

        for (const el of roleElements) {
            const roleDataText = getRoleDataText(el);
            const roleSignalAttrText = getRoleSignalAttrText(el);
            const canUseLabelText = ROLE_SIGNAL_ELEMENT_RE.test(roleSignalAttrText);
            const labelText = canUseLabelText ? getRoleLabelText(el) : "";
            const classText = getClassText(el);
            const visibleText = getVisibleText(el, context);
            const hasVisibleRoleSignal = canUseLabelText && isRoleOnlyText(visibleText);

            if (BROADCASTER_RE.test(roleDataText)) broadcasterScore += 100;
            if (MANAGER_RE.test(roleDataText)) managerScore += 80;
            if (BROADCASTER_RE.test(labelText)) broadcasterScore += 100;
            if (MANAGER_RE.test(labelText)) managerScore += 80;
            if (ROLE_CLASS_RE.test(classText)) {
                if (BROADCASTER_RE.test(classText)) broadcasterScore += 50;
                if (MANAGER_RE.test(classText)) managerScore += 50;
            }
            if (hasVisibleRoleSignal && BROADCASTER_RE.test(visibleText)) broadcasterScore += 80;
            if (hasVisibleRoleSignal && MANAGER_RE.test(visibleText)) managerScore += 80;
        }

        if (broadcasterScore >= ROLE_SCORE_THRESHOLD && broadcasterScore >= managerScore) return "broadcaster";
        if (managerScore >= ROLE_SCORE_THRESHOLD) return "manager";
        return "unknown";
    }

    function detectDomVerifiedMarkType(row, authorEl, context = null) {
        // 치지직 공통 닉네임 렌더러의 인증 마크. 본문·프로필 팝업의 같은 마크는 수집 근거가 아니다.
        if (authorEl && !authorEl.closest(ROLE_POPUP_SELECTOR)) {
            for (const mark of authorEl.getElementsByTagName("i")) {
                const grade = root.utils.verifiedMarks.read(getClassText(mark))?.grade;
                if (!PAGE_VERIFIED_MARK_TYPES.has(grade)) continue;
                if (isHiddenWithin(mark, row, context) || isInsideMessageTextElement(mark, row)) continue;
                if (mark.closest(ROLE_POPUP_SELECTOR)) continue;
                return grade;
            }
        }
        return null;
    }

    function collectionRole(roomRole, verifiedMarkType) {
        const targets = namespace.badgeTargets;
        if ((roomRole === "broadcaster" || roomRole === "manager") && (!targets || targets.has(roomRole)))
            return roomRole;
        if (roomRole === "operator" && targets?.has("operator")) return roomRole;
        if (verifiedMarkType === "PARTNER" && (!targets || targets.has("partner"))) return "partner";
        if (verifiedMarkType === "CHALLENGER" && (!targets || targets.has("challenger"))) return "challenger";
        if (verifiedMarkType === "OFFICIAL" && targets?.has("official")) return "official";
        return "";
    }

    function hasNativeCollectionRole(parsed) {
        const message = parsed.pageSource?.message;
        return (
            parsed.nativeCoherent === true &&
            Boolean(
                parsed.nativeBadge ||
                collectionRole(
                    message?.roleState === "known" ? parsed.roomRole : null,
                    message?.verifiedState === "known" ? parsed.verifiedMarkType : null
                )
            )
        );
    }

    function readNativeRoomRole(message) {
        const state = message.roleState;
        const code = message.roleCode;
        if ((state === undefined || state === "missing") && (code === undefined || code === null || code === ""))
            return { state: "missing", role: "unknown" };
        if (state === "known" && Object.hasOwn(PAGE_ROOM_ROLES, code))
            return { state: "known", role: PAGE_ROOM_ROLES[code] };
        return { state: "invalid", role: "unknown" };
    }

    function readNativeVerifiedMark(message) {
        const state = message.verifiedState;
        const type = message.verifiedMarkType;
        const mark = message.verifiedMark;
        if (
            (state === undefined || state === "missing") &&
            (type === undefined || type === null) &&
            (mark === undefined || mark === null)
        )
            return { state: "missing", type: null };
        if (
            state === "known" &&
            (type === undefined || type === null || PAGE_VERIFIED_MARK_TYPES.has(type)) &&
            (mark === undefined || mark === null || typeof mark === "boolean") &&
            !(mark === false && type != null)
        )
            return { state: "known", type: type || null };
        return { state: "invalid", type: null };
    }

    function appendNativeBodyPart(parts, type, value) {
        if (type === "text" && parts[parts.length - 1]?.type === "text") parts[parts.length - 1].value += value;
        else parts.push({ type, value });
    }

    function normalizedNativeBodyParts(parts) {
        return parts
            .map((part) => (part.type === "text" ? { type: part.type, value: normSpace(part.value) } : part))
            .filter((part) => part.type !== "text" || part.value);
    }

    function getNativeBodyParts(node, boundary, parts, context) {
        if (node.nodeType === Node.TEXT_NODE) {
            appendNativeBodyPart(parts, "text", node.nodeValue || "");
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        if (
            (node === boundary && isOwnUi(node)) ||
            node.matches(EXCLUDED_TEXT_SELECTOR) ||
            isElementHidden(node, context)
        )
            return;
        if (node.tagName === "IMG") {
            if (bodyImageName(getAttr(node, "alt"), getAttr(node, "title")) !== null)
                appendNativeBodyPart(parts, "image", getNativeEmojiUrl(getAttr(node, "src")));
            return;
        }
        for (let child = node.firstChild; child; child = child.nextSibling) {
            getNativeBodyParts(child, boundary, parts, context);
        }
    }

    function nativeTextMatches(parsed, message, context) {
        if ((message.status !== "NORMAL" && message.status !== "CBOTBLIND") || typeof message.normalText !== "string")
            return null;
        if (!(parsed.textEl instanceof Element)) return false;
        // MAIN 응답 직후 읽은 조각만 재사용한다. 화면 표시와 달리 원문은 조각 사이에
        // 공백을 넣지 않는다. 코드나 이미지가 있으면 아래에서 순서와 URL까지 대조한다.
        const confirmed = context?.messageTextCache?.get(parsed.textEl);
        const raw = confirmed?.nativeText;
        if (raw != null && !/\{:\w+:\}/.test(message.normalText))
            return normSpace(raw) === normSpace(message.normalText);
        const expected = [];
        let start = 0;
        // 원문 코드와 파일 이름은 서로 다를 수 있다. MAIN이 검증한 현재 메시지의 URL만 대응시킨다.
        for (const match of message.normalText.matchAll(/\{:\w+:\}/g)) {
            // null/누락은 맵 검증 실패다. 명시적인 맵에서 키가 없을 때만 문자 토큰으로 비교한다.
            if (message.normalEmojis == null) return false;
            appendNativeBodyPart(expected, "text", message.normalText.slice(start, match.index));
            const src = message.normalEmojis?.[match[0]];
            const rendered = getNativeEmojiUrl(src, true);
            appendNativeBodyPart(expected, rendered ? "image" : "text", rendered || match[0]);
            start = match.index + match[0].length;
        }
        appendNativeBodyPart(expected, "text", message.normalText.slice(start));
        const visible = confirmed?.nativeParts ?? [];
        if (raw != null) appendNativeBodyPart(visible, "text", raw);
        else if (!confirmed?.nativeParts)
            getNativeBodyParts(parsed.textEl, parsed.textEl, visible, context ?? { hiddenCache: new WeakMap() });
        const expectedParts = normalizedNativeBodyParts(expected);
        const visibleParts = normalizedNativeBodyParts(visible);
        return (
            expectedParts.length === visibleParts.length &&
            expectedParts.every(
                (part, index) => part.type === visibleParts[index].type && part.value === visibleParts[index].value
            )
        );
    }

    // source=null은 브리지 대상이 아닌 기존 DOM 행, {message:null}은 현재 네이티브 행 판독 실패다.
    // 방 역할과 인증 종류는 각각 missing일 때만 DOM을 보완한다. 알려진 일반 사용자·미지원 값은
    // 이전 행에 남은 배지로 승격하지 않으며, NORMAL 본문 불일치·블라인드 안내 미도착은 함께 보류한다.
    function enrichChatRole(parsed, source, checkedContext) {
        const domRoomRole = Object.hasOwn(parsed, "domRoomRole")
            ? parsed.domRoomRole
            : parsed.roomRole || (parsed.role === "broadcaster" || parsed.role === "manager" ? parsed.role : "unknown");
        const domVerifiedMarkType = Object.hasOwn(parsed, "domVerifiedMarkType")
            ? parsed.domVerifiedMarkType
            : parsed.verifiedMarkType ||
              (parsed.role === "partner" ? "PARTNER" : parsed.role === "challenger" ? "CHALLENGER" : null);
        const result = {
            ...parsed,
            domRoomRole,
            domVerifiedMarkType,
            roomRole: domRoomRole,
            verifiedMarkType: domVerifiedMarkType,
            role: collectionRole(domRoomRole, domVerifiedMarkType) || (parsed.domBadge ? "badge" : ""),
            roleSource: "dom",
            nativeTextMatches: null,
            nativeCoherent: null,
        };
        if (source != null) {
            const message = source.message;
            const nativeRole = message ? readNativeRoomRole(message) : null;
            const nativeMark = message ? readNativeVerifiedMark(message) : null;
            const matches = message ? nativeTextMatches(parsed, message, checkedContext) : null;
            const metadataMissing = nativeRole?.state === "missing" && nativeMark?.state === "missing";
            result.nativeTextMatches = matches;
            result.nativeCoherent = !message
                ? false
                : matches !== null
                  ? matches
                  : message.status !== "NORMAL"
                    ? isBlindNoticeText(parsed.text)
                    : metadataMissing
                      ? null
                      : false;
            if (result.nativeCoherent === false) {
                result.roomRole = "unknown";
                result.verifiedMarkType = null;
                result.role = "";
                result.roleSource = "unavailable";
            } else {
                if (nativeRole.state !== "missing") result.roomRole = nativeRole.role;
                if (nativeMark.state !== "missing") result.verifiedMarkType = nativeMark.type;
                result.role = collectionRole(result.roomRole, result.verifiedMarkType);
                result.roleSource = metadataMissing ? "dom" : "native";
                const badges = message.badges;
                if (result.nativeCoherent && badges && namespace.badgeTargets) {
                    let matched = false;
                    for (const src of badges.images) {
                        const path = root.utils.normalizeChzzkImageUrl(src).split("?")[0];
                        if (!parsed.badges.some((badge) => badge.src.split("?")[0] === path)) continue;
                        if (namespace.badgeTargets.matches(path, badges)) matched = true;
                        if (message.status === "NORMAL" && namespace.badgeTargets.shouldDiscover()) {
                            const id = namespace.badges.assetId(path);
                            if (id) (result.discoveredBadges ??= []).push(id);
                        }
                    }
                    if (matched || namespace.badgeTargets.matchesAward(badges.award)) {
                        result.nativeBadge = true;
                        result.role ||= "badge";
                        result.roleSource = "native";
                    }
                }
            }
        }
        if (!result.role) {
            result.badges = [];
            result.authorColor = "";
        } else if (!parsed.role) {
            const authorEl = parsed.authorEl || pickAuthorTarget(parsed.node).el;
            result.badges = getAuthorBadges(authorEl, parsed.node);
            result.authorColor = getAuthorColor(authorEl);
        }
        return result;
    }

    function getCacheMessageIdentity(row, textEl) {
        let current = textEl instanceof Element && row.contains(textEl) ? textEl : row;
        while (current instanceof Element) {
            for (const attr of MESSAGE_ID_ATTRS) {
                const raw = getAttr(current, attr);
                if (!raw) continue;
                const value = normSpace(raw);
                if (value) return `${attr}:${value}`;
            }
            if (current === row) break;
            current = current.parentElement;
        }
        return "";
    }

    function getCacheRowReuseSignal(row) {
        if (!(row instanceof Element)) return "";
        return Array.from(row.attributes)
            .filter((attr) => ROW_REUSE_SIGNAL_ATTR_RE.test(attr.name))
            .map((attr) => `${attr.name.toLowerCase()}:${normSpace(attr.value)}`)
            .sort()
            .join("|");
    }

    function roleLabel(role) {
        if (role === "badge") return "선택 배지";
        if (role === "official") return "공식 인증";
        if (role === "operator") return "치지직 운영자";
        if (role === "partner") return "파트너 스트리머";
        if (role === "challenger") return "챌린저 스트리머";
        return role === "broadcaster" ? "방송자" : "채팅 운영자";
    }

    function resolveMutationElement(node) {
        if (node instanceof Element) return node;
        return node?.parentElement instanceof Element ? node.parentElement : null;
    }

    function getTopLevelMutationElements(nodes) {
        const elements = Array.from(
            new Set(
                nodes
                    .map((node) => resolveMutationElement(node))
                    .filter((node) => node instanceof Element && !isOwnUi(node))
            )
        );
        const elementSet = new Set(elements);
        return elements.filter((element) => {
            for (let parent = element.parentElement; parent instanceof Element; parent = parent.parentElement) {
                if (elementSet.has(parent)) return false;
            }
            return true;
        });
    }

    function parseChatRow(row, context = createRowParseContext(row)) {
        const { authorElements, messageElements, roleElements, treeAttrText } = scanRowSignals(row, context);
        const authorTarget = pickAuthorTarget(row, context, authorElements);
        const author = authorTarget.text;
        const textTarget = pickMessageTextTarget(messageElements, context);
        let text = textTarget.text || getVisibleText(row, context);
        if (!textTarget.text && author && text === author) text = "";
        // 정체성 비교 전용 본문 값이에요. 본문 이미지가 없으면 text와 같아요.
        const textKey = textTarget.text ? textTarget.textKey : text;
        const roomRole = detectDomRoomRole(roleElements, context);
        const verifiedMarkType = detectDomVerifiedMarkType(row, authorTarget.el, context);
        const targets = namespace.badgeTargets;
        // 기본 선택에서는 새로운 공통 이미지 후보가 있는 행만 배지 가시성과 네이티브 목록을 대조한다.
        const inspect =
            targets?.images ||
            (targets?.shouldDiscover() &&
                authorTarget.el &&
                Array.prototype.some.call(authorTarget.el.getElementsByTagName("img"), (img) =>
                    targets.candidate(img.src)
                ));
        const authorBadges = inspect ? getAuthorBadges(authorTarget.el, row, context) : null;
        const badgeKey = authorBadges
            ?.filter(
                (badge) => targets.matches(badge.src) || targets.needsTier(badge.src) || targets.candidate(badge.src)
            )
            .map((badge) => badge.src)
            .join("\n");
        if (context.identityOnly)
            return {
                author,
                authorEl: authorTarget.el,
                textKey,
                textEl: textTarget.el,
                roomRole,
                verifiedMarkType,
                badgeKey,
            };
        // 안내 문구나 블라인드 속성이 있어야 숨겨진 본문 후보를 사용할 수 있다.
        // 일반 행에서는 관계없는 하위 요소의 스타일을 읽거나 속성 JSON을 해석하지 않는다.
        const notice = isBlindNoticeText(text);
        const possibleBlind = notice || BLIND_SIGNAL_RE.test(treeAttrText);
        const hiddenText = possibleBlind ? pickHiddenOriginalText(row, text, author, context) : "";
        const isBlind = notice || Boolean(hiddenText);
        const domBadge = Boolean(badgeKey && authorBadges.some((badge) => targets.matches(badge.src)));
        const role = collectionRole(roomRole, verifiedMarkType) || (domBadge ? "badge" : "");
        let badges = role || badgeKey ? (authorBadges ?? getAuthorBadges(authorTarget.el, row, context)) : [];
        if (role && !badges.length) {
            // 역할 뱃지가 닉네임 영역 밖에 있는 마크업 폴백.
            const roleBadgeSrc = getRoleBadgeSrc(roleElements);
            if (roleBadgeSrc) badges = [{ src: roleBadgeSrc, alt: roleLabel(role) }];
        }
        const authorColor = role ? getAuthorColor(authorTarget.el) : "";
        const parsed = {
            author,
            authorEl: authorTarget.el,
            role,
            roomRole,
            verifiedMarkType,
            text,
            textKey,
            bodyParts: textTarget.text ? textTarget.bodyParts : [],
            hasPendingBodyImage: Boolean(textTarget.text && textTarget.pendingImage),
            isBlind,
            hiddenText,
            domBadge,
            badgeKey,
            badges,
            authorColor,
            timestamp: getChatTimestamp(row, textTarget.el),
            node: row,
            textEl: textTarget.el,
        };
        return parsed;
    }

    namespace.parser = Object.freeze({
        MAX_AUTHOR_BADGES,
        BLIND_MASKED_ATTR,
        KEYWORD_FILTERED_ATTR,
        MODERATOR_COLLECTED_ATTR,
        MODERATOR_HIGHLIGHT_ATTR,
        MODERATOR_HIGHLIGHT_COLOR,
        MODERATOR_BOX_ATTR,
        MODERATOR_TRIGGER_ATTR,
        MODERATOR_ACTION_GROUP_ATTR,
        CHAT_TIMESTAMP_VALUE_RE,
        MESSAGE_ID_ATTRS,
        ROLE_ATTR_RE,
        BLIND_SIGNAL_RE,
        CHAT_TIMESTAMP_ATTR,
        isOwnUi,
        matchesOwnUi,
        getAttr,
        getClassText,
        getElementAttrText,
        hasVisibleText,
        getVisibleText,
        createRowParseContext,
        hasNativeMessageStructure,
        isBlindNoticeText,
        readPageOriginalText,
        readPageMessage,
        enrichChatRole,
        hasNativeCollectionRole,
        clearPageOriginalCache,
        getCacheMessageIdentity,
        getCacheRowReuseSignal,
        roleLabel,
        resolveMutationElement,
        getTopLevelMutationElements,
        buildOriginalBodyParts,
        renderBodyParts,
        parseChatRow,
    });
})();
