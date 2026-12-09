// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import BatchCompareView from './BatchCompareView'

afterEach(cleanup)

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
})
