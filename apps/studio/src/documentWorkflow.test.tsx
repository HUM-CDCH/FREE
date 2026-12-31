// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { decodeParsedDocument } from 'extraction/parsed-document'
import rawDocument from './assets/parsed_document.v2.json'
import type { ProjectExtractionsResponse } from './batchApi'
import { provisionalSummary } from './projectContexts/transport'
import { reviewDocumentRoute } from './durableReviewLinks'
import { createSelectionChannel } from './selectionChannel'
import { findMarkdownEvidence } from './useDocumentEvidence'
import { useProjectExtractions } from './useProjectBatches'
import { shouldResetDisplayedResults, useDisplayedReview } from './useRailReview'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('keeps a trial review in its own round without assigning a standalone extraction to a batch', () => {
  const target = { sourceDocumentId: 'document', extractionId: 'member', batchExtractionId: 'pilot' }
  expect(reviewDocumentRoute('project', target)).toEqual({
    kind: 'document', projectContextId: 'project', sourceDocumentId: 'document', extractionId: 'member',
    fromBatchExtractionId: 'pilot',
  })
  expect(reviewDocumentRoute('project', { ...target, batchExtractionId: null }).fromBatchExtractionId).toBeUndefined()
})

it('keeps focus on returning to live within Results but resets for external navigation and Back', () => {
  const cut = { snapshotVersion: 1, feedbackVersion: 0 }
  const live = { extractionId: 'a', snapshotVersion: 2, feedbackVersion: 3, readOnly: false, historical: false }
  const { result, rerender } = renderHook((linked: boolean) => useDisplayedReview({
    extractionId: 'a', initialCut: linked ? cut : null, readOnly: false,
  }), { initialProps: true })
  const first = result.current
  act(() => first.handleDisplayedCut(live))
  rerender(false)
  expect(result.current.resultsKey).toBe(first.resultsKey)
  rerender(true)
  expect(result.current.resultsKey).not.toBe(first.resultsKey)
  act(() => first.handleDisplayedCut(live))
  expect(result.current.shownReadOnly).toBe(true)
  const back = result.current
  act(() => back.handleDisplayedCut({ ...live, pinnedCut: true }))
  rerender(false)
  expect(result.current.resultsKey).not.toBe(back.resultsKey)
})

it('rejects late callbacks from a previous visit to the same decision cut, then returns to live', () => {
  const onLive = vi.fn()
  const initialCut = { snapshotVersion: 4, feedbackVersion: 0 }
  const live = { extractionId: 'a', snapshotVersion: 4, feedbackVersion: 2, readOnly: false, historical: false }
  const { result, rerender } = renderHook((nonce: number) => useDisplayedReview({
    extractionId: 'a', initialCut, readOnly: false, nonce, onLive,
  }), { initialProps: 0 })
  const stale = result.current.handleDisplayedCut
  expect(result.current.shownReadOnly).toBe(true)
  act(() => stale({ ...live, historical: true, readOnly: true, feedbackVersion: 1 }))
  expect(result.current.shownCut).toEqual({ snapshotVersion: 4, feedbackVersion: 1 })
  rerender(1)
  act(() => stale(live))
  expect(result.current.shownCut).toEqual(initialCut)
  expect(result.current.shownReadOnly).toBe(true)
  expect(onLive).not.toHaveBeenCalled()
  act(() => result.current.handleDisplayedCut(live))
  expect(onLive).toHaveBeenCalledExactlyOnceWith(live)
  expect(result.current.shownCut).toBeNull()
  expect(result.current.shownReadOnly).toBe(false)
})

it('resets Results when opening an explicit pinned historical cut over an editable intermediate snapshot with identical versions (R30-7)', () => {
  const editableIntermediate = {
    extractionId: 'a',
    snapshotVersion: 2,
    feedbackVersion: 4,
    readOnly: false,
    historical: false,
    pinnedCut: true,
  }
  // Same numeric snapshotVersion (2) and feedbackVersion (4), unchanged route cut key,
  // but current Results is editable (`historical: false`) while requestedCut is an explicit historical cut -> MUST reset!
  expect(
    shouldResetDisplayedResults({
      targetExtractionId: 'a',
      shownExtractionId: 'a',
      requestedCut: { snapshotVersion: 2, feedbackVersion: 4 },
      shownCut: { snapshotVersion: 2, feedbackVersion: 4 },
      localHistoricalCutReadOnly: false,
      activeDisplayedCut: editableIntermediate,
      latestSnapshotVersion: 2,
    }),
  ).toBe(true)
  // Already displaying the read-only historical cut (`historical: true, readOnly: true`) -> no reset needed.
  expect(
    shouldResetDisplayedResults({
      targetExtractionId: 'a',
      shownExtractionId: 'a',
      requestedCut: { snapshotVersion: 2, feedbackVersion: 4 },
      shownCut: { snapshotVersion: 2, feedbackVersion: 4 },
      localHistoricalCutReadOnly: true,
      activeDisplayedCut: { ...editableIntermediate, readOnly: true, historical: true },
      latestSnapshotVersion: 2,
    }),
  ).toBe(false)
})

it('preserves shownCut for editable intermediate pinned snapshots without forcing readOnly (R28-6)', () => {
  const onLive = vi.fn()
  const { result } = renderHook(() => useDisplayedReview({
    extractionId: 'a', initialCut: null, readOnly: false, nonce: 0, onLive,
  }))
  // User opened snapshot 1 from History without pinning a historical feedback version:
  // Results is editable (`readOnly: false, historical: false`) while holding `pinnedCut: true`.
  act(() => result.current.handleDisplayedCut({
    extractionId: 'a',
    snapshotVersion: 1,
    feedbackVersion: 3,
    readOnly: false,
    historical: false,
    pinnedCut: true,
  }))
  expect(result.current.shownCut).toEqual({ snapshotVersion: 1, feedbackVersion: 3 })
  expect(result.current.shownReadOnly).toBe(false)
  expect(onLive).not.toHaveBeenCalled()
  // Returning to live unpinned results drops `shownCut` back to null.
  act(() => result.current.handleDisplayedCut({
    extractionId: 'a',
    snapshotVersion: 2,
    feedbackVersion: 3,
    readOnly: false,
    historical: false,
    pinnedCut: false,
  }))
  expect(result.current.shownCut).toBeNull()
  expect(result.current.shownReadOnly).toBe(false)
})

it('resets Results when opening an explicit pinned historical cut over an editable intermediate snapshot with identical versions (R30-7)', () => {
  const editableIntermediate = {
    extractionId: 'a',
    snapshotVersion: 2,
    feedbackVersion: 4,
    readOnly: false,
    historical: false,
    pinnedCut: true,
  }
  // Same numeric snapshotVersion (2) and feedbackVersion (4), unchanged route cut key,
  // but current Results is editable (`historical: false`) while requestedCut is an explicit historical cut -> MUST reset!
  expect(
    shouldResetDisplayedResults({
      targetExtractionId: 'a',
      shownExtractionId: 'a',
      requestedCut: { snapshotVersion: 2, feedbackVersion: 4 },
      shownCut: { snapshotVersion: 2, feedbackVersion: 4 },
      localHistoricalCutReadOnly: false,
      activeDisplayedCut: editableIntermediate,
      latestSnapshotVersion: 2,
    }),
  ).toBe(true)
  // Already displaying the read-only historical cut (`historical: true, readOnly: true`) -> no reset needed.
  expect(
    shouldResetDisplayedResults({
      targetExtractionId: 'a',
      shownExtractionId: 'a',
      requestedCut: { snapshotVersion: 2, feedbackVersion: 4 },
      shownCut: { snapshotVersion: 2, feedbackVersion: 4 },
      localHistoricalCutReadOnly: true,
      activeDisplayedCut: { ...editableIntermediate, readOnly: true, historical: true },
      latestSnapshotVersion: 2,
    }),
  ).toBe(false)
})

it('follows a Markdown span under a different anchor and ignores unrelated marks', () => {
  const selection = createSelectionChannel()
  const anchor = decodeParsedDocument(rawDocument).evidence_index.anchors[0]!
  const container = document.createElement('div')
  const link = { resultPath: ['records', 0, 'amount'], evidenceAnchorId: anchor.anchor_id, precision: 'segment' as const,
    targetSpans: [{ segment: 'p1_s1', start: 5, end: 9 }] }
  container.innerHTML = `<span data-evidence-anchor-id="other" data-text-spans='["p1_s1:1:3"]'></span>`
  expect(findMarkdownEvidence(container, selection, anchor, link)).toBeUndefined()
  container.innerHTML += `<span data-evidence-anchor-id="cell" data-text-spans='["p1_s1:5:9"]'></span>`
  expect(findMarkdownEvidence(container, selection, anchor, link)).toBe(container.lastElementChild)
})

const guideBatch = (id: string, template = 'active'): ProjectExtractionsResponse['batchExtractions'][number] => ({
  batchExtractionId: id, projectContextId: 'project', extractionSchemaId: template, schemaRevisionId: 'revision',
  schemaRevisionNumber: 1, extractionSchemaName: 'Places', strategy: 'ARTICLE', trial: true,
  executionStatus: 'RUNNING', createdAt: '2026-03-01T10:00:00Z',
  members: [{ sourceDocumentId: 'document', sourceRepresentationRevisionId: 'source', extractionId: id,
    executionStatus: 'RUNNING', completed: false, reviewable: false, currentReview: null, missingCount: 0 }],
})

it('keeps the opened round in the guide beyond page one, without racing a second selection', async () => {
  const page = Array.from({ length: 50 }, (_, i) => guideBatch(String(i)))
  const late = Promise.withResolvers<typeof page>()
  const readBatchHistory = vi.fn(async (_id: string, query: { batchExtractionId: string } | { beforeBatchExtractionId: string }, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    return 'batchExtractionId' in query && query.batchExtractionId === 'late' ? late.promise : [guideBatch('opened')]
  })
  const api = {
    listProjectExtractions: async () => ({ batchExtractions: page, latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [] }),
    readBatchHistory,
  }
  const { result, rerender } = renderHook((pinnedBatchId: string) => useProjectExtractions({
    api, projectContextId: 'project', revision: 'r1', runningBatch: true, pinnedBatchId,
  }), { initialProps: 'late' })
  await waitFor(() => expect(readBatchHistory).toHaveBeenCalledTimes(1))
  rerender('opened')
  expect(readBatchHistory.mock.calls[0]?.[2]?.aborted).toBe(true)
  await waitFor(() => expect(result.current?.batchExtractions.at(-1)?.batchExtractionId).toBe('opened'))
  await act(async () => late.resolve([guideBatch('late')]))
  expect(result.current?.batchExtractions).toEqual([...page, guideBatch('opened')])
  expect(readBatchHistory.mock.calls.map(call => call[1])).toEqual([{ batchExtractionId: 'late' }, { batchExtractionId: 'opened' }])
  rerender('0')
  await waitFor(() => expect(result.current?.batchExtractions).toEqual(page))
  expect(readBatchHistory).toHaveBeenCalledTimes(2)
})

it('finds an active template outside the first page without pulling unrelated batches into the guide', async () => {
  const page = Array.from({ length: 50 }, (_, i) => guideBatch(String(i), 'other'))
  const readBatchHistory = vi.fn(async () => [guideBatch('old', 'other'), guideBatch('wanted')])
  const api = {
    listProjectExtractions: async () => ({ batchExtractions: page, latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [] }),
    readBatchHistory,
  }
  const { result } = renderHook(() => useProjectExtractions({
    api, projectContextId: 'project', revision: 'r1', runningBatch: true, extractionSchemaId: 'active',
  }))
  await waitFor(() => expect(result.current?.batchExtractions).toEqual([...page, guideBatch('wanted')]))
  expect(readBatchHistory).toHaveBeenCalledWith('project', { beforeBatchExtractionId: '49' }, expect.any(AbortSignal))
})

it.each([true, false])('keeps the first paused fallback while looking past page one for work on an older server (%s)', async working => {
  const running = guideBatch('running')
  const paused = { ...guideBatch('paused'), members: running.members.map(m => ({ ...m, executionStatus: 'PAUSED' as const })) }
  const first = Array.from({ length: 50 }, (_, i) => guideBatch(String(i), 'other'))
  const second = [paused, ...first.slice(1).map(b => ({ ...b, batchExtractionId: 'next-' + b.batchExtractionId }))]
  const api = {
    listProjectExtractions: async () => ({ batchExtractions: first, latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [] }),
    readBatchHistory: vi.fn().mockResolvedValueOnce(second).mockResolvedValueOnce(working ? [running] : []),
  }
  const { result } = renderHook(() => useProjectExtractions({
    api, projectContextId: 'project', revision: 'r1', runningBatch: true, extractionSchemaId: 'active',
  }))
  await waitFor(() => expect(result.current).not.toBeNull())
  expect(api.readBatchHistory).toHaveBeenCalledTimes(2)
  expect(result.current?.batchExtractions).toEqual([...first, working ? running : paused])
})

it('does not expose a previously pinned batch to another document while its page loads', async () => {
  const page = Array.from({ length: 50 }, (_, i) => guideBatch(String(i), 'other'))
  const next = Promise.withResolvers<typeof page>()
  const api = {
    listProjectExtractions: async () => ({ batchExtractions: page, latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [] }),
    readBatchHistory: vi.fn().mockResolvedValueOnce([guideBatch('linked')]).mockReturnValue(next.promise),
  }
  const { result, rerender } = renderHook((pinnedBatchId: string | null) => useProjectExtractions({
    api, projectContextId: 'project', revision: 'r1', runningBatch: true, extractionSchemaId: 'active', pinnedBatchId,
  }), { initialProps: 'linked' as string | null })
  await waitFor(() => expect(result.current?.batchExtractions.at(-1)?.batchExtractionId).toBe('linked'))
  rerender(null)
  expect(result.current).toBeNull()
  await act(async () => next.resolve([guideBatch('active')]))
  expect(result.current?.batchExtractions).toEqual([...page, guideBatch('active')])
})

it.each(['id', 'legacy count'])('rejects a stale unpinned read across admissions even if the new list fails (%s)', async by => {
  const prior = Promise.withResolvers<ProjectExtractionsResponse>()
  const api = {
    listProjectExtractions: vi.fn().mockReturnValueOnce(prior.promise).mockRejectedValue(new Error('offline')),
    readBatchHistory: vi.fn(),
  }
  const first = { ...provisionalSummary('2026-03-01T10:00:00Z', 2), extractionCount: 2,
    runningBatch: { memberCount: 2, completedMemberCount: 0, batchExtractionId: by === 'id' ? 'old' : undefined } }
  const { result, rerender } = renderHook((revision: typeof first) => useProjectExtractions({
    api, projectContextId: 'project', extractionSchemaId: 'active', runningBatch: true, revision,
  }), { initialProps: first })
  const before = api.listProjectExtractions.mock.calls[0]![1] as AbortSignal
  // A new round can start or pause before it has any results to count.
  rerender(by === 'id' ? { ...first, runningBatch: { ...first.runningBatch, batchExtractionId: 'new' } }
    : { ...first, extractionCount: 4 })
  expect(before.aborted).toBe(true)
  await act(async () => prior.resolve({
    batchExtractions: [guideBatch('old')], latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [],
  }))
  expect(api.listProjectExtractions).toHaveBeenCalledTimes(2)
  expect(result.current).toBeNull()
})

it.each(['absent', 'first', 'second'])('recovers a completed pilot awaiting review beyond page one with an empty result %s', async emptyAt => {
  const page = Array.from({ length: 50 }, (_, i) => guideBatch(String(i), 'other'))
  const batch = guideBatch('pilot')
  const pilot = { ...batch, executionStatus: 'COMPLETED' as const, members: batch.members.map(member => ({
    ...member, completed: true, executionStatus: 'COMPLETED' as const, reviewable: true,
  })) }
  const entry = {
    sourceDocumentId: 'document', extractionId: 'pilot', schemaRevisionId: 'revision', batchExtractionId: 'pilot',
    sourceRepresentationRevisionId: 'source', createdAt: pilot.createdAt, completed: true, review: null,
  }
  const empty = { ...pilot, batchExtractionId: 'empty', members: pilot.members.map(member => ({
    ...member, sourceDocumentId: 'another', extractionId: 'empty', reviewable: false,
  })) }
  const emptyEntry = { ...entry, sourceDocumentId: 'another', extractionId: 'empty', batchExtractionId: 'empty' }
  if (emptyAt === 'first') page[0] = empty
  const readBatchHistory = vi.fn(async (_id: string, query: { batchExtractionId: string } | { beforeBatchExtractionId: string }) =>
    'batchExtractionId' in query ? [pilot] : [empty, ...Array.from({ length: 49 }, (_, i) => guideBatch('more' + i, 'other'))])
  const entries = emptyAt === 'absent' ? [entry] : [emptyEntry, entry]
  const api = {
    listProjectExtractions: async () => ({ batchExtractions: page, reviewedExtractions: [], newestExtractionIds: entries.map(e => e.extractionId),
      latestExtractions: [{ ...entry, extractionId: 'past', batchExtractionId: 'past' }, ...entries] }),
    readBatchHistory,
  }
  const revision = { ...provisionalSummary(pilot.createdAt, 3), phase: 'pilot' as const, currentSchemaRevisionId: 'revision',
    extractedSourceDocumentCount: 1, extractionCount: 2 }
  const { result, rerender } = renderHook((extractionSchemaId: string) => useProjectExtractions({
    api, projectContextId: 'project', runningBatch: false, extractionSchemaId, revision,
  }), { initialProps: 'active' })
  await waitFor(() => expect(result.current).not.toBeNull())
  expect(result.current?.batchExtractions.at(-1)?.batchExtractionId).toBe('pilot')
  expect(readBatchHistory).toHaveBeenCalledWith('project', { batchExtractionId: 'pilot' }, expect.any(AbortSignal))
  if (emptyAt === 'second') expect(readBatchHistory).toHaveBeenCalledWith(
    'project', { beforeBatchExtractionId: '49' }, expect.any(AbortSignal))
  rerender('different')
  await waitFor(() => expect(result.current?.batchExtractions).toEqual(page))
})
it.each(['FAILED', 'STOPPED'] as const)('finds a %s pilot with saved values absent from completed results', async executionStatus => {
  const page = Array.from({ length: 50 }, (_, i) => guideBatch(String(i), 'other'))
  const batch = guideBatch('partial')
  // The round is settled when every member has finished, including failures and stops.
  const partial = { ...batch, executionStatus: 'COMPLETED' as const, members: batch.members.map(member => ({
    ...member, executionStatus, completed: false, reviewable: true,
  })) }
  const api = {
    listProjectExtractions: async () => ({ batchExtractions: page, reviewedExtractions: [], latestExtractions: [],
      newestExtractionIds: ['partial'] }),
    readBatchHistory: vi.fn(async () => [partial]),
  }
  const revision = { ...provisionalSummary(partial.createdAt, 3), phase: 'pilot' as const, currentSchemaRevisionId: 'revision' }
  const { result } = renderHook(() => useProjectExtractions({
    api, projectContextId: 'project', revision, runningBatch: false, extractionSchemaId: 'active',
  }))
  await waitFor(() => expect(result.current).not.toBeNull())
  expect(result.current?.batchExtractions.at(-1)?.batchExtractionId).toBe('partial')
  expect(api.readBatchHistory).toHaveBeenCalledWith('project', { beforeBatchExtractionId: '49' }, expect.any(AbortSignal))
})


it('finishes a slow page read across poll ticks and coalesces repeated summary changes', async () => {
  vi.useFakeTimers()
  try {
    const page = Array.from({ length: 50 }, (_, i) => guideBatch(String(i), 'other'))
    const delay = () => new Promise(resolve => setTimeout(resolve, 2200))
    const api = {
      listProjectExtractions: vi.fn(async () => {
        await delay()
        return { batchExtractions: page, latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [] }
      }),
      readBatchHistory: vi.fn(async () => { await delay(); return [guideBatch('wanted')] }),
    }
    const { result, rerender, unmount } = renderHook((revision: string) => useProjectExtractions({
      api, projectContextId: 'project', revision, runningBatch: true, pinnedBatchId: 'wanted',
    }), { initialProps: 'r1' })
    await act(async () => { await vi.advanceTimersByTimeAsync(2300) })
    rerender('r2')
    rerender('r3')
    await act(async () => { await vi.advanceTimersByTimeAsync(2200) })
    expect(result.current?.batchExtractions.at(-1)?.batchExtractionId).toBe('wanted')
    expect(api.listProjectExtractions).toHaveBeenCalledTimes(2)
    expect(api.readBatchHistory).toHaveBeenCalledTimes(1)
    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(8000) })
    expect(api.readBatchHistory).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it('uses only the injected batch reader and discards late results after a project switch', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const pending = new Map<string, (response: ProjectExtractionsResponse) => void>()
  const listProjectExtractions = vi.fn<(id: string, signal?: AbortSignal) => Promise<ProjectExtractionsResponse>>(
    id => new Promise(resolve => pending.set(id, resolve)),
  )
  const api = { listProjectExtractions, readBatchHistory: vi.fn() }
  const { result, rerender } = renderHook((projectContextId: string) => useProjectExtractions({
    api: projectContextId === 'no-api' ? null : api, projectContextId, revision: 'r1', runningBatch: false,
  }), { initialProps: 'first' })
  rerender('second')
  expect(listProjectExtractions.mock.calls[0]?.[1]?.aborted).toBe(true)
  const empty = { batchExtractions: [], latestExtractions: [], reviewedExtractions: [], newestExtractionIds: [] }
  await act(async () => pending.get('second')!({ ...empty, newestExtractionIds: ['current'] }))
  await act(async () => pending.get('first')!({ ...empty, newestExtractionIds: ['stale'] }))
  expect(result.current?.newestExtractionIds).toEqual(['current'])
  rerender('no-api')
  expect(result.current).toBeNull()
  expect(listProjectExtractions).toHaveBeenCalledTimes(2)
  expect(fetch).not.toHaveBeenCalled()
})
