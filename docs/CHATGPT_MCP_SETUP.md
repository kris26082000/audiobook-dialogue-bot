# ChatGPT MCP integration

This integration is served by the existing Railway Node.js service. It does not create a second backend.

## Requirements

- ChatGPT Business or Enterprise/Edu with permission to add a custom MCP server. Setup is available in ChatGPT web.
- A working Railway production deployment with the existing Yandex SpeechKit, Yandex Object Storage and Fish Audio variables.
- A separate high-entropy `MCP_API_TOKEN` Railway variable. Do not reuse the Telegram webhook secret or Fish Audio API key.
- ChatGPT must be able to pass attached files to MCP tools using OpenAI file parameters.

## Railway configuration

Set `MCP_API_TOKEN` as a secret environment variable on the existing production service. The endpoint remains disabled until this variable is present. Do not deploy this branch until the Railway service can complete a successful deployment.

## ChatGPT connection

- MCP endpoint: `https://audiobook-dialogue-bot-production.up.railway.app/mcp`
- Authentication: HTTP Bearer token using the value of `MCP_API_TOKEN`.
- Connect from ChatGPT web using Plugins → Add custom MCP server. Review the tool list and permissions before enabling it.

## Intended workflow

1. Attach the original narrator audio and the full chapter TXT file in the same ChatGPT conversation. Supply the character-to-Fish-Audio-reference-ID table in the conversation.
2. ChatGPT calls `submit_audiobook_materials`. The backend stores both files and starts Yandex SpeechKit.
3. ChatGPT polls `check_transcription` until the transcript and word-level timestamps are ready.
4. ChatGPT calls `align_chapter`, reviews candidate and uncertain dialogue, and presents the list to the user.
5. After the user's approval, ChatGPT calls `accept_review_dialogue` for explicitly approved uncertain fragments (only if needed), then `confirm_dialogue` with a decision for every generation candidate.
6. ChatGPT calls `generate_dialogue` in batches until all selected fragments are synthesized by Fish Audio.
7. ChatGPT calls `assemble_chapter` and then `get_assembled_audio` to receive a private MP3 link that expires after 30 minutes.

## Limits and safety

- Audio upload limit: 250 MB. Chapter text limit: 500 KB.
- The backend stores files in the existing Yandex Object Storage bucket.
- Fish Audio, Yandex and Telegram credentials remain server-side.
- MCP sessions are stateless; the authenticated token determines the private job namespace.
- Dialogue candidates are not synthesized until ChatGPT records the user's explicit confirmation.
- The final audio is exposed through a short-lived signed download link. Automatic attachment of large MP3 files to the conversation must be verified in ChatGPT before promising it; the MCP tool also returns a standard resource link.
- The Telegram workflow remains separate and unchanged for ordinary numeric Telegram chat IDs.
