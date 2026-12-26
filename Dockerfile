FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim

ENV PYTHONUNBUFFERED=1 \
    TTC_RU_MODEL=sm \
    NODE_ENV=production

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git ffmpeg gnupg \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get update \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

# TTC is GPL-3.0-or-later and includes the Russian spaCy model dependency.
RUN uv pip install --system "git+https://github.com/F1uctus/ttc.git"

COPY . .

# Exercise the real Russian model during image build, not only the package import.
RUN python3 -c 'import json; print(json.dumps({"text":"— Привет! — сказала Гермиона.\\n— Здравствуй! — ответил Драко."}, ensure_ascii=False))' \
    | python3 scripts/ttc_extract.py > /tmp/ttc-smoke.json \
    && python3 -c 'import json; data=json.load(open("/tmp/ttc-smoke.json", encoding="utf-8")); assert data.get("engine") == "ttc" and len(data.get("replicas", [])) >= 1, data'

CMD ["node", "server.js"]
