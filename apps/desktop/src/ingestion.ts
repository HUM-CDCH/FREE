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
import { batchTables } from './batch.ts'
import { displayName, isDocumentName, normalizeSourceLayout, type Library, type SourceLayout } from './library.ts'
import type { OcrModel } from './models.ts'
import type { Queue } from './queue.ts'

export const MAX_QUEUED_INGESTIONS_PER_CALL = 50

const KNOWN_INGESTION_ERRORS: Record<string, string> = {
  layout_missing: 'Layout model weights are not installed.',
  ocr_missing: 'OCR model weights are not installed.',
  invalid_pdf: 'This file is not a valid PDF document.',
  invalid_pdf_size: 'This PDF exceeds the 100 MiB size limit or is empty.',
  conversion_failed: 'Document conversion failed.',
  unknown_project: 'This project no longer exists.',
  source_changed: 'The source file changed while importing.',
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
  private closing = false

  constructor(
    private readonly q: Queue,
    private readonly library: Library,
    private readonly containsSensitiveIn?: (texts: readonly string[]) => Promise<boolean>,
  ) {
    this.q.write(() => this.q.db.exec(batchTables))
  }

  private assertProject(projectId: string) {
    if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) {
      throw Error('unknown_project')
    }
  }

  private canRetryRow(row: Pick<IngestionRow, 'id' | 'sha256'>): boolean {
    if (!/^[a-f0-9]{64}$/.test(row.sha256)) return false
    try {
      return existsSync(this.library.stagedIngestionPath(row.id))
    } catch {
      return false
    }
  }

  private projectRow(row: IngestionRow): SourceIngestion | null {
    const base = {
      workflowId: row.id,
      name: displayName(row.name),
      createdAt: row.createdAt,
    }
    if (row.status === 'queued') {
      return sourceIngestionSchema.parse({ ...base, status: 'queued' })
    }
    if (row.status === 'parsing') {
      return sourceIngestionSchema.parse({ ...base, status: 'parsing' })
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
    return sourceIngestionSchema.parse({
      ...base,
      status: 'failed',
      completedAt: row.updatedAt,
      failure: {
        code: row.errorCode || 'conversion_failed',
        message: row.errorMessage || KNOWN_INGESTION_ERRORS.conversion_failed!,
      },
      ...(canRetry ? { retryable: true as const } : {}),
    })
  }

  /** Marks interrupted queued/parsing rows from a previous crash as failed & retryable. */
  recover(): number {
    const now = new Date().toISOString()
    return this.q.write(() => {
      const res = this.q.db
        .prepare(
          `UPDATE source_ingestion
          SET status='failed', errorCode='interrupted', errorMessage=?, updatedAt=?
          WHERE status IN ('queued','parsing')`,
        )
        .run(KNOWN_INGESTION_ERRORS.interrupted!, now)
      return Number(res.changes)
    })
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
      if (inserted.some(row => row.status === 'queued')) {
        this.schedule()
      }
      const ingestions = inserted.map(row => this.projectRow(row)!)
      return {
        ingestions,
        workflowIds: ingestions.map(i => i.workflowId),
      }
    } catch (error) {
      for (const item of staged) {
        if (item.sha256) this.library.removeStagedIngestion(item.id)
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
        WHERE projectId=?
        ORDER BY createdAt DESC, rowid DESC
        LIMIT 200`,
      )
      .all(projectId) as unknown as IngestionRow[]

    const byId = new Map<string, SourceIngestion>()
    const ingestions: SourceIngestion[] = []
    for (const row of rows) {
      const projected = this.projectRow(row)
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
      const projected = named ? this.projectRow(named) : null
      if (projected) {
        byId.set(projected.workflowId, projected)
        ingestions.push(projected)
      } else {
        absent.push(id)
      }
    }

    return sourceIngestionListingSchema.parse({ ingestions, absent })
  }

  retry(projectId: string, id: string):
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
      } {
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
    if (row.status === 'queued' || row.status === 'parsing') {
      return { kind: 'admitted', workflowId: row.id }
    }
    if (row.status === 'succeeded') {
      if (!row.sourceDocumentId) throw Error('invalid_source')
      const source = this.library.sourceByDocument(projectId, row.sourceDocumentId, false)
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
          SET status='queued', errorCode=NULL, errorMessage=NULL, updatedAt=?
          WHERE id=? AND projectId=? AND status='failed'`,
        )
        .run(now, id, projectId)
      if (!res.changes) throw Error('unknown_ingestion')
    })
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
        }
      } catch {
        // Background SQLite/I/O failures (e.g. disk full) must never become unhandled
        // rejections that terminate the sidecar writer.
      } finally {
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
      if (!/^[a-f0-9]{64}$/.test(row.sha256)) throw Error('source_changed')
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
      this.q.write(() => {
        this.q.db
          .prepare(
            `UPDATE source_ingestion
            SET status='succeeded', sourceDocumentId=?, sourcePath='', sha256='', errorCode=NULL, errorMessage=NULL, updatedAt=?
            WHERE id=?`,
          )
          .run(source.documentId, now, row.id)
      })
      this.library.removeStagedIngestion(row.id)
    } catch (error) {
      const { code, message } = classifyIngestionError(error)
      const now = new Date().toISOString()
      try {
        this.q.write(() => {
          this.q.db
            .prepare(
              `UPDATE source_ingestion
              SET status='failed', errorCode=?, errorMessage=?, updatedAt=?
              WHERE id=?`,
            )
            .run(code, message, now, row.id)
        })
      } catch {
        // Ignore secondary SQLite write failure (e.g. disk full) so the pump exits cleanly.
      }
    }
  }
}
