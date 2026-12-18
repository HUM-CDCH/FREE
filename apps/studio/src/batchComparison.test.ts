import { describe, expect, it } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { BatchExtraction } from '../shared/batchExtraction.contract'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import { comparisonExtractionIds } from '../shared/batchCompareProjections'
import { diffBatchExtractions } from './batchComparison'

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

    expect(result.stats).toEqual({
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
})
