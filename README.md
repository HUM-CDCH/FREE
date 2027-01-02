# FREE

FREE turns source documents (PDFs of articles, catalogues, reports) into
structured data for humanities research. You describe the fields you want as a
schema, FREE extracts them, and you can check the values against the PDF.
If the reader cannot verify a precise location, the value remains ungrounded.

It has two parts, run together with Docker Compose:

- **Studio**: the web app (React + TypeScript) where you upload documents,
  build schemas, run extractions, review the results and export them.
- **Parsing Service**: a Python service that indexes PDFs and runs
  extraction with image-capable models. Its code calls it *kei* (package `kei_exp`,
  `KEI_*` settings).

An optional local desktop application (**FREE Desktop**, under
[apps/desktop](apps/desktop/README.md)) runs on a single researcher's computer
with Tauri 2 and SQLite without Docker, PostgreSQL or DBOS.

## Requirements

| | Version | Notes |
|---|---|---|
| Docker + Compose | Compose ≥ 2.40 | Checked by the launcher |
| Node.js | 24 | |
| pnpm | 12.8.1 | `corepack enable` picks it up from `package.json` |
| Python | 3.13 | Installed through [uv](https://docs.astral.sh/uv/) |
| uv | recent | `pnpm install` runs `uv sync` for the Parsing Service |
| mkcert | any | Run `mkcert -install` once; local HTTPS uses it |
| NVIDIA GPU | optional | For locally hosted vLLM models. Docker needs GPU access (NVIDIA Container Toolkit on Linux). The default models need about 60 GB of GPU memory. PDF indexing and RapidOCR run on CPU. |

Linux is the main target. macOS and Windows work through Docker Desktop. Plan
for roughly 70 GB of disk with the default models: about 40 GB of model weights,
6 GB for the Python environment and 20 GB of Docker images.

## Install

```bash
git clone https://github.com/HUM-CDCH/FREE.git free && cd free
corepack enable
mkcert -install
pnpm install
```

For Node-only development, use `FREE_SKIP_PYTHON=1 pnpm install --frozen-lockfile`
to avoid installing the Python/ML environment in that checkout. Documentation
changes need no dependency installation. Before creating additional checkouts,
follow the [worktree lifecycle](CONTRIBUTING.md#worktree-lifecycle) so environments
and completed worktrees do not accumulate.

## Run

```bash
pnpm dev
```

Open <https://localhost:8443/free> and sign in. In development the sign-in is a
local mock identity provider, so you don't need an account or a `.env` file.
The first start builds the images and downloads models, which can take a while.
Stop it with Ctrl+C.

If Docker can see an NVIDIA GPU, the launcher also runs the vLLM model servers,
and Studio starts only once they are healthy. With the default models they need
about 60 GB of GPU memory before allowing for additional image processing.
On a smaller GPU choose smaller models (see [Models](#models)) or set
`FREE_GPU=off`. Set `FREE_GPU=required` to stop with an error when no GPU is
available. Ordinary PDF imports, including scans, work locally on CPU.
Extraction needs a model that accepts page images. You can also use your
Codex or Claude Code login.

`pnpm dev` reads settings from your shell, not from `.env` (only `DATABASE_URL`,
and the `FREE_ENTRA_*` values of `pnpm dev -- --entra`, come from `.env`), so
prefix or export them: `FREE_GPU=off pnpm dev`. `pnpm production` reads `.env`.
To deploy for production (Microsoft Entra sign-in, TLS, backups), see
[docs/operations/deployment.md](docs/operations/deployment.md).

## Models

**Ordinary PDF imports** use PDFium and local RapidOCR PP-OCRv6 small
when the text layer cannot supply verified words. The service image
includes the CPU models. Advanced transcription can use a separate OCR
server, with Surya as its default. To serve
[Granite Docling v2 2B](docs/operations/deployment.md#granite-docling-v2-ocr)
on an NVIDIA GPU for that path, run the following from the repository root.

```bash
FREE_GPU=required KEI_OCR_MODEL=granite_docling_v2_2b pnpm dev
```

One remote OCR model is served at a time. Changing it leaves existing
document revisions in place.

**Article and Catalog share one PDF reader.** The model reads up to four
pages at a time. FREE locates the printed words on the PDF. New single and
batch runs use this reader automatically. Earlier extractions keep their
original methods for replay. See [ADR 0050](docs/adr/0050-vision-first-extraction-and-box-evidence.md).

By default the Parsing Service uses vLLM and its `/tokenize` endpoint.
The GPU overlay starts three servers. Set the following in the shell
for `pnpm dev`, or in `.env` for production.

```bash
KEI_EXTRACT_MODEL=Qwen/Qwen3.8-27B-FP8       # multimodal model for both roles
KEI_NUEXTRACT_MODEL=numind/NuExtract3-FP8    # historical text fields and template support
HF_TOKEN=<your-hugging-face-token>           # only for gated models
```

On a machine without a GPU, point the Parsing Service at a vLLM server you
already run elsewhere, and name the model it serves. Use an address the
containers can reach (not `localhost`):

```bash
KEI_EXTRACT_URL=http://<vllm-host>:8000/v1/chat/completions
KEI_EXTRACT_MODEL=<served-model-name>
```

The GPU overlay already pins a multi-platform vLLM image including Linux ARM64.
Use `VLLM_IMAGE` only to select another tested `repository@sha256:…` reference; validate
any per-service image override in its deployment overlay separately.

**Extraction can use Codex without a local GPU model.** Choose a model with image input and low reasoning effort.

```bash
KEI_EXTRACT_PROVIDER=codex-cli KEI_CODEX_MODEL=<available-model> FREE_GPU=off pnpm dev
```

Log in through Studio as described below; the worker shares that deployment login. Both extraction roles use the
selected model through isolated, tool-free Codex turns, keeping the existing durable extraction and review path.
FREE reserves a conservative UTF-8 budget and an allowance for page images,
then checks reported usage before accepting a reply.
See the [Parsing Service policy](apps/parsing_service/README.md#codex-extraction).

**Claude Code** works with a deployment login too. Create a token with `claude setup-token` and specify the full ID of an image-capable model.

```bash
KEI_EXTRACT_PROVIDER=claude-code KEI_CLAUDE_MODEL=<model-id> CLAUDE_CODE_OAUTH_TOKEN=<token> FREE_GPU=off pnpm dev
```

Each call is an isolated `claude -p` turn with only the structured output tool
([ADR 0025](docs/adr/0025-deployment-owned-claude-code-extraction.md)). It runs on the token's account and rate
limits: a batch of documents makes many calls.

**Schema help and chat run on any connection you add in Studio.** Open
**Configure models** → **Connections**. Each researcher adds their own. API keys
are kept in the browser; Studio holds them in memory only and never stores them.

- **Ollama**: install [Ollama](https://ollama.com), pull a model (for example
  `ollama pull qwen3.8`), then add an Ollama connection. Studio runs in a
  container, so use `http://host.docker.internal:11434` as the base URL, not
  `localhost`. On Linux, also make Ollama listen beyond loopback
  (`OLLAMA_HOST=0.0.0.0`, then restart it).
- **vLLM**: add a vLLM connection with the server's `/v1` base URL.
- **OpenAI, Anthropic, Google** or any OpenAI-compatible API: add a connection
  and paste your key.

**Codex CLI and Claude Code** can serve as shared connections for every
researcher. They run on the server's own login and billing, so the operator
turns them on. The development stack enables both. In production, set
`FREE_DEPLOYMENT_CLI_PROVIDERS=codex-cli,claude-code` in `.env`.

```bash
# Codex: log in once inside the running Studio container
studio=$(docker ps -qf label=com.docker.compose.service=studio)   # with one FREE stack running
docker exec -it "$studio" pnpm --filter studio exec codex login --device-auth
docker exec "$studio" pnpm --filter studio exec codex login status

# Claude Code: create a long-lived token (needs a Claude subscription)
pnpm --filter studio exec claude setup-token     # prints CLAUDE_CODE_OAUTH_TOKEN=...
CLAUDE_CODE_OAUTH_TOKEN=<token> pnpm dev          # production: put it in .env
```

The Codex login lives in a Docker volume, so it survives image rebuilds. Claude
Code reads its token from the environment at every start. Both support schema help and chat. Either can also serve extraction when the deployment selects
`KEI_EXTRACT_PROVIDER=codex-cli` or `KEI_EXTRACT_PROVIDER=claude-code`.

## Use

1. **Configure models**: add connections, then on the **Models** tab choose the
   assistant model and the extraction models, and click **Apply**.
2. **Create a project** and upload PDFs (up to 100 MiB each). FREE parses them
   in the background.
3. **Open a document and follow the project chat** beside it: it always shows
   the next step. It suggests a template of the fields to extract (refine it in
   the chat, or edit it by hand from the chat's *Template* line) and asks for
   *Article* (one record per
   document) or *Catalog* (many records per document).
4. **Pilot, approve, extract**: the chat runs a pilot on documents you tick,
   leads you through reviewing them, asks you to approve the template, then
   extracts the rest. Pause, resume, stop or retry a run from the chat too.
5. **Review**: each value shows its evidence in the source, or is flagged as
   ungrounded. Approve, reject or correct values, then finalize.
6. **Export**: once every document is extracted and reviewed, the chat offers
   the results to export: tick the documents, then choose CSV or an Excel
   workbook. A batch's results also export from the project's *Runs & exports*.

## Develop and test

```bash
pnpm test        # fast unit tests (TypeScript and Python)
pnpm typecheck
pnpm lint
pnpm test:e2e    # Playwright, browser flows
pnpm test:all    # every tier except live-model and system tests
```

[docs/operations/local-development.md](docs/operations/local-development.md)
covers local setup and describes every test tier under
[Verification](docs/operations/local-development.md#verification). The
[product contract](docs/product-contract.md) sets the rules for
authentication, storage and deployment.

The repository also works with coding agents. [AGENTS.md](AGENTS.md) is the
entry point for Codex, Claude Code and other agents (`CLAUDE.md` points to it).

## Documentation

- [CONTEXT.md](CONTEXT.md): domain language
- [docs/product-contract.md](docs/product-contract.md): product and safety contract
- [docs/architecture/](docs/architecture/): architecture model (LikeC4) and code map
- [docs/adr/](docs/adr/): architecture decisions
- [docs/design/unified-durable-execution.md](docs/design/unified-durable-execution.md): durable execution design
- [docs/operations/](docs/operations/): local development, deployment, Entra sign-in
- [apps/studio/README.md](apps/studio/README.md): Studio
- [apps/parsing_service/README.md](apps/parsing_service/README.md): Parsing Service
- [CONTRIBUTING.md](CONTRIBUTING.md): how to contribute

## License

FREE is licensed under the [Creative Commons Attribution 4.0 International License (CC BY 4.0)](LICENSE).
