import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zipSync } from 'fflate'
import {
  IMPORT_LIMITS,
  SchemaImportError,
  preflightWorkbook,
  previewWorkbook,
  previewWorkbookBase64,
} from '../src/schema-import.ts'

const enc = (text: string) => new TextEncoder().encode(text)

function colLetters(col: number): string {
  let n = col
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&apos;')
}

type CellSpec =
  | string
  | number
  | boolean
  | { shared: string }
  | { inline: string }
  | { rich: string[]; phonetic?: string }
  | { formula: string; result?: string | number; type?: string }
  | { num: number; style: number }
  | { date: string }
  | { error: string }
  | null

function buildXlsx(options: {
  sheets?: { name: string; rows: { r: number; cells: { c: number; v: CellSpec }[] }[]; merges?: string[] }[]
  stylesXml?: string
  date1904?: boolean
  contentTypesOverride?: string
  extraFiles?: Record<string, Uint8Array>
}): Uint8Array {
  const sheets = options.sheets ?? [{ name: 'Codebook', rows: [] }]
  const sharedStrings: string[] = []
  const addShared = (xmlInner: string) => {
    const idx = sharedStrings.length
    sharedStrings.push(xmlInner)
    return idx
  }

  const files: Record<string, Uint8Array> = Object.create(null)
  const sheetEntries: string[] = []
  const relEntries: string[] = []
  const contentOverrides: string[] = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
  ]

  sheets.forEach((sheet, idx) => {
    const sheetNum = idx + 1
    const rId = `rId${sheetNum}`
    sheetEntries.push(`<sheet name="${escapeXml(sheet.name)}" sheetId="${sheetNum}" r:id="${rId}"/>`)
    relEntries.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`,
    )
    contentOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )

    const rowsXml = sheet.rows
      .map((row) => {
        const cellsXml = row.cells
          .map(({ c, v }) => {
            const ref = `${colLetters(c)}${row.r}`
            if (v === null) return `<c r="${ref}"/>`
            if (typeof v === 'string') {
              const si = addShared(`<t>${escapeXml(v)}</t>`)
              return `<c r="${ref}" t="s"><v>${si}</v></c>`
            }
            if (typeof v === 'number') {
              return `<c r="${ref}"><v>${v}</v></c>`
            }
            if (typeof v === 'boolean') {
              return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`
            }
            if ('shared' in v) {
              const si = addShared(`<t>${escapeXml(v.shared)}</t>`)
              return `<c r="${ref}" t="s"><v>${si}</v></c>`
            }
            if ('inline' in v) {
              return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(v.inline)}</t></is></c>`
            }
            if ('rich' in v) {
              const runs = v.rich.map((part) => `<r><t>${escapeXml(part)}</t></r>`).join('')
              const rPh = v.phonetic ? `<rPh sb="0" eb="1"><t>${escapeXml(v.phonetic)}</t></rPh>` : ''
              const si = addShared(runs + rPh)
              return `<c r="${ref}" t="s"><v>${si}</v></c>`
            }
            if ('formula' in v) {
              const tAttr = v.type ? ` t="${v.type}"` : ''
              const vTag = v.result !== undefined ? `<v>${escapeXml(String(v.result))}</v>` : ''
              return `<c r="${ref}"${tAttr}><f>${escapeXml(v.formula)}</f>${vTag}</c>`
            }
            if ('num' in v) {
              return `<c r="${ref}" s="${v.style}"><v>${v.num}</v></c>`
            }
            if ('date' in v) {
              return `<c r="${ref}" t="d"><v>${escapeXml(v.date)}</v></c>`
            }
            if ('error' in v) {
              return `<c r="${ref}" t="e"><v>${escapeXml(v.error)}</v></c>`
            }
            return ''
          })
          .join('')
        return `<row r="${row.r}">${cellsXml}</row>`
      })
      .join('')

    const mergesXml = sheet.merges?.length
      ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
      : ''

    files[`xl/worksheets/sheet${sheetNum}.xml`] = enc(
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData>${mergesXml}</worksheet>`,
    )
  })

  if (sharedStrings.length > 0) {
    files['xl/sharedStrings.xml'] = enc(
      `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sharedStrings.map((s) => `<si>${s}</si>`).join('')}</sst>`,
    )
  }
  if (options.stylesXml) {
    files['xl/styles.xml'] = enc(options.stylesXml)
  }

  files['[Content_Types].xml'] = enc(
    options.contentTypesOverride ??
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${contentOverrides.join('')}</Types>`,
  )
  files['xl/workbook.xml'] = enc(
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${options.date1904 ? '<workbookPr date1904="1"/>' : ''}<sheets>${sheetEntries.join('')}</sheets></workbook>`,
  )
  files['xl/_rels/workbook.xml.rels'] = enc(
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relEntries.join('')}</Relationships>`,
  )
  if (options.extraFiles) {
    for (const [k, v] of Object.entries(options.extraFiles)) files[k] = v
  }
  return zipSync(files)
}

test('lists worksheets without reading columns, reads header row with rich/inline/padded/date/formula cells, and ignores other rows', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="0000"/></numFmts>
  <cellXfs count="3">
    <xf numFmtId="0"/>
    <xf numFmtId="164"/>
    <xf numFmtId="14"/>
  </cellXfs>
</styleSheet>`

  const xlsx = buildXlsx({
    stylesXml,
    sheets: [
      {
        name: 'Codebook',
        rows: [
          { r: 1, cells: [{ c: 1, v: 'Title banner above header' }] },
          {
            r: 2,
            cells: [
              { c: 1, v: 'A & B' },
              { c: 2, v: { num: 12, style: 1 } },
              { c: 3, v: { rich: ['Rich', ' text'], phonetic: 'ignored-ruby' } },
              { c: 4, v: { inline: 'Inline <header>' } },
              { c: 5, v: { formula: '1+1', result: 2 } },
              { c: 6, v: { num: 46295, style: 2 } }, // 2026-09-30T00:00:00.000Z
              { c: 7, v: true },
            ],
          },
          // Data row with error cell below header must be ignored
          { r: 3, cells: [{ c: 1, v: { error: '#DIV/0!' } }] },
        ],
      },
      {
        name: 'Notes',
        rows: [{ r: 1, cells: [{ c: 1, v: 'note' }] }],
      },
    ],
  })

  const listed = await previewWorkbook(xlsx, null, 1)
  assert.deepEqual(listed, { worksheets: ['Codebook', 'Notes'], columns: [] })

  const preview = await previewWorkbook(xlsx, 'Codebook', 2)
  assert.deepEqual(preview.worksheets, ['Codebook', 'Notes'])
  assert.deepEqual(
    preview.columns.map((c) => [c.column, c.name, c.type, c.include]),
    [
      [1, 'A & B', 'string', true],
      [2, '0012', 'string', true],
      [3, 'Rich text', 'string', true],
      [4, 'Inline <header>', 'string', true],
      [5, '2', 'string', true],
      [6, '2026-09-30T00:00:00.000Z', 'string', true],
      [7, 'true', 'string', true],
    ],
  )
})

test('enforces exact 200-column, 5,000-row, and 64 KiB cell boundaries', async () => {
  const ok200 = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: Array.from({ length: 200 }, (_, i) => ({ c: i + 1, v: `f${i}` })) }] }],
  })
  assert.equal((await previewWorkbook(ok200, 'S', 1)).columns.length, 200)

  const bad201 = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: Array.from({ length: 201 }, (_, i) => ({ c: i + 1, v: `f${i}` })) }] }],
  })
  await assert.rejects(previewWorkbook(bad201, 'S', 1), /column 201/)

  const ok5000 = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: 'h' }] }, { r: 5001, cells: [{ c: 1, v: 'last' }] }] }],
  })
  assert.equal((await previewWorkbook(ok5000, 'S', 1)).columns.length, 1)

  const bad5001 = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: 'h' }] }, { r: 5002, cells: [{ c: 1, v: 'over' }] }] }],
  })
  await assert.rejects(previewWorkbook(bad5001, 'S', 1), /5,000 data rows/)

  const ok64k = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: 'a' }] }, { r: 2, cells: [{ c: 1, v: 'x'.repeat(IMPORT_LIMITS.cell) }] }] }],
  })
  assert.equal((await previewWorkbook(ok64k, 'S', 1)).columns.length, 1)

  const bad64k = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: 'a' }] }, { r: 2, cells: [{ c: 1, v: 'x'.repeat(IMPORT_LIMITS.cell + 1) }] }] }],
  })
  await assert.rejects(previewWorkbook(bad64k, 'S', 1), /64 KiB/)
})

test('refuses merged headers, uncached formulas, DOCTYPE, CDATA, macros, encryption, and ZIP bombs/traversal', async () => {
  // Merged header overlapping headerRow
  const merged = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: 'a' }, { c: 2, v: 'b' }] }], merges: ['A1:B1'] }],
  })
  await assert.rejects(previewWorkbook(merged, 'S', 1), /Merged header A1:B1/)

  // Merged cell below headerRow is allowed
  const mergedBelow = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: 'a' }] }], merges: ['A2:B2'] }],
  })
  assert.equal((await previewWorkbook(mergedBelow, 'S', 1)).columns.length, 1)

  // Uncached formula in header row
  const uncached = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: { formula: 'SUM(A2:A5)' } }] }] }],
  })
  await assert.rejects(previewWorkbook(uncached, 'S', 1), /formula has no cached result/)

  // DOCTYPE rejection
  const withDoctype = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: 'a' }] }] }],
    contentTypesOverride:
      '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "bad">]><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
  })
  await assert.rejects(previewWorkbook(withDoctype, 'S', 1), /document types are unsupported/)

  // CDATA rejection
  const withCdata = buildXlsx({
    sheets: [{ name: 'S', rows: [{ r: 1, cells: [{ c: 1, v: 'a' }] }] }],
    extraFiles: {
      'xl/sharedStrings.xml': enc(
        '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t><![CDATA[a]]></t></si></sst>',
      ),
    },
  })
  await assert.rejects(previewWorkbook(withCdata, 'S', 1), /CDATA/)

  // Macro-enabled & encrypted rejection
  assert.throws(() => preflightWorkbook(zipSync({ 'xl/vbaProject.bin': new Uint8Array(1) })), /Macro-enabled/)
  assert.throws(() => preflightWorkbook(zipSync({ 'EncryptedPackage': new Uint8Array(1) })), /Macro-enabled and encrypted/)

  // Path traversal & case-duplicate entry rejection
  for (const badName of ['../workbook.xml', '/workbook.xml', 'xl\\workbook.xml']) {
    assert.throws(() => preflightWorkbook(zipSync({ [badName]: new Uint8Array() })), /Invalid ZIP entry name/)
  }
  assert.throws(
    () => preflightWorkbook(zipSync({ 'xl/A.xml': new Uint8Array(), 'xl/a.xml': new Uint8Array() })),
    /Duplicate or ambiguous/,
  )

  // Compressed > 5 MiB & ZIP bomb > 25 MiB (declared & lying central directory)
  assert.throws(() => preflightWorkbook(new Uint8Array(IMPORT_LIMITS.compressed + 1)), /5 MiB/)
  const bomb = zipSync({ padding: new Uint8Array(IMPORT_LIMITS.expanded + 1) })
  await assert.rejects(previewWorkbook(bomb, 'S', 1), /25 MiB/)
  const view = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength)
  for (let at = 0; at < bomb.length - 46; at++) {
    if (view.getUint32(at, true) === 0x02014b50) view.setUint32(at + 24, 0, true)
  }
  await assert.rejects(previewWorkbook(bomb, 'S', 1), /actual expanded/)
})

test('previewWorkbookBase64 validates filename, base64 bounds, and decodes clean workbooks', async () => {
  const xlsx = buildXlsx({
    sheets: [{ name: 'Sheet1', rows: [{ r: 1, cells: [{ c: 1, v: 'author' }, { c: 2, v: 'date' }] }] }],
  })
  const base64 = Buffer.from(xlsx).toString('base64')

  const res = await previewWorkbookBase64({ filename: 'codebook.xlsx', base64, worksheet: 'Sheet1', headerRow: 1 })
  assert.deepEqual(res.columns.map((c) => c.name), ['author', 'date'])

  await assert.rejects(
    previewWorkbookBase64({ filename: 'codebook.xlsm', base64, worksheet: null, headerRow: 1 }),
    (err: unknown) => err instanceof SchemaImportError && err.code === 'schema_import_failed',
  )
  await assert.rejects(
    previewWorkbookBase64({ filename: 'big.xlsx', base64: 'A'.repeat(7_500_000), worksheet: null, headerRow: 1 }),
    /5 MiB/,
  )
})

test('recognizes fractional-second custom date/time header formats matching Web while keeping numeric formats raw', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="7">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss.000"/>
    <numFmt numFmtId="165" formatCode="[$-409]yyyy-mm-dd hh:mm:ss.000;@"/>
    <numFmt numFmtId="166" formatCode="hh:mm:ss.0"/>
    <numFmt numFmtId="167" formatCode="[ss].000"/>
    <numFmt numFmtId="168" formatCode="0000"/>
    <numFmt numFmtId="169" formatCode="#,##0.00"/>
    <numFmt numFmtId="170" formatCode="0.00s"/>
  </numFmts>
  <cellXfs count="8">
    <xf numFmtId="0"/>
    <xf numFmtId="164"/>
    <xf numFmtId="165"/>
    <xf numFmtId="166"/>
    <xf numFmtId="167"/>
    <xf numFmtId="168"/>
    <xf numFmtId="169"/>
    <xf numFmtId="170"/>
  </cellXfs>
</styleSheet>`

  const xlsx = buildXlsx({
    stylesXml,
    sheets: [
      {
        name: 'Dates',
        rows: [
          {
            r: 1,
            cells: [
              { c: 1, v: { num: 46295, style: 1 } }, // yyyy-mm-dd hh:mm:ss.000 -> 2026-09-30T00:00:00.000Z
              { c: 2, v: { num: 46295, style: 2 } }, // [$-409]yyyy-mm-dd hh:mm:ss.000;@ -> 2026-09-30T00:00:00.000Z
              { c: 3, v: { num: 0.5, style: 3 } }, // hh:mm:ss.0 (pure time-of-day) -> stays raw '0.5', NOT 1899-12-31
              { c: 4, v: { num: 46295, style: 4 } }, // [ss].000 (elapsed duration) -> stays raw '46295'
              { c: 5, v: { num: 12, style: 5 } }, // 0000 -> 0012
              { c: 6, v: { num: 46295, style: 6 } }, // #,##0.00 -> 46295
              { c: 7, v: { num: 46295, style: 7 } }, // 0.00s -> 46295
            ],
          },
        ],
      },
    ],
  })

  const preview = await previewWorkbook(xlsx, 'Dates', 1)
  assert.deepEqual(
    preview.columns.map((c) => c.name),
    [
      '2026-09-30T00:00:00.000Z',
      '2026-09-30T00:00:00.000Z',
      '0.5',
      '46295',
      '0012',
      '46295',
      '46295',
    ],
  )
})

test('converts Excel 1900 date serials accurately before and after the Lotus 1-2-3 leap-year offset and keeps fictitious serial 60 distinct (L2)', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss.000"/>
  </numFmts>
  <cellXfs count="2">
    <xf numFmtId="0"/>
    <xf numFmtId="164"/>
  </cellXfs>
</styleSheet>`

  const xlsx = buildXlsx({
    stylesXml,
    sheets: [
      {
        name: 'EarlyDates',
        rows: [
          {
            r: 1,
            cells: [
              { c: 1, v: { num: 1, style: 1 } }, // Jan 1, 1900
              { c: 2, v: { num: 59, style: 1 } }, // Feb 28, 1900
              { c: 3, v: { num: 60, style: 1 } }, // Fictitious 1900-02-29 -> stays distinct raw '60'
              { c: 4, v: { num: 61, style: 1 } }, // Mar 1, 1900
              { c: 5, v: { num: 46295, style: 1 } }, // Sep 30, 2026
            ],
          },
        ],
      },
    ],
  })

  const preview = await previewWorkbook(xlsx, 'EarlyDates', 1)
  assert.deepEqual(
    preview.columns.map((c) => c.name),
    [
      '1900-01-01T00:00:00.000Z',
      '1900-02-28T00:00:00.000Z',
      '60',
      '1900-03-01T00:00:00.000Z',
      '2026-09-30T00:00:00.000Z',
    ],
  )
})

test('parses timezone-naive OOXML t="d" ISO date headers strictly as UTC independent of local timezone', async () => {
  const xlsx = buildXlsx({
    sheets: [
      {
        name: 'IsoDates',
        rows: [
          {
            r: 1,
            cells: [
              { c: 1, v: { date: '2026-01-01T00:00:00' } },
              { c: 2, v: { date: '2026-01-01T00:00:00.500' } },
              { c: 3, v: { date: '2026-01-01 00:00:00' } },
              { c: 4, v: { date: '2026-01-01' } },
              { c: 5, v: { date: '2026-01-01T02:00:00+02:00' } },
              { c: 6, v: { date: '2026-01-01T00:00:00Z' } },
            ],
          },
        ],
      },
    ],
  })

  const preview = await previewWorkbook(xlsx, 'IsoDates', 1)
  assert.deepEqual(
    preview.columns.map((c) => c.name),
    [
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.500Z',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ],
  )
})

test('preserves leading minus sign when zero-padding negative integer headers', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="0000"/>
  </numFmts>
  <cellXfs count="2">
    <xf numFmtId="0"/>
    <xf numFmtId="164"/>
  </cellXfs>
</styleSheet>`

  const xlsx = buildXlsx({
    stylesXml,
    sheets: [
      {
        name: 'NegPad',
        rows: [
          {
            r: 1,
            cells: [
              { c: 1, v: { num: -7, style: 1 } },
              { c: 2, v: { num: 7, style: 1 } },
              { c: 3, v: { num: -12345, style: 1 } },
              { c: 4, v: { num: 0, style: 1 } },
            ],
          },
        ],
      },
    ],
  })

  const preview = await previewWorkbook(xlsx, 'NegPad', 1)
  assert.deepEqual(
    preview.columns.map((c) => c.name),
    ['-0007', '0007', '-12345', '0000'],
  )
})
