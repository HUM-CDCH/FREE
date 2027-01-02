import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { reading } from './reading.mts'
import { reviewExcerpts, validator } from '../src/evidence.ts'
import { evidence } from '../src/citations.ts'
import { fingerprint, Queue } from '../src/queue.ts'
const fixture = (mode = 'catalog') => {
  const { inputs, directory, answers, snapshot } = reading(mode)
  const source = {
    id: inputs.sourceRevisionId,
    generation: inputs.generation,
    name: inputs.sourceName,
    runDir: directory,
    projectId: inputs.projectId,
    sha256: inputs.sourceSha256,
    digest: inputs.sourceDigest,
    info: { incompletePages: [] },
  }
  const job = { id: 'j', version: 0, attempt: 'a', epoch: 1, inputs }
  const packet = { snapshot, answers }
  const check = validator(source)
  return { job, packet, check, source, value: packet.snapshot.values.at(-1), first: packet.snapshot.values[0] }
}
for (const mode of ['article', 'catalog'])
  test('authentic ' + mode, () => {
    const { job, packet, check, value } = fixture(mode)
    check(job, packet)
    check(job, structuredClone(packet))
    const [link] = evidence(value, value.path)
    assert.equal(link.kind, 'exact')
    assert.equal(link.page, mode === 'article' ? 1 : 2)
    assert.equal(link.text, mode === 'article' ? 'Atlante' : '1891')
    assert.deepEqual(link.boxes, value.evidence[0].producer.value_boxes_pt)
    assert.deepEqual(evidence(value, ['records', 3, 'year']), [{ kind: 'none' }])
  })
test('Article checks every printing of a quoted date against its own source span', (t) => {
  const { job, packet, value, source } = fixture('article')
  const dir = mkdtempSync(join(tmpdir(), 'free-date-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = 'result/pages/1.json'
  const page = JSON.parse(readFileSync(join(source.runDir, file), 'utf8'))
  const iso = '1975-12-01'
  const printed = 'December 1, 1975'
  page.segments[0].text = iso + ' / ' + printed
  mkdirSync(join(dir, 'result/pages'), { recursive: true })
  writeFileSync(join(dir, file), JSON.stringify(page))
  value.node.type = job.inputs.schema.schemaNodes[0].type = 'date'
  packet.snapshot.records[0].title = value.modelValue = iso
  const link = value.evidence[0].producer
  const span = (start, raw) => [{ segment: link.segment, start, end: start + raw.length }]
  const first = span(0, iso)
  const second = span(iso.length + 3, printed)
  const check = validator({ ...source, runDir: dir })
  for (const [raw, spans, other] of [[iso, first, second], [printed, second, first]]) {
    link.location = { raw, spans, alternatives: [other] }
    check(job, packet)
    assert.deepEqual(evidence(value, value.path).map(c => c.kind), ['exact', 'exact'])
    link.location.alternatives = [span(0, '1975')]
    assert.throws(() => check(job, packet))
  }
  for (const raw of ['12/01/1975', '2 dicembre 1975', 'December 1, 1976']) {
    link.location = { raw, spans: first }
    assert.equal(evidence(value, value.path)[0].kind, 'indirect')
  }
})

test('only an incomplete provisional Article value can carry interim attribution', () => {
  const { job, packet, check, value } = fixture('article')
  value.evidence[0].producer.partialRecord = true
  assert.throws(() => check(job, packet))
  packet.snapshot.coverage.processingComplete = false
  packet.snapshot.coverage.incomplete = true
  assert.throws(() => check(job, packet))
  value.grounding = 'provisional'
  check(job, packet)
  value.evidence[0].producer.partialRecord = false
  assert.throws(() => check(job, packet))
})

test('unprocessed and provisional readings', () => {
  const { job, packet, check, value } = fixture()
  packet.snapshot.coverage.processingComplete = false
  packet.snapshot.coverage.incomplete = true
  value.grounding = 'provisional'
  check(job, packet)
  value.evidence = []
  value.grounding = 'ungrounded'
  check(job, packet)
  assert.deepEqual(evidence(value, value.path), [{ kind: 'none' }])
})
test('no spurious cell certainty', () => {
  const { value } = fixture()
  value.path = ['records', 1, 'items']
  value.fieldId = 'items'
  value.node = { id: 'items', name: 'items', type: 'array', children: [{ id: 'y', name: 'year', type: 'integer' }] }
  value.modelValue = [{ year: 1891 }, { year: 1891 }]
  value.evidence[0].producer.path = [...value.path, 0, 'year']
  assert.equal(evidence(value, [...value.path, 0, 'year'])[0].kind, 'exact')
  assert.deepEqual(evidence(value, [...value.path, 1, 'year']), [{ kind: 'none' }])
})
for (const [name, mutate] of Object.entries({
  selection: ({ value: v }) => (v.selectionId = '12345678-0000-4000-8000-000000000000'),
  schema: ({ value: v }) => (v.schemaRevisionId = '12345678-0000-4000-8000-000000000000'),
  source: ({ packet: p }) => (p.snapshot.coverage.sourceGeneration = 'another'),
  'record id': ({ value: v }) => (v.recordId = '0'.repeat(64)),
  'value id': ({ value: v }) => (v.id = '0'.repeat(64)),
  duplicate: ({ value: v, packet: p }) => p.snapshot.values.push(v),
  'record own path': ({ value: v }) => (v.path[1] = 0),
  'wire type': ({ value: v, packet: p }) => (p.snapshot.records[1].year = v.modelValue = '1891'),
  'node type': ({ value: v }) => (v.node.type = 'number'),
  projection: ({ packet: p }) => (p.snapshot.records[1].year = 1702),
  'foreign producer': ({ value: v }) => (v.evidence[0].producer.path[1] = 0),
  'wrong page': ({ value: v }) => (v.evidence[0].producer.page = 1),
  raw: ({ value: v }) => (v.evidence[0].producer.raw = '1886'),
  span: ({ value: v }) => (v.evidence[0].producer.spans[0].start = 25),
  'wrong segment': ({ value: v }) => (v.evidence[0].producer.segment = 'p1_s0'),
  'spoofed cell': ({ value: v }) => (v.evidence[0].producer.cell = 'r0_c5'),
  'wrong anchor': ({ value: v }) => (v.evidence[0].anchorId = 'a_p1_s0'),
  'wrong bbox': ({ value: v }) => (v.evidence[0].producer.bbox_pt = [10, 20, 30, 40]),
  'off page': ({ value: v }) => (v.evidence[0].producer.value_boxes_pt = [[100, 850, 102, 890]]),
  'record swapped': ({ value: v, packet: p }) => {
    v.evidence[0] = structuredClone(p.snapshot.values[1].evidence[0])
    v.evidence[0].producer.path[1] = 1
  },
})) {
  test('reject ' + name, () => {
    const example = fixture()
    mutate(example)
    assert.throws(() => example.check(example.job, example.packet))
  })
}

test('a shared OCR box keeps each literal next to its own saved row in Unicode code points', () => {
  const { source, value } = fixture()
  const page = JSON.parse(readFileSync(join(source.runDir, 'result/pages/2.json'), 'utf8'))
  page.segments[0].text = '🟢03\t1891\n🟢04\t1891'
  const span = (start, end) => ({ segment: 'p2_s0', start, end })
  const values = [0, 9].map((start) => {
    const row = structuredClone(value)
    const link = row.evidence[0].producer
    delete link.value_boxes_pt
    link.context = [span(start, start + 8)]
    link.spans = [span(start + 4, start + 8)]
    return row
  })
  let reads = 0
  const open = () => ({
    ...source,
    readPage(n) {
      reads++
      assert.equal(n, 2)
      return JSON.stringify(page)
    },
  })
  const ambiguous = structuredClone(values)
  ambiguous[0].evidence[0].producer.context[0].end = 17
  ambiguous[1].evidence[0].producer.alternatives = [values[0].evidence[0].producer.spans]
  const failed = structuredClone(values)
  reviewExcerpts(failed, () => ({
    ...source,
    readPage() {
      reads++
      throw Error('damaged page')
    },
  }))
  assert.equal(reads, 1)
  assert.deepEqual(failed, values)
  reviewExcerpts([...values, ...ambiguous, value], open)
  assert.equal(reads, 2)
  for (const [i, row] of values.entries()) {
    const [where] = evidence(row, row.path)
    assert.equal(where.kind, 'exact')
    assert.equal(where.area, true)
    assert.deepEqual(where.boxes, [value.evidence[0].producer.bbox_pt])
    assert.deepEqual(where.excerpt, { before: '🟢0' + (i + 3) + '\t', after: '' })
  }
  for (const row of [...ambiguous, value]) assert.equal(row.excerpt, undefined)
})

test('validator(source, q) accepts retained values from earlier selections of the same job after Change inputs and rejects foreign selections (#1)', (t) => {
  const { packet, source } = fixture('catalog')
  const { inputs } = reading('catalog')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const q = new Queue(db)
  const job = q.admit('req-change-inputs', inputs)
  const sel1 = inputs.selectionId
  const sel2 = randomUUID()
  const staged = q.stageSelection(job.id, job.controlVersion, {
    ...inputs,
    selectionId: sel2,
    catalogConcurrency: 2,
    replayKeyVersion: 2,
  })
  q.adoptSelection(job.id, staged.controlVersion, staged.selectionId, [])
  const currentJob = q.get(job.id)

  // Mix: record 0 values retained from sel1, record 1 values produced by sel2!
  const mixed = structuredClone(packet)
  mixed.snapshot.values[0].selectionId = sel1
  mixed.snapshot.values[1].selectionId = sel1
  mixed.snapshot.values[2].selectionId = sel2
  mixed.snapshot.values[3].selectionId = sel2
  const check = validator(source, q)
  check(currentJob, mixed)

  // Forged selectionId NOT belonging to this job is still rejected!
  const forged = structuredClone(mixed)
  forged.snapshot.values[0].selectionId = randomUUID()
  assert.throws(() => check(currentJob, forged))

  // Mismatched schemaRevisionId for sel1 is still rejected!
  const badRev = structuredClone(mixed)
  badRev.snapshot.values[0].schemaRevisionId = randomUUID()
  assert.throws(() => check(currentJob, badRev))

  // Round 2 #1: Adding a new field in sel2 must NOT break a completed Catalog record retained from sel1!
  const extraField = { id: 'f-extra-r2', name: 'extraNote', type: 'string' as const }
  const sel3 = randomUUID()
  const rev3 = randomUUID()
  const schema3 = {
    ...inputs.schema,
    schemaNodes: [...inputs.schema.schemaNodes, extraField],
  }
  const staged3 = q.stageSelection(job.id, currentJob.controlVersion, {
    ...inputs,
    selectionId: sel3,
    schemaRevisionId: rev3,
    schema: schema3,
    replayKeyVersion: 2,
  })
  q.adoptSelection(job.id, staged3.controlVersion, staged3.selectionId, [])
  const job3 = q.get(job.id)
  const check3 = validator(source, q)

  const addedFieldSnap = structuredClone(packet)
  // Record 0 is retained from sel1 (only sel1's original fields — no extraNote fabricated!).
  addedFieldSnap.snapshot.values[0].selectionId = sel1
  addedFieldSnap.snapshot.values[1].selectionId = sel1
  // Record 1 is produced by sel3 (has all of sel3's fields including extraNote!).
  addedFieldSnap.snapshot.values[2].selectionId = sel3
  addedFieldSnap.snapshot.values[2].schemaRevisionId = rev3
  addedFieldSnap.snapshot.values[3].selectionId = sel3
  addedFieldSnap.snapshot.values[3].schemaRevisionId = rev3
  const rec1Id = addedFieldSnap.snapshot.values[2].recordId
  addedFieldSnap.snapshot.values.push({
    id: fingerprint([rec1Id, extraField.id]),
    recordId: rec1Id,
    fieldId: extraField.id,
    path: ['records', 1, extraField.name],
    selectionId: sel3,
    schemaRevisionId: rev3,
    node: extraField,
    modelValue: 'Added note',
    processing: 'saved',
    grounding: 'ungrounded',
    lineage: [],
    evidence: [],
  })
  addedFieldSnap.snapshot.records[1] = { ...addedFieldSnap.snapshot.records[1], [extraField.name]: 'Added note' }
  check3(job3, addedFieldSnap)

  // Missing one of sel1's own fields on retained record 0 is STILL rejected!
  const missingSel1Field = structuredClone(addedFieldSnap)
  missingSel1Field.snapshot.values = missingSel1Field.snapshot.values.filter((v: any) => v.id !== addedFieldSnap.snapshot.values[1].id)
  const { [addedFieldSnap.snapshot.values[1].node.name]: _removed, ...partialRec0 } = missingSel1Field.snapshot.records[0]
  missingSel1Field.snapshot.records[0] = partialRec0
  assert.throws(() => check3(job3, missingSel1Field))

  // Missing sel3's new field on a record produced by sel3 is STILL rejected!
  const missingSel3Field = structuredClone(addedFieldSnap)
  missingSel3Field.snapshot.values = missingSel3Field.snapshot.values.filter((v: any) => v.fieldId !== extraField.id)
  delete missingSel3Field.snapshot.records[1][extraField.name]
  assert.throws(() => check3(job3, missingSel3Field))

  // An obsolete empty record with 0 values is STILL rejected on completion!
  const emptyRecord = structuredClone(addedFieldSnap)
  emptyRecord.snapshot.records.push({})
  emptyRecord.snapshot.recordScopes[2] = emptyRecord.snapshot.recordScopes[0]
  assert.throws(() => check3(job3, emptyRecord))
})

test('validates direct box Evidence, supporting links, page-only grounding rules, p-page disagreements, and vision record scopes', () => {
  const { job, packet, check, value } = fixture('article')
  const literalProducer = {
    kind: 'box' as const,
    path: value.path,
    page: 1,
    boxes_pt: [[10, 10, 80, 22] as [number, number, number, number]],
    text: 'Atlante',
    source: 'pdf' as const,
    support: 'literal' as const,
  }
  const literalAnchorId = 'b_p1_1000_1000_8000_2200'
  const boxPacket = structuredClone(packet)
  boxPacket.snapshot.values[0] = {
    ...value,
    grounding: 'grounded',
    evidence: [{ anchorId: literalAnchorId, occurrenceIds: [`${literalAnchorId}_0`], producer: literalProducer }],
  }
  check(job, boxPacket)
  const [exactCit] = evidence(boxPacket.snapshot.values[0], value.path)
  assert.equal(exactCit.kind, 'exact')
  assert.equal(exactCit.page, 1)
  assert.deepEqual(exactCit.boxes, literalProducer.boxes_pt)

  // Supporting box link projects as indirect.
  const supportingPacket = structuredClone(boxPacket)
  supportingPacket.snapshot.values[0].evidence[0].producer = { ...literalProducer, support: 'supporting' }
  check(job, supportingPacket)
  assert.equal(evidence(supportingPacket.snapshot.values[0], value.path)[0].kind, 'indirect')

  // Page-only box link cannot claim `grounded`, but is accepted as `ungrounded`.
  const pageOnlyProducer = {
    kind: 'box' as const,
    path: value.path,
    page: 1,
    text: '',
    source: 'ocr' as const,
    support: 'supporting' as const,
  }
  const pageOnlyPacket = structuredClone(boxPacket)
  pageOnlyPacket.snapshot.values[0].evidence = [{ anchorId: 'p1', occurrenceIds: [], producer: pageOnlyProducer }]
  assert.throws(() => check(job, pageOnlyPacket))
  pageOnlyPacket.snapshot.values[0].grounding = 'ungrounded'
  check(job, pageOnlyPacket)
  assert.equal(evidence(pageOnlyPacket.snapshot.values[0], value.path)[0].kind, 'indirect')

  // Out-of-bounds box and non-empty text without boxes are both rejected.
  const outOfBounds = structuredClone(boxPacket)
  outOfBounds.snapshot.values[0].evidence[0].producer = { ...literalProducer, boxes_pt: [[10, 10, 99999, 22]] }
  assert.throws(() => check(job, outOfBounds))
  const textWithoutBoxes = structuredClone(pageOnlyPacket)
  textWithoutBoxes.snapshot.values[0].evidence[0].producer = { ...pageOnlyProducer, text: 'Atlante' }
  assert.throws(() => check(job, textWithoutBoxes))

  // Disagreement with `p1` page segment passes; nonexistent `p99` fails.
  const disputed = structuredClone(boxPacket)
  disputed.snapshot.records[0].title = null
  disputed.snapshot.values[0] = {
    ...disputed.snapshot.values[0],
    modelValue: null,
    grounding: 'ungrounded',
    evidence: [],
    disagreement: [{ path: [], alternatives: [{ value: 'Atlante', segments: ['p1'] }, { value: 'Alt', segments: ['p1'] }] }],
  }
  check(job, disputed)
  const badDisputed = structuredClone(disputed)
  badDisputed.snapshot.values[0].disagreement[0].alternatives[0].segments = ['p99']
  assert.throws(() => check(job, badDisputed))

  // Vision Catalog record scope `{ page, line, row }` passes; invalid page fails.
  const cat = fixture('catalog')
  const visionScope = { page: 1, line: 3, row: 0 }
  const catPacket = structuredClone(cat.packet)
  const oldRec0 = catPacket.snapshot.recordScopes[0]
  const oldRec0Id = fingerprint(['record', cat.source.id, oldRec0])
  const newRec0Id = fingerprint(['record', cat.source.id, visionScope])
  catPacket.snapshot.recordScopes[0] = visionScope
  catPacket.snapshot.values = catPacket.snapshot.values.map((v: any) =>
    v.recordId === oldRec0Id
      ? { ...v, recordId: newRec0Id, id: fingerprint([newRec0Id, v.fieldId]), evidence: [], grounding: 'ungrounded' }
      : v,
  )
  cat.check(cat.job, catPacket)
  const badScope = structuredClone(catPacket)
  badScope.snapshot.recordScopes[0] = { page: 99, line: 3, row: 0 }
  assert.throws(() => cat.check(cat.job, badScope))
})
