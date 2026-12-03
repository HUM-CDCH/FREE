# 0050. Pi Article turns use Extraction call captures

Proposed for the experimental Article method, 2026-12-03.

A Pi tool call can produce a candidate just before its worker dies. Recovery must preserve the candidate, its Evidence and the input to the next model call. DBOS already owns attempts, and PostgreSQL already owns Producing Input Selections, call checkpoints and result snapshots. The experimental method uses these authorities throughout the turn. [ADR 0017](0017-durable-extraction-control-and-call-checkpoints.md)

The Python planning step starts Pi with the selected model, explicit FREE tools and a session reconstructed by Pi's SessionManager. At a provider boundary the planner persists the transcript and finalizes the exact model request. It returns control to the workflow so the ordinary DBOS capture child can reserve budget, send the request and commit the response. A new planning process restores the transcript and passes that response back to Pi. This costs a Node startup per planning round and allows the workflow to drain a call at Pause.

The identity of a tool result includes its producing capture and Pi tool call ID. The service verifies the name and arguments against the committed response. Python resolves half-open Unicode code point intervals in the pinned canonical text. Its existing retained-value compiler publishes provisional and final values using the same stable field and record identities that Review Decisions and export consume.

The experiment admits a fresh document-scoped Article using a guarded database fixture. It transfers the tool loop and session reconstruction to Pi. FREE retains coverage, budget, publication and review ownership. Studio continues to admit the reference Article method. Admitting the experimental method in Studio requires a separate promotion decision. [ADR 0045](0045-an-article-runs-one-method.md)

The vLLM pilot uses an SSH loopback forward to the assigned inference host. It checks the immutable model revision, serving image, launch arguments and tokenizer files before sending a generation. The deployment's tokenizer counts the serialized chat and tool definitions. FREE records the resulting budget and compares the reported prompt usage after inference. The operator keeps that deployment and the admitted runner available while the Extraction can resume. A resource mismatch halts progress.

Pi runs in a native checkout with the locked Python and Node dependencies. This pilot covers document-level, directly quoted string, integer, number and Boolean fields. A grounded proposal refers to a canonical span. Conflicts preserve their alternatives and each grounded alternative's Evidence. Pause and Stop publish committed proposals before acknowledgement. Retry and compaction enter the same capture ledger and consume the same budget as ordinary turns.
