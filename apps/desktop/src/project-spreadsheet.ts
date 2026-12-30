import { randomUUID } from 'node:crypto'
import { isRecord, parseBatchSuggestionDefinition, templateToSchemaDefinition } from 'extraction/schema'
import { z } from 'zod'
import {
  projectSpreadsheetVersionSchema,
  type ProjectSpreadsheetVersion,
} from '../../studio/shared/projectSpreadsheet.contract.ts'
import { buildSpreadsheetTemplate, columnFieldIds, fitsSpreadsheetTemplate, reservedSpreadsheetName } from '../../studio/shared/spreadsheetTemplate.ts'
import type { Queue } from './queue.ts'
import { PROJECT_SHEET_LIMITS as limits } from '../../studio/shared/schemaImport.ts'
import { readProjectWorksheet, WorkbookLimitError } from './schema-import.ts'

export const PROJECT_SPREADSHEET_DDL = `
CREATE TABLE IF NOT EXISTS project_spreadsheet_version(
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  revisionNumber INTEGER NOT NULL CHECK(revisionNumber>0), originalFilename TEXT NOT NULL,
  columnsJson TEXT NOT NULL CHECK(json_valid(columnsJson)),
  rowsJson TEXT NOT NULL CHECK(json_valid(rowsJson)), createdAt TEXT NOT NULL,
  UNIQUE(projectId,revisionNumber), UNIQUE(projectId,id)
) STRICT;`

const filename = z.string().min(1).max(500).regex(/^[^/\\\x00-\x1f]+\.xlsx$/i)
const versionParams = { projectId: z.uuid(), versionId: z.uuid() }
export const uploadSpreadsheetParams = z.strictObject({
  ...versionParams,
  versionId: versionParams.versionId.nullable(),
  filename,
  base64: z.string().min(1).max(Math.ceil(limits.compressed / 3) * 4),
})
export const spreadsheetSuggestionParams = z.strictObject({
  ...versionParams,
  separator: z.string().min(1).max(4).optional(),
})

type Upload = z.output<typeof uploadSpreadsheetParams>
type Column = ProjectSpreadsheetVersion['columns'][number]

function invalid(): never { throw Error('invalid_spreadsheet') }

function checkColumns(columns: Column[]) {
  if (!columns.length || columns.length > limits.columns) invalid()
  const names = new Set<string>()
  for (const { columnName } of columns) {
    if (!columnName || columnName.trim() !== columnName || reservedSpreadsheetName(columnName) ||
        Buffer.byteLength(columnName) > limits.cell || names.has(columnName)) invalid()
    names.add(columnName)
  }
  return names
}

function jsonText(value: unknown) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limits.expanded) invalid()
  return value
}

function metadata(row: Record<string, unknown>) {
  const columns: unknown = JSON.parse(jsonText(row.columnsJson))
  if (!Array.isArray(columns) || columns.length > limits.columns) invalid()
  const version = projectSpreadsheetVersionSchema.parse({
    projectSpreadsheetVersionId: row.id,
    projectContextId: row.projectId,
    revisionNumber: row.revisionNumber,
    originalFilename: filename.parse(row.originalFilename),
    columns,
    createdAt: row.createdAt,
  })
  checkColumns(version.columns)
  return version
}

/** Restore must accept only the same shape that a bounded upload could have produced. */
export function validateSpreadsheetVersion(row: Record<string, unknown>): Set<string> {
  try {
    const { columns } = metadata(row)
    const names = new Set(columns.map(column => column.columnName))
    const rows: unknown = JSON.parse(jsonText(row.rowsJson))
    if (!Array.isArray(rows) || rows.length > limits.rows || rows.length * names.size > limits.cells) invalid()
    for (const cells of rows) {
      if (!isRecord(cells) || Object.keys(cells).length !== names.size) invalid()
      let nonempty = false
      for (const [name, text] of Object.entries(cells)) {
        if (!names.has(name) || typeof text !== 'string' || Buffer.byteLength(text) > limits.cell) invalid()
        if (text.trim()) nonempty = true
      }
      if (!nonempty) invalid()
    }
    return names
  } catch { invalid() }
}

/** The first sheet's answer rows are private. Only the headers enter a suggestion or IPC response. */
export function prepareSpreadsheet(input: Upload) {
  try {
    const { columns, rows } = readProjectWorksheet(input)
    const names = checkColumns(columns)
    const screen = new Set([input.filename, ...names])
    for (const row of rows) {
      for (const value of Object.values(row)) if (value) screen.add(value)
    }
    return {
      columnsJson: jsonText(JSON.stringify(columns)),
      rowsJson: jsonText(JSON.stringify(rows)),
      screen: [...screen],
    }
  } catch (error) {
    // Limit messages contain numeric measurements only. Never forward a parser
    // message naming a cell value, ZIP member, or header before secret screening.
    if (error instanceof WorkbookLimitError) return { spreadsheetLimit: error.message }
    invalid()
  }
}

export function currentSpreadsheet(q: Queue, projectId: string): ProjectSpreadsheetVersion | null {
  if (!q.db.prepare('SELECT 1 FROM project WHERE id=?').get(projectId)) throw Error('unknown_project')
  const row = q.db.prepare(`SELECT id,projectId,revisionNumber,originalFilename,columnsJson,createdAt
    FROM project_spreadsheet_version WHERE projectId=? ORDER BY revisionNumber DESC LIMIT 1`).get(projectId)
  return row ? metadata(row) : null
}

export function checkedSpreadsheet(q: Queue, { projectId, versionId }: { projectId: string; versionId: string | null }) {
  const current = currentSpreadsheet(q, projectId)
  if ((current?.projectSpreadsheetVersionId ?? null) !== versionId) throw Error('spreadsheet_changed')
  return current
}

export function appendSpreadsheet(q: Queue, input: Upload, sheet: Extract<ReturnType<typeof prepareSpreadsheet>, { rowsJson: string }>) {
  return q.write(() => {
    const previous = checkedSpreadsheet(q, input)
    const revision = (previous?.revisionNumber ?? 0) + 1
    q.db.prepare(`INSERT INTO project_spreadsheet_version
      (id,projectId,revisionNumber,originalFilename,columnsJson,rowsJson,createdAt)
      VALUES (?,?,?,?,?,?,?)`).run(randomUUID(), input.projectId, revision, input.filename,
        sheet.columnsJson, sheet.rowsJson, new Date().toISOString())
    return currentSpreadsheet(q, input.projectId)!
  })
}

export function spreadsheetProposal(current: ProjectSpreadsheetVersion, separator?: string) {
  const built = buildSpreadsheetTemplate(current.columns, separator ?? null)
  if (!built.ok) {
    if (built.issue === 'depth') throw Error('spreadsheet_depth')
    if (built.issue === 'size') throw Error('schema_too_large')
    if (built.issue === 'reserved') throw Error('spreadsheet_conflict_reserved')
    throw Error('spreadsheet_conflict')
  }
  if (!built.columnPaths.size) throw Error('spreadsheet_no_fields')
  const proposal = parseBatchSuggestionDefinition(templateToSchemaDefinition({
    _description: 'Uploaded from a spreadsheet.',
    ...built.template,
  }))
  if (!fitsSpreadsheetTemplate(proposal)) throw Error('schema_too_large')
  const columnFieldMapping = columnFieldIds(proposal.schemaNodes, built.columnPaths)
  if (Object.keys(columnFieldMapping).length !== built.columnPaths.size) throw Error('spreadsheet_conflict')
  return { proposal, columnFieldMapping }
}
