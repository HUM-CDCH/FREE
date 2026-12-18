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
import { useDisplayedReview } from './useRailReview'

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
