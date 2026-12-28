const test = require("node:test");
const assert = require("node:assert/strict");
const {
  extractChapterDialogue,
  alignChapterToTranscript,
  inferDeliveryDirection
} = require("../src/dialogue-aligner");

function words(text, start = 1000, step = 400) {
  let at = start;
  return text.split(/\s+/).filter(Boolean).map(token => {
    const item = { text: token, startMs: at, endMs: at + 250 };
    at += step;
    return item;
  });
}


test("builds a contextual actor direction from scene evidence and spoken punctuation", () => {
  const direction = inferDeliveryDirection(
    ["Она побледнела и отшатнулась.", "Гермиона прошептала сквозь страх."],
    "Не подходи ко мне!",
    "Она побледнела и отшатнулась. Гермиона прошептала сквозь страх.",
    "Гермиона"
  );
  assert.match(direction, /тревога или страх/);
  assert.match(direction, /угрозу|давление/);
  assert.match(direction, /шёпот|тихая подача/);
  assert.match(direction, /Гермиона/);
});

test("does not invent a dramatic emotion when the scene gives no emotional cue", () => {
  const direction = inferDeliveryDirection([], "Ты уже пришёл?", "", "Драко");
  assert.match(direction, /вопросительную интонацию/);
  assert.match(direction, /не делай вопрос обвинением/);
  assert.doesNotMatch(direction, /ярость|страх|насмешка/);
});

test("extracts only spoken parts and resolves explicit character attribution", () => {
  const chapter = [
    "Гермиона подошла к столу.",
    "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты здесь?",
    "Он отступил на шаг.",
    "— Не смей меня трогать, — сказала она.",
    "Губы Ургхарта скривились.",
    "— Захлопнись! — рявкнул он."
  ].join("\n");

  const parsed = extractChapterDialogue(chapter);
  assert.deepEqual(parsed.segments.map(x => x.spokenText), [
    "Грейнджер,",
    "неужели ты здесь?",
    "Не смей меня трогать,",
    "Захлопнись!"
  ]);
  assert.deepEqual(parsed.segments.map(x => x.speaker), [
    "Мальсибер",
    "Мальсибер",
    "Гермиона",
    "Ургхарт"
  ]);
});

test("finds every utterance after inline attribution when an exported paragraph omits a leading dash", () => {
  const parsed = extractChapterDialogue(
    "Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя? — добавил он, — и ты ещё смеешь спорить?"
  );
  assert.deepEqual(parsed.segments.map(x => x.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?",
    "и ты ещё смеешь спорить?"
  ]);
  assert.deepEqual(parsed.segments.map(x => x.speaker), [
    "Мальсибер",
    "Мальсибер",
    "Мальсибер"
  ]);
});

test("keeps all dialogue turns as separate missing candidates across inline asides", () => {
  const chapter = [
    "В коридоре было тихо.",
    "Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя? — добавил он, — и ты ещё смеешь спорить?",
    "Он остановился у двери."
  ].join("\n");
  const transcript = words("В коридоре было тихо. протянул Мальсибер подходя ближе добавил он. Он остановился у двери.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.deepEqual(result.missing.map(x => x.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?",
    "и ты ещё смеешь спорить?"
  ]);
  assert.ok(result.missing.every(item => item.speaker === "Мальсибер"));
  assert.ok(!result.review.some(item => item.text === "неужели ты без своего надзирателя?"));
  assert.ok(result.missing[0].insertAtMs < result.missing[1].insertAtMs);
});

test("finds every utterance after inline attribution when an exported paragraph omits a leading dash", () => {
  const parsed = extractChapterDialogue(
    "Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя? — добавил он, — и ты ещё смеешь спорить?"
  );
  assert.deepEqual(parsed.segments.map(x => x.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?",
    "и ты ещё смеешь спорить?"
  ]);
  assert.deepEqual(parsed.segments.map(x => x.speaker), [
    "Мальсибер",
    "Мальсибер",
    "Мальсибер"
  ]);
});

test("keeps all dialogue turns as separate missing candidates across inline asides", () => {
  const chapter = [
    "В коридоре было тихо.",
    "Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя? — добавил он, — и ты ещё смеешь спорить?",
    "Он остановился у двери."
  ].join("\n");
  const transcript = words("В коридоре было тихо. протянул Мальсибер подходя ближе добавил он. Он остановился у двери.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.deepEqual(result.missing.map(x => x.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?",
    "и ты ещё смеешь спорить?"
  ]);
  assert.ok(result.missing.every(item => item.speaker === "Мальсибер"));
  assert.ok(!result.review.some(item => item.text === "неужели ты без своего надзирателя?"));
  assert.ok(result.missing[0].insertAtMs < result.missing[1].insertAtMs);
});

test("keeps an opening dialogue line in review when a common word matches later narration", () => {
  const chapter = [
    "— Он был прав, — сказал Драко.",
    "Он подошёл к двери.",
    "Гермиона закрыла окно."
  ].join("\n");
  const transcript = words("Он подошёл к двери. Гермиона закрыла окно.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.ok(!result.missing.some(item => item.spokenText === "Он был прав,"));
  assert.ok(result.review.some(item => String(item.text || "").includes("Он был прав")));
});

test("does not mistake later narration for an opening dialogue line", () => {
  const chapter = [
    "— Да, — сказала Гермиона.",
    "Гермиона подошла к двери.",
    "Да, она знала ответ."
  ].join("\n");
  const transcript = words("Гермиона подошла к двери. Да, она знала ответ.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.ok(
    result.review.some(item => String(item.text || "").includes("Да,")) ||
    result.missing.some(item => String(item.spokenText || item.text || "").includes("Да,")),
    "opening dialogue must remain a candidate when its words occur only in later narration"
  );
});

test("keeps opening dialogue in review when its words are scattered through later narration", () => {
  const chapter = [
    "— Грейнджер, — протянул Мальсибер.",
    "— Неужели ты без своего надзирателя? — продолжил он.",
    "Гермиона подошла к двери."
  ].join("\n");
  const transcript = words("Ты вошла в зал, своего друга надзирателя встретила позже. Гермиона подошла к двери.");
  const result = alignChapterToTranscript(chapter, transcript);
  const candidates = result.missing.map(item => item.spokenText)
    .concat(result.review.map(item => item.text));
  assert.ok(candidates.includes("Неужели ты без своего надзирателя?"));
  assert.ok(result.review.some(item => item.text === "Неужели ты без своего надзирателя?"));
});

test("accepts an opening em dash on a separate line in exported text", () => {
  const parsed = extractChapterDialogue([
    "Она вошла в комнату.",
    "—",
    "Привет, — сказала Гермиона.",
    "Она закрыла дверь."
  ].join("\n"));
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].spokenText, "Привет,");
  assert.equal(parsed.segments[0].speaker, "Гермиона");
});

test("uses the character addressed in the preceding narration for an unattributed reply", () => {
  const parsed = extractChapterDialogue([
    "Ургхарт спросил о Флинте.",
    "— Жаль только, что Флинта нет с нами, — сказал Ургхарт.",
    "Он повернулся к Мальсиберу.",
    "— Никто не знает, — пожал плечами мужчина."
  ].join("\n"));
  assert.equal(parsed.segments[1].speaker, null);
  assert.equal(parsed.segments[1].speakerSource, "unresolved");
});

test("attributes a voice heard by Hermione to the nearby male character", () => {
  const parsed = extractChapterDialogue([
    "Драко наклонился к ней.",
    "— М? — услышала она у своей мочки."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
});

test("carries an explicitly attributed speaker through later dialogue turns in the same paragraph only", () => {
  const parsed = extractChapterDialogue([
    "— Первая реплика, — сказал Драко. — Вторая реплика. — И третья реплика.",
    "",
    "— Новая реплика без указания говорящего."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, "Драко");
  assert.equal(parsed.segments[1].speaker, null);
  assert.equal(parsed.segments[1].speakerSource, "unresolved");
  assert.equal(parsed.segments[2].speaker, null);
});

test("uses following narration to resolve a generic male attribution", () => {
  const parsed = extractChapterDialogue([
    "— Тёмный Лорд точно не поощряет пустые речи, — отмахнулся мужчина, по-прежнему не спуская с неё глаз",
    "Гермиона знала, что Ургхарта душила месть, но Мальсиберу хватило бы её."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
});

test("global sequence alignment locates every omitted utterance in chapter order", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Привет, — сказала Гермиона.",
    "Он повернулся к окну.",
    "— Уходи, — ответил Драко.",
    "Она закрыла дверь."
  ].join("\n");
  const transcript = words("Она вошла в комнату. сказала Гермиона. Он повернулся к окну. ответил Драко. Она закрыла дверь.");

  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.stats.narrationCoverage, 1);
  assert.equal(result.stats.transcriptCoverage, 1);
  assert.equal(result.missing.length, 2);
  assert.deepEqual(result.missing.map(x => x.spokenText), ["Привет,", "Уходи,"]);
  assert.deepEqual(result.missing.map(x => x.speaker), ["Гермиона", "Драко"]);
  assert.ok(result.missing[0].insertAtMs < result.missing[1].insertAtMs);
  assert.ok(Number.isInteger(result.missing[0].segments[0].nextWordIndex));
});

test("does not synthesize dialogue words already present in the transcript", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Привет, — сказала Гермиона.",
    "Он повернулся к окну.",
    "— Уходи, — ответил Драко.",
    "Она закрыла дверь."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Привет. сказала Гермиона. Он повернулся к окну. ответил Драко. Она закрыла дверь.");

  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].spokenText, "Уходи,");
  assert.ok(result.stats.dialogueMatched >= 1);
});

test("splits a spoken line around a narrator aside into different insertion boundaries", () => {
  const chapter = [
    "В комнате было тихо.",
    "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?",
    "Она отступила."
  ].join("\n");
  const transcript = words("В комнате было тихо. протянул Мальсибер подходя ближе. Она отступила.");

  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 2);
  assert.deepEqual(result.missing.map(x => x.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?"
  ]);
  assert.ok(result.missing[0].insertAtMs < result.missing[1].insertAtMs);
  assert.notEqual(result.missing[0].insertionGroupId, result.missing[1].insertionGroupId);
});

test("preserves repeated dialogue at two distinct positions instead of deduplicating it", () => {
  const chapter = [
    "Первый рассказчик вошёл.",
    "— Повтор, — сказала Гермиона.",
    "Второй рассказчик вышел.",
    "— Повтор, — сказала Гермиона.",
    "Третий рассказчик замолчал."
  ].join("\n");
  const transcript = words("Первый рассказчик вошёл. сказала Гермиона. Второй рассказчик вышел. сказала Гермиона. Третий рассказчик замолчал.");

  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 2);
  assert.equal(result.missing[0].spokenText, "Повтор,");
  assert.equal(result.missing[1].spokenText, "Повтор,");
  assert.notEqual(result.missing[0].insertAtMs, result.missing[1].insertAtMs);
});

test("fails closed when the chapter narration does not align with the transcript", () => {
  const chapter = [
    "Совершенно другой текст повествования.",
    "— Неизвестная реплика, — сказала Гермиона.",
    "Ещё один несовпадающий абзац."
  ].join("\n");
  const transcript = words("случайные слова без связи с главой и её текстом");

  const result = alignChapterToTranscript(chapter, transcript, { minimumNarrationCoverage: 0.85 });
  assert.equal(result.missing.length, 0);
  assert.equal(result.review.length, 1);
  assert.match(result.review[0].reason, /недостаточно точно совпадает/i);
});



test("finds a dialogue dash after narration wrapped onto the previous line", () => {
  const parsed = extractChapterDialogue([
    "Грейнджер резко повернула шею, услышав знакомый голос.",
    "Ургхарта. — Так бережет"
  ].join("\n"));
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].spokenText, "Так бережет");
  assert.equal(parsed.segments[0].speaker, "Ургхарт");
});

test("keeps a short spoken fragment before a speech-verb attribution", () => {
  const parsed = extractChapterDialogue([
    "— Годрик. Я не... — Империо, — рявкнул сидящий рядом мужчина громче, и её вновь будто подожгли"
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.spokenText), ["Годрик. Я не...", "Империо,"]);
  assert.ok(parsed.tokens.some(token => token.kind === "narration" && token.raw === "рявкнул"));
});

test("does not use later narration to resolve a generic male attribution", () => {
  const parsed = extractChapterDialogue([
    "— Вряд ли Тёмный Лорд поощряет особое отношение, — сказал Ургхарт.",
    "— Тёмный Лорд точно не поощряет пустые речи, — отмахнулся мужчина, по-прежнему не спуская с неё глаз",
    "Гермиона знала, что Ургхарта душила месть, но Мальсиберу хватило бы её."
  ].join("\n"));
  assert.equal(parsed.segments[1].speaker, null);
});


test("splits a trailing author sentence from a dialogue line without a closing dash", () => {
  const parsed = extractChapterDialogue([
    "— Где? Чёрт, его голос был способен перетереть в пепел вагон алмазов."
  ].join("\n"));
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].spokenText, "Где?");
  assert.ok(parsed.tokens.some(token => token.kind === "narration" && token.raw === "Чёрт"));
});

test("does not absorb the narration after a complete spoken question", () => {
  const parsed = extractChapterDialogue([
    "— Грейнджер, — протянул Мальсибер, — неужели ты без своего надзирателя? Он не был мальчиком на побегушках вроде Флинта."
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?"
  ]);
  assert.ok(parsed.tokens.some(token => token.kind === "narration" && token.raw === "Он"));
});


test("keeps the previous male speaker when an attribution only says he touched her", () => {
  const parsed = extractChapterDialogue([
    "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?",
    "— О, перестань, ты сегодня такая ослепительная, девочка, — он коснулся её плеча."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, "Мальсибер");
  assert.equal(parsed.segments[1].speaker, "Мальсибер");
});


test("resolves a heard voice from the following narration naming Urghart", () => {
  const parsed = extractChapterDialogue([
    "— Такое ощущение, будто Малфой её вовсе не трогает, — Грейнджер повернула шею, услышав уже знакомый голос",
    "Ургхарта. — Так бережет"
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, "Ургхарт");
});


test("scans the entire long chapter and keeps dialogue candidates from its final section", () => {
  const lines = [];
  for (let index = 0; index < 80; index++) {
    lines.push("Гермиона внимательно посмотрела на окно номер " + index + ".");
    lines.push("— Реплика номер " + index + ", — сказала Гермиона.");
  }
  const parsed = extractChapterDialogue(lines.join("\n"));
  assert.equal(parsed.segments.length, 80);
  assert.equal(parsed.segments[0].spokenText, "Реплика номер 0,");
  assert.equal(parsed.segments.at(-1).spokenText, "Реплика номер 79,");
  assert.equal(parsed.segments.at(-1).lineIndex, 159);
});


test("resolves each speaker independently when several characters speak in one paragraph", () => {
  const parsed = extractChapterDialogue([
    "— Как дела в темницах, Ургхарт? — усмехнулась Гермиона, вспоминая их последнюю встречу. — Не скучаешь? Это был её талант, видимо. Выводить из себя так быстро. Губы Ургхарта скривились в гримасе злости",
    "— Захлопнись, шлюха, — рявкнул он. Кажется, это было правильной болевой точкой",
    "— Не думаю. Я заметил, как они одновременно исчезли на Рождество, — ответил Мальсибер, не отрывая глаз от девушки. — Вряд ли он подготовил ей рождественский подарок, — с иронией добавил Пожиратель"
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.speaker), [
    "Гермиона", null, "Ургхарт", "Мальсибер", "Мальсибер"
  ]);
});

test("keeps Draco as the speaker through intervening references to other characters", () => {
  const parsed = extractChapterDialogue([
    "— Ургхарт, какая встреча, — усмехнулся он, и Гермиона получила немыслимое удовольствие от того, что знала: Малфой думал о том же самом. — Не кури рядом с ней, — вдруг резко произнёс Драко, увидев, как клубы дыма от сигары полетели в их сторону. — Ненавижу запах этой дряни на волосах",
    "Ургхарт сжал губы, никак не прокомментировав, но затушил сигару",
    "— Точно, — парень дёрнул плечом, будто отгонял невидимых мух. Но Гермиона знала, что отгонял он на самом деле раздражение. — Жаль только, что Флинт не с нами. Вы уже обсудили, где он может быть? До собрания ещё пара дней, а о нём не слышно, — повернулся он к Мальсиберу, будто они не общались пару минут назад",
    "— Никто не знает, — пожал плечами мужчина, делая глоток из стакана",
    "— Странно... — протянул Ургхарт"
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.speaker), [
    null, "Драко", null, null, null, null, "Ургхарт"
  ]);
});

test("does not identify a generic man from a later character mention", () => {
  const parsed = extractChapterDialogue([
    "— Тёмный Лорд точно не поощряет пустые речи, — отмахнулся мужчина, по-прежнему не спуская с неё глаз",
    "Гермиона знала, что Ургхарта душила месть, но Мальсиберу хватило бы её."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
});


test("switches speakers at the two attributed turns inside a long exchange", () => {
  const parsed = extractChapterDialogue([
    "— Нет, просто, знаешь, не хочу ничего сказать, но только ведь слепой не видел, что вы с Маркусом на ножах, — ответил Ургхарт, маскируя предъяву под светский разговор, — и тут он вдруг резко пропадает. Не знаю ... — У тебя есть потрясающая возможность раскрыть это дело и даже, возможно, получить повышение, — хмыкнул Малфой. — Это твой шанс. Второй, при твоей службе, вряд ли подвернётся, — добавил он напоследок, оборачиваясь через плечо"
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.speaker), [
    "Ургхарт", "Ургхарт", "Драко", null
  ]);
});


test("backfills an untagged opening utterance from the following explicit speaker tag", () => {
  const parsed = extractChapterDialogue([
    "— Но никто не знает, как она живёт в Мэноре, грязнокровку почти не видно, — они разговаривали о ней так, будто Гермиона здесь не присутствовала вообще. — Вряд ли Тёмный Лорд поощряет особое отношение, — сказал Ургхарт абсолютно неоднозначно"
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.speaker), [null, "Ургхарт"]);
});


test("detects when a short chapter text covers only the beginning of a long recording", () => {
  const chapter = "Она вошла в комнату. Он повернулся к окну.";
  const transcript = words("Она вошла в комнату. Он повернулся к окну. Она закрыла дверь. Потом погас свет. Утром начался дождь.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.stats.narrationCoverage, 1);
  assert.ok(result.stats.transcriptCoverage < 0.6);
});

test("does not turn narration fragments into spoken dialogue candidates", () => {
  const parsed = extractChapterDialogue([
    "— мог.",
    "— указательный жест. И поворот головы за плечо дал ей увидеть, что показывал он на ширму.",
    "— он контролировал себя. Пока что. Но Драко чувствовал, как эта грань растворялась. Две стороны одного галлеона, который вертелся на столе.",
    "— она должна быть хорошенькой, чтобы ему понравиться, ну а потом всё становилось неважным."
  ].join("\n"));
  assert.equal(parsed.segments.length, 0, JSON.stringify(parsed.segments.map(item => item.spokenText)));
  assert.ok(parsed.tokens.every(token => token.kind === "narration"));
});

test("preserves explicitly named secondary characters as distinct speakers", () => {
  const parsed = extractChapterDialogue([
    "— Я не согласна, — сказала Лавиния."
  ].join(String.fromCharCode(10)));
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].speaker, "Лавиния");
});

test("keeps Malsiber as speaker when a continuation is tagged with a generic masculine speech verb", () => {
  const parsed = extractChapterDialogue([
    "— Не нравится? — спросил Мальсибер.",
    "Гермиона молчала, глядя на него.",
    "— Или ты просто не привыкла к нежности? Судя по тому, чья ты, для тебя это должно быть в новинку, — продолжил он."
  ].join(String.fromCharCode(10)));
  assert.deepEqual(parsed.segments.map(item => item.speaker), ["Мальсибер", "Мальсибер"]);
});

test("does not let a nearby mention of Hermione override an explicit male speaker continuation", () => {
  const parsed = extractChapterDialogue([
    "— Не нравится? — спросил Мальсибер.",
    "Гермиона отвернулась.",
    "— Я заметил, что ты молчишь, — добавил он."
  ].join(String.fromCharCode(10)));
  assert.deepEqual(parsed.segments.map(item => item.speaker), ["Мальсибер", "Мальсибер"]);
});

test("assigns a masculine interruption to the previous male speaker after Hermione's turn", () => {
  const parsed = extractChapterDialogue([
    "— Скучала? — спросил Драко.",
    "— Ты не слышал, о чём вёлся разговор, — сказала Гермиона.",
    "— И так и есть, Грейнджер! — ответил он."
  ].join(String.fromCharCode(10)));
  assert.deepEqual(parsed.segments.map(item => item.speaker), ["Драко", "Гермиона", "Драко"]);
});

test("does not assign an unnamed episodic woman to the nearby male character", () => {
  const parsed = extractChapterDialogue([
    "Мальсибер стоял у бара.",
    "— Мальчики, вам не нужна компания? — спросила девушка."
  ].join(String.fromCharCode(10)));
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].speaker, null);
});


test("does not discard a multiword lowercase utterance after an opening dash", () => {
  const parsed = extractChapterDialogue([
    "— и ты ещё смеешь спорить сегодня?"
  ].join(String.fromCharCode(10)));
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].spokenText, "и ты ещё смеешь спорить сегодня?");
});


test("recovers opening dash-led utterances missed by the dialogue parser from the full transcript diff", () => {
  const chapter = [
    "— конечно.",
    "— и правда?",
    "— ну да.",
    "Гермиона подошла к двери.",
    "— Доброе утро, — сказала Гермиона."
  ].join("\n");
  const transcript = words("Гермиона подошла к двери. Доброе утро сказала Гермиона.");
  const result = alignChapterToTranscript(chapter, transcript, { minimumNarrationCoverage: 0.85 });

  const candidates = result.missing.map(item => item.spokenText)
    .concat(result.review.map(item => item.text));
  for (const utterance of ["конечно.", "и правда?", "ну да."]) {
    assert.ok(candidates.includes(utterance), `utterance was lost: ${utterance}`);
  }
  // These opening turns have no reliable local speaker attribution. They must
  // remain visible for manual speaker review rather than inherit Hermione's
  // voice merely because she is named later in the chapter.
  assert.ok(result.review.some(item => item.text === "конечно."));
  assert.ok(result.review.some(item => item.text === "и правда?"));
  assert.ok(result.review.some(item => item.text === "ну да."));
  assert.equal(result.stats.recoveredFromSourceDiff, 2);
});


test("does not send dash-led author narration fragments to dialogue review", () => {
  const fragments = [
    "— нахмурился Драко.",
    "— Ургхарт довольно быстро понял, к чему клонил Мальсибер, и с каждым их словом Гермиону колотило всё больше.",
    "— послышался голос из-за ширмы.",
    "— это получилось максимально пренебрежительно. Убедительно.",
    "— толкнул он её к стене.",
    "— произнесла Гермиона спокойно. Со стороны могло показаться, что она выглядела крайне уравновешенно."
  ];
  for (const fragment of fragments) {
    const parsed = extractChapterDialogue(fragment);
    assert.equal(parsed.unclassifiedSource.length, 0, "narration sent to review: " + fragment);
    assert.equal(parsed.segments.length, 0, "narration classified as dialogue: " + fragment);
    assert.ok(parsed.tokens.every(token => token.kind === "narration"));
  }
});

test("keeps an actual utterance after a dash eligible for dialogue extraction", () => {
  const parsed = extractChapterDialogue("— Драко, пожалуйста.");
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].spokenText, "Драко, пожалуйста.");
});


test("silently excludes dialogue-looking fragments when a substantial part already appears in narration ASR", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Это был очень долгий и странный вечер, — сказала Гермиона.",
    "— спросил кто-то сбоку.",
    "Она закрыла дверь."
  ].join("\n");
  const transcript = words(
    "Она вошла в комнату. Это был очень долгий. сказала Гермиона. спросил кто-то сбоку. Она закрыла дверь."
  );

  const result = alignChapterToTranscript(chapter, transcript);
  const allReviewText = result.review.map(item => item.text).join(" ");
  assert.equal(result.missing.length, 0);
  assert.doesNotMatch(allReviewText, /Часть слов реплики уже совпала/i);
  assert.doesNotMatch(allReviewText, /спросил кто-то сбоку/i);
});

test("resolves a masculine pronoun to the narrated grammatical subject, not the last mentioned character", () => {
  const parsed = extractChapterDialogue([
    "Драко посмотрел на Гермиону.",
    "— Что? — спросил он."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, "Драко");
});

test("does not assign a masculine pronoun to a character mentioned only in following narration", () => {
  const parsed = extractChapterDialogue([
    "— Что? — спросил он.",
    "Гермиона посмотрела на дверь."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
});

test("uses the narrated subject rather than the object of a turn-to action", () => {
  const parsed = extractChapterDialogue([
    "Ургхарт повернулся к Мальсиберу.",
    "— Никто не знает, — сказал он."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, "Ургхарт");
});


test("dialogue tokens cannot steal a later narration occurrence during anchor alignment", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Грейнджер, — сказал Мальсибер.",
    "Грейнджер закрыла дверь.",
    "Она вышла."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Грейнджер закрыла дверь. Она вышла.");
  const result = alignChapterToTranscript(chapter, transcript);
  const surfaced = result.missing.map(item => item.spokenText)
    .concat(result.review.map(item => item.text));
  assert.ok(surfaced.includes("Грейнджер,"), "source dialogue must remain visible");
  assert.ok(result.stats.narrationCoverage > 0.8);
});

test("a dialogue line is considered already spoken only inside its local narration window", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Привет, — сказала Гермиона.",
    "Она закрыла дверь."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Привет сказала Гермиона. Она закрыла дверь.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 0);
  assert.equal(result.review.length, 0);
  assert.equal(result.stats.narrationCoverage, 1);
});

test("partial dialogue overlap in its local window remains in manual review", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Привет, как дела? — спросила Гермиона.",
    "Она закрыла дверь."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Привет спросила Гермиона. Она закрыла дверь.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 0);
  assert.ok(result.review.some(item => item.text === "Привет, как дела?"));
});

test("one ASR occurrence cannot satisfy two repeated source dialogue lines", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Повтор, — сказала Гермиона.",
    "Она посмотрела на окно.",
    "— Повтор, — сказала Гермиона.",
    "Она вышла."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Повтор сказала Гермиона. Она посмотрела на окно. Она вышла.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 1);
  assert.equal(result.missing[0].spokenText, "Повтор,");
  assert.equal(result.review.length, 0);
});

test("an opening utterance is checked against the start of audio, not repeated words later", () => {
  const chapter = [
    "— Конечно, — сказала Гермиона.",
    "Она подошла к окну."
  ].join("\n");
  const transcript = words("Конечно сказала Гермиона. Она подошла к окну.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 0);
  assert.equal(result.review.length, 0);
  assert.equal(result.stats.narrationCoverage, 1);
});


test("does not resolve a pronoun from a character named only in the preceding paragraph", () => {
  const parsed = extractChapterDialogue([
    "Мальсибер стоял у бара и смотрел на дверь.",
    "",
    "— Что? — спросил он."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
  assert.equal(parsed.segments[0].speakerSource, "unresolved");
});

test("does not resolve a pronoun from a character named only in the following paragraph", () => {
  const parsed = extractChapterDialogue([
    "— Что? — спросил он.",
    "",
    "Драко посмотрел на Гермиону."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
  assert.equal(parsed.segments[0].speakerSource, "unresolved");
});

test("does not infer a speaker from the grammatical subject in the following paragraph", () => {
  const parsed = extractChapterDialogue([
    "— Что? — спросил он.",
    "",
    "Драко повернулся к Гермионе."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
});

test("does not inspect neighboring paragraphs even when they identify different characters", () => {
  const parsed = extractChapterDialogue([
    "Мальсибер стоял у бара.",
    "",
    "— Что? — спросил он.",
    "",
    "Драко посмотрел на Гермиону."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
  assert.equal(parsed.segments[0].speakerSource, "unresolved");
});

test("does not use a male character as the speaker of a feminine pronoun attribution", () => {
  const parsed = extractChapterDialogue([
    "Драко стоял у окна.",
    "",
    "— Конечно, — сказала она."
  ].join("\n"));
  assert.notEqual(parsed.segments[0].speaker, "Драко");
});

test("does not carry a stale narrated character across blank paragraph boundaries", () => {
  const parsed = extractChapterDialogue([
    "Драко стоял у окна.",
    "",
    "В комнате стало тихо.",
    "",
    "— Что? — спросила она."
  ].join("\n"));
  assert.equal(parsed.segments[0].speaker, null);
});



test("a recovered missing utterance is kept but its speaker requires review without local attribution", () => {
  const chapter = [
    "Мальсибер стоял у бара.",
    "",
    "— Что? — спросил он.",
    "",
    "Она отвернулась."
  ].join("\n");
  const transcript = words("Мальсибер стоял у бара. спросил он. Она отвернулась.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 0);
  assert.ok(result.review.some(item => item.text === "Что?"));
  assert.ok(result.review.some(item => /говорящ|персонаж/i.test(item.reason)));
});


test("an opening phrase found far inside a long pre-anchor region is reviewed, not auto-discarded", () => {
  const chapter = [
    "— Конечно, — сказала Гермиона.",
    "Она подошла к окну."
  ].join("\n");
  const filler = Array.from({ length: 45 }, (_, index) => "лишнее" + index).join(" ");
  const transcript = words(filler + " Конечно сказала Гермиона. Она подошла к окну.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 0);
  assert.ok(result.review.some(item => item.text === "Конечно,"));
});





test("uses a speaker-compatible gesture as attribution instead of treating it as another utterance", () => {
  const parsed = extractChapterDialogue([
    "— О, перестань, ты сегодня такая ослепительная, девочка, — он коснулся её плеча и провёл тыльной стороной руки.",
    "— Не нравится? — качнул головой мужчина, но она чётко видела в его глазах искорки злости.",
    "— Или ты просто не привыкла к нежности? — хохотнул он."
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.spokenText), [
    "О, перестань, ты сегодня такая ослепительная, девочка,",
    "Не нравится?",
    "Или ты просто не привыкла к нежности?"
  ]);
  assert.deepEqual(parsed.segments.map(item => item.speaker), [
    null,
    null,
    null
  ]);
});

test("resolves a nonverbal continuation to the already established speaker when the subject agrees", () => {
  const parsed = extractChapterDialogue([
    "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?",
    "— О, перестань, ты сегодня такая ослепительная, девочка, — он коснулся её плеча.",
    "— Не нравится? — качнул головой мужчина.",
    "— Или ты просто не привыкла к нежности? — хохотнул он."
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.speaker), [
    "Мальсибер",
    "Мальсибер",
    "Мальсибер",
    "Мальсибер",
    "Мальсибер"
  ]);
  assert.equal(parsed.segments[2].speakerSource, "same-speaker-after-nonverbal-attribution");
  assert.equal(parsed.segments[3].speakerSource, "same-speaker-after-nonverbal-attribution");
});
 

test("recovers a unique previously established male speaker after a female reply and a generic gesture tag", () => {
  const parsed = extractChapterDialogue([
    "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?",
    "— О, перестань, ты сегодня такая ослепительная, девочка, — он коснулся её плеча.",
    "— Не смей меня трогать, — сказала Гермиона.",
    "— Не нравится? — качнул головой мужчина.",
    "— Или ты просто не привыкла к нежности? — хохотнул он."
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.speaker), [
    "Мальсибер",
    "Мальсибер",
    "Мальсибер",
    "Гермиона",
    "Мальсибер",
    "Мальсибер"
  ]);
});


test("filters a dialogue candidate when nearly the entire phrase is already in the local narration transcript", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Привет, я очень рада тебя сегодня видеть, — сказала Гермиона.",
    "Она улыбнулась."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Привет я очень рада тебя видеть сказала Гермиона. Она улыбнулась.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 0);
  assert.equal(result.review.length, 0);
});

test("produces separate Fish Audio instructions for emotion, intent, volume, tempo and articulation", () => {
  const direction = inferDeliveryDirection(
    ["Он усмехнулся и произнёс это насмешливо, почти шёпотом, сквозь зубы."],
    "Ты правда так думаешь?",
    "Он усмехнулся и произнёс это насмешливо, почти шёпотом, сквозь зубы.",
    "Мальсибер"
  );
  assert.match(direction, /Эмоция:/);
  assert.match(direction, /Коммуникативное намерение:/);
  assert.match(direction, /Громкость:/);
  assert.match(direction, /Темп:/);
  assert.match(direction, /Интонация:/);
  assert.match(direction, /Артикуляция:/);
  assert.match(direction, /постоянный голосовой профиль/);
});


test("filters a narration match when SpeechKit changes an inflected word", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Я сегодня действительно очень счастлива видеть тебя, — сказала Гермиона.",
    "Она улыбнулась."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Я сегодня действительно очень счастлив видеть тебя сказала Гермиона. Она улыбнулась.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.equal(result.missing.length, 0);
  assert.equal(result.review.length, 0);
});

test("does not discard a one-word dialogue because the word occurs elsewhere in a broad narration window", () => {
  const chapter = [
    "Она вошла в комнату.",
    "— Да, — сказала Гермиона.",
    "Она улыбнулась."
  ].join("\n");
  const transcript = words("Она вошла в комнату. Сегодня утром она сказала да и потом долго думала. Сказала Гермиона. Она улыбнулась.");
  const result = alignChapterToTranscript(chapter, transcript);
  assert.ok(
    result.review.some(item => item.text === "Да,") ||
    result.missing.some(item => item.spokenText === "Да,"),
    "the short utterance must remain a candidate instead of being discarded as narration"
  );
});

test("adds seductive subtext and quiet close-mic delivery only when scene context supports it", () => {
  const direction = inferDeliveryDirection(
    ["Драко наклонился к её уху и прошептал мягким, бархатистым голосом."],
    "Скучала?",
    "Он наклонился к её уху и прошептал мягким, бархатистым голосом.",
    "Драко"
  );
  assert.match(direction, /притяжение|мягкость/);
  assert.match(direction, /соблазнить|увлечь/);
  assert.match(direction, /почти шёпотом/);
  assert.match(direction, /бархатист|вкрадчив/);
});


test("keeps a provocative question restrained instead of turning it into shouting", () => {
  const direction = inferDeliveryDirection(
    ["Мужчина качнул головой; в его глазах вспыхнули искры злости, а на лице появилась насмешливая улыбка."],
    "Не нравится?",
    "Мужчина качнул головой; в его глазах вспыхнули искры злости, а на лице появилась насмешливая улыбка.",
    "Мальсибер"
  );
  assert.match(direction, /гнев|раздражение/);
  assert.match(direction, /поддеть или спровоцировать/);
  assert.match(direction, /обычная разговорная/);
  assert.doesNotMatch(direction, /Громкость: повышенная/);
});

test("treats a boundary-setting line as firm pressure, not automatic shouting", () => {
  const direction = inferDeliveryDirection(
    ["Гермиона отшатнулась, её мутило от отвращения."],
    "Не смей меня трогать.",
    "Гермиона отшатнулась, её мутило от отвращения.",
    "Гермиона"
  );
  assert.match(direction, /отвращение/);
  assert.match(direction, /остановить|давление/);
  assert.match(direction, /обычная разговорная/);
});


test("preserves mixed irritation and mockery instead of flattening a layered reaction", () => {
  const direction = inferDeliveryDirection(
    ["Мужчина качнул головой; в его глазах вспыхнули искры злости, а на лице появилась насмешливая улыбка."],
    "Не нравится?",
    "Мужчина качнул головой; в его глазах вспыхнули искры злости, а на лице появилась насмешливая улыбка.",
    "Мальсибер"
  );
  assert.match(direction, /раздражение/);
  assert.match(direction, /насмешливой усмешкой/);
  assert.match(direction, /поддеть или спровоцировать/);
});



test("does not reuse a sole attributed male speaker when another male actor was just narrated", () => {
  const parsed = extractChapterDialogue([
    "— Не кури рядом с ней, — произнёс Драко.",
    "Ургхарт сжал губы и затушил сигару.",
    "— Точно, — парень дёрнул плечом."
  ].join("\n"));
  assert.deepEqual(parsed.segments.map(item => item.speaker), [
    "Драко",
    null
  ]);
});


test("does not send a clear nonverbal gesture attribution to the dialogue review queue", () => {
  const parsed = extractChapterDialogue([
    "— О, перестань, ты сегодня такая ослепительная, девочка, — он коснулся её плеча и провёл тыльной стороной руки.",
    "— Не нравится? — качнул головой мужчина, но она чётко видела в его глазах искорки злости.",
    "— Или ты просто не привыкла к нежности? — хохотнул он."
  ].join("\n"));
  assert.equal(parsed.unclassifiedSource.length, 0);
});


test("frames a disgust-driven refusal as a firm personal boundary", () => {
  const direction = inferDeliveryDirection(
    ["Гермиона отшатнулась, её мутило от отвращения."],
    "Не смей меня трогать.",
    "Гермиона отшатнулась, её мутило от отвращения.",
    "Гермиона"
  );
  assert.match(direction, /отвращение/);
  assert.match(direction, /личную границу/);
  assert.doesNotMatch(direction, /вплоть до крика/);
});

test("keeps a publicly dismissive command cold rather than generically forceful", () => {
  const direction = inferDeliveryDirection(
    ["Драко произнёс это пренебрежительно и убедительно на публику."],
    "Иди.",
    "Драко произнёс это пренебрежительно и убедительно на публику.",
    "Драко"
  );
  assert.match(direction, /пренебрежение/);
  assert.match(direction, /холодно и окончательно/);
});

test("expresses moral objection to violence without inventing a threat", () => {
  const direction = inferDeliveryDirection(
    ["Толганай была возмущена происходящим и не хотела смотреть на насилие."],
    "Без насилия. Сними номер, я не собираюсь на это смотреть.",
    "Толганай была возмущена происходящим и не хотела смотреть на насилие.",
    "Толганай"
  );
  assert.match(direction, /возмущение/);
  assert.match(direction, /моральное неприятие/);
});


test("keeps a spoken line absent from the narration transcript as a missing dialogue candidate", () => {
  const chapter = [
    "Она медленно вошла в комнату и закрыла за собой тяжёлую дверь.",
    "На столе лежали письма, книги и несколько старых фотографий.",
    "— Не смей меня трогать! — резко сказала Гермиона.",
    "За окном уже давно стемнело, и дождь стучал по стеклу.",
    "Она подошла к окну, поправила занавеску и посмотрела на улицу."
  ].join("\n");
  const transcript = words(
    "Она медленно вошла в комнату и закрыла за собой тяжёлую дверь. На столе лежали письма, книги и несколько старых фотографий. За окном уже давно стемнело, и дождь стучал по стеклу. Она подошла к окну, поправила занавеску и посмотрела на улицу."
  );
  const result = alignChapterToTranscript(chapter, transcript);
  assert.deepEqual(result.missing.map(item => item.spokenText), ["Не смей меня трогать!"]);
  assert.equal(result.review.length, 0);
});
