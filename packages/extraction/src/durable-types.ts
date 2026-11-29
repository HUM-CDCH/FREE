/** Type-only transport declarations; browser modules load no runtime or pool. */
import type { DurableRead as StoredRead, DurablePage as StoredPage } from './durable-repository.js'
export type { DurableCorrectionReceipt, DurableHistory, DurableHistorySummary, ResultSchemaRevision } from './durable-repository.js'
/** Responses from servers predating assessments have no assessmentVersion (nor assessmentAwaited). */
type AssessmentVersion = { assessmentVersion?: number }
export type DurableRead = Omit<StoredRead, 'assessmentVersion' | 'assessmentAwaited'> & AssessmentVersion & { assessmentAwaited?: boolean }
export type DurablePage = Omit<StoredPage, 'assessmentVersion' | 'next'> & AssessmentVersion & {
  next: (Omit<NonNullable<StoredPage['next']>, 'assessmentVersion'> & AssessmentVersion) | null
}
export type { EvidenceLink } from './types.js'
export type { SourceRange } from './durable-contract.js'
