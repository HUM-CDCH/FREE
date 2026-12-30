import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import {
  MAX_NAMED_INGESTIONS,
  sourceIngestionListingSchema,
  sourceIngestionSchema,
  type SourceIngestion,
  type SourceIngestionListing,
} from '../../studio/shared/sourceDocumentIngestion.contract.ts'
import { sourceDocumentFilenameFailure } from '../../studio/shared/sourceDocumentFilename.ts'
import { batchTables } from './batch.ts'
import { countStagedPages, IngestionEstimates } from './ingestion-estimate.ts'
import { displayName, isDocumentName, normalizeSourceLayout, type Library, type Source, type SourceLayout } from './library.ts'
import type { OcrModel } from './models.ts'
import type { Queue } from './queue.ts'
import {
  REPROCESS_DDL, admitReprocess, reprocessResult, retryableReprocess, runReprocess, type ReprocessInput,
} from './reprocess.ts'

export const MAX_QUEUED_INGESTIONS_PER_CALL = 50

const KNOWN_INGESTION_ERRORS: Record<string, string> = {
  layout_missing: 'Layout model weights are not installed.',
  ocr_missing: 'OCR model weights are not installed.',
  invalid_pdf: 'This file is not a valid PDF document.',
  invalid_pdf_size: 'This PDF exceeds the 100 MiB size limit or is empty.',
  conversion_failed: 'Document conversion failed.',
  source_incomplete: 'Some pages could not be read. The previous revision is still available. Choose Reprocess and check the OCR settings.',
  unknown_project: 'This project no longer exists.',
  source_changed: 'The source file changed while importing.',
  stale_source: 'This document now has a different revision. Choose Reprocess on the current document.',
  interrupted: 'Document import was interrupted before completion. Retry to import again.',
}

function classifyIngestionError(error: unknown): { code: string; message: string } {
  const raw = error instanceof Error ? error.message.toLowerCase().replaceAll(' ', '_') : ''
  if (raw && Object.hasOwn(KNOWN_INGESTION_ERRORS, raw)) {
    return { code: raw, message: KNOWN_INGESTION_ERRORS[raw]! }
  }
  if (raw === 'pdf_changed') {
    return { code: 'source_changed', message: KNOWN_INGESTION_ERRORS.source_changed! }
  }
  return { code: 'conversion_failed', message: KNOWN_INGESTION_ERRORS.conversion_failed! }
}

type IngestionRow = {
  id: string
  projectId: string
  name: string
  sourcePath: string
  sha256: string
  layout: SourceLayout
  ocr: number
  ocrModel: string | null
  status: 'queued' | 'parsing' | 'succeeded' | 'failed'
  sourceDocumentId: string | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
  updatedAt: string
}

export class IngestionQueue {
  private pump?: Promise<void>
  private readonly estimates = new IngestionEstimates()
  private readonly retryCounts = new Map<string, Promise<void>>()
  private readonly waiting = new Map<string, PromiseWithResolvers<void>>()
  private closing = false

  constructor(
    private readonly q: Queue,
    private readonly library: Library,
    private readonly containsSensitiveIn?: (texts: readonly string[]) => Promise<boolean>,
  ) {
    this.q.write(() => this.q.db.exec(batchTables + REPROCESS_DDL))
  }

  private assertProject(projectId: string) {
    if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) {
      throw Error('unknown_project')
    }
  }

  private canRetryRow(row: IngestionRow): boolean {
    if (row.sourceDocumentId) return retryableReprocess(this.q.db, row.id, row.projectId, row.sourceDocumentId)
    if (!/^[a-f0-9]{64}$/.test(row.sha256)) return false
    try {
      return existsSync(this.library.stagedIngestionPath(row.id))
    } catch {
      return false
    }
  }

  private projectRow(row: IngestionRow, estimates = this.estimates.snapshot(this.q.db)): SourceIngestion | null {
    const base = {
      workflowId: row.id,
      name: row.sourceDocumentId && row.status !== 'succeeded'
        ? 'Reprocess · ' + displayName(row.name) : displayName(row.name),
      createdAt: row.createdAt,
    }
    if (row.status === 'queued' || row.status === 'parsing') {
      return sourceIngestionSchema.parse({ ...base, status: row.status, ...estimates.get(row.id) })
    }
    if (row.status === 'succeeded') {
      if (!row.sourceDocumentId) return null
      return sourceIngestionSchema.parse({
        ...base,
        status: 'succeeded',
        completedAt: row.updatedAt,
        sourceDocumentId: row.sourceDocumentId,
      })
    }
    const canRetry = this.canRetryRow(row)
    const failure = classifyIngestionError(new Error(row.errorCode ?? 'conversion_failed'))
    if (row.sourceDocumentId && failure.code === 'interrupted') {
      failure.message = 'Reprocessing was interrupted. The previous revision is still available.'
    }
    return sourceIngestionSchema.parse({
      ...base,
      status: 'failed',
      completedAt: row.updatedAt,
      failure,
      ...(canRetry ? { retryable: true as const } : {}),
      ...(canRetry && !row.sourceDocumentId ? { retryWithSettings: true as const } : {}),
    })
  }

  queueReprocess(input: ReprocessInput): SourceIngestion {
    if (this.closing) throw Error('draining')
    this.assertProject(input.projectId)
    this.q.assertDocumentAvailable(input.sourceDocumentId)
    const id = admitReprocess(this.q, input)
    const row = this.q.db.prepare('SELECT * FROM source_ingestion WHERE id=?').get(id) as unknown as IngestionRow
    if (row.status === 'queued') this.schedule()
    return this.projectRow(row)!
  }

  /** Compatibility completion-based import wrapper routed through the common ingestion queue (M2). */
  async importFile(
    projectId: string,
    path: string,
    ocr: boolean,
    ocrModel?: OcrModel,
    layout?: SourceLayout,
  ): Promise<Source> {
    const { ingestions } = await this.queue(projectId, [{ path, layout }], ocr, ocrModel)
    const entry = ingestions[0]!
    if (entry.status === 'queued' || entry.status === 'parsing') {
      const waiter = this.waiting.get(entry.workflowId) ?? Promise.withResolvers<void>()
      this.waiting.set(entry.workflowId, waiter)
      const current = this.q.db
        .prepare('SELECT status FROM source_ingestion WHERE projectId=? AND id=?')
        .get(projectId, entry.workflowId) as { status?: string } | undefined
      if (current && (current.status === 'queued' || current.status === 'parsing')) {
        await waiter.promise
      } else {
        this.waiting.delete(entry.workflowId)
      }
    }
    const row = this.q.db
      .prepare(
        `SELECT status, sourceDocumentId, errorCode
        FROM source_ingestion
        WHERE projectId=? AND id=?`,
      )
      .get(projectId, entry.workflowId) as
      | { status: string; sourceDocumentId: string | null; errorCode: string | null }
      | undefined
    if (!row) throw Error('unknown_ingestion')
    if (row.status === 'succeeded') {
      if (!row.sourceDocumentId) throw Error('invalid_source')
      return this.library.firstSourceByDocument(projectId, row.sourceDocumentId, false)
    }
    if (row.status === 'failed') {
      throw Error(row.errorCode || 'conversion_failed')
    }
    throw Error('draining')
  }

  /** Studio's completion-based API can await the same request without blocking the writer or the next PDF. */
  async reprocess(input: ReprocessInput) {
    const { workflowId, status } = this.queueReprocess(input)
    if (status === 'queued' || status === 'parsing') {
      const waiter = this.waiting.get(workflowId) ?? Promise.withResolvers<void>()
      this.waiting.set(workflowId, waiter)
      await waiter.promise
    }
    return reprocessResult(this.q, this.library, workflowId)
  }

  // SQL owns the staged files. Collection at startup also removes any leftovers
  // if the process exits between committing a successful import and unlinking them.
  private releaseCopies(rows: readonly { id: string }[]) {
    for (const { id } of rows) {
      try { this.library.removeStagedIngestion(id) } catch { /* Collected on the next archive reconciliation. */ }
    }
  }

  /** Marks interrupted queued/parsing rows from a previous crash as failed & retryable. */
  recover(): number {
    const now = new Date().toISOString()
    const { interrupted, obsolete } = this.q.write(() => {
      // Older versions left the retry copy behind. Require a later successful
      // upload in the same project, never a reread or an interrupted upload.
      const obsolete = this.q.db.prepare(`
        DELETE FROM source_ingestion AS failed
        WHERE failed.status='failed' AND failed.sourceDocumentId IS NULL AND length(failed.sha256)=64
          AND EXISTS (
            SELECT 1 FROM document d JOIN source_ingestion done
              ON done.projectId=d.projectId AND done.sourceDocumentId=d.id
            WHERE d.projectId=failed.projectId AND d.sha256=failed.sha256
              AND done.status='succeeded' AND done.updatedAt>=failed.updatedAt
              AND NOT EXISTS (SELECT 1 FROM source_reprocessing WHERE workflowId=done.id)
          ) RETURNING id
      `).all() as { id: string }[]
      const res = this.q.db
        .prepare(
          `UPDATE source_ingestion
          SET status='failed', errorCode='interrupted', errorMessage=?, updatedAt=?
          WHERE status IN ('queued','parsing')`,
        )
        .run(KNOWN_INGESTION_ERRORS.interrupted!, now)
      return { interrupted: Number(res.changes), obsolete }
    })
    this.releaseCopies(obsolete)
    return interrupted
  }

  async queue(
    projectId: string,
    files: ReadonlyArray<{ path: string; layout?: string | null }>,
    ocr: boolean,
    ocrModel?: OcrModel,
  ): Promise<{ ingestions: SourceIngestion[]; workflowIds: string[] }> {
    if (this.closing) throw Error('draining')
    this.assertProject(projectId)
    if (files.length === 0 || files.length > MAX_QUEUED_INGESTIONS_PER_CALL) {
      throw Error('invalid_request')
    }
    const prepared = files.map(file => {
      const path = file.path
      const name = basename(path)
      if (!path || !isDocumentName(name)) throw Error('invalid_pdf')
      // Apply the shared limit to new uploads only. Existing documents and
      // staged retries with older names must still be readable.
      if (sourceDocumentFilenameFailure(name)) throw Error('filename_too_long')
      const layout = normalizeSourceLayout(file.layout)
      return { id: randomUUID(), path, name, layout }
    })
    if (this.containsSensitiveIn) {
      const texts = prepared.flatMap(item => [item.name, item.path])
      if (await this.containsSensitiveIn(texts)) {
        throw Error('secret_in_message')
      }
    }
    if (this.closing) throw Error('draining')

    // Stage immutable PDF bytes inside `<profile>/ingestions/<id>.pdf` at enqueue time so
    // replacing or deleting the external file later can never alter queued/retried bytes,
    // and external host paths never enter SQLite (`sourcePath = ''`).
    const staged: Array<{
      id: string
      name: string
      layout: SourceLayout
      sha256: string
      status: 'queued' | 'failed'
      errorCode: string | null
      errorMessage: string | null
    }> = []
    let committed = false
    try {
      for (const item of prepared) {
        try {
          const { sha256 } = this.library.stageIngestionPdf(projectId, item.id, item.path)
          staged.push({
            id: item.id,
            name: item.name,
            layout: item.layout,
            sha256,
            status: 'queued',
            errorCode: null,
            errorMessage: null,
          })
        } catch (error) {
          const errCode = (error as NodeJS.ErrnoException | undefined)?.code
          const rawMsg = error instanceof Error ? error.message : ''
          if (rawMsg === 'Unsafe archive' || errCode === 'ENOSPC' || errCode === 'EDQUOT') {
            throw error
          }
          const { code, message } = classifyIngestionError(error)
          staged.push({
            id: item.id,
            name: item.name,
            layout: item.layout,
            sha256: '',
            status: 'failed',
            errorCode: code,
            errorMessage: message,
          })
        }
      }
      const measured = await countStagedPages(this.library, staged.filter(item => item.sha256).map(item => item.id))
      if (this.closing) throw Error('draining')

      const baseMs = Date.now()
      const inserted: IngestionRow[] = []
      this.q.write(() => {
        this.assertProject(projectId)
        const insert = this.q.db.prepare(`
          INSERT INTO source_ingestion(
            id,projectId,name,sourcePath,sha256,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
          ) VALUES(?,?,?,'',?,?,?,?,?,NULL,?,?,?,?)
        `)
        for (let i = 0; i < staged.length; i++) {
          const item = staged[i]!
          const ts = new Date(baseMs + i).toISOString()
          insert.run(
            item.id,
            projectId,
            item.name,
            item.sha256,
            item.layout,
            ocr ? 1 : 0,
            ocrModel ?? null,
            item.status,
            item.errorCode,
            item.errorMessage,
            ts,
            ts,
          )
          inserted.push({
            id: item.id,
            projectId,
            name: item.name,
            sourcePath: '',
            sha256: item.sha256,
            layout: item.layout,
            ocr: ocr ? 1 : 0,
            ocrModel: ocrModel ?? null,
            status: item.status,
            sourceDocumentId: null,
            errorCode: item.errorCode,
            errorMessage: item.errorMessage,
            createdAt: ts,
            updatedAt: ts,
          })
        }
      })
      committed = true
      if (inserted.some(row => row.status === 'queued')) {
        this.schedule()
      }
      this.estimates.admit(measured)
      const estimates = this.estimates.snapshot(this.q.db, baseMs)
      const ingestions = inserted.map(row => this.projectRow(row, estimates)!)
      return {
        ingestions,
        workflowIds: ingestions.map(i => i.workflowId),
      }
    } catch (error) {
      // A projection error after commit must leave the admitted job's PDF intact.
      if (!committed) {
        for (const item of staged) if (item.sha256) this.library.removeStagedIngestion(item.id)
      }
      throw error
    } finally {
      for (const item of staged) {
        if (item.sha256) this.library.finishStagingIngestion(item.id)
      }
    }
  }

  list(projectId: string, workflowIds: readonly string[] = []): SourceIngestionListing {
    this.assertProject(projectId)
    if (workflowIds.length > MAX_NAMED_INGESTIONS) throw Error('invalid_request')
    const rows = this.q.db
      .prepare(
        `SELECT id,projectId,name,sourcePath,sha256,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
        FROM source_ingestion
        WHERE projectId=? AND (
          status IN ('queued','parsing','failed')
          OR id IN (SELECT id FROM source_ingestion WHERE projectId=? ORDER BY createdAt DESC, rowid DESC LIMIT 200)
        )
        ORDER BY createdAt DESC, rowid DESC`,
      )
      .all(projectId, projectId) as unknown as IngestionRow[]

    const estimates = this.estimates.snapshot(this.q.db)
    const byId = new Map<string, SourceIngestion>()
    const ingestions: SourceIngestion[] = []
    for (const row of rows) {
      const projected = this.projectRow(row, estimates)
      if (!projected) continue
      byId.set(projected.workflowId, projected)
      ingestions.push(projected)
    }

    const absent: string[] = []
    for (const id of workflowIds) {
      if (byId.has(id)) continue
      const named = this.q.db
        .prepare(
          `SELECT id,projectId,name,sourcePath,sha256,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
          FROM source_ingestion
          WHERE projectId=? AND id=?`,
        )
        .get(projectId, id) as unknown as IngestionRow | undefined
      const projected = named ? this.projectRow(named, estimates) : null
      if (projected) {
        byId.set(projected.workflowId, projected)
        ingestions.push(projected)
      } else {
        absent.push(id)
      }
    }

    return sourceIngestionListingSchema.parse({ ingestions, absent })
  }

  async retry(projectId: string, id: string, settings?: {
    layout: SourceLayout
    ocr: boolean
    ocrModel: OcrModel
  }): Promise<
    | { kind: 'admitted'; workflowId: string }
    | {
        kind: 'replayed'
        document: {
          sourceDocumentId: string
          name: string
          createdAt: string
          sourceRepresentationId: string
          revisionNumber: 1
          pageCount: number
        }
      }> {
    if (this.closing) throw Error('draining')
    this.assertProject(projectId)
    const row = this.q.db
      .prepare(
        `SELECT id,projectId,name,sourcePath,sha256,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
        FROM source_ingestion
        WHERE projectId=? AND id=?`,
      )
      .get(projectId, id) as unknown as IngestionRow | undefined
    if (!row) throw Error('unknown_ingestion')
    // A reread's request key pins its settings. Only an upload can opt in to
    // changing them while retaining the same staged PDF.
    if (settings && row.sourceDocumentId && this.q.db.prepare('SELECT 1 FROM source_reprocessing WHERE workflowId=?').get(id)) {
      throw Error('invalid_request')
    }
    if (row.status === 'queued' || row.status === 'parsing') {
      return { kind: 'admitted', workflowId: row.id }
    }
    if (row.status === 'succeeded') {
      if (!row.sourceDocumentId) throw Error('invalid_source')
      // A repeated Retry for a completed reread observes its existing workflow, never a fake upload revision 1.
      if (this.q.db.prepare('SELECT 1 FROM source_reprocessing WHERE workflowId=?').get(id))
        return { kind: 'admitted', workflowId: id }
      // L5: Return the original import's pinned revision 1 representation even if later reprocessed.
      const source = this.library.firstSourceByDocument(projectId, row.sourceDocumentId, false)
      return {
        kind: 'replayed',
        document: {
          sourceDocumentId: source.documentId,
          name: displayName(source.name),
          createdAt: source.createdAt,
          sourceRepresentationId: source.id,
          revisionNumber: 1,
          pageCount: Math.max(1, source.pageCount),
        },
      }
    }
    if (!this.canRetryRow(row)) {
      throw Error('invalid_source')
    }
    const now = new Date().toISOString()
    this.q.write(() => {
      const res = this.q.db
        .prepare(
          `UPDATE source_ingestion
          SET status='queued', errorCode=NULL, errorMessage=NULL, updatedAt=?, layout=?, ocr=?, ocrModel=?
          WHERE id=? AND projectId=? AND status='failed'`,
        )
        .run(now, settings?.layout ?? row.layout, settings ? Number(settings.ocr) : row.ocr,
          settings?.ocrModel ?? row.ocrModel, id, projectId)
      if (!res.changes) throw Error('unknown_ingestion')
    })
    // Reserve the row before yielding. Concurrent retries see the same admission and cannot
    // race another count against removal of the staged file.
    if (!row.sourceDocumentId && this.library.countIngestionPages) {
      const probe = countStagedPages(this.library, [id]).then(counts => this.estimates.admit(counts))
      this.retryCounts.set(id, probe)
      await probe
      this.retryCounts.delete(id)
    }
    this.schedule()
    return { kind: 'admitted', workflowId: id }
  }

  dismiss(projectId: string, id: string): null {
    this.assertProject(projectId)
    this.q.write(() => {
      const row = this.q.db
        .prepare('SELECT status FROM source_ingestion WHERE projectId=? AND id=?')
        .get(projectId, id)
      if (!row) throw Error('unknown_ingestion')
      if (row.status === 'queued' || row.status === 'parsing') {
        throw Error('document_busy')
      }
      // Keep successful reread results for replay until the document itself is deleted.
      if (row.status === 'succeeded' && this.q.db.prepare('SELECT 1 FROM source_reprocessing WHERE workflowId=?').get(id))
        throw Error('invalid_request')
      this.q.db.prepare('DELETE FROM source_ingestion WHERE projectId=? AND id=?').run(projectId, id)
    })
    this.library.removeStagedIngestion(id)
    return null
  }

  isBusy(): boolean {
    if (this.pump) return true
    return Boolean(
      this.q.db.prepare("SELECT 1 FROM source_ingestion WHERE status IN ('queued','parsing') LIMIT 1").get(),
    )
  }

  idle(): Promise<void> {
    return this.pump ?? Promise.resolve()
  }

  async drain(): Promise<void> {
    this.closing = true
    await this.idle()
  }

  reopen(): void {
    this.closing = false
    this.schedule()
  }

  private schedule(): void {
    if (this.pump || this.closing) return
    const run = Promise.resolve().then(async () => {
      try {
        while (!this.closing) {
          const claimed = this.claimNext()
          if (!claimed) break
          await this.processOne(claimed)
          this.waiting.get(claimed.id)?.resolve()
          this.waiting.delete(claimed.id)
        }
      } catch {
        // Background SQLite/I/O failures (e.g. disk full) must never become unhandled
        // rejections that terminate the sidecar writer.
      } finally {
        // A drain leaves unclaimed work for recovery. Never leave a completion RPC blocking shutdown.
        for (const waiter of this.waiting.values()) waiter.resolve()
        this.waiting.clear()
        this.pump = undefined
      }
    })
    this.pump = run.catch(() => {})
  }

  private claimNext(): IngestionRow | null {
    return this.q.write(() => {
      const row = this.q.db
        .prepare(
          `SELECT id,projectId,name,sourcePath,sha256,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
          FROM source_ingestion
          WHERE status='queued'
          ORDER BY createdAt ASC, rowid ASC
          LIMIT 1`,
        )
        .get() as unknown as IngestionRow | undefined
      if (!row) return null
      const now = new Date().toISOString()
      this.q.db
        .prepare("UPDATE source_ingestion SET status='parsing', updatedAt=? WHERE id=?")
        .run(now, row.id)
      return { ...row, status: 'parsing', updatedAt: now }
    })
  }

  private async processOne(row: IngestionRow): Promise<void> {
    try {
      if (row.sourceDocumentId) {
        const source = await runReprocess(this.q, this.library, row.id)
        this.estimates.record(row.updatedAt, source.pageCount)
        return
      }
      if (!/^[a-f0-9]{64}$/.test(row.sha256)) throw Error('source_changed')
      // The pump can already be running for another document when Retry counts this one.
      const probe = this.retryCounts.get(row.id)
      if (probe) await probe
      const stagedPath = this.library.stagedIngestionPath(row.id)
      const source = await this.library.importPDF(
        row.projectId,
        stagedPath,
        row.ocr === 1,
        (row.ocrModel ?? undefined) as OcrModel | undefined,
        row.layout,
        { name: row.name, expectedSha256: row.sha256 },
      )
      const now = new Date().toISOString()
      const obsolete = this.q.write(() => {
        const updated = this.q.db.prepare(`
          UPDATE source_ingestion
          SET status='succeeded', sourceDocumentId=?, sourcePath='', sha256='', errorCode=NULL, errorMessage=NULL, updatedAt=?
          WHERE projectId=? AND id=? AND status='parsing' AND sourceDocumentId IS NULL AND sha256=?
        `).run(source.documentId, now, row.projectId, row.id, source.sha256)
        if (!updated.changes) throw Error('source_changed')
        // Only failed uploads retain a content hash and have no document pin.
        // Leave other projects, live imports and all rereads untouched.
        return this.q.db.prepare(`
          DELETE FROM source_ingestion
          WHERE projectId=? AND sha256=? AND status='failed' AND sourceDocumentId IS NULL
          RETURNING id
        `).all(row.projectId, source.sha256) as { id: string }[]
      })
      this.estimates.record(row.updatedAt, source.pageCount)
      this.releaseCopies([row, ...obsolete])
    } catch (error) {
      const { code, message } = classifyIngestionError(error)
      const now = new Date().toISOString()
      try {
        this.q.write(() => {
          this.q.db
            .prepare(
              `UPDATE source_ingestion
              SET status='failed', errorCode=?, errorMessage=?, updatedAt=?
              WHERE id=? AND status='parsing'`,
            )
            .run(code, message, now, row.id)
        })
      } catch {
        // Ignore secondary SQLite write failure (e.g. disk full) so the pump exits cleanly.
      }
    } finally {
      this.estimates.forget(row.id)
    }
  }
}
