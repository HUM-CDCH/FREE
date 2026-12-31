import type { ProjectContextActivitySummary } from '../../studio/src/projectContexts/transport.ts'

// The renderer can see a new template revision before the next directory refresh.
export type TemplateJob = {
  source: string
  schemaId: string
  mode?: string | null
  state: string
  completed?: boolean
  version: number
  reviewed: boolean
}

/** Use the same member classification for the directory, project and Stop.
 * A failed member is finished for this round, with Retry still available. */
export function batchMemberState(state: unknown, intent: unknown) {
  if (state === 'complete' || state === 'stopped' || state === 'failed') return 'finished'
  if (intent === 'STOP') return 'stopping'
  return intent === 'RUN' && (state === 'running' || state === 'queued') ? 'working' : 'paused'
}

export function phaseOf(
  sourceDocumentCount: number,
  hasSchema: boolean,
  approved: boolean,
  reviewed: boolean,
  pendingCount: number,
): ProjectContextActivitySummary['phase'] {
  if (!sourceDocumentCount) return 'upload'
  if (!hasSchema) return 'schema'
  if (!approved) return reviewed ? 'approve' : 'pilot'
  return pendingCount ? 'batch' : 'review'
}

/** Any completion or current review of this exact PDF and template revision
 * covers it. The newest result still determines its review and stale badges. */
export function templateMetrics(
  documents: Iterable<{ current: string; covered: boolean; latest?: TemplateJob }>,
  schemaId: string | null,
) {
  let pending = 0
  let extracted = 0
  let reviewed = 0
  let stale = 0
  for (const doc of documents) {
    const job = doc.latest
    if (!doc.covered) pending++
    if (!job) continue
    if (job.source !== doc.current) stale++
    if (job.version <= 0 || !((job.completed ?? job.state === 'complete') || job.reviewed)) continue
    if (job.mode === 'single' && !job.reviewed && job.schemaId !== schemaId) continue
    extracted++
    if (job.reviewed) reviewed++
  }
  return { pending, extracted, reviewed, stale }
}

export type SchemaStatusSummary = {
  extractionSchemaId: string
  latestRevisionId: string
  latestRevisionNumber: number
  approved: boolean
  stabilisedAt: string | null
  reviewed: boolean
  hasStabilisedSibling: boolean
  extractedSourceDocumentCount: number
  reviewedSourceDocumentCount: number
  exportableSourceDocumentCount?: number
  staleSourceDocumentCount: number
  pendingExtractionSourceDocumentCount: number
  phase: ReturnType<typeof phaseOf>
}

export function summaryForHead(chosen: SchemaStatusSummary) {
  return {
    defaultExtractionSchemaId: chosen.extractionSchemaId,
    currentSchemaRevisionId: chosen.latestRevisionId,
    schemaStabilised: chosen.approved,
    currentSchemaRevisionReviewed: chosen.reviewed,
    hasStabilisedSibling: chosen.hasStabilisedSibling,
    exportableSourceDocumentCount: chosen.exportableSourceDocumentCount ?? chosen.reviewedSourceDocumentCount,
    extractedSourceDocumentCount: chosen.extractedSourceDocumentCount,
    reviewedSourceDocumentCount: chosen.reviewedSourceDocumentCount,
    staleSourceDocumentCount: chosen.staleSourceDocumentCount,
    pendingExtractionSourceDocumentCount: chosen.pendingExtractionSourceDocumentCount,
    phase: chosen.phase,
  }
}
