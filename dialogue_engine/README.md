# Russian dialogue extraction engine

This service wraps the upstream [Text-To-Conversation (TTC)](https://github.com/F1uctus/ttc) Russian literary-dialogue extractor.

- Upstream revision: `4cb71a855f7439815e4eff217c0231dc8381255c`
- Upstream license: GPL-3.0-or-later (see the upstream repository's LICENSE).
- Runtime: Python 3.12+, spaCy Russian small model.
- Bound to loopback only; it is not exposed as a public service.
- It performs no network calls to Yandex, Fish Audio, or OpenAI.

TTC reports approximately 99% precision/recall for replica extraction in its evaluated corpus, while actor attribution is about 70% end-to-end on held-out texts. We therefore only auto-confirm named speakers when TTC marks an explicit author attribution; context-based actor guesses remain suggestions requiring review.

The project includes only this adapter and a pinned upstream dependency; it does not copy TTC source files.
