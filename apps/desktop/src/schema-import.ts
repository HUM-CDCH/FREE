import { randomUUID } from 'node:crypto'
import { Unzip, UnzipInflate, type UnzipFile } from 'fflate'
import { IMPORT_LIMITS, type ImportColumn } from '../../studio/shared/schemaImport.ts'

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
  if (count === 0 || count > 1000 || start + view.getUint32(end + 12, true) !== end) {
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
      refuse('Workbook exceeds 25 MiB expanded ZIP bytes.')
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
  if (input.length > IMPORT_LIMITS.compressed) refuse('Workbook exceeds 5 MiB compressed input.')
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
        if (expanded > IMPORT_LIMITS.expanded) refuse('Workbook exceeds 25 MiB actual expanded ZIP bytes.')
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

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&([^;]+);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return '\''
      default: {
        if (/^#x[0-9a-fA-F]+$/.test(entity) || /^#[0-9]+$/.test(entity)) {
          const codePoint = entity[1] === 'x'
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10)
          if (
            !Number.isSafeInteger(codePoint) ||
            codePoint <= 0 ||
            codePoint > 0x10ffff ||
            (codePoint >= 0xd800 && codePoint <= 0xdfff)
          ) {
            refuse('Unsupported XML character reference.')
          }
          return String.fromCodePoint(codePoint)
        }
        refuse(`Unsupported XML entity: &${entity};`)
      }
    }
  })
}

const isWs = (code: number) => code === 32 || code === 9 || code === 10 || code === 13

/** Strict bounded XML scanner: rejects DOCTYPE, ENTITY, CDATA, unknown entities, and malformed markup. */
function parseXml(files: Map<string, Uint8Array>, entryName: string, handlers: XmlHandlers) {
  const data = files.get(entryName)
  if (!data) refuse(`Workbook is missing ${entryName}.`)
  let src: string
  try {
    src = utf8.decode(data)
  } catch {
    refuse(`Workbook entry ${entryName} is not valid UTF-8.`)
  }
  const len = src.length
  let pos = src.startsWith('\uFEFF') ? 1 : 0
  const stack: string[] = []

  while (pos < len) {
    const lt = src.indexOf('<', pos)
    if (lt === -1) {
      const tail = src.slice(pos)
      if (tail.trim()) refuse(`Unexpected trailing text in ${entryName}.`)
      break
    }
    if (lt > pos) {
      const chunk = src.slice(pos, lt)
      if (stack.length > 0 && handlers.text) {
        handlers.text(decodeXmlEntities(chunk))
      } else if (stack.length === 0 && chunk.trim()) {
        refuse(`Malformed XML content in ${entryName}.`)
      }
    }
    pos = lt + 1
    if (pos >= len) refuse(`Malformed XML in ${entryName}.`)

    const next = src[pos]
    if (next === '?') {
      const end = src.indexOf('?>', pos + 1)
      if (end === -1) refuse(`Unclosed XML processing instruction in ${entryName}.`)
      pos = end + 2
      continue
    }
    if (next === '!') {
      if (src.startsWith('!--', pos)) {
        const end = src.indexOf('-->', pos + 3)
        if (end === -1) refuse(`Unclosed XML comment in ${entryName}.`)
        pos = end + 3
        continue
      }
      if (src.startsWith('![CDATA[', pos)) {
        refuse('XML CDATA cell representations are unsupported.')
      }
      if (/^!doctype\b/i.test(src.slice(pos, pos + 10)) || /^!entity\b/i.test(src.slice(pos, pos + 10))) {
        refuse('XML document types are unsupported.')
      }
      refuse(`Unsupported XML declaration in ${entryName}.`)
    }
    if (next === '/') {
      pos += 1
      const nameStart = pos
      while (pos < len && !isWs(src.charCodeAt(pos)) && src[pos] !== '>') pos++
      const closeName = src.slice(nameStart, pos)
      while (pos < len && isWs(src.charCodeAt(pos))) pos++
      if (pos >= len || src[pos] !== '>') refuse(`Malformed closing tag in ${entryName}.`)
      pos += 1
      const expected = stack.pop()
      if (!closeName || expected !== closeName) refuse(`Mismatched XML closing tag in ${entryName}.`)
      handlers.closeTag?.(closeName)
      continue
    }

    const nameStart = pos
    while (pos < len && !isWs(src.charCodeAt(pos)) && src[pos] !== '>' && src[pos] !== '/') pos++
    const tagName = src.slice(nameStart, pos)
    if (!tagName) refuse(`Malformed XML opening tag in ${entryName}.`)

    const attrs: Record<string, string> = Object.create(null)
    let selfClosing = false
    while (pos < len) {
      while (pos < len && isWs(src.charCodeAt(pos))) pos++
      if (pos >= len) refuse(`Unclosed XML tag in ${entryName}.`)
      if (src[pos] === '>') {
        pos += 1
        break
      }
      if (src[pos] === '/') {
        if (src[pos + 1] !== '>') refuse(`Malformed self-closing XML tag in ${entryName}.`)
        selfClosing = true
        pos += 2
        break
      }
      const attrStart = pos
      while (pos < len && !isWs(src.charCodeAt(pos)) && src[pos] !== '=' && src[pos] !== '>' && src[pos] !== '/') pos++
      const attrName = src.slice(attrStart, pos)
      if (!attrName) refuse(`Malformed XML attribute in ${entryName}.`)
      while (pos < len && isWs(src.charCodeAt(pos))) pos++
      if (src[pos] !== '=') refuse(`Malformed XML attribute in ${entryName}.`)
      pos += 1
      while (pos < len && isWs(src.charCodeAt(pos))) pos++
      const quote = src[pos]
      if (quote !== '"' && quote !== '\'') refuse(`Unquoted XML attribute in ${entryName}.`)
      pos += 1
      const valStart = pos
      const valEnd = src.indexOf(quote, valStart)
      if (valEnd === -1) refuse(`Unclosed XML attribute in ${entryName}.`)
      attrs[attrName] = decodeXmlEntities(src.slice(valStart, valEnd))
      pos = valEnd + 1
    }

    if (!selfClosing) stack.push(tagName)
    handlers.openTag?.(tagName, attrs, selfClosing)
    if (selfClosing) handlers.closeTag?.(tagName)
  }

  if (stack.length > 0) refuse(`Unclosed XML element in ${entryName}.`)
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
        refuse('Shared string exceeds 64 KiB decoded cell limit.')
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

const BUILTIN_DATE_NUM_FMTS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47])

function isDateFormatCode(formatCode: string): boolean {
  // Strip quoted literal runs, escaped chars, spacing/fill markers, unwrap elapsed time tokens,
  // drop remaining locale/color brackets, inspect the positive section, and allow fractional seconds (.0+).
  const cleaned = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '')
    .replace(/\[(h+|m+|s+)\]/gi, '$1')
    .replace(/\[[^\]]*\]/g, '')
    .split(';')[0]!
    .replace(/(s+)\.0+/gi, '$1')
  return /[ymdhs]/i.test(cleaned) && !/[#0?]/.test(cleaned)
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

function excelSerialToIso(serial: number, date1904: boolean): string {
  // Excel's 1900 date system inherits Lotus 1-2-3's fictitious 1900-02-29 (serial 60):
  // serials 1..59 (Jan 1–Feb 28, 1900) are offset by 25568 days from 1970-01-01, while >= 60 use 25569.
  const epochDays = date1904 ? 24107 : serial < 60 ? 25568 : 25569
  const utcMs = Math.round((serial - epochDays) * 86_400_000)
  return new Date(utcMs).toISOString()
}

function formatNumericHeader(raw: string, style: CellStyleInfo | undefined, date1904: boolean): string {
  const num = Number(raw)
  if (!Number.isFinite(num)) return raw
  if (style) {
    if (BUILTIN_DATE_NUM_FMTS.has(style.numFmtId) || (style.formatCode && isDateFormatCode(style.formatCode))) {
      return excelSerialToIso(num, date1904)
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

function readWorksheetHeaders(
  files: Map<string, Uint8Array>,
  sheetPath: string,
  headerRow: number,
  sharedStrings: readonly string[],
  styles: readonly CellStyleInfo[],
  date1904: boolean,
  onDataCell?: (row: number, column: number, text: string) => void,
): ImportColumn[] {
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
        if (Number.isFinite(rowNum) && rowNum > headerRow + IMPORT_LIMITS.rows) {
          refuse(`Row ${attrs.r}: exceeds 5,000 data rows.`)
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
        if (cellCol > IMPORT_LIMITS.columns) {
          refuse(`Row ${cellRow}, column ${cellCol}: exceeds 200 columns.`)
        }
        if (cellRow > headerRow + IMPORT_LIMITS.rows) {
          refuse(`Row ${cellRow}, column ${cellCol}: exceeds 5,000 data rows.`)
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
        refuse(`Cell ${cellRef}: exceeds 64 KiB decoded cell limit.`)
      }
      if (cellRow !== headerRow && !onDataCell) return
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
        if (inCell && (cellRow === headerRow || onDataCell)) {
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
            case 'e': {
              refuse(`Cell ${cellRef}: unsupported cell representation.`)
            }
            case '':
            case 'n': {
              if (hasValue && valueText !== '') {
                const style = cellStyleIdx >= 0 ? styles[cellStyleIdx] : undefined
                text = formatNumericHeader(valueText, style, date1904)
              }
              break
            }
            default: {
              refuse(`Cell ${cellRef}: unsupported cell representation.`)
            }
          }
          if (byteLength(text) > IMPORT_LIMITS.cell) {
            refuse(`Row ${cellRow}, column ${cellCol}: exceeds 64 KiB decoded cell limit.`)
          }
          if (cellRow === headerRow) {
            if (onDataCell && headerCells.has(cellCol)) refuse('Duplicate header cell.')
            headerCells.set(cellCol, text)
            if (cellCol > maxHeaderColumn) maxHeaderColumn = cellCol
          } else {
            onDataCell?.(cellRow, cellCol, text)
          }
        }
        inCell = false
      }
    },
  })

  if (maxHeaderColumn === 0) refuse(`Header row ${headerRow} is empty.`)
  const columns: ImportColumn[] = []
  for (let column = 1; column <= maxHeaderColumn; column++) {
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
  onDataCell?: (row: number, column: number, text: string) => void,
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

  if (sheets.length === 0 || sheets.some((s) => !s.name) || new Set(sheets.map((s) => s.name)).size !== sheets.length) {
    refuse('Ambiguous or missing worksheet names.')
  }
  const worksheets = sheets.map((sheet) => sheet.name)
  if (worksheet === null && !onDataCell) return { worksheets, columns: [] }

  const selected = onDataCell ? sheets[0] : sheets.find((sheet) => sheet.name === worksheet)
  const sheetPath = selected && relations.get(selected.relation)
  if (!sheetPath || !/^xl\/worksheets\/[^/]+\.xml$/.test(sheetPath)) {
    refuse('Choose an explicitly listed worksheet.')
  }
  if (!Number.isInteger(headerRow) || headerRow < 1 || headerRow > IMPORT_LIMITS.rows) {
    refuse('Choose a header row from 1 to 5,000.')
  }

  const sharedStrings = readSharedStrings(files)
  const styles = readStyles(files)
  const columns = readWorksheetHeaders(files, sheetPath, headerRow, sharedStrings, styles, date1904, onDataCell)
  return { worksheets, columns }
}

export async function previewWorkbook(
  input: Uint8Array,
  worksheet: string | null,
  headerRow: number,
): Promise<WorkbookPreview> {
  return readWorkbook(input, worksheet, headerRow)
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

/** The project spreadsheet always uses row one of sheet one. Codebooks never collect answer rows. */
export function readProjectWorksheet(
  input: { filename: string; base64: string },
  onDataCell: (row: number, column: number, text: string) => void,
): ImportColumn[] {
  return readWorkbook(workbookBytes(input), null, 1, onDataCell).columns
}
