FROM node:22.24.0-trixie-slim

ENV PYTHONUNBUFFERED=1 \
    TTC_RU_MODEL=sm \
    DIALOGUE_ENGINE_URL=http://127.0.0.1:8765

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv python3-pip git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY dialogue_engine/requirements.txt ./dialogue_engine/requirements.txt
RUN python3 -m venv /opt/ttc-venv \
    && /opt/ttc-venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/ttc-venv/bin/pip install --no-cache-dir -r dialogue_engine/requirements.txt

ENV PATH="/opt/ttc-venv/bin:$PATH"

COPY . .

# Fail the image build if Node tests, the Russian model, or the upstream extractor fail.
RUN npm test
RUN node -e "require(\'./src/api/telegram\')"
RUN python dialogue_engine/smoke_test.py

EXPOSE 3000
CMD ["node", "server.js"]
