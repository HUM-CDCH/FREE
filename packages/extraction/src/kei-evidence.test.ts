import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  evidenceAnchorIdOf, evidenceSchema, plainEvidenceLink, unifiedEvidenceLink, unifiedEvidenceSchema,
} from './kei-evidence.js'

const plain = { path: ['records', 0, 'title'], segment: 'p1_s0', page: 1, bbox_pt: null, verbatim: true, linked_by: 'lexical' as const }
const span = { segment: 'p1_s0', start: 4, end: 8 }

test('record attribution context survives producer decoding and projection separately from value spans', () => {
  const context = [{ segment: 'p2_s0', start: 0, end: 24 }]
  const decoded = evidenceSchema.parse({ ...plain, context })
  assert.deepEqual(plainEvidenceLink(decoded, 'a_p1_s0').contextSpans, context)
  const unified = unifiedEvidenceSchema.parse({ ...plain, context, support: 'literal', spans: [span],
    alternatives: [], precision: 'segment', raw: 'Book', item: null })
  const link = unifiedEvidenceLink(unified, 'a_p1_s0')
  assert.deepEqual(link.contextSpans, context)
  assert.deepEqual(link.grounding.textSpans, [span])
  assert.equal(evidenceSchema.safeParse({ ...plain, context: [{ ...span, start: 8 }] }).success, false)
  assert.equal(evidenceSchema.safeParse({ ...plain, context: [{ ...span, segment: 'invented' }] }).success, false)
})

test('interim Article attribution survives decoding for adoption, without changing displayed evidence', () => {
  const producer = evidenceSchema.parse({ ...plain, partialRecord: true })
  assert.equal(producer.partialRecord, true)
  assert.deepEqual(plainEvidenceLink(producer, 'a_p1_s0'), plainEvidenceLink(plain, 'a_p1_s0'))
  assert.equal(evidenceSchema.safeParse({ ...plain, partialRecord: false }).success, false)
})

test('a producer link names its segment anchor, or its cell anchor inside a table', () => {
  assert.equal(evidenceAnchorIdOf(plain), 'a_p1_s0')
  assert.equal(evidenceAnchorIdOf({ ...plain, cell: 'r1_c2' }), 'a_p1_s0_r1_c2')
})

test('each producer version projects onto the rail link without inventing precision or grounding', () => {
  assert.deepEqual(plainEvidenceLink(plain, 'a_p1_s0'),
    { resultPath: plain.path, evidenceAnchorId: 'a_p1_s0', verbatim: true, linkedBy: 'lexical' })
  assert.equal('precision' in plainEvidenceLink({ ...plain, linked_by: 'model' }, 'a_p1_s0'), false)
  const unified = unifiedEvidenceSchema.parse({ ...plain, linked_by: 'verification', support: 'supporting', spans: [span],
    alternatives: [], precision: 'input', raw: 'yes', item: null })
  assert.deepEqual(unifiedEvidenceLink(unified, 'a_p1_s0').grounding,
    { linkedBy: 'verification', support: 'supporting', textSpans: [span], alternatives: [], precision: 'input', raw: 'yes', itemSpans: null })
  // A single-pass unified link: only code located it, and it keeps its spans rather than reading as a plain link.
  const located = unifiedEvidenceSchema.parse({ ...plain, support: 'literal', spans: [span], alternatives: [],
    precision: 'segment', raw: 'Book', item: [span] })
  assert.deepEqual(unifiedEvidenceLink(located, 'a_p1_s0').grounding,
    { linkedBy: 'lexical', support: 'literal', textSpans: [span], alternatives: [], precision: 'segment', raw: 'Book', itemSpans: [span] })
})

test('producer decoders retain only their declared fields', () => {
  const unified = { ...plain, support: 'literal', spans: [span], alternatives: [[span]],
    precision: 'segment', raw: 'Book', item: null }
  for (const [schema, link, project] of [
    [evidenceSchema, plain, plainEvidenceLink],
    [unifiedEvidenceSchema, unified, unifiedEvidenceLink]] as const) {
    const current = schema.parse(link) as never
    const decoded = schema.parse({ ...link, obsoleteDiagnostic: 'ignored' }) as never
    assert.deepEqual(decoded, current)
    assert.deepEqual(project(decoded, 'a_p1_s0'), project(current, 'a_p1_s0'))
  }
})

test('value boxes project on every producer version as valueBoxes, and no key when absent', () => {
  const box = [118.2, 103, 168.4, 114.2], projected = [{ x0: 118.2, y0: 103, x1: 168.4, y1: 114.2 }]
  const unified = { ...plain, support: 'literal', spans: [span], alternatives: [], precision: 'segment', raw: 'Book', item: null }
  const bad = [[], [[1, 1, 1, 5]], [[1, 5, 4, 5]], [[1, 1, 2]], [[1, 1, 2, Infinity]], [[1, 1, 2, NaN]], Array(65).fill(box)]
  const without = <T extends object>(link: T) => ({ ...link, value_boxes_pt: undefined })
  for (const [schema, link, project] of [
    [evidenceSchema, plain, plainEvidenceLink],
    [unifiedEvidenceSchema, unified, unifiedEvidenceLink]] as const) {
    const parse = (value: unknown) => schema.parse(value) as never
    assert.deepEqual((project(parse({ ...link, value_boxes_pt: [box] }), 'a_p1_s0') as { valueBoxes?: unknown }).valueBoxes, projected)
    assert.equal('valueBoxes' in project(parse(without(link)), 'a_p1_s0'), false)
    for (const value_boxes_pt of bad) assert.equal(schema.safeParse({ ...link, value_boxes_pt }).success, false, JSON.stringify(value_boxes_pt))
  }
})

test('location.alternatives preserves repeated occurrences, validates span order, and stays absent when omitted', () => {
  const alt = { segment: 'p1_s0', start: 20, end: 24 }
  const next = { segment: 'p2_s0', start: 0, end: 3 }
  const located = evidenceSchema.parse({
    ...plain,
    location: { spans: [span], alternatives: [[alt], [alt, next]], raw: 'Book' },
  })
  assert.deepEqual(plainEvidenceLink(located, 'a_p1_s0').location, {
    textSpans: [span],
    alternatives: [[alt], [alt, next]],
    raw: 'Book',
  })
  // Cell link may also carry location.alternatives even when location.spans is single-span.
  const cellLocated = evidenceSchema.parse({
    ...plain,
    cell: 'r0_c0',
    precision: 'cell',
    location: { spans: [span], alternatives: [[alt]], raw: 'Book' },
  })
  assert.deepEqual(plainEvidenceLink(cellLocated, 'a_p1_s0_r0_c0').location?.alternatives, [[alt]])
  const single = evidenceSchema.parse({ ...plain, location: { spans: [span], raw: 'Book' } })
  assert.equal('alternatives' in (plainEvidenceLink(single, 'a_p1_s0').location ?? {}), false)
  for (const alternatives of [
    [], [[]], [[{ ...span, start: 8, end: 8 }]], [[{ ...span, segment: 'invented' }]], [[next, alt]], [[alt, alt]],
  ]) {
    assert.equal(
      evidenceSchema.safeParse({ ...plain, location: { spans: [span], alternatives, raw: 'Book' } }).success,
      false,
      JSON.stringify(alternatives),
    )
  }
})

test('alternative_boxes_pt projects as alternativeBoxes and enforces the 64-box combined budget', () => {
  const box = [10, 20, 30, 40] as const
  const projectedBox = { x0: 10, y0: 20, x1: 30, y1: 40 }
  const altSpan = { segment: 'p2_s0', start: 0, end: 4, cell: 'r1_c0' }
  const unified = { ...plain, support: 'literal' as const, spans: [span], alternatives: [[altSpan]], precision: 'segment' as const, raw: 'Book', item: null }
  const altBoxes = [{ segment: 'p2_s0', cell: 'r1_c0', occurrence: 1, spans: [altSpan], boxes_pt: [box] }]
  for (const [schema, link, project] of [
    [evidenceSchema, plain, plainEvidenceLink],
    [unifiedEvidenceSchema, unified, unifiedEvidenceLink],
  ] as const) {
    const parse = (value: unknown) => schema.parse(value) as never
    assert.deepEqual(
      (project(parse({ ...link, alternative_boxes_pt: altBoxes }), 'a_p1_s0') as { alternativeBoxes?: unknown }).alternativeBoxes,
      [{ segment: 'p2_s0', cell: 'r1_c0', occurrence: 1, spans: [altSpan], boxes: [projectedBox] }],
    )
    assert.equal('alternativeBoxes' in project(parse(link), 'a_p1_s0'), false)
    assert.equal(schema.safeParse({ ...link, value_boxes_pt: Array(32).fill(box), alternative_boxes_pt: [{ segment: 'p2_s0', boxes_pt: Array(32).fill(box) }] }).success, true)
    assert.equal(schema.safeParse({ ...link, value_boxes_pt: Array(33).fill(box), alternative_boxes_pt: [{ segment: 'p2_s0', boxes_pt: Array(32).fill(box) }] }).success, false)
    for (const bad of [
      [],
      [{ segment: 'invented', boxes_pt: [box] }],
      [{ segment: 'p2_s0', cell: 'bad', boxes_pt: [box] }],
      [{ segment: 'p2_s0', occurrence: -1, boxes_pt: [box] }],
      [{ segment: 'p2_s0', spans: [], boxes_pt: [box] }],
      [{ segment: 'p2_s0', boxes_pt: [] }],
      [{ segment: 'p2_s0', boxes_pt: [[1, 1, 1, 2]] }],
    ]) {
      assert.equal(schema.safeParse({ ...link, alternative_boxes_pt: bad }).success, false, JSON.stringify(bad))
    }
  }
})
