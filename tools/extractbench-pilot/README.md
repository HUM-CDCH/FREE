# ExtractBench pilot tools

These adapters prepare experimental OCR inputs for the pilot runner. They do
not register an ingestion model in FREE. Run the commands below from the
repository root after installing the locked Parsing Service environment.
The example uses a **development split**. Keep the corpus, labels, output,
manifests, deployment details and credentials out of version control. Give
the inference process only blind PDFs, schemas and preparation artifacts.
Keep labels in a separate environment until predictions are sealed.

For development runs of `infer_pilot.py` against a compatible server without
`/tokenize`, pass `--compatible-context-tokens` with its context size alongside
`--server` and `--model`. The server must accept seeded, schema-constrained
Chat Completions at `/v1/chat/completions` and return token usage. The run
records a conservative UTF-8 budget. Frozen and holdout runs retain exact tokenization.

## Prepare a development batch

Each case in `$CORPUS` has its own directory containing `input.pdf` and
`schema.json`. Use a fresh output directory for each arm. The following
example assumes an isolated Linux host with Docker Compose and a compatible
GPU for vLLM. The PP-StructureV3 CPU profile needs no GPU.

```bash
export CORPUS=/path/to/blind/corpus/dev
export OUT=/path/to/fresh/output
export PILOT=tools/extractbench-pilot
export PADDLEOCR_VL_MODEL=PaddlePaddle/PaddleOCR-VL-1.8
export PADDLEOCR_VL_REVISION=7ce6ff8e4aac449e61f6086641912161b09216ae
export PADDLE_DOCLAYOUT_MODEL=PP-DocLayoutV4
mkdir -p "$OUT"
docker compose -f compose.spark-paddleocr-vl.yaml --profile '*' config --quiet
```

Keep these exports for all Compose commands, including CPU-only runs and
`down`. Compose interpolates all services. Use one immutable 40-character
Hugging Face commit for weights, code, tokenizer and prep. The VL client
checks the served ID, model root and runtime version. The operator supplies
the revision since the served name alone cannot attest the loaded commit.
For 1.5, change all three exports together to `PaddlePaddle/PaddleOCR-VL-1.5`,
its own commit and `PP-DocLayoutV3`. The served name follows the model unless
`PADDLEOCR_VL_SERVED_NAME` is set.

On a unified-memory machine check host memory, swap and memory pressure
before each phase. Run one benchmark stack at a time. GPU allocations can
consume host memory outside container limits. The stack sets equal memory
and memory-plus-swap limits, disables automatic restarts and labels its own
containers for cleanup. Keep unrelated services untouched. Stop the benchmark
if headroom is insufficient.

### PP-StructureV3

On DGX Spark GB10 use CPU mode. The tested ARM64 cu132 wheel targeted
`sm_100` and failed on `sm_121`. The optional `pp-structurev3` GPU profile
requires compatible hardware and wheels. It accepts a custom
`PP_STRUCTUREV3_WHEEL_URL`. Keep Paddle dependencies in these containers.
The CPU profile uses a single thread and resizes text detection inputs to
a maximum side of 960 pixels to limit memory use. Mount readable inputs
and an output directory writable by container UID 10001.

```bash
mkdir "$OUT/pp"
docker compose -f compose.spark-paddleocr-vl.yaml --profile pp-structurev3-cpu run --build --rm \
  -v "$CORPUS:/data:ro" -v "$OUT/pp:/out" pp-structurev3-cpu \
  --input-dir /data --out-root /out --device cpu --cpu-threads 1 --dpi 250 \
  --lang en --layout-model PP-DocLayout_plus-L --summary-json /out/prep_summary.json
```

The recipe uses a digest of discovered model files unless an explicit
`--ocr-revision` or `PP_STRUCTUREV3_REVISION` is supplied. Inspect the active
model inventory before freezing. Rotation and unwarping are unsupported
because the adapter cannot map transformed boxes back to the original page.
Inconsistent cell grids lose cell boxes while retaining table text.

### PaddleOCR-VL

The layout service runs on CPU. The vLLM and layout ports are published on
loopback at 18084 and 18085. Use trusted local clients only. The vLLM server
accepts per-request image processor parameters. The defaults use 8,192
completion tokens and a repetition penalty of 1.05.

```bash
docker compose -f compose.spark-paddleocr-vl.yaml up -d --build --wait
for mode in layout layout-spotting; do
  uv run --project apps/parsing_service --no-sync python "$PILOT/prep_paddleocr_vl.py" \
    --corpus-dir "$CORPUS" --out-root "$OUT/$mode" --dpi 250 --mode "$mode" --concurrency 4
done
docker compose -f compose.spark-paddleocr-vl.yaml down
```

`layout` and `layout-spotting` skip individual image regions unless given
`--ocr-figures`. If no usable region remains, both modes read the entire
page, including a page containing only images.
`layout-spotting` (also `--spotting`) requests line positions and attempts to
locate uniquely matching table cells. Truncated secondary readings cannot
supply boxes. A region line whose returned box has no height or width keeps
its text and spans the region on that axis. Use
`--spotting-granularity segment` to group lines. Only `--mode spotting`
reads whole pages without layout detection and uses `--spotting-min-dim`.

The layout threshold defaults to 0.3. Earlier runs passed no threshold. On
the pages compared, that gave the same regions as `--layout-threshold 0.5`.
At thresholds below 0.5, prep runs layout once more at 0.5 if the page
has readable crops and a skipped image, text or table region scoring
below 0.5. With `--ocr-figures`, images are read directly and prep skips
this second pass.

- A skipped image can hide readable regions. Prep reads additional regions
  whose centers lie in those skipped images before padding and whose padded
  crops do not overlap existing readings. They occupy the image's position
  in reading order.
- A merged text or table region can clip the outer lines of smaller
  regions. When a low-scoring text or table region triggers recovery,
  each stricter text or table box must overlap a single best matching
  original region by more than half its own area to extend that crop.
  The original region must be low-scoring text or a low-scoring table.
  A stricter table may also extend a higher-scoring table.
  Matching uses unpadded regions. Expansion stops at neighbouring padded
  crops, preserves reading order and task, and cannot more than double
  the original crop area. Existing overlaps can grow, but separate crops
  stay separate. This does not add a recognition request.

The second pass adds layout time. Recovering hidden regions can add OCR
requests. If the extra layout request fails, prep keeps the initial
readings and marks the page incomplete.

A table that reaches the output token limit is read again in three horizontal
bands by default, each stored as its own crop and table. The reread requires
at least two bands and at least four pixels of crop height per band.
`--table-bands 0` disables it. If a band fails, or if the bands together
lose all the text of the first reading, prep keeps that reading and marks
the page incomplete. The token and time totals include discarded replies.

Stop the dedicated stack before running extraction, including after a prep failure.

Both adapters write `input.pdf`, `time.json`, `result/result.json` and
`result/pages/<n>.json` in each parse directory. `--skip-existing` requires
a complete matching v5 result, the requested recipe, the staged PDF and
consistent timing and page hashes. A mismatch fails unless `--overwrite`
explicitly permits replacement. Use a fresh directory to preserve earlier runs.

## Extract with precomputed OCR

Select `ARM=layout`, `layout-spotting` or `pp`. This example uses the 4A
extraction settings on development data. To compare against a historical
run, also verify identical input, schema and tokenizer hashes, served model
revision, generation options and effective extraction settings. Use a fresh
destination for each run.

```bash
export ARM=layout MARKS=off
export RUN="$OUT/run-$ARM-$MARKS"
python3 - <<'PY'
import json, os
from pathlib import Path

corpus, run = Path(os.environ["CORPUS"]), Path(os.environ["RUN"])
cases = [
    dict(case=doc.name, doc_dir=str(doc), dest_dir=str(run / doc.name))
    for doc in sorted(corpus.iterdir()) if doc.is_dir()
]
assert cases and all((Path(c["doc_dir"]) / f).is_file()
                     for c in cases for f in ("input.pdf", "schema.json"))
with run.with_suffix(".json").open("x", encoding="utf-8") as file:
    json.dump(cases, file, indent=2)
PY

ocr_model="$PADDLEOCR_VL_MODEL"
revision="$PADDLEOCR_VL_REVISION"
if [ "$ARM" = pp ]; then
  ocr_model=PaddlePaddle/PP-StructureV3
  revision=$(python3 - "$OUT/pp/prep_summary.json" <<'PY'
import json, sys
with open(sys.argv[1]) as file:
    rows = json.load(file)["results"]
assert rows and all(row["status"] == "success" for row in rows)
revision, = {row["ocr_revision"] for row in rows}
print(revision)
PY
  )
fi
uv run --project apps/parsing_service --no-sync python "$PILOT/infer_pilot.py" \
  --batch-manifest "$RUN.json" --prep-dir "$OUT/$ARM" \
  --server http://127.0.0.1:18080 --model Qwen/Qwen4-35B-A3B-FP8 \
  --ocr-model "$ocr_model" --ocr-revision "$revision" --scan-marks "$MARKS" \
  --adapter constraints --strategy article --form-layout spatial \
  --field-localization sections --row-blocks auto --chunks 8 \
  --seed 7412 --limit 10800 --reserve 120
```

For one case, use `--case`, `--doc-dir`, `--dest-dir` and the case's parse
directory as `--prep-dir`. Precomputed OCR is recorded as `warm_shared_prep`.
The runner validates the transcriber, model and requested revision before
extraction. It accepts native, Surya, hybrid and VLM parses and imported
RapidOCR results. Paddle recipes require v5 metadata, PDF coordinates,
runtime versions, matching DPI (250 unless `--ocr-dpi` is supplied) and
weight provenance. PP requires local weight hashes. VL requires a commit
SHA or local VLM weight hashes, plus a mode consistent with the layout cut.
The VL preparation CLI always requires the SHA.

The `constraints` and `routing` adapters remove empty object rows after
cleaning their children, up to the array's `minItems` limit. Zero and false
count as values. If the filtered prediction fails public schema validation,
the adapters keep the empty rows. Citations follow the remaining rows.
The `base` adapter skips this filter. `native.json` keeps the original
readings. Score all OCR arms with the same adapter version.

Both runners set `KEI_NO_DOTENV=1` to skip automatic dotenv discovery.
Run in a clean environment with `FREE_DESKTOP` unset. Both default to
`--scan-marks off` for the historical baseline. Use `--scan-marks on` for
a separate experiment with the service's local RapidOCR PP-OCRv6 small
reader on CPU. This leaves the selected transcription unchanged. The
`scan_marks_available` flag in each `run.json` records whether the local
reader is enabled. The worker verifies model files when reading a crop.
A failed read leaves the original box in place.
See the [service settings](../../apps/parsing_service/README.md#runtime)
for the service default and Desktop consent. Mixed batch summaries report
`mixed` for differing settings.

## Retrospective Article recovery

For a separate public retry on previously prepared documents, use
`recovery.recover` from this directory. Keep the two recovery modules out
of the frozen bundle. They require a trusted local vLLM server with a
32,768-token context, exact `/tokenize`, and structured JSON output
supporting `prefixItems` and `disable_any_whitespace`. Package the full
service source, including `kie/vision/desktop_rapidocr.json`, with its
locked RapidOCR dependencies. The runner imports the value-mark
dependencies before inference. The usual pilot, Desktop and durable
workers keep their existing settings.

```python
from recovery import recover

outcome = recover(
    prepared_directory,
    fresh_case_directory,
    load=validate_and_project,
    model=model,
    url=chat_completions_url,
    limit=limit_seconds,
    prep=measured_preparation_seconds,
)
```

The caller supplies a zero-argument function that checks input, schema,
preparation and timing hashes and returns the document Article request,
projected evidence and loaded result. Validation runs inside the clock.
Charge the measured preparation against the original per-document limit.
The last 23 seconds are reserved for draining completed calls and writing
the result. Start each measured attempt in a new private directory.

- Each successful JSON object is atomically saved under `replies/` by
  local call identity, including the duplicate ordinal. These files can
  contain source data. Keep them private. They are intermediate model
  answers without final schema validation or citation checks. The local
  scheduler replays answers in memory within the attempt. A fresh attempt
  never reads another attempt's replies.
- For automatic Article windows the planning target is 8,192 tokens when
  a top-level array has at least eight child fields and 12,288 otherwise.
  Allow room for prompt overhead and evidence. The target only affects
  partitioning. The served context still determines generation capacity.
- Flat object rows with at least three columns use column order on the
  wire. Arbitration pairs use fixed-width arrays. The tokenizer sees the
  same instructions as generation. The client restores named fields before
  assembly and verification.
- Evidence requests and replies keep the service's own format. An earlier
  version wrote each group of evidence labels as one array. In a single
  exploratory run on nine documents, that lowered the share of correct
  values with the right box from 72% to 53%.
- `run.json` reports the attempt. Score only an in-budget `native.json`
  with status `complete` or `partial`. Incomplete preparations stay partial.
  Keep a separate count of public schema failures and retain missing cases
  in the denominator.

## Frozen runs and offline scoring

Use a clean checkout. Stage the eleven frozen pilot Python scripts from this
directory into a **fresh** `artifacts/extractbench-pilot/` before hashing.
Keep earlier manifests and run inputs immutable. Use
`harness.build_freeze_manifest(..., manifest_version=4)` explicitly with the
calibration, input hashes, runtime revisions, retry policy, control provenance,
`predecessor_freeze_manifest` and `predecessor_freeze_sha256`. Each arm
needs `max_prep_workers` and `scan_marks`. Pin `scan_marks_available` to
require a specific availability. Paddle candidates use `warm_shared_prep`,
one prep worker, explicit `ocr_model` and `ocr_revision`, and optionally
`ocr_dpi` (default 250) and VL `ocr_mode` (default `layout`).
Frozen VL runs check the precomputed recipe before inference and record
the settings in `run.json` under `pre.ocr_vl` for the scorer. They expect
`text_rules` 6 and, in layout modes, `layout_threshold` 0.3, `table_bands` 3,
`ocr_figures` false and `crop_padding_px` 0. The last two settings affect
image recovery and are checked only from text rules version 5 onward.
To freeze a different setting, include the override in the candidate's
`ocr_vl` object, for example `{"table_bands": 0}`. Regenerate older inputs
that lack these settings. For development runs, compare recipes across
the batch before attributing a score change to the extraction code.

New version 4 manifests hash the four Paddle modules, `kei_exp/files.py`,
the shared OCR reader (`kie/local_ocr.py`), its worker (`kie/vision/rapid.py`)
and `kie/vision/desktop_rapidocr.json` in addition to earlier runtime files.
Evaluation hashes cover `harness.py` and
`historical_rescore.py` separately. Use the staged runner with `--frozen`
and its matching manifest for holdout. Earlier freezes will fail live
verification when source hashes differ. Only the offline `test6` scorer
supports `--allow-historical-freeze` for preserved runs.

In the isolated scorer environment install `run-llama/ExtractBench` at
`09a83a2f010123c9f4b34d89520a625f2c1b8308`. Supply `CORPUS_MANIFEST.json`
and `score/dev/<case>.pdf` and `score/dev/<case>.test.json` under the pilot
root. Set `RUN` to the sealed arm and `CONTROL` to its evaluated control.

```bash
python tools/extractbench-pilot/harness.py --mode pilot --split dev \
  --pilot-root /path/to/scoring/pilot --run-dir "$RUN" \
  --control-json "$CONTROL" --out "$RUN-eval.json"
```

Compare per-case Value, Page and Grounded F1 alongside prep and inference
time. For an explicit unfrozen development ablation only, use
`--allow-scan-marks-change` to compare marks on and off. A change of cache
mode or comparison of an unfrozen candidate against a frozen baseline
requires its own explicit exception. Keep these exceptions off for holdout.

## Recover required fields in a separate development arm

For an unfrozen comparison, `recover_required.py` can reread missing required
fields after projection. This optional pass has its own inference cost. Keep
the original predictions, completion status and timing. It is outside the
frozen runner and the service.

Build a blind JSON bundle per PDF with these keys.

- `schema` holds the original public JSON Schema.
- `prediction` holds the adapter output with `extracted_data` and `field_citations`.
- `pages` is a list of page strings in PDF order. Preserve empty pages and
  line breaks. Use, for example, UTF-8 output of `pdftotext -layout` split
  on form feeds without the final separator, or the verified OCR segment
  texts joined with newlines per page for an image-only document.

Verify PDF and schema hashes, preparation identity, page count and prediction
hash against the same case before building each bundle. Run with only blind
inputs and a trusted vLLM server. Use the benchmark dependency group.

```sh
python tools/extractbench-pilot/recover_required.py \
  --input "$BUNDLE" --output "$FRESH_RESULT" --server "$SERVER" --model "$MODEL"
```

The request includes numbered lines from the document edges and around
matching field labels. Each required field gets a turn in the selection.
The pass supports direct object properties with string, integer and number
leaves. It can rebuild a missing required object from printed children.
It skips valid predictions and leaves populated values and arrays intact.
It checks each quote against the specified line after folding whitespace.
Numeric fields support plain decimal notation with optional comma thousands
separators. A new citation records the page without guessing a box. A quote
match alone cannot establish that the model selected the right column.

The output keeps the input hash, private request and response trace,
`accepted` flag and resulting `prediction`. Unsupported or incomplete
repairs retain the original prediction. A transport or token count failure
aborts the run. Seal the predictions before scoring. Include unchanged
cases in both arms and report schema validity separately from completion
and accuracy.

## Add boxes to a saved development prediction

`ground_prediction.py` processes **one PDF offline**. It locates printed
values on the physical pages already cited by the prediction. It preserves
the extraction, citation order, paths, pages and existing boxes. It writes
a separate development result. FREE's stored Evidence and the original
prediction remain unchanged.

Use the locked Parsing Service environment. Mount only the blind document
directory (`input.pdf` and `schema.json`) and the parent case read-only.
Keep labels and other runs outside the process. Choose a new private output
directory outside both inputs. Process one case at a time.

For an unfrozen `infer_pilot.py` case, set `CASE_RUN` to the directory
containing `run.json` and `prediction.json`. Set `PREDICTION_SHA256` to the
SHA-256 of the original prediction file recorded for this case when it was
saved. The service pilot records hashes of the PDF and schema in `run.json`
but does not pin the prediction itself.

```sh
umask 077
uv run --project apps/parsing_service --no-sync python tools/extractbench-pilot/ground_prediction.py \
  --document "$BLIND_CASE" --input "$CASE_RUN" --prediction-sha256 "$PREDICTION_SHA256" \
  --output "$FRESH_CASE"
```

A first-stage visual prediction uses `sealed.json` and `<key>.json.gz`
in place of those two files. Omit `--prediction-sha256` for this layout.
The seal identifies the document by integer `id`, raw PDF and schema
digests (`x` and `schema`), prediction digest (`key`), `status` and elapsed
`duration` in seconds. The key hashes the uncompressed prediction as
compact, key-sorted UTF-8 JSON with Unicode characters left unescaped.
Keep the original metadata and its hash with the private evaluation record.

The default uses PDF text. It skips nonpainting glyphs and text objects
with an explicit clipping path reported by PDFium. Add `--ocr` for a
local RapidOCR pass on cited pages with missing text. The CPU reader
receives a grayscale render with a maximum edge of 2,550 pixels. Each
call has at most 45 seconds within the remaining document budget.
A failed or late read aborts the replay. A disabled reader or an empty
read leaves missing boxes unresolved. Numeric matches use a decimal
point and optional comma thousands separators. The check for conflicting
printed amounts also considers a decimal comma and dot thousands separators,
including for amounts stored as strings. This extra interpretation can
only prevent an OCR retry. It cannot establish a numeric match.

Repeated matches require a unique printing on the same line as a sibling
in that row. A tie stays unresolved. Nulls, booleans and generated page
indices are skipped. A box is a location candidate. The replay cannot
rule out overlaid content or establish that the original reading is correct.

A successful service-pilot replay writes `prediction.json` and
`grounding.json`. A successful visual replay writes a new compressed
prediction and `sealed.json`. Both retain the parent digest and add the
replay time to the original duration. The budget is 30 minutes per document,
or the parent's smaller service-pilot limit. The final metadata file marks
completion. Discard any directory without it. The `methods` array records
the requested OCR pass (`["rapidocr"]` or `[]`). `evidence.json.gz` lists the
method for each citation in order (`existing`, `pdf`, `rapidocr` or
`unresolved`). Boxes are normalized `[left, top, width, height]` relative
to the displayed crop, with the origin at top left. Keep outputs private.
Report replay and original results separately and retain every failed case
in the denominator.
