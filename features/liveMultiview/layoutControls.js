/** 화면 배치·드래그·리사이즈와 해당 포인터/키보드 리소스를 소유해요. */
(() => {
    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    const model = root.multiviewModel;
    const view = root.multiviewView;
    const { el, text } = view;
    function create({ state, players, persistSession, onOrder: syncPanelOrder, onSwap: swap, onLayerChange, onError }) {
        const { current, moveSlotAudio } = players;
        let host = null,
            native = null,
            overlay = null,
            routeId = null;
        let dragId = null,
            dragState = null,
            pointerDrag = null,
            suppressDragClick = false,
            resize = null;
        let viewportLayer = false,
            ownsPopover = false,
            modeObserver = null,
            dockBounds = null;
        const viewportBounds = () => ({ left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });
        const layoutBounds = () => (viewportLayer ? viewportBounds() : host?.getBoundingClientRect());
        const suspended = () =>
            Boolean(
                document.fullscreenElement ||
                native?.matches(".pip_mode, .miniplayer") ||
                host?.matches(".pip_mode, .miniplayer")
            );
        const freeActive = () => state.freeLayoutEnabled && viewportLayer && !suspended();
        function closeViewportLayer() {
            viewportLayer = false;
            if (!ownsPopover) return;
            ownsPopover = false;
            try {
                host?.hidePopover();
            } catch {
                // React may already have detached the host or the browser may have closed its top layer.
            }
            if (host?.getAttribute("popover") === "manual") host.removeAttribute("popover");
            host?.removeAttribute("data-bcmv-viewport");
            onLayerChange();
        }
        function syncViewportLayer() {
            if (!state.freeLayoutEnabled || suspended()) {
                closeViewportLayer();
                return false;
            }
            if (viewportLayer) return false;
            const bounds = host.getBoundingClientRect();
            if (!bounds.width || !bounds.height || !window.innerWidth || !window.innerHeight) return false;
            if (typeof host.togglePopover !== "function" || host.hasAttribute("popover")) {
                state.freeLayoutEnabled = false;
                onError("현재 브라우저·플레이어에서 자유 배치 사용 불가.");
                return false;
            }
            dockBounds = bounds;
            const previous = { windows: state.freeWindows, space: state.freeWindowSpace };
            const changed = rememberWindows(bounds);
            host.setAttribute("data-bcmv-viewport", "");
            host.setAttribute("popover", "manual");
            ownsPopover = true;
            try {
                if (!host.togglePopover(true)) throw new Error("Popover opening was cancelled");
                viewportLayer = true;
                onLayerChange();
                return changed;
            } catch {
                closeViewportLayer();
                state.freeLayoutEnabled = false;
                state.freeWindows = previous.windows;
                state.freeWindowSpace = previous.space;
                onError("자유 배치 열기 실패(현재 방송 유지).");
                return false;
            }
        }
        function onViewportChange() {
            if (!host || !state.freeLayoutEnabled) return;
            cancelGesture();
            positionCells();
        }
        function onModeChange() {
            if (!host || host.hasAttribute("data-bcmv-suspended") === suspended()) return;
            cancelGesture();
            positionCells();
        }
        function onLayerToggle(event) {
            if (
                event.target !== host ||
                event.newState !== "closed" ||
                !ownsPopover ||
                !viewportLayer ||
                !host.isConnected ||
                native?.parentElement !== host ||
                overlay?.parentElement !== host ||
                host.matches(":popover-open")
            )
                return;
            // A temporary display mode must keep the user's preference and saved window positions.
            const temporary = suspended();
            if (!temporary) state.freeLayoutEnabled = false;
            cancelGesture();
            positionCells();
            if (!temporary) {
                persistSession();
                onError("자유 배치 종료");
            }
        }
        function videoPosition(id) {
            return (
                (pointerDrag?.player.id === id && pointerDrag.position) ||
                state.channels.find((entry) => entry.id === id)?.position || [0.5, 0.5]
            );
        }
        function alignVideo(surface, id, position) {
            const value = position ? `${position[0] * 100}% ${position[1] * 100}%` : "";
            if (surface.style.getPropertyValue("--bcmv-video-position") === value) return;
            surface.style.setProperty("--bcmv-video-position", value);
            const video = players.get(id)?.video;
            if (video?.hasAttribute("data-bcz-zoomed")) root.playerZoom?.refreshAlignment?.(video);
        }
        function fittedVideoRect(id, rect, bounds = layoutBounds()) {
            const aspect = view.videoAspect(players.get(id)?.video);
            return model.fitWindow(rect, bounds, aspect, freeActive() ? undefined : videoPosition(id));
        }
        function positionCells(tree = dragState?.previewTree || state.dockTree) {
            if (!overlay || !host || !tree) return;
            const inactive = suspended();
            const modeChanged = host.hasAttribute("data-bcmv-suspended") !== inactive;
            const wasFloating = viewportLayer;
            host.toggleAttribute("data-bcmv-suspended", inactive);
            overlay.hidden = inactive && !overlay.contains(document.fullscreenElement);
            const migrated = syncViewportLayer();
            if (modeChanged && wasFloating === viewportLayer) onLayerChange();
            const free = freeActive();
            const layout = free ? model.freeLayout(state) : model.splitLayout(tree);
            const bounds = free && layoutBounds();
            host.toggleAttribute("data-bcmv-free", free);
            host.toggleAttribute("data-bcmv-motion", !inactive && !free && !resize && state.channels.length > 1);
            for (const cell of overlay.querySelectorAll(".bcmv-cell")) {
                const id = cell.dataset.bcmvChannel,
                    leaf = layout.cells.find((item) => item.id === id);
                if (!leaf) continue;
                const preview =
                    (pointerDrag?.player.id === id && pointerDrag.freeRect) ||
                    (resize?.free && resize.player.id === id && resize.preview);
                // In split mode the player owns the entire cell. Only the picture moves within its margins.
                const rect = free ? preview || fittedVideoRect(id, leaf.rect, bounds) : leaf.rect;
                const layer = 2 + layout.cells.indexOf(leaf) * 2;
                const name = cell.querySelector(".bcmv-name");
                const hint = free
                    ? "우클릭으로 음소거 전환 · 드래그로 자유 이동 · 모서리로 크기 조절"
                    : "우클릭으로 음소거 전환 · 드래그하여 위치 이동 · Alt + 드래그로 박스 안 이동";
                if (name && name.title !== hint) name.title = hint;
                cell.style.zIndex = free ? String(layer + Number(id === routeId)) : "";
                if (!inactive && (free || state.channels.length > 1)) {
                    cell.tabIndex = 0;
                    cell.setAttribute("aria-label", `${players.get(id)?.name || id.slice(0, 8)} 화면 · 방향키로 이동`);
                } else {
                    cell.removeAttribute("tabindex");
                    cell.removeAttribute("aria-label");
                }
                view.positionRect(cell, rect);
                if (id === routeId) {
                    const [x, y, w, h] = rect;
                    host.style.setProperty("--bcmv-main-left", x * 100 + "%");
                    host.style.setProperty("--bcmv-main-top", y * 100 + "%");
                    host.style.setProperty("--bcmv-main-width", w * 100 + "%");
                    host.style.setProperty("--bcmv-main-height", String(h));
                    if (free) host.style.setProperty("--bcmv-main-layer", String(layer));
                    else host.style.removeProperty("--bcmv-main-layer");
                }
                alignVideo(id === routeId ? host : cell, id, free ? null : videoPosition(id));
                if (!dragState) {
                    for (const corner of ["nw", "ne", "sw", "se"]) {
                        const existing = cell.querySelector(`[data-corner="${corner}"]`);
                        if (inactive || (!free && !cornerEdges(id, corner, tree).length)) {
                            existing?.remove();
                            continue;
                        }
                        if (existing) continue;
                        const grip = el("div", "bcmv-corner");
                        grip.dataset.corner = corner;
                        grip.tabIndex = 0;
                        grip.setAttribute("role", "button");
                        const label = { nw: "왼쪽 위", ne: "오른쪽 위", sw: "왼쪽 아래", se: "오른쪽 아래" }[corner];
                        grip.setAttribute("aria-label", `${label} 모서리 크기 조절`);
                        cell.append(grip);
                    }
                }
            }
            if (dragState) return;
            const grid = overlay.querySelector(".bcmv-grid");
            const handles = inactive ? [] : layout.handles;
            for (const handle of grid.querySelectorAll(".bcmv-separator"))
                if (!handles.some((item) => item.key === handle.dataset.path)) handle.remove();
            for (const item of handles) {
                let handle = grid.querySelector('[data-path="' + item.key + '"]');
                if (!handle) {
                    handle = el("div", "bcmv-separator");
                    handle.dataset.path = item.key;
                    if (item.key !== "bottom") handle.tabIndex = 0;
                    view.bindDividerControls(handle, item.key, getDivider, commitDivider);
                    grid.append(handle);
                }
                if (handle.dataset.axis !== item.axis) handle.dataset.axis = item.axis;
                view.drawDivider(handle, item);
            }
            if (!pointerDrag && !resize && tree === state.dockTree) syncPanelOrder(layout.cells);
            if (migrated) persistSession();
        }
        function rememberWindows(source = viewportLayer ? dockBounds : host?.getBoundingClientRect()) {
            if (!host || suspended() || !source?.width || !source.height || !window.innerWidth || !window.innerHeight)
                return false;
            const legacy = state.freeWindowSpace !== "viewport";
            const viewport = viewportBounds();
            const place = (id, rect) => model.toViewportWindow(fittedVideoRect(id, rect, source), source, viewport);
            const stored = model.normalizeWindows(state.freeWindows, state.channels);
            const saved = legacy ? stored.map(({ id, rect }) => ({ id, rect: place(id, rect) })) : stored;
            const windows = model.placeWindows(model.treeLayout(state.dockTree).cells, saved, place);
            const changed = legacy || !model.sameWindows(state.freeWindows, windows);
            if (changed) state.freeWindows = windows;
            state.freeWindowSpace = "viewport";
            return changed;
        }
        function setFreeMode(enabled) {
            cancelGesture();
            state.freeLayoutEnabled = enabled;
            positionCells();
            persistSession();
        }
        function incomingWindowRect(clientX, clientY) {
            const bounds = viewportBounds();
            if (
                !freeActive() ||
                !dockBounds?.width ||
                !dockBounds.height ||
                !bounds.width ||
                !bounds.height ||
                !Number.isFinite(clientX) ||
                !Number.isFinite(clientY) ||
                clientX < 0 ||
                clientY < 0 ||
                clientX >= bounds.width ||
                clientY >= bounds.height
            )
                return null;
            const { columns, rows } = model.autoSplits();
            const rect = fittedVideoRect(null, [0, 0, 1 - columns[1], rows[0]], dockBounds);
            const [, , width, height] = model.toViewportWindow(rect, dockBounds, bounds);
            return model.moveWindow(
                [clientX / bounds.width - width / 2, clientY / bounds.height - height / 2, width, height],
                0,
                0
            );
        }
        function setWindowRect(id, rect) {
            state.freeWindows = model
                .freeLayout(state)
                .cells.map((cell) => (cell.id === id ? { id, rect: [...rect] } : cell));
        }
        function raiseWindow(id) {
            if (!freeActive()) return;
            const cells = model.freeLayout(state).cells;
            const index = cells.findIndex((cell) => cell.id === id);
            if (index < 0 || index === cells.length - 1) return;
            cells.push(...cells.splice(index, 1));
            state.freeWindows = cells;
            positionCells();
            persistSession();
        }
        function onFocus(event) {
            if (!freeActive()) return;
            const id =
                event.target.closest(".bcmv-cell")?.dataset.bcmvChannel ||
                (native?.contains(event.target) ? routeId : null);
            if (id) raiseWindow(id);
        }
        function onVisibility() {
            if (document.hidden) cancelGesture();
        }
        function cornerEdges(id, corner, tree = state.dockTree) {
            const layout = model.treeLayout(tree),
                leaf = layout.cells.find((item) => item.id === id);
            if (!leaf) return [];
            const [x, y, w, h] = leaf.rect;
            return ["columns", "rows"]
                .map((axis) => {
                    const value =
                        axis === "columns" ? (corner.includes("e") ? x + w : x) : corner.includes("s") ? y + h : y;
                    const middle = axis === "columns" ? y + h / 2 : x + w / 2;
                    return layout.handles
                        .filter(
                            (handle) =>
                                handle.axis === axis &&
                                Math.abs(handle.position - value) < 1e-7 &&
                                middle >= handle.start &&
                                middle <= handle.start + handle.length
                        )
                        .sort((a, b) => b.key.length - a.key.length)[0];
                })
                .filter(Boolean);
        }
        function adjustSplit(handle, value, tree = state.dockTree) {
            state.dockTree = model.resizeSplit(tree, handle, value);
            state.customLayout = true;
            positionCells();
        }
        function getDivider(key) {
            if (!overlay || resize || pointerDrag || freeActive()) return null;
            return model.splitLayout(state.dockTree).handles.find((item) => item.key === key);
        }
        function commitDivider(handle, value) {
            adjustSplit(handle, value);
            persistSession();
        }
        function endDrag() {
            const active = Boolean(dragState || pointerDrag?.position || pointerDrag?.freeRect);
            if (active) suppressDragClick = true;
            const gesture = pointerDrag;
            pointerDrag = null;
            window.removeEventListener("pointermove", onPointerMove, true);
            window.removeEventListener("pointerup", onPointerUp, true);
            window.removeEventListener("pointercancel", onPointerCancel, true);
            window.removeEventListener("keydown", onDragKey, true);
            overlay?.removeEventListener("lostpointercapture", onPointerCancel);
            if (gesture && overlay?.hasPointerCapture?.(gesture.pointerId))
                overlay.releasePointerCapture(gesture.pointerId);
            dragId = null;
            dragState?.guide.remove();
            dragState = null;
            gesture?.guide?.remove();
            host?.removeAttribute("data-bcmv-positioning");
            overlay?.removeAttribute("data-dragging");
            window.removeEventListener("blur", endDrag);
            if (active) positionCells();
        }
        function onPointerDown(event) {
            if (
                !state.active ||
                !overlay ||
                suspended() ||
                event.defaultPrevented ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey
            )
                return;
            suppressDragClick = false;
            if (event.button === 0) onFocus(event);
            if (event.target.closest(".bcmv-corner")) {
                onCornerStart(event);
                return;
            }
            if (event.target.closest(".bcmv-separator")) {
                onResizeStart(event);
                return;
            }
            if (event.button !== 0 || event.isPrimary === false || resize) return;
            let origin = event.target.closest("video[data-bcmv-video], .bcmv-name");
            if (
                !origin &&
                native.contains(event.target) &&
                (event.target.closest(".pzp-pc__video, .webplayer-internal-video") ||
                    event.target === native ||
                    event.target.matches(".pzp-pc")) &&
                !event.target.closest(
                    'button, a, input, select, textarea, [role="button"], [role="slider"], [role="menu"]'
                )
            )
                origin = native;
            const player = origin && players.get(origin === native ? routeId : origin.dataset.channel);
            if (
                !player ||
                (player.main && !event.altKey && !freeActive() && state.channels.length < 2) ||
                !current(player)
            )
                return;
            endDrag();
            const bounds = layoutBounds(),
                leaf = (freeActive() ? model.freeLayout(state) : model.treeLayout(state.dockTree)).cells.find(
                    (item) => item.id === player.id
                );
            const entry = state.channels.find((item) => item.id === player.id);
            const fitted = (event.altKey || freeActive()) && leaf && fittedVideoRect(player.id, leaf.rect, bounds);
            if ((event.altKey || freeActive()) && (!fitted || !bounds.width || !bounds.height)) return;
            pointerDrag = {
                player,
                x: event.clientX,
                y: event.clientY,
                pointerId: event.pointerId,
                started: false,
                internal: event.altKey && !freeActive(),
                free: freeActive(),
                bounds,
                initialRect: fitted,
                initial: [...(entry.position || [0.5, 0.5])],
                space: fitted && [
                    (leaf.rect[2] - fitted[2]) * bounds.width,
                    (leaf.rect[3] - fitted[3]) * bounds.height,
                ],
                region: leaf?.rect,
                locks: [null, null],
            };
            if (event.altKey) {
                event.preventDefault();
                event.stopPropagation();
            }
            window.addEventListener("pointermove", onPointerMove, true);
            window.addEventListener("pointerup", onPointerUp, true);
            window.addEventListener("pointercancel", onPointerCancel, true);
            window.addEventListener("keydown", onDragKey, true);
            window.addEventListener("blur", endDrag);
        }
        function onDragKey(event) {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            endDrag();
        }
        function onHostClick(event) {
            if (!suppressDragClick || event.detail <= 0) return;
            suppressDragClick = false;
            event.preventDefault();
            event.stopPropagation();
        }
        function onNativeDragStart(event) {
            if (pointerDrag?.player.main) event.preventDefault();
        }
        function moveWithinBox(event) {
            const gesture = pointerDrag;
            const delta = [event.clientX - gesture.x, event.clientY - gesture.y];
            gesture.position = gesture.initial.map((coordinate, axis) => {
                const space = gesture.space[axis];
                if (space < 0.5) return coordinate;
                const raw = Math.max(0, Math.min(1, coordinate + delta[axis] / space));
                const locked = gesture.locks[axis];
                const snap =
                    locked !== null && Math.abs(raw - locked) * space <= 14
                        ? locked
                        : [0, 0.5, 1].find((value) => Math.abs(raw - value) * space <= 8);
                gesture.locks[axis] = snap ?? null;
                return snap ?? raw;
            });
            positionCells();
        }
        function beginDrag(player) {
            dragId = player.id;
            const grid = overlay.querySelector(".bcmv-grid"),
                guide = el("div", "bcmv-drop-preview");
            guide.hidden = true;
            guide.setAttribute("aria-hidden", "true");
            grid.append(guide);
            dragState = {
                source: dragId,
                rect: grid.getBoundingClientRect(),
                cells: model.treeLayout(state.dockTree).cells,
                tree: state.dockTree,
                target: null,
                guide,
            };
            overlay.setAttribute("data-dragging", "");
        }
        function dragTarget(event) {
            if (!dragState) return null;
            const { rect, cells } = dragState;
            const row = model.bottomRowDrop(
                dragState.tree,
                cells,
                dragId,
                rect,
                dragState.target?.side === "bottom-row",
                event.clientX,
                event.clientY
            );
            if (row) return { ...row, key: row.path + ":" + row.side };
            let leaf,
                side = "center";
            if (rect.width > 0 && rect.height > 0) {
                const target = model.splitDropAt(cells, rect, event.clientX, event.clientY);
                if (!target) return null;
                leaf = target.cell;
                side = target.side;
            } else {
                const id = event.target.closest?.("[data-bcmv-channel]")?.dataset.bcmvChannel;
                leaf = cells.find((item) => item.id === id);
            }
            if (!leaf || leaf.id === dragId) return null;
            if (dragId === routeId) {
                const move = model.moveMainTree(dragState.tree, routeId, leaf.id, leaf.path);
                return move ? { ...leaf, ...move, key: "main:" + move.path, mainMove: true } : null;
            }
            if (leaf.id === null) side = "fill";
            return { ...leaf, side, key: leaf.path + ":" + side };
        }
        function previewDrop(target) {
            if (!dragState || dragState.target?.key === target?.key) return;
            dragState.target = target;
            const { guide, source, tree } = dragState;
            if (!target) {
                guide.hidden = true;
                dragState.previewTree = null;
                positionCells(tree);
                return;
            }
            const main = target.id === routeId && target.side === "center";
            const next =
                target.tree ||
                (main ? tree : model.dockTree(tree, source, target.id, target.side, routeId, target.path));
            if (!model.validTree(next, state.channels)) {
                guide.hidden = true;
                return;
            }
            dragState.previewTree = next;
            positionCells(next);
            const allocated = main ? target.rect : model.treeLayout(next).cells.find((leaf) => leaf.id === source).rect;
            view.positionRect(guide, allocated);
            const labels = {
                left: "왼쪽에 배치",
                right: "오른쪽에 배치",
                top: "위에 배치",
                bottom: "아래에 배치",
                "bottom-row": "하단에 배치",
                fill: "빈 공간에 배치",
                center: "이 위치로 이동",
            };
            text(guide, main ? "메인으로 전환" : target.mainMove ? `메인 ${labels[target.side]}` : labels[target.side]);
            guide.hidden = false;
        }
        function onPointerMove(event) {
            const gesture = pointerDrag;
            if (!gesture || gesture.pointerId !== event.pointerId) return;
            if (!current(gesture.player)) {
                endDrag();
                return;
            }
            if (!gesture.started) {
                if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5) return;
                gesture.started = true;
                if (gesture.free) host.setAttribute("data-bcmv-positioning", "");
                else if (gesture.internal) {
                    gesture.guide = el("div", "bcmv-position-guide", "박스 안 이동 · 우클릭 취소");
                    view.positionRect(gesture.guide, gesture.region);
                    overlay.append(gesture.guide);
                    host.setAttribute("data-bcmv-positioning", "");
                } else beginDrag(gesture.player);
                overlay.addEventListener("lostpointercapture", onPointerCancel);
                if (typeof overlay.setPointerCapture === "function") overlay.setPointerCapture(event.pointerId);
            }
            event.preventDefault();
            event.stopPropagation();
            if (gesture.free) {
                gesture.freeRect = model.moveWindow(
                    gesture.initialRect,
                    (event.clientX - gesture.x) / gesture.bounds.width,
                    (event.clientY - gesture.y) / gesture.bounds.height
                );
                positionCells();
            } else if (gesture.internal) moveWithinBox(event);
            else previewDrop(dragTarget(event));
        }
        function onPointerCancel(event) {
            if (pointerDrag?.pointerId === event.pointerId) endDrag();
        }
        function onPointerUp(event) {
            if (!pointerDrag || pointerDrag.pointerId !== event.pointerId) return;
            if (pointerDrag.free) {
                const gesture = pointerDrag;
                const commit = gesture.started && current(gesture.player);
                if (commit) {
                    onPointerMove(event);
                    setWindowRect(gesture.player.id, gesture.freeRect);
                }
                endDrag();
                if (commit) persistSession();
                return;
            }
            if (pointerDrag.internal) {
                const gesture = pointerDrag;
                if (gesture.started && current(gesture.player)) {
                    moveWithinBox(event);
                    const entry = state.channels.find((item) => item.id === gesture.player.id);
                    if (entry) entry.position = [...gesture.position];
                }
                event.preventDefault();
                event.stopPropagation();
                endDrag();
                suppressDragClick = true;
                if (gesture.started && current(gesture.player)) persistSession();
                return;
            }
            const target = dragTarget(event);
            const started = pointerDrag.started;
            if (started) {
                event.preventDefault();
                event.stopPropagation();
                suppressDragClick = true;
            }
            const source = dragId;
            const next =
                started && target
                    ? target.tree ||
                      model.dockTree(state.dockTree, source, target.id, target.side, routeId, target.path)
                    : null;
            endDrag();
            if (started && target) {
                if (target.id === routeId && target.side === "center") swap(source, target.id);
                else commitDock(next, source, target.id, target.mainMove ? "group" : target.side);
            }
        }
        function commitDock(next, source, target, side) {
            if (!next || !model.validTree(next, state.channels)) return;
            moveSlotAudio(state.dockTree, next, source, target, side);
            state.dockTree = next;
            state.customLayout = true;
            positionCells();
            persistSession();
        }
        function moveByKey(id, direction) {
            const tree = state.dockTree;
            const target = model.nearestCell(model.treeLayout(tree).cells, id, direction);
            if (!target) return;
            // Moving a focused cell should never navigate away from the current broadcast.
            if (id === routeId || target.id === routeId) {
                const other = id === routeId ? target.id : id;
                const move = model.moveMainTree(tree, routeId, other, target.path);
                commitDock(move?.tree, routeId, other, "group");
            } else {
                const side = target.id === null ? "fill" : "center";
                commitDock(model.dockTree(tree, id, target.id, side, routeId, target.path), id, target.id, side);
            }
        }
        function onResizeStart(event) {
            const handle = event.target.closest(".bcmv-separator");
            if (!handle || event.button !== 0 || event.isPrimary === false || dragId) return;
            event.preventDefault();
            cancelResize();
            const item = getDivider(handle.dataset.path);
            if (!item) return;
            if (item.key === "bottom") {
                // The grip disappears mid-drag. Keep the existing gesture cancellation on the stable overlay.
                overlay.tabIndex = -1;
                overlay.focus({ preventScroll: true });
            } else handle.focus({ preventScroll: true });
            const guide = el("div", "bcmv-snap-guide");
            guide.dataset.axis = handle.dataset.axis;
            guide.hidden = true;
            overlay.querySelector(".bcmv-grid").append(guide);
            resize = {
                handle: item,
                divider: handle,
                bounds: overlay.querySelector(".bcmv-grid").getBoundingClientRect(),
                startX: event.clientX,
                startY: event.clientY,
                tree: state.dockTree,
                custom: state.customLayout,
                pointerId: event.pointerId,
                locked: null,
                guide,
            };
            window.addEventListener("pointermove", onResizeMove);
            window.addEventListener("pointerup", endResize);
            window.addEventListener("pointercancel", cancelResize);
            window.addEventListener("blur", cancelResize);
        }
        function onCornerStart(event) {
            if (event.button !== 0 || event.isPrimary === false || dragId) return;
            const corner = event.target.closest(".bcmv-corner"),
                id = corner.closest(".bcmv-cell").dataset.bcmvChannel;
            if (freeActive()) {
                const player = players.get(id),
                    bounds = layoutBounds();
                if (!player || !current(player) || !bounds.width || !bounds.height) return;
                cancelResize();
                event.preventDefault();
                event.stopPropagation();
                corner.focus({ preventScroll: true });
                corner.setAttribute("data-dragging", "");
                resize = {
                    free: true,
                    grip: corner,
                    player,
                    corner: corner.dataset.corner,
                    leaf: fittedVideoRect(
                        id,
                        model.freeLayout(state).cells.find((cell) => cell.id === id).rect,
                        bounds
                    ),
                    rect: bounds,
                    startX: event.clientX,
                    startY: event.clientY,
                    pointerId: event.pointerId,
                    capture: overlay,
                };
                overlay.addEventListener("lostpointercapture", cancelResize);
                if (typeof overlay.setPointerCapture === "function") overlay.setPointerCapture(event.pointerId);
                window.addEventListener("pointermove", onResizeMove);
                window.addEventListener("pointerup", endResize);
                window.addEventListener("pointercancel", cancelResize);
                window.addEventListener("blur", cancelResize);
                return;
            }
            const edges = cornerEdges(id, corner.dataset.corner);
            if (!edges.length) return;
            event.preventDefault();
            cancelResize();
            const grid = overlay.querySelector(".bcmv-grid"),
                guide = el("div", "bcmv-snap-guide");
            guide.hidden = true;
            guide.dataset.axis = edges[0].axis;
            grid.append(guide);
            const leaf = model.treeLayout(state.dockTree).cells.find((item) => item.id === id);
            corner.setAttribute("data-dragging", "");
            resize = {
                grip: corner,
                corner: corner.dataset.corner,
                edges,
                leaf: leaf.rect,
                startX: event.clientX,
                startY: event.clientY,
                rect: grid.getBoundingClientRect(),
                tree: state.dockTree,
                custom: state.customLayout,
                pointerId: event.pointerId,
                locked: null,
                guide,
            };
            window.addEventListener("pointermove", onResizeMove);
            window.addEventListener("pointerup", endResize);
            window.addEventListener("pointercancel", cancelResize);
            window.addEventListener("blur", cancelResize);
            overlay.tabIndex = -1;
            overlay.focus({ preventScroll: true });
        }
        function drawSnapGuide(handle, result) {
            const { guide } = resize;
            guide.hidden = result.locked === null || result.value === 1;
            if (guide.hidden) return;
            const vertical = handle.axis === "columns";
            const [x, y, w, h] = handle.region;
            guide.dataset.axis = handle.axis;
            Object.assign(guide.style, {
                left: (vertical ? x + w * result.value : x) * 100 + "%",
                top: (vertical ? y : y + h * result.value) * 100 + "%",
                width: vertical ? "" : w * 100 + "%",
                height: vertical ? h * 100 + "%" : "",
            });
        }
        function onCornerMove(event) {
            const { leaf, rect, corner, tree, edges, startX, startY } = resize;
            const dx = ((event.clientX - startX) / rect.width) * (corner.includes("e") ? 1 : -1),
                dy = ((event.clientY - startY) / rect.height) * (corner.includes("s") ? 1 : -1);
            const delta = Math.abs(dx / leaf[2]) > Math.abs(dy / leaf[3]) ? dx / leaf[2] : dy / leaf[3];
            const scale = Math.max(0.1, 1 + delta);
            let next = tree;
            resize.guide.hidden = true;
            for (const old of edges) {
                const current = model.treeLayout(next).handles.find((item) => item.key === old.key);
                if (!current) continue;
                const vertical = old.axis === "columns",
                    span = vertical ? leaf[2] : leaf[3],
                    sign = vertical ? (corner.includes("e") ? 1 : -1) : corner.includes("s") ? 1 : -1;
                const position = old.position + span * (scale - 1) * sign;
                const raw = (position - current.region[vertical ? 0 : 1]) / current.region[vertical ? 2 : 3];
                const result = model.snapRatio(
                    current,
                    raw,
                    (vertical ? rect.width : rect.height) * current.region[vertical ? 2 : 3],
                    null,
                    old.value
                );
                next = model.resizeSplit(next, current, result.value);
                if (result.locked !== null) drawSnapGuide(current, result);
            }
            state.dockTree = next;
            state.customLayout = true;
            positionCells();
        }
        function onResizeMove(event) {
            if (!resize || event.pointerId !== resize.pointerId) return;
            if (resize.free) {
                if (!current(resize.player)) {
                    cancelResize();
                    return;
                }
                event.preventDefault();
                resize.preview = model.resizeWindow(
                    resize.leaf,
                    resize.corner,
                    (event.clientX - resize.startX) / resize.rect.width,
                    (event.clientY - resize.startY) / resize.rect.height,
                    resize.rect
                );
                positionCells();
                return;
            }
            if (resize.corner) {
                onCornerMove(event);
                return;
            }
            const { handle, divider, bounds, startX, startY, locked } = resize;
            const result = model.dragSplitRatio(handle, bounds, event.clientX - startX, event.clientY - startY, locked);
            resize.locked = result.locked;
            drawSnapGuide(handle, result);
            adjustSplit(handle, result.value, resize.tree);
            // Folding a row can reuse its divider for the perpendicular split.
            divider.toggleAttribute("data-dragging", divider.dataset.axis === handle.axis);
        }
        function cancelResize(event) {
            if (
                resize &&
                ["pointercancel", "lostpointercapture"].includes(event?.type) &&
                event.pointerId !== resize.pointerId
            )
                return;
            if (resize) {
                if (resize.free) resize.preview = null;
                else {
                    state.dockTree = resize.tree;
                    state.customLayout = resize.custom;
                }
            }
            endResize(false);
        }
        function endResize(commit = true) {
            if (resize && typeof commit === "object" && commit.pointerId !== resize.pointerId) return;
            if (
                resize &&
                typeof commit === "object" &&
                (resize.free
                    ? resize.preview
                    : resize.tree !== state.dockTree ||
                      resize.startX !== commit.clientX ||
                      resize.startY !== commit.clientY)
            )
                onResizeMove(commit);
            if (resize?.free && commit !== false && resize.preview && current(resize.player))
                setWindowRect(resize.player.id, resize.preview);
            const changed = resize && commit !== false;
            if (changed) persistSession();
            const gesture = resize;
            resize?.guide?.remove();
            resize?.divider?.removeAttribute("data-dragging");
            resize?.grip?.removeAttribute("data-dragging");
            resize = null;
            gesture?.capture?.removeEventListener("lostpointercapture", cancelResize);
            if (gesture?.capture?.hasPointerCapture?.(gesture.pointerId))
                gesture.capture.releasePointerCapture(gesture.pointerId);
            if (gesture) positionCells();
            if (changed) syncPanelOrder();
            window.removeEventListener("pointermove", onResizeMove);
            window.removeEventListener("pointerup", endResize);
            window.removeEventListener("pointercancel", cancelResize);
            window.removeEventListener("blur", cancelResize);
        }
        function onKey(event) {
            if (event.key === "Escape" && pointerDrag) {
                event.preventDefault();
                endDrag();
                return;
            }
            if (event.key === "Escape" && resize) {
                event.preventDefault();
                cancelResize();
                return;
            }
            const corner = event.target.closest(".bcmv-corner");
            const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
                event.key
            ];
            if (!direction || event.altKey || event.ctrlKey || event.metaKey || suspended() || pointerDrag || resize)
                return;
            if (!corner && !event.target.matches(".bcmv-cell[tabindex]")) return;
            event.preventDefault();
            event.stopPropagation();
            const id = event.target.closest(".bcmv-cell").dataset.bcmvChannel;
            if (freeActive()) {
                const rect = fittedVideoRect(id, model.freeLayout(state).cells.find((cell) => cell.id === id).rect);
                const [dx, dy] = direction.map((value) => value * (event.shiftKey ? 0.05 : 0.01));
                setWindowRect(
                    id,
                    corner
                        ? model.resizeWindow(rect, corner.dataset.corner, dx, dy, layoutBounds())
                        : model.moveWindow(rect, dx, dy)
                );
                positionCells();
                persistSession();
                return;
            }
            if (corner) {
                const axis = event.key === "ArrowLeft" || event.key === "ArrowRight" ? "columns" : "rows";
                const handle = cornerEdges(id, corner.dataset.corner).find((item) => item.axis === axis);
                if (handle)
                    commitDivider(handle, handle.value + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -0.01 : 0.01));
            } else moveByKey(id, direction);
        }

        function release() {
            cancelResize();
            endDrag();
            window.removeEventListener("resize", onViewportChange);
            document.removeEventListener("fullscreenchange", onModeChange);
            modeObserver?.disconnect();
            modeObserver = null;
            host?.removeEventListener("toggle", onLayerToggle);
            closeViewportLayer();
            host?.removeEventListener("pointerdown", onPointerDown, true);
            host?.removeEventListener("click", onHostClick, true);
            host?.removeEventListener("dragstart", onNativeDragStart, true);
            host?.removeEventListener("focusin", onFocus);
            document.removeEventListener("visibilitychange", onVisibility);
            host?.removeAttribute("data-bcmv-free");
            host?.removeAttribute("data-bcmv-suspended");
            host?.removeAttribute("data-bcmv-motion");
            host?.style.removeProperty("--bcmv-main-layer");
            if (host) alignVideo(host, routeId, null);
            overlay?.removeEventListener("keydown", onKey);
            host = native = overlay = null;
            dockBounds = null;
        }
        function mount(nextHost, nextNative, nextOverlay, mainId) {
            release();
            host = nextHost;
            native = nextNative;
            overlay = nextOverlay;
            routeId = mainId;
            host.addEventListener("pointerdown", onPointerDown, true);
            host.addEventListener("click", onHostClick, true);
            host.addEventListener("dragstart", onNativeDragStart, true);
            host.addEventListener("focusin", onFocus);
            document.addEventListener("visibilitychange", onVisibility);
            window.addEventListener("resize", onViewportChange);
            document.addEventListener("fullscreenchange", onModeChange);
            host.addEventListener("toggle", onLayerToggle);
            modeObserver = new MutationObserver(onModeChange);
            for (const node of [host, native])
                modeObserver.observe(node, { attributes: true, attributeFilter: ["class"] });
            overlay.addEventListener("keydown", onKey);
        }
        function cancelPointer() {
            if (!pointerDrag) return false;
            endDrag();
            return true;
        }
        function cancelGesture() {
            if (cancelPointer()) return true;
            if (!resize) return false;
            cancelResize();
            return true;
        }
        function onHostResize() {
            if (!state.active || viewportLayer) return;
            cancelResize();
            endDrag();
            positionCells();
        }
        return {
            mount,
            release,
            position: positionCells,
            onHostResize,
            cancelDrag: endDrag,
            cancelResize,
            cancelPointer,
            cancelGesture,
            setFreeMode,
            incomingWindowRect,
            rememberWindows,
            get viewportActive() {
                return viewportLayer;
            },
            get busy() {
                return Boolean(pointerDrag || resize);
            },
        };
    }
    root.multiviewLayoutControls = { create };
})();
