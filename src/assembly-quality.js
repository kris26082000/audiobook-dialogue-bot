"use strict";

const DEFAULT_PAUSE_MS = 1000;

function calculateInsertionPauses(naturalGapBeforeMs, targetPauseMs = DEFAULT_PAUSE_MS, includeAfterPause = true) {
  const target = Math.max(0, Number(targetPauseMs) || 0);
  const natural = Number(naturalGapBeforeMs);
  const knownNaturalGap = Number.isFinite(natural) && natural >= 0 ? natural : 0;
  return {
    pauseBeforeMs: Math.max(0, Math.round(target - knownNaturalGap)),
    pauseAfterMs: includeAfterPause ? Math.round(target) : 0
  };
}

function validateAssemblyClips(clips, originalDurationMs) {
  if (!Array.isArray(clips) || !clips.length) throw new Error("Нет аудиофрагментов для сборки.");
  const duration = Number(originalDurationMs);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Некорректная длительность исходной начитки.");
  const ordered = [...clips].sort((a, b) =>
    Number(a.insertAtMs) - Number(b.insertAtMs) ||
    Number(a.chapterOrder ?? a.index) - Number(b.chapterOrder ?? b.index) ||
    Number(a.index) - Number(b.index));
  for (const clip of ordered) {
    const at = Number(clip.insertAtMs);
    const until = Number(clip.replaceUntilMs ?? at);
    if (!Number.isFinite(at) || at < 0 || at > duration ||
        !Number.isFinite(until) || until < at || until > duration) {
      throw new Error("Некорректная точка вставки реплики " + clip.index + ". Сборка остановлена.");
    }
    if (!Buffer.isBuffer(clip.bytes) || !clip.bytes.length) {
      throw new Error("У реплики " + clip.index + " отсутствует аудиофайл.");
    }
  }
  return ordered;
}

module.exports = { DEFAULT_PAUSE_MS, calculateInsertionPauses, validateAssemblyClips };
