import { MAX_SCHEMA_DEFINITION_BYTES, type SchemaNode } from 'extraction/schema'

/** The spreadsheet column (case/whitespace-insensitive) whose value resolves
 *  each row to a project Source Document, rather than becoming a schema field
 *  itself. */
const FILENAME_COLUMN = 'filename'

export function isGoldFilenameColumn(columnName: string): boolean {
  return columnName.trim().toLowerCase() === FILENAME_COLUMN
}

export type SpreadsheetColumn = {
  columnName: string
}

export type SpreadsheetTemplateResult =
  | {
      ok: true
      /** The flat/nested template `templateToNodes` accepts (without a root
       *  `_description` — the caller adds that separately). */
      template: Record<string, unknown>
      /** Each column's path into the template, e.g. `measurement.temperature`
       *  split on "." becomes `['measurement', 'temperature']`. */
      columnPaths: Map<string, string[]>
    }
  | { ok: false; conflicts: string[][]; issue?: 'depth' | 'size' | 'reserved' }

// Each level adds an object and its children array. Leave room inside
// serde_json's 128-container limit for the RPC and workspace envelopes.
export const SPREADSHEET_TEMPLATE_DEPTH = 60
const reserved = new Set(['__proto__', 'constructor', 'prototype', '_description'])

export function reservedSpreadsheetName(name: string) {
  return reserved.has(name)
}

/** A generated definition must still fit after the longest record scope is chosen. */
export function fitsSpreadsheetTemplate(definition: object) {
  return new TextEncoder().encode(JSON.stringify({ ...definition, recordScope: 'document' })).byteLength <= MAX_SCHEMA_DEFINITION_BYTES
}

type Group = {
  firstColumn: string
  template: Record<string, unknown>
  children: Map<string, Group | string>
}

function group(firstColumn: string): Group {
  return { firstColumn, template: Object.create(null), children: new Map() }
}

/**
 * Splits column headers on `separator` (when given) into a path, groups
 * columns sharing a path prefix into nested objects, and assembles the
 * result into the template shape `templateToNodes`
 * (`packages/extraction/src/schema.ts`) already accepts. When `separator`
 * is null/undefined, every column stays a flat top-level field, even if its
 * header contains a character that would otherwise be a separator
 * (design.md D1b). Template generation reads only the headers, even
 * when the project retains answer rows. Every field starts as a string.
 * The researcher can revise type hints during review.
 */
export function buildSpreadsheetTemplate(
  columns: readonly SpreadsheetColumn[],
  separator: string | null,
): SpreadsheetTemplateResult {
  const root = group('')
  const columnPaths = new Map<string, string[]>()
  // Even the smallest node (UUID, name and type) serializes to more than 64 bytes.
  // Stop before allocating a large tree. Also check the actual definition after conversion.
  let remaining = MAX_SCHEMA_DEFINITION_BYTES
  for (const { columnName } of columns) {
    if (isGoldFilenameColumn(columnName)) continue
    const trimmed = columnName.trim()
    const parts = separator ? trimmed.split(separator).map(part => part.trim()).filter(Boolean) : []
    const path = parts.length ? parts : [trimmed]
    if (path.length > SPREADSHEET_TEMPLATE_DEPTH) return { ok: false, conflicts: [], issue: 'depth' }
    let parent = root
    for (const [i, name] of path.entries()) {
      if (!name || reserved.has(name)) return { ok: false, conflicts: [], issue: 'reserved' }
      const previous = parent.children.get(name)
      const leaf = i === path.length - 1
      // Report the first collision, including the original names for normalized duplicates.
      // Enumerating every colliding pair could allocate millions of entries for a single sheet.
      if (typeof previous === 'string') return { ok: false, conflicts: [[previous, columnName]] }
      if (previous) {
        if (leaf) return { ok: false, conflicts: [[columnName, previous.firstColumn]] }
        parent = previous
        continue
      }
      remaining -= 64 + name.length
      if (remaining < 0) return { ok: false, conflicts: [], issue: 'size' }
      if (leaf) {
        parent.template[name] = 'string'
        parent.children.set(name, columnName)
      } else {
        const child = group(columnName)
        parent.template[name] = child.template
        parent.children.set(name, child)
        parent = child
      }
    }
    columnPaths.set(columnName, path)
  }
  return { ok: true, template: root.template, columnPaths }
}

/**
 * Maps each column's name to the id of the `SchemaNode` its path resolved
 * to in the confirmed suggestion — the stable identity a renamed field can
 * still be traced back through (design.md D3 in
 * the spreadsheet-schema-suggestion design).
 */
export function columnFieldIds(
  nodes: readonly SchemaNode[],
  columnPaths: ReadonlyMap<string, string[]>,
): Record<string, string> {
  const mapping: Record<string, string> = Object.create(null)
  const indexes = new Map<readonly SchemaNode[], Map<string, SchemaNode>>()
  for (const [columnName, path] of columnPaths) {
    let level: readonly SchemaNode[] | undefined = nodes
    let node: SchemaNode | undefined
    for (const name of path) {
      if (!level) { node = undefined; break }
      let index = indexes.get(level)
      if (!index) {
        index = new Map(level.map(field => [field.name, field]))
        indexes.set(level, index)
      }
      node = index.get(name)
      level = node?.children
    }
    if (node) mapping[columnName] = node.id
  }
  return mapping
}
