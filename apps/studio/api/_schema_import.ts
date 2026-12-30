import { SaxesParser } from 'saxes'
import { reservedSpreadsheetName } from '../shared/spreadsheetTemplate.js'
import { randomUUID } from 'node:crypto'
import { Unzip, UnzipInflate, type UnzipFile } from 'fflate'
import { compressedWorkbookLimitMessage, IMPORT_LIMITS, PROJECT_SHEET_LIMITS, type ImportColumn } from '../shared/schemaImport.js'

export { IMPORT_LIMITS, type ImportColumn }

export type WorkbookPreview = {
  worksheets: string[]
  columns: ImportColumn[]
}

export class SchemaImportError extends Error {
  readonly code = 'schema_import_failed'
  constructor(message: string) {
    super(message)
    this.name = 'SchemaImportError'
  }
}

/** Only fixed labels and numeric measurements may reach Desktop before secret screening. */
export class WorkbookLimitError extends SchemaImportError {}

function byteLimit(label: string, measured: number): never {
  throw new WorkbookLimitError(`${label} Read ${measured.toLocaleString('en-US')} bytes.`)
}

function refuse(message: string): never {
  throw new SchemaImportError(message)
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
const byteLength = (text: string) => Buffer.byteLength(text, 'utf8')
const localName = (name: string) => {
  const idx = name.lastIndexOf(':')
  return idx === -1 ? name : name.slice(idx + 1)
}

/** Validate central/local identity and flags before inflation; declared sizes are only an early check. */
function zipDirectory(input: Uint8Array) {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  let end = input.length - 22
  while (end >= Math.max(0, input.length - 65557) && view.getUint32(end, true) !== 0x06054b50) end--
  if (
    end < 0 ||
    view.getUint32(end, true) !== 0x06054b50 ||
    end + 22 + view.getUint16(end + 20, true) !== input.length ||
    view.getUint32(end + 4, true) !== 0
  ) {
    refuse('An unencrypted .xlsx ZIP workbook is required.')
  }
  const count = view.getUint16(end + 10, true)
  const start = view.getUint32(end + 16, true)
  if (count > 1_000) {
    throw new WorkbookLimitError(`The workbook contains ${count.toLocaleString('en-US')} ZIP entries. The limit is 1,000.`)
  }
  if (count === 0 || start + view.getUint32(end + 12, true) !== end) {
    refuse('Unsupported workbook ZIP directory.')
  }
  const entries = new Map<string, number>()
  const normalized = new Set<string>()
  let at = start
  let declared = 0
  for (let index = 0; index < count; index++) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) refuse('Invalid workbook ZIP entry.')
    const flags = view.getUint16(at + 8, true)
    const method = view.getUint16(at + 10, true)
    const length = view.getUint16(at + 28, true)
    const next = at + 46 + length + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
    if (next > end || (flags & 1) !== 0 || (method !== 0 && method !== 8)) {
      refuse('Encrypted or unsupported workbook ZIP entry.')
    }
    let name: string
    try {
      name = utf8.decode(input.subarray(at + 46, at + 46 + length))
    } catch {
      refuse('Invalid workbook ZIP entry name.')
    }
    if (
      !name ||
      name.startsWith('/') ||
      name.includes('\\') ||
      [...name].some((char) => char.charCodeAt(0) < 32) ||
      name.replace(/\/$/, '').split('/').some((part) => !part || part === '.' || part === '..')
    ) {
      refuse(`Invalid ZIP entry name: ${name.slice(0, 80)}`)
    }
    const identity = name.normalize('NFC').toLowerCase().replace(/\/$/, '')
    if (normalized.has(identity)) refuse(`Duplicate or ambiguous ZIP entry: ${name}`)
    normalized.add(identity)
    if (/vbaProject|encryptedPackage/i.test(name)) {
      refuse('Macro-enabled and encrypted workbooks are unsupported.')
    }
    const size = view.getUint32(at + 24, true)
    const local = view.getUint32(at + 42, true)
    declared += size
    if (size === 0xffffffff || declared > IMPORT_LIMITS.expanded) {
      byteLimit('Workbook exceeds 25 MiB expanded ZIP bytes.', declared)
    }
    let localNameText: string
    try {
      localNameText =
        local + 30 <= start
          ? utf8.decode(input.subarray(local + 30, local + 30 + view.getUint16(local + 26, true)))
          : ''
    } catch {
      refuse('Ambiguous workbook ZIP headers.')
    }
    if (
      local + 30 > start ||
      view.getUint32(local, true) !== 0x04034b50 ||
      view.getUint16(local + 6, true) !== flags ||
      view.getUint16(local + 8, true) !== method ||
      localNameText !== name
    ) {
      refuse('Ambiguous workbook ZIP headers.')
    }
    entries.set(name, size)
    at = next
  }
  if (at !== end) refuse('Unsupported workbook ZIP directory.')
  return entries
}

/** Count actual inflated bytes from every entry before any XML parsing runs. */
export function preflightWorkbook(input: Uint8Array): Map<string, Uint8Array> {
  if (input.length > IMPORT_LIMITS.compressed) throw new WorkbookLimitError(compressedWorkbookLimitMessage(input.length))
  const declared = zipDirectory(input)
  const files = new Map<string, Uint8Array>()
  const streams: UnzipFile[] = []
  const seen = new Set<string>()
  let expanded = 0
  try {
    const unzip = new Unzip((file) => {
      if (!declared.has(file.name) || seen.has(file.name)) refuse('Ambiguous ZIP entries.')
      seen.add(file.name)
      streams.push(file)
      const chunks: Uint8Array[] = []
      let size = 0
      file.ondata = (error, chunk, final) => {
        if (error) throw error
        expanded += chunk.length
        size += chunk.length
        if (expanded > IMPORT_LIMITS.expanded) byteLimit('Workbook exceeds 25 MiB actual expanded ZIP bytes.', expanded)
        chunks.push(chunk)
        if (final) {
          if (size !== declared.get(file.name)) refuse(`Incorrect ZIP size for ${file.name}.`)
          const data = new Uint8Array(size)
          let at = 0
          for (const part of chunks) {
            data.set(part, at)
            at += part.length
          }
          files.set(file.name, data)
        }
      }
      file.start()
    })
    unzip.register(UnzipInflate)
    for (let at = 0; at < input.length; at += 4096) {
      unzip.push(input.subarray(at, at + 4096), at + 4096 >= input.length)
    }
    if (files.size !== declared.size) refuse('Incomplete workbook ZIP entries.')
    return files
  } catch (error) {
    if (error instanceof SchemaImportError) throw error
    refuse('Invalid .xlsx workbook ZIP data.')
  } finally {
    streams.forEach((file) => file.terminate())
  }
}

type XmlHandlers = {
  openTag?: (name: string, attrs: Record<string, string>, selfClosing: boolean) => void
  closeTag?: (name: string) => void
  text?: (value: string) => void
}

function parseXml(files: Map<string, Uint8Array>, name: string, handlers: XmlHandlers) {
  const data = files.get(name)
  if (!data) refuse(`Workbook is missing ${name}.`)
  const parser = new SaxesParser()
  parser.on('doctype', () => refuse('XML document types are unsupported.'))
  parser.on('cdata', () => refuse('XML CDATA cell representations are unsupported.'))
  parser.on('opentag', tag => handlers.openTag?.(tag.name, tag.attributes, tag.isSelfClosing))
  parser.on('closetag', tag => handlers.closeTag?.(tag.name))
  parser.on('text', text => handlers.text?.(text))
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    for (let at = 0; at < data.length; at += 4096) {
      parser.write(decoder.decode(data.subarray(at, at + 4096), { stream: true }))
    }
    parser.write(decoder.decode()).close()
  } catch (error) {
    if (error instanceof SchemaImportError) throw error
    refuse('Invalid XML in the workbook.')
  }
}

function coordinate(reference: string): { row: number; column: number } {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(reference)
  if (!match) refuse(`Unsupported cell reference ${reference}.`)
  let column = 0
  for (const char of match[1]!) {
    column = column * 26 + (char.charCodeAt(0) - 64)
  }
  return { row: Number(match[2]), column }
}

function readSharedStrings(files: Map<string, Uint8Array>): string[] {
  if (!files.has('xl/sharedStrings.xml')) return []
  const strings: string[] = []
  let inSi = false
  let inPhonetic = false
  let inText = false
  let current = ''
  let currentBytes = 0

  parseXml(files, 'xl/sharedStrings.xml', {
    openTag(rawName) {
      const name = localName(rawName)
      if (name === 'si') {
        inSi = true
        current = ''
        currentBytes = 0
      } else if (name === 'rPh') {
        inPhonetic = true
      } else if (inSi && !inPhonetic && name === 't') {
        inText = true
      }
    },
    text(value) {
      if (!inSi || inPhonetic || !inText) return
      currentBytes += byteLength(value)
      if (currentBytes > IMPORT_LIMITS.cell) {
        byteLimit('Shared string exceeds 64 KiB decoded cell limit.', currentBytes)
      }
      current += value
    },
    closeTag(rawName) {
      const name = localName(rawName)
      if (name === 't') inText = false
      else if (name === 'rPh') inPhonetic = false
      else if (name === 'si') {
        strings.push(current)
        inSi = false
      }
    },
  })
  return strings
}

const BUILTIN_DATE_NUM_FMTS = new Set([14, 15, 16, 17, 22])

function isDateFormatCode(formatCode: string): boolean {
  // Strip quoted literal runs, escaped chars, and spacing/fill markers, then inspect the positive section.
  const stripped = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '')
    .split(';')[0]!
  // L2: Elapsed-time formats like [h]:mm or [ss].000 are durations, never calendar dates.
  if (/\[(?:h+|m+|s+)\]/i.test(stripped)) return false
  const cleaned = stripped
    .replace(/\[[^\]]*\]/g, '')
    .replace(/(s+)\.0+/gi, '$1')
  if (/^\s*(?:general|standard)\s*$/i.test(cleaned)) return false
  if (/[#0?]/.test(cleaned)) return false
  // L2: Require a calendar date component (year, day, or month name) so pure time-of-day
  // formats like hh:mm or mm:ss are not converted into 1899-12-31 calendar dates.
  return /(?:y|d|mmm)/i.test(cleaned)
}

type CellStyleInfo = {
  numFmtId: number
  formatCode?: string
}

function readStyles(files: Map<string, Uint8Array>): CellStyleInfo[] {
  if (!files.has('xl/styles.xml')) return []
  const customFormats = new Map<number, string>()
  const cellXfs: CellStyleInfo[] = []
  let inCellXfs = false

  parseXml(files, 'xl/styles.xml', {
    openTag(rawName, attrs) {
      const name = localName(rawName)
      if (name === 'numFmt') {
        const id = Number(attrs.numFmtId)
        if (Number.isInteger(id) && typeof attrs.formatCode === 'string') {
          customFormats.set(id, attrs.formatCode)
        }
      } else if (name === 'cellXfs') {
        inCellXfs = true
      } else if (inCellXfs && name === 'xf') {
        const numFmtId = Number(attrs.numFmtId ?? 0)
        cellXfs.push({ numFmtId: Number.isInteger(numFmtId) ? numFmtId : 0 })
      }
    },
    closeTag(rawName) {
      if (localName(rawName) === 'cellXfs') inCellXfs = false
    },
  })

  return cellXfs.map((xf) => ({
    numFmtId: xf.numFmtId,
    formatCode: customFormats.get(xf.numFmtId),
  }))
}

function excelSerialToIso(serial: number, date1904: boolean): string | null {
  // Excel's 1900 date system inherits Lotus 1-2-3's fictitious 1900-02-29 (serial 60) and zero-day (< 1):
  // never conflate serial 60 with serial 59 (Feb 28, 1900) or turn sub-day time serials (< 1) into 1899-12-31 (L2).
  if (!date1904 && (serial < 1 || (serial >= 60 && serial < 61))) {
    return null
  }
  // Serials 1..59 (Jan 1–Feb 28, 1900) are offset by 25568 days from 1970-01-01, while >= 61 use 25569.
  const epochDays = date1904 ? 24107 : serial < 60 ? 25568 : 25569
  const utcMs = Math.round((serial - epochDays) * 86_400_000)
  const date = new Date(utcMs)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function formatNumericHeader(raw: string, style: CellStyleInfo | undefined, date1904: boolean): string {
  const num = Number(raw)
  if (!Number.isFinite(num)) return raw
  if (style) {
    if (BUILTIN_DATE_NUM_FMTS.has(style.numFmtId) || (style.formatCode && isDateFormatCode(style.formatCode))) {
      return excelSerialToIso(num, date1904) ?? raw
    }
    if (style.formatCode && /^0{2,}$/.test(style.formatCode) && Number.isSafeInteger(num)) {
      const sign = num < 0 ? '-' : ''
      return sign + String(Math.abs(num)).padStart(style.formatCode.length, '0')
    }
  }
  return raw
}

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const ISO_NAIVE_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/
const ISO_OFFSET_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))$/i

function formatIsoDateHeader(raw: string): string {
  const trimmed = raw.trim()
  let candidate: string
  const naive = ISO_NAIVE_DATETIME_RE.exec(trimmed)
  if (naive) {
    candidate = `${naive[1]}T${naive[2]}Z`
  } else if (ISO_DATE_ONLY_RE.test(trimmed)) {
    candidate = `${trimmed}T00:00:00.000Z`
  } else {
    const offset = ISO_OFFSET_DATETIME_RE.exec(trimmed)
    if (!offset) return raw
    candidate = `${offset[1]}T${offset[2].toUpperCase()}`
  }
  const parsed = new Date(candidate)
  return Number.isNaN(parsed.getTime()) ? raw : parsed.toISOString()
}

type ProjectSheet = {
  includeRows: boolean
  // A single sparse index avoids allocating one map per row or a rectangle from XML coordinates.
  data: Map<number, string>
  decoded: number
}

function readWorksheetHeaders(
  files: Map<string, Uint8Array>,
  sheetPath: string,
  headerRow: number,
  sharedStrings: readonly string[],
  styles: readonly CellStyleInfo[],
  date1904: boolean,
  project?: ProjectSheet,
): ImportColumn[] {
  const bounds = project ? PROJECT_SHEET_LIMITS : IMPORT_LIMITS
  const headerCells = new Map<number, string>()
  let maxHeaderColumn = 0

  let inCell = false
  let cellRef = ''
  let cellRow = 0
  let cellCol = 0
  let cellType = ''
  let cellStyleIdx = -1
  let cellTextBytes = 0
  let hasFormula = false
  let hasValue = false
  let inValue = false
  let inInlineStr = false
  let inInlineText = false
  let inPhonetic = false
  let valueText = ''
  let inlineText = ''

  parseXml(files, sheetPath, {
    openTag(rawName, attrs) {
      const name = localName(rawName)
      if (name === 'row') {
        const rowNum = Number(attrs.r)
        if (Number.isFinite(rowNum) && rowNum > headerRow + bounds.rows) {
          throw new WorkbookLimitError(`Row ${rowNum}: exceeds ${bounds.rows.toLocaleString('en-US')} data rows.`)
        }
        return
      }
      if (name === 'mergeCell') {
        const ref = String(attrs.ref ?? '')
        const parts = ref.split(':')
        const from = coordinate(parts[0] ?? '')
        const to = parts[1] ? coordinate(parts[1]) : from
        if (from.row <= headerRow && to.row >= headerRow) {
          refuse(`Merged header ${ref}: rename/unmerge the header columns.`)
        }
        return
      }
      if (name === 'c') {
        cellRef = String(attrs.r ?? '')
        const pos = coordinate(cellRef)
        cellRow = pos.row
        cellCol = pos.column
        if (cellCol > bounds.columns) {
          throw new WorkbookLimitError(`Row ${cellRow}, column ${cellCol}: exceeds ${bounds.columns} columns.`)
        }
        if (cellRow > headerRow + bounds.rows) {
          throw new WorkbookLimitError(`Row ${cellRow}, column ${cellCol}: exceeds ${bounds.rows.toLocaleString('en-US')} data rows.`)
        }
        inCell = true
        cellType = attrs.t ?? ''
        cellStyleIdx = attrs.s !== undefined ? Number(attrs.s) : -1
        cellTextBytes = 0
        hasFormula = false
        hasValue = false
        inValue = false
        inInlineStr = false
        inInlineText = false
        inPhonetic = false
        valueText = ''
        inlineText = ''
        return
      }
      if (!inCell) return
      if (name === 'f') {
        hasFormula = true
      } else if (name === 'v') {
        hasValue = true
        inValue = true
      } else if (name === 'is') {
        inInlineStr = true
      } else if (name === 'rPh') {
        inPhonetic = true
      } else if (inInlineStr && !inPhonetic && name === 't') {
        inInlineText = true
      }
    },
    text(chunk) {
      if (!inCell) return
      cellTextBytes += byteLength(chunk)
      if (cellTextBytes > IMPORT_LIMITS.cell) {
        byteLimit(`Row ${cellRow}, column ${cellCol}: exceeds 64 KiB decoded cell limit.`, cellTextBytes)
      }
      if (cellRow !== headerRow && !project?.includeRows) return
      if (inValue) valueText += chunk
      else if (inInlineText) inlineText += chunk
    },
    closeTag(rawName) {
      const name = localName(rawName)
      if (name === 'v') {
        inValue = false
      } else if (name === 't') {
        inInlineText = false
      } else if (name === 'rPh') {
        inPhonetic = false
      } else if (name === 'is') {
        inInlineStr = false
      } else if (name === 'c') {
        if (inCell && (cellRow === headerRow || project?.includeRows)) {
          // Storing a blank where the workbook would show a computed value would corrupt
          // answer rows, so an uncached formula is refused with its cell named.
          if (hasFormula && (!hasValue || (cellType !== 'str' && valueText === ''))) {
            refuse(`Cell ${cellRef}: formula has no cached result.`)
          }
          let text = ''
          switch (cellType) {
            case 's': {
              if (hasValue && valueText !== '') {
                const idx = Number(valueText)
                if (!Number.isInteger(idx) || idx < 0 || idx >= sharedStrings.length) {
                  refuse(`Cell ${cellRef}: invalid shared string index.`)
                }
                text = sharedStrings[idx]!
              }
              break
            }
            case 'inlineStr': {
              text = inlineText
              break
            }
            case 'str': {
              text = valueText
              break
            }
            case 'b': {
              if (hasValue && valueText !== '') {
                text = valueText === '1' || valueText.toLowerCase() === 'true' ? 'true' : 'false'
              }
              break
            }
            case 'd': {
              if (hasValue && valueText !== '') {
                text = formatIsoDateHeader(valueText)
              }
              break
            }
            case '':
            case 'n': {
              if (hasValue && valueText !== '') {
                const style = cellStyleIdx >= 0 ? styles[cellStyleIdx] : undefined
                text = formatNumericHeader(valueText, style, date1904)
              }
              break
            }
            case 'e': {
              // A project spreadsheet keeps an error value as its code, such as #N/A.
              if (!project) refuse(`Cell ${cellRef}: unsupported cell representation.`)
              text = valueText
              break
            }
            default: {
              refuse(`Cell ${cellRef}: unsupported cell representation.`)
            }
          }
          const bytes = byteLength(text)
          if (bytes > IMPORT_LIMITS.cell) {
            byteLimit(`Row ${cellRow}, column ${cellCol}: exceeds 64 KiB decoded cell limit.`, bytes)
          }
          if (project) {
            // Shared-string references can also multiply long header names.
            project.decoded += bytes
            if (project.decoded > PROJECT_SHEET_LIMITS.expanded) {
              byteLimit('Workbook exceeds 25 MiB of decoded values.', project.decoded)
            }
          }
          if (cellRow === headerRow) {
            if (project && headerCells.has(cellCol)) refuse('Duplicate header cell.')
            headerCells.set(cellCol, text)
            if (cellCol > maxHeaderColumn) maxHeaderColumn = cellCol
          } else if (project?.includeRows && text !== '') {
            const position = (cellRow - 1) * PROJECT_SHEET_LIMITS.columns + cellCol - 1
            if (project.data.has(position)) refuse('Duplicate worksheet cell.')
            if (project.data.size >= PROJECT_SHEET_LIMITS.cells) {
              const count = (project.data.size + 1).toLocaleString('en-US')
              throw new WorkbookLimitError(`The sheet contains ${count} populated cells. The limit is ${PROJECT_SHEET_LIMITS.cells.toLocaleString('en-US')}.`)
            }
            project.data.set(position, text)
          }
        }
        inCell = false
      }
    },
  })

  if (!project && maxHeaderColumn === 0) refuse(`Header row ${headerRow} is empty.`)
  const columns: ImportColumn[] = []
  for (let column = 1; column <= maxHeaderColumn; column++) {
    if (project && !headerCells.has(column)) continue
    columns.push({
      id: randomUUID(),
      column,
      name: headerCells.get(column) ?? '',
      type: 'string',
      include: true,
    })
  }
  return columns
}

function readWorkbook(
  input: Uint8Array,
  worksheet: string | null,
  headerRow: number,
  project?: ProjectSheet,
): WorkbookPreview {
  const files = preflightWorkbook(input)
  const sheets: { name: string; relation: string }[] = []
  const relations = new Map<string, string>()
  let xlsx = false
  let date1904 = false

  parseXml(files, '[Content_Types].xml', {
    openTag(_name, attrs) {
      const type = String(attrs.ContentType ?? '')
      if (/macroEnabled|vbaProject|encrypted/i.test(type)) {
        refuse('Only ordinary .xlsx workbooks are supported.')
      }
      if (type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml') {
        xlsx = true
      }
    },
  })
  if (!xlsx) refuse('Only ordinary .xlsx workbooks are supported.')

  parseXml(files, 'xl/workbook.xml', {
    openTag(rawName, attrs) {
      const name = localName(rawName)
      if (name === 'workbookPr' && (attrs.date1904 === '1' || attrs.date1904 === 'true')) {
        date1904 = true
      }
      if (name === 'sheet') {
        const relId =
          attrs['r:id'] ??
          Object.entries(attrs).find(([k]) => k.includes(':') && localName(k) === 'id')?.[1] ??
          ''
        sheets.push({ name: String(attrs.name ?? ''), relation: String(relId) })
      }
    },
  })

  parseXml(files, 'xl/_rels/workbook.xml.rels', {
    openTag(rawName, attrs) {
      if (localName(rawName) === 'Relationship') {
        if (attrs.TargetMode === 'External') return
        const target = String(attrs.Target ?? '').replace(/^\/+/, '').replace(/^\.\//, '')
        relations.set(String(attrs.Id ?? ''), target.startsWith('xl/') ? target : `xl/${target}`)
      }
    },
  })

  if (project && !sheets.length) return { worksheets: [], columns: [] }
  if (sheets.length === 0 || sheets.some((s) => !s.name) || new Set(sheets.map((s) => s.name)).size !== sheets.length) {
    refuse('Ambiguous or missing worksheet names.')
  }
  const worksheets = sheets.map((sheet) => sheet.name)
  if (worksheet === null && !project) return { worksheets, columns: [] }

  const selected = project ? sheets[0] : sheets.find((sheet) => sheet.name === worksheet)
  const sheetPath = selected && relations.get(selected.relation)
  if (!sheetPath || !/^xl\/worksheets\/[^/]+\.xml$/.test(sheetPath)) {
    refuse('Choose an explicitly listed worksheet.')
  }
  if (!Number.isInteger(headerRow) || headerRow < 1 || headerRow > IMPORT_LIMITS.rows) {
    refuse('Choose a header row from 1 to 5,000.')
  }

  const sharedStrings = readSharedStrings(files)
  const styles = readStyles(files)
  const columns = readWorksheetHeaders(files, sheetPath, headerRow, sharedStrings, styles, date1904, project)
  return { worksheets, columns }
}

export async function previewWorkbook(
  input: Uint8Array,
  worksheet: string | null,
  headerRow: number,
): Promise<WorkbookPreview> {
  return readWorkbook(input, worksheet, headerRow)
}

/** Project spreadsheets use the first row of sheet one. Codebook previews never collect data rows. */
export function projectSheet(input: Uint8Array, includeRows = true) {
  const project: ProjectSheet = { includeRows, data: new Map(), decoded: 0 }
  const headers = readWorkbook(input, null, 1, project).columns
    .map(({ column, name }) => ({ offset: column - 1, name: name.trim() }))
    .filter(({ name }) => name)
  const columns = headers.map(({ name }) => ({ columnName: name }))
  const rows: Record<string, string>[] = []
  if (!columns.length) {
    if (includeRows) refuse('The first row of the first sheet needs at least one named column.')
    return { columns, rows }
  }

  const seenHeaders = new Set<string>()
  let metadataBytes = 1, emptyRowBytes = 1
  for (const column of columns) {
    const { columnName } = column
    if (reservedSpreadsheetName(columnName)) refuse('A column header uses a reserved field name.')
    if (seenHeaders.has(columnName)) refuse('Duplicate column header in the first row.')
    seenHeaders.add(columnName)
    metadataBytes += byteLength(JSON.stringify(column)) + 1
    // Include the quoted key, colon, empty string and comma. The initial byte
    // above completes the braces after the last comma is omitted.
    emptyRowBytes += byteLength(JSON.stringify(columnName)) + 4
  }
  if (metadataBytes > PROJECT_SHEET_LIMITS.expanded) byteLimit('Headers exceed 25 MiB when saved.', metadataBytes)
  if (!includeRows) return { columns, rows }

  const width = PROJECT_SHEET_LIMITS.columns
  const headed = new Set(headers.map(({ offset }) => offset))
  const starts = new Set<number>()
  for (const [position, value] of project.data) {
    const offset = position % width
    if (headed.has(offset) && value.trim()) starts.add(position - offset)
  }
  // Estimate neither used rows nor storage from the sheet dimensions. The stored
  // table contains every named column, including blanks, for every retained row.
  const projected = starts.size * columns.length
  if (projected > PROJECT_SHEET_LIMITS.cells) {
    throw new WorkbookLimitError(
      `${starts.size.toLocaleString('en-US')} nonblank rows × ${columns.length.toLocaleString('en-US')} columns ` +
      `would store ${projected.toLocaleString('en-US')} cells. The limit is ${PROJECT_SHEET_LIMITS.cells.toLocaleString('en-US')}. ` +
      'Reduce the number of rows or named columns.',
    )
  }
  // Check exact UTF-8 JSON bytes, including escaped values and repeated keys,
  // before allocating even the first dense row.
  let size = 2 + Math.max(0, starts.size - 1) + starts.size * emptyRowBytes
  for (const [position, value] of project.data) {
    const offset = position % width
    if (headed.has(offset) && starts.has(position - offset)) size += byteLength(JSON.stringify(value)) - 2
  }
  if (size > PROJECT_SHEET_LIMITS.expanded) byteLimit('Rows exceed 25 MiB when saved, including repeated headers.', size)

  for (const start of [...starts].sort((a, b) => a - b)) {
    // Define own properties even for unusual headers, and preserve the null-prototype
    // row shape while allowing narrow tables to share an object layout.
    const row = Object.fromEntries(headers.map(({ offset, name }) => [name, project.data.get(start + offset) ?? '']))
    rows.push(Object.setPrototypeOf(row, null))
  }
  return { columns, rows }
}
