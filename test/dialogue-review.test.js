"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildDialogueOnlyItems,
  listItemsNeedingVoice,
  assignLineVoice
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

test("preserves unclassified dash-led fragments as review-only candidates in source order", () => {
  const items = buildDialogueOnlyItems("chapter", () => ({
    tokens: [
      { sourceStart: 10, sourceEnd: 15 },
      { sourceStart: 40, sourceEnd: 44 }
    ],
    segments: [
      { spokenText: "Вторая реплика", sourceLine: "— Вторая реплика", speaker: "Драко", speakerConfidence: 0.95, tokenIndices: [1] }
    ],
    unclassifiedSource: [
      { text: "— Первая, возможно реплика", start: 5, end: 30, lineIndex: 1 }
    ]
  }));
  assert.deepEqual(items.map(item => item.spokenText), ["Первая, возможно реплика", "Вторая реплика"]);
  assert.equal(items[0].candidateOnly, true);
  assert.equal(items[0].manualApproval, false);
  assert.equal(items[1].candidateOnly, false);
});

test("review candidates must be accepted before voice assignment and can be skipped", () => {
  const { acceptDialogueCandidate, skipDialogueItem } = require("../src/dialogue-review");
  const items = buildDialogueOnlyItems("chapter", () => ({
    segments: [],
    unclassifiedSource: [{ text: "— Возможно реплика", start: 0, end: 20 }]
  }));
  assert.throws(() => assignLineVoice(items, 1, "Персонаж", { referenceId: "v" }), /Accept/);
  acceptDialogueCandidate(items, 1);
  assignLineVoice(items, 1, "Персонаж", { referenceId: "v" });
  assert.equal(items[0].manualApproval, true);
  assert.equal(items[0].speaker, "Персонаж");
  skipDialogueItem(items, 1);
  assert.equal(items[0].skipped, true);
});

test("uses Russian NLP extraction spans while keeping uncertain speaker attribution unresolved", () => {
  const chapter = "Она улыбнулась. — Привет, Драко! — ответила Гермиона.";
  const items = buildDialogueOnlyItems(chapter, () => ({
    tokens: [{ sourceStart: 18, sourceEnd: 23 }, { sourceStart: 24, sourceEnd: 29 }],
    segments: [
      { spokenText: "Привет, Драко!", sourceLine: "— Привет, Драко! — ответила Гермиона.", speaker: "Гермиона", speakerConfidence: 0.96, speakerSource: "explicit-attribution", tokenIndices: [0, 1], deliveryDirection: "Дружелюбно." }
    ],
    unclassifiedSource: []
  }), {
    replicas: [
      { text: "Привет, Драко!", start: 18, end: 32, speaker: "Гермиона" }
    ]
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].extractionSource, "ttc");
  assert.equal(items[0].speaker, "Гермиона");
  assert.equal(items[0].speakerConfidence, 0.96);
});

test("speaker disagreement between heuristic and NLP requires manual voice assignment", () => {
  const chapter = "— Привет, Драко!";
  const items = buildDialogueOnlyItems(chapter, () => ({
    tokens: [{ sourceStart: 2, sourceEnd: 8 }],
    segments: [
      { spokenText: "Привет", sourceLine: chapter, speaker: "Гермиона", speakerConfidence: 0.96, speakerSource: "explicit-attribution", tokenIndices: [0] }
    ],
    unclassifiedSource: []
  }), {
    replicas: [{ text: "Привет, Драко!", start: 2, end: 16, speaker: "Драко" }]
  });
  assert.equal(items[0].speaker, null);
  assert.equal(items[0].speakerConfidence, 0);
  assert.match(items[0].suggestedSpeaker, /Гермиона.*Драко/);
});
