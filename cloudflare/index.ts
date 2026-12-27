import { alignChapterToTranscript } from "../src/dialogue-aligner.js";
import { transcriptFrom } from "./speechkit-parser.js";
import { buildTimeline } from "./timeline.js";
const MAX_AUDIO=250*1024*1024,MAX_TEXT=10*1024*1024;
export default { async fetch(request,env) {
 const u=new URL(request.url),p=u.pathname.split("/").filter(Boolean);
 try {
  if(request.method==="GET"&&u.pathname==="/")return new Response(PAGE,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
  if(request.method==="GET"&&u.pathname==="/api/health")return json({ok:true,service:"audiobook-worker",configured:!!(env.CREDENTIALS&&env.ENCRYPTION_KEY&&env.STUDIO_ACCESS_PASSWORD)});
  if(u.pathname==="/api/connect"&&request.method==="POST")return await connect(request,env);
  if(p[0]!=="api"||p[1]!=="projects")return json({error:"Not found"},404);
  if(p.length===2&&request.method==="POST") {
   if(!passwordOk(request,env))return json({error:"Неверный код доступа."},401);
   const c=await getCredentials(request,env); if(!c)return json({error:"Сначала подключи API-ключи."},400);
   const id=hex(crypto.getRandomValues(new Uint8Array(12))),token=base64url(crypto.getRandomValues(new Uint8Array(32)));
   const m={id,connectionId:request.headers.get("x-connection-id"),createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+14*86400000).toISOString(),tokenHash:await sha256(token),files:{},generated:[]};
   await env.CREDENTIALS.put("project:"+id,JSON.stringify(m),{expirationTtl:14*86400});
   return json({id,token},201);
  }
  const id=p[2];if(!id||!/^[a-f0-9]{24}$/.test(id))return json({error:"Проект не найден."},404);
  const m=await getManifest(env,id);if(!m)return json({error:"Проект не найден."},404);
  const denied=await auth(request,m);if(denied)return json(denied,denied.status);
  const c=await getCredentialsById(env,m.connectionId);if(!c)return json({error:"Подключение API не найдено."},424);
  const action=p[3],kind=p[4];
  if(p.length===3&&request.method==="GET"){const {tokenHash,...out}=m;return json(out);}
  if(action==="upload-url"&&request.method==="POST"){
   const b=await request.json(),k=String(b.kind||"");
   if(!["narration","reference","chapter"].includes(k))return json({error:"Неизвестный тип файла."},400);
   const ct=String(b.contentType||"application/octet-stream").split(";")[0].toLowerCase();
   const allowed=k==="chapter"?["text/plain","text/markdown","application/octet-stream"]:["audio/mpeg","audio/mp3","audio/mp4","audio/x-m4a","audio/wav","audio/x-wav","audio/flac","audio/ogg","audio/opus","application/octet-stream"];
   if(!allowed.includes(ct))return json({error:"Неподдерживаемый тип файла."},415);
   const size=Number(b.size||0),limit=k==="chapter"?MAX_TEXT:MAX_AUDIO;
   if(!Number.isSafeInteger(size)||size<=0||size>limit)return json({error:"Файл превышает допустимый размер."},413);
   const filename=cleanName(b.filename),key="chatgpt-studio/"+id+"/"+k+"/"+hex(crypto.getRandomValues(new Uint8Array(6)))+"-"+filename;
   const upload=await presign(c,"PUT",key,ct,900);
   return json({...upload,key,kind:k,filename,size,contentType:ct});
  }
  if(action==="complete"&&request.method==="POST"){
   const b=await request.json(),k=String(b.kind||""),key=String(b.key||"");
   if(!["narration","reference","chapter"].includes(k)||!key.startsWith("chatgpt-studio/"+id+"/"+k+"/"))return json({error:"Некорректные данные загрузки."},400);
   const h=await storageRequest(c,"HEAD",key);const actual=Number(h.headers.get("content-length")||0);
   if(!actual||actual>(k==="chapter"?MAX_TEXT:MAX_AUDIO))return json({error:"Загруженный объект не найден или превышает лимит."},400);
   m.files[k]={key,filename:cleanName(b.filename),contentType:String(b.contentType||"application/octet-stream"),size:actual,uploadedAt:new Date().toISOString()};
   await saveManifest(env,m);return json({ok:true,file:m.files[k]});
  }
  if(action==="analysis"&&request.method==="POST"){
   if(!m.files?.chapter)return json({error:"Сначала загрузи текст главы."},400);
   if(!m.transcription?.done||!m.transcription?.result?.words?.length)return json({error:"Сначала заверши распознавание начитки со словами и таймкодами."},409);
   const chapterResponse=await storageRequest(c,"GET",m.files.chapter.key);
   const chapterText=await chapterResponse.text();
   if(!chapterText.trim()||chapterText.length>MAX_TEXT)return json({error:"Текст главы пуст или превышает допустимый размер."},400);
   const result=alignChapterToTranscript(chapterText,m.transcription.result.words);
   m.analysis={createdAt:new Date().toISOString(),method:result.method,stats:result.stats,missing:result.missing,review:result.review,timingConflicts:result.timingConflicts};
   await saveManifest(env,m);
   return json({ok:true,analysis:m.analysis});
  }
  if(action==="analysis"&&request.method==="GET"){
   if(!m.analysis)return json({error:"Сопоставление ещё не запускалось."},404);
   return json({ok:true,analysis:m.analysis});
  }
  if(action==="transcription"&&(request.method==="POST"||request.method==="GET")){
   if(!m.files?.narration)return json({error:"Сначала загрузи начитку."},400);
   const headers={"Authorization":"Api-Key "+c.yandexApiKey,"x-folder-id":c.yandexFolderId};
   if(request.method==="POST"){
    if(m.transcription?.operationId&&!m.transcription.done)return json({error:"Распознавание уже запущено."},409);
    const f=m.files.narration,formats={"audio/mpeg":"MP3","audio/mp3":"MP3","audio/wav":"WAV","audio/x-wav":"WAV","audio/flac":"FLAC","audio/mp4":"MP4","audio/x-m4a":"MP4","audio/ogg":"OGG_OPUS","audio/opus":"OGG_OPUS"},fmt=formats[f.contentType];
    if(!fmt)return json({error:"SpeechKit не поддерживает формат "+f.contentType},415);
    const uri=c.storageEndpoint+"/"+c.storageBucket+"/"+f.key.split("/").map(encodeURIComponent).join("/");
    const model={model:"general",language_restriction:{restriction_type:"WHITELIST",language_code:["ru-RU"]},audio_format:{container_audio:{container_audio_type:fmt}}};
    const r=await fetch("https://stt.api.cloud.yandex.net/stt/v3/recognizeFileAsync",{method:"POST",headers:{...headers,"content-type":"application/json"},body:JSON.stringify({uri,recognition_model:model})});
    const d=await r.json().catch(()=>({}));if(!r.ok||!d.id)return json({error:"SpeechKit не запустил задачу ("+r.status+")."},502);
    m.transcription={operationId:d.id,startedAt:new Date().toISOString(),done:false};await saveManifest(env,m);return json({ok:true,status:"processing",operationId:d.id},202);
   }
   if(!m.transcription?.operationId)return json({error:"Распознавание ещё не запускалось."},404);
   if(m.transcription.result)return json({ok:true,status:"done",transcript:m.transcription.result});
   const st=await fetch("https://operation.api.cloud.yandex.net/operations/"+encodeURIComponent(m.transcription.operationId),{headers}),sd=await st.json().catch(()=>({}));
   if(!st.ok)return json({error:"Не удалось проверить статус SpeechKit."},502);
   if(!sd.done)return json({ok:true,status:"processing"},202);
   if(sd.error)return json({error:"SpeechKit завершил распознавание с ошибкой."},502);
   const rr=await fetch("https://stt.api.cloud.yandex.net/stt/v3/getRecognition?operation_id="+encodeURIComponent(m.transcription.operationId),{headers}),raw=await rr.text();
   if(!rr.ok)return json({error:"Не удалось получить расшифровку."},502);
   const transcript=transcriptFrom(raw);m.transcription={...m.transcription,done:true,completedAt:new Date().toISOString(),result:transcript};await saveManifest(env,m);
   return json({ok:true,status:"done",transcript});
  }
  if(action==="tts"&&request.method==="POST"){
   if((m.generated||[]).length>=50)return json({error:"Достигнут лимит в 50 фрагментов."},429);
   const b=await request.json(),textValue=String(b.text||"").trim(),referenceId=String(b.referenceId||"").trim(),direction=String(b.deliveryDirection||"").replace(/[\[\]<>]/g," ").trim().slice(0,420);
   if(!textValue||textValue.length>5000||!referenceId)return json({error:"Нужны text (до 5000 символов) и referenceId."},400);
   const r=await fetch("https://api.fish.audio/v1/tts",{method:"POST",headers:{"Authorization":"Bearer "+c.fishApiKey,"Content-Type":"application/json","model":"s3-pro-free"},body:JSON.stringify({text:(direction?"["+direction+"] ":"")+textValue,reference_id:referenceId,language:"ru",format:"mp3",mp3_bitrate:128})});
   if(!r.ok)return json({error:"Fish Audio TTS вернул ошибку ("+r.status+")."},502);
   const audio=await r.arrayBuffer();if(!audio.byteLength)return json({error:"Fish Audio вернул пустой файл."},502);
   const clipId=hex(crypto.getRandomValues(new Uint8Array(8))),key="chatgpt-studio/"+id+"/generated/"+clipId+".mp3";
   await storageRequest(c,"PUT",key,audio,"audio/mpeg");m.generated=m.generated||[];m.generated.push({id:clipId,key,size:audio.byteLength,createdAt:new Date().toISOString(),text:textValue,referenceId,speaker:String(b.speaker||"").slice(0,80),insertAtMs:Number.isFinite(Number(b.insertAtMs))?Math.max(0,Math.round(Number(b.insertAtMs))):null,chapterOrder:Number.isFinite(Number(b.chapterOrder))?Math.max(0,Math.round(Number(b.chapterOrder))):null,deliveryDirection:direction});await saveManifest(env,m);
   const dl=await presign(c,"GET",key,"",900);return json({ok:true,clipId,size:audio.byteLength,downloadUrl:dl.url});
  }
  if(action==="files"&&request.method==="GET"){
   const f=m.files?.[kind];if(!f)return json({error:"Файл не найден."},404);
   const dl=await presign(c,"GET",f.key,"",900);return Response.redirect(dl.url,302);
  }
  if(action==="generated"&&request.method==="GET"){
   const clip=(m.generated||[]).find(x=>x.id===kind);if(!clip)return json({error:"Аудиофрагмент не найден."},404);
   const dl=await presign(c,"GET",clip.key,"",900);return Response.redirect(dl.url,302);
  }
  if(action==="timeline"&&request.method==="GET"){
   const timeline=buildTimeline(m);
   const entries=await Promise.all(timeline.entries.map(async entry=>{
    const clip=(m.generated||[]).find(item=>item.id===entry.id);
    if(!clip?.key)return {...entry,downloadUrl:null};
    const dl=await presign(c,"GET",clip.key,"",900);
    return {...entry,downloadUrl:dl.url};
   }));
   return json({ok:true,timeline:{...timeline,entries}});
  }
  return json({error:"Not found"},404);
 } catch(e) { return json({error:e?.publicMessage||"Внутренняя ошибка сервиса."},e?.status||500); }
}};
function json(v,s=200){return new Response(JSON.stringify(v),{status:s,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}})}
function hex(a){return [...a].map(x=>x.toString(16).padStart(2,"0")).join("")}
function base64url(a){let b="";for(const x of a)b+=String.fromCharCode(x);return btoa(b).replace(/=/g,"").replace(/\+/g,"-").replace(/\//g,"_")}
function cleanName(s){return String(s||"file").replace(/[^\p{L}\p{N}._ -]/gu,"_").slice(0,120)||"file"}
function passwordOk(r,e){return !!e.STUDIO_ACCESS_PASSWORD&&constantTimeEqual(r.headers.get("x-studio-password")||"",e.STUDIO_ACCESS_PASSWORD)}
function constantTimeEqual(a,b){const x=new TextEncoder().encode(a),y=new TextEncoder().encode(b);if(x.length!==y.length)return false;let d=0;for(let i=0;i<x.length;i++)d|=x[i]^y[i];return d===0}
async function sha256(v){const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(v));return hex(new Uint8Array(d))}
async function encrypt(v,keyText){const raw=Uint8Array.from(atob(keyText),c=>c.charCodeAt(0));if(raw.length!==32)throw new Error();const k=await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["encrypt"]),iv=crypto.getRandomValues(new Uint8Array(12)),ct=await crypto.subtle.encrypt({name:"AES-GCM",iv},k,new TextEncoder().encode(v));return {iv:b64(iv),ciphertext:b64(new Uint8Array(ct)),version:1}}
async function decrypt(obj,keyText){const raw=Uint8Array.from(atob(keyText),c=>c.charCodeAt(0)),k=await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["decrypt"]),plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:unb64(obj.iv)},k,unb64(obj.ciphertext));return JSON.parse(new TextDecoder().decode(plain))}
function b64(a){let s="";for(const x of a)s+=String.fromCharCode(x);return btoa(s)}
function unb64(s){return Uint8Array.from(atob(s),c=>c.charCodeAt(0))}
async function connect(r,e){if(!passwordOk(r,e)||!e.CREDENTIALS||!e.ENCRYPTION_KEY)return json({error:"Сервис ещё не настроен или неверный код доступа."},401);let b;try{b=await r.json()}catch{return json({error:"Некорректный JSON."},400)}
 const {yandexApiKey,yandexFolderId,fishApiKey,storageBucket,storageAccessKeyId,storageSecretAccessKey,storageRegion,storageEndpoint}=b||{};
 if(![yandexApiKey,yandexFolderId,fishApiKey,storageBucket,storageAccessKeyId,storageSecretAccessKey].every(x=>typeof x==="string"&&x.trim()))return json({error:"Заполнены не все обязательные поля."},400);
 const ep=String(storageEndpoint||"https://storage.yandexcloud.net");let u;try{u=new URL(ep)}catch{return json({error:"Некорректный адрес хранилища."},400)}
 if(u.protocol!=="https:"||u.hostname!=="storage.yandexcloud.net"||u.pathname!=="/"||u.search||u.hash)return json({error:"Поддерживается только стандартный адрес Yandex Object Storage без дополнительных путей."},400);
 if(!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(String(storageBucket).trim()))return json({error:"Некорректное имя бакета."},400);
 if(!/^[a-z0-9-]{3,63}$/.test(String(storageRegion||"ru-central1").trim()))return json({error:"Некорректный регион хранилища."},400);
 const id=crypto.randomUUID(),bundle={yandexApiKey:yandexApiKey.trim(),yandexFolderId:yandexFolderId.trim(),fishApiKey:fishApiKey.trim(),storageBucket:storageBucket.trim(),storageAccessKeyId:storageAccessKeyId.trim(),storageSecretAccessKey:storageSecretAccessKey.trim(),storageRegion:String(storageRegion||"ru-central1"),storageEndpoint:u.origin};
 const enc=await encrypt(JSON.stringify(bundle),e.ENCRYPTION_KEY);await e.CREDENTIALS.put("connection:"+id,JSON.stringify(enc),{expirationTtl:14*86400});return json({ok:true,connectionId:id},201)}
async function getCredentials(r,e){return getCredentialsById(e,r.headers.get("x-connection-id"))}
async function getCredentialsById(e,id){if(!id||!e.CREDENTIALS||!e.ENCRYPTION_KEY)return null;const v=await e.CREDENTIALS.get("connection:"+id);if(!v)return null;try{return await decrypt(JSON.parse(v),e.ENCRYPTION_KEY)}catch{return null}}
async function getManifest(e,id){const s=await e.CREDENTIALS.get("project:"+id);return s?JSON.parse(s):null}
async function saveManifest(e,m){await e.CREDENTIALS.put("project:"+m.id,JSON.stringify(m),{expirationTtl:14*86400})}
async function auth(r,m){if(Date.parse(m.expiresAt)<=Date.now())return {status:410,error:"Срок хранения проекта истёк."};const t=(r.headers.get("authorization")||"").replace(/^Bearer\s+/i,"")||new URL(r.url).searchParams.get("token")||"";return await sha256(t)===m.tokenHash?null:{status:401,error:"Неверная ссылка доступа."}}
function enc(v){return encodeURIComponent(v).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase())}
async function hmac(key,data){const k=await crypto.subtle.importKey("raw",key,{name:"HMAC",hash:"SHA-256"},false,["sign"]);return new Uint8Array(await crypto.subtle.sign("HMAC",k,new TextEncoder().encode(data)))}
async function digest(v){return hex(new Uint8Array(await crypto.subtle.digest("SHA-256",v)))}
async function signingKey(secret,date,region){let k=await hmac(new TextEncoder().encode("AWS4"+secret),date);k=await hmac(k,region);k=await hmac(k,"s3");return hmac(k,"aws4_request")}
function objectPath(c,key){return "/"+enc(c.storageBucket)+"/"+key.split("/").map(enc).join("/")}
async function presign(c,method,key,contentType="",expires=900){const u=new URL(c.storageEndpoint),now=new Date(),amz=now.toISOString().replace(/[:-]|\.\d{3}/g,""),date=amz.slice(0,8),scope=date+"/"+c.storageRegion+"/s3/aws4_request",credential=c.storageAccessKeyId+"/"+scope;
 const params={"X-Amz-Algorithm":"AWS4-HMAC-SHA256","X-Amz-Credential":credential,"X-Amz-Date":amz,"X-Amz-Expires":String(expires),"X-Amz-SignedHeaders":"host"},query=Object.keys(params).sort().map(k=>enc(k)+"="+enc(params[k])).join("&"),uri=objectPath(c,key);
 const canonical=[method,uri,query,"host:"+u.host+"\n","host","UNSIGNED-PAYLOAD"].join("\n"),sig=hex(await hmac(await signingKey(c.storageSecretAccessKey,date,c.storageRegion),["AWS4-HMAC-SHA256",amz,scope,await digest(new TextEncoder().encode(canonical))].join("\n")));
 return {url:c.storageEndpoint+uri+"?"+query+"&X-Amz-Signature="+sig,headers:method==="PUT"?{"Content-Type":contentType}:{},expiresIn:expires}}
async function storageRequest(c,method,key,body,contentType){const u=new URL(c.storageEndpoint),uri=objectPath(c,key),now=new Date(),amz=now.toISOString().replace(/[:-]|\.\d{3}/g,""),date=amz.slice(0,8),payload=body||new Uint8Array(),hash=await digest(payload),signedHeaders=(contentType?"content-type;":"")+"host;x-amz-content-sha256;x-amz-date",canonicalHeaders=(contentType?"content-type:"+contentType+"\n":"")+"host:"+u.host+"\n"+"x-amz-content-sha256:"+hash+"\n"+"x-amz-date:"+amz+"\n",canonical=[method,uri,"",canonicalHeaders,signedHeaders,hash].join("\n"),scope=date+"/"+c.storageRegion+"/s3/aws4_request",sig=hex(await hmac(await signingKey(c.storageSecretAccessKey,date,c.storageRegion),["AWS4-HMAC-SHA256",amz,scope,await digest(new TextEncoder().encode(canonical))].join("\n")));
 const headers={"x-amz-content-sha256":hash,"x-amz-date":amz,"authorization":"AWS4-HMAC-SHA256 Credential="+c.storageAccessKeyId+"/"+scope+", SignedHeaders="+signedHeaders+", Signature="+sig};if(contentType)headers["content-type"]=contentType;
 const resp=await fetch(c.storageEndpoint+uri,{method,headers,body:method==="PUT"?payload:undefined});if(!resp.ok)throw Object.assign(new Error("storage"),{status:502});return resp}
const PAGE = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Аудиокнига — студия</title><style>
:root{color-scheme:light}*{box-sizing:border-box}body{font:16px system-ui;background:#f3f4f6;margin:0;padding:16px;color:#202124}main{max-width:680px;margin:3vh auto;background:white;padding:22px;border-radius:16px;box-shadow:0 4px 24px #0001}h2{margin-top:0}label{display:block;font-weight:600;margin:14px 0 6px}input,textarea{width:100%;padding:12px;border:1px solid #ccd0d7;border-radius:9px;font:inherit}input[type=file]{padding:9px}button{margin-top:16px;padding:12px 18px;background:#202124;color:white;border:0;border-radius:9px;font:inherit}button:disabled{opacity:.5}section{border-top:1px solid #e5e7eb;margin-top:22px;padding-top:18px}#status{white-space:pre-wrap;margin-top:14px;color:#245}small{color:#666}textarea{min-height:180px}#workspace{display:none}.muted{color:#666;font-size:14px}
</style><main><h2>Студия аудиокниги</h2><p class="muted">Сначала подключи сервисы. Ключи передаются по HTTPS и сохраняются зашифрованными; не отправляй их в чат.</p>
<form id="connect"><label>Код доступа к странице</label><input id="pw" type="password" required autocomplete="current-password"><label>Yandex SpeechKit API key</label><input id="yk" type="password" required autocomplete="off"><label>Yandex Cloud Folder ID</label><input id="yf" required autocomplete="off"><label>Fish Audio API key</label><input id="fk" type="password" required autocomplete="off"><section><h3>Yandex Object Storage</h3><label>Имя бакета</label><input id="sb" required autocomplete="off"><label>Access Key ID</label><input id="sak" type="password" required autocomplete="off"><label>Secret Access Key</label><input id="ssk" type="password" required autocomplete="off"><label>Регион</label><input id="sr" value="ru-central1" required><label>Адрес хранилища</label><input id="se" value="https://storage.yandexcloud.net" required></section><button id="save">Подключить и создать проект</button></form>
<div id="workspace"><section><h3>1. Загрузка файлов</h3><p class="muted">Начитка — аудио до 250 МБ. Текст главы — TXT или Markdown (MD). Референс необязателен.</p><label>Начитка диктора</label><input id="narration" type="file" accept="audio/*"><button data-upload="narration">Загрузить начитку</button><label>Текст главы</label><input id="chapter" type="file" accept=".txt,.md,text/plain,text/markdown"><button data-upload="chapter">Загрузить текст</button><label>Референс аудио (необязательно)</label><input id="reference" type="file" accept="audio/*"><button data-upload="reference">Загрузить референс</button></section>
<section><h3>2. Распознавание начитки</h3><button id="stt">Распознать речь через Yandex SpeechKit</button><p class="muted">Распознавание может занять несколько минут. Статус обновляется автоматически.</p><textarea id="transcript" placeholder="Здесь появится распознанный текст и временные метки слов." readonly></textarea><button id="copyTranscript">Скопировать расшифровку</button></section>
<section><h3>3. Сопоставление главы и начитки</h3><p class="muted">Черновое алгоритмическое сопоставление авторского текста с распознанными словами (это пока не анализ ChatGPT). Покажет вероятные пропуски и неоднозначные места; эвристические подсказки по персонажам нужно проверить вручную. Ничего не отправляется на озвучку без отдельного нажатия.</p><button id="analyze">Найти пропущенные реплики</button><div id="analysis"></div><button id="refreshTimeline">Показать список созданных реплик и таймкоды</button><div id="timeline"></div></section><section><h3>4. Генерация отдельной реплики</h3><p class="muted">После того как реплики и голоса будут определены, здесь можно проверить генерацию каждой фразы через Fish Audio.</p><label>Текст реплики</label><textarea id="line" rows="3"></textarea><label>Fish Audio voice/reference ID</label><input id="voice" placeholder="ID голоса"><button id="tts">Сгенерировать реплику</button><div id="clip"></div></section></div>
<div id="status" role="status"></div><small>Сопоставление текста с начиткой и генерация отдельных реплик подключены. Автоматическая финальная сборка MP3 пока не реализована.</small></main>
<script>
const $=id=>document.getElementById(id),status=m=>$('status').textContent=m;let project=null,connectionId=null,password='';
async function api(path,method='GET',body){const r=await fetch(path,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(password?{'x-studio-password':password}:{}),...(connectionId?{'x-connection-id':connectionId}:{}),...(project?{authorization:'Bearer '+project.token}:{})},body:body?JSON.stringify(body):undefined});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'Ошибка запроса');return d}
$('connect').addEventListener('submit',async e=>{e.preventDefault();$('save').disabled=true;password=$('pw').value;status('Шифрую ключи и создаю рабочий проект…');try{const r=await fetch('/api/connect',{method:'POST',headers:{'content-type':'application/json','x-studio-password':password},body:JSON.stringify({yandexApiKey:$('yk').value,yandexFolderId:$('yf').value,fishApiKey:$('fk').value,storageBucket:$('sb').value,storageAccessKeyId:$('sak').value,storageSecretAccessKey:$('ssk').value,storageRegion:$('sr').value,storageEndpoint:$('se').value})});const d=await r.json();if(!r.ok)throw Error(d.error||'Не удалось сохранить ключи');connectionId=d.connectionId;project=await api('/api/projects','POST');$('connect').style.display='none';$('workspace').style.display='block';for(const id of ['pw','yk','yf','fk','sak','ssk'])$(id).value='';status('Подключение сохранено. Проект создан. ID проекта: '+project.id)}catch(err){status('Ошибка: '+err.message)}finally{$('save').disabled=false}});
document.querySelectorAll('[data-upload]').forEach(btn=>btn.addEventListener('click',async()=>{const kind=btn.dataset.upload,file=$(kind).files[0];if(!file){status('Сначала выбери файл.');return}btn.disabled=true;try{status('Подготавливаю защищённую загрузку…');const up=await api('/api/projects/'+project.id+'/upload-url','POST',{kind,filename:file.name,contentType:file.type||'application/octet-stream',size:file.size});const sent=await fetch(up.url,{method:'PUT',headers:up.headers,body:file});if(!sent.ok)throw Error('Хранилище отклонило загрузку ('+sent.status+'). Возможно, ещё не настроен CORS бакета.');await api('/api/projects/'+project.id+'/complete','POST',{kind,key:up.key,filename:file.name,contentType:up.contentType});status('Файл загружен: '+file.name)}catch(err){status('Ошибка загрузки: '+err.message)}finally{btn.disabled=false}}));
$('stt').addEventListener('click',async()=>{const b=$('stt');b.disabled=true;try{let d=await api('/api/projects/'+project.id+'/transcription','POST',{});status('SpeechKit обрабатывает аудио…');while(d.status==='processing'){await new Promise(r=>setTimeout(r,5000));d=await api('/api/projects/'+project.id+'/transcription')}$('transcript').value=d.transcript?.timedText||d.transcript?.text||'';status('Распознавание завершено.')}catch(err){status('Ошибка распознавания: '+err.message)}finally{b.disabled=false}});
function renderAnalysis(a){const root=$('analysis');root.replaceChildren();const summary=document.createElement('p');summary.textContent='Статистика: '+JSON.stringify(a.stats);root.append(summary);const voices=[['Гермиона','dac3a37b8a984e07ae2e5e4f3e2877a0'],['Мальсибер','4f5636abab7145598e4c2d613fe4813f'],['Драко','3f0adf27161a41e0ab309188bf77188f'],['Ургхарт','49feff4576024ee48459906548e7baeb'],['Толганай','9b9bf923f0824c8ba6f92553f33d2169'],['случайный парень','b3c477f1179a4b7bae72301871732b67'],['шалалэ 1','a7b8d6d0a7b84fe093822d5d2877b002'],['случайный парень 2','44facceacab04fcfa48f7dc3da3cfa30'],['парень 3','5924df2e74a94117b33b0e31b4d9b1b5']];const title=document.createElement('h4');title.textContent='Пропущенные реплики — проверь текст и голос';root.append(title);a.missing.forEach((item,index)=>{const card=document.createElement('section');const meta=document.createElement('p');meta.textContent='№ '+(index+1)+' · '+(item.speaker||'Говорящий не определён')+' · '+(item.insertAtMs/1000).toFixed(2)+' сек.';card.append(meta);const text=document.createElement('textarea');text.rows=2;text.value=item.spokenText;card.append(text);const select=document.createElement('select');select.style.width='100%';const blank=document.createElement('option');blank.value='';blank.textContent='Выбрать голос';select.append(blank);voices.forEach(([name,id])=>{const option=document.createElement('option');option.value=id;option.textContent=name;select.append(option)});const match=voices.find(([name])=>name.toLowerCase()===String(item.speaker||'').toLowerCase());if(match)select.value=match[1];card.append(select);const custom=document.createElement('input');custom.placeholder='Или вставь другой Fish Audio voice ID';card.append(custom);const generate=document.createElement('button');generate.textContent='Сгенерировать эту реплику';card.append(generate);const result=document.createElement('div');card.append(result);generate.addEventListener('click',async()=>{const voice=custom.value.trim()||select.value;if(!voice){status('Для реплики № '+(index+1)+' сначала выбери голос.');return}generate.disabled=true;try{status('Генерирую реплику № '+(index+1)+'…');const clip=await api('/api/projects/'+project.id+'/tts','POST',{text:text.value,referenceId:voice,speaker:item.speaker||'',insertAtMs:item.insertAtMs,chapterOrder:item.chapterOrder,deliveryDirection:item.deliveryDirection||''});const audio=document.createElement('audio');audio.controls=true;audio.src=clip.downloadUrl;result.replaceChildren(audio);status('Реплика № '+(index+1)+' сгенерирована и сохранена с таймкодом.')}catch(err){status('Ошибка генерации: '+err.message)}finally{generate.disabled=false}});root.append(card)});const reviewTitle=document.createElement('h4');reviewTitle.textContent='Неоднозначные места — проверить вручную';root.append(reviewTitle);a.review.forEach((item,index)=>{const card=document.createElement('section');const p=document.createElement('p');p.textContent=(item.speaker||'Говорящий не определён')+': '+item.text+' — '+item.reason;card.append(p);const speaker=document.createElement('input');speaker.placeholder='Кто произносит реплику?';speaker.value=item.speaker||'';card.append(speaker);const select=document.createElement('select');select.style.width='100%';const blank=document.createElement('option');blank.value='';blank.textContent='Выбрать Fish Audio voice ID';select.append(blank);voices.forEach(([name,id])=>{const option=document.createElement('option');option.value=id;option.textContent=name;select.append(option)});card.append(select);const custom=document.createElement('input');custom.placeholder='Или другой voice ID';card.append(custom);const time=document.createElement('input');time.type='number';time.min='0';time.step='0.1';time.placeholder='Таймкод вставки в секундах (обязательно)';card.append(time);const generate=document.createElement('button');generate.textContent='Подтвердить и сгенерировать';card.append(generate);const result=document.createElement('div');card.append(result);generate.addEventListener('click',async()=>{const voice=custom.value.trim()||select.value,seconds=Number(time.value);if(!speaker.value.trim()){status('Укажи говорящего для реплики проверки № '+(index+1)+'.');return}if(!voice){status('Выбери голос для реплики проверки № '+(index+1)+'.');return}if(time.value===''||!Number.isFinite(seconds)||seconds<0){status('Укажи таймкод вставки в секундах для реплики № '+(index+1)+'.');return}generate.disabled=true;try{status('Генерирую подтверждённую вручную реплику № '+(index+1)+'…');const clip=await api('/api/projects/'+project.id+'/tts','POST',{text:item.text,referenceId:voice,speaker:speaker.value.trim(),insertAtMs:Math.round(seconds*1000),chapterOrder:100000+index,deliveryDirection:''});const audio=document.createElement('audio');audio.controls=true;audio.src=clip.downloadUrl;result.replaceChildren(audio);status('Реплика проверки № '+(index+1)+' подтверждена, сгенерирована и добавлена в монтажный список.')}catch(err){status('Ошибка генерации: '+err.message)}finally{generate.disabled=false}});root.append(card)})}
$('refreshTimeline').addEventListener('click',async()=>{const b=$('refreshTimeline');b.disabled=true;try{const d=await api('/api/projects/'+project.id+'/timeline');const root=$('timeline');root.replaceChildren();const summary=document.createElement('p');summary.textContent='Создано: '+d.timeline.generatedCount+' · с таймкодом: '+d.timeline.scheduledCount+' · требуют проверки: '+d.timeline.needsReviewCount;root.append(summary);d.timeline.entries.forEach((entry,i)=>{const row=document.createElement('section');const p=document.createElement('p');p.textContent=(i+1)+'. '+(entry.insertAtMs===null?'НЕТ ТАЙМКОДА':(entry.insertAtMs/1000).toFixed(3)+' сек.')+' · '+(entry.speaker||'Говорящий не указан')+' — '+entry.text;row.append(p);if(entry.warnings.length){const warning=document.createElement('small');warning.textContent='Проверить: '+entry.warnings.join(', ');row.append(warning)}if(entry.downloadUrl){const audio=document.createElement('audio');audio.controls=true;audio.src=entry.downloadUrl;row.append(audio)}root.append(row)});status('Список реплик обновлён. Это монтажный план, не собранный MP3.')}catch(err){status('Не удалось получить список реплик: '+err.message)}finally{b.disabled=false}});
$('analyze').addEventListener('click',async()=>{const b=$('analyze');b.disabled=true;try{status('Сопоставляю главу с расшифровкой…');const d=await api('/api/projects/'+project.id+'/analysis','POST',{});renderAnalysis(d.analysis);status('Сопоставление готово. Проверь каждую реплику и выбранный голос; генерация запускается отдельно для каждой строки.')}catch(err){status('Ошибка сопоставления: '+err.message)}finally{b.disabled=false}});
$('copyTranscript').addEventListener('click',async()=>{try{await navigator.clipboard.writeText($('transcript').value);status('Расшифровка скопирована.')}catch{status('Не удалось скопировать — выдели текст вручную.')}});
$('tts').addEventListener('click',async()=>{const b=$('tts');b.disabled=true;try{const d=await api('/api/projects/'+project.id+'/tts','POST',{text:$('line').value,referenceId:$('voice').value});$('clip').innerHTML='';const a=document.createElement('audio');a.controls=true;a.src=d.downloadUrl;$('clip').append(a);status('Реплика сгенерирована.')}catch(err){status('Ошибка Fish Audio: '+err.message)}finally{b.disabled=false}});
</script></html>`;
