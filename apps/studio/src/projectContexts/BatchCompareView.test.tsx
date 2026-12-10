// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import { clearComparePageCache } from '../comparePageCache'
import * as durableApi from '../durableExtractionApi'
import * as schemaRevisionsApi from '../schemaRevisions'
import BatchCompareView from './BatchCompareView'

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

describe('BatchCompareView', () => {
  it('does not present an explicitly selected all-failed batch as unchanged', () => {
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
    expect(screen.getAllByText('Later extraction failed.')).toHaveLength(2)
    expect(screen.getByText(/No documents could be compared.*2 unavailable/)).toBeVisible()
    expect(screen.queryByText(/No differences|0 changes|missing values/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Compare/ })).not.toBeInTheDocument()
    expect(readHead).not.toHaveBeenCalled()
  })

  it('defaults to the two comparable batches and strikes only changed references', () => {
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
    expect(screen.getByText('11 unchanged')).toBeVisible()
    expect([...container.querySelectorAll('del')].map((el) => el.textContent)).toEqual(['Gone'])
    expect(screen.getByText('New')).toBeVisible()
  })

  it('renders batch comparison table and drills into single-document comparison', () => {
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

    expect(screen.getByText('Pamphlet 1842.pdf')).toBeVisible()
    expect(screen.getByText('MS 402')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Compare ↗' }))
    expect(onCompareDocument).toHaveBeenCalledWith('doc-1', 'b-1-doc-1', 'b-2-doc-1')

    // Switch to All filter to verify unshared doc-2 appears
    fireEvent.click(screen.getByRole('button', { name: /All \(2\)/ }))
    expect(screen.getByText('Letter 1839.pdf')).toBeVisible()
  })

  it('loads documents progressively, isolates per-document failures with Retry, and checks head before reusing immutable cut cache', async () => {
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

    // doc-1 resolves immediately while doc-2 is still pending
    expect(await screen.findByText('Pamphlet 1842.pdf')).toBeVisible()
    expect(screen.getByText('Giovanni Rossi')).toBeVisible()
    expect(screen.getByText(/Loading \d+ of 2 documents/)).toBeVisible()

    // Failing doc-2 shows a per-row alert + Retry without clearing doc-1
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

    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, _schema, revId) =>
      revId === 'rev-3' ? schema3 : schema5,
    )
    let targetDoc1Text = 'Giovanni Rossi'
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation(async () => ({
      status: 'COMPLETED',
      controlVersion: 1,
      snapshotVersion: 1,
      feedbackVersion: 0,
    } as unknown as durableApi.DurableState))
    const readValuesSpy = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => {
      if (extractionId === 'b-1-doc-1') return makePage('b-1-doc-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi')])
      if (extractionId === 'b-2-doc-1') return makePage('b-2-doc-1', 'rev-5', [makeValue('f-author', 'author', targetDoc1Text)])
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

    expect(await screen.findByText(/Later round is still running/)).toBeVisible()
    expect(screen.getByText('Giovanni Rossi')).toBeVisible()

    // Polling updates batches prop: frozen snapshot must not re-fetch or churn
    readValuesSpy.mockClear()
    targetDoc1Text = 'Giovanni Battista Rossi'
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

    // Manual Refresh adopts the updated snapshot and bypasses cache
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.getByText('Alessandro Manzoni')).toBeVisible())
    expect(screen.getByText('Giovanni Battista Rossi')).toBeVisible()
    expect(b1.members).toHaveLength(1)
  })
})
