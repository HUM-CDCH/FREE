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

export function isCurrentExtraction(job: TemplateJob | undefined, source: string, schemaId: string | null) {
  return Boolean(job && (job.completed ?? job.state === 'complete') && job.source === source && job.schemaId === schemaId)
}

/** The most recent job for this document and template is authoritative. A stale
 * unreviewed single-document trial must not suppress the new revision's pilot. */
export function templateMetrics(
  documents: Iterable<{ current: string; latest?: TemplateJob }>,
  schemaId: string | null,
) {
  let pending = 0
  let extracted = 0
  let reviewed = 0
  let stale = 0
  for (const doc of documents) {
    const job = doc.latest
    if (!isCurrentExtraction(job, doc.current, schemaId)) pending++
    if (!job) continue
    if (job.source !== doc.current) stale++
    if (job.version <= 0 || !((job.completed ?? job.state === 'complete') || job.reviewed)) continue
    if (job.mode === 'single' && !job.reviewed && job.schemaId !== schemaId) continue
    extracted++
    if (job.reviewed) reviewed++
  }
  return { pending, extracted, reviewed, stale }
}

/** Prefer an approved template, then one ready for approval, then a draft.
 * An archive ordinal orders revisions more reliably than the timestamp on old hosts. */
export function preferredTemplate<T>(
  templates: readonly T[],
  priority: (template: T, index: number) => {
    approved: boolean
    stabilisedAt: string | null
    reviewed: boolean
    ordinal?: number
    createdAt?: string
  },
): T | null {
  let selected: T | null = null
  let best: ReturnType<typeof priority> | undefined
  for (const [index, template] of templates.entries()) {
    const score = priority(template, index)
    if (best) {
      if (score.approved !== best.approved) {
        if (!score.approved) continue
      } else if (!score.approved && score.reviewed !== best.reviewed) {
        if (!score.reviewed) continue
      } else if (score.approved && score.stabilisedAt !== best.stabilisedAt) {
        if ((score.stabilisedAt ?? '') <= (best.stabilisedAt ?? '')) continue
      } else if (score.ordinal !== undefined && best.ordinal !== undefined && score.ordinal !== best.ordinal) {
        if (score.ordinal < best.ordinal) continue
      } else if ((score.createdAt ?? '') <= (best.createdAt ?? '')) continue
    }
    selected = template
    best = score
  }
  return selected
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
    extractedSourceDocumentCount: chosen.extractedSourceDocumentCount,
    reviewedSourceDocumentCount: chosen.reviewedSourceDocumentCount,
    staleSourceDocumentCount: chosen.staleSourceDocumentCount,
    pendingExtractionSourceDocumentCount: chosen.pendingExtractionSourceDocumentCount,
    phase: chosen.phase,
  }
}
