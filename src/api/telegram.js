const crypto = require("crypto");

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

async function send(chatId, text) {
  return telegramCall("sendMessage", { chat_id: chatId, text: String(text).slice(0, 4000) });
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
async function fishRequest(path) {
  const key = process.env.FISH_API_KEY;
  if (!key) throw new Error("Не задан FISH_API_KEY в Vercel Production.");
  const response = await fetch("https://api.fish.audio" + path, {
    headers: { "Authorization": "Bearer " + key, "Accept": "application/json" }
  });
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch (_) {}
  if (!response.ok) {
    const message = data.message || data.detail || data.error || raw.slice(0, 250);
    throw new Error("Fish Audio API (" + response.status + "): " + String(message).slice(0, 350));
  }
  return data;
}
async function listFishVoices(query, page) {
  const params = new URLSearchParams({ page_size: "8", page_number: String(page || 1), sort_by: "score" });
  if (query) params.set("title", query);
  return fishRequest("/model?" + params.toString());
}
async function synthesizeFish(text, referenceId) {
  const key = process.env.FISH_API_KEY;
  if (!key) throw new Error("Не задан FISH_API_KEY в Vercel Production.");
  const response = await fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + key,
      "Content-Type": "application/json",
      "model": "s3-pro-free"
    },
    body: JSON.stringify({ text, reference_id: referenceId, format: "mp3", mp3_bitrate: 128 })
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
  const response = await fetch("https://stt.api.cloud.yandex.net/stt/v3/getRecognition?operationId=" + encodeURIComponent(operationId), {
    headers: { "Authorization": "Api-Key " + process.env.YANDEX_API_KEY, "x-folder-id": process.env.YANDEX_FOLDER_ID }
  });
  const raw = await response.text();
  if (!response.ok) throw new Error("SpeechKit results failed (" + response.status + "): " + raw.slice(0, 250));
  return raw.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch (_) { return null; } }).filter(Boolean);
}
function buildTranscript(events) {
  const refinements = events.filter(e => e.finalRefinement?.normalizedText?.alternatives?.length);
  const finals = events.filter(e => e.final?.alternatives?.length);
  const source = refinements.length ? refinements : finals;
  const words = [];
  const seen = new Set();
  for (const event of source) {
    const alt = refinements.length ? event.finalRefinement.normalizedText.alternatives[0] : event.final.alternatives[0];
    for (const w of (alt.words || [])) {
      const item = { text: w.text, startMs: Number(w.startTimeMs || 0), endMs: Number(w.endTimeMs || 0) };
      const key = item.startMs + ":" + item.endMs + ":" + item.text;
      if (!seen.has(key)) { seen.add(key); words.push(item); }
    }
  }
  words.sort((a,b) => a.startMs - b.startMs);
  const text = source.map(e => {
    const a = refinements.length ? e.finalRefinement.normalizedText.alternatives[0] : e.final.alternatives[0];
    return a.text || "";
  }).filter(Boolean).join(" ").replace(/\s+/g, " ").trim() || words.map(w => w.text).join(" ");
  const timedText = words.map(w => "[" + (w.startMs / 1000).toFixed(3) + "s] " + w.text).join("\n");
  return { text, words, timedText, eventsCount: events.length };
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

async function testYandexGPT(chatId) {
  const key = process.env.YANDEX_API_KEY;
  const folder = process.env.YANDEX_FOLDER_ID;
  if (!key || !folder) throw new Error("YANDEX_API_KEY or YANDEX_FOLDER_ID is missing");
  const response = await fetch(YANDEX_GPT, {
    method: "POST",
    headers: { "content-type": "application/json", "Authorization": "Api-Key " + key },
    body: JSON.stringify({
      modelUri: "gpt://" + folder + "/yandexgpt-5.1",
      completionOptions: { stream: false, temperature: 0.1, maxTokens: "80" },
      messages: [{ role: "user", text: "Ответь одним словом: работает." }]
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("YandexGPT request failed: " + response.status + " " + JSON.stringify(data).slice(0, 500));
  const answer = data.choices?.[0]?.message?.text || "YandexGPT ответил, но текст не найден.";
  await send(chatId, "YandexGPT подключён. Ответ: " + answer);
}


async function runAlignment(chatId) {
  const chapterBytes = await storageRequest("GET", "projects/" + chatId + "/chapter.txt");
  if (!chapterBytes) throw new Error("Сначала отправь полный текст главы файлом .txt или сообщением.");
  const job = await readJson("jobs/" + chatId + "/active.json");
  if (!job || job.status !== "done" || !job.transcriptKey) throw new Error("Сначала дождись распознавания аудио: команда /status.");
  const transcriptBytes = await storageRequest("GET", job.transcriptKey);
  if (!transcriptBytes) throw new Error("Файл расшифровки не найден.");
  const chapter = chapterBytes.toString("utf8");
  const transcript = JSON.parse(transcriptBytes.toString("utf8"));
  if (chapter.length > 24000 || transcript.text.length > 24000) {
    throw new Error("Для первого сравнения текст должен быть не длиннее 24 000 символов. Разбей главу на части.");
  }
  const prompt = [
    "Ты редактор аудиокниг. Сопоставь полный текст главы с транскриптом начитки, в которой некоторые реплики персонажей пропущены.",
    "Найди только фрагменты исходной главы, которые отсутствуют в начитке. Не считай различия пунктуации, регистра, сокращений и близкие ASR-ошибки пропусками.",
    "Не добавляй авторский текст, который невозможно уверенно классифицировать как произносимую реплику. Сохраняй точный текст пропущенного фрагмента.",
    "Для каждого пропуска укажи короткую дословную цитату предыдущих и следующих произнесённых слов из транскрипта, ближайший startMs следующего слова и confidence от 0 до 1.",
    "Для каждой пропущенной реплики определи говорящего по контексту диалога и укажи speaker — имя персонажа так, как оно встречается в главе. Если говорящего нельзя определить уверенно, поставь speaker:null и добавь элемент в review.",
    "Отделяй мысли персонажа и авторское повествование от реплик, которые действительно произносятся вслух. Не назначай говорящего по догадке.",
    "Если место, сам пропуск или говорящий неуверенные, добавь в review, не выдавай это за подтверждённый пропуск.",
    "Верни только JSON: {\"missing\":[{\"text\":\"...\",\"speaker\":\"...\",\"after\":\"...\",\"before\":\"...\",\"insertAtMs\":12345,\"confidence\":0.95,\"reason\":\"...\"}],\"review\":[{\"text\":\"...\",\"reason\":\"...\"}]}",
    "\nИСХОДНАЯ ГЛАВА:\n" + chapter,
    "\nТРАНСКРИПТ С ТАЙМКОДАМИ:\n" + (transcript.timedText || transcript.text)
  ].join("\n");
  const response = await fetch(YANDEX_GPT, {
    method: "POST",
    headers: { "content-type": "application/json", "Authorization": "Api-Key " + process.env.YANDEX_API_KEY },
    body: JSON.stringify({
      modelUri: "gpt://" + process.env.YANDEX_FOLDER_ID + "/yandexgpt-5.1",
      completionOptions: { stream: false, temperature: 0.1, maxTokens: "4000" },
      messages: [{ role: "user", text: prompt }]
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("YandexGPT alignment failed (" + response.status + "): " + JSON.stringify(data).slice(0, 300));
  const answer = data.choices?.[0]?.message?.text || "";
  const first = answer.indexOf("{");
  const last = answer.lastIndexOf("}");
  if (first < 0 || last <= first) throw new Error("YandexGPT вернул ответ без JSON. Повтори /align.");
  let alignment;
  try { alignment = JSON.parse(answer.slice(first, last + 1)); }
  catch (_) { throw new Error("YandexGPT вернул невалидный JSON. Повтори /align."); }
  alignment.createdAt = new Date().toISOString();
  alignment.jobId = job.id;
  await saveJson("jobs/" + chatId + "/" + job.id + "-alignment.json", alignment);
  return alignment;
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
    const text = (message.text || message.caption || "").trim();
    if (text === "/start" || text.startsWith("/start ")) {
      await send(chatId,
        "Привет! Я помощник для монтажа аудиокниг.\n\n" +
        "Отправь аудиофайл до 20 МБ — я сохраню его и запущу распознавание через Yandex SpeechKit.\n" +
        "Затем отправь полный текст главы файлом .txt или сообщением. Команды: /status, /transcript, /align, /voices, /setvoice, /characters, /help.\n\n" +
        "/test — проверить YandexGPT\n/storage_test — проверить хранилище");
      return res.status(200).send("ok");
    }
    if (/^\/voices(?:@\w+)?(?:\s|$)/i.test(text)) {
      const query = text.replace(/^\/voices(?:@\w+)?\s*/i, "").trim();
      const pageMatch = query.match(/\s+page:(\d+)$/i);
      const page = pageMatch ? Math.max(1, Math.min(100, Number(pageMatch[1]))) : 1;
      const search = pageMatch ? query.slice(0, pageMatch.index).trim() : query;
      const result = await listFishVoices(search, page);
      const items = Array.isArray(result.items) ? result.items : [];
      if (!items.length) {
        await send(chatId, "В каталоге Fish Audio ничего не найдено. Попробуй /voices без запроса или другой поисковый запрос.");
      } else {
        let report = "Голоса Fish Audio" + (search ? " — поиск: " + search : "") + " (страница " + page + ")\n";
        report += "Чтобы назначить голос: /setvoice Персонаж | ID | алиасы через запятую\n\n";
        for (const voice of items) {
          const id = voice._id || voice.id || voice.reference_id;
          report += "• " + String(voice.title || voice.name || "Без названия").slice(0, 90) + "\n";
          report += "  ID: " + String(id || "не указан") + "\n";
          if (voice.description) report += "  " + String(voice.description).replace(/\s+/g, " ").slice(0, 130) + "\n";
          report += "\n";
        }
        report += "Следующая страница: /voices " + (search ? search + " " : "") + "page:" + (page + 1);
        await send(chatId, report.slice(0, 3900));
      }
      return res.status(200).send("ok");
    }
    if (text.startsWith("/setvoice")) {
      const parts = text.replace(/^\/setvoice(?:@\w+)?\s*/i, "").split("|").map(x => x.trim());
      if (parts.length < 2 || !parts[0] || !parts[1]) {
        await send(chatId, "Формат: /setvoice Персонаж | ID_голоса | алиас1, алиас2\nСначала найди голос командой /voices.");
        return res.status(200).send("ok");
      }
      const character = parts[0];
      const referenceId = parts[1];
      const aliases = (parts[2] || "").split(",").map(x => x.trim()).filter(Boolean).slice(0, 20);
      const model = await fishRequest("/model/" + encodeURIComponent(referenceId));
      const assignments = await getVoiceAssignments(chatId);
      const key = normalizeCharacterName(character);
      if (!key) throw new Error("Укажи имя персонажа.");
      assignments[key] = {
        character,
        aliases,
        referenceId,
        voiceTitle: model.title || model.name || referenceId,
        updatedAt: new Date().toISOString()
      };
      await saveJson("voices/" + chatId + "/assignments.json", assignments);
      await send(chatId, "Голос назначен.\nПерсонаж: " + character + "\nГолос: " + String(assignments[key].voiceTitle) + "\nID: " + referenceId +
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
    if (text === "/generate") {
      const job = await readJson("jobs/" + chatId + "/active.json");
      if (!job || job.status !== "done") throw new Error("Сначала дождись распознавания аудио: /status.");
      const alignmentKey = "jobs/" + chatId + "/" + job.id + "-alignment.json";
      const alignment = await readJson(alignmentKey);
      if (!alignment) throw new Error("Сначала выполни /align.");
      const assignments = await getVoiceAssignments(chatId);
      const eligible = (alignment.missing || []).filter(item =>
        !item.audioKey && Number(item.confidence || 0) >= 0.85 && item.speaker);
      const prepared = [];
      const unresolved = [];
      for (const item of (alignment.missing || [])) {
        if (item.audioKey || Number(item.confidence || 0) < 0.85) continue;
        const voice = findCharacterVoice(assignments, item.speaker);
        if (!voice) unresolved.push(item.speaker || "говорящий не определён");
      }
      for (const item of eligible.slice(0, 5)) {
        const voice = findCharacterVoice(assignments, item.speaker);
        if (!voice) continue;
        const audio = await synthesizeFish(String(item.text || ""), voice.referenceId);
        const index = alignment.missing.indexOf(item) + 1;
        const audioKey = "jobs/" + chatId + "/" + job.id + "-dialogue-" + String(index).padStart(3, "0") + ".mp3";
        await uploadToYandex(audioKey, audio, "audio/mpeg");
        item.audioKey = audioKey;
        item.voiceTitle = voice.voiceTitle;
        prepared.push({ speaker: item.speaker, audioKey });
      }
      await saveJson(alignmentKey, alignment);
      let report = "Создано аудиофрагментов: " + prepared.length + ".\\n";
      if (prepared.length) report += prepared.map(x => "• " + x.speaker + " — " + x.audioKey.split("/").pop()).join("\\n") + "\\n";
      if (unresolved.length) report += "\\nНе назначен голос или не определён говорящий: " + [...new Set(unresolved)].slice(0, 8).join(", ");
      if (eligible.length > 5) report += "\\nОсталось ещё " + (eligible.length - 5) + " фрагм. Запусти /generate повторно.";
      if (!prepared.length && !unresolved.length) report += "Нет уверенных пропусков с определённым говорящим для синтеза.";
      report += "\\n\\nФайлы сохранены отдельно; автоматическая вставка в исходную дорожку — следующий этап.";
      await send(chatId, report.slice(0, 3900));
      return res.status(200).send("ok");
    }
    if (text === "/align") {
      await send(chatId, "Сопоставляю текст главы с распознанной начиткой…");
      const alignment = await runAlignment(chatId);
      const missing = alignment.missing || [];
      const review = alignment.review || [];
      let report = "Возможных пропусков: " + missing.length + ". На проверку: " + review.length + ".\n\n";
      for (let i = 0; i < Math.min(missing.length, 10); i++) {
        const item = missing[i];
        const stamp = Number.isFinite(Number(item.insertAtMs)) ? " около " + (Number(item.insertAtMs) / 1000).toFixed(1) + " сек." : "";
        report += (i + 1) + ". Уверенность " + Math.round((Number(item.confidence) || 0) * 100) + "%" + stamp + "\n" +
          String(item.text || "").slice(0, 500) + "\n\n";
      }
      if (review.length) report += "Требуют проверки:\n" + review.slice(0, 5).map(x => "• " + String(x.text || "") + " — " + String(x.reason || "")).join("\n");
      if (!missing.length && !review.length) report += "Пропусков не найдено.";
      await send(chatId, report.slice(0, 3900));
      return res.status(200).send("ok");
    }
    if (text === "/help") {
      await send(chatId, "Команды:\n/status — проверить распознавание\n/transcript — показать текст и таймкоды\n/align — найти пропущенные фрагменты в главе\\n/generate — озвучить найденные реплики\n/test — проверить YandexGPT\n/storage_test — проверить хранилище\n\nОтправь аудио, затем текст главы сообщением или файлом .txt.\n/voices [поиск] — каталог голосов Fish Audio\\n/setvoice Персонаж | ID | алиасы — назначить голос\\n/characters — список назначений\\n/unsetvoice Персонаж — сбросить назначение.\\n/generate — создать аудиофайлы пропущенных реплик.");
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
      const transcript = buildTranscript(await getSpeechResults(job.operationId));
      if (!transcript.text && !transcript.words.length) { await send(chatId, "Распознавание завершилось, но текст не получен."); return res.status(200).send("ok"); }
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

    await send(chatId, "Получила аудио. Сохраняю файл и запускаю распознавание речи…");
    const bytes = await downloadTelegramFile(audio.fileId);
    const safeName = audio.name.replace(/[^\p{L}\p{N}._-]/gu, "_").slice(0, 100) || "audio";
    const jobId = Date.now() + "-" + crypto.randomBytes(4).toString("hex");
    const objectKey = "telegram/" + chatId + "/" + jobId + "-" + safeName;
    await uploadToYandex(objectKey, bytes, audio.type);
    const job = { id: jobId, chatId, audioKey: objectKey, size: bytes.length, mimeType: audio.type,
      status: "starting", createdAt: new Date().toISOString() };
    try {
      const operation = await startSpeechRecognition(objectKey, audio.type);
      job.operationId = operation.id;
      job.status = "processing";
      await saveJson("jobs/" + chatId + "/active.json", job);
      await send(chatId, "Аудио сохранено. SpeechKit начал распознавание. Когда закончится, отправь /status.");
    } catch (sttError) {
      job.status = "failed"; job.error = sttError.message || "неизвестная ошибка";
      await saveJson("jobs/" + chatId + "/active.json", job);
      await send(chatId, "Аудио сохранено, но распознавание не запустилось: " + job.error.slice(0, 700));
    }
    return res.status(200).send("ok");
  } catch (error) {
    console.error("Telegram webhook processing failed:", error);
    await send(chatId, "Не удалось обработать запрос: " + (error.message || "неизвестная ошибка")).catch(() => {});
    return res.status(200).send("ok");
  }
};

module.exports.config = { maxDuration: 300 };
