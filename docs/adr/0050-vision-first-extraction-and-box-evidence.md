# 0050. One PDF reader for Article and Catalog

Accepted 2026-12-31. Revised 2027-01-02 for the shared offline scan reader.

## Context

A transcription can lose the layout of a table, merge neighbouring columns
or miss a scan. A researcher needs to check a value against the page that
supports it. FREE must also keep the exact history of admitted requests,
paid responses, Snapshots, Value Disagreements, corrections and exports.

## Decision

Studio and Desktop pin `reader: "vision-v1"` for every new single or batch
Extraction. The CLI uses the same reader on a PDF or a directory containing
`input.pdf`. Record Scope determines the output. A saved text method keeps
its own reader on Resume and Change inputs. Selecting a different reader
requires a new Extraction. Historical Article and Unified options are
decoded for replay and never mixed into a PDF request.

Show both destinations before starting. Studio rechecks the saved model
keys after saving the template and on an admission retry. If either key
has changed, show the updated choices and wait for another explicit start.
Both roles require page instructions. Treat an explicit declaration of
text-only input as decisive, including when another capability field lists
images. The service and Desktop refuse HTTP redirects on model requests,
including token counts and format fallback. Desktop reserves the vLLM NuExtract
template protocol for Template Suggestion and historical jobs.

### Read the PDF once per index

Ordinary service ingestion projects indexed lines into the existing v5 page
files, splitting at column gaps. This gives chat and manual corrections a
canonical representation. Explicit transcription settings still use their
own conversion route. Extraction verifies the original PDF against its pin
and can read a page even when its transcription lacks text.

PDFium supplies displayed page geometry and bounded renders. Compare the
final rendering with one without each group of non-overlapping text objects.
Keep native words only when every glyph contributes visible pixels. For
slanted text, exclude neighbouring ink outside each glyph's advance. When
graphics follow a letter or digit, require visible ink in at least half the
pixel rows and columns of its tight box. A bar may leave a thin edge of
every digit visible. Disconnected punctuation such as a colon needs only
the individual glyph check. Limit the comparison to four overlapping
groups, then abstain. Exclude text objects marked
with `/ActualText`, including marks on enclosing Forms. PDFium can attach
the replacement string to the painted glyphs' positions. Check embedded OCR
against visible ink even with the fallback disabled. On registered layers
check contrast in both directions for every glyph, including signs and
decimal separators. When later artwork overlays a scan, compare the
displayed glyphs to the scan without that artwork. Only the displayed
render can reach OCR or the model. A covered character invalidates the
entire word, even if both ends are legible.
Light text on a dark background passes the same check. Use the filtered
words for numbered lines, Evidence and canonical Markdown. Page index
rule 9 prevents a new import from reusing an earlier projection.
These checks can discard visible text with imprecise glyph bounds. They
cannot authenticate a font's Unicode mapping or the transcription in an
embedded OCR layer. They do not sanitize the original PDF.

Where the layer is unusable,
including on hybrid pages with no usable words, the service runs the CPU
version of RapidOCR with the PP-OCRv6 small detector and recognizer and
the mobile orientation classifier from the locked wheel. The page render
and RapidOCR share a 2,550-pixel long-edge limit to avoid a second reduction
to 2,000 pixels. Check all three file digests before inference. Send a
grey page through a pipe, with a timeout and no network access by the Python
client. Stretch the brightness range for OCR only. Check each word against
the original pixels and keep the original rendering for the extraction model.
Leave `FREE_SCAN_MARKS` unset or set it to `1`, `on`, `true` or
`yes` to enable it. Any other value disables the fallback.

Desktop uses the same isolated RapidOCR reader for page indexes and
historical block crops. Its installer excludes the weights. Download a
pinned wheel from PyPI only with explicit confirmation, check the archive
before each use and read only the three named ONNX files. Never execute
code from the download. On a page cache miss, verify the archive after
admission to the OCR slot. Recheck the archive and consent before using
cached words or a cached word index. Rendering verified images alone
requires neither the archive nor access to cached words.
The parent removes its private model copies after
the process exits, including on timeout. A missing or damaged archive
disables local word recovery. No system OCR installation is consulted.
A successful empty index still permits an image reading. A transient OCR
failure or timeout stops the durable attempt before caching or pinning
the index, so Retry can rebuild it. Import keeps the original page image,
warns which page failed and allows a later import to try OCR again.
Continue to reject nonpositive confidence and low-contrast or off-page words.

### Read independent windows

- Send at most four page images with untrusted numbered lines. Each window
  returns typed data and references. For each page, offer complete lines
  until their labels (`[L01] `), text and newlines would exceed 5,500
  characters. The truncation notice is separate. Renumber offered lines
  for derived claims. The full image remains visible, but unoffered lines
  cannot serve as premises. Article has one root. Catalog has a list of
  records, possibly empty, and any requested document fields.
- Split windows on budget overflow or multi-page truncation. Salvage whole
  items from a truncated single page. Allow three continuations per window.
  Keep complete rows from the final reply even when more remain. Mark the
  page incomplete and report the limit. A window that has exhausted its
  continuations can no longer insert rows, so later saved rows stay visible.
  A recoverable gap still holds back later rows. Reject repeated unfinished replies.
  Compare the effective positions of populated cells. A field inherits its
  list, row or object's citation unless it has its own. A page-only
  restatement on the same page keeps the inherited line span. A different
  page or an explicit offered span overrides it. Use the same rule for
  progress, grounding, saved row scopes and repeated prefixes. Changing the cursor, spelling a path
  differently, adding redundant or unrelated citations or expressing one
  line as an equivalent range cannot advance the window. Save the number
  of offered lines per page with the continuation policy so a checkpoint
  applies the same page and line limits as the grounder. The forward
  migration `vision_line_limits` requires `replyPolicy.lineLimits` even
  when the entire policy was omitted on a continuation. Its keys must
  match the physical pages in `imageRefs`, including zero counts on
  pages without numbered lines. Validate the same mapping on a
  continuation's independent check.
  A non-final Catalog reply cannot repeat a batch of rows at the same
  positions by changing or omitting document fields. A metadata-only
  continuation can return an empty records list. An unread field, including
  an explicit null, or a new list occurrence can advance the window.
  Count read items before discarding derived
  claims that failed verification. Warn when a final list may have
  repeated an earlier chunk in full or as a prefix. Preserve multiplicity
  because identical values can represent separate occurrences.
- An Article list can declare `uniqueItems: true`. Only then combine
  equivalent whole items across the PDF, including within a single window.
  Apply nested rules first. Compare every field using the same typed
  equality as other readings, including order and repetitions in lists.
  Keep the first spelling and position and remap all distinct Evidence,
  even through nested indices. A lossy numeric conversion cannot establish
  equality. Never infer uniqueness from names or instructions. The rule
  applies to new readings. It preserves correction compatibility and
  adopted occurrences until explicit reprocessing. Completing a provisional
  reading adds distinct anchors even on an already cited item. Catalog
  uses its own record identity rule and preserves list multiplicity.
- Ask for all envelope keys. On complete answers tolerate omitted `refs`,
  `more`, `cursor` or `continues_prev` as an empty list, false, null or false
  respectively. Always require `data` and check its field types. A continuation
  and its independent check can omit fields already read. Require all
  unread fields on the final reply and complete items on every reply.
  In prompts and references, distinguish a literal `["a.b"]` from
  the nested path `a.b` and use brackets for array indices.
  Reject duplicate keys and preserve number
  tokens until precision checks finish. Merge in physical
  order even when the starting page or call completion order differs.
- Match a declared record identity after Unicode compatibility normalization,
  case folding and whitespace normalization. Preserve punctuation and the
  first spelling. For multi-page Catalog windows with a declared identity,
  request page-local list fragments so their item indices still match their
  citations at grounding. For a flat row an explicitly continued cell can
  cite its own page inside the window. An explicit continuation across
  windows can join an adjacent record only
  when the source and identities permit it. Derive the record scope from
  the first fragment's saved citations, before using box positions. Take
  the earliest cited page and its first cited line, defaulting to the
  window's first page and line one. An ordinal distinguishes records at
  the same location. A continuation can improve the highlighted words
  without changing an already published record ID. Remap Evidence when
  ordinals change.
- Keep unresolved scalar conflicts as saved Value Disagreements with null
  readings and typed alternatives. Keep document fields even with zero
  records. Incomplete reads cannot establish absence. Compare free text
  like record identities. Preserve exact distinctions for verbatim
  strings, dates and declared labels. No arbitration call picks a winner.
- For derived values, the reasoning model checks the pages independently
  using only offered sources. It sees neither the first answer nor guidance.
  For a declared calculation FREE evaluates the agreed printed operands.
  For multi-window Article scalars collect cited premises before synthesis.
  Abstain on uncertainty, incompatible readings or excess source budget.
  Two readings must agree on their sources or one must cite a subset of
  the other. Keep the smaller set. Sum and product allow reversed operands.
  For a local conclusion based on selected pages, require a printed number
  for a numeric answer. For booleans the prompt requires positive evidence.
  The reader checks the local scope, offered sources and agreement of both
  answers. It cannot determine whether a sentence entails a boolean.
  Free text must agree after normalization. This conservatively drops paraphrases and
  avoids a third model call to judge semantic equivalence.

### Locate and review Evidence

The grounder selects printed words, disregarding model-drawn coordinates.
A direct `kind: "box"` link carries the physical page, text, source, support
and up to 64 line boxes in displayed PDF points. Page-only abstentions
carry empty text and supporting status and cannot ground a value alone.
Ignore a line number the model was never shown. The cited page can
still support an unambiguous match against printed words. When a prompt
numbers premises across pages, ordinary fields cite only the page.
Search adjacent lines in the same column for long phrases. Before matching
Catalog cells, check printed IDs across the window and its continuations.
For a table with distinct field headings, require two or more cells to
line up one-to-one with the headings. An ID in its own column excludes
other records even when the answer omitted that row. A value printed in
another named column cannot supply the field or its nested values.
Leave unnumbered rows to
unnumbered records. Repeated labels on parallel cards do not establish
column headings.

Without a named ID column, require two distinct printed record anchors.
If digit strings compete with quantities, accept only one contiguous column
containing every candidate ID exactly once. Otherwise withhold the disputed
boxes, even from a row with a single matching quantity. A disputed ID
cannot fall back to an unassigned row or footnote when a citation is
missing. A rejected row can lead to another identified row.
Quoted labels can distinguish rows without IDs if unique both
in the replies and on the page. Require a matching heading or at least
two rows aligned in that column. A missing label cannot disqualify a
unique match in another column. When a reply omits an ID in a table with
established ID anchors, a repeated label needs corroboration. Require all
the other quoted scalar readings to match distinct cells on a single
unassigned row, with at least one other reading and no competing reply.
Without an identity field, require at least three distinct matching
cells including a text label for this additional check.
An identified row takes precedence over a shifted citation pointing at
an omitted row. A quantity outside a verified ID column cannot disqualify
an anonymous label. Within the same window a single identified row that
prints the cell can repair a missing or displaced page citation. Preserve
an explicit cell citation on a continuation page unless it points to
another identified row. These checks only constrain highlights.
They never create or join records or change a saved record scope. On a cited
Catalog row match list positions in print order when every literal in the
list matches the words below one matching column header. Keep the header
across adjacent rows only while the words and numeric columns stay aligned.
The ordinary checks on signs, units and ownership still apply. Abstain on
ambiguous continuations and phrases exceeding 64 lines. An explicit
`unverified` field has no automatic Evidence.

Python and TypeScript form an anchor ID from `b_p`, the page and every
ordered box coordinate in hundredths of a point. Round ties toward positive
infinity. Each box has its own zero-based occurrence ID. Studio projects
these links onto the PDF without changing the parsed document. Review
and Compare restrict navigation to the selected occurrences. Desktop checks
the box against the exact Snapshot and resolves current, cached and historical
sources from its links. A compatible edit keeps its validated selection
across Snapshots. If its direct anchor disappears from the current model
links, recover the page and ordered boxes from that saved anchor alone.
Skip invalid occurrences and boxes that collapse at hundredth-point precision.
Segment corrections do not inherit the model's word marks.

Studio retains its ordinary Snapshot, correction and export paths. The
Catalog support check abstains on direct boxes. Desktop validates bounds
and literal printings and rejects image requests on unsupported providers.

### Capture and replay

The vision migration extends `finalize_input` for `composer = 2` and
restricts validation of image references to the extraction runtime.
Persist only page, render settings, dimensions and SHA-256 for each image.
Rehydrate in memory and verify the dimensions and digest before sending.
The planner and transport share a two-document process cache keyed by
path and content digest. Each index bounds its render cache to 64 MiB.
Keep at most one full-page image descriptor per page for repeated
planning after eviction. A change to DPI, format or JPEG quality requires
a new descriptor. Before dispatch, obtain the actual bytes and compare
their dimensions and digest to the pin, rendering again on a cache miss.
Cold hydration needs no OCR.

Pin one digest of the ordered words, geometry and window settings for
each generation. PostgreSQL uses a fixed plan stage. Desktop records the
digest with the budget of each paid window. Bind the logical window to
its request digest, including the rendered image descriptors and prompt.
On Resume a changed index, rendering or request halts planning before a
paid call can be issued again under a new key.
Restore the original reader configuration before resuming. If that is
impossible, review the saved work and start a new selection explicitly.
The worker reads `read_vision_windows` under the current lease to reuse
the request digest or split decision for each logical window before
checking a changed context budget. A saved descendant pins the split even
when a budget rejection left the parent without a paid checkpoint.
A durable rendering failure stops the attempt before replanning.
A budget rejection alone never creates a paid checkpoint.

Reserve text, image and reply tokens before capture. Check usage against
the saved budget. Reject invalid types, missing required values, empty
Catalog rows, image echoes and stalled continuations before saving a
successful answer. Check for echoed image data even across literal and
JSON-escaped line breaks. Before image dispatch through Codex, check the
model catalog in the same process, pin the model without fallback and
require confirmation of the provider, model and ephemeral read-only session.
On a truncated ordinary multi-page extraction keep only a
split marker. Do not split a synthesis or a verification. A single-page
cut must contain usable data. An invalid reply leaves only
a diagnostic and can be requested again. A format refusal can retry
without a response schema. Both roles require image input. Reject
explicitly text-only HTTP models at discovery or first selection. An
absent capability declaration is inconclusive. Compatible Project
corrections may guide readings and continuations within the remaining
context. PDF spans export model, usage and status metadata only, even
when tracing captures content for text calls.

For PDF calls to configured vLLM chat endpoints, add the current queue
priority at dispatch only. The saved template and digest remain unchanged.
Compatible HTTP and CLI transports do not receive this parameter.

Publish the stable prefix in source order while later calls run. A partial
Snapshot cannot prove completion. Pause drains admitted calls. Desktop
Stop interrupts the active call and keeps the checkpoints already saved.
After an input change, reconcile PDF records with the previous Snapshot
before publishing. If a later ID can change ownership, keep the prior
Snapshot and the saved call outputs until positions are stable. A declared
identity takes precedence over a shifted citation. Preserve ordinals,
provenance and Value Disagreements unless the researcher explicitly asks
to reprocess the relevant values. Keep cells from an incomplete PDF prefix
provisional. A complete reread can establish absence or finish a partial
list, preserving multiplicity. If a provisional reading is one of several
conflicting alternatives, save the disagreement without a winning value
or its links. Keep a completed historical contribution and offer new
incompatible readings as proposals.

Studio and Desktop show the displayed Snapshot's PDF warnings in Results,
including on an incomplete prefix. Report the affected pages for a
continuation limit, a possible repeated prefix, missing fields or a derived
value that failed independent verification. The CLI writes these warnings
to standard error. When local OCR fails on a direct read, retain the
image reading and add `ocr_failed` with its pages to the JSON issues.
An empty successful OCR reading does not trigger this warning.

## Consequences

The service no longer needs a remote OCR server for ordinary imports. The
local CPU reader costs time and memory on scans. One process per page
bounds its lifetime. Only one such process runs per worker process at once.
The 45-second page budget starts when the reader acquires the slot and
includes preparation of the model files. Queue time can increase total
elapsed time. Historical block crops keep their overall deadlines.
The service checks the control intent observed by its lease between pages.
During indexing Desktop signals progress with JSON whitespace on its private
pipe. Long scans keep the pipe active while the per-read timeout stays bounded.
A missing word index, very faint text, noisy scans, inflated Type3 bounds
or oblique rotations can prevent a precise mark. Rebuilding an index after
restart can require OCR again. The OCR page cache retains up to 128 pages.

## Verification

Run the vision, conversion, adoption and Catalog quality tests, the sealed
durable replays and PostgreSQL publication tests. Studio's service test
checks pause, resume, saved call reuse and visible PDF highlights. A
raster-only Catalog test follows six local OCR marks through publication
and opens one in Review. Desktop worker
tests cover the same reader and local replay keys.

On 28 documents with fixed historical responses and page-only references,
Grounded F1 was 0.3502 for the original reference and 0.3149 for PDFium
without OCR fallback and 0.5544 with RapidOCR 3.10.1. The historical
Tesseract 5.5 comparison scored 0.4817. Without fallback, rejecting unregistered
invisible layers leaves some scans without usable words. Page F1 was
0.7402 for the original and 0.7305 for the PDFium variants.
All 1,050 omitted page references were for null fields without a box.
The new reader intentionally creates no Evidence for them. The 12,592
remaining references kept their original pages. These results isolate
grounding. Use the
[Catalog benchmark](../../apps/parsing_service/experiments/catalog_quality/README.md)
to assess row identity, value accuracy, placement and coverage separately
with a local model. Small synthetic inventories do not establish accuracy
on a deployment's research collection.
