/** 멀티뷰의 입력·탭 구성·채널별 영구 딜레이와 탐색 범위 계산. */
(() => {
    const root = (globalThis.CheeseSpanner = globalThis.CheeseSpanner || {});
    const CHANNEL = /^[a-f0-9]{32}$/;
    const MAX_VIEWS = 6;
    const DELAY_PREFIX = globalThis.CheeseSpannerLegacyIdentifiers.local.multiviewDelayPrefix;
    const SESSION_KEY = globalThis.CheeseSpannerLegacyIdentifiers.siteSession.multiview;
    const DEFAULT_SPLITS = [1 / 3, 2 / 3];
    function channelFromUrl(value) {
        try {
            const url = new URL(value);
            const match = url.pathname.match(/^\/live\/([a-f0-9]{32})\/?$/);
            return url.protocol === "https:" &&
                url.hostname === "chzzk.naver.com" &&
                !url.port &&
                !url.username &&
                !url.password &&
                match
                ? match[1]
                : null;
        } catch {
            return null;
        }
    }
    function validDelay(value) {
        return (
            typeof value === "number" &&
            Number.isFinite(value) &&
            value >= 0 &&
            Number.isSafeInteger(Math.round(value * 10))
        );
    }
    function splits(value) {
        return Array.isArray(value) &&
            value.length === 2 &&
            value.every(Number.isFinite) &&
            value[0] >= 0.15 &&
            value[1] - value[0] >= 0.15 &&
            value[1] <= 0.85
            ? [...value]
            : [...DEFAULT_SPLITS];
    }
    function session(value) {
        const channels = [];
        if (value?.version === 1 && Array.isArray(value.channels)) {
            for (const entry of value.channels) {
                if (!CHANNEL.test(entry?.id) || channels.some((item) => item.id === entry.id)) continue;
                channels.push({
                    id: entry.id,
                    volume: Number.isFinite(entry.volume) ? Math.min(1, Math.max(0, entry.volume)) : 0.3,
                    muted: entry.muted !== false,
                    position: [0, 1].map((axis) => {
                        const coordinate = entry.position?.[axis];
                        return Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1 ? coordinate : 0.5;
                    }),
                });
                if (channels.length === MAX_VIEWS) break;
            }
        }
        const hasDockTree = value?.layoutVersion === 3 && validTree(value.dockTree, channels);
        return {
            version: 1,
            layoutVersion: 3,
            active: value?.version === 1 && value.active === true,
            freeLayoutEnabled: value?.version === 1 && value.freeLayoutEnabled === true,
            freeWindowSpace: value?.freeWindowSpace === "viewport" ? "viewport" : "player",
            freeWindows: normalizeWindows(value?.freeWindows, channels),
            channels,
            columns: value?.layoutVersion === 2 ? splits(value.columns) : autoSplits(channels.length).columns,
            rows: value?.layoutVersion === 2 ? splits(value.rows) : autoSplits(channels.length).rows,
            dockTree: hasDockTree
                ? value.dockTree
                : defaultTree(
                      channels,
                      value?.layoutVersion === 2 ? splits(value.columns) : DEFAULT_SPLITS,
                      value?.layoutVersion === 2 ? splits(value.rows) : DEFAULT_SPLITS
                  ),
            customLayout:
                channels.length > 1 &&
                (value?.layoutVersion === 3 ? hasDockTree && value.customLayout === true : value?.layoutVersion === 2),
        };
    }
    const branch = (axis, ratio, a, b) => ({ axis, ratio, a, b });
    function normalizeWindows(value, channels) {
        const windows = [];
        if (!Array.isArray(value)) return windows;
        for (const item of value.slice(0, MAX_VIEWS)) {
            const rect = item?.rect;
            if (
                !channels.some((entry) => entry.id === item?.id) ||
                windows.some((entry) => entry.id === item.id) ||
                !Array.isArray(rect) ||
                rect.length !== 4 ||
                !rect.every(Number.isFinite)
            )
                continue;
            const [x, y, w, h] = rect;
            if (x < 0 || y < 0 || w <= 0 || h <= 0 || w > 1 || h > 1 || x + w > 1 + 1e-8 || y + h > 1 + 1e-8) continue;
            windows.push({ id: item.id, rect: [Math.min(x, 1 - w), Math.min(y, 1 - h), w, h] });
        }
        return windows;
    }
    function freeLayout(state) {
        const cells = normalizeWindows(state.freeWindows, state.channels);
        for (const leaf of treeLayout(state.dockTree).cells) {
            if (leaf.id && !cells.some((cell) => cell.id === leaf.id))
                cells.push({ id: leaf.id, rect: [...leaf.rect] });
        }
        return { cells, handles: [] };
    }
    function sameWindows(a, b) {
        return (
            a.length === b.length &&
            a.every(
                (cell, index) =>
                    cell.id === b[index].id && cell.rect.every((value, axis) => value === b[index].rect[axis])
            )
        );
    }
    function layout(state) {
        return state.freeLayoutEnabled ? freeLayout(state) : treeLayout(state.dockTree);
    }
    function moveWindow(rect, dx, dy) {
        const [x, y, w, h] = rect;
        return [Math.max(0, Math.min(1 - w, x + dx)), Math.max(0, Math.min(1 - h, y + dy)), w, h];
    }
    function fitWindow(rect, bounds, aspect, position = [0.5, 0.5]) {
        if (!bounds?.width || !bounds.height) return rect;
        const [x, y, w, h] = rect;
        const width = Math.min(w, (h * bounds.height * aspect) / bounds.width);
        const height = Math.min(h, (w * bounds.width) / aspect / bounds.height);
        if (w - width <= Number.EPSILON && h - height <= Number.EPSILON) return rect;
        return [x + (w - width) * position[0], y + (h - height) * position[1], width, height];
    }
    // Keep existing windows, their stacking order and any intentional overlaps. Only new windows need a slot.
    function placeWindows(tiled, saved, place) {
        const windows = [...saved];
        const stored = new Set(saved.map((cell) => cell.id));
        const spare = tiled.filter((cell) => !cell.id || stored.has(cell.id));
        const available = ([x, y, w, h]) =>
            !windows.some(
                ({ rect: [left, top, width, height] }) =>
                    Math.min(x + w, left + width) - Math.max(x, left) > 1e-6 &&
                    Math.min(y + h, top + height) - Math.max(y, top) > 1e-6
            );
        for (const cell of tiled) {
            const { id } = cell;
            if (!id || stored.has(id)) continue;
            let rect = place(id, cell.rect);
            if (!available(rect)) {
                const slot = spare.map((item) => place(id, item.rect)).find(available);
                // If the original grid is full, a same-size window can still fit beside it.
                rect = slot || findViewportGap(rect, windows, available) || rect;
            }
            windows.push({ id, rect });
        }
        return windows;
    }
    function findViewportGap([, , width, height], windows, available) {
        const edges = (axis) => [0, ...windows.map(({ rect }) => rect[axis] + rect[axis + 2])];
        const lefts = edges(0);
        for (const top of edges(1)) {
            if (top + height > 1) continue;
            for (const left of lefts) {
                if (left + width > 1) continue;
                const candidate = [left, top, width, height];
                if (available(candidate)) return candidate;
            }
        }
        return null;
    }
    function toViewportWindow(rect, source, viewport) {
        const [x, y, w, h] = rect;
        const scale = Math.min(1, viewport.width / (w * source.width), viewport.height / (h * source.height));
        const width = (w * source.width * scale) / viewport.width;
        const height = (h * source.height * scale) / viewport.height;
        return moveWindow(
            [
                (source.left + x * source.width) / viewport.width,
                (source.top + y * source.height) / viewport.height,
                width,
                height,
            ],
            0,
            0
        );
    }
    function resizeWindow(rect, corner, dx, dy, bounds) {
        if (!bounds?.width || !bounds.height) return [...rect];
        const [x, y, w, h] = rect;
        const east = corner.includes("e"),
            south = corner.includes("s");
        const horizontal = (dx * (east ? 1 : -1)) / w;
        const vertical = (dy * (south ? 1 : -1)) / h;
        const scale = 1 + (Math.abs(horizontal) >= Math.abs(vertical) ? horizontal : vertical);
        const maximum = Math.min((east ? 1 - x : x + w) / w, (south ? 1 - y : y + h) / h);
        const minimum = Math.min(maximum, Math.max(120 / bounds.width / w, 68 / bounds.height / h));
        const size = Math.max(minimum, Math.min(maximum, scale));
        const width = w * size,
            height = h * size;
        return [east ? x : Math.max(0, x + w - width), south ? y : Math.max(0, y + h - height), width, height];
    }
    function bottomRow([x1, x2], left = null, middle = null, right = null) {
        return branch("columns", x2, branch("columns", x1 / x2, left, middle), right);
    }
    function withBottomRow(upper, ratio = DEFAULT_SPLITS[1]) {
        return branch("rows", ratio, upper, bottomRow(DEFAULT_SPLITS));
    }
    function canOpenBottomRow(tree, cells) {
        return (
            (tree?.axis === "columns" || (tree?.axis === "rows" && tree.bottomRowFolded === true)) &&
            cells.every((cell) => cell.id)
        );
    }
    function defaultTree(channels, columns = DEFAULT_SPLITS, rows = DEFAULT_SPLITS) {
        const ids = channels.map((entry) => entry.id);
        if (ids.length < 2) return ids[0] || null;
        const [, x2] = columns,
            [y1, y2] = rows;
        const right = branch("rows", y1 / y2, ids[1], ids[2] || null);
        const bottom = bottomRow(columns, ids[3], ids[4], ids[5]);
        return branch("rows", y2, branch("columns", x2, ids[0], right), bottom);
    }
    function validTree(tree, channels) {
        const ids = new Set();
        let count = 0,
            blanks = 0;
        function visit(node, depth) {
            if (++count > 31 || depth > 10) return false;
            if (node === null) return ++blanks <= 5;
            if (typeof node === "string") {
                if (!CHANNEL.test(node) || ids.has(node)) return false;
                ids.add(node);
                return true;
            }
            return (
                node &&
                ["columns", "rows"].includes(node.axis) &&
                Number.isFinite(node.ratio) &&
                node.ratio >= 0.05 &&
                node.ratio <= 0.95 &&
                visit(node.a, depth + 1) &&
                visit(node.b, depth + 1)
            );
        }
        return Boolean(visit(tree, 0) && ids.size === channels.length && channels.every((entry) => ids.has(entry.id)));
    }
    function treeLayout(tree) {
        const cells = [],
            handles = [];
        const units = (n, axis) =>
            n && typeof n === "object"
                ? n.axis === axis
                    ? units(n.a, axis) + units(n.b, axis)
                    : Math.max(units(n.a, axis), units(n.b, axis))
                : 1;
        function visit(node, rect, path) {
            if (!node || typeof node === "string") {
                cells.push({ id: node, rect, path });
                return;
            }
            const [x, y, w, h] = rect,
                vertical = node.axis === "columns",
                r = node.ratio;
            const span = vertical ? w : h,
                a = units(node.a, node.axis),
                b = units(node.b, node.axis),
                min = Math.min(0.06, span / (a + b));
            handles.push({
                key: path,
                axis: node.axis,
                collapseBelow: !vertical && hasVideo(node.a) && !hasVideo(node.b),
                value: r,
                region: rect,
                position: vertical ? x + w * r : y + h * r,
                start: vertical ? y : x,
                length: vertical ? h : w,
                lower: Math.max(0.05, (a * min) / span),
                upper: Math.min(0.95, 1 - (b * min) / span),
            });
            visit(node.a, vertical ? [x, y, w * r, h] : [x, y, w, h * r], path + "a");
            visit(node.b, vertical ? [x + w * r, y, w * (1 - r), h] : [x, y + h * r, w, h * (1 - r)], path + "b");
        }
        visit(tree, [0, 0, 1, 1], "r");
        return { cells, handles };
    }
    function splitLayout(tree) {
        const layout = treeLayout(tree);
        if (canOpenBottomRow(tree, layout.cells)) {
            const [divider] = treeLayout(withBottomRow(tree)).handles;
            layout.handles.push({ ...divider, key: "bottom", value: 1, position: 1 });
        }
        return layout;
    }
    function splitDropAt(cells, bounds, x, y) {
        const px = (x - bounds.left) / bounds.width;
        const py = (y - bounds.top) / bounds.height;
        const cell = cells.find(
            ({ rect: [left, top, width, height] }) => px >= left && px < left + width && py >= top && py < top + height
        );
        if (!cell) return null;
        const [left, top, width, height] = cell.rect;
        const rx = (px - left) / width;
        const ry = (py - top) / height;
        const edges = [
            ["left", rx],
            ["right", 1 - rx],
            ["top", ry],
            ["bottom", 1 - ry],
        ];
        const [edge, distance] = edges.reduce((near, next) => (next[1] < near[1] ? next : near));
        return { cell, side: cell.id && distance < 0.25 ? edge : "center" };
    }
    function nearestCell(cells, id, direction) {
        const origin = cells.find((cell) => cell.id === id);
        if (!origin) return null;
        const center = ([x, y, w, h]) => [x + w / 2, y + h / 2];
        const [x, y] = center(origin.rect);
        let nearest = null;
        let distance = Infinity;
        for (const cell of cells) {
            const [cx, cy] = center(cell.rect);
            const delta = Math.hypot(cx - x, cy - y);
            if ((cx - x) * direction[0] + (cy - y) * direction[1] <= 0.0001 || delta >= distance) continue;
            nearest = cell;
            distance = delta;
        }
        return nearest;
    }
    function orderedCells(cells, mainId) {
        // Round shared row boundaries before comparing horizontal positions.
        return cells
            .filter((cell) => cell.id)
            .sort(
                (a, b) =>
                    Number(b.id === mainId) - Number(a.id === mainId) ||
                    Math.round(a.rect[1] * 1e6) - Math.round(b.rect[1] * 1e6) ||
                    a.rect[0] - b.rect[0]
            );
    }
    function mapTree(tree, fn) {
        return tree && typeof tree === "object"
            ? { ...tree, a: mapTree(tree.a, fn), b: mapTree(tree.b, fn) }
            : fn(tree);
    }
    function removeTree(tree, id) {
        if (!tree || typeof tree === "string") return tree === id ? undefined : tree;
        const a = removeTree(tree.a, id),
            b = removeTree(tree.b, id);
        if (a === undefined) return b;
        if (b === undefined) return a;
        return { ...tree, a, b };
    }
    function resizeTree(tree, path, ratio) {
        if (path === "r") return tree && typeof tree === "object" ? { ...tree, ratio } : tree;
        const side = path[1];
        return tree && typeof tree === "object" && (side === "a" || side === "b")
            ? { ...tree, [side]: resizeTree(tree[side], "r" + path.slice(2), ratio) }
            : tree;
    }
    function hasVideo(tree) {
        return typeof tree === "string" || Boolean(tree && (hasVideo(tree.a) || hasVideo(tree.b)));
    }
    function resizeSplit(tree, handle, value) {
        const ratio = Math.min(handle.upper, Math.max(handle.lower, value));
        if (handle.key === "bottom") return value >= 1 ? tree : withBottomRow(tree, ratio);
        if (handle.collapseBelow && value >= 1) {
            let group = tree;
            for (const side of handle.key.slice(1)) group = group[side];
            // Promote the occupied layout. No hidden videos or zero-height cells enter the saved tree.
            const upper = removeTree(group.a, null);
            // A full-width row above the fold can itself contain stacked videos.
            if (handle.key === "r" && upper?.axis === "rows") return { ...upper, bottomRowFolded: true };
            return replaceTree(tree, handle.key, upper);
        }
        return resizeTree(tree, handle.key, ratio);
    }
    function bottomRowDrop(tree, cells, source, bounds, rowOpen, x, y) {
        if (!canOpenBottomRow(tree, cells) || !bounds.width || !bounds.height) return null;
        const px = (x - bounds.left) / bounds.width;
        const bottom = bounds.top + bounds.height;
        const margin = Math.min(24, bounds.height * 0.08);
        // Enter at the bottom edge, then let the pointer move anywhere in the three exposed slots.
        const top = rowOpen ? bounds.top + bounds.height * DEFAULT_SPLITS[1] : bottom - margin;
        if (px < 0 || px > 1 || y < top || y > bottom + margin) return null;
        const [left, middle] = DEFAULT_SPLITS;
        const path = px < left ? "rbaa" : px < middle ? "rbab" : "rbb";
        const upper = mapTree(tree, (id) => (id === source ? null : id));
        const expanded = withBottomRow(upper);
        return { id: null, side: "bottom-row", path, tree: replaceTree(expanded, path, source) };
    }
    function replaceTree(tree, path, replacement) {
        if (path === "r") return replacement;
        const side = path[1];
        return tree && typeof tree === "object"
            ? { ...tree, [side]: replaceTree(tree[side], "r" + path.slice(2), replacement) }
            : tree;
    }
    function compactTree(tree) {
        if (!tree || typeof tree === "string") return tree;
        const a = compactTree(tree.a),
            b = compactTree(tree.b);
        return a === undefined ? b : b === undefined ? a : { ...tree, a, b };
    }
    function dockTree(tree, source, target, side, mainId, targetPath) {
        if (source === target) return tree;
        const leaves = treeLayout(tree).cells;
        if (!leaves.some((leaf) => leaf.id === source) || !leaves.some((leaf) => leaf.id === target)) return tree;
        if (side === "center") {
            const ids = leaves.map((leaf) => leaf.id).filter((id) => id && id !== mainId);
            const from = ids.indexOf(source),
                to = ids.indexOf(target);
            if (from < 0 || to < 0) return tree;
            const ordered = [...ids];
            ordered.splice(to, 0, ordered.splice(from, 1)[0]);
            return mapTree(tree, (id) => (ids.includes(id) ? ordered[ids.indexOf(id)] : id));
        }
        if (target === null) {
            const from = leaves.find((leaf) => leaf.id === source);
            return compactTree(replaceTree(replaceTree(tree, from.path, undefined), targetPath, source));
        }
        if (!["left", "right", "top", "bottom"].includes(side)) return tree;
        const axis = side === "left" || side === "right" ? "columns" : "rows";
        const before = side === "left" || side === "top";
        return mapTree(removeTree(tree, source), (id) =>
            id === target ? branch(axis, 0.5, before ? source : target, before ? target : source) : id
        );
    }
    function moveMainTree(tree, mainId, targetId, targetPath) {
        const leaves = treeLayout(tree).cells,
            main = leaves.find((leaf) => leaf.id === mainId),
            target = leaves.find((leaf) => leaf.id === targetId && (targetId !== null || leaf.path === targetPath));
        if (!main || !target || main === target) return null;
        let length = 1;
        while (main.path[length] === target.path[length]) length++;
        const path = main.path.slice(0, length);
        let node = tree;
        for (const side of path.slice(1)) node = node[side];
        // Translate whole sibling regions; their internal splits and dimensions stay intact.
        const moved = { ...node, ratio: 1 - node.ratio, a: node.b, b: node.a };
        const after = main.path[length] === "a";
        const side = node.axis === "rows" ? (after ? "bottom" : "top") : after ? "right" : "left";
        return { tree: replaceTree(tree, path, moved), path, side };
    }
    function addTree(tree, id, mainId) {
        if (!tree) return id;
        const leaves = treeLayout(tree).cells;
        const empty = leaves.find((leaf) => leaf.id === null);
        if (empty) return replaceTree(tree, empty.path, id);
        const candidates = leaves.filter((leaf) => leaf.id !== mainId);
        const target = (candidates.length ? candidates : leaves).reduce((a, b) =>
            a.rect[2] * a.rect[3] >= b.rect[2] * b.rect[3] ? a : b
        );
        return mapTree(tree, (item) =>
            item === target.id ? branch(target.rect[2] > target.rect[3] ? "columns" : "rows", 0.5, item, id) : item
        );
    }
    function equalizeTree(tree, id, mainId, viewportRatio = 16 / 9) {
        const layout = treeLayout(tree),
            selected = layout.cells.find((cell) => cell.id === id),
            main = layout.cells.find((cell) => cell.id === mainId);
        if (!selected || !main || id === mainId) return null;
        // Find the largest shared secondary region without changing a main boundary.
        let path = "r";
        while (main.path.startsWith(path)) path = selected.path.slice(0, path.length + 1);
        const cells = layout.cells.filter((cell) => cell.id && cell.path.startsWith(path));
        if (cells.length < 2) return null;
        const region = layout.handles.find((handle) => handle.key === path).region;
        const ratio = Number.isFinite(viewportRatio) && viewportRatio > 0 ? viewportRatio : 16 / 9;
        const axis = (region[2] * ratio) / region[3] > 16 / 9 ? "columns" : "rows";
        cells.sort((a, b) => (Math.abs(a.rect[1] - b.rect[1]) > 1e-7 ? a.rect[1] - b.rect[1] : a.rect[0] - b.rect[0]));
        const ids = cells.map((cell) => cell.id);
        const divide = (items) =>
            items.length === 1 ? items[0] : branch(axis, 1 / items.length, items[0], divide(items.slice(1)));
        return { tree: replaceTree(tree, path, divide(ids)), ids, axis };
    }
    function equalizeAuxiliaries(tree, mainId, viewportRatio) {
        const ids = [];
        for (const cell of treeLayout(tree).cells) {
            if (!cell.id || cell.id === mainId || ids.includes(cell.id)) continue;
            const arranged = equalizeTree(tree, cell.id, mainId, viewportRatio);
            if (!arranged) continue;
            tree = arranged.tree;
            ids.push(...arranged.ids);
        }
        return ids.length ? { tree, ids } : null;
    }
    function dragSplitRatio(handle, bounds, dx, dy, locked) {
        const vertical = handle.axis === "columns";
        const span = vertical ? bounds.width * handle.region[2] : bounds.height * handle.region[3];
        const raw = handle.value + (vertical ? dx : dy) / span;
        return snapRatio(handle, raw, span, locked, handle.value);
    }
    function snapRatio(handle, raw, pixels, locked, origin) {
        const value = Math.min(handle.upper, Math.max(handle.lower, raw));
        if (!(pixels > 0) || !Number.isFinite(value)) return { value: handle.value, locked: null };
        if (handle.key === "bottom" && raw >= 1 - 8 / pixels) return { value: 1, locked: null };
        if (handle.collapseBelow && raw >= 1 - Math.min(0.02, 8 / pixels)) return { value: 1, locked: 1 };
        if (locked !== null && locked !== 1 && Math.abs(value - locked) * pixels <= 14)
            return { value: locked, locked };
        const points = [handle.lower, handle.upper, origin, 1 / 3, 0.5, 2 / 3].filter(
            (n) => n >= handle.lower && n <= handle.upper
        );
        const nearest = points.reduce((a, b) => (Math.abs(a - value) <= Math.abs(b - value) ? a : b));
        return Math.abs(value - nearest) * pixels <= 8 ? { value: nearest, locked: nearest } : { value, locked: null };
    }
    function autoSplits() {
        return { columns: [...DEFAULT_SPLITS], rows: [...DEFAULT_SPLITS] };
    }
    function readSession(storage) {
        try {
            return session(JSON.parse(storage.getItem(SESSION_KEY)));
        } catch {
            return session(null);
        }
    }
    function readDelay(record) {
        return (record?.version === 1 || (record?.version === 2 && record.basis === "live-edge-clock")) &&
            validDelay(record.delaySeconds)
            ? record.delaySeconds
            : 0;
    }
    function delayBasis(record) {
        return record?.version === 1 && validDelay(record.delaySeconds) ? "legacy" : "live-edge-clock";
    }
    // Keep the playlist's age in the same time coordinate as its edge. Do not use a
    // previously cached Hls.latency value: its timeupdate listener may run after ours.
    function hlsTiming(video, details) {
        if (
            !details?.live ||
            !Number.isFinite(details.edge) ||
            !Number.isFinite(details.age) ||
            details.age < 0 ||
            !Number.isFinite(details.advancedDateTime) ||
            details.advancedDateTime <= 0 ||
            !Number.isFinite(details.targetduration) ||
            details.targetduration <= 0 ||
            details.age > details.targetduration * 3
        )
            return null;
        const edge = details.edge + details.age;
        const latency = edge - video.currentTime;
        return validDelay(latency) ? { edge, latency } : null;
    }
    // The native player does not expose its Hls instance. Learn the cadence from
    // advancing seekable boundaries, then advance that boundary on a monotonic clock.
    // No estimate is published until a second advancing observation is available.
    function nativeTiming(video, clock, now) {
        const available = ranges(video);
        const edge = available[available.length - 1]?.end;
        return root.utils.liveTiming.nativeTiming(
            { edge, currentTime: video.currentTime, source: video.currentSrc },
            clock,
            now
        );
    }
    // Per-channel keys avoid lost updates when different tabs adjust different channels.
    function delayKey(id) {
        if (!CHANNEL.test(id)) throw new Error("잘못된 채널 ID");
        return DELAY_PREFIX + id;
    }
    function ranges(video) {
        const result = [];
        try {
            for (let i = 0; i < video.seekable.length; i += 1) {
                const start = video.seekable.start(i),
                    end = video.seekable.end(i);
                if (Number.isFinite(start) && Number.isFinite(end) && end > start) result.push({ start, end });
            }
        } catch {
            return [];
        }
        return result;
    }
    function seekTarget(video, delay, livePosition, estimatedEdge) {
        if (!validDelay(delay)) return { state: "unsupported" };
        if (video.error || video.ended || (video.readyState > 0 && Number.isFinite(video.duration))) {
            return { state: "unsupported" };
        }
        const available = ranges(video);
        if (!video.readyState || !available.length) return { state: "waiting" };
        const edge = Number.isFinite(estimatedEdge) ? estimatedEdge : available[available.length - 1].end;
        // Zero means the playable live position, not the not-yet-decodable end timestamp.
        const target = delay === 0 && Number.isFinite(livePosition) ? livePosition : edge - Math.max(0.1, delay);
        if (!available.some(({ start, end }) => target >= start && target < end)) return { state: "range", edge };
        return { state: "ready", target, edge };
    }
    function source(content, normalizeUrl) {
        if (content?.status !== "OPEN") throw new Error("방송 종료 또는 시청 불가.");
        let playback;
        try {
            playback = JSON.parse(content.livePlaybackJson);
        } catch {
            throw new Error("라이브 재생 정보 확인 불가.");
        }
        const media = Array.isArray(playback?.media) ? playback.media : [];
        const selected = media.find((item) => item.mediaId === "LLHLS") || media.find((item) => item.mediaId === "HLS");
        const url = selected && normalizeUrl(selected.path);
        if (!url) throw new Error("지원하는 라이브 재생 소스 없음.");
        return {
            url,
            lowLatency: selected.mediaId === "LLHLS",
            name: String(content.channel?.channelName || ""),
            title: String(content.liveTitle || ""),
            liveId: String(content.liveId || ""),
        };
    }
    root.multiviewModel = {
        MAX_VIEWS,
        channelFromUrl,
        validDelay,
        splits,
        autoSplits,
        defaultTree,
        validTree,
        treeLayout,
        splitLayout,
        splitDropAt,
        dragSplitRatio,
        nearestCell,
        orderedCells,
        layout,
        freeLayout,
        normalizeWindows,
        sameWindows,
        moveWindow,
        fitWindow,
        placeWindows,
        toViewportWindow,
        resizeWindow,
        mapTree,
        removeTree,
        resizeTree,
        resizeSplit,
        bottomRowDrop,
        dockTree,
        moveMainTree,
        addTree,
        equalizeTree,
        equalizeAuxiliaries,
        snapRatio,
        replaceTree,
        session,
        readSession,
        readDelay,
        delayBasis,
        hlsTiming,
        nativeTiming,
        delayKey,
        DELAY_PREFIX,
        SESSION_KEY,
        ranges,
        seekTarget,
        source,
    };
})();
