(() => {
    function createFollowingFoldersPickerView({
        runtime,
        KEY_ATTR,
        ICONS,
        knownChannels,
        el,
        getRowInfo,
        getRowName,
        getRowImage,
        rememberChannel,
        getFolder,
        sendCommand,
        closeLayer,
        layerButton,
        focusLayerKey,
    }) {
        const { isValidChannelId } = globalThis.CheeseSpannerFollowingFolders;
        const { normSpace } = CheeseSpanner.utils;

        function collectChannels() {
            const channels = [];
            const seen = new Set();
            for (const child of runtime.currentList ? Array.from(runtime.currentList.children) : []) {
                const info = getRowInfo(child);
                if (!info || !isValidChannelId(info.channelId) || seen.has(info.channelId)) continue;
                seen.add(info.channelId);
                const name = getRowName(child, info);
                rememberChannel(info.channelId, name);
                channels.push({ channelId: info.channelId, name, isLive: info.isLive, image: getRowImage(child) });
            }
            return channels;
        }

        function renderPicker() {
            if (runtime.layer?.kind !== "picker") return;
            const folder = getFolder(runtime.layer.folderId);
            if (!folder) {
                closeLayer(false);
                return;
            }
            const focused = document.activeElement;
            const focusKey = runtime.layer.node.contains(focused) ? focused.getAttribute(KEY_ATTR) : "";
            runtime.layer.title.textContent = `‘${folder.name}’ 폴더 채널`;
            const term = normSpace(runtime.layer.filter || "").toLowerCase();
            const channels = collectChannels();
            const visible = new Set(channels.map((channel) => channel.channelId));
            // 이 폴더에 있지만 지금 목록에 없는 채널도 뺄 수 있게 이름만 보여 준다.
            for (const channelId of folder.channelIds) {
                if (visible.has(channelId)) continue;
                const known = knownChannels.get(channelId);
                channels.push({
                    channelId,
                    name: known?.name || `현재 목록에 없는 채널 (${channelId.slice(0, 8)})`,
                    // 지금 목록에 없으면 방송 여부를 모르므로 오프라인으로 단정하지 않아요.
                    isLive: null,
                    image: "",
                });
            }
            channels.sort(
                (left, right) =>
                    Number(right.isLive === true) - Number(left.isLive === true) ||
                    left.name.localeCompare(right.name, "ko")
            );
            const items = channels
                .filter((channel) => !term || channel.name.toLowerCase().includes(term))
                .map((channel) => buildPick(folder, channel));
            if (!items.length)
                items.push(el("li", "bcff-picker-empty", term ? "일치하는 채널 없음." : "목록에 채널 없음."));
            runtime.layer.list.replaceChildren(...items);
            if (focusKey && focusKey !== "picker-filter") focusLayerKey(focusKey);
        }

        function buildPick(folder, channel) {
            const item = el("li");
            const inFolder = folder.channelIds.includes(channel.channelId);
            const otherId = runtime.folderOfChannel.get(channel.channelId);
            const other = otherId && otherId !== folder.id ? getFolder(otherId) : null;
            const label = inFolder
                ? `${channel.name} 채널을 ‘${folder.name}’ 폴더에서 빼기`
                : `${channel.name} 채널을 ‘${folder.name}’ 폴더에 넣기`;
            const button = layerButton("bcff-pick", "", "", label, `pick:${folder.id}:${channel.channelId}`, () => {
                const latest = getFolder(folder.id);
                if (!latest) return;
                if (latest.channelIds.includes(channel.channelId))
                    sendCommand(
                        { type: "unassign", folderId: latest.id, channelId: channel.channelId },
                        { success: `${channel.name} 채널을 ‘${latest.name}’ 폴더에서 제외`, undoable: true }
                    );
                else
                    sendCommand(
                        { type: "assign", folderId: latest.id, channelId: channel.channelId },
                        { success: `${channel.name} 채널을 ‘${latest.name}’ 폴더에 추가`, undoable: true }
                    );
            });
            button.setAttribute("aria-pressed", String(inFolder));
            const liveState = channel.isLive === true ? "1" : channel.isLive === false ? "0" : "unknown";
            button.dataset.live = liveState;
            const avatar = el("span", "bcff-avatar");
            avatar.setAttribute("aria-hidden", "true");
            if (channel.image) {
                const image = el("img");
                image.alt = "";
                image.loading = "lazy";
                image.decoding = "async";
                image.referrerPolicy = "no-referrer";
                image.addEventListener("error", () => image.replaceWith(Array.from(channel.name)[0] || ""), {
                    once: true,
                });
                image.src = channel.image;
                avatar.append(image);
            } else avatar.textContent = Array.from(channel.name)[0] || "";
            const info = el("span", "bcff-pick-info");
            const detail = el(
                "span",
                "bcff-pick-detail",
                liveState === "1" ? "방송 중" : liveState === "0" ? "오프라인" : "방송 여부 미확인"
            );
            detail.dataset.live = liveState;
            if (other) detail.textContent += ` · ‘${other.name}’에 있음`;
            info.append(el("span", "bcff-pick-name", channel.name), detail);
            const check = el("span", "bcff-check");
            check.innerHTML = ICONS.check;
            button.append(avatar, info, check);
            item.append(button);
            return item;
        }
        return { renderPicker };
    }
    CheeseSpanner.createFollowingFoldersPickerView = createFollowingFoldersPickerView;
})();
