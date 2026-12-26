from __future__ import annotations

import json
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import ttc

MAX_BYTES = 500_000
MODEL_SIZE = os.environ.get("TTC_RU_MODEL", "sm")
CLASSIFIER = ttc.load("ru", model_size=MODEL_SIZE)
if CLASSIFIER is None:
    raise RuntimeError("The Russian TTC classifier is unavailable.")


def delivery_direction(context: str) -> str:
    value = context.lower().replace("ё", "е")
    if re.search(r"прошептал|прошептала|шепотом|шепча|тихо произнес", value):
        return "Тихо, шёпотом, сдержанно."
    if re.search(r"рявкнул|рявкнула|крикнул|крикнула|выкрикнул|воскликнул|громко|вслух", value):
        return "Громко и резко, с выраженной эмоцией."
    if re.search(r"язвительно|насмешливо|с иронией|саркастически|усмехнул|хмыкнул", value):
        return "С лёгкой насмешкой и иронией, не переигрывая."
    if re.search(r"яростно|гневно|раздраженно|сквозь зубы|огрызнул|зло бросил", value):
        return "С явным раздражением или гневом, напряжённо и резко."
    if re.search(r"испуганно|со страхом|с тревогой|дрожал|дрожа|робко", value):
        return "Тревожно и осторожно, с заметным напряжением."
    if re.search(r"печально|грустно|с горечью|сквозь слезы|плакал|плакала", value):
        return "Сдержанно и печально, с мягкой интонацией."
    if re.search(r"ласково|нежно|мягко|с теплотой|любовно", value):
        return "Мягко и тепло, с бережной интонацией."
    if re.search(r"спокойно|ровно|сдержанно", value):
        return "Спокойно и ровно, без лишней театральности."
    return "Естественно и разговорно, без излишней театральности."


def sanitize_with_offset_map(text: str) -> tuple[str, list[int]]:
    """Collapse horizontal whitespace while preserving line breaks and source offsets."""
    output: list[str] = []
    offsets: list[int] = []
    index = 0
    at_line_start = True
    previous_space = False

    while index < len(text):
        char = text[index]
        if char == "\r" and index + 1 < len(text) and text[index + 1] == "\n":
            index += 1
            continue
        if char == "\r":
            char = "\n"
        if char == "\n":
            while output and output[-1] == " ":
                output.pop()
                offsets.pop()
            output.append("\n")
            offsets.append(index)
            at_line_start = True
            previous_space = False
            index += 1
            while index < len(text) and text[index].isspace() and text[index] not in ("\n", "\r"):
                index += 1
            continue
        if char.isspace():
            if not at_line_start and not previous_space:
                output.append(" ")
                offsets.append(index)
                previous_space = True
            index += 1
            continue
        output.append(char)
        offsets.append(index)
        at_line_start = False
        previous_space = False
        index += 1

    return "".join(output), offsets


def extract(text: str) -> dict[str, Any]:
    sanitized, offset_map = sanitize_with_offset_map(text)
    dialogue = CLASSIFIER.extract_dialogue(sanitized)
    play = CLASSIFIER.connect_play(dialogue)
    replicas: list[dict[str, Any]] = []

    for replica in dialogue.replicas:
        clean_start = int(replica.start_char)
        clean_end = int(replica.end_char)
        if clean_start >= len(offset_map) or clean_end <= clean_start:
            continue
        start = offset_map[clean_start]
        end = offset_map[clean_end - 1] + 1
        raw = text[start:end]
        left_trim = len(raw) - len(raw.lstrip())
        right_trim = len(raw.rstrip())
        start += left_trim
        end = start + max(0, right_trim - left_trim)
        spoken = text[start:end].strip()
        if not spoken:
            continue

        actor = play[replica]
        speaker = str(actor).strip() if actor else None
        speaker_canonical = " ".join(token.lemma_.strip().lower() for token in actor if token.pos_ == "PROPN" and token.lemma_.strip()) if actor else None
        has_named_actor = bool(actor) and any(
            token.pos_ == "PROPN" or token.ent_type_ == "PER" for token in actor
        )
        explicit_attribution = any(
            bool(getattr(replica._, flag, False))
            for flag in (
                "is_before_author_ending",
                "is_after_author_starting",
                "is_before_author_insertion",
            )
        )
        if speaker and explicit_attribution and has_named_actor:
            confidence = 0.96
            source = "ttc-explicit-attribution"
        elif speaker:
            confidence = 0.74
            source = "ttc-context-suggestion-needs-review"
        else:
            confidence = 0.0
            source = "ttc-unresolved"

        context = text[max(0, start - 180):min(len(text), end + 180)]
        replicas.append({
            "text": spoken,
            "start": start,
            "end": end,
            "startUtf16": len(text[:start].encode("utf-16-le")) // 2,
            "endUtf16": len(text[:end].encode("utf-16-le")) // 2,
            "speaker": speaker,
            "speakerCanonical": speaker_canonical or speaker,
            "speakerConfidence": confidence,
            "speakerSource": source,
            "deliveryDirection": delivery_direction(context),
        })

    return {
        "engine": "ttc",
        "engineVersion": getattr(ttc, "__version__", "unknown"),
        "model": MODEL_SIZE,
        "sourceChars": len(text),
        "sanitizedChars": len(sanitized),
        "replicas": replicas,
    }


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/health":
            self._send(200, {
                "ok": True,
                "engine": "ttc",
                "version": getattr(ttc, "__version__", "unknown"),
                "model": MODEL_SIZE,
            })
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        if self.path != "/extract":
            self._send(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_BYTES:
                self._send(413, {"error": "text must be between 1 byte and 500 KB"})
                return
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            text = str(payload.get("text", ""))
            if not text.strip():
                self._send(400, {"error": "text is empty"})
                return
            if len(text.encode("utf-8")) > MAX_BYTES:
                self._send(413, {"error": "text exceeds 500 KB"})
                return
            self._send(200, extract(text))
        except UnicodeDecodeError:
            self._send(400, {"error": "text must be UTF-8"})
        except Exception as error:
            self._send(500, {"error": str(error)[:500]})

    def log_message(self, fmt: str, *args: Any) -> None:
        print("TTC:", fmt % args, flush=True)


if __name__ == "__main__":
    port = int(os.environ.get("TTC_ENGINE_PORT", "8765"))
    print(f"TTC Russian engine ready on 127.0.0.1:{port} ({MODEL_SIZE})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
