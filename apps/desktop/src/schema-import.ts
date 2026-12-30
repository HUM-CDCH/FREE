import { IMPORT_LIMITS, previewWorkbook, projectSheet, SchemaImportError, type WorkbookPreview } from '../../studio/api/_schema_import.ts'

export { IMPORT_LIMITS, previewWorkbook, SchemaImportError, type WorkbookPreview }
export { preflightWorkbook, WorkbookLimitError, type ImportColumn } from '../../studio/api/_schema_import.ts'

function refuse(message: string): never {
  throw new SchemaImportError(message)
}

const MAX_BASE64_CHARS = Math.ceil(IMPORT_LIMITS.compressed / 3) * 4 + 4

function workbookBytes(input: { filename?: string; base64: string }): Uint8Array {
  if (input.filename !== undefined) {
    if (typeof input.filename !== 'string' || !/\.xlsx$/i.test(input.filename.trim())) {
      refuse('Only ordinary .xlsx workbooks are supported.')
    }
  }
  if (typeof input.base64 !== 'string' || input.base64.length === 0) {
    refuse('An unencrypted .xlsx ZIP workbook is required.')
  }
  const compact = input.base64.replace(/\s+/g, '')
  if (compact.length > MAX_BASE64_CHARS) {
    refuse('Workbook exceeds 5 MiB compressed input.')
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    refuse('Invalid .xlsx workbook ZIP data.')
  }
  return Uint8Array.from(Buffer.from(compact, 'base64'))
}

export async function previewWorkbookBase64(input: {
  filename?: string
  base64: string
  worksheet: string | null
  headerRow: number
}): Promise<WorkbookPreview> {
  return previewWorkbook(workbookBytes(input), input.worksheet, input.headerRow)
}

export function readProjectWorksheet(input: { filename: string; base64: string }) {
  return projectSheet(workbookBytes(input))
}
