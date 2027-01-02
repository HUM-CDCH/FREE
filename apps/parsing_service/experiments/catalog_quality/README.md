# Catalog quality benchmark

From `apps/parsing_service` with its existing locked environment, run

```sh
uv run --no-sync python -m experiments.catalog_quality
uv run --no-sync python -m experiments.catalog_quality --suite reference --ocr
uv run --no-sync python -m pytest -q tests/test_catalog_quality.py
```

The default `scripted_replay` runs offline. It generates synthetic PDFs in memory and drives
`index_pdf` and `run_vision` with scripted replies. It exercises rendering, window planning,
response parsing, reconciliation, Evidence and completion. **The replies supply the readings
and references. These scores cannot estimate model accuracy.** There is no database,
durable publication, model download or private document input.

OCR is off by default in both modes. Add `--ocr` to use the service's local
RapidOCR PP-OCRv6 small reader on CPU. Run outside Desktop with service scan
marks enabled. If the reader is unavailable, an OCR call fails or a scanned
page has no indexed words, the requested run fails. A successful run with
`--ocr` reports `"ocr": "rapidocr"`.

## Local inference

An explicit HTTP port and served model select `loopback_model`. For example, with a locally
hosted multimodal OpenAI-compatible server already running, use

```sh
uv run --no-sync python -m experiments.catalog_quality --suite core --port 8080 --model local-vision
```

Live runs use the production window size (up to four pages) in every suite.
Add `--single-page` with `--port` and `--model` to test how the reader joins records
across calls. The report includes `max_pages_per_window` and `prompt_only`.
Replay keeps each fixture's scripted boundaries.

The only destination is `127.0.0.1:<port>/v1/chat/completions`. The client sends the reader's
messages, rendered images and JSON schema at temperature zero. Add `--prompt-only` for a
server that cannot accept `response_format`. It keeps the schema in the prompt. No redirects,
environment proxies, retries, authentication headers or server discovery are used. Choose a
local inference server that keeps requests on-device. There is no control over that server's
logging or forwarding. Record the server build, model revision and invocation separately.
The CLI emits aggregate JSON only and exits nonzero on transport or fixture failure.
Live scoring uses the worker's image echo and reply checkpoint checks. An invalid
reply earns no cells, even for correct rows in the same response. The run reports
the failed call and incomplete coverage. This benchmark does not exercise token
accounting, durable retries or provider discovery. The service tests cover those paths.

## Suites

The default `--suite all` reports each group separately so the dense table cannot mask
errors in smaller catalogs.

- `core` uses five two-page inventories with repeated headers. Replay reads one page per window.
  They cover cross-page fragments, duplicate titles, missing IDs, ID case variants,
  significant punctuation, nested lists with repeated counts, a record disagreement
  and a zero-record document with both shared metadata and a document disagreement.
- `fragments` spans three pages, read separately in replay. One row continues across a page break. A new
  unnumbered row on the next page must stay separate.
- `dense` holds 128 rows on one page. Replay supplies four chunks of 32 records using
  the reader's continuation protocol. Live inference decides how many rows to return.
- `numeric` uses the same four replay chunks on a separate page of 128 rows.
  The identifiers are strings of digits. Another numeric column repeats values
  from 1 through 12 and none of the headings match the schema names. Evaluate
  wrong boxes and abstentions separately from exact records.
- `partial` runs only during offline `all`. A simulated failure on the second page of the
  first inventory leaves missing cells in the denominator. Check `coverage_correct`
  separately from recall.
- `reference` uses both synthetic Catalog cases in the
  [durable replay corpus](../../tests/fixtures/durable-replay/README.md), a four-page
  native document and a three-page raster scan. The benchmark checks the PDF, schema
  and truth against the corpus pins. Each fits one initial four-page window. Offline
  replies supply complete gold records and page-only references. Without OCR,
  the raster scan can earn page credit only. Its 47 cells remain in the grounding
  denominator. With OCR the grounder can also earn credit for matching word boxes.
- `legacy_export` scores the two archived final JSON exports on the same reference
  truth and schemas. They contain values only. Compare record and value scores with
  **live reference** results. These historical models, readers and OCR settings differ
  from today's deployment. This comparison cannot isolate a reader change.

## Scoring

Gold records have unique keys within each document. Text keys use NFKC, case folding and
collapsed spaces, preserving punctuation even in an ID made up entirely of
symbols. Numeric keys compare as numbers and remain
distinct from text. Only rows with no ID may match by a nonblank text title.
Normalize the title with the same NFKC, case folding and space rules as a
text ID. The normalized title must be unique among unnumbered gold rows.
The title cell itself still uses the stricter value comparison below.
Ambiguous gold fails the run. Each gold record pairs
with one whole prediction at most. Among matching copies, choose the most matching
populated cells, then the fewest populated cells, then the first output. Extra copies
count as duplicates, even if they contain complementary readings.

Each F1 is twice the matching count divided by predicted plus expected counts, pooled
within the group. A zero denominator yields JSON null. Record F1 measures paired
identities. Exact record F1 requires all populated scalar cells to match with no extras.
Cell scores include document fields once. Nulls and empty containers contribute no
positive cells. Values retain JSON type and case, with NFC and whitespace normalization.
Sample IDs pair nested observations in occurrence order. Repeated samples
have separate annotations. Scalar lists pair by typed value and occurrence,
preserving multiplicity. Evidence follows the original indices after pairing.

Missing cells are unmatched expected cells. Each extra predicted cell counts once,
first as part of a duplicate record or surplus list member, then as misassigned if
its value belongs to that field on another record or sample, otherwise as spurious.
Misassignment is a diagnostic based on values, so coincidentally shared values can
be ambiguous. `misassigned_with_box` counts these cells when they also carry a
rectangle. This flags a potentially misleading highlight even though the incorrect
value already receives zero credit.

Page credit requires a matching cell with links only to its annotated pages. Grounded
credit additionally requires every link to carry text and boxes. When all pages
match, a wrong box takes precedence over a page-only link regardless of link
order. Each box must have
its center inside the annotated cell of the paired record and intersection over union
of at least 0.35 with that cell. The tolerance accounts for glyph ink inside a font's
line height. The generator and corpus annotations supply rectangles independently of
the reader. Value, page and grounded F1 share the same denominators.

Disagreement F1 checks the owner, schema field, explicit null, absence of ordinary
links and exact typed alternatives with their pages. Coverage counts documents whose
processing flag and sets of read and incomplete pages match the scenario. Neither
processing completion nor an empty answer establishes semantic correctness.
