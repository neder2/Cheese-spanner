// 패키지 로컬 자료만 제공하며 설치 버전과 정확히 일치해야 한다.
(() => {
    const guides = Object.freeze({
        "1.4.1": Object.freeze({
            version: "1.4.1",
            title: "새 기능",
            summary: "크기 조절·시청기록 백업 및 불러오기.",
            cards: Object.freeze([
                Object.freeze({
                    id: "panel-width",
                    title: "채팅창·사이드바 크기 조절",
                    summary: "경계 드래그로 조절, 더블클릭으로 초기화.",
                    instructions: Object.freeze(["경계 드래그로 조절, 더블클릭으로 초기화."]),
                    target: "panels",
                    settingsTarget: "panels",
                }),
                Object.freeze({
                    id: "history-backup",
                    title: "시청기록 백업 및 불러오기",
                    summary: "",
                    instructions: Object.freeze([]),
                    target: "history",
                    settingsTarget: "history",
                }),
            ]),
        }),
        "1.4.2": Object.freeze({
            version: "1.4.2",
            title: "새 기능",
            summary: "카테고리 제외 추가.",
            cards: Object.freeze([
                Object.freeze({
                    id: "category-exclusions",
                    title: "카테고리 제외",
                    summary: "전체 방송 탐색에서 사용. 우측 + 제외 추가. 방송 목록 검색·필터를 켜야 작동.",
                    instructions: Object.freeze([
                        "전체 방송 탐색에서 사용. 우측 + 제외 추가. 방송 목록 검색·필터를 켜야 작동.",
                    ]),
                    target: "categories",
                    settingsTarget: "categories",
                }),
            ]),
        }),
        // 앰비언트 설정에는 기존 이동 목적지가 없어 카드 없이 요약 한 줄만 보여준다.
        "1.4.3": Object.freeze({
            version: "1.4.3",
            title: "새 기능",
            summary: "앰비언트 효과 추가. 설정 → 플레이어에서 켜고, 플레이어 톱니바퀴에서 세기 조절.",
            cards: Object.freeze([]),
        }),
        // 2026-10-13 사용자 확정 문구. 폴더·채팅 멀티뷰는 기본 꺼짐이라 켜는 곳을, 방제 기록은 보는 곳을 알린다.
        // 세 기능에는 기존 이동 목적지가 없어 카드 없이 요약 한 줄만 보여준다.
        "1.4.4": Object.freeze({
            version: "1.4.4",
            title: "새 기능",
            summary: "팔로잉 폴더·채팅 멀티뷰 추가(설정에서 켜기). 팔로잉 방제를 자동으로 모아 팔로잉 화면에서 확인.",
            cards: Object.freeze([]),
        }),
        // 2026-10-21 사용자 확정 문구(마침표 없이 반점으로 구분). 디자인 통일은 보면 알 수 있어 넣지 않았다.
        // 방송 목록 필터의 이동 목적지(categories)는 있지만 사용자가 카드 없는 요약 한 줄을 골랐다.
        "1.4.5": Object.freeze({
            version: "1.4.5",
            title: "새 기능",
            summary:
                "방송 목록 필터 개선(이상·이하·범위, 보고 와도 유지), 방송 화면 제목 옆에서 이전 방제 확인, 다시보기에서 내 채팅 강조",
            cards: Object.freeze([]),
        }),
        // 2026-10-28 사용자 확정 문구(추천 A안에 버그 수정 한마디를 더함, 1.4.5처럼 반점으로만 구분).
        // 시작·종료 시각은 기본 켜짐이라 켜는 곳 대신 보이는 자리를 알리고, 방송 알림 수정은 버그 수정에 묶었다.
        "1.4.6": Object.freeze({
            version: "1.4.6",
            title: "새 기능",
            summary: "다시보기 조회수 옆 날짜 자리에 방송 시작·종료 시각 표시, 각종 버그 수정",
            cards: Object.freeze([]),
        }),
        "1.4.7": Object.freeze({
            version: "1.4.7",
            title: "새 기능",
            summary:
                "영상 녹화 기능 추가 (기본 꺼짐), 채팅 문구 숨기기(기본 켜짐) · 채팅창 우측 상단 ⋮ 에서 설정, 후원 메시지 숨기기(기본 꺼짐) · 설정 → 채팅, 각종 버그 수정",
            cards: Object.freeze([]),
        }),
        "1.4.8": Object.freeze({
            version: "1.4.8",
            title: "새 기능",
            summary:
                "다시보기 멀티뷰 추가(기본 꺼짐 · 설정 → 플레이어), 채팅·댓글 분할 보기(설정 → 다시보기), 채팅 닉네임 숨기기(기본 꺼짐 · 설정 → 채팅), 방송 목록 등급 필터 추가, 라이브 자동 배속 방지(기본 켜짐)",
            cards: Object.freeze([]),
        }),
        "1.4.9": Object.freeze({
            version: "1.4.9",
            title: "새 기능",
            summary:
                "다시보기 댓글 챕터(영상 아래 댓글 ⋯ → 챕터 추가), 채팅 모아보기 새 메시지 선, 멀티뷰 빈 하단 접기, 방송 태그 제외, 스트림 진단 복사",
            cards: Object.freeze([]),
        }),
        "1.5.0": Object.freeze({
            version: "1.5.0",
            title: "새 기능",
            summary:
                "화면 캡쳐(기본 꺼짐), 라이브 멀티뷰 구성 저장, 방송 알림 빠른 대기, 미니 플레이어 컴프레서 녹화 유지, 버그 수정",
            cards: Object.freeze([]),
        }),
        "1.5.1": Object.freeze({
            version: "1.5.1",
            title: "새 기능",
            summary:
                "팔로잉 채널 정렬(온라인 포함 선택), 영상 밝기 조절(기본 꺼짐), 채팅 입력창 자동 숨기기(기본 꺼짐), 컴프레서 출력 볼륨 최대 300%, 재생 오류 시 자동 새로고침, 이모티콘 표시 및 UI 개선",
            cards: Object.freeze([]),
        }),
        "1.5.2": Object.freeze({
            version: "1.5.2",
            title: "새 기능",
            summary:
                "다시보기 재생바 생방송 이어보기 핀 표시(기본 켜짐), HEVC 송출 방송 1080p·720p 화질 적용 수정, 스트림 정보에 영상 코덱(HEVC 여부) 표시 추가, 채팅 입력창 자동 숨기기 안정화",
            cards: Object.freeze([]),
        }),
        "1.5.3": Object.freeze({
            version: "1.5.3",
            title: "업데이트 안내",
            summary: "시청 중 입력 지연 개선, 각종 버그 수정 및 안정화",
            cards: Object.freeze([]),
        }),
        "1.5.4": Object.freeze({
            version: "1.5.4",
            title: "업데이트 안내",
            summary: "간단한 UI 수정",
            cards: Object.freeze([]),
        }),
        "1.5.5": Object.freeze({
            version: "1.5.5",
            title: "업데이트 안내",
            summary:
                "볼륨 최대치 조절(기본 꺼짐 · 설정 → 소리 → 볼륨), 시청 기록 삭제 오류 수정, 월간 방송 시간 집계 개선",
            cards: Object.freeze([]),
        }),
        "1.5.6": Object.freeze({
            version: "1.5.6",
            title: "업데이트 안내",
            summary:
                "설정 → 채팅에서 라이브·다시보기 모아보기 켜기, 톱니바퀴에서 수집 배지 선택, 다시보기 공유 메뉴에 ‘현재 시간 링크 복사’ 추가, 입장 시 자동 넓은 화면, 상단 리소스 모니터, 자동 탭 열기 시 방송 창으로 전환",
            cards: Object.freeze([]),
        }),
    });
    globalThis.CheeseSpannerUpdateGuide = Object.freeze({
        MESSAGE_TYPE: "cheese-spanner:update-guide",
        STORAGE_KEY: globalThis.CheeseSpannerLegacyIdentifiers.local.updateGuide,
        OPTION_KEY: "updateGuideEnabled",
        FIRST_VERSION: "1.4.1",
        PROTOCOL: 1,
        guides,
        getGuide(version) {
            return typeof version === "string" && Object.hasOwn(guides, version) ? guides[version] : null;
        },
    });
})();
