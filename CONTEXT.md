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
An Extraction Strategy whose result is exactly one document-level object (Record Scope `document`), which may contain arrays. Its values are gathered from the complete canonical Source Context, in separate parts when the whole source does not fit one model call; a model call then settles each place to the document's own reading and keeps the list items that belong to the document, and readings it cannot settle stay a Value Disagreement.
_Avoid_: article mode, narrative mode, direct extraction

**Catalog Extraction Strategy**:
An Extraction Strategy whose result is a collection of record objects (Record Scope `records`), each of which may contain arrays. It discovers the repeated records in canonical Source Context, extracts each separately, and combines them under the result's records collection; an empty collection is a valid result. Unified is the only Catalog method. When a top-level record field declares `recordIdentity: true`, non-adjacent repeated occurrences sharing that identifier merge into the first entry seen ([ADR 0048](docs/adr/0048-schema-declared-record-identity-reconciles-catalog-discovery.md)).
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
A researcher-initiated operation that applies one Current Schema Revision and one Extraction Strategy to a selected set of Source Documents, creating a separate Extraction and Extraction Result for each Source Document. Admission pins the Schema Revision Run saved and each Source Document's current Source Representation, whatever a Schema Suggestion was generated from.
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
A saved value whose readings in separate parts of the source differ at one
place, and that resolution did not settle: the field itself or a value nested
in its objects, never inside a list. When an Article is read in parts, the model
first settles each such place with a reading or none (ADR 0019). A place stays a
Value Disagreement when the model leaves it unsure, when it answers none without
having been shown the source of every reading, or when the resolution failed.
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
History. Since the Decision Version is the Project's, a later cut of the same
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
An exact location in a source document to which evidence is linked, identifying
source text or a table cell without requiring visual geometry.
_Avoid_: citation anchor, model reference, highlight

**Model Connection**:
A Researcher Account's description of how FREE can reach a model provider: a hosted provider with the researcher's own key, or the researcher's own Ollama, vLLM or OpenAI-compatible server. Its key stays in the researcher's browser. A *deployment connection* is one the deployment runs or enables — its vLLM servers, and the Codex CLI and Claude Code providers on the server's own login: read-only, described by the environment rather than saved, and usable by every researcher.
_Avoid_: provider configuration, endpoint, account

**Capability Route**:
A Researcher Account's choice of Model Connection and model for a related family of FREE model work. A Project Context uses its owner's routes. A route left unset runs on a default: the Interaction Route on the deployment's instruction model, when the deployment serves one, and the Schema Suggestion Route on the Interaction Route.
_Avoid_: task route, model setting, project model

**Schema Suggestion Route**:
The Capability Route used for Schema Suggestion, including the edit proposals of the schema chat and, unless it is NuExtract, reading what each chat message asks for, answering its questions and proposing its corrections to results (ADR 0034, ADR 0035). It uses the *NuExtract protocol* — NuExtract's own template generation, driven through its chat template — exactly when its connection is vLLM and its model is NuExtract; nothing stores or selects the protocol. Left unset, it follows the Interaction Route. It does not run Extraction, which runs in the Parsing Service.
_Avoid_: extraction route, extraction model, ext route

**Extraction Model Choice**:
A Researcher Account's choice of the Parsing Service's extraction models by role: the *field model* reads values off the source for the Extraction Schema, and the *reasoning model* decides over labelled source text (where records start, which passage grounds a value, which competing candidate is right). A role left unchosen uses the deployment's default; the choice is not a Capability Route and names no Model Connection.
_Avoid_: extraction model, extraction route, model setting

**Extraction Method Settings**:
A Researcher Account's saved choices, per Extraction Strategy, of how future Extractions run, set on the Model Configuration page's Advanced tab. Unset settings use the service defaults. Studio explicitly records the shared Article default that the Parsing Service uses when Article settings are omitted: the whole source, with large checks in windows. They never edit an Extraction Schema: whether verification follows the schema's evidence policies is a setting, the policies are the schema's.
_Avoid_: preset, profile, pipeline configuration, advanced extraction

**Extraction Method**:
What one Extraction is admitted with and pinned to: its Extraction Strategy, Extraction Model Choice and the applicable Extraction Method Settings, including the unified Catalog's defaults version; an Article Extraction recorded without settings ran the whole source. A producing input selection's method stays fixed during execution, apart from explicit version migrations. Extraction details distinguish stored settings from the historical execution records kept in plans and snapshots.
_Avoid_: current settings, configuration, method profile

**Unified Catalog Method**:
The sole, versioned method for single and batch Catalog Extractions: it discovers records over the complete admitted source and gives every nonblank source range a disposition. Only defaults version 12 is admitted; the number is the run's provenance, never a switch. Each value is read once: code links Evidence when it locates the value in the record's own text, or a supporting passage for a field that allows one. A record field with a typed reading and an unmatched value or quote remains available for review. A located quote that does not print that value can supply supporting Evidence. With the lexical document pin, a settled top-level quoted document scalar can have Evidence when the source prints it. Missing or unlocated document quotes leave only a diagnostic candidate. A field whose policy takes no Evidence has none. A value inherited from a heading requires an independent reading that agrees with the candidate and checks intervening source for supersession. Evidence retains the record context separately from the value's source spans. There is no Pro mode: the verification switch that judged every value again is retired. Children discovery is pipelined for settled records: the schema defines peer records, enclosing records retain separately discovered children, and explicitly identified shared table qualifications inform field interpretation without becoming record text. It needs no recipe, language, numbering convention, field name or particular model.
_Avoid_: generic Catalog, recipe Catalog, model discovery

**Ingestion Model Choice**:
A Researcher Account's choice of the Parsing Service's OCR model (text recognition for scanned pages and textless embedded artwork) and layout model (the detector that cuts scanned pages into regions); it names no Model Connection. Each new ingestion or reprocessing freezes it at admission; native PDF text uses neither model, except that its textless artwork, its blocks with undecodable font glyphs and its unreadable tables are read by the OCR model, and a role left unchosen uses the deployment's default.
_Avoid_: OCR setting, parser model

**Interaction Route**:
The Capability Route an unset Schema Suggestion Route follows. Conversational Extraction Schema editing (the schema chat's "Describe a change to the schema…") is a Schema Suggestion request; the Interaction Route's own work is reading what each schema chat message asks for, answering its questions and proposing its corrections to results when the Schema Suggestion Route is NuExtract, which only generates templates (ADR 0023, ADR 0034, ADR 0035). The Model Configuration page calls it the *Assistant model*.
_Avoid_: chat model, chat route

**Model Attribution**:
A sanitized snapshot of the Model Connection, model, and execution profile used
for a specific piece of model work. Extractions record it. Interactive model
work — generated schemas and schema edit proposals — records none, so a
recovered or replayed result never gains an attribution reconstructed from
today's routes. It never contains credentials and does not replace
source-backed Evidence.
_Avoid_: model provenance, current model, evidence
