import { describe, expect, it } from 'vitest'
import type { SchemaNode } from 'extraction/schema'
import { diffSchemaRevisions } from './schemaChanges'

const baseNodes: SchemaNode[] = [
  { id: 'f-title', name: 'title', type: 'string', description: 'Main heading on title page.' },
  { id: 'f-year', name: 'pub_year', type: 'integer', description: 'Year of printing.' },
  {
    id: 'f-group',
    name: 'printer',
    type: 'object',
    children: [
      { id: 'f-city', name: 'city', type: 'string' },
      { id: 'f-legacy', name: 'legacy_mark', type: 'string' },
    ],
  },
  { id: 'f-kind', name: 'kind', type: 'string', allowedValues: ['pamphlet', 'broadside'] },
]

describe('diffSchemaRevisions', () => {
  it('detects equivalent definitions across separate revisions', () => {
    const a = { recordDescription: 'Printed pamphlets.', recordScope: 'document' as const, schemaNodes: baseNodes }
    const b = { recordDescription: 'Printed pamphlets.', recordScope: 'document' as const, schemaNodes: structuredClone(baseNodes) }

    const diff = diffSchemaRevisions(a, b)
    expect(diff.sameDefinition).toBe(true)
    expect(diff.changes).toHaveLength(0)
    expect(diff.scopeChange).toBeNull()
    expect(diff.recordDescriptionChange).toBeNull()
    expect(diff.counts.total).toBe(0)
  })

  it('tracks added, removed, renamed, retyped, note-edited, allowedValues, recordIdentity, and moved fields', () => {
    const before = {
      recordDescription: 'Printed pamphlets.',
      recordScope: 'document' as const,
      schemaNodes: baseNodes,
    }
    const after = {
      recordDescription: 'Printed pamphlets and broadsides.',
      recordScope: 'records' as const,
      schemaNodes: [
        { id: 'f-year', name: 'publication_date', type: 'date' as const, description: 'ISO date (YYYY-MM-DD).' },
        { id: 'f-title', name: 'title', type: 'string' as const, description: 'Main heading on title page.', recordIdentity: true as const },
        {
          id: 'f-group',
          name: 'printer',
          type: 'object' as const,
          children: [
            { id: 'f-city', name: 'city', type: 'string' as const },
          ],
        },
        { id: 'f-kind', name: 'kind', type: 'string' as const, allowedValues: ['pamphlet', 'edict'] },
        { id: 'f-shelf', name: 'archive_shelfmark', type: 'string' as const, description: 'Catalog call number.' },
      ],
    }

    const diff = diffSchemaRevisions(before, after)
    expect(diff.sameDefinition).toBe(false)
    expect(diff.scopeChange).toEqual({ before: 'document', after: 'records' })
    expect(diff.recordDescriptionChange).toEqual({
      before: 'Printed pamphlets.',
      after: 'Printed pamphlets and broadsides.',
    })

    const year = diff.changesById.get('f-year')
    expect(year?.kind).toBe('modified')
    expect(year?.details).toEqual(expect.arrayContaining(['renamed', 'retyped', 'note', 'moved']))

    const title = diff.changesById.get('f-title')
    expect(title?.details).toEqual(expect.arrayContaining(['recordIdentity', 'moved']))

    const kind = diff.changesById.get('f-kind')
    expect(kind?.details).toContain('allowedValues')
    expect(kind?.addedAllowedValues).toEqual(['edict'])
    expect(kind?.removedAllowedValues).toEqual(['broadside'])

    const added = diff.changesById.get('f-shelf')
    expect(added?.kind).toBe('added')
    expect(added?.afterPath).toEqual(['archive_shelfmark'])

    const removed = diff.changesById.get('f-legacy')
    expect(removed?.kind).toBe('removed')
    expect(removed?.beforePath).toEqual(['printer', 'legacy_mark'])

    // Merged tree preserves removed nested field in-place alongside retained siblings.
    const printer = diff.reviewNodes.find((n) => n.id === 'f-group')
    expect(printer?.children?.map((c) => c.id)).toEqual(['f-city', 'f-legacy'])
    expect(diff.counts).toEqual({ added: 1, removed: 1, modified: 3, total: 5 })
  })

  it('does not mark trailing siblings as moved when a field is inserted above them', () => {
    const before = {
      recordDescription: 'Records.',
      recordScope: 'document' as const,
      schemaNodes: [
        { id: 'f-1', name: 'first', type: 'string' as const },
        { id: 'f-2', name: 'second', type: 'string' as const },
      ],
    }
    const after = {
      recordDescription: 'Records.',
      recordScope: 'document' as const,
      schemaNodes: [
        { id: 'f-0', name: 'zeroth', type: 'string' as const },
        { id: 'f-1', name: 'first', type: 'string' as const },
        { id: 'f-2', name: 'second', type: 'string' as const },
      ],
    }

    const diff = diffSchemaRevisions(before, after)
    expect(diff.changes).toHaveLength(1)
    expect(diff.changes[0]?.id).toBe('f-0')
    expect(diff.changes[0]?.kind).toBe('added')
  })

  it('detects valueSource and descriptionSource changes as non-equivalent definitions', () => {
    const before = {
      recordDescription: 'Records.',
      recordScope: 'records' as const,
      schemaNodes: [
        { id: 'f-file', name: 'source_file', type: 'string' as const, valueSource: 'document' as const },
        { id: 'f-note', name: 'note', type: 'string' as const, description: 'Hint', descriptionSource: 'suggested' as const },
      ],
    }
    const after = {
      recordDescription: 'Records.',
      recordScope: 'records' as const,
      schemaNodes: [
        { id: 'f-file', name: 'source_file', type: 'string' as const, valueSource: 'source-filename' as const },
        { id: 'f-note', name: 'note', type: 'string' as const, description: 'Hint' },
      ],
    }

    const diff = diffSchemaRevisions(before, after)
    expect(diff.sameDefinition).toBe(false)
    expect(diff.sameSemanticDefinition).toBe(false)
    expect(diff.changesById.get('f-file')?.details).toContain('valueSource')
    expect(diff.changesById.get('f-note')?.details).toContain('descriptionSource')
    expect(diff.summary).not.toBe('No structural changes')
  })

  it('keeps pure sibling reorder (`moved`) semantically equivalent while exposing structural delta', () => {
    const before = {
      recordDescription: 'Docs.',
      recordScope: 'document' as const,
      schemaNodes: [
        { id: 'f-a', name: 'alpha', type: 'string' as const },
        { id: 'f-b', name: 'beta', type: 'string' as const },
      ],
    }
    const after = {
      recordDescription: 'Docs.',
      recordScope: 'document' as const,
      schemaNodes: [
        { id: 'f-b', name: 'beta', type: 'string' as const },
        { id: 'f-a', name: 'alpha', type: 'string' as const },
      ],
    }

    const diff = diffSchemaRevisions(before, after)
    expect(diff.sameDefinition).toBe(false)
    expect(diff.sameSemanticDefinition).toBe(true)
    expect(diff.changesById.get('f-a')?.details).toEqual(['moved'])
  })

  it('propagates descendant changes to composite ancestor subtreeChangesById', () => {
    const before = {
      recordDescription: 'Docs.',
      recordScope: 'document' as const,
      schemaNodes: [
        {
          id: 'f-entries',
          name: 'entries',
          type: 'array' as const,
          children: [{ id: 'c-yr', name: 'year', type: 'integer' as const }],
        },
      ],
    }
    const after = {
      recordDescription: 'Docs.',
      recordScope: 'document' as const,
      schemaNodes: [
        {
          id: 'f-entries',
          name: 'entries',
          type: 'array' as const,
          children: [{ id: 'c-yr', name: 'yr', type: 'integer' as const }],
        },
      ],
    }

    const diff = diffSchemaRevisions(before, after)
    expect(diff.changesById.get('f-entries')).toBeUndefined()
    expect(diff.subtreeChangesById.get('f-entries')?.map((c) => c.id)).toEqual(['c-yr'])
  })

  it('treats moving a field to a different parent as semantic reparenting rather than sibling reorder (R1-8)', () => {
    const before = {
      recordDescription: 'Docs.',
      recordScope: 'document' as const,
      schemaNodes: [
        {
          id: 'g-pub',
          name: 'publication',
          type: 'object' as const,
          children: [{ id: 'c-yr', name: 'year', type: 'integer' as const }],
        },
        {
          id: 'g-sale',
          name: 'sale',
          type: 'object' as const,
          children: [{ id: 'c-price', name: 'price', type: 'string' as const }],
        },
      ],
    }
    const after = {
      recordDescription: 'Docs.',
      recordScope: 'document' as const,
      schemaNodes: [
        {
          id: 'g-pub',
          name: 'publication',
          type: 'object' as const,
          children: [],
        },
        {
          id: 'g-sale',
          name: 'sale',
          type: 'object' as const,
          children: [
            { id: 'c-price', name: 'price', type: 'string' as const },
            { id: 'c-yr', name: 'year', type: 'integer' as const },
          ],
        },
      ],
    }

    const diff = diffSchemaRevisions(before, after)
    expect(diff.sameSemanticDefinition).toBe(false)
    expect(diff.changesById.get('c-yr')?.details).toEqual(['reparented'])
    expect(diff.subtreeChangesById.get('g-pub')?.some((c) => c.id === 'c-yr')).toBe(true)
    expect(diff.subtreeChangesById.get('g-sale')?.some((c) => c.id === 'c-yr')).toBe(true)
  })
})
