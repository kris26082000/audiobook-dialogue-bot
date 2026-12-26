"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTranscriptAnchorIndex, findTranscriptWindow } = require("../src/transcript-window");

test("locates the actual transcript passage even when chapter and transcript lengths are not proportional", () => {
  const words = [];
  for (let i = 0; i < 6000; i++) words.push({ text: "filler" + i });
  const passage = "hermione looked toward the door while draco quietly entered the crowded room";
  const passageWords = passage.split(" ");
  const insertion = 4300;
  words.splice(insertion, 0, ...passageWords.map(text => ({ text })));
  const index = buildTranscriptAnchorIndex(words);
  const result = findTranscriptWindow(passage, index, { paddingWords: 10 });
  assert.ok(result);
  assert.ok(result.start <= insertion);
  assert.ok(result.end >= insertion + passageWords.length);
  assert.ok(result.start > 4000);
  assert.ok(result.anchorCount >= 4);
});

test("fails closed when a chapter fragment has no reliable transcript anchors", () => {
  const words = Array.from({ length: 1000 }, (_, i) => ({ text: "spoken" + i }));
  const index = buildTranscriptAnchorIndex(words);
  assert.equal(findTranscriptWindow("utterly absent words from this recording", index), null);
});


test("keeps the beginning of the recording in the first chapter transcript window", () => {
  const words = [];
  for (let i = 0; i < 180; i++) words.push({ text: "opening" + i });
  const passage = "hermione looked toward the door while draco quietly entered the crowded room";
  words.push(...passage.split(" ").map(text => ({ text })));
  for (let i = 0; i < 400; i++) words.push({ text: "later" + i });
  const index = buildTranscriptAnchorIndex(words);
  const ordinary = findTranscriptWindow(passage, index, { paddingWords: 10 });
  const firstChunk = findTranscriptWindow(passage, index, { paddingWords: 10, includeStart: true });
  assert.ok(ordinary.start > 0);
  assert.equal(firstChunk.start, 0);
  assert.ok(firstChunk.end >= 180 + passage.split(" ").length);
});
