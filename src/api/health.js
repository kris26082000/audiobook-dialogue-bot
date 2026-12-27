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
    yandexStorageSecretAccessKey: "YANDEX_STORAGE_SECRET_ACCESS_KEY",
    fishApiKey: "FISH_API_KEY"
  };
  const configured = {};
  for (const [label, key] of Object.entries(required)) configured[label] = Boolean(process.env[key]);

  let telegram = { tokenConfigured: configured.telegramBotToken, webhookChecked: false, identityChecked: false };
  if (configured.telegramBotToken) {
    const base = "https://api.telegram.org/bot" + process.env.TELEGRAM_BOT_TOKEN + "/";
    try {
      const meResponse = await fetch(base + "getMe");
      const me = await meResponse.json();
      telegram.identityChecked = meResponse.ok && me.ok === true;
      if (telegram.identityChecked) {
        telegram.botId = me.result.id;
        telegram.botUsername = me.result.username || null;
        telegram.botName = me.result.first_name || null;
      }
    } catch (_) {
      telegram.identityError = "Telegram bot identity check failed";
    }
    try {
      const response = await fetch(base + "getWebhookInfo");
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
    } catch (_) {
      telegram.apiError = "Telegram API check failed";
    }
  }

  res.status(200).json({
    ok: Object.values(configured).every(Boolean),
    service: "audiobook-dialogue-bot",
    configured,
    telegram,
    stage: "telegram-audio-upload-speechkit-transcription-chapter-alignment"
  });
};
