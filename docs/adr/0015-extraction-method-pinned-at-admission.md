# 0015: Extraction Method pinned at admission

Date: 2026-09-29. Status: accepted; amends 0011 (the Extraction Model Choice is
submitted with each start, not applied from the account per request); amended
by [0017](0017-durable-extraction-control-and-call-checkpoints.md) (the pin
applies to each durable input selection), on 2026-10-12 (single Run shows
no method and submits the saved one), on 2026-11-02 (Studio's Article
default). [0045](0045-an-article-runs-one-method.md) will pin one Article
method on every new Producing Input Selection.

## Context

The Parsing Service exposes independently configurable extraction and grounding
methods, and Humanities Researchers need to try them from Studio. Before this
change, Studio applied the account's Extraction Model Choice to every request
at the moment it was made, and forwarded nothing else. With more choices, that
pattern would let queued or recovered work run on settings saved after it was
started. It would also leave a run's details unable to say which method it was
admitted with.

## Decision

- **Extraction Method Settings live in the account's configuration.** They are
  part of the one Model Configuration document, as a required
  `extractionSettings` member with one member per strategy (Article and the unified Catalog preference). `{}` means the Parsing Service's defaults
  (for Article, see the 2026-11-02 amendment).
  They are edited on the page's Advanced tab through the same draft, Apply and
  Discard. They never hold a key and never edit an Extraction Schema.
- **A start submits what it showed.** Every single, batch and suggested-batch
  start sends the Extraction Model Choice and the applicable settings it
  displayed ("Saved advanced settings"). Admission compares them with the
  account's saved ones, in the same transaction that writes the Extraction.
  That transaction takes the Source Document rows first (sorted), then the
  configuration row `FOR SHARE`, so the comparison is ordered against the
  configuration write. A changed method is refused as `method_changed` and
  nothing starts. A repeated request with the same identity replays before
  today's settings are consulted; this includes a batch request that waited for
  an equal one.
- **Execution reads only the pinned method.** The Extraction (and its Batch
  Extraction) records the admitted method; each durable input selection pins
  the method it was saved with, the first one the admitted method. The
  Parsing Service captures the effective models, options and protocol
  versions per selection, and call captures carry only that method, also
  after a restart.
- **Batch identity includes the active method.** Equal-selection reuse compares
  the pinned method for the batch's strategy. Settings for the other strategy
  do not affect it.
- **The Parsing Service stays the authority.** Studio's copy of the method rules
  (`packages/extraction/src/extraction-method.ts`) is pinned to the Python
  validator by shared fixtures. The service re-validates every request.

## Consequences

- A start can be refused because the settings changed after its summary was
  shown. Applying in the same page updates open start views, so only a change
  made elsewhere produces this refusal.
- Extraction details distinguish stored method settings and resolved model
  choices from the historical execution records preserved by the Parsing Service.
- Equal settings do not promise identical output across runtime revisions.
- A later narrowing of the method contract can leave stored methods that fail
  validation (`invalid_extraction_method`). "Effective method: Not recorded"
  means the resolved configuration is absent; it does not indicate whether a
  stored method is supported.
- Direct API clients must now send the `method` intent with every start.

## Amendment (0017, 2026-10-05)

The [durable-only amendment of ADR 0017](0017-durable-extraction-control-and-call-checkpoints.md#durable-only-amendment)
extends the pin from one admission to each linked input selection: each
selection pins its requested method, and a later immutable selection may be
adopted at a paused boundary. Valid requests admit durable work directly.

## Amendment (2026-10-12)

Single Run shows no method: its summary left the tab strip with the one-row
layout on 2026-10-03. Run saves pending schema edits, then reads the account's
saved Extraction Model Choice and settings again and submits them, so admission
pins what was saved at that read. A `method_changed` refusal means they changed
between that read and admission: Run reads them once more and retries, and a
second refusal starts nothing ("Your saved settings changed. Run again."). A
re-read that switches to the Unified Catalog Method drops the run's recipe,
which that method does not take. Batch and suggested-batch starts still show
the method they submit, and Extraction details (History's technical details)
show the method a single Run was admitted with.

## Amendment (2026-11-02)

Studio began submitting `REFERENCE_ARTICLE` explicitly for an account without
saved Article settings: the whole source, with large checks in windows
(`grounding_overflow=windows`). At that rollout the service ran an omitted
`options.article` without windows, and admission still accepted the explicit
`article: null` sent by an older Studio page for such an account.

Today Studio and the Parsing Service share the windowed reference method.
Omitting `options.article` selects it. The service and Studio admission both
refuse explicit null.

## Amendment (2026-11-16)

Unified is the only Catalog method, for single and batch admission and the Python CLI. Generic and recipe
executors, their settings, the recipe selector and the rollout gate are removed. The forward migration removes
retired account Catalog preferences without converting character limits into token budgets, preserving live
unified overrides and Article settings. It drops `extraction.catalogRecipe`. Existing generic/recipe pins are
no longer executable; drain their work before deployment and start fresh Extractions where needed.

Article's semantic, quoted, span and off verification remain live. A Schema Revision without `recordScope` remains
an editable Studio draft and still waits for the researcher's strategy choice before admission. This decision
changes the supported product method; it makes no new claim about held-out accuracy.

## Amendment (2026-11-21)

Unified Catalog defaults 12 replaces defaults 11: the independent reading of an inherited value answers with the
value alone. Only one defaults version is admitted, so the stored pins of the replaced one are neither kept beside
the new one nor left for the contract to refuse. The forward migration `20261121T1855_unified_defaults_12` moves
them to 12 in an Extraction's and a Batch Extraction's requested settings, in each input selection's method and
resolved options, and in the captured effective configuration with its digest. What a run recorded about itself is
not rewritten: snapshots, plans and call captures still name defaults 11, and a selection keeps its digest. Drain
queued and running Extractions before deployment; Resume and Retry then run the existing selection under defaults
12. The 2026-11-16 retirement deleted pins that had no current equivalent; these pins have one, because defaults 12
accepts every defaults 11 request.

History distinguishes stored selection settings from recorded execution plans. It shows every saved execution
record for that selection, including both versions when a run resumed after an upgrade. A plan can precede its
first model call. A snapshot's own execution record, when present, describes its publication; retained values can
come from earlier executions and keep their lineage. History never infers a missing execution record from the
migrated method pin or another snapshot.

## Amendment (2026-12-01)

Unified Catalog defaults 13 replaces 12 and retires inherited-value LLM verification. Quoted-policy
scalars deterministically located in the record's own text or its admitted heading or enclosing context
keep their lexical Evidence link directly; unlocated or missing quotes stay proposals (`_reviewable_scalars`),
and conflicting located readings still arbitrate.

After all Extractions drain, `20261201T1200_unified_defaults_13` advances the Catalog method in Extraction
and Batch Extraction settings, both selection pins and the effective configuration with its content digest.
Selection digests and historical results, plans, corrections, captures, finalized inputs and checkpoints retain
their original contents. Resume records a new execution plan for 13, reuses unchanged discovery and entry
checkpoints, and makes zero verification calls.
