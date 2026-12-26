from __future__ import annotations

import ttc


def main() -> None:
    classifier = ttc.load("ru", model_size="sm")
    assert classifier is not None

    text = "— Что есть счастье? — вдруг громко спрашивает Гриша."
    dialogue = classifier.extract_dialogue(text)
    replicas = [str(replica).strip() for replica in dialogue.replicas]
    assert replicas == ["Что есть счастье?"], replicas
    play = classifier.connect_play(dialogue)
    actor = play[next(iter(dialogue.replicas))]
    assert actor is not None and "Гриш" in str(actor), str(actor)

    quoted = "«Далече ли до крепости?» – спросил я у своего ямщика"
    quoted_dialogue = classifier.extract_dialogue(quoted)
    quoted_replicas = [str(replica).strip() for replica in quoted_dialogue.replicas]
    assert quoted_replicas == ["Далече ли до крепости?"], quoted_replicas

    print("TTC smoke test passed: dash dialogue, quote dialogue, named attribution.")


if __name__ == "__main__":
    main()
