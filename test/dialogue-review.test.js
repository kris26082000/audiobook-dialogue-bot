"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildDialogueOnlyItems,
  buildDialogueOnlyReview,
  listItemsNeedingVoice,
  assignLineVoice,
  approveDialogueItems,
  assertDialogueReviewReady,
  addDialogueLine
} = require("../src/dialogue-review");

test("builds ordered dialogue-only items and leaves uncertain speakers unresolved", () => {
  const items = buildDialogueOnlyItems("chapter", () => ({
    segments: [
      { spokenText: "Привет.", sourceLine: "— Привет.", speaker: "Гермиона", speakerConfidence: 0.95, deliveryDirection: "Тепло." },
      { spokenText: "Кто здесь?", sourceLine: "— Кто здесь?", speaker: "Неизвестная девушка", speakerConfidence: 0.4 }
    ]
  }));
  assert.equal(items.length, 2);
  assert.equal(items[0].number, 1);
  assert.equal(items[0].speaker, "Гермиона");
  assert.equal(items[1].speaker, null);
  assert.equal(items[1].suggestedSpeaker, "Неизвестная девушка");
  assert.equal(items[1].segments[0].spokenText, "Кто здесь?");
  assert.equal(items[0].segments[0].approved, false);
});

test("keeps every unclassified source fragment visible in a separate review queue", () => {
  const result = buildDialogueOnlyReview("chapter", () => ({
    segments: [{ spokenText: "Сказал.", speaker: "Драко", speakerConfidence: 0.99 }],
    unclassifiedSource: [
      { text: "— возможно, это реплика", start: 20, end: 42, lineIndex: 2 },
      { text: "— нахмурился Драко.", start: 50, end: 69, lineIndex: 4, reason: "Похоже на авторское описание." }
    ],
    inventoryCoverage: { complete: true, tokenCount: 9, classifiedTokenCount: 5, unclassifiedTokenCount: 4 }
  }));
  assert.equal(result.items.length, 1);
  assert.equal(result.review.length, 2);
  assert.equal(result.review[0].sourceStart, 20);
  assert.equal(result.inventoryCoverage.complete, true);
});

test("voice queue includes unresolved and unassigned speakers, but excludes assigned voices", () => {
  const items = [
    { speaker: "Гермиона", spokenText: "A" },
    { speaker: null, suggestedSpeaker: "Неизвестный", spokenText: "B" },
    { speaker: "Мальсибер", spokenText: "C" },
    { speaker: null, voiceOverride: { referenceId: "line-voice" }, spokenText: "D" }
  ];
  const assignments = { hermione: { character: "Гермиона", referenceId: "h-voice" } };
  const pending = listItemsNeedingVoice(items, assignments, (map, speaker) =>
    Object.values(map).find(value => value.character === speaker) || null
  );
  assert.deepEqual(pending.map(item => item.number), [2, 3]);
});

test("assigns a voice to one line without changing another line", () => {
  const items = [
    { speaker: null, segments: [{ spokenText: "Первая" }] },
    { speaker: "Драко", segments: [{ spokenText: "Вторая" }] }
  ];
  assignLineVoice(items, 1, "Неизвестная девушка", { referenceId: "voice-14", voiceTitle: "Тихий голос" });
  assert.equal(items[0].speaker, "Неизвестная девушка");
  assert.equal(items[0].voiceOverride.referenceId, "voice-14");
  assert.equal(items[0].segments[0].voiceOverride.referenceId, "voice-14");
  assert.equal(items[1].speaker, "Драко");
  assert.equal(items[1].voiceOverride, undefined);
});

test("rejects invalid line numbers and voices", () => {
  assert.throws(() => assignLineVoice([], 1, "Имя", { referenceId: "v" }), RangeError);
  assert.throws(() => assignLineVoice([{}], 1, "Имя", {}), TypeError);
});

test("approval is explicit, line-scoped, and impossible before audio exists", () => {
  const items = [
    { segments: [{ spokenText: "A", audioKey: "a.mp3", approved: false }] },
    { segments: [{ spokenText: "B", audioKey: null, approved: false }] }
  ];
  assert.throws(() => approveDialogueItems(items, 2), /no generated audio/i);
  assert.deepEqual(approveDialogueItems(items, 1), [1]);
  assert.equal(items[0].segments[0].approved, true);
  assert.equal(items[1].segments[0].approved, false);
});

test("assembly readiness fails closed for unreviewed spans, missing clips, or unapproved audio", () => {
  const base = { missing: [{ segments: [{ audioKey: "clip.mp3", approved: true }] }], review: [] };
  assert.deepEqual(assertDialogueReviewReady(base), { ready: true, clipCount: 1 });
  assert.throws(() => assertDialogueReviewReady({ ...base, review: [{ text: "maybe dialogue" }] }), /human review/i);
  assert.throws(() => assertDialogueReviewReady({ missing: [{ segments: [{ audioKey: null, approved: false }] }], review: [] }), /not been generated/i);
  assert.throws(() => assertDialogueReviewReady({ missing: [{ segments: [{ audioKey: "clip.mp3", approved: false }] }], review: [] }), /not been approved/i);
});

test("manually promotes a missed source fragment into the correct dialogue order", () => {
  const items = [
    { number: 1, spokenText: "Первая.", sourceStart: 10, segments: [] },
    { number: 2, spokenText: "Третья.", sourceStart: 50, segments: [] }
  ];
  const review = [
    { text: "— Вторая.", sourceStart: 30, sourceEnd: 40, reason: "Possible dialogue" }
  ];
  const added = addDialogueLine(items, review, 1, "Гермиона", "Вторая.");
  assert.equal(items.length, 3);
  assert.deepEqual(items.map(item => item.spokenText), ["Первая.", "Вторая.", "Третья."]);
  assert.equal(items[1].number, 2);
  assert.equal(added.speaker, "Гермиона");
  assert.equal(review.length, 0);
});

test("manual dialogue promotion requires exact text and a speaker or unknown marker", () => {
  const items = [];
  const review = [{ text: "— Возможно." }];
  assert.throws(() => addDialogueLine(items, review, 1, "?", ""), /exact spoken line/i);
  assert.throws(() => addDialogueLine(items, review, 1, "", "Возможно."), /speaker name/i);
});

test("uses canonical speaker keys for voice lookup but preserves the original display name", () => {
  const items = [{
    speaker: "гермиона",
    speakerLabel: "Гермионе",
    suggestedSpeaker: "Гермионе",
    spokenText: "Я здесь."
  }];
  const assignments = { hermione: { character: "Гермиона", referenceId: "hermione-voice" } };
  const pending = listItemsNeedingVoice(items, assignments, (map, speaker) =>
    Object.values(map).find(value => value.character.toLowerCase() === speaker.toLowerCase()) || null
  );
  assert.equal(pending.length, 0);
});
