import { reading } from './reading.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { strFromU8, unzipSync } from 'fflate'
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
  const csv = async (p = view) => strFromU8(await render(job, p, 'csv'))
  const json = async (p = view) => JSON.parse(strFromU8(await render(job, p, 'json')))
  const xml = async (p = view) =>
    Object.fromEntries(Object.entries(unzipSync(await render(job, p, 'xlsx'))).map(([k, v]) => [k, strFromU8(v)]))
  return { view, id, reviews, csv, json, xml, q }
}

test('T2 version pinned to edit, reject and original', async () => {
  const { view, id, reviews, csv, json, xml, q } = sample()
  const edited = reviews.decide(id, 1, 0, view.values.at(-1)!.id, { action: 'EDITED', value: 1892 })
  const rejected = reviews.decide(id, 1, 1, view.values[1]!.id, { action: 'REJECTED' })
  q.db.close()
  assert.equal(await csv(), 'id,year\r\nA01,1870\r\nA02,1891')
  assert.equal(await csv(edited), 'id,year\r\nA01,1870\r\nA02,1892')
  assert.equal(await csv(rejected), 'id,year\r\nA01,\r\nA02,1892')
  const doc = await json(edited)
  assert.equal(doc.version, 1)
  assert.equal(doc.revision, 1)
  assert.equal(doc.records[1].year, 1892)
  assert.equal((await json(rejected)).records[0].year, null)
  const book = await xml(edited)
  assert.match(book['xl/workbook.xml'], /Results.+Extraction.+Evidence/s)
  assert.match(book['xl/worksheets/sheet1.xml'], /<v>1892<\/v>/)
  assert.match(book['xl/worksheets/sheet3.xml'], /<v>1891<\/v>/)
  assert.doesNotMatch(JSON.stringify([doc, book]), /private-only/)
})
test('Article', async () => {
  const doc = await sample('article').json()
  assert.equal(doc.document?.title ?? doc.records[0].title, 'Atlante')
})
for (const mode of ['article', 'catalog'])
  test(mode + ' alternatives', async () => {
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
    assert.match(await csv(), /Unresolved|irrisol|conflict/i)
    assert.match(JSON.stringify(await json()), /Atlas.+Atlante|Atlante.+Atlas/)
    assert.match(Object.values(await xml()).join(''), /Unresolved|irrisol|conflict/i)
    const chosen = reviews.decide(id, 1, 0, view.values[0]!.id, {
      action: 'APPROVED',
      choices: [{ path: [], value: 'Atlas' }],
    })
    assert.doesNotMatch(await csv(chosen), /Unresolved|irrisol|conflict/i)
    const data = await json(chosen)
    assert.equal(data.document?.title ?? data.records?.[0]?.[mode === 'article' ? 'title' : 'id'], 'Atlas')
  })
for (const expr of ['=1+1', '+1', '-1', '@A', '\t=4', '  =3', '\ufeff@a', '＝1+1'])
  test('safe ' + expr, async () => {
    const { csv, xml, json } = sample('article', (s) => (s.values[0].modelValue = expr))
    assert.equal(await csv(), "title\r\n'" + expr)
    assert.doesNotMatch((await xml())['xl/worksheets/sheet1.xml'], /<f>/)
    const doc = await json()
    assert.equal(doc.document?.title ?? doc.records[0].title, expr)
  })
test('long text', async () => {
  const { xml, csv } = sample('article', (s) => (s.values[0].modelValue = 'A'.repeat(32768)))
  assert.equal((await csv()).length, 32775)
  await assert.rejects(xml())
})
test('zero records', async () => {
  const { csv, json } = sample('catalog', (s) => {
    s.records = []
    s.values = []
  })
  assert.deepEqual((await json()).records, [])
  assert.equal(await csv(), 'id,year')
})
test('no changed decisions lost in output', async () => {
  const { id, view, reviews, json } = sample('catalog', (s) => {
    s.values = s.values.slice(2)
  })
  const page = reviews.decide(id, 1, 0, view.values.at(-1)!.id, { action: 'EDITED', value: 1892 })
  const data = await json(page)
  assert.deepEqual(data.records, [{ id: 'A02', year: 1892 }])
  assert.match(JSON.stringify(data), /EDITED|Edited|edited/)
})
