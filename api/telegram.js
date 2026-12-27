// Single registered Vercel entrypoint for Telegram webhooks and auxiliary
// browser flows. Telegram updates and Blob client callbacks share POST safely:
// Blob's documented body.type is "blob.generate-client-token" or
// "blob.upload-completed"; Telegram updates carry update_id/message instead.
const telegramHandler = require("../src/api/telegram");
const uploadHandler = require("./upload");
const setupWebhookHandler = require("./setup-webhook");

module.exports = async (req, res) => {
  const url = new URL(req.url || "/", "https://vercel.invalid");
  const setup = String(req.query?.setup || url.searchParams.get("setup") || "") === "1";
  if (req.method === "GET") {
    if (setup) return setupWebhookHandler(req, res);
    return uploadHandler(req, res);
  }
  const bodyType = String(req.body?.type || "");
  if (req.method === "POST" && bodyType.startsWith("blob.")) {
    return uploadHandler(req, res);
  }
  return telegramHandler(req, res);
};
module.exports.config = { maxDuration: 300 };
