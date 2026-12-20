require("../shared/legacyIdentifiers.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.join(__dirname, "..");

const runtimeFiles = [
    "manifest.json",
    "background.js",
    "content.js",
    "history.js",
    "historyBackup.js",
    "options.js",
    "optionsRecordingDirectory.js",
    "optionsLiveStart.js",
    "optionsSettingsBackup.js",
    "optionsUpdateGuide.js",
];
const runtimeDirs = ["shared", "features", "history", "vendor"];
const followingPreviewFiles = ["features/followingPreviewTooltip.js"];
const forbiddenPatterns = [
    {
        label: ["PLAYER", "VENDOR", "FALLBACK", "URL"].join("_"),
        pattern: new RegExp(["PLAYER", "VENDOR", "FALLBACK", "URL"].join("_")),
    },
    {
        label: ["import", "Player", "Vendor", "Runtime"].join(""),
        pattern: new RegExp(["import", "Player", "Vendor", "Runtime"].join("")),
    },
    {
        label: "dynamic import",
        pattern: /\bimport\s*\(/,
    },
    {
        label: `src${"doc"}`,
        pattern: new RegExp(`\\bsrc${"doc"}\\b`),
    },
    {
        label: "eval(",
        pattern: /\beval\s*\(/,
    },
    {
        label: "javascript URL",
        pattern: /javascript\s*:/i,
    },
    {
        label: ["new", "Function"].join(" "),
        pattern: new RegExp(`\\bnew\\s+${"Function"}\\b`),
    },
    {
        label: "worker constructor",
        pattern: /\bnew\s+(?:Worker|SharedWorker)\s*\(/,
    },
    {
        label: "WebAssembly runtime",
        pattern: /\bWebAssembly\s*\./,
    },
];
const followingPreviewForbiddenPatterns = [
    {
        label: "window.open",
        pattern: /window\.open/,
    },
    {
        label: "chrome.tabs.create",
        pattern: /chrome\.tabs\.create/,
    },
    {
        label: "chrome.windows.create",
        pattern: /chrome\.windows\.create/,
    },
    {
        label: "blank target fallback",
        pattern: /target\s*=\s*["']_blank["']/,
    },
    {
        label: "iframe fallback",
        pattern: /createElement\(["']iframe["']\)|bcfp-player-frame|srcdoc/i,
    },
    {
        label: "player vendor import",
        pattern: /player-vendor|\bimport\s*\(/i,
    },
    {
        label: "eval(",
        pattern: /\beval\s*\(/,
    },
    {
        label: ["new", "Function"].join(" "),
        pattern: new RegExp(`\\bnew\\s+${"Function"}\\b`),
    },
];
const mainWorldForbiddenPatterns = [
    {
        label: "extension storage",
        pattern: /\bchrome(?:\?\.|\.)storage\b/,
    },
    {
        label: "extension messaging",
        pattern: /\bchrome(?:\?\.|\.)runtime(?:\?\.|\.)(?:sendMessage|connect|connectNative)\s*\(/,
    },
    {
        label: "privileged extension API",
        pattern:
            /\bchrome(?:\?\.|\.)(?:downloads|tabs|windows|permissions|scripting|cookies|management|webRequest|declarativeNetRequest)\b/,
    },
    {
        label: "fetch",
        pattern: /\bfetch\s*\(/,
    },
    {
        label: "XMLHttpRequest",
        pattern: /\bXMLHttpRequest\b/,
    },
    {
        label: "WebSocket",
        pattern: /\bWebSocket\b/,
    },
    {
        label: "EventSource",
        pattern: /\bEventSource\b/,
    },
    {
        label: "sendBeacon",
        pattern: /\bsendBeacon\s*\(/,
    },
];

function readRepoFile(...parts) {
    return fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
}

function collectJsFiles(dir) {
    const absoluteDir = path.join(repoRoot, dir);
    const files = [];

    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
        const relativePath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...collectJsFiles(relativePath));
        } else if (entry.isFile() && entry.name.endsWith(".js")) {
            files.push(relativePath);
        }
    }

    return files;
}

function isLocalPackagePath(value) {
    return Boolean(value) && !/^(?:[a-z][a-z\d+.-]*:|\/\/|\/)/i.test(value) && !value.includes("..");
}

function assertBundledFile(relativePath, context, violations) {
    if (!isLocalPackagePath(relativePath)) {
        violations.push(`${context}: non-local path ${relativePath}`);
        return;
    }
    if (!fs.existsSync(path.join(repoRoot, relativePath))) {
        violations.push(`${context}: missing ${relativePath}`);
    }
}

test("release packaging excludes local diagnostic logs at every depth", async () => {
    const { default: config } = await import("../web-ext-config.mjs");
    const { cmd } = await import("web-ext");
    const files = ["debug.log", "features/debug.log", "manifest.json", "THIRD_PARTY_NOTICES.md"];
    const included = await cmd.build(
        { ...config, sourceDir: repoRoot, artifactsDir: tmpdir() },
        { packageCreator: ({ fileFilter }) => files.filter((file) => fileFilter.wantFile(file)) }
    );
    assert.deepEqual(included, ["manifest.json", "THIRD_PARTY_NOTICES.md"]);
});

test("the actual web-ext ZIP matches the working tree, including dynamic entry points and notices", async (t) => {
    const { verifyArchive } = require("./helpers/package-archive.js");
    const { default: config } = await import("../web-ext-config.mjs");
    const { cmd } = await import("web-ext");
    const artifactsDir = fs.mkdtempSync(path.join(tmpdir(), "cheese-spanner-package-"));
    const filename = "verify.zip";
    const artifact = path.join(artifactsDir, filename);
    t.after(() => {
        fs.rmSync(artifact, { force: true });
        fs.rmdirSync(artifactsDir);
    });
    const { extensionPath } = await cmd.build(
        { ...config, sourceDir: repoRoot, artifactsDir, filename },
        { showReadyMessage: false }
    );
    assert.equal(extensionPath, artifact);
    const bytes = fs.readFileSync(artifact);
    await verifyArchive(bytes);

    // Simulate packaging regressions in memory without changing the working tree or release file.
    const JSZip = require("node:module").createRequire(require.resolve("web-ext"))("jszip");
    // The first entry is stale, the second matches the tree. A name-indexed reader sees only the second.
    const duplicate = new JSZip();
    duplicate.file("old-copy.js", "stale");
    await duplicate.loadAsync(bytes);
    const repeated = await duplicate.generateAsync({
        type: "nodebuffer",
        encodeFileName: (name) => Buffer.from(name === "old-copy.js" ? "history/listView.js" : name),
    });
    const collapsed = await JSZip.loadAsync(repeated);
    assert.equal(await collapsed.file("history/listView.js").async("string"), readRepoFile("history", "listView.js"));
    await assert.rejects(verifyArchive(repeated), /duplicate history\/listView\.js/);

    const zip = await JSZip.loadAsync(bytes);
    zip.remove("features/followingFolders/pickerView.js");
    zip.remove("shared/data/watchHistoryReader.js");
    zip.remove("history/listView.js");
    zip.remove("shared/legacyIdentifiers.js");
    zip.file("features/categoryTools/filterSession.js", "stale");
    zip.file("output/private.log", "fixture");
    await assert.rejects(verifyArchive(await zip.generateAsync({ type: "nodebuffer" })), (error) => {
        for (const message of [
            "missing features/followingFolders/pickerView.js",
            "missing shared/data/watchHistoryReader.js",
            "missing history/listView.js",
            "missing shared/legacyIdentifiers.js",
            "changed features/categoryTools/filterSession.js",
            "unexpected output/private.log",
        ])
            assert.ok(error.message.includes(message), error.message);
        return true;
    });
});

test("runtime files must not contain remote-hosted executable code patterns", () => {
    const files = [...runtimeFiles, ...runtimeDirs.flatMap(collectJsFiles)];
    const violations = [];

    for (const file of files) {
        const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
        for (const { label, pattern } of forbiddenPatterns) {
            if (pattern.test(source)) violations.push(`${file}: ${label}`);
        }
    }

    assert.deepEqual(
        violations,
        [],
        `runtime files must not contain remote-hosted executable code patterns:\n${violations.join("\n")}`
    );
});

test("manifest, extension pages, and background imports resolve to bundled local files", () => {
    const violations = [];
    const manifest = JSON.parse(readRepoFile("manifest.json"));
    const manifestFiles = [
        manifest.background?.service_worker,
        manifest.action?.default_popup,
        manifest.options_page,
        ...Object.values(manifest.icons || {}),
        ...Object.values(manifest.action?.default_icon || {}),
        ...(manifest.content_scripts || []).flatMap((entry) => [...(entry.js || []), ...(entry.css || [])]),
        ...(manifest.web_accessible_resources || []).flatMap((entry) => entry.resources || []),
    ].filter(Boolean);

    for (const relativePath of manifestFiles) {
        assertBundledFile(relativePath, "manifest.json", violations);
    }

    for (const file of fs.readdirSync(repoRoot).filter((name) => name.endsWith(".html"))) {
        const source = readRepoFile(file);
        for (const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
            const src = match[1].match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] || "";
            if (src) assertBundledFile(src, file, violations);
            else if (match[2].trim()) violations.push(`${file}: inline script`);
        }
    }

    const backgroundSource = readRepoFile("background.js");
    for (const call of backgroundSource.matchAll(/\bimportScripts\s*\(([^)]*)\)/g)) {
        const targets = Array.from(call[1].matchAll(/["']([^"']+)["']/g), (match) => match[1]);
        if (!targets.length) violations.push("background.js: dynamic importScripts target");
        for (const target of targets) assertBundledFile(target, "background.js importScripts", violations);
    }

    assert.deepEqual(
        violations,
        [],
        `runtime package references must stay local and present:\n${violations.join("\n")}`
    );
});

test("MAIN-world scripts stay behind the unprivileged DOM bridge boundary", () => {
    const manifest = JSON.parse(readRepoFile("manifest.json"));
    const mainWorldScripts = (manifest.content_scripts || [])
        .filter((entry) => entry.world === "MAIN")
        .flatMap((entry) => entry.js || []);
    require("../shared/adVideoRegistration.js");
    const adScript = globalThis.CheeseSpannerAdVideoRegistration.CONTENT_SCRIPT;
    assert.equal(adScript.world, "MAIN");
    mainWorldScripts.push(...adScript.js);
    const violations = [];

    assert.ok(mainWorldScripts.length > 0, "manifest must declare the MAIN-world bridge scripts");
    // The shared theme reads the extension font URL; it belongs to the isolated world only.
    assert.equal(mainWorldScripts.includes("shared/uiTheme.js"), false);
    assert.ok(
        (manifest.content_scripts || []).some(
            (entry) => entry.world !== "MAIN" && entry.js?.includes("shared/uiTheme.js")
        ),
        "the shared theme module must be packaged as an isolated content script"
    );

    for (const file of mainWorldScripts) {
        const source = readRepoFile(file);
        for (const { label, pattern } of mainWorldForbiddenPatterns) {
            if (pattern.test(source)) violations.push(`${file}: ${label}`);
        }
    }

    assert.deepEqual(
        violations,
        [],
        `MAIN-world scripts must not gain privileged or direct network operations:\n${violations.join("\n")}`
    );
});

test("following preview must not fall back to popup, window, iframe, or remote JS execution", () => {
    const violations = [];

    for (const file of followingPreviewFiles) {
        const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
        // The requested channel-home anchor is navigation, not a playback fallback.
        // Exempt only its target assignment; every other forbidden pattern stays guarded.
        const channelLink = source.match(/ {4}function createChannelLink\(meta\) \{[\s\S]*?\n {4}\}/)?.[0] || "";
        if (file.endsWith("followingPreviewTooltip.js")) assert.match(channelLink, /link\.target = "_blank";/);
        const checkedSource = channelLink
            ? source.replace(channelLink, channelLink.replace('link.target = "_blank";', ""))
            : source;
        for (const { label, pattern } of followingPreviewForbiddenPatterns) {
            if (pattern.test(checkedSource)) violations.push(`${file}: ${label}`);
        }
    }

    assert.deepEqual(
        violations,
        [],
        `following preview must not contain forbidden fallback patterns:\n${violations.join("\n")}`
    );
});

test("watch history writes stay behind the background single-writer boundary", () => {
    const backgroundSource = readRepoFile("background.js");
    const historySource = require("./helpers/history-scripts.js").historyPageSource();
    const liveWatchHistorySource = readRepoFile("features", "liveWatchHistory.js");

    assert.doesNotMatch(historySource, /\bstorage(?:Set|Remove)\b|chrome\.storage\.local\.(?:set|remove)\s*\(/);
    assert.doesNotMatch(
        readRepoFile("historyBackup.js"),
        /\bstorage(?:Set|Remove)\b|chrome\.storage\.local\.(?:set|remove)\s*\(/
    );
    assert.doesNotMatch(
        liveWatchHistorySource,
        /\bstorage(?:Get|Set|Remove)\b|chrome\.storage\.local\.(?:get|set|remove)\s*\(/
    );
    assert.match(backgroundSource, /enqueueWatchHistoryMutation/);
    assert.match(backgroundSource, /shared\/watchHistoryStore\.js/);
    assert.match(backgroundSource, /shared\/watchHistoryDatabase\.js/);
    const pages = fs.readdirSync(repoRoot).filter((name) => name.endsWith(".html"));
    for (const file of [...runtimeFiles, ...pages, ...["features", "shared", "history"].flatMap(collectJsFiles)]) {
        if (file === "background.js" || file === path.join("shared", "watchHistoryDatabase.js")) continue;
        assert.doesNotMatch(readRepoFile(file), /watchHistoryDatabase\.js|CheeseSpannerWatchHistoryDatabase/, file);
    }
    for (const source of [historySource, readRepoFile("historyBackup.js"), liveWatchHistorySource])
        assert.doesNotMatch(source, /\bindexedDB\b/);
});

test("auto quality must not scan every DOM element", () => {
    assert.doesNotMatch(readRepoFile("features/autoQualityPage.js"), /querySelectorAll\(["']\*["']\)/);
});

test("audio compressor third-party notices stay present", () => {
    const notices = readRepoFile("THIRD_PARTY_NOTICES.md");
    const volumeTooltipSource = readRepoFile("features", "volumeTooltip.js");

    assert.match(notices, /jebibot/);
    assert.match(notices, /MIT License/);
    assert.match(volumeTooltipSource, /cheese-knife/);
    assert.match(volumeTooltipSource, /jebibot/);
});

test("retired VOD chat recovery is absent from runtime and manifest", () => {
    assert.equal(fs.existsSync(path.join(repoRoot, "features/vodReplayChatFix.js")), false);
    for (const file of [...runtimeFiles, ...runtimeDirs.flatMap(collectJsFiles)]) {
        const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
        assert.doesNotMatch(source, /vodReplayChatFix|betterchzzk:vod-chat-(?:resume|reload)/, file);
    }
});

test("extension scripts stay in the top frame so native chat frames run without extension features", () => {
    const manifest = JSON.parse(readRepoFile("manifest.json"));
    for (const entry of manifest.content_scripts) {
        assert.equal(entry.all_frames, undefined, "content scripts must not run inside chat multiview frames");
        assert.equal(entry.match_about_blank, undefined);
        assert.equal(entry.match_origin_as_fallback, undefined);
    }
    require("../shared/adVideoRegistration.js");
    assert.equal(globalThis.CheeseSpannerAdVideoRegistration.CONTENT_SCRIPT.allFrames, false);
    assert.match(readRepoFile("features", "chatMultiview.js"), /if \(window\.top !== window\) return;/);
});

test("chat multiview embeds only the native chat popup route and never falls back to other surfaces", () => {
    const source = readRepoFile("features", "chatMultiview.js");
    const violations = [];
    for (const { label, pattern } of followingPreviewForbiddenPatterns.filter(
        ({ label }) => label !== "iframe fallback"
    )) {
        if (pattern.test(source)) violations.push(label);
    }
    for (const [label, pattern] of [
        ["srcdoc", /srcdoc/i],
        ["WebSocket", /\bWebSocket\b/],
        ["direct storage write", /chrome\.storage\.(?:sync|local)\.(?:set|remove)\s*\(/],
    ]) {
        if (pattern.test(source)) violations.push(label);
    }
    assert.deepEqual(violations, []);
    require("../shared/chatMultiview.js");
    const model = globalThis.CheeseSpannerChatMultiview;
    const id = "a".repeat(32);
    assert.equal(model.frameUrl(id), `https://chzzk.naver.com/live/${id}/chat`);
    for (const invalid of ["A".repeat(32), "a".repeat(31), `${id}/../x`, "", null, `https://evil.example/${id}`])
        assert.equal(model.frameUrl(invalid), "", String(invalid));
});

test("native ad media selector copies stay identical across worlds", () => {
    // content.js (isolated) and autoQualityPage.js (MAIN) each keep one literal; 2026-11-05 public bundle wrappers.
    const readSource = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");
    const extract = (file) => readSource(file).match(/const NATIVE_AD_MEDIA_SELECTOR =\s*(['"`])(.+?)\1;/s)?.[2];
    const isolated = extract("content.js");
    const main = extract(path.join("features", "autoQualityPage.js"));
    assert.ok(isolated, "content.js defines the shared ad media selector");
    assert.ok(main, "autoQualityPage.js defines its MAIN world copy");
    assert.equal(main, isolated);
    // The volume provider is loaded on its own in both worlds and keeps the same literal.
    for (const file of [path.join("shared", "volumeControls.js"), path.join("shared", "volumeControlsPage.js")])
        assert.equal(extract(file), isolated, `${file} keeps the same ad media selector`);
    for (const selector of [
        '[data-role="imaAdContainerEl"]',
        '[data-role="gvAdContainerEl"]',
        "#preAdPlayerWrapper",
        "#midAdPlayerWrapper",
    ])
        assert.ok(isolated.includes(selector), selector);
    for (const file of [path.join("features", "streamInfo.js"), path.join("features", "skipControl.js")])
        assert.equal(readSource(file).includes("#midAdPlayerWrapper"), false, `${file} uses the shared selector`);
});
