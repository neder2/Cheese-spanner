/**
 * 워커 전용. 기존 치지직 문서의 팔로잉 폴더에 새 확장 연결이 필요할 때만 패키지 파일을 주입한다.
 */
(() => {
    "use strict";

    const SITE = "https://chzzk.naver.com/";
    const FILES = [
        "shared/settings.js",
        "shared/legacyIdentifiers.js",
        "shared/data/dateTime.js",
        "shared/data/titleHistory.js",
        "shared/data/request.js",
        "shared/data/requestCache.js",
        "shared/data/comments.js",
        "shared/data/watchHistoryReader.js",
        "shared/data/watchRanges.js",
        "shared/data.js",
        "shared/selectors.js",
        "content.js",
        "shared/uiTheme.js",
        "shared/followingFolders.js",
        "features/followingFolders/dragController.js",
        "features/followingFolders/headerView.js",
        "features/followingFolders/menuView.js",
        "features/followingFolders/pickerView.js",
        "features/followingFolders.js",
    ];

    // 페이지가 지정한 경로를 사용하지 않고 패키지에 고정한 순서에서 준비된 공용부만 제외한다.
    function recoveryFiles(scope) {
        return FILES.filter((file) => {
            if (file === "shared/settings.js") return !scope.settings;
            if (file === "shared/legacyIdentifiers.js") return !scope.identifiers;
            if (file.startsWith("shared/data/") || file === "shared/data.js") return !scope.data;
            if (file === "shared/selectors.js") return !scope.selectors;
            if (file === "content.js") return !scope.content;
            if (file === "shared/uiTheme.js") return !scope.theme;
            return true;
        });
    }

    // Chrome이 실행할 함수라 외부 스코프에 의존하지 않아요.
    function folderRecoveryScope() {
        if (
            location.origin !== "https://chzzk.naver.com" ||
            document.visibilityState !== "visible" ||
            document.readyState !== "complete"
        )
            return null;
        const root = globalThis.CheeseSpanner;
        if (root?.followingFoldersRuntime) {
            if (!root.followingFoldersRuntime.ready) root.followingFoldersRuntime.resume();
            return null;
        }
        return {
            settings: typeof globalThis.CheeseSpannerSettings?.getOptions === "function",
            identifiers: !!globalThis.CheeseSpannerLegacyIdentifiers?.sync,
            data: typeof root?.utils?.storageGet === "function",
            selectors: typeof root?.selectors?.queryChain === "function",
            content: typeof root?.utils?.bindFeatureOptions === "function",
            theme: typeof root?.utils?.ensureUiTheme === "function",
        };
    }

    function install(chrome) {
        const { scripting, tabs } = chrome;
        if (!scripting?.executeScript || !tabs?.onActivated) return;
        const { storageGet } = CheeseSpanner.utils;
        const pending = new Set();

        async function recover(tab) {
            const id = tab?.id;
            if (
                !Number.isInteger(id) ||
                id < 0 ||
                !tab.active ||
                tab.discarded ||
                tab.pendingUrl ||
                tab.status !== "complete" ||
                !tab.url?.startsWith(SITE) ||
                pending.has(id)
            )
                return;
            pending.add(id);
            try {
                const options = await storageGet(chrome.storage.sync, "followingFoldersEnabled");
                if (options.followingFoldersEnabled !== true) return;
                const [probe] = await scripting.executeScript({
                    target: { tabId: id, frameIds: [0] },
                    world: "ISOLATED",
                    injectImmediately: true,
                    func: folderRecoveryScope,
                });
                if (!probe?.result || typeof probe.result !== "object" || probe.frameId !== 0 || !probe.documentId)
                    return;
                // 활성화 확인 뒤 탭이 이동해도 확인했던 최상위 문서에만 주입해요.
                await scripting.executeScript({
                    target: { tabId: id, documentIds: [probe.documentId] },
                    world: "ISOLATED",
                    injectImmediately: true,
                    files: recoveryFiles(probe.result),
                });
            } catch {
                // 탭 종료·이동·사이트 접근 제한 등으로 주입할 수 없으면 다음 활성화에서 다시 확인해요.
            } finally {
                pending.delete(id);
            }
        }

        function recoverActiveTab(query) {
            return tabs.query({ ...query, active: true, url: `${SITE}*` }).then(
                ([tab]) => recover(tab),
                () => {}
            );
        }

        tabs.onActivated.addListener(({ tabId }) => tabs.get(tabId).then(recover, () => {}));
        chrome.windows?.onFocusChanged?.addListener((windowId) => {
            if (windowId >= 0) return recoverActiveTab({ windowId });
        });
        chrome.runtime.onInstalled?.addListener(({ reason }) => {
            if (reason === "install" || reason === "update") return recoverActiveTab({ lastFocusedWindow: true });
        });
    }

    globalThis.CheeseSpannerFollowingFoldersRecovery = Object.freeze({ install });
})();
