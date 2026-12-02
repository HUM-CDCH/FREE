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

it('approves every open cell, or one row, in one decision, and shows the picked cell decision in the bar under its table', () => {
  const onApproval = vi.fn()
  const pick = (selected: string | null, approved: string[]): PartPick => ({
    valueId: 'v1', selected, onPick: vi.fn(), review: { open: true, onApproval },
    parts: new Map([exact, inexact, unlinked, empty].map(each=>[each.key,{...each,approved:approved.includes(each.key)}])),
  })
  const view = render(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={pick(unlinked.key, [])} />)
  fireEvent.click(screen.getByRole('button', { name: 'Approve all 3 cells' }))
  expect(onApproval).toHaveBeenLastCalledWith([exact, inexact, unlinked].map(each => expect.objectContaining({ path: each.path })), true)
  // The picked cell's decision is in the bar right under the table, which is there before any cell is picked.
  const decision = screen.getByRole('group', { name: 'Decision for sizes › #2 › baseline' })
  expect(decision.parentElement?.previousElementSibling?.contains(screen.getByRole('table'))).toBe(true)
  expect(decision.textContent).toContain('#2 › baseline')
  view.rerender(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={pick(null, [exact.key])} />)
  fireEvent.click(screen.getByRole('button', { name: 'Approve remaining 2 cells' }))
  expect(onApproval).toHaveBeenLastCalledWith([inexact, unlinked].map(each => expect.objectContaining({ path: each.path })), true)
  expect(screen.queryByRole('group')).toBeNull()
  expect(screen.getByText('Pick a cell to approve or edit it.').parentElement?.previousElementSibling?.contains(screen.getByRole('table'))).toBe(true)
})

it('edits the picked cell with its own typed editor, and undoes the edit', () => {
  const onApproval = vi.fn(), edit = { active: false, start: vi.fn(), cancel: vi.fn(), save: vi.fn() }
  const pick = (active: boolean, cell: ValuePart = inexact): PartPick => ({
    valueId: 'v1', selected: inexact.key, onPick: vi.fn(), review: { open: true, onApproval, edit: { ...edit, active } },
    parts: new Map([exact, cell, unlinked, empty].map(each => [each.key, each])),
  })
  const view = render(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={pick(false)} />)
  fireEvent.click(within(screen.getByRole('group', { name: 'Decision for sizes › #1 › week12' })).getByRole('button', { name: 'Edit' }))
  expect(edit.start).toHaveBeenCalledOnce()
  view.rerender(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={pick(true)} />)
  const input = screen.getByRole('spinbutton', { name: 'Reviewed value' })
  expect((input as HTMLInputElement).value).toBe('41')
  fireEvent.change(input, { target: { value: '43' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(edit.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: inexact.path }), 43)
  // Saved: the cell reads as edited, with what was extracted, and only an undo.
  const edited = { ...inexact, value: 43, link: null, approved: true, edited: true, extracted: 41 }
  view.rerender(<ReviewedValueDisplay node={node} value={[{ baseline: 52, week12: 43 }, value[1]]} path={['sizes']} pick={pick(false, edited)} />)
  screen.getByRole('button', { name: 'sizes › #1 › week12: 43, edited' })
  const decision = screen.getByRole('group', { name: 'Decision for sizes › #1 › week12' })
  expect(decision.textContent).toContain('EditedOriginal: 41')
  expect(within(decision).queryByRole('button', { name: 'Approve' })).toBeNull()
  fireEvent.click(within(decision).getByRole('button', { name: 'Undo edit' }))
  expect(onApproval).toHaveBeenLastCalledWith([expect.objectContaining({ path: inexact.path })], false)
  expect(partState(edited)).toBe('edited')
})

it('updates the saved cell in an open editor and preserves the exact text of a local draft', () => {
  let draft: string | undefined
  const editing = (saved: number) => {
    const cell = { ...inexact, value: saved }
    const pick: PartPick = {
      valueId: 'v1', selected: cell.key, onPick: vi.fn(), parts: new Map([[cell.key, cell]]),
      review: { open: true, onApproval: vi.fn(), edit: { active: true, start: vi.fn(), cancel: vi.fn(), save: vi.fn(),
        draft, typed: text => { draft = text } } },
    }
    return <ReviewedValueDisplay node={node} value={[{ baseline: 52, week12: saved }]} path={['sizes']} pick={pick} />
  }
  const view = render(editing(41))
  view.rerender(editing(42))
  const input = () => screen.getByRole('spinbutton', { name: 'Reviewed value' }) as HTMLInputElement
  expect(input().value).toBe('42')
  fireEvent.change(input(), { target: { value: '053' } })
  view.rerender(editing(43))
  expect(input().value).toBe('053')
  screen.getByText('Saved value: 43')
})

it('shows only the picked cell\'s row of a long table until all rows are asked for', () => {
  const rows = Array.from({ length: 7 }, (_, index) => ({ baseline: index, week12: index + 10 }))
  const parts = rows.map((row, index) => part(index, 'baseline', row.baseline, null))
  const pick = (selected: string | null): PartPick => ({ valueId: 'v1', selected, onPick: vi.fn(), parts: new Map(parts.map(each => [each.key, each])), review: { open: true, onApproval: vi.fn() } })
  const view = render(<ReviewedValueDisplay node={node} value={rows} path={['sizes']} pick={pick(parts[3]!.key)} />)
  expect(screen.getAllByRole('rowheader').map(each => each.textContent)).toEqual(['4'])
  screen.getByRole('group', { name: 'Decision for sizes › #4 › baseline' })
  // Picking the cell again unpicks it and leaves its row as it is; another row's cell moves there.
  view.rerender(<ReviewedValueDisplay node={node} value={rows} path={['sizes']} pick={pick(null)} />)
  expect(screen.getAllByRole('rowheader').map(each => each.textContent)).toEqual(['4'])
  expect(screen.queryByRole('group')).toBeNull()
  view.rerender(<ReviewedValueDisplay node={node} value={rows} path={['sizes']} pick={pick(parts[5]!.key)} />)
  expect(screen.getAllByRole('rowheader').map(each => each.textContent)).toEqual(['6'])
  fireEvent.click(screen.getByRole('button', { name: 'Show all 7 rows' }))
  expect(screen.getAllByRole('rowheader')).toHaveLength(7)
  // A saved decision remounts the review: the table asked to show all its rows still does, with a cell picked.
  view.unmount()
  render(<ReviewedValueDisplay node={node} value={rows} path={['sizes']} pick={pick(parts[5]!.key)} />)
  expect(screen.getAllByRole('rowheader')).toHaveLength(7)
  // A table opened with no cell picked shows whole.
  cleanup()
  render(<ReviewedValueDisplay node={node} value={rows} path={['other']} pick={pick(null)} />)
  expect(screen.getAllByRole('rowheader')).toHaveLength(7)
})

it('lays out long text as row cards, each with its own row approval and the picked cell decision on the cell\'s label line', () => {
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

it('edits the picked cell in place when it is picked again, and only unpicks one that cannot be edited', () => {
  const sections = { id: 's', name: 'sections', type: 'array', children: [{ id: 'h', name: 'heading', type: 'string' }, { id: 'c', name: 'content', type: 'string' }] } as unknown as SchemaNode
  const rows = [{ heading: 'Methods', content: 'We sampled forty sites along the coast over two seasons.' }]
  const heading: ValuePart = { key: partKey('v1', ['sections', 0, 'heading']), path: ['sections', 0, 'heading'], name: 'sections › #1 › heading', value: 'Methods', link: null, reviewable: true }
  const content: ValuePart = { ...heading, key: partKey('v1', ['sections', 0, 'content']), path: ['sections', 0, 'content'], name: 'sections › #1 › content', value: rows[0]!.content }
  const onPick = vi.fn(), edit = { start: vi.fn(), cancel: vi.fn(), save: vi.fn() }
  const pick = (active: boolean, cell = heading): PartPick => ({ valueId: 'v1', selected: heading.key, onPick,
    parts: new Map([cell, content].map(each => [each.key, each])), review: { open: true, onApproval: vi.fn(), edit: { ...edit, active } } })
  const view = render(<ReviewedValueDisplay node={sections} value={rows} path={['sections']} pick={pick(false)} />)
  const cell = screen.getByRole('button', { name: 'sections › #1 › heading: Methods, to check' })
  // Approve and Edit stand on the line of the cell's label, in the cell's own definition.
  expect(screen.getByRole('group', { name: 'Decision for sections › #1 › heading' }).closest('dd')).toBe(cell.closest('dd'))
  fireEvent.click(cell)
  expect(edit.start).toHaveBeenCalledOnce()
  expect(onPick).not.toHaveBeenCalled()
  view.rerender(<ReviewedValueDisplay node={sections} value={rows} path={['sections']} pick={pick(true)} />)
  // The editor takes the cell's place; Save and Cancel take the decision's.
  const input = screen.getByRole('textbox', { name: 'Reviewed value' })
  expect((input as HTMLInputElement).value).toBe('Methods')
  expect(screen.queryByRole('button', { name: /sections › #1 › heading/ })).toBeNull()
  expect(within(screen.getByRole('group', { name: 'Decision for sections › #1 › heading' })).getAllByRole('button').map(button => button.textContent)).toEqual(['Save', 'Cancel'])
  fireEvent.change(input, { target: { value: 'Method' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(edit.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: heading.path }), 'Method')
  // An approved cell is undone before it is edited: picking it again only unpicks it.
  view.rerender(<ReviewedValueDisplay node={sections} value={rows} path={['sections']} pick={pick(false, { ...heading, approved: true })} />)
  fireEvent.click(screen.getByRole('button', { name: 'sections › #1 › heading: Methods, approved' }))
  expect(onPick).toHaveBeenCalledExactlyOnceWith(null)
  expect(edit.start).toHaveBeenCalledOnce()
})

it('shows a cell approved meanwhile as approved, never its retained editor, until the approval is undone', () => {
  const onApproval = vi.fn(), edit = { active: true, draft: 43, start: vi.fn(), cancel: vi.fn(), save: vi.fn() }
  render(<ReviewedValueDisplay node={node} value={value} path={['sizes']} pick={{ valueId: 'v1', selected: inexact.key, onPick: vi.fn(),
    review: { open: true, onApproval, edit }, parts: new Map([exact, { ...inexact, approved: true }, unlinked, empty].map(each => [each.key, each])) }} />)
  const decision = within(screen.getByRole('group', { name: 'Decision for sizes › #1 › week12' }))
  expect(decision.queryByRole('button', { name: /^Save/ })).toBeNull()
  expect(screen.queryByRole('spinbutton', { name: 'Reviewed value' })).toBeNull()
  fireEvent.click(decision.getByRole('button', { name: 'Undo approval' }))
  expect(onApproval).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ path: inexact.path })], false)
})
