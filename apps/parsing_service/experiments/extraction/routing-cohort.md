# QASPER routing evaluation

This suite measures Article selection, published citations, abstentions and cost on 30 real research papers. Each paper contributes one question from the official QASPER v0.3 test archive. During inference the runner reads only the separate question manifest and the pinned paper. The tracked cohort manifest contains public identifiers, split assignments, source hashes and reference hashes. Paper text, model output and judgments remain in study storage.

The comparative study reports per-paper outcomes, timing by stage, the OCR scan comparison and a selective thinking trial. [Experimental results and limitations](routing-evaluation.md)

## Cohort

The selection was frozen before observing model output. Each question needs at least two original annotators. A positive case requires all annotators to mark it answerable and to supply evidence paragraphs that occur once in the official paper. In the single-premise stratum, every annotator cites one paragraph. In the multiple-premise stratum, every annotator cites at least two distinct paragraphs. In the unanswerable stratum, every annotator marks the question unanswerable and supplies no evidence. The 3,500-word threshold divides each stratum into shorter and longer papers. Word count includes headings, abstract, body and captions and is a proxy for input cost.

Each of the six strata contributes five distinct papers, two for development and three for hold-out. Within a stratum, a fixed SHA-256 ranking of paper and question IDs chooses candidates. Strata with fewer candidates choose first. A paper can occur in only one stratum. The previously observed QASPER paper `1911.04474` was excluded. There are 12 development papers and 18 hold-out papers, 20 answerable questions and 10 unanswerable questions overall. The 68 human annotations supply 92 paragraph references, including 48 distinct paragraphs. The paper lengths range from 901 to 8,404 words.

Use the 12 development cases to set policy or prompts, freeze the protocol, then evaluate the 18 held-out papers once. Report strata, document IDs and missing runs. Changing the method after inspecting a held-out result makes that result exploratory. The upstream test archive asks that its papers be used for finalized models. Here the development and hold-out names describe a local split of that archive. The 12 local development papers used to tune policy cease to be independent test cases. Do not report this local cohort as the official QASPER test score. The cohort covers research papers, selects for annotator agreement on answerability and deliberately balances the strata. Its aggregate is specific to this mix.

## Reproduce the inputs

The input archive is `qasper-test-and-evaluator-v0.3.tgz` from the official release, SHA-256 `72a52a41193e2838b8074f80ac074b94f956b84886c36a61c58a7df4171bdd72`. Use a Python environment with PyMuPDF for the first command and the Parsing Service environment with native Docling assets already cached for the next two. From the Parsing Service directory run the following commands.

```sh
python -m experiments.extraction.routing_cohort /path/to/qasper-test-and-evaluator-v0.3.tgz STUDY
python -m experiments.extraction.routing_convert STUDY --workers 3
python -m experiments.extraction.routing_align STUDY
```

The first command writes `manifest.json`, `inference.json`, paper inputs and original reference ballots. It checks the archive and inference digests. The same paper text, section headings and available figure and table captions are rendered into a study PDF. The original paper's images and physical geometry are unavailable in this archive. Page indices in results refer to the study PDF. The measured cohort has 172 reflowed pages. The conversion uses the regular FREE native parser, local CPU workers and offline model assets. Each published result is read through the normal canonical loader. Rebuilding can mint new generation IDs. Compare routing arms on the same materialized generations, keeping the local `alignment-pins.json` with the outputs.

The aligner first tries a unique literal match with FREE's source normalization. It then considers a unique match without whitespace and a typographic-quote variant. For reordered or damaged text it retains only fragments of at least 24 normalized characters occurring exactly once in the official paper and once in the canonical text. Fragments must contain at least 12 alphanumeric characters. A fragmentary alignment requires at least 96 distinct covered characters and 25% of the reference. The local gold preserves the original reference identity, raw canonical intervals, matching method and fraction of normalized source characters located. A paragraph crossing blocks remains one premise group.

All 92 annotated references have some verified canonical support. Of the 48 distinct paragraphs, 33 align under normal matching and 4 after normalizing typographic quotes. Ten more have at least 90% character coverage using unique fragments. One paragraph has 47.05% coverage. In that case the measured intervals represent only the recovered part. The scorer refuses a missing or wholly unaligned reference, a stale generation, a mismatched question or a change to the pinned alignment. For a new parser, report reference loss before comparing arms.

## Run each reader

Start the local open-weight server and keep its weights, context, templates, cache policy and slot count fixed across arms. Supply the immutable weight revision and a file recording the server settings. The runner hashes the settings and extraction code. For a llama.cpp server set `BACKEND=llama-cpp`. A vLLM server with a working chat `/tokenize` uses `BACKEND=vllm`.

```sh
for ARM in baseline budgeted_sections; do
  python -m experiments.extraction.routing_run STUDY/inference.json STUDY/predictions/$ARM \
    --arm "$ARM" --backend "$BACKEND" --model "$MODEL" --model-revision "$WEIGHT_REVISION" \
    --base-url "$SERVING_ROOT" --serving-preset server-settings.json --chunks 1
done
```

A completed result is published atomically and can be resumed with matching settings and source. An unfinished case remains missing from its arm and the process reports failure. Use a fresh output directory for another model or code revision. The registered inputs bind the saved result to its arm, question and canonical generation.

`budgeted_sections` counts the complete block-selection request with its short reply budget when the source size permits. If it fits, one reader can inspect all eligible blocks. Otherwise BM25 ranks heading-bounded sections, and the reader checks the remaining passages for additional or contrary evidence before synthesis. A missing premise can trigger one targeted reread. The initial `bm25_sections` experiment always starts from the ranked frontier. In these two arms, `--chunks 2` permits two independent reading requests to be outstanding when the server supports them. The case study on the single-slot server used one worker in the budgeted arm. Production admissions retain their existing reader.

## Score one arm

Place ordinary `run.dispatch` outputs at `PREDICTIONS/<question_id>.json`. Use one predictions directory per arm. The schema must have an open-ended derived record field named `answer` whose description contains the registered question. Save end-to-end wall time in `benchmark.elapsed_seconds` or, for older measurements, a `<question_id>.timing.json` sidecar with `elapsed_seconds`. Measure from the start of loading the canonical paper through dispatch. Use identical hardware and accounting for paired timings. Missing artifacts stay in the completion denominator.

```sh
python -m experiments.extraction.routing_score STUDY PREDICTIONS --split dev > dev-score.json
python -m experiments.extraction.routing_score STUDY PREDICTIONS --split holdout > holdout-score.json
```

- **Selection recall** uses the actual version-2 collection audit before synthesis. A required paragraph counts as retrieved when at least one of its aligned blocks was selected. Abstaining after selection retains credit for observed retrieval. A method that supplies no suitable audit has unknown recall and contributes to the audit coverage denominator. The primary rate weights papers equally, averaging the separate human ballots within each paper. The pooled reference counts and strata are also available. Published block and interval recall show what reached the final answer.
- **Citation precision against annotations** reports the fraction of actually published excerpts touching an annotated source interval on at least one nonblank character, using the union of the independent reference sets. The companion character precision measures the fraction of nonblank cited characters in that union. Only exact source slices referenced in the derived link's context can earn overlap. Several annotated paragraphs can share a block, which makes block recall more permissive than interval recall. Valid alternative support can be absent from human references, and a matching excerpt can still be misinterpreted. These are overlap measures. Human judgments of semantic fidelity and completeness remain separate. A paper with no citations supplies zero precision trials.
- **Abstention** reports how often Article leaves the answer empty for the independently unanswerable questions and, separately, how often it leaves an answerable question empty. A missing artifact supplies neither outcome. The separate failure rate flags an unrecovered failed call or invalid collection report. Companion abstention rates exclude cases with these observed failures, so technical refusals can be identified. A published value alone does not establish semantic correctness.
- **Latency and tokens** report total, median, nearest-rank p95 and case coverage for elapsed wall time and actual provider input and output tokens. Ledger rows that explicitly refused to send an over-budget prompt do not count as inference. A submitted call with missing usage makes that token total unknown for the case. A measured zero is retained.

Full-text excerpts are unnecessary for sharing aggregate results. Keep blind semantic review packets and independent reviewer decisions separate from the model's retrieval trace.
