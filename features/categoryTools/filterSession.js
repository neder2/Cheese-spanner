(() => {
    const LIST_FILTER_SESSION_KEY = globalThis.CheeseSpannerLegacyIdentifiers.siteSession.listFilters;
    const { readListFilterSession, writeListFilterRoute } = CheeseSpanner.categoryToolsFilterModel;
    function readStoredListFilters() {
        try {
            return readListFilterSession(window.sessionStorage.getItem(LIST_FILTER_SESSION_KEY));
        } catch (_) {
            return null;
        }
    }

    // 사용자가 조건을 바꿨을 때만 지금 목록 주소의 기록을 고친다. 경로 이동·도구 해제·기능 OFF 같은
    // 자동 초기화는 기록을 지우지 않는다. 저장소를 쓸 수 없으면 이 문서의 메모리 조건만으로 계속 동작한다.
    function save(key, conditions) {
        const stored = readStoredListFilters();
        if (!stored) return;
        try {
            const next = writeListFilterRoute(stored, key, conditions, Date.now());
            window.sessionStorage.setItem(LIST_FILTER_SESSION_KEY, JSON.stringify(next));
        } catch (_) {
            // 용량·차단 오류는 화면 조건을 바꾸지 않는다.
        }
    }

    function read(key) {
        return readStoredListFilters()?.routes?.[key];
    }
    CheeseSpanner.categoryToolsFilterSession = Object.freeze({ save, read });
})();
