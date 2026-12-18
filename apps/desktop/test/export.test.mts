import { reading } from './reading.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { strFromU8, unzipSync } from 'fflate'
import { EXCEL_CELL_LIMIT, EXCEL_TRUNCATION_SUFFIX, ROOT_ROWS, type ExportChoices } from 'extraction-result-export'
import { Queue } from '../src/queue.ts'
import { Reviews } from '../src/reviews.ts'
import { render } from '../src/export.ts'

function sample(kind = 'catalog', change?: (s: any) => void) {
  const { inputs, snapshot, answers } = reading(kind)
  const q = new Queue(new DatabaseSync(':memory:'))
  const reviews = new Reviews(q)
  inputs.projectId = randomUUID()
  inputs.sourceName = 'Q:\\private-only\\' + inputs.sourceName
  inputs.secret = 'private-only'
  inputs.target.apiKey = 'private-only'
  change?.(snapshot)
  const { id } = q.admit('req', inputs)
  q.publish(q.claim()!, 1, { snapshot, answers }, true)
  const job = q.get(id)
  const view = reviews.read(id)
  const csv = async (p = view, choices?: ExportChoices) => strFromU8(await render(job, p, 'csv', choices))
  const json = async (p = view) => JSON.parse(strFromU8(await render(job, p, 'json')))
  const xml = async (p = view, choices?: ExportChoices) =>
    Object.fromEntries(Object.entries(unzipSync(await render(job, p, 'xlsx', choices))).map(([k, v]) => [k, strFromU8(v)]))
  return { view, id, reviews, csv, json, xml, q }
}

test('T2 version pinned to edit, reject and original (unified Web-parity payload)', async () => {
  const { view, id, reviews, csv, json, xml, q } = sample()
  const edited = reviews.decide(id, 1, 0, view.values.at(-1)!.id, { action: 'EDITED', value: 1892 })
  const rejected = reviews.decide(id, 1, 1, view.values[1]!.id, { action: 'REJECTED' })
  q.db.close()
  assert.equal(await csv(), 'id,year\r\nA01,1870\r\nA02,1891')
  assert.equal(await csv(edited), 'id,year\r\nA01,1870\r\nA02,1892')
  assert.equal(await csv(rejected), 'id,year\r\nA01,\r\nA02,1892')
  const doc = await json(edited)
  assert.equal(doc.extractionId, id)
  assert.equal(doc.resultsVersion, 1)
  assert.equal(doc.decisionsVersion, 1)
  assert.equal(doc.reviewed, false)
  assert.equal(typeof doc.exportedAt, 'string')
  assert.equal(doc.records[1].year, 1892)
  assert.equal((await json(rejected)).records[0].year, null)
  const book = await xml(edited)
  assert.match(book['xl/workbook.xml'], /Results.+Extraction.+Evidence/s)
  assert.match(book['xl/worksheets/sheet1.xml'], /<v>1892<\/v>/)
  assert.match(book['xl/worksheets/sheet3.xml'], /<v>1891<\/v>/)
  assert.doesNotMatch(JSON.stringify([doc, book]), /private-only/)
})

test('Article uses unified Web-parity JSON structure without Desktop-only records[0] flattening', async () => {
  const doc = await sample('article').json()
  assert.equal(doc.document, undefined)
  assert.deepEqual(doc.records, [{ title: 'Atlante' }])
  assert.equal('decisions' in doc, false)
  assert.equal('model' in doc, false)
})

for (const mode of ['article', 'catalog'])
  test(mode + ' alternatives appear in CSV/JSON/XLSX and resolve cleanly', async () => {
    const { id, reviews, view, csv, json, xml } = sample(mode, (s) => {
      const value = s.values[0]
      value.modelValue = null
      value.disagreement = [
        {
          path: [],
          alternatives: [
            { value: 'Atlas', segments: ['p1_s1'] },
            { value: 'Atlante', segments: ['p1_s0'] },
          ],
        },
      ]
    })
    // Web-parity CSV uses `(review)` & `(alternatives)` columns (no ad-hoc Desktop Warning column).
    const unresolvedCsv = await csv()
    assert.doesNotMatch(unresolvedCsv, /Warning/)
    assert.match(unresolvedCsv, /Readings differ/)
    assert.match(JSON.stringify(await json()), /Atlas.+Atlante|Atlante.+Atlas/)
    const unresolvedBook = await xml()
    assert.match(unresolvedBook['xl/workbook.xml'], /Disagreements/)
    assert.match(Object.values(unresolvedBook).join(''), /Readings differ/)
    const chosen = reviews.decide(id, 1, 0, view.values[0]!.id, {
      action: 'APPROVED',
      choices: [{ path: [], value: 'Atlas' }],
    })
    const resolvedBook = await xml(chosen)
    assert.match(resolvedBook['xl/workbook.xml'], /Disagreements/)
    assert.match(Object.values(resolvedBook).join(''), /Chosen/)
    const data = await json(chosen)
    assert.equal(data.disagreements?.[0]?.review, 'Chosen')
    assert.equal(data.records?.[0]?.[mode === 'article' ? 'title' : 'id'], 'Atlas')
    const resolvedCsv = await csv(chosen)
    assert.match(resolvedCsv, /Atlas/)
    assert.match(resolvedCsv, /Chosen/)
    assert.doesNotMatch(resolvedCsv, /Readings differ/)
  })

for (const expr of ['=1+1', '+1', '-1', '@A', '\t=4', '  =3', '\ufeff@a', '＝1+1'])
  test('safe ' + expr, async () => {
    const { csv, xml, json } = sample('article', (s) => (s.values[0].modelValue = expr))
    assert.equal(await csv(), "title\r\n'" + expr)
    assert.doesNotMatch((await xml())['xl/worksheets/sheet1.xml'], /<f>/)
    const doc = await json()
    assert.equal(doc.records[0].title, expr)
  })

test('long text preserves full CSV and truncates XLSX cleanly at 32,000 chars', async () => {
  const { xml, csv } = sample('article', (s) => (s.values[0].modelValue = 'A'.repeat(32768)))
  assert.equal((await csv()).length, 32775)
  const book = await xml()
  const allXml = Object.values(book).join('')
  assert.ok(allXml.includes('A'.repeat(EXCEL_CELL_LIMIT) + EXCEL_TRUNCATION_SUFFIX))
  assert.equal(allXml.includes('A'.repeat(EXCEL_CELL_LIMIT + 1)), false)
})

test('zero records', async () => {
  const { csv, json } = sample('catalog', (s) => {
    s.records = []
    s.values = []
  })
  assert.deepEqual((await json()).records, [])
  assert.equal(await csv(), '')
})

test('edited values apply to exported records and honor ExportChoices', async () => {
  const { id, view, reviews, json, csv } = sample('catalog', (s) => {
    s.values = s.values.slice(2)
  })
  const page = reviews.decide(id, 1, 0, view.values.at(-1)!.id, { action: 'EDITED', value: 1892 })
  const data = await json(page)
  assert.deepEqual(data.records, [{ id: 'A02', year: 1892 }])
  assert.equal(data.decisionsVersion, 1)
  assert.equal(
    await csv(page, { rowsRepresent: ROOT_ROWS, otherRepeatedFields: 'omit' }),
    'id,year\r\nA02,1892',
  )
})
