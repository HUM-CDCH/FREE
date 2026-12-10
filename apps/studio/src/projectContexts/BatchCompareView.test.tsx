// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

function makeValue(fieldId: string, name: string, modelValue: unknown, processing: 'saved' | 'absent' = 'saved'): SavedValue {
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
  } as unknown as SavedValue
}

function makePage(extractionId: string, schemaRevisionId: string, values: SavedValue[]): DurablePage {
  return {
    extractionId,
    snapshotVersion: 1,
    feedbackVersion: 0,
    finalization: null,
    review: null,
    status: 'COMPLETED',
    reviewCounts: { required: values.length, toCheck: values.length, approved: 0, edited: 0, rejected: 0 },
    values,
    total: values.length,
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
    const target = makeBatch('later', 'rev-3', 3, '2026-12-05T10:00:00Z', ['doc-1'])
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
        batches={[baseline, latest, target]}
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
    expect(onCompareDocument).toHaveBeenCalledWith('doc-1', 'b-1-doc-1', 'b-2-doc-1')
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
})
