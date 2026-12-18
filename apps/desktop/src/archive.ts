import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SavedSchemaDefinition, SchemaNode } from 'extraction/schema'
import { RECORD_SCOPE_WORDS } from '../../studio/shared/recordScopeWords.ts'
import { containsAuthUrl, ddl as connections } from './connections.ts'
import { parseDraft } from './definition.ts'
import {
  extractionSchemaDdl, flush, isDocumentName, schemaRevisionDdl, tables as library, verify,
} from './library.ts'
import { PROJECT_CHAT_TEXT_LIMIT, tables as projectChat } from './project-chat.ts'
import { schema as queue, verifyCheckpoints } from './queue.ts'
import { tables as reviews } from './reviews.ts'

class ArchiveError extends Error {}
function invalid(): never { throw new ArchiveError('invalid_archive') }

export const CURRENT_VERSION = 4
const LEGACY_PROVIDER_LABELS: Record<string, string> = {
  'codex-cli': 'Codex CLI',
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI compatible',
}
const STEP_LABEL_LIMIT = 500

function schemaNodesContainAuthUrl(nodes: readonly SchemaNode[]): boolean {
  for (const node of nodes) {
    if (containsAuthUrl(node.id) || containsAuthUrl(node.name)) return true
    if (node.description && containsAuthUrl(node.description)) return true
    if (node.allowedValues?.some(v => containsAuthUrl(v))) return true
    if (node.children && schemaNodesContainAuthUrl(node.children)) return true
  }
  return false
}

function definitionContainsAuthUrl(def: SavedSchemaDefinition): boolean {
  return containsAuthUrl(def.recordDescription) || schemaNodesContainAuthUrl(def.schemaNodes)
}

export const legacyLibraryV1 = `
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
) STRICT;
CREATE TABLE IF NOT EXISTS schema_revision(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  definition TEXT NOT NULL CHECK(json_valid(definition)), approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0,1))
) STRICT;
CREATE INDEX IF NOT EXISTS project_jobs ON job(project);
CREATE INDEX IF NOT EXISTS project_schema ON schema_revision(projectId,ordinal);
`

export const legacyAdviceV2 = `
CREATE TABLE IF NOT EXISTS advice(
  ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, projectId TEXT NOT NULL REFERENCES project ON DELETE CASCADE,
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE INDEX IF NOT EXISTS project_advice ON advice(projectId,ordinal);`

export const preferencesDdl = `
CREATE TABLE IF NOT EXISTS preference(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK(json_valid(value))
) STRICT;`

// Compare the declared version against its complete schema, including indexes and triggers.
function catalog(db: DatabaseSync, opening = false) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4)
    throw new ArchiveError('unsupported_version')
  if (db.prepare('PRAGMA application_id').get()?.application_id !== 0) invalid()
  const schema = (db: DatabaseSync) => db.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE type<>'table' OR name NOT IN ('sqlite_stat1','sqlite_stat4') ORDER BY type,name"
  ).all()
  const actual = schema(db)
  const initialized = !!actual.length, hasConnections = actual.some(row => row.name === 'connection')
  const expected = new DatabaseSync(':memory:')
  try {
    if (!opening || initialized || version !== 0) {
      if (version === CURRENT_VERSION) {
        expected.exec(queue + library + projectChat + preferencesDdl)
      } else {
        expected.exec(queue + legacyLibraryV1)
        if (version === 2 || version === 3) expected.exec(legacyAdviceV2)
        if (version === 3) expected.exec(preferencesDdl)
      }
      if (hasConnections) expected.exec(connections)
      if (actual.some(row => row.name === 'correction')) expected.exec(reviews)
    }
    if (JSON.stringify(actual) !== JSON.stringify(schema(expected))) invalid()
  } finally { expected.close() }
  return { version, initialized, hasConnections }
}

function check(db: DatabaseSync, mode: 'open' | 'copy' | 'deep' = 'deep') {
  const opening = mode === 'open'
  const { version, initialized, hasConnections } = catalog(db, opening)
  if (initialized && db.prepare(`SELECT 1 FROM document d WHERE instr(name,char(0))
      OR NOT EXISTS (SELECT 1 FROM source_revision WHERE documentId=d.id)`).get()) invalid()
  // Validate the keep set before Library.reconcile can discard anything, including at a normal startup.
  const rows = initialized ? db.prepare(`SELECT s.id,s.generation,s.info,s.digest,s.manifest,d.sha256,d.name
    FROM source_revision s LEFT JOIN document d ON d.id=s.documentId`).all() : []
  for (const row of rows) {
    if (!isDocumentName(String(row.name)) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(String(row.id)) ||
        !/^[a-f0-9]{64}$/.test(String(row.sha256))) invalid()
  }
  // Only moves and upgrades scan history. A unique (job,version) and these bounds prove contiguity.
  if (!opening || version !== CURRENT_VERSION) {
    if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) invalid()
    if (initialized && db.prepare(`SELECT 1 FROM job j LEFT JOIN checkpoint c ON c.job=j.id GROUP BY j.id
        HAVING count(c.version)<>j.version OR min(c.version)<>1 OR max(c.version)<>j.version
      UNION ALL SELECT 1 FROM checkpoint WHERE format<>1 OR NOT json_valid(header) OR json_type(header)<>'object' OR length(digest)<>64
      UNION ALL SELECT 1 FROM part WHERE NOT json_valid(path) OR json_type(path)<>'array' OR NOT json_valid(body)
        OR until<=first OR until>(SELECT version FROM job WHERE id=part.job)`).get()) invalid()
    // Hash only the stable snapshot after VACUUM INTO, never twice during a backup.
    if (initialized && mode !== 'copy') {
      try { verifyCheckpoints(db) } catch { invalid() }
    }
  }
  return { version, initialized, hasConnections, rows }
}

// Validate every component before following it, including junctions and parent folders.
export function location(input: string, create = false) {
  // Rust canonicalize() prefixes local Windows paths with the verbatim namespace.
  if (process.platform === 'win32' && input.startsWith('\\\\?\\')) input = input.slice(4)
  if (!isAbsolute(input) || (process.platform === 'win32' ? !/^[a-z]:[\\/]/i.test(input) : input.includes('\\'))) invalid()
  let folder = parse(input).root
  const parts = input.slice(folder.length).split(/[\\/]/).filter(Boolean)
  if (!parts.length || parts.some(p => /[. ]$|[:\0]/.test(p))) invalid()
  const name = create ? parts.pop()! : ''
  for (const part of parts) {
    folder = join(folder, part)
    if (!lstatSync(folder).isDirectory()) invalid()
  }
  return join(realpathSync.native(folder), name)
}

function file(path: string, max = Infinity) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > max) invalid()
  return path
}

function digest(path: string) {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const n = readSync(fd, buffer)
      if (!n) return hash.digest('hex')
      hash.update(buffer.subarray(0, n))
    }
  } finally { closeSync(fd) }
}

// SQLite holds the SHA-256 of each PDF and result manifest. Each manifest covers its pages.
function assets(rows: ReturnType<typeof check>['rows'], source: string, destination?: string) {
  const output = destination ?? source
  if (destination) for (const name of ['pdfs', 'runs']) mkdirSync(join(output, name), { mode: 0o700 })
  function transfer(name: string, limit: number) {
    const path = file(join(source, name), limit)
    if (destination) copyFileSync(path, join(output, name), constants.COPYFILE_EXCL)
  }
  const copied = new Set<string>()
  if (rows.length) for (const dir of ['pdfs', 'runs']) if (!lstatSync(join(source, dir)).isDirectory()) invalid()
  for (const row of rows) {
    const id = String(row.id), sha256 = String(row.sha256)
    const pdf = join('pdfs', sha256 + '.pdf'), run = join('runs', id)
    if (!copied.has(pdf)) {
      transfer(pdf, 100 * 1024 * 1024)
      if (destination) flush(join(output, pdf))
      copied.add(pdf)
    }
    const result = join(run, 'result'), pages = join(result, 'pages'), manifest = join(result, 'result.json')
    for (const dir of [run, result, pages]) if (!lstatSync(join(source, dir)).isDirectory()) invalid()
    if (destination) mkdirSync(join(output, pages), { recursive: true, mode: 0o700 })
    transfer(manifest, 32 * 1024 * 1024)
    const count = JSON.parse(readFileSync(join(output, manifest), 'utf8')).page_count
    if (!Number.isInteger(count) || count < 1 || count > 2000 || readdirSync(join(source, pages)).length !== count) invalid()
    for (let n = 1; n <= count; n++) transfer(join(pages, n + '.json'), 128 * 1024 * 1024)
    if (verify({ runDir: join(output, run), pdf: join(output, pdf), sha256, generation: String(row.generation),
      digest: String(row.digest), info: JSON.parse(String(row.info)) }, !!destination) !== row.manifest) invalid()
  }
}

export function migrate(db: DatabaseSync) {
  try {
    if (db.isTransaction) invalid()
    const { version, initialized, rows } = check(db, 'open')
    const path = db.location()
    if (path) {
      const root = location(dirname(path))
      const database = lstatSync(path)
      if (!database.isFile() || database.nlink !== 1) invalid()
      // A missing database beside old files is not a new profile. Reconcile would delete them.
      const directories = ['pdfs', 'runs', 'staging']
      if (!initialized && readdirSync(root).some(name =>
        name !== basename(path) && name !== 'archive.lock' && !directories.includes(name))) invalid()
      for (const name of directories) {
        const dir = join(root, name), stat = lstatSync(dir, { throwIfNoEntry: false })
        if (stat && (!stat.isDirectory() || !initialized && readdirSync(dir).length)) invalid()
      }
      if (version !== CURRENT_VERSION) assets(rows, root)
    }
    if (version === CURRENT_VERSION) return
    // Queue does not own the writer yet. Publish the entire schema and version together.
    try {
      db.exec('BEGIN IMMEDIATE')
      if (!db.isTransaction) invalid()
      if (!initialized) {
        db.exec(queue + library + projectChat + preferencesDdl)
      } else {
        const now = new Date().toISOString()
        db.exec(preferencesDdl)
        db.exec(extractionSchemaDdl)
        db.exec(projectChat)

        // Rebuild schema_revision via rename-old + create-fresh-v4 so sqlite_schema matches fresh v4 verbatim
        // while preserving every existing schema_revision.id UUID and ordinal.
        const legacyRevisions = db.prepare(
          'SELECT ordinal,id,projectId,definition,approved FROM schema_revision ORDER BY ordinal ASC'
        ).all()
        db.exec('ALTER TABLE schema_revision RENAME TO _legacy_schema_revision')
        db.exec('DROP INDEX IF EXISTS project_schema')
        db.exec(schemaRevisionDdl)

        const insertTemplate = db.prepare(
          'INSERT INTO extraction_schema(id,projectId,name,createdAt) VALUES(?,?,?,?)'
        )
        const insertRevision = db.prepare(`
          INSERT INTO schema_revision(
            ordinal,id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        `)
        const templateByProject = new Map<string, { id: string; nextNumber: number }>()
        for (const row of legacyRevisions) {
          const projectId = String(row.projectId)
          let template = templateByProject.get(projectId)
          if (!template) {
            template = { id: randomUUID(), nextNumber: 1 }
            if (insertTemplate.run(template.id, projectId, 'Extraction Template', now).changes !== 1) invalid()
            templateByProject.set(projectId, template)
          }
          const approved = Number(row.approved) === 1 ? 1 : 0
          const stabilisedAt = approved === 1 ? now : null
          const res = insertRevision.run(
            Number(row.ordinal),
            String(row.id),
            projectId,
            template.id,
            template.nextNumber++,
            'researcher-edit',
            'Migrated template revision',
            now,
            null,
            String(row.definition),
            approved,
            stabilisedAt,
          )
          if (res.changes !== 1) invalid()
        }
        const migratedCount = Number(db.prepare('SELECT count(*) AS n FROM schema_revision').get()?.n ?? -1)
        if (migratedCount !== legacyRevisions.length) invalid()
        db.exec('DROP TABLE _legacy_schema_revision')

        if (version === 2 || version === 3) {
          const legacyAdvice = db.prepare('SELECT ordinal,id,projectId,body FROM advice ORDER BY ordinal ASC').all()
          const insertChat = db.prepare('INSERT INTO project_chat(id,projectId,entry,createdAt) VALUES(?,?,?,?)')
          const insertSuggestedRevision = db.prepare(`
            INSERT INTO schema_revision(
              id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt
            ) VALUES(?,?,?,?,?,?,?,?,?,0,NULL)
          `)
          const suggestionCountByProject = new Map<string, number>()
          for (const row of legacyAdvice) {
            const projectId = String(row.projectId)
            const body = JSON.parse(String(row.body)) as {
              role?: unknown
              scope?: unknown
              target?: unknown
              question?: unknown
              answer?: unknown
              definition?: unknown
            }
            const legacyRole = body?.role === 'schema' || body?.role === 'chat' ? body.role : null
            const legacyScope = body?.scope === 'document' || body?.scope === 'records' ? body.scope : null
            const rawTarget = body?.target && typeof body.target === 'object' && !Array.isArray(body.target)
              ? body.target as { provider?: unknown; model?: unknown }
              : null
            const providerLabel = typeof rawTarget?.provider === 'string'
              ? (LEGACY_PROVIDER_LABELS[rawTarget.provider] ?? (!containsAuthUrl(rawTarget.provider) ? rawTarget.provider.trim() : ''))
              : ''
            const modelLabel = typeof rawTarget?.model === 'string' && !containsAuthUrl(rawTarget.model)
              ? rawTarget.model.trim()
              : ''
            const scopeLabel = legacyScope ? RECORD_SCOPE_WORDS[legacyScope].long : ''
            const modelAttribution = [providerLabel, modelLabel].filter(Boolean).join(' · ')
            const provenanceParts = [modelAttribution, scopeLabel].filter(Boolean)
            const rawQuestion = typeof body?.question === 'string' ? body.question.trim().slice(0, PROJECT_CHAT_TEXT_LIMIT) : ''
            const rawAnswer = typeof body?.answer === 'string' ? body.answer.trim().slice(0, PROJECT_CHAT_TEXT_LIMIT) : ''
            const question = rawQuestion && !containsAuthUrl(rawQuestion) ? rawQuestion : ''
            const answer = rawAnswer && !containsAuthUrl(rawAnswer) ? rawAnswer : ''
            let parsedDefinition: ReturnType<typeof parseDraft> | null = null
            if (body?.definition !== undefined) {
              try { parsedDefinition = parseDraft(body.definition) } catch { parsedDefinition = null }
              if (parsedDefinition && definitionContainsAuthUrl(parsedDefinition)) {
                parsedDefinition = null
              }
            }
            const hasSurvivingContent = Boolean(question || answer || parsedDefinition)
            if (hasSurvivingContent && (legacyRole !== null || provenanceParts.length > 0)) {
              const title = legacyRole === 'schema' ? 'Legacy template suggestion' : 'Legacy conversation'
              const fallbackChoice = legacyRole === 'schema' ? 'Template suggestion' : 'Conversation'
              const choice = (provenanceParts.join(' · ') || fallbackChoice).slice(0, STEP_LABEL_LIMIT).trim()
              if (choice) {
                const stepEntry = JSON.stringify({ kind: 'step', title, choice })
                if (insertChat.run(randomUUID(), projectId, stepEntry, now).changes !== 1) invalid()
              }
            }
            if (question) {
              const entry = JSON.stringify({ kind: 'message', role: 'user', text: question })
              if (insertChat.run(randomUUID(), projectId, entry, now).changes !== 1) invalid()
            }
            if (answer) {
              const entry = JSON.stringify({ kind: 'message', role: 'assistant', text: answer })
              if (insertChat.run(randomUUID(), projectId, entry, now).changes !== 1) invalid()
            }
            if (parsedDefinition) {
              const migratedDefinition = parsedDefinition.recordScope === null && legacyScope !== null
                ? { ...parsedDefinition, recordScope: legacyScope }
                : parsedDefinition
              const count = (suggestionCountByProject.get(projectId) ?? 0) + 1
              suggestionCountByProject.set(projectId, count)
              const schemaId = randomUUID()
              const schemaName = count === 1
                ? 'Migrated Template Suggestion'
                : `Migrated Template Suggestion ${count}`
              const summaryPrefix = 'Migrated legacy template suggestion'
              const trimmedAttr = modelAttribution.slice(0, STEP_LABEL_LIMIT - summaryPrefix.length - 3).trim()
              const revisionSummary = trimmedAttr
                ? `${summaryPrefix} (${trimmedAttr})`
                : summaryPrefix
              if (insertTemplate.run(schemaId, projectId, schemaName, now).changes !== 1) invalid()
              const revRes = insertSuggestedRevision.run(
                randomUUID(),
                projectId,
                schemaId,
                1,
                'suggestion',
                revisionSummary,
                now,
                null,
                JSON.stringify(migratedDefinition),
              )
              if (revRes.changes !== 1) invalid()
            }
          }
          db.exec('DROP TABLE advice')
        }
      }
      db.exec('PRAGMA user_version=' + CURRENT_VERSION)
      // Check the actual result even if SQLite ignored a statement without reporting an error.
      if (catalog(db).version !== CURRENT_VERSION || db.prepare('PRAGMA foreign_key_check').get()) invalid()
      db.exec('COMMIT')
      if (db.isTransaction) invalid()
    } finally { if (db.isTransaction) db.exec('ROLLBACK') }
  } catch (error) { throw error instanceof ArchiveError ? error : Error('migration_failed') }
}

function install(source: string, destination: string, live?: DatabaseSync) {
  let stage: string | undefined
  try {
    if (live?.isTransaction) invalid()
    source = location(source)
    destination = location(destination, true)
    const path = relative(source, destination)
    if (!(isAbsolute(path) || path.startsWith('..' + sep)) || lstatSync(destination, { throwIfNoEntry: false })) invalid()
    stage = mkdtempSync(join(dirname(destination), '.free-'))
    const snapshot = join(stage, 'archive.sqlite')
    if (live) {
      if (relative(file(join(source, 'archive.sqlite')), realpathSync.native(live.location() ?? ''))) invalid()
      check(live, 'copy')
      live.prepare('VACUUM INTO ?').run(snapshot)
    } else {
      const expected = readFileSync(file(join(source, 'archive.sha256'), 64), 'utf8')
      if (!/^[0-9a-f]{64}$/.test(expected)) invalid()
      copyFileSync(file(join(source, 'archive.sqlite')), snapshot, constants.COPYFILE_EXCL)
      if (digest(snapshot) !== expected) invalid()
    }
    const db = new DatabaseSync(snapshot, { readOnly: !live, defensive: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      const { hasConnections, rows } = check(db)
      if (hasConnections) {
        // A restored archive must never reconnect to credentials bound to its old path.
        if (live) db.exec('PRAGMA secure_delete=ON; DELETE FROM assignment; DELETE FROM connection')
        if (db.prepare('SELECT 1 FROM connection UNION ALL SELECT 1 FROM assignment').get()) invalid()
      }
      assets(rows, source, stage)
    } finally { db.close() }
    flush(snapshot)
    for (const dir of ['pdfs', 'runs']) flush(join(stage, dir), true)
    if (live) writeFileSync(join(stage, 'archive.sha256'), digest(snapshot), { flag: 'wx', mode: 0o600, flush: true })
    if (lstatSync(destination, { throwIfNoEntry: false })) invalid()
    flush(stage, true)
    renameSync(stage, destination)
    stage = undefined
    flush(dirname(destination), true)
  } catch (error) {
    if (stage) {
      try { rmSync(stage, { recursive: true, force: true, maxRetries: 3 }) }
      catch { /* Leave an unpublished directory for manual recovery. */ }
    }
    throw error instanceof ArchiveError ? error : Error(live ? 'backup_failed' : 'restore_failed')
  }
}

export function backup(db: DatabaseSync, profile: string, destination: string) {
  install(profile, destination, db)
}

export function restore(source: string, destination: string) {
  install(source, destination)
}
export function validate(db: DatabaseSync, profile: string) {
  assets(check(db).rows, location(profile))
}
