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
      makeValue('f-author', 'author', '=SUM(A1)', { path: ['records', 0, 'author'] }),
      makeValue('f-refs', 'references', ['Ref 1', 'Ref 2'], {
        path: ['records', 0, 'references'],
        node: { id: 'f-refs', name: 'references', type: 'array', itemType: 'string' } as SchemaNode,
      }),
    ])
    const p2 = makePage('ext-2', 'rev-2', [
      { ...contestedValue, path: ['records', 0, 'author'] } as SavedValue,
      makeValue('f-refs', 'references', ['Ref 1', longText], {
        path: ['records', 0, 'references'],
        node: { id: 'f-refs', name: 'references', type: 'array', itemType: 'string' } as SchemaNode,
      }),
      makeValue('f-shelf', 'shelfmark', 'MS 402', { path: ['records', 0, 'shelfmark'] }),
    ])

    const diff = diffExtractionResults({
      baselinePage: p1,
      targetPage: p2,
      baselineSchema: schema1,
      targetSchema: schema2,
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
    })

    expect(tables.comparison.columns).toContain('Record Alignment')
    expect(tables.comparison.rows[0]!.Field).toBe('author')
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
    })
    const csvText = await csvBlob.text()
    expect(csvText).toContain("'=SUM(A1)")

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
    expect(files['xl/sharedStrings.xml']).toContain('[cut: the full value is in Studio]')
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
      ['b-1-doc-1', makePage('b-1-doc-1', 'rev-1', [makeValue('f-author', 'author', 'G. Rossi')])],
      [
        'b-2-doc-1',
        makePage('b-2-doc-1', 'rev-2', [
          makeValue('f-author', 'author', 'Giovanni Rossi'),
          makeValue('f-shelf', 'shelfmark', 'MS 402'),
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
    expect(filtered.summary.rows).toContainEqual({ Item: 'Changed Documents', Value: 0 })
    expect(filtered.summary.rows).toContainEqual({ Item: 'Unavailable Documents', Value: 1 })
    expect(tables.comparison.rows.find((row) => row.Alignment === 'Unavailable')?.Status).toBe('Later extraction failed.')
    expect(tables.comparison.rows.find((row) => row.Alignment === 'Later only')?.Status).toBe('Extracted only in later round.')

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
})
