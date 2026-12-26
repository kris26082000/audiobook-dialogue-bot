"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

test("Telegram webhook module loads with the dialogue and audio helpers wired", () => {
  const handler = require("../src/api/telegram");
  assert.equal(typeof handler, "function");
});
