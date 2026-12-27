module.exports = async (req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  if (req.method !== "GET") return res.status(405).send("Method Not Allowed");
  res.status(200).send(`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Загрузка аудиокниги</title><style>
body{font:16px system-ui,sans-serif;max-width:620px;margin:8vh auto;padding:24px;color:#202124;background:#f7f7f7}
main{background:white;padding:28px;border-radius:18px;box-shadow:0 4px 24px #0001}
h1{font-size:24px;margin-top:0}p{line-height:1.5;color:#555}
</style></head><body><main><h1>Переезд на Vercel</h1>
<p>Бот уже переносится на Vercel. Загрузка аудио непосредственно через Telegram работает для файлов до 20 МБ.</p>
<p>Загрузка больших файлов (до 250 МБ) сейчас переносится на прямую защищённую загрузку в хранилище, чтобы Vercel не принимал большой файл через ограниченный по размеру запрос.</p>
<p>Если аудио уже было загружено раньше, повторно отправлять его не нужно — данные остаются в Yandex Object Storage. Вернись в Telegram и продолжи с командой /status или /align.</p>
</main></body></html>`);
};
