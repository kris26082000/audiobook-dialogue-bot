const test = require("node:test");
const assert = require("node:assert/strict");
const { buildChapterChunks } = require("../src/chapter-chunks");

test("starts every overlapping chunk at a paragraph boundary", () => {
  const paragraphs = [
    "Narration " + "слово ".repeat(55),
    "— Первая реплика персонажа.",
    "Описание " + "текст ".repeat(55),
    "— Вторая реплика персонажа.",
    "Описание " + "слово ".repeat(55),
    "— Третья реплика персонажа."
  ];
  const source = paragraphs.join("\n");
  const chunks = buildChapterChunks(source, { chunkSize: 420, overlap: 100 });

  assert.ok(chunks.length > 1);
  for (const chunk of chunks.slice(1)) {
    assert.equal(source[chunk.start - 1], "\n");
  }
  for (const paragraph of paragraphs) {
    assert.ok(chunks.some(chunk => source.slice(chunk.start, chunk.end).includes(paragraph)));
  }
});

test("does not split a long paragraph that starts with a dialogue dash", () => {
  const longDialogue = "— " + "слово ".repeat(130);
  const nextParagraph = "— Следующая реплика.";
  const source = longDialogue + "\n" + nextParagraph;
  const chunks = buildChapterChunks(source, { chunkSize: 300, overlap: 60 });

  assert.ok(chunks.length >= 2);
  assert.ok(chunks.some(chunk => source.slice(chunk.start, chunk.end).includes(longDialogue)));
  assert.ok(chunks.some(chunk => source.slice(chunk.start, chunk.end).includes(nextParagraph)));
  for (const chunk of chunks.slice(1)) {
    assert.equal(source[chunk.start - 1], "\n");
  }
});

test("returns no chunks for empty chapter text", () => {
  assert.deepEqual(buildChapterChunks("   \n "), []);
});
