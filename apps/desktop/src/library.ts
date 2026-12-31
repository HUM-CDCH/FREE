import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, join, resolve, win32 } from 'node:path'
import type { ParsedDocument } from 'extraction/parsed-document'
import { keiExpManifestSchema, keiExpPageSchema, parsedDocumentFromKeiExp } from '../../studio/api/_kei_exp.ts'
import type { SourceCoverage } from '../../studio/shared/schemaSuggestionSource.contract.ts'
import { assertCalculationScope, assertSchemaDefinitionSize } from './definition.ts'
import { savedSchemaDefinitionSchema } from 'extraction/schema'
import type { Inputs, Queue } from './queue.ts'
import { reindexSurvivingBatches } from './batch-identity.ts'
import type { OcrModel } from './models.ts'
import type { PageCounter } from './pdf-page-count.ts'

export type Project = { id: string; name: string; createdAt: string }
export type SourceLayout = 'single' | 'spread'
export type Source = {
  id: string; documentId: string; projectId: string; sha256: string; name: string
  createdAt: string; pageCount: number
  generation: string; digest: string; info: Record<string, unknown>; runDir: string; pdf: string
}
export function hasIncompletePages(pages: unknown): boolean {
  return Array.isArray(pages) && pages.length > 0
}

export function normalizeSourceLayout(layout?: string | null): SourceLayout {
  if (layout == null || layout === 'single' || layout === 'pages') return 'single'
  if (layout === 'spread' || layout === 'spreads') return 'spread'
  throw Error('invalid_request')
}
export type SchemaOrigin = 'suggestion' | 'researcher-edit' | 'model-edit'
export type Schema = {
  id: string
  projectId: string
  extractionSchemaId: string
  revisionNumber: number
  origin: SchemaOrigin
  summary: string
  createdAt: string
  sourceCoverage: SourceCoverage | null
  definition: unknown
  approved: boolean
  stabilisedAt: string | null
}
export type StateSchema = Omit<Schema, 'definition'> & { definition?: unknown }
export const STATE_SCHEMAS_DEFINITION_BUDGET_BYTES = 16 * 1024 * 1024
export type SourcePageSpan = { readonly pageNumber: number; readonly start: number }
export type DocumentMarkdown = { markdown: string; pageSpans: SourcePageSpan[]; pageCount: number }
export type Parse = (pdf: string, runDir: string, ocr: boolean, ocrModel?: OcrModel, layout?: SourceLayout) =>
  Promise<{ generation: string; digest: string; [key: string]: unknown }>

export const extractionSchemaDdl = `
CREATE TABLE IF NOT EXISTS extraction_schema(
  ordinal INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  name TEXT NOT NULL CHECK(length(trim(name))>0),
  createdAt TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS project_extraction_schema ON extraction_schema(projectId,ordinal);`

export const schemaRevisionDdl = `
CREATE TABLE IF NOT EXISTS schema_revision(
  ordinal INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  extractionSchemaId TEXT NOT NULL REFERENCES extraction_schema(id) ON DELETE CASCADE,
  revisionNumber INTEGER NOT NULL CHECK(revisionNumber>0),
  origin TEXT NOT NULL CHECK(origin IN ('suggestion','researcher-edit','model-edit')),
  summary TEXT NOT NULL CHECK(length(trim(summary))>0),
  createdAt TEXT NOT NULL,
  sourceCoverage TEXT CHECK(sourceCoverage IS NULL OR json_valid(sourceCoverage)),
  definition TEXT NOT NULL CHECK(json_valid(definition)),
  approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0,1)),
  stabilisedAt TEXT,
  UNIQUE(extractionSchemaId,revisionNumber)
) STRICT;
CREATE INDEX IF NOT EXISTS project_schema ON schema_revision(projectId,ordinal);
CREATE INDEX IF NOT EXISTS schema_revision_chain ON schema_revision(extractionSchemaId,revisionNumber);`

export const projectDdl = `
CREATE TABLE IF NOT EXISTS project(
  id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(trim(name))>0),
  createdAt TEXT NOT NULL
) STRICT;`

export const documentDdl = `
CREATE TABLE IF NOT EXISTS document(
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  name TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  createdAt TEXT NOT NULL,
  pageCount INTEGER NOT NULL DEFAULT 0 CHECK(pageCount>=0),
  UNIQUE(projectId,sha256)
) STRICT;`

export const tables = projectDdl + documentDdl + `
CREATE TABLE IF NOT EXISTS source_revision(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, documentId TEXT NOT NULL REFERENCES document ON DELETE CASCADE,
  generation TEXT NOT NULL, digest TEXT NOT NULL CHECK(length(digest)=64), manifest TEXT NOT NULL CHECK(length(manifest)=64),
  info TEXT NOT NULL CHECK(json_valid(info)),
  UNIQUE(documentId,generation)
) STRICT;` + extractionSchemaDdl + schemaRevisionDdl + `
CREATE INDEX IF NOT EXISTS project_jobs ON job(project);
`
const sourceQuery = `SELECT s.id,s.documentId,d.projectId,d.sha256,d.name,d.createdAt,d.pageCount,s.generation,s.digest,s.info,s.manifest
  FROM source_revision s JOIN document d ON d.id=s.documentId`
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

function projectPhaseInfo(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const src = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (typeof src.model === 'string') out.model = src.model
  if (typeof src.version === 'string') out.version = src.version
  if (typeof src.device === 'string') out.device = src.device
  if (typeof src.fallback === 'string') out.fallback = src.fallback
  return out
}

export function projectSourceInfo(info: { generation: string; digest: string; [key: string]: unknown }): {
  generation: string
  digest: string
  layout?: Record<string, unknown>
  ocr?: Record<string, unknown> | null
  incompletePages?: number[]
} {
  const projected: {
    generation: string
    digest: string
    layout?: Record<string, unknown>
    ocr?: Record<string, unknown> | null
    incompletePages?: number[]
  } = { generation: info.generation, digest: info.digest }
  const layout = projectPhaseInfo(info.layout)
  if (layout !== undefined) projected.layout = layout
  if (info.ocr === null) projected.ocr = null
  else {
    const ocr = projectPhaseInfo(info.ocr)
    if (ocr !== undefined) projected.ocr = ocr
  }
  if (Array.isArray(info.incompletePages) && info.incompletePages.every(n => Number.isInteger(n) && n > 0)) {
    projected.incompletePages = [...info.incompletePages]
  }
  return projected
}

// Stored names are labels, never paths. POSIX labels can contain a colon or a backslash.
export function isDocumentName(name: string) {
  return !!name && !/[\0/]|^\\|^[a-z]:[^\\]*\\|(?:^|\\)\.{1,2}(?:\\|$)/i.test(name)
}

export function displayName(name: string) {
  return isDocumentName(name) ? name : win32.basename(name)
}

export function flush(path: string, directory = false) {
  if (directory && process.platform === 'win32') return
  const fd = openSync(path, directory ? 'r' : 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function pdfHash(path: string, copy?: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size < 5 || stat.size > 100 * 1024 * 1024) throw Error('Invalid PDF size')
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  const input = openSync(path, 'r')
  let out: number | undefined
  try {
    if (copy) out = openSync(copy, 'wx', 0o600)
    let remaining = stat.size
    while (remaining) {
      const read = readSync(input, chunk, 0, Math.min(remaining, chunk.length), null)
      if (!read || remaining === stat.size && (read < 5 || chunk.toString('latin1', 0, 5) !== '%PDF-'))
        throw Error('Invalid PDF')
      const bytes = chunk.subarray(0, read)
      hash.update(bytes)
      if (out !== undefined) writeFileSync(out, bytes)
      remaining -= read
    }
    if (readSync(input, chunk, 0, 1, null)) throw Error('PDF changed')
    if (out !== undefined) fsyncSync(out)
    return hash.digest('hex')
  } finally {
    closeSync(input)
    if (out !== undefined) closeSync(out)
  }
}

type ResultSource = Pick<Source, 'runDir' | 'generation' | 'digest' | 'sha256'>

function resultFiles({ runDir, generation, digest, sha256 }: ResultSource, publishing = false) {
  const result = join(runDir, 'result'), pages = join(result, 'pages')
  if (![runDir, result, pages].every(path => lstatSync(path).isDirectory()))
    throw Error('Source changed')
  function read(path: string, limitMiB: number) {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limitMiB * 1024 * 1024) throw Error('Invalid result file')
    if (publishing) flush(path)
    return readFileSync(path)
  }
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const raw = read(join(result, 'result.json'), 32)
  const manifest = JSON.parse(decode.decode(raw)), count = manifest.page_count
  if (!generation || manifest.result_version !== 5 ||
      manifest.generation !== generation || manifest.recipe.source_sha256 !== sha256 || manifest.digest !== digest ||
      !Number.isInteger(count) || count < 1 || count > 2000) throw Error('Invalid manifest')
  function readPage(n: number) {
    if (!Number.isInteger(n) || n < 1 || n > count || !manifest.pages[n]?.sha256) throw Error('Invalid page')
    const bytes = read(join(pages, n + '.json'), 128)
    if (sha(bytes) !== manifest.pages[n].sha256) throw Error('Invalid page')
    return decode.decode(bytes)
  }
  function checkedPage(n: number) {
    const data = JSON.parse(readPage(n))
    if (typeof data.complete !== 'boolean' || data.complete !== manifest.pages[n].complete ||
        data.page !== n || data.generation !== generation) throw Error('Invalid page')
    return data
  }
  return { result, pages, manifest, hash: sha(raw), readPage, checkedPage }
}

function verifyWithMeta(source: ResultSource & Pick<Source, 'pdf' | 'info'>, publishing = false) {
  const { runDir, digest, sha256, pdf } = source
  if (pdfHash(pdf) !== sha256) throw Error('Source changed')
  const { result, pages, manifest, hash, checkedPage } = resultFiles(source, publishing)
  const keys = Object.keys(manifest.pages).sort()
  if (manifest.page_count !== keys.length || readdirSync(pages).length !== keys.length) throw Error('Invalid manifest')
  const hashes: Record<string, string> = {}
  const incomplete: number[] = []
  for (let n = 1; n <= keys.length; n++) {
    if (!checkedPage(n).complete) incomplete.push(n)
    hashes[n] = manifest.pages[n].sha256
  }
  if (manifest.status !== (incomplete.length ? 'incomplete' : 'success') ||
      JSON.stringify(source.info.incompletePages ?? []) !== JSON.stringify(incomplete))
    throw Error('Inconsistent incomplete page list')
  // Match pagefile.result_digest: Python sorts decimal keys as strings, including "10" before "2".
  if (sha(JSON.stringify({ pages: hashes }, ['pages', ...keys])) !== digest) throw Error('Invalid digest')
  if (publishing) for (const dir of [pages, result, runDir]) flush(dir, true)
  return { hash, pageCount: keys.length }
}

export function verify(source: ResultSource & Pick<Source, 'pdf' | 'info'>, publishing = false) {
  return verifyWithMeta(source, publishing).hash
}

export class Library {
  private readonly q: Queue
  private readonly root: string
  private readonly parse: Parse
  private readonly parsing = new Map<string, { projectId: string; documentId?: string }>()
  private readonly stagingIngestions = new Map<string, string>()

  constructor(q: Queue, root: string, parse: Parse, readonly countIngestionPages?: PageCounter) {
    this.q = q
    this.root = resolve(root)
    this.parse = parse
    for (const sub of ['', 'pdfs', 'runs', 'staging', 'ingestions']) {
      const dir = join(this.root, sub)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!lstatSync(dir).isDirectory()) throw Error('Unsafe archive')
    }
    flush(this.root, true)
    q.write(() => q.db.exec(tables))
  }

  stagedIngestionPath(ingestionId: string): string {
    if (!uuid.test(ingestionId)) throw Error('Invalid source')
    return join(this.root, 'ingestions', `${ingestionId}.pdf`)
  }

  stageIngestionPdf(projectId: string, ingestionId: string, sourcePath: string): { stagedPath: string; sha256: string } {
    const dir = join(this.root, 'ingestions')
    if (!uuid.test(ingestionId) || !lstatSync(dir).isDirectory()) throw Error('Unsafe archive')
    const stagedPath = join(dir, `${ingestionId}.pdf`)
    this.stagingIngestions.set(ingestionId, projectId)
    try {
      const sha256 = pdfHash(sourcePath, stagedPath)
      flush(dir, true)
      return { stagedPath, sha256 }
    } catch (error) {
      this.stagingIngestions.delete(ingestionId)
      rmSync(stagedPath, { force: true, maxRetries: 3 })
      throw error
    }
  }

  finishStagingIngestion(ingestionId: string): void {
    this.stagingIngestions.delete(ingestionId)
  }

  removeStagedIngestion(ingestionId: string): void {
    if (!uuid.test(ingestionId)) return
    rmSync(join(this.root, 'ingestions', `${ingestionId}.pdf`), { force: true, maxRetries: 3 })
  }

  create(name: string): Project {
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    name = name.trim()
    this.q.write(() => this.q.db.prepare('INSERT INTO project(id,name,createdAt) VALUES(?,?,?)').run(id, name, createdAt))
    return { id, name, createdAt }
  }
  rename(id: string, name: string) {
    if (!this.q.write(() => this.q.db.prepare('UPDATE project SET name=? WHERE id=?').run(name.trim(), id)).changes)
      throw Error('Unknown project')
  }
  projects(): Project[] {
    return this.q.db.prepare('SELECT id,name,createdAt FROM project ORDER BY rowid').all().map(row => ({
      id: String(row.id),
      name: String(row.name),
      createdAt: String(row.createdAt),
    }))
  }

  delete(id: string, onCommitted?: () => void) {
    const { db } = this.q
    if (
      db.isTransaction ||
      [...this.parsing.values()].some(entry => entry.projectId === id) ||
      [...this.stagingIngestions.values()].includes(id)
    ) {
      throw Error('Project busy')
    }
    this.q.write(() => {
      // Only an actively running job fences project deletion; queued jobs belonging to the deleted project
      // are removed with the project and their admission pins are pruned immediately by Workspace.
      if (db.prepare("SELECT 1 FROM job WHERE project=? AND state='running'").get(id)) throw Error('Project busy')
      if (
        db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_ingestion'").get() &&
        db.prepare("SELECT 1 FROM source_ingestion WHERE projectId=? AND status IN ('queued','parsing') LIMIT 1").get(id)
      ) {
        throw Error('Project busy')
      }
      db.prepare('DELETE FROM job WHERE project=?').run(id)
      if (!db.prepare('DELETE FROM project WHERE id=?').run(id).changes) throw Error('Unknown project')
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preference'").get())
        db.prepare('DELETE FROM preference WHERE key=?').run('activeTemplate:' + id)
    })
    onCommitted?.()
    this.collect(false)
  }

  // Check ownership and import activity before interrupting any model calls. Compare the
  // same set of jobs and source revisions under the write lock after the worker exits.
  documentDeletionScope(projectId: string, sourceDocumentId: string) {
    const { db } = this.q
    if (!db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) throw Error('Unknown project')
    if (!db.prepare('SELECT 1 FROM document WHERE id=? AND projectId=?').get(sourceDocumentId, projectId))
      throw Error('Invalid source')
    if ([...this.parsing.values()].some(entry => entry.documentId === sourceDocumentId) ||
      (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_ingestion'").get() &&
        db.prepare("SELECT 1 FROM source_ingestion WHERE projectId=? AND sourceDocumentId=? AND status IN ('queued','parsing') LIMIT 1")
          .get(projectId, sourceDocumentId))) throw Error('document_busy')
    return JSON.stringify(db.prepare(`SELECT sr.id, j.id AS job FROM source_revision sr
      LEFT JOIN job j ON j.source=sr.id WHERE sr.documentId=? ORDER BY sr.ordinal, j.id`).all(sourceDocumentId))
  }

  deleteSourceDocument(projectId: string, sourceDocumentId: string, expectedScope?: string, onCommitted?: () => void) {
    const { db } = this.q
    if (db.isTransaction) throw Error('document_busy')
    this.q.write(() => {
      const currentScope = this.documentDeletionScope(projectId, sourceDocumentId)
      if (expectedScope !== undefined && expectedScope !== currentScope) throw Error('document_busy')
      const busyJob = db.prepare(`
        SELECT 1 FROM job j
        JOIN source_revision sr ON sr.id=j.source
        WHERE sr.documentId=? AND j.state IN ('queued','running')
        LIMIT 1
      `).get(sourceDocumentId)
      if (busyJob) throw Error('document_busy')
      const hasBatches = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='batch_extraction'").get()
      if (hasBatches) reindexSurvivingBatches(db, projectId, sourceDocumentId)
      db.prepare(`
        DELETE FROM job
        WHERE project=? AND source IN (SELECT id FROM source_revision WHERE documentId=?)
      `).run(projectId, sourceDocumentId)
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_reprocessing'").get()) {
        db.prepare(`DELETE FROM source_ingestion WHERE projectId=? AND sourceDocumentId=?
          AND id IN (SELECT workflowId FROM source_reprocessing)`).run(projectId, sourceDocumentId)
      }
      if (!db.prepare('DELETE FROM document WHERE id=? AND projectId=?').run(sourceDocumentId, projectId).changes) {
        throw Error('Invalid source')
      }
      if (hasBatches) {
        db.prepare(`
          DELETE FROM batch_extraction
          WHERE projectId=? AND NOT EXISTS (
            SELECT 1 FROM batch_extraction_member m WHERE m.batchId=batch_extraction.id
          )
        `).run(projectId)
      }
    })
    onCommitted?.()
    this.collect(false)
  }

  reconcile() {
    if (this.parsing.size || this.q.db.isTransaction) throw Error('Archive busy')
    this.collect(true)
  }

  // SQL is authoritative. Delete unreferenced names only after commit, never sweep active staging directories.
  private collect(staging: boolean) {
    const { db } = this.q
    const keep = new Set(db.prepare("SELECT sha256||'.pdf' AS name FROM document UNION SELECT id FROM source_revision")
      .all().map(row => row.name))
    const hasIngestions = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_ingestion'").get()
    const keepIngestions = new Set<string>(
      hasIngestions
        ? db.prepare("SELECT id||'.pdf' AS name FROM source_ingestion WHERE status IN ('queued','parsing','failed') AND length(sha256)=64")
            .all().map(row => String(row.name))
        : [],
    )
    for (const id of this.stagingIngestions.keys()) keepIngestions.add(`${id}.pdf`)
    for (const sub of staging ? ['pdfs', 'runs', 'ingestions', 'staging'] : ['pdfs', 'runs', 'ingestions']) {
      const dir = join(this.root, sub)
      if (!lstatSync(dir).isDirectory()) throw Error('Unsafe archive')
      for (const name of readdirSync(dir)) {
        if (sub === 'ingestions') {
          if (keepIngestions.has(name)) continue
          if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.pdf$/.test(name)) {
            rmSync(join(dir, name), { force: true, maxRetries: 3 })
          }
          continue
        }
        if (sub !== 'staging' && keep.has(name)) continue
        if (sub === 'pdfs' ? /^[a-f0-9]{64}\.pdf$/.test(name) : uuid.test(name))
          rmSync(join(dir, name), { force: true, recursive: sub !== 'pdfs', maxRetries: 3 })
      }
    }
  }

  private sourceRow(row: Record<string, unknown> | undefined, check = false): Source {
    if (!row || !uuid.test(String(row.id)) || !/^[a-f0-9]{64}$/.test(String(row.sha256))) throw Error('Invalid source')
    const { manifest, ...fields } = row
    const source = {
      ...fields,
      createdAt: String(row.createdAt ?? ''),
      pageCount: Number(row.pageCount ?? 0),
      info: JSON.parse(String(row.info)),
      runDir: join(this.root, 'runs', String(row.id)),
      pdf: join(this.root, 'pdfs', row.sha256 + '.pdf'),
    } as Source
    if (check && verify(source) !== manifest) throw Error('Manifest changed')
    return source
  }
  // Bind selective reads to the manifest verified when this revision was published.
  private published(id: string, inputs?: Inputs) {
    const row = this.q.db.prepare(sourceQuery + ' WHERE s.id=?').get(id)
    const source = this.sourceRow(row)
    if (inputs && (source.projectId !== inputs.projectId || source.generation !== inputs.generation ||
        source.digest !== inputs.sourceDigest || source.sha256 !== inputs.sourceSha256)) throw Error('Source changed')
    if (![this.root, join(this.root, 'runs')].every(dir => lstatSync(dir).isDirectory())) throw Error('Unsafe archive')
    const files = resultFiles(source)
    if (files.hash !== row!.manifest) throw Error('Manifest changed')
    return { source, files }
  }
  reviewSource(inputs: Inputs) {
    const { source, files } = this.published(inputs.sourceRevisionId, inputs)
    return { ...source, readPage: files.readPage }
  }
  markdown(id: string, page: number) {
    const { files } = this.published(id)
    const { markdown, complete } = files.checkedPage(page)
    if (typeof markdown !== 'string' || !markdown.isWellFormed()) throw Error('Invalid page')
    return { page, pageCount: files.manifest.page_count, markdown, complete }
  }
  documentMarkdown(sourceRevisionId: string): DocumentMarkdown {
    // Use the viewer's evidence and UTF-8 byte offsets, including furniture that
    // Docling omits from its own Markdown. Blank pages have no span.
    const { document, markdown } = this.parsedDocument(sourceRevisionId)
    const pageSpans = document.pages.flatMap(({ page_number, markdown_span }) =>
      markdown_span ? [{ pageNumber: page_number, start: markdown_span.start }] : [])
    return { markdown, pageSpans, pageCount: document.pages.length }
  }
  parsedDocument(sourceRevisionId: string): { document: ParsedDocument; markdown: string } {
    const { source, files } = this.published(sourceRevisionId)
    const pdfStat = lstatSync(source.pdf)
    if (!pdfStat.isFile() || pdfStat.nlink !== 1) throw Error('Source changed')
    const pageCount = Number(files.manifest.page_count)
    const rawManifest = files.manifest as Record<string, unknown>
    const manifest = keiExpManifestSchema.parse({
      ...rawManifest,
      started: rawManifest.started ?? null,
      seconds: rawManifest.seconds ?? null,
      incomplete: rawManifest.incomplete ?? null,
    })
    const pages = []
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const rawPage = files.checkedPage(pageNumber) as Record<string, unknown>
      pages.push(
        keiExpPageSchema.parse({
          ...rawPage,
          warnings: Array.isArray(rawPage.warnings) ? rawPage.warnings : [],
        }),
      )
    }
    const createdAt =
      typeof manifest.started === 'string' && !Number.isNaN(Date.parse(manifest.started))
        ? new Date(manifest.started)
        : new Date()
    const translated = parsedDocumentFromKeiExp(
      source.id,
      manifest,
      pages,
      {
        sha256: source.sha256,
        originalFilename: displayName(source.name),
        byteSize: pdfStat.size,
      },
      createdAt,
      { allowIncomplete: true },
    )
    return {
      document: translated.document,
      markdown: new TextDecoder('utf-8').decode(translated.markdown),
    }
  }
  source(id: string): Source {
    return this.sourceRow(this.q.db.prepare(sourceQuery + ' WHERE s.id=?').get(id), true)
  }
  sourceByDocument(projectId: string, documentId: string, check = true): Source {
    const row = this.q.db.prepare(
      sourceQuery + ' WHERE d.projectId=? AND d.id=? ORDER BY s.ordinal DESC LIMIT 1'
    ).get(projectId, documentId)
    return this.sourceRow(row, check)
  }
  firstSourceByDocument(projectId: string, documentId: string, check = true): Source {
    const row = this.q.db.prepare(
      sourceQuery + ' WHERE d.projectId=? AND d.id=? ORDER BY s.ordinal ASC LIMIT 1'
    ).get(projectId, documentId)
    return this.sourceRow(row, check)
  }
  sources(projectId: string): Source[] {
    return this.q.db.prepare(sourceQuery + ` WHERE d.projectId=? AND s.ordinal=(
      SELECT max(ordinal) FROM source_revision WHERE documentId=d.id) ORDER BY d.rowid`)
      .all(projectId).map(row => this.sourceRow(row))
  }
  importPDF(
    projectId: string,
    path: string,
    ocr = false,
    ocrModel?: OcrModel,
    layout?: SourceLayout,
    options?: { name?: string; expectedSha256?: string },
  ): Promise<Source> {
    return this.ingest(projectId, path, ocr, undefined, ocrModel, layout, options)
  }
  reprocess(sourceRevisionId: string, ocr: boolean, ocrModel?: OcrModel, layout?: SourceLayout,
            onPublish?: (revisionId: string, pageCount: number) => void): Promise<Source> {
    const prior = this.source(sourceRevisionId)
    if (this.sourceByDocument(prior.projectId, prior.documentId, false).id !== prior.id) throw Error('stale_source')
    return this.ingest(prior.projectId, prior.pdf, ocr, prior, ocrModel, layout, { onPublish })
  }

  private async ingest(
    projectId: string,
    path: string,
    ocr: boolean,
    prior?: Source,
    ocrModel?: OcrModel,
    layout?: SourceLayout,
    options?: { name?: string; expectedSha256?: string; onPublish?: (revisionId: string, pageCount: number) => void },
  ): Promise<Source> {
    const { db } = this.q
    if (!db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) throw Error('Unknown project')
    const name = prior?.name ?? options?.name ?? basename(path)
    if (!isDocumentName(name)) throw Error('Invalid PDF')
    const id = randomUUID(), stage = join(this.root, 'staging', id)
    const copy = join(stage, 'source.pdf'), run = join(stage, 'run')
    mkdirSync(stage, { mode: 0o700 })
    this.parsing.set(id, { projectId, ...(prior ? { documentId: prior.documentId } : {}) })
    try {
      const sha256 = pdfHash(path, copy)
      if (prior && prior.sha256 !== sha256) throw Error('PDF changed')
      if (options?.expectedSha256 && sha256 !== options.expectedSha256) throw Error('Source changed')
      const current = () => !prior && db.prepare(sourceQuery +
        ' WHERE d.projectId=? AND d.sha256=? ORDER BY s.ordinal DESC LIMIT 1').get(projectId, sha256)
      const existing = current()
      if (existing) return this.sourceRow(existing, true)
      mkdirSync(run)
      const rawInfo = await this.parse(copy, run, ocr, ocrModel, layout)
      const info = projectSourceInfo(rawInfo)
      const concurrent = current()
      if (concurrent) return this.sourceRow(concurrent, true)
      const { generation, digest } = info
      const { hash: manifest, pageCount } = verifyWithMeta({ pdf: copy, runDir: run, generation, digest, sha256, info }, true)
      // A first import may expose unread pages for recovery. A reread must not
      // retire the current revision until every page has been verified.
      if (prior && info.incompletePages?.length) throw Error('source_incomplete')
      const documentId = prior?.documentId ?? randomUUID()
      const createdAt = prior?.createdAt ?? new Date().toISOString()
      const pdf = join(this.root, 'pdfs', sha256 + '.pdf'), runDir = join(this.root, 'runs', id)
      if (existsSync(pdf)) {
        if (pdfHash(pdf) !== sha256) throw Error('Stored PDF changed')
      } else renameSync(copy, pdf)
      renameSync(run, runDir)
      flush(join(this.root, 'pdfs'), true)
      flush(join(this.root, 'runs'), true)
      this.q.write(() => {
        if (!prior) {
          db.prepare('INSERT INTO document(id,projectId,name,sha256,createdAt,pageCount) VALUES(?,?,?,?,?,?)')
            .run(documentId, projectId, name, sha256, createdAt, pageCount)
        } else {
          if (this.sourceByDocument(projectId, documentId, false).id !== prior.id) throw Error('stale_source')
          db.prepare('UPDATE document SET pageCount=? WHERE id=?').run(pageCount, documentId)
        }
        db.prepare('INSERT INTO source_revision(id,documentId,generation,digest,manifest,info) VALUES(?,?,?,?,?,?)')
          .run(id, documentId, generation, digest, manifest, JSON.stringify(info))
        options?.onPublish?.(id, pageCount)
      })
      return { id, documentId, projectId, sha256, name, createdAt, pageCount, generation, digest, info, pdf, runDir }
    } finally {
      this.parsing.delete(id)
      rmSync(stage, { recursive: true, force: true, maxRetries: 3 })
    }
  }

  saveSchema(projectId: string, definition: unknown): Schema {
    assertSchemaDefinitionSize(definition)
    const parsed = savedSchemaDefinitionSchema.safeParse(definition)
    if (parsed.success) assertCalculationScope(parsed.data)
    const id = randomUUID()
    const now = new Date().toISOString()
    this.q.write(() => {
      if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId))
        throw Error('Unknown project')
      const existing = this.q.db.prepare(
        'SELECT id FROM extraction_schema WHERE projectId=? ORDER BY ordinal DESC LIMIT 1'
      ).get(projectId)
      const extractionSchemaId = existing ? String(existing.id) : randomUUID()
      if (!existing) {
        this.q.db.prepare('INSERT INTO extraction_schema(id,projectId,name,createdAt) VALUES(?,?,?,?)')
          .run(extractionSchemaId, projectId, 'Extraction Template', now)
      }
      const next = this.q.db.prepare(
        'SELECT coalesce(max(revisionNumber),0)+1 AS n FROM schema_revision WHERE extractionSchemaId=?'
      ).get(extractionSchemaId)
      const revisionNumber = Number(next!.n)
      const summary = revisionNumber === 1 ? 'Initial schema' : 'Saved template revision'
      this.q.db.prepare(`
        INSERT INTO schema_revision(
          id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt
        ) VALUES(?,?,?,?,?,?,?,?,?,0,NULL)
      `).run(id, projectId, extractionSchemaId, revisionNumber, 'researcher-edit', summary, now, null, JSON.stringify(definition))
    })
    return this.schema(id)
  }
  private schemaRow(row: Record<string, unknown> | undefined): Schema {
    if (!row) throw Error('Unknown schema')
    return {
      id: String(row.id),
      projectId: String(row.projectId),
      extractionSchemaId: String(row.extractionSchemaId),
      revisionNumber: Number(row.revisionNumber),
      origin: String(row.origin) as SchemaOrigin,
      summary: String(row.summary),
      createdAt: String(row.createdAt),
      sourceCoverage: row.sourceCoverage == null ? null : (JSON.parse(String(row.sourceCoverage)) as SourceCoverage),
      definition: JSON.parse(String(row.definition)),
      approved: row.approved === 1,
      stabilisedAt: row.stabilisedAt == null ? null : String(row.stabilisedAt),
    }
  }
  schemas(projectId: string): Schema[] {
    return this.q.db.prepare('SELECT * FROM schema_revision WHERE projectId=? ORDER BY ordinal')
      .all(projectId).map(row => this.schemaRow(row))
  }
  latestSchemas(
    projectId: string,
    maxDefinitionBytes = STATE_SCHEMAS_DEFINITION_BUDGET_BYTES,
  ): StateSchema[] {
    const rows = this.q.db.prepare(`
      SELECT sr.id,sr.projectId,sr.extractionSchemaId,sr.revisionNumber,sr.origin,sr.summary,
             sr.createdAt,sr.sourceCoverage,sr.approved,sr.stabilisedAt,
             length(CAST(sr.definition AS BLOB)) AS defBytes
      FROM schema_revision sr
      WHERE sr.projectId=?
        AND sr.revisionNumber=(
          SELECT max(sr2.revisionNumber)
          FROM schema_revision sr2
          WHERE sr2.extractionSchemaId=sr.extractionSchemaId
        )
      ORDER BY sr.ordinal ASC
    `).all(projectId)
    const includedIds = new Set<string>()
    let usedBytes = 0
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!
      const defBytes = Number(row.defBytes)
      if (Number.isFinite(defBytes) && usedBytes + defBytes <= maxDefinitionBytes) {
        usedBytes += defBytes
        includedIds.add(String(row.id))
      }
    }
    const readDef = includedIds.size > 0
      ? this.q.db.prepare('SELECT definition FROM schema_revision WHERE id=?')
      : null
    return rows.map(row => {
      const id = String(row.id)
      const base: StateSchema = {
        id,
        projectId: String(row.projectId),
        extractionSchemaId: String(row.extractionSchemaId),
        revisionNumber: Number(row.revisionNumber),
        origin: String(row.origin) as SchemaOrigin,
        summary: String(row.summary),
        createdAt: String(row.createdAt),
        sourceCoverage: row.sourceCoverage == null ? null : (JSON.parse(String(row.sourceCoverage)) as SourceCoverage),
        approved: row.approved === 1,
        stabilisedAt: row.stabilisedAt == null ? null : String(row.stabilisedAt),
      }
      if (readDef && includedIds.has(id)) {
        const defRow = readDef.get(id)
        if (defRow && typeof defRow.definition === 'string') {
          base.definition = JSON.parse(defRow.definition)
        }
      }
      return base
    })
  }
  schema(id: string): Schema {
    return this.schemaRow(this.q.db.prepare('SELECT * FROM schema_revision WHERE id=?').get(id))
  }
  approve(id: string) {
    const now = new Date().toISOString()
    if (!this.q.write(() =>
      this.q.db.prepare('UPDATE schema_revision SET approved=1, stabilisedAt=coalesce(stabilisedAt,?) WHERE id=?').run(now, id)
    ).changes)
      throw Error('Unknown schema')
  }
}
