(() => {
    function createRequest() {
        const defaultTimeoutMs = 12000;
        async function fetchJson(url, { signal, timeoutMs = defaultTimeoutMs, monitorFeature, ...init } = {}) {
            const controller = new AbortController();
            const onExternalAbort = () => controller.abort();

            if (signal) {
                if (signal.aborted) controller.abort();
                else signal.addEventListener("abort", onExternalAbort, { once: true });
            }

            // 공유 요청은 소비자별 타이머가 모두 끝날 때 받은 signal로 중단한다.
            const timer = timeoutMs === null && signal ? null : setTimeout(() => controller.abort(), timeoutMs);

            // Only the isolated tab opts in. Do not forward feature names, URLs or response bodies.
            const finish = globalThis.CheeseSpanner?.resourceMetrics?.request(monitorFeature);
            let status;
            try {
                const res = await fetch(url, {
                    credentials: "include",
                    ...init,
                    signal: controller.signal,
                });
                status = res.status;
                if (!res.ok) {
                    const error = new Error(`HTTP ${res.status}`);
                    error.retryAfter = res.headers?.get("Retry-After");
                    throw error;
                }
                const value = await res.json();
                finish?.("ok");
                return value;
            } catch (error) {
                finish?.(
                    signal?.aborted
                        ? "cancel"
                        : controller.signal.aborted
                          ? "timeout"
                          : status === 429
                            ? "limit"
                            : "error"
                );
                throw error;
            } finally {
                if (timer !== null) clearTimeout(timer);
                if (signal) signal.removeEventListener("abort", onExternalAbort);
            }
        }

        function createAbortError() {
            try {
                return new DOMException("Aborted", "AbortError");
            } catch (_) {
                const error = new Error("Aborted");
                error.name = "AbortError";
                return error;
            }
        }
        return { fetchJson, createAbortError, defaultTimeoutMs };
    }
    const modules = (globalThis.CheeseSpannerData ??= {});
    modules.createRequest = createRequest;
})();
