const crypto = require("node:crypto");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const bot = require("./api/telegram");

const MAX_FILE_BYTES = 250 * 1024 * 1024;
const ALLOWED_FILE_HOSTS = ["chatgpt.com", "openai.com", "oaiusercontent.com"];

function textResult(value) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
}
function jsonResult(value, summary) {
  return { content: [{ type: "text", text: (summary ? summary + "\\n\\n" : "") + JSON.stringify(value) }] };
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}
function getBearer(req) {
  const value = String(req.headers.authorization || "");
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}
function ownerForToken(token) {
  return "mcp_" + crypto.createHash("sha256").update(token).digest("hex").slice(0, 24);
}
function allowedDownloadHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return ALLOWED_FILE_HOSTS.some(domain => host === domain || host.endsWith("." + domain));
}
async function downloadChatGPTFile(file, maxBytes = MAX_FILE_BYTES) {
  if (!file || typeof file.download_url !== "string" || typeof file.file_id !== "string") {
    throw new Error("ChatGPT не передал файл в ожидаемом формате. Повтори загрузку файла в чат.");
  }
  const url = new URL(file.download_url);
  if (url.protocol !== "https:" || !allowedDownloadHost(url.hostname) || url.username || url.password) {
    throw new Error("Отклонён небезопасный адрес файла.");
  }
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error("Не удалось получить вложение из ChatGPT: HTTP " + response.status);
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Error("Файл превышает лимит 250 МБ.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > maxBytes) throw new Error("Файл пуст или превышает лимит 250 МБ.");
  return {
    bytes,
    mimeType: String(file.mime_type || response.headers.get("content-type") || "application/octet-stream").split(";")[0],
    fileName: String(file.file_name || "upload.bin").slice(0, 160)
  };
}
function createDownloadToken(ownerId, key) {
  const secret = process.env.MCP_API_TOKEN;
  if (!secret) throw new Error("MCP_API_TOKEN не настроен.");
  const payload = Buffer.from(JSON.stringify({ ownerId, key, exp: Date.now() + 30 * 60 * 1000 })).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return payload + "." + signature;
}
function verifyDownloadToken(token) {
  const secret = process.env.MCP_API_TOKEN;
  if (!secret || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac("sha256", secret).update(parts[0]).digest("base64url");
  if (!safeEqual(expected, parts[1])) return null;
  try {
    const data = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!data.ownerId || !String(data.ownerId).startsWith("mcp_") ||
        !String(data.key || "").startsWith("jobs/" + data.ownerId + "/") ||
        !Number.isFinite(data.exp) || data.exp < Date.now()) return null;
    return data;
  } catch (_) { return null; }
}
function createServer(ownerId) {
  const server = new McpServer({ name: "audiobook-dialogue", version: "1.0.0" });
  const openAIFileSchema = z.object({
    download_url: z.string(),
    file_id: z.string(),
    mime_type: z.string().optional(),
    file_name: z.string().optional()
  });
  const commonMeta = {
    "openai/toolInvocation/invoking": "Обрабатываю аудиокнигу…",
    "openai/toolInvocation/invoked": "Готово"
  };

  server.registerTool("submit_audiobook_materials", {
    title: "Загрузить главу и начитку",
    description: "Use when the user attaches the original narrator audio and the full chapter text. Reads ChatGPT file attachments directly; stores the chapter and starts Yandex SpeechKit transcription. Optional voice_assignments is a list of character names, Fish Audio reference IDs and aliases. Fish Audio credentials stay on the server.",
    inputSchema: {
      audio_file: openAIFileSchema,
      chapter_file: openAIFileSchema.optional(),
      chapter_text: z.string().max(500000).optional(),
      voice_assignments: z.array(z.object({
        character: z.string().min(1).max(120),
        reference_id: z.string().min(1).max(200),
        aliases: z.array(z.string().max(120)).max(30).optional()
      })).max(200).optional()
    },
    _meta: { ...commonMeta, "openai/fileParams": ["audio_file", "chapter_file"] }
  }, async ({ audio_file, chapter_file, chapter_text, voice_assignments }) => {
    try {
      let chapter = typeof chapter_text === "string" ? chapter_text : "";
      if (chapter_file) {
        const file = await downloadChatGPTFile(chapter_file, 5 * 1024 * 1024);
        chapter = file.bytes.toString("utf8").replace(/^\uFEFF/, "");
      }
      if (!chapter.trim()) throw new Error("Прикрепи полный текст главы файлом TXT или передай chapter_text.");
      if (Buffer.byteLength(chapter, "utf8") > 500000) throw new Error("Текст главы превышает лимит 500 КБ.");
      const audio = await downloadChatGPTFile(audio_file);
      if (!audio.mimeType.startsWith("audio/") && audio.mimeType !== "application/octet-stream") {
        throw new Error("Первый файл должен быть аудио.");
      }
      await bot.saveChapterText(ownerId, chapter);
      if (Array.isArray(voice_assignments) && voice_assignments.length) {
        await bot.saveVoiceAssignments(ownerId, voice_assignments);
      }
      const job = await bot.processUploadedAudio(ownerId, audio.bytes, audio.fileName, audio.mimeType);
      return jsonResult({ ...job, chapterChars: chapter.length, voiceAssignments: (voice_assignments || []).length },
        "Материалы сохранены. Распознавание запущено: " + job.status + ". Идентификатор задачи: " + job.jobId + ".");
    } catch (error) { return textResult("Ошибка загрузки материалов: " + String(error.message || error)); }
  });

  server.registerTool("check_transcription", {
    title: "Проверить распознавание",
    description: "Use after uploading audio to check Yandex SpeechKit. When complete, returns the full transcript with word-level timestamps.",
    inputSchema: {},
    _meta: commonMeta
  }, async () => {
    try {
      const result = await bot.refreshTranscription(ownerId);
      return jsonResult(result, result.status === "done"
        ? "Распознавание завершено. Слов: " + result.wordCount + ". Ниже расшифровка с таймкодами."
        : "Текущий статус распознавания: " + result.status + ".");
    } catch (error) { return textResult("Ошибка проверки распознавания: " + String(error.message || error)); }
  });

  server.registerTool("align_chapter", {
    title: "Сопоставить текст и начитку",
    description: "Use after transcription is complete. Runs deterministic alignment without a second LLM provider and returns missing dialogue candidates, timings, source excerpts, speaker hints and items requiring review. ChatGPT should independently review speaker attribution and ask the user to confirm uncertain cases.",
    inputSchema: {},
    _meta: commonMeta
  }, async () => {
    try {
      const result = await bot.runChatGptAlignment(ownerId);
      return jsonResult(result, "Сопоставление завершено. Найдено реплик: " + result.candidateCount + "; требуется проверка: " + result.reviewCount + ".");
    } catch (error) { return textResult("Ошибка сопоставления: " + String(error.message || error)); }
  });

  server.registerTool("accept_review_dialogue", {
    title: "Принять реплики из списка проверки",
    description: "Use only after ChatGPT has shown the uncertain review candidates and the user explicitly approves particular entries. Each accepted entry must have a confirmed speaker with an assigned Fish Audio voice. If the candidate has no timing anchors, provide an approximate insert_at_ms timestamp confirmed by the user. Accepted candidates are moved into the generation list with manual approval.",
    inputSchema: {
      decisions: z.array(z.object({
        number: z.number().int().min(1),
        speaker: z.string().min(1).max(120),
        insert_at_ms: z.number().min(0).optional()
      })).min(1).max(500)
    },
    _meta: commonMeta
  }, async ({ decisions }) => {
    try {
      const result = await bot.acceptChatGptReview(ownerId, decisions);
      return jsonResult(result, "Принято реплик из проверки: " + result.accepted.length + ". Осталось на проверке: " + result.remainingReviewCount + ".");
    } catch (error) { return textResult("Не удалось принять реплики: " + String(error.message || error)); }
  });

  server.registerTool("confirm_dialogue", {
    title: "Подтвердить реплики и говорящих",
    description: "Use only after ChatGPT has shown the detected dialogue list and the user has confirmed or corrected it. Applies the user's speaker corrections and generation selection. Do not generate audio before this confirmation.",
    inputSchema: {
      decisions: z.array(z.object({
        number: z.number().int().min(1),
        speaker: z.string().max(120).optional(),
        selected: z.boolean().optional()
      })).min(1).max(500)
    },
    _meta: commonMeta
  }, async ({ decisions }) => {
    try {
      const result = await bot.confirmChatGptDialogue(ownerId, decisions);
      return jsonResult(result, "Подтверждения сохранены. Выбрано реплик для генерации: " + result.selectedCount + ".");
    } catch (error) { return textResult("Не удалось сохранить подтверждения: " + String(error.message || error)); }
  });

  server.registerTool("generate_dialogue", {
    title: "Сгенерировать реплики через Fish Audio",
    description: "Use only after the user has confirmed dialogue and speaker assignments. Generates up to five eligible missing dialogue fragments per call using the configured Fish Audio voices.",
    inputSchema: {},
    _meta: commonMeta
  }, async () => {
    try {
      await bot.runMcpCommand(ownerId, "/generate");
      const result = await bot.getMcpJobSnapshot(ownerId);
      return jsonResult(result, "Пакет генерации обработан. Готовых аудиофрагментов: " + result.generatedCount + ".");
    } catch (error) { return textResult("Ошибка генерации Fish Audio: " + String(error.message || error)); }
  });

  server.registerTool("assemble_chapter", {
    title: "Собрать итоговую аудиоглаву",
    description: "Use after all selected dialogue fragments have been generated and checked. Inserts dialogue into the original narrator track with the configured pauses and preserves the source track.",
    inputSchema: {},
    _meta: commonMeta
  }, async () => {
    try {
      const result = await bot.runAssembly(ownerId);
      if (!result || !result.ok) return textResult({ ok: false, issues: result?.issues || ["Сборка не завершена. Проверь статусы и генерацию."] });
      return jsonResult(result, "Сборка завершена. Вставлено фрагментов: " + result.clipCount + ". Теперь получи итоговый файл.");
    } catch (error) { return textResult("Ошибка сборки: " + String(error.message || error)); }
  });

  server.registerTool("get_assembled_audio", {
    title: "Получить готовую аудиоглаву",
    description: "Use after assembly succeeds. Returns a short-lived private download link to the finished MP3 file.",
    inputSchema: {},
    _meta: commonMeta
  }, async () => {
    try {
      const job = await bot.getMcpJobSnapshot(ownerId);
      if (!job.assembledKey) throw new Error("Итоговый файл ещё не собран.");
      const domain = String(process.env.RAILWAY_PUBLIC_DOMAIN || "audiobook-dialogue-bot-production.up.railway.app").trim();
      if (!domain) throw new Error("Не задан публичный домен Railway.");
      const token = createDownloadToken(ownerId, job.assembledKey);
      const url = "https://" + domain + "/mcp/download?token=" + encodeURIComponent(token);
      return {
        content: [
          { type: "text", text: "Готовый MP3: " + url + "\nСсылка действует 30 минут." },
          { type: "resource_link", uri: url, name: "audiobook-chapter.mp3", mimeType: "audio/mpeg", description: "Собранная аудиоглава" }
        ]
      };
    } catch (error) { return textResult("Не удалось получить итоговый файл: " + String(error.message || error)); }
  });

  return server;
}

async function handleMcpHttp(req, res) {
  const expected = process.env.MCP_API_TOKEN;
  const supplied = getBearer(req);
  if (!expected || !safeEqual(expected, supplied)) {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8", "www-authenticate": "Bearer", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }
  const expectedHost = String(process.env.RAILWAY_PUBLIC_DOMAIN || "audiobook-dialogue-bot-production.up.railway.app").split(":")[0].toLowerCase();
  const suppliedHost = String(req.headers.host || "").split(":")[0].toLowerCase();
  if (suppliedHost !== expectedHost) {
    res.writeHead(421, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Misdirected Request" }));
    return;
  }
  const ownerId = ownerForToken(supplied);
  const server = createServer(ownerId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
  await transport.close().catch(() => {});
}

async function handleMcpDownload(req, res) {
  const url = new URL(req.url, "http://localhost");
  const data = verifyDownloadToken(url.searchParams.get("token") || "");
  if (!data) {
    res.writeHead(401, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("Ссылка недействительна или истекла.");
    return;
  }
  try {
    const bytes = await bot.readObject(data.key);
    if (!bytes || !bytes.length) throw new Error("Файл не найден.");
    res.writeHead(200, {
      "content-type": "audio/mpeg",
      "content-length": String(bytes.length),
      "content-disposition": 'attachment; filename="audiobook-chapter.mp3"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff"
    });
    res.end(bytes);
  } catch (error) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end("Не удалось получить аудиофайл.");
  }
}

module.exports = { handleMcpHttp, handleMcpDownload };
