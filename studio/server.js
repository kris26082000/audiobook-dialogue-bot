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
      const id=crypto.randomBytes(12).toString("hex");
      const token=crypto.randomBytes(32).toString("base64url");
      const manifest={id,createdAt:new Date().toISOString(),tokenHash:sha256(token),files:{}};
      await writeManifest(id,manifest);
      return send(res,201,{id,token,uploadKinds:["narration","reference","chapter"]});
    }
    const match=url.pathname.match(/^\/api\/projects\/([a-f0-9]{24})(?:\/files\/(narration|reference|chapter))?$/);
    if(!match) return send(res,404,{error:"Not found"});
    const id=match[1], kind=match[2];
    let manifest;
    try { manifest=await readManifest(id); } catch { return send(res,404,{error:"Проект не найден."}); }
    const supplied=(req.headers.authorization||"").replace(/^Bearer\s+/i,"") || url.searchParams.get("token") || "";
    if(!safeEqual(sha256(supplied),manifest.tokenHash)) return send(res,401,{error:"Неверная или истёкшая ссылка доступа."});
    if(req.method==="GET" && !kind) {
      const {tokenHash,...publicManifest}=manifest;
      return send(res,200,publicManifest);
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
