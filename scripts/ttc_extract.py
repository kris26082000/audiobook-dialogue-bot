#!/usr/bin/env python3
"""Run the open-source Russian Text-To-Conversation pipeline on one chapter."""
import json
import os
import sys


def main() -> int:
    payload = json.load(sys.stdin)
    text = payload.get("text", "")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("text must be a non-empty string")

    import ttc

    classifier = ttc.load("ru", model_size=os.environ.get("TTC_RU_MODEL", "sm"))
    if classifier is None:
        raise RuntimeError("TTC does not provide a Russian classifier")

    dialogue = classifier.extract_dialogue(text)
    play = classifier.connect_play(dialogue)
    replicas = []
    for replica in dialogue.replicas:
        actor = play[replica] if replica in play else None
        replicas.append({
            "text": replica.text,
            "start": int(replica.start_char),
            "end": int(replica.end_char),
            "speaker": actor.text.strip() if actor is not None and actor.text.strip() else None,
            "speakerLemma": actor.lemma_.strip() if actor is not None and actor.lemma_.strip() else None,
        })

    json.dump(
        {"engine": "ttc", "version": getattr(ttc, "__version__", "unknown"), "replicas": replicas},
        sys.stdout,
        ensure_ascii=False,
    )
    sys.stdout.write("\\n")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001 - send a concise structured process error
        print(f"TTC extraction failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        raise SystemExit(1)
