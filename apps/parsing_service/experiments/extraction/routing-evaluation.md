# What changed when Article routed its evidence reads

We tested whether a structured extractor could spend less time locating evidence without losing the premises needed for a published answer. On the paper that exposed the slowdown, measuring the selector prompt before splitting it saved 13.13 seconds. On 18 different held-out papers the same reader missed five more annotated premise groups in its published citations. A separate experiment with Qwen thinking found both a better citation and a new false answer. These results support keeping the routing modes opt-in and retaining the standard verifier for publication.

## The baseline and the comparison

The original QASPER case asks how paper `1911.04474` encodes direction and relative distance in attention. Its four annotators supplied different support sets containing 2, 1, 4 and 5 paragraphs. The often-quoted **17.96 s** run stopped after collection and published an empty field. The **89.61 s** run completed synthesis and verification and published seven excerpts. To measure a serving improvement, we reran the answering reader and compared complete dispatches on the same canonical generation.

The focal input was 89 blocks on seven pages of reflowed text. All routing comparisons used the same Qwen3.8 27B Q4_K_M weights, a local RTX 4090, temperature zero, seed 42, prompt caching off and an 8,192-token slot. The default for all four stages was thinking off. A dispatch time includes budgeting, selection, synthesis, independent verification and any final agreement call. OCR, preprocessing, model load and synthetic warmup are outside these timings. Backend and concurrency are stated separately for each comparison. [Original case and annotations](synthesis-review.md)

## Three readers on the focal paper

| Vulkan, warm median of two runs per arm | Baseline | BM25 sections first | Whole selector if it fits |
|---|---:|---:|---:|
| Total seconds | 78.01 | 87.23 | 64.88 |
| Collection seconds | 26.48 | 27.93 | 14.16 |
| Collection calls / total calls | 3 / 6 | 3 / 6 | 1 / 4 |
| Input / output tokens per dispatch (medians) | 14,230 / 468 | 13,441.5 / 496.5 | 12,174 / 411 |

The first experiment ranked sections lexically and read the rest for qualifications and counterevidence. Ranking took about 1.25 ms. All 89 blocks still needed coverage, so rearranging them left three selector calls and made the whole run slower. We kept that result when choosing the next experiment.

The second experiment asked whether the *selector*, whose reply contains short source IDs, fit in one request. It needed 7,867 budgeted input tokens (including the counter's 16-token margin) and 192 reserved reply tokens. This removed two requests. Independent verification still took 27.94 s against 26.91 s for the baseline. Both readers' published excerpts covered 2/2, 0/1, 3/4 and 1/5 premises for the respective annotators. A separate single CUDA pair took 15.76 and 13.31 s. The within-backend comparisons isolate the reader change more closely than comparing the two backends' absolute times.

When the whole selector would exceed budget, the experimental reader uses ranked windows with bounded concurrency, then inspects the complement. It can revisit after a valid empty result. Every submitted read still goes through token admission, including a large indivisible block. The experiment records which blocks were actually selected. A ranking or a dispatched window alone cannot establish that the selector found a premise. [Reader and scoring protocol](routing-cohort.md)

## Did the improvement transfer to other papers?

We froze 30 distinct QASPER papers before inspecting their predictions and excluded the focal paper. Each of six combinations of length and answerability/premise count contributed two development and three held-out papers. There were 68 human annotations and 92 premise references. Both arms processed all 30 cases on the same single-slot CUDA server, in the same document order. The runner saw only the question, schema and paper. Scoring joined outcomes to the separate human annotations afterward. The corpus contains reflowed pages. One of the 48 distinct reference paragraphs retained only 47.05% of its text after alignment.

| On the 18 held-out papers | Baseline | Budgeted sections |
|---|---:|---:|
| Macro selection recall across answerable questions | 95.14% | 95.14% |
| Premise groups hit by selected blocks | 54/57 | 53/57 |
| Premise groups hit by published excerpts | 49/57 | 44/57 |
| Published excerpts overlapping an annotated interval | 25/37 | 22/28 |
| Correct abstentions on unanswerable questions | 5/6 | 5/6 |
| Abstentions on answerable questions | 2/12 | 3/12 |
| Runs with an observed technical failure | 1/18 | 0/18 |
| Median / p95 seconds per paper | 6.15 / 20.20 | 6.91 / 16.91 |
| Median input / output tokens per paper | 7,085.5 / 155.5 | 7,583 / 188 |

The candidate was faster on 10/18 papers. The mean paired difference was −0.34 s, with a document-bootstrap 95% interval of −1.16 to +0.44 s (10,000 draws, seed 20260927). The two arms ran in sequence, so timing can include an order effect. On development papers, citation coverage rose from 3/35 to 24/35 premise groups and false abstentions fell from 7/8 to 2/8. Pooling development and holdout would obscure their opposite movements. An overlapping citation can still be interpreted incorrectly, and annotators can omit valid alternative passages. These rates measure location and answer publication. Human semantic fidelity and completeness remain unscored. [Per-paper counts, timing and tokens for both arms](routing-case-results.csv) · [Frozen cohort](routing-cohort-manifest.json)

## Where routing and concurrency did help

A layout-only probe used 32 original PLOS/JOSS PDFs. Of 1,140 bibliographic references, 946 had a unique surname/year query and an independently locatable title or DOI. A hit required at least 70% of the witness word centers inside the measured source boxes. The first two ranked windows hit 921/946 witnesses. The first two windows in reading order hit 0/946 and exhaustive coverage hit 946/946. Bibliographies tend to appear late. This measures early access to known targets. It gives no estimate of semantic accuracy or permission to skip later sections for counterevidence. Reusing the index per document reduced median ranking time for the same 946 queries from 2.20 to 0.075 s with identical results. This timing excludes PDF loading and geometric scoring.

For the separate parallelism trial we chose the longest development paper by word count (8,404). A CUDA server with two 8,192-token slots ran one/two/two/one workers. Peak simultaneous requests rose from one to two. Median dispatch time fell from 21.67 to 20.98 s and citations covered 2/5 groups with both settings. The scheduler issued six requests with one worker and seven with two because the single worker can combine sections. Replaying the *same two requests* serially and concurrently reduced the median from 2.02 to 1.53 s. They shared the first 253 tokens of 499 and 860 input tokens. Both arms reported zero cached tokens. This trial isolates concurrency on llama.cpp. Prefix-cache gains on vLLM or SGLang were outside the experiment.

## What failed on physical scans

We evaluated one annotated, present field in each of 30 Italian XFUND forms. Tesseract produced independent line text and boxes. Article received the printed field label and OCR lines. The scorer opened the annotated value and box after generation. The original annotation text uses the upstream recognizer's spelling. Two preparations reproduced all 30 Tesseract TSVs byte for byte. The experiment used image pixels and Article's ordinary extraction dispatch over OCR lines. Production PDF marks and viewer placement need a separate evaluation.

| Same forms and model | Quoted string | Archival verbatim string |
|---|---:|---:|
| Exact values, development / holdout | 4/12 and 8/18 | 1/12 and 3/18 |
| Exact / wrong / abstained | 12 / 13 / 5 | 4 / 19 / 7 |
| Primary evidence box with IoU ≥ 0.5 | 3/30 | 3/30 |
| Word box reconstructed from character spans with IoU ≥ 0.5 | 15/30 | 8/30 |
| Median dispatch seconds | 1.71 | 1.25 |

We originally ran a `string` field with `evidencePolicy=quoted`. Inspecting its recorded method showed that archival selection requires `verbatim-string`. We corrected the field type after seeing the baseline aggregate and repeated all 30 cases. The original run remains a separately identified comparison. All 25 and 23 published values respectively had an OCR evidence link, including the wrong ones. On 8/19 archival errors, the selected span included the full correct text plus extra characters. Four included the printed field label. This was an exploratory diagnosis after scoring.

The full answer existed contiguously in 22/30 OCR transcripts. At the annotated box, the OCR recovered it exactly in 18/30. A cheap lexical lookup found the answer region among its first five candidates in 23/30. These measurements distinguish OCR loss, finding the right area and selecting the exact value boundary. Because every field in this cohort was present, it measures false abstentions only. [Scan preparation and licensing](routing-scans.md) · [Extraction protocol and metrics](routing-scan-extraction.md)

## A separate test of Qwen reasoning effort

A role named `reasoning` in FREE can use the same served weights as the `fields` role. In 48 recorded focal request/response pairs the template flag was explicitly off. We tested the actual GGUF template and an identical short extraction under off, low and the template default. Explicit `enable_thinking=false` closed the thinking channel even with top-level `reasoning_effort=low`. Setting the flag to true and the effort to low activated the brief reasoning instruction. The microprobe returned the same value in 8 output tokens with off, 31 with low and 51 with medium. The model default and explicit xhigh reached the 96-token cap before a JSON response.

We then held the four real CUDA request bodies fixed, including messages, grammar and reply caps. We changed only thinking controls and alternated arm order across stages on a warm server. Each off replay reproduced the saved answer content. Timings below are single observations per condition. Output tokens include reasoning.

| Stage | Reply cap | Tokens off → low | Seconds off → low | Result with low |
|---|---:|---:|---:|---|
| Premise selection | 192 | 52 → 192 | 3.91 → 6.76 | Reached cap before JSON |
| Synthesis | 2,048 | 145 → 617 | 3.61 → 13.25 | Valid JSON, same four cited blocks |
| Independent verification | 785 | 207 → 707 | 5.00 → 15.26 | Eight cited intervals in the same two blocks |
| Final agreement | 128 | 10 → 128 | 0.63 → 3.03 | Reached cap before JSON |

Exploratory repeats raised the selector cap to 300 and the agreement cap to 384. Both still ended before JSON. Changing only the verifier in a **complete dispatch** left the published focal answer identical. Interval coverage rose from 6/12 to 7/12 across the four annotators, bringing the third annotator from 3/4 to 4/4. The verifier located an additional sentence about the sinusoidal encoding inside an already selected block.

On development paper `1710.11027`, both annotators judged the question about evaluation *exclusively* on English datasets unanswerable. We chose it because it was the only negative development case that entered independent verification. Both verifier settings cited exactly the same three intervals. With thinking off the verifier found insufficient support and FREE abstained. With low it inferred exclusivity from the dataset described and the lack of reported alternatives. The ordinary agreement check accepted the claim and FREE published an incorrect affirmative answer. End-to-end dispatch time rose from 10.08 to 21.27 s. This example separates a failure of inference from a failure to locate the source.

We retain thinking off for the publication path. A low-effort second opinion for human review is a candidate for another evaluation. Promoting it would require measuring recovery of missing premises alongside new unsupported publications on independently labeled answerable and unanswerable documents. The experiment covers two questions on one quantized model.

## Reproducing and interpreting the measurements

- Follow the registered cohort commands to construct and align the sources, run each arm into a fresh predictions directory and score each split. The CSV has one row per paper and arm. Its premise columns sum independent annotators' groups. Macro recall averages annotators within each answerable paper, then weights papers equally. A zero denominator on a negative case contributes no premise trial. The published-overlap denominator counts excerpts. The failure column is separate from the answer/abstention outcome. [QASPER commands and metric definitions](routing-cohort.md)
- For scans, freeze the XFUND inputs and run the OCR, quoted and archival commands on the same prepared lines. Copying any portion of an answer from the reference into a model input would invalidate this comparison. Images, OCR text, gold text, model transcripts and individual form data remain in local study storage. [XFUND reproduction commands](routing-scan-extraction.md)
- To repeat the thinking comparison, capture the four HTTP bodies of a local focal run with the budgeted reader. Replay each unchanged with `chat_template_kwargs.enable_thinking=false`, then with it true and top-level `reasoning_effort="low"`, alternating order by stage as above (off first for selection and verification). Record wall time, completion tokens, finish reason, parseable JSON and source intervals. Then rerun the full dispatch changing the verifier alone so downstream agreement and publication are exercised. The measured CUDA build was `1-52f6e0247`, GGUF SHA-256 `f5f1dd8920d417aac2718b0bda3403da274301efdd6760b4f0f4b864ff2ad57d`, chat template SHA-256 `c3cf9e34abf4f9e36c2d72165aa9c132d3e2a725b6c2586aaa3a8af9d7a81041`. Raw prompts, generated reasoning and machine-specific server settings are excluded from the public results.
