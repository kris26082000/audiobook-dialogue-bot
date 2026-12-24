const test = require("node:test");
const assert = require("node:assert/strict");
const {
  splitDialogueFromSourceExcerpt,
  resolveSegmentAnchor
} = require("../src/api/telegram").__test;

function makeTranscript(text, startMs = 93000) {
  let cursor = startMs;
  return text.split(/\\s+/).filter(Boolean).map(token => {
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
