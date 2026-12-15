# 0017: Durable Extraction control and call checkpoints

Date: 2026-10-04. Status: accepted; amends
[0012](0012-one-durable-execution-layer.md) (Extraction status authority) and
[0015](0015-extraction-method-pinned-at-admission.md) (method pins per input
selection); amended by [0018](0018-value-disagreements-stay-saved.md)
(Article scalar readings, review coverage).

## Context

One researcher-visible Extraction must survive cooperative pause, revised
settings, retries and live review without losing completed work. DBOS alone
cannot carry that lifecycle: an attempt that returns at a pause boundary is
runtime-successful while the Extraction is Paused, and DBOS messages cannot
establish which committed correction context a new call captured.

## Decision

- **The coordination head owns the visible lifecycle; DBOS dispatches and
  recovers attempts.** Immutable linked execution selections and a restricted
  PostgreSQL coordination schema (`extraction_runtime`) hold durable controls,
  call captures and checkpoints, and feedback publication. DBOS enqueue and
  recovery drive attempts but do not define the researcher-visible lifecycle.
- **The Parsing worker stays restricted.** It has no access to the
  application `public` tables or Studio's `dbos` schema, and receives only
  narrowly granted coordination routines that validate attempt fences and
  immutable inputs. Studio publishes corrections and eligible guidance
  revisions in one transaction.
- **Every provider call is a checkpoint.** It durably captures its inputs and
  context before invocation and commits its output before acknowledgement.
  A failed response stays immutable history of its attempt; a later attempt
  reuses only successful outputs, for unchanged call inputs.
- **Pause drains; Resume links.** A paused attempt drains and exits, releasing
  capacity; Resume creates a linked attempt that reuses eligible saved work.
- Stable source anchors and result identities are distinct from
  schema-dependent work-window boundaries.
- Review reads each value through its immutable producing schema, and an
  approval or rejection binds to the model version actually reviewed.
- Article aggregation retains historical lineage and explicit scalar proposals.
- Cleanup of a deleted graph's native history waits for the Parsing worker's
  boot boundary, so cancellation alone never proves quiescence.
- **No legacy compatibility.** There is no legacy result reader or identity
  mapping, protocol-0 fallback, Cancel-to-Stop translation or mixed-protocol
  export. Retry applies to durable attempts in the same Extraction.
- Rejected: DBOS rewind and rewriting an old admitted method, because both
  would corrupt historical attribution; another job scheduler; worker access
  to researcher account configuration; weaker source Evidence requirements.

## Consequences

- An Extraction's status comes from its head, not from DBOS as 0012 derives
  other work's status.
- Each linked execution selection pins its method. The selections stay fixed during
  ordinary execution. The [defaults 11 to 12 migration](0015-extraction-method-pinned-at-admission.md#amendment-2026-11-21)
  updated executable pins and preserved historical plans, snapshots and call captures.
- The DBOS application versions stay `studio@1` and `kei@1`: durable attempts
  are new workflows, not changed ones.
- The [product contract](../product-contract.md) states the Extraction
  contract, and the
  [durable execution design](../design/unified-durable-execution.md) its
  workflows, queues and cleanup.

## Durable-only amendment

2026-10-05. Admission, readers, review, finalization and exports use the
durable model alone. Successful admission commits the Extraction, its durable
head and its workflow enqueue in one transaction. A public Extraction row
without a live coordination head is not listed or opened. The worker registers
only `convert`, `deleteRuns` and the durable `extractDurableV1`,
`extractionCallV1` and `deleteDurableHistoryV1` workflows; durable attempts
keep the `kei-extract` lane. Garbage collection keeps a run while a surviving
revision or any durable head, tombstoned heads included, pins it, and deletes
a deleted graph's DBOS history only after its native calls are quiescent.
Project summaries and activity count an Extraction as extracted once it is
COMPLETED or any of its result/decision pairs is finalized, and as reviewed
once a pair is finalized, whatever its processing state. This amendment
supersedes [0016](0016-review-drafts-on-a-running-extraction.md).

## Admission amendment

2026-10-05. Valid requests admit durable Extractions directly. There is no
release flag, environment switch, disabled-admission error or non-durable
fallback.

## Live results amendment

2026-10-06. The results rail follows the latest saved results while a run
reads, instead of staying on the first saved cut; only an explicitly opened
cut (a finalized review, a saved-correction link, History's "Open") stays put.
A finished unified Catalog entry retains its verified (from defaults 6, code-located) Evidence links at once.
Article captures independent grounding batches in one planning round and retains
the union of their available replies when that round yields or finishes; a pause
or stop leaves the preceding saved cut intact. Pause, Resume, Retry and Stop take the run button's place.

New input selections pin field preview transport version 1. Earlier selections retain their captured transport during recovery and replay. Article and Catalog field calls for version 1 use the same transport to show read-only previews. A preview follows the active capture and attempt. Text becomes visible during generation, including inside list items, and a field is marked complete when its JSON value ends. Saved results, evidence, review and export use the checked reply. A provider returning a single response yields no intermediate text.

Discovery's reply is streamed by the transport only: the captured request is
sent unchanged plus the provider's `stream` and usage options, and the call is
read, checked and committed exactly as an unstreamed one (a server that ignores
the stream answers once and is read as before). While it is generated, the
worker shows the places it has completed, and the planner the records
earlier windows found, each with the text up to its window's next place, as
DBOS events Studio reads for display only; nothing in a run reads them back,
and failing to write them never fails a call. The source shows each as a
dashed record preview, whose limits may still change. A record the saved plan
lists (the whole list, or the unified Catalog's partial list while discovery
still reads) shows the text it owns as a light-blue highlight with a solid
underline, which replaces its preview and stays until the run settles. Both
are drawn as Evidence marks are, in a blue no field has. A record block is
never Evidence: it is no link, and nothing selects, reviews or exports it.
(Until 12 November 2026 a record showed as one mark on the block it starts
in; until 26 November 2026 as an ink outline.)

While Article is streaming an object, a completed top-level string field can already open a preview of its unique exact printing. The open field keeps growing without a preview. This navigation uses the pinned source and creates no reviewable value.

During a live Article or Catalog run, a saved provisional string value may also
highlight its unique, exact occurrence in the pinned source as a dashed preview.
Repeated text, partial words and missing text do not create previews. They are
labelled not verified, stay separate from saved Evidence and review decisions,
and disappear when verification replaces them or the run settles. Reloading
reconstructs them from the saved values and source; previews never enter an
export.

A unified Catalog's `records` include one uncontested, schema-valid scalar value across proposals
when no accepted value occupies that field. Durable publication retains that
same scalar, ungrounded unless it is a record field's proposal with the reason
`value_not_in_quote`: its located quote is then its Evidence, supporting and
never verbatim (entry version 9). The
`proposed` diagnostics keep each proposal’s quote and reason, and `evidence`
contains accepted links and those quotes. Competing proposals
never choose a winner, and this projection never reconstructs list identities.

NuExtract entry calls also stream at the captured transport, including a new
physical Retry of an already finalized request. Guard `nuextract-item-text-v1`
stops a run of adjacent identical array objects only when their nonempty
`_item_text` is found in the source, the run exceeds both 32 items and twice the
overlapping source occurrences plus eight, and its objects occupy at least 2048
UTF-8 bytes. It saves an explicit failed call with no finish reason or invented
usage, pauses new admission, and becomes Failed after admitted calls drain. It
never removes values or repairs JSON. A buffered response gets the same check but
cannot be stopped early. Alternating items, scalar repetition and unclosed
strings are not detected, and legitimate expansions may still trip the
heuristic. Successful checkpoints stay unchanged; an unchanged Retry can fail
again. After the Extraction becomes Failed, a researcher can use Change inputs
to select an available instruction model for fields, save and apply the
selection, then Resume. The new model handles remaining work and re-reads
provisional records; saved values, Evidence and their producing inputs remain
historical. A different model does not guarantee complete lists.
Before deployment, verify on the target vLLM build that streamed prompt usage
matches preflight counts and closing a response releases the server request.

## Discovery guidance amendment (2026-10-07)

New record-boundary discovery inputs exclude field-value correction examples;
those examples still guide value extraction and the other existing stages.
Captured `omissions` records each excluded revision with reason `stage`.
The composer-1 exact-input protocol remains unchanged: already finalized
requests and checkpointed answers are never recomposed. This narrows which
guidance belongs to the discovery task, without changing workflow steps or the
DBOS application version.

## Whitespace-loop stream guard amendment (2026-12-02)

A first schema-constrained instruction-model record or entry call that streams
on field preview transport version 1 is closed once 256 consecutive JSON
whitespace characters appear outside strings, including on a new physical Retry
of an already finalized request. The call is saved as the failed `length` call
the whitespace recovery already admits, so its one bounded retry follows at
once instead of after the loop fills the served context. No usage is invented
and no partial value is kept. Earlier selections without field preview keep
their buffered transport and wait for the provider's length limit as before; a
buffered or completed reply is never cut. Bounded retries and prompt-only
fallbacks are not guarded.
