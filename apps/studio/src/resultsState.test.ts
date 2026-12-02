import { expect, it } from 'vitest'
import type { DurablePage, DurableCellReceipt } from 'extraction/durable-types'
import { applyCellReceipt, initialResults, resultsReducer, resultsView, type ResultsEvent } from './resultsState'

type Value = DurablePage['values'][number]
const value = (id: string, reviewRevision = 0, text = 'read') => ({ id, reviewRevision, modelValue: text }) as unknown as Value
const page = (snapshotVersion: number, feedbackVersion: number, ...values: Value[]) => ({ snapshotVersion, feedbackVersion, values }) as unknown as DurablePage
const after = (events: readonly ResultsEvent[], cut: Parameters<typeof initialResults>[0] = null) => events.reduce(resultsReducer, initialResults(cut))
const cellSave = (revision: number, feedbackVersion: number, version = 2): ResultsEvent =>
  ({ type: 'saved', receipt: { valueId: 'a', version, revision, feedbackVersion } })
const open = (version: number, feedbackVersion: number, revision = 0): ResultsEvent => ({ type: 'review-opened', value: value('a', revision), version, feedbackVersion })

it('keeps the complete old cut until an incompatible save is observed', () => {
  const state = after([cellSave(1, 8)]), before = page(2, 6, value('a'), value('b'))
  expect(resultsView(state, before)).toMatchObject({ page: before, settled: false })
  expect([...resultsView(state, before).blocked]).toEqual(['a'])
  const read = page(2, 8, value('a', 1, 'typed'), value('b', 1, 'other tab'))
  expect(resultsView(state, read)).toMatchObject({ page: read, settled: true })
})

it('keeps waiting when a whole-value save follows a cell save on the same value', () => {
  const state = after([cellSave(1, 8), { type: 'saved', receipt: { valueId: 'a', version: 2, revision: 2, feedbackVersion: 9, kind: 'approved' } }])
  const view = resultsView(state, page(2, 7, value('a')))
  expect(view.settled).toBe(false)
  // No stand-in is left: the value waits for its read before it opens again, and counts as approved meanwhile.
  expect(view.page).toBe(view.read)
  expect([...view.blocked]).toEqual(['a'])
  expect([...view.confirmed]).toEqual([['a', 'approved']])
  expect(resultsView(state, page(2, 8, value('a', 1))).settled).toBe(false)
  expect(resultsView(state, page(2, 9, value('a', 2))).settled).toBe(true)
})

it('never lets a saved cell stand in for a newer revision the read holds', () => {
  const view = resultsView(after([cellSave(1, 8)]), page(2, 7, value('a', 2, 'other view')))
  expect(view.page!.values[0]!.modelValue).toBe('other view')
})

it('keeps the earlier of two saves that answer out of order from replacing the later one', () => {
  const state = after([cellSave(2, 9), cellSave(1, 8)])
  expect(state.receipts.get('a')).toMatchObject({ revision: 2, feedbackVersion: 9 })
})

it('shows the latest read, never a merged page, while a History read is pending or has failed', () => {
  // Such a read sends no event: the state holds no copy of the page shown.
  const latest = page(2, 7, value('a')), view = resultsView(after([cellSave(1, 8)]), latest)
  expect(view.read).toBe(latest)
  expect(view.page).toBe(latest)
  expect(view.settled).toBe(false)
})

it('lets a save of a value the read lacks go once the Decision Version passes', () => {
  const state = after([cellSave(1, 8)])
  expect(resultsView(state, page(3, 7, value('b'))).settled).toBe(false)
  expect(resultsView(state, page(3, 8, value('b'))).settled).toBe(true)
})

it('takes a read of the opened result only when it is that result, live, and not older', () => {
  const first = page(1, 5, value('a')), opened = after([{ type: 'cut-opened', cut: { snapshotVersion: 1 }, page: first }])
  const read = (state: typeof opened, next: DurablePage) => resultsReducer(state, { type: 'cut-read', page: next }).cut!.page
  const newer = page(1, 6, value('a', 1))
  expect(read(opened, newer)).toBe(newer)
  expect(read(opened, page(1, 4, value('a')))).toBe(first)
  expect(read(opened, page(2, 6, value('a')))).toBe(first)
  const decision = after([{ type: 'cut-opened', cut: { snapshotVersion: 1, feedbackVersion: 5 }, page: first }])
  expect(read(decision, newer)).toBe(first)
  expect(resultsReducer(initialResults(null), { type: 'cut-read', page: newer }).cut).toBeNull()
})

it('shows a newer revision read for the open value, and keeps its own copy over an older one', () => {
  const state = after([open(2, 7, 1)])
  expect(resultsView(state, page(2, 8, value('a', 2, 'other view'))).review!.value.modelValue).toBe('other view')
  expect(resultsView(state, page(2, 7, value('a', 0, 'stale'))).review!.value.modelValue).toBe('read')
  // Another result's value of the same id is not this review's.
  expect(resultsView(state, page(3, 8, value('a', 2, 'later result'))).review!.value.modelValue).toBe('read')
})

it('makes the open review foreign while another result is shown, and not while the latest results move on', () => {
  const latest = page(2, 7, value('a')), first = page(1, 7, value('a'))
  const live = after([open(2, 7)])
  expect(resultsView(live, latest).review!.foreign).toBe(false)
  expect(resultsView(live, page(3, 7, value('a'))).review!.foreign).toBe(false)
  const elsewhere = resultsReducer(live, { type: 'cut-opened', cut: { snapshotVersion: 1 }, page: first })
  expect(resultsView(elsewhere, latest).review!.foreign).toBe(true)
  expect(resultsView(resultsReducer(elsewhere, { type: 'cut-opened', cut: { snapshotVersion: 2 }, page: latest }), latest).review!.foreign).toBe(false)
  expect(resultsView(resultsReducer(elsewhere, { type: 'latest-shown' }), latest).review!.foreign).toBe(false)
  // Opened on an earlier result, it does not follow the view to the latest ones.
  const pinned = after([{ type: 'cut-opened', cut: { snapshotVersion: 1 }, page: first }, open(1, 7), { type: 'latest-shown' }])
  expect(resultsView(pinned, latest).review!.foreign).toBe(true)
})

it('keeps the saves through a visit to a decision cut, where nothing is pending, and drops a review opened there', () => {
  const cut = page(2, 5, value('a')), latest = page(2, 7, value('a'))
  const visiting = after([cellSave(1, 8), { type: 'cut-opened', cut: { snapshotVersion: 2, feedbackVersion: 5 }, page: cut }, open(2, 5)])
  expect(resultsView(visiting, latest)).toMatchObject({ historical: true, settled: true, page: cut })
  const back = resultsReducer(visiting, { type: 'latest-shown' })
  expect(back.review).toBeNull()
  expect(resultsView(back, latest).settled).toBe(false)
  // A review opened before the visit stays through it.
  expect(after([open(2, 7), { type: 'cut-opened', cut: { snapshotVersion: 2, feedbackVersion: 5 }, page: cut }, { type: 'latest-shown' }]).review).not.toBeNull()
})

it('shows nothing until a linked cut is read, whatever the latest read holds', () => {
  expect(resultsView(initialResults({ snapshotVersion: 1, feedbackVersion: 3 }), page(2, 7, value('a')))).toMatchObject({ read: null, page: null, settled: true })
})

it('keeps an assessment that arrived for the open value', () => {
  const check = { protocol: 2, judgments: [] } as unknown as Value['check']
  expect(after([open(2, 7), { type: 'review-checked', check }]).review!.value.check).toBe(check)
})

it('applies only the named cell and publishes its review counts and Decision Version together', () => {
  const other = value('b'), path = ['table', 0, 'amount'], kept = ['table', 1, 'amount']
  const before = { ...page(2, 10, { ...value('a'), approvedCells: [kept] }, other), extractionId: 'ex',
    reviewCounts: { required: 2, toCheck: 2, approved: 0, rejected: 0, edited: 0 } }
  const receipt = { id: crypto.randomUUID(), valueId: 'a', extractionId: 'ex', baseFeedbackVersion: 10, feedbackVersion: 11,
    snapshotVersion: 2, revision: 1, baseRevision: 0, included: false, action: 'APPROVED', review: null,
    cells: [{ path, state: 'edited', value: 17 }], tableCounts: { eligible: 2, approved: 1, edited: 1 } } satisfies DurableCellReceipt
  const next = applyCellReceipt(before, receipt)!
  expect(next).toMatchObject({ feedbackVersion: 11, reviewCounts: { approved: 1, toCheck: 1 },
    values: [{ reviewRevision: 1, approvedCells: [kept], editedCells: [{ path, value: 17 }] }, other] })
  expect(next.values[1]).toBe(other)
  expect(before.values[0]?.approvedCells).toEqual([kept])
  for (const change of [{ extractionId: 'other' }, { snapshotVersion: 7 }, { valueId: 'c' }, { baseRevision: 4 },
    { baseFeedbackVersion: 11, feedbackVersion: 12 }])
    expect(applyCellReceipt(before, { ...receipt, ...change })).toBeNull()
  expect(applyCellReceipt(next, receipt)).toBeNull()
})
