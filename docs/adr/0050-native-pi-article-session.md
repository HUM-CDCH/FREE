# 0050. A native Pi session reads an Article

Proposed for the experimental Article method, revised 2026-12-04.

## Decision

FREE needs durable values and researcher decisions, not a byte-identical repetition
of model inference. Pi 1.7.0 owns the model provider, agent loop, tool dispatch,
JSONL session, retry and compaction. One Node process lives for one DBOS attempt
step. It opens the selection's native journal on recovery. FREE does not rebuild
the transcript or intercept and replay provider HTTP requests.

The Python step exposes FREE's canonical source tools and domain proposals over a
small local JSON-lines boundary. Keeping these tools beside SourceTools, the
schema validator and the retained-value compiler avoids porting those existing
primitives to TypeScript. RPC would add a second protocol adapter. `pi-durable`
would add another durable scheduler beside DBOS. Neither is used.

DBOS 3.1 owns workflow identity, queues, step checkpoints and recovery. A recovered
step may repeat an inference. FREE saves accepted candidates and reading progress
in the existing snapshot metadata, atomically with the retained values, before
acknowledging a mutating tool. Publication uses the existing value identities and
researcher-decision rules. Repeated inference must not duplicate an application
value or erase a saved correction. Pi's journal and PostgreSQL are not one atomic
transaction; recovery starts from the committed domain state and Pi repairs an
interrupted tool exchange in its own history.

Each selection has one journal under its admitted run. A filesystem lock protects
that journal from concurrent local writers, including an expired worker still
waiting on inference. Source runs and journals require the same durable filesystem
and its working POSIX locks. Losing this storage is not covered by database-only
recovery. The Node runner aborts when its host pipe closes. The worker's lease and
epoch still fence every application write.

Pause and Stop drain the admitted assistant turn and its tools. The worker saves
progress before acknowledgement. Partial and failed finishes preserve candidates,
coverage and unresolved refusals for Retry. Only an accepted complete finish
claims completion. A proposal refused by Pi's native argument validator reaches
FREE before a later finish in the same tool batch, so it cannot become a false
absence. Latest compatible researcher guidance comes from the existing correction
history through one restricted routine; a later withdrawn correction stops being
current guidance. The native context hook injects current examples for a request;
they never enter the journal or compaction. Provider hooks enforce inactivity
timeouts for chat and compaction without imposing a total turn deadline. Examples
never provide target facts or target Evidence.

## FREE's remaining domain responsibility

The model submits a batch of paths containing field IDs and numeric list positions,
with inline canonical span selectors. There is no separate anchor tool or persisted
handle registry. Equal row labels at distinct printings retain their multiplicity.
FREE materializes canonical spans, derives literal typed values where possible,
checks calculations, preserves competing readings and distinct list occurrences,
and assembles the JSON through its retained-value and export primitives. A numeric
calculation alone does not establish semantic support. A model synthesis is still
a reading for Review, not an independently verified fact. Coverage and list closure
are reader assessments; recall requires independent reference data.

Pi has no shell or file tools, operator resource discovery, login or researcher
credentials. Its only model is the deployment's selected instruction model. Native
OpenAI-compatible providers handle vLLM and Ollama. The experiment no longer
attests a serving container, runs a tokenizer broker, reserves a second global
token budget, or promises one physical HTTP request per logical generation.
Deployment availability and provider errors remain visible as an incomplete or
failed attempt with saved values available for Review and Retry.

## Existing data and production histories

The opt-in pilot still admits only an initial document-scoped Article. Studio
continues to admit the reference Article and Catalog methods. They keep their
existing production execution path; the DBOS patch marker preserves their old step
order during recovery. Changing those product methods is a separate verified
replacement, not a consequence of deleting the Pi prototype.

Version 1 Pi selections remain readable. Further inference uses native session v2,
identified by `piProgress.runtime` in the snapshot; retired version 1 resource and
budget fields describe the old admission, not a new inference attestation. Previously committed proposal receipts
can be imported through the existing restricted routine and shared publisher;
they retain historical capture provenance. The forward migration makes that routine
read-only; drain retired experimental Pi workers before applying it. Old transcripts, captures, applied
migrations, snapshots and corrections are not deleted or rewritten. New version 2
selections record only the SDK and serving context needed by the native session.
No compatibility execution of the retired experimental HTTP broker is retained.
