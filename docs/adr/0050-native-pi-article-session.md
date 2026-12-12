# 0050. A native Pi session reads an Article

Status: Accepted — experimental Article method, revised 2026-12-07.

## Decision

FREE needs durable values and researcher decisions, not a byte-identical repetition
of model inference. Pi 1.7.0 owns the model provider, agent loop, built-in
workspace reading (`read`/`grep` backed by system `rg` with `PI_OFFLINE=1`),
append-only JSONL session, built-in retry (`maxRetries: 2`), and compaction
(`maxTokens = min(provider, context // 8)`, `reserveTokens = min(maxTokens + 1024, max(0, context - 1))`,
`keepRecentTokens = context // 8`; at the default 32,768 context window this yields
`maxTokens <= 4096`, `reserveTokens = 5120`, `keepRecentTokens = 4096`). One Node 24
process lives for one DBOS attempt step, creating a fresh session (`SessionManager.create`)
per start without reopening earlier `.jsonl` journals, repairing orphan tool calls,
holding `flock` locks, or overriding `session.agent.*` hooks.

FREE builds the workspace in one pass (`ArticleWorkspace.build`) into consecutive-page
text files (`pages-NNN-MMM.txt`, ~48 KiB / 1,800-line soft cap without splitting a
single page; when a multi-page document exceeds the cap, the leading page is isolated
in `pages-001-001.txt` and packs flush at prose-dominant / list-dense `>= 10`
`List-item` page boundaries) with `=== Page P ===` page headers and concise block
headers (`@N text` for default `Text`/`List-item` body blocks, explicit `[Tag]`
markers for non-body labels such as `[Title]`/`[SectionHeader]`/`[Table]`, generic
per-page column hanging-indent `[+Npt]` cues, and collapsed repeated/page-number
`@N [furniture]` markers while keeping the first occurrence of distinct furniture text
readable) inside an isolated temporary workspace `<tmp>/work` outside any checkout and
distinct from the journal folder. Oversized single-page files exceeding Pi's built-in
`read` truncation cap (2,000 lines / 50 KiB) are tracked so the prompt truthfully
permits `offset` continuation when truncation is reported.

Native tables and OCR tables keep their rows under one block address. Each
physical line counts toward the file limit. Only native grids expose cell
addresses. The workspace writes LF for row breaks and pads a CRLF with one
space before the LF to preserve code-point offsets. A break immediately
before text that looks like a block or page header becomes a space. For a
gridless table whose HTML reproduces the stored text exactly, Pi replaces layout
whitespace between tags outside cells with one space per code point. A row
end, a break after a caption and a printed break inside a cell remain visible. Evidence and cell
lookups always use the original passage.

Pi uses `DefaultResourceLoader` (`noSkills`, `noContextFiles`, `noExtensions`) with
an inline extension confining `read` and `grep` to `<tmp>/work`, guarding against
infinite repeat loops via one-shot `session.steer` after repeated identical
non-mutating `read`/`grep` (including failed calls) or non-mutating/failed `save`
(`changed: false` / schema validation error) calls with no intervening mutating `save`,
and registering a single `save` tool (excluding `bash`, `find`, `ls`, `write`, and
`edit`). The `save` tool accepts field-name items (`value` with optional `sources`,
`append`, or declarative `range` block expansions with single-pass structural
bare-join, full-block `through`, continuation-prefix cut, language-agnostic
merged-URL/DOI, and `number='prefix'` guards plus `through`/`whole`/`cuts`/`keepWhole`
controls expanded by FREE into ordinary canonical `@...` / `@N[a:b]` pointers in
`piProgress["state"]`) compiled through `ArticleCompiler` (deterministic sequential
per-item semantics with a provably equivalent disjoint-top-level-field single-pass fast
path, legacy checkpoint compatibility on `restore`, and explicit `changed` mutation
reporting), `ValueMarkPlacer` caching only successful `value_mark.place_links`
placements across mid-run publishes (retrying transient scan-deadline or PDF misses),
and atomic persistence in PostgreSQL before returning compact outcomes (with top-level
array last-item tail anchors for pointer and single-source wrapped entries). Following
the Phase B evaluation, `save`-tool delivery was retained over
`extraction.json` file editing, the temporary `KEI_PI_DELIVERY` switch was removed,
and the experimental duplicate-read observation masking hook was retired in favor of
stock Pi compaction. Neither RPC nor `pi-durable` is used.

DBOS 3.1 owns workflow identity, queues, step checkpoints and recovery. A recovered
step may repeat an inference. FREE compiles validated leaf values and saves compacted
raw input state (`piProgress["state"]`) in PostgreSQL atomically with the retained
snapshot values before acknowledging mutating `save` calls in `run_article`'s
`kind == "tool"` branch (when `batch.changed` is true, calling `publish(final=False)`)
and on finalization on their own paths. In `run_article`'s `kind == "boundary"` branch,
a turn boundary merges current session pages with prior `pagesOpened` in memory via
`update_opened_files` (so a second immediate Pause never erases prior page history) and
performs heartbeat checks, calling `publish(final=False)` conditionally when
`stop and pages_changed`; in the `kind == "done"` branch, Node session telemetry
(`tokens`, `assistantMessages`, `toolCalls`, `compactions`, `retries` from
`session.getSessionStats()` and session events) is persisted in
`piProgress["telemetry"]`, and `stop_reason == "boundary"` calls `publish(final=False)`
unconditionally before returning `None`. On Pause/Retry/Resume, FREE starts a fresh Pi
session seeded with the saved state (restored via `ArticleCompiler.restore` without
dropping previously accepted legacy unanchored `verbatim-string` checkpoints) and prior
`pagesOpened` summary from PostgreSQL rather than replaying an earlier `.jsonl`
journal. Each start writes one journal under `run_dir/.pi/<extraction>/<selection>/`;
the worker's lease and epoch fence every application write.

Pause and Stop drain the current turn: on `turn_end`, the extension exchanges a
`boundary` frame with Python, and on `stop` disables auto-compaction and auto-retry
before calling `ctx.abort()` synchronously. Natural completion (`stop`/`length`)
publishes the final snapshot with unsaved/`null` fields treated as absent, unless zero
pages were opened and nothing was saved (treated as a failed attempt). `pagesOpened`
and `totalPages` are recorded in `piProgress` diagnostics without a coverage gate
blocking completion. Latest compatible researcher guidance comes from the existing
correction history (`read_guidance`) once at session start and is injected into
`systemPrompt` (`systemPromptOverride`), never via `transformContext`; examples never
provide target facts or target Evidence.

For per-call timeouts (Choice 3), Pi Article removes FREE's custom timeout control
(`KEI_EXTRACT_TIMEOUT` remains on FREE's reference extraction calls) and relies on
Node.js/undici's fixed 300-second HTTP idle limit (`headersTimeout` / `bodyTimeout`)
plus Pi's built-in retries, because Pi 1.7.0's `timeoutMs` maps to the OpenAI SDK's
fetch-header timer (cleared once response headers arrive, rather than enforcing a
streaming body-inactivity deadline) and `configureHttpDispatcher` is not exported.

## FREE's remaining domain responsibility

The system prompt presents the full schema by field name (with `schema.notes`, never
UUIDs or pagination), a workspace outline (file count, page span, per-file block
ranges, sizes, up to 50 heading-to-body block spans with an explicit omission notice
when capped, and non-furniture block-label summaries), Pi's isolated pointer-first
value grammar (`@N`, `@N..M`, `@N|exact`, `@N|prefix|`, `@N..M||suffix`,
`@N..M|first|last`, deterministic code-point offsets `@N[a:b]`/`@N[a:]..M[:b]`,
`@N/r{row}_c{col}`, `{"value": literal, "sources": [...]}`, `{left, right}` calculation
operands when the schema declares calculations, and `null`/omitted = unsaved; quoted
non-enum `verbatim-string` fields accept `@...` pointers or
`{"value": "<exact substring>", "sources": ["@N", ...]}` grounded uniquely via
`SourceTools.resolve_exact` to exact verbatim character spans inside the cited
block(s)/table cells/gridless tables while rejecting unanchored, non-verbatim, or
ambiguous literals and joining multi-block spans with `\n`, whereas plain `string`
fields materialize multi-block spans via `locate.printed` matching reference extraction
while preserving `location.spans` on segment-precision inputs and `verbatim=True`;
coarse multi-block inputs keep `context` and input precision, and
`valueSource: "document"` fields follow the contextual/document-field path), `save`
delivery modes (`value`, `append`, `range`), document-wide cross-file outline
heading-to-body spans with outline-direct section saving, researcher examples, and a
concise absent-field stop rule. FREE compiles each record via `ArticleCompiler` and
pure per-leaf `compile_record` reusing `SourceTools` and reference materialization
primitives (leaving shared `source_batch.select_pointer` untouched for reference
Article and Catalog readers), enforcing `require_storable`, compacting list indices on
restore, evaluating calculations, and assembling snapshots through its retained-value
and export primitives. There is no custom `outline`, `search`, `read`, `status`,
`propose`, or `finish` tool, no `occurrenceSources` / append-only candidate bag, and no
read-budget enforcement. A numeric calculation alone does not establish semantic
support; a model synthesis is still a reading for Review, not an independently verified
fact.

Pi has no shell, `find`, `ls`, `write`, or `edit` tools, operator resource discovery,
login or researcher credentials. Its only model is the deployment's selected
instruction model with `temperature: 0`, `chat_template_kwargs: { enable_thinking: false }`,
`parallel_tool_calls: false`, and `compat.maxTokensField: "max_tokens"` (requiring
`--enable-auto-tool-choice --tool-call-parser qwen3_coder` on vLLM). The experiment no
longer attests a serving container, runs a tokenizer broker, reserves a second global
token budget, or promises one physical HTTP request per logical generation. Deployment
availability and provider errors remain visible as an incomplete or failed attempt
with saved values available for Review and Retry.

## Existing data and production histories

The opt-in pilot still admits only an initial document-scoped Article. Studio continues
to admit the reference Article and Catalog methods. They keep their existing production
execution path; the DBOS patch marker preserves their old step order during recovery.
Changing those product methods is a separate verified replacement, not a consequence of
deleting the Pi prototype.

Retired Pi v1 (`pi_session`, `pi_turn_capture`, `legacy_proposals`, `version: 1`) and
v2 (`version: 2` custom-protocol pins) fail closed cleanly across contract validation
and runtime dispatch with no compatibility shim. Pi Article selections use
`version: 3`, defaulting to `{ "version": 3, "sdk": "1.7.0", "contextTokens": 32768 }`
(with stored-settings validators admitting positive integers and `session.ts` requiring
`contextTokens >= 8`).
