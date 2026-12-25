const { createHash } = require("node:crypto");

function normalizeAnchor(value) {
  return String(value || "").normalize("NFKC")
    .toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function markOrderedInsertionGroups(alignment, chapterText) {
  const chapter = String(chapterText || "");
  (alignment.missing || []).forEach((item, itemIndex) => {
    const excerpt = String(item.sourceExcerpt || "").trim();
    const spoken = String(item.spokenText || item.text || "").trim();
    let sourceOrder = item.sourceStart !== null && item.sourceStart !== undefined &&
      Number.isFinite(Number(item.sourceStart)) ? Number(item.sourceStart) : -1;
    if (sourceOrder < 0) sourceOrder = excerpt ? chapter.indexOf(excerpt) : -1;
    if (sourceOrder < 0 && spoken) sourceOrder = chapter.indexOf(spoken);
    if (sourceOrder < 0) sourceOrder = Number(item.sourceOrderFallback ?? itemIndex);
    item.chapterOrder = sourceOrder * 100;
    const parts = Array.isArray(item.segments) && item.segments.length ? item.segments : [item];
    parts.forEach((part, partIndex) => {
      const partSourceOrder = part.sourceStart !== null && part.sourceStart !== undefined &&
        Number.isFinite(Number(part.sourceStart)) ? Number(part.sourceStart) : sourceOrder + partIndex / 100;
      part.chapterOrder = partSourceOrder * 100;
      const before = normalizeAnchor(part.before);
      const after = normalizeAnchor(part.after);
      if (before && after) {
        part.insertionGroupId = createHash("sha256")
          .update(before + "\n" + after)
          .digest("hex")
          .slice(0, 20);
      }
    });
    delete item.sourceOrderFallback;
  });
  return alignment;
}

module.exports = { markOrderedInsertionGroups, normalizeAnchor };
