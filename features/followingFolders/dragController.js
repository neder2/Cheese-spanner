(() => {
    function createFollowingFoldersDragController({
        runtime,
        DRAG_CARD_ID,
        CHANNEL_ATTR,
        DRAGGING_ATTR,
        DROP_ATTR,
        HINT_ATTR,
        SOURCE_ATTR,
        NEW_ZONE_ATTR,
        MAX_ORDER,
        REST_KEY,
        ICONS,
        dragState,
        headerOwners,
        setAttr,
        removeAttr,
        el,
        parseChannelHref,
        getRowInfo,
        getRowName,
        getRowImage,
        getFolder,
        getViewFolder,
        rebuildStates,
        sendCommand,
        isCompact,
        releaseNativeExpandHold,
        scheduleSync,
        directChildOf,
        folderOfHeaderControl,
        clearClickTimer,
        uniqueFolderName,
        createFolder,
        closeLayer,
        notify,
    }) {
        const { MAX_FOLDERS, createFolderId, isValidChannelId } = globalThis.CheeseSpannerFollowingFolders;

        // 폴더 순서 끌기에만 쓰는 확장 전용 형식이에요. 링크가 없어 사이드바 밖 대상은 받지 않아요.
        const FOLDER_DRAG_TYPE = "application/x-cheese-spanner-following-folder";

        const REST_DROP = "rest";
        const NEW_DROP = "new";

        // 끄는 채널을 접힌 폴더 위에 이만큼 들고 있으면 저장하지 않고 잠깐 펼쳐 보여 줘요.
        const SPRING_OPEN_MS = 500;
        // 2026-10-11 사용자 보고: 미리보기가 행을 옮기면 가만히 있는 커서 밑 대상이 바뀌어 앞뒤로 흔들렸고, 빠르게
        // 지나가기만 해도 폴더마다 미리보기가 번쩍였어요. 새 대상 위에 잠깐 머물러야 바꾸고, 바꾼 직후 행이 비켜나는
        // 동안과 커서가 거의 움직이지 않은 동안에는 다음 대상으로 넘어가지 않아요.
        const PREVIEW_DWELL_MS = 120;
        const PREVIEW_SETTLE_MS = 180;
        const PREVIEW_MOVE_PX = 8;

        let springTimer = 0;

        let dragCard = null;
        // 끄는 중 대상 전환의 머무름·안정 판단: { candidate, since, switchedAt, switchedY }
        let dragMotion = null;

        function clearDropMarks() {
            for (const node of dragState.dropNodes) {
                removeAttr(node, DROP_ATTR);
                removeAttr(node, HINT_ATTR);
            }
            dragState.dropNodes = [];
        }

        function markDrop(key) {
            clearDropMarks();
            if (!key || !runtime.currentList) return;
            const marks = [];
            if (key === NEW_DROP) {
                if (dragState.newZone) marks.push(dragState.newZone);
            } else {
                const folderId = key === REST_DROP ? REST_KEY : key.slice(2);
                for (const child of runtime.currentList.children) {
                    const owner = headerOwners.get(child);
                    if (owner) {
                        if (owner.key !== folderId) continue;
                        const folder = folderId ? getViewFolder(folderId) : null;
                        setAttr(child, HINT_ATTR, folder ? `${folder.name} 폴더로 이동` : "폴더에서 빼기");
                        marks.push(child);
                        continue;
                    }
                    const channelId = child.getAttribute(CHANNEL_ATTR);
                    if (channelId && (runtime.viewFolderOf.get(channelId) || REST_KEY) === folderId) marks.push(child);
                }
            }
            for (const node of marks) setAttr(node, DROP_ATTR, "1");
            dragState.dropNodes = marks;
        }

        function clearSpring() {
            if (springTimer) clearTimeout(springTimer);
            springTimer = 0;
        }

        function channelPreviewCommand(key) {
            if (!dragState.activeDrag || !key) return null;
            const { channelId } = dragState.activeDrag;
            if (key === NEW_DROP)
                return {
                    type: "createWith",
                    folderId: dragState.activeDrag.newFolder.folderId,
                    name: dragState.activeDrag.newFolder.name,
                    channelId,
                };
            if (key === REST_DROP) {
                const folderId = runtime.folderOfChannel.get(channelId);
                return folderId ? { type: "unassign", folderId, channelId } : null;
            }
            return { type: "assign", folderId: key.slice(2), channelId };
        }

        // 놓을 대상이 바뀌면 끄는 채널이 실제로 들어갈 자리를 미리 보여 준다(폴더 안 순서는 자동 정렬 그대로).
        // 접힌 폴더 위에 잠깐 머물면 저장하지 않고 펼쳐 보여 준다.
        function setDropKey(key) {
            if (dragState.dropKey === key) return;
            dragState.dropKey = key;
            clearSpring();
            const springTarget = key?.startsWith("f:") && getFolder(key.slice(2))?.collapsed ? key.slice(2) : "";
            if (dragState.springFolderId && dragState.springFolderId !== springTarget) dragState.springFolderId = "";
            if (springTarget && dragState.springFolderId !== springTarget) {
                springTimer = setTimeout(() => {
                    springTimer = 0;
                    if (dragState.dropKey !== key || !dragState.activeDrag) return;
                    dragState.springFolderId = springTarget;
                    rebuildStates({ animate: true });
                }, SPRING_OPEN_MS);
            }
            const command = channelPreviewCommand(key);
            dragState.preview = command ? { command } : null;
            rebuildStates({ animate: true });
            markDrop(key);
        }

        function setFolderPreview(key) {
            if (!dragState.folderDrag || dragState.dropKey === key) return;
            dragState.dropKey = key;
            let command = null;
            const folder = getFolder(dragState.folderDrag.folderId);
            if (key && folder) {
                // 놓은 폴더의 자리를 차지해요. 위로 끌면 그 폴더 앞, 아래로 끌면 그 폴더 뒤라서 바로 아래 폴더에 놓아도
                // 순서가 바뀌어요. 폴더 밖 채널에 놓으면 맨 끝이에요.
                const index =
                    key === REST_DROP
                        ? runtime.folderState.folders.length - 1
                        : (runtime.folderPosition.get(key.slice(2)) ?? -1);
                if (index >= 0 && index !== runtime.folderPosition.get(folder.id))
                    command = { type: "moveTo", folderId: folder.id, index };
            }
            dragState.folderDrag.command = command;
            dragState.preview = command ? { command } : null;
            rebuildStates({ animate: true });
        }

        function clearDrag({ redraw = true } = {}) {
            const hadPreview = Boolean(dragState.preview || dragState.springFolderId);
            if (dragState.activeDrag?.row) removeAttr(dragState.activeDrag.row, SOURCE_ATTR);
            if (dragState.activeDrag) unwatchDragSource(dragState.activeDrag.source);
            dragState.activeDrag = null;
            dragState.folderDrag = null;
            dragMotion = null;
            dragState.dropKey = null;
            dragState.preview = null;
            dragState.springFolderId = "";
            clearSpring();
            clearDropMarks();
            removeDragCard();
            removeNewZone();
            document.querySelectorAll(`[${DRAGGING_ATTR}]`).forEach((node) => node.removeAttribute(DRAGGING_ATTR));
            if (redraw && hadPreview) rebuildStates({ animate: true });
        }

        // 끄는 동안에만 목록 끝에 새 폴더 자리를 둔다. 사이드바 아래에 붙어 보여 긴 목록에서도 스크롤하지 않아도 된다.
        function syncNewZone() {
            const wanted =
                dragState.activeDrag &&
                runtime.currentList &&
                runtime.foldersActive &&
                runtime.featureOptions.followingFoldersEnabled &&
                runtime.stateStatus === "ready" &&
                !isCompact() &&
                runtime.folderState.folders.length < MAX_FOLDERS;
            if (!wanted) {
                removeNewZone();
                return;
            }
            if (!dragState.newZone) {
                const tag = runtime.currentList.matches("ul, ol") ? "li" : "div";
                dragState.newZone = document.createElement(tag);
                if (tag === "div" && runtime.currentList.getAttribute("role") === "list")
                    dragState.newZone.setAttribute("role", "listitem");
                dragState.newZone.setAttribute(NEW_ZONE_ATTR, "1");
                dragState.newZone.setAttribute("aria-hidden", "true");
                dragState.newZone.style.order = String(MAX_ORDER + 2);
                dragState.newZone.append(el("span", "", "+"), el("span", "", "새 폴더로"));
            }
            if (dragState.newZone.parentElement !== runtime.currentList || dragState.newZone.nextSibling)
                runtime.currentList.append(dragState.newZone);
        }

        function removeNewZone() {
            if (!dragState.newZone) return;
            dragState.dropNodes = dragState.dropNodes.filter((node) => node !== dragState.newZone);
            if (dragState.dropKey === NEW_DROP) dragState.dropKey = null;
            dragState.newZone.remove();
            dragState.newZone = null;
        }

        function removeDragCard() {
            dragCard?.remove();
            dragCard = null;
            document.getElementById(DRAG_CARD_ID)?.remove();
        }

        // 마우스를 따라오는 그림을 행 사진 대신 아바타·이름 카드로 바꾼다. 링크 데이터는 그대로다.
        function showDragCard(event, { title, detail, image = "", live = false, icon = "" }) {
            removeDragCard();
            if (typeof event.dataTransfer?.setDragImage !== "function" || !document.body) return;
            const card = el("div");
            card.id = DRAG_CARD_ID;
            const avatar = el("span", "bcff-drag-avatar");
            if (icon) avatar.innerHTML = ICONS.newFolder;
            else if (image) {
                const img = el("img");
                img.alt = "";
                img.decoding = "sync";
                img.referrerPolicy = "no-referrer";
                img.src = image;
                avatar.append(img);
            } else avatar.textContent = Array.from(title)[0] || "";
            const text = el("span", "bcff-drag-text");
            const sub = el("span", "bcff-drag-detail", detail);
            if (live) sub.dataset.live = "1";
            text.append(el("span", "bcff-drag-title", title), sub);
            card.append(avatar, text);
            document.body.append(card);
            dragCard = card;
            event.dataTransfer.setDragImage(card, 24, 24);
            // 브라우저가 그림을 찍은 뒤에는 필요 없으므로 바로 다음 작업에서 지운다.
            setTimeout(() => {
                if (dragCard === card) removeDragCard();
            }, 0);
        }

        function handleDragEnd() {
            clearDrag();
            // 끄는 동안 멈춘 자동 펼침을 이어 가요. 그사이 새로고침으로 잘린 목록은 행 변화가 없으면 다시 펼쳐지지 않아요.
            scheduleSync();
        }

        // 끄는 도중 목록 새로고침으로 원본이 문서에서 빠지면 dragend가 window까지 오지 않아요(Chrome은 아예 보내지
        // 않기도 해요). 분리된 원본에서도 받도록 원본에 직접 듣고, 오지 않으면 끌기가 끝난 뒤에만 생기는 포인터
        // 입력(끄는 동안에는 포인터 이벤트가 오지 않아요)과 놓기에서 원본이 빠진 끌기를 정리해요.
        function watchDragSource(source) {
            source.addEventListener("dragend", handleSourceDragEnd);
            window.addEventListener("pointermove", handleDetachedDragPointer, true);
            window.addEventListener("pointerdown", handleDetachedDragPointer, true);
        }

        function unwatchDragSource(source) {
            source?.removeEventListener("dragend", handleSourceDragEnd);
            window.removeEventListener("pointermove", handleDetachedDragPointer, true);
            window.removeEventListener("pointerdown", handleDetachedDragPointer, true);
        }

        function handleSourceDragEnd(event) {
            if (dragState.activeDrag && dragState.activeDrag.source === event.currentTarget) handleDragEnd();
        }

        function dragSourceDetached() {
            return Boolean(dragState.activeDrag && !dragState.activeDrag.source.isConnected);
        }

        function handleDetachedDragPointer() {
            if (dragSourceDetached()) handleDragEnd();
        }

        function handleDragStart(event) {
            clearDrag();
            if (
                !event.isTrusted ||
                event.defaultPrevented ||
                !runtime.foldersActive ||
                runtime.stateStatus !== "ready" ||
                !runtime.currentList
            )
                return;
            const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
            if (!(link instanceof HTMLAnchorElement) || !runtime.currentList.contains(link)) return;
            const href = link.getAttribute("href") || "";
            const meta = parseChannelHref(href);
            if (!meta || !isValidChannelId(meta.channelId)) return;
            const row = directChildOf(runtime.currentList, link);
            const info = row ? getRowInfo(row) : null;
            const name = row && info ? getRowName(row, info) : meta.channelId.slice(0, 8);
            // 링크 데이터와 effectAllowed는 바꾸지 않는다. 사이드바 밖에서는 기존 링크 드래그 그대로다.
            // 맨 아래 행을 끌기 시작하면 새 폴더 자리가 바로 커서 밑에 생겨요. 다른 곳을 지난 뒤에만 받아요.
            const source = event.target;
            dragState.activeDrag = {
                source,
                link,
                href,
                row,
                name,
                channelId: meta.channelId,
                zoneReady: false,
                newFolder: { folderId: createFolderId(), name: uniqueFolderName() },
            };
            watchDragSource(source);
            if (row) setAttr(row, SOURCE_ATTR, "1");
            setAttr(runtime.currentList, DRAGGING_ATTR, "1");
            const folderId = runtime.folderOfChannel.get(meta.channelId);
            showDragCard(event, {
                title: name,
                detail: [meta.isLive ? "방송 중" : "오프라인", folderId ? getFolder(folderId)?.name : ""]
                    .filter(Boolean)
                    .join(" · "),
                image: row ? getRowImage(row) : "",
                live: meta.isLive,
            });
            syncNewZone();
        }

        function handleFolderDragStart(event) {
            const folder = folderOfHeaderControl(event.currentTarget);
            if (
                !event.isTrusted ||
                !folder ||
                !runtime.presentationActive ||
                isCompact() ||
                runtime.renaming ||
                !event.dataTransfer
            ) {
                event.preventDefault();
                return;
            }
            clearClickTimer();
            closeLayer(false);
            event.dataTransfer.setData(FOLDER_DRAG_TYPE, folder.id);
            event.dataTransfer.effectAllowed = "move";
            dragState.activeDrag = null;
            dragState.folderDrag = { folderId: folder.id, command: null };
            setAttr(runtime.currentList, DRAGGING_ATTR, "1");
            showDragCard(event, { title: folder.name, detail: `채널 ${folder.channelIds.length}개`, icon: "folder" });
        }

        // 놓을 대상: 새 폴더 자리, 폴더 머리 행·그 폴더 채널(폴더로), 폴더 밖 머리 행·채널(빼기). 그 밖은 null이다.
        // 화면에 보이는 자리(미리보기 포함)를 기준으로 판단한다.
        function dropKeyFor(node) {
            if (!(node instanceof Node) || !runtime.currentList || isCompact()) return null;
            if (dragState.newZone?.contains(node)) return NEW_DROP;
            if (!runtime.currentList.contains(node) || !runtime.presentationActive) return null;
            const row = directChildOf(runtime.currentList, node);
            if (!row) return null;
            const owner = headerOwners.get(row);
            if (owner) return owner.key === REST_KEY ? REST_DROP : `f:${owner.key}`;
            const channelId = row.getAttribute(CHANNEL_ATTR);
            if (!channelId) return null;
            const folderId = runtime.viewFolderOf.get(channelId);
            return folderId ? `f:${folderId}` : REST_DROP;
        }

        function currentDropKeyOf(channelId) {
            const folderId = runtime.folderOfChannel.get(channelId);
            return folderId ? `f:${folderId}` : REST_DROP;
        }

        function pointerY(event) {
            return Number.isFinite(event.clientY) ? event.clientY : null;
        }

        function movedSinceSwitch(event) {
            const y = pointerY(event);
            return !dragMotion || dragMotion.switchedY === null || y === null
                ? true
                : Math.abs(y - dragMotion.switchedY) >= PREVIEW_MOVE_PX;
        }

        // 대상 후보가 충분히 머물렀고, 직전 전환 뒤 행이 자리 잡았으며 커서가 실제로 움직였을 때만 미리보기를 바꾼다.
        function readyToSwitch(candidate, event) {
            const now = performance.now();
            dragMotion ||= { candidate: undefined, since: now, switchedAt: -Infinity, switchedY: null };
            if (candidate !== dragMotion.candidate) {
                dragMotion.candidate = candidate;
                dragMotion.since = now;
            }
            if (now - dragMotion.switchedAt < PREVIEW_SETTLE_MS || !movedSinceSwitch(event)) return false;
            return now - dragMotion.since >= PREVIEW_DWELL_MS;
        }

        function noteSwitch(event) {
            dragMotion ||= { candidate: undefined, since: 0, switchedAt: -Infinity, switchedY: null };
            dragMotion.switchedAt = performance.now();
            dragMotion.switchedY = pointerY(event);
        }

        function isInsideList(node) {
            return (
                node instanceof Node &&
                Boolean(runtime.currentList?.contains(node) || dragState.newZone?.contains(node))
            );
        }

        // 2026-10-11 공개 CSS: 치지직 사이드바 행 사이에는 3px 틈(._item + ._item margin-top)이 있어요. 목록 안의 틈이나
        // 채널이 아닌 행 위는 어느 대상도 아니므로 지금 대상을 그대로 둬요. 같은 폴더 안에서 움직일 때 깜빡이지 않게 해요.
        function isListGap(node) {
            if (!runtime.currentList?.contains(node) || dragState.newZone?.contains(node)) return false;
            const row = directChildOf(runtime.currentList, node);
            return !row || (!headerOwners.has(row) && !getRowInfo(row));
        }

        // 끄는 채널의 놓을 대상 후보: 화면에 보이는 자리 기준이며, 미리보기로 옮겨진 자기 행 위에서는 지금 대상을 유지한다.
        function channelCandidate(event) {
            if (!dragState.activeDrag) return null;
            // 새 폴더 자리 밖을 한 번이라도 지나야 그 자리가 놓기를 받는다.
            if (!dragState.newZone?.contains(event.target)) dragState.activeDrag.zoneReady = true;
            if (dragState.dropKey && dragState.activeDrag.row?.contains(event.target)) return dragState.dropKey;
            if (isListGap(event.target)) return dragState.dropKey;
            let key = dropKeyFor(event.target);
            if (key === NEW_DROP && !dragState.activeDrag.zoneReady) key = null;
            return key === currentDropKeyOf(dragState.activeDrag.channelId) ? null : key;
        }

        function folderCandidate(event) {
            if (!dragState.folderDrag) return null;
            if (isListGap(event.target)) return dragState.dropKey;
            const key = dropKeyFor(event.target);
            if (!key || key === NEW_DROP) return null;
            // 미리보기로 옮겨진 자기 폴더 위에서는 지금 미리보기를 유지한다.
            if (key === `f:${dragState.folderDrag.folderId}`)
                return dragState.folderDrag.command ? dragState.dropKey : null;
            return key;
        }

        function handleDragOver(event) {
            if (!dragState.folderDrag && !dragState.activeDrag) return;
            if (!event.isTrusted) return;
            // 사이드바 목록을 벗어나면 바로 원래대로 둔다. 막지 않으므로 다른 대상이 링크를 받을 수 있다.
            if (!isInsideList(event.target)) {
                if (dragState.dropKey !== null || dragState.preview) {
                    if (dragState.folderDrag) setFolderPreview(null);
                    else setDropKey(null);
                    noteSwitch(event);
                }
                if (dragMotion) dragMotion.candidate = undefined;
                return;
            }
            const candidate = dragState.folderDrag ? folderCandidate(event) : channelCandidate(event);
            // 지금 대상으로 돌아오면 다른 후보의 머문 시간을 버린다. 남겨 두면 다음에 잠깐 스칠 때 오래 머문 것으로 보여요.
            if (candidate === dragState.dropKey && dragMotion) dragMotion.candidate = undefined;
            if (candidate !== dragState.dropKey && readyToSwitch(candidate, event)) {
                if (dragState.folderDrag) setFolderPreview(candidate);
                else setDropKey(candidate);
                noteSwitch(event);
            }
            // 미리보기가 따라오기 전에 놓아도 커서 밑 대상이 받도록 후보가 있으면 놓기를 허용한다.
            if (!candidate && !dragState.dropKey) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = dragState.folderDrag ? "move" : "link";
        }

        // 보이는 대상(미리보기)을 우선하고, 커서가 그 뒤 확실히 다른 대상으로 옮겨 갔을 때만 커서 밑 대상으로 놓는다.
        function resolveDropKey(candidate, event) {
            if (dragState.dropKey && (!candidate || candidate === dragState.dropKey || !movedSinceSwitch(event)))
                return dragState.dropKey;
            return candidate;
        }

        function handleDrop(event) {
            if (dragState.folderDrag) {
                handleFolderDrop(event);
                return;
            }
            const drag = dragState.activeDrag;
            if (!drag) return;
            // 원본이 빠진 끌기는 이 놓기 뒤 dragend가 오지 않을 수 있어 받지 않는 놓기에서도 정리해요.
            if (!isInsideList(event.target)) {
                if (dragSourceDetached()) handleDragEnd();
                return;
            }
            const key = resolveDropKey(channelCandidate(event), event);
            if (!key || (key === NEW_DROP && !drag.zoneReady)) {
                if (dragSourceDetached()) handleDragEnd();
                return;
            }
            if (!event.isTrusted) return;
            event.preventDefault();
            event.stopPropagation();
            const spring = dragState.springFolderId;
            if (key === currentDropKeyOf(drag.channelId)) {
                clearDrag();
                return;
            }
            // 끄는 동안 목록 새로고침으로 행이 재사용됐으면 현재 링크가 다른 채널일 수 있다.
            const current = drag.link.isConnected ? parseChannelHref(drag.link.getAttribute("href") || "") : null;
            if (!current || current.channelId !== drag.channelId || !runtime.currentList?.contains(drag.link)) {
                clearDrag();
                notify("끄는 동안 팔로잉 목록이 바뀌어 폴더 지정 취소.", "error");
                return;
            }
            // 미리보기를 그대로 확정하므로 놓는 순간 화면이 튀지 않는다. 저장은 뒤에서 이어진다.
            clearDrag({ redraw: false });
            const channelName = drag.name;
            if (key === NEW_DROP) {
                createFolder({ channelId: drag.channelId, name: channelName }, drag.newFolder);
                return;
            }
            if (key === REST_DROP) {
                const folderId = runtime.folderOfChannel.get(drag.channelId);
                const folder = folderId ? getFolder(folderId) : null;
                if (folder)
                    sendCommand(
                        { type: "unassign", folderId: folder.id, channelId: drag.channelId },
                        { success: `${channelName} 채널을 ‘${folder.name}’ 폴더에서 제외`, undoable: true }
                    );
                else rebuildStates({ animate: true });
                return;
            }
            const folder = getFolder(key.slice(2));
            if (!folder || folder.channelIds.includes(drag.channelId)) {
                rebuildStates({ animate: true });
                return;
            }
            // 잠깐 펼쳐 보여 준 접힌 폴더에 놓았으면 펼친 상태로 남긴다.
            if (spring === folder.id && folder.collapsed) {
                releaseNativeExpandHold(true);
                sendCommand({ type: "setCollapsed", folderId: folder.id, collapsed: false });
            }
            sendCommand(
                { type: "assign", folderId: folder.id, channelId: drag.channelId },
                { success: `${channelName} 채널을 ‘${folder.name}’ 폴더에 추가`, undoable: true }
            );
        }

        function handleFolderDrop(event) {
            const drag = dragState.folderDrag;
            if (!isInsideList(event.target)) return;
            const key = resolveDropKey(folderCandidate(event), event);
            if (!key) return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.isTrusted) {
                clearDrag();
                return;
            }
            if (key !== dragState.dropKey) setFolderPreview(key);
            const folder = getFolder(drag.folderId);
            const command = drag.command;
            clearDrag({ redraw: false });
            if (!folder || !command) {
                rebuildStates({ animate: true });
                return;
            }
            sendCommand(command, { success: `‘${folder.name}’ 폴더 순서 변경`, undoable: true });
        }
        return {
            markDrop,
            clearDrag,
            syncNewZone,
            removeNewZone,
            handleDragEnd,
            handleDragStart,
            handleFolderDragStart,
            handleDragOver,
            handleDrop,
        };
    }
    CheeseSpanner.createFollowingFoldersDragController = createFollowingFoldersDragController;
})();
