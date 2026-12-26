"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

async function concatenateAudioBuffers(buffers, ffmpegPath) {
  if (!ffmpegPath) throw new Error("FFmpeg path is required.");
  if (!Array.isArray(buffers) || !buffers.length) throw new Error("At least one audio clip is required.");
  if (buffers.some(buffer => !Buffer.isBuffer(buffer) || buffer.length === 0)) {
    throw new TypeError("Every audio clip must be a non-empty Buffer.");
  }

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dialogue-concat-"));
  try {
    const listPath = path.join(directory, "concat.txt");
    const outputPath = path.join(directory, "assembled.mp3");
    const entries = [];
    for (let index = 0; index < buffers.length; index++) {
      const clipPath = path.join(directory, String(index).padStart(4, "0") + ".mp3");
      await fs.writeFile(clipPath, buffers[index]);
      entries.push("file '" + clipPath.replace(/'/g, "'\\''") + "'");
    }
    await fs.writeFile(listPath, entries.join("\n") + "\n", "utf8");
    await execFileAsync(ffmpegPath, [
      "-hide_banner", "-loglevel", "error",
      "-f", "concat", "-safe", "0", "-i", listPath,
      "-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100", "-ac", "2",
      outputPath
    ]);
    const output = await fs.readFile(outputPath);
    if (!output.length) throw new Error("FFmpeg produced an empty dialogue file.");
    return output;
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { concatenateAudioBuffers };
