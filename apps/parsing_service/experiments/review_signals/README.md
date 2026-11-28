# Review-signal benchmark (phase 1)

Measures whether three doubt signals bring a researcher to more extraction
errors for the same review work than random order and Studio's current order.
The signals are token probability, cross-encoder entailment and embedding
distance within a Field. It uses the [synthetic PDF benchmark](../synthetic_pdf/README.md)'s
captured cells, changes no product code, and writes nothing to a database.
The [original protocol](PROTOCOL.md) defines the endpoints. The [v1 preregistration](CONFIRMATION.md) fixes the new families, challengers and primary comparisons.

| Module | Role |
| --- | --- |
| `snapshot.py` | The durable review snapshot production's `publish_final` would save, through a recording lease, and its scalar population |
| `labels.py` | One error label per original scalar from the benchmark's evaluator (content, record, Evidence); loose or colliding records are realigned by content when unambiguous, disputed assignments are flagged for adjudication, and gold omissions are counted separately |
| `lineage.py` | Token doubt (`token` mean NLL, `token_max` max NLL, `token_margin` top-two doubt) by lineage in an offline replay: each final scalar's capture, reply path and byte span; never by text similarity |
| `population.py` | Per cell: labels, error class (`ocr`, `record`, `content`, `evidence`), Studio's two hints, token doubts, NLI inputs (including cited segments, table column headers, record headings, and record/row identity), and separate value and first-premise embedding inputs |
| `models.py` | Entailment (3-class probabilities) and embeddings (value and first-premise text), run apart from the repository in a temporary container from the vLLM image, with extraction idle |
| `analyze.py` | Scores (`nli`, `nli_ratio`, `embedding`, `embedding_zscore`, `embedding_evidence`), multiset-quantile thresholds, Studio arms (`studio+...`, `studio+all`, `studio+all_distinct`), whole-value & scalar-level curves, attainable `oracle` ceilings, AUROC/AP, micro/macro summaries, `sentinel` scalar agreement, and the report |

Studio's order comes from Studio's own modules in
[`apps/studio/experiments/review-signals`](../../../studio/experiments/review-signals):
`walk.ts` drives `useReviewLearning` with a simulated researcher (plus `walkDistinct` for the intended Phase 1 distinct-reason / `no_signal` policy), and
`traces.harness.tsx` pins its session rules.

```sh
# 1. Inference with log-probabilities (provider "logprobs": true)
python -m experiments.synthetic_pdf generate experiments/review_signals/pilot.json DATASET
python -m experiments.synthetic_pdf run DATASET RESULTS
# 2. Populations and the models' inputs (replays every cell offline)
python -m experiments.review_signals prepare DATASET RESULTS WORK --nli-revision SHA --embedding-revision SHA
# 3. Open the blind sheet locally; the author downloads verdetti.json after completing the cases.
python -m experiments.review_signals review-sheet DATASET WORK review.html
# 4. On the model server, from WORK with models.py beside inputs.json:
#    docker run --rm --gpus all --entrypoint python3 -e HF_HOME=/hf -e HF_HUB_OFFLINE=1 \
#      -v HF_CACHE:/hf:ro -v WORK:/work -w /work VLLM_IMAGE models.py inputs.json scores.json
# 5. Report; TUNING lists the document IDs whose families tune thresholds
python -m experiments.review_signals report DATASET WORK TUNING --decisions verdetti.json --output REVIEWED
# 6. Optional sentinel parity check (scalar and whole-value agreement), on a run of
#    sentinel.json: the same documents with and without log-probabilities, twice each
python -m experiments.review_signals sentinel SENTINEL_RESULTS
```

Work is one unit per original scalar inspected. An action on a whole value
inspects every scalar of it not yet approved as a table cell, and its errors
count when the action ends. A table cell approved on its own costs one unit, or
nothing when its value was already inspected whole.
Recall at a budget is the share of errors found within that share of the whole
review's work. The report exposes whole-value Studio recall (`summary`, `macro_summary`,
with an exact `oracle` ceiling at each work budget and a density-ordered walk for its area) alongside unit-cost scalar-level ranking
metrics (`scalar_summary`, `scalar_macro_summary`, AUROC, and AP). Thresholds
maximize recall at 20% of work on the tuning documents using multiset quantiles,
with fewer flags breaking ties. Families (`template-seed`) are bootstrapped for the
held-out comparisons with Bonferroni simultaneous lower bounds.


Use `--provisional` for an explicitly exploratory report with pending labels. A completed report requires
all verdicts for the exact sheet. Old chosen-token captures can still report NLL and abstain on the new margin.
For confirmation, materialize the preregistration with `python -m experiments.review_signals register REGISTRATION`.
Use its `config.json` for capture and its `tuning.json` for reporting. Pass `--registered` to both `review-sheet`
and `report`; this adds the class checks and per-scope comparisons specified in CONFIRMATION.md.
