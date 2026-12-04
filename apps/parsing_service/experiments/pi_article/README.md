# Pi Article pilot

Run this opt-in experiment from `apps/parsing_service` with the locked Python and
Node dependencies. The pilot takes the model endpoint explicitly. Set
`PARSING_TEST_DATABASE_URL` to an existing PostgreSQL 17 database accepted by
`tests.helpers.postgres.checked_conninfo`. Each run migrates a fresh database and
uses a restricted worker role. The experimental admission writes the coordination
head, first selection and attempt in one transaction. Repeating that admission in
the same database must return the same identities. This entry point exercises
the queue and worker. Studio admissions still use the published Article methods.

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

## Supply the model endpoint and run the gate

Use the already-running model deployment assigned for this experiment. The
vLLM profile uses its OpenAI-compatible chat-completions route, version and
model metadata. The `tool_choice: required` wire requires a server started with
`--enable-auto-tool-choice` and a model-compatible `--tool-call-parser`. The
Qwen3.8 27B NVFP4 pilot used `--tool-call-parser qwen3_xml`. A service missing its parser
returns HTTP 400 before producing its first tool response. The gate compares
the selected model ID and its advertised
`max_model_len` with the 32768-token experiment. Its pin also records the model
revision, serving image, launch argument digest, chat template and tokenizer.
Use the exact native checkout throughout the run. Forward requests to the assigned host.

<!-- Operator and worker configuration from pi_vllm_broker.py and pilot.py. -->
Set `FREE_PI_VLLM_SSH_HOST` to the approved SSH alias and
`FREE_PI_VLLM_CONTAINER` to the existing model container. Export both in the
operator shell that starts the pilot. The pilot opens a temporary Unix socket for
that endpoint and model. The worker reads fresh deployment pins through the socket
at each verification. Its private home and environment omit the operator's SSH
agent and Docker configuration. The operator needs read access to Docker metadata,
access logs and the deployed tokenizer in the container. Set `MODEL_SERVER_HOST` and `MODEL_SERVER_PORT` to the address of that
service as reachable from the SSH host. In a separate terminal, open a dedicated
loopback tunnel and leave it running for the whole experiment. SSH reports a
bind failure if the local port is already in use.

```bash
ssh -NT -o ExitOnForwardFailure=yes \
  -L "127.0.0.1:19434:${MODEL_SERVER_HOST:?set the remote bind address}:${MODEL_SERVER_PORT:?set the remote model port}" \
  "${FREE_PI_VLLM_SSH_HOST:?set the approved SSH destination}"
```

Keep vLLM's Uvicorn access log enabled and readable with `docker logs` by the
SSH operator. At each deployment identity check, FREE sends a fresh challenge
in a GET to `/v1/models` through the same fixed TCP forward. The deployment
probe must find that successful GET in the selected container's access log.
Only the match is used. Log contents stay on the SSH host. Deployments using
`--disable-uvicorn-access-log` or excluding that route cannot satisfy this check.

In the original terminal, set `MODEL_TAG` to the approved model ID reported by the
forwarded service. Run each gate with a fresh evidence directory. Both
pre-registered expectations stay outside the model prompt.

```bash
endpoint=http://127.0.0.1:19434/v1/chat/completions
uv run --no-sync python -m experiments.pi_article.pilot \
  --gate article --backend vllm --endpoint "$endpoint" --model "${MODEL_TAG:?set the served tag}" \
  --run "$run_dir" --schema experiments/pi_article/notice.schema.json \
  --expect 'Sunshine Act Meetings' --max-attempts 14 --output "$pilot_dir/title"
uv run --no-sync python -m experiments.pi_article.pilot \
  --gate article --backend vllm --endpoint "$endpoint" --model "$MODEL_TAG" \
  --run "$run_dir" --schema experiments/pi_article/notice-status.schema.json \
  --expect 'Closed' --max-attempts 14 --output "$pilot_dir/status"
```

`--gate turn` stops after the worker recovers a committed response, reads
canonical text and receives a response to a subsequent request that carried
that text. `--gate article` continues to the final saved snapshot. It requires a
grounded value with the expected reading and compares the underlying quote,
code-point ranges, producing capture and saved Evidence against the source.
Studio's conversion code packages the supplied PDF and proven page files in the
private evidence directory. The pilot stores that package's digest and provenance
on the public Source Representation Revision. The Article gate also checks
the same field, quote and spans through the Review repository and the same field
and value in its JSON export. Their matching counts are
`appReviewExpectedGroundedValues` and `appExportExpectedGroundedValues`.
The Article gate requires a nonempty `--expect`. Supply `--expect-field` for
a multi-field schema. Before contacting the model service, the pilot records
`expectedField` and the exact `expectedValue` in its private `report.json`.
Both survive subsequent report updates. For a boolean or number, `--expect`
is the exact printed reading. The retained value and JSON export must preserve
the typed scalar. For input-precision Evidence, the gate verifies the producer's
ordered text ranges against the admitted source. The served context must
accommodate the pilot's 32,768-token request.
Both gates require exactly one physical model attempt for the recovered capture.
The worker is killed after `commit_output` returns, before Pi sees the response.
The next worker takes the same slot and recovers through DBOS. The probe leaves
the lease expiration and the service's retry policy intact.

Inspect `turn-gate.json` for the first successful turn gate and `report.json`
for the latest state. The report includes the pinned runtime and model identity,
observed serving context, attempt counts, usage, capture and response digests,
requested tool names, recorded call failures, and counts of all grounded saved values and those matching the expected reading. Model
responses may legitimately stop early. An incomplete extraction fails the
Article gate even when the turn gate passes. `--gate diagnostic` records the
terminal status without injecting a crash. Its exit code indicates the diagnostic
finished. Check `head` and the value count to see what the model produced.
Worker logs and complete model responses stay in the private output directory
and can contain source text. Share the numeric report separately.

## Paired development comparison

Use the diagnostic gate with `--comparison article`, `pi`, `pi-explicit-value` or `pi-single-item` and a fresh private output directory per cell. The first runs the current Article reference through the durable worker. The last two change only the Pi experiment worker's proposal contract. A single-item condition can still issue multiple tool calls in a turn. Both methods use the selected instruction model for both roles. The vLLM deployment must serve exactly 32768 tokens and set the chat template default to `{"enable_thinking":false}`. The worker checks the model ID, temperature, output ceiling and physical request cap. Pin the same deadline, endpoint, model, input PDF, canonical generation and schema across cells. Keep the gold outside the worker. Use `PI_COMPARISON_WORKER_PATH` when the operator's PATH includes a credential-bearing SSH wrapper; set it to the worker's ordinary Node, pnpm and system binaries.

Each cell writes the terminal state, raw artifact when completed, rejected Pi proposal receipts, request intervals and snapshots privately. Time starts at enqueue with the worker ready and ends when the polling client observes the terminal state (250 ms polling). The union of provider HTTP intervals includes transport and server queueing. Its complement includes tokenization, model attestation and orchestration. Missing token categories are unknown. Timeout and failed cells keep their observations.

Supply the canonical run, an existing Article gold file in `article_candidates` format, a fresh private report and the paths to the cells to obtain paired field scores and an arm-blind citation packet:

```sh
python -m experiments.pi_article.comparison RUN GOLD.json REPORT.json article/private-cell.json pi/private-cell.json
```

List-leaf recall respects the declared identities and reference multiplicity. First useful value is the first persisted snapshot containing a gold-matched claim. The packet requires independent judgments of semantic support. Existing Article gold/scoring excludes booleans from grounding claims. Track booleans, partial references and previously unjudged candidates separately in the study report. This comparison has no automatic promotion gate.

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
