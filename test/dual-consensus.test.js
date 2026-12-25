"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeDualAlignmentResults } = require("../src/dual-consensus");

test("only keeps a missing phrase when transcript diff and dialogue model agree", () => {
  const deterministic = {
    missing: [
      { spokenText: "Грейнджер, неужели ты здесь?", speaker: "Мальсибер", segments: [{ spokenText: "Грейнджер, неужели ты здесь?", insertAtMs: 12000 }] },
      { spokenText: "Он медленно подошёл к двери.", sourceExcerpt: "Он медленно подошёл к двери.", segments: [{ spokenText: "Он медленно подошёл к двери.", insertAtMs: 15000 }] }
    ],
    review: []
  };
  const model = {
    missing: [
      { spokenText: "Грейнджер, неужели ты здесь?", speaker: "Мальсибер", confidence: 0.96, segments: [{ spokenText: "Грейнджер, неужели ты здесь?" }] }
    ],
    review: []
  };

  const result = mergeDualAlignmentResults(deterministic, model);
  assert.equal(result.method, "dual-consensus-v1");
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].spokenText, "Грейнджер, неужели ты здесь?");
  assert.equal(result.missing[0].verification.agreement, "confirmed");
  assert.equal(result.review.length, 1);
  assert.match(result.review[0].reason, /YandexGPT не подтвердил/u);
});

test("model-only proposals are never automatically sent to voice generation", () => {
  const result = mergeDualAlignmentResults(
    { missing: [], review: [] },
    { missing: [{ spokenText: "Ты пришёл?", segments: [{ spokenText: "Ты пришёл?" }] }], review: [] }
  );
  assert.equal(result.missing.length, 0);
  assert.equal(result.review.length, 1);
  assert.match(result.review[0].reason, /не подтвердило её отсутствие/u);
});

test("matches punctuation and ё variants but preserves exact candidate text", () => {
  const result = mergeDualAlignmentResults(
    { missing: [{ spokenText: "Ну, всё ещё здесь?", segments: [{ spokenText: "Ну, всё ещё здесь?" }] }] },
    { missing: [{ spokenText: "ну все еще здесь", segments: [{ spokenText: "ну все еще здесь" }] }] }
  );
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].spokenText, "Ну, всё ещё здесь?");
});
