import { useId, useMemo, useRef, useState } from 'react'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import { hasSemanticFieldChange } from '../../shared/schemaChanges'
import { batchColumnKey, resolveBatchColumnChangesForPair, type BatchCompareCell } from '../batchComparison'
import type { SavedReviewCut } from '../durableReviewLinks'
import type { ComparisonBasis } from '../extractionResultDiff'
import {
  DiffInsertedText,
  DiffRemovedText,
  EarlierLaterPicker,
  QuietAction,
  QuietChoice,
  QuietNote,
  SchemaRevisionDiffBody,
} from '../SchemaRevisionDiffView'
import { Button } from '../ui'
import { DownloadGlyph, MinusGlyph, PlusGlyph, SpinnerGlyph } from '../ui/icons'
import CompareExportDialog, { type CompareExportScope } from '../CompareExportDialog'
import type { CompareExportFormat } from '../compareExport'
import type { BatchComparison } from './BatchCompareCoordinator'
import { batchCompareRowStatus, type BatchCompareResult, type BatchCompareRow } from './batchCompareRows'

type DocFilter = 'changed' | 'shared' | 'all'

const ZOOM_MIN = 40
const ZOOM_MAX = 160
const ZOOM_STEP = 10

function stamp(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function batchLabel(batch: BatchExtraction): string {
  return `${stamp(batch.createdAt)} · rev ${batch.schemaRevisionNumber} · Batch Extraction${batch.trial ? ' (Trial round)' : ''} · ${batch.members.length} docs`
}

function isBatchRunning(batch: BatchExtraction | null): boolean {
  return batch?.executionStatus === 'QUEUED' || batch?.executionStatus === 'RUNNING'
}

function cellFieldNameNote(cell: BatchCompareCell, columnName?: string): string | null {
  const bNames = cell.baselineFieldNames ?? []
  const tNames = cell.targetFieldNames ?? []
  if (bNames.length === 0 && tNames.length === 0) return null
  const label =
    bNames.length > 0 && tNames.length > 0
      ? bNames.join(', ') === tNames.join(', ')
        ? tNames.join(', ')
        : `${bNames.join(', ')} → ${tNames.join(', ')}`
      : tNames.length > 0
        ? tNames.join(', ')
        : bNames.join(', ')
  if (!columnName || label === columnName) return null
  return label
}

/** One field of one document in both rounds: the earlier reading struck above the later one, and a word under it where
 *  the field came or went. No coloured edge: the weight, the strikethrough and the word say it. */
function CompareCellView({ cell, columnName }: { cell: BatchCompareCell | undefined; columnName?: string }) {
  if (!cell) {
    return <span className="text-ink-faint">—</span>
  }
  const fieldNameNote = cellFieldNameNote(cell, columnName)
  if (cell.status === 'unreadable') {
    const unreadCount = cell.unreadableRecords ?? cell.totalRecords
    const partialUnreadable = cell.totalRecords > 1 && unreadCount < cell.totalRecords
    return (
      <div className="min-w-0">
        <span className="line-clamp-2 text-ink-faint [overflow-wrap:anywhere]" title={cell.targetSummary}>
          {partialUnreadable ? `${unreadCount} of ${cell.totalRecords} records not read` : 'Not read'}
        </span>
        {fieldNameNote && (
          <span className="mt-0.5 block text-[11px] text-ink-faint">Field: {fieldNameNote}</span>
        )}
      </div>
    )
  }
  if (cell.status === 'unchanged') {
    const hasUnknown =
      Boolean(cell.hasUnknownRelation) ||
      cell.fieldRelation === 'unknown' ||
      cell.templateRelation === 'unknown'
    const mixedWithUnknown =
      hasUnknown && (cell.fieldRelation === 'mixed' || cell.templateRelation === 'mixed')
    const defDiffers =
      !mixedWithUnknown &&
      (cell.fieldRelation === 'different-definition' ||
        cell.templateRelation === 'different-definition' ||
        ((cell.fieldRelation === 'mixed' || cell.templateRelation === 'mixed') && !hasUnknown))
    // R26-7: Separate actual unknown template relations from unverified revision metadata (e.g.
    // locked immutable-revision same-definition fallback where `hasUnknownRelation === false` and
    // `unresolvedMetadata === true`) so known same-definition cells never say "relation unavailable".
    const metadataUnverifiedOnly = !hasUnknown && !defDiffers && !mixedWithUnknown && Boolean(cell.unresolvedMetadata)
    return (
      <div className="min-w-0">
        <span className="line-clamp-2 text-ink-muted [overflow-wrap:anywhere]" title={cell.targetSummary}>
          {cell.targetSummary}
        </span>
        {fieldNameNote && (
          <span className="mt-0.5 block text-[11px] text-ink-faint">Field: {fieldNameNote}</span>
        )}
        {defDiffers && (
          <span className="mt-0.5 block text-[11px] text-stale-ink">Definition differs</span>
        )}
        {mixedWithUnknown && (
          <span className="mt-0.5 block text-[11px] text-stale-ink">Definition differs · relation unavailable</span>
        )}
        {!defDiffers && !mixedWithUnknown && hasUnknown && (
          <span className="mt-0.5 block text-[11px] text-ink-faint">Template relation unavailable</span>
        )}
        {metadataUnverifiedOnly && (
          <span className="mt-0.5 block text-[11px] text-ink-faint">Metadata unverified</span>
        )}
      </div>
    )
  }
  const changedEntries = cell.compositeEntries?.filter((entry) => entry.status !== 'unchanged')
  if (cell.status === 'changed' && changedEntries?.length) {
    const unchanged = (cell.compositeEntries?.length ?? 0) - changedEntries.length
    const shown = changedEntries.slice(0, 3)
    return (
      <div className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
        {shown.map((entry) => (
          <div key={entry.key}>
            {entry.baselineText !== null && (
              <div className="line-clamp-1 rounded bg-danger-soft/30 px-1.5 text-danger" title={entry.baselineText}>
                <DiffRemovedText segments={entry.inlineSegments} fallback={entry.baselineText} strike />
              </div>
            )}
            {entry.targetText !== null && (
              <div className="line-clamp-2 rounded bg-green-soft/40 px-1.5 text-ink" title={entry.targetText}>
                <DiffInsertedText segments={entry.inlineSegments} fallback={entry.targetText} />
              </div>
            )}
          </div>
        ))}
        {changedEntries.length > shown.length && <span className="block text-ink-faint">{changedEntries.length - shown.length} more changes</span>}
        {unchanged > 0 && <span className="block text-ink-faint">{unchanged} unchanged</span>}
        {cell.totalRecords > 1 && (
          <span className="block text-ink-faint">
            1 of {cell.totalRecords} records changed
            {(cell.unreadableRecords ?? 0) > 0 ? ` · ${cell.unreadableRecords} not read` : ''}
          </span>
        )}
        {fieldNameNote && (
          <span className="mt-0.5 block text-[11px] text-ink-faint">Field: {fieldNameNote}</span>
        )}
      </div>
    )
  }
  if (cell.status === 'added' || cell.status === 'newly-found') {
    return (
      <div className="min-w-0 rounded bg-green-soft/45 px-1.5 py-0.5">
        <span className="line-clamp-2 font-medium text-ink [overflow-wrap:anywhere]" title={cell.targetSummary}>
          {cell.targetSummary}
        </span>
        {fieldNameNote && (
          <span className="mt-0.5 block text-[11px] text-ink-faint">Field: {fieldNameNote}</span>
        )}
        <span className="mt-0.5 block text-[11px] font-medium text-green">
          {cell.status === 'added' ? 'New field' : 'Found'}
        </span>
      </div>
    )
  }
  if (cell.status === 'removed' || cell.status === 'lost') {
    return (
      <div className="min-w-0 rounded bg-danger-soft/35 px-1.5 py-0.5">
        <del className="line-clamp-2 text-danger decoration-danger/60 [overflow-wrap:anywhere]" title={cell.baselineSummary}>
          {cell.baselineSummary}
        </del>
        {fieldNameNote && (
          <span className="mt-0.5 block text-[11px] text-ink-faint">Field: {fieldNameNote}</span>
        )}
        <span className="mt-0.5 block text-[11px] font-medium text-danger">
          {cell.status === 'removed' ? 'Removed' : 'Not found'}
        </span>
      </div>
    )
  }
  return (
    <div className="min-w-0 space-y-0.5">
      <del
        className="line-clamp-1 block rounded bg-danger-soft/30 px-1.5 py-0.5 text-danger decoration-danger/55 [overflow-wrap:anywhere]"
        title={cell.baselineSummary}
      >
        {cell.baselineSummary}
      </del>
      <span
        className="line-clamp-2 block rounded bg-green-soft/40 px-1.5 py-0.5 font-medium text-ink [overflow-wrap:anywhere]"
        title={cell.targetSummary}
      >
        {cell.targetSummary}
      </span>
      {cell.totalRecords > 1 && (
        <span className="block text-ink-faint">
          {cell.changedRecords} of {cell.totalRecords} records changed
          {(cell.unreadableRecords ?? 0) > 0 ? ` · ${cell.unreadableRecords} not read` : ''}
        </span>
      )}
      {fieldNameNote && (
        <span className="mt-0.5 block text-[11px] text-ink-faint">Field: {fieldNameNote}</span>
      )}
    </div>
  )
}

export type BatchCompareDocumentContext = {
  baselineCut?: SavedReviewCut
  targetCut?: SavedReviewCut
  basis?: ComparisonBasis
}

type BatchCompareViewProps = {
  batches: readonly BatchExtraction[]
  linkedBatchIds?: readonly string[]
  baseline: BatchExtraction | null
  target: BatchExtraction | null
  capturedPair?: { baseline: BatchExtraction; target: BatchExtraction }
  comparison: BatchComparison | null
  loading: boolean
  error: string | null
  onPairChange: (earlier: string, later: string) => void
  onReload: () => void
  onBack: () => void
  onCompareDocument: (
    sourceDocumentId: string,
    baselineExtractionId: string,
    targetExtractionId: string,
    context?: BatchCompareDocumentContext,
  ) => void
  onExport: (selection: {
    result: BatchCompareResult
    rows: readonly BatchCompareRow[]
    basis: ComparisonBasis
    scopeLabel: string
    format: CompareExportFormat
  }) => Promise<void>
}

export default function BatchCompareView({
  batches, linkedBatchIds, baseline, target, capturedPair, comparison, loading, error,
  onPairChange, onReload, onBack, onCompareDocument, onExport,
}: BatchCompareViewProps) {
  const tableCaptionId = useId()
  const exportTriggerRef = useRef<HTMLButtonElement>(null)
  const [exportResult, setExportResult] = useState<BatchCompareResult | null>(null)
  const [basis, setBasis] = useState<ComparisonBasis>('model')
  const [filter, setFilter] = useState<DocFilter>('changed')
  const [templateExpanded, setTemplateExpanded] = useState(false)
  const [zoomPercent, setZoomPercent] = useState(100)
  const result = comparison?.[basis] ?? null
  if (exportResult && exportResult !== result) setExportResult(null)
  const filteredRows = useMemo(() => {
    const rows = result?.rows ?? []
    return {
      changed: rows.filter((row) => row.alignment === 'unavailable' || row.changedCount > 0),
      shared: rows.filter((row) => row.alignment === 'shared' || row.alignment === 'unavailable'),
      all: rows,
    } satisfies Record<DocFilter, readonly BatchCompareRow[]>
  }, [result])
  const visibleRows = filteredRows[filter]

  const comparedDocs = result?.stats.sharedDocs ?? 0
  const unreadableSummary = useMemo(() => {
    let cells = 0
    let docs = 0
    for (const row of result?.rows ?? []) {
      if (row.alignment !== 'shared') continue
      let rowUnreadable = 0
      for (const cell of row.cells.values()) {
        if (cell.status === 'unreadable' || (cell.unreadableRecords ?? 0) > 0) rowUnreadable += 1
      }
      if (rowUnreadable > 0) {
        cells += rowUnreadable
        docs += 1
      }
    }
    return { cells, docs }
  }, [result])
  const proseSummary = useMemo(() => {
    if (!result) return ''
    const parts: string[] = []
    const { stats } = result
    if (stats.sharedDocs > 0) {
      parts.push(
        `${stats.sharedDocs} shared document${stats.sharedDocs === 1 ? '' : 's'} compared`,
        `${stats.changedDocs} changed (${stats.changedValues} cells)`,
        `missing values ${stats.missingBaseline} → ${stats.missingTarget}`,
      )
    } else {
      parts.push('No documents could be compared')
    }
    if (stats.unavailableDocs > 0) parts.push(`${stats.unavailableDocs} unavailable`)
    if (unreadableSummary.cells > 0) {
      parts.push(
        `${unreadableSummary.cells} unreadable cell${unreadableSummary.cells === 1 ? '' : 's'} (${unreadableSummary.docs} doc${unreadableSummary.docs === 1 ? '' : 's'})`,
      )
    }
    if (stats.sharedDocs > 0 && (baseline?.strategy === 'CATALOG' || target?.strategy === 'CATALOG')) {
      parts.push(`records ${stats.recordsBaseline} → ${stats.recordsTarget}`)
    }
    if (stats.onlyBaselineDocs > 0) parts.push(`${stats.onlyBaselineDocs} earlier only`)
    if (stats.onlyTargetDocs > 0) parts.push(`${stats.onlyTargetDocs} later only`)
    if (stats.sharedDocs > 0 && stats.changedValues === 0 && (stats.definitionOnlyDocs ?? 0) > 0) {
      parts.push(
        unreadableSummary.cells > 0
          ? 'No confirmed value differences (comparison incomplete). Producing template definitions differ.'
          : 'No value differences. Producing template definitions differ.',
      )
    }
    return parts.join(' · ')
  }, [result, baseline?.strategy, target?.strategy, unreadableSummary])

  // R24-8 + R25-7: Build ONE shared revision-label context across all producing, admission,
  // unresolved, and compared pair revisions so banners and template-change headings always
  // disambiguate colliding revision numbers identically (even when a colliding revision only
  // appears in an unchanged pair).
  const formatBatchRevision = useMemo(() => {
    const allContextIds = [
      ...new Set(
        [
          baseline?.schemaRevisionId ?? '',
          target?.schemaRevisionId ?? '',
          ...(result?.producingRevisions?.baseline ?? []),
          ...(result?.producingRevisions?.target ?? []),
          ...(result?.unresolvedRevisionIds ?? []),
          ...(result?.revisionPairDiffs ?? []).flatMap((entry) => [entry.baselineRevisionId, entry.targetRevisionId]),
        ].filter(Boolean),
      ),
    ]
    const families = new Set<string>()
    const revNumCounts = new Map<number, number>()
    for (const id of allContextIds) {
      const rev = result?.revisionsById?.get(id)
      const schemaId =
        rev?.extractionSchemaId ??
        (id === baseline?.schemaRevisionId
          ? baseline.extractionSchemaId
          : id === target?.schemaRevisionId
            ? target.extractionSchemaId
            : undefined)
      const revNum =
        rev?.revisionNumber ??
        (id === baseline?.schemaRevisionId
          ? baseline.schemaRevisionNumber
          : id === target?.schemaRevisionId
            ? target.schemaRevisionNumber
            : undefined)
      if (schemaId) families.add(schemaId)
      if (revNum !== undefined) revNumCounts.set(revNum, (revNumCounts.get(revNum) ?? 0) + 1)
    }
    const needsDisambiguation =
      families.size > 1 || [...revNumCounts.values()].some((count) => count > 1)
    const shortIds = new Map<string, string>()
    if (needsDisambiguation) {
      const prefixCounts = new Map<string, number>()
      for (const id of allContextIds) {
        const p = id.slice(0, 8)
        prefixCounts.set(p, (prefixCounts.get(p) ?? 0) + 1)
      }
      for (const id of allContextIds) {
        const p = id.slice(0, 8)
        shortIds.set(
          id,
          (prefixCounts.get(p) ?? 0) <= 1 ? p : id.length <= 24 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`,
        )
      }
    }
    return (id: string, fallbackRevNum?: number) => {
      const rev = result?.revisionsById?.get(id)
      const num = rev?.revisionNumber ?? fallbackRevNum
      if (num === undefined) return shortIds.get(id) ?? id.slice(0, 8)
      return needsDisambiguation ? `rev ${num} (${shortIds.get(id) ?? id.slice(0, 8)})` : `rev ${num}`
    }
  }, [result, baseline, target])

  const provenanceNotice = useMemo(() => {
    if (!result || !baseline || !target) return null
    // R20-6: Legacy pre-PR2 projections omit `producingRevisions`; disclose unavailable provenance explicitly
    // instead of suppressing the persistent metadata notice.
    if (result.producingRevisions === undefined) {
      return result.stats.sharedDocs > 0
        ? 'Producing template revision metadata is unavailable for this comparison; template relations could not be verified.'
        : null
    }
    const baseProd = result.producingRevisions.baseline
    const targetProd = result.producingRevisions.target
    const unresolved = result.unresolvedRevisionIds ?? []
    const formatRevList = (ids: readonly string[]) =>
      ids.map((id) => formatBatchRevision(id)).join(', ')
    const baseDiffers =
      baseProd.length > 1 || (baseProd.length === 1 && baseProd[0] !== baseline.schemaRevisionId)
    const targetDiffers =
      targetProd.length > 1 || (targetProd.length === 1 && targetProd[0] !== target.schemaRevisionId)
    if (!baseDiffers && !targetDiffers && unresolved.length === 0) return null
    const parts: string[] = []
    if (baseDiffers) {
      parts.push(
        `Earlier batch admitted at ${formatBatchRevision(baseline.schemaRevisionId, baseline.schemaRevisionNumber)}; results produced by ${formatRevList(baseProd)}.`,
      )
    }
    if (targetDiffers) {
      parts.push(
        `Later batch admitted at ${formatBatchRevision(target.schemaRevisionId, target.schemaRevisionNumber)}; results produced by ${formatRevList(targetProd)}.`,
      )
    }
    if (unresolved.length > 0) {
      // R27-8: Only call unresolved revisions "producing" when every unresolved ID actually produced
      // values; empty-cut context revisions use neutral "template revision(s)" wording.
      const producingSet = new Set([...baseProd, ...targetProd])
      const allUnresolvedAreProducing = unresolved.every((id) => producingSet.has(id))
      const revNoun = allUnresolvedAreProducing ? 'producing template revision' : 'template revision'
      parts.push(
        `${unresolved.length} ${revNoun}${unresolved.length === 1 ? '' : 's'} could not be verified.`,
      )
    }
    return parts.join(' ')
  }, [result, baseline, target, formatBatchRevision])

  const filterOptions = [
    { value: 'changed' as const, label: 'Changed', count: filteredRows.changed.length },
    { value: 'shared' as const, label: 'Shared', count: filteredRows.shared.length },
    { value: 'all' as const, label: 'All', count: filteredRows.all.length },
  ]
  // R6-7: Derive template changes and column change badges from authoritative producing revision pairs when available;
  // reserve admission schemaDiff strictly for legacy projections lacking pair provenance.
  const hasAuthoritativePairs = result?.revisionPairDiffs !== undefined
  const templateChangeEntries = useMemo(() => {
    if (!result) return [] as Array<{ key: string; label: string | null; diff: NonNullable<BatchCompareResult['schemaDiff']> }>
    if (result.revisionPairDiffs !== undefined) {
      const changedPairs = result.revisionPairDiffs.filter((entry) => !entry.diff.sameDefinition)
      return changedPairs.map((entry) => ({
        key: `${entry.baselineRevisionId}::${entry.targetRevisionId}`,
        label: `${formatBatchRevision(entry.baselineRevisionId)} → ${formatBatchRevision(entry.targetRevisionId)}`,
        diff: entry.diff,
      }))
    }
    return result.schemaDiff && !result.schemaDiff.sameDefinition
      ? [{ key: 'admission', label: null, diff: result.schemaDiff }]
      : []
  }, [result, formatBatchRevision])
  const hasTemplateChanges = templateChangeEntries.length > 0
  // R7-4: Pure sibling reorders are structural only; qualify the empty Changed state as "Producing template definitions
  // differ" strictly when semantic definitions differ (while keeping structural diffs expandable).
  const hasSemanticTemplateChanges = templateChangeEntries.some((entry) => !entry.diff.sameSemanticDefinition)

  // R7-3: Derive each column's badge strictly from its own cells' actual `revisionPairs` (including child-only
  // subtree modifications) so unrelated fields' producing pairs never leak onto unchanged columns.
  const pairDiffByKey = useMemo(() => {
    const map = new Map<string, NonNullable<BatchCompareResult['schemaDiff']>>()
    for (const pair of result?.revisionPairDiffs ?? []) {
      map.set(`${pair.baselineRevisionId}::${pair.targetRevisionId}`, pair.diff)
    }
    return map
  }, [result])
  const columnBadgeKindFor = (column: BatchCompareResult['columns'][number]): 'added' | 'removed' | 'modified' | null => {
    if (!result) return null
    if (!hasAuthoritativePairs) return column.schemaChange?.kind ?? null
    const colKey = batchColumnKey(column)
    const kinds = new Set<'added' | 'removed' | 'modified'>()
    const seenPairs = new Set<string>()
    for (const row of result.rows) {
      const cell = row.cells.get(colKey)
      if (!cell?.revisionPairs?.length) continue
      for (const pairRef of cell.revisionPairs) {
        // R26-5: Skip transitively surviving bridged pairs before deduplication so a bridged pair on
        // one document never suppresses a genuine template addition/removal on another document.
        if (pairRef.bridgedMissingValue) continue
        const bId = pairRef.baselineRevisionId
        const tId = pairRef.targetRevisionId
        if (!bId || !tId || bId === tId) continue
        const pairKey = `${bId}::${tId}`
        const pairBaseIds = (pairRef.baselineFieldIds ?? cell.baselineFieldIds ?? []).join(',')
        const pairTargetIds = (pairRef.targetFieldIds ?? cell.targetFieldIds ?? []).join(',')
        const hasB = pairRef.hasBaselineProducer ?? (cell.baselineRevisionIds?.length ? true : false)
        const hasT = pairRef.hasTargetProducer ?? (cell.targetRevisionIds?.length ? true : false)
        const seenKey = `${pairKey}::${cell.status}::${hasB ? 1 : 0}::${hasT ? 1 : 0}::${pairBaseIds}::${pairTargetIds}`
        if (seenPairs.has(seenKey)) continue
        seenPairs.add(seenKey)
        const pairDiff = pairDiffByKey.get(pairKey)
        if (!pairDiff) continue
        const isCatalogComparison = baseline?.strategy === 'CATALOG' || target?.strategy === 'CATALOG'
        const { directChange, subtreeChanges } = resolveBatchColumnChangesForPair(
          column,
          cell,
          pairDiff,
          pairRef,
          { checkScope: isCatalogComparison },
        )
        if (directChange && hasSemanticFieldChange(directChange)) {
          kinds.add(directChange.kind)
        } else if (subtreeChanges.some(hasSemanticFieldChange)) {
          kinds.add('modified')
        }
      }
    }
    if (kinds.size === 0) return null
    if (kinds.size === 1) return [...kinds][0]!
    return 'modified'
  }
  const earlierRunning = isBatchRunning(baseline)
  const laterRunning = isBatchRunning(target)
  const strategiesIncompatible = Boolean(baseline && target && baseline.strategy !== target.strategy)
  const hasRunningSnapshot = Boolean(capturedPair &&
    (isBatchRunning(capturedPair.baseline) || isBatchRunning(capturedPair.target)))
  const runningMessage = earlierRunning && laterRunning
    ? 'Both rounds are still running.'
    : earlierRunning
      ? 'Earlier round is still running.'
      : laterRunning
        ? 'Later round is still running.'
        : 'A round finished after this comparison was captured.'

  return (
    <div className="flex flex-col gap-5">
      <div className="space-y-4 rounded-card border border-line bg-surface px-5 py-4">
        <div>
          <button
            type="button"
            className="cursor-pointer rounded-control text-compact font-semibold text-ink-muted outline-none transition-colors hover:text-ink"
            onClick={onBack}
          >
            <span aria-hidden="true">← </span>Back to Extractions
          </button>
          <h2 className="mt-1.5 mb-0 text-content font-semibold text-ink">Compare batch rounds</h2>
        </div>

        <EarlierLaterPicker
          earlierLabel="Earlier round"
          laterLabel="Later round"
          earlier={baseline?.batchExtractionId ?? ''}
          later={target?.batchExtractionId ?? ''}
          options={batches.map((batch) => ({
            value: batch.batchExtractionId,
            label: linkedBatchIds?.includes(batch.batchExtractionId)
              ? `Linked round · ${batch.extractionSchemaName} · ${batchLabel(batch)}` : batchLabel(batch),
          }))}
          onEarlier={(id) => target && onPairChange(id, target.batchExtractionId)}
          onLater={(id) => baseline && onPairChange(baseline.batchExtractionId, id)}
          onSwap={() => baseline && target && onPairChange(target.batchExtractionId, baseline.batchExtractionId)}
          swapLabel="Swap earlier and later batches"
        />

        {(earlierRunning || laterRunning || hasRunningSnapshot) && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-surface-muted px-3 py-2 text-compact text-ink-muted"
          >
            <span className="[overflow-wrap:anywhere]">{runningMessage}{result && ' Showing a captured snapshot.'}</span>
            <Button size="sm" variant="secondary" onClick={onReload}>
              Refresh
            </Button>
          </div>
        )}

        {result && (
          <p className="m-0 text-secondary leading-relaxed text-ink-muted [overflow-wrap:anywhere]">
            {proseSummary}
            {hasTemplateChanges && (
              <>
                {' · '}
                <QuietAction aria-expanded={templateExpanded} onClick={() => setTemplateExpanded((open) => !open)}>
                  {templateExpanded ? 'Hide template changes' : 'See template changes'}
                </QuietAction>
              </>
            )}
          </p>
        )}

        {provenanceNotice && (
          <div
            role="status"
            aria-label="Batch producing revisions"
            className="rounded-control border border-stale/40 bg-stale-soft/35 px-3 py-2 text-compact text-stale-ink [overflow-wrap:anywhere]"
          >
            {provenanceNotice}
          </div>
        )}

        {templateExpanded && hasTemplateChanges && (
          <div className="space-y-3 border-l-2 border-line pl-4">
            {templateChangeEntries.map((entry) => (
              <div key={entry.key}>
                {/* R20-7: Always render authoritative revision-pair labels, including singleton entries. */}
                {entry.label && (
                  <p className="mb-1 text-overline font-semibold text-ink-faint">{entry.label}</p>
                )}
                <SchemaRevisionDiffBody diff={entry.diff} filter="changed" compact />
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line/60 pt-3">
          <QuietChoice
            label="Batch comparison basis"
            value={basis}
            onChange={setBasis}
            options={[
              { value: 'model', label: 'Extracted' },
              { value: 'reviewed', label: 'With your edits' },
            ]}
          />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {result && (
              <QuietChoice
                label="Filter compared documents"
                value={filter}
                onChange={setFilter}
                options={filterOptions}
              />
            )}
            <div role="group" aria-label="Grid zoom" className="flex shrink-0 items-center rounded-full border border-line bg-surface-muted p-0.5 text-compact">
              <button
                type="button"
                aria-label="Zoom out"
                disabled={zoomPercent <= ZOOM_MIN}
                onClick={() => setZoomPercent((z) => Math.max(ZOOM_MIN, z - ZOOM_STEP))}
                className="flex size-6 cursor-pointer items-center justify-center rounded-full text-ink-muted outline-none transition-colors hover:bg-surface hover:text-ink disabled:opacity-40"
              >
                <MinusGlyph />
              </button>
              <span className="min-w-10 text-center text-ink-muted tabular-nums">{zoomPercent}%</span>
              <button
                type="button"
                aria-label="Zoom in"
                disabled={zoomPercent >= ZOOM_MAX}
                onClick={() => setZoomPercent((z) => Math.min(ZOOM_MAX, z + ZOOM_STEP))}
                className="flex size-6 cursor-pointer items-center justify-center rounded-full text-ink-muted outline-none transition-colors hover:bg-surface hover:text-ink disabled:opacity-40"
              >
                <PlusGlyph />
              </button>
            </div>
            <Button
              ref={exportTriggerRef}
              size="sm"
              variant="secondary"
              aria-label="Export comparison"
              disabled={!result || strategiesIncompatible}
              title={
                strategiesIncompatible
                  ? 'Values cannot be exported when comparing incompatible strategies (Article vs Catalog).'
                  : !result
                    ? 'Wait for the comparison to finish loading before exporting.'
                    : 'Export comparison as Excel or CSV'
              }
              onClick={() => setExportResult(result)}
            >
              <DownloadGlyph />
              Export
            </Button>
          </div>
        </div>
      </div>

      {loading && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 text-compact text-ink-muted">
          <SpinnerGlyph className="size-3.5 text-ink-muted" />
          <span>Loading batch comparison…</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-danger/35 bg-danger-soft/25 px-4 py-3 text-compact text-danger"
        >
          <span className="[overflow-wrap:anywhere]">{error}</span>
          <Button size="sm" variant="secondary" onClick={onReload}>
            Retry
          </Button>
        </div>
      )}

      {result && visibleRows.length === 0 && (
        <QuietNote
          title={
            comparedDocs > 0
              ? unreadableSummary.cells > 0
                ? 'No confirmed value differences (comparison incomplete)'
                : 'No value differences in compared documents'
              : 'No results to compare'
          }
        >
          {comparedDocs > 0
            ? unreadableSummary.cells > 0
              ? `${unreadableSummary.cells} unreadable cell${unreadableSummary.cells === 1 ? '' : 's'} across ${unreadableSummary.docs} document${unreadableSummary.docs === 1 ? '' : 's'}. Switch to Shared or All to inspect incomplete rows.${
                  (result.stats.definitionOnlyDocs ?? 0) > 0 || hasSemanticTemplateChanges
                    ? ' Producing template definitions also differ.'
                    : ''
                }`
              : (result.stats.definitionOnlyDocs ?? 0) > 0 || hasSemanticTemplateChanges
                ? 'Producing template definitions differ; switch to Shared or All to inspect all documents.'
                : 'Switch to Shared or All to see the other documents.'
            : 'Choose batches with saved results for the same documents.'}
        </QuietNote>
      )}

      {result && visibleRows.length > 0 && (
        <div
          tabIndex={0}
          role="region"
          aria-labelledby={tableCaptionId}
          className="max-h-[75vh] overflow-auto overscroll-contain rounded-card border border-line bg-surface"
        >
          <table
            className="w-full border-separate border-spacing-0 text-overline leading-normal"
            style={{ zoom: (zoomPercent / 100) * 1.1 }}
          >
            <caption id={tableCaptionId} className="sr-only">
              Batch comparison between {baseline ? batchLabel(baseline) : 'Earlier'} and {target ? batchLabel(target) : 'Later'}
            </caption>
            <thead>
              <tr>
                <th
                  scope="col"
                  className="sticky left-0 top-0 z-20 min-w-[15rem] border-b border-r border-line bg-surface px-4 py-2.5 text-left font-semibold text-ink-muted"
                >
                  Source Documents
                </th>
                {result.columns.map((column) => {
                  const badgeKind = columnBadgeKindFor(column)
                  return (
                    <th
                      key={batchColumnKey(column)}
                      scope="col"
                      className="sticky top-0 z-10 min-w-[11rem] border-b border-line bg-surface px-4 py-2.5 text-left font-semibold text-ink-muted"
                    >
                      <div className="flex items-baseline gap-1.5">
                        <span
                          className="min-w-0 truncate first-letter:uppercase"
                          title={column.document ? `${column.displayName} (one per document)` : column.displayName}
                        >
                          {column.displayName}
                        </span>
                        {badgeKind && (
                          <span className="shrink-0 font-normal text-ink-faint">
                            · {badgeKind === 'added' ? 'new' : badgeKind === 'removed' ? 'removed' : 'edited'}
                          </span>
                        )}
                      </div>
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => {
                const status = batchCompareRowStatus(row, {
                  baseline: baseline?.strategy,
                  target: target?.strategy,
                })
                const colSpan = Math.max(result.columns.length, 1)
                return (
                  <tr key={row.sourceDocumentId}>
                    <th
                      scope="row"
                      className="sticky left-0 z-10 min-w-[15rem] border-b border-r border-line bg-surface px-4 py-3.5 text-left align-top font-normal"
                    >
                      <span className="block max-w-[16rem] truncate text-compact font-semibold text-ink" title={row.name}>
                        {row.name}
                      </span>
                      {row.alignment === 'shared' && row.baselineMember && row.targetMember && (
                        <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 text-ink-faint">
                          <span>
                            {row.changedCount} {row.changedCount === 1 ? 'change' : 'changes'}
                          </span>
                          <QuietAction
                            tone="accent"
                            onClick={() => {
                              const baselineCut =
                                row.baselineSnapshotVersion != null &&
                                row.baselineSnapshotVersion > 0 &&
                                row.baselineFeedbackVersion != null
                                  ? {
                                      snapshotVersion: row.baselineSnapshotVersion,
                                      feedbackVersion: row.baselineFeedbackVersion,
                                    }
                                  : undefined
                              const targetCut =
                                row.targetSnapshotVersion != null &&
                                row.targetSnapshotVersion > 0 &&
                                row.targetFeedbackVersion != null
                                  ? {
                                      snapshotVersion: row.targetSnapshotVersion,
                                      feedbackVersion: row.targetFeedbackVersion,
                                    }
                                  : undefined
                              onCompareDocument(
                                row.sourceDocumentId,
                                row.baselineMember!.extractionId,
                                row.targetMember!.extractionId,
                                baselineCut || targetCut || basis !== 'model'
                                  ? {
                                      ...(baselineCut ? { baselineCut } : {}),
                                      ...(targetCut ? { targetCut } : {}),
                                      basis,
                                    }
                                  : undefined,
                              )
                            }}
                          >
                            Compare ↗
                          </QuietAction>
                        </div>
                      )}
                    </th>
                    {status !== null ? (
                      <td colSpan={colSpan} className="border-b border-line px-4 py-3.5 align-top text-compact text-ink-muted">
                        {row.loadError ? (
                          <div className="flex flex-wrap items-center gap-2 text-danger">
                            <span className="[overflow-wrap:anywhere]" role="alert">{status}</span>
                            <QuietAction onClick={onReload}>Retry</QuietAction>
                          </div>
                        ) : status}
                      </td>
                    ) : (
                      result.columns.map((column) => {
                        const colKey = batchColumnKey(column)
                        return (
                          <td key={colKey} className="max-w-[16rem] border-b border-line px-4 py-3.5 align-top">
                            <CompareCellView cell={row.cells.get(colKey)} columnName={column.name} />
                          </td>
                        )
                      })
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {result && exportResult === result && (
        <CompareExportDialog
          open
          title="Export batch comparison"
          basis={basis}
          filteredLabel={
            filter === 'changed'
              ? `Changed & unavailable documents (${visibleRows.length})`
              : filter === 'shared'
                ? `Shared & unavailable documents (${visibleRows.length})`
                : `All documents (${result.rows.length})`
          }
          allLabel={`All documents (${result.rows.length})`}
          returnFocusRef={exportTriggerRef}
          onDismiss={() => setExportResult((current) => current === result ? null : current)}
          onExport={async (format: CompareExportFormat, scope: CompareExportScope) => {
            await onExport({
              result,
              rows: scope === 'filtered' ? visibleRows : result.rows,
              basis,
              scopeLabel: scope === 'filtered' ? `Filtered (${filter})` : 'All documents',
              format,
            })
          }}
        />
      )}
    </div>
  )
}
