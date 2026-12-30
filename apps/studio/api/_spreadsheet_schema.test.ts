import ExcelJS from 'exceljs'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { MAX_SCHEMA_DEFINITION_BYTES, templateToNodes } from 'extraction/schema'
import { fitsSpreadsheetTemplate } from '../shared/spreadsheetTemplate.js'
import {
  buildSpreadsheetTemplate,
  columnFieldIds,
  parseSpreadsheetColumns,
  parseSpreadsheetRows,
} from './_spreadsheet_schema.js'

describe('parseSpreadsheetColumns', () => {
  it('reads the header row and never reads the values below it', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(['filename', 'species', 'temperature'])
    sheet.addRow(['doc1.pdf', 'Salmon', 4.2])
    sheet.addRow(['doc1.pdf', 'Cod', 3.8])
    const buffer = await workbook.xlsx.writeBuffer()

    const columns = await parseSpreadsheetColumns(buffer as unknown as ArrayBuffer)

    expect(columns).toEqual([
      { columnName: 'filename' },
      { columnName: 'species' },
      { columnName: 'temperature' },
    ])
  })

  it('skips blank header cells without producing a column', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(['species', null, 'temperature'])
    sheet.addRow(['Salmon', 'ignored', 4.2])
    const buffer = await workbook.xlsx.writeBuffer()

    expect(await parseSpreadsheetColumns(buffer as unknown as ArrayBuffer)).toEqual([
      { columnName: 'species' },
      { columnName: 'temperature' },
    ])
  })

  it('returns no columns for an empty workbook', async () => {
    const workbook = new ExcelJS.Workbook()
    workbook.addWorksheet('Sheet1')
    const buffer = await workbook.xlsx.writeBuffer()
    expect(await parseSpreadsheetColumns(buffer as unknown as ArrayBuffer)).toEqual([])
  })
})

describe('M7 & L2: spreadsheet header collisions and time/serial-60 preservation', () => {
  it('M7: parseSpreadsheetRows rejects duplicate trimmed headers before projecting rows', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(['Amount', ' Amount '])
    sheet.addRow(['100', ''])
    const buffer = (await workbook.xlsx.writeBuffer()) as ArrayBuffer
    await expect(parseSpreadsheetRows(buffer)).rejects.toThrow(/Duplicate column header in the first row/)
  })

  it('M7: buildSpreadsheetTemplate rejects equal normalized paths such as a.b vs a..b', () => {
    const result = buildSpreadsheetTemplate(
      [{ columnName: 'a.b' }, { columnName: 'a..b' }],
      '.',
    )
    expect(result).toEqual({
      ok: false,
      conflicts: [['a.b', 'a..b']],
    })
  })

  it('L2: preserves pure time-of-day, elapsed durations, and fictitious Excel serial 60 without turning them into wrong calendar dates', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Times')
    sheet.addRow(['time_cell', 'elapsed_cell', 'serial_59', 'serial_60', 'serial_61'])
    sheet.addRow([0.5, 0.75, 59, 60, 61])
    sheet.getCell('A2').numFmt = 'hh:mm'
    sheet.getCell('B2').numFmt = '[h]:mm'
    sheet.getCell('C2').numFmt = 'yyyy-mm-dd'
    sheet.getCell('D2').numFmt = 'yyyy-mm-dd'
    sheet.getCell('E2').numFmt = 'yyyy-mm-dd'
    const parsed = await parseSpreadsheetRows((await workbook.xlsx.writeBuffer()) as ArrayBuffer)
    expect(parsed.rows).toEqual([
      {
        time_cell: '0.5',
        elapsed_cell: '0.75',
        serial_59: '1900-02-28T00:00:00.000Z',
        serial_60: '60',
        serial_61: '1900-03-01T00:00:00.000Z',
      },
    ])
  })
})

function worksheetBytes(rows: string, strings?: string) {
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<Types><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'),
    'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Data" r:id="first"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="first" Target="worksheets/data.xml"/></Relationships>'),
    'xl/worksheets/data.xml': strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
    ...(strings ? { 'xl/sharedStrings.xml': strToU8(`<sst><si><t>${strings}</t></si></sst>`) } : {}),
  }))
}

describe('parseSpreadsheetRows', () => {
  it('identifies the ZIP entry limit separately from the compressed size limit', async () => {
    const files = Object.fromEntries(Array.from({ length: 1_001 }, (_, index) => [String(index), new Uint8Array()]))
    const input = Buffer.from(zipSync(files, { level: 0 }))
    await expect(parseSpreadsheetRows(input)).rejects.toThrow('1,001 ZIP entries. The limit is 1,000.')
  })

  it('counts only retained rows and named columns, including a cell at Excel’s last address', async () => {
    const input = worksheetBytes(
      '<row r="1"><c r="A1" t="str"><v>first</v></c><c r="XFD1" t="str"><v>last</v></c></row>' +
      '<row r="1048576"><c r="XFD1048576"><v>42</v></c></row>' +
      '<row r="8500"><c r="B8500"><v>unlabelled</v></c></row>' +
      '<row r="3"><c r="A3"><v>3</v></c></row>',
    )
    expect(await parseSpreadsheetRows(input)).toEqual({
      columns: [{ columnName: 'first' }, { columnName: 'last' }],
      rows: [{ first: '3', last: '' }, { first: '', last: '42' }],
    })
  })

  it('accepts a million stored cells and rejects a larger sparse rectangle before materialization', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Rows')
    sheet.addRow(Array.from({ length: 1_000 }, (_, i) => `col${i}`))
    for (let i = 0; i < 1_000; i++) sheet.addRow([i])
    const data = await parseSpreadsheetRows(await workbook.xlsx.writeBuffer() as ArrayBuffer)
    expect(data.rows).toHaveLength(1_000)
    expect(data.rows.at(-1)).toMatchObject({ col0: '999', col999: '' })
    sheet.addRow(['excess'])
    await expect(parseSpreadsheetRows(await workbook.xlsx.writeBuffer() as ArrayBuffer))
      .rejects.toThrow(/1,001 nonblank rows × 1,000 columns.*1,001,000 cells.*1,000,000/)
  })

  it('charges each decoded shared-string header before expanding data rows', async () => {
    const headers = Array.from({ length: 401 }, (_, n) =>
      `<c r="${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + n % 26)}1" t="s"><v>0</v></c>`,
    ).join('')
    const data = worksheetBytes(`<row r="1">${headers}</row>`, 'x'.repeat(65_536))
    await expect(parseSpreadsheetRows(data)).rejects.toThrow(/25 MiB of decoded values.*26,279,936 bytes/)
    await expect(parseSpreadsheetColumns(data)).rejects.toThrow(/25 MiB of decoded values/)
  })

  it('projects only named columns, retains padded identifiers and never evaluates formulas', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Rows')
    sheet.addRow([' filename ', null, 'id', 'count'])
    sheet.addRow(['one.pdf', 'ignored', 23, { formula: '1+2', result: 3 }])
    sheet.getCell('C2').numFmt = '0000'
    sheet.addRow([null, 'unlabelled only'])
    sheet.getCell('A5002').value = 'last.pdf'
    const parsed = await parseSpreadsheetRows(await workbook.xlsx.writeBuffer() as ArrayBuffer)
    expect(parsed.rows).toEqual([
      { filename: 'one.pdf', id: '0023', count: '3' },
      { filename: 'last.pdf', id: '', count: '' },
    ])
  })
  it('keeps the header and each non-blank data row keyed by column name', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(['filename', 'species', 'temperature'])
    sheet.addRow(['doc1.pdf', 'Salmon', 4.2])
    sheet.addRow(['doc1.pdf', 'Cod', null])
    sheet.addRow([null, null, null])
    const buffer = await workbook.xlsx.writeBuffer()

    const parsed = await parseSpreadsheetRows(buffer as unknown as ArrayBuffer)

    expect(parsed.columns).toEqual([
      { columnName: 'filename' },
      { columnName: 'species' },
      { columnName: 'temperature' },
    ])
    expect(parsed.rows).toEqual([
      { filename: 'doc1.pdf', species: 'Salmon', temperature: '4.2' },
      { filename: 'doc1.pdf', species: 'Cod', temperature: '' },
    ])
  })

  it('rejects answer rows without a header row instead of storing an empty version', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow([null, null])
    sheet.addRow(['ignored', 'ignored'])
    const buffer = await workbook.xlsx.writeBuffer()

    await expect(parseSpreadsheetRows(buffer as unknown as ArrayBuffer)).rejects.toThrow('at least one named column')
  })

  it('keeps an error code as its displayed text, as the web importer always has', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(['filename', 'lookup', 'total'])
    sheet.addRow(['doc1.pdf', { error: '#N/A' }, { formula: 'SUM(1,2)', result: 3 }])
    const parsed = await parseSpreadsheetRows(await workbook.xlsx.writeBuffer() as ArrayBuffer)
    expect(parsed.rows).toEqual([{ filename: 'doc1.pdf', lookup: '#N/A', total: '3' }])
  })

  it('refuses a data-row formula without a cached result instead of storing a blank', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(['filename', 'total'])
    sheet.addRow(['doc1.pdf', { formula: 'SUM(D2:D9)' }])
    await expect(parseSpreadsheetRows(await workbook.xlsx.writeBuffer() as ArrayBuffer))
      .rejects.toThrow('Cell B2: formula has no cached result.')
  })

  it('drops rows whose only cells are empty or styled, however wide the header', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(Array.from({ length: 2000 }, (_, i) => `c${i}`))
    for (let row = 2; row <= 50; row++) sheet.getCell(row, 1 + (row % 2000)).numFmt = '0.00'
    sheet.getCell(51, 1999).value = 'kept'
    const parsed = await parseSpreadsheetRows(await workbook.xlsx.writeBuffer() as ArrayBuffer)
    expect(parsed.columns).toHaveLength(2000)
    expect(parsed.rows).toHaveLength(1)
    expect(parsed.rows[0]!.c1998).toBe('kept')
    expect(Object.values(parsed.rows[0]!).filter(Boolean)).toEqual(['kept'])
  })

  it('falls back to raw text for out-of-range Excel date serials and keeps Standard-formatted numbers numeric', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sheet1')
    sheet.addRow(['filename', 'huge_date', 'plain_num'])
    sheet.addRow(['doc1.pdf', 1e9, 42])
    sheet.getCell('B2').numFmt = 'yyyy-mm-dd'
    sheet.getCell('C2').numFmt = 'Standard'
    const parsed = await parseSpreadsheetRows(await workbook.xlsx.writeBuffer() as ArrayBuffer)
    expect(parsed.rows).toEqual([{ filename: 'doc1.pdf', huge_date: '1000000000', plain_num: '42' }])
  })

  it('requires a header row when storing a project worksheet', async () => {
    const workbook = new ExcelJS.Workbook()
    workbook.addWorksheet('Sheet1')
    const buffer = await workbook.xlsx.writeBuffer()
    await expect(parseSpreadsheetRows(buffer as unknown as ArrayBuffer)).rejects.toThrow('at least one named column')
  })
})

describe('buildSpreadsheetTemplate', () => {
  it('reserves the record scope before accepting a definition exactly at the UTF-8 limit', () => {
    const base = { recordDescription: 'à', schemaNodes: [] }
    const remaining = MAX_SCHEMA_DEFINITION_BYTES - Buffer.byteLength(JSON.stringify({ ...base, recordScope: 'document' }))
    const recordDescription = base.recordDescription + 'x'.repeat(remaining)
    expect(fitsSpreadsheetTemplate({ ...base, recordDescription })).toBe(true)
    expect(fitsSpreadsheetTemplate({ ...base, recordDescription: recordDescription + 'x' })).toBe(false)
  })

  it('indexes a full-width sheet and reports normalized conflicts in either order', () => {
    const columns = Array.from({ length: 16_384 }, (_, i) => ({ columnName: 'group.field' + i }))
    const built = buildSpreadsheetTemplate(columns, '.')
    if (!built.ok) throw Error('A full-width sheet is supported')
    const mapping = columnFieldIds(templateToNodes(built.template), built.columnPaths)
    expect(Object.keys(mapping)).toHaveLength(columns.length)
    expect(mapping['group.field16383']).toBeTruthy()
    expect(buildSpreadsheetTemplate([...columns, { columnName: 'group' }], '.')).toEqual({
      ok: false, conflicts: [['group', 'group.field0']],
    })
  })

  it('bounds path depth and template size before recursive conversion and refuses reserved segments', () => {
    expect(buildSpreadsheetTemplate([{ columnName: 'x.'.repeat(59) + 'y' }], '.').ok).toBe(true)
    expect(buildSpreadsheetTemplate([{ columnName: 'x.'.repeat(60) + 'y' }], '.')).toMatchObject({ issue: 'depth' })
    expect(buildSpreadsheetTemplate([{ columnName: 'x._description' }], '.')).toMatchObject({ issue: 'reserved' })
    const large = Array.from({ length: 1100 }, (_, i) => ({ columnName: i + '.x'.repeat(59) }))
    expect(buildSpreadsheetTemplate(large, '.')).toMatchObject({ issue: 'size' })
  })

  const temperature = { columnName: 'temperature' }
  const notes = { columnName: 'notes' }

  it('builds a flat template of plain strings with no separator', () => {
    expect(buildSpreadsheetTemplate([temperature, notes], null)).toEqual({
      ok: true,
      template: { temperature: 'string', notes: 'string' },
      columnPaths: new Map([
        ['temperature', ['temperature']],
        ['notes', ['notes']],
      ]),
    })
  })

  it('treats a dotted header as one literal flat field when no separator is given', () => {
    expect(buildSpreadsheetTemplate([{ columnName: 'measurement.temperature' }], null)).toEqual({
      ok: true,
      template: { 'measurement.temperature': 'string' },
      columnPaths: new Map([['measurement.temperature', ['measurement.temperature']]]),
    })
  })

  it('groups columns sharing a dot-separated prefix into a nested object', () => {
    expect(
      buildSpreadsheetTemplate(
        [
          { columnName: 'measurement.temperature' },
          { columnName: 'measurement.unit' },
        ],
        '.',
      ),
    ).toEqual({
      ok: true,
      template: { measurement: { temperature: 'string', unit: 'string' } },
      columnPaths: new Map([
        ['measurement.temperature', ['measurement', 'temperature']],
        ['measurement.unit', ['measurement', 'unit']],
      ]),
    })
  })

  it('reports a leaf/group conflict instead of silently resolving it', () => {
    const result = buildSpreadsheetTemplate(
      [
        { columnName: 'measurement' },
        { columnName: 'measurement.temperature' },
      ],
      '.',
    )
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.conflicts).toEqual([
      ['measurement', 'measurement.temperature'],
    ])
  })

  it('produces a template that round-trips through templateToNodes', () => {
    const result = buildSpreadsheetTemplate(
      [
        { columnName: 'measurement.temperature' },
        { columnName: 'measurement.unit' },
        { columnName: 'species' },
      ],
      '.',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok result')
    const nodes = templateToNodes(result.template)
    const measurement = nodes.find((node) => node.name === 'measurement')
    expect(measurement?.type).toBe('object')
    expect(measurement?.children?.map((child) => child.name)).toEqual(['temperature', 'unit'])
    expect(measurement?.children?.every((child) => child.type === 'string')).toBe(true)
    expect(nodes.find((node) => node.name === 'species')?.type).toBe('string')
  })

  it('excludes a "filename" column (case-insensitive) from the template, regardless of purpose', () => {
    const result = buildSpreadsheetTemplate(
      [{ columnName: 'Filename' }, { columnName: 'species' }],
      null,
    )
    expect(result).toEqual({
      ok: true,
      template: { species: 'string' },
      columnPaths: new Map([['species', ['species']]]),
    })
  })

  it('keeps a separator-only column header as a literal flat field instead of producing an undefined key', () => {
    const result = buildSpreadsheetTemplate([{ columnName: '.' }], '.')
    expect(result).toEqual({
      ok: true,
      template: { '.': 'string' },
      columnPaths: new Map([['.', ['.']]]),
    })
  })
})

describe('columnFieldIds', () => {
  it('maps each column to the id of the node its path resolved to', () => {
    const result = buildSpreadsheetTemplate(
      [
        { columnName: 'measurement.temperature' },
        { columnName: 'species' },
      ],
      '.',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok result')
    const nodes = templateToNodes(result.template)
    const mapping = columnFieldIds(nodes, result.columnPaths)

    const measurement = nodes.find((node) => node.name === 'measurement')!
    const temperature = measurement.children!.find((node) => node.name === 'temperature')!
    const species = nodes.find((node) => node.name === 'species')!

    expect(mapping).toEqual({
      'measurement.temperature': temperature.id,
      species: species.id,
    })
  })

  it('must be computed once at creation time, before any rename — re-walking by name afterwards fails', () => {
    const result = buildSpreadsheetTemplate([{ columnName: 'species' }], null)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok result')
    const nodes = templateToNodes(result.template)

    // Computed immediately, while the tree still matches the column names:
    // this is the id a caller must persist/return right away.
    const idAtCreation = columnFieldIds(nodes, result.columnPaths).species
    expect(idAtCreation).toBe(nodes.find((node) => node.name === 'species')!.id)

    // If a field is later renamed and someone tries to re-derive the mapping
    // by walking the tree by name again, it no longer finds anything --
    // proving the id must be captured up front, not recomputed after edits.
    const renamed = nodes.map((node) => (node.name === 'species' ? { ...node, name: 'organism' } : node))
    expect(columnFieldIds(renamed, result.columnPaths)).toEqual({})
  })
})
