// 기존 프로필과 Chrome에 남는 식별자만 관리한다. compressor.cleanup은 local과 session에서 함께 사용한다.
globalThis.CheeseSpannerLegacyIdentifiers = Object.freeze({
    local: Object.freeze({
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
    }),
    compressor: Object.freeze({
        cleanup: "betterchzzk:audio-compressor-cleanup-pending",
    }),
    retired: Object.freeze({
        qualityNotice: "betterchzzk:quality-update-notice",
        updateNotice: "betterchzzkUpdateNotice",
        updateReadVersion: "betterchzzkUpdateReadVersion",
        popupGroup: "betterChzzkOptionsGroupOpen:popup-updates",
        moderatorCache: "betterChzzkChatToolsModeratorCache",
    }),
    siteSession: Object.freeze({
        listFilters: "betterChzzkListFilterSession",
        multiview: "betterChzzkMultiviewSession",
    }),
    sync: Object.freeze({
        pinnedChannels: "betterchzzkPinnedFollowingChannelIds",
        followingFolders: "betterchzzk:following-folders:v1",
    }),
    options: Object.freeze({
        lastTabId: "betterChzzkOptionsLastTabId",
        lastTabIndex: "betterChzzkOptionsLastTab",
    }),
    registration: Object.freeze({
        adVideo: "betterchzzk-ad-video",
    }),
    alarm: Object.freeze({
        followingTitles: "betterchzzk:following-title-history",
        liveStart: "betterchzzk:live-start",
        fastLiveStart: "betterchzzk:live-start-fast",
    }),
    notification: Object.freeze({
        liveStartPrefix: "betterchzzk:live-start:",
    }),
});
