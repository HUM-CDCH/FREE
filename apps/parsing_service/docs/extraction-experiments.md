# Extraction stages and controlled experiments

New Extractions follow [ADR 0050](../../../docs/adr/0050-vision-first-extraction-and-box-evidence.md).
`extractDurableV1` verifies the source pin and passes the PDF to
`run.dispatch`. The two strategies use the same reader. Each paid response has
its own checkpoint. The coordination routines publish retained Snapshots.
The [Catalog benchmark](../experiments/catalog_quality/README.md) runs the
reader on synthetic PDFs offline or against a loopback model server.

```mermaid
flowchart LR
  P[Verified PDF] --> I[Page images and numbered lines]
  I --> R[Independent readings]
  R --> V[Validate values and references]
  V --> G[Locate printed words]
  G --> M[Merge in page order]
  M --> O[Values, Evidence, disagreements and coverage]
```

## Ownership

Modules below are relative to `kie/extract/` unless prefixed with `kie/`.
The historical text readers and experimental controls are retained for
replay and controlled comparisons.

| Module | Responsibility |
| --- | --- |
| `kie/passages.py` | Verify canonical files and expose stable passages/tables; outside `kie/extract/`. |
| `run.py` | Check the pinned source and select the PDF reader or a historical method. |
| `kie/vision/projection.py` and `page_index.py` | Project indexed words into canonical pages, check ink, render pages and dispatch local scan OCR. |
| `kie/vision/engine.py` | Plan, continue, budget and merge independent readings. |
| `kie/vision/prompt.py`, `reply.py` and `verify.py` | Build requests, validate replies and check derived values against independent readings. |
| `kie/vision/ground.py` | Select literal word boxes, supporting Evidence or a page-only reference. |
| `rendering.py` | Expose block types and table cell spans to the model while retaining exact canonical text. |
| `spans.py` | Offer exact generation-scoped source ranges and intact canonical cells for compact grounding decisions. |
| `routing.py` | Map assembled values to their actual reply occurrences and order whole verification units with exhaustive unresolved fallback. |
| `method.py` | Validate explicit experimental choices; enforce the Article context ceiling. |
| `contexts.py` | Partition whole passages or structural groups with disjoint primary ownership, inherited heading context and optional overlap; assemble or reconcile values without hiding scalar conflicts. |
| `article.py` | The Article implementation: the document's one root read from each value context, assembled across contexts, resolved when split, and grounded. Bounded contexts are sized against the document-value request. |
| `resolution.py` | Resolve split-source Article readings and filter assembled list occurrences; retain disagreements and assembled items when resolution fails or is unsure. |
| `assembly.py` | Article's document values over contexts, policy, scheduling and routing of fixed record values through `grounding.technique` (shared with grounding-only experiments), and the version 1 artifact with its fingerprint and prompt version. |
| `stages.py` | Article's value prompts (guardrail, schema instruction), the document and record value requests and their conformance, value helpers, and the record merge. |
| `schema.py` | The extraction schema as Studio's editor writes it: the strict reply schema, the field notes a prompt lists, `conform`, and evidence-policy resolution. |
| `calls.py` | Historical text calls route through `complete`, including budget checks, model execution and attempts. PDF calls use `complete_vision` on the durable planner or a direct multimodal adapter. |
| `llm.py` | The protocol adapters `OpenAIChat` and `NuExtractChat` (request construction, the one explicit unsupported-format fallback, the HTTP call) and `parse_json`. |
| `gliformer.py` | Native GLiFormer fields over discovered entries, with no chat emulation or value repair. |
| `models.py` | The deployment's extraction models, their permitted roles and defaults, a run's choice, and `ROLE`/`Router`: which role and chat serve each stage. |
| `tokens.py` | Count requests via the serving endpoint or the pinned conservative policy for compatible HTTP and CLI providers. |
| `grounding.py` | Ground Article values in their passages. The `semantic`, `quoted`, `spans` and `off` techniques share one call shape; `technique` maps `article.grounding` (omitted: `semantic`) to one, and `assembly.py` calls it without knowing which. |
| `acceptance.py` | Type Catalog values to their fields. |
| `value_mark.py` | Place historical text selections on printed PDF words and check embedded layers against visible ink (ADR 0031). |
| `scan_mark.py` | Align historical text blocks to measured words on the crop, without changing canonical text. |
| `kie/local_ocr.py` and `kie/vision/rapid.py` | Verify and run RapidOCR offline for both pages and crops. Desktop uses the model archive pinned by `kie/vision/desktop_rapidocr.json`. |
| `streamed_fields.py` | Project partial JSON chunks from streamed Article and Catalog field calls into read-only completed-field previews (re-exported by `workflows/streamed_fields.py` for DBOS workers). |
| `locate.py` | Locate a quoted value in a block's own text as raw code-point spans, matching on a normalised view that maps back to raw offsets. |
| `windows.py` | Partition Catalog source Units into counted windows with optional overlap. |
| `catalog_result.py` | Place values and expose common canonical spans and cell Evidence. |
| `unified.py` | The unified Catalog, result version 3: per-stage budgets resolved from the served context, record discovery, then each entry's extraction, an independent reading of each value inherited from a heading, and arbitration. |
| `discovery.py` | The unified Catalog's source units, counted windows and record discovery with its source ledger. |
| `durable.py` | Plan and capture calls for every method: planning runs the algorithms against committed call outputs, and an unexecuted request yields to the durable workflow instead of reaching a provider. |
| `captured_provider.py` | Send the saved request. For PDF calls verify the rendered images against captured descriptors before hydration. |
| `retained.py` | Bind validated stage values to stable record and field identities and publish retained snapshots. |
| `experiments/extraction/` | Register inputs/comparisons, capture and resume calls, and analyze completed cells. |

These are ordinary Python functions. There is no plugin graph or separate
service per stage. Strategy differences reflect source structure: an Article is
one document-level object read across the whole source; historical Unified entries own
disjoint source spans (which may be non-contiguous fragments separated by
intervening records, withheld passages, or historically masked intervals).

Article assembly keeps each list item's contributing positions in its conformed
readings alongside its value. Equal items in separate source contexts keep separate origins; an
overlap join keeps only the positions that contributed that occurrence. Resolution
filters these assembled items and moves their origins and overlap diagnostics to
the retained positions. Nested list positions remain part of their enclosing item. Grounding checks those
origins first and still searches all remaining contexts when unsupported. An
origin identifies where a value was read; the verifier decides whether the
source supports it.

## Pipeline map

How one production Extraction runs, from its pinned input selection to the saved
values Studio reads. Studio owns Schema Suggestion and Interaction model calls;
this service owns every Extraction model call and grounding. Each immutable
input selection pins its Schema Revision, Source Representation Revision and
method; later calls never substitute a newer revision for those producing inputs.

### Admission, source and publication

| Step | Owner |
| --- | --- |
| Pinned selection and dispatch | Studio's [`initializeDurableExtraction`](../../../packages/extraction/src/durable-repository.ts) stores the immutable executable schema, method and source pins. Its reconciler dispatches `extractDurableV1` with only protocol, Extraction ID and attempt ID; the worker reads the selection through restricted [`coordination`](../src/kei_exp/workflows/coordination.py) routines. |
| Effective inputs | [`effective` / `plan_next`](../src/kei_exp/workflows/durable_extract.py) validates `run.ExtractRequest`, resolves and saves effective model routes, options and protocol versions for that selection, then reuses those captured inputs on recovery. An unservable model choice  is refused before a new provider call. |
| Pinned input | `plan_next` verifies the original PDF for the PDF reader. For historical methods it loads canonical `Evidence`/`Passage`s with [`passages.load`](../src/kei_exp/kie/passages.py) and refuses a generation different from the source pin. [`run.dispatch`](../src/kei_exp/kie/extract/run.py) selects the reader by its pin. |
| Captured calls | [`CapturePlanner`](../src/kei_exp/kie/extract/durable.py) reserves exact model requests and correction context before execution. [`extractionCallV1` / `invoke_capture`](../src/kei_exp/workflows/durable_extract.py) durably saves each response before acknowledgement. Recovery and unchanged-input Retry reuse committed successful outputs; failed responses remain attempt-specific history. |
| Result assembly | [`run_vision`](../src/kei_exp/kie/vision/engine.py) merges grounded PDF readings. For text pins [`assembly.artifact`](../src/kei_exp/kie/extract/assembly.py) and [`unified.extract`](../src/kei_exp/kie/extract/unified.py) assemble the Article version-1 and Catalog version-3 internal results, including values, Evidence and diagnostics. Unified execution/discovery records and entry work are assembled in memory; deleted stage files are not checkpoints. |
| Retained publication | [`retained.publish_values` / `publish_final`](../src/kei_exp/kie/extract/retained.py) bind stage values to stable record and field identities and retain producing selections and producer Evidence. PostgreSQL's `publish_snapshot` checks the values against the producing schema. [`publish_result`](../src/kei_exp/workflows/durable_extract.py) completes publication before the attempt's acknowledgement. Nothing publishes an extraction result beside a parse run. |
| Studio read and review | The [`durable repository`](../../../packages/extraction/src/durable-repository.ts) reads fixed snapshots and numbered correction versions. [`kei-evidence`](../../../packages/extraction/src/kei-evidence.ts) projects producer Evidence against the pinned Source Representation; corrections and finalization use the durable routes. No legacy workflow or HTTP artifact reader participates. |

### Model calls

The PDF reader uses `extract` and `continue` for fields. Requests with stage
`verification` use the reasoning role without Project examples. See
[`CapturePlanner.complete_vision`](../src/kei_exp/kie/extract/durable.py).

### Historical text calls

Each row is one call purpose: the stage label its `Call` records, the role
[`models.ROLE`](../src/kei_exp/kie/extract/models.py) assigns it, who prepares
the source and builds the prompt and reply schema, and who interprets the answer.

| Strategy | Stage → role | Initiated by | Source, prompt and reply schema | Interpretation |
| --- | --- | --- | --- | --- |
| Article | `document` → fields | [`assembly.document_values`](../src/kei_exp/kie/extract/assembly.py), per source context | [`stages.extract_document`](../src/kei_exp/kie/extract/stages.py): `_instruction` over the document fields, the context's complete text as `text_of` or `rendering.structured_source`, [`schema.json_schema`](../src/kei_exp/kie/extract/schema.py); counted, 2,048 output tokens | `schema.typed_reading` validates scalars, drops invalid array members and reports `invalid_value` via `stages.validated_reading`; contexts assembled by `contexts.assemble_document`; listed as `unverified` |
| Article | `record` → fields | [`article.document_root`](../src/kei_exp/kie/extract/article.py) / [`source_batch.read_source_batch`](../src/kei_exp/kie/extract/source_batch.py) / [`premise_windows.PremiseWindows.finish`](../src/kei_exp/kie/extract/premise_windows.py) (`_answer`), per value context or premise synthesis | [`stages.record_request`](../src/kei_exp/kie/extract/stages.py) under `stages.DOCUMENT`, `source_spans` batch (`BODY_PROMPT`/`BODY_PROMPT_V2`) and window (`ArchiveWindows`/`PremiseWindows`, `ARCHIVE`/`ARCHIVE_V2`) prompts, or `premise_windows.REDUCE` for top-level derived scalar synthesis over collected premises; counted; the reply may use the served context the input leaves, at least 4,096 tokens (compact bulk-list roots and premise synthesis can reserve 512) | `schema.typed_reading` validates scalars, drops invalid array members and reports `invalid_value`; `source_spans` materializes verified selections directly into Evidence; contexts assembled by `contexts.assemble_document` |
| Article | `arbitration` → reasoning | [`resolution.resolve`](../src/kei_exp/kie/extract/resolution.py), [`derived.checked_values`](../src/kei_exp/kie/extract/derived.py) (`check`), and [`source_batch.py`](../src/kei_exp/kie/extract/source_batch.py) (`check_missing_text`, `check_boundaries`, `read_source_batch`) | `RESOLUTION` (or `RESOLUTION_V2` under `batches_version=2` on `source_spans`) over the document opening, scalar readings and assembled list items with source snippets; independent derived-premise and calculation verification in `derived.py`; and subject/missing-text resolution, list-boundary verification, and `@rows` list-item classification in `source_batch.py`; counted batches | A chosen scalar or NONE replaces its conflict; lists keep selected occurrences with their original origins; derived and operand checks accept only independently confirmed values. UNSURE, invalid replies or failed calls preserve safe abstention/assembly; failures remain recoverable attempt-local history |
| Article | `grounding` → reasoning | [`assembly.ground_records`](../src/kei_exp/kie/extract/assembly.py) → `grounding.technique` (default `semantic`), each eligible claim first in the context its value was read from (`routing.verify_routed`), skipping when `grounding=off`, excluded by schema `evidence_policy`, already grounded by `source_spans`, or reused from early first-window support | [`grounding.verify`](../src/kei_exp/kie/extract/grounding.py): `RECORD_GROUNDING` (`semantic`, which also asks once per list item for the evidence attributing its claims), `QUOTED_GROUNDING` or `SPAN_GROUNDING`, the record's scalar fields, each claim beside the scalar fields of the list items enclosing it, and complete evidence; per-batch reply schema enumerating eligible labels; counted, 2,048 output tokens (`semantic`: more when its longest possible reply needs them), batches split to fit | `grounding.verify` accepts only offered labels (and, when quoted, exact substrings with attribution) as `Link`s; each eligible ungrounded claim is checked by the model, stopping at first support (skipped, disabled, or budget-refused claims in `routing.py` stay visibly ungrounded) |
| Unified Catalog | `discovery` → reasoning | `discovery.discover`, per counted source window, with bounded splitting on failed replies | `discovery.DISCOVERY` (or `discovery.DISCOVERY_V13` under `entry_version=13`, adding labeled cross-break continuation guidance), also identifying shared table qualifications | Locate copied starts in source; unique neighbouring-line starts can be relocated; unresolved ranges remain explicit |
| Unified Catalog | `discovery` children → reasoning | `discovery.children`, per settled window of records while discovery continues | `discovery.CHILDREN`, lines of each enclosing record | Children own whole lines, keep a parent reference, and read its remaining text as context; invalid children are dropped |
| Unified Catalog | `entry` → fields | `unified._Run.entry`, per counted window of record text with overlap and bounded context | `unified.ENTRY` (or `unified.CHILD` for carved children), field notes and reply schema; native GLiFormer fields instead call `gliformer.read_entry` through `calls.structure`. Version 11 instruction adapters select quoted `verbatim-string` leaves by source address; typed and derived fields use `{value, quote}` | `_Checker` validates types, located quotes and list ownership; child scalars can use their enclosing record context; disagreements and partial observations stay explicit |
| Unified Catalog | `verification` → reasoning | `unified._Run._verify`, per candidate batch | `VERIFY_RECORD` reads a scalar located outside its record (inherited) afresh, without its candidate; records sharing a heading are read together (`VERIFY_RECORDS`, `_Run._shared`); the reply schema is the field's value alone, or null, per label | Values located in the record are linked `lexical` without this call; an inherited value is accepted only when the reading equals it, at the place code located for the entry's quote, never corrected; a null or different reading rejects it, a reply that is not a value stays undecided, and a check that cannot fit is a final `verification_over_budget` proposal |
| Unified Catalog | `arbitration` → reasoning | `unified._Run._settle`, per disagreeing scalar | Candidates and source snippets (`ARBITRATION`) | Keep the chosen candidate or retain the disagreement |
| Unified Catalog | `document` → fields | `unified._Run.document`, per counted window over every admitted line | `unified.DOCUMENT` uses the same address or typed candidate as an entry for each document field | `contexts.assemble_document` keeps list occurrences and scalar conflicts. With `document_links=lexical`, a literal quotation for a settled top-level scalar can supply document Evidence. Other fields remain unverified. |

Article counts every request on the serving endpoint of its role
([`tokens.counters_for`](../src/kei_exp/kie/extract/tokens.py) over `/tokenize`, or an explicit upper-bound framing
budget for providers without `/tokenize`) and refuses when either role's context size is unknown. Unified Catalog also
counts every request: chat stages budget input as the served context minus the stage's reply reserve (or the method's
custom ceiling) and send the reply reserve as `max_tokens` (while an entry chat call sends the served context its
counted input leaves, keeping the reserve as its floor); native GLiFormer fields calls count text and native schema on
`/tokenize` against `max_input_tokens` without a chat reply reserve.

Every chat row above sends its request through the same execution seam,
[`calls.complete`](../src/kei_exp/kie/extract/calls.py) (native GLiFormer fields
calls use [`calls.structure`](../src/kei_exp/kie/extract/calls.py)):

1. `models.Router.for_stage` picks the chat serving the stage's role. The
   run's routes come from `models.chats_for`: the run's `options.models` over
   the pinned defaults of that text method. New PDF calls default to the instruction model for both roles.
2. With a counter, the request is counted; one that does not fit its output
   allowance in the served context is a failed `Call` and is never sent.
3. The adapter in [`llm.py`](../src/kei_exp/kie/extract/llm.py) builds and
   sends the HTTP request. Both adapters send temperature 0 with thinking off.
   `OpenAIChat` requests strict `json_schema` output and repeats the request once without it only
   after a 400 refusal that names structured output as unsupported; nothing
   remembers that refusal for later calls. `NuExtractChat` sends the reply schema
   as its template (`nuextract_template`) and the instructions in
   `chat_template_kwargs`, passing the stage’s user message unchanged. A schema it
   cannot express raises `TemplateError`, with no fallback to another model.
4. Truncation (`finish_reason: length`) and unreadable JSON produce a failed call with a null answer.
   Article value stages (`document` and `record`) set `require_object=True`, so a non-object
   reply to their object schema also fails (`ok=False`). Catalog discovery and entry receive
   parsed non-object replies and use their `reply_malformed` window-split recovery.
   Reported input usage must match an exact count. For an upper-bound counter,
   the reported count must be positive and within the reserved bound.
5. Every attempt becomes a `Call`, the refused one included, in order.

`llm.parse_json` removes a leading thinking envelope and a code fence before
decoding. Its only extension to RFC 8259 syntax is to accept literal control
characters inside strings, preserving their exact value. It rejects NaN,
Infinity, -Infinity, numbers that overflow to infinity, and unpaired UTF-16
surrogates. Malformed structure, missing delimiters, trailing objects and
truncated replies still fail.

A provider exception (connection error, timeout, HTTP error) is not a `Call`:
[`invoke_capture`](../src/kei_exp/workflows/durable_extract.py) marks that
capture failed, and the attempt is acknowledged as `capture_failed` once the
committed responses of its other calls are compiled. `calls.complete` owns no
prompt, reply schema, conformance or grounding decision, and makes no retry of
its own.

Pause and Stop are cooperative. A durable attempt stops at its coordination
boundaries: the planner checks the attempt's intent before it plans, and a
capture checks it again, and must be admitted by `begin_call`, before its
request is sent. A request already in flight finishes first.

## Article choices

Omitting `options.article` runs the shared Article default: the complete source
as one value context, semantic grounding, and overflow windows for oversized
checks. The service records these options explicitly, as Studio does. Explicit
null settings and retired Article keys are refused. Every Article artifact
records its method version, options and completion dimensions.

| Option | Effect | Requires |
| --- | --- | --- |
| `reading=source_spans` | Quoted verbatim record fields select original OCR slices by address. LF separates blocks. Oversized or refused roots use counted windows with addresses restricted to their offered passages. Accepted full-source batches with archival leaves record `source_batch_version=2`. | New full-source semantic admissions with instruction models. |
| `reading=source_batch` | Read the document body and eligible repeated lists in separate calls. Validate selections against the pinned source and retain their links. An inapplicable or refused batch uses the literal reader. An accepted run records `source_batch_version=1`. | Full context, semantic grounding, plain rendering and instruction models in both roles. Pinned historical selections keep this reader. Earlier selections may omit it. |
| `document_overflow=batches` | On input overflow, divide record and metadata schemas independently between top-level fields. Partition overflowing source into whole passages. Metadata reserves 2,048 reply tokens per call. Other passages still contribute values with incomplete source coverage when one cannot fit. | New admissions. Earlier pins keep their original requests. |
| `object_batches=split` | Split an oversized object recursively between children. Assemble the original paths before completing the field. Array items stay together because independent responses have no shared item identity. | New batched admissions. |
| `batches_version=1\|2` | Under `batches_version=2` on `source_spans`, eligible non-derived multi-page documents (`>= 3` nonblank pages, no bulk `@rows` list, exact counter, both roles `>= 8,192` tokens, overhead `<=` half usable input capacity, `> 6,144` source tokens) preflight bounded windows satisfying the 12,288-token partition feasibility ceiling (preferring section boundaries without carrying earlier headings; actual generation may still use remaining capacity in the served context) while keeping fitting document metadata whole under the fields endpoint's original budget (including on automatic full-context v2 record fallback, while explicit `context=bounded` keeps its explicit ceiling); across all `batches_version=2` admissions (including NuExtract and both full and bounded context modes), metadata-only Articles skip nonexistent record-request overflow planning, both metadata-only and mixed Articles start document-metadata planning from the complete unmasked canonical source independently of record partitions or record-primary masking and preflight `document_request` on outstanding non-carried document fields plus `DOCUMENT_REPLY_TOKENS` when `document_overflow` is absent (partitioning whole passages on overflow, refusing indivisible oversized passages before capture, preserving per-batch document completion through final publication, confirming successful rereads of unmarked document fields, restoring displaced historical document values at conflicted scalar or nested composite paths (including on interrupted multi-window prefixes before Pause/Boundary adoption and when a sibling batch fails) while preserving updated non-conflicted siblings and clearing stale `completedDocumentFields` markers, excluding individually completed current-selection fields from mixed provisional publications, invalidating prior `completedDocumentFields` markers strictly against the immutable generation cut, supporting historical-only final publication and acknowledgement, and on metadata-only Articles requiring at least one carried value with a populated scalar leaf to bypass `RootUnanswered` when all metadata calls fail); wholly masked canonical sources (including after schema replacement removes record fields) also preflight canonical metadata regardless of `batches_version` when `document_overflow` is absent, skip compiling unread record fields so no missing `absent` record rows are fabricated, and suppress false `derived_unavailable` diagnostics; on `source_spans`, exact single-block/cell literals above 96 code points are accepted only after validating multi-block range integrity and rejecting any ambiguous endpoint anchor independently, batch-body and archival selection prompts (`BODY_PROMPT_V2`/`ARCHIVE_V2`, including `PremiseWindows` with archival leaves) discourage printed field-name prefixes, and resolution recognizes repeated/reprinted entries. Omitted or `1` retains legacy single-call, batch-eligibility, and unmasked document-window behavior. | New `source_spans` admissions pin `2`; explicit integer `1` or `2`. |
| `context=full\|bounded` | The complete source (with optional recall partitioning under `batches_version=2` on `source_spans` when eligible, or served-context fallback on overflow), or whole canonical passages partitioned when needed under `context_tokens` (default 12,288, at least 8,192), output reserves included. A refused bounded call never falls back to the complete source. | |
| `overlap_passages=0..2` | Preceding passages as context that never changes primary ownership. Tables are indivisible; an oversized passage is refused, never clipped. | `context=bounded` |
| `grouping=structural` | Keep a heading with its first body block and tables with adjacent captions and footnotes, across page furniture; carry the latest heading into continuation units. An oversized group is refused intact; no heading hierarchy or cross-page table is inferred. | `context=bounded` |
| `rendering=structured` | Expose canonical block IDs, labels and pages, and table cell IDs, rows, columns, spans and roles. Every source character is kept; the markup is counted, so it can raise cost or cause refusal. | |
| `grounding=semantic\|quoted\|spans\|off` | Source-label verification; exact source-substring checks with model-attested attribution; span IDs chosen from offered canonical ranges, with quotes rebuilt from the source; or no links. A valid substring and the model's attribution are not independent proof of semantic correctness. | |
| `grounding_overflow=windows` | A claim whose check over a whole context exceeds the reasoning budget (`grounding_exceeds_budget`) is checked next in that context's two halves of passages, halved again when refused, at most three times (`routing.WINDOW_DEPTH`), stopping at support: each claim checks at most 14 windows of a refused context (2 + 4 + 8), and claims at the same window in the same round share its pass. A single passage or an eighth that still does not fit keeps the refusal. Without it the refusal stands, as before. Records `grounding_overflow_version`. | grounding |
| `evidence_policy=schema` | Apply the schema's `evidencePolicy` metadata (below). | `quoted` or `spans` grounding |

Separate from distributed Studio selection pins (`ARTICLE_PIN_KEYS` and `UNIFIED_KEYS` in `packages/extraction/src/extraction-method.ts`, where `options.article.row_blocks="auto"` is included for full-source `source_spans` admissions), `ArticleOptions` also exposes experimental Parsing Service flags (`form_layout="spatial"`, `field_localization="sections"`, `allow_partial_localization=True`, `reply_budget="context"`), while `row_blocks="auto"` remains configurable explicitly in direct requests (`null` or omitted excluded by `ArticleOptions.serialized`). In `assembly.fingerprint()`, `article.py`, and `assembly.py`, these flags enter `assembly.fingerprint()` AND emit their top-level version keys (`form_layout_version`, `field_localization_version`, `reply_budget_version`, and `row_blocks_version: 1`) on the Article artifact. On `UnifiedOptions`, `row_blocks="auto"` (only `"auto"` accepted when present; explicit `null` rejected) records `effective.row_blocks = "auto"` in `unified-execution.json` for non-durable, non-GLiFormer Catalog runs without `recordIdentity`.

### Normalized dates and numbers in Article

The `source_spans` reader can verify a complete ISO day returned for a quoted record `date` field or date array.
The selected passage or table cell must contain one or more matching spellings for that day. Recognized forms include
`2024-03-08`, `8 marzo 2024`, `8 March 2024` and `March 8, 2024`, with full month names. The record keeps its ISO value.
Evidence carries the primary source spelling in `location.raw` and its half-open Unicode offsets in `location.spans`,
with any repeated equivalent spellings retained in `location.alternatives`.
An invalid day or a solely numeric slash date leaves the value ungrounded.
Older pins keep their original passage-level verification. When the researcher requests the printed wording
of a date, a `verbatim-string` selects that wording directly.

A number such as `1.25` already keeps its printed decimal comma `1,25` and offsets when the selected
passage or cell contains a unique unambiguous printing. No exchange rate, scale or unit conversion is inferred.

### Calculations and summaries in Article

In an editable Article template, open **Template actions → Edit as code**. Add a record field like the following
to `schemaNodes`, then choose **Save**. Preserve IDs when editing existing fields.

```json
{
  "id": "inventory-change", "name": "inventory_change", "type": "integer",
  "description": "Change in inventory between 2023 and 2024, in units (2024 minus 2023).",
  "evidencePolicy": "derived",
  "calculation": "difference"
}
```

A declared `sum`, `difference`, `product` or `ratio` takes exactly two printed operands. The description identifies
their roles and units. Difference subtracts the right operand from the left. Ratio divides the left by the right.
Two independent reads select each operand by its block, unique quote and complete numeric literal.
FREE verifies the Unicode offsets and computes the result using exact rational arithmetic. The first two context
spans identify the operands in operation order. The remaining spans provide their attribution. Missing operands,
a repeated printing, equal operands with indistinguishable quotes, disagreeing locations, division by zero and results that would need
rounding leave the field empty. Plain signed integers and unambiguous decimals with a point or comma are accepted.
Grouping separators, parenthesized negatives and percentages require interpretation and are refused. For example,
opening 20 and closing 25 give a difference of 5 with both source locations preserved.

The operator belongs to the saved Schema Revision. An existing derived field without an operator retains its
independent model check. For a summary, choose `"type": "string"` and describe the question, scope and expected level of detail.
A child inherits the policy of its object or array and may override it. The batch reader asks for a typed
answer and the IDs of all source blocks needed to establish it. An independent reader answers the same
field from those complete blocks without seeing the proposed value or saved correction examples. It identifies the subject, reconstructs
the operands and calculation for a number, and selects the numbered lines or sentences that establish the
answer. A whole block is available when the full text is required. Numeric, boolean, date and allowed-label
answers must agree. For differently worded free text, a further comparison checks the proposed assertions,
subject and scope against just the selected excerpts. Accepted answers retain a primary passage and every
cited range, including its part of the primary passage, as context spans. They have `verbatim: false`.
Missing premises, a rejected answer or a check that cannot fit leaves the scalar null. Unsupported entries
in arrays of scalars are omitted as required by their item type.

This path requires an Article record field, plain full-source semantic settings and instruction models in both roles. On the `source_spans` reader, an oversized request for a top-level derived scalar
collects up to eight global block addresses per field during each ordinary window read. The writer receives only the
collected passages for that field. The independent reader checks the full collected set, including passages the writer
did not cite. Each window must answer successfully. A foreign ID, a refused window or premises exceeding the synthesis
budget leaves that field empty. Exhaustive counts or absence inferred from the selected subset are unsupported. The
ordinary window reads continue to provide other fields. Each window reports `selected` with addresses, `none` when it
has no relevant passage, or `uncertain` when it cannot decide. A final artifact records the collection separately from
published Evidence in `premise_collection` version 2. Per-field reports name the canonical segment IDs and window index;
`invalid` and `failed` distinguish malformed reports from unanswered windows. The full reader records validated proposal
source IDs before the independent check. An indexed path in this full-mode audit identifies the original proposal occurrence,
before omitted items are compacted. Nested derived fields still need the successful full-source
batch. When the source fits, derived templates include the complete admitted text so premises on
different pages can support one answer. A source-order issue, withheld nonblank text, previously completed
source masked by adoption, or an adapter unable to check premises sends ordinary fields to the fallback reader
and leaves derived values absent with `derived_unavailable`. The historical `source_batch` reader also abstains
on derived fields when the full request exceeds its context. Earlier selections use the method they recorded. The calculation
does not change verification of fields declared `valueSource: document`. Those remain document-level metadata.

With `evidence_policy=schema`, each schema node's `evidencePolicy` decides
whether its values are verified: `quoted`, `derived` or `unverified`. A node
without one inherits the closest parent's policy, defaulting to `quoted`; an
explicit child policy overrides its parent; an explicit null is rejected. Values
under `derived` or `unverified` are kept unverified: listed in `ungrounded` with
an `evidence_policy_skipped` issue, and counted in `grounding_eligibility` (all
and eligible record leaves, skipped paths and policies);
`completion.eligible_grounding` reports only the eligible set (`not_applicable`
when it is empty). `derived` describes eligibility; it does not verify a
calculation. Without this option the metadata prunes nothing.

When an Article record reply reaches its output limit, the reader bisects its source context at a passage boundary and reads each half again. Completed sibling calls remain reusable. An indivisible passage that still exhausts the reply budget stays incomplete. Only successful reads contribute values and primary source coverage.

For semantic checks over multiple contexts, the first source context's validated top-level scalar fields can be checked while later reads run. A saved link can be used in the settled result when the verifier's scalar attribution context is unchanged. Otherwise the settled record goes through the normal check. During streaming, Studio can also navigate to a unique printing of a closed text field as a read-only preview.

Across value contexts, `contexts.assemble_document` keeps every array item in
reading order. An item equal to one an earlier context returned is joined only
when the two contexts share source that prints it exactly once
(`overlap_items_joined`); other equal items stay and are named as
`possible_repeated_items`. Objects merge field by field, and a disagreeing
scalar is null with its conflict recorded. From Article version 12, a split
source's readings are then resolved by the reasoning model: it chooses a
document value or NONE, or keeps the disagreement with UNSURE, and filters the
assembled list to the document's own items. Kept occurrences retain their reply
origins; dropped readings and items stay in issues. A failed resolution retains
assembly and does not force Pause. Earlier fixed-upstream artifacts replay
without a resolution call.

Article emits one document root without an inventory field. A long list is restated item by item, so the root's reply
keeps at least 4,096 tokens. Bounded contexts normally reserve at least as many tokens as the input.
For `object_batches=split` with multiple field groups, the window may use more than half the context.
The reply floor is then capped by the remaining capacity, still at least 4,096 tokens. A durable call
fits whole correction examples above that floor, then gives the spare capacity to the reply. The captured request records
its exact examples, the omitted ones and why, the tokenizer identity and the
token budget (counted input, context ceiling, reply allowance); a guidance edit
never recomposes a started call or a retry of an unchanged selection.

`completion` separates processing, attempted source
coverage, grounding, document fields and record recall (always `unmeasured`),
and `complete` is false: successful calls and linked fields cannot establish
that every array item was found.

A request exercising the structural input:

```json
{"strategy": "article", "article": {
  "context": "bounded", "context_tokens": 12288,
  "rendering": "structured", "grouping": "structural", "grounding": "quoted"
}}
```

## Catalog choices

The unified Catalog (`options.unified`) gives every nonblank source line one
ledger disposition: `entry`, `other`, `unresolved` or `withheld`. Its windows
read the whole admitted text. A window that cannot be read leaves its range
unresolved rather than clipped. Run directly (`run.extract`, as the study and
evaluation harnesses do), a failed call, a request the server refuses for itself
(a non-transient HTTP error) included, fails only its window, which is halved or
left failed and visible. A durable Extraction halves a window only for a
discovery or entry reply cut off at its token limit, or a reply that parses but
is not the requested object. Discovery also halves a window whose copied
boundary cannot be located uniquely in its source line, within the existing split
bound. Superseded replies retain their calls and issues; only final readings own
source text, and exhausted recovery leaves affected text unresolved. Any other
failed call, such as a reply
`llm.parse_json` cannot read, or a provider exception fails its capture, and the
attempt is acknowledged as `capture_failed` (above). A record the supplied
source ends inside, with no unread text after it, ends `source_end` and does not
make boundaries incomplete. Nonblank withheld text anywhere in the source,
counted in `processing.source.unread`, makes processing incomplete, so a durable
Extraction over it does not publish as complete. The internal result carries the execution record
(pins and resolved budgets), the discovery record and each entry's work.
The final snapshot keeps the execution and discovery records as diagnostics.

## Research boundary

The methods adapt published ideas rather than replicate published systems:
bounded decomposition, stable source IDs, overlap, explicit nulls, deterministic
verification and schema or glossary context. Structural grouping adapts
[BLOCKIE's linked-block idea](https://arxiv.org/html/2505.13535v1) using
canonical labels, without an LLM rewriting the source or proof of block
independence. Literal quoted-source checking follows the decoding constraint in
[LMDX Algorithm 2](https://arxiv.org/html/2309.10952v2), without its coordinate
training or voting. Trained models, coordinate embeddings, supervised SCRI/GEC
training, stochastic voting, VLM crop rereading, learned routing and cross-unit
semantic reconciliation are not implemented.

### Reading a long source with an open-weight model

| When the limiting factor is | FREE path | What to measure |
| --- | --- | --- |
| Finding one printed value in an unfamiliar document | The [source tools experiment](../experiments/source_tools/README.md) exposes the canonical page starts, headings, search hits and bounded text reads. The model navigates without a response grammar. Code materializes a selection from the pinned source. | Compare the entire returned value and its location with independent gold. The trace distinguishes requested actions from tool dispatches and records input and output tokens. |
| Fitting document-level fields and their source into an Article request | New admissions count the rendered document-field request. The reader can divide top-level fields, split objects between children or partition source passages. Arrays stay intact. | Check field accuracy, array multiplicity, unresolved conflicts and the number of calls on the same document. |
| Covering every Catalog record | Discovery tracks source ownership across windows. Each discovered entry gets its own reading. An anchored table item uses the canonical cell geometry to constrain which printed row can supply its Evidence. | Score record recall and the correct row or cell for each field. Account separately for unread ranges and provisional values. |
| Resolving contradictory readings | Article and Catalog retain alternatives and use a separate reasoning role where arbitration is required. Review can inspect retained values and Evidence from the pinned generation. | Score support for the specific field and record alongside the value. A locatable quote alone measures occurrence. |

Native Docling blocks and cells already supply layout for these paths. The source outline uses those labels directly, so it can also navigate a page whose headings the parser missed. The experiment adapts windowed navigation and source offsets described by [SWE-agent](https://github.com/SWE-agent/SWE-agent), [PageIndex](https://github.com/VectifyAI/PageIndex) and [LangExtract](https://github.com/google/langextract).

The [registered Article comparison](../experiments/article_candidates/RESULT.md) found lower value F1 and supported yield for its candidate on the tested PLOS papers. For a different prompt, decoder or model, use a fresh held-out cohort and keep the source generations, schemas and scorer identical across arms. Report field scores, evidence attribution, calls, tokens and wall time together.

## Run a study

From this service directory, the study harness registers an immutable comparison
and runs it cell by cell:

```sh
.venv/bin/python -m experiments.extraction.register DIAGNOSIS_ROOT MANIFEST.json
.venv/bin/python -m experiments.extraction.study validate MANIFEST.json OUTPUT_DIR
.venv/bin/python -m experiments.extraction.study preflight MANIFEST.json OUTPUT_DIR
.venv/bin/python -m experiments.extraction.study run MANIFEST.json OUTPUT_DIR
.venv/bin/python -m experiments.extraction.analyze OUTPUT_DIR REPORT.json
```

Registration pins source PDFs, every canonical JSON file, generations, schemas,
gold, scorer, implementation files, method settings and model endpoint metadata.
Any changed pinned input refuses execution, so a code, schema or policy change
needs a new registration. `register` freezes a six-paper annotated development
corpus and ten example PDFs that are not public, so the registered studies
cannot be rerun from a public checkout. `run` resumes an interrupted cell only
when its next request exactly matches the captured one; saved replies count as
reused, not fresh inference. The runner starts no model service and supplies no
credentials. Small development samples cannot establish generalization, and
model links are not an independent semantic grounding score.

Each study's protocol was declared before its results were inspected:

- R3, structured Article input: [rendering protocol](../experiments/extraction/rendering-protocol.md) (`experiments.extraction.register_rendering`).
- R4, structural grouping: [grouping protocol](../experiments/extraction/grouping-protocol.md).
- R5, fixed-upstream grounding: [grounding protocol](../experiments/extraction/grounding-protocol.md) (`experiments.extraction.grounding_study`).

## Focused table-discovery validation

`experiments.extraction.table_discovery` compares an exact captured discovery
request with the version 9 scope and shared-qualification classification. Its
synthetic controls cover primary tables, internal tables, indices repeated in
prose and nested requested records. Each printed line is a synthetic passage;
this tests discovery and ownership, not canonical table cells or field accuracy.
Replay requires identical requests and never falls back to inference.

`experiments.extraction.table_discovery_full` runs the actual configured method
over an immutable canonical generation. It does not patch prompt constants. Its
reference declares ordered entries with exact ranges, resolved ends and parent
links, plus aligned field records. The same structural scorer gates both
experiments; a correct start count cannot hide an unresolved end, excess source
ownership or a lost parent. Field comparison uses NFKC, casefold and whitespace
normalization, with no punctuation removal.

The full runner retains final serialized HTTP attempts after adapter/template
construction, successful responses, loaded application hashes, image identities
and the model revisions each server reports. Headers and credential URLs are
excluded; missing serving metadata is recorded as unavailable. The module docstrings give
the commands and input formats. Keep source documents, captures, annotations
and results outside tracked files. These bounded development checks and repeated
greedy runs do not establish general accuracy or deterministic model output.

## Iterative evaluation against a golden workbook

`experiments/extraction/iterative_eval.py` is the developer loop for "pilot a few
documents, then run the whole set": it reads a golden Excel sheet, extracts
through the service's own entrypoint, and scores field-level precision, recall
and F1, compared as multisets after NFKC, casefold and whitespace normalization.
Its module docstring defines the sheet format and the metrics, and
`iterative-eval.example.json` shows the configuration.

```sh
.venv/bin/python -m experiments.extraction.iterative_eval gold     CONFIG.json  # inspect how the sheet was read
.venv/bin/python -m experiments.extraction.iterative_eval run      CONFIG.json  # pilot, then full; both scored
.venv/bin/python -m experiments.extraction.iterative_eval pipeline CONFIG.json  # the fixed three rounds
.venv/bin/python -m experiments.extraction.iterative_eval report   CONFIG.json
.venv/bin/python -m experiments.extraction.iterative_eval compare  BASELINE.json CANDIDATE.json
```

Documents are canonical runs: name existing runs in `runs`, let the harness reuse
a run under `runs_root`, or point it at a PDF it parses first (a born-digital PDF
needs no model server). It never starts a service, supplies credentials or
touches PostgreSQL. Each cell's model calls are captured under the output, so an
interrupted run resumes from the exact saved requests and the full phase only
extracts the documents the pilot did not.

### The fixed three-round pipeline

`pipeline` runs `PILOT_1` over the first two documents in upload order (or the
pair named by `pilot_documents`), `PILOT_2` over the same two with `PILOT_1`'s
shadow-review differences as patterns-only guidance, then `BATCH` over every
document with `PILOT_2`'s. Each round writes `metrics.json`, `report.md` and
`status.json` under `rounds/<round>/` (the label lower-cased) beside its
resumable cells; the manifest pins the schema, options, gold digests and each
round's guidance digest, and `metrics.csv` and `metrics.xlsx` hold one row per
round. Guidance is applied by the harness's own field-role wrapper
(`GuidanceChat`); it never enters a durable admission or a product fingerprint.

Metrics per round: micro, macro and per-field precision, recall and F1; presence
and exact-cell accuracy; evidence-anchor coverage (populated, grounding-eligible
record leaves carrying a locatable anchor: coverage, not correctness); and
shadow-reviewer effort (`edited + rejected + added + deleted`). Catalog records
align to gold rows one to one by the record-identity field (`identity`,
defaulting to `amino_acid_hydroxyproline_value` when the sheet has that field
and to the first field column otherwise); unmatched records are reported, never
counted as correct. `exhaustive` (default true) decides whether a prediction
with no gold counterpart is a false positive or an unscored extra.

Strict normalized matching is the primary score. A judge, when the
configuration's `judge.enabled` is true, sends only the pairs strict matching did
not confirm to the reasoning model and reports its own precision, recall and F1
beside the strict numbers, with judged and unjudged counts; a pair whose judge
call failed stays unjudged. It records every request and verdict under the
round's `judge/` and is a diagnostic, not ground truth.

### Running the watcher on a developer deployment

A developer deployment runs the evaluator as a profile-gated Compose service, so
the production stack starts nothing extra unless an operator asks for it:

```sh
docker compose --profile eval up -d eval_watcher
```

The watcher polls every `FREE_EVAL_INTERVAL` seconds for a Project Context that
has both a current `projectSpreadsheetVersion` with rows and at least one Source
Document whose canonical run is on the host. It builds the Extraction Schema
from the gold header columns (`FREE_EVAL_STRATEGY=article` by default), writes
the stored gold rows back to a workbook, runs the fixed pipeline with the judge
on (`FREE_EVAL_JUDGE=0` turns it off), and records one `EvaluationRound` per
round — `PENDING` before the run, then `SUCCEEDED` or `FAILED` with its metrics
and pins. A gold version that already has rounds is skipped, so restarting the
watcher does not duplicate work, and a new gold upload is a new version
evaluated on its own.

Model endpoints default to the deployment's extraction server
(`KEI_EXTRACT_URL`/`KEI_EXTRACT_MODEL`); `FREE_EVAL_FIELDS_URL`/`_MODEL` and
`FREE_EVAL_REASONING_URL`/`_MODEL` point one role at a separate server. The
watcher image is `Dockerfile.eval-watcher`: the parsing service plus its dev
dependencies and the `experiments/` harness. The production image is untouched,
no evaluation route is added to the Parsing Service, and Studio only reads the
recorded rounds.
