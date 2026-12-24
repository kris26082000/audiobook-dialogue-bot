const http = require("node:http");
const handler = require("./src/api/telegram");

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("ok");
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

server.listen(PORT, "0.0.0.0", () => {
  console.log("Audiobook Telegram webhook listening on port " + PORT);
  configureTelegramWebhook();
});
