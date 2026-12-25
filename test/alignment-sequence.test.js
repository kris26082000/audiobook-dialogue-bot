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

test("consecutive dialogue turns at one narration boundary keep their chapter order", () => {
  const alignment = { missing: [
    { speaker: "Ургхарт", spokenText: "Не знаю", chapterOrder: 10, segments: [
      { spokenText: "Не знаю", insertAtMs: 568686, insertionGroupId: "asr-boundary-90", chapterOrder: 10 }
    ] },
    { speaker: "Драко", spokenText: "У тебя есть шанс", chapterOrder: 11, segments: [
      { spokenText: "У тебя есть шанс", insertAtMs: 568686, insertionGroupId: "asr-boundary-90", chapterOrder: 11 }
    ] }
  ], review: [] };
  rejectCollidingAlignmentItems(alignment);
  assert.equal(alignment.missing.length, 2);
  assert.equal(alignment.review.length, 0);
});

test("same spoken phrase at distinct timestamps remains as separate occurrences", () => {
  const alignment = { missing: [
    { spokenText: "Вряд ли он подготовил подарок", segments: [{ spokenText: "Вряд ли он подготовил подарок", insertAtMs: 10000 }] },
    { spokenText: "Вряд ли он подготовил подарок", segments: [{ spokenText: "Вряд ли он подготовил подарок", insertAtMs: 254000 }] }
  ], review: [] };
  rejectCollidingAlignmentItems(alignment);
  assert.equal(alignment.missing.length, 2);
});


test("same utterance at distinct source offsets is preserved even at the same ASR anchor", () => {
  const { rejectRepeatedDialogueCandidates } = require("../src/api/telegram").__test;
  const alignment = { missing: [
    { speaker: "Драко", spokenText: "Точно", sourceStart: 120, segments: [
      { spokenText: "Точно", sourceStart: 120, insertAtMs: 10000 }
    ]},
    { speaker: "Малфой", spokenText: "Точно", sourceStart: 900, segments: [
      { spokenText: "Точно", sourceStart: 900, insertAtMs: 10000 }
    ]}
  ], review: [] };

  rejectRepeatedDialogueCandidates(alignment);
  assert.equal(alignment.missing.length, 2);
  assert.equal(alignment.review.length, 0);
});

test("same speaker alias and same source offset are sent to review", () => {
  const { rejectRepeatedDialogueCandidates } = require("../src/api/telegram").__test;
  const alignment = { missing: [
    { speaker: "Драко", spokenText: "Точно", sourceStart: 120, segments: [
      { spokenText: "Точно", sourceStart: 120, insertAtMs: 10000 }
    ]},
    { speaker: "Малфой", spokenText: "Точно", sourceStart: 120, segments: [
      { spokenText: "Точно", sourceStart: 120, insertAtMs: 10020 }
    ]}
  ], review: [] };

  rejectRepeatedDialogueCandidates(alignment);
  assert.equal(alignment.missing.length, 0);
  assert.equal(alignment.review.length, 2);
});
