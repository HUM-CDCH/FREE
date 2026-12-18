import type { DatabaseSync } from 'node:sqlite'
import type { ProjectContextActivitySummary } from '../../studio/src/projectContexts/transport.ts'
import { displayName } from './library.ts'

type BaseSummary = Omit<ProjectContextActivitySummary, 'lastActivityAt'>
type Batch = NonNullable<BaseSummary['runningBatch']> & { batchId?: string }
type Summary = Omit<BaseSummary, 'runningBatch'> & {
  runningBatch: Batch | null
  defaultExtractionSchemaId?: string | null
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
  phase: Summary['phase']
}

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

function phaseOf(
  sourceDocumentCount: number,
  hasSchema: boolean,
  approved: boolean,
  reviewed: boolean,
  pendingCount: number,
): Summary['phase'] {
  if (!sourceDocumentCount) return 'upload'
  if (!hasSchema) return 'schema'
  if (!approved) return reviewed ? 'approve' : 'pilot'
  return pendingCount ? 'batch' : 'review'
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
    newestByTemplate: Map<string, {
      source: string
      schemaId: string
      mode: string | null
      state: string
      version: number
      complete: boolean
      reviewed: boolean
    }>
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
    ? `CASE WHEN j.state IN ('complete','stopped') AND j.version>0 THEN
        (SELECT max(revision) FROM finalization WHERE job=j.id AND version=j.version)
        >= coalesce((SELECT max(revision) FROM correction WHERE job=j.id AND version<=j.version),0) END AS reviewed`
    : '0 AS reviewed'

  // The newest request per template determines what is pending for that template.
  const jobs = db.prepare(`
    SELECT j.id,j.project,j.source,j.state,j.intent,j.version,r.documentId,
      s.inputs->>'mode' AS mode,s.inputs->>'schemaRevisionId' AS schemaId,s.inputs->>'batchId' AS batchId,
      sr.extractionSchemaId AS extractionSchemaId,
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

    if (complete && job.schemaId !== null && Number(job.version) > 0 && job.reviewed) {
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
        version: Number(job.version),
        complete,
        reviewed: Boolean(job.reviewed),
      })
    }
  }

  const metricsFor = (docIds: readonly string[], extractionSchemaId: string | null, schemaId: string | null) => {
    let pending = 0
    let extracted = 0
    let reviewed = 0
    let stale = 0
    for (const documentId of docIds) {
      const doc = documents.get(documentId)!
      const latestForTemplate = extractionSchemaId ? doc.newestByTemplate.get(extractionSchemaId) : undefined
      const doneForSchema = schemaId !== null
        && latestForTemplate !== undefined
        && latestForTemplate.complete
        && latestForTemplate.source === doc.current
        && latestForTemplate.schemaId === schemaId
      if (!doneForSchema) pending++
      if (latestForTemplate && latestForTemplate.source !== doc.current) stale++
      const templateDone = latestForTemplate && (
        (latestForTemplate.complete && latestForTemplate.version > 0)
        || (latestForTemplate.state === 'stopped' && latestForTemplate.version > 0 && latestForTemplate.reviewed)
      )
        ? latestForTemplate
        : undefined
      if (templateDone) {
        const staleUnreviewedSingle =
          templateDone.mode === 'single'
          && !templateDone.reviewed
          && templateDone.schemaId !== schemaId
        if (!staleUnreviewedSingle) {
          extracted++
          if (templateDone.reviewed) reviewed++
        }
      }
    }
    return { pending, extracted, reviewed, stale }
  }

  for (const { project, batches, activeBatchId, heads, reviewedSchemaIds, docIds } of index.values()) {
    const { summary } = project
    if (activeBatchId) {
      summary.runningBatch = batches.get(activeBatchId)?.progress ?? null
    }

    const schemaSummaries: SchemaStatusSummary[] = heads.map(head => {
      const reviewed = reviewedSchemaIds.has(head.schemaId) || (!head.approved && head.hasStabilisedSibling)
      const metrics = metricsFor(docIds, head.extractionSchemaId, head.schemaId)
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

    // Prefer an approved template (most recently stabilised, then highest ordinal) so an unrelated
    // unapproved draft with a higher revision ordinal never masks an approved template's status;
    // among unapproved templates, prefer one ready to approve over an untouched draft.
    const rank = (s: SchemaStatusSummary) => (s.approved ? 2 : s.reviewed ? 1 : 0)
    let chosen: { head: SchemaHead; status: SchemaStatusSummary } | undefined
    for (let i = 0; i < heads.length; i++) {
      const head = heads[i]!
      const status = schemaSummaries[i]!
      if (!chosen) {
        chosen = { head, status }
        continue
      }
      const rNew = rank(status)
      const rCur = rank(chosen.status)
      if (rNew !== rCur) {
        if (rNew > rCur) chosen = { head, status }
        continue
      }
      if (status.approved && chosen.status.approved) {
        const tNew = status.stabilisedAt ?? ''
        const tCur = chosen.status.stabilisedAt ?? ''
        if (tNew !== tCur) {
          if (tNew > tCur) chosen = { head, status }
          continue
        }
      }
      if (head.ordinal > chosen.head.ordinal) {
        chosen = { head, status }
      }
    }

    if (chosen) {
      summary.defaultExtractionSchemaId = chosen.status.extractionSchemaId
      summary.currentSchemaRevisionId = chosen.status.latestRevisionId
      summary.schemaStabilised = chosen.status.approved
      summary.currentSchemaRevisionReviewed = chosen.status.reviewed
      summary.extractedSourceDocumentCount = chosen.status.extractedSourceDocumentCount
      summary.reviewedSourceDocumentCount = chosen.status.reviewedSourceDocumentCount
      summary.staleSourceDocumentCount = chosen.status.staleSourceDocumentCount
      summary.pendingExtractionSourceDocumentCount = chosen.status.pendingExtractionSourceDocumentCount
      summary.phase = chosen.status.phase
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
