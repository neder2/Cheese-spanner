const assert = require("node:assert/strict");
const test = require("node:test");
const fakeIDB = require("fake-indexeddb");
const { harness, request, mutation } = require("./helpers/watch-history-background.js");
const { openWorker, rollingSnapshot, trackDatabase } = require("./helpers/watch-history-database.js");
const { NOW, ENTERED, load, snapshot, chat, plain } = require("./helpers/watch-history-backup-fixture.js");

function oldRows(count) {
    return Array.from({ length: count }, (_, index) => ({
        id: "live:old-" + index,
        channelId: "channel-a",
        watchedSeconds: 60,
        lastWatchedAt: ENTERED - count + index,
    }));
}

function fragmentedSession() {
    return {
        ...snapshot().session,
        leftAt: NOW,
        watchedRanges: Array.from({ length: 200 }, (_, i) => {
            const startAt = ENTERED + i * 600;
            return { startAt, endAt: startAt + 300 };
        }),
    };
}

for (const shape of ["array", "map", "recent"]) {
    test(
        "migrates the " + shape + " layout before sending small notifications and persists across worker restarts",
        async () => {
            const h = openWorker();
            const { key, recentKey, database } = h.storage;
            const old = oldRows(130);
            const entries = shape === "array" ? old : Object.fromEntries(old.map((row) => [row.id, row]));
            h.local[key] = {
                entries,
                updatedAt: 1,
                tombstones: { "live:gone": NOW },
                donationImport: { owner: "fixture", months: { "2026-09": [] } },
            };
            if (shape === "recent") {
                h.local[key].recentRequired = true;
                const row = { ...old[0], watchedSeconds: 99 };
                h.local[recentKey] = { baseUpdatedAt: 1, updatedAt: 2, entries: { [row.id]: row } };
            }
            const migrated = await h.read();
            assert.equal(Object.keys(migrated.entries).length, 130);
            assert.equal(migrated.entries["live:old-0"].watchedSeconds, shape === "recent" ? 99 : 60);
            assert.equal(migrated.donationImport.owner, "fixture");
            assert.deepEqual(h.local, {
                [key]: { database, updatedAt: shape === "recent" ? 2 : 1 },
                [recentKey]: null,
            });
            assert.equal((await h.mutate(snapshot({ id: "live:gone" }))).reason, "deleted");
            await Promise.all([
                h.mutate(snapshot()),
                h.mutate(snapshot({ seconds: 90 })),
                h.mutate(snapshot({ sessionId: "second" })),
            ]);
            const restarted = h.restart();
            const saved = await restarted.read();
            assert.equal(saved.entries["live:100"].watchedSeconds, 150);
            assert.equal(saved.entries["live:100"].sessionDetails.length, 2);
            assert.equal(saved.donationImport.owner, "fixture");
            assert.equal(saved.updatedAt, h.local[key].updatedAt);
            assert.equal(saved.tombstones["live:gone"], NOW);
            assert.equal(h.counts().reads, 1);
            assert.ok(JSON.stringify(h.local).length < 180);
            assert.equal(h.local[key].entries, undefined);
        }
    );
}

test("fragmented ranges stay exact in storage, patches, ranking, backup and restore", async (t) => {
    const h = openWorker();
    const put = fakeIDB.IDBObjectStore.prototype.put;
    let written;
    t.mock.method(fakeIDB.IDBObjectStore.prototype, "put", function (...args) {
        if (this.name === "broadcasts") written = structuredClone(args[0]);
        return put.apply(this, args);
    });
    const op = snapshot();
    op.entry.channelId = "e".repeat(32);
    op.session = fragmentedSession();
    op.entry.lastWatchedAt = NOW;
    const original = plain(op);
    await h.mutate(op);
    assert.deepEqual(op, original);
    const pairs = written.entry.sessionDetails[0].watchedRanges;
    assert.ok(pairs instanceof Float64Array);
    assert.deepEqual(
        Array.from(pairs),
        op.session.watchedRanges.flatMap(({ startAt, endAt }) => [startAt, endAt])
    );
    const next = h.restart();
    const before = await next.read();
    const row = before.entries[op.recordId];
    assert.deepEqual(plain(row.sessionDetails[0].watchedRanges), op.session.watchedRanges);
    assert.equal(written.bytes, Buffer.byteLength(JSON.stringify({ [op.recordId]: row })) - 1);
    written = undefined;
    assert.equal((await next.mutate(op)).status, "applied");
    assert.equal(written, undefined);
    assert.equal(next.local[h.storage.key].updatedAt, before.updatedAt);
    const rank = await next.send({ ...next.query(), view: "ranking" }, next.live);
    assert.deepEqual(plain(rank.history.seconds), [[op.entry.channelId, 60]]);
    await next.mutate({ kind: "setReplayVideoNo", recordId: op.recordId, videoNo: "123" });
    const delta = await next.view(before.updatedAt, next.live);
    assert.equal(delta.partial, true);
    assert.deepEqual(delta.entries[op.recordId].sessionDetails[0].watchedRanges, op.session.watchedRanges);
    const exported = await next.send(request("export"));
    assert.equal(exported.ok, true);
    const backup = exported.result.backup;
    assert.deepEqual(plain(backup.records[0].watch.sessionDetails[0].watchedRanges), op.session.watchedRanges);
    const target = openWorker();
    const preview = await target.send(request("preview", { backup }));
    assert.equal(preview.ok, true);
    const restored = await target.send(
        request("import", { backup, confirmationToken: preview.result.confirmationToken })
    );
    assert.equal(restored.result.status, "applied");
    const imported = (await target.restart().read()).entries[op.recordId];
    assert.deepEqual(plain(imported.sessionDetails[0].watchedRanges), op.session.watchedRanges);
});

test("rolling snapshots retain overlap across KST midnight, a restart, late delivery and repeated imports", async () => {
    const h = openWorker();
    const channelId = "c".repeat(32);
    const enteredAt = Date.parse("2026-09-27T14:47:30Z");
    const intervals = Array.from({ length: 300 }, (_, i) => {
        const startAt = enteredAt + i * 5000 + 1000;
        return { startAt, endAt: startAt + 4000 };
    });
    function update(sessionId, count, id) {
        const op = snapshot({ id, sessionId, enteredAt, seconds: count * 4 });
        op.entry.channelId = channelId;
        op.entry.lastWatchedAt = op.session.leftAt = enteredAt + count * 5000;
        op.session.watchedRanges = intervals.slice(0, count).slice(-200);
        op.session.dailySeconds = { "2026-09-27": 600, "2026-09-28": (count - 150) * 4 };
        op.session.closed = count === intervals.length;
        return op;
    }
    const tabs = [["a"], ["b"], ["c", "live:101"]];
    for (const [tab, id] of tabs) await h.mutate(update(tab, 180, id));
    const next = h.restart();
    const cursor = (await next.read()).updatedAt;
    for (const [tab, id] of tabs) await next.mutate(update(tab, 300, id));
    const patch = await next.view(cursor, next.live);
    assert.equal(patch.partial, true);
    assert.deepEqual(patch.entries["live:100"].sessionDetails[0].watchedRanges, intervals);
    const version = patch.updatedAt;
    await next.mutate(update("a", 180));
    assert.equal((await next.read()).updatedAt, version);
    const verify = async (worker) => {
        const row = (await worker.read()).entries["live:100"];
        assert.equal(row.sessions, 2);
        assert.equal(row.watchedSeconds, 2400);
        assert.ok(row.sessionDetails.every((session) => session.closed));
        for (const session of row.sessionDetails) assert.deepEqual(plain(session.watchedRanges), intervals);
        const rank = await worker.send({ ...worker.query(), view: "ranking" }, worker.live);
        assert.deepEqual(plain(rank.history.seconds), [[channelId, 1200]]);
        const calendar = await worker.send({ ...worker.query(), channelId }, worker.live);
        const entry = calendar.history.entries["live:100"];
        assert.equal(entry.watchedSeconds, 1200);
        assert.deepEqual(plain(entry.dailySeconds), { "2026-09-27": 600, "2026-09-28": 600 });
    };
    await verify(next);
    const { backup } = (await next.send(request("export"))).result;
    const target = openWorker();
    for (let pass = 0; pass < 2; pass++) {
        const preview = await target.send(request("preview", { backup }));
        assert.equal(preview.ok, true);
        const restored = await target.send(
            request("import", { backup, confirmationToken: preview.result.confirmationToken })
        );
        assert.equal(restored.ok, true);
        await verify(target.restart());
    }
    await next.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
    assert.equal((await next.mutate(update("b", 300))).reason, "deleted");
    assert.equal((await next.restart().read()).entries["live:100"], undefined);
});

test("a deferred first save and a recovery fill the same gaps once without changing session totals or deletion rules", async () => {
    const h = openWorker();
    const first = rollingSnapshot(600, "live:100", 600);
    const all = first.session.watchedRanges;
    first.session.watchedRanges = all.slice(-200);
    const second = plain(first);
    second.session.id = "another-tab";
    const prefix = all.slice(0, -200);
    const send = (op) => h.send(mutation(op), h.live);
    assert.equal((await send({ ...first, earlierRanges: prefix })).result.status, "applied");
    assert.equal((await send(second)).result.status, "applied");
    const partial = await h.read();
    const recovery = { ...second, earlierRanges: prefix };
    const restored = h.restart();
    const deliver = () => restored.send(mutation(recovery), restored.live);
    assert.equal((await deliver()).result.status, "applied");
    const patch = await restored.view(partial.updatedAt, restored.live);
    assert.equal(patch.partial, true);
    const row = patch.entries[first.recordId];
    assert.equal(row.sessionDetails.length, 2);
    assert.equal((await restored.read()).entries[first.recordId].sessions, 2);
    assert.equal(row.watchedSeconds, 1200);
    for (const session of row.sessionDetails) assert.deepEqual(session.watchedRanges, all);
    const { watchedSeconds } = restored.context.CheeseSpanner.utils.getUniqueWatchTotals(row, row.sessionDetails);
    assert.equal(watchedSeconds, 600);
    await deliver();
    assert.equal((await restored.read()).updatedAt, patch.updatedAt);
    await restored.mutate({ kind: "deleteEntries", entryIds: [first.recordId], cutoffAt: NOW });
    assert.equal((await deliver()).result.reason, "deleted");
    assert.equal((await restored.restart().read()).entries[first.recordId], undefined);
});

test("recent and earlier transport limits are independent and never widen the current session", async () => {
    const h = openWorker();
    const update = rollingSnapshot(8400, "live:100", 8400);
    const { maxSessionRanges, maxSnapshotRanges } = h.storage;
    const all = update.session.watchedRanges;
    const op = { ...update, earlierRanges: all.slice(0, -maxSnapshotRanges) };
    const send = (op) => h.send(mutation(op), h.live);
    assert.equal((await send(update)).ok, true);
    const recent = (await h.read()).entries[update.recordId].sessionDetails[0];
    assert.deepEqual(plain(recent.watchedRanges), all.slice(-maxSnapshotRanges));
    assert.equal((await send(op)).ok, true);
    const full = (await h.read()).entries[update.recordId].sessionDetails[0];
    assert.equal(full.watchedSeconds, update.session.watchedSeconds);
    assert.deepEqual(plain(full.watchedRanges), all.slice(-maxSessionRanges));
    const other = rollingSnapshot(400, "live:102");
    const { enteredAt, leftAt } = other.session;
    other.earlierRanges = [
        { startAt: enteredAt - 1000, endAt: enteredAt - 1 },
        { startAt: leftAt + 1, endAt: leftAt + 1000 },
        { startAt: enteredAt + 2, endAt: enteredAt + 1 },
    ];
    assert.equal((await send(other)).ok, true);
    const saved = (await h.read()).entries[other.recordId].sessionDetails[0];
    assert.deepEqual(plain(saved.watchedRanges), other.session.watchedRanges);
});

test("invalid stored time pairs abort before replacing the record or publishing a revision", async (t) => {
    const h = openWorker();
    const operation = { ...snapshot(), session: fragmentedSession() };
    await h.mutate(operation);
    const initial = plain(await h.read());
    const revision = h.local[h.storage.key].updatedAt;
    const get = fakeIDB.IDBObjectStore.prototype.get;
    const mock = t.mock.method(fakeIDB.IDBObjectStore.prototype, "get", function (...args) {
        const req = get.apply(this, args);
        if (this.name === "broadcasts")
            req.addEventListener("success", () => {
                req.result.entry.sessionDetails[0].watchedRanges = new Float64Array([1, 2, 3]);
            });
        return req;
    });
    await assert.rejects(h.mutate(snapshot({ sessionId: "newer" })), /range/i);
    mock.mock.restore();
    assert.equal(h.local[h.storage.key].updatedAt, revision);
    assert.deepEqual(plain(await h.restart().read()), initial);
});

test("a tick only touches its own row, returning to an old broadcast and rotating at 2,000 never rebuilds history", async (t) => {
    const h = openWorker();
    const { key } = h.storage;
    const entries = oldRows(2000);
    // Stable tie at the cut line. A new equally old row must not displace either record.
    entries[1].lastWatchedAt = entries[0].lastWatchedAt;
    h.local[key] = { entries, updatedAt: 10 };
    await h.read();
    const calls = trackDatabase(t);
    await h.mutate(snapshot({ id: "live:old-5" }));
    assert.deepEqual(
        calls.filter(([name]) => name === "broadcasts"),
        [
            ["broadcasts", "get", "live:old-5"],
            ["broadcasts", "put", "live:old-5"],
        ]
    );
    assert.equal(
        calls.some(([, , key]) => key === "donations"),
        false
    );
    calls.length = 0;
    await h.mutate(snapshot({ id: "live:earlier", enteredAt: entries[0].lastWatchedAt - 60000 }));
    assert.equal(calls.filter(([name, op]) => name === "broadcasts" && op !== "get").length, 0);
    const revision = h.local[key].updatedAt;
    calls.length = 0;
    await h.mutate(snapshot());
    assert.ok(calls.some(([name]) => name === "age"));
    assert.deepEqual(
        calls.filter(([name, op]) => name === "broadcasts" && op === "delete"),
        [["broadcasts", "delete", "live:old-1"]]
    );
    const delta = await h.view(revision);
    assert.equal(delta.partial, true);
    assert.equal(delta.entries["live:old-1"], null);
    assert.equal(delta.entries["live:100"].watchedSeconds, 60);
    for (let n = 0; n < 35; n++) await h.mutate(snapshot({ id: "live:n" + n }));
    assert.equal(
        calls.some(([, operation]) => ["getAll", "clear", "add"].includes(operation)),
        false
    );
    assert.equal(calls.filter(([name, op]) => name === "broadcasts" && op === "put").length, 36);
    const all = await h.restart().view(revision);
    assert.equal(all.partial, undefined);
    assert.equal(Object.keys(all.entries).length, 2000);
    assert.equal(all.entries["live:old-0"], undefined);
    assert.equal(all.entries["live:earlier"], undefined);
    assert.equal(all.entries["live:old-5"].watchedSeconds, 120);
});

test("a large selection keeps unseen broadcasts and newer sessions, clearing only a complete selection", async (t) => {
    const h = openWorker();
    const entries = oldRows(2000);
    const entryIds = entries.map((entry) => entry.id);
    h.local[h.storage.key] = { entries, updatedAt: 10 };
    await h.read();
    const retainedId = entryIds[5];
    const unseenId = entryIds[1999];
    await h.mutate(snapshot({ id: retainedId }));
    const calls = trackDatabase(t);
    const rowCalls = () => calls.filter(([name]) => name === "broadcasts").map(([, method]) => method);
    const selected = [...entryIds.slice(0, -1), "live:gone"];
    const deletion = { kind: "deleteEntries", entryIds: selected, cutoffAt: ENTERED - 1 };
    await h.mutate(deletion);
    assert.equal(rowCalls().filter((op) => op === "getAll").length, 1);
    assert.equal(rowCalls().includes("get"), false);
    assert.equal(rowCalls().includes("clear"), false);
    const retained = await h.read();
    assert.deepEqual(Object.keys(retained.entries).sort(), [retainedId, unseenId].sort());
    assert.equal(retained.entries[retainedId].watchedSeconds, 60);
    assert.equal(retained.tombstones["live:gone"], ENTERED - 1);
    const complete = { kind: "deleteEntries", entryIds, cutoffAt: NOW };
    calls.length = 0;
    assert.equal((await h.mutate(complete)).status, "applied");
    assert.deepEqual(rowCalls(), ["getAll", "clear"]);
    calls.length = 0;
    assert.equal((await h.mutate(complete)).status, "unchanged");
    assert.deepEqual(rowCalls(), []);
    const again = h.restart();
    assert.equal((await again.mutate(snapshot({ id: retainedId }))).reason, "deleted");
    assert.deepEqual(Object.keys((await again.read()).entries), []);
});

test("a committed bulk deletion rereads only newer survivors for the exact page and rank revision", async (t) => {
    const h = openWorker();
    const channelId = "a".repeat(32);
    const rows = oldRows(160).map((row) => ({ ...row, channelId, firstWatchedAt: ENTERED - 300000 }));
    h.local[h.storage.key] = { entries: rows, updatedAt: 10 };
    const keep = rows[5].id;
    const op = snapshot({ id: keep, seconds: 90 });
    op.entry.channelId = channelId;
    await h.mutate(op);
    const before = await h.view(0);
    const rank = async () => {
        const result = await h.send({ ...h.query(), view: "ranking" }, h.live);
        assert.equal(result.ok, true);
        return Object.fromEntries(result.history.seconds);
    };
    assert.ok((await rank())[channelId] > 70 * 60 + 90);
    const selected = rows.slice(0, 90).map((r) => r.id);
    const deletion = { kind: "deleteEntries", entryIds: [...selected, "live:unknown", keep], cutoffAt: ENTERED - 1 };
    h.failWrite();
    assert.equal((await h.mutate(deletion)).status, "applied");
    const calls = trackDatabase(t);
    const page = await h.view(before.updatedAt);
    assert.equal(page.partial, true);
    assert.deepEqual(Object.keys(page.entries).sort(), [...selected].sort());
    assert.equal(page.entries[keep].watchedSeconds, 90);
    for (const id of selected) if (id !== keep) assert.equal(page.entries[id], null);
    assert.deepEqual(await rank(), { [channelId]: 70 * 60 + 90 });
    assert.deepEqual(
        calls.filter(([name]) => name === "broadcasts"),
        [
            ["broadcasts", "get", keep],
            ["broadcasts", "get", keep],
        ]
    );
    const patched = h.storage.patch(before, page);
    assert.equal(Object.keys(patched.entries).length, 71);
    const again = await h.view(before.updatedAt);
    assert.deepEqual(again, page);
    const content = await h.view(before.updatedAt, h.live);
    assert.equal(content.partial, undefined);
    assert.equal(Object.hasOwn(content.entries, selected[0]), false);
    const older = await h.view(10);
    assert.equal(older.partial, undefined);
    const restarted = await h.restart().view(before.updatedAt);
    assert.equal(restarted.partial, undefined);
    assert.deepEqual(plain(patched.entries), restarted.entries);
    assert.equal(restarted.updatedAt, page.updatedAt);
    assert.equal((await h.view(page.updatedAt)).partial, true);
    await h.mutate({ kind: "clearHistory", cutoffAt: NOW });
    assert.deepEqual((await h.view(before.updatedAt)).entries, {});
});

test("only a verified history page can request packed ranges and every millisecond survives the round trip", async () => {
    const h = openWorker();
    const query = { ...h.query(), view: "page" };
    for (const sender of [h.live, { ...h.sender, frameId: 1 }, { ...h.sender, documentId: "" }]) {
        assert.equal((await h.send(query, sender)).ok, false);
    }
    assert.equal((await h.send({ ...query, channelId: "b".repeat(32) })).ok, false);
    assert.deepEqual(h.counts(), { reads: 0, writes: 0 });
    await h.mutate(rollingSnapshot(200));
    await h.mutate(rollingSnapshot(300));
    await h.mutate(rollingSnapshot(200, "live:101"));
    const original = await h.view(0);
    const ranges = (history, id = "live:100") => history.entries[id].sessionDetails[0].watchedRanges;
    const wire = plain(await h.send(query));
    assert.equal(wire.ok, true);
    assert.equal(ranges(wire.history).deltaMs.length, 600);
    assert.deepEqual(ranges(wire.history).deltaMs.slice(0, 6), [ranges(original)[0].startAt, 1000, 1, 1000, 1, 1000]);
    assert.deepEqual(ranges(wire.history, "live:101"), ranges(original, "live:101"));
    assert.deepEqual(ranges(await h.view(0, h.live)), ranges(original));
    assert.deepEqual(await h.view(0), original);
    const runtime = h.context.chrome.runtime;
    runtime.sendMessage = (message, reply) => h.send(message).then((result) => reply(plain(result)));
    const read = (since = 0) => h.storage.read(h.context.chrome.storage.local, { since, view: "page" });
    assert.deepEqual(plain(await read()), original);
    await h.mutate(rollingSnapshot(400));
    const patch = await read(original.updatedAt);
    assert.equal(patch.partial, true);
    assert.deepEqual(plain(patch), await h.view(original.updatedAt));
    const all = await h.view(0);
    assert.deepEqual(plain(h.storage.patch(original, patch)).entries, all.entries);
    assert.deepEqual(await h.restart().view(0), all);
});

test("page range encoding bounds, rejects damaged pairs and preserves tombstones and full-precision values", async () => {
    const h = openWorker();
    const all = rollingSnapshot(8192, "live:100", 8192).session.watchedRanges;
    const fractional = all.map(({ startAt, endAt }) => ({ startAt: startAt + 0.5, endAt }));
    const snapshot = {
        partial: true,
        updatedAt: 50,
        entries: {
            "live:100": { sessionDetails: [{ watchedRanges: all }, { watchedRanges: fractional }] },
            "live:101": null,
        },
    };
    const compact = h.storage.packPage(snapshot);
    const [encoded, direct] = compact.entries["live:100"].sessionDetails;
    assert.equal(encoded.watchedRanges.deltaMs.length, 16384);
    assert.equal(snapshot.entries["live:100"].sessionDetails[0].watchedRanges, all);
    assert.equal(direct.watchedRanges, fractional);
    assert.equal(compact.entries["live:101"], null);
    h.context.chrome.runtime.sendMessage = (_, reply) => reply({ ok: true, history: compact });
    const read = () => h.storage.read(h.context.chrome.storage.local, { since: 10, view: "page" });
    assert.deepEqual(plain(await read()), snapshot);
    for (const invalid of [
        [],
        [1],
        [-1, 1],
        [0, 100],
        [10, 0],
        [10, 5, -1, 2],
        [1, "2"],
        [1, 0.5],
        [Number.MAX_SAFE_INTEGER, 2],
        [8.64e15 - 3, 2, 1, 1],
        Array(16386).fill(1),
    ]) {
        encoded.watchedRanges.deltaMs = invalid;
        await assert.rejects(read(), /Invalid watch range/);
    }
});

test("only trusted readers can request history, and a CHZZK frame cannot choose the history page projection", async () => {
    const h = openWorker();
    for (const sender of [
        { ...h.live, id: "other" },
        { ...h.live, frameId: 1 },
        { ...h.live, url: "https://example.test/" },
        { ...h.sender, documentId: undefined },
        { ...h.sender, url: h.sender.url + "?from=web" },
        { ...h.sender, frameId: 2 },
    ])
        assert.equal((await h.send(h.query(), sender)).ok, false);
    for (const invalid of [
        { version: 2 },
        { since: -1 },
        { since: "all" },
        { scope: "page" },
        { entries: [] },
        { view: "page" },
        { view: "vod" },
        { channelId: "" },
        { channelId: ["a".repeat(32)] },
        { view: "ranking", channelId: "f".repeat(32) },
    ])
        assert.equal((await h.send({ ...h.query(), ...invalid }, h.live)).ok, false);
    for (const extra of [{ view: "ranking" }, { channelId: "f".repeat(32) }])
        assert.equal((await h.send({ ...h.query(), ...extra }, h.sender)).ok, false);
    const privateSender = { ...h.live, tab: { id: 2, incognito: true } };
    assert.equal((await h.send(mutation(snapshot()), privateSender)).result.reason, "incognito");
    assert.deepEqual(h.counts(), { reads: 0, writes: 0 });
    const entry = snapshot({ activities: [chat(1), chat(2, "donation")] });
    assert.equal((await h.send(mutation(entry), h.live)).ok, true);
    await h.mutate({
        kind: "replaceDonationMonths",
        snapshot: {
            owner: "private-owner",
            startedAt: NOW - 1,
            startMonth: "2026-09",
            endMonth: "2026-09",
            months: { "2026-09": [] },
        },
    });
    const history = await h.view(0);
    assert.equal(history.entries["live:100"].activities.length, 2);
    assert.equal(history.donationImport.owner, "private-owner");
    for (const sender of [h.live, privateSender]) {
        const content = await h.view(0, sender);
        assert.equal(content.entries["live:100"].sessionDetails[0].watchedRanges.length, 1);
        assert.doesNotMatch(
            JSON.stringify(content),
            /같은 내용|author:|donation|activities|activityDaily|private-owner|backupRestore|tombstones|recordAliases/
        );
    }
});

test("ranking reuses channel unions across tabs, invalidates deletions and reconstructs after worker restart", async (t) => {
    const h = openWorker();
    const a = "a".repeat(32);
    const b = "b".repeat(32);
    const write = (channelId, id, offset, seconds) => {
        const operation = snapshot({
            id,
            enteredAt: ENTERED + offset * 1000,
            seconds,
            activities: offset ? [] : [chat(3)],
        });
        operation.entry.channelId = channelId;
        return h.mutate(operation);
    };
    await write(a, "live:1", 0, 60);
    await write(a, "live:2", 30, 60);
    await write(b, "live:3", 0, 60);
    const calls = trackDatabase(t);
    const rank = async (worker, tab = 2) => {
        const result = await worker.send({ ...worker.query(), view: "ranking" }, { ...worker.live, tab: { id: tab } });
        assert.equal(result.ok, true);
        assert.deepEqual(Object.keys(result.history).sort(), ["seconds", "updatedAt"]);
        return Object.fromEntries(result.history.seconds);
    };
    assert.deepEqual(await rank(h), { [a]: 90, [b]: 60 });
    calls.length = 0;
    assert.deepEqual(await rank(h, 3), { [a]: 90, [b]: 60 });
    assert.ok(calls.every(([name]) => name === "meta"));
    await write(a, "live:2", 30, 80);
    calls.length = 0;
    assert.deepEqual(await rank(h, 4), { [a]: 110, [b]: 60 });
    assert.deepEqual(
        calls.filter(([name]) => name === "broadcasts"),
        [["broadcasts", "get", "live:2"]]
    );
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:2", "live:3"], cutoffAt: NOW });
    assert.deepEqual(await rank(h), { [a]: 60 });
    for (let i = 1; i <= 18; i++) await write(a, "live:1", 0, 60 + i);
    assert.deepEqual(await rank(h), { [a]: 78 });
    const next = h.restart();
    assert.deepEqual(await rank(next), { [a]: 78 });
    await next.mutate({ kind: "clearHistory", cutoffAt: NOW });
    assert.deepEqual(await rank(next), {});
});

test("calendar reads one indexed channel and returns removals for missing or unrelated changed rows", async (t) => {
    const h = openWorker();
    const a = "a".repeat(32);
    const b = "b".repeat(32);
    const write = (channelId, id, seconds) => {
        const op = snapshot({ id, seconds, activities: [chat(2)] });
        op.entry.channelId = channelId;
        return h.mutate(op);
    };
    await write(a, "live:1", 60);
    await write(b, "live:2", 65);
    const calls = trackDatabase(t);
    const channel = async (channelId, since = 0) => {
        const response = await h.send({ ...h.query(since), channelId }, h.live);
        assert.equal(response.ok, true);
        assert.doesNotMatch(JSON.stringify(response), /activities|author:|같은 내용/);
        return plain(response.history);
    };
    const first = await channel(a);
    assert.deepEqual(Object.keys(first.entries), ["live:1"]);
    assert.deepEqual(Object.keys((await channel(b)).entries), ["live:2"]);
    assert.ok(!calls.some(([name, method]) => name === "broadcasts" && method === "getAll"));
    await write(b, "live:2", 72);
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:1"], cutoffAt: NOW });
    calls.length = 0;
    const delta = await channel(a, first.updatedAt);
    assert.equal(delta.partial, true);
    assert.deepEqual(delta.entries, { "live:1": null, "live:2": null });
    assert.ok(!calls.some(([name]) => name === "broadcasts"), "no full row lookup for other channels or deletions");
    assert.deepEqual(plain(h.storage.patch(first, delta)), await channel(a));
});

test("calendar totals, channel, view and cursor belong to one commit even when tabs alternate", async (t) => {
    const h = openWorker();
    const channelId = "b".repeat(32);
    const key = "live:100";
    const op = { ...snapshot({ activities: [chat(2)] }), session: fragmentedSession() };
    op.entry.channelId = channelId;
    const firstOp = await h.mutate(op);
    assert.equal(firstOp.status, "applied");
    const read = async (options = {}, tab = 2) => {
        const r = await h.send({ ...h.query(), channelId, ...options }, { ...h.live, tab: { id: tab } });
        assert.equal(r.ok, true);
        assert.doesNotMatch(
            JSON.stringify(r),
            /sessionDetails|watchedRanges|activities|author:|같은 내용|retiredSessionCheckpoints/
        );
        return plain(r.history);
    };
    const gets = t.mock.method(fakeIDB.IDBIndex.prototype, "getAll");
    const initial = await read();
    assert.equal(initial.view, "calendar");
    assert.equal(initial.entries[key].watchedSeconds, 60);
    assert.deepEqual(initial.entries[key].dailySeconds, { "2026-09-28": 60 });
    const another = await read({}, 3);
    assert.deepEqual(another, initial);
    assert.equal(gets.mock.callCount(), 1, "two tabs share the same summary");
    const vod = await read({ view: "vod" });
    assert.equal(vod.entries[key].vodCutoff.cutoffMs, NOW - 300);
    assert.equal(vod.entries[key].dailySeconds, undefined);
    assert.deepEqual(await read(), initial);
    assert.deepEqual((await read({ channelId: "a".repeat(32) })).entries, {});
    assert.deepEqual((await read({ since: initial.updatedAt })).entries, {});
    assert.deepEqual(await read(), initial);
    await h.mutate({ kind: "deleteEntries", entryIds: [key], cutoffAt: NOW });
    const delta = await read({ since: initial.updatedAt });
    assert.deepEqual(delta.entries, { [key]: null });
    assert.deepEqual((await read()).entries, {});
    assert.deepEqual((await read({ view: "vod" })).entries, {});
});

test("replay updates send only metadata and preserve the exact range, checkpoint and legacy cutoff rules", async () => {
    const h = openWorker();
    const channelId = "a".repeat(32);
    const rows = oldRows(4);
    for (const row of rows) row.channelId = channelId;
    rows[0].sessionDetails = [fragmentedSession()];
    rows[1].sessionDetails = [{ ...fragmentedSession(), watchedRanges: [], leftAt: NOW - 10 }];
    rows[2].retiredSessionCheckpoints = [{ ...snapshot().session, checkpointedAt: NOW }];
    h.local[h.storage.key] = { entries: rows, updatedAt: 1 };
    const model = h.context.CheeseSpanner.vodLiveResumeModel;
    const view = async (since = 0) => {
        const response = await h.send({ ...h.query(since), channelId, view: "vod" }, h.live);
        assert.equal(response.ok, true);
        assert.equal(response.history.view, "vod");
        assert.doesNotMatch(
            JSON.stringify(response),
            /sessionDetails|retiredSessionCheckpoints|watchedRanges|dailySeconds/
        );
        return plain(response.history);
    };
    const first = await view();
    const positions = (history) => plain(model.extractHistoryEntries(history));
    assert.deepEqual(positions(first), positions(await h.read()));
    assert.deepEqual(first.entries[rows[0].id].vodCutoff, { cutoffMs: NOW - 300, hasExactRanges: true });
    assert.deepEqual(first.entries[rows[1].id].vodCutoff, { cutoffMs: NOW - 10, hasExactRanges: false });
    assert.deepEqual(first.entries[rows[2].id].vodCutoff, { cutoffMs: ENTERED + 60000, hasExactRanges: false });
    assert.deepEqual(first.entries[rows[3].id].vodCutoff, { cutoffMs: rows[3].lastWatchedAt, hasExactRanges: false });
    const update = snapshot({ id: "live:100", seconds: 77 });
    update.entry.channelId = channelId;
    await h.mutate(update);
    const delta = await view(first.updatedAt);
    assert.equal(delta.partial, true);
    assert.deepEqual(positions(h.storage.patch(first, delta)), positions(await h.read()));
});

test("replay channel scope includes old unassigned broadcasts without disclosing private data or other channels", async () => {
    const h = openWorker();
    const channelId = "b".repeat(32);
    const [old, own, unrelated] = oldRows(3);
    delete old.channelId;
    old.replayVideoNo = "100";
    old.activities = [chat(3)];
    own.channelId = channelId;
    h.local[h.storage.key] = {
        entries: [old, own, unrelated],
        updatedAt: 1,
        donationImport: { owner: "private-owner", months: { "2026-09": [] } },
    };
    const view = async (since = 0) => {
        const r = await h.send({ ...h.query(since), view: "vod", channelId }, h.live);
        assert.equal(r.ok, true);
        assert.doesNotMatch(JSON.stringify(r), /private-owner|author:|activities|같은 내용|donationImport/);
        return plain(r.history);
    };
    const first = await view();
    assert.deepEqual(Object.keys(first.entries), [old.id, own.id]);
    assert.equal(first.entries[old.id].replayVideoNo, "100");
    await h.mutate({ kind: "deleteEntries", entryIds: [old.id], cutoffAt: NOW });
    const changed = await view(first.updatedAt);
    assert.deepEqual(changed.entries, { [old.id]: null });
    assert.deepEqual(plain(h.storage.patch(first, changed)), await view());
});

test("returning after repeated saves of the same broadcasts reads only their latest rows, even across restart", async (t) => {
    const h = openWorker();
    h.local[h.storage.key] = { entries: oldRows(90), updatedAt: 10 };
    const views = [await h.view(0)];
    const ids = ["live:100", "live:101", "live:102", "live:103"];
    const counts = new Map();
    for (let i = 0; i < 72; i++) {
        const id = ids[i % ids.length];
        const seconds = 60 + Math.floor(i / 4);
        assert.equal((await h.mutate(snapshot({ id, seconds }))).status, "applied");
        counts.set(id, seconds);
        if ([0, 3, 17, 31, 60, 69].includes(i)) views.push(await h.view(0));
    }
    assert.equal((await h.mutate({ kind: "deleteEntries", entryIds: [ids[0]], cutoffAt: NOW })).status, "applied");
    const restarted = h.restart();
    const latest = await restarted.view(0);
    assert.equal((await restarted.view(11)).partial, undefined, "unknown cursors still require all rows");
    const calls = trackDatabase(t);
    for (const before of views) {
        const delta = await restarted.view(before.updatedAt);
        assert.equal(delta.partial, true);
        assert.equal(delta.entries[ids[0]], null);
        assert.equal(delta.entries[ids[3]].watchedSeconds, counts.get(ids[3]));
        assert.deepEqual(plain(h.storage.patch(before, delta)).entries, latest.entries);
    }
    assert.equal(
        calls.some(([name, method]) => name === "broadcasts" && method === "getAll"),
        false
    );
    assert.deepEqual(Object.keys((await restarted.view(views.at(-1).updatedAt)).entries).sort(), [
        ids[0],
        ids[2],
        ids[3],
    ]);
    await restarted.mutate({ kind: "clearHistory", cutoffAt: NOW });
    const cleared = await restarted.view(views[1].updatedAt);
    assert.equal(cleared.partial, undefined);
    assert.deepEqual(cleared.entries, {});
});

test("repeated saves never let a cursor skip an eviction, a new broadcast or a missing group", async () => {
    const h = openWorker();
    h.local[h.storage.key] = { entries: oldRows(2000), updatedAt: 10 };
    const before = await h.view(0);
    for (let seconds = 60; seconds < 85; seconds++) await h.mutate(snapshot({ seconds }));
    const delta = await h.view(before.updatedAt);
    assert.equal(delta.partial, true);
    assert.equal(delta.entries["live:old-0"], null);
    assert.equal(delta.entries["live:100"].watchedSeconds, 84);
    assert.deepEqual(plain(h.storage.patch(before, delta)).entries, (await h.view(0)).entries);
    for (let i = 0; i < 17; i++) await h.mutate(snapshot({ id: "live:" + (101 + i) }));
    const all = await h.view(before.updatedAt);
    assert.equal(all.partial, undefined);
    assert.equal(Object.keys(all.entries).length, 2000);
    assert.equal(all.entries["live:old-0"], undefined);
    assert.ok(all.entries["live:117"]);
});

test("only the most recent 1,024 actual cursors can reuse a compacted list of changes", async () => {
    const h = openWorker();
    h.local[h.storage.key] = { entries: oldRows(2), updatedAt: 10 };
    const before = await h.view(0);
    let edge;
    for (let i = 0; i < 1025; i++) {
        const operation = snapshot({ enteredAt: NOW - 2_000_000, seconds: 60 + i });
        assert.equal((await h.mutate(operation)).status, "applied");
        if (!i) edge = await h.view(0);
    }
    const restarted = h.restart();
    const expired = await restarted.view(before.updatedAt);
    assert.equal(expired.partial, undefined);
    assert.equal(Object.keys(expired.entries).length, 3);
    const delta = await restarted.view(edge.updatedAt);
    assert.equal(delta.partial, true);
    assert.deepEqual(Object.keys(delta.entries), ["live:100"]);
    assert.deepEqual(plain(h.storage.patch(edge, delta)).entries, expired.entries);
});

test("a missed notification or restart catches up by absolute rows and deletions, including full state after clear", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    const initial = await h.view(0, h.live);
    await h.mutate(snapshot({ seconds: 75 }));
    await h.mutate(snapshot({ id: "live:second" }));
    await h.mutate(snapshot({ seconds: 90, activities: [chat(7)] }));
    const next = h.restart();
    const changed = await next.view(initial.updatedAt, h.live);
    assert.equal(changed.partial, true);
    assert.equal(changed.entries["live:100"].watchedSeconds, 90);
    assert.equal(changed.entries["live:100"].activities, undefined);
    assert.deepEqual(plain(next.storage.patch(initial, changed)), await next.view(0, h.live));
    assert.deepEqual((await next.view(changed.updatedAt)).entries, {});
    await next.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
    await next.mutate(snapshot({ id: "live:third" }));
    const deleted = await next.view(changed.updatedAt);
    assert.equal(deleted.partial, true);
    assert.equal(deleted.entries["live:100"], null);
    assert.equal(deleted.entries["live:third"].watchedSeconds, 60);
    assert.equal((await next.mutate(snapshot())).reason, "deleted");
    await next.mutate({ kind: "clearHistory", cutoffAt: NOW });
    const full = await next.view(deleted.updatedAt);
    assert.equal(full.partial, undefined);
    assert.deepEqual(full.entries, {});
});

test("oldest-activity index applies the global cap across timestamps and ties without scanning ordinary history", async (t) => {
    const h = openWorker();
    const { store } = load();
    const entries = oldRows(120);
    entries[0].sessionDetails = [fragmentedSession()];
    for (let group = 0; group < 6; group++) {
        entries[group].activities = Array.from({ length: 500 }, (_, i) => {
            const row = chat(i + (group < 2 ? 0 : 500 * group), group % 2 ? "donation" : "chat");
            row.id = row.id.replace("author", "user" + group);
            return row;
        });
        entries[group].activityDaily = { "2026-09-28": { chatCount: 500, donationCount: 0, donationCheese: 0 } };
        entries[group].chatCutoffAt = 1;
    }
    h.local[h.storage.key] = { entries, updatedAt: 10 };
    const before = await h.read();
    const calls = trackDatabase(t);
    const operation = snapshot({ activities: [chat(3300), chat(3301, "donation"), chat(3302)] });
    const expected = store.applyMutation(plain(before), operation, NOW).history;
    await h.mutate(operation);
    assert.equal(
        calls.some(([, method]) => method === "getAll"),
        false
    );
    assert.ok(calls.some(([name]) => name === "firstActivity"));
    const result = await h.view(10);
    assert.equal(result.partial, true);
    assert.deepEqual(Object.keys(result.entries).sort(), ["live:100", "live:old-0", "live:old-1"]);
    assert.deepEqual(plain(await h.read()), plain(expected));
    const saved = await h.restart().read();
    assert.equal(Object.values(saved.entries).flatMap((row) => row.activities || []).length, 3000);
    assert.deepEqual(plain(saved.entries["live:old-0"].activityDaily), entries[0].activityDaily);
    const oldActivity = entries[0].activities[0];
    const late = snapshot({ id: entries[0].id, activities: [oldActivity] });
    await h.mutate(late);
    assert.equal(
        (await h.read()).entries[entries[0].id].activities.some((a) => a.id === oldActivity.id),
        false
    );
});

test("migration, alias resolution, replay links and cutoff checks share one atomic writer after a restart", async () => {
    const h = openWorker();
    const sourceRecordId = "channel:channel-a:provisional:session-a";
    const targetRecordId = "live:100";
    const provisional = snapshot({ id: sourceRecordId });
    await h.mutate(provisional);
    await h.mutate(snapshot({ sessionId: "session-b", seconds: 80 }));
    await h.mutate({ kind: "migrateRecordId", sourceRecordId, targetRecordId });
    const restarted = h.restart();
    await restarted.mutate(snapshot({ id: sourceRecordId, seconds: 100 }));
    await restarted.mutate({ kind: "setReplayVideoNo", recordId: sourceRecordId, videoNo: "111" });
    const before = await restarted.read();
    assert.equal(before.entries[sourceRecordId], undefined);
    assert.equal(before.entries[targetRecordId].watchedSeconds, 180);
    assert.equal(before.entries[targetRecordId].replayVideoNo, "111");
    await restarted.mutate({ kind: "deleteEntries", entryIds: [sourceRecordId], cutoffAt: NOW });
    assert.equal((await restarted.mutate(provisional)).reason, "deleted");
    assert.equal((await restarted.mutate(snapshot())).reason, "deleted");
    assert.deepEqual(Object.keys((await restarted.read()).entries), []);
    await restarted.mutate({ kind: "clearHistory", cutoffAt: NOW });
    assert.equal((await restarted.restart().mutate(snapshot({ id: "live:300" }))).reason, "deleted");
});

test("migration never replaces incomplete, duplicate, unreadable or unsupported legacy data", async () => {
    const probe = openWorker();
    const { key, recentKey } = probe.storage;
    for (const data of [
        { [key]: "bad" },
        { [key]: { entries: ["bad"] } },
        { [key]: { entries: oldRows(2), version: 999 } },
        { [key]: { entries: oldRows(2), updatedAt: Number.MAX_SAFE_INTEGER } },
        { [key]: { database: "unknown-storage" } },
        { [key]: { entries: [...oldRows(1), ...oldRows(1)] } },
        { [key]: { entries: {}, recentRequired: true, updatedAt: 1 } },
        { [key]: { entries: {}, recentRequired: true, updatedAt: 1 }, [recentKey]: { baseUpdatedAt: 2, entries: {} } },
        { [recentKey]: { baseUpdatedAt: 1, entries: {} } },
    ]) {
        const h = openWorker({ local: plain(data) });
        await assert.rejects(h.mutate(snapshot()));
        assert.deepEqual(h.local, data);
        assert.equal(h.counts().writes, 0);
    }
    probe.local[key] = { entries: oldRows(10) };
    probe.failRead();
    await assert.rejects(probe.read(), { message: "read failed" });
    assert.equal(probe.counts().writes, 0);
    assert.equal(Object.keys((await probe.read()).entries).length, 10);
    const blocked = openWorker({
        indexedDB: {
            open() {
                throw new Error("database denied");
            },
        },
    });
    await assert.rejects(blocked.mutate(snapshot()), /database denied/);
    assert.equal(blocked.counts().writes, 0);
});

test("packed ranges use the exact JSON byte limit and an extra byte rolls back the entire change", async () => {
    const h = openWorker();
    const { store } = load();
    const op = { ...snapshot(), session: fragmentedSession() };
    const history = store.applyMutation(null, op, NOW).history;
    // Fill the rest of the legacy metadata without changing any watched intervals.
    history.extra = "가🙂";
    const link = { kind: "setReplayVideoNo", recordId: op.recordId, videoNo: "1" };
    const after = store.applyMutation(history, link, NOW).history;
    const limit = 10 * 1024 * 1024;
    history.extra += "x".repeat(limit - Buffer.byteLength(JSON.stringify(after)));
    h.local[h.storage.key] = plain(history);
    assert.equal((await h.mutate(link)).status, "applied");
    const saved = await h.read();
    assert.equal(Buffer.byteLength(JSON.stringify(saved)), limit);
    await assert.rejects(h.mutate({ ...link, videoNo: "12" }), /quota/);
    assert.equal(h.local[h.storage.key].updatedAt, saved.updatedAt);
    const persisted = await h.restart().read();
    assert.equal(persisted.updatedAt, saved.updatedAt);
    assert.equal(persisted.entries[op.recordId].replayVideoNo, "1");
    assert.deepEqual(plain(persisted.entries[op.recordId].sessionDetails[0].watchedRanges), op.session.watchedRanges);
});

test("extended ranges use only their own bytes above the ordinary quota, including backup planning", async () => {
    const h = openWorker();
    const { store, merger } = load();
    const { key, extendedRangeBudget, extendedRangeBytes } = h.storage;
    const first = rollingSnapshot(200);
    const history = store.applyMutation(null, first, NOW).history;
    const limit = 10 * 1024 * 1024;
    history.extra = "경계🙂";
    history.extra += "x".repeat(limit - Buffer.byteLength(JSON.stringify(history)));
    h.local[key] = plain(history);
    assert.equal(Buffer.byteLength(JSON.stringify(await h.read())), limit);
    assert.equal((await h.mutate(rollingSnapshot(300))).status, "applied");
    const next = h.restart();
    const saved = await next.read();
    const entry = saved.entries[first.recordId];
    const ranges = entry.sessionDetails[0].watchedRanges;
    assert.deepEqual(plain(ranges), rollingSnapshot(300, first.recordId, 300).session.watchedRanges);
    const ordinary = plain(entry);
    ordinary.sessionDetails[0].watchedRanges = ordinary.sessionDetails[0].watchedRanges.slice(-200);
    const extra = Buffer.byteLength(JSON.stringify(entry)) - Buffer.byteLength(JSON.stringify(ordinary));
    assert.equal(extendedRangeBytes(entry), extra);
    assert.equal(Buffer.byteLength(JSON.stringify(saved)), limit + extra);
    await assert.rejects(next.mutate({ kind: "setReplayVideoNo", recordId: first.recordId, videoNo: "1" }), /quota/);
    assert.equal((await next.read()).updatedAt, saved.updatedAt);

    const { backup } = (await next.send(request("export"))).result;
    const restored = merger.mergeBackup(undefined, backup, { now: NOW });
    const baseBytes = Buffer.byteLength(JSON.stringify(restored.history)) - extra;
    const plan = (maxStorageBytes, allowance) =>
        merger.mergeBackup(undefined, backup, { now: NOW, maxStorageBytes, extendedRangeBudget: allowance });
    assert.equal(plan(baseBytes, extendedRangeBudget).changed, true);
    assert.throws(() => plan(baseBytes - 1, extendedRangeBudget), { code: "LIMIT_EXCEEDED" });
    assert.throws(() => plan(baseBytes, 0), { code: "LIMIT_EXCEEDED" });
});

test("full detail space reserves ordinary snapshots and releases space on deletion without fabricating gaps", async () => {
    const h = openWorker();
    const { key, maxSnapshotRanges, maxSessionRanges, extendedRangeBudget } = h.storage;
    assert.equal(maxSnapshotRanges, 200);
    assert.equal(maxSessionRanges, 8192);
    const unit = JSON.stringify(rollingSnapshot(1).session.watchedRanges[0]).length + 1;
    let remaining = Math.floor(extendedRangeBudget / unit);
    const rows = [];
    while (remaining > 0) {
        const extra = Math.min(remaining, maxSessionRanges - maxSnapshotRanges);
        const count = maxSnapshotRanges + extra;
        const op = rollingSnapshot(count, "live:" + (500 + rows.length), count);
        rows.push({
            ...op.entry,
            id: op.recordId,
            sessions: 1,
            watchedSeconds: count,
            dailySeconds: op.session.dailySeconds,
            sessionDetails: [op.session],
        });
        remaining -= extra;
    }
    h.local[key] = { entries: rows, updatedAt: 3 };
    const first = rows[0].id;
    const update = rollingSnapshot(maxSessionRanges + 1, first);
    await h.mutate(update);
    const atLimit = (await h.read()).entries[first].sessionDetails[0].watchedRanges;
    assert.equal(atLimit.length, maxSessionRanges);
    assert.deepEqual(plain(atLimit[0]), rows[0].sessionDetails[0].watchedRanges[1]);
    assert.deepEqual(plain(atLimit.at(-1)), update.session.watchedRanges.at(-1));

    // A single overlong message can never claim the expanded storage allowance.
    const incoming = rollingSnapshot(300, "live:100", 300);
    await h.mutate(incoming);
    const next = h.restart();
    await next.mutate(rollingSnapshot(400));
    const clipped = (await next.read()).entries[incoming.recordId].sessionDetails[0];
    assert.equal(clipped.watchedSeconds, 400);
    assert.deepEqual(plain(clipped.watchedRanges), rollingSnapshot(400).session.watchedRanges);
    await next.mutate({ kind: "deleteEntries", entryIds: [first], cutoffAt: NOW });
    const reopened = next.restart();
    await reopened.mutate(rollingSnapshot(500));
    const recovered = (await reopened.read()).entries[incoming.recordId].sessionDetails[0];
    assert.equal(recovered.watchedSeconds, 500);
    assert.deepEqual(
        plain(recovered.watchedRanges),
        rollingSnapshot(500, incoming.recordId, 300).session.watchedRanges
    );
    assert.equal((await reopened.mutate(update)).reason, "deleted");
});

test("a large legacy import never truncates to meet the byte limit, refuses growth and permits deletion", async () => {
    const h = openWorker();
    const rows = oldRows(400);
    const titleHistory = Array.from({ length: 20 }, (_, i) => ({
        title: "가".repeat(470) + i,
        firstSeenAt: ENTERED - 100_000 + i * 2000,
        lastSeenAt: ENTERED - 99_000 + i * 2000,
    }));
    for (const row of rows) row.titleHistory = titleHistory;
    h.local[h.storage.key] = { entries: rows, updatedAt: 7 };
    const initial = await h.read();
    assert.ok(Buffer.byteLength(JSON.stringify(initial)) > 10 * 1024 * 1024);
    assert.equal(Object.keys(initial.entries).length, 400);
    await assert.rejects(h.mutate(snapshot()), /quota/);
    assert.equal(h.local[h.storage.key].updatedAt, 7);
    const restored = h.restart();
    const history = await restored.read();
    assert.equal(Object.keys(history.entries).length, 400);
    assert.equal(history.entries["live:100"], undefined);
    assert.equal(history.entries["live:old-399"].titleHistory.length, 20);
    await restored.mutate({ kind: "deleteEntries", entryIds: rows.slice(0, 90).map((row) => row.id), cutoffAt: NOW });
    assert.equal((await restored.mutate(snapshot())).status, "applied");
    const next = await restored.view(7);
    assert.equal(next.partial, undefined, "a large removal invalidates the bounded change list");
    assert.equal(Object.keys(next.entries).length, 311);
    assert.equal(next.entries["live:old-1"], undefined);
    assert.equal(next.entries["live:100"].watchedSeconds, 60);
});

test("startup retries a large interrupted transition before the first view and skips empty or migrated storage", async () => {
    const { key, database } = openWorker().storage;
    const retry = async (h) => {
        const listener = h.startupListeners.find((fn) => fn === h.context.resumeLargeWatchHistoryMigration);
        assert.ok(listener);
        listener();
        await new Promise(setImmediate);
        await h.context.enqueueWatchHistoryTask(() => {});
    };
    for (const local of [{}, { [key]: { updatedAt: 1, entries: oldRows(1) } }]) {
        const h = harness({ local, indexedDB: new fakeIDB.IDBFactory(), bytesInUse: true });
        const before = h.counts();
        await retry(h);
        assert.deepEqual(h.counts(), before);
    }
    const original = { entries: oldRows(32), updatedAt: 23 };
    const local = { [key]: plain(original) };
    const indexedDB = new fakeIDB.IDBFactory();
    const interrupted = harness({ local, indexedDB, bytesInUse: true });
    interrupted.failWrite();
    await assert.rejects(interrupted.context.readWatchHistory(), { message: "write failed" });
    assert.deepEqual(local[key], original);
    const resumed = harness({ local, indexedDB, bytesInUse: true });
    await retry(resumed);
    assert.deepEqual(local[key], { database, updatedAt: 23 });
    assert.equal(Object.keys((await resumed.context.readWatchHistory()).entries).length, 32);
    assert.equal(resumed.counts().writes, 1);
    const done = harness({ local, indexedDB, bytesInUse: true });
    const before = done.counts();
    await retry(done);
    assert.deepEqual(done.counts(), before);
});

test("failed transition leaves legacy keys readable, a committed update with a lost notification survives, missing IDB never resets history", async () => {
    const h = openWorker();
    const { key } = h.storage;
    const original = { entries: oldRows(2), updatedAt: 1 };
    h.local[key] = plain(original);
    h.failWrite();
    await assert.rejects(h.mutate(snapshot()), { message: "write failed" });
    assert.deepEqual(h.local[key], original);
    const next = h.restart();
    assert.equal(Object.keys((await next.read()).entries).length, 2);
    next.failWrite();
    assert.equal((await next.mutate(snapshot())).status, "applied");
    assert.equal(next.local[key].updatedAt, 1);
    const recovered = next.restart();
    const read = await recovered.read();
    assert.equal(recovered.local[key].updatedAt, read.updatedAt);
    assert.equal(read.entries["live:100"].watchedSeconds, 60);
    const lost = openWorker({ local: plain(h.local) });
    await assert.rejects(lost.mutate(snapshot()), /Missing watch history/);
    assert.equal(lost.counts().writes, 0);
    const noAPI = harness({ local: plain(h.local) });
    await assert.rejects(noAPI.context.enqueueWatchHistoryMutation(snapshot()), /database required/);
    assert.equal(noAPI.counts().writes, 0);
});

test("aborted transactions preserve both rows and barriers and leave the queue usable", async (t) => {
    const h = openWorker();
    await h.mutate(snapshot());
    const before = plain(await h.read());
    const local = plain(h.local);
    const put = fakeIDB.IDBObjectStore.prototype.put;
    let fail = true;
    t.mock.method(fakeIDB.IDBObjectStore.prototype, "put", function (...args) {
        const req = put.apply(this, args);
        if (fail && this.name === "meta" && args[1] === "head") {
            fail = false;
            req.onsuccess = () => this.transaction.abort();
        }
        return req;
    });
    const remove = { kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW };
    await assert.rejects(h.mutate(remove), /abort/i);
    assert.deepEqual(plain(await h.read()), before);
    assert.deepEqual(h.local, local);
    await h.mutate(remove);
    assert.equal((await h.mutate(snapshot())).reason, "deleted");
});

test("migration and backup rollback after partially scheduled writes; restore preserves current donations and deleted-session barriers", async (t) => {
    const h = openWorker();
    const base = { entries: oldRows(3), updatedAt: 2 };
    h.local[h.storage.key] = plain(base);
    const add = fakeIDB.IDBObjectStore.prototype.add;
    let fail = true;
    t.mock.method(fakeIDB.IDBObjectStore.prototype, "add", function (...args) {
        const req = add.apply(this, args);
        if (fail && this.name === "broadcasts") {
            fail = false;
            req.onsuccess = () => this.transaction.abort();
        }
        return req;
    });
    await assert.rejects(h.read());
    assert.deepEqual(h.local[h.storage.key], base);
    assert.equal(Object.keys((await h.read()).entries).length, 3);
    const other = openWorker();
    await other.mutate(snapshot({ activities: [chat(0), chat(1, "donation")] }));
    const exported = await other.send(request("export"));
    assert.equal(exported.ok, true);
    const backup = exported.result.backup;
    assert.equal(backup.records[0].chat.messages.length, 1);
    assert.doesNotMatch(JSON.stringify(backup), /"donation"/);
    await other.mutate({ kind: "clearHistory", cutoffAt: NOW - 100 });
    await other.mutate({
        kind: "replaceDonationMonths",
        snapshot: {
            owner: "owner",
            startedAt: NOW - 50,
            startMonth: "2026-09",
            endMonth: "2026-09",
            months: { "2026-09": [] },
        },
    });
    const before = plain(await other.read());
    const restore = async () => {
        const preview = await other.send(request("preview", { backup }));
        assert.equal(preview.ok, true);
        return other.send(request("import", { backup, confirmationToken: preview.result.confirmationToken }));
    };
    fail = true;
    assert.equal((await restore()).error.code, "STORAGE_WRITE_FAILED");
    assert.deepEqual(plain(await other.read()), before);
    assert.equal((await restore()).result.status, "applied");
    const after = await other.restart().read();
    assert.equal(after.donationImport.owner, "owner");
    assert.equal(after.entries["live:100"].activities.length, 1);
    assert.equal((await other.mutate(snapshot({ sessionId: "another" }))).reason, "deleted");
    assert.equal((await restore()).result.status, "unchanged");
});

test("recovery distinguishes an interrupted copy from a different legacy writer even at the same timestamp", async () => {
    const h = openWorker();
    const { key } = h.storage;
    h.local[key] = { entries: oldRows(3), updatedAt: 123 };
    h.failWrite();
    await assert.rejects(h.read(), { message: "write failed" });
    const original = plain(h.local);
    h.local[key].entries[0].watchedSeconds++;
    const changed = plain(h.local);
    await assert.rejects(h.restart().mutate(snapshot()), /Conflicting/);
    assert.deepEqual(h.local, changed);
    Object.assign(h.local, original);
    const restarted = h.restart();
    assert.equal((await restarted.read()).entries["live:old-0"].watchedSeconds, 60);
    await restarted.mutate(snapshot());
    const current = plain(h.local);
    for (const other of [
        original[key],
        { ...current[key], entries: oldRows(1) },
        { ...current[key], updatedAt: NOW + 100 },
    ]) {
        h.local[key] = plain(other);
        await assert.rejects(h.restart().mutate(snapshot()), /Conflicting/);
        assert.deepEqual(h.local[key], other);
    }
    Object.assign(h.local, current);
    assert.equal((await h.restart().read()).entries["live:100"].watchedSeconds, 60);
});

test("interleaved sessions, replay links, activities and barriers match the full writer, including missed notifications", async () => {
    let h = openWorker();
    const { store } = load();
    let expected = store.normalizeStoredHistory();
    let visible = await h.view(0);
    let seed = 0x1b17;
    const random = (n) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % n;
    };
    const operations = [];
    for (let i = 0; i < 45; i++) operations.push(snapshot({ id: "live:" + (100 + i) }));
    for (let i = 0; i < 125; i++) {
        const id = "live:" + (100 + random(11));
        const start = ENTERED + random(5) * 5000;
        if (i === 68) operations.push({ kind: "clearHistory", cutoffAt: ENTERED + 9000 });
        else if (i % 13 === 0) operations.push({ kind: "deleteEntries", entryIds: [id, "live:100"], cutoffAt: start });
        else if (i % 7 === 0) operations.push({ kind: "setReplayVideoNo", recordId: id, videoNo: String(5000 + i) });
        else
            operations.push(
                snapshot({
                    id,
                    enteredAt: start,
                    seconds: 60 + random(30),
                    sessionId: "session-" + start,
                    activities: i % 3 ? [chat(30000 + i, i % 6 === 1 ? "donation" : "chat")] : [],
                })
            );
    }
    for (const [i, op] of operations.entries()) {
        const full = store.applyMutation(plain(expected), op, NOW);
        const result = await h.mutate(op);
        expected = full.history;
        assert.deepEqual(plain(result), plain(full.result), "result step " + i);
        if (i === 21 || i === 42 || i % 31 === 0) h = h.restart();
        if (i === 0 || i === 21 || (i > 21 && i % 11 === 0) || i === operations.length - 1) {
            const delta = await h.view(visible.updatedAt);
            if (i === 21) assert.equal(delta.partial, undefined, "a gap longer than the change log must reload");
            visible = delta.partial ? h.storage.patch(visible, delta) : delta;
            assert.deepEqual(plain(visible.entries), plain(expected.entries), "view step " + i);
            assert.deepEqual(plain(await h.read()), plain(expected), "writer step " + i);
        }
    }
});

test("lossy migration leaves nested details and deletion barriers in local storage", async () => {
    const { store } = load();
    const source = store.applyMutation(null, snapshot({ activities: [chat(1)] }), NOW).history;
    for (const breakData of [
        (row) => (row.sessionDetails = { broken: row.sessionDetails }),
        (row) => (row.sessionDetails[0].watchedRanges[0].endAt = 0),
        (row) => (row.sessionDetails[0].dailySeconds.invalid = 7),
        (row) => (row.sessionDetails[0].dailySeconds.invalid = 0),
        (row) => (row.dailySeconds["2026-02-30"] = 0),
        (row) => row.sessionDetails[0].watchedRanges[0].startAt--,
        (row) => (row.retiredSessionCheckpoints = [{ watchedSeconds: 30 }]),
        (row) => (row.activities[0].kind = "invalid"),
        (row) => (row.activities[0].text = "a".repeat(401)),
        (row) => (row.activityDaily.invalid = { chatCount: 1 }),
        (row) => (row.chatCutoffAt = "bad"),
        (_, history) => (history.tombstones["live:123"] = "invalid"),
        (_, history) => (history.recordAliases["channel:old"] = { targetRecordId: "live:123" }),
        (_, history) => (history.clearedAt = "invalid"),
    ]) {
        const h = openWorker();
        const raw = plain(source);
        breakData(raw.entries["live:100"], raw);
        h.local[h.storage.key] = plain(raw);
        await assert.rejects(h.read(), { code: "MIGRATION_BLOCKED" }, String(breakData));
        assert.deepEqual(plain(await h.send(h.query())), { ok: false, code: "MIGRATION_BLOCKED" });
        assert.deepEqual(plain(await h.send(h.query(), h.live)), { ok: false });
        await assert.rejects(h.restart().mutate(snapshot()));
        assert.deepEqual(h.local, { [h.storage.key]: raw });
        assert.equal(h.counts().writes, 0);
    }
});

for (const path of ["migration", "restore"]) {
    test("legacy titles retain their original text, order and unknown timestamps on " + path, async () => {
        const h = openWorker();
        const { store, backup } = load();
        const source = store.applyMutation(null, snapshot(), NOW).history;
        source.entries["live:100"].titleHistory = ["채널 - 방송", "방송"];
        const file = backup.createBackup(source, { extensionVersion: "1.5.2", now: NOW });
        const restore = async () => {
            const preview = await h.send(request("preview", { backup: file }));
            assert.equal(preview.ok, true);
            const result = await h.send(
                request("import", { backup: file, confirmationToken: preview.result.confirmationToken })
            );
            assert.equal(result.ok, true);
            return result.result.status;
        };
        if (path === "migration") h.local[h.storage.key] = plain(source);
        else assert.equal(await restore(), "applied");
        const titles = plain(file.records[0].titleHistory);
        assert.equal(titles.length, 2);
        assert.deepEqual(plain((await h.read()).entries["live:100"].titleHistory), titles);
        assert.equal(await restore(), "unchanged");
        await h.mutate(snapshot({ seconds: 80 }));
        const exported = await h.restart().send(request("export"));
        assert.deepEqual(plain(exported.result.backup.records[0].titleHistory), titles);
    });
}

test("restore preview measures the exact persisted bytes before asking for confirmation", async () => {
    const { store, backup, merger } = load();
    const source = store.applyMutation(null, snapshot(), NOW).history;
    const file = backup.createBackup(source, { extensionVersion: "1.5.2", now: NOW });
    const limit = 10 * 1024 * 1024;
    const base = store.normalizeStoredHistory({ extra: "" });
    const merged = merger.mergeBackup(base, file, { now: NOW }).history;
    const bytes = Buffer.byteLength(JSON.stringify(store.normalizeStoredHistory(merged)));
    for (const extra of [1, 0]) {
        const h = openWorker();
        h.local[h.storage.key] = { ...base, extra: "x".repeat(limit - bytes + extra) };
        await h.read();
        const start = h.counts().writes;
        const preview = await h.send(request("preview", { backup: file }));
        assert.equal(h.counts().writes, start);
        if (extra) {
            assert.equal(preview.ok, false);
            assert.equal(preview.error.code, "LIMIT_EXCEEDED");
        } else {
            assert.equal(preview.ok, true);
            const result = await h.send(
                request("import", { backup: file, confirmationToken: preview.result.confirmationToken })
            );
            assert.equal(result.result.status, "applied");
            assert.equal(Buffer.byteLength(JSON.stringify(await h.restart().read())), limit);
        }
    }
});

test("a damaged recent row blocks the transition and backup without exposing the source to content", async () => {
    const h = openWorker();
    const { key, recentKey } = h.storage;
    h.local[key] = { entries: {}, updatedAt: 3, recentRequired: true };
    const row = { ...oldRows(1)[0], activities: { unexpected: true } };
    h.local[recentKey] = { baseUpdatedAt: 3, updatedAt: 4, entries: { [row.id]: row } };
    const source = plain(h.local);
    const response = await h.send(request("export"));
    assert.equal(response.error.code, "MIGRATION_BLOCKED");
    assert.match(response.error.message, /원본.*보존/);
    assert.deepEqual(plain(await h.send(h.query(), h.live)), { ok: false });
    assert.deepEqual(h.local, source);
    row.activities = [chat(1)];
    const repaired = await h.read();
    assert.equal(repaired.entries[row.id].activities[0].id, row.activities[0].id);
    assert.equal(h.local[key].database, h.storage.database);
});

test("an interrupted transition rechecks the copy before replacing the original", async (t) => {
    const h = openWorker();
    const { store } = load();
    const history = plain(store.applyMutation(null, snapshot(), NOW).history);
    h.local[h.storage.key] = plain(history);
    h.failWrite();
    await assert.rejects(h.read(), { message: "write failed" });
    const getAll = fakeIDB.IDBObjectStore.prototype.getAll;
    t.mock.method(fakeIDB.IDBObjectStore.prototype, "getAll", function (...args) {
        const req = getAll.apply(this, args);
        if (this.name === "broadcasts")
            req.addEventListener("success", () => delete req.result[0].entry.sessionDetails);
        return req;
    });
    await assert.rejects(h.restart().read(), { code: "MIGRATION_BLOCKED" });
    assert.deepEqual(h.local, { [h.storage.key]: history });
});

test("mixed-case channel index reads preserve raw IDs and isolate unrelated full and partial rows", async (t) => {
    const h = openWorker();
    const lower = "ab".repeat(16);
    const mixed = "aB".repeat(16);
    const other = "1".repeat(32);
    const entries = oldRows(3).map((entry, i) => ({ ...entry, channelId: [lower, mixed, other][i] }));
    h.local[h.storage.key] = { entries, updatedAt: 10 };
    await h.read();
    const calls = trackDatabase(t);
    const read = async (worker, channelId, since = 0, view) => {
        const response = await worker.send({ ...h.query(since), channelId, ...(view ? { view } : {}) }, worker.live);
        assert.equal(response.ok, true);
        return plain(response.history);
    };
    const first = await read(h, lower.toUpperCase());
    assert.deepEqual(Object.keys(first.entries), [entries[0].id, entries[1].id]);
    const restarted = h.restart();
    const vod = await read(restarted, lower, 0, "vod");
    assert.deepEqual(Object.keys(vod.entries), Object.keys(first.entries));
    const update = snapshot({ id: entries[1].id });
    update.entry.channelId = mixed;
    await restarted.mutate(update);
    const delta = await read(restarted, lower, first.updatedAt);
    assert.equal(delta.entries[entries[1].id].channelId, lower);
    assert.equal(
        calls.some(([name, op]) => name === "broadcasts" && op === "getAll"),
        false
    );
    assert.equal((await restarted.read()).entries[entries[1].id].channelId, mixed);
    await restarted.mutate({ kind: "deleteEntries", entryIds: [entries[1].id], cutoffAt: NOW });
    assert.equal((await read(restarted, lower, delta.updatedAt)).entries[entries[1].id], null);
});

test("a selection of all but one broadcast batches reads and preserves the unselected row", async (t) => {
    const h = openWorker();
    const entries = oldRows(2000);
    h.local[h.storage.key] = { entries, updatedAt: 10 };
    await h.read();
    const calls = trackDatabase(t);
    await h.mutate({ kind: "deleteEntries", entryIds: entries.slice(1).map((row) => row.id), cutoffAt: NOW });
    const reads = calls.filter(([name, op]) => name === "broadcasts" && ["get", "getAll", "clear"].includes(op));
    assert.deepEqual(
        reads.map(([, op]) => op),
        ["getAll"]
    );
    assert.deepEqual(Object.keys((await h.read()).entries), [entries[0].id]);
});

test("existing databases rebuild channel variants once from index keys without reading broadcasts", async (t) => {
    const h = openWorker();
    const put = fakeIDB.IDBObjectStore.prototype.put;
    const mock = t.mock.method(fakeIDB.IDBObjectStore.prototype, "put", function (value, key) {
        if (this.name === "meta" && key === "head") {
            value = { ...value };
            delete value.mixedChannels;
        }
        return put.call(this, value, key);
    });
    const channelId = "aB".repeat(16);
    const entries = oldRows(2).map((entry) => ({ ...entry, channelId }));
    h.local[h.storage.key] = { entries, updatedAt: 10 };
    await h.read();
    mock.mock.restore();
    const calls = trackDatabase(t);
    const next = h.restart();
    const query = { ...next.query(), channelId: channelId.toLowerCase() };
    const first = await next.send(query, next.live);
    assert.deepEqual(
        Object.keys(first.history.entries),
        entries.map(({ id }) => id)
    );
    assert.equal(
        calls.some(([name]) => name === "broadcasts"),
        false
    );
    assert.equal(calls.filter(([name, op]) => name === "meta" && op === "put").length, 1);
    await next.mutate({ kind: "deleteEntries", entryIds: [entries[0].id], cutoffAt: NOW });
    calls.length = 0;
    const again = next.restart();
    const second = await again.send(query, again.live);
    assert.deepEqual(Object.keys(second.history.entries), [entries[1].id]);
    assert.equal(
        calls.some(([, op]) => op === "put"),
        false
    );
});

test("preview refuses chat overflow before normalization can trim an existing donation", async () => {
    const h = openWorker();
    const { store, backup } = load();
    await h.mutate(snapshot({ activities: [chat(1, "donation")] }));
    const before = plain(await h.read());
    const incoming = store.applyMutation(
        null,
        snapshot({ activities: Array.from({ length: 500 }, (_, i) => chat(i + 2)) }),
        NOW
    ).history;
    const file = backup.createBackup(incoming, { extensionVersion: "1.5.2", now: NOW });
    assert.equal(file.records[0].chat.messages.length, 500);
    const preview = await h.send(request("preview", { backup: file }));
    assert.equal(preview.error.code, "LIMIT_EXCEEDED");
    assert.deepEqual(plain(await h.restart().read()), before);
});

test("old checkpoint intervals survive migration and the next ordinary write", async () => {
    const h = openWorker();
    const checkpoint = { ...snapshot({ sessionId: "retired" }).session, checkpointedAt: NOW };
    h.local[h.storage.key] = {
        entries: [{ id: "live:100", channelId: "channel-a", retiredSessionCheckpoints: [checkpoint] }],
    };
    await h.mutate(snapshot());
    const after = await h.restart().read();
    assert.deepEqual(plain(after.entries["live:100"].retiredSessionCheckpoints), [checkpoint]);
});

test("partial deletion chooses the latest 20 distinct surviving titles after sorting", async () => {
    const h = openWorker();
    for (let i = 0; i < 23; i++) {
        const op = snapshot({ sessionId: "s" + i, enteredAt: ENTERED + i * 1000 });
        op.session.title = "제목 " + i;
        await h.mutate(op);
    }
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: ENTERED });
    const row = (await h.read()).entries["live:100"];
    assert.deepEqual(
        Array.from(row.titleHistory, (item) => item.title),
        Array.from({ length: 20 }, (_, i) => "제목 " + (i + 3))
    );
});

for (const scenario of [
    "zero days",
    "touching",
    "overlapping and unordered",
    "one millisecond gap",
    "spaces in titles",
]) {
    test("equivalent legacy watch data migrates with " + scenario, async () => {
        const { store, backup, merger } = load();
        const source = store.applyMutation(null, snapshot({ activities: [chat(1)] }), NOW).history;
        const entry = source.entries["live:100"];
        const session = entry.sessionDetails[0];
        const endAt = session.leftAt;
        if (scenario === "spaces in titles") {
            entry.title = session.title = "  방송  ";
        } else if (scenario === "zero days") {
            entry.dailySeconds["2026-09-27"] = 0;
            session.dailySeconds["2026-09-27"] = 0;
        } else {
            session.watchedRanges = [
                { startAt: ENTERED, endAt: ENTERED + 30000 },
                { startAt: ENTERED + 30000, endAt: endAt - 1 },
            ];
            if (scenario === "one millisecond gap") session.watchedRanges[1].startAt++;
            if (scenario === "overlapping and unordered") {
                session.watchedRanges[1].startAt--;
                session.watchedRanges.reverse();
            }
        }
        const file = backup.createBackup(source, { extensionVersion: "1.5.2", now: NOW });
        const restored = merger.mergeBackup(undefined, file, { now: NOW }).history;
        const h = openWorker();
        h.local[h.storage.key] = plain(restored);
        const migrated = (await h.read()).entries[entry.id];
        assert.equal(migrated.title, entry.title);
        assert.equal(migrated.sessionDetails[0].title, session.title);
        assert.deepEqual(plain(migrated.dailySeconds), { "2026-09-28": 60 });
        assert.deepEqual(plain(migrated.sessionDetails[0].dailySeconds), plain(migrated.dailySeconds));
        assert.deepEqual(
            plain(migrated.sessionDetails[0].watchedRanges),
            scenario === "one millisecond gap"
                ? plain(session.watchedRanges)
                : [{ startAt: ENTERED, endAt: session.watchedRanges.length === 1 ? endAt : endAt - 1 }]
        );
        const next = h.restart();
        assert.equal((await next.send(request("export"))).ok, true);
        const preview = await next.send(request("preview", { backup: file }));
        assert.equal(preview.result.summary.unchanged, 1);
        assert.equal((await next.mutate(snapshot({ seconds: 90 }))).status, "applied");
        assert.equal((await next.read()).entries[entry.id].watchedSeconds, 90);
    });
}

async function legacyWithRecent() {
    const legacy = harness();
    const { key, recentKey } = legacy.context.CheeseSpanner.utils.watchHistoryStorage;
    const entries = oldRows(129);
    const history = load().store.applyMutation(
        { entries },
        snapshot({ activities: [chat(1), chat(2, "donation")] }),
        NOW
    ).history;
    Object.assign(history.entries["live:100"], {
        liveOpenDate: "2026-09-28 11:40:00",
        thumbnailUrl: "https://livecloud-thumb.naver.net/broadcast/test.jpg",
        videoNo: "123",
        titleHistory: [{ title: "기존 제목", firstSeenAt: ENTERED, lastSeenAt: NOW - 1 }],
    });
    legacy.local[key] = plain(history);
    await legacy.context.enqueueWatchHistoryMutation(snapshot({ seconds: 90 }));
    assert.equal(legacy.local[recentKey].entries["live:100"].watchedSeconds, 90);
    return legacy.local;
}

test("recent updates retain prior details and totals on restart", async () => {
    const h = openWorker({ local: await legacyWithRecent() });
    await h.read();
    const after = (await h.restart().read()).entries["live:100"];
    assert.equal(after.watchedSeconds, 90);
    assert.equal(after.sessionDetails.length, 1);
    assert.equal(after.activities.length, 2);
    assert.equal(after.activityDaily["2026-09-28"].donationCheese, 1000);
});

for (const [label, damage] of [
    ["missing activities", (row) => delete row.activities],
    ["missing session details", (row) => delete row.sessionDetails],
    [
        "id alone",
        (row) => {
            for (const key of Object.keys(row)) if (key !== "id") delete row[key];
        },
    ],
    ["empty activity list", (row) => (row.activities = [])],
    ["missing donation", (row) => row.activities.pop()],
    ["missing activity counts", (row) => delete row.activityDaily],
    ["missing watch time", (row) => delete row.watchedSeconds],
    ["reduced watch time", (row) => (row.watchedSeconds = 1)],
    ["missing daily totals", (row) => (row.dailySeconds = {})],
    ["missing interval", (row) => (row.sessionDetails[0].watchedRanges = [])],
    ["clipped first millisecond", (row) => row.sessionDetails[0].watchedRanges[0].startAt++],
    ["substituted session", (row) => (row.sessionDetails[0].id = "different")],
    ["substituted channel", (row) => (row.channelId = "different")],
    ["missing live id", (row) => delete row.liveId],
    ["missing channel name", (row) => delete row.channelName],
    ["missing opening time", (row) => delete row.liveOpenDate],
    ["missing thumbnail", (row) => delete row.thumbnailUrl],
    ["missing legacy replay number", (row) => delete row.videoNo],
    ["missing first title observation", (row) => delete row.titleHistory[0].firstSeenAt],
    ["missing last title observation", (row) => delete row.titleHistory[0].lastSeenAt],
]) {
    test("an incomplete recent replacement leaves both keys intact with " + label, async () => {
        const h = openWorker({ local: await legacyWithRecent() });
        const { recentKey } = h.storage;
        damage(h.local[recentKey].entries["live:100"]);
        const before = plain(h.local);
        await assert.rejects(h.read(), { code: "MIGRATION_BLOCKED" });
        const restarted = h.restart();
        await assert.rejects(restarted.mutate(snapshot()), { code: "MIGRATION_BLOCKED" });
        assert.deepEqual(h.local, before);
        const fallback = harness({ local: h.local });
        await assert.rejects(fallback.context.enqueueWatchHistoryMutation(snapshot({ seconds: 100 })));
        assert.deepEqual(h.local, before);
    });
}

test("hex channel case changes allow session growth, activity, alias migration and backup without changing identity", async () => {
    const h = openWorker();
    const lower = "ab".repeat(16);
    const upper = lower.toUpperCase();
    const source = "channel:" + "aB".repeat(16) + ":provisional:session-a";
    const update = (channelId, details = {}) => {
        const op = snapshot(details);
        op.entry.channelId = channelId;
        return h.mutate(op);
    };
    await update(upper);
    assert.equal((await update(lower, { seconds: 90, activities: [chat(1)] })).status, "applied");
    assert.equal((await update(lower, { id: source, sessionId: "other" })).status, "applied");
    assert.equal(
        (await h.mutate({ kind: "migrateRecordId", sourceRecordId: source, targetRecordId: "live:100" })).status,
        "applied"
    );
    assert.equal((await update(lower, { id: source, sessionId: "other", seconds: 70 })).status, "applied");
    assert.equal((await update("cd".repeat(16), { seconds: 100 })).reason, "channel-mismatch");
    const next = h.restart();
    const saved = (await next.read()).entries["live:100"];
    assert.equal(saved.watchedSeconds, 160);
    assert.equal(saved.activities.length, 1);
    const exported = await next.send(request("export"));
    assert.equal(exported.ok, true);
    const target = openWorker();
    const file = exported.result.backup;
    const preview = await target.send(request("preview", { backup: file }));
    assert.equal(preview.ok, true);
    assert.equal(
        (await target.send(request("import", { backup: file, confirmationToken: preview.result.confirmationToken })))
            .result.status,
        "applied"
    );
    const other = openWorker();
    const mixed = snapshot();
    mixed.entry.channelId = "Channel-a";
    await other.mutate(mixed);
    assert.equal((await other.mutate(snapshot())).reason, "channel-mismatch");
});

test("recent storage can roll off the oldest of 201 ranges without filling gaps", async () => {
    const legacy = harness();
    const { key, recentKey } = legacy.context.CheeseSpanner.utils.watchHistoryStorage;
    const history = load().store.applyMutation({ entries: oldRows(129) }, rollingSnapshot(200), NOW).history;
    legacy.local[key] = plain(history);
    await legacy.context.enqueueWatchHistoryMutation(rollingSnapshot(201));
    const saved = legacy.local[recentKey].entries["live:100"];
    assert.equal(saved.sessionDetails[0].watchedRanges.length, 200);
    const h = openWorker({ local: legacy.local });
    const moved = (await h.read()).entries["live:100"];
    assert.deepEqual(plain(moved.sessionDetails[0].watchedRanges), rollingSnapshot(201).session.watchedRanges);
});

test("recent storage can retire the oldest of 301 sessions without losing its totals", async () => {
    const legacy = harness();
    const { key, recentKey } = legacy.context.CheeseSpanner.utils.watchHistoryStorage;
    const details = Array.from(
        { length: 300 },
        (_, i) => snapshot({ sessionId: "old-" + i, enteredAt: ENTERED - 600000 + i * 1000 }).session
    );
    const before = {
        ...oldRows(1)[0],
        id: "live:100",
        firstWatchedAt: details[0].enteredAt,
        lastWatchedAt: details.at(-1).leftAt,
        watchedSeconds: 18000,
        sessions: 300,
        dailySeconds: { "2026-09-28": 18000 },
        sessionDetails: details,
    };
    legacy.local[key] = {
        entries: Object.fromEntries([...oldRows(129), before].map((row) => [row.id, row])),
        updatedAt: NOW - 1,
    };
    await legacy.context.enqueueWatchHistoryMutation(snapshot());
    assert.equal(legacy.local[recentKey].entries[before.id].sessionDetails.length, 300);
    const h = openWorker({ local: legacy.local });
    const moved = (await h.read()).entries[before.id];
    assert.equal(moved.watchedSeconds, 18060);
    assert.equal(moved.retiredSessionCheckpoints.length, 1);
    assert.equal(moved.retiredSessionCheckpoints[0].id, details[0].id);
});

for (const [label, damage] of [
    ["intact", null],
    ["closed state", (row) => delete row.sessionDetails.find((s) => s.id === "session-a").closed],
    ["session title", (row) => delete row.sessionDetails.find((s) => s.id === "session-a").title],
    ["replay video", (row) => delete row.replayVideoNo],
    ["title history", (row) => delete row.titleHistory],
    ["restore scope", (row) => delete row.backupRestore],
    ["empty restore scopes", (row) => (row.backupRestore.scopes = [])],
]) {
    test("a recent update to a restored broadcast checks metadata with " + label, async () => {
        const { store, backup, merger } = load();
        const id = "live:100";
        const original = store.applyMutation({}, snapshot({ activities: [chat(1)] }), NOW).history;
        original.entries[id].titleHistory = ["채널 - 최초 방송"];
        original.entries[id].replayVideoNo = "12345";
        const file = backup.createBackup(original, { now: NOW, extensionVersion: "1.5.2" });
        const base = store.normalizeStoredHistory({ entries: oldRows(129), tombstones: { [id]: ENTERED + 5000 } });
        const restored = merger.mergeBackup(base, file, { now: NOW + 1 }).history;
        const legacy = harness();
        const { key, recentKey } = legacy.context.CheeseSpanner.utils.watchHistoryStorage;
        legacy.local[key] = plain(restored);
        const op = snapshot({ sessionId: "later", enteredAt: ENTERED + 10000 });
        assert.equal((await legacy.context.enqueueWatchHistoryMutation(op)).status, "applied");
        const recent = legacy.local[recentKey].entries[id];
        assert.equal(recent.backupRestore.scopes.length, 1);
        const h = openWorker({ local: legacy.local });
        if (damage) {
            damage(recent);
            const before = plain(h.local);
            await assert.rejects(h.read(), { code: "MIGRATION_BLOCKED" });
            assert.deepEqual(h.local, before);
        } else {
            const saved = (await h.read()).entries[id];
            assert.equal(saved.sessionDetails.length, 2);
            assert.equal(saved.sessionDetails.find((s) => s.id === "session-a").closed, true);
            assert.equal(saved.replayVideoNo, "12345");
            assert.equal(saved.titleHistory[0].title, "채널 - 최초 방송");
            assert.deepEqual(plain(saved.backupRestore), plain(restored.entries[id].backupRestore));
        }
    });
}

test("a full recent title list can roll over to the next title", async () => {
    const legacy = harness();
    const { key, recentKey } = legacy.context.CheeseSpanner.utils.watchHistoryStorage;
    const history = load().store.applyMutation({ entries: oldRows(129) }, snapshot(), NOW).history;
    const titles = Array.from({ length: 20 }, (_, i) => ({
        title: "제목 " + i,
        firstSeenAt: ENTERED + i,
        lastSeenAt: ENTERED + i,
    }));
    history.entries["live:100"].titleHistory = titles;
    legacy.local[key] = plain(history);
    const op = snapshot({ seconds: 90 });
    op.entry.titleHistory = [{ title: "바뀐 제목", firstSeenAt: ENTERED + 30000, lastSeenAt: ENTERED + 30000 }];
    await legacy.context.enqueueWatchHistoryMutation(op);
    assert.equal(legacy.local[recentKey].entries["live:100"].titleHistory.length, 20);
    const moved = (await openWorker({ local: legacy.local }).read()).entries["live:100"];
    assert.deepEqual(plain(moved.titleHistory), [...titles.slice(1), ...op.entry.titleHistory]);
});

for (const timing of ["before", "after"]) {
    test(
        "a provisional save " + timing + " live deletion cannot restore the deleted broadcast at first link",
        async () => {
            const h = openWorker();
            const sourceRecordId = "channel:channel-a:provisional:b";
            const targetRecordId = "live:100";
            const link = { kind: "migrateRecordId", sourceRecordId, targetRecordId };
            const old = snapshot({ id: sourceRecordId, sessionId: "b", seconds: 30 });
            await h.mutate(snapshot({ activities: [chat(1)] }));
            if (timing === "before") await h.mutate(old);
            await h.mutate({ kind: "deleteEntries", entryIds: [targetRecordId], cutoffAt: NOW });
            if (timing === "after") await h.mutate(old);
            const linked = h.restart();
            await linked.mutate(link);
            const saved = await linked.restart().read();
            assert.deepEqual(Object.keys(saved.entries), []);
            assert.equal(saved.tombstones[targetRecordId], NOW);
            for (const id of [sourceRecordId, targetRecordId]) {
                assert.equal((await linked.mutate(snapshot({ id, sessionId: "b", seconds: 100 }))).reason, "deleted");
            }
            await linked.mutate(snapshot({ sessionId: "fresh", enteredAt: NOW + 1, seconds: 15 }));
            await linked.mutate(link);
            const fresh = (await linked.restart().read()).entries[targetRecordId];
            assert.equal(fresh.watchedSeconds, 15);
            assert.deepEqual(plain(fresh.sessionDetails.map((row) => row.id)), ["fresh"]);
        }
    );
}

test("tombstone compaction cannot delete a live entry or donations during a later unrelated link", async () => {
    const h = openWorker();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const targetRecordId = "live:100";
    await h.mutate(snapshot({ activities: [chat(1, "donation")] }));
    await h.mutate({
        kind: "deleteEntries",
        entryIds: Array.from({ length: 2000 }, (_, i) => "live:gone-" + i),
        cutoffAt: NOW - 40000,
    });
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:gone-last"], cutoffAt: NOW - 20000 });
    const s = h.restart();
    assert.equal((await s.read()).compactedSessionBarrierAt, NOW - 40000);
    await s.mutate(snapshot({ id: sourceRecordId, sessionId: "b", enteredAt: NOW + 1, seconds: 10 }));
    await s.mutate({ kind: "migrateRecordId", sourceRecordId, targetRecordId });
    const moved = (await s.restart().read()).entries[targetRecordId];
    assert.equal(moved.watchedSeconds, 70);
    assert.equal(moved.activities[0].id, chat(1, "donation").id);
    assert.equal(moved.activityDaily["2026-09-28"].donationCheese, 1000);
    assert.equal((await s.mutate(snapshot({ id: "live:gone-0" }))).reason, "deleted");
});

for (const mode of ["migration", "backup"]) {
    test("adjacent valid ranges spanning the per-range limit survive " + mode + " and the next save", async () => {
        const { store, backup } = load();
        const source = store.applyMutation({}, snapshot(), NOW).history;
        const row = source.entries["live:100"];
        const session = row.sessionDetails[0];
        const day = 86400000;
        const start = ENTERED - 367 * day;
        row.firstWatchedAt = session.enteredAt = start;
        session.watchedRanges = [
            { startAt: start, endAt: start + 366 * day },
            { startAt: start + 366 * day, endAt: session.leftAt },
        ];
        const file = backup.createBackup(source, { extensionVersion: "1.5.2", now: NOW });
        const h = openWorker();
        if (mode === "migration") h.local[h.storage.key] = plain(source);
        else {
            const preview = await h.send(request("preview", { backup: file }));
            assert.equal(preview.ok, true);
            assert.equal(
                (await h.send(request("import", { backup: file, confirmationToken: preview.result.confirmationToken })))
                    .result.status,
                "applied"
            );
        }
        const saved = (await h.read()).entries[row.id];
        assert.deepEqual(plain(saved.sessionDetails[0].watchedRanges), plain(session.watchedRanges));
        const repeated = await h.send(request("preview", { backup: file }));
        assert.equal(repeated.result.summary.unchanged, 1);
        const final = h.restart();
        const op = snapshot({ seconds: 60 });
        op.entry.firstWatchedAt = op.session.enteredAt = start;
        op.session.watchedRanges = plain(session.watchedRanges);
        await final.mutate(op);
        const exported = await final.restart().send(request("export"));
        assert.equal(exported.ok, true);
        assert.deepEqual(
            plain(exported.result.backup.records[0].watch.sessionDetails[0].watchedRanges),
            plain(session.watchedRanges)
        );
    });
}

test("a confirmed broadcast ID cannot be replaced by a conflicting session, chat or alias", async () => {
    const h = openWorker();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const targetRecordId = "live:100";
    const watch = snapshot({ activities: [chat(1)] });
    watch.entry.liveId = "333";
    for (const kind of ["upsertSessionSnapshot", "appendActivities"]) {
        const result = await h.send(mutation({ ...watch, kind }), h.live);
        assert.equal(result.ok, true);
        assert.equal(result.result.reason, "live-mismatch");
    }
    assert.deepEqual(Object.keys((await h.read()).entries), []);
    const source = snapshot({ id: sourceRecordId, sessionId: "b", seconds: 45 });
    source.entry.liveId = "333";
    await h.mutate(source);
    await h.mutate(snapshot({ activities: [chat(2, "donation")] }));
    const stored = plain(await h.read());
    const next = h.restart();
    const conflicting = snapshot({ id: sourceRecordId, sessionId: "b", seconds: 60 });
    conflicting.entry.liveId = "100";
    assert.equal((await next.mutate(conflicting)).reason, "live-mismatch");
    const link = { kind: "migrateRecordId", sourceRecordId, targetRecordId };
    assert.equal((await next.mutate(link)).reason, "live-mismatch");
    assert.deepEqual(plain(await next.restart().read()), stored);
    assert.equal((await next.mutate({ ...link, targetRecordId: "live:333" })).status, "applied");
    const final = (await next.restart().read()).entries;
    assert.equal(final["live:333"].watchedSeconds, 45);
    assert.equal(final[targetRecordId].watchedSeconds, 60);
    assert.equal(final[targetRecordId].activities[0].id, chat(2, "donation").id);
});

for (const legacyIsLive of [true, false]) {
    test(
        "an undated legacy aggregate survives a link without deletion barriers on the " +
            (legacyIsLive ? "live" : "provisional") +
            " side",
        async () => {
            const h = openWorker();
            const sourceRecordId = "channel:channel-a:provisional:b";
            const targetRecordId = "live:100";
            const id = legacyIsLive ? targetRecordId : sourceRecordId;
            h.local[h.storage.key] = {
                entries: { [id]: { id, channelId: "channel-a", watchedSeconds: 7200, sessions: 2 } },
            };
            await h.mutate(legacyIsLive ? snapshot({ id: sourceRecordId, sessionId: "b", seconds: 45 }) : snapshot());
            const link = { kind: "migrateRecordId", sourceRecordId, targetRecordId };
            await h.mutate(link);
            await h.restart().mutate(link);
            const merged = (await h.restart().read()).entries[targetRecordId];
            assert.equal(merged.watchedSeconds, 7200 + (legacyIsLive ? 45 : 60));
            assert.equal(merged.sessions, 3);
            assert.equal(merged.sessionDetails.length, 1);
        }
    );
}

for (const removed of [false, true]) {
    test(
        "an uncertain compacted deletion keeps the provisional row separate when the live entry was " +
            (removed ? "deleted" : "retained"),
        async () => {
            const h = openWorker();
            const sourceRecordId = "channel:channel-a:provisional:b";
            const targetRecordId = "live:100";
            await h.mutate(snapshot({ id: sourceRecordId, sessionId: "b", seconds: 45 }));
            await h.mutate(snapshot({ activities: [chat(1, "donation")] }));
            if (removed) await h.mutate({ kind: "deleteEntries", entryIds: [targetRecordId], cutoffAt: NOW - 30000 });
            await h.mutate({
                kind: "deleteEntries",
                entryIds: Array.from({ length: 2000 }, (_, i) => "live:gone-" + i),
                cutoffAt: NOW - 20000,
            });
            await h.mutate({ kind: "deleteEntries", entryIds: ["live:gone-last"], cutoffAt: NOW - 10000 });
            const before = plain(await h.read());
            assert.ok(before.compactedSessionBarrierAt > ENTERED);
            assert.equal(before.tombstones[targetRecordId], undefined);
            const worker = h.restart();
            const link = { kind: "migrateRecordId", sourceRecordId, targetRecordId };
            assert.equal((await worker.mutate(link)).reason, "ambiguous-history");
            assert.deepEqual(plain(await worker.restart().read()), before);
            assert.equal(
                (await worker.mutate(snapshot({ id: sourceRecordId, sessionId: "b", seconds: 65 }))).reason,
                "deleted"
            );
            assert.equal(
                (await worker.mutate(snapshot({ sessionId: "new", enteredAt: NOW + 1, seconds: 10 }))).status,
                "applied"
            );
            const final = await worker.restart().read();
            assert.equal(final.entries[sourceRecordId].watchedSeconds, 45);
            assert.equal(final.entries[targetRecordId].watchedSeconds, removed ? 10 : 70);
        }
    );
}

function watchLocalChanges(h) {
    const listeners = new Set();
    h.context.chrome.storage.local.onChanged = {
        addListener(fn) {
            listeners.add(fn);
        },
        removeListener(fn) {
            listeners.delete(fn);
        },
    };
    return {
        count: () => listeners.size,
        fire: (key) => {
            for (const fn of [...listeners]) fn({ [key]: { newValue: h.local[key] } });
        },
    };
}

test("a burst of failed migrations reads the damaged source once and retries immediately on either key change", async () => {
    const h = openWorker();
    const { key, recentKey } = h.storage;
    const changes = watchLocalChanges(h);
    const row = { ...oldRows(1)[0], activities: { broken: true } };
    h.local[key] = { updatedAt: 3, entries: {}, recentRequired: true };
    h.local[recentKey] = { baseUpdatedAt: 3, updatedAt: 4, entries: { [row.id]: row } };
    const input = plain(h.local);
    for (const expectedReads of [1, 2]) {
        const results = await Promise.all(
            Array.from({ length: 12 }, (_, i) => (i % 2 ? h.send(h.query()) : h.send(request("export"))))
        );
        for (const result of results) assert.equal(result.code ?? result.error?.code, "MIGRATION_BLOCKED");
        assert.equal(h.counts().reads, expectedReads);
        assert.equal(changes.count(), 1);
        changes.fire("unrelated");
        await assert.rejects(h.mutate(snapshot()), { code: "MIGRATION_BLOCKED" });
        assert.equal(h.counts().reads, expectedReads);
        assert.equal(h.counts().writes, 0);
        assert.deepEqual(h.local, input);
        changes.fire(expectedReads === 1 ? key : recentKey);
        assert.equal(changes.count(), 0);
    }
    row.activities = [chat(1)];
    const repaired = await h.read();
    assert.equal(h.counts().reads, 3);
    assert.equal(repaired.entries[row.id].activities[0].id, row.activities[0].id);
    assert.equal(h.local[key].database, h.storage.database);
    assert.equal(changes.count(), 0);
});

test("migration backoff expires on missed events and clock rollback without caching transient storage errors", async () => {
    const h = openWorker();
    const changes = watchLocalChanges(h);
    h.local[h.storage.key] = { entries: { bad: { id: "bad" } } };
    h.failRead();
    await assert.rejects(h.read(), { message: "read failed" });
    assert.equal(changes.count(), 0);
    await assert.rejects(h.read(), { code: "MIGRATION_BLOCKED" });
    await assert.rejects(h.read(), { code: "MIGRATION_BLOCKED" });
    assert.equal(h.counts().reads, 2);
    h.setNow(NOW - 1000);
    await assert.rejects(h.read(), { code: "MIGRATION_BLOCKED" });
    assert.equal(h.counts().reads, 3);
    assert.equal(changes.count(), 1);
    h.setNow(NOW + 30000);
    h.local[h.storage.key] = { entries: oldRows(2) };
    assert.equal(Object.keys((await h.read()).entries).length, 2);
    assert.equal(h.counts().reads, 4);
    assert.equal(changes.count(), 0);
});

test("ranking combines overlapping sessions for mixed-case hex IDs across incremental changes and restarts", async () => {
    const h = openWorker();
    const lower = "ab".repeat(16);
    const ranked = async (worker) =>
        plain((await worker.send({ ...worker.query(), view: "ranking" }, worker.live)).history.seconds);
    const store = async (id, channelId, enteredAt, seconds) => {
        const op = snapshot({ id, sessionId: id, enteredAt, seconds });
        op.entry.channelId = channelId;
        await h.mutate(op);
    };
    await store("live:first", lower.toUpperCase(), ENTERED, 60);
    assert.deepEqual(await ranked(h), [[lower, 60]]);
    await store("live:second", lower, ENTERED + 30000, 60);
    assert.deepEqual(await ranked(h), [[lower, 90]]);
    assert.deepEqual(await ranked(h.restart()), [[lower, 90]]);
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:second"], cutoffAt: NOW });
    assert.deepEqual(await ranked(h), [[lower, 60]]);
    assert.equal((await h.read()).entries["live:first"].channelId, lower.toUpperCase());
});

test("a delayed history lookup cannot overwrite a newer replay number or save to another broadcast", async () => {
    const h = openWorker();
    const channelId = "ab".repeat(16);
    const op = snapshot();
    op.entry.channelId = channelId;
    await h.mutate(op);
    const setLink = (videoNo, expected) =>
        h.send(mutation({ kind: "setReplayVideoNo", recordId: op.recordId, videoNo, expected }));
    const expected = { channelId: channelId.toUpperCase(), liveId: "100" };
    for (const bad of [
        { ...expected, liveId: "500" },
        { ...expected, channelId: "cd".repeat(16) },
    ]) {
        const response = await setLink("1234", bad);
        assert.equal(response.result.reason, "record-changed");
        assert.equal((await h.read()).entries[op.recordId].replayVideoNo, undefined);
    }
    assert.equal((await setLink("5678", expected)).result.status, "applied");
    const before = plain(await h.read());
    assert.equal((await setLink("1234", expected)).result.reason, "record-changed");
    assert.deepEqual(plain(await h.restart().read()), before);
    assert.equal((await setLink("5678", expected)).result.status, "unchanged");
});

test("a retained alias cannot redirect another channel after deletion, including through a file", async () => {
    const { store, backup } = load();
    const h = openWorker();
    const sourceRecordId = "channel:channel-a:provisional:b";
    const targetRecordId = "live:100";
    await h.mutate(snapshot({ id: sourceRecordId, sessionId: "b" }));
    await h.mutate({ kind: "migrateRecordId", sourceRecordId, targetRecordId });
    await h.mutate({ kind: "deleteEntries", entryIds: [targetRecordId], cutoffAt: NOW });
    const next = h.restart();
    const before = plain(await next.read());
    for (const channelId of ["channel-b", ""]) {
        const fresh = snapshot({ sessionId: "c", enteredAt: NOW + 10, seconds: 10 });
        fresh.entry.channelId = channelId;
        assert.equal((await next.mutate(fresh)).reason, "channel-mismatch");
        const src = store.applyMutation({}, fresh, NOW + 11000).history;
        const file = backup.createBackup(src, { extensionVersion: "1.5.2", now: NOW + 11000 });
        const preview = await next.send(request("preview", { backup: file }));
        assert.equal(preview.result.items[0].reason, "identity-conflict");
        assert.deepEqual(plain(await next.read()), before);
    }
    assert.equal((await next.mutate(snapshot({ sessionId: "c", enteredAt: NOW + 10, seconds: 10 }))).status, "applied");
    const exported = await next.restart().send(request("export"));
    assert.equal(exported.ok, true);
    assert.equal(exported.result.backup.recordAliases.length, 1);
});

test("a missing channel can be filled from a retained provisional record but never from its tombstone", async () => {
    for (const deleted of [false, true]) {
        const h = openWorker();
        const sourceRecordId = "channel:channel-a:provisional:b";
        const targetRecordId = "live:100";
        const old = snapshot();
        old.entry.channelId = "";
        await h.mutate(old);
        await h.mutate(snapshot({ id: sourceRecordId, sessionId: "b", seconds: 30 }));
        if (deleted) await h.mutate({ kind: "deleteEntries", entryIds: [sourceRecordId], cutoffAt: NOW });
        const result = await h.mutate({ kind: "migrateRecordId", sourceRecordId, targetRecordId });
        assert.equal(result.status, deleted ? "ignored" : "applied");
        const out = await h.restart().send(request("export"));
        assert.equal(out.ok, true);
        assert.equal(out.result.backup.records[0].channelId, deleted ? "" : "channel-a");
        assert.equal(out.result.backup.recordAliases.length, deleted ? 0 : 1);
    }
});

test("recent title rotation retains new observations after the oldest title rolls off", async () => {
    const legacy = harness();
    const { key, recentKey } = legacy.context.CheeseSpanner.utils.watchHistoryStorage;
    const history = load().store.applyMutation({ entries: oldRows(129) }, snapshot(), NOW).history;
    history.entries["live:100"].titleHistory = Array.from({ length: 20 }, (_, i) => ({
        title: "방송 " + i,
        firstSeenAt: ENTERED + i,
        lastSeenAt: ENTERED + i + 1,
    }));
    legacy.local[key] = plain(history);
    const updated = snapshot({ seconds: 90 });
    updated.entry.titleHistory = [{ title: "방송 20", firstSeenAt: NOW - 10, lastSeenAt: NOW }];
    updated.entry.channelName = "변경한 채널명";
    await legacy.context.enqueueWatchHistoryMutation(updated);
    assert.ok(legacy.local[recentKey]);
    const current = openWorker({ local: legacy.local });
    const row = (await current.read()).entries["live:100"];
    assert.equal(row.channelName, "변경한 채널명");
    assert.equal(row.titleHistory.length, 20);
    assert.equal(row.titleHistory[0].title, "방송 1");
    assert.equal(row.titleHistory.at(-1).title, "방송 20");
});

test("migration tolerates only a one millisecond rounding lead on the first watch range", async () => {
    for (const lead of [1, 2]) {
        const worker = openWorker();
        const raw = plain(load().store.applyMutation(null, snapshot(), NOW).history);
        delete raw.entries["live:100"].retiredSessionStartedAtBarrier;
        raw.entries["live:100"].sessionDetails[0].watchedRanges[0].startAt -= lead;
        worker.local[worker.storage.key] = plain(raw);
        if (lead === 2) {
            await assert.rejects(worker.read(), { code: "MIGRATION_BLOCKED" });
            assert.deepEqual(worker.local[worker.storage.key], raw);
            continue;
        }
        const row = (await worker.read()).entries["live:100"];
        assert.equal(row.sessionDetails[0].watchedRanges[0].startAt, ENTERED);
        assert.equal(row.watchedSeconds, 60);
        assert.equal((await worker.restart().send(request("export"))).ok, true);
    }
});

test("migration refuses conflicting broadcast identities and truncated metadata before replacing the original", async () => {
    const { store } = load();
    const source = store.applyMutation(null, snapshot({ activities: [chat(1)] }), NOW).history;
    for (const damage of [
        (row) => (row.title = "x".repeat(501)),
        (row) => (row.channelId = "bad channel id"),
        (row) => (row.liveId = "999"),
        (row) => (row.liveUrl = "https://chzzk.naver.com/live/channel-b"),
        (row, history) => (history.entries = { "live:999": row }),
        (row, history) => {
            row.id = "channel:channel-b:provisional:tab-b";
            row.liveId = "";
            history.entries = { [row.id]: row };
        },
    ]) {
        const worker = openWorker();
        const raw = plain(source);
        damage(raw.entries["live:100"], raw);
        worker.local[worker.storage.key] = plain(raw);
        await assert.rejects(worker.read(), { code: "MIGRATION_BLOCKED" }, String(damage));
        await assert.rejects(worker.restart().mutate(snapshot()));
        assert.deepEqual(worker.local, { [worker.storage.key]: raw });
        assert.equal(worker.counts().writes, 0);
    }
});

test("legacy epoch dates, equivalent channel URLs and unkeyed rows retain their meaning after migration and restore", async () => {
    const { store, backup } = load();
    const worker = openWorker();
    const source = store.applyMutation({}, snapshot(), NOW).history;
    const entry = source.entries["live:100"];
    const channel = "aB".repeat(16);
    entry.liveOpenDate = ENTERED;
    entry.channelId = channel;
    entry.liveUrl = "https://chzzk.naver.com/live/" + channel.toUpperCase() + "/?from=history";
    source.entries = { legacyIndex: entry };
    worker.local[worker.storage.key] = plain(source);
    const before = backup.createBackup(source, { extensionVersion: "1.5.2", now: NOW });
    assert.equal(before.records[0].liveUrl, "https://chzzk.naver.com/live/" + channel);
    assert.equal(Date.parse(before.records[0].liveOpenDate), ENTERED);
    assert.equal((await worker.read()).entries[entry.id].liveOpenDate, ENTERED);
    const exported = await worker.restart().send(request("export"));
    assert.equal(exported.ok, true);
    assert.deepEqual(plain(exported.result.backup.records), plain(before.records));
    const target = openWorker();
    const file = exported.result.backup;
    const preview = await target.send(request("preview", { backup: file }));
    assert.equal(preview.ok, true);
    const restored = await target.send(
        request("import", { backup: file, confirmationToken: preview.result.confirmationToken })
    );
    assert.equal(restored.result.status, "applied");
    assert.equal(Date.parse((await target.restart().read()).entries[entry.id].liveOpenDate), ENTERED);
});

test("unusable opening dates cannot poison a whole export or erase a known date on a later snapshot", async () => {
    const h = openWorker();
    const saved = "2026-09-28 11:40:00";
    const op = snapshot();
    op.entry.liveOpenDate = saved;
    await h.mutate(op);
    for (const [index, value] of [
        "0000-00-00 00:00:00",
        "2026-02-30 10:00:00",
        "3000-01-01 00:00:00",
        "n/a",
    ].entries()) {
        const update = snapshot({ seconds: 61 + index });
        update.entry.liveOpenDate = value;
        await h.mutate(update);
        const newRecord = snapshot({ id: "live:bad-" + index });
        newRecord.entry.liveOpenDate = value;
        await h.mutate(newRecord);
    }
    for (const [i, value] of [String(ENTERED), String(ENTERED / 1000)].entries()) {
        const next = snapshot({ id: "live:epoch-" + i });
        next.entry.liveOpenDate = value;
        await h.mutate(next);
    }
    const pending = snapshot({ id: "channel:channel-a:provisional:session-a" });
    delete pending.entry.channelId;
    await h.mutate(pending);
    const bad = await h.mutate(snapshot({ id: "live:100:extra" }));
    assert.equal(bad.status, "ignored");
    const records = (await h.restart().send(request("export"))).result.backup.records;
    assert.equal(records.length, 8);
    const row = records.find((r) => r.id === "live:100");
    assert.equal(row.liveOpenDate, saved);
    assert.equal(row.watch.watchedSeconds, 64);
    assert.equal(records.find((r) => r.id === pending.recordId).channelId, "channel-a");
    for (const record of records) {
        if (record.id.startsWith("live:epoch-")) assert.equal(Date.parse(record.liveOpenDate), ENTERED);
        if (record.id.startsWith("live:bad-")) assert.equal(record.liveOpenDate, "");
    }
});
