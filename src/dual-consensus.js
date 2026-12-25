"use strict";

function normalizeDialogue(value) {
  return String(value || "").normalize("NFKC")
    .toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е")
    .replace(/[^\\p{L}\\p{N}]+/gu, " ")
    .trim();
}

function spokenKey(item) {
  const segments = Array.isArray(item && item.segments) ? item.segments : [];
  const parts = segments.length
    ? segments.map(part => normalizeDialogue(part && part.spokenText)).filter(Boolean)
    : [normalizeDialogue(item && (item.spokenText || item.text))].filter(Boolean);
  return parts.join(" ").replace(/\\s+/gu, " ").trim();
}

function mergeDualAlignmentResults(deterministic, model) {
  const deterministicMissing = Array.isArray(deterministic && deterministic.missing) ? deterministic.missing : [];
  const modelMissing = Array.isArray(model && model.missing) ? model.missing : [];
  const usedModel = new Set();
  const missing = [];
  const review = [
    ...(Array.isArray(deterministic && deterministic.review) ? deterministic.review : []),
    ...(Array.isArray(model && model.review) ? model.review : [])
  ];

  for (const candidate of deterministicMissing) {
    const key = spokenKey(candidate);
    const matchIndex = modelMissing.findIndex((proposal, index) =>
      !usedModel.has(index) && key && spokenKey(proposal) === key
    );
    if (matchIndex < 0) {
      review.push({
        text: candidate.spokenText || candidate.text || (candidate.segments || []).map(part => part.spokenText || "").join(" … "),
        sourceExcerpt: candidate.sourceExcerpt || "",
        reason: "Текстовый diff считает фрагмент пропущенным, но независимый поиск YandexGPT не подтвердил, что это прямая речь. Автоматическая озвучка заблокирована."
      });
      continue;
    }

    usedModel.add(matchIndex);
    const modelCandidate = modelMissing[matchIndex];
    missing.push({
      ...candidate,
      verification: {
        method: "deterministic-transcript-diff+YandexGPT",
        agreement: "confirmed",
        modelSpeaker: modelCandidate.speaker || null,
        modelConfidence: Number.isFinite(Number(modelCandidate.confidence)) ? Number(modelCandidate.confidence) : null
      }
    });
  }

  for (let index = 0; index < modelMissing.length; index++) {
    if (usedModel.has(index)) continue;
    const candidate = modelMissing[index];
    review.push({
      text: candidate.spokenText || candidate.text || (candidate.segments || []).map(part => part.spokenText || "").join(" … "),
      sourceExcerpt: candidate.sourceExcerpt || "",
      reason: "YandexGPT обнаружил возможную пропущенную реплику, но последовательное сопоставление с таймкодами не подтвердило её отсутствие в начитке. Нужна ручная проверка."
    });
  }

  const seenReview = new Set();
  const uniqueReview = review.filter(item => {
    const key = normalizeDialogue(item && item.text);
    const reason = normalizeDialogue(item && item.reason);
    const identity = key + "|" + reason;
    if (!key || seenReview.has(identity)) return false;
    seenReview.add(identity);
    return true;
  });

  return {
    ...deterministic,
    missing,
    review: uniqueReview,
    method: "dual-consensus-v1",
    stats: {
      ...(deterministic && deterministic.stats ? deterministic.stats : {}),
      deterministicCandidates: deterministicMissing.length,
      modelCandidates: modelMissing.length,
      consensusCandidates: missing.length,
      deterministicOnlyCandidates: deterministicMissing.length - missing.length,
      modelOnlyCandidates: modelMissing.length - usedModel.size
    }
  };
}

module.exports = { normalizeDialogue, spokenKey, mergeDualAlignmentResults };
