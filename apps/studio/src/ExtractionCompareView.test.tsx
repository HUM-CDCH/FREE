// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { SchemaRevision, SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import * as durableApi from './durableExtractionApi'
import * as schemaRevisionsApi from './schemaRevisions'
import * as compareExport from './compareExport'
import ExtractionCompareView, { type CompareTargetOption } from './ExtractionCompareView'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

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

      const expand = screen.getByRole('button', { name: 'Expand' })
      expand.focus()
      fireEvent.click(expand)
      const dialog = screen.getByRole('dialog')
      expect(expand).not.toBeInTheDocument()
      // Native dialogs emit cancel for Escape.
      fireEvent(dialog, new Event('cancel', { cancelable: true }))
      expect(dialog).not.toBeInTheDocument()
      const reopenedExpand = screen.getByRole('button', { name: 'Expand' })
      expect(slot.contains(reopenedExpand)).toBe(true)
      expect(reopenedExpand).toHaveFocus()

      // Expand author row and click Review in Results
      fireEvent.click(screen.getByRole('button', { name: /author/i }))
      fireEvent.click(screen.getByRole('button', { name: 'Review in Results' }))
      expect(onReviewField).toHaveBeenCalledExactlyOnceWith('run-2', 'v-f-author', undefined, {
        snapshotVersion: 1,
        feedbackVersion: 0,
      })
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

  it('renders composite breakdown and Different readings alternatives in rail and wide views', () => {
    const objectNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [
        { id: 'c-city', name: 'city', type: 'string' },
        { id: 'c-year', name: 'year', type: 'string' },
      ],
    }
    const scribeNode: SchemaNode = {
      id: 'f-scribe',
      name: 'scribe',
      type: 'string',
    }
    const schema: SchemaRevision = {
      ...rev3,
      schemaNodes: [objectNode, scribeNode],
    }
    const page1 = makePage('run-1', 'rev-3', [
      makeValue('f-pub', 'publication', { city: 'Milano', year: '1842' }, { node: objectNode }),
      makeValue('f-scribe', 'scribe', null, {
        node: scribeNode,
        disagreement: [
          {
            path: [],
            alternatives: [
              { value: 'G. Rossi', segments: ['p2_s1'] },
              { value: 'Giovanni Rossi', segments: ['p4_s2'] },
            ],
          },
        ],
      }),
    ])
    const page2 = makePage('run-2', 'rev-3', [
      makeValue('f-pub', 'publication', { city: 'Milano', year: '1843' }, { node: objectNode }),
      makeValue('f-scribe', 'scribe', 'Giovanni Rossi', { node: scribeNode }),
    ])

    const onReviewField = vi.fn()
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="run-2"
        onReviewField={onReviewField}
        preloadedTargets={[
          { key: 'run-2', extractionId: 'run-2', label: 'Run #2 · rev 3', strategy: 'ARTICLE', schemaRevisionId: 'rev-3' },
          { key: 'run-1', extractionId: 'run-1', label: 'Run #1 · rev 3', strategy: 'ARTICLE', schemaRevisionId: 'rev-3' },
        ]}
        preloadedPages={new Map([['run-1', page1], ['run-2', page2]])}
        preloadedRevisions={new Map([['rev-3', schema]])}
        preloadedRevisionSummaries={[]}
      />,
    )

    // Expand composite object row in rail mode
    fireEvent.click(screen.getByRole('button', { name: /publication/i }))
    expect(screen.getByText('city')).toBeVisible()
    expect(screen.getByText('year')).toBeVisible()

    // Expand Different readings row in rail mode and verify alternatives + Review in Results
    fireEvent.click(screen.getByRole('button', { name: /scribe/i }))
    expect(screen.getByText('Earlier · Different readings')).toBeVisible()
    expect(screen.getByText(/read in p\. 2/)).toBeVisible()
    expect(screen.getByText(/read in p\. 4/)).toBeVisible()

    // Wide mode renders alternatives and composite details row toggle
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    expect(screen.getByRole('table')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Hide details' })).toBeVisible()
  })

  it('does not offer or read a failed run, even when it is the current run', async () => {
    const history = {
      createdAt: '2026-12-05T10:00:00Z',
      strategy: 'ARTICLE',
      batchExtractionId: 'batch-1',
      sourceRevisionNumber: 1,
      currentSource: true,
      status: 'COMPLETED',
      schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
      pendingSchemaRevision: null,
      finalizations: [],
    } as const
    const completedHistory = { ...history, schemaRevisions: [...history.schemaRevisions], finalizations: [] }
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          ...completedHistory,
          extractionId: 'run-failed',
          status: 'FAILED',
          finalizations: [{ snapshotVersion: 2, feedbackVersion: 2, createdAt: history.createdAt }],
        },
        { ...completedHistory, extractionId: 'run-2' },
        { ...completedHistory, extractionId: 'run-1' },
      ],
    })
    const revisionHistory = vi.spyOn(durableApi, 'readDurableHistorySummary')
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (id) =>
      makePage(id, 'rev-3', [makeValue('f-author', 'author', id === 'run-1' ? 'Earlier writer' : 'Later writer')]),
    )
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        shownExtractionId="run-failed"
        preloadedRevisions={new Map([['rev-3', rev3]])}
      />,
    )

    expect(await screen.findByText(/1 of .* fields? changed/)).toBeVisible()
    expect(screen.getAllByRole('option').map((option) => (option as HTMLOptionElement).value)).toEqual([
      'run-2', 'run-1', 'run-2', 'run-1',
    ])
    expect(screen.getAllByRole('option', { name: /Batch Extraction/ })).toHaveLength(4)
    expect(readValues.mock.calls.map(([id]) => id)).toEqual(['run-1', 'run-2'])
    expect(revisionHistory).not.toHaveBeenCalled()
  })

  it('marks only changed references in the rail and wide comparisons', () => {
    const node: SchemaNode = { id: 'f-references', name: 'references', type: 'array', itemType: 'string' }
    const common = Array.from({ length: 11 }, (_, i) => `Unchanged citation ${i}`)
    const base = makePage('run-1', 'rev-3', [
      makeValue(node.id, node.name, [...common, 'Old title'], { node }),
    ])
    const target = makePage('run-2', 'rev-3', [
      makeValue(node.id, node.name, [...common, 'New title'], { node }),
    ])
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        shownExtractionId="run-2"
        preloadedTargets={targets}
        preloadedPages={new Map([['run-1', base], ['run-2', target]])}
        preloadedRevisionSummaries={[]}
      />,
    )

    const assertReferences = () => {
      expect(screen.getByText(/11 unchanged items/)).toBeVisible()
      expect(screen.getByText('Old').closest('del')).toBeVisible()
      expect(screen.getByText('New').closest('ins')).toBeVisible()
      expect(screen.queryByText(/Unchanged citation/)).not.toBeInTheDocument()
    }
    assertReferences()
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    assertReferences()
  })

  it('refreshes catalog and template revisions in-place when subscribeProjectSchemaSync notifies a mutation', async () => {
    const page1 = makePage('run-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi')])
    const page2 = makePage('run-2', 'rev-5', [makeValue('f-author', 'author', 'Giovanni Rossi', { schemaRevisionId: 'rev-5' })])
    const rev6: SchemaRevision = {
      ...rev5,
      schemaRevisionId: 'rev-6',
      revisionNumber: 6,
      schemaNodes: [
        { id: 'f-author', name: 'author', type: 'string' },
        { id: 'f-date', name: 'publication_date', type: 'date' },
        { id: 'f-shelf', name: 'archive_shelfmark', type: 'string' },
        { id: 'f-note', name: 'editorial_note', type: 'string' },
      ],
    }
    const rev6Summary: SchemaRevisionSummary = {
      schemaRevisionId: 'rev-6',
      extractionSchemaId: 'schema-1',
      revisionNumber: 6,
      origin: 'researcher-edit',
      recordScope: 'document',
      createdAt: '2026-12-06T10:00:00Z',
      stabilisedAt: null,
      summary: '1 added',
    }

    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'run-2',
          createdAt: '2026-12-05T10:00:00Z',
          strategy: 'ARTICLE',
          batchExtractionId: null,
          sourceRevisionNumber: 1,
          currentSource: true,
          status: 'COMPLETED',
          schemaRevisions: [{ schemaRevisionId: 'rev-5', revisionNumber: 5 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'run-1',
          createdAt: '2026-12-01T10:00:00Z',
          strategy: 'ARTICLE',
          batchExtractionId: null,
          sourceRevisionNumber: 1,
          currentSource: true,
          status: 'COMPLETED',
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      extractionId: 'run-2',
      snapshots: [],
    } as unknown as Awaited<ReturnType<typeof durableApi.readDurableHistorySummary>>)
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (id) => (id === 'run-1' ? page1 : page2))

    let revisionsList: SchemaRevisionSummary[] = [...summaries]
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockImplementation(async () => revisionsList)
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, _schema, revId) =>
      revId === 'rev-3' ? rev3 : revId === 'rev-6' ? rev6 : rev5,
    )

    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="run-2"
      />,
    )

    expect(await screen.findByText(/2 of 3 fields changed/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    expect(screen.queryByRole('option', { name: /Revision 6/ })).not.toBeInTheDocument()

    // Appending a revision outside Compare triggers in-place catalog refresh without flashing the loading spinner
    revisionsList = [rev6Summary, ...summaries]
    act(() => {
      schemaRevisionsApi.notifySchemaMutation({
        projectContextId: 'proj-1',
        kind: 'revision',
        extractionSchemaId: 'schema-1',
        schemaRevisionId: 'rev-6',
      })
    })

    await waitFor(() =>
      expect(screen.getAllByRole('option', { name: /Revision 6/ }).length).toBeGreaterThan(0),
    )
    expect(screen.queryByText('Loading runs to compare…')).not.toBeInTheDocument()
  })

  it('opens CompareExportDialog, lets researcher pick scope, triggers CSV/XLSX download, and surfaces export errors', async () => {
    const page1 = makePage('run-1', 'rev-3', [
      makeValue('f-author', 'author', 'G. Rossi'),
      makeValue('f-date', 'pub_year', '1842'),
    ])
    const page2 = makePage('run-2', 'rev-3', [
      makeValue('f-author', 'author', 'Giovanni Rossi'),
      makeValue('f-date', 'pub_year', '1842'),
    ])
    const exportTargets: CompareTargetOption[] = [
      { key: 'run-1', extractionId: 'run-1', label: 'Run 1 · rev 3', strategy: 'ARTICLE', schemaRevisionId: 'rev-3' },
      { key: 'run-2', extractionId: 'run-2', label: 'Run 2 · rev 3', strategy: 'ARTICLE', schemaRevisionId: 'rev-3' },
    ]
    const downloadSpy = vi.spyOn(compareExport, 'downloadDocumentCompareExport').mockResolvedValue(undefined)

    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentName="Pamphlet.pdf"
        preloadedTargets={exportTargets}
        preloadedPages={new Map([['run-1', page1], ['run-2', page2]])}
        preloadedRevisions={new Map([['rev-3', rev3]])}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Export comparison' }))
    expect(screen.getByRole('heading', { name: 'Export comparison' })).toBeVisible()

    // Change scope from filtered (1 changed field) to all fields, then export Excel
    fireEvent.change(screen.getByLabelText('Rows to include'), { target: { value: 'all' } })
    fireEvent.click(screen.getByRole('button', { name: 'Excel workbook' }))
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledTimes(1))
    expect(downloadSpy.mock.calls[0]![0]).toMatchObject({
      sourceDocumentName: 'Pamphlet.pdf',
      format: 'xlsx',
      scopeLabel: 'All fields',
    })
    expect(downloadSpy.mock.calls[0]![0].rows[0]!.rows).toHaveLength(2)

    // Reopen and verify failure surfaces inline without dismissing dialog
    downloadSpy.mockRejectedValueOnce(new Error('Too many rows for Excel.'))
    fireEvent.click(screen.getByRole('button', { name: 'Export comparison' }))
    fireEvent.click(screen.getByRole('button', { name: 'CSV file' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many rows for Excel.')
    expect(screen.getByRole('heading', { name: 'Export comparison' })).toBeVisible()
  })

  it('inherits parent sourceRevision metadata on intermediate snapshots and preserves snapshotVersion on Open in Results / Review field (#6, #16)', async () => {
    const snap1Page: DurablePage = {
      ...makePage('ext-hist', 'rev-3', [
        makeValue('f-author', 'author', 'G. Rossi', {
          links: [
            {
              resultPath: ['document', 'author'],
              evidenceAnchorId: 'a_p1_s0',
              precision: 'segment',
              verbatim: true,
            },
          ],
        }),
      ]),
      snapshotVersion: 1,
      feedbackVersion: 2,
    }
    const snap2Page: DurablePage = {
      ...makePage('ext-hist', 'rev-3', [
        makeValue('f-author', 'author', 'Giovanni Rossi'),
      ]),
      snapshotVersion: 2,
      feedbackVersion: 5,
    }
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'ext-hist',
          createdAt: '2026-12-01T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: false,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [
        { id: 's1', version: 1, valueCount: 1 },
        { id: 's2', version: 2, valueCount: 1 },
      ],
    } as never)
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (_id, query) =>
      Number((query as { snapshotVersion?: number }).snapshotVersion) === 1 ? snap1Page : snap2Page,
    )
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([
      {
        schemaRevisionId: 'rev-3',
        extractionSchemaId: 'schema-1',
        revisionNumber: 3,
        origin: 'researcher-edit',
        createdAt: '2026-12-01T09:00:00Z',
        stabilisedAt: null,
        recordScope: 'document',
        summary: 'Initial',
      },
    ])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockResolvedValue(rev3)

    const onSelectEvidence = vi.fn()
    const onOpenTarget = vi.fn()
    const onReviewField = vi.fn()

    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-hist"
        request={{
          mode: 'runs',
          baselineKey: 'ext-hist@s2:latest',
          targetKey: 'ext-hist@s1:latest',
        }}
        onSelectEvidence={onSelectEvidence}
        onOpenTarget={onOpenTarget}
        onReviewField={onReviewField}
      />,
    )

    // Wait for intermediate snapshot diff to render.
    expect(await screen.findByText(/1 of 2 fields changed/i)).toBeVisible()

    // #6: Clicking evidence from intermediate snapshot 1 passes inherited currentSource: false!
    const sourceBtn = await screen.findByRole('button', { name: /Highlight .* evidence in document/i })
    fireEvent.click(sourceBtn)
    expect(onSelectEvidence).toHaveBeenCalledWith(
      'a_p1_s0',
      undefined,
      expect.anything(),
      expect.objectContaining({ extractionId: 'ext-hist', currentSource: false }),
    )

    // #16: Clicking Open in Results preserves snapshotVersion 1 + feedbackVersion 2 (never undefined)!
    fireEvent.click(screen.getByRole('button', { name: 'Open in Results' }))
    expect(onOpenTarget).toHaveBeenCalledWith('ext-hist', { snapshotVersion: 1, feedbackVersion: 2 })

    // #16: Expanding row and clicking Review field preserves snapshotVersion 1 + feedbackVersion 2!
    fireEvent.click(screen.getByRole('button', { name: /author/i, expanded: false }))
    fireEvent.click(await screen.findByRole('button', { name: /Review in Results/i }))
    expect(onReviewField).toHaveBeenCalledWith('ext-hist', 'v-f-author', { snapshotVersion: 1, feedbackVersion: 2 })
  })

  it('shows mixed producing revisions and definition-only differences when values are identical', async () => {
    const rev1: SchemaRevision = {
      ...rev3,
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
        { id: 'f-year', name: 'year', type: 'string', description: 'Four-digit normalized year' },
      ],
    }
    const page1 = makePage('run-1', 'rev-1', [
      makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'rev-1', selectionId: 'sel-a' }),
      makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-1', selectionId: 'sel-a' }),
    ])
    const page2 = makePage('run-2', 'rev-2', [
      makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'rev-1', selectionId: 'sel-a' }),
      makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-2', selectionId: 'sel-b' }),
    ])

    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Catalogo.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="run-2"
        preloadedTargets={[
          { key: 'run-2', extractionId: 'run-2', label: 'Run #2 · rev 2', strategy: 'ARTICLE', schemaRevisionId: 'rev-2' },
          { key: 'run-1', extractionId: 'run-1', label: 'Run #1 · rev 1', strategy: 'ARTICLE', schemaRevisionId: 'rev-1' },
        ]}
        preloadedPages={new Map([['run-1', page1], ['run-2', page2]])}
        preloadedRevisions={new Map([['rev-1', rev1], ['rev-2', rev2]])}
        request={{ mode: 'runs', baselineKey: 'run-1', targetKey: 'run-2' }}
      />,
    )

    expect(await screen.findByText(/No value differences\. Producing template definitions differ\./)).toBeVisible()
    expect(screen.getByText(/Later results contain multiple producing template revisions \(revision 1, revision 2\)\./)).toBeVisible()
    expect(screen.getByRole('button', { name: /Changed values \(0\)/i })).toBeVisible()
    // Mixed revisions notice stays visible regardless of filter.
    fireEvent.click(screen.getByRole('button', { name: /All \(2\)/i }))
    expect(screen.getByText(/Later results contain multiple producing template revisions/)).toBeVisible()
    expect(screen.getByText('year')).toBeVisible()
    expect(screen.getByText('Template edited')).toBeVisible()
  })

  it('preserves unfinalized requested cuts and reviewed basis without URL clobbering, and supports Refresh', async () => {
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId, query) => {
      const snap = Number((query as { snapshotVersion?: number } | undefined)?.snapshotVersion ?? 1)
      const fb = Number((query as { feedbackVersion?: number } | undefined)?.feedbackVersion ?? 0)
      if (extractionId === 'ext-old') {
        return {
          ...makePage('ext-old', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi', { schemaRevisionId: 'rev-3' })]),
          snapshotVersion: snap,
          feedbackVersion: fb,
        }
      }
      return {
        ...makePage('ext-new', 'rev-3', [
          makeValue('f-author', 'author', 'G. Rossi', {
            schemaRevisionId: 'rev-3',
            correction: {
              revision: 1,
              decision: { action: 'EDITED', value: 'Giovanni Rossi', included: true, evidence: [] },
            } as unknown as SavedValue['correction'],
          }),
        ]),
        snapshotVersion: snap,
        feedbackVersion: fb,
      }
    })
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: true,
      extractions: [
        {
          extractionId: 'ext-new',
          createdAt: '2026-12-05T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHead').mockResolvedValue({
      projectId: 'proj-1',
      sourceDocumentId: 'doc-1',
      extractionId: 'ext-old',
      status: 'COMPLETED',
      strategy: 'ARTICLE',
      controlVersion: 1,
      snapshotVersion: 2,
      feedbackVersion: 1,
    } as never)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [],
    } as never)
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([
      {
        schemaRevisionId: 'rev-3',
        extractionSchemaId: 'schema-1',
        revisionNumber: 3,
        origin: 'researcher-edit',
        createdAt: '2026-12-01T09:00:00Z',
        stabilisedAt: null,
        recordScope: 'document',
        summary: 'Initial',
      },
    ])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockResolvedValue(rev3)

    const onCompareChange = vi.fn()
    const onOpenTarget = vi.fn()

    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-new"
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-old',
          targetExtractionId: 'ext-new',
          baselineCut: { snapshotVersion: 2, feedbackVersion: 1 },
          targetCut: { snapshotVersion: 3, feedbackVersion: 4 },
          basis: 'reviewed',
        }}
        onCompareChange={onCompareChange}
        onOpenTarget={onOpenTarget}
      />,
    )

    // Reviewed basis shows the edited diff ("G." -> "Giovanni" Rossi), proving basis was synced from request.
    expect(await screen.findByText(/1 of 2 fields changed/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'With your edits' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('Giovanni')).toBeVisible()
    // Explicit cuts were sent to readValues (including ext-old which wasn't in the 100-run history list).
    expect(readValues).toHaveBeenCalledWith(
      'ext-old',
      expect.objectContaining({ snapshotVersion: 2, feedbackVersion: 1 }),
      expect.anything(),
    )
    expect(readValues).toHaveBeenCalledWith(
      'ext-new',
      expect.objectContaining({ snapshotVersion: 3, feedbackVersion: 4 }),
      expect.anything(),
    )
    // Emitted URL state preserves both cuts and basis without clobbering.
    expect(onCompareChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'runs',
        baselineExtractionId: 'ext-old',
        targetExtractionId: 'ext-new',
        baselineCut: { snapshotVersion: 2, feedbackVersion: 1 },
        targetCut: { snapshotVersion: 3, feedbackVersion: 4 },
        basis: 'reviewed',
      }),
    )
    // Open in Results opens the pinned cut; Review current value opens the live extraction.
    fireEvent.click(screen.getByRole('button', { name: 'Open in Results' }))
    expect(onOpenTarget).toHaveBeenCalledWith('ext-new', { snapshotVersion: 3, feedbackVersion: 4 })
    fireEvent.click(screen.getByRole('button', { name: 'Review current value' }))
    expect(onOpenTarget).toHaveBeenCalledWith('ext-new')

    // Clicking Refresh re-reads the values.
    const callsBeforeRefresh = readValues.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    await waitFor(() => expect(readValues.mock.calls.length).toBeGreaterThan(callsBeforeRefresh))
  })

  it('pins explicit feedbackVersion 0 separately from snapshot-only options (R1-4), blocks failed runs (R1-12), and retains cross-schema revisions in Template mode (R1-15)', async () => {
    const revForeign: SchemaRevision = {
      ...rev5,
      schemaRevisionId: 'rev-foreign',
      extractionSchemaId: 'schema-foreign',
      revisionNumber: 2,
    }
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId, query) => {
      const snap = Number((query as { snapshotVersion?: number } | undefined)?.snapshotVersion ?? 2)
      const fb = (query as { feedbackVersion?: number } | undefined)?.feedbackVersion
      return {
        ...makePage(extractionId, extractionId === 'ext-a' ? 'rev-3' : 'rev-foreign', [
          makeValue('f-author', 'author', fb === 0 ? 'Raw v0' : 'Edited latest', {
            schemaRevisionId: extractionId === 'ext-a' ? 'rev-3' : 'rev-foreign',
          }),
        ]),
        snapshotVersion: snap,
        feedbackVersion: fb ?? 5,
        schemaRevisions:
          extractionId === 'ext-a'
            ? [{ schemaRevisionId: 'rev-3', extractionSchemaId: 'schema-1', name: 'A', revisionNumber: 3, recordScope: 'document' }]
            : [{ schemaRevisionId: 'rev-foreign', extractionSchemaId: 'schema-foreign', name: 'Foreign', revisionNumber: 2, recordScope: 'document' }],
      } as unknown as DurablePage
    })
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'ext-failed',
          createdAt: '2026-12-06T10:00:00Z',
          status: 'FAILED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-a',
          createdAt: '2026-12-05T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-b',
          createdAt: '2026-12-04T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-foreign', revisionNumber: 2 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [
        { id: 's1', version: 1, valueCount: 1 },
        { id: 's2', version: 2, valueCount: 1 },
      ],
    } as never)
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([summaries[1]!])
    const getRev = vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, family, revId) => {
      if (family === 'schema-foreign' && revId === 'rev-foreign') return revForeign
      if (family === 'schema-1' && revId === 'rev-3') return rev3
      throw new Error(`Unexpected family ${family} for ${revId}`)
    })

    // R1-4 + R1-15: Request explicit feedbackVersion: 0 on ext-a (which has multi-snapshot history) vs ext-b (foreign schema)
    const { rerender } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-a"
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-a',
          baselineCut: { snapshotVersion: 2, feedbackVersion: 0 },
          targetExtractionId: 'ext-b',
        }}
      />,
    )

    expect(await screen.findByText(/of 3 fields changed/)).toBeVisible()
    expect(readValues).toHaveBeenCalledWith(
      'ext-a',
      expect.objectContaining({ snapshotVersion: 2, feedbackVersion: 0 }),
      expect.anything(),
    )

    // Switching to Template mode keeps rev-foreign loaded without requesting it under schema-1!
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    await waitFor(() => {
      expect(getRev).not.toHaveBeenCalledWith('proj-1', 'schema-1', 'rev-foreign', expect.anything())
    })

    // R1-12 + R2-7: Requesting a known FAILED extraction never synthesizes it, never substitutes another run, and shows an alert.
    readValues.mockClear()
    const onCompareChange = vi.fn()
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-a"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-failed',
          targetExtractionId: 'ext-a',
        }}
      />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/failed and cannot be compared/i)
    expect(readValues).not.toHaveBeenCalled()
    expect(onCompareChange).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Export comparison' })).not.toBeInTheDocument()
  })

  it('retains pinned cuts across Results -> Template -> Results round trip (R2-6)', async () => {
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId, query) => ({
      ...makePage(extractionId, 'rev-3', [makeValue('f-author', 'author', extractionId, { schemaRevisionId: 'rev-3' })]),
      snapshotVersion: Number((query as { snapshotVersion?: number } | undefined)?.snapshotVersion ?? 1),
      feedbackVersion: Number((query as { feedbackVersion?: number } | undefined)?.feedbackVersion ?? 0),
    }))
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'ext-x',
          createdAt: '2026-12-01T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-y',
          createdAt: '2026-12-02T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [],
    } as never)
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([summaries[1]!])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockResolvedValue(rev3)

    const { rerender } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-y"
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-x',
          baselineCut: { snapshotVersion: 1, feedbackVersion: 0 },
          targetExtractionId: 'ext-y',
          targetCut: { snapshotVersion: 1, feedbackVersion: 3 },
        }}
      />,
    )

    expect(await screen.findByText(/1 of 2 fields changed/)).toBeVisible()

    // Switch to Template (simulating host updating request prop to template-only route), then back to Results.
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-y"
        request={{
          mode: 'template',
          fromRevisionId: 'rev-3',
          toRevisionId: 'rev-3',
        }}
      />,
    )
    readValues.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Results' }))
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'Earlier' })).toHaveValue('ext-x@s1:f0')
      expect(screen.getByRole('combobox', { name: 'Later' })).toHaveValue('ext-y@s1:f3')
    })
    expect(readValues).not.toHaveBeenCalledWith('ext-x', {}, expect.anything())
    expect(readValues).not.toHaveBeenCalledWith('ext-y', {}, expect.anything())
  })

  it('preserves @sN:latest when readHistorySummary fails (R3-4) and across Template switch before resolution (R3-6)', async () => {
    const snap2Deferred = Promise.withResolvers<DurablePage>()
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId, query) => {
      const snap = (query as { snapshotVersion?: number } | undefined)?.snapshotVersion
      if (snap === 2) return await snap2Deferred.promise
      return {
        ...makePage(extractionId, 'rev-3', [makeValue('f-author', 'author', 'Current', { schemaRevisionId: 'rev-3' })]),
        snapshotVersion: snap ?? 3,
        feedbackVersion: 1,
      }
    })
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'ext-snap',
          createdAt: '2026-12-05T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    // Simulate readHistorySummary failure!
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockRejectedValue(new Error('Summary offline'))
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([summaries[1]!])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockResolvedValue(rev3)

    const onCompareChange = vi.fn()
    const { rerender } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-snap"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-snap',
          baselineKey: 'ext-snap@s2:latest',
          targetExtractionId: 'ext-snap',
          targetCut: { snapshotVersion: 3, feedbackVersion: 1 },
        }}
      />,
    )

    // R3-4: Even though readHistorySummary failed, snapshotVersion 2 is synthesized and requested directly.
    await waitFor(() => {
      expect(readValues).toHaveBeenCalledWith('ext-snap', { snapshotVersion: 2 }, expect.anything())
    })
    expect(readValues).not.toHaveBeenCalledWith('ext-snap', {}, expect.anything())
    // Never emitted a bare live URL while awaiting snapshot 2's feedbackVersion.
    expect(onCompareChange).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'runs' }))

    // R3-6: Switch to Template BEFORE snapshot 2 resolves, propagate template route, then return to Results.
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-snap"
        onCompareChange={onCompareChange}
        request={{
          mode: 'template',
          fromRevisionId: 'rev-3',
          toRevisionId: 'rev-3',
        }}
      />,
    )
    readValues.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Results' }))
    await waitFor(() => {
      expect(readValues).toHaveBeenCalledWith('ext-snap', { snapshotVersion: 2 }, expect.anything())
    })
    expect(readValues).not.toHaveBeenCalledWith('ext-snap', {}, expect.anything())
    snap2Deferred.resolve({
      ...makePage('ext-snap', 'rev-3', [makeValue('f-author', 'author', 'Snap 2', { schemaRevisionId: 'rev-3' })]),
      snapshotVersion: 2,
      feedbackVersion: 4,
    })
    expect(await screen.findByText(/1 of 2 fields changed/)).toBeVisible()
  })

  it('disables Swap while blocked on a failed run (R3-5), emits both cross-schema family IDs (R3-9), and preserves failed Refresh over stale cache (R3-11)', async () => {
    const revForeign: SchemaRevision = {
      ...rev5,
      schemaRevisionId: 'rev-foreign-r3',
      extractionSchemaId: 'schema-foreign-r3',
      revisionNumber: 2,
    }
    const catalogRefreshDeferred =
      Promise.withResolvers<Awaited<ReturnType<typeof durableApi.readDocumentHistory>>>()
    let historyCalls = 0
    const historyPayload = {
      truncated: false,
      extractions: [
        {
          extractionId: 'ext-fail-r3',
          createdAt: '2026-12-06T10:00:00Z',
          status: 'FAILED' as const,
          strategy: 'ARTICLE' as const,
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-ok-1',
          createdAt: '2026-12-05T10:00:00Z',
          status: 'COMPLETED' as const,
          strategy: 'ARTICLE' as const,
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-ok-2',
          createdAt: '2026-12-04T10:00:00Z',
          status: 'COMPLETED' as const,
          strategy: 'ARTICLE' as const,
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-foreign-r3', revisionNumber: 2 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    }
    vi.spyOn(durableApi, 'readDocumentHistory').mockImplementation(async () => {
      historyCalls += 1
      if (historyCalls === 2) return await catalogRefreshDeferred.promise
      return historyPayload
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [],
    } as never)
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([summaries[1]!])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, family, revId) => {
      if (family === 'schema-foreign-r3' && revId === 'rev-foreign-r3') return revForeign
      return rev3
    })

    let failReads = false
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId, query) => {
      if (failReads) throw new Error('Extraction deleted on server.')
      const snap = Number((query as { snapshotVersion?: number } | undefined)?.snapshotVersion ?? 1)
      const fb = Number((query as { feedbackVersion?: number } | undefined)?.feedbackVersion ?? 1)
      return {
        ...makePage(extractionId, extractionId === 'ext-ok-2' ? 'rev-foreign-r3' : 'rev-3', [
          makeValue('f-author', 'author', extractionId, {
            schemaRevisionId: extractionId === 'ext-ok-2' ? 'rev-foreign-r3' : 'rev-3',
          }),
        ]),
        snapshotVersion: snap,
        feedbackVersion: fb,
        schemaRevisions:
          extractionId === 'ext-ok-2'
            ? [{ schemaRevisionId: 'rev-foreign-r3', extractionSchemaId: 'schema-foreign-r3', name: 'Foreign', revisionNumber: 2, recordScope: 'document' }]
            : [{ schemaRevisionId: 'rev-3', extractionSchemaId: 'schema-1', name: 'Local', revisionNumber: 3, recordScope: 'document' }],
      } as unknown as DurablePage
    })

    const onCompareChange = vi.fn()
    const { rerender } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-ok-1"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-fail-r3',
          targetExtractionId: 'ext-ok-1',
        }}
      />,
    )

    // R3-5: Blocked on failed baseline — Swap must be disabled and changing the non-failed side does NOT unblock!
    expect(await screen.findByRole('alert')).toHaveTextContent(/failed and cannot be compared/i)
    const swapBtn = screen.getByRole('button', { name: 'Swap earlier and later runs' })
    expect(swapBtn).toBeDisabled()
    fireEvent.click(swapBtn)
    expect(readValues).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Export comparison' })).not.toBeInTheDocument()

    // Changing Later does NOT clear the failed Earlier block
    fireEvent.change(screen.getByRole('combobox', { name: 'Later' }), { target: { value: 'ext-ok-2' } })
    expect(readValues).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(/failed and cannot be compared/i)

    // Explicitly replacing Earlier with a valid run unblocks comparison!
    fireEvent.change(screen.getByRole('combobox', { name: 'Earlier' }), { target: { value: 'ext-ok-1' } })
    expect(await screen.findByText(/of 3 fields changed/)).toBeVisible()

    // R3-9: Switching to Template across schema-1 and schema-foreign-r3 emits BOTH fromSchemaId and toSchemaId!
    onCompareChange.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    await waitFor(() => {
      expect(onCompareChange).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'template',
          fromSchemaId: 'schema-1',
          toSchemaId: 'schema-foreign-r3',
        }),
      )
    })

    // R3-11: Pin a cached cut pair, click Refresh, fail fresh read BEFORE catalog refresh settles;
    // when catalog refresh settles, the failed-refresh error must stay visible and never restore stale cache!
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-ok-1"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-ok-1',
          baselineCut: { snapshotVersion: 1, feedbackVersion: 1 },
          targetExtractionId: 'ext-ok-2',
          targetCut: { snapshotVersion: 1, feedbackVersion: 1 },
        }}
      />,
    )
    expect(await screen.findByText(/of 3 fields changed/)).toBeVisible()

    failReads = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Extraction deleted on server\./)

    // Resolve concurrent catalog refresh after the page read already rejected: error must remain!
    catalogRefreshDeferred.resolve(historyPayload)
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Extraction deleted on server\./)
    })
    expect(screen.queryByRole('button', { name: 'Export comparison' })).not.toBeInTheDocument()
  })

  it('retains failed-run blocking across Results -> Template -> Results (R4-2) and resolves cross-schema families before emitting Template route (R4-4)', async () => {
    const revForeign: SchemaRevision = {
      ...rev5,
      schemaRevisionId: 'rev-foreign-r4',
      extractionSchemaId: 'schema-foreign-r4',
      revisionNumber: 2,
    }
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'ext-fail-r4',
          createdAt: '2026-12-06T10:00:00Z',
          status: 'FAILED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-local-r4',
          createdAt: '2026-12-05T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-foreign-r4',
          createdAt: '2026-12-04T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-foreign-r4', revisionNumber: 2 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [],
    } as never)
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([summaries[1]!])
    const getRev = vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, family, revId) => {
      if (family === 'schema-foreign-r4' && revId === 'rev-foreign-r4') return revForeign
      if (family === 'schema-1' && revId === 'rev-3') return rev3
      throw new Error(`Wrong family ${family} for ${revId}`)
    })

    const foreignPageDeferred = Promise.withResolvers<DurablePage>()
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => {
      if (extractionId === 'ext-foreign-r4') return await foreignPageDeferred.promise
      return {
        ...makePage('ext-local-r4', 'rev-3', [makeValue('f-author', 'author', 'Local', { schemaRevisionId: 'rev-3' })]),
        schemaRevisions: [{ schemaRevisionId: 'rev-3', extractionSchemaId: 'schema-1', name: 'Local', revisionNumber: 3, recordScope: 'document' }],
      } as unknown as DurablePage
    })

    // R4-2: Open with failed earlier run, switch to Template (propagating template route) and back to Results without replacing.
    const onCompareChange = vi.fn()
    const { rerender } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-local-r4"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-fail-r4',
          targetExtractionId: 'ext-local-r4',
        }}
      />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/failed and cannot be compared/i)
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-local-r4"
        onCompareChange={onCompareChange}
        request={{
          mode: 'template',
          fromRevisionId: 'rev-3',
          toRevisionId: 'rev-3',
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Results' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/failed and cannot be compared/i)
    expect(readValues).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Export comparison' })).not.toBeInTheDocument()

    // R4-4: Select cross-schema runs and immediately switch to Template BEFORE foreign page read resolves!
    onCompareChange.mockClear()
    getRev.mockClear()
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-local-r4"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-local-r4',
          targetExtractionId: 'ext-foreign-r4',
        }}
      />,
    )
    await waitFor(() => expect(readValues).toHaveBeenCalledWith('ext-foreign-r4', {}, expect.anything()))
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    // While foreign page metadata is still pending, never call getSchemaRevision with wrong family or emit incomplete route!
    expect(getRev).not.toHaveBeenCalledWith('proj-1', 'schema-1', 'rev-foreign-r4', expect.anything())
    expect(onCompareChange).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'template' }))

    // Once the preserved pending page read resolves, Template emits BOTH family IDs and loads cleanly!
    foreignPageDeferred.resolve({
      ...makePage('ext-foreign-r4', 'rev-foreign-r4', [makeValue('f-author', 'author', 'Foreign', { schemaRevisionId: 'rev-foreign-r4' })]),
      schemaRevisions: [{ schemaRevisionId: 'rev-foreign-r4', extractionSchemaId: 'schema-foreign-r4', name: 'Foreign', revisionNumber: 2, recordScope: 'document' }],
    } as unknown as DurablePage)
    await waitFor(() => {
      expect(onCompareChange).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'template',
          fromRevisionId: 'rev-3',
          toRevisionId: 'rev-foreign-r4',
          fromSchemaId: 'schema-1',
          toSchemaId: 'schema-foreign-r4',
        }),
      )
    })
    expect(getRev).not.toHaveBeenCalledWith('proj-1', 'schema-1', 'rev-foreign-r4', expect.anything())
  })

  it('does not leak previous run pair into Template on switch (R5-2), disables export on incompatible strategies (R5-8), and blocks foreign-document extraction links (R5-9)', async () => {
    const revOther: SchemaRevision = {
      ...rev5,
      schemaRevisionId: 'rev-c-r5',
      extractionSchemaId: 'schema-c-r5',
      revisionNumber: 1,
    }
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'ext-a-r5',
          createdAt: '2026-12-05T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-b-r5',
          createdAt: '2026-12-04T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-c-r5',
          createdAt: '2026-12-03T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-c-r5', revisionNumber: 1 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [],
    } as never)
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([summaries[1]!])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, family, revId) => {
      if (family === 'schema-c-r5' && revId === 'rev-c-r5') return revOther
      if (family === 'schema-1' && revId === 'rev-3') return rev3
      throw new Error(`Wrong family ${family} for ${revId}`)
    })

    const cDeferred = Promise.withResolvers<DurablePage>()
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => {
      if (extractionId === 'ext-c-r5') return await cDeferred.promise
      return {
        ...makePage(extractionId, 'rev-3', [makeValue('f-author', 'author', extractionId, { schemaRevisionId: 'rev-3' })]),
        schemaRevisions: [{ schemaRevisionId: 'rev-3', extractionSchemaId: 'schema-1', name: 'Local', revisionNumber: 3, recordScope: 'document' }],
      } as unknown as DurablePage
    })

    // R5-2: Load A/B, then switch baseline to C (different schema) and immediately click Template before C finishes!
    const onCompareChange = vi.fn()
    const { rerender } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-b-r5"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-a-r5',
          targetExtractionId: 'ext-b-r5',
        }}
      />,
    )
    expect(await screen.findByText(/1 of 2 fields changed/)).toBeVisible()
    onCompareChange.mockClear()

    fireEvent.change(screen.getByRole('combobox', { name: 'Earlier' }), { target: { value: 'ext-c-r5' } })
    await waitFor(() => expect(readValues).toHaveBeenCalledWith('ext-c-r5', {}, expect.anything()))
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    // Must NOT emit stale A/B template route while C/B is still loading!
    expect(onCompareChange).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'template' }))

    cDeferred.resolve({
      ...makePage('ext-c-r5', 'rev-c-r5', [makeValue('f-author', 'author', 'C', { schemaRevisionId: 'rev-c-r5' })]),
      schemaRevisions: [{ schemaRevisionId: 'rev-c-r5', extractionSchemaId: 'schema-c-r5', name: 'Other', revisionNumber: 1, recordScope: 'document' }],
    } as unknown as DurablePage)
    await waitFor(() => {
      expect(onCompareChange).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'template',
          fromRevisionId: 'rev-c-r5',
          toRevisionId: 'rev-3',
          fromSchemaId: 'schema-c-r5',
          toSchemaId: 'schema-1',
        }),
      )
    })

    // R5-9: Explicitly requesting an extraction ID absent from a complete document history is blocked without calling readValues!
    readValues.mockClear()
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-b-r5"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-other-doc',
          targetExtractionId: 'ext-b-r5',
        }}
      />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/does not belong to this document/i)
    expect(readValues).not.toHaveBeenCalledWith('ext-other-doc', expect.anything(), expect.anything())
    expect(screen.queryByRole('button', { name: 'Export comparison' })).not.toBeInTheDocument()

    // R5-8: Incompatible Article vs Catalog disables the Export comparison button
    const catRev: SchemaRevision = { ...rev3, schemaRevisionId: 'rev-cat-r5', recordScope: 'records' }
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-2"
        sourceDocumentName="Mixed.pdf"
        extractionSchemaId="schema-1"
        preloadedTargets={[
          { key: 'art-1', extractionId: 'art-1', label: 'Article', strategy: 'ARTICLE', schemaRevisionId: 'rev-3' },
          { key: 'cat-1', extractionId: 'cat-1', label: 'Catalog', strategy: 'CATALOG', schemaRevisionId: 'rev-cat-r5' },
        ]}
        preloadedPages={
          new Map([
            ['art-1', makePage('art-1', 'rev-3', [makeValue('f-author', 'author', 'A', { schemaRevisionId: 'rev-3' })])],
            ['cat-1', makePage('cat-1', 'rev-cat-r5', [makeValue('f-author', 'author', 'B', { recordId: 'r1', path: ['records', 0, 'author'], schemaRevisionId: 'rev-cat-r5' })])],
          ])
        }
        preloadedRevisions={new Map([['rev-3', rev3], ['rev-cat-r5', catRev]])}
        request={{ mode: 'runs', baselineKey: 'art-1', targetKey: 'cat-1' }}
      />,
    )
    expect(await screen.findByText(/incompatible strategies/i)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Export comparison' })).toBeDisabled()
  })

  it('keeps selected snapshot revision in Template when revision fetch fails (R6-3), serializes family IDs for same-family links (R6-9), and preserves verified out-of-window baseline + strategy (R6-6, R6-8)', async () => {
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: true,
      extractions: [
        {
          extractionId: 'ext-resumed-r6',
          createdAt: '2026-12-05T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          // Ascending history order: rev-1 first, rev-missing-r2 second!
          schemaRevisions: [
            { schemaRevisionId: 'rev-1', revisionNumber: 1 },
            { schemaRevisionId: 'rev-missing-r2', revisionNumber: 2 },
          ],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'ext-cur-r6',
          createdAt: '2026-12-06T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [],
    } as never)
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([summaries[1]!])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockImplementation(async (_proj, _fam, revId) => {
      if (revId === 'rev-3') return rev3
      throw new Error(`Revision ${revId} unavailable`)
    })
    vi.spyOn(durableApi, 'readDurableHead').mockResolvedValue({
      projectId: 'proj-1',
      sourceDocumentId: 'doc-1',
      extractionId: 'ext-oow-r6',
      status: 'COMPLETED',
      strategy: 'ARTICLE',
      controlVersion: 1,
      snapshotVersion: 2,
      feedbackVersion: 1,
    } as never)
    const readValues = vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId, query) => {
      const snap = Number((query as { snapshotVersion?: number } | undefined)?.snapshotVersion ?? 1)
      const fb = Number((query as { feedbackVersion?: number } | undefined)?.feedbackVersion ?? 0)
      if (extractionId === 'ext-resumed-r6') {
        return {
          ...makePage('ext-resumed-r6', 'rev-missing-r2', [
            makeValue('f-author', 'author', 'Snap R2', { schemaRevisionId: 'rev-missing-r2' }),
          ]),
          snapshotVersion: snap,
          feedbackVersion: fb,
          schemaRevisions: [
            { schemaRevisionId: 'rev-1', extractionSchemaId: 'schema-1', name: 'Main', revisionNumber: 1, recordScope: 'document' },
            { schemaRevisionId: 'rev-missing-r2', extractionSchemaId: 'schema-1', name: 'Main', revisionNumber: 2, recordScope: 'document' },
          ],
        } as unknown as DurablePage
      }
      if (extractionId === 'ext-oow-r6') {
        return {
          ...makePage('ext-oow-r6', 'rev-oow-missing', [
            // Production Article path ['records', 0, 'author'] with unavailable schema revision (R6-6)
            makeValue('f-author', 'author', 'Out of window', {
              recordId: 'rec-0',
              path: ['records', 0, 'author'],
              schemaRevisionId: 'rev-oow-missing',
            }),
          ]),
          snapshotVersion: snap,
          feedbackVersion: fb,
        } as unknown as DurablePage
      }
      return {
        ...makePage('ext-cur-r6', 'rev-3', [
          makeValue('f-author', 'author', 'Current', { schemaRevisionId: 'rev-3' }),
        ]),
        snapshotVersion: snap,
        feedbackVersion: fb,
        schemaRevisions: [
          { schemaRevisionId: 'rev-3', extractionSchemaId: 'schema-1', name: 'Main', revisionNumber: 3, recordScope: 'document' },
        ],
      } as unknown as DurablePage
    })

    const onCompareChange = vi.fn()
    const { rerender } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-cur-r6"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-resumed-r6',
          targetExtractionId: 'ext-cur-r6',
        }}
      />,
    )
    expect(await screen.findByText(/1 of 2 fields changed/)).toBeVisible()

    // R6-3 + R6-9: Switching to Template when getSchemaRevision('rev-missing-r2') failed MUST still use
    // rev-missing-r2 (NOT ascending first history revision rev-1) and emit BOTH fromSchemaId and toSchemaId!
    onCompareChange.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    await waitFor(() => {
      expect(onCompareChange).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'template',
          fromRevisionId: 'rev-missing-r2',
          toRevisionId: 'rev-3',
          fromSchemaId: 'schema-1',
          toSchemaId: 'schema-1',
        }),
      )
    })

    // R6-6 + R6-8: Navigate while mounted with loaded truncated history to a previously unverified out-of-window
    // Article baseline + pinned cut; after readHead verifies membership & strategy, Compare must select ext-oow-r6
    // (NOT a fallback in-window run), keep Export enabled (not rejected as Catalog), and emit its pinned cut!
    readValues.mockClear()
    onCompareChange.mockClear()
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-cur-r6"
        onCompareChange={onCompareChange}
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-oow-r6',
          baselineCut: { snapshotVersion: 2, feedbackVersion: 1 },
          targetExtractionId: 'ext-cur-r6',
        }}
      />,
    )
    await waitFor(() => {
      expect(readValues).toHaveBeenCalledWith(
        'ext-oow-r6',
        expect.objectContaining({ snapshotVersion: 2, feedbackVersion: 1 }),
        expect.anything(),
      )
    })
    expect(await screen.findByText(/1 of 2 fields changed/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Export comparison' })).not.toBeDisabled()
    expect(onCompareChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'runs',
        baselineExtractionId: 'ext-oow-r6',
        baselineCut: { snapshotVersion: 2, feedbackVersion: 1 },
        targetExtractionId: 'ext-cur-r6',
      }),
    )
  })

  it('shows producing-revision template changes when snapshot contexts match (R7-6) and allows Retry after temporary membership verification error (R7-8)', async () => {
    // R7-6: Both snapshots have context rev-2, earlier retains title@rev-1 while later produces heading@rev-2
    const r1: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r7-doc-1',
      revisionNumber: 1,
      schemaNodes: [{ id: 'f-t', name: 'title', type: 'string' }],
    }
    const r2: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r7-doc-2',
      revisionNumber: 2,
      schemaNodes: [{ id: 'f-t', name: 'heading', type: 'string' }],
    }
    const { unmount } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="SameCtx.pdf"
        extractionSchemaId="schema-1"
        preloadedTargets={[
          { key: 'run-a', extractionId: 'run-a', label: 'Earlier', strategy: 'ARTICLE', schemaRevisionId: 'r7-doc-2' },
          { key: 'run-b', extractionId: 'run-b', label: 'Later', strategy: 'ARTICLE', schemaRevisionId: 'r7-doc-2' },
        ]}
        preloadedPages={
          new Map([
            ['run-a', makePage('run-a', 'r7-doc-2', [makeValue('f-t', 'title', 'Same', { schemaRevisionId: 'r7-doc-1', node: r1.schemaNodes[0]! })])],
            ['run-b', makePage('run-b', 'r7-doc-2', [makeValue('f-t', 'heading', 'Same', { schemaRevisionId: 'r7-doc-2', node: r2.schemaNodes[0]! })])],
          ])
        }
        preloadedRevisions={new Map([['r7-doc-1', r1], ['r7-doc-2', r2]])}
        request={{ mode: 'runs', baselineKey: 'run-a', targetKey: 'run-b' }}
      />,
    )
    expect(await screen.findByText(/No value differences\. Producing template definitions differ\./)).toBeVisible()
    const seeBtn = screen.getByRole('button', { name: 'See template changes' })
    expect(seeBtn).toBeVisible()
    fireEvent.click(seeBtn)
    expect(await screen.findByText(/heading/i)).toBeVisible()
    unmount()

    // R7-8: Temporary 503 during out-of-window readHead verification shows retryable error (NOT "does not belong to this document"),
    // and clicking Retry verifies and loads the comparison cleanly.
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: true,
      extractions: [
        {
          extractionId: 'ext-cur-r7',
          createdAt: '2026-12-06T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: 'rev-3', revisionNumber: 3 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      selections: [],
      finalizations: [],
      snapshots: [],
    } as never)
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([summaries[1]!])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockResolvedValue(rev3)
    let failHead = true
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation(async () => {
      if (failHead) {
        failHead = false
        throw new Error('Service temporarily unavailable (503)')
      }
      return {
        projectId: 'proj-1',
        sourceDocumentId: 'doc-1',
        extractionId: 'ext-oow-r7',
        status: 'COMPLETED',
        strategy: 'ARTICLE',
        controlVersion: 1,
        snapshotVersion: 1,
        feedbackVersion: 0,
      } as never
    })
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => ({
      ...makePage(extractionId, 'rev-3', [
        makeValue('f-author', 'author', extractionId, { schemaRevisionId: 'rev-3' }),
      ]),
      snapshotVersion: 1,
      feedbackVersion: 0,
    }))

    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Pamphlet.pdf"
        extractionSchemaId="schema-1"
        shownExtractionId="ext-cur-r7"
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-oow-r7',
          targetExtractionId: 'ext-cur-r7',
        }}
      />,
    )
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Service temporarily unavailable \(503\)/)
    expect(alert).not.toHaveTextContent(/does not belong to this document/i)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/1 of 2 fields changed/)).toBeVisible()
  })

  it('blocks unpublished running cuts (R9-1), keeps nested renames off parent badges (R9-4), and discloses unreadable coverage in summaries (R9-5)', async () => {
    // R9-1: Completed Article vs unpublished running Article (snapshotVersion: 0) must block instead of reporting lost values
    const r91Rev: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r9-1-rev',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    }
    const { unmount: unmountUnpub } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId={null}
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        preloadedTargets={[
          { key: 'base', extractionId: 'ext-done', label: 'Completed run', strategy: 'ARTICLE', schemaRevisionId: 'r9-1-rev' },
          { key: 'targ', extractionId: 'ext-running', label: 'Running run', strategy: 'ARTICLE', schemaRevisionId: 'r9-1-rev' },
        ]}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'base',
              {
                ...makePage('ext-done', 'r9-1-rev', [makeValue('f-title', 'title', 'Saved Title', { schemaRevisionId: 'r9-1-rev', node: r91Rev.schemaNodes[0]! })]),
                status: 'COMPLETED',
                snapshotVersion: 1,
              },
            ],
            [
              'targ',
              {
                ...makePage('ext-running', 'r9-1-rev', []),
                status: 'RUNNING',
                snapshotVersion: 0,
              },
            ],
          ])
        }
        preloadedRevisions={new Map([['r9-1-rev', r91Rev]])}
        request={{ mode: 'runs', baselineKey: 'base', targetKey: 'targ' }}
      />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/Saved results are not available yet/)
    expect(screen.queryByText(/lost/i)).not.toBeInTheDocument()
    unmountUnpub()

    // R9-4: Nested child rename (`entries.year -> entries.yr`) must NOT show "Renamed from year" on parent `Entries`
    const r94Rev1: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r9-4-1',
      revisionNumber: 1,
      schemaNodes: [
        {
          id: 'f-entries',
          name: 'entries',
          type: 'array',
          children: [{ id: 'c-year', name: 'year', type: 'string' }],
        },
      ],
    }
    const r94Rev2: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r9-4-2',
      revisionNumber: 2,
      schemaNodes: [
        {
          id: 'f-entries',
          name: 'entries',
          type: 'array',
          children: [{ id: 'c-year', name: 'yr', type: 'string' }],
        },
      ],
    }
    const { unmount: unmountNested } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId={null}
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        preloadedTargets={[
          { key: 'n-base', extractionId: 'ext-n1', label: 'Run 1', strategy: 'ARTICLE', schemaRevisionId: 'r9-4-1' },
          { key: 'n-targ', extractionId: 'ext-n2', label: 'Run 2', strategy: 'ARTICLE', schemaRevisionId: 'r9-4-2' },
        ]}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'n-base',
              makePage('ext-n1', 'r9-4-1', [
                makeValue('f-entries', 'entries', [{ year: '1901' }], { schemaRevisionId: 'r9-4-1', node: r94Rev1.schemaNodes[0]! }),
              ]),
            ],
            [
              'n-targ',
              makePage('ext-n2', 'r9-4-2', [
                makeValue('f-entries', 'entries', [{ yr: '1901' }], { schemaRevisionId: 'r9-4-2', node: r94Rev2.schemaNodes[0]! }),
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['r9-4-1', r94Rev1], ['r9-4-2', r94Rev2]])}
        request={{ mode: 'runs', baselineKey: 'n-base', targetKey: 'n-targ' }}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /All \(1\)/ }))
    expect(await screen.findByText('Template edited')).toBeVisible()
    expect(screen.queryByText('Renamed from year')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /entries/i }))
    expect(await screen.findByText(/Nested rename entries\.year → entries\.yr/)).toBeVisible()
    unmountNested()

    // R9-5: Partially unreadable Catalog comparison discloses incomplete coverage in summary & default empty state
    const catRev: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r9-5-cat',
      recordScope: 'records',
      schemaNodes: [{ id: 'f-yr', name: 'year', type: 'string' }],
    }
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId={null}
        sourceDocumentName="Catalog.pdf"
        extractionSchemaId="schema-1"
        preloadedTargets={[
          { key: 'c-base', extractionId: 'ext-c1', label: 'Run 1', strategy: 'CATALOG', schemaRevisionId: 'r9-5-cat' },
          { key: 'c-targ', extractionId: 'ext-c2', label: 'Run 2', strategy: 'CATALOG', schemaRevisionId: 'r9-5-cat' },
        ]}
        preloadedPages={
          new Map<string, DurablePage>([
            [
              'c-base',
              makePage('ext-c1', 'r9-5-cat', [
                makeValue('f-yr', 'year', '1900', { id: 'b1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'r9-5-cat', node: catRev.schemaNodes[0]! }),
                makeValue('f-yr', 'year', '1901', { id: 'b2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'r9-5-cat', node: catRev.schemaNodes[0]! }),
              ]),
            ],
            [
              'c-targ',
              makePage('ext-c2', 'r9-5-cat', [
                makeValue('f-yr', 'year', '1900', { id: 't1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'r9-5-cat', node: catRev.schemaNodes[0]! }),
                {
                  ...makeValue('f-yr', 'year', null, { id: 't2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'r9-5-cat', node: catRev.schemaNodes[0]! }),
                  processing: 'unprocessed',
                },
              ]),
            ],
          ])
        }
        preloadedRevisions={new Map([['r9-5-cat', catRev]])}
        request={{ mode: 'runs', baselineKey: 'c-base', targetKey: 'c-targ' }}
      />,
    )
    expect(await screen.findByText(/No confirmed value differences \(comparison incomplete\)/)).toBeVisible()
    expect(screen.getByText(/1 not read/)).toBeVisible()
    expect(screen.getByText('No confirmed value changes (comparison incomplete)')).toBeVisible()
  })

  it('recovers unpublished runs through Refresh (R10-5) and does not call parent-renamed nested note edits child renames (R10-6)', async () => {
    // R10-5: Open Compare while target run has snapshotVersion 0 (RUNNING), then click Refresh after publication.
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const r105Rev: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r10-5-rev',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      {
        schemaRevisionId: 'r10-5-rev',
        extractionSchemaId: 'schema-1',
        revisionNumber: 1,
        origin: 'researcher-edit',
        recordScope: 'document',
        summary: 'Initial',
        createdAt: '2026-12-01T10:00:00Z',
        stabilisedAt: null,
      },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockResolvedValue(r105Rev)
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      extractions: [
        {
          extractionId: 'ext-base-105',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-01T10:00:00Z',
          schemaRevisionId: 'r10-5-rev',
          schemaRevisions: [{ schemaRevisionId: 'r10-5-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
        {
          extractionId: 'ext-run-105',
          strategy: 'ARTICLE',
          status: 'RUNNING',
          createdAt: '2026-12-02T10:00:00Z',
          schemaRevisionId: 'r10-5-rev',
          schemaRevisions: [{ schemaRevisionId: 'r10-5-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
      ],
    } as never)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({
      snapshots: [],
      finalizations: [],
    } as never)
    let published = false
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => {
      if (extractionId === 'ext-base-105') {
        return {
          ...makePage('ext-base-105', 'r10-5-rev', [makeValue('f-title', 'title', 'Original', { schemaRevisionId: 'r10-5-rev', node: r105Rev.schemaNodes[0]! })]),
          status: 'COMPLETED',
          snapshotVersion: 1,
        }
      }
      if (!published) {
        return {
          ...makePage('ext-run-105', 'r10-5-rev', []),
          status: 'RUNNING',
          snapshotVersion: 0,
        }
      }
      return {
        ...makePage('ext-run-105', 'r10-5-rev', [makeValue('f-title', 'title', 'Updated', { schemaRevisionId: 'r10-5-rev', node: r105Rev.schemaNodes[0]! })]),
        status: 'COMPLETED',
        snapshotVersion: 1,
      }
    })

    const { unmount: unmountR105 } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{
          mode: 'runs',
          baselineExtractionId: 'ext-base-105',
          targetExtractionId: 'ext-run-105',
        }}
      />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/Saved results are not available yet/)
    const refreshBtn = screen.getByRole('button', { name: 'Refresh comparison' })
    published = true
    fireEvent.click(refreshBtn)
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()
    unmountR105()

    // R10-6: Rename `publication` -> `edition` and edit instructions on unchanged child `year`
    const pubRev1: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r10-6-1',
      revisionNumber: 1,
      schemaNodes: [
        {
          id: 'f-pub',
          name: 'publication',
          type: 'object',
          children: [{ id: 'c-yr', name: 'year', type: 'string', description: 'Old note' }],
        },
      ],
    }
    const pubRev2: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r10-6-2',
      revisionNumber: 2,
      schemaNodes: [
        {
          id: 'f-pub',
          name: 'edition',
          type: 'object',
          children: [{ id: 'c-yr', name: 'year', type: 'string', description: 'New note' }],
        },
      ],
    }
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId={null}
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        preloadedTargets={[
          { key: 'p1', extractionId: 'ext-p1', label: 'Run 1', strategy: 'ARTICLE', schemaRevisionId: 'r10-6-1' },
          { key: 'p2', extractionId: 'ext-p2', label: 'Run 2', strategy: 'ARTICLE', schemaRevisionId: 'r10-6-2' },
        ]}
        preloadedPages={
          new Map<string, DurablePage>([
            ['p1', makePage('ext-p1', 'r10-6-1', [makeValue('f-pub', 'publication', { year: '1901' }, { schemaRevisionId: 'r10-6-1', node: pubRev1.schemaNodes[0]! })])],
            ['p2', makePage('ext-p2', 'r10-6-2', [makeValue('f-pub', 'edition', { year: '1901' }, { schemaRevisionId: 'r10-6-2', node: pubRev2.schemaNodes[0]! })])],
          ])
        }
        preloadedRevisions={new Map([['r10-6-1', pubRev1], ['r10-6-2', pubRev2]])}
        request={{ mode: 'runs', baselineKey: 'p1', targetKey: 'p2' }}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /All \(1\)/ }))
    fireEvent.click(screen.getByRole('button', { name: /edition/i }))
    expect(await screen.findByText(/Renamed publication → edition/)).toBeVisible()
    expect(screen.getByText(/Nested field changed: edition\.year \(note\)/)).toBeVisible()
    expect(screen.queryByText(/Nested rename/)).not.toBeInTheDocument()
  })

  it('swaps cleanly from a target-only request (R13-1), resets basis on Back without basis param (R13-2), and compares verified out-of-window sourceRevisionId (R13-5)', async () => {
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const r13Rev: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r13-rev',
      schemaNodes: [{ id: 'f-author', name: 'author', type: 'string' }],
    }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      {
        schemaRevisionId: 'r13-rev',
        extractionSchemaId: 'schema-1',
        revisionNumber: 1,
        origin: 'researcher-edit',
        recordScope: 'document',
        summary: 'Initial',
        createdAt: '2026-12-01T10:00:00Z',
        stabilisedAt: null,
      },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockResolvedValue(r13Rev)
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      extractions: [
        {
          extractionId: 'ext-B',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-02T10:00:00Z',
          schemaRevisionId: 'r13-rev',
          schemaRevisions: [{ schemaRevisionId: 'r13-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
        {
          extractionId: 'ext-A',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-01T10:00:00Z',
          schemaRevisionId: 'r13-rev',
          schemaRevisions: [{ schemaRevisionId: 'r13-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
      ],
    } as never)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({ snapshots: [], finalizations: [] } as never)
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) =>
      makePage(extractionId, 'r13-rev', [
        makeValue('f-author', 'author', extractionId === 'ext-A' ? 'Alpha' : 'Beta', {
          schemaRevisionId: 'r13-rev',
          node: r13Rev.schemaNodes[0]!,
          correction:
            extractionId === 'ext-B'
              ? ({
                  revision: 1,
                  feedbackVersion: 1,
                  snapshotVersion: 1,
                  selectionId: 'sel',
                  decision: { action: 'EDITED', value: 'Beta Edited', included: true, evidence: [] },
                } as never)
              : null,
        }),
      ]),
    )

    // R13-1: Open with targetExtractionId='ext-B' only (as Desktop "Compare with another run..." does), then Swap.
    const { rerender, unmount } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', targetExtractionId: 'ext-B' }}
      />,
    )
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Swap earlier and later runs' }))
    // Must stay 1 of 1 field changed (B -> A), NEVER collapsing into B vs B ("No value differences.")!
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()
    expect(screen.queryByText(/No value differences/)).not.toBeInTheDocument()

    // R13-2: Switch to reviewed via request, then navigate Back to Extracted request omitting `basis`.
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', baselineExtractionId: 'ext-A', targetExtractionId: 'ext-B', basis: 'reviewed' }}
      />,
    )
    expect(await screen.findByText('Beta Edited')).toBeVisible()
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', baselineExtractionId: 'ext-A', targetExtractionId: 'ext-B' }}
      />,
    )
    expect(await screen.findByText('Beta')).toBeVisible()
    expect(screen.queryByText('Beta Edited')).not.toBeInTheDocument()
    unmount()

    // R13-5: Two out-of-window runs sharing identical `sourceRevisionId` and anchor report "Both runs cite the same passage."
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: true,
      extractions: Array.from({ length: 10 }, (_, i) => ({
        extractionId: `ext-recent-${i}`,
        strategy: 'ARTICLE',
        status: 'COMPLETED',
        createdAt: '2026-12-10T10:00:00Z',
        schemaRevisionId: 'r13-rev',
        schemaRevisions: [{ schemaRevisionId: 'r13-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
        finalizations: [],
        sourceRevisionNumber: 2,
        currentSource: true,
      })),
    } as never)
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation(async (extId) => ({
      projectId: 'proj-1',
      sourceDocumentId: 'doc-1',
      extractionId: extId,
      status: 'COMPLETED',
      strategy: 'ARTICLE',
      sourceRevisionId: 'src-rev-old-shared',
      controlVersion: 1,
      snapshotVersion: 1,
      feedbackVersion: 0,
    }) as never)
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', baselineExtractionId: 'ext-A', targetExtractionId: 'ext-B' }}
      />,
    )
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /author/i }))
    expect(await screen.findByText('Both runs cite the same passage.')).toBeVisible()
    expect(screen.queryByText('Runs cite different passages.')).not.toBeInTheDocument()
  })

  it('preserves inferred Earlier on Later change (R14-1), blocks a selected run that fails on Refresh (R14-2), and verifies mixed-window sourceRevisionId (R14-6)', async () => {
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const r14Rev: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r14-rev',
      schemaNodes: [{ id: 'f-author', name: 'author', type: 'string' }],
    }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      {
        schemaRevisionId: 'r14-rev',
        extractionSchemaId: 'schema-1',
        revisionNumber: 1,
        origin: 'researcher-edit',
        recordScope: 'document',
        summary: 'Initial',
        createdAt: '2026-12-01T10:00:00Z',
        stabilisedAt: null,
      },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockResolvedValue(r14Rev)
    let cStatus: 'RUNNING' | 'FAILED' = 'RUNNING'
    vi.spyOn(durableApi, 'readDocumentHistory').mockImplementation(async () => ({
      truncated: true,
      extractions: [
        {
          extractionId: 'ext-B',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-03T10:00:00Z',
          schemaRevisionId: 'r14-rev',
          schemaRevisions: [{ schemaRevisionId: 'r14-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
        {
          extractionId: 'ext-C',
          strategy: 'ARTICLE',
          status: cStatus,
          createdAt: '2026-12-02T10:00:00Z',
          schemaRevisionId: 'r14-rev',
          schemaRevisions: [{ schemaRevisionId: 'r14-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
        {
          extractionId: 'ext-A',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-01T10:00:00Z',
          schemaRevisionId: 'r14-rev',
          schemaRevisions: [{ schemaRevisionId: 'r14-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
      ],
    }) as never)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({ snapshots: [], finalizations: [] } as never)
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) =>
      makePage(extractionId, 'r14-rev', [
        makeValue(
          'f-author',
          'author',
          extractionId === 'ext-C' ? 'Gamma' : extractionId === 'ext-B' ? 'Beta' : extractionId === 'ext-A' ? 'Alpha' : 'Older',
          { schemaRevisionId: 'r14-rev', node: r14Rev.schemaNodes[0]! },
        ),
      ]),
    )

    // R14-1: Open from B (target-only) -> inferred C/B -> change Later to A -> must stay C/A (not B/A)!
    const { unmount } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', targetExtractionId: 'ext-B' }}
      />,
    )
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()
    expect((screen.getByLabelText('Earlier') as HTMLSelectElement).value).toBe('ext-C')
    expect((screen.getByLabelText('Later') as HTMLSelectElement).value).toBe('ext-B')
    fireEvent.change(screen.getByLabelText('Later'), { target: { value: 'ext-A' } })
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()
    expect((screen.getByLabelText('Earlier') as HTMLSelectElement).value).toBe('ext-C')
    expect((screen.getByLabelText('Later') as HTMLSelectElement).value).toBe('ext-A')

    // R14-2: Select C explicitly as Earlier, then C fails and user clicks Refresh -> must block C (not substitute B/A)!
    fireEvent.change(screen.getByLabelText('Earlier'), { target: { value: 'ext-C' } })
    expect((screen.getByLabelText('Earlier') as HTMLSelectElement).value).toBe('ext-C')
    cStatus = 'FAILED'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/failed and cannot be compared/i)
    unmount()

    // R14-6: Mixed window (ext-old out-of-window + ext-B in-window) fetches ext-B's head sourceRevisionId and verifies same passage
    cStatus = 'RUNNING'
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation(async (extId) => ({
      projectId: 'proj-1',
      sourceDocumentId: 'doc-1',
      extractionId: extId,
      status: 'COMPLETED',
      strategy: 'ARTICLE',
      sourceRevisionId: 'shared-src-rev-14',
      controlVersion: 1,
      snapshotVersion: 1,
      feedbackVersion: 0,
    }) as never)
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', baselineExtractionId: 'ext-old', targetExtractionId: 'ext-B' }}
      />,
    )
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /author/i }))
    expect(await screen.findByText('Both runs cite the same passage.')).toBeVisible()
  })

  it('pins inferred runs across Refresh failure (R15-1), waits for mixed-window source lookup (R15-2), and retries transient lookup failure on Refresh (R15-3)', async () => {
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const catRev: SchemaRevision = {
      ...rev3,
      extractionSchemaId: 'schema-1',
      schemaRevisionId: 'r15-rev',
      revisionNumber: 1,
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
      recordScope: 'records',
      createdAt: '2026-12-01T10:00:00Z',
      stabilisedAt: null,
    }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      {
        extractionSchemaId: 'schema-1',
        schemaRevisionId: 'r15-rev',
        revisionNumber: 1,
        origin: 'researcher-edit',
        recordScope: 'records',
        summary: 'Catalog',
        createdAt: '2026-12-01T10:00:00Z',
        stabilisedAt: null,
      },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockResolvedValue(catRev)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({ snapshots: [], finalizations: [] } as never)

    let cStatus: 'RUNNING' | 'FAILED' = 'RUNNING'
    vi.spyOn(durableApi, 'readDocumentHistory').mockImplementation(async () => ({
      truncated: true,
      extractions: [
        {
          extractionId: 'ext-B',
          strategy: 'CATALOG',
          status: 'COMPLETED',
          createdAt: '2026-12-03T10:00:00Z',
          schemaRevisionId: 'r15-rev',
          schemaRevisions: [{ schemaRevisionId: 'r15-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
        {
          extractionId: 'ext-C',
          strategy: 'CATALOG',
          status: cStatus,
          createdAt: '2026-12-02T10:00:00Z',
          schemaRevisionId: 'r15-rev',
          schemaRevisions: [{ schemaRevisionId: 'r15-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
        {
          extractionId: 'ext-A',
          strategy: 'CATALOG',
          status: 'COMPLETED',
          createdAt: '2026-12-01T10:00:00Z',
          schemaRevisionId: 'r15-rev',
          schemaRevisions: [{ schemaRevisionId: 'r15-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
      ],
    }) as never)

    const mkCatVal = (id: string, recordId: string, idx: number, text: string, anchorId: string) =>
      makeValue('f-title', 'title', text, {
        id,
        recordId,
        path: ['records', idx, 'title'],
        schemaRevisionId: 'r15-rev',
        node: catRev.schemaNodes[0]!,
        links: [{ resultPath: ['records', idx, 'title'], evidenceAnchorId: anchorId, precision: 'exact' }] as never,
      })

    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => {
      if (extractionId === 'ext-old') {
        return makePage('ext-old', 'r15-rev', [
          mkCatVal('v-x', 'r-old-1', 0, 'X', 'anc-x'),
          mkCatVal('v-y', 'r-old-2', 1, 'Y', 'anc-y'),
        ])
      }
      if (extractionId === 'ext-B') {
        return makePage('ext-B', 'r15-rev', [
          mkCatVal('v-n', 'r-new-0', 0, 'N', 'anc-n'),
          mkCatVal('v-x2', 'r-new-1', 1, 'X', 'anc-x'),
          mkCatVal('v-y2', 'r-new-2', 2, 'Y', 'anc-y'),
        ])
      }
      return makePage(extractionId, 'r15-rev', [mkCatVal('v-c', 'r-c-1', 0, extractionId, 'anc-x')])
    })

    // R15-1: Open with targetExtractionId='ext-B' ONLY (ext-C inferred as Earlier), let ext-C fail,
    // click Refresh WITHOUT changing either picker -> must block failed ext-C, never substitute ext-A!
    const r1 = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Catalog.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', targetExtractionId: 'ext-B' }}
      />,
    )
    expect(await screen.findByRole('button', { name: 'Refresh comparison' })).toBeVisible()
    expect((screen.getByLabelText('Earlier') as HTMLSelectElement).value).toBe('ext-C')
    cStatus = 'FAILED'
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/failed and cannot be compared/i)
    r1.unmount()

    // R15-2: Mixed-window Catalog comparison keeps loading & export hidden while in-window readHead is pending,
    // then produces exact evidence-aligned diff (only N added, X and Y unchanged) once readHead settles.
    cStatus = 'RUNNING'
    let resolveInWindowHead!: (head: unknown) => void
    const deferredInWindowHead = new Promise((resolve) => {
      resolveInWindowHead = resolve
    })
    let inWindowHeadCalls = 0
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation((extId) => {
      if (extId === 'ext-old') {
        return Promise.resolve({
          projectId: 'proj-1',
          sourceDocumentId: 'doc-1',
          extractionId: 'ext-old',
          status: 'COMPLETED',
          strategy: 'CATALOG',
          sourceRevisionId: 'shared-src-rev-15',
          controlVersion: 1,
          snapshotVersion: 1,
          feedbackVersion: 0,
        }) as never
      }
      inWindowHeadCalls += 1
      if (inWindowHeadCalls === 1) return deferredInWindowHead as never
      if (inWindowHeadCalls === 2) return Promise.reject(new Error('temporary head failure')) as never
      return Promise.resolve({
        projectId: 'proj-1',
        sourceDocumentId: 'doc-1',
        extractionId: 'ext-B',
        status: 'COMPLETED',
        strategy: 'CATALOG',
        sourceRevisionId: 'shared-src-rev-15',
        controlVersion: 1,
        snapshotVersion: 1,
        feedbackVersion: 0,
      }) as never
    })

    const r2 = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Catalog.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', baselineExtractionId: 'ext-old', targetExtractionId: 'ext-B' }}
      />,
    )
    expect(await screen.findByText('Loading runs to compare…')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Export comparison' })).toBeNull()
    resolveInWindowHead({
      projectId: 'proj-1',
      sourceDocumentId: 'doc-1',
      extractionId: 'ext-B',
      status: 'COMPLETED',
      strategy: 'CATALOG',
      sourceRevisionId: 'shared-src-rev-15',
      controlVersion: 1,
      snapshotVersion: 1,
      feedbackVersion: 0,
    })
    // Evidence alignment aligns X->X and Y->Y, leaving ONLY 1 change (N added), not 3!
    expect(await screen.findByText(/1 of 3 fields changed/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Export comparison' })).toBeEnabled()
    r2.unmount()

    // R15-3: Transient readHead failure on in-window side caches null initially, and clicking Refresh retries it.
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Catalog.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', baselineExtractionId: 'ext-old', targetExtractionId: 'ext-B' }}
      />,
    )
    // Call #2 rejects transiently -> falls back to reading-order alignment (all 3 changed)
    expect(await screen.findByText(/3 of 3 fields changed/)).toBeVisible()
    // Explicit Refresh clears the failed null lookup -> call #3 succeeds -> evidence alignment yields 1 of 3 changed!
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    expect(await screen.findByText(/1 of 3 fields changed/)).toBeVisible()
  })

  it('keeps Refresh recovery available after transient readValues and readDocumentHistory failures (R16-4)', async () => {
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const r164Rev: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'r164-rev',
      schemaNodes: [{ id: 'f-author', name: 'author', type: 'string' }],
    }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      {
        schemaRevisionId: 'r164-rev',
        extractionSchemaId: 'schema-1',
        revisionNumber: 1,
        origin: 'researcher-edit',
        recordScope: 'document',
        summary: 'Initial',
        createdAt: '2026-12-01T10:00:00Z',
        stabilisedAt: null,
      },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockResolvedValue(r164Rev)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({ snapshots: [], finalizations: [] } as never)

    let failHistoryOnce = false
    let failValuesOnce = false
    vi.spyOn(durableApi, 'readDocumentHistory').mockImplementation(async () => {
      if (failHistoryOnce) {
        failHistoryOnce = false
        throw new Error('temporary history outage')
      }
      return {
        truncated: false,
        extractions: [
          {
            extractionId: 'ext-B',
            strategy: 'ARTICLE',
            status: 'COMPLETED',
            createdAt: '2026-12-03T10:00:00Z',
            schemaRevisionId: 'r164-rev',
            schemaRevisions: [{ schemaRevisionId: 'r164-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
            finalizations: [],
            sourceRevisionNumber: 1,
            currentSource: true,
          },
          {
            extractionId: 'ext-A',
            strategy: 'ARTICLE',
            status: 'COMPLETED',
            createdAt: '2026-12-01T10:00:00Z',
            schemaRevisionId: 'r164-rev',
            schemaRevisions: [{ schemaRevisionId: 'r164-rev', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
            finalizations: [],
            sourceRevisionNumber: 1,
            currentSource: true,
          },
        ],
      } as never
    })
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extractionId) => {
      if (failValuesOnce) {
        failValuesOnce = false
        throw new Error('temporary values outage')
      }
      return makePage(extractionId, 'r164-rev', [
        makeValue('f-author', 'author', extractionId === 'ext-A' ? 'Alpha' : 'Beta', {
          schemaRevisionId: 'r164-rev',
          node: r164Rev.schemaNodes[0]!,
        }),
      ])
    })

    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', baselineExtractionId: 'ext-A', targetExtractionId: 'ext-B' }}
      />,
    )
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()

    // 1. Transient readValues error on Refresh keeps Refresh recovery button available and recovers cleanly
    failValuesOnce = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/temporary values outage/i)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()

    // 2. Transient readDocumentHistory error on Refresh keeps Refresh recovery button available and restores pinned pair
    failHistoryOnce = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/temporary history outage/i)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh comparison' }))
    expect(await screen.findByText(/1 of 1 field changed/)).toBeVisible()
    expect((screen.getByLabelText('Earlier') as HTMLSelectElement).value).toBe('ext-A')
    expect((screen.getByLabelText('Later') as HTMLSelectElement).value).toBe('ext-B')
  })

  it('waits for out-of-window membership verification before mounting or emitting Template route (R17-3)', async () => {
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const r1: SchemaRevision = { ...rev3, schemaRevisionId: 'r173-r1', revisionNumber: 1 }
    const r2: SchemaRevision = { ...rev3, schemaRevisionId: 'r173-r2', revisionNumber: 2 }
    const r3: SchemaRevision = { ...rev5, schemaRevisionId: 'r173-r3', revisionNumber: 3 }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      { schemaRevisionId: 'r173-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, origin: 'researcher-edit', recordScope: 'document', summary: 'r3', createdAt: '2026-12-03T10:00:00Z', stabilisedAt: null },
      { schemaRevisionId: 'r173-r2', extractionSchemaId: 'schema-1', revisionNumber: 2, origin: 'researcher-edit', recordScope: 'document', summary: 'r2', createdAt: '2026-12-02T10:00:00Z', stabilisedAt: null },
      { schemaRevisionId: 'r173-r1', extractionSchemaId: 'schema-1', revisionNumber: 1, origin: 'researcher-edit', recordScope: 'document', summary: 'r1', createdAt: '2026-12-01T10:00:00Z', stabilisedAt: null },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockImplementation(async (_p, _s, revId) =>
      revId === 'r173-r1' ? r1 : revId === 'r173-r2' ? r2 : r3,
    )
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: true,
      extractions: [
        {
          extractionId: 'ext-new',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-03T10:00:00Z',
          schemaRevisionId: 'r173-r3',
          schemaRevisions: [{ schemaRevisionId: 'r173-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
      ],
    } as never)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({ snapshots: [], finalizations: [] } as never)
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extId) =>
      makePage(extId, extId === 'ext-old' ? 'r173-r1' : 'r173-r3', [
        makeValue('f-author', 'author', extId === 'ext-old' ? 'Old' : 'New', {
          schemaRevisionId: extId === 'ext-old' ? 'r173-r1' : 'r173-r3',
          node: r1.schemaNodes[0]!,
        }),
      ]),
    )

    let resolveOldHead!: (head: unknown) => void
    const deferredOldHead = new Promise((resolve) => {
      resolveOldHead = resolve
    })
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation((extId) => {
      if (extId === 'ext-old') return deferredOldHead as never
      return Promise.resolve({
        projectId: 'proj-1',
        sourceDocumentId: 'doc-1',
        extractionId: extId,
        status: 'COMPLETED',
        strategy: 'ARTICLE',
        sourceRevisionId: 'src-1',
        controlVersion: 1,
        snapshotVersion: 1,
        feedbackVersion: 0,
      }) as never
    })

    const onCompareChange = vi.fn()
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        currentSchema={r3}
        request={{ mode: 'runs', baselineExtractionId: 'ext-old', targetExtractionId: 'ext-new' }}
        onCompareChange={onCompareChange}
      />,
    )

    // Wait for catalog to load so out-of-window verification for ext-old is actively pending, then switch to Template
    await waitFor(() => expect(durableApi.readDurableHead).toHaveBeenCalledWith('ext-old', expect.any(AbortSignal)))
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    expect(await screen.findByText('Loading template revisions…')).toBeVisible()
    // Must NOT have emitted a premature default r2 -> r3 Template route while ext-old verification is pending
    expect(onCompareChange).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'template' }))

    // Resolve ext-old verification -> Template loads ext-old's r1 and emits the true r1 -> r3 pair!
    resolveOldHead({
      projectId: 'proj-1',
      sourceDocumentId: 'doc-1',
      extractionId: 'ext-old',
      status: 'COMPLETED',
      strategy: 'ARTICLE',
      sourceRevisionId: 'src-1',
      controlVersion: 1,
      snapshotVersion: 1,
      feedbackVersion: 0,
    })
    await waitFor(() =>
      expect(onCompareChange).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'template',
          fromRevisionId: 'r173-r1',
          toRevisionId: 'r173-r3',
        }),
      ),
    )
    expect(onCompareChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'template', fromRevisionId: 'r173-r2' }),
    )
  })

  it('shows a retryable error and suppresses Template route emission when run page reads fail (R18-2)', async () => {
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const r1: SchemaRevision = { ...rev3, schemaRevisionId: 'r182-r1', revisionNumber: 1 }
    const r2: SchemaRevision = { ...rev3, schemaRevisionId: 'r182-r2', revisionNumber: 2 }
    const r3: SchemaRevision = { ...rev5, schemaRevisionId: 'r182-r3', revisionNumber: 3 }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      { schemaRevisionId: 'r182-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, origin: 'researcher-edit', recordScope: 'document', summary: 'r3', createdAt: '2026-12-03T10:00:00Z', stabilisedAt: null },
      { schemaRevisionId: 'r182-r2', extractionSchemaId: 'schema-1', revisionNumber: 2, origin: 'researcher-edit', recordScope: 'document', summary: 'r2', createdAt: '2026-12-02T10:00:00Z', stabilisedAt: null },
      { schemaRevisionId: 'r182-r1', extractionSchemaId: 'schema-1', revisionNumber: 1, origin: 'researcher-edit', recordScope: 'document', summary: 'r1', createdAt: '2026-12-01T10:00:00Z', stabilisedAt: null },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockImplementation(async (_p, _s, revId) =>
      revId === 'r182-r1' ? r1 : revId === 'r182-r2' ? r2 : r3,
    )
    // Production history lists revisions ascending [r1, r2], while the selected resumed snapshot was produced under r2!
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'ext-resumed',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-02T10:00:00Z',
          schemaRevisionId: 'r182-r2',
          schemaRevisions: [
            { schemaRevisionId: 'r182-r1', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' },
            { schemaRevisionId: 'r182-r2', extractionSchemaId: 'schema-1', revisionNumber: 2, name: 'Main' },
          ],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
        {
          extractionId: 'ext-later',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-03T10:00:00Z',
          schemaRevisionId: 'r182-r3',
          schemaRevisions: [{ schemaRevisionId: 'r182-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
      ],
    } as never)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({ snapshots: [], finalizations: [] } as never)

    let failReads = true
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extId) => {
      if (failReads) throw new Error('result read outage')
      return makePage(extId, extId === 'ext-resumed' ? 'r182-r2' : 'r182-r3', [
        makeValue('f-author', 'author', extId === 'ext-resumed' ? 'Resumed' : 'Later', {
          schemaRevisionId: extId === 'ext-resumed' ? 'r182-r2' : 'r182-r3',
          node: r2.schemaNodes[0]!,
        }),
      ])
    })

    const onCompareChange = vi.fn()
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        currentSchema={r3}
        request={{ mode: 'runs', baselineExtractionId: 'ext-resumed', targetExtractionId: 'ext-later' }}
        onCompareChange={onCompareChange}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/result read outage/i)
    // Must NEVER fall back to r1 (schemaRevisions[0]) or emit a Template route while page reads failed!
    expect(onCompareChange).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'template' }))

    failReads = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading template revisions' }))
    await waitFor(() =>
      expect(onCompareChange).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'template',
          fromRevisionId: 'r182-r2',
          toRevisionId: 'r182-r3',
        }),
      ),
    )
    expect(onCompareChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'template', fromRevisionId: 'r182-r1' }),
    )
  })

  it('blocks default Template emission and offers Retry on readHead 503 and readDocumentHistory failures (R19-3)', async () => {
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const r1: SchemaRevision = { ...rev3, schemaRevisionId: 'r193-r1', revisionNumber: 1 }
    const r2: SchemaRevision = { ...rev3, schemaRevisionId: 'r193-r2', revisionNumber: 2 }
    const r3: SchemaRevision = { ...rev5, schemaRevisionId: 'r193-r3', revisionNumber: 3 }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      { schemaRevisionId: 'r193-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, origin: 'researcher-edit', recordScope: 'document', summary: 'r3', createdAt: '2026-12-03T10:00:00Z', stabilisedAt: null },
      { schemaRevisionId: 'r193-r2', extractionSchemaId: 'schema-1', revisionNumber: 2, origin: 'researcher-edit', recordScope: 'document', summary: 'r2', createdAt: '2026-12-02T10:00:00Z', stabilisedAt: null },
      { schemaRevisionId: 'r193-r1', extractionSchemaId: 'schema-1', revisionNumber: 1, origin: 'researcher-edit', recordScope: 'document', summary: 'r1', createdAt: '2026-12-01T10:00:00Z', stabilisedAt: null },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockImplementation(async (_p, _s, revId) =>
      revId === 'r193-r1' ? r1 : revId === 'r193-r2' ? r2 : r3,
    )
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({ snapshots: [], finalizations: [] } as never)
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extId) =>
      makePage(extId, extId === 'ext-old' ? 'r193-r1' : 'r193-r3', [
        makeValue('f-author', 'author', extId === 'ext-old' ? 'Old' : 'New', {
          schemaRevisionId: extId === 'ext-old' ? 'r193-r1' : 'r193-r3',
          node: r1.schemaNodes[0]!,
        }),
      ]),
    )

    // Case 1: Out-of-window readHead returns transient 503 while in Template mode
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: true,
      extractions: [
        {
          extractionId: 'ext-new',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-03T10:00:00Z',
          schemaRevisionId: 'r193-r3',
          schemaRevisions: [{ schemaRevisionId: 'r193-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
      ],
    } as never)
    let failHead = true
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation(async (extId) => {
      if (extId === 'ext-old' && failHead) {
        throw new Error('503 temporary outage')
      }
      return {
        projectId: 'proj-1',
        sourceDocumentId: 'doc-1',
        extractionId: extId,
        status: 'COMPLETED',
        strategy: 'ARTICLE',
        sourceRevisionId: 'src-1',
        controlVersion: 1,
        snapshotVersion: 1,
        feedbackVersion: 0,
      } as never
    })

    const onCompareChange1 = vi.fn()
    const view1 = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        currentSchema={r3}
        request={{ mode: 'runs', baselineExtractionId: 'ext-old', targetExtractionId: 'ext-new' }}
        onCompareChange={onCompareChange1}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/503 temporary outage/i)
    expect(onCompareChange1).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'template' }))
    failHead = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading template revisions' }))
    await waitFor(() =>
      expect(onCompareChange1).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'template', fromRevisionId: 'r193-r1', toRevisionId: 'r193-r3' }),
      ),
    )
    expect(onCompareChange1).not.toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'template', fromRevisionId: 'r193-r2' }),
    )
    view1.unmount()

    // Case 2: readDocumentHistory fails while in Template mode -> must not emit r3 -> r3, Retry recovers cleanly
    let failHistory = true
    vi.spyOn(durableApi, 'readDocumentHistory').mockImplementation(async () => {
      if (failHistory) throw new Error('history temporary outage')
      return {
        truncated: false,
        extractions: [
          {
            extractionId: 'ext-old',
            strategy: 'ARTICLE',
            status: 'COMPLETED',
            createdAt: '2026-12-01T10:00:00Z',
            schemaRevisionId: 'r193-r1',
            schemaRevisions: [{ schemaRevisionId: 'r193-r1', extractionSchemaId: 'schema-1', revisionNumber: 1, name: 'Main' }],
            finalizations: [],
            sourceRevisionNumber: 1,
            currentSource: true,
          },
          {
            extractionId: 'ext-new',
            strategy: 'ARTICLE',
            status: 'COMPLETED',
            createdAt: '2026-12-03T10:00:00Z',
            schemaRevisionId: 'r193-r3',
            schemaRevisions: [{ schemaRevisionId: 'r193-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, name: 'Main' }],
            finalizations: [],
            sourceRevisionNumber: 1,
            currentSource: true,
          },
        ],
      } as never
    })
    const onCompareChange2 = vi.fn()
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        currentSchema={r3}
        request={{ mode: 'runs', baselineExtractionId: 'ext-old', targetExtractionId: 'ext-new' }}
        onCompareChange={onCompareChange2}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/history temporary outage/i)
    expect(onCompareChange2).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'template' }))
    failHistory = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading template revisions' }))
    await waitFor(() =>
      expect(onCompareChange2).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'template', fromRevisionId: 'r193-r1', toRevisionId: 'r193-r3' }),
      ),
    )
    expect(onCompareChange2).not.toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'template', fromRevisionId: 'r193-r3' }),
    )
  })

  it('prevents Template swap URL feedback loops (R20-1) and blocks terminal membership failures in Template mode (R20-4)', async () => {
    const durableApi = await import('./durableExtractionApi')
    const schemaRevsApi = await import('./schemaRevisions')
    const r3: SchemaRevision = { ...rev3, schemaRevisionId: 'r201-r3', revisionNumber: 3 }
    const r5: SchemaRevision = { ...rev5, schemaRevisionId: 'r201-r5', revisionNumber: 5 }
    vi.spyOn(schemaRevsApi, 'listSchemaRevisions').mockResolvedValue([
      { schemaRevisionId: 'r201-r5', extractionSchemaId: 'schema-1', revisionNumber: 5, origin: 'researcher-edit', recordScope: 'document', summary: 'r5', createdAt: '2026-12-05T10:00:00Z', stabilisedAt: null },
      { schemaRevisionId: 'r201-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, origin: 'researcher-edit', recordScope: 'document', summary: 'r3', createdAt: '2026-12-01T10:00:00Z', stabilisedAt: null },
    ])
    vi.spyOn(schemaRevsApi, 'getSchemaRevision').mockImplementation(async (_p, _s, revId) =>
      revId === 'r201-r3' ? r3 : r5,
    )
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: true,
      extractions: [
        {
          extractionId: 'ext-r5',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-05T10:00:00Z',
          schemaRevisionId: 'r201-r5',
          schemaRevisions: [{ schemaRevisionId: 'r201-r5', extractionSchemaId: 'schema-1', revisionNumber: 5, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
        {
          extractionId: 'ext-r3',
          strategy: 'ARTICLE',
          status: 'COMPLETED',
          createdAt: '2026-12-01T10:00:00Z',
          schemaRevisionId: 'r201-r3',
          schemaRevisions: [{ schemaRevisionId: 'r201-r3', extractionSchemaId: 'schema-1', revisionNumber: 3, name: 'Main' }],
          finalizations: [],
          sourceRevisionNumber: 1,
          currentSource: true,
        },
      ],
    } as never)
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockResolvedValue({ snapshots: [], finalizations: [] } as never)
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (extId) =>
      makePage(extId, extId === 'ext-r3' ? 'r201-r3' : 'r201-r5', [
        makeValue('f-author', 'author', extId === 'ext-r3' ? 'Old' : 'New', {
          schemaRevisionId: extId === 'ext-r3' ? 'r201-r3' : 'r201-r5',
          node: r3.schemaNodes[0]!,
        }),
      ]),
    )

    // R20-1: Route-feedback harness — swap revisions in Template (3->5 to 5->3), return to Results,
    // reopen Template: must stabilize cleanly without oscillating between 5->3 and 3->5!
    const routeEmissions: Array<unknown> = []
    let latestRequest: Parameters<typeof ExtractionCompareView>[0]['request'] = {
      mode: 'runs',
      baselineExtractionId: 'ext-r3',
      targetExtractionId: 'ext-r5',
    }
    const { rerender, unmount } = render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        currentSchema={r5}
        request={latestRequest}
        onCompareChange={(next) => {
          routeEmissions.push(next)
          latestRequest = next
        }}
      />,
    )
    expect(await screen.findByText(/2 of 3 fields changed/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    const swapBtn = await screen.findByRole('button', { name: /Swap/i })
    fireEvent.click(swapBtn)
    await waitFor(() =>
      expect(routeEmissions).toContainEqual(
        expect.objectContaining({ mode: 'template', fromRevisionId: 'r201-r5', toRevisionId: 'r201-r3' }),
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Results' }))
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        currentSchema={r5}
        request={{ mode: 'runs', baselineExtractionId: 'ext-r3', targetExtractionId: 'ext-r5' }}
        onCompareChange={(next) => {
          routeEmissions.push(next)
          latestRequest = next
        }}
      />,
    )
    const countBeforeReopen = routeEmissions.length
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    await waitFor(() => expect(routeEmissions.length).toBeGreaterThan(countBeforeReopen))
    // Rerender with the emitted route and verify it settles in <= 2 emissions (no alternating loop!)
    rerender(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        currentSchema={r5}
        request={latestRequest}
        onCompareChange={(next) => {
          routeEmissions.push(next)
          latestRequest = next
        }}
      />,
    )
    expect(routeEmissions.length - countBeforeReopen).toBeLessThanOrEqual(2)
    unmount()

    // R20-4: Open Template with out-of-window run, hit 503, Retry -> returns foreign document ->
    // must display unavailable-run error and NEVER emit default revisions.
    let headStep = 0
    vi.spyOn(durableApi, 'readDurableHead').mockImplementation(async (extId) => {
      if (extId === 'ext-foreign') {
        headStep += 1
        if (headStep === 1) throw new Error('503 temporary outage')
        return {
          projectId: 'proj-1',
          sourceDocumentId: 'other-doc-999',
          extractionId: extId,
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionId: 'src-other',
          controlVersion: 1,
          snapshotVersion: 1,
          feedbackVersion: 0,
        } as never
      }
      return {
        projectId: 'proj-1',
        sourceDocumentId: 'doc-1',
        extractionId: extId,
        status: 'COMPLETED',
        strategy: 'ARTICLE',
        sourceRevisionId: 'src-1',
        controlVersion: 1,
        snapshotVersion: 1,
        feedbackVersion: 0,
      } as never
    })
    const onCompareChangeForeign = vi.fn()
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        currentSchema={r5}
        request={{ mode: 'runs', baselineExtractionId: 'ext-foreign', targetExtractionId: 'ext-r5' }}
        onCompareChange={onCompareChangeForeign}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Template' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/503 temporary outage/i)
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading template revisions' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/does not belong to this document/i)
    expect(onCompareChangeForeign).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'template' }))
  })

  it('disambiguates cross-template revision labels when distinct producing revisions share rev 1 (R24-8)', async () => {
    const revA1: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'rev-a-1111',
      extractionSchemaId: 'schema-a',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' },
        { id: 'f-year', name: 'year', type: 'string' },
      ],
    }
    const revB1: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'rev-b-2222',
      extractionSchemaId: 'schema-b',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' },
        { id: 'f-year', name: 'pub_year', type: 'string' },
      ],
    }
    const p1 = makePage('r248-run-1', 'rev-a-1111', [
      makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! }),
      makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[1]! }),
    ])
    const p2 = makePage('r248-run-2', 'rev-b-2222', [
      makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! }),
      makeValue('f-year', 'pub_year', '1901', { schemaRevisionId: 'rev-b-2222', node: revB1.schemaNodes[1]! }),
    ])
    const targets: CompareTargetOption[] = [
      { key: 'r248-run-1', extractionId: 'r248-run-1', label: 'Run 1', schemaRevisionId: 'rev-a-1111', strategy: 'ARTICLE', sourceRevisionNumber: 1 },
      { key: 'r248-run-2', extractionId: 'r248-run-2', label: 'Run 2', schemaRevisionId: 'rev-b-2222', strategy: 'ARTICLE', sourceRevisionNumber: 1 },
    ]
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-b"
        preloadedTargets={targets}
        preloadedPages={new Map([['r248-run-1', p1], ['r248-run-2', p2]])}
        preloadedRevisions={new Map([['rev-a-1111', revA1], ['rev-b-2222', revB1]])}
        request={{ mode: 'runs', baselineKey: 'r248-run-1', targetKey: 'r248-run-2' }}
      />,
    )
    const banner = await screen.findByRole('status', { name: 'Producing template revisions' })
    expect(banner.textContent).toContain('revision 1 (rev-a-11)')
    expect(banner.textContent).toContain('revision 1 (rev-b-22)')
    fireEvent.click(screen.getByRole('button', { name: /Template changes/i }))
    expect(await screen.findByText('rev 1 (rev-a-11) → rev 1 (rev-b-22)')).toBeVisible()
    cleanup()

    // R25-7: Even when the colliding rev 1 (template A) only appears in an unchanged pair and the only
    // changed pair is template B rev 1 -> template B rev 2, the template-change heading MUST still
    // disambiguate rev 1 using the unified revision-label context.
    const revB2: SchemaRevision = {
      ...revB1,
      schemaRevisionId: 'rev-b-3333',
      revisionNumber: 2,
      schemaNodes: [
        { id: 'f-title', name: 'title', type: 'string' },
        { id: 'f-year', name: 'publication_year', type: 'string' },
      ],
    }
    const p257A = makePage('r257-run-1', 'rev-b-2222', [
      makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! }),
      makeValue('f-year', 'pub_year', '1901', { schemaRevisionId: 'rev-b-2222', node: revB1.schemaNodes[1]! }),
    ])
    const p257B = makePage('r257-run-2', 'rev-b-3333', [
      makeValue('f-title', 'title', 'Catalogo', { schemaRevisionId: 'rev-a-1111', node: revA1.schemaNodes[0]! }),
      makeValue('f-year', 'publication_year', '1901', { schemaRevisionId: 'rev-b-3333', node: revB2.schemaNodes[1]! }),
    ])
    const targets257: CompareTargetOption[] = [
      { key: 'r257-run-1', extractionId: 'r257-run-1', label: 'Run 1', schemaRevisionId: 'rev-b-2222', strategy: 'ARTICLE', sourceRevisionNumber: 1 },
      { key: 'r257-run-2', extractionId: 'r257-run-2', label: 'Run 2', schemaRevisionId: 'rev-b-3333', strategy: 'ARTICLE', sourceRevisionNumber: 1 },
    ]
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-b"
        preloadedTargets={targets257}
        preloadedPages={new Map([['r257-run-1', p257A], ['r257-run-2', p257B]])}
        preloadedRevisions={new Map([['rev-a-1111', revA1], ['rev-b-2222', revB1], ['rev-b-3333', revB2]])}
        request={{ mode: 'runs', baselineKey: 'r257-run-1', targetKey: 'r257-run-2' }}
      />,
    )
    const banner257 = await screen.findByRole('status', { name: 'Producing template revisions' })
    expect(banner257.textContent).toContain('revision 1 (rev-a-11)')
    expect(banner257.textContent).toContain('revision 1 (rev-b-22)')
    fireEvent.click(screen.getByRole('button', { name: /Template changes/i }))
    expect(await screen.findByText('rev 1 (rev-b-22) → rev 2 (rev-b-33)')).toBeVisible()
  })

  it('recovers missing SchemaRevision definitions from selection.schemaTree via History summary (R26-6)', async () => {
    const missingRevId = 'rev-missing-store-1'
    const fallbackNode = { id: 'f-title', name: 'title', type: 'string' as const }
    const p1 = makePage('r266-run-1', missingRevId, [
      makeValue('f-title', 'title', 'Alpha', { selectionId: 'sel-r266-1', schemaRevisionId: missingRevId, node: fallbackNode }),
    ])
    const p2 = makePage('r266-run-2', missingRevId, [
      makeValue('f-title', 'title', 'Beta', { selectionId: 'sel-r266-2', schemaRevisionId: missingRevId, node: fallbackNode }),
    ])
    vi.spyOn(durableApi, 'readDocumentHistory').mockResolvedValue({
      truncated: false,
      extractions: [
        {
          extractionId: 'r266-run-1',
          createdAt: '2026-12-01T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: missingRevId, revisionNumber: 1 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
        {
          extractionId: 'r266-run-2',
          createdAt: '2026-12-02T10:00:00Z',
          status: 'COMPLETED',
          strategy: 'ARTICLE',
          sourceRevisionNumber: 1,
          currentSource: true,
          batchExtractionId: null,
          schemaRevisions: [{ schemaRevisionId: missingRevId, revisionNumber: 1 }],
          pendingSchemaRevision: null,
          finalizations: [],
        },
      ],
    })
    vi.spyOn(durableApi, 'readValues').mockImplementation(async (id) => (id === 'r266-run-1' ? p1 : p2))
    vi.spyOn(schemaRevisionsApi, 'listSchemaRevisions').mockResolvedValue([])
    vi.spyOn(schemaRevisionsApi, 'getSchemaRevision').mockRejectedValue(new Error('404 Not Found'))
    vi.spyOn(durableApi, 'readDurableHistorySummary').mockImplementation(async (id) => ({
      selections: [
        {
          id: id === 'r266-run-1' ? 'sel-r266-1' : 'sel-r266-2',
          ordinal: 1,
          schemaRevisionId: missingRevId,
          schemaTree: { recordDescription: 'Pamphlet', recordScope: 'document', schemaNodes: [fallbackNode] },
        },
      ],
      snapshots: [{ id: 's1', version: 1, valueCount: 1 }],
      finalizations: [],
      effective: [],
    }) as never)
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        request={{ mode: 'runs', baselineExtractionId: 'r266-run-1', targetExtractionId: 'r266-run-2' }}
      />,
    )
    expect(await screen.findByText(/1 of 1 field changed/i)).toBeVisible()
    // Selection schemaTree fallback resolves the missing revision cleanly — no unverified-metadata warning!
    expect(screen.queryByText(/Template metadata could not be verified/i)).not.toBeInTheDocument()
  })

  it('shows valid earlier readings on unreadable rail rows (R27-5) and uses neutral wording for unresolved empty-cut context revisions (R27-8)', async () => {
    const yearNode = { id: 'f-year', name: 'year', type: 'string' as const }
    const r275Schema: SchemaRevision = { ...rev3, schemaRevisionId: 'r275-r1', revisionNumber: 1, schemaNodes: [yearNode] }
    const pEarlier = makePage('r275-run-1', 'r275-r1', [
      makeValue('f-year', 'year', '1901', { schemaRevisionId: 'r275-r1', node: yearNode }),
    ])
    const pLater = makePage('r275-run-2', 'r275-r1', [
      { ...makeValue('f-year', 'year', null, { schemaRevisionId: 'r275-r1', node: yearNode }), processing: 'unprocessed' } as unknown as SavedValue,
    ])
    const targets: CompareTargetOption[] = [
      { key: 'r275-run-1', extractionId: 'r275-run-1', label: 'Run 1', schemaRevisionId: 'r275-r1', strategy: 'ARTICLE', sourceRevisionNumber: 1 },
      { key: 'r275-run-2', extractionId: 'r275-run-2', label: 'Run 2', schemaRevisionId: 'r275-r1', strategy: 'ARTICLE', sourceRevisionNumber: 1 },
    ]
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Doc.pdf"
        extractionSchemaId="schema-1"
        preloadedTargets={targets}
        preloadedPages={new Map([['r275-run-1', pEarlier], ['r275-run-2', pLater]])}
        preloadedRevisions={new Map([['r275-r1', r275Schema]])}
        request={{ mode: 'runs', baselineKey: 'r275-run-1', targetKey: 'r275-run-2', layout: 'rail' }}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /All \(1\)/ }))
    // R27-5: Valid earlier reading '1901' stays visible alongside 'Not read' with no '+' insertion marker!
    expect(screen.getByText('1901')).toBeVisible()
    expect(screen.getByText(/Earlier:/)).toBeVisible()
    expect(screen.getByText(/Later:/)).toBeVisible()
    expect(screen.queryByText('+')).not.toBeInTheDocument()
    cleanup()

    // R27-8: Completed empty Catalog cuts whose context revision is unresolved must NOT call it a "producing revision".
    const pEmpty1 = makePage('r278-run-1', 'r278-missing', [])
    const pEmpty2 = makePage('r278-run-2', 'r278-missing', [])
    const emptyTargets: CompareTargetOption[] = [
      { key: 'r278-run-1', extractionId: 'r278-run-1', label: 'Run 1', schemaRevisionId: 'r278-missing', strategy: 'CATALOG', sourceRevisionNumber: 1 },
      { key: 'r278-run-2', extractionId: 'r278-run-2', label: 'Run 2', schemaRevisionId: 'r278-missing', strategy: 'CATALOG', sourceRevisionNumber: 1 },
    ]
    render(
      <ExtractionCompareView
        projectContextId="proj-1"
        sourceDocumentId="doc-1"
        sourceDocumentName="Catalog.pdf"
        extractionSchemaId="schema-1"
        preloadedTargets={emptyTargets}
        preloadedPages={new Map([['r278-run-1', pEmpty1], ['r278-run-2', pEmpty2]])}
        preloadedRevisions={new Map()}
        request={{ mode: 'runs', baselineKey: 'r278-run-1', targetKey: 'r278-run-2' }}
      />,
    )
    const banner = await screen.findByRole('status', { name: 'Producing template revisions' })
    expect(banner.textContent).toContain('1 template revision')
    expect(banner.textContent).not.toContain('producing revision')
  })
})
