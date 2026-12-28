const crypto = require("node:crypto");
const { handleUpload } = require("@vercel/blob/client");
const bot = require("./telegram");
const { waitUntil } = require("@vercel/functions");
const { verifyUploadToken, isValidChatId } = require("../upload-auth");

// Large uploads go directly to Vercel Blob; this function only handles tokens and completion callbacks.
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
const ALLOWED_TYPES = ["audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/wav", "audio/x-wav", "audio/flac", "audio/ogg", "audio/opus", "application/octet-stream"];

const PAGE = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Загрузка большой главы и начитки</title><style>
*{box-sizing:border-box}body{font:16px system-ui,sans-serif;max-width:680px;margin:7vh auto;padding:20px;color:#202124;background:#f5f6f8}
main{background:white;padding:28px;border-radius:18px;box-shadow:0 4px 24px #0001}h1{font-size:24px;margin:0 0 12px}
p{line-height:1.55;color:#555}input,button{font:inherit;width:100%;margin:12px 0}
input{padding:14px;border:1px solid #ccc;border-radius:10px}button{padding:14px;border:0;border-radius:10px;background:#202124;color:white;font-weight:650;cursor:pointer}
button:disabled{opacity:.5;cursor:wait}progress{width:100%;height:14px}#status{white-space:pre-wrap;min-height:44px;color:#333}
small{color:#777}
</style></head><body><main><h1>Загрузка большой главы или начитки</h1>
<p>Выбери один аудиофайл. Нарезать его на части не нужно. Файл отправляется напрямую в защищённое хранилище, а не через лимитированный запрос Vercel.</p>
<input id="file" type="file" accept="audio/*,.mp3,.m4a,.wav,.flac,.ogg">
<button id="send">Загрузить большое аудио</button><progress id="progress" max="100" value="0"></progress>
<div id="status" role="status">Ссылка действует 20 минут. Максимальный размер — 250 МБ.</div><small>Поддерживаются MP3, M4A, WAV, FLAC и OGG.</small></main>
<script type="module">
import { upload } from "https://esm.sh/@vercel/blob@2.3.0/client";
const token=new URLSearchParams(location.search).get("token")||"";
const input=document.getElementById("file"),button=document.getElementById("send"),progress=document.getElementById("progress"),status=document.getElementById("status");
button.addEventListener("click",async()=>{
 const file=input.files&&input.files[0];
 if(!token){status.textContent="Ссылка недействительна. Вернись в Telegram и нажми «Большое аудио» ещё раз.";return}
 if(!file){status.textContent="Сначала выбери аудиофайл.";return}
 if(file.size>250*1024*1024){status.textContent="Файл больше 250 МБ.";return}
 if(!file.type.startsWith("audio/")&&!/\.(mp3|m4a|wav|flac|ogg)$/i.test(file.name)){status.textContent="Выбери аудиофайл MP3, M4A, WAV, FLAC или OGG.";return}
 button.disabled=true;status.textContent="Запрашиваю разрешение на защищённую загрузку…";
 const controller=new AbortController();let tokenTimer=setTimeout(()=>controller.abort(),45000);
 try{
  await upload(file.name,file,{access:"private",multipart:true,addRandomSuffix:true,handleUploadUrl:"/api/upload",clientPayload:token,abortSignal:controller.signal,
   onUploadProgress(e){clearTimeout(tokenTimer);const pct=Math.round(e.percentage||0);progress.value=pct;status.textContent="Загрузка в хранилище: "+pct+"%"},
  });
  progress.value=100;status.textContent="Файл передан в хранилище. Запускаю распознавание; вернись в Telegram и дождись сообщения от бота.";button.textContent="Файл загружен";
 }catch(e){status.textContent="Не удалось начать/завершить загрузку: "+(e&&e.message?e.message:"ошибка сети")+". Если ошибка повторится, пришли этот текст.";button.disabled=false}finally{clearTimeout(tokenTimer)}
});
</script></body></html>`;

module.exports = async (req, res) => {
  console.log("Blob upload route request", { method: req.method, hasBody: !!req.body });
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  if (req.method === "GET") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    return res.status(200).send(PAGE);
  }
  if (req.method !== "POST") {
    res.setHeader("allow", "GET, POST");
    return res.status(405).send("Method Not Allowed");
  }
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const result = await handleUpload({
      body,
      request: req,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        console.log("Blob client token requested", { pathname, hasPayload: !!clientPayload });
        const verified = verifyUploadToken(String(clientPayload || ""), process.env.TELEGRAM_WEBHOOK_SECRET);
        if (!verified) throw new Error("Ссылка загрузки недействительна или истекла. Запроси новую в Telegram.");
        return {
          allowedContentTypes: ALLOWED_TYPES,
          maximumSizeInBytes: MAX_UPLOAD_BYTES,
          tokenPayload: JSON.stringify({ chatId: verified.chatId, uploadToken: String(clientPayload) })
        };
      },
      onUploadCompleted: async ({ blob, tokenPayload }) => {
        // Acknowledge Blob completion quickly; long audio processing runs in the background.
        const backgroundTask = (async () => {
          let chatId = "";
          try {
            const payload = JSON.parse(tokenPayload || "{}");
            chatId = String(payload.chatId || "");
            if (!isValidChatId(chatId)) throw new Error("Не удалось подтвердить владельца загрузки.");
            const response = await fetch(blob.url, { headers: { authorization: "Bearer " + process.env.BLOB_READ_WRITE_TOKEN } });
            if (!response.ok) throw new Error("Не удалось получить загруженный файл из хранилища: " + response.status);
            const declaredType = String(blob.contentType || "application/octet-stream").toLowerCase();
            if (!ALLOWED_TYPES.includes(declaredType)) throw new Error("Недопустимый тип аудиофайла.");
            const bytes = Buffer.from(await response.arrayBuffer());
            if (!bytes.length || bytes.length > MAX_UPLOAD_BYTES) throw new Error("Размер загруженного файла недопустим.");
            const filename = String(blob.pathname || "audio.mp3").split("/").pop().replace(/^\\d+-/, "") || "audio.mp3";
            await bot.processUploadedAudio(chatId, bytes, filename, declaredType);
          } catch (error) {
            console.error("Background Blob processing failed:", error);
            if (chatId) await bot.send(chatId, "Файл загрузился, но не удалось начать распознавание: " + String(error && error.message || error).slice(0, 700)).catch(() => {});
          }
        })();
        waitUntil(backgroundTask);
      }
    });
    console.log("Blob upload handler response", { responseType: result && result.type || "unknown" });
    return res.status(200).json(result);
  } catch (error) {
    console.error("Vercel Blob upload handler failed:", String(error && error.message || error).slice(0, 500));
    return res.status(400).json({ error: String(error && error.message || "Upload failed").slice(0, 300) });
  }
};
