import { projectSheet } from './_schema_import.js'
import type { SpreadsheetColumn } from '../shared/spreadsheetTemplate.js'

export {
  buildSpreadsheetTemplate,
  columnFieldIds,
  type SpreadsheetColumn,
  type SpreadsheetTemplateResult,
} from '../shared/spreadsheetTemplate.js'

// Excel worksheet dimensions. Local archives have their own, narrower limits.
const bounds = { columns: 16_384, rows: 1_048_575 }

export async function parseSpreadsheetColumns(buffer: Buffer | ArrayBuffer): Promise<SpreadsheetColumn[]> {
  return projectSheet(new Uint8Array(buffer), bounds, false).columns
}

export type SpreadsheetRow = Record<string, string>

export async function parseSpreadsheetRows(
  buffer: Buffer | ArrayBuffer,
): Promise<{ columns: SpreadsheetColumn[]; rows: SpreadsheetRow[] }> {
  return projectSheet(new Uint8Array(buffer), bounds)
}
