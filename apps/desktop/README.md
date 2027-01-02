# FREE Desktop

This local application uses Tauri 2, Node.js 24 or 26 and Python 3.13. Its archive
belongs to the current OS profile. No FREE login, container, web service,
PostgreSQL or DBOS is required. The web deployment keeps its own authentication
and storage. See the [product contract](../../docs/product-contract.md).

## Run from the repository root

Install pnpm 12.8.1, uv, stable Rust and the [Tauri build prerequisites](https://v2.tauri.app/start/prerequisites/)
for the platform. On Windows use the MSVC toolchain and WebView2.

```sh
pnpm install --frozen-lockfile --ignore-scripts --filter free-desktop... --filter studio...
uv sync --frozen --no-dev --managed-python --project apps/desktop/python
pnpm desktop
```

Desktop shares React views and shared contracts/helpers for templates, results,
review, comparisons, spreadsheets and model configuration with Studio. The local
shell, setup and permission dialogs are specific to Desktop. The local build
includes fonts and assets for offline use and bundles the imported Studio
modules together with their runtime dependencies (installed via `--filter
studio...` above).

On a fresh archive, the two-step **Easy setup** wizard opens automatically (and
can be reopened anytime via **Local archive → Setup wizard** or **PDF models →
Open setup wizard**):

1. **Step 1 of 2 · Account & AI model**: connect any of the eight supported
   providers—**Codex CLI** (an optional download installed on demand with
   explicit confirmation, followed by guided in-app **Sign in with Codex**—no
   terminal required), **Claude Code**, hosted API-key providers (**OpenAI**,
   **Anthropic**, **Google**), or local/custom servers (**Ollama**, **vLLM**,
   **OpenAI compatible**)—without downloading Codex CLI unless you choose it.
   You can add and keep multiple saved connections, assign them to **Chat**,
   **Template suggestions**, and **Extraction** (or click **Use for all**), and
   click **Continue**—or click **Skip for now** to proceed to Step 2 and
   configure AI models later.
2. **Step 2 of 2 · PDF parsing models**: review the local **This computer**
   hardware summary, inspect source/revision/size details, and select and
   download **Layout Detection — Heron-101** (required for local PDF reading),
   **OCR — Surya 2** (default local OCR engine), **OCR — Granite Docling v2 2B**
   (alternative local OCR engine), optional **Native tables — TableFormer**,
   **Unusual values — Multilingual E5**, **Catalog evidence — mDeBERTa**,
   **Word highlights on scans — RapidOCR**, and optional **NVIDIA GPU
   Acceleration (CUDA)** (when a signed runtime
   offer is present; pre-selected only on compatible NVIDIA GPUs with at least
   5.5 GiB dedicated VRAM and still requiring explicit **Download selected**
   confirmation), or click **Back** / **Skip for now**.

Choose **Create your first project** to begin locally. On a fresh archive,
**Configure Codex** opens a draft Codex CLI connection. Choose **Apply** to
save the connection or **Discard** to drop the draft. To set up other providers,
choose **Local archive → Configure models → Connections → Add connection**.
Import a PDF,
generate or build an Article or Catalog template, and run single-document
or pilot extractions directly before approving the template for full batch runs.

For **Codex CLI**, the runtime binaries are **not** bundled in the installer.
When you choose **Download Codex CLI** (in **Easy setup** Step 1 or **Configure
models**), FREE shows the exact pinned version, source (**OpenAI · GitHub
Releases**), compressed download size, installed size, free space requirement,
and license summary (`Apache-2.0` + `ripgrep MIT OR Unlicense`) before any
network request starts. After you confirm, FREE downloads the archive over a
strict HTTPS allowlist, verifies both the archive SHA-256 and every extracted
file SHA-256 against the compiled release catalog (`src/codex-release-catalog.json`),
and installs it into a dedicated local-only runtime directory
(`%LOCALAPPDATA%\org.free.desktop\codex` on Windows; `app_local_data_dir/codex`
on macOS/Linux, separate from backups and `archive/`). Installing Codex CLI
does **not** open a sign-in flow or send any documents. When Codex CLI is
installed and idle, you can **Verify Codex CLI** or **Remove Codex CLI**
(optionally with **Sign out and remove**), and when an update or repair is
needed you can **Update Codex CLI** or **Repair Codex CLI** in **Configure
models**.

Once Codex CLI is installed and verified, clicking **Sign in with Codex**
starts the local `codex-app-server` OAuth flow and opens the official
`https://auth.openai.com` sign-in page in your system browser through a
restricted native opener (`openCodexLoginUrl`), keeping the app webview
confined to its local origin. While waiting, you can use **Open browser**, copy
the **Sign-in link** with **Copy link**, or click **Cancel** to abort cleanly.
Once signed in, the **Model** dropdown refreshes automatically (use **Refresh
models** to reload on demand), and **Sign out** or **Use another account**
clears or replaces the session. FREE isolates Codex in a private `CODEX_HOME`
(`codex-home`, a sibling of `archive/` in release builds, separate from
`~/.codex` and excluded from backups, archives, exports, SQLite, and logs) and
stores Codex session credentials in the OS system keychain
(`cli_auth_credentials_store="keyring"`, with no plaintext `auth.json`
fallback).

**Configure models** supports all eight providers matching Studio Web:
**Ollama** (default `http://127.0.0.1:11434`, optional Bearer token, never
inheriting `OLLAMA_API_KEY` when keyless), **OpenAI** (fixed
`https://api.openai.com/v1`), **Anthropic** (fixed
`https://api.anthropic.com/v1`), **Google** (fixed
`https://generativelanguage.googleapis.com/v1beta`), **Codex CLI** (managed
private runtime), **Claude Code** (user-installed external `claude` CLI with
isolated env, empty temp cwd, stdin-only dynamic prompts and schemas, no tools,
and eager auth-epoch/account pinning across queued jobs and continuation
tokens), **OpenAI compatible**, and **vLLM** (with `enable_thinking: false`
and NuExtract's native protocol for template generation, template edits and
historical field extraction). New extractions require image-capable instruction
models for both fields and reasoning. Use HTTPS for
any remote key (loopback HTTP is permitted for local servers). Named
connections are decoupled from model selection and persisted in SQLite v11
(`connection` + `route`), allowing separate **Interaction** (Chat), **Schema
Suggestion**, **Extraction Fields**, and **Extraction Reasoning** routes with
per-model token limits.

Every new Article and Catalog extraction uses the same PDF reader
(`reader: "vision-v1"`). Choose models that accept page images for both
Extraction Fields and Extraction Reasoning. All eight provider types support
sending pages, including Codex CLI and Claude Code. The selected model
must also support images. Saved Advanced preferences do not change the
PDF reader. Resuming an earlier extraction or changing just its models
keeps the original reader settings, including any omitted pins.
When a start page is supplied, the reader begins with the nearest page
window. It still reads the whole PDF and combines results in page order.
The Results panel lists the affected pages for continuation limits,
possible repeated items, missing fields and unconfirmed derived values.
Warnings belong to the displayed Snapshot, including a partial reading.

For Claude Code, FREE searches `~/.local/bin` and absolute directories on
`PATH`. Windows requires the native `claude.exe` for automatic discovery.
An npm `claude.cmd` shim alone is insufficient. Set `FREE_CLAUDE_BIN` to an
absolute executable path to specify the location.

API keys are session-only in memory by default. **Remember in system keychain**
uses the OS keychain (`@napi-rs/keyring`) bound to the profile, connection,
provider, and canonical endpoint (`v2` generation-scoped staging so a failed
Apply never mutates existing saved credentials, with lazy re-keying from legacy
v6 `v1-model` entries), and is disabled when persistent storage is unavailable.
Renaming a connection never drops keys, resets migrated route token limits, or
invalidates active pins; changing a base URL drops any prior stored key and
requires a fresh destination check. **Delete connection** (in **Configure
models**, or **Forget** in **Easy setup** Step 1) revokes the connection and
deletes any remembered key.
The connection test sends “Title: Atlante” and a fresh random challenge.
NuExtract on vLLM copies both fields from a synthetic document using its native
template. Other HTTP providers receive the challenge in the output schema
through their native structured-output mechanism first (falling back to
prompt-only JSON with the challenge schema only
after an explicit mechanism-unsupported refusal, never on schema/property
validation errors), while Claude Code CLI runs its inherently stdin prompt-only
JSON probe with the same random challenge. It verifies a real save and readback using
an isolated in-memory SQLite database. This test precedes every extraction,
including a resumed one (testing both `fields` and `reasoning` destinations when
configured separately). The writer also rejects PDF requests for an HTTP
model explicitly listed as text-only in this session for the same endpoint
and credential. Refresh the model catalog after changing what the server
offers. If the server omits its input modalities, the text probe alone
cannot establish that the model accepts images.
Once a connection is configured and assigned, explicit researcher-triggered chat,
template generation/edit, result-correction, and extraction actions send directly
to the assigned provider. For new extractions the provider receives rendered
PDF pages and any available numbered text lines, including content visible on
a page that the local conversion missed. The Fields model may also receive
correction examples with excerpts from other documents in the same project.
Other actions can send text and source excerpts. Provider fees can apply.
**Resume** immediately
retries outstanding requests, including ones that may have been billed.
If a model assignment changes, open Results and review the destinations.
**Resume with saved models** continues with the displayed connections when
they remain available. **Restart with current models** starts over. Before
stopping the old run, Desktop checks the current PDF, template and destinations
again. Batch resume skips changed destinations. Extraction requests time out after
30 minutes without new response data. For CLI extraction, new model output
(including streamed reasoning) extends the wait. Claude Code uses partial
messages for extraction. Status events and empty deltas do not renew the timer.

## Templates and review

Each project supports multiple named templates with versioned revisions
(`extraction_schema` and `schema_revision`) and a persistent **Project chat**
(`project_chat`) stored in the local SQLite archive. Delete the project to remove
its templates and chat history from the active archive.

Open any PDF to work in the same docked right rail as the web Studio:

- **Generate template** reads the parsed Markdown of the active PDF (with zero
  or more optional instructions) to propose a nested schema with field notes,
  supporting in-flight cancellation (**Stop generating**) and regeneration that
  preserves field IDs and researcher-authored notes at matching paths.
  Review a proposed rewrite in Template. **Accept suggestion** saves it as
  your edit. **Keep my note** or closing the editor leaves your original in use.
- **Template (`SchemaPanel`)** supports inline auto-saved editing in **Fields**
  and **Edit as code** views, inline **Record scope** selection, **Excel (.xlsx)
  codebook import**, and **Template history** with historical revision preview
  and revision diffs. You can also create, rename, inspect, compare, import, or
  delete unreferenced templates from the project's **Templates** tab.
- **Docked chat (`RailChat`)** stays accessible across Chat, Template, and
  Results views for document Q&A, guided workflow steps, conversational template
  edits with diff review, and chat-proposed corrections to the visible result.
  The Assistant model interprets messages, answers questions and proposes
  corrections. The Template model generates and edits templates. Check both
  recipients below the composer, alongside the field and reasoning models for a
  new extraction. Messages allow up to 20,000 characters. Model turns (Q&A, template edits, and
  correction proposal generation) are cancellable mid-flight; once you apply a
  proposed correction batch, saving completes for the accepted values with
  **Discard** disabled until the save finishes.
- **Resume template work**. Reopen the template on any PDF in this
  project to review the latest pending edit. A request that used a PDF
  still refers to its original reading. Deleting that PDF removes the
  pending work tied to it. A finished generation can be saved on its
  original, unchanged revision or when the first template has yet to
  be created. **Discard** retires the selected proposal and earlier
  finished edits on that base. Keeping your notes dismisses just the
  selected regeneration. **Stop** leaves a finished request intact.
  After a restart, unfinished model calls require a new request.
- **Clear conversation**. Finish or stop active chat and template
  requests first. Confirming removes the project's conversation and
  pending template work, including any generations awaiting recovery.
  Saved templates, extractions and reviews stay in the project.
- **Suggest common fields from PDFs**. Select 1–50 PDFs in the batch panel.
  **Suggest common fields** sends their text directly to the assigned model.
  Desktop reads each document in windows, combines its fields, then asks
  for fields shared by the documents. No common fields means no template.
  Stop cancels the current attempt. Retry sends the original revisions again.
  An interruption leaves the last settled proposal available. Repeating an
  equivalent result keeps existing edits.
- **Start from a project spreadsheet**. Choose an ordinary `.xlsx` file and
  select **Save spreadsheet**. Each upload keeps a separate version of the
  first sheet's headers and nonblank rows. The archive excludes the workbook
  itself. The [shared workbook limits](../studio/README.md#project-spreadsheets)
  apply to uploads and generated templates. Codebook preview retains its
  separate 200-column and 5,000-row limits. Select **Generate template suggestion** to
  create a new template from the headers without a model call. The
  `filename` column is excluded. Optionally enter a separator such as `.`
  to turn `sample.year` into a nested field. The template retains its
  source version and column mapping. Codebook import remains a separate action.
- Choose Article or Catalog before extracting with a suggested template.
- **Single-document and pilot extraction before approval**: run single-document
  or pilot (up to 5 documents) extractions before template approval. Decide
  each reviewable value and choose **Mark as reviewed**. A first approval
  needs a current review with at least one saved value, all produced by
  that revision. Changing a decision requires marking the result again.
  Later revisions of an approved template can be re-approved immediately. Full batch runs require an
  approved template revision. A completed Catalog extraction can contain zero
  entries.
- **Durable results, review, history & comparison**: Desktop shares the Studio
  `DurableResults`, `DocumentMarkdown`, `DocumentHistory`, `ValueHistory`, and
  `ExtractionCompareView` workspace components backed by the local SQLite v11
  archive and `parsed_document.v2` projection (including incomplete-page
  `completed_with_warnings` diagnostics).
  - **Mid-run input changes**. Pause an extraction to change the template
    revision or the Fields and Reasoning models. Adopt the staged selection
    and choose which values to reprocess. Unchanged, compatible calls can
    reuse saved replies. Explicitly reprocessing a value can reread all PDF
    windows, including windows containing other records. Earlier text-reader
    Catalog selections also retain their scheduling and budget controls.
  - **Project correction guidance**. Each new reading or continuation can
    use active edits you included as examples. Desktop screens them for
    credentials and sign-in links, checks that the field still has the
    same meaning and reserves room for the pages and reply first. Examples
    guide interpretation. Evidence must come from the PDF being read.
    Independent checks of derived values use the Reasoning model and receive
    no examples. History records the examples used and why other eligible
    edits were omitted. Later edits leave saved replies intact. An explicit
    reread uses the current examples.
  - **First-class Batch Extractions, Compare & Export**: open pilot (up to 5
    documents on an unapproved template) or full batches (up to 50 documents on
    an approved template) persisted in `batch_extraction` and
    `batch_extraction_member` with digest-based replay, explicit re-runs
    (**Run again**), side-by-side **Batch Compare** (both
    `model` and `reviewed` projections), and multi-document CSV/XLSX/JSON
    **Batch Export** sharing `packages/extraction-result-export`.
    Chat and the project page reopen the most recent matching batch,
    regardless of document order. Changing one member’s inputs keeps the
    original batch identity. The batch flags that document, and each saved
    value keeps its producing inputs. After reprocessing, the old results keep
    their original readings. **Run again** starts all selected documents on
    their current readings. Different batches can include the same PDFs.
    A single start waits for the newest extraction on the same reading to
    finish or stop. New runs use the current revision of the selected template.
    The review shortcut opens results produced with that revision, even when
    batches overlap or a member changes inputs. Open a batch directly to
    review all its members. Each extraction remains editable in its current
    state. Previously finalized copies keep their saved values.
  - **Project pins, per-document management & async multi-PDF ingestion**: pin
    projects locally in `project_pin`, save copies of stored PDFs through the
    native save dialog (`saveSourcePdf`), and confirm removal of a PDF
    together with its extractions, including stopping unfinished work.
    A selection over 256 PDFs is refused as a whole. Queue multiple PDF
    imports asynchronously in `source_ingestion` (staging immutable PDF
    bytes with SHA-256 inside `<profile>/ingestions/<id>.pdf` at enqueue time so
    external host paths never enter SQLite) with per-file page layout
    (`single` / `spread`, splitting 1-bit scanned two-page spreads).
    When the page count is available, the project shows the estimated finish
    time including earlier PDFs in the local queue. A count failure leaves the
    estimate blank and the import continues. The initial estimate uses 20 seconds
    per PDF plus 6.3 seconds per page. After three successful conversions, Desktop
    uses the median per-page cost from up to 50 recent conversions in this session.
  - **Value & document history**: inspect all extractions of a document, 100 at a time, across
    source revisions (**Document history**), compare extractions side by side,
    and trace whole-value decisions across runs (**Value history**, per ADR 0049).
    If the latest reviewed extraction used an older PDF revision, **Open latest
    reviewed** opens the exact results and decisions that were confirmed, even
    when that extraction is older than the first page of the list.
    Returning to chat keeps the selected extraction and the PDF reading used
    for it. To start fresh after reprocessing, open the PDF from the project.
    Back and Forward restore the compared results and the comparison basis.
  - **Exports** use the same CSV, XLSX and nested JSON formats as Studio.
    Batch JSON includes each document, even before its first saved result.
    The XLSX workbook lists all batch documents on **Members**. For a single
    document it uses **Extraction** instead. **Evidence** and **Disagreements**
    appear only when they have rows. CSV and the **Results** sheet contain
    saved records only. Spreadsheet exports protect against formulas after
    NFKC normalization. Excel cells longer than 32,000 characters end with a
    note pointing to the full value in FREE.

For text-reader jobs with replay keys v3 and a supported HTTP model, Results
can show a read-only preview. Text grows as the model writes, and a source selection appears as
text once it is complete. These previews are temporary. Review and export use
saved results. CLI models, older replay keys and servers returning a single
JSON reply continue to show progress without partial fields.

For PDF readings, select a value to inspect the original page. A verified
word match can highlight the supporting words. A page reference alone leaves
the value ungrounded. Earlier text readings can also point to a passage in
the parsed Markdown view and show value marks in the PDF viewer. Only a
literal match on the selected path is shown as an exact citation. A highlighted area may cover more than the quoted
text. In that case the review can show the exact match in a short, unambiguous
excerpt of the saved text. It verifies the original page and keeps the reader's
PDF coordinates. For conflicting readings choose a value for every disputed part
before approving, or correct or reject the whole field. A table can be reviewed
cell by cell. Saving a whole-field decision in Results, including a proposed
chat correction, can replace those decisions. In a field containing both a table and other
data, use a whole-field decision to finish the review. Open the results and decisions header to read or export an
earlier version. Every extraction has editable live results, even after a
newer run with the same template. A finalized review opened from History is
read-only. Use **Show the latest results** to return to its live results.

To locate words on scans, select **Word highlights on scans — RapidOCR**
in Step 2 and choose **Download selected**, or confirm the download later
in **PDF models**. This option starts unchecked. The PDF reader can still
read page images without it. A page reference alone leaves a value
ungrounded. For earlier text extractions, the reader can refine a block
highlight using a local crop. If matching fails, the block stays highlighted.
Existing snapshots keep their highlights.

FREE downloads one [pinned RapidOCR 3.10.1 wheel](../parsing_service/src/kei_exp/kie/vision/desktop_rapidocr.json)
from PyPI without credentials or redirects. It checks the size and SHA-256
before publishing the wheel to the cache and before each reader starts. The cache directory
is `<profile>-models/<first 40 SHA-256 digits>/pypi--rapidocr/`. The reader
checks the archive again and uses only three verified ONNX model files.
Reusing scan words requires a fresh archive check. Preparing a previously
planned image for dispatch only checks the pinned PDF and rendered image.
The 45-second page OCR timeout starts once the reader is available.
It never installs or imports code from the download. Missing or invalid
files disable RapidOCR. FREE leaves earlier components untouched
and never looks for a system installation or starts a download on its own.

### Extraction, timing and review

Desktop verifies the pinned PDF and conversion manifest on each reading.
The shared reader processes page windows in sequence, even if a page failed
local conversion. Completion depends on coverage of the PDF itself. Each
request reserves context for text, images and the model's reply. Reported
usage above the reservation stops the run. The text-only vLLM tokenizer and
live partial field previews do not apply to page images.

CLI calls keep their own conservative text and schema budgets, plus a
reserve for each rendered page. FREE sends pages in order over stdin.
It creates no image files and puts no document content in command-line
arguments. There is no automatic retry as a text-only request.

- **Codex CLI** uses the verified `codex-app-server` 0.178.0 runtime.
  Before sending the prompt it checks the selected model in the signed-in
  session's `model/list` catalog for image input. It starts an ephemeral,
  read-only thread with history disabled. The v2 `turn/start` request
  carries the output schema, the text and one `image` data URL per page.
- **Claude Code** uses the locally installed CLI. It must support
  `--input-format stream-json --output-format stream-json --verbose`.
  FREE writes one user message with the instructions, schema and numbered
  lines followed by base64 image blocks. Tools and session persistence are
  disabled. FREE checks the event stream for tools, permissions, compaction
  and model changes before accepting a single reply. Cached input tokens
  count toward the same reservation.

Desktop keeps rendered images in memory while sending a request. SQLite
stores the reply, usage, budget and image descriptors, including dimensions
and SHA-256 digests. The replay key (v4) binds the source, model role,
window, image descriptors, base prompt and budget before adding examples.
The checkpoint pairs each logical window with its paid request. A change to
the word index, window settings, render or prompt stops Resume before the
worker can charge again. Changing one role preserves matching reads from
the other role. The checkpoint separately binds the final prompt digest, actual reservation
and compact correction audit. It excludes the original example excerpts.
Pause saves in-flight replies.
On Resume, the reader verifies the saved metadata and can continue a
truncated reply. For an ordinary multi-page cut only the split marker is
needed. The worker preserves usable data from a single-page cut. Invalid
replies remain retryable. Stop cancels the active call immediately.

Earlier text-reader jobs keep their replay keys and budgeting rules. With
replay keys v3 and two HTTP routes, Article can issue two independent calls
at once. Eligible vLLM jobs can use the server's `/tokenize` endpoint.
Changed tokenizer fingerprints or inconsistent reported usage stop the run.

Before a batch starts, Desktop estimates time using the median elapsed time
per page from up to 50 uninterrupted first attempts in this project with
the same template revision, strategy and Fields destination. It excludes
queue time. During a running batch, completed members supply the estimate
for the remaining pages. Without comparable timings no estimate is shown.

**Check first** can use uncertain token readings and unusual values. Catalog
also checks whether linked Evidence supports a value. Token judgments require
structured output from `nvidia/Qwen3.8-27B-NVFP4` on vLLM or OpenAI-compatible
HTTP, with verified output bytes and chosen log probabilities. Missing
probabilities leave the affected readings unassessed. The checks run on the
completed result and never change saved values or review decisions.

## PDF models and offline work

Use the **Setup wizard** (**Local archive → Setup wizard** or **PDF models → Open setup
wizard**) to select and download local PDF parsing models in one batch, or open
**PDF models** in a project to manage each component individually:

- **Layout · Heron-101**: [Heron](https://huggingface.co/docling-project/docling-layout-heron-101)
  (307 MB), required for local PDF reading.
- **Native tables — TableFormer** from [Docling](https://huggingface.co/docling-project/docling-models/tree/fc0f2d45e2218ea24bce5045f58a389aed16dc23/model_artifacts/tableformer)
  (358 MB) adds table structure to native text. Its files live in a separate
  verified revision. Reprocess an existing PDF to use it.
- **Unusual values — Multilingual E5** (1.13 GB) checks populations of
  comparable readings within a field.
- **Catalog evidence — mDeBERTa** (578 MB) checks linked passages.
  Both review models are optional and run locally on CPU.
- **OCR · Surya 2**: [Surya 2](https://huggingface.co/datalab-to/surya-ocr-2)
  (1.37 GB), the default local OCR engine for scanned pages and missing text
  (executed locally via `transformers` using pinned weights downloaded on
  explicit confirmation).
- **OCR · Granite Docling v2 2B**: [Granite Docling v2 2B](https://huggingface.co/ibm-granite/granite-docling-v2-2b)
  (5.38 GB), an alternative local OCR engine (also executed via `transformers`
  using pinned weights downloaded on explicit confirmation).
- **Word highlights on scans · RapidOCR** (27.3 MB) uses PP-OCRv6 small
  locally on CPU. This optional component works independently of the OCR
  engine selected for imports and reprocessing.

Check the source, revision and size (expand **Source & version details** in the
wizard or inspect each card in **PDF models**), then confirm each download. Repeat a download
(or use **Resume** / **Retry remaining**) to resume an interrupted transfer. In
**PDF models**, installed components can be checked on demand with **Verify** or
deleted with **Remove**, and **Active OCR engine** sets the default OCR model
(**Surya 2** or **Granite Docling v2 2B**). FREE verifies SHA-256 against the
bundled list before using these files (including full SHA-256 tree verification
for installed CUDA runtimes even when no GPU is attached). Weights live beside
the archive, outside backups. A compatible existing Docling or Hugging Face
cache also works when its files satisfy the bundled SHA-256 manifest, while
TableFormer and RapidOCR each require their own verified cache entry.
The reader runs offline. During extraction, the local writer sends rendered
pages and available text to the assigned provider.

### Local hardware detection, VRAM guidance & AMD support

FREE checks GPU and memory locally in an isolated native helper process (no
external CLIs, no network, no telemetry; hardware facts stay in memory and never
enter SQLite, backups, archives, exports, or AI requests). Both **Easy setup**
and **PDF models** display a **This computer** summary (with **Check again** in
**PDF models**) and provisional fit badges. Your saved OCR choice takes
priority. With no saved choice, FREE selects **Surya 2** unless **Granite
Docling v2 2B** is the only installed OCR engine.

- **NVIDIA GPUs (CUDA 13.0, compute capability ≥ 7.5, driver API ≥ 13000)**:
  - `< 3.5 GiB` VRAM (or pre-Turing / `nouveau`): CUDA not advised; Surya 2 on CPU.
  - `3.5–5.5 GiB` (4 GB class): CUDA optional (unchecked); Surya 2 fits tightly, Granite runs on CPU.
  - `5.5–7.5 GiB` (6 GB class): CUDA recommended (pre-selected on fresh setup when offered, requiring explicit confirmation); Surya 2 on GPU, Granite runs on CPU.
  - `7.5–11.5 GiB` (8–10 GB class): CUDA recommended; Granite tight on GPU (dense pages may fall back to CPU).
  - `>= 11.5 GiB` (12+ GB class): CUDA recommended; both Surya 2 and Granite fit on GPU.
- **Apple Silicon (macOS arm64)**: Metal/MPS GPU acceleration is built into the bundled PyTorch wheels (no accelerator download needed). Unified memory tiers: `8 GiB` (Surya 2 tight, Granite not recommended), `16–23 GiB` (Surya 2 recommended, Granite tight), `>= 24 GiB` (both fit on GPU).
- **AMD & Intel GPUs (Phase 1)**: detected and shown honestly; FREE uses CPU processing on AMD and Intel GPUs in this release and recommends Surya 2. Optional Linux ROCm support is deferred to a future Phase 2 gated on locked PyTorch 2.14 ROCm wheels, `/dev/kfd` validation, MIOpen cache isolation, and 0-`GAP` license audits; Windows ROCm, DirectML, Vulkan, and ZLUDA are out of scope. RapidOCR uses ONNX Runtime on CPU.
- **CPU-only / RAM tiers**: `< 8 GiB` RAM (Surya 2 recommended, Granite not recommended), `8–16 GiB` and `>= 16 GiB` (Surya 2 recommended, Granite runs slower on CPU).

During PDF conversion, FREE releases GPU/MPS memory after layout before starting
OCR, checks free CUDA memory (`gpu_low_memory` fast fallback to CPU), caps
per-process CUDA memory on Windows to prevent silent WDDM shared-memory spill
(`gpu_oom` fallback to CPU), and serializes accelerated conversions through a
1-slot FIFO queue. Calibrate the provisional thresholds on real hardware with:

```sh
apps/desktop/python/.venv/Scripts/python.exe apps/desktop/test/measure_vram.py --dense
```

**Local OCR** starts enabled when the selected OCR engine is installed. It
reads scans and unread regions at 250 dpi. You can turn it off or choose an
**OCR model** for an import or reread. FREE automatically uses a verified
**TableFormer** installation for native tables independently of OCR. The
import and reread controls list missing models. Downloading them always
requires confirmation in **PDF models** or setup. If **Local OCR** is off, FREE
identifies unread pages on the project page. Choose **Reprocess** with **Local
OCR** enabled to queue a new source revision using the selected OCR engine.
You can keep working with the previous revision while Desktop reads the PDF.
The project shows progress in the import queue and refreshes on completion.
If reading fails, leaves unread pages or is interrupted, the previous
revision remains available.
Choose **Retry** while that revision is still current, or dismiss the error.
Once the new revision has no unread pages, start a new extraction to use it.
**Retry** and **Resume** on an earlier extraction use its original PDF revision
and preserve its evidence and review decisions. A compatible accelerator is
used only if the installed runtime supports it.

Optional **CUDA** acceleration (**Download CUDA** in **PDF models**, or selectable
in the **Setup wizard**) appears only on Windows and Linux x64 builds that include
a verified offer. Confirm the download after checking both the compressed
and installed sizes. FREE checks the files and tests the device before use.
If installation fails, CPU reading remains available. Check free space and
the NVIDIA driver, then try again. An interrupted installation can reuse
the verified ZIP and the partial files left by a crash.

FREE stores an independent PDF copy. Reading, reviewing and exporting existing
results need no weights or network. For offline extraction, supply a local
image-capable model with an OpenAI-compatible loopback endpoint. No extraction model
is bundled. After approving the template, open the project page and choose
**Extract N documents** or **Select first 50** to review the pending PDFs
before starting a batch. You can start another batch on the same PDFs. In
chat, **Stop batch extraction** targets the opened batch, or the newest
working batch of the active template when none is selected. If all open
batches are paused, it targets the newest paused batch. Each document has
independent pause, stop and resume controls. Pause waits for pending answers.
Stop is permanent. Open **Local archive** and choose **Quit FREE** to suspend
active work and close the application.

Desktop executes **Surya 2** and **Granite Docling v2 2B** locally via
`transformers` when you enable **Local OCR** for import or reprocessing.
Spread splitting (`layout: "spread"`) applies to 1-bit scanned spreads.

For Surya 2, a Desktop conversion records the local OCR rules in `text_rules`
on scans and `text_rules.surya` on hybrid PDFs. Version 3 checks for repeated
prose every 128 generated tokens until markup appears in a full-page response.
The local processor uses the character tokenizer from the verified Surya
snapshot for both prompts and replies. The Qwen architecture's default
byte-level tokenizer encodes whitespace differently. The Parsing Service
versions its remote Surya generation separately.

## Backups and recovery

Open **Local archive** and choose **Backup & updates** when work is idle. Save a backup to a protected folder
outside the live archive. A backup includes the PDFs, source revisions, jobs,
batches, project pins, decisions, saved suggestions, project spreadsheet versions
(including answer rows), pending template edits and completed generations
awaiting a save, and local conversations in plain text.
Saved jobs retain their model and destination for provenance. Credentials,
reusable connections/routes, and local keychain preference journals
(`keychainGen`, `keychainPendingDelete`, `keychainPendingStage`,
`archiveVacuumPending`) are excluded, and `source_ingestion` never stores
external host filesystem paths: backup creation scrubs legacy paths, staged
hashes, and keychain journals before compacting the backup snapshot, while
restore refuses backups containing populated legacy `sourcePath` or staged
`sha256` fields and scrubs any keychain preference journals. SHA-256 checks
detect damage. Only open backups from a trusted source.

Before FREE upgrades an archive saved by an earlier version, it saves a
verified backup in a new `FREE-<id>` folder beside `archive/` (on Windows,
`%APPDATA%\org.free.desktop\FREE-<id>`). The upgrade starts only after this
backup passes its checks. If the upgrade transaction fails, the archive keeps
its earlier version and FREE opens the recovery screen. If post-commit
compaction (`VACUUM`) fails after a scrubbed upgrade commits (for example when
disk space is exhausted), FREE reports `compaction_failed`, keeps a persisted
compaction-pending marker (`archiveVacuumPending`), and finishes compaction on
the next launch once space is available. While the archive files stay
unchanged, a later attempt checks that backup again and reuses it instead of
saving another copy. A changed archive or a damaged backup gets a new folder.
FREE never deletes these folders. Remove one yourself once you no longer need
it.

Restoring makes a new copy. Exit and restart to open it. **Open previous archive** switches back after another restart. Changes to the two copies
remain separate. Suspended work requires explicit resumption. After a restore, configure models
in **Configure models** and choose **Restart with current models** on the
document (which starts extraction cleanly from the saved source with the active
assignments). A restored job cannot reuse model replies saved before the backup, even when
reopening a completed extraction through **Change inputs**. Saved results
remain available for review. Stopped jobs remain stopped. An incompatible
archive stays locked against writes. You can restore a verified backup from
the recovery screen without discarding the original.

## Verify the build

The notices tests read the pinned supplemental licenses and Vite's generated
`dist/.vite/license.json`. The command `pnpm --filter free-desktop exec vite build`
produces the frontend assets and license inventory needed by the notices and
Rust tests.

```sh
pnpm --filter free-desktop typecheck
pnpm --filter free-desktop run licenses
pnpm --filter free-desktop build
pnpm --filter free-desktop test
pnpm --filter free-desktop test:shell
pnpm --filter free-desktop checkpoints
```

The optional native tests run in an interactive Windows session with the
development build closed. The tests create separate directories under
`apps/desktop/.scratch`. The model tests (`m1`, `chat`, `quit`) send only
generated examples to Codex; they require a signed-in Codex session in the
active `CODEX_HOME` and cached Docling weights (`notray` needs no Codex session
or `FREE_TEST_MODEL`). In PowerShell, set `FREE_TEST_MODEL` to an accessible
model ID before running them. For `chat` also set `FREE_TEST_CHAT_MODEL` and
`FREE_TEST_SCHEMA_MODEL`. Choose three different Codex model IDs for this test.
The `notray` test starts FREE on a private Windows desktop without Explorer,
checks that closing minimizes it and reopens it with a second launch.
It leaves the active desktop and its taskbar alone.

```powershell
Set-Location apps/desktop
cargo build --manifest-path src-tauri/Cargo.toml --locked --features custom-protocol
python/.venv/Scripts/python.exe test/fixtures.py .scratch/fixtures
node test/windows.mjs m1
node test/windows.mjs chat
node test/windows.mjs quit
node test/windows.mjs notray
node --import tsx test/native-keyring.mts
```

The keyring command writes a temporary synthetic key in the system keychain,
checks access after restart and removes the entry. No test needs an existing
API key. Never point a test at a researcher’s archive.

Run `python/.venv/Scripts/python.exe test/test_cuda.py`,
`python/.venv/Scripts/python.exe test/test_pdf.py`, and
`python/.venv/Scripts/python.exe test/test_accelerator_device.py` from `apps/desktop`
(or `python/.venv/bin/python` on Unix). Set `FREE_TEST_WEIGHTS=1` to include
the actual synthetic PDFs with pre-cached external models. Network attempts
fail the test. The `pytest`-based Desktop Python suites
(`apps/desktop/python/test_pdf_p3.py`, `test_reader_p2.py`, `test_reader_p4.py`
and `apps/desktop/test/test_reader.py`, `test_review_signals.py`,
`test_scan_reader.py`) run with `pytest` against a Python 3.13 environment that
includes `kei_exp` (for example the Parsing Service's `uv` environment).

## Packaging

On the target OS, install the locked environments above and fetch the native
Rust dependencies for the host. `build.mjs` requires **Node.js 24 or 26**
(tested with `v24.22.1` and `v26.13.0`) with its matching `LICENSE` file.

- **Host Node.js on `PATH`**: Use Node.js 24 or 26 (if another major version is
  active via `nvm`, prepend a supported Node 24/26 `bin` folder in your shell
  before running `licenses` or `bundle` and verify `node -v`).
- **Missing Node `LICENSE` file**: If the Node executable was installed without
  an adjacent `LICENSE` text, `pnpm --filter free-desktop run licenses` fetches
  and SHA-256-verifies the official pinned license (`v24.22.1` or `v26.13.0`)
  into `apps/desktop/.scratch/node-<version>-LICENSE` automatically (or you can
  place the matching official file there).
- **Windows MSVC CRT (`FREE_DESKTOP_CRT`)**: For a Windows release, set
  `FREE_DESKTOP_CRT` to the directory containing the complete x64 MSVC 14
  redistributable DLLs (`vcruntime140.dll`, `vcruntime140_1.dll`,
  `vcruntime140_threads.dll`, `msvcp140.dll`, `msvcp140_atomic_wait.dll`, plus
  any sibling `concrt140`/`msvcp140_*`/`vccorlib140` DLLs) from an authorized
  toolchain. If unset, `build.mjs` looks in the directory containing `node.exe`.
  Check the supplier, version, signature and redistribution terms before
  bundling. Both `runtime/node` and `runtime/python` receive copies so clean
  Windows machines need no preinstalled redistributable.

```sh
cargo fetch --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm --filter free-desktop run licenses
pnpm --filter free-desktop bundle
```

`pnpm --filter free-desktop run licenses` downloads and SHA-256-verifies
supplemental third-party notices missing from upstream archives (Node
`v24.22.1` / `v26.13.0`, Codex `rust-v0.178.0` `LICENSE`/`NOTICE`, Ripgrep
`16.0.0` `LICENSE-MIT`/`UNLICENSE`/`COPYING`, `saxes 6.0.0`, plus pinned Rust
and Python notices) into `apps/desktop/.scratch/`. It does **not** download
Codex binaries.

`pnpm --filter free-desktop bundle` runs `node build.mjs --bundle` and
`node bundle.mjs` (Tauri release build with `src-tauri/tauri.release.conf.json`):
- Validates `src/codex-release-catalog.json` against the pinned version, tag,
  licenses, and all 6 platform target digests, and verifies that
  `runtime/codex` is **not** staged into the installer.
- Stages `runtime/node`, `runtime/python` (Python 3.13 + locked PyTorch,
  Docling, and `transformers` wheels from `uv.lock`: CPU wheels on
  Windows/Linux x64 and built-in MPS support on macOS arm64; Surya 2 and
  Granite Docling v2 2B weights are downloaded separately on confirmation),
  `runtime/service`, and `runtime/licenses/` (including offline `codex` and
  `ripgrep` license texts for the optional Codex CLI runtime).
- Generates `runtime/licenses/THIRD-PARTY.txt` covering Node.js, SQLite, CPython,
  optional `codex-app-server` and `ripgrep` components (`Optional | ...`),
  installed wheels, bundled JavaScript, Vite UI assets, and normal Cargo
  dependencies, and **fails the build** if any `GAP` remains in its inventory
  index block. Check original terms, embedded native libraries, installer
  components, optional components, and model downloads separately.
- On Windows, produces the self-contained NSIS installer at
  `apps/desktop/src-tauri/target/release/bundle/nsis/FREE_<version>_x64-setup.exe`
  (for example `FREE_1.0.0_x64-setup.exe`), keeping Tauri 2's default online
  WebView2 bootstrapper (`downloadBootstrapper`) when WebView2 is absent.
  When moving from an earlier pre-on-demand bundled build with the same package
  version, uninstall the previous bundled installation first so legacy
  `runtime\codex` files are not left behind on disk; existing saved
  `codex://local` connections remain preserved and prompt you to download Codex
  CLI on demand in **Configure models** before testing or running extractions.

The release build stages Node, the SQLite writer, the CPU Python environment,
and required libraries separately from optional Codex CLI and model weights.
Development builds reference the local Python environment (and allow
`FREE_CODEX_DEV_FALLBACK=1` only when an on-demand Codex runtime is not
installed) and must not be distributed. A successful local build alone does not
grant release approval.

### Windows Sandbox verification procedure

Test the built installer inside a clean **Windows Sandbox** (no Node, no Python,
no Codex CLI, and no MSVC toolchain on `PATH`; networking enabled for the WebView2
bootstrapper if absent, optional Codex CLI download from GitHub Releases,
Hugging Face PDF model downloads and the optional RapidOCR download from
PyPI):

1. Map a folder containing
   `apps/desktop/src-tauri/target/release/bundle/nsis/FREE_<version>_x64-setup.exe`
   and a sample PDF into Windows Sandbox (`<Networking>Enable</Networking>` in
   your `.wsb` configuration).
2. In the sandbox, verify the clean baseline (`where.exe node python codex`
   finds nothing and `%USERPROFILE%\.codex` does not exist).
3. Install `FREE_<version>_x64-setup.exe` via the installer UI or silently
   (`FREE_1.0.0_x64-setup.exe /S`); Tauri's online bootstrapper installs
   WebView2 automatically if absent. Confirm that the installed app directory
   does **not** contain `runtime\codex`.
4. Launch **FREE** and verify **Easy setup** Step 1 (**Account & AI model**):
   - Confirm **Codex CLI** starts in the **Not installed** state with zero
     automatic network traffic.
   - Verify you can switch to another provider (such as **OpenAI** or **OpenAI
     compatible**, or click **Skip for now**) without downloading Codex CLI.
   - Test optional Codex installation: click **Download Codex CLI**, review the
     confirmation summary (version, GitHub Releases source, download/installed
     sizes, licenses), confirm, verify SHA-256 completion, and confirm no
     OAuth browser window opens automatically.
   - Test **Sign in with Codex** (OS browser launch, copyable **Sign-in link**,
     **Cancel**, **Sign out**, and automatic **Model** dropdown refresh) and
     **Verify Codex CLI**.
5. Verify path isolation while Codex CLI is installed: confirm
   `%USERPROFILE%\.codex` remains absent/untouched,
   `%APPDATA%\org.free.desktop\codex-home` is created as a sibling of
   `%APPDATA%\org.free.desktop\archive` (never inside `archive/`), and installed
   Codex binaries live under
   `%LOCALAPPDATA%\org.free.desktop\codex\<version>-<sha12>` (local-only, never
   inside `archive/` or backups). Then test **Remove Codex CLI** (or **Sign out
   and remove**) in **Configure models** and verify the binaries are deleted.
6. Advance to **Easy setup** Step 2 (**PDF parsing models**): confirm and
   download **Layout · Heron-101** and **OCR · Surya 2**, and verify SHA-256
   completion. Confirm **RapidOCR** starts unchecked and no PyPI request
   occurs. Confirm its separate download in **PDF models**, check the single
   file with **Verify** offline, and check that **Surya 2** remains the
   selected OCR engine.
7. Create a project, import a PDF with **Local OCR** enabled (exercising Surya 2),
   verify page rendering/reading, and quit cleanly via **Local archive → Quit FREE**
   (or the tray menu).

### macOS packaging, nested signing & notarization

`src-tauri/tauri.conf.json` and `src-tauri/tauri.release.conf.json` configure
`bundle.macOS` with `minimumSystemVersion: "15.0"` (matching the locked Python
wheels), `hardenedRuntime: true`, and `entitlements: "entitlements.plist"`
(`apps/desktop/src-tauri/entitlements.plist`, granting JIT, unsigned executable
memory, disable-library-validation, and outbound network client entitlements for
bundled Node and Python). A candidate minimum version does not certify a
platform for release, and bundling the macOS runtime must run on a macOS host.
Before certifying macOS distribution of the optional on-demand Codex CLI
runtime, validate upstream OpenAI code signatures and notarization under
macOS Gatekeeper (unsigned downloaded binaries must not be silently launched or
stripped of quarantine):

1. Run `pnpm --filter free-desktop run licenses` and
   `pnpm --filter free-desktop bundle` on the macOS host.
2. Sign every nested Mach-O executable and shared library (binaries, `.dylib`,
   `.so`, and `.node`) inside `FREE.app/Contents/Resources/runtime/{node,python,service}`
   from the inside out before signing the outer app bundle:

```sh
find "FREE.app/Contents/Resources/runtime" -type f \( -perm -111 -o -name '*.dylib' -o -name '*.so' -o -name '*.node' \) -print0 |
  xargs -0 codesign --force --options runtime --entitlements apps/desktop/src-tauri/entitlements.plist --timestamp --sign "$APPLE_SIGNING_IDENTITY"
codesign --force --options runtime --entitlements apps/desktop/src-tauri/entitlements.plist --timestamp --sign "$APPLE_SIGNING_IDENTITY" "FREE.app"
codesign --verify --deep --strict --verbose=2 "FREE.app"
```

3. Submit the signed `.dmg` or zipped `.app` for notarization, wait for approval,
   staple the ticket, and verify Gatekeeper acceptance:

```sh
xcrun notarytool submit "<artifact>" --keychain-profile "<profile>" --wait
xcrun stapler staple "<artifact>"
spctl --assess -vv --type exec "FREE.app"
```

### Optional NVIDIA runtime for release builds

Build on Windows x64 or Linux x64. Keep the CPU project as the source of
truth. Use a disposable second checkout of the same commit, prepare its
frontend and license inputs, and set `stage` to its absolute `apps/desktop`
path. From the CPU checkout's `apps/desktop` directory, set `os` to `win32`
or `linux` and use CPython 3.13.

```sh
python -BES python/cuda_release.py project "$os" > "$stage/python/pyproject.toml"
uv lock --project "$stage/python"
python -BES python/cuda_release.py check "$os" "$stage/python"
uv lock --check --offline --project "$stage/python"
uv sync --frozen --no-dev --no-build --managed-python --project "$stage/python"
(cd "$stage" && node build.mjs --bundle)
python -BES python/cuda_release.py pack "$stage" cuda.zip
```

Review and retain the generated project, lock and license report. Reuse
the reviewed lock for rebuilds. Keep the staged files private and free of
concurrent writers. Only the ZIP of wheel contents is a component. It runs
with the CPU package's interpreter and a separate import path. Test the
driver, layout and OCR on the actual target before authorizing a release.

After approval, use the public Hugging Face repository and immutable commit
of the uploaded component to produce its descriptor. The helper is offline.

```sh
python -BES python/cuda_release.py describe cuda.zip "$repo" "$revision"
cargo test --manifest-path src-tauri/Cargo.toml --locked -- --ignored --exact tests::cuda_descriptor
```

Sign the exact bytes of `cuda.json` using the Tauri updater signing process.
Set the corresponding public key in `plugins.updater.pubkey` and supply the
contents of `cuda.json` and `cuda.json.sig` as `FREE_CUDA_DESCRIPTOR` and
`FREE_CUDA_SIGNATURE` when compiling the CPU release. The native host checks
the signature before exposing the offer. Keep signing keys outside the build.
With no verified descriptor the optional download stays disabled.
