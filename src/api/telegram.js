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
        "Привет! Я помощник для монтажа аудиокниг.\\n\\n" +
        "Пока я сохраняю аудиофайлы в приватное хранилище Yandex Object Storage. " +
        "Распознавание, поиск пропущенных реплик и сборка аудиокниги будут добавляться следующими этапами.\\n\\n" +
        "Принимаю голосовые, аудио и аудиодокументы до 20 МБ через Telegram Bot API.\\n" +
        "/test — проверить YandexGPT\\n/storage_test — проверить хранилище");
      console.log("Telegram /start reply sent", { chatId });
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

    const audio = getAudio(message);
    if (!audio) {
      if (text) await send(chatId, "Отправь аудиофайл или используй /test для проверки YandexGPT.");
      return res.status(200).send("ok");
    }

    await send(chatId, "Получила аудио. Сохраняю в приватное хранилище…");
    const bytes = await downloadTelegramFile(audio.fileId);
    const safeName = audio.name.replace(/[^\\p{L}\\p{N}._-]/gu, "_").slice(0, 100) || "audio";
    const objectKey = "telegram/" + chatId + "/" + Date.now() + "-" + safeName;
    await uploadToYandex(objectKey, bytes, audio.type);
    await send(chatId,
      "Аудио сохранено в приватном хранилище.\\n\\n" +
      "s3://" + process.env.YANDEX_STORAGE_BUCKET + "/" + objectKey + "\\n\\n" +
      "Размер: " + bytes.length + " байт.");
    return res.status(200).send("ok");
  } catch (error) {
    console.error("Telegram webhook processing failed:", error);
    await send(chatId, "Не удалось обработать запрос: " + (error.message || "неизвестная ошибка")).catch(() => {});
    return res.status(200).send("ok");
  }
};

module.exports.config = { maxDuration: 300 };
