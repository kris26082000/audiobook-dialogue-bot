# ChatGPT audiobook studio (isolated uploader)

This is a new, deliberately isolated upload service. It does not import or call the old Telegram bot, its speech recognition, alignment, speaker attribution, selection, or assembly logic.

## Inputs
- `narration`: narrator's source recording (audio)
- `reference`: optional second audio version/reference
- `chapter`: TXT or DOCX chapter text

Files and a manifest are stored in the existing Yandex Object Storage bucket under `chatgpt-studio/<project-id>/`. The project access token is random and is required for every read/write. Fish Audio credentials are never sent to the browser.

## Environment
- `STUDIO_ACCESS_PASSWORD` (required; a private access code for creating upload packages)
- `FISH_API_KEY` (required only for TTS generation)
- `YANDEX_STORAGE_BUCKET`
- `YANDEX_STORAGE_ACCESS_KEY_ID`
- `YANDEX_STORAGE_SECRET_ACCESS_KEY`
- optional `YANDEX_STORAGE_ENDPOINT` (defaults to Yandex S3)
- optional `YANDEX_STORAGE_REGION` (defaults to ru-central1)
- `PORT` (defaults to 8080)

## Run
`node studio/server.js`

## Important integration boundary
The uploader creates private, token-protected download URLs. They are useful for transferring the source files, but a normal ChatGPT chat cannot automatically fetch arbitrary private URLs or invoke this service. Direct in-chat orchestration requires a supported authenticated connector/MCP route and must be proven with an actual audio round-trip before promising it. The Free plan currently has no custom-MCP connection path configured for this service.

## Fish Audio
Only the Fish Audio TTS request should be carried over from the old project. The existing code uses `POST https://api.fish.audio/v1/tts`, Bearer authentication, model `s3-pro-free`, `reference_id`, Russian language, MP3 format and 128 kbps. Do not copy the old dialogue-analysis or assembly code.
