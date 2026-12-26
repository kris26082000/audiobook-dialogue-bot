"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { extractRussianDialogue, findQuotedSpans } = require("../src/russian-dialogue-parser");

test("extracts Russian guillemet dialogue with explicit speaker after the quote", () => {
  const text = "Мальсибер усмехнулся. «Ты опоздала», — сказал Мальсибер.";
  const result = extractRussianDialogue(text);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].spokenText, "Ты опоздала");
  assert.equal(result.segments[0].speaker, "Мальсибер");
  assert.equal(result.segments[0].speakerConfidence, 0.98);
  assert.equal(result.segments[0].origin, "quotation-marks");
});

test("extracts quoted dialogue when the speech attribution precedes it", () => {
  const text = "Гермиона тихо спросила: «Ты уверен?»";
  const result = extractRussianDialogue(text);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].spokenText, "Ты уверен?");
  assert.equal(result.segments[0].speaker, "Гермиона");
});

test("preserves order of multiple quoted lines in one paragraph", () => {
  const text = "«Уходи», — сказал Драко. «Нет», — ответила Гермиона.";
  const result = extractRussianDialogue(text);
  assert.deepEqual(result.segments.map(item => item.spokenText), ["Уходи", "Нет"]);
  assert.deepEqual(result.segments.map(item => item.speaker), ["Драко", "Гермиона"]);
  assert.ok(result.segments[0].sourceStart < result.segments[1].sourceStart);
});

test("extracts a short one-word utterance when a speech verb makes it unambiguous", () => {
  const result = extractRussianDialogue("«Да», — прошептала Гермиона.");
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].spokenText, "Да");
  assert.equal(result.segments[0].speaker, "Гермиона");
  assert.match(result.segments[0].deliveryDirection, /шёпотом/);
});

test("recognizes explicitly named secondary characters outside the built-in alias list", () => {
  const result = extractRussianDialogue("«Я вернусь», — сказал Северус.");
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].speaker, "Северус");
  assert.ok(result.segments[0].speakerConfidence >= 0.9);
});

test("does not confidently invent a speaker for a generic unidentified person", () => {
  const result = extractRussianDialogue("«Я не знаю», — сказала незнакомка.");
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].speaker, null);
  assert.equal(result.segments[0].speakerConfidence, 0);
});

test("derives emotional delivery from explicit narration cues", () => {
  const result = extractRussianDialogue("«Уходи отсюда», — прорычал Драко, яростно сжимая кулаки.");
  assert.equal(result.segments.length, 1);
  assert.match(result.segments[0].deliveryDirection, /гневом и напряжением/);
});

test("keeps dash dialogue and does not duplicate text inside quotation marks", () => {
  const text = "— Привет, — сказала Гермиона.\nОн улыбнулся.";
  const result = extractRussianDialogue(text);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].spokenText, "Привет,");
  assert.equal(result.segments[0].speaker, "Гермиона");
});

test("finds balanced typographic quote styles and ignores unmatched opening marks", () => {
  const spans = findQuotedSpans("«Первое». “Второе”. „Третье“. «Незакрыто");
  assert.deepEqual(spans.map(span => span.marker), ["«", "“", "„"]);
});

test("records an extraction audit and surfaces legacy unclassified fragments", () => {
  const result = extractRussianDialogue("— Привет, — сказала Гермиона.\n— Возможно, это реплика без понятной структуры.");
  assert.equal(result.extractionAudit.dialogueSegments, result.segments.length);
  assert.ok(Number.isInteger(result.extractionAudit.sourceCharacters));
  assert.ok(Array.isArray(result.reviewFragments));
});


test("does not mistake a quoted book title for dialogue", () => {
  const result = extractRussianDialogue("На столе лежала книга «Война и мир». Затем он открыл её.");
  assert.equal(result.segments.length, 0);
});

test("keeps a standalone quoted sentence as possible dialogue", () => {
  const result = extractRussianDialogue("«Я больше не вернусь.»");
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].spokenText, "Я больше не вернусь.");
});

test("keeps an enclosing spoken quotation when it contains a nested quoted phrase", () => {
  const result = extractRussianDialogue("«Он сказал: “Я вернусь” — и ушёл»");
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].spokenText, "Он сказал: “Я вернусь” — и ушёл");
  assert.equal(result.segments[0].speaker, null);
  assert.equal(result.segments[0].speakerConfidence, 0);
});

test("does not borrow a quoted line's speaker from a later sentence", () => {
  const result = extractRussianDialogue("Гермиона сказала: «Привет.» Она отвернулась. «Пока», — сказал Драко.");
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].spokenText, "Привет.");
  assert.equal(result.segments[0].speaker, "Гермиона");
  assert.equal(result.segments[1].spokenText, "Пока");
  assert.equal(result.segments[1].speaker, "Драко");
});
