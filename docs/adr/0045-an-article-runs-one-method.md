# 0045: An Article runs one method

Date: 2026-11-29. Status: accepted, not yet implemented ([#428](https://github.com/HUM-CDCH/FREE/issues/428));
amends [0015](0015-extraction-method-pinned-at-admission.md) (Article settings).

## Context

The Model Configuration page's Advanced tab lets a researcher choose how an Article is read and checked: `context`
and `context_tokens`, `grouping`, `overlap_passages`, `rendering`, `grounding` (source labels, generated quotes,
source spans, off), `grounding_overflow` and `evidence_policy`. They are saved as Extraction Method Settings and
pinned at admission. The product needs values with Evidence, not a choice of algorithm. Each option is a branch in
the Article method that review, export and evaluation must cover in every combination, and `method.py` already
calls them experimental.

## Decision

- **The product runs one Article method.** Studio no longer shows or saves Article Extraction Method Settings. Every
  new Article Extraction is admitted with the method Studio runs by default today: the whole source (read in parts
  only when it does not fit, at the ceiling the served model allows), source labels for verification, large checks
  in windows, every populated record field verified except booleans, which verification skips.
- **Alternatives live in the experiments.** The options stay available to `experiments/` for evaluation, not to
  researchers.
- **A better method replaces the method, not a setting.** A change that wins on held-out documents, such as reading
  candidates with quotes, ships as a new Article method version.

## Consequences

- The Advanced tab loses its Article section; saved Article settings are removed by a data migration.
- Extractions already admitted keep their pinned method and replay as before (0015).
- Evaluation measures the one method the product runs.
- A researcher can no longer turn verification off or trade it for speed.
