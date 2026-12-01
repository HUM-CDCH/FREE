# U2 result · 2026-11-30

**M9 gate: retain the current Article method.** On the 12 PLOS families, the value F1 lower bound of −0.180
misses the registered −0.02 threshold on its own. The packet-only yield interval includes zero and also misses
its threshold.

| Paired difference (candidate − baseline) | Mean | 95% interval | Required lower bound | Met |
|---|---:|---|---:|---|
| Value F1 | −0.065 | [−0.180, +0.043] (model-annotated gold) | ≥ −0.02 | no |
| Supported-value yield, packet-only | −0.050 | [−0.134, +0.040] (model-annotated gold) | > 0 | no |

Each paper contributes one paired difference with equal weight. The document bootstrap used 10,000 draws and seed
20260927. Code was locked at `ac3c0c2e`. The cells, packets and scores are in git-ignored study storage.
Each manifest pins the production code both arms ran, so later changes make `verify_manifest` refuse a rescore.
Rescore from `ac3c0c2e` or a later commit of branch `exp/article-candidates`, not from `dev`. AMENDMENT-04 and -05
were ratified by the project owner on 2026-11-30.
[Registration](REGISTRATION.md) · [Gold and draw seals](SEALS.md) · [Support review correction](AMENDMENT-06.md)

## Holdout

Both arms read the same generation of each paper. AMENDMENT-05 prescribed native transcription for seven and
production hybrid for five. **Production routing check (descriptive, not registered).** Run on the seven native
papers' PDFs after scoring, production's `ocr.resolve` chose hybrid for all seven, for example for 11 artwork
regions on `pone-0245222`.
Automatic routing would therefore choose hybrid for all 12. The paired results apply to the generations tested.

| Arm | Micro value P / R / F1 | Macro value P / R / F1 | Exact-cell accuracy | Supported / gold | False positives |
|---|---|---|---:|---:|---:|
| Baseline (Article v1) | 0.436 / 0.595 / 0.503 | 0.549 / 0.689 / 0.600 | 34/60 (56.7%) | 65/131 | 101 |
| Candidate (`article-candidates-v3`) | 0.322 / 0.511 / 0.395 | 0.484 / 0.623 / 0.534 | 30/60 (50.0%) | 57/131 | 141 |

Macro averages the field-specific rates. A cell is exact when the arm recovers the complete gold multiset for one
field on one paper. Supported yield counts recovered gold values with at least one supporting citation, divided
by all populated gold values on that paper.

| Arm | Calls | Tokens in / out | Total cell time | Rejected citations | Gold values without support |
|---|---:|---:|---:|---:|---:|
| Baseline | 64 | 1,107,853 / 8,803 | 780 s | 93 | 66 |
| Candidate | 55 | 616,839 / 31,345 | 1,148 s | 120 | 74 |

Every cell completed with predictions on its first run. Neither arm recorded a failed call or an unresolved
disagreement. Before resolution the candidate rejected 96 readings for a quote absent from the cited unit and
61 for an origin absent from the offered context.

**Rejection attribution (descriptive, not registered).** Of 157 rejections, 151 came from the fields model.
87 quotes matched a different unit, 45 tags did not exist, 14 origins were null and 5 quotes occurred nowhere
in the document. On `pone-0254360`, both out-of-context citations to `p32_s11` also lacked the quote in that
passage. The reader caused the other six rejections through literal Unicode and whitespace matching. Even if
each added a distinct supported value, holding other predictions fixed, the candidate would reach at most 63
against the packet-only baseline's 65.

**Yield by tested route (descriptive, not registered).** The candidate yielded fewer supported values on three
native papers and tied on four. It yielded fewer on three hybrid papers and more on two.

## Support review

The first review (descriptive, not registered) followed the original runbook. Both reviewers and the adjudicator
consulted the PDFs despite AMENDMENT-01's packet restriction. The reviewers agreed on 354 of 373 rows. The adjudicator
rejected all 19 disagreements and flagged an agreed site name whose full wording appeared on another page.
AMENDMENT-06 required a fresh review of the saved predictions.

Two fresh reviewers independently judged every row using only the blinded packet, field definitions and guide.
The offered quote, passage and context had to establish the value for that field and identity in the paper's own
study. They agreed on 359 of 373 rows. A fresh adjudicator settled the 14 disagreements from the same evidence
and the votes, accepting one and rejecting 13. Agreed answers stood by rule.

The adjudicator flagged 83 agreed-true rows. One title changed the printed spacing. For the other rows, inventories,
captions or sample descriptions named sites or tissues without establishing that their specimens underwent isotope
measurement. The reviewers and adjudicator differed on how strictly to apply the field definitions.

**Sensitivity analyses (descriptive, not registered).** Counts are supported gold values. Both alternatives change
the yield level. The mean difference stays negative and the decision holds.

| Support judgments | Baseline / 131 | Candidate / 131 | Mean Δ yield [95% interval] |
|---|---:|---:|---|
| First review, PDFs available | 73 | 57 | −0.128 [−0.215, −0.021] |
| Packet-only, set all 83 flags false | 29 | 25 | −0.031 [−0.115, +0.056] |

## Pilot (two synthetic families, outside the gate)

Evidence precision counts correct links among predicted links. Recall counts gold claims with a correct placement.
The successful runs placed 59 of 60 links correctly and covered all 59 gold claims. A dash means the arm predicted
no links. The placements come from the generator.

| Version | Baseline F1 / supported | Candidate F1 / supported | Baseline evidence P / R | Candidate evidence P / R |
|---|---|---|---|---|
| v1 | 0.99 / 59 of 59 | 0 / 0 of 59 | 0.983 / 1.000 | — / 0 |
| v2 | 0.99 / 59 of 59 | 0 / 0 of 59 | 0.983 / 1.000 | — / 0 |
| v3 | 0.99 / 59 of 59 | 0.99 / 59 of 59 | 0.983 / 1.000 | 0.983 / 1.000 |

Origin and list-shape defects blocked v1. The v2 resolver returned values instead of IDs. Both fixes preceded
holdout collection. [Amendment 03](AMENDMENT-03.md) · [Amendment 04](AMENDMENT-04.md)

## Danish document (outside the gate)

Only v3 was re-reviewed packet-only. Its reviewers agreed on all seven rows, so no adjudicator ran. The v1 result
keeps its first review. Each contrast is candidate minus baseline on this one paper.

| Run and review | Baseline F1 / supported | Candidate F1 / supported | ΔF1 | Δ supported yield |
|---|---|---|---:|---:|
| v1, first review | 0.333 / 2 of 3 | 0 / 0 of 3 | −0.333 | −0.667 |
| v3, packet-only | 0.333 / 1 of 3 | 0.400 / 0 of 3 | +0.067 | −0.333 |

The first v3 review gave baseline 2/3 and candidate 0/3 (sensitivity, descriptive, not registered).

## Excerpt audit (descriptive, not registered)

The audit traced 1,083 unavailable gold excerpts to the printed page (1,066 PLOS and 17 Danish).

| Cause | Single-unit matcher miss | Quote spans units | Reading order | Changed punctuation | Image-only text | PDF glyph |
|---|---:|---:|---:|---:|---:|---:|
| Excerpts | 868 | 69 | 87 | 6 | 27 | 26 |

The audit found no gold errors. All 131 PLOS and three Danish gold values had a verbatim printed source and a
canonical witness. FREE's transcription sometimes loses spaces between words (`PLOS ONE` became `PLOSONE`),
changes reading order or inherits bad glyphs. Some labels are readable only in the page image.

The converter bug understated reference coverage and thus attainable location-based evidence recall. The corrected
matcher would place 1,482/1,680 PLOS excerpts (88.2%), up from 614/1,680 (36.5%). A missing reference can also
deny precision credit to a correct location. The holdout has no automatic evidence P/R score. Repairing reference
locations leaves value F1, packet-judged supported yield and the gate unchanged.

## Known harness defects, kept as collected (descriptive, not registered)

- **Whole-table citations.** Production dropped the selected cell ID when it lacked a bounding box. On
  `pone-0263823`, eight approved baseline site rows showed the whole 3,045-character `p8_s2` passage for a
  3,024-character cell, allowing the caption or other text to supply apparent support.
- **Duplicate rows.** The row hash includes `context`, so four site claim/citation pairs on `pone-0239861` each
  appeared twice when one arm repeated the displayed passage. Each reviewer voted consistently within each pair,
  but the duplicates count twice in agreement and could have received conflicting judgments.
- **Cohort seal.** A barred PLOS DOI marked eligible in both the ledger and draft would pass, and the Danish seal
  does not check draw order. The archived holdout contains no barred DOI and both Danish runs used the first
  eligible paper in the prescribed order.
- **OCR receipts.** All five hybrid `ocr-receipt.json` files match their separate preparation hashes.
  `verify_manifest` omits them, so a missing or replaced receipt could pass verification without establishing
  the OCR image, model revision or launch arguments.
- **Resolver fallback.** If the server refuses `response_format` with a recognized HTTP 400, the adapter retries
  without the schema, so a v3 resolver could emit literal values as in v2. The holdout recorded no such retry.
- **Timeout accounting.** After a cell times out, the scorer reads the absent artifact and reports zero calls and
  zero failed calls even when the collector captured a request. No holdout cell timed out.

## Limits

- Fresh sessions of the same model wrote the candidate reader and judged gold and support. Shared conventions
  may favour the candidate. Pretraining exposure to the papers is unknown.
- The packet-only review measures support in the offered evidence. The baseline cites a unit and the candidate
  an exact quote, which can reveal the arm. The flagged agreements show that field interpretation
  can materially change absolute yield.
- The result covers these PLOS archaeological isotope papers, the seven native and five hybrid generations
  tested, and the two extraction models. Production would route the seven native papers differently.
- The decision applies to `article-candidates-v3` with NuExtract3 as the fields model. A changed method needs
  a new registration and fresh families.
