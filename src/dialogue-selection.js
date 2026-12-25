"use strict";

function parseSelectionSpec(value, total) {
  const source = String(value || "").trim();
  if (!source) throw new Error("Укажи номера реплик, например: 1,3-5,8.");
  const selected = new Set();
  for (const rawPart of source.split(",")) {
    const part = rawPart.trim();
    if (!part) throw new Error("В списке выбора есть пустой элемент.");
    const range = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!range) throw new Error("Не понимаю номер или диапазон «" + part + "». Пример: 1,3-5,8.");
    const first = Number(range[1]);
    const last = Number(range[2] || range[1]);
    if (first < 1 || last < first || last > total) {
      throw new Error("Номер или диапазон «" + part + "» вне списка. Сейчас реплик: " + total + ".");
    }
    for (let number = first; number <= last; number++) selected.add(number);
  }
  return [...selected].sort((a, b) => a - b);
}

function applySelection(alignment, numbers, selected, replace = false) {
  if (!alignment || !Array.isArray(alignment.missing)) throw new Error("Сначала выполни /align.");
  alignment.selectionMode = true;
  if (replace) {
    for (const item of alignment.missing) item.selectedForGeneration = false;
  }
  for (const number of numbers) {
    const item = alignment.missing[number - 1];
    if (!item) throw new Error("Реплика №" + number + " не найдена.");
    item.selectedForGeneration = Boolean(selected);
  }
  return alignment.missing.filter(item => item.selectedForGeneration === true).length;
}

function setAllSelection(alignment, selected) {
  if (!alignment || !Array.isArray(alignment.missing)) throw new Error("Сначала выполни /align.");
  alignment.selectionMode = true;
  for (const item of alignment.missing) item.selectedForGeneration = Boolean(selected);
  return alignment.missing.filter(item => item.selectedForGeneration === true).length;
}

function resetSelection(alignment) {
  if (!alignment || !Array.isArray(alignment.missing)) throw new Error("Сначала выполни /align.");
  alignment.selectionMode = false;
  for (const item of alignment.missing) delete item.selectedForGeneration;
  return alignment.missing.length;
}

module.exports = { parseSelectionSpec, applySelection, setAllSelection, resetSelection };
