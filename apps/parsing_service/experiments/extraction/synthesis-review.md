# Evaluating an Article synthesis

This offline evaluator reads one normal JSON artifact returned by `run.dispatch` and the canonical generation it names. Use it for open-ended record fields of type string with effective `evidencePolicy: derived`, including inherited policies in nested objects. Each annotated question identifies one result path. Make the subject, period, and scope explicit in that question. For arrays, align item identities independently before assigning numeric path positions. An array index alone cannot establish identity.

## Independent annotations

Before viewing predictions, have annotators identify every required premise in the canonical source. Save a JSON object with `generation`, `digest` and `claims`. Each claim has a complete `path` beginning with `["records", 0]`, a `question`, and `premises`. Each member of `premises` is a nonempty array of interchangeable canonical references. A reference can be a whole segment ID or an object with `segment`, `start`, and exclusive `end` in Unicode code points. Use ranges to distinguish separate reference paragraphs merged into the same canonical block. When a reference paragraph straddles blocks, put its slices in the same group if retrieving any part of the paragraph counts. Different groups represent premises that must all be established. For a question that annotators judge unanswerable, set `"answerable": false` and `"premises": []`. An answerable question requires at least one group.

Use original source labels or independently aligned reference paragraphs. Freeze the annotations and the source generation before the comparison. The metric applies to the annotated claims and readable canonical blocks. It does not measure source lost during parsing.

## Blind review

Run these commands from the Parsing Service directory. Keep source excerpts and judgments in study storage.

```sh
python -m experiments.extraction.synthesis_review packet RUN ARTIFACT.json ANNOTATIONS.json > packet.json
python -m experiments.extraction.synthesis_review score RUN ARTIFACT.json ANNOTATIONS.json > retrieval.json
python -m experiments.extraction.synthesis_review score RUN ARTIFACT.json ANNOTATIONS.json --judgments judgments.json > scored.json
```

Give reviewers only the packet and the rubric. It contains each populated answer, its question, and the exact slices of canonical text from the derived link’s `context`. Each excerpt carries its physical page, segment, start and exclusive end. The row ID binds the question, value, ranges and pinned source. It can be reused between arms only when those inputs agree. The packet omits model identity, gold passages and retrieval scores.

For each row, record independent boolean judgments keyed by row ID. Omit a row awaiting review or adjudication.

| Judgment | Mark true when |
| --- | --- |
| `faithful` | Every substantive assertion follows from the displayed premises, with the correct subject, time, quantities and qualifications. An added conclusion, reversal, or assertion based only on silence fails. |
| `complete` | The answer addresses each part of the question that the displayed premises establish and preserves material qualifications. A different wording can satisfy the rubric. |

## Reading the scores

- `selection_block_recall` counts required groups hit by canonical blocks selected before synthesis. A group can count even if the final answer is empty. This metric uses only fields with a complete version-2 `premise_collection` audit and verifies selected IDs against their source window. A failed or uncertain window contributes no selected blocks. The metric counts block hits even when reference paragraphs share a block.
- `selection_audit_coverage` reports audited answerable claims over all annotated answerable claims. A historical artifact without an audit has unknown selection recall (zero eligible premises). Fields with array indices also remain outside that denominator because collection precedes item compaction.
- `premise_block_recall` counts required premise groups hit by at least one cited block. A missing answer contributes zero hits and retains all its groups in the denominator. This scores the premises actually published on the answer. A citation in the right block may still quote the wrong sentence.
- `premise_region_recall` requires the cited text and one reference in a group to overlap on a non-whitespace character. A whole-block reference treats every nonblank part of the block as eligible. This measures location; the human rubric measures whether the excerpt supports the answer.
- `claims_with_all_premises` counts answerable questions that hit every required region. `abstention_on_unanswerable` counts independently unanswerable questions left empty.
- `judgment_coverage` reports the number of packet rows reviewed. `quality_given_all_premises` reports separate faithfulness and completeness rates among reviewed rows whose premise groups were all hit. Its own judgment coverage shows how many eligible answers remain unreviewed. A zero denominator yields a null rate.
- `answers` reports how many annotated questions received a value, including any independently unanswerable ones. Deterministic recall and the human judgments should be reported together, with their denominators. Across documents, sum numerator and denominator for a micro-average.

## One QASPER test case

Paper `1911.04474` in the QASPER v0.3 test archive includes the question “How do they incorporate direction and relative distance in attention?” (ID `aebd1f0d728d0de5f76238844da044a44109f76f`). Its four human annotations select 2, 1, 4 and 5 supporting paragraphs respectively, with nine distinct paragraphs across the annotations. Each appears once in the official full text. The study PDF reflowed the title, abstract, section headings, all full-text paragraphs and captions onto seven pages. Addresses therefore refer to that PDF. The native parser produced 89 canonical passages. Before inference, eight reference paragraphs aligned uniquely under normal source matching and one after removing whitespace. One paragraph crosses a block boundary. Keep each annotator's groups as a separate reference for this single question.

On the initial `source_spans` reader with Qwen3.8 27.3B Q4_K_M on llama.cpp, the measured root request reserved 7,903 input tokens plus a 4,096-token reply against an 8,192-token context. Article read three windows. All three calls completed, using 8,497 input and 58 output tokens in total. The reader reported `derived_unavailable` because a window failed to return an acceptable premise selection. The published answer was null. Both block and region recall were 0/2, 0/1, 0/4 and 0/5 on the four independent annotations. There were no eligible answers or human judgments for the synthesis-quality rates. This observation covers one question and one reflowed document. The historical artifact did not record block selection, so its initial selection recall is unknown.

A second run used the same question, canonical generation, GGUF, 8,192-token context and output reservation. Each reading window reported selected blocks, a lack of relevant blocks, or uncertainty. The first two windows selected eight and two blocks, while the third reported none. Article synthesized an answer and published seven verified intervals across three blocks.

| Reference annotation | Groups hit during block selection | Groups hit by published blocks | Groups hit by published intervals |
| --- | --- | --- | --- |
| 1 | 2/2 | 2/2 | 2/2 |
| 2 | 0/1 | 0/1 | 0/1 |
| 3 | 4/4 | 4/4 | 3/4 |
| 4 | 4/5 | 3/5 | 1/5 |

The revised run took 89.61 seconds for six calls, with 14,151 input and 492 output tokens. The initial run took 17.96 seconds. Both arms read the same 89 blocks in order. The changed request size shifted one block from the third window into the second. These observations describe the two complete protocols on one question. They cannot isolate the effect of the revised instructions from the changed boundary. Three reference sets still contained material outside the final citations. Only the first annotation had full interval coverage, and the blind review remains unscored.
