const test = require("node:test");
const assert = require("node:assert/strict");
const { selectTranscriptWindow, rejectCollidingAlignmentItems } = require("../src/api/telegram").__test;

test("transcript window follows chapter token order, not unordered word frequency", () => {
  const words = [
    ...("драко потом гермиона сначала сказала".split(" ")).map((text, i) => ({ text, startMs: i * 300, endMs: i * 300 + 200 })),
    ...("гермиона сначала сказала драко потом".split(" ")).map((text, i) => ({ text, startMs: 3000 + i * 300, endMs: 3200 + i * 300 }))
  ];
  const selected = selectTranscriptWindow("гермиона сначала сказала драко потом", words, { minStart: 5 });
  assert.ok(selected.start >= 5);
  assert.equal(selected.start, 5);
  assert.ok(selected.coverage > 0.7);
});

test("monotonic minimum start prevents a later chapter chunk jumping backwards", () => {
  const words = "начало сцена один переход сцена два конец".split(" ").map((text, i) => ({
    text, startMs: i * 500, endMs: i * 500 + 300
  }));
  const selected = selectTranscriptWindow("сцена два конец", words, { minStart: 4 });
  assert.ok(selected.start >= 4);
  assert.equal(selected.matched, 3);
});

test("colliding insertions are both sent to review, not silently reordered", () => {
  const alignment = { missing: [
    { speaker: "Гермиона", spokenText: "Не смей меня трогать", segments: [{ spokenText: "Не смей меня трогать", insertAtMs: 77300 }] },
    { speaker: "Мальсибер", spokenText: "Тёмный Лорд поощряет особое отношение", segments: [{ spokenText: "Тёмный Лорд поощряет особое отношение", insertAtMs: 77300 }] },
    { speaker: "Драко", spokenText: "Да", segments: [{ spokenText: "Да", insertAtMs: 90000 }] }
  ], review: [] };
  rejectCollidingAlignmentItems(alignment);
  assert.equal(alignment.missing.length, 1);
  assert.equal(alignment.missing[0].speaker, "Драко");
  assert.equal(alignment.review.length, 2);
});

test("same spoken phrase at distinct timestamps remains as separate occurrences", () => {
  const alignment = { missing: [
    { spokenText: "Вряд ли он подготовил подарок", segments: [{ spokenText: "Вряд ли он подготовил подарок", insertAtMs: 10000 }] },
    { spokenText: "Вряд ли он подготовил подарок", segments: [{ spokenText: "Вряд ли он подготовил подарок", insertAtMs: 254000 }] }
  ], review: [] };
  rejectCollidingAlignmentItems(alignment);
  assert.equal(alignment.missing.length, 2);
});
