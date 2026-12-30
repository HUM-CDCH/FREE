import { randomUUID } from 'node:crypto'
import { parseBatchSuggestionDefinition, type SchemaDefinition } from 'extraction/schema'
import type { BatchSchemaSuggestion } from '../../studio/shared/batchSchemaSuggestion.contract.ts'
import { extractionSchemaNameLimit } from '../../studio/shared/schemaRevision.contract.ts'
import { assertSchemaDefinitionSize, type DefinitionStore } from './definition.ts'
import { PROJECT_SPREADSHEET_DDL } from './project-spreadsheet.ts'
import { fingerprint, type Queue } from './queue.ts'
import { sliceUtf16Safe } from './rpc-frame.ts'
import { parseStoredSuggestion, spreadsheetKey, SUGGESTION_DDL, suggestionFailureCode } from './suggestion-schema.ts'

const select = `SELECT s.*, r.extractionSchemaId AS savedSchemaId FROM batch_schema_suggestion s
  LEFT JOIN schema_revision r ON r.id=s.savedRevisionId AND r.projectId=s.projectId WHERE s.projectId=?`
const currentAttempt = "projectId=? AND id=? AND attempt=? AND status='RUNNING'"
const pins = (s: BatchSchemaSuggestion) => [s.projectContextId, s.batchSchemaSuggestionId, s.attempt] as const
const stem = (name: string) => sliceUtf16Safe(name.replace(/\.[^./\\]+$/, '').trim(), 480)

// Regeneration changes node ids. An equivalent result must reopen revision one,
// even after edits to the template or a different intervening attempt.
function templateId(id: string, proposal: SchemaDefinition) {
  const semantic = JSON.stringify(proposal, (key, value) => key === 'id' ? undefined : value)
  const hex = fingerprint(['batch-schema-suggestion', id, semantic])
  return [hex.slice(0, 8), hex.slice(8, 12), '5' + hex.slice(13, 16), '8' + hex.slice(17, 20), hex.slice(20, 32)].join('-')
}

export class SuggestionStore {
  constructor(private readonly q: Queue, private readonly definitions: DefinitionStore) {
    q.write(() => {
      q.db.exec(PROJECT_SPREADSHEET_DDL + SUGGESTION_DDL)
      // No keys or request bodies survive a restart. Only an explicit retry can dispatch again.
      q.db.exec(`UPDATE batch_schema_suggestion SET status='FAILED', failure='interrupted',
        phase=CASE WHEN phase IN ('READY','HETEROGENEOUS') THEN phase END WHERE status='RUNNING'`)
    })
  }

  list(projectId: string, documentsOnly = false) {
    const filter = documentsOnly ? ' AND s.spreadsheetId IS NULL' : ''
    return this.q.db.prepare(select + filter + ' ORDER BY s.rowid DESC').all(projectId).map(parseStoredSuggestion)
  }

  get(projectId: string, id: string) {
    const row = this.q.db.prepare(select + ' AND s.id=?').get(projectId, id)
    if (!row) throw Error('not_found')
    return parseStoredSuggestion(row)
  }

  busy(projectId: string, documentId?: string) {
    return this.activeIds(projectId, documentId).length > 0
  }

  activeIds(projectId: string, documentId?: string) {
    return this.q.db.prepare(`SELECT s.id FROM batch_schema_suggestion s
      WHERE projectId=? AND status='RUNNING' AND (? IS NULL OR EXISTS (
        SELECT 1 FROM json_each(s.sources) WHERE json_extract(value,'$.sourceDocumentId')=?))`)
      .all(projectId, documentId ?? null, documentId ?? null).map(row => String(row.id))
  }

  private find(projectId: string, key: string) {
    const row = this.q.db.prepare(select + ' AND s.selectionKey=?').get(projectId, key)
    return row && parseStoredSuggestion(row)
  }

  private sources(projectId: string, revisionIds: string[], latest: boolean) {
    const rows = this.q.db.prepare(`SELECT d.id AS sourceDocumentId, r.id AS sourceRepresentationRevisionId
      FROM source_revision r JOIN document d ON d.id=r.documentId
      WHERE d.projectId=? AND r.id IN (SELECT value FROM json_each(?))
      AND (?=0 OR r.ordinal=(SELECT MAX(ordinal) FROM source_revision WHERE documentId=d.id))
      ORDER BY d.id`).all(projectId, JSON.stringify(revisionIds), Number(latest))
    if (rows.length !== revisionIds.length || new Set(rows.map(r => r.sourceDocumentId)).size !== rows.length) {
      throw Error('invalid_selection')
    }
    for (const row of rows) this.q.assertDocumentAvailable(String(row.sourceDocumentId))
    return rows
  }

  create(projectId: string, revisionIds: string[]) {
    return this.q.write(() => {
      const sources = this.sources(projectId, revisionIds, true)
      const key = fingerprint(sources)
      const existing = this.find(projectId, key)
      if (existing) return { suggestion: existing, start: false }
      const id = randomUUID()
      this.q.db.prepare(`INSERT INTO batch_schema_suggestion
        (id,projectId,selectionKey,attempt,status,phase,sources,createdAt)
        VALUES(?,?,?,1,'RUNNING','SOURCES',?,?)`)
        .run(id, projectId, key, JSON.stringify(sources), new Date().toISOString())
      return { suggestion: this.get(projectId, id), start: true }
    })
  }

  retry(projectId: string, id: string, expectedAttempt: number, revisionIds: string[]) {
    return this.q.write(() => {
      const last = this.get(projectId, id)
      if (last.sourceKind !== 'DOCUMENTS' || fingerprint(this.sources(projectId, revisionIds, false)) !== last.selectionKey) {
        throw Error('invalid_selection')
      }
      if (last.attempt === expectedAttempt + 1) return { suggestion: last, start: false }
      if (last.attempt !== expectedAttempt || last.executionStatus === 'RUNNING') throw Error('attempt_conflict')
      this.q.db.prepare(`UPDATE batch_schema_suggestion SET status='RUNNING', attempt=attempt+1,
        phase=coalesce(phase,'SOURCES'), failure=NULL WHERE projectId=? AND id=?`).run(projectId, id)
      return { suggestion: this.get(projectId, id), start: true }
    })
  }

  merging(s: BatchSchemaSuggestion) {
    this.q.write(() => this.q.db.prepare(`UPDATE batch_schema_suggestion SET phase='MERGING'
      WHERE ${currentAttempt} AND phase='SOURCES'`).run(...pins(s)))
  }

  complete(s: BatchSchemaSuggestion, proposal: SchemaDefinition) {
    assertSchemaDefinitionSize({ ...proposal, recordScope: null })
    const ready = parseBatchSuggestionDefinition(proposal).schemaNodes.length > 0
    const coverage = s.sources.map(({ sourceDocumentId }) => ({
      sourceDocumentId, sourceCoverage: { complete: true }, combined: true,
    }))
    this.q.write(() => this.q.db.prepare(`UPDATE batch_schema_suggestion SET status='COMPLETED',
      phase=?, proposal=?, coverage=?, savedRevisionId=NULL WHERE ${currentAttempt}`).run(
      ready ? 'READY' : 'HETEROGENEOUS', ready ? JSON.stringify(proposal) : null,
      JSON.stringify(coverage), ...pins(s),
    ))
  }

  fail(s: BatchSchemaSuggestion, reason: unknown) {
    this.q.write(() => this.q.db.prepare(`UPDATE batch_schema_suggestion SET status='FAILED', failure=?,
      phase=CASE WHEN phase IN ('READY','HETEROGENEOUS') THEN phase END WHERE ${currentAttempt}`)
      .run(suggestionFailureCode(reason), ...pins(s)))
  }

  fromSpreadsheet(input: {
    projectId: string
    versionId: string
    proposal: SchemaDefinition
    columnFieldMapping: Record<string, string>
  }) {
    const { projectId, versionId, proposal, columnFieldMapping } = input
    // Each explicit spreadsheet import creates a separately editable template.
    const id = randomUUID()
    const key = spreadsheetKey(id)
    this.q.db.prepare(`INSERT INTO batch_schema_suggestion
      (id,projectId,selectionKey,attempt,status,phase,sources,proposal,spreadsheetId,columnFieldMapping,createdAt)
      VALUES(?,?,?,1,'COMPLETED','READY','[]',?,?,?,?)`)
      .run(id, projectId, key, JSON.stringify(proposal), versionId, JSON.stringify(columnFieldMapping), new Date().toISOString())
    return this.get(projectId, id)
  }

  templateName(s: Pick<BatchSchemaSuggestion, 'projectSpreadsheetVersionId' | 'projectContextId' | 'sources'>) {
    const db = this.q.db
    let base = 'Suggested fields'
    if (s.projectSpreadsheetVersionId) {
      const version = db.prepare('SELECT originalFilename FROM project_spreadsheet_version WHERE projectId=? AND id=?')
        .get(s.projectContextId, s.projectSpreadsheetVersionId)
      if (!version) throw Error('spreadsheet_changed')
      base = stem(String(version.originalFilename)) || base
    } else {
      const names = db.prepare(`SELECT name FROM document WHERE projectId=? AND id IN (
        SELECT json_extract(value,'$.sourceDocumentId') FROM json_each(?))`)
        .all(s.projectContextId, JSON.stringify(s.sources))
        .map(row => stem(String(row.name))).filter(Boolean).sort((a, b) => a.localeCompare(b))
      if (names[0]) base = 'Suggested from ' + names[0] + (s.sources.length > 1 ? ' +' + (s.sources.length - 1) : '')
    }
    const used = new Set(db.prepare('SELECT name FROM extraction_schema WHERE projectId=?')
      .all(s.projectContextId).map(row => row.name))
    for (let i = 1; ; i++) {
      const suffix = i === 1 ? '' : ' (' + i + ')'
      const name = sliceUtf16Safe(base, extractionSchemaNameLimit - suffix.length) + suffix
      if (!used.has(name)) return name
    }
  }

  apply(projectId: string, id: string, expected?: { attempt: number; name: string }) {
    return this.q.write(() => {
      const s = this.get(projectId, id)
      if (expected && expected.attempt !== s.attempt) throw Error('attempt_conflict')
      if (s.phase !== 'READY' || !s.proposal || s.executionStatus === 'RUNNING') throw Error('operation_not_ready')
      if (s.savedSchema) return s
      const name = this.templateName(s)
      if (expected && expected.name !== name) throw Error('attempt_conflict')
      const extractionSchemaId = templateId(id, s.proposal)
      this.definitions.initializeSchemaRevision({
        extractionSchemaId, projectId, name, origin: 'suggestion', summary: 'Suggested fields',
        definition: { ...s.proposal, recordScope: null },
      })
      this.q.db.prepare(`UPDATE batch_schema_suggestion SET savedRevisionId=(
        SELECT id FROM schema_revision WHERE projectId=? AND extractionSchemaId=? AND revisionNumber=1
      ) WHERE projectId=? AND id=?`).run(projectId, extractionSchemaId, projectId, id)
      return this.get(projectId, id)
    })
  }
}
