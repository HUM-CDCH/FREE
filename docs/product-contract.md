# FREE product and safety contract

The normative contract for authentication, persistence, deployment, database
lifecycle and verification. The [README](../README.md) is the short
getting-started guide; the [deployment](operations/deployment.md) and
[local development](operations/local-development.md) runbooks cover running
FREE.

FREE lets humanities researchers turn source documents into structured,
evidence-grounded extraction results and review them.

## FREE Desktop

The installed desktop application serves one researcher in a local OS profile.
Release desktop builds bundle Node.js 24 or 26 (with required MSVC 14 CRT
libraries on Windows) and Python 3.13 with locked PyTorch/Docling/`transformers`
dependencies (CPU wheels on Windows/Linux x64 and built-in Metal/MPS GPU
acceleration on macOS arm64; Surya 2 and Granite Docling v2 2B run locally via
`transformers` using pinned weights downloaded only on explicit confirmation).
The Windows installer keeps Tauri 2's online WebView2 bootstrapper when WebView2
is absent. Tauri locks its private archive and starts one TypeScript writer over
inherited pipes. There is no HTTP listener for project data. The local writer uses SQLite with WAL and full synchronization, persisting projects, source revisions, multi-template revisions (`extraction_schema` and `schema_revision`), project chat (`project_chat`), extractions, and review decisions locally. A committed turn binds the attempt, input selection, result version, values, evidence and coverage. Following an unclean exit the researcher must request resumption. Resume explicitly retries unresolved requests and can incur another charge. There is no automatic retry after interruption. A stopped extraction cannot be resumed.

Desktop uses the same [PDF reader](adr/0050-vision-first-extraction-and-box-evidence.md),
schema and durable value contracts as the service. New Article and Catalog
extractions pin `reader: "vision-v1"`. The local writer sends page images to
the selected image-capable model. It verifies the pinned PDF and manifest,
reserves text, image and reply context and retains descriptors and digests
in replay keys v4. Rendered image bytes stay out of SQLite. The PDF reader
works sequentially on Desktop. Live text previews and text-only vLLM
token counts do not apply to page requests.

Earlier Article and Unified Catalog selections retain their original
settings on Resume and input changes. With replay keys v3 and HTTP
destinations for both roles, Article can issue two independent calls at a
time. Earlier keys and CLI destinations keep serial Article dispatch.
Provisional Article Evidence can carry `partialRecord: true` only before
final arbitration.

For historical vLLM extraction, the local writer can preflight the actual messages with
the selected server's `/tokenize` route. The writer checks the connection before
each request and keeps credentials out of the reader. A probe binds the
tokenizer and served context to the attempt. Its fingerprint accompanies saved
answers for replay. The smaller of the configured and served contexts applies.
A changed fingerprint or a mismatch with reported prompt usage invalidates
the budget. Historical byte-budget answers, servers without the route or a
usable probe fingerprint, and other providers retain conservative budgets.

Desktop copies source files locally. Layout, optional OCR and optional
TableFormer run locally. TableFormer has its own verified revision and applies
to native text. Completed results may carry additional review checks. Local
Multilingual E5 checks unusual readings, and mDeBERTa checks Catalog Evidence.
Token judgments require the calibrated checkpoint, chosen log probabilities
and exact output byte alignment. Missing inputs leave the corresponding
judgment unavailable. Checks are independent of researcher decisions and
their absence cannot invalidate an extraction.

Desktop queues imports and document reprocessing in one local conversion
queue. Estimates use the page count of the staged or stored PDF and include
earlier work across projects. A failed count must not block import. Counts
for staged files and conversion timings used for estimates stay in memory.
Reprocessing binds the request key to the project, document, current source
revision and conversion settings. Only a successful conversion of that
revision may publish its successor. Publication and queue completion commit
together. Existing extraction pins and results remain usable. Interrupted
work requires explicit retry. An initial import can retain the readable
pages with an explicit warning about the missing ones. A reprocessing
attempt with unread pages cannot replace the previous revision. A known
incomplete reading must be reported before dispatching extraction calls.

For word highlights on scans, Desktop offers a RapidOCR model download
in Easy setup and PDF models. The installed runtime contains the reader.
The reader takes its PP-OCRv6 small detector and recognizer and its mobile
orientation classifier from a pinned wheel. Verify its length and SHA-256 before use. Copy only the
three named models to a private directory. The isolated CPU process
verifies each file against its own digest before inference. Never load
code from the download or select a system installation. Without a verified
download, the PDF reader still sends page images to the chosen model.
If a location cannot be verified, a
page reference alone remains ungrounded. For historical text readers only
local crops are processed and failure leaves the original block in place.
Placement cannot edit a transcription or previously published Snapshot.

During supported HTTP field calls with replay keys v3, Desktop can show
a read-only preview scoped to the current running attempt and selection.
The writer screens partial text before projection and projected fields
before display. Only completed source selections resolve to pinned text.
Previews remain in memory. Replay, review and export use committed data.
A transport interruption never triggers automatic inference replay. A
recognized whitespace loop in a schema-constrained vLLM record or catalog
entry is a classified result. After saving that outcome, Web and Desktop
can send one separately recorded recovery with a stricter grammar. Both
calls may be billed. A second loop stops the attempt. An ordinary reply
length cutoff can still trigger the Article method's usual subdivision.

Reopen a template from any PDF in its project to recover the latest eligible
generation or proposed edit. A request that used a PDF keeps the original
reading even after reprocessing. Deleting its PDF ends recovery of that work.
A finished generation may be saved only on its unchanged base revision.
A generation without a base can initialize a first template only while
the editor still has no template or draft. Proposed edits require review.
Discard retires the chosen proposal and earlier finished edits on that base.
Local recovery never repeats an inference request.

Clearing the project conversation also retires its outstanding proposals
and generations awaiting recovery. The confirmation explains that saved
templates and extractions survive. Finish or stop live conversation requests
first. See [ADR 0029](adr/0029-the-researcher-clears-the-project-chat.md).

Starting or retrying a Batch Schema Suggestion uses the selected PDF
revisions and the assigned model directly. Desktop checks the destination,
credential generation and source pins again before dispatch. The selection covers
1–50 Source Documents. Retry uses the same revisions. An interrupted attempt
requires explicit retry. The last settled proposal survives failure or stop.
Saving a suggestion creates an ordinary template with Record Scope unset.

After confirmation, Desktop stores each project spreadsheet upload as a new
local version containing the first worksheet's headers and nonblank rows.
Backups include these rows. Generating a template from a spreadsheet uses the
headers locally and retains the version and column-to-field mapping. It sends
no spreadsheet content to a model.

Local PDF and review model weights, including RapidOCR, optional CUDA,
and the optional Codex runtime (`codex-app-server`) require explicit user
confirmation before download or installation, and SHA-256 verification against
the pinned manifest before installation and use. Recheck RapidOCR availability
before reusing cached scan words. Local GPU and
memory detection runs strictly on-device inside an isolated native host helper
(`free-hardware-1`, zero external CLIs, zero network or telemetry), stays in
host memory only, never enters SQLite, `preference`, `source_revision.info`,
backups, archives, exports, logs, or AI provider requests, and never starts a
download without explicit user confirmation (user-initiated local diagnostic
reports may append one coarse summary line such as `GPU nvidia, 12 GiB` or
`GPU none` only from an already-ready cache entry, without serials, UUIDs,
LUIDs, PCI bus addresses, or paths).

Codex (`codex-cli`) is optional: its absence, version mismatch, or integrity
failure disables only the Codex provider and never prevents launching FREE,
reading the archive, running local PDF/OCR, or using other configured providers.
Each desktop release compiles its pinned Codex release catalog (version, tag,
variant, target, archive size and SHA-256, expanded size, manifest fields, and
the exact allowed file inventory with per-file sizes, SHA-256 digests, and
execute flags). Codex downloads use only official HTTPS GitHub Releases
(`github.com` redirecting solely to `release-assets.githubusercontent.com` or
`objects.githubusercontent.com`), verify the downloaded archive SHA-256 from
disk, extract strictly catalog-listed files via streaming TAR verification into
a private local directory (`<app_local_data_dir>/codex/<version>-<sha12>/`)
outside `archive/`, and publish atomically. Release builds verify installed
Codex integrity against the compiled catalog (rejecting missing, altered, or
extra files and symlinked paths), fail closed on any mismatch, and never fall
back to a global `codex` binary on `PATH`. Explicit confirmation is
required for binary and weight downloads (local PDF/OCR weights, optional CUDA,
optional Codex CLI) and Codex sign-in. Applying provider settings saves
the assignments directly. User-initiated chat, template generation and edits,
result corrections and extractions send directly to the assigned provider.
Only the assigned provider may receive those inputs. The Assistant model
interprets document chat messages, answers questions and proposes result
corrections. The Template model generates templates and proposes edits.
Display the recipients before sending. A changed destination requires a
fresh decision. A document chat message is limited to 20,000 characters.
An empty model answer is an error.

Resume is bound to the displayed selection and control version. Desktop
shows a possible repeat charge inline for unresolved requests. If either
assignment changes, the user may explicitly resume with the displayed saved
models when their connections remain available, or restart the document
with the current models. Batch resume skips changed destinations.
Extraction calls time out after 30 minutes without new response data.

For Codex (`codex-cli`), researchers sign in from the app via a restricted OS
browser launch (`openCodexLoginUrl`), strictly limited to official
`https://auth.openai.com` OAuth and device endpoints (`/oauth/authorize`,
`/oauth/authorize/`, and `/codex/device`) while keeping the Tauri webview
confined to the app origin (`http://tauri.localhost` on Windows,
`tauri://localhost` on macOS/Linux) with new windows and downloads denied. FREE
runs Codex with a private `CODEX_HOME` (`codex-home`, a canonical non-symlink
sibling directory of `archive/` in release builds), separate from `~/.codex`,
and keeps both `codex-home` and the managed `codex` runtime directory excluded
from backups, archives, exports, SQLite, and logs. Persistent Codex session
credentials use the OS system keychain via Codex's native keychain store
(`cli_auth_credentials_store="keyring"`, keyed per canonical `CODEX_HOME` under
`"Codex Auth"`), cleared on in-app sign-out, with zero plaintext `auth.json`
fallback; if the OS keychain is locked or unavailable, sign-in surfaces
`keyring_unavailable`.

API keys for HTTP provider connections (`ollama`, `openai`, `anthropic`,
`google`, `openai-compatible`, and `vllm`, including NuExtract on `vllm` for
Schema Suggestion and field extraction) remain memory/session-only by default, with optional
persistent OS keychain storage (`@napi-rs/keyring`) bound to the local profile,
connection, provider, and canonical endpoint (`v2` connection-scoped binding
with an optional generation suffix for staged replacements and lazy re-keying
from legacy `v1-model` entries on load). Official hosted
providers (`openai`, `anthropic`, `google`) enforce their fixed official HTTPS
hosts; custom gateways use `openai-compatible` or `vllm`. Claude Code
(`claude-code`) uses the user's locally installed `claude` CLI and external
authentication (`claude auth status`) with independent auth-epoch/account
pinning, isolated empty working directories, strict environment allowlisting
(never inheriting Anthropic API keys or base URLs), stdin-only prompts, no
tools or session persistence, and hard failure on any tool or permission event.
No credentials, session secrets, or auth URLs ever enter project data, backups,
archives, history, SQLite, diagnostics, or exports. The desktop does not use
OIDC, PostgreSQL or DBOS. It does not import, expose or synchronize web
projects.

The rules below govern the web deployment. Its authentication, ownership and
durable execution requirements continue to apply independently.

## Product contract

FREE's normative product and safety contract is:

1. **Authenticated ownership.** Every Project Context, source document,
   schema, extraction, evidence link, and review decision belongs to an
   authenticated Researcher Account. Reads and writes are scoped to that
   researcher. Static assets, health endpoints, `GET /api/auth/session` and
   the OIDC login/callback/signed-out endpoints may be public.
2. **Real authentication paths.** Local development uses an isolated mock OIDC
   provider through the same authorization-code, session, and ownership path
   used with Microsoft Entra. Production uses a single-tenant Entra
   registration; the local mock cannot be enabled there.
3. **Schema-guided extraction.** A researcher creates a Project Context,
   ingests PDFs, defines and approves an extraction schema, and runs the
   canonical extraction path over the Project Context's source documents.
   Schema suggestion feeds this path; it is not a competing extraction mode.
4. **Evidence and review.** Every populated extraction value is paired with
   locatable source evidence or visibly marked ungrounded. A value not printed
   as such in its linked Evidence is a hint for the reviewer, not a decision.
   Repetition elsewhere does not make the linked passage uncertain. FREE derives
   no confidence score from this hint, and only a researcher's decision approves a
   value. Completed Article and Catalog extractions use the same two signals for Studio’s *Check first*
   order. One identifies a model reading with uncertain output tokens. The other
   identifies an unusual value among the same Field’s readings in this Extraction.
   The token signal is calibrated for one instruction checkpoint only; it is
   unavailable for readings by any other model, including the Qwen4 model of
   `compose.qwen4.yaml`.
   Studio also identifies a scalar both techniques could not assess. A local
   model also compares a saved Catalog value with its linked Evidence and can
   abstain if the Evidence or model input is unavailable.
   Each reason belongs to its result snapshot and scalar path. An arriving
   assessment preserves the researcher's open edit.
   Approve, reject and typed edit decisions are revisioned corrections
   of stable saved values, saved in numbered Project decision versions; a value
   the extraction found nothing for can only be filled in, by an edit. An
   individual table-cell approval belongs to its result snapshot and Decision
   Version. The researcher can reopen it in another browser. Other cells keep
   their own review state. One decision version can approve or undo several
   named cells, each still an individual approval. A researcher can instead edit one
   cell to their own value: the edit is that cell's decision, bound like an
   approval; the reviewed value and its exports carry it, and undoing it restores
   the extracted cell. A whole-table decision alone cannot establish
   individual cell approvals. A concurrent write reports a conflict. Review is finalized only by an explicit action on one named
   result snapshot and decision version, never by saving a correction, and
   finalizing never freezes the Extraction. For historical Article selections
   read in separate parts, a model call settles each place to the document's own
   reading and keeps the list items that belong to the document; the value it
   picks is a model value like any other, marked not checked, and every
   dropped reading and item is kept in the run's issues. Readings it cannot
   settle stay saved as a Value Disagreement: shown side by side, marked
   not checked, with no winner; it is approved only by choosing one, a choice
   or rejection holds only while the value and its readings stay the same, and
   it is never exported as an unmarked blank or as a reading nobody chose.
   New Extractions follow [ADR 0050](adr/0050-vision-first-extraction-and-box-evidence.md).
   Read the pinned PDF in independent windows of up to four rendered pages
   with untrusted numbered lines. Exclude `/ActualText` substitutions and
   words with covered glyphs from the index, prompts and canonical Markdown.
   A bar that leaves only thin edges of printed digits does not establish
   a visible number.
   Check embedded OCR against visible ink at each glyph, including signs
   and decimal separators. Reject words altered by later graphic overlays.
   These checks cannot redact the PDF or authenticate its text layer.
   The service can recover missing words with local RapidOCR
   PP-OCRv6 small. The service enables this fallback when `FREE_SCAN_MARKS`
   is unset or set to `1`, `on`, `true` or `yes`. An empty string, `0` or
   any other value disables it. Without word positions the model can still
   read the page image. If enabled OCR fails, leave the durable index
   unpinned and retryable. Start each page's OCR timeout after it acquires
   the worker slot. Check Desktop consent and the pinned archive before
   using cached scan words. Planning can reuse an image descriptor after
   its render is evicted. Always verify the actual image against its
   descriptor before dispatch. Resume checks the saved index digest and reuses
   the partitions of paid windows before considering a new budget.
   Bind a paid window to the saved request and rendered image digests.
   Changes to the index, window settings, prompt or rendering must never
   cause a silent repeat charge.
   Validate the reply and typed values before grounding. Reject unsafe
   numbers and mark lossy conversions incomplete. Compute `kind: "box"`
   Evidence from the indexed words, ignoring model-drawn coordinates.
   Inherit citations through lists, records and objects. A page-only
   citation on the same page preserves the inherited line span for
   continuation checks, record scopes and Evidence. Distinguish literal
   dots in property names from nested paths throughout PDF prompts.
   Every continuation and its independent check use the offered line
   counts for the exact physical pages. They may omit fields already
   read and must still supply whole list items.
   Show continuation limits, possible repeated prefixes, missing fields
   and unverified derived values on the affected pages in Results.
   Direct CLI reads also warn when local OCR fails and only the image
   remains available.
   Keep the physical page and up to 64 ordered boxes in displayed PDF
   points. Page-only references are supporting and cannot ground a value
   by themselves. Fields marked `unverified` receive no automatic link.
   A typed edit can keep the selected occurrence of a box anchor. The
   Catalog support check abstains on direct boxes.
   Merge readings in page order. Article lists keep separate occurrences
   unless that list declares `uniqueItems: true`. This combines equivalent
   whole items, retaining the first spelling and position and the Evidence
   from every occurrence, including on completion of a provisional read.
   Changing this option preserves adopted occurrences and edits. To apply
   the rule to a saved list, explicitly reprocess it. A description never
   declares a key. Catalog keeps list multiplicity regardless of this option.
   Preserve unresolved scalar conflicts as
   Value Disagreements. A missing value on an incomplete read stays
   unprocessed unless it has a Value Disagreement. A partial PDF prefix
   remains provisional across input changes. A full reread can complete
   lists, establish absence or expose conflicting alternatives without
   silently promoting the prefix to a final reading. Catalog can return zero
   records and still report document fields. Declared record identities
   match after Unicode compatibility normalization, case folding and
   whitespace normalization. Punctuation remains significant. Apply the
   same comparison to free text and keep the first spelling. Compare
   verbatim strings, dates and declared labels exactly.
   Derived answers require agreement with an independent reading of the
   offered sources. FREE evaluates declared calculations from the agreed
   printed operands. An uncertain or incomplete set of premises cannot
   justify an answer. For top-level derived Article scalars on long PDFs,
   collect premises from all windows and check the selected pages together.
   A check sees the images and offered sources independently. Only the
   numbered lines offered in a request can act as premises. Free text must
   agree after normalization. A paraphrase alone cannot settle a claim.
5. **Durable, versioned state.** Project Contexts, source documents and their
   representation revisions, schema revisions, extractions, and review decisions
   survive ordinary restarts. One Extraction record carries a run from admission
   to its outcome and on to its reviews; it stays pinned to the
   source-representation and schema revisions it used, and to the extraction
   method it was admitted with (its Extraction Model Choice and Extraction
   Method Settings), so newer revisions can make it stale without rewriting its
   history. Work in progress survives too: the durable coordination head
   ([ADR 0017](adr/0017-durable-extraction-control-and-call-checkpoints.md)) owns
   an Extraction's lifecycle, saved values and control intent, while DBOS
   workflows dispatch linked attempts, retain call checkpoints and recover
   unfinished work after a restart. Other background workflow status is
   derived from DBOS.
6. **Project lifecycle.** A researcher can create, list, rename, and
   permanently delete a Project Context. Deletion removes its owned database
   graph and removes filesystem artifacts only when no remaining Project
   Context references them.
7. **Model-provider surface.** Each Researcher Account owns its model
   configuration, stored in PostgreSQL: its Model Connections, the Assistant
   model (the Interaction Route) and the Schema Suggestion Route, the Extraction
   Model Choice and the Ingestion Model Choice.
   Studio and Desktop admit only the PDF reader for new Extractions.
   Both extraction roles require image input. The deployment's instruction
   model is the default for both roles. Saved Advanced text settings do
   not influence new admissions. A resumed or revised selection keeps its
   reader. A change between PDF and historical text readers requires a
   new Extraction.

   **Historical text selections.** The following Article and Unified Catalog
   rules apply only to earlier pins. The `source_spans` reader hydrates
   quoted, unrestricted verbatim record fields
   from the selected OCR slices (LF between blocks), including in its bounded fallback. A foreign or ambiguous
   address cannot supply a value. For a quoted date returned as a full ISO day, this reader locates every
   valid ISO or full-month spelling in the verified passage or cell (primary in `location.spans` and any repeated
   spellings in `location.alternatives`) and preserves its raw text and offsets.
   Unsupported dates remain ungrounded. Selections with `document_overflow: "batches"` split oversized
   document-metadata and record schemas separately at top-level field boundaries. Later text methods pin
   `document_overflow: "batches"` and `object_batches: "split"`. The latter recursively divides an
   oversized object between children and rejoins them at the original paths. An array stays intact.
   The `source_spans` reader also pins `batches_version: 2` and `row_blocks: "auto"`.
   When both the schema and source require partitioning, object splitting targets half the input
   budget for field descriptions. Each group reads all source windows with at least 4,096 tokens
   reserved for the reply. Ordinary strings retain semantic verification. Existing selections keep their pins.
   A route without `source_batch` support clears `reading` and `row_blocks` together, keeping the
   batch version. For an otherwise eligible Article with derived record fields, the service keeps
   both pins so it can abstain when the route cannot verify those fields. Historical selections
   without `row_blocks` retain their original pins and replay unchanged.
   All record groups read the same source and contribute to one root, keeping their evidence,
   reconciliation and verification rules. When an eligible non-derived `source_spans` Article has at least
   three nonblank pages, no bulk `@rows` list, an exact token counter (not an upper-bound framing budget), both role
   contexts at least 8,192 tokens (`2 * REPLY_TOKENS`), prompt/schema overhead at most half of the window's usable
   input capacity, and more than 6,144 source tokens (beyond prompt and schema overhead) while still fitting the served
   context, the service preflights bounded windows (each satisfying the 12,288-token partition feasibility ceiling
   `counted + max(REPLY_TOKENS, counted) <= 12,288`, preferring section boundaries without carrying earlier section
   headings across windows; actual generation may still use remaining capacity within the served context) and switches
   to those windows only when they produce at least two reply-reserve-feasible parts within that ceiling; fitting
   document metadata remains on the complete source under the fields endpoint's original budget (including on automatic
   full-context v2 record overflow fallback, while explicit `context=bounded` keeps its explicit ceiling), and
   `batches_version: 2` Articles (independent of the effective record reader, including NuExtract admissions whose
   `reading` is cleared, and across both full and bounded context modes) skip nonexistent record-request overflow
   planning when metadata-only, start document-metadata planning from the complete unmasked canonical source
   independently of record partitions or record-primary masking (resolving outstanding document and `source-filename`
   fields before any empty-source `historicalOnly` shortcut), and preflight `document_request` on outstanding
   non-carried document fields plus `DOCUMENT_REPLY_TOKENS` when `document_overflow` is absent (partitioning whole
   passages on genuine overflow, refusing indivisible oversized passages before capture, carrying per-batch document
   completion through final publication so failed sibling batches do not downgrade completed document fields,
   confirming successful rereads of unmarked document fields, restoring displaced historical document values at
   conflicted scalar or nested composite paths across Article and Catalog (including on interrupted multi-window
   prefixes before Pause/Boundary adoption and when a sibling document batch fails) while preserving updated
   non-conflicted siblings, clearing stale `completedDocumentFields` markers even when absent from the immutable cut,
   and keeping historical conflicted fields provisional and incomplete even when unchanged (fresh non-historical
   document conflicts with all windows succeeding remain settled — `absent` when the root value is null, `saved` for
   surviving composite objects — with `conflicting_document_values` diagnostics per baseline durable behavior), excluding individually completed current-selection document fields from mixed provisional
   publications, invalidating prior `completedDocumentFields` markers strictly against the immutable generation cut,
   supporting historical-only final publication and acknowledgement when no source or metadata work remains, and
   raising `RootUnanswered` on metadata-only Articles when all required document calls fail without any carried value
   containing a populated scalar leaf). Wholly masked canonical sources (including after schema replacement removes record fields) also preflight
   outstanding canonical metadata regardless of `batches_version` when `document_overflow` is absent, skip compiling
   unread record fields so no missing `absent` record rows are fabricated (ADR 0036), and suppress spurious
   `derived_unavailable` diagnostics when historical derived records are wholly masked. Under
   `batches_version: 2`, `select_pointer` also accepts
   exact single-block or single-cell literal selections above the 96-character boundary anchor limit (validating
   multi-block range integrity and rejecting any ambiguous endpoint anchor independently, including overlapping
   occurrences, before permitting single-block recovery when no endpoint boundary pair exists), batch-body and archival
   selection prompts (including `PremiseWindows` when archival leaves are present, retaining canonical table-cell
   selections) discourage printed field-name prefixes, and resolution explicitly recognizes repeated or reprinted
   entries for the same item. On automatic full-context `batches_version: 2` record overflow with an array-containing
   schema, an exact token counter, and prompt/schema overhead at most half of the window's 6,144-token input capacity
   (excluding NuExtract routes), window partitioning likewise uses the 12,288-token cap while generation retains the
   full served context reserve, and settled waves of multi-context array runs deterministically pre-split subsequent
   waves after two consecutive top-level length truncations.
   With `document_overflow: "batches"`, an oversized source or single field is read over whole passage windows
   (indivisible oversized passages are refused before capture). A record field explicitly marked
   `evidencePolicy: derived` can request a calculation or synthesis. Its typed value is retained
   only after a separate check against its cited premises. Numeric record fields may declare a binary `calculation`.
   On input overflow this reader collects premises for top-level derived scalars while reading the ordinary windows.
   Every window must answer and the cited blocks must belong to their offered windows. Conclusions requiring exhaustive coverage
   cannot be inferred from that selection. Two independent selections must agree on the printed operands of a declared calculation,
   then FREE computes the exact result. Unavailable premises leave the value
   absent. Previously admitted Article methods retain their original reader, prompts, and pointer semantics. Null Article
   settings and retired Article keys are refused. Unified Catalog accepts only
   defaults 12, with no verification switch (Pro mode is retired). The last text methods pin
   `document_links: "lexical"`. A settled, quoted top-level document scalar printed in the located
   quote can carry Evidence once at document scope after all document windows succeed. Other document
   fields remain unverified. Historical selections without the pin retain their original behavior.
   These methods pin entry version 13,
   keeping version 12's quoted reader and cross-page aligned table-row continuation while excluding repeated
   top/bottom-margin `SectionHeader` running banners after their first observed page (classified on the original
   unmasked canonical passages before historical filtering, when corroborated by parser-labelled page furniture or
   appearing consecutively in a margin slot uncontested by any other heading or furniture text, including single- or
   multi-box `Title` blocks), adding discovery prompt guidance for cross-break labeled record
   continuations, reading outstanding document-level metadata from a canonical unmasked document context (text, tables,
   ordering, applicable source tools, and artifact candidates) while keeping record work on the filtered source,
   isolating non-contiguous fragments across intervening entries, nonblank withheld segments regardless
   of label, and every nonempty historically masked primary interval during durable adoption (including masked furniture,
   splitting v13 discovery units, preventing `_nearby` cross-mask joins and ledger coalescing, requiring table-continuation,
   inherited table-recovery, split identifying-cell, row cells, and every item-anchored leaf — direct or nested
   enclosing and local anchors, repeated identifying text within a fragment, single-cell, multi-cell, or spanning,
   across literal, supporting, repaired, and alternative spans — to share the intersection of every applicable anchor's
   contiguous fragment, and splitting reconstructed verification/shared context across masks — covering all v13 owned
   records with or without `recordIdentity`, child enclosing context including partial window omissions, canonicalized
   non-parent admitted context rendering and recovery, shared verification, arbitration snippets, and v13 native
   GLiFormer fragment windows with unique window capture keys, canonical primary-range scopes for row 0 reconciled
   across reader transitions and `{ranges, row}` for sibling rows `row >= 1`, deterministic order-independent spatially
   overlapping coverage-group membership across both native and ordinary live and final publication paths without
   leaking disjoint siblings across multi-generation splits, native GLiFormer provisional confirmation when a completed
   reread produces the matching saved value or confirms an absent/unprocessed field while preserving completed unselected sibling
   contributions, Pause/Stop publication of completed native windows including completed prefixes of unfinished entries
   before boundary propagation, non-colliding live and final ordinals keeping producer result indices separate from
   visible ordinals with record-scoped Evidence and token-signal path remapping, and reconciled Studio display scopes
   (including completed retained-only historical adoptions, completed historical native runs with zero-row entries,
   reopened split prefixes (1-row-per-entry splits hold identical live and final ordinals across completion orders;
   variable-cardinality 0-row or multi-row native entries hold non-colliding provisional live ordinals before
   compacting into contiguous source-ordered sibling groups at finalization), consistent
   `REPEATABLE READ` lifecycle projections, active reprocessing previews and filled-in missing values keeping
   unreviewable counts aligned with the filter predicate, overlapping exact span labels, and denominators)), and emitting a non-mutating
   `possible_duplicate_record_label` diagnostic over final source-ordered entries when non-adjacent records repeat a
   printed label without `recordIdentity: true` (keeping discovery entry indices in `discovery.issues` and mapping to
   output record indices in top-level `issues`). An existing selection without an entry pin keeps version 9, and
   selections pinned to version 10, 11, or 12 keep their admitted readers, prompts, capture identities, exact
   owner-scope historical coverage filtering, and immutable `unified-records` publication plans unchanged (while
   deriving collision-free per-row scopes from `native_fields.windows` and `discovery.entries` at the publication
   boundary for both fresh and persisted pre-upgrade overlapping or multi-row planner outputs, establishing canonical
   `completedScopes` coverage for every emitted row and sibling scope, and reconciling superseded pre-upgrade empty
   placeholders — omitting retired placeholders from Studio display records — so variable row counts never shift
   attribution or lose reprocessing coverage).
   In version 11, instruction models may identify a quoted verbatim field by its source spans. The service
   materializes the exact canonical slices, joined by LF across blocks. In versions 10, 11, and 12, a direct field
   of a top-level list item with an identifiable table row (and in version 13, a direct field of any owning top-level
   or nested list item with an identifiable table row — inferring nested direct-key row ownership independently of an
   enclosing table row while retaining enclosing fragment constraints, and keeping cross-page continuation strict to
   exact single-cell anchors across every lookup path) stays a proposal if its quote lies in a sibling row.

   **Account and deployment settings.** Saved settings never edit an
   Extraction Schema and never hold a key. A Project Context uses its owner's configuration. The
   Model Configuration page supports Ollama, OpenAI, Anthropic, Google, vLLM
   and OpenAI-compatible connections. A researcher's API keys stay in their
   own browser; Studio holds a copy only in memory while it needs one, and
   never in PostgreSQL, on disk, in logs or in workflow history. The
   deployment's own model servers are read-only deployment connections that
   every researcher can use: its vLLM servers with the GPU overlay, and the
   Codex CLI and Claude Code providers when the operator enables them with
   `FREE_DEPLOYMENT_CLI_PROVIDERS`; those run on the server's own CLI login. An
   unset Assistant model runs on the deployment's instruction model, and an
   unset Schema Suggestion Route follows the Assistant model. Ordinary
   service imports build the canonical representation from the local PDF
   page index. Explicit Ingestion Model Choices select OCR and layout
   models for new ingestions and reprocessing only. Existing revisions
   never change.
   Extraction execution is delegated to the included Parsing Service; FREE
   uses the configured provider directly for Schema Suggestion and Interaction.
   Their output format needs no setting: FREE uses the adapter's output
   support, falls back to prompt-only generation only after an explicit
   unsupported-format response, and still validates what returns. Studio
   remembers up to 256 prompt-only routes per process. A restart or eviction
   clears the learned capability. The configuration is validated
   whenever it is saved, so there is no reset.
8. **Safe startup.** Authored forward migrations finish before Studio becomes
   ready, both for a fresh database and an already-migrated one. Studio's
   entrypoint runs them as the administrative role, then prepares the Parsing
   Service's restricted role and schema, Studio's runtime role, and Studio's
   separate Parsing Service queue role. Studio starts without the administrative
   or worker credential. Each process
   migrates its own DBOS system schema (`dbos`, `kei_dbos`) when it launches. Normal startup never resets the database or
   seeds an account, Project Context, provider, route, or credential.
   Before dropping obsolete columns and tables, the legacy-retirement
   migration requires operators to drain queued and running Extractions. It
   removes retired controls from account preferences and compatible Article
   pins. These Article Extractions retain their results, corrections and
   selection digests. A later data migration removes the same retired controls
   from their resolved options and resolved configuration, whose digest it
   recomputes, so Resume and Retry use the existing Producing Input Selection.
   A researcher can adopt a new selection by changing and applying inputs.
   The migration deletes Batch Extractions with unsupported method pins
   and every member of those batches. It deletes an Extraction if its
   requested settings or any Producing Input Selection has an unsupported
   method pin. It also deletes sampled and pre-durable Extractions. These
   deletions remove the associated results, corrections, and runtime state.
   If incompatible stored shapes remain, the migration fails and rolls back
   the cleanup. Resolve incompatible development data or use the guarded
   local `pnpm db:reset` before retrying. Production is never reset.
   When Unified Catalog defaults 12 replaced defaults 11, a data migration
   moved the stored method pins of existing Catalog Extractions to 12: the
   requested settings of Extractions and Batch Extractions, each Producing
   Input Selection's method and resolved options, and each resolved
   configuration with its digest. It also requires drained Extractions.
   Results, corrections, saved snapshots, plans and call captures are
   unchanged, so the execution record of a saved result still names defaults
   11. Resume and Retry use the existing Producing Input Selection under
   defaults 12.
9. **Proxy parity.** Production runs behind the host-managed nginx or the
   bundled nginx container; local uses containerized nginx. All render the
   same version-controlled proxy fragment for `/free` routing, forwarded
   headers, auth callbacks, security headers, upload limits, and timeouts.
10. **Secrets and destructive limits.** Deployment secrets — the session
    secret, database passwords, the Entra certificate, a CLI login — enter
    through the environment or mounted files, never committed files.
    Researchers' model keys never reach the server's storage, and FREE needs no
    operating-system secret store. Forward migration replay may target the
    configured deployment database. Reset is limited to `postgres` on loopback
    port 5432 database `free`. Disposable PostgreSQL checks are limited to
    `postgres` on loopback port 5432 databases named `free_test_*`. Production
    is never reset.

Out of scope: backward compatibility with historical API shapes, competing
deployment paths, and speculative extensibility.

## Safety boundaries

- Production nginx is the host-managed nginx or, with `FREE_NGINX=container`,
  the bundled nginx container (`compose.nginx.yaml`). Both render their
  fragment from the same template local nginx consumes.
- `packages/db` enforces the reset and disposable-test target restrictions
  before opening an administrative connection.
- Only migrations and role preparation use the administrative `postgres`
  role. Studio and the evaluation watcher connect as `free_studio`, which
  reads and writes FREE's data but cannot create databases or roles, create
  schemas in FREE's database, change the migrated schemas or act as another
  role (role preparation does not change privileges the role may hold on other
  databases in the same PostgreSQL server); it owns only Studio's
  `dbos` schema. The Parsing Service's `kei` owns only `kei_dbos` and calls
  only its allowlisted coordination routines. Studio's separate `free_kei_queue`
  login submits, reads, cancels and deletes workflows in `kei_dbos`. It owns no
  objects and has no privileges on research data, Extraction coordination, or
  Studio's workflow history. `free_studio` has no access to `kei_dbos`.
- Session cookies are signed, and logout saves the session's sign-out in
  PostgreSQL so a copy of the cookie is refused until it would have expired,
  also after a restart; a logout the database cannot save signs the browser
  out and says the sign-out was not recorded. API writes are origin-checked;
  uploads are validated (`application/pdf`, magic bytes, 100 MiB cap).

## Verification

`pnpm test` is the fast tier: it needs no running stack, PostgreSQL, browser
or model. A tier that mutates data touches only disposable targets: the
guarded `free_test_*` databases, or a stack it creates and removes itself.
GitHub's `verify` workflow runs `pnpm test:ci` (the whole of `pnpm test:all`:
the Parsing Service tiers, `test:service` and the Python-backed durable
lifecycle and recovery checks included, on PyTorch's CPU wheels) on pull
requests into, pushes to and merge queues for `main`, and nowhere else. `dev`
has no automatic CI: contributors run typecheck, lint, `pnpm test:unit` and
the tiers their change touches locally before review. `test:live-model` and
`test:system` stay outside CI. The
[local development runbook](operations/local-development.md#verification)
lists every tier with its prerequisites.

## Extraction execution

Every Extraction is durable
([ADR 0017](adr/0017-durable-extraction-control-and-call-checkpoints.md)):
there is one execution, review and export path. Admission commits the
Extraction row, its durable coordination head and its workflow enqueue in one
transaction, or none of them. The Parsing Service's worker runs each attempt
(`extractDurableV1`) on the Extraction's current pinned input selection and
calls only the deployment's extraction models; Model Connections, Capability
Routes and researchers' keys never reach it. An Extraction has no overall
deadline; each chat model call times out after waiting `KEI_EXTRACT_TIMEOUT`
seconds for its reply or streamed progress. Earlier text methods can show
a read-only preview during a streamed field call. PDF results appear as
stable page windows become available. Review and export use published Snapshots.

The worker captures one to four distinct page references with `composer = 2`,
including dimensions, render settings and SHA-256. It rehydrates and checks
them in memory before inference. No rendered image bytes enter PostgreSQL.
HTTP model and tokenizer requests must not follow redirects, including on
a format retry. PDF extraction spans omit request and response content
even when the operator enables capture for text calls.
Preflight reserves space for the request, images and reply. Reported usage
must fit the reserved budget. A malformed complete envelope fails the call
so Retry can request a new reading. A truncated checkpoint may be split
or continued within the reader's limits.

A deployment may select the Codex CLI ([ADR 0021](adr/0021-deployment-owned-codex-extraction.md)) for both extraction roles using its own operator login, with no researcher
key or Model Connection entering the worker. It uses the same admission, captures, checkpoints, evidence and
review path. Codex calls are ephemeral and tool-free; compaction fails the call. Since Codex exposes usage only
after inference, its versioned conservative byte-budget policy is explicitly recorded instead of claiming exact
preflight tokenization. Returned input and output usage must fit the saved reservations before values are accepted;
the output reserve is verified after inference. The deployment lists Codex
models with image input for PDF reading. vLLM counts the text request and
the PDF reader adds an image allowance. Exact text-only requests retain
their existing mismatch refusal.

An operator can select `openai-compatible` for both roles with a deployment-owned Chat Completions
endpoint and an explicit context size. Its versioned UTF-8 budget includes both messages, the response
schema and a framing allowance. Reported usage must fit both reservations. The endpoint and context
are pinned to the selection. Authentication belongs at the gateway. No researcher keys enter the worker.

A deployment may instead select Claude Code ([ADR 0025](adr/0025-deployment-owned-claude-code-extraction.md)) on the
same terms, with its operator token and its own versioned budget policy. Each call runs in an isolated, empty home
with only its structured-output tool; a call that uses any other tool, compacts, or reaches any model other than the
selected one fails.

Admission pins the method a start submits. Studio shows the Fields and
Reasoning destinations before starting. When Run or a project start reads the
saved method again, a change to either model requires a fresh start by the
researcher ([ADR 0015](adr/0015-extraction-method-pinned-at-admission.md)).
Admission starts
nothing and answers 409 for a method the account has changed since
(`method_changed`), a Schema Revision with no Record Scope
(`record_scope_required`), a strategy that contradicts it
(`record_scope_mismatch`). Both strategies pin the PDF reader for every
new single and batch start. A single start is also refused while the newest
Extraction on its Source Representation, a Batch Extraction member included,
is neither Completed nor Stopped (`extraction_in_progress`, naming it;
[ADR 0020](adr/0020-one-unfinished-extraction-per-source-representation.md)).
Batch starts can include a Source Document with unfinished work. A repeated
batch selection reopens the newest matching admission and keeps its source
pins. An explicit Run again creates a new batch. A repeated single request
replays what it admitted. The same identity with a different request is a
conflict. The Parsing Service refuses a document-scope
result that is not exactly one record.

Use creation order for templates, admission order for Extractions and
batches, and finalization order for reviewed results. Keep timestamps for
display. Changing the system clock must not change which result opens,
which batch Stop targets or which review a project exports. A batch retains
the trial status it had at admission. For records predating persisted order
on Web, preserve the timestamp and ID fallback and the trial status visible
when upgrading.

Before stopping a paused or failed Extraction to start over, check that
the replacement still uses the current PDF and Template Revision, that
pending input changes have been resolved, and that another unfinished
Extraction would not prevent the new single start. Stop and replacement
admission commit together. Refusing or rolling back the replacement leaves
the previous Extraction open.

Pause drains admitted calls and saves their output before the Extraction
becomes Paused; Stop is terminal and keeps saved values and corrections; Retry
continues a failed Extraction with its saved work and may repeat the same model
failure. After failure, Change inputs can save and apply an available instruction
model for fields before Resume: it handles remaining work and re-reads provisional
records while saved values, Evidence and producing inputs remain historical. A
different model does not guarantee complete lists. Pause and Stop are refused
once an Extraction is complete. Revised inputs are saved as a separate
selection and adopted only at a drained boundary. Studio offers no Resume
while an Extraction is pausing; a Resume an API client sends meanwhile runs
once it has drained, unless a later Pause, Stop, input edit, Apply changes or
Discard changes cancels it.

Paid windows with stable ordinals can enter an incomplete Snapshot
before the last response. A partial publication never proves completion.
A later window that finishes first keeps its checkpoint until the earlier
records settle. After Change inputs, preserve the adopted values and
ordinals. For Catalog, a unique declared identity wins over a moved page
citation. Where an unfinished record can still change ownership, defer
publication until reconciliation is safe. Explicit reprocessing can reopen
the relevant values. Masked text ranges cannot be adopted by a PDF reader.

Compatible active Project edits can guide later reading and continuation
calls, with optional Evidence from the correction's own source. The worker
records the selected examples and omissions within the remaining context
budget. Independent verification, historical record-boundary discovery
and source-only premise summaries exclude guidance. An incompatible correction
stays saved but never enters the consuming target's context, and FREE
classifies no guidance conflicts automatically. Each Batch Extraction member
is its own Extraction, with its own result snapshots and finalized reviews;
it stays openable and exportable when paused, failed or stopped. A Batch
Extraction's review grid shows side by side the latest values of each member
that has saved some and has completed once or is paused, stopped or failed;
each decision there is a correction of one value, and each member's
review is finalized on its own (ADR 0030). When members have revised
inputs, a shared column and its bulk approval cover the same field ID
and producing definition. Renamed, retyped or differently scoped fields
appear separately. Batch JSON and the XLSX Members
sheet include members without a published result or saved records. CSV and
the Results sheet contain only saved records. A spreadsheet export follows each field
that has a Value Disagreement with a review column and an alternatives column;
XLSX also lists each alternative and where it was read on a Disagreements
sheet, and JSON lists each disagreement beside `records` and `document` in a
`disagreements` array with its review status, typed alternatives and where each
was read. The array is omitted when there are no Value Disagreements. Each entry's
`record` is a zero-based index into `records` or `null` for `document`. In that
object, `field` is the exported property name and `path` gives the sequence of
JSON property names relative to that field. For example, `["a.b"]` addresses the
literal key `a.b`, `["a", "b"]` addresses the key `b` inside `a`, and `[]`
addresses the entire field value. `part` is a dotted display label. An internal
path that cannot be resolved against the producing schema fails the JSON export.
Typed columns and JSON fields stay typed. Individually approved and edited table cells appear on the XLSX `Evidence` sheet alongside their parent field rows, including fields with a Value Disagreement (unless the whole parent field is edited or rejected). A manually edited cell retains its extracted anchors in the extracted-evidence column. Finalizing a review immediately refreshes the live Results view and any subsequent exports without requiring a page reload.

## Pipeline reference

The Parsing Service's
[pipeline map](../apps/parsing_service/docs/extraction-experiments.md#pipeline-map)
traces how an Extraction runs and lists every model call purpose; the
[Studio README](../apps/studio/README.md#schema-suggestion-and-editing) covers
Schema Suggestion and editing.
Neither model keys nor document content enter Studio's workflow inputs.

Schemas pass different validation boundaries, not equivalent validators:
[`parseSchemaDefinition`](../packages/extraction/src/schema.ts) accepts an
editable TypeScript tree (including zero fields) and validates top-level-only
rules (`valueSource`, and at most one non-boolean scalar `recordIdentity`
field without `valueSource`); batch suggestions additionally use
`parseBatchSuggestionDefinition` to forbid repeated sibling field names. At
execution, Python
[`Schema`](../apps/parsing_service/src/kei_exp/kie/extract/schema.py) requires
at least one field, unique sibling names, and the same `valueSource` /
`recordIdentity` placement and type constraints, and builds strict call schemas.
Both validators allow `uniqueItems` only on arrays, either true or omitted.
[`durableValueSchema`](../packages/extraction/src/durable-contract.ts)
validates the saved value envelope, including identities, the producing schema
node, grounding and processing state, disagreement structure, check judgments,
and producer Evidence. In PostgreSQL, `extraction_runtime.publish_snapshot`
uses `valid_value` and `valid_disagreement` to validate `modelValue` and
disagreement alternatives recursively against the producing schema node.
Historical Schema Revisions remain pinned, readable research records, not retroactively
revalidated or rewritten to match a later executable-input rule.
