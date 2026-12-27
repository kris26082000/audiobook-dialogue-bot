"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const telegramTest = require("../src/api/telegram").__test;
const { alignChapterToTranscript } = require("../src/dialogue-aligner");

test("accepts exact same-paragraph evidence linking a pronoun to a named character", () => {
  const paragraph = "Гермиона посмотрела на него. — Да? — спросила она.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Да?", "Гермиона", paragraph),
    true
  );
});

test("accepts a same-paragraph attribution cue even when the evidence phrase does not repeat the dialogue", () => {
  const paragraph = "Гермиона посмотрела на него. — Так бережёт? — спросила она.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Так бережёт?", "Гермиона", "спросила она"),
    true
  );
});

test("rejects an attribution cue when the dialogue itself is not in the paragraph", () => {
  const paragraph = "— Что? — спросил он.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Так бережёт?", "Гермиона", "спросила она"),
    false
  );
});

test("accepts a separate same-paragraph pronoun cue when the named antecedent is present", () => {
  const paragraph = "Гермиона посмотрела на него. — Так бережёт? — спросила она.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Так бережёт?", "Гермиона", "спросила она"),
    true
  );
});

test("rejects a pronoun attribution when its named antecedent is absent from the paragraph", () => {
  const paragraph = "— Так бережёт? — спросила она.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Так бережёт?", "Гермиона", "спросила она"),
    false
  );
});

test("accepts inflected canonical character names in same-paragraph evidence", () => {
  const paragraph = "Малфой повернулся к Гермионе. — Скучала? — спросил он.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Скучала?", "Драко Малфой", "спросил он"),
    true
  );
});

test("rejects evidence that has no speech attribution predicate", () => {
  const paragraph = "Гермиона посмотрела на него. — Так бережёт?";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Так бережёт?", "Гермиона", "Гермиона посмотрела на него"),
    false
  );
});

test("rejects evidence that exists only outside the current paragraph", () => {
  const paragraph = "— Что? — спросил он.";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Что?", "Мальсибер", "Мальсибер сказал: Что?"),
    false
  );
});

test("rejects a character mention that is not linked to the utterance", () => {
  const paragraph = "Гермиона посмотрела на дверь. — Что?";
  assert.equal(
    telegramTest.hasVerifiableLocalEvidence(paragraph, "Что?", "Гермиона", "Гермиона посмотрела на дверь."),
    false
  );
});

test("single-paragraph helper stays available for strict deterministic checks", () => {
  const chapter = "Гермиона посмотрела на него.\n— Да? — спросила она.\n\nДрако отвернулся.";
  assert.equal(
    telegramTest.paragraphForLine(chapter, 1),
    "Гермиона посмотрела на него.\n— Да? — спросила она."
  );
});

test("context evidence can link a target quote to an explicit speech tag in the adjacent paragraph", () => {
  const target = "— Ты пришёл? — спросила она.";
  const context = "ПРЕДЫДУЩИЙ КОНТЕКСТ:\\nГермиона подошла к двери.\\n\\nЦЕЛЕВОЙ АБЗАЦ:\\n" + target;
  assert.equal(
    telegramTest.hasVerifiableContextEvidence(target, context, "Ты пришёл?", "Гермиона", "спросила она"),
    true
  );
});

test("context evidence still requires the target quote and a speech attribution cue", () => {
  const target = "— Ты пришёл?";
  const context = "ПРЕДЫДУЩИЙ КОНТЕКСТ:\\nГермиона сказала что-то.\\n\\nЦЕЛЕВОЙ АБЗАЦ:\\n" + target;
  assert.equal(
    telegramTest.hasVerifiableContextEvidence(target, context, "Ты пришёл?", "Гермиона", "Гермиона сказала что-то"),
    true
  );
  assert.equal(
    telegramTest.hasVerifiableContextEvidence(target, context, "Другой текст", "Гермиона", "Гермиона сказала что-то"),
    false
  );
  assert.equal(
    telegramTest.hasVerifiableContextEvidence(target, context, "Ты пришёл?", "Гермиона", "Гермиона вошла"),
    false
  );
});

test("paragraph context extraction includes one adjacent paragraph on each side and labels the target", () => {
  const chapter = "Гермиона подошла к двери.\\n\\n— Ты пришёл? — спросила она.\\n\\nДрако отвернулся.";
  const context = telegramTest.paragraphContextForLine(chapter, 2);
  assert.match(context, /ПРЕДЫДУЩИЙ КОНТЕКСТ/);
  assert.match(context, /ЦЕЛЕВОЙ АБЗАЦ/);
  assert.match(context, /СЛЕДУЮЩИЙ КОНТЕКСТ/);
});

test("parses JSON wrapped in a model markdown fence", () => {
  assert.deepEqual(
    telegramTest.parseModelJson('before\n```json\n{"decisions":[]}\n```\nafter'),
    { decisions: [] }
  );
});

test("aligner accepts only an explicit verified AI speaker override, without changing source text", () => {
  const chapter = "Драко посмотрел на дверь.\n— Кто там?\nГермиона ответила.";
  const transcript = "Драко посмотрел на дверь. Гермиона ответила.".split(/\s+/u).map((text, index) => ({
    text: text.replace(/[.!?]/gu, ""),
    startMs: 1000 + index * 400,
    endMs: 1200 + index * 400
  }));
  const result = alignChapterToTranscript(chapter, transcript, {
    speakerOverrides: {
      0: { speaker: "Драко", confidence: 0.96, source: "ai-verified-local-attribution" }
    }
  });
  const item = result.missing.find(candidate => candidate.spokenText === "Кто там?");
  assert.ok(item);
  assert.equal(item.speaker, "Драко");
  assert.equal(item.speakerSource, "ai-verified-local-attribution");
  assert.equal(item.spokenText, "Кто там?");
});

test("includes pronoun-derived continuations in AI review instead of trusting inherited labels", async () => {
  const oldKey = process.env.YANDEX_API_KEY;
  const oldFolder = process.env.YANDEX_FOLDER_ID;
  delete process.env.YANDEX_API_KEY;
  delete process.env.YANDEX_FOLDER_ID;
  try {
    const chapter = "Гермиона посмотрела на него. — Я думаю, — сказала она, — что ты прав.";
    const parsed = require("../src/dialogue-aligner").extractChapterDialogue(chapter);
    const result = await telegramTest.reviewSpeakerAttributionsWithAi(chapter, parsed);
    assert.deepEqual(Object.keys(result), ["0", "1"]);
    assert.equal(result[1].source, "ai-review-unavailable");
  } finally {
    if (oldKey === undefined) delete process.env.YANDEX_API_KEY; else process.env.YANDEX_API_KEY = oldKey;
    if (oldFolder === undefined) delete process.env.YANDEX_FOLDER_ID; else process.env.YANDEX_FOLDER_ID = oldFolder;
  }
});

test("DeepSeek discovers speakers and YandexGPT independently verifies contextual evidence", async () => {
  const originalFetch = global.fetch;
  const oldKey = process.env.YANDEX_API_KEY;
  const oldFolder = process.env.YANDEX_FOLDER_ID;
  const oldPrimaryModel = process.env.YANDEX_SPEAKER_PRIMARY_MODEL;
  const oldVerifierModel = process.env.YANDEX_SPEAKER_VERIFIER_MODEL;
  const paragraph = "Гермиона посмотрела на него. — Да? — спросила она.";
  const replies = [
    { decisions: [{ id: 0, speaker: "Гермиона", confidence: 0.91, evidence: "спросила она", reason: "Местоимение относится к единственной названной женщине в абзаце." }] },
    { checks: [{ id: 0, approved: true, speaker: "Гермиона", confidence: 0.9, evidence: "спросила она", reason: "Подтверждено локальной ремаркой и antecedent в том же абзаце." }] }
  ];
  let calls = 0;
  const modelCalls = [];
  delete process.env.YANDEX_SPEAKER_PRIMARY_MODEL;
  delete process.env.YANDEX_SPEAKER_VERIFIER_MODEL;
  process.env.YANDEX_API_KEY = "test-key";
  process.env.YANDEX_FOLDER_ID = "test-folder";
  global.fetch = async (_url, options) => {
    modelCalls.push(JSON.parse(options.body).model);
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(replies[calls++]) } }] })
    };
  };
  try {
    const result = await telegramTest.reviewSpeakerAttributionsWithAi(paragraph, {
      segments: [{ id: 0, lineIndex: 0, spokenText: "Да?", speaker: null, speakerConfidence: 0, speakerSource: "unresolved" }]
    });
    assert.equal(calls, 2);
    assert.deepEqual(modelCalls, ["gpt://test-folder/deepseek-v4.1-flash", "gpt://test-folder/yandexgpt-5.1"]);
    assert.equal(result[0].speaker, "Гермиона");
    assert.equal(result[0].source, "ai-verified-contextual-attribution");
    assert.equal(result[0].confidence, 0.9);
    assert.equal(result[0].verifierModel, "yandexgpt-5.1");
  } finally {
    global.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.YANDEX_API_KEY; else process.env.YANDEX_API_KEY = oldKey;
    if (oldFolder === undefined) delete process.env.YANDEX_FOLDER_ID; else process.env.YANDEX_FOLDER_ID = oldFolder;
    if (oldPrimaryModel === undefined) delete process.env.YANDEX_SPEAKER_PRIMARY_MODEL; else process.env.YANDEX_SPEAKER_PRIMARY_MODEL = oldPrimaryModel;
    if (oldVerifierModel === undefined) delete process.env.YANDEX_SPEAKER_VERIFIER_MODEL; else process.env.YANDEX_SPEAKER_VERIFIER_MODEL = oldVerifierModel;
  }
});

test("falls back to YandexGPT discovery but fails closed when DeepSeek cannot independently verify", async () => {
  const originalFetch = global.fetch;
  const oldKey = process.env.YANDEX_API_KEY;
  const oldFolder = process.env.YANDEX_FOLDER_ID;
  const oldPrimaryModel = process.env.YANDEX_SPEAKER_PRIMARY_MODEL;
  const oldVerifierModel = process.env.YANDEX_SPEAKER_VERIFIER_MODEL;
  const paragraph = "Гермиона посмотрела на него. — Так бережёт? — спросила она.";
  const primary = { decisions: [{ id: 0, speaker: "Гермиона", confidence: 0.91, evidence: "спросила она", reason: "Локальная ремарка." }] };
  let calls = 0;
  const modelCalls = [];
  delete process.env.YANDEX_SPEAKER_PRIMARY_MODEL;
  delete process.env.YANDEX_SPEAKER_VERIFIER_MODEL;
  process.env.YANDEX_API_KEY = "test-key";
  process.env.YANDEX_FOLDER_ID = "test-folder";
  global.fetch = async (_url, options) => {
    const model = JSON.parse(options.body).model;
    modelCalls.push(model);
    calls++;
    if (model.endsWith("/deepseek-v4.1-flash")) {
      return { ok: false, status: 404, json: async () => ({ error: "model unavailable" }) };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(primary) } }] }) };
  };
  try {
    const result = await telegramTest.reviewSpeakerAttributionsWithAi(paragraph, {
      segments: [{ id: 0, lineIndex: 0, spokenText: "Так бережёт?", speaker: null, speakerConfidence: 0, speakerSource: "unresolved" }]
    });
    assert.equal(calls, 3);
    assert.deepEqual(modelCalls, [
      "gpt://test-folder/deepseek-v4.1-flash",
      "gpt://test-folder/yandexgpt-5.1",
      "gpt://test-folder/deepseek-v4.1-flash"
    ]);
    assert.equal(result[0].speaker, null);
    assert.equal(result[0].source, "ai-review-unavailable");
  } finally {
    global.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.YANDEX_API_KEY; else process.env.YANDEX_API_KEY = oldKey;
    if (oldFolder === undefined) delete process.env.YANDEX_FOLDER_ID; else process.env.YANDEX_FOLDER_ID = oldFolder;
    if (oldPrimaryModel === undefined) delete process.env.YANDEX_SPEAKER_PRIMARY_MODEL; else process.env.YANDEX_SPEAKER_PRIMARY_MODEL = oldPrimaryModel;
    if (oldVerifierModel === undefined) delete process.env.YANDEX_SPEAKER_VERIFIER_MODEL; else process.env.YANDEX_SPEAKER_VERIFIER_MODEL = oldVerifierModel;
  }
});


test("rejects an AI assignment when the independent verifier disagrees", async () => {
  const originalFetch = global.fetch;
  const oldKey = process.env.YANDEX_API_KEY;
  const oldFolder = process.env.YANDEX_FOLDER_ID;
  const paragraph = "Гермиона посмотрела на него. — Да? — спросила она.";
  const replies = [
    { decisions: [{ id: 0, speaker: "Гермиона", confidence: 0.97, evidence: paragraph, reason: "Первичный вывод." }] },
    { checks: [{ id: 0, approved: false, speaker: null, confidence: 0.2, evidence: paragraph, reason: "Неоднозначно." }] }
  ];
  let calls = 0;
  process.env.YANDEX_API_KEY = "test-key";
  process.env.YANDEX_FOLDER_ID = "test-folder";
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(replies[calls++]) } }] })
  });
  try {
    const result = await telegramTest.reviewSpeakerAttributionsWithAi(paragraph, {
      segments: [{ id: 0, lineIndex: 0, spokenText: "Да?", speaker: null, speakerConfidence: 0, speakerSource: "unresolved" }]
    });
    assert.equal(calls, 2);
    assert.equal(result[0].speaker, null);
    assert.equal(result[0].source, "ai-review-rejected");
  } finally {
    global.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.YANDEX_API_KEY; else process.env.YANDEX_API_KEY = oldKey;
    if (oldFolder === undefined) delete process.env.YANDEX_FOLDER_ID; else process.env.YANDEX_FOLDER_ID = oldFolder;
  }
});
