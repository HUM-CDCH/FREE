# 0048: Schema-declared recordIdentity reconciles Catalog discovery

Date: 2026-11-30. Status: accepted.

## Context

In Unified Catalog Extraction, discovery previously merged only *adjacent* occurrences carrying the same normalised printed label (`entries[-1]`). That rule was chosen so documents whose numbering restarts in a later section or series (`1., 2., ...; 1., 2., ...`) keep their distinct records apart.

However, catalogs and archival inventories often print an explicit identifier on each entry (e.g., an object ID or accession number) and later print a cross-reference, repeat notice, addendum, or index-like summary after intervening records have appeared. Without a schema signal distinguishing unique record identifiers from repeatable local ordinals, Catalog discovery publishes a repeated entry as an extra duplicate record while the rest of the pipeline extracts and exports it independently.

## Decision

1. **Optional schema-level declaration (`recordIdentity: true`).**
   - At most one top-level, non-`valueSource`, non-boolean scalar field (`verbatim-string`, `string`, `date`, `number`, or `integer`) in an Extraction Schema may set `"recordIdentity": true`.
   - The Studio Template Editor validates these rules on tree operations, exposes a checkbox for eligible top-level fields (`Identifies each record (merges repeated entries in Catalog runs)`), preserves mutual exclusivity across top-level fields, and renders a `Record ID` badge on the field row.
   - `recordIdentity` is a Catalog discovery property, not a change to value semantics: both TypeScript `fieldMeaning` and Python `field_meaning` / `_guidance_node` ignore `recordIdentity` so existing active corrections remain compatible.

2. **Discovery reconciliation (`unique_labels=True`) when `recordIdentity` is set.**
   - Catalog discovery instructs the discovery model to use that field's exact printed value as the record's label consistently across primary and repeated/cross-referenced occurrences.
   - `_assemble` maintains a document-wide index (`by_label`) keyed by normalised alphanumeric label and merges any later `record` occurrence whose key matches a previously seen entry back into that entry, retaining the first occurrence's entry ID (`<segment>@<offset>`) and initial `context`, appending the later occurrence's source ranges, and preserving `"unresolved"` if an earlier fragment ended unresolved.
   - Because any later discovery window can still append ranges to an earlier record, `_assemble(..., unique_labels=True)` has `settled()` return `0` while `prefix=True`, deferring pipelined entry extraction until discovery completes.
   - When no schema field declares `recordIdentity`, `unique_labels` remains `False` and Catalog discovery keeps its exact legacy adjacency behavior (restarted series numbering stays separate).

3. **Fragment isolation when a record owns non-contiguous ranges.**
   - `discovery.fragment_breaks` detects boundaries between consecutive owned units separated by non-furniture ledger ranges belonging elsewhere.
   - `discovery.children` refuses to carve any child spanning a fragment break (`child_dropped`).
   - Entry prompts separate non-contiguous fragments with `[...]` and multi-window entry planning/splitting avoids cross-fragment overlap (`before`/`after`).
   - `locate.BlockText.of` inserts `GAP = "\x00"` (rather than `SEPARATOR = "\n"`) at fragment breaks, blocking literal, approximate (`nearly`), and line-end hyphen joins across unrelated intervening document sections while leaving raw offsets unchanged.
   - When repeated fragments contain identical identifiers or table rows, `_Checker` prefers the single match in the earliest fragment (`_first_fragment_unique`) so extracted items remain grounded to the primary occurrence rather than falling back to ungrounded proposals.

## Consequences

- Documents with an explicit unique record key no longer emit duplicate records when entries repeat non-adjacently, without regressing restarted numbering on schemas without `recordIdentity`.
- Schemas declaring `recordIdentity` give up entry-reading pipelining during discovery (`settled() == 0`), trading early partial record publication for correct multi-fragment boundaries.
- Verified with synthetic unit and benchmark suites (`schema.test.ts`, `durable-feedback.test.ts`, `SchemaPanel.test.tsx`, `test_extract_schema.py`, `test_durable_extraction.py`, `test_extract_locate.py`, `test_unified_catalog.py`, `synthetic_pdf.test.py`) and Studio export/review suites.
