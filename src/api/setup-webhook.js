const crypto = require("node:crypto");

module.exports = async (req, res) => {
  if (req.method !== "GET") return res.status(405).send("Method Not Allowed");
  const expected = String(process.env.WEBHOOK_SETUP_NONCE || "");
  const supplied = String(req.query?.nonce || new URL(req.url, "https://vercel.invalid").searchParams.get("nonce") || "");
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  if (!expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(404).send("Not Found");
  }
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || "audiobook-dialogue-bot.vercel.app";
  const requestedHost = String(req.query?.host || new URL(req.url, "https://vercel.invalid").searchParams.get("host") || "");
  const allowedHosts = new Set([productionHost, "audiobook-dialogue-bot-production.up.railway.app"]);
  if (requestedHost && !allowedHosts.has(requestedHost)) {
    return res.status(400).json({ ok: false, error: "Webhook host is not allowed." });
  }
  const host = requestedHost || productionHost;
  if (!token || !secret) return res.status(503).json({ ok: false, error: "Telegram credentials are not configured." });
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
      console.error("Telegram webhook migration failed:", data.description || response.status);
      return res.status(502).json({ ok: false, error: "Telegram rejected the webhook configuration." });
    }
    return res.status(200).json({ ok: true, host, path: "/api/telegram" });
  } catch (error) {
    console.error("Telegram webhook migration request failed:", error.message || error);
    return res.status(502).json({ ok: false, error: "Telegram API request failed." });
  }
};
