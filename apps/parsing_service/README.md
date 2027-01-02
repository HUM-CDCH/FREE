# Parsing and extraction service

This directory holds FREE's Python document-processing service, called *kei*
in code (package `kei_exp`, settings `KEI_*`, worker `kei-worker`, database
role `kei`). FREE Studio owns authentication, Project Contexts, Extraction Schemas
and review. This internal service owns PDF parsing, canonical Evidence, Article
and Catalog Extraction, and durable processing jobs. Studio is its only product
UI.

[CONTEXT.md](CONTEXT.md) defines the ingest and evidence vocabulary.
[Extraction stages and controlled experiments](docs/extraction-experiments.md)
covers extraction stage ownership, method settings and the study tooling.

## Runtime

Run the complete deployment with `pnpm dev` or `pnpm production` from the FREE
root. Root Compose builds the API and the worker from this directory. The API
listens on port 8001 inside the Compose network; Studio reaches it through
`KEI_EXP_URL`. The API has no database: it serves the model listings and the
files a run has published, and nothing else.

The worker (`kei-worker worker`) is kei's DBOS application: name `kei`,
application version `kei@1`, system schema `kei_dbos` in Studio's database
`free`, connected as the restricted `kei` role. Studio uses the separate `free_kei_queue` login for its client in `kei_dbos`.
It enqueues `convert` and `deleteRuns` by name with portable JSON (contract and examples in
`tests/fixtures/contracts/`), and durable Extraction attempts
(`extractDurableV1`) with only their identities, on four lanes:
`kei-convert-large`, `kei-convert-small` (a document of at most 30 pages),
`kei-extract` (durable attempts, priority 1 interactive before 10 batch) and
`kei-gc`. Each lane's worker limit equals its global limit, so a cancelled
workflow whose native step is still running keeps its slot until the step
returns.

One worker per slot: it holds `KEI_RUNS/.worker-<slot>.lock` for its lifetime
(a second one on the same slot exits at once), reads the database clock as its
boot timestamp and records the stopped workflows before launching DBOS.
DBOS migrates `kei_dbos` and recovers the slot's pending work (executor
`kei-<slot>`). The lock is the fence: a stopped
worker that resumes after its work was taken over overwrites published files,
so a replacement starts only once the previous process has exited, and a
stopped worker is the supervisor's to kill. A crash re-executes the step that
was running and reuses every checkpointed one. A cancel or a deadline stops a
conversion at its next check (before model work, between pages while cutting); a
running native call finishes first. A durable attempt stops at its coordination
boundaries.

Studio's `collectGarbage` names the conversions and other kei history that may
go; `deleteRuns` (`gc.py`, `boot.py`) deletes a conversion's run only once the
conversion can no longer write (not live, not stopped since this worker booted)
and nothing in the run was written for 24 h, then the conversion's history.
A stopped workflow must have the same ID, status and update time recorded
at boot, with the update strictly before boot. This protects running native
steps even if the database clock moves backwards. The same check applies
to conversion staging directories and durable Extraction history.
kei never reads Studio's schemas; the rules are in the spec's
[Deletion and garbage collection](../../docs/design/unified-durable-execution.md#deletion-and-garbage-collection).

The worker registers `convert`, `deleteRuns`, `reviewSnapshotV1` for review
signals and three durable Extraction workflows. Studio enqueues
`extractDurableV1` on `kei-extract` and
`deleteDurableHistoryV1` on `kei-gc`, and each attempt starts its
`extractionCallV1` children directly (ID `kei-call:<attempt>:<capture>`),
outside any lane limit. Each planned call starts at once, up to
`KEI_CATALOG_CHUNKS` per role, and the attempt is planned again as soon as one
ends; a Pause, Stop or failure is acknowledged only once every call it started
has ended. Attempts reach the coordination schema only through a
pool of at most four short calls to allowlisted `extraction_runtime` routines,
and no pooled connection or transaction spans a model call. After a crash,
recovery waits up to 40 s for the previous process's 30-second lease to expire:
a live owner keeps its epoch, stale attempts and other refusals fail at once,
and operators never edit lease timestamps. `deleteDurableHistoryV1` deletes a
deleted graph's history only when its fence still matches, the extraction and
review leases have expired or been released, and every linked attempt, call
and review workflow is quiescent by this worker's boot boundary. Cancellation
alone never proves that.

A historical schema-constrained instruction-model record reply that loops on whitespace
gets one separate durable recovery call with at most 16 whitespace characters
between JSON tokens. A first call streaming for field preview is closed at 256
consecutive whitespace characters between JSON tokens instead of letting the
loop run to the served context; that cut is read as the same loop (ADR 0017).
The recovery keeps the original source, guidance and token budget;
both attempts stay in History. A second loop halts the attempt. An ordinary
length cutoff can still split the input when the Article method supports it.
Retry/Resume continues the bounded recovery without repeating the original.

`KEI_RUNS` holds the runs' sources, canonical parse results; durable Extraction results live in the coordination schema. It is
durable service data: later Extractions need the original parse generation.
`KEI_SOURCE_INBOX` is where Studio stages source PDFs; kei only reads it. Model
weights under `/models` are a separate cache. Debug files are never
authoritative Evidence.

A `convert` of PDF bytes another run already parsed with the same effective
settings reuses that work (`reuse.py`): it adopts the other run's complete
result whose recipe hashes to the same fingerprint, rewritten as a new
generation of this run whose manifest names it in `reused_from`, and for
`page_source=ingest` it hard-links the other run's proven ingest of the same
recipe. Every candidate is verified first, anything less is passed over and
the work is done; a run asking for a debug report reuses nothing. Reuse is as
fresh as the recipe. A page index records the source digest, PDF and image
libraries, OCR package versions, backend availability and revision. Advanced
transcribers record their own libraries and text rules. Update the recipe
whenever the same input would produce different output.

- For the page index bump `PAGE_INDEX_RULES` in `kie/vision/projection.py`.
- For a change to an advanced transcriber add or bump its entry in
  `TEXT_RULES` (`transcription/types.py`);
- a new image or new weights for the OCR model server under the same repo name:
  set a new `KEI_OCR_REVISION`;
- a change to what the ingest cuts: bump its `STAGE_VERSION`
  (`kie/stages/ingest.py`). The ingest's own fingerprint does not name the OCR
  recipe, so a re-OCR alone keeps the cut images.

Do not bump `RESULT_VERSION` to force a re-OCR: it is the manifest format, and
the reader refuses every result written at another version, so every earlier
run would lose its result.

| Setting | Purpose |
| --- | --- |
| `KEI_SYSTEM_DATABASE_URL` | Worker only: kei's DBOS system database (role `kei` on `free`); required |
| `KEI_RUNS` | Shared source/result directory; `/app/runs` in the image |
| `KEI_SOURCE_INBOX` | Staged source PDFs, written by Studio, read by the worker |
| `KEI_SLOT` | The worker's slot: its lock file and its DBOS executor `kei-<slot>`. A deployment runs one slot: `deleteRuns` trusts its own process's boot timestamp, which says nothing about another slot's running steps |
| `KEI_LOG_LEVEL` | Worker only: log level; default `INFO` |
| `KEI_VLLM_URL` | OCR endpoint for advanced and historical transcription jobs |
| `KEI_OCR_MODEL` | Default for an advanced transcription that omits its OCR model (default `surya`) |
| `KEI_OCR_REVISION` | Optional revision in OCR and page index recipes. Change it when replacing server images or weights. |
| `KEI_EXTRACT_URL`, `KEI_EXTRACT_MODEL` | Multimodal instruction model endpoint and model for both extraction roles |
| `KEI_NUEXTRACT_URL`, `KEI_NUEXTRACT_MODEL` | NuExtract server and model for historical text selections |
| `KEI_GLIFORMER_URL` | Optional historical GLiFormer fields endpoint. [Capabilities and deployment](model_servers/gliformer/README.md) |
| `KEI_EXTRACT_TIMEOUT` | Maximum seconds without response data for instruction and NuExtract calls (default 1800). Codex and Claude Code renew the timer on nonempty model output, including reasoning, independently of field previews. Native GLiFormer structure requests use a separate 1800-second timeout. |
| `KEI_CATALOG_CHUNKS` | Per-attempt concurrency per role for both strategies, also used to plan independent windows. Range 1 to 64, default 1. An invalid value prevents startup. |
| `KEI_MAX_INFLIGHT_TOKENS` | Worker and local scheduler budget per endpoint. Each call reserves its prompt (estimated without a counter) plus the full output allowance. Queue hints affect ordering only. An idle endpoint admits one oversized request. Set `0` to disable the token limit. |
| `KEI_MAX_ENDPOINT_INFLIGHT` | Worker / local scheduler: max concurrent requests per endpoint URL (`0` = default `CATALOG_CHUNKS` / `chunks`, 1 to 64) |
| `KEI_MAX_UPLOAD_BYTES`, `KEI_MAX_PAGES` | Limits `convert` enforces on a staged source; default 200 MiB and 2000 pages |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `FREE_TRACE_CAPTURE` | Worker only: Compose always exports model-call traces to Phoenix; PDF extraction spans contain only metadata, even when content capture is enabled for text calls ([development](../../docs/operations/local-development.md#model-call-traces-phoenix), [production](../../docs/operations/deployment.md#model-call-traces-phoenix)). Standalone processes trace only when an endpoint is set |
| `KEI_NO_DOTENV` | Standalone / benchmark processes: set to `1` (`true`/`yes`) to skip automatic `.env` discovery in `kei_exp.files.load_dotenv()` without enabling Desktop mode. Desktop skips discovery too. Explicit paths and inherited variables remain available. |
| `FREE_SCAN_MARKS` | RapidOCR recovers missing page words and locates values in historical text blocks ([ADR 0031](../../docs/adr/0031-a-value-mark-is-placed-from-the-source-pdf.md)). In the worker, leave unset or use `1`/`on`/`true`/`yes` to enable it. All other values, including empty strings, disable it. Desktop sets exactly `1` only with the verified model download. |

Ordinary PDF imports use PDFium and local RapidOCR on CPU. Advanced
transcription uses the selected OCR and layout models. Extraction requires
a multimodal server or one of the supported CLI providers. Configure the
final model and tokenizer URLs directly. The clients reject redirects,
including during format fallback.

## Granite Docling v2 OCR

The optional `granite_docling_v2_2b` record uses
[IBM Granite Docling v2 2B](https://huggingface.co/ibm-granite/granite-docling-v2-2b)
and Docling's DocLang preset. The older `granite_docling` still names the 258M
DocTags model. Advanced transcription defaults to Surya. See the
[GPU configuration](../../docs/operations/deployment.md#granite-docling-v2-ocr)
for the model server, including how to use it alongside Qwen4.

To try a scanned PDF from this directory against an already running local
server, use its chat completions URL. The Compose server is internal.

```bash
uv run --no-sync kei-exp scan.pdf --model granite_docling_v2_2b \
  --url http://127.0.0.1:8000/v1/chat/completions --cut none \
  --result-dir scratch/granite_docling_v2_2b/result
```

To check a server with a generated scan before sending any real documents,
set `KEI_GRANITE_DOCLING_URL` to the same chat completions URL and run
`uv run --no-sync pytest -q tests/test_granite_docling_live.py`. The test
checks the served model ID, text, table contents and position on the PDF.

Omit `--cut none` for layout-based crops. If those crops would leave a
detected header or footer outside, the worker reads that page whole.
For scans of facing pages, select **Scanned two-page spreads** in Studio
to split the book pages before [planning crops](docs/ingest-cuts.md).
The worker sends one image followed by `<doclang>`, with temperature 0 and
up to 16,384 output tokens. Both streaming and ordinary requests keep special
tokens and the closing tag. Docling exports the body as Markdown. The canonical segments
include located headings, text, tables and printed headers and footers,
mapped back to the original PDF. They keep printed captions and text inside
pictures, excluding generated descriptions and classifications. If any text
lacks a usable box, the whole input retains its text as a single coarse
segment. An OCR table has no independently measured cells.
Incomplete, unparseable or multi-page responses to one image fail the
conversion. Native text and hybrid routing still follow the rules below.
For the optional hybrid check, set `KEI_HYBRID_PDF` to an illustrated
born-digital PDF, `KEI_HYBRID_OCR_URL` to the chat completions URL and
`KEI_OCR_MODEL` to the matching record (defaults to `surya`).

## Article and Catalog review signals

The review job is created when a completed Article or Catalog snapshot is
published. Snapshots completed before the trigger covered their strategy
remain without an assessment. The dispatcher takes due jobs oldest first and
skips superseded snapshots. Earlier snapshots retain any recorded assessment.
The dispatcher runs one job at a time, while a review step recovered by DBOS
at worker startup can run concurrently. The worker renews a fenced PostgreSQL
lease and retries transient failures.

While the tab is visible, Studio schedules the next Extraction read 1.5 s
after the previous one while the current snapshot's assessment is pending or
running. It uses the committed reasons at their saved scalar paths to order
*Check first*. Both strategies use the same token and embedding thresholds.
Repeated Fields inside an Article list form a comparison group just as Fields
repeated across Catalog records do.

Durable extraction requests token log probabilities with `top_logprobs=5`
only in the `document`, `record` and `entry` capture stages, and only for
the supported instruction checkpoint, `nvidia/Qwen3.8-27B-NVFP4`. The first
resolution of a selection pins this capability for replay. A selection resolved
without it stays that way on recovery. Captures made without log probabilities
are never backfilled.
The DGX Spark instruction model of `compose.qwen4.yaml`,
`Qwen/Qwen4-35B-A3B-FP8`, has no calibrated token threshold. Its captures
request no log probabilities, so every token judgment of an extraction it
served is `unavailable` (`no_capture`). The embedding signal and the Catalog
support check still run.
The token reason uses the mean negative log probability of the emitted tokens,
weighting each token by the fraction of its UTF-8 bytes that belong to the exact
scalar. Alternate tokens are retained for later comparisons. Missing or
ambiguous provenance yields a token abstention.

### Catalog support check

For each new Catalog assessment, the worker checks the original saved values
against their linked Evidence in parallel with the embedding assessment. It
logs and skips the check until the `review_support_check` database migration
is applied. The worker excludes values with `valueSource: source-filename`
and values whose result already contains a protocol 1 check. It reads the
pinned parse generation and gives the local multilingual entailment model the
cited text, its recorded context and a claim built from the Field and its saved
scalar. The check uses the highest entailment probability across the linked
passages, with a provisional threshold of 0.5. It abstains when Evidence is
missing, when any input exceeds 512 tokens or when the check is unavailable.
Pairs are scored shortest first in batches of at most 8192 padded tokens.
The benchmark used a different claim template, so its threshold measurements
apply to that template.

The assessment stores these judgments separately from the immutable result.
Studio receives them as a protocol 1 `check.support` alongside token and
embedding judgments. Existing protocol 1 judgments saved in the result take
precedence. The check affects the order of review. Evidence and Review Decisions
keep their original meaning.

Both review models load under the shared `kei_exp.review_signals.MODEL_LOADING`
lock. It serializes the loaders even when a recovered step overlaps the
dispatcher, avoiding concurrent first imports of `transformers`. Provision the
pinned model in the worker's Hugging Face cache before starting the worker.
When the model is unavailable, eligible scalars that reach inference receive
an `unavailable` support judgment. Once committed, that judgment is retained
after a model installation.

```sh
HF_HOME=/models/huggingface hf download MoritzLaurer/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7 \
  --revision b5113eb38ab63efdd7f280f8c144ea8b13f978ce \
  model.safetensors config.json tokenizer.json tokenizer_config.json special_tokens_map.json added_tokens.json spm.model
```

### Local review embeddings

The review worker loads multilingual E5 on CPU from the shared model volume
when it first encodes an eligible Field. A Field is eligible when it has at
least ten saved scalar occurrences in the snapshot. The encoder uses the
pinned safetensors and tokenizer in the Hugging Face hub cache. To provision
the default Compose volume from a connected environment with the `hf` CLI, run
this command with write access to the same cache as the worker.

```sh
HF_HOME=/models/huggingface hf download intfloat/multilingual-e5-base \
  --revision d128750597153bb5987e10b1c3493a34e5a4502a \
  model.safetensors config.json tokenizer.json tokenizer_config.json special_tokens_map.json sentencepiece.bpe.model
```

An air-gapped deployment can copy the revision from an existing cache. All snapshot
symlinks must resolve inside the worker, including links through shared blob directories.
The worker reads local files only. Missing or unreadable model files yield the
`model_unavailable` abstention for eligible Fields. Inference processes at most
32 distinct inputs at once.

On the last attempt (`lastAttempt`), the worker still calculates the token
judgments and skips both E5 and mDeBERTa. Eligible Fields receive the
`retry_budget_exhausted` embedding abstention. For eligible Catalog scalars,
the support judgment is `unavailable` if there are Evidence links and
`no_evidence` if there are none.

## HTTP and evidence contract

- `convert` takes `{source, source_sha256, source_name, page_source, ingest,
  model, layout_model, cut, debug}`: the staged PDF's path relative to
  `KEI_SOURCE_INBOX`, the SHA-256 `prepare_run` verifies its copy against, and
  the optional Ingestion Model Choice (`model` for OCR and `layout_model`).
  `page_source` is `pdf` (single pages, the default) or
  `ingest` (two-page spreads), whose optional `ingest` object carries splitter
  settings such as gutter overrides; both are recorded in the parse recipe. It
  returns `{ok: true, run_id, generation, page_count, source_sha256,
  page_source}`; the run ID derives from the workflow ID. `convert` and
  `deleteRuns` fail as `{ok: false, code, reason, retryable}`;
  `extractDurableV1` acknowledges its outcome through the coordination schema,
  and `deleteDurableHistoryV1` returns `{removed}`.
- A completed parse exposes `/result` and `/pages/{page}` below `/api/runs/{id}`.
  The canonical result is version 5: a manifest plus hashed page files bound to
  one generation. Ordinary PDF imports use the same local page index as
  extraction. Visible lines become canonical text segments, separated at
  column gaps. The manifest records per-page word sources. A page without
  verified words retains its image and an explicit warning. A page that
  cannot be loaded fails conversion. Specifying an OCR or layout model, a
  nondefault cut, debug output or spread processing uses the advanced
  transcription path. Its native Docling tables retain cells with row/column spans, raw
  parent-text offsets, and measured page boxes when available. Tables read by
  OCR stay coarse, without cells.
  Since native text rule 5, a learned grid is checked against positioned PDF words: words on
  one printed line must share a logical row, including rowspans. A contradictory
  grid with geometrically separated columns and populated cells on each line is
  rebuilt from the native lines;
  consistent multiline cells and spans are preserved. If the columns cannot be
  separated, or a continuation line is ambiguous, the table takes the existing
  unreadable-table path below.
- In advanced transcription, a PDF with text on every selected nonblank page parses natively. For this
  route decision, a non-whitespace character counts when its box meets the
  displayed page and its render mode is not 3 (invisible, such as a scan's
  search layer or a hidden note); clipping-only text (mode 7) still counts. A
  page holding only directly placed invisible text counts as blank, and a PDF
  of blank pages takes the scan path; a page without counting text but with any
  other object, including a form that wraps invisible text, routes that page
  to OCR (sending the whole PDF to the scan path when no nonblank page is
  native, or routing mixed PDFs under `page_source=pdf` as `hybrid`). Native
  parsing still reads invisible text, except that since native text rule 9,
  clipped-form draft filtering runs per page excluding `ocr_pages`, Docling
  omitted nonblank/errored pages become incomplete placeholders (while omitted
  genuinely blank pages stay clean blank records), and repeated empty `/Pages`
  siblings are repaired in memory only after a specific page-tree load failure
  (`failed to load document`, `/pages`, `getallpages`, or PDF/pages-scoped loop
  or recursion errors, excluding unrelated errors such as `Event loop is closed`),
  always verifying `/Catalog -> /Pages` structure, parent/count invariants, and
  pixel fidelity before applying a repair.
  Substantial textless artwork on native pages is OCR'd as crops placed in the
  page's reading order, where a crop's `order` is its reading rank and its
  `crop` ordinal is discovery order. A native block whose text keeps an
  undecodable font glyph's control code (a minus or degree sign the font cannot
  map) is replaced the same way: its box is OCR'd as a `text` crop read in the
  block's place. A table so replaced loses its cells. Page-sized scans with a
  text overlay, non-native pages in mixed documents, and rotated textless
  artwork take the scan path when no native page is present (cut as
  [ingest-cuts.md](docs/ingest-cuts.md) describes), or become whole-page
  `page` OCR supplements on a `hybrid` run under `page_source=pdf` (since
  hybrid rule 6, requiring non-empty recognized text on ink-bearing pages while
  exempting inkless white raster pages whose 72 dpi preview has `ink <= 0`). Large textless images on
  digital PDFs use artwork OCR; requests for book splitting (`page_source=ingest`)
  retain the conservative large-image scan route. A native table with no
  readable cells outside an OCR crop (its text printed as small images or
  outlines, a blank grid, or contradictory geometry that cannot be resolved from
  native words) keeps its block for its caption, and a hybrid run
  OCRs its box as a `figure` crop read just after it; when a native execution
  has an OCR fallback server configured, unreadable tables and failed or empty
  nonblank native pages lazily probe it and escalate only those affected table
  boxes or failed pages to `hybrid` OCR (preserving healthy native blocks and
  keeping unrepairable `/Pages` structural defects failed). Since native text rule 8,
  a rejected grid's original paragraphs in a rich cell are excluded from both the
  table HTML and the following blocks. A caption that needs glyph
  repair is OCR'd as text in the block's place instead, the table crop still
  following it. The crop counts as read only with a letter or digit inside a
  table cell and no picture in its read. That crop unread, a box of the table
  overlapping OCR'd artwork by more than 5% of the box's area, or the table in
  a native run without an OCR fallback, makes its page and the conversion
  incomplete, as does an incomplete OCR crop. Surya artwork that
  repeats identical empty,
  full-frame figures is interrupted and gets one recovery batch: only looping
  crops gain 24 pt of real page context. Other crop pixels stay unchanged.
  The worker excludes context outside the original artwork, including after
  it recombines padded or split crops. A text block crossing that boundary
  or another figure loop prevents publication.
  The Parsing Service checks streamed Surya output even when live progress is
  off. While a retry remains, it stops a request early if the last 5,000
  characters repeat a unit of up to 250 characters. The last of up to three
  retries keeps its full budget so it can reach text after repeated rows.
  A full page that still loops is rebuilt from layout and blocks. A kept
  request that still ends in this loop, reaches its token cap or reports
  `finish_reason="length"` is truncated, even if the server omits token usage.
  A crop still truncated after that is split into two bands and read again,
  up to three levels deep, when it is at least 80 pt high. These are the
  service's Surya text rules (revision 3). Desktop runs a separate local
  generator and versions its Surya text rules independently in the conversion
  recipe.
  Any Surya input whose full-page generation produced looping or
  token-capped text and whose final
  recognition holds no text at all, read before artwork ownership filtering, is
  incomplete: lost text and a textless input are indistinguishable there. Text
  lost while other text survives is not detected.
- `GET /api/ingestion-models` lists the advanced transcription choices
  for OCR and layout, and the default per role (`KEI_OCR_MODEL`, default `surya`, and
  `layout_heron_101`); it is shaped like `/api/extraction-models`. An OCR model
  is `serving` only while the OCR server has it loaded, which is what the
  listing observed, not a promise. Layout detectors run inside this service and
  are always selectable. `GET /api/models` lists the OCR model records; Compose
  probes it as the API's health check.

### PDF extraction

Every new Article and Catalog uses `reader: "vision-v1"` ([ADR 0050](../../docs/adr/0050-vision-first-extraction-and-box-evidence.md)).
The worker reads the pinned PDF, verifies its source digest and page count
and keeps the canonical representation available for review. The local
CLI can also read a file directly. It writes the result to standard output
and does not create durable captures.

```sh
uv run --no-sync python -m kei_exp.kie.extract.run document.pdf schema.json
uv run --no-sync python -m kei_exp.kie.extract.run path/to/run schema.json --strategy catalog
```

- A declared `recordScope` determines the strategy and must agree with
  `--strategy`. Article (`document`) has exactly one object. Catalog
  (`records`) returns zero or more records and can retain document fields
  even for an empty list. Set `recordIdentity` for a printed key shared
  by fragments of the same record. A better word match in a continuation
  can move the highlight without creating a second Catalog record.
  Article lists preserve separate occurrences across windows, including
  reprints. Instructions in a field description apply to each window.
  For distinct whole items, set `uniqueItems: true` on the Article list.
  Items are compared after applying any nested list rules. All fields
  must agree. Free text ignores case and spacing after NFKC normalization.
  Verbatim strings, dates and declared labels remain exact. The first
  occurrence supplies the spelling and position. Its Evidence includes
  the other occurrences, including additional printings on a full reread.
  The option preserves adopted occurrences and existing corrections.
  Reprocess the list explicitly to replace it. Catalog ignores this option.
  For one row per printed key across the PDF, use Catalog and mark its
  top-level key with `recordIdentity`.
- Catalog looks for a printed cell on its identified row before considering
  nearby unassigned rows. A single such row in the window can correct a
  missing or shifted page reference. A repeated label alone cannot resolve
  an omitted ID. With no identity field, a text label and at least two
  other matching cells can identify one otherwise unassigned row. Ambiguous
  numeric ID columns never authorize a fallback to an unrelated row.
  An explicit reference to a continuation cell can still
  point to a different page. Saved record scopes retain the model's first
  citation or the original window fallback.
- Each independent window carries one to four rendered pages and an
  untrusted line index when available. Each page offers whole lines up to a
  5,500-character budget, counting line labels and newlines. The image
  covers the entire page. Only offered lines can support a derived answer.
  `start_page` affects scheduling.
  Final ordinals follow source order. Oversized windows split. The reader
  allows up to three continuations per window. If the last reply adds rows
  but still requests more, keep those rows and report an incomplete page.
  Later saved Catalog rows remain visible once that limit is final. A
  recoverable gap still delays later rows to keep their ordinals stable.
  Retry reuses those calls and does not increase the limit. Change inputs
  can select a different model. A missing value on an incomplete page stays
  unprocessed. A malformed complete reply fails its durable call.
  A list, row or object citation also applies to its children. Naming
  the same page again preserves the inherited lines. A child may cite
  another page or its own offered lines. A literal `["a.b"]` and nested
  `a.b` are distinct paths. Continuations and their independent checks
  can omit fields already answered, but must return whole list items.
  PostgreSQL requires `lineLimits` for exactly the pages in the window.
  The worker sends priority only to configured vLLM chat endpoints,
  including when dispatching PDF calls.
- The CLI writes JSON to standard output and warnings to standard error.
  Check `issues` for `continuation_limit`, `possible_repeated_prefix`,
  `missing_fields` and `derived_unverified`. A direct read that had to
  rely on the image after OCR failed also reports `ocr_failed` with pages.
- The service checks each painted glyph for visibility, isolating adjacent
  slanted characters. A graphic that leaves only narrow edges of printed
  digits invalidates the word. It checks each embedded OCR glyph for contrast,
  including light text on dark paper, and excludes words altered by
  artwork over the scan. A covered sign or decimal separator also
  excludes the word. The index omits text objects
  under `/ActualText` marks. Numbered lines, word Evidence and ordinary
  import Markdown share this filter. Redact sensitive material at source.
  The filter leaves PDF bytes, page images and past revisions unchanged.
  Its fallback is RapidOCR on CPU with the locked PP-OCRv6 small weights.
  The isolated worker checks the three model digests before inference.
  Each page has 45 seconds after admission to the process's single OCR
  slot. Waiting for other pages adds to elapsed time. Historical crop
  deadlines still include queue time.
  A timeout or failed OCR prevents the durable reader from caching or
  pinning a degraded index. A successful empty read can still use images.
  Import reports OCR failure on the affected page. Reimport to try it again.
  Test it offline with `uv run --no-sync python -I src/kei_exp/kie/vision/rapid.py --check`.
  Desktop uses the same reader with separately verified local weights.
  Check consent and the archive before reusing scan words. Image-only
  hydration does not use the OCR package. Replanning uses one descriptor
  per page even after eviction from the 64 MiB render cache. Dispatch
  still checks the image dimensions and digest.
  Low-contrast and invalid marks
  are discarded. Only the local grounder computes `kind: "box"` Evidence
  in displayed PDF points. Page-only links cannot ground a value.
- `fields` reads and continues windows. `reasoning` independently checks
  derived answers and the operands of declared calculations. It cannot
  see the first reading or Project examples. The default for both roles
  is the image-capable instruction model. `GET /api/extraction-models`
  also exposes models needed for historical selections. NuExtract and
  GLiFormer cannot serve new PDF requests. An optional `images` boolean
  reports an HTTP model's declared image input support. At first selection
  the worker and CLI refuse an explicit text-only declaration. Servers
  without this metadata must be checked by the operator.
- Durable `composer = 2` inputs retain the prompt, schema, budget,
  corrections and checked render descriptors. The transport renders and
  verifies each image in memory. A stable prefix can be reviewed during
  processing. On Pause, drain admitted calls and retain their checkpoints.
  On Resume, reuse paid replies and saved window splits even if the server
  reports a different context size. Saved child windows preserve a budget
  split even when the parent has no checkpoint. A durable rendering error
  stops the attempt before any new split. A single-page cut is reusable only
  with recoverable data. Retry repeats the invalid call, including a stalled
  continuation. Change inputs preserves the reader and
  reconciles the new reading against the saved Snapshot before publication.
  Review, Compare and export keep the same value and occurrence identities.

See the [offline and loopback Catalog benchmark](experiments/catalog_quality/README.md)
for independent measures of value recall, identity, coverage and placement.

### Historical text selections

The following settings describe previously admitted and experimental text
methods only. Canonical segment IDs `p{page}_s{index}` contain the one-based
page and zero-based segment. Geometry uses displayed PDF points. Text
calls retain their original priority, whitespace recovery and verification
rules. An Article with no answered root fails with `article_root_unanswered`.

- Article extracts the document as one object and `options.article` holds its settings.
  Full-source semantic methods on instruction models can pin `reading: "source_spans"`. The body and eligible
  repeated-list passages can be read in parallel. The reader materializes accepted selections from canonical text and
  keeps their evidence. A closed selection can display its text during streaming. After batch acceptance, selected
  links are saved while other values pass through semantic verification. For record fields of type
  `verbatim-string` with the quoted policy (the default) and no enum, the model selects whole blocks or short
  exact boundaries. Each block slice preserves its original Unicode and whitespace. LF separates consecutive slices.
  If a continuation includes a whole-page OCR input, its link retains every text range in source order and
  the first coarse input's own box as its primary anchor.
  Invalid or ambiguous addresses can be retried in counted windows and then abstain. A window only accepts addresses
  it actually offered. Other record fields keep their own value and verification protocols. The earlier
  `source_batch` reader retains its printed-text joining and literal fallback on replay.
  Later text methods pin `document_overflow: "batches"` and, on `source_spans`, `batches_version: 2`. Under
  `batches_version: 2` on `source_spans`, an eligible non-derived document with at least three nonblank pages, no bulk
  `@rows` list, an exact token counter, both role contexts at least `8192` tokens (`2 * REPLY_TOKENS`), prompt and
  schema overhead at most half of the window's usable input capacity (`min(limit // 2, limit - REPLY_TOKENS)`), and
  more than `6144` source tokens (above prompt and schema overhead) that still fits the served context preflights
  bounded windows (each satisfying the `12288`-token partition feasibility ceiling `counted + max(REPLY_TOKENS, counted) <= 12288`,
  preferring section boundaries without carrying earlier section headings forward; actual max generation may still use
  remaining capacity in the served context) and switches to bounded reading only when at least two reply-reserve-feasible
  windows within that ceiling result; fitting document metadata remains on the complete source under the fields
  endpoint's original budget (including on automatic full-context v2 record overflow fallback, while explicit
  `context=bounded` keeps its explicit ceiling), and `batches_version: 2` Articles (independent of the effective
  record reader, including NuExtract admissions, and across both full and bounded context modes) skip nonexistent
  record-request overflow planning when metadata-only, start document-metadata planning from the complete unmasked
  canonical source independently of record partitions or record-primary masking (resolving outstanding document and
  `source-filename` fields before any empty-source `historicalOnly` shortcut), and preflight `document_request` on
  outstanding non-carried document fields plus `DOCUMENT_REPLY_TOKENS` when `document_overflow` is absent (keeping one
  request when it fits, otherwise partitioning whole passages while refusing indivisible oversized passages before
  capture, carrying per-batch document completion through final publication so failed sibling batches do not downgrade
  completed fields, confirming successful rereads of unmarked document fields, restoring displaced historical document
  values at conflicted scalar or nested composite paths (including on interrupted multi-window prefixes before
  Pause/Boundary adoption and when a sibling document batch fails) while preserving updated non-conflicted siblings,
  clearing stale `completedDocumentFields` markers even when absent from the immutable cut, and keeping historical
  conflicted fields provisional and observable (fresh non-historical conflicts with all windows succeeding remain
  settled `absent` for null roots or `saved` for surviving composites per baseline behavior), excluding individually completed current-selection document fields from mixed provisional
  publications, invalidating prior `completedDocumentFields` markers strictly against the immutable generation cut,
  supporting historical-only final publication and acknowledgement, and raising `RootUnanswered` on metadata-only
  Articles when all required document calls fail without any carried value containing a populated scalar leaf). Wholly masked canonical sources (including after schema replacement removes record fields) also preflight
  outstanding canonical metadata regardless of `batches_version` when `document_overflow` is absent, skip compiling
  unread record fields so no missing `absent` record rows are fabricated, and suppress false `derived_unavailable`
  diagnostics when historical derived records are wholly masked.
  Genuine served-context overflow keeps the existing served-context bounded fallback. Under `batches_version: 2` on
  `source_spans`, `select_pointer` accepts exact single-block or single-cell literal substrings longer than 96 code
  points (validating multi-block range integrity and rejecting any ambiguous endpoint anchor independently, including
  overlapping occurrences, before permitting single-block recovery when no endpoint boundary pair exists), batch-body
  and archival selection prompts (`BODY_PROMPT_V2` and `ARCHIVE_V2`, including `PremiseWindows` when archival leaves
  are present, preserving canonical table-cell selections) discourage printed field-name prefixes, streamed
  preview recognizes `BODY_PROMPT_V2`, and resolution explicitly recognizes repeated or reprinted entries for the same
  item. Selections without `batches_version` or pinned to `1` keep the earlier single-call behavior, prompts,
  unmasked document-window planning (except on wholly masked canonical sources, which preflight canonical metadata),
  batch eligibility, and pointer semantics (and non-`source_spans` readers under `batches_version: 2` keep their own
  record readers while inheriting v2's independent metadata preflight). Under `document_overflow: "batches"`, Article
  partitions oversized metadata and record requests separately between top-level fields. Later text methods also pin
  `object_batches: "split"` to divide oversized objects recursively between children, preserving their paths.
  An array and its item schema stay together. When both schema and source require partitioning,
  field groups target half of the input budget after reserving 4,096 reply tokens. This leaves space
  for source passages in every request. Field groups reuse the ordinary record prompt and
  semantic verification for literal fields.
  Record groups read the same source, reconcile their own readings and contribute to a single root.
  Their values still require evidence. A failed group leaves an incomplete result and preserves successful groups. An oversized source or single field uses whole
  passage windows (refusing indivisible oversized passages before capture). Arrays keep their item schema and source
  order.
  Quoted record dates returned as ISO days retain the exact supported spelling and offsets when the selected
  passage or cell has matching dates (storing the primary match in `location.spans` and any repeated equivalent
  spellings in `location.alternatives`). See [Normalized dates and numbers](docs/extraction-experiments.md#normalized-dates-and-numbers-in-article).
  When a complete source exceeds the model budget, this reader gathers the premises for each top-level derived scalar
  in the same windows that read the ordinary fields. Proposal and verification receive only those source blocks.
  A numeric derived field with a declared calculation stores its computed value only when two readers agree on
  the printed operands. See [Calculations and summaries](docs/extraction-experiments.md#calculations-and-summaries-in-article).
  Article version 23 grounds in one call the remaining claims that fit its input and reply budgets.
  Standard semantic verification checks numbers and nonblank strings. Durable review retains boolean values
  without evidence as ungrounded. The experimental `form_layout: "spatial"` also checks boolean claims.
  A claim answers with its
  primary evidence; the context attributing a list item or nested object is asked once for that item's claims and
  retained on each of them, and a claim of the record itself carries none. The model's evidence stays primary: a word
  a hyphen splits at a page or column end is cited with its other half as context, whichever half was chosen, and a
  page end without a hyphen adds no such context. A unique full text match through the primary passage can locate
  a value across adjacent body blocks and across page breaks. The match skips parser-labelled page headers and
  footers and stops at unread passages or tables. If there is no match, a second search can exclude a complete
  copy of a neighbouring page's labelled footer with one placement in the same bottom margin. Structured replies are
  budgeted before admission.
  Oversized batches split without truncating source evidence. Unanswered claims and malformed context replies remain
  incomplete; NONE is a completed rejection.
- Historical Catalog uses Unified (result version 3) with defaults version 12.
  `options.unified = {defaults, input_tokens?, output_tokens?, overlap?, candidates?, headings?, entry_version?, row_blocks?, document_links?}` runs the unified
  Catalog: result version 3, no recipe and no character limits (a request naming either is refused). Only defaults
  version 12 is accepted. Experimental `row_blocks?: "auto"` gating on `options.unified` (`UnifiedOptions`) accepts
  only `"auto"` when present (omit by default; explicit `null` is rejected by validation), gating non-durable,
  non-GLiFormer Catalog runs without `recordIdentity` and recording `effective.row_blocks = "auto"` in
  `unified-execution.json`. Unlike historical Studio selection pins (`ARTICLE_PIN_KEYS` and `UNIFIED_KEYS`, `packages/extraction/src/extraction-method.ts`, where `options.article.row_blocks = "auto"` is promoted for full-source `source_spans` admissions), experimental Parsing Service flags (`options.article`: `form_layout`, `field_localization`, `allow_partial_localization`, `reply_budget`; `options.unified`: `row_blocks`) are research/direct-request controls (`form_layout_version`, `field_localization_version`, `reply_budget_version`, and `row_blocks_version` enter `assembly.fingerprint()` and emit their top-level version keys on the Article artifact; `options.article.row_blocks = "auto"`, with `null` or omitted excluded by `ArticleOptions.serialized`, enables row-block reading on regular table-list batches). The last text selections pin `entry_version: 13`, keeping version 12's quoted reader and cross-page
  aligned table-row continuation while excluding repeated top/bottom-margin `SectionHeader` running banners after their
  first observed page from discovery windows (classified on the original unmasked canonical passages before historical
  filtering, only when corroborated by parser-labelled `PageHeader`/`PageFooter` at the same slot and text, or
  appearing on consecutive pages in a margin slot uncontested by any other heading or furniture text, including single-
  or multi-box `Title` blocks, accounting for them as `other` in the ledger without advancing unread prefix frontiers),
  adding discovery prompt guidance for labeled cross-break record continuations (prompt guidance, not a hard model
  guarantee), reading outstanding document-level metadata from a canonical unmasked document context (text, tables,
  ordering, applicable source tools, and artifact candidates) while keeping record work on the filtered source,
  isolating non-contiguous fragments across intervening entries, nonblank withheld passages regardless of
  label, and every nonempty historically masked primary interval during durable adoption (including masked furniture,
  splitting v13 discovery units, preventing `_nearby` cross-mask joins and ledger coalescing, requiring table-continuation,
  inherited table-recovery, split identifying-cell, row cells, and every item-anchored leaf — direct or nested
  enclosing and local anchors, repeated identifying text within a fragment, single-cell, multi-cell, or spanning,
  across literal, supporting, repaired, and alternative spans — to share the intersection of every applicable anchor's
  contiguous fragment, and splitting reconstructed verification/shared context across masks — for all v13 owned
  records with or without `recordIdentity`, child enclosing context including partial window omissions, canonicalized
  non-parent admitted context rendering and recovery, shared verification, arbitration snippets, and v13 native
  GLiFormer fragment windows with unique window capture keys, canonical primary-range scopes for row 0 reconciled
  across reader transitions and `{ranges, row}` for sibling rows `row >= 1`, deterministic order-independent spatially
  overlapping coverage-group membership across both native and ordinary live and final publication paths without
  importing disjoint siblings across multi-generation splits, native GLiFormer provisional confirmation when a completed
  reread produces the matching saved value or confirms an absent/unprocessed field while preserving completed unselected sibling
  contributions, Pause/Stop publication of completed native windows including completed prefixes of unfinished entries
  before boundary propagation, non-colliding live and final ordinals keeping producer result indices separate from
  visible ordinals with record-scoped Evidence and token-signal path remapping, and reconciled Studio display scopes
  (including completed retained-only historical adoptions, completed historical native runs with zero-row entries and
  omitted retired placeholders, reopened split prefixes with identical live/final ordinals for 1-row-per-entry splits
  and non-colliding provisional live / compact final ordinals for variable-cardinality native splits, active
  reprocessing previews alongside retained values without inflating unreviewable counts, overlapping exact span labels,
  and denominators)), and recording
  `possible_duplicate_record_label` diagnostics over final post-children source-ordered entries when non-adjacent
  entries share a printed label without `recordIdentity: true` (preserving discovery entry indices in
  `discovery.issues` and mapping to result record indices, or `null` when a native entry yields no rows, in top-level
  `issues`). Recorded selections without an entry pin use version 9. Explicit versions 10, 11, and 12 keep their
  original reader, discovery behavior, prompts, capture identities, exact owner-scope historical coverage filtering,
  immutable `unified-records` plans (deriving collision-free per-row scopes from `native_fields.windows` and
  `discovery.entries`, establishing canonical `completedScopes` coverage for every emitted row and sibling scope, and
  reconciling interrupted pre-upgrade empty placeholders on historical native outputs without altering plan bytes), and source checks.
  With an instruction model in the fields role, version 11 asks for a source address instead of a generated
  value and quotation for `verbatim-string` leaves whose effective Evidence policy is `quoted`. This applies
  to record fields, nested lists and document metadata. Other adapters keep their own field-reading protocols.
  `@17` selects a complete offered block. `@17..22|first words|last words` selects a continuous range between
  unique literal boundaries of up to 96 Unicode code points each. `@17/r2_c1` selects a canonical cell. A cell or block can also use an exact
  substring or absolute half-open Unicode code-point offsets, as in `@17/r2_c1[120:133]`. The saved value
  preserves each raw source slice, including whitespace, and inserts one LF between blocks. The link keeps
  every span. A list item with a known table row may select its aligned continuation on the next page, e.g.
  `@17/r2_c1..18/r0_c1`, subject to the same row checks. A selection that escapes its window, crosses an
  uncertain boundary or cannot be located leaves the field empty with an `invalid_source_selection` issue.
  New version 13 selections pin `document_links: "lexical"`. A top-level quoted document scalar with a
  literal match to its final value can have a link at `["document_values", name]`, even with no records.
  The durable result stores it once on the document field. Failed windows, unread source, conflicting values
  and nonliteral readings cannot establish such links. Without the pin document metadata stays unverified.
  For historical entry version 9, value marks still skip uncelled OCR tables to preserve replay order.
  Each typed field keeps its own reading and source quote:
  for example the number `1.25` can link to the original `1,25` in `evidence.raw`. A transformation the
  source check cannot establish remains a proposal. For example, an ISO date read from a date written in words
  keeps the model's normalized value, the original quote and its spans, with support marked non-verbatim.
  A Catalog field marked `evidencePolicy: derived` also
  remains a proposal; a declared arithmetic calculation requires a supported Article method.
  Discovery reads records across physical pages within counted token budgets, discovers peer records according to
  the schema, identifies shared table qualifications, and pipelines children discovery for settled records. A child
  owns its lines and reads its enclosing record's remaining text as context. Durable runs save entries once their
  ranges and context are settled, while discovery continues over later windows. Later discoveries cannot change
  already captured calls. When a schema declares a `recordIdentity` field, discovery instead reconciles
  non-adjacent repeated labels across the document (`unique_labels`), defers entry extraction until discovery
  completes so final record ranges are settled before reading, and isolates non-contiguous fragments in entry
  prompts (`[...]`), `BlockText` gaps, children carving, and earliest-fragment table-row grounding. An entry's reply may use the served context its input leaves, with its reply reserve as
  the floor. Field instructions preserve complete source expressions and identifying qualifications, without
  field-specific cleanup.
  In a single-window uncontested entry, each value is read once (overlapping windows, failure recovery, arbitration,
  and independent heading verification may make additional readings), and a value located in its record's own text is linked by rule (`lexical`): locality uses
  the record's owned ranges, not a list item's identifying anchor cell. A missing or unlocated quote stays a proposal
  without Evidence. A record field's value its located quote does not print stays a proposal too
  (`value_not_in_quote`); where the record keeps it, that quote is linked as where the model read it: supporting,
  never verbatim, and the linker does not compare the value with the quote. Links keep record attribution context
  alongside value spans. A scalar located outside the
  record's owned ranges (inherited from a heading) requires an independent reading without the candidate value,
  using intervening source to expose superseded headings. That reading returns the field's value alone, or null,
  with no quote: only a candidate it equals receives Evidence (`verification`), at the place code located for the
  entry's own quote; a null or a different value rejects the candidate, and the check never substitutes a different
  value. Only the record's own text or its admitted context can supply that quote: intervening records are shown
  to judge supersession, not to supply inherited values. Records that share their earliest admitted heading are
  read in one call per field, up to 16 records at a time: the source from that heading to the last of them is shown
  once, each record under its own label, and each record's reading is still judged alone. With multiple inherited
  fields, sharing can require more calls than the individual check, which batches those fields per record. A child,
  a record whose context does not all precede it, and a shared reply that is not valid keep one call per record.
  Which records share a heading is known once discovery is complete: a durable run that reads entries earlier keeps
  such a value as a `verification_pending` proposal until then. A value whose own check cannot fit the verification
  budget (the source from its heading to the record is too long) stays a `verification_over_budget` proposal:
  final, so the record is saved and processing completes, with a `verification_over_budget` issue; only a failed or
  invalid reply (one that is not the value alone included) stays undecided, a `verification_unresolved` proposal.
  Disagreeing accepted values go to arbitration with their source.
  Known limits: a heading value reaches this check only when the entry model quotes the heading, although the
  entry prompt says CONTEXT is not part of the record; a model that obeys strictly leaves the field null.
  For a list item located in a single table row, entry versions 10, 11, and 12 check direct fields of top-level list
  items against that row (nested lists use record-wide lookup); version 13 also applies direct-field table-row checks
  relative to each owning top-level or nested list item whenever its anchor resolves unambiguously to a single table
  row (including repeated identifiers within one cell/row, multi-cell single-row identifiers, and direct-key fallback
  inferred independently of an enclosing table row while retaining enclosing fragment constraints when `_item_text` is
  absent, while enforcing strict exact-single-cell cross-page continuation across every quote, repaired, alternative,
  and supporting lookup path). A quote located only in a sibling row leaves an ungrounded proposal. Merged cells belonging to the
  row can supply Evidence. On versions 10 and 11, linear text lookup can bridge an aligned blank-key continuation
  when trailing columns on the first page are empty; versions 12 and 13 additionally check aligned two-cell pairs across
  non-empty trailing columns, page furniture or isolated page numbers, and repeated headers; version 12 falls back to
  a unique key cell when `_item_text` is absent or spans multiple cells, while version 13 treats an unambiguous
  multi-cell single-row anchor as its own row descriptor and falls back to unique direct keys when `_item_text` is
  absent or ambiguous.
  Items without a known table row (and nested lists on versions 10–12) use record-wide lookup (still subject to all
  applicable enclosing/local contiguous-fragment constraints on version 13). The independent reading
  names no source: when it agrees, nothing tells a value it took from another record's text from one it read at
  the admitted heading. The verification reserve (2048 tokens) can cut off a long inherited value's reading, which
  then stays an unresolved proposal.
  There is no verification switch: Studio's Pro mode (every value judged again) is retired, unmeasured on this
  version, and a request naming `verification` is refused. The
  [pipeline map](docs/extraction-experiments.md#pipeline-map) traces each method's calls.

Limitations:

- vLLM requires `/tokenize` and its reported context size. GLiFormer fields require
  their own `/tokenize` and the input ceiling from `/info`. The two CLI providers and
  the explicit OpenAI-compatible provider use conservative local budgets instead.
  Oversized input is reported, never clipped.
- `complete` applies to record values and is not a recall score: array-item
  recall and semantic correctness still need evaluation. Document fields without a
  validated link are listed as `unverified`.
- Field instructions include allowed labels explicitly: constrained decoding
  alone does not show those choices to the instruction model.
- The model judges heading applicability. A stale heading the model accepts can still be wrong.
  Standing headings can be omitted when requests have no room; long histories
  repeat context references and one omission row per range per entry in artifacts.
- Native word alignment constrains physical rows; it cannot infer a missing
  logical distinction when the learned grid is geometrically consistent. Shared
  qualification classification and complete field interpretation remain model
  decisions. Structural completion and locatable quotes do not prove semantic
  correctness.

The API is an internal processor and provides no researcher authentication.
Only Studio exposes researcher-facing operations and enforces ownership. For
canonical file details see the
[evidence specification](docs/design/2026-09-21-canonical-evidence-design.md).

## Code organization

`api.py` exposes the read-only HTTP operations; `runs.py` is a run's layout on
disk. `workflows/` is kei's DBOS application: its configuration and lanes
(`config.py`), the portable contracts (`contracts.py`), the registration of
every workflow (`registered.py`), `convert` and its cooperative cancellation
checks (`cancel.py`), the durable Extraction workflows (`durable_extract.py`,
`coordination.py`), `deleteRuns` with the boot boundary (`gc.py`, `boot.py`),
the slot lock (`slot.py`) and the `kei-worker` CLI (`cli.py`); `failures.py`
classifies what a step raised into a retry or a portable failure code. The OCR
runner lives in `kie/stages/ocr.py`, with native/Surya/VLM adapters in
`transcription/` and the layout cut in `cut.py`; `weights.py` keeps Docling's
weights where both read them without asking the Hugging Face hub. `models.py`
holds lightweight
OCR records for the API; `transcription/specs.py` owns their Docling
specifications. `kie/runner.py` orchestrates ingest and OCR;
`kie/ingest_cache.py` owns ingest generation reuse, recovery and publication;
`reuse.py` finds another run's result and ingest of the same recipe.
`result.py` publishes canonical pages and manifests; `pagefile.py` validates
their identities and hashes. `kie/vision/` owns PDF indexing, canonical
projection, page-window planning, response validation, derived checks
and grounding. `kie/passages.py` reads canonical passages for text readers.
`kie/extract/` handles dispatch, the historical algorithms and durable
publication. Its
[ownership table](docs/extraction-experiments.md#ownership) names each
module's responsibility.
The designs under `docs/design/` are the contracts that code cites as
`spec N.N` or `design §N`.

## OpenAI-compatible extraction

For a deployment-owned Chat Completions server without `/tokenize`, set
`KEI_EXTRACT_PROVIDER=openai-compatible`, `KEI_EXTRACT_URL` (the full URL ending in
`/chat/completions`, without credentials, query or fragment), `KEI_EXTRACT_MODEL` and
`KEI_EXTRACT_CONTEXT_TOKENS` (the actual context size). The launcher uses
`compose.openai-compatible.yaml` with `FREE_GPU=off`. Both roles use the same endpoint.
Keep authentication at the gateway. The server must accept image inputs and list the model at the sibling
`/models` endpoint for Studio and return prompt and completion usage, including on streams.

Policy `openai-compatible:utf8-budget-v1` reserves the UTF-8 bytes of the input payload
including the response schema, plus 1,024 tokens for framing. Set a context large enough
for this reservation, the images and the reply. The worker refuses missing
or excessive usage. The default vLLM route counts the text request with
`/tokenize`. Every PDF adapter reserves at least 1,500 additional tokens
per page, increasing with pixel area.

## Codex extraction

`KEI_EXTRACT_PROVIDER=codex-cli` selects the deployment-owned Codex login for both extraction roles;
`KEI_EXTRACT_MODEL` must name an available Codex model. The root launcher's `compose.codex.yaml` maps
`KEI_CODEX_MODEL` to it and shares Studio's login volume. Use `FREE_GPU=off` so the default GPU extraction
servers do not start. The image contains the pinned standalone Codex executable; `KEI_CODEX_BINARY` can
select another executable for diagnostics. The extraction selectors discover the login's current Codex catalog
and offer models with both image input and low reasoning effort. `KEI_EXTRACT_MODEL` remains the deployment default. Explicit choices
are saved as `codex:<model-id>` and pinned by the normal durable execution path.
The planner does not query the catalog. Before sending images the transport
checks all catalog pages in the same app-server process. An explicit refusal
of image input on any page rules out the selected model. The server must
confirm the model, OpenAI provider and an ephemeral read-only session with
network access disabled for tools. A rerouted call fails.

Each captured call starts one ephemeral app-server thread in an empty directory, with its exact saved instructions,
source and JSON schema. Shell, network tools, apps, MCP servers and delegation are disabled; any tool request or
context compaction fails the call. There is no separate extraction, result or review path.

Codex does not provide preflight tokenization or a hard per-turn output limit. Policy `codex:utf8-budget-v1`
reserves the UTF-8 bytes of the request plus 12,288 tokens for framing and the image allowance within 65,536 tokens.
The capture labels this as `input_counting: upper_bound`, never an exact count. Returned input usage must fit the
reservation, the reported model window must cover the planning ceiling, and reported output usage must fit the
saved reply reserve; otherwise the call fails before publishing values. Output limits are checked after inference.
Historical text budgets and captures retain their original policies.
Only a validated completed reply or an explicitly recoverable checkpoint
can supply a later reading.

## Claude Code extraction

`KEI_EXTRACT_PROVIDER=claude-code` selects the deployment-owned Claude Code login for both extraction roles
([ADR 0025](../../docs/adr/0025-deployment-owned-claude-code-extraction.md)); `KEI_EXTRACT_MODEL` must name a
full model ID, such as the one `claude -p --output-format json` reports in `modelUsage`. The root launcher's
`compose.claude.yaml` maps `KEI_CLAUDE_MODEL` to it and passes `CLAUDE_CODE_OAUTH_TOKEN`. Use `FREE_GPU=off`.
The image contains the standalone `claude` executable at Studio's pinned version; `KEI_CLAUDE_BINARY` can select
another executable for diagnostics. The CLI has no model catalog, so the selectors offer the deployment model only,
reachable while `claude auth status` sees a credential.

Each captured call runs one `claude -p` process in an empty directory that is also its home and configuration
directory, with its exact saved instructions, source (on standard input) and JSON schema. It inherits only the
token, locale, proxy and certificate variables. Built-in tools, MCP servers, setting sources, skills and
non-essential traffic are disabled; the structured-output tool is the only one accepted. Any other tool, server
tool, compaction, or a usage report naming another model fails the call.

Policy `claude:utf8-budget-v1` reserves the UTF-8 bytes of the request plus 4,096 tokens for framing
and the image allowance within 65,536 tokens, labelled `input_counting: upper_bound`. Reported input usage is the sum of
uncached, cache-read and cache-creation tokens. It must fit the reservation, the reported context window must cover
the ceiling, and output usage must fit the reply reserve. The CLI receives the reserve as
`CLAUDE_CODE_MAX_OUTPUT_TOKENS` but continues a cut-off reply before failing, so the output check after inference
is what holds. Historical discovery may stream partial JSON.

## Verification

From the FREE root, install once with `pnpm --filter parsing-service install:python`.
All commands use this directory's locked Python environment. PDFium, RapidOCR
and layout analysis run on CPU. Advanced transcription can contact a separate
model server. The service image runs on Linux x86_64, where the lock takes
torch and torchvision from PyTorch's CPU index without CUDA libraries.
Other platforms, including Linux aarch64, keep PyPI's wheels.

| Command after `pnpm --filter parsing-service` | Requirements and effects |
| --- | --- |
| `test` | Unit/contract checks need no database or container. Supplying the optional catalogue scan also runs layout on CPU. |
| `test:postgres` | Creates and drops guarded `free_test_parsing_*` databases on caller-provisioned PostgreSQL 17, including those for the durable replay mutation checks |
| `test:durable-replay` | Replays six recorded extractions offline on disposable PostgreSQL 17 and compares SQL histories, snapshots and Studio exports byte for byte. Requires the locked Node workspace dependencies. |
| `test:live-model` | Real Docling/layout conversions; model weights may download; no PostgreSQL |
| `test:service` | A real native PDF through a `kei-worker` process and DBOS, read back over HTTP. Requires PostgreSQL 17 and uses the local page index. |
| `test:recovery` | Worker process recovery (kill and restart, SIGSTOP, publication crashes); PostgreSQL |

Database tiers require `PARSING_TEST_DATABASE_URL` naming an existing disposable
database: user `postgres`, loopback host, port 5432, database `free_test_*`.
The account must be able to create databases. The guard runs before connecting;
tests never fall back to a runtime database URL. Tests create and remove fresh
databases per case. Recovery and service checks spawn `kei-worker` processes.
Durable replay runs the worker’s extraction code against a migrated database
as its restricted worker role.

Most PDF inputs are generated within the test temporary directory. The goldens
and the `native-report` durable replay case pin the SHA-256 of the committed
eight-page A4 text PDF `tests/fixtures/synthetic-main.pdf`. Regenerating that
PDF changes its bytes and requires updating its pins. The other five durable
replay cases each use their own generated PDF and truth file. The
[fixture guide](tests/fixtures/durable-replay/README.md) lists the cases and
capture procedure. A few catalogue-layout cases need a scanned catalogue
spread; they skip unless `PARSING_FIXTURE_DIR` supplies one as `scan.pdf`. The
service smoke uses the generated eight-page native PDF by default, or
`KEI_SMOKE_PDF` for a supplied native document.

For direct diagnostics, with the run directory and source inbox configured:

```bash
KEI_SYSTEM_DATABASE_URL=… pnpm --filter parsing-service worker  # separate terminal/process
pnpm --filter parsing-service serve
```

There is no migration command: `DBOS.launch()` migrates `kei_dbos`.

The database-free conversion and extraction CLIs are
`uv run --no-sync kei-exp --help` and
`uv run --no-sync python -m kei_exp.kie.extract.run --help`, run in this
directory.
