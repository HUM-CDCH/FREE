import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Queue } from '../src/queue.ts'
import { reviewedValue } from 'extraction/value-disagreement'
import { Reviews } from '../src/reviews.ts'
const inputs = {
  projectId: 'p',
  sourceRevisionId: 'src',
  schemaRevisionId: '65a9eda5-98ff-415a-99d0-43d1d67b729b',
  selectionId: 'f9fcdc42-014d-4fc4-8f4b-9321f6de5577',
  strategy: 'CATALOG',
  generation: 'gen',
  model: 'm',
}
const year = { id: 'year', name: 'year', type: 'integer' }
const path = ['records', 0, 'year']
const val = {
  id: 'v',
  recordId: 'r',
  fieldId: 'year',
  selectionId: inputs.selectionId,
  schemaRevisionId: inputs.schemaRevisionId,
  node: year,
  path,
  modelValue: 1891,
  processing: 'saved',
  grounding: 'ungrounded',
  lineage: [],
  evidence: [],
}
const table = {
  ...val,
  node: { id: 'data', name: 'data', type: 'array', children: [year] },
  fieldId: 'data',
  modelValue: [{ year: 1870 }, { year: 1891 }],
  path: ['records', 0, 'data'],
}
const first = [...table.path, 0, 'year'],
  second = [...table.path, 1, 'year']
function setup(value: any = val, final = true) {
  const db = new DatabaseSync(':memory:'),
    q = new Queue(db),
    r = new Reviews(q)
  const { id } = q.admit('req', inputs),
    job = q.claim()!
  function publish(value: any, final: boolean) {
    const version = job.version + 1
    q.publish(
      job,
      version,
      {
        snapshot: {
          values: value ? [value] : [],
          records: value ? [{ id: 'r' }] : [],
          coverage: { processingComplete: final },
        },
        answers: {},
      },
      final,
    )
    job.version = version
  }
  publish(value, final)
  return { db, q, r, id, publish }
}
const edit = { action: 'EDITED', value: 1892 },
  approve = { action: 'APPROVED' },
  undo = { action: 'PENDING' }
test('retain original, projection and finalization across revisions', () => {
  const { id, r, q } = setup()
  assert.equal(r.read(id).remaining, 1)
  assert.throws(() => r.finalize(id, 1, 0))
  const result = r.decide(id, 1, 0, 'v', edit)
  assert.equal(result.revision, 1)
  assert.equal(result.remaining, 0)
  assert.equal(result.values[0].modelValue, 1891)
  assert.equal(reviewedValue(result.values[0]), 1892)
  assert.equal(result.finalized, false)
  assert.equal(r.finalize(id, 1, 1).finalized, true)
  assert.equal(r.decide(id, 1, 1, 'v', undo).remaining, 1)
  const restored = new Reviews(q)
  assert.equal(restored.read(id, 1, 1).finalized, true)
  assert.equal(restored.read(id, 1, 2).finalized, false)
  assert.equal(reviewedValue(restored.read(id, 1, 1).values[0]), 1892)
  assert.equal(reviewedValue(restored.read(id, 1, 0).values[0]), 1891)
  assert.equal(reviewedValue(restored.read(id).values[0]), 1891)
  assert.equal(restored.decide(id, 1, 2, 'v', { action: 'REJECTED' }).remaining, 0)
  assert.equal(restored.decide(id, 1, 3, 'v', undo).remaining, 1)
  assert.equal(restored.decide(id, 1, 4, 'v', approve).remaining, 0)
})
test('legacy review cannot show or fill a retired native placeholder', () => {
  const { id, r } = setup({
    ...val, processing: 'absent', modelValue: null, lineage: ['earlier-step', 'native-empty-reconciled'],
  })
  assert.deepEqual(r.read(id).values, [])
  assert.throws(() => r.decide(id, 1, 0, 'v', edit), /Unknown value/)
})

test('CAS and invalid edits roll back', () => {
  const { id, r } = setup()
  for (const decision of [
    { ...edit, value: '1892' },
    { ...edit, value: 2.5 },
    { ...edit, value: null },
    { action: 'EDITED' },
    { ...approve, choices: [{ value: 1891, path: [] }] },
    { action: 'OTHER' },
  ])
    assert.throws(() => r.decide(id, 1, 0, 'v', decision), JSON.stringify(decision))
  assert.throws(() => r.decide(id, 1, 0, 'alien', approve))
  assert.throws(() => r.decide(id, 2, 0, 'v', approve))
  assert.equal(r.read(id).revision, 0)
  r.decide(id, 1, 0, 'v', edit)
  assert.throws(() => r.decide(id, 1, 0, 'v', approve))
  assert.throws(() => r.finalize(id, 1, 0))
  assert.throws(() => r.read(id, 1, 10))
})
test('compatible after moving, incompatible after changed original', () => {
  const { id, r, publish } = setup(val, false)
  r.decide(id, 1, 0, 'v', edit)
  assert.throws(() => r.finalize(id, 1, 1))
  publish({ ...val, path: ['records', 2, 'year'] }, false)
  assert.equal(reviewedValue(r.read(id).values[0]), 1892)
  assert.throws(() => r.decide(id, 1, 1, 'v', approve))
  publish({ ...val, modelValue: 1893 }, true)
  const current = r.read(id)
  assert.equal(current.remaining, 1)
  assert.equal(reviewedValue(current.values[0]), 1893)
  assert.ok(current.values[0].historicalCorrection)
  assert.equal(reviewedValue(r.read(id, 1, 1).values[0]), 1892)
})
test('cell edits typed, projected, approved, reversible and bound to original', () => {
  const { id, r, publish } = setup(table, false)
  for (const decision of [
    { ...edit, path: first, value: 'x' },
    { action: 'REJECTED', path: first },
    { ...approve, path: [...table.path, 2, 'year'] },
    { ...edit, path: ['x', 0, 'year'] },
  ])
    assert.throws(() => r.decide(id, 1, 0, 'v', decision))
  assert.equal(r.decide(id, 1, 0, 'v', { ...approve, path: first }).remaining, 1)
  const res = r.decide(id, 1, 1, 'v', { ...edit, path: second })
  assert.deepEqual(res.values[0].approvedCells, [first])
  assert.deepEqual(res.values[0].editedCells, [{ path: second, value: 1892 }])
  assert.equal(res.remaining, 0)
  publish({ ...table, path: ['records', 1, 'data'] }, true)
  assert.deepEqual(reviewedValue(r.read(id).values[0]), [{ year: 1870 }, { year: 1892 }])
  assert.equal(r.finalize(id, 2, 2).finalized, true)
  const undone = r.decide(id, 2, 2, 'v', { ...undo, path: ['records', 1, 'data', 1, 'year'] })
  assert.equal(undone.remaining, 1)
  assert.deepEqual(reviewedValue(undone.values[0]), table.modelValue)
  assert.equal(undone.values[0].approvedCells.length, 1)
})
test('changed alternatives require explicit choice', () => {
  const disagreement = [
    {
      path: [],
      alternatives: [
        { value: 1891, segments: ['p1_s0'] },
        { value: 1892, segments: ['p2_s0'] },
      ],
    },
  ]
  const disputed = { ...val, modelValue: null, disagreement }
  const { id, r, publish } = setup(disputed, false)
  assert.throws(() => r.decide(id, 1, 0, 'v', approve))
  assert.throws(() => r.decide(id, 1, 0, 'v', { ...approve, choices: [{ path: [], value: 1893 }] }))
  const res = r.decide(id, 1, 0, 'v', { ...approve, choices: [{ path: [], value: 1892 }] })
  assert.equal(reviewedValue(res.values[0]), 1892)
  disagreement[0].alternatives[1].value = 1893
  publish(disputed, true)
  assert.equal(r.read(id).remaining, 1)
  assert.equal(reviewedValue(r.read(id).values[0]), null)
})
test('empty Catalog can be finalized explicitly only', () => {
  const { id, r } = setup(null)
  assert.equal(r.read(id).remaining, 0)
  assert.equal(r.read(id).finalized, false)
  assert.equal(r.finalize(id, 1, 0).finalized, true)
})
test('failed and unprocessed excluded, missing can be filled', () => {
  for (const processing of ['failed', 'unprocessed', 'absent']) {
    const { id, r } = setup({ ...val, modelValue: null, processing })
    assert.throws(() => r.decide(id, 1, 0, 'v', approve))
    if (processing === 'absent') assert.equal(reviewedValue(r.decide(id, 1, 0, 'v', edit).values[0]), 1892)
    else assert.throws(() => r.decide(id, 1, 0, 'v', edit))
    assert.equal(r.read(id).remaining, 0)
  }
})
test('job deletion cascades decisions and finalized pairs', () => {
  const { id, r, db } = setup()
  r.decide(id, 1, 0, 'v', edit)
  r.finalize(id, 1, 1)
  db.prepare('DELETE FROM job WHERE id=?').run(id)
  for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all())
    assert.equal(db.prepare('SELECT * FROM ' + row.name).all().length, 0, String(row.name))
})

test('decisionRevisions tracks max revision per valueId including PENDING Undo rows, historical cuts, cells, and version limits', () => {
  const { id, r, publish } = setup(val, false)
  assert.deepEqual(r.read(id).decisionRevisions, {})

  const edited = r.decide(id, 1, 0, 'v', edit)
  assert.deepEqual(edited.decisionRevisions, { v: 1 })
  assert.equal(edited.values[0].correction?.revision, 1)

  // Undo (PENDING) hides values[0].correction, yet decisionRevisions preserves revision 2!
  const undone = r.decide(id, 1, 1, 'v', undo)
  assert.equal(undone.values[0].correction, null)
  assert.deepEqual(undone.decisionRevisions, { v: 2 })

  // Historical decision cuts reflect only decisions up to the requested revision.
  assert.deepEqual(r.read(id, 1, 0).decisionRevisions, {})
  assert.deepEqual(r.read(id, 1, 1).decisionRevisions, { v: 1 })
  assert.deepEqual(r.read(id, 1, 2).decisionRevisions, { v: 2 })

  // Publishing version 2 seals version 1 at review_limit = 2; newer version-2 edits do not bleed into version 1.
  publish({ ...val, path: ['records', 1, 'year'] }, true)
  const v2Approved = r.decide(id, 2, 2, 'v', approve)
  assert.deepEqual(v2Approved.decisionRevisions, { v: 3 })
  assert.deepEqual(r.read(id, 1).decisionRevisions, { v: 2 })

  // Cell-level Undo also advances decisionRevisions for the owning table valueId.
  const cellSetup = setup(table, true)
  cellSetup.r.decide(cellSetup.id, 1, 0, 'v', { ...edit, path: first })
  const cellUndone = cellSetup.r.decide(cellSetup.id, 1, 1, 'v', { ...undo, path: first })
  assert.equal(cellUndone.values[0].correction, null)
  assert.deepEqual(cellUndone.values[0].editedCells, [])
  assert.deepEqual(cellUndone.decisionRevisions, { v: 2 })
})

test('Reviews.read returns historical selection provenance for earlier snapshot versions after model switch', () => {
  const db = new DatabaseSync(':memory:')
  const q = new Queue(db)
  const r = new Reviews(q)
  const targetA = {
    id: '11111111-1111-4111-8111-111111111111',
    provider: 'openai',
    model: 'model-a',
    baseUrl: 'https://api.openai.com/v1',
    contextTokens: 128_000,
    maxTokens: 8_192,
    credential: 'session',
  }
  const targetB = {
    id: '22222222-2222-4222-8222-222222222222',
    provider: 'openai-compatible',
    model: 'model-b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    contextTokens: 32_768,
    maxTokens: 8_192,
    credential: 'none',
  }
  const selA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const selB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const { id } = q.admit('req-prov', { ...inputs, selectionId: selA, model: targetA.model, target: targetA })
  const job1 = q.claim()!
  q.publish(
    job1,
    1,
    {
      snapshot: {
        values: [{ ...val, selectionId: selA }],
        records: [{ id: 'r' }],
        coverage: { processingComplete: false },
      },
      answers: {},
    },
    false,
  )
  q.finish(job1, 'provider_unavailable')

  // Resume on model B with a new selection row and publish version 2.
  q.resume(id, { ...inputs, selectionId: selB, model: targetB.model, target: targetB })
  const job2 = q.claim()!
  q.publish(
    job2,
    1,
    {
      snapshot: {
        values: [{ ...val, selectionId: selB, modelValue: 1899 }],
        records: [{ id: 'r' }],
        coverage: { processingComplete: true },
      },
      answers: {},
    },
    true,
  )

  const pageV1 = r.read(id, 1)
  assert.equal(pageV1.version, 1)
  assert.deepEqual(pageV1.provenance, {
    model: 'model-a',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    strategy: 'CATALOG',
    schemaRevisionId: inputs.schemaRevisionId,
  })

  const pageV2 = r.read(id, 2)
  assert.equal(pageV2.version, 2)
  assert.deepEqual(pageV2.provenance, {
    model: 'model-b',
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    strategy: 'CATALOG',
    schemaRevisionId: inputs.schemaRevisionId,
  })
})
