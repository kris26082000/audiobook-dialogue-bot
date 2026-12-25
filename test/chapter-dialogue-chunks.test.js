const test = require("node:test");
const assert = require("node:assert/strict");
const { extractChapterDialogue } = require("../src/dialogue-aligner");
const { buildChapterChunks } = require("../src/chapter-chunks");

test("full-chapter dialogue spans remain inside paragraph-aligned chunks", () => {
  const chapter = [
    "Предыстория " + "описание ".repeat(70),
    "— Привет, Драко.",
    "Он посмотрел на неё и улыбнулся.",
    "— Я ждала тебя.",
    "Следующий фрагмент " + "повествование ".repeat(70),
    "— Не уходи."
  ].join("\n");
  const parsed = extractChapterDialogue(chapter);
  const chunks = buildChapterChunks(chapter, { chunkSize: 500, overlap: 100 });
  const spans = parsed.segments.map(segment => {
    const tokens = segment.tokenIndices.map(index => parsed.tokens[index]);
    return {
      text: segment.spokenText,
      start: Math.min(...tokens.map(token => token.sourceStart)),
      end: Math.max(...tokens.map(token => token.sourceEnd))
    };
  });

  assert.deepEqual(spans.map(span => span.text), [
    "Привет, Драко.",
    "Я ждала тебя.",
    "Не уходи."
  ]);
  for (const span of spans) {
    assert.ok(chunks.some(chunk => span.start >= chunk.start && span.end <= chunk.end),
      "dialogue span should be fully contained in at least one chunk: " + span.text);
  }
});
