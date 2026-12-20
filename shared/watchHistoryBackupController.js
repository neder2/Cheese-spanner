/** Background-only request coordination; queue and storage capabilities are injected by the single writer. */
(() => {
    "use strict";
    const MESSAGE_TYPE = "cheese-spanner:watch-history-backup";
    const TOKEN_TTL_MS = 5 * 60 * 1000;
    const MAX_TOKENS = 8;
    // Room left for the other local writers (live-start state, new watch sessions, settings) after a restore.
    const STORAGE_HEADROOM_BYTES = 1024 * 1024;
    const messages = {
        UNTRUSTED_SENDER: "시청 기록 페이지에서 다시 시도 필요.",
        INVALID_REQUEST: "백업 요청 확인 불가. 시청 기록 페이지 다시 열기 필요.",
        INVALID_FILE: "백업 파일 형식·내용 오류.",
        UNSUPPORTED_VERSION: "미지원 백업 파일 버전.",
        LIMIT_EXCEEDED: "병합 결과가 크기·보관 한도 초과(기존 기록 미변경).",
        MIGRATION_BLOCKED:
            "기존 기록 이전 중단으로 백업 불가. 기존 원본 보존 중. 확장 프로그램 삭제·데이터 초기화 주의.",
        STORAGE_READ_FAILED: "기존 시청 기록 읽기 실패. 잠시 후 다시 시도 필요.",
        STORAGE_WRITE_FAILED: "시청 기록 저장 실패. 기존 기록 유지. 저장 공간 확인.",
        ROLLBACK_FAILED: "1.5.2 전환 처리 실패. 현재 기록 유지. 저장 공간과 세션당 시청 구간 한도(200개) 확인 필요.",
    };

    function fail(code) {
        const error = new Error(messages[code]);
        error.code = code;
        throw error;
    }
    function trustedPage(sender, runtime) {
        if (
            sender?.id !== runtime.id ||
            typeof sender.documentId !== "string" ||
            !sender.documentId ||
            sender.documentId.length > 200 ||
            (sender.frameId !== undefined && sender.frameId !== 0)
        )
            return null;
        try {
            const actual = new URL(sender.url);
            const expected = new URL(runtime.getURL("history.html"));
            if (
                actual.protocol !== expected.protocol ||
                actual.hostname !== expected.hostname ||
                actual.pathname !== expected.pathname ||
                actual.username ||
                actual.password ||
                actual.port ||
                actual.search ||
                actual.hash
            )
                return null;
            return `${actual.href}|${sender.documentId}`;
        } catch {
            return null;
        }
    }

    function validateRequest(value) {
        if (
            !value ||
            typeof value !== "object" ||
            Array.isArray(value) ||
            value.version !== 1 ||
            !["export", "preview", "import", "prepareRollback", "cancelRollback"].includes(value.action)
        )
            fail("INVALID_REQUEST");
        const allowed = [
            "type",
            "version",
            "action",
            ...(["preview", "import"].includes(value.action) ? ["backup"] : []),
            ...(value.action === "import" ? ["confirmationToken"] : []),
        ];
        if (Object.keys(value).some((key) => !allowed.includes(key))) fail("INVALID_REQUEST");
        if (
            value.confirmationToken !== undefined &&
            (typeof value.confirmationToken !== "string" || value.confirmationToken.length > 200)
        )
            fail("INVALID_REQUEST");
    }

    async function fingerprint(backup) {
        const bytes = new TextEncoder().encode(JSON.stringify(backup));
        const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
        return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    }

    function createController({
        runtime,
        enqueue,
        readHistory,
        writeHistory,
        prepareHistory,
        prepareRollback,
        cancelRollback,
        now = Date.now,
        maxStorageBytes,
        extendedRangeBudget,
        storageArea,
        storageKey,
        recentKey,
    }) {
        const tokens = new Map();
        const fileApi = globalThis.CheeseSpannerWatchHistoryBackup;
        const merger = globalThis.CheeseSpannerWatchHistoryBackupMerge;
        function storageCall(method, keys) {
            return new Promise((resolve, reject) => {
                storageArea[method](keys, (value) => {
                    const error = runtime.lastError;
                    if (error) reject(error);
                    else resolve(value);
                });
            });
        }
        // The local quota covers every key, so the merged history may only use what the other values leave.
        async function historyBudget() {
            if (!storageArea || typeof storageKey !== "string") return maxStorageBytes;
            const quota = Number.isFinite(maxStorageBytes) ? maxStorageBytes : merger.DEFAULT_MAX_STORAGE_BYTES;
            let other = 0;
            try {
                if (typeof storageArea.getBytesInUse === "function") {
                    const [total, own] = await Promise.all([
                        storageCall("getBytesInUse", null),
                        storageCall("getBytesInUse", recentKey ? [storageKey, recentKey] : storageKey),
                    ]);
                    other = Math.max(0, Number(total) - Number(own));
                    if (!Number.isFinite(other)) throw new Error("Invalid storage usage");
                } else {
                    // Same accounting as Chrome: key plus JSON value bytes for each stored item.
                    const values = await storageCall("get", null);
                    for (const [name, value] of Object.entries(values || {}))
                        if (name !== storageKey && name !== recentKey)
                            other += fileApi.byteLength(name) + fileApi.byteLength(JSON.stringify(value));
                }
            } catch {
                fail("STORAGE_READ_FAILED");
            }
            const recentBytes = recentKey ? fileApi.byteLength(recentKey) + "null".length : 0;
            return quota - other - fileApi.byteLength(storageKey) - recentBytes - STORAGE_HEADROOM_BYTES;
        }
        function pruneTokens(at) {
            for (const [token, saved] of tokens) if (saved.expiresAt <= at) tokens.delete(token);
        }
        function previewResult(status, outcome, page, hash, at) {
            pruneTokens(at);
            while (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value);
            const confirmationToken = globalThis.crypto.randomUUID();
            tokens.set(confirmationToken, {
                page,
                hash,
                meaning: outcome.confirmationMeaning,
                expiresAt: at + TOKEN_TTL_MS,
            });
            return { status, confirmationToken, summary: outcome.summary, items: outcome.items };
        }
        async function execute(message, page) {
            if (message.action === "prepareRollback" || message.action === "cancelRollback") {
                const prepare = message.action === "prepareRollback";
                try {
                    await (prepare ? prepareRollback : cancelRollback)();
                    return { status: prepare ? "prepared" : "cancelled" };
                } catch (error) {
                    fail(error?.code === "MIGRATION_BLOCKED" ? error.code : "ROLLBACK_FAILED");
                }
            }
            let history;
            try {
                history = await readHistory();
            } catch (error) {
                fail(error?.code === "MIGRATION_BLOCKED" ? error.code : "STORAGE_READ_FAILED");
            }
            const at = now();
            if (message.action === "export")
                return {
                    status: "exported",
                    backup: fileApi.createBackup(history, {
                        extensionVersion: runtime.getManifest?.().version || "0",
                        now: at,
                    }),
                };
            const file = fileApi.validateBackup(message.backup, { now: at });
            const outcome = merger.mergeBackup(history, file, {
                now: at,
                prepareHistory,
                maxStorageBytes: await historyBudget(),
                extendedRangeBudget,
            });
            const hash = await fingerprint(file);
            if (message.action === "preview") return previewResult("preview", outcome, page, hash, at);
            pruneTokens(at);
            const saved = tokens.get(message.confirmationToken);
            if (message.confirmationToken) tokens.delete(message.confirmationToken);
            if (!saved || saved.page !== page || saved.hash !== hash || saved.meaning !== outcome.confirmationMeaning) {
                return previewResult("reconfirm", outcome, page, hash, at);
            }
            if (outcome.changed) {
                try {
                    await writeHistory(outcome.history);
                } catch {
                    fail("STORAGE_WRITE_FAILED");
                }
            }
            return {
                status: outcome.changed ? "applied" : "unchanged",
                summary: outcome.summary,
                items: outcome.items,
            };
        }
        async function handle(message, sender) {
            try {
                const page = trustedPage(sender, runtime);
                if (!page) fail("UNTRUSTED_SENDER");
                validateRequest(message);
                return { ok: true, result: await enqueue(() => execute(message, page)) };
            } catch (error) {
                const code = Object.hasOwn(messages, error?.code) ? error.code : "INVALID_REQUEST";
                return { ok: false, error: { code, message: messages[code] } };
            }
        }
        return Object.freeze({ handle });
    }
    globalThis.CheeseSpannerWatchHistoryBackupController = Object.freeze({
        MESSAGE_TYPE,
        STORAGE_HEADROOM_BYTES,
        createController,
        trustedPage,
    });
})();
