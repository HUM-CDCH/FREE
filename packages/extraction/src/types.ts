import type { ScalarFieldType as SchemaScalarFieldType } from './allowed-values.js'
import type { ActiveSettings, ExtractionMethodIntent } from './extraction-method.js'
import type { SchemaNode } from './schema.js'

export type ExtractionStrategy = 'ARTICLE' | 'CATALOG'
export type ExtractionDisposition = 'created' | 'replayed'
export type BatchDisposition = 'created' | 'replayed'
export type BatchRepetition = 'reuse-equal-selection' | 'create-new'
export type ProjectOperationStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED'
export type ExtractionExecutionStatus = ProjectOperationStatus | 'PAUSING' | 'PAUSED' | 'STOPPING' | 'STOPPED'

export type ScalarFieldType = SchemaScalarFieldType
export type ExtractionSchemaNode = SchemaNode

export type ResultPath = readonly (string | number)[]

export type EvidenceLink = Readonly<{
  resultPath: ResultPath
  evidenceAnchorId: string
  /** Physical page (1-based) for links that address a page directly (e.g. vision-first box/page links). */
  page?: number
  precision?: 'cell' | 'segment' | 'input'
  /** The value prints in the linked Evidence. Unified links may instead carry supporting Evidence,
   *  including for boolean values. Absent on a provisional mark Studio places itself (`provisionalMarks`). */
  verbatim?: boolean
  /** How the link was made when not by the grounder: code found the value in
   *  exactly one candidate. Absent means the grounder chose the anchor. */
  linkedBy?: 'lexical'
  /** Catalog Evidence: the verified value's literal span or supporting passage. Absent on Article links. */
  grounding?: VerifiedGrounding
  /** An Article (version 1) link's value printing: its ordered code-point spans through the linked segment,
   *  optional repeated printings in `alternatives`, and the printed text. Where to draw it only; it claims no rule, so it is never `grounding`. */
  location?: Readonly<{ textSpans: readonly TextSpan[]; alternatives?: readonly (readonly TextSpan[])[]; raw: string }>
  contextSpans?: readonly TextSpan[]
  /** Where the value prints on its page, one box per printed line in PDF points from the top-left of the displayed
   *  page (ADR 0031). Where to draw it only; Studio checks each lies inside its anchor before drawing. */
  valueBoxes?: readonly Readonly<{ x0: number; y0: number; x1: number; y1: number }>[]
  /** Where repeated or secondary-segment occurrences print on their pages (ADR 0031). */
  alternativeBoxes?: readonly AlternativeBoxGroup[]
}>

export type TextSpan = Readonly<{ segment: string; start: number; end: number; cell?: string }>

export type ValueBox = Readonly<{ x0: number; y0: number; x1: number; y1: number }>

export type AlternativeBoxGroup = Readonly<{
  segment: string
  cell?: string
  occurrence?: number
  spans?: readonly TextSpan[]
  boxes: readonly ValueBox[]
}>

/** Version 3 evidence: a separate verification request accepted the value (`verification`), or with a single pass only
 *  code located it (`lexical`); `literal` spans print the value itself, `supporting` spans are the passage that
 *  supports a yes/no, a label or a derived value, or the quote a model cited for a proposed value it does not print.
 *  `itemSpans` locate the list item the value belongs to. */
export type VerifiedGrounding = Readonly<{
  linkedBy: 'verification' | 'lexical'
  support: 'literal' | 'supporting'
  textSpans: readonly TextSpan[]
  alternatives: readonly (readonly TextSpan[])[]
  precision: 'cell' | 'segment' | 'input'
  raw: string
  itemSpans: readonly TextSpan[] | null
}>

/** The two roles an Extraction's model calls split into: `fields` reads values off the source, `reasoning` decides
 *  over labelled text (record starts, grounding, arbitration). */
export type ExtractionModelRole = 'fields' | 'reasoning'

/** An Extraction Model Choice: per role, a model key of kei-exp's deployment (`instruct`, `nuextract`...), chosen for
 *  one run. A role left out keeps kei-exp's deployment default. Not a Capability Route or a FREE Model Connection. */
export type ExtractionModelChoice = Readonly<Partial<Record<ExtractionModelRole, string>>>

/** A named immutable durable review cut, independent of processing completion. */
export type FinalizedReview = Readonly<{ snapshotVersion: number; feedbackVersion: number; createdAt: Date }>

/** A durable Extraction's pins and lifecycle; its values, decisions and history are read from the durable repository. */
export type ExtractionAttemptSnapshot = Readonly<{
  extractionId: string
  sourceDocumentId: string
  sourceRepresentationRevisionId: string
  sourceRepresentationRevisionNumber: number
  /** The pinned revision's `preprocessId`. */
  preprocessId: string
  schemaRevisionId: string
  extractionSchemaId: string
  schemaRevisionNumber: number
  strategy: ExtractionStrategy
  /** The model choice admitted with this Extraction (`Extraction.requestedModels`). */
  requestedModels?: ExtractionModelChoice | null
  /** The method settings admitted with this Extraction (`Extraction.requestedSettings`). */
  requestedSettings: ActiveSettings
  executionStatus: ExtractionExecutionStatus
  /** The latest finalization of any of its result/decision cuts; later work stays separate. */
  finalizedReview: FinalizedReview | null
  batchExtractionId: string | null
  createdAt: Date
}>

export type FreshExtractionInput = Readonly<{
  kind: 'fresh'
  extractionId: string
  sourceRepresentationRevisionId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  /** The saved method the researcher saw at start: admission refuses it unless it is still the account's, then pins it. */
  method: ExtractionMethodIntent
  /** The page the researcher was reading when Run was clicked (one-based): the order kei reads records in, never which
   *  records. Absent or null when none was named (a Batch Extraction, an API client). Not part of the admission identity. */
  startPage?: number | null
  /** Only a successful replacement permanently stops this paused or failed Extraction. */
  restart?: Readonly<{ extractionId: string; expectedVersion: number }>
}>

export type RunSingleInput = FreshExtractionInput
export type RunSingleResult = Readonly<{
  disposition: ExtractionDisposition
  extraction: ExtractionAttemptSnapshot
}>
export type BatchExtractionMemberSnapshot = Readonly<{
  extractionId: string
  sourceDocumentId: string
  sourceRepresentationRevisionId: string
  executionStatus: ExtractionExecutionStatus
  /** Whether any durable attempt completed, including after Stop or revised input adoption. */
  completed: boolean
  /** A later selection was adopted, even if its settings now match the original ones. */
  inputsRevised?: boolean
  /** The latest publication and its review status, independent of pilot eligibility. */
  resultSchemaRevisionId?: string
  resultReviewed?: boolean
  /** Whether its current result cut holds saved values to review. */
  reviewable: boolean
  /** How many values its current result cut found nothing for: the review queue leads with the most. */
  missingCount: number
  /** A finalization of its current result cut, produced by the batch's own Schema Revision; null otherwise. */
  currentReview: (FinalizedReview & Readonly<{ schemaRevisionId: string }>) | null
}>

export type BatchExtractionSnapshot = Readonly<{
  batchExtractionId: string
  projectContextId: string
  schemaRevisionId: string
  extractionSchemaId: string
  extractionSchemaName: string
  schemaRevisionNumber: number
  strategy: ExtractionStrategy
  /** QUEUED while every member is, COMPLETED once every member has settled, RUNNING otherwise; never FAILED. */
  executionStatus: ProjectOperationStatus
  createdAt: Date
  /** A trial round: opened before its Schema Revision was approved (stabilised). */
  trial: boolean
  members: readonly BatchExtractionMemberSnapshot[]
}>

export type ScheduleBatchInput = Readonly<{
  projectContextId: string
  schemaRevisionId: string
  strategy: ExtractionStrategy
  /** The saved method the researcher saw at start; one snapshot for the batch and every member. */
  method: ExtractionMethodIntent
  sourceDocumentIds: readonly string[]
  repetition: BatchRepetition
}>

export type ScheduleBatchResult = Readonly<{
  disposition: BatchDisposition
  batch: BatchExtractionSnapshot
}>

export type StabiliseSchemaRevisionInput = Readonly<{
  projectContextId: string
  schemaRevisionId: string
}>

export type StabiliseSchemaRevisionResult = Readonly<{
  schemaRevisionId: string
  stabilisedAt: string
}>

export type ListBatchesInput = Readonly<{
  projectContextId: string
  limit?: number
  beforeBatchExtractionId?: string
}>

export type ReadBatchInput = Readonly<{
  projectContextId: string
  batchExtractionId: string
}>

export type ReadDocumentExtractionsInput = Readonly<{
  sourceDocumentId: string
  extractionSchemaId?: string
  extractionId?: string
  /** A direct History link follows the template producing this snapshot. */
  snapshotVersion?: number
}>

export type DocumentExtractionsSnapshot = Readonly<{
  sourceRepresentationRevisionId: string
  latestAttempt: ExtractionAttemptSnapshot | null
  /** For a template-scoped read, the single-run guard still follows the newest attempt across all templates. */
  newestAttempt?: ExtractionAttemptSnapshot | null
  latestReviewed: ExtractionAttemptSnapshot | null
}>


export interface ExtractionModule {
  runSingle(input: RunSingleInput): Promise<RunSingleResult>
  readExtractionAttempt(extractionId: string): Promise<ExtractionAttemptSnapshot | null>
  readDocumentExtractions(input: ReadDocumentExtractionsInput): Promise<DocumentExtractionsSnapshot | null>
  scheduleBatch(input: ScheduleBatchInput): Promise<ScheduleBatchResult>
  /** Marks a piloted Schema Revision stabilised, unlocking collection-scale Batch Extraction against it.
   *  Requires a finalized durable pilot review of that revision's current result cut. */
  stabiliseSchemaRevision(input: StabiliseSchemaRevisionInput): Promise<StabiliseSchemaRevisionResult>
  listBatches(input: ListBatchesInput): Promise<readonly BatchExtractionSnapshot[]>
  readBatch(input: ReadBatchInput): Promise<BatchExtractionSnapshot>
}
