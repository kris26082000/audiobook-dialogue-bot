from __future__ import annotations

from server import CLASSIFIER, extract, sanitize_with_offset_map


def main() -> None:
    classifier = CLASSIFIER


    messy = "🙂  Автор:  \r\n   — Привет!   \r\n"
    clean, offsets = sanitize_with_offset_map(messy)
    assert clean == "🙂 Автор:\n— Привет!\n", repr(clean)
    start = clean.index("Привет!")
    original_start = offsets[start]
    assert messy[original_start:original_start + len("Привет!")] == "Привет!"

    text = "— Что есть счастье? — вдруг громко спрашивает Гриша."
    dialogue = classifier.extract_dialogue(text)
    replicas = [str(replica).strip() for replica in dialogue.replicas]
    assert replicas == ["Что есть счастье?"], replicas
    play = classifier.connect_play(dialogue)
    actor = play[next(iter(dialogue.replicas))]
    assert actor is not None and "Гриш" in str(actor), str(actor)

    offset_source = "🙂  Автор:  \r\n   — Что есть счастье? — вдруг громко спрашивает Гриша.\r\n"
    extracted = extract(offset_source)
    assert extracted["replicas"], extracted
    first = extracted["replicas"][0]
    assert first["text"] == "Что есть счастье?", first
    assert offset_source[first["start"]:first["end"]] == first["text"]
    utf16 = offset_source.encode("utf-16-le")
    assert utf16[first["startUtf16"] * 2:first["endUtf16"] * 2].decode("utf-16-le") == first["text"]
    assert first["speaker"] is not None and "Гриш" in first["speaker"], first
    assert first["speakerCanonical"] == "гриша", first
    assert first["speakerConfidence"] >= 0.85, first
    assert "Громко" in first["deliveryDirection"], first

    quoted = "«Далече ли до крепости?» – спросил я у своего ямщика"
    quoted_dialogue = classifier.extract_dialogue(quoted)
    quoted_replicas = [str(replica).strip() for replica in quoted_dialogue.replicas]
    assert quoted_replicas == ["Далече ли до крепости?"], quoted_replicas

    print("TTC smoke test passed: dash dialogue, quote dialogue, named attribution.")


if __name__ == "__main__":
    main()
