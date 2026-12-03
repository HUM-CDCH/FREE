# Quoted extraction on scanned Italian XFUND forms

The evaluation uses one printed field name and one human answer reference per form. The 30 selected validation forms have distinct images and positive annotations. Twelve are development cases and eighteen are holdout. The test measures abstention on printed answers. It provides no estimate of false positives on missing fields.

## Reproduce locally

From the Parsing Service environment, generate the frozen image, query, gold and OCR directories with the sibling `routing_scans` module. The inference runner opens only the question manifest and the independently produced OCR. The scoring command reads human text and boxes after generation. Point `--base-url` to a loopback llama.cpp instance and `--serving-preset` to its frozen settings. The measured instance used Qwen3.8 27.3B Q4_K_M, 8192 tokens, one slot, temperature zero, seed 42, prompt caching off and thinking disabled. The SHA-256 of the GGUF was `f5f1dd8920d417aac2718b0bda3403da274301efdd6760b4f0f4b864ff2ad57d`.

```sh
python -m experiments.extraction.routing_scans fetch STUDY
python -m experiments.extraction.routing_scans freeze STUDY
python -m experiments.extraction.routing_scans ocr STUDY --tesseract tesseract
python -m experiments.extraction.routing_scan_extract STUDY ARCHIVAL --base-url http://127.0.0.1:18604 --model free-qwen --serving-preset PRESET.json
python -m experiments.extraction.routing_scan_score STUDY ARCHIVAL/predictions ARCHIVAL/metrics.json
python -m experiments.extraction.routing_scan_extract STUDY QUOTED --quoted-string-baseline --base-url http://127.0.0.1:18604 --model free-qwen --serving-preset PRESET.json
python -m experiments.extraction.routing_scan_score STUDY QUOTED/predictions QUOTED/metrics.json
```

Independent Tesseract TSV supplies each OCR line in reading order, its text, and its own word and line rectangles. The adapter represents each line as an OCR `Passage` with segment precision and applies the ordinary Article `source_spans` dispatch. Page coordinates are the original raster pixels in this experiment. Each digest binds the materialized OCR snapshot, including the OCR run time. Recomputing OCR can yield the same text and boxes with a different snapshot digest. This experiment bypasses PDF ingestion, durable execution and product PDF marks.

Both arms use the field name from the registered question as a schema hint. The first run used a quoted `string`. Inspection of its recorded method showed that the archival selection path requires `verbatim-string`. We corrected the field type after viewing the baseline aggregate. All other registered inputs, prompts, metrics and cases stayed fixed. All reported dispatch times exclude model loading, synthetic warmup, OCR and scoring. Gold and private per-form artifacts belong in ignored storage.

## Measured results

| Metric | Quoted string | Archival verbatim string |
|---|---:|---:|
| Correct value, exact after Unicode NFKC, casefold and whitespace normalization | 12/30 | 4/30 |
| Exact in development / holdout | 4/12, 8/18 | 1/12, 3/18 |
| Wrong value / abstentions / failed cases | 13 / 5 / 0 | 19 / 7 / 0 |
| FREE primary line rectangle with IoU ≥ 0.5 against human answer box | 3/30 | 3/30 |
| Enclosing rectangle of OCR words touched by retained character spans, IoU ≥ 0.5 | 15/30 | 8/30 |
| Correct value and primary rectangle / correct value and span word rectangle | 2/30, 10/30 | 2/30, 4/30 |
| Total input / output tokens | 94,107 / 1,012 | 73,870 / 951 |
| Median input / output tokens per form | 2,921 / 17.5 | 2,126 / 16 |
| Calls / total dispatch time / median per form | 57 / 60.63 s / 1.71 s | 40 / 50.36 s / 1.25 s |

All 25 and 23 published values respectively had an OCR evidence link. Character spans were available for 23 in each arm. The diagnostic word rectangle encloses only OCR words intersected by those spans. The product reported segment precision for the linked line. A new execution of the reusable baseline runner reproduced all 30 original values and the hashes of all 57 model requests.

The normalized gold value occurs contiguously in 22/30 full OCR transcripts. At a known human answer box, a separate diagnostic recovers exact local OCR text on 18/30. The archival arm's ledger shows version 2 on 27/30 forms. Among its 19 incorrect values, eight contained the entire normalized reference plus extra characters. Four of those also included the full printed field label. This last analysis was exploratory and took place after scoring.
