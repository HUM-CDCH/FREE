# 0031: A value mark is placed from the source PDF

Date: 2026-11-10 (amended 2026-12-07 for Issue #488, 2026-12-19). Status: proposed; amends [0029](0029-article-evidence-locates-its-value.md) (Studio draws a
value mark; decides its open items "narrowing a mark to its value ... and the gate it must pass" and "narrowing
inside a table cell") and the Parsing Service's rule that Extraction reads canonical results only (it also reads the
run's own `input.pdf`, to place a box and for nothing else).

Amended 2027-01-02. [0050](0050-vision-first-extraction-and-box-evidence.md)
defines new PDF Extractions. The block rules here continue to apply to
historical text selections. The measurements below describe the reader
used at capture. New crop readings use the shared RapidOCR worker.

## Context

Every Evidence mark is its Evidence Anchor's block box ([0029](0029-article-evidence-locates-its-value.md)). The
block is usually a paragraph, and Humanities Researchers search it by eye for the value. 0029 saves where an Article
value prints in canonical text (`location`), and Catalog links carry `spans`; neither is drawn, because the removed
narrowing (`narrowBox`) found the quote by searching pdf.js's text layer and could mark the wrong text.

A span counts code points of the Parsing Service's text. That text is not the PDF's: line joins, hyphens, ligatures
and quotation marks differ. So a span cannot be applied to another reader's text without finding the value again,
and a check that the text under a mark equals the value does not help: `narrowBox` passed it every time and still
marked the wrong place.

Two sources of geometry were probed on the first 6 pages of 5 real PDFs (30 pages; the documents are not
redistributable, and the methodology and results are summarised in the pull request that adds this ADR):

- **Docling's own line and word cells at parse time.** Every segment's text aligned to its line cells (567 of 567).
  On one document a footer stamped on every page had its word cells one or two words to the right of the ink (seen
  on a rendered page); a second parser was needed to refuse them. Publishing the cells would also change canonical
  page files, whose readers forbid unknown fields, and reach only Source Documents parsed again.
- **pdfium's characters under the block's box, read when the link is made.** Every word of every aligned segment
  stood in for a value (15,748). The rule below placed 15,741. Where the result and Docling's word cell named
  different places, the rendered page showed pdfium on the ink.

The same rule was then run, read-only, over the deployed parse results (553 source PDFs, 6,781 pages, every token a
stand-in value). It placed 99.3% of 2,160,337 values in blocks read from the PDF's own text, 99.4% of 13,249 table
cells, and 80.1% of 97,778 values in OCR-read blocks on pages with a text layer; 164,418 values sit on OCR-read
pages with none. Placed boxes were also tested against the rendered page. On 88 scanned pages, 87 had 80 to 100% of
their boxes on ink and one, whose text layer is shifted against the image, under 10%; the same boxes moved one line
down or half a line up never reached 30% on any page. The module as written, image check included, then ran over a
second sample of the same results: it placed 99.2% of 1,148,150 values in blocks read from the PDF's own text, 99.3%
of 11,780 table cells, and 36,125 of the 38,941 OCR-read values its text rule could place; another 160,676 OCR-read
values print under no text layer that agrees with them.

For those, a second reader of the page image was then measured (amended 2026-11-10): Tesseract's word boxes on the
block's crop, aligned with canonical text. The OCR model itself has none to give: Surya 2 (surya-ocr 0.22.1) is one
generative model that writes a block's HTML, where the earlier Surya read lines with character and word boxes, and
asked on the deployed server for a box per word or per line it answered as for its trained prompts. On 14 block crops of real scans from four works (8 on pages with no text
layer), 98 whole-word stand-in values had their ink marked on the pixels by readers who saw no prediction. The rule
below placed 52 (26 of the 56 on pages with no text layer): 50 covered at least 99% of their reference ink and no
ink outside it, and the two others were looked at on the pixels by an independent reviewer, who found the mark on
the value and the reference not. On 54 more crops (6 further blocks of those scans, 24 blocks of twelve native PDFs
rendered as images, and the same 24 degraded), it placed 101 of 162, each on the ink its reference names. Two
earlier rules placed a value on its other printing in constructed cases and were dropped: one took the one match
left in the second reading where the reader missed the first; one asked only that whole words spell the value
once, which two columns read in different orders, with words broken apart differently, defeat. The rule below
refuses both and every other constructed case (233 controls). The crops are not redistributable; the protocols,
fixed before each run, the independent review and the results are summarised in the pull request that adds this
amendment.

## Decision

A **value mark** is where a value prints on the PDF page: one box per printed line, or per printed word where it is
placed from the page image, inside its Evidence Anchor's box. The anchor's own mark is unchanged.

- **Placed when linked, in the Parsing Service, from the run's own PDF.** Where a link names the value's printings as
  code-point spans (primary `location.spans` / `spans` and any `location.alternatives` / `alternatives`), the linker reads
  the referenced pages of the run's `input.pdf` with pdfium and adds `value_boxes_pt` (for the primary occurrence on
  the link's primary anchor) and optional `alternative_boxes_pt` (`[{segment, cell?, occurrence, spans, boxes_pt}]`, one
  group per occurrence and anchor for repeated occurrences or secondary segments/cells), up to a combined budget of 64
  boxes: boxes in PDF points from the top-left of the displayed page, as `bbox_pt` is. The PDF is the
  run's immutable source, verified by digest when the run was prepared. Nothing read from it changes a value, a
  link's anchor, a span or a status: it only places printings that canonical text already located. This is the one
  exception to "Extraction reads canonical results only".
- **Which links.** A version 1 link's `location` (`spans` and `alternatives`); a version 2 link's `spans` (and
  `alternatives` if present); a version 3 link's `spans` and `alternatives` when its support is `literal`. Every
  occurrence is evaluated independently (per-occurrence partial success: an unplaceable alternative does not discard
  valid boxes placed for other occurrences, while multiple spans within a single occurrence remain placed together).
  A continued Article location or cross-segment alternative uses each target segment's own anchor boxes for its spans.
  A cell link is placed inside its cell's box from the cell's own text (and any alternative in another cell from that
  cell's box into `alternative_boxes_pt`). Not placed: a `supporting` passage (it does not print the value), an
  `input`-precision link (it has no box to draw in), a celled whole table (`table is not None`) or native uncelled
  table, and anything on a rotated page. Only the PDF's own text yields cells (`transcription/native.py`), so a coarse
  OCR `Table` block (`table is None`) has no cells and may participate in placement as a single-box OCR block.
- **Repeated printings and surroundings (amended 2026-12-07).** The characters whose middle lies in the anchor's box,
  within 1 pt (every box of a block printed in several places), are compared with the segment's text after both are folded: no
  white space, hyphens or NULs, since two readers break lines differently; ligatures unfolded; one quotation mark.
  The value is matched with 8 folded characters on each side, doubling surroundings until unique in the PDF window or
  they reach the whole text. When a whole-text match still occurs more than once in the PDF window, each anchored match
  is placed independently per occurrence rather than refused as `"printed twice"`. Where the text ends before 8
  characters, nothing else may print before, or after, under the box. No match or an unanchored edge leaves that
  occurrence without boxes. The match is never a search for the value alone.
- **One box per printed line** where the PDF's characters place the value, from the boxes of the value's own
  characters (from the page image, below, one per printed word), and each must lie inside the anchor's
  box within 2 pt, or that occurrence gets none.
- **Scanned pages first through a text layer the page image confirms.** A block the OCR model read is placed the same
  way when the PDF carries a text layer that prints the value and its surroundings as the model read them. The
  position is then the text layer's, and some scans carry one shifted against the image. So the page is rendered and
  two things are required. The page must be in register: of the tokens its text layer places in OCR-read blocks, at
  least 20 can be judged and at least 80% lie on ink, with most of the nearby ink inside the box and a word gap beside
  each side edge. And each of the value's own boxes must lie on ink. A block without a crop counts as PDF text
  under the `native` or `hybrid` transcriber or on a `page_index` page with word source `pdf`.
  Every other block is checked. A scan without a
  text layer, or a page with too few tokens to judge, is left to the page image.
- **Scanned pages from the page image, where no text layer places the value** (amended 2026-11-10, 2026-12-07,
  2026-12-19). A block the OCR model read, of one box and not a table cell (including a coarse OCR `Table` block with
  `table is None`), that the rule above did not place is read once more, only for where
  its words print: its crop of the rendered page (the block's box and 2 pt around it, bordered in its own paper
  tone) goes to RapidOCR, which returns words with their boxes. Words lying wholly outside the unpadded crop are
  discarded as border artifacts, and words overlapping the crop that overshoot only into the paper-tone padding are
  clamped to the crop bounds. For words clear of the top and bottom edges, trim only leading and trailing pixel
  rows that exactly match the paper tone across the entire crop. `Scan.place` grows every chosen word box by one pixel and refuses any mark that
  reaches past the crop's edge (`"at the crop's edge"`). Canonical text stays the only text; the second
  reading changes no value, span or anchor. Both readings are folded as above and aligned whole, and an occurrence is
  placed only if all of this holds:
  - the folded occurrence with 8 folded characters on each side is widened (doubling context until unique in the second
    reading or reaching the whole block), and every alignment of the two readings within one edit of the best maps that
    slice, unchanged, to the same characters of the second reading. A misreading away from the value is tolerated;
    one at it, beside it, missing/extra copies, swapped two-column reading order, or anything that could be shifted
    onto it is not; a text edge must be an edge of the reading;
  - the value is whole printed words in both readings, spelled alike character for character (preventing substring
    matches such as `42` inside `a42b` or `red` inside `hundred`). A word's box says
    nothing of where a comma, a quotation mark, a hyphen at a line end or a syllable inside it ends, so a value
    that leaves any of them out keeps its block mark;
  - genuine repeated whole words that align unambiguously in reading order across both readings are each placed
    independently (per-occurrence partial success, up to 64 marks total), rather than refused as `"printed twice"`;
  - the reading is in the order of its places: every word box lies in the crop, the words of a line overlap
    vertically, and the middles of the words rise along each line and of the lines down the crop. Each of the
    value's word boxes, grown by one pixel (a third of a point) to include the outermost ink, lies
    inside the crop and clear of every other word's box. A touch between two boxes refuses only the occurrence beside it,
    not its block or validly isolated sibling occurrences.

  The mark is those words' own measured boxes, one per printed word, never split, joined or interpolated, at most
  64, their areas together under nine tenths of the crop's, and inside the anchor's box within 2 pt. Anything else
  leaves the block's mark: so do a block of more than 4,000 folded characters, a reading that fails or takes more
  than 30 seconds (it is not tried again), and a block not yet read when less than 30 of a placement call's 120
  seconds are left. Desktop reads within a 45-second round instead: a block is begun while at least 5 of its
  seconds are left and read for at most what is left, and a reading cut short by the round's end is not remembered.
  The reason counted is then the page image's, under `scan:`, in place of the text layer's.
  The paper border shrinks on each axis as needed to fit 2,550 pixels. The crop keeps its
  original resolution. If the crop itself exceeds this limit or the models are unavailable,
  the block keeps its original mark.
  In the service, leave `FREE_SCAN_MARKS` unset or use `1`, `on`, `true` or `yes` to keep this default.
  The service trims whitespace and ignores case. Any other value, including an empty string, disables crop
  readings. On Desktop (`FREE_DESKTOP=1`), only `FREE_SCAN_MARKS=1` with the verified RapidOCR model
  archive permits a local reading.
- **Checked again and drawn by Studio.** `EvidenceLink.valueBoxes` and `EvidenceLink.alternativeBoxes` carry the
  boxes along with each group's occurrence index, canonical spans, and optional cell ID. Studio draws them for every
  placed occurrence directly from those groups, the active occurrence stronger, inside each anchor's mark, and
  only if a box lies inside its occurrence of the anchor. A block that holds a value mark recedes to a faint fill, so a
  page reads by its values without a selection. The anchor's mark stays the button and the accessible name; a value
  mark is a pointer shortcut that selects its own value and occurrence, not announced. A block whose every value has a value mark
  takes no pointer, so each value has one pointer target; the keyboard still reaches the block. Studio still locates
  nothing by text
  ([0005](0005-parsed-document-v2-canonical-content-stream.md)).
- **Never shown to a model, written once.** The correction context strips the boxes (`value_boxes_pt` and
  `alternative_boxes_pt`) as it strips `location`. The
  field is optional and additive: links with and without it are read alike, and no method version or DBOS patch
  guards it, as for `location` in 0029.
- **The gate.** Fast tests place values on PDFs generated in the test, whose positions the generator knows: a value
  broken by a hyphen at a line end, a paragraph in two columns, a repeated phrase, a value printed twice with the
  same surroundings, a ligature, a rotated page, a table cell, a page with no text, and scans whose text layer is
  in register, one line off and half a line off. A wrong box fails; a missing one fails only where the case expects
  one. For the page image, readings are laid out in the test, so every word's place is known: misreadings away
  from, beside and at the value, repeated values, two columns the readers took in different orders and broke into
  different words, touching and nested boxes, words and lines out of order, punctuation, quotation marks and a
  hyphen at a line end; the alignment is held to
  every alignment enumerated. Tests use both a stand-in reader and RapidOCR to place a value on a
  scan without a text layer. On real documents the check uses a reader the rule
  does not:
  every box is compared with docling-parse's word cells, and each disagreement is looked at on a rendered page. Its
  pass rule is no box on a place the page does not print the value. That check needs documents that cannot be
  committed, so its results go in the pull request.
- **Counted.** Each extraction logs how many links had spans, how many were placed and why the others were not.

## Consequences

- Canonical page files, manifests, parsed_document.v2 and their hashes are unchanged, and no Source Document is
  parsed again. A value gets a mark when a new Extraction links it; saved links are not rewritten.
- The mark covers the value's own characters, not its line or its whole token. From the page image it covers the
  value's whole printed words, and only a value that is whole words is placed.
- A value whose surroundings the two readers spell differently, beyond the fold, gets no mark. So does a value in a
  block whose box also covers a neighbour's characters at a text edge.
- Extraction opens the PDF for the pages its links cite, under the process-wide pdfium lock only while pdfium
  runs: once for the final result, and once more for each partial publication (an Article retain round, a finished
  unified Catalog entry). A page is rendered only where an OCR-read block is placed on.
- Studio versions predating this change ignore the optional boxes and show the anchor mark.
- Printed Lines (0024) stay the way to narrow what the page image does not place. How their line boxes would reach
  a link written before they exist is not decided here.
- From the page image, coverage is partial by design. Not placed: a value beside punctuation its span leaves out,
  a part of a word, a word broken at a line end whose hyphen canonical text dropped, a value whose letters print
  again in its block (a short number inside a longer one), a value the two readers spell differently at or beside
  it, a block of several boxes, a celled or native table, a rotated page, and a block whose reading is out of order (2 of the 14
  measured crops). On those crops that left 26 of 56 whole-word values placed on pages with no text layer. What
  remains possible is what any reading of text allows: a reader that misses the value where it prints and reads
  the same letters, in the same surroundings, elsewhere. Not measured: values as researchers cite them (the saved
  Extractions audited hold no citation with spans on a page with no text layer), how often a cited value is whole
  words, a value of several words on real pixels (it is placed as the same per-word boxes), scripts and languages
  beyond the four models, and a block set in several columns under one box (constructed cases only).
- The historical host took 0.3 to 1.4 s per block with four language models. This measurement predates
  the switch to RapidOCR and does not estimate its latency. A reading is kept in the
  worker's memory, by the crop's pixels, for the later placements of the same block (512 readings, the least
  recently used dropped first).
- A mark from the page image is not deterministic as one from the PDF's characters is: a reading that fails, or a
  call that runs out of time after the worker dropped the reading, leaves a later placement of the same link without
  the mark an earlier one had. The snapshot that carries it is then another snapshot, never a conflicting one.
- What that leaves unmarked, counted on the deployed parse results on 2026-11-10 (576 results of 557 distinct PDFs;
  every token of an OCR-read block a stand-in value; pages counted per result): 125 PDFs carry no text layer on any
  page (612 pages, 171,908 values, none placed). Another 405 pages in 106 PDFs have too few tokens to judge: their
  OCR-read blocks are all crops, 383 pages with no text under them, and the text rule places 210 of their 14,820
  values, so a lower threshold would not help. 13 pages in 2 PDFs are refused as not registered. The 532 registered
  pages, in 18 PDFs, place 148,386 of 170,513 values. No table the OCR model read has cells (31 tables), so no
  OCR-read cell is ever placed.
- *Value mark* enters CONTEXT.md when this is accepted.
- Rejected: Docling's cells written to the page file at parse time (a canonical change, a new parse of every Source
  Document, and the one geometry the probe saw on the wrong words); the same cells from a second Docling pass after
  extraction (a layout model run per cited page that must reproduce the saved text); a mark on the whole line
  (coarser than the value, with no gain in safety once the value's characters are placed); narrowing in pdf.js's
  text layer (0029).
