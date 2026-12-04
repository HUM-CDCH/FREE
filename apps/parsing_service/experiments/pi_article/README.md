# Pi Article pilot

Run this opt-in experiment from `apps/parsing_service` with the locked Python and
Node dependencies. Set `PARSING_TEST_DATABASE_URL` to an existing PostgreSQL 17
`free_test_*` database as `postgres` on loopback port 5432. The existing guarded
fixture creates and migrates a fresh database and restricted worker role for each
run. Admission commits one initial document-scoped Article selection and attempt;
repeating it returns the same identities. Studio still admits the reference
Article and Catalog methods.

## Ingest the pilot document

The US National Science Foundation's public inspection copy of *Sunshine Act
Meetings* is a complete one-page source. The typeset Federal Register page is a
separate document with its own digest and layout. The command below exercises
real conversion, the HTTP result API and verification of every published page.
It retains the immutable run for extraction. Keep the output directory outside
the repository. Pytest creates its working directory under the new directory.
[Public inspection PDF](https://public-inspection.federalregister.gov/2024-04947.pdf)

```bash
pilot_dir=$(mktemp -d)
curl -fsSL https://public-inspection.federalregister.gov/2024-04947.pdf -o "$pilot_dir/notice.pdf"
echo "664605f5cad3bc2f721505aa49fa0d8163417371f0f69292874e43ac7e35b8c6  $pilot_dir/notice.pdf" | sha256sum --check
KEI_SMOKE_PDF="$pilot_dir/notice.pdf" uv run --no-sync pytest -q -o 'addopts=' \
  tests/test_service_smoke.py --basetemp="$pilot_dir/ingestion"
run_dir=$(dirname "$(find "$pilot_dir/ingestion" -path '*/runs/run-*/input.pdf' -print -quit)")
```

The durable worker opens the admitted run through the production run directory.
Retain its original `params.json`, `input.pdf` and complete verified `result/` together.
A detached page archive can support offline reading. To run extraction on it,
use the production admission steps for the same input PDF, restore the verified
page files and recheck the complete generation and digest before starting inference.

## Run the application recovery gate

Supply an approved, already-running vLLM or Ollama OpenAI-compatible endpoint and
its served model ID. Pi's native provider handles inference, retries and
compaction. The server must support that model's tool calling and advertise at
least the selected context (32768 tokens by default). Endpoint forwarding and
server configuration belong to the deployment; the worker does not inspect
containers, SSH credentials, chat templates or tokenizer files.

```bash
uv run --no-sync python -m experiments.pi_article.pilot \
  --gate article --backend vllm --endpoint "${MODEL_ENDPOINT:?set the approved chat/completions URL}" \
  --model "${MODEL_TAG:?set the served tag}" --run "$run_dir" \
  --schema experiments/pi_article/notice.schema.json \
  --expect 'Sunshine Act Meetings' --output "$pilot_dir/title"
```

Use a fresh private output directory. `--expect` is required for the Article gate;
for a multi-field schema also supply `--expect-field`. The expected printed
reading is recorded before contacting the provider and never enters the model
prompt. The gate checks its canonical Unicode ranges, retained typed value,
producer Evidence, Review projection and deterministic JSON export.

The worker is killed after a nonempty application snapshot commits and before Pi
receives that tool result. DBOS recovers the same attempt without changing the
lease timestamps. The gate succeeds only after completion, recovery and matching
Review/export evidence. HTTP inference may repeat. The test makes no assertion
about one physical request or a byte-identical transcript. Native provider and
process tests separately cover tool dispatch, compaction, interrupted journals,
partial Retry and Pause draining.

`report.json` records the selection, source digest, terminal state, recovery and
matching value counts. `private-grounded-values.json` and worker logs can contain
source text. Share aggregate observations separately. `--gate diagnostic` omits
the injected crash and records the model's terminal status without claiming that
the Article acceptance gate passed. Its default 600-second limit is a harness
deadline, not a new product timeout.

## Analyze archived comparisons

`comparison.py` is an offline scorer for archived development observations. It
never patches product tools or runs alternate inference clients. The former
`--comparison`, single-item/explicit-value ablations, turn-capture gate and
request-attestation broker have been removed from the executable pilot. Historical
cells and their original pins remain readable; their metrics do not verify the
native runtime.

```sh
python -m experiments.pi_article.comparison RUN GOLD.json REPORT.json article/private-cell.json pi/private-cell.json
```

List-leaf recall respects declared identities and reference multiplicity. First
useful value is the first persisted snapshot containing a gold-matched claim.
Semantic support still requires independent judgments; missing telemetry is
unknown. This scorer has no automatic promotion gate.

### Registered occurrence and equivalence-class scoring

The registered mode reproduces the per-case metrics from private inputs on disk.
Run it after inference from `apps/parsing_service`, using the frozen matrix, schema,
reference and cells. The output path must be fresh. For the historical development
study, the two list fields use pooled prior LLM adjudications. The structured
technical case uses a separate pre-inference transcription with canonical cell
and range addresses. Neither reference provides expert semantic judgments.

```sh
python -m experiments.pi_article.comparison RUN GOLD.json REPORT.json \
  article/private-cell.json pi/private-cell.json \
  --case CASE --registration MATRIX.json --rubric RUBRIC.json --schema SCHEMA.json
```

The matrix declares `commit`, `schedule` as `[case, arm]` pairs, `context`,
`maxAttempts`, `temperature`, `thinking`, `timeoutSeconds` and `inputs[case]` with
`source` (canonical digest), `schema` and `gold` (SHA-256 of exact file bytes).
The scorer also compares the schema parsed by the worker and its selection pins.
New registered cells must record the requested commit and a clean checkout before
and after extraction, including untracked files under the Parsing Service, Studio,
packages, scripts and root dependency configuration. Unrelated paths stay outside
the check. The ordinary pilot can run without Git. The original development matrix
predates this observation. Its precise registration file has SHA-256
`c9a875fb96bce767203e915d27a15111e0cf66d20247fb65dac0045a94c0757a`.
Only those archived cells may derive the deadline and code identity from the
registration. The report marks them `legacy-registration-only`.
The methods apply their native completion caps within
the common per-cell deadline, request limit and serving context.

For `kind: occurrences`, provide `provenance`, the ordered `rowPath` and the
`rowIdentity` property in the rubric. Optional `groups` map category names to
arrays of exact leaf paths. Gold contains one `record`, `sourceGeneration`,
`sourceDigest` and `readings`. Each reading contains its typed `value`, absolute
path from the record root, and ordered `anchors` with `segment`, Unicode
`start`/`end` and optional `cell`. Identical values in different rows have
distinct paths. The first instance of a predicted row ID aligns to its gold
row. Additional instances count as duplicates. A row is complete only when
all its expected leaves match. Precision excludes nulls from its denominator.
A derivation earns ordered evidence credit when the linked span sequence begins
with its expected operand addresses in order. Additional incorrect evidence is
counted separately.

For `kind: classes`, provide `provenance` and `fields`. Each gold candidate has a
`field`, `text`, `verdict` and optional `class`. Each class has an `id`, `field`
and `text`. A historical projection pins its original adjudication with
`originalReferenceDigest`. Supply that file with `--class-reference`.
This mode uses the study's NFKC, dash, case, whitespace and punctuation
normalization. A second known class occurrence counts as a duplicate.
Unjudged new predictions count provisionally against precision and remain
identifiable in `fp_unjudged`. UNSURE readings are reported separately.
A linked literal is lexical evidence. The expert occurrence field stays unknown.

The report scores the final artifact and the latest durably retained values
separately. Missing outputs produce null scores. Time to first useful value
starts at enqueue and uses the first published snapshot with a gold match.
The client reports exact closed-response sums and HTTP interval bounds when a
request is still open. Observed provider checkpoints supply per-purpose costs,
native completion caps, distinct tool arguments and overlength selectors.
When present, earlier private `request-*.json` and
`private-completed-captures.json` sidecars supply these measurements.
Provider-side reasoning usage remains unknown when omitted.

For independent validation-loss judgments, supply `--validation-judgments`.
Key the object by arm with `traceComplete` and `rows`. Each rejected occurrence
has nullable booleans `useful`, `inPrimary` and `inReview` from a blinded
comparison against the same gold and the retained disagreement alternatives.
Missing evidence of retention leaves the loss unknown. An incomplete trace
supplies only counts for observable events.

An optional `--engine-ledger` JSON records `case`, `samples` from an exclusive
replica, `clockOffsetSeconds` (UTC epoch minus the client's monotonic clock), and
`observationEndsUtc` by arm (the next cell's first request or an exclusive
post-cell sampling boundary). Each sample has an epoch `at` and the vLLM
`num_requests_running`, `num_requests_waiting`, `prompt_tokens_total` and
`generation_tokens_total`. Both bounding counters must be inactive and stable
in samples at least two seconds apart. A known prefix of completed client
responses can establish the opening counter even if sampling started mid-cell.
Ambiguous boundaries leave the total unknown. A mismatch with closed client
usage fails scoring.
