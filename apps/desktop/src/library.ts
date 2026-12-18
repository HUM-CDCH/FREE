import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, join, resolve, win32 } from 'node:path'
import type { ParsedDocument } from 'extraction/parsed-document'
import { keiExpManifestSchema, keiExpPageSchema, parsedDocumentFromKeiExp } from '../../studio/api/_kei_exp.ts'
import type { SourceCoverage } from '../../studio/shared/schemaSuggestionSource.contract.ts'
import { assertSchemaDefinitionSize } from './definition.ts'
import type { Inputs, Queue } from './queue.ts'
import type { OcrModel } from './models.ts'

export type Project = { id: string; name: string }
export type Source = {
  id: string; documentId: string; projectId: string; sha256: string; name: string
  generation: string; digest: string; info: Record<string, unknown>; runDir: string; pdf: string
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
export type Parse = (pdf: string, runDir: string, ocr: boolean, ocrModel?: OcrModel) =>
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

export const tables = `
CREATE TABLE IF NOT EXISTS project(
  id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK(length(trim(name))>0)
) STRICT;
CREATE TABLE IF NOT EXISTS document(
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  name TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(length(sha256)=64), UNIQUE(projectId,sha256)
) STRICT;
CREATE TABLE IF NOT EXISTS source_revision(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, documentId TEXT NOT NULL REFERENCES document ON DELETE CASCADE,
  generation TEXT NOT NULL, digest TEXT NOT NULL CHECK(length(digest)=64), manifest TEXT NOT NULL CHECK(length(manifest)=64),
  info TEXT NOT NULL CHECK(json_valid(info)),
  UNIQUE(documentId,generation)
) STRICT;` + extractionSchemaDdl + schemaRevisionDdl + `
CREATE INDEX IF NOT EXISTS project_jobs ON job(project);
`
const sourceQuery = `SELECT s.id,s.documentId,d.projectId,d.sha256,d.name,s.generation,s.digest,s.info,s.manifest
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

export function verify(source: ResultSource & Pick<Source, 'pdf' | 'info'>, publishing = false) {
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
  return hash
}

export class Library {
  private readonly q: Queue
  private readonly root: string
  private readonly parse: Parse
  private readonly parsing = new Map<string, string>()

  constructor(q: Queue, root: string, parse: Parse) {
    this.q = q
    this.root = resolve(root)
    this.parse = parse
    for (const sub of ['', 'pdfs', 'runs', 'staging']) {
      const dir = join(this.root, sub)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!lstatSync(dir).isDirectory()) throw Error('Unsafe archive')
    }
    flush(this.root, true)
    q.write(() => q.db.exec(tables))
  }

  create(name: string): Project {
    const id = randomUUID()
    name = name.trim()
    this.q.write(() => this.q.db.prepare('INSERT INTO project VALUES(?,?)').run(id, name))
    return { id, name }
  }
  rename(id: string, name: string) {
    if (!this.q.write(() => this.q.db.prepare('UPDATE project SET name=? WHERE id=?').run(name.trim(), id)).changes)
      throw Error('Unknown project')
  }
  projects(): Project[] {
    return this.q.db.prepare('SELECT * FROM project ORDER BY rowid').all().map(row => ({ ...row } as Project))
  }

  delete(id: string) {
    const { db } = this.q
    if (db.isTransaction || [...this.parsing.values()].includes(id)) throw Error('Project busy')
    this.q.write(() => {
      if (db.prepare("SELECT 1 FROM job WHERE project=? AND state='running'").get(id)) throw Error('Project busy')
      db.prepare('DELETE FROM job WHERE project=?').run(id)
      if (!db.prepare('DELETE FROM project WHERE id=?').run(id).changes) throw Error('Unknown project')
    })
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
    for (const sub of staging ? ['pdfs', 'runs', 'staging'] : ['pdfs', 'runs']) {
      const dir = join(this.root, sub)
      if (!lstatSync(dir).isDirectory()) throw Error('Unsafe archive')
      for (const name of readdirSync(dir)) {
        if (sub !== 'staging' && keep.has(name)) continue
        if (sub === 'pdfs' ? /^[a-f0-9]{64}\.pdf$/.test(name) : uuid.test(name))
          rmSync(join(dir, name), { force: true, recursive: sub !== 'pdfs', maxRetries: 3 })
      }
    }
  }

  private sourceRow(row: Record<string, unknown> | undefined, check = false): Source {
    if (!row || !uuid.test(String(row.id)) || !/^[a-f0-9]{64}$/.test(String(row.sha256))) throw Error('Invalid source')
    const { manifest, ...fields } = row
    const source = { ...fields, info: JSON.parse(String(row.info)), runDir: join(this.root, 'runs', String(row.id)),
      pdf: join(this.root, 'pdfs', row.sha256 + '.pdf') } as Source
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
    const { files } = this.published(sourceRevisionId)
    const pageCount = Number(files.manifest.page_count)
    const parts: string[] = []
    const pageSpans: SourcePageSpan[] = []
    let byteOffset = 0
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const { markdown } = files.checkedPage(pageNumber)
      if (typeof markdown !== 'string' || !markdown.isWellFormed()) throw Error('Invalid page')
      pageSpans.push({ pageNumber, start: byteOffset })
      parts.push(markdown)
      byteOffset += Buffer.byteLength(markdown, 'utf8')
      if (pageNumber < pageCount) byteOffset += 2 // '\n\n' separator in UTF-8
    }
    return { markdown: parts.join('\n\n'), pageSpans, pageCount }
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
  sources(projectId: string): Source[] {
    return this.q.db.prepare(sourceQuery + ` WHERE d.projectId=? AND s.ordinal=(
      SELECT max(ordinal) FROM source_revision WHERE documentId=d.id) ORDER BY d.rowid`)
      .all(projectId).map(row => this.sourceRow(row))
  }
  importPDF(projectId: string, path: string, ocr = false, ocrModel?: OcrModel): Promise<Source> {
    return this.ingest(projectId, path, ocr, undefined, ocrModel)
  }
  reprocess(sourceRevisionId: string, ocr: boolean, ocrModel?: OcrModel): Promise<Source> {
    const prior = this.source(sourceRevisionId)
    return this.ingest(prior.projectId, prior.pdf, ocr, prior, ocrModel)
  }

  private async ingest(projectId: string, path: string, ocr: boolean, prior?: Source, ocrModel?: OcrModel): Promise<Source> {
    const { db } = this.q
    if (!db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) throw Error('Unknown project')
    const name = prior?.name ?? basename(path)
    if (!isDocumentName(name)) throw Error('Invalid PDF')
    const id = randomUUID(), stage = join(this.root, 'staging', id)
    const copy = join(stage, 'source.pdf'), run = join(stage, 'run')
    mkdirSync(stage, { mode: 0o700 })
    this.parsing.set(id, projectId)
    try {
      const sha256 = pdfHash(path, copy)
      if (prior && prior.sha256 !== sha256) throw Error('PDF changed')
      const current = () => !prior && db.prepare(sourceQuery +
        ' WHERE d.projectId=? AND d.sha256=? ORDER BY s.ordinal DESC LIMIT 1').get(projectId, sha256)
      const existing = current()
      if (existing) return this.sourceRow(existing, true)
      mkdirSync(run)
      const rawInfo = await this.parse(copy, run, ocr, ocrModel)
      const info = projectSourceInfo(rawInfo)
      const concurrent = current()
      if (concurrent) return this.sourceRow(concurrent, true)
      const { generation, digest } = info
      const manifest = verify({ pdf: copy, runDir: run, generation, digest, sha256, info }, true)
      const documentId = prior?.documentId ?? randomUUID()
      const pdf = join(this.root, 'pdfs', sha256 + '.pdf'), runDir = join(this.root, 'runs', id)
      if (existsSync(pdf)) {
        if (pdfHash(pdf) !== sha256) throw Error('Stored PDF changed')
      } else renameSync(copy, pdf)
      renameSync(run, runDir)
      flush(join(this.root, 'pdfs'), true)
      flush(join(this.root, 'runs'), true)
      this.q.write(() => {
        if (!prior) db.prepare('INSERT INTO document VALUES(?,?,?,?)').run(documentId, projectId, name, sha256)
        db.prepare('INSERT INTO source_revision(id,documentId,generation,digest,manifest,info) VALUES(?,?,?,?,?,?)')
          .run(id, documentId, generation, digest, manifest, JSON.stringify(info))
      })
      return { id, documentId, projectId, sha256, name, generation, digest, info, pdf, runDir }
    } finally {
      this.parsing.delete(id)
      rmSync(stage, { recursive: true, force: true, maxRetries: 3 })
    }
  }

  saveSchema(projectId: string, definition: unknown): Schema {
    assertSchemaDefinitionSize(definition)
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
