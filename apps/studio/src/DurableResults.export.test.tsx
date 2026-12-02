// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState, type ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { DurableResults } from './DurableResults'
import { createDurableReader } from './durableReader'
import { createSelectionChannel } from './selectionChannel'
import { createCellDrafts } from './cellDrafts'
import { durableRequest, readDurable, readDurableHistory, readValues } from './durableExtractionApi'
import { downloadDurableExport } from './durableExport'
import type { ExtractionAttempt } from '../shared/extraction.contract'

vi.mock('./durableExtractionApi', () => ({
  durableRequest: vi.fn(), readDurable: vi.fn(), readDurableHistory: vi.fn(),
  readValues: vi.fn(), durableRoot: (id: string) => `/api/extractions/${id}/durable`,
}))
vi.mock('./durableExport', () => ({ downloadDurableExport: vi.fn() }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

/** Results with the workspace's reader of its attempt (the real reader over the mocked reads) and its channel. */
function Results(props: Omit<ComponentProps<typeof DurableResults>, 'reader' | 'selection' | 'drafts'>) {
  const [reader] = useState(() => createDurableReader(props.attempt!))
  const [selection] = useState(createSelectionChannel)
  const [drafts] = useState(createCellDrafts)
  useEffect(() => () => reader.dispose(), [reader])
  return <DurableResults {...props} reader={reader} selection={selection} drafts={drafts} />
}

const title = { id: 'title', recordId: 'record', fieldId: 'title', path: ['records', 0, 'title'], selectionId: 'selection', schemaRevisionId: 'schema',
  node: { id: 'title', name: 'title', type: 'string' }, modelValue: 'Grave 8', evidence: [], links: [], grounding: 'ungrounded', processing: 'saved', lineage: [], correction: null, historicalCorrection: null }
const finds = { ...title, id: 'finds', fieldId: 'finds', path: ['records', 0, 'finds'], node: { id: 'finds', name: 'finds', type: 'array', children: [{ id: 'name', name: 'name', type: 'string' }] }, modelValue: [{ name: 'Nadel' }] }

function renderResults(values: unknown[] = [title, finds], toCheck = values.length) {
  const page = { snapshotVersion: 1, feedbackVersion: 0, status: 'PAUSED', finalization: null,
    reviewCounts: { required: values.length, toCheck, approved: values.length - toCheck, edited: 0, rejected: 0 },
    values, total: values.length, next: null, coverage: {} }
  const state = { extractionId: 'extraction', projectId: 'project', status: 'PAUSED', strategy: 'CATALOG',
    controlVersion: 1, snapshotVersion: 1, feedbackVersion: 0,
    selection: { id: 'selection', ordinal: 1, schemaTree: { schemaNodes: [title.node, finds.node] }, resolved: {} },
    pendingSelection: null, counts: { saved: values.length, inFlight: 0 }, records: null, reading: [] }
  vi.mocked(readDurable).mockResolvedValue({ state, page } as never)
  vi.mocked(durableRequest).mockResolvedValue([])
  return render(<Results attempt={{ extractionId: 'extraction', strategy: 'CATALOG' } as ExtractionAttempt}
    document={null} currentSchema={null} sourceDocumentName="Beretning.pdf" onEvidence={() => {}} />)
}

async function openOptions() {
  fireEvent.click(await screen.findByRole('button', { name: 'More result actions' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Export…' }))
  return screen.getByRole('dialog', { name: 'Export options' })
}

it.each(['a', 'r', 'e', 'j', 'k', 'z'])('the export dialog owns %s instead of changing the open review', async key => {
  renderResults()
  fireEvent.click(await screen.findByRole('button', { name: 'Review one by one' }))
  await openOptions()
  const excel = screen.getByRole('button', { name: 'Excel workbook' })
  excel.focus()
  fireEvent.keyDown(excel, { key })
  expect(durableRequest).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: 'Export options' })).toBeVisible()
  fireEvent.keyDown(excel, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Export options' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Leave one-by-one review, back to the list' })).toBeVisible()
})

it('Escape closes the export dialog while preserving an unsaved review edit', async () => {
  renderResults([title])
  fireEvent.click(await screen.findByRole('button', { name: 'Review one by one' }))
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Reviewed value' }), { target: { value: 'Keep this draft' } })
  await openOptions()
  const excel = screen.getByRole('button', { name: 'Excel workbook' })
  excel.focus()
  fireEvent.keyDown(excel, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Export options' })).not.toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'Reviewed value' })).toHaveValue('Keep this draft')
  expect(durableRequest).not.toHaveBeenCalled()
})

it.each([['Excel workbook', 'Excel', 'xlsx'], ['CSV file', 'CSV', 'csv']] as const)('builds the %s export from the shown results with the chosen rows, never reading history', async (button, label, format) => {
  let finishDownload!: () => void
  vi.mocked(downloadDurableExport).mockImplementation(() => new Promise(resolve => { finishDownload = resolve }))
  renderResults()
  await openOptions()
  expect(screen.getByRole('combobox', { name: 'One row per' })).toHaveDisplayValue('Each record')
  fireEvent.change(screen.getByRole('combobox', { name: 'One row per' }), { target: { value: 'finds' } })
  fireEvent.change(screen.getByRole('combobox', { name: 'Other lists in each row' }), { target: { value: 'omit' } })
  fireEvent.click(screen.getByRole('button', { name: button }))
  expect(screen.queryByRole('dialog', { name: 'Export options' })).not.toBeInTheDocument()
  await waitFor(() => expect(downloadDurableExport).toHaveBeenCalledOnce())
  expect(downloadDurableExport).toHaveBeenCalledWith(
    expect.objectContaining({ page: expect.objectContaining({ snapshotVersion: 1, values: [title, finds] }), state: expect.objectContaining({ extractionId: 'extraction' }) }),
    format, { rowsRepresent: 'finds', otherRepeatedFields: 'omit' }, 'Beretning.pdf', expect.any(AbortSignal))
  expect(vi.mocked(downloadDurableExport).mock.calls[0]![0]).not.toHaveProperty('history')
  expect(readDurableHistory).not.toHaveBeenCalled()
  expect(screen.getByRole('status', { name: 'Export progress' })).toHaveTextContent(`Preparing ${label} export of results 1…`)
  fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toBeDisabled()
  await act(async () => finishDownload())
  expect(screen.getByRole('status', { name: 'Export progress' })).toHaveTextContent('Download started')
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toBeEnabled()
  expect(readDurableHistory).not.toHaveBeenCalled()
})

it('keeps the chosen options for the next export and starts one download per choice', async () => {
  vi.mocked(downloadDurableExport).mockResolvedValue(undefined)
  renderResults()
  await openOptions()
  fireEvent.change(screen.getByRole('combobox', { name: 'One row per' }), { target: { value: 'finds' } })
  fireEvent.click(screen.getByRole('button', { name: 'CSV file' }))
  await waitFor(() => expect(screen.getByRole('status', { name: 'Export progress' })).toHaveTextContent('Download started'))
  await openOptions()
  expect(screen.getByRole('combobox', { name: 'One row per' })).toHaveDisplayValue('Each item in “finds”')
  fireEvent.click(screen.getByRole('button', { name: 'Excel workbook' }))
  await waitFor(() => expect(downloadDurableExport).toHaveBeenCalledTimes(2))
  expect(vi.mocked(downloadDurableExport).mock.calls.map(call => [call[1], call[2].rowsRepresent])).toEqual([['csv', 'finds'], ['xlsx', 'finds']])
})

it('keeps an interrupted export visible across result reads and lets the researcher retry', async () => {
  vi.mocked(downloadDurableExport).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(undefined)
  renderResults()
  await openOptions()
  fireEvent.click(screen.getByRole('button', { name: 'Excel workbook' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/export.*connection.*try again/i)
  const calls = vi.mocked(readDurable).mock.calls.length
  fireEvent.focus(window)
  await waitFor(() => expect(readDurable).toHaveBeenCalledTimes(calls + 1))
  expect(screen.getByRole('alert')).toHaveTextContent(/export.*connection.*try again/i)
  await openOptions()
  fireEvent.click(screen.getByRole('button', { name: 'Excel workbook' }))
  await waitFor(() => expect(downloadDurableExport).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  expect(readDurableHistory).not.toHaveBeenCalled()
})

it('cancels the export when the researcher leaves its results', async () => {
  let finishDownload!: () => void
  vi.mocked(downloadDurableExport).mockImplementation(() => new Promise(resolve => { finishDownload = resolve }))
  const view = renderResults()
  await openOptions()
  fireEvent.click(screen.getByRole('button', { name: 'CSV file' }))
  await waitFor(() => expect(downloadDurableExport).toHaveBeenCalledOnce())
  const signal = vi.mocked(downloadDurableExport).mock.calls[0]![4]!
  expect(signal.aborted).toBe(false)
  view.unmount()
  expect(signal.aborted).toBe(true)
  await act(async () => finishDownload())
})

it('offers no export while nothing is saved yet', async () => {
  renderResults([])
  fireEvent.click(await screen.findByRole('button', { name: 'More result actions' }))
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toBeDisabled()
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toHaveAttribute('title', 'Nothing saved to export yet')
})

it('exports nothing while a cell save is ahead of the results read, then the page the refresh read', async () => {
  vi.mocked(downloadDurableExport).mockResolvedValue(undefined)
  renderResults([finds])
  const path = ['records', 0, 'finds', 0, 'name']
  const saved = { snapshotVersion: 1, feedbackVersion: 1, status: 'PAUSED', finalization: null,
    reviewCounts: { required: 1, toCheck: 0, approved: 1, edited: 0, rejected: 0 },
    values: [{ ...finds, approvedCells: [path], reviewRevision: 1 }], total: 1, next: null, coverage: {} }
  vi.mocked(durableRequest).mockImplementation((async (_url: string, body?: unknown) => body !== undefined
    ? { id: 'cell', revision: 1, feedbackVersion: 1, included: false } : saved) as never)
  fireEvent.click(await screen.findByRole('button', { name: /^To check finds › #1 › name/i }))
  const first = await (vi.mocked(readDurable).mock.results[0]!.value as Promise<{ state: Record<string, unknown> }>)
  let land!: (read: unknown) => void
  vi.mocked(readDurable).mockReturnValueOnce(new Promise(resolve => { land = resolve }) as never)
  fireEvent.click(within(screen.getByRole('group', { name: 'Decision for finds › #1 › name' })).getByRole('button', { name: 'Approve' }))
  await screen.findByRole('button', { name: 'finds › #1 › name: Nadel, approved' })
  // The cell shows approved beside the Decision Version and counts of the earlier read: no file is made of that page.
  fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
  await act(async () => land({ state: { ...first.state, feedbackVersion: 1 }, page: saved }))
  await openOptions()
  fireEvent.click(screen.getByRole('button', { name: 'Excel workbook' }))
  await waitFor(() => expect(downloadDurableExport).toHaveBeenCalledOnce())
  expect(vi.mocked(downloadDurableExport).mock.calls[0]![0].page).toMatchObject({ feedbackVersion: 1,
    reviewCounts: { approved: 1, toCheck: 0 }, values: [{ approvedCells: [path] }] })
  expect(readValues).not.toHaveBeenCalled()
})

it('waits for the results read after a cell save whose own re-read failed', async () => {
  renderResults([finds])
  const path = ['records', 0, 'finds', 0, 'name']
  const saved = { snapshotVersion: 1, feedbackVersion: 1, status: 'PAUSED', finalization: null,
    reviewCounts: { required: 1, toCheck: 0, approved: 1, edited: 0, rejected: 0 },
    values: [{ ...finds, approvedCells: [path], reviewRevision: 1 }], total: 1, next: null, coverage: {} }
  vi.mocked(durableRequest).mockImplementation((async (_url: string, body?: unknown) => {
    if (body === undefined) throw new TypeError('Failed to fetch')
    return { id: 'cell', revision: 1, feedbackVersion: 1, included: false }
  }) as never)
  fireEvent.click(await screen.findByRole('button', { name: /^To check finds › #1 › name/i }))
  const first = await (vi.mocked(readDurable).mock.results[0]!.value as Promise<{ state: Record<string, unknown> }>)
  let land!: (read: unknown) => void
  vi.mocked(readDurable).mockReturnValueOnce(new Promise(resolve => { land = resolve }) as never)
  fireEvent.click(within(screen.getByRole('group', { name: 'Decision for finds › #1 › name' })).getByRole('button', { name: 'Approve' }))
  // The server took the approval; only reading the value again failed. The page shown is from before it.
  await screen.findByRole('button', { name: 'Reload saved cells' })
  fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toHaveAttribute('title', 'Saving your decision…')
  await act(async () => land({ state: { ...first.state, feedbackVersion: 1 }, page: saved }))
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toBeEnabled()
  // The review shows the approval the read brought, without the reload.
  expect(screen.getByRole('button', { name: 'finds › #1 › name: Nadel, approved' })).toBeVisible()
})

it('waits for the results read after a whole-value decision too, for Export and Mark as reviewed', async () => {
  const approved = { ...title, correction: { revision: 1, decision: { action: 'APPROVED', value: 'Grave 8', included: false, evidence: [] } } }
  // Everything is checked: the read offers both actions.
  renderResults([approved], 0)
  fireEvent.click(within(await screen.findByRole('region', { name: 'Record 1, all checked' })).getByRole('button', { expanded: false }))
  fireEvent.click(screen.getByRole('button', { name: /^Approved title/ }))
  expect(screen.getByRole('button', { name: 'Mark as reviewed' })).toBeVisible()
  const first = await (vi.mocked(readDurable).mock.results[0]!.value as Promise<{ state: Record<string, unknown>; page: Record<string, unknown> }>)
  vi.mocked(durableRequest).mockImplementation((async (url: string, body?: unknown) => body !== undefined
    ? { id: 'undo', revision: 2, feedbackVersion: 1, included: false } : url.endsWith('/history') ? { corrections: [] } : []) as never)
  let land!: (read: unknown) => void
  vi.mocked(readDurable).mockReturnValueOnce(new Promise(resolve => { land = resolve }) as never)
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  // The undo is saved and not in the read shown: its counts still say everything is checked.
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark as reviewed' })).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'More result actions' }))
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toHaveAttribute('title', 'Saving your decision…')
  await act(async () => land({ state: { ...first.state, feedbackVersion: 1 }, page: { ...first.page, feedbackVersion: 1, values: [{ ...title, reviewRevision: 2 }],
    reviewCounts: { required: 1, toCheck: 1, approved: 0, edited: 0, rejected: 0 } } }))
  expect(screen.getByRole('menuitem', { name: 'Export…' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Mark as reviewed' })).toBeNull()
})
