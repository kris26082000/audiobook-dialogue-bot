# Cloudflare audiobook gateway

This Worker is an early deployment scaffold, not yet a working audiobook-processing service.

## Required Cloudflare resources

- Worker named `audiobook-gateway`.
- Workers KV namespace bound as `CREDENTIALS` using the namespace ID already provided by the user.
- Worker secrets:
  - `STUDIO_ACCESS_PASSWORD`: private password used to protect the credential-entry page.
  - `ENCRYPTION_KEY`: base64 encoding of exactly 32 cryptographically random bytes.

## Credentials collected by the page

The page accepts and encrypts:
- Yandex SpeechKit API key and folder ID.
- Fish Audio API key.
- Yandex Object Storage bucket, access key ID, secret access key, region, and HTTPS endpoint.

Storage credentials are required because the narration file is too large to safely pass through a Worker request. The planned upload flow uses short-lived S3-compatible presigned URLs so the browser can upload directly to Yandex Object Storage.

## Implemented

- Mobile-friendly credential form.
- Password-protected credential submission.
- AES-256-GCM encryption before writing the credential bundle to Workers KV.
- Health endpoint.

## Not implemented

- Decryption and use of the stored credentials by the processing routes.
- Project creation, upload URL creation, upload verification, and file manifests.
- Yandex SpeechKit v3 recognition and timestamp extraction.
- Fish Audio TTS clip generation.
- Dialogue timeline review and final MP3 assembly.
- A supported authenticated ChatGPT connector. A Worker URL and saved credentials alone do not grant this chat access to private files or API keys.

Do not deploy yet. The page is only the secure credential intake stage; it is not the finished platform. No API credentials should be sent in ChatGPT messages.
