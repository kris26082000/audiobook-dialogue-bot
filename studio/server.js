"use strict";

const http = require("node:http");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT || 8080);
const MAX_AUDIO = 250 * 1024 * 1024;
const MAX_TEXT = 10 * 1024 * 1024;
const KINDS = new Set(["narration", "reference", "chapter"]);
const TYPES = {
  narration: new Set(["audio/mpeg","audio/mp4","audio/x-m4a","audio/wav","audio/x-wav","audio/flac","audio/ogg","audio/opus","application/octet-stream"]),
  reference: new Set(["audio/mpeg","audio/mp4","audio/x-m4a","audio/wav","audio/x-wav","audio/flac","audio/ogg","audio/opus","application/octet-stream"]),
  chapter: new Set(["text/plain","application/vnd.openxmlformats-officedocument.wordprocessingml.document","application/octet-stream"])
};

function config() {
  const c = {
    bucket: process.env.YANDEX_STORAGE_BUCKET,
    endpoint: (process.env.YANDEX_STORAGE_ENDPOINT || "https://storage.yandexcloud.net").replace(/\/$/, ""),
    region: process.env.YANDEX_STORAGE_REGION || "ru-central1",
    access: process.env.YANDEX_STORAGE_ACCESS_KEY_ID,
    secret: process.env.YANDEX_STORAGE_SECRET_ACCESS_KEY
  };
  if (!c.bucket || !c.access || !c.secret) throw new Error("Object Storage is not configured");
  return c;
}
const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
const hmac = (key, value, encoding) => crypto.createHmac("sha256", key).update(value).digest(encoding);
const enc = value => encodeURIComponent(value).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
function objectUri(key, bucket) {
  return "/" + enc(bucket) + "/" + key.split("/").map(enc).join("/");
}
function signingKey(secret, date, region) {
  const kd = hmac("AWS4" + secret, date);
  const kr = hmac(kd, region);
  const ks = hmac(kr, "s3");
  return hmac(ks, "aws4_request");
}
async function storage(method, key, body, contentType) {
  const c = config();
  const url = new URL(c.endpoint);
  const uri = objectUri(key, c.bucket);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0,8);
  const hash = sha256(body || Buffer.alloc(0));
  const canonicalHeaders = (contentType ? "content-type:" + contentType + "\n" : "") +
    "host:" + url.host + "\n" + "x-amz-content-sha256:" + hash + "\n" + "x-amz-date:" + amzDate + "\n";
  const signedHeaders = (contentType ? "content-type;" : "") + "host;x-amz-content-sha256;x-amz-date";
  const request = [method, uri, "", canonicalHeaders, signedHeaders, hash].join("\n");
  const scope = date + "/" + c.region + "/s3/aws4_request";
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(request)].join("\n");
  const signature = hmac(signingKey(c.secret, date, c.region), toSign, "hex");
  const authorization = "AWS4-HMAC-SHA256 Credential=" + c.access + "/" + scope +
    ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  const headers = { "x-amz-content-sha256": hash, "x-amz-date": amzDate, authorization };
  if (contentType) headers["content-type"] = contentType;
  const response = await fetch(c.endpoint + uri, { method, headers, body: method === "PUT" ? body : undefined });
  if (!response.ok) throw new Error("Object Storage " + method + " returned " + response.status + ": " + (await response.text()).slice(0,200));
  return method === "GET" ? Buffer.from(await response.arrayBuffer()) : undefined;
}
const manifestKey = id => "chatgpt-studio/" + id + "/manifest.json";
async function readManifest(id) {
  const bytes = await storage("GET", manifestKey(id));
  return JSON.parse(bytes.toString("utf8"));
}
async function writeManifest(id, manifest) {
  await storage("PUT", manifestKey(id), Buffer.from(JSON.stringify(manifest)), "application/json");
}
function safeEqual(a,b) {
  const aa=Buffer.from(String(a||"")), bb=Buffer.from(String(b||""));
  return aa.length===bb.length && crypto.timingSafeEqual(aa,bb);
}
async function readBody(req, limit) {
  const chunks=[]; let size=0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Файл превышает допустимый размер."),{status:413});
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function send(res, status, value, type="application/json; charset=utf-8") {
  res.writeHead(status, {"content-type":type,"cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"});
  res.end(typeof value==="string" ? value : JSON.stringify(value));
}
function html() {
  return require("node:fs").readFileSync(require("node:path").join(__dirname,"index.html"),"utf8");
}
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,"http://localhost");
  if(req.method==="GET" && url.pathname==="/health") return send(res,200,{ok:true},"application/json");
  if(req.method==="GET" && url.pathname==="/") return send(res,200,html(),"text/html; charset=utf-8");
  try {
    if(req.method==="POST" && url.pathname==="/api/projects") {
      const expected=process.env.STUDIO_ACCESS_PASSWORD||"";
      const provided=String(req.headers["x-studio-password"]||"");
      if(!expected) return send(res,503,{error:"Загрузчик ещё не настроен: требуется STUDIO_ACCESS_PASSWORD."});
      if(!safeEqual(provided,expected)) return send(res,401,{error:"Неверный код доступа."});
      const id=crypto.randomBytes(12).toString("hex");
      const token=crypto.randomBytes(32).toString("base64url");
      const manifest={id,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+14*24*60*60*1000).toISOString(),tokenHash:sha256(token),files:{}};
      await writeManifest(id,manifest);
      return send(res,201,{id,token,uploadKinds:["narration","reference","chapter"]});
    }
    const match=url.pathname.match(/^\/api\/projects\/([a-f0-9]{24})(?:\/files\/(narration|reference|chapter)|\/tts|\/transcription|\/generated\/[a-f0-9]{16})?$/);
    if(!match) return send(res,404,{error:"Not found"});
    const id=match[1], kind=match[2], isTts=url.pathname.endsWith("/tts"), isTranscription=url.pathname.endsWith("/transcription");
    let manifest;
    try { manifest=await readManifest(id); } catch { return send(res,404,{error:"Проект не найден."}); }
    const supplied=(req.headers.authorization||"").replace(/^Bearer\s+/i,"") || url.searchParams.get("token") || "";
    if(Date.parse(manifest.expiresAt||"")<=Date.now()) return send(res,410,{error:"Срок хранения пакета истёк."});
    if(!safeEqual(sha256(supplied),manifest.tokenHash)) return send(res,401,{error:"Неверная или истёкшая ссылка доступа."});
    if(req.method==="GET" && !kind && !isTts && !isTranscription && !url.pathname.includes("/generated/")) {
      const {tokenHash,...publicManifest}=manifest;
      return send(res,200,publicManifest);
    }
    if((req.method==="POST" || req.method==="GET") && isTranscription) {
      if(!process.env.YANDEX_API_KEY || !process.env.YANDEX_FOLDER_ID)
        return send(res,503,{error:"SpeechKit не настроен: нужны YANDEX_API_KEY и YANDEX_FOLDER_ID."});
      if(req.method==="POST") {
        if(!manifest.files?.narration) return send(res,400,{error:"Сначала загрузите файл начитки."});
        if(manifest.transcription?.operationId && !manifest.transcription?.done)
          return send(res,409,{error:"Распознавание уже запущено.",operationId:manifest.transcription.operationId});
        const audio=manifest.files.narration;
        const formats={"audio/mpeg":"MP3","audio/mp3":"MP3","audio/wav":"WAV","audio/x-wav":"WAV","audio/flac":"FLAC","audio/mp4":"MP4","audio/x-m4a":"MP4","audio/ogg":"OGG_OPUS","audio/opus":"OGG_OPUS"};
        const containerType=formats[audio.contentType];
        if(!containerType) return send(res,415,{error:"SpeechKit не поддерживает этот формат аудио: "+audio.contentType});
        const uri="https://storage.yandexcloud.net/"+process.env.YANDEX_STORAGE_BUCKET+"/"+audio.key.split("/").map(encodeURIComponent).join("/");
        const recognitionModel={model:"general",language_restriction:{restriction_type:"WHITELIST",language_code:["ru-RU"]},audio_format:{container_audio:{container_audio_type:containerType}}};
        const response=await fetch("https://stt.api.cloud.yandex.net/stt/v3/recognizeFileAsync",{
          method:"POST",
          headers:{"content-type":"application/json","Authorization":"Api-Key "+process.env.YANDEX_API_KEY,"x-folder-id":process.env.YANDEX_FOLDER_ID},
          body:JSON.stringify({uri,recognition_model:recognitionModel})
        });
        const data=await response.json().catch(()=>({}));
        if(!response.ok || !data.id) return send(res,502,{error:"SpeechKit не запустил распознавание ("+response.status+"): "+String(data.message||data.error?.message||JSON.stringify(data)).slice(0,300)});
        manifest.transcription={operationId:data.id,startedAt:new Date().toISOString(),done:false};
        await writeManifest(id,manifest);
        return send(res,202,{ok:true,operationId:data.id,status:"processing",message:"Распознавание запущено. Проверяйте GET /transcription."});
      }
      if(!manifest.transcription?.operationId) return send(res,404,{error:"Распознавание ещё не запускалось."});
      if(manifest.transcription.result) return send(res,200,{ok:true,status:"done",transcript:manifest.transcription.result});
      const operationId=manifest.transcription.operationId;
      const headers={"Authorization":"Api-Key "+process.env.YANDEX_API_KEY,"x-folder-id":process.env.YANDEX_FOLDER_ID};
      const statusResponse=await fetch("https://operation.api.cloud.yandex.net/operations/"+encodeURIComponent(operationId),{headers});
      const statusData=await statusResponse.json().catch(()=>({}));
      if(!statusResponse.ok) return send(res,502,{error:"Не удалось проверить статус SpeechKit ("+statusResponse.status+")."});
      if(!statusData.done) return send(res,202,{ok:true,status:"processing",operationId});
      if(statusData.error) return send(res,502,{error:"SpeechKit завершил распознавание с ошибкой: "+String(statusData.error.message||JSON.stringify(statusData.error)).slice(0,300)});
      const resultResponse=await fetch("https://stt.api.cloud.yandex.net/stt/v3/getRecognition?operation_id="+encodeURIComponent(operationId),{headers});
      const raw=await resultResponse.text();
      if(!resultResponse.ok) return send(res,502,{error:"Не удалось получить расшифровку SpeechKit ("+resultResponse.status+"): "+raw.slice(0,250)});
      let events;
      try {
        const parsed=JSON.parse(raw);
        events=Array.isArray(parsed)?parsed:Array.isArray(parsed.events)?parsed.events:Array.isArray(parsed.results)?parsed.results:parsed.result&&Array.isArray(parsed.result.events)?parsed.result.events:[parsed];
      } catch {
        events=raw.split(/\\r?\\n/).filter(Boolean).map(line=>{try{return JSON.parse(line)}catch{return null}}).filter(Boolean);
      }
      const words=[],texts=[];
      for(const event0 of events) {
        const event=event0?.result&&typeof event0.result==="object"?{...event0,...event0.result}:event0||{};
        const alt=event.finalRefinement?.normalizedText?.alternatives?.[0]||event.final_refinement?.normalized_text?.alternatives?.[0]||event.final?.alternatives?.[0]||event.alternatives?.[0]||{};
        if(alt.text) texts.push(alt.text);
        for(const word of alt.words||[]) {
          const start=Number(word.startTimeMs??word.start_time_ms??0), end=Number(word.endTimeMs??word.end_time_ms??0);
          if(word.text) words.push({text:word.text,startMs:start,endMs:end});
        }
      }
      words.sort((a,b)=>a.startMs-b.startMs);
      const transcript={text:texts.join(" ").replace(/\\s+/g," ").trim()||words.map(w=>w.text).join(" "),words,timedText:words.map(w=>"["+((w.startMs||0)/1000).toFixed(3)+"s] "+w.text).join("\\n"),eventsCount:events.length};
      manifest.transcription={...manifest.transcription,done:true,completedAt:new Date().toISOString(),result:transcript};
      await writeManifest(id,manifest);
      return send(res,200,{ok:true,status:"done",transcript});
    }
    if(req.method==="POST" && isTts) {
      if(!process.env.FISH_API_KEY) return send(res,503,{error:"Fish Audio не настроен на сервере."});
      const raw=await readBody(req,128*1024);
      let input;
      try { input=JSON.parse(raw.toString("utf8")); } catch { return send(res,400,{error:"Ожидается JSON."}); }
      if((manifest.generated||[]).length>=50) return send(res,429,{error:"Для одного пакета достигнут лимит в 50 сгенерированных фрагментов."});
      const textValue=String(input.text||"").trim();
      const referenceId=String(input.referenceId||"").trim();
      const direction=String(input.deliveryDirection||"").replace(/[\[\]<>]/g," ").trim().slice(0,420);
      if(!textValue || textValue.length>5000 || !referenceId || referenceId.length>200)
        return send(res,400,{error:"Нужны text (до 5000 символов) и referenceId."});
      const fishResponse=await fetch("https://api.fish.audio/v1/tts",{
        method:"POST",
        headers:{"Authorization":"Bearer "+process.env.FISH_API_KEY,"Content-Type":"application/json","model":"s3-pro-free"},
        body:JSON.stringify({text:(direction?"["+direction+"] ":"")+textValue,reference_id:referenceId,language:"ru",format:"mp3",mp3_bitrate:128})
      });
      if(!fishResponse.ok) return send(res,502,{error:"Fish Audio TTS ("+fishResponse.status+"): "+(await fishResponse.text()).slice(0,300)});
      const audio=Buffer.from(await fishResponse.arrayBuffer());
      if(!audio.length) return send(res,502,{error:"Fish Audio вернул пустой аудиофайл."});
      const clipId=crypto.randomBytes(8).toString("hex");
      const key="chatgpt-studio/"+id+"/generated/"+clipId+".mp3";
      await storage("PUT",key,audio,"audio/mpeg");
      manifest.generated=manifest.generated||[];
      manifest.generated.push({id:clipId,key,size:audio.length,createdAt:new Date().toISOString(),text:textValue,referenceId});
      await writeManifest(id,manifest);
      return send(res,200,{ok:true,clipId,size:audio.length,downloadUrl:"/api/projects/"+id+"/generated/"+clipId+"?token="+encodeURIComponent(supplied)});
    }
    const generatedMatch=url.pathname.match(/^\/api\/projects\/([a-f0-9]{24})\/generated\/([a-f0-9]{16})$/);
    if(req.method==="GET" && generatedMatch) {
      const clip=(manifest.generated||[]).find(item=>item.id===generatedMatch[2]);
      if(!clip) return send(res,404,{error:"Аудиофрагмент не найден."});
      const audio=await storage("GET",clip.key);
      res.writeHead(200,{"content-type":"audio/mpeg","content-length":audio.length,"content-disposition":"attachment; filename=dialogue-"+clip.id+".mp3","cache-control":"private, no-store"});
      return res.end(audio);
    }
    if(req.method==="POST" && kind) {
      const type=String(req.headers["content-type"]||"application/octet-stream").split(";")[0].toLowerCase();
      if(!TYPES[kind].has(type)) return send(res,415,{error:"Неподдерживаемый тип файла."});
      const limit=kind==="chapter"?MAX_TEXT:MAX_AUDIO;
      const bytes=await readBody(req,limit);
      if(!bytes.length) return send(res,400,{error:"Пустой файл."});
      const rawName=decodeURIComponent(String(req.headers["x-file-name"]||kind).replace(/\+/g,"%20"));
      const filename=rawName.replace(/[^\p{L}\p{N}._ -]/gu,"_").slice(0,120) || kind;
      const key="chatgpt-studio/"+id+"/"+kind+"/"+crypto.randomBytes(6).toString("hex")+"-"+filename;
      await storage("PUT",key,bytes,type);
      manifest.files[kind]={key,filename,contentType:type,size:bytes.length,uploadedAt:new Date().toISOString()};
      await writeManifest(id,manifest);
      return send(res,200,{ok:true,kind,filename,size:bytes.length});
    }
    if(req.method==="GET" && kind) {
      const file=manifest.files[kind];
      if(!file) return send(res,404,{error:"Этот файл ещё не загружен."});
      const bytes=await storage("GET",file.key);
      res.writeHead(200,{"content-type":file.contentType,"content-length":bytes.length,
        "content-disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(file.filename),
        "cache-control":"private, no-store","x-content-type-options":"nosniff"});
      return res.end(bytes);
    }
    return send(res,405,{error:"Method not allowed"});
  } catch(error) {
    console.error("studio request failed:",error);
    return send(res,error.status||500,{error:error.status?error.message:"Внутренняя ошибка загрузчика."});
  }
});
server.listen(PORT,"0.0.0.0",()=>console.log("ChatGPT Studio listening on "+PORT));
