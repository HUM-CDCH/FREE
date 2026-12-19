// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SchemaRevision, SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import SchemaRevisionDiffView from './SchemaRevisionDiffView'

afterEach(cleanup)

const rev3: SchemaRevision = {
  schemaRevisionId: 'rev-3',
  extractionSchemaId: 'schema-1',
  revisionNumber: 3,
  origin: 'researcher-edit',
  createdAt: '2026-12-01T10:00:00Z',
  stabilisedAt: null,
  recordDescription: 'Pamphlet record.',
  recordScope: 'document',
  schemaNodes: [
    { id: 'f-author', name: 'author', type: 'string', description: 'Author on title page' },
    { id: 'f-year', name: 'pub_year', type: 'integer', description: 'Year only' },
    { id: 'f-legacy', name: 'legacy_note', type: 'string' },
  ],
}

const rev5: SchemaRevision = {
  schemaRevisionId: 'rev-5',
  extractionSchemaId: 'schema-1',
  revisionNumber: 5,
  origin: 'researcher-edit',
  createdAt: '2026-12-05T10:00:00Z',
  stabilisedAt: null,
  recordDescription: 'Pamphlet or broadside record.',
  recordScope: 'document',
  schemaNodes: [
    { id: 'f-author', name: 'author', type: 'string', description: 'Author on title page' },
    { id: 'f-year', name: 'publication_date', type: 'date', description: 'ISO date (YYYY-MM-DD)' },
    { id: 'f-shelf', name: 'archive_shelfmark', type: 'string', description: 'Shelfmark' },
  ],
}

const summaries: SchemaRevisionSummary[] = [
  {
    schemaRevisionId: 'rev-5',
    extractionSchemaId: 'schema-1',
    revisionNumber: 5,
    origin: 'researcher-edit',
    recordScope: 'document',
    createdAt: rev5.createdAt,
    stabilisedAt: null,
    summary: '1 added, 1 removed, 1 renamed',
  },
  {
    schemaRevisionId: 'rev-3',
    extractionSchemaId: 'schema-1',
    revisionNumber: 3,
    origin: 'researcher-edit',
    recordScope: 'document',
    createdAt: rev3.createdAt,
    stabilisedAt: null,
    summary: 'Initial schema',
  },
]

describe('SchemaRevisionDiffView', () => {
  it('renders field-level before/after diffs and toggles between Changed and All fields', () => {
    const preloaded = new Map([
      ['rev-3', rev3],
      ['rev-5', rev5],
    ])
    const onLayoutChange = vi.fn()
    render(
      <SchemaRevisionDiffView
        projectContextId="proj-1"
        extractionSchemaId="schema-1"
        revisions={summaries}
        initialFromRevisionId="rev-3"
        initialToRevisionId="rev-5"
        currentRevision={{
          schemaRevisionId: 'rev-5',
          extractionSchemaId: 'schema-1',
          revisionNumber: 5,
          recordScope: 'document',
        }}
        preloadedRevisions={preloaded}
        layout="rail"
        onLayoutChange={onLayoutChange}
      />,
    )

    expect(screen.getByText('pub_year')).toBeVisible()
    expect(screen.getByText('publication_date')).toBeVisible()
    expect(screen.getByText('archive_shelfmark')).toBeVisible()
    expect(screen.getByText('legacy_note')).toBeVisible()
    // Unchanged field is hidden in "Changed" filter by default
    expect(screen.queryByText('author')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'All fields' }))
    expect(screen.getByText('author')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    expect(onLayoutChange).toHaveBeenCalledWith('wide')
  })

  it('renders earlier and later valueSource and descriptionSource settings (R12-2)', () => {
    const srcRev1: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'src-1',
      revisionNumber: 1,
      recordScope: 'records',
      schemaNodes: [
        { id: 'f-src', name: 'source_file', type: 'string', valueSource: 'document' },
        { id: 'f-note', name: 'note', type: 'string', description: 'Keep', descriptionSource: 'suggested' },
      ],
    }
    const srcRev2: SchemaRevision = {
      ...rev5,
      schemaRevisionId: 'src-2',
      revisionNumber: 2,
      recordScope: 'records',
      schemaNodes: [
        { id: 'f-src', name: 'source_file', type: 'string', valueSource: 'source-filename' },
        { id: 'f-note', name: 'note', type: 'string', description: 'Keep' },
      ],
    }
    const srcSummaries: SchemaRevisionSummary[] = [
      { ...summaries[0]!, schemaRevisionId: 'src-2', revisionNumber: 2, recordScope: 'records' },
      { ...summaries[1]!, schemaRevisionId: 'src-1', revisionNumber: 1, recordScope: 'records' },
    ]
    render(
      <SchemaRevisionDiffView
        projectContextId="proj-1"
        extractionSchemaId="schema-1"
        revisions={srcSummaries}
        initialFromRevisionId="src-1"
        initialToRevisionId="src-2"
        currentRevision={{ schemaRevisionId: 'src-2', extractionSchemaId: 'schema-1', revisionNumber: 2, recordScope: 'records' }}
        preloadedRevisions={new Map([['src-1', srcRev1], ['src-2', srcRev2]])}
        layout="rail"
      />,
    )
    expect(screen.getByText(/value source document → source filename/)).toBeVisible()
    expect(screen.getByText(/description source suggested → none/)).toBeVisible()
  })

  it('does not label older same-template revisions outside the summary window as other template (R21-4)', () => {
    const rev1Same: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'rev-1-old',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
    }
    const rev2Other: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'rev-2-other',
      extractionSchemaId: 'schema-other',
      revisionNumber: 2,
    }
    const preloaded = new Map([
      ['rev-1-old', rev1Same],
      ['rev-2-other', rev2Other],
      ['rev-5', rev5],
    ])
    const { rerender } = render(
      <SchemaRevisionDiffView
        projectContextId="proj-1"
        extractionSchemaId="schema-1"
        revisions={summaries}
        initialFromRevisionId="rev-1-old"
        initialToRevisionId="rev-5"
        preloadedRevisions={preloaded}
        layout="rail"
      />,
    )
    const earlierOptionSame = screen.getAllByRole('option').find((o) => (o as HTMLOptionElement).value === 'rev-1-old')!
    expect(earlierOptionSame.textContent).toContain('Revision 1')
    expect(earlierOptionSame.textContent).not.toContain('other template')

    rerender(
      <SchemaRevisionDiffView
        projectContextId="proj-1"
        extractionSchemaId="schema-1"
        revisions={summaries}
        initialFromRevisionId="rev-2-other"
        initialToRevisionId="rev-5"
        preloadedRevisions={preloaded}
        layout="rail"
      />,
    )
    const earlierOptionOther = screen.getAllByRole('option').find((o) => (o as HTMLOptionElement).value === 'rev-2-other')!
    expect(earlierOptionOther.textContent).toBe('Revision 2 (other template)')
  })

  it('replaces UUID labels with loaded revision numbers and family suffixes for direct template links (R22-6)', async () => {
    const rev1Same: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'direct-rev-1-uuid',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
    }
    const rev2Other: SchemaRevision = {
      ...rev3,
      schemaRevisionId: 'direct-rev-2-other',
      extractionSchemaId: 'schema-other',
      revisionNumber: 2,
    }
    const loadRevision = vi.fn(async (revId: string) =>
      revId === 'direct-rev-1-uuid' ? rev1Same : revId === 'direct-rev-2-other' ? rev2Other : rev5,
    )
    const { rerender } = render(
      <SchemaRevisionDiffView
        projectContextId="proj-1"
        extractionSchemaId="schema-1"
        revisions={summaries}
        initialFromRevisionId="direct-rev-1-uuid"
        initialToRevisionId="rev-5"
        loadRevision={loadRevision}
        layout="rail"
      />,
    )
    const sameOptions = await screen.findAllByRole('option', { name: /Revision 1 ·/ })
    expect(sameOptions.length).toBeGreaterThan(0)
    expect(sameOptions[0]!.textContent).not.toContain('other template')

    rerender(
      <SchemaRevisionDiffView
        projectContextId="proj-1"
        extractionSchemaId="schema-1"
        revisions={summaries}
        initialFromRevisionId="direct-rev-2-other"
        initialToRevisionId="rev-5"
        loadRevision={loadRevision}
        layout="rail"
      />,
    )
    const otherOptions = await screen.findAllByRole('option', { name: 'Revision 2 (other template)' })
    expect(otherOptions.length).toBeGreaterThan(0)
  })

  it('still renders revision labels and swap control when revision summaries are empty but individual revisions load (R23-5)', async () => {
    const loadRevision = vi.fn(async (revId: string) => (revId === 'rev-3' ? rev3 : rev5))
    render(
      <SchemaRevisionDiffView
        projectContextId="proj-1"
        extractionSchemaId="schema-1"
        revisions={[]}
        initialFromRevisionId="rev-3"
        initialToRevisionId="rev-5"
        loadRevision={loadRevision}
        layout="rail"
      />,
    )
    const rev3Options = await screen.findAllByRole('option', { name: /Revision 3 ·/ })
    const rev5Options = await screen.findAllByRole('option', { name: /Revision 5 ·/ })
    expect(rev3Options.length).toBeGreaterThan(0)
    expect(rev5Options.length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Swap earlier and later revisions' })).toBeVisible()
  })
})
