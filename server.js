const http = require("node:http");
const handler = require("./src/api/telegram");

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("ok");
    return;
  }

  if (req.method !== "POST" || req.url !== "/api/telegram") {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413);
        res.end("Payload Too Large");
        return;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    req.body = raw ? JSON.parse(raw) : {};
  } catch (error) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Invalid JSON");
    return;
  }

  res.status = (code) => {
    res.statusCode = code;
    return {
      send: (value) => {
        if (!res.headersSent) res.setHeader("content-type", "text/plain; charset=utf-8");
        res.end(value == null ? "" : String(value));
      }
    };
  };

  try {
    await handler(req, res);
    if (!res.writableEnded) res.end("ok");
  } catch (error) {
    console.error("Webhook server adapter error:", error);
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end("Internal Server Error");
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Audiobook Telegram webhook listening on port " + PORT);
});
