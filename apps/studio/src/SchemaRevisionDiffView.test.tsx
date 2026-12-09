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
})
