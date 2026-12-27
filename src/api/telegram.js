const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
let vercelWaitUntil = null;
try { vercelWaitUntil = require("@vercel/functions").waitUntil; } catch (_) {}
const { createUploadToken } = require("../upload-auth");
const { alignChapterToTranscript, extractChapterDialogue } = require("../dialogue-aligner");
const { mergeDualAlignmentResults } = require("../dual-consensus");
const { buildChapterChunks } = require("../chapter-chunks");
const { markOrderedInsertionGroups } = require("../insertion-groups");
const { buildTranscriptAnchorIndex, findTranscriptWindow } = require("../transcript-window");
const { parseSelectionSpec, applySelection, setAllSelection, resetSelection } = require("../dialogue-selection");
const { parseSpeakerCorrections, applySpeakerCorrections } = require("../speaker-corrections");
const { calculateInsertionPauses, validateAssemblyClips } = require("../assembly-quality");
const execFileAsync = promisify(execFile);
let ffmpegPath = null;
try {
  ffmpegPath = require("ffmpeg-static");
} catch (error) {
  console.error("ffmpeg-static unavailable; non-assembly commands remain available:", error.message);
}

const TG = "https://api.telegram.org";
const YANDEX_GPT = "https://ai.api.cloud.yandex.net/v1/chat/completions";
const MAX_TELEGRAM_DOWNLOAD = 20 * 1024 * 1024;

async function telegramCall(method, body) {
  const response = await fetch(TG + "/bot" + process.env.TELEGRAM_BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw new Error("Telegram API " + method + " failed: " + response.status + (data.description ? " — " + data.description : ""));
  return data.result;
}

const BOT_KEYBOARD = {
  keyboard: [
    [{ text: "Проверка" }, { text: "Расшифровка" }],
    [{ text: "Поиск реплик" }, { text: "Генерация" }],
    [{ text: "Прослушивание" }, { text: "Сборка" }],
    [{ text: "Голоса" }, { text: "Большое аудио" }, { text: "Помощь" }]
  ],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: "Выбери следующий шаг…"
};
const BOT_COMMANDS = [
  { command: "status", description: "Проверить распознавание аудио" },
  { command: "upload", description: "Загрузить аудио больше 20 МБ" },
  { command: "transcript", description: "Показать текст и таймкоды" },
  { command: "align", description: "Найти пропущенные реплики" },
  { command: "select", description: "Выбрать реплики для генерации" },
  { command: "speaker", description: "Назначить или исправить говорящего" },
  { command: "delete", description: "Удалить ошибочную реплику" },
  { command: "fixspeakers", description: "Массово исправить говорящих" },
  { command: "deselect", description: "Снять выбор с реплик" },
  { command: "selectall", description: "Выбрать все реплики" },
  { command: "deselectall", description: "Снять выбор со всех" },
  { command: "selection", description: "Показать выбранные реплики" },
  { command: "resetselection", description: "Сбросить выбор реплик" },
  { command: "generate", description: "Сгенерировать реплики" },
  { command: "redo", description: "Перегенерировать одну реплику с новой подачей" },
  { command: "listen", description: "Прослушать готовые фрагменты" },
  { command: "assemble", description: "Проверить и собрать главу" },
  { command: "characters", description: "Посмотреть назначенные голоса" },
  { command: "help", description: "Показать справку" }
];
async function send(chatId, text) {
  if (String(chatId).startsWith("mcp_")) return { ok: true, skippedTelegramDelivery: true };
  return telegramCall("sendMessage", {
    chat_id: chatId,
    text: String(text).slice(0, 4000),
    reply_markup: BOT_KEYBOARD
  });
}
async function configureBotCommands() {
  try { await telegramCall("setMyCommands", { commands: BOT_COMMANDS }); }
  catch (error) { console.error("Could not configure Telegram command menu", error.message); }
}

async function sendAudio(chatId, audioKey, title, performer) {
  if (String(chatId).startsWith("mcp_")) return { ok: true, skippedTelegramDelivery: true };
  const audio = await storageRequest("GET", audioKey);
  if (!audio) throw new Error("Аудиофайл не найден: " + audioKey);
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("audio", new Blob([audio], { type: "audio/mpeg" }), audioKey.split("/").pop());
  if (title) form.append("title", String(title).slice(0, 64));
  if (performer) form.append("performer", String(performer).slice(0, 64));
  const response = await fetch(TG + "/bot" + process.env.TELEGRAM_BOT_TOKEN + "/sendAudio", {
    method: "POST",
    body: form
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw new Error("Telegram sendAudio failed: " + response.status);
  return data.result;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}
function hmac(key, value, encoding) {
  return crypto.createHmac("sha256", key).update(value).digest(encoding);
}
function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

async function uploadToYandex(key, body, contentType) {
  const bucket = process.env.YANDEX_STORAGE_BUCKET;
  const endpoint = (process.env.YANDEX_STORAGE_ENDPOINT || "https://storage.yandexcloud.net").replace(/\/$/, "");
  const region = process.env.YANDEX_STORAGE_REGION || "ru-central1";
  const accessKey = process.env.YANDEX_STORAGE_ACCESS_KEY_ID;
  const secretKey = process.env.YANDEX_STORAGE_SECRET_ACCESS_KEY;
  if (!bucket || !accessKey || !secretKey) throw new Error("Yandex Object Storage credentials are missing");

  const host = new URL(endpoint).host;
  const canonicalUri = "/" + awsEncode(bucket) + "/" + key.split("/").map(awsEncode).join("/");
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256(body);
  const canonicalHeaders = "content-type:" + contentType + "\n" +
    "host:" + host + "\n" +
    "x-amz-content-sha256:" + payloadHash + "\n" +
    "x-amz-date:" + amzDate + "\n";
  const signedHeaders = "content-type;host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = ["PUT", canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = dateStamp + "/" + region + "/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const kDate = hmac("AWS4" + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign, "hex");
  const authorization = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope +
    ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;

  const response = await fetch(endpoint + canonicalUri, {
    method: "PUT",
    headers: {
      "content-type": contentType,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      "authorization": authorization
    },
    body
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error("Yandex Object Storage upload failed: " + response.status + " " + detail.slice(0, 300));
  }
}


async function storageRequest(method, key, body, contentType) {
  const bucket = process.env.YANDEX_STORAGE_BUCKET;
  const endpoint = (process.env.YANDEX_STORAGE_ENDPOINT || "https://storage.yandexcloud.net").replace(/\/$/, "");
  const region = process.env.YANDEX_STORAGE_REGION || "ru-central1";
  const accessKey = process.env.YANDEX_STORAGE_ACCESS_KEY_ID;
  const secretKey = process.env.YANDEX_STORAGE_SECRET_ACCESS_KEY;
  if (!bucket || !accessKey || !secretKey) throw new Error("Yandex Object Storage credentials are missing");
  const host = new URL(endpoint).host;
  const canonicalUri = "/" + awsEncode(bucket) + "/" + key.split("/").map(awsEncode).join("/");
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256(body || Buffer.alloc(0));
  const canonicalHeaders = (contentType ? "content-type:" + contentType + "\n" : "") +
    "host:" + host + "\n" + "x-amz-content-sha256:" + payloadHash + "\n" + "x-amz-date:" + amzDate + "\n";
  const signedHeaders = (contentType ? "content-type;" : "") + "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = dateStamp + "/" + region + "/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const kDate = hmac("AWS4" + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign, "hex");
  const authorization = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope +
    ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  const headers = { "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate, authorization };
  if (contentType) headers["content-type"] = contentType;
  const response = await fetch(endpoint + canonicalUri, { method, headers, body: method === "PUT" ? body : undefined });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (method === "GET" && response.status === 404) return null;
    throw new Error("Yandex Object Storage " + method + " failed: " + response.status + " " + detail.slice(0, 250));
  }
  return method === "GET" ? Buffer.from(await response.arrayBuffer()) : null;
}

async function saveJson(key, value) {
  return storageRequest("PUT", key, Buffer.from(JSON.stringify(value)), "application/json");
}
async function readJson(key) {
  const bytes = await storageRequest("GET", key);
  return bytes ? JSON.parse(bytes.toString("utf8")) : null;
}

function normalizeCharacterName(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const SPEAKER_NAME_GROUPS = [
  { canonical: "Мальсибер", stems: ["мальсибер"] },
  { canonical: "Ургхарт", stems: ["ургхарт"] },
  { canonical: "Гермиона", stems: ["гермион", "грейнджер"] },
  { canonical: "Драко", stems: ["драк", "малфо"] },
  { canonical: "Толганай", stems: ["толганай"] },
  { canonical: "Эсма", stems: ["эсм"] },
  { canonical: "Флинт", stems: ["флинт", "маркус"] }
];

function canonicalSpeakerName(value) {
  const normalized = normalizeCharacterName(value);
  if (!normalized) return "";
  const words = normalized.split(/\s+/u);
  const group = SPEAKER_NAME_GROUPS.find(item =>
    words.some(word => item.stems.some(stem => word.startsWith(stem)))
  );
  return group ? group.canonical : String(value).trim();
}

function speakerNameAppears(text, speaker) {
  const normalized = normalizeCharacterName(text);
  const key = normalizeCharacterName(speaker);
  if (!normalized || !key) return false;
  const words = normalized.split(/\s+/u);
  const group = SPEAKER_NAME_GROUPS.find(item =>
    normalizeCharacterName(item.canonical) === key ||
    item.stems.some(stem => key.split(/\s+/u).some(word => word.startsWith(stem)))
  );
  if (group) return words.some(word => group.stems.some(stem => word.startsWith(stem)));
  return words.some(word => key.split(/\s+/u).some(name => name.length > 2 && word.startsWith(name)));
}

function speakerRosterFromChapter(chapter) {
  return SPEAKER_NAME_GROUPS
    .filter(group => speakerNameAppears(chapter, group.canonical))
    .map(group => group.canonical);
}

function parseModelJson(value) {
  const source = String(value || "").replace(/\uFEFF/g, "").trim();
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1] : source;
  const start = candidate.indexOf("{");
  if (start < 0) return null;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try { return JSON.parse(candidate.slice(start, i + 1)); }
      catch (_) { return null; }
    }
  }
  return null;
}

async function requestYandexJson(prompt, maxTokens = 4000, modelName = "yandexgpt-5.1") {
  const key = process.env.YANDEX_API_KEY;
  const folder = (process.env.YANDEX_FOLDER_ID || "").trim();
  if (!key || !folder) return null;
  const response = await fetch(YANDEX_GPT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Authorization": "Api-Key " + key,
      "OpenAI-Project": folder
    },
    body: JSON.stringify({
      model: "gpt://" + folder + "/" + modelName,
      max_tokens: maxTokens,
      temperature: 0,
      stream: false,
      messages: [{ role: "user", content: prompt }]
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("YandexGPT speaker review failed (" + response.status + "): " + JSON.stringify(data).slice(0, 300));
  const parsed = parseModelJson(data.choices?.[0]?.message?.content || "");
  if (!parsed || typeof parsed !== "object") throw new Error("YandexGPT speaker review returned invalid JSON.");
  return parsed;
}

function paragraphForLine(chapter, lineIndex) {
  const lines = String(chapter || "").split(/\r\n|\n|\r/);
  let start = Math.max(0, Number(lineIndex) || 0);
  let end = Math.min(lines.length, start + 1);
  while (start > 0 && lines[start - 1].trim()) start--;
  while (end < lines.length && lines[end].trim()) end++;
  return lines.slice(start, end).join("\n").trim();
}

function paragraphContextForLine(chapter, lineIndex) {
  const lines = String(chapter || "").split(/\r\n|\n|\r/);
  const paragraphs = [];
  let start = -1;
  let current = [];
  for (let i = 0; i <= lines.length; i++) {
    const line = i < lines.length ? lines[i] : "";
    if (line.trim()) {
      if (start < 0) start = i;
      current.push(line);
    } else if (current.length) {
      paragraphs.push({ start, end: i - 1, text: current.join("\n").trim() });
      start = -1;
      current = [];
    }
  }
  const targetLine = Math.max(0, Number(lineIndex) || 0);
  const targetIndex = paragraphs.findIndex(item => targetLine >= item.start && targetLine <= item.end);
  if (targetIndex < 0) return paragraphForLine(chapter, targetLine);
  return paragraphs.slice(Math.max(0, targetIndex - 1), Math.min(paragraphs.length, targetIndex + 2))
    .map((item, index) => {
      const absoluteIndex = Math.max(0, targetIndex - 1) + index;
      const label = absoluteIndex === targetIndex ? "ЦЕЛЕВОЙ АБЗАЦ" :
        absoluteIndex < targetIndex ? "ПРЕДЫДУЩИЙ КОНТЕКСТ" : "СЛЕДУЮЩИЙ КОНТЕКСТ";
      return label + ":\n" + item.text;
    }).join("\n\n").slice(0, 7000);
}

function hasVerifiableContextEvidence(targetParagraph, context, quote, speaker, evidence) {
  const normalizedTarget = normalizeCharacterName(targetParagraph);
  const normalizedContext = normalizeCharacterName(context || targetParagraph);
  const normalizedEvidence = normalizeCharacterName(evidence);
  const normalizedQuote = normalizeCharacterName(quote);
  if (!normalizedQuote || !normalizedTarget.includes(normalizedQuote)) return false;
  if (!normalizedEvidence || normalizedEvidence.length > 220 ||
      !normalizedContext.includes(normalizedEvidence)) return false;
  const hasAttributionCue = /(?:^|[^\p{L}\p{N}])(?:сказ\p{L}*|ответ\p{L}*|спрос\p{L}*|прошепт\p{L}*|крикнул\p{L}*|рявкнул\p{L}*|буркнул\p{L}*|протянул\p{L}*|воскликнул\p{L}*|позвал\p{L}*|добавил\p{L}*|продолжил\p{L}*|усмехнул\p{L}*|хмыкнул\p{L}*|прошипел\p{L}*|произнес\p{L}*|произн\p{L}*|выдохнул\p{L}*|выплюнул\p{L}*)(?![\p{L}\p{N}])/iu.test(String(evidence));
  if (!hasAttributionCue) return false;
  const hasPronoun = /(?:^|\s)(?:он|она|они)(?:\s|$)/u.test(normalizedEvidence);
  return speakerNameAppears(evidence, speaker) ||
    (hasPronoun && speakerNameAppears(context || targetParagraph, speaker));
}

function hasVerifiableLocalEvidence(paragraph, quote, speaker, evidence) {
  const normalizedParagraph = normalizeCharacterName(paragraph);
  const normalizedEvidence = normalizeCharacterName(evidence);
  const normalizedQuote = normalizeCharacterName(quote);
  if (!normalizedQuote || !normalizedParagraph.includes(normalizedQuote)) return false;
  if (!normalizedEvidence || normalizedEvidence.length > 220 ||
      !normalizedParagraph.includes(normalizedEvidence)) return false;

  // A local speech predicate must connect the quoted turn to either the
  // named speaker or a pronoun whose antecedent is named in this same paragraph.
  const hasAttributionCue = /(?:^|[^\p{L}\p{N}])(?:сказ\p{L}*|ответ\p{L}*|спрос\p{L}*|прошепт\p{L}*|крикнул\p{L}*|рявкнул\p{L}*|буркнул\p{L}*|протянул\p{L}*|воскликнул\p{L}*|позвал\p{L}*|добавил\p{L}*|продолжил\p{L}*|усмехнул\p{L}*|хмыкнул\p{L}*|прошипел\p{L}*|произнес\p{L}*|произн\p{L}*|выдохнул\p{L}*|выплюнул\p{L}*)(?![\p{L}\p{N}])/iu.test(String(evidence));
  if (!hasAttributionCue) return false;

  const hasPronoun = /(?:^|\s)(?:он|она|они)(?:\s|$)/u.test(normalizedEvidence);
  const namedSpeakerInEvidence = speakerNameAppears(evidence, speaker);
  const namedAntecedentInParagraph = speakerNameAppears(paragraph, speaker);
  return namedSpeakerInEvidence || (hasPronoun && namedAntecedentInParagraph);
}

async function reviewSpeakerAttributionsWithAi(chapter, parsed) {
  const segments = (parsed.segments || []).filter(segment =>
    segment.speakerSource !== "explicit-attribution" &&
    segment.speakerSource !== "same-speaker-after-attribution"
  );
  if (!segments.length) return {};
  if (!process.env.YANDEX_API_KEY || !process.env.YANDEX_FOLDER_ID) {
    return Object.fromEntries(segments.map(segment => [segment.id, {
      speaker: null, confidence: 0, source: "ai-review-unavailable",
      evidence: "", reason: "ИИ-проверка недоступна; говорящего нужно назначить вручную."
    }]));
  }

  const allCandidates = segments.map(segment => ({
    id: segment.id,
    quote: segment.spokenText,
    currentSpeaker: segment.speaker || null,
    currentConfidence: segment.speakerConfidence || 0,
    currentSource: segment.speakerSource || "unresolved",
    paragraph: paragraphForLine(chapter, segment.lineIndex).slice(0, 5000),
    context: paragraphContextForLine(chapter, segment.lineIndex)
  }));
  const overrides = {};
  const candidates = allCandidates.filter(item => {
    if (item.paragraph) return true;
    overrides[item.id] = {
      speaker: null, confidence: 0, source: "ai-review-unresolved",
      evidence: "", reason: "Не найден исходный абзац для проверки говорящего."
    };
    return false;
  });
  const characterRoster = speakerRosterFromChapter(chapter);
  const rosterInstruction = "ИЗВЕСТНЫЕ ПЕРСОНАЖИ ГЛАВЫ (только варианты имён, НЕ доказательство говорящего): " +
    JSON.stringify(characterRoster);
  const batchSize = 6;

  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    const batch = candidates.slice(offset, offset + batchSize);
    try {
      const primaryPrompt = [
        "Ты специалист по атрибуции реплик в русской художественной прозе. Найди говорящего для каждого фрагмента, а не просто проверь уже предложенное имя.",
        "Для каждой реплики доступны целевой абзац и по одному соседнему абзацу до и после. Используй контекст сцены, действия, грамматический род, кореференцию местоимений и естественную очередность диалога.",
        "Соседние абзацы разрешено использовать для поиска antecedent и связи авторской ремарки с репликой, если связь повествовательно однозначна. Простое упоминание имени рядом НЕ является доказательством.",
        "Если в контексте несколько персонажей одного рода и местоимение допускает нескольких antecedents, верни speaker:null. Не переноси говорящего автоматически только потому, что он говорил раньше.",
        "Список персонажей главы помогает выбрать правильное написание имени, но НЕ является самостоятельным доказательством. Учитывай только ясную связь ремарки или местоимения с целевой репликой.",
        "Цитируй короткое дословное evidence из целевого или соседнего абзаца и объясни связь с целевой репликой. Уверенность >= 0.85 ставь только при сильной контекстной связи.",
        "Верни только JSON: {\"decisions\":[{\"id\":0,\"speaker\":\"имя персонажа\" или null,\"confidence\":0.0,\"evidence\":\"дословный фрагмент из контекста\",\"reason\":\"краткое объяснение\"}]}",
        rosterInstruction,
        "КАНДИДАТЫ:\n" + JSON.stringify(batch)
      ].join("\n");
      const configuredPrimaryModel = process.env.YANDEX_SPEAKER_PRIMARY_MODEL || "deepseek-v4.1-flash";
      let actualPrimaryModel = configuredPrimaryModel;
      let primary;
      try {
        primary = await requestYandexJson(primaryPrompt, 4000, actualPrimaryModel);
        if (!Array.isArray(primary.decisions)) throw new Error("Primary speaker model returned no decisions array.");
      } catch (primaryError) {
        if (configuredPrimaryModel === "yandexgpt-5.1") throw primaryError;
        console.warn("DeepSeek speaker discovery unavailable; falling back to YandexGPT 5.1:", String(primaryError.message || primaryError).slice(0, 240));
        actualPrimaryModel = "yandexgpt-5.1";
        primary = await requestYandexJson(primaryPrompt, 4000, actualPrimaryModel);
      }
      const decisions = Array.isArray(primary.decisions) ? primary.decisions : [];
      const proposed = decisions.filter(item =>
        Number.isInteger(Number(item.id)) && item.speaker && Number(item.confidence) >= 0.85 &&
        batch.some(candidate => candidate.id === Number(item.id) &&
          hasVerifiableContextEvidence(candidate.paragraph, candidate.context, candidate.quote, item.speaker, item.evidence))
      ).map(item => ({ ...item, speaker: canonicalSpeakerName(item.speaker) }));
      if (!proposed.length) {
        for (const candidate of batch) {
          overrides[candidate.id] = {
            speaker: null, confidence: 0, source: "ai-review-unresolved",
            evidence: "", reason: "ИИ не нашёл однозначного доказательства в этом абзаце."
          };
        }
        continue;
      }

      const verifierPrompt = [
        "Ты независимый проверяющий атрибуции реплик. Перепроверь каждое предложенное назначение, не доверяй первому анализу.",
        "Проверь целевой абзац вместе с одним соседним абзацем до и после. Соседний контекст разрешён для antecedent и связи ремарки с репликой, но одного упоминания имени недостаточно.",
        "Проверь, что evidence связывает именно эту реплику с персонажем: глагол речи или ремарка относятся к реплике, местоимение имеет однозначный antecedent, нет конкурирующих персонажей того же рода. Не наследуй имя автоматически от предыдущего хода. При сомнении approved:false.",
        "Верни только JSON: {\"checks\":[{\"id\":0,\"approved\":true,\"speaker\":\"имя персонажа\" или null,\"confidence\":0.0,\"evidence\":\"дословный фрагмент из контекста\",\"reason\":\"краткое объяснение\"}]}",
        rosterInstruction,
        "АБЗАЦЫ И ПРЕДЛОЖЕННЫЕ РЕШЕНИЯ:\n" + JSON.stringify(batch.map(candidate => ({
          ...candidate,
          proposal: proposed.find(item => Number(item.id) === candidate.id) || null
        })))
      ].join("\n");
      const verifierModel = process.env.YANDEX_SPEAKER_VERIFIER_MODEL ||
        (actualPrimaryModel === "deepseek-v4.1-flash" ? "yandexgpt-5.1" : "deepseek-v4.1-flash");
      if (verifierModel === actualPrimaryModel) {
        throw new Error("Speaker discovery and verification must use independent models.");
      }
      const verify = await requestYandexJson(verifierPrompt, 3000, verifierModel);
      if (!Array.isArray(verify.checks)) throw new Error("Independent speaker verifier returned no checks array.");
      const actualVerifierModel = verifierModel;
      const checks = Array.isArray(verify.checks) ? verify.checks : [];
      for (const candidate of batch) {
        const proposal = proposed.find(item => Number(item.id) === candidate.id);
        if (!proposal) {
          overrides[candidate.id] = {
            speaker: null, confidence: 0, source: "ai-review-unresolved",
            evidence: "", reason: "ИИ не подтвердил это назначение."
          };
          continue;
        }
        const check = checks.find(item => Number(item.id) === candidate.id);
        const accepted = Boolean(check && check.approved === true &&
          canonicalSpeakerName(check.speaker) === canonicalSpeakerName(proposal.speaker) &&
          Number(check.confidence) >= 0.85 &&
          hasVerifiableContextEvidence(candidate.paragraph, candidate.context, candidate.quote, check.speaker, check.evidence));
        overrides[candidate.id] = accepted
          ? {
              speaker: canonicalSpeakerName(proposal.speaker),
              confidence: Math.min(Number(proposal.confidence), Number(check.confidence)),
              source: "ai-verified-contextual-attribution",
              verifierModel: actualVerifierModel,
              evidence: String(check.evidence || proposal.evidence || ""),
              reason: String(check.reason || proposal.reason || "Подтверждено двумя независимыми проходами ИИ с анализом соседнего контекста.")
            }
          : {
              speaker: null, confidence: 0, source: "ai-review-rejected",
              evidence: String(check?.evidence || ""),
              reason: String(check?.reason || "Второй проход ИИ не подтвердил говорящего.")
            };
      }
    } catch (error) {
      // Model moderation, timeout, or malformed output must not block alignment.
      // Unverified heuristic assignments are demoted to manual review.
      for (const candidate of batch) {
        overrides[candidate.id] = {
          speaker: null, confidence: 0, source: "ai-review-unavailable",
          evidence: "", reason: "ИИ-проверка не завершилась; говорящего нужно назначить вручную."
        };
      }
      console.warn("AI speaker review skipped for batch:", String(error.message || error).slice(0, 300));
    }
  }
  return overrides;
}
async function synthesizeFish(text, referenceId, deliveryDirection) {
  const key = process.env.FISH_API_KEY;
  if (!key) throw new Error("Не задан FISH_API_KEY в Vercel Production.");
  const response = await fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + key,
      "Content-Type": "application/json",
      "model": "s3-pro-free"
    },
    body: JSON.stringify({
      text: (deliveryDirection ? "[" + String(deliveryDirection).replaceAll("[", " ").replaceAll("]", " ").replaceAll("<", " ").replaceAll(">", " ").trim().slice(0, 420) + "] " : "") + text,
      reference_id: referenceId,
      language: "ru",
      format: "mp3",
      mp3_bitrate: 128
    })
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error("Fish Audio TTS (" + response.status + "): " + detail.slice(0, 300));
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Fish Audio вернул пустой аудиофайл.");
  return bytes;
}
function findCharacterVoice(assignments, speaker) {
  const wanted = normalizeCharacterName(speaker);
  if (!wanted) return null;
  for (const assignment of Object.values(assignments)) {
    const names = [assignment.character, ...(assignment.aliases || [])];
    if (names.some(name => normalizeCharacterName(name) === wanted)) return assignment;
  }
  return null;
}
async function getVoiceAssignments(chatId) {
  return (await readJson("voices/" + chatId + "/assignments.json")) || {};
}

async function startSpeechRecognition(objectKey, mimeType) {
  const apiKey = process.env.YANDEX_API_KEY;
  const folderId = process.env.YANDEX_FOLDER_ID;
  if (!apiKey || !folderId) throw new Error("Не заданы YANDEX_API_KEY или YANDEX_FOLDER_ID");
  const uri = "https://storage.yandexcloud.net/" + process.env.YANDEX_STORAGE_BUCKET + "/" +
    objectKey.split("/").map(awsEncode).join("/");
  const types = { "audio/ogg": "OGG_OPUS", "audio/opus": "OGG_OPUS", "audio/mpeg": "MP3",
    "audio/mp3": "MP3", "audio/mp4": "MP4", "audio/x-m4a": "MP4", "audio/wav": "WAV",
    "audio/x-wav": "WAV", "audio/flac": "FLAC" };
  const recognitionModel = { model: "general", language_restriction: { restriction_type: "WHITELIST", language_code: ["ru-RU"] } };
  if (types[mimeType]) recognitionModel.audio_format = { container_audio: { container_audio_type: types[mimeType] } };
  const response = await fetch("https://stt.api.cloud.yandex.net/stt/v3/recognizeFileAsync", {
    method: "POST",
    headers: { "content-type": "application/json", "Authorization": "Api-Key " + apiKey, "x-folder-id": folderId },
    body: JSON.stringify({ uri, recognition_model: recognitionModel })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) throw new Error("SpeechKit не запустил распознавание (" + response.status + "): " +
    String(data.message || data.error?.message || JSON.stringify(data)).slice(0, 300));
  return data;
}
async function getSpeechOperation(operationId) {
  const response = await fetch("https://operation.api.cloud.yandex.net/operations/" + encodeURIComponent(operationId), {
    headers: { "Authorization": "Api-Key " + process.env.YANDEX_API_KEY, "x-folder-id": process.env.YANDEX_FOLDER_ID }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("SpeechKit status failed (" + response.status + "): " + String(data.message || "").slice(0, 200));
  return data;
}
async function getSpeechResults(operationId) {
  const response = await fetch("https://stt.api.cloud.yandex.net/stt/v3/getRecognition?operation_id=" + encodeURIComponent(operationId), {
    headers: { "Authorization": "Api-Key " + process.env.YANDEX_API_KEY, "x-folder-id": process.env.YANDEX_FOLDER_ID }
  });
  const raw = await response.text();
  if (!response.ok) throw new Error("SpeechKit results failed (" + response.status + "): " + raw.slice(0, 250));
  // REST may return one JSON document, while some gateways expose NDJSON.
  // Try the complete response first so pretty-printed JSON is not discarded line by line.
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed.events)) return parsed.events;
    if (Array.isArray(parsed.results)) return parsed.results;
    if (parsed.result && typeof parsed.result === "object") {
      if (Array.isArray(parsed.result.events)) return parsed.result.events;
      if (Array.isArray(parsed.result.results)) return parsed.result.results;
      return [parsed.result];
    }
    return parsed && typeof parsed === "object" ? [parsed] : [];
  } catch (_) {
    return raw.split(/\r?\n/).filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch (_) { return null; }
    }).filter(Boolean);
  }
}
function buildTranscript(events) {
  // Select the best available alternative per event. Do not discard ordinary
  // final events just because another event has a normalized refinement.
  const normalized = events.map(e => e && e.result && typeof e.result === "object"
    ? { ...e, ...e.result } : (e || {}));
  const getAlternative = event => {
    const refined = event.finalRefinement?.normalizedText?.alternatives ||
      event.final_refinement?.normalized_text?.alternatives || [];
    if (refined.length) return refined[0];
    if (event.final?.alternatives?.length) return event.final.alternatives[0];
    return event.alternatives?.[0] || {};
  };
  const selected = normalized.map(event => ({ event, alternative: getAlternative(event) }))
    .filter(item => item.alternative && (
      item.alternative.text ||
      (Array.isArray(item.alternative.words) && item.alternative.words.length)
    ));
  const words = [];
  const seen = new Set();
  for (const item of selected) {
    for (const w of (item.alternative.words || [])) {
      const word = {
        text: w.text || "",
        startMs: Number(w.startTimeMs ?? w.start_time_ms ?? 0),
        endMs: Number(w.endTimeMs ?? w.end_time_ms ?? 0)
      };
      const key = word.startMs + ":" + word.endMs + ":" + word.text;
      if (word.text && !seen.has(key)) {
        seen.add(key);
        words.push(word);
      }
    }
  }
  words.sort((a, b) => a.startMs - b.startMs);
  const text = selected.map(item => item.alternative.text || "")
    .filter(Boolean).join(" ").replace(/\s+/g, " ").trim() ||
    words.map(word => word.text).join(" ");
  const timedText = words.map(word =>
    "[" + (word.startMs / 1000).toFixed(3) + "s] " + word.text
  ).join("\n");
  return {
    text,
    words,
    timedText,
    eventsCount: events.length,
    selectedEventsCount: selected.length,
    firstWordMs: words.length ? words[0].startMs : null,
    lastWordMs: words.length ? words[words.length - 1].endMs : null
  };
}
async function downloadTelegramFile(fileId) {
  const file = await telegramCall("getFile", { file_id: fileId });
  if (!file.file_path) throw new Error("Telegram did not return a file path");
  const response = await fetch(TG + "/file/bot" + process.env.TELEGRAM_BOT_TOKEN + "/" + file.file_path);
  if (!response.ok) throw new Error("Telegram file download failed: " + response.status);
  const declaredSize = Number(file.file_size || response.headers.get("content-length") || 0);
  if (declaredSize > MAX_TELEGRAM_DOWNLOAD) throw new Error("File exceeds Telegram Bot API's 20 MB download limit");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_TELEGRAM_DOWNLOAD) throw new Error("File exceeds Telegram Bot API's 20 MB download limit");
  return bytes;
}

function getAudio(message) {
  if (message.voice) return { fileId: message.voice.file_id, name: "voice.ogg", type: message.voice.mime_type || "audio/ogg" };
  if (message.audio) return { fileId: message.audio.file_id, name: message.audio.file_name || "audio.mp3", type: message.audio.mime_type || "audio/mpeg" };
  if (message.document && (message.document.mime_type || "").startsWith("audio/")) {
    return { fileId: message.document.file_id, name: message.document.file_name || "audio-file", type: message.document.mime_type };
  }
  return null;
}

function createLargeUploadUrl(chatId) {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || process.env.RAILWAY_PUBLIC_DOMAIN || "audiobook-dialogue-bot.vercel.app";
  const token = createUploadToken(chatId, process.env.TELEGRAM_WEBHOOK_SECRET);
  return "https://" + host + "/api/telegram?token=" + encodeURIComponent(token);
}

async function processUploadedAudio(chatId, bytes, name, mimeType) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error("Аудиофайл пуст.");
  if (bytes.length > 250 * 1024 * 1024) throw new Error("Максимальный размер аудио — 250 МБ.");
  const safeName = String(name || "audio.mp3").replace(/[^\p{L}\p{N}._-]/gu, "_").slice(0, 100) || "audio";
  const contentType = String(mimeType || "audio/mpeg").split(";")[0].trim().toLowerCase();
  if (!contentType.startsWith("audio/") && contentType !== "application/octet-stream") {
    throw new Error("Поддерживаются только аудиофайлы.");
  }
  const jobId = Date.now() + "-" + crypto.randomBytes(4).toString("hex");
  const objectKey = "telegram/" + chatId + "/" + jobId + "-" + safeName;
  await uploadToYandex(objectKey, bytes, contentType);
  const uploadedJob = { id: jobId, chatId, audioKey: objectKey, size: bytes.length, mimeType: contentType,
    status: "starting", createdAt: new Date().toISOString() };
  try {
    const operation = await startSpeechRecognition(objectKey, contentType);
    uploadedJob.operationId = operation.id;
    uploadedJob.status = "processing";
    await saveJson("jobs/" + chatId + "/active.json", uploadedJob);
    await send(chatId, "Аудио сохранено (" + (bytes.length / 1024 / 1024).toFixed(1) +
      " МБ). SpeechKit начал распознавание. Когда закончится, отправь /status.");
  } catch (sttError) {
    uploadedJob.status = "failed";
    uploadedJob.error = sttError.message || "неизвестная ошибка";
    await saveJson("jobs/" + chatId + "/active.json", uploadedJob);
    await send(chatId, "Аудио сохранено, но распознавание не запустилось: " + uploadedJob.error.slice(0, 700));
  }
  return { jobId, status: uploadedJob.status, size: bytes.length };
}

async function testYandexGPT(chatId) {
  const key = process.env.YANDEX_API_KEY;
  const folder = (process.env.YANDEX_FOLDER_ID || "").trim();
  if (!key || !folder) throw new Error("YANDEX_API_KEY or YANDEX_FOLDER_ID is missing");
  const response = await fetch(YANDEX_GPT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Authorization": "Api-Key " + key,
      "OpenAI-Project": folder
    },
    body: JSON.stringify({
      model: "gpt://" + folder + "/yandexgpt-5.1",
      max_tokens: 80,
      temperature: 0.1,
      stream: false,
      messages: [{ role: "user", content: "Ответь одним словом: работает." }]
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("YandexGPT request failed: " + response.status + " " + JSON.stringify(data).slice(0, 500));
  const answer = data.choices?.[0]?.message?.content || "YandexGPT ответил, но текст не найден.";
  await send(chatId, "YandexGPT подключён. Ответ: " + answer);
}


function normalizeAnchorTokens(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е").match(/[\p{L}\p{N}]+/gu) || [];
}

function splitTimedTextLines(value) {
  return String(value || "").split(/\r?\n/);
}

function formatTimedWords(words) {
  return (Array.isArray(words) ? words : []).map(word =>
    "[" + (Number(word.startMs || 0) / 1000).toFixed(3) + "s] " + word.text
  ).join("\n");
}

function shouldRetryAlignment(finishReason) {
  // A moderation block is not a malformed JSON response; retrying smaller
  // fragments cannot make this safe or useful and only wastes paid requests.
  return finishReason !== "content_filter";
}

function makeModerationReview(chapter) {
  return {
    missing: [],
    review: [{
      text: String(chapter || "").trim(),
      reason: "YandexGPT заблокировал этот фрагмент фильтром безопасности. Автоматически определить реплики здесь не удалось; проверьте вручную."
    }]
  };
}


function selectTranscriptWindow(chapterText, words, options = {}) {
  const tokens = normalizeAnchorTokens(chapterText).filter(token => token.length >= 2);
  if (!Array.isArray(words) || !words.length) return { start: 0, end: 0, coverage: 0, matched: 0 };
  const windowSize = Math.min(words.length, Math.max(220, Math.min(520, Math.ceil(tokens.length * 1.65 + 70))));
  const minStart = Math.max(0, Number(options.minStart) || 0);
  const transcriptTokens = words.map(word => normalizeAnchorTokens(word.text)[0] || "");
  const positions = new Map();
  const frequency = new Map();
  for (let i = 0; i < transcriptTokens.length; i++) {
    const token = transcriptTokens[i];
    if (!token) continue;
    if (!positions.has(token)) positions.set(token, []);
    positions.get(token).push(i);
    frequency.set(token, (frequency.get(token) || 0) + 1);
  }
  const lowerBound = (array, value) => {
    let lo = 0, hi = array.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (array[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const tokenWeight = token => {
    const count = frequency.get(token) || 0;
    return count ? Math.log(1 + words.length / (count + 1)) : 0;
  };
  const totalWeight = tokens.reduce((sum, token) => sum + tokenWeight(token), 0) || 1;
  let best = { start: minStart, end: Math.min(words.length, minStart + windowSize), score: -1, matched: 0, coverage: 0 };
  const lastStart = Math.max(minStart, words.length - windowSize);
  for (let start = minStart; start <= lastStart; start += 4) {
    const end = Math.min(words.length, start + windowSize);
    let cursor = start - 1, score = 0, matched = 0, consecutive = 0, previousToken = "";
    for (const token of tokens) {
      const list = positions.get(token);
      if (!list) { previousToken = ""; continue; }
      const at = lowerBound(list, cursor + 1);
      const found = at < list.length ? list[at] : -1;
      if (found < 0 || found >= end) { previousToken = ""; continue; }
      score += tokenWeight(token);
      matched++;
      if (found === cursor + 1 && previousToken) consecutive++;
      cursor = found;
      previousToken = token;
    }
    const coverage = matched / Math.max(1, tokens.length);
    const normalized = score / totalWeight + consecutive / Math.max(1, tokens.length) * 0.35;
    if (normalized > best.score) best = { start, end, score: normalized, matched, coverage };
  }
  return best;
}

function rejectCollidingAlignmentItems(alignment, minimumGapMs = 80) {
  const entries = [];
  (alignment.missing || []).forEach((item, itemIndex) => {
    const parts = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
    parts.forEach((part, partIndex) => {
      const at = Number(part.insertAtMs);
      if (Number.isFinite(at)) entries.push({
        itemIndex, partIndex, at,
        groupId: part.insertionGroupId || item.insertionGroupId || null,
        chapterOrder: Number(part.chapterOrder ?? item.chapterOrder ?? itemIndex)
      });
    });
  });
  entries.sort((a, b) => a.at - b.at || a.chapterOrder - b.chapterOrder);
  const rejected = new Set();
  for (let i = 1; i < entries.length; i++) {
    const previous = entries[i - 1];
    const current = entries[i];
    const sameOrderedBoundary = previous.groupId && current.groupId &&
      previous.groupId === current.groupId && current.chapterOrder > previous.chapterOrder;
    if (current.at - previous.at < minimumGapMs && !sameOrderedBoundary) {
      rejected.add(previous.itemIndex);
      rejected.add(current.itemIndex);
    }
  }
  if (!rejected.size) return alignment;
  const kept = [];
  const review = [...(alignment.review || [])];
  (alignment.missing || []).forEach((item, index) => {
    if (!rejected.has(index)) { kept.push(item); return; }
    const parts = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
    review.push({
      text: item.spokenText || item.text || parts.map(part => part.spokenText).join(" … "),
      speaker: item.speaker || null,
      segments: parts.map(part => ({
        spokenText: part.spokenText || "",
        insertAtMs: Number.isFinite(Number(part.insertAtMs)) ? Number(part.insertAtMs) : null,
        before: String(part.before || ""),
        after: String(part.after || ""),
        chapterOrder: Number.isFinite(Number(part.chapterOrder)) ? Number(part.chapterOrder) : null,
        insertionGroupId: part.insertionGroupId || null
      })),
      reason: "Конфликт таймкодов: реплики имеют слишком близкие точки вставки, но не относятся к одной подтверждённой последовательной группе. Нужна проверка."
    });
  });
  alignment.missing = kept;
  alignment.review = review;
  alignment.timingConflicts = rejected.size;
  return alignment;
}


function rejectRepeatedDialogueCandidates(alignment) {
  const normalize = value => String(value || "").normalize("NFKC")
    .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const normalizeSpeaker = value => {
    const speaker = normalize(value);
    if (/^(?:драко|малфой)$/.test(speaker)) return "драко";
    if (/^(?:гермиона|грейнджер)$/.test(speaker)) return "гермиона";
    if (/^(?:мальсибер|пожиратель смерти)$/.test(speaker)) return "мальсибер";
    return speaker;
  };
  const getOccurrence = item => {
    const parts = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
    const times = parts.map(part => Number(part.insertAtMs)).filter(Number.isFinite);
    const rawSourceStart = item.sourceStart ?? parts[0]?.sourceStart;
    const sourceStart = rawSourceStart !== null && rawSourceStart !== undefined &&
      Number.isFinite(Number(rawSourceStart)) ? Number(rawSourceStart) : null;
    return {
      sourceStart,
      timestampMs: times.length ? Math.min(...times) : null,
      sourceExcerpt: normalize(item.sourceExcerpt),
      text: normalize(parts.map(part => part.spokenText || "").join(" "))
    };
  };
  const groups = new Map();
  (alignment.missing || []).forEach((item, index) => {
    const occurrence = getOccurrence(item);
    if (!occurrence.text) return;
    const key = normalizeSpeaker(item.speaker) + "|" + occurrence.text;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ index, ...occurrence });
  });
  const rejected = new Set();
  for (const occurrences of groups.values()) {
    for (let i = 0; i < occurrences.length; i++) {
      for (let j = i + 1; j < occurrences.length; j++) {
        const a = occurrences[i];
        const b = occurrences[j];
        // Exact source offsets distinguish genuine repeated lines in the book,
        // even when both were omitted between the same two ASR words.
        if (a.sourceStart !== null && b.sourceStart !== null) {
          if (a.sourceStart === b.sourceStart) {
            rejected.add(a.index);
            rejected.add(b.index);
          }
          continue;
        }
        // Older/model-generated items may not carry offsets. Only flag those
        // when they also share a near-identical timestamp and source excerpt.
        const closeTime = a.timestampMs !== null && b.timestampMs !== null &&
          Math.abs(a.timestampMs - b.timestampMs) <= 1500;
        const sameExcerpt = a.sourceExcerpt && b.sourceExcerpt && a.sourceExcerpt === b.sourceExcerpt;
        if (closeTime && (sameExcerpt || a.timestampMs === b.timestampMs)) {
          rejected.add(a.index);
          rejected.add(b.index);
        }
      }
    }
  }
  if (!rejected.size) return alignment;
  const kept = [];
  const review = [...(alignment.review || [])];
  (alignment.missing || []).forEach((item, index) => {
    if (!rejected.has(index)) { kept.push(item); return; }
    const parts = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
    review.push({
      text: parts.map(part => part.spokenText || "").filter(Boolean).join(" … ") || item.text || "",
      reason: "Одинаковая реплика сопоставлена с одной и той же позицией исходного текста. Повторное сопоставление отправлено на проверку."
    });
  });
  alignment.missing = kept;
  alignment.review = review;
  alignment.repeatedDialogueConflicts = rejected.size;
  return alignment;
}

function deduplicateReviewItems(alignment) {
  const normalize = value => String(value || "").normalize("NFKC")
    .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const seen = new Set();
  alignment.review = (alignment.review || []).filter(item => {
    const key = normalize(item.text) + "|" + normalize(item.reason);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return alignment;
}
function tokenizeWithOffsets(value) {
  const text = String(value || "");
  const regex = /[\p{L}\p{N}]+/gu;
  const tokens = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    tokens.push({
      raw: match[0],
      token: match[0].normalize("NFKC").toLocaleLowerCase("ru-RU").replace(/ё/g, "е"),
      start: match.index,
      end: match.index + match[0].length
    });
  }
  return tokens;
}
function tokenEditDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length];
}
// Splits dialogue locally from the chapter excerpt and locates each author aside
// in the existing word-timed transcript. No extra LLM call is made here.
function splitDialogueFromSourceExcerpt(item, transcript) {
  const sourceText = String(item.sourceExcerpt || "");
  const spokenText = String(item.spokenText || item.text || "");
  const sourceTokens = tokenizeWithOffsets(sourceText);
  const spokenTokens = tokenizeWithOffsets(spokenText);
  if (!sourceTokens.length || !spokenTokens.length || spokenTokens.length > sourceTokens.length) {
    return { status: "none" };
  }

  // Find the tightest ordered exact-token embedding of the spoken dialogue in
  // the source excerpt. Tokens skipped between spoken words are author text.
  const sourceValues = sourceTokens.map(token => token.token);
  const spokenValues = spokenTokens.map(token => token.token);
  const choices = new Array(spokenValues.length);
  let nextCosts = new Array(sourceValues.length).fill(Infinity);

  for (let i = spokenValues.length - 1; i >= 0; i--) {
    const costs = new Array(sourceValues.length).fill(Infinity);
    const rowChoices = new Array(sourceValues.length).fill(-1);
    let bestFutureCost = Infinity;
    let bestFutureIndex = -1;

    for (let j = sourceValues.length - 1; j >= 0; j--) {
      if (sourceValues[j] === spokenValues[i]) {
        if (i === spokenValues.length - 1) {
          costs[j] = 0;
        } else if (bestFutureIndex >= 0) {
          costs[j] = bestFutureCost - j - 1;
          rowChoices[j] = bestFutureIndex;
        }
      }
      if (i < spokenValues.length - 1 && Number.isFinite(nextCosts[j])) {
        const candidateCost = nextCosts[j] + j;
        if (candidateCost < bestFutureCost) {
          bestFutureCost = candidateCost;
          bestFutureIndex = j;
        }
      }
    }
    choices[i] = rowChoices;
    nextCosts = costs;
  }

  let firstIndex = -1;
  let bestCost = Infinity;
  for (let j = 0; j < nextCosts.length; j++) {
    if (nextCosts[j] < bestCost) {
      bestCost = nextCosts[j];
      firstIndex = j;
    }
  }
  if (firstIndex < 0 || !Number.isFinite(bestCost)) return { status: "none" };

  const mapping = [firstIndex];
  for (let i = 1; i < spokenValues.length; i++) {
    const nextIndex = choices[i - 1][mapping[i - 1]];
    if (nextIndex < 0) return { status: "none" };
    mapping.push(nextIndex);
  }

  const groups = [];
  let groupStart = 0;
  for (let i = 1; i < mapping.length; i++) {
    if (mapping[i] !== mapping[i - 1] + 1) {
      groups.push({ first: groupStart, last: i - 1 });
      groupStart = i;
    }
  }
  groups.push({ first: groupStart, last: mapping.length - 1 });
  if (groups.length < 2) return { status: "none" };

  const asideTexts = [];
  for (let i = 0; i < groups.length - 1; i++) {
    const leftSourceIndex = mapping[groups[i].last];
    const rightSourceIndex = mapping[groups[i + 1].first];
    const aside = sourceText.slice(sourceTokens[leftSourceIndex].end, sourceTokens[rightSourceIndex].start).trim();
    if (!tokenizeWithOffsets(aside).length) return { status: "none" };
    asideTexts.push(aside);
  }

  const words = Array.isArray(transcript?.words) ? transcript.words : [];
  if (!words.length) {
    return { status: "review", reason: "В исходном тексте найдена авторская вставка внутри реплики, но в транскрипте нет пословных таймкодов для её разделения." };
  }
  const proposed = Number(item.insertAtMs ?? item.segments?.[0]?.insertAtMs);
  const spans = [];
  let minimumStart = 0;

  for (const asideText of asideTexts) {
    const target = normalizeAnchorTokens(asideText);
    if (target.length < 2) {
      return { status: "review", reason: "Авторская вставка слишком короткая для надёжного поиска в транскрипте; реплика не будет озвучена цельным фрагментом." };
    }

    let best = null;
    let second = null;
    const minLength = Math.max(2, target.length - Math.max(1, Math.floor(target.length * 0.25)));
    const maxLength = target.length + Math.max(1, Math.floor(target.length * 0.25));
    for (let start = minimumStart; start < words.length; start++) {
      const startMs = Number(words[start].startMs);
      if (Number.isFinite(proposed) && Number.isFinite(startMs) && Math.abs(startMs - proposed) > 60000) continue;
      for (let length = minLength; length <= maxLength && start + length <= words.length; length++) {
        const candidate = words.slice(start, start + length).map(word => normalizeAnchorTokens(word.text)[0] || "");
        const distance = tokenEditDistance(target, candidate);
        const matched = Math.max(target.length, candidate.length) - distance;
        const requiredMatches = Math.max(2, Math.ceil(target.length * 0.65));
        if (matched < requiredMatches || distance > Math.max(1, Math.floor(target.length * 0.3))) continue;
        const score = 1 - distance / Math.max(target.length, candidate.length);
        const timeDistance = Number.isFinite(proposed) && Number.isFinite(startMs)
          ? Math.abs(startMs - proposed) : start;
        const candidateResult = { start, end: start + length - 1, score, timeDistance, distance };
        const better = !best || candidateResult.score > best.score + 0.0001 ||
          (Math.abs(candidateResult.score - best.score) <= 0.0001 && candidateResult.timeDistance < best.timeDistance);
        if (better) {
          second = best;
          best = candidateResult;
        } else if (!second || candidateResult.score > second.score ||
          (candidateResult.score === second.score && candidateResult.timeDistance < second.timeDistance)) {
          second = candidateResult;
        }
      }
    }

    if (!best || best.score < 0.6) {
      return { status: "review", reason: "Авторская вставка найдена в тексте главы, но не удалось уверенно найти её в расшифровке. Реплика не будет озвучена цельным фрагментом." };
    }
    if (second && Math.abs(second.score - best.score) < 0.03 &&
        Math.abs(second.timeDistance - best.timeDistance) > 1500 &&
        Math.abs(second.timeDistance - best.timeDistance) < 5000) {
      return { status: "review", reason: "Авторская вставка неоднозначно сопоставляется с несколькими местами расшифровки. Реплика отправлена на проверку." };
    }
    if (best.start < minimumStart || (spans.length && best.start <= spans[spans.length - 1].end)) {
      return { status: "review", reason: "Порядок авторских вставок в расшифровке не совпал с текстом главы. Реплика отправлена на проверку." };
    }
    spans.push(best);
    minimumStart = best.end + 1;
  }

  const segments = groups.map((group, index) => {
    const firstSpeechToken = spokenTokens[group.first];
    const lastSpeechToken = spokenTokens[group.last];
    const nextGroup = groups[index + 1];
    const end = nextGroup ? spokenTokens[nextGroup.first].start : spokenText.length;
    const segmentText = spokenText.slice(firstSpeechToken.start, end).trim();
    const insertionIndex = index === 0 ? spans[0].start : spans[index - 1].end + 1;
    const before = words.slice(Math.max(0, insertionIndex - 8), insertionIndex).map(word => word.text).join(" ");
    const after = words.slice(insertionIndex, insertionIndex + 8).map(word => word.text).join(" ");
    const insertAtMs = insertionIndex < words.length
      ? Number(words[insertionIndex].startMs)
      : Number(words[words.length - 1]?.endMs);
    return {
      spokenText: segmentText,
      before,
      after,
      insertAtMs,
      confidence: Number(item.confidence ?? 0),
      deliveryDirection: item.deliveryDirection || ""
    };
  });

  if (segments.some(segment => !segment.spokenText || !Number.isFinite(segment.insertAtMs))) {
    return { status: "review", reason: "Не удалось сформировать отдельные текстовые сегменты с надёжными временными точками. Реплика отправлена на проверку." };
  }
  for (let i = 1; i < segments.length; i++) {
    if (segments[i].insertAtMs <= segments[i - 1].insertAtMs) {
      return { status: "review", reason: "Временные точки частей реплики не идут строго по порядку. Реплика отправлена на проверку." };
    }
  }
  const reconstructed = segments.map(segment => normalizeAnchorTokens(segment.spokenText)).flat().join(" ");
  if (reconstructed !== spokenValues.join(" ")) {
    return { status: "review", reason: "После разделения текст реплики не восстановился полностью. Реплика отправлена на проверку." };
  }
  return { status: "split", segments };
}

function resolveSegmentAnchor(segment, transcriptWords) {
  const sourceWords = Array.isArray(transcriptWords) ? transcriptWords : [];
  if (!sourceWords.length) return { ok: false, reason: "В расшифровке нет пословных таймкодов." };
  const normalizeWord = value => normalizeAnchorTokens(value).join("");
  const words = [];
  for (const word of sourceWords) {
    const token = normalizeWord(word.text);
    if (!token) continue;
    const startMs = Number(word.startMs);
    const previous = words[words.length - 1];
    if (previous && previous.token === token && Number.isFinite(startMs) &&
        Number.isFinite(previous.startMs) && Math.abs(startMs - previous.startMs) <= 120) {
      const endMs = Number(word.endMs);
      if (Number.isFinite(endMs)) previous.endMs = Math.max(Number(previous.endMs) || Number(previous.startMs) || 0, endMs);
      continue;
    }
    words.push({ ...word, token });
  }
  const tokens = words.map(word => word.token);
  const beforeAll = normalizeAnchorTokens(segment.before).map(normalizeWord);
  const afterAll = normalizeAnchorTokens(segment.after).map(normalizeWord);
  const beforeTokens = beforeAll.slice(-8);
  const afterTokens = afterAll.slice(0, 8);
  const editDistance = (a, b) => {
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const current = [i];
      for (let j = 1; j <= b.length; j++) {
        current[j] = Math.min(current[j - 1] + 1, previous[j] + 1,
          previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      previous = current;
    }
    return previous[b.length];
  };
  const findMatches = (target, side) => {
    if (target.length < 1) return [];
    const matches = [];
    // One-word anchors are valid (especially around very short dialogue turns).
    // The previous lower bound of 2 silently discarded every such anchor.
    for (let coverage = Math.min(8, target.length); coverage >= 1; coverage--) {
      const phrase = side === "before" ? target.slice(-coverage) : target.slice(0, coverage);
      const minLength = Math.max(1, phrase.length - 1);
      const maxLength = phrase.length + 1;
      const maxErrors = phrase.length < 3 ? 0 : phrase.length < 5 ? 1 : Math.max(1, Math.floor(phrase.length * 0.2));
      for (let start = 0; start < tokens.length; start++) {
        for (let length = minLength; length <= maxLength && start + length <= tokens.length; length++) {
          const errors = editDistance(phrase, tokens.slice(start, start + length));
          if (errors > maxErrors) continue;
          matches.push({ start, end: start + length - 1, errors, coverage, boundary: side === "before" ? start + length - 1 : start });
        }
      }
    }
    const best = new Map();
    for (const match of matches) {
      const key = String(match.boundary);
      const old = best.get(key);
      if (!old || match.coverage > old.coverage || (match.coverage === old.coverage && match.errors < old.errors)) best.set(key, match);
    }
    return [...best.values()];
  };
  const beforeMatches = findMatches(beforeTokens, "before");
  const afterMatches = findMatches(afterTokens, "after");
  const proposed = Number(segment.insertAtMs);
  const candidates = [];
  if (beforeTokens.length && afterTokens.length) {
    for (const beforeMatch of beforeMatches) {
      const beforeEnd = Number(words[beforeMatch.end].endMs);
      if (!Number.isFinite(beforeEnd)) continue;
      for (const afterMatch of afterMatches) {
        const afterStart = Number(words[afterMatch.start].startMs);
        if (!Number.isFinite(afterStart) || afterStart < beforeEnd) continue;
        const gapMs = afterStart - beforeEnd;
        if (gapMs > 45000) continue;
        const adjacent = beforeMatch.end + 1 === afterMatch.start;
        // The ASR word immediately AFTER the missing phrase is the safest
        // insertion anchor. This also handles narrator asides between dialogue
        // fragments: preserve every recognized word and insert before "after".
        // Never replace an ASR interval; the source narration remains untouched.
        const at = afterStart;
        const replaceUntilMs = afterStart;
        const distance = Number.isFinite(proposed) ? Math.abs(at - proposed) : gapMs;
        if (Number.isFinite(proposed) && distance > 45000) continue;
        candidates.push({ at, replaceUntilMs, naturalPauseBeforeMs: gapMs,
          errors: beforeMatch.errors + afterMatch.errors,
          coverage: beforeMatch.coverage + afterMatch.coverage,
          distance, adjacent });
      }
    }
  } else if (afterTokens.length) {
    for (const match of afterMatches) {
      const at = Number(words[match.start].startMs);
      if (Number.isFinite(at) && Number.isFinite(proposed) && Math.abs(at - proposed) <= 5000) candidates.push({ at, replaceUntilMs: at,
        errors: match.errors, coverage: match.coverage, distance: Math.abs(at - proposed), adjacent: false });
    }
  } else if (beforeTokens.length) {
    for (const match of beforeMatches) {
      const at = Number(words[match.end].endMs);
      if (Number.isFinite(at) && Number.isFinite(proposed) && Math.abs(at - proposed) <= 5000) candidates.push({ at, replaceUntilMs: at,
        errors: match.errors, coverage: match.coverage, distance: Math.abs(at - proposed), adjacent: false });
    }
  }
  // If the model supplied both anchors but ASR can confirm only one side,
  // retain the independently matched side when it agrees with the model's
  // estimated timestamp. This avoids rejecting a valid location solely
  // because one neighboring phrase was paraphrased or misrecognized.
  if (!candidates.length && Number.isFinite(proposed)) {
    const oneSided = [];
    for (const match of afterMatches) {
      const at = Number(words[match.start].startMs);
      const distance = Math.abs(at - proposed);
      if (Number.isFinite(at) && distance <= 15000 && match.coverage >= 3) oneSided.push({
        at, replaceUntilMs: at, errors: match.errors, coverage: match.coverage,
        distance, adjacent: false
      });
    }
    for (const match of beforeMatches) {
      const at = Number(words[match.end].endMs);
      const distance = Math.abs(at - proposed);
      if (Number.isFinite(at) && distance <= 15000 && match.coverage >= 3) oneSided.push({
        at, replaceUntilMs: at, errors: match.errors, coverage: match.coverage,
        distance, adjacent: false
      });
    }
    oneSided.sort((a, b) => a.distance - b.distance ||
      b.coverage - a.coverage || a.errors - b.errors);
    if (oneSided.length && (oneSided.length === 1 ||
        oneSided[1].distance - oneSided[0].distance >= 250)) {
      candidates.push(oneSided[0]);
    }
  }
  // Very short interjections may have no reliable lexical anchors. Accept a
  // timestamp-only fallback only for a high-confidence single-token utterance,
  // outside recognized speech and close to a real SpeechKit word boundary.
  const shortTextTokens = normalizeAnchorTokens(segment.spokenText || segment.text);
  if (!candidates.length && shortTextTokens.length === 1 && Number.isFinite(proposed) &&
      Number(segment.confidence ?? 0) >= 0.9) {
    const boundaries = words.flatMap(word => [Number(word.startMs), Number(word.endMs)]).filter(Number.isFinite);
    const nearestBoundary = boundaries.reduce((best, value) =>
      best === null || Math.abs(value - proposed) < Math.abs(best - proposed) ? value : best, null);
    const overlapsSpeech = words.some(word =>
      Number(word.startMs) < proposed && Number(word.endMs) > proposed);
    if (nearestBoundary !== null && Math.abs(nearestBoundary - proposed) <= 2500 && !overlapsSpeech) {
      candidates.push({ at: proposed, replaceUntilMs: proposed, errors: 0,
        coverage: 1, distance: Math.abs(nearestBoundary - proposed), adjacent: false });
    }
  }
  if (!candidates.length) return { ok: false, reason: "Не удалось сопоставить якоря before/after в допустимом временном интервале." };
  candidates.sort((a, b) => (b.coverage || 0) - (a.coverage || 0) || a.errors - b.errors ||
    (a.adjacent === b.adjacent ? 0 : a.adjacent ? -1 : 1) || a.distance - b.distance);
  if (candidates.length > 1 && candidates[1].errors === candidates[0].errors &&
      candidates[1].adjacent === candidates[0].adjacent &&
      Math.abs(candidates[1].distance - candidates[0].distance) < 80 &&
      Math.abs(candidates[1].at - candidates[0].at) > 250) {
    return { ok: false, reason: "Якоря подходят к нескольким позициям; точка вставки неоднозначна." };
  }
  return { ok: true, insertAtMs: Math.round(candidates[0].at),
    replaceUntilMs: Math.round(candidates[0].replaceUntilMs ?? candidates[0].at),
    naturalPauseBeforeMs: Number.isFinite(candidates[0].naturalPauseBeforeMs)
      ? Math.max(0, Math.round(candidates[0].naturalPauseBeforeMs)) : null };
}
function validateAndResolveAlignmentAnchors(alignment, transcript) {
  const words = transcript && Array.isArray(transcript.words) ? transcript.words : [];
  const kept = [];
  const rejected = [];
  for (const item of (alignment.missing || [])) {
    const segments = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
    const resolved = [];
    let failure = null;
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      const result = resolveSegmentAnchor({ ...segment, confidence: segment.confidence ?? item.confidence }, words);
      if (!result.ok) {
        failure = "Часть " + (index + 1) + " («" + String(segment.spokenText || "").slice(0, 100) + "»): " + result.reason;
        break;
      }
      resolved.push({ ...segment, insertAtMs: result.insertAtMs, replaceUntilMs: result.replaceUntilMs,
        naturalPauseBeforeMs: result.naturalPauseBeforeMs });
    }
    if (failure) {
      rejected.push({ text: item.spokenText || item.text || segments.map(x => x.spokenText).join(" … "), reason: failure });
      continue;
    }
    resolved.sort((a, b) => Number(a.insertAtMs) - Number(b.insertAtMs));
    kept.push({ ...item, segments: resolved, insertAtMs: resolved.length ? resolved[0].insertAtMs : item.insertAtMs });
  }
  alignment.missing = kept;
  alignment.review = [...(alignment.review || []), ...rejected];
  alignment.anchorValidation = {
    checkedAt: new Date().toISOString(),
    acceptedSegments: kept.reduce((sum, item) => sum + item.segments.length, 0),
    rejectedItems: rejected.length
  };
  return alignment;
}

async function runAlignmentLegacy(chatId, options = {}) {
  // Keep existing generated MP3 references when refreshing text/timing alignment.
  const activeJobBefore = await readJson("jobs/" + chatId + "/active.json");
  const previousAlignmentKey = activeJobBefore
    ? "jobs/" + chatId + "/" + activeJobBefore.id + "-alignment.json" : null;
  const previousAlignment = previousAlignmentKey ? await readJson(previousAlignmentKey) : null;
  const chapterBytes = await storageRequest("GET", "projects/" + chatId + "/chapter.txt");
  if (!chapterBytes) throw new Error("Сначала отправь полный текст главы файлом .txt или сообщением.");
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job || job.status !== "done" || !job.transcriptKey) throw new Error("Сначала дождись распознавания аудио: команда /status.");
  const transcriptBytes = await storageRequest("GET", job.transcriptKey);
  if (!transcriptBytes) throw new Error("Файл расшифровки не найден.");
  const chapter = chapterBytes.toString("utf8");
  const transcript = JSON.parse(transcriptBytes.toString("utf8"));
  const chapterWordCount = normalizeAnchorTokens(chapter).length;
  const transcriptWordCount = Array.isArray(transcript.words) ? transcript.words.length : 0;
  const chapterTranscriptRatio = chapterWordCount / Math.max(1, transcriptWordCount);
  if (transcriptWordCount >= 1000 && chapterTranscriptRatio < 0.55) {
    throw new Error(
      "Похоже, загружен не весь текст главы: в TXT найдено " + chapterWordCount +
      " слов, а в распознанной начитке — " + transcriptWordCount +
      ". Поиск остановлен, чтобы не потерять вторую часть реплик. Аудио повторно загружать не нужно."
    );
  }
  // Keep each model request small and send only the transcript window that
  // corresponds to this chapter slice. Sending the entire 58-minute transcript
  // to every chunk exceeded the 50k request guard and turned every chunk into review.
  const chunkSize = 2600;
  const overlap = 260;
  const chunks = buildChapterChunks(chapter, { chunkSize, overlap });
  if (!chunks.length) throw new Error("Текст главы пуст.");
  const transcriptWords = Array.isArray(transcript.words) ? transcript.words : [];
  const transcriptAnchorIndex = buildTranscriptAnchorIndex(transcriptWords);
  const transcriptForChunk = chunk => {
    const window = findTranscriptWindow(chunk.text, transcriptAnchorIndex, {
      // The first chapter chunk always begins at the start of the recording.
      // Do not trim its opening words just because the first reliable anchor
      // occurs more than the usual padding distance into the transcript.
      includeStart: chunk.start === 0
    });
    if (!window) return null;
    const words = transcriptWords.slice(window.start, window.end);
    if (!words.length) return null;
    return {
      ...transcript,
      words,
      text: words.map(word => word.text).join(" "),
      timedText: words.map(word =>
        "[" + (Number(word.startMs) / 1000).toFixed(3) + "s] " + word.text
      ).join("\n"),
      windowAnchorCount: window.anchorCount
    };
  };
  const combined = { missing: [], review: [] };
  const normalizeDialogue = value => String(value || "").normalize("NFKC")
    .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const itemDialogueKey = item => {
    const segments = Array.isArray(item.segments) ? item.segments : [];
    const text = segments.length
      ? segments.map(segment => normalizeDialogue(segment.spokenText)).filter(Boolean).join(" ")
      : normalizeDialogue(item.spokenText || item.text);
    return text;
  };
  const itemTimeMs = item => {
    const times = (Array.isArray(item.segments) ? item.segments : [])
      .map(segment => Number(segment.insertAtMs))
      .filter(Number.isFinite);
    if (times.length) return Math.min(...times);
    const parentTime = Number(item.insertAtMs);
    return Number.isFinite(parentTime) ? parentTime : null;
  };

  // Parse the full chapter once. Chunk-local parsing can lose an opening dash
  // when a slice starts mid-paragraph, incorrectly rejecting genuine speech.
  const parsedFullChapter = extractChapterDialogue(chapter);
  const fullChapterDialogueSpans = parsedFullChapter.segments.map(segment => {
    const tokenSpans = (segment.tokenIndices || [])
      .map(index => parsedFullChapter.tokens[index])
      .filter(token => token && Number.isFinite(token.sourceStart) && Number.isFinite(token.sourceEnd));
    if (!tokenSpans.length) return null;
    return {
      text: normalizeDialogue(segment.spokenText),
      start: Math.min(...tokenSpans.map(token => token.sourceStart)),
      end: Math.max(...tokenSpans.map(token => token.sourceEnd))
    };
  }).filter(span => span && span.text);

  for (let batchStart = 0; batchStart < chunks.length; batchStart += 3) {
    const batch = chunks.slice(batchStart, batchStart + 3);
    const results = await Promise.all(batch.map(async chunk => {
      try {
        const localTranscript = transcriptForChunk(chunk);
        if (!localTranscript) {
          return {
            missing: [],
            review: [{
              text: chunk.text.slice(0, 500),
              reason: "Не удалось надёжно найти соответствующий фрагмент начитки по совпадающим последовательностям слов. Реплики не создавались, чтобы не сопоставить их с чужим местом аудио."
            }]
          };
        }
        return await runAlignmentSingle(chatId, chunk.text, localTranscript, job);
      } catch (error) {
        return {
          missing: [],
          review: [{
            text: chunk.text.slice(0, 500),
            reason: "Не удалось проверить этот фрагмент автоматически: " + String(error.message || error).slice(0, 240)
          }]
        };
      }
    }));
    for (let resultIndex = 0; resultIndex < results.length; resultIndex++) {
      const part = results[resultIndex];
      const sourceChunk = batch[resultIndex];
      // The model may mistake narration for dialogue even when its JSON is valid.
      // Match against full-chapter parsed dialogue spans that belong to this exact
      // source slice. This preserves the direct-speech gate without chunk-edge loss.
      const parsedDialogue = fullChapterDialogueSpans
        .filter(span => span.start >= sourceChunk.start && span.end <= sourceChunk.end)
        .map(span => span.text);
      for (let itemIndex = 0; itemIndex < (part.missing || []).length; itemIndex++) {
        const item = part.missing[itemIndex];
        item.sourceOrderFallback = sourceChunk.start + itemIndex;
        const proposedSegments = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
        const unverified = proposedSegments.filter(segment => {
          const phrase = normalizeDialogue(segment.spokenText || "");
          return !phrase || !parsedDialogue.some(dialogue => (" " + dialogue + " ").includes(" " + phrase + " "));
        });
        if (unverified.length) {
          combined.review.push({
            text: proposedSegments.map(segment => segment.spokenText || "").filter(Boolean).join(" … ") || item.text || "",
            reason: "Фрагмент не подтверждён независимым разбором прямой речи в исходном тексте главы. Возможно, модель приняла повествование или авторскую ремарку за реплику; автоматическая озвучка заблокирована."
          });
          continue;
        }
        const dialogueKey = itemDialogueKey(item);
        if (!dialogueKey) continue;
        const speakerKey = normalizeDialogue(item.speaker);
        const time = itemTimeMs(item);
        const duplicateIndex = combined.missing.findIndex(existing => {
          if (itemDialogueKey(existing) !== dialogueKey ||
              normalizeDialogue(existing.speaker) !== speakerKey) return false;
          const existingTime = itemTimeMs(existing);
          // Chunk overlap can yield the same line with slightly different estimated timestamps.
          // Keep genuinely repeated dialogue when it occurs farther apart in the recording.
          return time === null || existingTime === null || Math.abs(time - existingTime) <= 12000;
        });
        if (duplicateIndex < 0) {
          combined.missing.push(item);
        } else {
          const existing = combined.missing[duplicateIndex];
          // Overlapping chapter chunks can return the same dialogue with different
          // segmentation. Never let a one-segment duplicate overwrite a correctly
          // split multi-part line: that would synthesize both sides of a narrated
          // author aside into one MP3 and place them at the first timestamp.
          const segmentCount = value => Array.isArray(value.segments) && value.segments.length
            ? value.segments.length : 1;
          const existingCount = segmentCount(existing);
          const incomingCount = segmentCount(item);
          const existingAnchorCount = (Array.isArray(existing.segments) ? existing.segments : [existing])
            .filter(part => String(part.before || "").trim() && String(part.after || "").trim()).length;
          const incomingAnchorCount = (Array.isArray(item.segments) ? item.segments : [item])
            .filter(part => String(part.before || "").trim() && String(part.after || "").trim()).length;
          const preferIncoming = incomingCount > existingCount ||
            (incomingCount === existingCount && incomingAnchorCount > existingAnchorCount) ||
            (incomingCount === existingCount && incomingAnchorCount === existingAnchorCount &&
              Number(item.confidence || 0) > Number(existing.confidence || 0));
          if (preferIncoming) combined.missing[duplicateIndex] = item;
        }
      }
      for (const item of (part.review || [])) {
        const key = normalizeDialogue(item.text);
        if (!combined.review.some(existing => normalizeDialogue(existing.text) === key)) combined.review.push(item);
      }
    }
  }
  // Recalculate insertion points against exact neighboring SpeechKit word timestamps.
  validateAndResolveAlignmentAnchors(combined, transcript);
  markOrderedInsertionGroups(combined, chapter);
  rejectCollidingAlignmentItems(combined, 80);
  rejectRepeatedDialogueCandidates(combined);
  deduplicateReviewItems(combined);
  combined.stats = { sourceTextWords: chapterWordCount, transcriptWords: transcriptWordCount, chapterTranscriptRatio: Number(chapterTranscriptRatio.toFixed(3)) };
  // A second pass catches exact duplicate dialogue that chunk-level merging can miss:
  // the same line may be assigned to different speakers, or survive as adjacent copies.
  const normalizedSource = value => normalizeDialogue(value || "");
  const genericSpeakerNames = new Set([
    "мужчина", "женщина", "парень", "девушка", "неизвестный", "неизвестный мужчина",
    "неизвестная женщина", "unknown", "male", "female"
  ]);
  const speakerSpecificity = value => {
    const key = normalizeDialogue(value);
    return !key || genericSpeakerNames.has(key) ? 0 : 1;
  };
  const duplicateQuality = value => {
    const parts = Array.isArray(value.segments) && value.segments.length ? value.segments : [value];
    const anchored = parts.filter(part => String(part.before || "").trim() && String(part.after || "").trim()).length;
    return [speakerSpecificity(value.speaker), parts.length, anchored, Number(value.confidence || 0)];
  };
  const isBetterDuplicate = (candidate, current) => {
    const a = duplicateQuality(candidate);
    const b = duplicateQuality(current);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
  };
  const deduplicated = [];
  for (const item of combined.missing) {
    const key = itemDialogueKey(item);
    const time = itemTimeMs(item);
    const excerpt = normalizedSource(item.sourceExcerpt);
    const duplicateIndex = deduplicated.findIndex(existing => {
      if (itemDialogueKey(existing) !== key) return false;
      const existingTime = itemTimeMs(existing);
      const sameExcerpt = excerpt && excerpt === normalizedSource(existing.sourceExcerpt);
      if (time !== null && existingTime !== null) {
        return Math.abs(time - existingTime) <= 12000 && (sameExcerpt || Math.abs(time - existingTime) <= 1500);
      }
      return Boolean(sameExcerpt);
    });
    if (duplicateIndex < 0) deduplicated.push(item);
    else if (isBetterDuplicate(item, deduplicated[duplicateIndex])) deduplicated[duplicateIndex] = item;
  }
  combined.missing = deduplicated;
  // Sort by the first inserted segment, not by the order returned from parallel chunk passes.
  for (const item of combined.missing) {
    if (Array.isArray(item.segments)) {
      item.segments.sort((a, b) => (Number(a.insertAtMs || 0) - Number(b.insertAtMs || 0)) || (Number(a.chapterOrder || 0) - Number(b.chapterOrder || 0)));
      if (item.segments.length) item.insertAtMs = itemTimeMs(item);
    }
  }
  combined.missing.sort((a, b) => {
    const at = itemTimeMs(a);
    const bt = itemTimeMs(b);
    const timeOrder = (at === null ? Number.MAX_SAFE_INTEGER : at) -
      (bt === null ? Number.MAX_SAFE_INTEGER : bt);
    return timeOrder || Number(a.chapterOrder || 0) - Number(b.chapterOrder || 0);
  });
  // Reattach previously generated audio by exact normalized spoken text + speaker.
  // Never synthesize again during /align; unmatched new/changed segments remain ungenerated.
  if (previousAlignment && Array.isArray(previousAlignment.missing)) {
    const normAudioText = value => String(value || "").normalize("NFKC")
      .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
      .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const previousSegments = [];
    for (const oldItem of previousAlignment.missing) {
      const oldSpeaker = normAudioText(oldItem.speaker);
      const oldParts = Array.isArray(oldItem.segments) && oldItem.segments.length
        ? oldItem.segments : [oldItem];
      for (const oldPart of oldParts) {
        if (oldPart.audioKey && normAudioText(oldPart.spokenText)) {
          previousSegments.push({
            speaker: oldSpeaker,
            text: normAudioText(oldPart.spokenText),
            audioKey: oldPart.audioKey,
            voiceTitle: oldPart.voiceTitle,
            deliveryDirection: oldPart.deliveryDirection
          });
        }
      }
    }
    const usedAudio = new Set();
    for (const item of combined.missing) {
      const speaker = normAudioText(item.speaker);
      const parts = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
      for (const part of parts) {
        const spoken = normAudioText(part.spokenText);
        if (!spoken || part.audioKey) continue;
        const match = previousSegments.find((oldPart, index) =>
          !usedAudio.has(index) && oldPart.speaker === speaker && oldPart.text === spoken);
        if (match) {
          const index = previousSegments.indexOf(match);
          usedAudio.add(index);
          part.audioKey = match.audioKey;
          if (match.voiceTitle) part.voiceTitle = match.voiceTitle;
          if (match.deliveryDirection && !part.deliveryDirection) part.deliveryDirection = match.deliveryDirection;
        }
      }
    }
  }
  combined.createdAt = new Date().toISOString();
  combined.jobId = job.id;
  combined.chunkCount = chunks.length;
  if (options.save !== false) {
    await saveJson("jobs/" + chatId + "/" + job.id + "-alignment.json", combined);
  }
  return combined;
}

async function runAlignmentSingle(chatId, chapter, transcript, job) {
  if (!chapter || !transcript || !job) throw new Error("Не переданы данные для прохода сопоставления.");
  if ((transcript.timedText || transcript.text || "").length > 50000) {
    throw new Error("Расшифровка слишком длинная для одного прохода. Исходные данные сохранены.");
  }
  const prompt = [
    "Ты редактор аудиокниг и специалист по разметке прямой речи. Сопоставь полный текст главы с транскриптом начитки, в которой некоторые реплики персонажей пропущены.",
    "Найди ВСЕ отсутствующие в начитке реплики персонажей. Не ограничивай количество результатов: проверь каждую реплику в главе, включая короткие ответы, междометия и отдельные фразы. Не считай различия пунктуации, регистра, сокращений и близкие ASR-ошибки пропусками.",
    "Не пропускай реплики из-за того, что они похожи на повествование. Но в spokenText и каждом segments[].spokenText включай только дословные слова, которые персонаж произносит вслух. Авторские ремарки, теги речи, действия, жесты, мысли и косвенную речь запрещено включать в синтез. Если в одном фрагменте смешаны речь и ремарка, раздели на отдельные непрерывные сегменты; если нельзя надёжно разделить — отправь в review.",
    "КРИТИЧЕСКИ ВАЖНО: разделяй прямую речь персонажа и авторскую речь. В text/spokenText включай ТОЛЬКО слова, которые персонаж произносит вслух. Никогда не включай слова автора: 'сказал он', 'протянул Мальсибер', 'подходя ближе', 'усмехнулась Гермиона', 'прошептал', описания жестов, действий, взгляда, эмоций и т.п.",
    "Пример: '— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?' Поле spokenText должно быть ровно 'Грейнджер, неужели ты без своего надзирателя?' Поле sourceExcerpt может содержать весь исходный фрагмент с авторской вставкой, но sourceExcerpt НИКОГДА не синтезируется.",
    "КРИТИЧЕСКОЕ ПРАВИЛО РАСПОЛОЖЕНИЯ: не объединяй в один аудиофайл части прямой речи, если между ними стоит авторская ремарка, которую чтец произносит в исходной начитке. Для каждой непрерывной отсутствующей части прямой речи создай отдельный объект в segments, со своим точным insertAtMs, before/after и deliveryDirection. Например: «— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?» Если транскрипт содержит авторскую фразу «протянул Мальсибер, подходя ближе», а обе части прямой речи отсутствуют, верни ДВА сегмента: «Грейнджер,» с таймкодом ДО слов авторской ремарки и «неужели ты без своего надзирателя?» с таймкодом ПОСЛЕ ремарки. Не ставь обе части в один таймкод и не синтезируй их одним файлом. Если одна часть уже присутствует в транскрипте, не синтезируй её повторно. Слова автора должны остаться в исходной дорожке между вставками.",
    "Для каждого сегмента найди своё место по локальному сопоставлению слов полного текста с последовательностью timedText. Смотри не только на общий контекст реплики, но и на конкретные соседние слова транскрипта до и после каждого пропущенного сегмента. insertAtMs — время начала ближайшего следующего произнесённого слова из транскрипта; если сегмент должен идти после последнего слова транскрипта, используй endMs последнего слова. Если точную позицию между соседними словами установить нельзя, отправь на review, а не ставь всю реплику в начало.",
    "Если прямая речь разорвана авторской ремаркой, НЕ объединяй эти части для генерации. Верхнее spokenText может содержать объединённый текст только для контекста, но генерация и монтаж используют исключительно отдельные segments. Если между частями меняется говорящий, создай разные missing-элементы.",
    "Не включай в spokenText мысли персонажа, внутренний монолог, авторское повествование или косвенную речь. Репликой считается только явно произнесённая прямая речь, обозначенная кавычками/тире или однозначно подтверждённая контекстом.",
    "Для каждой реплики дополнительно создай поле deliveryDirection — короткую, но конкретную режиссёрскую инструкцию для актёра на русском языке (1–2 предложения). Не ограничивайся названием эмоции: определи характер персонажа в этой сцене, его отношение к собеседнику, скрытое намерение, эмоциональную причину и изменение чувства внутри фразы. Опиши слышимую подачу: темп, высоту и окраску голоса, степень громкости, артикуляцию, паузы и слова для смыслового акцента. Не выдумывай черты характера, которых не подтверждает контекст главы; если данных мало, выбери сдержанную естественную подачу.",
    "Пример для Мальсибера в реплике 'Грейнджер, неужели ты без своего надзирателя?': 'Он неожиданно замечает Гермиону; первое мгновение — узнавание и живое удивление, затем оно переходит в самоуверенную насмешку и лёгкий провокационный вызов. Имя «Грейнджер» произнеси протяжно, с приподнятой интонацией узнавания; вторую часть — чуть быстрее, с язвительной усмешкой, подчёркивая «надзирателя», но без крика.' Это инструкция, НЕ добавляй её слова в spokenText.",
    "Учитывай индивидуальную манеру персонажа, его отношения и положение в сцене. Не делай всех персонажей одинаково театральными; эмоция должна быть выразительной, но правдоподобной. Если чувство меняется внутри фразы, укажи последовательность по частям.",
    "Для КАЖДОГО segments элемента укажи before и after как дословные непрерывные фрагменты именно из транскрипта, непосредственно окружающие место вставки. before — последние слова транскрипта ПЕРЕД вставкой, after — первые слова транскрипта ПОСЛЕ вставки; это могут быть слова авторской ремарки, а не только реплики персонажей. Если вставляемая реплика идёт после ремарки «протянул Мальсибер, подходя ближе», before обязан включать окончание ремарки «подходя ближе», а after — следующие реально произнесённые слова транскрипта. Не ставь before на «Мальсибер», если после него в транскрипте ещё звучит «подходя ближе». Таймкод будет пересчитан программно по началу первого слова after; если after отсутствует, используй endMs последнего слова before. Не угадывай якоря и не используй один общий таймкод для нескольких частей реплики.",
    "Для каждой реплики определи говорящего по контексту диалога и укажи speaker — имя персонажа так, как оно встречается в главе. Если говорящего нельзя определить уверенно, поставь speaker:null и добавь элемент в review.",
    "Если нельзя уверенно отделить слова персонажа от авторского текста, не угадывай: отправь фрагмент в review и не включай его в missing.",
    "Каждый missing обязан иметь segments — массив непрерывных отсутствующих фрагментов, и каждый сегмент должен содержать только реально пропущенные произносимые слова. Верхние text/spokenText могут объединять фрагменты только для контекста; их НЕЛЬЗЯ синтезировать напрямую. sourceExcerpt — полный исходный фрагмент только для контекста, не для озвучивания.",
    "Если место, сам пропуск или говорящий неуверенные, добавь в review, не выдавай это за подтверждённый пропуск.",
    "Поле confidence — оценка уверенности от 0 до 1, а не формальная метка. Не копируй 0.95 из примера и не ставь одинаковое значение всем репликам. Используй 0.95 только при однозначном дословном сопоставлении с надёжными якорями; при сомнениях снижай оценку или отправляй в review.",
    "Верни только JSON: {\"missing\":[{\"text\":\"контекст прямой речи\",\"spokenText\":\"текст только для контекста\",\"sourceExcerpt\":\"исходный фрагмент с ремарками\",\"speaker\":\"...\",\"insertAtMs\":12345,\"confidence\":0.95,\"reason\":\"...\",\"deliveryDirection\":\"...\",\"segments\":[{\"spokenText\":\"один непрерывный пропущенный фрагмент\",\"before\":\"дословные слова транскрипта перед вставкой\",\"after\":\"дословные слова транскрипта после вставки\",\"insertAtMs\":12345,\"confidence\":0.95,\"deliveryDirection\":\"...\"}]}],\"review\":[{\"text\":\"...\",\"reason\":\"...\"}]}. Для непрерывной обычной реплики тоже создай один segments элемент.",
    "\nИСХОДНАЯ ГЛАВА:\n" + chapter,
    "\nТРАНСКРИПТ С ТАЙМКОДАМИ:\n" + (transcript.timedText || transcript.text)
  ].join("\n");
  const folder = (process.env.YANDEX_FOLDER_ID || "").trim();
  const response = await fetch(YANDEX_GPT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Authorization": "Api-Key " + process.env.YANDEX_API_KEY,
      "OpenAI-Project": folder
    },
    body: JSON.stringify({
      model: "gpt://" + folder + "/yandexgpt-5.1",
      max_tokens: 8000,
      temperature: 0,
      stream: false,
      messages: [{ role: "user", content: prompt }]
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("YandexGPT alignment failed (" + response.status + "): " + JSON.stringify(data).slice(0, 300));
  let answer = data.choices?.[0]?.message?.content || "";
  const parseAlignmentJson = value => {
    const source = String(value || "").replace(/﻿/g, "").trim();
    const fenced = source.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    const candidate = fenced ? fenced[1] : source;
    const start = candidate.indexOf("{");
    if (start < 0) return null;
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < candidate.length; i++) {
      const ch = candidate[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quoted = false;
        continue;
      }
      if (ch === '"') quoted = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try {
          const parsed = JSON.parse(candidate.slice(start, i + 1));
          if (parsed && Array.isArray(parsed.missing) && Array.isArray(parsed.review)) return parsed;
        } catch (_) { return null; }
      }
    }
    return null;
  };
  let alignment = parseAlignmentJson(answer);
  if (!alignment) {
    // Ask the model to repair only its structured output; do not rerun the full chapter analysis.
    const repairResponse = await fetch(YANDEX_GPT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Authorization": "Api-Key " + process.env.YANDEX_API_KEY,
        "OpenAI-Project": folder
      },
      body: JSON.stringify({
        model: "gpt://" + folder + "/yandexgpt-5.1",
        max_tokens: 8000,
        temperature: 0,
        stream: false,
        messages: [{ role: "user", content: [
          "Исправь ответ в строгий валидный JSON без Markdown и пояснений.",
          "Сохрани все данные и структуру. Обязательные корневые массивы missing и review.",
          "Каждый missing должен содержать segments как массив. Не додумывай данные.",
          "Если ответ обрезан и восстановить его нельзя, верни объект с пустым missing и одним review, объясняющим, что исходный ответ повреждён.",
          "ОТВЕТ ДЛЯ ИСПРАВЛЕНИЯ:",
          String(answer).slice(0, 24000)
        ].join("\\n") }]
      })
    });
    const repairedData = await repairResponse.json().catch(() => ({}));
    if (repairResponse.ok) {
      answer = repairedData.choices?.[0]?.message?.content || "";
      alignment = parseAlignmentJson(answer);
    }
  }
  if (!alignment) throw new Error("YandexGPT не смог вернуть полный JSON. Повтори «Поиск реплик»; исходные аудио и текст сохранены.");
  return alignment;
}


function parseMediaDuration(stderr) {
  const match = String(stderr || "").match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) throw new Error("Не удалось определить длительность одного из аудиофайлов.");
  return (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000;
}
async function mediaDuration(filePath) {
  try {
    const result = await execFileAsync(ffmpegPath, ["-hide_banner", "-i", filePath, "-f", "null", "-"], {
      timeout: 30000, maxBuffer: 2 * 1024 * 1024
    });
    return parseMediaDuration(result.stderr);
  } catch (error) {
    const stderr = error.stderr || "";
    if (stderr) return parseMediaDuration(stderr);
    throw new Error("FFmpeg не смог прочитать аудиофайл: " + String(error.message || error).slice(0, 180));
  }
}
function audioExtension(mimeType) {
  const types = { "audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/ogg": ".ogg",
    "audio/opus": ".opus", "audio/wav": ".wav", "audio/x-wav": ".wav",
    "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/flac": ".flac" };
  return types[mimeType] || ".audio";
}
function orderClipsForAssembly(clips) {
  const ordered = [...clips].sort((a, b) =>
    a.insertAtMs - b.insertAtMs ||
    Number(a.chapterOrder ?? a.index) - Number(b.chapterOrder ?? b.index) ||
    a.index - b.index
  );
  for (let i = 1; i < ordered.length; i++) {
    const previous = ordered[i - 1];
    const current = ordered[i];
    const previousAt = Number(previous.insertAtMs);
    const currentAt = Number(current.insertAtMs);
    const sameOrderedBoundary = previous.insertionGroupId && current.insertionGroupId &&
      previous.insertionGroupId === current.insertionGroupId &&
      Number(current.chapterOrder ?? current.index) > Number(previous.chapterOrder ?? previous.index);
    if (Number.isFinite(previousAt) && Number.isFinite(currentAt) &&
        currentAt - previousAt < 80 && !sameOrderedBoundary) {
      throw new Error("Две реплики получили практически одинаковую точку вставки (" +
        previous.index + " и " + current.index +
        "). Сборка остановлена, чтобы не наложить реплики из разных точек главы.");
    }
  }
  return ordered;
}
async function assembleAudioTrack(originalBytes, mimeType, clips) {
  if (!ffmpegPath) throw new Error("FFmpeg не найден в сборке. Проверь зависимость ffmpeg-static.");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "audiobook-"));
  try {
    const originalPath = path.join(dir, "original" + audioExtension(mimeType));
    const outputPath = path.join(dir, "assembled.mp3");
    await fs.writeFile(originalPath, originalBytes);
    const originalDurationMs = await mediaDuration(originalPath);
    const ordered = validateAssemblyClips(orderClipsForAssembly(clips), originalDurationMs);
    const args = ["-hide_banner", "-y", "-i", originalPath];
    for (let i = 0; i < ordered.length; i++) {
      const clipPath = path.join(dir, "clip-" + i + ".mp3");
      await fs.writeFile(clipPath, ordered[i].bytes);
      ordered[i].durationMs = await mediaDuration(clipPath);
      if (ordered[i].insertAtMs > originalDurationMs) {
        throw new Error("Таймкод реплики " + ordered[i].index + " находится за пределами исходной дорожки. Сборка остановлена.");
      }
      args.push("-i", clipPath);
    }
    const sourceLabels = Array.from({ length: ordered.length + 1 }, (_, i) => "[src" + i + "]");
    const filters = ["[0:a]asplit=" + sourceLabels.length + sourceLabels.join("")];
    const parts = [];
    let cursorMs = 0;
    let partCount = 0;
    let replacedMs = 0;
    let pauseMs = 0;
    for (let i = 0; i < ordered.length; i++) {
      const clip = ordered[i];
      const atMs = Number(clip.insertAtMs);
      const replaceUntilMs = Number.isFinite(Number(clip.replaceUntilMs))
        ? Number(clip.replaceUntilMs) : atMs;
      if (!Number.isFinite(atMs) || atMs < 0 || atMs > originalDurationMs ||
          replaceUntilMs < atMs || replaceUntilMs > originalDurationMs) {
        throw new Error("Некорректные текстовые границы для вставки реплики " + clip.index + ". Сборка остановлена.");
      }
      if (atMs < cursorMs - 5) {
        throw new Error("Текстовые интервалы реплик пересекаются около реплики " + clip.index + ". Сборка остановлена, чтобы не потерять слова.");
      }
      if (atMs - cursorMs > 5) {
        const label = "part" + partCount++;
        filters.push(sourceLabels[i] + "atrim=start=" + (cursorMs / 1000).toFixed(3) +
          ":end=" + (atMs / 1000).toFixed(3) +
          ",asetpts=PTS-STARTPTS,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[" + label + "]");
        parts.push("[" + label + "]");
      } else {
        filters.push(sourceLabels[i] + "anullsink");
      }
      const pauseBeforeMs = Math.max(0, Number(clip.pauseBeforeMs) || 0);
      if (pauseBeforeMs > 0) {
        const pauseLabel = "prepause" + i;
        filters.push("anullsrc=r=44100:cl=stereo,atrim=duration=" + (pauseBeforeMs / 1000).toFixed(3) +
          ",asetpts=PTS-STARTPTS[" + pauseLabel + "]");
        parts.push("[" + pauseLabel + "]");
      }
      const clipLabel = "clip" + i;
      const pad = Number(clip.pauseAfterMs) > 0 ? ",apad=pad_dur=" + (Number(clip.pauseAfterMs) / 1000).toFixed(3) : "";
      filters.push("[" + (i + 1) + ":a]asetpts=PTS-STARTPTS,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo" + pad + "[" + clipLabel + "]");
      parts.push("[" + clipLabel + "]");
      replacedMs += replaceUntilMs - atMs;
      pauseMs += pauseBeforeMs + Math.max(0, Number(clip.pauseAfterMs) || 0);
      cursorMs = replaceUntilMs;
    }
    if (originalDurationMs - cursorMs > 5) {
      const label = "part" + partCount++;
      filters.push(sourceLabels[ordered.length] + "atrim=start=" + (cursorMs / 1000).toFixed(3) +
        ",asetpts=PTS-STARTPTS,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[" + label + "]");
      parts.push("[" + label + "]");
    }
    if (!parts.length) throw new Error("Не удалось сформировать последовательность аудиофрагментов.");
    filters.push(parts.join("") + "concat=n=" + parts.length + ":v=0:a=1,alimiter=limit=0.95[out]");
    args.push("-filter_complex", filters.join(";"), "-map", "[out]",
      "-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100", "-write_xing", "0", outputPath);
    try {
      await execFileAsync(ffmpegPath, args, { timeout: 240000, maxBuffer: 8 * 1024 * 1024 });
    } catch (error) {
      throw new Error("Ошибка FFmpeg при сборке: " + String(error.stderr || error.message || error).slice(-700));
    }
    const output = await fs.readFile(outputPath);
    if (!output.length) throw new Error("FFmpeg создал пустой итоговый файл.");
    const expectedDurationMs = originalDurationMs - replacedMs +
      ordered.reduce((sum, clip) => sum + clip.durationMs, 0) + pauseMs;
    const actualDurationMs = await mediaDuration(outputPath);
    if (Math.abs(actualDurationMs - expectedDurationMs) > 2500) {
      throw new Error("Контроль сборки не пройден: длительность итогового файла отличается от расчётной на " +
        Math.round(Math.abs(actualDurationMs - expectedDurationMs)) + " мс. Файл не отправлен.");
    }
    return { bytes: output, durationMs: expectedDurationMs, actualDurationMs, expectedDurationMs };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
async function runAssembly(chatId) {
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job || job.status !== "done" || !job.audioKey) {
    throw new Error("Не найдена завершённая задача с исходной аудиодорожкой.");
  }
  const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
  const alignment = await readJson(alignmentKey);
  if (!alignment || !Array.isArray(alignment.missing) || !alignment.missing.length) {
    throw new Error("Нет списка пропущенных реплик. Сначала выполни /align.");
  }
  const issues = [];
  const clips = [];
  let clipNumber = 0;
  for (let i = 0; i < alignment.missing.length; i++) {
    const item = alignment.missing[i] || {};
    if (alignment.selectionMode === true && item.selectedForGeneration !== true) continue;
    const segments = Array.isArray(item.segments) && item.segments.length
      ? item.segments
      : [{ spokenText: item.spokenText, insertAtMs: item.insertAtMs, audioKey: item.audioKey }];
    for (let j = 0; j < segments.length; j++) {
      const segment = segments[j] || {};
      const label = "Реплика " + (i + 1) + (segments.length > 1 ? ", часть " + (j + 1) : "") +
        (item.speaker ? " (" + item.speaker + ")" : "");
      const timestamp = Number(segment.insertAtMs ?? item.insertAtMs);
      clipNumber++;
      if (!segment.audioKey) issues.push(label + ": нет аудиофайла");
      if (!Number.isFinite(timestamp) || timestamp < 0) issues.push(label + ": нет корректного таймкода");
      if (typeof segment.spokenText !== "string" || !segment.spokenText.trim()) issues.push(label + ": нет текста произносимого фрагмента");
      if (segment.audioKey && Number.isFinite(timestamp) && timestamp >= 0) {
        try {
          const bytes = await storageRequest("GET", segment.audioKey);
          if (!bytes || !bytes.length) issues.push(label + ": аудиофайл не найден в хранилище");
          else clips.push({
            index: clipNumber,
            insertAtMs: timestamp,
            replaceUntilMs: Number(segment.replaceUntilMs ?? timestamp),
            ...calculateInsertionPauses(segment.naturalPauseBeforeMs, 1000, j === segments.length - 1),
            insertionGroupId: segment.insertionGroupId || item.insertionGroupId || null,
            chapterOrder: Number(segment.chapterOrder ?? item.chapterOrder ?? clipNumber),
            bytes
          });
        } catch (error) {
          issues.push(label + ": не удалось проверить аудио (" + String(error.message || error).slice(0, 120) + ")");
        }
      }
    }
  }
  if (!clipNumber) issues.push("Нет выбранных реплик для сборки.");
  if (issues.length) {
    const detail = issues.slice(0, 25).map(x => "• " + x).join("\n");
    await send(chatId, "Сборку не начинаю: проверка нашла " + issues.length +
      " проблем. Ничего не пропущено молча.\n\n" + detail +
      (issues.length > 25 ? "\n…и ещё " + (issues.length - 25) : "") +
      "\n\nИсправь недостающие фрагменты и снова отправь /assemble.");
    return { ok: false, issues };
  }
  await send(chatId, "Проверка пройдена: " + clips.length +
    " аудиофрагментов имеют аудио и таймкоды. Добавлю паузы около 1 секунды до и после реплик, учитывая естественные паузы в начитке. Проверяю итоговую длительность после сборки…");
  const original = await storageRequest("GET", job.audioKey);
  if (!original) throw new Error("Исходная аудиодорожка не найдена в хранилище.");
  const assembled = await assembleAudioTrack(original, job.mimeType, clips);
  const outputKey = "jobs/" + chatId + "/" + job.id + "-assembled.mp3";
  await uploadToYandex(outputKey, assembled.bytes, "audio/mpeg");
  job.assembledKey = outputKey;
  job.assembledAt = new Date().toISOString();
  job.assembledClipCount = clips.length;
  await saveJson("jobs/" + chatId + "/active.json", job);
  await send(chatId, "Сборка завершена. Вставлено реплик: " + clips.length +
    ". Исходная дорожка сохранена без изменений. Отправляю итоговый файл…");
  await sendAudio(chatId, outputKey, "Аудиокнига — собранная глава", "Audiobook Dialogue Bot");
  return { ok: true, outputKey, clipCount: clips.length, jobId: job.id, size: assembled.bytes.length };
}



async function buildDeterministicAlignment(chatId, options = {}) {
  // Read the existing chapter and SpeechKit word timings. No LLM or speech
  // synthesis provider is called by this pipeline.
  const activeJobBefore = await readJson("jobs/" + chatId + "/active.json");
  const previousAlignmentKey = activeJobBefore
    ? "jobs/" + chatId + "/" + activeJobBefore.id + "-alignment.json" : null;
  const previousAlignment = previousAlignmentKey ? await readJson(previousAlignmentKey) : null;
  const chapterBytes = await storageRequest("GET", "projects/" + chatId + "/chapter.txt");
  if (!chapterBytes) throw new Error("Сначала отправь полный текст главы файлом .txt или сообщением.");
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job || job.status !== "done" || !job.id || !job.transcriptKey) {
    throw new Error("Сначала дождись распознавания аудио: команда /status.");
  }
  const transcriptBytes = await storageRequest("GET", job.transcriptKey);
  if (!transcriptBytes) throw new Error("Файл расшифровки не найден.");
  const chapter = chapterBytes.toString("utf8");
  const transcript = JSON.parse(transcriptBytes.toString("utf8"));
  const words = Array.isArray(transcript.words) ? transcript.words : [];
  if (!words.length) throw new Error("В сохранённой расшифровке нет слов с таймкодами.");

  const chapterWordCount = normalizeAnchorTokens(chapter).length;
  const transcriptWordCount = words.length;
  const chapterTranscriptRatio = chapterWordCount / Math.max(1, transcriptWordCount);
  if (transcriptWordCount >= 1000 && chapterTranscriptRatio < 0.55) {
    throw new Error(
      "Похоже, загружен не весь текст главы: в TXT найдено " + chapterWordCount +
      " слов, а в распознанной начитке — " + transcriptWordCount +
      ". Поиск остановлен, чтобы не потерять вторую часть реплик. Аудио повторно загружать не нужно."
    );
  }

  const parsed = extractChapterDialogue(chapter);
  const speakerOverrides = options.useAiSpeakerReview
    ? await reviewSpeakerAttributionsWithAi(chapter, parsed) : {};
  for (const segment of parsed.segments) {
    const override = speakerOverrides[segment.id];
    if (!override) continue;
    segment.speaker = override.speaker;
    segment.speakerConfidence = override.confidence;
    segment.speakerSource = override.source;
    segment.speakerEvidence = override.evidence || "";
    segment.speakerReviewReason = override.reason || "";
  }
  const alignment = alignChapterToTranscript(chapter, words, {
    maxCells: 50000000,
    speakerOverrides
  });
  markOrderedInsertionGroups(alignment, chapter);
  rejectCollidingAlignmentItems(alignment, 80);
  rejectRepeatedDialogueCandidates(alignment);
  deduplicateReviewItems(alignment);

  // The LCS aligner emits exact source offsets and timed ASR anchors. Keep
  // source order as the tie-breaker when several utterances share one boundary.
  for (const item of alignment.missing || []) {
    if (Array.isArray(item.segments)) {
      item.segments.sort((a, b) =>
        (Number(a.insertAtMs || 0) - Number(b.insertAtMs || 0)) ||
        (Number(a.chapterOrder || 0) - Number(b.chapterOrder || 0)));
      if (item.segments.length) {
        item.insertAtMs = Math.min(...item.segments.map(part => Number(part.insertAtMs)).filter(Number.isFinite));
      }
    }
  }
  alignment.missing.sort((a, b) => {
    const at = Number(a.insertAtMs);
    const bt = Number(b.insertAtMs);
    const timeOrder = (Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER) -
      (Number.isFinite(bt) ? bt : Number.MAX_SAFE_INTEGER);
    return timeOrder || Number(a.chapterOrder || 0) - Number(b.chapterOrder || 0);
  });

  // Preserve already generated clips only when the exact text and speaker
  // still match. Re-aligning must never trigger voice generation.
  if (previousAlignment && Array.isArray(previousAlignment.missing)) {
    const normAudioText = value => String(value || "").normalize("NFKC")
      .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
      .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const previousSegments = [];
    for (const oldItem of previousAlignment.missing) {
      const oldSpeaker = normAudioText(oldItem.speaker);
      const oldParts = Array.isArray(oldItem.segments) && oldItem.segments.length
        ? oldItem.segments : [oldItem];
      for (const oldPart of oldParts) {
        if (oldPart.audioKey && normAudioText(oldPart.spokenText)) {
          previousSegments.push({
            speaker: oldSpeaker,
            text: normAudioText(oldPart.spokenText),
            audioKey: oldPart.audioKey,
            voiceTitle: oldPart.voiceTitle,
            deliveryDirection: oldPart.deliveryDirection
          });
        }
      }
    }
    const usedAudio = new Set();
    for (const item of alignment.missing) {
      const speaker = normAudioText(item.speaker);
      const parts = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
      for (const part of parts) {
        const spoken = normAudioText(part.spokenText);
        if (!spoken || part.audioKey) continue;
        const matchIndex = previousSegments.findIndex((oldPart, index) =>
          !usedAudio.has(index) && oldPart.speaker === speaker && oldPart.text === spoken);
        if (matchIndex >= 0) {
          const match = previousSegments[matchIndex];
          usedAudio.add(matchIndex);
          part.audioKey = match.audioKey;
          if (match.voiceTitle) part.voiceTitle = match.voiceTitle;
          if (match.deliveryDirection && !part.deliveryDirection) part.deliveryDirection = match.deliveryDirection;
        }
      }
    }
  }

  alignment.method = options.useAiSpeakerReview
    ? "deterministic-lcs-v1+two-pass-ai-speaker-review"
    : "deterministic-lcs-v1";
  alignment.stats = {
    ...alignment.stats,
    sourceTextWords: chapterWordCount,
    transcriptWords: transcriptWordCount,
    chapterTranscriptRatio: Number(chapterTranscriptRatio.toFixed(3)),
    aiSpeakerReviewCount: Object.keys(speakerOverrides).length,
    aiSpeakerVerifiedCount: Object.values(speakerOverrides).filter(item => item.source === "ai-verified-local-attribution").length,
    aiSpeakerReviewRejectedCount: Object.values(speakerOverrides).filter(item => item.source === "ai-review-rejected" || item.source === "ai-review-unresolved").length,
    aiSpeakerReviewUnavailableCount: Object.values(speakerOverrides).filter(item => item.source === "ai-review-unavailable").length
  };
  alignment.createdAt = new Date().toISOString();
  alignment.jobId = job.id;
  alignment.chunkCount = 1;
  return { job, chapter, transcript, parsed, alignment };
}

async function runAlignment(chatId) {
  // Dialogue extraction and audio matching remain deterministic. YandexGPT is
  // used only for a separate, two-pass speaker check with same-paragraph evidence.
  const result = await buildDeterministicAlignment(chatId, { useAiSpeakerReview: true });
  await saveJson("jobs/" + chatId + "/" + result.job.id + "-alignment.json", result.alignment);
  return result.alignment;
}

async function previewDeterministicAlignment(chatId) {
  const { job, chapter, transcript, parsed, alignment } = await buildDeterministicAlignment(chatId);
  const normalize = value => String(value || "").normalize("NFKC")
    .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const canonicalSpeaker = value => {
    const key = normalize(value);
    if (/^(?:драко(?: малфой)?|малфой)$/u.test(key)) return "Драко";
    if (/^(?:гермиона(?: грейнджер)?|грейнджер)$/u.test(key)) return "Гермиона";
    if (key.includes("мальсибер") || key === "пожиратель смерти") return "Мальсибер";
    return value || null;
  };
  const candidates = (alignment.missing || []).map((item, index) => ({
    number: index + 1,
    speaker: canonicalSpeaker(item.speaker),
    speakerConfidence: item.speakerConfidence ?? null,
    speakerSource: item.speakerSource || null,
    timestampMs: item.insertAtMs ?? null,
    text: item.spokenText || item.text || "",
    sourceExcerpt: item.sourceExcerpt || "",
    sourceStart: item.sourceStart ?? null,
    anchor: {
      before: item.segments?.[0]?.before || "",
      after: item.segments?.[0]?.after || "",
      previousWordIndex: item.segments?.[0]?.previousWordIndex ?? null,
      nextWordIndex: item.segments?.[0]?.nextWordIndex ?? null
    }
  }));
  const review = (alignment.review || []).map((item, index) => ({
    number: index + 1,
    speaker: canonicalSpeaker(item.speaker),
    text: item.text || "",
    reason: item.reason || ""
  }));
  const unresolved = candidates.filter(item => !item.speaker || !item.speakerConfidence || item.speakerConfidence < 0.85);
  const hash = crypto.createHash("sha256").update(chapter).digest("hex");
  return {
    mode: "deterministic-lcs-v1-no-yandexgpt-no-fish-audio",
    jobId: job.id,
    chapterSha256: hash,
    chapterChars: chapter.length,
    transcriptWords: transcript.words.length,
    parser: {
      dialogueSegments: parsed.segments.length,
      unclassifiedFragments: (parsed.unclassifiedSource || []).length,
      unresolvedParsedSpeakers: parsed.segments.filter(segment => !segment.speaker || segment.speakerConfidence < 0.85).length
    },
    stats: alignment.stats,
    candidateCount: candidates.length,
    reviewCount: review.length,
    timingConflicts: alignment.timingConflicts || 0,
    repeatedDialogueConflicts: alignment.repeatedDialogueConflicts || 0,
    unresolvedSpeakerCount: unresolved.length,
    candidates,
    review,
    unclassified: (parsed.unclassifiedSource || []).map(item => ({
      text: item.text,
      reason: item.reason || "",
      sourceStart: item.start,
      sourceEnd: item.end
    }))
  };
}

async function getAlignmentSnapshot(chatId) {
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job || job.status !== "done" || !job.id) {
    throw new Error("Для этого чата нет завершённой задачи распознавания.");
  }
  const alignment = await readJson("jobs/" + chatId + "/" + job.id + "-alignment.json");
  if (!alignment) throw new Error("Для активной задачи ещё нет сохранённого результата /align.");
  const chapterBytes = await storageRequest("GET", "projects/" + chatId + "/chapter.txt");
  if (!chapterBytes) throw new Error("Исходный TXT главы не найден.");
  const parsed = extractChapterDialogue(chapterBytes.toString("utf8"));
  const normalize = value => String(value || "").normalize("NFKC")
    .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const canonicalSpeaker = value => {
    const key = normalize(value);
    if (/^(?:драко(?: малфой)?|малфой)$/u.test(key)) return "драко";
    if (/^(?:гермиона(?: грейнджер)?|грейнджер)$/u.test(key)) return "гермиона";
    if (key.includes("мальсибер") || key === "пожиратель смерти") return "мальсибер";
    return key;
  };
  const dialogue = (parsed.segments || []).map(segment => normalize(segment.spokenText)).filter(Boolean);

  const sourceLines = chapterBytes.toString("utf8").split(/\r\n|\n|\r/);
  const findSourceContext = value => {
    const words = normalize(value).split(" ").filter(Boolean);
    if (words.length < 3) return null;
    const maxSize = Math.min(6, words.length);
    for (let size = maxSize; size >= 3; size--) {
      for (let start = 0; start + size <= words.length; start++) {
        const phrase = words.slice(start, start + size).join(" ");
        for (let lineIndex = 0; lineIndex < sourceLines.length; lineIndex++) {
          if (normalize(sourceLines[lineIndex]).includes(phrase)) {
            return {
              lineNumber: lineIndex + 1,
              matchedPhrase: phrase,
              text: sourceLines[lineIndex].slice(0, 700)
            };
          }
        }
      }
    }
    return null;
  };

  const missing = Array.isArray(alignment.missing) ? alignment.missing : [];
  const review = Array.isArray(alignment.review) ? alignment.review : [];
  const candidates = missing.map((item, index) => {
    const parts = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
    const phrases = parts.map(part => normalize(part.spokenText || "")).filter(Boolean);
    const parserValidated = phrases.length > 0 && phrases.every(phrase =>
      dialogue.some(span => (" " + span + " ").includes(" " + phrase + " ")));
    const times = parts.map(part => Number(part.insertAtMs))
      .filter(Number.isFinite);
    const timestampMs = times.length ? Math.min(...times) :
      (Number.isFinite(Number(item.insertAtMs)) ? Number(item.insertAtMs) : null);
    return {
      number: index + 1,
      speaker: item.speaker || null,
      timestampMs,
      text: parts.map(part => String(part.spokenText || "")).filter(Boolean).join(" … "),
      sourceExcerpt: String(item.sourceExcerpt || "").slice(0, 700),
      sourceContext: findSourceContext(parts.map(part => String(part.spokenText || "")).join(" ")),
      speakerConfidence: Number.isFinite(Number(item.speakerConfidence)) ? Number(item.speakerConfidence) : null,
      speakerSource: item.speakerSource || null,
      parserValidated,
      parts: parts.map(part => ({
        text: String(part.spokenText || ""),
        timestampMs: Number.isFinite(Number(part.insertAtMs)) ? Number(part.insertAtMs) : null,
        hasBeforeAnchor: Boolean(String(part.before || "").trim()),
        hasAfterAnchor: Boolean(String(part.after || "").trim()),
        before: String(part.before || "").slice(-120),
        after: String(part.after || "").slice(0, 120),
        hasAudio: Boolean(part.audioKey)
      })),
      confidence: Number.isFinite(Number(item.confidence)) ? Number(item.confidence) : null
    };
  });
  const bySpeakerAndText = new Map();
  const byText = new Map();
  for (const candidate of candidates) {
    const textKey = normalize(candidate.text);
    const speakerKey = canonicalSpeaker(candidate.speaker);
    if (!textKey) continue;
    const key = speakerKey + "|" + textKey;
    if (!bySpeakerAndText.has(key)) bySpeakerAndText.set(key, []);
    bySpeakerAndText.get(key).push(candidate.number);
    if (!byText.has(textKey)) byText.set(textKey, []);
    byText.get(textKey).push({ number: candidate.number, speaker: candidate.speaker });
  }
  const duplicates = [...bySpeakerAndText.entries()]
    .filter(([, numbers]) => numbers.length > 1)
    .map(([key, numbers]) => ({ key, numbers }));
  const sameTextDifferentSpeaker = [...byText.entries()]
    .filter(([, entries]) => entries.length > 1 && new Set(entries.map(entry => canonicalSpeaker(entry.speaker))).size > 1)
    .map(([text, entries]) => ({ text, entries }));
  const genericSpeaker = /^(?:говорящий не определён|неизвестн(?:ый|ая)?(?: парень| мужчина| женщина)?|кто-то|мужчина|женщина|парень|девушка|азиатка|сидящий рядом мужчина)$/iu;
  const unresolvedSpeakers = candidates
    .filter(candidate => !candidate.speaker || genericSpeaker.test(candidate.speaker.trim()))
    .map(candidate => ({ number: candidate.number, speaker: candidate.speaker, text: candidate.text }));
  const timed = candidates.filter(candidate => Number.isFinite(candidate.timestampMs))
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const timingCollisions = [];
  for (let i = 1; i < timed.length; i++) {
    if (timed[i].timestampMs - timed[i - 1].timestampMs < 80) {
      timingCollisions.push({ first: timed[i - 1].number, second: timed[i].number,
        deltaMs: timed[i].timestampMs - timed[i - 1].timestampMs });
    }
  }
  return {
    job: { id: job.id, status: job.status, wordCount: job.wordCount || null },
    alignment: {
      createdAt: alignment.createdAt || null,
      method: alignment.method || null,
      chunkCount: alignment.chunkCount || null,
      stats: alignment.stats || null,
      candidateCount: candidates.length,
      reviewCount: review.length
    },
    parser: {
      dialogueSegmentCount: dialogue.length,
      inventoryCoverage: parsed.inventoryCoverage || null,
      rejectedCandidates: candidates.filter(candidate => !candidate.parserValidated)
        .map(candidate => candidate.number)
    },
    duplicates,
    sameTextDifferentSpeaker,
    unresolvedSpeakers,
    timingCollisions,
    candidates,
    review: review.map((item, index) => ({
      number: index + 1,
      speaker: item.speaker || null,
      text: String(item.text || item.spokenText || "").slice(0, 500),
      reason: String(item.reason || "").slice(0, 400),
      sourceContext: findSourceContext(item.text || item.spokenText || ""),
      segments: (Array.isArray(item.segments) ? item.segments : []).map(part => ({
        text: String(part.spokenText || ""),
        timestampMs: Number.isFinite(Number(part.insertAtMs)) ? Number(part.insertAtMs) : null,
        before: String(part.before || "").slice(-120),
        after: String(part.after || "").slice(0, 120),
        chapterOrder: Number.isFinite(Number(part.chapterOrder)) ? Number(part.chapterOrder) : null,
        insertionGroupId: part.insertionGroupId || null
      }))
    }))
  };
}


async function saveChapterText(chatId, chapter) {
  const text = String(chapter || "").replace(/^\uFEFF/, "");
  if (!text.trim()) throw new Error("Текст главы пуст.");
  if (Buffer.byteLength(text, "utf8") > 500000) throw new Error("Текст главы превышает лимит 500 КБ.");
  await uploadToYandex("projects/" + chatId + "/chapter.txt", Buffer.from(text, "utf8"), "text/plain; charset=utf-8");
  return { chars: text.length, bytes: Buffer.byteLength(text, "utf8") };
}

async function saveVoiceAssignments(chatId, entries) {
  if (!Array.isArray(entries)) throw new Error("Назначения голосов должны быть списком.");
  const assignments = {};
  for (const entry of entries) {
    const character = String(entry && entry.character || "").trim();
    const referenceId = String(entry && (entry.reference_id || entry.referenceId) || "").trim();
    if (!character || !referenceId) throw new Error("У каждого голоса должны быть персонаж и Fish Audio reference ID.");
    const key = normalizeCharacterName(character);
    if (!key) throw new Error("Некорректное имя персонажа.");
    assignments[key] = {
      character,
      aliases: Array.isArray(entry.aliases) ? entry.aliases.map(value => String(value).trim()).filter(Boolean).slice(0, 30) : [],
      referenceId,
      voiceTitle: String(entry.voice_title || entry.voiceTitle || referenceId),
      updatedAt: new Date().toISOString()
    };
  }
  await saveJson("voices/" + chatId + "/assignments.json", assignments);
  return { count: Object.keys(assignments).length, characters: Object.values(assignments).map(item => item.character) };
}

async function refreshTranscription(chatId) {
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job) throw new Error("Сначала загрузи исходную начитку.");
  if (job.status === "failed") return { status: "failed", error: job.error || "Распознавание завершилось ошибкой." };
  if (job.status === "done" && job.transcriptKey) {
    const bytes = await storageRequest("GET", job.transcriptKey);
    if (!bytes) throw new Error("Файл расшифровки не найден.");
    const transcript = JSON.parse(bytes.toString("utf8"));
    return { status: "done", jobId: job.id, wordCount: job.wordCount || (transcript.words || []).length, transcript };
  }
  if (!job.operationId) return { status: job.status || "starting", jobId: job.id };
  const operation = await getSpeechOperation(job.operationId);
  if (!operation.done) return { status: "processing", jobId: job.id };
  if (operation.error) {
    job.status = "failed";
    job.error = operation.error.message || JSON.stringify(operation.error);
    await saveJson("jobs/" + chatId + "/active.json", job);
    return { status: "failed", error: job.error };
  }
  const events = await getSpeechResults(job.operationId);
  const transcript = buildTranscript(events);
  if (!transcript.text && !transcript.words.length) throw new Error("SpeechKit завершил распознавание, но не вернул распознанный текст.");
  job.status = "done";
  job.wordCount = transcript.words.length;
  job.transcriptKey = "jobs/" + chatId + "/" + job.id + "-transcript.json";
  await saveJson(job.transcriptKey, transcript);
  await saveJson("jobs/" + chatId + "/active.json", job);
  return { status: "done", jobId: job.id, wordCount: job.wordCount, transcript };
}

async function runChatGptAlignment(chatId) {
  const result = await buildDeterministicAlignment(chatId);
  await saveJson("jobs/" + chatId + "/" + result.job.id + "-alignment.json", result.alignment);
  const snapshot = await getAlignmentSnapshot(chatId);
  const review = (result.alignment.review || []).map((item, index) => ({
    number: index + 1,
    speaker: item.speaker || null,
    text: item.spokenText || item.text || "",
    reason: item.reason || "",
    insertAtMs: item.insertAtMs ?? null,
    segments: Array.isArray(item.segments) ? item.segments : []
  }));
  return {
    jobId: result.job.id,
    candidateCount: snapshot.candidates.length,
    reviewCount: review.length,
    candidates: snapshot.candidates,
    review,
    stats: result.alignment.stats || {}
  };
}

async function confirmChatGptDialogue(chatId, decisions) {
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job || job.status !== "done") throw new Error("Нет завершённой задачи распознавания.");
  const key = "jobs/" + chatId + "/" + job.id + "-alignment.json";
  const alignment = await readJson(key);
  if (!alignment || !Array.isArray(alignment.missing)) throw new Error("Сначала выполни сопоставление главы.");
  if (decisions.length !== alignment.missing.length) throw new Error("Нужно подтвердить каждую найденную реплику: передай решение для всех " + alignment.missing.length + " пунктов.");
  if (new Set(decisions.map(item => Number(item && item.number))).size !== decisions.length) {
    throw new Error("В списке подтверждений есть повторяющиеся номера.");
  }
  let selectedCount = 0;
  const changed = [];
  for (const decision of decisions) {
    const number = Number(decision && decision.number);
    if (!Number.isInteger(number) || number < 1 || number > alignment.missing.length) {
      throw new Error("Не найдена реплика №" + number + ".");
    }
    const item = alignment.missing[number - 1];
    if (typeof decision.speaker === "string" && decision.speaker.trim()) {
      item.speaker = decision.speaker.trim();
      item.speakerConfidence = 1;
      item.speakerSource = "chatgpt_user_confirmed";
    }
    item.selectedForGeneration = decision.selected !== false;
    if (item.selectedForGeneration) selectedCount++;
    changed.push({ number, speaker: item.speaker || null, selected: item.selectedForGeneration });
  }
  alignment.selectionMode = true;
  await saveJson(key, alignment);
  return { changed, selectedCount, totalCount: alignment.missing.length };
}

async function acceptChatGptReview(chatId, decisions) {
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job || job.status !== "done") throw new Error("Нет завершённой задачи распознавания.");
  const key = "jobs/" + chatId + "/" + job.id + "-alignment.json";
  const alignment = await readJson(key);
  if (!alignment || !Array.isArray(alignment.review)) throw new Error("Сначала выполни сопоставление главы.");
  const assignments = await getVoiceAssignments(chatId);
  if (new Set(decisions.map(item => Number(item && item.number))).size !== decisions.length) {
    throw new Error("В списке принятия есть повторяющиеся номера.");
  }
  const accepted = [];
  const orderedDecisions = decisions.slice().sort((a, b) => Number(b.number) - Number(a.number));
  for (const decision of orderedDecisions) {
    const number = Number(decision && decision.number);
    if (!Number.isInteger(number) || number < 1 || number > alignment.review.length) {
      throw new Error("Не найдена запись проверки №" + number + ".");
    }
    const candidate = alignment.review[number - 1];
    const speaker = String(decision.speaker || "").trim();
    if (!speaker) throw new Error("Для принятой реплики укажи персонажа.");
    const voice = findCharacterVoice(assignments, speaker);
    if (!voice) throw new Error("Для персонажа «" + speaker + "» сначала назначь Fish Audio voice ID.");
    const parts = Array.isArray(candidate.segments) ? candidate.segments : [];
    const hasAnchors = parts.length > 0 && parts.every(part => part.insertAtMs !== null && part.insertAtMs !== undefined && part.insertAtMs !== "" && Number.isFinite(Number(part.insertAtMs)));
    const text = candidate.spokenText || candidate.text || parts.map(part => part.spokenText || "").join(" … ");
    if (!String(text || "").trim()) throw new Error("У записи проверки нет текста произносимой реплики.");
    const suppliedTime = Number(decision.insert_at_ms);
    if (!hasAnchors && (!Number.isFinite(suppliedTime) || suppliedTime < 0)) {
      throw new Error("У записи нет точного таймкода. Укажи примерное время вставки в миллисекундах.");
    }
    const item = { ...candidate, speaker: voice.character || speaker, confidence: 1, manualApproval: true,
      selectedForGeneration: true, spokenText: String(text).trim() };
    delete item.reason;
    delete item.text;
    if (!hasAnchors) {
      item.insertAtMs = Math.round(suppliedTime);
      item.segments = [{ spokenText: item.spokenText, insertAtMs: item.insertAtMs,
        replaceUntilMs: item.insertAtMs, confidence: 1, manualApproval: true }];
    } else {
      item.segments = parts.map(part => ({ ...part, confidence: 1, manualApproval: true }));
    }
    alignment.missing.push(item);
    accepted.push({ number, generationNumber: alignment.missing.length, speaker: item.speaker, text: item.spokenText, insertAtMs: item.insertAtMs ?? item.segments[0].insertAtMs });
    alignment.review.splice(number - 1, 1);
  }
  await saveJson(key, alignment);
  return { accepted: accepted.reverse(), remainingReviewCount: alignment.review.length, candidateCount: alignment.missing.length };
}

async function getMcpJobSnapshot(chatId) {
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job) throw new Error("Для этой сессии ещё нет загруженной начитки.");
  const alignment = job.id ? await readJson("jobs/" + chatId + "/" + job.id + "-alignment.json") : null;
  let generatedCount = 0;
  for (const item of alignment && alignment.missing || []) {
    for (const segment of item.segments || []) if (segment.audioKey) generatedCount++;
    if (!Array.isArray(item.segments) && item.audioKey) generatedCount++;
  }
  return {
    jobId: job.id,
    status: job.status,
    wordCount: job.wordCount || null,
    generatedCount,
    selectedCount: alignment ? (alignment.selectionMode ? alignment.missing.filter(item => item.selectedForGeneration).length : alignment.missing.length) : 0,
    assembledKey: job.assembledKey || null,
    alignmentReady: Boolean(alignment)
  };
}

async function runMcpCommand(chatId, command) {
  const req = {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": process.env.TELEGRAM_WEBHOOK_SECRET },
    body: { message: { chat: { id: chatId }, text: String(command || "") } }
  };
  let statusCode = 200;
  let responseBody = "";
  const res = {
    status(code) { statusCode = code; return this; },
    send(value) { responseBody = value == null ? "" : String(value); return this; }
  };
  await module.exports(req, res);
  if (statusCode >= 400) throw new Error(responseBody || "Команда завершилась ошибкой.");
  return responseBody;
}

async function readObject(key) {
  return storageRequest("GET", String(key || ""));
}

module.exports = async (req, res) => {
  // Large-file uploads use Vercel Blob's client protocol on this same deployed
  // function. Telegram webhook updates are distinguished by their update_id/message
  // payload and continue through the existing authenticated handler below.
  if (req.method === "GET") return require("./upload")(req, res);
  if (req.method === "POST" && String(req.body?.type || "").startsWith("blob.")) {
    return require("./upload")(req, res);
  }
  console.log("Telegram webhook request", { method: req.method, hasBody: Boolean(req.body), hasSecretHeader: Boolean(req.headers["x-telegram-bot-api-secret-token"]) });
  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");

  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const receivedSecret = req.headers["x-telegram-bot-api-secret-token"];
  if (!expectedSecret || receivedSecret !== expectedSecret) {
    console.error("Telegram webhook rejected: secret token mismatch");
    return res.status(401).send("Unauthorized");
  }

  const message = req.body?.message || req.body?.edited_message;
  if (!message?.chat?.id) {
    console.log("Telegram webhook received update without a message");
    return res.status(200).send("ok");
  }
  const chatId = message.chat.id;

  try {
    const incomingText = (message.text || message.caption || "").trim();
    const buttonCommands = {
      "Проверка": "/status",
      "Расшифровка": "/transcript",
      "Поиск реплик": "/align",
      "Генерация": "/generate",
      "Прослушивание": "/listen",
      "Сборка": "/assemble",
      "Голоса": "/characters",
      "Большое аудио": "/upload",
      "Помощь": "/help"
    };
    const text = buttonCommands[incomingText] || incomingText;
    if (text === "/start" || text.startsWith("/start ")) {
      await configureBotCommands();
      await send(chatId,
        "Привет! Я помощник для монтажа аудиокниг.\n\n" +
        "Отправь аудио до 20 МБ прямо в чат. Для больших файлов используй /upload — откроется защищённая страница загрузки без ручной нарезки.\n" +
        "Затем отправь полный текст главы файлом .txt или сообщением. Основные шаги доступны кнопками внизу: проверка, расшифровка, поиск реплик, генерация, прослушивание и сборка.\n\n" +
        "/upload — загрузить большое аудио\n/test — проверить YandexGPT\n/storage_test — проверить хранилище");
      return res.status(200).send("ok");
    }
    if (text === "/upload" || text === "Большое аудио") {
      const uploadUrl = createLargeUploadUrl(chatId);
      await send(chatId, "Загрузи часовую начитку через защищённую страницу. Выбери MP3/M4A/WAV — вручную делить файл не нужно. Ссылка действует 20 минут:\n" + uploadUrl);
      return res.status(200).send("ok");
    }
    if (/^\/redo(?:@\w+)?(?:\s|$)/i.test(text)) {
      const raw = text.replace(/^\/redo(?:@\w+)?\s*/i, "");
      const parts = raw.split("|").map(x => x.trim());
      const target = parts[0] || "";
      const directionNote = parts.slice(1).join(" | ").trim();
      const match = target.match(/^(\d+)(?:\.(\d+))?$/);
      if (!match || !directionNote) {
        await send(chatId, "Формат: /redo номер[.часть] | новая инструкция по подаче\nНапример: /redo 7 | Тихо, с придыханием, без крика\nДля второй части реплики: /redo 7.2 | Более насмешливо, с паузой перед последними словами");
        return res.status(200).send("ok");
      }
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job || job.status !== "done") throw new Error("Сначала загрузи главу и дождись распознавания.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      const itemIndex = Number(match[1]) - 1;
      const item = alignment && alignment.missing && alignment.missing[itemIndex];
      if (!item) throw new Error("Реплика " + match[1] + " не найдена. Номер бери из списка /align.");
      const segments = Array.isArray(item.segments) && item.segments.length
        ? item.segments : [{ spokenText: item.spokenText, audioKey: item.audioKey, deliveryDirection: item.deliveryDirection }];
      let segmentIndex;
      if (match[2]) segmentIndex = Number(match[2]) - 1;
      else if (segments.length === 1) segmentIndex = 0;
      else throw new Error("В этой реплике " + segments.length + " частей. Укажи номер части, например /redo " + match[1] + ".2 | Тише, с придыханием.");
      const segment = segments[segmentIndex];
      if (!segment || !String(segment.spokenText || "").trim()) throw new Error("Указанная часть не найдена или в ней нет текста для озвучивания.");
      const assignments = await getVoiceAssignments(chatId);
      const voice = findCharacterVoice(assignments, item.speaker);
      if (!voice || !voice.referenceId) throw new Error("Для «" + (item.speaker || "этого персонажа") + "» не назначен голос. Сначала исправь голос через /setspeaker и /setvoice.");
      const originalDirection = String(segment.deliveryDirection || item.deliveryDirection || "").trim();
      const combinedDirection = [originalDirection, "Уточнение пользователя для этой перегенерации: " + directionNote]
        .filter(Boolean).join(" Дополнительная режиссёрская поправка: ");
      await send(chatId, "Перегенерирую только реплику " + match[1] +
        (segments.length > 1 ? ", часть " + (segmentIndex + 1) : "") +
        ". Остальные фрагменты не меняю.\nТекст: «" + String(segment.spokenText).slice(0, 250) + "»");
      const audio = await synthesizeFish(String(segment.spokenText).trim(), voice.referenceId, combinedDirection);
      const suffix = String(itemIndex + 1).padStart(3, "0") + "-" + String(segmentIndex + 1).padStart(2, "0");
      const audioKey = "jobs/" + chatId + "/" + job.id + "-redo-" + suffix + "-" + Date.now() + ".mp3";
      await uploadToYandex(audioKey, audio, "audio/mpeg");
      const previousAudioKey = segment.audioKey || item.audioKey || null;
      segment.audioKey = audioKey;
      segment.voiceTitle = voice.voiceTitle;
      segment.deliveryDirection = combinedDirection;
      segment.lastRedoAt = new Date().toISOString();
      segment.redoHistory = [...(segment.redoHistory || []), {
        instruction: directionNote, previousAudioKey, audioKey, createdAt: segment.lastRedoAt
      }].slice(-10);
      if (Array.isArray(item.segments)) item.segments[segmentIndex] = segment;
      else {
        item.audioKey = audioKey;
        item.voiceTitle = voice.voiceTitle;
        item.deliveryDirection = combinedDirection;
      }
      await saveJson(alignmentKey, alignment);
      await send(chatId, "Готово! Новая версия реплики сохранена. Сейчас отправлю её на прослушивание.\nПосле того как докрутишь все нужные фразы, нажми «Сборка» ещё раз — в итоговую главу попадут последние версии фрагментов.");
      await sendAudio(chatId, audioKey, "Перегенерация — реплика " + match[1] + (segments.length > 1 ? "." + (segmentIndex + 1) : ""), item.speaker || "Персонаж");
      return res.status(200).send("ok");
    }
    if (/^\/(?:select|deselect)(?:@\w+)?(?:\s|$)/i.test(text)) {
      const match = text.match(/^\/(select|deselect)(?:@\w+)?\s*(.*)$/i);
      const mode = match[1].toLowerCase();
      const raw = match[2].trim();
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) throw new Error("Сначала загрузи аудио и выполни /align.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment) throw new Error("Сначала выполни /align.");
      const numbers = parseSelectionSpec(raw, alignment.missing.length);
      const firstSelection = alignment.selectionMode !== true;
      if (firstSelection && mode === "deselect") setAllSelection(alignment, true);
      const replace = mode === "select" && firstSelection;
      const selectedCount = applySelection(alignment, numbers, mode === "select", replace);
      await saveJson(alignmentKey, alignment);
      await send(chatId, (mode === "select" ? "Выбрано" : "Снята отметка") +
        " у реплик: " + numbers.join(", ") + ".\nОтмечено для генерации: " + selectedCount +
        " из " + alignment.missing.length + ". Команда /selection покажет список.");
      return res.status(200).send("ok");
    }
    if (/^\/(?:selectall|deselectall|resetselection|selection)(?:@\w+)?(?:\s|$)/i.test(text)) {
      const command = text.split(/\s+/)[0].replace(/@\w+$/, "").toLowerCase();
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) throw new Error("Сначала загрузи аудио и выполни /align.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment) throw new Error("Сначала выполни /align.");
      if (command === "/selectall") {
        const count = setAllSelection(alignment, true);
        await saveJson(alignmentKey, alignment);
        await send(chatId, "Для генерации выбраны все реплики: " + count + ".");
      } else if (command === "/deselectall") {
        setAllSelection(alignment, false);
        await saveJson(alignmentKey, alignment);
        await send(chatId, "Снята отметка со всех реплик. Ничего не будет синтезировано, пока не выберешь реплики.");
      } else if (command === "/resetselection") {
        const count = resetSelection(alignment);
        await saveJson(alignmentKey, alignment);
        await send(chatId, "Режим выборочной генерации выключен. Снова доступны все " + count + " найденных реплик.");
      } else {
        const chosen = alignment.selectionMode === true
          ? alignment.missing.map((item, index) => item.selectedForGeneration ? index + 1 : null).filter(Boolean)
          : alignment.missing.map((_, index) => index + 1);
        await send(chatId, "Отмечено для генерации: " + chosen.length + " из " + alignment.missing.length +
          (alignment.selectionMode ? " (выборочный режим)." : " (по умолчанию доступны все найденные).") +
          (chosen.length ? "\nНомера: " + chosen.join(", ") : "\nНи одна реплика не выбрана."));
      }
      return res.status(200).send("ok");
    }
    if (/^\/delete(?:@\w+)?(?:\s|$)/i.test(text)) {
      const raw = text.replace(/^\/delete(?:@\w+)?\s*/i, "").trim();
      const match = raw.match(/^(found|review)\s+(\d+)$/i);
      if (!match) {
        await send(chatId, "Формат: /delete found 14 или /delete review 14. Слова found и review обязательны, чтобы номера не перепутались.");
        return res.status(200).send("ok");
      }
      const scope = match[1].toLowerCase();
      const number = Number(match[2]);
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) throw new Error("Сначала загрузи аудио и выполни /align.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment) throw new Error("Сначала выполни /align.");
      const list = scope === "found" ? alignment.missing : alignment.review;
      if (!Array.isArray(list) || number < 1 || number > list.length) {
        throw new Error((scope === "found" ? "Реплика " : "Проверка ") + number + " не найдена. Сверь номера по последнему /align.");
      }
      const [removed] = list.splice(number - 1, 1);
      await saveJson(alignmentKey, alignment);
      const preview = String(removed.spokenText || removed.text || removed.segments?.map(x => x.spokenText || "").join(" … ") || "").slice(0, 180);
      await send(chatId, (scope === "found" ? "Реплика " : "Проверка ") + number + " удалена из текущего результата /align." +
        (preview ? "\nУдалено: " + preview : "") +
        (scope === "found" ? "\nОстальные номера найденных реплик сдвинулись." : "\nОстальные номера проверки сдвинулись."));
      return res.status(200).send("ok");
    }
    if (/^\/speaker(?:@\w+)?(?:\s|$)/i.test(text)) {
      const raw = text.replace(/^\/speaker(?:@\w+)?\s*/i, "");
      const match = raw.match(/^(found|review)\s+(\d+)\s*\|\s*([^|]+?)(?:\s*\|\s*([0-9]+(?:[.,][0-9]+)?))?$/i);
      if (!match) {
        await send(chatId, "Формат: /speaker found 14 | Драко Малфой — исправить говорящего у найденной реплики.\n/speaker review 14 | Мальсибер — назначить говорящего записи из проверки и перенести её в найденные. Если нет таймкода: /speaker review 14 | Мальсибер | 560.0.\nОбязательно указывай found или review: номера двух списков независимы.");
        return res.status(200).send("ok");
      }
      const scope = match[1].toLowerCase();
      const number = Number(match[2]);
      const character = match[3].trim();
      const suppliedSeconds = match[4] ? Number(match[4].replace(",", ".")) : NaN;
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) throw new Error("Сначала загрузи аудио и выполни /align.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment) throw new Error("Сначала выполни /align.");
      const assignments = await getVoiceAssignments(chatId);
      const voice = findCharacterVoice(assignments, character);
      if (!voice) throw new Error("Для «" + character + "» не назначен голос. Сначала назначь его через /setvoice.");
      if (scope === "found") {
        const item = alignment.missing?.[number - 1];
        if (!item) throw new Error("Найденная реплика " + number + " не найдена. Сверь список /align.");
        const previousSpeaker = item.speaker || "не определён";
        item.speaker = voice.character || character;
        if (previousSpeaker !== item.speaker) {
          for (const segment of (item.segments || [])) {
            delete segment.audioKey;
            delete segment.voiceTitle;
            delete segment.lastRedoAt;
          }
          delete item.audioKey;
          delete item.voiceTitle;
        }
        await saveJson(alignmentKey, alignment);
        await send(chatId, "Говорящий у найденной реплики " + number + " исправлен: «" + previousSpeaker + "» → «" + item.speaker + "»." +
          (previousSpeaker !== item.speaker ? "\nСтарые аудиофрагменты сброшены; после исправления их нужно сгенерировать заново." : ""));
        return res.status(200).send("ok");
      }
      const candidate = alignment.review?.[number - 1];
      if (!candidate) throw new Error("Запись проверки " + number + " не найдена. Сверь список /align.");
      const hasAnchors = Array.isArray(candidate.segments) && candidate.segments.length &&
        candidate.segments.every(segment => Number.isFinite(Number(segment.insertAtMs)));
      if (!hasAnchors && (!Number.isFinite(suppliedSeconds) || suppliedSeconds < 0)) {
        throw new Error("У записи проверки " + number + " нет точного таймкода. Добавь время в секундах: /speaker review " + number + " | " + character + " | 560.0.");
      }
      const reviewText = candidate.spokenText || candidate.text ||
        (Array.isArray(candidate.segments) ? candidate.segments.map(segment => segment.spokenText || "").join(" … ") : "");
      const item = { ...candidate, speaker: voice.character || character, confidence: 1, manualApproval: true,
        selectedForGeneration: alignment.selectionMode === true ? true : undefined };
      delete item.reason;
      delete item.text;
      item.spokenText = reviewText;
      if (!hasAnchors) {
        const insertAtMs = Math.round(suppliedSeconds * 1000);
        item.insertAtMs = insertAtMs;
        item.segments = [{ spokenText: reviewText, insertAtMs, replaceUntilMs: insertAtMs, confidence: 1, manualApproval: true }];
      } else {
        item.segments = candidate.segments.map(segment => ({ ...segment, confidence: 1, manualApproval: true }));
      }
      alignment.missing = [...(alignment.missing || []), item].sort((a, b) =>
        Number(a.insertAtMs ?? a.segments?.[0]?.insertAtMs ?? Number.MAX_SAFE_INTEGER) -
        Number(b.insertAtMs ?? b.segments?.[0]?.insertAtMs ?? Number.MAX_SAFE_INTEGER));
      alignment.review.splice(number - 1, 1);
      await saveJson(alignmentKey, alignment);
      await send(chatId, "Говорящий «" + item.speaker + "» назначен записи проверки " + number + ". Она перенесена в найденные под новым номером. Теперь её можно выбрать для генерации.");
      return res.status(200).send("ok");
    }
    if (/^\/fixspeakers(?:@\w+)?(?:\s|$)/i.test(text)) {
      const raw = text.replace(/^\/fixspeakers(?:@\w+)?\s*/i, "");
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) throw new Error("Сначала загрузи аудио и выполни /align.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment || !Array.isArray(alignment.missing)) throw new Error("Сначала выполни /align.");
      const corrections = parseSpeakerCorrections(raw, alignment.missing.length);
      const assignments = await getVoiceAssignments(chatId);
      const changes = applySpeakerCorrections(alignment, corrections, character => findCharacterVoice(assignments, character));
      await saveJson(alignmentKey, alignment);
      const report = changes.map(change => {
        const transition = change.previousSpeaker === change.speaker
          ? change.speaker
          : change.previousSpeaker + " → " + change.speaker;
        return change.number + ". " + transition +
          (change.invalidatedAudio ? " (старое аудио сброшено)" : "") +
          (!change.hasVoice ? " — голос не назначен" : "");
      });
      const missingVoices = changes.filter(change => !change.hasVoice).map(change => change.speaker);
      await send(chatId, "Готово! Исправлено говорящих: " + changes.length + ".\n" +
        report.join("\n") +
        (missingVoices.length ? "\n\nДля новых персонажей назначь голоса через /setvoice, иначе генерация этих реплик будет пропущена." : "") +
        (changes.some(change => change.invalidatedAudio) ? "\n\nТекст, таймкоды и выбор реплик сохранены. Для изменённых говорящих старые аудиофрагменты сброшены — их нужно сгенерировать заново." : ""));
      return res.status(200).send("ok");
    }
    if (/^\/setspeaker(?:@\w+)?(?:\s|$)/i.test(text)) {
      const raw = text.replace(/^\/setspeaker(?:@\w+)?\s*/i, "");
      const parts = raw.split("|").map(x => x.trim());
      const itemNumber = Number(parts[0]);
      const character = parts[1];
      if (!Number.isInteger(itemNumber) || itemNumber < 1 || !character) {
        await send(chatId, "Формат: /speaker found 14 | Персонаж\nНапример: /speaker found 14 | Мальсибер");
        return res.status(200).send("ok");
      }
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) throw new Error("Сначала загрузи аудио и выполни /align.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment || !Array.isArray(alignment.missing) || !alignment.missing[itemNumber - 1]) {
        throw new Error("Реплика с таким номером не найдена. Проверь список через /align.");
      }
      const assignments = await getVoiceAssignments(chatId);
      const voice = findCharacterVoice(assignments, character);
      if (!voice) throw new Error("Для «" + character + "» не назначен голос. Сначала назначь его через /setvoice.");
      const item = alignment.missing[itemNumber - 1];
      const previousSpeaker = item.speaker || "не определён";
      item.speaker = voice.character || character;
      await saveJson(alignmentKey, alignment);
      await send(chatId, "Говорящий исправлен для реплики " + itemNumber + ": «" + previousSpeaker + "» → «" + item.speaker + "».\nТеперь нажми «Генерация», чтобы создать недостающий фрагмент голосом этого персонажа.");
      return res.status(200).send("ok");
    }
    if (/^\/acceptreview(?:@\w+)?(?:\s|$)/i.test(text)) {
      const raw = text.replace(/^\/acceptreview(?:@\w+)?\s*/i, "");
      const parts = raw.split("|").map(x => x.trim());
      const reviewNumber = Number(parts[0]);
      const character = parts[1];
      if (!Number.isInteger(reviewNumber) || reviewNumber < 1 || !character) {
        await send(chatId, "Формат: /speaker review номер_проверки | Персонаж\nНапример: /speaker review 1 | Мальсибер | 560.0 (время в секундах, если таймкода нет)");
        return res.status(200).send("ok");
      }
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) throw new Error("Сначала загрузи аудио и выполни /align.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment || !Array.isArray(alignment.review) || !alignment.review[reviewNumber - 1]) {
        throw new Error("Проверка с таким номером не найдена. Сначала выполни /align.");
      }
      const assignments = await getVoiceAssignments(chatId);
      const voice = findCharacterVoice(assignments, character);
      if (!voice) throw new Error("Для «" + character + "» не назначен голос. Сначала назначь его через /setvoice.");
      const candidate = alignment.review[reviewNumber - 1];
      const suppliedSeconds = parts.length >= 3 && parts[2] ? Number(parts[2].replace(",", ".")) : NaN;
      const hasAnchors = Array.isArray(candidate.segments) && candidate.segments.length &&
        candidate.segments.every(segment => Number.isFinite(Number(segment.insertAtMs)));
      if (!hasAnchors && (!Number.isFinite(suppliedSeconds) || suppliedSeconds < 0)) {
        throw new Error("У этой записи нет таймкода. Укажи примерное время в секундах третьим параметром: /acceptreview 1 | Мальсибер | 560.0. Вставка будет без удаления исходного звука.");
      }
      const reviewText = candidate.spokenText || candidate.text ||
        (Array.isArray(candidate.segments) ? candidate.segments.map(segment => segment.spokenText || "").join(" … ") : "");
      const item = { ...candidate, speaker: voice.character || character, confidence: 1, manualApproval: true,
        selectedForGeneration: alignment.selectionMode === true ? true : undefined };
      delete item.reason;
      delete item.text;
      item.spokenText = reviewText;
      if (!hasAnchors) {
        const insertAtMs = Math.round(suppliedSeconds * 1000);
        item.insertAtMs = insertAtMs;
        item.segments = [{ spokenText: reviewText, insertAtMs, replaceUntilMs: insertAtMs, confidence: 1, manualApproval: true }];
      } else {
        item.segments = candidate.segments.map(segment => ({ ...segment, confidence: 1, manualApproval: true }));
      }
      alignment.missing = [...(alignment.missing || []), item].sort((a, b) =>
        Number(a.insertAtMs ?? a.segments?.[0]?.insertAtMs ?? Number.MAX_SAFE_INTEGER) -
        Number(b.insertAtMs ?? b.segments?.[0]?.insertAtMs ?? Number.MAX_SAFE_INTEGER));
      alignment.review.splice(reviewNumber - 1, 1);
      await saveJson(alignmentKey, alignment);
      await send(chatId, "Реплика из проверки добавлена в найденные: «" + item.spokenText + "».\nГоворящий: " + item.speaker + ". Теперь можно запускать /generate.");
      return res.status(200).send("ok");
    }
    if (text.startsWith("/setvoice")) {
      const parts = text.replace(/^\/setvoice(?:@\w+)?\s*/i, "").split("|").map(x => x.trim());
      if (parts.length < 2 || !parts[0] || !parts[1]) {
        await send(chatId, "Формат: /setvoice Персонаж | FishAudio_ID | алиас1, алиас2\nНапример: /setvoice Драко Малфой | 123abc | Драко, Малфой");
        return res.status(200).send("ok");
      }
      const character = parts[0];
      const referenceId = parts[1];
      const aliases = (parts[2] || "").split(",").map(x => x.trim()).filter(Boolean).slice(0, 20);
      const assignments = await getVoiceAssignments(chatId);
      const key = normalizeCharacterName(character);
      if (!key) throw new Error("Укажи имя персонажа.");
      assignments[key] = { character, aliases, referenceId, voiceTitle: referenceId, updatedAt: new Date().toISOString() };
      await saveJson("voices/" + chatId + "/assignments.json", assignments);
      await send(chatId, "ID голоса сохранён.\nПерсонаж: " + character + "\nFish Audio ID: " + referenceId +
        (aliases.length ? "\nАлиасы: " + aliases.join(", ") : ""));
      return res.status(200).send("ok");
    }
    if (text === "/characters") {
      const assignments = await getVoiceAssignments(chatId);
      const entries = Object.values(assignments);
      if (!entries.length) await send(chatId, "Пока нет назначенных голосов. Найди голос через /voices, затем назначь его командой /setvoice.");
      else {
        const report = entries.map(x => "• " + x.character + " — " + (x.voiceTitle || x.referenceId) +
          "\n  ID: " + x.referenceId + (x.aliases?.length ? "\n  Алиасы: " + x.aliases.join(", ") : "")).join("\n");
        await send(chatId, "Назначения голосов:\n\n" + report.slice(0, 3500));
      }
      return res.status(200).send("ok");
    }
    if (text.startsWith("/unsetvoice")) {
      const name = text.replace(/^\/unsetvoice(?:@\w+)?\s*/i, "").trim();
      const assignments = await getVoiceAssignments(chatId);
      const key = normalizeCharacterName(name);
      if (!key || !assignments[key]) await send(chatId, "Не нашла назначение для этого персонажа. Посмотри список: /characters.");
      else {
        delete assignments[key];
        await saveJson("voices/" + chatId + "/assignments.json", assignments);
        await send(chatId, "Назначение голоса для «" + name + "» сброшено.");
      }
      return res.status(200).send("ok");
    }
    if (text === "/listen") {
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) throw new Error("Сначала загрузи аудио и дождись обработки.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment) throw new Error("Сначала выполни /align.");
      const generated = [];
      for (let i = 0; i < (alignment.missing || []).length; i++) {
        const item = alignment.missing[i];
        const segments = Array.isArray(item.segments) && item.segments.length
          ? item.segments : [{ audioKey: item.audioKey }];
        for (let j = 0; j < segments.length; j++) {
          if (segments[j].audioKey) generated.push({ item, segment: segments[j], label: "Реплика " + (i + 1) + (segments.length > 1 ? ", часть " + (j + 1) : "") });
        }
      }
      if (!generated.length) {
        await send(chatId, "Пока нет созданных аудиофрагментов. Сначала запусти /generate.");
        return res.status(200).send("ok");
      }
      await send(chatId, "Отправляю " + generated.length + " готовых фрагментов для прослушивания…");
      let sent = 0;
      for (const entry of generated) {
        await sendAudio(chatId, entry.segment.audioKey,
          entry.label,
          entry.item.speaker || "Неизвестный персонаж");
        sent++;
      }
      await send(chatId, "Готово: отправлено аудиофрагментов — " + sent + ". Прослушай их и отметь, где нужно поправить голос или подачу.");
      return res.status(200).send("ok");
    }
    if (text === "/assemble") {
      await runAssembly(chatId);
      return res.status(200).send("ok");
    }
    if (text === "/generate") {
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job || job.status !== "done") throw new Error("Сначала дождись распознавания аудио: /status.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment) throw new Error("Сначала выполни /align.");
      const assignments = await getVoiceAssignments(chatId);
      const selectedCount = alignment.selectionMode === true ? alignment.missing.filter(item => item.selectedForGeneration === true).length : alignment.missing.length;
      if (alignment.selectionMode === true && selectedCount === 0) {
        await send(chatId, "Ни одна реплика не выбрана. Используй /select 1,3-5 или /selectall.");
        return res.status(200).send("ok");
      }
      const candidates = [];
      let excludedWithoutDialogue = 0;
      const unresolved = [];
      for (let itemIndex = 0; itemIndex < (alignment.missing || []).length; itemIndex++) {
        const item = alignment.missing[itemIndex];
        if (alignment.selectionMode === true && item.selectedForGeneration !== true) continue;
        const segments = Array.isArray(item.segments) ? item.segments : [];
        if (!segments.length) { excludedWithoutDialogue++; continue; }
        const voice = findCharacterVoice(assignments, item.speaker);
        for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
          const segment = segments[segmentIndex];
          if (segment.audioKey) continue;
          if (Number(segment.confidence ?? item.confidence ?? 0) < 0.85) continue;
          if (typeof segment.spokenText !== "string" || !segment.spokenText.trim()) { excludedWithoutDialogue++; continue; }
          if (!voice) { unresolved.push(item.speaker || "говорящий не определён"); continue; }
          candidates.push({ item, segment, itemIndex, segmentIndex, voice });
        }
      }
      const candidatesToGenerate = candidates.slice();
      let blockedAuthorText = 0;
      if (candidatesToGenerate.length) {
        for (let i = candidatesToGenerate.length - 1; i >= 0; i--) {
          if (!candidatesToGenerate[i].item.manualApproval && !String(candidatesToGenerate[i].item.sourceExcerpt || "").trim()) {
            candidatesToGenerate.splice(i, 1);
            blockedAuthorText++;
          }
        }
        // Deterministic validation: require the complete spoken fragment to occur
        // verbatim in the aligned source excerpt, regardless of quote/dash typography.
        // Do not call YandexGPT here: its content_filter rejects these literary excerpts.
        const normalizeSpeechCheck = value => String(value || "").normalize("NFKC")
          .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
          .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
        for (let i = candidatesToGenerate.length - 1; i >= 0; i--) {
          const entry = candidatesToGenerate[i];
          const spoken = normalizeSpeechCheck(entry.segment.spokenText);
          const sourceTexts = [
            entry.item.sourceExcerpt,
            entry.item.spokenText,
            entry.item.text
          ].map(normalizeSpeechCheck).filter(Boolean);
          const isVerbatimInSource = !!spoken && sourceTexts.some(source =>
            (" " + source + " ").includes(" " + spoken + " ")
          );
          if (!entry.item.manualApproval && !isVerbatimInSource) {
            candidatesToGenerate.splice(i, 1);
            blockedAuthorText++;
          }
        }
      }
      // Apply the strict speech check to the full queue before taking a batch.
      // Otherwise the first five rejected items can starve valid items later in the queue.
      const eligibleRemaining = candidatesToGenerate.length;
      candidatesToGenerate.splice(5);
      const prepared = [];
      for (const entry of candidatesToGenerate) {
        const { item, segment, itemIndex, segmentIndex, voice } = entry;
        const audio = await synthesizeFish(String(segment.spokenText).trim(), voice.referenceId,
          segment.deliveryDirection || item.deliveryDirection);
        const suffix = String(itemIndex + 1).padStart(3, "0") + "-" + String(segmentIndex + 1).padStart(2, "0");
        const audioKey = "jobs/" + chatId + "/" + job.id + "-dialogue-" + suffix + ".mp3";
        await uploadToYandex(audioKey, audio, "audio/mpeg");
        segment.audioKey = audioKey;
        segment.voiceTitle = voice.voiceTitle;
        if (segmentIndex === 0 && !Array.isArray(item.segments)) {
          item.audioKey = audioKey;
          item.voiceTitle = voice.voiceTitle;
        }
        prepared.push({ speaker: item.speaker, text: segment.spokenText, audioKey });
      }
      await saveJson(alignmentKey, alignment);
      let report = "Создано аудиофрагментов: " + prepared.length + ".\n";
      if (prepared.length) report += prepared.map(x => "• " + x.speaker + " — «" + String(x.text).slice(0, 90) + "»").join("\n") + "\n";
      if (unresolved.length) report += "\nНе назначен голос или не определён говорящий: " + [...new Set(unresolved)].slice(0, 8).join(", ");
      if (excludedWithoutDialogue) report += "\nБез отдельного текста произносимого фрагмента исключено из синтеза: " + excludedWithoutDialogue + ".";
      if (blockedAuthorText) report += "\nФрагментов, не прошедших строгую локальную проверку прямой речи (включая реплики без кавычек), оставлено без синтеза: " + blockedAuthorText + ".";
      if (eligibleRemaining > prepared.length) report += "\nОсталось ещё " + (eligibleRemaining - prepared.length) + " подходящих фрагм. Запусти /generate повторно.";
      if (!prepared.length && !unresolved.length) report += "Нет уверенных пропусков с определённым говорящим для синтеза.";
      report += "\n\nКаждая часть, разделённая авторской ремаркой, сохраняется отдельным файлом и получает собственный таймкод.";
      await send(chatId, report.slice(0, 3900));
      return res.status(200).send("ok");
    }
    if (text === "/align") {
      // A full chapter alignment can exceed Telegram's 60-second webhook deadline.
      // Acknowledge the update first, then continue independently and report via sendMessage.
      res.status(200).send("ok");
      const backgroundTask = (async () => {
        try {
          await send(chatId, "Сопоставляю текст главы с распознанной начиткой…");
          const alignment = await runAlignment(chatId);
          const missing = alignment.missing || [];
          const review = alignment.review || [];
          const speakerStats = alignment.stats || {};
          const speakerSummary = Number(speakerStats.aiSpeakerReviewCount || 0) > 0
            ? "Говорящие: ИИ проверил " + speakerStats.aiSpeakerReviewCount +
              ", подтвердил " + Number(speakerStats.aiSpeakerVerifiedCount || 0) +
              ", оставил без назначения " + Number(speakerStats.aiSpeakerReviewRejectedCount || 0) +
              (Number(speakerStats.aiSpeakerReviewUnavailableCount || 0) > 0
                ? " (проверка недоступна для " + speakerStats.aiSpeakerReviewUnavailableCount + ")" : "") + ".\n"
            : "";
          const header = "Найдено возможных реплик: " + missing.length + ". На проверку: " + review.length + ".\n" +
            speakerSummary + "\n";
          const reportLines = [];
          for (let i = 0; i < missing.length; i++) {
            const item = missing[i];
            const stampValue = Number(item.insertAtMs || (item.segments && item.segments[0] && item.segments[0].insertAtMs));
            const stamp = Number.isFinite(stampValue) ? " около " + (stampValue / 1000).toFixed(1) + " сек." : "";
            const fragments = Array.isArray(item.segments) ? item.segments.map(x => String(x.spokenText || "")).filter(Boolean).join(" … ") : String(item.spokenText || item.text || "");
            reportLines.push((i + 1) + "." + stamp + "\n" +
              String(item.speaker || "Говорящий не определён") + ": " + fragments.slice(0, 320));
          }
          for (let i = 0; i < review.length; i++) {
            reportLines.push("Проверка " + (i + 1) + ": " + String(review[i].text || "").slice(0, 220) + " — " + String(review[i].reason || "").slice(0, 180));
          }
          if (!reportLines.length) reportLines.push("Пропусков не найдено.");
          let report = header;
          for (const line of reportLines) {
            if ((report + line + "\n\n").length > 3400) {
              await send(chatId, report);
              report = "";
            }
            report += line + "\n\n";
          }
          if (report.trim()) await send(chatId, report);
        } catch (error) {
          console.error("Background /align failed:", error);
          await send(chatId, "Не удалось завершить поиск реплик: " + String(error.message || error).slice(0, 700)).catch(() => {});
        }
      })();
      if (typeof vercelWaitUntil === "function") {
        try { vercelWaitUntil(backgroundTask); }
        catch (error) { console.warn("Vercel waitUntil unavailable; background task continues in current runtime:", error.message || error); }
      }
      return;
    }
    if (text === "/help") {
      await send(chatId, "Команды:\n/upload — загрузить большое аудио без нарезки\n/status — проверить распознавание\n/transcript — показать текст и таймкоды\n/align — найти пропущенные фрагменты\n/select 1,3-5 — выбрать реплики для генерации\n/deselect 2,4 — снять выбор\n/fixspeakers — массово исправить говорящих (номер — персонаж, по одной строке)\n/selectall — выбрать все\n/deselectall — снять выбор со всех\n/selection — показать выбранные\n/resetselection — вернуть генерацию всех найденных\n/generate — озвучить выбранные реплики\n/redo номер[.часть] | инструкция — перегенерировать одну фразу с новой подачей\n/speaker found номер | Персонаж — исправить говорящего у найденной реплики\n/speaker review номер | Персонаж — назначить говорящего записи проверки и перенести её в найденные\n/delete found номер или /delete review номер — удалить ошибочную запись из нужного списка\n/listen — прослушать уже созданные фрагменты\n/assemble — проверить и собрать аудиокнигу\n/voices [поиск] — каталог голосов Fish Audio\n/setvoice Персонаж | ID | алиасы — назначить голос\n/characters — список назначений\n/unsetvoice Персонаж — сбросить назначение\n/test — проверить YandexGPT\n/storage_test — проверить хранилище\n\nОтправь аудио, затем текст главы сообщением или файлом .txt.");
      return res.status(200).send("ok");
    }
    if (text === "/status") {
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job) { await send(chatId, "Сначала отправь аудиофайл."); return res.status(200).send("ok"); }
      if (job.status === "done") { await send(chatId, "Распознавание завершено. Слов: " + job.wordCount + ". Выполни /transcript."); return res.status(200).send("ok"); }
      if (job.status === "failed") { await send(chatId, "Ошибка распознавания: " + job.error); return res.status(200).send("ok"); }
      const operation = await getSpeechOperation(job.operationId);
      if (!operation.done) { await send(chatId, "SpeechKit ещё распознаёт аудио. Проверь позже командой /status."); return res.status(200).send("ok"); }
      if (operation.error) {
        job.status = "failed"; job.error = operation.error.message || JSON.stringify(operation.error);
        await saveJson("jobs/" + chatId + "/active.json", job);
        await send(chatId, "SpeechKit вернул ошибку: " + job.error.slice(0, 600));
        return res.status(200).send("ok");
      }
      const speechEvents = await getSpeechResults(job.operationId);
      const transcript = buildTranscript(speechEvents);
      if (!transcript.text && !transcript.words.length) {
        job.resultDebug = { eventCount: speechEvents.length, eventKeys: [...new Set(speechEvents.flatMap(e => Object.keys(e || {})))].slice(0, 20), checkedAt: new Date().toISOString() };
        await saveJson("jobs/" + chatId + "/active.json", job);
        console.error("SpeechKit returned no transcript text", job.resultDebug);
        await send(chatId, "SpeechKit завершил задачу, но в ответе не нашлось распознанного текста. Событий: " + speechEvents.length + ". Поля ответа: " + (job.resultDebug.eventKeys.join(", ") || "нет") + ". Исправление формата ответа уже проверяется; повторно загружать аудио не нужно.");
        return res.status(200).send("ok");
      }
      job.status = "done"; job.wordCount = transcript.words.length;
      job.transcriptKey = "jobs/" + chatId + "/" + job.id + "-transcript.json";
      await saveJson(job.transcriptKey, transcript);
      await saveJson("jobs/" + chatId + "/active.json", job);
      await send(chatId, "Распознавание завершено! Слов: " + job.wordCount + ". Используй /transcript.");
      return res.status(200).send("ok");
    }
    if (text === "/transcript") {
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job || job.status !== "done") { await send(chatId, "Расшифровка ещё не готова. Проверь /status."); return res.status(200).send("ok"); }
      const data = await storageRequest("GET", job.transcriptKey);
      if (!data) throw new Error("Файл расшифровки не найден.");
      const transcript = JSON.parse(data.toString("utf8"));
      const output = transcript.timedText || transcript.text;
      for (let i = 0; i < output.length; i += 3500) await send(chatId, (i === 0 ? "Расшифровка с таймкодами:\n\n" : "") + output.slice(i, i + 3500));
      return res.status(200).send("ok");
    }
    if (text === "/storage_test") {
      const key = "system/connection-check.txt";
      await uploadToYandex(key, Buffer.from("Yandex Object Storage connection OK: " + new Date().toISOString()), "text/plain");
      await send(chatId, "Подключение к Yandex Object Storage работает. Тестовый файл записан: s3://" +
        process.env.YANDEX_STORAGE_BUCKET + "/" + key);
      return res.status(200).send("ok");
    }
    if (text === "/test") {
      await testYandexGPT(chatId);
      return res.status(200).send("ok");
    }

    if (message.document && (message.document.mime_type === "text/plain" || /\.txt$/i.test(message.document.file_name || ""))) {
      const chapterBytes = await downloadTelegramFile(message.document.file_id);
      if (chapterBytes.length > 500000) throw new Error("Текст главы слишком большой (максимум 500 КБ).");
      await uploadToYandex("projects/" + chatId + "/chapter.txt", chapterBytes, "text/plain; charset=utf-8");
      await send(chatId, "Текст главы сохранён (" + chapterBytes.length + " байт). После распознавания аудио выполни /align.");
      return res.status(200).send("ok");
    }
    if (text.length > 300) {
      if (Buffer.byteLength(text, "utf8") > 500000) throw new Error("Текст главы слишком большой (максимум 500 КБ).");
      await uploadToYandex("projects/" + chatId + "/chapter.txt", Buffer.from(text, "utf8"), "text/plain; charset=utf-8");
      await send(chatId, "Текст главы сохранён (" + text.length + " символов). После распознавания аудио выполни /align.");
      return res.status(200).send("ok");
    }

    const audio = getAudio(message);
    if (!audio) {
      if (text) await send(chatId, "Отправь аудиофайл или используй /test для проверки YandexGPT.");
      return res.status(200).send("ok");
    }

    let bytes;
    try {
      bytes = await downloadTelegramFile(audio.fileId);
    } catch (downloadError) {
      if (/(?:20 MB download limit|file is too big|file_too_big)/i.test(String(downloadError.message || downloadError))) {
        await send(chatId, "Этот файл больше лимита Telegram Bot API. Нажми ссылку ниже, чтобы загрузить его целиком без нарезки:\n" + createLargeUploadUrl(chatId));
        return res.status(200).send("ok");
      }
      throw downloadError;
    }
    await send(chatId, "Получила аудио. Сохраняю файл и запускаю распознавание речи…");
    await processUploadedAudio(chatId, bytes, audio.name, audio.type);
    return res.status(200).send("ok");
  } catch (error) {
    console.error("Telegram webhook processing failed:", error);
    await send(chatId, "Не удалось обработать запрос: " + (error.message || "неизвестная ошибка")).catch(() => {});
    return res.status(200).send("ok");
  }
};

module.exports.processUploadedAudio = processUploadedAudio;
module.exports.send = send;
module.exports.getAlignmentSnapshot = getAlignmentSnapshot;
module.exports.previewDeterministicAlignment = previewDeterministicAlignment;
module.exports.runAlignment = runAlignment;
module.exports.__test = { markOrderedInsertionGroups, buildChapterChunks, normalizeAnchorTokens, selectTranscriptWindow, rejectCollidingAlignmentItems, rejectRepeatedDialogueCandidates, deduplicateReviewItems, splitDialogueFromSourceExcerpt, resolveSegmentAnchor, shouldRetryAlignment, makeModerationReview, splitTimedTextLines, formatTimedWords, orderClipsForAssembly, assembleAudioTrack, mediaDuration, ffmpegPath, alignChapterToTranscript, calculateInsertionPauses, validateAssemblyClips, parseModelJson, paragraphForLine, paragraphContextForLine, hasVerifiableLocalEvidence, hasVerifiableContextEvidence, reviewSpeakerAttributionsWithAi };
module.exports.saveChapterText = saveChapterText;
module.exports.saveVoiceAssignments = saveVoiceAssignments;
module.exports.processUploadedAudio = processUploadedAudio;
module.exports.refreshTranscription = refreshTranscription;
module.exports.runChatGptAlignment = runChatGptAlignment;
module.exports.confirmChatGptDialogue = confirmChatGptDialogue;
module.exports.acceptChatGptReview = acceptChatGptReview;
module.exports.getMcpJobSnapshot = getMcpJobSnapshot;
module.exports.runMcpCommand = runMcpCommand;
module.exports.runAssembly = runAssembly;
module.exports.readObject = readObject;
module.exports.config = { maxDuration: 300 };
