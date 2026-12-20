const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { root, NOW, plain } = require("./watch-history-backup-fixture.js");

function harness({
    workerFile = "background.js",
    readScript = (file) => fs.readFileSync(path.join(root, file), "utf8"),
    manifest = { version: "1.4.0" },
    quota,
    bytesInUse = false,
    local = {},
    indexedDB,
} = {}) {
    // Chrome counts each item as its key plus the JSON value.
    const itemBytes = (name) => Buffer.byteLength(name) + Buffer.byteLength(JSON.stringify(local[name]));
    const listeners = [];
    const startupListeners = [];
    let writes = 0;
    let reads = 0;
    let failRead = false;
    let failWrite = false;
    let now = NOW;
    class ClockDate extends Date {
        static now() {
            return now;
        }
    }
    const runtime = {
        id: "extension-id",
        lastError: null,
        getURL: (file) => `chrome-extension://extension-id/${file}`,
        getManifest: () => plain(manifest),
        onInstalled: { addListener() {} },
        onStartup: {
            addListener(fn) {
                startupListeners.push(fn);
            },
        },
        onMessage: {
            addListener(fn) {
                listeners.push(fn);
            },
        },
    };
    const chrome = {
        runtime,
        storage: {
            local: {
                ...(quota ? { QUOTA_BYTES: quota } : {}),
                ...(bytesInUse
                    ? {
                          getBytesInUse(keys, callback) {
                              queueMicrotask(() =>
                                  callback(
                                      (keys === null ? Object.keys(local) : [].concat(keys))
                                          .filter((name) => Object.hasOwn(local, name))
                                          .reduce((sum, name) => sum + itemBytes(name), 0)
                                  )
                              );
                          },
                      }
                    : {}),
                get(key, callback) {
                    reads++;
                    queueMicrotask(() => {
                        if (failRead) {
                            failRead = false;
                            runtime.lastError = { message: "read failed" };
                            callback({});
                            runtime.lastError = null;
                        } else if (key === null) callback(plain(local));
                        else {
                            const data = {};
                            for (const name of [key].flat())
                                if (Object.hasOwn(local, name)) data[name] = plain(local[name]);
                            callback(data);
                        }
                    });
                },
                set(values, callback) {
                    queueMicrotask(() => {
                        if (failWrite) {
                            failWrite = false;
                            runtime.lastError = { message: "write failed" };
                            callback();
                            runtime.lastError = null;
                        } else {
                            writes++;
                            Object.assign(local, plain(values));
                            callback();
                        }
                    });
                },
            },
            sync: {
                get(_key, callback) {
                    callback({});
                },
                set(_value, callback) {
                    callback();
                },
            },
            onChanged: { addListener() {} },
        },
    };
    const context = vm.createContext({
        chrome,
        URL,
        console,
        setTimeout,
        clearTimeout,
        TextEncoder,
        crypto: webcrypto,
        indexedDB,
        Date: ClockDate,
    });
    const run = (file) => vm.runInContext(readScript(file), context, { filename: file });
    context.importScripts = (...files) => files.forEach(run);
    run(workerFile);
    const sender = {
        id: runtime.id,
        url: runtime.getURL("history.html"),
        documentId: "history-document-a",
        tab: { id: 7 },
        frameId: 0,
    };
    const send = (message, origin = sender) =>
        new Promise((resolve) => {
            let async = false;
            for (const fn of listeners) if (fn(message, origin, resolve) === true) async = true;
            if (!async) queueMicrotask(() => resolve(undefined));
        });
    return {
        local,
        context,
        sender,
        send,
        itemBytes,
        startupListeners,
        counts: () => ({ writes, reads }),
        setNow(value) {
            now = value;
        },
        failRead() {
            failRead = true;
        },
        failWrite() {
            failWrite = true;
        },
    };
}
function request(action, extra = {}) {
    return { type: "cheese-spanner:watch-history-backup", version: 1, action, ...extra };
}
function mutation(operation) {
    return { type: "cheese-spanner:watch-history-mutation", version: 1, operation };
}

module.exports = { harness, request, mutation };
