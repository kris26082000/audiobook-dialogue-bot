const test = require("node:test");
const assert = require("node:assert/strict");
const { createUploadToken, verifyUploadToken, isValidChatId } = require("../src/upload-auth");

test("signed upload token returns the originating Telegram chat", () => {
  const now = 1_800_000_000_000;
  const token = createUploadToken(603287477, "test-secret", now, 60_000);
  const verified = verifyUploadToken(token, "test-secret", now + 1_000);
  assert.equal(verified.chatId, "603287477");
  assert.equal(verified.expiresAt, now + 60_000);
});

test("Telegram chat ID validation accepts positive and group IDs but rejects malformed values", () => {
  assert.equal(isValidChatId("603287477"), true);
  assert.equal(isValidChatId("-1001234567890"), true);
  assert.equal(isValidChatId(""), false);
  assert.equal(isValidChatId("chat-123"), false);
  assert.equal(isValidChatId("123456789012345678901"), false);
});

test("expired upload tokens are rejected", () => {
  const now = 1_800_000_000_000;
  const token = createUploadToken(603287477, "test-secret", now, 1_000);
  assert.equal(verifyUploadToken(token, "test-secret", now + 1_001), null);
});

test("tampered upload tokens and wrong secrets are rejected", () => {
  const token = createUploadToken(-1001234567890, "test-secret", 1_800_000_000_000);
  const [payload, signature] = token.split(".");
  const tampered = payload.slice(0, -1) + (payload.endsWith("a") ? "b" : "a") + "." + signature;
  assert.equal(verifyUploadToken(tampered, "test-secret", 1_800_000_000_001), null);
  assert.equal(verifyUploadToken(token, "wrong-secret", 1_800_000_000_001), null);
});

test("malformed upload tokens are rejected without throwing", () => {
  assert.equal(verifyUploadToken("not-a-token", "test-secret"), null);
  assert.equal(verifyUploadToken("", "test-secret"), null);
  assert.equal(verifyUploadToken("a.".padEnd(66, "0"), "test-secret"), null);
});

test("moderation-blocked alignment fragments are not retried", () => {
  const { shouldRetryAlignment, makeModerationReview } = require("../src/api/telegram").__test;
  assert.equal(shouldRetryAlignment("content_filter"), false);
  assert.equal(shouldRetryAlignment("stop"), true);
  const review = makeModerationReview("  — реплика из чувствительного фрагмента  ");
  assert.equal(review.missing.length, 0);
  assert.equal(review.review.length, 1);
  assert.match(review.review[0].reason, /фильтром безопасности/);
  assert.equal(review.review[0].text, "— реплика из чувствительного фрагмента");
});

test("timed transcript formatting uses real line breaks", () => {
  const { splitTimedTextLines, formatTimedWords } = require("../src/api/telegram").__test;
  const timed = formatTimedWords([
    { text: "Гермиона", startMs: 1200 },
    { text: "сказала", startMs: 1800 }
  ]);
  assert.equal(timed, "[1.200s] Гермиона\n[1.800s] сказала");
  assert.deepEqual(splitTimedTextLines(timed), ["[1.200s] Гермиона", "[1.800s] сказала"]);
  assert.deepEqual(splitTimedTextLines("первая\r\nвторая"), ["первая", "вторая"]);
});
