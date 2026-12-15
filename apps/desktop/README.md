# FREE Desktop

This local application uses Tauri 2, Node.js 24 and Python 3.13. Its archive
belongs to the current OS profile. No FREE login, container, web service,
PostgreSQL or DBOS is required. The web deployment keeps its own authentication
and storage. See the [product contract](../../docs/product-contract.md).

## Run from the repository root

Install pnpm 12.8.1, uv, stable Rust and the [Tauri build prerequisites](https://v2.tauri.app/start/prerequisites/)
for the platform. On Windows use the MSVC toolchain and WebView2.

```sh
pnpm install --frozen-lockfile --ignore-scripts --filter free-desktop...
uv sync --frozen --no-dev --managed-python --project apps/desktop/python
pnpm desktop
```

Open a project, import a PDF and create an Article or Unified Catalog schema.
Select a connection before testing a sample. Choose a model ID available to
your provider. Codex uses the signed-in local CLI. Sign in with
`codex login` if necessary. A probe sends a synthetic example. For a real
reading check the model, endpoint, document names and schema before confirming.
A remote model receives document text and source excerpts. Provider fees can
apply. FREE will ask before repeating an unanswered request after a crash.

Docling layout weights must be available locally for import. Optional OCR uses
Granite Docling v2 2B. The PDF reader runs offline. Missing weights do not
prevent reading existing results, reviewing evidence or exporting.
The desktop stores an independent PDF copy. A reviewer can keep the extracted
value, correct it or reject it. Choose the result and decision versions before
export. Use **Esci** to suspend active work and close the application.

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
`apps/desktop/.scratch`. The two model tests send only generated examples to
Codex. They require a signed-in CLI and cached Docling weights. In PowerShell,
set `FREE_TEST_MODEL` to an accessible model ID before running them.

```powershell
Set-Location apps/desktop
cargo build --manifest-path src-tauri/Cargo.toml --locked --features custom-protocol
python/.venv/Scripts/python.exe test/fixtures.py .scratch/fixtures
node test/windows.mjs m1
node test/windows.mjs quit
node test/windows.mjs notray
node --import tsx test/native-keyring.mts
```

The last command writes a temporary synthetic key in the system keychain,
checks access after restart and removes the entry. No test needs an existing
API key. Never point a test at a researcher’s archive.

## Packaging

Run `pnpm --filter free-desktop bundle` on the target OS. The release build
stages Node, the SQLite writer, the CPU Python environment, the native readers
and required libraries separately from model weights. Development builds
reference the local Python environment and must not be distributed. A
successful local build alone does not grant release approval.
