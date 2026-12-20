const assert = require("node:assert/strict");
const test = require("node:test");
const fakeIDB = require("fake-indexeddb");
const { request, mutation } = require("./helpers/watch-history-background.js");
const { openWorker, rollingSnapshot, trackDatabase } = require("./helpers/watch-history-database.js");
const { NOW, load, snapshot, chat, plain } = require("./helpers/watch-history-backup-fixture.js");

function provisionalSnapshot(sessionId, { channelId = "channel-a", liveId = "", ...options } = {}) {
    const id = `channel:${channelId}:provisional:${sessionId}`;
    const op = snapshot({ ...options, id, sessionId });
    Object.assign(op.entry, { channelId, liveId });
    return op;
}

test("a failed early link cannot expose the deleted session through an unseen provisional ID", async () => {
    const h = openWorker();
    const targetRecordId = "live:100";
    const cutoffAt = NOW - 5000;
    const stale = provisionalSnapshot("session-a");
    const link = { kind: "migrateRecordId", sourceRecordId: stale.recordId, targetRecordId };
    await h.mutate(snapshot({ activities: [chat(1), chat(2, "donation")] }));
    assert.equal((await h.mutate(link)).reason, "missing-source");
    await h.mutate({ kind: "deleteEntries", entryIds: [targetRecordId], cutoffAt });
    const unknown = provisionalSnapshot("b", { liveId: "100" });
    assert.equal((await h.mutate({ ...link, sourceRecordId: unknown.recordId })).reason, "missing-source");
    const next = h.restart();
    for (const op of [
        stale,
        provisionalSnapshot("session-a", { liveId: "100" }),
        unknown,
        { ...stale, recordId: unknown.recordId },
    ]) {
        const reply = await next.send(mutation(op), next.live);
        assert.deepEqual(plain(reply.result), { status: "ignored", reason: "deleted", barrier: cutoffAt });
    }
    const saved = await next.restart().read();
    assert.deepEqual(Object.keys(saved.entries), []);
    assert.equal(saved.recordAliases[link.sourceRecordId].targetRecordId, targetRecordId);
    assert.equal(saved.recordAliases[unknown.recordId], undefined);
    assert.equal(saved.pendingEntries, undefined);
    assert.equal(next.counts().writes, 0);
    const fresh = snapshot({ sessionId: "new", enteredAt: cutoffAt + 1, seconds: 3 });
    await next.mutate(fresh);
    assert.equal((await next.mutate(stale)).reason, "deleted");
    assert.equal((await next.restart().read()).entries[targetRecordId].watchedSeconds, 3);
    const file = (await next.send(request("export"))).result.backup;
    assert.deepEqual(plain(file.records[0].watch.sessionDetails.map((row) => row.id)), ["new"]);
    assert.equal(JSON.stringify(file).includes("session-a"), false);
});

test("an early link to a legacy tombstone defers only its source until a real broadcast is verified", async () => {
    const h = openWorker();
    h.local[h.storage.key] = { entries: {}, updatedAt: NOW, tombstones: { "live:100": NOW } };
    const op = provisionalSnapshot("late");
    const link = { kind: "migrateRecordId", sourceRecordId: op.recordId, targetRecordId: "live:100" };
    assert.equal((await h.mutate(link)).reason, "missing-source");
    assert.equal((await h.read()).recordAliases[op.recordId], undefined);
    const next = h.restart();
    await next.mutate(op);
    const other = provisionalSnapshot("independent");
    await next.mutate(other);
    assert.deepEqual(Object.keys((await next.view()).entries), [other.recordId]);
    assert.equal((await next.mutate({ ...link, targetRecordId: "live:200" })).status, "applied");
    const after = await next.restart().read();
    assert.equal(after.entries["live:200"].watchedSeconds, 60);
    assert.equal(after.recordAliases[op.recordId].targetRecordId, "live:200");
    assert.equal(after.pendingEntries, undefined);
});

test("an old DB writer's newly inserted provisional row is reviewed once without hiding a prior broadcast", async (t) => {
    const h = openWorker();
    const earlier = provisionalSnapshot("prior");
    const late = provisionalSnapshot("late");
    await h.mutate(earlier);
    await h.mutate(snapshot());
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
    const rules = await h.read();
    // 1.5.3/4 only understand the standard aliases, and advance sequence without updating checkedSequence.
    const { store } = load();
    const oldRules = plain(rules);
    delete oldRules.deletedLiveSessions;
    assert.equal(store.applyMutation(oldRules, provisionalSnapshot("session-a"), NOW).result.reason, "deleted");
    const old = store.applyMutation(oldRules, late, NOW).history;
    const entry = old.entries[late.recordId];
    assert.equal(entry.liveId, undefined);
    const db = await new Promise((resolve, reject) => {
        const opening = h.indexedDB.open(h.storage.database);
        opening.onsuccess = () => resolve(opening.result);
        opening.onerror = () => reject(opening.error);
    });
    await new Promise((resolve, reject) => {
        const tx = db.transaction(["broadcasts", "meta"], "readwrite");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        const meta = tx.objectStore("meta");
        const get = meta.get("head");
        get.onsuccess = () => {
            const head = get.result;
            const order = ++head.sequence;
            const bytes = Buffer.byteLength(JSON.stringify({ [entry.id]: entry })) - 1;
            head.updatedAt = old.updatedAt;
            head.count++;
            head.rowBytes += bytes;
            tx.objectStore("broadcasts").put({ entry: plain(entry), order, bytes, age: [entry.lastWatchedAt, -order] });
            meta.put(head, "head");
        };
    });
    db.close();
    h.local[h.storage.key].updatedAt = old.updatedAt;
    const next = h.restart();
    const visible = await next.view();
    assert.deepEqual(Object.keys(visible.entries), [earlier.recordId]);
    assert.equal(visible.pendingEntries, undefined);
    assert.deepEqual(plain((await next.read()).pendingEntries[late.recordId]), plain(entry));
    const calls = trackDatabase(t);
    const final = next.restart();
    assert.deepEqual(await final.view(), visible);
    assert.deepEqual(
        calls.filter(([name, op]) => name === "broadcasts" && op !== "getAll"),
        []
    );
    await final.mutate({ kind: "migrateRecordId", sourceRecordId: late.recordId, targetRecordId: "live:200" });
    assert.equal((await final.view()).entries["live:200"].watchedSeconds, 60);
});

test("a new snapshot with the verified live ID settles a withheld session even before migration", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
    const late = provisionalSnapshot("same");
    const different = provisionalSnapshot("other");
    await h.mutate(late);
    await h.mutate(different);
    assert.equal((await h.view()).hasPendingWatches, true);
    const confirmed = provisionalSnapshot("same", { liveId: "100" });
    assert.equal((await h.mutate(confirmed)).reason, "deleted");
    assert.deepEqual(Object.keys((await h.restart().read()).pendingEntries), [different.recordId]);
    await h.mutate(provisionalSnapshot("other", { liveId: "200", seconds: 35 }));
    const next = h.restart();
    const view = await next.view();
    assert.equal(view.hasPendingWatches, undefined);
    assert.deepEqual(Object.keys(view.entries), [different.recordId]);
    assert.equal(view.entries[different.recordId].watchedSeconds, 60);
    assert.equal((await next.read()).pendingEntries, undefined);
});

test("a later session reusing a pending address never publishes pre-deletion time with the new watch", async () => {
    for (const verified of [true, false]) {
        const h = openWorker();
        await h.mutate(snapshot());
        await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
        const late = provisionalSnapshot("delayed");
        await h.mutate(late);
        const fresh = snapshot({ id: late.recordId, sessionId: "new", enteredAt: NOW + 10, seconds: 25 });
        if (verified) fresh.entry.liveId = "100";
        await h.mutate(fresh);
        const view = await h.view();
        assert.equal(view.entries[late.recordId]?.watchedSeconds ?? 0, verified ? 25 : 0);
        await h.mutate({ kind: "migrateRecordId", sourceRecordId: late.recordId, targetRecordId: "live:100" });
        const result = (await h.restart().read()).entries["live:100"];
        assert.equal(result.watchedSeconds, 25);
        assert.deepEqual(plain(result.sessionDetails.map((s) => s.id)), ["new"]);
    }
});

test("unidentified late tabs stay out of all views and backups until the broadcast is known", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
    const before = await h.view();
    const a = provisionalSnapshot("same-broadcast");
    const b = provisionalSnapshot("other-broadcast");
    const link = (op, targetRecordId) => ({ kind: "migrateRecordId", sourceRecordId: op.recordId, targetRecordId });
    await h.mutate(a);
    await h.mutate(b);
    const next = h.restart();
    await next.mutate(provisionalSnapshot("other-broadcast", { seconds: 95 }));
    await next.mutate(b);
    for (const sender of [next.sender, next.live]) {
        const view = await next.view(0, sender);
        assert.deepEqual(view.entries, {});
        assert.equal(view.pendingEntries, undefined);
        assert.equal(view.deletedLiveSessions, undefined);
        assert.equal(view.hasPendingWatches, sender === next.sender ? true : undefined);
        assert.deepEqual((await next.view(before.updatedAt, sender)).entries, {});
    }
    const ranking = await next.send({ ...next.query(), view: "ranking" }, next.live);
    assert.deepEqual(plain(ranking.history.seconds), []);
    const exported = await next.send(request("export"));
    assert.deepEqual(plain(exported.result.backup.records), []);
    assert.equal(JSON.stringify(exported).includes("other-broadcast"), false);
    assert.equal((await next.mutate(link(a, "live:100"))).status, "applied");
    assert.equal((await next.mutate(a)).reason, "deleted");
    assert.equal((await next.mutate(link(b, "live:200"))).status, "applied");
    const after = await next.restart().read();
    assert.deepEqual(Object.keys(after.entries), ["live:200"]);
    assert.equal(after.entries["live:200"].watchedSeconds, 95);
    assert.equal(after.entries["live:200"].sessions, 1);
    assert.equal(after.pendingEntries, undefined);
});

test("a backup cannot bind or replace an unresolved tab, and unrelated imports retain it for later identification", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
    const held = provisionalSnapshot("another-tab");
    await h.mutate(held);
    const donor = openWorker();
    await donor.mutate(held);
    const link = { kind: "migrateRecordId", sourceRecordId: held.recordId, targetRecordId: "live:100" };
    await donor.mutate(link);
    await donor.mutate(snapshot({ id: "live:300" }));
    const backup = plain((await donor.send(request("export"))).result.backup);
    const preview = await h.send(request("preview", { backup }));
    assert.equal(preview.result.summary.skipped, 1);
    assert.equal(preview.result.items.find((item) => item.recordId === "live:100").reason, "ambiguous-history");
    const applied = await h.send(request("import", { backup, confirmationToken: preview.result.confirmationToken }));
    assert.equal(applied.result.status, "applied");
    const next = h.restart();
    assert.deepEqual(Object.keys((await next.view()).entries), ["live:300"]);
    assert.equal((await next.mutate({ ...link, targetRecordId: "live:200" })).status, "applied");
    assert.equal((await next.view()).entries["live:200"].watchedSeconds, 60);
});

test("selective deletion preserves independent live IDs, channels and sessions after the cutoff", async () => {
    const h = openWorker();
    const cutoffAt = NOW - 30000;
    const visible = provisionalSnapshot("existing");
    await h.mutate(visible);
    await h.mutate(snapshot());
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt });
    const fresh = provisionalSnapshot("new", { enteredAt: cutoffAt + 1, seconds: 20 });
    const other = provisionalSnapshot("different", { liveId: "200" });
    const foreign = provisionalSnapshot("session-a", { channelId: "channel-b" });
    for (const op of [fresh, other, foreign, snapshot({ id: "live:300" })]) {
        assert.equal((await h.mutate(op)).status, "applied");
    }
    const expected = [visible.recordId, fresh.recordId, other.recordId, foreign.recordId, "live:300"];
    assert.deepEqual(Object.keys((await h.restart().view()).entries).sort(), expected.sort());
    await h.mutate({ kind: "migrateRecordId", sourceRecordId: fresh.recordId, targetRecordId: "live:100" });
    assert.equal((await h.restart().view()).entries["live:100"].watchedSeconds, 20);
});

test("clearing or deleting a withheld session prevents late promotion even after restart", async () => {
    for (const kind of ["deleteEntries", "clearHistory"]) {
        const h = openWorker();
        await h.mutate(snapshot());
        await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW - 1 });
        const op = provisionalSnapshot("unconfirmed");
        await h.mutate(op);
        assert.deepEqual((await h.view()).entries, {});
        await h.mutate({ kind, entryIds: [op.recordId], cutoffAt: NOW });
        const next = h.restart();
        await next.mutate({ kind: "migrateRecordId", sourceRecordId: op.recordId, targetRecordId: "live:200" });
        assert.equal((await next.mutate(op)).reason, "deleted");
        assert.deepEqual((await next.view()).entries, {});
        assert.equal((await next.read()).pendingEntries, undefined);
    }
});

// The 1.5.2 writer normalizes the small local marker as empty history and spreads
// its database field back into the full value. Keep the two stores independent.
function writeLegacy(h, ...operations) {
    const { store } = load();
    let value = h.local[h.storage.key];
    for (const operation of operations) {
        const outcome = store.applyMutation(value, operation, NOW);
        if (outcome.changed) {
            const updated = plain(outcome.history);
            // 1.5.2 had neither the later per-channel guards nor derived aliases on a live deletion.
            if (operation.kind === "deleteEntries") updated.recordAliases = value?.recordAliases || {};
            delete updated.deletedLiveSessions;
            value = updated;
        }
    }
    h.local[h.storage.key] = value;
    return value;
}

test("a 1.5.2 mixed marker replays only new sessions, preserving both deletion generations and donations", async () => {
    const h = openWorker();
    const { key, database } = h.storage;
    const old = snapshot({ id: "live:90", activities: [chat(1)] });
    const deleted = snapshot({ activities: [chat(2), chat(3, "donation")] });
    const kept = snapshot({ id: "live:200", activities: [chat(4), chat(5, "donation")] });
    const fresh = snapshot({ sessionId: "new", enteredAt: NOW + 10, seconds: 10 });
    const activity = chat(120000, "donation");
    fresh.activities.push(activity);
    writeLegacy(h, old, kept, { kind: "deleteEntries", entryIds: [old.recordId], cutoffAt: NOW - 1 });
    await h.mutate(deleted);
    await h.mutate({ kind: "deleteEntries", entryIds: [deleted.recordId], cutoffAt: NOW });
    await h.mutate({
        kind: "replaceDonationMonths",
        snapshot: {
            owner: "test-owner",
            startedAt: NOW - 1,
            startMonth: "2026-09",
            endMonth: "2026-09",
            months: { "2026-09": [] },
        },
    });
    const before = plain(await h.read());
    const news = snapshot({ id: "live:300", sessionId: "another", activities: [chat(8), chat(9, "donation")] });
    const mixed = writeLegacy(h, old, deleted, fresh, news);
    assert.equal(mixed.database, database);
    assert.equal(mixed.entries[deleted.recordId].watchedSeconds, 70);
    const next = h.restart();
    const after = plain(await next.read());
    assert.deepEqual(Object.keys(after.entries).sort(), ["live:100", "live:200", "live:300"]);
    assert.deepEqual(after.entries[kept.recordId], before.entries[kept.recordId]);
    assert.deepEqual(after.entries[news.recordId], mixed.entries[news.recordId]);
    assert.equal(after.entries[deleted.recordId].watchedSeconds, 10);
    assert.deepEqual(
        after.entries[deleted.recordId].activities.map((row) => row.id),
        [activity.id]
    );
    assert.deepEqual(after.tombstones, before.tombstones);
    assert.deepEqual(after.donationImport, before.donationImport);
    assert.deepEqual(h.local[key], { database, updatedAt: after.updatedAt });
    assert.equal((await next.mutate(old)).reason, "deleted");
    assert.equal((await next.mutate(deleted)).reason, "deleted");
    assert.deepEqual(plain(await next.restart().read()), after);
});

test("a 1.5.2 replay after clear or through a known alias cannot populate the DB or backup", async () => {
    for (const clear of [false, true]) {
        const h = openWorker();
        const op = provisionalSnapshot("old");
        await h.mutate(op);
        await h.mutate({ kind: "migrateRecordId", sourceRecordId: op.recordId, targetRecordId: "live:100" });
        await h.mutate({ kind: clear ? "clearHistory" : "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
        const previous = plain(await h.read());
        writeLegacy(h, op, snapshot({ activities: [chat(1), chat(2, "donation")] }));
        const next = h.restart();
        assert.deepEqual(plain(await next.read()), previous);
        assert.deepEqual(plain((await next.send(request("export"))).result.backup.records), []);
        assert.deepEqual(Object.keys(next.local[h.storage.key]).sort(), ["database", "updatedAt"]);
    }
});

test("a late link completed under 1.5.2 cannot bring back a deleted broadcast or block another new watch", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW });
    const late = provisionalSnapshot("second-tab");
    writeLegacy(
        h,
        late,
        { kind: "migrateRecordId", sourceRecordId: late.recordId, targetRecordId: "live:100" },
        snapshot({ id: "live:200" })
    );
    const next = h.restart();
    assert.deepEqual(Object.keys((await next.view()).entries), ["live:200"]);
    assert.equal((await next.mutate(late)).reason, "deleted");
    assert.equal((await next.read()).pendingEntries, undefined);
});

test("a 1.5.2 return keeps verified new aliases, activity-only rows and month coverage without reviving cleared donations", async () => {
    const h = openWorker();
    await h.mutate({ kind: "clearDonationImport", cutoffAt: NOW - 500 });
    const monthly = (startedAt) => ({
        kind: "replaceDonationMonths",
        snapshot: {
            owner: "owner",
            startedAt,
            startMonth: "2026-08",
            endMonth: "2026-09",
            months: {
                "2026-08": [],
                "2026-09": [{ at: NOW - 1200, channelId: "channel-a", channelName: "A", text: "후원", amount: 3100 }],
            },
        },
    });
    writeLegacy(h, monthly(NOW - 501));
    const next = h.restart();
    assert.equal((await next.read()).donationImport, undefined);
    const watch = provisionalSnapshot("first-link");
    const early = {
        ...snapshot({ id: "live:200", activities: [chat(2), chat(3, "donation")] }),
        kind: "appendActivities",
    };
    const old = writeLegacy(
        next,
        watch,
        {
            kind: "migrateRecordId",
            sourceRecordId: watch.recordId,
            targetRecordId: "live:101",
        },
        early,
        monthly(NOW - 20)
    );
    const current = next.restart();
    const returned = plain(await current.read());
    assert.deepEqual(returned.donationImport, old.donationImport);
    assert.deepEqual(returned.entries["live:200"], old.entries["live:200"]);
    assert.equal(returned.entries["live:200"].sessions, 0);
    assert.equal(returned.entries["live:101"].watchedSeconds, 60);
    assert.equal(returned.recordAliases[watch.recordId].targetRecordId, "live:101");
    await current.mutate(watch);
    assert.equal((await current.view()).entries["live:101"].watchedSeconds, 60);
});

test("conflicting monthly donation owners and unverified old aliases keep both originals", async () => {
    const monthly = (owner) => ({
        kind: "replaceDonationMonths",
        snapshot: {
            owner,
            startedAt: NOW - 1,
            startMonth: "2026-09",
            endMonth: "2026-09",
            months: { "2026-09": [] },
        },
    });
    for (const badAlias of [false, true]) {
        const h = openWorker();
        await h.mutate(monthly("owner-a"));
        const before = plain(await h.read());
        const marker = plain(h.local[h.storage.key]);
        const old = writeLegacy(h, snapshot(), monthly(badAlias ? "owner-a" : "owner-b"));
        if (badAlias)
            old.recordAliases["channel:channel-a:provisional:unrelated"] = {
                targetRecordId: "live:100",
                migratedAt: NOW,
            };
        const untouched = plain(old);
        await assert.rejects(h.restart().read(), { code: "MIGRATION_BLOCKED" });
        assert.deepEqual(h.local[h.storage.key], untouched);
        h.local[h.storage.key] = marker;
        assert.deepEqual(plain(await h.restart().read()), before);
    }
});

test("recovery is idempotent when the old marker cannot be replaced after committing the DB", async () => {
    const h = openWorker();
    await h.mutate(snapshot());
    const fresh = snapshot({ sessionId: "other", enteredAt: NOW - 10000, seconds: 10 });
    const raw = plain(writeLegacy(h, fresh));
    const failed = h.restart();
    failed.failWrite();
    await assert.rejects(failed.read(), { message: "write failed" });
    assert.deepEqual(h.local[h.storage.key], raw);
    const saved = await failed.restart().read();
    assert.equal(saved.entries["live:100"].watchedSeconds, 70);
    assert.equal(saved.entries["live:100"].sessions, 2);
    assert.deepEqual(plain(await failed.restart().read()), plain(saved));
});

test("an interrupted return rechecks the committed records before consuming the 1.5.2 copy", async (t) => {
    const h = openWorker();
    await h.mutate(snapshot());
    const raw = plain(writeLegacy(h, snapshot({ id: "live:300", activities: [chat(1)] })));
    const failed = h.restart();
    failed.failWrite();
    await assert.rejects(failed.read(), { message: "write failed" });
    const getAll = fakeIDB.IDBObjectStore.prototype.getAll;
    t.mock.method(fakeIDB.IDBObjectStore.prototype, "getAll", function (...args) {
        const req = getAll.apply(this, args);
        if (this.name === "broadcasts")
            req.addEventListener("success", () => delete req.result[0].entry.sessionDetails);
        return req;
    });
    await assert.rejects(h.restart().read(), { code: "MIGRATION_BLOCKED" });
    assert.deepEqual(h.local[h.storage.key], raw);
});

test("a stale, corrupt or conflicting old write cannot cause an automatic replacement", async () => {
    const h = openWorker();
    const { key } = h.storage;
    await h.mutate(snapshot({ activities: [chat(1)] }));
    const before = plain(await h.read());
    const marker = plain(h.local[key]);
    const raw = writeLegacy(h, snapshot({ id: "live:300" }), snapshot({ activities: [chat(1)] }));
    for (const damage of [
        (v) => (v.updatedAt = marker.updatedAt),
        (v) => (v.other = true),
        (v) => (v.entries["live:100"].channelId = "other"),
        (v) => (v.entries["live:100"].sessionDetails[0].enteredAt += 100),
        (v) => (v.entries["live:100"].activities[0].text = "different"),
        (v) => (v.entries["live:100"].watchedSeconds += 1),
        (v) => (v.entries["live:100"].activityDaily["2026-09-28"].chatCount += 1),
        (v) => (v.entries["live:300"].dailySeconds["2026-09-28"] += 1),
        (v) => (v.entries["live:300"].sessionDetails = []),
        (v) => (v.tombstones = { invalid: -8 }),
        (v) => (v.rollbackBase = "unknown"),
    ]) {
        const bad = plain(raw);
        damage(bad);
        h.local[key] = plain(bad);
        await assert.rejects(h.restart().mutate(snapshot()));
        assert.deepEqual(h.local[key], bad);
        h.local[key] = marker;
        assert.deepEqual(plain(await h.restart().read()), before);
    }
});

test("a deliberate 1.5.2 handoff includes barriers, all activities and the ledger and accepts new viewing on return", async () => {
    const h = openWorker();
    const { key, database } = h.storage;
    const prepare = request("prepareRollback");
    for (const sender of [h.live, { ...h.sender, frameId: 1 }, { ...h.sender, documentId: "" }])
        assert.equal((await h.send(prepare, sender)).ok, false);
    assert.equal((await h.send({ ...prepare, backup: {} })).ok, false);
    assert.deepEqual(h.counts(), { reads: 0, writes: 0 });
    const kept = snapshot({ id: "live:200", sessionId: "keep", activities: [chat(1), chat(2, "donation")] });
    const old = snapshot();
    await h.mutate(kept);
    await h.mutate(old);
    await h.mutate({ kind: "deleteEntries", entryIds: [old.recordId], cutoffAt: NOW });
    await h.mutate({
        kind: "replaceDonationMonths",
        snapshot: {
            owner: "test-owner",
            startedAt: NOW - 1,
            startMonth: "2026-09",
            endMonth: "2026-09",
            months: { "2026-09": [] },
        },
    });
    await h.mutate(provisionalSnapshot("not-confirmed"));
    const before = plain(await h.read());
    assert.equal((await h.send(prepare)).result.status, "prepared");
    const local = plain(h.local[key]);
    assert.equal(local.pendingEntries, undefined);
    assert.equal(local.deletedLiveSessions, undefined);
    assert.deepEqual(local.entries, before.entries);
    assert.deepEqual(local.tombstones, before.tombstones);
    assert.deepEqual(local.donationImport, before.donationImport);
    assert.deepEqual(writeLegacy(h, old), local);
    writeLegacy(h, snapshot({ id: "live:300", activities: [chat(4)] }));
    const next = h.restart();
    const saved = plain(await next.read());
    assert.deepEqual(Object.keys(saved.entries).sort(), ["live:200", "live:300"]);
    assert.deepEqual(saved.entries[kept.recordId], before.entries[kept.recordId]);
    assert.deepEqual(saved.donationImport, before.donationImport);
    assert.deepEqual(saved.pendingEntries, before.pendingEntries);
    assert.deepEqual(next.local[key], { database, updatedAt: saved.updatedAt });
    assert.equal((await next.mutate(old)).reason, "deleted");
});

test("a prepared 1.5.2 clear takes effect on return, with later sessions retained and old copies rejected", async () => {
    const h = openWorker();
    const old = snapshot({ activities: [chat(1), chat(2, "donation")] });
    await h.mutate(old);
    await h.mutate({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW - 1 });
    await h.mutate(provisionalSnapshot("unknown"));
    await h.mutate(snapshot({ id: "live:200" }));
    assert.equal((await h.send(request("prepareRollback"))).ok, true);
    const copy = plain(h.local[h.storage.key]);
    const fresh = snapshot({ sessionId: "fresh", enteredAt: NOW + 1, seconds: 35 });
    writeLegacy(h, { kind: "clearHistory", cutoffAt: NOW }, fresh);
    const next = h.restart();
    const saved = await next.read();
    assert.equal(saved.clearedAt, NOW);
    assert.equal(saved.pendingEntries, undefined);
    assert.equal(saved.deletedLiveSessions, undefined);
    assert.deepEqual(Object.keys(saved.entries), ["live:100"]);
    assert.equal(saved.entries["live:100"].watchedSeconds, 35);
    assert.equal((await next.mutate(old)).reason, "deleted");
    h.local[h.storage.key] = plain(copy);
    await assert.rejects(next.restart().read(), { code: "MIGRATION_BLOCKED" });
    assert.deepEqual(h.local[h.storage.key], copy);
});

test("a handoff refuses data above the older writer's 200-range limit and a conflicting local copy", async () => {
    const h = openWorker();
    await h.mutate(rollingSnapshot(200));
    await h.mutate(rollingSnapshot(300));
    const marker = plain(h.local);
    assert.equal((await h.send(request("prepareRollback"))).ok, false);
    assert.deepEqual(h.local, marker);
    assert.equal((await h.read()).entries["live:100"].sessionDetails[0].watchedRanges.length, 300);
    const other = openWorker();
    await other.mutate(snapshot());
    const separate = plain(writeLegacy(other, snapshot({ id: "live:200" })));
    assert.equal((await other.send(request("prepareRollback"))).ok, false);
    assert.deepEqual(other.local[other.storage.key], separate);
});

test("failed, cancelled and superseded preparations never leave a stale legacy snapshot", async () => {
    const h = openWorker();
    const { key } = h.storage;
    await h.mutate(snapshot());
    const marker = plain(h.local[key]);
    h.failWrite();
    assert.equal((await h.send(request("prepareRollback"))).ok, false);
    assert.deepEqual(h.local[key], marker);
    assert.equal((await h.send(request("prepareRollback"))).ok, true);
    assert.equal((await h.send(request("cancelRollback"))).ok, true);
    assert.deepEqual(h.local[key], marker);
    assert.equal((await h.send(request("prepareRollback"))).ok, true);
    await h.mutate({ kind: "clearHistory", cutoffAt: NOW });
    assert.equal(h.local[key].entries, undefined);
    assert.deepEqual((await h.restart().view()).entries, {});
});

test("the top history document negotiates page ranges once and an older worker receives the original cursor", async () => {
    for (const packed of [true, false]) {
        const h = openWorker();
        const probe = { ...h.query(), view: "capabilities" };
        const calls = [];
        h.context.location = { href: h.sender.url };
        h.context.top = h.context;
        h.context.chrome.runtime.sendMessage = (message, reply) => {
            calls.push(plain(message));
            if (!packed && message.view) return reply({ ok: false });
            return h.send(message).then((result) => reply(plain(result)));
        };
        const read = (since) => h.storage.read(h.context.chrome.storage.local, { since, view: "page" });
        await h.mutate(rollingSnapshot(200));
        const initial = await read(0);
        await h.mutate(rollingSnapshot(300));
        const change = await read(initial.updatedAt);
        assert.deepEqual(plain(change), await h.view(initial.updatedAt));
        assert.equal(change.entries["live:100"].sessionDetails[0].watchedRanges.length, 300);
        const query = (since) => (packed ? { ...h.query(since), view: "page" } : h.query(since));
        assert.deepEqual(calls, [probe, query(0), query(initial.updatedAt)]);
    }
});

test("a page switching from local data to DB notices keeps its revision without a redundant format request", async () => {
    const h = openWorker();
    h.context.top = h.context;
    h.context.location = { href: h.sender.url };
    delete h.context.indexedDB;
    const requests = [];
    h.context.chrome.runtime.sendMessage = (message, reply) => {
        requests.push(plain(message));
        reply({ ok: false, code: "MIGRATION_BLOCKED" });
    };
    const { database, key } = h.storage;
    const changes = { [key]: { newValue: { database, updatedAt: 9 } } };
    await assert.rejects(h.storage.read(h.context.chrome.storage.local, { since: 8, view: "page", changes }), {
        code: "MIGRATION_BLOCKED",
    });
    assert.deepEqual(requests, [h.query(8)]);
    assert.deepEqual(h.counts(), { reads: 0, writes: 0 });
});

test("capability negotiation cannot broaden an untrusted read or retry a storage error", async () => {
    const h = openWorker();
    const probe = { ...h.query(), view: "capabilities" };
    assert.deepEqual(plain(await h.send(probe)), { ok: true, pageRanges: true });
    for (const sender of [h.live, { ...h.sender, documentId: "" }, { ...h.sender, frameId: 1 }])
        assert.equal((await h.send(probe, sender)).ok, false);
    for (const extra of [{ since: 5 }, { channelId: "a".repeat(32) }, { scope: "page" }])
        assert.equal((await h.send({ ...probe, ...extra })).ok, false);
    assert.deepEqual(h.counts(), { reads: 0, writes: 0 });
    const calls = [];
    const read = () => h.storage.read(h.context.chrome.storage.local, { since: 1, view: "page" });
    let failure = { ok: false };
    h.context.chrome.runtime.sendMessage = (message, reply) => {
        calls.push(plain(message));
        return reply(message.view === "capabilities" ? { ok: true, pageRanges: true } : failure);
    };
    h.context.location = { href: h.live.url };
    h.context.top = h.context;
    await assert.rejects(read(), /read failed/);
    h.context.location.href = h.sender.url;
    await assert.rejects(read(), /read failed/);
    failure = { ok: false, code: "MIGRATION_BLOCKED" };
    await assert.rejects(read(), { code: "MIGRATION_BLOCKED" });
    const page = { ...h.query(1), view: "page" };
    assert.deepEqual(calls, [page, probe, page, page]);
    assert.deepEqual(h.counts(), { reads: 0, writes: 0 });
});
