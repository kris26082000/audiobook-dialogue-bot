"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");

function extractWithTtc(chapterText, options = {}) {
  const text = String(chapterText || "");
  if (!text.trim()) return Promise.resolve({ engine: "ttc", replicas: [] });
  const python = options.python || process.env.TTC_PYTHON || "python3";
  const script = path.join(__dirname, "..", "scripts", "ttc_extract.py");
  const timeoutMs = Number(options.timeoutMs || process.env.TTC_TIMEOUT_MS || 120000);
  const maxOutputBytes = Number(options.maxOutputBytes || 8 * 1024 * 1024);

  return new Promise((resolve, reject) => {
    const child = spawn(python, [script], {
      env: { ...process.env, TTC_RU_MODEL: process.env.TTC_RU_MODEL || "sm" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("TTC extraction timed out after " + timeoutMs + " ms."));
    }, timeoutMs);

    child.stdout.on("data", chunk => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout, "utf8") > maxOutputBytes) {
        child.kill("SIGKILL");
        finish(new Error("TTC output exceeded the configured size limit."));
      }
    });
    child.stderr.on("data", chunk => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.on("error", error => finish(error));
    child.on("close", code => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error("TTC process exited with code " + code + ": " + stderr.slice(-1500)));
        return;
      }
      try {
        const result = JSON.parse(stdout);
        if (!result || result.engine !== "ttc" || !Array.isArray(result.replicas)) {
          throw new Error("Unexpected TTC response schema.");
        }
        finish(null, result);
      } catch (error) {
        finish(new Error("Could not parse TTC response: " + error.message));
      }
    });
    child.stdin.on("error", error => finish(error));
    child.stdin.end(JSON.stringify({ text }));
  });
}

module.exports = { extractWithTtc };
