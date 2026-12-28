"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTimeline } = require("./timeline.js");

test("timeline sorts clips by timestamp and stable chapter order", () => {
  const result = buildTimeline({ id: "p1", generated: [
    { id: "b", text: "Вторая", insertAtMs: 2000, chapterOrder: 2 },
    { id: "a", text: "Первая", insertAtMs: 1000, chapterOrder: 1 },
    { id: "c", text: "Та же отметка", insertAtMs: 1000, chapterOrder: 3 }
  ] });
  assert.deepEqual(result.entries.map(x => x.id), ["a", "c", "b"]);
  assert.equal(result.generatedCount, 3);
  assert.equal(result.scheduledCount, 3);
  assert.ok(result.entries[1].warnings.includes("same-insertion-time"));
});

test("timeline flags missing timestamps and empty dialogue instead of inventing positions", () => {
  const result = buildTimeline({ generated: [
    { id: "x", text: "Без таймкода", insertAtMs: null },
    { id: "y", text: " ", insertAtMs: 500 }
  ] });
  assert.equal(result.entries[0].insertAtMs, 500);
  assert.equal(result.entries[1].insertAtMs, null);
  assert.ok(result.entries[1].warnings.includes("missing-insertion-time"));
  assert.ok(result.entries[0].warnings.includes("empty-dialogue"));
  assert.equal(result.needsReviewCount, 2);
});

test("timeline tolerates an empty or malformed generated collection", () => {
  assert.deepEqual(buildTimeline({ generated: null }), {
    projectId: null, generatedCount: 0, scheduledCount: 0,
    needsReviewCount: 0, entries: []
  });
});
