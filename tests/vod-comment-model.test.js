const { dataSource } = require("./helpers/data-scripts.js");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const MODEL_SOURCE = fs.readFileSync(path.join(ROOT, "features/vodComments/model.js"), "utf8");

function createModelFixture() {
    const dom = new JSDOM("<!doctype html><html></html>", {
        runScripts: "outside-only",
        url: "https://chzzk.naver.com/video/123",
    });
    dom.window.eval(dataSource());
    dom.window.eval(MODEL_SOURCE);
    return {
        dom,
        model: dom.window.CheeseSpanner.vodComments.model,
    };
}

function apiComment(id, content = `댓글 ${id}`, overrides = {}) {
    return {
        comment: {
            attaches: null,
            commentId: id,
            content,
            createdDate: "20260101003000",
            deleted: false,
            hideByCleanBot: false,
            ...overrides.comment,
        },
        user: {
            userIdHash: `user-${id}`,
            userNickname: `작성자 ${id}`,
            ...overrides.user,
        },
        ...overrides.row,
    };
}

function apiContent({ best = [], next = null, rows = [], totalCount = rows.length } = {}) {
    return {
        bestComments: best,
        commentActive: true,
        comments: {
            data: rows,
            page: { next },
            totalCount,
        },
    };
}

test("parseTimecodeSeconds accepts MM:SS and HH:MM:SS while rejecting invalid fields", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const { parseTimecodeSeconds } = fixture.model;

    assert.equal(parseTimecodeSeconds("19:10"), 19 * 60 + 10);
    assert.equal(parseTimecodeSeconds("1:41:55"), 1 * 3600 + 41 * 60 + 55);
    assert.equal(parseTimecodeSeconds(" 09:05 "), 9 * 60 + 5);
    assert.equal(Number.isNaN(parseTimecodeSeconds("10:60")), true);
    assert.equal(Number.isNaN(parseTimecodeSeconds("1:60:00")), true);
    assert.equal(Number.isNaN(parseTimecodeSeconds("1:02:60")), true);
    assert.equal(Number.isNaN(parseTimecodeSeconds("1:2")), true);
    assert.equal(Number.isNaN(parseTimecodeSeconds("100:00:00")), true);
});

test("comment chapters pair timestamps with nearby titles, sort them and prefer titled duplicates", (t) => {
    const { dom, model } = createModelFixture();
    t.after(() => dom.window.close());
    const text = [
        "1:05:01 — 보스전",
        "2:03",
        "[0:00] 시작",
        "2:03: 첫 경기 | 35:10-두 번째 경기",
        "엔딩 (1:49:29)",
        "날짜 12:64, https://example.test/3:00, 1:02:03:04",
    ].join("\n");
    assert.deepEqual(
        Array.from(model.parseCommentChapters(text), ({ seconds, title }) => [seconds, title]),
        [
            [0, "시작"],
            [123, "첫 경기"],
            [2110, "두 번째 경기"],
            [3901, "보스전"],
            [6569, "엔딩"],
        ]
    );
});

test("automatic chapters choose the most recommended visible comment with three distinct in-range timestamps", (t) => {
    const { dom, model } = createModelFixture();
    t.after(() => dom.window.close());
    const three = "0:00 시작\n0:20 첫 장면\n0:40 두 번째 장면";
    const entry = (id, content, buffCount, comment = {}) => ({
        row: apiComment(id, content, { comment, row: { buffNerf: { buffCount } } }),
    });
    const items = [
        { best: true, ...entry(1, three, 20) },
        entry(2, "0:00 시작 0:00 중복 0:20 첫 장면 1:00 끝", 90),
        entry(3, three, 80, { deleted: true }),
        entry(4, three, 80, { secret: true }),
        entry(5, three, 80, { hideByCleanBot: true }),
        entry(6, three, 80, { commentType: "REPLY" }),
        entry(7, `${three}\n0:55 끝`, 40),
        entry(8, three, 40),
    ];
    const selected = model.selectAutomaticChapterComment(items, 60);
    assert.equal(selected.commentId, "7");
    assert.deepEqual(
        Array.from(selected.chapters, (chapter) => chapter.seconds),
        [0, 20, 40, 55]
    );
    assert.equal(model.selectAutomaticChapterComment(items, 40), null);
});

test("comment and reply keys are stable without mutating API rows", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const { getCommentKey, getReplyKey } = fixture.model;
    const identified = apiComment(17, "식별 댓글");
    const fallback = apiComment(null, "식별자 없는 댓글", {
        comment: { createdDate: "20260102123456" },
        user: { userIdHash: "fallback-user" },
    });
    const before = JSON.parse(JSON.stringify(fallback));

    assert.equal(getCommentKey(identified, 99), "id:17");
    assert.equal(getCommentKey(fallback, 3), "fallback:20260102123456:fallback-user:식별자 없는 댓글:3");
    assert.equal(getReplyKey("id:1", identified, 0), "reply:id:1:id:17");
    assert.deepEqual(fallback, before);
});

test("comment dates parse as KST and format deterministically with an injected clock", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const { formatCommentDate, parseCommentDate } = fixture.model;
    const parsed = parseCommentDate("20260101003000");

    assert.equal(parsed.getTime(), Date.UTC(2025, 11, 31, 15, 30, 0));
    assert.equal(parseCommentDate("20260231010101"), null);
    assert.equal(parseCommentDate("20260101246000"), null);
    assert.equal(formatCommentDate("20260101003000", parsed.getTime() + 30_000), "방금 전");
    assert.equal(formatCommentDate("20260101003000", parsed.getTime() + 5 * 60_000), "5분 전");
    assert.equal(formatCommentDate("20260101003000", parsed.getTime() + 3 * 3_600_000), "3시간 전");
    assert.equal(formatCommentDate("20260101003000", Date.UTC(2026, 0, 2, 0, 30)), "01.01");
    assert.equal(formatCommentDate("20260101003000", Date.UTC(2027, 0, 2, 0, 30)), "2026.01.01");
    assert.equal(formatCommentDate("잘못된 날짜", parsed.getTime()), "잘못된 날짜");
});

test("BEST and ordinary comment rows deduplicate without modifying the response", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const best = apiComment(1, "BEST 댓글");
    const duplicate = apiComment(1, "일반 목록 중복");
    const ordinary = apiComment(2, "일반 댓글");
    const content = apiContent({ best: [best], rows: [duplicate, ordinary], totalCount: 2 });
    const before = JSON.parse(JSON.stringify(content));

    const result = fixture.model.applyCommentPage([], content, { offset: 0 });

    assert.deepEqual(
        Array.from(result.items, ({ best: isBest, key }) => ({ best: isBest, key })),
        [
            { best: true, key: "id:1" },
            { best: false, key: "id:2" },
        ]
    );
    assert.equal(result.added.length, 2);
    assert.equal(result.totalCount, 2);
    assert.deepEqual(content, before);
});

test("idless BEST and ordinary rows deduplicate by their stable fallback fields", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const best = apiComment(null, "식별자 없는 BEST", {
        comment: { createdDate: "20260102123456" },
        user: { userIdHash: "fallback-user" },
    });
    const duplicate = JSON.parse(JSON.stringify(best));
    const distinctSameFields = JSON.parse(JSON.stringify(best));

    const result = fixture.model.applyCommentPage(
        [],
        apiContent({ best: [best], rows: [duplicate, distinctSameFields] }),
        {
            offset: 0,
        }
    );

    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].best, true);
    assert.equal(result.items[1].best, false);
    assert.match(result.items[0].key, /^fallback:/);
});

test("malformed comment pages are rejected instead of being treated as empty", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());

    assert.throws(() => fixture.model.validateCommentResponse(null), /응답 형식/);
    assert.throws(() => fixture.model.validateCommentResponse({ comments: { data: null } }), /목록 응답/);
    assert.throws(
        () => fixture.model.validateCommentResponse({ bestComments: {}, comments: { data: [] } }),
        /인기 댓글/
    );
});

test("comment cursors accept safe decimal positions in either direction and preserve terminal pages", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const parse = (next, rows = [apiComment(1)]) =>
        fixture.model.parseCommentPage(apiContent({ next, rows }), { offset: 900, pageSize: 1 });

    for (const next of [780, "780", 950, "950", String(Number.MAX_SAFE_INTEGER)]) {
        const page = parse(next);
        assert.equal(page.hasMore, true, String(next));
        assert.equal(page.nextOffset, Number(next));
    }
    for (const page of [parse(null), parse(0), parse("0"), parse(950, [])]) {
        assert.equal(page.hasMore, false);
        assert.ok(!page.paginationError);
    }
    const unsafeFallback = fixture.model.parseCommentPage(
        { comments: { data: [apiComment(1)] } },
        { offset: Number.MAX_SAFE_INTEGER, pageSize: 1 }
    );
    assert.equal(unsafeFallback.hasMore, false);
    assert.ok(unsafeFallback.paginationError);
});

test("comment cursors never round, coerce or send malformed offsets", async (t) => {
    const fixture = createModelFixture();
    const { window } = fixture.dom;
    t.after(() => window.close());
    const offsets = [];
    window.fetch = async (url) => {
        offsets.push(new URL(url).searchParams.get("offset"));
        return { ok: true, json: async () => ({ code: 200, content: apiContent() }) };
    };
    const request = (offset) => window.CheeseSpanner.utils.fetchChzzkCommentPage({ objectId: "123", offset });
    for (const next of [0.5, 900.5, "900.5", -1, "1e2", "0x10", true, [], {}, "", "wrong", "9007199254740993"]) {
        const page = fixture.model.parseCommentPage(apiContent({ next, rows: [apiComment(1)] }));
        assert.equal(page.hasMore, false, String(next));
        assert.ok(page.paginationError, String(next));
        assert.equal(page.rows.length, 1);
        await assert.rejects(request(next), /댓글/);
    }
    await request(0);
    await request("780");
    await request(Number.MAX_SAFE_INTEGER);
    assert.deepEqual(offsets, ["0", "780", String(Number.MAX_SAFE_INTEGER)]);
});

test("comment pages without a comments key parse as an empty or disabled list like the native VOD page", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());

    // 업로드 영상 STREAMING_VIDEO 요청의 code 200 응답 형식이에요. 원본은 comments?.data와 commentActive ?? true로 읽어요.
    const active = fixture.model.parseCommentPage({ commentActive: true });
    assert.deepEqual(Array.from(active.rows), []);
    assert.equal(active.commentActive, true);
    assert.equal(active.hasMore, false);
    assert.equal(active.totalCount, null);
    const disabled = fixture.model.applyCommentPage([], { commentActive: false }, { offset: 0 });
    assert.equal(disabled.commentActive, false);
    assert.equal(disabled.items.length, 0);
    assert.equal(disabled.hasMore, false);

    assert.throws(() => fixture.model.validateCommentResponse({}), /목록 응답/);
    assert.throws(() => fixture.model.validateCommentResponse({ commentActive: "true" }), /목록 응답/);
    assert.throws(() => fixture.model.validateCommentResponse({ commentActive: true, comments: null }), /목록 응답/);
    assert.throws(
        () => fixture.model.validateCommentResponse({ commentActive: true, comments: { data: {} } }),
        /목록 응답/
    );
    assert.throws(() => fixture.model.validateCommentResponse({ bestComments: {}, commentActive: true }), /인기 댓글/);
});

test("long comment collapsing never splits a UTF-16 surrogate pair", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const { getCollapsedCommentText } = fixture.model;

    const collapsed = getCollapsedCommentText(`${"a".repeat(249)}${"😀".repeat(5)}`);
    assert.equal(collapsed, `${"a".repeat(249)}...`);
    assert.equal(collapsed.isWellFormed(), true);
    const aligned = getCollapsedCommentText(`${"a".repeat(248)}${"😀".repeat(5)}`);
    assert.equal(aligned, `${"a".repeat(248)}😀...`);
    assert.equal(aligned.isWellFormed(), true);
});

test("reply sources normalize, deduplicate by commentId, and report the cap", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const direct = {
        commentId: 7,
        commentType: "COMMENT",
        content: "직접 답글",
        user: { userIdHash: "reply-7", userNickname: "답글 작성자" },
    };
    const nested = apiComment(8, "중첩 답글");
    const row = apiComment(1, "부모", {
        comment: { replyComments: [{ ...direct }, nested] },
        row: { replyComments: [direct] },
    });
    const before = JSON.parse(JSON.stringify(row));

    const result = fixture.model.collectReplyRows(row, { maxReplies: 1 });

    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].comment.commentId, 7);
    assert.equal(result.rows[0].user.userNickname, "답글 작성자");
    assert.equal(result.truncated, true);
    assert.deepEqual(row, before);
});

test("long comment previews preserve the first 250 UTF-16 units including whitespace and line breaks", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const { getCollapsedCommentText } = fixture.model;

    assert.equal(getCollapsedCommentText("가".repeat(250)), "");
    assert.equal(getCollapsedCommentText("가".repeat(251)), `${"가".repeat(250)}...`);
    const prefix = "가".repeat(240) + "\n".repeat(9) + " ";
    assert.equal(getCollapsedCommentText(prefix + "끝"), prefix + "...");
    const lines = Array.from({ length: 13 }, (_, index) => `줄 ${index + 1}`).join("\n");
    assert.equal(getCollapsedCommentText(lines), "");
});

test("image and attachment normalization accepts trusted image URLs and drops unsafe data", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const comment = {
        attaches: [
            { attachType: "PHOTO", attachValue: "https://nng-phinf.pstatic.net/photo.jpg" },
            { attachType: "STICKER", attachValue: "/sticker.png" },
            { attachType: "EMOTICON", attachValue: "http://example.com/emote.png" },
            { attachType: "PHOTO", attachValue: "javascript:alert(1)" },
            { attachType: "PHOTO", attachValue: "data:image/png;base64,abc" },
            { attachType: "FILE", attachValue: "https://example.com/file.zip" },
        ],
    };
    const before = JSON.parse(JSON.stringify(comment));

    for (const address of [
        "https://example.com/a.png",
        "http://pstatic.net/a.png",
        "https://user@pstatic.net/a.png",
        "https://pstatic.net:8080/a.png",
    ]) {
        assert.equal(fixture.model.normalizeImageUrl(address), "");
    }
    assert.equal(fixture.model.normalizeImageUrl("javascript:alert(1)"), "");
    assert.equal(fixture.model.normalizeImageUrl("data:image/png;base64,abc"), "");
    assert.equal(
        fixture.model.normalizeImageUrl("/avatar.png", "https://chzzk.naver.com/video/123"),
        "https://chzzk.naver.com/avatar.png"
    );
    assert.deepEqual(
        Array.from(fixture.model.normalizeAttachments(comment), ({ src, type }) => ({ src, type })),
        [
            { src: "https://nng-phinf.pstatic.net/photo.jpg", type: "PHOTO" },
            { src: "https://chzzk.naver.com/sticker.png", type: "STICKER" },
        ]
    );
    assert.deepEqual(comment, before);
});

test("photo previews keep trusted originals separate and accept only usable dimensions", (t) => {
    const fixture = createModelFixture();
    t.after(() => fixture.dom.window.close());
    const { getPhotoThumbnailUrl, normalizeAttachments } = fixture.model;
    const src = "https://nng-phinf.pstatic.net/photo.jpg?type=original";
    const photo = (extraJson) => ({ attachType: "PHOTO", attachValue: src, extraJson });
    const items = normalizeAttachments({
        attaches: [photo('{"width":800,"height":594},'), photo("{"), photo({ width: -1, height: 25 })],
    });
    assert.deepEqual(
        Array.from(items, ({ src: original, width, height }) => [original, width, height]),
        [
            [src, 800, 594],
            [src, undefined, undefined],
            [src, undefined, undefined],
        ]
    );
    assert.equal(getPhotoThumbnailUrl(src), "https://nng-phinf.pstatic.net/photo.jpg?type=w375");
    const other = "https://other.pstatic.net/photo.jpg?type=original";
    assert.equal(getPhotoThumbnailUrl(other), other);
    assert.equal(getPhotoThumbnailUrl("https://nng-phinf.pstatic.net.invalid/photo.jpg"), "");
});
