export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/connect" && request.method === "POST") {
      if (!env.STUDIO_ACCESS_PASSWORD || !env.CREDENTIALS || !env.ENCRYPTION_KEY) return json({error:"Сервис ещё не настроен владельцем."},503);
      if (!constantTimeEqual(request.headers.get("x-studio-password") || "", env.STUDIO_ACCESS_PASSWORD)) return json({error:"Неверный код доступа."},401);
      let body;
      try { body = await request.json(); } catch { return json({error:"Некорректный JSON."},400); }
      const { yandexApiKey, yandexFolderId, fishApiKey, storageBucket, storageAccessKeyId, storageSecretAccessKey, storageRegion, storageEndpoint } = body || {};
      if (![yandexApiKey,yandexFolderId,fishApiKey,storageBucket,storageAccessKeyId,storageSecretAccessKey].every(v => typeof v === "string" && v.trim())) return json({error:"Нужны ключи SpeechKit и Fish Audio, а также реквизиты Yandex Object Storage."},400);
      const endpoint = String(storageEndpoint || "https://storage.yandexcloud.net").trim();
      let endpointUrl;
      try { endpointUrl = new URL(endpoint); } catch { return json({error:"Некорректный адрес Object Storage."},400); }
      if (endpointUrl.protocol !== "https:" || endpointUrl.hostname !== "storage.yandexcloud.net") return json({error:"Пока поддерживается только https://storage.yandexcloud.net."},400);
      if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(storageBucket.trim())) return json({error:"Некорректное имя бакета."},400);
      const id = crypto.randomUUID();
      const encrypted = await encrypt(JSON.stringify({yandexApiKey:yandexApiKey.trim(),yandexFolderId:yandexFolderId.trim(),fishApiKey:fishApiKey.trim(),storageBucket:storageBucket.trim(),storageAccessKeyId:storageAccessKeyId.trim(),storageSecretAccessKey:storageSecretAccessKey.trim(),storageRegion:String(storageRegion || "ru-central1").trim(),storageEndpoint:endpoint}), env.ENCRYPTION_KEY);
      await env.CREDENTIALS.put(id, JSON.stringify(encrypted));
      return json({ok:true, connectionId:id, message:"Ключи зашифрованы и сохранены. Сам чат не получает их значения."},201);
    }
    if (url.pathname === "/api/health" && request.method === "GET") return json({ok:true, service:"audiobook-credential-gateway",configured:!!(env.CREDENTIALS && env.ENCRYPTION_KEY && env.STUDIO_ACCESS_PASSWORD)});
    return json({error:"Not found"},404);
  }
};
function json(value,status=200){return new Response(JSON.stringify(value),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}})}
function constantTimeEqual(a,b){const x=new TextEncoder().encode(a),y=new TextEncoder().encode(b);if(x.length!==y.length)return false;let d=0;for(let i=0;i<x.length;i++)d|=x[i]^y[i];return d===0}
async function encrypt(value,keyText){
  const raw=Uint8Array.from(atob(keyText),c=>c.charCodeAt(0));
  if(raw.length!==32)throw new Error("ENCRYPTION_KEY должен быть base64 от 32 случайных байт.");
  const key=await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["encrypt"]);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,new TextEncoder().encode(value));
  return {iv:b64(iv),ciphertext:b64(new Uint8Array(cipher)),version:1};
}
function b64(bytes){let s="";for(const b of bytes)s+=String.fromCharCode(b);return btoa(s)}
const PAGE = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Подключение API</title><style>body{font:16px system-ui;background:#f4f5f7;margin:0;padding:20px;color:#202124}main{max-width:560px;margin:6vh auto;background:white;padding:24px;border-radius:16px}label{display:block;font-weight:600;margin:16px 0 6px}input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #ccd0d7;border-radius:9px;font:inherit}button{margin-top:20px;padding:13px 18px;background:#202124;color:white;border:0;border-radius:9px;font:inherit}#status{white-space:pre-wrap;margin-top:16px}small{color:#666}</style><main><h2>Подключение API аудиокниги</h2><p>Ключи передаются по HTTPS и сохраняются в зашифрованном виде. Не вставляй их в чат.</p><form id="f"><label>Код доступа к странице</label><input id="pw" type="password" required autocomplete="current-password"><label>Yandex SpeechKit API key</label><input id="yk" type="password" required autocomplete="off"><label>Yandex Cloud Folder ID</label><input id="yf" required autocomplete="off"><label>Fish Audio API key</label><input id="fk" type="password" required autocomplete="off"><hr><h3>Yandex Object Storage — для файлов аудио</h3><label>Имя бакета</label><input id="sb" required autocomplete="off"><label>Access Key ID</label><input id="sak" type="password" required autocomplete="off"><label>Secret Access Key</label><input id="ssk" type="password" required autocomplete="off"><label>Регион</label><input id="sr" value="ru-central1" required autocomplete="off"><label>Адрес хранилища</label><input id="se" value="https://storage.yandexcloud.net" required autocomplete="url"><button>Сохранить ключи</button></form><div id="status" role="status"></div><small>После сохранения секреты очищаются из формы. Само сохранение ещё не означает, что аудиосервис подключён к этому чату.</small></main><script>document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const s=document.getElementById('status'),b=e.target.querySelector('button');b.disabled=true;s.textContent='Шифрую и сохраняю…';try{const r=await fetch('/api/connect',{method:'POST',headers:{'content-type':'application/json','x-studio-password':document.getElementById('pw').value},body:JSON.stringify({yandexApiKey:document.getElementById('yk').value,yandexFolderId:document.getElementById('yf').value,fishApiKey:document.getElementById('fk').value,storageBucket:document.getElementById('sb').value,storageAccessKeyId:document.getElementById('sak').value,storageSecretAccessKey:document.getElementById('ssk').value,storageRegion:document.getElementById('sr').value,storageEndpoint:document.getElementById('se').value})});const d=await r.json();if(!r.ok)throw Error(d.error||'Ошибка');s.textContent='Ключи сохранены. ID подключения: '+d.connectionId;for(const id of ['yk','yf','fk','pw','sb','sak','ssk'])document.getElementById(id).value='';}catch(err){s.textContent='Ошибка: '+err.message}finally{b.disabled=false}})</script></html>`;
