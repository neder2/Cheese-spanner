const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const moduleFile = "shared/legacyIdentifiers.js";
// Independent values from profiles created before the refactor.
const expected = {
    local: {
        compressorTabs: "betterchzzk:audio-compressor-tabs",
        compressorPreference: "betterchzzk:audio-compressor-preference",
        ambientPlayerOff: "betterChzzkAmbientPlayerOff",
        followingList: "betterchzzk:following-list-state",
        multiviewDelayPrefix: "betterChzzkMultiviewDelay:",
        multiviewQualityPrefix: "betterChzzkMultiviewQuality:",
        fastWait: "betterchzzk:live-start-fast-wait",
        sidebarWidth: "betterchzzk:panel-resize:sidebar-width:v1",
        chatWidth: "betterchzzk:panel-resize:chat-width:v1",
        chatHeight: "betterchzzk:panel-resize:chat-height:v1",
        groupOpenPrefix: "betterChzzkOptionsGroupOpen:",
        categoryExclusions: "betterchzzkCategoryExclusionsV1",
        chatMultiview: "betterchzzk:chat-multiview:v1",
        commentDeviceId: "betterchzzkCommentDeviceId",
        watchHistory: "betterChzzkLiveWatchHistory",
        followingTitles: "betterchzzkFollowingLiveTitleHistory",
        liveStartChannels: "betterchzzk:live-start-channels",
        liveStartState: "betterchzzk:live-start-state",
        liveStartStatus: "betterchzzk:live-start-status",
        updateGuide: "betterchzzk:update-guide-state",
    },
    compressor: {
        cleanup: "betterchzzk:audio-compressor-cleanup-pending",
    },
    retired: {
        qualityNotice: "betterchzzk:quality-update-notice",
        updateNotice: "betterchzzkUpdateNotice",
        updateReadVersion: "betterchzzkUpdateReadVersion",
        popupGroup: "betterChzzkOptionsGroupOpen:popup-updates",
        moderatorCache: "betterChzzkChatToolsModeratorCache",
    },
    siteSession: {
        listFilters: "betterChzzkListFilterSession",
        multiview: "betterChzzkMultiviewSession",
    },
    sync: {
        pinnedChannels: "betterchzzkPinnedFollowingChannelIds",
        followingFolders: "betterchzzk:following-folders:v1",
    },
    options: {
        lastTabId: "betterChzzkOptionsLastTabId",
        lastTabIndex: "betterChzzkOptionsLastTab",
    },
    registration: {
        adVideo: "betterchzzk-ad-video",
    },
    alarm: {
        followingTitles: "betterchzzk:following-title-history",
        liveStart: "betterchzzk:live-start",
        fastLiveStart: "betterchzzk:live-start-fast",
    },
    notification: {
        liveStartPrefix: "betterchzzk:live-start:",
    },
};

test("compatibility identifiers keep their exact case, delimiters and storage groups without browser APIs", () => {
    const context = vm.createContext({});
    vm.runInContext(read(moduleFile), context);
    const ids = context.CheeseSpannerLegacyIdentifiers;
    assert.deepEqual(Object.keys(context), ["CheeseSpannerLegacyIdentifiers"]);
    assert.ok(Object.isFrozen(ids));
    for (const group of Object.values(ids)) assert.ok(Object.isFrozen(group));
    assert.deepEqual(structuredClone(ids), expected);
    const values = Object.values(ids).flatMap((group) => Object.values(group));
    assert.equal(new Set(values).size, 37);
    assert.equal(ids.local.groupOpenPrefix + "popup-updates", ids.retired.popupGroup);
});

test("runtime names use the current brand outside the compatibility catalog and archived notice", () => {
    const list = (dir) =>
        fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
            const file = path.posix.join(dir, entry.name);
            if (entry.isDirectory())
                return dir || ["features", "history", "shared"].includes(entry.name) ? list(file) : [];
            return /\.(?:js|html|css)$/.test(file) ? [file] : [];
        });
    for (const file of list("")) {
        if (file === moduleFile || file === "features/updateNotice.js") continue;
        assert.doesNotMatch(read(file), /better[\s._-]*chzzk/i, file);
    }
});

test("each runtime loads compatibility identifiers before their consumers and outside MAIN", () => {
    const manifest = JSON.parse(read("manifest.json"));
    const check = (files) => {
        const start = files.indexOf(moduleFile);
        assert.ok(start >= 0);
        assert.equal(files.lastIndexOf(moduleFile), start);
        for (const [index, file] of files.entries()) {
            if (file !== moduleFile && read(file).includes("CheeseSpannerLegacyIdentifiers"))
                assert.ok(index > start, file);
        }
    };
    for (const script of manifest.content_scripts) {
        if (script.world === "MAIN") assert.ok(!script.js.includes(moduleFile));
        else if (script.js.includes("shared/data.js")) check(script.js);
    }
    for (const page of ["options.html", "history.html"])
        check([...read(page).matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]));
    for (const file of ["background.js", "shared/followingFoldersRecovery.js"]) {
        const source = read(file);
        const blocks =
            file === "background.js"
                ? [...source.matchAll(/importScripts\(([^)]*)\)/g)].map((match) => match[1])
                : [source.match(/const FILES = \[([^\]]*)\]/)[1]];
        check(blocks.flatMap((block) => [...block.matchAll(/"([^"]+\.js)"/g)].map((match) => match[1])));
    }
});
