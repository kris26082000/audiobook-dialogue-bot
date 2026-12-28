"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");
const { mp3Duration, buildFilterGraph } = require("../../studio/audio-assembly.js");
const { analyzeWithOpenAI } = require("../../studio/openai-analysis.js");

const MAX_AUDIO = 250 * 1024 * 1024;
const MAX_TEXT = 10 * 1024 * 1024;
const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
const hmac = (key, value, encoding) => crypto.createHmac("sha256", key).update(value).digest(encoding);
const enc = value => encodeURIComponent(value).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const json = (res, status, value) => { res.statusCode=status; res.setHeader("content-type","application/json; charset=utf-8"); res.setHeader("cache-control","no-store"); res.setHeader("x-content-type-options","nosniff"); res.end(JSON.stringify(value)); };
const config = () => {
  const c={bucket:process.env.YANDEX_STORAGE_BUCKET,endpoint:(process.env.YANDEX_STORAGE_ENDPOINT||"https://storage.yandexcloud.net").replace(/\/$/,""),region:process.env.YANDEX_STORAGE_REGION||"ru-central1",access:process.env.YANDEX_STORAGE_ACCESS_KEY_ID,secret:process.env.YANDEX_STORAGE_SECRET_ACCESS_KEY};
  if(!c.bucket||!c.access||!c.secret) throw new Error("Object Storage is not configured");
  return c;
};
const objectPath=(key,bucket)=>"/"+enc(bucket)+"/"+key.split("/").map(enc).join("/");
const signingKey=(secret,date,region)=>{const kd=hmac("AWS4"+secret,date);const kr=hmac(kd,region);const ks=hmac(kr,"s3");return hmac(ks,"aws4_request");};
async function storage(method,key,body,contentType) {
  const c=config(), u=new URL(c.endpoint), uri=objectPath(key,c.bucket), now=new Date();
  const amz=now.toISOString().replace(/[:-]|\.\d{3}/g,""), date=amz.slice(0,8), hash=sha256(body||Buffer.alloc(0));
  const ch=(contentType?"content-type:"+contentType+"\n":"")+"host:"+u.host+"\n"+"x-amz-content-sha256:"+hash+"\n"+"x-amz-date:"+amz+"\n";
  const sh=(contentType?"content-type;":"")+"host;x-amz-content-sha256;x-amz-date";
  const canonical=[method,uri,"",ch,sh,hash].join("\n"), scope=date+"/"+c.region+"/s3/aws4_request";
  const sig=hmac(signingKey(c.secret,date,c.region),["AWS4-HMAC-SHA256",amz,scope,sha256(canonical)].join("\n"),"hex");
  const headers={"x-amz-content-sha256":hash,"x-amz-date":amz,authorization:"AWS4-HMAC-SHA256 Credential="+c.access+"/"+scope+", SignedHeaders="+sh+", Signature="+sig};
  if(contentType)headers["content-type"]=contentType;
  const r=await fetch(c.endpoint+uri,{method,headers,body:method==="PUT"?body:undefined});
  if(!r.ok)throw new Error("Object Storage "+method+" returned "+r.status+": "+(await r.text()).slice(0,200));
  if(method==="GET")return Buffer.from(await r.arrayBuffer());
  return r.headers;
}
function presignGet(key,expires=900) {
  const c=config(),u=new URL(c.endpoint),now=new Date(),amz=now.toISOString().replace(/[:-]|\.\d{3}/g,""),date=amz.slice(0,8);
  const scope=date+"/"+c.region+"/s3/aws4_request",credential=c.access+"/"+scope;
  const params={"X-Amz-Algorithm":"AWS4-HMAC-SHA256","X-Amz-Credential":credential,"X-Amz-Date":amz,"X-Amz-Expires":String(expires),"X-Amz-SignedHeaders":"host"};
  const query=Object.keys(params).sort().map(k=>enc(k)+"="+enc(params[k])).join("&");
  const canonical=["GET",objectPath(key,c.bucket),query,"host:"+u.host+"\n","host","UNSIGNED-PAYLOAD"].join("\n");
  const sig=hmac(signingKey(c.secret,date,c.region),["AWS4-HMAC-SHA256",amz,scope,sha256(canonical)].join("\n"),"hex");
  return c.endpoint+objectPath(key,c.bucket)+"?"+query+"&X-Amz-Signature="+sig;
}
function presignPut(key,contentType,expires=900) {
  const c=config(),u=new URL(c.endpoint),now=new Date(),amz=now.toISOString().replace(/[:-]|\.\d{3}/g,""),date=amz.slice(0,8);
  const scope=date+"/"+c.region+"/s3/aws4_request",credential=c.access+"/"+scope;
  const params={"X-Amz-Algorithm":"AWS4-HMAC-SHA256","X-Amz-Credential":credential,"X-Amz-Date":amz,"X-Amz-Expires":String(expires),"X-Amz-SignedHeaders":"host"};
  const query=Object.keys(params).sort().map(k=>enc(k)+"="+enc(params[k])).join("&");
  const canonical=["PUT",objectPath(key,c.bucket),query,"host:"+u.host+"\n","host","UNSIGNED-PAYLOAD"].join("\n");
  const sig=hmac(signingKey(c.secret,date,c.region),["AWS4-HMAC-SHA256",amz,scope,sha256(canonical)].join("\n"),"hex");
  return {url:c.endpoint+objectPath(key,c.bucket)+"?"+query+"&X-Amz-Signature="+sig,headers:{"Content-Type":contentType},expiresIn:expires};
}

async function bucketCors(method, xml="") {
  const c=config(), u=new URL(c.endpoint), uri="/"+enc(c.bucket), query="cors=";
  const now=new Date(), amz=now.toISOString().replace(/[:-]|\\.\\d{3}/g,""), date=amz.slice(0,8);
  const bytes=method==="PUT"?Buffer.from(xml,"utf8"):Buffer.alloc(0), hash=sha256(bytes);
  const contentType=method==="PUT"?"application/xml":"";
  const ch=(contentType?"content-type:"+contentType+"\\n":"")+"host:"+u.host+"\\n"+"x-amz-content-sha256:"+hash+"\\n"+"x-amz-date:"+amz+"\\n";
  const sh=(contentType?"content-type;":"")+"host;x-amz-content-sha256;x-amz-date";
  const canonical=[method,uri,query,ch,sh,hash].join("\\n"), scope=date+"/"+c.region+"/s3/aws4_request";
  const sig=hmac(signingKey(c.secret,date,c.region),["AWS4-HMAC-SHA256",amz,scope,sha256(canonical)].join("\\n"),"hex");
  const headers={"x-amz-content-sha256":hash,"x-amz-date":amz,authorization:"AWS4-HMAC-SHA256 Credential="+c.access+"/"+scope+", SignedHeaders="+sh+", Signature="+sig};
  if(contentType)headers["content-type"]=contentType;
  const response=await fetch(c.endpoint+uri+"?"+query,{method,headers,body:method==="PUT"?bytes:undefined,signal:AbortSignal.timeout(12000)});
  return {status:response.status,ok:response.ok,text:await response.text()};
}
function xmlEscape(value){return String(value).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&apos;");}
function corsRuleFor(origins){
  return "<CORSRule>"+origins.map(x=>"<AllowedOrigin>"+xmlEscape(x)+"</AllowedOrigin>").join("")+
    "<AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod>"+
    "<AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3000</MaxAgeSeconds></CORSRule>";
}
async function inspectAndRepairCors(origin, repair){
  const origins=[...new Set([origin,
    "https://audiobook-dialogue-bot-git-cloudflare-gateway-kris-0ee1.vercel.app",
    "https://audiobook-dialogue-bot.vercel.app",
    "https://audiobook-dialogue-bot-kris-0ee1.vercel.app",
    "https://audiobook-dialogue-bot-git-main-kris-0ee1.vercel.app"
  ].filter(Boolean))];
  const current=await bucketCors("GET");
  if(!current.ok && current.status!==404) return {readable:false,status:current.status,detail:current.text.slice(0,180)};
  const rules=current.ok?(current.text.match(/<CORSRule>[\\s\\S]*?<\\/CORSRule>/g)||[]):[];
  const originPresent=rules.some(rule=>origins.every(o=>rule.includes("<AllowedOrigin>"+xmlEscape(o)+"</AllowedOrigin>")));
  const methodPresent=rules.some(rule=>rule.includes("<AllowedMethod>PUT</AllowedMethod>")&&rule.includes("<AllowedHeader>*</AllowedHeader>"));
  let repaired=false;
  if(repair&&(!originPresent||!methodPresent)){
    const xml="<?xml version=\\"1.0\\" encoding=\\"UTF-8\\"?><CORSConfiguration>"+rules.join("")+corsRuleFor(origins)+"</CORSConfiguration>";
    const put=await bucketCors("PUT",xml);
    if(!put.ok)return {readable:true,status:current.status,updated:false,writeStatus:put.status,detail:put.text.slice(0,180)};
    repaired=true;
  }
  const c=config(), target=c.endpoint+objectPath("chatgpt-studio/cors-probe.txt",c.bucket);
  const preflight=await fetch(target,{method:"OPTIONS",headers:{Origin:origin,"Access-Control-Request-Method":"PUT","Access-Control-Request-Headers":"content-type"},signal:AbortSignal.timeout(12000)});
  const allowOrigin=preflight.headers.get("access-control-allow-origin")||"";
  const allowMethods=preflight.headers.get("access-control-allow-methods")||"";
  const allowHeaders=preflight.headers.get("access-control-allow-headers")||"";
  const ok=(allowOrigin==="*"||allowOrigin===origin)&&/\\bPUT\\b/i.test(allowMethods)&&(/\\*/.test(allowHeaders)||/content-type/i.test(allowHeaders));
  return {readable:true,repaired,preflightStatus:preflight.status,allowOrigin,allowMethods,allowHeaders,ok};
}
\nconst manifestKey=id=>"chatgpt-studio/"+id+"/manifest.json";
async function readManifest(id){return JSON.parse((await storage("GET",manifestKey(id))).toString("utf8"));}
async function writeManifest(id,m){await storage("PUT",manifestKey(id),Buffer.from(JSON.stringify(m)),"application/json");}
const safeEqual=(a,b)=>{const x=Buffer.from(String(a||"")),y=Buffer.from(String(b||""));return x.length===y.length&&crypto.timingSafeEqual(x,y);};
const tokenFrom=req=>String(req.headers.authorization||"").replace(/^Bearer\s+/i,"")||new URL(req.url,"https://local").searchParams.get("token")||"";
async function body(req,limit){if(req.body!==undefined){const b=Buffer.isBuffer(req.body)?req.body:Buffer.from(typeof req.body==="string"?req.body:JSON.stringify(req.body));if(b.length>limit)throw Object.assign(new Error("Запрос превышает допустимый размер."),{status:413});return b;}const chunks=[];let n=0;for await(const c of req){n+=c.length;if(n>limit)throw Object.assign(new Error("Запрос превышает допустимый размер."),{status:413});chunks.push(c);}return Buffer.concat(chunks);}
const cleanName=s=>String(s||"file").replace(/[^\p{L}\p{N}._ -]/gu,"_").slice(0,120)||"file";
function auth(req,m){const token=tokenFrom(req);if(Date.parse(m.expiresAt||"")<=Date.now())return {status:410,error:"Срок хранения пакета истёк."};if(!safeEqual(sha256(token),m.tokenHash))return {status:401,error:"Неверная или истёкшая ссылка доступа."};return null;}
function parseEvents(raw){try{const p=JSON.parse(raw);return Array.isArray(p)?p:Array.isArray(p.events)?p.events:Array.isArray(p.results)?p.results:p.result&&Array.isArray(p.result.events)?p.result.events:[p];}catch{return raw.split(/\r?\n/).filter(Boolean).map(x=>{try{return JSON.parse(x)}catch{return null;}}).filter(Boolean);}}
function transcriptFrom(raw){
 const events=parseEvents(raw),words=[],texts=[];
 for(const item of events){const e=item?.result&&typeof item.result==="object"?{...item,...item.result}:item||{};
  const containers=[e.finalRefinement,e.final_refinement,e.final,e];
  for(const c of containers){const n=c?.normalizedText||c?.normalized_text||c;const a=n?.alternatives?.[0];if(a?.text&&!texts.includes(a.text))texts.push(a.text);if(a?.words)for(const w of a.words){const start=Number(w.startTimeMs??w.start_time_ms??0),end=Number(w.endTimeMs??w.end_time_ms??0);if(w.text)words.push({text:w.text,startMs:start,endMs:end});}}
 }
 words.sort((a,b)=>a.startMs-b.startMs);
 const text=texts.join(" ").replace(/\s+/g," ").trim()||words.map(w=>w.text).join(" ");
 return {text,words,timedText:words.map(w=>"["+((w.startMs||0)/1000).toFixed(3)+"s] "+w.text).join("\n"),eventsCount:events.length};
}
module.exports=async function handler(req,res){
 try{
  const path=new URL(req.url,"https://local").pathname.split("/").filter(Boolean).slice(2);
  if(path[0]!=="projects"&&path[0]!=="health")return json(res,404,{error:"Not found"});
  if(path[0]==="health"&&req.method==="GET"){
   const configured={storage:Boolean(process.env.YANDEX_STORAGE_BUCKET&&process.env.YANDEX_STORAGE_ACCESS_KEY_ID&&process.env.YANDEX_STORAGE_SECRET_ACCESS_KEY),speechkit:Boolean(process.env.YANDEX_API_KEY&&process.env.YANDEX_FOLDER_ID),fish:Boolean(process.env.FISH_API_KEY),openai:Boolean(process.env.OPENAI_API_KEY),accessCode:Boolean(process.env.STUDIO_ACCESS_PASSWORD),ffmpeg:Boolean(ffmpegPath)};
   const query=new URL(req.url,"https://local").searchParams;
   if(query.get("deep")==="1"||query.get("repairCors")==="1"){
    const host=String(req.headers["x-forwarded-host"]||req.headers.host||"audiobook-dialogue-bot-git-cloudflare-gateway-kris-0ee1.vercel.app").split(",")[0].trim();
    const origin="https://"+host;
    const checks={};
    try{
     const key="chatgpt-studio/diagnostics/"+crypto.randomBytes(8).toString("hex")+".txt",marker="audiobook-studio-storage-check";
     try{
      await storage("PUT",key,Buffer.from(marker),"text/plain");
      const [read,head]=await Promise.all([storage("GET",key),storage("HEAD",key)]);
      checks.storageRoundTrip={ok:read.toString("utf8")===marker&&Number(head.get("content-length"))===Buffer.byteLength(marker)};
     }finally{await storage("DELETE",key).catch(()=>{});}
    }catch(e){checks.storageRoundTrip={ok:false,error:String(e.message||e).slice(0,180)}}
    try{checks.cors=await inspectAndRepairCors(origin,query.get("repairCors")==="1")}catch(e){checks.cors={ok:false,error:String(e.message||e).slice(0,180)}}
    try{const r=await fetch("https://api.openai.com/v1/models/gpt-6.3-astra",{headers:{Authorization:"Bearer "+process.env.OPENAI_API_KEY},signal:AbortSignal.timeout(12000)});checks.openai={ok:r.ok,status:r.status};await r.body?.cancel()}catch(e){checks.openai={ok:false,error:String(e.message||e).slice(0,120)}}
    try{const r=await fetch("https://api.fish.audio/model?self=true",{headers:{Authorization:"Bearer "+process.env.FISH_API_KEY},signal:AbortSignal.timeout(12000)});checks.fish={ok:r.ok,status:r.status};await r.body?.cancel()}catch(e){checks.fish={ok:false,error:String(e.message||e).slice(0,120)}}
    try{const r=await fetch("https://operation.api.cloud.yandex.net/operations/studio-diagnostic-no-such-operation",{headers:{Authorization:"Api-Key "+process.env.YANDEX_API_KEY,"x-folder-id":process.env.YANDEX_FOLDER_ID},signal:AbortSignal.timeout(12000)});checks.speechkitAuth={ok:r.status!==401&&r.status!==403&&r.status<500,status:r.status};await r.body?.cancel()}catch(e){checks.speechkitAuth={ok:false,error:String(e.message||e).slice(0,120)}}
    try{await fs.access(ffmpegPath);checks.ffmpeg={ok:true}}catch(e){checks.ffmpeg={ok:false,error:String(e.message||e).slice(0,120)}}
    return json(res,200,{ok:Object.values(checks).every(x=>x.ok!==false),configured,checks});
   }
   return json(res,200,{ok:true,configured});
  }
  if(path[0]==="projects"&&path.length===1&&req.method==="POST"){
   const expected=process.env.STUDIO_ACCESS_PASSWORD||"";
   if(!expected)return json(res,503,{error:"Загрузчик не настроен: требуется STUDIO_ACCESS_PASSWORD."});
   if(!safeEqual(req.headers["x-studio-password"],expected))return json(res,401,{error:"Неверный код доступа."});
   const id=crypto.randomBytes(12).toString("hex"),token=crypto.randomBytes(32).toString("base64url");
   await writeManifest(id,{id,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+14*86400000).toISOString(),tokenHash:sha256(token),files:{},generated:[]});
   return json(res,201,{id,token});
  }
  const id=path[1];if(path[0]!=="projects"||!id||!/^[a-f0-9]{24}$/.test(id))return json(res,404,{error:"Not found"});
  let m;try{m=await readManifest(id);}catch{return json(res,404,{error:"Проект не найден."});}
  const denied=auth(req,m);if(denied)return json(res,denied.status,{error:denied.error});
  const action=path[2],kind=path[3];
  if(path.length===2&&req.method==="GET"){const {tokenHash,...out}=m;return json(res,200,out);}
  if(action==="upload-url"&&req.method==="POST"){
   const b=JSON.parse((await body(req,8192)).toString("utf8")),k=String(b.kind||"");
   if(!["narration","reference","chapter"].includes(k))return json(res,400,{error:"Неизвестный тип файла."});
   const type=String(b.contentType||"application/octet-stream").split(";")[0].toLowerCase();
   const allowed=k==="chapter"?["text/plain","text/markdown","text/x-markdown","application/vnd.openxmlformats-officedocument.wordprocessingml.document","application/octet-stream"]:["audio/mpeg","audio/mp3","audio/mp4","audio/m4a","audio/x-m4a","audio/aac","audio/x-aac","audio/wav","audio/x-wav","audio/flac","audio/ogg","audio/opus","video/mp4","application/octet-stream"];
   if(!allowed.includes(type))return json(res,415,{error:"Неподдерживаемый тип файла."});
   const size=Number(b.size||0),limit=k==="chapter"?MAX_TEXT:MAX_AUDIO;
   if(!Number.isSafeInteger(size)||size<=0||size>limit)return json(res,413,{error:"Файл превышает допустимый размер."});
   const filename=cleanName(b.filename),key="chatgpt-studio/"+id+"/"+k+"/"+crypto.randomBytes(6).toString("hex")+"-"+filename;
   const upload=presignPut(key,type);
   return json(res,200,{...upload,key,kind:k,filename,size,contentType:type});
  }
  if(action==="complete"&&req.method==="POST"){
   const b=JSON.parse((await body(req,8192)).toString("utf8")),k=String(b.kind||"");
   if(!["narration","reference","chapter"].includes(k)||!String(b.key||"").startsWith("chatgpt-studio/"+id+"/"+k+"/"))return json(res,400,{error:"Некорректные данные загрузки."});
   const h=await storage("HEAD",b.key);const actual=Number(h.get("content-length")||0);
   if(!actual||actual> (k==="chapter"?MAX_TEXT:MAX_AUDIO))return json(res,400,{error:"Загруженный объект не найден или превышает лимит."});
   m.files[k]={key:b.key,filename:cleanName(b.filename),contentType:String(b.contentType||"application/octet-stream"),size:actual,uploadedAt:new Date().toISOString()};
   await writeManifest(id,m);return json(res,200,{ok:true,file:m.files[k]});
  }
  if(action==="analysis"&&(req.method==="POST"||req.method==="GET")){
   if(req.method==="GET"){
    if(!m.analysis)return json(res,404,{error:"Анализ ещё не запускался."});
    return json(res,200,{ok:true,analysis:m.analysis});
   }
   if(!process.env.OPENAI_API_KEY)return json(res,503,{error:"Для анализа через ChatGPT добавьте OPENAI_API_KEY в Vercel Environment Variables."});
   if(!m.files?.chapter)return json(res,400,{error:"Сначала загрузите текст главы."});
   if(!m.transcription?.done||!m.transcription?.result?.words?.length)return json(res,409,{error:"Сначала завершите распознавание начитки через SpeechKit."});
   if(!/^text\/(plain|markdown)$/.test(String(m.files.chapter.contentType||"")))return json(res,415,{error:"Для AI-анализа пока нужен TXT или Markdown. DOCX сначала сохраните как TXT."});
   const chapterBytes=await storage("GET",m.files.chapter.key);
   const chapterText=chapterBytes.toString("utf8").replace(/^\uFEFF/,"");
   const analysis=await analyzeWithOpenAI({apiKey:process.env.OPENAI_API_KEY,model:process.env.OPENAI_MODEL||"gpt-6.3-astra",chapterText,transcript:m.transcription.result});
   m.analysis={...analysis,createdAt:new Date().toISOString()};
   await writeManifest(id,m);
   return json(res,200,{ok:true,analysis:m.analysis});
  }
  if(action==="transcription"&&(req.method==="POST"||req.method==="GET")){
   if(!process.env.YANDEX_API_KEY||!process.env.YANDEX_FOLDER_ID)return json(res,503,{error:"SpeechKit не настроен."});
   if(req.method==="POST"){
    if(!m.files?.narration)return json(res,400,{error:"Сначала загрузите начитку."});
    if(m.transcription?.operationId&&!m.transcription.done)return json(res,409,{error:"Распознавание уже запущено."});
    const f=m.files.narration,formats={"audio/mpeg":"MP3","audio/mp3":"MP3","audio/wav":"WAV","audio/x-wav":"WAV","audio/flac":"FLAC","audio/mp4":"MP4","audio/m4a":"MP4","audio/x-m4a":"MP4","video/mp4":"MP4","audio/ogg":"OGG_OPUS","audio/opus":"OGG_OPUS"};
    const ct=formats[f.contentType];if(!ct)return json(res,415,{error:"SpeechKit не поддерживает формат "+f.contentType});
    const uri="https://storage.yandexcloud.net/"+process.env.YANDEX_STORAGE_BUCKET+"/"+f.key.split("/").map(encodeURIComponent).join("/");
    const model={model:"general",language_restriction:{restriction_type:"WHITELIST",language_code:["ru-RU"]},audio_format:{container_audio:{container_audio_type:ct}}};
    const r=await fetch("https://stt.api.cloud.yandex.net/stt/v3/recognizeFileAsync",{method:"POST",headers:{"content-type":"application/json","Authorization":"Api-Key "+process.env.YANDEX_API_KEY,"x-folder-id":process.env.YANDEX_FOLDER_ID},body:JSON.stringify({uri,recognition_model:model})});
    const d=await r.json().catch(()=>({}));if(!r.ok||!d.id)return json(res,502,{error:"SpeechKit не запустил задачу ("+r.status+"): "+String(d.message||d.error?.message||"").slice(0,250)});
    m.transcription={operationId:d.id,startedAt:new Date().toISOString(),done:false};await writeManifest(id,m);return json(res,202,{ok:true,status:"processing",operationId:d.id});
   }
   if(!m.transcription?.operationId)return json(res,404,{error:"Распознавание ещё не запускалось."});
   if(m.transcription.result)return json(res,200,{ok:true,status:"done",transcript:m.transcription.result});
   const headers={"Authorization":"Api-Key "+process.env.YANDEX_API_KEY,"x-folder-id":process.env.YANDEX_FOLDER_ID};
   const s=await fetch("https://operation.api.cloud.yandex.net/operations/"+encodeURIComponent(m.transcription.operationId),{headers}),sd=await s.json().catch(()=>({}));
   if(!s.ok)return json(res,502,{error:"Не удалось проверить статус SpeechKit."});
   if(!sd.done)return json(res,202,{ok:true,status:"processing"});
   if(sd.error)return json(res,502,{error:"SpeechKit завершил распознавание с ошибкой: "+String(sd.error.message||"").slice(0,250)});
   const rr=await fetch("https://stt.api.cloud.yandex.net/stt/v3/getRecognition?operation_id="+encodeURIComponent(m.transcription.operationId),{headers}),raw=await rr.text();
   if(!rr.ok)return json(res,502,{error:"Не удалось получить расшифровку ("+rr.status+")."});
   const t=transcriptFrom(raw);m.transcription={...m.transcription,done:true,completedAt:new Date().toISOString(),result:t};await writeManifest(id,m);
   return json(res,200,{ok:true,status:"done",transcript:t});
  }
  if(action==="tts"&&req.method==="POST"){
   if(!process.env.FISH_API_KEY)return json(res,503,{error:"Fish Audio не настроен."});
   if((m.generated||[]).length>=50)return json(res,429,{error:"Достигнут лимит в 50 фрагментов."});
   const b=JSON.parse((await body(req,128*1024)).toString("utf8")),text=String(b.text||"").trim(),referenceId=String(b.referenceId||"").trim(),direction=String(b.deliveryDirection||"").replace(/[\[\]<>]/g," ").trim().slice(0,420);
   if(!text||text.length>5000||!referenceId)return json(res,400,{error:"Нужны text (до 5000 символов) и referenceId."});
   const r=await fetch("https://api.fish.audio/v1/tts",{method:"POST",headers:{"Authorization":"Bearer "+process.env.FISH_API_KEY,"Content-Type":"application/json","model":"s3-pro-free"},body:JSON.stringify({text:(direction?"["+direction+"] ":"")+text,reference_id:referenceId,language:"ru",format:"mp3",mp3_bitrate:128})});
   if(!r.ok)return json(res,502,{error:"Fish Audio TTS ("+r.status+"): "+(await r.text()).slice(0,250)});
   const audio=Buffer.from(await r.arrayBuffer());if(!audio.length)return json(res,502,{error:"Fish Audio вернул пустой файл."});
   const clipId=crypto.randomBytes(8).toString("hex"),key="chatgpt-studio/"+id+"/generated/"+clipId+".mp3";
   await storage("PUT",key,audio,"audio/mpeg");m.generated=m.generated||[];m.generated.push({id:clipId,key,size:audio.length,createdAt:new Date().toISOString(),text,referenceId,speaker:String(b.speaker||"").slice(0,80),insertAtMs:Number.isFinite(Number(b.insertAtMs))?Math.max(0,Math.round(Number(b.insertAtMs))):null,chapterOrder:Number.isFinite(Number(b.chapterOrder))?Math.max(0,Math.round(Number(b.chapterOrder))):null,deliveryDirection:direction});await writeManifest(id,m);
   return json(res,200,{ok:true,clipId,size:audio.length,downloadUrl:"/api/studio/projects/"+id+"/generated/"+clipId+"?token="+encodeURIComponent(tokenFrom(req))});
  }
  if(action==="assemble"&&(req.method==="POST"||req.method==="GET")){
   if(req.method==="GET"){
    if(!m.assembly)return json(res,404,{error:"Итоговый MP3 ещё не собран."});
    return json(res,200,{ok:true,assembly:{...m.assembly,downloadUrl:presignGet(m.assembly.key)}});
   }
   if(!ffmpegPath)return json(res,503,{error:"FFmpeg не установлен в сборке Vercel."});
   const source=m.files?.narration;
   if(!source)return json(res,400,{error:"В проекте нет исходной начитки."});
   if(!["audio/mpeg","audio/mp3"].includes(String(source.contentType||"").toLowerCase()))return json(res,415,{error:"Для серверной сборки исходная начитка должна быть MP3."});
   const clips=(m.generated||[]).filter(x=>x.key);
   if(!clips.length)return json(res,400,{error:"Сначала сгенерируйте хотя бы одну реплику."});
   const invalid=clips.filter(x=>!Number.isInteger(x.insertAtMs)||!String(x.text||"").trim());
   if(invalid.length)return json(res,409,{error:"Есть реплики без таймкода или текста. Исправьте их в монтажном списке."});
   if(clips.length>50)return json(res,429,{error:"За один раз можно собрать не более 50 реплик."});
   const temp=await fs.mkdtemp(path.join(os.tmpdir(),"audiobook-"));
   try{
    const sourceBytes=await storage("GET",source.key);
    const duration=mp3Duration(sourceBytes);
    if(clips.some(x=>x.insertAtMs/1000>duration))return json(res,400,{error:"Таймкод одной из реплик выходит за длительность исходной записи ("+duration.toFixed(1)+" сек.)."});
    let totalBytes=sourceBytes.length;
    const sourcePath=path.join(temp,"narration.mp3");
    await fs.writeFile(sourcePath,sourceBytes);
    const args=["-hide_banner","-loglevel","error","-i",sourcePath];
    const ordered=[...clips].sort((a,b)=>a.insertAtMs-b.insertAtMs||(a.chapterOrder??0)-(b.chapterOrder??0));
    for(let i=0;i<ordered.length;i++){
     const bytes=await storage("GET",ordered[i].key);totalBytes+=bytes.length;
     if(totalBytes>350*1024*1024)return json(res,413,{error:"Суммарный размер исходника и реплик превышает лимит серверной сборки."});
     await fs.writeFile(path.join(temp,"clip-"+i+".mp3"),bytes);
     args.push("-i",path.join(temp,"clip-"+i+".mp3"));
    }
    const graph=buildFilterGraph(ordered,duration),outputPath=path.join(temp,"audiobook-restored.mp3");
    args.push("-filter_complex",graph.filterComplex,"-map","[out]","-c:a","libmp3lame","-b:a","128k","-ar","44100","-ac","2","-write_xing","0","-id3v2_version","0","-write_id3v1","0",outputPath);
    await new Promise((resolve,reject)=>{
     const child=spawn(ffmpegPath,args,{stdio:["ignore","ignore","pipe"]});let stderr="";
     child.stderr.on("data",chunk=>{if(stderr.length<5000)stderr+=chunk.toString().slice(0,5000-stderr.length)});
     const timer=setTimeout(()=>{child.kill("SIGKILL");reject(Object.assign(new Error("Сборка превысила лимит времени Vercel. Попробуйте уменьшить количество реплик."),{status:504}))},245000);
     child.on("error",error=>{clearTimeout(timer);reject(error)});
     child.on("close",code=>{clearTimeout(timer);if(code===0)resolve();else reject(Object.assign(new Error("FFmpeg не смог собрать MP3: "+stderr.slice(0,700)),{status:502}))});
    });
    const output=await fs.readFile(outputPath);
    if(!output.length)return json(res,502,{error:"FFmpeg создал пустой MP3."});
    const key="chatgpt-studio/"+id+"/assembled/audiobook-restored-"+Date.now()+".mp3";
    await storage("PUT",key,output,"audio/mpeg");
    m.assembly={key,size:output.length,createdAt:new Date().toISOString(),durationSeconds:duration,clipCount:ordered.length};
    await writeManifest(id,m);
    return json(res,200,{ok:true,assembly:{...m.assembly,downloadUrl:presignGet(key)}});
   }finally{await fs.rm(temp,{recursive:true,force:true}).catch(()=>{})}
  }
  if(action==="timeline"&&req.method==="GET"){
   const entries=(m.generated||[]).map(clip=>({
    id:clip.id,text:clip.text,speaker:clip.speaker||null,referenceId:clip.referenceId,
    insertAtMs:Number.isInteger(clip.insertAtMs)?clip.insertAtMs:null,
    chapterOrder:Number.isInteger(clip.chapterOrder)?clip.chapterOrder:null,
    createdAt:clip.createdAt,downloadUrl:presignGet(clip.key),
    warnings:[...(Number.isInteger(clip.insertAtMs)?[]:["missing-timestamp"])]
   })).sort((a,b)=>(a.insertAtMs??Number.MAX_SAFE_INTEGER)-(b.insertAtMs??Number.MAX_SAFE_INTEGER)||(a.chapterOrder??0)-(b.chapterOrder??0));
   return json(res,200,{ok:true,timeline:{generatedCount:entries.length,scheduledCount:entries.filter(x=>x.insertAtMs!==null).length,needsReviewCount:entries.filter(x=>x.warnings.length||!x.speaker).length,entries}});
  }
  if(action==="files"&&req.method==="GET"){
   const f=m.files?.[kind];if(!f)return json(res,404,{error:"Файл не найден."});
   res.statusCode=302;res.setHeader("location",presignGet(f.key));res.setHeader("cache-control","no-store");return res.end();
  }
  if(action==="generated"&&req.method==="GET"){
   const clip=(m.generated||[]).find(x=>x.id===kind);if(!clip)return json(res,404,{error:"Аудиофрагмент не найден."});
   res.statusCode=302;res.setHeader("location",presignGet(clip.key));res.setHeader("cache-control","no-store");return res.end();
  }
  return json(res,405,{error:"Method not allowed"});
 }catch(e){console.error("studio api error",e);return json(res,e.status||500,{error:e.status?e.message:"Внутренняя ошибка студии."});}
};
