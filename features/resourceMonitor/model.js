/** Per-tab aggregates. Only extension-defined labels and numeric observations enter a snapshot. */
(() => {
    "use strict";
    const root = window.CheeseSpanner;
    const MAX_POINTS = 1800;
    const MAX_LATENCIES = 200;

    const catalog = new Map();
    for (const [category, entries] of Object.entries({
        "재생·화질": {
            "재생 조작": "구간 이동·빨리감기 제어",
            "자동 화질": "입장·설정 저장 시 선호 화질 적용",
            "화질 안내": "고화질 설치 안내에서 기본 화질 선택",
            "재생 오류 복구": "일시적 재생 오류 시 새로고침",
            "시청 안내": "광고 차단 안내 팝업 닫기",
            타임머신: "되감기 후 실시간 대비 지연 표시",
            "스트림 정보": "해상도·FPS·버퍼·지연 표시",
            "볼륨 표시": "음량 표시·소리 조절",
            "방송 시각": "라이브 시작 시각 표시(KST)",
            "라이브 멀티뷰": "여러 라이브 동시 재생·배치",
        },
        다시보기: {
            "다시보기 시각": "현재 장면의 실제 방송 시각 표시",
            "이어보기 핀": "라이브 시청 종료 지점 표시",
            "다시보기 멀티뷰": "방송 시각에 맞춰 다시보기 동시 재생",
            "다시보기 상세 · 공용": "방송 시각 등 다시보기 정보 조회",
            "댓글 조회 · 공용": "댓글 탭·영상 검색용 댓글 조회",
        },
        채팅: {
            "채팅 도구": "채팅 모아보기·문구 숨김 등 처리",
            "채팅 멀티뷰": "여러 채널 채팅 동시 표시",
            "채팅 입력창": "입력창 자동 숨김·표시",
            "채팅 시각": "닉네임 옆에 작성 시각 표시",
            "내 채팅 강조": "다시보기에서 내 채팅 강조",
            "채널 채팅 링크": "채널에 라이브 채팅 바로가기 추가",
        },
        "화면·효과": {
            "화면 밝기": "메인 영상 밝기 조절",
            "화면 확대": "커서 중심 확대·화면 이동",
            "넓은 화면": "입장 시 넓은 화면 전환",
            "앰비언트 효과": "영상 색 확산 · 플레이어에서 꺼도 설정 스위치 유지",
            "패널 조절": "채팅·댓글·사이드바 크기 및 위치 조절",
            "상단 배치": "배너 높이에 맞춰 상단 위치 보정",
            사이드바: "항목 숨김·채널 고정·정렬",
        },
        "방송 탐색": {
            "방송 목록": "방송 검색·필터·시청자 수 집계",
            "영상 검색": "다시보기 제목·댓글 검색",
            "방송 시간 통계": "평균 방송 시간·월별 달력 집계",
            미리보기: "방송 목록에서 라이브 미리 재생",
            "방제 이력": "팔로우한 방송의 제목 변경 기록",
        },
        "팔로잉·알림": {
            "팔로잉 목록": "채널 조회·목록 펼침 상태 복원",
            "팔로잉 폴더": "팔로잉 채널 분류·폴더 관리",
            "방송 알림 관리": "방송 시작 알림 대상 채널 관리",
            "방송 시작 감지": "방송 재개 시 자동 새로고침",
        },
        "시청·보상": {
            "시청 기록": "라이브 시청 시간·방송 정보 기록",
            "시청 활동": "라이브에서 내 채팅·후원 확인",
            "통나무 보상": "수령 가능한 보상 자동 받기",
        },
        "캡처·녹화": {
            "화면 캡처": "현재 장면 이미지 저장·복사",
            녹화: "영상 녹화·파일 저장",
            "미디어 파일명": "파일 이름에 쓸 방송 정보 조회",
        },
        기타: { "기타 조회": "기능 구분이 없는 데이터 요청" },
    })) {
        for (const [name, description] of Object.entries(entries)) catalog.set(name, { category, description });
    }
    const describeFeature = (name) => catalog.get(name)?.description;

    // Sort copies only. Charts and copied diagnostics keep the original per-feature measurements.
    const byName = new Intl.Collator("ko-KR", { numeric: true }).compare;
    function rankFeatures(features, { key, descending }, grouped = false) {
        const direction = descending ? -1 : 1;
        function compare(a, b) {
            if (key === "name") return direction * byName(a.name, b.name);
            // A request-only feature has no work measurement. Keep the dash last in either direction.
            if ((key === "work" || key === "max") && Boolean(a.calls) !== Boolean(b.calls)) return a.calls ? -1 : 1;
            return direction * (a[key] - b[key]) || byName(a.name, b.name);
        }
        if (!grouped) return [...features].sort(compare);
        const groups = new Map();
        for (const feature of features) {
            const name = catalog.get(feature.name)?.category || "기타";
            if (!groups.has(name)) groups.set(name, { name, work: 0, max: 0, calls: 0, requests: 0, members: [] });
            const group = groups.get(name);
            group.work += feature.work;
            group.max = Math.max(group.max, feature.max);
            group.calls += feature.calls;
            group.requests += feature.requests;
            group.members.push(feature);
        }
        for (const group of groups.values()) group.members.sort(compare);
        return [...groups.values()].sort(compare);
    }

    function create(now) {
        const rows = new Map();
        const fragments = new Map();
        const intervalRequests = new Map();
        const previousWork = new Map();
        const samples = [];
        const durations = [];
        const stats = {
            requests: 0,
            pending: 0,
            failed: 0,
            canceled: 0,
            limited: 0,
            timedOut: 0,
            responses: 0,
            latency: 0,
            longest: 0,
            cacheHits: 0,
            joined: 0,
            cacheMisses: 0,
            tasks: 0,
            work: 0,
            mutations: 0,
            chat: 0,
            resources: 0,
            measured: 0,
            transferred: 0,
            longTasks: 0,
            blocking: 0,
            maxTask: 0,
            interactions: 0,
            maxDelay: 0,
        };
        let epoch = 0;
        let active = false;
        let previous = 0;
        let elapsed = 0;
        let baseline;
        let parent = null;
        let gap = false;

        function feature(name = "기타 조회") {
            if (!rows.has(name))
                rows.set(name, { name, calls: 0, work: 0, max: 0, requests: 0, failed: 0, mutations: 0 });
            return rows.get(name);
        }

        function task(name, mutations = 0) {
            if (!active) return;
            const outer = parent;
            const current = { start: now(), nested: 0 };
            parent = current;
            return () => {
                if (parent !== current) return;
                parent = outer;
                const duration = Math.max(0, now() - current.start);
                if (outer) outer.nested += duration;
                const work = Math.max(0, duration - current.nested);
                const row = feature(name);
                row.calls++;
                row.work += work;
                row.max = Math.max(row.max, work);
                row.mutations += mutations;
                stats.tasks++;
                stats.mutations += mutations;
                stats.work += work;
            };
        }

        function request(name) {
            if (!active) return;
            const started = now();
            const generation = epoch;
            const row = feature(name);
            row.requests++;
            intervalRequests.set(row.name, (intervalRequests.get(row.name) || 0) + 1);
            stats.requests++;
            stats.pending++;
            let done = false;
            return (result) => {
                if (done || generation !== epoch) return;
                done = true;
                stats.pending--;
                if (result === "cancel") {
                    stats.canceled++;
                    return;
                }
                if (result !== "ok") {
                    row.failed++;
                    stats.failed++;
                    if (result === "limit") stats.limited++;
                    if (result === "timeout") stats.timedOut++;
                }
                const duration = Math.max(0, now() - started);
                stats.latency += duration;
                stats.responses++;
                stats.longest = Math.max(stats.longest, duration);
                if (durations.length >= MAX_LATENCIES) durations.shift();
                durations.push(duration);
            };
        }

        function cache(reused, settled) {
            if (!active) return;
            if (!reused) stats.cacheMisses++;
            else if (settled) stats.cacheHits++;
            else stats.joined++;
        }

        function fragment(label, bytes) {
            if (!active || !Number.isSafeInteger(bytes) || bytes <= 0) return;
            if (!/^보조 [1-5]$|^미리보기$/.test(label)) return;
            fragments.set(label, (fragments.get(label) || 0) + bytes);
        }

        function observe(entry) {
            if (!active) return;
            if (entry.entryType === "resource") {
                if (!/^https?:/.test(entry.name)) return;
                stats.resources++;
                // A zero transferSize with no exposed body is ambiguous (e.g. missing Timing-Allow-Origin).
                const bytes = entry.transferSize;
                if (Number.isFinite(bytes) && (bytes > 0 || (bytes === 0 && entry.decodedBodySize > 0))) {
                    stats.measured++;
                    stats.transferred += bytes;
                }
            } else if (entry.entryType === "longtask" && entry.duration >= 50) {
                stats.longTasks++;
                stats.blocking += entry.duration - 50;
                stats.maxTask = Math.max(stats.maxTask, entry.duration);
            } else if (entry.entryType === "event" && entry.processingStart >= entry.startTime) {
                stats.interactions++;
                stats.maxDelay = Math.max(stats.maxDelay, entry.processingStart - entry.startTime);
            }
        }

        function resume() {
            if (active) return;
            active = true;
            previous = now();
            baseline = { ...stats };
        }

        function pause() {
            if (!active) return;
            elapsed += Math.max(0, now() - previous);
            active = false;
            epoch++;
            stats.pending = 0;
            intervalRequests.clear();
            for (const row of rows.values()) previousWork.set(row.name, row.work);
            parent = null;
            gap = true;
        }

        function sample(frames) {
            if (!active) return;
            const at = now();
            const ms = at - previous;
            if (ms < 1) return;
            previous = at;
            elapsed += ms;
            const rate = 1000 / ms;
            const unknown = stats.resources - stats.measured > baseline.resources - baseline.measured;
            const bytes = stats.transferred - baseline.transferred;
            // Keep the breakdown aligned with the chart, without adding measurements to hot callbacks.
            const workFeatures = [];
            for (const row of rows.values()) {
                const delta = row.work - (previousWork.get(row.name) || 0);
                if (delta > 0) workFeatures.push([row.name, delta]);
                previousWork.set(row.name, row.work);
            }
            samples.push({
                at: elapsed,
                gap: gap || ms > 2500,
                work: (stats.work - baseline.work) * rate,
                workFeatures,
                duration: ms,
                fps: Number.isFinite(frames) && frames > 0 ? Math.round(frames * rate) : null,
                bytes: !stats.measured || (!bytes && unknown) ? null : bytes * rate,
                requests: (stats.requests - baseline.requests) * rate,
                requestCount: stats.requests - baseline.requests,
                requestFeatures: intervalRequests.size
                    ? Array.from(intervalRequests).sort((a, b) => b[1] - a[1])
                    : null,
                longTasks: stats.longTasks - baseline.longTasks,
                chat: stats.chat - baseline.chat,
            });
            intervalRequests.clear();
            if (samples.length > MAX_POINTS) samples.splice(0, samples.length - MAX_POINTS);
            baseline = { ...stats };
            gap = false;
        }

        function read() {
            const sorted = [...durations].sort((a, b) => a - b);
            return {
                ...stats,
                elapsed,
                average: stats.responses ? stats.latency / stats.responses : null,
                p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
                features: Array.from(rows.values(), (item) => ({ ...item })).sort(
                    (a, b) => b.work - a.work || b.requests - a.requests
                ),
                fragments: Array.from(fragments, ([name, bytes]) => ({ name, bytes })),
                samples: samples.slice(),
                last: gap ? {} : samples.at(-1) || {},
            };
        }

        return {
            resume,
            pause,
            observe,
            sample,
            read,
            get requestCount() {
                return stats.requests;
            },
            hooks: {
                request,
                task,
                cache,
                fragment,
                chatRow() {
                    if (active) stats.chat++;
                },
            },
        };
    }

    root.resourceMonitorModel = Object.freeze({ create, rankFeatures, describeFeature });
})();
