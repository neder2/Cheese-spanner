const { dataSource } = require("./helpers/data-scripts.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");
const {
    createFakeChrome,
    evalRepoScript,
    evalFeatureModules,
    waitForAsyncCallbacks,
    waitForCondition,
} = require("./helpers/extension-page-fixture.js");

const repoRoot = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");
const CHANNEL = "0123456789abcdef0123456789abcdef";
const flush = () => new Promise((resolve) => setImmediate(resolve));

function loadModules(globals = {}) {
    const context = vm.createContext({
        AbortController,
        DOMException,
        URLSearchParams,
        setTimeout,
        clearTimeout,
        ...globals,
    });
    vm.runInContext(dataSource(), context);
    // The page provides this utility through content.js before the repository is created.
    context.CheeseSpanner.utils.sleep = (ms) => new Promise((resolve) => context.setTimeout(resolve, ms));
    for (const file of ["features/videoSearch/model.js", "features/videoSearch/repository.js"]) {
        vm.runInContext(read(file), context);
    }
    return context.CheeseSpanner;
}

function createFakeTimers() {
    const timers = [];
    return {
        timers,
        globals: {
            setTimeout: (callback) => {
                timers.push(callback);
                return timers.length;
            },
            clearTimeout: (id) => {
                if (id) timers[id - 1] = null;
            },
        },
        fireLatest() {
            for (let index = timers.length - 1; index >= 0; index--) {
                const callback = timers[index];
                if (!callback) continue;
                timers[index] = null;
                callback();
                return true;
            }
            return false;
        },
        pending: () => timers.filter(Boolean).length,
    };
}

const repoOptions = Object.freeze({
    videoSearchEnabled: true,
    videoSearchCommentEnabled: true,
    videoSearchMaxPages: 2,
    videoSearchCommentDelayMs: 1000,
    videoSearchCommentMaxVideos: 2,
    videoSearchCommentMaxPagesPerVideo: 1,
});

function createRepo(root, overrides = {}) {
    return root.videoSearchRepository.createRepository({
        fetchJson: async () => ({ content: { data: [], last: true } }),
        fetchChzzkCommentPage: async () => ({}),
        onLoading() {},
        onIndexStart() {},
        onIndexProgress() {},
        onIndexSettled() {},
        onCommentProgress() {},
        ...overrides,
    });
}

const makeVideos = (count, offset = 0, title = "video") =>
    Array.from({ length: count }, (_, index) => ({
        videoNo: String(1000 + offset + index),
        videoTitle: `${title} ${offset + index}`,
    }));

test("a slow video leaves free slots within each batch and the search finds matches in later batches", async () => {
    const fake = createFakeTimers();
    const root = loadModules(fake.globals);
    const concurrency = 6;
    const batchSize = concurrency + 2;
    const videos = makeVideos(batchSize + 2);
    const oldestVideoNo = videos.at(-1).videoNo;
    const requests = [];
    const checked = [];
    let active = 0;
    let peak = 0;
    let finish;
    const finished = new Promise((resolve) => {
        finish = resolve;
    });
    const repository = createRepo(root, {
        fetchJson: async () => ({ content: { data: videos, last: true } }),
        fetchChzzkCommentPage: ({ objectId }) =>
            new Promise((resolve) => {
                peak = Math.max(peak, ++active);
                requests.push({
                    objectId,
                    release() {
                        active--;
                        const data =
                            objectId === oldestVideoNo ? [{ comment: { content: "needle in the oldest video" } }] : [];
                        resolve({ comments: { data } });
                    },
                });
            }),
        onCommentProgress: (progress) => {
            if (progress.force) finish(progress.checked);
            else checked.push(progress.checked);
        },
    });
    repository.setContext(CHANNEL, "needle", { ...repoOptions, videoSearchCommentMaxVideos: batchSize });
    const entry = await repository.buildIndex(CHANNEL);
    repository.scheduleCommentSearch();
    fake.fireLatest();
    assert.equal(requests.length, concurrency);
    requests[1].release();
    await flush();
    assert.equal(requests.length, concurrency + 1, "the next request starts while the first video is still blocked");
    requests[2].release();
    await flush();
    assert.deepEqual(
        requests.map((request) => request.objectId),
        videos.slice(0, batchSize).map((video) => video.videoNo)
    );
    requests[0].release();
    for (const request of requests.slice(3)) request.release();
    await flush();
    assert.deepEqual(
        checked,
        videos.slice(0, batchSize).map((_, index) => index + 1)
    );
    assert.equal(requests.length, batchSize);
    assert.ok(fake.fireLatest(), "the same search schedules its next batch");
    await flush();
    assert.deepEqual(
        requests.map((request) => request.objectId),
        videos.map((video) => video.videoNo)
    );
    for (const request of requests.slice(batchSize)) request.release();
    assert.equal(await finished, videos.length);
    assert.equal(peak, concurrency);
    assert.deepEqual(
        Array.from(root.videoSearchModel.filterVideosByNormalizedQuery(entry.videos, "needle"), (v) => v.videoNo),
        [oldestVideoNo]
    );
});

test("cancelling between batches prevents the remaining video comments from being requested", async () => {
    const fake = createFakeTimers();
    const root = loadModules(fake.globals);
    const requests = [];
    const completions = [];
    const repository = createRepo(root, {
        fetchJson: async () => ({ content: { data: makeVideos(5), last: true } }),
        fetchChzzkCommentPage: async ({ objectId }) => {
            requests.push(objectId);
            return { comments: { data: [] } };
        },
        onCommentProgress: (progress) => {
            if (progress.force) completions.push(progress.checked);
        },
    });
    repository.setContext(CHANNEL, "needle", repoOptions);
    await repository.buildIndex(CHANNEL);
    repository.scheduleCommentSearch();
    assert.ok(fake.fireLatest());
    await flush();
    assert.deepEqual(requests, ["1000", "1001"]);
    assert.equal(fake.pending(), 1, "continuation is waiting between batches");

    repository.cancelCommentSearch();
    fake.fireLatest();
    await flush();
    assert.deepEqual(requests, ["1000", "1001"]);
    assert.deepEqual(completions, []);
});

test("a failed later comment page preserves visible hits and a successful retry replaces them", async () => {
    const fake = createFakeTimers();
    const root = loadModules(fake.globals);
    const offsets = [];
    let retry = false;
    let finish;
    const repository = createRepo(root, {
        fetchJson: async () => ({ content: { data: makeVideos(1), last: true } }),
        fetchChzzkCommentPage: async ({ offset }) => {
            offsets.push(offset);
            if (offset && !retry) throw new Error("second page failed");
            const comment = { content: "needle first", deleted: retry };
            const data = offset
                ? [{ comment: { content: "needle second" } }]
                : [{ comment, replyComments: [{ comment: { hideByCleanBot: true, content: "needle hidden" } }] }];
            return { comments: { data, page: { next: offset ? null : 31 } } };
        },
        onCommentProgress: (progress) => progress?.force && finish(),
    });
    repository.setContext(CHANNEL, "needle", { ...repoOptions, videoSearchCommentMaxPagesPerVideo: 2 });
    const [video] = (await repository.buildIndex(CHANNEL)).videos;
    async function search() {
        const finished = new Promise((resolve) => {
            finish = resolve;
        });
        repository.scheduleCommentSearch();
        fake.fireLatest();
        await finished;
        return Array.from(root.videoSearchModel.getCommentMatchTexts(video, "needle"));
    }
    assert.deepEqual(await search(), ["needle first"]);
    assert.match(video.commentError, /second page failed/);
    retry = true;
    assert.deepEqual(await search(), ["needle second"]);
    assert.equal(video.commentError, null);
    assert.deepEqual(offsets, [0, 31, 0, 31]);
});

test("an explicit comment shutdown during search invalidates earlier hits, unlike an empty or failed last page", async () => {
    const fake = createFakeTimers();
    let now = 1_000_000;
    const root = loadModules({ ...fake.globals, Date: { now: () => now } });
    const settled = Promise.withResolvers();
    const repo = createRepo(root, {
        fetchJson: async () => ({ content: { data: makeVideos(3), last: true } }),
        fetchChzzkCommentPage: async ({ objectId, offset }) => {
            if (!offset) {
                return { comments: { data: [{ comment: { content: "needle" } }], page: { next: 30 } } };
            }
            if (objectId === "1000") return { commentActive: false };
            if (objectId === "1001") return { commentActive: true };
            throw new Error("HTTP 503");
        },
        onCommentProgress: (progress) => {
            if (progress.force) settled.resolve();
        },
    });
    repo.setContext(CHANNEL, "needle", {
        ...repoOptions,
        videoSearchCommentMaxVideos: 3,
        videoSearchCommentMaxPagesPerVideo: 2,
    });
    const { videos } = await repo.buildIndex(CHANNEL);
    now += 4 * 60_000;
    repo.scheduleCommentSearch();
    assert.ok(fake.fireLatest());
    await settled.promise;
    assert.deepEqual(
        Array.from(videos, (video) => video.commentError),
        [null, null, "HTTP 503"]
    );
    assert.deepEqual(
        Array.from(videos, (video) => video.commentNorm),
        ["", "needle", "needle"]
    );
    assert.deepEqual(Array.from(videos[0].commentTexts), []);
    assert.equal(videos[0].commentLimitReached, false);
    now += 60_000;
    const refreshed = await repo.buildIndex(CHANNEL);
    assert.deepEqual(
        Array.from(refreshed.videos, (video) => video.commentFetched),
        [false, true, false]
    );
});

test("comment search follows a decreasing cursor, rejects cycles and retries malformed cursors per video", async () => {
    const fake = createFakeTimers();
    const root = loadModules(fake.globals);
    const offsets = { 1000: [], 1001: [], 1002: [] };
    let repaired = false;
    let finished;
    const repository = createRepo(root, {
        fetchJson: async () => ({ content: { data: makeVideos(3), last: true } }),
        fetchChzzkCommentPage: async ({ objectId, offset, limit }) => {
            offsets[objectId].push(offset);
            const start = { 0: 0, 900: 30, 780: 60 }[offset];
            const data = Array.from({ length: start === 60 ? 1 : limit }, (_, i) => ({
                comment: { commentId: start + i + 1, content: start === 60 ? "needle last" : "other" },
            }));
            let next = { 0: "900", 900: 780, 780: null }[offset];
            if (!repaired && objectId === "1001" && offset === 780) next = 900;
            if (!repaired && objectId === "1002" && offset === 900) next = 900.5;
            return { comments: { data, page: { next }, totalCount: 61 } };
        },
        onCommentProgress: ({ force }) => {
            if (force) finished.resolve();
        },
    });
    repository.setContext(CHANNEL, "needle", {
        ...repoOptions,
        videoSearchCommentMaxVideos: 3,
        videoSearchCommentMaxPagesPerVideo: 3,
    });
    const { videos } = await repository.buildIndex(CHANNEL);
    async function search() {
        finished = Promise.withResolvers();
        repository.scheduleCommentSearch();
        fake.fireLatest();
        await finished.promise;
    }
    await search();
    assert.deepEqual(offsets, { 1000: [0, 900, 780], 1001: [0, 900, 780], 1002: [0, 900] });
    assert.deepEqual(
        Array.from(videos, (video) => Boolean(video.commentError)),
        [false, true, true]
    );
    assert.deepEqual(
        Array.from(videos, (video) => video.commentNorm.includes("needle")),
        [true, true, false]
    );
    repaired = true;
    await search();
    assert.deepEqual(offsets, {
        1000: [0, 900, 780],
        1001: [0, 900, 780, 0, 900, 780],
        1002: [0, 900, 0, 900, 780],
    });
    assert.ok(videos.every((video) => !video.commentError && video.commentNorm.includes("needle")));
});

test("search indexes both reply locations and retracts restricted BEST comments and replies by ID across pages", async () => {
    const fake = createFakeTimers();
    const root = loadModules(fake.globals);
    const finished = Promise.withResolvers();
    const row = (id, content, extra = {}) => ({ comment: { commentId: id, content, ...extra } });
    const parent = row(1, "parent", { replyComments: [row(2, "nested reply"), row(3, "later hidden")] });
    parent.replyComments = [row(4, "sibling reply")];
    const repository = createRepo(root, {
        fetchJson: async () => ({ content: { data: makeVideos(1), last: true } }),
        fetchChzzkCommentPage: async ({ offset }) =>
            offset
                ? {
                      comments: {
                          data: [
                              row(9, "", { deleted: true }),
                              row(1, "parent", {
                                  replyComments: [row(3, "", { hideByCleanBot: true })],
                              }),
                          ],
                          page: { next: null },
                      },
                  }
                : { bestComments: [row(9, "old BEST text")], comments: { data: [parent], page: { next: 1 } } },
        onCommentProgress: (update) => update.force && finished.resolve(),
    });
    repository.setContext(CHANNEL, "reply", { ...repoOptions, videoSearchCommentMaxPagesPerVideo: 2 });
    const entry = await repository.buildIndex(CHANNEL);
    repository.scheduleCommentSearch();
    fake.fireLatest();
    await finished.promise;
    assert.deepEqual(Array.from(entry.videos[0].commentTexts), ["parent", "sibling reply", "nested reply"]);
    assert.deepEqual(Array.from(root.videoSearchModel.getCommentMatchTexts(entry.videos[0], "hidden")), []);
});

test("index rebuilds reuse only recent successful comments of the same channel and active video", async () => {
    const fake = createFakeTimers();
    let now = 1_000_000;
    const root = loadModules({ ...fake.globals, Date: { now: () => now } });
    const requests = [];
    let finish;
    let open = true;
    const repository = createRepo(root, {
        fetchJson: async () => ({
            content: { data: makeVideos(2).map((v, i) => ({ ...v, commentActive: i === 0 || open })), last: true },
        }),
        fetchChzzkCommentPage: async ({ objectId }) => {
            requests.push(objectId);
            return { comments: { data: [{ comment: { content: "needle" } }] } };
        },
        onCommentProgress: (progress) => progress?.force && finish(),
    });
    async function search(channel) {
        repository.setContext(channel, "needle", repoOptions);
        const entry = await repository.buildIndex(channel);
        const finished = new Promise((resolve) => {
            finish = resolve;
        });
        repository.scheduleCommentSearch();
        fake.fireLatest();
        await finished;
        return entry;
    }
    repository.setContext("a", "needle", repoOptions);
    await repository.buildIndex("a");
    now += 4 * 60_000;
    await search("a");
    open = false;
    now += 60_000;
    const refreshed = await search("a");
    assert.deepEqual(requests, ["1000", "1001"], "refreshing titles reuses recently fetched comments");
    assert.equal(refreshed.videos[0].commentNorm, "needle");
    assert.equal(refreshed.videos[1].commentNorm, "", "a newly disabled comment section is empty");
    await search("b");
    assert.deepEqual(requests, ["1000", "1001", "1000"], "the same video number in another channel is fetched");
    now += 4 * 60_000;
    await search("a");
    assert.deepEqual(requests, ["1000", "1001", "1000", "1000"], "reuse does not renew the original timestamp");
});

test("scoped indexes reuse successful comments only for that channel and retract them on comment shutdown", async () => {
    const timers = createFakeTimers();
    const root = loadModules(timers.globals);
    let enabled = true;
    const calls = [];
    let finish;
    const repo = createRepo(root, {
        fetchJson: async () => ({
            content: { data: [{ ...makeVideos(1)[0], videoType: "REPLAY", commentActive: enabled }], last: true },
        }),
        fetchChzzkCommentPage: async ({ objectId }) => {
            calls.push(objectId);
            return { comments: { data: [{ comment: { content: "needle" } }] } };
        },
        onCommentProgress: (progress) => {
            if (progress.force) finish();
        },
    });
    const search = async (channel, videoType = "", sortType = "LATEST") => {
        repo.stopActiveFetch();
        repo.setContext(channel, "needle", repoOptions, { videoType, sortType });
        const entry = await repo.buildIndex(channel);
        const done = new Promise((resolve) => {
            finish = resolve;
        });
        repo.scheduleCommentSearch();
        timers.fireLatest();
        await done;
        return entry;
    };
    const all = await search("a");
    const replay = await search("a", "REPLAY");
    assert.notEqual(all, replay);
    assert.equal(replay.videos[0].commentNorm, "needle");
    assert.equal(calls.length, 1);
    const other = await search("b", "REPLAY", "POPULAR");
    assert.equal(calls.length, 2);
    enabled = false;
    const disabled = await search("a", "REPLAY", "POPULAR");
    assert.equal(disabled.videos[0].commentNorm, "");
    assert.equal((await search("a")).videos[0].commentNorm, "");
    assert.equal(replay.videos[0].commentNorm, "");
    assert.equal(other.videos[0].commentNorm, "needle");
    assert.equal(calls.length, 2);
});

test("a carried comment page limit expires with its results and clears on a settings reset", async () => {
    const fake = createFakeTimers();
    let now = 1_000_000;
    const root = loadModules({ ...fake.globals, Date: { now: () => now } });
    let calls = 0;
    const repo = createRepo(root, {
        fetchJson: async () => ({ content: { data: makeVideos(1), last: true } }),
        fetchChzzkCommentPage: async () => ({
            comments: { data: [{ comment: { content: "first" } }], page: { next: ++calls === 2 ? null : 900 } },
        }),
    });
    repo.setContext("a", "needle", repoOptions);
    const search = async () => {
        repo.scheduleCommentSearch();
        assert.ok(fake.fireLatest());
        await flush();
    };
    await repo.buildIndex("a");
    now += 4 * 60_000;
    await search();
    now += 60_000;
    const [video] = (await repo.buildIndex("a")).videos;
    assert.equal(video.commentLimitReached, true);
    await search();
    assert.equal(calls, 1);
    now += 4 * 60_000;
    await search();
    assert.equal(calls, 2);
    assert.equal(video.commentLimitReached, false);
    repo.resetComments();
    await search();
    assert.equal(video.commentLimitReached, true);
    repo.resetComments();
    assert.equal(video.commentLimitReached, false);
});

test("R1-23: a bare numeric watchTimeline is treated as a seconds position, never a ratio or percentage", () => {
    // The seconds unit is the current assumption (detail API meaning); the list API's unit is not measured yet.
    const model = loadModules().videoSearchModel;
    assert.equal(model.getWatchProgressRatio(30, 18000), 30 / 18000);
    assert.equal(model.getWatchProgressRatio(1, 18000), 1 / 18000);
    assert.equal(model.getWatchProgressRatio(100, 18000), 100 / 18000);
    assert.equal(model.getWatchProgressRatio(101, 18000), 101 / 18000);
    assert.equal(model.getWatchProgressRatio("30", 18000), 30 / 18000);
    // Without an observed duration there is no progress to show.
    assert.equal(model.getWatchProgressRatio(30, null), null);
    assert.equal(model.getWatchProgressRatio(30, 0), null);
    const [video] = model.extractVideos({
        content: { data: [{ videoNo: 7, videoTitle: "제목", duration: 18000, watchTimeline: 30 }] },
    });
    assert.equal(video.progressRatio, 30 / 18000);
    // Contrast: explicitly named object fields keep their meaning.
    assert.equal(model.getWatchProgressRatio({ lastPlaybackTime: 25 }, 100), 0.25);
    assert.equal(model.getWatchProgressRatio({ progressRate: 30 }, 18000), 0.3);
});

test("R2-121: a query spanning the end of one comment and the start of another is not a match", async () => {
    const fake = createFakeTimers();
    const timerRoot = loadModules(fake.globals);
    const model = timerRoot.videoSearchModel;
    let done;
    const finished = new Promise((resolve) => {
        done = resolve;
    });
    const repository = createRepo(timerRoot, {
        fetchJson: async () => ({ content: { data: [{ videoNo: 1, videoTitle: "저녁 방송" }], last: true } }),
        fetchChzzkCommentPage: async () => ({
            comments: {
                data: [{ comment: { content: "오늘 재밌었다" } }, { comment: { content: "다음 방송도\n기대" } }],
            },
        }),
        onCommentProgress: (options) => options?.force && done(),
    });
    repository.setContext("a", "기대", repoOptions);
    await repository.buildIndex("a");
    repository.scheduleCommentSearch();
    fake.fireLatest();
    await finished;
    const video = repository.getIndex("a").videos[0];
    assert.equal(video.commentFetched, true);
    // The match test and the icon text pick agree on one comment as the unit.
    for (const [query, expected] of [
        ["었다다음", 0],
        ["재밌었다", 1],
        ["다음방송", 1],
        ["방송도기대", 1],
    ]) {
        assert.equal(model.filterVideosByNormalizedQuery([video], query).length, expected, query);
        assert.equal(Boolean(model.getCommentMatchTexts(video, query).length), Boolean(expected), query);
    }
    assert.equal(model.buildCommentNorm(["감사합니다", "음악 좋네요"]).includes("다음"), false);
});

test("R1-21: changing the query while comments load cancels the old run and waits for the new delay", async () => {
    const fake = createFakeTimers();
    const root = loadModules(fake.globals);
    const videos = makeVideos(8);
    const batchSize = repoOptions.videoSearchCommentMaxVideos;
    const requests = [];
    const repository = createRepo(root, {
        fetchJson: async () => ({ content: { data: videos, last: true } }),
        fetchChzzkCommentPage: ({ objectId, signal }) => {
            const request = { objectId, signal, resolve: null };
            requests.push(request);
            return new Promise((resolve, reject) => {
                request.resolve = () => resolve({ comments: { data: [] } });
                signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
                    once: true,
                });
            });
        },
    });
    repository.setContext("a", "ab", repoOptions);
    await repository.buildIndex("a");
    repository.scheduleCommentSearch();
    assert.ok(fake.fireLatest());
    await flush();
    assert.equal(requests.length, batchSize);

    repository.setContext("a", "abc", repoOptions);
    repository.scheduleCommentSearch();
    await flush();
    await flush();
    // The aborted run must not start the new generation before its delay timer.
    assert.equal(requests.length, batchSize);
    assert.ok(requests.every((request) => request.signal.aborted));
    assert.equal(fake.pending(), 1);

    assert.ok(fake.fireLatest());
    for (let start = 0; start < videos.length; start += batchSize) {
        const requestOffset = batchSize + start;
        await flush();
        assert.equal(requests.length, requestOffset + batchSize);
        for (const request of requests.slice(requestOffset)) request.resolve();
        await flush();
        if (start + batchSize < videos.length) assert.ok(fake.fireLatest());
    }
    assert.deepEqual(
        requests.slice(batchSize).map((request) => request.objectId),
        videos.map((video) => video.videoNo)
    );
});

// A repository whose index stays loading until released, so a comment run waits on its 250ms index poll.
// Timers keep their delay so the comment delay (1000ms) and the index poll can be fired separately.
function createIndexWaitHarness() {
    const timers = [];
    const root = loadModules({
        setTimeout: (callback, ms) => {
            timers.push({ callback, ms });
            return timers.length;
        },
        clearTimeout: (id) => {
            if (id) timers[id - 1] = null;
        },
    });
    let releaseIndex = null;
    const requests = [];
    const repository = createRepo(root, {
        fetchJson: () =>
            new Promise((resolve) => {
                releaseIndex = () => resolve({ content: { data: makeVideos(8), last: true } });
            }),
        fetchChzzkCommentPage: async ({ objectId }) => {
            requests.push(objectId);
            return { comments: { data: [] } };
        },
    });
    const harness = {
        repository,
        requests,
        fire(ms) {
            let fired = 0;
            for (let index = 0; index < timers.length; index++) {
                const timer = timers[index];
                if (!timer || timer.ms !== ms) continue;
                timers[index] = null;
                timer.callback();
                fired++;
            }
            return fired;
        },
        waiting: (ms) => timers.filter((timer) => timer && timer.ms === ms).length,
        async settle() {
            for (let round = 0; round < 6; round++) await flush();
        },
        async releaseIndex() {
            releaseIndex();
            await harness.building;
            await harness.settle();
        },
        // Search "query" and let its delay end while the index is still loading.
        async startWhileIndexLoads(query) {
            repository.setContext("a", query, repoOptions);
            harness.building = repository.buildIndex("a");
            repository.scheduleCommentSearch();
            assert.equal(harness.fire(1000), 1);
            await harness.settle();
            assert.equal(harness.waiting(250), 1);
        },
        // Change the query and let its delay end while the older run is still busy.
        async searchAndFireDelay(query) {
            repository.setContext("a", query, repoOptions);
            repository.scheduleCommentSearch();
            assert.equal(harness.fire(1000), 1);
            await harness.settle();
        },
        async drain() {
            for (let round = 0; round < 6; round++) {
                await harness.settle();
                harness.fire(250);
                harness.fire(1000);
                harness.fire(0);
            }
            await harness.settle();
        },
    };
    return harness;
}

test("R1-21: a start left pending by an older query does not run a newer query before its own delay", async () => {
    const harness = createIndexWaitHarness();
    const { repository, requests } = harness;
    await harness.startWhileIndexLoads("ab"); // A
    await harness.searchAndFireDelay("abc"); // B leaves a pending start behind busy A.

    // C: scheduled after that pending start; it must wait for its own delay.
    repository.setContext("a", "abcd", repoOptions);
    repository.scheduleCommentSearch();
    assert.equal(harness.waiting(1000), 1);
    harness.fire(250);
    await harness.settle();
    await harness.releaseIndex();
    while (harness.fire(250)) await harness.settle();
    assert.equal(requests.length, 0, "no comment request before C's delay timer");

    assert.equal(harness.fire(1000), 1);
    await harness.drain();
    assert.deepEqual(
        requests,
        makeVideos(8).map((video) => video.videoNo)
    );
});

test("R1-21: a query whose own delay ended while an older run was busy starts once that run exits", async () => {
    const harness = createIndexWaitHarness();
    const { requests } = harness;
    await harness.startWhileIndexLoads("ab"); // A
    await harness.searchAndFireDelay("abc"); // B's delay is already over, so B must not wait again.
    assert.equal(harness.waiting(1000), 0);

    harness.fire(250);
    await harness.settle();
    await harness.releaseIndex();
    while (harness.fire(250)) await harness.settle();
    assert.equal(requests.length, repoOptions.videoSearchCommentMaxVideos, "B starts without another delay");

    await harness.drain();
    assert.deepEqual(
        requests,
        makeVideos(8).map((video) => video.videoNo)
    );
});

test("R2-153: an internal fetch timeout is recorded as an index failure, unlike a caller cancellation", async () => {
    const root = loadModules();
    const repository = createRepo(root, {
        fetchJson: async () => {
            throw new DOMException("This operation was aborted", "AbortError");
        },
    });
    repository.setContext("a", "needle", repoOptions);
    const entry = await repository.buildIndex("a");
    assert.equal(entry.error, "조회 시간 초과");
    assert.ok(entry.failedAt > 0);
    assert.equal(entry.complete, false);
    assert.equal(entry.loading, false);

    // Contrast: a cancellation through the caller's signal stays silent.
    let release;
    const cancelled = createRepo(root, {
        fetchJson: (_url, { signal }) =>
            new Promise((_resolve, reject) => {
                release = () => reject(new DOMException("aborted", "AbortError"));
                signal.addEventListener("abort", release, { once: true });
            }),
    });
    cancelled.setContext("b", "needle", repoOptions);
    const pending = cancelled.buildIndex("b");
    cancelled.setContext(null, "", repoOptions);
    cancelled.stopActiveFetch();
    const cancelledEntry = await pending;
    assert.equal(cancelledEntry.error, null);
});

test("R1-24/R2-153: comment timeouts are reported per video and retried by the next search generation", async () => {
    const fake = createFakeTimers();
    const root = loadModules(fake.globals);
    let commentCalls = 0;
    let fail = true;
    let settle;
    let settled = new Promise((resolve) => {
        settle = resolve;
    });
    const repository = createRepo(root, {
        fetchJson: async () => ({ content: { data: makeVideos(1), last: true } }),
        fetchChzzkCommentPage: async () => {
            commentCalls++;
            if (fail) throw new DOMException("This operation was aborted", "AbortError");
            return { comments: { data: [{ comment: { content: "needle here" } }] } };
        },
        onCommentProgress: (options) => options?.force && settle(),
    });
    repository.setContext("a", "needle", repoOptions);
    await repository.buildIndex("a");
    repository.scheduleCommentSearch();
    fake.fireLatest();
    await settled;
    const video = repository.getIndex("a").videos[0];
    assert.equal(commentCalls, 1);
    assert.equal(video.commentError, "조회 시간 초과");
    assert.equal(video.commentFetched, true);

    fail = false;
    settled = new Promise((resolve) => {
        settle = resolve;
    });
    repository.setContext("a", "needl", repoOptions);
    repository.scheduleCommentSearch();
    fake.fireLatest();
    await settled;
    assert.equal(commentCalls, 2);
    assert.equal(video.commentError, null);
    assert.equal(video.commentNorm, "needlehere");
});

test("R1-24: an index cut off by the page limit is marked separately from a channel read to its end", async () => {
    const root = loadModules();
    const limited = createRepo(root, {
        fetchJson: async (url) => {
            const page = Number(new URL(url).searchParams.get("page"));
            return { content: { data: makeVideos(30, page * 30), last: false } };
        },
    });
    limited.setContext("a", "needle", repoOptions);
    const cut = await limited.buildIndex("a");
    assert.equal(cut.complete, true);
    assert.equal(cut.limitReached, true);
    assert.equal(cut.videos.length, 60);

    const whole = createRepo(root, {
        fetchJson: async (url) => {
            const page = Number(new URL(url).searchParams.get("page"));
            return { content: { data: makeVideos(30, page * 30), last: page === 1 } };
        },
    });
    whole.setContext("a", "needle", repoOptions);
    const full = await whole.buildIndex("a");
    assert.equal(full.complete, true);
    assert.equal(full.limitReached, false);
});

// ---- page-level regressions -------------------------------------------------------------------------------

const openDoms = new Set();
test.afterEach(() => {
    for (const dom of openDoms) dom.window.close();
    openDoms.clear();
});

function createVideoSearchPage(chrome, { cards, extra = "" } = {}) {
    const html = [
        "<!doctype html><body><main id='app'><div id='wrap'>",
        "<section id='grid'>",
        cards ||
            [
                "<article><a href='/video/100'><strong>Existing 100</strong><span>1:00</span></a></article>",
                "<article><a href='/video/101'><strong>Existing 101</strong><span>1:00</span></a></article>",
            ].join(""),
        "</section>",
        extra,
        "</div></main></body>",
    ].join("");
    const dom = new JSDOM(html, {
        url: `https://chzzk.naver.com/${CHANNEL}/videos`,
        runScripts: "outside-only",
        pretendToBeVisual: true,
    });
    openDoms.add(dom);
    dom.window.chrome = chrome;
    const observers = new Set();
    const NativeObserver = dom.window.MutationObserver;
    dom.window.MutationObserver = class extends NativeObserver {
        constructor(callback) {
            super(callback);
            observers.add(this);
        }
    };
    const close = dom.window.close.bind(dom.window);
    dom.window.close = () => {
        for (const observer of observers) observer.disconnect();
        observers.clear();
        close();
    };
    dom.window.fetch = async () => {
        throw new Error("Unexpected network request in page test");
    };
    return dom;
}

async function loadPage(dom) {
    evalRepoScript(dom, "shared", "settings.js");
    evalRepoScript(dom, "shared", "data.js");
    evalRepoScript(dom, "content.js");
    evalRepoScript(dom, "shared", "vodTimeline.js");
    evalFeatureModules(dom, "videoSearch");
    evalRepoScript(dom, "features", "videoSearch.js");
    dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded", { bubbles: true }));
    await waitForAsyncCallbacks();
    await waitForAsyncCallbacks();
    await waitForCondition(() => getInput(dom));
}

const getInput = (dom) => dom.window.document.querySelector("#cheese-spanner-video-search-bar input");
const getStatus = (dom) => dom.window.document.querySelector("#cheese-spanner-video-search-bar .bcvs-status");

function typeQuery(dom, value) {
    const input = getInput(dom);
    input.value = value;
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

function changeOptions(chrome, values) {
    const changes = {};
    for (const [key, newValue] of Object.entries(values)) {
        changes[key] = { oldValue: chrome.testState.sync[key], newValue };
        chrome.testState.sync[key] = newValue;
    }
    for (const listener of [...chrome.testState.storageChangeListeners]) listener(changes, "sync");
}

test("channel search announces the current scope without replacing the input on an option change", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: true } });
    const dom = createVideoSearchPage(chrome);
    await loadPage(dom);
    const input = getInput(dom);
    input.focus();
    for (const enabled of [true, false, true]) {
        const expected = enabled ? "이 채널의 영상 제목·댓글 검색" : "이 채널의 영상 제목 검색";
        changeOptions(chrome, { videoSearchCommentEnabled: enabled });
        await waitForCondition(() => input.placeholder === expected);
        assert.equal(input.getAttribute("aria-label"), expected);
        assert.equal(dom.window.document.activeElement, input);
        assert.equal(getInput(dom), input);
    }
});

function jsonResponse(body) {
    return { ok: true, status: 200, json: async () => body };
}

function pageOf(url) {
    return new URL(String(url)).searchParams.get("page");
}

function addVideoTabs(dom) {
    const { document, history } = dom.window;
    const panel = document.getElementById("wrap");
    panel.id = "videos-PANEL";
    panel.insertAdjacentHTML(
        "afterbegin",
        '<div role="tablist"><button id="" role="tab">전체</button><button id="REPLAY" role="tab">지난 방송</button><button id="UPLOAD" role="tab">업로드한 영상</button></div>' +
            '<div role="tablist"><button id="LATEST" role="tab">최신순</button><button id="POPULAR" role="tab">인기순</button></div>'
    );
    return (type, sort = "LATEST", changeUrl = true) => {
        if (changeUrl) history.replaceState({}, "", "?sortType=" + sort + "&videoType=" + type + "&page=1");
        for (const tab of panel.querySelectorAll('[role="tab"]'))
            tab.setAttribute("aria-selected", String([type, sort].includes(tab.id)));
    };
}

test("video search follows the selected type and order and reuses only that list after an empty tab", async () => {
    const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
        extra: "<ol id='pages'><li><button>1</button></li></ol>",
    });
    const { document } = dom.window;
    const select = addVideoTabs(dom);
    select("");
    const grid = document.getElementById("grid");
    const pages = document.getElementById("pages");
    const calls = [];
    const replay = { videoNo: 101, videoTitle: "검색 지난 방송", videoType: "REPLAY" };
    const upload = { videoNo: 102, videoTitle: "검색 업로드", videoType: "UPLOAD" };
    const popular = { videoNo: 103, videoTitle: "검색 인기", videoType: "UPLOAD" };
    dom.window.fetch = async (url) => {
        const params = new URL(url).searchParams;
        const sort = params.get("sortType"),
            type = params.get("videoType");
        calls.push([type, sort]);
        const data = type === "REPLAY" ? [replay] : sort === "POPULAR" ? [popular, upload] : [replay, upload];
        return jsonResponse({ content: { data, last: true } });
    };
    await loadPage(dom);
    const shown = () =>
        [...document.querySelectorAll("#grid [data-bcvs-injected] a")].map((el) => el.getAttribute("href"));
    typeQuery(dom, "검색");
    await waitForCondition(() => shown().length === 2);
    select("UPLOAD");
    // React updates the selected tab before the previous grid is replaced.
    await Promise.resolve();
    assert.equal(getStatus(dom)?.textContent, "", "do not paint the old count on a different tab");
    assert.deepEqual(shown(), []);
    await waitForCondition(() => shown().length === 1);
    assert.deepEqual(shown(), ["/video/102"]);
    assert.equal(getStatus(dom).textContent, "1 / 1 (검색 완료)");
    select("UPLOAD", "POPULAR", false);
    await waitForCondition(() => shown()[0] === "/video/103");
    assert.deepEqual(shown(), ["/video/103", "/video/102"]);
    select("REPLAY");
    grid.remove();
    await waitForCondition(() => !getStatus(dom)?.textContent);
    assert.equal(pages.hasAttribute("data-bcvs-hide"), false);
    assert.equal(grid.querySelector("[data-bcvs-injected],[data-bcvs-hide]"), null);
    pages.before(grid);
    await waitForCondition(() => shown()[0] === "/video/101");
    assert.equal(getInput(dom).value, "검색");
    select("");
    await waitForCondition(() => shown().length === 2);
    assert.deepEqual(shown(), ["/video/101", "/video/102"]);
    assert.deepEqual(calls, [
        [null, "LATEST"],
        ["UPLOAD", "LATEST"],
        ["UPLOAD", "POPULAR"],
        ["REPLAY", "LATEST"],
    ]);
    typeQuery(dom, "");
    assert.equal(getStatus(dom).textContent, "2개");
    select("UPLOAD");
    await waitForCondition(() => getStatus(dom)?.textContent === "1개");
    assert.equal(calls.length, 4);
});

test("an old channel list arriving after an upload switch cannot overwrite its results or meter", async () => {
    const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }));
    const select = addVideoTabs(dom);
    select("");
    let finish, signal;
    dom.window.fetch = async (url, init) => {
        if (new URL(url).searchParams.get("videoType") === "UPLOAD")
            return jsonResponse({
                content: { data: [{ videoNo: 121, videoTitle: "video upload", videoType: "UPLOAD" }], last: true },
            });
        signal = init.signal;
        return new Promise((resolve) => {
            finish = () =>
                resolve(
                    jsonResponse({
                        content: {
                            data: [{ videoNo: 122, videoTitle: "video replay", videoType: "REPLAY" }],
                            last: true,
                        },
                    })
                );
        });
    };
    await loadPage(dom);
    typeQuery(dom, "video");
    await waitForCondition(() => finish);
    select("UPLOAD");
    await waitForCondition(() => dom.window.document.querySelector('[data-bcvs-injected] a[href="/video/121"]'));
    assert.equal(signal.aborted, true);
    finish();
    await waitForAsyncCallbacks();
    assert.equal(getStatus(dom).textContent, "1 / 1 (검색 완료)");
    assert.equal(dom.window.document.querySelector('[data-bcvs-injected] a[href="/video/122"]'), null);
});

test("a native page outside the index still displays the matching video and restores the original page", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome, {
        extra: "<ol id='pages'><li><button>6</button></li></ol>",
    });
    const { document } = dom.window;
    dom.window.fetch = async () =>
        jsonResponse({ content: { data: [{ videoNo: 200, videoTitle: "찾던 방송 100%" }], last: false } });
    await loadPage(dom);
    typeQuery(dom, "찾던");
    await waitForCondition(() => getStatus(dom).textContent.includes("1 / 1"));
    const result = document.querySelector('#grid > [data-bcvs-injected] a[href="/video/200"]');
    assert.equal(result?.querySelector("strong")?.textContent, "찾던 방송 100%");
    assert.equal(document.getElementById("pages").getAttribute("data-bcvs-hide"), "1");
    typeQuery(dom, "");
    assert.equal(document.querySelector("[data-bcvs-injected], [data-bcvs-hide]"), null);
    assert.equal(document.querySelector("#grid strong").textContent, "Existing 100");
});

test("search mounts on a single native video and leaves video links outside the videos panel alone", async () => {
    const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
        cards: "<article><a href='/video/100'><strong>단독 방송</strong></a></article>",
    });
    const { document } = dom.window;
    document.getElementById("wrap").id = "videos-PANEL";
    document
        .querySelector("main")
        .insertAdjacentHTML("afterbegin", "<aside><a href='/video/900'>추천 영상</a></aside>");
    dom.window.fetch = async () =>
        jsonResponse({ content: { data: [{ videoNo: 100, videoTitle: "단독 방송" }], last: true } });
    await loadPage(dom);
    typeQuery(dom, "단독");
    await waitForCondition(() => getStatus(dom).textContent === "1 / 1 (검색 완료)");
    assert.equal(document.querySelector("[data-bcvs-grid]")?.id, "grid");
    assert.equal(document.querySelector("#grid > [data-bcvs-injected] strong")?.textContent, "단독 방송");
    assert.equal(document.querySelector("aside").closest("[data-bcvs-hide]"), null);
});

test("a card with its title beside the thumbnail link still shows the matched title", async () => {
    const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
        cards: "<article><a href='/video/100'><img></a><strong>화면의 제목</strong></article>",
    });
    dom.window.fetch = async () =>
        jsonResponse({
            content: {
                data: [
                    { videoNo: 100, videoTitle: "화면의 제목" },
                    { videoNo: 200, videoTitle: "찾던 제목" },
                ],
                last: true,
            },
        });
    await loadPage(dom);
    typeQuery(dom, "찾던");
    await waitForCondition(() => getStatus(dom).textContent === "1 / 2 (검색 완료)");
    const result = dom.window.document.querySelector("#grid > [data-bcvs-injected]");
    assert.equal(result?.querySelector("strong")?.textContent, "찾던 제목");
    assert.equal(result.querySelector("a").getAttribute("href"), "/video/200");
});

test("an unindexed single card supplies a sibling title layout without borrowing its views or needing tag links", async () => {
    const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
        cards: "<article><a href='/video/999'><img></a><strong>원본</strong><span>777회</span></article>",
    });
    dom.window.fetch = async () =>
        jsonResponse({
            content: {
                data: [
                    { videoNo: 200, videoTitle: "검색 1", readCount: 12, tags: ["A&B", "두 번째"] },
                    { videoNo: 201, videoTitle: "검색 2" },
                ],
                last: true,
            },
        });
    await loadPage(dom);
    typeQuery(dom, "검색");
    const { document } = dom.window;
    await waitForCondition(() => document.querySelectorAll("#grid > [data-bcvs-injected]").length === 2);
    const [first, second] = document.querySelectorAll("#grid > [data-bcvs-injected]");
    assert.equal(first.querySelector("strong").textContent, "검색 1");
    assert.equal(first.querySelector("a").getAttribute("href"), "/video/200");
    assert.equal(first.querySelector("span").textContent, "조회수 12회");
    assert.deepEqual(
        Array.from(first.querySelectorAll('a[href^="/videos?"]'), (link) => [
            link.textContent,
            new URL(link.href).searchParams.get("tags"),
        ]),
        [
            ["A&B", "A&B"],
            ["두 번째", "두 번째"],
        ]
    );
    assert.equal(second.querySelector("span").textContent, "");
    assert.equal(second.querySelector('a[href^="/videos?"]'), null);
    typeQuery(dom, "");
    assert.equal(document.querySelector("#grid article span").textContent, "777회");
});

for (const title of ["777회", "조회수 12회"]) {
    test(`a title reading ${title} stays a title when the template has no separate view counter`, async () => {
        const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
            cards: `<article><a href='/video/999'><strong>${title}</strong></a></article>`,
        });
        dom.window.fetch = async () =>
            jsonResponse({ content: { data: [{ videoNo: 200, videoTitle: title, readCount: 56 }], last: true } });
        await loadPage(dom);
        typeQuery(dom, title);
        await waitForCondition(() => dom.window.document.querySelector("[data-bcvs-injected] strong"));
        assert.equal(dom.window.document.querySelector("[data-bcvs-injected] strong").textContent, title);
    });
}

for (const templateHasDate of [true, false]) {
    test(`a date-shaped title stays intact with ${templateHasDate ? "a" : "no"} native date`, async () => {
        const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
            cards: `<article><a href='/video/999' class='_title_fixture'>12.03</a>${templateHasDate ? "<span class='date'>1일 전</span>" : ""}</article>`,
        });
        dom.window.fetch = async () =>
            jsonResponse({
                content: {
                    data: [{ videoNo: 200, videoTitle: "11.02", publishDate: "2026-09-09 10:00:00" }],
                    last: true,
                },
            });
        await loadPage(dom);
        typeQuery(dom, "11.02");
        const { document } = dom.window;
        await waitForCondition(() => document.querySelector("[data-bcvs-injected]"));
        const result = document.querySelector("[data-bcvs-injected]");
        assert.equal(result.querySelector("a").textContent, "11.02");
        assert.equal(result.querySelector(".date")?.textContent, templateHasDate ? "26.09.09" : undefined);
    });
}

for (const title of ["00:30", "1만회 시청된 라이브"]) {
    test(`a template title reading ${title} cannot replace or remove the result link`, async () => {
        const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
            cards: `<article><a class='_title_fixture' href='/video/999'>${title}</a></article>`,
        });
        dom.window.fetch = async () =>
            jsonResponse({
                content: { data: [{ videoNo: 200, videoTitle: "검색 대상 방송", duration: 125 }], last: true },
            });
        await loadPage(dom);
        typeQuery(dom, "검색 대상");
        const result = () => dom.window.document.querySelector("[data-bcvs-injected]");
        await waitForCondition(result);
        assert.equal(result().querySelector("a[href='/video/200']")?.textContent, "검색 대상 방송");
    });
}

test("real duration and live-view labels update independently of the title and each other", async () => {
    const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
        cards: [
            "<article><span class='pv'>1만회 시청된 라이브</span><span class='pv'>1만회 시청된 라이브</span>",
            "<a class='_title_fixture' href='/video/999'><span>00:30</span></a><span class='duration'>0:45</span></article>",
        ].join(""),
    });
    dom.window.fetch = async () =>
        jsonResponse({
            content: {
                data: [
                    { videoNo: 200, videoTitle: "검색 A", duration: 125, livePv: 20000 },
                    { videoNo: 201, videoTitle: "검색 B", duration: 90, livePv: 0 },
                ],
                last: true,
            },
        });
    await loadPage(dom);
    typeQuery(dom, "검색");
    const { document } = dom.window;
    await waitForCondition(() => document.querySelectorAll("[data-bcvs-injected]").length === 2);
    const [first, second] = document.querySelectorAll("[data-bcvs-injected]");
    assert.equal(first.querySelector("a[href='/video/200']")?.textContent, "검색 A");
    assert.equal(second.querySelector("a[href='/video/201']")?.textContent, "검색 B");
    assert.equal(first.querySelector(".duration").textContent, "2:05");
    assert.equal(second.querySelector(".duration").textContent, "1:30");
    assert.deepEqual(
        Array.from(first.querySelectorAll(".pv"), (el) => el.textContent),
        ["2만회 시청된 라이브", "2만회 시청된 라이브"]
    );
    assert.equal(second.querySelector(".pv"), null);
});

test("result cards use the matched video's tags and do not label an upload as a replay", async () => {
    const dom = createVideoSearchPage(createFakeChrome({ sync: { videoSearchCommentEnabled: false } }), {
        cards: [
            "<article><a href='/video/100'><img><span class='_badge_fixture'><em>다시보기</em></span></a>",
            "<a class='_title_fixture' href='/video/100'>원본<span class='blind'>동영상 엔드로 이동</span></a>",
            "<div><a href='/videos?tags=원본'><span>원본</span></a></div></article>",
            "<article><a href='/video/101'><strong>다른 원본</strong></a></article>",
        ].join(""),
    });
    const { document } = dom.window;
    dom.window.fetch = async () =>
        jsonResponse({
            content: {
                data: [
                    { videoNo: 100, videoTitle: "원본", videoType: "REPLAY", tags: ["원본"] },
                    { videoNo: 200, videoTitle: "검색 결과", videoType: "UPLOAD", tags: ["새 태그", "A&B"] },
                    { videoNo: 300, videoTitle: "검색 결과 둘", videoType: "REPLAY", tags: [] },
                ],
                last: true,
            },
        });
    await loadPage(dom);
    typeQuery(dom, "검색");
    await waitForCondition(() => document.querySelectorAll("[data-bcvs-injected]").length === 2);
    const [upload, replay] = document.querySelectorAll("[data-bcvs-injected]");
    const tags = (card) =>
        Array.from(card.querySelectorAll('a[href^="/videos?"]'), (link) => [
            link.textContent,
            new URL(link.href).searchParams.get("tags"),
        ]);
    assert.deepEqual(tags(upload), [
        ["새 태그", "새 태그"],
        ["A&B", "A&B"],
    ]);
    assert.deepEqual(tags(replay), []);
    assert.equal(upload.querySelector("em"), null);
    assert.equal(replay.querySelector("em")?.textContent, "다시보기");
    assert.equal(upload.querySelector("a._title_fixture")?.textContent, "검색 결과");
});

test("numbered channel pages still find later titles after short or unsearchable pages", async () => {
    const root = loadModules();
    const pages = [];
    const rows = [
        [{ videoNo: 100 }],
        [{ videoNo: 200, videoTitle: "중간" }],
        [{ videoNo: 300, videoTitle: "찾던 방송" }],
    ];
    const repository = createRepo(root, {
        fetchJson: async (url) => {
            const page = Number(pageOf(url));
            pages.push(page);
            return { code: 200, content: { page, totalPages: rows.length, data: rows[page] } };
        },
    });
    repository.setContext(CHANNEL, "찾던", { ...repoOptions, videoSearchMaxPages: 5 });
    const entry = await repository.buildIndex(CHANNEL);
    assert.deepEqual(pages, [0, 1, 2]);
    assert.deepEqual(
        Array.from(root.videoSearchModel.filterVideosByNormalizedQuery(entry.videos, "찾던"), (v) => v.videoNo),
        ["300"]
    );
    assert.equal(entry.complete, true);
    assert.equal(entry.limitReached, false);
});

test("without page metadata a full raw page keeps the next page searchable and a malformed reply can be retried", async () => {
    const root = loadModules();
    const pages = [];
    let retry = false;
    const repository = createRepo(root, {
        fetchJson: async (url) => {
            const page = Number(pageOf(url));
            pages.push(page);
            if (page === 0) return { content: { data: [...makeVideos(29), null] } };
            return retry
                ? { content: { data: [{ videoNo: 300, videoTitle: "찾던 방송" }] } }
                : { code: 200, content: null };
        },
    });
    repository.setContext(CHANNEL, "찾던", repoOptions);
    const partial = await repository.buildIndex(CHANNEL);
    assert.equal(partial.videos.length, 29);
    assert.equal(partial.complete, false);
    assert.ok(partial.error);
    retry = true;
    const complete = await repository.buildIndex(CHANNEL);
    assert.deepEqual(pages, [0, 1, 0, 1]);
    assert.equal(complete.complete, true);
    assert.equal(complete.videos.at(-1).title, "찾던 방송");
});

test("R1-24: a later index page failure is shown as a partial lookup, not a complete result", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchMaxPages: 3 } });
    const dom = createVideoSearchPage(chrome);
    const pages = [];
    dom.window.fetch = async (url) => {
        pages.push(pageOf(url));
        if (pageOf(url) === "1") return { ok: false, status: 429, json: async () => ({}) };
        return jsonResponse({ content: { data: makeVideos(30), last: false } });
    };
    await loadPage(dom);
    typeQuery(dom, "old title");
    await waitForCondition(() => pages.includes("1"));
    await waitForCondition(() => getStatus(dom).textContent.includes("일부 조회 실패"));
    assert.equal(getStatus(dom).textContent, "0 / 30 (일부 조회 실패)");
});

test("R1-24: an index stopped by the page limit says so instead of reading as the whole channel", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    dom.window.fetch = async () => jsonResponse({ content: { data: makeVideos(30), last: false } });
    await loadPage(dom);
    typeQuery(dom, "old title");
    await waitForCondition(() => getStatus(dom).textContent.startsWith("0 / 30"));
    assert.equal(getStatus(dom).textContent, "0 / 30 (조회 상한까지)");
});

test("the comment page limit differs from a complete 30-row page, title matches and a retried page error", async () => {
    const chrome = createFakeChrome({
        sync: { videoSearchCommentDelayMs: 0, videoSearchCommentMaxPagesPerVideo: 1 },
    });
    const dom = createVideoSearchPage(chrome);
    const requests = [];
    let failSecond = true;
    dom.window.fetch = async (url) => {
        if (String(url).includes("/videos?")) {
            return jsonResponse({
                content: {
                    data: [
                        { videoNo: 100, videoTitle: "원본 영상" },
                        { videoNo: 101, videoTitle: "정확히 한 쪽" },
                        { videoNo: 102, videoTitle: "비활성", commentActive: false },
                    ],
                    last: true,
                },
            });
        }
        const { pathname, searchParams } = new URL(url);
        const id = pathname.split("/").at(-2);
        const offset = Number(searchParams.get("offset"));
        requests.push([id, offset]);
        if (offset && failSecond) return { ok: false, status: 503 };
        const data = Array.from({ length: offset ? 1 : 30 }, (_, index) => ({
            comment: { commentId: offset + index + 1, content: offset ? "마지막표본" : "앞쪽" },
        }));
        const next = id === "100" && !offset ? 30 : null;
        return jsonResponse({ content: { comments: { data, page: { next }, totalCount: id === "100" ? 31 : 30 } } });
    };
    await loadPage(dom);
    const status = () => getStatus(dom).textContent;
    typeQuery(dom, "마지막표본");
    await waitForCondition(() => requests.length === 2 && !status().includes("검색 중") && /상한|완료/.test(status()));
    assert.equal(status(), "0 / 3 (댓글 조회 상한까지)");
    assert.deepEqual(requests, [
        ["100", 0],
        ["101", 0],
    ]);
    typeQuery(dom, "원본");
    await waitForCondition(() => status() === "1 / 3 (검색 완료)");
    typeQuery(dom, "마지막표본");
    await waitForCondition(() => status() === "0 / 3 (댓글 조회 상한까지)");
    assert.equal(requests.length, 2, "fresh, limited results remain usable until the page limit changes");

    changeOptions(chrome, { videoSearchCommentMaxPagesPerVideo: 2 });
    await waitForCondition(() => status() === "0 / 3 (댓글 1개 조회 실패)");
    failSecond = false;
    typeQuery(dom, "마지막");
    await waitForCondition(() => status() === "1 / 3 (검색 완료)");
    assert.deepEqual(
        requests.filter(([id]) => id === "100").map(([, offset]) => offset),
        [0, 0, 30, 0, 30]
    );
    assert.equal(
        requests.some(([id]) => id === "102"),
        false
    );
});

test("R1-24: failed comment lookups are counted in the status", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    let commentCalls = 0;
    dom.window.fetch = async (url) => {
        if (String(url).includes("/videos?")) {
            return jsonResponse({ content: { data: makeVideos(2), last: true } });
        }
        commentCalls++;
        return { ok: false, status: 500, json: async () => ({}) };
    };
    await loadPage(dom);
    typeQuery(dom, "needle");
    await waitForCondition(() => commentCalls === 2);
    await waitForCondition(() => getStatus(dom).textContent === "0 / 2 (댓글 2개 조회 실패)");
    assert.equal(getStatus(dom).textContent, "0 / 2 (댓글 2개 조회 실패)");
});

test("video and comment page limits both appear when the same search reaches them together", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    dom.window.fetch = async (url) =>
        String(url).includes("/videos?")
            ? jsonResponse({ content: { data: makeVideos(1), page: 0, totalPages: 2 } })
            : jsonResponse({
                  content: { comments: { data: [{ comment: { content: "matched" } }], page: { next: 99 } } },
              });
    await loadPage(dom);
    typeQuery(dom, "matched");
    await waitForCondition(
        () => getStatus(dom).textContent.startsWith("1 / 1") && !getStatus(dom).textContent.includes("검색 중")
    );
    assert.equal(getStatus(dom).textContent, "1 / 1 (영상·댓글 조회 상한까지)");
    changeOptions(chrome, { videoSearchCommentEnabled: false });
    await waitForCondition(() => getStatus(dom).textContent === "0 / 1 (조회 상한까지)");
});

test("search completion waits for the current query's comment delay and clears with the query", async () => {
    const commentDelay = 3333;
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: commentDelay } });
    const dom = createVideoSearchPage(chrome);
    const setTimeout = dom.window.setTimeout.bind(dom.window);
    const clearTimeout = dom.window.clearTimeout.bind(dom.window);
    let startComments;
    dom.window.setTimeout = (callback, delay, ...args) => {
        if (delay !== commentDelay) return setTimeout(callback, delay, ...args);
        startComments = callback;
        return -1;
    };
    dom.window.clearTimeout = (id) => {
        if (id === -1) startComments = null;
        else clearTimeout(id);
    };
    let commentCalls = 0;
    dom.window.fetch = async (url) => {
        if (String(url).includes("/videos?")) {
            return jsonResponse({ content: { data: makeVideos(1), last: true } });
        }
        commentCalls++;
        return jsonResponse({ content: { comments: { data: [{ comment: { content: "needle comment" } }] } } });
    };
    await loadPage(dom);
    typeQuery(dom, "needle");
    await waitForCondition(() => getStatus(dom).textContent.startsWith("0 / 1"));
    assert.doesNotMatch(getStatus(dom).textContent, /검색 완료/);
    assert.equal(commentCalls, 0);

    startComments();
    await waitForCondition(() => getStatus(dom).textContent === "1 / 1 (검색 완료)");
    assert.equal(commentCalls, 1);

    typeQuery(dom, "another query");
    assert.doesNotMatch(getStatus(dom).textContent, /검색 완료/);
    typeQuery(dom, "");
    assert.equal(startComments, null);
    assert.equal(getStatus(dom).textContent, "1개");
});

test("expanding the video page limit checks the added comments before showing completion", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    let releaseComment;
    dom.window.fetch = async (url) => {
        if (String(url).includes("/videos?")) {
            const page = Number(pageOf(url));
            const data = [{ videoNo: String(100 + page), videoTitle: page === 0 ? "needle" : "Another video" }];
            return jsonResponse({ content: { page, totalPages: 2, data } });
        }
        return new Promise((resolve) => {
            releaseComment = () =>
                resolve(
                    jsonResponse({ content: { comments: { data: [{ comment: { content: "needle comment" } }] } } })
                );
        });
    };
    await loadPage(dom);
    typeQuery(dom, "needle");
    await waitForCondition(() => getStatus(dom).textContent === "1 / 1 (조회 상한까지)");

    changeOptions(chrome, { videoSearchMaxPages: 2 });
    await waitForCondition(() => releaseComment);
    assert.match(getStatus(dom).textContent, /1 \/ 2 \(댓글 검색 중/);
    releaseComment();
    await waitForCondition(() => getStatus(dom).textContent === "2 / 2 (검색 완료)");
});

test("R1-C5: turning comment search off stops cached comments from matching", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    const { document } = dom.window;
    dom.window.fetch = async (url) => {
        if (String(url).includes("/videos?")) {
            return jsonResponse({
                content: {
                    data: [
                        { videoNo: "100", videoTitle: "Existing 100" },
                        { videoNo: "200", videoTitle: "plain title" },
                    ],
                    last: true,
                },
            });
        }
        return jsonResponse({ content: { comments: { data: [{ comment: { content: "needle comment" } }] } } });
    };
    await loadPage(dom);
    typeQuery(dom, "needle");
    await waitForCondition(() => getStatus(dom).textContent === "2 / 2 (검색 완료)");
    await waitForCondition(() => document.querySelectorAll('[data-bcvs-injected="1"]').length === 2);

    changeOptions(chrome, { videoSearchCommentEnabled: false });
    await waitForCondition(() => getStatus(dom).textContent === "0 / 2 (검색 완료)");
    await waitForCondition(() => document.querySelectorAll('[data-bcvs-injected="1"]').length === 0);

    // Re-enabling uses the still valid cache again.
    changeOptions(chrome, { videoSearchCommentEnabled: true });
    await waitForCondition(() => getStatus(dom).textContent === "2 / 2 (검색 완료)");
});

test("R2-122: a whitespace-only query keeps the original list and page buttons", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchMaxPages: 3 } });
    const pagination = "<div id='pages'><ol><li><button>1</button></li><li><button>2</button></li></ol></div>";
    const dom = createVideoSearchPage(chrome, { extra: pagination });
    const { document } = dom.window;
    const pages = [];
    dom.window.fetch = async (url, init = {}) => {
        pages.push(pageOf(url));
        if (pageOf(url) === "0") {
            return jsonResponse({
                content: { data: [{ videoNo: "100", videoTitle: "Existing 100" }, ...makeVideos(29)], last: false },
            });
        }
        return new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
                once: true,
            });
        });
    };
    await loadPage(dom);
    typeQuery(dom, "zzz");
    await waitForCondition(() => pages.includes("1"));
    await waitForAsyncCallbacks();
    getInput(dom).dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(getInput(dom).value, "");
    assert.equal(getStatus(dom).textContent, "", "a cancelled partial page is not the total");
    typeQuery(dom, " ");
    await waitForAsyncCallbacks();

    assert.equal(document.querySelectorAll('[data-bcvs-injected="1"]').length, 0);
    assert.equal(document.querySelectorAll('#grid > [data-bcvs-hide="1"]').length, 0);
    assert.equal(document.getElementById("pages").hasAttribute("data-bcvs-hide"), false);
    assert.equal(getStatus(dom).textContent, "");
});

test("R2-123: a result card without its own thumbnail, duration or date keeps none of the template's", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchMaxPages: 1 } });
    const cards = [
        "<article><a href='/video/100'><img src='https://example.com/template-thumb.jpg' srcset='https://example.com/template-thumb.jpg 2x' alt=''>",
        "<strong>Existing 100</strong><span class='dur'>1:23:45</span><span class='date'>24.05.01</span></a></article>",
        "<article><a href='/video/101'><strong>Existing 101</strong><span>1:00</span></a></article>",
    ].join("");
    const dom = createVideoSearchPage(chrome, { cards });
    const { document } = dom.window;
    dom.window.fetch = async () =>
        jsonResponse({
            content: {
                data: [
                    {
                        videoNo: "100",
                        videoTitle: "Existing 100",
                        duration: 5025,
                        publishDate: "2024-05-01 10:00:00",
                        thumbnailImageUrl: "https://example.com/template-thumb.jpg",
                    },
                    {
                        videoNo: "200",
                        videoTitle: "needle video",
                        thumbnailImageUrl: null,
                        duration: null,
                        publishDate: "",
                    },
                    {
                        videoNo: "300",
                        videoTitle: "needle known",
                        duration: 65,
                        publishDate: "2025-01-02 10:00:00",
                        thumbnailImageUrl: "https://nng-phinf.pstatic.net/300.jpg",
                    },
                ],
                last: true,
            },
        });
    await loadPage(dom);
    typeQuery(dom, "needle");
    await waitForCondition(() => document.querySelectorAll('[data-bcvs-injected="1"]').length === 2);

    const missing = document.querySelector('[data-bcvs-injected="1"] a[href="/video/200"]').closest("article");
    const img = missing.querySelector("img");
    assert.equal(img.hasAttribute("src"), false);
    assert.equal(img.hasAttribute("srcset"), false);
    assert.equal(img.style.visibility, "hidden");
    assert.equal(missing.querySelector(".dur").textContent, "");
    assert.equal(missing.querySelector(".date").textContent, "");
    assert.equal(missing.textContent.includes("1:23:45"), false);
    assert.equal(missing.textContent.includes("24.05.01"), false);

    // Contrast: observed values still replace the template's.
    const known = document.querySelector('[data-bcvs-injected="1"] a[href="/video/300"]').closest("article");
    assert.equal(known.querySelector("img").getAttribute("src"), "https://nng-phinf.pstatic.net/300.jpg");
    assert.equal(known.querySelector(".dur").textContent, "1:05");
    assert.equal(known.querySelector(".dur").style.visibility, "");
    assert.equal(known.querySelector(".date").textContent, "25.01.02");
});

for (const capacity of [5, 30]) {
    test(`index progress preserves focused results and updates remaining count with ${capacity} first-page hits`, async () => {
        const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchRenderBatchSize: 10 } });
        const dom = createVideoSearchPage(chrome);
        const { document } = dom.window;
        let resolveNext;
        const next = new Promise((resolve) => {
            resolveNext = resolve;
        });
        dom.window.fetch = async (url) => {
            const page = Number(pageOf(url));
            if (page) await next;
            const data = page
                ? makeVideos(30, 30, capacity === 5 ? "다른 제목" : "일치")
                : [...makeVideos(capacity, 0, "일치"), ...makeVideos(30 - capacity, capacity, "다른 제목")];
            return jsonResponse({ content: { page, totalPages: 2, data } });
        };
        await loadPage(dom);
        // Let the first progress notification pass the view's throttle without waiting on a timer.
        const now = dom.window.performance.now.bind(dom.window.performance);
        dom.window.performance.now = () => now() + 1000;
        typeQuery(dom, "일치");
        const first = () => document.querySelector('#grid [data-bcvs-injected] a[href="/video/1000"]');
        await waitForCondition(first);
        const link = first();
        link.focus();
        const more = document.querySelector("[data-bcvs-load-more] button");
        resolveNext();
        await waitForCondition(() => getStatus(dom).textContent.includes("검색 완료"));
        assert.equal(first(), link);
        assert.equal(document.activeElement, link);
        if (capacity === 5) {
            assert.equal(document.querySelectorAll("[data-bcvs-injected]").length, 5);
            assert.equal(document.querySelector("[data-bcvs-load-more]"), null);
        } else {
            assert.equal(document.querySelector("[data-bcvs-load-more] button"), more);
            assert.match(more.textContent, /50개/);
            more.focus();
            more.click();
            assert.equal(document.activeElement.getAttribute("href"), "/video/1010");
            assert.equal(first(), link);
            assert.equal(document.querySelectorAll("[data-bcvs-injected]").length, 20);
            assert.match(document.querySelector("[data-bcvs-load-more] button").textContent, /40개/);
        }
    });
}

test("new native items and a replaced result link do not detach the other focused match", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false } });
    const dom = createVideoSearchPage(chrome);
    const { document } = dom.window;
    dom.window.fetch = async () => jsonResponse({ content: { last: true, data: makeVideos(4, 0, "일치") } });
    await loadPage(dom);
    typeQuery(dom, "일치");
    const links = () => [...document.querySelectorAll("#grid [data-bcvs-injected] a")];
    await waitForCondition(() => links().length === 4);
    const [first, second, third] = links();
    third.focus();
    second.href = "/video/7777";
    const grid = document.getElementById("grid");
    const native = grid.querySelector("article:not([data-bcvs-injected])");
    grid.prepend(native);
    grid.insertBefore(native.cloneNode(true), third.closest("article"));
    await waitForCondition(() => !second.isConnected);
    assert.deepEqual(
        links().map((a) => a.getAttribute("href")),
        ["/video/1000", "/video/1001", "/video/1002", "/video/1003"]
    );
    assert.equal(links()[0], first);
    assert.equal(links()[2], third);
    assert.equal(document.activeElement, third);
});

test("a replaced load-more button works after the visible query changes and only the current control can expand", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchRenderBatchSize: 10 } });
    const dom = createVideoSearchPage(chrome);
    const { document } = dom.window;
    const data = [...makeVideos(20, 0, "영상 일치"), ...makeVideos(10, 20, "영상 나머지")];
    dom.window.fetch = async () => jsonResponse({ content: { last: true, data } });
    await loadPage(dom);
    typeQuery(dom, "영상");
    const more = () => document.querySelector("[data-bcvs-load-more] button");
    const count = () => document.querySelectorAll("#grid [data-bcvs-injected]").length;
    await waitForCondition(() => more()?.textContent.includes("20개"));
    const old = more();
    old.replaceWith(old.cloneNode(true));
    typeQuery(dom, "일치");
    assert.match(more().textContent, /10개/);
    old.click();
    assert.equal(count(), 10, "a detached button must not expand its former results");
    more().focus();
    more().click();
    assert.equal(count(), 20);
    assert.equal(more(), null);
    assert.equal(document.activeElement.getAttribute("href"), "/video/1010");
});

test("only one title search runs per input and an independent sidebar does not scan or announce results", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false } });
    const dom = createVideoSearchPage(chrome);
    const { document, Array: PageArray } = dom.window;
    addVideoTabs(dom)("");
    const sidebar = document.createElement("aside");
    sidebar.id = "sidebar";
    document.body.prepend(sidebar);
    dom.window.fetch = async () => jsonResponse({ content: { last: true, data: makeVideos(20, 0, "영상 일치") } });
    await loadPage(dom);
    typeQuery(dom, "영상");
    await waitForCondition(() => getStatus(dom).textContent.includes("검색 완료"));
    const nativeFilter = PageArray.prototype.filter;
    let searches = 0;
    PageArray.prototype.filter = function (...args) {
        if (this.length === 20 && this[0]?.titleNorm) searches++;
        return nativeFilter.apply(this, args);
    };
    typeQuery(dom, "일치");
    assert.equal(searches, 1, "status and results use the same matches");
    const status = getStatus(dom);
    const text = status.firstChild;
    const first = document.querySelector("#grid [data-bcvs-injected] a");
    first.focus();
    sidebar.append(document.createElement("button"));
    // One throttled mount period and a frame must pass without resubmitting the unchanged search.
    await new Promise((resolve) => setTimeout(resolve, 280));
    assert.equal(searches, 1);
    assert.equal(status.firstChild, text, "no repeat aria-live announcement");
    assert.equal(document.activeElement, first);
    sidebar.replaceChildren(document.createElement("a"));
    const copy = document.querySelector("#grid article:not([data-bcvs-injected])").cloneNode(true);
    copy.removeAttribute("data-bcvs-hide");
    document.getElementById("grid").append(copy);
    await waitForCondition(() => copy.hasAttribute("data-bcvs-hide"));
    assert.ok(searches > 1, "a mixed batch still refreshes the native grid");
    assert.equal(status.firstChild, text);
    PageArray.prototype.filter = nativeFilter;
});

function limitedIndexFetch(dom, pages) {
    dom.window.fetch = async (url) => {
        const page = pageOf(url);
        pages.push(page);
        return jsonResponse({
            content: { data: makeVideos(30, Number(page) * 30, "needle"), last: page === "4" },
        });
    };
}

test("R2-124: a page limit changed while the feature is off still invalidates the cached index", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    const pages = [];
    limitedIndexFetch(dom, pages);
    await loadPage(dom);
    typeQuery(dom, "needle");
    await waitForCondition(() => getStatus(dom).textContent.startsWith("30 / 30"));

    changeOptions(chrome, { videoSearchEnabled: false });
    await waitForCondition(() => !getInput(dom));
    changeOptions(chrome, { videoSearchMaxPages: 2 });
    changeOptions(chrome, { videoSearchEnabled: true });
    await waitForCondition(() => getInput(dom));
    typeQuery(dom, "needle");
    await waitForCondition(() => getStatus(dom).textContent.startsWith("60 / 60"));
    assert.deepEqual(pages, ["0", "0", "1"]);
});

test("R2-124: a page limit changed on another channel tab still invalidates the cached index", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    const pages = [];
    limitedIndexFetch(dom, pages);
    await loadPage(dom);
    typeQuery(dom, "needle");
    await waitForCondition(() => getStatus(dom).textContent.startsWith("30 / 30"));

    dom.window.history.pushState({}, "", `/${CHANNEL}`);
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    await waitForCondition(() => !getInput(dom));
    changeOptions(chrome, { videoSearchMaxPages: 2 });
    dom.window.history.pushState({}, "", `/${CHANNEL}/videos`);
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    await waitForCondition(() => getInput(dom));
    typeQuery(dom, "needle");
    await waitForCondition(() => getStatus(dom).textContent.startsWith("60 / 60"));
    assert.deepEqual(pages, ["0", "0", "1"]);
});

test("rebuilding a partial channel index replaces changed titles and removes unavailable videos", async () => {
    const root = loadModules();
    let retry = false;
    const repository = createRepo(root, {
        fetchJson: async (url) => {
            if (retry) return { content: { data: makeVideos(1, 0, "갱신"), last: true } };
            if (pageOf(url) === "1") throw new Error("page two failed");
            return { content: { data: makeVideos(30, 0, "이전"), last: false } };
        },
    });
    repository.setContext(CHANNEL, "검색", repoOptions);
    const partial = await repository.buildIndex(CHANNEL);
    assert.equal(partial.videos.length, 30);
    assert.equal(partial.complete, false);
    retry = true;
    const recovered = await repository.buildIndex(CHANNEL);
    assert.equal(recovered.complete, true);
    assert.deepEqual(
        Array.from(recovered.videos, (video) => [video.videoNo, video.title]),
        [["1000", "갱신 0"]]
    );
});

test("video comment search retries malformed pages and follows a short page's explicit next offset", async () => {
    const fake = createFakeTimers();
    const root = loadModules(fake.globals);
    let malformed = true;
    let settle;
    const offsets = [];
    const repository = createRepo(root, {
        fetchJson: async () => ({ content: { data: makeVideos(1), last: true } }),
        fetchChzzkCommentPage: async ({ offset }) => {
            offsets.push(offset);
            if (malformed) return { comments: { data: "invalid" } };
            const content = offset === 0 ? "처음" : "바늘";
            return { comments: { data: [{ comment: { content } }], page: { next: offset === 0 ? 17 : null } } };
        },
        onCommentProgress: (progress) => progress?.force && settle(),
    });
    repository.setContext(CHANNEL, "바늘", { ...repoOptions, videoSearchCommentMaxPagesPerVideo: 3 });
    await repository.buildIndex(CHANNEL);
    const video = repository.getIndex(CHANNEL).videos[0];
    async function search() {
        const finished = new Promise((resolve) => {
            settle = resolve;
        });
        repository.scheduleCommentSearch();
        fake.fireLatest();
        await finished;
    }
    await search();
    assert.match(video.commentError, /목록 응답/);
    malformed = false;
    await search();
    assert.deepEqual(offsets, [0, 0, 17]);
    assert.equal(video.commentError, null);
    assert.deepEqual(Array.from(root.videoSearchModel.getCommentMatchTexts(video, "바늘")), ["바늘"]);
});

test("a copied search input, clear control or host stays usable and detached inputs cannot change the results", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentEnabled: false } });
    const dom = createVideoSearchPage(chrome);
    const { document, Event } = dom.window;
    const data = [...makeVideos(2, 0, "전체 일치"), ...makeVideos(1, 2, "전체 기타")];
    let requests = 0;
    dom.window.fetch = async () => {
        requests++;
        return jsonResponse({ content: { last: true, data } });
    };
    await loadPage(dom);
    const bar = "#cheese-spanner-video-search-bar";
    const count = () => document.querySelectorAll("#grid [data-bcvs-injected]").length;
    for (const selector of [bar + " input", bar + " .bcvs-clear", bar, "#wrap"]) {
        typeQuery(dom, "전체");
        await waitForCondition(() => count() === 3);
        const oldInput = getInput(dom);
        const target = document.querySelector(selector);
        const copy = target.cloneNode(true);
        target.replaceWith(copy);
        const copiedInput = getInput(dom);
        await waitForCondition(() => getInput(dom) && getInput(dom) !== copiedInput);
        assert.equal(getInput(dom).value, "전체");
        assert.equal(document.querySelectorAll(bar).length, 1);
        typeQuery(dom, "일치");
        assert.equal(count(), 2);
        oldInput.value = "없음";
        oldInput.dispatchEvent(new Event("input", { bubbles: true }));
        assert.equal(count(), 2);
        document.querySelector(bar + " .bcvs-clear").click();
        assert.equal(count(), 0);
        assert.equal(getInput(dom).value, "");
        assert.equal(document.activeElement, getInput(dom));
    }
    assert.equal(requests, 1);
});

test("a cached comment query scans bodies once and still updates counts for changed terms and new replies", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    const { document, Array: PageArray } = dom.window;
    const data = [100, 101, 102, 103].map((videoNo) => ({ videoNo, videoTitle: "제목 " + videoNo }));
    let requests = 0;
    dom.window.fetch = async (url) => {
        requests++;
        if (String(url).includes("/videos?")) return jsonResponse({ content: { data, last: true } });
        const content = String(url).includes("/id/101/") ? "처음 공통" : "다음 공통";
        return jsonResponse({ content: { comments: { data: [{ comment: { content } }] } } });
    };
    await loadPage(dom);
    const done = () => getStatus(dom).textContent.includes("검색 완료");
    typeQuery(dom, "처음");
    await waitForCondition(done);
    assert.equal(getStatus(dom).textContent, "1 / 4 (검색 완료)");
    const original = PageArray.prototype.filter;
    let searches = 0;
    PageArray.prototype.filter = function (...args) {
        if (this.length === 4 && this[0]?.titleNorm) searches++;
        return original.apply(this, args);
    };
    for (const [query, count] of [
        ["다음", 3],
        ["일치없음", 0],
        ["공통", 4],
    ]) {
        searches = 0;
        typeQuery(dom, query);
        await waitForCondition(done);
        assert.equal(getStatus(dom).textContent, count + " / 4 (검색 완료)");
        assert.equal(document.querySelectorAll("#grid [data-bcvs-injected]").length, count);
        assert.equal(searches, 1, "only the query or changing hits should scan comments");
    }
    PageArray.prototype.filter = original;
    assert.equal(requests, 5);
});

test("copied result cards and comment icons regain one working toggle and preserve the open timestamp", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    const { document, KeyboardEvent } = dom.window;
    let requests = 0;
    dom.window.fetch = async (url) => {
        requests++;
        if (String(url).includes("/videos?")) {
            const data = [100, 101].map((videoNo) => ({ videoNo, videoTitle: "영상 " + videoNo, duration: 600 }));
            return jsonResponse({ content: { data, last: true } });
        }
        const video = String(url).includes("/id/100/") ? 100 : 101;
        const data = [{ comment: { content: "01:23 장면 " + video } }];
        return jsonResponse({ content: { comments: { data } } });
    };
    await loadPage(dom);
    typeQuery(dom, "장면");
    const icons = () => document.querySelectorAll("#grid [data-bcvs-comment-icon]");
    const open = () => icons()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const close = () =>
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitForCondition(() => icons().length === 2 && getStatus(dom).textContent.includes("검색 완료"));
    const other = icons()[1];
    open();
    const href = "/video/100?currentTime=83";
    assert.equal(document.activeElement.getAttribute("href"), href);
    const original = icons()[0];
    original.replaceWith(original.cloneNode(true));
    typeQuery(dom, "장면 ");
    assert.equal(icons().length, 2);
    assert.equal(document.activeElement.getAttribute("href"), href);
    close();
    assert.equal(document.activeElement, icons()[0]);
    original.click();
    assert.equal(document.querySelector("[data-bcvs-comment-tooltip]").hasAttribute("data-show"), false);

    for (const selector of ["[data-bcvs-comment-icon]", "[data-bcvs-injected]"]) {
        const el = document.querySelector(selector);
        const copy = el.cloneNode(true);
        el.replaceWith(copy);
        await waitForCondition(() => !copy.isConnected && icons().length === 2);
        assert.equal(icons()[1], other);
        open();
        assert.equal(document.activeElement.getAttribute("href"), href);
        close();
    }
    typeQuery(dom, "장면 100");
    assert.equal(icons().length, 1);
    open();
    assert.equal(document.activeElement.getAttribute("href"), href);
    assert.equal(requests, 3);
});

test("comment matches open all cached bodies with ordinary links to in-range timestamps", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    const { document, KeyboardEvent } = dom.window;
    let requests = 0;
    dom.window.fetch = async (url) => {
        requests++;
        if (String(url).includes("/videos?"))
            return jsonResponse({
                content: { data: [{ videoNo: 100, videoTitle: "Existing 100", duration: 600 }], last: true },
            });
        const bodies = [
            "01:24 보스전 시작",
            "08:32 보스전 재도전",
            "다음 보스전 13:00 01:99",
            "검색 제외",
            "01:24 보스전 시작",
        ];
        return jsonResponse({ content: { comments: { data: bodies.map((content) => ({ comment: { content } })) } } });
    };
    await loadPage(dom);
    typeQuery(dom, "보스전");
    await waitForCondition(() => document.querySelector("[data-bcvs-comment-icon]"));
    const icon = document.querySelector("[data-bcvs-comment-icon]");
    const before = requests;
    icon.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const tip = document.querySelector("[data-bcvs-comment-tooltip]");
    assert.equal(tip.querySelectorAll("li").length, 3);
    assert.deepEqual(
        Array.from(tip.querySelectorAll("a"), (a) => a.getAttribute("href")),
        ["/video/100?currentTime=84", "/video/100?currentTime=512"]
    );
    assert.match(tip.textContent, /13:00 01:99/);
    assert.equal(requests, before);
    assert.equal(document.activeElement, tip.querySelector("a"));
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(document.activeElement, icon);
    assert.equal(tip.hasAttribute("data-show"), false);
    icon.click();
    typeQuery(dom, "없음");
    assert.equal(tip.hasAttribute("data-show"), false);
});

test("scrolling inside the comment panel skips geometry while a page scroll keeps it by the icon", async () => {
    const chrome = createFakeChrome({ sync: { videoSearchCommentDelayMs: 0, videoSearchMaxPages: 1 } });
    const dom = createVideoSearchPage(chrome);
    const { document, Event, MutationObserver } = dom.window;
    dom.window.fetch = async (url) => {
        if (String(url).includes("/videos?"))
            return jsonResponse({
                content: { data: [{ videoNo: 100, videoTitle: "방송", duration: 600 }], last: true },
            });
        return jsonResponse({ content: { comments: { data: [{ comment: { content: "01:23 장면" } }] } } });
    };
    await loadPage(dom);
    typeQuery(dom, "장면");
    await waitForCondition(() => getStatus(dom).textContent.includes("검색 완료"));
    const icon = document.querySelector("[data-bcvs-comment-icon]");
    let top = 360;
    let reads = 0;
    icon.getBoundingClientRect = () => {
        reads++;
        return { top, bottom: top + 20, right: 510 };
    };
    icon.click();
    const tip = document.querySelector("[data-bcvs-comment-tooltip]");
    tip.getBoundingClientRect = () => {
        reads++;
        return { width: 200, height: 120 };
    };
    const changes = new MutationObserver(() => {});
    changes.observe(tip, { attributes: true });
    reads = 0;
    tip.dispatchEvent(new Event("scroll"));
    assert.equal(reads, 0);
    assert.equal(changes.takeRecords().length, 0);
    document.dispatchEvent(new Event("scroll"));
    assert.equal(tip.style.transform, "translate(310px, 236px)");
    assert.equal(changes.takeRecords().length, 1);
    document.dispatchEvent(new Event("scroll"));
    assert.equal(changes.takeRecords().length, 0, "the same position does not write styles");
    top = 100;
    document.dispatchEvent(new Event("scroll"));
    assert.equal(tip.style.transform, "translate(310px, 124px)");
    assert.equal(tip.getAttribute("data-show"), "1");
    changes.disconnect();
});

test("later comment batches show progress and preserve keyboard focus on the same timestamp occurrence", async () => {
    const chrome = createFakeChrome({
        sync: { videoSearchCommentDelayMs: 0, videoSearchCommentMaxVideos: 3, videoSearchMaxPages: 1 },
    });
    const dom = createVideoSearchPage(chrome);
    const { document, KeyboardEvent } = dom.window;
    let release;
    const lastResponse = new Promise((resolve) => {
        release = resolve;
    });
    dom.window.fetch = async (url) => {
        if (String(url).includes("/videos?")) {
            const data = [100, 101, 102, 103].map((videoNo) => ({
                videoNo,
                videoTitle: `Existing ${videoNo}`,
                duration: 600,
            }));
            return jsonResponse({ content: { data, last: true } });
        }
        if (String(url).includes("/id/103/")) await lastResponse;
        const data = ["01:24 첫 장면", "01:24 다시 볼 장면"].map((content) => ({ comment: { content } }));
        return jsonResponse({ content: { comments: { data } } });
    };
    await loadPage(dom);
    typeQuery(dom, "장면");
    const icons = () => document.querySelectorAll("[data-bcvs-comment-icon]");
    await waitForCondition(() => icons().length === 3);
    assert.match(getStatus(dom).textContent, /3 \/ 4 \(댓글 검색 중 · 영상 3개 조회\)/);
    icons()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const tip = document.querySelector("[data-bcvs-comment-tooltip]");
    const secondLink = () => tip.querySelectorAll("a")[1];
    secondLink().focus();
    tip.scrollTop = 17;

    release();
    await waitForCondition(() => icons().length === 4 && getStatus(dom).textContent === "4 / 4 (검색 완료)");
    assert.equal(document.activeElement, secondLink());
    assert.equal(document.activeElement.getAttribute("href"), "/video/100?currentTime=84");
    assert.equal(tip.scrollTop, 17);
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(document.activeElement, icons()[0]);
    assert.equal(tip.hasAttribute("data-show"), false);
});
