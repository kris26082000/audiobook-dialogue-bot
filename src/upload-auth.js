const crypto = require("node:crypto");

function createUploadToken(chatId, secret, now = Date.now(), ttlMs = 20 * 60 * 1000) {
  if (!secret) throw new Error("Upload token signing secret is missing");
  const payload = {
    v: 1,
    chatId: String(chatId),
    exp: Math.floor((now + ttlMs) / 1000),
    nonce: crypto.randomBytes(12).toString("hex")
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encoded).digest("hex");
  return encoded + "." + signature;
}

function isValidChatId(value) {
  return /^-?\d{1,20}$/.test(String(value ?? ""));
}

function verifyUploadToken(token, secret, now = Date.now()) {
  if (!secret || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !isValidChatId(payload.chatId) ||
        !Number.isFinite(payload.exp) || payload.exp * 1000 <= now ||
        typeof payload.nonce !== "string" || !/^[a-f0-9]{24}$/.test(payload.nonce)) return null;
    return { chatId: String(payload.chatId), expiresAt: payload.exp * 1000 };
  } catch (_) {
    return null;
  }
}

module.exports = { createUploadToken, verifyUploadToken, isValidChatId };
