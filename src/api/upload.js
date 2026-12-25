const { verifyUploadToken } = require("../upload-auth");
const { createPresignedUpload } = require("./telegram");

const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;

function tokenFromRequest(req) {
  if (req.query && req.query.token) return String(req.query.token);
  try { return new URL(req.url, "https://vercel.invalid").searchParams.get("token") || ""; }
  catch (_) { return ""; }
}

function uploadPage() {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Загрузка аудиокниги</title>
<style>
body{font:16px system-ui,sans-serif;max-width:620px;margin:8vh auto;padding:24px;color:#202124;background:#f7f7f7}
main{background:white;padding:28px;border-radius:18px;box-shadow:0 4px 24px #0001}
h1{font-size:24px;margin-top:0}p{line-height:1.5;color:#555}
input,button{font:inherit;width:100%;box-sizing:border-box;margin:12px 0}
input{padding:14px;border:1px solid #ccc;border-radius:10px}
button{padding:14px;border:0;border-radius:10px;background:#222;color:white;font-weight:600}
button:disabled{opacity:.5}progress{width:100%;height:14px}#status{white-space:pre-wrap;min-height:24px}
</style>
</head>
<body><main>
<h1>Загрузка часовой начитки</h1>
<p>Выбери один аудиофайл. Нарезать его на части не нужно. Файл отправится напрямую в защищённое хранилище, без загрузки через сервер Vercel.</p>
<input id="file" type="file" accept="audio/*,.mp3,.m4a,.wav,.flac,.ogg">
<button id="send">Загрузить аудио</button>
<progress id="progress" max="100" value="0"></progress>
<div id="status" role="status">Ссылка действует 60 минут. Максимальный размер — 250 МБ.</div>
</main>
<script>
const token=new URLSearchParams(location.search).get("token")||"";
const input=document.getElementById("file"),button=document.getElementById("send"),progress=document.getElementById("progress"),status=document.getElementById("status");
button.addEventListener("click",async()=>{
 const file=input.files&&input.files[0];
 if(!token){status.textContent="Ссылка недействительна. Вернись в Telegram и запроси /upload.";return}
 if(!file){status.textContent="Сначала выбери аудиофайл.";return}
 if(file.size>250*1024*1024){status.textContent="Файл больше лимита 250 МБ.";return}
 if(!file.type.startsWith("audio/")&&!["mp3","m4a","wav","flac","ogg"].includes(file.name.toLowerCase().split(".").pop())){status.textContent="Выбери аудиофайл MP3, M4A, WAV, FLAC или OGG.";return}
 button.disabled=true;status.textContent="Подготавливаю защищённую загрузку…";
 try{
  const preparedResponse=await fetch("/api/upload",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token,filename:file.name,mimeType:file.type||"audio/mpeg",size:file.size})});
  const prepared=await preparedResponse.json().catch(()=>({}));
  if(!preparedResponse.ok)throw new Error(prepared.error||"Не удалось подготовить загрузку.");
  status.textContent="Загружаю "+file.name+"…";
  const xhr=new XMLHttpRequest();xhr.open("PUT",prepared.uploadUrl);xhr.setRequestHeader("Content-Type",prepared.contentType);
  xhr.upload.onprogress=e=>{if(e.lengthComputable){progress.value=Math.round(e.loaded/e.total*100);status.textContent="Загрузка: "+progress.value+"%"}};
  xhr.onload=async()=>{
   if(xhr.status<200||xhr.status>=300){status.textContent="Хранилище отклонило загрузку ("+xhr.status+"). Попробуй запросить новую ссылку командой /upload.";button.disabled=false;return}
   progress.value=100;status.textContent="Файл загружен. Запускаю распознавание…";
   try{
    const done=await fetch("/api/upload-complete",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token,objectKey:prepared.objectKey,jobId:prepared.jobId,filename:file.name,mimeType:prepared.contentType})});
    const result=await done.json().catch(()=>({}));
    if(!done.ok)throw new Error(result.error||"Не удалось запустить распознавание.");
    status.textContent="Готово! Файл сохранён, SpeechKit начал распознавание. Вернись в Telegram и дождись сообщения.";
    button.textContent="Загружено";
   }catch(error){status.textContent=error.message;button.disabled=false}
  };
  xhr.onerror=()=>{status.textContent="Не удалось связаться с хранилищем. Возможно, не настроен CORS для бакета. Повтори попытку или сообщи об ошибке.";button.disabled=false};
  xhr.send(file);
 }catch(error){status.textContent=error.message;button.disabled=false}
});
</script>
</body></html>`;
}

module.exports = async (req, res) => {
  const token = tokenFromRequest(req);
  const verified = verifyUploadToken(token, process.env.TELEGRAM_WEBHOOK_SECRET);
  if (!verified) {
    if (req.method === "GET") return res.status(401).send("Ссылка недействительна или истекла. Запроси новую командой /upload в Telegram.");
    return res.status(401).json({ error: "Ссылка недействительна или истекла. Запроси новую командой /upload в Telegram." });
  }

  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");

  if (req.method === "GET") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    return res.status(200).send(uploadPage());
  }
  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");

  const body = req.body || {};
  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
    return res.status(413).json({ error: "Максимальный размер аудио — 250 МБ." });
  }
  try {
    const prepared = await createPresignedUpload(verified.chatId, body.filename, body.mimeType);
    return res.status(200).json(prepared);
  } catch (error) {
    console.error("Could not prepare direct audio upload:", error);
    return res.status(500).json({ error: String(error.message || error).slice(0, 400) });
  }
};

module.exports.config = { maxDuration: 60 };
