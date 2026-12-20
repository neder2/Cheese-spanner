const assert = require("node:assert/strict");
const fakeIDB = require("fake-indexeddb");
const { harness } = require("./watch-history-background.js");
const { NOW, snapshot, plain } = require("./watch-history-backup-fixture.js");

function openWorker({ indexedDB = new fakeIDB.IDBFactory(), local = {} } = {}) {
    const h = harness({ indexedDB, local });
    const { watchHistoryStorage: storage } = h.context.CheeseSpanner.utils;
    const live = { id: h.sender.id, frameId: 0, tab: { id: 2 }, url: "https://chzzk.naver.com/live/channel-a" };
    const query = (since = 0) => ({ type: storage.readType, version: 1, since });
    return {
        ...h,
        indexedDB,
        storage,
        live,
        query,
        restart: () => openWorker({ indexedDB, local }),
        read: h.context.readWatchHistory,
        mutate: h.context.enqueueWatchHistoryMutation,
        view: async (since, sender) => {
            const response = await h.send(query(since), sender);
            assert.equal(response.ok, true);
            return plain(response.history);
        },
    };
}

// One-second samples separated by real one-millisecond gaps, all on the same KST date.
function rollingSnapshot(count, id = "live:100", windowSize = 200) {
    const enteredAt = NOW - 9_000_000;
    const op = snapshot({ id, sessionId: "tab-" + id, enteredAt, seconds: count });
    op.entry.lastWatchedAt = op.session.leftAt = enteredAt + count * 1001;
    const length = Math.min(windowSize, count);
    op.session.watchedRanges = Array.from({ length }, (_, i) => {
        const endAt = enteredAt + (i + 1 + count - length) * 1001;
        return { startAt: endAt - 1000, endAt };
    });
    return op;
}

function trackDatabase(t) {
    const calls = [];
    for (const method of ["get", "getAll", "put", "add", "delete", "clear"]) {
        const original = fakeIDB.IDBObjectStore.prototype[method];
        t.mock.method(fakeIDB.IDBObjectStore.prototype, method, function (...args) {
            const key = method === "put" || method === "add" ? args[0]?.entry?.id || args[1] : args[0];
            calls.push([this.name, method, key]);
            return original.apply(this, args);
        });
    }
    const openCursor = fakeIDB.IDBIndex.prototype.openCursor;
    t.mock.method(fakeIDB.IDBIndex.prototype, "openCursor", function (...args) {
        calls.push([this.name, "openCursor"]);
        return openCursor.apply(this, args);
    });
    return calls;
}

module.exports = { openWorker, rollingSnapshot, trackDatabase };
