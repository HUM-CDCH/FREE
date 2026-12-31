// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { BatchCompareProjectionResponse, BatchCompareProjectionsResponse } from '../../shared/batchCompare.contract'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import { clearComparePageCache } from '../comparePageCache'
import * as compareExport from '../compareExport'
import * as durableApi from '../durableExtractionApi'
import * as schemaRevisionsApi from '../schemaRevisions'
import * as batchExtractionsApi from './batchExtractions'
import { diffBatchExtractions } from '../batchComparison'
import BatchCompareScreen, { type BatchCompareScreenProps } from './BatchCompareScreen'
import type { BatchComparePair } from './loadBatchComparison'
import { BatchCompareCoordinator } from './BatchCompareCoordinator'

beforeEach(() => {
  clearComparePageCache()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  clearComparePageCache()
})

type SavedValue = DurablePage['values'][number]

function makeValue(
  fieldId: string,
  name: string,
  modelValue: unknown,
  processingOrOverrides: 'saved' | 'absent' | Partial<SavedValue> = 'saved',
): SavedValue {
  const overrides = typeof processingOrOverrides === 'string' ? { processing: processingOrOverrides } : processingOrOverrides
  const processing = overrides.processing ?? 'saved'
  return {
    id: `v-${fieldId}`,
    recordId: 'rec-0',
    fieldId,
    path: ['document', name],
    selectionId: 'sel',
    schemaRevisionId: 'rev',
    node: { id: fieldId, name, type: 'string' } as SchemaNode,
    modelValue,
    evidence: [],
    links: [],
    grounding: processing === 'saved' ? 'grounded' : 'ungrounded',
    processing,
    lineage: [],
    correction: null,
    historicalCorrection: null,
    correctionCompatibility: 'compatible',
    ...overrides,
  } as unknown as SavedValue
}

function makePage(extractionId: string, schemaRevisionId: string, values: SavedValue[]): DurablePage {
  const alignedValues = values.map((value) =>
    value.schemaRevisionId === 'rev' ? { ...value, schemaRevisionId } : value,
  )
  return {
    extractionId,
    snapshotVersion: 1,
    feedbackVersion: 0,
    finalization: null,
    review: null,
    status: 'COMPLETED',
    reviewCounts: { required: alignedValues.length, toCheck: alignedValues.length, approved: 0, edited: 0, rejected: 0 },
    values: alignedValues,
    total: alignedValues.length,
    next: null,
    coverage: null,
    schemaRevisionId,
    schemaRevisions: [],
  } as unknown as DurablePage
}

function makeBatch(id: string, revId: string, revNum: number, createdAt: string, docIds: string[]): BatchExtraction {
  return {
    batchExtractionId: id,
    projectContextId: 'proj-1',
    schemaRevisionId: revId,
    extractionSchemaId: 'schema-1',
    extractionSchemaName: 'Pamphlets',
    schemaRevisionNumber: revNum,
    strategy: 'ARTICLE',
    executionStatus: 'COMPLETED',
    createdAt,
    trial: true,
    members: docIds.map((docId) => ({
      extractionId: `${id}-${docId}`,
      sourceDocumentId: docId,
      sourceRepresentationRevisionId: `src-${docId}`,
      executionStatus: 'COMPLETED',
      completed: true,
      reviewable: true,
      missingCount: 0,
      currentReview: null,
    })),
  }
}

const schema3: SchemaRevision = {
  schemaRevisionId: 'rev-3',
  extractionSchemaId: 'schema-1',
  revisionNumber: 3,
  origin: 'researcher-edit',
  createdAt: '2026-12-01T10:00:00Z',
  stabilisedAt: null,
  recordDescription: 'Pamphlet',
  recordScope: 'document',
  schemaNodes: [{ id: 'f-author', name: 'author', type: 'string' }],
}

const schema5: SchemaRevision = {
  schemaRevisionId: 'rev-5',
  extractionSchemaId: 'schema-1',
  revisionNumber: 5,
  origin: 'researcher-edit',
  createdAt: '2026-12-05T10:00:00Z',
  stabilisedAt: null,
  recordDescription: 'Pamphlet',
  recordScope: 'document',
  schemaNodes: [
    { id: 'f-author', name: 'author', type: 'string' },
    { id: 'f-shelf', name: 'shelfmark', type: 'string' },
  ],
}

function BatchCompareView({
  preloadedPages,
  preloadedRevisions,
  ...props
}: BatchCompareScreenProps & {
  preloadedPages?: ReadonlyMap<string, DurablePage>
  preloadedRevisions?: ReadonlyMap<string, SchemaRevision>
}) {
  const load = preloadedPages || preloadedRevisions ? async (pair: BatchComparePair) => {
    const { baseline, target, documentName } = pair
    const comparison = (basis: 'model' | 'reviewed') => diffBatchExtractions({
      baseline, target, documentName, basis,
      baselinePages: preloadedPages ?? new Map(), targetPages: preloadedPages ?? new Map(),
      baselineSchema: preloadedRevisions?.get(baseline.schemaRevisionId) ?? null,
      targetSchema: preloadedRevisions?.get(target.schemaRevisionId) ?? null,
      revisionsById: preloadedRevisions ?? null,
    })
    return { model: comparison('model'), reviewed: comparison('reviewed') }
  } : undefined
  return <BatchCompareScreen {...props} load={load} />
}

describe('BatchCompareView', () => {
  it('does not present an explicitly selected all-failed batch as unchanged', async () => {
    const baseline = makeBatch('earlier', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1', 'doc-2'])
    baseline.members[0]!.missingCount = 7
    const latest = makeBatch('failed', 'rev-3', 3, '2026-12-06T10:00:00Z', ['doc-1', 'doc-2'])
    latest.members = latest.members.map((member) => ({
      ...member, executionStatus: 'FAILED', completed: false, reviewable: false,
    }))
    const readHead = vi.spyOn(durableApi, 'readDurableHead')

    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[baseline, latest]}
        initialBaselineId="earlier"
        initialTargetId="failed"
        documentName={(id) => id}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedRevisions={new Map([['rev-3', schema3]])}
      />,
    )

    expect(screen.getByRole('combobox', { name: 'Later round' })).toHaveValue('failed')
    expect(await screen.findAllByText('Later extraction failed.')).toHaveLength(2)
    expect(screen.getByText(/No documents could be compared.*2 unavailable/)).toBeVisible()
    expect(screen.queryByText(/No differences|0 changes|missing values/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Compare/ })).not.toBeInTheDocument()
    expect(readHead).not.toHaveBeenCalled()
  })

  it('counts on each filter button exactly the rows that filter shows, unavailable rows included', async () => {
    const baseline = makeBatch('earlier', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1', 'doc-2'])
    const latest = makeBatch('failed', 'rev-3', 3, '2026-12-06T10:00:00Z', ['doc-1', 'doc-2'])
    latest.members = latest.members.map((member) => ({
      ...member, executionStatus: 'FAILED', completed: false, reviewable: false,
    }))

    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[baseline, latest]}
        initialBaselineId="earlier"
        initialTargetId="failed"
        documentName={(id) => id}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedRevisions={new Map([['rev-3', schema3]])}
      />,
    )

    expect(await screen.findByRole('button', { name: /^Changed/ })).toHaveTextContent('Changed (2)')
    expect(screen.getAllByText('Later extraction failed.')).toHaveLength(2)
    expect(screen.getByRole('button', { name: /^Shared/ })).toHaveTextContent('Shared (2)')
    expect(screen.getByRole('button', { name: /^All/ })).toHaveTextContent('All (2)')
  })

  it('says a document in one round only was extracted only when that run has saved results', async () => {
    const baseline = makeBatch('earlier', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1', 'doc-4'])
    baseline.members[1] = { ...baseline.members[1]!, reviewable: false }
    const target = makeBatch('later', 'rev-3', 3, '2026-12-05T10:00:00Z', ['doc-1', 'doc-2', 'doc-3'])
    target.members[1] = { ...target.members[1]!, executionStatus: 'FAILED', completed: false, reviewable: false }

    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[baseline, target]}
        initialBaselineId="earlier"
        initialTargetId="later"
        documentName={(id) => id}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={new Map([
          ['earlier-doc-1', makePage('earlier-doc-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi')])],
          ['later-doc-1', makePage('later-doc-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi')])],
        ])}
        preloadedRevisions={new Map([['rev-3', schema3]])}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /^All/ }))

    const rowText = (docId: string) => screen.getByRole('rowheader', { name: new RegExp(docId) }).closest('tr')!
    expect(rowText('doc-2')).toHaveTextContent('Only in later round. Its extraction failed.')
    expect(rowText('doc-3')).toHaveTextContent('Extracted only in later round.')
    expect(rowText('doc-4')).toHaveTextContent('Only in earlier round. It has no saved results.')
    expect(screen.getAllByText(/^Extracted only in/)).toHaveLength(1)
  })

  it('defaults to the two comparable batches and strikes only changed references', async () => {
    const baseline = makeBatch('earlier', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1'])
    // The API returns the latest admission first even when the clock moved back.
    const target = makeBatch('later', 'rev-3', 3, '2026-11-30T10:00:00Z', ['doc-1'])
    const latest = makeBatch('failed', 'rev-3', 3, '2026-12-06T10:00:00Z', ['doc-1'])
    latest.members[0]!.executionStatus = 'FAILED'
    latest.members[0]!.reviewable = false
    const unchanged = Array.from({ length: 11 }, (_, i) => `Reference ${i + 1}`)
    const references = (item: string) => ({
      ...makeValue('f-references', 'references', [...unchanged, item]),
      node: { id: 'f-references', name: 'references', type: 'array', itemType: 'string' } as SchemaNode,
    })

    const { container } = render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[latest, target, baseline]}
        documentName={(id) => id}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={new Map([
          ['earlier-doc-1', makePage('earlier-doc-1', 'rev-3', [references('Gone')])],
          ['later-doc-1', makePage('later-doc-1', 'rev-3', [references('New')])],
        ])}
        preloadedRevisions={new Map([['rev-3', schema3]])}
      />,
    )

    expect(screen.getByRole('combobox', { name: 'Earlier round' })).toHaveValue('earlier')
    expect(screen.getByRole('combobox', { name: 'Later round' })).toHaveValue('later')
    expect(await screen.findByText('11 unchanged')).toBeVisible()
    expect([...container.querySelectorAll('del')].map((el) => el.textContent)).toEqual(['Gone'])
    expect(screen.getByText('New')).toBeVisible()
  })

  it('renders batch comparison table and drills into single-document comparison', async () => {
    const b1 = makeBatch('b-1', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1'])
    const b2 = makeBatch('b-2', 'rev-5', 5, '2026-12-05T10:00:00Z', ['doc-1', 'doc-2'])

    const pages = new Map<string, DurablePage>([
      ['b-1-doc-1', makePage('b-1-doc-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi')])],
      ['b-2-doc-1', makePage('b-2-doc-1', 'rev-5', [makeValue('f-author', 'author', 'Giovanni Rossi'), makeValue('f-shelf', 'shelfmark', 'MS 402')])],
      ['b-2-doc-2', makePage('b-2-doc-2', 'rev-5', [makeValue('f-author', 'author', 'A. Manzoni')])],
    ])
    const revisions = new Map([['rev-3', schema3], ['rev-5', schema5]])
    const onCompareDocument = vi.fn()

    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="b-1"
        initialTargetId="b-2"
        documentName={(id) => (id === 'doc-1' ? 'Pamphlet 1842.pdf' : 'Letter 1839.pdf')}
        onBack={() => {}}
        onCompareDocument={onCompareDocument}
        preloadedPages={pages}
        preloadedRevisions={revisions}
      />,
    )

    expect(await screen.findByText('Pamphlet 1842.pdf')).toBeVisible()
    expect(screen.getByText('MS 402')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: /All \(2\)/ }))
    expect(screen.getByText('Letter 1839.pdf')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Compare ↗' }))
    expect(onCompareDocument).toHaveBeenCalledWith('doc-1', 'b-1-doc-1', 'b-2-doc-1', {
      baselineCut: { snapshotVersion: 1, feedbackVersion: 0 },
      targetCut: { snapshotVersion: 1, feedbackVersion: 0 },
      basis: 'model',
    })
  })

  it('settles the fallback once, exposes row failures and checks heads before reusing immutable cuts', async () => {
    const b1: BatchExtraction = {
      ...makeBatch('b-1', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1', 'doc-2']),
      members: makeBatch('b-1', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1', 'doc-2']).members.map((m) => ({
        ...m,
        currentReview: {
          snapshotVersion: 1,
          feedbackVersion: 0,
          createdAt: '2026-12-01T10:05:00Z',
          schemaRevisionId: 'rev-3',
        },
      })),
    }
    const b2 = makeBatch('b-2', 'rev-5', 5, '2026-12-05T10:00:00Z', ['doc-1', 'doc-2'])

    const pages = new Map<string, DurablePage>([
      ['b-1-doc-1', makePage('b-1-doc-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi')])],
      ['b-2-doc-1', makePage('b-2-doc-1', 'rev-5', [makeValue('f-author', 'author', 'Giovanni Rossi')])],
      ['b-1-doc-2', makePage('b-1-doc-2', 'rev-3', [makeValue('f-author', 'author', 'A. Manzoni')])],
      ['b-2-doc-2', makePage('b-2-doc-2', 'rev-5', [makeValue('f-author', 'author', 'Alessandro Manzoni')])],
    ])

    const headVersions = new Map<string, { snapshotVersion: number; feedbackVersion: number }>([
      ['b-1-doc-1', { snapshotVersion: 1, feedbackVersion: 0 }],
      ['b-2-doc-1', { snapshotVersion: 1, feedbackVersion: 0 }],
      ['b-1-doc-2', { snapshotVersion: 1, feedbackVersion: 0 }],
      ['b-2-doc-2', { snapshotVersion: 1, feedbackVersion: 0 }],
    ])

    const doc2TargetDeferred = Promise.withResolvers<DurablePage>()
    let doc2ShouldFail = true

    vi.spyOn(batchExtractionsApi, 'compareBatchExtractions').mockRejectedValue(
      new batchExtractionsApi.BatchRequestError(404, 'not_found', 'API route not found.'),
    )
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, _schema, revId) =>
      revId === 'rev-3' ? schema3 : schema5,
    )
    const readHeadSpy = vi.spyOn(durableApi, 'readDurableHead').mockImplementation(async (extractionId) => {
      const cut = headVersions.get(extractionId) ?? { snapshotVersion: 1, feedbackVersion: 0 }
      return {
        status: 'COMPLETED',
        controlVersion: 1,
        snapshotVersion: cut.snapshotVersion,
        feedbackVersion: cut.feedbackVersion,
      } as unknown as durableApi.DurableState
    })
    const readValuesSpy = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => {
      if (extractionId === 'b-2-doc-2') {
        if (doc2ShouldFail) return doc2TargetDeferred.promise
        return pages.get('b-2-doc-2')!
      }
      return pages.get(extractionId)!
    })

    const { unmount } = render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="b-1"
        initialTargetId="b-2"
        documentName={(id) => (id === 'doc-1' ? 'Pamphlet 1842.pdf' : 'Letter 1839.pdf')}
        onBack={() => {}}
        onCompareDocument={() => {}}
      />,
    )

    // Do not publish or export either basis before all fallback rows settle.
    expect(await screen.findByText(/Loading batch comparison/)).toBeVisible()
    expect(screen.queryByText('Giovanni Rossi')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export comparison' })).toBeDisabled()

    // A settled fallback keeps successful documents and attaches the failure to its row.
    await act(async () => {
      doc2TargetDeferred.reject(new Error('Network cut'))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('Network cut')
    expect(screen.getByText('Pamphlet 1842.pdf')).toBeVisible()

    // Retry loads doc-2 successfully
    doc2ShouldFail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Alessandro Manzoni')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Returning under Strict Mode makes one head request per run and reuses immutable cuts.
    readValuesSpy.mockClear()
    readHeadSpy.mockClear()
    unmount()

    const secondMount = render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="b-1"
        initialTargetId="b-2"
        documentName={(id) => (id === 'doc-1' ? 'Pamphlet 1842.pdf' : 'Letter 1839.pdf')}
        onBack={() => {}}
        onCompareDocument={() => {}}
      />,
      { reactStrictMode: true },
    )

    expect(await screen.findByText('Pamphlet 1842.pdf')).toBeVisible()
    expect(screen.getByText('Alessandro Manzoni')).toBeVisible()
    expect(readHeadSpy.mock.calls.map(([id]) => id).sort()).toEqual([
      'b-1-doc-1', 'b-1-doc-2', 'b-2-doc-1', 'b-2-doc-2',
    ])
    expect(readValuesSpy).not.toHaveBeenCalled()

    // If a member's head advances (e.g. post-finalization edit or Resume/Retry), cache must NOT serve stale values
    secondMount.unmount()
    readValuesSpy.mockClear()
    headVersions.set('b-2-doc-1', { snapshotVersion: 1, feedbackVersion: 1 })
    pages.set('b-2-doc-1', {
      ...makePage('b-2-doc-1', 'rev-5', [makeValue('f-author', 'author', 'Giovanni Battista Rossi')]),
      snapshotVersion: 1,
      feedbackVersion: 1,
    } as unknown as DurablePage)

    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="b-1"
        initialTargetId="b-2"
        documentName={(id) => (id === 'doc-1' ? 'Pamphlet 1842.pdf' : 'Letter 1839.pdf')}
        onBack={() => {}}
        onCompareDocument={() => {}}
      />,
    )

    expect(await screen.findByText('Giovanni Battista Rossi')).toBeVisible()
    expect(readValuesSpy).toHaveBeenCalledTimes(1)
    expect(readValuesSpy).toHaveBeenCalledWith(
      'b-2-doc-1',
      { snapshotVersion: 1, feedbackVersion: 1 },
      expect.any(AbortSignal),
    )
  })

  it('freezes running batch snapshots until manual Refresh is clicked', async () => {
    const b1 = makeBatch('b-1', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1'])
    const b2Running: BatchExtraction = {
      ...makeBatch('b-2', 'rev-5', 5, '2026-12-05T10:00:00Z', ['doc-1', 'doc-2']),
      executionStatus: 'RUNNING',
      members: [
        {
          extractionId: 'b-2-doc-1',
          sourceDocumentId: 'doc-1',
          sourceRepresentationRevisionId: 'src-doc-1',
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
        {
          extractionId: 'b-2-doc-2',
          sourceDocumentId: 'doc-2',
          sourceRepresentationRevisionId: 'src-doc-2',
          executionStatus: 'RUNNING',
          completed: false,
          reviewable: false,
          missingCount: 0,
          currentReview: null,
        },
      ],
    }
    const b1WithDoc2 = makeBatch('b-1', 'rev-3', 3, '2026-12-01T10:00:00Z', ['doc-1', 'doc-2'])
    const b2Completed = makeBatch('b-2', 'rev-5', 5, '2026-12-05T10:00:00Z', ['doc-1', 'doc-2'])

    vi.spyOn(batchExtractionsApi, 'compareBatchExtractions').mockRejectedValue(
      new batchExtractionsApi.BatchRequestError(404, 'not_found', 'API route not found.'),
    )
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, _schema, revId) =>
      revId === 'rev-3' ? schema3 : schema5,
    )
    let targetDoc1Text = 'Giovanni Rossi'
    let targetFeedback = 0
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation(async () => ({
      status: 'COMPLETED',
      controlVersion: 1,
      snapshotVersion: 1,
      feedbackVersion: targetFeedback,
    } as unknown as durableApi.DurableState))
    const readValuesSpy = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => {
      if (extractionId === 'b-1-doc-1') return makePage('b-1-doc-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi')])
      if (extractionId === 'b-2-doc-1') return {
        ...makePage('b-2-doc-1', 'rev-5', [makeValue('f-author', 'author', targetDoc1Text)]),
        feedbackVersion: targetFeedback,
      }
      if (extractionId === 'b-1-doc-2') return makePage('b-1-doc-2', 'rev-3', [makeValue('f-author', 'author', 'A. Manzoni')])
      return makePage('b-2-doc-2', 'rev-5', [makeValue('f-author', 'author', 'Alessandro Manzoni')])
    })

    const { rerender } = render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1WithDoc2, b2Running]}
        initialBaselineId="b-1"
        initialTargetId="b-2"
        documentName={(id) => (id === 'doc-1' ? 'Pamphlet 1842.pdf' : 'Letter 1839.pdf')}
        onBack={() => {}}
        onCompareDocument={() => {}}
      />,
    )

    expect(screen.getByText(/Later round is still running/)).toBeVisible()
    expect(await screen.findByText('Giovanni Rossi')).toBeVisible()

    // Polling updates batches prop: frozen snapshot must not re-fetch or churn
    readValuesSpy.mockClear()
    targetDoc1Text = 'Giovanni Battista Rossi'
    targetFeedback = 1
    rerender(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1WithDoc2, b2Completed]}
        initialBaselineId="b-1"
        initialTargetId="b-2"
        documentName={(id) => (id === 'doc-1' ? 'Pamphlet 1842.pdf' : 'Letter 1839.pdf')}
        onBack={() => {}}
        onCompareDocument={() => {}}
      />,
    )

    expect(readValuesSpy).not.toHaveBeenCalled()
    expect(screen.queryByText('Alessandro Manzoni')).not.toBeInTheDocument()

    // Manual Refresh adopts the updated snapshot and reads its new cut
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.getByText('Alessandro Manzoni')).toBeVisible())
    expect(screen.getByText('Giovanni Battista Rossi')).toBeVisible()
    expect(b1.members).toHaveLength(1)
  })

  it('uses the server batch projection endpoint for 55+ docs, supports basis switching, Retry, Refresh, and Export', async () => {
    const docIds = Array.from({ length: 55 }, (_, i) => `51000000-0000-4000-8001-${String(i + 1).padStart(12, '0')}`)
    const b1 = makeBatch('51000000-0000-4000-8007-000000000011', 'rev-3', 3, '2026-12-01T10:00:00Z', docIds)
    const b2: BatchExtraction = {
      ...makeBatch('51000000-0000-4000-8007-000000000012', 'rev-5', 5, '2026-12-05T10:00:00Z', docIds),
      executionStatus: 'RUNNING',
    }

    const makeProjection = (basis: 'model' | 'reviewed', authorVal: string): BatchCompareProjectionResponse => ({
      baselineBatchId: b1.batchExtractionId,
      targetBatchId: b2.batchExtractionId,
      basis,
      baselineSchema: schema3,
      targetSchema: schema5,
      columns: [
        { fieldId: 'f-author', name: 'author', displayName: 'author', document: true, schemaChangeKind: null },
        { fieldId: 'f-shelf', name: 'shelfmark', displayName: 'shelfmark', document: true, schemaChangeKind: 'added' },
      ],
      rows: docIds.map((docId, idx) => ({
        sourceDocumentId: docId,
        name: `Document ${idx + 1}.pdf`,
        alignment: 'shared' as const,
        baselineExtractionId: `${b1.batchExtractionId}-${docId}`,
        targetExtractionId: `${b2.batchExtractionId}-${docId}`,
        baselineSnapshotVersion: 1,
        baselineFeedbackVersion: 0,
        targetSnapshotVersion: 1,
        targetFeedbackVersion: 1,
        cells: {
          'f-author': {
            fieldId: 'f-author',
            status: idx === 0 ? 'changed' : 'unchanged',
            baselineSummary: 'G. Rossi',
            targetSummary: idx === 0 ? authorVal : 'G. Rossi',
            changedRecords: idx === 0 ? 1 : 0,
            totalRecords: 1,
            compositeEntries: null,
          },
          'f-shelf': {
            fieldId: 'f-shelf',
            status: 'added',
            baselineSummary: '—',
            targetSummary: 'MS 402',
            changedRecords: 1,
            totalRecords: 1,
            compositeEntries: null,
          },
        },
        changedCount: idx === 0 ? 2 : 1,
        missingBaseline: 0,
        missingTarget: 0,
        recordsBaseline: 1,
        recordsTarget: 1,
      })),
      stats: {
        sharedDocs: 55,
        unavailableDocs: 0,
        onlyBaselineDocs: 0,
        onlyTargetDocs: 0,
        changedDocs: 55,
        changedValues: 56,
        missingBaseline: 0,
        missingTarget: 0,
        recordsBaseline: 55,
        recordsTarget: 55,
      },
      generatedAt: '2026-12-10T00:00:00.000Z',
    })

    let failFirst = true
    const compareSpy = vi.spyOn(batchExtractionsApi, 'compareBatchExtractions').mockImplementation(async () => {
      if (failFirst) {
        failFirst = false
        throw new Error('Projection timed out')
      }
      return { model: makeProjection('model', 'Giovanni Rossi'), reviewed: makeProjection('reviewed', 'Edited Giovanni') }
    })
    const readHeadSpy = vi.spyOn(durableApi, 'readDurableHead')
    const downloadSpy = vi.spyOn(compareExport, 'downloadBatchCompareExport').mockResolvedValue(undefined)

    render(
      <StrictMode>
        <BatchCompareView
          projectContextId="51000000-0000-4000-8000-000000000001"
          batches={[b1, b2]}
          initialBaselineId={b1.batchExtractionId}
          initialTargetId={b2.batchExtractionId}
          documentName={(id) => `Doc ${id.slice(-2)}.pdf`}
          onBack={() => {}}
          onCompareDocument={() => {}}
        />
      </StrictMode>,
    )

    // Initial server error renders alert + Retry without falling back to 200 per-member requests
    expect(await screen.findByRole('alert')).toHaveTextContent('Projection timed out')
    expect(screen.getByRole('button', { name: 'Export comparison' })).toBeDisabled()
    expect(readHeadSpy).not.toHaveBeenCalled()

    // Retry loads 55-doc projection cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Giovanni Rossi')).toBeVisible()
    expect(screen.getByText(/55 shared documents compared/)).toBeVisible()
    expect(readHeadSpy).not.toHaveBeenCalled()

    // Both bases come from the same projection request
    fireEvent.click(screen.getByRole('button', { name: 'With your edits' }))
    expect(await screen.findByText('Edited Giovanni')).toBeVisible()
    expect(compareSpy).toHaveBeenCalledTimes(2)

    // Export button opens CompareExportDialog and triggers XLSX export
    fireEvent.click(screen.getByRole('button', { name: 'Export comparison' }))
    expect(screen.getByRole('heading', { name: 'Export batch comparison' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Excel workbook' }))
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledTimes(1))
    expect(downloadSpy.mock.calls[0]![0]).toMatchObject({
      basis: 'reviewed',
      format: 'xlsx',
    })

    // Refresh reloads both modes once; toggling afterwards performs no I/O.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('Edited Giovanni')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Extracted' }))
    expect(screen.getByText('Giovanni Rossi')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'With your edits' }))
    expect(screen.getByText('Edited Giovanni')).toBeVisible()
    expect(compareSpy).toHaveBeenCalledTimes(3)
  }, 15_000)
})

describe('Batch Compare single barrier', () => {
  const docId = '52000000-0000-4000-8001-000000000001'
  const baselineBatch = makeBatch('52000000-0000-4000-8007-000000000011', 'rev-3', 3, '2026-12-01T10:00:00Z', [docId])
  const laterBatch = makeBatch('52000000-0000-4000-8007-000000000012', 'rev-5', 5, '2026-12-05T10:00:00Z', [docId])
  const latestBatch = makeBatch('52000000-0000-4000-8007-000000000013', 'rev-5', 5, '2026-12-06T10:00:00Z', [docId])
  const running = (batch: BatchExtraction): BatchExtraction => ({
    ...batch,
    executionStatus: 'RUNNING',
    members: batch.members.map((member) => ({ ...member, executionStatus: 'RUNNING', completed: false })),
  })

  function projection(
    baseline: BatchExtraction,
    target: BatchExtraction,
    basis: 'model' | 'reviewed',
    author: string,
    feedback = 0,
  ): BatchCompareProjectionResponse {
    return {
      baselineBatchId: baseline.batchExtractionId,
      targetBatchId: target.batchExtractionId,
      basis,
      baselineSchema: schema3,
      targetSchema: schema5,
      columns: [{ fieldId: 'f-author', name: 'author', displayName: 'author', document: true, schemaChangeKind: null }],
      rows: [{
        sourceDocumentId: docId,
        name: 'Document 1.pdf',
        alignment: 'shared',
        baselineExtractionId: baseline.members[0]!.extractionId,
        targetExtractionId: target.members[0]!.extractionId,
        baselineSnapshotVersion: 1,
        baselineFeedbackVersion: feedback,
        targetSnapshotVersion: 1,
        targetFeedbackVersion: feedback,
        cells: {
          'f-author': {
            fieldId: 'f-author',
            status: 'changed',
            baselineSummary: 'G. Rossi',
            targetSummary: author,
            changedRecords: 1,
            totalRecords: 1,
            compositeEntries: null,
          },
        },
        changedCount: 1,
        missingBaseline: 0,
        missingTarget: 0,
        recordsBaseline: 1,
        recordsTarget: 1,
      }],
      stats: {
        sharedDocs: 1,
        unavailableDocs: 0,
        onlyBaselineDocs: 0,
        onlyTargetDocs: 0,
        changedDocs: 1,
        changedValues: 1,
        missingBaseline: 0,
        missingTarget: 0,
        recordsBaseline: 1,
        recordsTarget: 1,
      },
      generatedAt: '2026-12-10T00:00:00.000Z',
    }
  }

  const view = (batches: BatchExtraction[], baselineId: string, targetId: string) => (
    <BatchCompareView
      projectContextId="52000000-0000-4000-8000-000000000001"
      batches={batches}
      initialBaselineId={baselineId}
      initialTargetId={targetId}
      documentName={() => 'Document 1.pdf'}
      onBack={() => {}}
      onCompareDocument={() => {}}
    />
  )

  function projections(
    baseline: BatchExtraction, target: BatchExtraction, original: string, reviewed = original, feedback = 0,
  ): BatchCompareProjectionsResponse {
    return {
      model: projection(baseline, target, 'model', original, feedback),
      reviewed: projection(baseline, target, 'reviewed', reviewed, feedback),
    }
  }

  it('reopens the reviewed comparison with fresh feedback while the extracted value stays unchanged', async () => {
    const compareSpy = vi.spyOn(batchExtractionsApi, 'compareBatchExtractions')
      .mockResolvedValueOnce(projections(baselineBatch, laterBatch, 'Original', 'Reviewed before', 0))
      .mockResolvedValueOnce(projections(baselineBatch, laterBatch, 'Original', 'Edited after leaving', 1))
    const batches = [baselineBatch, laterBatch]
    const first = render(view(batches, baselineBatch.batchExtractionId, laterBatch.batchExtractionId))
    expect(await screen.findByText('Original')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'With your edits' }))
    expect(screen.getByText('Reviewed before')).toBeVisible()
    first.unmount()

    render(view(batches, baselineBatch.batchExtractionId, laterBatch.batchExtractionId))
    expect(await screen.findByText('Original')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'With your edits' }))
    expect(screen.getByText('Edited after leaving')).toBeVisible()
    expect(screen.queryByText('Reviewed before')).not.toBeInTheDocument()
    expect(compareSpy).toHaveBeenCalledTimes(2)
  })

  it('reads again on reopening after a running round completes', async () => {
    const compareSpy = vi.spyOn(batchExtractionsApi, 'compareBatchExtractions')
      .mockResolvedValueOnce(projections(baselineBatch, laterBatch, 'Partial reading'))
      .mockResolvedValueOnce(projections(baselineBatch, laterBatch, 'Complete reading'))
    const first = render(view([baselineBatch, running(laterBatch)], baselineBatch.batchExtractionId, laterBatch.batchExtractionId))
    expect(await screen.findByText('Partial reading')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeVisible()
    first.unmount()

    render(view([baselineBatch, laterBatch], baselineBatch.batchExtractionId, laterBatch.batchExtractionId))
    expect(await screen.findByText('Complete reading')).toBeVisible()
    expect(screen.queryByText('Partial reading')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument()
    expect(compareSpy).toHaveBeenCalledTimes(2)
  })

  it('does not reoffer the old projection or export during a double Swap with both replies pending', async () => {
    const reverse = Promise.withResolvers<BatchCompareProjectionsResponse>()
    const freshForward = Promise.withResolvers<BatchCompareProjectionsResponse>()
    const compareSpy = vi.spyOn(batchExtractionsApi, 'compareBatchExtractions')
      .mockResolvedValueOnce(projections(baselineBatch, laterBatch, 'Old forward'))
      .mockReturnValueOnce(reverse.promise)
      .mockReturnValueOnce(freshForward.promise)
    function Routed() {
      const [[baseline, target], setPair] = useState([baselineBatch.batchExtractionId, laterBatch.batchExtractionId])
      return <BatchCompareScreen
        projectContextId="project"
        batches={[baselineBatch, laterBatch]}
        initialBaselineId={baseline}
        initialTargetId={target}
        documentName={() => 'Document'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        onCompareChange={(earlier, later) => setPair([earlier, later])}
      />
    }
    render(<StrictMode><Routed /></StrictMode>)
    expect(await screen.findByText('Old forward')).toBeVisible()
    const swap = screen.getByRole('button', { name: 'Swap earlier and later batches' })
    fireEvent.click(swap)
    await waitFor(() => expect(compareSpy).toHaveBeenCalledTimes(2))
    fireEvent.click(swap)
    await waitFor(() => expect(compareSpy).toHaveBeenCalledTimes(3))
    expect(compareSpy.mock.calls[1]?.[1]?.aborted).toBe(true)
    expect(screen.queryByText('Old forward')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export comparison' })).toBeDisabled()

    await act(async () => { reverse.resolve(projections(laterBatch, baselineBatch, 'Late reverse')) })
    expect(screen.queryByText('Late reverse')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export comparison' })).toBeDisabled()

    await act(async () => { freshForward.resolve(projections(baselineBatch, laterBatch, 'Fresh forward')) })
    expect(screen.getByText('Fresh forward')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Export comparison' })).toBeEnabled()
  })

  it('discards late fallback errors without replacing the new ready comparison', async () => {
    const delayedHead = Promise.withResolvers<durableApi.DurableState>()
    const readHead = vi.spyOn(durableApi, 'readDurableHead').mockReturnValue(delayedHead.promise)
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockResolvedValue(schema3)
    const compareSpy = vi.spyOn(batchExtractionsApi, 'compareBatchExtractions')
      .mockRejectedValueOnce(new batchExtractionsApi.BatchRequestError(405, null, 'Method not allowed'))
      .mockResolvedValueOnce(projections(baselineBatch, laterBatch, 'New projection'))
    const { rerender } = render(view([baselineBatch, laterBatch, latestBatch], baselineBatch.batchExtractionId, latestBatch.batchExtractionId))
    await waitFor(() => expect(readHead).toHaveBeenCalled())
    rerender(view([baselineBatch, laterBatch, latestBatch], baselineBatch.batchExtractionId, laterBatch.batchExtractionId))
    expect(await screen.findByText('New projection')).toBeVisible()
    await act(async () => { delayedHead.reject(new Error('Old fallback failed')) })
    expect(screen.getByText('New projection')).toBeVisible()
    expect(screen.queryByText(/Old fallback failed/)).not.toBeInTheDocument()
    expect(compareSpy).toHaveBeenCalledTimes(2)
  })

  it('does not treat a named batch 404 as an unsupported projection endpoint', async () => {
    const readHead = vi.spyOn(durableApi, 'readDurableHead')
    vi.spyOn(batchExtractionsApi, 'compareBatchExtractions')
      .mockRejectedValue(new batchExtractionsApi.BatchRequestError(404, 'not_found', 'Batch Extraction was not found.'))
    render(view([baselineBatch, laterBatch], baselineBatch.batchExtractionId, laterBatch.batchExtractionId))
    expect(await screen.findByRole('alert')).toHaveTextContent('Batch Extraction was not found.')
    expect(readHead).not.toHaveBeenCalled()
  })

  it('revokes an already captured ready object when a new read begins', async () => {
    const pending = Promise.withResolvers<ReturnType<BatchCompareCoordinator['getSnapshot']>>()
    const pair = { projectContextId: 'project', baseline: baselineBatch, target: laterBatch, documentName: () => 'Document' }
    const emptyResult = { schemaDiff: null, columns: [], rows: [], stats: projections(baselineBatch, laterBatch, '').model.stats }
    const coordinator = new BatchCompareCoordinator(async () => ({ model: emptyResult, reviewed: emptyResult }))
    const unsubscribe = coordinator.subscribe(() => {
      const result = coordinator.getSnapshot()
      if (result.status === 'ready') pending.resolve(result)
    })
    coordinator.reload(pair)
    const ready = await pending.promise
    if (ready.status !== 'ready') throw new Error('test expected a ready comparison')
    expect(coordinator.isCurrent(ready)).toBe(true)
    coordinator.reload(pair)
    expect(coordinator.isCurrent(ready)).toBe(false)
    unsubscribe()
    coordinator.close()
  })

  it('surfaces mixed producing revisions on same-admission batches and forwards reviewed basis and cuts on Compare ↗', async () => {
    const rev1: SchemaRevision = {
      ...schema3,
      schemaRevisionId: 'rev-1',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' },
        { id: 'f-year', name: 'year', type: 'string', description: 'Raw year' },
      ],
    }
    const rev2: SchemaRevision = {
      ...rev1,
      schemaRevisionId: 'rev-2',
      revisionNumber: 2,
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' },
        { id: 'f-year', name: 'year', type: 'string', description: 'Normalized 4-digit year' },
      ],
    }
    const b1 = makeBatch('b-1', 'rev-1', 1, '2026-12-01T10:00:00Z', ['doc-1'])
    const b2 = makeBatch('b-2', 'rev-1', 1, '2026-12-05T10:00:00Z', ['doc-1'])

    const pages = new Map<string, DurablePage>([
      [
        'b-1-doc-1',
        {
          ...makePage('b-1-doc-1', 'rev-1', [
            makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'rev-1' }),
            makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-1' }),
          ]),
          snapshotVersion: 2,
          feedbackVersion: 1,
        },
      ],
      [
        'b-2-doc-1',
        {
          ...makePage('b-2-doc-1', 'rev-2', [
            makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'rev-1' }),
            makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-2' }),
          ]),
          snapshotVersion: 3,
          feedbackVersion: 4,
        },
      ],
    ])
    const onCompareDocument = vi.fn()

    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="b-1"
        initialTargetId="b-2"
        documentName={() => 'Catalogo 1901.pdf'}
        onBack={() => {}}
        onCompareDocument={onCompareDocument}
        preloadedPages={pages}
        preloadedRevisions={new Map([['rev-1', rev1], ['rev-2', rev2]])}
      />,
    )

    expect(await screen.findByText(/No value differences\. Producing template definitions differ\./)).toBeVisible()
    expect(screen.getByText(/Later batch admitted at rev 1; results produced by rev 1, rev 2\./)).toBeVisible()
    // R6-7: Even though both admission pins match (rev 1 vs rev 1), producing revisions differ (rev 1 -> rev 2),
    // so Template changes action is offered and empty Changed filter qualifies as "No value differences".
    expect(screen.getByRole('button', { name: 'See template changes' })).toBeVisible()
    expect(screen.getByText('No value differences in compared documents')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'With your edits' }))
    fireEvent.click(screen.getByRole('button', { name: /All \(1\)/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Compare ↗' }))
    expect(onCompareDocument).toHaveBeenCalledWith('doc-1', 'b-1-doc-1', 'b-2-doc-1', {
      baselineCut: { snapshotVersion: 2, feedbackVersion: 1 },
      targetCut: { snapshotVersion: 3, feedbackVersion: 4 },
      basis: 'reviewed',
    })
  })

  it('derives batch template changes and column badges from producing revisions instead of admission pins (R6-7)', async () => {
    // Earlier batch admitted under rev-1 adopts rev-2; later batch admitted under rev-2 also produces under rev-2.
    const rev1: SchemaRevision = {
      ...schema3,
      schemaRevisionId: 'rev-1',
      revisionNumber: 1,
      schemaNodes: [{ id: 'f-yr', name: 'year', type: 'string' }],
    }
    const rev2: SchemaRevision = {
      ...rev1,
      schemaRevisionId: 'rev-2',
      revisionNumber: 2,
      schemaNodes: [{ id: 'f-yr', name: 'pub_year', type: 'string' }],
    }
    const b1 = makeBatch('b-1', 'rev-1', 1, '2026-12-01T10:00:00Z', ['doc-1'])
    const b2 = makeBatch('b-2', 'rev-2', 2, '2026-12-05T10:00:00Z', ['doc-1'])
    const pages = new Map<string, DurablePage>([
      ['b-1-doc-1', makePage('b-1-doc-1', 'rev-2', [makeValue('f-yr', 'pub_year', '1900', { schemaRevisionId: 'rev-2', node: rev2.schemaNodes[0]! })])],
      ['b-2-doc-1', makePage('b-2-doc-1', 'rev-2', [makeValue('f-yr', 'pub_year', '1901', { schemaRevisionId: 'rev-2', node: rev2.schemaNodes[0]! })])],
    ])
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="b-1"
        initialTargetId="b-2"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={pages}
        preloadedRevisions={new Map([['rev-1', rev1], ['rev-2', rev2]])}
      />,
    )
    expect(await screen.findByText('1901')).toBeVisible()
    // Producing definitions are identical (both rev-2), so admission rename must NOT show "See template changes" or "· edited"!
    expect(screen.queryByRole('button', { name: 'See template changes' })).not.toBeInTheDocument()
    expect(screen.queryByText(/· edited/)).not.toBeInTheDocument()
  })

  it('scopes column badges to each column’s own producing pairs (R7-3), ignores pure reorder in empty state (R7-4), and shows producing field labels on unreadable cells (R7-5)', async () => {
    // R7-3: R2 renames title -> heading AND edits year instructions; resumed extraction retains title@R1 and produces year@R2.
    const rev1: SchemaRevision = {
      ...schema3,
      schemaRevisionId: 'r7-1',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' },
        { id: 'f-year', name: 'year', type: 'string', description: 'Raw' },
      ],
    }
    const rev2: SchemaRevision = {
      ...rev1,
      schemaRevisionId: 'r7-2',
      revisionNumber: 2,
      schemaNodes: [
        { id: 'f-title', name: 'heading', type: 'string' },
        { id: 'f-year', name: 'year', type: 'string', description: 'Normalized 4-digit' },
      ],
    }
    const b1 = makeBatch('r7-b1', 'r7-1', 1, '2026-12-01T10:00:00Z', ['doc-1'])
    const b2 = makeBatch('r7-b2', 'r7-2', 2, '2026-12-05T10:00:00Z', ['doc-1'])
    const pages = new Map<string, DurablePage>([
      [
        'r7-b1-doc-1',
        makePage('r7-b1-doc-1', 'r7-1', [
          makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'r7-1', node: rev1.schemaNodes[0]! }),
          makeValue('f-year', 'year', '1901', { schemaRevisionId: 'r7-1', node: rev1.schemaNodes[1]! }),
        ]),
      ],
      [
        'r7-b2-doc-1',
        makePage('r7-b2-doc-1', 'r7-2', [
          makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'r7-1', node: rev1.schemaNodes[0]! }),
          makeValue('f-year', 'year', '1902', { schemaRevisionId: 'r7-2', node: rev2.schemaNodes[1]! }),
        ]),
      ],
    ])
    const { unmount } = render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="r7-b1"
        initialTargetId="r7-b2"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={pages}
        preloadedRevisions={new Map([['r7-1', rev1], ['r7-2', rev2]])}
      />,
    )
    expect(await screen.findByText('1902')).toBeVisible()
    // Title column (R1 -> R1) must NOT inherit an `· edited` badge from Year's R1 -> R2 pair!
    const titleHeader = screen.getByRole('columnheader', { name: /title/i })
    const yearHeader = screen.getByRole('columnheader', { name: /year/i })
    expect(titleHeader).not.toHaveTextContent(/edited/i)
    expect(yearHeader).toHaveTextContent(/edited/i)
    unmount()

    // R7-4: Pure sibling reorder with identical values must NOT say "Producing template definitions differ" in empty Changed state!
    const reord1: SchemaRevision = {
      ...rev1,
      schemaRevisionId: 'r7-ord-1',
      schemaNodes: [
        { id: 'f-a', name: 'alpha', type: 'string' },
        { id: 'f-b', name: 'beta', type: 'string' },
      ],
    }
    const reord2: SchemaRevision = {
      ...rev2,
      schemaRevisionId: 'r7-ord-2',
      schemaNodes: [
        { id: 'f-b', name: 'beta', type: 'string' },
        { id: 'f-a', name: 'alpha', type: 'string' },
      ],
    }
    const rb1 = makeBatch('r7-rb1', 'r7-ord-1', 1, '2026-12-01T10:00:00Z', ['doc-1'])
    const rb2 = makeBatch('r7-rb2', 'r7-ord-2', 2, '2026-12-05T10:00:00Z', ['doc-1'])
    const { unmount: unmountReord } = render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[rb1, rb2]}
        initialBaselineId="r7-rb1"
        initialTargetId="r7-rb2"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map([
            [
              'r7-rb1-doc-1',
              makePage('r7-rb1-doc-1', 'r7-ord-1', [
                makeValue('f-a', 'alpha', 'A', { schemaRevisionId: 'r7-ord-1', node: reord1.schemaNodes[0]! }),
                makeValue('f-b', 'beta', 'B', { schemaRevisionId: 'r7-ord-1', node: reord1.schemaNodes[1]! }),
              ]),
            ],
            [
              'r7-rb2-doc-1',
              makePage('r7-rb2-doc-1', 'r7-ord-2', [
                makeValue('f-b', 'beta', 'B', { schemaRevisionId: 'r7-ord-2', node: reord2.schemaNodes[0]! }),
                makeValue('f-a', 'alpha', 'A', { schemaRevisionId: 'r7-ord-2', node: reord2.schemaNodes[1]! }),
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['r7-ord-1', reord1], ['r7-ord-2', reord2]])}
      />,
    )
    expect(await screen.findByText('No value differences in compared documents')).toBeVisible()
    expect(screen.queryByText(/Producing template definitions differ/)).not.toBeInTheDocument()
    unmountReord()

    // R7-5: Unreadable batch cell still displays its producing field label (`Field: title`) when column is `heading`
    const unprocPages = new Map<string, DurablePage>([
      [
        'r7-b1-doc-1',
        makePage('r7-b1-doc-1', 'r7-1', [
          makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'r7-1', node: rev1.schemaNodes[0]! }),
        ]),
      ],
      [
        'r7-b2-doc-1',
        makePage('r7-b2-doc-1', 'r7-2', [
          {
            ...makeValue('f-title', 'heading', null, { schemaRevisionId: 'r7-2', node: rev2.schemaNodes[0]! }),
            processing: 'unprocessed',
          },
        ]),
      ],
    ])
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="r7-b1"
        initialTargetId="r7-b2"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={unprocPages}
        preloadedRevisions={new Map([['r7-1', rev1], ['r7-2', rev2]])}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /All \(1\)/ }))
    expect(await screen.findByText('Not read')).toBeVisible()
    expect(screen.getByText('Field: title')).toBeVisible()
  })

  it('discloses incomplete unreadable coverage in Batch summary and default empty state (R9-5)', async () => {
    const catRev: SchemaRevision = {
      schemaRevisionId: 'r9-5-bcat',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'researcher-edit',
      createdAt: '2026-12-01T10:00:00Z',
      stabilisedAt: null,
      recordDescription: 'Records.',
      recordScope: 'records',
      schemaNodes: [{ id: 'f-yr', name: 'year', type: 'string' }],
    }
    const cb1: BatchExtraction = { ...makeBatch('r95-b1', 'r9-5-bcat', 1, '2026-12-01T10:00:00Z', ['doc-1']), strategy: 'CATALOG' }
    const cb2: BatchExtraction = { ...makeBatch('r95-b2', 'r9-5-bcat', 1, '2026-12-05T10:00:00Z', ['doc-1']), strategy: 'CATALOG' }
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[cb1, cb2]}
        initialBaselineId="r95-b1"
        initialTargetId="r95-b2"
        documentName={() => 'Catalog.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'r95-b1-doc-1',
              makePage('r95-b1-doc-1', 'r9-5-bcat', [
                makeValue('f-yr', 'year', '1900', { id: 'b1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'r9-5-bcat', node: catRev.schemaNodes[0]! }),
                makeValue('f-yr', 'year', '1901', { id: 'b2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'r9-5-bcat', node: catRev.schemaNodes[0]! }),
              ]),
            ],
            [
              'r95-b2-doc-1',
              makePage('r95-b2-doc-1', 'r9-5-bcat', [
                makeValue('f-yr', 'year', '1900', { id: 't1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'r9-5-bcat', node: catRev.schemaNodes[0]! }),
                {
                  ...makeValue('f-yr', 'year', null, { id: 't2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'r9-5-bcat', node: catRev.schemaNodes[0]! }),
                  processing: 'unprocessed',
                },
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['r9-5-bcat', catRev]])}
      />,
    )
    expect(await screen.findByText('No confirmed value differences (comparison incomplete)')).toBeVisible()
    expect(screen.getByText(/1 unreadable cell \(1 doc\)/)).toBeVisible()
    expect(screen.getByText(/1 unreadable cell across 1 document/)).toBeVisible()
    // R11-4: Switching to All shows exact partial unread count (`1 of 2 records not read`) instead of generic `Not read`
    fireEvent.click(screen.getByRole('button', { name: /All \(1\)/ }))
    expect(await screen.findByText('1 of 2 records not read')).toBeVisible()
  })

  it('discloses unread records inside a changed Catalog cell in both grid and summary (R10-4)', async () => {
    const catRev: SchemaRevision = {
      schemaRevisionId: 'r10-4-bcat',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'researcher-edit',
      createdAt: '2026-12-01T10:00:00Z',
      stabilisedAt: null,
      recordDescription: 'Records.',
      recordScope: 'records',
      schemaNodes: [{ id: 'f-yr', name: 'year', type: 'string' }],
    }
    const cb1: BatchExtraction = { ...makeBatch('r104-b1', 'r10-4-bcat', 1, '2026-12-01T10:00:00Z', ['doc-1']), strategy: 'CATALOG' }
    const cb2: BatchExtraction = { ...makeBatch('r104-b2', 'r10-4-bcat', 1, '2026-12-05T10:00:00Z', ['doc-1']), strategy: 'CATALOG' }
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[cb1, cb2]}
        initialBaselineId="r104-b1"
        initialTargetId="r104-b2"
        documentName={() => 'Catalog.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'r104-b1-doc-1',
              makePage('r104-b1-doc-1', 'r10-4-bcat', [
                makeValue('f-yr', 'year', '1900', { id: 'b1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'r10-4-bcat', node: catRev.schemaNodes[0]! }),
                makeValue('f-yr', 'year', '1901', { id: 'b2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'r10-4-bcat', node: catRev.schemaNodes[0]! }),
              ]),
            ],
            [
              'r104-b2-doc-1',
              makePage('r104-b2-doc-1', 'r10-4-bcat', [
                makeValue('f-yr', 'year', '1905', { id: 't1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'r10-4-bcat', node: catRev.schemaNodes[0]! }),
                {
                  ...makeValue('f-yr', 'year', null, { id: 't2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'r10-4-bcat', node: catRev.schemaNodes[0]! }),
                  processing: 'unprocessed',
                },
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['r10-4-bcat', catRev]])}
      />,
    )
    expect(await screen.findByText(/1 of 2 records changed · 1 not read/)).toBeVisible()
    expect(screen.getByText(/1 unreadable cell \(1 doc\)/)).toBeVisible()
  })

  it('discloses unavailable provenance for legacy projections (R20-6) and labels singleton revision pairs (R20-7)', async () => {
    const r206R1: SchemaRevision = {
      schemaRevisionId: 'r206-r1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'researcher-edit',
      createdAt: '2026-12-01T10:00:00Z',
      stabilisedAt: null,
      recordDescription: 'Old description.',
      recordScope: 'records',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    }
    const r206R2: SchemaRevision = {
      ...r206R1,
      schemaRevisionId: 'r206-r2',
      revisionNumber: 2,
      recordDescription: 'Updated description.',
    }
    const b1: BatchExtraction = { ...makeBatch('r206-b1', 'r206-r1', 1, '2026-12-01T10:00:00Z', ['doc-1']), strategy: 'CATALOG' }
    const b2: BatchExtraction = { ...makeBatch('r206-b2', 'r206-r1', 1, '2026-12-05T10:00:00Z', ['doc-1']), strategy: 'CATALOG' }

    // R20-7: Both batches admitted at r1, later empty Catalog adopted r2 (recordDescription change) ->
    // expanding template changes must display the singleton `rev 1 → rev 2` label.
    const view1 = render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="r206-b1"
        initialTargetId="r206-b2"
        documentName={() => 'Catalog.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'r206-b1-doc-1',
              makePage('r206-b1-doc-1', 'r206-r1', [
                makeValue('f-title', 'title', 'Catalogo', { id: 'v1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r206-r1', node: r206R1.schemaNodes[0]! }),
              ]),
            ],
            ['r206-b2-doc-1', makePage('r206-b2-doc-1', 'r206-r2', [])],
          ])
        }
        preloadedRevisions={new Map([['r206-r1', r206R1], ['r206-r2', r206R2]])}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'See template changes' }))
    expect(await screen.findByText('rev 1 → rev 2')).toBeVisible()
    view1.unmount()

    // R20-6: Legacy pre-PR2 server projection omitting producingRevisions / unresolvedRevisionIds
    // must render a persistent unavailable-metadata provenance notice.
    vi.spyOn(batchExtractionsApi, 'compareBatchExtractions').mockResolvedValue({
      model: {
        baselineBatchExtractionId: b1.batchExtractionId,
        targetBatchExtractionId: b2.batchExtractionId,
        basis: 'model',
        baselineSchema: r206R1,
        targetSchema: r206R1,
        columns: [{ fieldId: 'f-title', name: 'title', displayName: 'Title', document: false }],
        rows: [
          {
            sourceDocumentId: 'doc-1',
            name: 'Catalog.pdf',
            alignment: 'shared',
            baselineSnapshotVersion: 1,
            baselineFeedbackVersion: 0,
            targetSnapshotVersion: 1,
            targetFeedbackVersion: 0,
            cells: {
              'f-title': {
                fieldId: 'f-title',
                status: 'unchanged',
                baselineSummary: 'Catalogo',
                targetSummary: 'Catalogo',
                changedRecords: 0,
                totalRecords: 1,
                compositeEntries: null,
              },
            },
            changedCount: 0,
            missingBaseline: 0,
            missingTarget: 0,
            recordsBaseline: 1,
            recordsTarget: 1,
          },
        ],
        stats: {
          sharedDocs: 1,
          unavailableDocs: 0,
          onlyBaselineDocs: 0,
          onlyTargetDocs: 0,
          changedDocs: 0,
          changedValues: 0,
          missingBaseline: 0,
          missingTarget: 0,
          recordsBaseline: 1,
          recordsTarget: 1,
        },
      },
      reviewed: {
        baselineBatchExtractionId: b1.batchExtractionId,
        targetBatchExtractionId: b2.batchExtractionId,
        basis: 'reviewed',
        baselineSchema: r206R1,
        targetSchema: r206R1,
        columns: [{ fieldId: 'f-title', name: 'title', displayName: 'Title', document: false }],
        rows: [
          {
            sourceDocumentId: 'doc-1',
            name: 'Catalog.pdf',
            alignment: 'shared',
            baselineSnapshotVersion: 1,
            baselineFeedbackVersion: 0,
            targetSnapshotVersion: 1,
            targetFeedbackVersion: 0,
            cells: {
              'f-title': {
                fieldId: 'f-title',
                status: 'unchanged',
                baselineSummary: 'Catalogo',
                targetSummary: 'Catalogo',
                changedRecords: 0,
                totalRecords: 1,
                compositeEntries: null,
              },
            },
            changedCount: 0,
            missingBaseline: 0,
            missingTarget: 0,
            recordsBaseline: 1,
            recordsTarget: 1,
          },
        ],
        stats: {
          sharedDocs: 1,
          unavailableDocs: 0,
          onlyBaselineDocs: 0,
          onlyTargetDocs: 0,
          changedDocs: 0,
          changedValues: 0,
          missingBaseline: 0,
          missingTarget: 0,
          recordsBaseline: 1,
          recordsTarget: 1,
        },
      },
    } as never)
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="r206-b1"
        initialTargetId="r206-b2"
        documentName={() => 'Catalog.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
      />,
    )
    expect(
      await screen.findByText(/Producing template revision metadata is unavailable/i),
    ).toBeVisible()
  })

  it('retains template change badges for renamed Article scalars with document/source-filename valueSource (R23-3)', async () => {
    const r233R1: SchemaRevision = {
      schemaRevisionId: 'r233-ui-r1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'researcher-edit',
      createdAt: '2026-12-01T10:00:00Z',
      stabilisedAt: null,
      recordDescription: 'Pamphlet.',
      recordScope: 'document',
      schemaNodes: [{ id: 'f-src', name: 'source_label', type: 'string', valueSource: 'source-filename' }],
    }
    const r233R2: SchemaRevision = {
      ...r233R1,
      schemaRevisionId: 'r233-ui-r2',
      revisionNumber: 2,
      schemaNodes: [{ id: 'f-src', name: 'source_title', type: 'string', valueSource: 'source-filename' }],
    }
    const b1 = makeBatch('r233-ui-b1', 'r233-ui-r1', 1, '2026-12-01T10:00:00Z', ['doc-1'])
    const b2 = makeBatch('r233-ui-b2', 'r233-ui-r2', 2, '2026-12-02T10:00:00Z', ['doc-1'])
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="r233-ui-b1"
        initialTargetId="r233-ui-b2"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'r233-ui-b1-doc-1',
              makePage('r233-ui-b1-doc-1', 'r233-ui-r1', [
                makeValue('f-src', 'source_label', 'Doc.pdf', { schemaRevisionId: 'r233-ui-r1', node: r233R1.schemaNodes[0]! }),
              ]),
            ],
            [
              'r233-ui-b2-doc-1',
              makePage('r233-ui-b2-doc-1', 'r233-ui-r2', [
                makeValue('f-src', 'source_title', 'Doc.pdf', { schemaRevisionId: 'r233-ui-r2', node: r233R2.schemaNodes[0]! }),
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['r233-ui-r1', r233R1], ['r233-ui-r2', r233R2]])}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /All \(1\)/ }))
    const header = await screen.findByRole('columnheader', { name: /source title/i })
    expect(within(header).getByText(/edited/i)).toBeVisible()
  })

  it('disambiguates cross-template revision labels in batch provenance banner and template changes (R24-8)', async () => {
    const revA1: SchemaRevision = {
      schemaRevisionId: 'rev-a-1111',
      extractionSchemaId: 'schema-a',
      revisionNumber: 1,
      origin: 'researcher-edit',
      createdAt: '2026-12-01T10:00:00Z',
      stabilisedAt: null,
      recordDescription: 'Pamphlet.',
      recordScope: 'document',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    }
    const revB1: SchemaRevision = {
      ...revA1,
      schemaRevisionId: 'rev-b-2222',
      extractionSchemaId: 'schema-b',
      revisionNumber: 1,
      schemaNodes: [{ id: 'f-title', name: 'heading', type: 'string' }],
    }
    const b1: BatchExtraction = {
      ...makeBatch('r248-b1', 'rev-a-1111', 1, '2026-12-01T10:00:00Z', ['doc-1']),
      extractionSchemaId: 'schema-a',
    }
    const b2: BatchExtraction = {
      ...makeBatch('r248-b2', 'rev-a-1111', 1, '2026-12-02T10:00:00Z', ['doc-1']),
      extractionSchemaId: 'schema-a',
    }
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b1, b2]}
        initialBaselineId="r248-b1"
        initialTargetId="r248-b2"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'r248-b1-doc-1',
              makePage('r248-b1-doc-1', 'rev-a-1111', [
                makeValue('f-title', 'title', 'Same', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! }),
              ]),
            ],
            [
              'r248-b2-doc-1',
              makePage('r248-b2-doc-1', 'rev-b-2222', [
                makeValue('f-title', 'heading', 'Same', { schemaRevisionId: 'rev-b-2222', node: revB1.schemaNodes[0]! }),
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['rev-a-1111', revA1], ['rev-b-2222', revB1]])}
      />,
    )
    const banner = await screen.findByText(/Later batch admitted at rev 1 \(rev-a-11\); results produced by rev 1 \(rev-b-22\)\./)
    expect(banner).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /Template changes/i }))
    expect(await screen.findByText('rev 1 (rev-a-11) → rev 1 (rev-b-22)')).toBeVisible()
    cleanup()

    // R25-7: Even when colliding rev 1 (template A) is unchanged on both sides and only template B
    // rev 1 -> rev 2 changed, Batch template-change heading disambiguates using the unified context.
    const revB2: SchemaRevision = {
      ...revB1,
      schemaRevisionId: 'rev-b-3333',
      revisionNumber: 2,
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' },
        { id: 'f-year', name: 'publication_year', type: 'string' },
      ],
    }
    const revB1WithYear: SchemaRevision = {
      ...revB1,
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' },
        { id: 'f-year', name: 'year', type: 'string' },
      ],
    }
    const b257A: BatchExtraction = { ...b1, batchExtractionId: 'r257-b1', members: b1.members.map((m) => ({ ...m, extractionId: 'r257-b1-doc-1' })) }
    const b257B: BatchExtraction = { ...b2, batchExtractionId: 'r257-b2', members: b2.members.map((m) => ({ ...m, extractionId: 'r257-b2-doc-1' })) }
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[b257A, b257B]}
        initialBaselineId="r257-b1"
        initialTargetId="r257-b2"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'r257-b1-doc-1',
              makePage('r257-b1-doc-1', 'rev-b-2222', [
                makeValue('f-title', 'title', 'Same', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! }),
                makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-b-2222', node: revB1WithYear.schemaNodes[1]! }),
              ]),
            ],
            [
              'r257-b2-doc-1',
              makePage('r257-b2-doc-1', 'rev-b-3333', [
                makeValue('f-title', 'title', 'Same', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! }),
                makeValue('f-year', 'publication_year', '1901', { schemaRevisionId: 'rev-b-3333', node: revB2.schemaNodes[1]! }),
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['rev-a-1111', revA1], ['rev-b-2222', revB1WithYear], ['rev-b-3333', revB2]])}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /Template changes/i }))
    expect(await screen.findByText('rev 1 (rev-b-22) → rev 2 (rev-b-33)')).toBeVisible()
    cleanup()

    // R25-6: Selecting an ARTICLE batch and a CATALOG batch disables Export in BatchCompareView.
    const artBatch: BatchExtraction = { ...b1, batchExtractionId: 'r256-art', strategy: 'ARTICLE', members: b1.members.map((m) => ({ ...m, extractionId: 'r256-art-doc-1' })) }
    const catBatch: BatchExtraction = { ...b2, batchExtractionId: 'r256-cat', strategy: 'CATALOG', members: b2.members.map((m) => ({ ...m, extractionId: 'r256-cat-doc-1' })) }
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[artBatch, catBatch]}
        initialBaselineId="r256-art"
        initialTargetId="r256-cat"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            ['r256-art-doc-1', makePage('r256-art-doc-1', 'rev-a-1111', [makeValue('f-title', 'title', 'A', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! })])],
            ['r256-cat-doc-1', makePage('r256-cat-doc-1', 'rev-a-1111', [makeValue('f-title', 'title', 'A', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! })])],
          ])
        }
        preloadedRevisions={new Map([['rev-a-1111', revA1]])}
      />,
    )
    await screen.findByText(/Cannot compare Article and Catalog batches/i)
    expect(screen.getByRole('button', { name: 'Export comparison' })).toBeDisabled()
    cleanup()

    // R26-5 + R26-7:
    // 1) A bridged missing-value pair on doc-1 must NOT suppress a genuine template addition badge
    //    on doc-2 regardless of document order (column header retains `new` badge).
    // 2) An unchanged cell using locked immutable-revision fallback (`same-definition`,
    //    `hasUnknownRelation: false`, `unresolvedMetadata: true`) must NOT say "Template relation unavailable".
    const r265R1: SchemaRevision = {
      schemaRevisionId: 'r265-r1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'researcher-edit',
      createdAt: '2026-12-01T10:00:00Z',
      stabilisedAt: null,
      recordDescription: 'Records.',
      recordScope: 'records',
      schemaNodes: [{ id: 'A', name: 'headline', type: 'string' }],
    }
    const r265R2: SchemaRevision = {
      ...r265R1,
      schemaRevisionId: 'r265-r2',
      revisionNumber: 2,
      schemaNodes: [{ id: 'A', name: 'title', type: 'string' }],
    }
    const r265R3: SchemaRevision = {
      ...r265R1,
      schemaRevisionId: 'r265-r3',
      revisionNumber: 3,
      schemaNodes: [{ id: 'C', name: 'title', type: 'string' }],
    }
    const r265B1: BatchExtraction = { ...makeBatch('r265-b1', 'r265-r1', 1, '2026-12-01T10:00:00Z', ['doc-a', 'doc-b']), strategy: 'CATALOG' }
    const r265B2: BatchExtraction = { ...makeBatch('r265-b2', 'r265-r3', 3, '2026-12-02T10:00:00Z', ['doc-a', 'doc-b']), strategy: 'CATALOG' }
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[r265B1, r265B2]}
        initialBaselineId="r265-b1"
        initialTargetId="r265-b2"
        documentName={(id) => (id === 'doc-a' ? 'A.pdf' : 'B.pdf')}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            // doc-a: empty baseline at r1, target has r2 + r3 (bridged missing-value for r1->r3!)
            ['r265-b1-doc-a', makePage('r265-b1-doc-a', 'r265-r1', [])],
            [
              'r265-b2-doc-a',
              makePage('r265-b2-doc-a', 'r265-r3', [
                makeValue('A', 'title', 'Bridge', { id: 'a1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r265-r2', node: r265R2.schemaNodes[0]! }),
                makeValue('C', 'title', 'BridgedVal', { id: 'a2', recordId: 'r2', path: ['records', 1, 'title'], schemaRevisionId: 'r265-r3', node: r265R3.schemaNodes[0]! }),
              ]),
            ],
            // doc-b: empty baseline at r1, target ONLY has r3 (no r2 bridge -> genuine addition!)
            ['r265-b1-doc-b', makePage('r265-b1-doc-b', 'r265-r1', [])],
            [
              'r265-b2-doc-b',
              makePage('r265-b2-doc-b', 'r265-r3', [
                makeValue('C', 'title', 'AddedVal', { id: 'b1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r265-r3', node: r265R3.schemaNodes[0]! }),
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['r265-r1', r265R1], ['r265-r2', r265R2], ['r265-r3', r265R3]])}
      />,
    )
    const titleHeader = await screen.findByRole('columnheader', { name: /title/i })
    expect(within(titleHeader).getByText(/new|edited/i)).toBeVisible()
    cleanup()

    // R26-7: Unchanged cell with locked fallback same-definition + unresolvedMetadata: true -> "Metadata unverified", NOT "Template relation unavailable".
    const r267Node = { id: 'f-au', name: 'author', type: 'string' as const }
    const r267B1 = makeBatch('r267-b1', 'r267-missing', 1, '2026-12-01T10:00:00Z', ['doc-1'])
    const r267B2 = makeBatch('r267-b2', 'r267-missing', 1, '2026-12-02T10:00:00Z', ['doc-1'])
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[r267B1, r267B2]}
        initialBaselineId="r267-b1"
        initialTargetId="r267-b2"
        documentName={() => 'Doc.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            ['r267-b1-doc-1', makePage('r267-b1-doc-1', 'r267-missing', [makeValue('f-au', 'author', 'Ada', { schemaRevisionId: 'r267-missing', node: r267Node })])],
            ['r267-b2-doc-1', makePage('r267-b2-doc-1', 'r267-missing', [makeValue('f-au', 'author', 'Ada', { schemaRevisionId: 'r267-missing', node: r267Node })])],
          ])
        }
        preloadedRevisions={new Map()}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /All \(1\)/ }))
    expect(await screen.findByText('Metadata unverified')).toBeVisible()
    expect(screen.queryByText('Template relation unavailable')).not.toBeInTheDocument()
    cleanup()

    // R27-8: Completed empty Catalog batch cuts with unresolved context revision must NOT claim "producing template revision".
    const r278B1: BatchExtraction = { ...makeBatch('r278-b1', 'r278-missing', 1, '2026-12-01T10:00:00Z', ['doc-1']), strategy: 'CATALOG' }
    const r278B2: BatchExtraction = { ...makeBatch('r278-b2', 'r278-missing', 1, '2026-12-02T10:00:00Z', ['doc-1']), strategy: 'CATALOG' }
    render(
      <BatchCompareView
        projectContextId="proj-1"
        batches={[r278B1, r278B2]}
        initialBaselineId="r278-b1"
        initialTargetId="r278-b2"
        documentName={() => 'Catalog.pdf'}
        onBack={() => {}}
        onCompareDocument={() => {}}
        preloadedPages={
          new Map<string, DurablePage>([
            ['r278-b1-doc-1', makePage('r278-b1-doc-1', 'r278-missing', [])],
            ['r278-b2-doc-1', makePage('r278-b2-doc-1', 'r278-missing', [])],
          ])
        }
        preloadedRevisions={new Map()}
      />,
    )
    const batchNotice = await screen.findByRole('status', { name: 'Batch producing revisions' })
    expect(batchNotice.textContent).toContain('1 template revision could not be verified.')
    expect(batchNotice.textContent).not.toContain('producing template revision')
  })
})
