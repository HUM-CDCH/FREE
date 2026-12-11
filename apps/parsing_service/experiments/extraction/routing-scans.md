# Italian scanned forms

This study evaluates 30 physically scanned, one-page Italian forms from XFUND v1.0. Xu et al. collected form templates, removed their original contents and had annotators fill them once with fictitious data, by hand or by typing. The completed forms were scanned. Microsoft Read provided the upstream OCR tokens and bounding boxes. Human annotators grouped tokens into entities, assigned roles and linked keys to values. The reference transcription can inherit upstream OCR errors. The degree of image degradation varies. [Dataset construction, sections 2.1–2.4](https://aclanthology.org/2022.findings-acl.253/)

XFUND is released under CC BY-NC-SA 4.0. Keep scans, labels and extracted text in local study storage. The tracked manifest contains public identifiers and hashes. The independent Italian Tesseract model comes from `tessdata_fast` tag `4.1.0`, licensed under Apache-2.0. [XFUND license and authors](https://github.com/doc-analysis/XFUND#license) · [XFUND release](https://github.com/doc-analysis/XFUND/releases/tag/v1.0) · [Tesseract model license](https://github.com/tesseract-ocr/tessdata_fast/blob/main/LICENSE)

## Reproduce the study

Run the following commands from `apps/parsing_service` with Tesseract installed and `STUDY` set to a local study directory. The Python modules use the standard library. The download checks SHA-256 for the official `it.val.zip`, `it.val.json` and Italian language model before publishing them. The OCR step also verifies the model and registered input manifest.

```sh
python -m experiments.extraction.routing_scans fetch STUDY
python -m experiments.extraction.routing_scans freeze STUDY
python -m experiments.extraction.routing_scans ocr STUDY --tesseract tesseract --workers 4
python -m experiments.extraction.routing_scan_retrieval STUDY > STUDY/ocr-retrieval.json
```

All 50 forms in the Italian `val` release had an eligible pair. Before OCR, a fixed SHA-256 ordering picked 30 distinct document IDs and one eligible pair per document. The first 12 form the local development split and the remaining 18 the local hold-out. A field must have a unique normalized key label within its form, a single explicitly linked answer entity, and nonempty value text and word annotations. This is a positive-only extraction cohort. It cannot measure correct abstentions on unanswerable fields. It also excludes ambiguous repeated labels and keys with multiple linked answers.

`inference.json` contains an opaque case ID, document ID, split, OCR file path and the printed label embedded in an Italian lookup question. An extractor reads that manifest and the indicated Tesseract JSON. It never needs the paired entity IDs, the target value or gold coordinates. The original annotations live separately under `gold/`. A page's `images/<doc_id>.jpg` is the input raster. Tesseract 5.4.0 reads the whole raster using Italian fast LSTM weights, automatic page segmentation (PSM 3) and one CPU thread per process.

Each OCR JSON contains image width and height in original pixels and an ordered `lines` array. The ID `L0001` denotes the first nonempty Tesseract text line. Line membership comes from the TSV page, block, paragraph and line numbers. Each line contains its ordered `words` with text and half-open pixel boxes `[left, top, right, bottom]`. The line's text joins its words with a space, and the line box encloses its word boxes. Separate `gold/<question_id>.json` files carry the official answer text, word boxes, entity rectangles and entity IDs. The evaluator checks the image and label pins and reconstructs every OCR line from its original TSV.

## Independent OCR and retrieval results

The retrieval baseline receives only the printed key and the observed OCR page. It finds a matching OCR word span using case-folded lexical similarity and a fixed 0.60 threshold. It ranks the remainder of that OCR line first, then aligned lines to the right, then nearby lines below. Only five groups may be returned. During scoring, a group hits the official value rectangle if it contains an OCR word whose center is inside it. A match on a different word of the same line cannot earn that credit. For exact values the scorer uses NFKC, case folding and collapsed whitespace, retaining punctuation.

| Measure | Development, 12 forms | Hold-out, 18 forms | All 30 |
| --- | ---: | ---: | ---: |
| Answer rectangle contains an OCR word | 11 | 16 | 27 |
| Complete value read exactly inside reference rectangle | 7 | 11 | 18 |
| First retrieved group hits the answer rectangle | 4 | 11 | 15 |
| Any of the five retrieved groups hits the answer rectangle | 8 | 15 | 23 |
| Complete first-group text matches the value | 0 | 2 | 2 |

The reference key rectangle contained OCR on 29 forms. The normalized complete value matched within 18 answer rectangles. At individual word resolution, 26 of the 41 reference answer words matched the OCR in their word rectangles. The 30 independent runs produced 1,414 lines and 11,387 words. The positive retrieval results quantify separate stages of failure, including three answer boxes with no recognized word. They do not measure reasoning quality, infer uncited relations, or establish that a box hit supplied the full answer.

A second empty study directory was populated from new downloads, used to run all 30 scans again and scored independently. Both runs had identical input manifests, identical TSV bytes on all 30 documents and identical per-case outcomes. Timing is excluded from that equality check.
