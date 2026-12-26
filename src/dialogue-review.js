"use strict";

const { inferDeliveryDirection } = require("./dialogue-aligner");

function normalizeSpeaker(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function buildDialogueOnlyItems(chapterText, extractChapterDialogue, ttcResult = null) {
  if (typeof extractChapterDialogue !== "function") {
    throw new TypeError("A dialogue parser is required.");
  }
  const source = String(chapterText || "");
  const parsed = extractChapterDialogue(source);
  const tokens = Array.isArray(parsed?.tokens) ? parsed.tokens : [];
  const heuristicSegments = Array.isArray(parsed?.segments) ? parsed.segments : [];
  const extracted = [];

  const boundsFor = segment => {
    const indexes = Array.isArray(segment.tokenIndices) ? segment.tokenIndices : [];
    const spans = indexes.map(index => tokens[index]).filter(Boolean);
    return {
      start: spans.length ? Math.min(...spans.map(token => Number(token.sourceStart)).filter(Number.isFinite)) : Number(segment.sourceStart),
      end: spans.length ? Math.max(...spans.map(token => Number(token.sourceEnd)).filter(Number.isFinite)) : Number(segment.sourceEnd)
    };
  };
  const lineExcerpt = (start, end) => {
    if (!Number.isFinite(start)) return "";
    const lineStart = source.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const newline = source.indexOf("\n", Math.max(0, end ?? start));
    const lineEnd = newline < 0 ? source.length : newline;
    return source.slice(lineStart, lineEnd).trim();
  };

  const ttcReplicas = Array.isArray(ttcResult?.replicas) ? ttcResult.replicas : [];
  if (ttcReplicas.length) {
    const usedHeuristic = new Set();
    for (const replica of ttcReplicas) {
      const start = Number(replica.start);
      const end = Number(replica.end);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > source.length) continue;
      const text = String(replica.text || source.slice(start, end)).trim();
      if (!text) continue;
      let best = null;
      let bestOverlap = 0;
      for (let index = 0; index < heuristicSegments.length; index++) {
        if (usedHeuristic.has(index)) continue;
        const bounds = boundsFor(heuristicSegments[index]);
        if (!Number.isFinite(bounds.start) || !Number.isFinite(bounds.end)) continue;
        const overlap = Math.max(0, Math.min(end, bounds.end) - Math.max(start, bounds.start));
        const ratio = overlap / Math.max(1, Math.min(end - start, bounds.end - bounds.start));
        if (ratio > bestOverlap) { bestOverlap = ratio; best = index; }
      }
      const matched = best !== null && bestOverlap >= 0.25 ? heuristicSegments[best] : null;
      if (matched) usedHeuristic.add(best);
      const heuristicSpeaker = matched && Number(matched.speakerConfidence || 0) >= 0.85
        ? String(matched.speaker || "").trim() : "";
      const ttcSpeaker = String(replica.speaker || "").trim();
      const conflict = heuristicSpeaker && ttcSpeaker &&
        normalizeSpeaker(heuristicSpeaker) !== normalizeSpeaker(ttcSpeaker);
      const trustedSpeaker = heuristicSpeaker && !conflict ? heuristicSpeaker : null;
      const suggestedSpeaker = conflict
        ? heuristicSpeaker + " / " + ttcSpeaker
        : (heuristicSpeaker || ttcSpeaker || matched?.speaker || null);
      extracted.push({
        spokenText: text,
        sourceLine: lineExcerpt(start, end),
        sourceStart: start,
        sourceEnd: end,
        speaker: trustedSpeaker,
        suggestedSpeaker,
        speakerConfidence: conflict ? 0 : (trustedSpeaker ? Number(matched.speakerConfidence) : (ttcSpeaker ? 0.65 : 0)),
        speakerSource: conflict ? "heuristic-ttc-disagreement" :
          (trustedSpeaker ? (matched.speakerSource || "heuristic-explicit") : (ttcSpeaker ? "ttc-spacy-suggestion" : "unresolved")),
        deliveryDirection: matched?.deliveryDirection || inferDeliveryDirection([lineExcerpt(start, end)], text),
        candidateOnly: false,
        extractionSource: "ttc"
      });
    }
    // A second independent parser may find lines TTC missed. Keep them visible,
    // but require explicit user confirmation before they can be voiced.
    for (let index = 0; index < heuristicSegments.length; index++) {
      if (usedHeuristic.has(index)) continue;
      const segment = heuristicSegments[index];
      const bounds = boundsFor(segment);
      extracted.push({
        ...segment,
        sourceStart: Number.isFinite(bounds.start) ? bounds.start : Number(segment.lineIndex || 0),
        sourceEnd: Number.isFinite(bounds.end) ? bounds.end : null,
        candidateOnly: true,
        extractionSource: "heuristic-only-review-candidate"
      });
    }
  } else {
    for (const segment of heuristicSegments) {
      const bounds = boundsFor(segment);
      extracted.push({
        ...segment,
        sourceStart: Number.isFinite(bounds.start) ? bounds.start : Number(segment.lineIndex || 0),
        sourceEnd: Number.isFinite(bounds.end) ? bounds.end : null,
        candidateOnly: false,
        extractionSource: "heuristic"
      });
    }
  }

  // Dash-led spans the heuristic parser could not classify are never silently
  // dropped; they are surfaced separately as review-only candidates.
  for (const fragment of (Array.isArray(parsed?.unclassifiedSource) ? parsed.unclassifiedSource : [])) {
    const spokenText = String(fragment.text || "").replace(/^[—–]\s*/u, "").trim();
    if (!spokenText) continue;
    const fragmentStart = Number.isFinite(fragment.start) ? fragment.start : Number(fragment.lineIndex || 0);
    const fragmentEnd = Number.isFinite(fragment.end) ? fragment.end : null;
    const alreadyCovered = fragmentEnd !== null && extracted.some(item =>
      Number.isFinite(item.sourceStart) && Number.isFinite(item.sourceEnd) &&
      Math.max(0, Math.min(fragmentEnd, item.sourceEnd) - Math.max(fragmentStart, item.sourceStart)) > 0
    );
    if (alreadyCovered) continue;
    extracted.push({
      spokenText,
      sourceLine: String(fragment.text || ""),
      sourceStart: fragmentStart,
      sourceEnd: fragmentEnd,
      speaker: null,
      speakerConfidence: 0,
      speakerSource: "unclassified-source-candidate",
      deliveryDirection: inferDeliveryDirection([fragment.text], spokenText),
      candidateOnly: true,
      extractionSource: "unclassified-source-review-candidate"
    });
  }

  extracted.sort((a, b) => Number(a.sourceStart || 0) - Number(b.sourceStart || 0));
  return extracted.map((segment, index) => {
    const spokenText = String(segment.spokenText || "").trim();
    const candidateOnly = Boolean(segment.candidateOnly);
    const confidence = Number(segment.speakerConfidence || 0);
    return {
      number: index + 1,
      sourceStart: Number.isFinite(segment.sourceStart) ? segment.sourceStart : null,
      sourceEnd: Number.isFinite(segment.sourceEnd) ? segment.sourceEnd : null,
      text: spokenText,
      spokenText,
      sourceExcerpt: String(segment.sourceLine || ""),
      speaker: !candidateOnly && confidence >= 0.85 ? (segment.speaker || null) : null,
      suggestedSpeaker: segment.suggestedSpeaker || segment.speaker || null,
      speakerConfidence: confidence,
      speakerSource: segment.speakerSource || "unresolved",
      extractionSource: segment.extractionSource || "heuristic",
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
  }).filter(item => item.spokenText);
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
