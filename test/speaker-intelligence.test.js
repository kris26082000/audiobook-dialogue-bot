"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const telegramTest = require("../src/api/telegram").__test;
const { alignChapterToTranscript } = require("../src/dialogue-aligner");

test("accepts exact same-paragraph evidence linking a pronoun to a named character", () => {
  const paragraph = "Гермиона посмотрела на него. — Да? — спросила она.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Да?", "Гермиона", paragraph),
    true
  );
});

test("rejects evidence that exists only outside the current paragraph", () => {
  const paragraph = "— Что? — спросил он.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Что?", "Мальсибер", "Мальсибер сказал: Что?"),
    false
  );
});

test("rejects a character mention that is not linked to the utterance", () => {
  const paragraph = "Гермиона посмотрела на дверь. — Что?";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Что?", "Гермиона", "Гермиона посмотрела на дверь."),
    false
  );
});

test("paragraph context extraction never crosses a blank line", () => {
  const chapter = "Гермиона посмотрела на него.\n— Да? — спросила она.\n\nДрако отвернулся.";
  assert.equal(
    telegramTest.paragraphForLine(chapter, 1),
    "Гермиона посмотрела на него.\n— Да? — спросила она."
  );
});

test("parses JSON wrapped in a model markdown fence", () => {
  assert.deepEqual(
    telegramTest.parseModelJson('before\n```json\n{"decisions":[]}\n```\nafter'),
    { decisions: [] }
  );
});

test("aligner accepts only an explicit verified AI speaker override, without changing source text", () => {
  const chapter = "Драко посмотрел на дверь.\n— Кто там?\nГермиона ответила.";
  const transcript = "Драко посмотрел на дверь. Гермиона ответила.".split(/\s+/u).map((text, index) => ({
    text: text.replace(/[.!?]/gu, ""),
    startMs: 1000 + index * 400,
    endMs: 1200 + index * 400
  }));
  const result = alignChapterToTranscript(chapter, transcript, {
    speakerOverrides: {
      0: { speaker: "Драко", confidence: 0.96, source: "ai-verified-local-attribution" }
    }
  });
  const item = result.missing.find(candidate => candidate.spokenText === "Кто там?");
  assert.ok(item);
  assert.equal(item.speaker, "Драко");
  assert.equal(item.speakerSource, "ai-verified-local-attribution");
  assert.equal(item.spokenText, "Кто там?");
});
