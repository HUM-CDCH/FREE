# U2 amendment 06 · 2026-11-30

**Status.** Written after the holdout was scored and before any packet-only judgment exists. It corrects a deviation
in the step 5 support review. It changes no collected cell, packet or gold. It is not in `compare.py`'s FROZEN set, so
the archived manifests keep verifying. REGISTRATION.md and AMENDMENT-01 to -05 stay byte-identical.

## The deviation

AMENDMENT-01 §1 says each step 5 reviewer and adjudicator starts in a directory that holds "the blinded packet". The
first support review gave its sessions more than that:
- the packet;
- the papers' PDFs;
- the holdout schema;
- a guide that asked them to check each value against the PDF.

That followed the README runbook ("the opaque-ID packet, original PDFs and pinned sources"), but where the two
conflict the amendment governs. With the PDF open, a reviewer can accept a citation whose decisive words are on
another page. The adjudicator flagged one such row.

## The correction

- **A new review.** Two fresh sessions judge every row of the same `packet.json`, then a fresh adjudicator settles
  their disagreements.
- **What they get.** A directory holding only the packet, the field definitions from `holdout-schema.json`, and a
  guide. The guide judges a row supported only when the row's own `quote`, read in its `passage_text` and `context`,
  shows that this value belongs to this field and identity for the paper's own study.
- **Which result counts.** Its `judgments.json` gives the registered supported-value yield and its interval. The
  first review is kept and reported as a sensitivity analysis.
- **What does not change.** The F1 interval does not depend on support judgments, and it alone already fails the gate.
- **The Danish run** is reviewed again the same way and reported as before, outside the gate.

## Known packet defects, kept as collected

A review of the harness found two packet defects. Fixing either would change the frozen code, so the packet stays as
collected and RESULT.md reports both:
- **Whole-table citations.** When production drops a cell ID because the cell has no bounding box, the baseline
  citation is shown as the whole table passage instead of the cell.
- **Duplicate rows.** Rows that differ only in a repeated `context` receive two IDs.
