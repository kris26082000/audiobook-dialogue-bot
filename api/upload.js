// Vercel production entrypoint: delegate to the authenticated Blob upload handler.
module.exports = require("../src/api/upload");
module.exports.config = { maxDuration: 300 };
