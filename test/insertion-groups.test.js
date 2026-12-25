const test = require("node:test");
const assert = require("node:assert/strict");
const { markOrderedInsertionGroups } = require("../src/insertion-groups");
const { __test } = require("../src/api/telegram");

test("same transcript anchors are kept in source order", () => {
  const chapter = "— Первая реплика.\n— Вторая реплика.";
  const alignment = { missing: [
    { spokenText: "Первая реплика.", sourceExcerpt: "— Первая реплика.", segments: [
      { spokenText: "Первая реплика.", before: "до слов", after: "после слов", insertAtMs: 1000 }
    ]},
    { spokenText: "Вторая реплика.", sourceExcerpt: "— Вторая реплика.", segments: [
      { spokenText: "Вторая реплика.", before: "до слов", after: "после слов", insertAtMs: 1040 }
    ]}
  ], review: [] };

  markOrderedInsertionGroups(alignment, chapter);
  __test.rejectCollidingAlignmentItems(alignment, 80);

  assert.equal(alignment.missing.length, 2);
  assert.equal(alignment.review.length, 0);
  assert.ok(alignment.missing[0].segments[0].chapterOrder < alignment.missing[1].segments[0].chapterOrder);
});

test("different transcript anchors at colliding times remain in review", () => {
  const chapter = "— Первая реплика.\n— Вторая реплика.";
  const alignment = { missing: [
    { spokenText: "Первая реплика.", sourceExcerpt: "— Первая реплика.", segments: [
      { spokenText: "Первая реплика.", before: "до первой", after: "после первой", insertAtMs: 1000 }
    ]},
    { spokenText: "Вторая реплика.", sourceExcerpt: "— Вторая реплика.", segments: [
      { spokenText: "Вторая реплика.", before: "до второй", after: "после второй", insertAtMs: 1040 }
    ]}
  ], review: [] };

  markOrderedInsertionGroups(alignment, chapter);
  __test.rejectCollidingAlignmentItems(alignment, 80);

  assert.equal(alignment.missing.length, 0);
  assert.equal(alignment.review.length, 2);
  assert.ok(alignment.review.every(item => item.segments?.length === 1));
});

test("same transcript anchor in one paragraph preserves exact source character order", () => {
  const chapter = "— Первая реплика, — сказал Драко, — вторая реплика.";
  const alignment = { missing: [
    { spokenText: "Первая реплика", sourceExcerpt: chapter, sourceStart: 2, segments: [
      { spokenText: "Первая реплика", sourceStart: 2, sourceEnd: 17, before: "до слов", after: "после слов", insertAtMs: 1000 }
    ]},
    { spokenText: "вторая реплика", sourceExcerpt: chapter, sourceStart: 33, segments: [
      { spokenText: "вторая реплика", sourceStart: 33, sourceEnd: 47, before: "до слов", after: "после слов", insertAtMs: 1040 }
    ]}
  ], review: [] };

  markOrderedInsertionGroups(alignment, chapter);
  __test.rejectCollidingAlignmentItems(alignment, 80);

  assert.equal(alignment.missing.length, 2);
  assert.equal(alignment.review.length, 0);
  assert.ok(alignment.missing[0].segments[0].chapterOrder < alignment.missing[1].segments[0].chapterOrder);
});
