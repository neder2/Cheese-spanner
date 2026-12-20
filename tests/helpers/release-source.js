const { execFileSync } = require("node:child_process");
const path = require("node:path");

// Pin the published main commits. Neither version branches nor local build ZIPs are the fixture.
const releases = Object.freeze({
    "1.5.2": "869603c207befa52a3573a11a662c755ccfb71c7",
    "1.5.3": "919ff658d2d466e783240b332b6508c91c61b025",
    "1.5.4": "66e0c101a46e4991e61a8d7ace2a41c61b4d8e21",
});
const sources = new Map();

function readRelease(version, file) {
    const object = releases[version] + ":" + file;
    if (!sources.has(object)) {
        const source = execFileSync("git", ["show", object], {
            cwd: path.join(__dirname, "../.."),
            encoding: "utf8",
            windowsHide: true,
        });
        sources.set(object, source);
    }
    return sources.get(object);
}

module.exports = { releases, readRelease };
