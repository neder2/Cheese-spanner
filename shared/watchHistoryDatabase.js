/**
 * 워커의 기록 큐 전용. 방송별 절대값과 삭제 장벽을 같은 IndexedDB 트랜잭션에 반영한다.
 * 평소 storage.local에는 읽기 전환 표시와 마지막으로 통지한 시각만 남긴다.
 */
(() => {
    "use strict";
    const store = globalThis.CheeseSpannerWatchHistoryStore;
    const rollback = globalThis.CheeseSpannerWatchHistoryRollback;
    const {
        watchHistoryStorage: storage,
        getChannelWatchSecondsById,
        mergeWatchRanges,
        normalizeChzzkLiveUrl,
    } = globalThis.CheeseSpanner.utils;
    const { byteLength } = globalThis.CheeseSpannerWatchHistoryBackup;
    const { DEFAULT_MAX_STORAGE_BYTES } = globalThis.CheeseSpannerWatchHistoryBackupMerge;
    const MAX_CHANGES = 16;
    const MAX_CHANGED_IDS = 64;
    const MAX_CURSORS = 1024;
    const RANKING_IDLE_MS = 120_000;
    const MIGRATION_RETRY_MS = 30_000;
    const MAX_RANGE_BYTES =
        JSON.stringify({ startAt: Number.MAX_SAFE_INTEGER, endAt: Number.MAX_SAFE_INTEGER }).length + 1;

    function request(operation) {
        return new Promise((resolve, reject) => {
            operation.onsuccess = () => resolve(operation.result);
            operation.onerror = () => reject(operation.error);
        });
    }

    function openDatabase(factory, invalidate) {
        return new Promise((resolve, reject) => {
            const opening = factory.open(storage.database, 1);
            let blocked = false;
            opening.onblocked = () => {
                blocked = true;
                reject(new Error("Watch history database blocked"));
            };
            opening.onupgradeneeded = () => {
                const db = opening.result;
                db.createObjectStore("meta");
                const rows = db.createObjectStore("broadcasts", { keyPath: "entry.id" });
                rows.createIndex("age", "age");
                rows.createIndex("firstActivity", "firstActivity");
                rows.createIndex("channel", "entry.channelId");
            };
            opening.onerror = () => reject(opening.error);
            opening.onsuccess = () => {
                const db = opening.result;
                if (blocked) return db.close();
                db.onversionchange = () => {
                    db.close();
                    invalidate(db);
                };
                db.onclose = () => invalidate(db);
                resolve(db);
            };
        });
    }

    // 트랜잭션 안에서는 IDB 요청만 기다린다. put 성공 후에도 디스크 기록이 실패할 수 있다.
    async function transact(db, mode, work) {
        const tx = db.transaction(["meta", "broadcasts"], mode, { durability: "strict" });
        const done = new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error || new Error("Watch history transaction aborted"));
        });
        try {
            const value = await work(tx.objectStore("meta"), tx.objectStore("broadcasts"));
            await done;
            return value;
        } catch (error) {
            try {
                tx.abort();
            } catch {
                // The request already aborted this transaction.
            }
            await done.catch(() => {});
            throw error;
        }
    }

    // 구간 수가 많은 방송은 매번 수만 개 객체를 구조화 복제하지 않는다.
    // IndexedDB 안에서만 한 쌍을 두 숫자로 기록한다. 시각의 정밀도와 JSON 한도는 유지한다.
    function pairRanges(session) {
        const ranges = session.watchedRanges;
        const pairs = new Float64Array(ranges.length * 2);
        for (let index = 0; index < ranges.length; index++) {
            pairs[index * 2] = ranges[index].startAt;
            pairs[index * 2 + 1] = ranges[index].endAt;
        }
        return { ...session, watchedRanges: pairs };
    }

    function unpackRow(row) {
        if (!row.pairedRanges) return row;
        // IDB가 반환한 사본에만 적용한다. 손상된 행은 빈 구간으로 덮어쓰지 않는다.
        for (const session of row.entry.sessionDetails) {
            const pairs = session.watchedRanges;
            if (
                !ArrayBuffer.isView(pairs) ||
                Object.prototype.toString.call(pairs) !== "[object Float64Array]" ||
                pairs.length % 2
            )
                throw new Error("Invalid watch range pairs");
            const ranges = new Array(pairs.length / 2);
            for (let index = 0; index < pairs.length; index += 2) {
                const startAt = pairs[index];
                const endAt = pairs[index + 1];
                if (!(startAt > 0 && endAt > startAt && Number.isFinite(endAt)))
                    throw new Error("Invalid watch range timestamps");
                ranges[index / 2] = { startAt, endAt };
            }
            session.watchedRanges = ranges;
        }
        delete row.pairedRanges;
        return row;
    }

    function makeRow(entry, order) {
        // 같은 시각에는 나중에 추가한 행이 먼저 밀린다. 시계를 되돌려 보낸 새 행도 예외가 아니다.
        const time = Number(entry.lastWatchedAt);
        const row = {
            entry,
            order,
            age: [Number.isFinite(time) ? time : 0, -order],
            bytes: byteLength(JSON.stringify({ [entry.id]: entry })) - 1,
        };
        if (entry.activities?.length) row.firstActivity = entry.activities[0].at;
        if (entry.sessionDetails?.some((session) => session.watchedRanges.length > 1)) {
            row.extendedRangeBytes = storage.extendedRangeBytes(entry);
            row.pairedRanges = true;
            row.entry = { ...entry, sessionDetails: entry.sessionDetails.map(pairRanges) };
        }
        return row;
    }

    // 색인은 원본 대소문자를 유지한다. 소문자와 다른 32자리 키만 별도로 세어
    // 채널 조회 때 다른 방송의 본문을 읽거나 전체 색인을 순회하지 않는다.
    function accountChannel(head, id, sign) {
        if (storage.channelKey(id) === id) return;
        const counts = head.mixedChannels;
        counts[id] = (counts[id] || 0) + sign;
        if (!counts[id]) delete counts[id];
    }

    function account(head, row, sign) {
        accountChannel(head, row.entry.channelId, sign);
        head.count += sign;
        head.activities += sign * (row.entry.activities?.length || 0);
        head.rowBytes += sign * row.bytes;
        head.extendedRangeBytes = (head.extendedRangeBytes || 0) + sign * (row.extendedRangeBytes || 0);
    }

    function historyBytes(head) {
        const extended = Math.min(storage.extendedRangeBudget, head.extendedRangeBytes || 0);
        return head.metaBytes + Math.max(0, head.rowBytes - 1) - extended;
    }

    function measureRules(head, rules, updatedAt, pendingEntries) {
        if (pendingEntries) head.pendingBytes = byteLength(JSON.stringify({ pendingEntries })) - 1;
        else delete head.pendingBytes;
        head.metaBytes =
            head.donationBytes +
            (head.pendingBytes || 0) +
            byteLength(JSON.stringify({ ...rules, updatedAt, entries: {} }));
    }

    function writeRules(meta, head, history, includeDonations = true) {
        const { donationImport, pendingEntries, updatedAt, ...rules } = history;
        delete rules.entries;
        meta.put(rules, "rules");
        // 방송이 미확정인 탭은 목록·색인·통계에서 분리한다. 일반 방송의 주기적
        // 저장과 조회는 이 세션들의 시청 구간을 읽거나 다시 쓰지 않는다.
        if (pendingEntries) meta.put(pendingEntries, "pendingEntries");
        else if (head.pendingBytes) meta.delete("pendingEntries");
        if (includeDonations) {
            if (donationImport !== undefined) {
                meta.put(donationImport, "donations");
                head.donationBytes = byteLength(JSON.stringify({ donationImport })) - 1;
            } else {
                meta.delete("donations");
                head.donationBytes = 0;
            }
        }
        measureRules(head, rules, updatedAt, pendingEntries);
    }

    function checkSize(head, previousBytes) {
        if (!Number.isSafeInteger(head.updatedAt) || head.updatedAt < 0 || head.updatedAt === Number.MAX_SAFE_INTEGER)
            throw new Error("Invalid watch history revision");
        if (head.count > store.HISTORY_MAX_ENTRIES || head.activities > store.MAX_ACTIVITIES_TOTAL)
            throw new Error("Watch history limit exceeded");
        if (historyBytes(head) > Math.max(previousBytes, DEFAULT_MAX_STORAGE_BYTES))
            throw new Error("Watch history quota exceeded");
    }

    function normalizedSnapshot(raw) {
        if (
            raw !== undefined &&
            (!raw ||
                typeof raw !== "object" ||
                Array.isArray(raw) ||
                (raw.entries !== undefined && (!raw.entries || typeof raw.entries !== "object")) ||
                (raw.version !== undefined &&
                    (!Number.isSafeInteger(raw.version) || raw.version > store.HISTORY_VERSION)))
        )
            throw new Error("Invalid watch history");
        const history = store.normalizeStoredHistory(raw);
        if (Object.keys(history.entries).length !== Object.keys(raw?.entries || {}).length)
            throw new Error("Invalid or duplicate watch history record");
        return history;
    }

    // 일반 쓰기는 오래된 값과 기본값을 정리하지만, 원본을 교체하는 이관은
    // 빠진 항목·변경된 값이 하나라도 있으면 멈춘다. 배열 순서가 바뀌는 항목은 ID로 대조한다.
    function requirePreserved(condition) {
        if (!condition) throw new Error("Incomplete legacy watch history");
    }

    function checkValues(source, target) {
        if (
            source === target ||
            (typeof target === "number" &&
                typeof source === "string" &&
                /^\d+$/.test(source) &&
                Number(source) === target)
        )
            return;
        requirePreserved(source && target && typeof source === "object" && typeof target === "object");
        requirePreserved(Array.isArray(source) === Array.isArray(target));
        if (Array.isArray(source)) requirePreserved(source.length === target.length);
        for (const key of Object.keys(source)) {
            requirePreserved(Object.hasOwn(target, key));
            checkValues(source[key], target[key]);
        }
    }

    // 1.5.2 복원값에는 0초인 날짜와 서로 맞닿거나 겹친 구간이 들어갈 수 있다.
    // 비어 있는 날짜만 생략하고, 구간은 틈을 메우지 않은 합집합의 양 끝을 대조한다.
    function checkDays(source, target) {
        if (source === undefined) return;
        requirePreserved(source && typeof source === "object" && !Array.isArray(source));
        for (const [day, seconds] of Object.entries(source)) {
            if ((seconds === 0 || seconds === "0") && !Object.hasOwn(target, day)) {
                const date = new Date(day + "T00:00:00Z");
                requirePreserved(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day);
                continue;
            }
            checkValues(seconds, target[day]);
        }
    }

    function checkSession(source, target, legacyTiming = false) {
        const { dailySeconds, watchedRanges, ...fields } = source;
        checkValues(fields, target);
        checkDays(dailySeconds, target.dailySeconds);
        if (watchedRanges === undefined) return;
        requirePreserved(Array.isArray(watchedRanges) && watchedRanges.length <= storage.maxSessionRanges);
        // 보통은 이미 정렬된 값이다. 값이 달라질 때만 합집합을 다시 만든다.
        let identical = watchedRanges.length === target.watchedRanges.length;
        for (let i = 0; i < watchedRanges.length; i++) {
            const range = watchedRanges[i];
            const saved = target.watchedRanges[i];
            if (
                saved &&
                range?.startAt === saved.startAt &&
                range.endAt === saved.endAt &&
                Object.keys(range).length === 2
            )
                continue;
            identical = false;
            // 잘못된 구간이 합집합 계산에서 조용히 제외되지 않도록 먼저 확인한다.
            const startAt = Number(range?.startAt);
            const endAt = Number(range?.endAt);
            requirePreserved(
                Number.isSafeInteger(startAt) &&
                    startAt > 0 &&
                    Number.isSafeInteger(endAt) &&
                    endAt > startAt &&
                    Number.isFinite(new Date(endAt).getTime())
            );
            checkValues(range, { startAt, endAt });
        }
        if (!identical) {
            const ranges = mergeWatchRanges(watchedRanges, 0);
            // 구버전의 정수 벽시계와 소수점 재생 표본 간 반올림 차이만 허용한다.
            const first = ranges[0];
            if (legacyTiming && first && first.startAt === target.enteredAt - 1 && first.endAt > target.enteredAt)
                first.startAt = target.enteredAt;
            checkValues(ranges, mergeWatchRanges(target.watchedRanges, 0));
        }
    }

    function checkRows(source, target, check = checkValues) {
        if (source === undefined) return;
        requirePreserved(Array.isArray(source) && source.length === target?.length);
        const rows = new Map(target.map((row) => [row.id, row]));
        for (const row of source) {
            requirePreserved(typeof row?.id === "string" && row.id && rows.has(row.id));
            const saved = rows.get(row.id);
            rows.delete(row.id);
            check(row, saved);
        }
    }

    function checkMigration(source, history) {
        if (!source) return;
        for (const key of ["updatedAt", "clearedAt", "compactedSessionBarrierAt", "tombstones", "donationImport"]) {
            if (Object.hasOwn(source, key)) checkValues(source[key], history[key]);
        }
        if (source.sessionResetAt !== undefined)
            requirePreserved(history.compactedSessionBarrierAt >= Number(source.sessionResetAt));
        if (source.recordAliases !== undefined) {
            requirePreserved(
                source.recordAliases && typeof source.recordAliases === "object" && !Array.isArray(source.recordAliases)
            );
            for (const [id, alias] of Object.entries(source.recordAliases)) {
                const saved = history.recordAliases[id];
                if (typeof alias === "string") requirePreserved(alias === saved?.targetRecordId);
                else checkValues(alias, saved);
            }
        }
        for (const [key, entry] of Object.entries(source.entries || {})) {
            const saved = history.entries[entry.id];
            requirePreserved(saved);
            // 배열·구형 인덱스는 본문의 ID를 쓰되, 서로 다른 두 방송을 가리키는 원본은 교체하지 않는다.
            if (storage.validRecordId(key)) requirePreserved(key === entry.id);
            requirePreserved(!storage.liveIdConflict(entry.id, entry));
            requirePreserved(saved.title === String(entry.title ?? ""));
            requirePreserved(saved.channelId === String(entry.channelId ?? "").trim());
            if (saved.channelId) {
                const channel = storage.channelKey(saved.channelId);
                if (entry.id.startsWith("channel:"))
                    requirePreserved(channel === storage.channelKey(entry.id.split(":")[1]));
                const link = normalizeChzzkLiveUrl(entry.liveUrl);
                if (link) requirePreserved(channel === storage.channelKey(link.split("/").at(-1)));
            }
            // 1.2.2의 저장 형식에는 세션 퇴역 시각 장벽이 없었다.
            const legacyTiming = !Object.hasOwn(entry, "retiredSessionStartedAtBarrier");
            if (entry.sessionDetails !== null)
                checkRows(entry.sessionDetails, saved.sessionDetails, (row, target) =>
                    checkSession(row, target, legacyTiming)
                );
            checkRows(entry.retiredSessionCheckpoints, saved.retiredSessionCheckpoints, checkSession);
            checkRows(entry.activities, saved.activities);
            checkDays(entry.dailySeconds, saved.dailySeconds);
            for (const key of ["activityDaily", "activityCutoffAt", "chatCutoffAt", "retiredSessionStartedAtBarrier"]) {
                if (Object.hasOwn(entry, key)) checkValues(entry[key], saved[key]);
            }
            if (entry.titleHistory !== undefined) {
                requirePreserved(
                    Array.isArray(entry.titleHistory) && entry.titleHistory.length === saved.titleHistory.length
                );
                entry.titleHistory.forEach((row, index) => {
                    const title = typeof row === "string" ? row : (row.title ?? row.name ?? row.value);
                    const stored = saved.titleHistory[index];
                    requirePreserved(stored.title === title);
                    checkValues(row.firstSeenAt ?? row.seenAt ?? row.createdAt ?? 0, stored.firstSeenAt);
                    checkValues(row.lastSeenAt ?? row.updatedAt ?? stored.firstSeenAt, stored.lastSeenAt);
                });
            }
        }
    }

    function migrationBlocked(cause) {
        const error = new Error("Legacy watch history migration blocked", { cause });
        error.code = "MIGRATION_BLOCKED";
        return error;
    }

    async function migrate(db, base, recent, previous) {
        let history;
        try {
            const source = store.combineStoredHistory(base, recent);
            history = normalizedSnapshot(source);
            checkMigration(source, history);
            if (previous) {
                // 이전 워커가 IDB 커밋 뒤 표시를 남기기 전에 끝났다면 기존 사본도 대조한다.
                const copied = await transact(db, "readonly", (meta, rows) => readSnapshot(meta, rows, 0, "writer"));
                checkValues(history, copied);
                return previous;
            }
            // 일부 구형 행에는 퇴역 세션만 있고 방송 합계가 없다. 저장된 합계가 하나라도
            // 있으면 덮어쓰지 않는다. 새 입장 이후에도 백업이 검증할 수 있는 최소 합계만 복원한다.
            for (const raw of Object.values(source?.entries || {})) {
                if (raw.sessions !== undefined || raw.watchedSeconds !== undefined || raw.dailySeconds !== undefined)
                    continue;
                const entry = history.entries[raw.id];
                if (!entry.retiredSessionCheckpoints.length) continue;
                const totals = store.retainEntrySessionsAfter(entry, 0);
                if (!totals) continue;
                entry.sessions = totals.sessions;
                entry.watchedSeconds = totals.watchedSeconds;
                entry.dailySeconds = totals.dailySeconds;
                entry.firstWatchedAt ??= totals.firstWatchedAt;
                entry.lastWatchedAt ??= totals.lastWatchedAt;
            }
        } catch (cause) {
            throw migrationBlocked(cause);
        }
        return replaceSnapshot(db, history, await sourceFingerprint(base, recent));
    }

    async function sourceFingerprint(base, recent) {
        const bytes = new TextEncoder().encode(JSON.stringify([base, recent]));
        const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
        return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    }

    // 이관·구버전 복귀·사용자가 확인한 백업 복원만 전체 교체한다. 실패하면 clear도 함께 롤백된다.
    async function replaceSnapshot(db, history, sourceHash, recovery) {
        return transact(db, "readwrite", async (meta, rows) => {
            const previous = await request(meta.get("head"));
            if (sourceHash ? previous : !previous || history.updatedAt <= previous.updatedAt)
                throw new Error("Stale watch history snapshot");
            if (recovery && recovery.from !== previous.updatedAt) throw new Error("Stale rollback history");
            const head = {
                updatedAt: history.updatedAt,
                count: 0,
                activities: 0,
                sequence: 0,
                mixedChannels: {},
                rowBytes: 0,
                changes: [],
            };
            if (previous?.pendingBytes) head.pendingBytes = previous.pendingBytes;
            if (sourceHash) head.sourceHash = sourceHash;
            if (recovery) head.rollback = { input: recovery.input, saved: recovery.saved };
            rows.clear();
            writeRules(meta, head, history);
            for (const entry of Object.values(history.entries)) {
                const row = makeRow(entry, ++head.sequence);
                account(head, row, 1);
                rows.add(row);
            }
            checkSize(head, sourceHash ? Infinity : historyBytes(previous));
            if ((await request(rows.count())) !== head.count) throw new Error("Incomplete watch history copy");
            rememberVisibleProvisional(meta, history, Object.keys(history.entries));
            markReviewed(head, history);
            meta.put(head, "head");
            return head;
        });
    }

    function selectIds(operation, rules) {
        const resolve = (id) => store.resolveRecordId(rules, id);
        switch (operation.kind) {
            case "clearHistory":
                return null;
            case "deleteEntries":
                return [...new Set(operation.entryIds.map(resolve))];
            case "migrateRecordId":
                return [operation.sourceRecordId, resolve(operation.targetRecordId)];
            case "replaceDonationMonths":
            case "clearDonationImport":
                return [];
            default:
                return [resolve(operation.recordId)];
        }
    }

    async function readRows(rows, ids, head, channelId, includeUnknown = false) {
        const channels = channelId ? [channelId] : [];
        if (channelId) {
            for (const key of Object.keys(head.mixedChannels)) {
                if (storage.channelKey(key) === channelId) channels.push(key);
            }
            if (includeUnknown) channels.push("");
        }
        // 다른 채널의 큰 방송은 행을 역직렬화하기 전에 제외한다. readSnapshot은
        // 이 채널에서 빠진 ID를 포함해 원래의 변경 목록 전부에 null을 남긴다.
        if (channelId && ids?.length) {
            const index = rows.index("channel");
            const matches = new Set((await Promise.all(channels.map((key) => request(index.getAllKeys(key))))).flat());
            ids = ids.filter((id) => matches.has(id));
        }
        // 대량 선택 삭제는 개별 조회 수천 건을 피한다. 선택 직후 생긴 방송은 건드리지 않는다.
        if (ids?.length > MAX_CHANGED_IDS && ids.length >= head.count / 2) {
            if (!head.count) return [];
            const wanted = new Set(ids);
            const all = await request(rows.getAll());
            if (all.length !== head.count) throw new Error("Incomplete watch history database");
            return all.filter(({ entry }) => wanted.has(entry.id)).map(unpackRow);
        }
        if (ids) return (await Promise.all(ids.map((id) => request(rows.get(id))))).filter(Boolean).map(unpackRow);
        const all = channelId
            ? (await Promise.all(channels.map((key) => request(rows.index("channel").getAll(key))))).flat()
            : await request(rows.getAll());
        if (!channelId && all.length !== head.count) throw new Error("Incomplete watch history database");
        return all.sort((a, b) => a.order - b.order).map(unpackRow);
    }

    async function readRules(meta, withPending = false) {
        const rules = await request(meta.get("rules"));
        if (!rules?.tombstones || !rules.recordAliases) throw new Error("Missing watch history barriers");
        if (withPending) {
            rules.pendingEntries = await request(meta.get("pendingEntries"));
            if (!rules.pendingEntries) throw new Error("Missing pending watch history");
        }
        return rules;
    }

    // 전역 정리 때도 활동이 없는 방송은 읽지 않는다. 밀릴 개수만큼의 서로 다른 방송과
    // 같은 시각의 후보까지 모아 기존 본문 정렬·삭제 경계·백업 복원 규칙을 그대로 쓴다.
    async function pruneActivities(rows, head, previous, next) {
        let activityCount = head.activities;
        for (const row of previous.values()) activityCount -= row.entry.activities?.length || 0;
        for (const entry of Object.values(next)) activityCount += entry.activities?.length || 0;
        const excess = activityCount - store.MAX_ACTIVITIES_TOTAL;
        if (excess <= 0) return;
        const opening = rows.index("firstActivity").openCursor();
        let cursor = await request(opening);
        let boundary = Infinity;
        let count = 0;
        while (cursor && cursor.key <= boundary) {
            if (!previous.has(cursor.primaryKey)) {
                previous.set(cursor.primaryKey, unpackRow(cursor.value));
                if (++count === excess) boundary = cursor.key;
            }
            cursor.continue();
            cursor = await request(opening);
        }
        const candidates = Object.create(null);
        for (const row of Array.from(previous.values()).sort((a, b) => a.order - b.order))
            candidates[row.entry.id] = row.entry;
        Object.assign(candidates, next);
        const total = Object.values(candidates).reduce((sum, entry) => sum + (entry.activities?.length || 0), 0);
        store.pruneActivityTranscripts(candidates, total - excess);
        Object.assign(next, candidates);
    }

    function noteChange(head, from, ids) {
        // 읽는 쪽은 증감량 대신 현재 행(또는 삭제 표시)을 받는다. 같은 방송은
        // 마지막 변경 위치에 한 번만 남겨도 어느 시점 이후의 합집합인지 알 수 있다.
        // 실제로 커밋한 시각만 별도로 기억해 임의의 중간 시각을 기준으로 쓰지 않는다.
        let cursors = head.cursors ?? head.changes.map((change) => change.from);
        cursors.push(from);
        const changed = new Set(ids);
        head.changes = head.changes.filter((change) => {
            change.ids = change.ids.filter((id) => !changed.has(id));
            return change.ids.length > 0;
        });
        if (ids.length) head.changes.push({ from, ids });
        let size = 0;
        for (let i = head.changes.length - 1; i >= 0; i--) {
            size += head.changes[i].ids.length;
            if (size > MAX_CHANGED_IDS || head.changes.length - i > MAX_CHANGES) {
                // 하나라도 빠진 변경을 필요로 하는 기준에서는 전체를 다시 읽는다.
                const dropped = head.changes[i].from;
                cursors = cursors.filter((time) => time > dropped);
                head.changes.splice(0, i + 1);
                break;
            }
        }
        head.cursors = cursors.length > MAX_CURSORS ? cursors.slice(-MAX_CURSORS) : cursors;
    }

    async function mutate(meta, rows, operation) {
        const head = await request(meta.get("head"));
        const session = operation.kind === "upsertSessionSnapshot" || operation.kind === "appendActivities";
        const needsPending = session
            ? operation.recordId.startsWith("channel:")
            : operation.kind !== "setReplayVideoNo";
        const rules = await readRules(meta, head.pendingBytes && needsPending);
        const selected = await readRows(rows, selectIds(operation, rules), head);
        const previous = new Map(selected.map((row) => [row.entry.id, row]));
        const history = {
            ...rules,
            updatedAt: head.updatedAt,
            entries: Object.fromEntries(selected.map(({ entry }) => [entry.id, entry])),
        };
        const includeDonations = ["replaceDonationMonths", "clearDonationImport", "clearHistory"].includes(
            operation.kind
        );
        if (includeDonations) history.donationImport = await request(meta.get("donations"));
        // 200개 초과 상세는 다른 방송·활동 저장 공간을 쓰지 않는다. 기존 세션이
        // 이미 확보한 개수에, 남은 공간에 확실히 들어갈 개수만 추가한다.
        const remaining = Math.max(0, storage.extendedRangeBudget - (head.extendedRangeBytes || 0));
        const existingIds =
            operation.kind === "deleteEntries" &&
            selected.length < head.count &&
            selected.some(({ entry }) => entry.id.startsWith("live:"))
                ? new Set(await request(rows.getAllKeys()))
                : undefined;
        const outcome = session
            ? store.applySessionUpdate(history, operation, Date.now(), Math.floor(remaining / MAX_RANGE_BYTES))
            : store.applyMutation(history, operation, Date.now(), existingIds);
        if (!outcome.changed) return { result: outcome.result };
        const next = outcome.history.entries;
        const from = head.updatedAt;
        const beforeBytes = historyBytes(head);
        if (!selected.length && next[outcome.result.recordId] && head.count >= store.HISTORY_MAX_ENTRIES) {
            const oldest = (await request(rows.index("age").openCursor()))?.value;
            if (!oldest) throw new Error("Missing oldest watch history record");
            const incoming = next[outcome.result.recordId];
            if (incoming.lastWatchedAt <= oldest.age[0]) delete next[incoming.id];
            else previous.set(oldest.entry.id, oldest);
        }
        // 보관 상한으로 나간 방송의 활동은 정리 후보에도 포함하지 않는다.
        const changed = new Set();
        const removeAll = previous.size > 1 && previous.size === head.count && !Object.keys(next).length;
        if (removeAll) rows.clear();
        for (const [id, row] of previous) {
            if (next[id]) continue;
            if (!removeAll) rows.delete(id);
            account(head, row, -1);
            previous.delete(id);
            changed.add(id);
        }
        if (session && operation.activities?.length) await pruneActivities(rows, head, previous, next);
        for (const entry of Object.values(next)) {
            const old = previous.get(entry.id);
            if (old?.entry === entry || (!session && old && JSON.stringify(old.entry) === JSON.stringify(entry)))
                continue;
            if (old) account(head, old, -1);
            const row = makeRow(entry, old?.order ?? ++head.sequence);
            account(head, row, 1);
            rows.put(row);
            changed.add(entry.id);
        }
        head.updatedAt = outcome.history.updatedAt;
        delete head.sourceHash;
        delete head.rollback;
        if (
            (session && outcome.history.pendingEntries === history.pendingEntries) ||
            operation.kind === "setReplayVideoNo"
        ) {
            head.metaBytes += String(head.updatedAt).length - String(from).length;
        } else {
            writeRules(meta, head, outcome.history, includeDonations);
        }
        const ids = [...changed];
        if (includeDonations) {
            head.changes = [];
            head.cursors = [];
        } else noteChange(head, from, ids);
        checkSize(head, beforeBytes);
        if (operation.kind === "deleteEntries" || operation.kind === "clearHistory") {
            // 선택 삭제는 일부 행만 읽는다. 관련 없는 기존 방송도 빠뜨리지 않는다.
            const visible = outcome.history.deletedLiveSessions
                ? existingIds || (await request(rows.getAllKeys()))
                : [];
            rememberVisibleProvisional(
                meta,
                outcome.history,
                [...visible].filter((id) => !changed.has(id) || next[id])
            );
        }
        markReviewed(head, outcome.history);
        meta.put(head, "head");
        // 선택 삭제로 변경 목록을 넘겼을 때만 직전 한 번의 ID를 워커 메모리에 둔다.
        // 요청한 ID와 실제로 바뀐 ID는 다를 수 있다. 삭제 시각 뒤의 세션이 남은 행만 다시 읽는다.
        const deletion =
            operation.kind === "deleteEntries" && ids.length > MAX_CHANGED_IDS
                ? { from, to: head.updatedAt, ids, readIds: ids.filter((id) => Object.hasOwn(next, id)) }
                : null;
        return { head, result: outcome.result, deletion };
    }

    function markReviewed(head, history) {
        if (history.deletedLiveSessions || history.pendingLinks || head.pendingBytes) {
            head.checkedSequence = head.sequence;
            head.checkedAt = head.updatedAt;
        } else {
            delete head.checkedSequence;
            delete head.checkedAt;
        }
    }

    // 1.5.3·1.5.4의 백업 복원은 행 순서를 새로 매기므로 삭제 전에 보이던 임시 주소만
    // 별도로 기억한다. 일반 저장 때에는 이 목록이나 보류 중인 시청분을 다시 읽지 않는다.
    function rememberVisibleProvisional(meta, history, ids) {
        const prior = history.deletedLiveSessions ? ids.filter((id) => id.startsWith("channel:")) : [];
        if (prior.length) meta.put(prior, "priorProvisional");
        else meta.delete("priorProvisional");
    }

    // 구버전이 같은 임시 시청분을 먼저 연결해도 별도 보류 키는 갱신하지 않는다.
    // 채널·세션·입장 시각과 시청 구간·활동까지 정식 행에 남은 사본만 버린다.
    async function dropLinkedCopies(rows, head, history) {
        if (!history.pendingEntries) return false;
        const linked = new Map();
        for (const id of Object.keys(history.pendingEntries)) {
            const target = store.resolveRecordId(history, id);
            if (target.startsWith("live:")) linked.set(id, target);
        }
        if (!linked.size) return false;
        const targets = await readRows(rows, [...new Set(linked.values())], head);
        const entries = new Map(targets.map(({ entry }) => [entry.id, entry]));
        let changed = false;
        for (const [id, target] of linked) {
            const pending = history.pendingEntries[id];
            const session = pending.sessionDetails?.[0];
            const entry = entries.get(target);
            if (
                !session ||
                pending.sessions !== 1 ||
                id !== `channel:${pending.channelId}:provisional:${session.id}` ||
                !entry?.sessionDetails?.some((row) => row.id === session.id && row.enteredAt === session.enteredAt) ||
                store.conflictingMigrationDetails(pending, entry)
            )
                continue;
            try {
                // 일반적인 200구간 창 이동과 달리 보류 사본을 지울 때는 첫 구간도 필요하다.
                store.checkRecentReplacement({ ...pending, id: target }, entry, { allowRangeEviction: false });
            } catch {
                // 정식 행에 누락된 구간 또는 활동이 있으면 원본을 유지한다.
                continue;
            }
            delete history.pendingEntries[id];
            changed = true;
        }
        if (changed && !Object.keys(history.pendingEntries).length) delete history.pendingEntries;
        return changed;
    }

    async function reviewOlderWrites(db, orphaned) {
        return transact(db, "readwrite", async (meta, rows) => {
            const head = await request(meta.get("head"));
            if (!orphaned && head.checkedAt === head.updatedAt) return head;
            const replaced = head.checkedSequence === undefined;
            const prior = new Set(await request(meta.get("priorProvisional")));
            const provisional =
                replaced || head.checkedSequence < head.sequence || prior.size
                    ? (await request(rows.getAllKeys())).filter((id) => id.startsWith("channel:"))
                    : [];
            const keys = replaced
                ? provisional.filter((id) => !prior.has(id))
                : head.checkedSequence < head.sequence
                  ? provisional
                  : [];
            // 구버전 전체 복원은 head만 교체하고 별도 보류 키는 남긴다. 삭제 장벽을
            // 적용하기 전에 실물을 읽어야 전체 삭제 때 키까지 지울 수 있다.
            const rules = await readRules(meta, head.pendingBytes || orphaned);
            const history = { ...rules, updatedAt: head.updatedAt };
            if (history.pendingEntries) {
                const { pendingEntries: pending, ...other } = rules;
                if (
                    Array.isArray(pending) ||
                    typeof pending !== "object" ||
                    Object.keys(pending).length > store.HISTORY_MAX_ENTRIES ||
                    Object.entries(pending).some(
                        ([id, entry]) =>
                            !storage.validRecordId(id) ||
                            !id.startsWith("channel:") ||
                            entry?.id !== id ||
                            (entry.channelId &&
                                storage.channelKey(entry.channelId) !== storage.channelKey(id.split(":")[1]))
                    )
                )
                    throw migrationBlocked();
                measureRules(head, other, head.updatedAt, pending);
            }
            const beforeBytes = historyBytes(head);
            const now = Math.max(Date.now(), head.updatedAt + 1);
            const removed = [];
            const cleared = store.dropDeletedPending(history);
            const linked = await dropLinkedCopies(rows, head, history);
            for (const row of await readRows(rows, keys, head)) {
                if (
                    (!replaced && row.order <= head.checkedSequence) ||
                    !store.isolateLateEntry(history, row.entry, now)
                )
                    continue;
                rows.delete(row.entry.id);
                account(head, row, -1);
                removed.push(row.entry.id);
            }
            if (removed.length || cleared || linked || orphaned) {
                noteChange(head, head.updatedAt, removed);
                history.updatedAt = head.updatedAt = now;
                writeRules(meta, head, history, false);
                checkSize(head, beforeBytes);
            }
            if (prior.size)
                rememberVisibleProvisional(
                    meta,
                    history,
                    provisional.filter((id) => prior.has(id))
                );
            markReviewed(head, history);
            meta.put(head, "head");
            return head;
        });
    }

    // 화면이 놓친 알림들은 저장한 ID로 합쳐서 현재 절대값을 한 번씩만 읽는다.
    function changedSince(head, since, deletion) {
        if (!since) return null;
        if (since === head.updatedAt) return { ids: [], readIds: [] };
        if (deletion?.from === since && deletion.to === head.updatedAt) return deletion;
        const known = head.cursors?.includes(since) ?? head.changes.some((change) => change.from === since);
        if (!known) return null;
        const ids = [...new Set(head.changes.filter((change) => change.from >= since).flatMap((change) => change.ids))];
        return { ids, readIds: ids };
    }

    function contentEntry(entry, scope) {
        // 치지직 탭에는 재생·달력·정렬에 필요한 값만 보낸다. 활동, 후원, 복원 자료는 담지 않는다.
        const {
            id,
            channelId,
            channelName,
            title,
            titleHistory,
            liveId,
            replayVideoNo,
            videoNo,
            videoId,
            liveOpenDate,
            firstWatchedAt,
            lastWatchedAt,
            watchedSeconds,
            dailySeconds,
        } = entry;
        const metadata = {
            id,
            channelId,
            channelName,
            title,
            titleHistory,
            liveId,
            replayVideoNo,
            videoNo,
            videoId,
            liveOpenDate,
            firstWatchedAt,
            lastWatchedAt,
        };
        // 다시보기 핀에는 정확한 마지막 구간 끝 또는 그 대체 시각만 필요하다.
        if (scope === "vod") {
            const vodCutoff = globalThis.CheeseSpanner.vodLiveResumeModel.getEntryLastCutoff(entry, {
                normalized: true,
            });
            return { ...metadata, vodCutoff };
        }
        return {
            ...metadata,
            watchedSeconds,
            dailySeconds,
            sessionDetails: entry.sessionDetails?.map(
                ({
                    enteredAt,
                    startedAt,
                    leftAt,
                    endedAt,
                    lastWatchedAt,
                    watchedSeconds,
                    dailySeconds,
                    watchedRanges,
                }) => ({
                    enteredAt,
                    startedAt,
                    leftAt,
                    endedAt,
                    lastWatchedAt,
                    watchedSeconds,
                    dailySeconds,
                    watchedRanges,
                })
            ),
            retiredSessionCheckpoints: entry.retiredSessionCheckpoints?.map(({ leftAt, watchedSeconds }) => ({
                leftAt,
                watchedSeconds,
            })),
        };
    }

    // 정렬 요청이 있을 때만 채널별 구간 합집합을 계산한다. 여러 탭에서 같은 결과를
    // 재사용하며, 워커 재시작이나 변경 이력 누락 뒤에는 현재 저장값으로 다시 만든다.
    async function readRanking(meta, rows, cache, deletion) {
        const head = await request(meta.get("head"));
        if (cache?.updatedAt === head.updatedAt) return cache;
        const change = changedSince(head, cache?.updatedAt, deletion);
        const entries = Object.create(null);
        if (change) for (const id of change.ids) entries[id] = null;
        for (const { entry } of await readRows(rows, change?.readIds, head)) entries[entry.id] = entry;
        const index = new Map(change ? cache.index : undefined);
        const seconds = getChannelWatchSecondsById({ entries }, index, change ? cache.seconds : undefined);
        return { updatedAt: head.updatedAt, index, seconds };
    }

    async function readSnapshot(meta, rows, since, scope, channelId, projectCalendar, previous, deletion) {
        const head = await request(meta.get("head"));
        // 같은 커밋을 여러 탭에서 요청하면 직전 채널 조회 하나만 공유한다.
        // 요청 범위·삭제 반영 기준과 현재 커밋 시각까지 모두 일치해야 한다.
        if (
            channelId &&
            previous?.channelId === channelId &&
            previous.scope === scope &&
            previous.since === since &&
            previous.data.updatedAt === head.updatedAt
        )
            return previous.data;
        // 대량 삭제 ID 목록은 기록 화면에만 전달한다.
        const change = changedSince(head, since, scope === "page" ? deletion : null);
        const content = scope === "content" || scope === "vod" || scope === "calendar";
        const result = { updatedAt: head.updatedAt, entries: Object.create(null) };
        if (scope === "page" && head.pendingBytes) result.hasPendingWatches = true;
        if (scope === "vod" || scope === "calendar") result.view = scope;
        if (change) {
            result.partial = true;
            for (const id of change.ids) result.entries[id] = null;
        } else if (!content) {
            if (scope === "writer") Object.assign(result, await readRules(meta, head.pendingBytes));
            const donations = await request(meta.get("donations"));
            if (donations !== undefined) result.donationImport = donations;
        }
        const selected = await readRows(rows, change?.readIds, head, channelId, scope === "vod");
        if (scope === "calendar") {
            const entries = selected
                .map(({ entry }) => entry)
                .filter((entry) => storage.channelKey(entry.channelId) === channelId);
            for (const summary of projectCalendar({ entries })) result.entries[summary.id] = summary;
            return result;
        }
        for (const { entry } of selected) {
            if (
                channelId &&
                storage.channelKey(entry.channelId) !== channelId &&
                !(scope === "vod" && !entry.channelId)
            )
                continue;
            result.entries[entry.id] = content ? contentEntry(entry, scope) : entry;
        }
        return result;
    }

    function create({ factory, getLocal, setLocal, watchLocal, projectCalendar }) {
        let connection;
        let pending;
        let blockedAt;
        let unwatch;
        let ranking;
        let lastChannel;
        let lastDeletion;
        let prepared;
        function invalidate(db) {
            if (connection !== db) return;
            connection = null;
            ranking = null;
            lastChannel = null;
            lastDeletion = null;
            prepared = null;
        }

        async function publish(updatedAt, migrating = false) {
            const values = { [storage.key]: { database: storage.database, updatedAt } };
            if (migrating) values[storage.recentKey] = null;
            await setLocal(values);
            pending = undefined;
        }

        async function notify(updatedAt) {
            // 이미 커밋된 변경은 재실행하지 않는다. 알림 실패는 다음 접근·워커 재시작 때 복구한다.
            pending = updatedAt;
            try {
                await publish(updatedAt);
            } catch {
                // The database remains authoritative.
            }
        }

        function clearMigrationBackoff() {
            unwatch?.();
            unwatch = null;
        }

        async function verifyLocal(hash) {
            const data = await getLocal(storage.keys);
            if (hash !== (await sourceFingerprint(data[storage.key], data[storage.recentKey])))
                throw new Error("Conflicting local watch history");
        }

        function savedFingerprint(history) {
            const { entries, updatedAt, pendingEntries, donationImport, ...rules } = history;
            return sourceFingerprint([entries, updatedAt, rules, pendingEntries, donationImport], null);
        }

        async function recoverRollback(db, base, recent, head) {
            const hash = await sourceFingerprint(base, recent);
            const current = await transact(db, "readonly", (meta, rows) => readSnapshot(meta, rows, 0, "writer"));
            if (head.rollback?.input === hash) {
                if (head.rollback.saved !== (await savedFingerprint(current))) throw migrationBlocked();
            } else {
                let merged;
                try {
                    const { rollbackBase, ...raw } = base;
                    const initial = rollbackBase === undefined ? null : rollback.project(current);
                    if (initial) requirePreserved(rollbackBase === (await sourceFingerprint(initial, null)));
                    if (!initial || !rollback.same(initial, raw)) {
                        const source = normalizedSnapshot(raw);
                        checkMigration(raw, source);
                        merged = rollback.merge({ ...current }, source, initial);
                        if (rollback.same(current, merged)) merged = null;
                    }
                } catch (cause) {
                    throw migrationBlocked(cause);
                }
                if (merged) {
                    await verifyLocal(hash);
                    merged.updatedAt = Math.max(merged.updatedAt, head.updatedAt + 1, base.updatedAt);
                    head = await replaceSnapshot(db, merged, null, {
                        from: head.updatedAt,
                        input: hash,
                        saved: await savedFingerprint(merged),
                    });
                }
            }
            // 원본을 바꾸기 전에 DB 커밋과 입력값을 확인한다. 알림에 실패한 경우
            // 같은 구버전 쓰기를 다시 병합하지 않고 전환 표시만 재시도한다.
            await verifyLocal(hash);
            await publish(head.updatedAt, true);
            return head;
        }

        async function connect() {
            if (connection) {
                if (pending !== undefined) await notify(pending);
                return connection;
            }
            // 여러 탭이 같은 손상 원본을 연이어 읽고 정규화하지 않는다. 값이나 오류 객체는
            // 보관하지 않고, 두 키 중 하나가 바뀌거나 대기 시간이 지나면 다시 검사한다.
            if (unwatch) {
                const elapsed = Date.now() - blockedAt;
                if (elapsed >= 0 && elapsed < MIGRATION_RETRY_MS) throw migrationBlocked();
                clearMigrationBackoff();
            }
            const db = await openDatabase(factory, invalidate);
            try {
                const data = await getLocal(storage.keys);
                const base = data[storage.key];
                const recent = data[storage.recentKey];
                const marker = base?.database === storage.database;
                const returning = marker && rollback.matches(base);
                if (
                    marker &&
                    (recent != null ||
                        !Number.isSafeInteger(base.updatedAt) ||
                        base.updatedAt < 0 ||
                        (!returning && Object.keys(base).some((key) => !["database", "updatedAt"].includes(key))))
                )
                    throw new Error("Conflicting watch history marker");
                let needsReview = false;
                let orphaned = false;
                let head = await transact(db, "readonly", async (meta, rows) => {
                    const saved = await request(meta.get("head"));
                    if ((await request(rows.count())) !== (saved?.count ?? 0))
                        throw new Error("Incomplete watch history database");
                    if (saved) {
                        const rules = await readRules(meta);
                        orphaned = !saved.pendingBytes && (await request(meta.count("pendingEntries"))) > 0;
                        needsReview =
                            orphaned ||
                            (saved.checkedAt !== saved.updatedAt &&
                                Boolean(
                                    saved.checkedAt !== undefined ||
                                    rules.deletedLiveSessions ||
                                    rules.pendingLinks ||
                                    saved.pendingBytes
                                ));
                    }
                    return saved;
                });
                if (!head) {
                    if (marker || (!base && recent)) throw new Error("Missing watch history database or base");
                    head = await migrate(db, base, recent);
                } else if (
                    !returning &&
                    (marker
                        ? base.updatedAt > head.updatedAt
                        : (base || recent) &&
                          (!head.sourceHash || head.sourceHash !== (await sourceFingerprint(base, recent))))
                ) {
                    // 구버전에서 다시 쓴 이력과 이관 직전의 원본은 다르다. 어느 쪽도 덮어쓰지 않는다.
                    throw new Error("Conflicting watch history copies");
                } else if (!marker && (base || recent)) {
                    await migrate(db, base, recent, head);
                }
                if (needsReview) head = await reviewOlderWrites(db, orphaned);
                if (returning) head = await recoverRollback(db, base, recent, head);
                if (!head.mixedChannels) {
                    // 채널별 키를 세기 전의 DB는 기존 색인의 키만 한 번 확인한다.
                    await transact(db, "readwrite", async (meta, rows) => {
                        const current = await request(meta.get("head"));
                        current.mixedChannels = {};
                        const keys = rows.index("channel").openKeyCursor();
                        for (let cursor = await request(keys); cursor; cursor = await request(keys)) {
                            accountChannel(current, cursor.key, 1);
                            cursor.continue();
                        }
                        meta.put(current, "head");
                    });
                }
                // 이관 도중 종료됐다면, 디스크에 먼저 반영한 한 벌만 사용한다. 이전 키에서 삭제 전
                // 행을 재수입하지 않는다. 전환 표시가 실패하면 이전 키를 남기고 일반 쓰기를 보류한다.
                if (!marker) await publish(head.updatedAt, true);
                else if (!returning && base.updatedAt !== head.updatedAt) await notify(head.updatedAt);
                connection = db;
                return db;
            } catch (error) {
                db.close();
                if (error.code === "MIGRATION_BLOCKED") {
                    blockedAt = Date.now();
                    unwatch = watchLocal?.((changes) => {
                        if (storage.changed(changes)) clearMigrationBackoff();
                    });
                }
                throw error;
            }
        }

        async function cancelRollback() {
            const db = await connect();
            if (prepared) {
                await verifyLocal(prepared.hash);
                await publish(prepared.updatedAt, true);
                prepared = null;
            }
            return db;
        }

        return Object.freeze({
            async prepareRollback() {
                const db = await cancelRollback();
                const current = await transact(db, "readonly", (meta, rows) => readSnapshot(meta, rows, 0, "writer"));
                const copy = rollback.project(current);
                rollback.checkCapacity(copy);
                copy.rollbackBase = await sourceFingerprint(copy, null);
                const local = await getLocal(storage.keys);
                if (
                    !rollback.same(local[storage.key], { database: storage.database, updatedAt: current.updatedAt }) ||
                    local[storage.recentKey] != null
                )
                    throw new Error("Conflicting local watch history");
                const values = { [storage.key]: copy, [storage.recentKey]: null };
                await setLocal(values);
                // Chrome의 local 저장 과정에서 키 순서가 달라질 수 있어 저장한 값을 다시 대조한다.
                try {
                    const data = await getLocal(storage.keys);
                    if (!rollback.same(copy, data[storage.key]) || data[storage.recentKey] != null)
                        throw new Error("Incomplete rollback history");
                    prepared = {
                        updatedAt: current.updatedAt,
                        hash: await sourceFingerprint(data[storage.key], data[storage.recentKey]),
                    };
                } catch (error) {
                    invalidate(db);
                    db.close();
                    throw error;
                }
            },
            async cancelRollback() {
                await cancelRollback();
            },
            async initialize() {
                await connect();
            },
            async read({ since = 0, scope = "writer", channelId } = {}) {
                const db = await connect();
                channelId = storage.channelKey(channelId);
                if (scope === "ranking") {
                    ranking = await transact(db, "readonly", (meta, rows) =>
                        readRanking(meta, rows, ranking, lastDeletion)
                    );
                    ranking.usedAt = Date.now();
                    return { updatedAt: ranking.updatedAt, seconds: Array.from(ranking.seconds) };
                }
                const data = await transact(db, "readonly", (meta, rows) =>
                    readSnapshot(meta, rows, since, scope, channelId, projectCalendar, lastChannel, lastDeletion)
                );
                if (channelId && (scope === "calendar" || scope === "vod"))
                    lastChannel = { channelId, scope, since, data };
                return data;
            },
            async readDonations() {
                return transact(await connect(), "readonly", async (meta) => ({
                    donationImport: await request(meta.get("donations")),
                }));
            },
            async mutate(operation) {
                const { head, result, deletion } = await transact(await cancelRollback(), "readwrite", (meta, rows) =>
                    mutate(meta, rows, operation)
                );
                if (head) {
                    lastChannel = null;
                    lastDeletion = deletion;
                    if (ranking && (operation.kind === "clearHistory" || Date.now() - ranking.usedAt > RANKING_IDLE_MS))
                        ranking = null;
                    await notify(head.updatedAt);
                }
                return result;
            },
            // 백업 컨트롤러가 용량 검사까지 마친 같은 객체를 큐 안에서 전달한다.
            prepareSnapshot: normalizedSnapshot,
            async replace(history) {
                const head = await replaceSnapshot(await cancelRollback(), history);
                ranking = null;
                lastChannel = null;
                lastDeletion = null;
                await notify(head.updatedAt);
            },
        });
    }

    globalThis.CheeseSpannerWatchHistoryDatabase = Object.freeze({ create });
})();
