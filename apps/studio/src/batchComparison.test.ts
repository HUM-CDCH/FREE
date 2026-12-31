import { describe, expect, it } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { BatchExtraction } from '../shared/batchExtraction.contract'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import { batchCompareProjections, comparisonExtractionIds } from '../shared/batchCompareProjections'
import { batchCompareRowStatus } from './projectContexts/batchCompareRows'
import { loadBatchComparison } from './projectContexts/loadBatchComparison'
import {
  collectBatchReferencedRevisions,
  defaultBatchComparePair,
  diffBatchExtractions,
  resolveBatchColumnChangesForPair,
} from './batchComparison'

type SavedValue = DurablePage['values'][number]

function makeValue(
  fieldId: string,
  name: string,
  modelValue: unknown,
  processing: 'saved' | 'absent' = 'saved',
  overrides: Partial<SavedValue> = {},
): SavedValue {
  return {
    id: `v-${fieldId}`,
    recordId: 'rec-0',
    fieldId,
    path: ['document', name],
    selectionId: 'sel',
    schemaRevisionId: '',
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
    ...overrides,
  } as unknown as SavedValue
}

function makePage(extractionId: string, schemaRevisionId: string, values: SavedValue[]): DurablePage {
  const stamped = values.map((v) =>
    v.schemaRevisionId ? v : ({ ...v, schemaRevisionId } as SavedValue),
  )
  return {
    extractionId,
    snapshotVersion: 1,
    feedbackVersion: 0,
    finalization: null,
    review: null,
    status: 'COMPLETED',
    reviewCounts: { required: stamped.length, toCheck: stamped.length, approved: 0, edited: 0, rejected: 0 },
    values: stamped,
    total: stamped.length,
    next: null,
    coverage: null,
    schemaRevisionId,
    schemaRevisions: [],
  } as unknown as DurablePage
}

function makeBatch(id: string, revId: string, revNum: number, docIds: string[], missingCounts: number[]): BatchExtraction {
  return {
    batchExtractionId: id,
    projectContextId: 'proj-1',
    schemaRevisionId: revId,
    extractionSchemaId: 'schema-1',
    extractionSchemaName: 'Pamphlets',
    schemaRevisionNumber: revNum,
    strategy: 'ARTICLE',
    executionStatus: 'COMPLETED',
    createdAt: '2026-12-01T10:00:00Z',
    trial: true,
    members: docIds.map((docId, idx) => ({
      extractionId: `${id}-${docId}`,
      sourceDocumentId: docId,
      sourceRepresentationRevisionId: `src-${docId}`,
      executionStatus: 'COMPLETED',
      completed: true,
      reviewable: true,
      missingCount: missingCounts[idx] ?? 0,
      currentReview: null,
    })),
  }
}

function makeSchema(id: string, num: number, nodes: SchemaNode[]): SchemaRevision {
  return {
    schemaRevisionId: id,
    extractionSchemaId: 'schema-1',
    revisionNumber: num,
    origin: 'researcher-edit',
    createdAt: '2026-12-01T10:00:00Z',
    stabilisedAt: null,
    recordDescription: 'Pamphlet',
    recordScope: 'document',
    schemaNodes: nodes,
  }
}

describe('diffBatchExtractions', () => {
  it('only reads aligned, reviewable pairs once across both comparison bases', () => {
    const baseline = makeBatch('base', 'rev', 1, ['a', 'b', 'c', 'old'], [])
    const target = makeBatch('target', 'rev', 2, ['c', 'a', 'new', 'b'], [])
    baseline.members[1]!.reviewable = false
    target.members[0]!.executionStatus = 'FAILED'
    expect(comparisonExtractionIds(baseline, target)).toEqual(['base-a', 'target-a'])
    expect(comparisonExtractionIds(baseline, baseline)).toEqual(['base-a', 'base-c', 'base-old'])
  })

  it('aligns shared documents, counts missing deltas, and propagates schema changes to columns', () => {
    const schemaA = makeSchema('rev-3', 3, [
      { id: 'f-author', name: 'author', type: 'string' },
      { id: 'f-date', name: 'pub_year', type: 'string' },
    ])
    const schemaB = makeSchema('rev-5', 5, [
      { id: 'f-author', name: 'author', type: 'string' },
      { id: 'f-date', name: 'pub_date', type: 'date' },
      { id: 'f-shelf', name: 'shelfmark', type: 'string' },
    ])

    const batchA = makeBatch('b-a', 'rev-3', 3, ['doc-1', 'doc-2'], [1, 0])
    const batchB = makeBatch('b-b', 'rev-5', 5, ['doc-1', 'doc-2', 'doc-3'], [0, 0, 0])

    const baselinePages = new Map<string, DurablePage>([
      ['b-a-doc-1', makePage('b-a-doc-1', 'rev-3', [makeValue('f-author', 'author', 'G. Rossi'), makeValue('f-date', 'pub_year', null, 'absent')])],
      ['b-a-doc-2', makePage('b-a-doc-2', 'rev-3', [makeValue('f-author', 'author', 'A. Manzoni'), makeValue('f-date', 'pub_year', '1840')])],
    ])
    const targetPages = new Map<string, DurablePage>([
      ['b-b-doc-1', makePage('b-b-doc-1', 'rev-5', [makeValue('f-author', 'author', 'G. Rossi'), makeValue('f-date', 'pub_date', '1842-03-14'), makeValue('f-shelf', 'shelfmark', 'MS 402')])],
      ['b-b-doc-2', makePage('b-b-doc-2', 'rev-5', [makeValue('f-author', 'author', 'A. Manzoni'), makeValue('f-date', 'pub_date', '1840'), makeValue('f-shelf', 'shelfmark', 'MS 418')])],
      ['b-b-doc-3', makePage('b-b-doc-3', 'rev-5', [makeValue('f-author', 'author', 'C. Cattaneo')])],
    ])

    const result = diffBatchExtractions({
      baseline: batchA,
      target: batchB,
      baselinePages,
      targetPages,
      baselineSchema: schemaA,
      targetSchema: schemaB,
      documentName: (id) => `Name ${id}`,
    })

    expect(result.stats).toMatchObject({
      sharedDocs: 2,
      unavailableDocs: 0,
      onlyBaselineDocs: 0,
      onlyTargetDocs: 1,
      changedDocs: 2,
      changedValues: 3,
      missingBaseline: 1,
      missingTarget: 0,
      recordsBaseline: 2,
      recordsTarget: 2,
    })

    expect(result.columns.find((c) => c.fieldId === 'f-shelf')?.schemaChange?.kind).toBe('added')
    expect(result.rows[0]?.sourceDocumentId).toBe('doc-1')
    expect(result.rows[0]?.cells.get('f-date')?.status).toBe('newly-found')
    expect(result.rows[2]?.alignment).toBe('only-in-target')
  })

  it('treats identical batch values differing only in approval status as unchanged', () => {
    const schema = makeSchema('rev-1', 1, [{ id: 'f-author', name: 'author', type: 'string' }])
    const batchA = makeBatch('b-a', 'rev-1', 1, ['doc-1'], [0])
    const batchB = makeBatch('b-b', 'rev-1', 1, ['doc-1'], [0])

    const approvedAuthor = {
      ...makeValue('f-author', 'author', 'D.L. Parnas'),
      correction: {
        revision: 1,
        decision: { action: 'APPROVED', value: 'D.L. Parnas', included: true, evidence: [] },
      },
    } as unknown as SavedValue

    const baselinePages = new Map<string, DurablePage>([
      ['b-a-doc-1', makePage('b-a-doc-1', 'rev-1', [makeValue('f-author', 'author', 'D.L. Parnas')])],
    ])
    const targetPages = new Map<string, DurablePage>([
      ['b-b-doc-1', makePage('b-b-doc-1', 'rev-1', [approvedAuthor])],
    ])

    for (const basis of ['model', 'reviewed'] as const) {
      const result = diffBatchExtractions({
        baseline: batchA,
        target: batchB,
        baselinePages,
        targetPages,
        baselineSchema: schema,
        targetSchema: schema,
        basis,
        documentName: (id) => `Name ${id}`,
      })
      expect(result.rows[0]?.changedCount).toBe(0)
      expect(result.rows[0]?.cells.get('f-author')?.status).toBe('unchanged')
      expect(result.stats.changedValues).toBe(0)
      expect(result.stats.changedDocs).toBe(0)
    }
  })

  it('merges columns by field name when revisions have regenerated field UUIDs', () => {
    const schemaA = makeSchema('rev-1', 1, [{ id: 'old-title-id', name: 'title', type: 'string' }])
    const schemaB = makeSchema('rev-2', 2, [{ id: 'new-title-id', name: 'title', type: 'string' }])
    const batchA = makeBatch('b-a', 'rev-1', 1, ['doc-1'], [0])
    const batchB = makeBatch('b-b', 'rev-2', 2, ['doc-1'], [0])

    const result = diffBatchExtractions({
      baseline: batchA,
      target: batchB,
      baselinePages: new Map([['b-a-doc-1', makePage('b-a-doc-1', 'rev-1', [makeValue('old-title-id', 'title', 'De Officiis')])]]),
      targetPages: new Map([['b-b-doc-1', makePage('b-b-doc-1', 'rev-2', [makeValue('new-title-id', 'title', 'De Officiis')])]]),
      baselineSchema: schemaA,
      targetSchema: schemaB,
      documentName: (id) => id,
    })

    expect(result.columns).toHaveLength(1)
    expect(result.columns[0]).toMatchObject({ fieldId: 'new-title-id', name: 'title', schemaChange: null })
    expect(result.rows[0]?.changedCount).toBe(0)
  })

  it('aligns Catalog batch members without recordIdentity across different recordIds', () => {
    const schema: SchemaRevision = {
      schemaRevisionId: 'rev-cat',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'researcher-edit',
      createdAt: '2026-12-01T10:00:00Z',
      stabilisedAt: null,
      recordDescription: 'Entries',
      recordScope: 'records',
      schemaNodes: [{ id: 'f-item', name: 'item', type: 'string' }],
    }
    const batchA: BatchExtraction = { ...makeBatch('b-a', 'rev-cat', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const batchB: BatchExtraction = { ...makeBatch('b-b', 'rev-cat', 1, ['doc-1'], [0]), strategy: 'CATALOG' }

    const result = diffBatchExtractions({
      baseline: batchA,
      target: batchB,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'rev-cat', [
            { ...makeValue('f-item', 'item', 'Chalice'), recordId: 'rec-a1', path: ['records', 0, 'item'], links: [{ resultPath: ['records', 0, 'item'], evidenceAnchorId: 'a_p2_s1', precision: 'segment' }] } as unknown as SavedValue,
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'rev-cat', [
            { ...makeValue('f-item', 'item', 'Silver chalice'), recordId: 'rec-b1', path: ['records', 0, 'item'], links: [{ resultPath: ['records', 0, 'item'], evidenceAnchorId: 'a_p2_s1', precision: 'segment' }] } as unknown as SavedValue,
          ]),
        ],
      ]),
      baselineSchema: schema,
      targetSchema: schema,
      documentName: (id) => id,
    })

    expect(result.stats.recordsBaseline).toBe(1)
    expect(result.stats.recordsTarget).toBe(1)
    expect(result.rows[0]?.cells.get('f-item')).toMatchObject({
      status: 'changed',
      baselineSummary: 'Chalice',
      targetSummary: 'Silver chalice',
    })

    // Across different sourceRepresentationRevisionIds, evidence matching is skipped in favor of order
    const crossGenBatchB: BatchExtraction = {
      ...batchB,
      members: batchB.members.map((m) => ({
        ...m,
        sourceRepresentationRevisionId: 'src-doc-1-v2',
      })),
    }
    const crossGenResult = diffBatchExtractions({
      baseline: batchA,
      target: crossGenBatchB,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'rev-cat', [
            { ...makeValue('f-item', 'item', 'Chalice'), recordId: 'rec-a1', path: ['records', 0, 'item'], links: [{ resultPath: ['records', 0, 'item'], evidenceAnchorId: 'a_p2_s1', precision: 'segment' }] } as unknown as SavedValue,
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'rev-cat', [
            { ...makeValue('f-item', 'item', 'Silver chalice'), recordId: 'rec-b1', path: ['records', 0, 'item'], links: [{ resultPath: ['records', 0, 'item'], evidenceAnchorId: 'a_p2_s1', precision: 'segment' }] } as unknown as SavedValue,
          ]),
        ],
      ]),
      baselineSchema: schema,
      targetSchema: schema,
      documentName: (id) => id,
    })
    expect(crossGenResult.rows[0]?.diff?.records[0]?.matchReason).toBe('order')
    expect(crossGenResult.rows[0]?.diff?.records[0]?.rows[0]?.sameEvidenceAnchor).toBe(false)
  })

  it('classifies mixed-revision batch members by producing revision even when both batches share admission pin r1', () => {
    const r1 = makeSchema('rev-1', 1, [
      { id: 'f-title', name: 'title', type: 'string', description: 'Title v1' },
      { id: 'f-year', name: 'year', type: 'string', description: 'Year v1' },
    ])
    const r2 = makeSchema('rev-2', 2, [
      { id: 'f-title', name: 'title', type: 'string', description: 'Title v1' },
      { id: 'f-year', name: 'year', type: 'string', description: 'Year v2 (updated instructions)' },
    ])
    const batchA = makeBatch('b-a', 'rev-1', 1, ['doc-1'], [0])
    const batchB = makeBatch('b-b', 'rev-1', 1, ['doc-1'], [0])

    const result = diffBatchExtractions({
      baseline: batchA,
      target: batchB,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'rev-1', [
            makeValue('f-title', 'title', 'Catalogo', 'saved', { selectionId: 'sel-a', schemaRevisionId: 'rev-1' }),
            makeValue('f-year', 'year', '1901', 'saved', { selectionId: 'sel-a', schemaRevisionId: 'rev-1' }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'rev-2', [
            makeValue('f-title', 'title', 'Catalogo', 'saved', { selectionId: 'sel-a', schemaRevisionId: 'rev-1' }),
            makeValue('f-year', 'year', '1901', 'saved', { selectionId: 'sel-b', schemaRevisionId: 'rev-2' }),
          ]),
        ],
      ]),
      baselineSchema: r1,
      targetSchema: r1,
      revisionsById: new Map([['rev-1', r1], ['rev-2', r2]]),
      documentName: (id) => id,
    })

    expect(result.producingRevisions).toEqual({ baseline: ['rev-1'], target: ['rev-1', 'rev-2'] })
    const row = result.rows[0]!
    expect(row.changedCount).toBe(0)
    expect(row.definitionOnlyDiffCount).toBe(1)
    expect(row.cells.get('f-title')?.fieldRelation).toBe('same-definition')
    expect(row.cells.get('f-year')?.fieldRelation).toBe('different-definition')
    expect(row.cells.get('f-year')?.targetRevisionIds).toEqual(['rev-2'])
    expect(result.stats.definitionOnlyDocs).toBe(1)
  })

  it('isolates baseline and target page maps and avoids column collisions when valueSource switches scope', () => {
    const batchA: BatchExtraction = { ...makeBatch('b-a', 'rev-1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const batchB: BatchExtraction = { ...makeBatch('b-b', 'rev-2', 2, ['doc-1'], [0]), strategy: 'CATALOG' }

    // Same fieldId switches from record scope (no valueSource) to document scope (valueSource: 'source-filename').
    const sharedMap = new Map<string, DurablePage>([
      [
        'b-a-doc-1',
        makePage('b-a-doc-1', 'rev-1', [
          makeValue('f-shared', 'source_ref', 'rec-val', 'saved', {
            recordId: 'rec-1',
            path: ['records', 0, 'source_ref'],
            node: { id: 'f-shared', name: 'source_ref', type: 'string' },
          }),
        ]),
      ],
      [
        'b-b-doc-1',
        makePage('b-b-doc-1', 'rev-2', [
          makeValue('f-shared', 'source_ref', 'doc-val.pdf', 'saved', {
            recordId: 'rec-doc',
            path: ['document', 'source_ref'],
            node: { id: 'f-shared', name: 'source_ref', type: 'string', valueSource: 'source-filename' },
          }),
        ]),
      ],
    ])

    const result = diffBatchExtractions({
      baseline: batchA,
      target: batchB,
      baselinePages: sharedMap,
      targetPages: sharedMap,
      baselineSchema: null,
      targetSchema: null,
      documentName: (id) => id,
    })

    expect(result.columns.map((c) => [c.key, c.document])).toEqual([
      ['doc:f-shared', true],
      ['rec:f-shared', false],
    ])
    expect(result.rows[0]?.cells.has('doc:f-shared')).toBe(true)
    expect(result.rows[0]?.cells.has('rec:f-shared')).toBe(true)
  })

  it('aggregates multiple producing revisions across Catalog records and includes completed empty Catalog runs', () => {
    const r1: SchemaRevision = {
      ...makeSchema('rev-1', 1, [{ id: 'f-item', name: 'item', type: 'string', description: 'v1' }]),
      recordScope: 'records',
    }
    const r2: SchemaRevision = {
      ...makeSchema('rev-2', 2, [{ id: 'f-item', name: 'item', type: 'string', description: 'v2' }]),
      recordScope: 'records',
    }
    const batchA: BatchExtraction = { ...makeBatch('b-a', 'rev-1', 1, ['doc-1', 'doc-empty'], [0, 0]), strategy: 'CATALOG' }
    const batchB: BatchExtraction = { ...makeBatch('b-b', 'rev-1', 1, ['doc-1', 'doc-empty'], [0, 0]), strategy: 'CATALOG' }
    batchA.members[1]!.reviewable = false
    batchB.members[1]!.reviewable = false

    expect(comparisonExtractionIds(batchA, batchB)).toEqual([
      'b-a-doc-1',
      'b-b-doc-1',
      'b-a-doc-empty',
      'b-b-doc-empty',
    ])

    const result = diffBatchExtractions({
      baseline: batchA,
      target: batchB,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'rev-1', [
            makeValue('f-item', 'item', 'A', 'saved', { id: 'a1', recordId: 'rec-1', path: ['records', 0, 'item'], schemaRevisionId: 'rev-1' }),
            makeValue('f-item', 'item', 'B', 'saved', { id: 'a2', recordId: 'rec-2', path: ['records', 1, 'item'], schemaRevisionId: 'rev-1' }),
          ]),
        ],
        ['b-a-doc-empty', makePage('b-a-doc-empty', 'rev-1', [])],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'rev-2', [
            makeValue('f-item', 'item', 'A', 'saved', { id: 'b1', recordId: 'rec-1', path: ['records', 0, 'item'], schemaRevisionId: 'rev-1' }),
            makeValue('f-item', 'item', 'B', 'saved', { id: 'b2', recordId: 'rec-2', path: ['records', 1, 'item'], schemaRevisionId: 'rev-2' }),
          ]),
        ],
        ['b-b-doc-empty', makePage('b-b-doc-empty', 'rev-1', [])],
      ]),
      baselineSchema: r1,
      targetSchema: r1,
      revisionsById: new Map([['rev-1', r1], ['rev-2', r2]]),
      documentName: (id) => id,
    })

    const doc1 = result.rows.find((r) => r.sourceDocumentId === 'doc-1')!
    const cell = doc1.cells.get('f-item')!
    expect(cell.targetRevisionIds).toEqual(['rev-1', 'rev-2'])
    expect(cell.fieldRelation).toBe('mixed')
    const emptyDoc = result.rows.find((r) => r.sourceDocumentId === 'doc-empty')!
    expect(emptyDoc.alignment).toBe('shared')
    expect(emptyDoc.recordsBaseline).toBe(0)
    expect(emptyDoc.recordsTarget).toBe(0)
  })

  it('marks Article vs Catalog batches as unavailable instead of unchanged (R1-1) and labels one-sided empty Catalog as extracted (R1-18)', () => {
    const artSchema: SchemaRevision = { ...makeSchema('rev-art', 1, [{ id: 'f-title', name: 'title', type: 'string' }]), recordScope: 'document' }
    const catSchema: SchemaRevision = { ...makeSchema('rev-cat', 2, [{ id: 'f-title', name: 'title', type: 'string' }]), recordScope: 'records' }
    const artBatch: BatchExtraction = { ...makeBatch('b-art', 'rev-art', 1, ['doc-1'], [0]), strategy: 'ARTICLE' }
    const catBatch: BatchExtraction = {
      ...makeBatch('b-cat', 'rev-cat', 2, ['doc-1', 'doc-empty'], [0, 0]),
      strategy: 'CATALOG',
      members: makeBatch('b-cat', 'rev-cat', 2, ['doc-1', 'doc-empty'], [0, 0]).members.map((m) =>
        m.sourceDocumentId === 'doc-empty' ? { ...m, reviewable: false } : m,
      ),
    }
    const result = diffBatchExtractions({
      baseline: artBatch,
      target: catBatch,
      baselinePages: new Map([['b-art-doc-1', makePage('b-art-doc-1', 'rev-art', [makeValue('f-title', 'title', 'A', 'saved', { schemaRevisionId: 'rev-art' })])]]),
      targetPages: new Map([
        ['b-cat-doc-1', makePage('b-cat-doc-1', 'rev-cat', [makeValue('f-title', 'title', 'A', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'rev-cat' })])],
        ['b-cat-doc-empty', makePage('b-cat-doc-empty', 'rev-cat', [])],
      ]),
      baselineSchema: artSchema,
      targetSchema: catSchema,
      documentName: (id) => id,
    })

    const sharedDoc = result.rows.find((r) => r.sourceDocumentId === 'doc-1')!
    expect(sharedDoc.alignment).toBe('unavailable')
    expect(sharedDoc.unavailableReason).toBe('Cannot compare Article and Catalog batches.')
    expect(result.stats.sharedDocs).toBe(0)
    expect(result.stats.unavailableDocs).toBe(1)

    const oneSidedEmpty = result.rows.find((r) => r.sourceDocumentId === 'doc-empty')!
    expect(oneSidedEmpty.alignment).toBe('only-in-target')
    expect(batchCompareRowStatus(oneSidedEmpty, { baseline: artBatch.strategy, target: catBatch.strategy })).toBe(
      'Extracted only in later round.',
    )
  })

  it('preserves removed fields under regenerated UUIDs (R1-2) and does not let admission schema override missing selection fallback (R1-3)', () => {
    const revA = makeSchema('rev-a', 1, [
      { id: 'a1', name: 'title', type: 'string', description: 'Title v1' },
      { id: 'a2', name: 'year', type: 'string', description: 'Year v1' },
    ])
    const revB = makeSchema('rev-b', 2, [
      { id: 'b1', name: 'title', type: 'string', description: 'Title v2' },
      { id: 'b2', name: 'year', type: 'string', description: 'Year v2' },
    ])
    const revC = makeSchema('rev-c', 3, [
      { id: 'b2', name: 'year', type: 'string', description: 'Year v3' },
    ])
    const batch1 = makeBatch('b-1', 'rev-a', 1, ['doc-1'], [0])
    const batch2 = makeBatch('b-2', 'rev-b', 2, ['doc-1'], [0])
    const result = diffBatchExtractions({
      baseline: batch1,
      target: batch2,
      baselinePages: new Map([
        [
          'b-1-doc-1',
          makePage('b-1-doc-1', 'rev-a', [
            makeValue('a1', 'title', 'Catalogo', 'saved', { schemaRevisionId: 'rev-a', selectionId: 'sel-a', node: revA.schemaNodes[0]! }),
            makeValue('a2', 'year', '1901', 'saved', { schemaRevisionId: 'rev-a', selectionId: 'sel-a', node: revA.schemaNodes[1]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-2-doc-1',
          makePage('b-2-doc-1', 'rev-c', [
            makeValue('b2', 'year', '1901', 'saved', { schemaRevisionId: 'rev-c', selectionId: 'sel-c', node: revC.schemaNodes[0]! }),
          ]),
        ],
      ]),
      baselineSchema: revA,
      targetSchema: revB,
      // rev-c is missing from revisionsById, but available via selection.schemaTree fallback!
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB]]),
      fallbackSchemaTreesBySelectionId: new Map([['sel-c', revC]]),
      documentName: (id) => id,
    })

    const doc = result.rows[0]!
    expect(doc.changedCount).toBe(1)
    const titleCell = doc.cells.get('b1')!
    expect(titleCell.status).toBe('removed')
    expect(titleCell.baselineSummary).toBe('Catalogo')
    const yearCell = doc.cells.get('b2')!
    expect(yearCell.fieldRelation).toBe('different-definition')
  })

  it('never merges distinct removed/added fields via admission alias (R2-1) and aggregates unilateral template relations (R2-11)', () => {
    // R2-1: Baseline has title(A); later batch admitted with regenerated title(B), then adopts year(B) before producing results
    const revA = makeSchema('rev-a', 1, [{ id: 'idA', name: 'title', type: 'string' }])
    const revB = makeSchema('rev-b', 2, [{ id: 'idB', name: 'title', type: 'string' }])
    const revC = makeSchema('rev-c', 3, [{ id: 'idB', name: 'year', type: 'string' }])
    const b1 = makeBatch('b-1', 'rev-a', 1, ['doc-1'], [0])
    const b2 = makeBatch('b-2', 'rev-b', 2, ['doc-1'], [0])

    const res = diffBatchExtractions({
      baseline: b1,
      target: b2,
      baselinePages: new Map([
        ['b-1-doc-1', makePage('b-1-doc-1', 'rev-a', [makeValue('idA', 'title', 'Dante', 'saved', { schemaRevisionId: 'rev-a', node: revA.schemaNodes[0]! })])],
      ]),
      targetPages: new Map([
        ['b-2-doc-1', makePage('b-2-doc-1', 'rev-c', [makeValue('idB', 'year', '1300', 'saved', { schemaRevisionId: 'rev-c', node: revC.schemaNodes[0]! })])],
      ]),
      baselineSchema: revA,
      targetSchema: revB,
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB], ['rev-c', revC]]),
      documentName: (id) => id,
    })

    const doc = res.rows[0]!
    expect(doc.cells.get('idA')).toMatchObject({ status: 'removed', baselineSummary: 'Dante', totalRecords: 1 })
    expect(doc.cells.get('idB')).toMatchObject({ status: 'added', targetSummary: '1300', totalRecords: 1 })

    // R2-11: Unilateral Catalog cell where missing side renamed year -> start preserves different-definition relation
    const cat1: SchemaRevision = { ...makeSchema('cat-1', 1, [{ id: 'f-yr', name: 'year', type: 'string' }]), recordScope: 'records' }
    const cat2: SchemaRevision = { ...makeSchema('cat-2', 2, [{ id: 'f-yr', name: 'start', type: 'string' }]), recordScope: 'records' }
    const cb1: BatchExtraction = { ...makeBatch('cb-1', 'cat-1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const cb2: BatchExtraction = { ...makeBatch('cb-2', 'cat-2', 2, ['doc-1'], [0]), strategy: 'CATALOG' }
    const catRes = diffBatchExtractions({
      baseline: cb1,
      target: cb2,
      baselinePages: new Map([
        ['cb-1-doc-1', makePage('cb-1-doc-1', 'cat-1', [makeValue('f-yr', 'year', '1900', 'saved', { recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-1' })])],
      ]),
      targetPages: new Map([['cb-2-doc-1', makePage('cb-2-doc-1', 'cat-2', [])]]),
      baselineSchema: cat1,
      targetSchema: cat2,
      revisionsById: new Map([['cat-1', cat1], ['cat-2', cat2]]),
      documentName: (id) => id,
    })
    expect(catRes.rows[0]!.cells.get('f-yr')?.templateRelation).toBe('different-definition')
    expect(catRes.rows[0]!.cells.get('f-yr')?.fieldRelation).toBe('different-definition')
    // R2-14: Unilateral adopted/context revision pair is recorded in comparison-level revisionPairDiffs
    expect(catRes.revisionPairDiffs?.some((p) => p.baselineRevisionId === 'cat-1' && p.targetRevisionId === 'cat-2')).toBe(true)
    // R3-7: Unilateral cell carries the actual resolved comparison pair while keeping targetRevisionIds strictly producing
    expect(catRes.rows[0]!.cells.get('f-yr')?.revisionPairs).toMatchObject([
      {
        baselineRevisionId: 'cat-1',
        targetRevisionId: 'cat-2',
        baselineFieldIds: ['f-yr'],
        targetFieldIds: [],
        hasBaselineProducer: true,
        hasTargetProducer: false,
      },
    ])
    expect(catRes.rows[0]!.cells.get('f-yr')?.baselineRevisionIds).toEqual(['cat-1'])
    expect(catRes.rows[0]!.cells.get('f-yr')?.targetRevisionIds).toEqual([])
  })

  it('resolves admission-alias conflicts globally across all documents regardless of member order (R3-3)', () => {
    const revA = makeSchema('rev-a', 1, [{ id: 'idA', name: 'title', type: 'string' }])
    const revB = makeSchema('rev-b', 2, [{ id: 'idB', name: 'title', type: 'string' }])
    const revEmpty = makeSchema('rev-empty', 3, [{ id: 'idOther', name: 'note', type: 'string' }])
    const revYear = makeSchema('rev-year', 4, [{ id: 'idB', name: 'year', type: 'string' }])

    const runWithOrder = (docOrder: string[]) => {
      const b1 = makeBatch('b-1', 'rev-a', 1, docOrder, docOrder.map(() => 0))
      const b2 = makeBatch('b-2', 'rev-b', 2, docOrder, docOrder.map(() => 0))
      return diffBatchExtractions({
        baseline: b1,
        target: b2,
        baselinePages: new Map([
          ['b-1-doc-1', makePage('b-1-doc-1', 'rev-a', [makeValue('idA', 'title', 'First', 'saved', { schemaRevisionId: 'rev-a', node: revA.schemaNodes[0]! })])],
          ['b-1-doc-2', makePage('b-1-doc-2', 'rev-a', [makeValue('idA', 'title', 'Second', 'saved', { schemaRevisionId: 'rev-a', node: revA.schemaNodes[0]! })])],
        ]),
        targetPages: new Map([
          ['b-2-doc-1', makePage('b-2-doc-1', 'rev-empty', [])],
          ['b-2-doc-2', makePage('b-2-doc-2', 'rev-year', [makeValue('idB', 'year', '1901', 'saved', { schemaRevisionId: 'rev-year', node: revYear.schemaNodes[0]! })])],
        ]),
        baselineSchema: revA,
        targetSchema: revB,
        revisionsById: new Map([['rev-a', revA], ['rev-b', revB], ['rev-empty', revEmpty], ['rev-year', revYear]]),
        documentName: (id) => id,
      })
    }

    const forward = runWithOrder(['doc-1', 'doc-2'])
    const reversed = runWithOrder(['doc-2', 'doc-1'])

    for (const res of [forward, reversed]) {
      const doc1 = res.rows.find((r) => r.sourceDocumentId === 'doc-1')!
      const doc2 = res.rows.find((r) => r.sourceDocumentId === 'doc-2')!
      // Neither document puts its removed title(idA) into the year(idB) column!
      expect(doc1.cells.get('idA')).toMatchObject({ status: 'removed', baselineSummary: 'First' })
      expect(doc1.cells.has('idB')).toBe(false)
      expect(doc2.cells.get('idA')).toMatchObject({ status: 'removed', baselineSummary: 'Second' })
      expect(doc2.cells.get('idB')).toMatchObject({ status: 'added', targetSummary: '1901' })
    }
    expect(forward.columns.map((c) => c.fieldId)).toEqual(reversed.columns.map((c) => c.fieldId))
  })

  it('excludes unprocessed placeholders from cell revisionPairs and hydrates fallback definitions across the DTO (R3-7, R3-8)', async () => {
    const PROJECT = '11111111-1111-4111-8111-111111111111'
    const SCHEMA_ID = '22222222-2222-4222-8222-222222222222'
    const REV_1 = '33333333-3333-4333-8333-333333333331'
    const REV_2 = '33333333-3333-4333-8333-333333333332'
    const REV_ADOPTED = '33333333-3333-4333-8333-333333333333'
    const REV_UNPROC = '33333333-3333-4333-8333-333333333334'
    const BATCH_1 = '44444444-4444-4444-8444-444444444441'
    const BATCH_2 = '44444444-4444-4444-8444-444444444442'
    const DOC_1 = '55555555-5555-4555-8555-555555555551'
    const EXT_1 = '66666666-6666-4666-8666-666666666661'
    const EXT_2 = '66666666-6666-4666-8666-666666666662'

    const rev1: SchemaRevision = {
      ...makeSchema(REV_1, 1, [
        { id: 'f-year', name: 'year', type: 'string', description: 'Original year' },
        { id: 'f-note', name: 'note', type: 'string' },
      ]),
      extractionSchemaId: SCHEMA_ID,
    }
    const rev2: SchemaRevision = {
      ...makeSchema(REV_2, 2, [
        { id: 'f-year', name: 'year', type: 'string', description: 'Original year' },
        { id: 'f-note', name: 'note', type: 'string' },
      ]),
      extractionSchemaId: SCHEMA_ID,
    }
    const revAdoptedTree = {
      recordDescription: 'Records',
      recordScope: 'document' as const,
      schemaNodes: [
        { id: 'f-year', name: 'publication_year', type: 'string' as const, description: 'Renamed via fallback' },
        { id: 'f-note', name: 'note', type: 'string' as const },
      ],
    }

    const baseBatch: BatchExtraction = {
      ...makeBatch(BATCH_1, REV_1, 1, [DOC_1], [0]),
      extractionSchemaId: SCHEMA_ID,
      members: [
        {
          ...makeBatch(BATCH_1, REV_1, 1, [DOC_1], [0]).members[0]!,
          extractionId: EXT_1,
          sourceDocumentId: DOC_1,
        },
      ],
    }
    const targetBatch: BatchExtraction = {
      ...makeBatch(BATCH_2, REV_2, 2, [DOC_1], [0]),
      extractionSchemaId: SCHEMA_ID,
      members: [
        {
          ...makeBatch(BATCH_2, REV_2, 2, [DOC_1], [0]).members[0]!,
          extractionId: EXT_2,
          sourceDocumentId: DOC_1,
        },
      ],
    }

    const pagesMap = new Map<string, DurablePage>([
      [
        EXT_1,
        makePage(EXT_1, REV_1, [
          makeValue('f-year', 'year', '1901', 'saved', { schemaRevisionId: REV_1, selectionId: 'sel-1', node: rev1.schemaNodes[0]! }),
          makeValue('f-note', 'note', 'ok', 'saved', { schemaRevisionId: REV_1, selectionId: 'sel-1', node: rev1.schemaNodes[1]! }),
        ]),
      ],
      [
        EXT_2,
        makePage(EXT_2, REV_ADOPTED, [
          makeValue('f-year', 'publication_year', '1901', 'saved', { schemaRevisionId: REV_ADOPTED, selectionId: 'sel-adopted', node: revAdoptedTree.schemaNodes[0]! }),
          // Unprocessed placeholder on f-note with unrelated revision must NOT leak into cell.revisionPairs
          {
            ...makeValue('f-note', 'note', null, 'absent', { schemaRevisionId: REV_UNPROC, selectionId: 'sel-unproc', node: rev1.schemaNodes[1]! }),
            processing: 'unprocessed',
          },
        ]),
      ],
    ])

    const dto = batchCompareProjections({
      baseline: baseBatch,
      target: targetBatch,
      pagesMap,
      baselineSchema: rev1,
      targetSchema: rev2,
      // REV_ADOPTED is missing from revisionsById and resolved strictly through selection.schemaTree fallback
      revisionsById: new Map([[REV_1, rev1], [REV_2, rev2]]),
      fallbackSchemaTreesBySelectionId: new Map([['sel-adopted', revAdoptedTree]]),
      docNames: new Map([[DOC_1, 'Doc 1']]),
    })

    expect(dto.model.fallbackDefinitions?.[REV_ADOPTED]).toBeDefined()
    const noteCellDto = dto.model.rows[0]!.cells['f-note']!
    expect(noteCellDto.revisionPairs).toMatchObject([
      {
        baselineRevisionId: REV_1,
        targetRevisionId: REV_ADOPTED,
        baselineFieldIds: ['f-note'],
        targetFieldIds: [],
        hasBaselineProducer: true,
        hasTargetProducer: false,
      },
    ])
    expect(noteCellDto.targetRevisionIds).toEqual([])

    const hydrated = await loadBatchComparison(
      {
        projectContextId: PROJECT,
        baseline: baseBatch,
        target: targetBatch,
        documentName: () => 'Doc 1',
      },
      new AbortController().signal,
      {
        batchApi: {
          compareBatchExtractions: async () => dto,
          capabilities: { batchCompareProjection: true },
        },
      },
    )

    // R3-8: Hydrated revisionPairDiffs preserves the fallback-resolved pair diff (year -> publication_year)
    const adoptedPair = hydrated.model.revisionPairDiffs?.find(
      (p) => p.baselineRevisionId === REV_1 && p.targetRevisionId === REV_ADOPTED,
    )
    expect(adoptedPair).toBeDefined()
    expect(adoptedPair!.diff.changesById.get('f-year')?.details).toContain('renamed')
    // R3-7: Unprocessed revision never appears in top-level revisionPairDiffs
    expect(hydrated.model.revisionPairDiffs?.some((p) => p.targetRevisionId === REV_UNPROC)).toBe(false)
  })

  it('keeps competing producing aliases member-order independent (R4-3), recovers empty Catalog snapshot selectionId (R4-8), and counts aggregated unavailable cells (R4-9)', () => {
    // R4-3: 3 earlier docs have title(A); later cuts have note(N), title(B)@revB, and title(C)@revC.
    const revA = makeSchema('r-a', 1, [{ id: 'idA', name: 'title', type: 'string' }])
    const revN = makeSchema('r-n', 2, [{ id: 'idN', name: 'note', type: 'string' }])
    const revB = makeSchema('r-b', 3, [{ id: 'idB', name: 'title', type: 'string' }])
    const revC = makeSchema('r-c', 4, [{ id: 'idC', name: 'title', type: 'string' }])
    const runOrder = (targetOrder: string[]) => {
      const b1 = makeBatch('b-1', 'r-a', 1, ['doc-1', 'doc-2', 'doc-3'], [0, 0, 0])
      const b2 = makeBatch('b-2', 'r-n', 2, targetOrder, [0, 0, 0])
      return diffBatchExtractions({
        baseline: b1,
        target: b2,
        baselinePages: new Map([
          ['b-1-doc-1', makePage('b-1-doc-1', 'r-a', [makeValue('idA', 'title', 'One', 'saved', { schemaRevisionId: 'r-a', node: revA.schemaNodes[0]! })])],
          ['b-1-doc-2', makePage('b-1-doc-2', 'r-a', [makeValue('idA', 'title', 'Two', 'saved', { schemaRevisionId: 'r-a', node: revA.schemaNodes[0]! })])],
          ['b-1-doc-3', makePage('b-1-doc-3', 'r-a', [makeValue('idA', 'title', 'Three', 'saved', { schemaRevisionId: 'r-a', node: revA.schemaNodes[0]! })])],
        ]),
        targetPages: new Map([
          ['b-2-doc-1', makePage('b-2-doc-1', 'r-n', [makeValue('idN', 'note', 'Note', 'saved', { schemaRevisionId: 'r-n', node: revN.schemaNodes[0]! })])],
          ['b-2-doc-2', makePage('b-2-doc-2', 'r-b', [makeValue('idB', 'title', 'Two', 'saved', { schemaRevisionId: 'r-b', node: revB.schemaNodes[0]! })])],
          ['b-2-doc-3', makePage('b-2-doc-3', 'r-c', [makeValue('idC', 'title', 'Three', 'saved', { schemaRevisionId: 'r-c', node: revC.schemaNodes[0]! })])],
        ]),
        baselineSchema: revA,
        targetSchema: revN,
        revisionsById: new Map([['r-a', revA], ['r-n', revN], ['r-b', revB], ['r-c', revC]]),
        documentName: (id) => id,
      })
    }

    const fwd = runOrder(['doc-1', 'doc-2', 'doc-3'])
    const rev = runOrder(['doc-3', 'doc-2', 'doc-1'])
    expect(fwd.columns.map((c) => c.fieldId)).toEqual(rev.columns.map((c) => c.fieldId))
    for (const res of [fwd, rev]) {
      const doc1 = res.rows.find((r) => r.sourceDocumentId === 'doc-1')!
      // doc-1's removed title(idA) stays in its own idA column instead of jumping between idB and idC!
      expect(doc1.cells.get('idA')).toMatchObject({ status: 'removed', baselineSummary: 'One' })
      expect(doc1.cells.has('idB')).toBe(false)
      expect(doc1.cells.has('idC')).toBe(false)
    }

    // R4-8: Empty Catalog page carries snapshot selectionId so collectBatchReferencedRevisions + diffBatchExtractions recover its definition
    const cat1: SchemaRevision = { ...makeSchema('cat-1', 1, [{ id: 'f-yr', name: 'year', type: 'string' }]), recordScope: 'records' }
    const cat2Tree = {
      recordDescription: 'Records',
      recordScope: 'records' as const,
      schemaNodes: [{ id: 'f-yr', name: 'start', type: 'string' as const }],
    }
    const cb1: BatchExtraction = { ...makeBatch('cb-1', 'cat-1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const cb2: BatchExtraction = { ...makeBatch('cb-2', 'cat-deleted', 2, ['doc-1'], [0]), strategy: 'CATALOG' }
    const emptyTargetPage: DurablePage = { ...makePage('cb-2-doc-1', 'cat-deleted', []), selectionId: 'sel-empty-cat2' }
    const pagesMap = new Map<string, DurablePage>([
      ['cb-1-doc-1', makePage('cb-1-doc-1', 'cat-1', [makeValue('f-yr', 'year', '1900', 'saved', { recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-1' })])],
      ['cb-2-doc-1', emptyTargetPage],
    ])
    const refs = collectBatchReferencedRevisions({ baseline: cb1, target: cb2, pagesMap })
    expect([...(refs.selectionIdsByRevisionId.get('cat-deleted') ?? [])]).toContain('sel-empty-cat2')
    const emptyFallbackRes = diffBatchExtractions({
      baseline: cb1,
      target: cb2,
      baselinePages: new Map([['cb-1-doc-1', pagesMap.get('cb-1-doc-1')!]]),
      targetPages: new Map([['cb-2-doc-1', emptyTargetPage]]),
      baselineSchema: cat1,
      targetSchema: null,
      revisionsById: new Map([['cat-1', cat1]]),
      fallbackSchemaTreesBySelectionId: new Map([['sel-empty-cat2', cat2Tree]]),
      documentName: (id) => id,
    })
    expect(emptyFallbackRes.unresolvedRevisionIds).toEqual([])
    expect(emptyFallbackRes.fallbackDefinitionsByRevisionId?.has('cat-deleted')).toBe(true)
    expect(emptyFallbackRes.rows[0]!.cells.get('f-yr')?.fieldRelation).toBe('different-definition')

    // R4-9: Three Catalog records sharing one field with unavailable metadata count as 1 unavailable cell (not 3)
    const missingCatRes = diffBatchExtractions({
      baseline: cb1,
      target: cb2,
      baselinePages: new Map([
        [
          'cb-1-doc-1',
          makePage('cb-1-doc-1', 'cat-1', [
            makeValue('f-yr', 'year', '1900', 'saved', { id: 'v1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-1' }),
            makeValue('f-yr', 'year', '1901', 'saved', { id: 'v2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'cat-1' }),
            makeValue('f-yr', 'year', '1902', 'saved', { id: 'v3', recordId: 'r3', path: ['records', 2, 'year'], schemaRevisionId: 'cat-1' }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'cb-2-doc-1',
          makePage('cb-2-doc-1', 'cat-missing', [
            makeValue('f-yr', 'year', '1900', 'saved', { id: 't1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-missing' }),
            makeValue('f-yr', 'year', '1901', 'saved', { id: 't2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'cat-missing' }),
            makeValue('f-yr', 'year', '1902', 'saved', { id: 't3', recordId: 'r3', path: ['records', 2, 'year'], schemaRevisionId: 'cat-missing' }),
          ]),
        ],
      ]),
      baselineSchema: cat1,
      targetSchema: null,
      revisionsById: new Map([['cat-1', cat1]]),
      documentName: (id) => id,
    })
    expect(missingCatRes.rows[0]!.unknownRelationCount).toBe(1)
    expect(missingCatRes.stats.unknownRelationCells).toBe(1)
  })

  it('keeps split-column headings member-order independent (R5-3), preserves unknown in mixed Catalog cells (R5-4), leaves legacy hydration provenance undefined (R5-5), and recovers head selectionTree in legacyComparison (R5-7)', async () => {
    // R5-3: 3 baseline docs produce A:title, A:author, A:title; target batch admitted with B:title; docs 1 & 2 adopt N:note.
    const rTitle = makeSchema('r-t', 1, [{ id: 'idA', name: 'title', type: 'string' }])
    const rAuthor = makeSchema('r-au', 2, [{ id: 'idA', name: 'author', type: 'string' }])
    const rTargetB = makeSchema('r-tb', 3, [{ id: 'idB', name: 'title', type: 'string' }])
    const rNote = makeSchema('r-nt', 4, [{ id: 'idN', name: 'note', type: 'string' }])
    const runSplitOrder = (docOrder: string[]) => {
      const b1 = makeBatch('b-1', 'r-t', 1, docOrder, [0, 0, 0])
      const b2 = makeBatch('b-2', 'r-tb', 3, docOrder, [0, 0, 0])
      return diffBatchExtractions({
        baseline: b1,
        target: b2,
        baselinePages: new Map([
          ['b-1-doc-1', makePage('b-1-doc-1', 'r-t', [makeValue('idA', 'title', 'T1', 'saved', { schemaRevisionId: 'r-t', node: rTitle.schemaNodes[0]! })])],
          ['b-1-doc-2', makePage('b-1-doc-2', 'r-au', [makeValue('idA', 'author', 'A2', 'saved', { schemaRevisionId: 'r-au', node: rAuthor.schemaNodes[0]! })])],
          ['b-1-doc-3', makePage('b-1-doc-3', 'r-t', [makeValue('idA', 'title', 'T3', 'saved', { schemaRevisionId: 'r-t', node: rTitle.schemaNodes[0]! })])],
        ]),
        targetPages: new Map([
          ['b-2-doc-1', makePage('b-2-doc-1', 'r-nt', [makeValue('idN', 'note', 'N1', 'saved', { schemaRevisionId: 'r-nt', node: rNote.schemaNodes[0]! })])],
          ['b-2-doc-2', makePage('b-2-doc-2', 'r-nt', [makeValue('idN', 'note', 'N2', 'saved', { schemaRevisionId: 'r-nt', node: rNote.schemaNodes[0]! })])],
          ['b-2-doc-3', makePage('b-2-doc-3', 'r-tb', [makeValue('idB', 'title', 'T3', 'saved', { schemaRevisionId: 'r-tb', node: rTargetB.schemaNodes[0]! })])],
        ]),
        baselineSchema: rTitle,
        targetSchema: rTargetB,
        revisionsById: new Map([['r-t', rTitle], ['r-au', rAuthor], ['r-tb', rTargetB], ['r-nt', rNote]]),
        documentName: (id) => id,
      })
    }
    const splitFwd = runSplitOrder(['doc-1', 'doc-2', 'doc-3'])
    const splitRev = runSplitOrder(['doc-3', 'doc-2', 'doc-1'])
    const fwdTitleCol = splitFwd.columns.find((c) => c.fieldId === 'idB')!
    const revTitleCol = splitRev.columns.find((c) => c.fieldId === 'idB')!
    expect(fwdTitleCol.name).toBe(revTitleCol.name)
    // Symmetric equivalence merges {idA, idB} into one column across all 3 docs while preserving each
    // document's own actual producing field name (doc-1 is title, doc-2 is author).
    expect(splitFwd.columns).toHaveLength(2)
    expect(splitFwd.rows.find((r) => r.sourceDocumentId === 'doc-1')!.cells.get('idB')?.baselineFieldNames).toEqual(['title'])
    expect(splitFwd.rows.find((r) => r.sourceDocumentId === 'doc-2')!.cells.get('idB')?.baselineFieldNames).toEqual(['author'])

    // Genuine split-column heading determinism: when idA cannot merge (only idN on target), its
    // heading stays identical regardless of member order.
    const runStandaloneOrder = (docOrder: string[]) => {
      const b1 = makeBatch('b-1s', 'r-t', 1, docOrder, [0, 0])
      const b2 = makeBatch('b-2s', 'r-nt', 4, docOrder, [0, 0])
      return diffBatchExtractions({
        baseline: b1,
        target: b2,
        baselinePages: new Map([
          ['b-1s-doc-1', makePage('b-1s-doc-1', 'r-t', [makeValue('idA', 'title', 'T1', 'saved', { schemaRevisionId: 'r-t', node: rTitle.schemaNodes[0]! })])],
          ['b-1s-doc-2', makePage('b-1s-doc-2', 'r-au', [makeValue('idA', 'author', 'A2', 'saved', { schemaRevisionId: 'r-au', node: rAuthor.schemaNodes[0]! })])],
        ]),
        targetPages: new Map([
          ['b-2s-doc-1', makePage('b-2s-doc-1', 'r-nt', [makeValue('idN', 'note', 'N1', 'saved', { schemaRevisionId: 'r-nt', node: rNote.schemaNodes[0]! })])],
          ['b-2s-doc-2', makePage('b-2s-doc-2', 'r-nt', [makeValue('idN', 'note', 'N2', 'saved', { schemaRevisionId: 'r-nt', node: rNote.schemaNodes[0]! })])],
        ]),
        baselineSchema: rTitle,
        targetSchema: rNote,
        revisionsById: new Map([['r-t', rTitle], ['r-au', rAuthor], ['r-nt', rNote]]),
        documentName: (id) => id,
      })
    }
    const soloFwd = runStandaloneOrder(['doc-1', 'doc-2'])
    const soloRev = runStandaloneOrder(['doc-2', 'doc-1'])
    expect(soloFwd.columns.find((c) => c.fieldId === 'idA')?.name).toBe(
      soloRev.columns.find((c) => c.fieldId === 'idA')?.name,
    )
    expect(soloFwd.rows.find((r) => r.sourceDocumentId === 'doc-1')!.cells.get('idA')?.baselineFieldNames).toEqual(['title'])
    expect(soloFwd.rows.find((r) => r.sourceDocumentId === 'doc-2')!.cells.get('idA')?.baselineFieldNames).toEqual(['author'])

    // R5-4: Mixing [unknown (fallback alignment with resolved revisions), same-definition] stays unknown & counts as 1 unavailable cell
    const rSame = makeSchema('r-same', 1, [{ id: 'f-title', name: 'title', type: 'string' }])
    const rUnrelated = makeSchema('r-unrel', 2, [{ id: 'f-unrelated', name: 'title', type: 'string' }])
    // Force fallback alignment on record 1 (f-title in r-same vs f-other in r-unrel where r-unrel doesn't contain f-other -> unknown with unresolvedMetadata: false!)
    const rAltTarget = makeSchema('r-alt', 3, [{ id: 'f-alt-name', name: 'title', type: 'string' }])
    const catB1: BatchExtraction = { ...makeBatch('cb-1', 'r-same', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const catB2: BatchExtraction = { ...makeBatch('cb-2', 'r-same', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const mixedUnknownRes = diffBatchExtractions({
      baseline: catB1,
      target: catB2,
      baselinePages: new Map([
        [
          'cb-1-doc-1',
          makePage('cb-1-doc-1', 'r-same', [
            makeValue('f-title', 'title', 'One', 'saved', { id: 'v1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r-same', node: rSame.schemaNodes[0]! }),
            makeValue('f-title', 'title', 'Two', 'saved', { id: 'v2', recordId: 'r2', path: ['records', 1, 'title'], schemaRevisionId: 'r-same', node: rSame.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'cb-2-doc-1',
          makePage('cb-2-doc-1', 'r-same', [
            // Record 1: same-definition (r-same -> r-same)
            makeValue('f-title', 'title', 'One', 'saved', { id: 't1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r-same', node: rSame.schemaNodes[0]! }),
            // Record 2: f-title paired via same-fieldId/different-schema where r-alt doesn't map f-title -> f-title -> unknown with unresolvedMetadata: false
            makeValue('f-title', 'title', 'Two', 'saved', { id: 't2', recordId: 'r2', path: ['records', 1, 'title'], schemaRevisionId: 'r-alt', node: rSame.schemaNodes[0]! }),
          ]),
        ],
      ]),
      baselineSchema: rSame,
      targetSchema: rSame,
      revisionsById: new Map([['r-same', rSame], ['r-unrel', rUnrelated], ['r-alt', rAltTarget]]),
      documentName: (id) => id,
    })
    const mixedCell = mixedUnknownRes.rows[0]!.cells.get('f-title')!
    expect(mixedCell.fieldRelation).toBe('unknown')
    expect(mixedCell.hasUnknownRelation).toBe(true)
    expect(mixedUnknownRes.rows[0]!.unknownRelationCount).toBe(1)
    expect(mixedUnknownRes.stats.unknownRelationCells).toBe(1)

    // R5-5: Legacy projection response omitting revisionPairs and cell provenance keeps revisionPairDiffs undefined
    const PROJECT = '11111111-1111-4111-8111-111111111111'
    const SCHEMA_ID = '22222222-2222-4222-8222-222222222222'
    const REV_1 = '33333333-3333-4333-8333-333333333331'
    const REV_2 = '33333333-3333-4333-8333-333333333332'
    const BATCH_1 = '44444444-4444-4444-8444-444444444441'
    const BATCH_2 = '44444444-4444-4444-8444-444444444442'
    const DOC_1 = '55555555-5555-4555-8555-555555555551'
    const EXT_1 = '66666666-6666-4666-8666-666666666661'
    const EXT_2 = '66666666-6666-4666-8666-666666666662'
    const rev1Dto: SchemaRevision = { ...makeSchema(REV_1, 1, [{ id: 'f-yr', name: 'year', type: 'string' }]), extractionSchemaId: SCHEMA_ID, recordScope: 'records' }
    const rev2Dto: SchemaRevision = { ...makeSchema(REV_2, 2, [{ id: 'f-yr', name: 'start', type: 'string' }]), extractionSchemaId: SCHEMA_ID, recordScope: 'records' }
    const legBase: BatchExtraction = {
      ...makeBatch(BATCH_1, REV_1, 1, [DOC_1], [0]),
      strategy: 'CATALOG',
      extractionSchemaId: SCHEMA_ID,
      members: [{ ...makeBatch(BATCH_1, REV_1, 1, [DOC_1], [0]).members[0]!, extractionId: EXT_1, sourceDocumentId: DOC_1 }],
    }
    const legTarget: BatchExtraction = {
      ...makeBatch(BATCH_2, REV_2, 2, [DOC_1], [0]),
      strategy: 'CATALOG',
      extractionSchemaId: SCHEMA_ID,
      members: [{ ...makeBatch(BATCH_2, REV_2, 2, [DOC_1], [0]).members[0]!, extractionId: EXT_2, sourceDocumentId: DOC_1 }],
    }
    const legacyProjection = {
      baselineBatchId: BATCH_1,
      targetBatchId: BATCH_2,
      basis: 'model' as const,
      baselineSchema: rev1Dto,
      targetSchema: rev2Dto,
      columns: [{ fieldId: 'f-yr', name: 'start', displayName: 'start', document: false, schemaChangeKind: 'modified' as const }],
      rows: [
        {
          sourceDocumentId: DOC_1,
          name: 'Doc 1',
          alignment: 'shared' as const,
          baselineExtractionId: EXT_1,
          targetExtractionId: EXT_2,
          baselineSnapshotVersion: 1,
          baselineFeedbackVersion: 0,
          targetSnapshotVersion: 1,
          targetFeedbackVersion: 0,
          cells: {
            'f-yr': {
              fieldId: 'f-yr',
              status: 'unchanged' as const,
              baselineSummary: '1900',
              targetSummary: '1900',
              changedRecords: 0,
              totalRecords: 1,
              compositeEntries: null,
            },
          },
          changedCount: 0,
          missingBaseline: 0,
          missingTarget: 0,
          recordsBaseline: 1,
          recordsTarget: 1,
        },
      ],
      stats: {
        sharedDocs: 1,
        unavailableDocs: 0,
        onlyBaselineDocs: 0,
        onlyTargetDocs: 0,
        changedDocs: 0,
        changedValues: 0,
        missingBaseline: 0,
        missingTarget: 0,
        recordsBaseline: 1,
        recordsTarget: 1,
      },
      generatedAt: '2026-12-10T00:00:00.000Z',
    }
    const hydratedLegacy = await loadBatchComparison(
      { projectContextId: PROJECT, baseline: legBase, target: legTarget, documentName: () => 'Doc 1' },
      new AbortController().signal,
      {
        batchApi: {
          compareBatchExtractions: async () => ({
            model: legacyProjection,
            reviewed: { ...legacyProjection, basis: 'reviewed' as const },
          }),
          capabilities: { batchCompareProjection: true },
        },
      },
    )
    expect(hydratedLegacy.model.revisionPairDiffs).toBeUndefined()

    // R5-7: legacyComparison recovers empty completed Catalog selection.schemaTree from durable head when getSchemaRevision fails
    const legacyFallback = await loadBatchComparison(
      { projectContextId: PROJECT, baseline: legBase, target: legTarget, documentName: () => 'Doc 1' },
      new AbortController().signal,
      {
        batchApi: {
          compareBatchExtractions: async () => {
            throw new Error('unsupported')
          },
          capabilities: { batchCompareProjection: false },
        },
        durableApi: {
          readHead: async (extId) =>
            ({
              status: 'COMPLETED',
              strategy: 'CATALOG',
              snapshotVersion: 1,
              feedbackVersion: 0,
              controlVersion: 1,
              selection:
                extId === EXT_2
                  ? {
                      id: 'sel-empty-head',
                      schemaRevisionId: REV_2,
                      schemaTree: {
                        recordDescription: rev2Dto.recordDescription,
                        recordScope: 'records',
                        schemaNodes: rev2Dto.schemaNodes,
                      },
                    }
                  : undefined,
            }) as never,
          readValues: async (extId) =>
            extId === EXT_1
              ? makePage(EXT_1, REV_1, [
                  makeValue('f-yr', 'year', '1900', 'saved', { recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: REV_1 }),
                ])
              : { ...makePage(EXT_2, REV_2, []), selectionId: 'sel-empty-head' },
          getSchemaRevision: async (_proj, _schema, revId) => {
            if (revId === REV_1) return rev1Dto
            throw new Error('Deleted revision')
          },
        },
      },
    )
    expect(legacyFallback.model.unresolvedRevisionIds).toEqual([])
    expect(legacyFallback.model.rows[0]!.cells.get('f-yr')?.fieldRelation).toBe('different-definition')
  })

  it('marks partially unreadable Catalog cells as unreadable when no record changed, while preserving confirmed changes (R8-4)', () => {
    const catSchema: SchemaRevision = {
      ...makeSchema('cat-r1', 1, [{ id: 'f-yr', name: 'year', type: 'string' }]),
      recordScope: 'records',
    }
    const b1: BatchExtraction = { ...makeBatch('cb-1', 'cat-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const b2: BatchExtraction = { ...makeBatch('cb-2', 'cat-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }

    // 1 unchanged saved record + 1 unprocessed record -> status must be 'unreadable', NOT 'unchanged'
    const partialUnreadable = diffBatchExtractions({
      baseline: b1,
      target: b2,
      baselinePages: new Map([
        [
          'cb-1-doc-1',
          makePage('cb-1-doc-1', 'cat-r1', [
            makeValue('f-yr', 'year', '1900', 'saved', { id: 'b1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-r1', node: catSchema.schemaNodes[0]! }),
            makeValue('f-yr', 'year', '1901', 'saved', { id: 'b2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'cat-r1', node: catSchema.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'cb-2-doc-1',
          makePage('cb-2-doc-1', 'cat-r1', [
            makeValue('f-yr', 'year', '1900', 'saved', { id: 't1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-r1', node: catSchema.schemaNodes[0]! }),
            { ...makeValue('f-yr', 'year', null, 'saved', { id: 't2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'cat-r1', node: catSchema.schemaNodes[0]! }), processing: 'unprocessed' as const },
          ]),
        ],
      ]),
      baselineSchema: catSchema,
      targetSchema: catSchema,
      revisionsById: new Map([['cat-r1', catSchema]]),
      documentName: (id) => id,
    })
    const unreadableCell = partialUnreadable.rows[0]!.cells.get('f-yr')!
    expect(unreadableCell.status).toBe('unreadable')
    expect(unreadableCell.changedRecords).toBe(0)
    expect(unreadableCell.totalRecords).toBe(2)

    // 1 changed saved record + 1 unprocessed record -> confirmed change stays 'changed'
    const partialChanged = diffBatchExtractions({
      baseline: b1,
      target: b2,
      baselinePages: new Map([
        [
          'cb-1-doc-1',
          makePage('cb-1-doc-1', 'cat-r1', [
            makeValue('f-yr', 'year', '1900', 'saved', { id: 'b1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-r1', node: catSchema.schemaNodes[0]! }),
            makeValue('f-yr', 'year', '1901', 'saved', { id: 'b2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'cat-r1', node: catSchema.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'cb-2-doc-1',
          makePage('cb-2-doc-1', 'cat-r1', [
            makeValue('f-yr', 'year', '1905', 'saved', { id: 't1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-r1', node: catSchema.schemaNodes[0]! }),
            { ...makeValue('f-yr', 'year', null, 'saved', { id: 't2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'cat-r1', node: catSchema.schemaNodes[0]! }), processing: 'unprocessed' as const },
          ]),
        ],
      ]),
      baselineSchema: catSchema,
      targetSchema: catSchema,
      revisionsById: new Map([['cat-r1', catSchema]]),
      documentName: (id) => id,
    })
    const changedCell = partialChanged.rows[0]!.cells.get('f-yr')!
    expect(changedCell.status).toBe('changed')
    expect(changedCell.changedRecords).toBe(1)
  })

  it('selects the newest compatible same-strategy baseline sharing a comparable document (R9-6)', () => {
    const olderArticle: BatchExtraction = {
      ...makeBatch('b-art-old', 'rev-a1', 1, ['doc-1'], [1]),
      strategy: 'ARTICLE',
      createdAt: '2026-12-01T10:00:00.000Z',
    }
    const emptyCatalog: BatchExtraction = {
      ...makeBatch('b-cat-empty', 'rev-c1', 1, ['doc-1'], [0]),
      strategy: 'CATALOG',
      createdAt: '2026-12-02T10:00:00.000Z',
    }
    const newerArticle: BatchExtraction = {
      ...makeBatch('b-art-new', 'rev-a2', 2, ['doc-1'], [1]),
      strategy: 'ARTICLE',
      createdAt: '2026-12-03T10:00:00.000Z',
    }
    const picked = defaultBatchComparePair([newerArticle, emptyCatalog, olderArticle], 'b-art-new')
    expect(picked.target?.batchExtractionId).toBe('b-art-new')
    expect(picked.baseline?.batchExtractionId).toBe('b-art-old')

    // Fallback still picks another eligible batch when no same-strategy batch exists.
    const fallbackPicked = defaultBatchComparePair([newerArticle, emptyCatalog], 'b-art-new')
    expect(fallbackPicked.target?.batchExtractionId).toBe('b-art-new')
    expect(fallbackPicked.baseline?.batchExtractionId).toBe('b-cat-empty')
  })

  it('resolves unmapped baseline removals without leaking unrelated target additions on aliased columns (R9-3)', () => {
    const r1 = { ...makeSchema('r93-1', 1, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r3 = {
      ...makeSchema('r93-3', 3, [{ id: 'B', name: 'publisher', type: 'string', valueSource: 'document' }]),
      recordScope: 'records' as const,
    }
    const pairDiff = diffBatchExtractions({
      baseline: { ...makeBatch('b1', 'r93-1', 1, ['doc-1'], [0]), strategy: 'CATALOG' },
      target: { ...makeBatch('b2', 'r93-3', 3, ['doc-1'], [0]), strategy: 'CATALOG' },
      baselinePages: new Map([
        ['b1-doc-1', makePage('b1-doc-1', 'r93-1', [makeValue('A', 'title', 'Alpha', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r93-1', node: r1.schemaNodes[0]! })])],
      ]),
      targetPages: new Map([
        ['b2-doc-1', makePage('b2-doc-1', 'r93-3', [makeValue('B', 'publisher', 'Press', 'saved', { recordId: 'doc', path: ['document', 'publisher'], schemaRevisionId: 'r93-3', node: r3.schemaNodes[0]! })])],
      ]),
      baselineSchema: r1,
      targetSchema: r3,
      revisionsById: new Map([['r93-1', r1], ['r93-3', r3]]),
      documentName: (id) => id,
    }).revisionPairDiffs![0]!.diff

    const resolved = resolveBatchColumnChangesForPair(
      { fieldId: 'B', baselineFieldId: 'A', document: false },
      { status: 'removed', baselineRevisionIds: ['r93-1'], targetRevisionIds: [] },
      pairDiff,
    )
    expect(resolved.directChange?.id).toBe('A')
    expect(resolved.directChange?.kind).toBe('removed')
  })

  it('handles target-only alias rejections (R10-2), source-filename scope (R10-3), unreadableRecords on changed cells (R10-4), and automatic compatible pair selection (R10-8)', () => {
    // R10-2: Earlier Catalog admitted with A:title adopts A:subtitle & finishes empty; later has T:title + U:subtitle (edited note).
    const rBaseAdopted = {
      ...makeSchema('r102-base', 2, [{ id: 'A', name: 'subtitle', type: 'string', description: 'Old note' }]),
      recordScope: 'records' as const,
    }
    const rTarget = {
      ...makeSchema('r102-targ', 3, [
        { id: 'T', name: 'title', type: 'string' },
        { id: 'U', name: 'subtitle', type: 'string', description: 'New note' },
      ]),
      recordScope: 'records' as const,
    }
    const r102PairDiff = diffBatchExtractions({
      baseline: { ...makeBatch('b102-1', 'r102-base', 2, ['doc-1'], [0]), strategy: 'CATALOG' },
      target: { ...makeBatch('b102-2', 'r102-targ', 3, ['doc-1'], [0]), strategy: 'CATALOG' },
      baselinePages: new Map([['b102-1-doc-1', makePage('b102-1-doc-1', 'r102-base', [])]]),
      targetPages: new Map([
        ['b102-2-doc-1', makePage('b102-2-doc-1', 'r102-targ', [makeValue('T', 'title', 'Hello', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r102-targ', node: rTarget.schemaNodes[0]! })])],
      ]),
      baselineSchema: rBaseAdopted,
      targetSchema: rTarget,
      revisionsById: new Map([['r102-base', rBaseAdopted], ['r102-targ', rTarget]]),
      documentName: (id) => id,
    }).revisionPairDiffs![0]!.diff
    const r102Resolved = resolveBatchColumnChangesForPair(
      { fieldId: 'T', baselineFieldId: 'A', document: false },
      { status: 'added', baselineRevisionIds: [], targetRevisionIds: ['r102-targ'] },
      r102PairDiff,
    )
    expect(r102Resolved.directChange?.id).toBe('T')
    expect(r102Resolved.directChange?.kind).toBe('added')

    // R10-3: Renaming a Catalog field with `valueSource: 'source-filename'` resolves cleanly for document-scoped column
    const fnRev1 = {
      ...makeSchema('fn-1', 1, [{ id: 'f-fn', name: 'file_name', type: 'string', valueSource: 'source-filename' }]),
      recordScope: 'records' as const,
    }
    const fnRev2 = {
      ...makeSchema('fn-2', 2, [{ id: 'f-fn', name: 'document_file', type: 'string', valueSource: 'source-filename' }]),
      recordScope: 'records' as const,
    }
    const fnRes = diffBatchExtractions({
      baseline: { ...makeBatch('fn-b1', 'fn-1', 1, ['doc-1'], [0]), strategy: 'CATALOG' },
      target: { ...makeBatch('fn-b2', 'fn-2', 2, ['doc-1'], [0]), strategy: 'CATALOG' },
      baselinePages: new Map([
        ['fn-b1-doc-1', makePage('fn-b1-doc-1', 'fn-1', [makeValue('f-fn', 'file_name', 'cat.pdf', 'saved', { recordId: 'doc', path: ['document', 'file_name'], schemaRevisionId: 'fn-1', node: fnRev1.schemaNodes[0]! })])],
      ]),
      targetPages: new Map([
        ['fn-b2-doc-1', makePage('fn-b2-doc-1', 'fn-2', [makeValue('f-fn', 'document_file', 'cat.pdf', 'saved', { recordId: 'doc', path: ['document', 'document_file'], schemaRevisionId: 'fn-2', node: fnRev2.schemaNodes[0]! })])],
      ]),
      baselineSchema: fnRev1,
      targetSchema: fnRev2,
      revisionsById: new Map([['fn-1', fnRev1], ['fn-2', fnRev2]]),
      documentName: (id) => id,
    })
    const fnCol = fnRes.columns.find((c) => c.fieldId === 'f-fn')!
    const fnCell = fnRes.rows[0]!.cells.get(fnCol.key!)!
    const fnResolved = resolveBatchColumnChangesForPair(fnCol, fnCell, fnRes.revisionPairDiffs![0]!.diff)
    expect(fnCol.document).toBe(true)
    expect(fnResolved.directChange?.kind).toBe('modified')
    expect(fnResolved.directChange?.after?.name).toBe('document_file')

    // R10-4: Changed Catalog cell preserves `unreadableRecords: 1` alongside `changedRecords: 1`
    const catSchema = { ...makeSchema('r104-cat', 1, [{ id: 'f-yr', name: 'year', type: 'string' }]), recordScope: 'records' as const }
    const r104Res = diffBatchExtractions({
      baseline: { ...makeBatch('r104-b1', 'r104-cat', 1, ['doc-1'], [0]), strategy: 'CATALOG' },
      target: { ...makeBatch('r104-b2', 'r104-cat', 1, ['doc-1'], [0]), strategy: 'CATALOG' },
      baselinePages: new Map([
        [
          'r104-b1-doc-1',
          makePage('r104-b1-doc-1', 'r104-cat', [
            makeValue('f-yr', 'year', '1900', 'saved', { id: 'b1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'r104-cat', node: catSchema.schemaNodes[0]! }),
            makeValue('f-yr', 'year', '1901', 'saved', { id: 'b2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'r104-cat', node: catSchema.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'r104-b2-doc-1',
          makePage('r104-b2-doc-1', 'r104-cat', [
            makeValue('f-yr', 'year', '1905', 'saved', { id: 't1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'r104-cat', node: catSchema.schemaNodes[0]! }),
            { ...makeValue('f-yr', 'year', null, 'saved', { id: 't2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'r104-cat', node: catSchema.schemaNodes[0]! }), processing: 'unprocessed' as const },
          ]),
        ],
      ]),
      baselineSchema: catSchema,
      targetSchema: catSchema,
      revisionsById: new Map([['r104-cat', catSchema]]),
      documentName: (id) => id,
    })
    const r104Cell = r104Res.rows[0]!.cells.get('f-yr')!
    expect(r104Cell.status).toBe('changed')
    expect(r104Cell.changedRecords).toBe(1)
    expect(r104Cell.unreadableRecords).toBe(1)
    expect(r104Cell.totalRecords).toBe(2)

    // R10-8: Automatic pair selection (no preferredTargetId) chooses the compatible Article pair even when
    // the newest batch is a completed empty Catalog
    const art1: BatchExtraction = { ...makeBatch('r108-a1', 'rev-a1', 1, ['doc-1'], [1]), strategy: 'ARTICLE', createdAt: '2026-12-01T10:00:00.000Z' }
    const art2: BatchExtraction = { ...makeBatch('r108-a2', 'rev-a2', 2, ['doc-1'], [1]), strategy: 'ARTICLE', createdAt: '2026-12-02T10:00:00.000Z' }
    const catNewest: BatchExtraction = { ...makeBatch('r108-cat', 'rev-c1', 1, ['doc-1'], [0]), strategy: 'CATALOG', createdAt: '2026-12-03T10:00:00.000Z' }
    const autoPair = defaultBatchComparePair([catNewest, art2, art1])
    const backwards = { ...art2, createdAt: '2026-11-30T10:00:00.000Z' }
    expect(defaultBatchComparePair([catNewest, backwards, art1])).toEqual({ baseline: art1, target: backwards })
    expect(autoPair.target?.batchExtractionId).toBe('r108-a2')
    expect(autoPair.baseline?.batchExtractionId).toBe('r108-a1')

    // R11-3: An ineligible preferred target (running batch with 0 saved snapshots) still falls back to automatic
    // compatible pair selection (choosing the two comparable Article batches over the solo Catalog batch).
    const runningIneligible: BatchExtraction = {
      ...makeBatch('r113-run', 'rev-a2', 2, ['doc-1'], [0]),
      strategy: 'ARTICLE',
      executionStatus: 'RUNNING',
      createdAt: '2026-12-04T10:00:00.000Z',
      members: [
        {
          ...makeBatch('r113-run', 'rev-a2', 2, ['doc-1'], [0]).members[0]!,
          executionStatus: 'RUNNING',
          reviewable: false,
          completed: false,
        },
      ],
    }
    const ineligiblePreferred = defaultBatchComparePair([runningIneligible, catNewest, art2, art1], 'r113-run')
    expect(ineligiblePreferred.target?.batchExtractionId).toBe('r108-a2')
    expect(ineligiblePreferred.baseline?.batchExtractionId).toBe('r108-a1')

    // R13-3: Doc 1 uses A:title, Doc 2 adopts C:title + book.title(A), both targets use B:title ->
    // Doc 2's title cell (C -> B) must resolve NO change (never A's nested book.title removal).
    const r133R1 = { ...makeSchema('r133-r1', 1, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r133R2 = {
      ...makeSchema('r133-r2', 2, [
        { id: 'C', name: 'title', type: 'string' },
        { id: 'f-book', name: 'book', type: 'object', children: [{ id: 'A', name: 'title', type: 'string' }] },
      ]),
      recordScope: 'records' as const,
    }
    const r133Target = { ...makeSchema('r133-t', 3, [{ id: 'B', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r133B1: BatchExtraction = { ...makeBatch('r133-b1', 'r133-r1', 1, ['doc-1', 'doc-2'], [0, 0]), strategy: 'CATALOG' }
    const r133B2: BatchExtraction = { ...makeBatch('r133-b2', 'r133-t', 3, ['doc-1', 'doc-2'], [0, 0]), strategy: 'CATALOG' }
    const r133Res = diffBatchExtractions({
      baseline: r133B1,
      target: r133B2,
      baselinePages: new Map([
        ['r133-b1-doc-1', makePage('r133-b1-doc-1', 'r133-r1', [makeValue('A', 'title', 'One', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r133-r1', node: r133R1.schemaNodes[0]! })])],
        [
          'r133-b1-doc-2',
          makePage('r133-b1-doc-2', 'r133-r2', [
            makeValue('C', 'title', 'Two', 'saved', { id: 'c1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r133-r2', node: r133R2.schemaNodes[0]! }),
            makeValue('f-book', 'book', { title: 'Sub' }, 'saved', { id: 'c2', recordId: 'r1', path: ['records', 0, 'book'], schemaRevisionId: 'r133-r2', node: r133R2.schemaNodes[1]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        ['r133-b2-doc-1', makePage('r133-b2-doc-1', 'r133-t', [makeValue('B', 'title', 'One', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r133-t', node: r133Target.schemaNodes[0]! })])],
        ['r133-b2-doc-2', makePage('r133-b2-doc-2', 'r133-t', [makeValue('B', 'title', 'Two', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r133-t', node: r133Target.schemaNodes[0]! })])],
      ]),
      baselineSchema: r133R1,
      targetSchema: r133Target,
      revisionsById: new Map([['r133-r1', r133R1], ['r133-r2', r133R2], ['r133-t', r133Target]]),
      documentName: (id) => id,
    })
    const titleCol = r133Res.columns.find((c) => c.fieldId === 'B')!
    const doc2TitleCell = r133Res.rows.find((r) => r.sourceDocumentId === 'doc-2')!.cells.get('B')!
    const r2ToTargetDiff = r133Res.revisionPairDiffs!.find((p) => p.baselineRevisionId === 'r133-r2' && p.targetRevisionId === 'r133-t')!.diff
    const resolvedDoc2 = resolveBatchColumnChangesForPair(titleCol, doc2TitleCell, r2ToTargetDiff)
    expect(doc2TitleCell.baselineFieldIds).toEqual(['C'])
    expect(doc2TitleCell.targetFieldIds).toEqual(['B'])
    expect(resolvedDoc2.directChange).toBeNull()
    expect(resolvedDoc2.subtreeChanges).toEqual([])

    // R14-3: Putting both A->B and C->B records inside ONE Catalog document keeps pair-specific field IDs
    // so resolving pair 2 (r133-r2 -> r133-t) sees only ['C']->['B'] and never inherits A's nested book.title removal.
    const r143B1: BatchExtraction = { ...makeBatch('r143-b1', 'r133-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r143B2: BatchExtraction = { ...makeBatch('r143-b2', 'r133-t', 3, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r143Res = diffBatchExtractions({
      baseline: r143B1,
      target: r143B2,
      baselinePages: new Map([
        [
          'r143-b1-doc-1',
          makePage('r143-b1-doc-1', 'r133-r2', [
            makeValue('A', 'title', 'One', 'saved', { id: 'm1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r133-r1', node: r133R1.schemaNodes[0]! }),
            makeValue('C', 'title', 'Two', 'saved', { id: 'm2', recordId: 'r2', path: ['records', 1, 'title'], schemaRevisionId: 'r133-r2', node: r133R2.schemaNodes[0]! }),
            makeValue('f-book', 'book', { title: 'Sub' }, 'saved', { id: 'm3', recordId: 'r2', path: ['records', 1, 'book'], schemaRevisionId: 'r133-r2', node: r133R2.schemaNodes[1]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'r143-b2-doc-1',
          makePage('r143-b2-doc-1', 'r133-t', [
            makeValue('B', 'title', 'One', 'saved', { id: 't1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r133-t', node: r133Target.schemaNodes[0]! }),
            makeValue('B', 'title', 'Two', 'saved', { id: 't2', recordId: 'r2', path: ['records', 1, 'title'], schemaRevisionId: 'r133-t', node: r133Target.schemaNodes[0]! }),
          ]),
        ],
      ]),
      baselineSchema: r133R1,
      targetSchema: r133Target,
      revisionsById: new Map([['r133-r1', r133R1], ['r133-r2', r133R2], ['r133-t', r133Target]]),
      documentName: (id) => id,
    })
    const r143Col = r143Res.columns.find((c) => c.fieldId === 'B')!
    const r143Cell = r143Res.rows[0]!.cells.get('B')!
    const pair2Ref = r143Cell.revisionPairs!.find((p) => p.baselineRevisionId === 'r133-r2')!
    const pair2Diff = r143Res.revisionPairDiffs!.find((p) => p.baselineRevisionId === 'r133-r2' && p.targetRevisionId === 'r133-t')!.diff
    expect(pair2Ref.baselineFieldIds).toEqual(['C'])
    expect(pair2Ref.targetFieldIds).toEqual(['B'])
    const resolvedPair2 = resolveBatchColumnChangesForPair(r143Col, r143Cell, pair2Diff, pair2Ref)
    expect(resolvedPair2.directChange).toBeNull()
    expect(resolvedPair2.subtreeChanges).toEqual([])

    // R14-4: Regenerated baseline aliases A and C both mapping into target column B must NOT leave a duplicate empty C column
    expect(r133Res.columns.filter((c) => c.name === 'title').map((c) => c.fieldId)).toEqual(['B'])

    // R15-5: Empty target Catalog under revision B with two earlier records retaining regenerated
    // historical aliases A and C (both confirmed to map to B) must aggregate into one single B column
    // with changedValues === 1 (not two duplicate populated title columns).
    const r155R1 = { ...makeSchema('r155-r1', 1, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r155R2 = { ...makeSchema('r155-r2', 2, [{ id: 'C', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r155Target = { ...makeSchema('r155-t', 3, [{ id: 'B', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r155B1: BatchExtraction = { ...makeBatch('r155-b1', 'r155-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r155B2: BatchExtraction = { ...makeBatch('r155-b2', 'r155-t', 3, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r155Res = diffBatchExtractions({
      baseline: r155B1,
      target: r155B2,
      baselinePages: new Map([
        [
          'r155-b1-doc-1',
          makePage('r155-b1-doc-1', 'r155-r2', [
            makeValue('A', 'title', 'First', 'saved', { id: 'e1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r155-r1', node: r155R1.schemaNodes[0]! }),
            makeValue('C', 'title', 'Second', 'saved', { id: 'e2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r155-r2', node: r155R2.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        ['r155-b2-doc-1', makePage('r155-b2-doc-1', 'r155-t', [])],
      ]),
      baselineSchema: r155R1,
      targetSchema: r155Target,
      revisionsById: new Map([['r155-r1', r155R1], ['r155-r2', r155R2], ['r155-t', r155Target]]),
      documentName: (id) => id,
    })
    expect(r155Res.columns.filter((c) => c.name === 'title').map((c) => c.fieldId)).toEqual(['B'])
    expect(r155Res.stats.changedValues).toBe(1)
    const r155Cell = r155Res.rows[0]!.cells.get('B')!
    expect(r155Cell.totalRecords).toBe(2)
    expect(r155Cell.changedRecords).toBe(2)
    expect(r155Cell.baselineFieldIds).toEqual(expect.arrayContaining(['A', 'C']))
    expect(r155Cell.revisionPairs?.map((p) => `${p.baselineRevisionId}->${p.targetRevisionId}`)).toEqual(
      expect.arrayContaining(['r155-r1->r155-t', 'r155-r2->r155-t']),
    )
    expect(r155Cell.revisionPairs?.every((p) => p.hasBaselineProducer === true && p.hasTargetProducer === false)).toBe(true)

    // R16-1: Symmetric batch swap with paired B->A record AND unilateral A/C records under target context C
    // must keep one single canonical C column (changedValues: 1) in BOTH directions.
    const r161Earlier = makePage('r155-b2-doc-1', 'r155-t', [
      makeValue('B', 'title', 'Old', 'saved', { id: 'b1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r155-t', node: r155Target.schemaNodes[0]! }),
    ])
    const r161Later = makePage('r155-b1-doc-1', 'r155-r2', [
      makeValue('A', 'title', 'New', 'saved', { id: 'l1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r155-r1', node: r155R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'Extra', 'saved', { id: 'l2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r155-r1', node: r155R1.schemaNodes[0]! }),
      makeValue('C', 'title', 'Latest', 'saved', { id: 'l3', recordId: 'rec-3', path: ['records', 2, 'title'], schemaRevisionId: 'r155-r2', node: r155R2.schemaNodes[0]! }),
    ])
    const r161Fwd = diffBatchExtractions({
      baseline: r155B2,
      target: r155B1,
      baselinePages: new Map([['r155-b2-doc-1', r161Earlier]]),
      targetPages: new Map([['r155-b1-doc-1', r161Later]]),
      baselineSchema: r155Target,
      targetSchema: r155R2,
      revisionsById: new Map([['r155-r1', r155R1], ['r155-r2', r155R2], ['r155-t', r155Target]]),
      documentName: (id) => id,
    })
    expect(r161Fwd.columns.filter((c) => c.name === 'title').map((c) => c.fieldId)).toEqual(['C'])
    expect(r161Fwd.stats.changedValues).toBe(1)
    expect(r161Fwd.rows[0]!.cells.get('C')!.totalRecords).toBe(3)
    expect(r161Fwd.rows[0]!.cells.get('C')!.targetFieldIds).toEqual(expect.arrayContaining(['A', 'C']))

    // R16-2: Paired (r1 -> r2) and unilateral earlier-only (r1 -> r2 context) records inside one Catalog cell
    // must keep separate producer-presence entries in cell.revisionPairs instead of collapsing to true/true.
    const r162R1 = { ...makeSchema('r162-r1', 1, [{ id: 'f-title', name: 'title', type: 'string' }]), recordScope: 'records' as const, recordDescription: 'Old' }
    const r162R2 = { ...makeSchema('r162-r2', 2, [{ id: 'f-title', name: 'title', type: 'string' }]), recordScope: 'records' as const, recordDescription: 'New' }
    const r162B1: BatchExtraction = { ...makeBatch('r162-b1', 'r162-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r162B2: BatchExtraction = { ...makeBatch('r162-b2', 'r162-r2', 2, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r162Res = diffBatchExtractions({
      baseline: r162B1,
      target: r162B2,
      baselinePages: new Map([
        [
          'r162-b1-doc-1',
          makePage('r162-b1-doc-1', 'r162-r1', [
            makeValue('f-title', 'title', 'Keep', 'saved', { id: 'k1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r162-r1', node: r162R1.schemaNodes[0]! }),
            makeValue('f-title', 'title', 'Dropped', 'saved', { id: 'k2', recordId: 'r2', path: ['records', 1, 'title'], schemaRevisionId: 'r162-r1', node: r162R1.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'r162-b2-doc-1',
          makePage('r162-b2-doc-1', 'r162-r2', [
            makeValue('f-title', 'title', 'Keep', 'saved', { id: 't1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r162-r2', node: r162R2.schemaNodes[0]! }),
          ]),
        ],
      ]),
      baselineSchema: r162R1,
      targetSchema: r162R2,
      revisionsById: new Map([['r162-r1', r162R1], ['r162-r2', r162R2]]),
      documentName: (id) => id,
    })
    const r162Pairs = r162Res.rows[0]!.cells.get('f-title')!.revisionPairs!
    expect(r162Pairs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ baselineRevisionId: 'r162-r1', targetRevisionId: 'r162-r2', hasBaselineProducer: true, hasTargetProducer: true }),
        expect.objectContaining({ baselineRevisionId: 'r162-r1', targetRevisionId: 'r162-r2', hasBaselineProducer: true, hasTargetProducer: false }),
      ]),
    )

    // R17-1: Historical aliases A and C of a removed field (`title`, with baseline context C) compared against
    // an empty Catalog whose template contains only `year` must collapse to one single removed `title` column (C)
    // with changedValues === 1 in BOTH directions.
    const r171Year = { ...makeSchema('r171-y', 4, [{ id: 'Y', name: 'year', type: 'string' }]), recordScope: 'records' as const }
    const r171PopBatch: BatchExtraction = { ...makeBatch('r171-pop', 'r155-r2', 2, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r171YearBatch: BatchExtraction = { ...makeBatch('r171-yr', 'r171-y', 4, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r171PopPage = makePage('r171-pop-doc-1', 'r155-r2', [
      makeValue('A', 'title', 'First', 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r155-r1', node: r155R1.schemaNodes[0]! }),
      makeValue('C', 'title', 'Second', 'saved', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r155-r2', node: r155R2.schemaNodes[0]! }),
    ])
    const r171EmptyYearPage = makePage('r171-yr-doc-1', 'r171-y', [])
    const r171Revs = new Map([['r155-r1', r155R1], ['r155-r2', r155R2], ['r171-y', r171Year]])

    const r171Fwd = diffBatchExtractions({
      baseline: r171PopBatch,
      target: r171YearBatch,
      baselinePages: new Map([['r171-pop-doc-1', r171PopPage]]),
      targetPages: new Map([['r171-yr-doc-1', r171EmptyYearPage]]),
      baselineSchema: r155R2,
      targetSchema: r171Year,
      revisionsById: r171Revs,
      documentName: (id) => id,
    })
    expect(r171Fwd.columns.filter((c) => c.name === 'title').map((c) => c.fieldId)).toEqual(['C'])
    expect(r171Fwd.stats.changedValues).toBe(1)

    const r171Rev = diffBatchExtractions({
      baseline: r171YearBatch,
      target: r171PopBatch,
      baselinePages: new Map([['r171-yr-doc-1', r171EmptyYearPage]]),
      targetPages: new Map([['r171-pop-doc-1', r171PopPage]]),
      baselineSchema: r171Year,
      targetSchema: r155R2,
      revisionsById: r171Revs,
      documentName: (id) => id,
    })
    expect(r171Rev.columns.filter((c) => c.name === 'title').map((c) => c.fieldId)).toEqual(['C'])
    expect(r171Rev.stats.changedValues).toBe(1)

    // R18-1: Populated Catalog retaining A:title@r1 and C:title@r2 under snapshot context r2 compared against
    // an empty Catalog using r1 must keep A@r1 in A (same-revision identity) and map C@r2 to A, yielding one
    // single column and changedValues === 1 in BOTH directions.
    const r181EmptyR1Batch: BatchExtraction = { ...makeBatch('r181-empty', 'r155-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r181EmptyR1Page = makePage('r181-empty-doc-1', 'r155-r1', [])
    const r181Revs = new Map([['r155-r1', r155R1], ['r155-r2', r155R2]])

    const r181Fwd = diffBatchExtractions({
      baseline: r171PopBatch,
      target: r181EmptyR1Batch,
      baselinePages: new Map([['r171-pop-doc-1', r171PopPage]]),
      targetPages: new Map([['r181-empty-doc-1', r181EmptyR1Page]]),
      baselineSchema: r155R2,
      targetSchema: r155R1,
      revisionsById: r181Revs,
      documentName: (id) => id,
    })
    expect(r181Fwd.columns.filter((c) => c.name === 'title').map((c) => c.fieldId)).toEqual(['A'])
    expect(r181Fwd.stats.changedValues).toBe(1)
    expect(r181Fwd.rows[0]!.cells.get('A')!.totalRecords).toBe(2)

    const r181Rev = diffBatchExtractions({
      baseline: r181EmptyR1Batch,
      target: r171PopBatch,
      baselinePages: new Map([['r181-empty-doc-1', r181EmptyR1Page]]),
      targetPages: new Map([['r171-pop-doc-1', r171PopPage]]),
      baselineSchema: r155R1,
      targetSchema: r155R2,
      revisionsById: r181Revs,
      documentName: (id) => id,
    })
    expect(r181Rev.columns.filter((c) => c.name === 'title').map((c) => c.fieldId)).toEqual(['C'])
    expect(r181Rev.stats.changedValues).toBe(1)
    expect(r181Rev.rows[0]!.cells.get('C')!.totalRecords).toBe(2)

    // R19-2: Rename followed by regenerated field ID (`A:headline@r1 -> A:title@r2 -> C:title@r3`)
    // comparing a resumed Catalog retaining A@r2 + C@r3 under snapshot context r3 against an empty r1 Catalog
    // must aggregate into one single column (C) with changedValues === 1 in BOTH directions.
    const r192R1 = { ...makeSchema('r192-r1', 1, [{ id: 'A', name: 'headline', type: 'string' }]), recordScope: 'records' as const }
    const r192R2 = { ...makeSchema('r192-r2', 2, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r192R3 = { ...makeSchema('r192-r3', 3, [{ id: 'C', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r192MixedBatch: BatchExtraction = { ...makeBatch('r192-mix', 'r192-r3', 3, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r192EmptyBatch: BatchExtraction = { ...makeBatch('r192-emp', 'r192-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r192MixedPage = makePage('r192-mix-doc-1', 'r192-r3', [
      makeValue('A', 'title', 'First', 'saved', { id: 'm1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r192-r2', node: r192R2.schemaNodes[0]! }),
      makeValue('C', 'title', 'Second', 'saved', { id: 'm2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r192-r3', node: r192R3.schemaNodes[0]! }),
    ])
    const r192EmptyPage = makePage('r192-emp-doc-1', 'r192-r1', [])
    const r192Revs = new Map([['r192-r1', r192R1], ['r192-r2', r192R2], ['r192-r3', r192R3]])

    const r192Fwd = diffBatchExtractions({
      baseline: r192MixedBatch,
      target: r192EmptyBatch,
      baselinePages: new Map([['r192-mix-doc-1', r192MixedPage]]),
      targetPages: new Map([['r192-emp-doc-1', r192EmptyPage]]),
      baselineSchema: r192R3,
      targetSchema: r192R1,
      revisionsById: r192Revs,
      documentName: (id) => id,
    })
    expect(r192Fwd.columns.map((c) => c.fieldId)).toEqual(['A'])
    expect(r192Fwd.stats.changedValues).toBe(1)
    expect(r192Fwd.rows[0]!.cells.get('A')!.totalRecords).toBe(2)

    const r192Rev = diffBatchExtractions({
      baseline: r192EmptyBatch,
      target: r192MixedBatch,
      baselinePages: new Map([['r192-emp-doc-1', r192EmptyPage]]),
      targetPages: new Map([['r192-mix-doc-1', r192MixedPage]]),
      baselineSchema: r192R1,
      targetSchema: r192R3,
      revisionsById: r192Revs,
      documentName: (id) => id,
    })
    expect(r192Rev.columns.map((c) => c.fieldId)).toEqual(['C'])
    expect(r192Rev.stats.changedValues).toBe(1)
    expect(r192Rev.rows[0]!.cells.get('C')!.totalRecords).toBe(2)

    // R20-2: Same R19-2 chain with the r1 Catalog populated (one matching A:headline record) must stay
    // symmetric across BOTH directions: one single column (`A` in Mixed->r1, `C` in r1->Mixed) and changedValues === 1.
    const r202PopR1Page = makePage('r192-emp-doc-1', 'r192-r1', [
      makeValue('A', 'headline', 'Updated', 'saved', { id: 'h1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
    ])
    const r202Fwd = diffBatchExtractions({
      baseline: r192MixedBatch,
      target: r192EmptyBatch,
      baselinePages: new Map([['r192-mix-doc-1', r192MixedPage]]),
      targetPages: new Map([['r192-emp-doc-1', r202PopR1Page]]),
      baselineSchema: r192R3,
      targetSchema: r192R1,
      revisionsById: r192Revs,
      documentName: (id) => id,
    })
    expect(r202Fwd.columns.map((c) => c.fieldId)).toEqual(['A'])
    expect(r202Fwd.stats.changedValues).toBe(1)
    expect(r202Fwd.rows[0]!.cells.get('A')!.totalRecords).toBe(2)

    const r202Rev = diffBatchExtractions({
      baseline: r192EmptyBatch,
      target: r192MixedBatch,
      baselinePages: new Map([['r192-emp-doc-1', r202PopR1Page]]),
      targetPages: new Map([['r192-mix-doc-1', r192MixedPage]]),
      baselineSchema: r192R1,
      targetSchema: r192R3,
      revisionsById: r192Revs,
      documentName: (id) => id,
    })
    expect(r202Rev.columns.map((c) => c.fieldId)).toEqual(['C'])
    expect(r202Rev.stats.changedValues).toBe(1)
    expect(r202Rev.rows[0]!.cells.get('C')!.totalRecords).toBe(2)

    // R21-1: Extending R20-2 with a second matching record on r1 where BOTH records have identical readings
    // ('First' and 'Second') must report 1 column and changedValues === 0 in BOTH directions.
    const r211PopR1Page = makePage('r192-emp-doc-1', 'r192-r1', [
      makeValue('A', 'headline', 'First', 'saved', { id: 'h1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Second', 'saved', { id: 'h2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
    ])
    const r211Fwd = diffBatchExtractions({
      baseline: r192MixedBatch,
      target: r192EmptyBatch,
      baselinePages: new Map([['r192-mix-doc-1', r192MixedPage]]),
      targetPages: new Map([['r192-emp-doc-1', r211PopR1Page]]),
      baselineSchema: r192R3,
      targetSchema: r192R1,
      revisionsById: r192Revs,
      documentName: (id) => id,
    })
    expect(r211Fwd.columns.map((c) => c.fieldId)).toEqual(['A'])
    expect(r211Fwd.stats.changedValues).toBe(0)

    const r211Rev = diffBatchExtractions({
      baseline: r192EmptyBatch,
      target: r192MixedBatch,
      baselinePages: new Map([['r192-emp-doc-1', r211PopR1Page]]),
      targetPages: new Map([['r192-mix-doc-1', r192MixedPage]]),
      baselineSchema: r192R1,
      targetSchema: r192R3,
      revisionsById: r192Revs,
      documentName: (id) => id,
    })
    expect(r211Rev.columns.map((c) => c.fieldId)).toEqual(['C'])
    expect(r211Rev.stats.changedValues).toBe(0)

    // R21-2: Unprocessed field on both sides (`no-producers`) with resolved schemas must still count in
    // row.unknownRelationCount and stats.unknownRelationCells consistently with `'Unavailable'` export label.
    const r212B1: BatchExtraction = makeBatch('r212-b1', 'r192-r1', 1, ['doc-1'], [0])
    const r212B2: BatchExtraction = makeBatch('r212-b2', 'r192-r1', 1, ['doc-1'], [0])
    const r212Res = diffBatchExtractions({
      baseline: r212B1,
      target: r212B2,
      baselinePages: new Map([
        ['r212-b1-doc-1', makePage('r212-b1-doc-1', 'r192-r1', [makeValue('A', 'headline', null, 'saved', { processing: 'unprocessed', schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! })])],
      ]),
      targetPages: new Map([
        ['r212-b2-doc-1', makePage('r212-b2-doc-1', 'r192-r1', [makeValue('A', 'headline', null, 'saved', { processing: 'unprocessed', schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! })])],
      ]),
      baselineSchema: r192R1,
      targetSchema: r192R1,
      revisionsById: new Map([['r192-r1', r192R1]]),
      documentName: (id) => id,
    })
    expect(r212Res.rows[0]!.unknownRelationCount).toBe(1)
    expect(r212Res.stats.unknownRelationCells).toBe(1)

    // R22-2: Multi-hop 4-revision chain (A:headline@r1 -> A:title@r2 -> C:title@r3 -> C:caption@r4)
    // stays 1 column and changedValues === 0 in BOTH directions.
    const r222R4 = { ...makeSchema('r222-r4', 4, [{ id: 'C', name: 'caption', type: 'string' }]), recordScope: 'records' as const }
    const r222B1: BatchExtraction = { ...makeBatch('r222-b1', 'r192-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r222B4: BatchExtraction = { ...makeBatch('r222-b4', 'r222-r4', 4, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r222P1 = makePage('r222-b1-doc-1', 'r192-r1', [
      makeValue('A', 'headline', 'Alpha', 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Beta', 'saved', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Gamma', 'saved', { id: 'p3', recordId: 'rec-3', path: ['records', 2, 'headline'], schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
    ])
    const r222P4 = makePage('r222-b4-doc-1', 'r222-r4', [
      makeValue('A', 'title', 'Alpha', 'saved', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r192-r2', node: r192R2.schemaNodes[0]! }),
      makeValue('C', 'title', 'Beta', 'saved', { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r192-r3', node: r192R3.schemaNodes[0]! }),
      makeValue('C', 'caption', 'Gamma', 'saved', { id: 'q3', recordId: 'rec-3', path: ['records', 2, 'caption'], schemaRevisionId: 'r222-r4', node: r222R4.schemaNodes[0]! }),
    ])
    const r222Revs = new Map([...r192Revs, ['r222-r4', r222R4]])
    const r222Fwd = diffBatchExtractions({
      baseline: r222B1,
      target: r222B4,
      baselinePages: new Map([['r222-b1-doc-1', r222P1]]),
      targetPages: new Map([['r222-b4-doc-1', r222P4]]),
      baselineSchema: r192R1,
      targetSchema: r222R4,
      revisionsById: r222Revs,
      documentName: (id) => id,
    })
    expect(r222Fwd.columns.map((c) => c.fieldId)).toEqual(['C'])
    expect(r222Fwd.stats.changedValues).toBe(0)
    const r222Rev = diffBatchExtractions({
      baseline: r222B4,
      target: r222B1,
      baselinePages: new Map([['r222-b4-doc-1', r222P4]]),
      targetPages: new Map([['r222-b1-doc-1', r222P1]]),
      baselineSchema: r222R4,
      targetSchema: r192R1,
      revisionsById: r222Revs,
      documentName: (id) => id,
    })
    expect(r222Rev.columns.map((c) => c.fieldId)).toEqual(['A'])
    expect(r222Rev.stats.changedValues).toBe(0)

    // R22-4: Mixed processed + unprocessed records in one Catalog cell under the same resolved revision
    // must aggregate templateRelation as `'unknown'` (not `'same-definition'`) with hasUnknownRelation: true.
    const r224B1: BatchExtraction = { ...makeBatch('r224-b1', 'r192-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r224B2: BatchExtraction = { ...makeBatch('r224-b2', 'r192-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r224Res = diffBatchExtractions({
      baseline: r224B1,
      target: r224B2,
      baselinePages: new Map([
        [
          'r224-b1-doc-1',
          makePage('r224-b1-doc-1', 'r192-r1', [
            makeValue('A', 'headline', 'Same', 'saved', { id: 'p1', recordId: 'r1', path: ['records', 0, 'headline'], schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
            makeValue('A', 'headline', null, 'saved', { id: 'p2', recordId: 'r2', path: ['records', 1, 'headline'], processing: 'unprocessed', schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'r224-b2-doc-1',
          makePage('r224-b2-doc-1', 'r192-r1', [
            makeValue('A', 'headline', 'Same', 'saved', { id: 'q1', recordId: 'r1', path: ['records', 0, 'headline'], schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
            makeValue('A', 'headline', null, 'saved', { id: 'q2', recordId: 'r2', path: ['records', 1, 'headline'], processing: 'unprocessed', schemaRevisionId: 'r192-r1', node: r192R1.schemaNodes[0]! }),
          ]),
        ],
      ]),
      baselineSchema: r192R1,
      targetSchema: r192R1,
      revisionsById: new Map([['r192-r1', r192R1]]),
      documentName: (id) => id,
    })
    const r224Cell = r224Res.rows[0]!.cells.get('A')!
    expect(r224Cell.templateRelation).toBe('unknown')
    expect(r224Cell.hasUnknownRelation).toBe(true)
    expect(r224Res.rows[0]!.unknownRelationCount).toBe(1)

    // R22-5: Converting an Article scalar with `valueSource: 'document'` into an object while keeping the same
    // field ID must produce ONE single column (not duplicate document + record columns) in BOTH directions.
    const r225R1 = makeSchema('r225-r1', 1, [{ id: 'f-meta', name: 'meta', type: 'string', valueSource: 'document' }])
    const r225R2 = makeSchema('r225-r2', 2, [{ id: 'f-meta', name: 'meta', type: 'object', children: [{ id: 'f-sub', name: 'sub', type: 'string' }] }])
    const r225B1 = makeBatch('r225-b1', 'r225-r1', 1, ['doc-1'], [0])
    const r225B2 = makeBatch('r225-b2', 'r225-r2', 2, ['doc-1'], [0])
    const r225P1 = makePage('r225-b1-doc-1', 'r225-r1', [
      makeValue('f-meta', 'meta', 'Plain', 'saved', { schemaRevisionId: 'r225-r1', node: r225R1.schemaNodes[0]! }),
    ])
    const r225P2 = makePage('r225-b2-doc-1', 'r225-r2', [
      makeValue('f-meta', 'meta', { sub: 'Nested' }, 'saved', { schemaRevisionId: 'r225-r2', node: r225R2.schemaNodes[0]! }),
    ])
    const r225Revs = new Map([['r225-r1', r225R1], ['r225-r2', r225R2]])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r225B1, r225B2, r225P1, r225P2, r225R1, r225R2],
      [r225B2, r225B1, r225P2, r225P1, r225R2, r225R1],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r225Revs,
        documentName: (id) => id,
      })
      expect(res.columns.map((c) => c.fieldId)).toEqual(['f-meta'])
      expect(res.rows[0]!.cells.size).toBe(1)
    }

    // R23-3: Renaming or adding an Article scalar with `valueSource: 'document'` or `'source-filename'`
    // must still resolve its template change when scope checking is disabled for Article batches,
    // while preserving side-presence checks (target-only cell must not match a removed change).
    for (const valueSource of ['document', 'source-filename'] as const) {
      const r233R1 = makeSchema(`r233-${valueSource}-r1`, 1, [
        { id: 'f-src', name: 'source_label', type: 'string', valueSource },
      ])
      const r233R2 = makeSchema(`r233-${valueSource}-r2`, 2, [
        { id: 'f-src', name: 'source_title', type: 'string', valueSource },
        { id: 'f-new', name: 'added_source', type: 'string', valueSource },
      ])
      const r233Res = diffBatchExtractions({
        baseline: makeBatch(`r233-${valueSource}-b1`, r233R1.schemaRevisionId, 1, ['doc-1'], [0]),
        target: makeBatch(`r233-${valueSource}-b2`, r233R2.schemaRevisionId, 2, ['doc-1'], [0]),
        baselinePages: new Map([
          [
            `r233-${valueSource}-b1-doc-1`,
            makePage(`r233-${valueSource}-b1-doc-1`, r233R1.schemaRevisionId, [
              makeValue('f-src', 'source_label', 'Val', 'saved', { schemaRevisionId: r233R1.schemaRevisionId, node: r233R1.schemaNodes[0]! }),
            ]),
          ],
        ]),
        targetPages: new Map([
          [
            `r233-${valueSource}-b2-doc-1`,
            makePage(`r233-${valueSource}-b2-doc-1`, r233R2.schemaRevisionId, [
              makeValue('f-src', 'source_title', 'Val', 'saved', { schemaRevisionId: r233R2.schemaRevisionId, node: r233R2.schemaNodes[0]! }),
              makeValue('f-new', 'added_source', 'Extra', 'saved', { schemaRevisionId: r233R2.schemaRevisionId, node: r233R2.schemaNodes[1]! }),
            ]),
          ],
        ]),
        baselineSchema: r233R1,
        targetSchema: r233R2,
        revisionsById: new Map([[r233R1.schemaRevisionId, r233R1], [r233R2.schemaRevisionId, r233R2]]),
        documentName: (id) => id,
      })
      const pairDiff = r233Res.revisionPairDiffs![0]!.diff
      const renamedCol = r233Res.columns.find((c) => c.fieldId === 'f-src')!
      const renamedCell = r233Res.rows[0]!.cells.get(renamedCol.key!)!
      expect(renamedCol.document).toBe(false)
      const renamedResolved = resolveBatchColumnChangesForPair(renamedCol, renamedCell, pairDiff, renamedCell.revisionPairs?.[0], { checkScope: false })
      expect(renamedResolved.directChange?.kind).toBe('modified')
      expect(renamedResolved.directChange?.before?.name).toBe('source_label')
      expect(renamedResolved.directChange?.after?.name).toBe('source_title')

      const addedCol = r233Res.columns.find((c) => c.fieldId === 'f-new')!
      const addedCell = r233Res.rows[0]!.cells.get(addedCol.key!)!
      const addedResolved = resolveBatchColumnChangesForPair(addedCol, addedCell, pairDiff, addedCell.revisionPairs?.[0], { checkScope: false })
      expect(addedResolved.directChange?.kind).toBe('added')
      expect(addedResolved.directChange?.after?.name).toBe('added_source')
    }

    // R24-2: Alias collision detection must operate per record group so swapping Mixed (r1 retained + r2 without title)
    // vs r3 (C:title) produces identical 1 changed cell and no duplicate title column in BOTH directions.
    const r242R1 = {
      ...makeSchema('r242-r1', 1, [
        { id: 'A', name: 'title', type: 'string' },
        { id: 'B', name: 'author', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r242R2 = {
      ...makeSchema('r242-r2', 2, [{ id: 'B', name: 'author', type: 'string' }]),
      recordScope: 'records' as const,
    }
    const r242R3 = {
      ...makeSchema('r242-r3', 3, [
        { id: 'C', name: 'title', type: 'string' },
        { id: 'B', name: 'author', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r242BMixed: BatchExtraction = { ...makeBatch('r242-bmix', 'r242-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r242BR3: BatchExtraction = { ...makeBatch('r242-br3', 'r242-r3', 3, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r242PMixed = makePage('r242-bmix-doc-1', 'r242-r2', [
      makeValue('A', 'title', 'Breeze', 'saved', { id: 'm1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r242-r1', node: r242R1.schemaNodes[0]! }),
      makeValue('B', 'author', 'Ada', 'saved', { id: 'm2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r242-r1', node: r242R1.schemaNodes[1]! }),
      makeValue('B', 'author', 'Lin', 'saved', { id: 'm3', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r242-r2', node: r242R2.schemaNodes[0]! }),
    ])
    const r242PR3 = makePage('r242-br3-doc-1', 'r242-r3', [
      makeValue('C', 'title', 'Wind', 'saved', { id: 'n1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r242-r3', node: r242R3.schemaNodes[0]! }),
      makeValue('B', 'author', 'Ada', 'saved', { id: 'n2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r242-r3', node: r242R3.schemaNodes[1]! }),
      makeValue('C', 'title', 'Seasons', 'saved', { id: 'n3', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r242-r3', node: r242R3.schemaNodes[0]! }),
      makeValue('B', 'author', 'Lin', 'saved', { id: 'n4', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r242-r3', node: r242R3.schemaNodes[1]! }),
    ])
    const r242Revs = new Map([['r242-r1', r242R1], ['r242-r2', r242R2], ['r242-r3', r242R3]])
    const r242Fwd = diffBatchExtractions({
      baseline: r242BMixed,
      target: r242BR3,
      baselinePages: new Map([['r242-bmix-doc-1', r242PMixed]]),
      targetPages: new Map([['r242-br3-doc-1', r242PR3]]),
      baselineSchema: r242R1,
      targetSchema: r242R3,
      revisionsById: r242Revs,
      documentName: (id) => id,
    })
    const r242Rev = diffBatchExtractions({
      baseline: r242BR3,
      target: r242BMixed,
      baselinePages: new Map([['r242-br3-doc-1', r242PR3]]),
      targetPages: new Map([['r242-bmix-doc-1', r242PMixed]]),
      baselineSchema: r242R3,
      targetSchema: r242R1,
      revisionsById: r242Revs,
      documentName: (id) => id,
    })
    expect(r242Fwd.columns.filter((c) => c.name === 'title')).toHaveLength(1)
    expect(r242Rev.columns.filter((c) => c.name === 'title')).toHaveLength(1)
    expect(r242Fwd.stats.changedValues).toBe(1)
    expect(r242Rev.stats.changedValues).toBe(1)

    // R24-4: Paired producers aligned transitively (A:headline@r1 -> A:title@r2 -> C:title@r3) without a
    // direct r1->r3 endpoint mapping must NOT resolve unilateral `added` or `removed` cell changes in either direction.
    const r244R1 = { ...makeSchema('r244-r1', 1, [{ id: 'A', name: 'headline', type: 'string' }]), recordScope: 'records' as const }
    const r244R2 = { ...makeSchema('r244-r2', 2, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r244R3 = { ...makeSchema('r244-r3', 3, [{ id: 'C', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r244B1: BatchExtraction = { ...makeBatch('r244-b1', 'r244-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r244B3: BatchExtraction = { ...makeBatch('r244-b3', 'r244-r3', 3, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r244P1 = makePage('r244-b1-doc-1', 'r244-r1', [
      makeValue('A', 'headline', 'Same', 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Bridge', 'saved', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
    ])
    const r244P3 = makePage('r244-b3-doc-1', 'r244-r3', [
      makeValue('C', 'title', 'Same', 'saved', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r244-r3', node: r244R3.schemaNodes[0]! }),
      makeValue('A', 'title', 'Bridge', 'saved', { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r244-r2', node: r244R2.schemaNodes[0]! }),
    ])
    const r244Revs = new Map([['r244-r1', r244R1], ['r244-r2', r244R2], ['r244-r3', r244R3]])
    for (const [bB, tB, bP, tP, bS, tS, pairKey] of [
      [r244B1, r244B3, r244P1, r244P3, r244R1, r244R3, 'r244-r1::r244-r3'],
      [r244B3, r244B1, r244P3, r244P1, r244R3, r244R1, 'r244-r3::r244-r1'],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r244Revs,
        documentName: (id) => id,
      })
      const col = res.columns.find((c) => res.rows[0]!.cells.has(c.key!))!
      const cell = res.rows[0]!.cells.get(col.key!)!
      const pairDiff = res.revisionPairDiffs!.find((p) => `${p.baselineRevisionId}::${p.targetRevisionId}` === pairKey)!.diff
      const pairRef = cell.revisionPairs!.find((p) => `${p.baselineRevisionId}::${p.targetRevisionId}` === pairKey)!
      const resolved = resolveBatchColumnChangesForPair(col, cell, pairDiff, pairRef)
      expect(resolved.directChange).toBeNull()
      expect(resolved.subtreeChanges).toEqual([])
    }

    // R24-5: Mixed-direction verified additions and removals in one Catalog cell (rec 1 r1->r2 removed,
    // rec 2 r2->r1 added) must retain verified `different-definition` relation (not null / Unavailable).
    const r245B1: BatchExtraction = { ...makeBatch('r245-b1', 'r242-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r245B2: BatchExtraction = { ...makeBatch('r245-b2', 'r242-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r245P1 = makePage('r245-b1-doc-1', 'r242-r2', [
      makeValue('A', 'title', 'T1', 'saved', { id: 'a1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r242-r1', node: r242R1.schemaNodes[0]! }),
      makeValue('B', 'author', 'Au1', 'saved', { id: 'a2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r242-r1', node: r242R1.schemaNodes[1]! }),
      makeValue('B', 'author', 'Au2', 'saved', { id: 'a3', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r242-r2', node: r242R2.schemaNodes[0]! }),
    ])
    const r245P2 = makePage('r245-b2-doc-1', 'r242-r2', [
      makeValue('B', 'author', 'Au1', 'saved', { id: 'b1', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r242-r2', node: r242R2.schemaNodes[0]! }),
      makeValue('A', 'title', 'T2', 'saved', { id: 'b2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r242-r1', node: r242R1.schemaNodes[0]! }),
      makeValue('B', 'author', 'Au2', 'saved', { id: 'b3', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r242-r1', node: r242R1.schemaNodes[1]! }),
    ])
    const r245Res = diffBatchExtractions({
      baseline: r245B1,
      target: r245B2,
      baselinePages: new Map([['r245-b1-doc-1', r245P1]]),
      targetPages: new Map([['r245-b2-doc-1', r245P2]]),
      baselineSchema: r242R1,
      targetSchema: r242R1,
      revisionsById: new Map([['r242-r1', r242R1], ['r242-r2', r242R2]]),
      documentName: (id) => id,
    })
    const r245TitleCol = r245Res.columns.find((c) => c.fieldId === 'A')!
    const r245TitleCell = r245Res.rows[0]!.cells.get(r245TitleCol.key!)!
    expect(r245TitleCell.status).toBe('changed')
    expect(r245TitleCell.templateRelation).toBe('different-definition')
    expect(r245TitleCell.hasUnknownRelation).toBe(false)

    // R25-2: Swapping two mixed Catalog batches (admitted at r1; one adopted r2 with C:title, one adopted
    // r3 dropping title; rec 1 retains A@r1 on both sides, rec 2 has C@r2 vs dropped@r3) must keep 1 title
    // column and 1 changed cell in BOTH directions.
    const r252R1 = {
      ...makeSchema('r252-r1', 1, [
        { id: 'A', name: 'title', type: 'string' },
        { id: 'B', name: 'author', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r252R2 = {
      ...makeSchema('r252-r2', 2, [
        { id: 'C', name: 'title', type: 'string' },
        { id: 'B', name: 'author', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r252R3 = {
      ...makeSchema('r252-r3', 3, [{ id: 'B', name: 'author', type: 'string' }]),
      recordScope: 'records' as const,
    }
    const r252B1: BatchExtraction = { ...makeBatch('r252-b1', 'r252-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r252B2: BatchExtraction = { ...makeBatch('r252-b2', 'r252-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r252P1 = makePage('r252-b1-doc-1', 'r252-r2', [
      makeValue('A', 'title', 'Old', 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r252-r1', node: r252R1.schemaNodes[0]! }),
      makeValue('B', 'author', 'Ada', 'saved', { id: 'p2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r252-r1', node: r252R1.schemaNodes[1]! }),
      makeValue('C', 'title', 'Extra', 'saved', { id: 'p3', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r252-r2', node: r252R2.schemaNodes[0]! }),
      makeValue('B', 'author', 'Lin', 'saved', { id: 'p4', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r252-r2', node: r252R2.schemaNodes[1]! }),
    ])
    const r252P2 = makePage('r252-b2-doc-1', 'r252-r3', [
      makeValue('A', 'title', 'New', 'saved', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r252-r1', node: r252R1.schemaNodes[0]! }),
      makeValue('B', 'author', 'Ada', 'saved', { id: 'q2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r252-r1', node: r252R1.schemaNodes[1]! }),
      makeValue('B', 'author', 'Lin', 'saved', { id: 'q3', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r252-r3', node: r252R3.schemaNodes[0]! }),
    ])
    const r252Revs = new Map([['r252-r1', r252R1], ['r252-r2', r252R2], ['r252-r3', r252R3]])
    for (const [bB, tB, bP, tP] of [
      [r252B1, r252B2, r252P1, r252P2],
      [r252B2, r252B1, r252P2, r252P1],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: r252R1,
        targetSchema: r252R1,
        revisionsById: r252Revs,
        documentName: (id) => id,
      })
      expect(res.columns.filter((c) => c.name === 'title')).toHaveLength(1)
      expect(res.stats.changedValues).toBe(1)
    }

    // R25-4: Transitively surviving unilateral Catalog field (`A:headline@r1` + `A:title@r2` vs empty
    // Catalog at `C:title@r3`) must mark `bridgedMissingValue: true` on the `r1->r3` pair and suppress
    // false unilateral `removed`/`added` changes in both directions.
    const r254P1 = makePage('r244-b1-doc-1', 'r244-r2', [
      makeValue('A', 'headline', 'One', 'saved', { id: 'u1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'Two', 'saved', { id: 'u2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r244-r2', node: r244R2.schemaNodes[0]! }),
    ])
    const r254PEmpty = makePage('r244-b3-doc-1', 'r244-r3', [])
    for (const [bB, tB, bP, tP, bS, tS, pairKey] of [
      [r244B1, r244B3, r254P1, r254PEmpty, r244R1, r244R3, 'r244-r1::r244-r3'],
      [r244B3, r244B1, r254PEmpty, r254P1, r244R3, r244R1, 'r244-r3::r244-r1'],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r244Revs,
        documentName: (id) => id,
      })
      const col = res.columns.find((c) => res.rows[0]!.cells.has(c.key!))!
      const cell = res.rows[0]!.cells.get(col.key!)!
      const pairRef = cell.revisionPairs!.find((p) => `${p.baselineRevisionId}::${p.targetRevisionId}` === pairKey)!
      expect(pairRef.bridgedMissingValue).toBe(true)
      const pairDiff = res.revisionPairDiffs!.find((p) => `${p.baselineRevisionId}::${p.targetRevisionId}` === pairKey)!.diff
      const resolved = resolveBatchColumnChangesForPair(col, cell, pairDiff, pairRef)
      expect(resolved.directChange).toBeNull()
      expect(resolved.subtreeChanges).toEqual([])
    }

    // R25-5: A Catalog cell mixing locked-fallback `same-definition` (missing store metadata, coherent nodes)
    // and resolved `different-definition` has `templateRelation: 'mixed'`, `hasUnknownRelation: false`, and
    // MUST NOT increment `unknownRelationCount` (0 unavailable relations, while keeping unresolvedMetadata: true).
    const r255Node0 = { id: 'f-au', name: 'author', type: 'string' as const }
    const r255R1 = { ...makeSchema('r255-r1', 1, [{ id: 'f-au', name: 'author', type: 'string', description: 'V1' }]), recordScope: 'records' as const }
    const r255R2 = { ...makeSchema('r255-r2', 2, [{ id: 'f-au', name: 'author', type: 'string', description: 'V2' }]), recordScope: 'records' as const }
    const r255B1: BatchExtraction = { ...makeBatch('r255-b1', 'r255-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r255B2: BatchExtraction = { ...makeBatch('r255-b2', 'r255-r2', 2, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r255Res = diffBatchExtractions({
      baseline: r255B1,
      target: r255B2,
      baselinePages: new Map([
        [
          'r255-b1-doc-1',
          makePage('r255-b1-doc-1', 'r255-r1', [
            makeValue('f-au', 'author', 'Ada', 'saved', { id: 'k1', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r255-missing-r0', node: r255Node0 }),
            makeValue('f-au', 'author', 'Lin', 'saved', { id: 'k2', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r255-r1', node: r255R1.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'r255-b2-doc-1',
          makePage('r255-b2-doc-1', 'r255-r2', [
            makeValue('f-au', 'author', 'Ada', 'saved', { id: 'l1', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r255-missing-r0', node: r255Node0 }),
            makeValue('f-au', 'author', 'Lin', 'saved', { id: 'l2', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r255-r2', node: r255R2.schemaNodes[0]! }),
          ]),
        ],
      ]),
      baselineSchema: r255R1,
      targetSchema: r255R2,
      revisionsById: new Map([['r255-r1', r255R1], ['r255-r2', r255R2]]),
      documentName: (id) => id,
    })
    const r255Cell = r255Res.rows[0]!.cells.get('f-au')!
    expect(r255Cell.templateRelation).toBe('mixed')
    expect(r255Cell.hasUnknownRelation).toBe(false)
    expect(r255Cell.unresolvedMetadata).toBe(true)
    expect(r255Res.rows[0]!.unknownRelationCount).toBe(0)
    expect(r255Res.stats.unknownRelationCells).toBe(0)

    // R26-3: Extending R25-2 with a third target-only record retaining A:title@r1 + B:author@r1 while
    // target context r3 dropped title must still stay symmetric (1 title column, 2 changed cells in both directions).
    const r263P2 = makePage('r252-b2-doc-1', 'r252-r3', [
      ...r252P2.values,
      makeValue('A', 'title', 'Third', 'saved', { id: 'q4', recordId: 'rec-3', path: ['records', 2, 'title'], schemaRevisionId: 'r252-r1', node: r252R1.schemaNodes[0]! }),
      makeValue('B', 'author', 'Sam', 'saved', { id: 'q5', recordId: 'rec-3', path: ['records', 2, 'author'], schemaRevisionId: 'r252-r1', node: r252R1.schemaNodes[1]! }),
    ])
    for (const [bB, tB, bP, tP] of [
      [r252B1, r252B2, r252P1, r263P2],
      [r252B2, r252B1, r263P2, r252P1],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: r252R1,
        targetSchema: r252R1,
        revisionsById: r252Revs,
        documentName: (id) => id,
      })
      expect(res.columns.filter((c) => c.name === 'title')).toHaveLength(1)
      expect(res.stats.changedValues).toBe(2)
    }

    // R27-3: When BOTH snapshot contexts dropped a retained field (R4 has only author), matched
    // records across [R1, R1, R4] vs [R2, R3, R4] (A:headline -> A:title -> C:title) must collapse to
    // one canonical column and 1 changed cell symmetrically in BOTH directions.
    const r273R1 = {
      ...makeSchema('r273-r1', 1, [
        { id: 'A', name: 'headline', type: 'string' },
        { id: 'B', name: 'author', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r273R2 = {
      ...makeSchema('r273-r2', 2, [
        { id: 'A', name: 'title', type: 'string' },
        { id: 'B', name: 'author', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r273R3 = {
      ...makeSchema('r273-r3', 3, [
        { id: 'C', name: 'title', type: 'string' },
        { id: 'B', name: 'author', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r273R4 = {
      ...makeSchema('r273-r4', 4, [{ id: 'B', name: 'author', type: 'string' }]),
      recordScope: 'records' as const,
    }
    const r273B1: BatchExtraction = { ...makeBatch('r273-b1', 'r273-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r273B2: BatchExtraction = { ...makeBatch('r273-b2', 'r273-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r273P1 = makePage('r273-b1-doc-1', 'r273-r4', [
      makeValue('A', 'headline', 'Old1', 'saved', { id: 'a1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r273-r1', node: r273R1.schemaNodes[0]! }),
      makeValue('B', 'author', 'Ada', 'saved', { id: 'a2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r273-r1', node: r273R1.schemaNodes[1]! }),
      makeValue('A', 'headline', 'Old2', 'saved', { id: 'a3', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r273-r1', node: r273R1.schemaNodes[0]! }),
      makeValue('B', 'author', 'Lin', 'saved', { id: 'a4', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r273-r1', node: r273R1.schemaNodes[1]! }),
      makeValue('B', 'author', 'Sam', 'saved', { id: 'a5', recordId: 'rec-3', path: ['records', 2, 'author'], schemaRevisionId: 'r273-r4', node: r273R4.schemaNodes[0]! }),
    ])
    const r273P2 = makePage('r273-b2-doc-1', 'r273-r4', [
      makeValue('A', 'title', 'New1', 'saved', { id: 'b1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r273-r2', node: r273R2.schemaNodes[0]! }),
      makeValue('B', 'author', 'Ada', 'saved', { id: 'b2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r273-r2', node: r273R2.schemaNodes[1]! }),
      makeValue('C', 'title', 'New2', 'saved', { id: 'b3', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r273-r3', node: r273R3.schemaNodes[0]! }),
      makeValue('B', 'author', 'Lin', 'saved', { id: 'b4', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r273-r3', node: r273R3.schemaNodes[1]! }),
      makeValue('B', 'author', 'Sam', 'saved', { id: 'b5', recordId: 'rec-3', path: ['records', 2, 'author'], schemaRevisionId: 'r273-r4', node: r273R4.schemaNodes[0]! }),
    ])
    const r273Revs = new Map([['r273-r1', r273R1], ['r273-r2', r273R2], ['r273-r3', r273R3], ['r273-r4', r273R4]])
    for (const [bB, tB, bP, tP] of [
      [r273B1, r273B2, r273P1, r273P2],
      [r273B2, r273B1, r273P2, r273P1],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: r273R1,
        targetSchema: r273R1,
        revisionsById: r273Revs,
        documentName: (id) => id,
      })
      expect(res.columns.filter((c) => c.fieldId !== 'B')).toHaveLength(1)
      expect(res.stats.changedValues).toBe(1)
    }

    // R27-7: Imported field IDs `X` and `rec:X` must receive collision-free column keys when `X` moves
    // to document scope (`source-filename`) so unrelated fields never merge into one aggregate cell.
    const r277R1 = {
      ...makeSchema('r277-r1', 1, [
        { id: 'X', name: 'source_file', type: 'string' },
        { id: 'rec:X', name: 'title', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r277R2 = {
      ...makeSchema('r277-r2', 2, [
        { id: 'X', name: 'source_file', type: 'string', valueSource: 'source-filename' as const },
        { id: 'rec:X', name: 'title', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r277B1: BatchExtraction = { ...makeBatch('r277-b1', 'r277-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r277B2: BatchExtraction = { ...makeBatch('r277-b2', 'r277-r2', 2, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r277Res = diffBatchExtractions({
      baseline: r277B1,
      target: r277B2,
      baselinePages: new Map([
        [
          'r277-b1-doc-1',
          makePage('r277-b1-doc-1', 'r277-r1', [
            makeValue('X', 'source_file', 'doc.pdf', 'saved', { id: 'x1', recordId: 'rec-1', path: ['records', 0, 'source_file'], schemaRevisionId: 'r277-r1', node: r277R1.schemaNodes[0]! }),
            makeValue('rec:X', 'title', 'Title 1', 'saved', { id: 'x2', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r277-r1', node: r277R1.schemaNodes[1]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'r277-b2-doc-1',
          makePage('r277-b2-doc-1', 'r277-r2', [
            makeValue('X', 'source_file', 'doc.pdf', 'saved', { id: 'y1', recordId: 'doc', path: ['document', 'source_file'], schemaRevisionId: 'r277-r2', node: r277R2.schemaNodes[0]! }),
            makeValue('rec:X', 'title', 'Title 1', 'saved', { id: 'y2', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r277-r2', node: r277R2.schemaNodes[1]! }),
          ]),
        ],
      ]),
      baselineSchema: r277R1,
      targetSchema: r277R2,
      revisionsById: new Map([['r277-r1', r277R1], ['r277-r2', r277R2]]),
      documentName: (id) => id,
    })
    const colKeys = r277Res.columns.map((c) => c.key)
    expect(new Set(colKeys).size).toBe(colKeys.length)
    const r277TitleCol = r277Res.columns.find((c) => c.fieldId === 'rec:X')!
    const r277TitleCell = r277Res.rows[0]!.cells.get(r277TitleCol.key!)!
    expect(r277TitleCell.totalRecords).toBe(1)
    expect(r277TitleCell.targetSummary).toBe('Title 1')

    // R28-4: Batch alias resolution must NOT merge A:title@R1 and B:title@R3 when another participating
    // revision (R4: E:book { A:headline, B:title }) establishes A and B as distinct fields.
    const r284R1 = { ...makeSchema('r284-r1', 1, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r284R2 = { ...makeSchema('r284-r2', 2, [{ id: 'C', name: 'author', type: 'string' }]), recordScope: 'records' as const }
    const r284R3 = { ...makeSchema('r284-r3', 3, [{ id: 'B', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r284R4 = {
      ...makeSchema('r284-r4', 4, [
        {
          id: 'E',
          name: 'book',
          type: 'object',
          children: [
            { id: 'A', name: 'headline', type: 'string' },
            { id: 'B', name: 'title', type: 'string' },
          ],
        },
      ]),
      recordScope: 'records' as const,
    }
    const r284B1: BatchExtraction = { ...makeBatch('r284-b1', 'r284-r4', 4, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r284B2: BatchExtraction = { ...makeBatch('r284-b2', 'r284-r4', 4, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r284P1 = makePage('r284-b1-doc-1', 'r284-r4', [
      makeValue('A', 'title', 'First', 'saved', { id: 'a1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r284-r1', node: r284R1.schemaNodes[0]! }),
      makeValue('C', 'author', 'Alice', 'saved', { id: 'c1', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r284-r2', node: r284R2.schemaNodes[0]! }),
      makeValue('E', 'book', { headline: 'H', title: 'T' }, 'saved', { id: 'e1', recordId: 'rec-3', path: ['records', 2, 'book'], schemaRevisionId: 'r284-r4', node: r284R4.schemaNodes[0]! }),
    ])
    const r284P2 = makePage('r284-b2-doc-1', 'r284-r4', [
      makeValue('C', 'author', 'Bob', 'saved', { id: 'c2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r284-r2', node: r284R2.schemaNodes[0]! }),
      makeValue('B', 'title', 'First', 'saved', { id: 'b2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r284-r3', node: r284R3.schemaNodes[0]! }),
      makeValue('E', 'book', { headline: 'H', title: 'T' }, 'saved', { id: 'e2', recordId: 'rec-3', path: ['records', 2, 'book'], schemaRevisionId: 'r284-r4', node: r284R4.schemaNodes[0]! }),
    ])
    const r284Revs = new Map([['r284-r1', r284R1], ['r284-r2', r284R2], ['r284-r3', r284R3], ['r284-r4', r284R4]])
    const r284Res = diffBatchExtractions({
      baseline: r284B1,
      target: r284B2,
      baselinePages: new Map([[r284P1.extractionId, r284P1]]),
      targetPages: new Map([[r284P2.extractionId, r284P2]]),
      baselineSchema: r284R4,
      targetSchema: r284R4,
      revisionsById: r284Revs,
      documentName: (id) => id,
    })
    expect(r284Res.columns.map((c) => c.fieldId).sort()).toEqual(['A', 'B', 'C', 'E'])
    expect(r284Res.stats.changedValues).toBe(3)

    // R28-5: An unreadable unprocessed placeholder (`A` unprocessed in a paused cut vs `C@R2` in a
    // completed mixed cut) must NOT make canonical alias assignment or aggregate changed counts
    // direction-dependent after Swap.
    const r285R0 = { ...makeSchema('r285-r0', 0, [{ id: 'A', name: 'headline', type: 'string' }]), recordScope: 'records' as const }
    const r285R1 = { ...makeSchema('r285-r1', 1, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r285R2 = { ...makeSchema('r285-r2', 2, [{ id: 'C', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r285PausedBatch: BatchExtraction = { ...makeBatch('r285-paused', 'r285-r0', 0, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r285MixedBatch: BatchExtraction = { ...makeBatch('r285-mixed', 'r285-r0', 0, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r285PausedPage = makePage('r285-paused-doc-1', 'r285-r0', [
      makeValue('A', 'headline', 'r0', 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r285-r0', node: r285R0.schemaNodes[0]! }),
      makeValue('A', 'headline', 'r0', 'saved', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r285-r0', node: r285R0.schemaNodes[0]! }),
      makeValue('A', 'headline', null, 'saved', { id: 'p3', recordId: 'rec-3', path: ['records', 2, 'headline'], processing: 'unprocessed', schemaRevisionId: 'r285-r0', node: r285R0.schemaNodes[0]! }),
    ])
    const r285MixedPage = makePage('r285-mixed-doc-1', 'r285-r2', [
      makeValue('A', 'headline', 'r0', 'saved', { id: 'm1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r285-r0', node: r285R0.schemaNodes[0]! }),
      makeValue('A', 'title', 'r1', 'saved', { id: 'm2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r285-r1', node: r285R1.schemaNodes[0]! }),
      makeValue('C', 'title', 'r2', 'saved', { id: 'm3', recordId: 'rec-3', path: ['records', 2, 'title'], schemaRevisionId: 'r285-r2', node: r285R2.schemaNodes[0]! }),
    ])
    const r285Revs = new Map([['r285-r0', r285R0], ['r285-r1', r285R1], ['r285-r2', r285R2]])
    const r285Fwd = diffBatchExtractions({
      baseline: r285PausedBatch,
      target: r285MixedBatch,
      baselinePages: new Map([[r285PausedPage.extractionId, r285PausedPage]]),
      targetPages: new Map([[r285MixedPage.extractionId, r285MixedPage]]),
      baselineSchema: r285R0,
      targetSchema: r285R0,
      revisionsById: r285Revs,
      documentName: (id) => id,
    })
    const r285Swapped = diffBatchExtractions({
      baseline: r285MixedBatch,
      target: r285PausedBatch,
      baselinePages: new Map([[r285MixedPage.extractionId, r285MixedPage]]),
      targetPages: new Map([[r285PausedPage.extractionId, r285PausedPage]]),
      baselineSchema: r285R0,
      targetSchema: r285R0,
      revisionsById: r285Revs,
      documentName: (id) => id,
    })
    expect(r285Fwd.stats.changedValues).toBe(1)
    expect(r285Swapped.stats.changedValues).toBe(1)
    expect(r285Fwd.rows[0]!.cells.size).toBe(1)
    expect(r285Swapped.rows[0]!.cells.size).toBe(1)
    // R29-2: Record 3 (unprocessed `A` vs transitively mapped `C@R2`) must merge into ONE unreadable
    // record rather than double-counting (`totalRecords === 3`, `changedRecords === 1`, `unreadableRecords === 1`).
    for (const res of [r285Fwd, r285Swapped]) {
      const onlyCell = [...res.rows[0]!.cells.values()][0]!
      expect(onlyCell.totalRecords).toBe(3)
      expect(onlyCell.changedRecords).toBe(1)
      expect(onlyCell.unreadableRecords).toBe(1)
    }
    // R29-2 variant: When record 2 is also identical (`"r0"`), there are 0 confirmed changes in BOTH directions.
    const r292MixedSamePage = makePage('r285-mixed-doc-1', 'r285-r2', [
      makeValue('A', 'headline', 'r0', 'saved', { id: 'm1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r285-r0', node: r285R0.schemaNodes[0]! }),
      makeValue('A', 'title', 'r0', 'saved', { id: 'm2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r285-r1', node: r285R1.schemaNodes[0]! }),
      makeValue('C', 'title', 'r2', 'saved', { id: 'm3', recordId: 'rec-3', path: ['records', 2, 'title'], schemaRevisionId: 'r285-r2', node: r285R2.schemaNodes[0]! }),
    ])
    for (const [bB, tB, bP, tP] of [
      [r285PausedBatch, r285MixedBatch, r285PausedPage, r292MixedSamePage],
      [r285MixedBatch, r285PausedBatch, r292MixedSamePage, r285PausedPage],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: r285R0,
        targetSchema: r285R0,
        revisionsById: r285Revs,
        documentName: (id) => id,
      })
      expect(res.stats.changedDocs).toBe(0)
      expect(res.stats.changedValues).toBe(0)
      const onlyCell = [...res.rows[0]!.cells.values()][0]!
      expect(onlyCell.status).toBe('unreadable')
      expect(onlyCell.totalRecords).toBe(3)
      expect(onlyCell.changedRecords).toBe(0)
      expect(onlyCell.unreadableRecords).toBe(1)
    }

    // R29-1: Batch-wide coexistence proven by Document 2 (`R2: A:headline + B:title`) must ALSO
    // govern Document 1 (`A:title@R1` vs `B:title@R3`, both `"Same"`) so Document 1 splits A and B
    // instead of reporting one `unchanged`, `same-definition` B cell.
    const r291R1 = makeSchema('r291-r1', 1, [{ id: 'A', name: 'title', type: 'string' }])
    const r291R2 = makeSchema('r291-r2', 2, [
      { id: 'A', name: 'headline', type: 'string' },
      { id: 'B', name: 'title', type: 'string' },
    ])
    const r291R3 = makeSchema('r291-r3', 3, [{ id: 'B', name: 'title', type: 'string' }])
    const r291B1 = makeBatch('r291-b1', 'r291-r1', 1, ['doc-1', 'doc-2'], [0, 0])
    const r291B2 = makeBatch('r291-b2', 'r291-r3', 3, ['doc-1', 'doc-2'], [0, 0])
    const r291Res = diffBatchExtractions({
      baseline: r291B1,
      target: r291B2,
      baselinePages: new Map([
        ['r291-b1-doc-1', makePage('r291-b1-doc-1', 'r291-r1', [makeValue('A', 'title', 'Same', 'saved', { schemaRevisionId: 'r291-r1', node: r291R1.schemaNodes[0]! })])],
        [
          'r291-b1-doc-2',
          makePage('r291-b1-doc-2', 'r291-r2', [
            makeValue('A', 'headline', 'H2', 'saved', { id: 'a2', schemaRevisionId: 'r291-r2', node: r291R2.schemaNodes[0]! }),
            makeValue('B', 'title', 'T2', 'saved', { id: 'b2', schemaRevisionId: 'r291-r2', node: r291R2.schemaNodes[1]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        ['r291-b2-doc-1', makePage('r291-b2-doc-1', 'r291-r3', [makeValue('B', 'title', 'Same', 'saved', { schemaRevisionId: 'r291-r3', node: r291R3.schemaNodes[0]! })])],
        ['r291-b2-doc-2', makePage('r291-b2-doc-2', 'r291-r3', [makeValue('B', 'title', 'T2', 'saved', { id: 'b2t', schemaRevisionId: 'r291-r3', node: r291R3.schemaNodes[0]! })])],
      ]),
      baselineSchema: r291R1,
      targetSchema: r291R3,
      revisionsById: new Map([['r291-r1', r291R1], ['r291-r2', r291R2], ['r291-r3', r291R3]]),
      documentName: (id) => id,
    })
    const r291Doc1 = r291Res.rows.find((r) => r.sourceDocumentId === 'doc-1')!
    expect(r291Doc1.changedCount).toBe(2)
    expect(r291Doc1.cells.get('A')?.status).toBe('removed')
    expect(r291Doc1.cells.get('B')?.status).toBe('added')
    expect([...r291Doc1.cells.values()].some((c) => c.fieldRelation === 'same-definition')).toBe(false)
  })

  it('recovers historical producing selection trees via readHistorySummary in legacy batch comparison (R28-7)', async () => {
    const r1 = makeSchema('rev-r287-1', 1, [{ id: 'f-title', name: 'title', type: 'string', description: 'Original title' }])
    const r2 = makeSchema('rev-r287-2', 2, [{ id: 'f-title', name: 'title', type: 'string', description: 'Updated title' }])
    const baseBatch = makeBatch('batch-r287-1', r2.schemaRevisionId, 2, ['doc-1'], [0])
    const targetBatch = makeBatch('batch-r287-2', r2.schemaRevisionId, 2, ['doc-1'], [0])
    const basePage = makePage('batch-r287-1-doc-1', r2.schemaRevisionId, [
      makeValue('f-title', 'title', 'Same', 'saved', {
        id: 'v1',
        selectionId: 'sel-hist-r1',
        schemaRevisionId: r1.schemaRevisionId,
        node: r1.schemaNodes[0]!,
      }),
    ])
    const targetPage = makePage('batch-r287-2-doc-1', r2.schemaRevisionId, [
      makeValue('f-title', 'title', 'Same', 'saved', {
        id: 'v2',
        selectionId: 'sel-head-r2',
        schemaRevisionId: r2.schemaRevisionId,
        node: r2.schemaNodes[0]!,
      }),
    ])
    const pagesById = new Map([
      [basePage.extractionId, basePage],
      [targetPage.extractionId, targetPage],
    ])
    const readHistorySummaryCalls: string[] = []
    const comparison = await loadBatchComparison(
      {
        projectContextId: 'proj-1',
        baseline: baseBatch,
        target: targetBatch,
        documentName: (id) => id,
      },
      new AbortController().signal,
      {
        batchApi: {
          capabilities: { batchCompareProjection: false },
          compareBatchExtractions: async () => {
            throw new Error('should not call projection endpoint')
          },
        },
        durableApi: {
          readHead: async (extId) =>
            ({
              extractionId: extId,
              status: 'COMPLETED',
              strategy: 'ARTICLE',
              snapshotVersion: 1,
              feedbackVersion: 0,
              selection: {
                id: 'sel-head-r2',
                schemaRevisionId: r2.schemaRevisionId,
                schemaTree: { recordDescription: r2.recordDescription, schemaNodes: r2.schemaNodes },
              },
            }) as never,
          readValues: async (extId) => pagesById.get(extId)!,
          getSchemaRevision: async (_proj, _schema, revId) => {
            // R1 is unavailable from the revision store; only R2 resolves directly.
            if (revId === r2.schemaRevisionId) return r2
            throw new Error('404 Not Found')
          },
          readHistorySummary: async (extId) => {
            readHistorySummaryCalls.push(extId)
            return {
              extractionId: extId,
              selections: [
                {
                  id: 'sel-hist-r1',
                  schemaRevisionId: r1.schemaRevisionId,
                  schemaTree: { recordDescription: r1.recordDescription, schemaNodes: r1.schemaNodes },
                },
                {
                  id: 'sel-head-r2',
                  schemaRevisionId: r2.schemaRevisionId,
                  schemaTree: { recordDescription: r2.recordDescription, schemaNodes: r2.schemaNodes },
                },
              ],
              snapshots: [],
              finalizations: [],
            } as never
          },
        },
      },
    )
    expect(readHistorySummaryCalls).toEqual([basePage.extractionId])
    for (const view of [comparison.model, comparison.reviewed]) {
      expect(view.unresolvedRevisionIds).toEqual([])
      const cell = view.rows[0]!.cells.get('f-title')!
      expect(cell.fieldRelation).toBe('different-definition')
      expect(cell.templateRelation).toBe('different-definition')
      expect(cell.unresolvedMetadata).toBe(false)
    }
  })

  it('transports observed coexistence groups across DTO projection and hydration when an intermediate revision is unresolved (R29-3)', async () => {
    const schemaId = '11111111-1111-4111-8111-111111111111'
    const r1Id = '22222222-2222-4222-8222-222222222221'
    const r2Id = '22222222-2222-4222-8222-222222222222'
    const r3Id = '22222222-2222-4222-8222-222222222223'
    const b1Id = '33333333-3333-4333-8333-333333333331'
    const b2Id = '33333333-3333-4333-8333-333333333332'
    const docId = '44444444-4444-4444-8444-444444444441'
    const ext1Id = '55555555-5555-4555-8555-555555555551'
    const ext2Id = '55555555-5555-4555-8555-555555555552'
    const r1 = { ...makeSchema(r1Id, 1, [{ id: 'A', name: 'title', type: 'string' }]), extractionSchemaId: schemaId, recordScope: 'records' as const }
    const r3 = { ...makeSchema(r3Id, 3, [{ id: 'B', name: 'title', type: 'string' }]), extractionSchemaId: schemaId, recordScope: 'records' as const }
    const b1Base = makeBatch(b1Id, r1Id, 1, [docId], [0])
    const b2Base = makeBatch(b2Id, r3Id, 3, [docId], [0])
    const b1: BatchExtraction = {
      ...b1Base,
      extractionSchemaId: schemaId,
      strategy: 'CATALOG',
      members: b1Base.members.map((m) => ({ ...m, extractionId: ext1Id })),
    }
    const b2: BatchExtraction = {
      ...b2Base,
      extractionSchemaId: schemaId,
      strategy: 'CATALOG',
      members: b2Base.members.map((m) => ({ ...m, extractionId: ext2Id })),
    }
    const p1 = makePage(ext1Id, r1Id, [
      makeValue('A', 'title', 'Same', 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r1Id, node: r1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'H', 'saved', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: r2Id, node: { id: 'A', name: 'headline', type: 'string' } }),
      makeValue('B', 'title', 'T', 'saved', { id: 'p3', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r2Id, node: { id: 'B', name: 'title', type: 'string' } }),
    ])
    const p2 = makePage(ext2Id, r3Id, [
      makeValue('B', 'title', 'Same', 'saved', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r3Id, node: r3.schemaNodes[0]! }),
      makeValue('A', 'headline', 'H', 'saved', { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: r2Id, node: { id: 'A', name: 'headline', type: 'string' } }),
      makeValue('B', 'title', 'T', 'saved', { id: 'q3', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r2Id, node: { id: 'B', name: 'title', type: 'string' } }),
    ])
    const projected = batchCompareProjections({
      baseline: b1,
      target: b2,
      pagesMap: new Map([
        [p1.extractionId, p1],
        [p2.extractionId, p2],
      ]),
      baselineSchema: r1,
      targetSchema: r3,
      revisionsById: new Map([[r1Id, r1], [r3Id, r3]]),
      docNames: new Map([[docId, 'doc-1']]),
    })
    expect(projected.model.observedCoexistenceGroups).toEqual([['A', 'B']])
    const hydrated = await loadBatchComparison(
      {
        projectContextId: 'proj-1',
        baseline: b1,
        target: b2,
        documentName: (id) => id,
      },
      new AbortController().signal,
      {
        batchApi: {
          compareBatchExtractions: async () => projected,
        },
      },
    )
    const r1r3Pair = hydrated.model.revisionPairDiffs?.find(
      (p) => p.baselineRevisionId === r1Id && p.targetRevisionId === r3Id,
    )
    expect(r1r3Pair?.diff.sameSemanticDefinition).toBe(false)
    expect(r1r3Pair?.diff.beforeIdToAfterId.get('A')).toBeUndefined()
    expect(hydrated.model.schemaDiff?.sameSemanticDefinition).toBe(false)
  })

  it('collects placeholder-only revisions for alignment (R30-2), preserves nested transitive renames across hydration (R30-3), and prevents cross-record canonicalization from merging coexisting fields (R30-5)', async () => {
    // R30-2: Placeholder-only revision `r1` is collected by `collectBatchReferencedRevisions` and aligns
    // record 2 (`A:headline@r1` unprocessed vs `C:title@r3`) into ONE unreadable row with 0 changed values in BOTH directions.
    const r302R0 = { ...makeSchema('r302-r0', 0, [{ id: 'A', name: 'book', type: 'string' }]), recordScope: 'records' as const }
    const r302R1 = { ...makeSchema('r302-r1', 1, [{ id: 'A', name: 'headline', type: 'string' }]), recordScope: 'records' as const }
    const r302R2 = { ...makeSchema('r302-r2', 2, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r302R3 = { ...makeSchema('r302-r3', 3, [{ id: 'C', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r302B1: BatchExtraction = { ...makeBatch('r302-b1', 'r302-r0', 0, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r302B2: BatchExtraction = { ...makeBatch('r302-b2', 'r302-r0', 0, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r302P1 = makePage('r302-b1-doc-1', 'r302-r2', [
      makeValue('A', 'book', 'Same1', 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r302-r0', node: r302R0.schemaNodes[0]! }),
      makeValue('A', 'headline', null, 'saved', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], processing: 'unprocessed', schemaRevisionId: 'r302-r1', selectionId: 'sel-r1', node: r302R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'Same3', 'saved', { id: 'p3', recordId: 'rec-3', path: ['records', 2, 'title'], schemaRevisionId: 'r302-r2', node: r302R2.schemaNodes[0]! }),
    ])
    const r302P2 = makePage('r302-b2-doc-1', 'r302-r3', [
      makeValue('A', 'book', 'Same1', 'saved', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r302-r0', node: r302R0.schemaNodes[0]! }),
      makeValue('C', 'title', 'Same2', 'saved', { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r302-r3', node: r302R3.schemaNodes[0]! }),
      makeValue('C', 'title', 'Same3', 'saved', { id: 'q3', recordId: 'rec-3', path: ['records', 2, 'title'], schemaRevisionId: 'r302-r3', node: r302R3.schemaNodes[0]! }),
    ])
    const r302Refs = collectBatchReferencedRevisions({
      baseline: r302B1,
      target: r302B2,
      pagesMap: new Map([[r302P1.extractionId, r302P1], [r302P2.extractionId, r302P2]]),
    })
    expect(r302Refs.revisionIds).toContain('r302-r1')
    expect(r302Refs.selectionIdsByRevisionId.get('r302-r1')?.has('sel-r1')).toBe(true)
    const r302Revs = new Map([['r302-r0', r302R0], ['r302-r1', r302R1], ['r302-r2', r302R2], ['r302-r3', r302R3]])
    for (const [bB, tB, bP, tP] of [
      [r302B1, r302B2, r302P1, r302P2],
      [r302B2, r302B1, r302P2, r302P1],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: r302R0,
        targetSchema: r302R0,
        revisionsById: r302Revs,
        documentName: (id) => id,
      })
      expect(res.stats.changedValues).toBe(0)
      expect(res.producingRevisions?.baseline).not.toContain('r302-r1')
      expect(res.producingRevisions?.target).not.toContain('r302-r1')
    }

    // R30-3: Nested transitive rename (`book { A:headline } -> book { A:title } -> book { B:title }`)
    // survives DTO projection and hydration with `modified: renamed` (no spurious added/removed).
    const schemaId = '11111111-1111-4111-8111-111111111303'
    const r1Id = '22222222-2222-4222-8222-222222221301'
    const r2Id = '22222222-2222-4222-8222-222222221302'
    const r3Id = '22222222-2222-4222-8222-222222221303'
    const b1Id = '33333333-3333-4333-8333-333333331301'
    const b2Id = '33333333-3333-4333-8333-333333331302'
    const docId = '44444444-4444-4444-8444-444444441301'
    const ext1Id = '55555555-5555-4555-8555-555555551301'
    const ext2Id = '55555555-5555-4555-8555-555555551302'
    const r303R1 = { ...makeSchema(r1Id, 1, [{ id: 'book', name: 'book', type: 'object', children: [{ id: 'A', name: 'headline', type: 'string' }] }]), extractionSchemaId: schemaId, recordScope: 'records' as const }
    const r303R2 = { ...makeSchema(r2Id, 2, [{ id: 'book', name: 'book', type: 'object', children: [{ id: 'A', name: 'title', type: 'string' }] }]), extractionSchemaId: schemaId, recordScope: 'records' as const }
    const r303R3 = { ...makeSchema(r3Id, 3, [{ id: 'book', name: 'book', type: 'object', children: [{ id: 'B', name: 'title', type: 'string' }] }]), extractionSchemaId: schemaId, recordScope: 'records' as const }
    const b1Base = makeBatch(b1Id, r1Id, 1, [docId], [0])
    const b2Base = makeBatch(b2Id, r3Id, 3, [docId], [0])
    const r303B1: BatchExtraction = { ...b1Base, extractionSchemaId: schemaId, strategy: 'CATALOG', members: b1Base.members.map((m) => ({ ...m, extractionId: ext1Id })) }
    const r303B2: BatchExtraction = { ...b2Base, extractionSchemaId: schemaId, strategy: 'CATALOG', members: b2Base.members.map((m) => ({ ...m, extractionId: ext2Id })) }
    const r303P1 = makePage(ext1Id, r1Id, [
      makeValue('book', 'book', { headline: 'Alpha' }, 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: r1Id, node: r303R1.schemaNodes[0]! }),
      makeValue('book', 'book', { headline: 'Beta' }, 'saved', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: r1Id, node: r303R1.schemaNodes[0]! }),
    ])
    const r303P2 = makePage(ext2Id, r3Id, [
      makeValue('book', 'book', { title: 'Alpha' }, 'saved', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: r2Id, node: r303R2.schemaNodes[0]! }),
      makeValue('book', 'book', { title: 'Beta' }, 'saved', { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: r3Id, node: r303R3.schemaNodes[0]! }),
    ])
    const r303Proj = batchCompareProjections({
      baseline: r303B1,
      target: r303B2,
      pagesMap: new Map([[ext1Id, r303P1], [ext2Id, r303P2]]),
      baselineSchema: r303R1,
      targetSchema: r303R3,
      revisionsById: new Map([[r1Id, r303R1], [r2Id, r303R2], [r3Id, r303R3]]),
      docNames: new Map([[docId, 'doc-1']]),
    })
    const r303Hydrated = await loadBatchComparison(
      { projectContextId: 'proj-1', baseline: r303B1, target: r303B2, documentName: (id) => id },
      new AbortController().signal,
      { batchApi: { compareBatchExtractions: async () => r303Proj } },
    )
    const r303Pair = r303Hydrated.model.revisionPairDiffs?.find((p) => p.baselineRevisionId === r1Id && p.targetRevisionId === r3Id)
    expect(r303Pair?.diff.changes.map((c) => c.kind)).toEqual(['modified'])
    expect(r303Pair?.diff.changes[0]!.details).toContain('renamed')

    // R30-5: Cross-record canonicalization must NOT merge previously coexisting fields `A` and `B`
    // into column `C`; both Forward and Swapped report `changedValues === 1` (only column `B`).
    const r305R0 = { ...makeSchema('r305-r0', 0, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r305R1 = {
      ...makeSchema('r305-r1', 1, [
        { id: 'A', name: 'title', type: 'string' },
        { id: 'B', name: 'headline', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r305R2 = {
      ...makeSchema('r305-r2', 2, [
        { id: 'A', name: 'headline', type: 'string' },
        { id: 'B', name: 'title', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const r305R3 = { ...makeSchema('r305-r3', 3, [{ id: 'C', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r305B1: BatchExtraction = { ...makeBatch('r305-b1', 'r305-r0', 0, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r305B2: BatchExtraction = { ...makeBatch('r305-b2', 'r305-r2', 2, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r305P1 = makePage('r305-b1-doc-1', 'r305-r1', [
      makeValue('A', 'title', 'Same', 'saved', { id: 'a1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r305-r0', node: r305R0.schemaNodes[0]! }),
      makeValue('A', 'title', 'Same', 'saved', { id: 'a2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r305-r1', node: r305R1.schemaNodes[0]! }),
      makeValue('B', 'headline', 'Same', 'saved', { id: 'b2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r305-r1', node: r305R1.schemaNodes[1]! }),
    ])
    const r305P2 = makePage('r305-b2-doc-1', 'r305-r3', [
      makeValue('A', 'headline', 'Same', 'saved', { id: 'a3', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r305-r2', node: r305R2.schemaNodes[0]! }),
      makeValue('B', 'title', 'Same', 'saved', { id: 'b3', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r305-r2', node: r305R2.schemaNodes[1]! }),
      makeValue('C', 'title', 'Same', 'saved', { id: 'c4', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r305-r3', node: r305R3.schemaNodes[0]! }),
    ])
    const r305Revs = new Map([['r305-r0', r305R0], ['r305-r1', r305R1], ['r305-r2', r305R2], ['r305-r3', r305R3]])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r305B1, r305B2, r305P1, r305P2, r305R0, r305R2],
      [r305B2, r305B1, r305P2, r305P1, r305R2, r305R0],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r305Revs,
        documentName: (id) => id,
      })
      expect(res.stats.changedValues).toBe(1)
      for (const cell of res.rows[0]!.cells.values()) {
        const allCellIds = new Set([...(cell.baselineFieldIds ?? []), ...(cell.targetFieldIds ?? [])])
        expect(allCellIds.has('A') && allCellIds.has('B')).toBe(false)
      }
    }

    // R31-1: Anchored conflicting entries (`Rec 1: A@r1 -> C@r3`, `Rec 2: B@r2 -> C@r3`, where A and B
    // coexisted in r1 and r2) must split symmetrically onto columns A and B with changedValues === 2
    // in BOTH Forward and Swapped directions, never mixing A and B into column C.
    const r311B1: BatchExtraction = { ...makeBatch('r311-b1', 'r305-r1', 1, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r311B2: BatchExtraction = { ...makeBatch('r311-b2', 'r305-r3', 3, ['doc-1'], [0]), strategy: 'CATALOG' }
    const r311P1 = makePage('r311-b1-doc-1', 'r305-r2', [
      makeValue('A', 'title', 'Old1', 'saved', { id: 'a1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r305-r1', node: r305R1.schemaNodes[0]! }),
      makeValue('B', 'headline', 'OldB1', 'saved', { id: 'b1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r305-r1', node: r305R1.schemaNodes[1]! }),
      makeValue('A', 'headline', 'OldA2', 'saved', { id: 'a2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r305-r2', node: r305R2.schemaNodes[0]! }),
      makeValue('B', 'title', 'Old2', 'saved', { id: 'b2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r305-r2', node: r305R2.schemaNodes[1]! }),
    ])
    const r311P2 = makePage('r311-b2-doc-1', 'r305-r3', [
      makeValue('C', 'title', 'New1', 'saved', { id: 'c1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r305-r3', node: r305R3.schemaNodes[0]! }),
      makeValue('C', 'title', 'New2', 'saved', { id: 'c2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r305-r3', node: r305R3.schemaNodes[0]! }),
    ])
    const r311Revs = new Map([['r305-r1', r305R1], ['r305-r2', r305R2], ['r305-r3', r305R3]])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r311B1, r311B2, r311P1, r311P2, r305R1, r305R3],
      [r311B2, r311B1, r311P2, r311P1, r305R3, r305R1],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r311Revs,
        documentName: (id) => id,
      })
      expect(res.stats.changedValues).toBe(2)
      expect(res.columns).toHaveLength(2)
      expect(res.rows[0]!.cells.size).toBe(2)
      for (const cell of res.rows[0]!.cells.values()) {
        const allCellIds = new Set([...(cell.baselineFieldIds ?? []), ...(cell.targetFieldIds ?? [])])
        expect(allCellIds.has('A') && allCellIds.has('B')).toBe(false)
      }
    }

    // R31-3: When the later batch is admitted under `r2` (`book { A:title }`) and adopts `r3`
    // (`book { B:title }`) before producing its record against `r1` (`book { A:headline }`), server-side
    // value comparison, server `revisionPairDiffs`, and hydrated `revisionPairDiffs` must ALL agree
    // (`unchanged` value + `modified: renamed` pair diff).
    const r313B2Base = makeBatch(b2Id, r2Id, 2, [docId], [0])
    const r313B2: BatchExtraction = { ...r313B2Base, extractionSchemaId: schemaId, strategy: 'CATALOG', members: r313B2Base.members.map((m) => ({ ...m, extractionId: ext2Id })) }
    const r313P1 = makePage(ext1Id, r1Id, [
      makeValue('book', 'book', { headline: 'Beta' }, 'saved', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: r1Id, node: r303R1.schemaNodes[0]! }),
    ])
    const r313P2 = makePage(ext2Id, r3Id, [
      makeValue('book', 'book', { title: 'Beta' }, 'saved', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: r3Id, node: r303R3.schemaNodes[0]! }),
    ])
    const r313Proj = batchCompareProjections({
      baseline: r303B1,
      target: r313B2,
      pagesMap: new Map([[ext1Id, r313P1], [ext2Id, r313P2]]),
      baselineSchema: r303R1,
      targetSchema: r303R2,
      revisionsById: new Map([[r1Id, r303R1], [r2Id, r303R2], [r3Id, r303R3]]),
      docNames: new Map([[docId, 'doc-1']]),
    })
    expect(r313Proj.model.rows[0]!.cells['book']!.status).toBe('unchanged')
    const r313Hydrated = await loadBatchComparison(
      { projectContextId: 'proj-1', baseline: r303B1, target: r313B2, documentName: (id) => id },
      new AbortController().signal,
      { batchApi: { compareBatchExtractions: async () => r313Proj } },
    )
    const r313Pair = r313Hydrated.model.revisionPairDiffs?.find((p) => p.baselineRevisionId === r1Id && p.targetRevisionId === r3Id)
    expect(r313Pair?.diff.changes.map((c) => c.kind)).toEqual(['modified'])
    expect(r313Pair?.diff.changes[0]!.details).toContain('renamed')

    // R32-1: Extending R31-1 with a unilateral 3rd record (`C:title` at r3) must keep column
    // membership (`A`, `B`, `C`), per-cell `totalRecords`/`changedRecords`, and global `changedValues === 3`
    // identical in BOTH Forward and Swapped directions across both comparison bases.
    const r321SchemaId = '00000000-0000-4000-8000-000000003210'
    const r321R1Id = '00000000-0000-4000-8000-000000003211'
    const r321R2Id = '00000000-0000-4000-8000-000000003212'
    const r321R3Id = '00000000-0000-4000-8000-000000003213'
    const r321B1Id = '00000000-0000-4000-8000-000000003214'
    const r321B2Id = '00000000-0000-4000-8000-000000003215'
    const r321DocId = '00000000-0000-4000-8000-000000003216'
    const r321Ext1Id = '00000000-0000-4000-8000-000000003217'
    const r321Ext2Id = '00000000-0000-4000-8000-000000003218'
    const r321R1: SchemaRevision = { ...r305R1, extractionSchemaId: r321SchemaId, schemaRevisionId: r321R1Id }
    const r321R2: SchemaRevision = { ...r305R2, extractionSchemaId: r321SchemaId, schemaRevisionId: r321R2Id }
    const r321R3: SchemaRevision = { ...r305R3, extractionSchemaId: r321SchemaId, schemaRevisionId: r321R3Id }
    const r321B1Base = makeBatch(r321B1Id, r321R1Id, 1, [r321DocId], [0])
    const r321B2Base = makeBatch(r321B2Id, r321R3Id, 3, [r321DocId], [0])
    const r321B1: BatchExtraction = { ...r321B1Base, extractionSchemaId: r321SchemaId, strategy: 'CATALOG', members: r321B1Base.members.map((m) => ({ ...m, extractionId: r321Ext1Id })) }
    const r321B2: BatchExtraction = { ...r321B2Base, extractionSchemaId: r321SchemaId, strategy: 'CATALOG', members: r321B2Base.members.map((m) => ({ ...m, extractionId: r321Ext2Id })) }
    const r321P1 = makePage(r321Ext1Id, r321R2Id, [
      makeValue('A', 'title', 'Old1', 'saved', { id: 'a1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r321R1Id, node: r321R1.schemaNodes[0]! }),
      makeValue('B', 'headline', 'OldB1', 'saved', { id: 'b1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: r321R1Id, node: r321R1.schemaNodes[1]! }),
      makeValue('A', 'headline', 'OldA2', 'saved', { id: 'a2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: r321R2Id, node: r321R2.schemaNodes[0]! }),
      makeValue('B', 'title', 'Old2', 'saved', { id: 'b2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r321R2Id, node: r321R2.schemaNodes[1]! }),
    ])
    const r321P2 = makePage(r321Ext2Id, r321R3Id, [
      makeValue('C', 'title', 'New1', 'saved', { id: 'c1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r321R3Id, node: r321R3.schemaNodes[0]! }),
      makeValue('C', 'title', 'New2', 'saved', { id: 'c2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r321R3Id, node: r321R3.schemaNodes[0]! }),
      makeValue('C', 'title', 'New3', 'saved', { id: 'c3', recordId: 'rec-3', path: ['records', 2, 'title'], schemaRevisionId: r321R3Id, node: r321R3.schemaNodes[0]! }),
    ])
    const r321Revs = new Map([[r321R1Id, r321R1], [r321R2Id, r321R2], [r321R3Id, r321R3]])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r321B1, r321B2, r321P1, r321P2, r321R1, r321R3],
      [r321B2, r321B1, r321P2, r321P1, r321R3, r321R1],
    ] as const) {
      const proj = batchCompareProjections({
        baseline: bB,
        target: tB,
        pagesMap: new Map([[bP.extractionId, bP], [tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r321Revs,
        docNames: new Map([[r321DocId, 'doc-1']]),
      })
      for (const sideProj of [proj.model, proj.reviewed] as const) {
        expect(sideProj.stats.changedValues).toBe(3)
        expect(sideProj.columns.map((c) => c.fieldId).sort()).toEqual(['A', 'B', 'C'])
        const cells = sideProj.rows[0]!.cells
        expect(cells['A']).toMatchObject({ totalRecords: 2, changedRecords: 2 })
        expect(cells['B']).toMatchObject({ totalRecords: 2, changedRecords: 2 })
        expect(cells['C']).toMatchObject({ totalRecords: 1, changedRecords: 1 })
      }
    }

    // R32-5: Large homogeneous Catalog comparison (1,000 records x 8 scalar fields) must scale
    // linearly rather than running O(n^2) anchored-entry checks.
    const r325SchemaId = '00000000-0000-4000-8000-000000003250'
    const r325RevId = '00000000-0000-4000-8000-000000003251'
    const r325B1Id = '00000000-0000-4000-8000-000000003252'
    const r325B2Id = '00000000-0000-4000-8000-000000003253'
    const r325DocId = '00000000-0000-4000-8000-000000003254'
    const r325Ext1Id = '00000000-0000-4000-8000-000000003255'
    const r325Ext2Id = '00000000-0000-4000-8000-000000003256'
    const r325Nodes = Array.from({ length: 8 }, (_, i) => ({
      id: `f-${i}`,
      name: `field_${i}`,
      type: 'string' as const,
    }))
    const r325Rev: SchemaRevision = { ...makeSchema(r325RevId, 1, r325Nodes), extractionSchemaId: r325SchemaId, recordScope: 'records' }
    const r325B1Base = makeBatch(r325B1Id, r325RevId, 1, [r325DocId], [0])
    const r325B2Base = makeBatch(r325B2Id, r325RevId, 1, [r325DocId], [0])
    const r325B1: BatchExtraction = { ...r325B1Base, extractionSchemaId: r325SchemaId, strategy: 'CATALOG', members: r325B1Base.members.map((m) => ({ ...m, extractionId: r325Ext1Id })) }
    const r325B2: BatchExtraction = { ...r325B2Base, extractionSchemaId: r325SchemaId, strategy: 'CATALOG', members: r325B2Base.members.map((m) => ({ ...m, extractionId: r325Ext2Id })) }
    const r325BaseVals = []
    const r325TargetVals = []
    for (let recIdx = 0; recIdx < 1000; recIdx += 1) {
      for (let fIdx = 0; fIdx < 8; fIdx += 1) {
        const node = r325Nodes[fIdx]!
        r325BaseVals.push(
          makeValue(node.id, node.name, `v-${recIdx}-${fIdx}`, 'saved', {
            id: `b-${recIdx}-${fIdx}`,
            recordId: `rec-${recIdx}`,
            path: ['records', recIdx, node.name],
            schemaRevisionId: r325RevId,
            node,
          }),
        )
        r325TargetVals.push(
          makeValue(node.id, node.name, recIdx === 0 ? `changed-${fIdx}` : `v-${recIdx}-${fIdx}`, 'saved', {
            id: `t-${recIdx}-${fIdx}`,
            recordId: `rec-${recIdx}`,
            path: ['records', recIdx, node.name],
            schemaRevisionId: r325RevId,
            node,
          }),
        )
      }
    }
    const r325Start = performance.now()
    const r325Proj = batchCompareProjections({
      baseline: r325B1,
      target: r325B2,
      pagesMap: new Map([
        [r325Ext1Id, makePage(r325Ext1Id, r325RevId, r325BaseVals)],
        [r325Ext2Id, makePage(r325Ext2Id, r325RevId, r325TargetVals)],
      ]),
      baselineSchema: r325Rev,
      targetSchema: r325Rev,
      revisionsById: new Map([[r325RevId, r325Rev]]),
      docNames: new Map([[r325DocId, 'doc-1']]),
    })
    const r325ElapsedMs = performance.now() - r325Start
    expect(r325Proj.model.stats.changedValues).toBe(8)
    expect(r325ElapsedMs).toBeLessThan(1500)

    // R33-1: Distributing contested `A@r1 -> C@r3` (Doc 1) and `B@r2 -> C@r3` (Doc 2) across two
    // separate shared Catalog documents (with unilateral `C@r3` on Doc 1) must produce identical
    // changed-cell counts (Doc 1 = 3, Doc 2 = 2, total = 5) in BOTH Forward and Swapped directions
    // through projection AND client hydration across both bases.
    const r331B1Id = '00000000-0000-4000-8000-000000003311'
    const r331B2Id = '00000000-0000-4000-8000-000000003312'
    const r331Doc1Id = '00000000-0000-4000-8000-000000003313'
    const r331Doc2Id = '00000000-0000-4000-8000-000000003314'
    const r331E1D1 = '00000000-0000-4000-8000-000000003315'
    const r331E1D2 = '00000000-0000-4000-8000-000000003316'
    const r331E2D1 = '00000000-0000-4000-8000-000000003317'
    const r331E2D2 = '00000000-0000-4000-8000-000000003318'
    const r331B1Base = makeBatch(r331B1Id, r321R1Id, 1, [r331Doc1Id, r331Doc2Id], [0, 0])
    const r331B2Base = makeBatch(r331B2Id, r321R3Id, 3, [r331Doc1Id, r331Doc2Id], [0, 0])
    const r331B1: BatchExtraction = {
      ...r331B1Base,
      extractionSchemaId: r321SchemaId,
      strategy: 'CATALOG',
      members: [
        { ...r331B1Base.members[0]!, extractionId: r331E1D1 },
        { ...r331B1Base.members[1]!, extractionId: r331E1D2 },
      ],
    }
    const r331B2: BatchExtraction = {
      ...r331B2Base,
      extractionSchemaId: r321SchemaId,
      strategy: 'CATALOG',
      members: [
        { ...r331B2Base.members[0]!, extractionId: r331E2D1 },
        { ...r331B2Base.members[1]!, extractionId: r331E2D2 },
      ],
    }
    const r331Pages = new Map([
      [
        r331E1D1,
        makePage(r331E1D1, r321R1Id, [
          makeValue('A', 'title', 'OldD1A', 'saved', { id: 'e1d1a', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r321R1Id, node: r321R1.schemaNodes[0]! }),
          makeValue('B', 'headline', 'OldD1B', 'saved', { id: 'e1d1b', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: r321R1Id, node: r321R1.schemaNodes[1]! }),
        ]),
      ],
      [
        r331E1D2,
        makePage(r331E1D2, r321R2Id, [
          makeValue('A', 'headline', 'OldD2A', 'saved', { id: 'e1d2a', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: r321R2Id, node: r321R2.schemaNodes[0]! }),
          makeValue('B', 'title', 'OldD2B', 'saved', { id: 'e1d2b', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r321R2Id, node: r321R2.schemaNodes[1]! }),
        ]),
      ],
      [
        r331E2D1,
        makePage(r331E2D1, r321R3Id, [
          makeValue('C', 'title', 'NewD1R1', 'saved', { id: 'e2d1r1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r321R3Id, node: r321R3.schemaNodes[0]! }),
          makeValue('C', 'title', 'NewD1R2', 'saved', { id: 'e2d1r2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r321R3Id, node: r321R3.schemaNodes[0]! }),
        ]),
      ],
      [
        r331E2D2,
        makePage(r331E2D2, r321R3Id, [
          makeValue('C', 'title', 'NewD2R1', 'saved', { id: 'e2d2r1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r321R3Id, node: r321R3.schemaNodes[0]! }),
        ]),
      ],
    ])
    for (const [bB, tB, bS, tS] of [
      [r331B1, r331B2, r321R1, r321R3],
      [r331B2, r331B1, r321R3, r321R1],
    ] as const) {
      const proj = batchCompareProjections({
        baseline: bB,
        target: tB,
        pagesMap: r331Pages,
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r321Revs,
        docNames: new Map([[r331Doc1Id, 'doc-1'], [r331Doc2Id, 'doc-2']]),
      })
      const hydrated = await loadBatchComparison(
        { projectContextId: 'proj-1', baseline: bB, target: tB, documentName: (id) => id },
        new AbortController().signal,
        { batchApi: { compareBatchExtractions: async () => proj } },
      )
      for (const res of [hydrated.model, hydrated.reviewed] as const) {
        expect(res.stats.changedValues).toBe(5)
        expect(res.columns.map((c) => c.fieldId).sort()).toEqual(['A', 'B', 'C'])
        const d1 = res.rows.find((r) => r.sourceDocumentId === r331Doc1Id)!
        const d2 = res.rows.find((r) => r.sourceDocumentId === r331Doc2Id)!
        expect(d1.changedCount).toBe(3)
        expect(d2.changedCount).toBe(2)
      }
    }

    // R34-1: Doubly contested 4-field case (`r1: A=title, B=headline`, `r2: A=headline, B=title`,
    // `r3: C=title, D=headline`) across 2 shared Catalog documents (Doc 1: 1 r1 vs 2 r3, Doc 2: 1 r2 vs 1 r3)
    // must produce identical Doc 1 = 4, Doc 2 = 2, total = 6 changed cells and identical column IDs in BOTH directions.
    const r341R3Id = '00000000-0000-4000-8000-000000003413'
    const r341R3: SchemaRevision = {
      ...makeSchema(r341R3Id, 3, [
        { id: 'C', name: 'title', type: 'string' },
        { id: 'D', name: 'headline', type: 'string' },
      ]),
      extractionSchemaId: r321SchemaId,
      recordScope: 'records',
    }
    const r341B2: BatchExtraction = { ...r331B2, schemaRevisionId: r341R3Id }
    const r341Pages = new Map([
      [r331E1D1, r331Pages.get(r331E1D1)!],
      [r331E1D2, r331Pages.get(r331E1D2)!],
      [
        r331E2D1,
        makePage(r331E2D1, r341R3Id, [
          makeValue('C', 'title', 'NewD1R1C', 'saved', { id: 'c1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r341R3Id, node: r341R3.schemaNodes[0]! }),
          makeValue('D', 'headline', 'NewD1R1D', 'saved', { id: 'd1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: r341R3Id, node: r341R3.schemaNodes[1]! }),
          makeValue('C', 'title', 'NewD1R2C', 'saved', { id: 'c2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r341R3Id, node: r341R3.schemaNodes[0]! }),
          makeValue('D', 'headline', 'NewD1R2D', 'saved', { id: 'd2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: r341R3Id, node: r341R3.schemaNodes[1]! }),
        ]),
      ],
      [
        r331E2D2,
        makePage(r331E2D2, r341R3Id, [
          makeValue('C', 'title', 'NewD2R1C', 'saved', { id: 'c3', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r341R3Id, node: r341R3.schemaNodes[0]! }),
          makeValue('D', 'headline', 'NewD2R1D', 'saved', { id: 'd3', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: r341R3Id, node: r341R3.schemaNodes[1]! }),
        ]),
      ],
    ])
    const r341Revs = new Map([[r321R1Id, r321R1], [r321R2Id, r321R2], [r341R3Id, r341R3]])
    for (const [bB, tB, bS, tS] of [
      [r331B1, r341B2, r321R1, r341R3],
      [r341B2, r331B1, r341R3, r321R1],
    ] as const) {
      const proj = batchCompareProjections({
        baseline: bB,
        target: tB,
        pagesMap: r341Pages,
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r341Revs,
        docNames: new Map([[r331Doc1Id, 'doc-1'], [r331Doc2Id, 'doc-2']]),
      })
      const hydrated = await loadBatchComparison(
        { projectContextId: 'proj-1', baseline: bB, target: tB, documentName: (id) => id },
        new AbortController().signal,
        { batchApi: { compareBatchExtractions: async () => proj } },
      )
      for (const res of [hydrated.model, hydrated.reviewed] as const) {
        expect(res.stats.changedValues).toBe(6)
        expect(res.columns.map((c) => c.fieldId).sort()).toEqual(['A::C', 'A::D', 'B::C', 'B::D', 'C', 'D'])
        expect(res.rows.find((r) => r.sourceDocumentId === r331Doc1Id)!.changedCount).toBe(4)
        expect(res.rows.find((r) => r.sourceDocumentId === r331Doc2Id)!.changedCount).toBe(2)
      }
    }

    // R34-2: Single-document Catalog (`r1: A=title, B=headline`, `r2: B=title` [context], `r3: C=title`)
    // with earlier Rec 1 @ r1, earlier Rec 2 @ r2, and 3 later records @ r3 must keep unilateral Rec 3
    // in column `C` (never reverted onto synthetic aligned slot `B`) with 3 changed cells in BOTH directions.
    const r342R2Id = '00000000-0000-4000-8000-000000003422'
    const r342R2: SchemaRevision = {
      ...makeSchema(r342R2Id, 2, [{ id: 'B', name: 'title', type: 'string' }]),
      extractionSchemaId: r321SchemaId,
      recordScope: 'records',
    }
    const r342P1 = makePage(r321Ext1Id, r342R2Id, [
      makeValue('A', 'title', 'Old1A', 'saved', { id: 'p1a', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r321R1Id, node: r321R1.schemaNodes[0]! }),
      makeValue('B', 'headline', 'Old1B', 'saved', { id: 'p1b', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: r321R1Id, node: r321R1.schemaNodes[1]! }),
      makeValue('B', 'title', 'Old2B', 'saved', { id: 'p2b', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r342R2Id, node: r342R2.schemaNodes[0]! }),
    ])
    const r342Revs = new Map([[r321R1Id, r321R1], [r342R2Id, r342R2], [r321R3Id, r321R3]])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r321B1, r321B2, r342P1, r321P2, r321R1, r321R3],
      [r321B2, r321B1, r321P2, r342P1, r321R3, r321R1],
    ] as const) {
      const proj = batchCompareProjections({
        baseline: bB,
        target: tB,
        pagesMap: new Map([[bP.extractionId, bP], [tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r342Revs,
        docNames: new Map([[r321DocId, 'doc-1']]),
      })
      for (const sideProj of [proj.model, proj.reviewed] as const) {
        expect(sideProj.stats.changedValues).toBe(3)
        expect(sideProj.columns.map((c) => c.fieldId).sort()).toEqual(['A', 'B', 'C'])
        expect(sideProj.rows[0]!.cells['A']).toMatchObject({ totalRecords: 1, changedRecords: 1 })
        expect(sideProj.rows[0]!.cells['B']).toMatchObject({ totalRecords: 2, changedRecords: 2 })
        expect(sideProj.rows[0]!.cells['C']).toMatchObject({ totalRecords: 1, changedRecords: 1 })
      }
    }

    // R35-1: Connected ordinary pair (`C <-> D`) sharing an endpoint with a contested pair
    // (`B(contested) <-> D` in `r1:{B:title}, r2:{D:title}, r3:{A:title,D:headline}, r4:{A:title,C:headline}`)
    // must aggregate identically (`changedValues === 2`, 2 columns with identical record counts and
    // contributing field sets) in BOTH Forward and Swapped directions through projection & hydration.
    const r351R1Id = '00000000-0000-4000-8000-000000003511'
    const r351R2Id = '00000000-0000-4000-8000-000000003512'
    const r351R3Id = '00000000-0000-4000-8000-000000003513'
    const r351R4Id = '00000000-0000-4000-8000-000000003514'
    const r351B1Id = '00000000-0000-4000-8000-000000003515'
    const r351B2Id = '00000000-0000-4000-8000-000000003516'
    const r351Ext1Id = '00000000-0000-4000-8000-000000003517'
    const r351Ext2Id = '00000000-0000-4000-8000-000000003518'
    const r351R1: SchemaRevision = { ...makeSchema(r351R1Id, 1, [{ id: 'B', name: 'title', type: 'string' }]), extractionSchemaId: r321SchemaId, recordScope: 'records' }
    const r351R2: SchemaRevision = { ...makeSchema(r351R2Id, 2, [{ id: 'D', name: 'title', type: 'string' }]), extractionSchemaId: r321SchemaId, recordScope: 'records' }
    const r351R3: SchemaRevision = {
      ...makeSchema(r351R3Id, 3, [
        { id: 'A', name: 'title', type: 'string' },
        { id: 'D', name: 'headline', type: 'string' },
      ]),
      extractionSchemaId: r321SchemaId,
      recordScope: 'records',
    }
    const r351R4: SchemaRevision = {
      ...makeSchema(r351R4Id, 4, [
        { id: 'A', name: 'title', type: 'string' },
        { id: 'C', name: 'headline', type: 'string' },
      ]),
      extractionSchemaId: r321SchemaId,
      recordScope: 'records',
    }
    const r351B1Base = makeBatch(r351B1Id, r351R1Id, 1, [r321DocId], [0])
    const r351B2Base = makeBatch(r351B2Id, r351R2Id, 2, [r321DocId], [0])
    const r351B1: BatchExtraction = { ...r351B1Base, extractionSchemaId: r321SchemaId, strategy: 'CATALOG', members: r351B1Base.members.map((m) => ({ ...m, extractionId: r351Ext1Id })) }
    const r351B2: BatchExtraction = { ...r351B2Base, extractionSchemaId: r321SchemaId, strategy: 'CATALOG', members: r351B2Base.members.map((m) => ({ ...m, extractionId: r351Ext2Id })) }
    const r351P1 = makePage(r351Ext1Id, r351R4Id, [
      makeValue('B', 'title', 'E1-B', 'saved', { id: 'r351-e1b', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r351R1Id, node: r351R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'E2-A', 'saved', { id: 'r351-e2a', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r351R4Id, node: r351R4.schemaNodes[0]! }),
      makeValue('C', 'headline', 'E2-C', 'saved', { id: 'r351-e2c', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: r351R4Id, node: r351R4.schemaNodes[1]! }),
    ])
    const r351P2 = makePage(r351Ext2Id, r351R3Id, [
      makeValue('D', 'title', 'L1-D', 'saved', { id: 'r351-l1d', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r351R2Id, node: r351R2.schemaNodes[0]! }),
      makeValue('A', 'title', 'L2-A', 'saved', { id: 'r351-l2a', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r351R3Id, node: r351R3.schemaNodes[0]! }),
      makeValue('D', 'headline', 'L2-D', 'saved', { id: 'r351-l2d', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: r351R3Id, node: r351R3.schemaNodes[1]! }),
    ])
    const r351Revs = new Map([[r351R1Id, r351R1], [r351R2Id, r351R2], [r351R3Id, r351R3], [r351R4Id, r351R4]])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r351B1, r351B2, r351P1, r351P2, r351R1, r351R2],
      [r351B2, r351B1, r351P2, r351P1, r351R2, r351R1],
    ] as const) {
      const proj = batchCompareProjections({
        baseline: bB,
        target: tB,
        pagesMap: new Map([[bP.extractionId, bP], [tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r351Revs,
        docNames: new Map([[r321DocId, 'doc-1']]),
      })
      const hydrated = await loadBatchComparison(
        { projectContextId: 'proj-1', baseline: bB, target: tB, documentName: (id) => id },
        new AbortController().signal,
        { batchApi: { compareBatchExtractions: async () => proj } },
      )
      for (const res of [hydrated.model, hydrated.reviewed] as const) {
        expect(res.stats.changedValues).toBe(2)
        expect(res.columns).toHaveLength(2)
        const cellSummaries = [...res.rows[0]!.cells.values()]
          .map((c) => ({
            totalRecords: c.totalRecords,
            changedRecords: c.changedRecords,
            ids: [...new Set([...(c.baselineFieldIds ?? []), ...(c.targetFieldIds ?? [])])].sort(),
          }))
          .sort((a, b) => a.totalRecords - b.totalRecords)
        expect(cellSummaries).toEqual([
          { totalRecords: 1, changedRecords: 1, ids: ['A'] },
          { totalRecords: 2, changedRecords: 2, ids: ['B', 'C', 'D'] },
        ])
      }
    }

    // R36-1: Unilateral contested `C` (`R1:{A:headline}, R2:{A:headline,B:title}, R3:{C:title}, R4:{A:title}`)
    // must keep its sole actual producing field ID `C` instead of falling back to synthetic slot `B`,
    // producing identical 3 cells (`A`, `B`, `C`) and `changedValues === 3` in BOTH directions.
    const r361R1Id = '00000000-0000-4000-8000-000000003611'
    const r361R2Id = '00000000-0000-4000-8000-000000003612'
    const r361R3Id = '00000000-0000-4000-8000-000000003613'
    const r361R4Id = '00000000-0000-4000-8000-000000003614'
    const r361B1Id = '00000000-0000-4000-8000-000000003615'
    const r361B2Id = '00000000-0000-4000-8000-000000003616'
    const r361Ext1Id = '00000000-0000-4000-8000-000000003617'
    const r361Ext2Id = '00000000-0000-4000-8000-000000003618'
    const r361R1: SchemaRevision = { ...makeSchema(r361R1Id, 1, [{ id: 'A', name: 'headline', type: 'string' }]), extractionSchemaId: r321SchemaId, recordScope: 'records' }
    const r361R2: SchemaRevision = {
      ...makeSchema(r361R2Id, 2, [
        { id: 'A', name: 'headline', type: 'string' },
        { id: 'B', name: 'title', type: 'string' },
      ]),
      extractionSchemaId: r321SchemaId,
      recordScope: 'records',
    }
    const r361R3: SchemaRevision = { ...makeSchema(r361R3Id, 3, [{ id: 'C', name: 'title', type: 'string' }]), extractionSchemaId: r321SchemaId, recordScope: 'records' }
    const r361R4: SchemaRevision = { ...makeSchema(r361R4Id, 4, [{ id: 'A', name: 'title', type: 'string' }]), extractionSchemaId: r321SchemaId, recordScope: 'records' }
    const r361B1Base = makeBatch(r361B1Id, r361R1Id, 1, [r321DocId], [0])
    const r361B2Base = makeBatch(r361B2Id, r361R3Id, 3, [r321DocId], [0])
    const r361B1: BatchExtraction = { ...r361B1Base, extractionSchemaId: r321SchemaId, strategy: 'CATALOG', members: r361B1Base.members.map((m) => ({ ...m, extractionId: r361Ext1Id })) }
    const r361B2: BatchExtraction = { ...r361B2Base, extractionSchemaId: r321SchemaId, strategy: 'CATALOG', members: r361B2Base.members.map((m) => ({ ...m, extractionId: r361Ext2Id })) }
    const r361P1 = makePage(r361Ext1Id, r361R2Id, [
      makeValue('A', 'headline', 'E1-A', 'saved', { id: 'r361-e1a', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: r361R1Id, node: r361R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'E2-A', 'saved', { id: 'r361-e2a', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: r361R2Id, node: r361R2.schemaNodes[0]! }),
      makeValue('B', 'title', 'E2-B', 'saved', { id: 'r361-e2b', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r361R2Id, node: r361R2.schemaNodes[1]! }),
    ])
    const r361P2 = makePage(r361Ext2Id, r361R4Id, [
      makeValue('C', 'title', 'L1-C', 'saved', { id: 'r361-l1c', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: r361R3Id, node: r361R3.schemaNodes[0]! }),
      makeValue('A', 'title', 'L2-A', 'saved', { id: 'r361-l2a', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: r361R4Id, node: r361R4.schemaNodes[0]! }),
    ])
    const r361Revs = new Map([[r361R1Id, r361R1], [r361R2Id, r361R2], [r361R3Id, r361R3], [r361R4Id, r361R4]])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r361B1, r361B2, r361P1, r361P2, r361R1, r361R3],
      [r361B2, r361B1, r361P2, r361P1, r361R3, r361R1],
    ] as const) {
      const proj = batchCompareProjections({
        baseline: bB,
        target: tB,
        pagesMap: new Map([[bP.extractionId, bP], [tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r361Revs,
        docNames: new Map([[r321DocId, 'doc-1']]),
      })
      const hydrated = await loadBatchComparison(
        { projectContextId: 'proj-1', baseline: bB, target: tB, documentName: (id) => id },
        new AbortController().signal,
        { batchApi: { compareBatchExtractions: async () => proj } },
      )
      for (const res of [hydrated.model, hydrated.reviewed] as const) {
        expect(res.stats.changedValues).toBe(3)
        expect(res.columns.map((c) => c.fieldId).sort()).toEqual(['A', 'B', 'C'])
        const cellPartitions = [...res.rows[0]!.cells.values()]
          .map((c) => ({
            totalRecords: c.totalRecords,
            ids: [...new Set([...(c.baselineFieldIds ?? []), ...(c.targetFieldIds ?? [])])].sort(),
          }))
          .sort((a, b) => a.ids.join(',').localeCompare(b.ids.join(',')))
        expect(cellPartitions).toEqual([
          { totalRecords: 2, ids: ['A'] },
          { totalRecords: 1, ids: ['B'] },
          { totalRecords: 1, ids: ['C'] },
        ])
      }
    }
  })

  it('guarantees Forward/Swapped symmetry by construction across multi-doc, contested, and multi-hop conflict topologies', () => {
    const normalizePartition = (res: ReturnType<typeof diffBatchExtractions>) => ({
      columnCount: res.columns.length,
      changedValues: res.stats.changedValues,
      changedDocs: res.stats.changedDocs,
      docs: res.rows
        .filter((r) => r.alignment === 'shared')
        .map((r) => ({
          docId: r.sourceDocumentId,
          changedCount: r.changedCount,
          cells: [...r.cells.values()]
            .map((c) => ({
              totalRecords: c.totalRecords,
              changedRecords: c.changedRecords,
              unreadableRecords: c.unreadableRecords ?? 0,
              ids: [...new Set([...(c.baselineFieldIds ?? []), ...(c.targetFieldIds ?? [])])].sort(),
            }))
            .sort((a, b) => a.ids.join(',').localeCompare(b.ids.join(',')) || a.totalRecords - b.totalRecords),
        }))
        .sort((a, b) => a.docId.localeCompare(b.docId)),
    })

    const expectSwapSymmetric = (
      b1: BatchExtraction,
      b2: BatchExtraction,
      p1: Map<string, DurablePage>,
      p2: Map<string, DurablePage>,
      s1: SchemaRevision | null,
      s2: SchemaRevision | null,
      revs: Map<string, SchemaRevision>,
    ) => {
      const fwd = diffBatchExtractions({
        baseline: b1,
        target: b2,
        baselinePages: p1,
        targetPages: p2,
        baselineSchema: s1,
        targetSchema: s2,
        revisionsById: revs,
        documentName: (id) => id,
      })
      const rev = diffBatchExtractions({
        baseline: b2,
        target: b1,
        baselinePages: p2,
        targetPages: p1,
        baselineSchema: s2,
        targetSchema: s1,
        revisionsById: revs,
        documentName: (id) => id,
      })
      expect(normalizePartition(fwd)).toEqual(normalizePartition(rev))
      return { fwd, rev }
    }

    // 1. Multi-doc fan-out (R4-3 topology): idA <-> idB on doc-2, idA <-> idC on doc-3, unilateral idA on doc-1.
    const rA = makeSchema('sym-ra', 1, [{ id: 'idA', name: 'title', type: 'string' }])
    const rN = makeSchema('sym-rn', 2, [{ id: 'idN', name: 'note', type: 'string' }])
    const rB = makeSchema('sym-rb', 3, [{ id: 'idB', name: 'title', type: 'string' }])
    const rC = makeSchema('sym-rc', 4, [{ id: 'idC', name: 'title', type: 'string' }])
    const { fwd: r43Sym } = expectSwapSymmetric(
      makeBatch('sym43-b1', 'sym-ra', 1, ['doc-1', 'doc-2', 'doc-3'], [0, 0, 0]),
      makeBatch('sym43-b2', 'sym-rn', 2, ['doc-1', 'doc-2', 'doc-3'], [0, 0, 0]),
      new Map([
        ['sym43-b1-doc-1', makePage('sym43-b1-doc-1', 'sym-ra', [makeValue('idA', 'title', 'One', 'saved', { schemaRevisionId: 'sym-ra', node: rA.schemaNodes[0]! })])],
        ['sym43-b1-doc-2', makePage('sym43-b1-doc-2', 'sym-ra', [makeValue('idA', 'title', 'Two', 'saved', { schemaRevisionId: 'sym-ra', node: rA.schemaNodes[0]! })])],
        ['sym43-b1-doc-3', makePage('sym43-b1-doc-3', 'sym-ra', [makeValue('idA', 'title', 'Three', 'saved', { schemaRevisionId: 'sym-ra', node: rA.schemaNodes[0]! })])],
      ]),
      new Map([
        ['sym43-b2-doc-1', makePage('sym43-b2-doc-1', 'sym-rn', [makeValue('idN', 'note', 'Note', 'saved', { schemaRevisionId: 'sym-rn', node: rN.schemaNodes[0]! })])],
        ['sym43-b2-doc-2', makePage('sym43-b2-doc-2', 'sym-rb', [makeValue('idB', 'title', 'Two', 'saved', { schemaRevisionId: 'sym-rb', node: rB.schemaNodes[0]! })])],
        ['sym43-b2-doc-3', makePage('sym43-b2-doc-3', 'sym-rc', [makeValue('idC', 'title', 'Three', 'saved', { schemaRevisionId: 'sym-rc', node: rC.schemaNodes[0]! })])],
      ]),
      rA,
      rN,
      new Map([['sym-ra', rA], ['sym-rn', rN], ['sym-rb', rB], ['sym-rc', rC]]),
    )
    expect(r43Sym.columns).toHaveLength(2)

    // 2. Multi-doc reparented alias fan-in/fan-out (R13-3 topology) is now swap-symmetric too!
    const r13R1 = { ...makeSchema('sym13-r1', 1, [{ id: 'A', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const r13R2 = {
      ...makeSchema('sym13-r2', 2, [
        { id: 'C', name: 'title', type: 'string' },
        { id: 'f-book', name: 'book', type: 'object', children: [{ id: 'A', name: 'title', type: 'string' }] },
      ]),
      recordScope: 'records' as const,
    }
    const r13RT = { ...makeSchema('sym13-rt', 3, [{ id: 'B', name: 'title', type: 'string' }]), recordScope: 'records' as const }
    const { fwd: r13Sym } = expectSwapSymmetric(
      { ...makeBatch('sym13-b1', 'sym13-r1', 1, ['doc-1', 'doc-2'], [0, 0]), strategy: 'CATALOG' },
      { ...makeBatch('sym13-b2', 'sym13-rt', 3, ['doc-1', 'doc-2'], [0, 0]), strategy: 'CATALOG' },
      new Map([
        ['sym13-b1-doc-1', makePage('sym13-b1-doc-1', 'sym13-r1', [makeValue('A', 'title', 'One', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'sym13-r1', node: r13R1.schemaNodes[0]! })])],
        [
          'sym13-b1-doc-2',
          makePage('sym13-b1-doc-2', 'sym13-r2', [
            makeValue('C', 'title', 'Two', 'saved', { id: 'c1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'sym13-r2', node: r13R2.schemaNodes[0]! }),
            makeValue('f-book', 'book', { title: 'Sub' }, 'saved', { id: 'c2', recordId: 'r1', path: ['records', 0, 'book'], schemaRevisionId: 'sym13-r2', node: r13R2.schemaNodes[1]! }),
          ]),
        ],
      ]),
      new Map([
        ['sym13-b2-doc-1', makePage('sym13-b2-doc-1', 'sym13-rt', [makeValue('B', 'title', 'One', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'sym13-rt', node: r13RT.schemaNodes[0]! })])],
        ['sym13-b2-doc-2', makePage('sym13-b2-doc-2', 'sym13-rt', [makeValue('B', 'title', 'Two', 'saved', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'sym13-rt', node: r13RT.schemaNodes[0]! })])],
      ]),
      r13R1,
      r13RT,
      new Map([['sym13-r1', r13R1], ['sym13-r2', r13R2], ['sym13-rt', r13RT]]),
    )
    expect(r13Sym.columns).toHaveLength(2)

    // 3. Multi-hop conflict chain (`A -- X -- Y -- B` across 3 docs where `A` and `B` coexist in `rCoex`,
    // so neither `X` nor `Y` is 1-hop contested yet the component contains forbidden pair `{A, B}`):
    // must resolve symmetrically with ZERO cells mixing `A` and `B`.
    const mhR1 = { ...makeSchema('mh-r1', 1, [{ id: 'A', name: 'k1', type: 'string' }]), recordScope: 'records' as const }
    const mhR2 = { ...makeSchema('mh-r2', 2, [{ id: 'X', name: 'k1', type: 'string' }]), recordScope: 'records' as const }
    const mhR3 = { ...makeSchema('mh-r3', 3, [{ id: 'X', name: 'k2', type: 'string' }]), recordScope: 'records' as const }
    const mhR4 = { ...makeSchema('mh-r4', 4, [{ id: 'Y', name: 'k2', type: 'string' }]), recordScope: 'records' as const }
    const mhR5 = { ...makeSchema('mh-r5', 5, [{ id: 'Y', name: 'k3', type: 'string' }]), recordScope: 'records' as const }
    const mhR6 = { ...makeSchema('mh-r6', 6, [{ id: 'B', name: 'k3', type: 'string' }]), recordScope: 'records' as const }
    const mhRCoex = {
      ...makeSchema('mh-rcoex', 7, [
        { id: 'A', name: 'alpha', type: 'string' },
        { id: 'B', name: 'beta', type: 'string' },
      ]),
      recordScope: 'records' as const,
    }
    const { fwd: mhFwd } = expectSwapSymmetric(
      { ...makeBatch('mh-b1', 'mh-rcoex', 7, ['doc-1', 'doc-2', 'doc-3', 'doc-4'], [0, 0, 0, 0]), strategy: 'CATALOG' },
      { ...makeBatch('mh-b2', 'mh-rcoex', 7, ['doc-1', 'doc-2', 'doc-3', 'doc-4'], [0, 0, 0, 0]), strategy: 'CATALOG' },
      new Map([
        ['mh-b1-doc-1', makePage('mh-b1-doc-1', 'mh-r1', [makeValue('A', 'k1', 'v1', 'saved', { recordId: 'r1', path: ['records', 0, 'k1'], schemaRevisionId: 'mh-r1', node: mhR1.schemaNodes[0]! })])],
        ['mh-b1-doc-2', makePage('mh-b1-doc-2', 'mh-r3', [makeValue('X', 'k2', 'v2', 'saved', { recordId: 'r1', path: ['records', 0, 'k2'], schemaRevisionId: 'mh-r3', node: mhR3.schemaNodes[0]! })])],
        ['mh-b1-doc-3', makePage('mh-b1-doc-3', 'mh-r5', [makeValue('Y', 'k3', 'v3', 'saved', { recordId: 'r1', path: ['records', 0, 'k3'], schemaRevisionId: 'mh-r5', node: mhR5.schemaNodes[0]! })])],
        [
          'mh-b1-doc-4',
          makePage('mh-b1-doc-4', 'mh-rcoex', [
            makeValue('A', 'alpha', 'a4', 'saved', { id: 'a4', recordId: 'r1', path: ['records', 0, 'alpha'], schemaRevisionId: 'mh-rcoex', node: mhRCoex.schemaNodes[0]! }),
            makeValue('B', 'beta', 'b4', 'saved', { id: 'b4', recordId: 'r1', path: ['records', 0, 'beta'], schemaRevisionId: 'mh-rcoex', node: mhRCoex.schemaNodes[1]! }),
          ]),
        ],
      ]),
      new Map([
        ['mh-b2-doc-1', makePage('mh-b2-doc-1', 'mh-r2', [makeValue('X', 'k1', 'v1b', 'saved', { recordId: 'r1', path: ['records', 0, 'k1'], schemaRevisionId: 'mh-r2', node: mhR2.schemaNodes[0]! })])],
        ['mh-b2-doc-2', makePage('mh-b2-doc-2', 'mh-r4', [makeValue('Y', 'k2', 'v2b', 'saved', { recordId: 'r1', path: ['records', 0, 'k2'], schemaRevisionId: 'mh-r4', node: mhR4.schemaNodes[0]! })])],
        ['mh-b2-doc-3', makePage('mh-b2-doc-3', 'mh-r6', [makeValue('B', 'k3', 'v3b', 'saved', { recordId: 'r1', path: ['records', 0, 'k3'], schemaRevisionId: 'mh-r6', node: mhR6.schemaNodes[0]! })])],
        [
          'mh-b2-doc-4',
          makePage('mh-b2-doc-4', 'mh-rcoex', [
            makeValue('A', 'alpha', 'a4', 'saved', { id: 'a4t', recordId: 'r1', path: ['records', 0, 'alpha'], schemaRevisionId: 'mh-rcoex', node: mhRCoex.schemaNodes[0]! }),
            makeValue('B', 'beta', 'b4', 'saved', { id: 'b4t', recordId: 'r1', path: ['records', 0, 'beta'], schemaRevisionId: 'mh-rcoex', node: mhRCoex.schemaNodes[1]! }),
          ]),
        ],
      ]),
      mhRCoex,
      mhRCoex,
      new Map([
        ['mh-r1', mhR1],
        ['mh-r2', mhR2],
        ['mh-r3', mhR3],
        ['mh-r4', mhR4],
        ['mh-r5', mhR5],
        ['mh-r6', mhR6],
        ['mh-rcoex', mhRCoex],
      ]),
    )
    for (const row of mhFwd.rows) {
      for (const cell of row.cells.values()) {
        const ids = new Set([...(cell.baselineFieldIds ?? []), ...(cell.targetFieldIds ?? [])])
        expect(ids.has('A') && ids.has('B')).toBe(false)
      }
    }
  })
})
