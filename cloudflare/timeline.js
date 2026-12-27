"use strict";

function buildTimeline(manifest) {
  const clips = Array.isArray(manifest?.generated) ? manifest.generated : [];
  const entries = clips.map((clip, index) => {
    const insertAtMs = clip.insertAtMs == null ? NaN : Number(clip.insertAtMs);
    const chapterOrder = clip.chapterOrder == null ? NaN : Number(clip.chapterOrder);
    return {
      id: String(clip.id || ""),
      speaker: String(clip.speaker || ""),
      text: String(clip.text || ""),
      insertAtMs: Number.isFinite(insertAtMs) && insertAtMs >= 0
        ? Math.round(insertAtMs) : null,
      chapterOrder: Number.isFinite(chapterOrder) && chapterOrder >= 0
        ? Math.round(chapterOrder) : null,
      deliveryDirection: String(clip.deliveryDirection || ""),
      size: Number.isFinite(Number(clip.size)) ? Number(clip.size) : null,
      createdAt: clip.createdAt || null,
      sourceIndex: index
    };
  });

  entries.sort((a, b) => {
    if (a.insertAtMs === null && b.insertAtMs !== null) return 1;
    if (a.insertAtMs !== null && b.insertAtMs === null) return -1;
    if (a.insertAtMs !== b.insertAtMs) return (a.insertAtMs ?? 0) - (b.insertAtMs ?? 0);
    if (a.chapterOrder === null && b.chapterOrder !== null) return 1;
    if (a.chapterOrder !== b.chapterOrder) return (a.chapterOrder ?? 0) - (b.chapterOrder ?? 0);
    return a.sourceIndex - b.sourceIndex;
  });

  const withWarnings = entries.map((entry, index) => {
    const warnings = [];
    if (entry.insertAtMs === null) warnings.push("missing-insertion-time");
    if (!entry.text.trim()) warnings.push("empty-dialogue");
    if (!entry.id) warnings.push("missing-clip-id");
    const previous = entries[index - 1];
    if (previous && entry.insertAtMs !== null &&
        previous.insertAtMs !== null && entry.insertAtMs === previous.insertAtMs) {
      warnings.push("same-insertion-time");
    }
    return { ...entry, warnings };
  });

  return {
    projectId: manifest?.id || null,
    generatedCount: clips.length,
    scheduledCount: withWarnings.filter(item => item.insertAtMs !== null).length,
    needsReviewCount: withWarnings.filter(item => item.warnings.length > 0).length,
    entries: withWarnings
  };
}

module.exports = { buildTimeline };
