function buildChapterChunks(chapterText, options = {}) {
  const chapter = String(chapterText || "");
  const chunkSize = Math.max(300, Math.floor(Number(options.chunkSize) || 2600));
  const overlap = Math.max(1, Math.min(chunkSize - 1, Math.floor(Number(options.overlap) || 260)));
  const chunks = [];
  let cursor = 0;

  while (cursor < chapter.length) {
    let end = Math.min(chapter.length, cursor + chunkSize);
    if (end < chapter.length) {
      const previousBoundary = chapter.lastIndexOf("\n", end);
      if (previousBoundary > cursor + Math.floor(chunkSize * 0.55)) {
        end = previousBoundary;
      } else {
        // If a single paragraph is longer than the target chunk, include the
        // whole paragraph rather than cutting away its opening dialogue dash.
        const nextBoundary = chapter.indexOf("\n", end);
        if (nextBoundary >= 0) end = nextBoundary;
      }
    }

    const text = chapter.slice(cursor, end).trim();
    if (text) chunks.push({ text, start: cursor, end });
    if (end >= chapter.length) break;

    const desiredCursor = Math.max(cursor + 1, end - overlap);
    const previousBoundary = chapter.lastIndexOf("\n", desiredCursor);
    if (previousBoundary > cursor) {
      cursor = previousBoundary + 1;
    } else {
      const nextBoundary = chapter.indexOf("\n", desiredCursor);
      cursor = nextBoundary >= 0 ? nextBoundary + 1 : desiredCursor;
    }
    if (cursor <= chunks[chunks.length - 1].start) {
      cursor = Math.max(chunks[chunks.length - 1].start + 1, desiredCursor);
    }
  }

  return chunks;
}

module.exports = { buildChapterChunks };
