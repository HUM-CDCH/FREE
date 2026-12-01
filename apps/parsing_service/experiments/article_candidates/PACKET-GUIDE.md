# Support review guide (packet only)

You are one of two independent reviewers. Each row of `packet.json` is one claim about a research paper, together
with the passage offered as its evidence. You decide whether that evidence, as shown, supports the claim. Another
reviewer judges the same rows separately, and an adjudicator settles any row where you disagree.

## What you have

Everything you may use is in this directory:
- `packet.json`: the rows to judge;
- `holdout-schema.json`: the definitions of the fields;
- this guide.

You do not have the papers, and you must not look for them. Read nothing outside this directory. Use no website and
no other file, repository or log. The rows come from more than one source, in an order that means nothing. Do not try
to work out which source produced a row, and do not let the length or style of its evidence sway you.

## A row

- `document` names the paper. `field` names the schema field, as a path. `identity` places the claim inside a list
  item, for example a sample or a site, through the item's identifying value. `value` is the claimed value.
- `quote` is the evidence offered. `passage_text` is the full text of the passage that contains it, and `origin.page`
  is that passage's page. `context` lists any further passages offered alongside it.

## Decision

Mark the row `true` only when a reader holding only `quote`, read inside `passage_text` and `context`, can tell all
of these:
1. **Value.** The value is stated there, as the value of this field under the schema definition. A value the passage
   only allows, or that you would have to guess, does not count.
2. **Identity.** It belongs to this identity: the right site, sample or item. If `identity` is empty, it belongs at
   the document level.
3. **The paper's own study.** It belongs to this paper's own study, not to another work the passage cites or
   compares with. Treat it as the paper's own when the passage gives no sign otherwise.

Otherwise mark it `false`. In particular:
- finding the value's text somewhere in the passage is not enough. The passage has to state it for this field and
  this identity;
- if the passage supports only part of a compound value, for example a longer name than it prints, mark `false`;
- when `identity` is ambiguous or missing and the passage does not settle which item it means, mark `false`;
- do not use what you know about the field, the site or the paper from anywhere else.

Judge each row on its own. Two rows may make the same claim with different evidence, and they can deserve different
answers.

## Output

`votes.json`: a JSON object that maps every row `id` in `packet.json` to
`{"supported": true|false, "reason": "<one sentence>"}`.
Leave no row out. Then write `SUMMARY.md` with one line per document: rows judged, `true`, `false`.
