import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { durableValueSchema } from 'extraction/durable-contract'
import type { SavedSchemaDefinition, SchemaNode } from 'extraction/schema'
import { RECORD_SCOPE_WORDS } from '../../studio/shared/recordScopeWords.ts'
import { containsAuthUrl, ddl as connections } from './connections.ts'
import { parseDraft } from './definition.ts'
import {
  extractionSchemaDdl, flush, isDocumentName, schemaRevisionDdl, tables as library, verify,
} from './library.ts'
import { PROJECT_CHAT_TEXT_LIMIT, tables as projectChat } from './project-chat.ts'
import { canonicalJson, partition, place, schema as queue, verifyCheckpoints, type Packet, type Part } from './queue.ts'
import { tables as reviews } from './reviews.ts'
import { sliceUtf16Safe } from './rpc-frame.ts'

class ArchiveError extends Error {}
function invalid(): never { throw new ArchiveError('invalid_archive') }

export const CURRENT_VERSION = 4
const LEGACY_PROVIDER_LABELS: Record<string, string> = {
  'codex-cli': 'Codex CLI',
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI compatible',
}
const STEP_LABEL_LIMIT = 500
const CODEX_AUTH_URL_RE_G = /https?:\/\/auth\.openai\.com\/(?:oauth\/|codex\/device\b)[^\s"'<>)}\]]*/gi
const CREDENTIAL_URL_RE_G = /https?:\/\/[^\s/@?#\\]+(?::[^\s/@?#\\]*)?@[^\s"'<>)}\]]*/gi

function redactAuthUrls(text: string): string {
  return text.replace(CODEX_AUTH_URL_RE_G, '[redacted]').replace(CREDENTIAL_URL_RE_G, '[redacted]')
}

function unknownContainsAuthUrl(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === 'string') return containsAuthUrl(value)
  if (!value || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some(item => unknownContainsAuthUrl(item, seen))
  for (const [k, v] of Object.entries(value)) {
    if (containsAuthUrl(k) || unknownContainsAuthUrl(v, seen)) return true
  }
  return false
}

function scrubUnknownStringsAuthUrls(value: unknown, seen = new Set<object>()): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    if (!containsAuthUrl(value)) return { value, changed: false }
    return { value: redactAuthUrls(value), changed: true }
  }
  if (!value || typeof value !== 'object') return { value, changed: false }
  if (seen.has(value)) return { value, changed: false }
  seen.add(value)
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map(item => {
      const res = scrubUnknownStringsAuthUrls(item, seen)
      if (res.changed) changed = true
      return res.value
    })
    return { value: changed ? next : value, changed }
  }
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    const cleanKey = containsAuthUrl(k) ? redactAuthUrls(k) : k
    if (cleanKey !== k) changed = true
    const res = scrubUnknownStringsAuthUrls(v, seen)
    if (res.changed) changed = true
    out[cleanKey] = res.value
  }
  return { value: changed ? out : value, changed }
}

function deterministicRedactedUuid(raw: string): string {
  const hash = createHash('sha256').update('free-redacted-node-id:' + raw).digest()
  hash[6] = (hash[6]! & 0x0f) | 0x40
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function scrubSchemaNodesAuthUrls(nodes: unknown[]): boolean {
  let changed = false
  const usedNames = new Set<string>()
  for (const item of nodes) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const n = item as Record<string, unknown>
      if (typeof n.name === 'string' && !containsAuthUrl(n.name)) usedNames.add(n.name)
    }
  }
  for (const item of nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const node = item as Record<string, unknown>
    if (typeof node.id === 'string' && containsAuthUrl(node.id)) {
      node.id = deterministicRedactedUuid(node.id)
      changed = true
    }
    if (typeof node.name === 'string' && containsAuthUrl(node.name)) {
      let candidate = 'Redacted field'
      let suffix = 2
      while (usedNames.has(candidate)) candidate = `Redacted field ${suffix++}`
      usedNames.add(candidate)
      node.name = candidate
      changed = true
    }
    if (typeof node.description === 'string' && containsAuthUrl(node.description)) {
      delete node.description
      delete node.descriptionSource
      changed = true
    }
    if (Array.isArray(node.allowedValues) && node.allowedValues.some(v => typeof v === 'string' && containsAuthUrl(v))) {
      const clean = node.allowedValues.filter(v => typeof v !== 'string' || !containsAuthUrl(v))
      if (clean.length >= 2) node.allowedValues = clean
      else delete node.allowedValues
      changed = true
    }
    if (Array.isArray(node.children) && scrubSchemaNodesAuthUrls(node.children)) {
      changed = true
    }
  }
  return changed
}

function scrubDefinitionAuthUrls(rawJson: string): { json: string; changed: boolean } {
  if (!containsAuthUrl(rawJson) && !rawJson.includes('\\/')) return { json: rawJson, changed: false }
  let parsed: unknown
  try { parsed = JSON.parse(rawJson) } catch {
    return { json: redactAuthUrls(rawJson), changed: true }
  }
  if (!unknownContainsAuthUrl(parsed)) return { json: rawJson, changed: false }
  let changed = false
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const def = parsed as Record<string, unknown>
    if (typeof def.recordDescription === 'string' && containsAuthUrl(def.recordDescription)) {
      const scrubbed = sliceUtf16Safe(redactAuthUrls(def.recordDescription).trim(), 1_000).trim()
      def.recordDescription = scrubbed || 'Redacted record description'
      changed = true
    }
    if (Array.isArray(def.schemaNodes) && scrubSchemaNodesAuthUrls(def.schemaNodes)) {
      changed = true
    }
  }
  // Catch any remaining string field in legacy/non-standard schema blobs.
  const generic = scrubUnknownStringsAuthUrls(parsed)
  if (generic.changed) {
    parsed = generic.value
    changed = true
  }
  return { json: changed ? JSON.stringify(parsed) : rawJson, changed }
}

function valueDigest(value: unknown): string | null {
  const parsed = durableValueSchema.safeParse(value)
  if (!parsed.success) return null
  const v = parsed.data
  const readings = v.disagreement?.map(entry => JSON.stringify([entry.path,
    entry.alternatives.map(a => JSON.stringify(a.value)).sort()])).sort()
  return createHash('sha256')
    .update(JSON.stringify([v.recordId, v.fieldId, v.node, v.processing, v.modelValue, readings]))
    .digest('hex')
}

function scrubCheckpointsAndParts(db: DatabaseSync, tableNames: Set<string>): boolean {
  if (!tableNames.has('checkpoint') || !tableNames.has('part')) return false
  const candidateJobs = new Set<string>()
  for (const row of db.prepare('SELECT job,body FROM part').iterate()) {
    const body = String(row.body)
    if (containsAuthUrl(body) || body.includes('\\/')) candidateJobs.add(String(row.job))
  }
  for (const row of db.prepare('SELECT job,header FROM checkpoint').iterate()) {
    const header = String(row.header)
    if (containsAuthUrl(header) || header.includes('\\/')) candidateJobs.add(String(row.job))
  }
  if (!candidateJobs.size) return false

  const selectCheckpoints = db.prepare('SELECT version,header,digest FROM checkpoint WHERE job=? ORDER BY version ASC')
  const selectAddedParts = db.prepare('SELECT path,body,until FROM part WHERE job=? AND first=?')
  const deleteParts = db.prepare('DELETE FROM part WHERE job=?')
  const updateCheckpoint = db.prepare('UPDATE checkpoint SET header=?, digest=? WHERE job=? AND version=?')
  const insertPart = db.prepare('INSERT INTO part(job,path,first,until,body) VALUES(?,?,?,NULL,?)')
  const closePart = db.prepare('UPDATE part SET until=? WHERE job=? AND path=? AND until IS NULL')
  const updateCorrDigest = tableNames.has('correction')
    ? db.prepare('UPDATE correction SET digest=? WHERE job=? AND valueId=? AND digest=?')
    : null

  let anyModified = false
  for (const jobId of candidateJobs) {
    const checkpoints = selectCheckpoints.all(jobId)
    const activeOld = new Map<string, Part & { path: string[]; until: unknown }>()
    const versions: Array<{ version: number; packet: Packet }> = []
    const digestUpdates = new Map<string, Map<string, string>>()
    let jobModified = false

    for (const row of checkpoints) {
      const version = Number(row.version)
      for (const [key, part] of activeOld) {
        if (part.until === version) activeOld.delete(key)
      }
      for (const part of selectAddedParts.all(jobId, version)) {
        const key = String(part.path)
        const path = JSON.parse(key) as string[]
        const body = String(part.body)
        const value = JSON.parse(body)
        activeOld.set(key, { path, body, value, until: part.until })
      }
      const oldPacket = JSON.parse(String(row.header)) as Record<string, unknown>
      for (const part of activeOld.values()) {
        place(oldPacket, part.path, part.value, activeOld.size)
      }
      if (!unknownContainsAuthUrl(oldPacket)) {
        versions.push({ version, packet: oldPacket as Packet })
        continue
      }
      jobModified = true
      const nextPacket = JSON.parse(JSON.stringify(oldPacket)) as Record<string, unknown>
      const oldSnapshot = oldPacket.snapshot as Record<string, unknown> | undefined
      const nextSnapshot = nextPacket.snapshot as Record<string, unknown> | undefined
      if (Array.isArray(oldSnapshot?.values) && Array.isArray(nextSnapshot?.values)) {
        for (let i = 0; i < nextSnapshot.values.length; i++) {
          const oldVal = oldSnapshot.values[i]
          const nextVal = nextSnapshot.values[i]
          if (!nextVal || typeof nextVal !== 'object' || Array.isArray(nextVal)) continue
          if (!unknownContainsAuthUrl(nextVal)) continue
          const oldDigest = valueDigest(oldVal)
          const obj = nextVal as Record<string, unknown>
          if (typeof obj.fieldId === 'string' && containsAuthUrl(obj.fieldId)) {
            obj.fieldId = deterministicRedactedUuid(obj.fieldId)
          }
          if (obj.node && typeof obj.node === 'object' && !Array.isArray(obj.node)) {
            scrubSchemaNodesAuthUrls([obj.node])
          }
          const cleaned = scrubUnknownStringsAuthUrls(obj).value
          const canonicalCleaned = JSON.parse(canonicalJson(cleaned)) as Record<string, unknown>
          nextSnapshot.values[i] = canonicalCleaned
          const newDigest = valueDigest(canonicalCleaned)
          if (oldDigest && newDigest && oldDigest !== newDigest && typeof canonicalCleaned.id === 'string') {
            let map = digestUpdates.get(canonicalCleaned.id)
            if (!map) {
              map = new Map<string, string>()
              digestUpdates.set(canonicalCleaned.id, map)
            }
            map.set(oldDigest, newDigest)
          }
        }
      }
      const scrubbedWhole = scrubUnknownStringsAuthUrls(nextPacket).value as Packet
      versions.push({ version, packet: scrubbedWhole })
    }

    if (!jobModified) continue
    anyModified = true
    deleteParts.run(jobId)
    let prevParts: Map<string, Part> | undefined
    for (const { version, packet } of versions) {
      const { header, digest, parts } = partition(packet, prevParts)
      updateCheckpoint.run(header, digest, jobId, version)
      if (prevParts) {
        for (const [path, oldPart] of prevParts) {
          if (!parts.has(path) || parts.get(path)!.body !== oldPart.body) {
            closePart.run(version, jobId, path)
          }
        }
      }
      for (const [path, newPart] of parts) {
        if (!prevParts?.has(path) || prevParts.get(path)!.body !== newPart.body) {
          insertPart.run(jobId, path, version, newPart.body)
        }
      }
      prevParts = parts
    }
    if (updateCorrDigest && digestUpdates.size > 0) {
      for (const [valueId, map] of digestUpdates) {
        for (const [oldDigest, newDigest] of map) {
          updateCorrDigest.run(newDigest, jobId, valueId, oldDigest)
        }
      }
    }
  }
  return anyModified
}

function scrubArchiveAuthUrls(db: DatabaseSync): boolean {
  let modified = false
  const tableNames = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => String(r.name)),
  )
  if (tableNames.has('advice')) {
    const rows = db.prepare('SELECT ordinal,body FROM advice ORDER BY ordinal ASC').all()
    const updateAdvice = db.prepare('UPDATE advice SET body=? WHERE ordinal=?')
    const deleteAdvice = db.prepare('DELETE FROM advice WHERE ordinal=?')
    for (const row of rows) {
      const rawBody = String(row.body)
      if (!containsAuthUrl(rawBody) && !rawBody.includes('\\/')) continue
      let body: unknown
      try { body = JSON.parse(rawBody) } catch {
        deleteAdvice.run(row.ordinal)
        modified = true
        continue
      }
      if (!unknownContainsAuthUrl(body)) continue
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        deleteAdvice.run(row.ordinal)
        modified = true
        continue
      }
      const obj = body as Record<string, unknown>
      if (obj.target && typeof obj.target === 'object' && !Array.isArray(obj.target)) {
        const target = { ...(obj.target as Record<string, unknown>) }
        for (const field of ['provider', 'model', 'baseUrl'] as const) {
          if (typeof target[field] === 'string' && containsAuthUrl(target[field])) {
            delete target[field]
          }
        }
        obj.target = target
      }
      if (typeof obj.question === 'string' && containsAuthUrl(obj.question)) delete obj.question
      if (typeof obj.answer === 'string' && containsAuthUrl(obj.answer)) delete obj.answer
      if (obj.definition !== undefined && unknownContainsAuthUrl(obj.definition)) delete obj.definition
      // Scrub any remaining nested auth URLs on surviving fields.
      const scrubbed = scrubUnknownStringsAuthUrls(obj).value as Record<string, unknown>
      const hasContent = Boolean(
        (typeof scrubbed.question === 'string' && scrubbed.question.trim()) ||
        (typeof scrubbed.answer === 'string' && scrubbed.answer.trim()) ||
        scrubbed.definition !== undefined,
      )
      if (!hasContent) {
        deleteAdvice.run(row.ordinal)
      } else {
        updateAdvice.run(JSON.stringify(scrubbed), row.ordinal)
      }
      modified = true
    }
  }
  if (tableNames.has('schema_revision')) {
    const cols = new Set(db.prepare('PRAGMA table_info(schema_revision)').all().map(r => String(r.name)))
    const hasSummary = cols.has('summary')
    const hasCoverage = cols.has('sourceCoverage')
    const selectCols = ['ordinal', 'definition', ...(hasSummary ? ['summary'] : []), ...(hasCoverage ? ['sourceCoverage'] : [])]
    const rows = db.prepare(`SELECT ${selectCols.join(',')} FROM schema_revision`).all()
    for (const row of rows) {
      const defRes = scrubDefinitionAuthUrls(String(row.definition))
      let summaryVal = hasSummary ? String(row.summary) : null
      let summaryChanged = false
      if (hasSummary && summaryVal !== null && containsAuthUrl(summaryVal)) {
        summaryVal = sliceUtf16Safe(redactAuthUrls(summaryVal).trim(), STEP_LABEL_LIMIT).trim() || 'Redacted template revision'
        summaryChanged = true
      }
      let coverageVal = hasCoverage && row.sourceCoverage != null ? String(row.sourceCoverage) : null
      let coverageChanged = false
      if (hasCoverage && coverageVal !== null && (containsAuthUrl(coverageVal) || coverageVal.includes('\\/'))) {
        try {
          const parsedCov = JSON.parse(coverageVal)
          const resCov = scrubUnknownStringsAuthUrls(parsedCov)
          if (resCov.changed) {
            coverageVal = JSON.stringify(resCov.value)
            coverageChanged = true
          }
        } catch {
          coverageVal = null
          coverageChanged = true
        }
      }
      if (defRes.changed || summaryChanged || coverageChanged) {
        if (hasSummary && hasCoverage) {
          db.prepare('UPDATE schema_revision SET definition=?, summary=?, sourceCoverage=? WHERE ordinal=?')
            .run(defRes.json, summaryVal, coverageVal, row.ordinal)
        } else {
          db.prepare('UPDATE schema_revision SET definition=? WHERE ordinal=?').run(defRes.json, row.ordinal)
        }
        modified = true
      }
    }
  }
  if (tableNames.has('project_chat')) {
    const rows = db.prepare('SELECT ordinal,entry FROM project_chat').all()
    const deleteChat = db.prepare('DELETE FROM project_chat WHERE ordinal=?')
    for (const row of rows) {
      const rawEntry = String(row.entry)
      if (!containsAuthUrl(rawEntry) && !rawEntry.includes('\\/')) continue
      let tainted = containsAuthUrl(rawEntry)
      if (!tainted) {
        try { tainted = unknownContainsAuthUrl(JSON.parse(rawEntry)) } catch { tainted = true }
      }
      if (tainted) {
        deleteChat.run(row.ordinal)
        modified = true
      }
    }
  }
  if (tableNames.has('extraction_schema')) {
    const rows = db.prepare('SELECT id,name FROM extraction_schema').all()
    const updateSchema = db.prepare('UPDATE extraction_schema SET name=? WHERE id=?')
    for (const row of rows) {
      const current = String(row.name)
      if (containsAuthUrl(current)) {
        updateSchema.run(sliceUtf16Safe(redactAuthUrls(current).trim(), 512).trim() || 'Redacted template', row.id)
        modified = true
      }
    }
  }
  if (tableNames.has('project')) {
    const rows = db.prepare('SELECT id,name FROM project').all()
    const updateProject = db.prepare('UPDATE project SET name=? WHERE id=?')
    for (const row of rows) {
      const current = String(row.name)
      if (containsAuthUrl(current)) {
        updateProject.run(sliceUtf16Safe(redactAuthUrls(current).trim(), 1_000).trim() || 'Redacted project', row.id)
        modified = true
      }
    }
  }
  if (tableNames.has('selection')) {
    const rows = db.prepare('SELECT job,id,inputs FROM selection').all()
    const updateSelection = db.prepare('UPDATE selection SET inputs=? WHERE job=? AND id=?')
    for (const row of rows) {
      const rawInputs = String(row.inputs)
      if (!containsAuthUrl(rawInputs) && !rawInputs.includes('\\/')) continue
      try {
        const parsed = JSON.parse(rawInputs) as Record<string, unknown>
        if (!unknownContainsAuthUrl(parsed)) continue
        let changed = false
        if (parsed.schema !== undefined) {
          const res = scrubDefinitionAuthUrls(JSON.stringify(parsed.schema))
          if (res.changed) {
            parsed.schema = JSON.parse(res.json)
            changed = true
          }
        }
        const rest = scrubUnknownStringsAuthUrls(parsed)
        if (rest.changed) changed = true
        if (changed) {
          updateSelection.run(JSON.stringify(rest.value), row.job, row.id)
          modified = true
        }
      } catch { /* leave unparseable selection untouched */ }
    }
  }
  if (scrubCheckpointsAndParts(db, tableNames)) {
    modified = true
  }
  if (tableNames.has('correction')) {
    const rows = db.prepare('SELECT project,revision,decision FROM correction').all()
    const updateCorrection = db.prepare('UPDATE correction SET decision=? WHERE project=? AND revision=?')
    for (const row of rows) {
      const rawDecision = String(row.decision)
      if (!containsAuthUrl(rawDecision) && !rawDecision.includes('\\/')) continue
      try {
        const parsed = JSON.parse(rawDecision)
        if (!unknownContainsAuthUrl(parsed)) continue
        const res = scrubUnknownStringsAuthUrls(parsed)
        if (res.changed) {
          updateCorrection.run(JSON.stringify(res.value), row.project, row.revision)
          modified = true
        }
      } catch { /* leave unparseable correction untouched */ }
    }
  }
  return modified
}

function scrubBackupSnapshot(db: DatabaseSync, hasConnections: boolean): void {
  db.exec('PRAGMA secure_delete=ON')
  let modified = false
  if (hasConnections) {
    // A restored archive must never reconnect to credentials bound to its old path.
    db.exec('DELETE FROM assignment; DELETE FROM connection')
    if (db.prepare('SELECT 1 FROM connection UNION ALL SELECT 1 FROM assignment').get()) invalid()
    modified = true
  }
  if (scrubArchiveAuthUrls(db)) {
    modified = true
  }
  if (modified) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='checkpoint'").get()) {
      verifyCheckpoints(db)
    }
    // Compact the backup file so no scrubbed bytes remain in unallocated SQLite pages on disk.
    db.exec('VACUUM')
  }
}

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
    db.exec('PRAGMA secure_delete=ON')
    let needsVacuum = false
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
          const scrubbedRev = scrubDefinitionAuthUrls(String(row.definition))
          if (scrubbedRev.changed) needsVacuum = true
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
            scrubbedRev.json,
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
          if (legacyAdvice.length > 0) needsVacuum = true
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
            const rawQuestion = typeof body?.question === 'string'
              ? sliceUtf16Safe(body.question.trim(), PROJECT_CHAT_TEXT_LIMIT)
              : ''
            const rawAnswer = typeof body?.answer === 'string'
              ? sliceUtf16Safe(body.answer.trim(), PROJECT_CHAT_TEXT_LIMIT)
              : ''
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
              const choice = sliceUtf16Safe(provenanceParts.join(' · ') || fallbackChoice, STEP_LABEL_LIMIT).trim()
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
              const trimmedAttr = sliceUtf16Safe(modelAttribution, STEP_LABEL_LIMIT - summaryPrefix.length - 3).trim()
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

        // Scrub legacy auth URLs deterministically across every remaining table
        // (project, extraction_schema, selection, part/checkpoint, correction, project_chat).
        if (scrubArchiveAuthUrls(db)) {
          needsVacuum = true
          verifyCheckpoints(db)
        }
      }
      db.exec('PRAGMA user_version=' + CURRENT_VERSION)
      // Check the actual result even if SQLite ignored a statement without reporting an error.
      if (catalog(db).version !== CURRENT_VERSION || db.prepare('PRAGMA foreign_key_check').get()) invalid()
      db.exec('COMMIT')
      if (db.isTransaction) invalid()
      if (needsVacuum) {
        // Compact migrated database so no scrubbed legacy auth-URL bytes remain in unallocated SQLite pages.
        db.exec('VACUUM')
      }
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
      if (live) {
        scrubBackupSnapshot(db, hasConnections)
      } else if (hasConnections) {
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
