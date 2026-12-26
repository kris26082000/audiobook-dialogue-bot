# Text-only dialogue workflow

## Input

- Send a chapter as a UTF-8 `.txt` document (up to 500 KB). The bot starts analysis automatically.
- A plain Telegram text message is also accepted when it is at least 80 characters or contains dialogue punctuation.
- Telegram text messages are limited in length; use `.txt` for full chapters.
- `/dialogue` re-runs analysis for the last saved chapter.

## Extraction and review

The primary Russian literary-dialogue extractor is [TTC](https://github.com/F1uctus/ttc), pinned to revision `4cb71a855f7439815e4eff217c0231dc8381255c`. It runs locally in a private loopback-only Python sidecar; text extraction makes no Yandex, Fish Audio, or OpenAI API calls.

Input whitespace is normalized before parsing while character offsets are mapped back to the original chapter. A second, independent JavaScript parser audits the result. Possible lines found only by the fallback parser are shown in a separate review queue and are not synthesized automatically.

TTC's own evaluation reports about 99% precision/recall for replica extraction and about 70% end-to-end actor attribution on held-out texts. Therefore only named speakers with explicit author attribution are auto-confirmed. Context-only actor guesses remain suggestions for manual review.

## Commands

- `/pendingvoices` — list only lines that still need a voice.
- `/voices` — list the user's Fish Audio voice catalog; numeric indexes can be used instead of copying IDs.
- `/setvoice 14 | Неизвестная девушка | 3` — assign catalog voice 3 to line 14 only. A Fish Audio ID can be used instead of 3. `/setlinevoice` is an alias.
- `/generate` — explicitly generate missing dialogue clips in batches. This calls Fish Audio and may incur provider charges.
- `/listen` — send the generated clips separately.
- `/redo 14 | Тише и сдержаннее` — regenerate only line 14. This is also a provider call.
- `/approve 14` or `/approveall` — approve clips after listening.
- `/adddialogue 2 | Гермиона | Я не верю.` — promote fallback review fragment 2 into the dialogue list, preserving source order.
- `/reviewdone` — confirm that remaining fallback fragments were checked and are not missing dialogue.
- `/assemble` — merge only generated and approved clips into one MP3.

Per-line voice overrides do not change the character's default voice or any other line. A regenerated clip loses its approval and must be listened to and approved again.

## Runtime requirements

- Yandex Object Storage credentials are needed to persist chapter text and generated MP3 files.
- Fish Audio credentials are needed only for voice catalog access and explicit generation/regeneration.
- No paid generation is run by CI, health checks, or the TTC extractor.
- The TTC component is GPL-3.0-or-later; review its license before redistributing a bundled build.
