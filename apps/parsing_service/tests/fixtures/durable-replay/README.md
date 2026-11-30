# Durable extraction replay

Run `pnpm test:durable-replay` from the repository root with the locked Node and Parsing Service dependencies installed. Set `PARSING_TEST_DATABASE_URL` to an existing disposable PostgreSQL 17 maintenance database named `free_test_*`, using the PostgreSQL test account on loopback port 5432. Each case gets its own fresh database, application migrations and restricted worker role. The test drops that database and role on exit.

To run one case, use `pnpm --filter parsing-service test:durable-replay tests/fixtures/durable-replay/native-report`. The default command runs the six cases named in `inputs.json`. A missing capture fails the suite. All six extractions were admitted and recorded on 2026-11-29 UTC at FREE commit `aa787a1921f98fdc734d88b9af0a248913dfcb97`. The merged publication code produces 23 snapshot versions and 69 export files. The [publication comparison](final-publication.md) traces each version to the original capture. The corpus occupies 1,951,551 bytes, including this README, the publication comparison and the shared manifest. The existing eight-page PDF is referenced in place.

| Case | Extraction and source | Fields calls | Reasoning calls | Tokenizer probes | Model seconds | Snapshot versions | Fixture bytes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| native-report | Article · eight-page native report | 1 | 1 | 8 | 5.77 | 3 | 82,362 |
| article-small | Article · pilot survey | 1 | 1 | 8 | 14.70 | 3 | 132,167 |
| article-long | Article · contradictory pilot survey | 1 | 1 | 8 | 15.02 | 3 | 292,285 |
| catalog-cross-page | Catalog · two columns and a cross-page entry | 4 | 2 | 62 | 31.20 | 5 | 333,312 |
| long-contradiction | Article · repeated entries and contradictions | 1 | 1 | 8 | 35.07 | 3 | 476,281 |
| scan | Catalog · three-page raster scan | 5 | 2 | 73 | 38.72 | 6 | 563,643 |

Model seconds measure extraction chat requests through receipt of their reply. Tokenizer probes and conversion time are counted separately. The five native cases reuse their original representation bytes. Studio converted the raster scan through Surya in 9.91 seconds and recorded 14,239 input and 5,556 output tokens. Its extraction tape also contains 28 Tesseract crop readings used to locate values on the page.

## Routes and revisions

The six effective selections all resolve fields to `fields.invalid` (NuExtract) and reasoning to `instruction.invalid` (Qwen). The scan’s conversion parameters use the public alias `ocr.invalid`. These are fixture aliases. Capture used the evaluation relays to the shared model servers. Production also offers GLiFormer as an optional fields backend. The evaluation stack has no GLiFormer relay, and none of these six selections requests it. The replay scheduler records a single in-flight call.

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

1. From `apps/parsing_service`, run `python -m experiments.durable_replay.admit --base "$STUDIO" prepare --case "$NAME" --pdf "$PDF" --schema "$SCHEMA" --strategy "$STRATEGY" --state "$STATE"`. Add `--require-ocr` for the scan. This creates a project and schema revision, uploads the PDF and verifies the completed representation against the input hash. For a development certificate on loopback, pass `--insecure-loopback` before the command.
2. Hold the evaluation worker before running `python -m experiments.durable_replay.admit --base "$STUDIO" admit --state "$STATE"`. Studio creates the extraction through its ordinary single-document endpoint. Run `admission.sql` using `psql -XqAt -v ON_ERROR_STOP=1` with the extraction ID, internal synthetic owner ID and PDF digest in the variables `extraction`, `owner` and `source_hash`. Save the JSON to `$CASE/admission.json`. The query checks the untouched admission and emits fixed public mock claims.
3. In the evaluation worker environment run `python -m experiments.durable_replay.record "$CASE"`. Start with unused output paths for `effective.json`, `steps.json`, `transport.json` and `transport/`. The recorder resolves effective settings using fixed public endpoint aliases and forwards the actual requests through the evaluation model connection. It prints the real elapsed times separately. Resume the evaluation worker after capture.
4. Run `snapshots.sql` and `history.sql` with the same extraction variable, PG client encoding UTF-8 and time zone UTC. Keep their output under `reference/` as `snapshots.jsonl.gz` and `history.json.gz`. Copy the pinned canonical ZIP, verified Parsing Service manifest and page bytes. Keep the selected conversion parameters with a fixed URL alias in `parsing/params.json`. The replay creates the worker's expected run directory from those files and the sealed PDF.
5. Run the shared `export.ts capture PIN.json "$CASE/reference"` with the evaluation Studio dependencies and repository root. The pin contains `ownerId`, `extractionId`, `sourceSha256` and `sourceName`. Save the resulting `cuts.json` and the exact three files per snapshot version. Update the input pins after reviewing the captured files.

## Byte contract

The test restores the admission’s allowlisted tables and initial historical-coverage plan. Under the restricted PostgreSQL role, the worker resolves the admission’s first-run selection against a registry built with the two captured model IDs and public endpoint aliases. Replay compares the resulting SQL selection, including its digest, with `effective.json`. The worker then plans, invokes, publishes and acknowledges using that pinned selection. The planner consumes an ordered tape of prepared HTTP entity bytes, including tokenizer fingerprints, candidate sizes and streamed replies. A recorded digest names each compressed payload under `transport/`. The transport checks the request bytes, reply digest and consumption count. Offline Python network attempts fail. SQL histories containing descriptors, finalized inputs, checkpoints, failures and staged token signals are comparison outputs.

The serial scheduler checks the production dispatch role for every pending capture and records each plan, invocation, priority and final publication. It fixes Catalog concurrency at one. DBOS child scheduling and recovery run in the separate worker tests. Admission UUIDs come from the captured rows. Planner UUIDs derive from the recorded namespace and counter. Extraction clocks advance in 1/1024-second increments from a fixed epoch, independent of PostgreSQL lease heartbeats. The tape resets tokenizer and OCR caches and checks the clock and UUID call counts. Scanned value-mark crop readings, when encountered, are keyed by pixel content. Physical page geometry, parser generation and conversion time come from the stored representation.

Snapshot bytes are PG17 UTF-8 `to_jsonb(s)::text` for every complete row, ordered by version, with one LF after each row. PostgreSQL produces the JSONB text and numeric formatting. Exports use Studio’s normal paginated reader and default export choices after completion. Every cut names its snapshot, decision version zero and assessment version zero. JSON and workbook timestamps use 2025-01-02 03:04:06 UTC, including the local and central ZIP headers. The normal writers produce the JSON, CSV and XLSX bytes compared with `cmp`.

Run the routing, missing-role and one-byte export mutations from `apps/parsing_service` with `uv run --no-sync python -m pytest -q experiments/durable_replay/test_replay.py`, using the same disposable PostgreSQL 17 target.

To check a transport digest, take a copy of a case with the same directory name and relative PDF path. Find the first `/v1/chat/completions` event in `transport.json`, decompress the blob named by its `reply`, change one byte and recompress it under the same name. Run the single-case command on the copy. The error identifies the exchange and expected reply digest.
