# Cloudflare audiobook service — development branch

The Worker contains a working development scaffold for a mobile-first audiobook restoration workflow. It is **not deployed and is not production-ready**.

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

- `GET /` — mobile-friendly credential entry and project page.
- `POST /api/connect` — validates and encrypts the credential bundle.
- `GET /api/health` — reports whether required Worker bindings/secrets exist without revealing values.
- `POST /api/projects` — creates a 14-day project using `x-studio-password` and `x-connection-id`; returns a bearer token once.
- `GET /api/projects/:id` — reads project metadata with bearer token.
- `POST /api/projects/:id/upload-url` — creates a short-lived Yandex S3-compatible presigned upload URL for narration, reference audio, or chapter text.
- `POST /api/projects/:id/complete` — verifies uploaded objects with Object Storage HEAD and records metadata.
- `POST /api/projects/:id/transcription` — starts Yandex SpeechKit v3 asynchronous recognition.
- `GET /api/projects/:id/transcription` — polls SpeechKit and returns recognized text plus word timestamps.
- `POST /api/projects/:id/analysis` — compares chapter text with SpeechKit word timestamps and returns missing-dialogue candidates plus a separate manual-review list.
- `GET /api/projects/:id/analysis` — retrieves the saved comparison.
- `POST /api/projects/:id/tts` — generates one Fish Audio clip and stores it in Object Storage. Clip records retain speaker, insertion timestamp, chapter order, and delivery direction.
- `GET /api/projects/:id/files/:kind` and `GET /api/projects/:id/generated/:clipId` — issue short-lived download redirects.
- `GET /api/projects/:id/download/narration` and `GET /api/projects/:id/download/generated/:clipId` — stream authenticated audio from Object Storage through the Worker for browser-side assembly.

The page supports uploading the narration and chapter, running SpeechKit, reviewing candidate missing lines, selecting a known voice ID or entering a custom ID, and generating each selected line separately. Ambiguous review items can also be manually assigned a speaker, voice, and insertion time before generation. The page can display the generated-clip timeline and play each stored clip. It also has a browser-side, chunked MP3 assembly flow powered by FFmpeg.wasm: it downloads the source and generated clips through authenticated Worker routes, inserts each clip at its selected source timestamp with one second of silence before and after, re-encodes 60-second chunks, and offers the resulting MP3 for download. Assembly currently requires the source narration to be MP3; it runs on the user device and the page must remain open.

## Accuracy boundaries

- Chapter-to-transcript matching currently uses deterministic token alignment, not an LLM or ChatGPT scene-understanding call.
- Speaker labels are heuristic hints from nearby narration. Ambiguous speakers are sent to the manual-review list; verify every line and voice before generating audio.
- The system does not yet have a validated end-to-end accuracy result on the supplied 58-minute recording.
- Generated clips retain proposed insertion timestamps. The timeline endpoint returns a deterministic, reviewable edit decision list (EDL) with clip links and warnings. The browser assembler is implemented but has not yet been validated on the supplied 58-minute recording or on iPhone Safari. Re-encoding each chunk may add small encoder-delay/padding differences at chunk boundaries; listen to the result before treating it as final.

## Deployment and integration blockers

- This branch has not been deployed. Do not enter real API keys until deployment and integration testing are complete.
- Worker secrets `STUDIO_ACCESS_PASSWORD` and `ENCRYPTION_KEY` must be configured in Cloudflare.
- Yandex Object Storage CORS must allow browser `PUT` from the eventual Worker page origin and the required request headers.
- API routes still need integration tests against real Yandex SpeechKit, Yandex Object Storage, and Fish Audio test credentials.
- Browser-side assembly uses a large FFmpeg.wasm download and substantial device memory. iPhone Safari may terminate the tab on long recordings; test with the actual device and source before relying on it. If that proves unstable, a dedicated server-side audio worker will be required.
- A deployed Worker does not automatically give this ChatGPT conversation access to private uploaded files or stored credentials.

Never paste API keys into ChatGPT messages.

## One-click deployment through GitHub Actions

A manual deployment workflow is available at `.github/workflows/deploy-cloudflare.yml`. It can deploy this Worker from the selected branch after the repository Actions secrets below are configured. The workflow deploys the Worker, sets its two runtime secrets, and checks its health endpoint.

Create these repository Actions secrets at https://github.com/kris26082000/audiobook-dialogue-bot/settings/secrets/actions:

- `CLOUDFLARE_API_TOKEN` — Cloudflare API token with permission to edit Workers Scripts and read the account.
- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare account ID.
- `STUDIO_ACCESS_PASSWORD` — a new, strong private password for opening the studio page.
- `ENCRYPTION_KEY` — base64 encoding of exactly 32 random bytes. Generate it in a trusted local environment; do not send it in chat or commit it to Git.

The KV namespace binding is already declared in `cloudflare/wrangler.jsonc`; it must exist in the same Cloudflare account as the token. The workflow runs automatically on each push to `cloudflare-gateway`; it can also be started manually from the Actions tab. If the first run fails because secrets have not yet been added, save all four secrets and use **Re-run jobs** on that failed run. The deployed Worker URL appears in the deployment log. Do not enter Yandex or Fish Audio API keys into the page until deployment succeeds and the bucket CORS policy has been configured.

This workflow only deploys the service. It does not validate real SpeechKit/Fish Audio requests or prove that long MP3 assembly works on iPhone Safari. Those still require live integration tests.
