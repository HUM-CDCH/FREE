import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { z } from 'zod'
import type { Library, SourceLayout } from './library.ts'
import { OCR_MODELS, type OcrModel } from './models.ts'
import type { Queue } from './queue.ts'

// Keep request and result pins separate from staged uploads. No extra copy or path to the PDF.
export const REPROCESS_DDL = `
CREATE TABLE IF NOT EXISTS source_reprocessing(
  workflowId TEXT PRIMARY KEY REFERENCES source_ingestion(id) ON DELETE CASCADE,
  requestKey TEXT NOT NULL UNIQUE,
  expectedRevisionId TEXT NOT NULL REFERENCES source_revision(id) ON DELETE CASCADE,
  publishedRevisionId TEXT UNIQUE REFERENCES source_revision(id) ON DELETE CASCADE,
  pageCount INTEGER CHECK(pageCount>0),
  CHECK((publishedRevisionId IS NULL)=(pageCount IS NULL))
) STRICT;`

export type ReprocessInput = {
  requestKey: string
  projectId: string
  sourceDocumentId: string
  expectedRepresentationId: string
  layout: SourceLayout
  ocr: boolean
  ocrModel: OcrModel
  // A replay without an explicit model uses the one resolved at first admission.
  modelFromPreferences?: boolean
}

const pins = `SELECT r.*, i.projectId, i.sourceDocumentId, i.name, i.layout, i.ocr, i.ocrModel, i.status,
  i.sha256, i.sourcePath, i.errorCode, i.errorMessage, i.createdAt, i.updatedAt,
  d.name AS originalName, d.projectId AS owner,
  prior.documentId AS original, published.documentId AS resultDocument,
  prior.ordinal AS priorOrdinal, published.ordinal AS resultOrdinal
  FROM source_reprocessing r LEFT JOIN source_ingestion i ON i.id=r.workflowId
  LEFT JOIN source_revision prior ON prior.id=r.expectedRevisionId
  LEFT JOIN source_revision published ON published.id=r.publishedRevisionId
  LEFT JOIN document d ON d.id=prior.documentId`

export function validReprocessing(db: DatabaseSync) {
  const id = z.uuid(), timestamp = z.iso.datetime()
  const successor = db.prepare('SELECT id FROM source_revision WHERE documentId=? AND ordinal>? ORDER BY ordinal LIMIT 1')
  for (const row of db.prepare(pins).iterate()) {
    if (!id.safeParse(row.requestKey).success || !id.safeParse(row.workflowId).success ||
        !id.safeParse(row.expectedRevisionId).success || !id.safeParse(row.owner).success ||
        !id.safeParse(row.original).success || row.owner !== row.projectId ||
        row.original !== row.sourceDocumentId || row.originalName !== row.name ||
        row.sha256 !== '' || row.sourcePath !== '' || !OCR_MODELS.includes(row.ocrModel as OcrModel) ||
        !timestamp.safeParse(row.createdAt).success || !timestamp.safeParse(row.updatedAt).success ||
        (row.status === 'failed') !== (row.errorCode !== null) ||
        (row.status === 'failed') !== (row.errorMessage !== null) ||
        (row.status === 'succeeded') !== (row.publishedRevisionId !== null) ||
        (row.publishedRevisionId !== null && (row.original !== row.resultDocument ||
          successor.get(row.original, row.priorOrdinal)?.id !== row.publishedRevisionId ||
          !Number.isSafeInteger(row.pageCount)))) return false
  }
  return !db.prepare(`SELECT sourceDocumentId FROM source_ingestion WHERE sourceDocumentId IS NOT NULL
    AND status IN ('queued','parsing') GROUP BY sourceDocumentId HAVING count(*)>1 LIMIT 1`).get()
}

function currentRevision(db: DatabaseSync, projectId: string, documentId: string) {
  return db.prepare(`SELECT s.id,d.name FROM document d JOIN source_revision s ON s.documentId=d.id
    WHERE d.projectId=? AND d.id=? ORDER BY s.ordinal DESC LIMIT 1`).get(projectId, documentId)
}

function live(db: DatabaseSync, documentId: string) {
  return db.prepare(`SELECT 1 FROM source_ingestion
    WHERE sourceDocumentId=? AND status IN ('queued','parsing') LIMIT 1`).get(documentId)
}

export function admitReprocess(q: Queue, input: ReprocessInput): string {
  const { projectId, sourceDocumentId, expectedRepresentationId, requestKey, layout, ocr, ocrModel } = input
  return q.write(() => {
    const db = q.db
    // Replay the original action even if another action has since published a newer revision.
    const prior = db.prepare(pins + ' WHERE r.requestKey=?').get(requestKey)
    if (prior) {
      if (prior.projectId !== projectId || prior.sourceDocumentId !== sourceDocumentId ||
          prior.expectedRevisionId !== expectedRepresentationId || prior.layout !== layout ||
          prior.ocr !== Number(ocr) || (!input.modelFromPreferences && prior.ocrModel !== ocrModel))
        throw Error('request_conflict')
      return String(prior.workflowId)
    }
    const current = currentRevision(db, projectId, sourceDocumentId)
    if (!current) throw Error('invalid_source')
    if (current.id !== expectedRepresentationId) throw Error('stale_source')
    if (live(db, sourceDocumentId)) throw Error('document_busy')
    const id = randomUUID(), now = new Date().toISOString()
    db.prepare(`INSERT INTO source_ingestion
      (id,projectId,name,sourcePath,sha256,layout,ocr,ocrModel,status,sourceDocumentId,createdAt,updatedAt)
      VALUES (?,?,?,'','',?,?,?,'queued',?,?,?)`).run(
      id, projectId, current.name, layout, Number(ocr), ocrModel, sourceDocumentId, now, now)
    db.prepare('INSERT INTO source_reprocessing(workflowId,requestKey,expectedRevisionId) VALUES (?,?,?)')
      .run(id, requestKey, expectedRepresentationId)
    return id
  })
}

export function retryableReprocess(db: DatabaseSync, id: string, projectId: string, documentId: string) {
  const row = db.prepare('SELECT expectedRevisionId FROM source_reprocessing WHERE workflowId=?').get(id)
  return !!row && currentRevision(db, projectId, documentId)?.id === row.expectedRevisionId && !live(db, documentId)
}

export async function runReprocess(q: Queue, library: Library, workflowId: string) {
  // Let the admission RPC flush before synchronous verification and copying of the retained PDF.
  await setImmediate()
  const row = q.db.prepare(pins + ' WHERE r.workflowId=?').get(workflowId)
  if (!row || row.status !== 'parsing' || row.original !== row.sourceDocumentId || row.owner !== row.projectId ||
      currentRevision(q.db, String(row.projectId), String(row.sourceDocumentId))?.id !== row.expectedRevisionId)
    throw Error('stale_source')
  return library.reprocess(String(row.expectedRevisionId), !!row.ocr, row.ocrModel as OcrModel, row.layout as SourceLayout,
    (revisionId, pageCount) => {
      // Called inside the revision's transaction. A crash can never leave a published revision pending retry.
      if (!q.db.prepare(`UPDATE source_reprocessing SET publishedRevisionId=?, pageCount=?
        WHERE workflowId=? AND publishedRevisionId IS NULL`).run(revisionId, pageCount, workflowId).changes ||
          !q.db.prepare(`UPDATE source_ingestion SET status='succeeded', updatedAt=?
            WHERE id=? AND status='parsing'`).run(new Date().toISOString(), workflowId).changes)
        throw Error('stale_source')
    })
}

export function reprocessResult(q: Queue, library: Library, workflowId: string) {
  const row = q.db.prepare(pins + ' WHERE r.workflowId=?').get(workflowId)
  if (!row) throw Error('unknown_ingestion')
  if (row.status !== 'succeeded') throw Error(row.status === 'failed' ? String(row.errorCode) : 'draining')
  const source = library.source(String(row.publishedRevisionId))
  const { n } = q.db.prepare('SELECT count(*) n FROM source_revision WHERE documentId=? AND ordinal<=?')
    .get(source.documentId, row.resultOrdinal)!
  return { ...source, pageCount: Number(row.pageCount), revisionNumber: Number(n) }
}
