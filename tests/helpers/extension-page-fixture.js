const { dataScripts } = require("./data-scripts.js");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { waitForCondition } = require("./wait-for-condition.js");
const { forwardSettingsStore } = require("./settings-store-emulation.js");

for (const file of dataScripts) require("../../" + file);
require("../../shared/watchHistoryStore.js");

const watchHistoryStore = globalThis.CheeseSpannerWatchHistoryStore;
const repoRoot = path.join(__dirname, "../..");

function readRepoFile(...parts) {
    return fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
}

function createStorageArea(initialData = {}) {
    const data = { ...initialData };

    return {
        data,
        get(keys, callback) {
            const result = {};
            if (Array.isArray(keys)) {
                for (const key of keys) {
                    if (Object.hasOwn(data, key)) result[key] = data[key];
                }
            } else if (typeof keys === "string") {
                if (Object.hasOwn(data, keys)) result[keys] = data[keys];
            } else if (keys && typeof keys === "object") {
                Object.assign(result, keys);
                for (const key of Object.keys(keys)) {
                    if (Object.hasOwn(data, key)) result[key] = data[key];
                }
            } else {
                Object.assign(result, data);
            }

            setTimeout(() => callback(result), 0);
        },
        set(values, callback) {
            Object.assign(data, values || {});
            setTimeout(() => callback?.(), 0);
        },
        remove(keys, callback) {
            for (const key of Array.isArray(keys) ? keys : [keys]) {
                delete data[key];
            }
            setTimeout(() => callback?.(), 0);
        },
    };
}

function createFakeChrome({ sync = {}, local = {}, permissionGranted = true } = {}) {
    const syncArea = createStorageArea(sync);
    const localArea = createStorageArea(local);
    const storageChangeListeners = [];
    const permissionRequests = [];
    const runtimeMessages = [];
    let fakeChrome = null;
    const runtime = {
        id: "cheese-spanner",
        sendMessage(message, callback) {
            runtimeMessages.push(message);
            if (forwardSettingsStore(fakeChrome, message, callback)) return;
            if (message?.type !== watchHistoryStore.MESSAGE_TYPE) {
                setTimeout(() => callback?.(), 0);
                return;
            }
            try {
                const current = localArea.data[watchHistoryStore.STORAGE_KEY];
                const outcome = watchHistoryStore.applyMutation(current, message.operation);
                if (outcome.changed) localArea.data[watchHistoryStore.STORAGE_KEY] = outcome.history;
                setTimeout(() => callback?.({ ok: true, result: outcome.result }), 0);
            } catch (error) {
                setTimeout(() => callback?.({ ok: false, error: error.message }), 0);
            }
        },
    };

    fakeChrome = {
        runtime,
        permissions: {
            request(spec, callback) {
                permissionRequests.push(spec);
                callback(permissionGranted);
            },
        },
        storage: {
            sync: syncArea,
            local: localArea,
            onChanged: {
                addListener(listener) {
                    storageChangeListeners.push(listener);
                },
                removeListener(listener) {
                    const index = storageChangeListeners.indexOf(listener);
                    if (index >= 0) storageChangeListeners.splice(index, 1);
                },
            },
        },
        testState: {
            sync: syncArea.data,
            local: localArea.data,
            storageChangeListeners,
            permissionRequests,
            runtimeMessages,
        },
    };
    return fakeChrome;
}

function createDom(htmlFile, urlPath, chrome) {
    const dom = new JSDOM(readRepoFile(htmlFile), {
        url: `chrome-extension://cheese-spanner/${urlPath}`,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });

    dom.window.chrome = chrome;
    dom.window.confirm = () => true;
    dom.window.fetch = async () => {
        throw new Error("Unexpected network request in page test");
    };

    return dom;
}

function evalRepoScript(dom, ...parts) {
    const file = parts.join("/");
    if (file === "history.js") {
        dom.window.eval(require("./history-scripts.js").historyPageSource());
        return;
    }
    if (file === "shared/data.js" && !dom.window.CheeseSpannerData) {
        for (const dependency of dataScripts) dom.window.eval(readRepoFile(dependency));
        return;
    }
    const source = readRepoFile(...parts);
    if (
        file !== "shared/legacyIdentifiers.js" &&
        source.includes("CheeseSpannerLegacyIdentifiers") &&
        !dom.window.CheeseSpannerLegacyIdentifiers
    )
        dom.window.eval(readRepoFile("shared/legacyIdentifiers.js"));
    dom.window.eval(source);
}

function evalFeatureModules(dom, folder) {
    const manifest = JSON.parse(readRepoFile("manifest.json"));
    if (folder === "categoryTools") evalRepoScript(dom, "shared", "categoryExclusions.js");
    for (const entry of manifest.content_scripts) {
        if (entry.world === "MAIN") continue;
        for (const file of entry.js) {
            if (file.startsWith(`features/${folder}/`)) evalRepoScript(dom, ...file.split("/"));
        }
    }
}

function dispatch(dom, element, type) {
    element.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
}

// JSDOM marks dispatchEvent() and click() as untrusted; its internal dispatch keeps the flag like a real user event.
function dispatchTrusted(target, event) {
    const impl = Object.getOwnPropertySymbols(event).find((symbol) => symbol.description === "impl");
    event[impl].isTrusted = true;
    target[impl]._dispatch(event[impl]);
    return event;
}

function queryOption(document, key) {
    return document.querySelector(`[data-option="${key}"]`);
}

function waitForAsyncCallbacks() {
    return new Promise((resolve) => setTimeout(resolve, 20));
}

// jsdom retains every observed node in its observer's _nodeList after disconnect. Keep the
// actual observation and disconnect behavior, but use a fresh native observer on reconnect.
function releaseDisconnectedTargets(window) {
    const NativeObserver = window.MutationObserver;
    window.MutationObserver = class {
        constructor(callback) {
            this.callback = callback;
        }
        observe(...args) {
            this.observer ||= new NativeObserver(this.callback);
            this.observer.observe(...args);
        }
        disconnect() {
            this.observer?.disconnect();
            this.observer = null;
        }
    };
}

async function countRetainedReferences(refs) {
    // A WeakRef keeps its target alive through the current job. Let queued DOM callbacks finish
    // before collecting the local test isolate, without requiring --expose-gc or an external port.
    const { Session } = require("node:inspector/promises");
    const session = new Session();
    session.connect();
    try {
        for (let i = 0; i < 2; i++) {
            await new Promise((resolve) => setImmediate(resolve));
            await session.post("HeapProfiler.collectGarbage");
        }
    } finally {
        session.disconnect();
    }
    return refs.filter((ref) => ref.deref() !== undefined).length;
}

module.exports = {
    readRepoFile,
    createFakeChrome,
    createDom,
    evalRepoScript,
    evalFeatureModules,
    dispatch,
    dispatchTrusted,
    queryOption,
    waitForAsyncCallbacks,
    releaseDisconnectedTargets,
    countRetainedReferences,
    waitForCondition,
};
