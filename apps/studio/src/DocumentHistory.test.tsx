// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentHistory as History } from '../shared/documentHistory.contract'
import DocumentHistory from './DocumentHistory'
import { readDocumentHistory } from './durableExtractionApi'

vi.mock('./durableExtractionApi', () => ({ readDocumentHistory: vi.fn() }))
afterEach(() => { cleanup(); vi.clearAllMocks() })

const ids = ['51000000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000003']
const revision = (n: number) => ({ schemaRevisionId: `52000000-0000-4000-8000-00000000000${n}`, revisionNumber: n })
const extraction = (id: string, overrides: Partial<History['extractions'][number]> = {}): History['extractions'][number] => ({
  extractionId: id, createdAt: '2026-10-28T10:00:00.000Z', status: 'COMPLETED', strategy: 'CATALOG', batchExtractionId: null,
  sourceRevisionNumber: 2, currentSource: true, schemaRevisions: [revision(5)], pendingSchemaRevision: null, finalizations: [], ...overrides,
})
const history: History = { truncated: false, extractions: [
  extraction(ids[0]!, { status: 'RUNNING', schemaRevisions: [revision(5)], pendingSchemaRevision: revision(6) }),
  extraction(ids[1]!, { batchExtractionId: '53000000-0000-4000-8000-000000000001', schemaRevisions: [revision(4), revision(5)],
    finalizations: [{ snapshotVersion: 3, feedbackVersion: 7, createdAt: '2026-10-29T09:00:00.000Z' }] }),
  extraction(ids[2]!, { currentSource: false, sourceRevisionNumber: 1, schemaRevisions: [revision(3)] }),
] }
const props = {
  projectContextId: '50000000-0000-4000-8000-000000000001', sourceDocumentId: '50000000-0000-4000-8000-000000000002',
  visible: true, refreshKey: 'a', shown: { extractionId: ids[1]!, cut: null }, currentSchemaRevision: revision(7),
}

describe('document History', () => {
  it('uses the last displayed id to open older runs without inventing a latest result or a missing template', async () => {
    const onOpen = vi.fn()
    const first = { truncated: true, extractions: history.extractions.slice(0, 2) }
    vi.mocked(readDocumentHistory).mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ truncated: false, extractions: [extraction(ids[2]!, { schemaRevisions: [
        { ...revision(1), templateName: 'Article' }, { ...revision(1), templateName: 'Catalog' },
      ] })] })
      .mockResolvedValueOnce(first)
    render(<DocumentHistory {...props} onOpen={onOpen} />)
    const older = await screen.findByRole('button', { name: 'Older extractions' })
    expect(screen.queryByText(/Not run yet/)).not.toBeInTheDocument()
    fireEvent.click(older)
    const open = await screen.findByRole('button', { name: /^Open Extraction of / })
    expect(screen.getByText('Page 2')).toHaveFocus()
    expect(open).toHaveAccessibleName(/Article rev 1 · Catalog rev 1/)
    expect(readDocumentHistory).toHaveBeenLastCalledWith(props.projectContextId, props.sourceDocumentId, expect.any(AbortSignal), ids[1])
    expect(screen.queryByText(/Not run yet|Latest/)).not.toBeInTheDocument()
    fireEvent.click(open)
    expect(onOpen).toHaveBeenCalledWith(ids[2])
    fireEvent.click(screen.getByRole('button', { name: 'Newer extractions' }))
    expect(await screen.findByRole('button', { name: 'Older extractions' })).toBeVisible()
    expect(screen.getByText('Page 1')).toHaveFocus()
    expect(readDocumentHistory).toHaveBeenLastCalledWith(props.projectContextId, props.sourceDocumentId, expect.any(AbortSignal))
  })

  it('lists each Extraction with its tags, template revisions and finalized reviews, and opens one or its review', async () => {
    vi.mocked(readDocumentHistory).mockResolvedValue(history)
    const onOpen = vi.fn()
    render(<DocumentHistory {...props} onOpen={onOpen} />)
    const rows = within(await screen.findByRole('list', { name: 'Extractions of this document' })).getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent(/Latest.*Running · many records · template rev 5 · rev 6 pending/)
    expect(rows[1]).toHaveTextContent(/Batch.*Completed · many records · template revs 4, 5.*Review finalized.*results 3/)
    expect(rows[1]).toHaveAttribute('aria-current', 'true')
    expect(within(rows[1]!).getByText('Shown')).toBeVisible()
    expect(rows[2]).toHaveTextContent(/Earlier source text \(rev 1\).*template rev 3/)
    expect(rows[0]).not.toHaveTextContent('Earlier source text')
    // The current revision is the Project's, used by none of them.
    expect(screen.getByText(/Not run yet with the current template revision \(rev 7, shared across the Project\)/)).toBeVisible()
    fireEvent.click(within(rows[0]!).getByRole('button', { name: /^Open Extraction of / }))
    expect(onOpen).toHaveBeenLastCalledWith(ids[0])
    expect(rows[1]).toHaveTextContent('results 3 · decisions 7')
    fireEvent.click(within(rows[1]!).getByRole('button', { name: /^Open the review finalized .*results 3, decisions 7$/ }))
    expect(onOpen).toHaveBeenLastCalledWith(ids[1], { snapshotVersion: 3, feedbackVersion: 7 })
    expect(screen.queryByText(/Showing the newest/)).not.toBeInTheDocument()
  })

  it('marks a shown finalized review, says when older Extractions are not listed, and stays quiet about a used current revision', async () => {
    vi.mocked(readDocumentHistory).mockResolvedValue({ ...history, truncated: true })
    render(<DocumentHistory {...props} shown={{ extractionId: ids[1]!, cut: { snapshotVersion: 3, feedbackVersion: 7 } }}
      currentSchemaRevision={revision(5)} onOpen={vi.fn()} />)
    const rows = within(await screen.findByRole('list', { name: 'Extractions of this document' })).getAllByRole('listitem')
    expect(rows[1]).not.toHaveAttribute('aria-current')
    expect(within(rows[1]!).getByRole('button', { name: /^Open Extraction of / })).toBeVisible()
    expect(within(rows[1]!).getByText(/Review finalized/).parentElement).toHaveAttribute('aria-current', 'true')
    expect(screen.getByText('Showing the newest 3 Extractions.')).toBeVisible()
    expect(screen.queryByText(/Not run yet/)).not.toBeInTheDocument()
  })

  it('reads only while shown, again when told to, and reports a failed read', async () => {
    vi.mocked(readDocumentHistory).mockResolvedValue(history)
    const view = render(<DocumentHistory {...props} visible={false} onOpen={vi.fn()} />)
    expect(readDocumentHistory).not.toHaveBeenCalled()
    view.rerender(<DocumentHistory {...props} onOpen={vi.fn()} />)
    await screen.findByRole('list', { name: 'Extractions of this document' })
    expect(readDocumentHistory).toHaveBeenCalledWith(props.projectContextId, props.sourceDocumentId, expect.any(AbortSignal))
    vi.mocked(readDocumentHistory).mockRejectedValue(new Error('Stored research state could not be read.'))
    view.rerender(<DocumentHistory {...props} refreshKey="b" onOpen={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Stored research state could not be read.')
    expect(readDocumentHistory).toHaveBeenCalledTimes(2)
  })

  it('says when the document has no Extractions, and ignores a read answered after it was left', async () => {
    const late = Promise.withResolvers<History>()
    vi.mocked(readDocumentHistory).mockReturnValueOnce(late.promise).mockResolvedValueOnce({ truncated: false, extractions: [] })
    const view = render(<DocumentHistory {...props} onOpen={vi.fn()} />)
    view.rerender(<DocumentHistory {...props} refreshKey="b" onOpen={vi.fn()} />)
    expect(await screen.findByText('No Extractions of this document yet.')).toBeVisible()
    late.resolve(history)
    await late.promise
    expect(screen.getByText('No Extractions of this document yet.')).toBeVisible()
  })

  it('does not offer Compare on FAILED Extractions', async () => {
    vi.mocked(readDocumentHistory).mockResolvedValue({
      truncated: false,
      extractions: [
        extraction(ids[0]!, { status: 'COMPLETED' }),
        extraction(ids[1]!, { status: 'FAILED' }),
        extraction(ids[2]!, { status: 'COMPLETED' }),
      ],
    })
    const onCompare = vi.fn()
    render(<DocumentHistory {...props} shown={{ extractionId: ids[0]!, cut: null }} onOpen={vi.fn()} onCompare={onCompare} />)

    const rows = within(await screen.findByRole('list', { name: 'Extractions of this document' })).getAllByRole('listitem')
    expect(within(rows[1]!).queryByRole('button', { name: /Compare/ })).not.toBeInTheDocument()
    expect(within(rows[1]!).getByRole('button', { name: /^Open Extraction of / })).toBeVisible()
    const compareThird = within(rows[2]!).getByRole('button', { name: /^Compare Extraction of / })
    fireEvent.click(compareThird)
    expect(onCompare).toHaveBeenCalledExactlyOnceWith({ extractionId: ids[2] })
  })

  it('clears stale entries and reloads DocumentHistory on window focus after a cross-tab cascade schema delete (R28-8)', async () => {
    const initial: History = {
      truncated: false,
      extractions: [
        extraction(ids[0]!, { schemaRevisions: [revision(1)] }),
        extraction(ids[1]!, { schemaRevisions: [revision(2)] }),
      ],
    }
    const refreshed = Promise.withResolvers<History>()
    vi.mocked(readDocumentHistory)
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(refreshed.promise)
    render(
      <DocumentHistory
        {...props}
        shown={{ extractionId: ids[0]!, cut: null }}
        onOpen={vi.fn()}
        onCompare={vi.fn()}
      />,
    )
    expect(
      within(await screen.findByRole('list', { name: 'Extractions of this document' })).getAllByRole('listitem'),
    ).toHaveLength(2)

    // Returning from another tab where template B was force-deleted (cascading ids[1]) must clear
    // stale Open/Compare actions immediately while the replacement read is pending.
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.queryByRole('list', { name: 'Extractions of this document' })).not.toBeInTheDocument()
    expect(screen.getByText('Loading…')).toBeVisible()
    expect(readDocumentHistory).toHaveBeenCalledTimes(2)

    await act(async () => {
      refreshed.resolve({
        truncated: false,
        extractions: [extraction(ids[0]!, { schemaRevisions: [revision(1)] })],
      })
      await refreshed.promise
    })
    const updatedRows = within(await screen.findByRole('list', { name: 'Extractions of this document' })).getAllByRole('listitem')
    expect(updatedRows).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^Compare Extraction of / })).not.toBeInTheDocument()
  })

  it('rejects a stale in-flight history response resolving before React commits focus invalidation (R29-9)', async () => {
    const initialDeferred = Promise.withResolvers<History>()
    const replacementDeferred = Promise.withResolvers<History>()
    const signals: AbortSignal[] = []
    vi.mocked(readDocumentHistory)
      .mockImplementationOnce((_p, _d, signal) => {
        if (signal) signals.push(signal)
        return initialDeferred.promise
      })
      .mockImplementationOnce((_p, _d, signal) => {
        if (signal) signals.push(signal)
        return replacementDeferred.promise
      })
    render(
      <DocumentHistory
        {...props}
        shown={{ extractionId: ids[0]!, cut: null }}
        onOpen={vi.fn()}
        onCompare={vi.fn()}
      />,
    )
    expect(readDocumentHistory).toHaveBeenCalledTimes(1)
    expect(signals[0]?.aborted).toBe(false)

    // Fire focus invalidation AND resolve the stale first request inside the same synchronous turn
    // (before React commits passive effect cleanup) while the replacement request stays pending.
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      expect(signals[0]?.aborted).toBe(true)
      initialDeferred.resolve({
        truncated: false,
        extractions: [
          extraction(ids[0]!, { schemaRevisions: [revision(1)] }),
          extraction(ids[1]!, { schemaRevisions: [revision(2)] }),
        ],
      })
      await initialDeferred.promise
    })

    expect(readDocumentHistory).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('list', { name: 'Extractions of this document' })).not.toBeInTheDocument()
    expect(screen.getByText('Loading…')).toBeVisible()

    // Resolving the replacement request renders only the surviving extraction.
    await act(async () => {
      replacementDeferred.resolve({
        truncated: false,
        extractions: [extraction(ids[0]!, { schemaRevisions: [revision(1)] })],
      })
      await replacementDeferred.promise
    })
    expect(
      within(await screen.findByRole('list', { name: 'Extractions of this document' })).getAllByRole('listitem'),
    ).toHaveLength(1)
  })
})
