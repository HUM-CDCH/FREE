// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { decodeParsedDocument } from 'extraction/parsed-document'
import rawDocument from './assets/parsed_document.v2.json'
import type { ProjectExtractionsResponse } from './batchApi'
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

it('uses only the injected batch reader and discards late results after a project switch', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const pending = new Map<string, (response: ProjectExtractionsResponse) => void>()
  const listProjectExtractions = vi.fn<(id: string, signal?: AbortSignal) => Promise<ProjectExtractionsResponse>>(
    id => new Promise(resolve => pending.set(id, resolve)),
  )
  const api = { listProjectExtractions }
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
