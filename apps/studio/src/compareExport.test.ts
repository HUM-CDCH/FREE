import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it, vi } from 'vitest'
import * as resultExport from 'extraction-result-export'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaNode } from 'extraction/schema'
import type { BatchExtraction } from '../shared/batchExtraction.contract'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import { diffBatchExtractions } from './batchComparison'
import {
  batchCompareExportBlob,
  batchCompareExportStem,
  buildBatchCompareTables,
  buildDocumentCompareTables,
  documentCompareExportBlob,
  downloadBatchCompareExport,
} from './compareExport'
import { diffExtractionResults } from './extractionResultDiff'

type SavedValue = DurablePage['values'][number]

function makeValue(
  fieldId: string,
  name: string,
  modelValue: unknown,
  overrides: Partial<SavedValue> = {},
): SavedValue {
  return {
    id: `v-${fieldId}`,
    recordId: 'rec-0',
    fieldId,
    path: ['document', name],
    selectionId: 'sel',
    schemaRevisionId: 'rev-1',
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

const schema1: SchemaRevision = {
  schemaRevisionId: 'rev-1',
  extractionSchemaId: 'schema-1',
  revisionNumber: 1,
  origin: 'researcher-edit',
  createdAt: '2026-12-01T10:00:00Z',
  stabilisedAt: null,
  recordDescription: 'Pamphlet',
  recordScope: 'records',
  schemaNodes: [
    { id: 'f-author', name: 'author', type: 'string' },
    { id: 'f-refs', name: 'references', type: 'array', itemType: 'string' },
  ],
}

const schema2: SchemaRevision = {
  ...schema1,
  schemaRevisionId: 'rev-2',
  revisionNumber: 2,
  schemaNodes: [
    { id: 'f-author', name: 'author', type: 'string', description: 'Full name' },
    { id: 'f-refs', name: 'references', type: 'array', itemType: 'string' },
    { id: 'f-shelf', name: 'shelfmark', type: 'string' },
  ],
}

async function readWorkbookXml(blob: Blob): Promise<Record<string, string>> {
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()))
  return Object.fromEntries(
    Object.entries(archive).map(([path, bytes]) => [path, strFromU8(bytes)]),
  )
}

describe('compareExport', () => {
  it('builds Document Compare CSV and XLSX with formula protection, 32k cell guard, and companion sheets', async () => {
    const longText = 'A'.repeat(32_050)
    const contestedValue = makeValue('f-author', 'author', null, {
      id: 'v-author-2',
      disagreement: [
        {
          path: [],
          alternatives: [
            { value: '=SUM(A1)', segments: ['p2_s1'] },
            { value: 'G. Rossi', segments: ['p3_s2'] },
          ],
        },
      ],
    } as Partial<SavedValue>)

    const p1 = makePage('ext-1', 'rev-1', [
      makeValue('f-author', 'author', '=SUM(A1)', { path: ['records', 0, 'author'], schemaRevisionId: 'rev-1' }),
      makeValue('f-refs', 'references', ['Ref 1', 'Ref 2'], {
        path: ['records', 0, 'references'],
        schemaRevisionId: 'rev-1',
        node: { id: 'f-refs', name: 'references', type: 'array', itemType: 'string' } as SchemaNode,
      }),
    ])
    const p2 = makePage('ext-2', 'rev-2', [
      { ...contestedValue, path: ['records', 0, 'author'], schemaRevisionId: 'rev-2' } as SavedValue,
      makeValue('f-refs', 'references', ['Ref 1', longText], {
        path: ['records', 0, 'references'],
        schemaRevisionId: 'rev-2',
        node: { id: 'f-refs', name: 'references', type: 'array', itemType: 'string' } as SchemaNode,
      }),
      makeValue('f-shelf', 'shelfmark', 'MS 402', { path: ['records', 0, 'shelfmark'], schemaRevisionId: 'rev-2' }),
    ])

    const revisionsById = new Map<string, SchemaRevision>([
      ['rev-1', schema1],
      ['rev-2', schema2],
    ])
    const diff = diffExtractionResults({
      baselinePage: p1,
      targetPage: p2,
      baselineSchema: schema1,
      targetSchema: schema2,
      revisionsById,
      strategy: 'CATALOG',
      basis: 'model',
    })

    const groups = diff.records.map((group) => ({ group, rows: group.rows }))
    const tables = buildDocumentCompareTables({
      diff,
      rows: groups,
      sourceDocumentName: 'Pamphlet.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      exportedAt: '2026-12-10T00:00:00.000Z',
      baselineCut: { extractionId: 'ext-1', snapshotVersion: 1, feedbackVersion: 0 },
      targetCut: { extractionId: 'ext-2', snapshotVersion: 1, feedbackVersion: 0 },
      revisionsById,
    })

    expect(tables.comparison.columns).toContain('Record Alignment')
    expect(tables.comparison.columns).toContain('Template Relation')
    expect(tables.comparison.columns).not.toContain('Cause')
    expect(tables.comparison.columns).toContain('Earlier Revision')
    expect(tables.comparison.columns).toContain('Later Revision')
    expect(tables.comparison.rows[0]!.Field).toBe('author')
    expect(tables.comparison.rows[0]!['Template Relation']).toBe('Different definition')
    expect(tables.comparison.rows[0]!['Earlier Revision']).toBe('r1 (rev-1)')
    expect(tables.comparison.rows[0]!['Later Revision']).toBe('r2 (rev-2)')
    expect(tables.comparison.rows[0]!['Metadata Verified']).toBe('Yes')
    expect(tables.summary.rows).toContainEqual({ Item: 'Earlier Cut', Value: 'ext-1 (s1/f0)' })
    expect(tables.summary.rows).toContainEqual({ Item: 'Later Cut', Value: 'ext-2 (s1/f0)' })
    expect(tables.summary.rows).toContainEqual({ Item: 'Export Scope', Value: 'All fields' })
    expect(tables.templateChanges.rows).toHaveLength(2)
    expect(tables.compositeDetails.rows.length).toBeGreaterThan(0)
    expect(tables.disagreements.rows).toHaveLength(2)

    const csvBlob = await documentCompareExportBlob({
      diff,
      rows: groups,
      sourceDocumentName: 'Pamphlet.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      format: 'csv',
      exportedAt: '2026-12-10T00:00:00.000Z',
      revisionsById,
    })
    const csvText = await csvBlob.text()
    expect(csvText).toContain("'=SUM(A1)")
    expect(csvText).toContain('Template Relation')
    expect(csvText).toContain('r1 (rev-1)')
    expect(csvText).toContain('r2 (rev-2)')

    const xlsxBlob = await documentCompareExportBlob({
      diff,
      rows: groups,
      sourceDocumentName: 'Pamphlet.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      format: 'xlsx',
      exportedAt: '2026-12-10T00:00:00.000Z',
    })
    const files = await readWorkbookXml(xlsxBlob)
    expect(
      [...files['xl/workbook.xml']!.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)].map((m) => m[1]),
    ).toEqual(['Comparison', 'Summary', 'Template Changes', 'Composite Details', 'Different Readings'])
    expect(files['xl/sharedStrings.xml']).toContain("'=SUM(A1)")
    expect(files['xl/sharedStrings.xml']).toContain('[cut: the full value is in FREE]')
  })

  it('builds Batch Compare CSV and XLSX with Documents, Summary, and Template Changes sheets', async () => {
    const b1: BatchExtraction = {
      batchExtractionId: 'b-1',
      projectContextId: 'proj-1',
      schemaRevisionId: 'rev-1',
      extractionSchemaId: 'schema-1',
      extractionSchemaName: 'Pamphlets',
      schemaRevisionNumber: 1,
      strategy: 'CATALOG',
      executionStatus: 'COMPLETED',
      createdAt: '2026-12-01T10:00:00Z',
      trial: true,
      members: [
        {
          extractionId: 'b-1-doc-1',
          sourceDocumentId: 'doc-1',
          sourceRepresentationRevisionId: 'src-1',
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
        {
          extractionId: 'b-1-doc-2',
          sourceDocumentId: 'doc-2',
          sourceRepresentationRevisionId: 'src-2',
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
      ],
    }
    const b2: BatchExtraction = {
      ...b1,
      batchExtractionId: 'b-2',
      schemaRevisionId: 'rev-2',
      schemaRevisionNumber: 2,
      members: [
        {
          extractionId: 'b-2-doc-1',
          sourceDocumentId: 'doc-1',
          sourceRepresentationRevisionId: 'src-1',
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
        {
          extractionId: 'b-2-doc-2',
          sourceDocumentId: 'doc-2',
          sourceRepresentationRevisionId: 'src-2',
          executionStatus: 'FAILED',
          completed: false,
          reviewable: false,
          missingCount: 0,
          currentReview: null,
        },
        {
          extractionId: 'b-2-doc-3',
          sourceDocumentId: 'doc-3',
          sourceRepresentationRevisionId: 'src-3',
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
      ],
    }

    const pages = new Map<string, DurablePage>([
      ['b-1-doc-1', makePage('b-1-doc-1', 'rev-1', [makeValue('f-author', 'author', 'G. Rossi', { schemaRevisionId: 'rev-1' })])],
      [
        'b-2-doc-1',
        makePage('b-2-doc-1', 'rev-2', [
          makeValue('f-author', 'author', 'Giovanni Rossi', { schemaRevisionId: 'rev-2' }),
          makeValue('f-shelf', 'shelfmark', 'MS 402', { schemaRevisionId: 'rev-2' }),
        ]),
      ],
    ])

    const result = diffBatchExtractions({
      baseline: b1,
      target: b2,
      baselinePages: pages,
      targetPages: pages,
      baselineSchema: schema1,
      targetSchema: schema2,
      basis: 'model',
      documentName: (id) => `Doc ${id}.pdf`,
    })

    const tables = buildBatchCompareTables({
      result,
      rows: result.rows,
      baseline: b1,
      target: b2,
      basis: 'model',
      scopeLabel: 'All documents',
      exportedAt: '2026-12-10T00:00:00.000Z',
    })

    expect(tables.documents.rows.map((r) => r.Alignment)).toEqual(['Shared', 'Unavailable', 'Later only'])
    expect(tables.documents.columns).toContain('Records (Earlier)')
    expect(tables.comparison.rows.some((r) => r.Field === 'shelfmark' && r['Later Value'] === 'MS 402')).toBe(true)

    const xlsxBlob = await batchCompareExportBlob({
      result,
      rows: result.rows,
      baseline: b1,
      target: b2,
      basis: 'model',
      scopeLabel: 'All documents',
      format: 'xlsx',
      exportedAt: '2026-12-10T00:00:00.000Z',
    })
    const files = await readWorkbookXml(xlsxBlob)
    expect(
      [...files['xl/workbook.xml']!.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)].map((m) => m[1]),
    ).toEqual(['Comparison', 'Documents', 'Summary', 'Template Changes'])

    const unavailable = { ...result.rows.find((row) => row.alignment === 'unavailable')!, loadError: 'Network cut' }
    const scoped = {
      result, rows: [unavailable], baseline: b1, target: b2,
      basis: 'model' as const, scopeLabel: 'Filtered (changed)',
    }
    const filtered = buildBatchCompareTables(scoped)
    expect(filtered.documents.rows).toHaveLength(1)
    expect(filtered.documents.rows[0]).toMatchObject({ Alignment: 'Unavailable', Status: 'Could not load results. Network cut' })
    expect(filtered.comparison.rows[0]).toMatchObject({ Alignment: 'Unavailable', Status: 'Could not load results. Network cut' })
    // Summary always reports global cut stats, paired with Export Scope + Exported Documents.
    expect(filtered.summary.rows).toContainEqual({ Item: 'Export Scope', Value: 'Filtered (changed)' })
    expect(filtered.summary.rows).toContainEqual({ Item: 'Exported Documents', Value: 1 })
    expect(filtered.summary.rows).toContainEqual({ Item: 'Changed Documents', Value: 1 })
    expect(filtered.summary.rows).toContainEqual({ Item: 'Unavailable Documents', Value: 1 })
    expect(filtered.summary.rows).toContainEqual({ Item: 'Earlier Batch Admission Revision', Value: 1 })
    expect(filtered.summary.rows).toContainEqual({ Item: 'Later Batch Admission Revision', Value: 2 })
    expect(tables.comparison.columns).toContain('Template Relation')
    expect(tables.comparison.columns).toContain('Earlier Revisions')
    expect(tables.comparison.columns).toContain('Later Revisions')
    expect(tables.comparison.rows.find((row) => row.Alignment === 'Unavailable')?.Status).toBe('Later extraction failed.')
    expect(tables.comparison.rows.find((row) => row.Alignment === 'Later only')?.Status).toBe('Extracted only in later round.')
    expect(batchCompareExportStem(b1, b2, result)).toBe('Pamphlets-rev1-vs-rev2')
    expect(
      batchCompareExportStem(b1, b1, {
        producingRevisions: { baseline: ['rev-1'], target: ['rev-1', 'rev-2'] },
        unresolvedRevisionIds: [],
      }),
    ).toBe('Pamphlets-rev1-vs-rev1-mixed-revisions')

    // Reload can invalidate a snapshot while the XLSX serializer is in flight.
    const queued = Promise.withResolvers<Blob>()
    const writer = vi.spyOn(resultExport, 'createXlsxBlob').mockReturnValueOnce(queued.promise)
    const download = vi.spyOn(resultExport, 'downloadBlob').mockImplementation(() => {})
    let current = true
    try {
      const delivery = downloadBatchCompareExport({
        ...scoped, format: 'xlsx', canDownload: () => current,
      })
      expect(writer).toHaveBeenCalledOnce()
      current = false
      queued.resolve(new Blob())
      await delivery
      expect(download).not.toHaveBeenCalled()
    } finally {
      writer.mockRestore()
      download.mockRestore()
    }
  })

  it('includes array itemType in Template Changes and records revision pairs across mixed revisions', () => {
    const revA: SchemaRevision = {
      ...schema1,
      schemaRevisionId: 'rev-a',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'f-tags', name: 'tags', type: 'array', itemType: 'string' },
      ],
    }
    const revB: SchemaRevision = {
      ...schema1,
      schemaRevisionId: 'rev-b',
      revisionNumber: 2,
      schemaNodes: [
        { id: 'f-tags', name: 'tags', type: 'array', itemType: 'integer' },
      ],
    }
    const p1 = makePage('ext-1', 'rev-a', [
      makeValue('f-tags', 'tags', ['1', '2'], {
        schemaRevisionId: 'rev-a',
        node: { id: 'f-tags', name: 'tags', type: 'array', itemType: 'string' } as SchemaNode,
      }),
    ])
    const p2 = makePage('ext-2', 'rev-b', [
      makeValue('f-tags', 'tags', [1, 2], {
        schemaRevisionId: 'rev-b',
        node: { id: 'f-tags', name: 'tags', type: 'array', itemType: 'integer' } as SchemaNode,
      }),
    ])
    const revisionsById = new Map<string, SchemaRevision>([['rev-a', revA], ['rev-b', revB]])
    const diff = diffExtractionResults({
      baselinePage: p1,
      targetPage: p2,
      revisionsById,
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const tables = buildDocumentCompareTables({
      diff,
      rows: diff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Tags.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      revisionsById,
    })
    expect(tables.templateChanges.rows).toContainEqual(
      expect.objectContaining({
        Field: 'tags',
        'Previous Type': 'array<string>',
        'Current Type': 'array<integer>',
      }),
    )
  })

  it('derives batch Template Change from actual producing revisions (R1-16) and never exports unilateral renamed fields as Same definition (R1-17)', () => {
    const revA: SchemaRevision = {
      ...schema1,
      schemaRevisionId: 'rev-a',
      revisionNumber: 1,
      recordScope: 'document',
      schemaNodes: [{ id: 'f-year', name: 'year', type: 'string', description: 'Original note' }],
    }
    const revB: SchemaRevision = {
      ...schema1,
      schemaRevisionId: 'rev-b',
      revisionNumber: 2,
      recordScope: 'document',
      schemaNodes: [{ id: 'f-year', name: 'year', type: 'string', description: 'Updated admission note' }],
    }
    const batch1: BatchExtraction = {
      batchExtractionId: 'b-a',
      projectContextId: 'proj-1',
      schemaRevisionId: 'rev-a',
      extractionSchemaId: 'schema-1',
      extractionSchemaName: 'Years',
      schemaRevisionNumber: 1,
      strategy: 'ARTICLE',
      executionStatus: 'COMPLETED',
      createdAt: '2026-12-01T10:00:00Z',
      trial: true,
      members: [
        {
          extractionId: 'b-a-doc-1',
          sourceDocumentId: 'doc-1',
          sourceRepresentationRevisionId: 'src-1',
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
      ],
    }
    const batch2: BatchExtraction = {
      ...batch1,
      batchExtractionId: 'b-b',
      schemaRevisionId: 'rev-b',
      schemaRevisionNumber: 2,
      members: [{ ...batch1.members[0]!, extractionId: 'b-b-doc-1' }],
    }
    // Later member's value was actually produced by rev-a (same as earlier!) despite batch admission rev-b.
    const batchResult = diffBatchExtractions({
      baseline: batch1,
      target: batch2,
      baselinePages: new Map([
        ['b-a-doc-1', makePage('b-a-doc-1', 'rev-a', [makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-a' })])],
      ]),
      targetPages: new Map([
        ['b-b-doc-1', makePage('b-b-doc-1', 'rev-b', [makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-a' })])],
      ]),
      baselineSchema: revA,
      targetSchema: revB,
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB]]),
      basis: 'model',
      documentName: () => 'Doc 1.pdf',
    })
    const batchTables = buildBatchCompareTables({
      result: batchResult,
      rows: batchResult.rows,
      baseline: batch1,
      target: batch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(batchTables.comparison.rows[0]!['Template Relation']).toBe('Same definition')
    expect(batchTables.comparison.rows[0]!['Template Change']).toBeNull()

    // R1-17: Unilateral Catalog row where missing side renamed year -> start
    const catRev1: SchemaRevision = {
      ...schema1,
      schemaRevisionId: 'cat-1',
      revisionNumber: 1,
      recordScope: 'records',
      schemaNodes: [{ id: 'f-yr', name: 'year', type: 'string' }],
    }
    const catRev2: SchemaRevision = {
      ...schema1,
      schemaRevisionId: 'cat-2',
      revisionNumber: 2,
      recordScope: 'records',
      schemaNodes: [{ id: 'f-yr', name: 'start', type: 'string' }],
    }
    const docDiff = diffExtractionResults({
      baselinePage: makePage('ext-1', 'cat-1', [
        makeValue('f-yr', 'year', '1900', { recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-1' }),
      ]),
      targetPage: makePage('ext-2', 'cat-2', []),
      revisionsById: new Map([['cat-1', catRev1], ['cat-2', catRev2]]),
      strategy: 'CATALOG',
      basis: 'model',
    })
    const docTables = buildDocumentCompareTables({
      diff: docDiff,
      rows: docDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Catalog.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    expect(docTables.comparison.rows[0]!['Template Relation']).toBe('Different definition')

    // R2-12: Batch Template Change includes nested descendant renames (publication.year -> publication.start)
    const nestedRev1: SchemaRevision = {
      ...revA,
      schemaRevisionId: 'nest-1',
      schemaNodes: [
        {
          id: 'f-pub',
          name: 'publication',
          type: 'object',
          children: [{ id: 'c-yr', name: 'year', type: 'string' }],
        },
      ],
    }
    const nestedRev2: SchemaRevision = {
      ...revB,
      schemaRevisionId: 'nest-2',
      schemaNodes: [
        {
          id: 'f-pub',
          name: 'publication',
          type: 'object',
          children: [{ id: 'c-yr', name: 'start', type: 'string' }],
        },
      ],
    }
    const nestedBatch1 = { ...batch1, schemaRevisionId: 'nest-1' }
    const nestedBatch2 = { ...batch2, schemaRevisionId: 'nest-2' }
    const nestedResult = diffBatchExtractions({
      baseline: nestedBatch1,
      target: nestedBatch2,
      baselinePages: new Map([
        ['b-a-doc-1', makePage('b-a-doc-1', 'nest-1', [makeValue('f-pub', 'publication', { year: '1900' }, { schemaRevisionId: 'nest-1', node: nestedRev1.schemaNodes[0]! })])],
      ]),
      targetPages: new Map([
        ['b-b-doc-1', makePage('b-b-doc-1', 'nest-2', [makeValue('f-pub', 'publication', { start: '1900' }, { schemaRevisionId: 'nest-2', node: nestedRev2.schemaNodes[0]! })])],
      ]),
      baselineSchema: nestedRev1,
      targetSchema: nestedRev2,
      revisionsById: new Map([['nest-1', nestedRev1], ['nest-2', nestedRev2]]),
      basis: 'model',
      documentName: () => 'Doc 1.pdf',
    })
    const nestedTables = buildBatchCompareTables({
      result: nestedResult,
      rows: nestedResult.rows,
      baseline: nestedBatch1,
      target: nestedBatch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(nestedTables.comparison.rows[0]!['Template Relation']).toBe('Different definition')
    expect(String(nestedTables.comparison.rows[0]!['Template Change'])).toContain('publication.year -> publication.start')

    // R3-7: Unilateral Catalog export (earlier has year, later empty Catalog renames year -> start)
    // must populate Template Change while keeping Later Revisions empty.
    const unilateralCatRev1: SchemaRevision = {
      ...revA,
      schemaRevisionId: 'cat-r1',
      revisionNumber: 1,
      recordScope: 'records',
      schemaNodes: [{ id: 'f-yr', name: 'year', type: 'string' }],
    }
    const unilateralCatRev2: SchemaRevision = {
      ...revB,
      schemaRevisionId: 'cat-r2',
      revisionNumber: 2,
      recordScope: 'records',
      schemaNodes: [{ id: 'f-yr', name: 'start', type: 'string' }],
    }
    const catBatch1: BatchExtraction = { ...batch1, strategy: 'CATALOG', schemaRevisionId: 'cat-r1' }
    const catBatch2: BatchExtraction = { ...batch2, strategy: 'CATALOG', schemaRevisionId: 'cat-r2' }
    const catResult = diffBatchExtractions({
      baseline: catBatch1,
      target: catBatch2,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'cat-r1', [
            makeValue('f-yr', 'year', '1900', {
              recordId: 'r-1',
              path: ['records', 0, 'year'],
              schemaRevisionId: 'cat-r1',
              node: unilateralCatRev1.schemaNodes[0]!,
            }),
          ]),
        ],
      ]),
      targetPages: new Map([['b-b-doc-1', makePage('b-b-doc-1', 'cat-r2', [])]]),
      baselineSchema: unilateralCatRev1,
      targetSchema: unilateralCatRev2,
      revisionsById: new Map([['cat-r1', unilateralCatRev1], ['cat-r2', unilateralCatRev2]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const catTables = buildBatchCompareTables({
      result: catResult,
      rows: catResult.rows,
      baseline: catBatch1,
      target: catBatch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(catTables.comparison.rows[0]!['Template Relation']).toBe('Different definition')
    expect(String(catTables.comparison.rows[0]!['Template Change'])).toContain('year -> start')
    expect(catTables.comparison.rows[0]!['Earlier Revisions']).toBe('r1 (cat-r1)')
    expect(catTables.comparison.rows[0]!['Later Revisions']).toBeNull()

    // R4-6: When two batches were admitted under different revisions (revA vs revB) but all values were
    // produced under revA (or unreadable placeholders), Template Changes and unreadable cells must NOT
    // leak admission-only edits!
    const sameProducerBatchResult = diffBatchExtractions({
      baseline: batch1,
      target: batch2,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'rev-a', [
            makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-a', node: revA.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'rev-b', [
            makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-a', node: revA.schemaNodes[0]! }),
          ]),
        ],
      ]),
      baselineSchema: revA,
      targetSchema: revB,
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB]]),
      basis: 'model',
      documentName: () => 'Doc 1.pdf',
    })
    const sameProducerTables = buildBatchCompareTables({
      result: sameProducerBatchResult,
      rows: sameProducerBatchResult.rows,
      baseline: batch1,
      target: batch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(sameProducerTables.comparison.rows[0]!['Template Relation']).toBe('Same definition')
    expect(sameProducerTables.templateChanges.rows).toEqual([])

    const unreadableBatchResult = diffBatchExtractions({
      baseline: batch1,
      target: batch2,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'rev-a', [
            { ...makeValue('f-year', 'year', null, { schemaRevisionId: 'rev-a', node: revA.schemaNodes[0]! }), processing: 'unprocessed' },
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'rev-b', [
            { ...makeValue('f-year', 'year', null, { schemaRevisionId: 'rev-b', node: revB.schemaNodes[0]! }), processing: 'unprocessed' },
          ]),
        ],
      ]),
      baselineSchema: revA,
      targetSchema: revB,
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB]]),
      basis: 'model',
      documentName: () => 'Doc 1.pdf',
    })
    const unreadableTables = buildBatchCompareTables({
      result: unreadableBatchResult,
      rows: unreadableBatchResult.rows,
      baseline: batch1,
      target: batch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(unreadableTables.comparison.rows[0]!['Template Change']).toBeNull()
    expect(unreadableTables.templateChanges.rows).toEqual([])

    // R4-7: Document Compare exports omit revision/selection on unprocessed placeholders (Not read)
    const docUnprocDiff = diffExtractionResults({
      baselinePage: makePage('ext-1', 'rev-a', [
        makeValue('f-year', 'year', '1901', { schemaRevisionId: 'rev-a', selectionId: 'sel-a', node: revA.schemaNodes[0]! }),
      ]),
      targetPage: makePage('ext-2', 'rev-b', [
        { ...makeValue('f-year', 'year', null, { schemaRevisionId: 'rev-b', selectionId: 'sel-unproc', node: revB.schemaNodes[0]! }), processing: 'unprocessed' },
      ]),
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const docUnprocTables = buildDocumentCompareTables({
      diff: docUnprocDiff,
      rows: docUnprocDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Doc.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB]]),
    })
    expect(docUnprocTables.comparison.rows[0]!['Earlier Revision']).toBe('r1 (rev-a)')
    expect(docUnprocTables.comparison.rows[0]!['Earlier Selection']).toBe('sel-a')
    expect(docUnprocTables.comparison.rows[0]!['Later Revision']).toBeNull()
    expect(docUnprocTables.comparison.rows[0]!['Later Selection']).toBeNull()

    // R5-6: Both sides unprocessed (`no-producers`) must NOT leak context-only renames into Document Template Change
    const bothUnprocDiff = diffExtractionResults({
      baselinePage: makePage('ext-1', 'rev-a', [
        { ...makeValue('f-year', 'year', null, { schemaRevisionId: 'rev-a', selectionId: 'sel-a', node: revA.schemaNodes[0]! }), processing: 'unprocessed' },
      ]),
      targetPage: makePage('ext-2', 'rev-b', [
        { ...makeValue('f-year', 'year', null, { schemaRevisionId: 'rev-b', selectionId: 'sel-b', node: revB.schemaNodes[0]! }), processing: 'unprocessed' },
      ]),
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const bothUnprocTables = buildDocumentCompareTables({
      diff: bothUnprocDiff,
      rows: bothUnprocDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Doc.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      revisionsById: new Map([['rev-a', revA], ['rev-b', revB]]),
    })
    expect(bothUnprocTables.comparison.rows[0]!['Template Change']).toBeNull()
    expect(bothUnprocTables.templateChanges.rows).toEqual([])

    // R5-5: Legacy batch result lacking provenance (`revisionPairDiffs === undefined` and cell verification fields undefined)
    // keeps schemaDiff Template Changes and reports null Metadata Verified (never falsely claiming Yes)
    const legacyBatchTables = buildBatchCompareTables({
      result: {
        schemaDiff: sameProducerBatchResult.schemaDiff,
        revisionsById: sameProducerBatchResult.revisionsById,
        columns: sameProducerBatchResult.columns,
        rows: [
          {
            ...sameProducerBatchResult.rows[0]!,
            cells: new Map([
              [
                'f-year',
                {
                  fieldId: 'f-year',
                  status: 'unchanged',
                  baselineSummary: '1901',
                  targetSummary: '1901',
                  changedRecords: 0,
                  totalRecords: 1,
                  compositeEntries: null,
                },
              ],
            ]),
          },
        ],
        stats: sameProducerBatchResult.stats,
      },
      rows: [
        {
          ...sameProducerBatchResult.rows[0]!,
          cells: new Map([
            [
              'f-year',
              {
                fieldId: 'f-year',
                status: 'unchanged',
                baselineSummary: '1901',
                targetSummary: '1901',
                changedRecords: 0,
                totalRecords: 1,
                compositeEntries: null,
              },
            ],
          ]),
        },
      ],
      baseline: batch1,
      target: batch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(legacyBatchTables.templateChanges.rows.length).toBeGreaterThan(0)
    expect(legacyBatchTables.comparison.rows[0]!['Metadata Verified']).toBeNull()

    // R5-8: Incompatible strategies are explicitly flagged in Summary if exported programmatically
    const incompatDocDiff = diffExtractionResults({
      baselinePage: makePage('ext-cat', 'cat-r1', [
        makeValue('f-yr', 'year', '1900', { recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-r1' }),
      ]),
      targetPage: makePage('ext-art', 'rev-a', [
        makeValue('f-year', 'year', '1900', { recordId: 'doc', path: ['document', 'year'], schemaRevisionId: 'rev-a' }),
      ]),
      revisionsById: new Map([['cat-r1', unilateralCatRev1], ['rev-a', revA]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const incompatTables = buildDocumentCompareTables({
      diff: incompatDocDiff,
      rows: [],
      sourceDocumentName: 'Mixed.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    expect(incompatTables.summary.rows).toContainEqual({
      Item: 'Comparison Status',
      Value: 'Incompatible strategies (CATALOG vs ARTICLE)',
    })
    expect(incompatTables.summary.rows).toContainEqual({
      Item: 'Strategy',
      Value: 'CATALOG vs ARTICLE (incompatible)',
    })

    // R6-4: Batch export Field column uses each cell's actual producing field name(s) instead of one shared column heading
    const rTitle = { ...revA, schemaRevisionId: 'r6-title', revisionNumber: 1, schemaNodes: [{ id: 'idA', name: 'title', type: 'string' as const }] }
    const rAuthor = { ...revA, schemaRevisionId: 'r6-author', revisionNumber: 2, schemaNodes: [{ id: 'idA', name: 'author', type: 'string' as const }] }
    const rNote = { ...revB, schemaRevisionId: 'r6-note', revisionNumber: 3, schemaNodes: [{ id: 'idN', name: 'note', type: 'string' as const }] }
    const r6b1: BatchExtraction = {
      ...batch1,
      batchExtractionId: 'r6-b1',
      schemaRevisionId: 'r6-title',
      members: [
        { ...batch1.members[0]!, extractionId: 'r6-b1-d1', sourceDocumentId: 'doc-1' },
        { ...batch1.members[0]!, extractionId: 'r6-b1-d2', sourceDocumentId: 'doc-2' },
      ],
    }
    const r6b2: BatchExtraction = {
      ...batch2,
      batchExtractionId: 'r6-b2',
      schemaRevisionId: 'r6-note',
      members: [
        { ...batch2.members[0]!, extractionId: 'r6-b2-d1', sourceDocumentId: 'doc-1' },
        { ...batch2.members[0]!, extractionId: 'r6-b2-d2', sourceDocumentId: 'doc-2' },
      ],
    }
    const r6BatchRes = diffBatchExtractions({
      baseline: r6b1,
      target: r6b2,
      baselinePages: new Map([
        ['r6-b1-d1', makePage('r6-b1-d1', 'r6-title', [makeValue('idA', 'title', 'T1', { schemaRevisionId: 'r6-title', node: rTitle.schemaNodes[0]! })])],
        ['r6-b1-d2', makePage('r6-b1-d2', 'r6-author', [makeValue('idA', 'author', 'A2', { schemaRevisionId: 'r6-author', node: rAuthor.schemaNodes[0]! })])],
      ]),
      targetPages: new Map([
        ['r6-b2-d1', makePage('r6-b2-d1', 'r6-note', [makeValue('idN', 'note', 'N1', { schemaRevisionId: 'r6-note', node: rNote.schemaNodes[0]! })])],
        ['r6-b2-d2', makePage('r6-b2-d2', 'r6-note', [makeValue('idN', 'note', 'N2', { schemaRevisionId: 'r6-note', node: rNote.schemaNodes[0]! })])],
      ]),
      baselineSchema: rTitle,
      targetSchema: rNote,
      revisionsById: new Map([['r6-title', rTitle], ['r6-author', rAuthor], ['r6-note', rNote]]),
      basis: 'model',
      documentName: (id) => id,
    })
    const r6Tables = buildBatchCompareTables({
      result: r6BatchRes,
      rows: r6BatchRes.rows,
      baseline: r6b1,
      target: r6b2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    const doc1TitleRow = r6Tables.comparison.rows.find((r) => r['Source Document ID'] === 'doc-1' && r['Earlier Value'] === 'T1')!
    const doc2AuthorRow = r6Tables.comparison.rows.find((r) => r['Source Document ID'] === 'doc-2' && r['Earlier Value'] === 'A2')!
    expect(doc1TitleRow.Field).toBe('title')
    expect(doc2AuthorRow.Field).toBe('author')

    // R8-3: Regenerated-UUID scope change (record-level a:title -> document-level d:title) emits Template Change on BOTH rows
    const scopeRecRev: SchemaRevision = {
      ...unilateralCatRev1,
      schemaRevisionId: 'r8-3-rec',
      revisionNumber: 1,
      schemaNodes: [{ id: 'a', name: 'title', type: 'string' }],
    }
    const scopeDocRev: SchemaRevision = {
      ...unilateralCatRev2,
      schemaRevisionId: 'r8-3-doc',
      revisionNumber: 2,
      schemaNodes: [{ id: 'd', name: 'title', type: 'string', valueSource: 'document' }],
    }
    const scopeBatch1: BatchExtraction = { ...catBatch1, batchExtractionId: 'r8-3-b1', schemaRevisionId: 'r8-3-rec' }
    const scopeBatch2: BatchExtraction = { ...catBatch2, batchExtractionId: 'r8-3-b2', schemaRevisionId: 'r8-3-doc' }
    const scopeResult = diffBatchExtractions({
      baseline: scopeBatch1,
      target: scopeBatch2,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'r8-3-rec', [
            makeValue('a', 'title', 'Catalog Alpha', {
              recordId: 'r1',
              path: ['records', 0, 'title'],
              schemaRevisionId: 'r8-3-rec',
              node: scopeRecRev.schemaNodes[0]!,
            }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'r8-3-doc', [
            makeValue('d', 'title', 'Catalog Alpha', {
              recordId: 'doc',
              path: ['document', 'title'],
              schemaRevisionId: 'r8-3-doc',
              node: scopeDocRev.schemaNodes[0]!,
            }),
          ]),
        ],
      ]),
      baselineSchema: scopeRecRev,
      targetSchema: scopeDocRev,
      revisionsById: new Map([['r8-3-rec', scopeRecRev], ['r8-3-doc', scopeDocRev]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const scopeTables = buildBatchCompareTables({
      result: scopeResult,
      rows: scopeResult.rows,
      baseline: scopeBatch1,
      target: scopeBatch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    const earlierRecordRow = scopeTables.comparison.rows.find((r) => r['Earlier Revisions'] === 'r1 (r8-3-rec)')!
    const laterDocRow = scopeTables.comparison.rows.find((r) => r['Later Revisions'] === 'r2 (r8-3-doc)')!
    expect(earlierRecordRow['Template Relation']).toBe('Different definition')
    expect(String(earlierRecordRow['Template Change'])).toContain('valueSource')
    expect(laterDocRow['Template Relation']).toBe('Different definition')
    expect(String(laterDocRow['Template Change'])).toContain('valueSource')

    // R9-3: Admission alias A -> B must NEVER reverse an R1 -> R3 removal of A into an unrelated addition of B
    const r93R1: SchemaRevision = {
      ...unilateralCatRev1,
      schemaRevisionId: 'r9-3-r1',
      revisionNumber: 1,
      schemaNodes: [{ id: 'A', name: 'title', type: 'string' }],
    }
    const r93R2: SchemaRevision = {
      ...unilateralCatRev2,
      schemaRevisionId: 'r9-3-r2',
      revisionNumber: 2,
      schemaNodes: [{ id: 'B', name: 'title', type: 'string' }],
    }
    const r93R3: SchemaRevision = {
      ...unilateralCatRev2,
      schemaRevisionId: 'r9-3-r3',
      revisionNumber: 3,
      schemaNodes: [{ id: 'B', name: 'publisher', type: 'string', valueSource: 'document' }],
    }
    const r93Batch1: BatchExtraction = {
      ...catBatch1,
      batchExtractionId: 'r9-3-b1',
      schemaRevisionId: 'r9-3-r1',
      members: [
        { ...catBatch1.members[0]!, extractionId: 'r93-b1-d1', sourceDocumentId: 'doc-1' },
        { ...catBatch1.members[0]!, extractionId: 'r93-b1-d2', sourceDocumentId: 'doc-2' },
      ],
    }
    const r93Batch2: BatchExtraction = {
      ...catBatch2,
      batchExtractionId: 'r9-3-b2',
      schemaRevisionId: 'r9-3-r2',
      members: [
        { ...catBatch2.members[0]!, extractionId: 'r93-b2-d1', sourceDocumentId: 'doc-1' },
        { ...catBatch2.members[0]!, extractionId: 'r93-b2-d2', sourceDocumentId: 'doc-2' },
      ],
    }
    const r93Res = diffBatchExtractions({
      baseline: r93Batch1,
      target: r93Batch2,
      baselinePages: new Map([
        ['r93-b1-d1', makePage('r93-b1-d1', 'r9-3-r1', [makeValue('A', 'title', 'Doc1 Title', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r9-3-r1', node: r93R1.schemaNodes[0]! })])],
        ['r93-b1-d2', makePage('r93-b1-d2', 'r9-3-r1', [makeValue('A', 'title', 'Doc2 Title', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r9-3-r1', node: r93R1.schemaNodes[0]! })])],
      ]),
      targetPages: new Map([
        ['r93-b2-d1', makePage('r93-b2-d1', 'r9-3-r2', [makeValue('B', 'title', 'Doc1 Title', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r9-3-r2', node: r93R2.schemaNodes[0]! })])],
        ['r93-b2-d2', makePage('r93-b2-d2', 'r9-3-r3', [makeValue('B', 'publisher', 'Press', { recordId: 'doc', path: ['document', 'publisher'], schemaRevisionId: 'r9-3-r3', node: r93R3.schemaNodes[0]! })])],
      ]),
      baselineSchema: r93R1,
      targetSchema: r93R2,
      revisionsById: new Map([['r9-3-r1', r93R1], ['r9-3-r2', r93R2], ['r9-3-r3', r93R3]]),
      basis: 'model',
      documentName: (id) => id,
    })
    const r93Tables = buildBatchCompareTables({
      result: r93Res,
      rows: r93Res.rows,
      baseline: r93Batch1,
      target: r93Batch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    const doc2RemovedRow = r93Tables.comparison.rows.find(
      (r) => r['Source Document ID'] === 'doc-2' && r.Field === 'title',
    )!
    expect(doc2RemovedRow.Status).toBe('Removed field')
    expect(String(doc2RemovedRow['Template Change'])).toContain('removed')
    expect(String(doc2RemovedRow['Template Change'])).not.toContain('added')

    // R10-4: Changed Catalog cell with 1 unread record exports Unread Records = 1 & Summary Cells with Unread Records = 1
    const r104Res = diffBatchExtractions({
      baseline: { ...catBatch1, batchExtractionId: 'r104-b1', schemaRevisionId: 'cat-r1' },
      target: { ...catBatch2, batchExtractionId: 'r104-b2', schemaRevisionId: 'cat-r1' },
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'cat-r1', [
            makeValue('f-yr', 'year', '1900', { id: 'e1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-r1', node: unilateralCatRev1.schemaNodes[0]! }),
            makeValue('f-yr', 'year', '1901', { id: 'e2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'cat-r1', node: unilateralCatRev1.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'cat-r1', [
            makeValue('f-yr', 'year', '1905', { id: 'l1', recordId: 'r1', path: ['records', 0, 'year'], schemaRevisionId: 'cat-r1', node: unilateralCatRev1.schemaNodes[0]! }),
            { ...makeValue('f-yr', 'year', null, { id: 'l2', recordId: 'r2', path: ['records', 1, 'year'], schemaRevisionId: 'cat-r1', node: unilateralCatRev1.schemaNodes[0]! }), processing: 'unprocessed' },
          ]),
        ],
      ]),
      baselineSchema: unilateralCatRev1,
      targetSchema: unilateralCatRev1,
      revisionsById: new Map([['cat-r1', unilateralCatRev1]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const r104Tables = buildBatchCompareTables({
      result: r104Res,
      rows: r104Res.rows,
      baseline: catBatch1,
      target: catBatch2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r104Tables.comparison.rows[0]!['Changed Records']).toBe(1)
    expect(r104Tables.comparison.rows[0]!['Unread Records']).toBe(1)
    expect(r104Tables.summary.rows).toContainEqual({ Item: 'Cells with Unread Records', Value: 1 })

    // R10-7: Workbook Template Changes preserves qualified nested paths (`publication.year` vs `printing.year`)
    const qRev1: SchemaRevision = {
      ...revA,
      schemaRevisionId: 'r107-1',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'f-pub', name: 'publication', type: 'object', children: [{ id: 'c-pub-yr', name: 'year', type: 'string', description: 'Pub old' }] },
        { id: 'f-prt', name: 'printing', type: 'object', children: [{ id: 'c-prt-yr', name: 'year', type: 'string', description: 'Prt old' }] },
      ],
    }
    const qRev2: SchemaRevision = {
      ...revB,
      schemaRevisionId: 'r107-2',
      revisionNumber: 2,
      schemaNodes: [
        { id: 'f-pub', name: 'publication', type: 'object', children: [{ id: 'c-pub-yr', name: 'year', type: 'string', description: 'Pub new' }] },
        { id: 'f-prt', name: 'printing', type: 'object', children: [{ id: 'c-prt-yr', name: 'year', type: 'string', description: 'Prt new' }] },
      ],
    }
    const qDiff = diffExtractionResults({
      baselinePage: makePage('q-1', 'r107-1', [
        makeValue('f-pub', 'publication', { year: '1900' }, { schemaRevisionId: 'r107-1', node: qRev1.schemaNodes[0]! }),
        makeValue('f-prt', 'printing', { year: '1901' }, { schemaRevisionId: 'r107-1', node: qRev1.schemaNodes[1]! }),
      ]),
      targetPage: makePage('q-2', 'r107-2', [
        makeValue('f-pub', 'publication', { year: '1900' }, { schemaRevisionId: 'r107-2', node: qRev2.schemaNodes[0]! }),
        makeValue('f-prt', 'printing', { year: '1901' }, { schemaRevisionId: 'r107-2', node: qRev2.schemaNodes[1]! }),
      ]),
      revisionsById: new Map([['r107-1', qRev1], ['r107-2', qRev2]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const qTables = buildDocumentCompareTables({
      diff: qDiff,
      rows: qDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Doc.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      revisionsById: new Map([['r107-1', qRev1], ['r107-2', qRev2]]),
    })
    const tcFields = qTables.templateChanges.rows.map((r) => r.Field)
    expect(tcFields).toEqual(['publication.year', 'printing.year'])
    expect(qTables.templateChanges.rows.map((r) => r['Previous Name'])).toEqual(['publication.year', 'printing.year'])

    // R11-2: Promoting `publication.year` to root `year` preserves `Previous Name = 'publication.year'` and
    // formats reparented changes with both qualified paths (`publication.year -> year`).
    const promoRev1: SchemaRevision = {
      ...revA,
      schemaRevisionId: 'r112-1',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'f-pub', name: 'publication', type: 'object', children: [{ id: 'c-pub-yr', name: 'year', type: 'string' }] },
        { id: 'f-prt', name: 'printing', type: 'object', children: [{ id: 'c-prt-yr', name: 'year', type: 'string' }] },
      ],
    }
    const promoRev2: SchemaRevision = {
      ...revB,
      schemaRevisionId: 'r112-2',
      revisionNumber: 2,
      schemaNodes: [
        { id: 'c-pub-yr', name: 'year', type: 'string' },
        { id: 'f-pub', name: 'publication', type: 'object', children: [] },
        { id: 'f-prt', name: 'printing', type: 'object', children: [{ id: 'c-prt-yr', name: 'year', type: 'string' }] },
      ],
    }
    const promoDiff = diffExtractionResults({
      baselinePage: makePage('pr-1', 'r112-1', [
        makeValue('f-pub', 'publication', { year: '1900' }, { schemaRevisionId: 'r112-1', node: promoRev1.schemaNodes[0]! }),
      ]),
      targetPage: makePage('pr-2', 'r112-2', [
        makeValue('c-pub-yr', 'year', '1900', { schemaRevisionId: 'r112-2', node: promoRev2.schemaNodes[0]! }),
      ]),
      revisionsById: new Map([['r112-1', promoRev1], ['r112-2', promoRev2]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const promoTables = buildDocumentCompareTables({
      diff: promoDiff,
      rows: promoDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Doc.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      revisionsById: new Map([['r112-1', promoRev1], ['r112-2', promoRev2]]),
    })
    const promoTc = promoTables.templateChanges.rows.find((r) => r.Field === 'year')!
    expect(promoTc['Previous Name']).toBe('publication.year')
    expect(String(promoTc.Details)).toContain('reparented')
    const promoComp = promoTables.comparison.rows.find((r) => r.Field === 'year')!
    expect(String(promoComp['Template Change'])).toContain('publication.year -> year')

    // R13-4: Empty later Catalog adopting R2 under R1 batch admission pins preserves R2 in both
    // Comparison Template Change and Template Changes Revision Pair while keeping Later Revisions null.
    const r134R1: SchemaRevision = {
      ...unilateralCatRev1,
      schemaRevisionId: 'r134-r1',
      revisionNumber: 1,
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    }
    const r134R2: SchemaRevision = {
      ...unilateralCatRev2,
      schemaRevisionId: 'r134-r2',
      revisionNumber: 2,
      schemaNodes: [{ id: 'f-title', name: 'author', type: 'string' }],
    }
    const r134B1: BatchExtraction = { ...catBatch1, batchExtractionId: 'r134-b1', schemaRevisionId: 'r134-r1', schemaRevisionNumber: 1 }
    const r134B2: BatchExtraction = { ...catBatch2, batchExtractionId: 'r134-b2', schemaRevisionId: 'r134-r1', schemaRevisionNumber: 1 }
    const r134Res = diffBatchExtractions({
      baseline: r134B1,
      target: r134B2,
      baselinePages: new Map([
        ['b-a-doc-1', makePage('b-a-doc-1', 'r134-r1', [makeValue('f-title', 'title', 'Catalogo', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r134-r1', node: r134R1.schemaNodes[0]! })])],
      ]),
      targetPages: new Map([['b-b-doc-1', makePage('b-b-doc-1', 'r134-r2', [])]]),
      baselineSchema: r134R1,
      targetSchema: r134R1,
      revisionsById: new Map([['r134-r1', r134R1], ['r134-r2', r134R2]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const r134Tables = buildBatchCompareTables({
      result: r134Res,
      rows: r134Res.rows,
      baseline: r134B1,
      target: r134B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r134Tables.comparison.rows[0]!['Later Revisions']).toBeNull()
    expect(String(r134Tables.comparison.rows[0]!['Template Change'])).toContain('r1 (r134-r1) -> r2 (r134-r2)')
    expect(r134Tables.templateChanges.columns).toContain('Revision Pair')
    expect(r134Tables.templateChanges.rows[0]!['Revision Pair']).toBe('r1 (r134-r1) -> r2 (r134-r2)')

    // R14-5: Unilateral empty Catalog adopting R2 with recordDescription-only change under R1 batch pin
    // still exports R2 context pair in both Document and Batch Comparison rows while keeping Later Revisions null.
    const r145R1: SchemaRevision = {
      ...unilateralCatRev1,
      schemaRevisionId: 'r145-r1',
      revisionNumber: 1,
      recordDescription: 'Old record note.',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    }
    const r145R2: SchemaRevision = {
      ...unilateralCatRev1,
      schemaRevisionId: 'r145-r2',
      revisionNumber: 2,
      recordDescription: 'Updated record note.',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    }
    const r145B1: BatchExtraction = { ...catBatch1, batchExtractionId: 'r145-b1', schemaRevisionId: 'r145-r1', schemaRevisionNumber: 1 }
    const r145B2: BatchExtraction = { ...catBatch2, batchExtractionId: 'r145-b2', schemaRevisionId: 'r145-r1', schemaRevisionNumber: 1 }
    const r145BasePage = makePage('b-a-doc-1', 'r145-r1', [
      makeValue('f-title', 'title', 'Catalogo', { recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
    ])
    const r145TargetPage = makePage('b-b-doc-1', 'r145-r2', [])
    const r145BatchRes = diffBatchExtractions({
      baseline: r145B1,
      target: r145B2,
      baselinePages: new Map([['b-a-doc-1', r145BasePage]]),
      targetPages: new Map([['b-b-doc-1', r145TargetPage]]),
      baselineSchema: r145R1,
      targetSchema: r145R1,
      revisionsById: new Map([['r145-r1', r145R1], ['r145-r2', r145R2]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const r145BatchTables = buildBatchCompareTables({
      result: r145BatchRes,
      rows: r145BatchRes.rows,
      baseline: r145B1,
      target: r145B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r145BatchTables.comparison.rows[0]!['Later Revisions']).toBeNull()
    expect(String(r145BatchTables.comparison.rows[0]!['Template Change'])).toContain('r1 (r145-r1) -> r2 (r145-r2)')
    expect(String(r145BatchTables.comparison.rows[0]!['Template Change'])).toContain('record description')

    const r145DocDiff = diffExtractionResults({
      baselinePage: r145BasePage,
      targetPage: r145TargetPage,
      revisionsById: new Map([['r145-r1', r145R1], ['r145-r2', r145R2]]),
      strategy: 'CATALOG',
      basis: 'model',
    })
    const r145DocTables = buildDocumentCompareTables({
      diff: r145DocDiff,
      rows: r145DocDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Catalog.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      revisionsById: new Map([['r145-r1', r145R1], ['r145-r2', r145R2]]),
    })
    expect(r145DocTables.comparison.rows[0]!['Later Revision']).toBeNull()
    expect(String(r145DocTables.comparison.rows[0]!['Template Change'])).toContain('r1 (r145-r1) -> r2 (r145-r2)')
    expect(String(r145DocTables.comparison.rows[0]!['Template Change'])).toContain('record description')

    // R15-4: Mixed Catalog cell with one paired record (r1 -> r2) AND one unilateral baseline-only record
    // (r3 -> r2 context, recordDescription-only change) must still emit r3 -> r2 in Batch export even though
    // cell-wide Later Revisions contains r2 from the paired record.
    const r154R3: SchemaRevision = {
      ...r145R1,
      schemaRevisionId: 'r154-r3',
      revisionNumber: 3,
      recordDescription: 'Third record note.',
      schemaNodes: [{ id: 'f-title', name: 'title', type: 'string' }],
    }
    const r154BasePage = makePage('b-a-doc-1', 'r154-r3', [
      makeValue('f-title', 'title', 'Keep', { id: 'v1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
      makeValue('f-title', 'title', 'Dropped', { id: 'v2', recordId: 'r2', path: ['records', 1, 'title'], schemaRevisionId: 'r154-r3', node: r154R3.schemaNodes[0]! }),
    ])
    const r154TargetPage = makePage('b-b-doc-1', 'r145-r2', [
      makeValue('f-title', 'title', 'Keep', { id: 't1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r145-r2', node: r145R2.schemaNodes[0]! }),
    ])
    const r154BatchRes = diffBatchExtractions({
      baseline: r145B1,
      target: r145B2,
      baselinePages: new Map([['b-a-doc-1', r154BasePage]]),
      targetPages: new Map([['b-b-doc-1', r154TargetPage]]),
      baselineSchema: r145R1,
      targetSchema: r145R2,
      revisionsById: new Map([['r145-r1', r145R1], ['r145-r2', r145R2], ['r154-r3', r154R3]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const r154BatchTables = buildBatchCompareTables({
      result: r154BatchRes,
      rows: r154BatchRes.rows,
      baseline: r145B1,
      target: r145B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(String(r154BatchTables.comparison.rows[0]!['Template Change'])).toContain('r3 (r154-r3) -> r2 (r145-r2)')
    expect(String(r154BatchTables.comparison.rows[0]!['Template Change'])).toContain('record description')

    // R16-2: Paired (r1 -> r2) and unilateral earlier-only (r1 -> r2 context) records sharing the SAME revision pair
    // with recordDescription-only change must still emit r1 -> r2: modified: record description in Batch export.
    const r162BasePage = makePage('b-a-doc-1', 'r145-r1', [
      makeValue('f-title', 'title', 'Keep', { id: 'p1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
      makeValue('f-title', 'title', 'Dropped', { id: 'p2', recordId: 'r2', path: ['records', 1, 'title'], schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
    ])
    const r162TargetPage = makePage('b-b-doc-1', 'r145-r2', [
      makeValue('f-title', 'title', 'Keep', { id: 't1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r145-r2', node: r145R2.schemaNodes[0]! }),
    ])
    const r162BatchRes = diffBatchExtractions({
      baseline: r145B1,
      target: r145B2,
      baselinePages: new Map([['b-a-doc-1', r162BasePage]]),
      targetPages: new Map([['b-b-doc-1', r162TargetPage]]),
      baselineSchema: r145R1,
      targetSchema: r145R2,
      revisionsById: new Map([['r145-r1', r145R1], ['r145-r2', r145R2]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const r162BatchTables = buildBatchCompareTables({
      result: r162BatchRes,
      rows: r162BatchRes.rows,
      baseline: r145B1,
      target: r145B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(String(r162BatchTables.comparison.rows[0]!['Template Change'])).toContain('r1 (r145-r1) -> r2 (r145-r2)')
    expect(String(r162BatchTables.comparison.rows[0]!['Template Change'])).toContain('record description')

    // R20-5: Document workbook Summary reports Unavailable Relations = 1 when regenerated Article fields
    // have changed descriptions and unavailable producing revisions (matching Comparison sheet).
    const r205P1 = makePage('r205-1', 'missing-r1', [
      makeValue('id-a', 'author', 'Ada', {
        id: 'v1',
        schemaRevisionId: 'missing-r1',
        node: { id: 'id-a', name: 'author', type: 'string', description: 'Old desc' },
      }),
    ])
    const r205P2 = makePage('r205-2', 'missing-r2', [
      makeValue('id-b', 'author', 'Ada', {
        id: 'v2',
        schemaRevisionId: 'missing-r2',
        node: { id: 'id-b', name: 'author', type: 'string', description: 'New desc' },
      }),
    ])
    const r205DocDiff = diffExtractionResults({
      baselinePage: r205P1,
      targetPage: r205P2,
      revisionsById: new Map(),
      strategy: 'ARTICLE',
    })
    const r205DocTables = buildDocumentCompareTables({
      diff: r205DocDiff,
      rows: r205DocDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Article.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    expect(r205DocTables.comparison.rows[0]!['Template Relation']).toBe('Unavailable')
    expect(r205DocTables.summary.rows).toContainEqual({ Item: 'Unavailable Template Relations', Value: 1 })

    // R20-6 + R21-3: Legacy pre-PR2 batch projection omitting producingRevisions / unresolvedRevisionIds
    // and relation stats exports 'Unavailable' for unmeasured provenance/definition-only totals and derives
    // Unavailable Relations / Unavailable Relation Cells consistently with the Comparison sheet.
    const r206LegacyRows = r162BatchRes.rows.map((row) => ({
      ...row,
      baselineProducingRevisionIds: undefined,
      targetProducingRevisionIds: undefined,
      unresolvedRevisionIds: undefined,
      definitionOnlyDiffCount: undefined,
      unknownRelationCount: undefined,
      cells: new Map(
        [...row.cells.entries()].map(([k, cell]) => [
          k,
          {
            fieldId: cell.fieldId,
            status: 'changed' as const,
            baselineSummary: cell.baselineSummary,
            targetSummary: cell.targetSummary,
            changedRecords: cell.changedRecords,
            totalRecords: cell.totalRecords,
            compositeEntries: cell.compositeEntries,
          },
        ]),
      ),
    }))
    const r206LegacyResult: typeof r162BatchRes = {
      ...r162BatchRes,
      rows: r206LegacyRows,
      stats: {
        ...r162BatchRes.stats,
        definitionOnlyDocs: undefined,
        unknownRelationCells: undefined,
      },
      producingRevisions: undefined,
      unresolvedRevisionIds: undefined,
      revisionPairDiffs: undefined,
    }
    const r206LegacyTables = buildBatchCompareTables({
      result: r206LegacyResult,
      rows: r206LegacyResult.rows,
      baseline: r145B1,
      target: r145B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r206LegacyTables.comparison.rows[0]!['Template Relation']).toBe('Unavailable')
    expect(r206LegacyTables.documents.rows[0]!['Unavailable Relations']).toBe(1)
    expect(r206LegacyTables.documents.rows[0]!['Definition-only Differences']).toBe('Unavailable')
    expect(r206LegacyTables.summary.rows).toContainEqual({ Item: 'Earlier Producing Revisions', Value: 'Unavailable' })
    expect(r206LegacyTables.summary.rows).toContainEqual({ Item: 'Later Producing Revisions', Value: 'Unavailable' })
    expect(r206LegacyTables.summary.rows).toContainEqual({ Item: 'Unresolved Revisions', Value: 'Unavailable' })
    expect(r206LegacyTables.summary.rows).toContainEqual({ Item: 'Unavailable Relation Cells', Value: 1 })
    expect(r206LegacyTables.summary.rows).toContainEqual({ Item: 'Definition-only Documents', Value: 'Unavailable' })

    // R21-2: Unprocessed field on both sides (`no-producers`) reports Unavailable consistently in
    // Document Summary, Batch Documents, and Batch Summary.
    const r212P1 = makePage('b-a-doc-1', 'r145-r1', [
      makeValue('f-title', 'title', null, { id: 'u1', processing: 'unprocessed', schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
    ])
    const r212P2 = makePage('b-b-doc-1', 'r145-r1', [
      makeValue('f-title', 'title', null, { id: 'u2', processing: 'unprocessed', schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
    ])
    const r212DocDiff = diffExtractionResults({
      baselinePage: r212P1,
      targetPage: r212P2,
      revisionsById: new Map([['r145-r1', r145R1]]),
      strategy: 'ARTICLE',
    })
    const r212DocTables = buildDocumentCompareTables({
      diff: r212DocDiff,
      rows: r212DocDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Article.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    expect(r212DocTables.comparison.rows[0]!['Template Relation']).toBe('Unavailable')
    expect(r212DocTables.summary.rows).toContainEqual({ Item: 'Unavailable Template Relations', Value: 1 })

    const r212ArtB1: BatchExtraction = { ...r145B1, strategy: 'ARTICLE' }
    const r212ArtB2: BatchExtraction = { ...r145B2, strategy: 'ARTICLE' }
    const r212BatchRes = diffBatchExtractions({
      baseline: r212ArtB1,
      target: r212ArtB2,
      baselinePages: new Map([['b-a-doc-1', r212P1]]),
      targetPages: new Map([['b-b-doc-1', r212P2]]),
      baselineSchema: r145R1,
      targetSchema: r145R1,
      revisionsById: new Map([['r145-r1', r145R1]]),
      basis: 'model',
      documentName: () => 'Article.pdf',
    })
    const r212BatchTables = buildBatchCompareTables({
      result: r212BatchRes,
      rows: r212BatchRes.rows,
      baseline: r212ArtB1,
      target: r212ArtB2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r212BatchTables.comparison.rows[0]!['Template Relation']).toBe('Unavailable')
    expect(r212BatchTables.documents.rows[0]!['Unavailable Relations']).toBe(1)
    expect(r212BatchTables.summary.rows).toContainEqual({ Item: 'Unavailable Relation Cells', Value: 1 })

    // R22-4: Mixed processed (same-definition) + unprocessed (`no-producers`) Catalog cell exports
    // `'Unavailable'` on Comparison sheet, matching Documents (`Unavailable Relations = 1`) and Summary.
    const r224P1 = makePage('b-a-doc-1', 'r145-r1', [
      makeValue('f-title', 'title', 'Keep', { id: 'p1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
      makeValue('f-title', 'title', null, { id: 'p2', recordId: 'r2', path: ['records', 1, 'title'], processing: 'unprocessed', schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
    ])
    const r224P2 = makePage('b-b-doc-1', 'r145-r1', [
      makeValue('f-title', 'title', 'Keep', { id: 'q1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
      makeValue('f-title', 'title', null, { id: 'q2', recordId: 'r2', path: ['records', 1, 'title'], processing: 'unprocessed', schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
    ])
    const r224BatchRes = diffBatchExtractions({
      baseline: r145B1,
      target: r145B2,
      baselinePages: new Map([['b-a-doc-1', r224P1]]),
      targetPages: new Map([['b-b-doc-1', r224P2]]),
      baselineSchema: r145R1,
      targetSchema: r145R1,
      revisionsById: new Map([['r145-r1', r145R1]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const r224BatchTables = buildBatchCompareTables({
      result: r224BatchRes,
      rows: r224BatchRes.rows,
      baseline: r145B1,
      target: r145B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r224BatchTables.comparison.rows[0]!['Template Relation']).toBe('Unavailable')
    expect(r224BatchTables.documents.rows[0]!['Unavailable Relations']).toBe(1)
    expect(r224BatchTables.summary.rows).toContainEqual({ Item: 'Unavailable Relation Cells', Value: 1 })

    // R23-2: Renamed Catalog field (`different-definition`) combined with an unprocessed record (`unknown`)
    // in the same cell must export `'Unavailable'` on Comparison (matching Documents/Summary), while
    // retaining the verified rename in `Template Change`.
    const r232R2: SchemaRevision = {
      ...r145R1,
      schemaRevisionId: 'r232-r2',
      revisionNumber: 2,
      schemaNodes: [{ id: 'f-title', name: 'heading', type: 'string' }],
    }
    const r232B2: BatchExtraction = { ...r145B2, schemaRevisionId: 'r232-r2', schemaRevisionNumber: 2 }
    const r232P1 = makePage('b-a-doc-1', 'r145-r1', [
      makeValue('f-title', 'title', 'Keep', { id: 'p1', recordId: 'r1', path: ['records', 0, 'title'], schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
      makeValue('f-title', 'title', null, { id: 'p2', recordId: 'r2', path: ['records', 1, 'title'], processing: 'unprocessed', schemaRevisionId: 'r145-r1', node: r145R1.schemaNodes[0]! }),
    ])
    const r232P2 = makePage('b-b-doc-1', 'r232-r2', [
      makeValue('f-title', 'heading', 'Keep', { id: 'q1', recordId: 'r1', path: ['records', 0, 'heading'], schemaRevisionId: 'r232-r2', node: r232R2.schemaNodes[0]! }),
      makeValue('f-title', 'heading', null, { id: 'q2', recordId: 'r2', path: ['records', 1, 'heading'], processing: 'unprocessed', schemaRevisionId: 'r232-r2', node: r232R2.schemaNodes[0]! }),
    ])
    const r232BatchRes = diffBatchExtractions({
      baseline: r145B1,
      target: r232B2,
      baselinePages: new Map([['b-a-doc-1', r232P1]]),
      targetPages: new Map([['b-b-doc-1', r232P2]]),
      baselineSchema: r145R1,
      targetSchema: r232R2,
      revisionsById: new Map([['r145-r1', r145R1], ['r232-r2', r232R2]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const r232BatchTables = buildBatchCompareTables({
      result: r232BatchRes,
      rows: r232BatchRes.rows,
      baseline: r145B1,
      target: r232B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r232BatchTables.comparison.rows[0]!['Template Relation']).toBe('Unavailable')
    expect(String(r232BatchTables.comparison.rows[0]!['Template Change'] ?? '')).toContain('title')
    expect(String(r232BatchTables.comparison.rows[0]!['Template Change'] ?? '')).toContain('heading')
    expect(r232BatchTables.documents.rows[0]!['Unavailable Relations']).toBe(1)
    expect(r232BatchTables.summary.rows).toContainEqual({ Item: 'Unavailable Relation Cells', Value: 1 })

    // R23-3: Renaming or adding an Article scalar with `valueSource: 'document'` or `'source-filename'`
    // must preserve the verified rename/addition in the exported `Template Change` column.
    for (const valueSource of ['document', 'source-filename'] as const) {
      const r233R1: SchemaRevision = {
        ...r145R1,
        schemaRevisionId: `r233-${valueSource}-r1`,
        revisionNumber: 1,
        recordScope: 'document',
        schemaNodes: [{ id: 'f-src', name: 'source_label', type: 'string', valueSource }],
      }
      const r233R2: SchemaRevision = {
        ...r145R1,
        schemaRevisionId: `r233-${valueSource}-r2`,
        revisionNumber: 2,
        recordScope: 'document',
        schemaNodes: [
          { id: 'f-src', name: 'source_title', type: 'string', valueSource },
          { id: 'f-added', name: 'added_src', type: 'string', valueSource },
        ],
      }
      const r233B1: BatchExtraction = { ...r145B1, strategy: 'ARTICLE', schemaRevisionId: r233R1.schemaRevisionId, schemaRevisionNumber: 1 }
      const r233B2: BatchExtraction = { ...r145B2, strategy: 'ARTICLE', schemaRevisionId: r233R2.schemaRevisionId, schemaRevisionNumber: 2 }
      const r233Res = diffBatchExtractions({
        baseline: r233B1,
        target: r233B2,
        baselinePages: new Map([
          [
            'b-a-doc-1',
            makePage('b-a-doc-1', r233R1.schemaRevisionId, [
              makeValue('f-src', 'source_label', 'Same', { schemaRevisionId: r233R1.schemaRevisionId, node: r233R1.schemaNodes[0]! }),
            ]),
          ],
        ]),
        targetPages: new Map([
          [
            'b-b-doc-1',
            makePage('b-b-doc-1', r233R2.schemaRevisionId, [
              makeValue('f-src', 'source_title', 'Same', { schemaRevisionId: r233R2.schemaRevisionId, node: r233R2.schemaNodes[0]! }),
              makeValue('f-added', 'added_src', 'New', { schemaRevisionId: r233R2.schemaRevisionId, node: r233R2.schemaNodes[1]! }),
            ]),
          ],
        ]),
        baselineSchema: r233R1,
        targetSchema: r233R2,
        revisionsById: new Map([[r233R1.schemaRevisionId, r233R1], [r233R2.schemaRevisionId, r233R2]]),
        basis: 'model',
        documentName: () => 'Article.pdf',
      })
      const r233Tables = buildBatchCompareTables({
        result: r233Res,
        rows: r233Res.rows,
        baseline: r233B1,
        target: r233B2,
        basis: 'model',
        scopeLabel: 'All documents',
      })
      const renamedRow = r233Tables.comparison.rows.find((row) =>
        /source[_\s]title/i.test(String(row.Field)),
      )!
      expect(String(renamedRow['Template Change'] ?? '')).toContain('renamed')
      expect(String(renamedRow['Template Change'] ?? '')).toContain('source_label')
      expect(String(renamedRow['Template Change'] ?? '')).toContain('source_title')
      const addedRow = r233Tables.comparison.rows.find((row) =>
        /added[_\s]src/i.test(String(row.Field)),
      )!
      expect(String(addedRow['Template Change'] ?? '')).toContain('added')
      expect(String(addedRow['Template Change'] ?? '')).not.toContain('no field changes')
    }

    // R24-4: Transitively aligned Catalog pair (A:headline@r1 -> A:title@r2 -> C:title@r3) without a
    // direct r1->r3 endpoint mapping must NOT export unilateral `added` on the Comparison cell in either
    // direction, while keeping the full revision diff in the Template Changes sheet.
    const r244R1: SchemaRevision = { ...r145R1, schemaRevisionId: 'r244-r1', revisionNumber: 1, schemaNodes: [{ id: 'A', name: 'headline', type: 'string' }] }
    const r244R2: SchemaRevision = { ...r145R1, schemaRevisionId: 'r244-r2', revisionNumber: 2, schemaNodes: [{ id: 'A', name: 'title', type: 'string' }] }
    const r244R3: SchemaRevision = { ...r145R1, schemaRevisionId: 'r244-r3', revisionNumber: 3, schemaNodes: [{ id: 'C', name: 'title', type: 'string' }] }
    const r244B1: BatchExtraction = { ...r145B1, schemaRevisionId: 'r244-r1', schemaRevisionNumber: 1 }
    const r244B3: BatchExtraction = { ...r145B2, schemaRevisionId: 'r244-r3', schemaRevisionNumber: 3 }
    const r244P1 = makePage('b-a-doc-1', 'r244-r1', [
      makeValue('A', 'headline', 'Same', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Bridge', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
    ])
    const r244P3 = makePage('b-b-doc-1', 'r244-r3', [
      makeValue('C', 'title', 'Same', { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r244-r3', node: r244R3.schemaNodes[0]! }),
      makeValue('A', 'title', 'Bridge', { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r244-r2', node: r244R2.schemaNodes[0]! }),
    ])
    const r244Revs = new Map([['r244-r1', r244R1], ['r244-r2', r244R2], ['r244-r3', r244R3]])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r244B1, r244B3, r244P1, r244P3, r244R1, r244R3],
      [r244B3, r244B1, r244P3, r244P1, r244R3, r244R1],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r244Revs,
        basis: 'model',
        documentName: () => 'Catalog.pdf',
      })
      const tables = buildBatchCompareTables({
        result: res,
        rows: res.rows,
        baseline: bB,
        target: tB,
        basis: 'model',
        scopeLabel: 'All documents',
      })
      const cellRow = tables.comparison.rows[0]!
      expect(String(cellRow['Template Change'] ?? '')).not.toMatch(/\badded\b|\bremoved\b/i)
      expect(tables.templateChanges.rows.length).toBeGreaterThan(0)
    }

    // R24-5: Mixed-direction verified additions + removals in one Catalog cell export a verified
    // relation (`Different definition`) and `Metadata Verified = 'Yes'` (never `Unavailable`).
    const r245R1: SchemaRevision = {
      ...r145R1,
      schemaRevisionId: 'r245-r1',
      revisionNumber: 1,
      schemaNodes: [
        { id: 'A', name: 'title', type: 'string' },
        { id: 'B', name: 'author', type: 'string' },
      ],
    }
    const r245R2: SchemaRevision = {
      ...r145R1,
      schemaRevisionId: 'r245-r2',
      revisionNumber: 2,
      schemaNodes: [{ id: 'B', name: 'author', type: 'string' }],
    }
    const r245B1: BatchExtraction = { ...r145B1, schemaRevisionId: 'r245-r1', schemaRevisionNumber: 1 }
    const r245B2: BatchExtraction = { ...r145B2, schemaRevisionId: 'r245-r1', schemaRevisionNumber: 1 }
    const r245Res = diffBatchExtractions({
      baseline: r245B1,
      target: r245B2,
      baselinePages: new Map([
        [
          'b-a-doc-1',
          makePage('b-a-doc-1', 'r245-r2', [
            makeValue('A', 'title', 'T1', { id: 'x1', recordId: 'rec-1', path: ['records', 0, 'title'], schemaRevisionId: 'r245-r1', node: r245R1.schemaNodes[0]! }),
            makeValue('B', 'author', 'Au1', { id: 'x2', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r245-r1', node: r245R1.schemaNodes[1]! }),
            makeValue('B', 'author', 'Au2', { id: 'x3', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r245-r2', node: r245R2.schemaNodes[0]! }),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          'b-b-doc-1',
          makePage('b-b-doc-1', 'r245-r2', [
            makeValue('B', 'author', 'Au1', { id: 'y1', recordId: 'rec-1', path: ['records', 0, 'author'], schemaRevisionId: 'r245-r2', node: r245R2.schemaNodes[0]! }),
            makeValue('A', 'title', 'T2', { id: 'y2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r245-r1', node: r245R1.schemaNodes[0]! }),
            makeValue('B', 'author', 'Au2', { id: 'y3', recordId: 'rec-2', path: ['records', 1, 'author'], schemaRevisionId: 'r245-r1', node: r245R1.schemaNodes[1]! }),
          ]),
        ],
      ]),
      baselineSchema: r245R1,
      targetSchema: r245R1,
      revisionsById: new Map([['r245-r1', r245R1], ['r245-r2', r245R2]]),
      basis: 'model',
      documentName: () => 'Catalog.pdf',
    })
    const r245Tables = buildBatchCompareTables({
      result: r245Res,
      rows: r245Res.rows,
      baseline: r245B1,
      target: r245B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    const r245TitleRow = r245Tables.comparison.rows.find((row) => row.Field === 'title')!
    expect(r245TitleRow['Template Relation']).toBe('Different definition')
    expect(r245TitleRow['Metadata Verified']).toBe('Yes')
    expect(r245Tables.documents.rows[0]!['Unavailable Relations']).toBe(0)

    // R24-6: Document and Batch exports MUST agree on `Metadata Verified = 'No'` for unprocessed
    // (`no-producers`) rows even when both schema revisions resolve cleanly.
    expect(r212DocTables.comparison.rows[0]!['Metadata Verified']).toBe('No')
    expect(r212BatchTables.comparison.rows[0]!['Metadata Verified']).toBe('No')

    // R25-3: Document export for transitively aligned matched + unmatched records (`A:headline@r1 -> A:title@r2 -> C:title@r3`)
    // must NOT export spurious `added; removed` on Comparison rows (emits rename instead).
    const r253P1 = makePage('b-a-doc-1', 'r244-r1', [
      makeValue('A', 'headline', 'Same', { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Bridge', { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
      makeValue('A', 'headline', 'Extra', { id: 'p3', recordId: 'rec-3', path: ['records', 2, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
    ])
    const r253DocDiff = diffExtractionResults({
      baselinePage: r253P1,
      targetPage: r244P3,
      revisionsById: r244Revs,
      strategy: 'CATALOG',
    })
    const r253DocTables = buildDocumentCompareTables({
      diff: r253DocDiff,
      rows: r253DocDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Catalog.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    for (const row of r253DocTables.comparison.rows) {
      expect(String(row['Template Change'] ?? '')).not.toMatch(/\badded\b|\bremoved\b/i)
    }

    // R25-4: Unmatched transitively surviving Catalog field (`A:headline@r1` + `A:title@r2` vs empty
    // Catalog at `C:title@r3`) must NOT export `removed` or `added` on Comparison in either direction.
    const r254P1 = makePage('b-a-doc-1', 'r244-r2', [
      makeValue('A', 'headline', 'One', { id: 'u1', recordId: 'rec-1', path: ['records', 0, 'headline'], schemaRevisionId: 'r244-r1', node: r244R1.schemaNodes[0]! }),
      makeValue('A', 'title', 'Two', { id: 'u2', recordId: 'rec-2', path: ['records', 1, 'title'], schemaRevisionId: 'r244-r2', node: r244R2.schemaNodes[0]! }),
    ])
    const r254PEmpty = makePage('b-b-doc-1', 'r244-r3', [])
    for (const [bB, tB, bP, tP, bS, tS] of [
      [r244B1, r244B3, r254P1, r254PEmpty, r244R1, r244R3],
      [r244B3, r244B1, r254PEmpty, r254P1, r244R3, r244R1],
    ] as const) {
      const res = diffBatchExtractions({
        baseline: bB,
        target: tB,
        baselinePages: new Map([[bP.extractionId, bP]]),
        targetPages: new Map([[tP.extractionId, tP]]),
        baselineSchema: bS,
        targetSchema: tS,
        revisionsById: r244Revs,
        basis: 'model',
        documentName: () => 'Catalog.pdf',
      })
      const tables = buildBatchCompareTables({
        result: res,
        rows: res.rows,
        baseline: bB,
        target: tB,
        basis: 'model',
        scopeLabel: 'All documents',
      })
      for (const row of tables.comparison.rows) {
        expect(String(row['Template Change'] ?? '')).not.toMatch(/\badded\b|\bremoved\b/i)
      }
    }

    // R25-6: Programmatic Batch export of incompatible strategies (ARTICLE vs CATALOG) records
    // explicit `Comparison Status` and both strategies in Summary.
    const r256ArtB: BatchExtraction = { ...r145B1, strategy: 'ARTICLE' }
    const r256CatB: BatchExtraction = { ...r145B2, strategy: 'CATALOG' }
    const r256Res = diffBatchExtractions({
      baseline: r256ArtB,
      target: r256CatB,
      baselinePages: new Map([['b-a-doc-1', r212P1]]),
      targetPages: new Map([['b-b-doc-1', r212P2]]),
      baselineSchema: r145R1,
      targetSchema: r145R1,
      revisionsById: new Map([['r145-r1', r145R1]]),
      basis: 'model',
      documentName: () => 'Doc.pdf',
    })
    const r256Tables = buildBatchCompareTables({
      result: r256Res,
      rows: r256Res.rows,
      baseline: r256ArtB,
      target: r256CatB,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r256Tables.summary.rows).toContainEqual({
      Item: 'Comparison Status',
      Value: 'Incompatible strategies (ARTICLE vs CATALOG)',
    })
    expect(r256Tables.summary.rows).toContainEqual({
      Item: 'Strategy',
      Value: 'ARTICLE vs CATALOG (incompatible)',
    })
  })

  it('preserves property names for changed object-array items in CSV and XLSX exports (R29-7)', async () => {
    const r297Node: SchemaNode = {
      id: 'f-people',
      name: 'people',
      type: 'array',
      children: [
        { id: 'c-author', name: 'author', type: 'string' },
        { id: 'c-editor', name: 'editor', type: 'string' },
      ],
    }
    const r297Rev: SchemaRevision = {
      schemaRevisionId: 'r297-rev-1',
      extractionSchemaId: 'schema-1',
      revisionNumber: 1,
      origin: 'researcher-edit',
      stabilisedAt: null,
      recordDescription: 'People record',
      recordScope: 'document',
      schemaNodes: [r297Node],
      createdAt: '2026-12-01T00:00:00.000Z',
    }
    const r297Diff = diffExtractionResults({
      baselinePage: makePage('r297-b', 'r297-rev-1', [
        makeValue('f-people', 'people', [{ author: 'Ada', editor: null }], { schemaRevisionId: 'r297-rev-1', node: r297Node }),
      ]),
      targetPage: makePage('r297-t', 'r297-rev-1', [
        makeValue('f-people', 'people', [{ author: null, editor: 'Ada' }], { schemaRevisionId: 'r297-rev-1', node: r297Node }),
      ]),
      revisionsById: new Map([['r297-rev-1', r297Rev]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const r297Groups = r297Diff.records.map((group) => ({ group, rows: group.rows }))
    const r297Tables = buildDocumentCompareTables({
      diff: r297Diff,
      rows: r297Groups,
      sourceDocumentName: 'People.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    expect(r297Tables.comparison.rows[0]!['Status']).toBe('Changed')
    expect(r297Tables.comparison.rows[0]!['Earlier Value']).toBe('author: Ada')
    expect(r297Tables.comparison.rows[0]!['Later Value']).toBe('editor: Ada')
    expect(r297Tables.compositeDetails.rows[0]!['Status']).toBe('changed')
    expect(r297Tables.compositeDetails.rows[0]!['Earlier Value']).toBe('author: Ada')
    expect(r297Tables.compositeDetails.rows[0]!['Later Value']).toBe('editor: Ada')
    const r297Csv = await (
      await documentCompareExportBlob({
        diff: r297Diff,
        rows: r297Groups,
        sourceDocumentName: 'People.pdf',
        earlierLabel: 'Run 1',
        laterLabel: 'Run 2',
        scopeLabel: 'All fields',
        format: 'csv',
      })
    ).text()
    expect(r297Csv).toContain('author: Ada')
    expect(r297Csv).toContain('editor: Ada')
  })

  it('keeps nested transitive renames consistent across Comparison and Template Changes sheets (R30-3) and surfaces nested Value Disagreement changes in CSV (R30-6)', async () => {
    // R30-3: `book { A:headline } -> book { A:title } -> book { B:title }` must report `modified: renamed`
    // identically in row details, XLSX Comparison, and XLSX Template Changes (no spurious added/removed).
    const mkRev = (id: string, num: number, childId: string, childName: string): SchemaRevision => ({
      schemaRevisionId: id,
      extractionSchemaId: 'schema-r303',
      revisionNumber: num,
      origin: 'researcher-edit',
      stabilisedAt: null,
      recordDescription: 'Book record',
      recordScope: 'records',
      schemaNodes: [
        { id: 'book', name: 'book', type: 'object', children: [{ id: childId, name: childName, type: 'string' }] },
      ],
      createdAt: '2026-12-01T00:00:00.000Z',
    })
    const r1 = mkRev('r303-1', 1, 'A', 'headline')
    const r2 = mkRev('r303-2', 2, 'A', 'title')
    const r3 = mkRev('r303-3', 3, 'B', 'title')
    const revs = new Map([['r303-1', r1], ['r303-2', r2], ['r303-3', r3]])
    const p1 = makePage('r303-p1', 'r303-1', [
      makeValue('book', 'book', { headline: 'Alpha' }, { id: 'p1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r303-1', node: r1.schemaNodes[0]! }),
      makeValue('book', 'book', { headline: 'Beta' }, { id: 'p2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r303-1', node: r1.schemaNodes[0]! }),
    ])
    const p2 = makePage('r303-p2', 'r303-3', [
      makeValue('book', 'book', { title: 'Alpha' }, { id: 'q1', recordId: 'rec-1', path: ['records', 0, 'book'], schemaRevisionId: 'r303-2', node: r2.schemaNodes[0]! }),
      makeValue('book', 'book', { title: 'Beta' }, { id: 'q2', recordId: 'rec-2', path: ['records', 1, 'book'], schemaRevisionId: 'r303-3', node: r3.schemaNodes[0]! }),
    ])
    const r303Diff = diffExtractionResults({
      baselinePage: p1,
      targetPage: p2,
      revisionsById: revs,
      strategy: 'CATALOG',
      basis: 'model',
    })
    const r303Tables = buildDocumentCompareTables({
      diff: r303Diff,
      rows: r303Diff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Catalog.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
      revisionsById: revs,
    })
    const r1r3CompRow = r303Tables.comparison.rows.find((r) => String(r['Later Revision']).includes('r303-3'))!
    expect(String(r1r3CompRow['Template Change'])).toContain('book.headline -> book.title')
    const r1r3TemplateRows = r303Tables.templateChanges.rows.filter(
      (r) => String(r['Revision Pair']).includes('r303-1') && String(r['Revision Pair']).includes('r303-3'),
    )
    expect(r1r3TemplateRows).toHaveLength(1)
    expect(r1r3TemplateRows[0]!['Change']).toBe('modified')
    expect(String(r1r3TemplateRows[0]!['Details'])).toContain('renamed')

    // R30-6: Nested unresolved Value Disagreements on `{ year: null }` (`1900 or 1901` vs `1900 or 1902`)
    // must appear in exported CSV Comparison values under `model` basis and stay resolved under `reviewed`.
    const pubNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'year', type: 'integer' }],
    }
    const pubRev: SchemaRevision = {
      schemaRevisionId: 'r306-rev-1',
      extractionSchemaId: 'schema-r306',
      revisionNumber: 1,
      origin: 'researcher-edit',
      stabilisedAt: null,
      recordDescription: 'Publication',
      recordScope: 'document',
      schemaNodes: [pubNode],
      createdAt: '2026-12-01T00:00:00.000Z',
    }
    const pubBase = makePage('r306-b', 'r306-rev-1', [
      makeValue('f-pub', 'publication', { year: null }, {
        schemaRevisionId: 'r306-rev-1',
        node: pubNode,
        disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
        correction: {
          version: 1,
          decision: { action: 'APPROVED', choices: [{ path: ['c-yr'], value: 1900 }] },
          links: [],
        } as unknown as SavedValue['correction'],
      } as Partial<SavedValue>),
    ])
    const pubTarget = makePage('r306-t', 'r306-rev-1', [
      makeValue('f-pub', 'publication', { year: null }, {
        schemaRevisionId: 'r306-rev-1',
        node: pubNode,
        disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1902, segments: ['p1_s3'] }] }],
        correction: {
          version: 1,
          decision: { action: 'APPROVED', choices: [{ path: ['c-yr'], value: 1900 }] },
          links: [],
        } as unknown as SavedValue['correction'],
      } as Partial<SavedValue>),
    ])
    const r306ModelDiff = diffExtractionResults({
      baselinePage: pubBase,
      targetPage: pubTarget,
      revisionsById: new Map([['r306-rev-1', pubRev]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const r306ModelCsv = await (
      await documentCompareExportBlob({
        diff: r306ModelDiff,
        rows: r306ModelDiff.records.map((group) => ({ group, rows: group.rows })),
        sourceDocumentName: 'Pub.pdf',
        earlierLabel: 'Run 1',
        laterLabel: 'Run 2',
        scopeLabel: 'All fields',
        format: 'csv',
      })
    ).text()
    expect(r306ModelCsv).toContain('year: 1900 or 1901')
    expect(r306ModelCsv).toContain('year: 1900 or 1902')

    const r306ReviewedDiff = diffExtractionResults({
      baselinePage: pubBase,
      targetPage: pubTarget,
      revisionsById: new Map([['r306-rev-1', pubRev]]),
      strategy: 'ARTICLE',
      basis: 'reviewed',
    })
    expect(r306ReviewedDiff.records[0]!.rows[0]!.status).toBe('unchanged')
    const r306ReviewedCsv = await (
      await documentCompareExportBlob({
        diff: r306ReviewedDiff,
        rows: r306ReviewedDiff.records.map((group) => ({ group, rows: group.rows })),
        sourceDocumentName: 'Pub.pdf',
        earlierLabel: 'Run 1',
        laterLabel: 'Run 2',
        scopeLabel: 'All fields',
        format: 'csv',
      })
    ).text()
    expect(r306ReviewedCsv).not.toContain('1901')
    expect(r306ReviewedCsv).not.toContain('1902')

    // R31-4: Renaming a disputed child (`publication.year` -> `publication.date`) while keeping its
    // immutable ID must still surface unresolved disagreement alternatives in both model and
    // unresolved reviewed CSV exports (and omit them once resolved under the reviewed basis).
    const pubDateNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'date', type: 'integer' }],
    }
    const pubDateRev: SchemaRevision = {
      ...pubRev,
      schemaRevisionId: 'r314-rev-2',
      revisionNumber: 2,
      schemaNodes: [pubDateNode],
    }
    const pubDateBaseUnresolved = makePage('r314-b', 'r306-rev-1', [
      makeValue('f-pub', 'publication', { year: null }, {
        schemaRevisionId: 'r306-rev-1',
        node: pubNode,
        disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
      } as Partial<SavedValue>),
    ])
    const pubDateTargetUnresolved = makePage('r314-t', 'r314-rev-2', [
      makeValue('f-pub', 'publication', { date: null }, {
        schemaRevisionId: 'r314-rev-2',
        node: pubDateNode,
        disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1902, segments: ['p1_s3'] }] }],
      } as Partial<SavedValue>),
    ])
    for (const basis of ['model', 'reviewed'] as const) {
      const r314Diff = diffExtractionResults({
        baselinePage: pubDateBaseUnresolved,
        targetPage: pubDateTargetUnresolved,
        revisionsById: new Map([
          ['r306-rev-1', pubRev],
          ['r314-rev-2', pubDateRev],
        ]),
        strategy: 'ARTICLE',
        basis,
      })
      const r314Csv = await (
        await documentCompareExportBlob({
          diff: r314Diff,
          rows: r314Diff.records.map((group) => ({ group, rows: group.rows })),
          sourceDocumentName: 'Pub.pdf',
          earlierLabel: 'Run 1',
          laterLabel: 'Run 2',
          scopeLabel: 'All fields',
          format: 'csv',
        })
      ).text()
      expect(r314Csv).toContain('year: 1900 or 1901')
      expect(r314Csv).toContain('date: 1900 or 1902')
    }

    // R32-2: Typed disagreement changes (`[1900, 1901]` vs `["1900", "1901"]`) and separator
    // collisions must remain distinct in both Document CSV and XLSX Different Readings sheet.
    const pubYearStrNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [{ id: 'c-yr', name: 'year', type: 'string' }],
    }
    const pubYearStrRev: SchemaRevision = {
      ...pubRev,
      schemaRevisionId: 'r322-rev-2',
      revisionNumber: 2,
      schemaNodes: [pubYearStrNode],
    }
    const r322TypedDiff = diffExtractionResults({
      baselinePage: makePage('r322-b', 'r306-rev-1', [
        makeValue('f-pub', 'publication', { year: null }, {
          schemaRevisionId: 'r306-rev-1',
          node: pubNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r322-t', 'r322-rev-2', [
        makeValue('f-pub', 'publication', { year: null }, {
          schemaRevisionId: 'r322-rev-2',
          node: pubYearStrNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: '1900', segments: ['p1_s1'] }, { value: '1901', segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r306-rev-1', pubRev], ['r322-rev-2', pubYearStrRev]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const r322Tables = buildDocumentCompareTables({
      diff: r322TypedDiff,
      rows: r322TypedDiff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Pub.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    expect(r322Tables.comparison.rows[0]!['Earlier Value']).toBe('year: [1900, 1901]')
    expect(r322Tables.comparison.rows[0]!['Later Value']).toBe('year: ["1900", "1901"]')
    const earlierDr = r322Tables.disagreements.rows.filter((r) => r.Side === 'Earlier').map((r) => r.Alternative)
    const laterDr = r322Tables.disagreements.rows.filter((r) => r.Side === 'Later').map((r) => r.Alternative)
    expect(earlierDr).toEqual(['1900', '1901'])
    expect(laterDr).toEqual(['"1900"', '"1901"'])

    // R32-3: Sibling table-cell edits while a Value Disagreement remains PENDING must preserve
    // the contested Review label (`Different readings (cells edited)`) and include unresolved
    // alternatives in CSV value summaries.
    const pubAuthorsNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [
        { id: 'c-yr', name: 'year', type: 'integer' },
        { id: 'c-auth', name: 'authors', type: 'array', children: [{ id: 'c-name', name: 'name', type: 'string' }] },
      ],
    }
    const pubAuthorsRev: SchemaRevision = {
      ...pubRev,
      schemaRevisionId: 'r323-rev-1',
      schemaNodes: [pubAuthorsNode],
    }
    const r323Diff = diffExtractionResults({
      baselinePage: makePage('r323-b', 'r323-rev-1', [
        makeValue('f-pub', 'publication', { year: null, authors: [{ name: 'Ada' }] }, {
          schemaRevisionId: 'r323-rev-1',
          node: pubAuthorsNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
          editedCells: [{ path: ['document', 'publication', 'authors', 0, 'name'], value: 'Ada Lovelace' }],
          correction: { version: 1, decision: { action: 'PENDING' }, links: [] } as unknown as SavedValue['correction'],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r323-t', 'r323-rev-1', [
        makeValue('f-pub', 'publication', { year: null, authors: [{ name: 'Ada' }] }, {
          schemaRevisionId: 'r323-rev-1',
          node: pubAuthorsNode,
          disagreement: [{ path: ['c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
          editedCells: [{ path: ['document', 'publication', 'authors', 0, 'name'], value: 'Grace Hopper' }],
          correction: { version: 2, decision: { action: 'PENDING' }, links: [] } as unknown as SavedValue['correction'],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r323-rev-1', pubAuthorsRev]]),
      strategy: 'ARTICLE',
      basis: 'reviewed',
    })
    const r323Csv = await (
      await documentCompareExportBlob({
        diff: r323Diff,
        rows: r323Diff.records.map((group) => ({ group, rows: group.rows })),
        sourceDocumentName: 'Pub.pdf',
        earlierLabel: 'Run 1',
        laterLabel: 'Run 2',
        scopeLabel: 'All fields',
        format: 'csv',
      })
    ).text()
    expect(r323Csv).toContain('Different readings (cells edited)')
    expect(r323Csv).toContain('year: 1900 or 1901')

    // R33-2: Batch CSV/XLSX must distinguish an unresolved Value Disagreement (`{year: null}` with
    // `"1900"` / `"1901"`) from a single literal reading (`{year: "1900 or 1901"}`).
    const mkArtBatch = (id: string, extId: string): BatchExtraction => ({
      batchExtractionId: id,
      projectContextId: 'proj-1',
      schemaRevisionId: 'r322-rev-2',
      extractionSchemaId: 'schema-1',
      extractionSchemaName: 'Pub',
      schemaRevisionNumber: 2,
      strategy: 'ARTICLE',
      executionStatus: 'COMPLETED',
      createdAt: '2026-12-01T10:00:00Z',
      trial: false,
      members: [
        {
          extractionId: extId,
          sourceDocumentId: 'doc-1',
          sourceRepresentationRevisionId: 'src-1',
          executionStatus: 'COMPLETED',
          completed: true,
          reviewable: true,
          missingCount: 0,
          currentReview: null,
        },
      ],
    })
    const r332B1 = mkArtBatch('r332-b1', 'r332-ext-1')
    const r332B2 = mkArtBatch('r332-b2', 'r332-ext-2')
    const r332BatchRes = diffBatchExtractions({
      baseline: r332B1,
      target: r332B2,
      baselinePages: new Map([
        [
          r332B1.members[0]!.extractionId,
          makePage(r332B1.members[0]!.extractionId, 'r322-rev-2', [
            makeValue('f-pub', 'publication', { year: null }, {
              schemaRevisionId: 'r322-rev-2',
              node: pubYearStrNode,
              disagreement: [{ path: ['c-yr'], alternatives: [{ value: '1900', segments: ['p1_s1'] }, { value: '1901', segments: ['p1_s2'] }] }],
            } as Partial<SavedValue>),
          ]),
        ],
      ]),
      targetPages: new Map([
        [
          r332B2.members[0]!.extractionId,
          makePage(r332B2.members[0]!.extractionId, 'r322-rev-2', [
            makeValue('f-pub', 'publication', { year: '1900 or 1901' }, {
              schemaRevisionId: 'r322-rev-2',
              node: pubYearStrNode,
            } as Partial<SavedValue>),
          ]),
        ],
      ]),
      baselineSchema: pubYearStrRev,
      targetSchema: pubYearStrRev,
      revisionsById: new Map([['r322-rev-2', pubYearStrRev]]),
      basis: 'model',
      documentName: () => 'Article.pdf',
    })
    const r332Tables = buildBatchCompareTables({
      result: r332BatchRes,
      rows: r332BatchRes.rows,
      baseline: r332B1,
      target: r332B2,
      basis: 'model',
      scopeLabel: 'All documents',
    })
    expect(r332Tables.comparison.rows[0]!['Earlier Value']).not.toBe(r332Tables.comparison.rows[0]!['Later Value'])
    expect(String(r332Tables.comparison.rows[0]!['Earlier Value'])).toContain('Different readings')

    // R33-3: Document CSV and XLSX Different Readings must distinguish colliding dotted paths
    // (`["original.year"]` vs `["original","year"]`).
    const dottedNode: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [
        { id: 'c-lang', name: 'language', type: 'string' },
        { id: 'c-dotted', name: 'original.year', type: 'integer' },
        { id: 'c-orig', name: 'original', type: 'object', children: [{ id: 'c-yr', name: 'year', type: 'integer' }] },
      ],
    }
    const dottedRev: SchemaRevision = { ...pubRev, schemaRevisionId: 'r333-rev-1', schemaNodes: [dottedNode] }
    const dottedVal = { language: 'Latin', 'original.year': null, original: { year: null } }
    const r333Diff = diffExtractionResults({
      baselinePage: makePage('r333-b', 'r333-rev-1', [
        makeValue('f-pub', 'publication', dottedVal, {
          schemaRevisionId: 'r333-rev-1',
          node: dottedNode,
          disagreement: [{ path: ['c-dotted'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r333-t', 'r333-rev-1', [
        makeValue('f-pub', 'publication', dottedVal, {
          schemaRevisionId: 'r333-rev-1',
          node: dottedNode,
          disagreement: [{ path: ['c-orig', 'c-yr'], alternatives: [{ value: 1900, segments: ['p1_s1'] }, { value: 1901, segments: ['p1_s2'] }] }],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r333-rev-1', dottedRev]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const r333Tables = buildDocumentCompareTables({
      diff: r333Diff,
      rows: r333Diff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Pub.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    expect(r333Tables.comparison.rows[0]!['Earlier Value']).toContain('["original.year"]')
    expect(r333Tables.comparison.rows[0]!['Later Value']).toContain('["original","year"]')
    expect(r333Tables.disagreements.rows.find((r) => r.Side === 'Earlier')!.Part).toBe('["original.year"]')
    expect(r333Tables.disagreements.rows.find((r) => r.Side === 'Later')!.Part).toBe('["original","year"]')

    // R34-3 + R34-4: When both literal `original.year` and nested `original -> year` carry
    // differing disagreements AND modified descriptions between revisions, Comparison exports,
    // Different Readings, and Template Changes must ALL keep both paths distinct.
    const dottedNodeV2: SchemaNode = {
      id: 'f-pub',
      name: 'publication',
      type: 'object',
      children: [
        { id: 'c-lang', name: 'language', type: 'string' },
        { id: 'c-dotted', name: 'original.year', type: 'integer', description: 'Literal dotted note' },
        {
          id: 'c-orig',
          name: 'original',
          type: 'object',
          children: [{ id: 'c-yr', name: 'year', type: 'integer', description: 'Nested note' }],
        },
      ],
    }
    const dottedRevV2: SchemaRevision = {
      ...dottedRev,
      schemaRevisionId: 'r344-rev-2',
      revisionNumber: 2,
      schemaNodes: [dottedNodeV2],
    }
    const r344Diff = diffExtractionResults({
      baselinePage: makePage('r344-b', 'r333-rev-1', [
        makeValue('f-pub', 'publication', dottedVal, {
          schemaRevisionId: 'r333-rev-1',
          node: dottedNode,
          disagreement: [
            { path: ['c-dotted'], alternatives: [{ value: 1870, segments: ['p1_s1'] }, { value: 1871, segments: ['p1_s2'] }] },
            { path: ['c-orig', 'c-yr'], alternatives: [{ value: 1900, segments: ['p1_s3'] }, { value: 1901, segments: ['p1_s4'] }] },
          ],
        } as Partial<SavedValue>),
      ]),
      targetPage: makePage('r344-t', 'r344-rev-2', [
        makeValue('f-pub', 'publication', dottedVal, {
          schemaRevisionId: 'r344-rev-2',
          node: dottedNodeV2,
          disagreement: [
            { path: ['c-dotted'], alternatives: [{ value: 1870, segments: ['p1_s1'] }, { value: 1871, segments: ['p1_s2'] }] },
            { path: ['c-orig', 'c-yr'], alternatives: [{ value: 1902, segments: ['p1_s3'] }, { value: 1901, segments: ['p1_s4'] }] },
          ],
        } as Partial<SavedValue>),
      ]),
      revisionsById: new Map([['r333-rev-1', dottedRev], ['r344-rev-2', dottedRevV2]]),
      strategy: 'ARTICLE',
      basis: 'model',
    })
    const r344Tables = buildDocumentCompareTables({
      diff: r344Diff,
      rows: r344Diff.records.map((group) => ({ group, rows: group.rows })),
      sourceDocumentName: 'Pub.pdf',
      earlierLabel: 'Run 1',
      laterLabel: 'Run 2',
      scopeLabel: 'All fields',
    })
    expect(r344Tables.comparison.rows[0]!['Earlier Value']).toContain('["original.year"]')
    expect(r344Tables.comparison.rows[0]!['Earlier Value']).toContain('["original","year"]')
    expect(String(r344Tables.comparison.rows[0]!['Template Change'])).toContain('publication.original\\.year')
    expect(String(r344Tables.comparison.rows[0]!['Template Change'])).toContain('publication.original.year')
    const r344TemplateFields = r344Tables.templateChanges.rows.map((r) => r.Field)
    expect(r344TemplateFields).toContain('publication.original\\.year')
    expect(r344TemplateFields).toContain('publication.original.year')
    const r344DrParts = new Set(r344Tables.disagreements.rows.map((r) => r.Part))
    expect([...r344DrParts].sort()).toEqual(['["original","year"]', '["original.year"]'])
  })
})
