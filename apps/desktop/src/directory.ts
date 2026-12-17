import type { DatabaseSync } from 'node:sqlite'
import type { ProjectContextActivitySummary } from '../../studio/src/projectContexts/transport.ts'
import { displayName } from './library.ts'

type Summary = Omit<ProjectContextActivitySummary, 'lastActivityAt'>
type Batch = NonNullable<Summary['runningBatch']>

export function directory(db: DatabaseSync) {
  const projects = db.prepare(`
    SELECT p.id, p.name, r.id AS schemaId, r.approved,
      CASE WHEN r.extractionSchemaId IS NOT NULL THEN EXISTS(
        SELECT 1 FROM schema_revision s2
        WHERE s2.extractionSchemaId = r.extractionSchemaId AND s2.approved = 1
      ) ELSE 0 END AS hasStabilisedSibling
    FROM project p LEFT JOIN schema_revision r ON r.ordinal=(
      SELECT max(ordinal) FROM schema_revision WHERE projectId=p.id)
    ORDER BY p.rowid`).all().map(row => ({
    id: String(row.id), name: String(row.name), sourceDocumentCount: 0,
    summary: {
      phase: 'upload', extractionCount: 0, extractedSourceDocumentCount: 0,
      reviewedSourceDocumentCount: 0, staleSourceDocumentCount: 0, pendingExtractionSourceDocumentCount: 0,
      currentSchemaRevisionId: row.schemaId as string | null, schemaStabilised: !!row.approved,
      currentSchemaRevisionReviewed: !row.approved && !!row.hasStabilisedSibling, runningBatch: null,
    } as Summary,
  }))
  const index = new Map(projects.map(project => [project.id, {
    project, batches: new Map<string, { active: boolean; progress: Batch }>(),
  }]))
  const documents = new Map<string, { current: string; seen: boolean; extracted: boolean }>()
  const projectSources = db.prepare(`
    SELECT d.projectId,d.name,d.id AS documentId,s.id
    FROM document d JOIN source_revision s ON s.ordinal=(
      SELECT max(ordinal) FROM source_revision WHERE documentId=d.id)
    ORDER BY d.rowid`).all().map(row => {
    const projectId = String(row.projectId), documentId = String(row.documentId), id = String(row.id)
    const { project } = index.get(projectId)!
    project.sourceDocumentCount++
    project.summary.pendingExtractionSourceDocumentCount++
    documents.set(documentId, { current: id, seen: false, extracted: false })
    return { projectId, documentId, id, name: displayName(String(row.name)) }
  })

  const hasReviews = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='finalization'").get()
  const reviewedExpr = hasReviews
    ? `CASE WHEN j.state='complete' THEN
        (SELECT max(revision) FROM finalization WHERE job=j.id AND version=j.version)
        >= coalesce((SELECT max(revision) FROM correction WHERE job=j.id),0) END AS reviewed`
    : '0 AS reviewed'

  // The newest request determines what is pending. The newest completed request can be older.
  const jobs = db.prepare(`
    SELECT j.id,j.project,j.source,j.state,j.intent,j.version,r.documentId,
      s.inputs->>'mode' AS mode,s.inputs->>'schemaRevisionId' AS schemaId,s.inputs->>'batchId' AS batchId,
      ${reviewedExpr}
    FROM job j JOIN selection s ON s.job=j.id AND s.id=j.selection
    LEFT JOIN source_revision r ON r.id=j.source ORDER BY j.rowid DESC`)
  for (const job of jobs.iterate()) {
    const entry = index.get(String(job.project))
    if (!entry) continue
    const { project, batches } = entry
    const { summary } = project
    summary.extractionCount++
    const complete = job.state === 'complete'
    if (job.mode === 'batch' || job.batchId != null) {
      const id = String(job.batchId ?? job.id)
      const batch = batches.get(id) ?? { active: false, progress: { completedMemberCount: 0, memberCount: 0 } }
      batch.progress.memberCount++
      if (complete) batch.progress.completedMemberCount++
      if (job.intent === 'RUN' && (job.state === 'running' || job.state === 'queued')) batch.active = true
      batches.set(id, batch)
    }

    if (complete && job.schemaId !== null && job.schemaId === summary.currentSchemaRevisionId &&
        Number(job.version) > 0 && job.reviewed) {
      summary.currentSchemaRevisionReviewed = true
    }

    const doc = documents.get(String(job.documentId))
    if (!doc) continue
    const current = job.source === doc.current && job.schemaId !== null && job.schemaId === summary.currentSchemaRevisionId
    if (!doc.seen) {
      doc.seen = true
      if (job.source !== doc.current) summary.staleSourceDocumentCount++
      if (complete && current) summary.pendingExtractionSourceDocumentCount--
    }
    if (!complete) continue
    if (!doc.extracted) {
      doc.extracted = true
      summary.extractedSourceDocumentCount++
      if (job.reviewed) summary.reviewedSourceDocumentCount++
    }
  }
  for (const { project, batches } of index.values()) {
    const { summary } = project
    for (const batch of batches.values()) if (batch.active) summary.runningBatch ??= batch.progress
    if (!project.sourceDocumentCount) continue
    if (!summary.currentSchemaRevisionId) summary.phase = 'schema'
    else if (!summary.schemaStabilised) summary.phase = summary.currentSchemaRevisionReviewed ? 'approve' : 'pilot'
    else summary.phase = summary.pendingExtractionSourceDocumentCount ? 'batch' : 'review'
  }
  return { projects, projectSources }
}
