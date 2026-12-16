const assert = require("node:assert/strict");
const test = require("node:test");
const { NOW, DAY, load, snapshot, chat, createFile, plain } = require("./helpers/watch-history-backup-fixture.js");

const { harness, request, mutation } = require("./helpers/watch-history-background.js");

function file() {
    const { store, backup } = load();
    return createFile(backup, store.applyMutation({}, snapshot({ activities: [chat(1)] }), NOW).history);
}
const key = "betterChzzkLiveWatchHistory";

test("only the exact history document can export, preview and import; a different extension origin is not trusted", async () => {
    const h = harness();
    for (const sender of [
        { ...h.sender, id: "other" },
        { ...h.sender, url: "chrome-extension://other/history.html" },
        { ...h.sender, url: "https://example.test/history.html" },
        { ...h.sender, url: "chrome-extension://extension-id/options.html" },
        { ...h.sender, documentId: undefined },
        { ...h.sender, frameId: 1 },
    ])
        for (const action of ["export", "preview", "import"]) {
            const response = await h.send(request(action, action === "export" ? {} : { backup: file() }), sender);
            assert.equal(response.ok, false);
            assert.equal(response.error.code, "UNTRUSTED_SENDER");
        }
    assert.deepEqual(h.counts(), { writes: 0, reads: 0 });
    assert.equal((await h.send(request("export"))).result.backup.records.length, 0);
});

test("preview is read-only and applying once performs exactly one write; a lost-response retry remains idempotent", async () => {
    const h = harness();
    const backup = file();
    const preview = await h.send(request("preview", { backup }));
    assert.equal(preview.result.summary.added, 1);
    assert.equal(h.counts().writes, 0);
    const applied = await h.send(request("import", { backup, confirmationToken: preview.result.confirmationToken }));
    assert.equal(applied.result.status, "applied");
    assert.equal(h.counts().writes, 1);
    const repeat = await h.send(request("import", { backup, confirmationToken: preview.result.confirmationToken }));
    assert.equal(repeat.result.status, "reconfirm");
    assert.equal(
        (await h.send(request("import", { backup, confirmationToken: repeat.result.confirmationToken }))).result.status,
        "unchanged"
    );
    assert.equal(h.counts().writes, 1);
});

test("tokens bind the exact file and document, expire, and are bounded", async () => {
    const h = harness();
    const backup = file();
    let preview = await h.send(request("preview", { backup }));
    const otherFile = plain(backup);
    otherFile.records[0].title = "다른 파일";
    assert.equal(
        (await h.send(request("import", { backup: otherFile, confirmationToken: preview.result.confirmationToken })))
            .result.status,
        "reconfirm"
    );
    preview = await h.send(request("preview", { backup }));
    assert.equal(
        (
            await h.send(request("import", { backup, confirmationToken: preview.result.confirmationToken }), {
                ...h.sender,
                documentId: "other-document",
            })
        ).result.status,
        "reconfirm"
    );
    preview = await h.send(request("preview", { backup }));
    h.setNow(NOW + 300001);
    assert.equal(
        (await h.send(request("import", { backup, confirmationToken: preview.result.confirmationToken }))).result
            .status,
        "reconfirm"
    );
    const first = await h.send(request("preview", { backup }));
    for (let n = 0; n < 8; n++) await h.send(request("preview", { backup }));
    assert.equal(
        (await h.send(request("import", { backup, confirmationToken: first.result.confirmationToken }))).result.status,
        "reconfirm"
    );
    assert.equal(h.counts().writes, 0);
});

test("a deletion after preview requires a new confirmation while ordinary growth preserves the latest snapshot", async () => {
    const h = harness();
    const backup = file();
    const { store } = load();
    h.local[key] = plain(store.applyMutation({}, snapshot(), NOW).history);
    const preview = await h.send(request("preview", { backup }));
    const deletion = await h.send(mutation({ kind: "deleteEntries", entryIds: ["live:100"], cutoffAt: NOW }));
    assert.equal(deletion.ok, true, JSON.stringify(deletion));
    assert.equal(h.local[key].entries["live:100"], undefined);
    const reconfirm = await h.send(request("import", { backup, confirmationToken: preview.result.confirmationToken }));
    assert.equal(reconfirm.result.status, "reconfirm");
    assert.equal(reconfirm.result.summary.restored, 1);
    assert.equal(h.local[key].entries["live:100"], undefined);
    const h2 = harness();
    h2.local[key] = plain(store.applyMutation({}, snapshot(), NOW).history);
    const preview2 = await h2.send(request("preview", { backup }));
    await h2.send(mutation(snapshot({ seconds: 90 })), {
        id: "extension-id",
        url: "https://chzzk.naver.com/live/channel-a",
        tab: { id: 1 },
        frameId: 0,
    });
    const applied = await h2.send(request("import", { backup, confirmationToken: preview2.result.confirmationToken }));
    assert.equal(applied.result.status, "applied");
    assert.equal(h2.local[key].entries["live:100"].watchedSeconds, 90);
});

test("read and write failures are distinct, never partially apply, and leave the shared queue usable", async () => {
    const h = harness();
    const backup = file();
    h.failRead();
    assert.equal((await h.send(request("export"))).error.code, "STORAGE_READ_FAILED");
    const preview = await h.send(request("preview", { backup }));
    h.failWrite();
    assert.equal(
        (await h.send(request("import", { backup, confirmationToken: preview.result.confirmationToken }))).error.code,
        "STORAGE_WRITE_FAILED"
    );
    assert.equal(h.local[key], undefined);
    const next = await h.send(request("preview", { backup }));
    assert.equal(
        (await h.send(request("import", { backup, confirmationToken: next.result.confirmationToken }))).result.status,
        "applied"
    );
    assert.equal(h.local[key].entries["live:100"].activityDaily[DAY].chatCount, 1);
});

test("backup apply shares the donation writer queue and an export after both sees the complete latest history", async () => {
    const h = harness();
    const backup = file();
    const preview = await h.send(request("preview", { backup }));
    const donation = h.context.enqueueWatchHistoryMutation({
        kind: "replaceDonationMonths",
        snapshot: {
            owner: "viewer",
            startedAt: NOW - 1000,
            startMonth: "2026-09",
            endMonth: "2026-09",
            months: {
                "2026-09": [
                    { at: NOW - 10000, channelId: "channel-a", channelName: "채널", amount: 1000, text: "보존할 후원" },
                ],
            },
        },
    });
    const [donationResult, imported, exported] = await Promise.all([
        donation,
        h.send(request("import", { backup, confirmationToken: preview.result.confirmationToken })),
        h.send(request("export")),
    ]);
    assert.equal(donationResult.status, "applied");
    assert.equal(imported.result.status, "applied");
    assert.equal(exported.result.backup.records.length, 1);
    assert.equal(h.local[key].donationImport.months["2026-09"][0].text, "보존할 후원");
    assert.equal(h.counts().writes, 2);
    assert.doesNotMatch(JSON.stringify(exported.result.backup), /보존할 후원|donationImport/);
});

test("the merged history must fit beside the other local values with headroom; otherwise nothing is written", async () => {
    for (const bytesInUse of [true, false]) {
        const probe = harness();
        const backup = file();
        const headroom = probe.context.CheeseSpannerWatchHistoryBackupController.STORAGE_HEADROOM_BYTES;
        const probed = await probe.send(request("preview", { backup }));
        await probe.send(request("import", { backup, confirmationToken: probed.result.confirmationToken }));
        const historyBytes = probe.itemBytes(key);
        const h = harness({ quota: headroom + historyBytes + 500, bytesInUse });
        const preview = await h.send(request("preview", { backup }));
        assert.equal(preview.ok, true, `history alone fits (getBytesInUse: ${bytesInUse})`);
        h.local.otherFeature = "x".repeat(2000);
        const rejected = await h.send(
            request("import", { backup, confirmationToken: preview.result.confirmationToken })
        );
        assert.equal(rejected.ok, false);
        assert.equal(rejected.error.code, "LIMIT_EXCEEDED");
        assert.equal((await h.send(request("preview", { backup }))).error.code, "LIMIT_EXCEEDED");
        assert.equal(h.counts().writes, 0);
        assert.equal(h.local[key], undefined);
        h.local.otherFeature = "x".repeat(100);
        const next = await h.send(request("preview", { backup }));
        const applied = await h.send(request("import", { backup, confirmationToken: next.result.confirmationToken }));
        assert.equal(applied.result.status, "applied");
        assert.equal(h.counts().writes, 1);
        assert.ok(h.itemBytes(key) + h.itemBytes("otherFeature") + headroom <= headroom + historyBytes + 500);
    }
});

test("backup reads the latest sessions and only charges for the combined history after successful import", async () => {
    const probe = harness();
    const { recentKey } = probe.context.CheeseSpanner.utils.watchHistoryStorage;
    const store = probe.context.CheeseSpannerWatchHistoryStore;
    const entries = {};
    for (let i = 0; i < 128; i++) {
        const operation = snapshot({ id: `live:${1000 + i}`, sessionId: `s-${i}` });
        Object.assign(entries, store.applyMutation({}, operation, NOW).history.entries);
    }
    probe.local[key] = plain(store.normalizeStoredHistory({ entries, updatedAt: NOW }));
    await probe.context.enqueueWatchHistoryMutation(
        snapshot({ id: "live:1000", sessionId: "s-0", seconds: 90, activities: [chat(5)] })
    );
    assert.equal(probe.local[key].entries["live:1000"].watchedSeconds, 60);
    assert.equal(probe.local[recentKey].entries["live:1000"].watchedSeconds, 90);
    const exported = (await probe.send(request("export"))).result.backup.records;
    assert.equal(exported.length, 128);
    const latest = exported.find((record) => record.id === "live:1000");
    assert.equal(latest.watch.watchedSeconds, 90);
    assert.equal(latest.chat.messages.length, 1);
    const saved = plain(probe.local);
    const backup = file();
    const preview = await probe.send(request("preview", { backup }));
    const apply = (h, token) => h.send(request("import", { backup, confirmationToken: token }));
    assert.equal((await apply(probe, preview.result.confirmationToken)).result.status, "applied");
    const headroom = probe.context.CheeseSpannerWatchHistoryBackupController.STORAGE_HEADROOM_BYTES;
    const quota = headroom + probe.itemBytes(key) + probe.itemBytes(recentKey) + 10;
    for (const bytesInUse of [true, false]) {
        const h = harness({ quota, bytesInUse });
        Object.assign(h.local, plain(saved));
        const first = await h.send(request("preview", { backup }));
        assert.equal(first.ok, true);
        h.failWrite();
        assert.equal((await apply(h, first.result.confirmationToken)).error.code, "STORAGE_WRITE_FAILED");
        assert.deepEqual(h.local, saved);
        const next = await h.send(request("preview", { backup }));
        assert.equal((await apply(h, next.result.confirmationToken)).result.status, "applied");
        assert.equal(h.local[recentKey], null);
        assert.equal(h.local[key].entries["live:1000"].watchedSeconds, 90);
        assert.equal(h.local[key].entries["live:100"].watchedSeconds, 60);
        assert.equal(h.counts().writes, 1);
    }
});
