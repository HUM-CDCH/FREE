import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { DurablePage } from 'extraction/durable-types'
import type { BatchExtraction } from '../../shared/batchExtraction.contract'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import { diffBatchExtractions, type BatchCompareCell } from '../batchComparison'
import { readValues } from '../durableExtractionApi'
import type { ComparisonBasis } from '../extractionResultDiff'
import {
  EarlierLaterPicker,
  QuietAction,
  QuietChoice,
  QuietNote,
  SchemaRevisionDiffBody,
} from '../SchemaRevisionDiffView'
import { getSchemaRevision } from '../schemaRevisions'
import { cacheSchemaRevision, getCachedSchemaRevision } from '../useSchemaRevisionDiff'
import { Spinner } from '../ui'
import { MinusGlyph, PlusGlyph } from '../ui/icons'

type DocFilter = 'changed' | 'shared' | 'all'

const ZOOM_MIN = 40
const ZOOM_MAX = 160
const ZOOM_STEP = 10

function stamp(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function batchLabel(batch: BatchExtraction): string {
  return `${stamp(batch.createdAt)} · rev ${batch.schemaRevisionNumber}${batch.trial ? ' (Trial)' : ''} · ${batch.members.length} docs`
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
  return results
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

export type BatchCompareViewProps = {
  projectContextId: string
  batches: readonly BatchExtraction[]
  initialBaselineId?: string | null
  initialTargetId?: string | null
  documentName: (sourceDocumentId: string) => string
  onBack: () => void
  onCompareDocument: (sourceDocumentId: string, baselineExtractionId: string, targetExtractionId: string) => void
  /** Preloaded pages & revisions for unit tests and zero-backend prototype harness. */
  preloadedPages?: ReadonlyMap<string, DurablePage>
  preloadedRevisions?: ReadonlyMap<string, SchemaRevision>
}

export default function BatchCompareView({
  projectContextId,
  batches,
  initialBaselineId = null,
  initialTargetId = null,
  documentName,
  onBack,
  onCompareDocument,
  preloadedPages,
  preloadedRevisions,
}: BatchCompareViewProps) {
  const tableCaptionId = useId()
  const containerRef = useRef<HTMLDivElement>(null)

  const sorted = useMemo(
    () =>
      [...batches].sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.batchExtractionId.localeCompare(a.batchExtractionId),
      ),
    [batches],
  )

  const defaultTargetId = initialTargetId ?? sorted[0]?.batchExtractionId ?? ''
  const defaultBaselineId =
    initialBaselineId ??
    sorted.find((b) => b.batchExtractionId !== defaultTargetId)?.batchExtractionId ??
    defaultTargetId

  const [baselineId, setBaselineId] = useState(defaultBaselineId)
  const [targetId, setTargetId] = useState(defaultTargetId)
  const [basis, setBasis] = useState<ComparisonBasis>('model')
  const [filter, setFilter] = useState<DocFilter>('changed')
  const [templateExpanded, setTemplateExpanded] = useState(false)
  const [zoomPercent, setZoomPercent] = useState(100)

  const baseline = sorted.find((b) => b.batchExtractionId === baselineId) ?? sorted[1] ?? sorted[0] ?? null
  const target = sorted.find((b) => b.batchExtractionId === targetId) ?? sorted[0] ?? null

  const fetchKey =
    baseline && target && !preloadedPages
      ? `${baseline.batchExtractionId}::${target.batchExtractionId}`
      : null

  const [loaded, setLoaded] = useState<{
    key: string
    pages: Map<string, DurablePage>
    baselineSchema: SchemaRevision | null
    targetSchema: SchemaRevision | null
    error: string | null
  } | null>(null)

  useEffect(() => {
    if (!fetchKey || !baseline || !target) return
    const controller = new AbortController()
    const targetDocSet = new Set(target.members.map((m) => m.sourceDocumentId))
    const sharedIds = [
      ...baseline.members.filter((m) => targetDocSet.has(m.sourceDocumentId) && m.reviewable).map((m) => m.extractionId),
      ...target.members.filter((m) => baseline.members.some((b) => b.sourceDocumentId === m.sourceDocumentId) && m.reviewable).map((m) => m.extractionId),
    ]

    const loadSchema = async (batch: BatchExtraction): Promise<SchemaRevision | null> => {
      const pre = preloadedRevisions?.get(batch.schemaRevisionId)
      if (pre) return pre
      const cached = getCachedSchemaRevision(projectContextId, batch.extractionSchemaId, batch.schemaRevisionId)
      if (cached) return cached
      const rev = await getSchemaRevision(
        projectContextId,
        batch.extractionSchemaId,
        batch.schemaRevisionId,
        controller.signal,
      ).catch(() => null)
      if (rev) cacheSchemaRevision(projectContextId, rev)
      return rev
    }

    void Promise.all([
      loadSchema(baseline),
      loadSchema(target),
      mapWithConcurrency(sharedIds, 6, async (extractionId) => {
        const page = await readValues(extractionId, {}, controller.signal).catch(() => null)
        return [extractionId, page] as const
      }),
    ]).then(
      ([bSchema, tSchema, pageEntries]) => {
        if (controller.signal.aborted) return
        const pages = new Map<string, DurablePage>()
        for (const [id, page] of pageEntries) {
          if (page) pages.set(id, page)
        }
        setLoaded({
          key: fetchKey,
          pages,
          baselineSchema: bSchema,
          targetSchema: tSchema,
          error: null,
        })
      },
      (cause) => {
        if (!controller.signal.aborted) {
          setLoaded({
            key: fetchKey,
            pages: new Map(),
            baselineSchema: null,
            targetSchema: null,
            error: cause instanceof Error ? cause.message : 'Could not load Batch Extraction results.',
          })
        }
      },
    )

    return () => controller.abort()
  }, [fetchKey, baseline, target, projectContextId, preloadedRevisions])

  const activeLoaded = fetchKey && loaded?.key === fetchKey ? loaded : null
  const loading = Boolean(fetchKey && !activeLoaded)
  const loadError = activeLoaded?.error ?? null

  const pagesMap = useMemo(
    () => preloadedPages ?? activeLoaded?.pages ?? new Map<string, DurablePage>(),
    [preloadedPages, activeLoaded],
  )
  const baselineSchema =
    (baseline && preloadedRevisions?.get(baseline.schemaRevisionId)) ?? activeLoaded?.baselineSchema ?? null
  const targetSchema =
    (target && preloadedRevisions?.get(target.schemaRevisionId)) ?? activeLoaded?.targetSchema ?? null

  const result = useMemo(() => {
    if (!baseline || !target) return null
    return diffBatchExtractions({
      baseline,
      target,
      baselinePages: pagesMap,
      targetPages: pagesMap,
      baselineSchema,
      targetSchema,
      basis,
      documentName,
    })
  }, [baseline, target, pagesMap, baselineSchema, targetSchema, basis, documentName])

  const visibleRows = useMemo(() => {
    if (!result) return []
    switch (filter) {
      case 'changed':
        return result.rows.filter((r) => r.alignment === 'shared' && r.changedCount > 0)
      case 'shared':
        return result.rows.filter((r) => r.alignment === 'shared')
      case 'all':
        return result.rows
    }
  }, [result, filter])

  const swap = () => {
    if (!baseline || !target) return
    setBaselineId(target.batchExtractionId)
    setTargetId(baseline.batchExtractionId)
  }

  const proseSummary = useMemo(() => {
    if (!result) return ''
    const parts = [
      `${result.stats.sharedDocs} shared document${result.stats.sharedDocs === 1 ? '' : 's'}`,
      `${result.stats.changedDocs} changed (${result.stats.changedValues} cells)`,
      `missing values ${result.stats.missingBaseline} → ${result.stats.missingTarget}`,
    ]
    if (baseline?.strategy === 'CATALOG' || target?.strategy === 'CATALOG') {
      parts.push(`records ${result.stats.recordsBaseline} → ${result.stats.recordsTarget}`)
    }
    if (result.stats.onlyBaselineDocs > 0) parts.push(`${result.stats.onlyBaselineDocs} earlier only`)
    if (result.stats.onlyTargetDocs > 0) parts.push(`${result.stats.onlyTargetDocs} later only`)
    return parts.join(' · ')
  }, [result, baseline?.strategy, target?.strategy])

  const filterOptions: Array<{ value: DocFilter; label: string; count: number }> = result
    ? [
        { value: 'changed', label: 'Changed', count: result.stats.changedDocs },
        { value: 'shared', label: 'Shared', count: result.stats.sharedDocs },
        { value: 'all', label: 'All', count: result.rows.length },
      ]
    : []
  const templateChanges = result?.schemaDiff && !result.schemaDiff.sameDefinition ? result.schemaDiff : null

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
          onEarlier={setBaselineId}
          onLater={setTargetId}
          onSwap={swap}
          swapLabel="Swap earlier and later batches"
        />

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
          </div>
        </div>
      </div>

      {loading && (
        <div className="py-8">
          <Spinner label="Loading batch values for comparison…" />
        </div>
      )}

      {loadError && (
        <p role="alert" className="m-0 text-compact text-danger [overflow-wrap:anywhere]">
          {loadError}
        </p>
      )}

      {!loading && !loadError && result && visibleRows.length === 0 && (
        <QuietNote title="No differences in shared documents">
          Switch to Shared or All to inspect unchanged or unshared documents.
        </QuietNote>
      )}

      {!loading && !loadError && result && visibleRows.length > 0 && (
        <div
          ref={containerRef}
          tabIndex={0}
          role="region"
          aria-labelledby={tableCaptionId}
          className="max-h-[75vh] overflow-auto overscroll-contain rounded-card border border-line bg-surface"
        >
          <table
            className="w-full border-collapse text-overline leading-normal"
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
            <tbody className="divide-y divide-line">
              {visibleRows.map((row) => (
                <tr key={row.sourceDocumentId}>
                  <th
                    scope="row"
                    className="sticky left-0 z-10 min-w-[15rem] border-r border-line bg-surface px-4 py-3.5 text-left align-top font-normal"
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
                  {row.alignment !== 'shared' ? (
                    <td colSpan={Math.max(result.columns.length, 1)} className="px-4 py-3.5 align-top text-ink-faint">
                      {row.alignment === 'only-in-baseline'
                        ? 'Extracted only in earlier round.'
                        : 'Extracted only in later round.'}
                    </td>
                  ) : (
                    result.columns.map((column) => (
                      <td key={column.fieldId} className="max-w-[16rem] px-4 py-3.5 align-top">
                        <CompareCellView cell={row.cells.get(column.fieldId)} />
                      </td>
                    ))
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
