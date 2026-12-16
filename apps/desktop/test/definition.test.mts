import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fixture, definition } from './archive.mts'
import { approveSample, parseDraft } from '../src/definition.ts'
const first = {
  id: 'a',
  name: 'id',
  type: 'string',
  recordIdentity: true,
  description: 'Unique',
  descriptionSource: 'suggested',
}
const nested = {
  recordScope: 'records',
  recordDescription: '  Book ',
  schemaNodes: [
    first,
    { id: 'b', name: 'chapter', type: 'object', children: [{ id: 'b1', name: 'id', type: 'integer' }] },
    { id: 'c', name: 'pages', type: 'array', children: [{ id: 'c1', name: 'id', type: 'string' }] },
    { id: 'd', name: 'tags', type: 'array', itemType: 'integer' },
  ],
}
test('Manual, suggested and nested drafts keep metadata, are immutable and trim names', () => {
  const orig = structuredClone(nested)
  assert.deepEqual(parseDraft(definition), definition)
  assert.deepEqual(parseDraft(nested), { ...nested, recordDescription: 'Book' })
  assert.deepEqual(nested, orig)
  const normalized = parseDraft({ ...nested, schemaNodes: [{ ...first, name: '  id  ' }] })
  assert.deepEqual(normalized.schemaNodes, [first])
})
for (const [i, raw] of [
  null,
  {},
  [],
  { ...definition, recordScope: null },
  { ...definition, recordDescription: ' ' },
  { ...definition, x: 1 },
  ...[
    [],
    [{ ...first, id: ' ' }],
    [{ ...first, name: ' ' }],
    [{ id: 'a', type: 'object', name: 'a', children: [] }],
    [{ id: 'a', type: 'array', name: 'a', children: [] }],
    [first, { id: 'x', name: ' id ', type: 'number' }],
    [first, { id: 'a', name: 'year', type: 'string' }],
    [first, { id: 'r', name: 'nest', type: 'object', children: [{ id: 'a', name: 'ok', type: 'number' }] }],
    ...['constructor', 'prototype', '__proto__'].map((name) => [
      { id: 'r', name: 'nest', type: 'object', children: [{ id: 'f', name, type: 'string' }] },
    ]),
  ].map((schemaNodes) => ({ ...definition, schemaNodes })),
].entries())
  test('Rejects bad schema ' + i, () => assert.throws(() => parseDraft(raw), /invalid_schema|duplicate/))
const catalog = { ...definition, recordScope: 'records' }
function sample(t, options = {}) {
  const { lib, q, db } = fixture(t),
    project = lib.create('Keep'),
    schema = lib.saveSchema(project.id, catalog)
  const inputs = {
    projectId: project.id,
    sourceRevisionId: randomUUID(),
    generation: 'g',
    selectionId: randomUUID(),
    schemaRevisionId: schema.id,
    strategy: 'CATALOG',
    model: 'test',
    mode: 'sample',
    schema: catalog,
    ...options,
  }
  const run = (final = true) => {
    q.admit(randomUUID(), inputs)
    const job = q.claim()
    q.publish(
      job,
      1,
      { answers: {}, snapshot: { records: [], values: [], coverage: { processingComplete: final } } },
      final,
    )
    return job
  }
  return { lib, q, db, project, schema, inputs, run, approve: () => approveSample(q, lib, schema.id) }
}
test('Empty Catalog on same revision accepted after recovery and repeated approval', (t) => {
  const { lib, q, schema, run, approve } = sample(t)
  assert.throws(approve, /sample_required/)
  run()
  q.recover()
  approve()
  approve()
  assert.equal(lib.schema(schema.id).approved, true)
  assert.throws(() => approveSample(q, lib, randomUUID()))
})
for (const kind of [
  'wrong revision',
  'wrong project',
  'wrong mode',
  'partial',
  'without head',
  'different selection',
  'bad source',
  'bad schema',
  'broken snapshot',
]) {
  test('Cannot approve ' + kind, (t) => {
    const { lib, q, db, project, schema, inputs, run, approve } = sample(t)
    if (kind === 'wrong revision') inputs.schemaRevisionId = lib.saveSchema(project.id, catalog).id
    if (kind === 'wrong project') inputs.projectId = lib.create('Other').id
    if (kind === 'wrong mode') inputs.mode = 'batch'
    if (kind === 'bad schema') inputs.schema = { ...catalog, recordDescription: 'Changed' }
    const j = run(kind !== 'partial')
    if (kind === 'without head') db.prepare('UPDATE job SET version=0 WHERE id=?').run(j.id)
    if (kind === 'different selection')
      db.prepare("UPDATE selection SET inputs=json_set(inputs,'$.selectionId','other') WHERE job=?").run(j.id)
    if (kind === 'bad source')
      db.prepare("UPDATE selection SET inputs=json_set(inputs,'$.sourceRevisionId','other') WHERE job=?").run(j.id)
    if (kind === 'broken snapshot')
      db.prepare(
        "UPDATE checkpoint SET header=json_set(header,'$.snapshot.coverage.processingComplete',json('false')) WHERE job=?",
      ).run(j.id)
    assert.throws(approve)
    assert.equal(!!lib.schema(schema.id).approved, false)
  })
}
