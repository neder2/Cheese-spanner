const fs = require("node:fs");
const path = require("node:path");
const read = (file) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
// A JSDOM eval has its own lexical scope. Evaluate page functions and their shared state together.
const historyViews = [...read("history.html").matchAll(/<script src="(history\/[^"]+\.js)"/g)].map((match) => match[1]);
function historyPageSource() {
    return [...historyViews, "history.js"].map(read).join("\n");
}
module.exports = { historyViews, historyPageSource };
