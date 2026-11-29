# 0046: The Parsing Service writes the document Studio shows

Date: 2026-11-29. Status: proposed, to be accepted once Evidence anchors have one owner
([#428](https://github.com/HUM-CDCH/FREE/issues/428), M4); supersedes the producer of
[0005](0005-parsed-document-v2-canonical-content-stream.md).

## Context

0005 makes `ParsedDocument` the sole public typed interface for a parsed PDF and has
[`_kei_exp.ts`](../../apps/studio/api/_kei_exp.ts) produce it from the Parsing Service's page files. That keeps a
second canonical form of every document in Studio: 709 lines of TypeScript re-read the page files, rebuild the text
offsets Python already had and create Evidence anchors under rules that differ from Python's, and `recordBlocks.ts`
finds table cells again with `indexOf`. Python links values to segments Studio gives no anchor, so a value can be linked but not drawn.

## Decision

- **The Parsing Service writes a display package with each representation generation.** It holds the canonical
  Markdown, its page, block and cell offsets, every anchor and its geometry, computed once by the code that owns the
  representation.
- **Studio decodes it strictly and translates nothing.** The decoder keeps 0005's role as the one public typed
  interface; `_kei_exp.ts`, the offset rebuilding and the cell search go.
- **0005's representation rules stay.** The content stream, footnotes and captions, sanitized provenance and the
  geometry checks before drawing are unchanged.

## Consequences

- Schema Suggestion, the chat and the document view read the same Markdown, with the same offsets.
- Anchor rules exist once, so a linked value is always one Studio can draw or mark as having no geometry.
- Rendering moves towards the Parsing Service; a change to the display format is a change to the package contract.
- Generations already saved need their package written once before Studio stops translating them.
