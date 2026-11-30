# U2 result · 2026-11-30

**M9 gate: retain the current Article method.** The candidate reader failed both registered thresholds on the 12
PLOS families. The difference in supported-value yield favours the current method, and its interval excludes zero.

| Paired difference (candidate − baseline) | Mean | 95% interval | Threshold | Met |
|---|---:|---|---|---|
| Value F1 | −0.065 | [−0.180, +0.043] | lower ≥ −0.02 | no |
| Supported-value yield | −0.128 | [−0.215, −0.021] | lower > 0 | no |

Document bootstrap, 12 documents, 10,000 draws, seed 20260927 (REGISTRATION.md). Code locked at the commit that adds
AMENDMENT-05. Collection, review and scores are kept in git-ignored study storage; SEALS.md holds the hashes of the
draw and gold.

## Holdout (12 PLOS ONE families)

Gold: 131 populated values. Seven papers are native generations; five use production's hybrid route (AMENDMENT-05).
No cell failed, and none was retried.

| Arm | Micro P | Micro R | Micro F1 | Supported values | Calls | Tokens in / out | Cell time |
|---|---:|---:|---:|---:|---:|---:|---:|
| Baseline (Article v1) | 0.44 | 0.60 | 0.50 | 73 / 131 | 64 | 1,107,853 / 8,803 | 780 s |
| Candidate (`article-candidates-v3`) | 0.32 | 0.51 | 0.40 | 57 / 131 | 55 | 616,839 / 31,345 | 1,148 s |

The candidate reader rejected 157 readings for these reasons:
- **invalid quote:** the quote was not found in the cited passage;
- **invalid origin:** the origin did not name an offered passage.

It also made more false positives than the baseline: 141 against 101.

**Support review.** Two independent model reviewers judged the 373 blinded rows and agreed on 354 (94.9%). The
adjudicator settled the other 19, all as unsupported, and flagged one agreed row, which keeps its agreed answer.
That flag cannot change the result: one row moves the mean yield difference by at most about 0.01.

## Pilot (two synthetic families, outside the gate)

| Version | Baseline F1 / supported | Candidate F1 / supported | Cause of the candidate's result |
|---|---|---|---|
| v1 | 0.99 / 59 of 59 | 0 / 0 of 59 | origin and list-shape defects (AMENDMENT-03) |
| v2 | 0.99 / 59 of 59 | 0 / 0 of 59 | the resolver wrote values instead of IDs (AMENDMENT-04) |
| v3 | 0.99 / 59 of 59 | 0.99 / 59 of 59 | — |

## Danish document (outside the gate, AMENDMENT-01 §3)

One paper, 3 gold values. Both reviewers agreed on every row in both runs.

| Run | Baseline F1 / supported | Candidate F1 / supported |
|---|---|---|
| v1 (defective reader) | 0.33 / 2 of 3 | 0 / 0 of 3 |
| v3 | 0.33 / 2 of 3 | 0.40 / 0 of 3 |

## Limits

- All reviewers and adjudicators are fresh sessions of one model, which also wrote the candidate reader
  (AMENDMENT-01). That known bias favours the candidate, and the candidate still lost.
- Evidence granularity can reveal the arm: the baseline cites a whole unit, the candidate an exact quote.
- The reader was fixed twice after pilot signals, by dated amendments, before any holdout cell.
- The claim covers PLOS archaeological isotope papers as FREE's automatic route prepares them, with these two models.
  Many gold excerpts could not be placed in the canonical text. That affects evidence recall only, not the gate.
- A changed candidate method needs a new registration and fresh families (REGISTRATION.md step 5).
