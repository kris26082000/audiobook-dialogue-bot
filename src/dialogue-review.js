"use strict";

function buildDialogueOnlyItems(chapterText, extractChapterDialogue) {
  if (typeof extractChapterDialogue !== "function") {
    throw new TypeError("A dialogue parser is required.");
  }
  const parsed = extractChapterDialogue(String(chapterText || ""));
  const segments = Array.isArray(parsed?.segments) ? parsed.segments : [];
  return segments.map((segment, index) => {
    const spokenText = String(segment.spokenText || "").trim();
    return {
      number: index + 1,
      text: spokenText,
      spokenText,
      sourceExcerpt: String(segment.sourceLine || ""),
      speaker: Number(segment.speakerConfidence || 0) >= 0.90 ? (segment.speaker || null) : null,
      suggestedSpeaker: segment.speaker || null,
      speakerConfidence: Number(segment.speakerConfidence || 0),
      speakerSource: segment.speakerSource || "unresolved",
      sourceStart: segment.sourceStart !== null && segment.sourceStart !== undefined && Number.isFinite(Number(segment.sourceStart)) ? Number(segment.sourceStart) : null,
      sourceEnd: segment.sourceEnd !== null && segment.sourceEnd !== undefined && Number.isFinite(Number(segment.sourceEnd)) ? Number(segment.sourceEnd) : null,
      extractionOrigin: segment.origin || "dash-parser",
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
        voiceOverride: null
      }]
    };
  }).filter(item => item.spokenText);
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
    // A changed voice invalidates only this line's previous audio.
    delete segment.audioKey;
    delete segment.voiceTitle;
  }
  delete item.audioKey;
  delete item.voiceTitle;
  return item;
}

module.exports = { buildDialogueOnlyItems, listItemsNeedingVoice, assignLineVoice };
