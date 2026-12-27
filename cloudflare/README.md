# Cloudflare API credential gateway

Minimal Cloudflare Worker for securely receiving the user's Yandex SpeechKit and Fish Audio credentials. It intentionally does not claim to provide ChatGPT with access to private data or automatically assemble an audiobook.

## Provision
1. Create a Cloudflare Workers KV namespace and replace the placeholder namespace ID in `wrangler.toml`.
2. From this directory run `npx wrangler secret put STUDIO_ACCESS_PASSWORD` and set a strong private page password.
3. Generate a 32-byte encryption key locally (base64) and set it with `npx wrangler secret put ENCRYPTION_KEY`.
4. Run `npx wrangler deploy`.

The Worker encrypts submitted API credentials with AES-256-GCM before storing them in KV. The encryption key remains a Worker secret. Credentials are never returned by an API endpoint.

## Current scope
- Mobile-friendly credential entry page.
- Protected credential submission.
- Encryption at rest and opaque connection ID.
- Health endpoint.

## Not implemented yet
- Credential retrieval/use by an authenticated processing workflow.
- Audio upload/storage, SpeechKit transcription, Fish Audio generation, timestamped dialogue assembly.
- A supported authenticated ChatGPT connector. A Worker URL and saved credentials alone do not grant this chat access.

Do not deploy with placeholder KV ID or missing secrets. Do not send API keys through chat.
