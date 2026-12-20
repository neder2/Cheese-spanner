(() => {
    function createFollowingFoldersMenuView({
        runtime,
        HEADER_ATTR,
        KEY_ATTR,
        DELETE_CONFIRM_MS,
        el,
        findRefreshButton,
        getFolder,
        sendCommand,
        startRename,
        createFolder,
        closeLayer,
        layerButton,
        focusLayerKey,
        moveFolder,
        openPicker,
    }) {
        const { MAX_FOLDERS } = globalThis.CheeseSpannerFollowingFolders;

        function renderMenu() {
            const folder = getFolder(runtime.layer.folderId);
            if (!folder) {
                closeLayer(false);
                return;
            }
            const focused = document.activeElement;
            const focusKey = runtime.layer.node.contains(focused) ? focused.getAttribute(KEY_ATTR) : "";
            const index = runtime.folderPosition.get(folder.id);
            const armed = runtime.layer.armedDelete;
            const separator = () => {
                const line = el("div", "bcff-separator");
                line.setAttribute("role", "separator");
                return line;
            };
            const rename = layerButton(
                "bcff-item",
                "pen",
                "이름 변경",
                `‘${folder.name}’ 폴더 이름 변경`,
                `folder:${folder.id}:rename`,
                () => startRename(folder.id),
                { role: "menuitem" }
            );
            rename.append(el("kbd", "", "F2"));
            const remove = layerButton(
                "bcff-item bcff-danger",
                "trash",
                armed ? "한 번 더 눌러 삭제" : "폴더 삭제",
                armed
                    ? `‘${folder.name}’ 폴더 삭제 확인(한 번 더 누르면 지정만 삭제, 팔로우 유지)`
                    : `‘${folder.name}’ 폴더 삭제`,
                `folder:${folder.id}:delete`,
                () => {
                    if (!runtime.layer.armedDelete) {
                        runtime.layer.armedDelete = true;
                        runtime.layer.armTimer = setTimeout(() => {
                            if (!runtime.layer) return;
                            runtime.layer.armTimer = 0;
                            runtime.layer.armedDelete = false;
                            renderMenu();
                        }, DELETE_CONFIRM_MS);
                        renderMenu();
                        focusLayerKey(`folder:${folder.id}:delete`);
                        return;
                    }
                    closeLayer(false);
                    const at = runtime.folderPosition.get(folder.id);
                    const neighbor = runtime.folderState.folders[at + 1] || runtime.folderState.folders[at - 1] || null;
                    sendCommand(
                        { type: "delete", folderId: folder.id },
                        { success: `‘${folder.name}’ 폴더 삭제(팔로우 유지)`, undoable: true }
                    );
                    // 지운 폴더의 머리 행은 사라지므로 초점은 옆 폴더 이름으로, 마지막 폴더였으면 팔로잉 새로고침으로 옮긴다.
                    const next = neighbor
                        ? runtime.currentList?.querySelector(
                              `[${HEADER_ATTR}][data-bcff-folder-id="${neighbor.id}"] > .bcff-name`
                          )
                        : findRefreshButton(runtime.currentSection);
                    next?.focus({ preventScroll: true });
                },
                { role: "menuitem" }
            );
            if (armed) remove.setAttribute("data-armed", "");
            runtime.layer.node.replaceChildren(
                rename,
                layerButton(
                    "bcff-item",
                    "list",
                    "채널 선택…",
                    `‘${folder.name}’ 폴더 채널 선택`,
                    `folder:${folder.id}:picker`,
                    () => openPicker(folder.id),
                    { role: "menuitem" }
                ),
                separator(),
                layerButton(
                    "bcff-item",
                    "up",
                    "위로 이동",
                    `‘${folder.name}’ 폴더를 위로 이동`,
                    `folder:${folder.id}:up`,
                    () => moveFolder(folder.id, -1),
                    { disabled: index === 0, role: "menuitem" }
                ),
                layerButton(
                    "bcff-item",
                    "down",
                    "아래로 이동",
                    `‘${folder.name}’ 폴더를 아래로 이동`,
                    `folder:${folder.id}:down`,
                    () => moveFolder(folder.id, 1),
                    { disabled: index === runtime.folderState.folders.length - 1, role: "menuitem" }
                ),
                separator(),
                layerButton(
                    "bcff-item",
                    "newFolder",
                    "새 폴더 만들기",
                    "새 폴더 만들기",
                    `folder:${folder.id}:new`,
                    () => {
                        closeLayer(false);
                        createFolder();
                    },
                    { disabled: runtime.folderState.folders.length >= MAX_FOLDERS, role: "menuitem" }
                ),
                remove
            );
            if (focusKey && !focusLayerKey(focusKey)) runtime.layer.node.focus({ preventScroll: true });
            return runtime.layer;
        }
        return { renderMenu };
    }
    CheeseSpanner.createFollowingFoldersMenuView = createFollowingFoldersMenuView;
})();
