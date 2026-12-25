const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateInsertionPauses, validateAssemblyClips } = require("../src/assembly-quality");

test("fills only the missing part of the one-second natural pause before dialogue", () => {
  assert.deepEqual(calculateInsertionPauses(250), { pauseBeforeMs: 750, pauseAfterMs: 1000 });
  assert.deepEqual(calculateInsertionPauses(1200), { pauseBeforeMs: 0, pauseAfterMs: 1000 });
  assert.deepEqual(calculateInsertionPauses(0, 1000, false), { pauseBeforeMs: 1000, pauseAfterMs: 0 });
  assert.deepEqual(calculateInsertionPauses(null), { pauseBeforeMs: 1000, pauseAfterMs: 1000 });
});

test("validates all clip buffers and source timeline bounds before assembly", () => {
  const valid = [
    { index: 2, insertAtMs: 2000, replaceUntilMs: 2000, bytes: Buffer.from("two") },
    { index: 1, insertAtMs: 1000, replaceUntilMs: 1000, bytes: Buffer.from("one") }
  ];
  assert.deepEqual(validateAssemblyClips(valid, 5000).map(x => x.index), [1, 2]);
  assert.throws(() => validateAssemblyClips([{ ...valid[0], insertAtMs: 6000 }], 5000), /Некорректная точка/);
  assert.throws(() => validateAssemblyClips([{ ...valid[0], bytes: Buffer.alloc(0) }], 5000), /отсутствует аудиофайл/);
});

test("rejects empty clip lists and invalid source duration", () => {
  assert.throws(() => validateAssemblyClips([], 1000), /Нет аудиофрагментов/);
  assert.throws(() => validateAssemblyClips([{ index: 1, insertAtMs: 0, bytes: Buffer.from("x") }], 0), /длительность/);
});
