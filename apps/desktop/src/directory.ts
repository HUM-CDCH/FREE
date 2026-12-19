import type { DatabaseSync } from 'node:sqlite'
import type { ProjectContextActivitySummary } from '../../studio/src/projectContexts/transport.ts'
import { phaseOf, preferredTemplate, summaryForHead, templateMetrics, type SchemaStatusSummary, type TemplateJob } from './template-progress.ts'
import { displayName } from './library.ts'

type BaseSummary = Omit<ProjectContextActivitySummary, 'lastActivityAt'>
type Batch = NonNullable<BaseSummary['runningBatch']> & { batchId?: string }
type Summary = Omit<BaseSummary, 'runningBatch'> & {
  runningBatch: Batch | null
  defaultExtractionSchemaId?: string | null
}

export type { SchemaStatusSummary } from './template-progress.ts'

export type DirectoryProject = {
  id: string
  name: string
  createdAt: string
  pinned: boolean
  pinnedAt: string | null
  sourceDocumentCount: number
  summary: Summary
  schemaSummaries?: SchemaStatusSummary[]
}

type SchemaHead = {
  extractionSchemaId: string
  schemaId: string
  revisionNumber: number
  ordinal: number
  approved: boolean
  stabilisedAt: string | null
  hasStabilisedSibling: boolean
}

export function directory(db: DatabaseSync) {
  const hasPins = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_pin'").get()
  const pinMap = new Map<string, string>()
  if (hasPins) {
    for (const row of db.prepare('SELECT projectId, pinnedAt FROM project_pin').all()) {
      pinMap.set(String(row.projectId), String(row.pinnedAt))
    }
  }
  const projects: DirectoryProject[] = db.prepare('SELECT id, name, createdAt FROM project ORDER BY rowid').all().map(row => {
    const id = String(row.id)
    const pinnedAt = pinMap.get(id) ?? null
    return {
      id,
      name: String(row.name),
      createdAt: String(row.createdAt ?? ''),
      pinned: pinnedAt !== null,
      pinnedAt,
      sourceDocumentCount: 0,
      summary: {
        phase: 'upload', extractionCount: 0, extractedSourceDocumentCount: 0,
        reviewedSourceDocumentCount: 0, staleSourceDocumentCount: 0, pendingExtractionSourceDocumentCount: 0,
        defaultExtractionSchemaId: null, currentSchemaRevisionId: null, schemaStabilised: false,
        currentSchemaRevisionReviewed: false, runningBatch: null,
      },
      schemaSummaries: [],
    }
  })
  const index = new Map(projects.map(project => [project.id, {
    project,
    batches: new Map<string, { active: boolean; progress: Batch }>(),
    activeBatchId: undefined as string | undefined,
    heads: [] as SchemaHead[],
    reviewedSchemaIds: new Set<string>(),
    docIds: [] as string[],
  }]))

  const headRows = db.prepare(`
    SELECT r.projectId, r.extractionSchemaId, r.id AS schemaId, r.revisionNumber, r.ordinal, r.approved, r.stabilisedAt,
      EXISTS(
        SELECT 1 FROM schema_revision s2
        WHERE s2.extractionSchemaId = r.extractionSchemaId AND s2.approved = 1
      ) AS hasStabilisedSibling
    FROM schema_revision r
    WHERE r.revisionNumber = (
      SELECT max(r2.revisionNumber) FROM schema_revision r2
      WHERE r2.extractionSchemaId = r.extractionSchemaId
    )
    ORDER BY r.ordinal DESC
  `).all()
  for (const row of headRows) {
    const entry = index.get(String(row.projectId))
    if (!entry) continue
    entry.heads.push({
      extractionSchemaId: String(row.extractionSchemaId),
      schemaId: String(row.schemaId),
      revisionNumber: Number(row.revisionNumber),
      ordinal: Number(row.ordinal),
      approved: Boolean(row.approved),
      stabilisedAt: row.stabilisedAt == null ? null : String(row.stabilisedAt),
      hasStabilisedSibling: Boolean(row.hasStabilisedSibling),
    })
  }

  const documents = new Map<string, {
    current: string
    newestByTemplate: Map<string, TemplateJob>
  }>()
  const projectSources = db.prepare(`
    SELECT d.projectId,d.name,d.id AS documentId,d.createdAt,d.pageCount,s.id
    FROM document d JOIN source_revision s ON s.ordinal=(
      SELECT max(ordinal) FROM source_revision WHERE documentId=d.id)
    ORDER BY d.rowid`).all().map(row => {
    const projectId = String(row.projectId), documentId = String(row.documentId), id = String(row.id)
    const entry = index.get(projectId)!
    entry.project.sourceDocumentCount++
    entry.docIds.push(documentId)
    documents.set(documentId, {
      current: id,
      newestByTemplate: new Map(),
    })
    return {
      projectId,
      documentId,
      id,
      name: displayName(String(row.name)),
      createdAt: String(row.createdAt ?? ''),
      pageCount: Number(row.pageCount ?? 0),
    }
  })

  const hasReviews = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='finalization'").get()
  const reviewedExpr = hasReviews
    ? `EXISTS (SELECT 1 FROM finalization WHERE job=j.id) AS reviewed,
      CASE WHEN j.state='complete' AND j.version>0 THEN
        coalesce((SELECT max(revision) FROM finalization WHERE job=j.id AND version=j.version)
          >= coalesce((SELECT max(revision) FROM correction WHERE job=j.id AND version<=j.version),0), 0)
        ELSE 0 END AS currentReviewed`
    : '0 AS reviewed, 0 AS currentReviewed'
  const completedExpr = `(j.state='complete' OR EXISTS (
    SELECT 1 FROM checkpoint c WHERE c.job=j.id AND json_extract(c.header, '$.snapshot.coverage.processingComplete')=1
  )) AS completed`

  // The newest request per template determines what is pending for that template.
  const jobs = db.prepare(`
    SELECT j.id,j.project,j.source,j.state,j.intent,j.version,r.documentId,
      s.inputs->>'mode' AS mode,s.inputs->>'schemaRevisionId' AS schemaId,s.inputs->>'batchId' AS batchId,
      sr.extractionSchemaId AS extractionSchemaId,
      ${completedExpr},
      ${reviewedExpr}
    FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection
    LEFT JOIN source_revision r ON r.id=j.source
    LEFT JOIN schema_revision sr ON sr.id=s.inputs->>'schemaRevisionId'
    ORDER BY j.rowid DESC`)
  for (const job of jobs.iterate()) {
    const entry = index.get(String(job.project))
    if (!entry) continue
    const { project, batches, reviewedSchemaIds } = entry
    const { summary } = project
    summary.extractionCount++
    const complete = job.state === 'complete'
    const completedOnce = Boolean(job.completed)
    if (job.mode === 'batch' || job.mode === 'sample' || job.batchId != null) {
      const hasExplicitBatchId = typeof job.batchId === 'string' && job.batchId.length > 0
      const id = hasExplicitBatchId ? String(job.batchId) : String(job.id)
      const batch = batches.get(id) ?? {
        active: false,
        progress: {
          completedMemberCount: 0,
          memberCount: 0,
          ...(hasExplicitBatchId ? { batchId: id } : {}),
        },
      }
      batch.progress.memberCount++
      if (complete) batch.progress.completedMemberCount++
      if (job.intent === 'RUN' && (job.state === 'running' || job.state === 'queued')) {
        batch.active = true
        entry.activeBatchId ??= id
      }
      batches.set(id, batch)
    }

    if (complete && job.schemaId !== null && Number(job.version) > 0 && job.currentReviewed) {
      reviewedSchemaIds.add(String(job.schemaId))
    }

    const doc = documents.get(String(job.documentId))
    if (!doc) continue
    const templateId = job.extractionSchemaId != null ? String(job.extractionSchemaId) : null
    if (templateId && job.schemaId !== null && !doc.newestByTemplate.has(templateId)) {
      doc.newestByTemplate.set(templateId, {
        source: String(job.source),
        schemaId: String(job.schemaId),
        mode: job.mode == null ? null : String(job.mode),
        state: String(job.state),
        completed: completedOnce,
        version: Number(job.version),
        reviewed: Boolean(job.reviewed),
      })
    }
  }

  for (const { project, batches, activeBatchId, heads, reviewedSchemaIds, docIds } of index.values()) {
    const { summary } = project
    if (activeBatchId) {
      summary.runningBatch = batches.get(activeBatchId)?.progress ?? null
    }

    const schemaSummaries: SchemaStatusSummary[] = heads.map(head => {
      const reviewed = reviewedSchemaIds.has(head.schemaId) || (!head.approved && head.hasStabilisedSibling)
      const metrics = templateMetrics(docIds.map(documentId => {
        const doc = documents.get(documentId)!
        return { current: doc.current, latest: doc.newestByTemplate.get(head.extractionSchemaId) }
      }), head.schemaId)
      return {
        extractionSchemaId: head.extractionSchemaId,
        latestRevisionId: head.schemaId,
        latestRevisionNumber: head.revisionNumber,
        approved: head.approved,
        stabilisedAt: head.stabilisedAt,
        reviewed,
        hasStabilisedSibling: head.hasStabilisedSibling,
        extractedSourceDocumentCount: metrics.extracted,
        reviewedSourceDocumentCount: metrics.reviewed,
        staleSourceDocumentCount: metrics.stale,
        pendingExtractionSourceDocumentCount: metrics.pending,
        phase: phaseOf(project.sourceDocumentCount, true, head.approved, reviewed, metrics.pending),
      }
    })
    project.schemaSummaries = schemaSummaries

    const chosen = preferredTemplate(schemaSummaries, (status, index) => ({
      ...status, ordinal: heads[index]!.ordinal,
    }))

    if (chosen) {
      Object.assign(summary, summaryForHead(chosen))
    } else {
      summary.defaultExtractionSchemaId = null
      summary.extractedSourceDocumentCount = 0
      summary.reviewedSourceDocumentCount = 0
      summary.staleSourceDocumentCount = 0
      summary.pendingExtractionSourceDocumentCount = project.sourceDocumentCount
      summary.phase = phaseOf(project.sourceDocumentCount, false, false, false, project.sourceDocumentCount)
    }
  }
  return { projects, projectSources }
}
