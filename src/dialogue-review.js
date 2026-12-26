"use strict";

function buildDialogueOnlyItems(chapterText, extractChapterDialogue) {
  if (typeof extractChapterDialogue !== "function") {
    throw new TypeError("A dialogue parser is required.");
  }
  const parsed = extractChapterDialogue(String(chapterText || ""));
  const tokens = Array.isArray(parsed?.tokens) ? parsed.tokens : [];
  const segments = Array.isArray(parsed?.segments) ? parsed.segments : [];
  const rows = segments.map((segment, index) => {
    const spokenText = String(segment.spokenText || "").trim();
    const firstToken = Number.isInteger(segment.tokenIndices?.[0])
      ? tokens[segment.tokenIndices[0]] : null;
    return {
      sourceStart: Number.isFinite(firstToken?.sourceStart) ? firstToken.sourceStart : Number(segment.lineIndex || index),
      sourceEnd: Number.isFinite(firstToken?.sourceEnd) ? firstToken.sourceEnd : null,
      segment,
      candidateOnly: false
    };
  }).filter(row => String(row.segment.spokenText || "").trim());

  // Do not silently discard dash-led spans the primary parser could not
  // classify. Surface them as explicit review candidates; they cannot be
  // synthesized until the user accepts them.
  for (const fragment of (Array.isArray(parsed?.unclassifiedSource) ? parsed.unclassifiedSource : [])) {
    const spokenText = String(fragment.text || "").replace(/^[—–]\s*/u, "").trim();
    if (!spokenText) continue;
    rows.push({
      sourceStart: Number.isFinite(fragment.start) ? fragment.start : Number(fragment.lineIndex || 0),
      sourceEnd: Number.isFinite(fragment.end) ? fragment.end : null,
      candidateOnly: true,
      segment: {
        spokenText,
        sourceLine: String(fragment.text || ""),
        speaker: null,
        speakerConfidence: 0,
        speakerSource: "unclassified-source-candidate",
        deliveryDirection: "Подачу определить после проверки реплики.",
        lineIndex: fragment.lineIndex
      }
    });
  }

  rows.sort((a, b) => a.sourceStart - b.sourceStart);
  return rows.map(({ segment, sourceStart, sourceEnd, candidateOnly }, index) => {
    const spokenText = String(segment.spokenText || "").trim();
    return {
      number: index + 1,
      sourceStart,
      sourceEnd,
      text: spokenText,
      spokenText,
      sourceExcerpt: String(segment.sourceLine || ""),
      speaker: !candidateOnly && Number(segment.speakerConfidence || 0) >= 0.85
        ? (segment.speaker || null) : null,
      suggestedSpeaker: segment.speaker || null,
      speakerConfidence: Number(segment.speakerConfidence || 0),
      speakerSource: segment.speakerSource || "unresolved",
      deliveryDirection: segment.deliveryDirection || "Естественно и разговорно, без излишней театральности.",
      confidence: 1,
      manualApproval: !candidateOnly,
      candidateOnly,
      skipped: false,
      voiceOverride: null,
      segments: [{
        spokenText,
        deliveryDirection: segment.deliveryDirection || "",
        confidence: 1,
        manualApproval: !candidateOnly,
        audioKey: null,
        approved: false,
        voiceOverride: null
      }]
    };
  });
}

function listItemsNeedingVoice(items, assignments, findCharacterVoice) {
  const rows = Array.isArray(items) ? items : [];
  const voices = assignments || {};
  return rows.map((item, index) => ({ item, index }))
    .filter(({ item }) => {
      if (item.skipped || item.candidateOnly || item.manualApproval === false) return false;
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
  if (items[index].candidateOnly || items[index].manualApproval === false) {
    throw new Error("Accept this review candidate before assigning a voice.");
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
    // A changed voice invalidates the old clip. The next /generate creates
    // a fresh file with the new voice instead of silently reusing stale audio.
    segment.audioKey = null;
    segment.approved = false;
    segment.voiceTitle = null;
  }
  return item;
}

function acceptDialogueCandidate(items, lineNumber) {
  const index = Number(lineNumber) - 1;
  if (!Array.isArray(items) || !Number.isInteger(index) || index < 0 || !items[index]) {
    throw new RangeError("Dialogue line number was not found.");
  }
  const item = items[index];
  if (!item.candidateOnly) throw new Error("This line is not a review candidate.");
  item.candidateOnly = false;
  item.manualApproval = true;
  item.speaker = null;
  item.segments = (item.segments || []).map(segment => ({ ...segment, manualApproval: true }));
  return item;
}

function skipDialogueItem(items, lineNumber) {
  const index = Number(lineNumber) - 1;
  if (!Array.isArray(items) || !Number.isInteger(index) || index < 0 || !items[index]) {
    throw new RangeError("Dialogue line number was not found.");
  }
  items[index].skipped = true;
  return items[index];
}

module.exports = {
  buildDialogueOnlyItems,
  listItemsNeedingVoice,
  assignLineVoice,
  acceptDialogueCandidate,
  skipDialogueItem
};
