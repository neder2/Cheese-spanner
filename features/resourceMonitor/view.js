/** Isolated shadow tree for the draggable monitor. The host inherits the CHZZK theme tokens. */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    const paths = {
        pulse: "M2 12h5l3-8 4 16 3-8h5",
        mini: "M5 15h14",
        expand: "M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5",
        reset: "M4 11a8 8 0 1 1 2 7M4 4v7h7",
        copy: "M9 9h11v12H9zM15 6V3H4v12h2",
        handle: "M7 20 20 7m-6 13 6-6",
        next: "M9 6l6 6-6 6",
        fold: "M7 4l5 5 5-5M7 20l5-5 5 5",
        unfold: "M7 9l5-5 5 5M7 15l5 5 5-5",
        check: "M4 12l5 5L20 6",
        wait: "M12 7v5l4 2M3 12a9 9 0 1 1 18 0 9 9 0 1 1-18 0",
        pause: "M8 5v14M16 5v14",
        monitor: "M3 4h18v13H3zM9 21h6m-3-4v4",
        chip: "M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
        arrows: "M7 19V5l-4 4m4-4 4 4m6-4v14l-4-4m4 4 4-4",
        down: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
    };
    const icon = (key) =>
        `<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[key]}"/></svg>`;
    const tabs = ["요약", "확장 기능", "네트워크", "재생·반응", "진단"];
    const metrics = [
        { id: "work", label: "확장 지연", icon: "chip", unit: "ms / 초", chart: "확장 지연", tab: 1 },
        { id: "fps", label: "탭 화면 갱신", icon: "monitor", unit: "FPS", chart: "탭 화면 갱신", tab: 3 },
        { id: "requests", label: "확장이 보낸 요청", icon: "arrows", unit: "건 누적", chart: "초당 서버 요청", tab: 2 },
        { id: "bytes", label: "탭 다운로드", icon: "down", unit: "", chart: "초당 다운로드", tab: 2 },
    ];
    const decimal = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 1 });
    const number = (n) => (Number.isFinite(n) ? decimal.format(n) : "—");
    const durationValue = (n) => (n > 0 && n < 0.05 ? "<0.1" : number(n));
    const ms = (n) => (Number.isFinite(n) ? durationValue(n) + " ms" : "—");
    const share = (part, total) => {
        const percent = (part / total) * 100;
        return percent > 0 && percent < 0.05 ? "0.1% 미만" : number(percent) + "%";
    };
    function headline(s) {
        const media = s.media;
        if (media) {
            const { current, stalls, frames, observedSeconds } = media;
            const stopped = {
                paused: "일시정지",
                ended: "재생 종료",
                seeking: "다른 장면으로 이동 중",
                ad: "광고 재생 중",
                error: "영상 재생 오류",
            }[current.state];
            if (stopped) return ["pause", stopped, "버퍼링 집계 제외"];
            if (stalls.ongoing) return ["wait", "버퍼링 중", "총 대기 " + number(stalls.seconds) + "초"];
            if (current.state !== "measuring" || observedSeconds < 1)
                return ["pulse", "재생 상태 확인 중", "버퍼링·프레임 누락 측정"];
            const period = Math.floor(observedSeconds) + "초간";
            if (stalls.count)
                return [
                    "wait",
                    period + " 버퍼링 " + stalls.count + "회",
                    "총 " + number(stalls.seconds) + "초 대기 · 현재 재생 중",
                ];
            const info = [];
            if (Number.isFinite(frames.fps)) info.push("영상 " + number(frames.fps) + " FPS");
            if (Number.isFinite(current.buffer)) info.push(number(current.buffer) + "초 분량 미리 받음");
            return ["check", period + " 버퍼링 없이 재생 중", info.join("  ·  ") || "최근 1분 기준"];
        }
        if (!s.support.longtask || !s.last.at) return ["pulse", "현재 탭 측정 중", "카드 선택 시 그래프 표시"];
        let duration = 0,
            tasks = 0;
        for (let i = s.samples.length - 1; i >= 0; i--) {
            const point = s.samples[i];
            if (point.duration > 2500) break;
            tasks += point.longTasks;
            duration += point.duration;
            if (point.gap || duration >= 9500) break;
        }
        if (!duration) return ["pulse", "탭 반응 확인 중", "측정값 대기 중"];
        const recent = "최근 " + Math.round(duration / 1000) + "초간 ";
        return [
            tasks ? "wait" : "check",
            recent + (tasks ? "긴 작업 " + number(tasks) + "회" : "긴 작업 없음"),
            tasks ? "50ms 이상 작업 시 입력 지연 가능" : "현재 탭에서 50ms 이상 걸린 작업 기준",
        ];
    }
    const bytes = (n) => {
        if (!Number.isFinite(n)) return "—";
        const level = Math.min(3, Math.max(0, Math.floor(Math.log10(n || 1) / 3)));
        return number(n / 1000 ** level) + " " + ["B", "KB", "MB", "GB"][level];
    };
    const downloadTotal = (s) =>
        s.measured
            ? bytes(s.transferred)
            : s.resources
              ? "크기 미확인"
              : s.support.resource
                ? "측정 대기"
                : "지원 안 됨";
    const time = (elapsed) => {
        const seconds = Math.floor(elapsed / 1000);
        return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
            .map((v) => String(v).padStart(2, "0"))
            .join(":");
    };
    const css = `
:host{all:initial;display:block;position:fixed;z-index:var(--bct-z-dialog);font:13px/1.45 var(--bct-font);color:var(--bct-text);color-scheme:var(--bct-scheme);font-variant-numeric:tabular-nums;letter-spacing:-.22px}
*{box-sizing:border-box}
[hidden]{display:none!important}
section{display:flex;flex-direction:column;width:100%;height:100%;overflow:hidden;border:1px solid var(--bct-border);border-radius:var(--bct-radius-lg);background:var(--bct-surface);box-shadow:var(--bct-shadow)}
button,select{font:inherit;color:inherit;cursor:pointer;border:0;padding:0;background:none;letter-spacing:inherit}
button:focus-visible,select:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--bct-focus-ring);outline-offset:-2px}
button:hover,select:hover{background:var(--bct-hover);color:var(--bct-text)}
svg{display:block;flex:none}
header,footer,nav,.line,.heading,.mini,.title,.tools,.status,button,.card .caption{display:flex;align-items:center}
header,footer,nav{flex:none}
header{height:52px;gap:6px;padding:0 10px 0 15px;user-select:none}
.title,.mini{gap:8px;cursor:move;touch-action:none;flex:1;min-width:0;height:100%;border-radius:var(--bct-radius-sm)}
.title>svg,.mini>svg{color:var(--bct-brand-text);width:21px;height:21px}
.title strong{font-size:15px;font-weight:700;white-space:nowrap}
.status{font-size:11px;gap:5px;color:var(--bct-text-muted);margin-left:auto;padding-inline:4px}
.status:before{content:"";height:6px;width:6px;background:var(--bct-brand-text);border-radius:50%}
.tools{gap:3px;color:var(--bct-text-body)}
button{justify-content:center;gap:6px;white-space:nowrap;border-radius:var(--bct-radius-sm);height:28px;font-size:12px;font-weight:500}
.tools button{width:28px}
nav{gap:5px;padding:0 14px;border-bottom:1px solid var(--bct-border);justify-content:space-between}
nav button{position:relative;color:var(--bct-text-muted);height:36px;padding:0 6px;font-size:13px;border-radius:0}
nav button[aria-pressed=true]{font-weight:700;color:var(--bct-text)}
nav button[aria-pressed=true]:after{position:absolute;bottom:-1px;left:2px;right:2px;height:2px;background:var(--bct-brand-text);content:""}
main{padding:12px 16px 10px;overflow:auto;overscroll-behavior:contain;flex:1;scrollbar-width:thin;min-height:0}
.summary{width:100%;height:auto;text-align:left;gap:10px;white-space:normal;justify-content:flex-start;margin:0 0 10px;padding:2px 0}
.summary>i{display:grid;place-items:center;width:34px;height:34px;border-radius:50%;color:var(--bct-brand-text);background:var(--bct-brand-weaker);flex:none}
.summary[data-symbol=wait]>i{color:var(--bct-warning);background:color-mix(in srgb,var(--bct-warning) 12%,transparent)}
.summary[data-symbol=pause]>i{background:var(--bct-surface-weak);color:var(--bct-text-body)}
.summary>svg{margin-left:auto;color:var(--bct-text-muted)}
.summary b{display:block;font-size:15px;letter-spacing:-.35px}
.summary small{display:block;font-weight:400;word-break:keep-all}
.metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}
.card{display:block;text-align:left;background:var(--bct-surface-weak);border:1px solid transparent;border-radius:var(--bct-radius-md);height:62px;padding:6px 11px}
.card[aria-pressed=true]{border-color:var(--bct-brand-border);background:var(--bct-brand-weaker)}
.card .caption{pointer-events:none;gap:6px;color:var(--bct-text-body);font-size:12px}
.card .caption svg{width:14px;height:14px}
.card[aria-pressed=true] .caption{color:var(--bct-brand-text)}
.card.requests{position:relative}
.card.requests::after{content:attr(data-burst);position:absolute;right:8px;top:7px;font-size:11px;font-weight:700;line-height:18px;padding:0 6px;border-radius:var(--bct-radius-full);color:var(--bct-brand-text);background:var(--bct-brand-weak)}
.card.requests:not([data-burst])::after{display:none}
@media(prefers-reduced-motion:no-preference){
  @keyframes request-pulse{0%,100%{box-shadow:inset 0 0 0 0 transparent}18%{background:var(--bct-brand-weak);box-shadow:inset 0 0 0 1px var(--bct-brand-text),0 0 10px var(--bct-brand-weak)}}
  @keyframes request-signal{15%{box-shadow:0 0 0 4px var(--bct-brand-weak);background:var(--bct-brand-text);color:var(--bct-on-brand)}}
  .burst .card.requests{animation:request-pulse .65s ease-out}
  .burst .status::before,.burst .mini .requests{animation:request-signal .65s ease-out}
  .mini .requests{border-radius:var(--bct-radius-sm)}
}
.card b{font-size:20px;letter-spacing:-.5px;margin-right:5px;line-height:28px}
.card.bytes.unavailable b{font-size:15px;letter-spacing:-.3px}
.card.bytes.partial small,.card.requests.failed small{color:var(--bct-warning)}
.card small{color:var(--bct-text-muted);font-size:11px}
.heading{margin:12px 0 5px;justify-content:space-between;gap:6px}
.overview .heading{margin:10px 0 3px}
.heading:first-child{margin-top:0}
h3{margin:0;font-size:13px;font-weight:700}
p{margin:8px 0 0;word-break:keep-all;overflow-wrap:anywhere}
small,p,.hint,.axis{font-size:12px;color:var(--bct-text-muted)}
.hint,.axis{font-size:11px}
select{border-radius:var(--bct-radius-sm);font-size:12px;color:var(--bct-text-body);padding:3px 6px;background:var(--bct-surface-weak)}
.explain{margin:0 0 5px;font-size:12px;color:var(--bct-text-muted)}
.insight{padding:10px 12px;color:var(--bct-text);background:var(--bct-brand-weaker);border-radius:var(--bct-radius-md);font-weight:600;word-break:keep-all}
.plot{position:relative;height:65px;margin:0;color:var(--bct-brand-text);background:repeating-linear-gradient(to top,var(--bct-border-weaker) 0 1px,transparent 1px 33.33%)}
.plot svg{width:100%;height:100%;overflow:visible}
.plot .empty-plot{position:absolute;inset:0;display:grid;place-content:center;color:var(--bct-text-muted);font-size:12px}
.plot[tabindex]{cursor:crosshair}
.probe{position:absolute;pointer-events:none;inset:0;z-index:1}
.probe::before,.probe::after{content:"";position:absolute;left:var(--x)}
.probe::before{inset-block:0;border-left:1px dashed var(--bct-brand-border)}
.probe::after{top:var(--y);width:7px;height:7px;transform:translate(-50%,-50%);background:currentColor;border-radius:50%;box-shadow:0 0 0 2px var(--bct-surface),0 0 0 5px var(--bct-brand-weak)}
.tooltip{position:absolute;top:50%;left:var(--x);transform:translate(10px,-50%);width:min(164px,calc(50% - 9px));padding:9px 11px;background:var(--bct-surface);border:1px solid var(--bct-border-strong);border-radius:var(--bct-radius-md);box-shadow:var(--bct-shadow);font-size:12px;color:var(--bct-text-body)}
.probe.before .tooltip{transform:translate(calc(-100% - 10px),-50%)}
.tooltip div{display:flex;justify-content:space-between;align-items:center;gap:4px;line-height:19px;white-space:nowrap}
.tooltip .stamp{margin-bottom:5px;padding-bottom:4px;border-bottom:1px solid var(--bct-border);color:var(--bct-text);font-weight:600}
.tooltip small{font-size:11px;font-weight:400}
.tooltip b{font-weight:600}
.tooltip .chosen{color:var(--bct-brand-text);font-weight:600}
.tooltip>small{display:block;border-top:1px solid var(--bct-border);margin-top:5px;padding-top:4px;word-break:keep-all;overflow-wrap:anywhere}
.tooltip .topWork{color:var(--bct-text-body)}
.tooltip .origins:before{content:"요청 · "}
.featureName{cursor:help;text-decoration:underline dotted var(--bct-border-strong);text-underline-offset:3px;scroll-margin-block:84px 10px}
.featureName:is(:hover,:focus-visible){color:var(--bct-brand-text);text-decoration-color:currentColor}
.featureTip{position:absolute;z-index:3;left:12px;width:max-content;max-width:min(264px,calc(100% - 24px));pointer-events:none;padding:10px 12px;border:1px solid var(--bct-border-strong);border-radius:var(--bct-radius-md);background:var(--bct-surface);box-shadow:var(--bct-shadow);color:var(--bct-text-body);font-size:12px;line-height:1.55;word-break:keep-all;overflow-wrap:anywhere}
.featureTip b{display:block;margin-bottom:3px;color:var(--bct-text);font-size:13px}
.axis{display:flex;justify-content:space-between;margin-top:5px}
.line{min-height:32px;gap:12px;justify-content:space-between;color:var(--bct-text-body);border-bottom:1px solid var(--bct-border-weaker)}
.line b{font-weight:600;color:var(--bct-text);text-align:right}
.more{color:var(--bct-text-muted);height:22px;gap:2px}
.more svg{width:13px}
.ranking .line{min-height:23px;border:0;display:grid;grid-template-columns:100px 1fr 57px 68px;font-size:12px;gap:6px}
.ranking .line small{text-align:right}
.ranking .line span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ranking .line.fact{grid-template-columns:1fr auto}
.track{height:5px;background:var(--bct-border);border-radius:var(--bct-radius-full);overflow:hidden}
.track i{display:block;background:var(--bct-brand-text);height:100%;border-radius:inherit}
table{width:100%;border-collapse:collapse;font-size:12px;text-align:right}
th,td{padding:8px 3px;border-bottom:1px solid var(--bct-border-weaker);white-space:nowrap}
th{font-weight:500;color:var(--bct-text-muted)}
th:first-child,td:first-child{text-align:left;white-space:normal}
thead th{padding:0}
.sort{width:100%;height:35px;padding-inline:5px;font:inherit;gap:2px;justify-content:flex-end;color:inherit}
th:first-child .sort{justify-content:flex-start}
[aria-sort] .sort{color:var(--bct-text);font-weight:700}
[aria-sort] .sort::after{color:var(--bct-brand-text);content:"↓";line-height:1}
[aria-sort=ascending] .sort::after{content:"↑"}
main.features{padding:0 10px 12px}
.features .heading,.features .line,.features p{margin-inline:6px}
.features table{border-collapse:separate;border-spacing:0;font-size:13px}
.features caption{position:sticky;top:0;z-index:2;background:var(--bct-surface)}
.viewModes{display:flex;align-items:center;height:42px;gap:2px}
.viewModes button{height:26px;color:var(--bct-text-muted);padding-inline:9px}
.viewModes [aria-pressed=true]{color:var(--bct-text);font-weight:700;background:var(--bct-brand-weaker)}
.viewModes .toggleAll{margin-left:auto;padding-inline:4px;color:var(--bct-text-body);gap:3px}
.viewModes svg{width:14px}
.features thead th{position:sticky;top:42px;z-index:1;background:var(--bct-surface-weak);border-bottom-color:var(--bct-border);font-weight:600;color:var(--bct-text-body);font-size:12px;padding:0}
.features thead th:first-child{width:34%}
.features thead th:first-child .sort{padding-left:9px}
.features thead th:nth-child(2){width:21%}
.features thead th:nth-child(3){width:18%}
.features thead th:nth-child(4){width:15%}
.features thead th:last-child{width:12%}
.features tbody th{font-weight:600;color:var(--bct-text);padding:6px 4px 6px 9px;line-height:17px;word-break:keep-all;overflow-wrap:anywhere}
.features tbody tr:hover{background:var(--bct-hover)}
.features td{padding:5px 1px;color:var(--bct-text-body);font-weight:500}
.features table[data-sort=work] td:nth-child(2),.features table[data-sort=max] td:nth-child(3),.features table[data-sort=calls] td:nth-child(4),.features table[data-sort=requests] td:nth-child(5){color:var(--bct-text);font-weight:700}
.features td.zero{font-weight:400;color:var(--bct-text-muted)}
.features td span{display:inline-block;border-radius:var(--bct-radius-sm);padding:3px 5px;min-width:26px}
.features .group{position:relative;background:var(--bct-brand-weaker);scroll-margin-top:78px}
.features .group:hover{background:var(--bct-brand-weak)}
.features .group th{padding:0}
.features .group button{width:100%;justify-content:flex-start;gap:4px;padding-left:4px;font-size:13px;height:34px;font-weight:700}
.features .group button::after{content:"";position:absolute;inset:0}
.features .group button:focus-visible{outline:0}
.features .group button:focus-visible::after{outline:2px solid var(--bct-focus-ring);outline-offset:-2px}
.features .group button:hover{background:none}
.features .group button svg{width:14px;color:var(--bct-brand-text)}
.features .group [aria-expanded=true] svg{transform:rotate(90deg)}
.features .group small{margin-left:2px;font-size:11px;font-weight:500}
.features .group td{padding-block:2px;font-weight:600}
.features [data-grouped] .item th{padding-left:20px}
.portion{display:flex;align-items:center;gap:6px;height:16px}
.portion .track{flex:1;max-width:68px;height:4px}
.portion small{font-size:11px;font-weight:500}
@media(prefers-reduced-motion:no-preference){
  @keyframes value-change{0%,20%{background:var(--bct-brand-weak);color:var(--bct-brand-text)}100%{background:transparent}}
  .features .changed{animation:value-change .52s ease-out}
}
@container (max-width:365px){
  main.features{padding-inline:5px}
  .features thead th{font-size:11px}
  .features .sort{padding-inline:3px;gap:1px}
  .features .group button{font-size:12px;gap:2px}
  .features [data-grouped] .item th{padding-left:13px}
  .features tbody th,.features td{font-size:12px}
  .features td span{padding-inline:3px}
  .features .portion{gap:4px}
}
.empty{color:var(--bct-text-muted);text-align:center;padding:15px 0;font-size:12px}
footer{padding:8px 21px 8px 12px;border-top:1px solid var(--bct-border);gap:6px}
footer button{padding:0 8px;color:var(--bct-text-body)}
.copy{margin-left:auto;color:var(--bct-brand-text);background:var(--bct-brand-weaker)}
.copy:hover{color:var(--bct-brand-text);background:var(--bct-brand-weak)}
.copy svg,footer svg{width:14px;height:14px}
.size{position:absolute;right:1px;bottom:1px;cursor:nwse-resize;touch-action:none;width:22px;height:22px;align-items:flex-end;justify-content:flex-end;padding:3px;color:var(--bct-text-muted)}
textarea{width:100%;resize:none;height:84px;border:1px solid var(--bct-border);border-radius:var(--bct-radius-sm);font:12px var(--bct-font);color:var(--bct-text);background:var(--bct-surface-weak)}
.mini{gap:11px}
.mini b{font-size:13px;line-height:16px}
.mini>span{white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}
.mini small{display:block;font-size:10px;line-height:13px}
section.compact header{height:100%;padding:0 7px 0 12px}
.compact .title,.compact nav,.compact main,.compact footer,.compact .size,section:not(.compact) .mini{display:none}
section.compact{border-radius:var(--bct-radius-md)}
@container style(--bct-scheme:light){
    .featureName:is(:hover,:focus-visible){color:var(--bct-text)}
    .card[aria-pressed=true] .caption,.card.requests::after,.copy,.copy:hover{color:var(--bct-text)}
    .card[aria-pressed=true] .caption svg,.copy svg{color:var(--bct-brand-text)}
    .features .changed{color:var(--bct-text)!important}
}
@container (max-width:350px){.card{padding-inline:9px}.status{font-size:10px}nav{padding:0 8px;gap:0}nav button{font-size:12px;padding:0 4px}main{padding:12px}.mini{gap:8px}footer{padding-left:5px}}
@container (max-width:365px){.summary b{font-size:14px}.summary small,.explain{font-size:11px}.card b{font-size:17px}.card.bytes.unavailable b{font-size:14px}.ranking .line{grid-template-columns:84px 1fr 49px 62px;gap:4px}.card.requests::after{right:6px;padding:0 4px}.card .caption{gap:4px;font-size:11px}th,td{padding-inline:2px;font-size:11px}}
`;
    function create({ close, reset, toggle }) {
        root.utils.ensureUiTheme();
        const host = document.createElement("div");
        host.id = "cheese-spanner-resource-monitor";
        const shadow = host.attachShadow({ mode: "open" });
        const style = document.createElement("style");
        style.textContent = css;
        const box = document.createElement("section");
        box.setAttribute("role", "dialog");
        box.setAttribute("data-bcrm-panel", "");
        box.setAttribute("aria-label", "리소스 모니터");
        box.style.containerType = "inline-size";
        const grip =
            'tabindex="0" role="group" title="드래그 또는 방향키로 이동" aria-label="리소스 모니터 이동, 방향키로 조절"';
        box.innerHTML = `
            <header>
                <div class="title" ${grip}>${icon("pulse")}<strong>리소스 모니터</strong><span class="status" title="현재 탭 측정 시간"></span></div>
                <div class="mini" ${grip}>${icon("pulse")}<span><small>탭 화면</small><b></b></span><span><small>확장 지연</small><b></b></span><span class="requests"><small>서버 요청</small><b></b>건</span></div>
                <div class="tools"><button type="button" class="miniButton" aria-label="미니 모드" title="미니 모드">${icon("mini")}</button>
                <button type="button" class="close" aria-label="측정 종료 및 닫기" title="측정 종료 및 닫기">${root.utils.panelCloseIcon}</button></div>
            </header>
            <nav aria-label="측정 항목">${tabs.map((t) => `<button type="button">${t}</button>`).join("")}</nav>
            <main>
                <div class="overview">
                    <button class="summary" type="button" title="재생과 화면 반응 자세히 보기"><i></i><span><b></b><small></small></span>${icon("next")}</button>
                    <div class="metrics">${metrics.map(({ id, label, icon: key, unit }) => `<button type="button" class="card ${id}"><span class="caption">${icon(key)}${label}</span><b>—</b><small>${unit}</small></button>`).join("")}</div>
                    <div class="heading"><h3></h3><select aria-label="그래프 표시 기간"><option value="60">최근 1분</option><option value="300">최근 5분</option><option value="1800">최근 30분</option></select></div>
                    <p class="explain"></p>
                    <figure class="plot" aria-label="측정 그래프, 좌우 방향키로 시점 이동">
                        <svg viewBox="0 0 360 82" preserveAspectRatio="none" aria-hidden="true">
                        <defs><linearGradient id="fade" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".25"/><stop offset="100%" stop-color="currentColor" stop-opacity=".02"/></linearGradient></defs>
                        <path fill="url(#fade)"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>
                        <span class="empty-plot"></span>
                        <div class="probe" hidden>
                            <div class="tooltip" role="tooltip" id="sample-detail">
                                <div class="stamp"><b></b><small></small></div>
                                <div>확장 지연<b></b></div>
                                <div>화면 갱신<b></b></div>
                                <div>확장 요청<b></b></div>
                                <div>탭 수신<b></b></div>
                                <small class="topWork" hidden></small>
                                <small class="origins" hidden></small>
                            </div>
                        </div>
                    </figure>
                    <div class="axis"><span></span><span></span><span>현재</span></div>
                    <div class="heading"><h3 class="breakdown"></h3><button type="button" class="more"><span></span>${icon("next")}</button></div>
                    <div class="ranking"></div>
                </div>
                <div class="details"></div>
                <textarea readonly hidden aria-label="진단 내용 직접 복사"></textarea>
            </main>
            <div class="featureTip" id="feature-description" role="tooltip" hidden><b aria-hidden="true"></b><span></span></div>
            <footer><button type="button" class="reset">${icon("reset")}초기화</button>
            <span class="hint" role="status"></span><button type="button" class="copy">${icon("copy")}진단 복사</button></footer>
            <button type="button" class="size" title="드래그 또는 방향키로 크기 조절" aria-label="모니터 크기 조절, 방향키로 조절">${icon("handle")}</button>`;
        shadow.append(style, box);
        const find = (selector) => box.querySelector(selector);
        const all = (selector) => Array.from(box.querySelectorAll(selector));
        const navigation = all("nav button");
        const cards = all(".card");
        const manual = find("textarea");
        const status = find("footer .hint");
        const plot = find(".plot");
        const probe = find(".probe");
        const fields = all(".tooltip b");
        const requestCard = find(".card.requests");
        const summary = find(".summary");
        const more = find(".more");
        const requestCounts = all(".requests b");
        let points = [],
            pointerX = null,
            keyboardAt = null,
            selected = null;
        let burst = 0,
            burstTimer = null;
        let current,
            tab = 0,
            metric = 0,
            noticeTimer,
            revision = 0;
        const set = (node, text) => {
            if (node.textContent !== text) node.textContent = text;
        };
        const node = (tag, text, cls) => {
            const element = document.createElement(tag);
            if (cls) element.className = cls;
            if (text != null) element.textContent = text;
            return element;
        };
        const main = find("main");
        const featureTip = find(".featureTip");
        let tipTarget = null;
        function featureLabel(name) {
            const label = node("span", name, "featureName");
            label.tabIndex = 0;
            return label;
        }
        function hideFeatureTip() {
            if (!tipTarget) return;
            tipTarget.removeAttribute("aria-describedby");
            tipTarget = null;
            featureTip.hidden = true;
        }
        function positionFeatureTip() {
            if (!tipTarget) return;
            // A live sort can move the row or reuse a summary slot for another feature.
            if (!tipTarget.isConnected) return hideFeatureTip();
            const name = tipTarget.textContent;
            const description = root.resourceMonitorModel.describeFeature(name);
            if (!description) return hideFeatureTip();
            set(featureTip.firstChild, name);
            set(featureTip.lastChild, description);
            featureTip.hidden = false;
            const bounds = host.getBoundingClientRect();
            const row = tipTarget.closest("tr,.line").getBoundingClientRect();
            const area = main.getBoundingClientRect();
            const top = find(".features thead th")?.getBoundingClientRect().bottom ?? area.top;
            if (row.bottom < top || row.top > area.bottom) return hideFeatureTip();
            const height = featureTip.offsetHeight;
            const above = row.top - height - 8,
                below = row.bottom + 8;
            const y = above >= top || below + height > area.bottom ? above : below;
            featureTip.style.top = Math.max(6, y - bounds.top) + "px";
        }
        function showFeatureTip(event) {
            if (!event.target.classList.contains("featureName")) return;
            if (tipTarget !== event.target) {
                hideFeatureTip();
                tipTarget = event.target;
                tipTarget.setAttribute("aria-describedby", featureTip.id);
            }
            positionFeatureTip();
        }
        for (const type of ["pointerover", "focusin"]) main.addEventListener(type, showFeatureTip);
        for (const type of ["pointerout", "pointercancel", "focusout"])
            main.addEventListener(type, (event) => {
                if (tipTarget === event.target) hideFeatureTip();
            });
        main.addEventListener("scroll", () => {
            if (tipTarget && shadow.activeElement === tipTarget) positionFeatureTip();
            else hideFeatureTip();
        });
        box.addEventListener("keydown", (event) => {
            if (event.key !== "Escape" || !tipTarget) return;
            event.preventDefault();
            event.stopPropagation();
            hideFeatureTip();
        });
        function finishBurst() {
            clearTimeout(burstTimer);
            burstTimer = null;
            burst = 0;
            box.classList.remove("burst");
            requestCard.removeAttribute("data-burst");
        }
        function noteRequests(total, added) {
            // Keep the counter current even during a burst. A busy feature never restarts the animation per request.
            if (!current || document.hidden) return;
            current.requests = total;
            for (const counter of requestCounts) set(counter, number(total));
            burst += added;
            requestCard.setAttribute("data-burst", "+" + number(burst));
            if (burstTimer !== null) return;
            box.classList.add("burst");
            burstTimer = setTimeout(finishBurst, 950);
        }
        function hideProbe() {
            selected = null;
            probe.hidden = true;
            plot.removeAttribute("aria-describedby");
        }
        function clearProbe() {
            pointerX = keyboardAt = null;
            hideProbe();
        }
        function showPoint(point) {
            if (!point) return hideProbe();
            if (point === selected) return;
            selected = point;
            const v = point.sample;
            probe.style.setProperty("--x", (point.x / 360) * 100 + "%");
            probe.style.setProperty("--y", (point.y / 82) * 100 + "%");
            probe.classList.toggle("before", point.x > 180);
            set(fields[0], time(v.at));
            const age = Math.round((current.elapsed - v.at) / 1000);
            set(find(".stamp small"), age ? number(age) + "초 전" : "최근");
            const values = [
                durationValue(v.work) + " ms/s",
                v.fps === null ? "—" : number(v.fps) + " FPS",
                number(v.requests) + "건/s",
                v.bytes === null ? "—" : bytes(v.bytes) + "/s",
            ];
            values.forEach((value, i) => {
                set(fields[i + 1], value);
                fields[i + 1].parentNode.classList.toggle("chosen", metric === i);
            });
            const work = find(".topWork");
            const top = v.workFeatures.reduce((best, item) => (!best || item[1] > best[1] ? item : best), null);
            work.hidden = !top;
            set(work, top ? "가장 오래 실행 · " + top[0] + " " + ms(top[1]) : "");
            const names = find(".origins");
            const features = v.requestFeatures || [];
            names.hidden = !features.length;
            const first = features.slice(0, 2).map(([name, count]) => name + " " + number(count) + "건");
            if (features.length > 2)
                first.push("외 " + number(v.requestCount - features[0][1] - features[1][1]) + "건");
            set(names, first.join(" · "));
            probe.hidden = false;
            plot.setAttribute("aria-describedby", "sample-detail");
        }
        function inspect() {
            if (!points.length) return clearProbe();
            if (keyboardAt !== null) {
                const index = points.findIndex((p) => p.sample.at >= keyboardAt);
                showPoint(points[index] || points.at(-1));
            } else if (pointerX !== null) {
                const right = points.findIndex((p) => p.x >= pointerX);
                const a = right < 0 ? points.at(-1) : points[right - 1];
                const b = points[right];
                const point = !a || (b && b.x - pointerX <= pointerX - a.x) ? b : a;
                // Do not imply a reading in the empty lead-in or across an observation gap.
                if ((!a || !b || b.start) && Math.abs(point.x - pointerX) > 8) return hideProbe();
                showPoint(point);
            }
        }
        function followPointer(event) {
            const bounds = plot.getBoundingClientRect();
            if (!bounds.width || !points.length) return;
            pointerX = (360 * (event.clientX - bounds.left)) / bounds.width;
            keyboardAt = null;
            inspect();
        }
        plot.addEventListener("pointerenter", followPointer);
        plot.addEventListener("pointermove", followPointer);
        plot.addEventListener("pointerleave", () => {
            if (pointerX !== null) clearProbe();
        });
        plot.addEventListener("pointercancel", clearProbe);
        plot.addEventListener("blur", clearProbe);
        plot.addEventListener("focus", () => {
            if (pointerX === null && points.length) {
                keyboardAt = points.at(-1).sample.at;
                inspect();
            }
        });
        plot.addEventListener("keydown", (event) => {
            if (event.key === "Escape" && selected) {
                event.preventDefault();
                event.stopPropagation();
                clearProbe();
                return;
            }
            if (!points.length || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const last = points.length - 1;
            const index = selected ? points.indexOf(selected) : last;
            const next = {
                ArrowLeft: Math.max(0, index - 1),
                ArrowRight: Math.min(last, index + 1),
                Home: 0,
                End: last,
            }[event.key];
            pointerX = null;
            keyboardAt = points[next].sample.at;
            showPoint(points[next]);
        });
        function drawGraph(s) {
            const range = Number(find("select").value);
            const { id: key, chart } = metrics[metric];
            const values = s.samples.filter((point) => point.at > s.elapsed - range * 1000);
            const max = Math.max(0, ...values.map((v) => v[key] ?? 0));
            const extent = Math.max(10000, Math.min(range * 1000, s.elapsed));
            // Draw at most one peak per two horizontal pixels. Never join across a pause or missing sample.
            points = [];
            let gap = true;
            for (const v of values) {
                if (!Number.isFinite(v[key])) {
                    gap = true;
                    continue;
                }
                const x = Math.max(1, Math.round((1 - (s.elapsed - v.at) / extent) * 179) * 2);
                const y = 79 - Math.round((v[key] / Math.max(0.01, max)) * 74);
                const last = points.at(-1);
                if (last?.x === x && !gap && !v.gap) {
                    if (v[key] >= last.sample[key]) {
                        last.y = y;
                        last.sample = v;
                    }
                } else points.push({ x, y, start: gap || v.gap, sample: v });
                gap = false;
            }
            let line = "",
                fill = "",
                start;
            for (let i = 0; i < points.length; i++) {
                const point = points[i];
                const command = (point.start ? "M" : "L") + point.x + " " + point.y;
                if (point.start) start = point.x;
                line += command + (point.start ? "h.1" : "");
                fill += command;
                if (!points[i + 1] || points[i + 1].start) fill += "V82H" + start + "Z";
            }
            const paths = all(".plot path");
            paths[0].setAttribute("d", fill);
            paths[1].setAttribute("d", line);
            const empty = find(".empty-plot");
            empty.hidden = points.length > 0;
            if (points.length) plot.tabIndex = 0;
            else plot.removeAttribute("tabindex");
            inspect();
            set(empty, metric === 3 && s.resources ? "전송 크기 미제공" : "첫 측정값 대기 중");
            set(find(".overview h3"), chart);
            const peak =
                metric === 3
                    ? bytes(max) + "/s"
                    : (metric === 0 ? durationValue(max) : number(max)) + " " + ["ms/s", "FPS", "건/s"][metric];
            set(
                find(".axis span"),
                extent >= 60000 ? number(extent / 60000) + "분 전" : number(Math.round(extent / 1000)) + "초 전"
            );
            set(find(".axis span:nth-child(2)"), points.length ? "최대 " + peak : "");
            breakdown(s, values);
        }

        function breakdown(s, values) {
            const heading = find(".breakdown");
            const list = find(".ranking");
            set(more.firstElementChild, tabs[metrics[metric].tab]);
            const explain = find(".explain");
            if (metric === 1 || metric === 3) {
                const video = s.media;
                set(explain, metric === 1 ? "탭 전체 FPS · 영상 FPS 별도 측정" : "전송 크기가 확인된 응답만 합산");
                set(heading, metric === 1 ? "화면과 영상 비교" : "다운로드 집계 범위");
                const facts =
                    metric === 1
                        ? [
                              ["탭 화면 갱신", s.last.fps != null ? number(s.last.fps) + " FPS" : "측정 대기"],
                              [
                                  "메인 영상 재생",
                                  Number.isFinite(video?.frames.fps)
                                      ? number(video.frames.fps) + " FPS"
                                      : video
                                        ? s.mediaState
                                        : "영상 없음",
                              ],
                              [
                                  "탭의 긴 작업 (50ms 이상)",
                                  s.support.longtask ? number(s.longTasks) + "회 누적" : "지원 안 됨",
                              ],
                          ]
                        : [
                              [
                                  "크기를 확인한 응답",
                                  s.support.resource
                                      ? number(s.measured) + " / " + number(s.resources) + "건"
                                      : "지원 안 됨",
                              ],
                              [
                                  "크기를 모르는 응답",
                                  s.support.resource ? number(s.resources - s.measured) + "건" : "지원 안 됨",
                              ],
                              ["집계 제외", "업로드 · 실시간 채팅 · 다른 탭"],
                          ];
                if (!list.querySelector(".fact"))
                    list.replaceChildren(
                        ...facts.map(() => {
                            const line = node("div", null, "line fact");
                            line.append(node("span"), node("b"));
                            return line;
                        })
                    );
                facts.forEach(([label, value], i) => {
                    set(list.children[i].firstChild, label);
                    set(list.children[i].lastChild, value);
                });
                return;
            }
            if (list.querySelector(".fact")) list.replaceChildren();
            const work = metric === 0;
            const totals = new Map();
            let total = 0,
                duration = 0;
            for (const point of values) {
                duration += point.duration;
                const items = work ? point.workFeatures : point.requestFeatures;
                if (!items) continue;
                for (const [name, value] of items) {
                    totals.set(name, (totals.get(name) || 0) + value);
                    total += value;
                }
            }
            set(
                explain,
                work
                    ? duration
                        ? "초당 확장 실행 시간 · 평균 " + ms((total * 1000) / duration)
                        : "초당 확장 실행 시간"
                    : "확장 기능의 서버 요청 · 영상 다운로드 제외"
            );
            set(
                heading,
                (work ? "기능별 실행 비중" : "기능별 요청 비중") +
                    (total ? " · 총 " + (work ? ms(total) : number(total) + "건") : "")
            );
            const top = Array.from(totals)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3);
            if (!top.length) {
                const text = !values.length
                    ? "측정 시작 중"
                    : work
                      ? "선택 구간에 확장 작업 없음"
                      : "선택 구간에 확장 요청 없음";
                if (!list.querySelector(".empty")) list.replaceChildren(node("div", text, "empty"));
                else set(list.firstChild, text);
                return;
            }
            if (list.querySelector(".empty")) list.replaceChildren();
            while (list.children.length > top.length) list.lastElementChild.remove();
            for (const [i, [name, value]] of top.entries()) {
                let line = list.children[i];
                if (!line) {
                    line = node("div", null, "line");
                    const track = node("div", null, "track");
                    track.append(node("i"));
                    line.append(featureLabel(name), track, node("small"), node("b"));
                    list.append(line);
                }
                set(line.firstChild, name);
                set(line.querySelector("small"), share(value, total));
                set(line.lastChild, work ? ms(value) : number(value) + "건");
                line.querySelector("i").style.width = (100 * value) / total + "%";
            }
        }

        function details(s) {
            const data = [];
            const heading = (title, hint = "") => data.push(["heading", title, hint]);
            const line = (label, value) => data.push(["line", label, value]);
            const note = (text) => data.push(["p", text]);
            const table = (labels, rows) => data.push(["table", labels, rows]);
            const count = (value) => number(value) + "건";
            const insight = (text) => data.push(["insight", text]);
            const recentCount = (n) =>
                n != null ? " · 최근 " + number(s.last.duration / 1000) + "초 " + number(n) + "회" : "";
            const coverage = number(s.measured) + " / " + count(s.resources);
            if (tab === 1) {
                table(["기능명 · 비중", "누적(ms)", "최대(ms)", "실행", "요청"], s.features);
                if (!s.features.length) note("확장 작업·요청 대기 중");
                heading("전체 활동", number(s.features.length) + "개 기능 · 측정 시작 후 누적");
                line("실행 횟수와 총 시간", number(s.tasks) + "회 · " + ms(s.work));
                line("화면 변경 감지", count(s.mutations));
                line("채팅을 읽은 횟수", number(s.chat) + "회" + recentCount(s.last.chat));
                note("서버 대기 시간 제외 · 같은 채팅을 다시 읽은 횟수 포함");
            } else if (tab === 2) {
                const features = s.features.filter((f) => f.requests).sort((a, b) => b.requests - a.requests);
                const first = features[0];
                if (s.failed) insight("확장 요청 " + count(s.requests) + " 중 " + count(s.failed) + " 실패");
                else if (first) insight(first.name + " · 서버 요청 " + count(first.requests));
                else insight("확장 요청 없음 · 탭 다운로드 별도 집계");
                heading("확장이 보낸 요청", "누적 " + count(s.requests));
                table(["기능", "요청", "실패"], features);
                if (s.requests) {
                    line("진행 중 · 취소", count(s.pending) + " · " + count(s.canceled));
                    line("평균 · 최장 응답 시간", s.responses ? ms(s.average) + " · " + ms(s.longest) : "측정 대기");
                    if (s.responses > 1) line("요청 95%가 끝난 시간", ms(s.p95) + " 이내");
                    if (s.failed)
                        line("시간 초과 · 서버 요청 제한(429)", [s.timedOut, s.limited].map(count).join(" · "));
                    if (s.responses > 1) note("취소 요청 제외 · 95% 기준은 최근 최대 200건");
                }
                const total = s.cacheHits + s.cacheMisses + s.joined;
                if (total) {
                    heading("중복 요청 줄이기", "공유 조회 " + count(total));
                    line("저장한 결과 재사용", count(s.cacheHits));
                    line("진행 중인 요청 공유", count(s.joined));
                    line("새 요청 없이 처리한 비율", number(((s.cacheHits + s.joined) / total) * 100) + "%");
                }
                heading("이 탭이 받은 데이터", "크기를 확인한 응답만");
                line("누적 다운로드", downloadTotal(s));
                line("최근 다운로드 속도", Number.isFinite(s.last.bytes) ? bytes(s.last.bytes) + "/s" : "—");
                line("크기 확인 / 전체 응답", s.support.resource ? coverage : "지원 안 됨");
                note("크기 미확인 응답·다른 탭·업로드·실시간 채팅 제외");
                if (s.fragments.length) {
                    heading("따로 집계한 영상 데이터", "영상 조각만");
                    for (const f of s.fragments) line(f.name, bytes(f.bytes));
                    note("탭 다운로드와 중복 가능");
                }
            } else if (tab === 3) {
                const view = s.media;
                const [, title, description] = headline(s);
                insight(view ? title + " · " + description : "메인 영상 없음 · 탭 반응만 표시");
                if (view) {
                    heading("메인 영상", "최근 1분 중 " + number(view.observedSeconds) + "초 측정");
                    line(
                        "버퍼링",
                        view.observedSeconds > 0
                            ? number(view.stalls.count) + "회 · 총 " + number(view.stalls.seconds) + "초"
                            : "측정 대기"
                    );
                    line(
                        "미리 받은 분량",
                        Number.isFinite(view.current.buffer) ? number(view.current.buffer) + "초" : "—"
                    );
                    line(
                        "초당 영상 프레임",
                        Number.isFinite(view.frames.fps) ? number(view.frames.fps) + " FPS" : s.mediaState
                    );
                    line(
                        "표시하지 못한 프레임",
                        view.frames.percent === null
                            ? "—"
                            : number(view.frames.dropped) + "개 · " + number(view.frames.percent) + "%"
                    );
                    if (s.live)
                        line(
                            "라이브 지연 추정",
                            Number.isFinite(view.current.delay) ? number(view.current.delay) + "초" : "측정 대기"
                        );
                }
                heading("현재 탭의 화면 반응", "측정 시작 후");
                line("최근 화면 갱신", Number.isFinite(s.last.fps) ? number(s.last.fps) + " FPS" : "측정 대기");
                line(
                    "50ms 이상 이어진 작업",
                    s.support.longtask ? number(s.longTasks) + "회" + recentCount(s.last.longTasks) : "지원 안 됨"
                );
                line("가장 오래 걸린 작업", s.longTasks ? ms(s.maxTask) : "—");
                line("작업당 50ms를 넘긴 시간 합계", s.support.longtask ? ms(s.blocking) : "—");
                line(
                    "입력 후 처리까지 최장 대기",
                    s.support.event ? (s.interactions ? ms(s.maxDelay) : "기록 없음") : "지원 안 됨"
                );
                note("치지직·확장 기능 합산 · 입력 대기는 브라우저 측정분만 표시");
            } else {
                insight(
                    s.limited
                        ? "서버 요청 제한 · 잠시 후 재시도"
                        : s.timedOut
                          ? "요청 시간 초과 · 네트워크 탭에서 확인"
                          : s.failed
                            ? "요청 실패 · 네트워크 탭에서 확인"
                            : "‘진단 복사’로 현재 측정값 복사"
                );
                heading("진단 요약", "현재 탭 · " + time(s.elapsed));
                line("실패한 확장 요청", count(s.failed));
                line("서버 요청 제한 (429)", count(s.limited));
                line("확장 작업 중 가장 긴 시간", s.tasks ? ms(Math.max(...s.features.map((f) => f.max))) : "—");
                line("크기를 모르는 응답", s.support.resource ? count(s.resources - s.measured) : "지원 안 됨");
                heading("확장 저장소", "Chrome 프로필 · 열 때 조회");
                line("로컬 데이터", bytes(s.local));
                line("동기화 데이터", bytes(s.sync));
                note("시청 기록 DB·실행 메모리 제외");
                heading("측정 범위");
                note("현재 탭만 측정 · 탭 숨김 시 일시정지 · 모니터 종료 시 기록 삭제");
                note("진단 복사 범위는 기능명과 집계 수치로 한정");
            }
            return data;
        }
        const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
        function clearFeatureChanges() {
            const table = find(".features table");
            if (!table) return;
            table.removeAttribute("data-ready");
            for (const cell of table.querySelectorAll(".changed")) cell.classList.remove("changed");
        }
        const sortByTab = { 1: { key: "work", descending: true }, 2: { key: "requests", descending: true } };
        let grouped = true,
            foldAll = false;
        const foldOverrides = new Map();
        const folded = (name) => foldOverrides.get(name) ?? foldAll;
        function refreshTable(fromTop = true) {
            hideFeatureTip();
            clearFeatureChanges();
            renderDetails(current);
            if (fromTop) find("main").scrollTop = 0;
        }
        function renderTableHead(table, labels) {
            const sort = sortByTab[tab];
            const keys = tab === 1 ? ["name", "work", "max", "calls", "requests"] : ["name", "requests", "failed"];
            if (!table.tHead) {
                const header = table.createTHead().insertRow();
                labels.forEach((label, i) => {
                    const key = keys[i];
                    const th = node("th");
                    th.scope = "col";
                    const button = node("button", label, "sort");
                    button.type = "button";
                    button.addEventListener("click", () => {
                        sort.descending = sort.key === key ? !sort.descending : key !== "name";
                        sort.key = key;
                        refreshTable();
                    });
                    th.append(button);
                    header.append(th);
                });
                table.createTBody();
            }
            const direction = sort.descending ? "descending" : "ascending";
            const selected = table.tHead.rows[0].cells[keys.indexOf(sort.key)];
            if (selected.getAttribute("aria-sort") === direction) return;
            table.dataset.sort = sort.key;
            for (const th of table.tHead.rows[0].cells) {
                if (th === selected) th.setAttribute("aria-sort", direction);
                else th.removeAttribute("aria-sort");
                const nextDesc = th === selected ? !sort.descending : th.cellIndex !== 0;
                th.firstChild.title = th.textContent + (nextDesc ? " 내림차순 정렬" : " 오름차순 정렬");
            }
        }
        function createTableControls(table) {
            table.setAttribute("aria-label", "기능별 확장 지연과 요청 · 측정 시작 후 누적");
            const tools = node("div", null, "viewModes");
            const byGroup = node("button", "분류별", "byGroup");
            const flat = node("button", "전체 순위", "flat");
            const toggleAll = node("button", null, "toggleAll");
            for (const button of [byGroup, flat, toggleAll]) button.type = "button";
            tools.append(byGroup, flat, toggleAll);
            table.createCaption().append(tools);
            for (const button of [byGroup, flat])
                button.addEventListener("click", () => {
                    if (grouped === (button === byGroup)) return;
                    grouped = button === byGroup;
                    refreshTable();
                });
            toggleAll.addEventListener("click", () => {
                foldAll = toggleAll.dataset.action === "fold";
                foldOverrides.clear();
                refreshTable();
            });
            const finishChange = (event) => {
                if (event.animationName === "value-change") event.target.classList.remove("changed");
            };
            table.addEventListener("animationend", finishChange);
            table.addEventListener("animationcancel", finishChange);
        }
        function syncTableControls(table, rows) {
            if (!table.caption) createTableControls(table);
            const [byGroup, flat, toggleAll] = table.caption.firstChild.children;
            if (byGroup.getAttribute("aria-pressed") !== String(grouped)) {
                byGroup.setAttribute("aria-pressed", String(grouped));
                flat.setAttribute("aria-pressed", String(!grouped));
                table.toggleAttribute("data-grouped", grouped);
                toggleAll.hidden = !grouped;
            }
            if (!grouped) return;
            toggleAll.disabled = !rows.length;
            const canFold = !rows.length || rows.some((group) => !folded(group.name));
            const action = canFold ? "fold" : "unfold";
            if (toggleAll.dataset.action !== action) {
                toggleAll.dataset.action = action;
                toggleAll.innerHTML = icon(action) + (canFold ? "전체 접기" : "전체 펼치기");
            }
        }
        function createFeatureRow(name, group) {
            const tr = node("tr", null, group ? "group" : "item");
            tr.dataset.name = name;
            const label = node("th");
            label.scope = "row";
            if (group) {
                const button = node("button");
                button.type = "button";
                button.innerHTML = icon("next");
                button.append(node("span", name), node("small"));
                button.addEventListener("click", () => {
                    foldOverrides.set(name, !folded(name));
                    refreshTable(false);
                });
                label.append(button);
            } else {
                const portion = node("div", null, "portion");
                const track = node("div", null, "track");
                track.append(node("i"));
                portion.append(track, node("small"));
                label.append(featureLabel(name), portion);
            }
            tr.append(label);
            for (let i = 0; i < 4; i++) tr.insertCell().append(node("span"));
            return tr;
        }
        function renderFeatureTable(table, rows, total) {
            syncTableControls(table, rows);
            const body = table.tBodies[0];
            // Preserve each row across rank changes so only actual measurements flash.
            const previous = new Map(Array.from(body.rows, (tr) => [tr.className + ":" + tr.dataset.name, tr]));
            const flash = table.hasAttribute("data-ready") && !document.hidden && !reducedMotion?.matches;
            let index = 0;
            function renderRow({ name, work, max, calls, requests, members }) {
                const key = (members ? "group:" : "item:") + name;
                const tr = previous.get(key) || createFeatureRow(name, !!members);
                previous.delete(key);
                if (body.rows[index] !== tr) {
                    if (tr.parentNode === body && body.moveBefore) body.moveBefore(tr, body.rows[index] || null);
                    else body.insertBefore(tr, body.rows[index] || null);
                }
                index++;
                if (members) {
                    const button = tr.cells[0].firstChild;
                    const expanded = String(!folded(name));
                    if (button.getAttribute("aria-expanded") !== expanded)
                        button.setAttribute("aria-expanded", expanded);
                    set(button.lastChild, number(members.length) + "개");
                } else {
                    const portion = tr.cells[0].lastChild;
                    portion.hidden = !calls || !total;
                    if (!portion.hidden) {
                        set(portion.lastChild, share(work, total));
                        portion.firstChild.firstChild.style.width = (100 * work) / total + "%";
                    }
                }
                const values = [
                    calls ? durationValue(work) : "—",
                    calls ? durationValue(max) : "—",
                    number(calls),
                    number(requests),
                ];
                for (const [i, value] of values.entries()) {
                    const cell = tr.cells[i + 1];
                    const badge = cell.firstChild;
                    if (badge.textContent === value) continue;
                    const zero = value === "0" || value === "—";
                    cell.classList.toggle("zero", zero);
                    badge.classList.toggle("changed", flash && !zero && (!members || folded(name)));
                    set(badge, value);
                }
            }
            for (const row of rows) {
                renderRow(row);
                if (row.members && !folded(row.name)) row.members.forEach(renderRow);
            }
            for (const row of previous.values()) row.remove();
            if (!table.hasAttribute("data-ready")) table.setAttribute("data-ready", "");
        }
        function renderTable(table, labels, features, total) {
            renderTableHead(table, labels);
            const rows = root.resourceMonitorModel.rankFeatures(features, sortByTab[tab], tab === 1 && grouped);
            if (tab === 1) return renderFeatureTable(table, rows, total);
            const body = table.tBodies[0];
            while (body.rows.length > rows.length) body.deleteRow(-1);
            for (const [i, row] of rows.entries()) {
                const tr = body.rows[i] || body.insertRow();
                if (!tr.cells.length) {
                    tr.insertCell().append(featureLabel(row.name));
                    tr.insertCell();
                    tr.insertCell();
                }
                set(tr.cells[0].firstChild, row.name);
                set(tr.cells[1], number(row.requests));
                set(tr.cells[2], number(row.failed));
            }
            table.hidden = !rows.length;
        }
        function renderDetails(s) {
            const list = find(".details");
            const data = details(s);
            while (list.children.length > data.length) list.lastChild.remove();
            for (const [i, [kind, key, value]] of data.entries()) {
                let row = list.children[i];
                if (row?.className !== kind) {
                    const next = node(kind === "p" ? "p" : kind === "table" ? "table" : "div", null, kind);
                    if (row) row.replaceWith(next);
                    else list.append(next);
                    row = next;
                }
                if (kind === "table") renderTable(row, key, value, s.work);
                else if (kind === "p" || kind === "insight") set(row, key);
                else {
                    if (!row.children.length)
                        row.append(node(kind === "heading" ? "h3" : "span"), node(kind === "heading" ? "small" : "b"));
                    set(row.firstChild, key);
                    set(row.lastChild, value);
                }
            }
        }
        function renderSummary(s) {
            const [symbol, title, description] = headline(s);
            if (summary.dataset.symbol !== symbol) {
                summary.dataset.symbol = symbol;
                summary.firstChild.innerHTML = icon(symbol);
            }
            set(summary.querySelector("b"), title);
            set(summary.querySelector("small"), description);
        }
        function render(s) {
            current = s;
            const mini = box.classList.contains("compact");
            const { work, fps } = s.last;
            if (mini) {
                const values = [
                    fps == null ? "—" : number(fps) + " FPS",
                    work == null ? "—" : durationValue(work) + "ms/초",
                    number(s.requests),
                ];
                all(".mini b").forEach((el, i) => set(el, values[i]));
                return;
            }
            set(find(".status"), time(s.elapsed));
            if (tab !== 0) renderDetails(s);
            else {
                renderSummary(s);
                const partial = s.measured < s.resources;
                const values = [durationValue(work), number(fps), number(s.requests), downloadTotal(s)];
                cards.forEach((btn, i) => set(btn.querySelector("b"), values[i]));
                set(cards[2].querySelector("small"), s.failed ? "건 중 " + number(s.failed) + "건 실패" : "건 누적");
                cards[2].classList.toggle("failed", s.failed > 0);
                cards[3].classList.toggle("partial", partial);
                cards[3].classList.toggle("unavailable", !s.measured);
                set(
                    cards[3].querySelector("small"),
                    s.measured ? (partial ? "일부 집계" : "누적") : s.resources ? number(s.resources) + "건" : ""
                );
                drawGraph(s);
            }
            positionFeatureTip();
        }
        function choose(index) {
            hideFeatureTip();
            clearProbe();
            tab = index;
            navigation.forEach((b, i) => b.setAttribute("aria-pressed", String(i === index)));
            find(".overview").hidden = tab !== 0;
            find("main").classList.toggle("features", tab === 1);
            find(".details").hidden = tab === 0;
            find(".details").replaceChildren();
            find("main").scrollTop = 0;
            if (current) render(current);
        }
        function chooseMetric(index) {
            hideFeatureTip();
            clearProbe();
            metric = index;
            cards.forEach((b, i) => b.setAttribute("aria-pressed", String(i === index)));
            if (current) drawGraph(current);
        }
        function clearCopy() {
            revision++;
            clearTimeout(noticeTimer);
            status.textContent = "";
            manual.hidden = true;
            manual.value = "";
        }
        async function copy(event) {
            if (!event.isTrusted || !current) return;
            clearCopy();
            const task = revision;
            const s = current;
            const text = [
                "치즈 스패너 · 현재 탭 " + time(s.elapsed),
                "확장 작업 " + number(s.tasks) + "회 / " + ms(s.work),
                "확장 요청 " +
                    s.requests +
                    "건 (실패 " +
                    s.failed +
                    ", 시간 초과 " +
                    s.timedOut +
                    ", 429 " +
                    s.limited +
                    ", 취소 " +
                    s.canceled +
                    ")",
                "평균 응답 " + ms(s.average) + " · 95백분위 " + ms(s.p95),
                "탭 수신량 관측분 " +
                    (s.measured ? bytes(s.transferred) : "측정 불가") +
                    " (" +
                    s.measured +
                    "/" +
                    s.resources +
                    ")",
                "화면 " +
                    number(s.last.fps) +
                    " FPS · 긴 작업 " +
                    (s.support.longtask ? s.longTasks + "건" : "—") +
                    " · 최대 입력 대기 " +
                    (s.interactions ? ms(s.maxDelay) : "—"),
                ...(s.media
                    ? [
                          "영상 " +
                              number(s.media.frames.fps) +
                              " FPS · 프레임 누락 " +
                              number(s.media.frames.percent) +
                              "%",
                      ]
                    : []),
                ...s.features.map(
                    (f) =>
                        f.name +
                        "  " +
                        ms(f.work) +
                        " / " +
                        f.calls +
                        "회 / 요청 " +
                        f.requests +
                        "건 / 실패 " +
                        f.failed +
                        "건"
                ),
            ].join("\n");
            try {
                await navigator.clipboard.writeText(text);
                if (task !== revision || !host.isConnected) return;
                status.textContent = "복사 완료";
                noticeTimer = setTimeout(() => {
                    status.textContent = "";
                }, 2200);
            } catch {
                if (task !== revision || !host.isConnected) return;
                manual.value = text;
                manual.hidden = false;
                manual.focus();
                manual.select();
                find("main").scrollTop = find("main").scrollHeight;
                status.textContent = "직접 복사";
            }
        }
        navigation.forEach((b, i) => b.addEventListener("click", () => choose(i)));
        function openDetail(index) {
            choose(index);
            navigation[index].focus({ preventScroll: true });
        }
        summary.addEventListener("click", () => openDetail(3));
        more.addEventListener("click", () => openDetail(metrics[metric].tab));
        cards.forEach((b, i) => b.addEventListener("click", () => chooseMetric(i)));
        choose(0);
        chooseMetric(0);
        const miniButton = find(".miniButton");
        find("select").addEventListener("change", () => {
            hideFeatureTip();
            clearProbe();
            if (current) drawGraph(current);
        });
        miniButton.addEventListener("click", toggle);
        find(".copy").addEventListener("click", copy);
        find(".close").addEventListener("click", close);
        find(".reset").addEventListener("click", (event) => {
            if (!event.isTrusted) return;
            clearCopy();
            reset();
            status.textContent = "초기화 완료";
            noticeTimer = setTimeout(() => {
                status.textContent = "";
            }, 1800);
        });
        return {
            host,
            render,
            noteRequests,
            clearActivity() {
                hideFeatureTip();
                clearProbe();
                finishBurst();
                clearFeatureChanges();
            },
            handles: all(".title,.mini"),
            size: find(".size"),
            focus: () => find(".title").focus({ preventScroll: true }),
            setMini(mini) {
                hideFeatureTip();
                clearProbe();
                clearFeatureChanges();
                box.classList.toggle("compact", mini);
                miniButton.innerHTML = icon(mini ? "expand" : "mini");
                miniButton.title = mini ? "크게 보기" : "미니 모드";
                miniButton.setAttribute("aria-label", miniButton.title);
                if (current) render(current);
            },
            destroy() {
                hideFeatureTip();
                clearProbe();
                finishBurst();
                clearCopy();
                host.remove();
                current = null;
            },
        };
    }
    root.resourceMonitorView = Object.freeze({ create, activity: icon("pulse") });
})();
