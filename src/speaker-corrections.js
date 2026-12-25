"use strict";

function parseSpeakerCorrections(raw, itemCount) {
  const lines = String(raw || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) throw new Error("Добавь хотя бы одну строку: 14 — Драко.");
  const corrections = [];
  const seen = new Set();
  for (const original of lines) {
    const line = original.replace(/^[•*]\s*/, "");
    const match = line.match(/^(\d+)\s*(?:[—–-]|\||:)\s*(.+?)\s*$/u);
    if (!match) throw new Error("Не понимаю строку «" + original.slice(0, 100) +
      "». Формат каждой строки: номер — персонаж.");
    const number = Number(match[1]);
    const character = match[2].trim();
    if (!Number.isSafeInteger(number) || number < 1 || number > itemCount) {
      throw new Error("Реплики №" + match[1] + " нет в текущем списке (всего " + itemCount + "). Ничего не изменено.");
    }
    if (!character || character.length > 80) {
      throw new Error("Некорректное имя персонажа в строке: «" + original.slice(0, 100) + "».");
    }
    if (seen.has(number)) throw new Error("Номер " + number + " указан несколько раз. Удали повтор, затем отправь команду снова.");
    seen.add(number);
    corrections.push({ number, character });
  }
  return corrections;
}

function applySpeakerCorrections(alignment, corrections, resolveVoice) {
  if (!alignment || !Array.isArray(alignment.missing)) throw new Error("Список найденных реплик не загружен.");
  const changes = [];
  for (const correction of corrections) {
    const item = alignment.missing[correction.number - 1];
    if (!item) throw new Error("Реплика №" + correction.number + " не найдена.");
    const voice = typeof resolveVoice === "function" ? resolveVoice(correction.character) : null;
    const speaker = voice && voice.character ? voice.character : correction.character;
    const previousSpeaker = item.speaker || "не определён";
    const changed = String(previousSpeaker) !== String(speaker);
    if (changed) {
      // Generated audio belongs to the old speaker. Invalidate only its pointers;
      // keep dialogue text, timestamps, anchors, selection and delivery directions.
      delete item.audioKey;
      delete item.voiceTitle;
      for (const segment of (Array.isArray(item.segments) ? item.segments : [])) {
        delete segment.audioKey;
        delete segment.voiceTitle;
      }
    }
    item.speaker = speaker;
    item.speakerManuallyCorrected = true;
    item.speakerCorrectionAt = new Date().toISOString();
    changes.push({
      number: correction.number,
      previousSpeaker,
      speaker,
      changed,
      hasVoice: Boolean(voice && voice.referenceId),
      invalidatedAudio: changed
    });
  }
  return changes;
}

module.exports = { parseSpeakerCorrections, applySpeakerCorrections };
