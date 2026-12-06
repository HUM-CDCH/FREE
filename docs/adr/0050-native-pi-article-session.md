# 0050. A native Pi session reads an Article

Status: Accepted — experimental Article method, revised 2026-12-06.

## Decision

FREE needs durable values and researcher decisions, not a byte-identical repetition
of model inference. Pi 1.7.0 owns the model provider, agent loop, built-in
workspace reading (`read`/`grep` backed by system `rg` with `PI_OFFLINE=1`),
append-only JSONL session, built-in retry (`maxRetries: 2`), and 32K compaction
(`maxTokens = min(provider, context // 8)`, `reserveTokens = maxTokens + 5120`,
`keepRecentTokens = context // 8`). One Node 24 process lives for one DBOS
attempt step, creating a fresh session (`SessionManager.create`) per start
without reopening earlier `.jsonl` journals, repairing orphan tool calls,
holding `flock` locks, or overriding `session.agent.*` hooks.

FREE packs `source_batch.render_block` passages into consecutive-page text files
(`pages-NNN-MMM.txt`, ~10 KB soft cap without splitting a page) inside an
isolated temporary workspace `<tmp>/work` outside any checkout and distinct from
the journal folder. Pi uses `DefaultResourceLoader` (`noSkills`, `noContextFiles`,
`noExtensions`) with an inline extension confining `read` and `grep` to `<tmp>/work`
and registering a single `save` tool (excluding `bash`, `find`, `ls`, `write`, and
`edit`). The `save` tool accepts field-name items with partial-batch validation
and persistence in PostgreSQL before returning per-item outcomes. Following the
Phase B evaluation on `baratheon`, `save`-tool delivery was retained over
`extraction.json` file editing and the temporary `KEI_PI_DELIVERY` switch was
removed. Neither RPC nor `pi-durable` is used.

DBOS 3.1 owns workflow identity, queues, step checkpoints and recovery. A recovered
step may repeat an inference. FREE compiles validated leaf values and saves
compacted raw input state (`piProgress["state"]`) in PostgreSQL atomically with
the retained snapshot values before acknowledging mutating saves or at turn
boundaries. On Pause/Retry/Resume, FREE starts a fresh Pi session seeded with
the saved state from PostgreSQL rather than replaying an earlier `.jsonl` journal.
Each start writes one journal under `run_dir/.pi/<extraction>/<selection>/`; the
worker's lease and epoch fence every application write.

Pause and Stop drain the current turn: on `turn_end`, the extension exchanges a
`boundary` frame with Python, and on `stop` disables auto-compaction and
auto-retry before calling `ctx.abort()` synchronously. Natural completion
(`stop`/`length`) publishes the final snapshot with unsaved/`null` fields treated
as absent, unless zero pages were opened and nothing was saved (treated as a
failed attempt). `pagesOpened` and `totalPages` are recorded in `piProgress` diagnostics without
a coverage gate blocking completion. Latest compatible researcher guidance comes
from the existing correction history (`read_guidance`) once at session start and
is injected into `systemPrompt` (`systemPromptOverride`), never via
`transformContext`; examples never provide target facts or target Evidence.

For per-call timeouts (Choice 3), Pi Article removes FREE's custom timeout
control (`KEI_EXTRACT_TIMEOUT` remains on FREE's reference extraction calls) and
relies on Node.js/undici's fixed 300-second HTTP idle limit (`headersTimeout` /
`bodyTimeout`) plus Pi's built-in retries, because Pi 1.7.0's `timeoutMs` is a
total per-request timeout rather than a streaming idle limit and
`configureHttpDispatcher` is not exported.

## FREE's remaining domain responsibility

The system prompt presents the full schema by field name (with `schema.notes`,
never UUIDs or pagination), workspace file list, reference value grammar (`@N`,
`@N..M`, `@N|exact`, `@N..M|first|last`, `@N/rC_cR`, `{"value": literal, "sources": [...]}`,
unanchored literals, `{left, right}` calculation operands, and `null`/omitted =
unsaved), researcher examples, and stop rule. FREE compiles each record via a
pure per-leaf `compile_record` function reusing reference reader primitives,
enforcing `require_storable`, compacting list indices on restore, evaluating
calculations, and assembling snapshots through its retained-value and export
primitives. There is no custom `outline`, `search`, `read`, `status`, `propose`,
or `finish` tool, no `occurrenceSources` / append-only candidate bag, and no
read-budget enforcement. A numeric calculation alone does not establish semantic
support; a model synthesis is still a reading for Review, not an independently
verified fact.

Pi has no shell, `find`, `ls`, `write`, or `edit` tools, operator resource
discovery, login or researcher credentials. Its only model is the deployment's
selected instruction
model with `temperature: 0`, `chat_template_kwargs: { enable_thinking: false }`,
`parallel_tool_calls: false`, and `compat.maxTokensField: "max_tokens"` (requiring
`--enable-auto-tool-choice --tool-call-parser qwen3_coder` on vLLM). The
experiment no longer attests a serving container, runs a tokenizer broker,
reserves a second global token budget, or promises one physical HTTP request per
logical generation. Deployment availability and provider errors remain visible
as an incomplete or failed attempt with saved values available for Review and Retry.

## Existing data and production histories

The opt-in pilot still admits only an initial document-scoped Article. Studio
continues to admit the reference Article and Catalog methods. They keep their
existing production execution path; the DBOS patch marker preserves their old step
order during recovery. Changing those product methods is a separate verified
replacement, not a consequence of deleting the Pi prototype.

Retired Pi v1 (`pi_session`, `pi_turn_capture`, `legacy_proposals`, `version: 1`)
and v2 (`version: 2` custom-protocol pins) fail closed cleanly across contract
validation and runtime dispatch with no compatibility shim. Pi Article
selections use `version: 3`, recording `{ "version": 3, "sdk": "1.7.0", "contextTokens": 32768 }`.
