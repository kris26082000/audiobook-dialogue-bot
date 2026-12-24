module.exports = (req, res) => {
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
  res.status(200).json({
    ok: Object.values(configured).every(Boolean),
    service: "audiobook-dialogue-bot",
    configured,
    stage: "telegram-audio-upload"
  });
};
