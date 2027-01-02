# FREE Studio

FREE Studio is a React client with same-origin TypeScript API handlers under
`api/`. Vite serves it during development; the built production client and API
run from the Node host in `server/`.

## Commands

Run FREE from the repository root with `pnpm dev`, which serves Studio at
<https://localhost:8443/free>. This folder has `pnpm dev`, `pnpm test`,
`pnpm test:e2e`, `pnpm lint` and `pnpm build`. Its `pnpm dev` runs Vite alone
at `http://127.0.0.1:5173`. It needs PostgreSQL at startup (start it first with
`pnpm --filter db db:start`, which needs `DATABASE_URL` and `FREE_SESSION_SECRET`;
see [Database operations](../../docs/operations/local-development.md#database-operations))
and `FREE_ENTRA_MOCK_ISSUER` naming a running mock OIDC issuer, or the real
Entra values with `FREE_ENTRA_REAL=1`.
See [local development](../../docs/operations/local-development.md) for the rest.

## Source Documents

An upload is Studio's once it is admitted (`202 { workflowId }`). The Parsing
Service parses it; Studio translates the result into a strict
`parsed_document.v2` document and its canonical Markdown, kept as the Source
Representation. The Project page lists the upload as a Source Ingestion
(queued, parsing or failed) across reloads, tabs and Studio restarts until it
becomes a Source Document. Choose **Retry** while Studio still has the failed
upload, dismiss it, or upload it again. Files the browser has yet to send
remain in the tab. For a PDF the project already holds, Studio checks the
stored package before returning its Source Document without a new parse.
An unreadable package is reported as a failure.

The rail's **Evidence** tab is a developer view, shown only when
`VITE_SHOW_DEVELOPER_UI=true` (the root `pnpm dev` stack sets it; production
builds do not): the parsed document's text and table-cell Evidence by page.

Use **Reprocess** in a Source Document menu and select single pages or two-page
spreads. The Parsing Service parses the retained PDF again, and Studio publishes
the next Source Representation Revision once the complete canonical package is
retained. The request pins the expected current revision, so a concurrent
change returns a conflict. Reprocessing is a durable workflow: closing the
browser does not stop it, and repeating the request with the same request key
rejoins it or returns its published revision.

Existing Extractions, Review Decisions and Annotations keep their original
source revision. Opening the document without an Extraction selects its current
revision; opening a historical Extraction uses its original source. A new
Extraction runs only on the current revision: the historical view offers no
run, and the server refuses a superseded one with 409
`source_representation_superseded`. A new Batch Extraction also uses the
current source revisions, even when its template came from a Schema Suggestion.
Retrying a Schema Suggestion keeps the revisions used for its first attempt.

## PDF reading warnings

Results shows the warnings saved with the displayed Snapshot, even when
no rows were saved. Check the listed pages for incomplete lists, possible
repeated items, missing fields and derived values that the independent
reading could not confirm. The panel groups warnings by kind.

## Project spreadsheets

Studio and Desktop read the first worksheet of a project `.xlsx` file. The
first row names the columns. Each version saves those headers and the rows
with a nonblank value in a named column. Template generation uses only the
headers and skips `filename`.

- The file can contain up to 1,000 ZIP entries and 5 MiB of compressed data.
  Expanded ZIP contents, decoded values, saved headers and saved rows must
  each fit in 25 MiB. A decoded cell may use up to 64 KiB.
- Within Excel's sheet dimensions, both the populated data cells and the
  saved table are limited to 1,000,000 cells. The table counts every named
  column in each retained row, including blank cells. Repeated column names
  in the saved rows count toward the byte limit.
- Generated paths may nest up to 60 levels. A template definition, including
  its record scope, may use up to 4 MiB of UTF-8 JSON. Use **Visible fields**
  to move through long templates in groups of 200. Parent fields stay visible
  for context. **Code** shows all fields in a compact format. Choose
  **Edit as code** to see field IDs and edit the full definition.

Codebook preview has separate limits of 5,000 data rows and 200 columns.

Studio allows 64 KiB of request overhead for a project workbook or a
template definition. When an authenticated request exceeds its HTTP limit,
Studio tries to deliver the size error even if the client is still sending
the body. It can discard an unread body with a declared size of at most
64 MiB for up to 500 ms, without parsing or storing it. A larger, slower
or interrupted upload may end with a connection error. The file and
template limits above still apply.

## Schema Suggestion and editing

When editing a list, select **Keep each distinct item once in Article results**
to combine repeated whole items across the PDF. This saves `uniqueItems: true`
on the list. All fields must agree. Leave it unchecked to preserve separate
occurrences. Changing this setting preserves saved readings and edits.
Reprocess a saved list to apply the new rule. Catalog uses the top-level
Record ID to join records and always preserves the items in each list.

Schema Suggestion cuts the source Markdown into gap-free windows of at most
48,000 characters and suggests a schema per window through the Schema
Suggestion Route. Only the windows get the researcher's instruction: read again
at the combining step, a document-scope exclusion ("exclude the bibliography")
also removes per-entry fields. Combining works level by level:
the union of one source's windows, and in a Batch Schema Suggestion the
intersection of the sources' suggestions. Each step checkpoints the model's output, never the source text; a
failed one checkpoints a stable code and FREE's own message, never the
provider's error, body or headers. A suggestion too large to combine in one
request fails with `merge_input_too_large` rather than being left out; one
stopped for length fails with `model_output_truncated`. A Batch Schema
Suggestion keeps the first code only for its merge: a failed source fails it
with `source_suggestion_failed`, except for a missing key (`model_key_required`)
or a changed or unconfirmed destination (`model_changed`). A merge stopped
for length fails with `unexpected_failure`. Ollama connections get
`truncate: false`, so an over-long prompt fails instead of being cut. Schema
editing proposals come from the Schema Suggestion Route (ADR 0022) and never
change the pinned Schema Revision. The schema chat answers questions about the
source instead of proposing or recording them (ADR 0023), on the Interaction
Route. The same Assistant handles result corrections. The Template model
generates and edits templates, including suggestions for a batch. If either
destination changes, a new request requires confirmation of the displayed choices.
Field notes in an edit, a group's too, travel beside the compact `template` in
the same model response, as `fieldDescriptions` entries with exact revised
field-name paths and either a description or `clear: true`. The edit's template
is sent without group notes, and a group `_description` the model returns inside
it is read only for a group the edit adds, so an existing note changes only when
an entry asks for it. Missing entries
or null leave notes unchanged, also when the field changes between a single
value and a group; `clear: true` or an empty description string clears one.
A clear entry cannot also supply a description. These entries become the ordinary per-field proposal
the researcher reviews and applies, including description-only edits. Invalid,
duplicate, ambiguous or unknown note targets fail the proposal without saving
any changes. The envelope uses the selected Schema Suggestion Route and adds no
inference call. A Schema Suggestion (single or batch, each window and each
combination) returns the same sidecar with one definition per scalar field, and
asks for each group's definition in its `_description`; those definitions are
saved as editable suggestions with each Schema Revision. A suggested note
enters Extraction context once its text is changed, in the editor or by a chat
proposal the researcher applies, and saved. Regenerating preserves the researcher's note
at the same field path. The editor offers any rewrite separately. Accepting
saves it as a manual edit. Keeping the original or closing the editor leaves
the original in use. Clearing the note removes it from context. A suggestion's malformed
or unmatched note is dropped rather than failing it, and a reply without the
sidecar (as a NuExtract template-generation reply may be) has no scalar notes. Extraction
templates keep their existing form. In the document workspace the chat
is docked under every rail tab and offers the next step (Generate schema, a
proposal, the Record Scope, Run extraction, Results) as a card that Studio
works out from the workspace's state (ADR 0024).

Reopen the template on any PDF in the project to review its latest pending
proposal. Studio keeps the original reading until its PDF is deleted.
A finished generation may be saved automatically on its unchanged base,
or in the empty editor for a first template. **Discard** retires the
chosen proposal and earlier finished proposals on that base. After active
requests have finished or stopped, **Clear conversation** removes messages,
instructions and pending template work for the project. Saved templates,
extractions and reviews stay available. The [history retention rules](../../docs/design/unified-durable-execution.md)
allow up to 24 hours for ordinary recovery, subject to scheduled cleanup.
