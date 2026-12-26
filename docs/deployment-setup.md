# Connecting accounts after the bot is ready

Add these variables in the Railway service's Variables panel. Do not send API keys or bot tokens in Telegram or in this chat.

Required for the text-only workflow:
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET` (recommended)
- `YANDEX_STORAGE_ACCESS_KEY_ID`
- `YANDEX_STORAGE_SECRET_ACCESS_KEY`
- `YANDEX_STORAGE_BUCKET`
- `YANDEX_STORAGE_ENDPOINT` (normally `https://storage.yandexcloud.net`)
- `YANDEX_STORAGE_REGION` (normally `ru-central1`)
- `FISH_API_KEY` for the Fish Audio voice catalog and explicit synthesis commands.

The TTC dialogue extractor runs locally in the Railway container. It does not need a Yandex API key and does not send chapter text to an external AI service.

`YANDEX_API_KEY` and `YANDEX_FOLDER_ID` are only needed for the separate legacy audio-recognition workflow; they are not needed to parse a text chapter.

Fish Audio synthesis is separate from Yandex Cloud. The bot does not call it automatically: only `/generate` and `/redo` initiate synthesis. Check the provider's current pricing before using those commands.
