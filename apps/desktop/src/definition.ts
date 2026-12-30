import { randomUUID } from 'node:crypto'
import { RETIRED_NATIVE_PLACEHOLDER } from 'extraction/value-disagreement'
import { liveDecisionRevision, liveSavedRevision } from './durable-helpers.ts'
import {
  MAX_SCHEMA_DEFINITION_BYTES,
  duplicateFieldKeys,
  enumerateFieldPaths,
  hasCalculation,
  isRecord,
  recordScopeSchema,
  savedSchemaDefinitionSchema,
  schemaDefinitionSchema,
  schemaDefinitionToTemplate,
  type RecordScope,
  type SavedSchemaDefinition,
  type SchemaNode,
} from 'extraction/schema'
import { z } from 'zod'
import { summarizeSchemaRevision } from '../../studio/shared/schemaChanges.ts'
import { extractionSchemaNameSchema as schemaNameSchema, schemaRevisionOriginSchema as originSchema } from '../../studio/shared/schemaRevision.contract.ts'
import { coverageSchema, type SourceCoverage } from '../../studio/shared/schemaSuggestionSource.contract.ts'
import type { SchemaOrigin } from './library.ts'
import type { Queue } from './queue.ts'

export type { SchemaOrigin, SourceCoverage }

export { MAX_SCHEMA_DEFINITION_BYTES }

export function assertSchemaDefinitionSize(raw: unknown): void {
  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch {
    throw Error('invalid_schema')
  }
  if (typeof serialized !== 'string') throw Error('invalid_schema')
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SCHEMA_DEFINITION_BYTES) {
    throw Error('schema_too_large')
  }
}

export type ExecutableSchemaDefinition = SavedSchemaDefinition & { recordScope: RecordScope }

export type DesktopSchemaRevisionSummary = {
  id: string
  schemaRevisionId: string
  projectId: string
  extractionSchemaId: string
  revisionNumber: number
  origin: SchemaOrigin
  summary: string
  createdAt: string
  stabilisedAt: string | null
  approved: boolean
  sourceCoverage: SourceCoverage | null
  recordScope: RecordScope | null
}

export type DesktopSchemaRevision = DesktopSchemaRevisionSummary & {
  recordDescription: string
  schemaNodes: SchemaNode[]
  definition: SavedSchemaDefinition
}

export type ExtractionSchemaSummary = {
  id: string
  extractionSchemaId: string
  projectContextId: string
  name: string
  createdAt: string
  latestRevisionId: string | null
  latestRevisionNumber: number | null
  latestRevisionOrdinal: number | null
  latestRevisionCreatedAt: string | null
  latestOrigin: SchemaOrigin | null
  latestSummary: string | null
  latestCreatedAt: string | null
  latestStabilisedAt: string | null
  latestFieldCount: number
  hasStabilisedRevision: boolean
  extractionCount: number
}

export type InitializeSchemaRevisionInput = {
  projectId: string
  extractionSchemaId?: string
  name?: string
  origin?: SchemaOrigin
  summary?: string
  sourceCoverage?: SourceCoverage | null
  definition: unknown
}

export type AppendSchemaRevisionInput = {
  projectId: string
  extractionSchemaId: string
  baseRevisionId?: string
  expectedRevisionNumber?: number
  origin?: SchemaOrigin
  summary?: string
  sourceCoverage?: SourceCoverage | null
  definition: unknown
}

const canonicalUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const summarySchema = z.string().trim().min(1).max(500)
const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype', '_description'])

// The IPC and archived format also bound omission counts and opaque revision identifiers.
export const sourceCoverageSchema = coverageSchema({ omissions: 10_000, revisionId: 256 })

function hasOwnProto(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== 'object') return false
  if (seen.has(value)) return true
  seen.add(value)
  if (Array.isArray(value)) return value.some(item => hasOwnProto(item, seen))
  if (Object.hasOwn(value, '__proto__')) return true
  return Object.values(value).some(item => hasOwnProto(item, seen))
}

function parseUuid(value: unknown): string {
  const parsed = canonicalUuid.safeParse(value)
  if (!parsed.success) throw Error('invalid_request')
  return parsed.data
}

/**
 * WIP draft validation aligned with Studio's `parseSchemaDefinition` / `savedSchemaDefinitionSchema`.
 * Preserves all schema metadata (`recordScope`, `recordIdentity`, `valueSource`, `evidencePolicy`,
 * `calculation`, `allowedValues`, `description`, `descriptionSource`, `itemType`) and permits WIP
 * states such as empty `schemaNodes`, empty object/array groups, `recordScope: null`, and transient
 * duplicate sibling names while editing.
 */
export function parseDraft(raw: unknown): SavedSchemaDefinition {
  if (!isRecord(raw) || hasOwnProto(raw)) throw Error('invalid_schema')
  assertSchemaDefinitionSize(raw)
  let definition: SavedSchemaDefinition
  if ('recordScope' in raw) {
    const parsed = savedSchemaDefinitionSchema.safeParse(raw)
    if (!parsed.success) throw Error('invalid_schema')
    definition = parsed.data
  } else {
    const parsed = schemaDefinitionSchema.safeParse(raw)
    if (!parsed.success) throw Error('invalid_schema')
    definition = { ...parsed.data, recordScope: null }
  }
  const fields = enumerateFieldPaths(definition.schemaNodes)
  if (new Set(fields.map(field => field.id)).size !== fields.length ||
      fields.some(({ node }) => !node.id.trim())) {
    throw Error('invalid_schema')
  }
  assertSchemaDefinitionSize(definition)
  return definition
}

/** Older drafts remain readable so the user can remove a calculation or change scope. */
export function assertCalculationScope(definition: SavedSchemaDefinition): void {
  if (definition.recordScope === 'records' && definition.schemaNodes.some(hasCalculation)) {
    throw Error('invalid_extraction_method')
  }
}

/**
 * Strict executable validation enforced before admitting any Extraction (single, sample/pilot, or batch).
 * Requires a declared `recordScope`, at least one leaf field, non-empty object/array-of-object groups,
 * unique sibling field names, no forbidden JS/template keys, and a valid canonical template.
 */
export function validateExecutableDefinition(raw: unknown): ExecutableSchemaDefinition {
  if (!isRecord(raw) || hasOwnProto(raw)) throw Error('invalid_schema')
  assertSchemaDefinitionSize(raw)
  const parsed = savedSchemaDefinitionSchema.safeParse(raw)
  if (!parsed.success) throw Error('invalid_schema')
  const def = parsed.data
  if (def.recordScope === null || !recordScopeSchema.safeParse(def.recordScope).success)
    throw Error('missing_scope')
  assertCalculationScope(def)
  const fields = enumerateFieldPaths(def.schemaNodes)
  if (!fields.some(({ node }) => node.children === undefined)) throw Error('invalid_schema')
  if (new Set(fields.map(field => field.id)).size !== fields.length ||
      fields.some(({ node }) => !node.id.trim() || node.children?.length === 0 ||
        FORBIDDEN_FIELD_KEYS.has(node.name))) {
    throw Error('invalid_schema')
  }
  if (duplicateFieldKeys(fields).length > 0) throw Error('duplicate')
  try {
    schemaDefinitionToTemplate(def)
  } catch {
    throw Error('invalid_schema')
  }
  return def as ExecutableSchemaDefinition
}

function countLeafFields(nodes: readonly SchemaNode[]): number {
  return enumerateFieldPaths(nodes).filter(({ node }) => node.children === undefined).length
}

function rowToRevision(row: Record<string, unknown>): DesktopSchemaRevision {
  const id = String(row.id)
  const definition = savedSchemaDefinitionSchema.parse(JSON.parse(String(row.definition)))
  const sourceCoverage = row.sourceCoverage == null
    ? null
    : sourceCoverageSchema.parse(JSON.parse(String(row.sourceCoverage)))
  return {
    id,
    schemaRevisionId: id,
    projectId: String(row.projectId),
    extractionSchemaId: String(row.extractionSchemaId),
    revisionNumber: Number(row.revisionNumber),
    origin: originSchema.parse(String(row.origin)),
    summary: String(row.summary),
    createdAt: String(row.createdAt),
    stabilisedAt: row.stabilisedAt == null ? null : String(row.stabilisedAt),
    approved: row.approved === 1,
    sourceCoverage,
    recordDescription: definition.recordDescription,
    recordScope: definition.recordScope,
    schemaNodes: definition.schemaNodes,
    definition,
  }
}

function rowToRevisionSummary(row: Record<string, unknown>): DesktopSchemaRevisionSummary {
  const id = String(row.id)
  const sourceCoverage = row.sourceCoverage == null
    ? null
    : sourceCoverageSchema.parse(JSON.parse(String(row.sourceCoverage)))
  const rawScope = row.recordScope
  const recordScope: RecordScope | null =
    rawScope === 'document' || rawScope === 'records' ? rawScope : null
  return {
    id,
    schemaRevisionId: id,
    projectId: String(row.projectId),
    extractionSchemaId: String(row.extractionSchemaId),
    revisionNumber: Number(row.revisionNumber),
    origin: originSchema.parse(String(row.origin)),
    summary: String(row.summary),
    createdAt: String(row.createdAt),
    stabilisedAt: row.stabilisedAt == null ? null : String(row.stabilisedAt),
    approved: row.approved === 1,
    sourceCoverage,
    recordScope,
  }
}

// An unadopted draft can survive Discard in older archives. Original, pending,
// active and producing selections must keep their template, even before a result.
const usedSelection = `(
  s.ordinal=1 OR s.id=j.selection OR s.id IS j.pendingSelection OR s.historicalSnapshot IS NOT NULL
  OR EXISTS (SELECT 1 FROM checkpoint c WHERE c.job=s.job AND c.selection=s.id)
)`

export class DefinitionStore {
  private readonly q: Queue

  constructor(q: Queue) {
    this.q = q
  }

  private summaryFor(schemaRow: Record<string, unknown>): ExtractionSchemaSummary {
    const id = String(schemaRow.id)
    const projectContextId = String(schemaRow.projectId)
    const latestRow = this.q.db.prepare(
      'SELECT * FROM schema_revision WHERE extractionSchemaId=? ORDER BY revisionNumber DESC LIMIT 1'
    ).get(id)
    const latest = latestRow ? rowToRevision(latestRow) : null
    const latestRevisionOrdinal = latestRow && latestRow.ordinal != null ? Number(latestRow.ordinal) : null
    const hasStabilisedRevision = !!this.q.db.prepare(
      'SELECT 1 FROM schema_revision WHERE extractionSchemaId=? AND approved=1 LIMIT 1'
    ).get(id)
    const countRow = this.q.db.prepare(`
      SELECT count(DISTINCT s.job) AS n
      FROM selection s JOIN job j ON j.id=s.job
      WHERE ${usedSelection} AND json_extract(s.inputs, '$.schemaRevisionId') IN (
        SELECT id FROM schema_revision WHERE extractionSchemaId=?
      )
    `).get(id)
    return {
      id,
      extractionSchemaId: id,
      projectContextId,
      name: String(schemaRow.name),
      createdAt: String(schemaRow.createdAt),
      latestRevisionId: latest?.id ?? null,
      latestRevisionNumber: latest?.revisionNumber ?? null,
      latestRevisionOrdinal,
      latestRevisionCreatedAt: latest?.createdAt ?? null,
      latestOrigin: latest?.origin ?? null,
      latestSummary: latest?.summary ?? null,
      latestCreatedAt: latest?.createdAt ?? null,
      latestStabilisedAt: latest?.stabilisedAt ?? null,
      latestFieldCount: latest ? countLeafFields(latest.schemaNodes) : 0,
      hasStabilisedRevision,
      extractionCount: Number(countRow?.n ?? 0),
    }
  }

  listExtractionSchemas(projectId: string): ExtractionSchemaSummary[] {
    const pid = parseUuid(projectId)
    const rows = this.q.db.prepare(
      'SELECT id,projectId,name,createdAt FROM extraction_schema WHERE projectId=? ORDER BY ordinal DESC'
    ).all(pid)
    return rows.map(row => this.summaryFor(row))
  }

  listSchemaRevisions(extractionSchemaId: string, limit?: number): DesktopSchemaRevisionSummary[] {
    const sid = parseUuid(extractionSchemaId)
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500))
      throw Error('invalid_request')
    if (!this.q.db.prepare('SELECT 1 FROM extraction_schema WHERE id=?').get(sid))
      throw Error('unknown_schema')
    const sql =
      "SELECT id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,stabilisedAt,approved,sourceCoverage,json_extract(definition,'$.recordScope') AS recordScope FROM schema_revision WHERE extractionSchemaId=? ORDER BY revisionNumber DESC"
    const rows = limit === undefined
      ? this.q.db.prepare(sql).all(sid)
      : this.q.db.prepare(`${sql} LIMIT ?`).all(sid, limit)
    return rows.map(row => rowToRevisionSummary(row))
  }

  getSchemaRevision(schemaRevisionId: string): DesktopSchemaRevision {
    const rid = parseUuid(schemaRevisionId)
    const row = this.q.db.prepare('SELECT * FROM schema_revision WHERE id=?').get(rid)
    if (!row) throw Error('unknown_schema')
    return rowToRevision(row)
  }

  getSchemaRevisionsByIds(projectId: string, schemaRevisionIds: readonly string[]): DesktopSchemaRevision[] {
    const pid = parseUuid(projectId)
    const unique = [...new Set(schemaRevisionIds.filter((id) => canonicalUuid.safeParse(id).success))]
    if (unique.length === 0) return []
    const placeholders = unique.map(() => '?').join(',')
    const rows = this.q.db
      .prepare(`SELECT * FROM schema_revision WHERE projectId=? AND id IN (${placeholders})`)
      .all(pid, ...unique)
    return rows.map((row) => rowToRevision(row))
  }

  initializeSchemaRevision(input: InitializeSchemaRevisionInput): DesktopSchemaRevision {
    if (!isRecord(input) || Object.hasOwn(input, '__proto__')) throw Error('invalid_request')
    const projectId = parseUuid(input.projectId)
    const requestedSchemaId = input.extractionSchemaId === undefined ? undefined : parseUuid(input.extractionSchemaId)
    const name = input.name === undefined
      ? 'Extraction Template'
      : (() => {
          const parsed = schemaNameSchema.safeParse(input.name)
          if (!parsed.success) throw Error('invalid_request')
          return parsed.data
        })()
    const origin = input.origin === undefined
      ? 'researcher-edit'
      : (() => {
          const parsed = originSchema.safeParse(input.origin)
          if (!parsed.success) throw Error('invalid_request')
          return parsed.data
        })()
    const summary = input.summary === undefined
      ? 'Initial schema'
      : (() => {
          const parsed = summarySchema.safeParse(input.summary)
          if (!parsed.success) throw Error('invalid_request')
          return parsed.data
        })()
    const sourceCoverage = input.sourceCoverage === undefined || input.sourceCoverage === null
      ? null
      : (() => {
          const parsed = sourceCoverageSchema.safeParse(input.sourceCoverage)
          if (!parsed.success) throw Error('invalid_request')
          return parsed.data
        })()
    const definition = parseDraft(input.definition)
    assertCalculationScope(definition)

    return this.q.write(() => {
      if (!this.q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId))
        throw Error('unknown_project')
      const now = new Date().toISOString()
      let extractionSchemaId = requestedSchemaId ?? randomUUID()
      if (requestedSchemaId !== undefined) {
        const existingSchema = this.q.db.prepare(
          'SELECT id,projectId FROM extraction_schema WHERE id=?'
        ).get(requestedSchemaId)
        if (existingSchema) {
          if (String(existingSchema.projectId) !== projectId) throw Error('invalid_request')
          const existingLatest = this.q.db.prepare(
            'SELECT * FROM schema_revision WHERE extractionSchemaId=? ORDER BY revisionNumber DESC LIMIT 1'
          ).get(requestedSchemaId)
          if (existingLatest) return rowToRevision(existingLatest)
        } else {
          this.q.db.prepare('INSERT INTO extraction_schema(id,projectId,name,createdAt) VALUES(?,?,?,?)')
            .run(extractionSchemaId, projectId, name, now)
        }
      } else {
        this.q.db.prepare('INSERT INTO extraction_schema(id,projectId,name,createdAt) VALUES(?,?,?,?)')
          .run(extractionSchemaId, projectId, name, now)
      }
      const revisionId = randomUUID()
      this.q.db.prepare(`
        INSERT INTO schema_revision(
          id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt
        ) VALUES(?,?,?,?,?,?,?,?,?,0,NULL)
      `).run(
        revisionId,
        projectId,
        extractionSchemaId,
        1,
        origin,
        summary,
        now,
        sourceCoverage === null ? null : JSON.stringify(sourceCoverage),
        JSON.stringify(definition),
      )
      return this.getSchemaRevision(revisionId)
    })
  }

  appendSchemaRevision(input: AppendSchemaRevisionInput): DesktopSchemaRevision {
    if (!isRecord(input) || Object.hasOwn(input, '__proto__')) throw Error('invalid_request')
    const projectId = parseUuid(input.projectId)
    const extractionSchemaId = parseUuid(input.extractionSchemaId)
    const baseRevisionId = input.baseRevisionId === undefined ? undefined : parseUuid(input.baseRevisionId)
    const expectedRevisionNumber = input.expectedRevisionNumber === undefined
      ? undefined
      : (() => {
          if (!Number.isInteger(input.expectedRevisionNumber) || input.expectedRevisionNumber < 0)
            throw Error('invalid_request')
          return input.expectedRevisionNumber
        })()
    if (baseRevisionId === undefined && expectedRevisionNumber === undefined)
      throw Error('invalid_request')
    const origin = input.origin === undefined
      ? 'researcher-edit'
      : (() => {
          const parsed = originSchema.safeParse(input.origin)
          if (!parsed.success) throw Error('invalid_request')
          return parsed.data
        })()
    const explicitSummary = input.summary === undefined
      ? undefined
      : (() => {
          const parsed = summarySchema.safeParse(input.summary)
          if (!parsed.success) throw Error('invalid_request')
          return parsed.data
        })()
    const explicitCoverage = input.sourceCoverage === undefined
      ? undefined
      : input.sourceCoverage === null
        ? null
        : (() => {
            const parsed = sourceCoverageSchema.safeParse(input.sourceCoverage)
            if (!parsed.success) throw Error('invalid_request')
            return parsed.data
          })()

    return this.q.write(() => {
      const owner = this.q.db.prepare(
        'SELECT id FROM extraction_schema WHERE id=? AND projectId=?'
      ).get(extractionSchemaId, projectId)
      if (!owner) throw Error('unknown_schema')

      const latestRow = this.q.db.prepare(
        'SELECT * FROM schema_revision WHERE extractionSchemaId=? ORDER BY revisionNumber DESC LIMIT 1'
      ).get(extractionSchemaId)
      const latest = latestRow ? rowToRevision(latestRow) : null

      if (baseRevisionId !== undefined && latest?.id !== baseRevisionId)
        throw Error('revision_conflict')
      if (expectedRevisionNumber !== undefined && (latest?.revisionNumber ?? 0) !== expectedRevisionNumber)
        throw Error('revision_conflict')

      const rawDefinition = isRecord(input.definition) && !('recordScope' in input.definition)
        ? { ...input.definition, recordScope: latest?.recordScope ?? null }
        : input.definition
      const definition = parseDraft(rawDefinition)
      assertCalculationScope(definition)
      const nextSourceCoverage = explicitCoverage === undefined
        ? (latest?.sourceCoverage ?? null)
        : explicitCoverage
      const summary = explicitSummary ?? summarizeSchemaRevision(latest?.definition ?? null, definition)
      const revisionNumber = (latest?.revisionNumber ?? 0) + 1
      const revisionId = randomUUID()
      const now = new Date().toISOString()

      this.q.db.prepare(`
        INSERT INTO schema_revision(
          id,projectId,extractionSchemaId,revisionNumber,origin,summary,createdAt,sourceCoverage,definition,approved,stabilisedAt
        ) VALUES(?,?,?,?,?,?,?,?,?,0,NULL)
      `).run(
        revisionId,
        projectId,
        extractionSchemaId,
        revisionNumber,
        origin,
        summary,
        now,
        nextSourceCoverage === null ? null : JSON.stringify(nextSourceCoverage),
        JSON.stringify(definition),
      )
      return this.getSchemaRevision(revisionId)
    })
  }

  renameExtractionSchema(extractionSchemaId: string, name: string): ExtractionSchemaSummary {
    const sid = parseUuid(extractionSchemaId)
    const parsedName = schemaNameSchema.safeParse(name)
    if (!parsedName.success) throw Error('invalid_request')
    return this.q.write(() => {
      const updated = this.q.db.prepare(
        'UPDATE extraction_schema SET name=? WHERE id=? RETURNING id,projectId,name,createdAt'
      ).get(parsedName.data, sid)
      if (!updated) throw Error('unknown_schema')
      return this.summaryFor(updated)
    })
  }

  selectProjectTemplate(projectId: string, extractionSchemaId: string): void {
    this.q.write(() => {
      if (!this.q.db.prepare('SELECT 1 FROM extraction_schema WHERE id=? AND projectId=?').get(extractionSchemaId, projectId))
        throw Error('unknown_schema')
      this.q.db.prepare('INSERT OR REPLACE INTO preference(key,value) VALUES(?,?)')
        .run('activeTemplate:' + projectId, JSON.stringify(extractionSchemaId))
    })
  }

  deleteExtractionSchema(extractionSchemaId: string): void {
    const sid = parseUuid(extractionSchemaId)
    this.q.write(() => {
      if (!this.q.db.prepare('SELECT 1 FROM extraction_schema WHERE id=?').get(sid))
        throw Error('unknown_schema')
      // Read the extraction reference gate inside the exclusive write transaction before deleting.
      const referenced = this.q.db.prepare(`
        SELECT 1 FROM job j
        JOIN selection s ON s.job=j.id
        WHERE ${usedSelection} AND json_extract(s.inputs, '$.schemaRevisionId') IN (
          SELECT id FROM schema_revision WHERE extractionSchemaId=?
        )
        LIMIT 1
      `).get(sid)
      if (referenced) throw Error('extraction_schema_has_extractions')
      // The reference check and removal share one writer transaction. The
      // checkpoint guard above is essential because its foreign key cascades.
      this.q.db.prepare(`DELETE FROM selection WHERE json_extract(inputs, '$.schemaRevisionId')
        IN (SELECT id FROM schema_revision WHERE extractionSchemaId=?)`).run(sid)
      this.q.db.prepare(`DELETE FROM preference WHERE key='activeTemplate:' ||
        (SELECT projectId FROM extraction_schema WHERE id=?) AND value=?`).run(sid, JSON.stringify(sid))
      this.q.db.prepare('DELETE FROM extraction_schema WHERE id=?').run(sid)
    })
  }

  stabiliseSchemaRevision(schemaRevisionId: string): DesktopSchemaRevision {
    const rid = parseUuid(schemaRevisionId)
    return this.q.write(() => {
      const row = this.q.db.prepare('SELECT * FROM schema_revision WHERE id=?').get(rid)
      if (!row) throw Error('unknown_schema')
      const revision = rowToRevision(row)
      if (revision.approved) return revision
      validateExecutableDefinition(revision.definition)

      const hasStabilisedSibling = !!this.q.db.prepare(
        'SELECT 1 FROM schema_revision WHERE extractionSchemaId=? AND approved=1 LIMIT 1'
      ).get(revision.extractionSchemaId)

      if (!hasStabilisedSibling) {
        const hasReviewsTable = !!this.q.db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='finalization'"
        ).get()
        if (!hasReviewsTable) throw Error('schema_not_ready_to_stabilise')

        const candidates = this.q.db.prepare(`
          SELECT j.id, j.version, j.state, s.inputs
          FROM job j
          JOIN selection s ON s.job=j.id AND s.id=j.selection
          JOIN checkpoint c ON c.job=j.id AND c.version=j.version AND c.selection=s.id
          WHERE j.project=? AND j.state IN ('complete','stopped') AND j.version>0
            AND json_extract(s.inputs,'$.schemaRevisionId')=?
            AND json_extract(s.inputs,'$.projectId')=j.project
            AND json_extract(s.inputs,'$.sourceRevisionId')=j.source
            AND json_extract(s.inputs,'$.selectionId')=s.id
            AND (SELECT max(revision) FROM finalization WHERE job=j.id AND version=j.version)
                >= ${liveDecisionRevision}
            AND ${liveSavedRevision}=json_extract(s.inputs,'$.schemaRevisionId')
        `)
        const expected = JSON.stringify(parseDraft(revision.definition))
        let ready = false
        for (const candidate of candidates.iterate(revision.projectId, rid, RETIRED_NATIVE_PLACEHOLDER)) {
          const { schema } = JSON.parse(String(candidate.inputs))
          if (schema !== undefined) {
            const supplied = savedSchemaDefinitionSchema.safeParse(schema)
            if (!supplied.success || JSON.stringify(supplied.data) !== expected) continue
          }
          const published = this.q.latest(String(candidate.id), Number(candidate.version))
          if (published && (candidate.state === 'stopped' || published.snapshot.coverage.processingComplete)) {
            ready = true
            break
          }
        }
        if (!ready) throw Error('schema_not_ready_to_stabilise')
      }

      const prevMax = this.q.db.prepare(
        'SELECT max(stabilisedAt) AS latest FROM schema_revision WHERE projectId=? AND stabilisedAt IS NOT NULL'
      ).get(revision.projectId)?.latest
      const nowMs = Date.now()
      const prevMs = typeof prevMax === 'string' ? Date.parse(prevMax) : Number.NaN
      const now = new Date(Number.isFinite(prevMs) && prevMs >= nowMs ? prevMs + 1 : nowMs).toISOString()
      this.q.db.prepare(
        'UPDATE schema_revision SET approved=1, stabilisedAt=coalesce(stabilisedAt,?) WHERE id=?'
      ).run(now, rid)
      return this.getSchemaRevision(rid)
    })
  }
}
