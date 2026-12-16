const assert = require("node:assert/strict");
const test = require("node:test");
const {
    NOW,
    DAY,
    ENTERED,
    load,
    snapshot,
    chat,
    createFile,
    plain,
} = require("./helpers/watch-history-backup-fixture.js");

test("a backup alias cannot silently reattach a pre-deletion session outside the approved file", () => {
    const { store, backup, merger } = load();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const targetRecordId = "live:100";
    const link = { kind: "migrateRecordId", sourceRecordId, targetRecordId };
    const provisional = snapshot({ id: sourceRecordId, sessionId: "b", seconds: 45 });
    const history = store.applyMutation({ tombstones: { [targetRecordId]: NOW } }, provisional, NOW + 1).history;
    const incoming = store.applyMutation(
        {},
        snapshot({ sessionId: "fresh", enteredAt: NOW + 1000, seconds: 25 }),
        NOW + 30000
    ).history;
    incoming.recordAliases[sourceRecordId] = { targetRecordId, migratedAt: NOW + 2000 };
    const file = () => backup.createBackup(incoming, { extensionVersion: "1.5.2", now: NOW + 30000 });
    const deferred = merger.mergeBackup(history, file(), { now: NOW + 31000 });
    assert.equal(deferred.items[0].reason, "ambiguous-history");
    assert.equal(deferred.changed, false);
    assert.deepEqual(plain(deferred.history.entries), plain(history.entries));
    const row = incoming.entries[targetRecordId];
    row.sessionDetails.push(provisional.session);
    row.sessions++;
    row.watchedSeconds += 45;
    row.dailySeconds[DAY] += 45;
    row.firstWatchedAt = ENTERED;
    const authorized = merger.mergeBackup(history, file(), { now: NOW + 32000 });
    assert.equal(authorized.summary.restored, 1);
    const final = store.applyMutation(authorized.history, link, NOW + 33000).history;
    assert.equal(final.entries[targetRecordId].watchedSeconds, 70);
});

test("linking two legacy aggregate rows with retired checkpoints retains their identities and totals", () => {
    const { store, backup, merger } = load();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const targetRecordId = "live:100";
    const old = store.applyMutation({}, snapshot(), NOW).history;
    const both = store.applyMutation(old, snapshot({ id: sourceRecordId, sessionId: "b", seconds: 45 }), NOW).history;
    for (const row of Object.values(both.entries)) {
        row.retiredSessionCheckpoints = [{ ...row.sessionDetails.pop(), checkpointedAt: NOW }];
        delete row.sessionDetails;
    }
    const file = createFile(backup, both);
    const restored = merger.mergeBackup({}, file, { now: NOW + 1 }).history;
    const result = store.applyMutation(
        restored,
        { kind: "migrateRecordId", sourceRecordId, targetRecordId },
        NOW + 2
    ).history;
    const saved = result.entries[targetRecordId];
    assert.equal(saved.sessionDetails, undefined);
    assert.deepEqual(plain(saved.retiredSessionCheckpoints.map((row) => row.id).sort()), ["b", "session-a"]);
    const replay = store.applyMutation(result, snapshot({ sessionId: "b", seconds: 45 }), NOW + 3).history;
    assert.equal(replay.entries[targetRecordId].watchedSeconds, 105);
    assert.equal(replay.entries[targetRecordId].sessions, 2);
});

test("file aliases cannot override a confirmed provisional broadcast identity, even after another import", () => {
    const { store, backup, merger } = load();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const source = snapshot({ id: sourceRecordId, sessionId: "b", seconds: 45 });
    source.entry.liveId = "333";
    const initial = store.applyMutation({}, source, NOW).history;
    const incoming = store.applyMutation({}, snapshot(), NOW).history;
    incoming.recordAliases[sourceRecordId] = { targetRecordId: "live:100", migratedAt: NOW };
    const file = createFile(backup, incoming);
    const conflict = merger.mergeBackup(initial, file, { now: NOW });
    assert.equal(conflict.items[0].reason, "identity-conflict");
    assert.deepEqual(plain(conflict.history), plain(initial));
    const update = createFile(
        backup,
        store.applyMutation({}, snapshot({ id: sourceRecordId, sessionId: "b", seconds: 50 }), NOW).history
    );
    const changed = merger.mergeBackup(initial, update, { now: NOW });
    assert.equal(changed.items[0].disposition, "updated");
    assert.equal(changed.history.entries[sourceRecordId].liveId, "333");
    assert.equal(merger.mergeBackup(changed.history, file, { now: NOW }).items[0].reason, "identity-conflict");
});

test("file aliases cannot revive local provisional time when the target deletion has been compacted", () => {
    const { store, backup, merger } = load();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const initial = store.applyMutation({}, snapshot({ id: sourceRecordId, sessionId: "b", seconds: 45 }), NOW).history;
    initial.compactedSessionBarrierAt = NOW;
    const incoming = store.applyMutation(
        {},
        snapshot({ sessionId: "after", enteredAt: NOW + 1, seconds: 20 }),
        NOW
    ).history;
    incoming.recordAliases[sourceRecordId] = { targetRecordId: "live:100", migratedAt: NOW + 1 };
    const file = createFile(backup, incoming);
    const result = merger.mergeBackup(initial, file, { now: NOW + 25000 });
    assert.equal(result.items[0].reason, "ambiguous-history");
    assert.equal(result.summary.restored, 0);
    assert.deepEqual(plain(result.history), plain(initial));
});

test("repeated links leave restored legacy dates, messages and fresh sessions intact after a deletion", () => {
    const { store, backup, merger } = load();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const targetRecordId = "live:100";
    const operation = { kind: "migrateRecordId", sourceRecordId, targetRecordId };
    for (const fromBackup of [true, false]) {
        const old = store.applyMutation({}, snapshot({ activities: [chat(1)] }), NOW).history;
        delete old.entries[targetRecordId].sessionDetails;
        if (fromBackup) old.recordAliases[sourceRecordId] = { targetRecordId, migratedAt: NOW - 1 };
        const file = createFile(backup, old);
        const removed = store.applyMutation(
            old,
            { kind: "deleteEntries", entryIds: [targetRecordId], cutoffAt: NOW },
            NOW
        ).history;
        let current = merger.mergeBackup(removed, file, { now: NOW + 1 }).history;
        if (!fromBackup) {
            current = store.applyMutation(
                current,
                snapshot({ id: sourceRecordId, sessionId: "b", enteredAt: NOW + 10, seconds: 10 }),
                NOW + 11000
            ).history;
            current = store.applyMutation(current, operation, NOW + 12000).history;
        }
        const entry = current.entries[targetRecordId];
        assert.equal(entry.firstWatchedAt, ENTERED);
        assert.equal(entry.lastWatchedAt, fromBackup ? ENTERED + 60000 : NOW + 10010);
        assert.equal(entry.watchedSeconds, fromBackup ? 60 : 70);
        assert.equal(entry.activityDaily[DAY].chatCount, 1);
        const repeated = store.applyMutation(current, operation, NOW + 13000);
        assert.equal(repeated.changed, false);
        assert.deepEqual(plain(repeated.history.entries[targetRecordId]), plain(entry));
        if (fromBackup) assert.equal(merger.mergeBackup(repeated.history, file, { now: NOW + 14000 }).changed, false);
        const later = store.applyMutation(
            repeated.history,
            { kind: "deleteEntries", entryIds: [sourceRecordId], cutoffAt: NOW + 15000 },
            NOW + 15000
        );
        assert.equal(later.history.entries[targetRecordId], undefined);
    }
});

test("a newer provisional backup with empty metadata keeps the live title, channel and replay link", () => {
    const { store, backup, merger } = load();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const targetRecordId = "live:100";
    const base = store.applyMutation({}, snapshot(), NOW).history;
    const fields = {
        title: "원래 제목",
        channelName: "채널",
        liveOpenDate: "2026-09-28 11:40:00",
        thumbnailUrl: "https://pstatic.net/test.jpg",
        replayVideoNo: "568",
    };
    Object.assign(base.entries[targetRecordId], fields);
    const op = snapshot({ id: sourceRecordId, sessionId: "b", seconds: 85 });
    op.entry.channelName = op.entry.title = op.session.title = "";
    const other = store.applyMutation({}, op, NOW).history;
    const combined = merger.mergeBackup(base, createFile(backup, other), { now: NOW + 1 }).history;
    const out = store.applyMutation(combined, { kind: "migrateRecordId", sourceRecordId, targetRecordId }, NOW + 2);
    const live = out.history.entries[targetRecordId];
    assert.equal(live.watchedSeconds, 145);
    for (const [key, value] of Object.entries(fields)) assert.equal(live[key], value);
    assert.equal(createFile(backup, out.history).records.length, 1);
});

for (const scenario of ["session", "chat", "replay"]) {
    test("a provisional link keeps both imported rows intact on conflicting " + scenario + " identity", () => {
        const { store, backup, merger } = load();
        const sourceRecordId = "channel:channel-a:provisional:b";
        const targetRecordId = "live:100";
        const original = store.applyMutation({}, snapshot({ activities: [chat(1)] }), NOW).history;
        const other = snapshot({
            id: sourceRecordId,
            sessionId: scenario === "session" ? "session-a" : "b",
            enteredAt: ENTERED + 100,
            seconds: 75,
        });
        const both = store.applyMutation(original, other, NOW).history;
        const live = both.entries[targetRecordId];
        const provisional = both.entries[sourceRecordId];
        if (scenario === "chat") {
            provisional.activities = plain(live.activities);
            provisional.activities[0].text = "서로 다른 내용";
            provisional.activityDaily = plain(live.activityDaily);
        }
        if (scenario === "replay") {
            live.replayVideoNo = "568";
            provisional.videoId = "789";
        }
        const file = createFile(backup, both);
        const restored = merger.mergeBackup({}, file, { now: NOW }).history;
        const before = plain(restored);
        const linked = store.applyMutation(
            restored,
            { kind: "migrateRecordId", sourceRecordId, targetRecordId },
            NOW + 1
        );
        assert.equal(linked.result.reason, "identity-conflict");
        assert.equal(linked.changed, false);
        assert.deepEqual(plain(linked.history.entries), before.entries);
        assert.deepEqual(plain(linked.history.recordAliases), {});
        const aliasFile = plain(file);
        aliasFile.records = aliasFile.records.filter((row) => row.id === targetRecordId);
        aliasFile.recordAliases = [{ sourceRecordId, targetRecordId, migratedAt: NOW }];
        const imported = merger.mergeBackup(restored, aliasFile, { now: NOW + 2 });
        assert.equal(imported.items[0].reason, "identity-conflict");
        assert.deepEqual(plain(imported.history), before);
    });
}

test("linking a matching session ID never combines conflicting daily totals or disjoint coverage", () => {
    const { store, backup, merger } = load();
    const midnight = Date.parse("2026-09-28T00:00:00+09:00");
    const source = "channel:channel-a:provisional:tab-b";
    const target = "live:100";
    const link = { kind: "migrateRecordId", sourceRecordId: source, targetRecordId: target };
    for (const mode of ["different days", "checkpoint", "disjoint", "duplicate", "tail"]) {
        const acrossDays = mode === "different days" || mode === "checkpoint";
        const enteredAt = acrossDays ? midnight - 60_000 : ENTERED;
        const first = snapshot({ id: target, enteredAt, sessionId: "tab-b" });
        if (acrossDays) first.session.dailySeconds = { "2026-09-27": 60 };
        const next = snapshot({ id: source, enteredAt, sessionId: "tab-b", seconds: mode === "tail" ? 120 : 60 });
        if (mode !== "duplicate") {
            next.session.leftAt = next.entry.lastWatchedAt = enteredAt + 120_000;
            next.session.watchedRanges = [{ startAt: enteredAt + 60_000, endAt: next.session.leftAt }];
        }
        const history = store.applyMutation({}, first, NOW).history;
        if (acrossDays) {
            const direct = store.applyMutation(history, { ...next, recordId: target }, NOW);
            assert.equal(direct.result.reason, "identity-conflict", mode);
            assert.equal(direct.changed, false);
            assert.deepEqual(plain(direct.history.entries), plain(history.entries));
        }
        const separate = store.applyMutation(history, next, NOW).history;
        if (mode === "checkpoint") {
            const entry = separate.entries[source];
            entry.retiredSessionCheckpoints = [{ ...entry.sessionDetails.pop(), checkpointedAt: NOW }];
        }
        const before = createFile(backup, separate);
        const restored = merger.mergeBackup({}, before, { now: NOW }).history;
        const linked = store.applyMutation(restored, link, NOW + 1);
        if (mode === "duplicate" || mode === "tail") {
            assert.equal(linked.result.status, "applied", mode);
            assert.equal(createFile(backup, linked.history).records.length, 1);
            assert.equal(linked.history.entries[target].watchedSeconds, next.session.watchedSeconds);
        } else {
            assert.equal(linked.result.reason, "identity-conflict", mode);
            assert.equal(linked.changed, false);
            assert.deepEqual(plain(createFile(backup, linked.history)), plain(before));
        }
    }
});

test("a running session that rewinds across KST midnight preserves observed days, bounds and deletion barriers", () => {
    const { store, backup, merger } = load();
    const enteredAt = Date.parse("2026-09-28T00:00:05+09:00");
    const first = snapshot({ enteredAt });
    const history = store.applyMutation({}, first, first.session.leftAt).history;
    const rewound = enteredAt - 3600_000;
    const next = snapshot({ enteredAt, seconds: 120 });
    next.entry.lastWatchedAt = next.session.leftAt = rewound + 60_000;
    next.session.dailySeconds = { [DAY]: 60, "2026-09-27": 60 };
    const range = { startAt: rewound, endAt: next.session.leftAt };
    next.session.watchedRanges = [...first.session.watchedRanges, range];
    const operation = store.normalizeMutationEnvelope(next, next.session.leftAt);
    const outcome = store.applySessionUpdate(history, operation, next.session.leftAt);
    assert.equal(outcome.result.status, "applied");
    const entry = outcome.history.entries["live:100"];
    assert.equal(entry.watchedSeconds, 120);
    assert.deepEqual(plain(entry.dailySeconds), next.session.dailySeconds);
    const stored = entry.sessionDetails[0];
    assert.equal(stored.enteredAt, rewound);
    assert.equal(stored.leftAt, first.session.leftAt);
    assert.deepEqual(plain(stored.watchedRanges), [range, ...first.session.watchedRanges]);
    const file = createFile(backup, outcome.history);
    const restored = merger.mergeBackup({}, file, { now: NOW });
    assert.deepEqual(plain(createFile(backup, restored.history)), plain(file));
    assert.equal(store.applyMutation(restored.history, operation, next.session.leftAt).changed, false);
    assert.throws(() => store.applyMutation({}, operation, next.session.leftAt), /future/);
    const protectedHistory = { ...history, tombstones: { "live:100": rewound + 1000 } };
    const refused = store.applyMutation(protectedHistory, operation, next.session.leftAt);
    assert.equal(refused.result.reason, "deleted");
    assert.deepEqual(plain(refused.history.entries), plain(history.entries));
    const noEvidence = { ...next, session: { ...next.session, watchedRanges: [] }, earlierRanges: [range] };
    const unverified = store.applyMutation(history, noEvidence, next.session.leftAt);
    assert.equal(unverified.changed, false);
    assert.deepEqual(plain(unverified.history.entries), plain(history.entries));
});
