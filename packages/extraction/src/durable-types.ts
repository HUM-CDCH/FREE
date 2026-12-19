/** Type-only transport declarations; browser modules load no runtime or pool. */
import type { DurableRead as StoredRead, DurablePage as StoredPage } from './durable-repository.js'
export type { DurableCellReceipt, DurableCorrectionReceipt, DurableHistory, DurableHistorySummary, ResultSchemaRevision } from './durable-repository.js'
/** Responses from servers predating assessments or finalization tokens may omit those fields. */
type AssessmentVersion = { assessmentVersion?: number }
export type DurableRead = Omit<StoredRead, 'assessmentVersion' | 'assessmentAwaited' | 'latestFinalization' | 'sourceDocumentId'>
  & AssessmentVersion & { sourceDocumentId?: string; assessmentAwaited?: boolean; latestFinalization?: StoredRead['latestFinalization'] }
export type DurablePage = Omit<StoredPage, 'assessmentVersion' | 'next' | 'selectionId'> & AssessmentVersion & {
  selectionId?: string
  next: (Omit<NonNullable<StoredPage['next']>, 'assessmentVersion'> & AssessmentVersion) | null
}
export type { AlternativeBoxGroup, EvidenceLink, ValueBox } from './types.js'
export type { DurableValue, SourceRange } from './durable-contract.js'
