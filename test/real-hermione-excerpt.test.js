"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { extractChapterDialogue, alignChapterToTranscript } = require("../src/dialogue-aligner");
const { inventorySourceText, assertInventoryCoverage } = require("../src/dialogue-inventory");

const chapter = "Гермиона смотрела на то, как бегал шарик, хотя играющих за столом не было. Народ только подтягивался, заполняя зал, и распределялся кто по столам, кто по диванам, которые Грейнджер не сразу заметила. Танцующая девушка отпечаталась внутри её сознания, и, наверное, в этом не было ничего страшного. В маггловском мире существовали стриптиз-клубы, но вся атмосфера настолько различалась, что шёл холодок по коже. Возможно, дело заключалось в том, что Гермиона знала: их заставляли. Или в том, что окружающие были кровожадными убийцами, способными на нечеловеческие зверства. Или же зелье, за вид которого кто-то мог отдаться, оставил в ней такой осадок. Почему-то это заставило её держаться подобно вытянутой струне и считать секунды.\n\nНо Гермионе недолго удалось побыть в молчаливой компании крупье, который, кажется, даже глаз на неё не поднимал. И в какой-то момент она поняла, кто нарушит её покой, просто потому, что знала этот взгляд вызова. Таким он посмотрел на неё ещё в холле.\n\n— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?\n\nОн не был мальчиком на побегушках вроде Флинта. Гермиона знала, насколько могла задеть кичливость Драко, но факт того, что Малфой и Мальсибер были почти на одной ступени, но второму не доставалось то, чем обладал первый, лишь подливал масла в огонь. Это всегда всё усложняло. Военное соперничество. Соперничество положений. Соперничество первенства. Но хуже всего было мужское соперничество.\n\nГермиона бросила на него колючий взгляд, отступая. Но в этот раз это не выглядело как страх. Это выглядело как омерзение, которое она чувствовала так явно, что, кажется, Мальсибер должен был задохнуться.\n\n— О, перестань, ты сегодня такая ослепительная, девочка, — он коснулся её плеча и провёл тыльной стороной руки. Гермиона дёрнулась, почувствовав почти физическую тошноту.\n\n— Не смей меня трогать, — сказала она.\n\nМалфой предупреждал вести себя кротко. Но он говорил вести себя так только с ним.\n\n— Не нравится? — качнул головой мужчина, но она чётко видела в его глазах искорки злости. — Или ты просто не привыкла к нежности? Судя по тому, чья ты, для тебя это должно быть в новинку, — хохотнул он.";

function transcriptFromNarration(parsed) {
  let at = 1000;
  return parsed.tokens.filter(token => token.kind === "narration").map(token => {
    const word = { text: token.raw, startMs: at, endMs: at + 220 };
    at += 320;
    return word;
  });
}

test("real Hermione–Malsiber excerpt: preserves both speech fragments split by an author aside", () => {
  const parsed = extractChapterDialogue(chapter);
  assert.deepEqual(parsed.segments.map(item => item.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?",
    "О, перестань, ты сегодня такая ослепительная, девочка,",
    "Не смей меня трогать,",
    "Не нравится?",
    "Или ты просто не привыкла к нежности? Судя по тому, чья ты, для тебя это должно быть в новинку,"
  ]);
  assert.deepEqual(parsed.segments.slice(0, 2).map(item => item.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?"
  ]);
  assert.deepEqual(parsed.segments.slice(0, 2).map(item => item.speaker), ["Мальсибер", "Мальсибер"]);
  assert.ok(parsed.tokens.some(token => token.kind === "narration" && token.raw === "протянул"));
  assert.ok(!parsed.segments.some(item => item.spokenText.includes("протянул Мальсибер")));
  assert.deepEqual(parsed.segments.map(item => item.speaker), [
    "Мальсибер", "Мальсибер", "Мальсибер", "Гермиона", "Мальсибер", "Мальсибер"
  ]);
});

test("real excerpt: every source token survives inventory and every omitted utterance becomes a candidate", () => {
  const inventory = inventorySourceText(chapter);
  const coverage = assertInventoryCoverage(chapter, inventory);
  assert.equal(coverage.complete, true);

  const parsed = extractChapterDialogue(chapter);
  assert.equal(parsed.inventoryCoverage.complete, true);
  assert.equal(parsed.inventoryCoverage.tokenCount, inventory.tokens.length);
  for (const token of parsed.tokens) {
    assert.equal(chapter.slice(token.sourceStart, token.sourceEnd), token.raw);
  }
  const transcript = transcriptFromNarration(parsed);
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.stats.narrationCoverage, 1);
  assert.equal(result.missing.length, 6);
  assert.deepEqual(result.missing.map(item => item.spokenText), parsed.segments.map(item => item.spokenText));
  assert.deepEqual(result.missing.map(item => item.speaker), [
    "Мальсибер", "Мальсибер", "Мальсибер", "Гермиона", "Мальсибер", "Мальсибер"
  ]);
  assert.deepEqual(result.review, []);
  // The author attribution is narrated between these two speech fragments,
  // so they must keep separate anchors while preserving their source order.
  assert.notEqual(result.missing[0].insertionGroupId, result.missing[1].insertionGroupId);
  assert.ok(result.missing[0].insertAtMs <= result.missing[1].insertAtMs);
  assert.deepEqual(result.missing.slice(0, 2).map(item => item.chapterOrder), [0, 1]);
  for (let i = 1; i < result.missing.length; i++) {
    assert.ok(result.missing[i - 1].insertAtMs <= result.missing[i].insertAtMs);
  }
});

test("surfaces a short lowercase dash-led utterance that the heuristic parser classifies as narration", () => {
  const parsed = extractChapterDialogue("— я больше не хочу.");
  assert.equal(parsed.segments.length, 0);
  assert.ok(parsed.unclassifiedSource.some(fragment => fragment.text.includes("я больше не хочу")));
  const transcript = [{ text: "Автор", startMs: 1000, endMs: 1200 }];
  const result = alignChapterToTranscript("— я больше не хочу.", transcript);
  assert.ok(result.review.some(item => item.text.includes("я больше не хочу")));
});

test("keeps a dash-led spoken clause ending with direct address instead of treating it as narration", () => {
  const text = "— Они говорили, Драко, — произнесла Гермиона спокойно.";
  const parsed = extractChapterDialogue(text);
  assert.ok(parsed.segments.some(item => item.spokenText === "Они говорили, Драко,"));
  assert.ok(!parsed.unclassifiedSource.some(item => item.text.includes("Они говорили")));
});
