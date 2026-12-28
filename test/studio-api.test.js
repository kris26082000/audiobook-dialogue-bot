"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const handler = require("../api/studio/[...path].js");

function response() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(value) { this.body = value; this.ended = true; }
  };
}

test("studio health endpoint reports only configuration booleans", async () => {
  const res = response();
  await handler({ method: "GET", url: "/api/studio/health", headers: {} }, res);
  assert.equal(res.statusCode, 200);
  const data = JSON.parse(res.body);
  assert.equal(data.ok, true);
  assert.deepEqual(data.configured, {
    storage: Boolean(process.env.YANDEX_STORAGE_BUCKET && process.env.YANDEX_STORAGE_ACCESS_KEY_ID && process.env.YANDEX_STORAGE_SECRET_ACCESS_KEY),
    speechkit: Boolean(process.env.YANDEX_API_KEY && process.env.YANDEX_FOLDER_ID),
    fish: Boolean(process.env.FISH_API_KEY),
    openai: Boolean(process.env.OPENAI_API_KEY),
    accessCode: Boolean(process.env.STUDIO_ACCESS_PASSWORD),
    ffmpeg: Boolean(require("ffmpeg-static"))
  });
  assert.ok(Object.values(data.configured).every(value => typeof value === "boolean"));
});

test("studio project creation refuses an unset access password", async () => {
  const old = process.env.STUDIO_ACCESS_PASSWORD;
  delete process.env.STUDIO_ACCESS_PASSWORD;
  try {
    const res = response();
    await handler({ method: "POST", url: "/api/studio/projects", headers: {} }, res);
    assert.equal(res.statusCode, 503);
    assert.match(JSON.parse(res.body).error, /STUDIO_ACCESS_PASSWORD/);
  } finally {
    if (old === undefined) delete process.env.STUDIO_ACCESS_PASSWORD;
    else process.env.STUDIO_ACCESS_PASSWORD = old;
  }
});

test("unknown studio routes return 404", async () => {
  const res = response();
  await handler({ method: "GET", url: "/api/studio/no-such-route", headers: {} }, res);
  assert.equal(res.statusCode, 404);
});
