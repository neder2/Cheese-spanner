const assert = require("node:assert/strict");
const { releases, readRelease } = require("./helpers/release-source.js");
const test = require("node:test");
const { harness, request } = require("./helpers/watch-history-background.js");
const { openWorker, rollingSnapshot } = require("./helpers/watch-history-database.js");
const { NOW, snapshot, plain, chat } = require("./helpers/watch-history-backup-fixture.js");

function releasedWorker(version, { indexedDB, local }) {
    const readScript = (file) => readRelease(version, file);
    const manifest = JSON.parse(readScript("manifest.json"));
    assert.equal(manifest.version, version);
    const worker = harness({ indexedDB, local, readScript, manifest, workerFile: manifest.background.service_worker });
    worker.setNow(NOW + 5000);
    return { send: worker.send, mutate: worker.context.enqueueWatchHistoryMutation };
}

const provisional = (sessionId) => snapshot({ id: "channel:channel-a:provisional:" + sessionId, sessionId });
const link = (source, targetRecordId = "live:300") => ({
    kind: "migrateRecordId",
    sourceRecordId: source.recordId,
    targetRecordId,
});
const remove = (recordId, cutoffAt = NOW) => ({ kind: "deleteEntries", entryIds: [recordId], cutoffAt });

async function importUnrelated(worker) {
    const donor = openWorker();
    await donor.mutate(snapshot({ id: "live:333", sessionId: "unrelated" }));
    const backup = plain((await donor.send(request("export"))).result.backup);
    const preview = await worker.send(request("preview", { backup }));
    assert.equal(preview.ok, true);
    const confirmationToken = preview.result.confirmationToken;
    const result = await worker.send(request("import", { backup, confirmationToken }));
    assert.equal(result.result.status, "applied");
}

async function readMeta(h) {
    const db = await new Promise((resolve, reject) => {
        const open = h.indexedDB.open(h.storage.database);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    try {
        const meta = db.transaction("meta").objectStore("meta");
        const [head, pending, prior] = await Promise.all(
            ["head", "pendingEntries", "priorProvisional"].map(
                (key) =>
                    new Promise((resolve, reject) => {
                        const query = meta.get(key);
                        query.onsuccess = () => resolve(query.result);
                        query.onerror = () => reject(query.error);
                    })
            )
        );
        return { head, pending, prior };
    } finally {
        db.close();
    }
}

for (const version of Object.keys(releases)) {
    test(version + " upgrades without losing activities or accepting a late deleted session", async () => {
        const h = openWorker();
        const old = releasedWorker(version, h);
        const keep = snapshot({ id: "live:200", sessionId: "keep", activities: [chat(1), chat(2, "donation")] });
        await old.mutate(keep);
        await old.mutate(snapshot());
        await old.mutate(remove("live:100"));
        const next = h.restart();
        const saved = await next.read();
        assert.deepEqual(Object.keys(saved.entries), ["live:200"]);
        assert.equal(saved.entries["live:200"].watchedSeconds, 60);
        assert.equal(saved.entries["live:200"].activities.length, 2);
        assert.equal((await next.mutate(snapshot())).reason, "deleted");
        assert.equal((await next.send(request("export"))).ok, true);
    });
}

for (const version of ["1.5.3", "1.5.4"]) {
    test(version + " backup replacement keeps prior rows, recovers withheld rows and isolates late ones", async () => {
        const h = openWorker();
        const prior = provisional("prior");
        const held = provisional("held");
        const late = provisional("late");
        await h.mutate(prior);
        await h.mutate(snapshot());
        await h.mutate(remove("live:100"));
        await h.mutate(held);
        const original = plain((await h.read()).pendingEntries);
        assert.ok(original[held.recordId]);
        const old = releasedWorker(version, h);
        await old.mutate(late);
        await importUnrelated(old);
        const before = await readMeta(h);
        assert.equal(before.head.checkedAt, undefined);
        assert.equal(before.head.pendingBytes, undefined);
        assert.deepEqual(plain(before.pending), original);

        const next = h.restart();
        const page = await next.view();
        assert.deepEqual(Object.keys(page.entries).sort(), [prior.recordId, "live:333"]);
        assert.equal(page.hasPendingWatches, true);
        const after = await readMeta(next);
        assert.deepEqual(plain(after.pending[held.recordId]), original[held.recordId]);
        assert.ok(after.pending[late.recordId]);
        assert.equal(after.head.pendingBytes, Buffer.byteLength(JSON.stringify({ pendingEntries: after.pending })) - 1);
        assert.equal(after.head.checkedAt, after.head.updatedAt);
        const exported = await next.send(request("export"));
        assert.equal(exported.ok, true);
        for (const op of [held, late])
            assert.equal(JSON.stringify(exported.result.backup).includes(op.recordId), false);
        const again = next.restart();
        await again.mutate(provisional("second"));
        assert.equal((await again.mutate(link(held))).status, "applied");
        assert.equal((await again.mutate(link(late, "live:100"))).status, "applied");
        assert.equal((await again.mutate(late)).reason, "deleted");
        const saved = await again.restart().read();
        assert.equal(saved.entries["live:300"].watchedSeconds, 60);
        assert.equal(saved.entries["live:100"], undefined);
        assert.deepEqual(Object.keys(saved.pendingEntries), [provisional("second").recordId]);
    });

    test(version + " replacement cannot leave hidden records on disk after a full clear", async () => {
        const h = openWorker();
        await h.mutate(snapshot());
        await h.mutate(remove("live:100"));
        await h.mutate(provisional("held"));
        await importUnrelated(releasedWorker(version, h));
        const next = h.restart();
        await next.mutate({ kind: "clearHistory", cutoffAt: NOW + 6000 });
        assert.equal((await readMeta(next)).pending, undefined);
        assert.equal((await next.restart().read()).pendingEntries, undefined);
    });

    test(version + " retains an earlier pending interval outside the old 200-range window", async () => {
        const h = openWorker();
        await h.mutate(snapshot());
        await h.mutate(remove("live:100"));
        const id = provisional("long").recordId;
        const first = rollingSnapshot(1, id);
        const recent = rollingSnapshot(201, id);
        first.session.id = recent.session.id = "long";
        await h.mutate(first);
        const prior = plain((await h.read()).pendingEntries);
        assert.deepEqual(prior[id].sessionDetails[0].watchedRanges, first.session.watchedRanges);
        const old = releasedWorker(version, h);
        assert.equal((await old.mutate(recent)).status, "applied");
        assert.equal((await old.mutate(link(recent))).status, "applied");
        const next = h.restart();
        const saved = await next.read();
        const session = saved.entries["live:300"].sessionDetails[0];
        assert.equal(session.watchedSeconds, 201);
        assert.equal(session.watchedRanges.length, 200);
        assert.ok(session.watchedRanges[0].startAt > first.session.watchedRanges[0].endAt);
        assert.deepEqual(plain(saved.pendingEntries), prior);
        assert.deepEqual(plain((await readMeta(next)).pending), prior);
    });

    test(version + " drops only a fully covered pending copy when the old worker already linked it", async () => {
        const h = openWorker();
        await h.mutate(snapshot());
        await h.mutate(remove("live:100"));
        const held = provisional("already-linked");
        const partial = provisional("partial");
        await h.mutate(held);
        await h.mutate(snapshot({ id: partial.recordId, sessionId: "partial", seconds: 95 }));
        const original = plain((await h.read()).pendingEntries);
        assert.equal(original[partial.recordId].watchedSeconds, 95);
        const old = releasedWorker(version, h);
        for (const op of [held, link(held), partial, link(partial, "live:400")])
            assert.equal((await old.mutate(op)).status, "applied");
        if (version === "1.5.4") await importUnrelated(old);
        assert.deepEqual(plain((await readMeta(h)).pending), original);
        const next = h.restart();
        const saved = await next.read();
        assert.equal(saved.entries["live:300"].watchedSeconds, 60);
        assert.equal(saved.entries["live:300"].sessions, 1);
        assert.equal(saved.entries["live:400"].watchedSeconds, 60);
        assert.deepEqual(plain(saved.pendingEntries), { [partial.recordId]: original[partial.recordId] });
        assert.deepEqual(plain((await readMeta(next)).pending), plain(saved.pendingEntries));
        await next.mutate(remove("live:400", NOW + 6000));
        assert.equal((await next.restart().view()).hasPendingWatches, undefined);
        assert.equal((await readMeta(next)).pending, undefined);
    });
}

test("old replacement rechecks late tabs even when there was no previous pending value", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    await h.mutate(remove("live:100"));
    const old = releasedWorker("1.5.4", h);
    const late = provisional("late");
    await old.mutate(late);
    await importUnrelated(old);
    assert.equal((await readMeta(h)).pending, undefined);
    const next = h.restart();
    assert.deepEqual(Object.keys((await next.view()).entries), ["live:333"]);
    assert.ok((await next.read()).pendingEntries[late.recordId]);
    await next.mutate(link(late, "live:100"));
    assert.equal((await next.mutate(late)).reason, "deleted");
});

test("a clear by the older writer removes its orphaned pending copy on first return", async () => {
    const h = openWorker();
    await h.mutate(provisional("prior"));
    await h.mutate(snapshot());
    await h.mutate(remove("live:100"));
    await h.mutate(provisional("held"));
    const old = releasedWorker("1.5.4", h);
    await importUnrelated(old);
    await old.mutate({ kind: "clearHistory", cutoffAt: NOW + 3000 });
    assert.ok((await readMeta(h)).pending);
    assert.ok((await readMeta(h)).prior);
    const next = h.restart();
    assert.equal((await next.view()).hasPendingWatches, undefined);
    assert.equal((await readMeta(next)).pending, undefined);
    assert.equal((await readMeta(next)).prior, undefined);
    assert.equal((await next.restart().read()).pendingEntries, undefined);
});

for (const cutoff of [NOW + 1000, NOW + 10000]) {
    for (const revisit of [false, true]) {
        test(`1.5.2 clear after linking at cutoff ${cutoff}, later session: ${revisit}`, async () => {
            const h = openWorker();
            await h.mutate(snapshot());
            assert.equal((await h.send(request("prepareRollback"))).result.status, "prepared");
            const old = releasedWorker("1.5.2", h);
            const item = provisional("before-clear");
            for (const op of [item, link(item), { kind: "clearHistory", cutoffAt: cutoff }])
                assert.equal((await old.mutate(op)).status, "applied");
            if (revisit) {
                const later = snapshot({ id: "live:300", sessionId: "later", enteredAt: cutoff + 1, seconds: 2 });
                assert.equal((await old.mutate(later)).status, "applied");
            }
            const next = h.restart();
            next.setNow(NOW + 20000);
            const saved = await next.read();
            assert.deepEqual(Object.keys(saved.entries), revisit ? ["live:300"] : []);
            if (revisit) assert.equal(saved.entries["live:300"].watchedSeconds, 2);
            assert.equal((await next.mutate(item)).reason, "deleted");
            assert.equal((await next.send(request("export"))).ok, true);
        });
    }
    test("1.5.2 deletion after linking a new session keeps the DB usable at cutoff " + cutoff, async () => {
        const h = openWorker();
        await h.mutate(snapshot());
        assert.equal((await h.send(request("prepareRollback"))).result.status, "prepared");
        const old = releasedWorker("1.5.2", h);
        const item = provisional("new");
        for (const op of [item, link(item), remove("live:300", cutoff)]) {
            assert.equal((await old.mutate(op)).status, "applied");
        }
        const raw = h.local[h.storage.key];
        assert.equal(raw.entries["live:300"], undefined);
        assert.equal(raw.recordAliases[item.recordId].targetRecordId, "live:300");
        const next = h.restart();
        next.setNow(NOW + 20000);
        assert.deepEqual(Object.keys((await next.read()).entries), ["live:100"]);
        assert.equal((await next.mutate(item)).reason, "deleted");
        assert.equal(
            (await next.mutate(snapshot({ id: "live:300", sessionId: "later", enteredAt: NOW + 11000, seconds: 3 })))
                .status,
            "applied"
        );
        const exported = await next.send(request("export"));
        assert.equal(exported.ok, true);
        assert.equal(JSON.stringify(exported.result.backup).includes(item.recordId), false);
        assert.equal((await next.restart().read()).entries["live:300"].watchedSeconds, 3);
    });
}

test("1.5.2 keeps a new session after deletion even when the old worker linked after the cutoff", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    assert.equal((await h.send(request("prepareRollback"))).result.status, "prepared");
    const old = releasedWorker("1.5.2", h);
    const item = provisional("deleted");
    const later = snapshot({ id: "live:300", sessionId: "later", enteredAt: NOW + 2000, seconds: 2 });
    for (const op of [item, link(item), remove("live:300", NOW + 1000), later])
        assert.equal((await old.mutate(op)).status, "applied");
    const next = h.restart();
    next.setNow(NOW + 20000);
    const saved = await next.read();
    assert.equal(saved.entries["live:300"].watchedSeconds, 2);
    assert.equal((await next.mutate(item)).reason, "deleted");
    assert.equal((await next.restart().read()).entries["live:300"].sessions, 1);
});

test("1.5.2 may save only chat after re-entry when an earlier session was linked and deleted", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    assert.equal((await h.send(request("prepareRollback"))).result.status, "prepared");
    const old = releasedWorker("1.5.2", h);
    const item = provisional("before-chat");
    const at = NOW + 3000;
    const later = snapshot({
        id: "live:300",
        sessionId: "later",
        enteredAt: NOW + 2000,
        seconds: 2,
        activities: [{ ...chat(1), id: `author:${at}:1`, at }],
    });
    later.kind = "appendActivities";
    for (const op of [item, link(item), remove("live:300", NOW + 1000), later])
        assert.equal((await old.mutate(op)).status, "applied");
    const next = h.restart();
    next.setNow(NOW + 20000);
    const entry = (await next.read()).entries["live:300"];
    assert.equal(entry.sessions, 0);
    assert.equal(entry.watchedSeconds, 0);
    assert.equal(entry.activities.length, 1);
    assert.equal(entry.activities[0].sessionStartedAt, NOW + 2000);
    assert.equal((await next.mutate(item)).reason, "deleted");
    assert.equal((await next.send(request("export"))).ok, true);
});

test("a same-channel alias without a matching session cannot reuse an old tombstone", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    await h.mutate(remove("live:100"));
    assert.equal((await h.send(request("prepareRollback"))).result.status, "prepared");
    await releasedWorker("1.5.2", h).mutate(snapshot({ id: "live:300", sessionId: "unrelated" }));
    const local = h.local[h.storage.key];
    local.recordAliases[provisional("unverified").recordId] = { targetRecordId: "live:100", migratedAt: NOW + 5000 };
    const prior = plain(local);
    await assert.rejects(h.restart().read(), { code: "MIGRATION_BLOCKED" });
    assert.deepEqual(h.local[h.storage.key], prior);
});

for (const counters of [true, false]) {
    test(
        "1.5.2 omits retired intervals but the original DB preserves them on return, stored counters: " + counters,
        async () => {
            const h = openWorker();
            const checkpoint = { ...snapshot({ sessionId: "retired" }).session, checkpointedAt: NOW };
            const totals = counters ? { sessions: 1, watchedSeconds: 60, dailySeconds: checkpoint.dailySeconds } : {};
            h.local[h.storage.key] = {
                entries: [
                    { id: "live:100", channelId: "channel-a", ...totals, retiredSessionCheckpoints: [checkpoint] },
                ],
            };
            await h.mutate(snapshot());
            assert.equal((await h.send(request("export"))).ok, true);
            assert.equal((await h.send(request("prepareRollback"))).result.status, "prepared");
            const old = releasedWorker("1.5.2", h);
            await old.mutate(snapshot({ id: "live:300", sessionId: "later" }));
            assert.equal(
                h.local[h.storage.key].entries["live:100"].retiredSessionCheckpoints[0].watchedRanges,
                undefined
            );
            const valid = plain(h.local[h.storage.key]);
            h.local[h.storage.key].entries["live:100"].retiredSessionCheckpoints[0].title = "mismatched";
            const invalid = plain(h.local[h.storage.key]);
            await assert.rejects(h.restart().read(), { code: "MIGRATION_BLOCKED" });
            assert.deepEqual(h.local[h.storage.key], invalid);
            h.local[h.storage.key] = valid;
            const next = h.restart();
            const saved = await next.read();
            assert.deepEqual(plain(saved.entries["live:100"].retiredSessionCheckpoints), [checkpoint]);
            assert.equal(saved.entries["live:100"].watchedSeconds, 120);
            assert.equal(saved.entries["live:100"].sessions, 2);
            assert.equal(saved.entries["live:300"].watchedSeconds, 60);
            assert.equal((await next.send(request("export"))).ok, true);
            await next.mutate(snapshot({ id: "live:400", sessionId: "fresh" }));
            assert.deepEqual(plain((await next.restart().read()).entries["live:100"].retiredSessionCheckpoints), [
                checkpoint,
            ]);
        }
    );
}
