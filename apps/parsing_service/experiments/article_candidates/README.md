# Article candidate comparison · issue 428

The [frozen registration](REGISTRATION.md) defines the draw, two model roles, methods, scoring and M9 gate. Its dated amendments ([01](AMENDMENT-01.md), [02](AMENDMENT-02.md), [03](AMENDMENT-03.md), [04](AMENDMENT-04.md), [05](AMENDMENT-05.md), [06](AMENDMENT-06.md)) govern where they differ. The registered packet-only result and the first review's sensitivity analysis are in [RESULT.md](RESULT.md). This directory runs independently of Studio and the worker. The baseline dispatches the production Article method. The experimental reader asks for typed values, exact quotes and labelled passage/cell origins at the first read. Its resolver sees all validated alternatives for a field and selects observed IDs. It records rejected quotes, unresolved conflicts and failed calls. Context admission can differ because the two requests have different lengths.

## How to run the comparison

From the repository root, install the existing locked benchmark group. The dry run needs no endpoint, manuscript or human labels. It feeds hand-authored replies through the two readers, blind review packet and paired analysis.

```sh
cd apps/parsing_service
uv sync --frozen --group benchmark
uv run --no-sync python -m experiments.article_candidates.compare dry-run
uv run --no-sync python -m pytest -q tests/test_article_candidates_*.py
```

The commands below are for a **subsequent** evaluation reservation. Use fresh output directories on the isolated evaluation stack, with benchmark inputs, reference labels and raw replies in access-controlled study storage. Here `U2` is the study directory. All paths inside a draft are relative to its parent unless absolute. The manifest and its draft must be siblings. Only `compare collect` sends extraction requests.

### Synthetic pilot

After the custodian checks family exposure, generate, validate and natively transcribe the two registered Article PDFs. `truth.json` supplies independently generated record identities, values and physical locations. Do not run the synthetic suite's own extraction matrix.

```sh
export U2="$PWD/../../artifacts/u2"
mkdir -p "$U2/pilot" "$U2/holdout"
uv run --no-sync python -m experiments.synthetic_pdf generate \
    experiments/article_candidates/pilot-config.json "$U2/pilot/dataset"
uv run --no-sync python -m experiments.synthetic_pdf validate "$U2/pilot/dataset"
uv run --no-sync python -m experiments.synthetic_pdf parse "$U2/pilot/dataset"
cat > "$U2/pilot/draft.json" <<'JSON'
{
  "population": "pilot",
  "deployment_receipt": "../deployment.json",
  "documents": [
    {"id":"u2-pilot-1","family":"article-4282901","run":"dataset/documents/u2-pilot-1/parse","gold":"dataset/documents/u2-pilot-1/truth.json"},
    {"id":"u2-pilot-2","family":"article-4282902","run":"dataset/documents/u2-pilot-2/parse","gold":"dataset/documents/u2-pilot-2/truth.json"}
  ]
}
JSON
```

The operator prepares `$U2/deployment.json` from the actual evaluation servers. Its top-level keys are `fields` and `reasoning`. For each include `model`, `model_revision`, `tokenizer_revision` from the registration, the actual `image_digest` (`sha256:` plus 64 hex digits), `chat_template_sha256` (64 hex digits) and integer `server_seed` 0. Archive the effective launch configuration, tokenizer files and parsing environment with the receipt. Revision strings alone attest neither the contents of a running image nor its tokenizer. Export the full chat-completions URLs for those two verified services as `KEI_NUEXTRACT_URL` and `KEI_EXTRACT_URL` in the evaluation shell. The collector checks the served token ceilings and uses the specified model IDs with the production adapters.

```sh
u2_compare() { uv run --no-sync python -m experiments.article_candidates.compare "$@"; }
u2_compare seal "$U2/pilot/draft.json" "$U2/pilot/manifest.json"
u2_compare collect "$U2/pilot/manifest.json" "$U2/pilot/cells"
u2_compare score "$U2/pilot/manifest.json" "$U2/pilot/cells" > "$U2/pilot/scores.json"
```

### Real holdout and blinded support

The custodian can reproduce the screening order from the frozen DOI frame without fetching any papers.

```sh
uv run --no-sync python - <<'PY'
from hashlib import sha256
from pathlib import Path
dois = Path("experiments/article_candidates/plos-frame.txt").read_text().splitlines()
print(*sorted(dois, key=lambda d: (sha256(("20261129/" + d).encode()).digest(), d)), sep="\n")
PY
```

Screen in order under the registration. Document the PDF rights and provenance, related-family and exposure checks, and the eligibility decision for every screened DOI. Give both arms the same full-PDF generation. AMENDMENT-05 fixes the route for these papers. Force native for seven. For `pone-0218326`, `pone-0236961`, `pone-0248803`, `pone-0254360` and `pone-0263823`, use production's `ocr.resolve` and convert all crops it selects. Stop if it does not select hybrid for one of those five, or if the prescribed conversion fails. Retain the failure and keep the selected paper and its gold denominator.

For each eligible study, save the licence-cleared publisher PDF at `$U2/holdout/<id>/input.pdf` in the fresh study directory. Before hybrid conversion, verify the running OCR deployment and save its serving receipt, including `models_key`, `served_model_id`, `image_digest`, `model_revision` and `launch_args`. Set `U2_OCR_RECEIPT` to that file and `U2_OCR_URL` to the verified server's chat-completions URL. Each hybrid run below writes `$U2/holdout/<id>/ocr-receipt.json` beside the paper. Retain these receipts alongside the extraction deployment record.

```sh
PYTHONPATH=. uv run --no-sync python - "$U2/holdout" <<'PY'
import json
import os
import sys
from pathlib import Path
from experiments.article_candidates.compare import HYBRID
from kei_exp.kie.runner import convert
from kei_exp.kie.stages.ocr import resolve
from kei_exp.transcription.types import Execution, RunParams

pdfs = sorted(Path(sys.argv[1]).glob("pone-*/input.pdf"))
if len(pdfs) != 12 or not HYBRID <= {pdf.parent.name for pdf in pdfs}:
    raise ValueError("prepare the 12 selected publisher PDFs first")
receipt = Path(os.environ["U2_OCR_RECEIPT"]).read_bytes()
pins = json.loads(receipt)
for pdf in pdfs:
    result = pdf.parent / "result"
    result.mkdir(exist_ok=False)
    if pdf.parent.name in HYBRID:
        execution = resolve(RunParams(pdf=pdf, model=pins["models_key"], url=os.environ["U2_OCR_URL"],
                                      result_dir=result, page_source="pdf"))
        if execution.transcriber != "hybrid" or execution.repo != pins["served_model_id"]:
            raise ValueError(f"expected the pinned hybrid route for {pdf.parent.name}")
        with (pdf.parent / "ocr-receipt.json").open("xb") as target:
            target.write(receipt)
    else:
        execution = Execution(pdf=pdf, transcriber="native", model=None, repo=None, url=None,
                              cut="none", layout_model=None, crop_dpi=None, max_image_size=None,
                              max_output_tokens=None, stream=False, pages=None, debug_dir=None,
                              result_dir=result, page_source="pdf", ingest_dir=None)
    convert(execution)
PY
```

Use IDs of the form `pone-0123456` derived from the DOI suffix, including leading zeros. Once the independent gold reviewers agree, put one exhaustive gold file per selected study beside its pinned run. For example, the following illustrates the reference format with invented text. A support path begins at the one document root. Multiple admissible citations can share a path. For a printed fact lost in the canonical source use `{"path":["publication_year"],"page":1,"quote":"Published 2022","unavailable":true}`.

```json
{
  "exhaustive": true,
  "fields": ["title","publication_year","sample_sites","sample_materials","individuals_sampled"],
  "array_identities": {},
  "records": [{"title":"Example study","publication_year":2022,"sample_sites":["Example Hill"],"sample_materials":[],"individuals_sampled":null}],
  "support": [
    {"path":["title"],"segment":"p1_s0","quote":"Example study"},
    {"path":["publication_year"],"segment":"p1_s1","quote":"Published 2022"},
    {"path":["sample_sites",0],"segment":"p2_s3","cell_id":"r1_c0","quote":"Example Hill"}
  ]
}
```

Under `$U2/holdout`, prepare the following files.

- `ledger.json` contains a `decisions` array in draw order ending at the twelfth eligible family. Each entry has `id`, boolean `eligible` and a concrete `reason`. For each included paper supply the matching `family`, `pdf_sha256`, and `license_url`. Retain title, authors, DOI, source URL, actual version and licence notice, third-party credit checks, and any changes in this ledger. Retain both reviewers' original forms and their reconciliation receipt in the study archive.
- `draft.json` uses `"population":"holdout"`, `"deployment_receipt":"../deployment.json"`, `"selection_ledger":"ledger.json"`, and the same four document keys as the pilot. Each `run` directory contains `input.pdf` and the accepted canonical `result/result.json` plus its page files. Each `gold` path points to that study's approved reference file. Archive the signed selection and registration before collection.

```sh
u2_compare seal "$U2/holdout/draft.json" "$U2/holdout/manifest.json"
u2_compare collect "$U2/holdout/manifest.json" "$U2/holdout/cells"
u2_compare review "$U2/holdout/manifest.json" "$U2/holdout/cells" "$U2/holdout/packet.json"
```

For support review, give two fresh, independent reviewers **only** the opaque-ID packet, the field definitions from `holdout-schema.json` and [`PACKET-GUIDE.md`](PACKET-GUIDE.md). Each judges every row using its quote, passage and offered context. A supported value must belong to the specified field, identity and the paper's own study. Keep PDFs, other sources, gold, arm labels and cell files out of the review.

Keep agreed answers. If votes differ, give a fresh adjudicator the same materials, the two vote files and [`PACKET-ADJUDICATE.md`](PACKET-ADJUDICATE.md) to settle those rows. Check each session's log for reads outside its review directory as AMENDMENT-01 requires. Archive votes, pre-adjudication agreement, decisions and any flags under `support-review-packet/`. An agreed row flagged by the adjudicator keeps its original answer. Save the final `judgments.json` there as a map of **every** packet row ID to `true` or `false`.

```sh
u2_compare score "$U2/holdout/manifest.json" "$U2/holdout/cells" \
    "$U2/holdout/support-review-packet/judgments.json" > "$U2/holdout/support-review-packet/scores.json"
```

Inspect `paired_intervals`, `per_arm`, per-document failures/costs, and `m9_gate`. A completed cell that failed remains in its pair. An interrupted/incomplete collection cannot decide M9. Preserve its original receipts. A review of an additional population or a changed method requires a new registration and fresh families.

### GPU and reviewer budget

Reserve **2–3 serial GPU-hours** for four pilot cells and 24 held-out cells after transcription, labelling and server pin verification. The earlier survey measured an Article elapsed-time P90 of 132 s in 20 historical benchmark artifacts. Assuming the new candidate arm takes twice that, 14 pairs × (132 + 264) s is 1.54 hours before overhead. These are elapsed-time proxies on a reserved server. At 30 minutes per cell the total would be 14 hours. Measure actual calls, tokens and elapsed time for the two pilot pairs before booking the holdout. Allow **2–4 reviewer person-days** across selection, independent exhaustive labelling and post-prediction support adjudication; a third adjudicator may be needed. The two scripted replies per toy arm exercise software only.
