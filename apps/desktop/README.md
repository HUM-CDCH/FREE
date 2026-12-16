# FREE Desktop

This local application uses Tauri 2, Node.js 24 and Python 3.13. Its archive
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

Studio and Desktop compile the same React views. The local build includes fonts
and assets for offline use. The Studio development packages are build inputs only.

On a fresh archive, the **Easy setup: PDF parsing models** wizard opens automatically so
you can choose and download local PDF parsing models before getting started (or skip it
and return later via **Local archive → Setup wizard** or **PDF models → Open setup wizard**).
Choose **Create your first project** to begin locally, or **Configure Codex** to open
the connection settings. Import a PDF and create an Article or Unified Catalog template.
Select a connection before testing a sample. Codex uses the signed-in local CLI
(sign in with `codex login` if necessary) and populates the **Model** dropdown
dynamically from available Codex models; use **Refresh models** to reload the list.
**Configure models** also accepts OpenAI and an OpenAI-compatible Chat Completions
endpoint with a manual model ID. Use HTTPS for a remote key. The server must support
structured JSON, token usage and the requested model ID; OpenAI-compatible endpoints have
no model discovery or tokenizer endpoint requirement. Set the three role selectors
separately or select **Use for all**.

Keys are session-only by default. **Remember in system keychain** uses the OS keychain and is
disabled when persistent storage is unavailable. Re-enter a session key for
the same saved destination after restart. **Forget** revokes the connection.
The connection test sends “Title: Atlante” and a random challenge in the output
schema. It verifies a real save and readback using an isolated in-memory SQLite
database. This test precedes every extraction, including a resumed one.
Check the model, endpoint, document names and schema before confirming.
A remote model receives extracted text and source excerpts. Provider fees can
apply. FREE will ask before repeating an unanswered extraction call after a crash.

## Templates and review

Use **Create template** for a manual definition or **Project chat** to
request advice. Each message has a separate preview. The selected provider
receives only the approved message and instructions. **Reuse message**
copies the chosen exchange into the draft. The local history belongs to the
project. Delete the project to remove the history from the active archive.

**Open draft** loads a proposal into the editor. Edits to a saved template create
a new revision. Run **Try template** on one PDF. Check the sample and choose
**Approve template** to enable the full extraction or a batch. A completed
Catalog sample can contain zero entries.

Select a value or a cell to inspect the supporting passage. Only a literal
match on the selected path is shown as an exact citation. A highlighted
area may cover more than the quoted text. In that case the review can
show the exact match in a short, unambiguous excerpt of the saved text.
It verifies the original page and keeps the reader's PDF coordinates.
For conflicting readings choose a value for every disputed part before approving, or correct
or reject the whole field. A table can be reviewed cell by cell. Undo cell
decisions before deciding on the entire field. In a field containing both a
table and other data, use a whole-field decision to finish the review.
Open the results and decisions header to read or export an earlier version.

## PDF models and offline work

Use the **Setup wizard** (**Local archive → Setup wizard** or **PDF models → Open setup
wizard**) to select and download local PDF parsing models in one batch, or open
**PDF models** in a project to manage each component individually:

- **Layout · Heron-101**: [Heron](https://huggingface.co/docling-project/docling-layout-heron-101)
  (307 MB), required for local PDF reading.
- **OCR · Surya 2**: [Surya 2](https://huggingface.co/datalab-to/surya-ocr-2)
  (1.37 GB), the default local OCR engine for scanned pages and missing text.
- **OCR · Granite Docling v2 2B**: [Granite Docling v2 2B](https://huggingface.co/ibm-granite/granite-docling-v2-2b)
  (5.38 GB), an alternative local OCR engine.

Check the source, revision and size, then confirm each download. Repeat a download
(or use **Resume** / **Retry remaining**) to resume an interrupted transfer. In
**PDF models**, installed components can be checked on demand with **Verify** or
deleted with **Remove**, and **Active OCR engine** sets the default OCR model
(**Surya 2** or **Granite Docling v2 2B**). FREE verifies SHA-256 against the
bundled list before using these files. Weights live beside the archive, outside
backups. A compatible existing Docling or Hugging Face cache also works. The
reader itself runs offline.

Select **Local OCR** for scans and choose the **OCR model** if you want to override
the active default for that import or reprocess. If **Local OCR** is off, FREE
identifies unread pages. Choose **Read with OCR** to create a new source revision
using the active OCR engine. Earlier jobs keep their own PDF and evidence.
**PDF reading details** shows the recorded model, version, device and reason for
CPU fallback. A compatible accelerator is used only if the installed runtime
supports it.

Optional **CUDA** acceleration (**Download CUDA** in **PDF models**, or selectable
in the **Setup wizard**) appears only on Windows and Linux x64 builds that include
a verified offer. Confirm the download after checking both the compressed
and installed sizes. FREE checks the files and tests the device before use.
If installation fails, CPU reading remains available. Check free space and
the NVIDIA driver, then try again. An interrupted installation can reuse
the verified ZIP and the partial files left by a crash.

FREE stores an independent PDF copy. Reading, reviewing and exporting existing
results need no weights or network. For offline extraction, supply a local
OpenAI-compatible model and select its loopback endpoint. No extraction model
is bundled. Choose **Run all PDFs** after approving the template. Each
document has independent pause, stop and resume controls. Pause waits for
pending answers. Stop is permanent. Open **Local archive** and choose **Quit FREE** to suspend active work and
close the application.

## Backups and recovery

Open **Local archive** and choose **Backup & updates** when work is idle. Save a backup to a protected folder
outside the live archive. A backup includes the PDFs, source revisions, jobs
and decisions, plus local conversations, in plain text. Saved jobs retain their model
and destination for provenance. Credentials and reusable connections are excluded.
SHA-256 checks detect damage. Only open backups from a trusted source.

Restoring makes a new copy. Exit and restart to open it. **Open previous archive** switches back after another restart. Changes to the two copies
remain separate. Suspended work requires explicit resumption. After a restore,
configure a connection and explicitly select it when resuming; switching to a
different connection restarts extraction cleanly from the saved source. An incompatible
archive stays locked against writes. You can restore a verified backup from
the recovery screen without discarding the original.

## Verify the build

```sh
pnpm --filter free-desktop typecheck
pnpm --filter free-desktop test
pnpm --filter free-desktop build
pnpm --filter free-desktop test:shell
pnpm --filter free-desktop checkpoints
```

The optional native tests run in an interactive Windows session with the
development build closed. The tests create separate directories under
`apps/desktop/.scratch`. The model tests send only generated examples to
Codex. They require a signed-in CLI and cached Docling weights. In PowerShell,
set `FREE_TEST_MODEL` to an accessible model ID before running them.
For `advice` also set `FREE_TEST_CHAT_MODEL` and `FREE_TEST_SCHEMA_MODEL`.
Choose three different Codex model IDs for this test.
The `notray` test starts FREE on a private Windows desktop without Explorer,
checks that closing minimizes it and reopens it with a second launch.
It leaves the active desktop and its taskbar alone.

```powershell
Set-Location apps/desktop
cargo build --manifest-path src-tauri/Cargo.toml --locked --features custom-protocol
python/.venv/Scripts/python.exe test/fixtures.py .scratch/fixtures
node test/windows.mjs m1
node test/windows.mjs advice
node test/windows.mjs quit
node test/windows.mjs notray
node --import tsx test/native-keyring.mts
```

The keyring command writes a temporary synthetic key in the system keychain,
checks access after restart and removes the entry. No test needs an existing
API key. Never point a test at a researcher’s archive.

Run `python/.venv/Scripts/python.exe test/test_cuda.py` and
`python/.venv/Scripts/python.exe test/test_pdf.py` from `apps/desktop`
(or `python/.venv/bin/python` on Unix). Set `FREE_TEST_WEIGHTS=1` to include
the actual synthetic PDFs with pre-cached external models. Network attempts
fail the test.

## Packaging

On the target OS, install the locked environments above and fetch the native
Rust dependencies for the host. A full Node distribution with its matching
LICENSE is required. If the executable was installed without the text, put
the matching official file at `apps/desktop/.scratch/node-v<version>-LICENSE`.
For example, Node 24.22.1 uses `node-v24.22.1-LICENSE`.

```sh
cargo fetch --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm --filter free-desktop run licenses
pnpm --filter free-desktop bundle
```

For a Windows release, set `FREE_DESKTOP_CRT` to the directory containing
the complete x64 MSVC 14 redistributable DLLs from an authorized toolchain.
If unset, the build looks next to Node. Check the supplier, version, signature
and redistribution terms before bundling. Both Node and Python need those
libraries on a clean PC. Update both copies by rebuilding the package.
The candidate minimum for macOS arm64 is 15.0 to match the locked wheels.
This lower bound does not certify a platform for release.

The licenses command obtains and checks pinned upstream texts missing from
some package archives. Bundling reads those files offline. Inspect
`runtime/licenses/THIRD-PARTY.txt` and resolve every `GAP` before release.
It covers Node, SQLite, CPython, installed wheels, bundled JavaScript and
normal Cargo dependencies on the build host. Check the original terms,
embedded native libraries, installer, optional components and model downloads
separately. A package inventory alone cannot establish redistribution rights.

The release build stages Node, the SQLite writer, the CPU Python environment, the native readers
and required libraries separately from model weights. Development builds
reference the local Python environment and must not be distributed. A
successful local build alone does not grant release approval.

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
