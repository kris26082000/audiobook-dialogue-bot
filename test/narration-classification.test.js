"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { extractChapterDialogue } = require("../src/dialogue-aligner");

const clearNarration = [
  "— Грейнджер резко повернула шею, услышав уже знакомый голос, и её брови приподнялись, когда она увидела Ургхарта.",
  "— Они разговаривали о ней так, будто Гермиона здесь не присутствовала вообще.",
  "— Повернулся он к Мальсиберу, будто они не общались пару минут назад, до прихода Драко.",
  "— Услышала она у своей мочки ровно за секунду до нового поцелуя, который совершенно точно оставит на её коже след.",
  "— Его взгляд слегка протрезвел, успокоившись, а платье вновь вернулось в привычную длину, потому что Драко отпустил ткань."
];

test("clear dash-led narration is not emitted as dialogue or ambiguous review", () => {
  for (const line of clearNarration) {
    const parsed = extractChapterDialogue(line);
    assert.deepEqual(parsed.segments, [], line);
    assert.deepEqual(parsed.unclassifiedSource, [], line);
    assert.equal(parsed.inventoryCoverage.unclassifiedTokenCount, 0, line);
  }
});

test("attribution-only dash clauses are not treated as spoken dialogue", () => {
  for (const line of [
    "— сказал Ургхарт абсолютно неоднозначно.",
    "— протянул Ургхарт.",
    "— ответил Ургхарт, маскируя предъяву под светский разговор."
  ]) {
    const parsed = extractChapterDialogue(line);
    assert.deepEqual(parsed.segments, [], line);
    assert.deepEqual(parsed.unclassifiedSource, [], line);
  }
});

test("a short direct utterance remains dialogue", () => {
  const parsed = extractChapterDialogue("— Да, конечно.");
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].spokenText, "Да, конечно.");
});
