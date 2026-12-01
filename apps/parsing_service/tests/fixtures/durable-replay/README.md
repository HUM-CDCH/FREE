# Durable extraction replay

Run `pnpm test:durable-replay` from the repository root with the locked Node and Parsing Service dependencies installed. Set `PARSING_TEST_DATABASE_URL` to an existing disposable PostgreSQL 17 maintenance database named `free_test_*`, using the PostgreSQL test account on loopback port 5432. Each case gets its own fresh database, application migrations and restricted worker role. The test drops that database and role on exit.

To run one case, use `pnpm --filter parsing-service test:durable-replay tests/fixtures/durable-replay/native-report`. The default command runs the six cases named in `inputs.json`. A missing capture fails the suite. The original six extractions were admitted and recorded on 2026-11-29 UTC at FREE commit `aa787a1921f98fdc734d88b9af0a248913dfcb97`. The merged publication code produces 23 snapshot versions and 69 export files. The [publication comparison](final-publication.md) traces each version to the original capture. Fixture sizes in the table describe the corpus before the defaults 13 refresh. Both Catalog admissions now pin defaults 13. Their effective
configurations, PG17 snapshots and history were regenerated using the original transport and parsing bytes.
Neither Catalog issued a verifier call. Every versioned export and cut still matches the original. The existing eight-page PDF is referenced in place.

| Case | Extraction and source | Fields calls | Reasoning calls | Tokenizer probes | Model seconds | Snapshot versions | Fixture bytes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| native-report | Article · eight-page native report | 1 | 1 | 8 | 5.77 | 3 | 82,488 |
| article-small | Article · pilot survey | 1 | 1 | 8 | 14.70 | 3 | 132,293 |
| article-long | Article · contradictory pilot survey | 1 | 1 | 8 | 15.02 | 3 | 292,411 |
| catalog-cross-page | Catalog · two columns and a cross-page entry | 4 | 2 | 62 | 31.20 | 5 | 333,438 |
| long-contradiction | Article · repeated entries and contradictions | 1 | 1 | 8 | 35.07 | 3 | 476,407 |
| scan | Catalog · three-page raster scan | 5 | 2 | 73 | 38.72 | 6 | 563,769 |

Model seconds measure extraction chat requests through receipt of their reply. Tokenizer probes and conversion time are counted separately. The five native cases reuse their original representation bytes. Studio converted the raster scan through Surya in 9.91 seconds and recorded 14,239 input and 5,556 output tokens. Its extraction tape also contains 28 Tesseract crop readings used to locate values on the page.

## Routes and revisions

The six effective selections all resolve fields to `fields.invalid` (NuExtract) and reasoning to `instruction.invalid` (Qwen). The scan’s conversion parameters use the public alias `ocr.invalid`. These are fixture aliases. Capture used the evaluation relays to the shared model servers. Production also offers GLiFormer as an optional fields backend. The evaluation stack has no GLiFormer relay, and none of these six selections requests it.

| Role | Served model | vLLM | Context tokens | Revision pinned in the FREE deployment overlays |
| --- | --- | --- | ---: | --- |
| Fields | `numind/NuExtract3-FP8` | 0.30.0 | 32,768 | `d88964bad5ba47333cb721b351e19045ee6a6fc0` (default, configurable) |
| Reasoning | `nvidia/Qwen3.8-27B-NVFP4` | 0.31.0 | 32,768 | `482ca0f3832238542f8f5295dde86b5f22711d80` |
| OCR | `datalab-to/surya-ocr-2` | 0.31.0 | 24,576 | `3b3d4cdf88d6928b0acdc75181b13206ea67c4a3` |

The revision column comes from `compose.gpu.yaml` and `compose.nvfp4.yaml` at the capture commit. The serving APIs reported model IDs, context limits and vLLM versions. They exposed no loaded weight or tokenizer commit. The tapes pin the actual tokenizer requests and responses. The scan manifest records the deployment’s OCR revision `surya-ocr-2-mtp2-vllm-0.31.0-image-bbe704505570` and the client package `surya-ocr==0.22.1`.

## Inputs and capture

The original eight-page PDF lives one directory above this corpus. The generator validated each of the other five PDFs against its truth file and PDFium page geometry. The scan also retains the native PDF used to validate the placement of each printed value before rasterization. `inputs.json` records the generator configuration and dependency hashes, the selected schema for each PDF and the SHA-256 pins. To regenerate the benchmark inputs, run from `apps/parsing_service` in a fresh output directory with the benchmark dependency group installed.

```sh
uv run --no-sync python -m experiments.synthetic_pdf generate experiments/synthetic_pdf/pilot.json "$OUT/pilot"
uv run --no-sync python -m experiments.synthetic_pdf validate "$OUT/pilot"
uv run --no-sync python -m experiments.synthetic_pdf generate experiments/synthetic_pdf/stress.example.json "$OUT/stress"
uv run --no-sync python -m experiments.synthetic_pdf validate "$OUT/stress"
```

Capture one case at a time in an isolated evaluation deployment using a synthetic mock OIDC account. Use a fresh state file for a new preparation and keep it for retries. The capture utilities live in `experiments/durable_replay`. Before conversion and each admission, check GPU utilization and read running and waiting counts through each evaluation relay. Wait for the queues to drain. Select NuExtract for fields and the instruction model for reasoning on the synthetic account for admission. Restore its previous selection after Studio has pinned the method.

Run the following commands in Bash on the evaluation host, from the repository root, with the same Compose project, overlays and environment used to start that deployment. For a local development stack this includes its `FREE_SESSION_SECRET`. Set `STUDIO` to its mock-login HTTPS base URL, `NAME` and `STRATEGY` to the case and its `ARTICLE` or `CATALOG` strategy, and `PDF`, `SCHEMA`, `STATE` and `CASE` to absolute host paths. Use a fresh scratch directory named for the case. These commands use `jq` to read the prepared identities.

```bash
set -euo pipefail
tools="$PWD/apps/parsing_service/experiments/durable_replay"
mkdir -p "$CASE/reference"
admit() (
  cd apps/parsing_service
  python -m experiments.durable_replay.admit --base "$STUDIO" "$@"
)
ocr=()
if [[ $NAME == scan ]]; then ocr+=(--require-ocr); fi
admit prepare --case "$NAME" --pdf "$PDF" --schema "$SCHEMA" \
  --strategy "$STRATEGY" --state "$STATE" "${ocr[@]}"
docker compose stop parsing_worker
admit admit --state "$STATE"
```

For a development certificate on loopback, add `--insecure-loopback` after `"$STUDIO"` in the helper. Preparation creates the project and schema, uploads the PDF and checks the completed representation. Stopping the worker before admission leaves the new attempt queued for the recorder. Read the untouched admission with the evaluation Studio role.

```bash
id=$(jq -r .extraction "$STATE")
query() {  # set QUERY_ROLE=postgres for history.sql: free_studio may not read reviewTokenStage
  docker compose exec -T -e PGCLIENTENCODING=UTF8 -e PGTZ=UTC -e PGOPTIONS='-c default_transaction_read_only=on' db \
    psql -XqAt -U "${QUERY_ROLE:-free_studio}" -d free -v ON_ERROR_STOP=1 -v extraction="$id" "$@"
}
query -v owner="$(jq -r .owner "$STATE")" -v source_hash="$(jq -r .source_hash "$STATE")" \
  < "$tools/admission.sql" > "$CASE/admission.json"
```

The stock worker image contains the worker code. Mount the recorder module read-only and the case directory writable. This one-off process inherits the worker’s `KEI_SYSTEM_DATABASE_URL` (the restricted `kei` login), run volume at `/app/runs`, and evaluation model routes from the active Compose overlays. Start with unused recorder output paths. The recorder prints model timings separately.

```bash
docker compose run --rm --no-deps -T \
  -v "$tools:/app/experiments/durable_replay:ro" -v "$CASE:/case" \
  parsing_worker python -m experiments.durable_replay.record /case
docker compose start parsing_worker
query < "$tools/snapshots.sql" | gzip -n > "$CASE/reference/snapshots.jsonl.gz"
QUERY_ROLE=postgres query < "$tools/history.sql" | gzip -n > "$CASE/reference/history.json.gz"
```

Copy the pinned canonical ZIP, verified Parsing Service manifest and page bytes. Keep the selected conversion parameters with a fixed URL alias in `parsing/params.json`. For exports, derive the owner, Extraction and source identity from the same admission. Launch `tsx` in the stock Studio service with its workspace dependencies and its `DATABASE_URL` for `free_studio`.

```bash
jq '{ownerId: .["public.researcherAccount"][0].id, extractionId: .["public.extraction"][0].id,
     sourceSha256: .["public.sourceDocument"][0].contentSha256, sourceName: .["public.sourceDocument"][0].originalName}' \
  "$CASE/admission.json" > "$CASE/export-pin.json"
docker compose run --rm --no-deps -T --entrypoint pnpm \
  -v "$tools/export.ts:/capture/export.ts:ro" -v "$CASE:/case" \
  -e M0_REPLAY_ROOT=/workspace studio --filter studio exec tsx \
  /capture/export.ts capture /case/export-pin.json /case/reference
```

Keep `cuts.json` and the three export files for each snapshot in `reference/`. The temporary export pin and preparation state stay in scratch. Update the corpus input pins after reviewing the captured files.

## Byte contract

The test restores the admission’s allowlisted tables and initial historical-coverage plan. Each case’s `deployment.json` supplies the vLLM model IDs and shared request timeout to the production registry. For the six original captures we derived these inputs from each admission’s selected model keys and its own `effective.json`. A new recording saves the deployment inputs directly. The worker’s first plan resolves the admission under the restricted PostgreSQL role and uses the returned request and router. Replay compares the resulting SQL selection and digest with `effective.json`.

The worker’s dispatch loop handles boundaries and admits up to one child per role at a time. The harness completes one child per wait, in start order. Replay checks the sequence of plans and child starts against `steps.json` and each pending capture’s role against its recorded SQL descriptor. Separate worker tests exercise DBOS scheduling and recovery.

The tape checks every prepared HTTP request and its ordered reply against the payloads in `transport/`, including tokenizer probes and streamed replies. Replay checks complete consumption and rejects network access by Python clients. SQL histories containing descriptors, finalized inputs, checkpoints, failures and staged token signals are comparison outputs.

Admission UUIDs come from the captured rows. Planner UUIDs derive from the recorded namespace and counter. Extraction clocks advance in 1/1024-second increments from a fixed epoch, independent of PostgreSQL lease heartbeats. The tape resets tokenizer and OCR caches and checks the clock and UUID call counts. Scanned value-mark crop readings, when encountered, are keyed by pixel content. Physical page geometry, parser generation and conversion time come from the stored representation.

Snapshot bytes are PG17 UTF-8 `to_jsonb(s)::text` for every complete row, ordered by version, with one LF after each row. PostgreSQL produces the JSONB text and numeric formatting. Exports use Studio’s normal paginated reader and default export choices after completion. Every cut names its snapshot, decision version zero and assessment version zero. JSON and workbook timestamps use 2025-01-02 03:04:06 UTC, including the local and central ZIP headers. The normal writers produce the JSON, CSV and XLSX bytes compared with `cmp`.

Run the replay mutations and recorder checks from `apps/parsing_service` with `uv run --no-sync python -m pytest -q -k durable_replay` using the same disposable PostgreSQL 17 target. Normal pytest discovery includes these checks.

To check a transport digest, take a copy of a case with the same directory name and relative PDF path. Find the first `/v1/chat/completions` event in `transport.json`, decompress the blob named by its `reply`, change one byte and recompress it under the same name. Run the single-case command on the copy. The error identifies the exchange and expected reply digest.
