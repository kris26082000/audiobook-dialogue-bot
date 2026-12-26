"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { adaptTtcDialogue } = require("../src/ttc-dialogue-adapter");
const { buildDialogueOnlyReview } = require("../src/dialogue-review");

test("uses TTC replicas as primary output and suppresses overlapping fallback duplicates", () => {
  const source = "— Что есть счастье? — вдруг спрашивает Гриша.\n— Да.";
  const result = adaptTtcDialogue(source, {
    replicas: [{
      text: "Что есть счастье?",
      start: 2,
      end: 18,
      startUtf16: 2,
      endUtf16: 18,
      speaker: "Гриша",
      speakerCanonical: "гриша",
      speakerConfidence: 0.96,
      speakerSource: "ttc-explicit-attribution",
      deliveryDirection: "Громко."
    }]
  }, () => ({
    tokens: [],
    segments: [{ spokenText: "Что есть счастье?", tokenIndices: [] }],
    unclassifiedSource: [{ text: "— Что есть счастье?", start: 0, end: 18 }]
  }));
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].speaker, "гриша");
  assert.equal(result.segments[0].speakerLabel, "Гриша");
  assert.equal(result.unclassifiedSource.length, 0);
});

test("keeps independent fallback candidates outside TTC spans for manual review", () => {
  const source = "— Первая реплика.\n— Возможно, вторая.";
  const result = adaptTtcDialogue(source, {
    replicas: [{
      text: "Первая реплика.",
      start: 2,
      end: 17,
      startUtf16: 2,
      endUtf16: 17,
      speaker: "Драко",
      speakerConfidence: 0.74
    }]
  }, () => ({
    tokens: [],
    segments: [{ spokenText: "Возможно, вторая.", sourceStart: 20, sourceEnd: 37, tokenIndices: [] }],
    unclassifiedSource: [{ text: "— Возможно, вторая.", start: 18, end: 37 }]
  }));
  assert.equal(result.segments.length, 1);
  assert.equal(result.unclassifiedSource.length, 1);
  assert.match(result.unclassifiedSource[0].reason, /резервный анализ|TTC не выделил/i);
  const review = buildDialogueOnlyReview(source, () => result);
  assert.equal(review.items[0].speaker, null);
  assert.equal(review.items[0].suggestedSpeaker, "Драко");
  assert.equal(review.review.length, 1);
});

test("rejects malformed TTC responses", () => {
  assert.throws(() => adaptTtcDialogue("text", {}, () => ({})), /replicas array/i);
});
