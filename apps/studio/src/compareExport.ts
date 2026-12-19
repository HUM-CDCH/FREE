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
import { formatSchemaFieldPath, type SchemaRevisionDiff, type SchemaRevisionFieldChange } from '../shared/schemaChanges'
import type { SchemaRevision } from '../shared/schemaRevision.contract'
import {
  batchColumnKey,
  resolveBatchColumnChangesForPair,
  type BatchCompareCell,
  type BatchCompareDocumentRow,
  type BatchComparisonResult,
} from './batchComparison'
import { batchCompareRowStatus, type BatchCompareRow } from './projectContexts/batchCompareRows'
import {
  isProducingValue,
  isRowRelationUnavailable,
  type ComparedFieldRow,
  type ComparedRecordGroup,
  type ComparedSide,
  type ComparisonBasis,
  type ExtractionResultDiff,
  type RevisionPairDiff,
  type ValueDiffStatus,
} from './extractionResultDiff'

export type CompareExportFormat = 'csv' | 'xlsx'

export type CompareExportCut = {
  extractionId: string
  snapshotVersion: number
  feedbackVersion: number
}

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

function formatTemplateRelationForRow(row: ComparedFieldRow): string {
  const pc = row.producerComparison
  if (pc.kind === 'paired') {
    if (pc.templateRelation === 'same-definition') return 'Same definition'
    if (pc.templateRelation === 'different-definition') {
      return pc.fieldRelation === 'same-definition'
        ? 'Field unchanged; template changed'
        : 'Different definition'
    }
    return 'Unavailable'
  }
  if (pc.kind === 'unilateral') {
    if (pc.fieldSchemaStatus === 'added-in-template') return 'Added to template'
    if (pc.fieldSchemaStatus === 'removed-in-template') return 'Removed from template'
    if (pc.fieldSchemaStatus === 'unknown' || pc.templateRelation === 'unknown' || pc.unresolvedMetadata) {
      return 'Unavailable'
    }
    if (pc.templateRelation === 'different-definition') {
      return pc.fieldRelation === 'same-definition'
        ? 'Field unchanged; template changed'
        : 'Different definition'
    }
    return 'Same definition'
  }
  return 'Unavailable'
}

function formatMetadataVerified(verified: boolean | null): 'Yes' | 'No' | null {
  if (verified === null) return null
  return verified ? 'Yes' : 'No'
}

function isDocumentRowMetadataVerified(row: ComparedFieldRow): boolean {
  return !row.producerComparison.unresolvedMetadata && !isRowRelationUnavailable(row)
}

function isBatchCellMetadataVerified(cell: BatchCompareCell): boolean | null {
  if (
    cell.unresolvedMetadata === undefined &&
    cell.hasUnknownRelation === undefined &&
    cell.templateRelation === undefined &&
    cell.fieldRelation === undefined
  ) {
    return null
  }
  return (
    !cell.unresolvedMetadata &&
    !cell.hasUnknownRelation &&
    cell.templateRelation !== 'unknown' &&
    cell.fieldRelation !== 'unknown'
  )
}

function formatTemplateRelationForCell(cell: BatchCompareCell): string {
  // R23-2: Any unknown/unprocessed record inside an aggregated cell makes the cell's overall
  // relation unavailable (consistent with Documents/Summary unavailable-relation counts), while
  // verified differences remain visible in the Template Change column.
  if (cell.hasUnknownRelation || cell.templateRelation === 'unknown') return 'Unavailable'
  if (cell.templateRelation === 'same-definition') return 'Same definition'
  if (cell.templateRelation === 'different-definition') {
    return cell.fieldRelation === 'same-definition'
      ? 'Field unchanged; template changed'
      : 'Different definition'
  }
  if (cell.templateRelation === 'mixed') return 'Mixed definitions'
  if (cell.status === 'added') return 'Added to template'
  if (cell.status === 'removed') return 'Removed from template'
  return 'Unavailable'
}

function formatNodeType(node: { type: string; itemType?: string } | null | undefined): string | null {
  if (!node) return null
  return node.type === 'array' && node.itemType ? `array<${node.itemType}>` : node.type
}

function formatRevisionShort(
  revisionId: string | null | undefined,
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null,
): string | null {
  if (!revisionId) return null
  const rev = revisionsById?.get(revisionId)
  return rev ? `r${rev.revisionNumber} (${revisionId})` : revisionId
}

function formatRevisionList(
  ids: readonly string[] | undefined,
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null,
): string | null {
  if (!ids || ids.length === 0) return null
  return ids.map((id) => formatRevisionShort(id, revisionsById) ?? id).join(', ')
}

function formatCut(cut?: CompareExportCut | null): string | null {
  if (!cut) return null
  return `${cut.extractionId} (s${cut.snapshotVersion}/f${cut.feedbackVersion})`
}

function formatVersionPair(snapshotVersion?: number | null, feedbackVersion?: number | null): string | null {
  if (snapshotVersion == null || feedbackVersion == null) return null
  return `s${snapshotVersion}/f${feedbackVersion}`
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

function formatQualifiedSchemaChange(change: SchemaRevisionFieldChange): string {
  const beforePath = change.beforePath?.length
    ? formatSchemaFieldPath(change.beforePath)
    : (change.before?.name ?? '')
  const afterPath = change.afterPath?.length
    ? formatSchemaFieldPath(change.afterPath)
    : (change.after?.name ?? '')
  // R11-2: Qualify each side independently by its own path length so promoting a nested field to root
  // (`publication.year` -> `year`, where `parentId` is now `null`) still preserves both paths.
  const isNestedOrMoved =
    change.parentId !== null ||
    (change.beforePath?.length ?? 0) > 1 ||
    (change.afterPath?.length ?? 0) > 1
  if (!isNestedOrMoved) return formatSchemaChange(change)
  if (
    change.kind === 'modified' &&
    (change.details.includes('renamed') || change.details.includes('reparented')) &&
    beforePath &&
    afterPath
  ) {
    const details = change.details.length > 0 ? `: ${change.details.join(', ')}` : ''
    return `${change.kind}: ${beforePath} -> ${afterPath}${details}`
  }
  const path = afterPath || beforePath
  const base = formatSchemaChange(change)
  return path ? `${path} (${base})` : base
}

function exportSideText(side: ComparedSide, basis: ComparisonBasis): string | null {
  if (side.present) return side.activeText
  if (basis === 'reviewed' && side.decisionKind === 'rejected') return 'Rejected'
  return null
}

function buildTemplateChangesTable(
  schemaDiff: SchemaRevisionDiff | null,
  revisionPairDiffs?: readonly RevisionPairDiff[] | null,
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null,
): Table {
  // R4-6: Distinguish an explicitly provided empty verified pair list (`[]`) from legacy callers lacking provenance
  // (`undefined`/`null`) so admission-only schema diffs never leak into Template Changes when all values share a producer.
  const hasAuthoritativePairs = revisionPairDiffs !== undefined && revisionPairDiffs !== null
  const pairEntries = hasAuthoritativePairs
    ? revisionPairDiffs
        .filter((entry) => !entry.diff.sameDefinition)
        .map((entry) => ({
          pairLabel: `${formatRevisionShort(entry.baselineRevisionId, revisionsById) ?? entry.baselineRevisionId} -> ${formatRevisionShort(entry.targetRevisionId, revisionsById) ?? entry.targetRevisionId}`,
          diff: entry.diff,
        }))
    : schemaDiff && !schemaDiff.sameDefinition
      ? [{ pairLabel: null as string | null, diff: schemaDiff }]
      : []

  // R13-4: Include the resolved Revision Pair column whenever authoritative pair diffs exist so single-pair
  // unilateral context revisions (e.g. an empty Catalog that adopted R2) never disappear from Template Changes.
  const includePairColumn = hasAuthoritativePairs && pairEntries.length > 0
  const columns = [
    ...(includePairColumn ? ['Revision Pair'] : []),
    'Change',
    'Field',
    'Previous Name',
    'Previous Type',
    'Current Type',
    'Details',
    'Previous Description',
    'Current Description',
  ]
  if (pairEntries.length === 0) return { columns, rows: [] }

  const rows: Array<Record<string, CellValue>> = []
  for (const entry of pairEntries) {
    const pairCol: Record<string, CellValue> = includePairColumn
      ? { 'Revision Pair': entry.pairLabel }
      : {}
    if (entry.diff.recordDescriptionChange || entry.diff.scopeChange) {
      const recordDetails = [
        ...(entry.diff.recordDescriptionChange ? ['record description'] : []),
        ...(entry.diff.scopeChange ? ['record scope'] : []),
      ]
      rows.push({
        ...pairCol,
        Change: 'modified',
        Field: 'Record definition',
        'Previous Name': null,
        'Previous Type': entry.diff.scopeChange?.before ?? null,
        'Current Type': entry.diff.scopeChange?.after ?? null,
        Details: recordDetails.join(', '),
        'Previous Description': entry.diff.recordDescriptionChange?.before ?? null,
        'Current Description': entry.diff.recordDescriptionChange?.after ?? null,
      })
    }
    for (const change of entry.diff.changes) {
      // R10-7 + R11-2 + R34-4: Qualify each side with collision-safe path escaping so nested fields
      // (`publication.year` vs `printing.year`), promoted fields (`publication.year` -> `year`), and
      // literal-dot properties (`publication.original\.year` vs `publication.original.year`) all
      // retain unambiguous identities.
      const qualifiedAfter =
        change.afterPath && change.afterPath.length > 0
          ? formatSchemaFieldPath(change.afterPath)
          : (change.after?.name ?? null)
      const qualifiedBefore =
        change.beforePath && change.beforePath.length > 0
          ? formatSchemaFieldPath(change.beforePath)
          : (change.before?.name ?? null)
      rows.push({
        ...pairCol,
        Change: change.kind,
        Field: qualifiedAfter ?? qualifiedBefore ?? change.id,
        'Previous Name': qualifiedBefore,
        'Previous Type': formatNodeType(change.before),
        'Current Type': formatNodeType(change.after),
        Details: change.details.length > 0 ? change.details.join(', ') : null,
        'Previous Description': change.before?.description ?? null,
        'Current Description': change.after?.description ?? null,
      })
    }
  }
  return { columns, rows }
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
  baselineCut?: CompareExportCut | null
  targetCut?: CompareExportCut | null
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null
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
    baselineCut = null,
    targetCut = null,
    revisionsById = null,
  } = options
  const isCatalog = diff.strategy === 'CATALOG'
  const comparisonColumns = [
    'Record',
    ...(isCatalog ? ['Record Alignment'] : []),
    'Field',
    'Status',
    'Template Relation',
    'Earlier Revision',
    'Earlier Selection',
    'Later Revision',
    'Later Selection',
    'Metadata Verified',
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
      // R4-7: Gate exported revision and selection columns strictly on producing values so unprocessed/failed
      // placeholders never attribute non-producing revisions in Document Compare exports.
      const baseProducing = isProducingValue(row.baseline.value)
      const targetProducing = isProducingValue(row.target.value)
      comparisonRows.push({
        Record: entry.group.label,
        ...(isCatalog ? { 'Record Alignment': formatRecordAlignment(entry.group.alignment) } : {}),
        Field: row.fieldName,
        Status: formatStatus(row.status),
        'Template Relation': formatTemplateRelationForRow(row),
        'Earlier Revision': baseProducing ? formatRevisionShort(row.baseline.schemaRevisionId, revisionsById) : null,
        'Earlier Selection': baseProducing ? row.baseline.selectionId : null,
        'Later Revision': targetProducing ? formatRevisionShort(row.target.schemaRevisionId, revisionsById) : null,
        'Later Selection': targetProducing ? row.target.selectionId : null,
        'Metadata Verified': formatMetadataVerified(isDocumentRowMetadataVerified(row)),
        'Earlier Value': exportSideText(row.baseline, diff.basis),
        'Later Value': exportSideText(row.target, diff.basis),
        'Earlier Review': row.baseline.decisionLabel,
        'Later Review': row.target.decisionLabel,
        'Same Source Passage':
          row.baseline.primaryLink && row.target.primaryLink
            ? row.sameEvidenceAnchor === null
              ? 'Unknown'
              : row.sameEvidenceAnchor
                ? 'Yes'
                : 'No'
            : null,
        'Template Change': (() => {
          if (row.producerComparison.kind === 'no-producers') return null
          let rawChange =
            row.fieldChanges.length > 0
              ? row.fieldChanges.map((ch) => formatQualifiedSchemaChange(ch)).filter(Boolean).join('; ') || null
              : formatSchemaChange(row.schemaChange) || null
          // R13-4 + R14-5: When a unilateral row compares against a context revision that has no producing value
          // on the empty side, export the resolved context revision pair even when only record-level metadata
          // (or no field-level detail) changed so CSV/XLSX never lose the context revision.
          if (row.producerComparison.kind === 'unilateral' && row.producerComparison.comparedRevisionPair) {
            const { baselineRevisionId: bId, targetRevisionId: tId } = row.producerComparison.comparedRevisionPair
            if (bId && tId && bId !== tId) {
              if (!rawChange) {
                const pairEntry = diff.revisionPairDiffs.find(
                  (p) => p.baselineRevisionId === bId && p.targetRevisionId === tId,
                )
                const recordNotes = [
                  ...(pairEntry?.diff.recordDescriptionChange ? ['record description'] : []),
                  ...(pairEntry?.diff.scopeChange ? ['record scope'] : []),
                ]
                rawChange =
                  recordNotes.length > 0
                    ? `modified: ${recordNotes.join(', ')}`
                    : 'no field changes'
              }
              return `${formatRevisionShort(bId, revisionsById) ?? bId} -> ${formatRevisionShort(tId, revisionsById) ?? tId}: ${rawChange}`
            }
          }
          return rawChange
        })(),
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
    ...(baselineCut ? [['Earlier Cut', formatCut(baselineCut)] as [string, CellValue]] : []),
    ...(targetCut ? [['Later Cut', formatCut(targetCut)] as [string, CellValue]] : []),
    ['Earlier Producing Revisions', formatRevisionList(diff.producingRevisions.baseline, revisionsById) ?? 'None'],
    ['Later Producing Revisions', formatRevisionList(diff.producingRevisions.target, revisionsById) ?? 'None'],
    ['Unresolved Revisions', formatRevisionList(diff.unresolvedRevisionIds, revisionsById) ?? 'None'],
    ['Comparison Basis', diff.basis === 'model' ? 'Extracted' : 'With your edits'],
    ['Export Scope', scopeLabel],
    ['Exported Rows', comparisonRows.length],
    ...(diff.incompatibleStrategies
      ? [
          [
            'Comparison Status',
            `Incompatible strategies (${diff.incompatibleStrategies.baseline} vs ${diff.incompatibleStrategies.target})`,
          ] as [string, CellValue],
        ]
      : []),
    [
      'Strategy',
      diff.incompatibleStrategies
        ? `${diff.incompatibleStrategies.baseline} vs ${diff.incompatibleStrategies.target} (incompatible)`
        : diff.strategy,
    ],
    ['Total Fields Compared', diff.stats.total],
    ['Changed', diff.stats.changed],
    ['Found', diff.stats.newlyFound],
    ['Not Found', diff.stats.lost],
    ['Not Read', diff.stats.unreadable],
    ['Added in Template', diff.stats.added],
    ['Removed from Template', diff.stats.removed],
    ['Definition-only Differences', diff.stats.definitionOnlyDiff],
    ['Unavailable Template Relations', diff.stats.unknownRelation],
    ['Unchanged', diff.stats.unchanged],
    ['Records (Earlier)', diff.stats.recordsBaseline],
    ['Records (Later)', diff.stats.recordsTarget],
    ['Exported at', exportedAt],
  ])

  return {
    comparison: { columns: comparisonColumns, rows: comparisonRows },
    summary,
    templateChanges: buildTemplateChangesTable(diff.schemaDiff, diff.revisionPairDiffs, revisionsById),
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
  baselineCut?: CompareExportCut | null
  targetCut?: CompareExportCut | null
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null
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
  baselineCut?: CompareExportCut | null
  targetCut?: CompareExportCut | null
  revisionsById?: ReadonlyMap<string, SchemaRevision> | null
  download?: (blob: Blob, filename: string) => void | Promise<void>
}): Promise<void> {
  const blob = await documentCompareExportBlob(options)
  const filename = createExportFilename(options.sourceDocumentName, options.format, 'compare-runs')
  if (options.download) await options.download(blob, filename)
  else downloadBlob(blob, filename)
}

export function batchCompareExportStem(
  baseline: Pick<BatchExtraction, 'schemaRevisionId' | 'schemaRevisionNumber'>,
  target: Pick<BatchExtraction, 'extractionSchemaName' | 'schemaRevisionId' | 'schemaRevisionNumber'>,
  result?: Pick<BatchComparisonResult, 'producingRevisions' | 'unresolvedRevisionIds'> | null,
): string {
  const baseStem = `${target.extractionSchemaName}-rev${baseline.schemaRevisionNumber}-vs-rev${target.schemaRevisionNumber}`
  const baselineProd = result?.producingRevisions?.baseline ?? []
  const targetProd = result?.producingRevisions?.target ?? []
  const isMixed =
    baselineProd.length > 1 ||
    targetProd.length > 1 ||
    baselineProd.some((id) => id !== baseline.schemaRevisionId) ||
    targetProd.some((id) => id !== target.schemaRevisionId) ||
    (result?.unresolvedRevisionIds?.length ?? 0) > 0
  return isMixed ? `${baseStem}-mixed-revisions` : baseStem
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
  // Summary always reports global cut totals; Export Scope + Exported Documents record any active row filter.
  const stats = result.stats
  const revisionsById = result.revisionsById ?? null
  const isCatalog = baseline.strategy === 'CATALOG' || target.strategy === 'CATALOG'

  const comparisonColumns = [
    'Source Document',
    'Source Document ID',
    'Alignment',
    'Field',
    'Status',
    'Template Relation',
    'Earlier Revisions',
    'Later Revisions',
    'Metadata Verified',
    'Earlier Value',
    'Later Value',
    'Changed Records',
    'Unread Records',
    'Total Records',
    'Template Change',
  ]
  const comparisonRows: Array<Record<string, CellValue>> = []
  const documentRows: Array<Record<string, CellValue>> = []

  const pairDiffMap = new Map<string, SchemaRevisionDiff>()
  for (const entry of result.revisionPairDiffs ?? []) {
    pairDiffMap.set(`${entry.baselineRevisionId}::${entry.targetRevisionId}`, entry.diff)
  }

  const batchCellTemplateChange = (
    cell: BatchCompareCell | undefined,
    column: BatchComparisonResult['columns'][number],
  ): string | null => {
    if (!cell) return null
    const pairs = cell.revisionPairs
    // R4-6: Only fall back to admission column.schemaChange for legacy results lacking provenance (`undefined`);
    // an explicitly empty verified pair list (`[]`, e.g. unreadable placeholders) must never emit speculative changes.
    if (pairs === undefined) {
      return formatSchemaChange(column.schemaChange) || null
    }
    if (pairs.length === 0) return null
    const entries: string[] = []
    const seen = new Set<string>()
    for (const pair of pairs) {
      const bId = pair.baselineRevisionId
      const tId = pair.targetRevisionId
      if (bId && tId && bId === tId) continue
      if (bId && tId) {
        const pairDiff = pairDiffMap.get(`${bId}::${tId}`)
        if (!pairDiff) continue
        // R8-3 + R9-3 + R14-3 + R23-3: Resolve per-pair field changes with pair-specific provenance,
        // Catalog-only column scope matching, and side presence so mixed records never cross-contaminate
        // each other and Article document-source scalars retain their verified template changes.
        const { directChange, subtreeChanges } = resolveBatchColumnChangesForPair(
          column,
          cell,
          pairDiff,
          pair,
          { checkScope: isCatalog },
        )
        const changes = subtreeChanges.length > 0 ? subtreeChanges : directChange ? [directChange] : []
        const formattedParts = changes
          .map((ch) => formatQualifiedSchemaChange(ch))
          .filter(Boolean)
        let formatted = formattedParts.join('; ')
        // R13-4 + R14-5 + R15-4: Determine context-side presence from the pair's own producer flags first
        // (falling back to cell-wide revision lists only for legacy DTOs without per-pair producer flags)
        // so a unilateral context pair (e.g. r3 -> r2 with hasTargetProducer === false) inside a mixed
        // Catalog cell is never masked by another record that produced r2.
        const hasBaselineProducer = pair.hasBaselineProducer ?? (cell.baselineRevisionIds ?? []).includes(bId)
        const hasTargetProducer = pair.hasTargetProducer ?? (cell.targetRevisionIds ?? []).includes(tId)
        const hasContextSide = !hasBaselineProducer || !hasTargetProducer
        if (!formatted && hasContextSide && !pair.bridgedMissingValue) {
          const recordNotes = [
            ...(pairDiff.recordDescriptionChange ? ['record description'] : []),
            ...(pairDiff.scopeChange ? ['record scope'] : []),
          ]
          formatted =
            recordNotes.length > 0
              ? `modified: ${recordNotes.join(', ')}`
              : 'no field changes'
        }
        if (!formatted) continue
        const needsPairLabel = pairs.length > 1 || hasContextSide
        const label = needsPairLabel
          ? `${formatRevisionShort(bId, revisionsById) ?? bId} -> ${formatRevisionShort(tId, revisionsById) ?? tId}: ${formatted}`
          : formatted
        if (!seen.has(label)) {
          seen.add(label)
          entries.push(label)
        }
      }
    }
    return entries.length > 0 ? entries.join('; ') : null
  }

  const strategies = { baseline: baseline.strategy, target: target.strategy }
  // R21-3: Derive unavailable-relation counts from legacy cells when omitted by pre-PR2 projections
  // so Documents and Summary match the Comparison sheet's `'Unavailable'` labels.
  const rowUnknownRelationCount = (docRow: BatchCompareDocumentRow): number => {
    if (docRow.unknownRelationCount !== undefined) return docRow.unknownRelationCount
    if (docRow.alignment !== 'shared') return 0
    let count = 0
    for (const cell of docRow.cells.values()) {
      if (formatTemplateRelationForCell(cell) === 'Unavailable') count += 1
    }
    return count
  }

  for (const row of rows) {
    const alignmentLabel = formatBatchAlignment(row.alignment)
    const status = batchCompareRowStatus(row, strategies)
    documentRows.push({
      'Source Document': row.name,
      'Source Document ID': row.sourceDocumentId,
      Alignment: alignmentLabel,
      Status: status,
      'Changed Fields': row.changedCount,
      'Definition-only Differences':
        row.definitionOnlyDiffCount !== undefined
          ? row.definitionOnlyDiffCount
          : result.producingRevisions === undefined && row.alignment === 'shared'
            ? 'Unavailable'
            : 0,
      'Unavailable Relations': rowUnknownRelationCount(row),
      'Missing (Earlier)': row.missingBaseline,
      'Missing (Later)': row.missingTarget,
      ...(isCatalog
        ? {
            'Records (Earlier)': row.recordsBaseline,
            'Records (Later)': row.recordsTarget,
          }
        : {}),
      'Earlier Extraction ID': row.baselineMember?.extractionId ?? null,
      'Earlier Cut': formatVersionPair(row.baselineSnapshotVersion, row.baselineFeedbackVersion),
      'Earlier Producing Revisions': formatRevisionList(row.baselineProducingRevisionIds, revisionsById),
      'Later Extraction ID': row.targetMember?.extractionId ?? null,
      'Later Cut': formatVersionPair(row.targetSnapshotVersion, row.targetFeedbackVersion),
      'Later Producing Revisions': formatRevisionList(row.targetProducingRevisionIds, revisionsById),
    })

    if (row.alignment !== 'shared' || row.cells.size === 0) {
      comparisonRows.push({
        'Source Document': row.name,
        'Source Document ID': row.sourceDocumentId,
        Alignment: alignmentLabel,
        Field: null,
        Status: status,
        'Template Relation': null,
        'Earlier Revisions': formatRevisionList(row.baselineProducingRevisionIds, revisionsById),
        'Later Revisions': formatRevisionList(row.targetProducingRevisionIds, revisionsById),
        'Metadata Verified': null,
        'Earlier Value': null,
        'Later Value': null,
        'Changed Records': null,
        'Unread Records': null,
        'Total Records': null,
        'Template Change': null,
      })
      continue
    }

    for (const column of result.columns) {
      const cell = row.cells.get(batchColumnKey(column))
      // R6-4: Use each cell's actual producing field name(s) for exported Field labels so differing names under a
      // shared UUID (e.g. `title` in Doc 1 vs `author` in Doc 2) are never mislabeled by a single column heading.
      const bNames = cell?.baselineFieldNames ?? []
      const tNames = cell?.targetFieldNames ?? []
      const exportedFieldName =
        bNames.length > 0 && tNames.length > 0
          ? bNames.join(', ') === tNames.join(', ')
            ? tNames.join(', ')
            : `${bNames.join(', ')} -> ${tNames.join(', ')}`
          : tNames.length > 0
            ? tNames.join(', ')
            : bNames.length > 0
              ? bNames.join(', ')
              : column.name
      comparisonRows.push({
        'Source Document': row.name,
        'Source Document ID': row.sourceDocumentId,
        Alignment: alignmentLabel,
        Field: exportedFieldName,
        Status: cell ? formatStatus(cell.status) : null,
        'Template Relation': cell ? formatTemplateRelationForCell(cell) : null,
        'Earlier Revisions': formatRevisionList(cell?.baselineRevisionIds, revisionsById),
        'Later Revisions': formatRevisionList(cell?.targetRevisionIds, revisionsById),
        'Metadata Verified': cell ? formatMetadataVerified(isBatchCellMetadataVerified(cell)) : null,
        'Earlier Value': cell?.baselineSummary ?? null,
        'Later Value': cell?.targetSummary ?? null,
        'Changed Records': cell?.changedRecords ?? null,
        'Unread Records': cell
          ? (cell.unreadableRecords ?? (cell.status === 'unreadable' ? cell.totalRecords : 0))
          : null,
        'Total Records': cell?.totalRecords ?? null,
        'Template Change': batchCellTemplateChange(cell, column),
      })
    }
  }

  const documentColumns = [
    'Source Document',
    'Source Document ID',
    'Alignment',
    'Status',
    'Changed Fields',
    'Definition-only Differences',
    'Unavailable Relations',
    'Missing (Earlier)',
    'Missing (Later)',
    ...(isCatalog ? ['Records (Earlier)', 'Records (Later)'] : []),
    'Earlier Extraction ID',
    'Earlier Cut',
    'Earlier Producing Revisions',
    'Later Extraction ID',
    'Later Cut',
    'Later Producing Revisions',
  ]

  let cellsWithUnreadRecords = 0
  for (const globalRow of result.rows) {
    if (globalRow.alignment !== 'shared') continue
    for (const cell of globalRow.cells.values()) {
      if (cell.status === 'unreadable' || (cell.unreadableRecords ?? 0) > 0) {
        cellsWithUnreadRecords += 1
      }
    }
  }

  const summary = buildIdentityTable([
    ['Earlier Batch ID', baseline.batchExtractionId],
    ['Later Batch ID', target.batchExtractionId],
    ['Template', target.extractionSchemaName],
    ['Earlier Batch Admission Revision', baseline.schemaRevisionNumber],
    ['Later Batch Admission Revision', target.schemaRevisionNumber],
    // R20-6: Distinguish omitted provenance on legacy pre-PR2 projections ('Unavailable') from explicitly empty lists ('None').
    [
      'Earlier Producing Revisions',
      result.producingRevisions === undefined
        ? 'Unavailable'
        : (formatRevisionList(result.producingRevisions.baseline, revisionsById) ?? 'None'),
    ],
    [
      'Later Producing Revisions',
      result.producingRevisions === undefined
        ? 'Unavailable'
        : (formatRevisionList(result.producingRevisions.target, revisionsById) ?? 'None'),
    ],
    [
      'Unresolved Revisions',
      result.unresolvedRevisionIds === undefined && result.producingRevisions === undefined
        ? 'Unavailable'
        : (formatRevisionList(result.unresolvedRevisionIds, revisionsById) ?? 'None'),
    ],
    // R25-6: Explicitly record incompatible batch strategies (Article vs Catalog) in Summary,
    // matching Document Compare exports.
    ...(baseline.strategy !== target.strategy
      ? [
          [
            'Comparison Status',
            `Incompatible strategies (${baseline.strategy} vs ${target.strategy})`,
          ] as [string, CellValue],
        ]
      : []),
    [
      'Strategy',
      baseline.strategy !== target.strategy
        ? `${baseline.strategy} vs ${target.strategy} (incompatible)`
        : target.strategy,
    ],
    ['Comparison Basis', basis === 'model' ? 'Extracted' : 'With your edits'],
    ['Export Scope', scopeLabel],
    ['Exported Documents', rows.length],
    ['Shared Documents', stats.sharedDocs],
    ['Unavailable Documents', stats.unavailableDocs],
    ['Changed Documents', stats.changedDocs],
    ['Changed Cells', stats.changedValues],
    ['Cells with Unread Records', cellsWithUnreadRecords],
    [
      'Definition-only Documents',
      stats.definitionOnlyDocs !== undefined
        ? stats.definitionOnlyDocs
        : result.producingRevisions === undefined
          ? 'Unavailable'
          : 0,
    ],
    [
      'Unavailable Relation Cells',
      stats.unknownRelationCells !== undefined
        ? stats.unknownRelationCells
        : result.rows.reduce((sum, globalRow) => sum + rowUnknownRelationCount(globalRow), 0),
    ],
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
    templateChanges: buildTemplateChangesTable(result.schemaDiff, result.revisionPairDiffs, revisionsById),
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
  const stem = batchCompareExportStem(options.baseline, options.target, options.result)
  const filename = createExportFilename(stem, options.format, 'batch-compare')
  if (options.download) await options.download(blob, filename)
  else downloadBlob(blob, filename)
}
