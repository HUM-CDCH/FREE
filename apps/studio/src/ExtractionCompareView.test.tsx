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
          baselineKey: 'ext-hist@s2:f0',
          targetKey: 'ext-hist@s1:f0',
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
})
