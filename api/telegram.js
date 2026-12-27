// Vercel production entrypoint. Route auxiliary endpoints through the known-good
// Telegram function so all API routes are registered consistently on Vercel.
const telegramHandler = require("../src/api/telegram");
const uploadHandler = require("./upload");
const setupWebhookHandler = require("./setup-webhook");

module.exports = async (req, res) => {
  const url = new URL(req.url || "/", "https://vercel.invalid");
  const route = url.searchParams.get("route");
  if (route === "upload") return uploadHandler(req, res);
  if (route === "setup-webhook") return setupWebhookHandler(req, res);
  return telegramHandler(req, res);
};
module.exports.config = { maxDuration: 300 };
