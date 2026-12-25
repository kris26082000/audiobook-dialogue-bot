const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { execFile } = require("node:child_process");
const execFileAsync = promisify(execFile);
const {
  splitDialogueFromSourceExcerpt,
  resolveSegmentAnchor,
  orderClipsForAssembly,
  assembleAudioTrack,
  mediaDuration,
  ffmpegPath
} = require("../src/api/telegram").__test;

function makeTranscript(text, startMs = 93000) {
  let cursor = startMs;
  return text.split(/\s+/).filter(Boolean).map(token => {
    const word = { text: token, startMs: cursor, endMs: cursor + 300 };
    cursor += 350;
    return word;
  });
}

test("splits dialogue around a narrated author aside and resolves both insertion points", () => {
  const item = {
    sourceExcerpt: "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?",
    spokenText: "Грейнджер, неужели ты без своего надзирателя?",
    insertAtMs: 94600,
    confidence: 0.95
  };
  const words = makeTranscript("В коридоре было тихо. протянул Мальсибер подходя ближе неужели ты без своего надзирателя?");
  const result = splitDialogueFromSourceExcerpt(item, { words });

  assert.equal(result.status, "split");
  assert.deepEqual(result.segments.map(segment => segment.spokenText), [
    "Грейнджер,",
    "неужели ты без своего надзирателя?"
  ]);
  assert.ok(result.segments[0].insertAtMs < result.segments[1].insertAtMs);

  const anchors = result.segments.map(segment => resolveSegmentAnchor(segment, words));
  assert.ok(anchors.every(anchor => anchor.ok));
  assert.ok(anchors[0].insertAtMs < anchors[1].insertAtMs);
  assert.equal(words.find(word => word.text === "протянул").startMs, anchors[0].insertAtMs);
  assert.equal(words.find(word => word.text === "неужели").startMs, anchors[1].insertAtMs);
});

test("keeps a continuous spoken line as one segment", () => {
  const item = {
    sourceExcerpt: "— Не смей меня трогать!",
    spokenText: "Не смей меня трогать!",
    insertAtMs: 100000,
    confidence: 0.95
  };
  const words = makeTranscript("В комнате стало тихо и темно.");
  const result = splitDialogueFromSourceExcerpt(item, { words });
  assert.equal(result.status, "none");
});

test("fails closed when an internal author aside cannot be found in the transcript", () => {
  const item = {
    sourceExcerpt: "— Грейнджер, — протянул Мальсибер, подходя ближе, — неужели ты без своего надзирателя?",
    spokenText: "Грейнджер, неужели ты без своего надзирателя?",
    insertAtMs: 94600,
    confidence: 0.95
  };
  const words = makeTranscript("В коридоре было тихо. за окном шумел ветер и дождь.");
  const result = splitDialogueFromSourceExcerpt(item, { words });
  assert.equal(result.status, "review");
  assert.match(result.reason, /не удалось уверенно найти/i);
});

test("does not split when the spoken words map contiguously in the excerpt", () => {
  const item = {
    sourceExcerpt: "Мальсибер усмехнулся. — Неужели ты без своего надзирателя? — спросил он.",
    spokenText: "Неужели ты без своего надзирателя?",
    insertAtMs: 94600,
    confidence: 0.95
  };
  const words = makeTranscript("Мальсибер усмехнулся и замолчал.");
  const result = splitDialogueFromSourceExcerpt(item, { words });
  assert.equal(result.status, "none");
});

test("rejects two clips with effectively the same insertion point", () => {
  assert.throws(() => orderClipsForAssembly([
    { index: 4, insertAtMs: 1200 },
    { index: 5, insertAtMs: 1250 }
  ]), /практически одинаковую точку вставки/i);
});

test("keeps properly separated insertion points in chronological order", () => {
  const ordered = orderClipsForAssembly([
    { index: 2, insertAtMs: 2500 },
    { index: 1, insertAtMs: 1000 }
  ]);
  assert.deepEqual(ordered.map(clip => clip.index), [1, 2]);
});

test("assembly order preserves multiple dialogue turns sharing one anchor boundary", () => {
  const ordered = orderClipsForAssembly([
    { index: 2, insertAtMs: 1200, insertionGroupId: "anchor-5", chapterOrder: 2 },
    { index: 1, insertAtMs: 1200, insertionGroupId: "anchor-5", chapterOrder: 1 }
  ]);
  assert.deepEqual(ordered.map(clip => clip.index), [1, 2]);
});

test("assembles clips sequentially, shifts later narration, and preserves all source intervals", {
  timeout: 90000
}, async t => {
  if (!ffmpegPath) {
    t.skip("ffmpeg-static is not available in this test environment");
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "audiobook-assembly-test-"));
  try {
    const makeTone = async (name, duration) => {
      const file = path.join(dir, name);
      await execFileAsync(ffmpegPath, [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=" + duration,
        "-c:a", "libmp3lame", "-b:a", "128k", file
      ], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
      return fs.readFile(file);
    };
    const original = await makeTone("original.mp3", 4);
    const clip = await makeTone("dialogue.mp3", 0.4);
    const originalPath = path.join(dir, "original.mp3");
    const clipPath = path.join(dir, "dialogue.mp3");
    const originalDuration = await mediaDuration(originalPath);
    const clipDuration = await mediaDuration(clipPath);
    const expectedDuration = originalDuration + clipDuration * 2 + 2000;
    const result = await assembleAudioTrack(original, "audio/mpeg", [
      { index: 1, insertAtMs: 1000, replaceUntilMs: 1000, pauseAfterMs: 1000, bytes: clip },
      { index: 2, insertAtMs: 2500, replaceUntilMs: 2500, pauseAfterMs: 1000, bytes: clip }
    ]);
    assert.ok(Math.abs(result.durationMs - expectedDuration) < 150,
      "expected approximately " + expectedDuration + "ms, got " + result.durationMs + "ms");
    const outputPath = path.join(dir, "assembled.mp3");
    await fs.writeFile(outputPath, result.bytes);
    const actualDuration = await mediaDuration(outputPath);
    assert.ok(Math.abs(actualDuration - expectedDuration) < 150,
      "expected approximately " + expectedDuration + "ms, got " + actualDuration + "ms");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
