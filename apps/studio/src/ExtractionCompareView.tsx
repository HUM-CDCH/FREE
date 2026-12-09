import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DurablePage } from 'extraction/durable-types'
import type { SchemaRevision, SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import type { DocumentCompareRoute } from './projectNavigation'
import { readDocumentHistory, readDurableHistorySummary, readValues } from './durableExtractionApi'
import type { ReviewEvidenceLink } from './durableRailModel'
import type { SavedReviewCut } from './durableReviewLinks'
import {
  diffExtractionResults,
  filterComparedRows,
  type CompareFilter,
  type ComparedFieldRow,
  type ComparedRecordGroup,
  type ComparedSide,
  type ComparisonBasis,
} from './extractionResultDiff'
import SchemaRevisionDiffView, {
  DiffInsertedText,
  DiffRemovedText,
  EarlierLaterPicker,
  QuietAction,
  QuietChoice,
  QuietNote,
  SchemaRevisionDiffBody,
} from './SchemaRevisionDiffView'
import { cacheSchemaRevision, getCachedSchemaRevision, type InlineCurrentSchema } from './useSchemaRevisionDiff'
import { getSchemaRevision, listSchemaRevisions } from './schemaRevisions'
import { Button, ModalDialog, Spinner } from './ui'
import { DockToRailGlyph, EvidenceGlyph, ExpandGlyph } from './ui/icons'

export type CompareTargetOption = {
  key: string
  extractionId: string
  snapshotVersion?: number
  feedbackVersion?: number
  label: string
  strategy?: 'ARTICLE' | 'CATALOG'
  schemaRevisionId?: string | null
  currentSource?: boolean
  createdAt?: string
}

export type CompareOpenRequest = {
  mode: 'runs' | 'template'
  baselineKey?: string
  targetKey?: string
  baselineExtractionId?: string
  targetExtractionId?: string
  baselineCut?: SavedReviewCut
  targetCut?: SavedReviewCut
  fromRevisionId?: string
  toRevisionId?: string
  focusFieldId?: string
  layout?: 'rail' | 'wide'
}

export type CompareEvidenceContext = {
  extractionId: string
  currentSource?: boolean
}

export type ExtractionCompareViewProps = {
  projectContextId: string
  sourceDocumentId?: string | null
  sourceDocumentName: string
  extractionSchemaId?: string | null
  currentSchema?: InlineCurrentSchema | null
  /** Initial extraction shown in Results (used as default Target when opening). */
  shownExtractionId?: string | null
  shownCut?: SavedReviewCut | null
  request?: CompareOpenRequest | null
  layout?: 'rail' | 'wide'
  onLayoutChange?: (layout: 'rail' | 'wide') => void
  /** Optional portal target inside RightRail's 52px header bar to render Results|Template and Expand without a second header. */
  headerSlot?: HTMLElement | null
  onCompareChange?: (next: DocumentCompareRoute) => void
  onSelectEvidence?: (
    anchorId: string,
    occurrenceIds?: readonly string[],
    link?: ReviewEvidenceLink,
    context?: CompareEvidenceContext,
  ) => void
  onOpenTarget?: (extractionId: string, cut?: SavedReviewCut) => void
  onReviewField?: (extractionId: string, valueId: string, cut?: SavedReviewCut) => void
  onClose?: () => void
  /** Preloaded fixtures for tests and zero-backend prototype mode. */
  preloadedTargets?: readonly CompareTargetOption[]
  preloadedPages?: ReadonlyMap<string, DurablePage>
  preloadedRevisions?: ReadonlyMap<string, SchemaRevision>
  preloadedRevisionSummaries?: readonly SchemaRevisionSummary[]
}

function quietDecisionWords(side: ComparedSide): string {
  switch (side.decisionKind) {
    case 'approved':
      return 'Approved'
    case 'edited':
      return side.decisionLabel === 'Filled in' ? 'Filled in by you' : 'Edited by you'
    case 'rejected':
      return 'Rejected'
    case 'to-check':
      return 'Not checked'
    case 'contested':
      return 'Different readings'
    case 'missing':
      return 'Nothing found'
    case 'absent-field':
      return 'Not in template'
    default:
      return side.decisionLabel
  }
}

/** A side's review status where it says more than its reading already does: a decision, or readings that differ. */
function informativeDecision(side: ComparedSide): string | null {
  switch (side.decisionKind) {
    case 'approved':
    case 'edited':
    case 'rejected':
    case 'contested':
      return quietDecisionWords(side)
    default:
      return null
  }
}

function statusBadge(row: ComparedFieldRow): { label: string; className: string } | null {
  if (row.status === 'added') return { label: 'New field', className: 'bg-green-soft text-green' }
  if (row.status === 'newly-found') return { label: 'Found', className: 'bg-green-soft text-green' }
  if (row.status === 'removed') return { label: 'Removed from template', className: 'bg-danger-soft text-danger' }
  if (row.status === 'lost') return { label: 'Not found', className: 'bg-danger-soft text-danger' }
  if (row.cause === 'template-edited') {
    const change = row.schemaChange
    const label =
      change?.before && change?.after && change.before.name !== change.after.name
        ? `Renamed from ${change.before.name}`
        : 'Template edited'
    return { label, className: 'bg-stale-soft text-stale-ink' }
  }
  return null
}

function railAccentClass(row: ComparedFieldRow, highlighted: boolean): string {
  if (highlighted) return 'border-l-2 border-accent bg-accent-ghost'
  switch (row.status) {
    case 'added':
    case 'newly-found':
      return 'border-l-2 border-green/55 hover:bg-accent-ghost/55'
    case 'removed':
    case 'lost':
      return 'border-l-2 border-danger/50 hover:bg-accent-ghost/55'
    case 'changed':
      return 'border-l-2 border-stale/45 hover:bg-accent-ghost/55'
    default:
      return 'border-l-2 border-transparent hover:bg-accent-ghost/55'
  }
}

function templateDeltaDetail(row: ComparedFieldRow): string | null {
  const change = row.schemaChange
  if (!change || change.kind !== 'modified' || !change.before || !change.after) return null
  const notes: string[] = []
  if (change.before.name !== change.after.name) {
    notes.push(`Renamed ${change.before.name} → ${change.after.name}`)
  }
  if (change.before.type !== change.after.type || change.before.itemType !== change.after.itemType) {
    notes.push(`Type ${change.before.type} → ${change.after.type}`)
  }
  if ((change.before.description ?? '') !== (change.after.description ?? '')) {
    notes.push('Instructions edited')
  }
  if (change.details.includes('recordIdentity')) {
    notes.push(change.after.recordIdentity ? 'Marked as record identifier' : 'No longer record identifier')
  }
  return notes.length > 0 ? notes.join(' · ') : null
}

/** The earlier reading is shown, struck through when it was a reading, where the later run replaced or dropped it. */
function showsEarlierReading(row: ComparedFieldRow): boolean {
  return row.status === 'changed' || row.status === 'removed' || row.status === 'lost'
}

/** The later reading's weight: crisp where it differs, receding where it is the same or absent. */
function laterReadingTone(row: ComparedFieldRow): string {
  if (!row.target.present) return 'text-ink-faint'
  if (row.status === 'unchanged') return 'text-ink-muted'
  if (row.status === 'changed' && row.inlineSegments?.length) return 'text-ink'
  return 'font-medium text-ink'
}

function targetKeyFor(extractionId: string, cut?: SavedReviewCut | null): string {
  return cut ? `${extractionId}@s${cut.snapshotVersion}:f${cut.feedbackVersion}` : extractionId
}

const SOURCE_BUTTON =
  'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded border border-transparent bg-ev-ghost px-2 text-compact font-medium text-ink outline-none transition-colors hover:border-ev/35'

export default function ExtractionCompareView({
  projectContextId,
  sourceDocumentId = null,
  sourceDocumentName,
  extractionSchemaId = null,
  currentSchema = null,
  shownExtractionId = null,
  shownCut = null,
  request = null,
  layout: controlledLayout,
  onLayoutChange,
  headerSlot = null,
  onCompareChange,
  onSelectEvidence,
  onOpenTarget,
  onReviewField,
  onClose,
  preloadedTargets,
  preloadedPages,
  preloadedRevisions,
  preloadedRevisionSummaries,
}: ExtractionCompareViewProps) {
  const headingId = useId()
  const tableCaptionId = useId()

  const [internalLayout, setInternalLayout] = useState<'rail' | 'wide'>(request?.layout ?? 'rail')
  const layout = controlledLayout ?? internalLayout
  const setLayout = (next: 'rail' | 'wide') => {
    if (onLayoutChange) onLayoutChange(next)
    else setInternalLayout(next)
  }

  const [mode, setMode] = useState<'runs' | 'template'>(request?.mode ?? 'runs')
  const [basis, setBasis] = useState<ComparisonBasis>('model')
  const [filter, setFilter] = useState<CompareFilter>('changed')
  const [templateExpanded, setTemplateExpanded] = useState(false)
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(() => new Set())
  const [templatePair, setTemplatePair] = useState<{ fromRevisionId: string; toRevisionId: string } | null>(null)
  const lastEmittedCompareRef = useRef<string | null>(null)

  const [seenRequest, setSeenRequest] = useState(request)
  if (request !== seenRequest) {
    setSeenRequest(request)
    if (request?.mode) setMode(request.mode)
    if (request?.layout && !controlledLayout) setInternalLayout(request.layout)
  }

  const historyKey = !preloadedTargets && sourceDocumentId ? `${projectContextId}:${sourceDocumentId}` : null
  const [loadedCatalog, setLoadedCatalog] = useState<{
    key: string
    targets: CompareTargetOption[]
    revisions: SchemaRevisionSummary[]
    error: string | null
  } | null>(null)

  useEffect(() => {
    if (!historyKey || !sourceDocumentId) return
    const controller = new AbortController()
    void Promise.all([
      readDocumentHistory(projectContextId, sourceDocumentId, controller.signal),
      extractionSchemaId
        ? listSchemaRevisions(projectContextId, extractionSchemaId, 30, controller.signal).catch(() => [])
        : Promise.resolve([] as SchemaRevisionSummary[]),
    ]).then(
      async ([docHistory, revSummaries]) => {
        if (controller.signal.aborted) return
        const options: CompareTargetOption[] = []
        for (const ext of docHistory.extractions) {
          const dateLabel = new Date(ext.createdAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
          const revLabel = ext.schemaRevisions.map((r) => `rev ${r.revisionNumber}`).join(', ')
          options.push({
            key: ext.extractionId,
            extractionId: ext.extractionId,
            label: `${dateLabel}${revLabel ? ` · ${revLabel}` : ''}${ext.batchExtractionId ? ' · Batch' : ''}`,
            strategy: ext.strategy,
            schemaRevisionId: ext.schemaRevisions[0]?.schemaRevisionId ?? null,
            currentSource: ext.currentSource,
            createdAt: ext.createdAt,
          })
          for (const fin of ext.finalizations) {
            options.push({
              key: targetKeyFor(ext.extractionId, { snapshotVersion: fin.snapshotVersion, feedbackVersion: fin.feedbackVersion }),
              extractionId: ext.extractionId,
              snapshotVersion: fin.snapshotVersion,
              feedbackVersion: fin.feedbackVersion,
              label: `${dateLabel} · Reviewed (r${fin.snapshotVersion})`,
              strategy: ext.strategy,
              schemaRevisionId: ext.schemaRevisions[0]?.schemaRevisionId ?? null,
              currentSource: ext.currentSource,
              createdAt: fin.createdAt,
            })
          }
        }
        if (shownExtractionId) {
          const summary = await readDurableHistorySummary(shownExtractionId, controller.signal).catch(() => null)
          if (!controller.signal.aborted && summary && summary.snapshots.length > 1) {
            for (const snap of [...summary.snapshots].reverse()) {
              const key = targetKeyFor(shownExtractionId, { snapshotVersion: snap.version, feedbackVersion: 0 })
              if (!options.some((o) => o.key === key)) {
                options.push({
                  key,
                  extractionId: shownExtractionId,
                  snapshotVersion: snap.version,
                  label: `Current run · snapshot ${snap.version}`,
                })
              }
            }
          }
        }
        if (!controller.signal.aborted) {
          setLoadedCatalog({ key: historyKey, targets: options, revisions: revSummaries, error: null })
        }
      },
      (cause) => {
        if (!controller.signal.aborted) {
          setLoadedCatalog({
            key: historyKey,
            targets: [],
            revisions: [],
            error: cause instanceof Error ? cause.message : 'Could not load document runs.',
          })
        }
      },
    )
    return () => controller.abort()
  }, [historyKey, projectContextId, sourceDocumentId, extractionSchemaId, shownExtractionId])

  const targets = useMemo<readonly CompareTargetOption[]>(() => {
    if (preloadedTargets) return preloadedTargets
    if (historyKey && loadedCatalog?.key === historyKey) return loadedCatalog.targets
    return []
  }, [preloadedTargets, historyKey, loadedCatalog])

  const revisionSummaries = useMemo<readonly SchemaRevisionSummary[]>(() => {
    if (preloadedRevisionSummaries) return preloadedRevisionSummaries
    if (historyKey && loadedCatalog?.key === historyKey) return loadedCatalog.revisions
    return []
  }, [preloadedRevisionSummaries, historyKey, loadedCatalog])

  const fallbackShownKey = shownExtractionId ? targetKeyFor(shownExtractionId, shownCut) : null
  const requestedBaselineExt = request?.baselineExtractionId
  const defaultTargetKey =
    request?.targetKey ??
    (request?.targetExtractionId ? targetKeyFor(request.targetExtractionId, request.targetCut) : null) ??
    (fallbackShownKey &&
    (!requestedBaselineExt || fallbackShownKey !== targetKeyFor(requestedBaselineExt, request?.baselineCut))
      ? fallbackShownKey
      : null) ??
    targets.find((t) => !requestedBaselineExt || t.extractionId !== requestedBaselineExt)?.key ??
    targets[0]?.key ??
    ''

  const defaultBaselineKey =
    request?.baselineKey ??
    (request?.baselineExtractionId ? targetKeyFor(request.baselineExtractionId, request.baselineCut) : null) ??
    targets.find((t) => t.key !== defaultTargetKey)?.key ??
    defaultTargetKey

  const [baselineKeyState, setBaselineKeyState] = useState<string>(defaultBaselineKey)
  const [targetKeyState, setTargetKeyState] = useState<string>(defaultTargetKey)

  const [seenRequestKeys, setSeenRequestKeys] = useState<string>(`${defaultBaselineKey}|${defaultTargetKey}`)
  const incomingKeys = `${request?.baselineKey ?? request?.baselineExtractionId ?? ''}|${request?.targetKey ?? request?.targetExtractionId ?? ''}`
  if (request && incomingKeys !== '|' && incomingKeys !== seenRequestKeys) {
    setSeenRequestKeys(incomingKeys)
    setBaselineKeyState(defaultBaselineKey)
    setTargetKeyState(defaultTargetKey)
  }

  const baselineOption = targets.find((t) => t.key === baselineKeyState) ?? targets.find((t) => t.key === defaultBaselineKey) ?? targets[1] ?? targets[0] ?? null
  const targetOption = targets.find((t) => t.key === targetKeyState) ?? targets.find((t) => t.key === defaultTargetKey) ?? targets[0] ?? null

  const pageFetchKey =
    mode === 'runs' && baselineOption && targetOption && !preloadedPages
      ? `${baselineOption.key}::${targetOption.key}`
      : null

  const [fetchedPages, setFetchedPages] = useState<{
    key: string
    baselinePage: DurablePage | null
    targetPage: DurablePage | null
    baselineSchema: SchemaRevision | null
    targetSchema: SchemaRevision | null
    error: string | null
  } | null>(null)

  useEffect(() => {
    if (!pageFetchKey || !baselineOption || !targetOption) return
    const controller = new AbortController()
    const loadPage = (opt: CompareTargetOption) =>
      readValues(
        opt.extractionId,
        opt.snapshotVersion !== undefined
          ? {
              snapshotVersion: opt.snapshotVersion,
              ...(opt.feedbackVersion !== undefined ? { feedbackVersion: opt.feedbackVersion } : {}),
            }
          : {},
        controller.signal,
      )
    const loadRev = async (schemaId: string | null | undefined, revId: string | null | undefined): Promise<SchemaRevision | null> => {
      if (!schemaId || !revId) return null
      const pre = preloadedRevisions?.get(revId)
      if (pre) return pre
      const cached = getCachedSchemaRevision(projectContextId, schemaId, revId)
      if (cached) return cached
      const rev = await getSchemaRevision(projectContextId, schemaId, revId, controller.signal).catch(() => null)
      if (rev) cacheSchemaRevision(projectContextId, rev)
      return rev
    }

    void Promise.all([loadPage(baselineOption), loadPage(targetOption)]).then(
      async ([bPage, tPage]) => {
        if (controller.signal.aborted) return
        const bRevId = bPage.schemaRevisionId
        const tRevId = tPage.schemaRevisionId
        const bSchemaId = bPage.schemaRevisions?.find((r) => r.schemaRevisionId === bRevId)?.extractionSchemaId ?? extractionSchemaId
        const tSchemaId = tPage.schemaRevisions?.find((r) => r.schemaRevisionId === tRevId)?.extractionSchemaId ?? extractionSchemaId
        const [bRev, tRev] = await Promise.all([loadRev(bSchemaId, bRevId), loadRev(tSchemaId, tRevId)])
        if (!controller.signal.aborted) {
          setFetchedPages({
            key: pageFetchKey,
            baselinePage: bPage,
            targetPage: tPage,
            baselineSchema: bRev,
            targetSchema: tRev,
            error: null,
          })
        }
      },
      (cause) => {
        if (!controller.signal.aborted) {
          setFetchedPages({
            key: pageFetchKey,
            baselinePage: null,
            targetPage: null,
            baselineSchema: null,
            targetSchema: null,
            error: cause instanceof Error ? cause.message : 'Could not load Extraction results to compare.',
          })
        }
      },
    )

    return () => controller.abort()
  }, [pageFetchKey, baselineOption, targetOption, projectContextId, extractionSchemaId, preloadedRevisions])

  const activeFetched = pageFetchKey && fetchedPages?.key === pageFetchKey ? fetchedPages : null
  const baselinePage = (baselineOption && preloadedPages?.get(baselineOption.key)) ?? activeFetched?.baselinePage ?? null
  const targetPage = (targetOption && preloadedPages?.get(targetOption.key)) ?? activeFetched?.targetPage ?? null
  const baselineSchema =
    (baselinePage && preloadedRevisions?.get(baselinePage.schemaRevisionId)) ?? activeFetched?.baselineSchema ?? null
  const targetSchema =
    (targetPage && preloadedRevisions?.get(targetPage.schemaRevisionId)) ?? activeFetched?.targetSchema ?? null

  const loadingRuns = Boolean(historyKey && loadedCatalog?.key !== historyKey) || Boolean(pageFetchKey && !activeFetched)
  const runsError = (historyKey && loadedCatalog?.key === historyKey ? loadedCatalog.error : null) ?? activeFetched?.error ?? null

  const strategy: 'ARTICLE' | 'CATALOG' =
    targetOption?.strategy ??
    baselineOption?.strategy ??
    (targetSchema?.recordScope === 'records' || baselineSchema?.recordScope === 'records' ? 'CATALOG' : 'ARTICLE')

  const diff = useMemo(() => {
    if (!baselinePage || !targetPage) return null
    return diffExtractionResults({
      baselinePage,
      targetPage,
      baselineSchema,
      targetSchema,
      strategy,
      basis,
    })
  }, [baselinePage, targetPage, baselineSchema, targetSchema, strategy, basis])

  const handleEvidence = (link: ReviewEvidenceLink, side: 'baseline' | 'target') => {
    if (!onSelectEvidence) return
    if (layout === 'wide') setLayout('rail')
    const opt = side === 'baseline' ? baselineOption : targetOption
    onSelectEvidence(
      link.evidenceAnchorId,
      link.occurrenceIds,
      link,
      opt
        ? {
            extractionId: opt.extractionId,
            currentSource: opt.currentSource,
          }
        : undefined,
    )
  }

  useEffect(() => {
    if (!onCompareChange) return
    let nextCompare: DocumentCompareRoute | null = null
    if (mode === 'template') {
      const fromRevisionId =
        templatePair?.fromRevisionId ??
        request?.fromRevisionId ??
        baselineSchema?.schemaRevisionId ??
        baselineOption?.schemaRevisionId ??
        null
      const toRevisionId =
        templatePair?.toRevisionId ??
        request?.toRevisionId ??
        currentSchema?.schemaRevisionId ??
        targetSchema?.schemaRevisionId ??
        targetOption?.schemaRevisionId ??
        null
      if (fromRevisionId && toRevisionId) {
        nextCompare = { mode: 'template', fromRevisionId, toRevisionId }
      }
    } else if (baselineOption && targetOption) {
      const baselineCut =
        baselineOption.snapshotVersion !== undefined && baselineOption.feedbackVersion !== undefined
          ? { snapshotVersion: baselineOption.snapshotVersion, feedbackVersion: baselineOption.feedbackVersion }
          : undefined
      const targetCut =
        targetOption.snapshotVersion !== undefined && targetOption.feedbackVersion !== undefined
          ? { snapshotVersion: targetOption.snapshotVersion, feedbackVersion: targetOption.feedbackVersion }
          : undefined
      nextCompare = {
        mode: 'runs',
        baselineExtractionId: baselineOption.extractionId,
        targetExtractionId: targetOption.extractionId,
        ...(baselineCut ? { baselineCut } : {}),
        ...(targetCut ? { targetCut } : {}),
      }
    }
    if (!nextCompare) return
    const serialized = JSON.stringify(nextCompare)
    if (serialized === lastEmittedCompareRef.current) return
    lastEmittedCompareRef.current = serialized
    onCompareChange(nextCompare)
  }, [
    mode,
    onCompareChange,
    templatePair,
    request?.fromRevisionId,
    request?.toRevisionId,
    baselineSchema?.schemaRevisionId,
    targetSchema?.schemaRevisionId,
    baselineOption,
    targetOption,
    currentSchema?.schemaRevisionId,
  ])

  const swapRuns = () => {
    if (!baselineOption || !targetOption) return
    setBaselineKeyState(targetOption.key)
    setTargetKeyState(baselineOption.key)
  }

  const toggleRow = (key: string) => {
    setExpandedRows((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const focusFieldId = request?.focusFieldId ?? null

  const summarySentence = useMemo(() => {
    if (!diff) return ''
    const changedTotal = diff.stats.total - diff.stats.unchanged
    const parts: string[] = [
      changedTotal === 0
        ? 'No differences'
        : `${changedTotal} of ${diff.stats.total} field${diff.stats.total === 1 ? '' : 's'} changed`,
    ]
    if (diff.stats.newlyFound > 0) parts.push(`${diff.stats.newlyFound} newly found`)
    if (diff.stats.lost > 0) parts.push(`${diff.stats.lost} lost`)
    if (strategy === 'CATALOG') {
      parts.push(
        `${diff.stats.recordsMatched} matched record${diff.stats.recordsMatched === 1 ? '' : 's'}${
          diff.stats.recordsOnlyTarget > 0 ? `, ${diff.stats.recordsOnlyTarget} new` : ''
        }${diff.stats.recordsOnlyBaseline > 0 ? `, ${diff.stats.recordsOnlyBaseline} earlier only` : ''}`,
      )
    }
    return parts.join(' · ')
  }, [diff, strategy])

  const filterOptions: Array<{ value: CompareFilter; label: string; count: number }> = diff
    ? [
        { value: 'changed', label: 'Changed', count: diff.stats.total - diff.stats.unchanged },
        { value: 'all', label: 'All', count: diff.stats.total },
      ]
    : []

  // Document-level fields read as one more group, ahead of the records.
  const documentGroup: ComparedRecordGroup | null =
    diff && diff.documentRows.length > 0
      ? {
          key: 'document-fields',
          label: 'Document-level fields',
          alignment: 'matched',
          matchReason: 'document',
          rows: diff.documentRows,
          changedCount: diff.documentRows.filter((r) => r.status !== 'unchanged').length,
        }
      : null
  const visibleGroups = diff
    ? [...(documentGroup ? [documentGroup] : []), ...diff.records]
        .map((group) => ({ group, rows: filterComparedRows(group.rows, filter) }))
        .filter((entry) => entry.rows.length > 0)
    : []
  const templateChanges = diff?.schemaDiff && !diff.schemaDiff.sameDefinition ? diff.schemaDiff : null

  const renderGroupHeading = (group: ComparedRecordGroup) =>
    (strategy === 'CATALOG' || group.alignment !== 'matched') && (
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
        <h3 className="m-0 min-w-0 text-secondary font-semibold text-ink [overflow-wrap:anywhere]">{group.label}</h3>
        {group.alignment === 'only-in-baseline' && (
          <span className="text-compact text-ink-faint">· only in earlier run</span>
        )}
        {group.alignment === 'only-in-target' && (
          <span className="text-compact text-ink-faint">· only in later run</span>
        )}
        {group.matchReason === 'recordIdentity' && (
          <span className="text-compact text-ink-faint">· matched by record identifier</span>
        )}
      </div>
    )

  const renderRowRail = (row: ComparedFieldRow) => {
    const expanded = expandedRows.has(row.key)
    const badge = statusBadge(row)
    const deltaDetail = templateDeltaDetail(row)
    const baselineLink = row.baseline.primaryLink
    const targetLink = row.target.primaryLink
    const primarySource = targetLink ?? baselineLink
    const primarySide: 'baseline' | 'target' = targetLink ? 'target' : 'baseline'
    const earlierShown = showsEarlierReading(row)
    const laterShown = row.status !== 'removed' && row.status !== 'lost'
    const reviewTarget =
      onReviewField && targetOption && row.target.valueId
        ? {
            extractionId: targetOption.extractionId,
            valueId: row.target.valueId,
            cut:
              targetOption.snapshotVersion !== undefined && targetOption.feedbackVersion !== undefined
                ? { snapshotVersion: targetOption.snapshotVersion, feedbackVersion: targetOption.feedbackVersion }
                : undefined,
          }
        : onReviewField && baselineOption && row.baseline.valueId
          ? {
              extractionId: baselineOption.extractionId,
              valueId: row.baseline.valueId,
              cut:
                baselineOption.snapshotVersion !== undefined && baselineOption.feedbackVersion !== undefined
                  ? { snapshotVersion: baselineOption.snapshotVersion, feedbackVersion: baselineOption.feedbackVersion }
                  : undefined,
            }
          : null

    const highlighted = expanded || focusFieldId === row.fieldId

    return (
      <div
        key={row.key}
        className={`rounded-r-md px-2.5 py-3 transition-colors ${railAccentClass(row, highlighted)}`}
      >
        <div className="flex items-start gap-3">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => toggleRow(row.key)}
            className="min-w-0 flex-1 cursor-pointer rounded-sm text-left outline-none"
          >
            <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-compact text-ink-faint">
              <span className="min-w-0 font-medium text-ink-muted first-letter:uppercase [overflow-wrap:anywhere]">
                {row.displayName}
              </span>
              {badge && (
                <span
                  className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium leading-none ${badge.className}`}
                >
                  {badge.label}
                </span>
              )}
              {row.itemSummary && <span>· {row.itemSummary}</span>}
            </span>

            {earlierShown && (
              <span className="mt-1 flex items-baseline gap-1.5 rounded bg-danger-soft/35 px-1.5 py-0.5 text-secondary text-ink-muted [overflow-wrap:anywhere]">
                <span aria-hidden="true" className="shrink-0 select-none font-mono text-compact text-danger">
                  −
                </span>
                <span className="min-w-0 flex-1">
                  <span className="sr-only">Earlier: </span>
                  <DiffRemovedText
                    segments={row.status === 'changed' ? row.inlineSegments : null}
                    fallback={row.baseline.activeText}
                    strike={row.baseline.present}
                  />
                </span>
              </span>
            )}

            {laterShown &&
              (row.status === 'unchanged' ? (
                <span className={`mt-0.5 block text-content [overflow-wrap:anywhere] ${laterReadingTone(row)}`}>
                  {row.target.activeText}
                </span>
              ) : (
                <span
                  className={`flex items-baseline gap-1.5 rounded bg-green-soft/45 px-1.5 py-0.5 text-content [overflow-wrap:anywhere] ${
                    earlierShown ? 'mt-0.5' : 'mt-1'
                  } ${laterReadingTone(row)}`}
                >
                  <span aria-hidden="true" className="shrink-0 select-none font-mono text-compact text-green">
                    +
                  </span>
                  <span className="min-w-0 flex-1">
                    {earlierShown && <span className="sr-only">Later: </span>}
                    {row.status === 'changed' ? (
                      <DiffInsertedText segments={row.inlineSegments} fallback={row.target.activeText} />
                    ) : (
                      row.target.activeText
                    )}
                  </span>
                </span>
              ))}
          </button>

          {primarySource && onSelectEvidence && (
            <button
              type="button"
              onClick={() => handleEvidence(primarySource, primarySide)}
              aria-label={`Highlight ${row.displayName} evidence in document`}
              className={SOURCE_BUTTON}
            >
              <EvidenceGlyph />
              Source
            </button>
          )}
        </div>

        {expanded && (
          <div className="mt-2 space-y-1 text-compact leading-relaxed text-ink-muted">
            {deltaDetail && <p className="m-0 [overflow-wrap:anywhere]">{deltaDetail}</p>}
            <p className="m-0">
              Earlier: {quietDecisionWords(row.baseline)}
              {baselineLink && onSelectEvidence && (
                <>
                  {' · '}
                  <QuietAction onClick={() => handleEvidence(baselineLink, 'baseline')}>Earlier source</QuietAction>
                </>
              )}
            </p>
            <p className="m-0">
              Later: {quietDecisionWords(row.target)}
              {targetLink && onSelectEvidence && (
                <>
                  {' · '}
                  <QuietAction onClick={() => handleEvidence(targetLink, 'target')}>Later source</QuietAction>
                </>
              )}
            </p>
            {baselineLink && targetLink && (
              <p className="m-0 text-ink-faint">
                {row.sameEvidenceAnchor ? 'Both runs cite the same passage.' : 'Runs cite different passages.'}
              </p>
            )}
            {reviewTarget && onReviewField && (
              <p className="m-0 pt-0.5">
                <QuietAction
                  tone="accent"
                  onClick={() => onReviewField(reviewTarget.extractionId, reviewTarget.valueId, reviewTarget.cut)}
                >
                  Review in Results
                </QuietAction>
              </p>
            )}
          </div>
        )}
      </div>
    )
  }

  const renderRailGroup = (group: ComparedRecordGroup, rows: ComparedFieldRow[]) => (
    <section key={group.key}>
      {renderGroupHeading(group)}
      <div className="divide-y divide-line/60">{rows.map(renderRowRail)}</div>
    </section>
  )

  /** Under a reading in the wide table: its review status where that says something, and the way to its passage. */
  const renderSideMeta = (row: ComparedFieldRow, side: ComparedSide, which: 'earlier' | 'later') => {
    const decision = informativeDecision(side)
    const link = side.primaryLink
    if (!decision && !(link && onSelectEvidence)) return null
    return (
      <span className="mt-1 flex flex-wrap items-center gap-x-2.5 text-compact text-ink-faint">
        {decision && <span>{decision}</span>}
        {link && onSelectEvidence && (
          <button
            type="button"
            onClick={() => handleEvidence(link, which === 'earlier' ? 'baseline' : 'target')}
            aria-label={`Highlight ${which} ${row.displayName} evidence in document`}
            className={SOURCE_BUTTON}
          >
            <EvidenceGlyph />
            Source
          </button>
        )}
      </span>
    )
  }

  const renderWideTableGroup = (group: ComparedRecordGroup, filteredRows: ComparedFieldRow[]) => (
    <section key={group.key}>
      {renderGroupHeading(group)}
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={`${tableCaptionId}-${group.key}`}
        className="overflow-x-auto rounded-card border border-line bg-surface"
      >
        <table className="w-full min-w-[40rem] border-collapse text-left text-content">
          <caption id={`${tableCaptionId}-${group.key}`} className="sr-only">
            {group.label} comparison between {baselineOption?.label ?? 'Earlier'} and {targetOption?.label ?? 'Later'}
          </caption>
          <thead>
            <tr className="border-b border-line text-compact font-semibold text-ink-muted">
              <th scope="col" className="w-[24%] px-4 py-2.5 font-semibold">Field</th>
              <th scope="col" className="w-[38%] px-4 py-2.5 font-semibold">
                Earlier · {baselineOption?.label ?? 'Run A'}
              </th>
              <th scope="col" className="w-[38%] px-4 py-2.5 font-semibold">
                Later · {targetOption?.label ?? 'Run B'}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {filteredRows.map((row) => {
              const badge = statusBadge(row)
              const deltaDetail = templateDeltaDetail(row)
              const earlierTinted =
                row.status === 'changed' || row.status === 'removed' || row.status === 'lost'
              const laterTinted =
                row.status === 'changed' || row.status === 'added' || row.status === 'newly-found'
              const earlierStruck = row.baseline.present && showsEarlierReading(row)
              return (
                <tr key={row.key} className={focusFieldId === row.fieldId ? 'bg-accent-ghost/55' : undefined}>
                  <th scope="row" className="min-w-0 px-4 py-3.5 align-top font-normal">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-secondary font-medium text-ink-muted first-letter:uppercase [overflow-wrap:anywhere]">
                        {row.displayName}
                      </span>
                      {badge && (
                        <span
                          className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium leading-none ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      )}
                    </div>
                    {deltaDetail && (
                      <span className="mt-0.5 block text-compact text-ink-faint [overflow-wrap:anywhere]">
                        {deltaDetail}
                      </span>
                    )}
                    {row.itemSummary && (
                      <span className="mt-0.5 block text-compact text-ink-faint">{row.itemSummary}</span>
                    )}
                  </th>
                  <td
                    className={`min-w-0 px-4 py-3.5 align-top ${
                      earlierTinted ? 'bg-danger-soft/20' : ''
                    }`}
                  >
                    {earlierStruck ? (
                      <div className="text-ink-muted [overflow-wrap:anywhere]">
                        <DiffRemovedText
                          segments={row.status === 'changed' ? row.inlineSegments : null}
                          fallback={row.baseline.activeText}
                          strike
                        />
                      </div>
                    ) : (
                      <span
                        className={`block [overflow-wrap:anywhere] ${
                          row.baseline.present ? 'text-ink-muted' : 'text-ink-faint'
                        }`}
                      >
                        {row.baseline.activeText}
                      </span>
                    )}
                    {renderSideMeta(row, row.baseline, 'earlier')}
                  </td>
                  <td
                    className={`min-w-0 px-4 py-3.5 align-top ${
                      laterTinted ? 'bg-green-soft/25' : ''
                    }`}
                  >
                    <span className={`block [overflow-wrap:anywhere] ${laterReadingTone(row)}`}>
                      {row.status === 'changed' ? (
                        <DiffInsertedText segments={row.inlineSegments} fallback={row.target.activeText} />
                      ) : (
                        row.target.activeText
                      )}
                    </span>
                    {renderSideMeta(row, row.target, 'later')}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )

  const portalledToRailHeader = layout === 'rail' && Boolean(headerSlot)
  const headerControls = (
    <>
      <QuietChoice
        label="Compare mode"
        value={mode}
        onChange={setMode}
        options={[
          { value: 'runs', label: 'Results' },
          { value: 'template', label: 'Template' },
        ]}
      />
      <Button
        size="sm"
        variant="ghost"
        onClick={() => setLayout(layout === 'wide' ? 'rail' : 'wide')}
      >
        {layout === 'wide' ? <DockToRailGlyph /> : <ExpandGlyph />}
        {layout === 'wide' ? 'Dock to rail' : 'Expand'}
      </Button>
    </>
  )

  const bodyContent = (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {portalledToRailHeader && headerSlot && createPortal(headerControls, headerSlot)}
      {!portalledToRailHeader && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line px-5 py-2">
          <div className="min-w-0">
            {layout === 'wide' ? (
              <h1 id={headingId} className="m-0 truncate text-content font-semibold text-ink" title={sourceDocumentName}>
                Compare · {sourceDocumentName}
              </h1>
            ) : (
              <h3 id={headingId} className="m-0 truncate text-content font-semibold text-ink" title={sourceDocumentName}>
                Compare
              </h3>
            )}
          </div>
          <div className="-mr-3 flex shrink-0 flex-wrap items-center gap-x-2">
            {headerControls}
            {onClose && (
              <Button size="sm" variant="ghost" onClick={onClose}>
                Close
              </Button>
            )}
          </div>
        </div>
      )}

      {mode === 'template' ? (
        <div className="min-h-0 flex-1">
          <SchemaRevisionDiffView
            embedded
            layout={layout}
            projectContextId={projectContextId}
            extractionSchemaId={extractionSchemaId}
            revisions={revisionSummaries}
            initialFromRevisionId={request?.fromRevisionId ?? baselineSchema?.schemaRevisionId ?? baselineOption?.schemaRevisionId}
            initialToRevisionId={request?.toRevisionId ?? currentSchema?.schemaRevisionId ?? targetSchema?.schemaRevisionId ?? targetOption?.schemaRevisionId}
            currentRevision={currentSchema}
            preloadedRevisions={preloadedRevisions}
            onRevisionsChange={(fromRevisionId, toRevisionId) =>
              setTemplatePair((current) =>
                current && current.fromRevisionId === fromRevisionId && current.toRevisionId === toRevisionId
                  ? current
                  : { fromRevisionId, toRevisionId },
              )
            }
          />
        </div>
      ) : (
        <div className="scrollbar-subtle min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className={layout === 'wide' ? 'mx-auto max-w-5xl px-8 py-7' : 'px-5 py-5'}>
            {targets.length > 0 && (
              <EarlierLaterPicker
                earlier={baselineOption?.key ?? ''}
                later={targetOption?.key ?? ''}
                options={targets.map((opt) => ({ value: opt.key, label: opt.label }))}
                onEarlier={setBaselineKeyState}
                onLater={setTargetKeyState}
                onSwap={swapRuns}
                swapLabel="Swap earlier and later runs"
              />
            )}

            {diff && (
              <p className="mt-5 mb-0 text-secondary leading-relaxed text-ink-muted [overflow-wrap:anywhere]">
                {summarySentence}
                {templateChanges && (
                  <>
                    {' · '}
                    <QuietAction
                      aria-expanded={templateExpanded}
                      onClick={() => setTemplateExpanded((open) => !open)}
                    >
                      {templateExpanded ? 'Hide template changes' : 'See template changes'}
                    </QuietAction>
                  </>
                )}
                {onOpenTarget && targetOption && (
                  <>
                    {' · '}
                    <QuietAction
                      tone="accent"
                      onClick={() =>
                        onOpenTarget(
                          targetOption.extractionId,
                          targetOption.snapshotVersion !== undefined && targetOption.feedbackVersion !== undefined
                            ? { snapshotVersion: targetOption.snapshotVersion, feedbackVersion: targetOption.feedbackVersion }
                            : undefined,
                        )
                      }
                    >
                      Open in Results
                    </QuietAction>
                  </>
                )}
              </p>
            )}

            {templateExpanded && templateChanges && (
              <div className="mt-4 border-l border-line pl-4">
                <SchemaRevisionDiffBody diff={templateChanges} filter="changed" compact />
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
              <QuietChoice
                label="Comparison basis"
                value={basis}
                onChange={setBasis}
                options={[
                  { value: 'model', label: 'Extracted' },
                  { value: 'reviewed', label: 'With your edits' },
                ]}
              />
              {diff && (
                <QuietChoice
                  label="Filter compared fields"
                  value={filter}
                  onChange={setFilter}
                  options={filterOptions}
                />
              )}
            </div>

            <div className={`mt-5 ${layout === 'wide' ? 'space-y-9' : 'space-y-6'}`}>
              {loadingRuns && (
                <div className="py-8">
                  <Spinner label="Loading runs to compare…" />
                </div>
              )}
              {runsError && (
                <p role="alert" className="m-0 text-compact text-danger [overflow-wrap:anywhere]">
                  {runsError}
                </p>
              )}
              {!loadingRuns && !runsError && targets.length < 2 && !diff && (
                <QuietNote title="Need two runs or snapshots to compare">
                  Run extraction again or switch to Template to compare saved template revisions.
                </QuietNote>
              )}
              {!loadingRuns && !runsError && diff && (
                <>
                  {visibleGroups.map(({ group, rows }) =>
                    layout === 'wide' ? renderWideTableGroup(group, rows) : renderRailGroup(group, rows),
                  )}
                  {visibleGroups.length === 0 && (
                    <QuietNote title="No matching fields">
                      Switch to All to see unchanged fields across both runs.
                    </QuietNote>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )

  if (layout === 'wide') {
    return (
      <ModalDialog
        labelledBy={headingId}
        onDismiss={() => setLayout('rail')}
        className="m-auto flex h-[min(88vh,860px)] w-[min(94vw,1180px)] flex-col overflow-hidden overscroll-contain rounded-card border border-line bg-surface text-ink shadow-float backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-ink/35"
      >
        {bodyContent}
      </ModalDialog>
    )
  }

  return bodyContent
}
