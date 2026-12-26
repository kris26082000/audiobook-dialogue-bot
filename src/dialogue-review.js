"use strict";

function buildDialogueOnlyReview(chapterText, extractChapterDialogue) {
  if (typeof extractChapterDialogue !== "function") {
    throw new TypeError("A dialogue parser is required.");
  }
  const source = String(chapterText || "").replace(/^\\uFEFF/u, "");
  const parsed = extractChapterDialogue(source);
  const segments = Array.isArray(parsed?.segments) ? parsed.segments : [];
  const items = segments.map((segment, index) => {
    const spokenText = String(segment.spokenText || "").trim();
    return {
      number: index + 1,
      text: spokenText,
      spokenText,
      sourceExcerpt: String(segment.sourceLine || ""),
      speaker: Number(segment.speakerConfidence || 0) >= 0.85 ? (segment.speaker || null) : null,
      suggestedSpeaker: segment.speaker || null,
      speakerConfidence: Number(segment.speakerConfidence || 0),
      speakerSource: segment.speakerSource || "unresolved",
      deliveryDirection: segment.deliveryDirection || "Естественно и разговорно, без излишней театральности.",
      confidence: 1,
      manualApproval: true,
      voiceOverride: null,
      segments: [{
        spokenText,
        deliveryDirection: segment.deliveryDirection || "",
        confidence: 1,
        manualApproval: true,
        audioKey: null,
        approved: false,
        voiceOverride: null
      }]
    };
  }).filter(item => item.spokenText);

  // The parser must never silently discard a source fragment. Unclassified
  // spans are kept in a separate human-review queue and are never synthesized.
  const review = (Array.isArray(parsed?.unclassifiedSource) ? parsed.unclassifiedSource : [])
    .map(fragment => ({
      text: String(fragment.text || ""),
      reason: String(fragment.reason || "Фрагмент исходного текста не классифицирован. Проверьте, не является ли он репликой."),
      sourceStart: Number.isFinite(Number(fragment.start)) ? Number(fragment.start) : null,
      sourceEnd: Number.isFinite(Number(fragment.end)) ? Number(fragment.end) : null,
      lineIndex: Number.isFinite(Number(fragment.lineIndex)) ? Number(fragment.lineIndex) : null
    }))
    .filter(fragment => fragment.text.trim());

  return {
    items,
    review,
    inventoryCoverage: parsed?.inventoryCoverage || null,
    sourceChars: source.length
  };
}

function buildDialogueOnlyItems(chapterText, extractChapterDialogue) {
  return buildDialogueOnlyReview(chapterText, extractChapterDialogue).items;
}

function listItemsNeedingVoice(items, assignments, findCharacterVoice) {
  const rows = Array.isArray(items) ? items : [];
  const voices = assignments || {};
  return rows.map((item, index) => ({ item, index }))
    .filter(({ item }) => {
      if (item.voiceOverride?.referenceId) return false;
      if (typeof findCharacterVoice === "function" && item.speaker &&
          findCharacterVoice(voices, item.speaker)?.referenceId) return false;
      return true;
    })
    .map(({ item, index }) => ({
      number: index + 1,
      speaker: item.speaker || item.suggestedSpeaker || "Говорящий не определён",
      text: item.spokenText || item.text || ""
    }));
}

function assignLineVoice(items, lineNumber, speaker, voice) {
  const index = Number(lineNumber) - 1;
  if (!Array.isArray(items) || !Number.isInteger(index) || index < 0 || !items[index]) {
    throw new RangeError("Dialogue line number was not found.");
  }
  if (!String(speaker || "").trim()) throw new TypeError("A speaker label is required.");
  if (!voice?.referenceId) throw new TypeError("A Fish Audio voice reference ID is required.");
  const item = items[index];
  item.speaker = String(speaker).trim();
  item.voiceOverride = {
    character: item.speaker,
    referenceId: String(voice.referenceId),
    voiceTitle: String(voice.voiceTitle || voice.title || voice.referenceId),
    assignedAt: new Date().toISOString()
  };
  item.manualApproval = true;
  for (const segment of (Array.isArray(item.segments) ? item.segments : [])) {
    segment.voiceOverride = { ...item.voiceOverride };
  }
  return item;
}

module.exports = {
  buildDialogueOnlyItems,
  buildDialogueOnlyReview,
  listItemsNeedingVoice,
  assignLineVoice
};
