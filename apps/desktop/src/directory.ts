import { RETIRED_NATIVE_PLACEHOLDER } from 'extraction/value-disagreement'
import { completedResultReader, completedRevisionsSql, liveDecisionRevision, liveSavedRevision } from './durable-helpers.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { ProjectContextActivityEvent, ProjectContextActivitySummary } from '../../studio/src/projectContexts/transport.ts'
import { batchMemberState, phaseOf, summaryForHead, templateMetrics, type SchemaStatusSummary, type TemplateJob } from './template-progress.ts'
import { displayName } from './library.ts'

type BaseSummary = Omit<ProjectContextActivitySummary, 'lastActivityAt'>
type Batch = NonNullable<BaseSummary['runningBatch']> & { batchId?: string }
type Summary = Omit<BaseSummary, 'runningBatch'> & {
  lastActivityAt?: string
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
  approved: boolean
  stabilisedAt: string | null
  hasStabilisedSibling: boolean
}

export function directory(db: DatabaseSync, openProjectId?: string) {
  // For the open project, distinguish a current review from one that can
  // approve a template. Empty and mixed-revision results have no pilot.
  const reviewedJobs = new Map<string, string | null>()
  const completedJobs = new Map<string, string[]>()
  const hasPins = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_pin'").get()
  const pinMap = new Map<string, string>()
  if (hasPins) {
    for (const row of db.prepare('SELECT projectId, pinnedAt FROM project_pin').all()) {
      pinMap.set(String(row.projectId), String(row.pinnedAt))
    }
  }
  const selected = new Map<string, string>()
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get()) {
    for (const row of db.prepare(`
      SELECT s.projectId, s.id FROM extraction_schema s JOIN preference p
        ON p.key='activeTemplate:' || s.projectId AND json_extract(p.value, '$')=s.id
    `).all()) selected.set(String(row.projectId), String(row.id))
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
        lastActivityAt: String(row.createdAt), phase: 'upload', extractionCount: 0, extractedSourceDocumentCount: 0,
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
    activeBatchIds: new Map<string, string>(),
    pausedBatchIds: new Map<string, string>(),
    extracted: new Map<string, number>(),
    heads: [] as SchemaHead[],
    reviewedSchemaIds: new Set<string>(),
    docIds: [] as string[],
  }]))

  const recentActivity: ProjectContextActivityEvent[] = []
  function note(project: DirectoryProject, at: unknown, kind?: ProjectContextActivityEvent['kind']) {
    if (typeof at !== 'string' || !at) return
    if (at > (project.summary.lastActivityAt ?? '')) project.summary.lastActivityAt = at
    if (!kind || (recentActivity.length === 5 && at <= recentActivity[4]!.occurredAt)) return
    recentActivity.push({ kind, occurredAt: at, projectContextId: project.id, projectContextName: project.name })
    recentActivity.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
    if (recentActivity.length > 5) recentActivity.pop()
  }

  const headRows = db.prepare(`
    SELECT r.projectId, r.extractionSchemaId, r.id AS schemaId, r.revisionNumber, r.approved, r.stabilisedAt,
      EXISTS(
        SELECT 1 FROM schema_revision s2
        WHERE s2.extractionSchemaId = r.extractionSchemaId AND s2.approved = 1
      ) AS hasStabilisedSibling
    FROM schema_revision r JOIN extraction_schema es ON es.id=r.extractionSchemaId AND es.projectId=r.projectId
    WHERE r.revisionNumber = (
      SELECT max(r2.revisionNumber) FROM schema_revision r2
      WHERE r2.extractionSchemaId = r.extractionSchemaId
    )
    ORDER BY es.ordinal DESC
  `).all()
  for (const row of headRows) {
    const entry = index.get(String(row.projectId))
    if (!entry) continue
    entry.heads.push({
      extractionSchemaId: String(row.extractionSchemaId),
      schemaId: String(row.schemaId),
      revisionNumber: Number(row.revisionNumber),
      approved: Boolean(row.approved),
      stabilisedAt: row.stabilisedAt == null ? null : String(row.stabilisedAt),
      hasStabilisedSibling: Boolean(row.hasStabilisedSibling),
    })
  }

  const documents = new Map<string, {
    current: string
    covered: Map<string, TemplateJob | null>
    newestByTemplate: Map<string, TemplateJob>
  }>()
  const projectSources = db.prepare(`
    SELECT d.projectId,d.name,d.id AS documentId,d.createdAt,d.pageCount,s.id
    FROM document d JOIN source_revision s ON s.ordinal=(
      SELECT max(ordinal) FROM source_revision WHERE documentId=d.id)
    ORDER BY d.rowid`).all().map(row => {
    const projectId = String(row.projectId), documentId = String(row.documentId), id = String(row.id)
    const entry = index.get(projectId)!
    note(entry.project, row.createdAt)
    entry.project.sourceDocumentCount++
    entry.docIds.push(documentId)
    documents.set(documentId, {
      current: id,
      covered: new Map(),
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
  for (const row of db.prepare('SELECT projectId,createdAt,stabilisedAt FROM schema_revision').iterate()) {
    const project = index.get(String(row.projectId))?.project
    if (project) {
      note(project, row.createdAt, 'schema_revision_appended')
      note(project, row.stabilisedAt)
    }
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='batch_extraction'").get()) {
    for (const row of db.prepare('SELECT projectId,createdAt FROM batch_extraction').iterate()) {
      const project = index.get(String(row.projectId))?.project
      if (project) note(project, row.createdAt, 'batch_extraction_opened')
    }
  }
  // Match Batch.finalizedReviewsForJobs: a named cut belongs to the
  // revision that produced its snapshot, including after a later input change.
  const exportable = new Map<string, number>()
  if (hasReviews) {
    for (const row of db.prepare(`
      SELECT s.inputs->>'schemaRevisionId' AS revisionId, count(DISTINCT r.documentId) AS documents
      FROM finalization f
      JOIN checkpoint c ON c.job=f.job AND c.version=f.version
      JOIN selection s ON s.job=f.job AND s.id=c.selection
      JOIN job j ON j.id=f.job
      JOIN source_revision r ON r.id=j.source
      GROUP BY s.inputs->>'schemaRevisionId'
    `).iterate()) exportable.set(String(row.revisionId), Number(row.documents))
  }
  const reviewedExpr = hasReviews
    ? `CASE WHEN j.version>0 THEN
        coalesce((SELECT max(revision) FROM finalization WHERE job=j.id AND version=j.version)
          >= ${liveDecisionRevision}, 0)
        ELSE 0 END AS currentReviewed`
    : '0 AS currentReviewed'

  const jobs = db.prepare(`
    SELECT j.id,j.project,j.source,j.state,j.intent,j.version,j.createdAt,r.documentId,
      ${hasReviews ? '(SELECT max(createdAt) FROM finalization WHERE job=j.id)' : 'NULL'} AS reviewedAt,
      s.inputs->>'mode' AS mode,s.inputs->>'schemaRevisionId' AS schemaId,s.inputs->>'batchId' AS batchId,
      sr.extractionSchemaId AS extractionSchemaId, admitted.extractionSchemaId AS batchSchemaId,
      ${completedRevisionsSql} AS completedRevisions,
      ${reviewedExpr}
    FROM job j
    LEFT JOIN checkpoint c ON c.job=j.id AND c.version=j.version
    JOIN selection s ON s.job=j.id AND s.id=coalesce(c.selection,j.selection)
    LEFT JOIN source_revision r ON r.id=j.source
    LEFT JOIN schema_revision sr ON sr.id=s.inputs->>'schemaRevisionId'
    LEFT JOIN selection original ON original.job=j.id AND original.ordinal=1
    LEFT JOIN schema_revision admitted ON admitted.id=original.inputs->>'schemaRevisionId'
    ORDER BY j.rowid DESC`)
  const pilot = hasReviews ? db.prepare(`SELECT ${liveSavedRevision} AS revision FROM job j WHERE j.id=?`) : null
  const completedResults = completedResultReader(db, hasReviews)
  const finalizedHere = hasReviews ? db.prepare(`
    SELECT 1 FROM finalization f
    JOIN checkpoint c ON c.job=f.job AND c.version=f.version
    JOIN selection s ON s.job=c.job AND s.id=c.selection
    WHERE f.job=? AND s.inputs->>'schemaRevisionId'=? LIMIT 1`) : null
  for (const job of jobs.iterate()) {
    const entry = index.get(String(job.project))
    if (!entry) continue
    const { project, batches, reviewedSchemaIds } = entry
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
      const state = batchMemberState(job.state, job.intent)
      if (state === 'finished') batch.progress.completedMemberCount++
      if (state === 'working' || state === 'paused') {
        if (state === 'working') batch.active = true
        const ids = state === 'working' ? entry.activeBatchIds : entry.pausedBatchIds
        // Changing inputs can move the result, but never the original batch.
        const template = String(job.batchSchemaId ?? job.extractionSchemaId)
        if (!ids.has(template)) ids.set(template, id)
      }
      batches.set(id, batch)
    }

    const completed = completedResults(String(job.id), String(job.schemaId), String(job.completedRevisions))
    const doc = documents.get(String(job.documentId))
    if (doc && doc.current === job.source) {
      // The newest earlier result is a fallback. A live result on this pair always takes precedence.
      for (const [id, prior] of completed) {
        if (!prior || !doc.covered.has(id)) doc.covered.set(id, prior && {
          source: doc.current, schemaId: id, state: 'complete', version: prior.snapshotVersion, reviewed: prior.reviewed,
        })
        if (prior) {
          const owner = entry.heads.find(head => head.schemaId === id)?.extractionSchemaId
          if (owner && owner !== job.extractionSchemaId) entry.extracted.set(owner, (entry.extracted.get(owner) ?? 0) + 1)
        }
      }
      if (job.currentReviewed && job.schemaId) doc.covered.set(String(job.schemaId), null)
    }
    if (!completed.size && !job.reviewedAt) continue
    if (completed.size && job.project === openProjectId) completedJobs.set(String(job.id), [...completed.keys()])
    note(project, job.createdAt, 'extraction_appended')
    note(project, job.reviewedAt, 'review_decisions_stored')
    const completedHere = completed.has(String(job.schemaId))
    // A named review of another template must not displace this template's last result.
    if (!completedHere && !job.currentReviewed && !(job.reviewedAt && finalizedHere?.get(job.id, job.schemaId))) continue
    const template = String(job.extractionSchemaId)
    entry.extracted.set(template, (entry.extracted.get(template) ?? 0) + 1)
    if (Number(job.version) > 0 && job.currentReviewed) {
      const open = job.project === openProjectId
      const revisionId = job.schemaId === null ? null : String(job.schemaId)
      const eligible = revisionId && (open || !reviewedSchemaIds.has(revisionId))
        && pilot?.get(RETIRED_NATIVE_PLACEHOLDER, job.id)?.revision === revisionId
      if (eligible) reviewedSchemaIds.add(revisionId)
      if (open) reviewedJobs.set(String(job.id), eligible ? revisionId : null)
    }

    if (!doc) continue
    const templateId = job.extractionSchemaId != null ? String(job.extractionSchemaId) : null
    if (templateId && job.schemaId !== null && !doc.newestByTemplate.has(templateId)) {
      doc.newestByTemplate.set(templateId, {
        source: String(job.source),
        schemaId: String(job.schemaId),
        mode: job.mode == null ? null : String(job.mode),
        state: String(job.state),
        completed: completedHere,
        version: Number(job.version),
        reviewed: Boolean(job.currentReviewed),
      })
    }
  }

  for (const { project, batches, activeBatchIds, pausedBatchIds, extracted, heads, reviewedSchemaIds, docIds } of index.values()) {
    const { summary } = project

    const schemaSummaries: SchemaStatusSummary[] = heads.map(head => {
      const reviewed = reviewedSchemaIds.has(head.schemaId) || (!head.approved && head.hasStabilisedSibling)
      const metrics = templateMetrics(docIds.map(documentId => {
        const doc = documents.get(documentId)!
        return { current: doc.current, covered: doc.covered.has(head.schemaId),
          latest: doc.covered.get(head.schemaId) ?? doc.newestByTemplate.get(head.extractionSchemaId) }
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
        exportableSourceDocumentCount: exportable.get(head.schemaId) ?? 0,
        staleSourceDocumentCount: metrics.stale,
        pendingExtractionSourceDocumentCount: metrics.pending,
        phase: phaseOf(project.sourceDocumentCount, true, head.approved, reviewed, metrics.pending),
      }
    })
    project.schemaSummaries = schemaSummaries

    const chosen = schemaSummaries.find(status => status.extractionSchemaId === selected.get(project.id)) ?? schemaSummaries[0]
    if (chosen) {
      summary.extractionCount = extracted.get(chosen.extractionSchemaId) ?? 0
      const id = activeBatchIds.get(chosen.extractionSchemaId) ?? pausedBatchIds.get(chosen.extractionSchemaId)
      const batch = id && batches.get(id)
      summary.runningBatch = batch ? {
        ...batch.progress, ...(!batch.active && { estimateBasis: 'paused' as const, estimatedCompletionAt: null }),
      } : null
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
  return { projects, projectSources, recentActivity, reviewedJobs, completedJobs }
}
