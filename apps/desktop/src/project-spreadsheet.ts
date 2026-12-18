import { randomUUID } from 'node:crypto'
import { isRecord, parseBatchSuggestionDefinition, templateToSchemaDefinition } from 'extraction/schema'
import { z } from 'zod'
import {
  projectSpreadsheetVersionSchema,
  type ProjectSpreadsheetVersion,
} from '../../studio/shared/projectSpreadsheet.contract.ts'
import { buildSpreadsheetTemplate, columnFieldIds } from '../../studio/shared/spreadsheetTemplate.ts'
import { assertSchemaDefinitionSize } from './definition.ts'
import type { Queue } from './queue.ts'
import { IMPORT_LIMITS, readProjectWorksheet } from './schema-import.ts'

export const PROJECT_SPREADSHEET_DDL = `
CREATE TABLE IF NOT EXISTS project_spreadsheet_version(
  id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  revisionNumber INTEGER NOT NULL CHECK(revisionNumber>0), originalFilename TEXT NOT NULL,
  columnsJson TEXT NOT NULL CHECK(json_valid(columnsJson)),
  rowsJson TEXT NOT NULL CHECK(json_valid(rowsJson)), createdAt TEXT NOT NULL,
  UNIQUE(projectId,revisionNumber), UNIQUE(projectId,id)
) STRICT;`

const filename = z.string().min(1).max(500).regex(/^[^/\\\x00-\x1f]+\.xlsx$/i)
const forbidden = new Set(['__proto__', 'constructor', 'prototype', '_description'])
const versionParams = { projectId: z.uuid(), versionId: z.uuid() }
export const uploadSpreadsheetParams = z.strictObject({
  ...versionParams,
  versionId: versionParams.versionId.nullable(),
  filename,
  base64: z.string().min(1).max(Math.ceil(IMPORT_LIMITS.compressed / 3) * 4),
})
export const spreadsheetSuggestionParams = z.strictObject({
  ...versionParams,
  separator: z.string().min(1).max(4).optional(),
})

type Upload = z.output<typeof uploadSpreadsheetParams>
type Column = ProjectSpreadsheetVersion['columns'][number]

function invalid(): never { throw Error('invalid_spreadsheet') }

function checkColumns(columns: Column[]) {
  if (!columns.length || columns.length > IMPORT_LIMITS.columns) invalid()
  const names = new Set<string>()
  for (const { columnName } of columns) {
    if (!columnName || columnName.trim() !== columnName || forbidden.has(columnName) ||
        Buffer.byteLength(columnName) > IMPORT_LIMITS.cell || names.has(columnName)) invalid()
    names.add(columnName)
  }
  return names
}

function jsonText(value: unknown) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > IMPORT_LIMITS.expanded) invalid()
  return value
}

function metadata(row: Record<string, unknown>) {
  const version = projectSpreadsheetVersionSchema.parse({
    projectSpreadsheetVersionId: row.id,
    projectContextId: row.projectId,
    revisionNumber: row.revisionNumber,
    originalFilename: filename.parse(row.originalFilename),
    columns: JSON.parse(jsonText(row.columnsJson)),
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
    if (!Array.isArray(rows) || rows.length > IMPORT_LIMITS.rows) invalid()
    for (const cells of rows) {
      if (!isRecord(cells) || Object.keys(cells).length !== names.size) invalid()
      let nonempty = false
      for (const [name, text] of Object.entries(cells)) {
        if (!names.has(name) || typeof text !== 'string' || Buffer.byteLength(text) > IMPORT_LIMITS.cell) invalid()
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
    const data = new Map<number, Map<number, string>>()
    let decoded = 0
    const headers = readProjectWorksheet(input, (row, column, text) => {
      // Shared-string references can expand a small XML file into a much larger table.
      decoded += Buffer.byteLength(text)
      if (decoded > IMPORT_LIMITS.expanded) invalid()
      const cells = data.get(row) ?? new Map<number, string>()
      if (cells.has(column)) invalid()
      cells.set(column, text)
      data.set(row, cells)
    }).filter(header => header.name.trim())
    const columns = headers.map(({ name }) => ({ columnName: name.trim() }))
    const names = checkColumns(columns)
    const screen = new Set([input.filename, ...names])
    const rows: string[] = []
    let size = 2
    for (const [, cells] of [...data].sort(([a], [b]) => a - b)) {
      const row = Object.create(null) as Record<string, string>
      let nonempty = false
      for (const { column, name } of headers) {
        const value = cells.get(column) ?? ''
        if (value.trim()) nonempty = true
        row[name.trim()] = value
      }
      if (!nonempty) continue
      const json = JSON.stringify(row)
      // Account for header names repeated in every stored row before joining all rows.
      size += Buffer.byteLength(json) + Number(rows.length > 0)
      if (size > IMPORT_LIMITS.expanded) invalid()
      rows.push(json)
      for (const value of Object.values(row)) if (value) screen.add(value)
    }
    return {
      columnsJson: jsonText(JSON.stringify(columns)),
      rowsJson: '[' + rows.join(',') + ']',
      screen: [...screen],
    }
  } catch { invalid() }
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

export function appendSpreadsheet(q: Queue, input: Upload, sheet: ReturnType<typeof prepareSpreadsheet>) {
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
  // Bound nesting before building the object tree or recursing through its schema.
  if (separator && current.columns.some(({ columnName }) => columnName.split(separator).filter(Boolean).length > 64))
    throw Error('spreadsheet_conflict')
  const built = buildSpreadsheetTemplate(current.columns, separator ?? null)
  if (!built.ok) throw Error('spreadsheet_conflict')
  const paths = new Set<string>()
  for (const path of built.columnPaths.values()) {
    const key = JSON.stringify(path)
    if (!path.length || path.some(name => forbidden.has(name)) || paths.has(key))
      throw Error('spreadsheet_conflict')
    paths.add(key)
  }
  if (!paths.size) invalid()
  const proposal = parseBatchSuggestionDefinition(templateToSchemaDefinition({
    _description: 'Uploaded from a spreadsheet.',
    ...built.template,
  }))
  assertSchemaDefinitionSize(proposal)
  const columnFieldMapping = columnFieldIds(proposal.schemaNodes, built.columnPaths)
  if (Object.keys(columnFieldMapping).length !== paths.size) throw Error('spreadsheet_conflict')
  return { proposal, columnFieldMapping }
}
