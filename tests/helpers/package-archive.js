const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { JSDOM } = require("jsdom");
// Use the ZIP implementation shipped with the repository's web-ext, without a runtime dependency.
const webExtRequire = createRequire(require.resolve("web-ext"));
const JSZip = webExtRequire("jszip");
const { fromBufferPromise } = createRequire(webExtRequire.resolve("addons-linter"))("yauzl");

const root = path.join(__dirname, "../..");
const source = (file) => fs.readFileSync(path.join(root, file));

function packageFiles() {
    const manifest = JSON.parse(source("manifest.json"));
    const files = new Set([
        "manifest.json",
        manifest.background.service_worker,
        ...Object.values(manifest.icons),
        ...Object.values(manifest.action.default_icon),
        ...manifest.content_scripts.flatMap((entry) => [...entry.js, ...(entry.css || [])]),
        ...manifest.web_accessible_resources.flatMap((entry) => entry.resources),
        "THIRD_PARTY_NOTICES.md",
        "vendor/hls.js.LICENSE",
        "vendor/fonts/Pretendard.LICENSE.txt",
    ]);
    const pages = new Set([
        manifest.options_page,
        manifest.action.default_popup,
        "history.html",
        "replay-pending.html",
    ]);
    for (const page of pages) {
        files.add(page);
        const document = JSDOM.fragment(source(page).toString("utf8"));
        for (const tag of document.querySelectorAll('script[src], link[rel="stylesheet"][href]'))
            files.add(tag.getAttribute(tag.localName === "script" ? "src" : "href"));
    }
    // Script files loaded by the worker, including the HLS player, dynamic ad registration and tab recovery.
    for (const file of [
        manifest.background.service_worker,
        "shared/adVideoRegistration.js",
        "shared/followingFoldersRecovery.js",
    ]) {
        const script = source(file).toString("utf8");
        for (const match of script.matchAll(/["']((?:shared|features|vendor)\/[\w./-]+\.js|content\.js)["']/g))
            files.add(match[1]);
    }
    return files;
}

// JSZip indexes by name, so detect repeated paths in the central directory before loading its map.
async function assertUniquePaths(bytes) {
    const archive = await fromBufferPromise(bytes, { strictFileNames: true });
    const seen = new Set();
    try {
        for await (const { fileName } of archive.eachEntry()) {
            if (seen.has(fileName)) throw new Error("duplicate " + fileName);
            seen.add(fileName);
        }
    } finally {
        archive.close();
    }
}

async function verifyArchive(bytes) {
    await assertUniquePaths(bytes);
    const expected = packageFiles();
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const violations = [];
    for (const file of Object.values(zip.files)) {
        if (file.dir) continue;
        if (file.unsafeOriginalName !== file.name || !expected.delete(file.name)) {
            violations.push("unexpected " + file.name);
            continue;
        }
        if (!(await file.async("nodebuffer")).equals(source(file.name))) violations.push("changed " + file.name);
    }
    for (const file of expected) violations.push("missing " + file);
    if (violations.length) throw new Error(violations.join("\n"));
    return Object.values(zip.files).filter((file) => !file.dir).length;
}

module.exports = { verifyArchive };

if (require.main === module) {
    if (!process.argv[2]) throw new Error("Specify the web-ext ZIP to verify");
    verifyArchive(fs.readFileSync(process.argv[2])).then(
        (count) => console.log("Verified " + count + " packaged files"),
        (error) => {
            console.error(error.message);
            process.exitCode = 1;
        }
    );
}
