const test = require("node:test");
const assert = require("node:assert/strict");
const { __test } = require("../src/api/telegram");

test("creates a scoped Yandex Object Storage SigV4 upload URL", () => {
  const keys = [
    "YANDEX_STORAGE_BUCKET",
    "YANDEX_STORAGE_ENDPOINT",
    "YANDEX_STORAGE_REGION",
    "YANDEX_STORAGE_ACCESS_KEY_ID",
    "YANDEX_STORAGE_SECRET_ACCESS_KEY"
  ];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    process.env.YANDEX_STORAGE_BUCKET = "test-audio-bucket";
    process.env.YANDEX_STORAGE_ENDPOINT = "https://storage.yandexcloud.net";
    process.env.YANDEX_STORAGE_REGION = "ru-central1";
    process.env.YANDEX_STORAGE_ACCESS_KEY_ID = "test-access-key";
    process.env.YANDEX_STORAGE_SECRET_ACCESS_KEY = "test-secret-key";

    const url = new URL(__test.createPresignedPutUrl(
      "telegram/12345/1234567890-deadbeef-chapter.mp3",
      "audio/mpeg"
    ));

    assert.equal(url.origin, "https://storage.yandexcloud.net");
    assert.equal(url.pathname, "/test-audio-bucket/telegram/12345/1234567890-deadbeef-chapter.mp3");
    assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "3600");
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "content-type;host");
    assert.match(url.searchParams.get("X-Amz-Credential") || "", /^test-access-key\//);
    assert.match(url.searchParams.get("X-Amz-Signature") || "", /^[a-f0-9]{64}$/);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
