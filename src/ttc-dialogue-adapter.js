"use strict";

function rangeForFallbackSegment(segment, parsed) {
  if (Number.isFinite(segment.sourceStart) && Number.isFinite(segment.sourceEnd)) {
    return { start: segment.sourceStart, end: segment.sourceEnd };
  }
  const tokens = (segment.tokenIndices || [])
    .map(index => parsed.tokens?.[index])
    .filter(token => token && Number.isFinite(token.sourceStart) && Number.isFinite(token.sourceEnd));
  if (!tokens.length) return { start: null, end: null };
  return {
    start: Math.min(...tokens.map(token => token.sourceStart)),
    end: Math.max(...tokens.map(token => token.sourceEnd))
  };
}

function overlaps(a, b) {
  return Number.isFinite(a.start) && Number.isFinite(a.end) &&
    Number.isFinite(b.start) && Number.isFinite(b.end) &&
    a.start < b.end && b.start < a.end;
}

function adaptTtcDialogue(sourceText, ttcResult, fallbackParser) {
  const source = String(sourceText || "");
  if (!ttcResult || !Array.isArray(ttcResult.replicas)) {
    throw new TypeError("TTC response must contain a replicas array.");
  }
  if (typeof fallbackParser !== "function") {
    throw new TypeError("A fallback parser is required for independent coverage checks.");
  }

  const segments = ttcResult.replicas.map((replica, index) => {
    const start = Number.isFinite(replica.startUtf16) ? replica.startUtf16 : replica.start;
    const end = Number.isFinite(replica.endUtf16) ? replica.endUtf16 : replica.end;
    const spokenText = String(replica.text || source.slice(start, end)).trim();
    return {
      id: index,
      spokenText,
      sourceLine: source.slice(start, end),
      sourceStart: start,
      sourceEnd: end,
      speaker: replica.speakerCanonical || replica.speaker || null,
      speakerLabel: replica.speaker || null,
      speakerConfidence: Number(replica.speakerConfidence || 0),
      speakerSource: replica.speakerSource || "ttc-unresolved",
      deliveryDirection: replica.deliveryDirection || "Естественно и разговорно, без излишней театральности."
    };
  }).filter(segment => segment.spokenText);

  const fallback = fallbackParser(source);
  const primaryRanges = segments.map(segment => ({ start: segment.sourceStart, end: segment.sourceEnd }));
  const candidates = [];

  for (const segment of (fallback.segments || [])) {
    const range = rangeForFallbackSegment(segment, fallback);
    if (primaryRanges.some(primary => overlaps(range, primary))) continue;
    if (segments.some(primary => primary.spokenText === String(segment.spokenText || "").trim())) continue;
    candidates.push({
      text: String(segment.spokenText || ""),
      reason: "Независимый резервный анализ нашёл дополнительную возможную реплику, которую TTC не выделил. Проверьте вручную.",
      start: range.start,
      end: range.end
    });
  }

  for (const fragment of (fallback.unclassifiedSource || [])) {
    const range = {
      start: Number.isFinite(fragment.start) ? fragment.start : null,
      end: Number.isFinite(fragment.end) ? fragment.end : null
    };
    if (primaryRanges.some(primary => overlaps(range, primary))) continue;
    const value = String(fragment.text || "").trim();
    if (!value || candidates.some(candidate =>
      candidate.text.trim() === value ||
      overlaps(range, { start: candidate.start, end: candidate.end })
    )) continue;
    candidates.push({
      text: value,
      reason: fragment.reason || "Резервный анализ не смог классифицировать фрагмент. Проверьте, не является ли он репликой.",
      start: range.start,
      end: range.end
    });
  }

  return {
    segments,
    unclassifiedSource: candidates,
    inventoryCoverage: {
      complete: true,
      sourceChars: source.length,
      ttcReplicaCount: segments.length,
      fallbackCandidateCount: candidates.length,
      fallbackInventory: fallback.inventoryCoverage || null
    }
  };
}

module.exports = { adaptTtcDialogue, rangeForFallbackSegment, overlaps };
