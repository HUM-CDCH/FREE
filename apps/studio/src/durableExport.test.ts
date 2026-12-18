import { describe, it, expect, vi, afterEach } from 'vitest'
import ExcelJS from 'exceljs'
import type { SchemaNode } from 'extraction/schema'
import { downloadDurableBatch, downloadDurableExport, durableBatchExportBlob, durableExportBlob, durableExportTables, fixedDurableValues, type BatchExportMember, type Fixed } from './durableExport'

vi.mock('./auth/authenticatedFetch', () => ({ authenticatedFetch: (...args: unknown[]) => fetch(...args as Parameters<typeof fetch>) }))
afterEach(() => vi.unstubAllGlobals())

type Value = Fixed['page']['values'][number]
const title: SchemaNode = { id: 'title', name: 'title', type: 'string' }
const site: SchemaNode = { id: 'site', name: 'site', type: 'string' }
const year: SchemaNode = { id: 'year', name: 'year', type: 'integer' }
const gilded: SchemaNode = { id: 'gilded', name: 'gilded', type: 'boolean' }
const names: SchemaNode = { id: 'names', name: 'names', type: 'array', itemType: 'string' }
const finds: SchemaNode = { id: 'finds', name: 'finds', type: 'array', children: [{ id: 'name', name: 'name', type: 'string' }, { id: 'count', name: 'count', type: 'integer' }] }
const catalogue: SchemaNode = { id: 'catalogue', name: 'catalogue', type: 'string', valueSource: 'document' }

function value(record: number, node: SchemaNode, modelValue: unknown, extra: Record<string, unknown> = {}): Value {
  return { id: `record-${record}:${node.id}`, recordId: `record-${record}`, fieldId: node.id, path: ['records', record, node.name], selectionId: 'used',
    schemaRevisionId: 'historical', node, modelValue, evidence: [], links: [], grounding: 'ungrounded', processing: 'saved', lineage: [],
    correction: null, historicalCorrection: null, ...extra } as unknown as Value
}
const decided = (action: string, decided?: unknown) => ({ correction: { revision: 1, decision: { action, ...(decided === undefined ? {} : { value: decided }), evidence: [], included: true } } })
const values: Value[] = [
  value(0, title, 'Grave 8', decided('EDITED', 'Corrected 8')), value(0, site, '=1+1'), value(0, year, 0), value(0, gilded, false),
  value(0, names, ['Ada', 'Bob']), value(0, finds, [{ name: 'Nadel', count: 2 }, { name: 'Ring', count: 1 }]),
  value(1, title, '第3号'), value(1, site, 'Jade', decided('APPROVED')), value(1, year, 1902, decided('REJECTED')), value(1, gilded, true),
  value(1, names, []), value(1, finds, null),
  { ...value(0, catalogue, 'Fundkatalog Süd'), id: 'catalogue', recordId: 'document' },
]
const fixed = {
  state: { extractionId: 'extraction', strategy: 'CATALOG', sourceRevisionId: 'source', status: 'PAUSED', snapshotVersion: 1, feedbackVersion: 2,
    selection: { id: 'used', ordinal: 1, schemaRevisionId: 'historical', schemaTree: { schemaNodes: [title, site, year, gilded, names, finds, catalogue] } }, source: { generation: 'g1' } },
  page: { snapshotVersion: 1, feedbackVersion: 2, status: 'PAUSED', finalization: null, coverage: { incomplete: true },
    reviewCounts: { required: 12, toCheck: 9, approved: 1, edited: 1, rejected: 1 }, values, total: values.length, next: null },
} as unknown as Fixed
const root = { rowsRepresent: '$', otherRepeatedFields: 'preserve' as const }

async function workbook(blob: Blob) {
  expect(blob.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const book = new ExcelJS.Workbook()
  await book.xlsx.load(await blob.arrayBuffer())
  return book
}
function cells(sheet: ExcelJS.Worksheet): unknown[][] {
  const rows: unknown[][] = []
  sheet.eachRow((row) => rows.push(Array.from({ length: sheet.columnCount }, (_, index) => row.getCell(index + 1).value ?? null)))
  return rows
}
/** A browser double for the download path: records what would be saved. */
function stubDownloads() {
  const downloads: { blob: Blob; filename: string }[] = [], blobs = new Map<string, Blob>()
  vi.stubGlobal('document', { body: { append: () => undefined }, createElement: () => ({ href: '', download: '', hidden: false, remove: () => undefined,
    click(this: { href: string; download: string }) { downloads.push({ blob: blobs.get(this.href)!, filename: this.download }) } }) })
  vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: (blob: Blob) => { const url = `blob:${blobs.size}`; blobs.set(url, blob); return url }, revokeObjectURL: () => undefined }))
  return downloads
}

describe('durable exports', () => {
  it('writes JSON with the template\'s nesting kept: lists of groups stay lists of objects, document fields once', async () => {
    const blob = await durableExportBlob(fixed, values, 'json', { ...root, rowsRepresent: 'finds' }, 'Beretning.pdf')
    expect(blob.type).toBe('application/json')
    const read = JSON.parse(await blob.text())
    expect(read).toMatchObject({ sourceDocument: 'Beretning.pdf', extractionId: 'extraction', resultsVersion: 1, decisionsVersion: 2, reviewed: false,
      document: { catalogue: 'Fundkatalog Süd' } })
    expect(read.records).toEqual([
      { title: 'Corrected 8', site: '=1+1', year: 0, gilded: false, names: ['Ada', 'Bob'], finds: [{ name: 'Nadel', count: 2 }, { name: 'Ring', count: 1 }] },
      { title: '第3号', site: 'Jade', year: null, gilded: true, names: [], finds: null },
    ])
  })
  it('writes a batch\'s JSON as one entry per document, each with its own records', async () => {
    const members = ['one', 'two'].map(id => ({ extractionId: id, sourceDocumentId: id, sourceDocumentName: `${id}.pdf`, sourceRevisionId: id, status: 'PAUSED' }))
    const snapshots = members.map((member, index) => ({ fixed, member, values: [value(0, finds, Array.from({ length: index + 1 }, (_, n) => ({ name: `Find ${n}` })))] }))
    const read = JSON.parse(await (await durableBatchExportBlob({ batchExtractionId: 'batch' }, members, snapshots, 'json', root)).text())
    expect(read.documents.map((document: { sourceDocument: string; sourceDocumentId: string; batchExtractionId: string; records: unknown }) =>
      [document.sourceDocument, document.sourceDocumentId, document.batchExtractionId, document.records])).toEqual([
      ['one.pdf', 'one', 'batch', [{ finds: [{ name: 'Find 0', count: null }] }]],
      ['two.pdf', 'two', 'batch', [{ finds: [{ name: 'Find 0', count: null }, { name: 'Find 1', count: null }] }]],
    ])
  })
  it('explains an unavailable batch row choice without silently changing the requested projection', async () => {
    const member = { extractionId: 'one', sourceDocumentId: 'one', sourceDocumentName: 'one.pdf', sourceRevisionId: 'one', status: 'PAUSED' };
    const snapshots = [{ fixed, member, values: [value(0, title, 'A title')] }];
    await expect(durableBatchExportBlob({ batchExtractionId: 'batch' }, [member], snapshots, 'csv', { ...root, rowsRepresent: 'finds' })).rejects.toThrow('Choose “Each record”, or another list.');
  })
  it('keeps Evidence labels aligned with the Results columns for mixed producing types', async () => {
    const asText: SchemaNode = { ...year, type: 'string' };
    const mixed = [value(1, asText, 'c. 1902'), value(0, year, 1901)];
    const book = await workbook(await durableExportBlob(fixed, mixed, 'xlsx', root));
    expect(cells(book.getWorksheet('Results')!)[0]).toEqual(['year', 'year (string)']);
    expect(cells(book.getWorksheet('Evidence')!).slice(1).map(row => row[1])).toEqual(['year (string)', 'year']);
  })

  it('keeps repeated columns together across batch members with different collection lengths', async () => {
    const members = ['one', 'two'].map(id => ({ extractionId: id, sourceDocumentId: id, sourceDocumentName: `${id}.pdf`, sourceRevisionId: id, status: 'PAUSED' }));
    const snapshots = members.map((member, index) => ({ fixed, member, values: [value(0, title, member.sourceDocumentName), value(0, finds, Array.from({ length: index + 1 }, (_, n) => ({ name: `Find ${n}`, count: n }))), value(0, catalogue, 'Catalogue')] }));
    const book = await workbook(await durableBatchExportBlob({ batchExtractionId: 'batch' }, members, snapshots, 'xlsx', root));
    expect(cells(book.getWorksheet('Results')!)[0]).toEqual(['Source Document', 'Source Document ID', 'Batch Extraction ID', 'title', 'finds.0.name', 'finds.0.count', 'finds.1.name', 'finds.1.count', 'catalogue']);
  })
  it('writes schema-ordered columns when values were saved in a different order', async () => {
    const shuffled = [values[3]!, values[2]!, values[0]!];
    const csv = await durableExportBlob(fixed, shuffled, 'csv', root, 'Beretning.pdf');
    expect(await csv.text()).toBe('title,year,gilded\r\nCorrected 8,0,false');
  })
  it('writes the ordinary research table: schema fields as columns, one record per row, decisions applied', async () => {
    const book = await workbook(await durableExportBlob(fixed, values, 'xlsx', root, 'Beretning.pdf'))
    expect(book.worksheets.map((sheet) => sheet.name)).toEqual(['Results', 'Extraction', 'Evidence'])
    expect(cells(book.getWorksheet('Results')!)).toEqual([
      ['title', 'site', 'year', 'gilded', 'names', 'finds.0.name', 'finds.0.count', 'finds.1.name', 'finds.1.count', 'catalogue'],
      ['Corrected 8', "'=1+1", 0, false, 'Ada, Bob', 'Nadel', 2, 'Ring', 1, 'Fundkatalog Süd'],
      // A rejected value, an empty list and a missing composite are all empty cells.
      ['第3号', 'Jade', null, true, null, null, null, null, null, 'Fundkatalog Süd'],
    ])
    const extraction = cells(book.getWorksheet('Extraction')!)
    expect(extraction[0]).toEqual(['Item', 'Value'])
    expect(extraction).toContainEqual(['Source Document', 'Beretning.pdf'])
    expect(extraction).toContainEqual(['Results version', 1])
    expect(extraction).toContainEqual(['Decisions version', 2])
    expect(extraction).toContainEqual(['Producing Schema Revision IDs', 'historical'])
    expect(extraction).toContainEqual(['Records', 2])
    const evidence = cells(book.getWorksheet('Evidence')!)
    expect(evidence[0]).toEqual(['Record', 'Field', 'Extracted value', 'Decision', 'Reviewed value',
      'Evidence', 'Evidence anchors', 'Schema revision', 'Note',
      'Extracted evidence anchors', 'Correction evidence occurrences'])
    expect(evidence[1]).toEqual([1, 'title', 'Grave 8', 'Edited', 'Corrected 8',
      'No correction Evidence linked', null, 'historical', null, null, null])
    expect(evidence[9]).toEqual([2, 'year', 1902, 'Rejected', null,
      'No Evidence linked', null, 'historical', null, null, null])
    expect(evidence[13]).toEqual(['Document', 'catalogue', 'Fundkatalog Süd', 'To check', null,
      'No Evidence linked', null, 'historical', null, null, null])
  })

  it('keeps correction Evidence in the single and batch workbooks', async () => {
    const evidence = [{ anchorId: 'a_p1_s1', occurrenceIds: ['o_p1_s1'] }]
    const edited = value(0, title, 'Scope', {
      links: [{ evidenceAnchorId: 'a_p1_s0', resultPath: ['records', 0, 'title'] }],
      correction: { decision: { action: 'EDITED', value: 'Synthetic document.', evidence } },
    })
    const member = { extractionId: 'extraction', sourceDocumentId: 'one',
      sourceDocumentName: 'synthetic.pdf', sourceRevisionId: 'source' }
    const snapshots = [{ fixed, member, values: [edited] }]
    const batch = await durableBatchExportBlob({ batchExtractionId: 'batch' },
      [member], snapshots, 'xlsx', root)
    const blobs = [await durableExportBlob(fixed, [edited], 'xlsx', root), batch]
    for (const blob of blobs) {
      const sheet = (await workbook(blob)).getWorksheet('Evidence')!
      const [columns, row] = cells(sheet)
      const exported = Object.fromEntries(columns.map((column, index) => [String(column), row[index]]))
      expect(exported).toMatchObject({ 'Reviewed value': 'Synthetic document.',
        Evidence: 'Correction Evidence linked',
        'Evidence anchors': 'a_p1_s1', 'Extracted evidence anchors': 'a_p1_s0',
        'Correction evidence occurrences': JSON.stringify(evidence) })
    }
  })

  it('writes a plain CSV file of the same table, with the repeated objects as the chosen rows', async () => {
    const csv = await durableExportBlob(fixed, values, 'csv', { rowsRepresent: 'finds', otherRepeatedFields: 'omit' }, 'Beretning.pdf')
    expect(csv.type).toBe('text/csv;charset=utf-8')
    expect(await csv.text()).toBe([
      'title,site,year,gilded,names,finds.name,finds.count,catalogue',
      "Corrected 8,'=1+1,0,false,\"Ada, Bob\",Nadel,2,Fundkatalog Süd",
      "Corrected 8,'=1+1,0,false,\"Ada, Bob\",Ring,1,Fundkatalog Süd",
    ].join('\r\n'))
    expect(durableExportTables(fixed, values, root, 'Beretning.pdf').results.rows[0]!.gilded).toBe(false)
  })

  it('exports from the open page without any request, and reads only value pages when the page is partial', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url)
      const next = urls.length === 1 ? { snapshotVersion: 1, feedbackVersion: 2, offset: 500, limit: 500 } : null
      return Response.json({ ...fixed.page, values: urls.length === 1 ? values.slice(0, 6) : values.slice(6), next })
    }))
    expect(await fixedDurableValues(fixed)).toBe(values)
    expect(urls).toEqual([])
    const partial = { ...fixed, page: { ...fixed.page, values: values.slice(0, 1) } } as Fixed
    expect(await fixedDurableValues(partial)).toEqual(values)
    expect(urls).toHaveLength(2)
    expect(urls.every((url) => url.includes('/values?') && url.includes('snapshotVersion=1') && url.includes('feedbackVersion=2'))).toBe(true)
    expect(urls.some((url) => url.includes('/history'))).toBe(false)
  })

  it('exports a long run (hundreds of saved versions, a thousand values) from its shown results alone', async () => {
    const fetch = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    vi.stubGlobal('fetch', fetch)
    const fields = [title, site, year, gilded, names]
    const many = Array.from({ length: 205 }, (_, record) => fields.map((node) => value(record, node, node.type === 'integer' ? record : node.type === 'boolean' ? record % 2 === 0 : node.type === 'array' ? [`n${record}`] : `${node.name} ${record}`))).flat()
    const long = { state: { ...fixed.state, snapshotVersion: 411, feedbackVersion: 1, status: 'COMPLETED' },
      page: { ...fixed.page, snapshotVersion: 411, feedbackVersion: 1, status: 'COMPLETED', values: many, total: many.length } } as unknown as Fixed
    const downloads = stubDownloads()
    await downloadDurableExport(long, 'xlsx', root, 'Beretning_Elmbrooke_8_13.pdf')
    expect(fetch).not.toHaveBeenCalled()
    expect(downloads.map((download) => download.filename)).toEqual(['Beretning_Elmbrooke_8_13-extraction-result-s411.xlsx'])
    const results = (await workbook(downloads[0]!.blob)).getWorksheet('Results')!
    expect(results.rowCount).toBe(206)
    expect(cells(results)[0]).toEqual(['title', 'site', 'year', 'gilded', 'names'])
    expect(cells(results)[205]).toEqual(['title 204', 'site 204', 204, true, 'n204'])
  })

  it('names the CSV after the source and the results version', async () => {
    const downloads = stubDownloads()
    await downloadDurableExport(fixed, 'csv', root, 'C:\\uploads\\Beretning.pdf')
    expect(downloads[0]!.filename).toBe('Beretning-extraction-result-s1.csv')
    expect(downloads[0]!.blob.type).toBe('text/csv;charset=utf-8')
  })

  it('exports a batch as one table with each row named by its Source Document, members at their own versions', async () => {
    const members = [
      { extractionId: 'extraction', sourceDocumentId: 'one', sourceDocumentName: 'first.pdf', sourceRevisionId: 'source', status: 'PAUSED' },
      { extractionId: 'second', sourceDocumentId: 'two', sourceDocumentName: 'second.pdf', sourceRevisionId: 'second-source', status: 'FAILED' },
      { extractionId: 'pending', sourceDocumentId: 'three', sourceDocumentName: 'third.pdf', sourceRevisionId: 'pending-source', status: 'QUEUED' },
    ]
    const yearAsText: SchemaNode = { id: 'year', name: 'year', type: 'string' }
    const second = { ...fixed, state: { ...fixed.state, extractionId: 'second', sourceRevisionId: 'second-source' },
      page: { ...fixed.page, snapshotVersion: 4, feedbackVersion: 9, status: 'FAILED', finalization: { id: 'f' } } } as Fixed
    const secondValues = [value(0, title, 'Second'), { ...value(0, yearAsText, 'c. 1902'), schemaRevisionId: 'later' }]
    const snapshots = [{ fixed, values: fixed.page.values, member: members[0]! }, { fixed: second, values: secondValues, member: members[1]! }]
    const book = await workbook(await durableBatchExportBlob({ batchExtractionId: 'batch' }, members, snapshots, 'xlsx', root))
    expect(book.worksheets.map((sheet) => sheet.name)).toEqual(['Results', 'Members', 'Evidence'])
    const results = cells(book.getWorksheet('Results')!)
    expect(results[0]).toEqual(['Source Document', 'Source Document ID', 'Batch Extraction ID', 'title', 'site', 'year', 'gilded', 'names', 'finds.0.name', 'finds.0.count', 'finds.1.name', 'finds.1.count', 'catalogue', 'year (string)'])
    expect(results.slice(1).map((row) => [row[0], row[1], row[3], row[5], row[13]])).toEqual([
      ['first.pdf', 'one', 'Corrected 8', 0, null], ['first.pdf', 'one', '第3号', null, null], ['second.pdf', 'two', 'Second', null, 'c. 1902'],
    ])
    expect(cells(book.getWorksheet('Members')!)).toEqual([
      ['Source Document', 'Source Document ID', 'Extraction ID', 'State', 'Results version', 'Decisions version', 'Review saved', 'Values', 'Source Representation Revision ID'],
      ['first.pdf', 'one', 'extraction', 'Paused', 1, 2, 'Not saved', 13, 'source'],
      ['second.pdf', 'two', 'second', 'Failed', 4, 9, 'Yes', 2, 'second-source'],
      ['third.pdf', 'three', 'pending', 'Queued', null, null, null, null, 'pending-source'],
    ])
    expect(cells(book.getWorksheet('Evidence')!)[0]![0]).toBe('Source Document')
    const csv = await durableBatchExportBlob({ batchExtractionId: 'batch' }, members, snapshots, 'csv', root)
    expect(csv.type).toBe('text/csv;charset=utf-8')
    expect((await csv.text()).split('\r\n')[0]).toBe('Source Document,Source Document ID,Batch Extraction ID,title,site,year,gilded,names,finds.0.name,finds.0.count,finds.1.name,finds.1.count,catalogue,year (string)')
  })

  it('names each row\'s own Batch Extraction when an export spans several (the chat\'s)', async () => {
    const member = { extractionId: 'extraction', sourceDocumentId: 'one', sourceDocumentName: 'first.pdf', sourceRevisionId: 'source', status: 'COMPLETED' }
    const spanning = [{ ...member, batchExtractionId: 'pilot' }, { ...member, extractionId: 'later', sourceDocumentId: 'two', sourceDocumentName: 'second.pdf', batchExtractionId: 'batch' }]
    const csv = await durableBatchExportBlob({ batchExtractionId: '' }, spanning,
      spanning.map((each) => ({ fixed, values: [value(0, title, each.sourceDocumentName)], member: each })), 'csv', root)
    expect((await csv.text()).split('\r\n').slice(1, 3).map((row) => row.split(',').slice(0, 3))).toEqual([
      ['first.pdf', 'one', 'pilot'], ['second.pdf', 'two', 'batch']])
  })
})

it('CSV and XLSX keep disagreements explicit, including typed choices and batch alternatives',async()=> {
  const selectionId='11111111-1111-4111-8111-111111111111'
  const disputed=value(0,year,null,{selectionId,disagreement:[{path:[],alternatives:[1827,1828].map(reading=>({value:reading,segments:['p3_s0']}))}]})
  const csv=await durableExportBlob(fixed,[disputed],'csv',root)
  expect(await csv.text()).toContain('year,year (review),year (alternatives)\r\n,Readings differ,')
  const book=await workbook(await durableExportBlob(fixed,[disputed],'xlsx',root))
  expect(book.worksheets.map(sheet=>sheet.name)).toEqual(['Results','Extraction','Evidence','Disagreements'])
  expect(cells(book.getWorksheet('Disagreements')!)).toEqual([
    ['Record','Field','Part','Value','Read in','Evidence','Review'],
    [1,'year',null,1827,'p. 3','Not checked','Readings differ'],[1,'year',null,1828,'p. 3','Not checked','Readings differ'],
  ])
  const chosen={...disputed,correction:{revision:1,decision:{action:'APPROVED' as const,value:1827,choices:[{path:[],value:1827}],evidence:[],included:true}}}
  const chosenBook=await workbook(await durableExportBlob(fixed,[chosen],'xlsx',root))
  expect(cells(chosenBook.getWorksheet('Results')!)[1].slice(0,2)).toEqual([1827,'Chosen'])
  expect(cells(chosenBook.getWorksheet('Evidence')!)[1][4]).toBe(1827)
  const member={extractionId:'one',sourceDocumentId:'one',sourceDocumentName:'one.pdf',sourceRevisionId:'one',status:'COMPLETED'}
  const batch=await workbook(await durableBatchExportBlob({batchExtractionId:'batch'},[member],[{fixed,member,values:[disputed]}],'xlsx',root))
  expect(cells(batch.getWorksheet('Disagreements')!)[0][0]).toBe('Source Document')
  expect(cells(batch.getWorksheet('Disagreements')!)[1]).toEqual(['one.pdf',1,'year',null,1827,'p. 3','Not checked','Readings differ'])
})

it('includes individually approved table cells in single and batch workbook Evidence sheets', async () => {
  const items: SchemaNode = {
    id: 'items', name: 'items', type: 'array', children: [
      { id: 'obs', name: 'observations', type: 'array', children: [
        { id: 'sample_id', name: 'sample_id', type: 'string' },
        { id: 'count', name: 'count', type: 'integer' },
      ] },
    ],
  };
  const cellPath = ['records', 0, 'items', 1, 'observations', 0, 'count'];
  const itemsValue = value(0, items, [
    { observations: [{ sample_id: 'S1', count: 10 }] },
    { observations: [{ sample_id: 'S1', count: 42 }, { sample_id: 'S2', count: 9 }] },
  ], {
    grounding: 'grounded',
    links: [{ evidenceAnchorId: 'a_p2_s9_r1_c1', resultPath: cellPath }],
    approvedCells: [cellPath],
    correction: { revision: 2, decision: { action: 'APPROVED' } },
  });
  const member = { extractionId: 'extraction', sourceDocumentId: 'one', sourceDocumentName: 'article-long.pdf', sourceRevisionId: 'source' };
  const singleBook = await workbook(await durableExportBlob(fixed, [itemsValue], 'xlsx', root, 'article-long.pdf'));
  const batchBook = await workbook(await durableBatchExportBlob({ batchExtractionId: 'batch' }, [member], [{ fixed, member, values: [itemsValue] }], 'xlsx', root));
  for (const [book, expectedPrefix] of [[singleBook, []], [batchBook, ['article-long.pdf']]] as const) {
    const rows = cells(book.getWorksheet('Evidence')!);
    expect(rows.slice(1)).toHaveLength(2);
    expect(rows[2]!.slice(0, expectedPrefix.length + 9)).toEqual([
      ...expectedPrefix, 1, 'items.1.observations.0.count', 42, 'Approved', null, 'Evidence linked', 'a_p2_s9_r1_c1', 'historical', 'Individual cell approval.',
    ]);
  }
});

it('exports a batch member at version zero alongside an empty saved page and a partial result', async () => {
  const members = ['pending', 'empty', 'partial'].map(id => ({
    extractionId: id, sourceDocumentId: id, sourceDocumentName: id + '.pdf', sourceRevisionId: id,
  }))
  const batch = { batchExtractionId: 'mixed', name: 'Mixed' }
  const version = (id: string) => id === 'pending' ? 0 : 1
  const files: Blob[] = []
  for (const format of ['json', 'xlsx', 'csv'] as const) {
    await downloadDurableBatch(batch, members, format, root, undefined, {
      readHead: async id => ({
        ...fixed.state, extractionId: id, sourceRevisionId: id, snapshotVersion: version(id),
      }),
      readValues: async (id, query) => {
        expect(query.snapshotVersion).toBe(version(id))
        const values = id === 'partial' ? [value(0, title, 'Saved title')] : []
        return { ...fixed.page, extractionId: id, snapshotVersion: version(id), values, total: values.length }
      },
      download: async blob => { files.push(blob) },
    })
  }
  expect(JSON.parse(await files[0]!.text()).documents).toMatchObject([
    { extractionId: 'pending', resultsVersion: 0, records: [] },
    { extractionId: 'empty', resultsVersion: 1, records: [] },
    { extractionId: 'partial', resultsVersion: 1, records: [{ title: 'Saved title' }] },
  ])
  const book = await workbook(files[1]!)
  expect(cells(book.getWorksheet('Members')!).slice(1).map(row => [row[2], row[4], row[7]])).toEqual([
    ['pending', 0, 0], ['empty', 1, 0], ['partial', 1, 1],
  ])
  expect(cells(book.getWorksheet('Results')!).slice(1).map(row => row[0])).toEqual(['partial.pdf'])
  expect((await files[2]!.text()).split('\r\n').slice(1).map(row => row.split(',')[0])).toEqual(['partial.pdf'])
})

it('a batch export stops when a member\'s values cannot be read', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: string) => String(input).includes('/values')
    ? new Response('<html>Bad gateway</html>', { status: 502 })
    : Response.json({ extractionId: 'member', projectId: 'project', status: 'COMPLETED', controlVersion: 1, snapshotVersion: 1, feedbackVersion: 0, pendingResume: false })))
  const member = { extractionId: 'member', sourceDocumentId: 'document', sourceDocumentName: 'Report', sourceRevisionId: 'revision', status: 'COMPLETED' } satisfies BatchExportMember
  await expect(downloadDurableBatch({ batchExtractionId: 'batch', name: 'Batch' }, [member], 'csv')).rejects.toThrow('Request failed (HTTP 502).')
})

it('exports a reviewed member at its finalized results and decisions, not at those saved since', async () => {
  const downloads = stubDownloads(), asked: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    asked.push(String(input))
    const versions = Object.fromEntries([...new URLSearchParams(String(input).split('?')[1] ?? '')].filter(([key]) => key.endsWith('Version')).map(([key, at]) => [key, Number(at)]))
    return String(input).includes('/values')
      ? Response.json({ ...fixed.page, ...versions, status: 'COMPLETED', finalization: { id: 'f' }, values: [value(0, title, 'Reviewed')], total: 1 })
      // Resumed since its review: results 2 and decisions 5 are not reviewed.
      : Response.json({ ...fixed.state, extractionId: 'member', status: 'COMPLETED', controlVersion: 1, snapshotVersion: 2, feedbackVersion: 5 })
  }))
  const member = { extractionId: 'member', sourceDocumentId: 'document', sourceDocumentName: 'Report', sourceRevisionId: 'revision',
    review: { snapshotVersion: 1, feedbackVersion: 3 } } satisfies BatchExportMember
  expect(await downloadDurableBatch({ batchExtractionId: '', name: 'Results' }, [member], 'csv')).toBe(true)
  expect(asked.filter((url) => url.includes('/values'))).toEqual([expect.stringMatching(/snapshotVersion=1&feedbackVersion=3$/)])
  expect(await downloads[0]!.blob.text()).toContain('Reviewed')
})

it('JSON export keeps unresolved disagreements distinguishable from absent values in single and batch exports', async () => {
  const selectionId = '11111111-1111-4111-8111-111111111111'
  const absentTitle = value(0, title, null, { selectionId, processing: 'absent' })
  const disputedYear = value(0, year, null, {
    selectionId,
    disagreement: [{
      path: [],
      alternatives: [
        { value: 1827, segments: ['p3_s0'] },
        { value: 1828, segments: ['p4_s0', 'p9_s1'] },
      ],
    }],
  })
  const single = JSON.parse(await (await durableExportBlob(fixed, [absentTitle, disputedYear], 'json', root, 'Beretning.pdf')).text())
  expect(single.records).toEqual([{ title: null, year: null }])
  expect(single.disagreements).toEqual([{
    record: 0,
    field: 'year',
    part: '',
    path: [],
    review: 'Readings differ',
    alternatives: [
      { value: 1827, readIn: 'p. 3' },
      { value: 1828, readIn: 'pp. 4, 9' },
    ],
  }])

  const members = [
    { extractionId: 'one', sourceDocumentId: 'doc-1', sourceDocumentName: 'one.pdf', sourceRevisionId: 'rev-1', status: 'COMPLETED' },
    { extractionId: 'two', sourceDocumentId: 'doc-2', sourceDocumentName: 'two.pdf', sourceRevisionId: 'rev-2', status: 'COMPLETED' },
  ]
  const batch = JSON.parse(await (await durableBatchExportBlob(
    { batchExtractionId: 'batch' },
    members,
    [
      { fixed, member: members[0]!, values: [absentTitle, disputedYear] },
      { fixed, member: members[1]!, values: [value(0, title, 'Agreed')] },
    ],
    'json',
    root,
  )).text())
  expect(batch.documents[0].disagreements).toEqual(single.disagreements)
  expect('disagreements' in batch.documents[1]).toBe(false)
})

it('keeps Document A reviewed across single and batch exports after Document B is edited, and invalidates A when A changes', async () => {
  const reviewedPage = {
    ...fixed.page,
    snapshotVersion: 1,
    feedbackVersion: 3,
    status: 'COMPLETED',
    finalization: null,
    review: { id: 'fin-a', snapshotVersion: 1, feedbackVersion: 2, createdAt: '2026-11-25T09:00:00.000Z', changed: false },
  }
  const fixedUnchanged = { ...fixed, page: reviewedPage } as unknown as Fixed
  const docValues = [value(0, title, 'Reviewed title')]
  const members: BatchExportMember[] = [
    { extractionId: 'extraction', sourceDocumentId: 'doc-a', sourceDocumentName: 'A.pdf', sourceRevisionId: 'source', status: 'COMPLETED' },
  ]

  const jsonUnchanged = JSON.parse(await (await durableExportBlob(fixedUnchanged, docValues, 'json', root, 'A.pdf')).text())
  expect(jsonUnchanged).toMatchObject({ resultsVersion: 1, decisionsVersion: 3, reviewed: true })
  const xlsxUnchanged = await workbook(await durableExportBlob(fixedUnchanged, docValues, 'xlsx', root, 'A.pdf'))
  expect(cells(xlsxUnchanged.getWorksheet('Extraction')!)).toContainEqual(['Review saved', 'Yes'])
  const batchJsonUnchanged = JSON.parse(await (await durableBatchExportBlob(
    { batchExtractionId: 'batch' }, members, [{ fixed: fixedUnchanged, values: docValues, member: members[0]! }], 'json', root,
  )).text())
  expect(batchJsonUnchanged.documents[0].reviewed).toBe(true)
  const batchXlsxUnchanged = await workbook(await durableBatchExportBlob(
    { batchExtractionId: 'batch' }, members, [{ fixed: fixedUnchanged, values: docValues, member: members[0]! }], 'xlsx', root,
  ))
  expect(cells(batchXlsxUnchanged.getWorksheet('Members')!)[1]).toContain('Yes')

  const changedPage = {
    ...reviewedPage,
    feedbackVersion: 4,
    review: { ...reviewedPage.review, changed: true },
  }
  const fixedChanged = { ...fixed, page: changedPage } as unknown as Fixed
  const jsonChanged = JSON.parse(await (await durableExportBlob(fixedChanged, docValues, 'json', root, 'A.pdf')).text())
  expect(jsonChanged).toMatchObject({ resultsVersion: 1, decisionsVersion: 4, reviewed: false })
  const xlsxChanged = await workbook(await durableExportBlob(fixedChanged, docValues, 'xlsx', root, 'A.pdf'))
  expect(cells(xlsxChanged.getWorksheet('Extraction')!)).toContainEqual(['Review saved', 'Not saved'])
  const batchJsonChanged = JSON.parse(await (await durableBatchExportBlob(
    { batchExtractionId: 'batch' }, members, [{ fixed: fixedChanged, values: docValues, member: members[0]! }], 'json', root,
  )).text())
  expect(batchJsonChanged.documents[0].reviewed).toBe(false)
  const batchXlsxChanged = await workbook(await durableBatchExportBlob(
    { batchExtractionId: 'batch' }, members, [{ fixed: fixedChanged, values: docValues, member: members[0]! }], 'xlsx', root,
  ))
  expect(cells(batchXlsxChanged.getWorksheet('Members')!)[1]).toContain('Not saved')
})
