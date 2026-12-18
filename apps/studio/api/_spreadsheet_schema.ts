import ExcelJS from 'exceljs'
import type { SpreadsheetColumn } from '../shared/spreadsheetTemplate.js'

export {
  buildSpreadsheetTemplate,
  columnFieldIds,
  type SpreadsheetColumn,
  type SpreadsheetTemplateResult,
} from '../shared/spreadsheetTemplate.js'

/** The first worksheet of an uploaded workbook, or undefined for a workbook
 *  with none. Loading never mutates the buffer. */
async function firstWorksheet(
  buffer: Buffer | ArrayBuffer,
): Promise<ExcelJS.Worksheet | undefined> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer as ArrayBuffer)
  return workbook.worksheets[0]
}

/** The header row as ordered columns, skipping blank header cells. Shared so
 *  the header-only and header-plus-rows readers agree on what a column is. */
function headerColumns(
  sheet: ExcelJS.Worksheet,
): { index: number; column: SpreadsheetColumn }[] {
  const headers: { index: number; column: SpreadsheetColumn }[] = []
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, columnNumber) => {
    const name = cell.text.trim()
    if (name) headers.push({ index: columnNumber, column: { columnName: name } })
  })
  return headers
}

/** Reads the first worksheet of an uploaded spreadsheet: the first row is
 *  column headers. This helper returns only column names, skipping blanks.
 *  Project uploads use parseSpreadsheetRows to retain answer rows as well. */
export async function parseSpreadsheetColumns(
  buffer: Buffer | ArrayBuffer,
): Promise<SpreadsheetColumn[]> {
  const sheet = await firstWorksheet(buffer)
  return sheet ? headerColumns(sheet).map((header) => header.column) : []
}

/** One answer row, keyed by column name, with every cell as its displayed
 *  text. A fully blank row is dropped; the file-name column stays in the row
 *  and is removed by the caller that knows a row maps to a document. */
export type SpreadsheetRow = Record<string, string>

/** Project versions store the first sheet's columns and answer rows. Template
 *  generation reads the columns. Developer evaluation can also read the rows. */
export async function parseSpreadsheetRows(
  buffer: Buffer | ArrayBuffer,
): Promise<{ columns: SpreadsheetColumn[]; rows: SpreadsheetRow[] }> {
  const sheet = await firstWorksheet(buffer)
  if (!sheet) return { columns: [], rows: [] }
  const headers = headerColumns(sheet)
  const columns = headers.map((header) => header.column)
  if (headers.length === 0) return { columns, rows: [] }

  const rows: SpreadsheetRow[] = []
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return
    const record: SpreadsheetRow = {}
    let populated = false
    for (const header of headers) {
      const text = row.getCell(header.index).text
      record[header.column.columnName] = text
      if (text.trim()) populated = true
    }
    if (populated) rows.push(record)
  })
  return { columns, rows }
}
