"use strict";

/**
 * Lossless source inventory for the v2 dialogue pipeline.
 *
 * This module deliberately does NOT decide who speaks or discard narration.
 * It records every non-empty source span and every lexical token with offsets
 * into the original JavaScript string. Classification is a later stage.
 */
function inventorySourceText(source) {
  const text = String(source ?? "");
  const lines = [];
  const spans = [];
  const tokens = [];
  const linePattern = /[^\r\n]*(?:\r\n|\n|\r|$)/gu;
  let lineMatch;
  let lineIndex = 0;

  while ((lineMatch = linePattern.exec(text)) !== null) {
    const rawLine = lineMatch[0];
    if (!rawLine && lineMatch.index === text.length) break;
    const content = rawLine.replace(/(?:\r\n|\n|\r)$/u, "");
    const lineStart = lineMatch.index;
    const lineEnd = lineStart + content.length;
    lines.push({ lineIndex, start: lineStart, end: lineEnd, text: content });

    // Keep dash markers as boundaries, not as evidence that alternating
    // pieces are dialogue. Every piece remains in the inventory.
    const markers = [];
    const dashPattern = /[—–]/gu;
    let dash;
    while ((dash = dashPattern.exec(content)) !== null) {
      const before = dash.index > 0 ? content[dash.index - 1] : "";
      const after = content[dash.index + 1] || "";
      if ((!before || /\s/u.test(before)) || (!after || /\s/u.test(after))) {
        markers.push(dash.index);
      }
    }
    const boundaries = [0, ...markers, content.length];
    const unique = [...new Set(boundaries)].sort((a, b) => a - b);
    for (let i = 0; i < unique.length - 1; i++) {
      const startInLine = unique[i];
      const endInLine = unique[i + 1];
      const raw = content.slice(startInLine, endInLine);
      if (!raw.trim()) continue;
      const leading = raw.search(/\S/u);
      const trailing = raw.length - raw.trimEnd().length;
      const start = lineStart + startInLine + leading;
      const end = lineStart + endInLine - trailing;
      const span = {
        id: spans.length,
        lineIndex,
        start,
        end,
        text: text.slice(start, end),
        boundaryBefore: markers.includes(startInLine) ? content[startInLine] : null
      };
      spans.push(span);
      const wordPattern = /[\p{L}\p{N}]+(?:[’'\u2019-][\p{L}\p{N}]+)*/gu;
      let word;
      while ((word = wordPattern.exec(span.text)) !== null) {
        tokens.push({
          value: word[0],
          normalized: word[0].normalize("NFKC").toLocaleLowerCase("ru-RU").replace(/ё/g, "е"),
          start: span.start + word.index,
          end: span.start + word.index + word[0].length,
          lineIndex,
          spanId: span.id
        });
      }
    }
    lineIndex++;
  }

  return { sourceLength: text.length, lines, spans, tokens };
}

/** Throws if any source word is absent from the inventory or altered. */
function assertInventoryCoverage(source, inventory) {
  const text = String(source ?? "");
  const expected = [];
  const pattern = /[\p{L}\p{N}]+(?:[’'\u2019-][\p{L}\p{N}]+)*/gu;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    expected.push({ value: match[0], start: match.index, end: match.index + match[0].length });
  }
  const actual = inventory.tokens.map(token => ({
    value: text.slice(token.start, token.end), start: token.start, end: token.end
  }));
  if (expected.length !== actual.length ||
      expected.some((token, index) => token.value !== actual[index]?.value ||
        token.start !== actual[index]?.start || token.end !== actual[index]?.end)) {
    throw new Error("Source inventory is incomplete: one or more source tokens were lost or moved.");
  }
  return { complete: true, tokenCount: expected.length, spanCount: inventory.spans.length };
}

module.exports = { inventorySourceText, assertInventoryCoverage };
