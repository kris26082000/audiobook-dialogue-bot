"use strict";

const { extractChapterDialogue: extractLegacyDialogue } = require("./dialogue-aligner");

const SPEECH_VERBS = [
  "сказал", "сказала", "сказали", "ответил", "ответила", "ответили",
  "спросил", "спросила", "спросили", "произнес", "произнесла", "произнёс",
  "прошептал", "прошептала", "крикнул", "крикнула", "рявкнул", "рявкнула",
  "буркнул", "буркнула", "проговорил", "проговорила", "добавил", "добавила",
  "заметил", "заметила", "возразил", "возразила", "воскликнул", "воскликнула",
  "усмехнулся", "усмехнулась", "прошипел", "прошипела", "пробормотал",
  "пробормотала", "прорычал", "прорычала", "процедил", "процедила", "проворчал", "проворчала", "поинтересовался", "поинтересовалась", "отозвался",
  "отозвалась", "переспросил", "переспросила", "продолжил", "продолжила",
  "выдохнул", "выдохнула", "вставил", "вставила", "отчеканил", "отчеканила"
];
const VERB_RE = new RegExp("(?:" + SPEECH_VERBS.join("|") + ")", "iu");
const KNOWN_NAMES = [
  ["Мальсибер", /мальсибер|пожирател(?:ь|я|ем)?/iu],
  ["Ургхарт", /ургхарт/iu],
  ["Гермиона", /гермион(?:а|ы|е|у|ой|ою)?|грейнджер/iu],
  ["Драко", /драко|малфой/iu],
  ["Флинт", /флинт|маркус/iu],
  ["Толганай", /толганай/iu],
  ["Эсма", /эсма/iu]
];

function normalize(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ru-RU").replace(/ё/g, "е");
}

function knownSpeaker(value) {
  const text = normalize(value);
  const hits = KNOWN_NAMES.filter(([, pattern]) => pattern.test(text));
  return hits.length === 1 ? hits[0][0] : null;
}

function resolveQuotedSpeaker(source, start, end, legacySegments) {
  const before = source.slice(Math.max(0, start - 260), start);
  const after = source.slice(end, Math.min(source.length, end + 260));
  // Do not borrow an attribution from a later sentence or paragraph.
  const afterClause = after.split(/(?<=[.!?…])\\s+|\\r?\\n/u, 1)[0];
  const afterCue = afterClause.match(new RegExp(
    "(?:" + SPEECH_VERBS.join("|") + ")\\s+(?:какой-то\\s+|какая-то\\s+)?([А-ЯЁ][а-яё-]{1,35}|он|она|они|мужчина|женщина|девушка|парень)",
    "u"
  ));
  if (afterCue) {
    const named = knownSpeaker(afterCue[1]);
    if (named) return { speaker: named, confidence: 0.98, source: "quoted-explicit-after" };
    if (/^(?:он|она|они|мужчина|женщина|девушка|парень|незнакомец|незнакомка)$/iu.test(afterCue[1])) {
      if (!/^(он|она|они)$/iu.test(afterCue[1])) {
        return { speaker: null, confidence: 0, source: "quoted-generic-speaker-unresolved" };
      }
    } else {
      return { speaker: afterCue[1], confidence: 0.94, source: "quoted-explicit-after" };
    }
    if (/^(он|она|они)$/iu.test(afterCue[1])) {
      const prior = legacySegments.filter(item => Number(item.sourceEnd) <= start && item.speaker && item.speakerConfidence >= 0.85).slice(-1)[0];
      if (prior) return { speaker: prior.speaker, confidence: 0.76, source: "quoted-pronoun-continuity-review" };
    }
  }

  const beforeCue = before.match(new RegExp(
    "([А-ЯЁ][а-яё-]{1,35})\\s+(?:" + SPEECH_VERBS.join("|") + ")[^.!?…]{0,100}$",
    "u"
  ));
  if (beforeCue) {
    const named = knownSpeaker(beforeCue[1]);
    if (named) return { speaker: named, confidence: 0.98, source: "quoted-explicit-before" };
    return { speaker: beforeCue[1], confidence: 0.94, source: "quoted-explicit-before" };
  }

  const namedBeforeVerb = before.match(new RegExp(
    "(?:^|[.!?…]\\s+)([А-ЯЁ][а-яё-]{1,35})(?:\\s+[а-яё-]+){0,2}\\s+(?:" +
      SPEECH_VERBS.join("|") + ")[^.!?…]{0,100}$",
    "u"
  ));
  if (namedBeforeVerb) {
    const named = knownSpeaker(namedBeforeVerb[1]);
    if (named) return { speaker: named, confidence: 0.97, source: "quoted-subject-before" };
  }

  const generic = afterClause.match(/(?:сказал[аи]?|ответил[аи]?|спросил[аи]?|прошептал[аи]?|крикнул[аи]?|рявкнул[аи]?)\s+(мужчина|женщина|девушка|парень|незнакомец|незнакомка)/iu);
  if (generic) return { speaker: null, confidence: 0, source: "quoted-generic-speaker-unresolved" };
  return { speaker: null, confidence: 0, source: "quoted-speaker-unresolved" };
}

function deliveryFromContext(source, start, end) {
  const leftCandidates = [
    source.lastIndexOf(".", start - 1), source.lastIndexOf("!", start - 1),
    source.lastIndexOf("?", start - 1), source.lastIndexOf("…", start - 1),
    source.lastIndexOf("\n", start - 1), source.lastIndexOf("\r", start - 1)
  ];
  const left = Math.max(-1, ...leftCandidates) + 1;
  const rightCandidates = [".", "!", "?", "…", "\n", "\r"]
    .map(marker => source.indexOf(marker, end)).filter(index => index >= 0);
  const right = rightCandidates.length ? Math.min(...rightCandidates) : source.length;
  const context = normalize(source.slice(Math.max(left, start - 100), Math.min(right + 1, end + 100)));
  if (/прошептал|прошептала|шепотом|шепча|тихо произнес/.test(context)) return "Тихо, шёпотом, сдержанно.";
  if (/рявкнул|рявкнула|крикнул|крикнула|выкрикнул|воскликнул/.test(context)) return "Громко и резко, с выраженной эмоцией.";
  if (/яростно|в ярости|раздраженно|раздражённо|сердито|зло произнес|прорычал|огрызнул|отчеканил/.test(context)) return "С гневом и напряжением, чётко выделяя слова.";
  if (/испуганно|со страхом|тревожно|дрожащим голосом|испугал|побледнел от страха/.test(context)) return "Тревожно и неуверенно, с заметным напряжением в голосе.";
  if (/печально|грустно|подавленно|горько|всхлипнул|со слезами/.test(context)) return "Печально и сдержанно, с мягкой эмоциональной окраской.";
  if (/ласково|нежно|мягко|тепло|с любовью|заботливо/.test(context)) return "Мягко, тепло и доброжелательно.";
  if (/радостно|весело|счастливо|восторженно|смеясь|рассмеял/.test(context)) return "Радостно и живо, с улыбкой в голосе.";
  if (/усмехнул|усмехнула|язвительно|насмеш|с иронией|саркастич/.test(context)) return "С лёгкой насмешкой и иронией.";
  if (/буркнул|буркнула|пробормотал|пробормотала|сквозь зубы/.test(context)) return "Низко и недовольно, сквозь зубы.";
  if (/протянул|протянула/.test(context)) return "Слегка растягивая слова.";
  if (/спокойно|ровно|сдержанно/.test(context)) return "Спокойно и ровно, без лишней театральности.";
  if (/[!?]{2,}/u.test(source.slice(start, end))) return "Эмоционально, с усилением интонации.";
  if (/\?$/u.test(source.slice(start, end).trim())) return "С вопросительной интонацией.";
  if (/!$/u.test(source.slice(start, end).trim())) return "С выраженной восклицательной интонацией.";
  return "Естественно и разговорно, без излишней театральности.";
}

function findQuotedSpans(source) {
  const pairs = [
    ["«", "»"], ["“", "”"], ["„", "“"], ["\"", "\""]
  ];
  const spans = [];
  const stack = [];
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const closing = stack.length ? stack[stack.length - 1].close : null;
    if (closing && char === closing) {
      const open = stack.pop();
      if (i > open.index + 1) spans.push({ start: open.index + 1, end: i, marker: open.open });
      continue;
    }
    const pair = pairs.find(([open]) => open === char && (open !== "\"" || !stack.some(x => x.open === "\"")));
    if (pair) stack.push({ open: pair[0], close: pair[1], index: i });
  }
  return spans.sort((a, b) => a.start - b.start);
}

function quoteLooksLikeSpeech(value, before, after) {
  const text = String(value || "").trim();
  if (!text) return false;
  // Speech attribution may itself be inside an outer quotation, e.g.
  // «Он сказал: “Я вернусь” — и ушёл». Treat the enclosing quotation as
  // the utterance; the inner quote will be de-duplicated by span overlap.
  const nestedAttribution = /[«“„"]/.test(text) && VERB_RE.test(normalize(text));
  const cue = nestedAttribution || VERB_RE.test(normalize(before + " " + after));
  const words = text.match(/[\p{L}\p{N}]+/gu) || [];
  if (cue) return true;
  // A multi-word quotation is not necessarily dialogue: book titles, slogans,
  // labels and quoted concepts are common in narration. Without a nearby
  // speech cue, require sentence-ending punctuation before treating it as
  // an utterance. This deliberately prefers a review omission over inventing
  // spoken lines from every three-word quotation.
  return /[.!?…][»”"]?$/u.test(text) && words.length >= 2;
}

function isAttributionOnlySegment(value) {
  const cleaned = normalize(value).replace(/[«»“”„"—–,:;.!?…]/gu, " ").replace(/\s+/gu, " ").trim();
  const verb = "(?:" + SPEECH_VERBS.map(item => normalize(item)).join("|") + ")";
  return new RegExp("^" + verb + "\\s+(?:какой-то\\s+|какая-то\\s+)?" +
    "(?:он|она|они|мужчина|женщина|девушка|парень|незнакомец|незнакомка|[а-яё-]{2,35})" +
    "(?:\\s+[а-яё-]{2,35}){0,10}$", "iu").test(cleaned);
}

function segmentOffsets(segment, tokens) {
  const selected = (segment.tokenIndices || []).map(index => tokens[index]).filter(Boolean);
  if (!selected.length) return null;
  return {
    sourceStart: Math.min(...selected.map(token => token.sourceStart)),
    sourceEnd: Math.max(...selected.map(token => token.sourceEnd))
  };
}

function extractRussianDialogue(sourceText) {
  const source = String(sourceText || "");
  const legacy = extractLegacyDialogue(source);
  const segments = legacy.segments
    .filter(segment => !isAttributionOnlySegment(segment.spokenText))
    .map(segment => {
      const offsets = segmentOffsets(segment, legacy.tokens);
      const mapped = {
        ...segment,
        ...(offsets || {}),
        origin: "dash-parser"
      };
      if (offsets) {
        const inferredDelivery = deliveryFromContext(source, offsets.sourceStart, offsets.sourceEnd);
        if (inferredDelivery !== "Естественно и разговорно, без излишней театральности.") {
          mapped.deliveryDirection = inferredDelivery;
        }
      }
      return mapped;
    });

  const quoted = findQuotedSpans(source);
  for (const span of quoted) {
    const text = source.slice(span.start, span.end).trim();
    if (!text) continue;
    const before = source.slice(Math.max(0, span.start - 260), span.start);
    const after = source.slice(span.end, Math.min(source.length, span.end + 260));
    const afterClause = after.split(/(?<=[.!?…])\\s+|\\r?\\n/u, 1)[0];
    if (!quoteLooksLikeSpeech(text, before, afterClause)) continue;
    const overlapIndex = segments.findIndex(item =>
      Number.isFinite(item.sourceStart) && Number.isFinite(item.sourceEnd) &&
      span.start < item.sourceEnd && span.end > item.sourceStart
    );
    if (overlapIndex >= 0) {
      const existing = segments[overlapIndex];
      const quoteOwnsExistingSegment = span.start <= existing.sourceStart &&
        span.end >= existing.sourceEnd;
      const wrappedByAttribution = VERB_RE.test(existing.spokenText) && Boolean(knownSpeaker(existing.spokenText));
      if (quoteOwnsExistingSegment || wrappedByAttribution) segments.splice(overlapIndex, 1);
      else continue;
    }
    const resolved = resolveQuotedSpeaker(source, span.start, span.end, segments);
    segments.push({
      id: -1,
      lineIndex: source.slice(0, span.start).split(/\r\n|\n|\r/).length - 1,
      sourceLine: source.slice(source.lastIndexOf("\n", span.start) + 1, source.indexOf("\n", span.end) < 0 ? source.length : source.indexOf("\n", span.end)),
      sourceStart: span.start,
      sourceEnd: span.end,
      spokenText: text,
      speaker: resolved.speaker,
      speakerConfidence: resolved.confidence,
      speakerSource: resolved.source,
      deliveryDirection: deliveryFromContext(source, span.start, span.end),
      tokenIndices: [],
      origin: "quotation-marks"
    });
  }

  segments.sort((a, b) => (a.sourceStart ?? Number.MAX_SAFE_INTEGER) - (b.sourceStart ?? Number.MAX_SAFE_INTEGER));
  segments.forEach((segment, index) => { segment.id = index; });

  const reviewFragments = (legacy.unclassifiedSource || []).map(fragment => ({
    text: fragment.text,
    sourceStart: fragment.start,
    sourceEnd: fragment.end,
    reason: fragment.reason || "Фрагмент исходного текста не удалось уверенно отнести к повествованию или прямой речи."
  }));

  const dialogueWordCount = segments.reduce((sum, item) =>
    sum + ((item.spokenText.match(/[\p{L}\p{N}]+/gu) || []).length), 0);
  return {
    ...legacy,
    segments,
    reviewFragments,
    extractionAudit: {
      method: "legacy-dash-parser-plus-balanced-quotation-sieve",
      sourceCharacters: source.length,
      quotedSpansFound: quoted.length,
      dialogueSegments: segments.length,
      dialogueWordCount,
      reviewFragmentCount: reviewFragments.length,
      unresolvedSpeakerCount: segments.filter(item => !(item.speaker && item.speakerConfidence >= 0.85)).length
    }
  };
}

module.exports = { extractRussianDialogue, findQuotedSpans, resolveQuotedSpeaker };
