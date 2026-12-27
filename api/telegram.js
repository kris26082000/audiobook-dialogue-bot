// Vercel production entrypoint: use the full, current bot implementation.
module.exports = require("../src/api/telegram");
module.exports.config = { maxDuration: 300 };
