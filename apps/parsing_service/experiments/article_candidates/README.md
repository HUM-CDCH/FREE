# Article candidate comparison · issue 428

The [frozen registration](REGISTRATION.md) defines the draw, two model roles, methods, scoring and M9 gate. Its dated amendments ([01](AMENDMENT-01.md), [02](AMENDMENT-02.md), [03](AMENDMENT-03.md), [04](AMENDMENT-04.md), [05](AMENDMENT-05.md)) govern where they differ. The deciding run's outcome is in [RESULT.md](RESULT.md). This directory runs independently of Studio and the worker. The baseline dispatches the production Article method. The experimental reader asks for typed values, exact quotes and labelled passage/cell origins at the first read. Its resolver sees all validated alternatives for a field and selects observed IDs. It records rejected quotes, unresolved conflicts and failed calls. Context admission can differ because the two requests have different lengths.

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

Screen in order under the registration. Document the PDF rights and provenance, related-family and exposure checks, and the eligibility decision for every screened DOI. Use a native generation of the full born-digital PDF for both arms. FREE's automatic route can supplement artwork with OCR, so explicitly select the existing native transcriber when preparing the research inputs. Keep values lost in transcription in the gold denominator. If preparation fails after selection, retain the failure and stop the deciding run.

For each eligible study, save the licence-cleared publisher PDF at `$U2/holdout/<id>/input.pdf`. The following builds the registered native generations once, before review. It uses the production conversion stage on the local CPU. The input folder names are the document IDs used in the manifest.

```sh
uv run --no-sync python - "$U2/holdout" <<'PY'
import sys
from pathlib import Path
from kei_exp.kie.runner import convert
from kei_exp.transcription.types import Execution
pdfs = sorted(Path(sys.argv[1]).glob("pone-*/input.pdf"))
if len(pdfs) != 12:
    raise ValueError("prepare the 12 selected publisher PDFs first")
for pdf in pdfs:
    result = pdf.parent / "result"
    result.mkdir(exist_ok=False)
    convert(Execution(pdf=pdf, transcriber="native", model=None, repo=None, url=None,
                      cut="none", layout_model=None, crop_dpi=None, max_image_size=None,
                      max_output_tokens=None, stream=False, pages=None, debug_dir=None,
                      result_dir=result, page_source="pdf", ingest_dir=None))
PY
```

Use IDs of the form `pone-0123456` derived from the DOI suffix, including leading zeros. Once the independent reviewers agree, put one exhaustive gold file per selected study beside its pinned native run. For example, the following illustrates the reference format with invented text. A support path begins at the one document root. Multiple admissible citations can share a path. For a printed fact lost in the canonical source use `{"path":["publication_year"],"page":1,"quote":"Published 2022","unavailable":true}`.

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

Give each reviewer the opaque-ID packet, original PDFs and pinned sources. Keep the cell files, arm labels, scores and other reviewer's votes sealed. Record a verdict for each offered claim and citation against its source. Reconcile the two sets of votes or obtain a third deciding vote. Archive the signed decision file as `judgments.json`, a JSON object mapping **every** packet row ID to `true` or `false`. A substring match or a correct value in another paragraph alone earns no support.

```sh
u2_compare score "$U2/holdout/manifest.json" "$U2/holdout/cells" \
    "$U2/holdout/judgments.json" > "$U2/holdout/scores.json"
```

Inspect `paired_intervals`, `per_arm`, per-document failures/costs, and `m9_gate`. A completed cell that failed remains in its pair. An interrupted/incomplete collection cannot decide M9. Preserve its original receipts. A review of an additional population or a changed method requires a new registration and fresh families.

### GPU and reviewer budget

Reserve **2–3 serial GPU-hours** for four pilot cells and 24 held-out cells after transcription, labelling and server pin verification. The earlier survey measured an Article elapsed-time P90 of 132 s in 20 historical benchmark artifacts. Assuming the new candidate arm takes twice that, 14 pairs × (132 + 264) s is 1.54 hours before overhead. These are elapsed-time proxies on a reserved server. At 30 minutes per cell the total would be 14 hours. Measure actual calls, tokens and elapsed time for the two pilot pairs before booking the holdout. Allow **2–4 reviewer person-days** across selection, independent exhaustive labelling and post-prediction support adjudication; a third adjudicator may be needed. The two scripted replies per toy arm exercise software only.
