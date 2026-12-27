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
- `YANDEX_API_KEY` (service-account API key for SpeechKit asynchronous STT)
- `YANDEX_FOLDER_ID` (Yandex Cloud folder ID for that service account)
- `YANDEX_STORAGE_BUCKET`
- `YANDEX_STORAGE_ACCESS_KEY_ID`
- `YANDEX_STORAGE_SECRET_ACCESS_KEY`
- optional `YANDEX_STORAGE_ENDPOINT` (defaults to Yandex S3)
- optional `YANDEX_STORAGE_REGION` (defaults to ru-central1)
- `PORT` (defaults to 8080; local server only)

## Run locally
`node studio/server.js`

## Run on Vercel
The production entry point is `api/studio/[...path].js` (Node.js serverless function). Open `/studio/` to use the static uploader page. Large files are uploaded from the browser directly to Yandex Object Storage using short-lived SigV4 presigned PUT URLs; the Vercel function only creates the project, signs uploads, confirms uploaded objects, and handles SpeechKit/Fish Audio requests. This avoids routing 250 MB audio through a Vercel Function.

The Yandex Object Storage bucket must allow browser CORS requests. Add a CORS rule in the bucket's **Security → CORS** settings:

- Allowed origins: `https://*.vercel.app` and `https://audiobook-dialogue-bot.vercel.app` (add any custom domain separately).
- Allowed methods: `PUT`, `GET`, `HEAD`.
- Allowed headers: `*`.
- Expose headers: `ETag`.
- Max age: `3000` seconds.

Preserve any existing CORS rules when adding this rule. If CORS is not configured, browser uploads will fail at the preflight request before reaching Object Storage. Yandex's docs: https://yandex.cloud/en/docs/storage/operations/buckets/cors.

## Important integration boundary
The uploader creates private, token-protected download URLs. They are useful for transferring the source files, but a normal ChatGPT chat cannot automatically fetch arbitrary private URLs or invoke this service. Direct in-chat orchestration requires a supported authenticated connector/MCP route and must be proven with an actual audio round-trip before promising it. The Free plan currently has no custom-MCP connection path configured for this service.

## Yandex SpeechKit transcription
The studio uses only the existing Yandex SpeechKit API v3 asynchronous recognition flow; it does not reuse the old bot's dialogue analysis, alignment, speaker attribution, selection, or assembly logic.

- Upload the narration file first.
- `POST /api/projects/:id/transcription` starts Russian (`ru-RU`) recognition using the file already stored in Object Storage.
- `GET /api/projects/:id/transcription` checks the operation and, when ready, returns recognized text plus word-level timestamps.
- The result is cached in the project manifest so polling again does not repeat recognition.

The Yandex service account must have `ai.speechkit-stt.user` and `storage.uploader` roles in the folder. Asynchronous SpeechKit accepts recordings up to 4 hours, files up to 1 GB, and up to two audio channels. Results are retained by Yandex for a limited period, so the studio stores the returned transcript in its own manifest.

## Fish Audio
Only the Fish Audio TTS request should be carried over from the old project. The existing code uses `POST https://api.fish.audio/v1/tts`, Bearer authentication, model `s3-pro-free`, `reference_id`, Russian language, MP3 format and 128 kbps. Do not copy the old dialogue-analysis or assembly code.
