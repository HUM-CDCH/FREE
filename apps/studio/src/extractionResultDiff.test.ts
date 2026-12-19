import { describe, expect, it } from 'vitest'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import {
  collectReferencedRevisionIds,
  computeTextDiffSegments,
  diffExtractionResults,
  filterComparedRows,
  producingRevisionIdsForPage,
} from './extractionResultDiff'
import { RETIRED_NATIVE_PLACEHOLDER } from 'extraction/value-disagreement'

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
    schemaRevisionId: '',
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

    // Even when schema revisions are null, name fallback still pairs 'title' cleanly,
    // without claiming template removal/addition or certifying same-template equivalence.
    const noSchemaDiff = diffExtractionResults({
      baselinePage: page1,
      targetPage: page2,
      strategy: 'ARTICLE',
    })
    expect(noSchemaDiff.records[0]!.rows.map((r) => [r.fieldName, r.status, r.cause])).toEqual([
      ['title', 'unchanged', 'unknown'],
      ['old_header', 'lost', 'unknown'],
      ['new_header', 'newly-found', 'unknown'],
      ['author', 'changed', 'unknown'],
    ])
    expect(noSchemaDiff.stats.sameTemplateDrift).toBe(0)
    expect(noSchemaDiff.stats.unknownRelation).toBe(4)
  })

  it('aligns Catalog records without recordIdentity by anchor overlap, page overlap, then order', () => {
    const schema = makeSchema('rev-1', 1, 'records', [
      { id: 'f-title', name: 'title', type: 'string' },
      { id: 'f-year', name: 'year', type: 'string' },
    ])

    // 1) Reordered records with different recordIds matched by shared evidenceAnchorId
    const anchorPageA = makePage('ext-a', 'rev-1', [
      makeValue('f-title', 'title', 'First record', {
        recordId: 'rec-a0',
        path: ['records', 0, 'title'],
        links: [{ resultPath: ['records', 0, 'title'], evidenceAnchorId: 'a_p2_s1', precision: 'segment', verbatim: true }],
      }),
      makeValue('f-title', 'title', 'Second record', {
        recordId: 'rec-a1',
        path: ['records', 1, 'title'],
        links: [{ resultPath: ['records', 1, 'title'], evidenceAnchorId: 'a_p5_s1', precision: 'segment', verbatim: true }],
      }),
    ])
    const anchorPageB = makePage('ext-b', 'rev-1', [
      makeValue('f-title', 'title', 'Second record revised', {
        recordId: 'rec-b0',
        path: ['records', 0, 'title'],
        links: [{ resultPath: ['records', 0, 'title'], evidenceAnchorId: 'a_p5_s1', precision: 'segment', verbatim: true }],
      }),
      makeValue('f-title', 'title', 'First record', {
        recordId: 'rec-b1',
        path: ['records', 1, 'title'],
        links: [{ resultPath: ['records', 1, 'title'], evidenceAnchorId: 'a_p2_s1', precision: 'segment', verbatim: true }],
      }),
    ])
    const anchorDiff = diffExtractionResults({
      baselinePage: anchorPageA,
      targetPage: anchorPageB,
      baselineSchema: schema,
      targetSchema: schema,
      strategy: 'CATALOG',
    })
    expect(anchorDiff.stats.recordsMatched).toBe(2)
    expect(anchorDiff.records[0]?.matchReason).toBe('evidence')
    expect(anchorDiff.records[0]?.rows[0]?.baseline.activeText).toBe('Second record')
    expect(anchorDiff.records[0]?.rows[0]?.target.activeText).toBe('Second record revised')
    expect(anchorDiff.records[1]?.matchReason).toBe('evidence')
    expect(anchorDiff.records[1]?.rows[0]?.status).toBe('unchanged')

    // 2) Different anchorIds on same page matched via page overlap
    const pageOverlapA = makePage('ext-pa', 'rev-1', [
      makeValue('f-title', 'title', 'Alpha', {
        recordId: 'rec-pa0',
        path: ['records', 0, 'title'],
        links: [{ resultPath: ['records', 0, 'title'], evidenceAnchorId: 'anc-a-p3', precision: 'segment', verbatim: true, location: { textSpans: [{ segment: 'p3_s1', start: 0, end: 5 }], raw: 'Alpha' } }],
      }),
    ])
    const pageOverlapB = makePage('ext-pb', 'rev-1', [
      makeValue('f-title', 'title', 'Alpha edited', {
        recordId: 'rec-pb0',
        path: ['records', 0, 'title'],
        links: [{ resultPath: ['records', 0, 'title'], evidenceAnchorId: 'anc-b-p3', precision: 'segment', verbatim: true, location: { textSpans: [{ segment: 'p3_s4', start: 0, end: 12 }], raw: 'Alpha edited' } }],
      }),
    ])
    const pageDiff = diffExtractionResults({
      baselinePage: pageOverlapA,
      targetPage: pageOverlapB,
      baselineSchema: schema,
      targetSchema: schema,
      strategy: 'CATALOG',
    })
    expect(pageDiff.records[0]?.matchReason).toBe('evidence')
    expect(pageDiff.records[0]?.alignment).toBe('matched')

    // 3) Ungrounded records matched deterministically by order; extra record stays only-in-target
    const orderA = makePage('ext-oa', 'rev-1', [
      makeValue('f-title', 'title', 'Entry A', { recordId: 'rec-oa0', path: ['records', 0, 'title'], links: [] }),
    ])
    const orderB = makePage('ext-ob', 'rev-1', [
      makeValue('f-title', 'title', 'Entry A updated', { recordId: 'rec-ob0', path: ['records', 0, 'title'], links: [] }),
      makeValue('f-title', 'title', 'Entry B new', { recordId: 'rec-ob1', path: ['records', 1, 'title'], links: [] }),
    ])
    const orderDiff = diffExtractionResults({
      baselinePage: orderA,
      targetPage: orderB,
      baselineSchema: schema,
      targetSchema: schema,
      strategy: 'CATALOG',
    })
    expect(orderDiff.records.map((r) => [r.alignment, r.matchReason])).toEqual([
      ['matched', 'order'],
      ['only-in-target', null],
    ])

    // 4) Across different Source Representation generations, identical anchor/page IDs do NOT match by evidence
    const crossGenDiff = diffExtractionResults({
      baselinePage: anchorPageA,
      targetPage: anchorPageB,
      baselineSchema: schema,
      targetSchema: schema,
      strategy: 'CATALOG',
      sameSourceGeneration: false,
    })
    expect(crossGenDiff.records.map((r) => r.matchReason)).toEqual(['order', 'order'])
    expect(crossGenDiff.records[0]?.rows[0]?.baseline.activeText).toBe('First record')
    expect(crossGenDiff.records[0]?.rows[0]?.target.activeText).toBe('Second record revised')
    expect(crossGenDiff.records[0]?.rows[0]?.sameEvidenceAnchor).toBe(false)
  })

  it('builds composite entries for objects/arrays and extracts disagreement places', () => {
    const objectNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [
        { id: 'c-place', name: 'city', type: 'string' },
        { id: 'c-year', name: 'year', type: 'string' },
        { id: 'c-printer', name: 'printer', type: 'string' },
      ],
    }
    const listNode: SchemaNode = {
      id: 'f-tags',
      name: 'keywords',
      type: 'array',
      itemType: 'string',
    }
    const contestedNode: SchemaNode = {
      id: 'f-scribe',
      name: 'scribe',
      type: 'string',
    }
    const schema = makeSchema('rev-1', 1, 'document', [objectNode, listNode, contestedNode])

    const pageA = makePage('ext-a', 'rev-1', [
      makeValue('f-pub', 'publication', { city: 'Milano', year: '1842' }, { node: objectNode }),
      makeValue('f-tags', 'keywords', ['codex', 'chart'], { node: listNode }),
      makeValue('f-scribe', 'scribe', null, {
        node: contestedNode,
        disagreement: [
          {
            path: [],
            alternatives: [
              { value: 'G. Rossi', segments: ['p2_s1'] },
              { value: 'Giovanni Rossi', segments: ['p4_s2', 'p4_s3'] },
            ],
          },
        ],
      }),
    ])
    const pageB = makePage('ext-b', 'rev-1', [
      makeValue('f-pub', 'publication', { city: 'Milano', year: '1843', printer: 'Tip. Regia' }, { node: objectNode }),
      makeValue('f-tags', 'keywords', ['codex', 'manuscript', 'chart'], { node: listNode }),
      makeValue('f-scribe', 'scribe', 'Giovanni Rossi', { node: contestedNode }),
    ])

    const diff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      baselineSchema: schema,
      targetSchema: schema,
      strategy: 'ARTICLE',
    })
    const rows = diff.records[0]!.rows

    const pubRow = rows.find((r) => r.fieldId === 'f-pub')
    expect(pubRow?.compositeEntries).toEqual([
      { key: 'obj:city', label: 'city', status: 'unchanged', baselineText: 'Milano', targetText: 'Milano', inlineSegments: null },
      {
        key: 'obj:year',
        label: 'year',
        status: 'changed',
        baselineText: '1842',
        targetText: '1843',
        inlineSegments: [
          { kind: 'same', text: '184' },
          { kind: 'removed', text: '2' },
          { kind: 'added', text: '3' },
        ],
      },
      { key: 'obj:printer', label: 'printer', status: 'added', baselineText: null, targetText: 'Tip. Regia', inlineSegments: null },
    ])

    const tagsRow = rows.find((r) => r.fieldId === 'f-tags')
    expect(tagsRow?.compositeEntries).toEqual([
      { key: 'arr:1', label: '#1', status: 'unchanged', baselineText: 'codex', targetText: 'codex', inlineSegments: null },
      { key: 'arr:2', label: '#2', status: 'added', baselineText: null, targetText: 'manuscript', inlineSegments: null },
      { key: 'arr:3', label: '#3', status: 'unchanged', baselineText: 'chart', targetText: 'chart', inlineSegments: null },
    ])

    const scribeRow = rows.find((r) => r.fieldId === 'f-scribe')
    expect(scribeRow?.baseline.disagreementPlaces).toEqual([
      {
        part: '',
        alternatives: [
          { text: 'G. Rossi', pages: 'p. 2' },
          { text: 'Giovanni Rossi', pages: 'p. 4' },
        ],
      },
    ])
  })

  it('classifies mixed-revision cuts per producing value (Title@r1 retained, Year@r2 reprocessed) in both batch and document scenarios', () => {
    const r1 = makeSchema('rev-1', 1, 'document', [
      { id: 'f-title', name: 'title', type: 'string', description: 'Title v1' },
      { id: 'f-year', name: 'year', type: 'integer', description: 'Year v1' },
    ])
    const r2 = makeSchema('rev-2', 2, 'document', [
      { id: 'f-title', name: 'title', type: 'string', description: 'Title v2 (edited)' },
      { id: 'f-year', name: 'year', type: 'integer', description: 'Year v2 (edited)' },
    ])
    const revisionsById = new Map([
      ['rev-1', r1],
      ['rev-2', r2],
    ])

    const baselinePage = makePage('ext-1', 'rev-1', [
      makeValue('f-title', 'title', 'Catalogo', { selectionId: 'sel-a', schemaRevisionId: 'rev-1' }),
      makeValue('f-year', 'year', 1901, { selectionId: 'sel-a', schemaRevisionId: 'rev-1' }),
    ])
    // Target snapshot context is r2 (or batch pin r1), Title retained from r1, Year reprocessed under r2.
    const targetPageSameValue = makePage('ext-2', 'rev-2', [
      makeValue('f-title', 'title', 'Catalogo', { selectionId: 'sel-a', schemaRevisionId: 'rev-1' }),
      makeValue('f-year', 'year', 1901, { selectionId: 'sel-b', schemaRevisionId: 'rev-2' }),
    ])

    const diff = diffExtractionResults({
      baselinePage,
      targetPage: targetPageSameValue,
      revisionsById,
      baselineContextRevisionId: 'rev-1',
      targetContextRevisionId: 'rev-1', // Batch pin stays r1 while target holds r1 + r2 values!
      strategy: 'ARTICLE',
    })

    expect(diff.producingRevisions).toEqual({ baseline: ['rev-1'], target: ['rev-1', 'rev-2'] })
    const rows = new Map(diff.records[0]!.rows.map((r) => [r.fieldId, r]))
    // Title was retained at r1 -> r1 so r2's edit to Title must NOT be attributed to it.
    expect(rows.get('f-title')?.status).toBe('unchanged')
    expect(rows.get('f-title')?.templateRelation).toBe('same-definition')
    expect(rows.get('f-title')?.fieldRelation).toBe('same-definition')
    expect(rows.get('f-title')?.cause).toBe('same-template')
    // Year was reprocessed at r2 so its producing definition differs even with unchanged value 1901.
    expect(rows.get('f-year')?.status).toBe('unchanged')
    expect(rows.get('f-year')?.templateRelation).toBe('different-definition')
    expect(rows.get('f-year')?.fieldRelation).toBe('different-definition')
    expect(rows.get('f-year')?.cause).toBe('template-edited')
    expect(diff.stats.changed).toBe(0)
    expect(diff.stats.definitionOnlyDiff).toBe(1)

    // With Year changed to 1902, it must report both value change and template edit (never sameTemplateDrift).
    const targetPageChanged = makePage('ext-2', 'rev-2', [
      makeValue('f-title', 'title', 'Catalogo', { selectionId: 'sel-a', schemaRevisionId: 'rev-1' }),
      makeValue('f-year', 'year', 1902, { selectionId: 'sel-b', schemaRevisionId: 'rev-2' }),
    ])
    const changedDiff = diffExtractionResults({
      baselinePage,
      targetPage: targetPageChanged,
      revisionsById,
      baselineContextRevisionId: 'rev-1',
      targetContextRevisionId: 'rev-1',
      strategy: 'ARTICLE',
    })
    expect(changedDiff.records[0]!.rows.find((r) => r.fieldId === 'f-year')?.status).toBe('changed')
    expect(changedDiff.records[0]!.rows.find((r) => r.fieldId === 'f-year')?.cause).toBe('template-edited')
    expect(changedDiff.stats.sameTemplateDrift).toBe(0)
  })

  it('distinguishes recordDescription-only change from field change and preserves field names from producing nodes', () => {
    const r1 = makeSchema('rev-1', 1, 'document', [
      { id: 'f-title', name: 'old_title', type: 'string' },
    ])
    const r2: SchemaRevision = {
      ...makeSchema('rev-2', 2, 'document', [
        { id: 'f-title', name: 'old_title', type: 'string' },
      ]),
      recordDescription: 'Updated global record instructions',
    }
    const pageA = makePage('ext-a', 'rev-1', [
      makeValue('f-title', 'old_title', 'Statuti', { schemaRevisionId: 'rev-1' }),
    ])
    const pageB = makePage('ext-b', 'rev-2', [
      makeValue('f-title', 'old_title', 'Statuti Civici', { schemaRevisionId: 'rev-2' }),
    ])

    const diff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      revisionsById: new Map([['rev-1', r1], ['rev-2', r2]]),
      strategy: 'ARTICLE',
    })
    const row = diff.records[0]!.rows[0]!
    expect(row.fieldRelation).toBe('same-definition')
    expect(row.templateRelation).toBe('different-definition')
    expect(row.producerComparison.kind === 'paired' && row.producerComparison.recordContextChanged).toBe(true)
    expect(row.cause).toBe('template-edited')
    expect(diff.stats.sameTemplateDrift).toBe(0)
  })

  it('treats pure sibling reorder (`moved`) as same-definition while retaining structural delta', () => {
    const r1 = makeSchema('rev-1', 1, 'document', [
      { id: 'f-a', name: 'alpha', type: 'string' },
      { id: 'f-b', name: 'beta', type: 'string' },
    ])
    const r2 = makeSchema('rev-2', 2, 'document', [
      { id: 'f-b', name: 'beta', type: 'string' },
      { id: 'f-a', name: 'alpha', type: 'string' },
    ])
    const pageA = makePage('ext-a', 'rev-1', [makeValue('f-a', 'alpha', 'x'), makeValue('f-b', 'beta', 'y')])
    const pageB = makePage('ext-b', 'rev-2', [makeValue('f-b', 'beta', 'y'), makeValue('f-a', 'alpha', 'x')])

    const diff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      revisionsById: new Map([['rev-1', r1], ['rev-2', r2]]),
      strategy: 'ARTICLE',
    })
    const rowA = diff.records[0]!.rows.find((r) => r.fieldId === 'f-a')!
    expect(rowA.fieldRelation).toBe('same-definition')
    expect(rowA.templateRelation).toBe('same-definition')
    expect(rowA.fieldChanges.some((c) => c.details.includes('moved'))).toBe(true)
  })

  it('handles missing store revisions via selection.schemaTree fallback and immutable same-revision identity', () => {
    const r1Tree = {
      recordDescription: 'Archived schema',
      recordScope: 'document' as const,
      schemaNodes: [{ id: 'f-a', name: 'title', type: 'string' as const }],
    }
    const pageA = makePage('ext-a', 'rev-deleted', [
      makeValue('f-a', 'title', 'Alpha', { selectionId: 'sel-old', schemaRevisionId: 'rev-deleted' }),
    ])
    const pageB = makePage('ext-b', 'rev-deleted', [
      makeValue('f-a', 'title', 'Beta', { selectionId: 'sel-old', schemaRevisionId: 'rev-deleted' }),
    ])

    // 1) Resolved via selection.schemaTree fallback
    const withTree = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      fallbackSchemaTreesBySelectionId: new Map([['sel-old', r1Tree]]),
      strategy: 'ARTICLE',
    })
    expect(withTree.records[0]!.rows[0]?.fieldRelation).toBe('same-definition')
    expect(withTree.records[0]!.rows[0]?.producerComparison.unresolvedMetadata).toBe(false)

    // 2) No store revision AND no schemaTree, but identical immutable schemaRevisionId + coherent nodes
    const sameUuidUnresolved = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      strategy: 'ARTICLE',
    })
    const row = sameUuidUnresolved.records[0]!.rows[0]!
    expect(row.fieldRelation).toBe('same-definition')
    expect(row.templateRelation).toBe('same-definition')
    expect(row.producerComparison.unresolvedMetadata).toBe(true)
    expect(sameUuidUnresolved.unresolvedRevisionIds).toEqual(['rev-deleted'])

    // 3) Different unresolved revision IDs with matching nodes -> unknown (never same-definition)
    const pageC = makePage('ext-c', 'rev-other-missing', [
      makeValue('f-a', 'title', 'Beta', { selectionId: 'sel-c', schemaRevisionId: 'rev-other-missing' }),
    ])
    const diffUnresolved = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageC,
      strategy: 'ARTICLE',
    })
    expect(diffUnresolved.records[0]!.rows[0]?.fieldRelation).toBe('unknown')
    expect(diffUnresolved.records[0]!.rows[0]?.cause).toBe('unknown')
    expect(diffUnresolved.stats.sameTemplateDrift).toBe(0)
  })

  it('compares typed values so flattened text collisions (["A, B"] vs ["A", "B"], 1901 vs "1901") are detected as changed', () => {
    const listNode: SchemaNode = { id: 'f-tags', name: 'tags', type: 'array', itemType: 'string' }
    const scalarNode: SchemaNode = { id: 'f-num', name: 'year', type: 'string' }
    const schema = makeSchema('rev-1', 1, 'document', [listNode, scalarNode])
    const pageA = makePage('ext-a', 'rev-1', [
      makeValue('f-tags', 'tags', ['A, B'], { node: listNode }),
      makeValue('f-num', 'year', 1901, { node: scalarNode }),
    ])
    const pageB = makePage('ext-b', 'rev-1', [
      makeValue('f-tags', 'tags', ['A', 'B'], { node: listNode }),
      makeValue('f-num', 'year', '1901', { node: scalarNode }),
    ])

    const diff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      revisionsById: new Map([['rev-1', schema]]),
      strategy: 'ARTICLE',
    })
    const byId = new Map(diff.records[0]!.rows.map((r) => [r.fieldId, r]))
    expect(byId.get('f-tags')?.status).toBe('changed')
    expect(byId.get('f-tags')?.compositeEntries?.map((e) => e.status)).toEqual(['changed', 'added'])
    expect(byId.get('f-num')?.status).toBe('changed')
  })

  it('applies cell edits (`editedCells`) under both PENDING and APPROVED decisions in reviewed basis', () => {
    const tableNode: SchemaNode = {
      id: 'f-rows',
      name: 'entries',
      type: 'array',
      children: [{ id: 'c-yr', name: 'year', type: 'string' }],
    }
    const schema = makeSchema('rev-1', 1, 'document', [tableNode])
    const baseVal = makeValue('f-rows', 'entries', [{ year: '1901' }, { year: '1903' }], {
      node: tableNode,
      path: ['document', 'entries'],
    })

    for (const action of ['PENDING', 'APPROVED'] as const) {
      const editedVal = makeValue('f-rows', 'entries', [{ year: '1901' }, { year: '1903' }], {
        node: tableNode,
        path: ['document', 'entries'],
        editedCells: [{ path: ['document', 'entries', 0, 'year'], value: '1902' }],
        correction: {
          revision: 1,
          decision: { action, included: true, evidence: [] },
        } as unknown as SavedValue['correction'],
      })

      const diff = diffExtractionResults({
        baselinePage: makePage('ext-a', 'rev-1', [baseVal]),
        targetPage: makePage('ext-b', 'rev-1', [editedVal]),
        revisionsById: new Map([['rev-1', schema]]),
        strategy: 'ARTICLE',
        basis: 'reviewed',
      })
      const row = diff.records[0]!.rows[0]!
      expect(row.status).toBe('changed')
      expect(row.target.activeText).toBe('1902; 1903')
      expect(row.compositeEntries?.[0]?.status).toBe('changed')
      expect(filterComparedRows(diff.records[0]!.rows, 'changed')).toHaveLength(1)
    }
  })

  it('keeps model Evidence separate from correction Evidence across model and reviewed bases', () => {
    const schema = makeSchema('rev-1', 1, 'document', [{ id: 'f-title', name: 'title', type: 'string' }])
    const valWithEdit = makeValue('f-title', 'title', 'A', {
      links: [{ resultPath: ['document', 'title'], evidenceAnchorId: 'anc-model', precision: 'segment', verbatim: true }],
      correction: {
        revision: 1,
        decision: {
          action: 'EDITED',
          value: 'B',
          included: true,
          evidence: [{ anchorId: 'anc-edit', occurrenceIds: [] }],
        },
      } as unknown as SavedValue['correction'],
    })
    const valOther = makeValue('f-title', 'title', 'A', {
      links: [{ resultPath: ['document', 'title'], evidenceAnchorId: 'anc-model', precision: 'segment', verbatim: true }],
    })

    const modelDiff = diffExtractionResults({
      baselinePage: makePage('ext-a', 'rev-1', [valWithEdit]),
      targetPage: makePage('ext-b', 'rev-1', [valOther]),
      revisionsById: new Map([['rev-1', schema]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    expect(modelDiff.records[0]!.rows[0]?.baseline.primaryLink?.evidenceAnchorId).toBe('anc-model')
    expect(modelDiff.records[0]!.rows[0]?.sameEvidenceAnchor).toBe(true)

    const reviewedDiff = diffExtractionResults({
      baselinePage: makePage('ext-a', 'rev-1', [valWithEdit]),
      targetPage: makePage('ext-b', 'rev-1', [valOther]),
      revisionsById: new Map([['rev-1', schema]]),
      strategy: 'ARTICLE',
      basis: 'reviewed',
    })
    expect(reviewedDiff.records[0]!.rows[0]?.baseline.primaryLink?.evidenceAnchorId).toBe('anc-edit')
    expect(reviewedDiff.records[0]!.rows[0]?.sameEvidenceAnchor).toBe(false)
  })

  it('propagates renamed child fields inside array-of-objects and aligns historical item content by child id', () => {
    const nodeV1: SchemaNode = {
      id: 'f-entries',
      name: 'entries',
      type: 'array',
      children: [{ id: 'c-yr', name: 'year', type: 'integer' }],
    }
    const nodeV2: SchemaNode = {
      id: 'f-entries',
      name: 'entries',
      type: 'array',
      children: [{ id: 'c-yr', name: 'yr', type: 'integer' }],
    }
    const r1 = makeSchema('rev-1', 1, 'document', [nodeV1])
    const r2 = makeSchema('rev-2', 2, 'document', [nodeV2])

    const diff = diffExtractionResults({
      baselinePage: makePage('ext-a', 'rev-1', [makeValue('f-entries', 'entries', [{ year: 1901 }], { node: nodeV1 })]),
      targetPage: makePage('ext-b', 'rev-2', [makeValue('f-entries', 'entries', [{ yr: 1901 }], { node: nodeV2 })]),
      revisionsById: new Map([['rev-1', r1], ['rev-2', r2]]),
      strategy: 'ARTICLE',
    })
    const row = diff.records[0]!.rows[0]!
    expect(row.fieldRelation).toBe('different-definition')
    expect(row.cause).toBe('template-edited')
    expect(row.status).toBe('unchanged')
    expect(row.compositeEntries).toEqual([
      { key: 'arr:1', label: '#1', status: 'unchanged', baselineText: '1901', targetText: '1901', inlineSegments: null },
    ])
  })

  it('excludes unprocessed, failed, and retired native placeholders from producingRevisionIds and marks unreadable separately', () => {
    const schema = makeSchema('rev-1', 1, 'document', [
      { id: 'f-a', name: 'alpha', type: 'string' },
      { id: 'f-b', name: 'beta', type: 'string' },
    ])
    const pageA = makePage('ext-a', 'rev-1', [
      makeValue('f-a', 'alpha', 'ok', { schemaRevisionId: 'rev-1', processing: 'saved' }),
      makeValue('f-b', 'beta', null, { schemaRevisionId: 'rev-2', processing: 'unprocessed' }),
      makeValue('f-retired', 'retired', null, {
        schemaRevisionId: 'rev-retired',
        processing: 'saved',
        lineage: [RETIRED_NATIVE_PLACEHOLDER],
      }),
    ])
    const pageB = makePage('ext-b', 'rev-1', [
      makeValue('f-a', 'alpha', 'ok', { schemaRevisionId: 'rev-1', processing: 'saved' }),
      makeValue('f-b', 'beta', null, { schemaRevisionId: 'rev-1', processing: 'absent' }),
    ])

    expect(producingRevisionIdsForPage(pageA)).toEqual(['rev-1'])
    const refs = collectReferencedRevisionIds({ baselinePage: pageA, targetPage: pageB })
    expect(refs.baselineProducing).toEqual(['rev-1'])
    expect(refs.placeholderRevisionIds).toEqual(['rev-2'])
    expect(refs.allToFetch).toEqual(['rev-1', 'rev-2'])
    expect(refs.allToFetch).not.toContain('rev-retired')

    const diff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      revisionsById: new Map([['rev-1', schema]]),
      strategy: 'ARTICLE',
    })
    const rowB = diff.records[0]!.rows.find((r) => r.fieldId === 'f-b')!
    expect(rowB.status).toBe('unreadable')
    expect(diff.stats.unreadable).toBe(1)
    expect(diff.stats.changed).toBe(0)
    expect(diff.stats.lost).toBe(0)
  })

  it('flags Article vs Catalog strategy mismatch instead of silently dropping records', () => {
    const catalogSchema = makeSchema('rev-cat', 1, 'records', [{ id: 'f-title', name: 'title', type: 'string' }])
    const articleSchema = makeSchema('rev-art', 2, 'document', [{ id: 'f-title', name: 'title', type: 'string' }])
    const catalogPage = makePage('ext-cat', 'rev-cat', [
      makeValue('f-title', 'title', 'A', { id: 'v1', recordId: 'rec-1', path: ['records', 0, 'title'] }),
      makeValue('f-title', 'title', 'B', { id: 'v2', recordId: 'rec-2', path: ['records', 1, 'title'] }),
    ])
    const articlePage = makePage('ext-art', 'rev-art', [
      makeValue('f-title', 'title', 'B', { id: 'v3', recordId: 'rec-doc', path: ['document', 'title'] }),
    ])

    const diff = diffExtractionResults({
      baselinePage: catalogPage,
      targetPage: articlePage,
      revisionsById: new Map([['rev-cat', catalogSchema], ['rev-art', articleSchema]]),
      strategy: 'ARTICLE',
    })
    expect(diff.incompatibleStrategies).toEqual({ baseline: 'CATALOG', target: 'ARTICLE' })
    expect(diff.records).toEqual([])
    expect(diff.schemaDiff?.scopeChange).toEqual({ before: 'records', after: 'document' })
  })

  it('compares unresolved Value Disagreements as unordered typed sets at root and nested paths on both bases (R1-5)', () => {
    const objNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-year', name: 'year', type: 'integer' }],
    }
    const rootNode: SchemaNode = { id: 'f-date', name: 'date', type: 'integer' }
    const schema = makeSchema('rev-1', 1, 'document', [rootNode, objNode])

    const basePage = makePage('ext-a', 'rev-1', [
      makeValue('f-date', 'date', null, {
        node: rootNode,
        disagreement: [{ path: [], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
      } as Partial<SavedValue>),
      makeValue('f-pub', 'publication', { year: null }, {
        node: objNode,
        disagreement: [{ path: ['c-year'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
      } as Partial<SavedValue>),
    ])

    // Same alternatives reordered -> unchanged on both model and reviewed bases
    const reorderedTarget = makePage('ext-b', 'rev-1', [
      makeValue('f-date', 'date', null, {
        node: rootNode,
        disagreement: [{ path: [], alternatives: [{ value: 1901, segments: ['p1_s2'] }, { value: 1900, segments: ['p1_s1'] }] }],
      } as Partial<SavedValue>),
      makeValue('f-pub', 'publication', { year: null }, {
        node: objNode,
        disagreement: [{ path: ['c-year'], alternatives: [{ value: 1901, segments: ['p1_s2'] }, { value: 1900, segments: ['p1_s1'] }] }],
      } as Partial<SavedValue>),
    ])

    // Changed alternatives (1901 -> 1902) -> changed on BOTH model and reviewed bases
    const changedTarget = makePage('ext-c', 'rev-1', [
      makeValue('f-date', 'date', null, {
        node: rootNode,
        disagreement: [{ path: [], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1902, segments: ['p1_s2'] }] }],
      } as Partial<SavedValue>),
      makeValue('f-pub', 'publication', { year: null }, {
        node: objNode,
        disagreement: [{ path: ['c-year'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1902, segments: ['p1_s2'] }] }],
      } as Partial<SavedValue>),
    ])

    for (const basis of ['model', 'reviewed'] as const) {
      const sameDiff = diffExtractionResults({
        baselinePage: basePage,
        targetPage: reorderedTarget,
        revisionsById: new Map([['rev-1', schema]]),
        strategy: 'ARTICLE',
        basis,
      })
      expect(sameDiff.records[0]!.rows.map((r) => r.status)).toEqual(['unchanged', 'unchanged'])

      const changedDiff = diffExtractionResults({
        baselinePage: basePage,
        targetPage: changedTarget,
        revisionsById: new Map([['rev-1', schema]]),
        strategy: 'ARTICLE',
        basis,
      })
      expect(changedDiff.records[0]!.rows.map((r) => r.status)).toEqual(['changed', 'changed'])
    }
  })

  it('never reuses a renamed baseline composite child for a newly added child of the old name (R1-9)', () => {
    const baseObj: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'year', type: 'integer' }],
    }
    const targetObj: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [
        { id: 'c-yr', name: 'start', type: 'integer' },
        { id: 'c-yr-new', name: 'year', type: 'integer' },
      ],
    }
    const rev1 = makeSchema('rev-1', 1, 'document', [baseObj])
    const rev2 = makeSchema('rev-2', 2, 'document', [targetObj])
    const diff = diffExtractionResults({
      baselinePage: makePage('ext-a', 'rev-1', [makeValue('f-pub', 'publication', { year: 1900 }, { schemaRevisionId: 'rev-1', node: baseObj })]),
      targetPage: makePage('ext-b', 'rev-2', [makeValue('f-pub', 'publication', { start: 1900, year: 1900 }, { schemaRevisionId: 'rev-2', node: targetObj })]),
      revisionsById: new Map([['rev-1', rev1], ['rev-2', rev2]]),
      strategy: 'ARTICLE',
    })
    const row = diff.records[0]!.rows[0]!
    expect(row.status).toBe('changed')
    expect(row.compositeEntries?.find((e) => e.key === 'obj:start')?.status).toBe('unchanged')
    expect(row.compositeEntries?.find((e) => e.key === 'obj:year')?.status).toBe('added')
  })

  it('does not cross-pair unrelated Catalog records when recordIdentity switches to a different field (R1-10)', () => {
    const rev1 = makeSchema('rev-1', 1, 'records', [
      { id: 'f-code', name: 'code', type: 'string', recordIdentity: true },
      { id: 'f-shelf', name: 'shelf', type: 'string' },
    ])
    const rev2 = makeSchema('rev-2', 2, 'records', [
      { id: 'f-code', name: 'code', type: 'string' },
      { id: 'f-shelf', name: 'shelf', type: 'string', recordIdentity: true },
    ])
    const pageA = makePage('ext-a', 'rev-1', [
      makeValue('f-code', 'code', '1', { id: 'a1', recordId: 'r-a1', path: ['records', 0, 'code'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '2', { id: 'a2', recordId: 'r-a1', path: ['records', 0, 'shelf'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[1]! }),
      makeValue('f-code', 'code', '2', { id: 'a3', recordId: 'r-a2', path: ['records', 1, 'code'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '1', { id: 'a4', recordId: 'r-a2', path: ['records', 1, 'shelf'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[1]! }),
    ])
    const pageB = makePage('ext-b', 'rev-2', [
      makeValue('f-code', 'code', '1', { id: 'b1', recordId: 'r-b1', path: ['records', 0, 'code'], schemaRevisionId: 'rev-2', node: rev2.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '2', { id: 'b2', recordId: 'r-b1', path: ['records', 0, 'shelf'], schemaRevisionId: 'rev-2', node: rev2.schemaNodes[1]! }),
      makeValue('f-code', 'code', '2', { id: 'b3', recordId: 'r-b2', path: ['records', 1, 'code'], schemaRevisionId: 'rev-2', node: rev2.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '1', { id: 'b4', recordId: 'r-b2', path: ['records', 1, 'shelf'], schemaRevisionId: 'rev-2', node: rev2.schemaNodes[1]! }),
    ])
    const diff = diffExtractionResults({
      baselinePage: pageA,
      targetPage: pageB,
      revisionsById: new Map([['rev-1', rev1], ['rev-2', rev2]]),
      strategy: 'CATALOG',
    })
    expect(diff.records.every((r) => r.matchReason !== 'recordIdentity')).toBe(true)
    expect(diff.records[0]!.rows.every((r) => r.status === 'unchanged')).toBe(true)
  })

  it('never lets mismatched admission contextSchema poison selection.schemaTree fallback diffs (R1-3) and computes unilateral templateRelation (R1-17)', () => {
    const revA = makeSchema('rev-a', 1, 'document', [
      { id: 'f-year', name: 'year', type: 'string', description: 'Original year' },
    ])
    const revBFallback = {
      recordDescription: 'Pamphlet',
      recordScope: 'document' as const,
      schemaNodes: [{ id: 'f-year', name: 'year', type: 'string' as const, description: 'Revised year' }],
    }
    const diff = diffExtractionResults({
      baselinePage: makePage('ext-a', 'rev-a', [
        makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-a', selectionId: 'sel-a', node: revA.schemaNodes[0]! }),
      ]),
      targetPage: makePage('ext-b', 'rev-b', [
        makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-b', selectionId: 'sel-b', node: revBFallback.schemaNodes[0]! }),
      ]),
      // Mismatched admission schema rev-a passed as targetSchema while targetPage.schemaRevisionId is rev-b (missing from store)
      baselineSchema: revA,
      targetSchema: revA,
      fallbackSchemaTreesBySelectionId: new Map([['sel-b', revBFallback]]),
      strategy: 'ARTICLE',
    })
    const row = diff.records[0]!.rows[0]!
    expect(row.fieldRelation).toBe('different-definition')
    expect(row.templateRelation).toBe('different-definition')

    // R1-17: Unilateral Catalog row where missing side renamed the field must NOT report same-definition
    const catRev1 = makeSchema('cat-1', 1, 'records', [{ id: 'f-yr', name: 'year', type: 'string' }])
    const catRev2 = makeSchema('cat-2', 2, 'records', [{ id: 'f-yr', name: 'start', type: 'string' }])
    const catDiff = diffExtractionResults({
      baselinePage: makePage('ext-c1', 'cat-1', [
        makeValue('f-yr', 'year', '1900', { recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-1' }),
      ]),
      targetPage: makePage('ext-c2', 'cat-2', []),
      revisionsById: new Map([['cat-1', catRev1], ['cat-2', catRev2]]),
      strategy: 'CATALOG',
    })
    const uniRow = catDiff.records[0]!.rows[0]!
    expect(uniRow.producerComparison.kind).toBe('unilateral')
    expect(uniRow.fieldRelation).toBe('different-definition')
    expect(uniRow.templateRelation).toBe('different-definition')
    expect(uniRow.cause).toBe('template-edited')
  })

  it('does not cross-pair mixed-revision Catalog records (R2-2), excludes unused Cartesian revisionPairDiffs (R2-13), and reports unresolved empty-side context revisions (R2-16)', () => {
    // R2-2: Mixed-revision target retains r1 (identity=code) for record 1 and produces r2 (identity=shelf) for record 2
    const rev1 = makeSchema('rev-1', 1, 'records', [
      { id: 'f-code', name: 'code', type: 'string', recordIdentity: true },
      { id: 'f-shelf', name: 'shelf', type: 'string' },
    ])
    const rev2 = makeSchema('rev-2', 2, 'records', [
      { id: 'f-code', name: 'code', type: 'string' },
      { id: 'f-shelf', name: 'shelf', type: 'string', recordIdentity: true },
    ])
    const basePage = makePage('ext-a', 'rev-1', [
      makeValue('f-code', 'code', '1', { id: 'a1', recordId: 'ra-1', path: ['records', 0, 'code'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '9', { id: 'a2', recordId: 'ra-1', path: ['records', 0, 'shelf'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[1]! }),
      makeValue('f-code', 'code', '2', { id: 'a3', recordId: 'ra-2', path: ['records', 1, 'code'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '1', { id: 'a4', recordId: 'ra-2', path: ['records', 1, 'shelf'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[1]! }),
    ])
    const mixedTarget = makePage('ext-b', 'rev-2', [
      // Retained record 1 under rev-1 (identity=code '1')
      makeValue('f-code', 'code', '1', { id: 'b1', recordId: 'rb-1', path: ['records', 0, 'code'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '9', { id: 'b2', recordId: 'rb-1', path: ['records', 0, 'shelf'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[1]! }),
      // Reprocessed record 2 under rev-2 (identity=shelf '1', code='2') - must NOT cross-pair with baseline code='1'!
      makeValue('f-code', 'code', '2', { id: 'b3', recordId: 'rb-2', path: ['records', 1, 'code'], schemaRevisionId: 'rev-2', node: rev2.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '1', { id: 'b4', recordId: 'rb-2', path: ['records', 1, 'shelf'], schemaRevisionId: 'rev-2', node: rev2.schemaNodes[1]! }),
    ])
    const catDiff = diffExtractionResults({
      baselinePage: basePage,
      targetPage: mixedTarget,
      revisionsById: new Map([['rev-1', rev1], ['rev-2', rev2]]),
      strategy: 'CATALOG',
    })
    expect(catDiff.records[0]!.matchReason).toBe('recordIdentity')
    expect(catDiff.records[0]!.rows.every((r) => r.status === 'unchanged')).toBe(true)
    expect(catDiff.records[1]!.matchReason).toBe('order')
    expect(catDiff.records[1]!.rows.every((r) => r.status === 'unchanged')).toBe(true)

    // R2-13: Both sides have Title@r1 and Year@r2 -> revisionPairDiffs must NOT include Cartesian r1->r2 or r2->r1!
    const art1 = makeSchema('art-1', 1, 'document', [
      { id: 'f-title', name: 'title', type: 'string' },
      { id: 'f-year', name: 'year', type: 'string', description: 'v1' },
    ])
    const art2 = makeSchema('art-2', 2, 'document', [
      { id: 'f-title', name: 'title', type: 'string' },
      { id: 'f-year', name: 'year', type: 'string', description: 'v2' },
    ])
    const sameMixDiff = diffExtractionResults({
      baselinePage: makePage('e1', 'art-2', [
        makeValue('f-title', 'title', 'A', { schemaRevisionId: 'art-1', node: art1.schemaNodes[0]! }),
        makeValue('f-year', 'year', '1900', { schemaRevisionId: 'art-2', node: art2.schemaNodes[1]! }),
      ]),
      targetPage: makePage('e2', 'art-2', [
        makeValue('f-title', 'title', 'A', { schemaRevisionId: 'art-1', node: art1.schemaNodes[0]! }),
        makeValue('f-year', 'year', '1901', { schemaRevisionId: 'art-2', node: art2.schemaNodes[1]! }),
      ]),
      revisionsById: new Map([['art-1', art1], ['art-2', art2]]),
      strategy: 'ARTICLE',
    })
    expect(sameMixDiff.revisionPairDiffs).toEqual([])

    // R2-16: Empty target Catalog with missing context revision must record its ID in unresolvedRevisionIds
    const missingCtxDiff = diffExtractionResults({
      baselinePage: makePage('e-cat-1', 'rev-1', [
        makeValue('f-code', 'code', '1', { recordId: 'r1', path: ['records', 0, 'code'], schemaRevisionId: 'rev-1' }),
      ]),
      targetPage: makePage('e-cat-2', 'rev-missing-empty', []),
      revisionsById: new Map([['rev-1', rev1]]),
      strategy: 'CATALOG',
    })
    expect(missingCtxDiff.unresolvedRevisionIds).toContain('rev-missing-empty')

    // R3-10: Two empty Catalogs with missing context revision still report unresolvedRevisionIds
    const bothEmptyMissing = diffExtractionResults({
      baselinePage: makePage('e-cat-empty-1', 'rev-1', []),
      targetPage: makePage('e-cat-empty-2', 'rev-missing-both-empty', []),
      revisionsById: new Map([['rev-1', rev1]]),
      strategy: 'CATALOG',
    })
    expect(bothEmptyMissing.unresolvedRevisionIds).toContain('rev-missing-both-empty')

    // R3-1: Retained `title` from revA (renamed to `author` in snapshot context revB) aligns with target's `title`, NOT `author`
    const revA = makeSchema('rev-a', 1, 'records', [{ id: 'a-title', name: 'title', type: 'string' }])
    const revB = makeSchema('rev-b', 2, 'records', [{ id: 'a-title', name: 'author', type: 'string' }])
    const revOther = makeSchema('rev-other', 1, 'records', [
      { id: 'o-author', name: 'author', type: 'string' },
      { id: 'o-title', name: 'title', type: 'string' },
    ])
    const retainedAlignDiff = diffExtractionResults({
      baselinePage: makePage('e-ret-1', 'rev-b', [
        makeValue('a-title', 'title', 'Hamlet', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'rev-a', node: revA.schemaNodes[0]! }),
      ]),
      targetPage: makePage('e-ret-2', 'rev-other', [
        makeValue('o-author', 'author', 'Shakespeare', { recordId: 'r1', path: ['records', 0, 'author'], schemaRevisionId: 'rev-other', node: revOther.schemaNodes[0]! }),
        makeValue('o-title', 'title', 'Hamlet', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'rev-other', node: revOther.schemaNodes[1]! }),
      ]),
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB], ['rev-other', revOther]]),
      strategy: 'CATALOG',
    })
    const titleRow = retainedAlignDiff.records[0]!.rows.find((r) => r.fieldName === 'title')!
    expect(titleRow.status).toBe('unchanged')
    expect(titleRow.baseline.activeText).toBe('Hamlet')
    expect(titleRow.target.activeText).toBe('Hamlet')

    // R3-2: Mixed-revision record retaining code@rev1 AND producing shelf@rev2 matches by code regardless of value order
    const revOrderTarget = makePage('e-ord-target', 'rev-2', [
      // Put shelf@rev2 BEFORE code@rev1 on record 1!
      makeValue('f-shelf', 'shelf', '9', { id: 'o1', recordId: 'ro-1', path: ['records', 0, 'shelf'], schemaRevisionId: 'rev-2', node: rev2.schemaNodes[1]! }),
      makeValue('f-code', 'code', '2', { id: 'o2', recordId: 'ro-1', path: ['records', 0, 'code'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', '1', { id: 'o3', recordId: 'ro-2', path: ['records', 1, 'shelf'], schemaRevisionId: 'rev-2', node: rev2.schemaNodes[1]! }),
      makeValue('f-code', 'code', '1', { id: 'o4', recordId: 'ro-2', path: ['records', 1, 'code'], schemaRevisionId: 'rev-1', node: rev1.schemaNodes[0]! }),
    ])
    const orderIndepDiff = diffExtractionResults({
      baselinePage: basePage,
      targetPage: revOrderTarget,
      revisionsById: new Map([['rev-1', rev1], ['rev-2', rev2]]),
      strategy: 'CATALOG',
    })
    expect(orderIndepDiff.records.every((r) => r.matchReason === 'recordIdentity')).toBe(true)

    // R4-1: Mixed-revision Catalog self-comparison (rec 1 has title@A, rec 2 has regenerated title@B) reports 0 changes
    const mixRevA = makeSchema('mix-a', 1, 'records', [{ id: 'title-A', name: 'title', type: 'string' }])
    const mixRevB = makeSchema('mix-b', 2, 'records', [{ id: 'title-B', name: 'title', type: 'string' }])
    const mixedCatalogPage = makePage('e-mix-self', 'mix-b', [
      makeValue('title-A', 'title', 'First', { id: 'm1', recordId: 'mr-1', path: ['records', 0, 'title'], schemaRevisionId: 'mix-a', node: mixRevA.schemaNodes[0]! }),
      makeValue('title-B', 'title', 'Second', { id: 'm2', recordId: 'mr-2', path: ['records', 1, 'title'], schemaRevisionId: 'mix-b', node: mixRevB.schemaNodes[0]! }),
    ])
    const selfDiff = diffExtractionResults({
      baselinePage: mixedCatalogPage,
      targetPage: mixedCatalogPage,
      revisionsById: new Map([['mix-a', mixRevA], ['mix-b', mixRevB]]),
      strategy: 'CATALOG',
    })
    expect(selfDiff.stats.changed).toBe(0)
    expect(selfDiff.stats.added).toBe(0)
    expect(selfDiff.stats.removed).toBe(0)
    // R6-5: Mixed Catalog self-comparison emits exactly 2 rows total (1 per record), zero phantom context rows!
    expect(selfDiff.stats.total).toBe(2)
    expect(selfDiff.records.map((r) => r.rows.length)).toEqual([1, 1])
    expect(selfDiff.records.every((r) => r.changedCount === 0)).toBe(true)

    // R5-1 & R6-2: Mixed Catalog (rec 1 title@A, rec 2 title@B, context B) vs homogeneous Catalog (both title@B)
    // aligns rec 1's actual value A -> B in BOTH directions, both when mix-a is loaded (R5-1) and when mix-a is missing (R6-2).
    const homogeneousCatalogPage = makePage('e-hom-b', 'mix-b', [
      makeValue('title-B', 'title', 'First', { id: 'h1', recordId: 'mr-1', path: ['records', 0, 'title'], schemaRevisionId: 'mix-b', node: mixRevB.schemaNodes[0]! }),
      makeValue('title-B', 'title', 'Second', { id: 'h2', recordId: 'mr-2', path: ['records', 1, 'title'], schemaRevisionId: 'mix-b', node: mixRevB.schemaNodes[0]! }),
    ])
    for (const [bPage, tPage] of [
      [mixedCatalogPage, homogeneousCatalogPage],
      [homogeneousCatalogPage, mixedCatalogPage],
    ] as const) {
      const dirDiff = diffExtractionResults({
        baselinePage: bPage,
        targetPage: tPage,
        revisionsById: new Map([['mix-a', mixRevA], ['mix-b', mixRevB]]),
        strategy: 'CATALOG',
      })
      expect(dirDiff.stats.total).toBe(2)
      expect(dirDiff.stats.changed).toBe(0)
      expect(dirDiff.stats.newlyFound).toBe(0)
      expect(dirDiff.stats.lost).toBe(0)
      expect(dirDiff.stats.added).toBe(0)
      expect(dirDiff.stats.removed).toBe(0)
      expect(dirDiff.records.every((r) => r.rows.length === 1 && r.rows[0]!.status === 'unchanged')).toBe(true)

      // R6-2: With mix-a unavailable, value-to-value name fallback runs BEFORE schema-only context matching.
      const missingMixDiff = diffExtractionResults({
        baselinePage: bPage,
        targetPage: tPage,
        revisionsById: new Map([['mix-b', mixRevB]]),
        strategy: 'CATALOG',
      })
      expect(missingMixDiff.stats.total).toBe(2)
      expect(missingMixDiff.stats.changed).toBe(0)
      expect(missingMixDiff.stats.newlyFound).toBe(0)
      expect(missingMixDiff.stats.lost).toBe(0)
      expect(missingMixDiff.records[0]!.rows[0]!.templateRelation).toBe('unknown')
    }

    // R6-1: A sibling field's producing revision (R2, which renamed f-1 from title -> author) must NEVER align
    // retained title@R1 to target's author instead of target's title, regardless of value iteration order.
    const sibR1 = makeSchema('sib-r1', 1, 'document', [
      { id: 'f-1', name: 'title', type: 'string' },
      { id: 'f-2', name: 'year', type: 'string' },
    ])
    const sibR2 = makeSchema('sib-r2', 2, 'document', [
      { id: 'f-1', name: 'author', type: 'string' },
      { id: 'f-2', name: 'year', type: 'string' },
    ])
    const sibR3 = makeSchema('sib-r3', 1, 'document', [
      { id: 'g-title', name: 'title', type: 'string' },
      { id: 'g-author', name: 'author', type: 'string' },
      { id: 'g-year', name: 'year', type: 'string' },
    ])
    const vTitleR1 = makeValue('f-1', 'title', 'Hamlet', { id: 'sv1', schemaRevisionId: 'sib-r1', node: sibR1.schemaNodes[0]! })
    const vYearR2 = makeValue('f-2', 'year', '1603', { id: 'sv2', schemaRevisionId: 'sib-r2', node: sibR2.schemaNodes[1]! })
    const sibTargetPage = makePage('sib-t', 'sib-r3', [
      makeValue('g-author', 'author', 'Shakespeare', { id: 'st1', schemaRevisionId: 'sib-r3', node: sibR3.schemaNodes[1]! }),
      makeValue('g-title', 'title', 'Hamlet', { id: 'st2', schemaRevisionId: 'sib-r3', node: sibR3.schemaNodes[0]! }),
      makeValue('g-year', 'year', '1603', { id: 'st3', schemaRevisionId: 'sib-r3', node: sibR3.schemaNodes[2]! }),
    ])
    for (const orderedBaseVals of [
      [vYearR2, vTitleR1],
      [vTitleR1, vYearR2],
    ]) {
      const sibDiff = diffExtractionResults({
        baselinePage: makePage('sib-b', 'sib-r2', orderedBaseVals),
        targetPage: sibTargetPage,
        revisionsById: new Map([['sib-r1', sibR1], ['sib-r2', sibR2], ['sib-r3', sibR3]]),
        strategy: 'ARTICLE',
      })
      const sibTitleRow = sibDiff.records[0]!.rows.find((r) => r.fieldName === 'title')!
      expect(sibTitleRow.status).toBe('unchanged')
      expect(sibTitleRow.baseline.activeText).toBe('Hamlet')
      expect(sibTitleRow.target.activeText).toBe('Hamlet')
    }

    // R6-6: Production Article values using path `['records', 0, fieldName]` with unavailable schema revision
    // must NOT be inferred as CATALOG or rejected as incompatible against a known ARTICLE run.
    const artRevKnown = makeSchema('art-known-r6', 1, 'document', [{ id: 'f-t', name: 'title', type: 'string' }])
    const artUnknownRevDiff = diffExtractionResults({
      baselinePage: makePage('art-oow', 'art-missing-r6', [
        makeValue('f-t', 'title', 'Same', { id: 'a1', recordId: 'rec-0', path: ['records', 0, 'title'], schemaRevisionId: 'art-missing-r6' }),
      ]),
      targetPage: makePage('art-cur', 'art-known-r6', [
        makeValue('f-t', 'title', 'Same', { id: 'a2', recordId: 'rec-0', path: ['records', 0, 'title'], schemaRevisionId: 'art-known-r6' }),
      ]),
      revisionsById: new Map([['art-known-r6', artRevKnown]]),
      strategy: 'ARTICLE',
      targetStrategy: 'ARTICLE',
    })
    expect(artUnknownRevDiff.incompatibleStrategies).toBeNull()
    expect(artUnknownRevDiff.records[0]!.rows[0]!.status).toBe('unchanged')

    // R4-5: Missing producer revision never borrows snapshot-context mapping to pair unrelated record identifiers
    const accCtxRev = makeSchema('acc-ctx', 2, 'records', [
      { id: 'f-acc', name: 'shelf', type: 'string', recordIdentity: true },
    ])
    const shelfRev = makeSchema('shelf-rev', 1, 'records', [
      { id: 'f-sh', name: 'shelf', type: 'string', recordIdentity: true },
    ])
    const missingIdBase = makePage('e-id-base', 'acc-ctx', [
      makeValue('f-acc', 'accession', '1', { id: 'ib1', recordId: 'rb-1', path: ['records', 0, 'accession'], schemaRevisionId: 'acc-missing', node: { id: 'f-acc', name: 'accession', type: 'string', recordIdentity: true } }),
      makeValue('f-acc', 'accession', '2', { id: 'ib2', recordId: 'rb-2', path: ['records', 1, 'accession'], schemaRevisionId: 'acc-missing', node: { id: 'f-acc', name: 'accession', type: 'string', recordIdentity: true } }),
    ])
    const shelfTarget = makePage('e-id-target', 'shelf-rev', [
      makeValue('f-sh', 'shelf', '2', { id: 'it1', recordId: 'rt-1', path: ['records', 0, 'shelf'], schemaRevisionId: 'shelf-rev', node: shelfRev.schemaNodes[0]! }),
      makeValue('f-sh', 'shelf', '1', { id: 'it2', recordId: 'rt-2', path: ['records', 1, 'shelf'], schemaRevisionId: 'shelf-rev', node: shelfRev.schemaNodes[0]! }),
    ])
    const missingIdDiff = diffExtractionResults({
      baselinePage: missingIdBase,
      targetPage: shelfTarget,
      revisionsById: new Map([['acc-ctx', accCtxRev], ['shelf-rev', shelfRev]]),
      strategy: 'CATALOG',
    })
    expect(missingIdDiff.records.some((r) => r.matchReason === 'recordIdentity')).toBe(false)

    // R4-8: Empty Catalog recovers missing context revision from fallbackSchemaTreesBySelectionId via contextSelectionId
    const emptyCtxFallbackDiff = diffExtractionResults({
      baselinePage: makePage('e-fb-1', 'rev-1', [
        makeValue('f-code', 'code', '1', { recordId: 'r1', path: ['records', 0, 'code'], schemaRevisionId: 'rev-1' }),
      ]),
      targetPage: makePage('e-fb-2', 'rev-deleted-empty', []),
      revisionsById: new Map([['rev-1', rev1]]),
      fallbackSchemaTreesBySelectionId: new Map([['sel-empty-ctx', rev2]]),
      targetContextSelectionId: 'sel-empty-ctx',
      strategy: 'CATALOG',
    })
    expect(emptyCtxFallbackDiff.unresolvedRevisionIds).toEqual([])
    expect(emptyCtxFallbackDiff.revisionPairDiffs.some((p) => p.baselineRevisionId === 'rev-1' && p.targetRevisionId === 'rev-deleted-empty')).toBe(true)

    // R4-10: Incompatible-strategy early return still records unresolved producing revisions
    const artResolved = makeSchema('art-res', 1, 'document', [{ id: 'f-t', name: 'title', type: 'string' }])
    const incompatDiff = diffExtractionResults({
      baselinePage: makePage('e-inc-cat', 'rev-1', [
        makeValue('f-t', 'title', 'Cat', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'rev-missing-cat' }),
      ]),
      targetPage: makePage('e-inc-art', 'art-res', [
        makeValue('f-t', 'title', 'Art', { recordId: 'doc', path: ['document', 'title'], schemaRevisionId: 'art-res' }),
      ]),
      revisionsById: new Map([['rev-1', rev1], ['art-res', artResolved]]),
      strategy: 'ARTICLE',
    })
    expect(incompatDiff.incompatibleStrategies).toEqual({ baseline: 'CATALOG', target: 'ARTICLE' })
    expect(incompatDiff.producingRevisions.baseline).toEqual(['rev-missing-cat'])
    expect(incompatDiff.unresolvedRevisionIds).toContain('rev-missing-cat')

    // R7-1: Competing producing-revision mappings (retained a:title@R1 and added b:title@R2 both mapping to d:title@R3)
    // must be left unresolved rather than greedily matched based on field iteration order.
    const compR1 = makeSchema('comp-r1', 1, 'records', [{ id: 'a', name: 'title', type: 'string' }])
    const compR2 = makeSchema('comp-r2', 2, 'records', [
      { id: 'a', name: 'originalTitle', type: 'string' },
      { id: 'b', name: 'title', type: 'string' },
    ])
    const compR3 = makeSchema('comp-r3', 1, 'records', [{ id: 'd', name: 'title', type: 'string' }])
    const valA = makeValue('a', 'title', 'Alpha', { id: 'ca', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'comp-r1', node: compR1.schemaNodes[0]! })
    const valB = makeValue('b', 'title', 'Beta', { id: 'cb', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'comp-r2', node: compR2.schemaNodes[1]! })
    const compTarget = makePage('comp-t', 'comp-r3', [
      makeValue('d', 'title', 'Beta', { id: 'cd', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'comp-r3', node: compR3.schemaNodes[0]! }),
    ])
    const compAB = diffExtractionResults({
      baselinePage: makePage('comp-b1', 'comp-r2', [valA, valB]),
      targetPage: compTarget,
      revisionsById: new Map([['comp-r1', compR1], ['comp-r2', compR2], ['comp-r3', compR3]]),
      strategy: 'CATALOG',
    })
    const compBA = diffExtractionResults({
      baselinePage: makePage('comp-b2', 'comp-r2', [valB, valA]),
      targetPage: compTarget,
      revisionsById: new Map([['comp-r1', compR1], ['comp-r2', compR2], ['comp-r3', compR3]]),
      strategy: 'CATALOG',
    })
    expect(compAB.stats.changed).toBe(0)
    expect(compBA.stats.changed).toBe(0)
    expect(compAB.stats).toEqual(compBA.stats)

    // R7-2: Unilateral baseline record field `a:title` becoming document-level `d:title` (`valueSource: 'document'`)
    // with regenerated UUID resolves canonical target ID `d` and reports `fieldRelation: 'different-definition'`.
    const scopeR1 = makeSchema('scope-r1', 1, 'records', [{ id: 'a', name: 'title', type: 'string' }])
    const scopeR2 = makeSchema('scope-r2', 2, 'records', [{ id: 'd', name: 'title', type: 'string', valueSource: 'document' }])
    const scopeDiff = diffExtractionResults({
      baselinePage: makePage('scope-b', 'scope-r1', [
        makeValue('a', 'title', 'Catalog Title', { id: 'sb1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'scope-r1', node: scopeR1.schemaNodes[0]! }),
      ]),
      targetPage: makePage('scope-t', 'scope-r2', [
        makeValue('d', 'title', 'Catalog Title', { id: 'st1', recordId: 'doc', path: ['document', 'title'], schemaRevisionId: 'scope-r2', node: scopeR2.schemaNodes[0]! }),
      ]),
      revisionsById: new Map([['scope-r1', scopeR1], ['scope-r2', scopeR2]]),
      strategy: 'CATALOG',
    })
    const baseRecRow = scopeDiff.records[0]!.rows.find((r) => r.fieldId === 'a')!
    expect(baseRecRow.fieldRelation).toBe('different-definition')

    // R9-2: Baseline-only Catalog records vs an empty later Catalog that added `year` must NOT emit phantom `added` rows
    const catBaseR1 = makeSchema('r9-2-r1', 1, 'records', [{ id: 'f-title', name: 'title', type: 'string' }])
    const catTargetR2 = makeSchema('r9-2-r2', 2, 'records', [
      { id: 'f-title', name: 'title', type: 'string' },
      { id: 'f-year', name: 'year', type: 'string' },
    ])
    const emptyTargetCatDiff = diffExtractionResults({
      baselinePage: makePage('r9-2-b', 'r9-2-r1', [
        makeValue('f-title', 'title', 'Rec 1', { id: 'r92-1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r9-2-r1', node: catBaseR1.schemaNodes[0]! }),
        makeValue('f-title', 'title', 'Rec 2', { id: 'r92-2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r9-2-r1', node: catBaseR1.schemaNodes[0]! }),
      ]),
      targetPage: makePage('r9-2-t', 'r9-2-r2', []),
      revisionsById: new Map([['r9-2-r1', catBaseR1], ['r9-2-r2', catTargetR2]]),
      strategy: 'CATALOG',
    })
    expect(emptyTargetCatDiff.stats.added).toBe(0)
    expect(emptyTargetCatDiff.records.every((rec) => rec.rows.every((r) => r.fieldId === 'f-title'))).toBe(true)
    // Schema addition of `year` is still preserved in revisionPairDiffs / schemaDiff!
    expect(emptyTargetCatDiff.schemaDiff?.changesById.get('f-year')?.kind).toBe('added')
    expect(emptyTargetCatDiff.revisionPairDiffs[0]?.diff.changesById.get('f-year')?.kind).toBe('added')

    // R9-4: Renaming a nested child (`entries.year -> entries.yr`) keeps `row.schemaChange === null` on parent `entries`
    // while retaining the child rename in `row.fieldChanges` and marking `fieldRelation: 'different-definition'`.
    const nestedR1 = makeSchema('r9-4-r1', 1, 'document', [
      {
        id: 'f-entries',
        name: 'entries',
        type: 'array',
        children: [{ id: 'c-year', name: 'year', type: 'string' }],
      },
    ])
    const nestedR2 = makeSchema('r9-4-r2', 2, 'document', [
      {
        id: 'f-entries',
        name: 'entries',
        type: 'array',
        children: [{ id: 'c-year', name: 'yr', type: 'string' }],
      },
    ])
    const nestedRenameDiff = diffExtractionResults({
      baselinePage: makePage('r9-4-b', 'r9-4-r1', [
        makeValue('f-entries', 'entries', [{ year: '1901' }], { id: 'n1', schemaRevisionId: 'r9-4-r1', node: nestedR1.schemaNodes[0]! }),
      ]),
      targetPage: makePage('r9-4-t', 'r9-4-r2', [
        makeValue('f-entries', 'entries', [{ yr: '1901' }], { id: 'n2', schemaRevisionId: 'r9-4-r2', node: nestedR2.schemaNodes[0]! }),
      ]),
      revisionsById: new Map([['r9-4-r1', nestedR1], ['r9-4-r2', nestedR2]]),
      strategy: 'ARTICLE',
    })
    const entriesRow = nestedRenameDiff.records[0]!.rows.find((r) => r.fieldId === 'f-entries')!
    expect(entriesRow.schemaChange).toBeNull()
    expect(entriesRow.fieldRelation).toBe('different-definition')
    expect(entriesRow.fieldChanges).toHaveLength(1)
    expect(entriesRow.fieldChanges[0]!.before?.name).toBe('year')
    expect(entriesRow.fieldChanges[0]!.after?.name).toBe('yr')

    // R10-1: Empty R1 Catalog vs R2 snapshot containing a retained older record (`title@R1` only) + a new record (`title` + `year@R2`)
    // must emit ONLY 1 `year` addition (for the record that actually has `year`), never a phantom `year` row on the retained record.
    const retainedMixedDiff = diffExtractionResults({
      baselinePage: makePage('r10-1-b', 'r9-2-r1', []),
      targetPage: makePage('r10-1-t', 'r9-2-r2', [
        makeValue('f-title', 'title', 'Retained Rec', { id: 'rt1', recordId: 'rec-old', path: ['records', 0, 'title'], schemaRevisionId: 'r9-2-r1', node: catBaseR1.schemaNodes[0]! }),
        makeValue('f-title', 'title', 'New Rec', { id: 'rt2', recordId: 'rec-new', path: ['records', 1, 'title'], schemaRevisionId: 'r9-2-r2', node: catTargetR2.schemaNodes[0]! }),
        makeValue('f-year', 'year', '1902', { id: 'rt3', recordId: 'rec-new', path: ['records', 1, 'year'], schemaRevisionId: 'r9-2-r2', node: catTargetR2.schemaNodes[1]! }),
      ]),
      revisionsById: new Map([['r9-2-r1', catBaseR1], ['r9-2-r2', catTargetR2]]),
      strategy: 'CATALOG',
    })
    const retainedRec = retainedMixedDiff.records.find((r) => r.key === 'rec-old')!
    const newRec = retainedMixedDiff.records.find((r) => r.key === 'rec-new')!
    expect(retainedRec.rows.map((r) => r.fieldId)).toEqual(['f-title'])
    expect(newRec.rows.map((r) => r.fieldId)).toEqual(['f-title', 'f-year'])
    expect(retainedMixedDiff.stats.added).toBe(1)
    expect(retainedMixedDiff.schemaDiff?.changesById.get('f-year')?.kind).toBe('added')

    // R11-1: Moving `title` (id-old) into `publication.title` and creating a brand-new top-level `title` (id-new)
    // must NOT pair id-old with id-new via name fallback in either direction.
    const reparentR1 = makeSchema('r11-1-r1', 1, 'document', [
      { id: 'id-old', name: 'title', type: 'string' },
    ])
    const reparentR2 = makeSchema('r11-1-r2', 2, 'document', [
      { id: 'id-new', name: 'title', type: 'string' },
      {
        id: 'id-pub',
        name: 'publication',
        type: 'object',
        children: [{ id: 'id-old', name: 'title', type: 'string' }],
      },
    ])
    const reparentPage1 = makePage('r11-1-p1', 'r11-1-r1', [
      makeValue('id-old', 'title', 'Same Text', { id: 'rp1', schemaRevisionId: 'r11-1-r1', node: reparentR1.schemaNodes[0]! }),
    ])
    const reparentPage2 = makePage('r11-1-p2', 'r11-1-r2', [
      makeValue('id-new', 'title', 'Same Text', { id: 'rp2', schemaRevisionId: 'r11-1-r2', node: reparentR2.schemaNodes[0]! }),
      makeValue('id-pub', 'publication', { title: 'Same Text' }, { id: 'rp3', schemaRevisionId: 'r11-1-r2', node: reparentR2.schemaNodes[1]! }),
    ])
    const reparentFwd = diffExtractionResults({
      baselinePage: reparentPage1,
      targetPage: reparentPage2,
      revisionsById: new Map([['r11-1-r1', reparentR1], ['r11-1-r2', reparentR2]]),
      strategy: 'ARTICLE',
    })
    expect(reparentFwd.records[0]!.rows.find((r) => r.fieldId === 'id-new')?.status).toBe('added')
    expect(reparentFwd.records[0]!.rows.find((r) => r.fieldId === 'id-old')?.target.value).toBeNull()

    const reparentRev = diffExtractionResults({
      baselinePage: reparentPage2,
      targetPage: reparentPage1,
      revisionsById: new Map([['r11-1-r1', reparentR1], ['r11-1-r2', reparentR2]]),
      strategy: 'ARTICLE',
    })
    expect(reparentRev.records[0]!.rows.find((r) => r.fieldId === 'id-new')?.status).toBe('removed')
    expect(reparentRev.records[0]!.rows.find((r) => r.fieldId === 'id-old')?.baseline.value).toBeNull()

    // R12-1: Moving `work.title` (`c-old`) to `publication.title` and creating a new `work.title` (`c-new`)
    // with identical text must mark `work` as `changed` and emit distinct added/removed composite entries in both directions.
    const nestedRepR1 = makeSchema('r12-1-r1', 1, 'document', [
      { id: 'f-work', name: 'work', type: 'object', children: [{ id: 'c-old', name: 'title', type: 'string' }] },
      { id: 'f-pub', name: 'publication', type: 'object', children: [] },
    ])
    const nestedRepR2 = makeSchema('r12-1-r2', 2, 'document', [
      { id: 'f-work', name: 'work', type: 'object', children: [{ id: 'c-new', name: 'title', type: 'string' }] },
      { id: 'f-pub', name: 'publication', type: 'object', children: [{ id: 'c-old', name: 'title', type: 'string' }] },
    ])
    const nestedRepP1 = makePage('r12-1-p1', 'r12-1-r1', [
      makeValue('f-work', 'work', { title: 'Same' }, { id: 'nr1', schemaRevisionId: 'r12-1-r1', node: nestedRepR1.schemaNodes[0]! }),
      makeValue('f-pub', 'publication', {}, { id: 'nr2', schemaRevisionId: 'r12-1-r1', node: nestedRepR1.schemaNodes[1]! }),
    ])
    const nestedRepP2 = makePage('r12-1-p2', 'r12-1-r2', [
      makeValue('f-work', 'work', { title: 'Same' }, { id: 'nr3', schemaRevisionId: 'r12-1-r2', node: nestedRepR2.schemaNodes[0]! }),
      makeValue('f-pub', 'publication', { title: 'Same' }, { id: 'nr4', schemaRevisionId: 'r12-1-r2', node: nestedRepR2.schemaNodes[1]! }),
    ])
    for (const [bPage, tPage] of [
      [nestedRepP1, nestedRepP2],
      [nestedRepP2, nestedRepP1],
    ] as const) {
      const nDiff = diffExtractionResults({
        baselinePage: bPage,
        targetPage: tPage,
        revisionsById: new Map([['r12-1-r1', nestedRepR1], ['r12-1-r2', nestedRepR2]]),
        strategy: 'ARTICLE',
      })
      const workRow = nDiff.records[0]!.rows.find((r) => r.fieldId === 'f-work')!
      expect(workRow.status).toBe('changed')
      expect(workRow.compositeEntries?.map((e) => e.status).sort()).toEqual(['added', 'removed'])
      expect(new Set(workRow.compositeEntries?.map((e) => e.key)).size).toBe(2)
    }

    // R13-5: Unknown source generation (`sameSourceGeneration: null`) emits `sameEvidenceAnchor: null` (not false)
    const unknownSourceDiff = diffExtractionResults({
      baselinePage: nestedRepP1,
      targetPage: nestedRepP1,
      revisionsById: new Map([['r12-1-r1', nestedRepR1]]),
      strategy: 'ARTICLE',
      sameSourceGeneration: null,
    })
    expect(unknownSourceDiff.records[0]!.rows[0]!.sameEvidenceAnchor).toBeNull()

    // R16-3: Verified unilateral historical aliases (A and C both mapping to B in an empty Catalog context)
    // must report `not-read` ("Not read"), NEVER `absent-field` ("Not in template"), in both directions.
    const r163A = makeSchema('r163-a', 1, 'records', [{ id: 'A', name: 'title', type: 'string' }])
    const r163C = makeSchema('r163-c', 2, 'records', [{ id: 'C', name: 'title', type: 'string' }])
    const r163B = makeSchema('r163-b', 3, 'records', [{ id: 'B', name: 'title', type: 'string' }])
    const r163Populated = makePage('r163-pop', 'r163-c', [
      makeValue('A', 'title', 'First', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r163-a', node: r163A.schemaNodes[0]! }),
      makeValue('C', 'title', 'Second', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r163-c', node: r163C.schemaNodes[0]! }),
    ])
    const r163Empty = makePage('r163-empty', 'r163-b', [])
    const r163Revs = new Map([['r163-a', r163A], ['r163-c', r163C], ['r163-b', r163B]])

    const r163Fwd = diffExtractionResults({
      baselinePage: r163Populated,
      targetPage: r163Empty,
      revisionsById: r163Revs,
      strategy: 'CATALOG',
    })
    for (const rec of r163Fwd.records) {
      const row = rec.rows[0]!
      expect(row.fieldRelation).toBe('same-definition')
      expect(row.target.decisionKind).toBe('not-reviewable')
      expect(row.target.decisionLabel).toBe('Not read')
    }

    const r163Rev = diffExtractionResults({
      baselinePage: r163Empty,
      targetPage: r163Populated,
      revisionsById: r163Revs,
      strategy: 'CATALOG',
    })
    for (const rec of r163Rev.records) {
      const row = rec.rows[0]!
      expect(row.fieldRelation).toBe('same-definition')
      expect(row.baseline.decisionKind).toBe('not-reviewable')
      expect(row.baseline.decisionLabel).toBe('Not read')
    }

    // R17-2: When r1 has record field B ('title'), r2 moves B to document-level 'catalog_title' and adds
    // a new record field A ('title'), and r3 renames A to 'work_name', comparing a Catalog retaining A@r2
    // against an empty Catalog under r1 must trust the verified r2<->r1 mapping (A is removed/added, NOT
    // matched to B's same-name placeholder).
    const r172R1 = makeSchema('r172-r1', 1, 'records', [{ id: 'B', name: 'title', type: 'string' }])
    const r172R2 = makeSchema('r172-r2', 2, 'records', [
      { id: 'B', name: 'catalog_title', type: 'string', valueSource: 'document' },
      { id: 'A', name: 'title', type: 'string' },
    ])
    const r172R3 = makeSchema('r172-r3', 3, 'records', [
      { id: 'B', name: 'catalog_title', type: 'string', valueSource: 'document' },
      { id: 'A', name: 'work_name', type: 'string' },
    ])
    const r172Populated = makePage('r172-pop', 'r172-r3', [
      makeValue('A', 'title', 'Entry', { id: 'e1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r172-r2', node: r172R2.schemaNodes[1]! }),
    ])
    const r172Empty = makePage('r172-empty', 'r172-r1', [])
    const r172Revs = new Map([['r172-r1', r172R1], ['r172-r2', r172R2], ['r172-r3', r172R3]])

    const r172Fwd = diffExtractionResults({
      baselinePage: r172Populated,
      targetPage: r172Empty,
      revisionsById: r172Revs,
      strategy: 'CATALOG',
    })
    const r172FwdRow = r172Fwd.records[0]!.rows[0]!
    expect(r172FwdRow.schemaChange?.kind).toBe('removed')
    expect(r172FwdRow.status).toBe('removed')
    expect(r172FwdRow.target.decisionKind).toBe('absent-field')
    expect(r172FwdRow.target.decisionLabel).toBe('Not in template')

    const r172Rev = diffExtractionResults({
      baselinePage: r172Empty,
      targetPage: r172Populated,
      revisionsById: r172Revs,
      strategy: 'CATALOG',
    })
    const r172RevRow = r172Rev.records[0]!.rows[0]!
    expect(r172RevRow.schemaChange?.kind).toBe('added')
    expect(r172RevRow.status).toBe('added')
    expect(r172RevRow.baseline.decisionKind).toBe('absent-field')
    expect(r172RevRow.baseline.decisionLabel).toBe('Not in template')

    // R19-1: Paused Catalog adding a document-level `publisher` field before document metadata is processed
    // must NOT emit phantom `added` value changes when both runs have identical extracted records.
    const r191R1 = makeSchema('r191-r1', 1, 'records', [{ id: 'f-title', name: 'title', type: 'string' }])
    const r191R2 = makeSchema('r191-r2', 2, 'records', [
      { id: 'f-title', name: 'title', type: 'string' },
      { id: 'f-pub', name: 'publisher', type: 'string', valueSource: 'document' },
    ])
    const r191P1 = makePage('r191-p1', 'r191-r1', [
      makeValue('f-title', 'title', 'Catalogo', { id: 'v1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r191-r1', node: r191R1.schemaNodes[0]! }),
    ])
    const r191P2 = makePage('r191-p2', 'r191-r2', [
      makeValue('f-title', 'title', 'Catalogo', { id: 'v2', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r191-r2', node: r191R2.schemaNodes[0]! }),
    ])
    const r191Diff = diffExtractionResults({
      baselinePage: r191P1,
      targetPage: r191P2,
      revisionsById: new Map([['r191-r1', r191R1], ['r191-r2', r191R2]]),
      strategy: 'CATALOG',
    })
    expect(r191Diff.documentRows).toEqual([])
    expect(r191Diff.stats.added).toBe(0)
    expect(r191Diff.stats.changed).toBe(0)
    expect(r191Diff.schemaDiff?.changesById.get('f-pub')?.kind).toBe('added')

    // R20-5: Regenerated Article field IDs with matching name, changed description, and unavailable
    // producing revisions have `templateRelation === 'unknown'` AND `cause === 'template-edited'`;
    // `stats.unknownRelation` must count them consistently with the Comparison sheet.
    const r205P1 = makePage('r205-p1', 'missing-r1', [
      makeValue('id-a', 'author', 'Ada', {
        id: 'v1',
        schemaRevisionId: 'missing-r1',
        node: { id: 'id-a', name: 'author', type: 'string', description: 'Old desc' },
      }),
    ])
    const r205P2 = makePage('r205-p2', 'missing-r2', [
      makeValue('id-b', 'author', 'Ada', {
        id: 'v2',
        schemaRevisionId: 'missing-r2',
        node: { id: 'id-b', name: 'author', type: 'string', description: 'New desc' },
      }),
    ])
    const r205Diff = diffExtractionResults({
      baselinePage: r205P1,
      targetPage: r205P2,
      revisionsById: new Map(),
      strategy: 'ARTICLE',
    })
    const r205Row = r205Diff.records[0]!.rows[0]!
    expect(r205Row.templateRelation).toBe('unknown')
    expect(r205Row.fieldRelation).toBe('different-definition')
    expect(r205Diff.stats.unknownRelation).toBe(1)

    // R21-1: Transitive bridge across A:headline@r1 -> A:title@r2 -> C:title@r3 pairs C@r3 with A@r1
    // during per-record alignment so identical readings report 0 changed values in BOTH directions.
    const r211R1 = makeSchema('r211-r1', 1, 'records', [{ id: 'A', name: 'headline', type: 'string' }])
    const r211R2 = makeSchema('r211-r2', 2, 'records', [{ id: 'A', name: 'title', type: 'string' }])
    const r211R3 = makeSchema('r211-r3', 3, 'records', [{ id: 'C', name: 'title', type: 'string' }])
    const r211Mixed = makePage('r211-mix', 'r211-r3', [
      makeValue('A', 'title', 'First', { id: 'm1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r211-r2', node: r211R2.schemaNodes[0]! }),
      makeValue('C', 'title', 'Second', { id: 'm2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r211-r3', node: r211R3.schemaNodes[0]! }),
    ])
    const r211R1Page = makePage('r211-p1', 'r211-r1', [
      makeValue('A', 'headline', 'First', { id: 'b1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r211-r1', node: r211R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Second', { id: 'b2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r211-r1', node: r211R1.schemaNodes[0]! }),
    ])
    const r211Revs = new Map([['r211-r1', r211R1], ['r211-r2', r211R2], ['r211-r3', r211R3]])
    for (const [bPage, tPage] of [
      [r211Mixed, r211R1Page],
      [r211R1Page, r211Mixed],
    ] as const) {
      const d = diffExtractionResults({
        baselinePage: bPage,
        targetPage: tPage,
        revisionsById: r211Revs,
        strategy: 'CATALOG',
      })
      expect(d.stats.changed).toBe(0)
      expect(d.stats.added).toBe(0)
      expect(d.stats.removed).toBe(0)
      expect(d.stats.unchanged).toBe(2)
    }

    // R21-2: Unprocessed field on both sides (`no-producers`) is counted in `stats.unknownRelation`
    // consistently with its `'Unavailable'` export label even when both schema revisions resolve.
    const r212P1 = makePage('r212-p1', 'r191-r1', [
      makeValue('f-title', 'title', null, { id: 'u1', processing: 'unprocessed', schemaRevisionId: 'r191-r1', node: r191R1.schemaNodes[0]! }),
    ])
    const r212P2 = makePage('r212-p2', 'r191-r1', [
      makeValue('f-title', 'title', null, { id: 'u2', processing: 'unprocessed', schemaRevisionId: 'r191-r1', node: r191R1.schemaNodes[0]! }),
    ])
    const r212Diff = diffExtractionResults({
      baselinePage: r212P1,
      targetPage: r212P2,
      revisionsById: new Map([['r191-r1', r191R1]]),
      strategy: 'ARTICLE',
    })
    expect(r212Diff.stats.unreadable).toBe(1)
    expect(r212Diff.stats.unknownRelation).toBe(1)

    // R22-1: Ambiguous transitive diamond (r1: A:label, B:detail; r2: A:title, B:subtitle; r3: A:subtitle, B:detail;
    // r4: C:title, D:subtitle) must reject ALL ambiguous r1<->r4 bridges symmetrically in BOTH directions.
    const r221R1 = makeSchema('r221-r1', 1, 'records', [{ id: 'A', name: 'label', type: 'string' }, { id: 'B', name: 'detail', type: 'string' }])
    const r221R2 = makeSchema('r221-r2', 2, 'records', [{ id: 'A', name: 'title', type: 'string' }, { id: 'B', name: 'subtitle', type: 'string' }])
    const r221R3 = makeSchema('r221-r3', 3, 'records', [{ id: 'A', name: 'subtitle', type: 'string' }, { id: 'B', name: 'detail', type: 'string' }])
    const r221R4 = makeSchema('r221-r4', 4, 'records', [{ id: 'C', name: 'title', type: 'string' }, { id: 'D', name: 'subtitle', type: 'string' }])
    const r221P1 = makePage('r221-p1', 'r221-r1', [
      makeValue('A', 'label', 'L1', { id: 'a1', recordId: 'rec-1', path: ['records', 0, 'label'], schemaRevisionId: 'r221-r1', node: r221R1.schemaNodes[0]! }),
      makeValue('B', 'detail', 'D1', { id: 'b1', recordId: 'rec-1', path: ['records', 0, 'detail'], schemaRevisionId: 'r221-r1', node: r221R1.schemaNodes[1]! }),
    ])
    const r221PMix = makePage('r221-pmix', 'r221-r4', [
      makeValue('C', 'title', 'L1', { id: 'c1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r221-r4', node: r221R4.schemaNodes[0]! }),
      makeValue('D', 'subtitle', 'D1', { id: 'd1', recordId: 'rec-1', path: ['records', 0, 'subtitle'], schemaRevisionId: 'r221-r4', node: r221R4.schemaNodes[1]! }),
      makeValue('A', 'title', 'L2', { id: 'a2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r221-r2', node: r221R2.schemaNodes[0]! }),
      makeValue('A', 'subtitle', 'L3', { id: 'a3', recordId: 'rec-3', path: ['records', 2, 'subtitle'], schemaRevisionId: 'r221-r3', node: r221R3.schemaNodes[0]! }),
    ])
    const r221Revs = new Map([['r221-r1', r221R1], ['r221-r2', r221R2], ['r221-r3', r221R3], ['r221-r4', r221R4]])
    const r221Fwd = diffExtractionResults({ baselinePage: r221P1, targetPage: r221PMix, revisionsById: r221Revs, strategy: 'CATALOG' })
    const r221Rev = diffExtractionResults({ baselinePage: r221PMix, targetPage: r221P1, revisionsById: r221Revs, strategy: 'CATALOG' })
    // Record 1 (r1 vs r4) must keep all 4 fields unpaired in BOTH directions (symmetric, zero false B->D or C->A pairing)
    expect(r221Fwd.records.find((r) => r.alignment === 'matched')!.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)
    expect(r221Rev.records.find((r) => r.alignment === 'matched')!.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)

    // R22-2: Multi-hop 4-revision chain (A:headline@r1 -> A:title@r2 -> C:title@r3 -> C:caption@r4) aligns
    // identical readings across r1 and r4 with 0 changed values in BOTH directions.
    const r222R4 = makeSchema('r222-r4', 4, 'records', [{ id: 'C', name: 'caption', type: 'string' }])
    const r222P1 = makePage('r222-p1', 'r211-r1', [
      makeValue('A', 'headline', 'Alpha', { id: 'h1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r211-r1', node: r211R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Beta', { id: 'h2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r211-r1', node: r211R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Gamma', { id: 'h3', recordId: 'rec-3', path: ['records', 2, 'headline'], schemaRevisionId: 'r211-r1', node: r211R1.schemaNodes[0]! }),
    ])
    const r222P4 = makePage('r222-p4', 'r222-r4', [
      makeValue('A', 'title', 'Alpha', { id: 'm1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r211-r2', node: r211R2.schemaNodes[0]! }),
      makeValue('C', 'title', 'Beta', { id: 'm2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r211-r3', node: r211R3.schemaNodes[0]! }),
      makeValue('C', 'caption', 'Gamma', { id: 'm3', recordId: 'rec-3', path: ['records', 2, 'caption'], schemaRevisionId: 'r222-r4', node: r222R4.schemaNodes[0]! }),
    ])
    const r222Revs = new Map([...r211Revs, ['r222-r4', r222R4]])
    for (const [bPage, tPage] of [[r222P1, r222P4], [r222P4, r222P1]] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r222Revs, strategy: 'CATALOG' })
      expect(d.stats.changed).toBe(0)
      expect(d.stats.added).toBe(0)
      expect(d.stats.removed).toBe(0)
      expect(d.stats.unchanged).toBe(3)
    }

    // R22-3: Catalog recordIdentity uses validated transitive producingPairMaps so reordered records
    // ('First, Second, Third' vs 'First, Third, Second') align by identity across r1 -> r2 -> r3 with 0 false changes.
    const r223R1 = makeSchema('r223-r1', 1, 'records', [{ id: 'A', name: 'headline', type: 'string', recordIdentity: true }])
    const r223R2 = makeSchema('r223-r2', 2, 'records', [{ id: 'A', name: 'title', type: 'string', recordIdentity: true }])
    const r223R3 = makeSchema('r223-r3', 3, 'records', [{ id: 'C', name: 'title', type: 'string', recordIdentity: true }])
    const r223P1 = makePage('r223-p1', 'r223-r1', [
      makeValue('A', 'headline', 'First', { id: 'i1', recordId: 'a1', path: ['records', 0, 'headline'], schemaRevisionId: 'r223-r1', node: r223R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Second', { id: 'i2', recordId: 'a2', path: ['records', 1, 'headline'], schemaRevisionId: 'r223-r1', node: r223R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Third', { id: 'i3', recordId: 'a3', path: ['records', 2, 'headline'], schemaRevisionId: 'r223-r1', node: r223R1.schemaNodes[0]! }),
    ])
    const r223P2 = makePage('r223-p2', 'r223-r3', [
      makeValue('A', 'title', 'First', { id: 'j1', recordId: 'b1', path: ['records', 0, 'title'], schemaRevisionId: 'r223-r2', node: r223R2.schemaNodes[0]! }),
      makeValue('C', 'title', 'Third', { id: 'j2', recordId: 'b2', path: ['records', 1, 'title'], schemaRevisionId: 'r223-r3', node: r223R3.schemaNodes[0]! }),
      makeValue('C', 'title', 'Second', { id: 'j3', recordId: 'b3', path: ['records', 2, 'title'], schemaRevisionId: 'r223-r3', node: r223R3.schemaNodes[0]! }),
    ])
    const r223Diff = diffExtractionResults({
      baselinePage: r223P1,
      targetPage: r223P2,
      revisionsById: new Map([['r223-r1', r223R1], ['r223-r2', r223R2], ['r223-r3', r223R3]]),
      strategy: 'CATALOG',
      sameSourceGeneration: false,
    })
    expect(r223Diff.stats.changed).toBe(0)
    expect(r223Diff.stats.unchanged).toBe(3)
    expect(r223Diff.records.every((r) => r.matchReason === 'recordIdentity')).toBe(true)

    // R23-1: Transitive bridges must NEVER overwrite an authoritative direct reparenting mapping
    // (r1: top-level A:title -> r2: publication.A:title + new top-level C:title; mixed result also has r3: B:title).
    const r231R1 = makeSchema('r231-r1', 1, 'records', [{ id: 'A', name: 'title', type: 'string' }])
    const r231R2 = makeSchema('r231-r2', 2, 'records', [
      { id: 'f-pub', name: 'publication', type: 'object', children: [{ id: 'A', name: 'title', type: 'string' }] },
      { id: 'C', name: 'title', type: 'string' },
    ])
    const r231R3 = makeSchema('r231-r3', 3, 'records', [{ id: 'B', name: 'title', type: 'string' }])
    const r231P1 = makePage('r231-p1', 'r231-r1', [
      makeValue('A', 'title', 'Same', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r231-r1', node: r231R1.schemaNodes[0]! }),
    ])
    const r231P2 = makePage('r231-p2', 'r231-r3', [
      makeValue('C', 'title', 'Same', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r231-r2', node: r231R2.schemaNodes[1]! }),
      makeValue('B', 'title', 'Other', { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r231-r3', node: r231R3.schemaNodes[0]! }),
    ])
    const r231Revs = new Map([['r231-r1', r231R1], ['r231-r2', r231R2], ['r231-r3', r231R3]])
    for (const [bPage, tPage] of [[r231P1, r231P2], [r231P2, r231P1]] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r231Revs, strategy: 'CATALOG' })
      const matched = d.records.find((r) => r.alignment === 'matched')!
      // A@r1 and C@r2 must NOT be paired as unchanged because A was reparented into publication.title!
      expect(matched.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)
    }

    // R24-1: Reject transitive bridges through connected components where two distinct fields coexisted
    // in any intermediate revision (r1: A:headline, r2: A:title + B:description, r3: B:headline, r4: B:caption).
    const r241R1 = makeSchema('r241-r1', 1, 'records', [{ id: 'A', name: 'headline', type: 'string' }])
    const r241R2 = makeSchema('r241-r2', 2, 'records', [
      { id: 'A', name: 'title', type: 'string' },
      { id: 'B', name: 'description', type: 'string' },
    ])
    const r241R3 = makeSchema('r241-r3', 3, 'records', [{ id: 'B', name: 'headline', type: 'string' }])
    const r241R4 = makeSchema('r241-r4', 4, 'records', [{ id: 'B', name: 'caption', type: 'string' }])
    const r241P1 = makePage('r241-p1', 'r241-r2', [
      makeValue('A', 'headline', 'Same', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r241-r1', node: r241R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'KeepA', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r241-r2', node: r241R2.schemaNodes[0]! }),
      makeValue('B', 'description', 'KeepB', { id: 'p3', recordId: 'rec-2', path: ['records', 1, 'description'], schemaRevisionId: 'r241-r2', node: r241R2.schemaNodes[1]! }),
    ])
    const r241P2 = makePage('r241-p2', 'r241-r4', [
      makeValue('B', 'caption', 'Same', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'caption'], schemaRevisionId: 'r241-r4', node: r241R4.schemaNodes[0]! }),
      makeValue('B', 'headline', 'KeepB', { id: 'q2', recordId: 'rec-3', path: ['records', 2, 'headline'], schemaRevisionId: 'r241-r3', node: r241R3.schemaNodes[0]! }),
    ])
    const r241Revs = new Map([['r241-r1', r241R1], ['r241-r2', r241R2], ['r241-r3', r241R3], ['r241-r4', r241R4]])
    for (const [bPage, tPage] of [[r241P1, r241P2], [r241P2, r241P1]] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r241Revs, strategy: 'CATALOG' })
      const rec1 = d.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-1'))!
      // A@r1 and B@r4 coexisted as distinct fields at r2, so they must NOT bridge to `unchanged`.
      expect(rec1.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)
    }

    // R24-3: Unmatched Catalog record carrying A:headline@r1 when the target has A:title@r2 and C:title@r3
    // must NOT be classified as removed-in-template ("Not in template") because A bridges transitively to C.
    const r243P1 = makePage('r243-p1', 'r211-r1', [
      makeValue('A', 'headline', 'Alpha', { id: 'u1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r211-r1', node: r211R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Beta', { id: 'u2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r211-r1', node: r211R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Extra', { id: 'u3', recordId: 'rec-3', path: ['records', 2, 'headline'], schemaRevisionId: 'r211-r1', node: r211R1.schemaNodes[0]! }),
    ])
    const r243P2 = makePage('r243-p2', 'r211-r3', [
      makeValue('A', 'title', 'Alpha', { id: 'v1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r211-r2', node: r211R2.schemaNodes[0]! }),
      makeValue('C', 'title', 'Beta', { id: 'v2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r211-r3', node: r211R3.schemaNodes[0]! }),
    ])
    const r243Fwd = diffExtractionResults({ baselinePage: r243P1, targetPage: r243P2, revisionsById: r211Revs, strategy: 'CATALOG' })
    const r243FwdExtra = r243Fwd.records.find((r) => r.alignment === 'only-in-baseline')!.rows[0]!
    expect(r243FwdExtra.status).toBe('lost')
    expect(r243FwdExtra.cause).not.toBe('template-removed')
    expect(r243FwdExtra.target.decisionLabel).toBe('Not read')
    expect(r243FwdExtra.templateRelation).toBe('unknown')

    const r243Rev = diffExtractionResults({ baselinePage: r243P2, targetPage: r243P1, revisionsById: r211Revs, strategy: 'CATALOG' })
    const r243RevExtra = r243Rev.records.find((r) => r.alignment === 'only-in-target')!.rows[0]!
    expect(r243RevExtra.status).toBe('newly-found')
    expect(r243RevExtra.cause).not.toBe('template-added')
    expect(r243RevExtra.baseline.decisionLabel).toBe('Not read')
    expect(r243RevExtra.templateRelation).toBe('unknown')

    // R24-9: Child field ID matching a sibling's property name (`id=date, name=year` & `id=year, name=end_year`)
    // must resolve disagreement paths by child ID first so changed alternatives at `date` are never overwritten.
    const r249Node = {
      id: 'f-span',
      name: 'span',
      type: 'object' as const,
      children: [
        { id: 'date', name: 'year', type: 'integer' as const },
        { id: 'year', name: 'end_year', type: 'integer' as const },
      ],
    }
    const r249Schema = makeSchema('r249-r1', 1, 'document', [r249Node])
    const r249BaseVal = makeValue('f-span', 'span', { year: null, end_year: null }, {
      schemaRevisionId: 'r249-r1',
      node: r249Node,
      disagreement: [
        { path: ['date'], alternatives: [{ value: 1901, segments: ['p1_s1'] }, { value: 1902, segments: ['p1_s2'] }] },
        { path: ['year'], alternatives: [{ value: 1910, segments: ['p1_s3'] }, { value: 1911, segments: ['p1_s4'] }] },
      ],
    } as Partial<SavedValue>)
    const r249TargetVal = makeValue('f-span', 'span', { year: null, end_year: null }, {
      schemaRevisionId: 'r249-r1',
      node: r249Node,
      disagreement: [
        { path: ['date'], alternatives: [{ value: 1903, segments: ['p1_s1'] }, { value: 1904, segments: ['p1_s2'] }] },
        { path: ['year'], alternatives: [{ value: 1910, segments: ['p1_s3'] }, { value: 1911, segments: ['p1_s4'] }] },
      ],
    } as Partial<SavedValue>)
    for (const basis of ['model', 'reviewed'] as const) {
      const d = diffExtractionResults({
        baselinePage: makePage('r249-p1', 'r249-r1', [r249BaseVal]),
        targetPage: makePage('r249-p2', 'r249-r1', [r249TargetVal]),
        revisionsById: new Map([['r249-r1', r249Schema]]),
        strategy: 'ARTICLE',
        basis,
      })
      expect(d.records[0]!.rows[0]!.status).toBe('changed')
    }

    // R25-1: Reject transitive bridges when two component field IDs coexisted in an intermediate
    // revision even if one of them was nested inside an object (`A:title` + `book.B:description` at r2).
    const r251R1 = makeSchema('r251-r1', 1, 'records', [{ id: 'A', name: 'headline', type: 'string' }])
    const r251R2 = makeSchema('r251-r2', 2, 'records', [
      { id: 'A', name: 'title', type: 'string' },
      { id: 'f-book', name: 'book', type: 'object', children: [{ id: 'B', name: 'description', type: 'string' }] },
    ])
    const r251R3 = makeSchema('r251-r3', 3, 'records', [{ id: 'B', name: 'headline', type: 'string' }])
    const r251R4 = makeSchema('r251-r4', 4, 'records', [{ id: 'B', name: 'caption', type: 'string' }])
    const r251P1 = makePage('r251-p1', 'r251-r2', [
      makeValue('A', 'headline', 'Same', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r251-r1', node: r251R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'KeepA', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r251-r2', node: r251R2.schemaNodes[0]! }),
      makeValue('f-book', 'book', { description: 'KeepB' }, { id: 'p3', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r251-r2', node: r251R2.schemaNodes[1]! }),
    ])
    const r251P2 = makePage('r251-p2', 'r251-r4', [
      makeValue('B', 'caption', 'Same', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'caption'], schemaRevisionId: 'r251-r4', node: r251R4.schemaNodes[0]! }),
      makeValue('B', 'headline', 'KeepB', { id: 'q2', recordId: 'rec-3', path: ['records', 2, 'headline'], schemaRevisionId: 'r251-r3', node: r251R3.schemaNodes[0]! }),
    ])
    const r251Revs = new Map([['r251-r1', r251R1], ['r251-r2', r251R2], ['r251-r3', r251R3], ['r251-r4', r251R4]])
    for (const [bPage, tPage] of [[r251P1, r251P2], [r251P2, r251P1]] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r251Revs, strategy: 'CATALOG' })
      const rec1 = d.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-1'))!
      expect(rec1.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)
    }

    // R25-3: Transitively aligned fields (`A:headline@r1 -> A:title@r2 -> C:title@r3`) must report a root
    // modification (`renamed`) on `fieldChanges` — NEVER spurious `added` / `removed` root deltas — on both
    // matched and unmatched Catalog records.
    const r253MatchedRow = r243Fwd.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-2'))!.rows[0]!
    expect(r253MatchedRow.fieldChanges.map((c) => c.kind)).toEqual(['modified'])
    expect(r243FwdExtra.fieldChanges.map((c) => c.kind)).toEqual(['modified'])
    expect(r243RevExtra.fieldChanges.map((c) => c.kind)).toEqual(['modified'])

    // R26-2: Cross-scope coexistence (`A:title` in record scope alongside `book.B:description` with
    // `book.valueSource: 'document'` in r2) must ALSO reject inferring a bridge between A and B.
    const r262R2 = makeSchema('r262-r2', 2, 'records', [
      { id: 'A', name: 'title', type: 'string' },
      { id: 'f-book', name: 'book', type: 'object', valueSource: 'document', children: [{ id: 'B', name: 'description', type: 'string' }] },
    ])
    const r262P1 = makePage('r262-p1', 'r262-r2', [
      makeValue('A', 'headline', 'Same', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r251-r1', node: r251R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'KeepA', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r262-r2', node: r262R2.schemaNodes[0]! }),
      makeValue('f-book', 'book', { description: 'KeepB' }, { id: 'p3', recordId: 'doc', path: ['document', 'book'], schemaRevisionId: 'r262-r2', node: r262R2.schemaNodes[1]! }),
    ])
    const r262Revs = new Map([['r251-r1', r251R1], ['r262-r2', r262R2], ['r251-r3', r251R3], ['r251-r4', r251R4]])
    for (const [bPage, tPage] of [[r262P1, r251P2], [r251P2, r262P1]] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r262Revs, strategy: 'CATALOG' })
      const rec1 = d.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-1'))!
      expect(rec1.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)
    }

    // R26-4: Regenerated descendant IDs (`A:headline { X:name } -> A:title { X:name } -> C:title { Y:name }`)
    // beneath a renamed object must align descendants relative to their aligned parent — emitting ONLY
    // the root rename (1 modified change), never spurious child `added`/`removed` changes in either direction.
    const r264R1 = makeSchema('r264-r1', 1, 'records', [
      { id: 'A', name: 'headline', type: 'object', children: [{ id: 'X', name: 'name', type: 'string' }] },
    ])
    const r264R2 = makeSchema('r264-r2', 2, 'records', [
      { id: 'A', name: 'title', type: 'object', children: [{ id: 'X', name: 'name', type: 'string' }] },
    ])
    const r264R3 = makeSchema('r264-r3', 3, 'records', [
      { id: 'C', name: 'title', type: 'object', children: [{ id: 'Y', name: 'name', type: 'string' }] },
    ])
    const r264P1 = makePage('r264-p1', 'r264-r1', [
      makeValue('A', 'headline', { name: 'Alpha' }, { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r264-r1', node: r264R1.schemaNodes[0]! }),
      makeValue('A', 'headline', { name: 'Beta' }, { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r264-r1', node: r264R1.schemaNodes[0]! }),
    ])
    const r264P2 = makePage('r264-p2', 'r264-r3', [
      makeValue('A', 'title', { name: 'Alpha' }, { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r264-r2', node: r264R2.schemaNodes[0]! }),
      makeValue('C', 'title', { name: 'Beta' }, { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r264-r3', node: r264R3.schemaNodes[0]! }),
    ])
    const r264Revs = new Map([['r264-r1', r264R1], ['r264-r2', r264R2], ['r264-r3', r264R3]])
    for (const [bPage, tPage] of [[r264P1, r264P2], [r264P2, r264P1]] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r264Revs, strategy: 'CATALOG' })
      const rec2Row = d.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-2'))!.rows[0]!
      expect(rec2Row.status).toBe('unchanged')
      expect(rec2Row.fieldChanges.map((c) => c.kind)).toEqual(['modified'])
    }

    // R27-2: Direct same-name fallback (`A:headline@r1` vs `B:headline@r3`) must NEVER pair or certify
    // `same-definition` when another participating revision (`r2: A:title + book.B:description`) proves
    // A and B coexisted as distinct fields.
    const r272P1 = makePage('r272-p1', 'r262-r2', [
      makeValue('A', 'headline', 'Same', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r251-r1', node: r251R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'KeepA', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r262-r2', node: r262R2.schemaNodes[0]! }),
      makeValue('f-book', 'book', { description: 'KeepB' }, { id: 'p3', recordId: 'doc', path: ['document', 'book'], schemaRevisionId: 'r262-r2', node: r262R2.schemaNodes[1]! }),
    ])
    const r272P2 = makePage('r272-p2', 'r251-r3', [
      makeValue('B', 'headline', 'Same', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r251-r3', node: r251R3.schemaNodes[0]! }),
    ])
    const r272Revs = new Map([['r251-r1', r251R1], ['r262-r2', r262R2], ['r251-r3', r251R3]])
    for (const [bPage, tPage] of [[r272P1, r272P2], [r272P2, r272P1]] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r272Revs, strategy: 'CATALOG' })
      const rec1 = d.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-1'))!
      expect(rec1.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)
      expect(rec1.rows.some((r) => r.templateRelation === 'same-definition')).toBe(false)
    }

    // R27-4: Extending R26-4 so R3 reparents `X:name` into `P:publication { X:name }` while adding new
    // `Y:name` under `C:title` must preserve the authoritative reparenting of X and addition of Y on
    // the bridged row instead of falsely matching X to Y by name.
    const r274R3 = makeSchema('r274-r3', 3, 'records', [
      { id: 'C', name: 'title', type: 'object', children: [{ id: 'Y', name: 'name', type: 'string' }] },
      { id: 'P', name: 'publication', type: 'object', children: [{ id: 'X', name: 'name', type: 'string' }] },
    ])
    const r274P2 = makePage('r274-p2', 'r274-r3', [
      makeValue('A', 'title', { name: 'Alpha' }, { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r264-r2', node: r264R2.schemaNodes[0]! }),
      makeValue('C', 'title', { name: 'Beta' }, { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r274-r3', node: r274R3.schemaNodes[0]! }),
    ])
    const r274Revs = new Map([['r264-r1', r264R1], ['r264-r2', r264R2], ['r274-r3', r274R3]])
    const r274Diff = diffExtractionResults({ baselinePage: r264P1, targetPage: r274P2, revisionsById: r274Revs, strategy: 'CATALOG' })
    const r274Rec2Row = r274Diff.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-2'))!.rows[0]!
    expect(r274Rec2Row.fieldChanges.some((c) => c.id === 'X' && c.details.includes('reparented'))).toBe(true)
    expect(r274Rec2Row.fieldChanges.some((c) => c.id === 'Y' && c.kind === 'added')).toBe(true)

    // R28-1: Nested coexisting replacement children (`book { A:title }` @ R1 vs `book { B:title }` @ R3
    // with `book { A:other, B:title }` @ R2 retained) must NOT receive false semantic equivalence or
    // `unchanged` status, and `revisionPairDiffs` for R1->R3 must reflect `A` removed + `B` added.
    const r281R1 = makeSchema('r281-r1', 1, 'records', [
      { id: 'book', name: 'book', type: 'object', children: [{ id: 'A', name: 'title', type: 'string' }] },
    ])
    const r281R2 = makeSchema('r281-r2', 2, 'records', [
      {
        id: 'book',
        name: 'book',
        type: 'object',
        children: [
          { id: 'A', name: 'other', type: 'string' },
          { id: 'B', name: 'title', type: 'string' },
        ],
      },
    ])
    const r281R3 = makeSchema('r281-r3', 3, 'records', [
      { id: 'book', name: 'book', type: 'object', children: [{ id: 'B', name: 'title', type: 'string' }] },
    ])
    const r281P1 = makePage('r281-p1', 'r281-r1', [
      makeValue('book', 'book', { title: 'Book' }, { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r281-r1', node: r281R1.schemaNodes[0]! }),
      makeValue('book', 'book', { other: 'X', title: 'Y' }, { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r281-r2', node: r281R2.schemaNodes[0]! }),
    ])
    const r281P2 = makePage('r281-p2', 'r281-r3', [
      makeValue('book', 'book', { title: 'Book' }, { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r281-r3', node: r281R3.schemaNodes[0]! }),
      makeValue('book', 'book', { other: 'X', title: 'Y' }, { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r281-r2', node: r281R2.schemaNodes[0]! }),
    ])
    const r281Revs = new Map([['r281-r1', r281R1], ['r281-r2', r281R2], ['r281-r3', r281R3]])
    const r281Diff = diffExtractionResults({ baselinePage: r281P1, targetPage: r281P2, revisionsById: r281Revs, strategy: 'CATALOG' })
    const r281Rec1Row = r281Diff.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-1'))!.rows[0]!
    expect(r281Rec1Row.status).toBe('changed')
    expect(r281Rec1Row.fieldRelation).toBe('different-definition')
    expect(r281Rec1Row.templateRelation).toBe('different-definition')
    expect(r281Rec1Row.cause).toBe('template-edited')
    expect(r281Rec1Row.fieldChanges.some((c) => c.id === 'A' && c.kind === 'removed')).toBe(true)
    expect(r281Rec1Row.fieldChanges.some((c) => c.id === 'B' && c.kind === 'added')).toBe(true)
    const r281Pair = r281Diff.revisionPairDiffs.find((p) => p.baselineRevisionId === 'r281-r1' && p.targetRevisionId === 'r281-r3')
    expect(r281Pair?.diff.sameSemanticDefinition).toBe(false)
    // Top-level R1->R3 pair diff must also report non-equivalence when R2 proves A and B coexisted.
    const r272Pair = diffExtractionResults({ baselinePage: r272P1, targetPage: r272P2, revisionsById: r272Revs, strategy: 'CATALOG' })
    for (const pair of r272Pair.revisionPairDiffs) {
      if (pair.baselineRevisionId === 'r251-r1' && pair.targetRevisionId === 'r251-r3') {
        expect(pair.diff.sameSemanticDefinition).toBe(false)
      }
    }

    // R28-2: Even when R2 is missing from both `revisionsById` and selection-tree fallback,
    // retained producing values under R2 proving `A` and `B` coexisted must block `A:title@R1` <-> `B:title@R3`
    // collapse while retaining `r282-r2` in `unresolvedRevisionIds`.
    const r282R1 = makeSchema('r282-r1', 1, 'records', [{ id: 'A', name: 'title', type: 'string' }])
    const r282R3 = makeSchema('r282-r3', 3, 'records', [{ id: 'B', name: 'title', type: 'string' }])
    const r282P1 = makePage('r282-p1', 'r282-r1', [
      makeValue('A', 'title', 'Same', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r282-r1', node: r282R1.schemaNodes[0]! }),
      makeValue('A', 'other', 'X', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'other'], schemaRevisionId: 'r282-r2', node: { id: 'A', name: 'other', type: 'string' } }),
      makeValue('B', 'title', 'Y', { id: 'p3', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r282-r2', node: { id: 'B', name: 'title', type: 'string' } }),
    ])
    const r282P2 = makePage('r282-p2', 'r282-r3', [
      makeValue('B', 'title', 'Same', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r282-r3', node: r282R3.schemaNodes[0]! }),
      makeValue('A', 'other', 'X', { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'other'], schemaRevisionId: 'r282-r2', node: { id: 'A', name: 'other', type: 'string' } }),
      makeValue('B', 'title', 'Y', { id: 'q3', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r282-r2', node: { id: 'B', name: 'title', type: 'string' } }),
    ])
    const r282Revs = new Map([['r282-r1', r282R1], ['r282-r3', r282R3]])
    const r282Diff = diffExtractionResults({ baselinePage: r282P1, targetPage: r282P2, revisionsById: r282Revs, strategy: 'CATALOG' })
    const r282Rec1 = r282Diff.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-1'))!
    expect(r282Rec1.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)
    expect(r282Rec1.rows.some((r) => r.fieldRelation === 'same-definition')).toBe(false)
    expect(r282Diff.unresolvedRevisionIds).toContain('r282-r2')

    // R28-3: Reparenting an object (`X:name -> Z:first`) into `P:publication` must NOT falsely report
    // unchanged descendant `Z` as removed (forward) or added (swapped).
    const r283R1 = makeSchema('r283-r1', 1, 'records', [
      { id: 'A', name: 'headline', type: 'object', children: [{ id: 'X', name: 'name', type: 'object', children: [{ id: 'Z', name: 'first', type: 'string' }] }] },
    ])
    const r283R2 = makeSchema('r283-r2', 2, 'records', [
      { id: 'A', name: 'title', type: 'object', children: [{ id: 'X', name: 'name', type: 'object', children: [{ id: 'Z', name: 'first', type: 'string' }] }] },
    ])
    const r283R3 = makeSchema('r283-r3', 3, 'records', [
      { id: 'C', name: 'title', type: 'object', children: [{ id: 'Y', name: 'name', type: 'object', children: [{ id: 'W', name: 'first', type: 'string' }] }] },
      { id: 'P', name: 'publication', type: 'object', children: [{ id: 'X', name: 'name', type: 'object', children: [{ id: 'Z', name: 'first', type: 'string' }] }] },
    ])
    const r283P1 = makePage('r283-p1', 'r283-r1', [
      makeValue('A', 'headline', { name: { first: 'Alpha' } }, { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r283-r1', node: r283R1.schemaNodes[0]! }),
      makeValue('A', 'headline', { name: { first: 'Beta' } }, { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r283-r1', node: r283R1.schemaNodes[0]! }),
    ])
    const r283P2 = makePage('r283-p2', 'r283-r3', [
      makeValue('A', 'title', { name: { first: 'Alpha' } }, { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r283-r2', node: r283R2.schemaNodes[0]! }),
      makeValue('C', 'title', { name: { first: 'Beta' } }, { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r283-r3', node: r283R3.schemaNodes[0]! }),
    ])
    const r283Revs = new Map([['r283-r1', r283R1], ['r283-r2', r283R2], ['r283-r3', r283R3]])
    const r283Fwd = diffExtractionResults({ baselinePage: r283P1, targetPage: r283P2, revisionsById: r283Revs, strategy: 'CATALOG' })
    const r283FwdRow = r283Fwd.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-2'))!.rows[0]!
    expect(r283FwdRow.fieldChanges.some((c) => c.id === 'X' && c.details.includes('reparented'))).toBe(true)
    expect(r283FwdRow.fieldChanges.some((c) => c.id === 'Y' && c.kind === 'added')).toBe(true)
    expect(r283FwdRow.fieldChanges.some((c) => c.id === 'Z')).toBe(false)
    const r283Rev = diffExtractionResults({ baselinePage: r283P2, targetPage: r283P1, revisionsById: r283Revs, strategy: 'CATALOG' })
    const r283RevRow = r283Rev.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-2'))!.rows[0]!
    expect(r283RevRow.fieldChanges.some((c) => c.id === 'X' && c.details.includes('reparented'))).toBe(true)
    expect(r283RevRow.fieldChanges.some((c) => c.id === 'Y' && c.kind === 'removed')).toBe(true)
    expect(r283RevRow.fieldChanges.some((c) => c.id === 'Z')).toBe(false)

    // R29-4: Unprocessed non-retired nodes under an unavailable revision (`r294-r2`) still prove
    // coexistence (`A` and `B`) without entering `producingRevisions`.
    const r294R1 = makeSchema('r294-r1', 1, 'records', [{ id: 'A', name: 'title', type: 'string' }])
    const r294R3 = makeSchema('r294-r3', 3, 'records', [{ id: 'B', name: 'title', type: 'string' }])
    const r294P1 = makePage('r294-p1', 'r294-r1', [
      makeValue('A', 'title', 'Book', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r294-r1', node: r294R1.schemaNodes[0]! }),
      makeValue('A', 'other', 'X', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'other'], schemaRevisionId: 'r294-r2', node: { id: 'A', name: 'other', type: 'string' } }),
      makeValue('B', 'title', null, { id: 'p3', recordId: 'rec-2', path: ['records', 1, 'title'], processing: 'unprocessed', schemaRevisionId: 'r294-r2', node: { id: 'B', name: 'title', type: 'string' } }),
    ])
    const r294P2 = makePage('r294-p2', 'r294-r3', [
      makeValue('B', 'title', 'Book', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r294-r3', node: r294R3.schemaNodes[0]! }),
    ])
    const r294Diff = diffExtractionResults({
      baselinePage: r294P1,
      targetPage: r294P2,
      revisionsById: new Map([['r294-r1', r294R1], ['r294-r3', r294R3]]),
      strategy: 'CATALOG',
    })
    const r294Rec1 = r294Diff.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-1'))!
    expect(r294Rec1.rows.filter((r) => r.status === 'unchanged')).toHaveLength(0)
    expect(r294Rec1.rows.some((r) => r.fieldRelation === 'same-definition')).toBe(false)
    for (const pair of r294Diff.revisionPairDiffs) {
      if (pair.baselineRevisionId === 'r294-r1' && pair.targetRevisionId === 'r294-r3') {
        expect(pair.diff.sameSemanticDefinition).toBe(false)
      }
    }

    // R29-5: Nested descendant transitive rename alignment (`book { A:headline } -> book { A:title } -> book { B:title }`)
    // keeps identical values `unchanged` and classifies the child delta as `modified` (renamed) in BOTH directions.
    const r295R1 = makeSchema('r295-r1', 1, 'records', [
      { id: 'book', name: 'book', type: 'object', children: [{ id: 'A', name: 'headline', type: 'string' }] },
    ])
    const r295R2 = makeSchema('r295-r2', 2, 'records', [
      { id: 'book', name: 'book', type: 'object', children: [{ id: 'A', name: 'title', type: 'string' }] },
    ])
    const r295R3 = makeSchema('r295-r3', 3, 'records', [
      { id: 'book', name: 'book', type: 'object', children: [{ id: 'B', name: 'title', type: 'string' }] },
    ])
    const r295P1 = makePage('r295-p1', 'r295-r1', [
      makeValue('book', 'book', { headline: 'Alpha' }, { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r295-r1', node: r295R1.schemaNodes[0]! }),
      makeValue('book', 'book', { headline: 'Beta' }, { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r295-r1', node: r295R1.schemaNodes[0]! }),
    ])
    const r295P2 = makePage('r295-p2', 'r295-r3', [
      makeValue('book', 'book', { title: 'Alpha' }, { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r295-r2', node: r295R2.schemaNodes[0]! }),
      makeValue('book', 'book', { title: 'Beta' }, { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r295-r3', node: r295R3.schemaNodes[0]! }),
    ])
    const r295Revs = new Map([['r295-r1', r295R1], ['r295-r2', r295R2], ['r295-r3', r295R3]])
    for (const [bPage, tPage] of [[r295P1, r295P2], [r295P2, r295P1]] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r295Revs, strategy: 'CATALOG' })
      const rec2Row = d.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-2'))!.rows[0]!
      expect(rec2Row.status).toBe('unchanged')
      expect(rec2Row.fieldChanges.map((c) => c.kind)).toEqual(['modified'])
      expect(rec2Row.fieldChanges[0]!.details).toContain('renamed')
    }

    // R29-6: Conflicting mixed-revision record identifiers (`code` vs `shelf`) must reject pairs that
    // contradict on any shared identifier and produce identical 2-match results regardless of target order.
    const r296R1 = makeSchema('r296-r1', 1, 'records', [
      { id: 'f-code', name: 'code', type: 'string', recordIdentity: true },
      { id: 'f-shelf', name: 'shelf', type: 'string' },
    ])
    const r296R2 = makeSchema('r296-r2', 2, 'records', [
      { id: 'f-code', name: 'code', type: 'string' },
      { id: 'f-shelf', name: 'shelf', type: 'string', recordIdentity: true },
    ])
    const r296Base = makePage('r296-base', 'r296-r2', [
      makeValue('f-code', 'code', 'X', { id: 'b1c', recordId: 'b-rec-1', path: ['records', 0, 'code'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'Y', { id: 'b1s', recordId: 'b-rec-1', path: ['records', 0, 'shelf'], schemaRevisionId: 'r296-r2', node: r296R2.schemaNodes[1]! }),
      makeValue('f-code', 'code', 'Z', { id: 'b2c', recordId: 'b-rec-2', path: ['records', 1, 'code'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'W', { id: 'b2s', recordId: 'b-rec-2', path: ['records', 1, 'shelf'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[1]! }),
    ])
    const r296TargetZX = makePage('r296-t-zx', 'r296-r2', [
      makeValue('f-code', 'code', 'Z', { id: 't1c', recordId: 't-rec-1', path: ['records', 0, 'code'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'Y', { id: 't1s', recordId: 't-rec-1', path: ['records', 0, 'shelf'], schemaRevisionId: 'r296-r2', node: r296R2.schemaNodes[1]! }),
      makeValue('f-code', 'code', 'X', { id: 't2c', recordId: 't-rec-2', path: ['records', 1, 'code'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'Q', { id: 't2s', recordId: 't-rec-2', path: ['records', 1, 'shelf'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[1]! }),
    ])
    const r296TargetXZ = makePage('r296-t-xz', 'r296-r2', [
      makeValue('f-code', 'code', 'X', { id: 't2c', recordId: 't-rec-2', path: ['records', 0, 'code'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'Q', { id: 't2s', recordId: 't-rec-2', path: ['records', 0, 'shelf'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[1]! }),
      makeValue('f-code', 'code', 'Z', { id: 't1c', recordId: 't-rec-1', path: ['records', 1, 'code'], schemaRevisionId: 'r296-r1', node: r296R1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'Y', { id: 't1s', recordId: 't-rec-1', path: ['records', 1, 'shelf'], schemaRevisionId: 'r296-r2', node: r296R2.schemaNodes[1]! }),
    ])
    const r296Revs = new Map([['r296-r1', r296R1], ['r296-r2', r296R2]])
    for (const targetPage of [r296TargetZX, r296TargetXZ]) {
      const d = diffExtractionResults({ baselinePage: r296Base, targetPage, revisionsById: r296Revs, strategy: 'CATALOG' })
      expect(d.stats.recordsMatched).toBe(2)
      expect(d.stats.lost).toBe(0)
      expect(d.stats.newlyFound).toBe(0)
    }

    // R29-7: Object-array changes whose flattened summaries collide (`[{"author":"Ada","editor":null}]`
    // vs `[{"author":null,"editor":"Ada"}]`) must surface property-labeled readings in both activeText
    // and compositeEntries so UI and exports stay verifiable.
    const r297Node = {
      id: 'f-people',
      name: 'people',
      type: 'array' as const,
      children: [
        { id: 'c-author', name: 'author', type: 'string' as const },
        { id: 'c-editor', name: 'editor', type: 'string' as const },
      ],
    }
    const r297Rev = makeSchema('r297-r1', 1, 'document', [r297Node])
    const r297Diff = diffExtractionResults({
      baselinePage: makePage('r297-b', 'r297-r1', [
        makeValue('f-people', 'people', [{ author: 'Ada', editor: null }], { schemaRevisionId: 'r297-r1', node: r297Node }),
      ]),
      targetPage: makePage('r297-t', 'r297-r1', [
        makeValue('f-people', 'people', [{ author: null, editor: 'Ada' }], { schemaRevisionId: 'r297-r1', node: r297Node }),
      ]),
      revisionsById: new Map([['r297-r1', r297Rev]]),
      strategy: 'ARTICLE',
    })
    const r297Row = r297Diff.records[0]!.rows[0]!
    expect(r297Row.status).toBe('changed')
    expect(r297Row.baseline.activeText).toBe('author: Ada')
    expect(r297Row.target.activeText).toBe('editor: Ada')
    expect(r297Row.compositeEntries?.[0]?.baselineText).toBe('author: Ada')
    expect(r297Row.compositeEntries?.[0]?.targetText).toBe('editor: Ada')

    // R30-1: Reviewed comparison must NEVER crash when a rejected value (`rawValue === undefined`,
    // activeText === 'Rejected') collides with a literal string reading `"Rejected"` in either direction.
    const r301Node: SchemaNode = { id: 'f-status', name: 'status', type: 'string' }
    const r301Rev = makeSchema('r301-r1', 1, 'document', [r301Node])
    const r301RejectedPage = makePage('r301-rej', 'r301-r1', [
      makeValue('f-status', 'status', 'Pending', {
        schemaRevisionId: 'r301-r1',
        node: r301Node,
        correction: {
          version: 1,
          decision: { action: 'REJECTED' },
          links: [],
        } as unknown as SavedValue['correction'],
      }),
    ])
    const r301LiteralPage = makePage('r301-lit', 'r301-r1', [
      makeValue('f-status', 'status', 'Rejected', { schemaRevisionId: 'r301-r1', node: r301Node }),
    ])
    const r301Fwd = diffExtractionResults({
      baselinePage: r301RejectedPage,
      targetPage: r301LiteralPage,
      revisionsById: new Map([['r301-r1', r301Rev]]),
      strategy: 'ARTICLE',
      basis: 'reviewed',
    })
    expect(r301Fwd.records[0]!.rows[0]!.status).toBe('changed')
    expect(r301Fwd.records[0]!.rows[0]!.baseline.activeText).toBe('Rejected')
    expect(r301Fwd.records[0]!.rows[0]!.target.activeText).toBe('"Rejected"')
    const r301RevDiff = diffExtractionResults({
      baselinePage: r301LiteralPage,
      targetPage: r301RejectedPage,
      revisionsById: new Map([['r301-r1', r301Rev]]),
      strategy: 'ARTICLE',
      basis: 'reviewed',
    })
    expect(r301RevDiff.records[0]!.rows[0]!.status).toBe('changed')
    expect(r301RevDiff.records[0]!.rows[0]!.baseline.activeText).toBe('"Rejected"')
    expect(r301RevDiff.records[0]!.rows[0]!.target.activeText).toBe('Rejected')

    // R30-2: `collectReferencedRevisionIds` includes non-retired placeholder-only revisions in `allToFetch`
    // for alignment while keeping `baselineProducing` / `targetProducing` strictly producing-only.
    const r302Refs = collectReferencedRevisionIds({
      baselinePage: makePage('r302-b', 'r302-r2', [
        makeValue('A', 'headline', null, { id: 'v1', processing: 'unprocessed', schemaRevisionId: 'r302-r1' }),
        makeValue('A', 'title', 'Same', { id: 'v2', schemaRevisionId: 'r302-r2' }),
      ]),
      targetPage: makePage('r302-t', 'r302-r3', [
        makeValue('C', 'title', 'Same', { id: 'v3', schemaRevisionId: 'r302-r3' }),
      ]),
    })
    expect(r302Refs.allToFetch).toContain('r302-r1')
    expect(r302Refs.placeholderRevisionIds).toEqual(['r302-r1'])
    expect(r302Refs.baselineProducing).toEqual(['r302-r2'])
    expect(r302Refs.targetProducing).toEqual(['r302-r3'])

    // R30-3: Authoritative `revisionPairDiffs` for nested transitive renames (`r295-r1 -> r295-r3`)
    // must match row classification (`modified: renamed`, no spurious `added`/`removed`) in BOTH directions.
    for (const [bPage, tPage, fromId, toId] of [
      [r295P1, r295P2, 'r295-r1', 'r295-r3'],
      [r295P2, r295P1, 'r295-r3', 'r295-r1'],
    ] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r295Revs, strategy: 'CATALOG' })
      const pair = d.revisionPairDiffs.find((p) => p.baselineRevisionId === fromId && p.targetRevisionId === toId)!
      expect(pair.diff.changes.map((c) => c.kind)).toEqual(['modified'])
      expect(pair.diff.changes[0]!.details).toContain('renamed')
    }

    // R30-4: Maximum-cardinality bipartite recordIdentity matching finds BOTH valid conflict-free matches
    // (`E1 <-> L2` via shelf Y, `E2 <-> L1` via barcode S) instead of greedily committing `E1 <-> L1`
    // via code A, regardless of identifier renaming (`A` vs `Z`), input order, or swapped sides.
    const r304R1 = makeSchema('r304-r1', 1, 'records', [
      { id: 'f-code', name: 'code', type: 'string', recordIdentity: true },
      { id: 'f-shelf', name: 'shelf', type: 'string' },
      { id: 'f-barcode', name: 'barcode', type: 'string' },
    ])
    const r304R2 = makeSchema('r304-r2', 2, 'records', [
      { id: 'f-code', name: 'code', type: 'string' },
      { id: 'f-shelf', name: 'shelf', type: 'string', recordIdentity: true },
      { id: 'f-barcode', name: 'barcode', type: 'string' },
    ])
    const r304R3 = makeSchema('r304-r3', 3, 'records', [
      { id: 'f-code', name: 'code', type: 'string' },
      { id: 'f-shelf', name: 'shelf', type: 'string' },
      { id: 'f-barcode', name: 'barcode', type: 'string', recordIdentity: true },
    ])
    const r304Revs = new Map([['r304-r1', r304R1], ['r304-r2', r304R2], ['r304-r3', r304R3]])
    for (const sharedCode of ['A', 'Z']) {
      const e1Vals = [
        makeValue('f-code', 'code', sharedCode, { id: 'e1c', recordId: 'e-1', path: ['records', 0, 'code'], schemaRevisionId: 'r304-r1', node: r304R1.schemaNodes[0]! }),
        makeValue('f-shelf', 'shelf', 'Y', { id: 'e1s', recordId: 'e-1', path: ['records', 0, 'shelf'], schemaRevisionId: 'r304-r2', node: r304R2.schemaNodes[1]! }),
      ]
      const e2Vals = [
        makeValue('f-shelf', 'shelf', 'W', { id: 'e2s', recordId: 'e-2', path: ['records', 1, 'shelf'], schemaRevisionId: 'r304-r1', node: r304R1.schemaNodes[1]! }),
        makeValue('f-barcode', 'barcode', 'S', { id: 'e2b', recordId: 'e-2', path: ['records', 1, 'barcode'], schemaRevisionId: 'r304-r3', node: r304R3.schemaNodes[2]! }),
      ]
      const l1Vals = [
        makeValue('f-code', 'code', sharedCode, { id: 'l1c', recordId: 'l-1', path: ['records', 0, 'code'], schemaRevisionId: 'r304-r1', node: r304R1.schemaNodes[0]! }),
        makeValue('f-barcode', 'barcode', 'S', { id: 'l1b', recordId: 'l-1', path: ['records', 0, 'barcode'], schemaRevisionId: 'r304-r3', node: r304R3.schemaNodes[2]! }),
      ]
      const l2Vals = [
        makeValue('f-shelf', 'shelf', 'Y', { id: 'l2s', recordId: 'l-2', path: ['records', 1, 'shelf'], schemaRevisionId: 'r304-r2', node: r304R2.schemaNodes[1]! }),
      ]
      const baseNormal = makePage('r304-b', 'r304-r3', [...e1Vals, ...e2Vals])
      const targetNormal = makePage('r304-t', 'r304-r3', [...l1Vals, ...l2Vals])
      const targetReversed = makePage('r304-tr', 'r304-r3', [...l2Vals, ...l1Vals])
      for (const [bPage, tPage] of [
        [baseNormal, targetNormal],
        [baseNormal, targetReversed],
        [targetNormal, baseNormal],
      ] as const) {
        const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r304Revs, strategy: 'CATALOG' })
        expect(d.stats.recordsMatched).toBe(2)
        expect(d.stats.recordsOnlyBaseline).toBe(0)
        expect(d.stats.recordsOnlyTarget).toBe(0)
      }
    }

    // R30-6: Nested unresolved Value Disagreements on an otherwise empty object (`{ year: null }`)
    // must surface path-qualified alternatives in `activeText` while respecting `basis`.
    const r306Node: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'year', type: 'integer' }],
    }
    const r306Rev = makeSchema('r306-r1', 1, 'document', [r306Node])
    const r306B = makePage('r306-b', 'r306-r1', [
      makeValue('f-pub', 'publication', { year: null }, {
        schemaRevisionId: 'r306-r1',
        node: r306Node,
        disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
      } as Partial<SavedValue>),
    ])
    const r306T = makePage('r306-t', 'r306-r1', [
      makeValue('f-pub', 'publication', { year: null }, {
        schemaRevisionId: 'r306-r1',
        node: r306Node,
        disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1902, segments: ['p1_s3'] }] }],
      } as Partial<SavedValue>),
    ])
    const r306Diff = diffExtractionResults({
      baselinePage: r306B,
      targetPage: r306T,
      revisionsById: new Map([['r306-r1', r306Rev]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    expect(r306Diff.records[0]!.rows[0]!.status).toBe('changed')
    expect(r306Diff.records[0]!.rows[0]!.baseline.activeText).toBe('year: 1900 or 1901')
    expect(r306Diff.records[0]!.rows[0]!.target.activeText).toBe('year: 1900 or 1902')

    // R31-2: Regenerating the parent UUID too (`P:book { A:headline } -> P:book { A:title } -> Q:book { B:title }`)
    // must keep `revisionPairDiffs` for `r1 -> r3` consistent (`modified: renamed`, no added/removed).
    const r312R1 = makeSchema('r312-r1', 1, 'records', [
      { id: 'P', name: 'book', type: 'object', children: [{ id: 'A', name: 'headline', type: 'string' }] },
    ])
    const r312R2 = makeSchema('r312-r2', 2, 'records', [
      { id: 'P', name: 'book', type: 'object', children: [{ id: 'A', name: 'title', type: 'string' }] },
    ])
    const r312R3 = makeSchema('r312-r3', 3, 'records', [
      { id: 'Q', name: 'book', type: 'object', children: [{ id: 'B', name: 'title', type: 'string' }] },
    ])
    const r312P1 = makePage('r312-p1', 'r312-r1', [
      makeValue('P', 'book', { headline: 'Alpha' }, { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r312-r1', node: r312R1.schemaNodes[0]! }),
      makeValue('P', 'book', { headline: 'Beta' }, { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r312-r1', node: r312R1.schemaNodes[0]! }),
    ])
    const r312P2 = makePage('r312-p2', 'r312-r3', [
      makeValue('P', 'book', { title: 'Alpha' }, { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r312-r2', node: r312R2.schemaNodes[0]! }),
      makeValue('Q', 'book', { title: 'Beta' }, { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r312-r3', node: r312R3.schemaNodes[0]! }),
    ])
    const r312Revs = new Map([['r312-r1', r312R1], ['r312-r2', r312R2], ['r312-r3', r312R3]])
    for (const [bPage, tPage, fromId, toId] of [
      [r312P1, r312P2, 'r312-r1', 'r312-r3'],
      [r312P2, r312P1, 'r312-r3', 'r312-r1'],
    ] as const) {
      const d = diffExtractionResults({ baselinePage: bPage, targetPage: tPage, revisionsById: r312Revs, strategy: 'CATALOG' })
      const rec2Row = d.records.find((r) => r.alignment === 'matched' && r.key.includes('rec-2'))!.rows[0]!
      expect(rec2Row.status).toBe('unchanged')
      expect(rec2Row.fieldChanges.map((c) => c.kind)).toEqual(['modified'])
      const pair = d.revisionPairDiffs.find((p) => p.baselineRevisionId === fromId && p.targetRevisionId === toId)!
      expect(pair.diff.changes.map((c) => c.kind)).toEqual(['modified'])
      expect(pair.diff.changes[0]!.details).toContain('renamed')
    }

    // R31-4: Renaming a disputed integer child (`publication.year` -> `publication.date`, same immutable ID)
    // must STILL surface both path-qualified unresolved alternative sets in `activeText` (not `{"year":null}`).
    const r314Node1: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'year', type: 'integer' }],
    }
    const r314Node2: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'date', type: 'integer' }],
    }
    const r314R1 = makeSchema('r314-r1', 1, 'document', [r314Node1])
    const r314R2 = makeSchema('r314-r2', 2, 'document', [r314Node2])
    const r314B = makePage('r314-b', 'r314-r1', [
      makeValue('f-pub', 'publication', { year: null }, {
        schemaRevisionId: 'r314-r1',
        node: r314Node1,
        disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
      } as Partial<SavedValue>),
    ])
    const r314T = makePage('r314-t', 'r314-r2', [
      makeValue('f-pub', 'publication', { date: null }, {
        schemaRevisionId: 'r314-r2',
        node: r314Node2,
        disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1902, segments: ['p1_s3'] }] }],
      } as Partial<SavedValue>),
    ])
    for (const basis of ['model', 'reviewed'] as const) {
      const d = diffExtractionResults({
        baselinePage: r314B,
        targetPage: r314T,
        revisionsById: new Map([['r314-r1', r314R1], ['r314-r2', r314R2]]),
        strategy: 'ARTICLE',
        basis,
      })
      const row = d.records[0]!.rows[0]!
      expect(row.status).toBe('changed')
      expect(row.baseline.activeText).toBe('year: 1900 or 1901')
      expect(row.target.activeText).toBe('date: 1900 or 1902')
    }

    // R32-2: Typed disagreement changes (`[1900, 1901]` vs `["1900", "1901"]`) and separator
    // collisions (`["1900 or 1901", "1902"]` vs `["1900", "1901 or 1902"]`) must upgrade both
    // `activeText` and `disagreementPlaces` to typed JSON instead of collapsing to identical text.
    const r322IntNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'year', type: 'integer' }],
    }
    const r322StrNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'year', type: 'string' }],
    }
    const r322R1 = makeSchema('r322-r1', 1, 'document', [r322IntNode])
    const r322R2 = makeSchema('r322-r2', 2, 'document', [r322StrNode])
    const r322TypedDiff = diffExtractionResults({
      baselinePage: makePage('r322-b', 'r322-r1', [
        makeValue('f-pub', 'publication', { year: null }, {
          schemaRevisionId: 'r322-r1',
          node: r322IntNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r322-t', 'r322-r2', [
        makeValue('f-pub', 'publication', { year: null }, {
          schemaRevisionId: 'r322-r2',
          node: r322StrNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: '1900', segments: ['p1_s1'] }, { value: '1901', segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r322-r1', r322R1], ['r322-r2', r322R2]]),
      strategy: 'ARTICLE',
    })
    const r322TypedRow = r322TypedDiff.records[0]!.rows[0]!
    expect(r322TypedRow.status).toBe('changed')
    expect(r322TypedRow.baseline.activeText).toBe('year: [1900, 1901]')
    expect(r322TypedRow.target.activeText).toBe('year: ["1900", "1901"]')
    expect(r322TypedRow.baseline.disagreementPlaces[0]!.alternatives.map((a) => a.text)).toEqual(['1900', '1901'])
    expect(r322TypedRow.target.disagreementPlaces[0]!.alternatives.map((a) => a.text)).toEqual(['"1900"', '"1901"'])

    const r322SepDiff = diffExtractionResults({
      baselinePage: makePage('r322-sb', 'r322-r2', [
        makeValue('f-pub', 'publication', { year: null }, {
          schemaRevisionId: 'r322-r2',
          node: r322StrNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: '1900 or 1901', segments: ['p1_s1'] }, { value: '1902', segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r322-st', 'r322-r2', [
        makeValue('f-pub', 'publication', { year: null }, {
          schemaRevisionId: 'r322-r2',
          node: r322StrNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: '1900', segments: ['p1_s1'] }, { value: '1901 or 1902', segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r322-r2', r322R2]]),
      strategy: 'ARTICLE',
    })
    const r322SepRow = r322SepDiff.records[0]!.rows[0]!
    expect(r322SepRow.status).toBe('changed')
    expect(r322SepRow.baseline.activeText).toBe('year: ["1900 or 1901", "1902"]')
    expect(r322SepRow.target.activeText).toBe('year: ["1900", "1901 or 1902"]')

    // R32-3: A sibling table-cell edit while a Value Disagreement remains PENDING must preserve
    // the contested decision classification AND still surface the unresolved alternatives in summaries.
    const r323Node: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [
        { id: 'c-yr', name: 'year', type: 'integer' },
        { id: 'c-auth', name: 'authors', type: 'array', children: [{ id: 'c-name', name: 'name', type: 'string' }] },
      ],
    }
    const r323Rev = makeSchema('r323-r1', 1, 'document', [r323Node])
    const r323Diff = diffExtractionResults({
      baselinePage: makePage('r323-b', 'r323-r1', [
        makeValue('f-pub', 'publication', { year: null, authors: [{ name: 'Ada' }] }, {
          schemaRevisionId: 'r323-r1',
          node: r323Node,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
          editedCells: [{ path: ['document', 'publication', 'authors', 0, 'name'], value: 'Ada Lovelace' }],
          correction: { version: 1, decision: { action: 'PENDING' }, links: [] } as unknown as SavedValue['correction'],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r323-t', 'r323-r1', [
        makeValue('f-pub', 'publication', { year: null, authors: [{ name: 'Ada' }] }, {
          schemaRevisionId: 'r323-r1',
          node: r323Node,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
          editedCells: [{ path: ['document', 'publication', 'authors', 0, 'name'], value: 'Grace Hopper' }],
          correction: { version: 2, decision: { action: 'PENDING' }, links: [] } as unknown as SavedValue['correction'],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r323-r1', r323Rev]]),
      strategy: 'ARTICLE',
      basis: 'reviewed',
    })
    const r323Row = r323Diff.records[0]!.rows[0]!
    expect(r323Row.status).toBe('changed')
    expect(r323Row.baseline.decisionKind).toBe('contested')
    expect(r323Row.baseline.decisionLabel).toBe('Different readings (cells edited)')
    expect(r323Row.target.decisionKind).toBe('contested')
    expect(r323Row.target.decisionLabel).toBe('Different readings (cells edited)')
    expect(r323Row.baseline.activeText).toContain('year: 1900 or 1901')
    expect(r323Row.target.activeText).toContain('year: 1900 or 1901')

    // R33-2: A disagreement (`{year: null}` with `"1900"` / `"1901"`) vs a single literal reading
    // (`{year: "1900 or 1901"}`) must never render identical `activeText` summaries.
    const r332Diff = diffExtractionResults({
      baselinePage: makePage('r332-b', 'r322-r2', [
        makeValue('f-pub', 'publication', { year: null }, {
          schemaRevisionId: 'r322-r2',
          node: r322StrNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: '1900', segments: ['p1_s1'] }, { value: '1901', segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r332-t', 'r322-r2', [
        makeValue('f-pub', 'publication', { year: '1900 or 1901' }, {
          schemaRevisionId: 'r322-r2',
          node: r322StrNode,
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r322-r2', r322R2]]),
      strategy: 'ARTICLE',
    })
    const r332Row = r332Diff.records[0]!.rows[0]!
    expect(r332Row.status).toBe('changed')
    expect(r332Row.baseline.activeText).not.toBe(r332Row.target.activeText)
    expect(r332Row.baseline.activeText).toContain('Different readings')
    expect(r332Row.baseline.activeText).toContain('["1900", "1901"]')
    expect(r332Row.target.activeText).toBe('year: 1900 or 1901')

    // R33-3: Disagreements on colliding dotted paths (`["original.year"]` vs `["original","year"]`)
    // must upgrade both `activeText` and `disagreementPlaces.part` to lossless JSON path arrays.
    const r333Node: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [
        { id: 'c-lang', name: 'language', type: 'string' },
        { id: 'c-dotted', name: 'original.year', type: 'integer' },
        { id: 'c-orig', name: 'original', type: 'object', children: [{ id: 'c-yr', name: 'year', type: 'integer' }] },
      ],
    }
    const r333Rev = makeSchema('r333-r1', 1, 'document', [r333Node])
    const r333Val = { language: 'Latin', 'original.year': null, original: { year: null } }
    const r333Diff = diffExtractionResults({
      baselinePage: makePage('r333-b', 'r333-r1', [
        makeValue('f-pub', 'publication', r333Val, {
          schemaRevisionId: 'r333-r1',
          node: r333Node,
          disagreement: [{ path: ['c-dotted'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r333-t', 'r333-r1', [
        makeValue('f-pub', 'publication', r333Val, {
          schemaRevisionId: 'r333-r1',
          node: r333Node,
          disagreement: [{ path: ['c-orig', 'c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r333-r1', r333Rev]]),
      strategy: 'ARTICLE',
    })
    const r333Row = r333Diff.records[0]!.rows[0]!
    expect(r333Row.status).toBe('changed')
    expect(r333Row.baseline.activeText).toContain('["original.year"]')
    expect(r333Row.target.activeText).toContain('["original","year"]')
    expect(r333Row.baseline.disagreementPlaces[0]!.part).toBe('["original.year"]')
    expect(r333Row.target.disagreementPlaces[0]!.part).toBe('["original","year"]')

    // R33-5: Large reprocessed Catalog comparison (4,000 records with differing recordIds and
    // unique declared `recordIdentity` values) must match in linear time via indexed 1-to-1 fast path.
    const r335Nodes: SchemaNode[] = [
      { id: 'f-code', name: 'code', type: 'string', recordIdentity: true },
      { id: 'f-val', name: 'title', type: 'string' },
    ]
    const r335Rev = makeSchema('r335-r1', 1, 'records', r335Nodes)
    const r335BaseVals: SavedValue[] = []
    const r335TargetVals: SavedValue[] = []
    for (let i = 0; i < 4000; i += 1) {
      r335BaseVals.push(
        makeValue('f-code', 'code', `ID-${i}`, { id: `bc-${i}`, recordId: `old-rec-${i}`, path: ['records', i, 'code'], schemaRevisionId: 'r335-r1', node: r335Nodes[0]! }),
        makeValue('f-val', 'title', `Title-${i}`, { id: `bv-${i}`, recordId: `old-rec-${i}`, path: ['records', i, 'title'], schemaRevisionId: 'r335-r1', node: r335Nodes[1]! }),
      )
      r335TargetVals.push(
        makeValue('f-code', 'code', `ID-${i}`, { id: `tc-${i}`, recordId: `new-rec-${i}`, path: ['records', i, 'code'], schemaRevisionId: 'r335-r1', node: r335Nodes[0]! }),
        makeValue('f-val', 'title', i === 0 ? 'Changed-0' : `Title-${i}`, { id: `tv-${i}`, recordId: `new-rec-${i}`, path: ['records', i, 'title'], schemaRevisionId: 'r335-r1', node: r335Nodes[1]! }),
      )
    }
    const r335Start = performance.now()
    const r335Diff = diffExtractionResults({
      baselinePage: makePage('r335-b', 'r335-r1', r335BaseVals),
      targetPage: makePage('r335-t', 'r335-r1', r335TargetVals),
      revisionsById: new Map([['r335-r1', r335Rev]]),
      strategy: 'CATALOG',
    })
    const r335ElapsedMs = performance.now() - r335Start
    expect(r335Diff.stats.recordsMatched).toBe(4000)
    expect(r335Diff.stats.changed).toBe(1)
    expect(r335ElapsedMs).toBeLessThan(1000)

    // R34-3: Dotted disagreement paths (`["original.year"]` vs `["original","year"]`) must use
    // lossless path arrays even when BOTH paths carry disagreements and alternatives differ.
    const r343Diff = diffExtractionResults({
      baselinePage: makePage('r343-b', 'r333-r1', [
        makeValue('f-pub', 'publication', r333Val, {
          schemaRevisionId: 'r333-r1',
          node: r333Node,
          disagreement: [
            { path: ['c-dotted'], alternatives: [{ value: 1870, segments: ['p1_s1'] }, { value: 1871, segments: ['p1_s2'] }] },
            { path: ['c-orig', 'c-yr'], alternatives: [{ value: 1900, segments: ['p1_s3'] }, { value: 1901, segments: ['p1_s4'] }] },
          ],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r343-t', 'r333-r1', [
        makeValue('f-pub', 'publication', r333Val, {
          schemaRevisionId: 'r333-r1',
          node: r333Node,
          disagreement: [
            { path: ['c-dotted'], alternatives: [{ value: 1870, segments: ['p1_s1'] }, { value: 1871, segments: ['p1_s2'] }] },
            { path: ['c-orig', 'c-yr'], alternatives: [{ value: 1902, segments: ['p1_s3'] }, { value: 1901, segments: ['p1_s4'] }] },
          ],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r333-r1', r333Rev]]),
      strategy: 'ARTICLE',
    })
    const r343Row = r343Diff.records[0]!.rows[0]!
    expect(r343Row.status).toBe('changed')
    expect(r343Row.baseline.activeText).toContain('["original.year"]')
    expect(r343Row.baseline.activeText).toContain('["original","year"]')
    expect(r343Row.baseline.disagreementPlaces.map((p) => p.part)).toEqual(['["original.year"]', '["original","year"]'])
    expect(r343Row.target.disagreementPlaces.map((p) => p.part)).toEqual(['["original.year"]', '["original","year"]'])

    // R34-5: 4,000 unmatched reprocessed Catalog records with regenerated identity UUID and disjoint
    // identifier values (`ID-i` vs `IDi`) must skip incompatible fallback eligibility in O(L + R).
    const r345TargetNodes: SchemaNode[] = [
      { id: 'f-code-v2', name: 'code', type: 'string', recordIdentity: true },
      { id: 'f-val', name: 'title', type: 'string' },
    ]
    const r345TargetRev = makeSchema('r345-r2', 2, 'records', r345TargetNodes)
    const r345TargetVals: SavedValue[] = []
    for (let i = 0; i < 4000; i += 1) {
      r345TargetVals.push(
        makeValue('f-code-v2', 'code', `ID${i}`, { id: `u-tc-${i}`, recordId: `reproc-rec-${i}`, path: ['records', i, 'code'], schemaRevisionId: 'r345-r2', node: r345TargetNodes[0]! }),
        makeValue('f-val', 'title', `Title-${i}`, { id: `u-tv-${i}`, recordId: `reproc-rec-${i}`, path: ['records', i, 'title'], schemaRevisionId: 'r345-r2', node: r345TargetNodes[1]! }),
      )
    }
    const r345Start = performance.now()
    const r345Diff = diffExtractionResults({
      baselinePage: makePage('r345-b', 'r335-r1', r335BaseVals),
      targetPage: makePage('r345-t', 'r345-r2', r345TargetVals),
      revisionsById: new Map([['r335-r1', r335Rev], ['r345-r2', r345TargetRev]]),
      strategy: 'CATALOG',
      sameSourceGeneration: false,
    })
    const r345ElapsedMs = performance.now() - r345Start
    expect(r345Diff.stats.recordsMatched).toBe(0)
    expect(r345Diff.stats.recordsOnlyBaseline).toBe(4000)
    expect(r345Diff.stats.recordsOnlyTarget).toBe(4000)
    expect(r345ElapsedMs).toBeLessThan(1000)

    // R35-2: Repeated identical extracted identities (`450 x 450` all "Unknown" with differing
    // recordIds) must fast-path in O(L + R) instead of building a 202,500-edge flow graph.
    const r352BaseVals: SavedValue[] = []
    const r352TargetVals: SavedValue[] = []
    for (let i = 0; i < 450; i += 1) {
      r352BaseVals.push(
        makeValue('f-code', 'code', 'Unknown', { id: `u-b-${i}`, recordId: `rep-b-${i}`, path: ['records', i, 'code'], schemaRevisionId: 'r335-r1', node: r335Nodes[0]! }),
      )
      r352TargetVals.push(
        makeValue('f-code', 'code', 'Unknown', { id: `u-t-${i}`, recordId: `rep-t-${i}`, path: ['records', i, 'code'], schemaRevisionId: 'r335-r1', node: r335Nodes[0]! }),
      )
    }
    const r352Start = performance.now()
    const r352Diff = diffExtractionResults({
      baselinePage: makePage('r352-b', 'r335-r1', r352BaseVals),
      targetPage: makePage('r352-t', 'r335-r1', r352TargetVals),
      revisionsById: new Map([['r335-r1', r335Rev]]),
      strategy: 'CATALOG',
      sameSourceGeneration: false,
    })
    const r352ElapsedMs = performance.now() - r352Start
    expect(r352Diff.stats.recordsMatched).toBe(450)
    expect(r352ElapsedMs).toBeLessThan(250)

    // R35-3: Unchanged large object arrays (50 documents x 200 objects x 6 fields) must short-circuit
    // LCS in O(n), and changed 200-object arrays with 1 edited item must stay fast via cached child
    // alignment and prefix/suffix trimming.
    const r353ItemFields: SchemaNode[] = Array.from({ length: 6 }, (_, i) => ({
      id: `c-${i}`,
      name: `prop_${i}`,
      type: 'string',
    }))
    const r353ArrNode: SchemaNode = { id: 'f-items', name: 'items', type: 'array', children: r353ItemFields }
    const r353Rev = makeSchema('r353-r1', 1, 'document', [r353ArrNode])
    const r353Items = Array.from({ length: 200 }, (_, i) => ({
      prop_0: `a-${i}`,
      prop_1: `b-${i}`,
      prop_2: `c-${i}`,
      prop_3: `d-${i}`,
      prop_4: `e-${i}`,
      prop_5: `f-${i}`,
    }))
    const r353Page1 = makePage('r353-p1', 'r353-r1', [
      makeValue('f-items', 'items', r353Items, { schemaRevisionId: 'r353-r1', node: r353ArrNode }),
    ])
    const r353Page2 = makePage('r353-p2', 'r353-r1', [
      makeValue('f-items', 'items', r353Items.map((o) => ({ ...o })), { schemaRevisionId: 'r353-r1', node: r353ArrNode }),
    ])
    const r353Revs = new Map([['r353-r1', r353Rev]])
    const r353Start = performance.now()
    for (let doc = 0; doc < 50; doc += 1) {
      const d = diffExtractionResults({
        baselinePage: r353Page1,
        targetPage: r353Page2,
        revisionsById: r353Revs,
        strategy: 'ARTICLE',
      })
      expect(d.stats.changed).toBe(0)
      expect(d.records[0]!.rows[0]!.compositeEntries).toHaveLength(200)
    }
    const r353ElapsedMs = performance.now() - r353Start
    expect(r353ElapsedMs).toBeLessThan(1000)

    const r353EditedItems = r353Items.map((o, i) => (i === 100 ? { ...o, prop_3: 'EDITED' } : { ...o }))
    const r353Changed = diffExtractionResults({
      baselinePage: r353Page1,
      targetPage: makePage('r353-p3', 'r353-r1', [
        makeValue('f-items', 'items', r353EditedItems, { schemaRevisionId: 'r353-r1', node: r353ArrNode }),
      ]),
      revisionsById: r353Revs,
      strategy: 'ARTICLE',
    })
    const r353Entries = r353Changed.records[0]!.rows[0]!.compositeEntries!
    expect(r353Entries).toHaveLength(200)
    expect(r353Entries.filter((e) => e.status === 'changed')).toHaveLength(1)
    expect(r353Entries[100]!.status).toBe('changed')

    // R36-3: One record with an unmatched extra historical identity candidate (`shelf="Y"` under R2)
    // must NOT defeat the homogeneous repeated-key fast path for the 450x "Unknown" bucket.
    const r363R2Nodes: SchemaNode[] = [
      { id: 'f-code', name: 'code', type: 'string' },
      { id: 'f-shelf', name: 'shelf', type: 'string', recordIdentity: true },
    ]
    const r363R2 = makeSchema('r363-r2', 2, 'records', r363R2Nodes)
    const r363BaseVals: SavedValue[] = [
      ...r352BaseVals,
      makeValue('f-shelf', 'shelf', 'Y', { id: 'u-shelf-0', recordId: 'rep-b-0', path: ['records', 0, 'shelf'], schemaRevisionId: 'r363-r2', node: r363R2Nodes[1]! }),
    ]
    const r363Start = performance.now()
    const r363Diff = diffExtractionResults({
      baselinePage: makePage('r363-b', 'r363-r2', r363BaseVals),
      targetPage: makePage('r363-t', 'r335-r1', r352TargetVals),
      revisionsById: new Map([['r335-r1', r335Rev], ['r363-r2', r363R2]]),
      strategy: 'CATALOG',
      sameSourceGeneration: false,
    })
    const r363ElapsedMs = performance.now() - r363Start
    expect(r363Diff.stats.recordsMatched).toBe(450)
    expect(r363ElapsedMs).toBeLessThan(250)

    // R36-4: Nested object arrays (`items[].meta.{prop_0..prop_5}`) edited at both ends (0 and 199)
    // must precompile nested comparators recursively instead of rebuilding `alignChildSlots` inside LCS.
    const r364MetaNode: SchemaNode = { id: 'c-meta', name: 'meta', type: 'object', children: r353ItemFields }
    const r364ArrNode: SchemaNode = { id: 'f-items', name: 'items', type: 'array', children: [r364MetaNode] }
    const r364Rev = makeSchema('r364-r1', 1, 'document', [r364ArrNode])
    const r364Items = r353Items.map((m) => ({ meta: { ...m } }))
    const r364Edited = r364Items.map((item, i) =>
      i === 0 || i === 199 ? { meta: { ...item.meta, prop_3: `EDITED-${i}` } } : { meta: { ...item.meta } },
    )
    const r364P1 = makePage('r364-p1', 'r364-r1', [
      makeValue('f-items', 'items', r364Items, { schemaRevisionId: 'r364-r1', node: r364ArrNode }),
    ])
    const r364P2 = makePage('r364-p2', 'r364-r1', [
      makeValue('f-items', 'items', r364Edited, { schemaRevisionId: 'r364-r1', node: r364ArrNode }),
    ])
    const r364Revs = new Map([['r364-r1', r364Rev]])
    const r364Start = performance.now()
    for (let doc = 0; doc < 50; doc += 1) {
      const d = diffExtractionResults({
        baselinePage: r364P1,
        targetPage: r364P2,
        revisionsById: r364Revs,
        strategy: 'ARTICLE',
      })
      const entries = d.records[0]!.rows[0]!.compositeEntries!
      expect(entries.filter((e) => e.status === 'changed')).toHaveLength(2)
    }
    const r364ElapsedMs = performance.now() - r364Start
    expect(r364ElapsedMs).toBeLessThan(1500)
  })

  it('avoids O(n^2) blowups in multi-candidate repeated-key matching, same-page/shared-anchor fallback, and wide regenerated-UUID Catalogs', () => {
    // 1. 449x "Unknown" + 1 record on each side with BOTH code="Unknown" and effective shelf="Y".
    // Profile compression + Dijkstra min-cost max-flow must pair the two-candidate record together
    // and match all 450 records well under 250ms (previously O(N^4) Bellman-Ford).
    const codeNode: SchemaNode = { id: 'f-code', name: 'code', type: 'string', recordIdentity: true }
    const shelfNode: SchemaNode = { id: 'f-shelf', name: 'shelf', type: 'string', recordIdentity: true }
    const rev1 = makeSchema('o2-r1', 1, 'records', [codeNode, shelfNode])
    const baseVals: SavedValue[] = []
    const targetVals: SavedValue[] = []
    for (let i = 0; i < 450; i += 1) {
      baseVals.push(
        makeValue('f-code', 'code', 'Unknown', {
          id: `b-code-${i}`,
          recordId: `b-rec-${i}`,
          path: ['records', i, 'code'],
          schemaRevisionId: 'o2-r1',
          node: codeNode,
        }),
      )
      targetVals.push(
        makeValue('f-code', 'code', 'Unknown', {
          id: `t-code-${i}`,
          recordId: `t-rec-${i}`,
          path: ['records', i, 'code'],
          schemaRevisionId: 'o2-r1',
          node: codeNode,
        }),
      )
    }
    baseVals.push(
      makeValue('f-shelf', 'shelf', 'Y', {
        id: 'b-shelf-449',
        recordId: 'b-rec-449',
        path: ['records', 449, 'shelf'],
        schemaRevisionId: 'o2-r1',
        node: shelfNode,
      }),
    )
    targetVals.push(
      makeValue('f-shelf', 'shelf', 'Y', {
        id: 't-shelf-0',
        recordId: 't-rec-0',
        path: ['records', 0, 'shelf'],
        schemaRevisionId: 'o2-r1',
        node: shelfNode,
      }),
    )
    const multiStart = performance.now()
    const multiDiff = diffExtractionResults({
      baselinePage: makePage('o2-b', 'o2-r1', baseVals),
      targetPage: makePage('o2-t', 'o2-r1', targetVals),
      revisionsById: new Map([['o2-r1', rev1]]),
      strategy: 'CATALOG',
      sameSourceGeneration: false,
    })
    expect(performance.now() - multiStart).toBeLessThan(300)
    expect(multiDiff.stats.recordsMatched).toBe(450)
    // Verify b-rec-449 (code=Unknown, shelf=Y) specifically paired with t-rec-0 (code=Unknown, shelf=Y)
    const shelfRec = multiDiff.records.find((r) => r.key === 't-rec-0')!
    expect(shelfRec.alignment).toBe('matched')
    expect(shelfRec.rows.find((r) => r.fieldId === 'f-shelf')?.status).toBe('unchanged')

    // 2. 500x500 Catalog without recordIdentity sharing page 1 and/or one table anchor `a_p1_s1`
    // must resolve in O(N log N) and preserve exact closest-index + Jaccard tie-breaking.
    const itemNode: SchemaNode = { id: 'f-item', name: 'item', type: 'string' }
    const catRev = makeSchema('o2-cat', 1, 'records', [itemNode])
    const anchorBaseVals: SavedValue[] = []
    const anchorTargetVals: SavedValue[] = []
    for (let i = 0; i < 500; i += 1) {
      anchorBaseVals.push(
        makeValue('f-item', 'item', `B-${i}`, {
          id: `ab-${i}`,
          recordId: `ab-rec-${i}`,
          path: ['records', i, 'item'],
          schemaRevisionId: 'o2-cat',
          node: itemNode,
          links: [{ resultPath: ['records', i, 'item'], evidenceAnchorId: 'a_p1_s1', precision: 'segment' }] as unknown as SavedValue['links'],
        }),
      )
      anchorTargetVals.push(
        makeValue('f-item', 'item', `B-${i}`, {
          id: `at-${i}`,
          recordId: `at-rec-${i}`,
          path: ['records', i, 'item'],
          schemaRevisionId: 'o2-cat',
          node: itemNode,
          links: [{ resultPath: ['records', i, 'item'], evidenceAnchorId: 'a_p1_s1', precision: 'segment' }] as unknown as SavedValue['links'],
        }),
      )
    }
    const anchorStart = performance.now()
    const anchorDiff = diffExtractionResults({
      baselinePage: makePage('o2-ab', 'o2-cat', anchorBaseVals),
      targetPage: makePage('o2-at', 'o2-cat', anchorTargetVals),
      revisionsById: new Map([['o2-cat', catRev]]),
      strategy: 'CATALOG',
      sameSourceGeneration: true,
    })
    expect(performance.now() - anchorStart).toBeLessThan(350)
    expect(anchorDiff.stats.recordsMatched).toBe(500)
    expect(anchorDiff.stats.changed).toBe(0)

    // Page-only fallback exactness: non-adjacent indices + multi-page priority over single-page.
    // b0(idx=0, p={1}), b2(idx=2, p={1}), b5(idx=5, p={1,2}) vs t1(idx=1, p={1}), t2(idx=2, p={1}), t0(idx=0, p={1,2})
    // Expected: (b5, t0) first (shared=2), then (b2, t2) (shared=1, dist=0), then (b0, t1) (shared=1, dist=1).
    const mkPageVal = (id: string, recordId: string, idx: number, val: string, pages: number[]) =>
      makeValue('f-item', 'item', val, {
        id,
        recordId,
        path: ['records', idx, 'item'],
        schemaRevisionId: 'o2-cat',
        node: itemNode,
        evidence: pages.map((p) => ({ anchorId: '', producer: { page: p, segment: `p${p}_s${idx}` } })) as SavedValue['evidence'],
      })
    const pageExactDiff = diffExtractionResults({
      baselinePage: makePage('o2-pb', 'o2-cat', [
        mkPageVal('pb0', 'pb-0', 0, 'Zero', [1]),
        mkPageVal('pb2', 'pb-2', 2, 'Two', [1]),
        mkPageVal('pb5', 'pb-5', 5, 'Multi', [1, 2]),
      ]),
      targetPage: makePage('o2-pt', 'o2-cat', [
        mkPageVal('pt0', 'pt-0', 0, 'Multi', [1, 2]),
        mkPageVal('pt1', 'pt-1', 1, 'Zero', [1]),
        mkPageVal('pt2', 'pt-2', 2, 'Two', [1]),
      ]),
      revisionsById: new Map([['o2-cat', catRev]]),
      strategy: 'CATALOG',
      sameSourceGeneration: true,
    })
    expect(pageExactDiff.stats.recordsMatched).toBe(3)
    expect(pageExactDiff.stats.changed).toBe(0)

    // 3. Wide regenerated-UUID Catalog (60 fields x 150 records) stays linear in Pass 1b alignment.
    const wideR1Nodes: SchemaNode[] = Array.from({ length: 60 }, (_, f) => ({
      id: `a-${f}`,
      name: `field_${f}`,
      type: 'string' as const,
    }))
    const wideR2Nodes: SchemaNode[] = Array.from({ length: 60 }, (_, f) => ({
      id: `b-${f}`,
      name: `field_${f}`,
      type: 'string' as const,
    }))
    const wideR1 = makeSchema('o2-wide-r1', 1, 'records', wideR1Nodes)
    const wideR2 = makeSchema('o2-wide-r2', 2, 'records', wideR2Nodes)
    const wideBaseVals: SavedValue[] = []
    const wideTargetVals: SavedValue[] = []
    for (let r = 0; r < 150; r += 1) {
      for (let f = 0; f < 60; f += 1) {
        wideBaseVals.push(
          makeValue(`a-${f}`, `field_${f}`, `val-${r}-${f}`, {
            id: `wb-${r}-${f}`,
            recordId: `w-rec-${r}`,
            path: ['records', r, `field_${f}`],
            schemaRevisionId: 'o2-wide-r1',
            node: wideR1Nodes[f]!,
          }),
        )
        wideTargetVals.push(
          makeValue(`b-${f}`, `field_${f}`, `val-${r}-${f}`, {
            id: `wt-${r}-${f}`,
            recordId: `w-rec-${r}`,
            path: ['records', r, `field_${f}`],
            schemaRevisionId: 'o2-wide-r2',
            node: wideR2Nodes[f]!,
          }),
        )
      }
    }
    const wideStart = performance.now()
    const wideDiff = diffExtractionResults({
      baselinePage: makePage('o2-wb', 'o2-wide-r1', wideBaseVals),
      targetPage: makePage('o2-wt', 'o2-wide-r2', wideTargetVals),
      revisionsById: new Map([['o2-wide-r1', wideR1], ['o2-wide-r2', wideR2]]),
      strategy: 'CATALOG',
    })
    expect(performance.now() - wideStart).toBeLessThan(800)
    expect(wideDiff.stats.recordsMatched).toBe(150)
    expect(wideDiff.stats.changed).toBe(0)

    // RF-1: Ambiguous equal-cost recordIdentity components must canonicalize orientation symmetrically
    // so Forward and Swapped produce identical unordered record pairs and identical changed stats.
    const rfR1 = makeSchema('rf1-r1', 1, 'records', [
      { id: 'f-code', name: 'code', type: 'string', recordIdentity: true },
      { id: 'f-shelf', name: 'shelf', type: 'string' },
      { id: 'f-title', name: 'title', type: 'string' },
    ])
    const rfR2 = makeSchema('rf1-r2', 2, 'records', [
      { id: 'f-code', name: 'code', type: 'string' },
      { id: 'f-shelf', name: 'shelf', type: 'string', recordIdentity: true },
      { id: 'f-title', name: 'title', type: 'string' },
    ])
    const rfEarlier = makePage('rf1-e', 'rf1-r2', [
      // E0: code=Z (identity @ R1), shelf=A (@ R1), title=Alpha (@ R1)
      makeValue('f-code', 'code', 'Z', { id: 'e0-c', recordId: 'E0', path: ['records', 0, 'code'], schemaRevisionId: 'rf1-r1', node: rfR1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'A', { id: 'e0-s', recordId: 'E0', path: ['records', 0, 'shelf'], schemaRevisionId: 'rf1-r1', node: rfR1.schemaNodes[1]! }),
      makeValue('f-title', 'title', 'Alpha', { id: 'e0-t', recordId: 'E0', path: ['records', 0, 'title'], schemaRevisionId: 'rf1-r1', node: rfR1.schemaNodes[2]! }),
      // E1: code=W (@ R2), shelf=B (identity @ R2), title=Beta (@ R2)
      makeValue('f-code', 'code', 'W', { id: 'e1-c', recordId: 'E1', path: ['records', 1, 'code'], schemaRevisionId: 'rf1-r2', node: rfR2.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'B', { id: 'e1-s', recordId: 'E1', path: ['records', 1, 'shelf'], schemaRevisionId: 'rf1-r2', node: rfR2.schemaNodes[1]! }),
      makeValue('f-title', 'title', 'Beta', { id: 'e1-t', recordId: 'E1', path: ['records', 1, 'title'], schemaRevisionId: 'rf1-r2', node: rfR2.schemaNodes[2]! }),
    ])
    const rfLater = makePage('rf1-l', 'rf1-r2', [
      // L0: code=Z (identity @ R1), shelf=B (identity @ R2), title=Alpha (@ R1)
      makeValue('f-code', 'code', 'Z', { id: 'l0-c', recordId: 'L0', path: ['records', 0, 'code'], schemaRevisionId: 'rf1-r1', node: rfR1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'B', { id: 'l0-s', recordId: 'L0', path: ['records', 0, 'shelf'], schemaRevisionId: 'rf1-r2', node: rfR2.schemaNodes[1]! }),
      makeValue('f-title', 'title', 'Alpha', { id: 'l0-t', recordId: 'L0', path: ['records', 0, 'title'], schemaRevisionId: 'rf1-r1', node: rfR1.schemaNodes[2]! }),
      // L1: code=W (identity @ R1), shelf=C (@ R1), title=Beta (@ R1)
      makeValue('f-code', 'code', 'W', { id: 'l1-c', recordId: 'L1', path: ['records', 1, 'code'], schemaRevisionId: 'rf1-r1', node: rfR1.schemaNodes[0]! }),
      makeValue('f-shelf', 'shelf', 'C', { id: 'l1-s', recordId: 'L1', path: ['records', 1, 'shelf'], schemaRevisionId: 'rf1-r1', node: rfR1.schemaNodes[1]! }),
      makeValue('f-title', 'title', 'Beta', { id: 'l1-t', recordId: 'L1', path: ['records', 1, 'title'], schemaRevisionId: 'rf1-r1', node: rfR1.schemaNodes[2]! }),
    ])
    const rfRevs = new Map([['rf1-r1', rfR1], ['rf1-r2', rfR2]])
    const rfFwd = diffExtractionResults({
      baselinePage: rfEarlier,
      targetPage: rfLater,
      revisionsById: rfRevs,
      strategy: 'CATALOG',
      sameSourceGeneration: false,
    })
    const rfRev = diffExtractionResults({
      baselinePage: rfLater,
      targetPage: rfEarlier,
      revisionsById: rfRevs,
      strategy: 'CATALOG',
      sameSourceGeneration: false,
    })
    const unorderedRecordPairs = (d: ReturnType<typeof diffExtractionResults>) =>
      d.records
        .map((rec) => {
          const bRecId = rec.rows.find((r) => r.baseline.value)?.baseline.value?.recordId ?? null
          const tRecId = rec.rows.find((r) => r.target.value)?.target.value?.recordId ?? null
          return [bRecId, tRecId].filter((x): x is string => x !== null).sort().join('<->')
        })
        .sort()
    expect(unorderedRecordPairs(rfFwd)).toEqual(unorderedRecordPairs(rfRev))
    expect(rfFwd.stats.recordsMatched).toBe(rfRev.stats.recordsMatched)
    expect(rfFwd.stats.changed).toBe(rfRev.stats.changed)
  })
})
