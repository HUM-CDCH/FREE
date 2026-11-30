# Support adjudication guide (packet only)

Two reviewers judged the same rows independently by `PACKET-GUIDE.md`. You settle every row where they disagree.

## What you have

Everything you may use is in this directory:
- `packet.json`: the rows;
- `holdout-schema.json` and `PACKET-GUIDE.md`: the rules both reviewers followed;
- `reviewer-1/votes.json` and `reviewer-2/votes.json`: their votes.

You do not have the papers, and you must not look for them. Read nothing outside this directory. Use no website and
no other file, repository or log. Do not try to tell which source produced a row, and do not let the length or style
of its evidence sway you.

## Task

1. Rows where both reviewers gave the same answer keep it. Rows they answered differently are your disagreements.
2. For each disagreement, read the row: its `quote` inside `passage_text` and `context`. Decide from the rules in
   `PACKET-GUIDE.md`, not by majority, by preferring either reviewer, or by the length of the evidence. The rules
   settle every row: when the row's own evidence does not show the value for this field, this identity and the
   paper's own study, the answer is `false`.
3. If an agreed answer is plainly wrong under the guide, do not change it yourself. List it in `FLAGS.md` with the
   reason.

## Output

- `judgments.json`: a JSON object that maps **every** row `id` in `packet.json` to `true` or `false`, nothing else.
- `adjudication.json`: a JSON array with one object per disagreement:
  `{"id", "reviewer_1", "reviewer_2", "decision", "rule"}`, where `rule` names the guide rule that decided it.
- `AGREEMENT.md`: the number of rows the reviewers agreed on before adjudication, per document and in total.
