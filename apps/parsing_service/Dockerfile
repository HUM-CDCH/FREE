# Build context is the repository root: Pi Article runs `packages/pi-extraction`
# under Node 24 with `rg`, while Codex and Claude Code still ship standalone executables.
FROM node:24-bookworm-slim AS codex
RUN npm install --prefix /opt/codex --ignore-scripts @openai/codex@0.163.0
RUN node --input-type=module -e '\
    import { createRequire } from "node:module"; \
    import { dirname, join } from "node:path"; \
    import { copyFileSync, chmodSync } from "node:fs"; \
    const require = createRequire("/opt/codex/package.json"); \
    const launcher = require.resolve("@openai/codex/bin/codex.js"); \
    const native = createRequire(launcher).resolve(`@openai/codex-linux-${process.arch}/package.json`); \
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64"; \
    copyFileSync(join(dirname(native), "vendor", `${arch}-unknown-linux-musl`, "bin/codex"), "/codex"); \
    chmodSync("/codex", 0o755)'

# Claude Code's standalone executable for the glibc runtime below, the version Studio pins.
FROM node:24-bookworm-slim AS claude
RUN npm install --prefix /opt/claude --ignore-scripts @anthropic-ai/claude-code@2.1.263
RUN node --input-type=module -e '\
    import { createRequire } from "node:module"; \
    import { dirname, join } from "node:path"; \
    import { copyFileSync, chmodSync } from "node:fs"; \
    const require = createRequire("/opt/claude/package.json"); \
    const launcher = require.resolve("@anthropic-ai/claude-code/package.json"); \
    const native = createRequire(launcher).resolve(`@anthropic-ai/claude-code-linux-${process.arch}/package.json`); \
    copyFileSync(join(dirname(native), "claude"), "/claude"); \
    chmodSync("/claude", 0o755)'

# Lockfile-pinned production deployment of `packages/pi-extraction` without `.pnpm` symlinks.
FROM node:24-bookworm-slim AS pi
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@12.8.1 --activate
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/db/package.json packages/db/
COPY packages/studio-configuration/package.json packages/studio-configuration/
COPY packages/extraction/package.json packages/extraction/
COPY packages/extraction-result-export/package.json packages/extraction-result-export/
COPY packages/pi-extraction/package.json packages/pi-extraction/
COPY apps/studio/package.json apps/studio/
COPY apps/parsing_service/package.json apps/parsing_service/
RUN --mount=type=cache,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store --global \
    && pnpm install --frozen-lockfile --ignore-scripts --filter pi-extraction...
COPY packages/pi-extraction/ packages/pi-extraction/
RUN pnpm deploy --filter pi-extraction --prod --legacy /opt/pi-extraction

FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim

WORKDIR /app

# Tesseract and its four language models read where words print on a scan, for value marks alone (ADR 0031,
# `kie/extract/scan_mark.py`); `tesseract-ocr` brings English. `ripgrep` (`rg`) backs Pi Article's offline `grep` tool.
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 libglib2.0-0 libgomp1 \
        ripgrep \
        tesseract-ocr tesseract-ocr-dan tesseract-ocr-deu tesseract-ocr-fra \
    && rm -rf /var/lib/apt/lists/*

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PROJECT_ENVIRONMENT=/app/.venv

COPY apps/parsing_service/pyproject.toml apps/parsing_service/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project

COPY apps/parsing_service/src/ ./src/
COPY apps/parsing_service/README.md ./
# A source-only rebuild can use the cached build backend even when the package index is unavailable.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --offline --frozen --no-dev || uv sync --frozen --no-dev

COPY --from=codex /codex /usr/local/bin/codex
COPY --from=claude /claude /usr/local/bin/claude
COPY --from=pi /usr/local/bin/node /usr/local/bin/node
COPY --from=pi /opt/pi-extraction /app/packages/pi-extraction

ENV PATH="/app/.venv/bin:$PATH" \
    KEI_RUNS="/app/runs" \
    HOME="/models" \
    PI_OFFLINE="1"

EXPOSE 8001
CMD ["uvicorn", "kei_exp.api:app", "--host", "0.0.0.0", "--port", "8001"]
