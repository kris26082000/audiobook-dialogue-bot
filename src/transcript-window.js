"use strict";

function normalizeAnchorWord(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е").replace(/[^\p{L}\p{N}]/gu, "");
}

function tokensFromText(value) {
  return (String(value || "").match(/[\p{L}\p{N}]+/gu) || []).map(normalizeAnchorWord).filter(Boolean);
}

function buildTranscriptAnchorIndex(words, ngramSize = 4, maxOccurrences = 12) {
  const tokens = (Array.isArray(words) ? words : []).map(word => normalizeAnchorWord(word && word.text));
  const index = new Map();
  for (let i = 0; i <= tokens.length - ngramSize; i++) {
    const gram = tokens.slice(i, i + ngramSize);
    if (gram.some(token => !token)) continue;
    const key = gram.join(" ");
    const positions = index.get(key) || [];
    if (positions.length < maxOccurrences) positions.push(i);
    else index.set(key, null);
    if (!index.has(key)) index.set(key, positions);
  }
  return { tokens, index, ngramSize };
}

function findTranscriptWindow(chunkText, anchorIndex, options = {}) {
  if (!anchorIndex || !Array.isArray(anchorIndex.tokens) || !(anchorIndex.index instanceof Map)) return null;
  const source = tokensFromText(chunkText);
  const n = anchorIndex.ngramSize || 4;
  const maxSpan = Number(options.maxSpanWords || 1800);
  const padding = Number(options.paddingWords || 100);
  const anchors = [];
  for (let i = 0; i <= source.length - n; i++) {
    const key = source.slice(i, i + n).join(" ");
    const positions = anchorIndex.index.get(key);
    if (!positions || !positions.length) continue;
    for (const transcriptIndex of positions) anchors.push({ sourceIndex: i, transcriptIndex });
  }
  if (anchors.length < 4) return null;
  anchors.sort((a, b) => a.sourceIndex - b.sourceIndex || a.transcriptIndex - b.transcriptIndex);

  let best = null;
  for (let left = 0; left < anchors.length; left++) {
    const minTranscript = anchors[left].transcriptIndex;
    const candidates = [];
    let lastTranscript = -1;
    let lastSourceIndex = -1;
    for (let right = left; right < anchors.length; right++) {
      const item = anchors[right];
      if (item.transcriptIndex < minTranscript || item.transcriptIndex > minTranscript + maxSpan) continue;
      if (item.sourceIndex === lastSourceIndex || item.transcriptIndex <= lastTranscript) continue;
      candidates.push(item);
      lastSourceIndex = item.sourceIndex;
      lastTranscript = item.transcriptIndex;
    }
    if (!best || candidates.length > best.length ||
        (candidates.length === best.length && candidates.length &&
         candidates[candidates.length - 1].sourceIndex - candidates[0].sourceIndex >
         best[best.length - 1].sourceIndex - best[0].sourceIndex)) best = candidates;
  }
  if (!best || best.length < 4) return null;
  const first = best[0].transcriptIndex;
  const last = best[best.length - 1].transcriptIndex + n;
  if (last - first > maxSpan + n) return null;
  return {
    start: options.includeStart ? 0 : Math.max(0, first - padding),
    end: Math.min(anchorIndex.tokens.length, last + padding),
    anchorCount: best.length,
    sourceCoverage: best[best.length - 1].sourceIndex - best[0].sourceIndex + n
  };
}

module.exports = { normalizeAnchorWord, tokensFromText, buildTranscriptAnchorIndex, findTranscriptWindow };
