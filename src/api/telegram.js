const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { createUploadToken } = require("../upload-auth");
const { alignChapterToTranscript, extractChapterDialogue } = require("../dialogue-aligner");
const { mergeDualAlignmentResults } = require("../dual-consensus");
const { buildChapterChunks } = require("../chapter-chunks");
const { markOrderedInsertionGroups } = require("../insertion-groups");
const { buildTranscriptAnchorIndex, findTranscriptWindow } = require("../transcript-window");
const { parseSelectionSpec, applySelection, setAllSelection, resetSelection } = require("../dialogue-selection");
const { parseSpeakerCorrections, applySpeakerCorrections } = require("../speaker-corrections");
const { calculateInsertionPauses, validateAssemblyClips } = require("../assembly-quality");
const { buildDialogueOnlyReview, listItemsNeedingVoice, assignLineVoice, approveDialogueItems, assertDialogueReviewReady, addDialogueLine } = require("../dialogue-review");
const { adaptTtcDialogue } = require("../ttc-dialogue-adapter");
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
  if (!response.ok || !data.ok) throw new Error("Telegram API " + method + " failed: " + response.status);
  return data.result;
}

const BOT_KEYBOARD = {
  keyboard: [
    [{ text: "Проверка" }, { text: "Расшифровка" }],
    [{ text: "Поиск реплик" }, { text: "Генерация" }],
    [{ text: "Прослушивание" }, { text: "Сборка" }],
    [{ text: "Голоса" }, { text: "Назначить голоса" }],
    [{ text: "Большое аудио" }, { text: "Помощь" }]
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
  { command: "dialogue", description: "Выделить диалоги из текста главы без аудио" },
  { command: "pendingvoices", description: "Показать реплики без назначенного голоса" },
  { command: "voices", description: "Показать каталог голосов Fish Audio" },
  { command: "setvoice", description: "Назначить голос персонажу или одной реплике" },
  { command: "setlinevoice", description: "Назначить голос одной реплике" },
  { command: "select", description: "Выбрать реплики для генерации" },
  { command: "fixspeakers", description: "Массово исправить говорящих" },
  { command: "deselect", description: "Снять выбор с реплик" },
  { command: "selectall", description: "Выбрать все реплики" },
  { command: "deselectall", description: "Снять выбор со всех" },
  { command: "selection", description: "Показать выбранные реплики" },
  { command: "resetselection", description: "Сбросить выбор реплик" },
  { command: "generate", description: "Сгенерировать реплики" },
  { command: "redo", description: "Перегенерировать одну реплику с новой подачей" },
  { command: "listen", description: "Прослушать готовые фрагменты" },
  { command: "assemble", description: "Собрать одобренные диалоги" },
  { command: "approve", description: "Одобрить прослушанную реплику" },
  { command: "approveall", description: "Одобрить все прослушанные реплики" },
  { command: "reviewdone", description: "Подтвердить проверку спорных фрагментов" },
  { command: "adddialogue", description: "Добавить пропущенную реплику вручную" },
  { command: "characters", description: "Посмотреть назначенные голоса" },
  { command: "help", description: "Показать справку" }
];
async function send(chatId, text) {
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

async function extractChapterWithTtc(source) {
  const baseUrl = String(process.env.DIALOGUE_ENGINE_URL || "").replace(/\/+$/, "");
  if (!baseUrl) return extractChapterDialogue(source);
  let lastError = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await fetch(baseUrl + "/extract", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: source }),
        signal: AbortSignal.timeout(60000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error("TTC engine returned " + response.status + ": " + String(payload.error || "").slice(0, 300));
      return adaptTtcDialogue(source, payload, extractChapterDialogue);
    } catch (error) {
      lastError = error;
      if (error?.name === "AbortError" || /TTC engine returned/.test(String(error.message || error))) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  throw new Error("Russian dialogue engine is not ready: " + String(lastError?.message || lastError || "connection timeout"));
}

async function saveAndAnalyzeChapter(chatId, chapterText, persistSource = true) {
  const source = String(chapterText || "").replace(/^\uFEFF/u, "").replace(/\u0000/gu, "").trim();
  if (!source) throw new Error("Файл главы пустой. Отправь текст в UTF-8.");
  if (Buffer.byteLength(source, "utf8") > 500000) throw new Error("Текст главы слишком большой (максимум 500 КБ).");
  if (persistSource) {
    await uploadToYandex("projects/" + chatId + "/chapter.txt", Buffer.from(source, "utf8"), "text/plain; charset=utf-8");
  }
  const parsed = await extractChapterWithTtc(source);
  const result = buildDialogueOnlyReview(source, () => parsed);
  const dialogueReview = {
    mode: "dialogue-only",
    createdAt: new Date().toISOString(),
    sourceChars: source.length,
    missing: result.items,
    review: result.review,
    inventoryCoverage: result.inventoryCoverage,
    reviewChecked: result.review.length === 0
  };
  await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
  const assignments = await getVoiceAssignments(chatId);
  const pending = listItemsNeedingVoice(result.items, assignments, findCharacterVoice);
  const pendingNumbers = new Set(pending.map(item => item.number));
  const assignedLines = result.items.filter(item => !pendingNumbers.has(item.number)).map(item =>
    item.number + ". " + (item.speaker || item.suggestedSpeaker || "Говорящий не определён") +
    "\nПодача: " + item.deliveryDirection + "\n" + item.spokenText
  );
  const pendingLines = result.items.filter(item => pendingNumbers.has(item.number)).map(item =>
    item.number + ". " + (item.speaker || item.suggestedSpeaker || "Говорящий не определён") +
    " — назначить/проверить голос" +
    "\nПодача: " + item.deliveryDirection + "\n" + item.spokenText
  );
  const reviewLines = result.review.map((item, index) =>
    "ПРОВЕРКА " + (index + 1) + ". " + item.text + "\nПричина: " + item.reason
  );
  const allLines = [
    "Глава принята. Реплик: " + result.items.length +
      ". Голос уже назначен: " + assignedLines.length +
      ". Требуют назначения: " + pendingLines.length +
      ". Фрагментов для ручной проверки: " + result.review.length + ".",
    "РЕПЛИКИ С НАЗНАЧЕННЫМ ГОЛОСОМ",
    ...(assignedLines.length ? assignedLines : ["Пока нет."]),
    "РЕПЛИКИ БЕЗ НАЗНАЧЕННОГО ГОЛОСА",
    ...(pendingLines.length ? pendingLines : ["Нет."]),
    ...reviewLines
  ];
  let chunk = "";
  for (const line of allLines) {
    const next = (chunk ? chunk + "\n\n" : "") + line;
    if (next.length > 3500 && chunk) { await send(chatId, chunk); chunk = line; }
    else chunk = next;
  }
  if (chunk) await send(chatId, chunk);
  if (result.items.length) {
    await send(chatId, "Следующий шаг: «Назначить голоса». Каталог: /voices. После назначения — /generate. Прослушай файлы, затем /approve N или /approveall. Исправить одну реплику: /redo N | новая подача.");
  } else if (result.review.length) {
    await send(chatId, "Автоматически подтверждённых реплик нет. Проверь фрагменты выше; ничего не будет озвучено автоматически.");
  } else {
    await send(chatId, "Реплики не найдены. Проверь оформление диалогов в главе.");
  }
  return dialogueReview;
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
  const host = process.env.RAILWAY_PUBLIC_DOMAIN || "audiobook-dialogue-bot-production.up.railway.app";
  const token = createUploadToken(chatId, process.env.TELEGRAM_WEBHOOK_SECRET);
  return "https://" + host + "/upload?token=" + encodeURIComponent(token);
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
    const window = findTranscriptWindow(chunk.text, transcriptAnchorIndex);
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

async function assembleDialogueOnlyClips(chatId, dialogueReview) {
  if (!ffmpegPath) throw new Error("FFmpeg недоступен: сборка аудио не настроена.");
  assertDialogueReviewReady(dialogueReview);
  const allSegments = (dialogueReview.missing || []).flatMap(item =>
    (Array.isArray(item.segments) ? item.segments : []).map(segment => ({ item, segment }))
  );
  const clips = allSegments.map(({ item, segment }) => ({ audioKey: segment.audioKey, speaker: item.speaker || "Говорящий" }));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dialogue-only-"));
  try {
    const listPath = path.join(directory, "concat.txt");
    const outputPath = path.join(directory, "assembled.mp3");
    const list = [];
    for (let index = 0; index < clips.length; index++) {
      const bytes = await storageRequest("GET", clips[index].audioKey);
      if (!bytes || !bytes.length) throw new Error("Не найден аудиофайл для реплики " + (index + 1) + ".");
      const clipPath = path.join(directory, String(index).padStart(4, "0") + ".mp3");
      await fs.writeFile(clipPath, bytes);
      list.push("file '" + clipPath.replace(/'/g, "'\\''") + "'");
    }
    await fs.writeFile(listPath, list.join("\n") + "\n", "utf8");
    await execFileAsync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listPath, "-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100", "-ac", "2", outputPath]);
    const output = await fs.readFile(outputPath);
    if (!output.length) throw new Error("FFmpeg создал пустой файл диалогов.");
    const key = "dialogue-only/" + chatId + "/assembled-" + Date.now() + ".mp3";
    await uploadToYandex(key, output, "audio/mpeg");
    dialogueReview.assembledAudioKey = key;
    dialogueReview.assembledAt = new Date().toISOString();
    await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
    return { key, count: clips.length, bytes: output.length };
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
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
  if (issues.length) {
    const detail = issues.slice(0, 25).map(x => "• " + x).join("\n");
    await send(chatId, "Сборку не начинаю: проверка нашла " + issues.length +
      " проблем. Ничего не пропущено молча.\n\n" + detail +
      (issues.length > 25 ? "\n…и ещё " + (issues.length - 25) : "") +
      "\n\nИсправь недостающие фрагменты и снова отправь /assemble.");
    return;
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
}



async function buildDeterministicAlignment(chatId) {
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
  const alignment = alignChapterToTranscript(chapter, words, { maxCells: 50000000 });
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

  alignment.method = "deterministic-lcs-v1";
  alignment.stats = {
    ...alignment.stats,
    sourceTextWords: chapterWordCount,
    transcriptWords: transcriptWordCount,
    chapterTranscriptRatio: Number(chapterTranscriptRatio.toFixed(3))
  };
  alignment.createdAt = new Date().toISOString();
  alignment.jobId = job.id;
  alignment.chunkCount = 1;
  return { job, chapter, transcript, parsed, alignment };
}

async function runAlignment(chatId) {
  // Safe default: use the existing full-sequence deterministic alignment.
  // Do not call paid YandexGPT during ordinary /align runs. The dual-consensus
  // experiment is intentionally disabled until it can reduce review noise
  // without merging both engines' entire review queues.
  const result = await buildDeterministicAlignment(chatId);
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

module.exports = async (req, res) => {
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
      "Назначить голоса": "/pendingvoices",
      "Большое аудио": "/upload",
      "Помощь": "/help"
    };
    const text = buttonCommands[incomingText] || incomingText;
    if (text === "/start" || text.startsWith("/start ")) {
      await configureBotCommands();
      await send(chatId,
        "Привет! Я помощник для монтажа аудиокниг.\n\n" +
        "Отправь аудио до 20 МБ прямо в чат. Для больших файлов используй /upload — откроется защищённая страница загрузки без ручной нарезки.\n" +
        "Затем отправь полный текст главы файлом .txt или сообщением. Для нового режима без аудиодорожки выполни /dialogue — бот выделит реплики и позволит назначить голоса. Основные шаги доступны кнопками внизу.\n\n" +
        "/upload — загрузить большое аудио\n/test — проверить YandexGPT\n/storage_test — проверить хранилище");
      return res.status(200).send("ok");
    }
    if (text === "/dialogue") {
      const chapterBytes = await storageRequest("GET", "projects/" + chatId + "/chapter.txt");
      if (!chapterBytes) throw new Error("Сначала отправь полный текст главы файлом .txt или сообщением.");
      await saveAndAnalyzeChapter(chatId, chapterBytes.toString("utf8"), false);
      return res.status(200).send("ok");
    }
    if (text === "/pendingvoices") {
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (!dialogueReview || !Array.isArray(dialogueReview.missing)) {
        await send(chatId, "Сначала отправь текст главы и выполни /dialogue.");
        return res.status(200).send("ok");
      }
      const assignments = await getVoiceAssignments(chatId);
      const pending = listItemsNeedingVoice(dialogueReview.missing, assignments, findCharacterVoice);
      if (!pending.length) {
        await send(chatId, "У всех реплик уже есть назначенный голос. Список можно проверить через /dialogue.");
        return res.status(200).send("ok");
      }
      const report = pending.map(item =>
        item.number + ". " + item.speaker + "\n" + item.text.slice(0, 220)
      ).join("\n\n");
      await send(chatId, "Реплики, которым нужно назначить голос: " + pending.length +
        "\n\nОткрой каталог командой /voices, затем назначай: " +
        "/setlinevoice номер | имя персонажа | номер_голоса_из_каталога.\n\n" +
        report.slice(0, 3300));
      return res.status(200).send("ok");
    }

    const addDialogueMatch = text.match(/^\/adddialogue(?:@\w+)?\s+(\d+)\s*\|\s*([^|]+)\|\s*([\s\S]+)$/i);
    if (addDialogueMatch) {
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (!dialogueReview || !Array.isArray(dialogueReview.missing) || !Array.isArray(dialogueReview.review)) {
        throw new Error("Сначала отправь главу и запусти разбор.");
      }
      const added = addDialogueLine(
        dialogueReview.missing,
        dialogueReview.review,
        Number(addDialogueMatch[1]),
        addDialogueMatch[2],
        addDialogueMatch[3]
      );
      dialogueReview.reviewChecked = dialogueReview.review.length === 0;
      await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
      await send(chatId, "Добавил пропущенную реплику под номером " + added.number +
        ". Говорящий: " + (added.speaker || "не определён") +
        ". Теперь назначь голос через /setvoice " + added.number + " | имя | ID.");
      return res.status(200).send("ok");
    }

    if (text === "/reviewdone") {
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (!dialogueReview || !Array.isArray(dialogueReview.review)) throw new Error("Сначала отправь главу и запусти разбор.");
      dialogueReview.reviewChecked = true;
      dialogueReview.reviewCheckedAt = new Date().toISOString();
      await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
      await send(chatId, "Ручная проверка спорных фрагментов отмечена. Можно продолжать.");
      return res.status(200).send("ok");
    }
    if (/^\/approve(?:all|@\w+)?(?:\s|$)/i.test(text)) {
      const all = /^\/approveall(?:@\w+)?$/i.test(text);
      const number = all ? null : Number(text.replace(/^\/approve(?:@\w+)?\s*/i, "").trim());
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (!dialogueReview || !Array.isArray(dialogueReview.missing)) throw new Error("Сначала отправь главу и запусти разбор.");
      const approved = approveDialogueItems(dialogueReview.missing, number);
      await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
      await send(chatId, all ? "Одобрены все готовые аудиофрагменты: " + approved.length + "." : "Одобрен аудиофрагмент реплики " + number + ".");
      return res.status(200).send("ok");
    }
    if (/^\/voices(?:@\w+)?(?:\s|$)/i.test(text)) {
      const apiKey = process.env.FISH_API_KEY;
      if (!apiKey) throw new Error("Не задан FISH_API_KEY. Каталог Fish Audio недоступен.");
      const query = text.replace(/^\/voices(?:@\w+)?\s*/i, "").trim();
      const params = new URLSearchParams({ self: "true", page_size: "50", page_number: "1", sort_by: "created_at" });
      if (query) params.set("title", query);
      const response = await fetch("https://api.fish.audio/model?" + params.toString(), {
        headers: { "Authorization": "Bearer " + apiKey }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error("Не удалось получить каталог Fish Audio (" + response.status + "): " +
        String(data.message || "ошибка API").slice(0, 180));
      const voices = (Array.isArray(data.items) ? data.items : [])
        .filter(item => item && (item._id || item.id))
        .map(item => ({ referenceId: String(item._id || item.id), voiceTitle: String(item.title || item.name || "Без названия"), state: item.state || "unknown" }));
      await saveJson("voices/" + chatId + "/catalog.json", voices);
      if (!voices.length) {
        await send(chatId, query ? "В твоём каталоге не найдено голосов по запросу «" + query + "»." : "В личном каталоге Fish Audio пока не найдено голосов.");
        return res.status(200).send("ok");
      }
      const report = voices.map((voice, index) =>
        (index + 1) + ". " + voice.voiceTitle + " [" + voice.state + "]\nID: " + voice.referenceId
      ).join("\n\n");
      await send(chatId, "Твои голоса Fish Audio (" + voices.length + "):\n\n" +
        report.slice(0, 3400) +
        "\n\nЧтобы назначить голос одной реплике: /setvoice 14 | Неизвестная девушка | 3");
      return res.status(200).send("ok");
    }
    if (/^\/setlinevoice(?:@\w+)?(?:\s|$)/i.test(text)) {
      const parts = text.replace(/^\/setlinevoice(?:@\w+)?\s*/i, "").split("|").map(value => value.trim());
      const lineNumber = Number(parts[0]);
      const speaker = parts[1];
      const voiceSelector = parts[2];
      if (!Number.isInteger(lineNumber) || lineNumber < 1 || !speaker || !voiceSelector) {
        await send(chatId, "Формат: /setlinevoice номер | имя персонажа | номер голоса из /voices или Fish Audio ID");
        return res.status(200).send("ok");
      }
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (!dialogueReview || !Array.isArray(dialogueReview.missing)) throw new Error("Сначала отправь текст главы и выполни /dialogue.");
      const catalog = await readJson("voices/" + chatId + "/catalog.json") || [];
      const voiceIndex = Number(voiceSelector);
      if (/^\d+$/.test(voiceSelector) && (!Number.isInteger(voiceIndex) || voiceIndex < 1 || voiceIndex > catalog.length)) {
        throw new Error("Такого номера нет в последнем каталоге /voices. Обнови каталог или укажи Fish Audio ID.");
      }
      const voice = Number.isInteger(voiceIndex) && voiceIndex >= 1 && voiceIndex <= catalog.length
        ? catalog[voiceIndex - 1]
        : { referenceId: voiceSelector, voiceTitle: voiceSelector };
      assignLineVoice(dialogueReview.missing, lineNumber, speaker, voice);
      await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
      const pending = listItemsNeedingVoice(dialogueReview.missing, await getVoiceAssignments(chatId), findCharacterVoice);
      await send(chatId, "Голос назначен только реплике " + lineNumber +
        ".\nГоворящий: " + speaker + "\nГолос: " + (voice.voiceTitle || voice.referenceId) +
        "\nОсталось реплик без голоса: " + pending.length + ".");
      return res.status(200).send("ok");
    }
    if (text === "/upload") {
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
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (dialogueReview && dialogueReview.mode === "dialogue-only") {
        const itemIndex = Number(match[1]) - 1;
        const item = dialogueReview.missing[itemIndex];
        if (!item) throw new Error("Реплика " + match[1] + " не найдена.");
        const segments = Array.isArray(item.segments) ? item.segments : [];
        const segmentIndex = match[2] ? Number(match[2]) - 1 : 0;
        const segment = segments[segmentIndex];
        if (!segment || !String(segment.spokenText || "").trim()) throw new Error("Часть реплики не найдена.");
        const assignments = await getVoiceAssignments(chatId);
        const override = segment.voiceOverride || item.voiceOverride;
        const voice = override?.referenceId
          ? { referenceId: override.referenceId, voiceTitle: override.voiceTitle || override.referenceId }
          : findCharacterVoice(assignments, item.speaker);
        if (!voice?.referenceId) throw new Error("Для этой реплики не назначен голос. Сначала выполни /setlinevoice.");
        const direction = [segment.deliveryDirection || item.deliveryDirection, "Новая подача по просьбе пользователя: " + directionNote].filter(Boolean).join(". ");
        await send(chatId, "Перегенерирую только реплику " + match[1] + ". Остальные фрагменты не меняю.");
        const audio = await synthesizeFish(String(segment.spokenText).trim(), voice.referenceId, direction);
        const audioKey = "dialogue-only/" + chatId + "/clips/" +
          String(itemIndex + 1).padStart(4, "0") + "-" +
          String(segmentIndex + 1).padStart(2, "0") + "-redo-" + Date.now() + ".mp3";
        await uploadToYandex(audioKey, audio, "audio/mpeg");
        segment.audioKey = audioKey;
        segment.voiceTitle = voice.voiceTitle || voice.referenceId;
        segment.deliveryDirection = direction;
        segment.approved = false;
        segment.redoHistory = [...(segment.redoHistory || []), { directionNote, audioKey, createdAt: new Date().toISOString() }].slice(-10);
        await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
        await sendAudio(chatId, audioKey, "Новая версия — реплика " + match[1], item.speaker || "Персонаж");
        await send(chatId, "Новая версия готова. После прослушивания одобри её командой /approve " + match[1] + ".");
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
        await send(chatId, "Формат: /setspeaker номер_реплики | Персонаж\nНапример: /setspeaker 14 | Мальсибер");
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
        await send(chatId, "Формат: /acceptreview номер_проверки | Персонаж\nНапример: /acceptreview 1 | Мальсибер | 560.0 (время в секундах, если таймкода нет)");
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
    if (/^\/setvoice(?:@\w+)?\s+\d+\s*\|/i.test(text)) {
      const parts = text.replace(/^\/setvoice(?:@\w+)?\s*/i, "").split("|").map(value => value.trim());
      const lineNumber = Number(parts[0]);
      const speaker = parts[1];
      const voiceSelector = parts[2];
      if (!Number.isInteger(lineNumber) || lineNumber < 1 || !speaker || !voiceSelector) {
        throw new Error("Формат для одной реплики: /setvoice 14 | Неизвестная девушка | ID_голоса.");
      }
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (!dialogueReview || !Array.isArray(dialogueReview.missing)) throw new Error("Сначала отправь текст главы.");
      const catalog = await readJson("voices/" + chatId + "/catalog.json") || [];
      const voiceIndex = Number(voiceSelector);
      if (/^\d+$/.test(voiceSelector) && (!Number.isInteger(voiceIndex) || voiceIndex < 1 || voiceIndex > catalog.length)) {
        throw new Error("Такого номера нет в последнем каталоге /voices. Обнови каталог или укажи Fish Audio ID.");
      }
      const voice = /^\d+$/.test(voiceSelector)
        ? catalog[voiceIndex - 1]
        : { referenceId: voiceSelector, voiceTitle: voiceSelector };
      assignLineVoice(dialogueReview.missing, lineNumber, speaker, voice);
      await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
      await send(chatId, "Голос назначен только реплике " + lineNumber + ": " + speaker + ". Остальные назначения не изменены.");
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
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (dialogueReview && dialogueReview.mode === "dialogue-only") {
        const clips = [];
        for (let i = 0; i < dialogueReview.missing.length; i++) {
          const item = dialogueReview.missing[i];
          for (let j = 0; j < (item.segments || []).length; j++) {
            const segment = item.segments[j];
            if (segment.audioKey) clips.push({ item, segment, label: "Реплика " + (i + 1) });
          }
        }
        if (!clips.length) throw new Error("Аудиофрагменты ещё не созданы. Сначала выполни /generate.");
        for (const clip of clips) await sendAudio(chatId, clip.segment.audioKey, clip.label, clip.item.speaker || "Неизвестный персонаж");
        await send(chatId, "Отправлено отдельных аудиофайлов: " + clips.length + ". После проверки используй /assemble.");
        return res.status(200).send("ok");
      }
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
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (dialogueReview && dialogueReview.mode === "dialogue-only") {
        const assembled = await assembleDialogueOnlyClips(chatId, dialogueReview);
        await send(chatId, "Собрано реплик: " + assembled.count + ". Итоговый файл отправляю.");
        await sendAudio(chatId, assembled.key, "Собранные диалоги", "Audiobook dialogue");
        return res.status(200).send("ok");
      }
      await runAssembly(chatId);
      return res.status(200).send("ok");
    }
    if (text === "/generate") {
      const dialogueReview = await readJson("dialogue-only/" + chatId + "/active.json");
      if (dialogueReview && dialogueReview.mode === "dialogue-only") {
        const assignments = await getVoiceAssignments(chatId);
        const candidates = [];
        const unresolved = [];
        for (let itemIndex = 0; itemIndex < dialogueReview.missing.length; itemIndex++) {
          const item = dialogueReview.missing[itemIndex];
          for (let segmentIndex = 0; segmentIndex < (item.segments || []).length; segmentIndex++) {
            const segment = item.segments[segmentIndex];
            if (segment.audioKey) continue;
            const override = segment.voiceOverride || item.voiceOverride;
            const voice = override && override.referenceId
              ? { referenceId: override.referenceId, voiceTitle: override.voiceTitle || override.referenceId }
              : findCharacterVoice(assignments, item.speaker);
            if (!voice || !voice.referenceId) {
              unresolved.push(itemIndex + 1);
              continue;
            }
            candidates.push({ item, segment, itemIndex, segmentIndex, voice });
          }
        }
        const batch = candidates.slice(0, 5);
        const prepared = [];
        for (const entry of batch) {
          const audio = await synthesizeFish(String(entry.segment.spokenText).trim(), entry.voice.referenceId,
            entry.segment.deliveryDirection || entry.item.deliveryDirection);
          const key = "dialogue-only/" + chatId + "/clips/" +
            String(entry.itemIndex + 1).padStart(4, "0") + "-" +
            String(entry.segmentIndex + 1).padStart(2, "0") + ".mp3";
          await uploadToYandex(key, audio, "audio/mpeg");
          entry.segment.audioKey = key;
          entry.segment.voiceTitle = entry.voice.voiceTitle || entry.voice.referenceId;
          await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
        prepared.push(entry.itemIndex + 1);
        }
        await saveJson("dialogue-only/" + chatId + "/active.json", dialogueReview);
        const remaining = candidates.length - prepared.length;
        let report = "Создано отдельных аудиофайлов: " + prepared.length + ".";
        if (prepared.length) report += "\\nРеплики: " + prepared.join(", ") + ".";
        if (unresolved.length) report += "\\nБез голоса: " + [...new Set(unresolved)].join(", ") + ". Назначь голоса и повтори /generate.";
        if (remaining > 0) report += "\\nОсталось создать: " + remaining + ". Повтори /generate для следующей партии.";
        if (!prepared.length && !unresolved.length) report += "\\nВсе реплики уже озвучены.";
        report += "\\nПрослушать: /listen. Собрать в один файл: /assemble.";
        await send(chatId, report);
        return res.status(200).send("ok");
      }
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
      void (async () => {
        try {
          await send(chatId, "Сопоставляю текст главы с распознанной начиткой…");
          const alignment = await runAlignment(chatId);
          const missing = alignment.missing || [];
          const review = alignment.review || [];
          const header = "Найдено возможных реплик: " + missing.length + ". На проверку: " + review.length + ".\n\n";
          const reportLines = [];
          for (let i = 0; i < missing.length; i++) {
            const item = missing[i];
            const stampValue = Number(item.insertAtMs || (item.segments && item.segments[0] && item.segments[0].insertAtMs));
            const stamp = Number.isFinite(stampValue) ? " около " + (stampValue / 1000).toFixed(1) + " сек." : "";
            const fragments = Array.isArray(item.segments) ? item.segments.map(x => String(x.spokenText || "")).filter(Boolean).join(" … ") : String(item.spokenText || item.text || "");
            reportLines.push((i + 1) + "." + stamp + "\n" +
              String(item.speaker || "Говорящий не определён") + ": " + fragments.slice(0, 420));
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
      return;
    }
    if (text === "/help") {
      await send(chatId, "Команды:\n/dialogue — выделить реплики из текста главы без аудио\n/pendingvoices — список реплик без голоса\n/voices [поиск] — каталог твоих голосов Fish Audio\n/setlinevoice номер | имя | номер_голоса — назначить голос конкретной реплике\n/upload — загрузить большое аудио без нарезки\n/status — проверить распознавание\n/transcript — показать текст и таймкоды\n/align — найти пропущенные фрагменты\n/select 1,3-5 — выбрать реплики для генерации\n/deselect 2,4 — снять выбор\n/fixspeakers — массово исправить говорящих (номер — персонаж, по одной строке)\n/selectall — выбрать все\n/deselectall — снять выбор со всех\n/selection — показать выбранные\n/resetselection — вернуть генерацию всех найденных\n/generate — озвучить выбранные реплики\n/redo номер[.часть] | инструкция — перегенерировать одну фразу с новой подачей\n/acceptreview номер | Персонаж — принять реплику из проверки с известным говорящим\n/listen — прослушать уже созданные фрагменты\n/assemble — собрать одобренные диалоги\n/approve N или /approveall — одобрить прослушанные файлы\n/reviewdone — подтвердить проверку спорных фрагментов\n/adddialogue N | speaker | exact text — добавить пропущенную реплику\n/voices [поиск] — каталог голосов Fish Audio\n/setvoice Персонаж | ID | алиасы — назначить голос\n/characters — список назначений\n/unsetvoice Персонаж — сбросить назначение\n/test — проверить YandexGPT\n/storage_test — проверить хранилище\n\nОтправь аудио, затем текст главы сообщением или файлом .txt.");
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
      await saveAndAnalyzeChapter(chatId, chapterBytes.toString("utf8"), true);
      return res.status(200).send("ok");
    }
    const looksLikeChapter = text.length >= 80 || /[—–«»„“”]/u.test(text);
    if (!getAudio(message) && text && !text.startsWith("/") && looksLikeChapter) {
      await saveAndAnalyzeChapter(chatId, text, true);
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
      if (/20 MB download limit/i.test(String(downloadError.message || downloadError))) {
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
module.exports.getAlignmentSnapshot = getAlignmentSnapshot;
module.exports.previewDeterministicAlignment = previewDeterministicAlignment;
module.exports.runAlignment = runAlignment;
module.exports.__test = { markOrderedInsertionGroups, buildChapterChunks, normalizeAnchorTokens, selectTranscriptWindow, rejectCollidingAlignmentItems, rejectRepeatedDialogueCandidates, deduplicateReviewItems, splitDialogueFromSourceExcerpt, resolveSegmentAnchor, shouldRetryAlignment, makeModerationReview, splitTimedTextLines, formatTimedWords, orderClipsForAssembly, assembleAudioTrack, mediaDuration, ffmpegPath, alignChapterToTranscript, calculateInsertionPauses, validateAssemblyClips };
module.exports.config = { maxDuration: 300 };
