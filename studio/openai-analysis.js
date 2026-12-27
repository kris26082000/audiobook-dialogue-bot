"use strict";

const ANALYSIS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    missing: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string" },
          speaker: { type: ["string", "null"] },
          insertAtMs: { type: ["integer", "null"] },
          confidence: { type: "number" },
          evidence: { type: "string" },
          anchorText: { type: "string" },
          chapterOrder: { type: "integer" }
        },
        required: ["text", "speaker", "insertAtMs", "confidence", "evidence", "anchorText", "chapterOrder"]
      }
    },
    review: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string" },
          speaker: { type: ["string", "null"] },
          insertAtMs: { type: ["integer", "null"] },
          confidence: { type: "number" },
          evidence: { type: "string" },
          anchorText: { type: "string" },
          reason: { type: "string" },
          chapterOrder: { type: "integer" }
        },
        required: ["text", "speaker", "insertAtMs", "confidence", "evidence", "anchorText", "reason", "chapterOrder"]
      }
    }
  },
  required: ["summary", "missing", "review"]
};

function compactWords(words) {
  return (Array.isArray(words) ? words : []).map(w => {
    const start = Number(w.startMs ?? w.startTimeMs ?? 0);
    const end = Number(w.endMs ?? w.endTimeMs ?? start);
    return { t: String(w.text || ""), s: Math.max(0, Math.round(start)), e: Math.max(0, Math.round(end)) };
  }).filter(w => w.t && Number.isFinite(w.s) && Number.isFinite(w.e)).sort((a,b) => a.s-b.s);
}

function buildAnalysisInput(chapterText, transcript) {
  const words = compactWords(transcript?.words);
  const timedTranscript = words.map(w => w.s + "-" + w.e + "ms " + w.t).join("\n");
  return {
    chapter: String(chapterText || ""),
    transcriptText: String(transcript?.text || ""),
    timedTranscript,
    wordCount: words.length
  };
}

function normalizeItem(item, index, words, transcriptText) {
  const text = String(item?.text || "").trim();
  if (!text) return null;
  const anchorText = String(item?.anchorText || "").trim();
  let insertAtMs = Number.isInteger(item?.insertAtMs) && item.insertAtMs >= 0 ? item.insertAtMs : null;
  let anchor = null;
  if (anchorText) {
    const normalizedAnchor = anchorText.toLocaleLowerCase("ru-RU");
    anchor = words.find(w => w.t.toLocaleLowerCase("ru-RU") === normalizedAnchor) || null;
    if (!anchor && transcriptText.toLocaleLowerCase("ru-RU").includes(normalizedAnchor)) {
      const phraseWords = anchorText.trim().split(/\s+/u);
      const first = phraseWords[0].toLocaleLowerCase("ru-RU");
      anchor = words.find(w => w.t.toLocaleLowerCase("ru-RU") === first) || null;
    }
  }
  if (insertAtMs !== null && words.length && !words.some(w => Math.abs(w.s-insertAtMs) <= 120000 || Math.abs(w.e-insertAtMs) <= 120000)) {
    insertAtMs = null;
  }
  if (insertAtMs === null && anchor) insertAtMs = anchor.s;
  const confidence = Math.max(0, Math.min(1, Number(item?.confidence) || 0));
  return {
    id: "ai-" + index,
    text,
    speaker: item?.speaker ? String(item.speaker).trim().slice(0,80) : null,
    insertAtMs,
    confidence,
    evidence: String(item?.evidence || "").slice(0,1000),
    anchorText,
    chapterOrder: Number.isInteger(item?.chapterOrder) ? Math.max(0,item.chapterOrder) : index,
    needsReview: !item?.speaker || insertAtMs === null || confidence < 0.78
  };
}

function normalizeAnalysis(value, transcript) {
  const words = compactWords(transcript?.words);
  const transcriptText = String(transcript?.text || "");
  const missing = (Array.isArray(value?.missing) ? value.missing : [])
    .map((x,i) => normalizeItem(x,i,words,transcriptText)).filter(Boolean);
  const review = (Array.isArray(value?.review) ? value.review : [])
    .map((x,i) => {
      const n = normalizeItem(x,missing.length+i,words,transcriptText);
      return n ? {...n,reason:String(x?.reason || "Нужна ручная проверка").slice(0,500),needsReview:true} : null;
    }).filter(Boolean);
  return {
    method: "openai-responses",
    summary: String(value?.summary || ""),
    stats: { missing: missing.length, review: review.length, transcriptWords: words.length },
    missing,
    review,
    timingConflicts: []
  };
}

function extractOutputText(payload) {
  if (typeof payload?.output_text === "string" && payload.output_text) return payload.output_text;
  for (const item of payload?.output || []) {
    if (item.type !== "message") continue;
    for (const part of item.content || []) {
      if (part.type === "output_text" && typeof part.text === "string") return part.text;
      if (part.type === "refusal") throw new Error("OpenAI отказал в обработке текста.");
    }
  }
  throw new Error("OpenAI вернул пустой или незавершённый ответ.");
}

async function analyzeWithOpenAI({ apiKey, model = "gpt-6.3-astra", chapterText, transcript }) {
  if (!apiKey) throw Object.assign(new Error("Не задан OPENAI_API_KEY в Vercel Environment Variables."), { status: 503 });
  const input = buildAnalysisInput(chapterText, transcript);
  if (!input.chapter.trim()) throw Object.assign(new Error("Текст главы пуст."), { status: 400 });
  if (!input.wordCount) throw Object.assign(new Error("В расшифровке нет слов с таймкодами. Повторите распознавание SpeechKit."), { status: 409 });
  if (input.chapter.length > 180000 || input.timedTranscript.length > 260000) {
    throw Object.assign(new Error("Глава или расшифровка слишком велики для одного прохода анализа. Нужна разбивка на части."), { status: 413 });
  }
  const system = [
    "Ты — редактор аудиокниги и специалист по точному сопоставлению художественного текста с записью диктора.",
    "Задача: найти ТОЛЬКО реплики персонажей, которые есть в главе, но отсутствуют в распознанной записи диктора.",
    "Не считай пропуском авторское повествование, внутреннюю речь, мысли, описания, цитаты внутри авторского текста и фрагменты, которые диктор уже прочитал.",
    "Сопоставляй последовательность событий и слов по всей главе и расшифровке. Не полагайся только на тире: учитывай кавычки, абзацы, прямую речь и авторские ремарки.",
    "Для каждой найденной реплики верни точный текст без авторской ремарки. Определи говорящего только при достаточных текстовых основаниях; иначе null.",
    "insertAtMs — точка вставки в аудиозапись: выбирай по ближайшему месту в расшифровке, где эта реплика должна прозвучать по порядку событий. Используй только реальные таймкоды из списка слов; не выдумывай время.",
    "anchorText — одно или несколько соседних слов из расшифровки, на которых основан таймкод. evidence — короткое объяснение сопоставления.",
    "Если не уверен, добавь в review с reason, а не выдавай догадку за факт. Не дублируй одну реплику в missing и review.",
    "Сохраняй исходный порядок реплик. chapterOrder — порядковый номер в главе начиная с 0.",
    "Выводи только JSON, соответствующий заданной схеме."
  ].join("\n");
  const user = "ГЛАВА (полный текст):\n" + input.chapter +
    "\n\nРАСШИФРОВКА SPEECHKIT:\n" + input.transcriptText +
    "\n\nСЛОВА С РЕАЛЬНЫМИ ТАЙМКОДАМИ (миллисекунды):\n" + input.timedTranscript;
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Authorization": "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      input: [{ role: "system", content: system }, { role: "user", content: user }],
      text: { format: { type: "json_schema", name: "audiobook_dialogue_analysis", strict: true, schema: ANALYSIS_SCHEMA } },
      max_output_tokens: 12000
    }),
    signal: AbortSignal.timeout(240000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message || "OpenAI API вернул ошибку (" + response.status + ").";
    throw Object.assign(new Error(message.slice(0,600)), { status: response.status === 429 ? 429 : 502 });
  }
  if (payload.status === "incomplete") throw Object.assign(new Error("OpenAI не завершил анализ: превышен лимит вывода. Разбейте главу на части."), { status: 502 });
  const parsed = JSON.parse(extractOutputText(payload));
  return normalizeAnalysis(parsed, transcript);
}

module.exports = { ANALYSIS_SCHEMA, buildAnalysisInput, normalizeAnalysis, extractOutputText, analyzeWithOpenAI };
