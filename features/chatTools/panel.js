/** 운영자 패널의 DOM, 닉네임 필터, 선택·스크롤과 노출 기반 읽음 판정을 소유한다.
 * isolated world. 의존: chatTools.parser, utils.normSpace / injectStyleOnce / ensureUiTheme(선택, 공통 --bct-* 테마).
 * createPanel은 수집 기록을 render로 받고 onRead로 사용자 읽음을 전달한다.
 * 원본 채팅 binding과 수집 상태를 수정하지 않으며 remove에서 observer·RAF·listener를 해제한다.
 */
(() => {
    "use strict";
    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    const namespace = (root.chatTools = root.chatTools || {});
    const { normSpace, injectStyleOnce } = root.utils;
    const {
        MODERATOR_HIGHLIGHT_ATTR,
        MODERATOR_HIGHLIGHT_COLOR,
        MODERATOR_BOX_ATTR,
        MODERATOR_TRIGGER_ATTR,
        MODERATOR_ACTION_GROUP_ATTR,
        CHAT_TIMESTAMP_VALUE_RE,
        isOwnUi,
        getAttr,
        getClassText,
        getVisibleText,
        roleLabel,
        resolveMutationElement,
        renderBodyParts,
    } = namespace.parser;
    const STYLE_ID = "cheese-spanner-chat-tools-style";

    const MODERATOR_ROW_ATTR = "data-bcct-moderator-row";

    const MODERATOR_PANEL_HOST_ATTR = "data-bcct-moderator-panel-host";

    const MODERATOR_TITLE = "채팅 모아보기";
    // Matches chatToolsModeratorBoxHeight's default and the box's original maximum height.
    const DEFAULT_MODERATOR_BOX_HEIGHT = 420;

    const CHAT_TITLE_RE = /chat|\uCC44\uD305/i;

    const CHAT_INPUT_RE = /input|textarea|editor|composer|write|\uC785\uB825/i;

    const PINNED_NOTICE_RE = /pin|pinned|fixed|sticky|notice|announcement|announce|\uACE0\uC815|\uACF5\uC9C0/i;

    // Colors, radii, shadow and font come from shared/uiTheme.js (--bct-*), which follows CHZZK's root theme.
    const STYLE_TEXT = `
[${MODERATOR_HIGHLIGHT_ATTR}="1"]{
  --bcct-highlight-tint:color-mix(in srgb, var(${MODERATOR_HIGHLIGHT_COLOR}, currentColor) 85%, var(--bct-text));
  background-color:color-mix(in srgb, var(--bcct-highlight-tint) 12%, transparent)!important;
  border-radius:var(--bct-radius-sm);
  box-shadow:0 0 0 1px color-mix(in srgb, var(--bcct-highlight-tint) 40%, transparent);
}
[data-bcct-blind-masked="1"]{
  display:none!important;
}
.bcct-blind-reveal{
  color:inherit;
  font:inherit;
  opacity:.72;
  text-decoration:line-through;
  word-break:break-word;
}
.bcct-blind-reveal:hover{
  opacity:1;
  text-decoration:none;
}
.bcct-blind-reveal__emoticon{
  display:inline-block;
  width:24px;
  height:24px;
  margin:0 1px;
  vertical-align:middle;
  object-fit:contain;
}
.bcct-moderator-panel-host{
  position:relative!important;
}
.bcct-moderator-trigger{
  position:relative;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:0 0 auto;
  width:30px;
  height:30px;
  margin:0 2px 0 0;
  padding:0;
  border:0;
  border-radius:var(--bct-radius-md);
  background:transparent;
  color:var(--bct-text-muted);
  cursor:pointer;
  font:inherit;
  transition:background-color .12s ease,color .12s ease;
}
.bcct-moderator-trigger:hover,
.bcct-moderator-trigger[aria-expanded="true"]{
  background:var(--bct-hover);
  color:var(--bct-brand-text);
}
.bcct-moderator-trigger:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:-2px;
}
.bcct-moderator-trigger svg{
  width:19px;
  height:19px;
  display:block;
  pointer-events:none;
}
.bcct-moderator-trigger[data-bcct-popup="1"]{
  position:absolute;
  left:8px;
  right:auto;
  top:50%;
  margin:0;
  transform:translateY(-50%);
}
.bcct-moderator-box[data-bcct-popup="1"]{
  left:8px;
  right:auto;
}
.bcct-moderator-trigger__count{
  position:absolute;
  top:0;
  right:0;
  display:flex;
  align-items:center;
  justify-content:center;
  min-width:13px;
  height:13px;
  padding:0 3px;
  border:2px solid var(--bct-bg);
  border-radius:var(--bct-radius-full);
  background:var(--bct-brand);
  color:var(--bct-on-brand);
  font-size:9px;
  font-weight:600;
  line-height:1;
  box-sizing:border-box;
}
.bcct-moderator-trigger__count[data-empty="1"]{
  display:none;
}
.bcct-moderator-trigger[data-unread="1"]{
  background:var(--bct-brand-weak);
  color:var(--bct-brand-text);
  box-shadow:inset 0 0 0 1px var(--bct-brand-border);
}
.bcct-moderator-actions{
  display:inline-flex!important;
  align-items:center!important;
  justify-content:center!important;
  gap:0!important;
  flex:0 0 auto!important;
  height:36px!important;
  align-self:center!important;
  margin-left:auto;
  line-height:0!important;
  transform:translateY(2px);
}
.bcct-moderator-actions > button{
  display:inline-flex!important;
  align-items:center!important;
  justify-content:center!important;
  align-self:center!important;
  margin-top:0!important;
  margin-bottom:0!important;
}
.bcct-moderator-box{
  display:flex;
  flex-direction:column;
  position:absolute;
  top:42px;
  right:8px;
  z-index:var(--bct-z-dialog);
  width:min(344px, calc(100vw - 24px));
  max-height:min(var(--bcct-box-height,420px), calc(100vh - 120px));
  border:1px solid var(--bct-border);
  border-radius:var(--bct-radius-lg);
  background:var(--bct-surface);
  color:var(--bct-text);
  box-shadow:var(--bct-shadow);
  font-family:var(--bct-font);
  overflow:hidden;
}
.bcct-moderator-box[data-open="0"]{
  display:none;
}
.bcct-moderator-box__header{
  flex:none;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  border:0;
  padding:12px 14px;
  border-bottom:1px solid var(--bct-border);
  background:var(--bct-surface);
  font:inherit;
  font-size:15px;
  font-weight:700;
}
.bcct-moderator-box__heading{
  display:flex;
  align-items:center;
  gap:5px;
  min-width:0;
}
.bcct-moderator-box__title{
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.bcct-moderator-box__count{
  font-variant-numeric:tabular-nums;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  min-width:18px;
  height:18px;
  padding:0 6px;
  border-radius:var(--bct-radius-full);
  background:var(--bct-brand);
  color:var(--bct-on-brand);
  font-size:12px;
  font-weight:600;
  line-height:1;
  box-sizing:border-box;
}
.bcct-moderator-box__close{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  width:28px;
  height:28px;
  flex:0 0 auto;
  border:0;
  border-radius:var(--bct-radius-sm);
  background:transparent;
  color:var(--bct-text-muted);
  cursor:pointer;
  font-size:16px;
  font-weight:600;
  line-height:1;
  padding:0;
  transition:background-color .12s ease,color .12s ease;
}
.bcct-moderator-box__close:hover{
  background:var(--bct-hover);
  color:var(--bct-text);
}
.bcct-moderator-box__list{
  display:flex;
  flex-direction:column;
  max-height:calc(var(--bcct-box-height,420px) - 144px);
  overflow:auto;
  overscroll-behavior:contain;
  min-height:0;
}
.bcct-moderator-unread-divider{
  display:flex;
  flex:none;
  align-items:center;
  gap:8px;
  padding:0 12px;
  color:var(--bct-danger);
  font-size:11px;
  font-weight:600;
  line-height:16px;
  user-select:none;
}
.bcct-moderator-unread-divider::before,
.bcct-moderator-unread-divider::after{
  content:"";
  flex:1;
  border-top:1px solid currentColor;
}
.bcct-moderator-authors{
  display:flex;
  flex:none;
  flex-wrap:wrap;
  gap:6px;
  max-height:84px;
  overflow:auto;
  padding:8px 12px;
  border-bottom:1px solid var(--bct-border);
}
.bcct-moderator-author,
.bcct-moderator-bottom{
  border:1px solid var(--bct-border-strong);
  border-radius:var(--bct-radius-full);
  background:transparent;
  color:inherit;
  font:inherit;
  font-size:12px;
  cursor:pointer;
  padding:4px 7px;
}
.bcct-moderator-author:hover,
.bcct-moderator-bottom:hover{
  background:var(--bct-hover);
}
.bcct-moderator-author{
  display:inline-flex;
  align-items:center;
  gap:5px;
  max-width:100%;
}
.bcct-moderator-bottom{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:none;
  width:28px;
  height:28px;
  padding:0;
}
.bcct-moderator-bottom svg{
  width:16px;
  height:16px;
  pointer-events:none;
}
.bcct-moderator-author__name{
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.bcct-moderator-author[aria-pressed="true"]{
  background:var(--bct-brand-weak);
  border-color:var(--bct-brand-text);
}
.bcct-moderator-author__unread{
  flex:none;
  padding:0 4px;
  border-radius:var(--bct-radius-sm);
  background:var(--bct-brand-weak);
  font-weight:700;
}
.bcct-moderator-summary{
  display:flex;
  flex:none;
  align-items:center;
  justify-content:space-between;
  gap:6px;
  padding:6px 12px;
  font-size:12px;
  min-height:28px;
}
.bcct-moderator-bottom[hidden],
.bcct-moderator-row[hidden],
.bcct-moderator-author__unread[hidden]{
  display:none!important;
}
.bcct-moderator-row{
  display:block;
  width:100%;
  border:0;
  border-bottom:1px solid var(--bct-border-weaker);
  background:transparent;
  color:inherit;
  cursor:text;
  flex:none;
  box-sizing:border-box;
  -webkit-user-select:text;
  user-select:text;
  font:inherit;
  padding:10px 14px;
  text-align:left;
  transition:background-color .12s ease;
}
.bcct-moderator-row:hover{
  background:var(--bct-hover);
}
.bcct-moderator-row[data-unread="1"]{
  box-shadow:inset 3px 0 var(--bct-brand-text);
}
.bcct-moderator-box__close:focus-visible,
.bcct-moderator-author:focus-visible,
.bcct-moderator-bottom:focus-visible{
  outline:2px solid var(--bct-focus-ring);
  outline-offset:-2px;
}
.bcct-moderator-row:last-child{
  border-bottom:0;
}
.bcct-moderator-row__meta{
  display:inline;
  margin-right:6px;
  color:var(--bct-brand-text);
  font-size:12px;
  font-weight:700;
  line-height:18px;
}
.bcct-moderator-row__time{
  display:inline;
  margin-right:4px;
  color:var(--bct-text-muted);
  font-size:12px;
  font-weight:400;
  font-variant-numeric:tabular-nums;
  line-height:18px;
  white-space:nowrap;
}
.bcct-moderator-row__badge{
  display:inline-block;
  width:18px;
  height:18px;
  margin-right:4px;
  vertical-align:-4px;
}
.bcct-moderator-row__text{
  display:inline;
  color:var(--bct-text-body);
  font-size:13px;
  line-height:1.5;
  white-space:normal;
  word-break:break-word;
}
.bcct-moderator-row__emoticon{
  display:inline-block;
  width:22px;
  height:22px;
  margin:0 1px;
  vertical-align:middle;
  object-fit:contain;
}
.bcct-moderator-box__empty{
  padding:18px 12px;
  color:var(--bct-text-muted);
  font-size:12px;
  line-height:18px;
  text-align:center;
}
@media (max-width:420px){
  .bcct-moderator-box{
    right:4px;
    width:calc(100vw - 16px);
  }
}
`;

    namespace.createPanel = function createPanel({ onRead, onRequestSync }) {
        let moderatorMessages = [];
        let showChatTimestamp = false;
        let moderatorBox = null;
        let moderatorList = null;
        let moderatorCount = null;
        let moderatorToggle = null;
        let moderatorTriggerCount = null;
        let moderatorAuthors = null;
        let moderatorSummary = null;
        let moderatorBottomButton = null;
        let moderatorUnreadDivider = null;
        let unreadStartRecordId = null;
        let moderatorAuthorFilter = "";
        let moderatorReadFrame = null;
        let moderatorResizeObserver = null;
        let moderatorActivityRenderKey = "";
        const moderatorRenderedRows = new Map();
        let moderatorPanelHost = null;
        let moderatorHeader = null;
        let moderatorMenuButton = null;
        let moderatorMenuButtonConfirmed = false;
        let moderatorAnchorObserver = null;
        let moderatorAnchorRoot = null;
        let moderatorBoxHeight = DEFAULT_MODERATOR_BOX_HEIGHT;
        let moderatorAnchorDirty = false;
        let moderatorPanelOpen = false;

        function getModeratorBodyKey(message) {
            const bodyPartsKey = (Array.isArray(message.bodyParts) ? message.bodyParts : [])
                .map((part) => (part?.type === "image" ? `i:${part.src}|${part.alt}` : `t:${part?.value}`))
                .join("\u001e");
            return `${String(message.text || "")}\u001f${bodyPartsKey}`;
        }

        function getModeratorRenderKey(message, bodyKey = getModeratorBodyKey(message)) {
            const badgeKey = (Array.isArray(message.badges) ? message.badges : [])
                .map((badge) => `${badge?.src}|${badge?.alt}`)
                .join(",");
            const timestamp = isChatTimestampEnabled() ? message.timestamp : "";
            return [message.id, message.role, message.author, bodyKey, badgeKey, message.authorColor, timestamp]
                .map((value) => String(value || ""))
                .join("\u001f");
        }

        function buildModeratorRow(message, { includeBody = true } = {}) {
            const row = document.createElement("div");
            row.className = "bcct-moderator-row";
            row.setAttribute(MODERATOR_ROW_ATTR, message.id);

            const meta = document.createElement("span");
            meta.className = "bcct-moderator-row__meta";

            const author = document.createElement("span");
            author.className = "bcct-moderator-row__author";
            author.textContent = message.author || roleLabel(message.role);
            const authorColor = normSpace(message.authorColor || "");
            if (authorColor) author.style.color = authorColor;

            // 치지직 본 채팅창처럼 그 행에 있던 뱃지 아이콘(역할/구독/후원 등)을
            // 순서대로 붙이고, 뱃지가 하나도 없을 때만 역할 라벨 텍스트로 표시한다.
            const badges = (Array.isArray(message.badges) ? message.badges : []).filter((badge) =>
                Boolean(root.utils.normalizeChzzkImageUrl(badge?.src))
            );
            if (badges.length) {
                for (const badge of badges.slice(0, 8)) {
                    const icon = document.createElement("img");
                    icon.className = "bcct-moderator-row__badge";
                    icon.referrerPolicy = "no-referrer";
                    icon.src = root.utils.normalizeChzzkImageUrl(badge.src);
                    icon.alt = normSpace(badge.alt) || roleLabel(message.role);
                    icon.width = 18;
                    icon.height = 18;
                    icon.draggable = false;
                    meta.appendChild(icon);
                }
                meta.appendChild(author);
            } else if (message.author) {
                meta.append(`${roleLabel(message.role)} · `, author);
            } else {
                meta.textContent = roleLabel(message.role);
            }

            const text = document.createElement("span");
            text.className = "bcct-moderator-row__text";
            if (includeBody) renderBodyParts(text, message.text, message.bodyParts, "bcct-moderator-row__emoticon");

            if (isChatTimestampEnabled() && CHAT_TIMESTAMP_VALUE_RE.test(message.timestamp || "")) {
                const timestamp = document.createElement("span");
                timestamp.className = "bcct-moderator-row__time";
                timestamp.textContent = message.timestamp;
                row.appendChild(timestamp);
            }
            row.append(meta, " ", text);
            return row;
        }

        function hasModeratorTextSelection() {
            const selection = window.getSelection();
            if (!selection || selection.isCollapsed || !moderatorList) return false;
            for (let index = 0; index < selection.rangeCount; index += 1) {
                if (selection.getRangeAt(index).intersectsNode(moderatorList)) return true;
            }
            return false;
        }

        function getModeratorAuthorKey(message) {
            // 현재 DOM에서 확인한 닉네임으로만 묶는다. 이름 없는 행을 같은 사용자로 추정하지 않는다.
            return message.author ? `name:${message.author}` : `message:${message.id}`;
        }

        function matchesModeratorAuthorFilter(message) {
            return !moderatorAuthorFilter || getModeratorAuthorKey(message) === moderatorAuthorFilter;
        }

        function getModeratorActors() {
            const actors = new Map();
            for (const message of moderatorMessages) {
                const key = getModeratorAuthorKey(message);
                let actor = actors.get(key);
                if (!actor) {
                    actor = { name: message.author || roleLabel(message.role), total: 0, unread: 0 };
                    actors.set(key, actor);
                }
                actor.total += 1;
                if (message.unread) actor.unread += 1;
            }
            return actors;
        }

        function syncModeratorText(element, text) {
            if (element && element.textContent !== text) element.textContent = text;
        }

        function renderModeratorActivity(actors = getModeratorActors()) {
            if (!moderatorAuthors || !moderatorToggle) return;
            const renderKey = JSON.stringify([
                moderatorAuthorFilter,
                moderatorMessages.map((message) => [message.id, message.author, message.role, message.unread]),
            ]);
            if (moderatorActivityRenderKey === renderKey) return;
            moderatorActivityRenderKey = renderKey;
            const unread = moderatorMessages.filter((message) => message.unread).length;
            syncModeratorText(moderatorCount, `${moderatorMessages.length}`);
            syncModeratorText(moderatorTriggerCount, `${unread}`);
            moderatorTriggerCount.dataset.empty = unread ? "0" : "1";
            moderatorToggle.dataset.unread = unread ? "1" : "0";
            const entries = new Map([["", { name: "전체", total: moderatorMessages.length, unread }], ...actors]);
            const buttons = new Map(
                Array.from(moderatorAuthors.children, (button) => [button.dataset.authorKey, button])
            );
            for (const [key, button] of buttons) {
                if (!entries.has(key)) button.remove();
            }
            for (const [key, actor] of entries) {
                let button = buttons.get(key);
                if (!button) {
                    button = document.createElement("button");
                    button.type = "button";
                    button.className = "bcct-moderator-author";
                    button.dataset.authorKey = key;
                    const name = document.createElement("span");
                    name.className = "bcct-moderator-author__name";
                    const badge = document.createElement("span");
                    badge.className = "bcct-moderator-author__unread";
                    badge.setAttribute("aria-hidden", "true");
                    button.append(name, badge);
                    button.addEventListener("click", () => {
                        if (moderatorAuthorFilter === key) return;
                        moderatorAuthorFilter = key;
                        renderModeratorList({ startReading: true });
                    });
                    moderatorAuthors.appendChild(button);
                }
                syncModeratorText(button.firstElementChild, actor.name);
                syncModeratorText(button.lastElementChild, `새 ${actor.unread}`);
                if (button.lastElementChild.hidden !== !actor.unread) button.lastElementChild.hidden = !actor.unread;
                const pressed = String(moderatorAuthorFilter === key);
                if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
                const label = `${actor.name}, 보관 ${actor.total}개, 미확인 ${actor.unread}개`;
                if (button.getAttribute("aria-label") !== label) button.setAttribute("aria-label", label);
                if (button.title !== label) button.title = label;
            }
            const visibleUnread = entries.get(moderatorAuthorFilter).unread;
            syncModeratorText(moderatorSummary, visibleUnread ? `미확인 채팅 ${visibleUnread}개` : "새 채팅 없음");
            for (const { row, message } of moderatorRenderedRows.values()) {
                const value = message.unread ? "1" : "0";
                if (row.dataset.unread !== value) row.dataset.unread = value;
            }
            syncModeratorPanelToggle();
        }

        function scheduleModeratorReadCheck() {
            if (!moderatorPanelOpen || !moderatorList || moderatorReadFrame !== null) return;
            moderatorReadFrame = requestAnimationFrame(markVisibleModeratorMessagesRead);
        }

        function onModeratorAncestorScroll(event) {
            // 목록 밖의 스크롤로 패널이 화면 안에 들어와도 읽음 위치를 다시 확인한다.
            // 원본 채팅 목록처럼 패널을 포함하지 않는 스크롤은 수집 목록을 검사하지 않는다.
            if (moderatorPanelOpen && event.target instanceof Node && event.target.contains(moderatorList)) {
                scheduleModeratorReadCheck();
            }
        }

        function markVisibleModeratorMessagesRead() {
            moderatorReadFrame = null;
            if (!moderatorPanelOpen || !moderatorList?.isConnected || document.visibilityState === "hidden") return;
            syncModeratorBottomButton();
            const bounds = moderatorList.getBoundingClientRect();
            const top = Math.max(0, bounds.top);
            const bottom = Math.min(window.innerHeight, bounds.bottom);
            const left = Math.max(0, bounds.left);
            const right = Math.min(window.innerWidth, bounds.right);
            if (bottom <= top || right <= left) return;
            const readIds = [];
            for (const { row, message } of moderatorRenderedRows.values()) {
                if (!message.unread || row.hidden) continue;
                const rect = row.getBoundingClientRect();
                if (rect.height <= 0 || rect.right <= left || rect.left >= right) continue;
                const visibleHeight = Math.min(bottom, rect.bottom) - Math.max(top, rect.top);
                // 긴 메시지는 목록 높이를 기준으로, 그 외에는 행의 절반 이상이 보여야 확인 처리한다.
                if (visibleHeight < Math.min(rect.height, bottom - top) / 2) continue;
                if (document.elementFromPoint) {
                    const visibleLeft = Math.max(left, rect.left);
                    const visibleRight = Math.min(right, rect.right);
                    const y = Math.max(top, rect.top) + visibleHeight / 2;
                    if (
                        ![0.25, 0.5, 0.75].some((fraction) =>
                            row.contains(
                                document.elementFromPoint(visibleLeft + (visibleRight - visibleLeft) * fraction, y)
                            )
                        )
                    )
                        continue;
                }
                readIds.push(message.id);
            }
            if (readIds.length) onRead(readIds);
        }

        function syncModeratorBottomButton() {
            if (!moderatorBottomButton || !moderatorList) return;
            const hidden = !moderatorPanelOpen || moderatorList.clientHeight <= 0 || isModeratorListNearBottom(2);
            if (moderatorBottomButton.hidden !== hidden) moderatorBottomButton.hidden = hidden;
        }

        function updateModeratorRowAppearance(row, message, { bodyChanged = false } = {}) {
            // 외형만 바뀐 백필은 본문/닉네임 노드를 교체하지 않아 드래그 선택을 유지하고,
            // 본문 정보(예: 늦게 확인된 이모티콘 bodyParts)가 바뀐 경우에만 본문을 갱신한다.
            const fresh = buildModeratorRow(message, { includeBody: bodyChanged });
            const author = row.querySelector(".bcct-moderator-row__author");
            if (author && message.authorColor) author.style.color = message.authorColor;
            const meta = row.querySelector(".bcct-moderator-row__meta");
            const freshMeta = fresh.querySelector(".bcct-moderator-row__meta");
            if (meta && freshMeta && meta.innerHTML !== freshMeta.innerHTML) {
                if (!author) meta.replaceChildren(...freshMeta.childNodes);
                else {
                    for (const node of Array.from(meta.childNodes)) if (node !== author) node.remove();
                    for (const node of Array.from(freshMeta.childNodes)) {
                        if (!node.matches?.(".bcct-moderator-row__author")) meta.insertBefore(node, author);
                    }
                }
            }
            if (bodyChanged) {
                const text = row.querySelector(".bcct-moderator-row__text");
                const freshText = fresh.querySelector(".bcct-moderator-row__text");
                if (text && freshText) text.replaceChildren(...freshText.childNodes);
            }
            const nextTime = fresh.querySelector(".bcct-moderator-row__time");
            const time = row.querySelector(".bcct-moderator-row__time");
            if (time && nextTime) syncModeratorText(time, nextTime.textContent);
            else if (nextTime) row.prepend(nextTime);
            else time?.remove();
        }

        function renderModeratorList({ startReading = false } = {}) {
            if (!moderatorList || !moderatorCount || !moderatorTriggerCount) return;
            const actors = getModeratorActors();
            const filterExpired = moderatorAuthorFilter && !actors.has(moderatorAuthorFilter);
            if (filterExpired) moderatorAuthorFilter = "";
            const firstBatch = !moderatorRenderedRows.size && moderatorMessages.length > 0;
            const moveToReadStart = moderatorPanelOpen && (startReading || filterExpired || firstBatch);
            const stickToBottom =
                moderatorPanelOpen &&
                !moveToReadStart &&
                !hasModeratorTextSelection() &&
                isModeratorListNearBottom(unreadStartRecordId === null ? 40 : 2);
            // 읽음 통지가 다시 렌더해도 이번에 읽기 시작한 경계는 같은 수집 기록에 둔다.
            if (
                moveToReadStart ||
                (unreadStartRecordId !== null &&
                    !moderatorMessages.some(
                        (message) => message.recordId === unreadStartRecordId && matchesModeratorAuthorFilter(message)
                    ))
            ) {
                const firstUnread = moderatorMessages.find(
                    (message) => message.unread && matchesModeratorAuthorFilter(message)
                );
                unreadStartRecordId = firstUnread?.recordId ?? null;
                moderatorUnreadDivider.remove();
            }
            // 같은 네이티브 ID로 다시 만들어진 수집 기록도 별도 행이다. 외형 백필은
            // 같은 기록에서만 반영해 본문 선택을 보존하고, 교체된 기록은 새 DOM을 만든다.
            const nextMessages = new Set(moderatorMessages.map((message) => message.recordId));
            for (const [id, entry] of moderatorRenderedRows) {
                if (nextMessages.has(entry.message.recordId)) continue;
                entry.row.remove();
                moderatorRenderedRows.delete(id);
            }
            let changed = false;
            let nextNode = moderatorList.firstElementChild;
            function placeInOrder(node) {
                if (node !== nextNode) {
                    moderatorList.insertBefore(node, nextNode);
                    changed = true;
                }
                nextNode = node.nextElementSibling;
            }
            for (const message of moderatorMessages) {
                const bodyKey = getModeratorBodyKey(message);
                const key = getModeratorRenderKey(message, bodyKey);
                let entry = moderatorRenderedRows.get(message.id);
                if (!entry) {
                    entry = { row: buildModeratorRow(message), message, key, bodyKey };
                    moderatorRenderedRows.set(message.id, entry);
                } else if (entry.key !== key) {
                    updateModeratorRowAppearance(entry.row, message, { bodyChanged: entry.bodyKey !== bodyKey });
                    entry.key = key;
                    entry.bodyKey = bodyKey;
                }
                entry.message = message;
                if (message.recordId === unreadStartRecordId) placeInOrder(moderatorUnreadDivider);
                placeInOrder(entry.row);
                const hidden = !matchesModeratorAuthorFilter(message);
                if (entry.row.hidden !== hidden) {
                    entry.row.hidden = hidden;
                    changed = true;
                }
            }
            let empty = moderatorList.querySelector(".bcct-moderator-box__empty");
            if (!moderatorMessages.length && !empty) {
                empty = document.createElement("div");
                empty.className = "bcct-moderator-box__empty";
                empty.textContent = "수집된 메시지 없음";
                moderatorList.appendChild(empty);
            } else if (moderatorMessages.length) empty?.remove();
            renderModeratorActivity(actors);
            if (moveToReadStart && unreadStartRecordId !== null) {
                moderatorList.scrollTop +=
                    moderatorUnreadDivider.getBoundingClientRect().top - moderatorList.getBoundingClientRect().top;
                syncModeratorBottomButton();
            } else if (moveToReadStart || (changed && stickToBottom)) scrollModeratorListToBottom();
            scheduleModeratorReadCheck();
        }

        function isModeratorListNearBottom(threshold) {
            if (!moderatorList) return false;
            const distance = moderatorList.scrollHeight - moderatorList.scrollTop - moderatorList.clientHeight;
            return distance <= threshold;
        }

        function scrollModeratorListToBottom() {
            if (!moderatorList) return;
            moderatorList.scrollTop = moderatorList.scrollHeight;
            syncModeratorBottomButton();
            scheduleModeratorReadCheck();
        }

        function syncModeratorPanelToggle() {
            if (!moderatorBox || !moderatorToggle) return;
            const open = moderatorPanelOpen;
            const openValue = open ? "1" : "0";
            const expandedValue = open ? "true" : "false";
            const unread = moderatorMessages.filter((message) => message.unread).length;
            const label = `${MODERATOR_TITLE} ${moderatorMessages.length}개, 미확인 ${unread}개 ${open ? "닫기" : "열기"}`;
            if (moderatorBox.dataset.open !== openValue) moderatorBox.dataset.open = openValue;
            if (moderatorToggle.getAttribute("aria-expanded") !== expandedValue) {
                moderatorToggle.setAttribute("aria-expanded", expandedValue);
            }
            if (moderatorToggle.getAttribute("aria-label") !== label) moderatorToggle.setAttribute("aria-label", label);
        }

        function setModeratorPanelOpen(open) {
            moderatorPanelOpen = open;
            syncModeratorPanelToggle();
            if (open) renderModeratorList({ startReading: true });
            else {
                unreadStartRecordId = null;
                moderatorUnreadDivider?.remove();
                if (moderatorReadFrame !== null) cancelAnimationFrame(moderatorReadFrame);
                moderatorReadFrame = null;
            }
            syncModeratorBottomButton();
        }

        function removeModeratorTrigger(trigger, menuButton) {
            const selector = `[${MODERATOR_ACTION_GROUP_ATTR}]`;
            const group = trigger?.closest(selector) || menuButton?.closest(selector);
            trigger?.remove();
            if (group?.parentElement) group.replaceWith(...group.childNodes);
        }

        function detachModeratorAnchor() {
            moderatorAnchorObserver?.disconnect();
            moderatorAnchorObserver = null;
            moderatorAnchorRoot = null;
            moderatorAnchorDirty = false;
            moderatorActivityRenderKey = "";
            if (!moderatorToggle?.isConnected && moderatorPanelHost?.isConnected) {
                removeModeratorTrigger(moderatorPanelHost.querySelector(`[${MODERATOR_TRIGGER_ATTR}]`));
            }
            removeModeratorTrigger(moderatorToggle, moderatorMenuButton);
            moderatorToggle = null;
            moderatorTriggerCount = null;
            moderatorHeader = null;
            moderatorMenuButton = null;
            moderatorMenuButtonConfirmed = false;
        }

        function removeModeratorBox() {
            if (!moderatorBox && !moderatorToggle) return;
            detachModeratorAnchor();
            if (moderatorReadFrame !== null) cancelAnimationFrame(moderatorReadFrame);
            moderatorReadFrame = null;
            moderatorResizeObserver?.disconnect();
            moderatorResizeObserver = null;
            document.removeEventListener("scroll", onModeratorAncestorScroll, true);
            document.removeEventListener("visibilitychange", scheduleModeratorReadCheck);
            document.removeEventListener("cheese-spanner:keyword-settings-closed", scheduleModeratorReadCheck);
            window.removeEventListener("resize", scheduleModeratorReadCheck);
            document.removeEventListener("keydown", onModeratorDocumentKeydown, true);
            if (moderatorBox) {
                moderatorBox.remove();
                moderatorBox = null;
                moderatorList = null;
                moderatorCount = null;
            }
            moderatorRenderedRows.clear();
            moderatorUnreadDivider = null;
            unreadStartRecordId = null;
            moderatorAuthors = null;
            moderatorSummary = null;
            moderatorBottomButton = null;
            moderatorPanelHost?.removeAttribute(MODERATOR_PANEL_HOST_ATTR);
            moderatorPanelHost = null;
        }

        function onModeratorDocumentKeydown(event) {
            if (event.key === "Escape" && moderatorPanelOpen) {
                setModeratorPanelOpen(false);
            }
        }

        function createModeratorIcon() {
            const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
            svg.setAttribute("viewBox", "0 0 24 24");
            svg.setAttribute("fill", "none");
            svg.setAttribute("stroke", "currentColor");
            svg.setAttribute("stroke-width", "2");
            svg.setAttribute("stroke-linecap", "round");
            svg.setAttribute("stroke-linejoin", "round");
            svg.setAttribute("aria-hidden", "true");

            const bubble = document.createElementNS("http://www.w3.org/2000/svg", "path");
            bubble.setAttribute(
                "d",
                "M21 11.5a8.4 8.4 0 0 1-9 8.4 8.8 8.8 0 0 1-3.6-.8L3 20l1.1-4.1A8.1 8.1 0 0 1 3 11.5 8.6 8.6 0 0 1 12 3a8.6 8.6 0 0 1 9 8.5Z"
            );

            const line1 = document.createElementNS("http://www.w3.org/2000/svg", "path");
            line1.setAttribute("d", "M8 10h8");

            const line2 = document.createElementNS("http://www.w3.org/2000/svg", "path");
            line2.setAttribute("d", "M8 14h5");

            svg.append(bubble, line1, line2);
            return svg;
        }

        function buttonText(button) {
            return normSpace(
                [
                    getAttr(button, "aria-label"),
                    getAttr(button, "title"),
                    getAttr(button, "data-testid"),
                    getClassText(button),
                    getVisibleText(button),
                ].join(" ")
            );
        }

        function hasMenuButtonSignal(button) {
            if (!(button instanceof HTMLButtonElement)) return false;
            const text = buttonText(button);
            if (/더보기|메뉴|설정|more|menu|option|setting|ellipsis/i.test(text)) return true;
            return /^[\s⋮⋯…·•・]+$/.test(getVisibleText(button));
        }

        function isMenuButton(button) {
            return button instanceof HTMLButtonElement && !isOwnUi(button) && hasMenuButtonSignal(button);
        }

        function findChatPanelRoot(rootEl) {
            const nativePanel = rootEl.closest("aside#aside-chatting");
            if (nativePanel) return nativePanel;
            let current = rootEl.parentElement || rootEl;
            for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
                if (!(current instanceof Element) || current === document.body) break;
                const marker = `${getClassText(current)} ${getAttr(current, "role")} ${getAttr(current, "aria-label")}`;
                if (/chat|chatting|채팅|live_chatting/i.test(marker)) return current;
            }
            return rootEl.parentElement || rootEl;
        }

        function isPinnedNoticeElement(element) {
            let current = element;
            for (let depth = 0; current instanceof Element && depth < 4; depth += 1, current = current.parentElement) {
                const marker = [
                    getClassText(current),
                    getAttr(current, "role"),
                    getAttr(current, "aria-label"),
                    getAttr(current, "title"),
                    getAttr(current, "data-testid"),
                ].join(" ");
                if (PINNED_NOTICE_RE.test(marker)) return true;
            }
            return false;
        }

        function isChatInputElement(element) {
            let current = element;
            for (let depth = 0; current instanceof Element && depth < 4; depth += 1, current = current.parentElement) {
                const marker = [
                    getClassText(current),
                    getAttr(current, "role"),
                    getAttr(current, "aria-label"),
                    getAttr(current, "title"),
                    getAttr(current, "data-testid"),
                ].join(" ");
                if (CHAT_INPUT_RE.test(marker)) return true;
            }
            return false;
        }

        function isChatHeaderCandidate(candidate, rootEl) {
            return (
                candidate instanceof Element &&
                !candidate.contains(rootEl) &&
                !rootEl.contains(candidate) &&
                !isOwnUi(candidate) &&
                !isPinnedNoticeElement(candidate) &&
                !isChatInputElement(candidate)
            );
        }

        function findChatHeader(rootEl) {
            const panelRoot = findChatPanelRoot(rootEl);
            const candidates = [
                ...Array.from(
                    panelRoot.querySelectorAll(
                        "header,[class*='header'],[class*='Header'],[class*='toolbar'],[class*='Toolbar']"
                    )
                ),
                ...Array.from(panelRoot.children || []),
            ];

            for (const candidate of candidates) {
                if (!isChatHeaderCandidate(candidate, rootEl)) continue;
                const text = getVisibleText(candidate);
                const buttons = Array.from(candidate.querySelectorAll("button"));
                if (CHAT_TITLE_RE.test(text) && buttons.some(isMenuButton)) return candidate;
            }

            for (const candidate of candidates) {
                if (!isChatHeaderCandidate(candidate, rootEl)) continue;
                const text = getVisibleText(candidate);
                const buttons = Array.from(candidate.querySelectorAll("button"));
                if ((/채팅|chat/i.test(text) || buttons.some(isMenuButton)) && buttons.length) return candidate;
            }

            const menuButton = Array.from(panelRoot.querySelectorAll("button")).find(
                (button) =>
                    !rootEl.contains(button) &&
                    isMenuButton(button) &&
                    !isPinnedNoticeElement(button) &&
                    !isChatInputElement(button)
            );
            return menuButton?.parentElement || panelRoot;
        }

        function findMenuButton(header, rootEl) {
            const buttons = Array.from(header?.querySelectorAll?.("button") || []).filter(
                (button) =>
                    !rootEl.contains(button) &&
                    !isOwnUi(button) &&
                    !isPinnedNoticeElement(button) &&
                    !isChatInputElement(button)
            );
            return buttons.find(isMenuButton) || (header.contains(rootEl) ? null : buttons[buttons.length - 1]) || null;
        }

        function isChatPopup() {
            // 2026-09-08: the standalone chat header reserves its right side for scale controls.
            return /^\/live\/[a-f0-9]{32}\/chat\/?$/.test(location.pathname);
        }

        function ensureModeratorActionGroup(menuButton, header) {
            if (!(menuButton instanceof HTMLButtonElement)) return null;
            const existing = menuButton.closest(`[${MODERATOR_ACTION_GROUP_ATTR}]`);
            if (existing instanceof Element) return existing;

            const group = document.createElement("span");
            group.className = "bcct-moderator-actions";
            group.setAttribute(MODERATOR_ACTION_GROUP_ATTR, "1");

            const parent = menuButton.parentElement || header;
            parent.insertBefore(group, menuButton);
            group.appendChild(menuButton);
            return group;
        }

        function isPotentialModeratorAnchorNode(node, rootEl) {
            const element = resolveMutationElement(node);
            if (!(element instanceof Element) || element === rootEl || rootEl.contains(element)) return false;
            if (moderatorMenuButton && (element === moderatorMenuButton || element.contains(moderatorMenuButton))) {
                return true;
            }
            if (element.closest(`[${MODERATOR_BOX_ATTR}], [${MODERATOR_TRIGGER_ATTR}]`)) return false;
            if (isPinnedNoticeElement(element) || isChatInputElement(element)) return false;
            if (element.matches("header,[class*='header'],[class*='Header'],[class*='toolbar'],[class*='Toolbar']")) {
                return true;
            }

            const buttons = [
                ...(element instanceof HTMLButtonElement ? [element] : []),
                ...Array.from(element.querySelectorAll("button")),
            ];
            return buttons.some(
                (button) =>
                    button !== moderatorToggle &&
                    hasMenuButtonSignal(button) &&
                    !isPinnedNoticeElement(button) &&
                    !isChatInputElement(button)
            );
        }

        function onModeratorHeaderChange() {
            if (!moderatorBox?.isConnected || !isModeratorTriggerMounted()) onRequestSync();
        }

        function observeModeratorAnchor(host, rootEl) {
            if (moderatorMenuButtonConfirmed) {
                // 메뉴가 확정되면 채팅 목록을 제외하고 헤더와 그 조상의 교체만 지켜본다.
                moderatorAnchorObserver = new MutationObserver(onModeratorHeaderChange);
                moderatorAnchorObserver.observe(moderatorHeader, {
                    childList: true,
                    subtree: moderatorHeader !== host,
                });
                for (let node = moderatorHeader; node !== host && node.parentElement; node = node.parentElement) {
                    moderatorAnchorObserver.observe(node.parentElement, { childList: true });
                }
                return;
            }
            moderatorAnchorRoot = rootEl;
            moderatorAnchorObserver = new MutationObserver((mutations) => {
                if (moderatorPanelHost !== host || moderatorAnchorRoot !== rootEl) return;
                if (!moderatorBox?.isConnected || !moderatorToggle?.isConnected) {
                    onRequestSync();
                    return;
                }
                const anchorChanged = mutations.some((mutation) => {
                    const target = resolveMutationElement(mutation.target);
                    if (!(target instanceof Element)) return false;
                    if (target.closest(`[${MODERATOR_BOX_ATTR}], [${MODERATOR_TRIGGER_ATTR}], .bcct-blind-reveal`)) {
                        return false;
                    }
                    if (target === rootEl || rootEl.contains(target)) return false;
                    if (
                        moderatorMenuButton &&
                        (target === moderatorMenuButton || moderatorMenuButton.contains(target))
                    ) {
                        return true;
                    }
                    return [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)].some((node) =>
                        isPotentialModeratorAnchorNode(node, rootEl)
                    );
                });
                if (!anchorChanged) return;
                moderatorAnchorDirty = true;
                onRequestSync();
            });
            moderatorAnchorObserver.observe(host, { childList: true, subtree: true });
        }

        function isModeratorBoxMountedForRoot(rootEl) {
            if (
                !moderatorBox?.isConnected ||
                !moderatorList?.isConnected ||
                !moderatorCount?.isConnected ||
                !moderatorPanelHost?.isConnected ||
                moderatorBox.parentElement !== moderatorPanelHost ||
                moderatorBox.hasAttribute("data-bcct-popup") !== isChatPopup()
            ) {
                return false;
            }
            return (
                moderatorPanelHost === rootEl ||
                moderatorPanelHost.contains(rootEl) ||
                rootEl.contains(moderatorPanelHost)
            );
        }

        function isModeratorTriggerMounted() {
            if (
                !moderatorToggle?.isConnected ||
                !moderatorTriggerCount?.isConnected ||
                !moderatorHeader?.isConnected ||
                !moderatorPanelHost?.contains(moderatorHeader)
            ) {
                return false;
            }

            const popup = isChatPopup();
            if (moderatorToggle.hasAttribute("data-bcct-popup") !== popup) return false;
            if (popup || !moderatorMenuButton) {
                return (
                    moderatorToggle.parentElement === moderatorHeader &&
                    (!moderatorMenuButton || moderatorHeader.contains(moderatorMenuButton))
                );
            }
            const actionGroup = moderatorToggle.closest(`[${MODERATOR_ACTION_GROUP_ATTR}]`);
            return Boolean(
                actionGroup &&
                moderatorHeader.contains(actionGroup) &&
                moderatorMenuButton.parentElement === actionGroup &&
                moderatorToggle.nextElementSibling === moderatorMenuButton
            );
        }

        function ensureModeratorBox(rootEl) {
            if (!(rootEl instanceof Element)) {
                removeModeratorBox();
                return;
            }

            const keepPanel = isModeratorBoxMountedForRoot(rootEl);
            if (
                keepPanel &&
                isModeratorTriggerMounted() &&
                (moderatorMenuButtonConfirmed || (moderatorAnchorRoot === rootEl && !moderatorAnchorDirty))
            ) {
                // 수집 묶음이 끝나면 store가 최종 목록을 전달한다. 이전 목록을 먼저 그리지 않는다.
                return;
            }
            if (keepPanel) detachModeratorAnchor();
            else removeModeratorBox();

            const host = keepPanel ? moderatorPanelHost : findChatPanelRoot(rootEl);
            if (!keepPanel) {
                // 네이티브 패널의 복제본에는 리스너가 없는 이전 확장 UI가 남을 수 있다.
                removeModeratorTrigger(host.querySelector(`[${MODERATOR_TRIGGER_ATTR}]`));
                host.querySelector(`:scope > [${MODERATOR_BOX_ATTR}]`)?.remove();
                host.setAttribute(MODERATOR_PANEL_HOST_ATTR, "1");
            }
            const header = findChatHeader(rootEl);
            const menuButton = findMenuButton(header, rootEl);
            moderatorMenuButtonConfirmed = Boolean(menuButton && isMenuButton(menuButton));

            if (!moderatorToggle?.isConnected) {
                const trigger = document.createElement("button");
                trigger.type = "button";
                trigger.className = "bcct-moderator-trigger";
                trigger.setAttribute(MODERATOR_TRIGGER_ATTR, "1");
                trigger.appendChild(createModeratorIcon());

                const count = document.createElement("span");
                count.className = "bcct-moderator-trigger__count";
                count.dataset.empty = "1";
                trigger.appendChild(count);

                trigger.addEventListener("click", (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setModeratorPanelOpen(!moderatorPanelOpen);
                });

                moderatorToggle = trigger;
                moderatorTriggerCount = count;
            }

            const popup = isChatPopup();
            if (popup) moderatorToggle.setAttribute("data-bcct-popup", "1");
            const actionGroup = popup ? null : ensureModeratorActionGroup(menuButton, header);
            if (actionGroup && moderatorToggle.nextElementSibling !== menuButton) {
                actionGroup.insertBefore(moderatorToggle, menuButton);
            } else if (!moderatorToggle.isConnected) {
                header.appendChild(moderatorToggle);
            }

            moderatorPanelHost = host;
            moderatorHeader = header;
            moderatorMenuButton = menuButton;
            observeModeratorAnchor(host, rootEl);
            if (keepPanel) {
                renderModeratorList();
                return;
            }

            const box = document.createElement("section");
            box.className = "bcct-moderator-box";
            if (popup) box.setAttribute("data-bcct-popup", "1");
            box.setAttribute(MODERATOR_BOX_ATTR, "1");
            box.setAttribute("aria-label", MODERATOR_TITLE);
            box.dataset.open = "0";

            const headerRow = document.createElement("div");
            headerRow.className = "bcct-moderator-box__header";
            const title = document.createElement("span");
            title.className = "bcct-moderator-box__title";
            title.textContent = MODERATOR_TITLE;

            const count = document.createElement("span");
            count.className = "bcct-moderator-box__count";
            count.textContent = "0";

            const titleWrap = document.createElement("span");
            titleWrap.className = "bcct-moderator-box__heading";
            titleWrap.append(title, " ", count);

            const close = document.createElement("button");
            close.type = "button";
            close.className = "bcct-moderator-box__close";
            close.setAttribute("aria-label", `${MODERATOR_TITLE} 닫기`);
            close.innerHTML = CheeseSpanner.utils.panelCloseIcon;
            close.addEventListener("click", () => setModeratorPanelOpen(false));

            headerRow.append(titleWrap, close);

            const list = document.createElement("div");
            list.className = "bcct-moderator-box__list";
            list.addEventListener("scroll", scheduleModeratorReadCheck, { passive: true });

            moderatorUnreadDivider = document.createElement("div");
            moderatorUnreadDivider.className = "bcct-moderator-unread-divider";
            moderatorUnreadDivider.setAttribute("role", "separator");
            moderatorUnreadDivider.textContent = "새 메시지";
            moderatorUnreadDivider.setAttribute("aria-label", moderatorUnreadDivider.textContent);

            const authors = document.createElement("div");
            authors.className = "bcct-moderator-authors";
            authors.setAttribute("role", "group");
            authors.setAttribute("aria-label", "식별된 사용자별 채팅 보기");
            const summaryRow = document.createElement("div");
            summaryRow.className = "bcct-moderator-summary";
            const summary = document.createElement("span");
            summary.setAttribute("role", "status");
            const bottomButton = document.createElement("button");
            bottomButton.type = "button";
            bottomButton.className = "bcct-moderator-bottom";
            bottomButton.setAttribute("aria-label", "맨 아래로");
            bottomButton.title = "맨 아래로";
            const chevron = document.createElementNS("http://www.w3.org/2000/svg", "svg");
            chevron.setAttribute("viewBox", "0 0 24 24");
            chevron.setAttribute("fill", "none");
            chevron.setAttribute("stroke", "currentColor");
            chevron.setAttribute("stroke-width", "2");
            chevron.setAttribute("stroke-linecap", "round");
            chevron.setAttribute("stroke-linejoin", "round");
            chevron.setAttribute("aria-hidden", "true");
            const chevronPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
            chevronPath.setAttribute("d", "M6 9l6 6 6-6");
            chevron.appendChild(chevronPath);
            bottomButton.appendChild(chevron);
            bottomButton.hidden = true;
            bottomButton.addEventListener("click", scrollModeratorListToBottom);
            summaryRow.append(summary, bottomButton);

            box.append(headerRow, authors, summaryRow, list);
            host.appendChild(box);

            moderatorBox = box;
            applyModeratorBoxHeight();
            moderatorList = list;
            moderatorCount = count;
            moderatorAuthors = authors;
            moderatorSummary = summary;
            moderatorBottomButton = bottomButton;
            document.addEventListener("keydown", onModeratorDocumentKeydown, true);
            document.addEventListener("visibilitychange", scheduleModeratorReadCheck);
            document.addEventListener("cheese-spanner:keyword-settings-closed", scheduleModeratorReadCheck);
            document.addEventListener("scroll", onModeratorAncestorScroll, { capture: true, passive: true });
            window.addEventListener("resize", scheduleModeratorReadCheck);
            if (typeof ResizeObserver === "function") {
                moderatorResizeObserver = new ResizeObserver(scheduleModeratorReadCheck);
                moderatorResizeObserver.observe(list);
            }
            renderModeratorList({ startReading: moderatorPanelOpen });
        }

        function render(messages) {
            moderatorMessages = messages;
            renderModeratorList();
        }

        function applyModeratorBoxHeight() {
            if (!moderatorBox) return;
            // The default keeps the original stylesheet value; only a chosen height adds an inline variable.
            if (moderatorBoxHeight === DEFAULT_MODERATOR_BOX_HEIGHT)
                moderatorBox.style.removeProperty("--bcct-box-height");
            else moderatorBox.style.setProperty("--bcct-box-height", `${moderatorBoxHeight}px`);
        }

        function configure({ showTimestamp, boxHeight }) {
            showChatTimestamp = showTimestamp === true;
            moderatorBoxHeight =
                Number.isInteger(boxHeight) && boxHeight >= 240 && boxHeight <= 720
                    ? boxHeight
                    : DEFAULT_MODERATOR_BOX_HEIGHT;
            applyModeratorBoxHeight();
            renderModeratorList();
        }

        function reset() {
            moderatorAuthorFilter = "";
            render([]);
        }

        function isChatTimestampEnabled() {
            return showChatTimestamp;
        }

        return {
            mount: ensureModeratorBox,
            remove: removeModeratorBox,
            render,
            configure,
            reset,
            installStyles: () => {
                root.utils.ensureUiTheme?.();
                injectStyleOnce(STYLE_ID, STYLE_TEXT);
            },
            removeStyles: () => document.getElementById(STYLE_ID)?.remove(),
        };
    };
})();
