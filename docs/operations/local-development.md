# Local development

Development runs the production Compose topology, with `STUDIO_BASE_PATH=/free`
over HTTPS. It differs only through `compose.override.yaml` (loaded
automatically): Studio and the Parsing Service run their reload-capable
development servers with live source sync, sign-in goes through a local mock
OIDC identity provider, the certificates come from `mkcert`, and nginx always
runs as a container, rendering the same
`docker/nginx/free-studio-locations.inc.template` as production.

Parsing deadlines use recent matching conversion times and a minimum
budget based on configured OCR capacity. This allowance also covers the
local page index, which processes scans one at a time per worker process.
The standalone default assumes one concurrent OCR request. GPU/model overlays
pass their `OCR_MAX_NUM_SEQS` (default four) to Studio as
`FREE_PARSING_OCR_PARALLEL`. The Codex overlay pins this value and the worker's
OCR client concurrency to one, regardless of the OCR server's capacity.
The [Granite Docling v2 overlay](deployment.md#granite-docling-v2-ocr)
budgets for one request at a time because cuts and streams run sequentially.
A single-request deployment starts with a
40-minute minimum and increases the budget for larger or slower documents.
The admitted deadline survives a worker restart. For long parsing runs, avoid
editing the watched service checkout: a source reload repeats the unfinished
conversion step and consumes that same deadline.

## Prerequisites

- Node.js 24, pnpm and `uv`, as in the README's
  [requirements](../../README.md#requirements). `pnpm install` at the root
  also syncs the Parsing Service's Python environment through `uv`.
  `FREE_SKIP_PYTHON=1` is for Node-only work: it makes `pnpm install` skip
  the parsing service's `uv sync --frozen`. CI does not set it. Parsing
  Service execution requires its Python environment: install without the skip
  or run `uv sync --frozen` from `apps/parsing_service`.
- Docker Engine or Docker Desktop with Docker Compose v2.40.0 or later
  (Compose Watch, optional profile dependencies, `!reset`, and `gw_priority`
  are used). The launcher checks this before starting the host stack.
- `mkcert`, with its root CA installed once: `mkcert -install`.

The default mock-OIDC profile needs no `.env`. The real-Entra profile reads the
four `FREE_ENTRA_*` values described below. `DATABASE_URL` is also read by
host-run database tooling.

## Start

```bash
pnpm dev
```

The launcher generates `.certs/studio.crt`/`.certs/studio.key` with `mkcert`
when missing, builds the images, then stops Studio, the parsing API/worker
and the nginx container with a 60-second grace period. It runs
`docker compose --profile mock-oidc up --watch` after they stop, so no old
process overlaps its replacement. Failed builds
leave the running application intact; a failed migration prevents startup.
On the first run, building the Python image and, with a GPU, downloading the
models can take several minutes. The model cache is persistent.
`FREE_GPU=off` skips the model servers. Ordinary PDF imports, including
scans, use PDFium and RapidOCR locally. The service image checks the OCR
weights offline at build time. For extraction configure an image-capable
provider as described in [Models](../../README.md#models).

To serve Granite Docling v2 in place of Surya for advanced transcription,
set the variables in the launching shell. Local development ignores the
root deployment `.env` for this choice.

```bash
FREE_GPU=required KEI_OCR_MODEL=granite_docling_v2_2b pnpm dev
```

Open **https://localhost:8443/free**. Signing in runs the OIDC authorization
code flow against the local `mock-oidc` service (see below); the local
Researcher Account is created on first sign-in. Migrations replay in the
Studio container's entrypoint before the dev server starts; the entrypoint
then prepares the Parsing Service worker login and Studio's two database roles. DBOS launches with the dev
server, and the worker starts once Studio is healthy and migrates its own
schema.

Browser code under `apps/studio/src` syncs live and reloads in place.
Server code — Studio's `api/`, `server/` and `shared/`, and `packages/*` —
syncs and restarts Studio, because DBOS runs inside Studio's process and
launches once per process. Parsing Service source changes restart its API and
worker. Changes to the database schema, the Prisma Next generator
configuration or migrations rebuild Studio so contract generation and
migration replay run again; dependency manifest or Dockerfile changes also
rebuild the image (see the watch rules in `compose.override.yaml`).

Running Studio on the host (`pnpm --filter studio dev`) needs PostgreSQL at
startup, because DBOS launches with the server: start it first with
`pnpm --filter db db:start` (see [Database operations](#database-operations)).
Sign-in also needs `FREE_ENTRA_MOCK_ISSUER` naming a running mock OIDC issuer,
or the real Entra values with `FREE_ENTRA_REAL=1`.

Stop with Ctrl+C. Data lives in named Docker volumes and survives restarts;
the parsing run volume and the source inbox are durable inputs to future
extraction. `docker compose down --volumes` destroys all of these volumes and
is never needed for ordinary restarts.

The development stack is the Compose project `free-dev` (`compose.override.yaml`),
never production's `free`, so a `docker compose` command in a clone cannot reach a
production stack on the same host. A stack started before this name was set is the
project `free`, with its data in `free_*` volumes: on your own machine stop it with
`docker compose -p free stop` and, to keep that data, export
`COMPOSE_PROJECT_NAME=free`. Never do either on a host that runs production. To run
beside another stack on one host, give each its own `COMPOSE_PROJECT_NAME`,
`FREE_PHOENIX_PORT` (default 6006) and `FREE_PROXY_SUBNET_PREFIX`, the first three
octets of its `/24` proxy network (default `172.30.0`, production's).
`FREE_GPU=shared` uses the other stack's model servers instead of starting a second
set ([sharing model servers](deployment.md#sharing-model-servers-between-stacks)).

## Development identity

The default Compose stack uses the `mock-oidc` service
(`ghcr.io/navikt/mock-oauth2-server`, published on `127.0.0.1:8444`) but still
runs the real authorization-code and session path: PKCE, a certificate client
assertion signed with a throwaway key, code redemption, the
`https://localhost:8443/free/auth/callback` callback, and the
`https://localhost:8443/free/auth/signed-out` end-session redirect. The mock
accepts the development credential and signs in silently with the pinned
development Researcher claims in `compose.override.yaml`.

## Wi-Fi profile (test from a phone)

```bash
pnpm dev:wifi
```

This selects the machine's private Wi-Fi IPv4 address (or use
`--host=<private-ip>`), regenerates the certificate to cover it, binds nginx
and the mock OIDC service on `0.0.0.0` (ports 8443 and 8444 — the phone must
reach both for sign-in), and — on Windows — asks for administrator approval
for one narrow inbound firewall rule (TCP 8443 and 8444, Private profile,
local subnet only). Revoke that rule at any time:

```bash
pnpm dev:wifi:revoke
```

For the phone to trust the certificate, install the mkcert root CA from the
path the launcher prints. Pass `--firewall=off` if firewall policy is managed
elsewhere.

## Real Entra in development

Development uses the local mock by default. To verify the real tenant, put the
four `FREE_ENTRA_*` values in `.env`, register the exact
`https://localhost:8443/free/auth/callback` and
`https://localhost:8443/free/auth/signed-out` URIs, and let the launcher
validate the values, certificate, and Compose profile:

```bash
pnpm dev -- --entra
```

See the [Entra authentication runbook](entra-authentication.md). In the host
Compose topologies the base path and TLS behavior are identical, so the
redirect URIs differ from production only by host.

## Studio client against a deployment

To work on browser code against a deployed Studio's real data, run only this
checkout's client, with HMR, through `pnpm dev:spark` (named after the DGX
Spark deployment it was first written for; it needs an account on the
deployment you point it at). Copy the certificate
the deployment serves once over SSH (the host nginx's `ssl_certificate`, or
`FREE_TLS_CERT_PATH` with the bundled nginx); `FREE_SPARK_ORIGIN` is the
deployment's origin:

```bash
ssh <deploy-host> 'cat <deployment certificate path>' > .certs/spark.crt  # once
FREE_SPARK_ORIGIN=https://<studio-host> pnpm dev:spark
```

It opens `http://127.0.0.1:5173/free/`; the deployment must use the base path
`/free`. Vite forwards `/free/api` to the deployment; no local server,
database, DBOS executor or model runs, so nothing competes with the
deployment's work. Signing in opens a separate browser window on the
deployment's real Microsoft sign-in. Its profile, `.dev/spark-browser/`, keeps
you signed in between runs; it holds your credentials, so never share it. The
session stays in the dev server's memory and is added only to same-origin
requests; the server listens on loopback only.

- Writes are refused by default, because they would change real data: a
  save answers 403 `read_only` and the terminal names the request. Use
  `FREE_SPARK_WRITE=1 pnpm dev:spark` to allow them.
- `FREE_SPARK_ORIGIN` is required; `FREE_SPARK_CA_FILE` names
  the deployment's certificate (default `.certs/spark.crt`). Both the proxy and the sign-in
  window accept only that certificate.
- The client must stay compatible with the deployed API; API or workflow
  changes need `pnpm dev` or a deployment.
- If Playwright's Chromium is missing: `pnpm --filter studio exec playwright install chromium`.

## Model-call traces (Phoenix)

Every development deployment traces Studio's and the Parsing Service's model
calls and starts the Phoenix dashboard:

```bash
pnpm dev
```

Phoenix opens at http://localhost:6006, published on loopback only and never
behind nginx; the `phoenix-data` volume keeps its traces across restarts. The
base `compose.yaml` includes Phoenix and sets
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` for Studio and the worker. No startup flag
is required. Tracing never gates inference: spans are exported in the
background, and a stopped Phoenix only loses them.

Production uses the same collector by default; see the
[production tracing runbook](deployment.md#model-call-traces-phoenix), including
SSH access to the loopback dashboard on a remote host.

One trace follows a workflow: Studio's DBOS workflow and step spans, a
logical call per model operation (`schema-suggestion`, `schema-edit`, or an
extraction stage such as `discovery`), the provider calls under it (the AI
SDK's `chat` spans; one span per extraction call) and every HTTP request they
sent, so AI SDK retries and the prompt-only output-format fallback show as
separate attempts. Studio passes the trace to the Parsing Service with each
conversion and extraction, so kei's workflow and its extraction model calls,
Catalog chunk threads included, appear in the same trace, also after a worker
restart. A conversion shows only its workflow and steps: Surya's OCR requests
are not traced.
A workflow's recovery is a new workflow span under the same workflow ID: a
step it re-executes has model spans again, while a step it reuses from its
checkpoint has none (Studio marks it `cached`). Studio's own recovered
workflows start a new trace (find them by `operationUUID`); spans still open
when a process died are lost, so the calls it completed before appear as
separate roots in the trace list.

PDF extraction spans contain model, token and status metadata only. A
refused format attempt appears as an event on the call span. Images,
numbered lines, prompts, replies and parsed PDF results stay out of these
spans regardless of `FREE_TRACE_CAPTURE`.

For text calls, content capture is opt-in. To capture all three categories, run

```bash
FREE_TRACE_CAPTURE=prompts,responses,parsed pnpm dev
```

`prompts` records the model's input; `responses` records its raw reply;
`parsed` records the output interpreted by FREE. List only the content you
need, for example `FREE_TRACE_CAPTURE=prompts,responses` for LLM input and
output. Inspect the model-call spans in Phoenix at http://localhost:6006.

Request headers, and with them model keys, are never recorded. Model-call
error spans retain their status and exception type, but omit messages, stacks
and provider refusal bodies even when capture is enabled: those can quote
source text or credentials. A malformed model reply is recorded only through
explicit `responses` capture.

## Database operations

Host-run database checks and scripts reach the development PostgreSQL publish
through `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/free`.
The development overlay publishes the `db` service on `127.0.0.1:5432`, and
`pnpm --filter db db:start` starts just that service. It needs that
`DATABASE_URL` (from the shell or `.env`) and a non-empty `FREE_SESSION_SECRET`
in the shell, because Compose interpolates the whole development overlay;
`db` itself does not use the secret. After a first `pnpm dev`, use the
launcher's secret: `export FREE_SESSION_SECRET=$(cat .dev/session-secret)`.

- After `pnpm db:generate`, plan a migration with
  `pnpm --filter db db:migration plan --name <slug>`. Prisma Next 0.16 copies
  the predecessor's end contract into each new migration as `start-contract.*`;
  the script replaces that copy with imports of the existing `end-contract.*`.
  It also shares copies after `migration new`. Other migration subcommands pass
  through without editing files; without arguments it only shares copies already
  on disk. Historical snapshots stay intact; `pnpm --filter db test` rejects a
  shareable start copy in a new migration.
  Upgrading to Prisma Next 0.17's snapshot store also changes contract and
  migration hashes. Its layout migrator recognizes only `./start-contract`
  imports, so restore those import paths before that upgrade; the migrator
  reconstructs missing start snapshots from preceding end snapshots.
- A data-only migration with an unchanged contract is a self-edge (`from === to`)
  whose data operation provides an `invariantId`; keep that invariant in
  `migrations/app/refs/db.json`. `db:init` targets `--to db` so it applies the
  invariant even when the contract hash is already current. `prisma-next ref set`,
  `migrate --advance-ref`, and `db init`/`db update` without `--db` write
  `invariants: []`: restore the invariants after running them. The migration
  chain guard test names any missing invariant. If a self-edge is the tip,
  `migration new` and a snapshot-based `migration plan` need `--from <hash>`.
  Otherwise `findLeaf` throws `MIGRATION.NO_TARGET`, as does migrate's
  marker-mismatch branch. The ordinary migration adding `templateRecoveryId`
  follows the last self-edge and preserves the earlier invariants. The next
  migration adds owned sequences for templates, Extractions, batches and
  finalizations. Existing rows keep order zero and their time and ID fallback.
  The migration captures the trial status of each existing batch before
  future approvals. Reapply the Studio role grants after updating a split-role
  database so it can use the new sequences.
  The two data migrations after admission ordering use this same storage
  hash. Keep both `extraction-runtime.vision-capture` and
  `extraction-runtime.vision-line-limits` in the reference. The latter
  requires offered line counts for new PDF continuations and their checks.
  It does not rewrite saved captures.
- `pnpm --filter db db:init` replays authored forward migrations against
  `DATABASE_URL`. It does not reset or seed data and may deliberately target a
  deployment database.
- `pnpm db:reset` drops and recreates the configured database, then replays
  migrations; restart the stack afterwards so Studio and the worker recreate
  their DBOS schemas. Run it after switching to a branch with an incompatible
  migration history. It is destructive and is accepted only for PostgreSQL
  user `postgres`, explicit port `5432`, database `free`, and a loopback host.
- Disposable PostgreSQL integration targets must use user `postgres`, explicit
  port `5432`, a loopback host, and a database named `free_test_*`.
- Studio's container startup replays `pnpm --filter db db:init` as
  `postgres`, then prepares the Parsing Service's `kei` role, Studio's
  restricted `free_studio` role and its separate `free_kei_queue` login
  (`pnpm --filter db db:roles`). Studio starts as `free_studio` and uses
  `free_kei_queue` for the Parsing Service queue; each DBOS process migrates
  its own schema at launch.
  None of these resets data. Host-run tooling keeps using `postgres`.

The Parsing Service's API, worker and model servers are private to the
Compose network. For service commands use `docker compose exec
parsing_service …` or `docker compose exec parsing_worker …`. Direct
`docker compose` commands against the development stack need the session
secret the launcher keeps in `.dev/session-secret`:
`export FREE_SESSION_SECRET=$(cat .dev/session-secret)` first. Host-run
service tooling is available through the `parsing-service` workspace package;
see its [README](../../apps/parsing_service/README.md). Studio is not
published directly by the host Compose topology; nginx is its only browser
entry point.

## Verification

Run the release gates on Linux. On Windows, use a checkout and dependencies inside WSL 2 for the unit, safety, service and durable replay suites. The worker uses POSIX file locks, and the sealed replay compares PDF geometry produced by the Linux build.

`pnpm test` is the fast unit/static aggregate. It does not require a running
FREE stack, PostgreSQL, a browser, or a live model server. If you supply a
scan via `PARSING_FIXTURE_DIR`, its optional CPU layout tests need model
weights. Run the other checks according to their infrastructure and
mutation boundaries.

Studio's Vitest coordinator creates a private directory for the run. Each
test file gets its own data home inside it. The coordinator removes the
directory at teardown, including when a worker exits without running its
own cleanup. Killing the coordinator can leave temporary test files.

The Playwright server creates a private directory for each run. Its Vite
process, browser fixtures and conversion worker share that run's package
store or source inbox as needed. Reloads and server restarts keep them.
The wrapper refuses a pre-existing directory and removes its own after
Vite stops. A failed shutdown can leave test data under the temporary
directory. The recovery tests keep their Studio log in
`artifacts/recovery-tests`. On Windows they request a crash of the owned
Vite child through the wrapper. On POSIX they signal its process group.

On a fresh checkout, the Desktop tests in `pnpm test:unit` need Cargo's
offline dependency inventory, the pinned supplemental licenses and Vite's
generated license list. With stable Rust and the workspace dependencies
installed, prepare them from the repository root.

```sh
cargo fetch --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm --filter free-desktop run licenses
pnpm --filter free-desktop exec vite build
```

| Command | Requirements and effects |
| --- | --- |
| `pnpm test:safety` | Requires pnpm, Git, and a working Docker engine. It checks destructive-target rejection, deployment/Compose configuration, secrets policy, and nginx rendering without a running FREE stack. It uses temporary files and a throwaway nginx container but does not mutate a database. |
| `pnpm test:postgres` | Requires caller-created and migrated disposable databases. Set `PROJECT_STORE_POSTGRES_URL` and `EXTRACTION_TEST_DATABASE_URL` to separate fresh targets such as `postgresql://postgres:postgres@localhost:5432/free_test_cascade` and `postgresql://postgres:postgres@localhost:5432/free_test_extraction`. `DATABASE_URL` must equal `EXTRACTION_TEST_DATABASE_URL` for Studio's DBOS tier, which creates and drops its own `dbos_t_*`/`kei_dbos_t_*` schemas. Also set `PARSING_TEST_DATABASE_URL` to an existing `postgres` loopback:5432 `free_test_parsing` database on PostgreSQL 17 for the durable replay mutation checks. The Parsing Service creates and drops fresh `free_test_parsing_*` databases for individual cases. The checks write and delete integration fixtures; a failed run may leave data, so do not reuse that database as if it were fresh. |
| `pnpm test:durable-replay` | Requires the locked Node and Parsing Service dependencies and a disposable PostgreSQL 17 server. Set `PARSING_TEST_DATABASE_URL` to an existing `free_test_*` database as `postgres` on loopback port 5432. Each case creates, migrates and drops its own database and restricted worker role. The tier replays recorded model traffic offline and compares SQL history, snapshots and exports byte for byte. |
| `pnpm test:e2e` | Requires Docker and Playwright's browser. It runs the default browser suite, then the recovery, durable and `/free` base-path suites (Catalog coverage is in the default suite), each on its own test stack. Under `CI` every suite refuses a committed `test.only`. By default each removes any prior test stack of its own, creates isolated PostgreSQL and interactive mock-OIDC containers, migrates the test database, starts Studio on a test loopback port, and removes the stack and volumes afterward. Browser sign-in runs through that mock OIDC service; kei is a TypeScript stand-in speaking kei's workflow contract, and the default development stack is not used. |
| `pnpm test:service` | Creates its own PostgreSQL and mock-OIDC stack and starts the real Python API and DBOS worker. Exercises native conversion recovery and reuse, durable Article/Catalog controls, retained corrections after reload and export, deletion and garbage collection. Model responses are scripted by default. Ordinary PDF imports use PDFium and local RapidOCR. Leave `FREE_SCAN_MARKS` enabled for the raster-only Catalog check, which follows six OCR marks to Review. The tests that explicitly select a historical transcription method may download Docling weights on first use. Set both `FREE_REAL_EXTRACT_URL` and `FREE_REAL_EXTRACT_MODEL` for real-provider checks, including an Article table with CSV and Excel export and a nine-page Catalog with ordered records and Review links. The native unified Catalog checks (historical v9 and v13) also need `FREE_REAL_GLIFORMER_URL` for the fields server. Testing the separate Surya transcription service requires `FREE_REAL_OCR_URL` (the chat completions endpoint). To test reuse across projects, also set `FREE_REAL_OCR_REUSE_PDF` to an image-only, black-and-white scan. The workspace command then runs the Parsing Service's native service smoke (`tests/test_service_smoke.py`): a real worker on `PARSING_TEST_DATABASE_URL`, a generated born-digital PDF and no model server. |
| `pnpm test:all` | Runs typecheck, lint, the production build (`pnpm build`), unit, safety, PostgreSQL integration, `test:durable-replay`, E2E, and `test:service` sequentially. The caller must provide the Docker/browser prerequisites and three fresh PostgreSQL targets (the two Studio targets must be migrated) required by `test:postgres`. |
| `pnpm test:all:node` | Runs typecheck, lint, the production build, the Node unit tiers, safety, the `db`, `extraction` and `studio` PostgreSQL integration tiers, and E2E sequentially. It skips the Parsing Service and `test:service` tiers. Provide the Docker/browser prerequisites and two fresh, migrated PostgreSQL targets (`PROJECT_STORE_POSTGRES_URL` and `EXTRACTION_TEST_DATABASE_URL`). For Studio's DBOS checks, set `DATABASE_URL` equal to `EXTRACTION_TEST_DATABASE_URL`. Set `FREE_SKIP_PYTHON=1` to skip the extraction checks that use a Python worker. |
| `pnpm test:ci` | Requires `CI=true` and the fixed CI URLs `free_test_project_store` and `free_test_extraction` on PostgreSQL at `127.0.0.1:5432`. It also requires the fixed `free_test_parsing` URL unless `FREE_SKIP_PYTHON=1`; a parsing URL that is present is always validated. It requires `DATABASE_URL` to equal `EXTRACTION_TEST_DATABASE_URL`, migrates both Studio targets (a migration failure stops the run), then runs each step of `test:all:node` when `FREE_SKIP_PYTHON=1` and of `test:all` otherwise (GitHub's `verify` job). A failing step does not stop the later ones; a PASS/FAIL summary follows and the command fails if any step failed. |
| `pnpm test:live-model` | Studio checks model discovery and Schema Suggestion on `FREE_LIVE_VLLM_URL` (default `http://127.0.0.1:8002/v1`) serving `FREE_LIVE_VLLM_MODEL` (default `Qwen/Qwen3.8-27B-FP8`). The same model classifies chat messages (`api/_chat_intent.live.test.ts`, ADR 0034) and routes result corrections to value edits, another run, a template change or a clarification (`api/_result_correction.live.test.ts`, ADR 0043). Each suite prints its misreads and fails below its own accuracy threshold, respectively `FREE_CHAT_INTENT_MIN_ACCURACY` and `FREE_RESULT_ROUTE_MIN_ACCURACY` (both default to `0.8`). The Parsing Service also exercises the explicit Docling conversion path, which may download model weights. See the optional live checks below. |
| `pnpm test:system` | Requires Docker and `mkcert` (or an existing local certificate pair). It builds an isolated Compose project with a disposable PostgreSQL volume and scripted external extraction-model responses, then checks authentication, upload, Schema Suggestion, PDF reader admission and rejection of obsolete settings, durable Article completion, saved values and their box Evidence, whole-stack restart persistence, deletion and garbage collection over HTTPS. It does not write a correction. It removes its own project and volume afterward; the development stack and its database are outside this test's scope. |
| `pnpm typecheck` | Runs the workspace TypeScript checks without services or data mutation. |
| `pnpm lint` | Runs ESLint over Studio without services or data mutation. |

The following live checks skip when their inputs are absent.

- Studio also checks NuExtract Schema Suggestion when `FREE_LIVE_NUEXTRACT_URL`
  is set. `FREE_LIVE_NUEXTRACT_MODEL` defaults to `numind/NuExtract3-FP8`.
- The Parsing Service compares token counts with the served prompt counts
  using `FREE_REAL_EXTRACT_URL` and `FREE_REAL_EXTRACT_MODEL`.
- The unified Catalog check uses `KEI_EXTRACT_URL` for the instruction model.
  The deployment routing case also requires `KEI_NUEXTRACT_URL`.
- The GLiFormer and Granite Docling checks use `KEI_GLIFORMER_TEST_URL` and
  `KEI_GRANITE_DOCLING_URL` respectively. The hybrid check needs both an
  illustrated PDF at `KEI_HYBRID_PDF` and `KEI_HYBRID_OCR_URL`.

The extraction PostgreSQL tier also runs Python-backed durable lifecycle and
process-recovery checks unless `FREE_SKIP_PYTHON=1`. They require a built
`free-parsing_worker` image (or `DURABLE_TEST_WORKER_IMAGE` naming an
equivalent image), Docker and the guarded disposable PostgreSQL target. CI
builds `free-parsing_worker` and runs them.

`test:live-model` and `test:system` are intentionally excluded from the three
aggregates (`test:all`, `test:all:node`, and `test:ci`) because the former needs
an external model and the latter builds and restarts a full Docker stack. The
GitHub `verify` workflow runs `test:ci` on Linux only for pull requests into
`main` (the merge PRs from `dev`), pushes to `main` and `main`'s merge queue,
so the POSIX session-secret permission check is part of the required
deterministic gate. `dev` has no automatic CI: before review, run
`pnpm typecheck`, `pnpm lint` and `pnpm test:unit` locally, plus the tiers
your change touches.
