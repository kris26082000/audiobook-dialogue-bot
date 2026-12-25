const test = require("node:test");
const assert = require("node:assert/strict");
const { parseSpeakerCorrections, applySpeakerCorrections } = require("../src/speaker-corrections");

test("parses a multiline batch with dash, colon and pipe separators", () => {
  assert.deepEqual(parseSpeakerCorrections("14 — Драко\n16: Гермиона\n26 | Мальсибер", 30), [
    { number: 14, character: "Драко" },
    { number: 16, character: "Гермиона" },
    { number: 26, character: "Мальсибер" }
  ]);
});

test("rejects malformed, duplicate and out-of-range lines atomically", () => {
  assert.throws(() => parseSpeakerCorrections("1 — Драко\nневерная строка", 5), /Не понимаю/);
  assert.throws(() => parseSpeakerCorrections("1 — Драко\n1 — Гермиона", 5), /несколько раз/);
  assert.throws(() => parseSpeakerCorrections("6 — Драко", 5), /Ничего не изменено/);
});

test("changes only speakers and invalidates generated audio when speaker changes", () => {
  const alignment = { missing: [
    { speaker: "Гермиона", spokenText: "Привет", insertAtMs: 1200, selectedForGeneration: true,
      audioKey: "old.mp3", voiceTitle: "old", segments: [{ spokenText: "Привет", insertAtMs: 1200, audioKey: "old-part.mp3" }] }
  ] };
  const result = applySpeakerCorrections(alignment, [{ number: 1, character: "Драко" }],
    name => name === "Драко" ? { character: "Драко Малфой", referenceId: "fish-id" } : null);
  assert.equal(alignment.missing[0].speaker, "Драко Малфой");
  assert.equal(alignment.missing[0].spokenText, "Привет");
  assert.equal(alignment.missing[0].insertAtMs, 1200);
  assert.equal(alignment.missing[0].selectedForGeneration, true);
  assert.equal("audioKey" in alignment.missing[0], false);
  assert.equal("audioKey" in alignment.missing[0].segments[0], false);
  assert.equal(result[0].invalidatedAudio, true);
  assert.equal(result[0].hasVoice, true);
});

test("allows a new speaker label without a voice and reports that it must be assigned", () => {
  const alignment = { missing: [{ speaker: "Драко", segments: [{ spokenText: "Эй" }] }] };
  const result = applySpeakerCorrections(alignment, [{ number: 1, character: "Эпизодическая девушка" }], () => null);
  assert.equal(alignment.missing[0].speaker, "Эпизодическая девушка");
  assert.equal(result[0].hasVoice, false);
  assert.equal(result[0].invalidatedAudio, true);
});
