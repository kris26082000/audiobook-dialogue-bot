"use strict";

const { inventorySourceText, assertInventoryCoverage } = require("./dialogue-inventory");

const SPEAKER_ALIASES = [
  { label: "Мальсибер", pattern: /мальсибер|пожирател/giu },
  { label: "Ургхарт", pattern: /ургхарт/giu },
  { label: "Гермиона", pattern: /гермион|грейнджер/giu },
  { label: "Драко", pattern: /драко|малфой/giu },
  { label: "Толганай", pattern: /толганай/giu },
  { label: "Эсма", pattern: /эсма/giu },
  { label: "Флинт", pattern: /флинт|маркус/giu }
];

const SPEECH_VERB = "(?:сказал[аи]?|ответил[аи]?|протянул[аи]?|прошептал[аи]?|усмехнул(?:ся|ась|а|и)?|хмыкнул(?:ся|ась|а|и)?|спросил[аи]?|крикнул[аи]?|рявкнул[аи]?|буркнул[аи]?|воскликнул[аи]?|добавил[аи]?|позвал[аи]?|бросил[аи]?|подал|отмахнул(?:ся|ась|а|и)?|прыснул[аи]?|произн[её]с|прошипел[аи]?|выкрикнул[аи]?|засмеял(?:ся|ась|а|и)?|хохотнул|предупредил[аи]?|огрызнул[аи]?|продолжил[аи]?|пожал)";
const WB = "(?<![\\p{L}\\p{N}])";
const WE = "(?![\\p{L}\\p{N}])";
const ATTRIBUTION_VERB = new RegExp(WB + SPEECH_VERB + WE, "iu");

function normalizeToken(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е");
}

function normalizeWordToken(value) {
  return normalizeToken(value).match(/[\p{L}\p{N}]+/u)?.[0] || "";
}

function characterNames(value) {
  const text = normalizeToken(value);
  const found = [];
  for (const entry of SPEAKER_ALIASES) {
    entry.pattern.lastIndex = 0;
    if (entry.pattern.test(text)) found.push(entry.label);
  }
  return found;
}

function lastCharacterName(value) {
  const text = normalizeToken(value);
  let best = null;
  for (const entry of SPEAKER_ALIASES) {
    entry.pattern.lastIndex = 0;
    let match;
    while ((match = entry.pattern.exec(text)) !== null) {
      if (!best || match.index > best.index) best = { label: entry.label, index: match.index };
      if (!match[0].length) entry.pattern.lastIndex++;
    }
  }
  return best?.label || null;
}

function lastNonHeroCharacterName(value) {
  const text = normalizeToken(value);
  let best = null;
  for (const entry of SPEAKER_ALIASES) {
    if (entry.label === "Гермиона") continue;
    entry.pattern.lastIndex = 0;
    let match;
    while ((match = entry.pattern.exec(text)) !== null) {
      if (!best || match.index > best.index) best = { label: entry.label, index: match.index };
      if (!match[0].length) entry.pattern.lastIndex++;
    }
  }
  return best?.label || null;
}



function lastNarratedActorName(value) {
  const text = normalizeToken(value);
  const actorVerb = /^(?:сказал[аи]?|ответил[аи]?|спросил[аи]?|прошептал[аи]?|крикнул[аи]?|рявкнул[аи]?|буркнул[аи]?|воскликнул[аи]?|добавил[аи]?|позвал[аи]?|усмехнул(?:ся|ась|а|и)?|хмыкнул(?:ся|ась|а|и)?|повернул[аи]?|повернулся|обернул[аи]?|обернулся|посмотрел[аи]?|взглянул[аи]?|наклонил(?:ся|ась|а|и)?|подошел|подошла|должен[аоы]?|предупреждал[аи]?|стоял[аи]?|находил[аи]?|знал[аи]?|чувствовал[аи]?|почувствовал[аи]?|заметил[аи]?|увидел[аи]?|услышал[аи]?|кивнул[аи]?|пожал[аи]?|отступил[аи]?|улыбнул(?:ся|ась|а|и)?|сжал[аи]?|обратился|перевел[аи]?|перевела)(?![\p{L}\p{N}])/iu;
  const preposition = /^(?:к|ко|на|у|от|для|с|со|о|об|из|в|во|за|перед|между|над|под|при)$/iu;
  let best = null;
  for (const entry of SPEAKER_ALIASES) {
    entry.pattern.lastIndex = 0;
    let match;
    while ((match = entry.pattern.exec(text)) !== null) {
      const previousWord = text.slice(0, match.index).trim().match(/[\p{L}\p{N}-]+$/u)?.[0] || "";
      if (preposition.test(previousWord)) continue;
      let end = match.index + match[0].length;
      while (/[\p{L}\p{N}-]/u.test(text[end] || "")) end++;
      const tail = text.slice(end).match(/^\s+((?:(?:не|молча|внезапно|резко|тихо|медленно|быстро|уже|по-прежнему)\s+){0,2})([\s\S]*)$/iu);
      if (!tail || !actorVerb.test(tail[2])) continue;
      if (!best || match.index > best.index) best = { label: entry.label, index: match.index };
      if (!match[0].length) entry.pattern.lastIndex++;
    }
  }
  const reaction = text.match(/(?:губы|взгляд|лицо|глаза|рука|плечи|брови|голос)\s+[^.!?]{0,80}(?:скрив|дрог|напряг|побледн|улыб|сжал|застыл|изменил|потепл|похолод)[^.!?]*/iu);
  if (reaction) {
    const reactionSpeaker = lastCharacterName(reaction[0]);
    if (reactionSpeaker) {
      const reactionIndex = text.indexOf(reaction[0]);
      if (!best || reactionIndex > best.index) best = { label: reactionSpeaker, index: reactionIndex };
    }
  }
  return best?.label || null;
}

function explicitSpeakerFromAttribution(value) {
  const rawText = String(value || "");
  const text = normalizeToken(rawText);
  const cue = new RegExp(WB + SPEECH_VERB + WE + "\\s+([^,.;!?—]{1,60})", "iu");
  const cueMatch = text.match(cue);
  if (cueMatch) {
    const subject = characterNames(cueMatch[1]);
    if (subject.length === 1) return subject[0];
  }
  // Keep explicitly named secondary characters as separate speakers.
  const namedSpeaker = rawText.match(new RegExp(WB + SPEECH_VERB + WE + "\\s+([А-ЯЁ][а-яё-]{1,30})", "u"));
  if (namedSpeaker && !/^(?:он|она|они|мужчина|парень|девушка)$/iu.test(namedSpeaker[1])) {
    return namedSpeaker[1];
  }

  for (const entry of SPEAKER_ALIASES) {
    entry.pattern.lastIndex = 0;
    const aliasMatch = entry.pattern.exec(text);
    if (!aliasMatch) continue;
    const tail = text.slice(aliasMatch.index + aliasMatch[0].length);
    if (new RegExp("^\\s+(?:[а-я-]+\\s+){0,2}" + SPEECH_VERB, "iu").test(tail)) {
      return entry.label;
    }
  }

  const raised = text.match(/(?<![\p{L}\p{N}])(?:поднял[аи]?|качнул[аи]?)\s+(?:брови|голову)\s+([а-я-]+)/iu);
  if (raised) {
    const subject = characterNames(raised[1]);
    if (subject.length === 1) return subject[0];
  }
  return null;
}


function paragraphSpeakerEvidence(value) {
  const text = String(value || "");
  const explicit = new Set();
  for (const fragment of text.split(/(?<=[.!?…])\s+|[—–]/u)) {
    const speaker = explicitSpeakerFromAttribution(fragment);
    if (speaker) explicit.add(speaker);
  }
  if (explicit.size === 1) return [...explicit][0];
  if (explicit.size > 1) return null;
  return lastNarratedActorName(text);
}

function paragraphExplicitSpeaker(value) {
  const text = String(value || "");
  if (!/[—–«»“”"]/u.test(text)) return null;
  const explicit = new Set();
  for (const fragment of text.split(/(?<=[.!?…])\s+|[—–]/u)) {
    const speaker = explicitSpeakerFromAttribution(fragment);
    if (speaker) explicit.add(speaker);
  }
  return explicit.size === 1 ? [...explicit][0] : null;
}

function resolveSurroundingParagraphSpeaker(currentAside, surroundingParagraphs = {}) {
  const asideText = String(currentAside || "");
  const cue = asideText.match(/(?:(?<![\p{L}\p{N}])(?:сказал|сказала|ответил|ответила|спросил|спросила|прошептал|прошептала|крикнул|крикнула|продолжил|продолжила|добавил|добавила|усмехнулся|усмехнулась)(?![\p{L}\p{N}])\s+(он|она)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(он|она)(?![\p{L}\p{N}])\s+(?:сказал|сказала|ответил|ответила|спросил|спросила|прошептал|прошептала|крикнул|крикнула|коснулся|провел|провёл|дотронулся|обнял|поднял|качнул))/iu);
  const genericMaleCue = /(?:(?:мужчина|парень)[^.!?]{0,80}(?:качнул|пожал|отмахнулся|ответил|спросил|сказал|усмехнулся)|(?:качнул|пожал|отмахнулся|ответил|спросил|сказал|усмехнулся)[^.!?]{0,80}(?:мужчина|парень))/iu.test(asideText);
  if (!cue && !genericMaleCue) return null;
  const pronoun = cue ? (cue[1] || cue[2]) : "он";
  const compatible = speaker => {
    if (!speaker) return false;
    const femaleNames = new Set(["Гермиона", "Эсма"]);
    return pronoun === "она" ? femaleNames.has(speaker) : !femaleNames.has(speaker);
  };

  const nearestExplicit = paragraphs => {
    for (let index = 0; index < paragraphs.length; index++) {
      const speaker = paragraphExplicitSpeaker(paragraphs[index]);
      if (speaker && compatible(speaker)) return { speaker, distance: index };
    }
    return null;
  };
  const previousExplicit = nearestExplicit(surroundingParagraphs.previous || []);
  const followingExplicit = nearestExplicit(surroundingParagraphs.following || []);
  if (previousExplicit && followingExplicit) {
    return previousExplicit.speaker === followingExplicit.speaker
      ? { speaker: previousExplicit.speaker, confidence: 0.94, source: "surrounding-paragraphs-agree" }
      : { speaker: null, confidence: 0, source: "conflicting-surrounding-paragraphs" };
  }
  if (previousExplicit) {
    return {
      speaker: previousExplicit.speaker,
      confidence: previousExplicit.distance === 0 ? 0.92 : 0.89,
      source: "preceding-paragraph-context"
    };
  }
  if (followingExplicit) {
    return {
      speaker: followingExplicit.speaker,
      confidence: followingExplicit.distance === 0 ? 0.92 : 0.89,
      source: "following-paragraph-context"
    };
  }

  if (!genericMaleCue) {
    const nearestActor = paragraphs => {
      for (const paragraph of paragraphs.slice(0, 1)) {
        const speaker = lastNarratedActorName(paragraph);
        if (speaker && compatible(speaker)) return speaker;
      }
      return null;
    };
    const previousActor = nearestActor(surroundingParagraphs.previous || []);
    const followingActor = nearestActor(surroundingParagraphs.following || []);
    if (previousActor && followingActor) {
      return previousActor === followingActor
        ? { speaker: previousActor, confidence: 0.93, source: "surrounding-paragraphs-agree" }
        : { speaker: null, confidence: 0, source: "conflicting-surrounding-paragraphs" };
    }
    if (previousActor) return { speaker: previousActor, confidence: 0.91, source: "preceding-paragraph-context" };
    if (followingActor) return { speaker: followingActor, confidence: 0.91, source: "following-paragraph-context" };
  }

  const surroundingText = [
    ...(surroundingParagraphs.previous || []),
    ...(surroundingParagraphs.following || [])
  ].join(" ");
  const contextualNames = characterNames(surroundingText).filter(compatible);
  const uniqueNames = [...new Set(contextualNames)];
  if (uniqueNames.length === 1) {
    return { speaker: uniqueNames[0], confidence: 0.84, source: "surrounding-character-reference" };
  }
  return null;
}

function inferSpeaker(asides, context, lastSpeaker, lastNonHero, followingNarration = [], recentNarrationSpeaker = null, surroundingParagraphs = {}) {
  const asideText = asides.join(" ");
  const explicit = explicitSpeakerFromAttribution(asideText);
  if (explicit) return { speaker: explicit, confidence: 0.99, source: "explicit-attribution" };

  // A following author sentence can identify the otherwise generic "man".
  // In this chapter the sentence immediately after "отмахнулся мужчина"
  // names Malsiber as the person whose reaction is being described.
  if (/отмахнул(?:ся|ась|а|и)?\s+мужчина/iu.test(asideText) && followingNarration.length) {
    const nearby = lastCharacterName(followingNarration[0]);
    if (nearby) return { speaker: nearby, confidence: 0.91, source: "following-narration-identification" };
  }

  const seen = asideText.match(/(?:увидел[аи]?|заметил[аи]?|узнал[аи]?)[^.!?]{0,100}/iu);
  if (seen) {
    const seenNames = characterNames(seen[0]);
    const lastSeen = lastCharacterName(seen[0]);
    if (lastSeen && /(?:увидел[аи]?|заметил[аи]?|узнал[аи]?)/iu.test(seen[0])) {
      return { speaker: lastSeen, confidence: 0.91, source: "identified-voice" };
    }
    if (seenNames.length === 1) {
      return { speaker: seenNames[0], confidence: 0.91, source: "identified-voice" };
    }
  }

  const paragraphContext = resolveSurroundingParagraphSpeaker(asideText, surroundingParagraphs);
  if (paragraphContext) return paragraphContext;

  if (new RegExp(WB + "(?:сказал[аи]?|ответил[аи]?|прошептал[аи]?|спросил[аи]?|крикнул[аи]?|рявкнул[аи]?|позвал[аи]?|воскликнул[аи]?|добавил[аи]?|усмехнул(?:ся|ась|а|и)?)" + WE + "\\s+(?:какая-то\\s+)?(?:женщина|девушка|незнакомка)" + WE, "iu").test(asideText)) {
    return { speaker: null, confidence: 0, source: "unidentified-female-speaker" };
  }

  if (new RegExp(WB + "(?:сказала|ответила|прошептала|крикнула|рявкнула|позвала|усмехнулась)" + WE + "\\s+она" + WE, "iu").test(asideText)) {
    return { speaker: "Гермиона", confidence: 0.9, source: "female-pronoun-attribution" };
  }

  const contextSpeaker = lastNarratedActorName(context) || recentNarrationSpeaker;
  const addressed = context.match(/(?:повернулся|обратился|кивнул|посмотрел|обратил взгляд)[^.!?]{0,100}\s+к\s+([а-яё-]+)/iu);
  if (addressed && new RegExp(WB + "(?:пожал|ответил|мужчина)" + WE, "iu").test(asideText)) {
    const target = characterNames(addressed[1]);
    if (target.length === 1) return { speaker: target[0], confidence: 0.9, source: "reply-to-addressed-character" };
  }

  const malePronounAction = (new RegExp(WB + "(?:" + SPEECH_VERB + "|повернулся|обратился|кивнул|посмотрел|перевел|перевёл|обратил)" + WE + "\\s+он" + WE, "iu").test(asideText) ||
    new RegExp(WB + "он" + WE + "\\s+(?:коснулся|провел|провёл|дотронулся|обнял|поднял|качнул)" + WE, "iu").test(asideText));
  const identifiedAfterPronounMatch = asideText.match(new RegExp(WB + "(?:сказал|ответил|прошептал|крикнул|рявкнул|позвал|усмехнулся|хмыкнул)" + WE + "\\s+он[^.!?]{0,120}?(?:и|но|потому что)\\s+[^.!?]{0,100}", "iu"));
  const identifiedAfterPronoun = identifiedAfterPronounMatch ? lastCharacterName(identifiedAfterPronounMatch[0]) : null;
  if (identifiedAfterPronoun && identifiedAfterPronoun !== lastSpeaker) {
    return { speaker: identifiedAfterPronoun, confidence: 0.92, source: "pronoun-following-identification" };
  }
  if (malePronounAction && lastSpeaker && lastSpeaker !== "Гермиона") {
    return { speaker: lastSpeaker, confidence: 0.9, source: "male-pronoun-dialogue-continuity" };
  }
  if (malePronounAction && lastSpeaker === "Гермиона" && lastNonHero &&
      (!contextSpeaker || contextSpeaker === "Гермиона" || contextSpeaker === "Эсма")) {
    return { speaker: lastNonHero, confidence: 0.9, source: "male-pronoun-after-Hermione-turn" };
  }
  if (malePronounAction && contextSpeaker && contextSpeaker !== "Гермиона" && contextSpeaker !== "Эсма") {
    return { speaker: contextSpeaker, confidence: 0.91, source: "male-pronoun-context" };
  }

  if (new RegExp(WB + "(?:мужчина|парень)" + WE, "iu").test(asideText)) {
    if (lastSpeaker && lastSpeaker !== "Гермиона") {
      return { speaker: lastSpeaker, confidence: 0.9, source: "same-male-speaker-continuity" };
    }
    if (lastSpeaker === "Гермиона" && lastNonHero) {
      return { speaker: lastNonHero, confidence: 0.86, source: "dialogue-continuity" };
    }
    if (contextSpeaker && contextSpeaker !== "Гермиона") {
      return { speaker: contextSpeaker, confidence: 0.87, source: "adjacent-narration" };
    }
    if (lastNonHero) return { speaker: lastNonHero, confidence: 0.8, source: "scene-continuity" };
  }

  if (new RegExp(WB + "(?:услышала|услышал|услышав|послышался)" + WE, "iu").test(asideText + " " + context) && (lastNonHero || contextSpeaker || followingNarration.length)) {
    const heardSpeaker = (followingNarration.length && lastCharacterName(followingNarration[0])) || lastNonHeroCharacterName(asideText + " " + context) || contextSpeaker;
    if (heardSpeaker) return { speaker: heardSpeaker, confidence: 0.89, source: "heard-voice-following-identification" };
  }

  if (contextSpeaker && asideText) {
    return { speaker: contextSpeaker, confidence: 0.87, source: "adjacent-narration" };
  }

  if ((new RegExp(WB + "(?:сказал|ответил|прошептал|крикнул|рявкнул|позвал|усмехнулся|хмыкнул)" + WE + "\\s+он" + WE, "iu").test(asideText)) && lastNonHero) {
    return { speaker: lastNonHero, confidence: 0.8, source: "male-pronoun-attribution" };
  }

  if (!asideText && lastSpeaker === "Гермиона" && lastNonHero) {
    return { speaker: lastNonHero, confidence: 0.72, source: "dialogue-alternation" };
  }
  if (!asideText && lastSpeaker && lastSpeaker !== "Гермиона") {
    return { speaker: "Гермиона", confidence: 0.72, source: "dialogue-alternation" };
  }

  return { speaker: null, confidence: 0, source: "unresolved" };
}

function inferDeliveryDirection(asides, spokenText = "", context = "", speaker = "") {
  const evidence = normalizeToken([...(Array.isArray(asides) ? asides : [asides]), context].filter(Boolean).join(" "));
  const speech = String(spokenText || "").trim();
  const normalizedSpeech = normalizeToken(speech);
  const cues = [];

  // Use only emotions and vocal mechanics supported by nearby narration.
  let emotion = "";
  if (/испугал|испуг|страш|тревож|насторож|дрожал от страха|побледнел|побледнела/.test(evidence)) {
    emotion = "тревога или страх";
  } else if (/ярост|раздраж|разозлил|злился|злилась|в бешенств|сквозь зубы|сжал кулак|сжала кулак/.test(evidence)) {
    emotion = "сдерживаемое раздражение или гнев";
  } else if (/удивил|изумил|ошараш|неожидан|замер от удивлен|не ожидал|не ожидала/.test(evidence)) {
    emotion = "удивление, которое персонаж пытается осмыслить";
  } else if (/груст|печал|опустил глаза|опустила глаза|голос дрогнул|с трудом сдержал слез/.test(evidence)) {
    emotion = "печаль или уязвимость";
  } else if (/облегчен|обрадовал|радост|счастлив|улыбнул|тепло посмотрел|ласков|нежно/.test(evidence)) {
    emotion = "теплота или облегчение";
  } else if (/презр|пренебреж|язвитель|насмеш|усмех|хмык|ирони|снисходитель/.test(evidence)) {
    emotion = "ирония, насмешка или пренебрежение";
  } else if (/уверенно|самоувер|спокойно|невозмутим|сдержанно|хладнокров/.test(evidence)) {
    emotion = "уверенность и самообладание";
  }
  if (emotion) cues.push("Эмоциональная основа — " + emotion + ".");

  let intention = "";
  if (/угрожал|угроз|предупредил|предупредила|пригрозил|пригрозила/.test(evidence) ||
      /(?:убью|уничтожу|пожалеешь|не смей|не подходи|никогда больше)/u.test(normalizedSpeech)) {
    intention = "Передай предупреждение или угрозу как намеренное давление, не превращая её автоматически в крик";
  } else if (/поддразнил|поддразнила|провоцир|язвитель|насмеш|усмех|хмык|ирони/.test(evidence)) {
    intention = "Подтекст — поддеть или спровоцировать собеседника";
  } else if (/успокоил|успокоила|утешил|утешила|поддержал|поддержала/.test(evidence) ||
      /(?:все будет хорошо|я рядом)/u.test(normalizedSpeech)) {
    intention = "Подтекст — поддержать или успокоить собеседника";
  } else if (/приказал|приказала|потребовал|потребовала|скомандовал|скомандовала/.test(evidence) ||
      /^(?:немедленно|молчи|уйди|иди|остановись|отпусти|смотри)(?=$|[^\\p{L}\\p{N}])/u.test(normalizedSpeech)) {
    intention = "Фраза звучит как требование или команда";
  } else if (speech.includes("?")) {
    intention = "Сохрани вопросительную интонацию; не делай вопрос обвинением или вызовом без дополнительных подсказок сцены";
  } else if (speech.includes("!")) {
    intention = "Подчеркни эмоциональный пик фразы, сохраняя естественную громкость";
  } else if (/объяснил|объяснила|уточнил|уточнила|пояснил|пояснила/.test(evidence)) {
    intention = "Подача направлена на объяснение или уточнение, с ясной смысловой структурой";
  }
  if (intention) cues.push(intention + ".");

  let mechanics = "";
  if (/прошептал|прошептала|шепотом|шепча|едва слышно/.test(evidence)) {
    mechanics = "Почти шёпот, близкая и тихая подача";
  } else if (/рявкнул|рявкнула|крикнул|крикнула|выкрикнул|выкрикнула|воскликнул|воскликнула/.test(evidence)) {
    mechanics = "Громче обычного, с резкой атакой на ключевых словах";
  } else if (/буркнул|буркнула|пробормотал|пробормотала|сквозь зубы/.test(evidence)) {
    mechanics = "Приглушённо и немного сжато, словно слова даются неохотно";
  } else if (/протянул|протянула/.test(evidence)) {
    mechanics = "Слегка растягивай отмеченные автором слова, не замедляя всю фразу";
  } else if (/усмехнул|усмехнула|хмыкнул|хмыкнула|с усмешкой/.test(evidence)) {
    mechanics = "Добавь слышимую усмешку в тембр, но не превращай речь в карикатуру";
  } else if (/спокойно|ровно|сдержанно|невозмутим/.test(evidence)) {
    mechanics = "Ровный контролируемый голос без лишней театральности";
  }
  if (mechanics) cues.push(mechanics + ".");

  const pacing = [];
  if (/\.\.\.|…/.test(speech)) pacing.push("сделай короткую смысловую паузу на многоточии");
  if (speech.length > 110 || (speech.match(/[;,—]/g) || []).length >= 2) {
    pacing.push("раздели длинную фразу на смысловые отрезки и не проглатывай окончания");
  } else if (speech.length < 35) {
    pacing.push("короткую реплику произнеси собранно, не растягивая её без причины");
  }
  if (/[!?]$/.test(speech)) pacing.push("сохрани ясное завершение фразы");
  if (pacing.length) cues.push(pacing.join("; ") + ".");

  if (!cues.length) {
    return "Сдержанная естественная разговорная подача. Сначала ясно передай смысл фразы, затем мягко выдели её ключевые слова; не добавляй эмоцию или особую манеру, которых не подтверждает контекст.";
  }
  const addressee = speaker ? " Для " + speaker + " сохраняй индивидуальную, но не утрированную манеру речи." : "";
  return cues.join(" ") + addressee;
}

function tokenizeSourceText(value, kind, segment, lineIndex, output) {
  const text = String(value || "");
  const regex = /[\p{L}\p{N}]+/gu;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const token = {
      raw: match[0],
      token: normalizeToken(match[0]),
      kind,
      lineIndex
    };
    if (segment) {
      token.segmentId = segment.id;
      segment.tokenIndices.push(output.length);
    }
    output.push(token);
  }
}

function extractChapterDialogue(chapterText) {
  const sourceText = String(chapterText || "");
  const inventory = inventorySourceText(sourceText);
  assertInventoryCoverage(sourceText, inventory);
  const lines = sourceText.split(/\r\n|\n|\r/);
  const paragraphIndexByLine = [];
  const paragraphs = [];
  let paragraphIndex = -1;
  let inParagraph = false;
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].trim()) {
      inParagraph = false;
      continue;
    }
    if (!inParagraph) {
      paragraphIndex++;
      paragraphs[paragraphIndex] = "";
      inParagraph = true;
    }
    paragraphIndexByLine[index] = paragraphIndex;
    paragraphs[paragraphIndex] += (paragraphs[paragraphIndex] ? " " : "") + lines[index].trim();
  }
  const tokens = [];
  const segments = [];
  let lastSpeaker = null;
  let lastNonHero = null;
  let paragraphSpeaker = null;
  let previousNarration = [];
  let recentNarrationSpeaker = null;
  let pendingStandaloneDash = false;

  const isAttributionClause = value => {
    const text = normalizeToken(value);
    return ATTRIBUTION_VERB.test(text) &&
      /(?:он|она|мужчина|парень|девушка|пожирател|мальсибер|ургхарт|драко|гермион|эсма|толганай|флинт|малфой)/iu.test(text);
  };
  const isNarrativeClause = value => {
    const text = normalizeToken(value).trim();
    const hasNarrativeSubject = /^(?:(?:и|но|а)\s+)?(?:он|она|они|его|ее|её|гермион|грейнджер|драко|малфой|мальсибер|ургхарт|флинт|эсма|толганай|пожирател|девушка|мужчина|парень|та|тот|их|все еще|всё еще|внезапно|черт|трель|губы|взгляд|брови|шея|рука|руки|плечи|глаза|голос|платье|это|потому что|указательн(?:ый|ого) жест|поворот головы|две стороны|пока что)(?![\p{L}\p{N}])/iu.test(text);
    const hasNarrativeAction = /(?<![\p{L}\p{N}])(?:был[аио]?|знал[аи]?|видел[аи]?|увидел[аи]?|услышал[аи]?|услышав|получил[аи]?|могл[аи]?|мог|следовал[оа]?|должн[аоы]?\s+быть|контролировал[аи]?|чувствовал[аи]?|почувствовал[аи]?|растворял[аи]?|вертелся|становилось|коснул[асься]?|провел[аи]?|повернул[аи]?|разговаривал[аи]?|приподнял[аи]?|приподнялись|протрезвел|обернул[аи]?|взглянул[аи]?|посмотрел[аи]?|покачал[аи]?|кивнул[аи]?|закатил[аи]?|вздохнул[аи]?|замер[ла]?|выдохнул[аи]?|отступил[аи]?|перевел[аи]?|перевела|дёрнул[аи]?|дернул[аи]?|притянул[аи]?|оттолкнул[аи]?|улыбнул[аи]?|усмехнул(?:ся|ась|а|и)?|опустил[аи]?|появился|исчез|продолжил[аи]?|рассмеял(?:ся|ась|а|и)?|заметил[аи]?|смотрел[аи]?|сжал[аи]?|сделал[аи]?|начал[аи]?|перестал[аи]?|пытал(?:ся|ась)|отпустил[аи]?|разжал[аи]?|потянул[аи]?|погладил[аи]?|закрыл[аи]?|открыл[аи]?|сверкнул[аи]?|дрогнул[аи]?|подстегнул[аи]?|говорил[аи]?|перевел[аи]?|поднял[аи]?|вернулась|вернулось|дал[аи]?\s+ей\s+увидеть)(?![\p{L}\p{N}])/iu.test(text);
    const actionBeforeSubject = /^(?:услышал[аи]?|услышав|увидел[аи]?|заметил[аи]?|почувствовал[аи]?|повернул[аи]?|повернулся|обернул[аи]?|обернулся|посмотрел[аи]?|взглянул[аи]?)\s+(?:он|она|они|гермион|грейнджер|драко|малфой|мальсибер|ургхарт|флинт|эсма|толганай)(?![\p{L}\p{N}])/iu.test(text) ||
      /^(?:качнул[аи]?|кивнул[аи]?|поднял[аи]?|опустил[аи]?|повернул[аи]?|отступил[аи]?)\s+(?:головой|голову|брови|плечом|плечами|рукой|руками)\s+(?:он|она|они|мужчина|парень|девушка|гермион|грейнджер|драко|малфой|мальсибер|ургхарт|флинт|эсма|толганай)(?![\p{L}\p{N}])/iu.test(text);
    const narrativeNominal = /^(?:указательн(?:ый|ого) жест|поворот головы|две стороны)(?![\p{L}\p{N}])/iu.test(text);
    // Dash-led spans may use inverted Russian word order ("нахмурился Драко",
    // "толкнул он её") or a postposed subject ("послышался голос").
    const narrativePredicate = /(?<![\p{L}\p{N}])(?:нахмурил(?:ся|ась|и)|толкнул[аи]?|послышал(?:ся|ась|ись)|получил(?:ся|ась|ось|ись)|понял[аи]?|произнесл[аи]?|произн[её]с|показал[аи]?сь|оказал[аи]?сь|почувствовал[аи]?|сжал[аи]?|подошел|подошла|обернулся|обернулась|посмотрел[аи]?|услышал[аи]?|вздрогнул[аи]?|кивнул[аи]?|улыбнул(?:ся|ась)|прошел[аи]?|вышел|вышла|вошел|вошла)(?![\p{L}\p{N}])/iu;
    const thirdPersonSubject = /^(?:(?:и|но|а)\s+)?(?:он|она|они|ургхарт|гермиона|грейнджер|драко|малфой|мальсибер|толганай|флинт|голос|девушка|мужчина|парень)(?![\p{L}\p{N}])/iu.test(text);
    const metaNarration = /^это\s+получил(?:ось|ась)\s+(?:максимально|крайне|совершенно)\s+(?:пренебрежительно|убедительно|неожиданно|странно)(?![\p{L}\p{N}])/iu.test(text);
    const invertedSubject = /^(?:нахмурил(?:ся|ась)|толкнул[аи]?|послышал(?:ся|ась)|понял[аи]?|произнесл[аи]?|сжал[аи]?|вздрогнул[аи]?|кивнул[аи]?|обернул(?:ся|ась)|посмотрел[аи]?|услышал[аи]?|подошел|подошла)(?![\p{L}\p{N}])[\s\S]{0,90}(?:^|\s)(?:он|она|драко|малфой|ургхарт|гермиона|грейнджер|мальсибер|голос)(?![\p{L}\p{N}])/iu.test(text);
    return (hasNarrativeSubject && hasNarrativeAction) || actionBeforeSubject ||
      narrativeNominal || (thirdPersonSubject && narrativePredicate.test(text)) || metaNarration || invertedSubject;
  };
  const splitTrailingNarration = value => {
    const text = String(value || "").trim();
    const boundary = /([.!?…])\s+(?=(?:он|она|они|его|ее|её|гермиона|драко|малфой|мальсибер|ургхарт|пожиратели|черт|чёрт|трель|внезапно|губы|взгляд|это|потому|и|но|а|пока|две|указательный|поворот)(?![\p{L}\p{N}]))/giu;
    let match;
    while ((match = boundary.exec(text)) !== null) {
      const speech = text.slice(0, match.index + match[1].length).trim();
      const narration = text.slice(boundary.lastIndex).trim();
      if (speech && narration && isNarrativeClause(narration)) return [speech, narration];
    }
    return [text];
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    let line = lines[lineIndex];
    if (!line.trim()) {
      // A blank line starts a new paragraph: do not carry the previous
      // paragraph's speaker into the next one.
      paragraphSpeaker = null;
      lastSpeaker = null;
      lastNonHero = null;
      previousNarration = [];
      recentNarrationSpeaker = null;
      continue;
    }
    const standaloneDash = /^\s*[—–]\s*$/u.test(line);
    if (standaloneDash) {
      pendingStandaloneDash = true;
      continue;
    }
    const startsWithDash = /^\s*[—–]/u.test(line) || pendingStandaloneDash;
    pendingStandaloneDash = false;
    if (/^\s*[—–]/u.test(line)) line = line.replace(/^\s*[—–]\s*/u, "");
    const dialogueSource = line;
    const rawParts = dialogueSource.split(/\s*[—–]\s*/u);
    if (rawParts.length === 1 && !startsWithDash) {
      tokenizeSourceText(line, "narration", null, lineIndex, tokens);
      previousNarration.push(line);
      const narratedActor = lastNarratedActorName(line);
      if (narratedActor) recentNarrationSpeaker = narratedActor;
      if (previousNarration.length > 4) previousNarration.shift();
      continue;
    }

    // Wrapped text can place the dialogue dash after narration. Classify each
    // dash-delimited clause, then split a clear narration tail from an utterance.
    const parts = [];
    const kinds = [];
    for (let partIndex = 0; partIndex < rawParts.length; partIndex++) {
      const rawPart = rawParts[partIndex].trim();
      const attribution = isAttributionClause(rawPart);
      const narration = isNarrativeClause(rawPart);
      const wrappedNarrationContinuation = partIndex === 0 &&
        previousNarration.length > 0 &&
        /^[А-ЯЁ][а-яё-]+[.!?…]$/u.test(rawPart) &&
        /(?:голос|шепот|шёпот|услышал|услышала|послышал|знаком)/iu.test(previousNarration.slice(-2).join(" "));
      const shortNarrativeContinuation = startsWithDash && partIndex === 0 && !narration &&
        /^[а-яё]/u.test(rawPart) && rawPart.split(/\s+/u).length <= 4 && /[.!…]$/u.test(rawPart);
      let isDialogue = startsWithDash ? partIndex % 2 === 0 : (partIndex % 2 === 1 || (partIndex === 0 && !narration));
      const previousIsAttribution = partIndex > 0 &&
        isAttributionClause(rawParts[partIndex - 1]);
      if (attribution || narration || wrappedNarrationContinuation || shortNarrativeContinuation) isDialogue = false;
      // A dialogue turn can follow its attribution clause when an exported
      // paragraph omitted the opening em dash. Do not rely on even/odd dash
      // positions alone: each utterance after an attribution is its own turn.
      if (previousIsAttribution && !narration && !wrappedNarrationContinuation) {
        isDialogue = true;
      }
      if (partIndex + 1 < rawParts.length &&
          isAttributionClause(rawParts[partIndex + 1]) && !narration) {
        isDialogue = true;
      }
      if (isDialogue) {
        const split = splitTrailingNarration(rawPart);
        if (split.length === 2) {
          parts.push(split[0], split[1]);
          kinds.push("dialogue", "narration");
        } else {
          parts.push(rawPart);
          kinds.push("dialogue");
        }
      } else {
        parts.push(rawPart);
        kinds.push("narration");
      }
    }

    const asides = parts.filter((part, index) => kinds[index] === "narration" && part.trim());
    const followingNarration = [];
    for (let nextIndex = lineIndex + 1; nextIndex < lines.length; nextIndex++) {
      const nextLine = lines[nextIndex];
      if (/^\s*[—–]/u.test(nextLine)) break;
      if (nextLine.trim()) followingNarration.push(nextLine);
      if (followingNarration.length >= 3) break;
    }
    const context = [...previousNarration, ...asides, recentNarrationSpeaker].filter(Boolean).join(" ");
    const deliveryContext = [...previousNarration, ...asides, ...followingNarration, recentNarrationSpeaker].filter(Boolean).join(" ");

    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
      const part = parts[partIndex].trim();
      if (!part) continue;
      if (kinds[partIndex] === "narration") {
        tokenizeSourceText(part, "narration", null, lineIndex, tokens);
        continue;
      }
      // An attribution clause after a spoken span belongs to that span.
      // Resolve each turn separately so one paragraph can contain several speakers.
      const nextAside = partIndex + 1 < parts.length && kinds[partIndex + 1] === "narration"
        ? parts[partIndex + 1] : "";
      const previousAside = partIndex > 0 && kinds[partIndex - 1] === "narration"
        ? parts[partIndex - 1] : "";
      const nextAsideIdentifiesSpeaker = nextAside && (isAttributionClause(nextAside) ||
        /(?:услышал|услышала|услышав|послышался)/iu.test(nextAside));
      const continuesAttributedTurn = previousAside && ATTRIBUTION_VERB.test(normalizeToken(previousAside)) && !nextAsideIdentifiesSpeaker;
      const nextDialogueIndex = parts.findIndex((_, index) => index > partIndex && kinds[index] === "dialogue");
      const futureAside = nextDialogueIndex >= 0 && nextDialogueIndex + 1 < parts.length && kinds[nextDialogueIndex + 1] === "narration"
        ? parts[nextDialogueIndex + 1] : "";
      const futureExplicitSpeaker = futureAside ? explicitSpeakerFromAttribution(futureAside) : null;
      const interveningAttribution = nextDialogueIndex >= 0 && parts.slice(partIndex + 1, nextDialogueIndex)
        .some((candidate, offset) => kinds[partIndex + 1 + offset] === "narration" && isAttributionClause(candidate));
      const inheritFutureSpeaker = !continuesAttributedTurn && !nextAsideIdentifiesSpeaker &&
        futureExplicitSpeaker && !interveningAttribution;
      const localAsides = nextAside && !continuesAttributedTurn ? [nextAside] : [];
      const currentParagraphIndex = paragraphIndexByLine[lineIndex];
    const surroundingParagraphs = {
      current: paragraphs[currentParagraphIndex] || "",
      previous: paragraphs.slice(Math.max(0, currentParagraphIndex - 4), currentParagraphIndex).reverse(),
      following: paragraphs.slice(currentParagraphIndex + 1, currentParagraphIndex + 5)
    };
    const inferred = inferSpeaker(localAsides, context, lastSpeaker, lastNonHero, followingNarration, recentNarrationSpeaker, surroundingParagraphs);
      const hasNewExplicitAttribution = Boolean(nextAsideIdentifiesSpeaker && explicitSpeakerFromAttribution(nextAside));
      const resolved = hasNewExplicitAttribution
        ? { speaker: explicitSpeakerFromAttribution(nextAside), confidence: 0.95, source: "explicit-attribution" }
        : nextAsideIdentifiesSpeaker && inferred.source === "unidentified-female-speaker"
          ? inferred
          : nextAsideIdentifiesSpeaker && inferred.speaker && inferred.confidence >= 0.9
            ? inferred
            : inferred.source === "male-pronoun-after-Hermione-turn" && inferred.confidence >= 0.9
              ? inferred
              : inferred.source === "surrounding-character-reference" && inferred.speaker
                ? inferred
                : paragraphSpeaker
                  ? { speaker: paragraphSpeaker, confidence: 0.92, source: "same-speaker-within-paragraph" }
                  : continuesAttributedTurn && lastSpeaker
                    ? { speaker: lastSpeaker, confidence: 0.92, source: "same-speaker-after-attribution" }
                    : inheritFutureSpeaker
                      ? { speaker: futureExplicitSpeaker, confidence: 0.9, source: "following-turn-explicit-attribution" }
                      : inferred;
      const deliveryDirection = inferDeliveryDirection(localAsides, part, deliveryContext, resolved.speaker);
      if (resolved.speaker && resolved.confidence >= 0.85) {
        lastSpeaker = resolved.speaker;
        if (resolved.speaker !== "Гермиона") lastNonHero = resolved.speaker;
        // Only a speaker established by an explicit attribution can seed
        // paragraph-level continuity. Context-only guesses do not.
        if (resolved.speakerSource === "explicit-attribution" ||
            resolved.speakerSource === "following-turn-explicit-attribution" ||
            resolved.source === "explicit-attribution" ||
            resolved.source === "following-turn-explicit-attribution") {
          paragraphSpeaker = resolved.speaker;
        }
      }
      const segment = {
        id: segments.length,
        lineIndex,
        sourceLine: line,
        spokenText: part,
        speaker: resolved.speaker,
        speakerConfidence: resolved.confidence,
        speakerSource: resolved.source,
        deliveryDirection,
        tokenIndices: []
      };
      segments.push(segment);
      tokenizeSourceText(part, "dialogue", segment, lineIndex, tokens);
    }

    previousNarration.push(...asides);
    for (const aside of asides) {
      const narratedActor = lastNarratedActorName(aside);
      if (narratedActor) recentNarrationSpeaker = narratedActor;
    }
    if (previousNarration.length > 4) previousNarration = previousNarration.slice(-4);
  }

  // Bind each parsed token to its original offset. The inventory may contain
  // words the heuristic parser has not classified yet; retain those separately
  // instead of crashing or silently pretending they were classified.
  let inventoryIndex = 0;
  const classifiedInventoryIndices = new Set();
  const inventoryKinds = new Map();
  for (const parsedToken of tokens) {
    while (inventoryIndex < inventory.tokens.length &&
      inventory.tokens[inventoryIndex].value !== parsedToken.raw) {
      inventoryIndex++;
    }
    if (inventoryIndex >= inventory.tokens.length) {
      throw new Error("Dialogue parser emitted a token that is absent from the source inventory.");
    }
    const sourceToken = inventory.tokens[inventoryIndex];
    classifiedInventoryIndices.add(inventoryIndex);
    inventoryKinds.set(inventoryIndex, parsedToken.kind);
    inventoryIndex++;
    parsedToken.sourceStart = sourceToken.start;
    parsedToken.sourceEnd = sourceToken.end;
    parsedToken.sourceSpanId = sourceToken.spanId;
  }

  // Any source words not consumed by the heuristic parser are surfaced as
  // review fragments later; they must never disappear from both result lists.
  const unclassifiedSource = [];
  for (let index = 0; index < inventory.tokens.length;) {
    if (classifiedInventoryIndices.has(index)) { index++; continue; }
    const first = inventory.tokens[index];
    let last = first;
    let next = index + 1;
    while (next < inventory.tokens.length &&
      !classifiedInventoryIndices.has(next) &&
      inventory.tokens[next].spanId === first.spanId) {
      last = inventory.tokens[next];
      next++;
    }
    unclassifiedSource.push({
      text: sourceText.slice(first.start, last.end),
      start: first.start,
      end: last.end,
      lineIndex: first.lineIndex,
      spanId: first.spanId
    });
    index = next;
  }

  // Dash-delimited spans that the parser classified as narration can still be
  // dialogue. Keep suspicious non-attribution spans visible for human review.
  for (const span of inventory.spans) {
    if (!span.boundaryBefore) continue;
    const spanTokenIndexes = inventory.tokens
      .map((token, index) => token.spanId === span.id ? index : -1)
      .filter(index => index >= 0);
    if (!spanTokenIndexes.length || spanTokenIndexes.some(index => inventoryKinds.get(index) !== "narration")) continue;
    const value = normalizeToken(span.text).replace(/^[—–]\s*/u, "").trim();
    const attribution = isAttributionClause(value);
    const narrative = isNarrativeClause(value);
    if (!attribution && !narrative) {
      unclassifiedSource.push({
        text: span.text,
        start: span.start,
        end: span.end,
        lineIndex: span.lineIndex,
        spanId: span.id,
        reason: "Фрагмент после тире похож на возможную реплику, но не распознан парсером."
      });
    }
  }

  return {
    tokens,
    segments,
    unclassifiedSource,
    inventoryCoverage: {
      complete: true,
      tokenCount: inventory.tokens.length,
      classifiedTokenCount: classifiedInventoryIndices.size,
      unclassifiedTokenCount: inventory.tokens.length - classifiedInventoryIndices.size
    },
    sourceInventory: inventory
  };
}

function alignChapterToTranscript(chapterText, transcriptWords, options = {}) {
  const words = Array.isArray(transcriptWords) ? transcriptWords : [];
  if (!words.length) {
    throw new Error("Для точного сопоставления нужны слова SpeechKit с таймкодами.");
  }

  const parsed = extractChapterDialogue(chapterText);
  const sourceTokens = parsed.tokens;
  const asrTokens = words.map(word => normalizeWordToken(word.text));
  const n = sourceTokens.length;
  const m = asrTokens.length;
  const narrationSourceIndexes = [];
  for (let index = 0; index < n; index++) {
    if (sourceTokens[index].kind === "narration") narrationSourceIndexes.push(index);
  }
  const narrationCount = narrationSourceIndexes.length;
  const width = m + 1;
  const maxCells = Number(options.maxCells || 50000000);
  const cells = (narrationCount + 1) * (m + 1);

  if (cells > maxCells) {
    return {
      missing: [],
      review: parsed.segments.map(segment => ({
        text: segment.spokenText,
        reason: "Глава слишком велика для безопасного полного сопоставления в памяти; требуется разбить её на последовательные блоки."
      })),
      stats: {
        chapterTokens: n,
        transcriptWords: m,
        dpCells: cells,
        reason: "matrix-limit"
      }
    };
  }

  // First align narration only. Dialogue words must never steal ASR matches
  // from narration anchors: a repeated word later in the chapter is not proof
  // that an earlier dialogue line was spoken.
  const dp = new Uint16Array(cells);
  for (let i = narrationCount - 1; i >= 0; i--) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    const sourceToken = sourceTokens[narrationSourceIndexes[i]].token;
    for (let j = m - 1; j >= 0; j--) {
      const index = row + j;
      dp[index] = sourceToken && sourceToken === asrTokens[j]
        ? dp[nextRow + j + 1] + 1
        : Math.max(dp[nextRow + j], dp[index + 1]);
    }
  }

  const matched = new Int32Array(n);
  matched.fill(-1);
  let i = 0;
  let j = 0;
  while (i < narrationCount && j < m) {
    const sourceIndex = narrationSourceIndexes[i];
    const sourceToken = sourceTokens[sourceIndex].token;
    if (sourceToken && sourceToken === asrTokens[j]) {
      matched[sourceIndex] = j;
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] > dp[i * width + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  const narrationLcsMatches = dp[0];
  // Recover omitted utterances directly from the full source-vs-ASR diff.
  // The parser is useful for speaker/style context, but it must not be the
  // gate that decides whether an unmatched source utterance exists.
  const sourceInventory = parsed.sourceInventory;
  const sourceIndexByOffset = new Map(sourceTokens.map((token, index) => [token.sourceStart, index]));
  const knownDialogueTokenIndexes = new Set(
    parsed.segments.flatMap(segment => segment.tokenIndices)
  );
  const recoveredSpans = [];
  for (const span of sourceInventory.spans) {
    if (!span.boundaryBefore) continue;
    const spanInventoryTokens = sourceInventory.tokens.filter(token => token.spanId === span.id);
    if (!spanInventoryTokens.length) continue;
    const indexes = spanInventoryTokens
      .map(token => sourceIndexByOffset.get(token.start))
      .filter(index => Number.isInteger(index));
    if (!indexes.length || indexes.some(index => knownDialogueTokenIndexes.has(index))) continue;
    const unmatched = indexes.filter(index => matched[index] < 0);
    if (!unmatched.length) continue;

    const raw = String(span.text || "").replace(/^[—–]\s*/u, "").trim();
    const normalized = normalizeToken(raw);
    // Attribution clauses and unmistakable action/narration fragments are
    // context, not utterances. Keep the heuristic deliberately conservative.
    const attributionOnly = ATTRIBUTION_VERB.test(normalized) &&
      /(?:он|она|мужчина|парень|девушка|мальсибер|ургхарт|драко|гермион|флинт|малфой)/iu.test(normalized);
    const obviousNarration = /^(?:(?:и|но|а)\s+)?(?:он|она|они|его|ее|её|гермиона|драко|малфой|мальсибер|ургхарт|флинт|эсма|толганай|пожирател|девушка|мужчина|парень|губы|взгляд|брови|шея|рука|руки|плечи|глаза|голос|платье|указательный\s+жест|поворот\s+головы)\b[\s\S]{0,180}\b(?:был[аио]?|знал[аи]?|видел[аи]?|увидел[аи]?|услышал[аи]?|чувствовал[аи]?|повернул[аи]?|посмотрел[аи]?|взглянул[аи]?|кивнул[аи]?|вздохнул[аи]?|выдохнул[аи]?|отступил[аи]?|сжал[аи]?|сделал[аи]?|начал[аи]?|перестал[аи]?|контролировал|растворял[аи]?|вертелся|становилось|дал[аи]?\s+ей\s+увидеть)\b/iu.test(normalized);
    const shortActionFragment = /^(?:мог|могла|могли|был|была|были|указательный\s+жест|поворот\s+головы)\s*[.!?…]*$/iu.test(normalized);
    if (attributionOnly || obviousNarration || shortActionFragment) continue;

    const first = indexes[0];
    const last = indexes[indexes.length - 1];
    const line = sourceInventory.lines[span.lineIndex]?.text || span.text;
    const contextBefore = sourceInventory.lines
      .filter(item => item.lineIndex < span.lineIndex && item.text.trim())
      .slice(-3).map(item => item.text);
    const contextAfter = sourceInventory.lines
      .filter(item => item.lineIndex > span.lineIndex && item.text.trim())
      .slice(0, 3).map(item => item.text);
    const localContext = contextBefore.concat([line], contextAfter).join(" ");
    const resolved = inferSpeaker([], localContext, null, null, contextAfter);
    const segment = {
      id: parsed.segments.length,
      lineIndex: span.lineIndex,
      sourceLine: line,
      spokenText: raw,
      speaker: resolved.speaker,
      speakerConfidence: resolved.confidence,
      speakerSource: "recovered-from-unmatched-source-span:" + resolved.source,
      deliveryDirection: inferDeliveryDirection([localContext], raw, localContext, resolved.speaker),
      tokenIndices: indexes,
      recoveredFromSourceDiff: true
    };
    parsed.segments.push(segment);
    for (const index of indexes) {
      sourceTokens[index].kind = "dialogue";
      sourceTokens[index].segmentId = segment.id;
      segment.tokenIndices.includes(index) || segment.tokenIndices.push(index);
    }
    recoveredSpans.push({ spanId: span.id, tokenCount: indexes.length, unmatchedCount: unmatched.length });
  }

  parsed.segments.sort((a, b) => a.lineIndex - b.lineIndex ||
    (a.tokenIndices[0] ?? 0) - (b.tokenIndices[0] ?? 0));

  const narrationTokens = sourceTokens.filter(token => token.kind === "narration").length;
  const narrationMatched = sourceTokens.reduce((sum, token, index) =>
    sum + (token.kind === "narration" && matched[index] >= 0 ? 1 : 0), 0);
  const dialogueTokens = sourceTokens.length - narrationTokens;
  let dialogueMatched = 0;
  const narrationCoverage = narrationMatched / Math.max(1, narrationTokens);

  const missing = [];
  const review = (parsed.unclassifiedSource || [])
    .filter(fragment => {
      const fragmentIndexes = sourceInventory.tokens
        .filter(token => token.start >= fragment.start && token.end <= fragment.end)
        .map(token => sourceIndexByOffset.get(token.start))
        .filter(index => Number.isInteger(index));
      const matchedCount = fragmentIndexes.reduce((sum, index) => sum + (matched[index] >= 0 ? 1 : 0), 0);
      const matchedRatio = matchedCount / Math.max(1, fragmentIndexes.length);
      // If a substantial part of an unclassified dash-led fragment is already
      // present in the narration transcript, it is an authorial aside, not a
      // missing utterance. Keep it out of both the candidate and review lists.
      return matchedRatio <= 0.22;
    })
    .map(fragment => ({
      text: fragment.text,
      reason: fragment.reason || "Фрагмент исходного текста не классифицирован автоматически. Проверьте, не является ли он пропущенной репликой.",
      sourceStart: fragment.start,
      sourceEnd: fragment.end
    }));
  const reliableTranscript = narrationCoverage >= Number(options.minimumNarrationCoverage || 0.85);

  const claimedTranscriptIndexes = new Set();

  for (const segment of parsed.segments) {
    const indices = segment.tokenIndices;
    if (!indices.length) continue;

    // Locate the nearest reliable narration anchors around this exact source
    // utterance. For an opening or closing utterance, the audio edge is the
    // corresponding boundary; do not search the whole recording.
    let previousNarrationAnchor = -1;
    let nextNarrationAnchor = m;
    for (let k = indices[0] - 1; k >= 0; k--) {
      if (sourceTokens[k].kind === "narration" && matched[k] >= 0) {
        previousNarrationAnchor = matched[k];
        break;
      }
    }
    for (let k = indices[indices.length - 1] + 1; k < n; k++) {
      if (sourceTokens[k].kind === "narration" && matched[k] >= 0) {
        nextNarrationAnchor = matched[k];
        break;
      }
    }

    const windowStart = previousNarrationAnchor >= 0 ? previousNarrationAnchor + 1 : 0;
    const windowEnd = nextNarrationAnchor < m ? nextNarrationAnchor : m;
    const candidateTokens = indices.map(index => sourceTokens[index].token).filter(Boolean);
    const availableTranscriptIndexes = [];
    for (let index = windowStart; index < windowEnd; index++) {
      if (!claimedTranscriptIndexes.has(index)) availableTranscriptIndexes.push(index);
    }

    // Match each utterance only inside its local narration-bounded ASR window.
    // This is a second, independent search, not a slice of the global LCS.
    const localWidth = availableTranscriptIndexes.length + 1;
    const localCells = (candidateTokens.length + 1) * localWidth;
    let localMatchedTranscriptIndexes = [];
    if (localCells <= 2000000 && candidateTokens.length && availableTranscriptIndexes.length) {
      const localDp = new Uint16Array(localCells);
      for (let a = candidateTokens.length - 1; a >= 0; a--) {
        const row = a * localWidth;
        const nextRow = (a + 1) * localWidth;
        for (let b = availableTranscriptIndexes.length - 1; b >= 0; b--) {
          const index = row + b;
          localDp[index] = candidateTokens[a] === asrTokens[availableTranscriptIndexes[b]]
            ? localDp[nextRow + b + 1] + 1
            : Math.max(localDp[nextRow + b], localDp[index + 1]);
        }
      }
      let a = 0;
      let b = 0;
      while (a < candidateTokens.length && b < availableTranscriptIndexes.length) {
        const transcriptIndex = availableTranscriptIndexes[b];
        if (candidateTokens[a] === asrTokens[transcriptIndex]) {
          localMatchedTranscriptIndexes.push(transcriptIndex);
          a++;
          b++;
        } else if (localDp[(a + 1) * localWidth + b] > localDp[a * localWidth + b + 1]) {
          a++;
        } else {
          b++;
        }
      }
    }

    const matchedCount = localMatchedTranscriptIndexes.length;
    dialogueMatched += matchedCount;
    const ratio = matchedCount / Math.max(1, indices.length);
    const transcriptSpan = localMatchedTranscriptIndexes.length
      ? localMatchedTranscriptIndexes[localMatchedTranscriptIndexes.length - 1] -
        localMatchedTranscriptIndexes[0] + 1
      : 0;
    const matchDensity = matchedCount / Math.max(1, transcriptSpan);
    const hasLocalNarrationAnchor = previousNarrationAnchor >= 0 || nextNarrationAnchor < m;
    const edgeDistance = Math.max(12, candidateTokens.length * 3);
    const nearAudioEdge = previousNarrationAnchor < 0
      ? (!localMatchedTranscriptIndexes.length || localMatchedTranscriptIndexes[0] <= edgeDistance)
      : nextNarrationAnchor >= m
        ? (!localMatchedTranscriptIndexes.length || m - 1 - localMatchedTranscriptIndexes[localMatchedTranscriptIndexes.length - 1] <= edgeDistance)
        : true;
    const compactLocalMatch = hasLocalNarrationAnchor && nearAudioEdge && (
      matchedCount >= 3
        ? transcriptSpan <= Math.max(6, Math.ceil(indices.length * 1.6)) && matchDensity >= 0.6
        : matchedCount === indices.length && transcriptSpan <= Math.max(4, indices.length * 2)
    );

    // Reserve transcript words already attributed to an earlier source line,
    // so repeated dialogue cannot be matched to the same audio occurrence.
    if (matchedCount && (ratio > 0.22 || compactLocalMatch)) {
      for (const transcriptIndex of localMatchedTranscriptIndexes) {
        claimedTranscriptIndexes.add(transcriptIndex);
      }
    }

    if (!reliableTranscript) {
      review.push({
        text: segment.spokenText,
        speaker: segment.speaker || null,
        reason: "Расшифровка недостаточно точно совпадает с авторским повествованием; таймкод реплики нельзя назначить автоматически."
      });
      continue;
    }

    // Never discard a source utterance because its words happen to occur
    // elsewhere in the ASR sequence. A complete or substantial overlap is
    // considered already spoken only when it forms a compact local match
    // between the surrounding narration anchors.
    if (ratio >= 0.95 && compactLocalMatch) continue;

    if (ratio > 0.22) {
      if (ratio >= 0.4 && matchedCount >= 3 && compactLocalMatch) continue;
      review.push({
        text: segment.spokenText,
        speaker: segment.speaker || null,
        reason: "Слова реплики частично совпали с расшифровкой, но их локальное расположение не подтверждено соседними фрагментами повествования. Проверьте, действительно ли реплика уже звучит в начитке."
      });
      continue;
    }

    let previousSourceIndex = -1;
    let nextSourceIndex = -1;
    for (let k = indices[0] - 1; k >= 0; k--) {
      if (matched[k] >= 0) { previousSourceIndex = k; break; }
    }
    for (let k = indices[indices.length - 1] + 1; k < n; k++) {
      if (matched[k] >= 0) { nextSourceIndex = k; break; }
    }

    const previousWordIndex = previousSourceIndex >= 0 ? matched[previousSourceIndex] : -1;
    const nextWordIndex = nextSourceIndex >= 0 ? matched[nextSourceIndex] : -1;
    const insertAtMs = nextWordIndex >= 0
      ? Number(words[nextWordIndex].startMs)
      : Number(words[words.length - 1].endMs);
    const previousEndMs = previousWordIndex >= 0 ? Number(words[previousWordIndex].endMs) : null;
    const nextStartMs = nextWordIndex >= 0 ? Number(words[nextWordIndex].startMs) : null;
    const gapMs = previousEndMs !== null && nextStartMs !== null
      ? nextStartMs - previousEndMs : null;

    const anchorConfidence = previousWordIndex >= 0 && nextWordIndex >= 0
      ? (gapMs <= 60000 ? 0.97 : gapMs <= 120000 ? 0.9 : 0.78)
      : 0.68;
    const confidence = Math.min(anchorConfidence, segment.speakerConfidence || 0);
    const before = previousWordIndex >= 0
      ? words.slice(Math.max(0, previousWordIndex - 5), previousWordIndex + 1).map(word => word.text).join(" ")
      : "";
    const after = nextWordIndex >= 0
      ? words.slice(nextWordIndex, Math.min(words.length, nextWordIndex + 6)).map(word => word.text).join(" ")
      : "";
    const anchorWordIndex = nextWordIndex >= 0 ? nextWordIndex : words.length;
    const insertionGroupId = "asr-boundary-" + anchorWordIndex;

    const sourceStart = Number.isFinite(Number(sourceTokens[indices[0]]?.sourceStart))
      ? Number(sourceTokens[indices[0]].sourceStart) : null;
    const sourceEnd = Number.isFinite(Number(sourceTokens[indices[indices.length - 1]]?.sourceEnd))
      ? Number(sourceTokens[indices[indices.length - 1]].sourceEnd) : null;
    const part = {
      spokenText: segment.spokenText,
      sourceStart,
      sourceEnd,
      insertAtMs: Number.isFinite(insertAtMs) ? Math.max(0, Math.round(insertAtMs)) : null,
      before,
      after,
      confidence,
      deliveryDirection: segment.deliveryDirection,
      anchorWordIndex,
      insertionGroupId,
      chapterOrder: segment.id,
      previousWordIndex,
      nextWordIndex
    };

    const groundedSpeakerSources = new Set([
      "explicit-attribution",
      "following-turn-explicit-attribution",
      "same-speaker-after-attribution",
      "same-speaker-within-paragraph",
      "same-paragraph-explicit-context",
      "preceding-paragraph-context",
      "following-paragraph-context",
      "surrounding-paragraphs-agree"
    ]);
    const speakerIsGrounded = Boolean(segment.speaker) &&
      groundedSpeakerSources.has(segment.speakerSource) &&
      segment.speakerConfidence >= 0.9;

    if (!speakerIsGrounded) {
      review.push({
        text: segment.spokenText,
        reason: "В тексте нет достаточно явного указания на говорящего. Назначьте персонажа вручную перед генерацией голоса."
      });
      continue;
    }

    if (!Number.isFinite(part.insertAtMs) || (!before && !after)) {
      review.push({
        text: segment.spokenText,
        speaker: segment.speaker,
        reason: "Не удалось получить надёжные слова-якоря до и после реплики."
      });
      continue;
    }

    missing.push({
      text: segment.spokenText,
      spokenText: segment.spokenText,
      sourceExcerpt: segment.sourceLine,
      sourceStart,
      sourceEnd,
      speaker: segment.speaker,
      speakerConfidence: segment.speakerConfidence,
      speakerSource: segment.speakerSource,
      insertAtMs: part.insertAtMs,
      confidence,
      deliveryDirection: segment.deliveryDirection,
      anchorWordIndex,
      insertionGroupId,
      chapterOrder: segment.id,
      segments: [part]
    });
  }

  const dialogueCoverage = dialogueMatched / Math.max(1, dialogueTokens);

  return {
    missing,
    review,
    timingConflicts: 0,
    method: "narration-first-local-lcs-v2",
    stats: {
      chapterTokens: n,
      transcriptWords: m,
      lcsMatches: narrationLcsMatches + dialogueMatched,
      narrationLcsMatches,
      transcriptCoverage: Number(((narrationLcsMatches + dialogueMatched) / Math.max(1, m)).toFixed(4)),
      narrationTokens,
      narrationMatched,
      narrationCoverage: Number(narrationCoverage.toFixed(4)),
      dialogueTokens,
      dialogueMatched,
      dialogueCoverage: Number(dialogueCoverage.toFixed(4)),
      dialogueSegments: parsed.segments.length,
      recoveredFromSourceDiff: recoveredSpans.length,
      missingCount: missing.length,
      reviewCount: review.length,
      dpCells: cells
    }
  };
}

module.exports = {
  normalizeToken,
  normalizeWordToken,
  extractChapterDialogue,
  alignChapterToTranscript,
  explicitSpeakerFromAttribution,
  inferDeliveryDirection
};
