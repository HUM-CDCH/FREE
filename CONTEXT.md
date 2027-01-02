# FREE Context

FREE supports document extraction and evaluation for humanities research. In this context, researchers work from source text, extract information with an explicit Extraction Schema, and keep source-backed evidence that guards against hallucinated results.

## Language

**FREE**:
The product context for document extraction and evaluation in humanities research.
_Avoid_: app, system

**Humanities Researcher**:
A person using FREE to study source documents and decide which information should be extracted from them.
_Avoid_: user, analyst

**Researcher Account**:
The authenticated identity of one Humanities Researcher and the required owner of each of that researcher's Project Contexts.
_Avoid_: user, member

**Source Document**:
A document, uploaded as a PDF, that contains the original material a researcher works from.
_Avoid_: file, PDF, upload

**Source Ingestion**:
One attempt to turn a document a Humanities Researcher provides into a Source Document: queued, then parsing, then a Source Document or a failure the researcher can dismiss. Studio holds it from admission, so it outlives the page that started it.
_Avoid_: upload job, parse job

**Project Context**:
The research aggregate owned by exactly one Researcher Account. It contains zero or more Source Documents, Schema Suggestions, Extraction Schemas, Extractions, and Extraction Results; every descendant inherits ownership through this aggregate.
_Avoid_: research context, workspace when referring to one Project Context

**Project**:
The concise researcher-facing name for a Project Context. It denotes the same research aggregate, not a separate kind of object.
_Avoid_: research context

**Project Chat**:
A Project Context's one conversation, which leads its guided workflow: messages, a guided step's answers, and each turn to another of its Source Documents. It is kept with the Project Context and outlives the page that showed it ([ADR 0028](docs/adr/0028-the-project-chat-is-kept-with-the-project.md)); the researcher may clear it as a whole, apart from the template ([ADR 0029](docs/adr/0029-the-researcher-clears-the-project-chat.md)). The model reads its latest part beside the open Source Document only.
_Avoid_: schema chat when the whole conversation is meant, chat history when the kept conversation is meant

**Research Workspace**:
The authenticated area of FREE in which a Humanities Researcher works across Project Contexts and shared capabilities. It is not itself a Project Context and owns no research state.
_Avoid_: Project Context when the whole authenticated area is meant

**Annotation**:
A researcher-created mark on a Source Document that identifies source text as relevant. Creating Annotations is temporarily disabled; existing ones are read-only, and neither Schema Suggestion nor Extraction reads them.
_Avoid_: passage, highlight, selection

**Annotation Set**:
A collection of Annotations from a single Source Document; read-only, like its Annotations.
_Avoid_: batch, selection set, training set

**Source Context**:
Source material from a single Source Document that FREE may consider when proposing schemas or producing extraction results.
_Avoid_: annotation text, surrounding text, document context, full context

**Extraction Strategy**:
How FREE applies an Extraction Schema to Source Context: Article or Catalog. The researcher selects it, and the selection is saved with the Schema Revision as its Record Scope, so every Extraction on that revision uses it.
_Avoid_: document type, extraction mode, profile

**Article Extraction Strategy**:
An Extraction Strategy with one document-level object (Record Scope `document`), which may contain arrays. The [PDF reader](docs/adr/0050-vision-first-extraction-and-box-evidence.md) combines readings in page order. Lists preserve occurrences unless the list explicitly declares `uniqueItems: true` to combine equivalent whole items. Scalar readings it cannot reconcile stay a Value Disagreement. Derived answers require independently checked premises. Earlier text methods retain their original semantics on replay.
_Avoid_: article mode, narrative mode, direct extraction

**Catalog Extraction Strategy**:
An Extraction Strategy whose result is a collection of record objects (Record Scope `records`), each of which may contain arrays. The [PDF reader](docs/adr/0050-vision-first-extraction-and-box-evidence.md) reads records and document fields together. An empty collection is valid. A declared `recordIdentity` can reconcile non-adjacent occurrences with the same identifier. Case and spacing differences do not split a record. Punctuation inside a code is significant. The first occurrence supplies the spelling and position.
_Avoid_: catalog mode, hierarchical extraction, schema-guided extraction

**Record Scope**:
The authoritative declaration, saved with a Schema Revision, of what one Extraction result is: `document` (one object per Source Document: Article) or `records` (a collection of records: Catalog). It is set only through the Article/Catalog selection, never inferred from array fields or model output, and checked when an Extraction is admitted and when its result is accepted (a `document` result has exactly one root). A Schema Revision without one cannot be extracted until the researcher chooses. The chat asks for it before the first template, so Schema Suggestion is asked for that scope and the first revision is saved with it (ADR 0038).
_Avoid_: cardinality, extraction mode, document type

**Schema Suggestion**:
A proposed Extraction Schema for researcher review, built from a whole Source Document (read in windows) and the researcher's optional instruction. A Batch Schema Suggestion keeps the fields shared by the selected Source Documents. A project spreadsheet's columns can also seed one. Saving a settled result creates an ordinary Extraction Schema for review, editing and extraction. A retry of the same suggestion reuses the saved schema if the result is equivalent apart from field IDs. A different result creates another schema. The suggestion records the origin of the result.
_Avoid_: extraction suggestion, recommendation, prediction, candidate

**Field**:
A structured value or attribute that can appear in an extraction schema.
_Avoid_: property, column, metadata

**Extraction Schema**:
A structure that belongs to exactly one Project Context: a record description and the Fields FREE should extract. Every Extraction applies one of its Schema Revisions, which keeps extraction precise and repeatable. Saving a schema, whether written, suggested or imported, does not approve it; the researcher's approval for runs beyond a pilot is the stabilisation of one Schema Revision. At most one top-level non-boolean scalar record field (without `valueSource`) may declare `recordIdentity: true` so Catalog discovery reconciles non-adjacent repeated occurrences of the same record ([ADR 0048](docs/adr/0048-schema-declared-record-identity-reconciles-catalog-discovery.md)).
Studio's interface calls it a *template* (and a Schema Revision a template revision, Schema Suggestion a template suggestion) so the word explains itself to researchers, as the Model Configuration page calls the Interaction Route the *Assistant model*; code, contracts, the API and these documents keep the Extraction Schema terms. Exports keep their column names.
_Avoid_ (in code and documents): template, which there names NuExtract's own template; extraction target, target list

**Schema Revision**:
An immutable, ordered version of an Extraction Schema.
_Avoid_: schema version, history entry, snapshot

**Current Schema Revision**:
The latest durable Schema Revision of an Extraction Schema and the basis for new edits and Extractions.
_Avoid_: active version, current schema, head

**Historical Schema Revision**:
A Schema Revision earlier than the Current Schema Revision.
_Avoid_: old version, history entry

**Historical Preview**:
A read-only view of a Historical Schema Revision that does not replace or alter the Current Schema Revision.
_Avoid_: restore, rollback, checkout

**Extraction**:
A researcher-visible operation that applies an Extraction Schema to Source Context from its Source Document to produce extracted values. A durable interactive Extraction retains its identity through Pause, Resume and Retry; completed work and researcher decisions remain saved.
_Avoid_: schema, suggestion

**Producing Input Selection**:
The schema revision, Extraction Method and resolved settings associated with particular values within a durable interactive Extraction. Adopting revised inputs creates another immutable selection; earlier values retain their producing selection. A method-version migration can update its executable method pins; saved plans and snapshots retain the historical execution records ([ADR 0015](docs/adr/0015-extraction-method-pinned-at-admission.md)).
_Avoid_: current schema, mutable run settings

**Batch Extraction**:
A researcher-initiated operation that applies one Current Schema Revision and one Extraction Strategy to a selected set of Source Documents, creating a separate Extraction and Extraction Result for each Source Document. Admission pins the Schema Revision Run saved and each Source Document's current Source Representation, whatever a Schema Suggestion was generated from. Repeating an equal selection reopens the most recent matching Batch Extraction, including one explicitly run again. Reprocessing does not change those pins. Run again creates a fresh set of Extractions using the current Source Representations. Separate Batch Extractions can share Source Documents.
_Avoid_: annotation set, combined extraction, project-wide extraction

**Extraction Result**:
A source-grounded value or set of values produced by an extraction and linked to
validated evidence. Durable interactive Extractions also retain structurally valid provisional or ungrounded values with an explicit Evidence status; researcher corrections remain independent of that status.
_Avoid_: extraction, output, response

**Review Decision**:
A researcher's choice to approve, edit, or reject a schema suggestion or
extraction result. For an Extraction it is a revisioned correction of one saved
value, bound to that value's stable identity and producing type, and saved in a
numbered Decision Version of its Project. Within a table, a researcher can
approve one cell, or edit it to their own value (ADR 0049). The cell's path
identifies the occurrence reviewed in the
named result snapshot. A whole-value decision alone gives no evidence about
which cells the researcher examined. The chat may propose edits and
rejections of values the researcher names, checked against their fields; only
the researcher's Save makes them decisions (ADR 0035). What the template cannot
hold becomes a proposed template change, applied and run in one choice of the
researcher's (ADR 0037). A value the extraction
found nothing for takes one decision only: an edit that fills it in, which can
be undone; it is never approved or rejected, and review does not wait on it
(ADR 0036).
_Avoid_: status, vote, review draft

**Value Disagreement**:
A saved value with distinct readings of the same field or a scalar nested
in its objects, outside lists. The PDF reader keeps conflicting readings
from different windows or fragments for Review (ADR 0050). For historical
Article selections the model first tries to settle each such place
(ADR 0019). Any disagreement it leaves unresolved remains available.
FREE leaves that place empty and keeps each distinct reading as an alternative,
with where it was read; it picks none and marks them not checked. Approving it
means choosing one alternative per place; an edit or a rejection also decides
it. A choice or a rejection holds while the value and its readings stay the
same; when they change, the value is to be checked again.
_Avoid_: conflict, contested value, merge conflict, candidate, unresolved

**Decision Version**:
The numbered version of a Project's corrections: saving a correction raises it
by one, and earlier corrections stay. A Finalized Review names one beside a
result snapshot. Active edits the researcher keeps in use guide later
Extractions when they fit the target schema; an edit that does not fit stays
saved but is not sent. In code the counter is `FeedbackHead.version`, which
each correction and finalization records as `feedbackVersion`;
`/api/project-contexts/:id/feedback` lists the corrections.
_Avoid_: feedback set, correction set

**Finalized Review**:
A researcher's explicit finalization of one named pair: an Extraction's result
snapshot version and its Project's Decision Version. It is refused until every
saved value of that snapshot has an approve, edit or reject decision as of that
Decision Version. It never finalizes implicitly, never freezes later work, and
a deliberately older pair may be finalized when it is clearly named. "Latest
reviewed" opens the most recently finalized pair. Studio offers it as *Mark as
reviewed*: the results stay shown and editable, and the marked pair opens from
History in read-only mode. Every Extraction retains its own editable live
results, even after another run with the same Schema Revision. Since the
Decision Version is the Project's, a later cut of the same
snapshot still counts as reviewed while this Extraction's decisions are the ones
the review named (its decision digest); once one changes, the results are
*changed after review* and are to be marked again (ADR 0039).
_Avoid_: saved review, accepted result

**Evidence**:
Source material linked to an exact location in a source document and kept to show
that a schema suggestion, extraction result, or review decision is grounded
rather than invented.
_Avoid_: citation, source, provenance, annotation text

**Evidence Anchor**:
A location in a source document to which Evidence is linked. A text anchor identifies source text or a table cell. The [PDF reader](docs/adr/0050-vision-first-extraction-and-box-evidence.md) creates `kind: "box"` anchors with a physical page and ordered boxes in displayed PDF points, computed from visible PDF or OCR words. A page reference without a verified location leaves the value visibly ungrounded.
_Avoid_: citation anchor, model reference, highlight

**Model Connection**:
A Researcher Account's description of how FREE can reach a model provider: a hosted provider with the researcher's own key, or the researcher's own Ollama, vLLM or OpenAI-compatible server. Its key stays in the researcher's browser. A *deployment connection* is one the deployment runs or enables — its vLLM servers, and the Codex CLI and Claude Code providers on the server's own login: read-only, described by the environment rather than saved, and usable by every researcher.
_Avoid_: provider configuration, endpoint, account

**Capability Route**:
A Researcher Account's choice of Model Connection and model for a related family of FREE model work. A Project Context uses its owner's routes. A route left unset runs on a default: the Interaction Route on the deployment's instruction model, when the deployment serves one, and the Schema Suggestion Route on the Interaction Route.
_Avoid_: task route, model setting, project model

**Schema Suggestion Route**:
The Capability Route for generating an Extraction Schema and proposing changes to it. When its connection is vLLM and its model is NuExtract, these operations use NuExtract's native template protocol. The route follows the Interaction Route when left unset. Extraction has its own field and reasoning model choices.
_Avoid_: extraction route, extraction model, ext route

**Extraction Model Choice**:
A Researcher Account's choice of the Parsing Service's extraction models by role. For PDF reading the *field model* reads values from pages and the *reasoning model* independently checks derived answers. Both must accept page images. A role left unchosen uses the deployment's default. Historical readers retain their original division of work. The choice is separate from Capability Routes and names no Model Connection. Desktop uses its selected destinations directly.
_Avoid_: extraction model, extraction route, model setting

**Extraction Method Settings**:
The versioned settings that specify how a strategy reads its source. New single and batch Extractions pin `reader: "vision-v1"` for either strategy. Advanced text-reader settings remain part of historical selections. They cannot change the reader for a new Extraction. Evidence policies belong to the Extraction Schema.
_Avoid_: preset, profile, pipeline configuration, advanced extraction

**Extraction Method**:
What one Extraction is admitted with and pinned to, comprising its Extraction Strategy, Extraction Model Choice and Extraction Method Settings. Its reader stays fixed through Resume and Change inputs. Extraction details distinguish the selected method from execution records kept in plans and Snapshots.
_Avoid_: current settings, configuration, method profile

**Unified Catalog Method**:
The historical text method for Catalog. It discovers entries in canonical text, assigns each nonblank source range a disposition, then reads each record in context. Defaults version 12 and the entry version identify its behaviour. Existing selections keep their discovery rules, quoted readings, document links, child records and Evidence on replay.
_Avoid_: generic Catalog, recipe Catalog, model discovery

**Ingestion Model Choice**:
A Researcher Account's optional choice of OCR and layout models for service ingestion. New ingestions and reprocessing pin the choice. With the ordinary PDF settings the service uses the local page index. Explicit model choices request transcription. Existing revisions keep their original representation. The choice names no Model Connection.
_Avoid_: OCR setting, parser model

**Interaction Route**:
The Capability Route for understanding document chat messages, answering questions about the document and proposing corrections to results. The Model Configuration page calls it the *Assistant model*. An instruction to edit or generate the Extraction Schema is carried out by the Schema Suggestion Route.
_Avoid_: chat model, chat route

**Model Attribution**:
A sanitized snapshot of the Model Connection, model, and execution profile used
for a specific piece of model work. Extractions record it. Interactive model
work — generated schemas and schema edit proposals — records none, so a
recovered or replayed result never gains an attribution reconstructed from
today's routes. It never contains credentials and does not replace
source-backed Evidence.
_Avoid_: model provenance, current model, evidence
