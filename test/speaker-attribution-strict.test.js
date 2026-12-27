"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { extractChapterDialogue } = require("../src/dialogue-aligner");

test("resolves a feminine pronoun from the only named female antecedent in the same paragraph", () => {
  const parsed = extractChapterDialogue("Гермиона посмотрела на него.\n— Ты пришёл? — спросила она.");
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].speaker, "Гермиона");
  assert.equal(parsed.segments[0].speakerSource, "same-paragraph-female-pronoun");
});

test("does not borrow a speaker name from the previous paragraph", () => {
  const parsed = extractChapterDialogue("Гермиона сказала что-то.\n\n— Ты пришёл? — спросил он.");
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].speaker, null);
  assert.equal(parsed.segments[0].speakerConfidence, 0);
});

test("does not borrow a speaker name from the following paragraph", () => {
  const parsed = extractChapterDialogue("— Ты пришёл? — спросил он.\n\nГермиона посмотрела на него.");
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].speaker, null);
});

test("keeps a comma-interrupted utterance with its explicitly attributed speaker", () => {
  const parsed = extractChapterDialogue("— Я думаю, — сказал Мальсибер, — что ты прав.");
  assert.equal(parsed.segments.length, 2);
  assert.deepEqual(parsed.segments.map(item => item.spokenText), ["Я думаю,", "что ты прав."]);
  assert.deepEqual(parsed.segments.map(item => item.speaker), ["Мальсибер", "Мальсибер"]);
});

test("keeps a direct explicit attribution", () => {
  const parsed = extractChapterDialogue("— Да, конечно. — ответил Драко.");
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].speaker, "Драко");
});

test("resolves a masculine pronoun from the grammatical actor in the same paragraph", () => {
  const parsed = extractChapterDialogue("Драко повернулся к Гермионе.\n— Что? — спросил он.");
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].speaker, "Драко");
  assert.equal(parsed.segments[0].speakerSource, "same-paragraph-male-pronoun");
});

test("does not carry a speaker from an earlier turn to a new unmarked turn in the same paragraph", () => {
  const parsed = extractChapterDialogue("— Да. — сказал Драко.\n— Нет.");
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].speaker, "Драко");
  assert.equal(parsed.segments[1].speaker, null);
});

test("does not resolve a masculine pronoun when two male characters are competing antecedents", () => {
  const parsed = extractChapterDialogue("Драко и Мальсибер переглянулись. — Что? — спросил он.");
  assert.equal(parsed.segments[0].speaker, null);
});

test("does not resolve a feminine pronoun when two female characters are competing antecedents", () => {
  const parsed = extractChapterDialogue("Гермиона и Эсма переглянулись. — Что? — спросила она.");
  assert.equal(parsed.segments[0].speaker, null);
});

test("marks a continuation after a pronoun attribution for independent AI verification", () => {
  const parsed = extractChapterDialogue("Гермиона посмотрела на него. — Я думаю, — сказала она, — что ты прав.");
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].speaker, "Гермиона");
  assert.equal(parsed.segments[1].speaker, "Гермиона");
  assert.equal(parsed.segments[1].speakerSource, "same-speaker-after-pronoun-attribution");
});
