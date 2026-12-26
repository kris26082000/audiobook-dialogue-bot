"use strict";

function buildDialogueOnlyReview(chapterText, extractChapterDialogue) {
  if (typeof extractChapterDialogue !== "function") {
    throw new TypeError("A dialogue parser is required.");
  }
  const rawSource = String(chapterText || "");
  const source = rawSource.charCodeAt(0) === 0xFEFF ? rawSource.slice(1) : rawSource;
  const parsed = extractChapterDialogue(source);
  const segments = Array.isArray(parsed?.segments) ? parsed.segments : [];
  const items = segments.map((segment, index) => {
    const spokenText = String(segment.spokenText || "").trim();
    return {
      number: index + 1,
      text: spokenText,
      spokenText,
      sourceExcerpt: String(segment.sourceLine || ""),
      sourceStart: Number.isFinite(segment.sourceStart) ? segment.sourceStart : null,
      sourceEnd: Number.isFinite(segment.sourceEnd) ? segment.sourceEnd : null,
      speaker: Number(segment.speakerConfidence || 0) >= 0.85 ? (segment.speaker || null) : null,
      speakerLabel: segment.speakerLabel || segment.speaker || null,
      suggestedSpeaker: segment.speakerLabel || segment.speaker || null,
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
      speaker: item.speakerLabel || item.speaker || item.suggestedSpeaker || "Говорящий не определён",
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
  item.speakerLabel = item.speaker;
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



function addDialogueLine(items, review, fragmentNumber, speaker, spokenText) {
  if (!Array.isArray(items) || !Array.isArray(review)) throw new TypeError("Dialogue review lists are required.");
  const index = Number(fragmentNumber) - 1;
  if (!Number.isInteger(index) || index < 0 || !review[index]) throw new RangeError("Review fragment number was not found.");
  const text = String(spokenText || "").trim();
  if (!text) throw new TypeError("The exact spoken line text is required.");
  const speakerLabel = String(speaker || "").trim();
  if (!speakerLabel) throw new TypeError("Use a speaker name or ? when the speaker is unknown.");
  const fragment = review[index];
  const item = {
    number: 0,
    text,
    spokenText: text,
    sourceExcerpt: String(fragment.text || ""),
    sourceStart: Number.isFinite(fragment.sourceStart) ? fragment.sourceStart : null,
    sourceEnd: Number.isFinite(fragment.sourceEnd) ? fragment.sourceEnd : null,
    speaker: speakerLabel === "?" ? null : speakerLabel.toLowerCase(),
    speakerLabel: speakerLabel === "?" ? null : speakerLabel,
    suggestedSpeaker: speakerLabel === "?" ? null : speakerLabel,
    speakerConfidence: speakerLabel === "?" ? 0 : 1,
    speakerSource: "manual-review-confirmation",
    deliveryDirection: "Естественно и разговорно, без излишней театральности.",
    confidence: 1,
    manualApproval: true,
    voiceOverride: null,
    segments: [{
      spokenText: text,
      deliveryDirection: "Естественно и разговорно, без излишней театральности.",
      confidence: 1,
      manualApproval: true,
      audioKey: null,
      approved: false,
      voiceOverride: null
    }]
  };
  const position = Number.isFinite(item.sourceStart)
    ? items.findIndex(existing => Number.isFinite(existing.sourceStart) && existing.sourceStart > item.sourceStart)
    : -1;
  if (position < 0) items.push(item);
  else items.splice(position, 0, item);
  items.forEach((entry, itemIndex) => { entry.number = itemIndex + 1; });
  review.splice(index, 1);
  return item;
}

function approveDialogueItems(items, lineNumber = null) {
  if (!Array.isArray(items)) throw new TypeError("Dialogue items are required.");
  const selected = lineNumber === null
    ? items.map((item, index) => ({ item, index }))
    : [{ item: items[Number(lineNumber) - 1], index: Number(lineNumber) - 1 }];
  if (lineNumber !== null && (!Number.isInteger(Number(lineNumber)) || Number(lineNumber) < 1 || !selected[0].item)) {
    throw new RangeError("Dialogue line number was not found.");
  }
  for (const entry of selected) {
    const segments = Array.isArray(entry.item.segments) ? entry.item.segments : [];
    if (!segments.length || segments.some(segment => !segment.audioKey)) {
      throw new Error("Dialogue line " + (entry.index + 1) + " has no generated audio yet.");
    }
    for (const segment of segments) segment.approved = true;
  }
  return selected.map(entry => entry.index + 1);
}

function assertDialogueReviewReady(review) {
  if (!review || !Array.isArray(review.missing)) throw new TypeError("Dialogue review is required.");
  if (Array.isArray(review.review) && review.review.length && review.reviewChecked !== true) {
    throw new Error("Unclassified source fragments still need human review.");
  }
  const segments = review.missing.flatMap(item => Array.isArray(item.segments) ? item.segments : []);
  if (!segments.length) throw new Error("No dialogue clips are available.");
  if (segments.some(segment => !segment.audioKey)) throw new Error("Some dialogue clips have not been generated.");
  if (segments.some(segment => segment.approved !== true)) throw new Error("Some dialogue clips have not been approved.");
  return { ready: true, clipCount: segments.length };
}

module.exports = {
  buildDialogueOnlyItems,
  buildDialogueOnlyReview,
  listItemsNeedingVoice,
  assignLineVoice,
  approveDialogueItems,
  assertDialogueReviewReady,
  addDialogueLine
};
