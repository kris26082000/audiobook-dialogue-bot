# Audiobook restoration studio on Vercel

The studio is a separate web workflow. It does not call the Telegram bot or reuse the old bot's dialogue selection, speaker attribution, or assembly pipeline.

## Workflow

1. Upload the narrator MP3 and the chapter as TXT or Markdown.
2. Yandex SpeechKit v3 performs asynchronous Russian speech recognition and returns word-level timestamps.
3. OpenAI Responses API compares the complete chapter with the transcript and returns structured candidate missing dialogue, speaker attribution, timestamp anchors, evidence, and a review queue. The user must verify each line before generation.
4. Fish Audio generates only the individually confirmed dialogue clips using their selected `reference_id`.
5. The Vercel server uses FFmpeg to splice generated clips into the narrator track, adding one second of silence before and after each clip, then stores the final MP3 in Yandex Object Storage.

## Vercel environment variables

Required:
- `STUDIO_ACCESS_PASSWORD` — private access code used to create projects.
- `OPENAI_API_KEY` — OpenAI API key used only by the server-side dialogue analysis endpoint.
- `FISH_API_KEY` — Fish Audio API key.
- `YANDEX_API_KEY` — service-account API key for SpeechKit.
- `YANDEX_FOLDER_ID` — Yandex Cloud folder ID.
- `YANDEX_STORAGE_BUCKET`
- `YANDEX_STORAGE_ACCESS_KEY_ID`
- `YANDEX_STORAGE_SECRET_ACCESS_KEY`

Optional:
- `OPENAI_MODEL` — defaults to `gpt-6.3-astra`.
- `YANDEX_STORAGE_ENDPOINT` — defaults to `https://storage.yandexcloud.net`.
- `YANDEX_STORAGE_REGION` — defaults to `ru-central1`.

Keep all keys in Vercel Environment Variables. They are never sent to the browser. The Preview environment for the `cloudflare-gateway` Git branch must have its own `STUDIO_ACCESS_PASSWORD` entry (target `Preview`, Git Branch `cloudflare-gateway`). Production should have a password only when the production site is intentionally enabled.

## Vercel routes

- `GET /api/studio/health` — reports which integrations are configured (never returns secrets).
- `POST /api/studio/projects` — creates a token-protected project.
- `POST /api/studio/projects/:id/upload-url` — issues a short-lived direct upload URL.
- `POST /api/studio/projects/:id/complete` — verifies the uploaded object.
- `POST|GET /api/studio/projects/:id/transcription` — starts/polls SpeechKit.
- `POST|GET /api/studio/projects/:id/analysis` — runs or retrieves OpenAI structured dialogue analysis.
- `POST /api/studio/projects/:id/tts` — generates one confirmed Fish Audio clip.
- `GET /api/studio/projects/:id/timeline` — returns the generated clips sorted by timestamp.
- `POST|GET /api/studio/projects/:id/assemble` — assembles or retrieves the final MP3.

Project manifests and generated audio are stored in the existing Yandex Object Storage bucket under `chatgpt-studio/<project-id>/`. The project token is random and required for project operations. Projects expire after 14 days.

## Upload CORS

Large source files are uploaded by the browser directly to Yandex Object Storage using short-lived SigV4 presigned PUT URLs. The bucket must allow browser CORS requests. Preserve existing rules and add an origin rule for the Vercel preview/production domains:

- Allowed methods: `PUT`, `GET`, `HEAD`.
- Allowed headers: `*`.
- Expose headers: `ETag`.
- Max age: `3000` seconds.

If CORS is not configured, browser uploads fail at preflight. See the [Yandex Object Storage CORS guide](https://yandex.cloud/en/docs/storage/operations/buckets/cors).

## Audio assembly limits

The server-side assembler currently accepts MP3 narrator recordings and up to 50 generated clips per project. It uses FFmpeg from the `ffmpeg-static` dependency, writes temporary files under `/tmp`, and removes them after the job. The Vercel function is configured for a 300-second maximum; the assembler stops before that limit. Very large inputs or long processing times may still exceed the Hobby plan's available runtime or memory, so a successful real-file test is required before relying on it for a final audiobook.

## Validation checklist

- Confirm Preview has `OPENAI_API_KEY` and branch-scoped `STUDIO_ACCESS_PASSWORD` configured for `cloudflare-gateway`.
- Confirm the Object Storage bucket CORS rule permits the current Vercel origin.
- Test SpeechKit with a short MP3 and confirm word timestamps are returned.
- Test OpenAI analysis with a short chapter excerpt and manually review its missing-dialogue candidates.
- Test Fish Audio with one confirmed line.
- Test assembly on a real recording and listen to the beginning, insertion points, and end of the resulting MP3.
