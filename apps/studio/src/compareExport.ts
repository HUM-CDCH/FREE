import {
  buildIdentityTable,
  createExportFilename,
  createXlsxBlob,
  downloadBlob,
  serializeCsv,
  type CellValue,
  type CompanionSheet,
  type Table,
} from 'extraction-result-export'
import type { BatchExtraction } from '../shared/batchExtraction.contract'
import type { SchemaRevisionDiff, SchemaRevisionFieldChange } from '../shared/schemaChanges'
import { summarizeBatchCompareRows, type BatchCompareDocumentRow, type BatchComparisonResult } from './batchComparison'
import { batchCompareRowStatus, type BatchCompareRow } from './projectContexts/batchCompareRows'
import type {
  ComparedFieldRow,
  ComparedRecordGroup,
  ComparedSide,
  ComparisonBasis,
  ExtractionResultDiff,
  TemplateCause,
  ValueDiffStatus,
} from './extractionResultDiff'

export type CompareExportFormat = 'csv' | 'xlsx'

/** Excel holds 32,767 characters in a cell; a longer value is cut with a note, never silently. */
const CELL_LIMIT = 32_000
const csvBlob = (table: Table) => new Blob([serializeCsv(table)], { type: 'text/csv;charset=utf-8' })
const fitCell = (value: CellValue): CellValue =>
  typeof value === 'string' && value.length > CELL_LIMIT
    ? `${value.slice(0, CELL_LIMIT)}… [cut: the full value is in FREE]`
    : value
const fitTable = (table: Table): Table => ({
  ...table,
  rows: table.rows.map((row) =>
    Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fitCell(value)])),
  ),
})

function formatStatus(status: ValueDiffStatus): string {
  switch (status) {
    case 'unchanged':
      return 'Unchanged'
    case 'changed':
      return 'Changed'
    case 'added':
      return 'New field'
    case 'removed':
      return 'Removed field'
    case 'newly-found':
      return 'Found'
    case 'lost':
      return 'Not found'
    case 'unreadable':
      return 'Not read'
  }
}

function formatCause(cause: TemplateCause): string {
  switch (cause) {
    case 'same-template':
      return 'Same template'
    case 'template-edited':
      return 'Template edited'
    case 'template-added':
      return 'Added to template'
    case 'template-removed':
      return 'Removed from template'
    case 'unknown':
      return 'Unknown'
  }
}

function formatRecordAlignment(alignment: ComparedRecordGroup['alignment']): string {
  switch (alignment) {
    case 'matched':
      return 'Matched'
    case 'only-in-baseline':
      return 'Earlier only'
    case 'only-in-target':
      return 'Later only'
  }
}

function formatBatchAlignment(alignment: BatchCompareDocumentRow['alignment']): string {
  switch (alignment) {
    case 'shared':
      return 'Shared'
    case 'unavailable':
      return 'Unavailable'
    case 'only-in-baseline':
      return 'Earlier only'
    case 'only-in-target':
      return 'Later only'
  }
}

function formatSchemaChange(change: SchemaRevisionFieldChange | null): string {
  if (!change) return ''
  const parts: string[] = [change.kind]
  if (change.before && change.after && change.before.name !== change.after.name) {
    parts.push(`${change.before.name} -> ${change.after.name}`)
  }
  if (change.details.length > 0) {
    parts.push(change.details.join(', '))
  }
  return parts.join(': ')
}

function exportSideText(side: ComparedSide, basis: ComparisonBasis): string | null {
  if (side.present) return side.activeText
  if (basis === 'reviewed' && side.decisionKind === 'rejected') return 'Rejected'
  return null
}

function buildTemplateChangesTable(schemaDiff: SchemaRevisionDiff | null): Table {
  const columns = [
    'Change',
    'Field',
    'Previous Name',
    'Previous Type',
    'Current Type',
    'Details',
    'Previous Description',
    'Current Description',
  ]
  if (!schemaDiff || schemaDiff.sameDefinition) return { columns, rows: [] }
  return {
    columns,
    rows: schemaDiff.changes.map((change) => ({
      Change: change.kind,
      Field: change.after?.name ?? change.before?.name ?? change.id,
      'Previous Name': change.before?.name ?? null,
      'Previous Type': change.before?.type ?? null,
      'Current Type': change.after?.type ?? null,
      Details: change.details.length > 0 ? change.details.join(', ') : null,
      'Previous Description': change.before?.description ?? null,
      'Current Description': change.after?.description ?? null,
    })),
  }
}

export type DocumentCompareExportGroup = {
  group: ComparedRecordGroup
  rows: readonly ComparedFieldRow[]
}

export function buildDocumentCompareTables(options: {
  diff: ExtractionResultDiff
  rows: readonly DocumentCompareExportGroup[]
  sourceDocumentName: string
  earlierLabel: string
  laterLabel: string
  scopeLabel: string
  exportedAt?: string
}): {
  comparison: Table
  summary: Table
  templateChanges: Table
  compositeDetails: Table
  disagreements: Table
} {
  const {
    diff,
    rows,
    sourceDocumentName,
    earlierLabel,
    laterLabel,
    scopeLabel,
    exportedAt = new Date().toISOString(),
  } = options
  const isCatalog = diff.strategy === 'CATALOG'
  const comparisonColumns = [
    'Record',
    ...(isCatalog ? ['Record Alignment'] : []),
    'Field',
    'Status',
    'Cause',
    'Earlier Value',
    'Later Value',
    'Earlier Review',
    'Later Review',
    'Same Source Passage',
    'Template Change',
  ]
  const comparisonRows: Array<Record<string, CellValue>> = []
  const compositeRows: Array<Record<string, CellValue>> = []
  const disagreementRows: Array<Record<string, CellValue>> = []

  for (const entry of rows) {
    for (const row of entry.rows) {
      comparisonRows.push({
        Record: entry.group.label,
        ...(isCatalog ? { 'Record Alignment': formatRecordAlignment(entry.group.alignment) } : {}),
        Field: row.fieldName,
        Status: formatStatus(row.status),
        Cause: formatCause(row.cause),
        'Earlier Value': exportSideText(row.baseline, diff.basis),
        'Later Value': exportSideText(row.target, diff.basis),
        'Earlier Review': row.baseline.decisionLabel,
        'Later Review': row.target.decisionLabel,
        'Same Source Passage':
          row.baseline.primaryLink && row.target.primaryLink
            ? row.sameEvidenceAnchor
              ? 'Yes'
              : 'No'
            : null,
        'Template Change': formatSchemaChange(row.schemaChange) || null,
      })

      for (const comp of row.compositeEntries ?? []) {
        compositeRows.push({
          Record: entry.group.label,
          Field: row.fieldName,
          Part: comp.label,
          Status: comp.status,
          'Earlier Value': comp.baselineText,
          'Later Value': comp.targetText,
        })
      }

      for (const [sideName, places] of [
        ['Earlier', row.baseline.disagreementPlaces],
        ['Later', row.target.disagreementPlaces],
      ] as const) {
        for (const place of places) {
          for (const alt of place.alternatives) {
            disagreementRows.push({
              Record: entry.group.label,
              Field: row.fieldName,
              Side: sideName,
              Part: place.part || 'Whole value',
              Alternative: alt.text,
              Pages: alt.pages,
            })
          }
        }
      }
    }
  }

  const summary = buildIdentityTable([
    ['Source Document', sourceDocumentName],
    ['Earlier Run', earlierLabel],
    ['Later Run', laterLabel],
    ['Comparison Basis', diff.basis === 'model' ? 'Extracted' : 'With your edits'],
    ['Scope', scopeLabel],
    ['Strategy', diff.strategy],
    ['Total Fields Compared', diff.stats.total],
    ['Changed', diff.stats.changed],
    ['Found', diff.stats.newlyFound],
    ['Not Found', diff.stats.lost],
    ['Added in Template', diff.stats.added],
    ['Removed from Template', diff.stats.removed],
    ['Unchanged', diff.stats.unchanged],
    ['Records (Earlier)', diff.stats.recordsBaseline],
    ['Records (Later)', diff.stats.recordsTarget],
    ['Exported at', exportedAt],
  ])

  return {
    comparison: { columns: comparisonColumns, rows: comparisonRows },
    summary,
    templateChanges: buildTemplateChangesTable(diff.schemaDiff),
    compositeDetails: {
      columns: ['Record', 'Field', 'Part', 'Status', 'Earlier Value', 'Later Value'],
      rows: compositeRows,
    },
    disagreements: {
      columns: ['Record', 'Field', 'Side', 'Part', 'Alternative', 'Pages'],
      rows: disagreementRows,
    },
  }
}

export async function documentCompareExportBlob(options: {
  diff: ExtractionResultDiff
  rows: readonly DocumentCompareExportGroup[]
  sourceDocumentName: string
  earlierLabel: string
  laterLabel: string
  scopeLabel: string
  format: CompareExportFormat
  exportedAt?: string
}): Promise<Blob> {
  const tables = buildDocumentCompareTables(options)
  if (options.format === 'csv') return csvBlob(tables.comparison)
  const companions: CompanionSheet[] = [
    { sheet: 'Summary', table: fitTable(tables.summary) },
    { sheet: 'Template Changes', table: fitTable(tables.templateChanges) },
    { sheet: 'Composite Details', table: fitTable(tables.compositeDetails) },
    { sheet: 'Different Readings', table: fitTable(tables.disagreements) },
  ]
  return createXlsxBlob(fitTable(tables.comparison), companions, 'Comparison')
}

export async function downloadDocumentCompareExport(options: {
  diff: ExtractionResultDiff
  rows: readonly DocumentCompareExportGroup[]
  sourceDocumentName: string
  earlierLabel: string
  laterLabel: string
  scopeLabel: string
  format: CompareExportFormat
  download?: (blob: Blob, filename: string) => void | Promise<void>
}): Promise<void> {
  const blob = await documentCompareExportBlob(options)
  const filename = createExportFilename(options.sourceDocumentName, options.format, 'compare-runs')
  if (options.download) await options.download(blob, filename)
  else downloadBlob(blob, filename)
}

export function buildBatchCompareTables(options: {
  result: BatchComparisonResult
  rows: readonly BatchCompareRow[]
  baseline: BatchExtraction
  target: BatchExtraction
  basis: ComparisonBasis
  scopeLabel: string
  exportedAt?: string
}): {
  comparison: Table
  documents: Table
  summary: Table
  templateChanges: Table
} {
  const {
    result,
    rows,
    baseline,
    target,
    basis,
    scopeLabel,
    exportedAt = new Date().toISOString(),
  } = options
  const stats = summarizeBatchCompareRows(rows)
  const isCatalog = baseline.strategy === 'CATALOG' || target.strategy === 'CATALOG'

  const comparisonColumns = [
    'Source Document',
    'Source Document ID',
    'Alignment',
    'Field',
    'Status',
    'Earlier Value',
    'Later Value',
    'Changed Records',
    'Total Records',
    'Template Change',
  ]
  const comparisonRows: Array<Record<string, CellValue>> = []
  const documentRows: Array<Record<string, CellValue>> = []

  for (const row of rows) {
    const alignmentLabel = formatBatchAlignment(row.alignment)
    const status = batchCompareRowStatus(row)
    documentRows.push({
      'Source Document': row.name,
      'Source Document ID': row.sourceDocumentId,
      Alignment: alignmentLabel,
      Status: status,
      'Changed Fields': row.changedCount,
      'Missing (Earlier)': row.missingBaseline,
      'Missing (Later)': row.missingTarget,
      ...(isCatalog
        ? {
            'Records (Earlier)': row.recordsBaseline,
            'Records (Later)': row.recordsTarget,
          }
        : {}),
      'Earlier Extraction ID': row.baselineMember?.extractionId ?? null,
      'Later Extraction ID': row.targetMember?.extractionId ?? null,
    })

    if (row.alignment !== 'shared' || row.cells.size === 0) {
      comparisonRows.push({
        'Source Document': row.name,
        'Source Document ID': row.sourceDocumentId,
        Alignment: alignmentLabel,
        Field: null,
        Status: status,
        'Earlier Value': null,
        'Later Value': null,
        'Changed Records': null,
        'Total Records': null,
        'Template Change': null,
      })
      continue
    }

    for (const column of result.columns) {
      const cell = row.cells.get(column.fieldId)
      comparisonRows.push({
        'Source Document': row.name,
        'Source Document ID': row.sourceDocumentId,
        Alignment: alignmentLabel,
        Field: column.name,
        Status: cell ? formatStatus(cell.status) : null,
        'Earlier Value': cell?.baselineSummary ?? null,
        'Later Value': cell?.targetSummary ?? null,
        'Changed Records': cell?.changedRecords ?? null,
        'Total Records': cell?.totalRecords ?? null,
        'Template Change': formatSchemaChange(column.schemaChange) || null,
      })
    }
  }

  const documentColumns = [
    'Source Document',
    'Source Document ID',
    'Alignment',
    'Status',
    'Changed Fields',
    'Missing (Earlier)',
    'Missing (Later)',
    ...(isCatalog ? ['Records (Earlier)', 'Records (Later)'] : []),
    'Earlier Extraction ID',
    'Later Extraction ID',
  ]

  const summary = buildIdentityTable([
    ['Earlier Batch ID', baseline.batchExtractionId],
    ['Later Batch ID', target.batchExtractionId],
    ['Template', target.extractionSchemaName],
    ['Earlier Revision', baseline.schemaRevisionNumber],
    ['Later Revision', target.schemaRevisionNumber],
    ['Strategy', target.strategy],
    ['Comparison Basis', basis === 'model' ? 'Extracted' : 'With your edits'],
    ['Scope', scopeLabel],
    ['Shared Documents', stats.sharedDocs],
    ['Unavailable Documents', stats.unavailableDocs],
    ['Changed Documents', stats.changedDocs],
    ['Changed Cells', stats.changedValues],
    ['Earlier Only Documents', stats.onlyBaselineDocs],
    ['Later Only Documents', stats.onlyTargetDocs],
    ['Missing (Earlier)', stats.missingBaseline],
    ['Missing (Later)', stats.missingTarget],
    ['Records (Earlier)', stats.recordsBaseline],
    ['Records (Later)', stats.recordsTarget],
    ['Exported at', exportedAt],
  ])

  return {
    comparison: { columns: comparisonColumns, rows: comparisonRows },
    documents: { columns: documentColumns, rows: documentRows },
    summary,
    templateChanges: buildTemplateChangesTable(result.schemaDiff),
  }
}

export async function batchCompareExportBlob(options: {
  result: BatchComparisonResult
  rows: readonly BatchCompareRow[]
  baseline: BatchExtraction
  target: BatchExtraction
  basis: ComparisonBasis
  scopeLabel: string
  format: CompareExportFormat
  exportedAt?: string
}): Promise<Blob> {
  const tables = buildBatchCompareTables(options)
  if (options.format === 'csv') return csvBlob(tables.comparison)
  const companions: CompanionSheet[] = [
    { sheet: 'Documents', table: fitTable(tables.documents) },
    { sheet: 'Summary', table: fitTable(tables.summary) },
    { sheet: 'Template Changes', table: fitTable(tables.templateChanges) },
  ]
  return createXlsxBlob(fitTable(tables.comparison), companions, 'Comparison')
}

export async function downloadBatchCompareExport(options: {
  result: BatchComparisonResult
  rows: readonly BatchCompareRow[]
  baseline: BatchExtraction
  target: BatchExtraction
  basis: ComparisonBasis
  scopeLabel: string
  format: CompareExportFormat
  canDownload?: () => boolean
  download?: (blob: Blob, filename: string) => void | Promise<void>
}): Promise<void> {
  const blob = await batchCompareExportBlob(options)
  if (options.canDownload && !options.canDownload()) return
  const stem = `${options.target.extractionSchemaName}-rev${options.baseline.schemaRevisionNumber}-vs-rev${options.target.schemaRevisionNumber}`
  const filename = createExportFilename(stem, options.format, 'batch-compare')
  if (options.download) await options.download(blob, filename)
  else downloadBlob(blob, filename)
}
