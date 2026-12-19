import type { SchemaNode } from 'extraction/schema'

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
  | { ok: false; conflicts: string[][] }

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
  // The "filename" column (case-insensitive) identifies which document a
  // row is about — never a schema field to extract, regardless of purpose
  // (extraction-quality-evaluation design.md D1b/gold-standard-corpus).
  const fieldColumns = columns.filter(
    (column) => !isGoldFilenameColumn(column.columnName),
  )
  const paths = fieldColumns.map((column) => {
    const trimmed = column.columnName.trim()
    const parts = separator
      ? trimmed.split(separator).map((segment) => segment.trim()).filter((segment) => segment.length > 0)
      : []
    return {
      column,
      path: parts.length > 0 ? parts : [trimmed],
    }
  })

  const conflicts = findPathConflicts(paths)
  if (conflicts.length > 0) return { ok: false, conflicts }

  const template: Record<string, unknown> = Object.create(null)
  const columnPaths = new Map<string, string[]>()
  for (const { column, path } of paths) {
    setAtPath(template, path, 'string')
    columnPaths.set(column.columnName, path)
  }
  return { ok: true, template, columnPaths }
}

/** Reports both duplicate normalized paths (e.g. `a.b` vs `a..b` or `Amount` vs ` Amount `)
 *  and leaf-vs-group prefix conflicts so source columns always map one-to-one to schema paths (M7). */
function findPathConflicts(
  entries: readonly { column: SpreadsheetColumn; path: string[] }[],
): string[][] {
  const conflicts: string[][] = []
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i]!
    for (let j = 0; j < entries.length; j++) {
      if (i === j) continue
      const b = entries[j]!
      if (i < j && a.path.length === b.path.length && a.path.every((segment, index) => segment === b.path[index])) {
        conflicts.push([a.column.columnName, b.column.columnName])
        continue
      }
      if (b.path.length > a.path.length && a.path.every((segment, index) => segment === b.path[index])) {
        conflicts.push([a.path.join('.'), b.path.join('.')])
      }
    }
  }
  return conflicts
}

function setAtPath(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let cursor = target
  for (const segment of path.slice(0, -1)) {
    const next = cursor[segment]
    if (isRecord(next)) {
      cursor = next
    } else {
      const child: Record<string, unknown> = Object.create(null)
      cursor[segment] = child
      cursor = child
    }
  }
  cursor[path[path.length - 1]] = value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nodeIdAtPath(nodes: readonly SchemaNode[], path: readonly string[]): string | null {
  const [name, ...rest] = path
  const node = nodes.find((candidate) => candidate.name === name)
  if (!node) return null
  if (rest.length === 0) return node.id
  return node.children ? nodeIdAtPath(node.children, rest) : null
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
  for (const [columnName, path] of columnPaths) {
    const id = nodeIdAtPath(nodes, path)
    if (id) mapping[columnName] = id
  }
  return mapping
}
