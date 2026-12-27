"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("embedded mobile page script parses as browser JavaScript", () => {
  const source = fs.readFileSync(path.join(__dirname, "index.ts"), "utf8");
  const pageStart = source.indexOf("const PAGE = `");
  assert.notEqual(pageStart, -1, "PAGE template must exist");
  const scriptStart = source.indexOf("<script>", pageStart);
  const scriptEnd = source.indexOf("</script>", scriptStart);
  assert.notEqual(scriptStart, -1, "PAGE script opening tag must exist");
  assert.notEqual(scriptEnd, -1, "PAGE script closing tag must exist");
  const script = source.slice(scriptStart + 8, scriptEnd);
  assert.doesNotThrow(() => new vm.Script(script), "browser script must be syntactically valid");
});
