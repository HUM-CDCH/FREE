# 0019: An Article's separately read parts are resolved by the model

Date: 2026-10-11. Status: accepted, 2026-10-13; amends
[0018](0018-value-disagreements-stay-saved.md) (FREE picks no winner); amended by
[0044](0044-a-catalog-keeps-its-value-disagreements.md) (a Catalog arbitration that answers NONE will leave
a Value Disagreement).

## Context

A bounded Article asks every value context for the whole document root. A part
without the document's own value answers from what it alone shows: a cited
work's title and year from the bibliography, a section heading as the title,
a running header's author names and page numbers. Measured on nine journal
articles read in 12,288-token parts, with a corrected record description:
1 of 9 titles survived, 37 author items were running-header duplicates and 21
were foreign, every one linked to evidence by grounding. With a stale
reference-entry description, foreign author items reached 386. The same
articles read in one call were correct. A document longer than one call, any
book among them, could not be read in one call at all: the full default failed
with `article_root_unanswered`.

0018 kept every disagreement for the researcher and rejected model
arbitration. On long sources that leaves most places empty and every list
contaminated, and the researcher who owns the product chose to let the model
settle what it can.

## Decision

- **A document too long for one root call is read in bounded parts** of the
  served context instead of failing; the run records `context_fallback`.
- **Whenever the source was read in parts and any part answered, one
  reasoning call per batch of places resolves them** (`resolution.resolve`),
  even when a single part answered: that part may be the bibliography. It is
  shown the document's opening (so it knows which document is its own), each
  place's readings with the pages and source text each was read from, and the
  record and field descriptions; an item equal to an earlier one in its list
  is marked as such. A reply names no position, so a value printed several
  times in its part is shown at each place with its count, never as one
  occurrence, and is matched only as a whole word or number (10 is not the 210
  of a cited study); equal items those places do not tell apart are kept. For a scalar it answers a reading, NONE (no reading is
  the document's own, including when the opening states a value no reading
  matches) or UNSURE. For a list it answers every item with the work or entity
  its source gives the item to, copied as printed, since version 16 the shortest
  excerpt that names it (`of`, empty when none is), then its label: OWN, OTHER
  (another work's or entity's item, or, since version 15, an item whose values
  the source gives to a group: an average, range or total over several items,
  with that group as its `of`), UNSURE (the item's own abstention; since
  version 14 a list has none of its own) or REPEAT, offered only for an item
  equal to another in its list or, since version 16, for a string that is a
  form of exactly one earlier value in its list part (`_form_of`: the same
  words case, accents and punctuation aside, or that value shortened, its last
  word kept, its first kept or cut to its initial, at least one word cut: a
  running header's "A. LOVELACE" after the byline's "Ada B. Lovelace"), marked
  as such; the earlier value is never offered REPEAT for it, so the byline
  keeps its place. REPEAT is the same thing printed again (a running header, a
  repeated byline), which leaves only beside an equal item, or the earlier
  value a form is of, labelled OWN (that copy stays) or OTHER (a repeat of
  another work's item is that work's too). **An item labelled OTHER leaves
  only when its `of` is printed in the part it was read from** (whole words,
  case and spacing aside; since version 16 an `of` that reached its
  100-character limit only up to its last word, after a trailing comma,
  period, colon or semicolon, which may be a printed word's first letters when
  it and they are letters only); otherwise it stays, and it and every UNSURE
  item are
  named for review (`uncertain_items`, at their kept indices, with the label
  and `of` given). A bare label decided too much: on the PR #275 corpus the
  first own item's call was a near-tie (P(OTHER) 0.55 to 0.73, thinking off),
  and once it was another's every later item followed (0.88 to 1.0), so one
  paper lost its whole own list in both model configurations; partial and
  method-only readings of own samples were called another's too. Every
  genuinely cited item removed had its citation printed beside it. A group's
  summary given to one item had no work to name: on a collagen paper read in
  12,288-token parts, a prose part's reading gave the warm- and cold-water
  groups' averages to each species, and resolution called those items OTHER
  with an empty `of`, so they stayed, marked, beside the table part's correct
  rows (3 of 3 fresh runs); asked for the group, it named it (WWF, CWF) and
  they left, every table row staying (3 of 3). Each item
  is shown with 160 characters of source on each side, so such a citation is
  in view. An answer leaving an item unlabelled changes nothing.
  Equal values that describe different things (two finds of one material) stay
  separate items, and two readings of one own item that differ (one part read a
  sample's temperature, another its imino content) are both kept: neither is a
  repeat. Each item is shown whole, without its empty fields, where its least
  printed value is. Resolution skips a scalar read alike by several parts.
  It asks about a scalar read by only one part because it may belong to a cited work.
- **What the model settles is a model value**, marked not checked like any
  other; its alternatives and dropped items stay in the run's issues
  (`resolved_value`, `dropped_items` with each item's `of`). **If scalar resolution answers UNSURE,
  fails or gives an invalid answer, it keeps what assembly produced.** A contested place stays null with
  its Value Disagreement. A lone non-null reading stays as the model value, marked not checked.
  An item labelled UNSURE stays in the list. A failed or invalid list answer keeps the list.
- **Since version 24, NONE empties a scalar place only when the question showed
  the source of every reading and the readings are different texts.** A reading
  its part does not print as such (a number printed with thousands separators,
  an ISO date, a boolean) is shown as "not printed verbatim", without its
  source, so NONE settles nothing there: the place keeps what assembly
  produced, as after UNSURE, and is named in `resolution_not_applied`
  (`none_without_source`). Parts that read one text, whole or in part (a
  footnote with and without its mark, a line with and without its prefix),
  agree on it like parts that read it alike, which are not asked: NONE keeps
  the longest reading when each other is printed inside it and comes from a
  part that prints the longest too (`_one_text`). An enum's labels are never
  one text. A reading the model chooses stands as before.
- List resolution filters the assembled occurrences after overlap joins. Kept items
  retain their original reply coordinates, including nested positions; overlap
  diagnostics follow their retained indices. A failed resolution stays visible in
  attempt-local failure history, is recoverable, and never changes Pause or Stop
  intent sent by the researcher.
- A long list is resolved in parts of at most 60 items, fewer when its whole
  items do not fit one request, so it is never left unresolved for its
  length alone (version 13); a repeat across those parts is
  kept and stays named (`possible_repeated_items`, at its kept indices), since
  its copies were never shown together. A form and its earlier value in
  different list parts are never compared: the form stays, unnamed.

## Consequences

- `ARTICLE_VERSION` 12, 13 for token-sized list parts and repeats of
  OTHER items, 14 for attributed list answers, 15 for group summaries and 16 for cut attributions and forms
  (version 10 added the context fallback). At version 16 the `fixed_upstream` study skipped resolution for
  artifacts that predated it and refused versions 12 through 15, whose list decisions differed. Today the study
  requires the current Article version. An artifact from any other version must be run again.
- A durable call is captured under its exact request, system prompt included, and the admitted method pins no prompt,
  so an attempt planned again after the prompt changed replays only the calls whose requests are unchanged: each
  resolution request is asked anew under the changed prompt, and grounding requests built from a changed resolution
  are new calls too. An earlier prompt's reply is never reused.
- Version 16 came from an Article QA run read in three parts: the byline's authors were kept, and so were the
  first author's running-header initials (REPEAT was offered only to equal items) and a cited reference's three
  authors, labelled OTHER with an `of` that reached the 100-character limit and ended in a mark the source does not
  print there.
- Version 24 came from the ExtractBench pilot: NONE had emptied a fund's two
  totals, each read once, and a footnote read with and without its mark. The
  question had called the totals not printed: it looks for 1234567 where the
  page prints 1,234,567. Replaying the saved answers of 72 attempts asks the
  same 8,711 scalar questions and changes 3,753 outcomes: 3,707 lone readings
  and 15 texts are kept, and 31 empty places keep their Value Disagreement. Of
  the 3,053 numbers among those readings, 3,051 are printed, with separators or
  decimals, in the part that read them. Grounding then looks for the source of
  every kept value, which adds calls. The effect on scores is not measured.
- Keeping a reading whose source was not shown has a cost, measured on
  2026-12-26 by applying the rules of versions 23 and 24 to the same new
  replies (both versions ask the same questions). The questions came from saved
  readings of nine ExtractBench PDFs and from 24 invented documents whose right
  answers are known. In the five PDFs that are tax forms, version 23 left empty
  53.2% of the numbers read by one part alone and printed there, version 24
  12.7% (mean of the five). Of 84 invented fields with a value of the
  document's own, 79 were right under version 23 and 84 under version 24. Of 68
  whose readings all belong to another work or entity, 66 and 55 were right:
  the 11 lost are lone readings whose source the question had not shown, which
  version 23 emptied and version 24 keeps. The invented texts do not say how
  often real documents do this.
- A lone reading shown in its source is still emptied by NONE, because a cited
  work's value is read that way. That answer is unstable too: of 1,341
  questions about a lone reading, in requests the pilot sent again byte for
  byte, 456 got different answers, as often with the source shown (133 of 402)
  as without (323 of 939).
- Not adopted: a question that shows a number where it is printed with
  separators and asks a scalar for its `of`, as a list item is asked. In the
  same test it left empty 1.0% of the numbers above, but only 23 of the 68
  invented fields without a value of their own were right, against 55. In 331
  of the 340 answers about those fields the model named the other work or
  entity, and in 227 of the 331 it still chose the reading. No list item of the
  invented documents was named another's and kept: its label, OWN or OTHER,
  says whose the item is.
- What the runtime guarantees: an item leaves only labelled OTHER with an `of` printed in its part (one at its
  length limit: up to its last word), or as a REPEAT beside an equal item, or the one earlier value it is a form
  of, labelled OWN or OTHER (never beside UNSURE alone); every item that leaves is in
  `dropped_items` with its `of`, and every OTHER item kept and every UNSURE item is in `uncertain_items`. What
  rests on the model's judgment: whose a printed work or group is. The guard checks only that the work is printed in the
  item's part, not that it is this item's, so an own item given a neighbouring item's citation, the document's
  own title printed in a running header, or a borrowed method's citation leaves when labelled OTHER. A printed
  citation is never evidence that an item is another's; another work's item whose part does not print its work
  stays, marked for review. At its length limit an `of` whose last word is the start of a printed one counts as
  printed, so "Smith" there names "Smithson". Whether a form is its earlier value printed again or another
  person with the same initial is the model's call; an earlier value labelled OTHER anchors its form even when its
  own attribution failed and it stays, marked. Each list item's answer
  reserves room for its `of`, so list parts hold fewer items.
- A run read in one call is unchanged: one part, nothing to resolve.
- The run's completion snapshot keeps `uncertain_items`, `dropped_items` and `resolved_value`
  (`coverage.diagnostics`), each at its field and, for an item kept, its kept index; they belong to that
  snapshot only, so the results of a later attempt that names none carry none.
  An invalid list reply also names its field in `resolution_not_applied`, and failed calls and over-budget
  resolution requests are named with their reason. The review API serves them; Studio's Results do not
  list them. Reply validation and retained values are unchanged.
- The model can drop a list item that belonged to the document or pick a wrong
  reading. Unlike a Value Disagreement, a picked value reaches review and
  export as the answer; the issues keep what it replaced.
- Rejected: a list answer naming the items to keep (an item the model omits is
  lost, and a second reading of an own item reads as a repeat), and one naming
  only the items to leave out (the model sometimes named the items that
  belong, which then all left),
  auto-picking without UNSURE (forces a choice the source does not
  settle), flagging foreign items without dropping them (the contamination
  still reaches review and export), and resolving by first, majority or
  grounding (grounding attests presence, not membership in the document),
  and (version 15 candidate) requiring the `of` within the source shown beside
  the item rather than anywhere in its part: it would protect an own row whose
  table caption names a group the model wrongly gives it to, which no measured
  run did, but on the PR #277 evaluation readings it kept 14 of 55 cited or
  foreign items whose work the part prints away from their values.
- Rejected for version 24: joining the readings of one text before the question
  (it changes every question of the same request and overrides a reading the
  model chose), keeping every lone reading whatever NONE says (a cited work's
  year would come back), and a required mark on the field (no FREE schema sets
  one, and null is valid for every field).
