/** 멀티뷰 DOM 요소와 신뢰된 조작 바인딩. isolated world 전용. */
(() => {
    const root = (window.CheeseSpanner = window.CheeseSpanner || {});
    const controlActions = new WeakMap();
    function videoAspect(video) {
        return video?.videoWidth > 0 && video.videoHeight > 0 ? video.videoWidth / video.videoHeight : 16 / 9;
    }
    function text(node, value) {
        if (node && node.textContent !== value) node.textContent = value;
    }
    function el(tag, className, value) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (value) node.textContent = value;
        return node;
    }
    function button(label, action, id) {
        const node = el("button", "", label);
        node.type = "button";
        node.dataset.action = action;
        if (id) node.dataset.channel = id;
        controlActions.set(node, { action, channel: id });
        return node;
    }
    function delayButton(delta, id) {
        const control = button(`${delta < 0 ? "−" : "+"}${Math.abs(delta)}s`, "delay", id);
        control.dataset.delta = String(delta);
        controlActions.set(control, { action: "delay", channel: id, delta });
        control.setAttribute("aria-label", `싱크 ${delta < 0 ? "앞으로" : "늦추기"} ${Math.abs(delta)}s`);
        return control;
    }
    function panelIcon(kind) {
        const paths = {
            add: "M8 3v10M3 8h10",
            close: "m4 4 8 8M12 4l-8 8",
            layout: "M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM14 3v18m0-9h7",
            align: "M4 4h16v6H4zM4 14h16v6H4z",
            remove: "M3 4.5h10M6 2.5h4M4 4.5l.5 9h7l.5-9M6.5 7v4M9.5 7v4",
        };
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"),
            path = document.createElementNS(svg.namespaceURI, "path");
        svg.classList.add("bcmv-panel-icon");
        const isLayout = kind === "layout" || kind === "align";
        svg.setAttribute("viewBox", isLayout ? "0 0 24 24" : "0 0 16 16");
        svg.setAttribute("aria-hidden", "true");
        svg.setAttribute("focusable", "false");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke", "currentColor");
        svg.setAttribute("stroke-width", isLayout ? "2" : "1.5");
        svg.setAttribute("stroke-linecap", "round");
        svg.setAttribute("stroke-linejoin", "round");
        path.setAttribute("d", paths[kind]);
        svg.append(path);
        return svg;
    }
    function multiviewIcon() {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke", "currentColor");
        svg.setAttribute("stroke-width", "1.6");
        for (const [x, y, width, height] of [
            [3, 5, 11, 14],
            [17, 5, 4, 5],
            [17, 14, 4, 5],
        ]) {
            const rect = document.createElementNS(svg.namespaceURI, "rect");
            for (const [name, value] of Object.entries({ x, y, width, height, rx: 0.6 }))
                rect.setAttribute(name, String(value));
            svg.append(rect);
        }
        return svg;
    }
    function setControlIcon(node, kind, label) {
        if (!node) return;
        node.setAttribute("aria-label", label);
        if (node.dataset.icon === kind) return;
        node.dataset.icon = kind;
        // Playback/volume glyphs measured on CHZZK, 2026-09-06; fast-forward matches skipControl.js.
        // No page scripts or animation IDs are copied.
        const speaker =
            "M13.0632 13.9352H9.7C9.3134 13.9352 9 14.2486 9 14.6352V21.1928C9 21.5794 9.3134 21.8928 9.7 21.8928H13.0633L18.5407 25.3447C19.0069 25.6385 19.614 25.3035 19.614 24.7525V11.0755C19.614 10.5245 19.0069 10.1895 18.5407 10.4832L13.0632 13.9352Z";
        const paths = {
            fastForward: "M9 27V9l12.75 9L9 27Zm15-18h3v18h-3V9Z",
            play: "M13.5 11.04C13.5 10.21 14.49 9.71 15.22 10.18L26.02 17.14C26.2 17.26 26.34 17.42 26.41 17.59C26.52 17.84 26.53 18.11 26.44 18.35C26.36 18.55 26.22 18.73 26.02 18.86L15.22 25.82C14.49 26.29 13.5 25.79 13.5 24.96Z",
            pause: "M13.11 10.01h2a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1ZM22.01 10.01h2a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1Z",
            quiet:
                speaker +
                "M23.0862 13.9364C24.1983 14.9695 24.8596 16.4612 24.8596 18.0107C24.8596 19.5611 24.1978 21.0454 23.0858 22.0782C22.868 22.2861 22.5558 22.3645 22.2666 22.2997C21.9751 22.2345 21.7233 22.0262 21.6315 21.7295C21.5384 21.4288 21.6341 21.1134 21.8599 20.9055C22.6219 20.1982 23.1176 19.113 23.1176 18.0107C23.1176 16.9081 22.6216 15.816 21.8603 15.1091C21.6153 14.8848 21.5249 14.5369 21.6523 14.2211C21.7774 13.9112 22.0762 13.718 22.3964 13.6937C22.6475 13.6747 22.9018 13.7594 23.0862 13.9364Z",
            sound:
                speaker +
                "M25.7049 11.4235C27.2959 13.0511 28.4737 15.4943 28.4737 18.0108C28.4737 20.5278 27.2955 22.9637 25.7045 24.5911C25.512 24.7936 25.2257 24.8776 24.9542 24.8107C24.6816 24.7434 24.4666 24.5347 24.3907 24.2646C24.3149 23.9949 24.3895 23.7051 24.5862 23.5055C25.9114 22.1505 26.9162 20.0429 26.9162 18.0108C26.9162 15.9786 25.9113 13.8639 24.5866 12.5091C24.3735 12.2942 24.3039 11.9753 24.408 11.6912C24.5122 11.4064 24.7721 11.2077 25.0745 11.1824C25.3105 11.1628 25.5424 11.2516 25.7049 11.4235ZM23.0552 13.9692C24.1584 14.9938 24.8145 16.4737 24.8145 18.0108C24.8145 19.5486 24.1579 21.0211 23.0548 22.0455C22.8485 22.2426 22.5517 22.3175 22.2763 22.2558C21.9989 22.1938 21.761 21.996 21.6744 21.7162C21.5867 21.4329 21.6766 21.1353 21.8904 20.9386C22.6614 20.2229 23.1625 19.1258 23.1625 18.0108C23.1625 16.8954 22.6612 15.7913 21.8907 15.0761C21.6588 14.8638 21.5739 14.5355 21.694 14.238C21.8119 13.9456 22.0948 13.7617 22.3997 13.7386C22.6389 13.7205 22.8805 13.8013 23.0552 13.9692Z",
            muted:
                speaker +
                "M22.929 15.9741C22.612 15.6585 22.6107 15.1456 22.9263 14.8286C23.2419 14.5115 23.7548 14.5103 24.0718 14.8259L26.3136 17.0571L28.5554 14.8259C28.8725 14.5103 29.3853 14.5115 29.7009 14.8286C30.0165 15.1456 30.0153 15.6585 29.6982 15.9741L27.4618 18.2L29.6982 20.4259C30.0153 20.7414 30.0165 21.2543 29.7009 21.5714C29.3853 21.8884 28.8725 21.8896 28.5554 21.5741L26.3136 19.3428L24.0718 21.5741C23.7548 21.8896 23.2419 21.8884 22.9263 21.5714C22.6108 21.2543 22.612 20.7414 22.929 20.4259L25.1654 18.2L22.929 15.9741Z",
        };
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"),
            path = document.createElementNS(svg.namespaceURI, "path");
        svg.setAttribute("viewBox", "0 0 36 36");
        svg.setAttribute("aria-hidden", "true");
        svg.setAttribute("focusable", "false");
        svg.setAttribute("fill", "currentColor");
        path.setAttribute("d", paths[kind]);
        path.setAttribute("stroke-linejoin", "round");
        path.setAttribute("fill-rule", "evenodd");
        path.setAttribute("stroke", "#000");
        path.setAttribute("stroke-opacity", "0.1");
        path.setAttribute("stroke-width", "2");
        path.style.paintOrder = "stroke";
        svg.append(path);
        node.replaceChildren(svg);
    }

    function tileCss({ motion, corner, edge, preview, layer, grip, close }) {
        return `
@media (prefers-reduced-motion: no-preference) {
    ${motion} { transition:left .14s ease, top .14s ease, width .14s ease, max-width .14s ease, height .14s ease; }
}
${corner} { inline-size:20px; block-size:20px; padding:0; background:transparent; }
${corner}::after {
    content:""; position:absolute; inset:4px; border:2px solid currentColor; filter:drop-shadow(0 0 2px #000);
}
${corner}[${edge}="nw"] { top:0; left:0; cursor:nwse-resize; }
${corner}[${edge}="ne"] { top:0; right:0; cursor:nesw-resize; }
${corner}[${edge}="sw"] { bottom:0; left:0; cursor:nesw-resize; }
${corner}[${edge}="se"] { bottom:0; right:0; cursor:nwse-resize; }
${corner}[${edge}^="n"]::after { border-bottom:0; }
${corner}[${edge}^="s"]::after { border-top:0; }
${corner}[${edge}$="w"]::after { border-right:0; }
${corner}[${edge}$="e"]::after { border-left:0; }
${preview} {
    position:absolute; z-index:${layer}; display:grid; place-items:center; pointer-events:none; box-sizing:border-box;
    border:2px solid var(--bct-brand); background:color-mix(in srgb, var(--bct-brand) 15%, transparent);
    color:#fff; text-shadow:0 1px 3px #000; font:600 13px/1.4 var(--bct-font);
}
${preview}[hidden] { display:none; }
${grip} {
    inset-block-start:6px; inset-inline-start:22px; max-inline-size:calc(100% - 44px); min-block-size:28px;
    border-radius:var(--bct-radius-sm); padding:4px 8px; background:#000b; cursor:grab;
    font:12px/1.4 var(--bct-font); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
}
${close} { display:inline-flex; align-items:center; justify-content:center; inset-block-start:6px; inset-inline-end:22px; width:28px; height:28px; padding:4px; box-sizing:border-box; border-radius:var(--bct-radius-sm); background:#000b; cursor:pointer; }
${close}:hover { background:var(--bct-viewer-bg); }
${close} svg { width:18px; height:18px; pointer-events:none; }
`;
    }
    function dividerCss(selector, layer) {
        return `
${selector} { position:absolute; z-index:${layer}; width:12px; padding:0; border:0; background:transparent; cursor:col-resize; transform:translateX(-50%); pointer-events:auto; touch-action:none; }
${selector}::before { content:""; position:absolute; inset:0 5px; pointer-events:none; }
${selector}:is(:hover, :focus-visible, [data-dragging])::before { background:var(--bct-brand); }
${selector}:focus-visible { outline:2px solid var(--bct-focus-ring); outline-offset:1px; }
${selector}[aria-orientation="horizontal"] { height:12px; transform:translateY(-50%); cursor:row-resize; }
${selector}[aria-orientation="horizontal"]::before { inset:5px 0; }
`;
    }
    function bottomGripCss(selector) {
        return `
${selector} { left:0; bottom:0; width:100%; height:8px; transform:none; z-index:4; background:transparent; cursor:row-resize; }
${selector}::before { content:""; position:absolute; inset:auto 0 0; height:2px; background:var(--bct-brand); opacity:0; pointer-events:none; }
${selector}:hover::before { opacity:1; }
`;
    }
    function positionRect(node, [x, y, width, height]) {
        Object.assign(node.style, {
            left: x * 100 + "%",
            top: y * 100 + "%",
            width: width * 100 + "%",
            height: height * 100 + "%",
        });
    }
    function bindDividerControls(divider, key, getHandle, resize) {
        divider.setAttribute("role", "separator");
        function adjust(event) {
            if (divider.hidden || !divider.isConnected) return;
            const handle = getHandle(key);
            if (!handle) return;
            const [decrease, increase] =
                handle.axis === "columns" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
            let ratio;
            if (event.type === "dblclick" || event.key === "Home") ratio = 0.5;
            else if (event.key === decrease) ratio = handle.value - 0.05;
            else if (event.key === increase) ratio = Math.min(handle.upper, handle.value + 0.05);
            else return;
            event.preventDefault();
            event.stopPropagation();
            resize(handle, ratio);
        }
        divider.addEventListener("dblclick", adjust);
        if (key !== "bottom") divider.addEventListener("keydown", adjust);
    }
    function drawDivider(divider, handle) {
        const { key, axis, value, position, start, length, lower, upper, collapseBelow } = handle;
        const vertical = axis === "columns";
        divider.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
        if (key === "bottom") {
            divider.setAttribute("aria-label", "접힌 하단 줄 펼치기");
            divider.title = "위로 끌어 하단 줄 펼치기";
            return;
        }
        divider.setAttribute("aria-valuenow", String(Math.round(value * 100)));
        divider.setAttribute("aria-valuemin", String(Math.round(lower * 100)));
        divider.setAttribute("aria-valuemax", String(Math.round(upper * 100)));
        divider.setAttribute("aria-label", vertical ? "세로 경계 크기 조절" : "가로 경계 크기 조절");
        divider.title = collapseBelow ? "아래 끝까지 끌어 빈 하단 영역 접기" : "";
        Object.assign(divider.style, {
            left: (vertical ? position : start) * 100 + "%",
            top: (vertical ? start : position) * 100 + "%",
            width: vertical ? "" : length * 100 + "%",
            height: vertical ? length * 100 + "%" : "",
        });
    }

    root.multiviewView = {
        videoAspect,
        text,
        el,
        button,
        delayButton,
        panelIcon,
        multiviewIcon,
        setControlIcon,
        tileCss,
        dividerCss,
        bottomGripCss,
        positionRect,
        bindDividerControls,
        drawDivider,
        action: (node) => controlActions.get(node),
    };
})();
