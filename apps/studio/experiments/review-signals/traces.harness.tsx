// @vitest-environment jsdom
/** The fixed session state of the Studio arm (apps/parsing_service/experiments/review_signals/PROTOCOL.md §5), as traces: one of the rest comes early after
 *  every third value with a reason; a soft reason returns to its place after three whole approvals; a rejection keeps
 *  it first. */
import { expect, it } from 'vitest'
import { walk, type Document } from './walk'

const value = (id: string, record: number, verbatim: boolean) => ({
  id, recordId: `r${record}`, fieldId: 'object.title', path: ['records', record, 'title'], selectionId: 's',
  schemaRevisionId: 'v', modelValue: id, grounding: 'grounded', processing: 'saved', lineage: [],
  node: { id: 'object.title', name: 'title', type: 'string' },
  evidence: [{ anchorId: `a-${id}`, producer: { path: ['records', record, 'title'], verbatim, segment: 'p1_s1', page: 1,
    bbox_pt: [0, 0, 1, 1], precision: 'segment', spans: [], alternatives: [], raw: id, support: 'literal',
    linked_by: 'lexical', item: null } as never }],
})
/** Values in document order; an id starting with x is not an exact match. */
const order = (ids: string[], errors: string[] = []) => {
  const values = ids.map((id, n) => value(id, n, !id.startsWith('x')))
  const document = { values, fieldOrder: ['title'], arms: {},
    leaves: Object.fromEntries(values.map(each => [each.id, [{ key: each.id, path: each.path, error: errors.includes(each.id) }]])) }
  return walk(document as unknown as Document, {}).map(action => action.key).join(' ')
}
const DOCUMENT = ['x1', 'x2', 'x3', 'p0', 'x4', 'p1', 'p2', 'x5', 'p3']

it('lets a soft reason return to its place after three whole approvals', () => {
  expect(order(DOCUMENT)).toBe('x1 x2 x3 p0 x4 p1 p2 x5 p3')
})

it('keeps the reason first after a rejection, with one of the rest early after the third', () => {
  expect(order(DOCUMENT, ['x2'])).toBe('x1 x2 x3 p2 x4 x5 p0 p1 p3')
})

it('brings the early sequence back when one of the rest is rejected after the reason settled', () => {
  // Settled after x3, the walk goes on in document order; rejecting p2 unsettles it, and the next is the one after p2
  // in the prioritized sequence (x1 x2 x3 p2 x4 p0 p1 p3), not the one after it in the document (p3).
  expect(order(['x1', 'p0', 'x2', 'x3', 'x4', 'p1', 'p2', 'p3'], ['p2'])).toBe('x1 x2 x3 x4 p1 p2 p0 p3')
})

it('flagging non-cell parts inside a composite value still yields a clean action trace without dropping whole-value review', () => {
  const itemsValue = {
    id: 'items-v', recordId: 'r0', fieldId: 'document.items', path: ['records', 0, 'items'], selectionId: 's',
    schemaRevisionId: 'v', processing: 'saved', grounding: 'grounded', lineage: [],
    modelValue: [{ holding: { box: 'B1' }, observations: [{ sample_id: 'S1', count: 1 }, { sample_id: 'S2', count: 2 }] }],
    node: { id: 'document.items', name: 'items', type: 'array', children: [
      { id: 'object.holding', name: 'holding', type: 'object', children: [
        { id: 'holding.box', name: 'box', type: 'string' },
      ] },
      { id: 'object.observations', name: 'observations', type: 'array', children: [
        { id: 'obs.sample', name: 'sample_id', type: 'string' },
        { id: 'obs.count', name: 'count', type: 'integer' },
      ] },
    ] },
    evidence: [],
  }
  const leaves = [
    { key: 'items-v#["records",0,"items",0,"holding","box"]', path: ['records', 0, 'items', 0, 'holding', 'box'], error: false },
    { key: 'items-v#["records",0,"items",0,"observations",0,"sample_id"]', path: ['records', 0, 'items', 0, 'observations', 0, 'sample_id'], error: false },
    { key: 'items-v#["records",0,"items",0,"observations",0,"count"]', path: ['records', 0, 'items', 0, 'observations', 0, 'count'], error: false },
    { key: 'items-v#["records",0,"items",0,"observations",1,"sample_id"]', path: ['records', 0, 'items', 0, 'observations', 1, 'sample_id'], error: false },
    { key: 'items-v#["records",0,"items",0,"observations",1,"count"]', path: ['records', 0, 'items', 0, 'observations', 1, 'count'], error: false },
  ]
  const doc = { values: [itemsValue], fieldOrder: ['items'], leaves: { 'items-v': leaves }, arms: {} } as unknown as Document
  const actions = walk(doc, { checks: { 'items-v': { protocol: 1, model: { benchmark: 'test' },
    judgments: [{ path: ['records', 0, 'items', 0, 'holding', 'box'], status: 'ok', label: 0 }] } } })
  // Whole-value approval on the non-cell holding.box approves the remaining owner, and the walk finishes cleanly.
  expect(actions.some(a => !a.cell && a.owner === 'items-v' && a.approved)).toBe(true)
  expect(actions.filter(a => a.cell)).toHaveLength(0)
})

it('handles Value Disagreement approval cleanly in walk', () => {
  const disagreed = {
    ...value('d1', 0, true),
    modelValue: null,
    disagreement: [{ path: [], alternatives: [{ value: '2024', segments: ['p1_s1'] }, { value: '2025', segments: ['p2_s1'] }] }],
    evidence: [],
  }
  const doc = { values: [disagreed, value('p0', 1, true)], fieldOrder: ['title'],
    leaves: { d1: [{ key: 'd1', path: ['records', 0, 'title'], error: false }], p0: [{ key: 'p0', path: ['records', 1, 'title'], error: false }] },
    arms: {} } as unknown as Document
  const actions = walk(doc, {})
  expect(actions.map(a => `${a.key}:${a.approved}`)).toEqual(['d1:true', 'p0:true'])
})

it('distinct policy settles each technique independently and prioritizes no_signal', () => {
  const ids = ['t1', 't2', 't3', 't4', 'n1', 'ns', 'p0']
  const values = ids.map((id, n) => value(id, n, true))
  const doc = { values, fieldOrder: ['title'],
    leaves: Object.fromEntries(values.map(each => [each.id, [{ key: each.id, path: each.path, error: false }]])),
    arms: {} } as unknown as Document
  const distinct = {
    t1: ['token'], t2: ['token'], t3: ['token'], t4: ['token'],
    n1: ['nli'],
    ns: ['no_signal'],
  }
  const actions = walk(doc, { distinct })
  // ns (rank 3) comes before token/nli (rank 4); p0 is sampled early after the 3rd priority item (t2);
  // after t3 (3rd token approval), token settles while nli stays unsettled, so nextAfter jumps to n1 before t4.
  expect(actions.map(a => a.key)).toEqual(['ns', 't1', 't2', 'p0', 't3', 'n1', 't4'])
  // Verify distinct matches standard Studio trace on soft Not-an-exact-match reason with empty distinct map
  const baselineDoc = { values: DOCUMENT.map((id, n) => value(id, n, !id.startsWith('x'))), fieldOrder: ['title'],
    leaves: Object.fromEntries(DOCUMENT.map((id, n) => [id, [{ key: id, path: ['records', n, 'title'], error: false }]])),
    arms: {} } as unknown as Document
  expect(walk(baselineDoc, { distinct: {} }).map(a => a.key).join(' ')).toBe('x1 x2 x3 p0 x4 p1 p2 x5 p3')
})
