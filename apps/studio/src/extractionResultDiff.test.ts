import { describe, expect, it } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import { computeTextDiffSegments, diffExtractionResults, filterComparedRows } from './extractionResultDiff'

type SavedValue = DurablePage['values'][number]

function makeValue(
  fieldId: string,
  name: string,
  modelValue: unknown,
  overrides: Partial<SavedValue> = {},
): SavedValue {
  return {
    id: `val-${fieldId}`,
    recordId: 'rec-doc',
    fieldId,
    path: ['document', name],
    selectionId: 'sel-1',
    schemaRevisionId: 'rev-1',
    node: { id: fieldId, name, type: 'string' } as SchemaNode,
    modelValue,
    evidence: [],
    links: [],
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

function makeSchema(schemaRevisionId: string, revisionNumber: number, recordScope: 'document' | 'records', schemaNodes: SchemaNode[]): SchemaRevision {
  return {
    schemaRevisionId,
    extractionSchemaId: 'schema-1',
    revisionNumber,
    origin: 'researcher-edit',
    createdAt: '2026-12-01T10:00:00Z',
    stabilisedAt: null,
    recordDescription: 'Test schema',
    recordScope,
    schemaNodes,
  }
}

describe('computeTextDiffSegments', () => {
  it('highlights word-level, punctuation-aware, and character-refined additions and removals', () => {
    const segments = computeTextDiffSegments('G. Rossi, Milano', 'Giovanni Rossi, Milano 1842')
    expect(segments).toEqual([
      { kind: 'removed', text: 'G.' },
      { kind: 'added', text: 'Giovanni' },
      { kind: 'same', text: ' Rossi, Milano' },
      { kind: 'added', text: ' 1842' },
    ])

    expect(computeTextDiffSegments('1842', '1843')).toEqual([
      { kind: 'same', text: '184' },
      { kind: 'removed', text: '2' },
      { kind: 'added', text: '3' },
    ])

    expect(computeTextDiffSegments('1842', '1842-03-14')).toEqual([
      { kind: 'same', text: '1842' },
      { kind: 'added', text: '-03-14' },
    ])

    expect(computeTextDiffSegments('Giovanni', 'Giovanna')).toEqual([
      { kind: 'same', text: 'Giovann' },
      { kind: 'removed', text: 'i' },
      { kind: 'added', text: 'a' },
    ])
  })
})

describe('diffExtractionResults', () => {
  it('links Article value changes to template edits and distinguishes model vs. reviewed basis', () => {
    const schemaA = makeSchema('rev-3', 3, 'document', [
      { id: 'f-author', name: 'author', type: 'string', description: 'Author name' },
      { id: 'f-date', name: 'pub_year', type: 'integer', description: 'Year only' },
      { id: 'f-legacy', name: 'legacy_note', type: 'string' },
    ])
    const schemaB = makeSchema('rev-5', 5, 'document', [
      { id: 'f-author', name: 'author', type: 'string', description: 'Author name' },
      { id: 'f-date', name: 'publication_date', type: 'date', description: 'Full ISO date' },
      { id: 'f-shelf', name: 'archive_shelfmark', type: 'string' },
    ])

    const pageA = makePage('ext-a', 'rev-3', [
      makeValue('f-author', 'author', 'G. Rossi', {
        correction: {
          revision: 1,
          decision: { action: 'EDITED', value: 'Giovanni Rossi', included: true, evidence: [] },
        } as unknown as SavedValue['correction'],
      }),
      makeValue('f-date', 'pub_year', 1842),
      makeValue('f-legacy', 'legacy_note', 'Old note'),
    ])

    const pageB = makePage('ext-b', 'rev-5', [
      makeValue('f-author', 'author', 'Giovanni Rossi'),
      makeValue('f-date', 'publication_date', '1842-03-14', {
        node: { id: 'f-date', name: 'publication_date', type: 'date' },
      }),
      makeValue('f-shelf', 'archive_shelfmark', 'MS. Lat. 402'),
    ])

    const modelDiff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      baselineSchema: schemaA,
      targetSchema: schemaB,
      strategy: 'ARTICLE',
      basis: 'model',
    })

    const rows = modelDiff.records[0]!.rows
    const byId = new Map(rows.map((r) => [r.fieldId, r]))
    expect(byId.get('f-author')?.status).toBe('changed')
    expect(byId.get('f-author')?.cause).toBe('same-template')
    expect(byId.get('f-date')?.status).toBe('changed')
    expect(byId.get('f-date')?.cause).toBe('template-edited')
    expect(byId.get('f-shelf')?.status).toBe('added')
    expect(byId.get('f-shelf')?.cause).toBe('template-added')
    expect(byId.get('f-legacy')?.status).toBe('removed')
    expect(byId.get('f-legacy')?.cause).toBe('template-removed')

    expect(filterComparedRows(rows, 'template-affected').map((r) => r.fieldId)).toEqual([
      'f-date',
      'f-legacy',
      'f-shelf',
    ])
    expect(filterComparedRows(rows, 'same-template').map((r) => r.fieldId)).toEqual(['f-author'])

    // Under reviewed basis, Run A's edited 'Giovanni Rossi' matches Run B's 'Giovanni Rossi' so it is unchanged as a value diff.
    const reviewedDiff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      baselineSchema: schemaA,
      targetSchema: schemaB,
      strategy: 'ARTICLE',
      basis: 'reviewed',
    })
    const reviewedAuthor = reviewedDiff.records[0]!.rows.find((r) => r.fieldId === 'f-author')
    expect(reviewedAuthor?.status).toBe('unchanged')
    expect(reviewedAuthor?.baseline.activeText).toBe('Giovanni Rossi')
    expect(reviewedAuthor?.decisionDiffers).toBe(true)
    expect(filterComparedRows(reviewedDiff.records[0]!.rows, 'changed').map((r) => r.fieldId)).not.toContain('f-author')
  })

  it('treats identical values with different approval status as unchanged across model and reviewed bases', () => {
    const schema = makeSchema('rev-1', 1, 'document', [
      { id: 'f-author', name: 'author', type: 'string' },
      { id: 'f-title', name: 'title', type: 'string' },
    ])
    const pageA = makePage('ext-a', 'rev-1', [
      makeValue('f-author', 'author', 'D.L. Parnas'),
      makeValue('f-title', 'title', 'On Modularization'),
    ])
    const pageB = makePage('ext-b', 'rev-1', [
      makeValue('f-author', 'author', 'D.L. Parnas', {
        correction: {
          revision: 1,
          decision: { action: 'APPROVED', value: 'D.L. Parnas', included: true, evidence: [] },
        } as unknown as SavedValue['correction'],
      }),
      makeValue('f-title', 'title', 'On Modularization', {
        correction: {
          revision: 1,
          decision: { action: 'APPROVED', value: 'On Modularization', included: true, evidence: [] },
        } as unknown as SavedValue['correction'],
      }),
    ])

    for (const basis of ['model', 'reviewed'] as const) {
      const diff = diffExtractionResults({
        baselinePage: pageA,
        targetPage: pageB,
        baselineSchema: schema,
        targetSchema: schema,
        strategy: 'ARTICLE',
        basis,
      })
      expect(diff.stats.changed).toBe(0)
      expect(diff.stats.unchanged).toBe(2)
      expect(diff.records[0]?.changedCount).toBe(0)
      expect(filterComparedRows(diff.records[0]!.rows, 'changed')).toEqual([])
      expect(diff.records[0]?.rows.every((row) => row.status === 'unchanged' && row.decisionDiffers)).toBe(true)
    }
  })

  it('aligns Catalog records by recordId, then recordIdentity, and separates unmatched records', () => {
    const schema = makeSchema('rev-1', 1, 'records', [
      { id: 'f-code', name: 'lot_code', type: 'string', recordIdentity: true },
      { id: 'f-item', name: 'description', type: 'string' },
    ])

    const pageA = makePage('ext-a', 'rev-1', [
      makeValue('f-code', 'lot_code', 'LOT-01', { id: 'a-1', recordId: 'rec-shared', path: ['records', 0, 'lot_code'] }),
      makeValue('f-item', 'description', 'Silver chalice', { id: 'a-2', recordId: 'rec-shared', path: ['records', 0, 'description'] }),
      makeValue('f-code', 'lot_code', 'LOT-02', { id: 'a-3', recordId: 'rec-a2', path: ['records', 1, 'lot_code'] }),
      makeValue('f-item', 'description', 'Wooden chest', { id: 'a-4', recordId: 'rec-a2', path: ['records', 1, 'description'] }),
      makeValue('f-code', 'lot_code', 'LOT-ONLY-A', { id: 'a-5', recordId: 'rec-a3', path: ['records', 2, 'lot_code'] }),
    ])

    const pageB = makePage('ext-b', 'rev-1', [
      makeValue('f-code', 'lot_code', 'LOT-01', { id: 'b-1', recordId: 'rec-shared', path: ['records', 0, 'lot_code'] }),
      makeValue('f-item', 'description', 'Gilded silver chalice', { id: 'b-2', recordId: 'rec-shared', path: ['records', 0, 'description'] }),
      makeValue('f-code', 'lot_code', 'lot-02', { id: 'b-3', recordId: 'rec-b-reassigned', path: ['records', 1, 'lot_code'] }),
      makeValue('f-item', 'description', 'Carved wooden chest', { id: 'b-4', recordId: 'rec-b-reassigned', path: ['records', 1, 'description'], processing: 'saved' }),
      makeValue('f-code', 'lot_code', 'LOT-NEW-B', { id: 'b-5', recordId: 'rec-b3', path: ['records', 2, 'lot_code'] }),
    ])

    const diff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      baselineSchema: schema,
      targetSchema: schema,
      strategy: 'CATALOG',
    })

    expect(diff.stats.recordsMatched).toBe(2)
    expect(diff.stats.recordsOnlyBaseline).toBe(1)
    expect(diff.stats.recordsOnlyTarget).toBe(1)

    expect(diff.records[0]?.matchReason).toBe('recordId')
    expect(diff.records[1]?.matchReason).toBe('recordIdentity')
    expect(diff.records[1]?.rows.find((r) => r.fieldId === 'f-item')?.status).toBe('changed')
    expect(diff.records[2]?.alignment).toBe('only-in-baseline')
    expect(diff.records[3]?.alignment).toBe('only-in-target')
  })

  it('detects newly-found and lost transitions on unchanged fields', () => {
    const schema = makeSchema('rev-1', 1, 'document', [
      { id: 'f-1', name: 'folio', type: 'string' },
      { id: 'f-2', name: 'scribe', type: 'string' },
    ])
    const pageA = makePage('ext-a', 'rev-1', [
      makeValue('f-1', 'folio', null, { processing: 'absent' }),
      makeValue('f-2', 'scribe', 'Frate Luca', { processing: 'saved' }),
    ])
    const pageB = makePage('ext-b', 'rev-1', [
      makeValue('f-1', 'folio', 'fol. 12r', { processing: 'saved' }),
      makeValue('f-2', 'scribe', null, { processing: 'absent' }),
    ])

    const diff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      baselineSchema: schema,
      targetSchema: schema,
      strategy: 'ARTICLE',
    })

    expect(diff.records[0]?.rows.find((r) => r.fieldId === 'f-1')?.status).toBe('newly-found')
    expect(diff.records[0]?.rows.find((r) => r.fieldId === 'f-2')?.status).toBe('lost')
    expect(diff.stats.newlyFound).toBe(1)
    expect(diff.stats.lost).toBe(1)
  })

  it('merges same-name fields with regenerated UUIDs instead of reporting false removed+added pairs, and keeps old/new replacements adjacent', () => {
    const rev1 = makeSchema('rev-1', 1, 'document', [
      { id: 'uuid-1-title', name: 'title', type: 'string' },
      { id: 'uuid-1-old-slot', name: 'old_header', type: 'string' },
      { id: 'uuid-1-author', name: 'author', type: 'string' },
    ])
    const rev2 = makeSchema('rev-2', 2, 'document', [
      { id: 'uuid-2-title', name: 'title', type: 'string' },
      { id: 'uuid-2-new-slot', name: 'new_header', type: 'string' },
      { id: 'uuid-2-author', name: 'author', type: 'string' },
    ])

    const page1 = makePage('ext-1', 'rev-1', [
      makeValue('uuid-1-title', 'title', 'Statuti Civici'),
      makeValue('uuid-1-old-slot', 'old_header', 'Cap. I'),
      makeValue('uuid-1-author', 'author', 'G. Rossi'),
    ])
    const page2 = makePage('ext-2', 'rev-2', [
      makeValue('uuid-2-title', 'title', 'Statuti Civici'),
      makeValue('uuid-2-new-slot', 'new_header', 'Libro I'),
      makeValue('uuid-2-author', 'author', 'Giovanni Rossi'),
    ])

    const diff = diffExtractionResults({
      baselinePage: page1,
      targetPage: page2,
      baselineSchema: rev1,
      targetSchema: rev2,
      strategy: 'ARTICLE',
    })

    const rows = diff.records[0]!.rows
    expect(rows.map((r) => [r.fieldName, r.status, r.cause])).toEqual([
      ['title', 'unchanged', 'same-template'],
      ['old_header', 'removed', 'template-removed'],
      ['new_header', 'added', 'template-added'],
      ['author', 'changed', 'same-template'],
    ])

    // Even when schema revisions are null, name fallback still pairs 'title' cleanly.
    const noSchemaDiff = diffExtractionResults({
      baselinePage: page1,
      targetPage: page2,
      strategy: 'ARTICLE',
    })
    expect(noSchemaDiff.records[0]!.rows.map((r) => [r.fieldName, r.status])).toEqual([
      ['title', 'unchanged'],
      ['old_header', 'removed'],
      ['new_header', 'added'],
      ['author', 'changed'],
    ])
  })
})
