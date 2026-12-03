# Source text tools

From the Parsing Service directory, open a complete canonical run and send one JSON object per line.

```sh
python -m experiments.source_tools /path/to/canonical/run
```

The first reply identifies the source generation, digest, page count and first segment. All offsets are Unicode code points in that generation. Every search, read and selection stays on that source.

| Operation | Example | Result |
| --- | --- | --- |
| Outline | `{"op":"outline"}` | Page starts and canonical headings in reading order. Follow `nextCursor` for more. Read the indicated segment for the complete text. |
| Search | `{"op":"grep","text":"archive"}` | Paginated occurrences with context and original spans. Pass `nextCursor` as `cursor` for subsequent matches. |
| Read | `{"op":"read","segment":"p1_s0"}` | Raw text, layout label, addressable cells and the next segment. Use `nextOffset` or `nextCellCursor` to continue a window. |
| Extract | `{"op":"extract","first":"p1_s0","last":"p2_s1","prefix":"The archive","suffix":"in May."}` | Reconstructed text, exact raw slices, ordered spans and the IDs of intervening blocks that were excluded. |
| Extract a cell | `{"op":"extract","first":"p2_s4","cell":"r2_c1"}` | The raw text from that canonical cell. |

Search normalizes whitespace, case, Unicode forms and words hyphenated across lines. Selection retains the original slices for inspection. Across segments the displayed value uses the linker's existing spacing and hyphenation conventions. For a word or identifier split without a space, pass `"join":"tight"` to search and selection to concatenate fragments at segment boundaries. For a short literal within a single segment or cell, pass `text` to select its exact occurrence. A coarse OCR table with no detected cells supports a literal or explicit character range at segment precision. The two boundary strings are inclusive. For a repeated boundary, copy the exact `start` and exclusive `end` from the chosen occurrence. The `segments` array can list an explicitly discontinuous selection in reading order. Reading-order gaps and unreadable text block a selection across them.

Cross-page search supports both ordinary body text and continuations separated by recognized running furniture. An inferred running header remains individually readable, and the explicit segment list can include it. A match locates text. Its record and field attribution still require checking.

To exercise the model loop for **one verbatim value**, use the configured extraction endpoint:

```sh
python -m experiments.source_tools /path/to/canonical/run --find "The port of arrival for lot A18"
```

The model navigates by emitting one JSON action at a time with unconstrained decoding. Each request includes the question, source identity, two recent observations and the latest valid selection's boundaries. Each observation has an 8,192-character display limit. The complete selection stays outside the prompt. Only a successful canonical extraction supplies the returned value and raw spans. The model can accept, replace or decline it.

The result records model actions, token counts, actual tool dispatch outcomes, oversized observations withheld from the model, and the canonical ranges returned by reads and selections. Search previews and outline entries guide navigation. The outline returns up to 16 entries per page of results, with up to 96 original characters per heading. It reports the labels present in the canonical generation.

An unresolved request and an exhausted step budget have separate statuses. This experiment runs independently of Studio extraction and its saved results.
