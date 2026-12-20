(() => {
    function createFollowingFoldersHeaderView({
        runtime,
        ORDER_ATTR,
        KEY_ATTR,
        SECTION_SLOTS,
        ICONS,
        setAttr,
        removeAttr,
        el,
        handleToggleClick,
        handleNameClick,
        handleNameDoubleClick,
        handleNameKeyDown,
        cancelRename,
        currentRenameInput,
        submitRename,
        handleFolderDragStart,
        handleMoreClick,
        isEnterSubmit,
    }) {
        const { MAX_NAME_LENGTH } = globalThis.CheeseSpannerFollowingFolders;

        function liveCount(folder) {
            return folder.channelIds.filter((channelId) => runtime.liveChannelIds.has(channelId)).length;
        }

        // 원본 목록이 덜 그려져 방송 상태를 확인하지 못한 폴더 채널 수예요. 끝까지 펼쳐도 없던 채널은 세지 않아요.
        function uncheckedCount(folder) {
            if (!runtime.partialChannelIds) return 0;
            return folder.channelIds.filter(
                (channelId) =>
                    !runtime.partialChannelIds.has(channelId) && !runtime.unreachableChannelIds.has(channelId)
            ).length;
        }

        function buildFolderHeader(header, folder) {
            const toggle = el("button", "bcff-toggle");
            toggle.type = "button";
            // 키보드는 이름 버튼(Enter·Space로 바로 접기)을 쓰므로 화살표는 탭 순서에서 뺀다.
            toggle.tabIndex = -1;
            toggle.innerHTML = ICONS.chevron;
            toggle.addEventListener("click", handleToggleClick);
            const nameArea = runtime.renaming?.folderId === folder.id ? buildRenameInput(folder) : buildNameButton();
            const spacer = el("span", "bcff-spacer");
            const live = el("span", "bcff-live");
            live.setAttribute("aria-hidden", "true");
            const more = el("button", "bcff-more");
            more.type = "button";
            more.innerHTML = ICONS.more;
            more.setAttribute("aria-haspopup", "menu");
            more.setAttribute("aria-expanded", "false");
            more.addEventListener("click", handleMoreClick);
            header.replaceChildren(toggle, ...nameArea, spacer, live, more);
        }

        function buildNameButton() {
            const name = el("button", "bcff-name");
            name.type = "button";
            name.draggable = true;
            name.addEventListener("click", handleNameClick);
            name.addEventListener("dblclick", handleNameDoubleClick);
            name.addEventListener("keydown", handleNameKeyDown);
            name.addEventListener("dragstart", handleFolderDragStart);
            return [name];
        }

        function markRenameFocusMove(event) {
            if (!runtime.renaming || !event.isTrusted) return;
            const input = currentRenameInput();
            if (!input || document.activeElement !== input) return;
            if (event.type === "keydown" ? event.target !== input || event.key !== "Tab" : event.target === input)
                return;
            const edit = runtime.renaming;
            edit.focusMove = event;
            setTimeout(() => {
                if (edit.focusMove === event) edit.focusMove = null;
            }, 0);
        }

        function buildRenameInput(folder) {
            const input = el("input", "bcff-rename");
            input.type = "text";
            input.autocomplete = "off";
            input.spellcheck = false;
            input.maxLength = MAX_NAME_LENGTH * 2;
            input.value = runtime.renaming.draft;
            input.setAttribute("aria-label", `‘${folder.name}’ 폴더 새 이름`);
            input.setAttribute(KEY_ATTR, `folder:${folder.id}:rename-input`);
            const hint = el("span", "bcff-rename-hint");
            hint.setAttribute("aria-live", "polite");
            input.addEventListener("input", (event) => {
                if (!event.isTrusted || !runtime.renaming || runtime.renaming.folderId !== folder.id) return;
                runtime.renaming.draft = input.value;
                runtime.renaming.error = "";
                syncRenameHint(input, hint);
            });
            input.addEventListener("keydown", (event) => {
                // 입력 중인 글자가 치지직 페이지 단축키로 전달되지 않게 한다.
                event.stopPropagation();
                if (!event.isTrusted) return;
                if (event.key === "Escape" && !event.isComposing) {
                    event.preventDefault();
                    cancelRename(true);
                    return;
                }
                if (!isEnterSubmit(event)) return;
                event.preventDefault();
                submitRename();
            });
            input.addEventListener("keyup", (event) => event.stopPropagation());
            input.addEventListener("blur", (event) => {
                if (!event.isTrusted || !runtime.renaming?.focusMove) return;
                runtime.renaming.focusMove = null;
                // 다시 그리느라 빠진 입력칸이나 저장을 기다리는 동안의 초점 이동은 무시한다.
                setTimeout(() => {
                    if (!input.isConnected || runtime.renaming?.folderId !== folder.id || runtime.renaming.pending)
                        return;
                    if (document.activeElement === input) return;
                    submitRename({ fromBlur: true });
                }, 0);
            });
            syncRenameHint(input, hint);
            return [input, hint];
        }

        function syncRenameHint(input, hint) {
            const error = runtime.renaming?.error || "";
            hint.textContent = error || "Enter 저장 · Esc 취소";
            if (error) {
                hint.setAttribute("data-error", "");
                input.setAttribute("aria-invalid", "true");
            } else {
                hint.removeAttribute("data-error");
                input.removeAttribute("aria-invalid");
            }
            input.readOnly = Boolean(runtime.renaming?.pending);
        }

        function updateHeader(header, folder, section) {
            setAttr(header, ORDER_ATTR, String(section * SECTION_SLOTS));
            if (!folder) return;
            const isRenaming = runtime.renaming?.folderId === folder.id;
            const name = header.querySelector(":scope > .bcff-name");
            const input = header.querySelector(":scope > .bcff-rename");
            if ((isRenaming && !input) || (!isRenaming && !name)) buildFolderHeader(header, folder);
            setAttr(header, "data-bcff-folder-id", folder.id);
            const toggle = header.querySelector(":scope > .bcff-toggle");
            const nameButton = header.querySelector(":scope > .bcff-name");
            const live = header.querySelector(":scope > .bcff-live");
            const more = header.querySelector(":scope > .bcff-more");
            setAttr(toggle, "aria-expanded", String(!folder.collapsed));
            setAttr(toggle, "aria-label", `${folder.name} 폴더 ${folder.collapsed ? "펼치기" : "접기"}`);
            setAttr(toggle, KEY_ATTR, `folder:${folder.id}:toggle`);
            if (nameButton) {
                if (nameButton.textContent !== folder.name) nameButton.textContent = folder.name;
                setAttr(nameButton, "data-bcff-count", String(folder.channelIds.length));
                setAttr(nameButton, "aria-expanded", String(!folder.collapsed));
                setAttr(
                    nameButton,
                    "aria-label",
                    `${folder.name} 폴더, 채널 ${folder.channelIds.length}개. 두 번 눌러 이름 변경`
                );
                setAttr(nameButton, "title", "클릭: 접기·펼치기 · 더블클릭: 이름 변경 · 끌어서 순서 변경");
                setAttr(nameButton, KEY_ATTR, `folder:${folder.id}:name`);
            }
            const lives = folder.collapsed ? liveCount(folder) : 0;
            // 확인한 방송 중 채널만 세요. 아직 목록에 없는 채널이 남았으면 실제로는 더 많을 수 있다고 표시해요.
            const unchecked = lives ? uncheckedCount(folder) : 0;
            live.hidden = lives === 0;
            setAttr(live, "data-bcff-live", unchecked ? `${lives}+` : String(lives));
            if (unchecked)
                setAttr(live, "title", `방송 중 ${lives}개 확인 · 목록 외 채널 ${unchecked}개는 방송 여부 미확인`);
            else removeAttr(live, "title");
            setAttr(more, "aria-label", `${folder.name} 폴더 메뉴`);
            setAttr(more, KEY_ATTR, `folder:${folder.id}:more`);
            setAttr(
                more,
                "aria-expanded",
                String(runtime.layer?.kind === "menu" && runtime.layer.folderId === folder.id)
            );
        }
        return { markRenameFocusMove, syncRenameHint, updateHeader };
    }
    CheeseSpanner.createFollowingFoldersHeaderView = createFollowingFoldersHeaderView;
})();
