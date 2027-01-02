# Private HTTPS Docker deployment

Production runs the same Compose container topology as development. One
command starts it:

```bash
node scripts/free.mjs production
```

It validates `.env`, renders the shared nginx application behavior for a host
nginx into `.nginx/free-studio-locations.conf`, and builds the images. Only
after a successful build does it stop Studio, the parsing API/worker and,
where they run, the bundled nginx and the evaluation watcher (60-second grace
period); those two start again only once the migrated Studio is healthy. It
then runs
`docker compose -f compose.yaml -f compose.prod.yaml up --no-build -d --wait`
with the deployment's overlays (`compose.nginx.yaml`, `compose.gpu.yaml`),
returning once the configured health checks pass. Each built image is labelled
by this launcher with the last commit of its build context (`org.opencontainers.image.revision`,
suffixed `-dirty` when tracked files there changed), so an unchanged context is
not recreated, and the launcher reports each service's revision as `current` or
`STALE`. It needs an installed workspace (`pnpm install --frozen-lockfile`,
which also runs `uv sync` for the Parsing Service; see the README's
[requirements](../../README.md#requirements)).

`compose.prod.yaml` adds only the production deltas to `compose.yaml`: restart
policies, required (never defaulted) secrets, real Entra authentication, and
Studio's `127.0.0.1:5173` loopback publish for the host nginx. By default TLS
terminates in the host nginx; hosts without one use the
[bundled nginx container](#bundled-nginx-hosts-without-a-managed-nginx). This
stack never touches the host nginx configuration outside the one include
described below.

## Installed operator wrappers

A managed host may install `free-deploy` and `free-compose` over this same
Compose topology. These are host-provisioned operator tools, not repository
commands; inspect their configuration before using them. The protected
checkout, deployment overlays and secrets remain operator-owned. Do not run
the portable launcher over an installed wrapper's overlays without checking
that it preserves the existing model routes, proxy networks and volumes.

The installed wrapper's `free-deploy check` reports its source commit,
configuration digest, changed service configurations and active work.
`free-deploy release --branch dev` builds and replaces only Studio and the
parsing API/worker, with backups and a drain check. Its app-only
`up --no-deps` deliberately leaves model, database and proxy containers alone;
a changed model configuration in the preflight report is not an applied model
upgrade. Model maintenance is separate, as described below.

An installed wrapper must supply `FREE_REVISION_STUDIO` and
`FREE_REVISION_PARSING` to obtain the launcher's image revision labels;
otherwise Compose labels them `unknown`. Verify actual image labels and
runtime source before recording a release. The wrapper's `source_sha256`
hashes the working-tree delta, not the committed source tree: a clean checkout
correctly has the SHA256 of empty input. Identify source by both the commit
and delta digest, and record the configuration digest separately.

## Prerequisites and hosted settings

Install Docker with Docker Compose v2.40.0 or later; the launcher checks this
because the production network selection uses `gw_priority`. The Parsing
Service is built from `apps/parsing_service` in this checkout; Compose runs its
read API and DBOS worker, and with GPU access the vLLM model servers for OCR
and extraction, beside Studio and the one PostgreSQL server both use.

The launcher probes Docker GPU access (`FREE_GPU=auto`) and adds
`compose.gpu.yaml` when it succeeds; `FREE_GPU=off` and `FREE_GPU=required`
work as in the [README](../../README.md#run). Ordinary PDF imports use
PDFium and a local CPU word index, including on scans. RapidOCR and its
PP-OCRv6 small weights are included in the Parsing Service image. The build
checks the packaged digests with networking disabled. One OCR subprocess
per worker process runs at a time. Allow additional host memory for it.
Leave `FREE_SCAN_MARKS` unset to use RapidOCR for page indexing and for
locating words in historical text blocks. Only `1`, `on`, `true` or `yes` enable it explicitly.
All other values, including `0` and an empty string, disable both.
Missing word positions can leave a value
without a precise highlight. Extraction requires image input. With the GPU
overlay off, choose a reachable multimodal server or a supported CLI provider.

The first build installs the Python environment (about 6 GiB, plus build
caches and image layers). The first GPU start downloads the selected OCR weights (Surya by default),
`KEI_NUEXTRACT_MODEL` (default `numind/NuExtract3-FP8`, about 7 GB) and
`KEI_EXTRACT_MODEL` (default `Qwen/Qwen3.8-27B-FP8`, about 31 GB) into the
shared Hugging Face cache, which persists in a named volume. Allow enough disk
space, network access and startup time for these downloads. Advanced
Docling conversions may also need about 0.8 GB of model weights in the
Hugging Face cache, plus another
0.8 GB for the worker's local copy on the same volume. Later conversions use
that copy offline. Each Docling release used by the worker keeps its own copy,
so budget another 0.8 GB per release for those models, even if the weights are
unchanged. Selecting additional layout models increases both caches.

When rebuilding the Parsing Service after a source change, the package installation
first uses the cached build backend. A cache miss retries with normal index access.

Obtain a PEM certificate (a full chain) and its matching PEM private key from
the institution or VPN that owns the private hostname. FREE does not request a
public ACME certificate, run an internal CA, generate a self-signed
certificate, or expose a plain-HTTP fallback. Before installing a certificate,
inspect the subject alternative names and validity period and confirm that the
certificate and key produce the same public-key digest:

```bash
openssl x509 -in /srv/free-tls/studio.crt -noout -checkend 0 \
  -subject -issuer -dates -ext subjectAltName
openssl x509 -in /srv/free-tls/studio.crt -pubkey -noout \
  | openssl pkey -pubin -outform DER | openssl sha256
openssl pkey -in /srv/free-tls/studio.key -pubout -outform DER \
  | openssl sha256
```

The two SHA-256 outputs must match. Also validate the chain with the
institution's or VPN's trust procedure.

Generate the session secret and four independent database passwords once and
retain them across restarts (run the hexadecimal command once per password):

```bash
openssl rand -base64 32
openssl rand -hex 32
```

Create the ignored root `.env` file with the generated single-line values:

```dotenv
STUDIO_ORIGIN=https://free.example.edu
STUDIO_BASE_PATH=/free
FREE_SESSION_SECRET=<canonical-base64-output>
FREE_POSTGRES_PASSWORD=<hex-output>
FREE_KEI_POSTGRES_PASSWORD=<separately-generated-hex-output>
FREE_STUDIO_POSTGRES_PASSWORD=<separately-generated-hex-output>
FREE_KEI_QUEUE_POSTGRES_PASSWORD=<separately-generated-hex-output>
FREE_ENTRA_TENANT_ID=<microsoft-entra-tenant-uuid>
FREE_ENTRA_CLIENT_ID=<application-client-uuid>
FREE_ENTRA_CLIENT_CERT_PATH=/srv/free-secrets/entra-client.pem
FREE_ENTRA_CLIENT_CERT_THUMBPRINT=<sha256-certificate-thumbprint>
# FREE_DEPLOYMENT_CLI_PROVIDERS=codex-cli,claude-code
# CLAUDE_CODE_OAUTH_TOKEN=<claude-setup-token-output>
```

- `STUDIO_ORIGIN` is the one externally visible, canonical HTTPS origin. Use
  the certificate's DNS name with no trailing slash, path, query, fragment, or
  credentials.
- `STUDIO_BASE_PATH` is the canonical prefixed path, `/free` everywhere by
  convention; development uses the same value, so Entra redirect URIs differ
  from production only by host. The shipped nginx template requires a non-root
  base path. Do not add a trailing slash.
- `FREE_SESSION_SECRET` must be canonical standard Base64 that decodes to at
  least 32 bytes. Keep it secret and stable; replacing it invalidates every
  browser session.
- `FREE_ENTRA_TENANT_ID` and `FREE_ENTRA_CLIENT_ID` identify the single-tenant
  application registration; [register it](entra-authentication.md#register-the-application)
  first, since production signs in only through Microsoft Entra ID. `FREE_ENTRA_CLIENT_CERT_PATH` names the private-key
  PEM mounted read-only into Studio; the thumbprint is the uploaded
  certificate's SHA-256 fingerprint with or without colons.
- `FREE_POSTGRES_PASSWORD` must be the generated hexadecimal value. Compose
  supplies this one value to PostgreSQL and interpolates it into Studio's
  `FREE_ADMIN_DATABASE_URL`, which only Studio's entrypoint uses: it migrates
  and prepares the roles below as `postgres`, then starts Studio without it.
  Restricting it to hexadecimal avoids URI-encoding and Compose-interpolation
  ambiguity. Changing it does not update an existing PostgreSQL volume's
  password, so retain it with that volume. The value stays in the container's
  configuration, where `docker inspect` and `docker exec` show it; only the
  Studio server process and what it spawns run without it.
- `FREE_KEI_POSTGRES_PASSWORD` is the password of the Parsing Service's own
  database role, `kei`, which owns only the `kei_dbos` schema: the service
  parses untrusted PDFs and must not be able to read Studio's tables or rewrite
  Studio's workflow inputs. Studio's entrypoint creates the role and its
  schema from this value at every start, so changing it takes effect at the
  next start. Use a generated hexadecimal value.
- `FREE_STUDIO_POSTGRES_PASSWORD` is the password of `free_studio`, the role
  Studio and the evaluation watcher run as. It reads and writes FREE's data but
  cannot create databases or roles, create schemas in `free`, change the
  migrated schemas or act as another role. It owns only Studio's `dbos` schema.
  Studio's entrypoint creates
  the role from this value at every start, and on the first start after an
  upgrade gives it the `dbos` schema and the workflow history an earlier
  Studio created there as `postgres`. Use a generated hexadecimal value.
- `FREE_KEI_QUEUE_POSTGRES_PASSWORD` is the independent hexadecimal password
  for `free_kei_queue`. Studio uses it through `FREE_KEI_QUEUE_DATABASE_URL`
  to submit, read, cancel and delete workflows in `kei_dbos`. The role cannot
  read or modify application data or Studio's own workflow history. Add this
  password to an existing deployment's `.env` before upgrading. The entrypoint
  grants queue access to the new role and removes the old grants from
  `free_studio` during startup, keeping existing queue history.
- `FREE_DEPLOYMENT_CLI_PROVIDERS` (optional; `codex-cli`, `claude-code`,
  comma-separated) offers the Codex CLI and Claude Code to every researcher as
  read-only deployment connections. They run on this server's own CLI login,
  so every researcher's calls on them use the operator's billing and rate
  limits; leave it unset to offer neither. Log the CLIs in as the
  [README](../../README.md#models) shows; in production Claude Code's
  `CLAUDE_CODE_OAUTH_TOKEN` goes in `.env`.
- New single and batch Extractions pin the [PDF reader](../adr/0050-vision-first-extraction-and-box-evidence.md).
  Roll out the Studio and Parsing Service versions together after the
  vision capture migration. Keep historical providers available until
  their pending Extractions have drained. A model change cannot switch
  a selection between PDF and historical text readers. When upgrading an
  existing text-only instruction server, recreate it with image support
  before admitting PDF calls. An app-only release leaves it unchanged.
  The legacy-retirement migration (`20261116T0040`) **deletes** every Extraction whose requested settings or any
  selection pins the generic or recipe Catalog, a Unified Catalog defaults other than 11, or the retired verification
  switch, together with sampled and pre-durable Extractions and every Batch Extraction with such a pin and its
  members. Their results, corrections and runtime state go with them, and their corrections no longer guide later
  Extractions in the Project. Only the backup brings them back. Before upgrading from a release that predates it,
  restore the backup into a disposable database, count what it would delete, and tell the researchers concerned.
  It also removes retired generic/recipe account preferences, the verification switch, retired Article controls and
  the `extraction.catalogRecipe` column; live unified preferences and Article Extractions stay, and
  `20261123T1500` removes the retired Article controls from their resolved options too, so Resume and Retry run.
  Unified Catalog defaults 12 replaced 11 with a data-only migration that moves the stored Catalog method pins to
  12 and leaves saved results as they are. Each of these migrations refuses to run while an Extraction is queued or
  running. The same releases removed workflow patches without changing `studio@1` or `kei@1`: drain both DBOS
  schemas as [Application versions](#durable-execution-dbos) describes before deploying them.
- `FREE_ADMIN_DATABASE_URL`'s role must own database `free` or hold `CREATE`
  on it, and be able to create roles; Compose uses `postgres`. The entrypoint
  refuses to prepare `free_studio`, `kei` or `free_kei_queue` when that role is
  a superuser or is the administrator role itself.
  `free_studio` and `kei` may own only their respective DBOS schemas and the
  objects in them; `free_kei_queue` must own no objects. An owner keeps its
  object's DDL whatever is revoked. At every start, the entrypoint revokes
  grants outside each role's own schema, preserving `CONNECT` and `TEMPORARY`
  on the database, then grants the privileges each role needs. Studio refuses to start and names the objects if
  a role still holds a grant another role made, can
  create schemas in `free` or objects in `free` outside its own schema
  (`PUBLIC` included), or reaches FREE's tables or `extraction_runtime`
  routines through `PUBLIC`. Neither the revocation nor the refusal looks at
  privileges on other databases of the same server, including `PUBLIC`'s
  default `CONNECT`; restrict those yourself if the server hosts more than
  `free`.

### External Chat Completions for extraction

To use a deployment-owned compatible server without `/tokenize`, set `FREE_GPU=off`,
`KEI_EXTRACT_PROVIDER=openai-compatible`, `KEI_EXTRACT_MODEL`, `KEI_EXTRACT_CONTEXT_TOKENS`
and `KEI_EXTRACT_URL` in the deployment environment. Use the complete Chat Completions
URL without credentials. Authentication stays at the gateway. The launcher applies
`compose.openai-compatible.yaml` to both parsing processes. Use a model
that accepts multiple images and reports token usage. See the
[budget and usage requirements](../../apps/parsing_service/README.md#openai-compatible-extraction).

### GPU and DGX Spark

The GPU overlay runs each model in its own vLLM server, separately from the
Python worker. The default PDF reader uses the instruction server
`extraction_model` for both roles. Advanced transcription can use
`ocr_model`. Historical selections may still require `nuextract_model`.
No model endpoint is published to the LAN. The servers start one after another, since
each profiles the GPU's free memory when it starts.

`VLLM_IMAGE` selects the image of the GPU overlay's OCR, NuExtract and
instruction servers. The default pins `vllm/vllm-openai:v0.31.0` by its
multi-platform manifest digest in `compose.gpu.yaml`; Docker selects the host
architecture. Deployment overlays can select a different image per role.
Inspect each running container rather than inferring its version from the
generic default.

On ARM64/GB10, Surya returned corrupt repeated text on vLLM 0.32.0 while 0.31.0
passed the same real-scan compatibility check. The tested combination of OCR
0.31.0, NuExtract/Qwen 0.32.0 and worker xgrammar 0.2.8 passed nested-schema and
grammar micro-tests but failed real-corpus quality and warm-latency gates. That
comparison does not isolate the cause; micro-tests alone do not justify promotion.
A deployment can advance its extraction roles separately through service-level
`image` overrides in deployment overlays, after their acceptance checks pass. Preserve the tested checkpoint, quantization,
MTP, eager-execution and memory settings together with the image digest.
NVFP4 with MTP requires its own validation; it does not validate the generic
FP8 instruction-model default without MTP. Promote a stable release only after
testing the exact configuration on the target hardware, then deploy the same
digest that passed. A mutable `latest` tag does not identify the running
runtime.
NuExtract uses eager execution: default graph execution stalled with multiple
resident models on GB10, while eager serving passed four concurrent extractions.
When changing the OCR runtime, change `KEI_OCR_REVISION` too to prevent
unnoticed reuse of earlier OCR output.
Validate the selected image and a representative scanned PDF on the target
hardware before serving researchers. GPU visibility alone does not prove
that its CUDA kernels or model architecture work. For extraction's
`Qwen/Qwen3.8-27B-FP8` (the `qwen3_5` architecture), the image must also
support that architecture and FP8 on the target GPU.

By default the OCR server runs Surya 2 with its multi-token prediction (MTP) head,
`--speculative-config` with two speculative tokens, as surya-ocr's own vLLM
launcher does. On GB10 with vLLM 0.31.0 the measurement showed:

- at four concurrent requests: 1.6 times the pages per second, and the same
  page text as serving without MTP on 24 of 24 pages;
- one request at a time: 1.9 times, and the same page text on 13 of 14 pages,
  with one table cell gaining a fragment;
- about four minutes to start.

The output is not byte-identical. Box coordinates and confidences can differ
slightly, about as much as batched serving varies between two runs of the same
pages. Enabling or disabling MTP is therefore an OCR server change
([OCR result reuse](#ocr-result-reuse)).

`OCR_KV_CACHE_BYTES` (default 4G) sizes the OCR server's KV cache; with a cache
size set, vLLM ignores `OCR_GPU_MEMORY_UTILIZATION`. Surya's context is 24,576
tokens with up to `OCR_MAX_NUM_SEQS` (default 4) simultaneous sequences. The
same value sets the parsing processes' `SURYA_INFERENCE_PARALLEL`, so Surya
sends no more requests at once than the server runs; otherwise a book's queued
requests would sit ahead of a small document's. `EXTRACT_MAX_MODEL_LEN`
(default 32,768 tokens) and `EXTRACT_KV_CACHE_BYTES` (default 8G) size the
extraction server. It must load the image encoder and accept up to
four images per prompt. Verify capacity with a multi-page request after
changing models or hardware. `KEI_NUEXTRACT_MODEL`
(default `numind/NuExtract3-FP8`), `NUEXTRACT_MAX_MODEL_LEN` and
`NUEXTRACT_KV_CACHE_BYTES` (default 4G) do the same for the NuExtract server.
Each server loads a fixed Hugging Face commit of its model and runs no code
from the model repository, except the instruction server of
`compose.qwen4.yaml` (below). `KEI_EXTRACT_REVISION` and `KEI_NUEXTRACT_REVISION`
default to the commits of the default models: set the matching commit whenever
you change `KEI_EXTRACT_MODEL` or `KEI_NUEXTRACT_MODEL`, since a commit of
another repository does not exist and the server does not start.
`NUEXTRACT_MAX_NUM_SEQS` (default 4) sets how many requests the NuExtract
server runs at once. The base GPU profile shares this number with the
worker's per-role limit `KEI_CATALOG_CHUNKS` for both Article and Catalog.
The instruction server runs four requests at once (two in
`compose.qwen4.yaml`). Higher limits can queue work. The worker refuses
values outside 1 to 64 at startup. Leave room
for every server's weights, the document-layout process, and the operating
system; on DGX Spark, system memory is shared with the GPU.

Constrained decoding can loop on whitespace between JSON tokens; the Parsing
Service recovers a durable record call that does with a bounded
xgrammar grammar ([service contract](../../apps/parsing_service/README.md)).
The worker pins its `xgrammar` EBNF generator in
`apps/parsing_service/pyproject.toml`; each server image supplies its own grammar
parser. Validate the generated recovery grammar against every selected
instruction-server image and record both versions when either changes. Do not enable vLLM's
`--structured-outputs-config '{"disable_any_whitespace": true}'` for the
extraction server: the compact grammar it forces changes the answers, which is
worse than the loop.

For direct Compose commands, add `-f compose.gpu.yaml` after the local or
production overlay. The normal launcher selects it after its GPU probe.

`compose.nvfp4.yaml`, added after `compose.gpu.yaml`, replaces the
instruction model with `nvidia/Qwen3.8-27B-NVFP4` and multi-token prediction.
The service name, and so every client address, stays the same. The overlay also sets the worker's
`KEI_CATALOG_CHUNKS` to 3 instead of `NUEXTRACT_MAX_NUM_SEQS`: its 8G KV cache
holds about 118k tokens, and four unified discovery windows of about 29k
tokens at once fill it, so vLLM preempts them and the first window takes more
than twice as long. The launcher does not add this overlay. The overlay pins its
own model, revision, context length and KV cache, so `KEI_EXTRACT_MODEL`,
`KEI_EXTRACT_REVISION`, `EXTRACT_MAX_MODEL_LEN` and `EXTRACT_KV_CACHE_BYTES`
do not apply under it. It remains the tracked rollback from `compose.qwen4.yaml`.

`compose.qwen4.yaml`, added after `compose.gpu.yaml` in place of
`compose.nvfp4.yaml`, replaces the instruction model with
`Qwen/Qwen4-35B-A3B-FP8`, a mixture of experts with about 3B active
parameters, under the same service name. This is the DGX Spark deployment's
instruction server. It runs its own image, `vllm/vllm-openai:qwen4` pinned by
digest, with vLLM's Python frontend (`VLLM_USE_RUST_FRONTEND=0`), FP8 KV cache,
multi-token prediction with three speculative tokens, at most 2 sequences at
once and 0.62 of GPU memory. It parses OpenAI-compatible tool calls and
reasoning with vLLM's `qwen4` parsers, as the Pi coding agent needs; thinking
stays off by default. The server needs `--trust-remote-code`: the model
repository supplies the Qwen4 tokenizer, chat encoding, processor and tool-call
detector. That code is bounded by the pinned commit and image digest
([ADR 0010](../adr/0010-serve-extraction-models-from-vllm.md)); review it again
before changing either. The server keeps arrival-order scheduling, so the
worker's `KEI_PRIORITY_URLS` names NuExtract only. The token review signal is
calibrated for `nvidia/Qwen3.8-27B-NVFP4` only and is unavailable for
extractions this model serves
([review signals](../../apps/parsing_service/README.md#article-and-catalog-review-signals)).
At temperature 0 its output is not reproducible run to run. As with the NVFP4
overlay, the launcher does not add it, and the model, revision, context length
and memory variables of `compose.gpu.yaml` do not apply under it. To roll back,
start with `compose.nvfp4.yaml` in its place and recreate `extraction_model`,
`parsing_service`, `parsing_worker` and `studio`.

#### DGX Spark runtime profiles

After `compose.gpu.yaml` and `compose.qwen4.yaml`, select one optional
overlay. Both serve Qwen4 for fields and reasoning alongside Surya OCR-2.
GLiFormer stays off. Both scale NuExtract to zero, remove its dependencies
and clear its routes. Check saved model choices and drain active work before
retiring NuExtract. A historical attempt pinned to it needs the original
provider restored or a supported input change before retry.

| Overlay | GPU memory utilization | Default maximum sequences |
| --- | --- | --- |
| `compose.spark-ordinary.yaml` | 0.62 | 8 (`QWEN4_ORDINARY_MAX_NUM_SEQS`) |
| `compose.spark-benchmark.yaml` | 0.66 | 8 |

The worker defaults to `KEI_CATALOG_CHUNKS=8`, `KEI_MAX_ENDPOINT_INFLIGHT=8`
and `KEI_MAX_INFLIGHT_TOKENS=131072` per endpoint. Each request reserves the
prompt plus the full output allowance sent to the model. Four requests of
32,768 tokens fill the default budget. An idle endpoint can start one request
even if it exceeds the budget. DBOS still admits
two extraction attempts. Both parsing processes set `KEI_OCR_PREFETCH=1`.

For measurements of the deployed ordinary profile, keep the same overlay
and memory limit. Use `scripts/spark-benchmark.sh -- <command> [args...]`
only for a deliberate change to the higher memory limit on a dedicated,
idle stack. Block admissions and use the deployment lock for the entire
switch. Supply the actual base Compose files in their deployment order.
The wrapper checks the running configuration and DBOS queues, recreates
only Qwen4, then restores its ordinary configuration and checks the services.
A failed restore exits with an error. Inspect service health before reopening
admission. The wrapper never starts NuExtract.

To return to a co-resident deployment, drain work and stop Qwen4 first.
Remove the Spark overlay, start NuExtract and wait for its health check,
then start Qwen4 and recreate the application services. Confirm the served
models and active settings before resuming work.

### Granite Docling v2 OCR

The optional [Granite Docling v2 2B](https://huggingface.co/ibm-granite/granite-docling-v2-2b)
server replaces Surya in the OCR role. The API and worker use the key
`granite_docling_v2_2b`. This is independent of the instruction model used
by the Pi coding agent and of NuExtract.

1. Finish pending conversions before switching models. Set
   `KEI_OCR_MODEL=granite_docling_v2_2b` and `FREE_GPU=required` in the
   production `.env` or the development shell. Remove the previous
   `KEI_OCR_REVISION` to take the overlay's default, or supply a fresh label
   for a customized runtime.
2. The launcher adds `compose.granite-docling.yaml` after `compose.gpu.yaml`.
   With direct Compose commands, add `-f compose.granite-docling.yaml` after
   `-f compose.gpu.yaml` and keep `-f compose.qwen4.yaml` if already in use.
   The launcher does not add the Qwen4 overlay. The OCR overlay pins the
   checkpoint and vLLM 0.35.0 image independently of `VLLM_IMAGE`, uses the
   Transformers backend, and allows one image and 32,768 context tokens per
   request. It retains the OCR server's cache and sequence budgets. Studio
   budgets for sequential crops and streams.
3. Before admitting scans, check that `/api/ingestion-models` on the internal
   Parsing Service reports this key as both default and serving. Check a
   representative scan on the target GPU, including the text, positions and
   tables in the [canonical result](../../apps/parsing_service/README.md#granite-docling-v2-ocr).
   Only one OCR model is served. A researcher who pinned Surya needs to clear
   that choice or select the serving model in Studio.

To restore Surya, finish pending conversions, remove the Granite overlay or
unset the launcher's OCR model choice, restore the previous OCR revision and
recreate the OCR server, parsing API, worker and Studio. Switching models does
not rewrite earlier results. Advanced transcription includes the Docling
library version in the recipe. Ordinary PDF imports have a separate page
index recipe.

`FREE_GPU=off` starts no model servers. For advanced transcription that
requires an OCR server, expose the service as `ocr_model` on the application
network or set `KEI_VLLM_URL` for both parsing processes in an overlay.
The base Compose file uses the internal address.

### Sharing model servers between stacks

A second stack on the host, such as a test stack beside production, can use the
first stack's model servers instead of loading another set into the same
memory. Create the host-wide network once with `docker network create
free-models`. The providing stack adds `-f compose.provide-models.yaml` after
`compose.gpu.yaml`, and its OCR, NuExtract and instruction servers join that
network. A server defined in a host overlay joins it there, with the
`compose.gpu.yaml` name it replaces as an alias (for example
`aliases: [extraction_model]`). The using stack starts with `FREE_GPU=shared`,
which loads `compose.use-models.yaml` in place of `compose.gpu.yaml`. That
stack starts no model server. Its parsing processes, Studio and, with the
`eval` profile, `eval_watcher` join `free-models`. The provider's database
and applications stay off that network. Match the provider's effective
`KEI_EXTRACT_MODEL`, `KEI_NUEXTRACT_MODEL`, `KEI_OCR_MODEL`, `KEI_OCR_REVISION`
and `NUEXTRACT_MAX_NUM_SEQS`. Match `OCR_MAX_NUM_SEQS` for Surya. For
Granite Docling v2 set `OCR_MAX_NUM_SEQS=1` on the consuming stack so Studio
uses the same deadline estimate as the providing stack.
Its requests queue on the provider's servers beside the
provider's own, and its OCR and extraction stop whenever those servers stop.
Run one using stack per host. A second would answer the first one's service
names on `free-models`.

## Configure models

Each researcher configures their own Model Connections and model choices in
Studio (**Configure models**; see the [README](../../README.md#models)).
Startup never saves Model Connections or Capability Routes. The deployment
offers only read-only connections:

- With the GPU overlay, Studio lists the extraction and NuExtract servers as
  deployment connections (`FREE_DEPLOYMENT_INSTRUCT_URL`,
  `FREE_DEPLOYMENT_INSTRUCT_MODEL`, `FREE_DEPLOYMENT_NUEXTRACT_URL`), so Schema
  Suggestion and Interaction work before any route is saved. Set
  `KEI_EXTRACT_MODEL` in `.env` to the Hugging Face repo id the extraction
  server loads.
- `FREE_DEPLOYMENT_CLI_PROVIDERS` adds the CLI providers (above). Select
  models with image input for extraction. Codex models must also offer low
  reasoning effort.

`KEI_OCR_MODEL` (default `surya`) is the remote OCR default for advanced
transcription. The local page index is independent of that choice.

The worker assesses every completed Article and Catalog snapshot with two local
CPU models read from the `parsing-models` volume: multilingual E5 and, for
Catalog, the support check's entailment model. Provision their pinned
revisions ([Parsing Service README](../../apps/parsing_service/README.md#catalog-support-check))
and check that the worker can read them before it starts: a judgment recorded
while a model is missing stays an abstention after a later installation.

Among a researcher's own connections, a vLLM or OpenAI-compatible connection
has no default base URL: enter the URL under which `/models` and
`/chat/completions` sit, keeping any `/v1`. For Ollama, enter the server's base
URL; FREE adds `/api` itself. Connection checks
are advisory: a failed model listing does not block **Apply**, and a model ID
typed by hand is used as is. Only vLLM connections switch the model's thinking
off and can run NuExtract's template protocol. A keyless Ollama connection is
called anonymously even when the operator's environment sets `OLLAMA_API_KEY`.
A stored key is bound to its connection's provider and API base and is never
sent to a changed one.

## Model runtime upgrades

1. Freeze the candidate image by digest and record the previous per-role
   images, checkpoint revisions, commands and settings. Retain the old images
   and configuration for recovery. Do not update checkpoints, prompts or
   unrelated packages in the same comparison. Changing a default image from a
   tag to a digest changes the Compose configuration hash for every role that
   inherits it, even with identical image bytes; the portable launcher then
   recreates and reloads those servers. Drain work before applying that change.
2. Isolate validation from serving work. Use separate hardware, or close FREE
   admissions, drain workflows and model requests, and stop the role under test
   before starting its candidate on a shared host. Restore the baseline and
   verify it before reopening admissions after each trial. Validate startup
   and inference one server at a time with the deployment's shared-memory
   budgets. Exercise real scanned/native/
   hybrid parsing, scientific values, strict nested schemas and enums, exact
   token counts, and bounded-whitespace grammar recovery. The worker's pinned
   `xgrammar` generates the recovery grammar; test it against each selected
   server image's parser. These are separate environments.
3. Compare real-document output, Evidence and warm operation latency against
   the running baseline before promotion. Report cold startup separately;
   health checks alone do not validate extraction quality or capacity.
4. For rollout, block new FREE admissions without stopping other applications
   on a shared proxy. Let existing work finish, then recheck it is drained.
   Keep admissions closed throughout the remaining maintenance steps.
5. Upgrade the worker first, after testing its grammar generator against the
   retained instruction server. Then replace only the intended model servers,
   sequentially, using the tested digests and preserved deployment overlays.
   An app-only release leaves model servers unchanged. Change
   `KEI_OCR_REVISION` with the OCR implementation and recreate both parsing
   processes with that identity before reopening admissions.
6. Verify actual per-role image digests, served package/model versions, API and
   worker settings, canonical readback and authenticated UI behavior, then
   reopen admissions. Existing parse generations stay readable.
7. If a gate fails, restore the previous model servers before the previous
   worker and OCR identity. Keep admissions closed until the restored
   combination has passed readiness and inference.

## OCR result reuse

A parse of PDF bytes the Parsing Service already converted with the same
effective settings reuses the earlier result instead of running OCR again; the
match is on the fingerprint of the parse's recipe: its settings, library
versions and text rules ([service contract](../../apps/parsing_service/README.md)).
The page index recipe includes the versions of the PDF, image, RapidOCR
and ONNX libraries, its text rules, the OCR switch and `KEI_OCR_REVISION`.
Advanced transcription cannot discover the OCR server's image digest or model weight
revision automatically. The GPU default is defined in `compose.gpu.yaml`
([GPU deployment](#gpu-and-dgx-spark)); `VLLM_IMAGE` and deployment overlays can
override it. A configured tag, a cached image and a running container can
identify different versions, even when a deployment normally pins digests.

- **When the OCR server changes**, set a new `KEI_OCR_REVISION` in `.env` (any
  label, such as the date and what changed) and redeploy. This covers pulling a
  newer image, new weights, or different quantization or server flags that
  change what it reads. Without a new label, uploads of PDFs parsed before the
  change keep their earlier OCR. The label is part of the recipe of every parse
  that runs an OCR model, so the first such parse of each PDF after the change
  runs OCR again; a native parse keeps reusing. Earlier results stay readable.

## Host nginx (one-time include)

The application-facing proxy behavior — base-path routing and redirects,
forwarded headers, security headers, the 110m body limit, and timeouts — is
version-controlled once in
[`docker/nginx/free-studio-locations.inc.template`](../../docker/nginx/free-studio-locations.inc.template)
and consumed identically by the nginx containers and the host nginx.
`node scripts/free.mjs production` renders it with the deployment's
`STUDIO_BASE_PATH` and the `127.0.0.1:5173` upstream into the git-ignored
`.nginx/free-studio-locations.conf`; re-running the command re-renders it, so
the file is always current.

The host wrapper stays thin and host-managed: the existing (or a new) server
block for the canonical hostname keeps its own `listen`, `server_name`, and
TLS directives and adds only the include plus the namespaced websocket map:

```nginx
map $http_upgrade $free_connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    http2 on;
    server_name free.example.edu;

    ssl_certificate     /srv/free-tls/studio.crt;
    ssl_certificate_key /srv/free-tls/studio.key;
    ssl_protocols TLSv1.2 TLSv1.3;

    include /srv/free/FREE/.nginx/free-studio-locations.conf;
}
```

Adjust the include to the repository checkout path (or copy the rendered file
under `/etc/nginx/` if policy requires it — then re-copy after every
`STUDIO_BASE_PATH` change or template update). nginx before 1.25.1 has no
`http2` directive: drop `http2 on;` and write `listen 443 ssl http2;` instead. The rendered file contains only
`location` blocks for `STUDIO_BASE_PATH`, so it cannot affect anything else
the host nginx serves. Validate and load:

```bash
sudo nginx -t
sudo systemctl reload nginx
```

Restrict the host nginx's TLS port to the intended private network with the
host or perimeter firewall; Studio's `127.0.0.1:5173` publish is loopback-only
and never needs to be exposed.

## Bundled nginx (hosts without a managed nginx)

On a host where the operator cannot configure nginx (for example a shared host
without root), set `FREE_NGINX=container`. The launcher then adds
[`compose.nginx.yaml`](../../compose.nginx.yaml): an nginx container renders
the same shared location template and terminates TLS itself, and nothing is
rendered for a host nginx.

```dotenv
FREE_NGINX=container
FREE_NGINX_PORT=8443
FREE_TLS_CERT_PATH=/srv/free-tls/studio.crt
FREE_TLS_KEY_PATH=/srv/free-tls/studio.key
STUDIO_ORIGIN=https://free.example.edu:8443
```

The container publishes `FREE_NGINX_PORT` (default 443) on every interface;
`STUDIO_ORIGIN` must carry the same port, and the Entra redirect URIs follow
from it. The certificate should be a full chain, and the launcher refuses to
start unless both files exist. The bundled nginx has the fixed address
`172.30.0.10` on the `proxy` network, which is Studio's only trusted proxy
peer, and Studio publishes no host port. Restrict the published port with the
perimeter firewall as for the host nginx.

## Replace a certificate

Validate the renewed certificate and key with the OpenSSL checks above. If
validation fails, keep the previous files and do not reload or restart.

With the host nginx, renewal is the host's normal procedure: install the files
at the paths the host server block names, then:

```bash
sudo nginx -t
sudo systemctl reload nginx
curl --fail --silent --show-error https://free.example.edu/free/api/healthz
```

With the bundled nginx, replace the files at `FREE_TLS_CERT_PATH` and
`FREE_TLS_KEY_PATH`, then restart its container (add `-f compose.gpu.yaml` when
the deployment uses it):

```bash
docker compose -f compose.yaml -f compose.prod.yaml -f compose.nginx.yaml restart nginx
curl --fail --silent --show-error https://free.example.edu:8443/free/api/healthz
```

## Start and preserve state

Normal startup builds before it stops the existing Studio and parsing
API/worker, so a failed build leaves the application running. Once they stop,
Compose starts Studio: its entrypoint replays the authored migrations, creates
the Parsing Service's role and schema, and Studio launches DBOS, which migrates
the `dbos` schema and applies its schedules: garbage collection every ten
minutes and durable Extraction reconciliation every minute. The Parsing
Service's worker starts only after Studio is healthy; it takes its slot lock
(`KEI_RUNS/.worker-<slot>.lock`), reads the database clock as its boot
timestamp and migrates `kei_dbos`. A failed migration prevents startup. The
launcher never resets a database or seeds an account, Project Context, Model
Connection, route, or key.

```bash
node scripts/free.mjs production
docker compose -f compose.yaml -f compose.prod.yaml ps
curl --fail --silent --show-error https://free.example.edu/free/api/healthz
```

Retain the `postgres-data`, `source-inbox`, `parsing-runs`, `studio-data`,
`studio-config` and `studio-claude` volumes; the model caches are
re-downloadable. Completed runs are inputs to later extractions, not caches. A
plain `docker compose down` retains volumes; `down --volumes` destroys them.
Never run `down` on a GPU host just to redeploy: it stops the model servers
too.

Studio's container healthcheck opens a local TCP connection, which succeeds
only after migrations and the DBOS launch; the Parsing Service API has its own
healthcheck. Extraction quality is checked by integration validation, not by
the health routes. Check the public application through the configured HTTPS
proxy and sign-in path.

A redeploy restarts Studio, which empties its in-memory copy of researchers'
model keys: an open page sends its keys again, and background work that needs
a key no open page resends fails with `model_key_required` until the
researcher retries it.

After the first start, also check the following (run the queries with the
`psql` command in [Durable execution](#durable-execution-dbos)):

- `\dn` includes `public`, `dbos`, `kei_dbos` and `extraction_runtime`;
- `SET ROLE kei; SELECT 1 FROM public."projectContext"` is denied;
- `SELECT * FROM dbos.workflow_schedules` lists `collectGarbage` and
  `reconcileDurableExtractions`;
- the worker logged `kei worker kei-slot-1 serving`;
- a researcher can sign in, upload a PDF, build a schema, start an Extraction
  and stop it, then delete the test project, after which `gc:now` reports no
  failed phase.

## Model-call traces (Phoenix)

Every deployment starts Phoenix from the base `compose.yaml`, and Studio and the
worker export their model-call traces to it (`http://phoenix:6006/v1/traces`).
Nothing depends on the collector: stopping it loses new spans but never stops
inference. Phoenix restarts with Docker and keeps its traces in `phoenix-data`.

PDF extraction spans record model, token and status metadata only.
No setting enables prompts, images, replies or parsed results in these spans.
Content capture for text calls is off by default. Set `FREE_TRACE_CAPTURE`
in `.env` and redeploy: `prompts,responses` records LLM input and raw output,
and `parsed` adds FREE's interpreted output. For a single deployment, the
process environment takes precedence over `.env`
(`FREE_TRACE_CAPTURE=prompts,responses,parsed pnpm production`). Captured
content includes source text and persists in the trace volume; request headers
and model keys are never recorded.

The dashboard is published only on the host's loopback at port 6006, never
through nginx. From your own machine, forward it over SSH and open
http://localhost:6006:

```bash
ssh -N -L 6006:127.0.0.1:6006 <deploy-host>
```

The [local tracing guide](local-development.md#model-call-traces-phoenix)
describes what a trace contains.

## Manage Researcher access

Assign or remove Researchers on the Microsoft Entra enterprise application.
A removal takes effect at the Researcher's next sign-in, up to eight hours
later; rotating `FREE_SESSION_SECRET` signs everyone out at once. The
[Entra authentication runbook](entra-authentication.md) covers registration,
sessions, certificate rotation and smoke checks.

## Network exposure and proxy trust

The resolved production topology is:

| Service | Private reachability | Host-published port |
| --- | --- | --- |
| host nginx (not a container) | n/a | 443 (TLS, host-managed) |
| Studio | `proxy` and `app`, port 5173 | TCP 127.0.0.1:5173 (for host nginx) |
| PostgreSQL | `app`, port 5432 | none |
| Parsing Service API | `app`, port 8001 | none |
| Parsing worker (DBOS) | `app`; no HTTP listener | none |
| Phoenix | `app`, port 6006 | TCP 127.0.0.1:6006 (dashboard, through an SSH tunnel) |
| OCR vLLM server (Surya or Granite Docling v2) | `app`, port 8000 | none |
| NuExtract vLLM server (GPU overlay) | `app`, port 8000 | none |
| Extraction vLLM server (GPU overlay) | `app`, port 8000 | none |

With the bundled nginx, an nginx container on `proxy` (`172.30.0.10`) takes the
host nginx's place and publishes `0.0.0.0:FREE_NGINX_PORT`, and Studio
publishes no port.

Studio reaches the API at `http://parsing_service:8001`. The worker reads
Studio's staged source PDFs from the `source-inbox` volume (read-only) and
writes runs; the API only reads runs and has no database access. The internal
API is private to the Compose network; researchers reach document processing
through FREE's authenticated, ownership-scoped routes. Do not publish the
service API or the model-server ports to the LAN.

With the host nginx, Studio is the only member of the dedicated
`172.30.0.0/24` `proxy` network, and its `gw_priority` makes host port
forwarding enter through that network, so every connection the host nginx
makes to `127.0.0.1:5173` reaches Studio from the network's bridge gateway.
Compose fixes `FREE_STUDIO_PROXY=trusted-proxy` and
`FREE_STUDIO_PROXY_ADDRESS=172.30.0.1` (that gateway): Studio accepts a request
only from that single peer address. With the bundled nginx, the nginx
container is the second `proxy` member and the trusted peer is its address,
`172.30.0.10`. The databases, Parsing Service, and model servers sit on `app`
with their own non-gateway addresses and are rejected. (Development differs
only here: the nginx container joins `proxy` and the trusted peer set is that
network's block.) Nginx discards any inbound `X-Real-IP`, writes exactly one
value from the direct client socket, and proxies to Studio. Browser session
cookies are never forwarded to the Parsing Service. Production publishes
neither database nor the Parsing Service. Development publishes only the
explicitly configured loopback tooling ports.

### Studio trust modes

The production Node host makes its network boundary explicit with
`FREE_STUDIO_PROXY`:

| Mode | Intended topology | Binding and client address |
| --- | --- | --- |
| `trusted-proxy` | Hosted HTTPS behind the proxy network's reverse proxy | Binds `0.0.0.0`; accepts `X-Real-IP` only after the socket peer matches `FREE_STUDIO_PROXY_ADDRESS` (one IP, or membership in one IPv4 CIDR block) |
| `loopback` | Node host run directly on the local machine | Binds `127.0.0.1`; uses the socket peer and ignores client-address headers |

Loopback mode requires a localhost, `127.0.0.1`, or `[::1]` `STUDIO_ORIGIN`
and requires `FREE_STUDIO_PROXY_ADDRESS` to be absent. Containers use the
verified `trusted-proxy` contract; there is no mode that binds every interface
while accepting an arbitrary socket peer.

### Hosted proxy contract

Studio does not inspect or depend on the proxy implementation. Any reverse
proxy on the host can take nginx's place if it connects to `127.0.0.1:5173`,
replaces (not appends to) `X-Real-IP` with the address of its direct client,
and preserves the `STUDIO_BASE_PATH` prefix. Compose fixes
`FREE_STUDIO_PROXY` and `FREE_STUDIO_PROXY_ADDRESS`, so `.env` cannot change
them; they matter only when the Node host runs outside Compose. The shipped
[`docker/nginx/free-studio-locations.inc.template`](../../docker/nginx/free-studio-locations.inc.template)
is that contract — rendered with `STUDIO_BASE_PATH` and the environment's
upstream by the nginx image's `envsubst` entrypoint in the nginx containers and
by `node scripts/free.mjs production` for the host nginx: the same file in
every topology. `STUDIO_ORIGIN` remains the origin only; `STUDIO_BASE_PATH`
owns the path, so the same Studio image can run under any configured prefix
without proxy-specific URL rewriting.

The template adds `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
and `Referrer-Policy: same-origin` to every response (`no-referrer` would make
browsers send `Origin: null` on the logout form POST, which Studio rejects); a
different proxy must add the same headers. The deployment intentionally does
not send HSTS: a private hostname depends on institution- or VPN-managed trust
and certificate renewal, and pinning HTTPS in browsers could prevent operator
recovery after that private trust configuration changes. HTTPS remains the
only published transport.

## Durable execution (DBOS)

Studio and the Parsing Service run their work as DBOS workflows in database `free`:

| Schema | Owner | Holds |
| --- | --- | --- |
| `public` | Studio | Research state and each account's model configuration (no keys) |
| `dbos` | Studio | Studio's workflows; queues `studio`, `suggest` and `gc`; the schedules `collectGarbage` (queue `gc`) and `reconcileDurableExtractions` (queue `studio`) |
| `kei_dbos` | role `kei` | The Parsing Service's workflows; queues `kei-convert-large`, `kei-convert-small`, `kei-extract`, `kei-gc` |
| `extraction_runtime` | Studio (migrations); its routines belong to the `NOLOGIN` role `free_extraction_runtime` and run as `SECURITY DEFINER` | Durable Extraction coordination: heads, attempts, call checkpoints and snapshots |

The `kei` role is denied on `public` and `dbos`; in `extraction_runtime` it has
no table access, only `EXECUTE` on an allowlist of routines. One
`parsing_worker` process (its `KEI_SLOT`) owns the runs; never scale it.

Inspect both workflow schemas from the database container (read-only queries):

```bash
docker compose -f compose.yaml -f compose.prod.yaml exec -T db psql -U postgres -d free -c \
  "SELECT workflow_uuid, name, status, queue_name, to_timestamp(updated_at / 1000.0) AS updated FROM dbos.workflow_status ORDER BY created_at DESC LIMIT 20"
docker compose -f compose.yaml -f compose.prod.yaml exec -T db psql -U postgres -d free -c \
  "SELECT workflow_uuid, name, status, queue_name, to_timestamp(updated_at / 1000.0) AS updated FROM kei_dbos.workflow_status ORDER BY created_at DESC LIMIT 20"
```

Add `-f compose.nginx.yaml` and `-f compose.gpu.yaml` when the deployment uses
them.

- **Cancelling.** A DBOS cancel stops a workflow at its next step boundary; a
  step already running finishes first. Conversions check between pages and
  carry on when the status cannot be read. Durable Extraction Pause and Stop
  let reserved model calls finish and save first; a DBOS cancellation alone
  never proves a call has stopped.
- **Garbage collection** runs every ten minutes on queue `gc`. It cancels work
  whose outcome is already recorded or whose Project Context is gone; deletes
  current interactive history 24 hours and background history 30 days after it ends,
  and a deleted scope's history at once (a durable Extraction's history stays
  until the Extraction is deleted); asks the Parsing Service to delete
  runs nothing references (after 24 hours) with their history; and removes
  staged PDFs of finished attempts and unreferenced canonical packages after
  24 hours. Work cancelled in the running process is kept until that process
  restarts, because one of its steps may still write; every deploy restarts
  both. Run a sweep now with `docker compose … exec -T studio pnpm --filter
  studio gc:now`, which prints a JSON summary; a non-empty `failedPhases` also
  appears in Studio's log as `collectGarbage: <phase> failed (<error class>)`,
  and the next sweep retries it.
- **Application versions.** A change to a workflow's steps ships behind a DBOS
  patch, so workflows started before it recover on the old path. The versions
  `studio@1` and `kei@1` change only for an incompatible contract change, and
  only after draining. To drain, close the researcher-facing route on the host
  nginx or stop the bundled `nginx` service, stop any external API callers, and
  leave `studio` and `parsing_worker` running so admitted work finishes; when
  neither schema has an `ENQUEUED`, `DELAYED` or `PENDING` workflow, deploy.

## Back up and restore

Stop `studio`, `parsing_service`, `parsing_worker` and, if running, `eval_watcher`
before taking the backup. Back up these items together:

- `pg_dump -Fc free`, for example
  `docker compose … exec -T db pg_dump -U postgres -Fc free > free.dump`. This backs up all schemas, including
  `public`, `dbos`, `kei_dbos`, `extraction_runtime` and `prisma_contract`. It
  includes workflow history — interactive results for up to about a day,
  background inputs for up to about 30 days, and each durable Extraction's
  results and progress until it is deleted.
- the `source-inbox`, `parsing-runs` and `studio-data` volumes;
- the CLI homes: `studio-config` (the Codex login under `codex/`) and
  `studio-claude`;
- outside Compose: `.env` and the secret files it names.

No backup holds a researcher's key: keys live only in researchers' browsers
and in Studio's memory. The CLI homes hold the operator's own CLI logins, so
protect those backups like `.env`. The model caches are re-downloadable and
need no backup.

`pg_dump` does not include cluster roles. Recreate the roles named by object
ownership and grants before restoring into an empty PostgreSQL volume: start
only `db`, create the roles below, then restore the dump:

```bash
docker compose -f compose.yaml -f compose.prod.yaml up -d --wait db
docker compose -f compose.yaml -f compose.prod.yaml exec -T db psql -U postgres -d free \
  -c "CREATE ROLE kei LOGIN" \
  -c "CREATE ROLE free_studio LOGIN" \
  -c "CREATE ROLE free_kei_queue LOGIN" \
  -c "CREATE ROLE free_extraction_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
docker compose -f compose.yaml -f compose.prod.yaml exec -T db pg_restore -U postgres -d free < free.dump
```

Then restore the volumes and start normally: migrations are already applied,
and the entrypoint sets the `kei`, `free_studio` and `free_kei_queue` passwords
from `.env` again.

Migrations are forward-only. To upgrade, take the backup set, update the
checkout and run `node scripts/free.mjs production`. On a GPU host,
`docker compose … config --hash '*'` shows beforehand whether a model server's
configuration changed: Compose recreates a container whose hash differs from
its `com.docker.compose.config-hash` label, and a recreated model server loads
its model again. Installed app-only wrappers keep model containers unchanged.
The worker sends each vLLM extraction call's priority to the chat servers
that `KEI_PRIORITY_URLS` names, including PDF reading, continuation and
verification. This dispatch setting leaves saved requests unchanged.
It does not apply to generic compatible HTTP endpoints or operator CLIs.
A vLLM server started without
`--scheduling-policy priority` accepts and ignores it, serving in arrival
order: after an app-only release, recreate `nuextract_model`, then
`extraction_model`, for calls nearest the researcher's page to go first.
`KEI_PRIORITY_URLS=` (empty) in `.env` sends no priority.

For a compatible application rollback, prepare a release branch at the
known-good commit, drain work, and release it with its matching configuration,
retaining current durable state. A
prepared release branch is not proof of compatibility: check migrations,
workflow state and artifact formats first. If they are incompatible, prefer a
forward fix or stop the application and restore the complete matching backup
set into an empty database and volumes before starting the older checkout.
Restoration loses writes made after that snapshot. Only for this incompatible
recovery, after verifying the complete backup set, stop the application
processes and remove the stopped database container with
`docker compose … rm -sf db`. Verify its database volume name before removing
that volume (`docker volume rm <project>_postgres-data` for the default named
volume), then recreate only `db` and follow the restore commands above. Verify
the names of the artifact volumes covered by the backup set, remove and recreate
only those volumes, and restore their matching archives into the empty volumes
before starting the older application. Do not overlay a snapshot onto artifact
files left from the newer database.
