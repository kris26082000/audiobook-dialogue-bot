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
RUN uv pip install --system "git+https://github.com/F1uctus/ttc.git@4cb71a855f7439815e4eff217c0231dc8381255c"

COPY . .

# Exercise the Python model through the same Node bridge used by Telegram.
RUN node -e 'const {extractWithTtc}=require("./src/ttc-bridge"); extractWithTtc("— Привет! — сказала Гермиона.\n— Здравствуй! — ответил Драко.").then(result => { if (result.replicas.length < 2) throw new Error("TTC smoke test expected two dialogue replicas, got " + result.replicas.length); console.log("TTC smoke test passed:", result.replicas.length); }).catch(error => { console.error(error); process.exit(1); })'

CMD ["node", "server.js"]
