const { verifyUploadToken } = require("../upload-auth");
const { completeLargeUpload } = require("./telegram");

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).send("Method Not Allowed");
  const body = req.body || {};
  const verified = verifyUploadToken(String(body.token || ""), process.env.TELEGRAM_WEBHOOK_SECRET);
  if (!verified) return res.status(401).json({ error: "Ссылка недействительна или истекла. Запроси новую командой /upload в Telegram." });

  try {
    const result = await completeLargeUpload(
      verified.chatId,
      String(body.objectKey || ""),
      String(body.filename || "audio.mp3"),
      String(body.mimeType || "audio/mpeg"),
      String(body.jobId || "")
    );
    res.setHeader("cache-control", "no-store");
    return res.status(200).json(result);
  } catch (error) {
    console.error("Large audio upload completion failed:", error);
    return res.status(400).json({ error: String(error.message || error).slice(0, 400) });
  }
};

module.exports.config = { maxDuration: 60 };
