# Parsing Service

Read this directory's `README.md` and the root `docs/product-contract.md` before changing the
service, persistence, or verification. FREE Studio owns authentication, project
ownership, schemas and review; this internal service owns parsing, extraction,
canonical evidence, and its DBOS worker (`kei_exp.workflows`, schema `kei_dbos`,
its own restricted role). Keep the API and worker separate. Root Compose owns
deployment and model processes; Studio is the only web UI.

Preserve canonical page/manifest hashes, immutable parse generations and source
evidence identities. New Extractions read the pinned PDF through
`kei_exp.kie.vision` (ADR 0050). Keep the line index untrusted and render
images only in memory. Use PDFium and the existing ink checks with verified
offline RapidOCR weights. The service includes the models. Desktop needs
explicit consent to download them and verifies the archive before each use.
Historical text readers consume canonical results and may use their own
PDF for word placement (ADR 0031). Debug artifacts are diagnostics.
Keep database-backed and
model-backed tests out of the fast test command. Test databases must pass the
explicit disposable-target guard before connecting. A change to a workflow's
steps goes behind `DBOS.patch()`
(`enable_patching` is on); `kei@1` changes only after draining.

Durable planning runs on one thread. Each call replays its saved reply or is
captured and raises `NeedsCall`. The workflow runs captured calls in parallel.
Plan independent PDF windows within the per-role limit. Merge them in source order.
