const test = require("node:test");
const assert = require("node:assert/strict");
const {
  extractChapterDialogue,
  alignChapterToTranscript
} = require("../src/dialogue-aligner");

function words(text, start = 1000, step = 400) {
  let at = start;
  return text.split(/\s+/).filter(Boolean).map(token => {
    const item = { text: token, startMs: at, endMs: at + 250 };
    at += step;
    return item;
  });
}

test("extracts only spoken parts and resolves explicit character attribution", () => {
  const chapter = [
    "Гермиона подошла к столу.",
    "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты здесь?",
    "Он отступил на шаг.",
    "— Не смей меня трогать, — сказала она.",
    "Губы Ургхарта скривились.",
    "— Захлопнись! — рявкнул он."
  ].join("\n");

  const parsed = extractChapterDialogue(chapter);
  assert.deepEqual(parsed.segments.map(x => x.spokenText), [
    "Грейнджер,",
    "неужели ты здесь?",
    "Не смей меня трогать,",
    "Захлопнись!"
  ]);
  assert.deepEqual(parsed.segments.map(x => x.speaker), [
    "Мальсибер",
    "Мальсибер",
    "Гермиона",
    "Ургхарт"
  ]);
});

test("accepts an opening em dash on a separate line in exported text", () => {
  const parsed = extractChapterDialogue([
    "Она вошла в комнату.",
    "—",
    "Привет, — сказала Гермиона.",
    "Она закрыла дверь."
  ].join("\n"));
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].spokenText, "Привет,");
  assert.equal(parsed.segments[0].speaker, "Гермиона");
});

test("global sequence alignment locates every omitted utterance in chapter order", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Привет, — сказала Гермиона.",
    "Он повернулся к окну.",
    "— Уходи, — ответил Драко.",
    "Она закрыла дверь."
  ].join("\n");
  const transcript = words("Она вошла в комнату. сказала Гермиона. Он повернулся к окну. ответил Драко. Она закрыла дверь.");

  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.stats.narrationCoverage, 1);
  assert.equal(result.missing.length, 2);
  assert.deepEqual(result.missing.map(x => x.spokenText), ["Привет,", "Уходи,"]);
  assert.deepEqual(result.missing.map(x => x.speaker), ["Гермиона", "Драко"]);
  assert.ok(result.missing[0].insertAtMs < result.missing[1].insertAtMs);
  assert.ok(Number.isInteger(result.missing[0].segments[0].nextWordIndex));
});

test("does not synthesize dialogue words already present in the transcript", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Привет, — сказала Гермиона.",
    "Он повернулся к окну.",
    "— Уходи, — ответил Драко.",
    "Она закрыла дверь."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Привет. сказала Гермиона. Он повернулся к окну. Уходи. ответил Драко. Она закрыла дверь.");

  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].spokenText, "Уходи,");
  assert.ok(result.stats.dialogueMatched >= 1);
});

test("splits a spoken line around a narrator aside into different insertion boundaries", () => {
  const chapter = [
    "В комнате было тихо.",
    "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?",
    "Она отступила."
  ].join("\n");
  const transcript = words("В комнате было тихо. протянул Мальсибер подходя ближе. Она отступила.");

  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 2);
  assert.deepEqual(result.missing.map(x => x.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?"
  ]);
  assert.ok(result.missing[0].insertAtMs < result.missing[1].insertAtMs);
  assert.notEqual(result.missing[0].insertionGroupId, result.missing[1].insertionGroupId);
});

test("preserves repeated dialogue at two distinct positions instead of deduplicating it", () => {
  const chapter = [
    "Первый рассказчик вошёл.",
    "— Повтор, — сказала Гермиона.",
    "Второй рассказчик вышел.",
    "— Повтор, — сказала Гермиона.",
    "Третий рассказчик замолчал."
  ].join("\n");
  const transcript = words("Первый рассказчик вошёл. сказала Гермиона. Второй рассказчик вышел. сказала Гермиона. Третий рассказчик замолчал.");

  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 2);
  assert.equal(result.missing[0].spokenText, "Повтор,");
  assert.equal(result.missing[1].spokenText, "Повтор,");
  assert.notEqual(result.missing[0].insertAtMs, result.missing[1].insertAtMs);
});

test("fails closed when the chapter narration does not align with the transcript", () => {
  const chapter = [
    "Совершенно другой текст повествования.",
    "— Неизвестная реплика, — сказала Гермиона.",
    "Ещё один несовпадающий абзац."
  ].join("\n");
  const transcript = words("случайные слова без связи с главой и её текстом");

  const result = alignChapterToTranscript(chapter, transcript, { minimumNarrationCoverage: 0.85 });
  assert.equal(result.missing.length, 0);
  assert.equal(result.review.length, 1);
  assert.match(result.review[0].reason, /недостаточно точно совпадает/i);
});

