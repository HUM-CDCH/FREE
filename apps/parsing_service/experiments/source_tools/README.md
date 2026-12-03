# Source text tools

From the Parsing Service directory, open a complete canonical run and send one JSON object per line.

```sh
python -m experiments.source_tools /path/to/canonical/run
```

The first reply identifies the source generation, digest, page count and first segment. All offsets are Unicode code points in that generation. Every search, read and selection stays on that source.

| Operation | Example | Result |
| --- | --- | --- |
| Outline | `{"op":"outline"}` | Page starts and canonical headings in reading order. Each entry gives its section’s first segment (`section`), `lastSegment`, `firstPage` and `lastPage`, inclusive. Follow `nextCursor` for more. |
| Search | `{"op":"grep","text":"archive"}` | Paginated occurrences with context and original spans. Optionally pass a `section` ID from the outline. Pass `nextCursor` as `cursor` to continue the same query. |
| Read | `{"op":"read","segment":"p1_s0"}` | Raw text, layout label, addressable cells and the next segment. Set `normalized: true` to also see this window’s search spelling. Use `nextOffset` or `nextCellCursor` to continue. |
| Extract | `{"op":"extract","first":"p1_s0","last":"p2_s1","prefix":"The archive","suffix":"in May."}` | Reconstructed text, exact raw slices, ordered spans and the IDs of intervening blocks that were excluded. |
| Extract a cell | `{"op":"extract","first":"p2_s4","cell":"r2_c1"}` | The raw text from that canonical cell. |

Sections start at a printed heading, at the beginning of readable body text or after an unreadable or uncertain boundary. Each extends until the next section. Page-start entries point back to their section’s first block. The map uses the original canonical reading order and is built in memory on first use. A heading can be missing or mislabeled. An unscoped search covers the whole generation.

A read always returns raw segment offsets. `normalizedText` describes the displayed window; use search to locate its characters in the canonical text before selecting them. Structured table reads include the canonical row and column counts and the producer. Cells report their role when available and spans greater than one; omitted row or column spans equal one. OCR tables without a cell grid retain their raw segment text.

Search normalizes whitespace, case, Unicode forms and words hyphenated across lines. Selection retains the original slices for inspection. Across segments the displayed value uses the linker's existing spacing and hyphenation conventions. For a word or identifier split without a space, pass `"join":"tight"` to search and selection to concatenate fragments at segment boundaries. For a short literal within a single segment or cell, pass `text` to select its exact occurrence. A coarse OCR table with no detected cells supports a literal or explicit character range at segment precision. The two boundary strings are inclusive. For a repeated boundary, copy the exact `start` and exclusive `end` from the chosen occurrence. The `segments` array can list an explicitly discontinuous selection in reading order. Reading-order gaps and unreadable text block a selection across them.

Cross-page search supports both ordinary body text and continuations separated by recognized running furniture. An inferred running header remains individually readable, and the explicit segment list can include it. A match locates text. Its record and field attribution still require checking.

To exercise the model loop for **one verbatim value**, use the configured extraction endpoint:

```sh
python -m experiments.source_tools /path/to/canonical/run --find "The port of arrival for lot A18"
```

The model navigates by emitting one JSON action at a time with unconstrained decoding. Each request includes the question, source identity, two recent observations and the latest valid selection's boundaries. Each observation has an 8,192-character display limit. The complete selection stays outside the prompt. Only a successful canonical extraction supplies the returned value and raw spans. The model can accept, replace or decline it.

The result records model actions, token counts, actual tool dispatch outcomes, oversized observations withheld from the model, and the canonical ranges returned by reads and selections. Search previews and outline entries guide navigation. The outline returns up to 16 entries per page of results, with up to 96 original characters per heading. It reports the labels present in the canonical generation.

An unresolved request and an exhausted step budget have separate statuses. This experiment runs independently of Studio extraction and its saved results.

## Export the document

`python -m experiments.source_tools RUN_DIR --export-ir > document.json` exports one verified generation locally.
`blocks` includes blank, unreadable and furniture segments, in physical page and parser order. Its raw text comes
directly from the immutable page files. Half-open `char_interval` offsets count Unicode code points in those blocks
joined by one LF. Normalized text is a search view. The extraction database represents a parser NUL as U+FFFD at
the same position. The export retains the original character. Coordinate extent distinguishes measured boxes
from a whole input. `pre_tags` contains inexpensive lexical hints for complete ISO dates, measurements with
printed units and prices with explicit currency. Its offsets are local to the original block. An empty list
carries no conclusion about other entity types, personal data or relevance to a schema. `tables` keeps the parser's HTML when available and any measured cell grid, including merged cells.
`tree.children` names canonical section starts, their inclusive end and page range. Heading labels come from the
parser. A `possible_continuation_of` hint links a prose block beginning in lowercase to a preceding page's
hyphenated ending when their source order is available. Source order issues remain visible. Schema and model
changes reuse the same generation.
