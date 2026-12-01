# U2 seals · 2026-11-30

Hashes of the sealed study materials, recorded before any pilot or holdout inference. The materials themselves stay
in git-ignored study storage (`artifacts/u2/holdout/`), outside tracked files and outside model inputs.

| What | File | SHA-256 |
|---|---|---|
| PLOS draw: 12 families, ledger and PDFs (AMENDMENT-01) | `SEAL.txt` | `30e2fc3c05a9052b12bb5fecb8e920c1ebff716f38b78584b39d49cf26a22f90` |
| Danish draw under AMENDMENT-02: ledger and PDF | `SEAL-02.txt` | `6998f2b85760ddc219551f6eb00750ac0fbe16c918ca6056e479f8cfcc333473` |
| Gold for all 13 documents: final labels, both reviewers, adjudication, session logs | `gold/GOLD-SEAL.txt` | `f3b9e9c23b528e9d77dc54e3bcb5ebda241907b50527130c3c7b93395c2f739d` |

- **Gold.** Reviewers agreed on 48 of 60 PLOS paper-field values and on 5 of 5 Danish ones.
- **Adjudication.** The adjudicator settled every disagreement from the PDF. A fresh second-level session settled the
  one item the adjudicator left open: a site used only as a published baseline, excluded.
- **Isolation.** No session read outside its directory or used the network; this was checked in each log.
- **Danish document.** It is an excavation report with radiocarbon measurements. It has three populated gold claims,
  is reported on its own and stays outside the M9 gate.
