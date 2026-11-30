# 0046: The Parsing Service writes the document Studio shows

Date: 2026-11-29. Status: proposed, to be accepted once Evidence anchors have one owner
([#428](https://github.com/HUM-CDCH/FREE/issues/428), M4). Would supersede the producer in
[0005](0005-parsed-document-v2-canonical-content-stream.md).

## Context

Under 0005, Studio builds the public `ParsedDocument` and its Markdown from the Parsing Service's page files.
Source ranges count Unicode code points within a segment. Studio highlights UTF-8 bytes in the rendered
Markdown. Two records can share a paragraph: a character such as `𝔸` before the second record takes one
source position and four bytes. The block's start alone cannot locate that record. Studio also searches
for table cells again, and some segments the Parsing Service links have no display anchor.
See the [Markdown producer](../../apps/studio/api/_kei_exp.ts) and the
[shared-paragraph and rewritten-list fixture](../../apps/studio/src/recordBlocks.test.tsx).

## Decision

- **The Parsing Service writes a display package with each representation generation.** It holds the canonical
  Markdown, page, block and cell spans, and Evidence anchors with their available geometry. For each segment
  whose text survives rendering, the package maps source code-point boundaries to UTF-8 byte offsets in that
  Markdown, including any heading or code prefix. Where rendering rewrites the text and an exact range is
  unavailable, identify the whole block as the fallback.
- **Studio reads the package through 0005's typed interface.** It looks up both ends of a record range in the
  supplied mapping. A block-only highlight stays marked inexact, as it is today for a rewritten list or a
  record with only a start segment. Studio can then retire its Markdown builder, offset conversion and cell search.
- **Keep 0005's representation rules.** The content stream, footnotes and captions, sanitized provenance and
  geometry checks before drawing still apply.

## Consequences

- Schema Suggestion, the chat and the document view can use the same Markdown and offsets. The producer
  must account for each linked anchor, including those without drawable geometry.
- A change to the display format is a change to the package contract. Generations already saved need their
  package written before Studio retires its translator.
