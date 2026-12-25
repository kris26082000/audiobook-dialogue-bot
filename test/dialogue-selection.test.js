const test = require("node:test");
const assert = require("node:assert/strict");
const { parseSelectionSpec, applySelection, setAllSelection, resetSelection } = require("../src/dialogue-selection");

test("parses individual indexes and inclusive ranges without duplicates", () => {
  assert.deepEqual(parseSelectionSpec("1,3-5,4,8", 8), [1,3,4,5,8]);
});

test("rejects malformed, reversed and out-of-range selections", () => {
  assert.throws(() => parseSelectionSpec("1,,2", 5), /пустой/i);
  assert.throws(() => parseSelectionSpec("5-2", 5), /вне списка/i);
  assert.throws(() => parseSelectionSpec("1-6", 5), /вне списка/i);
  assert.throws(() => parseSelectionSpec("x", 5), /не понимаю/i);
});

test("first selection replaces the default all-candidates mode; later selection can add", () => {
  const alignment = { missing: [{}, {}, {}, {}] };
  assert.equal(applySelection(alignment, [2,4], true, true), 2);
  assert.equal(applySelection(alignment, [1], true, false), 3);
  assert.deepEqual(alignment.missing.map(x => x.selectedForGeneration), [true,true,false,true]);
});

test("deselect, select all and reset work predictably", () => {
  const alignment = { missing: [{}, {}, {}] };
  setAllSelection(alignment, true);
  assert.equal(applySelection(alignment, [2], false), 2);
  assert.equal(setAllSelection(alignment, false), 0);
  assert.equal(setAllSelection(alignment, true), 3);
  assert.equal(resetSelection(alignment), 3);
  assert.equal(alignment.selectionMode, false);
  assert.ok(alignment.missing.every(x => !("selectedForGeneration" in x)));
});
