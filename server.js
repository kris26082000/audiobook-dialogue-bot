const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const handler = require("./src/api/telegram");
const { verifyUploadToken } = require("./src/upload-auth");

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
const alignmentRuns = new Map();

const UPLOAD_HTML = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Загрузка аудиокниги</title><style>
body{font:16px system-ui,sans-serif;max-width:620px;margin:8vh auto;padding:24px;color:#202124;background:#f7f7f7}
main{background:white;padding:28px;border-radius:18px;box-shadow:0 4px 24px #0001}
h1{font-size:24px;margin-top:0}p{line-height:1.5;color:#555}
input,button{font:inherit;width:100%;box-sizing:border-box;margin:12px 0}
input{padding:14px;border:1px solid #ccc;border-radius:10px}
button{padding:14px;border:0;border-radius:10px;background:#222;color:white;font-weight:600}
button:disabled{opacity:.5}progress{width:100%;height:14px}#status{white-space:pre-wrap;min-height:24px}
</style></head><body><main><h1>Загрузка часовой начитки</h1>
<p>Выбери один аудиофайл. Нарезать его на части не нужно. После загрузки бот автоматически сохранит запись и запустит распознавание.</p>
<input id="file" type="file" accept="audio/*,.mp3,.m4a,.wav,.flac,.ogg">
<button id="send">Загрузить аудио</button><progress id="progress" max="100" value="0"></progress>
<div id="status" role="status">Ссылка действует 20 минут. Максимальный размер — 250 МБ.</div></main>
<script>
const token=new URLSearchParams(location.search).get("token")||"";
const input=document.getElementById("file"),button=document.getElementById("send"),progress=document.getElementById("progress"),status=document.getElementById("status");
button.addEventListener("click",()=>{
 const file=input.files&&input.files[0];if(!token){status.textContent="Ссылка недействительна. Вернись в Telegram и запроси /upload.";return}
 if(!file){status.textContent="Сначала выбери аудиофайл.";return}
 if(file.size>250*1024*1024){status.textContent="Файл больше 250 МБ.";return}
 if(!file.type.startsWith("audio/")&&!/\.(mp3|m4a|wav|flac|ogg)$/i.test(file.name)){status.textContent="Выбери аудиофайл MP3, M4A, WAV, FLAC или OGG.";return}
 button.disabled=true;status.textContent="Загружаю "+file.name+"…";
 const xhr=new XMLHttpRequest();xhr.open("POST","/api/upload");xhr.setRequestHeader("Authorization","Bearer "+token);
 xhr.setRequestHeader("Content-Type",file.type||"audio/mpeg");xhr.setRequestHeader("X-Audio-Filename",encodeURIComponent(file.name));
 xhr.upload.onprogress=e=>{if(e.lengthComputable){progress.value=Math.round(e.loaded/e.total*100);status.textContent="Загрузка: "+progress.value+"%"}};
 xhr.onload=()=>{let data={};try{data=JSON.parse(xhr.responseText)}catch(_){}
 if(xhr.status>=200&&xhr.status<300){progress.value=100;status.textContent="Файл загружен. Бот уже запустил распознавание. Вернись в Telegram и дождись сообщения.";button.textContent="Загружено"}
 else{status.textContent=data.error||"Ошибка загрузки ("+xhr.status+").";button.disabled=false}};
 xhr.onerror=()=>{status.textContent="Сеть прервалась. Попробуй загрузить файл ещё раз.";button.disabled=false};
 xhr.send(file);
});
</script></body></html>`;

const server = http.createServer(async (req, res) => {


  if (req.method === "GET" &&
      (req.url.startsWith("/internal/run-alignment") || req.url.startsWith("/internal/alignment-run-status"))) {
    const expected = String(process.env.TELEGRAM_WEBHOOK_SECRET || "");
    const authorization = String(req.headers.authorization || "");
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const expectedBytes = Buffer.from(expected);
    const suppliedBytes = Buffer.from(supplied);
    if (!expected || expectedBytes.length !== suppliedBytes.length ||
        !crypto.timingSafeEqual(expectedBytes, suppliedBytes)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Not Found");
      return;
    }
    const url = new URL(req.url, "http://localhost");
    const chatId = url.searchParams.get("chatId") || "";
    if (!/^\d+$/.test(chatId)) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "A numeric chatId is required." }));
      return;
    }
    if (url.pathname === "/internal/run-alignment") {
      const current = alignmentRuns.get(chatId);
      if (current && current.status === "running") {
        res.writeHead(409, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "Alignment is already running.", startedAt: current.startedAt }));
        return;
      }
      const run = { status: "running", startedAt: new Date().toISOString(), completedAt: null, error: null, summary: null };
      alignmentRuns.set(chatId, run);
      Promise.resolve().then(() => handler.runAlignment(chatId)).then(alignment => {
        run.status = "completed";
        run.completedAt = new Date().toISOString();
        run.summary = {
          candidateCount: (alignment.missing || []).length,
          reviewCount: (alignment.review || []).length,
          chunkCount: alignment.chunkCount || null,
          stats: alignment.stats || null
        };
      }).catch(error => {
        run.status = "failed";
        run.completedAt = new Date().toISOString();
        run.error = String(error.message || error).slice(0, 500);
        console.error("Internal alignment run failed:", error);
      });
      res.writeHead(202, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ status: run.status, startedAt: run.startedAt }));
      return;
    }
    const run = alignmentRuns.get(chatId);
    if (!run) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ status: "not_found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(run));
    return;
  }

  if (req.method === "GET" && req.url.startsWith("/internal/deterministic-preview")) {
    const expected = String(process.env.TELEGRAM_WEBHOOK_SECRET || "");
    const authorization = String(req.headers.authorization || "");
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const expectedBytes = Buffer.from(expected);
    const suppliedBytes = Buffer.from(supplied);
    if (!expected || expectedBytes.length !== suppliedBytes.length ||
        !crypto.timingSafeEqual(expectedBytes, suppliedBytes)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Not Found");
      return;
    }
    const url = new URL(req.url, "http://localhost");
    const chatId = url.searchParams.get("chatId") || "";
    if (!/^\d+$/.test(chatId)) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "A numeric chatId is required." }));
      return;
    }
    try {
      const report = await handler.previewDeterministicAlignment(chatId);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff"
      });
      res.end(JSON.stringify(report));
    } catch (error) {
      console.error("Deterministic alignment preview failed:", error);
      res.writeHead(500, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: String(error.message || error).slice(0, 500) }));
    }
    return;
  }

  if (req.method === "GET" && req.url.startsWith("/internal/alignment-check")) {
    const expected = String(process.env.TELEGRAM_WEBHOOK_SECRET || "");
    const authorization = String(req.headers.authorization || "");
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const expectedBytes = Buffer.from(expected);
    const suppliedBytes = Buffer.from(supplied);
    if (!expected || expectedBytes.length !== suppliedBytes.length ||
        !crypto.timingSafeEqual(expectedBytes, suppliedBytes)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Not Found");
      return;
    }
    const url = new URL(req.url, "http://localhost");
    const chatId = url.searchParams.get("chatId") || "";
    if (!/^\d+$/.test(chatId)) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "A numeric chatId is required." }));
      return;
    }
    try {
      const report = await handler.getAlignmentSnapshot(chatId);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff"
      });
      res.end(JSON.stringify(report));
    } catch (error) {
      console.error("Internal alignment check failed:", error);
      res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: String(error.message || error).slice(0, 300) }));
    }
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    const engineUrl = String(process.env.DIALOGUE_ENGINE_URL || "").replace(/\\/+$/, "");
    if (engineUrl) {
      try {
        const response = await fetch(engineUrl + "/health", { signal: AbortSignal.timeout(1200) });
        if (!response.ok) throw new Error("TTC engine health returned " + response.status);
        const engine = await response.json().catch(() => ({}));
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: true, dialogueEngine: engine }));
      } catch (error) {
        res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: false, dialogueEngine: "starting", error: String(error.message || error).slice(0, 180) }));
      }
    } else {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("ok");
    }
    return;
  }

  if (req.method === "GET" && req.url.startsWith("/upload")) {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    });
    res.end(UPLOAD_HTML);
    return;
  }

  if (req.method === "POST" && req.url === "/api/upload") {
    const authorization = String(req.headers.authorization || "");
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const verified = verifyUploadToken(token, process.env.TELEGRAM_WEBHOOK_SECRET);
    if (!verified) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "Ссылка недействительна или истекла. Запроси новую командой /upload в Telegram." }));
      return;
    }
    const declaredLength = Number(req.headers["content-length"] || 0);
    if (declaredLength > MAX_UPLOAD_BYTES) {
      res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Файл больше 250 МБ." }));
      return;
    }
    const contentType = String(req.headers["content-type"] || "application/octet-stream").split(";")[0].toLowerCase();
    if (!contentType.startsWith("audio/") && contentType !== "application/octet-stream") {
      res.writeHead(415, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Поддерживаются только аудиофайлы." }));
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_UPLOAD_BYTES) {
          res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Файл больше 250 МБ." }));
          return;
        }
        chunks.push(chunk);
      }
      if (!size) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Получен пустой файл." }));
        return;
      }
      let filename = String(req.headers["x-audio-filename"] || "audio.mp3");
      try { filename = decodeURIComponent(filename); } catch (_) {}
      const result = await handler.processUploadedAudio(verified.chatId, Buffer.concat(chunks), filename, contentType);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: true, jobId: result.jobId, status: result.status, size: result.size }));
    } catch (error) {
      console.error("Large audio upload failed:", error);
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Не удалось сохранить аудио: " + String(error.message || error).slice(0, 300) }));
    }
    return;
  }

  if (req.method !== "POST" || req.url !== "/api/telegram") {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413);
        res.end("Payload Too Large");
        return;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    req.body = raw ? JSON.parse(raw) : {};
  } catch (error) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Invalid JSON");
    return;
  }

  res.status = (code) => {
    res.statusCode = code;
    return {
      send: (value) => {
        if (!res.headersSent) res.setHeader("content-type", "text/plain; charset=utf-8");
        res.end(value == null ? "" : String(value));
      }
    };
  };

  try {
    await handler(req, res);
    if (!res.writableEnded) res.end("ok");
  } catch (error) {
    console.error("Webhook server adapter error:", error);
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end("Internal Server Error");
  }
});

async function configureTelegramWebhook() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!token || !secret) {
    console.log("Telegram webhook setup skipped: Telegram credentials are not configured yet.");
    return;
  }

  const host = process.env.RAILWAY_PUBLIC_DOMAIN || "audiobook-dialogue-bot-production.up.railway.app";
  const url = "https://" + host + "/api/telegram";
  try {
    const response = await fetch("https://api.telegram.org/bot" + token + "/setWebhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url,
        secret_token: secret,
        allowed_updates: ["message", "edited_message"],
        drop_pending_updates: false
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      console.error("Telegram webhook setup failed:", data.description || response.status);
      return;
    }
    console.log("Telegram webhook configured:", url);
  } catch (error) {
    console.error("Telegram webhook setup request failed:", error.message || error);
  }
}

let ttcEngineProcess = null;
if (process.env.DIALOGUE_ENGINE_URL) {
  const engineUrl = new URL(process.env.DIALOGUE_ENGINE_URL);
  const enginePort = engineUrl.port || "8765";
  ttcEngineProcess = spawn("python3", ["dialogue_engine/server.py"], {
    env: { ...process.env, TTC_ENGINE_PORT: enginePort },
    stdio: ["ignore", "inherit", "inherit"]
  });
  ttcEngineProcess.on("error", error => {
    console.error("TTC Russian engine failed to start:", error.message || error);
  });
  ttcEngineProcess.on("exit", (code, signal) => {
    console.error("TTC Russian engine exited:", { code, signal });
  });
  const stopTtcEngine = () => {
    if (ttcEngineProcess && !ttcEngineProcess.killed) ttcEngineProcess.kill("SIGTERM");
  };
  process.once("SIGTERM", stopTtcEngine);
  process.once("SIGINT", stopTtcEngine);
}

server.listen(PORT, "0.0.0.0", () => {
  console.log("Audiobook Telegram webhook listening on port " + PORT);
  configureTelegramWebhook();
});
