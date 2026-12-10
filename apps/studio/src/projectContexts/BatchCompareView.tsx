import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { DurablePage } from 'extraction/durable-types'
import type { BatchCompareProjectionResponse } from '../../shared/batchCompare.contract'
import type { BatchExtraction, BatchExtractionMember } from '../../shared/batchExtraction.contract'
import { diffSchemaRevisions } from '../../shared/schemaChanges'
import type { SchemaRevision } from '../../shared/schemaRevision.contract'
import {
  canCompareBatchMember,
  defaultBatchComparePair,
  diffBatchExtractions,
  type BatchCompareCell,
  type BatchCompareDocumentRow,
  type BatchComparisonResult,
} from '../batchComparison'
import {
  cacheBatchCompareProjection,
  cacheImmutableCut,
  getCachedBatchCompareProjection,
  getCachedImmutableCut,
} from '../comparePageCache'
import { readDurableHead, readValues } from '../durableExtractionApi'
import type { ComparisonBasis } from '../extractionResultDiff'
import { BatchRequestError, compareBatchExtractions } from './batchExtractions'
import {
  DiffInsertedText,
  DiffRemovedText,
  EarlierLaterPicker,
  QuietAction,
  QuietChoice,
  QuietNote,
  SchemaRevisionDiffBody,
} from '../SchemaRevisionDiffView'
import { getSchemaRevision } from '../schemaRevisions'
import { cacheSchemaRevision, getCachedSchemaRevision } from '../useSchemaRevisionDiff'
import { Button } from '../ui'
import { DownloadGlyph, MinusGlyph, PlusGlyph, SpinnerGlyph } from '../ui/icons'
import CompareExportDialog, { type CompareExportScope } from '../CompareExportDialog'
import { downloadBatchCompareExport, type CompareExportFormat } from '../compareExport'

type DocFilter = 'changed' | 'shared' | 'all'

const ZOOM_MIN = 40
const ZOOM_MAX = 160
const ZOOM_STEP = 10
const PAIR_CONCURRENCY = 4
const EMPTY_DOC_ERRORS: ReadonlyMap<string, string> = new Map()

function isUnsupportedCompareEndpoint(error: unknown): boolean {
  return (
    error instanceof BatchRequestError &&
    (error.status === 405 || (error.status === 404 && error.message === 'API route not found.'))
  )
}

function hydrateProjectionResult(
  projection: BatchCompareProjectionResponse,
  baseline: BatchExtraction,
  target: BatchExtraction,
  documentName: (sourceDocumentId: string) => string,
): { result: BatchComparisonResult; comparedDocIds: ReadonlySet<string> } {
  const schemaDiff =
    projection.baselineSchema && projection.targetSchema
      ? diffSchemaRevisions(projection.baselineSchema, projection.targetSchema)
      : null
  const baselineByDoc = new Map(baseline.members.map((m) => [m.sourceDocumentId, m]))
  const targetByDoc = new Map(target.members.map((m) => [m.sourceDocumentId, m]))
  const comparedDocIds = new Set<string>()
  const columns = projection.columns.map((column) => ({
    fieldId: column.fieldId,
    name: column.name,
    displayName: column.displayName,
    document: column.document,
    schemaChange:
      schemaDiff?.changesById.get(column.fieldId) ??
      (column.schemaChangeKind
        ? {
            id: column.fieldId,
            kind: column.schemaChangeKind,
            before: null,
            after: null,
            parentId: null,
            outcome: 'applied' as const,
            details: [],
            beforePath: null,
            afterPath: null,
          }
        : null),
  }))
  const rows: BatchCompareDocumentRow[] = projection.rows.map((row) => {
    if (
      row.alignment === 'shared' &&
      row.baselineSnapshotVersion !== null &&
      row.targetSnapshotVersion !== null
    ) {
      comparedDocIds.add(row.sourceDocumentId)
    }
    return {
      sourceDocumentId: row.sourceDocumentId,
      name: documentName(row.sourceDocumentId) || row.name,
      alignment: row.alignment,
      baselineMember: baselineByDoc.get(row.sourceDocumentId) ?? null,
      targetMember: targetByDoc.get(row.sourceDocumentId) ?? null,
      diff: null,
      cells: new Map(Object.entries(row.cells)),
      changedCount: row.changedCount,
      missingBaseline: row.missingBaseline,
      missingTarget: row.missingTarget,
      recordsBaseline: row.recordsBaseline,
      recordsTarget: row.recordsTarget,
    }
  })
  return {
    result: {
      schemaDiff,
      columns,
      rows,
      stats: projection.stats,
    },
    comparedDocIds,
  }
}

function stamp(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function batchLabel(batch: BatchExtraction): string {
  return `${stamp(batch.createdAt)} · rev ${batch.schemaRevisionNumber} · Batch Extraction${batch.trial ? ' (Trial round)' : ''} · ${batch.members.length} docs`
}

function unavailableResultsText(earlier: BatchExtractionMember, later: BatchExtractionMember): string {
  if (earlier.executionStatus === 'FAILED' && later.executionStatus === 'FAILED') return 'Both extractions failed.'
  if (earlier.executionStatus === 'FAILED') return 'Earlier extraction failed.'
  if (later.executionStatus === 'FAILED') return 'Later extraction failed.'
  return 'Saved results are not available in both rounds.'
}

function isBatchRunning(batch: BatchExtraction | null): boolean {
  return batch?.executionStatus === 'QUEUED' || batch?.executionStatus === 'RUNNING'
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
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

export type BatchCompareViewProps = {
  projectContextId: string
  batches: readonly BatchExtraction[]
  initialBaselineId?: string | null
  initialTargetId?: string | null
  documentName: (sourceDocumentId: string) => string
  onBack: () => void
  onCompareChange?: (baselineBatchId: string, targetBatchId: string) => void
  onCompareDocument: (sourceDocumentId: string, baselineExtractionId: string, targetExtractionId: string) => void
  /** Preloaded pages & revisions for unit tests. */
  preloadedPages?: ReadonlyMap<string, DurablePage>
  preloadedRevisions?: ReadonlyMap<string, SchemaRevision>
}

type SharedPair = {
  sourceDocumentId: string
  baseMember: BatchExtractionMember
  targetMember: BatchExtractionMember
}

type ProgressiveLoadState = {
  key: string
  pages: Map<string, DurablePage>
  docErrors: Map<string, string>
  resolvedDocs: Set<string>
  retryingDocs: Set<string>
  baselineSchema: SchemaRevision | null
  targetSchema: SchemaRevision | null
}

function emptyProgressiveState(key: string): ProgressiveLoadState {
  return {
    key,
    pages: new Map(),
    docErrors: new Map(),
    resolvedDocs: new Set(),
    retryingDocs: new Set(),
    baselineSchema: null,
    targetSchema: null,
  }
}

export default function BatchCompareView({
  projectContextId,
  batches,
  initialBaselineId = null,
  initialTargetId = null,
  documentName,
  onBack,
  onCompareChange,
  onCompareDocument,
  preloadedPages,
  preloadedRevisions,
}: BatchCompareViewProps) {
  const tableCaptionId = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const exportTriggerRef = useRef<HTMLButtonElement>(null)
  const activeControllerRef = useRef<AbortController | null>(null)
  const [exportOpen, setExportOpen] = useState(false)

  const sorted = useMemo(
    () =>
      [...batches].sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.batchExtractionId.localeCompare(a.batchExtractionId),
      ),
    [batches],
  )

  const defaults = useMemo(() => defaultBatchComparePair(batches, initialTargetId), [batches, initialTargetId])
  const defaultTargetId = initialTargetId ?? defaults.target?.batchExtractionId ?? ''
  const defaultBaselineId = initialBaselineId ?? (
    defaults.baseline?.batchExtractionId === defaultTargetId ? defaults.target?.batchExtractionId : defaults.baseline?.batchExtractionId
  ) ?? defaultTargetId

  const [baselineId, setBaselineId] = useState(defaultBaselineId)
  const [targetId, setTargetId] = useState(defaultTargetId)
  const [seenInitialIds, setSeenInitialIds] = useState(`${initialBaselineId ?? ''}|${initialTargetId ?? ''}`)
  const incomingInitialIds = `${initialBaselineId ?? ''}|${initialTargetId ?? ''}`
  if (incomingInitialIds !== seenInitialIds) {
    setSeenInitialIds(incomingInitialIds)
    setBaselineId(defaultBaselineId)
    setTargetId(defaultTargetId)
  }

  const [basis, setBasis] = useState<ComparisonBasis>('model')
  const [filter, setFilter] = useState<DocFilter>('changed')
  const [templateExpanded, setTemplateExpanded] = useState(false)
  const [zoomPercent, setZoomPercent] = useState(100)
  const [snapshotEpoch, setSnapshotEpoch] = useState(0)
  const [cacheBypassedEpoch, setCacheBypassedEpoch] = useState(-1)

  const liveBaseline = sorted.find((b) => b.batchExtractionId === baselineId) ?? defaults.baseline
  const liveTarget = sorted.find((b) => b.batchExtractionId === targetId) ?? defaults.target
  const desiredPairKey =
    liveBaseline && liveTarget
      ? `${liveBaseline.batchExtractionId}::${liveTarget.batchExtractionId}::${snapshotEpoch}`
      : null

  // Freeze the compared batch snapshots when opened or explicitly refreshed so background polling for running
  // batches never churns the table mid-inspection.
  const [pinnedPair, setPinnedPair] = useState<{
    key: string
    baseline: BatchExtraction
    target: BatchExtraction
  } | null>(() =>
    desiredPairKey && liveBaseline && liveTarget
      ? { key: desiredPairKey, baseline: liveBaseline, target: liveTarget }
      : null,
  )
  if (desiredPairKey && liveBaseline && liveTarget && pinnedPair?.key !== desiredPairKey) {
    setPinnedPair({ key: desiredPairKey, baseline: liveBaseline, target: liveTarget })
  }

  const baseline = pinnedPair?.key === desiredPairKey ? pinnedPair.baseline : liveBaseline
  const target = pinnedPair?.key === desiredPairKey ? pinnedPair.target : liveTarget
  const bypassCache = cacheBypassedEpoch === snapshotEpoch

  const runKey =
    baseline && target && !preloadedPages
      ? `${baseline.batchExtractionId}::${target.batchExtractionId}::${snapshotEpoch}`
      : null

  const seed = useMemo(() => {
    const pages = new Map<string, DurablePage>()
    const pairsToFetch: SharedPair[] = []
    if (!baseline || !target) {
      return {
        pages,
        pairsToFetch,
        totalSharedReviewable: 0,
        baselineSchema: null as SchemaRevision | null,
        targetSchema: null as SchemaRevision | null,
      }
    }

    const baseByDoc = new Map(baseline.members.map((m) => [m.sourceDocumentId, m]))
    const targetByDoc = new Map(target.members.map((m) => [m.sourceDocumentId, m]))
    let totalSharedReviewable = 0

    for (const [sourceDocumentId, baseMember] of baseByDoc) {
      const targetMember = targetByDoc.get(sourceDocumentId)
      if (!targetMember || !canCompareBatchMember(baseMember) || !canCompareBatchMember(targetMember)) continue
      totalSharedReviewable += 1

      if (preloadedPages) {
        const bPage = preloadedPages.get(baseMember.extractionId)
        const tPage = preloadedPages.get(targetMember.extractionId)
        if (bPage) pages.set(baseMember.extractionId, bPage)
        if (tPage) pages.set(targetMember.extractionId, tPage)
      } else {
        pairsToFetch.push({ sourceDocumentId, baseMember, targetMember })
      }
    }

    const baselineSchema =
      preloadedRevisions?.get(baseline.schemaRevisionId) ??
      (!bypassCache
        ? getCachedSchemaRevision(projectContextId, baseline.extractionSchemaId, baseline.schemaRevisionId)
        : null)
    const targetSchema =
      preloadedRevisions?.get(target.schemaRevisionId) ??
      (!bypassCache
        ? getCachedSchemaRevision(projectContextId, target.extractionSchemaId, target.schemaRevisionId)
        : null)

    return {
      pages,
      pairsToFetch,
      totalSharedReviewable,
      baselineSchema,
      targetSchema,
    }
  }, [baseline, target, preloadedPages, preloadedRevisions, projectContextId, bypassCache])

  const projectionKey =
    runKey && baseline && target && seed.totalSharedReviewable > 0
      ? `${projectContextId}::${baseline.batchExtractionId}::${target.batchExtractionId}::${basis}::${snapshotEpoch}`
      : null
  const projectionCacheKey =
    baseline && target
      ? `${projectContextId}::${baseline.batchExtractionId}::${target.batchExtractionId}::${basis}`
      : null

  const [projectionState, setProjectionState] = useState<{
    key: string
    data: BatchCompareProjectionResponse | null
    error: string | null
  } | null>(null)
  const [fallbackRunKey, setFallbackRunKey] = useState<string | null>(null)

  const cachedProjection =
    projectionCacheKey && !bypassCache ? getCachedBatchCompareProjection(projectionCacheKey) : null
  const fallbackActive = Boolean(runKey && fallbackRunKey === runKey)
  const activeProjection =
    cachedProjection ??
    (projectionKey && projectionState?.key === projectionKey ? projectionState.data : null)
  const projectionError =
    !cachedProjection && projectionKey && projectionState?.key === projectionKey
      ? projectionState.error
      : null
  const loadingProjection = Boolean(
    projectionKey && !fallbackActive && !activeProjection && !projectionError,
  )

  useEffect(() => {
    if (!projectionKey || !projectionCacheKey || !baseline || !target || fallbackActive) return
    if (cachedProjection) return
    const controller = new AbortController()
    // Strict Mode immediately cleans up the first setup on mount. Don't send its requests.
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void compareBatchExtractions(
        {
          projectContextId,
          baselineBatchId: baseline.batchExtractionId,
          targetBatchId: target.batchExtractionId,
          basis,
        },
        controller.signal,
      ).then(
        (response) => {
          if (controller.signal.aborted) return
          cacheBatchCompareProjection(projectionCacheKey, response)
          if (response.baselineSchema) cacheSchemaRevision(projectContextId, response.baselineSchema)
          if (response.targetSchema) cacheSchemaRevision(projectContextId, response.targetSchema)
          setProjectionState({ key: projectionKey, data: response, error: null })
        },
        (cause) => {
          if (controller.signal.aborted) return
          if (isUnsupportedCompareEndpoint(cause)) {
            setFallbackRunKey(runKey)
            return
          }
          setProjectionState({
            key: projectionKey,
            data: null,
            error: cause instanceof Error ? cause.message : 'Could not load batch comparison.',
          })
        },
      )
    })
    return () => controller.abort()
  }, [
    projectionKey,
    projectionCacheKey,
    runKey,
    projectContextId,
    baseline,
    target,
    basis,
    fallbackActive,
    cachedProjection,
  ])

  const [progressive, setProgressive] = useState<ProgressiveLoadState | null>(null)

  const fetchPair = useCallback(
    async (
      key: string,
      pair: SharedPair,
      signal: AbortSignal,
      forceFresh: boolean,
    ) => {
      try {
        const readSide = async (member: BatchExtractionMember): Promise<DurablePage> => {
          const head = await readDurableHead(member.extractionId, signal)
          if (head.status === 'FAILED') throw new Error('The extraction failed.')
          if (!forceFresh) {
            const cached = getCachedImmutableCut(
              member.extractionId,
              head.snapshotVersion,
              head.feedbackVersion,
            )
            if (cached) return cached
          }
          const page = await readValues(
            member.extractionId,
            { snapshotVersion: head.snapshotVersion, feedbackVersion: head.feedbackVersion },
            signal,
          )
          cacheImmutableCut(page)
          return page
        }
        const baseCut = readSide(pair.baseMember)
        const [bPage, tPage] = await Promise.all([
          baseCut,
          pair.baseMember.extractionId === pair.targetMember.extractionId ? baseCut : readSide(pair.targetMember),
        ])
        if (signal.aborted) return
        setProgressive((current) => {
          const base = current?.key === key ? current : emptyProgressiveState(key)
          const pages = new Map(base.pages)
          pages.set(pair.baseMember.extractionId, bPage)
          pages.set(pair.targetMember.extractionId, tPage)
          const docErrors = new Map(base.docErrors)
          docErrors.delete(pair.sourceDocumentId)
          const resolvedDocs = new Set(base.resolvedDocs)
          resolvedDocs.add(pair.sourceDocumentId)
          const retryingDocs = new Set(base.retryingDocs)
          retryingDocs.delete(pair.sourceDocumentId)
          return { ...base, pages, docErrors, resolvedDocs, retryingDocs }
        })
      } catch (cause) {
        if (signal.aborted) return
        const message = cause instanceof Error ? cause.message : 'Could not load results.'
        setProgressive((current) => {
          const base = current?.key === key ? current : emptyProgressiveState(key)
          const docErrors = new Map(base.docErrors)
          docErrors.set(pair.sourceDocumentId, message)
          const retryingDocs = new Set(base.retryingDocs)
          retryingDocs.delete(pair.sourceDocumentId)
          return { ...base, docErrors, retryingDocs }
        })
      }
    },
    [],
  )

  useEffect(() => {
    if (!runKey || !fallbackActive || !baseline || !target) return
    const controller = new AbortController()
    activeControllerRef.current = controller

    const loadSchema = async (batch: BatchExtraction, already: SchemaRevision | null) => {
      if (already) return
      const rev = await getSchemaRevision(
        projectContextId,
        batch.extractionSchemaId,
        batch.schemaRevisionId,
        controller.signal,
      ).catch(() => null)
      if (!rev || controller.signal.aborted) return
      cacheSchemaRevision(projectContextId, rev)
      setProgressive((current) => {
        const base = current?.key === runKey ? current : emptyProgressiveState(runKey)
        return batch.schemaRevisionId === baseline.schemaRevisionId
          ? {
              ...base,
              baselineSchema: rev,
              ...(target.schemaRevisionId === baseline.schemaRevisionId ? { targetSchema: rev } : {}),
            }
          : { ...base, targetSchema: rev }
      })
    }

    // Strict Mode immediately cleans up the first setup on mount. Don't send its requests.
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void loadSchema(baseline, seed.baselineSchema)
      if (target.schemaRevisionId !== baseline.schemaRevisionId) {
        void loadSchema(target, seed.targetSchema)
      }
      void mapWithConcurrency(seed.pairsToFetch, PAIR_CONCURRENCY, (pair) =>
        controller.signal.aborted ? Promise.resolve() : fetchPair(runKey, pair, controller.signal, bypassCache),
      )
    })

    return () => {
      controller.abort()
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null
      }
    }
  }, [runKey, fallbackActive, baseline, target, projectContextId, seed, fetchPair, bypassCache])

  const activeProgressive = runKey && fallbackActive && progressive?.key === runKey ? progressive : null

  const retryDocument = (sourceDocumentId: string) => {
    if (!runKey || !baseline || !target) return
    const pair = seed.pairsToFetch.find((p) => p.sourceDocumentId === sourceDocumentId)
    if (!pair) return
    const signal = activeControllerRef.current?.signal ?? new AbortController().signal
    setProgressive((current) => {
      const base = current?.key === runKey ? current : emptyProgressiveState(runKey)
      const docErrors = new Map(base.docErrors)
      docErrors.delete(sourceDocumentId)
      const retryingDocs = new Set(base.retryingDocs)
      retryingDocs.add(sourceDocumentId)
      return { ...base, docErrors, retryingDocs }
    })
    void fetchPair(runKey, pair, signal, true)
  }

  const refreshSnapshot = () => {
    const nextEpoch = snapshotEpoch + 1
    setCacheBypassedEpoch(nextEpoch)
    setSnapshotEpoch(nextEpoch)
  }

  const pagesMap = useMemo(() => {
    if (!activeProgressive || activeProgressive.pages.size === 0) return seed.pages
    return new Map([...seed.pages, ...activeProgressive.pages])
  }, [seed.pages, activeProgressive])

  const docErrors = activeProgressive?.docErrors ?? EMPTY_DOC_ERRORS

  const pendingDocs = useMemo(() => {
    if (!runKey || !fallbackActive) return new Set<string>()
    const pending = new Set<string>()
    for (const pair of seed.pairsToFetch) {
      const resolved = activeProgressive?.resolvedDocs.has(pair.sourceDocumentId) ?? false
      const failed = activeProgressive?.docErrors.has(pair.sourceDocumentId) ?? false
      if (!resolved && !failed) pending.add(pair.sourceDocumentId)
    }
    if (activeProgressive) {
      for (const id of activeProgressive.retryingDocs) pending.add(id)
    }
    return pending
  }, [runKey, fallbackActive, seed.pairsToFetch, activeProgressive])

  const baselineSchema =
    activeProjection?.baselineSchema ??
    seed.baselineSchema ??
    activeProgressive?.baselineSchema ??
    null
  const targetSchema =
    activeProjection?.targetSchema ??
    seed.targetSchema ??
    activeProgressive?.targetSchema ??
    null

  const hydratedProjection = useMemo(() => {
    if (!activeProjection || !baseline || !target) return null
    return hydrateProjectionResult(activeProjection, baseline, target, documentName)
  }, [activeProjection, baseline, target, documentName])

  const result = useMemo(() => {
    if (hydratedProjection) return hydratedProjection.result
    if (projectionKey && !fallbackActive) return null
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
  }, [hydratedProjection, projectionKey, fallbackActive, baseline, target, pagesMap, baselineSchema, targetSchema, basis, documentName])

  const rowHasComparison = useCallback(
    (row: BatchCompareDocumentRow) =>
      hydratedProjection ? hydratedProjection.comparedDocIds.has(row.sourceDocumentId) : row.diff !== null,
    [hydratedProjection],
  )

  const visibleRows = useMemo(() => {
    if (!result) return []
    switch (filter) {
      case 'changed':
        return result.rows.filter(
          (r) => r.alignment === 'unavailable' || r.changedCount > 0 || docErrors.has(r.sourceDocumentId),
        )
      case 'shared':
        return result.rows.filter((r) => r.alignment === 'shared' || r.alignment === 'unavailable')
      case 'all':
        return result.rows
    }
  }, [result, filter, docErrors])

  const selectEarlier = (nextBaselineId: string) => {
    setBaselineId(nextBaselineId)
    if (target) onCompareChange?.(nextBaselineId, target.batchExtractionId)
  }

  const selectLater = (nextTargetId: string) => {
    setTargetId(nextTargetId)
    if (baseline) onCompareChange?.(baseline.batchExtractionId, nextTargetId)
  }

  const swap = () => {
    if (!baseline || !target) return
    setBaselineId(target.batchExtractionId)
    setTargetId(baseline.batchExtractionId)
    onCompareChange?.(target.batchExtractionId, baseline.batchExtractionId)
  }

  const comparedDocs = result?.rows.filter(rowHasComparison).length ?? 0
  const unavailableDocs = (result?.stats.unavailableDocs ?? 0) + docErrors.size
  const proseSummary = useMemo(() => {
    if (!result) return ''
    const parts: string[] = []
    if (comparedDocs > 0) {
      parts.push(
        `${comparedDocs} shared document${comparedDocs === 1 ? '' : 's'} compared`,
        `${result.stats.changedDocs} changed (${result.stats.changedValues} cells)`,
        `missing values ${result.stats.missingBaseline} → ${result.stats.missingTarget}`,
      )
    } else if (!loadingProjection && pendingDocs.size === 0) {
      parts.push('No documents could be compared')
    }
    if (unavailableDocs > 0) parts.push(`${unavailableDocs} unavailable`)
    if (comparedDocs > 0 && (baseline?.strategy === 'CATALOG' || target?.strategy === 'CATALOG')) {
      parts.push(`records ${result.stats.recordsBaseline} → ${result.stats.recordsTarget}`)
    }
    if (result.stats.onlyBaselineDocs > 0) parts.push(`${result.stats.onlyBaselineDocs} earlier only`)
    if (result.stats.onlyTargetDocs > 0) parts.push(`${result.stats.onlyTargetDocs} later only`)
    return parts.join(' · ')
  }, [result, baseline?.strategy, target?.strategy, comparedDocs, loadingProjection, pendingDocs.size, unavailableDocs])

  const filterOptions: Array<{ value: DocFilter; label: string; count: number }> = result
    ? [
        { value: 'changed', label: 'Changed', count: result.stats.changedDocs },
        { value: 'shared', label: 'Shared', count: result.stats.sharedDocs + result.stats.unavailableDocs },
        { value: 'all', label: 'All', count: result.rows.length },
      ]
    : []
  const templateChanges = result?.schemaDiff && !result.schemaDiff.sameDefinition ? result.schemaDiff : null

  const earlierRunning = isBatchRunning(baseline) || isBatchRunning(liveBaseline)
  const laterRunning = isBatchRunning(target) || isBatchRunning(liveTarget)
  const anyRunning = earlierRunning || laterRunning
  const runningMessage = earlierRunning && laterRunning
    ? 'Both rounds are still running. Showing a snapshot captured when opened.'
    : earlierRunning
      ? 'Earlier round is still running. Showing a snapshot captured when opened.'
      : 'Later round is still running. Showing a snapshot captured when opened.'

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
          onEarlier={selectEarlier}
          onLater={selectLater}
          onSwap={swap}
          swapLabel="Swap earlier and later batches"
        />

        {anyRunning && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-surface-muted px-3 py-2 text-compact text-ink-muted"
          >
            <span className="[overflow-wrap:anywhere]">{runningMessage}</span>
            <Button size="sm" variant="secondary" onClick={refreshSnapshot}>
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
              disabled={!result || loadingProjection || pendingDocs.size > 0}
              title={
                !result || loadingProjection || pendingDocs.size > 0
                  ? 'Wait for the comparison to finish loading before exporting.'
                  : 'Export comparison as Excel or CSV'
              }
              onClick={() => setExportOpen(true)}
            >
              <DownloadGlyph />
              Export
            </Button>
          </div>
        </div>
      </div>

      {loadingProjection && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 text-compact text-ink-muted">
          <SpinnerGlyph className="size-3.5 text-ink-muted" />
          <span>Comparing {seed.totalSharedReviewable} documents…</span>
        </div>
      )}

      {projectionError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-danger/35 bg-danger-soft/25 px-4 py-3 text-compact text-danger"
        >
          <span className="[overflow-wrap:anywhere]">{projectionError}</span>
          <Button size="sm" variant="secondary" onClick={refreshSnapshot}>
            Retry
          </Button>
        </div>
      )}

      {pendingDocs.size > 0 && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 text-compact text-ink-muted">
          <SpinnerGlyph className="size-3.5 text-ink-muted" />
          <span>
            Loading {comparedDocs} of {seed.totalSharedReviewable} documents…
          </span>
        </div>
      )}

      {!loadingProjection && !projectionError && pendingDocs.size === 0 && result && visibleRows.length === 0 && (
        <QuietNote title={comparedDocs > 0 ? 'No differences in compared documents' : 'No results to compare'}>
          {comparedDocs > 0 ? 'Switch to Shared or All to see the other documents.' : 'Choose batches with saved results for the same documents.'}
        </QuietNote>
      )}

      {result && visibleRows.length > 0 && (
        <div
          ref={containerRef}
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
                const docError = docErrors.get(row.sourceDocumentId)
                const docPending = pendingDocs.has(row.sourceDocumentId)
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
                      {rowHasComparison(row) && !docPending && !docError && row.baselineMember && row.targetMember && (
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
                    {row.alignment === 'unavailable' && row.baselineMember && row.targetMember ? (
                      <td colSpan={colSpan} className="border-b border-line px-4 py-3.5 align-top text-compact text-ink-muted">
                        {unavailableResultsText(row.baselineMember, row.targetMember)}
                      </td>
                    ) : row.alignment !== 'shared' ? (
                      <td colSpan={colSpan} className="border-b border-line px-4 py-3.5 align-top text-ink-faint">
                        {row.alignment === 'only-in-baseline'
                          ? 'Extracted only in earlier round.'
                          : 'Extracted only in later round.'}
                      </td>
                    ) : docError ? (
                      <td colSpan={colSpan} className="border-b border-line px-4 py-3.5 align-top">
                        <div className="flex flex-wrap items-center gap-2 text-compact text-danger">
                          <span className="[overflow-wrap:anywhere]" role="alert">
                            Could not load results. {docError}
                          </span>
                          <QuietAction onClick={() => retryDocument(row.sourceDocumentId)}>Retry</QuietAction>
                        </div>
                      </td>
                    ) : docPending ? (
                      <td colSpan={colSpan} className="border-b border-line px-4 py-3.5 align-top text-compact text-ink-muted">
                        Loading…
                      </td>
                    ) : !rowHasComparison(row) ? (
                      <td colSpan={colSpan} className="border-b border-line px-4 py-3.5 align-top text-compact text-ink-muted">
                        Saved results are not available in both rounds.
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

      {result && baseline && target && (
        <CompareExportDialog
          open={exportOpen}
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
          onDismiss={() => setExportOpen(false)}
          onExport={async (format: CompareExportFormat, scope: CompareExportScope) => {
            await downloadBatchCompareExport({
              result,
              rows: scope === 'filtered' ? visibleRows : result.rows,
              baseline,
              target,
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
