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

function projectRow(row: IngestionRow): SourceIngestion | null {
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
  const canRetry = row.sourcePath.length > 0 && existsSync(row.sourcePath)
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

    const baseMs = Date.now()
    const inserted: IngestionRow[] = []
    this.q.write(() => {
      this.assertProject(projectId)
      const insert = this.q.db.prepare(`
        INSERT INTO source_ingestion(
          id,projectId,name,sourcePath,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
        ) VALUES(?,?,?,?,?,?,?,'queued',NULL,NULL,NULL,?,?)
      `)
      for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i]!
        const ts = new Date(baseMs + i).toISOString()
        insert.run(
          item.id,
          projectId,
          item.name,
          item.path,
          item.layout,
          ocr ? 1 : 0,
          ocrModel ?? null,
          ts,
          ts,
        )
        inserted.push({
          id: item.id,
          projectId,
          name: item.name,
          sourcePath: item.path,
          layout: item.layout,
          ocr: ocr ? 1 : 0,
          ocrModel: ocrModel ?? null,
          status: 'queued',
          sourceDocumentId: null,
          errorCode: null,
          errorMessage: null,
          createdAt: ts,
          updatedAt: ts,
        })
      }
    })
    this.schedule()
    const ingestions = inserted.map(row => projectRow(row)!)
    return {
      ingestions,
      workflowIds: ingestions.map(i => i.workflowId),
    }
  }

  list(projectId: string, workflowIds: readonly string[] = []): SourceIngestionListing {
    this.assertProject(projectId)
    if (workflowIds.length > MAX_NAMED_INGESTIONS) throw Error('invalid_request')
    const rows = this.q.db
      .prepare(
        `SELECT id,projectId,name,sourcePath,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
        FROM source_ingestion
        WHERE projectId=?
        ORDER BY createdAt DESC, rowid DESC
        LIMIT 200`,
      )
      .all(projectId) as unknown as IngestionRow[]

    const byId = new Map<string, SourceIngestion>()
    const ingestions: SourceIngestion[] = []
    for (const row of rows) {
      const projected = projectRow(row)
      if (!projected) continue
      byId.set(projected.workflowId, projected)
      ingestions.push(projected)
    }

    const absent: string[] = []
    for (const id of workflowIds) {
      if (byId.has(id)) continue
      const named = this.q.db
        .prepare(
          `SELECT id,projectId,name,sourcePath,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
          FROM source_ingestion
          WHERE projectId=? AND id=?`,
        )
        .get(projectId, id) as unknown as IngestionRow | undefined
      const projected = named ? projectRow(named) : null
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
        `SELECT id,projectId,name,sourcePath,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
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
    if (!row.sourcePath || !existsSync(row.sourcePath)) {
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
    this.pump = Promise.resolve().then(async () => {
      try {
        while (!this.closing) {
          const claimed = this.claimNext()
          if (!claimed) break
          await this.processOne(claimed)
        }
      } finally {
        this.pump = undefined
      }
    })
  }

  private claimNext(): IngestionRow | null {
    return this.q.write(() => {
      const row = this.q.db
        .prepare(
          `SELECT id,projectId,name,sourcePath,layout,ocr,ocrModel,status,sourceDocumentId,errorCode,errorMessage,createdAt,updatedAt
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
      const source = await this.library.importPDF(
        row.projectId,
        row.sourcePath,
        row.ocr === 1,
        (row.ocrModel ?? undefined) as OcrModel | undefined,
        row.layout,
      )
      const now = new Date().toISOString()
      this.q.write(() => {
        this.q.db
          .prepare(
            `UPDATE source_ingestion
            SET status='succeeded', sourceDocumentId=?, sourcePath='', errorCode=NULL, errorMessage=NULL, updatedAt=?
            WHERE id=?`,
          )
          .run(source.documentId, now, row.id)
      })
    } catch (error) {
      const { code, message } = classifyIngestionError(error)
      const now = new Date().toISOString()
      this.q.write(() => {
        this.q.db
          .prepare(
            `UPDATE source_ingestion
            SET status='failed', errorCode=?, errorMessage=?, updatedAt=?
            WHERE id=?`,
          )
          .run(code, message, now, row.id)
      })
    }
  }
}
