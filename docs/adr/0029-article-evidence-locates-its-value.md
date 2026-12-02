# 0029: Article Evidence locates its value

Date: 2026-11-03. Status: proposed; amends [0024](0024-printed-lines-narrow-scanned-evidence.md) (a link's spans
include an Article link's `location`; Studio no longer narrows through pdf.js's text layer).

## Context

Studio boxed a segment link's mark to its quoted text when pdf.js's text layer showed it (`narrowBox` in
`useEvidenceOverlays.ts`), reading the quote only from `grounding.textSpans`. Only the recipe's (version 2) and the
unified Catalog's (version 3) links carry spans. An Article's links are version 1 (`Link` in `kie/extract/stages.py`):
the segment, its box, the cell when the box is the cell's, and no spans. So no Article mark narrowed: two values of one
paragraph are one paragraph-sized mark, and the researcher looks for each value inside it. Locating the value in
canonical text does not establish that its PDF mark is safe. The text-layer narrowing methods produced failures in
pre-registered automated checks: they can mark the wrong text. Those experimental verdicts remain provisional until
human adjudication; this change carries the location and keeps every mark at block level.

## Decision

A value's **printing** is one place where its text, or for a number one spelling of it, occurs in the source text.

- **Located when linked, in the Parsing Service.** Article grounding first locates the value inside the chosen
  candidate, using its range in the passage's text. A text value with a coarse link can also match across adjacent
  body segments. The complete normalized printing must have exactly one occurrence through the chosen passage.
  When the verifier chose a source span or a uniquely placed quotation, the printing must overlap its range.
  The search skips parser-labelled page headers and footers. If that finds no printing, it also skips a
  complete copy of a neighbouring page's labelled footer with exactly one placement in the same bottom margin,
  including copies split into consecutive blocks. Labelled placements count toward uniqueness, and competing
  placements sharing a block are left in the search. A string of digits alone does not establish a repeated footer.
  An unread passage, a table, or a gap of more than one page stops either search. Footnotes and other body text
  participate in the match.
  The link gains `location = {spans: [{segment, start, end}], raw}`. Spans are ordered, non-overlapping half-open
  code-point ranges, including one in the primary segment. For a continued printing, `raw` joins the exact
  canonical slices with a newline. `link_json` omits `location` when no printing was located.
- **Only a unique printing.** The value is located only when it prints exactly once in the candidate's range; no
  printing or several leave the link coarse, as does a value that does not occur in the text (often a yes/no, a label
  or a derived value). For a typed number, every numeric token in the range one of whose readings equals it is a
  printing, in these spellings: a decimal point or comma (`18`, `18.0`, `18,0` and `18.00` all print 18) and thousands
  separators (`1,000` reads 1 and 1000); a separator text extraction spaced (`0 . 02`, `0. 02`, but not the list `18,
  20`); a slash between digits (`1/2` prints 1 and 2); a digit, then one space, no-break or narrow space, thin space,
  `'` or `’`, then exactly three digits (`1 234` and `1'234` print 1, 234 and 1234; a tab, a line break or two spaces
  part two numbers); a `+` sign (`+42` prints 42); and an exponent (`1.8e1`, `1.8E+1`, `18e0`, `1.8×10^1`, `1.8 x
  10^1` and `1.8 × 10¹` print 18; `1.8 × 101` and `1.8 × 10-1`, perhaps a superscript text extraction lowered, read
  both ways: 18, 1.8 and 101, and 0.18, 1.8, 10 and 1; so a product such as `50 × 100` is never located on either). So
  18 printed once as `18` and once as `18.0` or `1.8e1` is not located, and 10 is never found in `210` or `10.5`. A
  token that is one of several numbers or may be (spaced, slashed or grouped), that a `+` sign precedes, that is an
  exponent form, or that a combining mark continues (`2005` and U+0338) counts as printed there but is never located
  on. A string of digits is found only as a whole number too, by the same rules in the shared numeric `locate` (no
  part of `± 0 . 02`, `1/2`, `1 234`, `+42` or `1.8×10^1`), though only its own spelling counts as a printing. That
  shared `locate` is also the Catalog's: `forms()` is unchanged, but the Catalog's and the unified Catalog's
  acceptance no longer find a number that is part of one of those tokens (`20` in `value 0 . 20`, `0,6` in `Wdg.
  0,6/0,7`, `7` in `SD 7 122`), nor text right after a combining mark that NFKC leaves uncomposed (it belongs to the
  word before). Where the quote prints the value only so, the Catalog reports `value_not_in_quote` instead of
  accepting it, and the unified Catalog, after trying the other cells of a quoted cell's row, reports
  `value_not_in_quote` or takes the quote as supporting for a derived field or one with allowed values. Where the
  quote also prints the value whole, that printing is taken, and a keyed field whose value follows its key only in
  such a form reports `key_context_missing`.
  Amended 2026-12-02 (unified Catalog entry version 9): an entry's text value that begins with a label its one
  located quote prints in round brackets before a colon (`roll 1: 8-9` in `Photos (roll 1): 8-9`) is no longer
  `value_not_in_quote`. The place is linked as supporting Evidence, so `verbatim` is false, and the value keeps the
  model's text. The rule accepts that one shape. The opening bracket follows a space and precedes a letter; the
  closing one is the next bracket and stands directly before the colon; the value starts at the label's first
  character and ends where the quote ends. But for that closing bracket the value is spelled as the quote spells it:
  case, hyphens and every character, with only runs of whitespace alike. It ends a token that at most a `.`, `,`
  or `;` follows, and a number at its end is whole. Every other difference stays `value_not_in_quote`: any other
  bracket, a value that starts elsewhere, another spelling (`5 MW` for `5 mW`), a cut number or a left-out mark
  (`8.5`, `2020-05-03`, `5!`). Dates, numbers, document fields and heading context match as before. One
  excavation report showed the case; 182 saved Catalog artifacts of five documents held none among 13
  `value_not_in_quote` pairs. Three reviews found 24 wrong accepts in wider forms of this rule and the next.
- **Anchored to the candidate.** The chosen candidate remains primary. A unique complete continued printing sets
  `verbatim` to true. A single-passage location retains the existing `verbatim` decision. The repetition diagnostic
  was retired by [ADR 0033](0033-repetition-does-not-make-evidence-uncertain.md). Table locations require a cell
  because the whole table's box excludes the caption in its text.
  Amended 2026-12-02 (Article version 23): a value whose DOI link the chosen evidence breaks between the resolver's
  address and the DOI (`https://doi.org/ 10.1000/j.x` for `https://doi.org/10.1000/j.x`) is located with that
  break joined and its `verbatim` set to true, when nothing else located it and the joined text has exactly one
  place in the candidate. The rule accepts that one shape. `locate` leaves out one space of the evidence: after a
  whole token that is `http://` or `https://`, then `doi.org/` or `dx.doi.org/`, and before text that begins as a
  DOI does (`10.`, four to nine digits, a slash). But for that space the value is spelled as the evidence spells
  it: case, hyphens and every character, with only runs of whitespace alike. It starts a token and ends one that at
  most a `.`, `,` or `;` follows, with whole numbers at its edges and no sign or operator before a leading one. No
  other URL is joined: text extraction prints a line break as a space, so a URL that ends in a slash cannot be
  told from one a line broke (`example.org/ 03/May/2020`). A link in brackets, a second broken link, a break
  inside the DOI, a DOI printed without a scheme and a link broken across two passages are not joined. The Catalog
  and `contains`, which routing uses, are unchanged. One reference list showed the case; 1,086 URLs in locally
  saved text held no other.
- **Beside grounding, not in it.** `plainEvidenceLink` projects it to `EvidenceLink.location` (`textSpans`, `raw`),
  never into `grounding`: grounding records how a value was accepted, which a version 1 link does not, and `location`
  would only refine how its anchor's box is drawn. Evidence is still located by its anchor's identity, as
  [0005](0005-parsed-document-v2-canonical-content-stream.md) requires. Deploy the multi-range reader before
  the writer because a single-span reader rejects the new locations. The reader accepts optional locations.
  Producer and readers share `apps/parsing_service/tests/fixtures/contracts/article-location-link.json`.
- **PDF placement is decided separately.** Studio accepts and validates `location` but does not use it or
  `grounding.textSpans` to narrow a PDF mark: placement follows [ADR 0031](0031-a-value-mark-is-placed-from-the-source-pdf.md).
  Narrowing a mark to
  its quote in pdf.js's text layer (`narrowBox`) failed a pre-registered safety gate, since it can mark the wrong
  text, and is removed. The Markdown view uses saved `location` or literal `grounding.textSpans` to mark the value
  when the canonical block text maps exactly to its Markdown, accounting for heading/code wrappers and converting
  code-point offsets to UTF-8 bytes. It keeps the whole anchor when that mapping cannot be verified or the Evidence
  is supporting rather than literal. It never searches the document for the value or requires PDF value boxes.
  A table-cell anchor uses saved literal offsets in its containing `kei-exp` table block, whose Markdown is the
  canonical segment text. Studio checks the covered text against the saved `raw` and keeps the cell's anchor identity.
  A cell without checked offsets stays unmarked: the package does not retain its individual Markdown byte span.
- **Correction context.** The correction context (`modelEvidence` in `durable-feedback.ts`) omits the ranges
  and raw text in `location`. It retains the saved `verbatim` decision.
- **Written once.** A link is written with its saved value and never rewritten (`retained.py`). Locating it then
  keeps the location in the link's lifecycle, computed from the passage text it was linked to; a read-time locator
  (a Python sidecar, or a TypeScript port of `locate`) would locate against whatever text and code read it. The field
  is optional and additive, so no Article method version or DBOS patch guards it: this version's readers accept links
  with and without it. An attempt whose first links a worker from before it published, recovered by this version,
  reads its saved replies again and publishes the located links as new snapshots beside the old ones: a snapshot's
  identity follows its digest, so they never conflict (`test_durable_extraction.py`, on the in-memory coordination
  contract).

## Consequences

- An Article link can locate a printing through multiple passages while retaining its primary Evidence Anchor.
  Markdown draws the saved ranges. The PDF uses the corresponding block boxes when the printing crosses
  segments. Within a segment, PDF value marks still require the gate in ADR 0031.
- Earlier links retain their saved form. Only newly linked values can gain a continued location.
- Not decided here:
  - Narrowing a mark to its value, from `location`, `grounding.textSpans` or the PDF itself, and the gate it must
    pass.
  - Article `quoted` or `spans` grounding as the default, where values that are not verbatim or print several times
    could be located.
  - Printed Lines on scanned pages ([0024](0024-printed-lines-narrow-scanned-evidence.md), proposed): a `location`
    counts there as the link's spans once 0024 is built.
  - A table's caption: the parser inlines it into the table's text yet keeps the table's box without it, so a whole
    table's link is not located and a value printed in the caption has a mark that misses it until that box includes
    the caption.
  - Narrowing inside a table cell.
