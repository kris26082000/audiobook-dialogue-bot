const test = require("node:test");
const assert = require("node:assert/strict");
const bot = require("../src/api/telegram");
const { normalizeAnchorTokens, splitDialogueFromSourceExcerpt, resolveSegmentAnchor, orderClipsForAssembly } = bot.__test;

test("Russian normalization folds ё and punctuation consistently", () => {
  assert.deepEqual(normalizeAnchorTokens("Ёж, Грейнджер! — Драко"), ["еж", "грейнджер", "драко"]);
});

test("anchor resolver inserts after the last before-word and before the first after-word", () => {
  const words = [
    { text: "Она", startMs: 0, endMs: 300 },
    { text: "сказала", startMs: 400, endMs: 700 },
    { text: "мы", startMs: 1000, endMs: 1200 },
    { text: "уже", startMs: 1300, endMs: 1450 },
    { text: "сейчас", startMs: 2000, endMs: 2200 },
    { text: "пойдём", startMs: 2300, endMs: 2600 }
  ];
  const result = resolveSegmentAnchor({ before: "мы уже", after: "сейчас пойдём", insertAtMs: 2050 }, words);
  assert.equal(result.ok, true);
  assert.equal(result.insertAtMs, 2000);
  assert.equal(result.replaceUntilMs, 2000);
});

test("short high-confidence interjection can use a nearby quiet word boundary", () => {
  const words = [
    { text: "первое", startMs: 0, endMs: 500 },
    { text: "второе", startMs: 1500, endMs: 2000 }
  ];
  const result = resolveSegmentAnchor({ spokenText: "М?", insertAtMs: 1000, confidence: 0.95 }, words);
  assert.equal(result.ok, true);
  assert.equal(result.insertAtMs, 1000);
});

test("short interjection is not inserted over recognized speech", () => {
  const words = [{ text: "говорит", startMs: 0, endMs: 2000 }];
  const result = resolveSegmentAnchor({ spokenText: "М?", insertAtMs: 1000, confidence: 0.95 }, words);
  assert.equal(result.ok, false);
});

test("dialogue split keeps author narration between two independently timed speech parts", () => {
  const item = {
    sourceExcerpt: "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?",
    spokenText: "Грейнджер, неужели ты без своего надзирателя?",
    confidence: 0.96,
    insertAtMs: 100
  };
  const transcript = {
    words: [
      { text: "протянул", startMs: 100, endMs: 300 },
      { text: "Мальсибер", startMs: 310, endMs: 650 },
      { text: "подходя", startMs: 660, endMs: 900 },
      { text: "ближе", startMs: 910, endMs: 1100 }
    ]
  };
  const result = splitDialogueFromSourceExcerpt(item, transcript);
  assert.equal(result.status, "split");
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].spokenText, "Грейнджер,");
  assert.equal(result.segments[1].spokenText, "неужели ты без своего надзирателя?");
  assert.ok(result.segments[0].insertAtMs < result.segments[1].insertAtMs);
});

test("assembly clips are ordered by timestamp regardless of input order", () => {
  const clips = [{ index: 2, insertAtMs: 2000 }, { index: 1, insertAtMs: 1000 }];
  assert.deepEqual(orderClipsForAssembly(clips).map(x => x.index), [1, 2]);
});

test("assembly refuses practically coincident insertion timestamps", () => {
  assert.throws(
    () => orderClipsForAssembly([{ index: 1, insertAtMs: 1000 }, { index: 2, insertAtMs: 1050 }]),
    /практически одинаковую точку вставки/
  );
});
