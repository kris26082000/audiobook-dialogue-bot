# Cloudflare audiobook service — development branch

The Worker now contains the first server-side processing routes. It is still an engineering build, not a deployed or end-user-ready application.

## Cloudflare resources

- Worker name: `audiobook-gateway`.
- KV binding: `CREDENTIALS`, namespace ID supplied for this project.
- Worker secrets:
  - `STUDIO_ACCESS_PASSWORD`: private access password for the credential page.
  - `ENCRYPTION_KEY`: base64 encoding of exactly 32 cryptographically random bytes.

## Credentials accepted by the protected page

- Yandex SpeechKit API key and folder ID.
- Fish Audio API key.
- Yandex Object Storage bucket, access key ID, secret access key, region, HTTPS endpoint.

The credential bundle is encrypted with AES-256-GCM before being written to KV. Encrypted credentials expire after 14 days, matching the project retention window. The connection ID is returned once and is used by the private project API; API key values are never returned by the Worker.

## Implemented Worker routes

- `GET /` — mobile-friendly credential entry page.
- `POST /api/connect` — validates and encrypts the credential bundle.
- `GET /api/health` — reports whether the required Worker bindings/secrets exist (does not reveal secret values).
- `POST /api/projects` — creates a 14-day project using `x-studio-password` and `x-connection-id`; returns a bearer token once.
- `GET /api/projects/:id` — reads project metadata with bearer token.
- `POST /api/projects/:id/upload-url` — creates a short-lived Yandex S3-compatible presigned upload URL for narration, reference audio, or chapter text.
- `POST /api/projects/:id/complete` — verifies uploaded object with Object Storage HEAD and records metadata.
- `POST /api/projects/:id/transcription` — starts Yandex SpeechKit v3 async recognition.
- `GET /api/projects/:id/transcription` — polls SpeechKit and returns text plus word timestamps.
- `POST /api/projects/:id/analysis` — aligns the uploaded chapter against SpeechKit word timestamps, returning missing-dialogue candidates and a separate conservative review list; `GET` retrieves the saved analysis.
- Generated clip records retain their proposed insertion timestamp and chapter order for the later assembly stage.
- `POST /api/projects/:id/tts` — generates one Fish Audio clip and stores it in Object Storage.
- `GET /api/projects/:id/files/:kind` and `GET /api/projects/:id/generated/:clipId` — issue short-lived download redirects.

Project manifests and encrypted credential bundles use KV. Large audio files are uploaded directly from the browser to Yandex Object Storage using presigned URLs, not streamed through the Worker.

## Remaining work / limitations

- The page now supports credential setup, creating a project, uploading narration/reference/chapter files, starting and polling SpeechKit, and manually generating individual Fish Audio clips. The dialogue-review and speaker-mapping workflow is still not implemented.
- The API routes need automated integration tests against a Cloudflare-compatible runtime and real Yandex/Fish test credentials.
- Yandex Object Storage CORS must allow browser `PUT` from the eventual Worker page origin, and allow the required request headers.
- Final timeline editing and MP3 assembly are not implemented. The final assembly needs a browser-side audio engine or a separate compute service; it must preserve the original narration and insert generated clips with the agreed pauses.
- No authenticated ChatGPT connector exists in this project. A deployed Worker does not automatically give this chat access to private uploaded files or stored credentials.
- This branch has not been deployed. Do not treat it as ready for real credentials or production use until integration testing and the assembly workflow are complete.

Never paste API keys into ChatGPT messages.
