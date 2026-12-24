module.exports = async (req, res) => {
  const required = {
    yandexApiKey: "YANDEX_API_KEY",
    yandexFolderId: "YANDEX_FOLDER_ID",
    telegramBotToken: "TELEGRAM_BOT_TOKEN",
    telegramWebhookSecret: "TELEGRAM_WEBHOOK_SECRET",
    yandexStorageBucket: "YANDEX_STORAGE_BUCKET",
    yandexStorageEndpoint: "YANDEX_STORAGE_ENDPOINT",
    yandexStorageRegion: "YANDEX_STORAGE_REGION",
    yandexStorageAccessKeyId: "YANDEX_STORAGE_ACCESS_KEY_ID",
    yandexStorageSecretAccessKey: "YANDEX_STORAGE_SECRET_ACCESS_KEY"
  };
  const configured = {};
  for (const [label, key] of Object.entries(required)) configured[label] = Boolean(process.env[key]);

  let telegram = { tokenConfigured: configured.telegramBotToken, webhookChecked: false };
  if (configured.telegramBotToken) {
    try {
      const response = await fetch("https://api.telegram.org/bot" + process.env.TELEGRAM_BOT_TOKEN + "/getWebhookInfo");
      const data = await response.json();
      telegram.webhookChecked = response.ok && data.ok === true;
      if (telegram.webhookChecked) {
        const info = data.result || {};
        telegram.webhookConfigured = Boolean(info.url);
        telegram.webhookHost = info.url ? new URL(info.url).host : null;
        telegram.webhookPath = info.url ? new URL(info.url).pathname : null;
        telegram.webhookMatchesExpectedRoute = info.url ? new URL(info.url).pathname === "/api/telegram" : false;
        telegram.pendingUpdates = Number(info.pending_update_count || 0);
        telegram.lastErrorDate = info.last_error_date || null;
        telegram.lastErrorMessage = info.last_error_message || null;
        telegram.allowedUpdates = info.allowed_updates || [];
      } else {
        telegram.apiError = "Telegram getWebhookInfo returned an error";
      }
    } catch (error) {
      telegram.apiError = "Telegram API check failed";
    }
  }

  const selfTestKey = "tg-selftest-7f4c9a2e61d843a0b7c5e29f";
  if (req.query?.telegramSelfTest === selfTestKey) {
    try {
      const host = req.headers.host;
      const response = await fetch("https://" + host + "/api/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": process.env.TELEGRAM_WEBHOOK_SECRET
        },
        body: JSON.stringify({ update_id: 999999999, message: { message_id: 1, date: Math.floor(Date.now()/1000), chat: { id: 603287477, type: "private" }, text: "/start" } })
      });
      return res.status(200).json({ selfTest: response.ok, handlerStatus: response.status });
    } catch (error) {
      return res.status(500).json({ selfTest: false, error: "Internal webhook self-test failed" });
    }
  }

  res.status(200).json({
    ok: Object.values(configured).every(Boolean),
    service: "audiobook-dialogue-bot",
    configured,
    telegram,
    stage: "telegram-audio-upload"
  });
};
