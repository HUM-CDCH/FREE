import { useId, useMemo, useRef, useState } from 'react'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import type { BatchCompareCell } from '../batchComparison'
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

/** One field of one document in both rounds: the earlier reading struck above the later one, and a word under it where
 *  the field came or went. No coloured edge: the weight, the strikethrough and the word say it. */
function CompareCellView({ cell }: { cell: BatchCompareCell | undefined }) {
  if (!cell) {
    return <span className="text-ink-faint">—</span>
  }
  if (cell.status === 'unchanged') {
    return (
      <span className="line-clamp-2 text-ink-muted [overflow-wrap:anywhere]" title={cell.targetSummary}>
        {cell.targetSummary}
      </span>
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
        {cell.totalRecords > 1 && <span className="block text-ink-faint">1 of {cell.totalRecords} records changed</span>}
      </div>
    )
  }
  if (cell.status === 'added' || cell.status === 'newly-found') {
    return (
      <div className="min-w-0 rounded bg-green-soft/45 px-1.5 py-0.5">
        <span className="line-clamp-2 font-medium text-ink [overflow-wrap:anywhere]" title={cell.targetSummary}>
          {cell.targetSummary}
        </span>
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
        </span>
      )}
    </div>
  )
}

type BatchCompareViewProps = {
  batches: readonly BatchExtraction[]
  baseline: BatchExtraction | null
  target: BatchExtraction | null
  capturedPair?: { baseline: BatchExtraction; target: BatchExtraction }
  comparison: BatchComparison | null
  loading: boolean
  error: string | null
  onPairChange: (earlier: string, later: string) => void
  onReload: () => void
  onBack: () => void
  onCompareDocument: (sourceDocumentId: string, baselineExtractionId: string, targetExtractionId: string) => void
  onExport: (selection: {
    result: BatchCompareResult
    rows: readonly BatchCompareRow[]
    basis: ComparisonBasis
    scopeLabel: string
    format: CompareExportFormat
  }) => Promise<void>
}

export default function BatchCompareView({
  batches, baseline, target, capturedPair, comparison, loading, error,
  onPairChange, onReload, onBack, onCompareDocument, onExport,
}: BatchCompareViewProps) {
  const tableCaptionId = useId()
  const exportTriggerRef = useRef<HTMLButtonElement>(null)
  const [exportResult, setExportResult] = useState<BatchCompareResult | null>(null)
  const [basis, setBasis] = useState<ComparisonBasis>('model')
  const [filter, setFilter] = useState<DocFilter>('changed')
  const [templateExpanded, setTemplateExpanded] = useState(false)
  const [zoomPercent, setZoomPercent] = useState(100)
  const sorted = useMemo(() => [...batches].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.batchExtractionId.localeCompare(a.batchExtractionId),
  ), [batches])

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
    if (stats.sharedDocs > 0 && (baseline?.strategy === 'CATALOG' || target?.strategy === 'CATALOG')) {
      parts.push(`records ${stats.recordsBaseline} → ${stats.recordsTarget}`)
    }
    if (stats.onlyBaselineDocs > 0) parts.push(`${stats.onlyBaselineDocs} earlier only`)
    if (stats.onlyTargetDocs > 0) parts.push(`${stats.onlyTargetDocs} later only`)
    return parts.join(' · ')
  }, [result, baseline?.strategy, target?.strategy])

  const filterOptions = [
    { value: 'changed' as const, label: 'Changed', count: filteredRows.changed.length },
    { value: 'shared' as const, label: 'Shared', count: filteredRows.shared.length },
    { value: 'all' as const, label: 'All', count: filteredRows.all.length },
  ]
  const templateChanges = result?.schemaDiff && !result.schemaDiff.sameDefinition ? result.schemaDiff : null
  const earlierRunning = isBatchRunning(baseline)
  const laterRunning = isBatchRunning(target)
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
          options={sorted.map((batch) => ({ value: batch.batchExtractionId, label: batchLabel(batch) }))}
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
            {templateChanges && (
              <>
                {' · '}
                <QuietAction aria-expanded={templateExpanded} onClick={() => setTemplateExpanded((open) => !open)}>
                  {templateExpanded ? 'Hide template changes' : 'See template changes'}
                </QuietAction>
              </>
            )}
          </p>
        )}

        {templateExpanded && templateChanges && (
          <div className="border-l-2 border-line pl-4">
            <SchemaRevisionDiffBody diff={templateChanges} filter="changed" compact />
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
              disabled={!result}
              title={
                !result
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
        <QuietNote title={comparedDocs > 0 ? 'No differences in compared documents' : 'No results to compare'}>
          {comparedDocs > 0 ? 'Switch to Shared or All to see the other documents.' : 'Choose batches with saved results for the same documents.'}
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
                {result.columns.map((column) => (
                  <th
                    key={column.fieldId}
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
                      {column.schemaChange && (
                        <span className="shrink-0 font-normal text-ink-faint">
                          ·{' '}
                          {column.schemaChange.kind === 'added'
                            ? 'new'
                            : column.schemaChange.kind === 'removed'
                              ? 'removed'
                              : 'edited'}
                        </span>
                      )}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => {
                const status = batchCompareRowStatus(row)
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
                            onClick={() =>
                              onCompareDocument(
                                row.sourceDocumentId,
                                row.baselineMember!.extractionId,
                                row.targetMember!.extractionId,
                              )
                            }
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
                      result.columns.map((column) => (
                        <td key={column.fieldId} className="max-w-[16rem] border-b border-line px-4 py-3.5 align-top">
                          <CompareCellView cell={row.cells.get(column.fieldId)} />
                        </td>
                      ))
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
