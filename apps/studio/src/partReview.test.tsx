// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { EvidenceLink } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import { partKey, type ValuePart } from './durableRailModel'
import { partFlag, partState } from './partReview'
import ReviewedValueDisplay, { type PartPick } from './ui/ReviewedValueDisplay'

const link = (verbatim: boolean) => ({ verbatim }) as unknown as EvidenceLink
const part = (row: number, column: string, value: unknown, evidence: EvidenceLink | null): ValuePart =>
  ({ key: partKey('v1', ['sizes', row, column]), path: ['sizes', row, column],
    name: 'sizes › #' + (row + 1) + ' › ' + column, value, link: evidence, reviewable: value !== null })
const exact = part(0, 'baseline', 52, link(true)), inexact = part(0, 'week12', 41, link(false))
const unlinked = part(1, 'baseline', 50, null), empty = part(1, 'week12', null, null)
const node = { id: 't', name: 'sizes', type: 'array', children: [
  { id: 'a', name: 'baseline', type: 'integer' }, { id: 'b', name: 'week12', type: 'integer' },
] } as unknown as SchemaNode
const value = [{ baseline: 52, week12: 41 }, { baseline: 50, week12: null }]

afterEach(cleanup)

it('uses individual approval and Evidence, and keeps old whole approvals neutral at cell level', () => {
  expect([exact, inexact, unlinked, empty].map(each => partFlag(each)))
    .toEqual([null, 'Not an exact match, please double check', 'Source not found', null])
  expect(partState(inexact)).toBe('to-check')
  expect(partState({ ...inexact, approved: true }, true)).toBe('approved')
  expect(partState(inexact, true)).toBe('unrecorded')
  expect(partState(exact)).toBe('unread')
})

it('offers approval and undo for the selected cell only', () => {
  const onApproval = vi.fn()
  const pick = (selected: string, approved: string[], wholeApproved = false): PartPick => ({
    valueId: 'v1', selected, onPick: vi.fn(), review: { open: true, wholeApproved, onApproval },
    parts: new Map([exact, inexact, unlinked, empty].map(each=>[each.key,{...each,approved:approved.includes(each.key)}])),
  })
  const view = render(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={pick(inexact.key, [exact.key])} />)
  expect(screen.getAllByRole('rowheader').map(each => each.textContent)).toEqual(['1', '2'])
  expect(screen.getByRole('columnheader', { name: 'week12' }).className).toContain('bg-ev-soft')
  expect(screen.getByRole('columnheader', { name: 'baseline' }).className).not.toContain('bg-ev-soft')
  expect(screen.getByRole('rowheader', { name: '1' }).className).toContain('bg-ev-soft')
  screen.getByRole('button', { name: 'sizes › #1 › baseline: 52, approved' })
  screen.getByRole('button', { name: 'sizes › #1 › week12: 41, to check' })
  screen.getByRole('button', { name: 'sizes › #2 › baseline: 50, to check' })
  const decision = within(screen.getByRole('group', { name: 'Decision for sizes › #1 › week12' }))
  fireEvent.click(decision.getByRole('button', { name: 'Approve' }))
  expect(onApproval).toHaveBeenCalledWith([expect.objectContaining({ path: inexact.path })], true)
  view.rerender(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={pick(inexact.key, [exact.key,inexact.key], true)} />)
  screen.getByRole('button', { name: 'sizes › #2 › baseline: 50, no individual approval recorded' })
  fireEvent.click(decision.getByRole('button', { name: 'Undo approval' }))
  expect(onApproval).toHaveBeenLastCalledWith([expect.objectContaining({ path: inexact.path })], false)
  expect(screen.queryByText(/accepted, not read/i)).toBeNull()
})

it('approves every open cell, or one row, in one decision, and shows the picked cell decision under its row', () => {
  const onApproval = vi.fn()
  const pick = (selected: string | null, approved: string[]): PartPick => ({
    valueId: 'v1', selected, onPick: vi.fn(), review: { open: true, onApproval },
    parts: new Map([exact, inexact, unlinked, empty].map(each=>[each.key,{...each,approved:approved.includes(each.key)}])),
  })
  const view = render(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={pick(unlinked.key, [])} />)
  fireEvent.click(screen.getByRole('button', { name: 'Approve all 3 cells' }))
  expect(onApproval).toHaveBeenLastCalledWith([exact, inexact, unlinked].map(each => expect.objectContaining({ path: each.path })), true)
  // The picked cell's decision is the row right under the cell's own row.
  const decision = screen.getByRole('group', { name: 'Decision for sizes › #2 › baseline' })
  expect(decision.closest('tr')?.previousElementSibling).toBe(screen.getByRole('rowheader', { name: '2' }).closest('tr'))
  view.rerender(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={pick(null, [exact.key])} />)
  fireEvent.click(screen.getByRole('button', { name: 'Approve remaining 2 cells' }))
  expect(onApproval).toHaveBeenLastCalledWith([inexact, unlinked].map(each => expect.objectContaining({ path: each.path })), true)
  expect(screen.queryByRole('group')).toBeNull()
})

it('lays out long text as row cards, each with its own row approval and the picked cell decision under the cell', () => {
  const sections = { id: 's', name: 'sections', type: 'array', children: [
    { id: 'h', name: 'heading', type: 'string' }, { id: 'c', name: 'content', type: 'string' },
  ] } as unknown as SchemaNode
  const rows = [{ heading: 'Methods', content: 'We sampled forty sites along the coast over two seasons.' }, { heading: 'Results', content: 'Most sites held fewer species.' }]
  const parts = rows.flatMap((row, index) => (['heading', 'content'] as const).map(column => ({ key: partKey('v1', ['sections', index, column]),
    path: ['sections', index, column], name: `sections › #${index + 1} › ${column}`, value: row[column], link: null, reviewable: true })))
  const onApproval = vi.fn()
  render(<ReviewedValueDisplay node={sections} value={rows} path={['sections']}
    pick={{ valueId: 'v1', selected: parts[3]!.key, onPick: vi.fn(), parts: new Map(parts.map(each => [each.key, each])), review: { open: true, onApproval } }} />)
  expect(screen.queryByRole('table')).toBeNull()
  const second = screen.getByRole('listitem', { name: 'sections #2' })
  expect(within(second).getAllByRole('term').map(term => term.textContent)).toEqual(['heading', 'content'])
  within(second).getByRole('group', { name: 'Decision for sections › #2 › content' })
  expect(within(screen.getByRole('listitem', { name: 'sections #1' })).queryByRole('group')).toBeNull()
  fireEvent.click(within(second).getByRole('button', { name: 'Approve row 2' }))
  expect(onApproval).toHaveBeenLastCalledWith([parts[2], parts[3]], true)
})
