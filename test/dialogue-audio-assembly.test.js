"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const ffmpegPath = require("ffmpeg-static");
const { concatenateAudioBuffers } = require("../src/dialogue-audio-assembly");

const execFileAsync = promisify(execFile);

test("concatenates separate MP3 dialogue clips into a decodable continuous file", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dialogue-audio-test-"));
  try {
    const clips = [];
    for (const [index, frequency] of [440, 660].entries()) {
      const file = path.join(directory, "clip-" + index + ".mp3");
      await execFileAsync(ffmpegPath, [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "sine=frequency=" + frequency + ":duration=0.25",
        "-c:a", "libmp3lame", "-b:a", "64k", "-ar", "44100", "-ac", "1",
        file
      ]);
      clips.push(await fs.readFile(file));
    }
    const assembled = await concatenateAudioBuffers(clips, ffmpegPath);
    assert.ok(Buffer.isBuffer(assembled));
    assert.ok(assembled.length > 0);
    const output = path.join(directory, "assembled.mp3");
    await fs.writeFile(output, assembled);
    await execFileAsync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-i", output, "-f", "null", "-"]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

test("rejects empty or invalid clip collections without invoking FFmpeg", async () => {
  await assert.rejects(() => concatenateAudioBuffers([], ffmpegPath), /at least one/i);
  await assert.rejects(() => concatenateAudioBuffers([Buffer.alloc(0)], ffmpegPath), /non-empty Buffer/i);
  await assert.rejects(() => concatenateAudioBuffers([Buffer.from("x")], null), /FFmpeg path/i);
});
