// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { SchemaRevision, SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import ExtractionCompareView, { type CompareTargetOption } from './ExtractionCompareView'

afterEach(cleanup)

type SavedValue = DurablePage['values'][number]

function makeValue(fieldId: string, name: string, modelValue: unknown, overrides: Partial<SavedValue> = {}): SavedValue {
  return {
    id: `v-${fieldId}`,
    recordId: 'rec-0',
    fieldId,
    path: ['document', name],
    selectionId: 'sel',
    schemaRevisionId: 'rev-3',
    node: { id: fieldId, name, type: 'string' } as SchemaNode,
    modelValue,
    evidence: [],
    links: [{ resultPath: ['document', name], evidenceAnchorId: `anc-${fieldId}`, precision: 'exact' }],
    grounding: 'grounded',
    processing: 'saved',
    lineage: [],
    correction: null,
    historicalCorrection: null,
    correctionCompatibility: 'compatible',
    ...overrides,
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

const rev3: SchemaRevision = {
  schemaRevisionId: 'rev-3',
  extractionSchemaId: 'schema-1',
  revisionNumber: 3,
  origin: 'researcher-edit',
  createdAt: '2026-12-01T10:00:00Z',
  stabilisedAt: null,
  recordDescription: 'Pamphlet',
  recordScope: 'document',
  schemaNodes: [
    { id: 'f-author', name: 'author', type: 'string' },
    { id: 'f-date', name: 'pub_year', type: 'string' },
  ],
}

const rev5: SchemaRevision = {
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
    { id: 'f-date', name: 'publication_date', type: 'date' },
    { id: 'f-shelf', name: 'archive_shelfmark', type: 'string' },
  ],
}

const targets: CompareTargetOption[] = [
  { key: 'run-2', extractionId: 'run-2', label: 'Run #2 · rev 5', strategy: 'ARTICLE', schemaRevisionId: 'rev-5' },
  { key: 'run-1', extractionId: 'run-1', label: 'Run #1 · rev 3', strategy: 'ARTICLE', schemaRevisionId: 'rev-3' },
]

const summaries: SchemaRevisionSummary[] = [
  { schemaRevisionId: 'rev-5', extractionSchemaId: 'schema-1', revisionNumber: 5, origin: 'researcher-edit', recordScope: 'document', createdAt: rev5.createdAt, stabilisedAt: null, summary: '1 added, 1 modified' },
  { schemaRevisionId: 'rev-3', extractionSchemaId: 'schema-1', revisionNumber: 3, origin: 'researcher-edit', recordScope: 'document', createdAt: rev3.createdAt, stabilisedAt: null, summary: 'Initial' },
]

describe('ExtractionCompareView', () => {
  it('compares runs in hybrid rail/wide mode, toggles model vs reviewed, and highlights evidence', () => {
    const page1 = makePage('run-1', 'rev-3', [
      makeValue('f-author', 'author', 'G. Rossi', {
        correction: {
          revision: 1,
          decision: { action: 'EDITED', value: 'Giovanni Rossi', included: true, evidence: [] },
        } as unknown as SavedValue['correction'],
      }),
      makeValue('f-date', 'pub_year', '1842'),
    ])
    const page2 = makePage('run-2', 'rev-5', [
      makeValue('f-author', 'author', 'Giovanni Rossi', { schemaRevisionId: 'rev-5' }),
      makeValue('f-date', 'publication_date', '1842-03-14', {
        schemaRevisionId: 'rev-5',
        node: { id: 'f-date', name: 'publication_date', type: 'date' },
      }),
      makeValue('f-shelf', 'archive_shelfmark', 'MS. Lat. 402', { schemaRevisionId: 'rev-5' }),
    ])

    const onSelectEvidence = vi.fn()
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="run-2"
        onSelectEvidence={onSelectEvidence}
        preloadedTargets={targets}
        preloadedPages={new Map([['run-1', page1], ['run-2', page2]])}
        preloadedRevisions={new Map([['rev-3', rev3], ['rev-5', rev5]])}
        preloadedRevisionSummaries={summaries}
      />,
    )

    // Model readings default: G. Rossi vs Giovanni Rossi shows as Changed
    expect(screen.getByText('author')).toBeVisible()
    expect(screen.getByText('publication date')).toBeVisible()
    expect(screen.getByText('archive shelfmark')).toBeVisible()

    // Switch to Reviewed values: author's edited value matches Run #2, so it is no longer listed under Changed
    fireEvent.click(screen.getByRole('button', { name: 'With your edits' }))
    expect(screen.queryByText('author')).not.toBeInTheDocument()

    // Switching to All reveals author again, and expanding it shows the review statuses
    fireEvent.click(screen.getByRole('button', { name: /^All/ }))
    fireEvent.click(screen.getByRole('button', { name: /^author/i, expanded: false }))
    expect(screen.getByText(/Earlier: Edited by you/)).toBeVisible()
    expect(screen.getByText(/Later: Not checked/)).toBeVisible()

    // Expand to wide modal table
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    expect(screen.getByRole('table')).toBeVisible()

    // Clicking evidence from wide mode highlights evidence AND docks back to rail
    const evidenceButtons = screen.getAllByRole('button', { name: /Highlight .* evidence in document/ })
    fireEvent.click(evidenceButtons[0]!)
    expect(onSelectEvidence).toHaveBeenCalled()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('portals mode/Expand controls into headerSlot without duplicate header and jumps via Review in Results', () => {
    const page1 = makePage('run-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi')])
    const page2 = makePage('run-2', 'rev-5', [makeValue('f-author', 'author', 'Giovanni Rossi', { schemaRevisionId: 'rev-5' })])
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    const onReviewField = vi.fn()

    try {
      render(
        <ExtractionCompareView
          projectContextId="proj-1"
          sourceDocumentId="doc-1"
          sourceDocumentName="Pamphlet.pdf"
          extractionSchemaId="schema-1"
          shownExtractionId="run-2"
          headerSlot={slot}
          onReviewField={onReviewField}
          preloadedTargets={targets}
          preloadedPages={new Map([['run-1', page1], ['run-2', page2]])}
          preloadedRevisions={new Map([['rev-3', rev3], ['rev-5', rev5]])}
          preloadedRevisionSummaries={summaries}
        />,
      )

      expect(slot.querySelector('[aria-label="Compare mode"]')).not.toBeNull()
      expect(screen.queryByRole('heading', { level: 3, name: 'Compare' })).not.toBeInTheDocument()

      // Expand author row and click Review in Results
      fireEvent.click(screen.getByRole('button', { name: /author/i }))
      fireEvent.click(screen.getByRole('button', { name: 'Review in Results' }))
      expect(onReviewField).toHaveBeenCalledExactlyOnceWith('run-2', 'v-f-author', undefined)
    } finally {
      slot.remove()
    }
  })

  it('renders granular del/ins spans and avoids false removed+added template rows on regenerated UUIDs', () => {
    const rev1: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'rev-1',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'old-title', name: 'title', type: 'string' },
        { id: 'old-date', name: 'date', type: 'string' },
      ],
    }
    const rev2: SchemaRevision = {
      ...rev5,
      schemaRevisionId: 'rev-2',
      revisionNumber: 2,
      schemaNodes: [
        { id: 'new-title', name: 'title', type: 'string' },
        { id: 'new-date', name: 'date', type: 'string' },
      ],
    }
    const page1 = makePage('run-1', 'rev-1', [
      makeValue('old-title', 'title', 'Codex 1842'),
      makeValue('old-date', 'date', '1842'),
    ])
    const page2 = makePage('run-2', 'rev-2', [
      makeValue('new-title', 'title', 'Codex 1842', { schemaRevisionId: 'rev-2' }),
      makeValue('new-date', 'date', '1843', { schemaRevisionId: 'rev-2' }),
    ])

    const { container } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="run-2"
        preloadedTargets={[
          { key: 'run-2', extractionId: 'run-2', label: 'Run #2 · rev 2', strategy: 'ARTICLE', schemaRevisionId: 'rev-2' },
          { key: 'run-1', extractionId: 'run-1', label: 'Run #1 · rev 1', strategy: 'ARTICLE', schemaRevisionId: 'rev-1' },
        ]}
        preloadedPages={new Map([['run-1', page1], ['run-2', page2]])}
        preloadedRevisions={new Map([['rev-1', rev1], ['rev-2', rev2]])}
        preloadedRevisionSummaries={[]}
      />,
    )

    expect(screen.queryByText('Removed from template')).not.toBeInTheDocument()
    expect(screen.queryByText('New field')).not.toBeInTheDocument()
    expect(screen.queryByText('title')).not.toBeInTheDocument()
    expect(container.querySelector('del')?.textContent).toBe('2')
    expect(container.querySelector('ins')?.textContent).toBe('3')
  })
})
