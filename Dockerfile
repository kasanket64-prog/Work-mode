# syntax=docker/dockerfile:1

FROM python:3.12-slim-bookworm AS builder
ARG EXTRAS="video,detection,inference"
ENV PIP_NO_CACHE_DIR=1
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential git \
    && rm -rf /var/lib/apt/lists/*
COPY pyproject.toml README.md ./
COPY src ./src
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --upgrade pip \
    && /opt/venv/bin/pip install --index-url https://download.pytorch.org/whl/cpu \
         'torch==2.13.0+cpu' 'torchvision==0.28.0+cpu' \
    && /opt/venv/bin/pip install ".[${EXTRAS}]" \
    && /opt/venv/bin/pip check

FROM python:3.12-slim-bookworm AS runtime-base
ENV PATH="/opt/venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/cache/hf \
    YOLO_CONFIG_DIR=/cache/yolo \
    FIELDNOTE_PORT=8780
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system fieldnote \
    && useradd --system --gid fieldnote --home-dir /app --shell /usr/sbin/nologin fieldnote \
    && mkdir -p /cache/hf /cache/yolo /data/workspace \
    && chown -R fieldnote:fieldnote /app /cache /data
COPY --chown=fieldnote:fieldnote --from=builder /opt/venv /opt/venv
COPY --chown=fieldnote:fieldnote configs ./configs
COPY --chown=fieldnote:fieldnote examples ./examples
COPY --chown=fieldnote:fieldnote pyproject.toml README.md ./
EXPOSE 8780
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; port = os.environ.get('FIELDNOTE_PORT', '8780'); token = os.environ.get('FIELDNOTE_AUTH_TOKEN', ''); req = urllib.request.Request(f'http://127.0.0.1:{port}/api/system/status', headers={'Authorization': f'Bearer {token}'} if token else {}); urllib.request.urlopen(req, timeout=4).close()"]

FROM runtime-base AS cuda
USER root
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cu126 \
        'torch==2.13.0+cu126' 'torchvision==0.28.0+cu126' \
    && pip check
USER fieldnote
ENTRYPOINT ["sh", "-c", "if [ -n \"${FIELDNOTE_AUTH_TOKEN:-}\" ]; then exec camera-workspace --host 0.0.0.0 --port \"${FIELDNOTE_PORT:-8780}\" --data /data/workspace --warm-worker --strict-uploads --auth-token-env FIELDNOTE_AUTH_TOKEN \"$@\"; else exec camera-workspace --host 127.0.0.1 --port \"${FIELDNOTE_PORT:-8780}\" --data /data/workspace --warm-worker --strict-uploads \"$@\"; fi", "--"]
CMD []

FROM runtime-base AS cpu
USER fieldnote
ENTRYPOINT ["sh", "-c", "if [ -n \"${FIELDNOTE_AUTH_TOKEN:-}\" ]; then exec camera-workspace --host 0.0.0.0 --port \"${FIELDNOTE_PORT:-8780}\" --data /data/workspace --warm-worker --strict-uploads --auth-token-env FIELDNOTE_AUTH_TOKEN \"$@\"; else exec camera-workspace --host 127.0.0.1 --port \"${FIELDNOTE_PORT:-8780}\" --data /data/workspace --warm-worker --strict-uploads \"$@\"; fi", "--"]
CMD []
