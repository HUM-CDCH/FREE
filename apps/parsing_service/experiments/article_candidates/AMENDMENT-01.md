# U2 amendment 01 · 2026-11-30

**Status.** The product owner decided these changes before any pilot or holdout inference and before the custodian
drew any paper. [REGISTRATION.md](REGISTRATION.md) stays byte-identical (SHA-256
`8b69d2d9dd4e32435d5777b7d39161ea46adc333b0f016cddd0736e578a96fd0`). Where the two conflict, this file governs.

## 1. The custodian and the reviewers are model sessions

This overrides real-set step 1 ("a custodian independent of prompt/scorer development") and steps 4–5 ("domain
reviewers … without predictions, prompts, model-generated suggestions").

- **Custodian.** One fresh Codex session on `gpt-6.2-astra`, reasoning effort xhigh. It screens the frame, checks
  rights and overlap, and seals the selection ledger.
- **Gold reviewers (step 4).** Reviewers A and B are two further fresh sessions of the same model, run separately.
  A third fresh session adjudicates their disagreements. Sealing follows step 4.
- **Support reviewers (step 5).** The same arrangement after collection: two fresh sessions, then a fresh adjudicator.
- **Isolation.** Each reviewer or adjudicator session starts in a directory that holds only what it needs:
  - for step 4, the source PDF, `holdout-schema.json` and an annotation guide copied from real-set steps 3–4;
  - for step 5, the blinded packet.

  After each run, its log is checked for any read outside that directory: the repository, `experiments/`, another
  reviewer's output, either arm's prompts or predictions. A session that read outside it is discarded and redone in a
  new session. The ledger records every discard.
- **Known limits, recorded before inference.**
  - The same model wrote the candidate reader, the scorer, the schema descriptions and this protocol. Its labelling
    conventions may match the candidate arm's prompts, so any bias favours the candidate.
  - Two sessions of one model share errors. Their agreement is weaker evidence of gold quality than agreement between
    two people.
  - Model pretraining exposure to the papers remains unknown.
- **Mitigation, not a gate.** Before inference the owner may spot-check one or two sealed gold papers against their
  PDFs. Any correction is recorded as a dated amendment before inference.
- **Reporting.** The M9 report states "model-annotated gold" next to both bounds.

## 2. Prior task exposure of the annotating model

These twelve frame DOIs appear in the logs of the earlier `gpt-6.2-astra` sessions that built this experiment
(2026-11-29). Under real-set step 2 they count as prior task exposure. The custodian records them as excluded and
walks past them:

```text
10.1371/journal.pone.0209693
10.1371/journal.pone.0210187
10.1371/journal.pone.0211691
10.1371/journal.pone.0213173
10.1371/journal.pone.0214372
10.1371/journal.pone.0214955
10.1371/journal.pone.0215578
10.1371/journal.pone.0215973
10.1371/journal.pone.0250819
10.1371/journal.pone.0282660
10.1371/journal.pone.0326047
10.1371/journal.pone.0326414
```

## 3. One Danish-language complementary document

- **Eligibility.** Danish-language original research reporting isotope measurements on archaeological material. The
  main text must be in Danish; an English abstract is allowed. Native publisher PDF only, because both arms need a
  pinned native canonical generation. Rights checked as in real-set step 1: item-level CC BY or CC0, attribution,
  revision and third-party credits. Exclusions follow real-set step 2, including any identifier that appears in the
  logs of earlier sessions.
- **Draw.**
  - Before ordering, the custodian runs the searches below and saves every identifier returned as a frozen list,
    with each query and URL and the date:
    - [tidsskrift.dk](https://tidsskrift.dk/) for `isotop*` in archaeology journals;
    - [DOAJ](https://doaj.org/) for articles with language Danish and the term `isotop*`.
  - The identifier is the DOI, or the stable article URL when there is no DOI.
  - The list is ordered by ascending SHA-256 of the UTF-8 bytes of `20261130/da/` followed by the lowercase
    identifier, with ties broken by identifier.
  - The first eligible item is taken. The ledger records every item examined and the reason for each exclusion.
- **No substitute.** If no item qualifies, the custodian stops and reports it. A Danish-authored paper in English and a
  scanned PDF are not substitutes.
- **Labelling and collection** are the same as for a real deciding document: the same schema, both reviewers, the same
  two arms and pins. Values follow the paper's own wording, Danish included.
- **Scoring.** The document is reported on its own: per-document ΔF1, Δ supported-value yield and counts. It never
  enters the 12-family bootstrap or the M9 gate, since endpoints rule 4 says no subgroup can substitute. If the
  candidate loses on it, extending a new Article version beyond English needs its own registered cohort.
