const fs = require("node:fs");
const path = require("node:path");

// Standalone VM fixtures use the same ordered dependencies as the content script.
const scripts = require("../../manifest.json").content_scripts.find((entry) => entry.js?.includes("shared/data.js")).js;
const dataScripts = scripts.filter(
    (file) => file === "shared/legacyIdentifiers.js" || file.startsWith("shared/data/") || file === "shared/data.js"
);
function dataSource() {
    return dataScripts.map((file) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8")).join("\n");
}
module.exports = { dataScripts, dataSource };
