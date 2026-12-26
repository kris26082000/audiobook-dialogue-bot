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

test("keeps medium-confidence speaker guesses unresolved for human review", () => {
  const { buildDialogueOnlyItems } = require("../src/dialogue-review");
  const items = buildDialogueOnlyItems("chapter", () => ({
    segments: [
      { spokenText: "Сомнительная реплика", speaker: "Драко", speakerConfidence: 0.89 },
      { spokenText: "Ясная реплика", speaker: "Гермиона", speakerConfidence: 0.90 }
    ]
  }));
  assert.equal(items[0].speaker, null);
  assert.equal(items[0].suggestedSpeaker, "Драко");
  assert.equal(items[1].speaker, "Гермиона");
});

test("changing one line voice invalidates only that line's old clip", () => {
  const items = [
    { speaker: "Гермиона", audioKey: "old-audio-1", segments: [{ spokenText: "Первая", audioKey: "old-audio-1" }] },
    { speaker: "Драко", audioKey: "old-audio-2", segments: [{ spokenText: "Вторая", audioKey: "old-audio-2" }] }
  ];
  assignLineVoice(items, 1, "Неизвестная девушка", { referenceId: "voice-new", voiceTitle: "Новый голос" });
  assert.equal(items[0].segments[0].audioKey, undefined);
  assert.equal(items[0].audioKey, undefined);
  assert.equal(items[1].segments[0].audioKey, "old-audio-2");
  assert.equal(items[1].audioKey, "old-audio-2");
});
