"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { inventorySourceText, assertInventoryCoverage } = require("../src/dialogue-inventory");

test("inventories every word across dialogue, asides, and narration in the same paragraph", () => {
  const source = "— Грейнджер, — протянул Мальсибер. Неужели ты без своего надзирателя? — добавил он. — И ты молчишь.";
  const inventory = inventorySourceText(source);
  const result = assertInventoryCoverage(source, inventory);
  assert.equal(result.complete, true);
  assert.equal(result.tokenCount, source.match(/[\p{L}\p{N}]+(?:[’'\u2019-][\p{L}\p{N}]+)*/gu).length);
  assert.ok(inventory.spans.some(span => span.text.includes("протянул Мальсибер")));
  assert.ok(inventory.spans.some(span => span.text.includes("Неужели ты без своего надзирателя")));
  assert.ok(inventory.spans.some(span => span.text.includes("добавил он")));
});

test("preserves short lowercase lines and lines without dialogue punctuation", () => {
  const source = "— да.\nнеужели?\n— Нет!\nАвторская ремарка.";
  const inventory = inventorySourceText(source);
  assertInventoryCoverage(source, inventory);
  assert.ok(inventory.spans.some(span => span.text === "неужели?"));
  assert.ok(inventory.spans.some(span => span.text === "Авторская ремарка."));
});

test("preserves CRLF, blank lines, and exact UTF-16 source offsets", () => {
  const source = "Первая строка.\r\n\r\n— Вторая реплика.\r\nТретья.";
  const inventory = inventorySourceText(source);
  assertInventoryCoverage(source, inventory);
  for (const token of inventory.tokens) {
    assert.equal(source.slice(token.start, token.end), token.value);
  }
});

test("coverage check fails closed when any token is removed", () => {
  const source = "Реплика потерялась после ремарки.";
  const inventory = inventorySourceText(source);
  inventory.tokens.pop();
  assert.throws(() => assertInventoryCoverage(source, inventory), /inventory is incomplete/i);
});
