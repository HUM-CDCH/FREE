import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DurablePage } from 'extraction/durable-types'
import { fallbackSchemaDefinitionDtoSchema } from '../shared/batchCompare.contract'
import { formatSchemaFieldPath } from '../shared/schemaChanges'
import type { SchemaRevision, SchemaRevisionSummary } from '../shared/schemaRevision.contract'
import type { DocumentCompareRoute } from './projectNavigation'
import { ApiRequestError } from './api'
import { cacheImmutableCut, getCachedImmutableCut } from './comparePageCache'
import { useDurableApi } from './durableApi'
import type { ReviewEvidenceLink } from './durableRailModel'
import type { SavedReviewCut } from './durableReviewLinks'
import {
  collectReferencedRevisionIds,
  diffExtractionResults,
  filterComparedRows,
  type CompareFilter,
  type ComparedCompositeEntry,
  type ComparedDisagreementPlace,
  type ComparedFieldRow,
  type ComparedRecordGroup,
  type ComparedSide,
  type ComparisonBasis,
  type ExtractionResultDiff,
  type SchemaDefinitionLike,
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
import { ModalDialog, Spinner, Button } from './ui'
import { DockToRailGlyph, DownloadGlyph, EvidenceGlyph, ExpandGlyph } from './ui/icons'
import CompareExportDialog, { type CompareExportScope } from './CompareExportDialog'
import type { CompareExportFormat } from './compareExport'

export type CompareTargetOption = {
  key: string
  extractionId: string
  snapshotVersion?: number
  feedbackVersion?: number
  label: string
  strategy?: 'ARTICLE' | 'CATALOG'
  schemaRevisionId?: string | null
  sourceRevisionId?: string
  sourceRevisionNumber?: number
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
  basis?: ComparisonBasis
  fromRevisionId?: string
  toRevisionId?: string
  fromSchemaId?: string
  toSchemaId?: string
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
  onReviewField?: (extractionId: string, valueId: string, cut?: SavedReviewCut, minCut?: SavedReviewCut) => void
  onClose?: () => void
  /** Preloaded fixtures for unit tests. */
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
  if (row.status === 'unreadable') return { label: 'Not read', className: 'bg-surface-muted text-ink-faint' }
  if (row.status === 'added') return { label: 'New field', className: 'bg-green-soft text-green' }
  if (row.status === 'newly-found') return { label: 'Found', className: 'bg-green-soft text-green' }
  if (row.status === 'removed') return { label: 'Removed from template', className: 'bg-danger-soft text-danger' }
  if (row.status === 'lost') return { label: 'Not found', className: 'bg-danger-soft text-danger' }
  if (row.cause === 'unknown') {
    return { label: 'Template relation unavailable', className: 'bg-surface-muted text-ink-faint' }
  }
  if (row.cause === 'template-edited') {
    const change = row.schemaChange
    const label =
      row.fieldRelation === 'same-definition'
        ? 'Template changed'
        : change?.before && change?.after && change.before.name !== change.after.name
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

/**
 * R9-1: Block unpublished extraction cuts (`snapshotVersion === 0`) from Document Compare so in-progress
 * runs without a published snapshot never produce false `lost` value diffs, while preserving the completed
 * empty Catalog exception.
 */
function isUnpublishedComparePage(
  page: DurablePage,
  sideStrategy: 'ARTICLE' | 'CATALOG' | null | undefined,
  sideSchema: SchemaRevision | null | undefined,
): boolean {
  if (page.snapshotVersion > 0) return false
  const isCatalog = sideStrategy === 'CATALOG' || sideSchema?.recordScope === 'records'
  if (isCatalog && page.status === 'COMPLETED') return false
  return true
}

function templateDeltaDetail(row: ComparedFieldRow): string | null {
  const notes: string[] = []
  const change = row.schemaChange
  if (change && change.kind === 'modified' && change.before && change.after) {
    if (change.before.name !== change.after.name) {
      notes.push(`Renamed ${change.before.name} → ${change.after.name}`)
    }
    if (change.before.type !== change.after.type || change.before.itemType !== change.after.itemType) {
      notes.push(`Type ${change.before.type} → ${change.after.type}`)
    }
    if ((change.before.description ?? '') !== (change.after.description ?? '')) {
      notes.push('Instructions edited')
    }
    if (change.details.includes('uniqueItems')) {
      notes.push(change.after.uniqueItems ? 'Unique Article items' : 'Keep repeated Article items')
    }
    if (change.details.includes('recordIdentity')) {
      notes.push(change.after.recordIdentity ? 'Marked as record identifier' : 'No longer record identifier')
    }
  }
  // R9-4 + R10-6: Display descendant field changes with their qualified paths without attributing
  // them to the parent, and require `details.includes('renamed')` for nested rename wording so
  // a parent rename + nested note edit is never mislabeled as a child rename.
  for (const child of row.fieldChanges) {
    if (child.parentId === null || child === change) continue
    const beforePath = child.beforePath?.length
      ? formatSchemaFieldPath(child.beforePath)
      : (child.before?.name ?? '')
    const afterPath = child.afterPath?.length
      ? formatSchemaFieldPath(child.afterPath)
      : (child.after?.name ?? '')
    if (child.kind === 'modified' && child.details.includes('renamed') && beforePath && afterPath) {
      notes.push(`Nested rename ${beforePath} → ${afterPath}`)
    } else if (child.kind === 'added' && afterPath) {
      notes.push(`Nested field added: ${afterPath}`)
    } else if (child.kind === 'removed' && beforePath) {
      notes.push(`Nested field removed: ${beforePath}`)
    } else if (afterPath || beforePath) {
      const detailSuffix = child.details.length > 0 ? ` (${child.details.join(', ')})` : ''
      notes.push(`Nested field changed: ${afterPath || beforePath}${detailSuffix}`)
    }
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

/** For changed composites, show the changed entries rather than striking a shared list. */
function compositeReading(row: ComparedFieldRow, side: 'baseline' | 'target') {
  if (row.status !== 'changed' || !row.compositeEntries?.some((entry) => entry.status !== 'unchanged')) {
    return null
  }
  const earlier = side === 'baseline'
  const entries = row.compositeEntries.filter((entry) =>
    entry.status === 'changed' || entry.status === (earlier ? 'removed' : 'added'),
  )
  if (!entries.length) return <span className="text-ink-muted">{earlier ? 'No removals' : 'No additions'}</span>
  return entries.map((entry) => (
    <span key={entry.key} className="block">
      {earlier ? (
        <DiffRemovedText segments={entry.inlineSegments} fallback={entry.baselineText ?? ''} />
      ) : entry.status === 'added' ? (
        <ins className="text-green no-underline">{entry.targetText}</ins>
      ) : (
        <DiffInsertedText segments={entry.inlineSegments} fallback={entry.targetText ?? ''} />
      )}
    </span>
  ))
}

function compareUnchangedItemCount(row: ComparedFieldRow): string | null {
  if (row.status !== 'changed' || !row.itemSummary) return null
  const count = row.compositeEntries?.filter((entry) => entry.status === 'unchanged').length ?? 0
  return count > 0 ? `${count} unchanged ${count === 1 ? 'item' : 'items'}` : null
}

function cutForOption(
  opt: CompareTargetOption | null | undefined,
  loadedPage: DurablePage | null | undefined,
): SavedReviewCut | undefined {
  if (!opt || opt.snapshotVersion === undefined) return undefined
  const feedbackVersion = opt.feedbackVersion ?? loadedPage?.feedbackVersion
  if (feedbackVersion === undefined) return undefined
  return { snapshotVersion: opt.snapshotVersion, feedbackVersion }
}

function targetKeyFor(extractionId: string, cut?: SavedReviewCut | null): string {
  return cut ? `${extractionId}@s${cut.snapshotVersion}:f${cut.feedbackVersion}` : extractionId
}

function parseSnapshotOnlyKey(key?: string | null): { extractionId: string; snapshotVersion: number } | null {
  if (!key) return null
  const match = /^(.+)@s(\d+):latest$/.exec(key)
  if (!match) return null
  const snapshotVersion = Number(match[2])
  if (!Number.isInteger(snapshotVersion) || snapshotVersion < 0) return null
  return { extractionId: match[1]!, snapshotVersion }
}

type PinnedRunRef = {
  extId: string
  cut?: SavedReviewCut
  snapshotOnlyVersion?: number
  rawKey?: string
}

function pinnedRefFromRequest(extId?: string, cut?: SavedReviewCut, rawKey?: string): PinnedRunRef | undefined {
  const snapOnly = parseSnapshotOnlyKey(rawKey)
  const resolvedExtId = extId ?? snapOnly?.extractionId
  if (!resolvedExtId) return undefined
  return {
    extId: resolvedExtId,
    ...(cut ? { cut } : {}),
    ...(!cut && snapOnly ? { snapshotOnlyVersion: snapOnly.snapshotVersion } : {}),
    ...(rawKey ? { rawKey } : {}),
  }
}

function pinnedRefFromOption(opt?: CompareTargetOption): PinnedRunRef | undefined {
  if (!opt) return undefined
  if (opt.snapshotVersion !== undefined && opt.feedbackVersion !== undefined) {
    return {
      extId: opt.extractionId,
      cut: { snapshotVersion: opt.snapshotVersion, feedbackVersion: opt.feedbackVersion },
      rawKey: opt.key,
    }
  }
  if (opt.snapshotVersion !== undefined) {
    return {
      extId: opt.extractionId,
      snapshotOnlyVersion: opt.snapshotVersion,
      rawKey: opt.key,
    }
  }
  return { extId: opt.extractionId, rawKey: opt.key }
}

function keyForPinnedRef(ref?: PinnedRunRef): string | null {
  if (!ref) return null
  if (ref.cut) return targetKeyFor(ref.extId, ref.cut)
  if (ref.snapshotOnlyVersion !== undefined) return `${ref.extId}@s${ref.snapshotOnlyVersion}:latest`
  if (ref.rawKey) return ref.rawKey
  return ref.extId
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
  const api = useDurableApi()
  const headingId = useId()
  const tableCaptionId = useId()

  const [internalLayout, setInternalLayout] = useState<'rail' | 'wide'>(request?.layout ?? 'rail')
  const layout = controlledLayout ?? internalLayout
  const setLayout = (next: 'rail' | 'wide') => {
    if (onLayoutChange) onLayoutChange(next)
    else setInternalLayout(next)
  }

  const expandTriggerRef = useRef<HTMLButtonElement>(null)
  const restoreExpandFocus = useRef(false)
  const dockToRail = () => {
    restoreExpandFocus.current = true
    setLayout('rail')
  }
  useEffect(() => {
    if (layout !== 'rail' || !restoreExpandFocus.current) return
    restoreExpandFocus.current = false
    // The old opener unmounts in wide mode; focus the newly mounted rail button.
    expandTriggerRef.current?.focus()
  }, [layout])

  const [mode, setMode] = useState<'runs' | 'template'>(request?.mode ?? 'runs')
  const [basis, setBasis] = useState<ComparisonBasis>(request?.basis ?? 'model')
  const [filter, setFilter] = useState<CompareFilter>('changed')
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [templateExpanded, setTemplateExpanded] = useState(false)
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(() => new Set())
  const [templatePair, setTemplatePair] = useState<{ fromRevisionId: string; toRevisionId: string } | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const exportTriggerRef = useRef<HTMLButtonElement>(null)
  const lastEmittedCompareRef = useRef<string | null>(null)

  const requestSig = request
    ? JSON.stringify([
        request.mode,
        request.baselineKey ?? null,
        request.targetKey ?? null,
        request.baselineExtractionId ?? null,
        request.targetExtractionId ?? null,
        request.baselineCut ?? null,
        request.targetCut ?? null,
        request.basis ?? null,
        request.fromRevisionId ?? null,
        request.toRevisionId ?? null,
        request.fromSchemaId ?? null,
        request.toSchemaId ?? null,
        request.focusFieldId ?? null,
        request.layout ?? null,
      ])
    : null
  const [seenRequestSig, setSeenRequestSig] = useState<string | null>(requestSig)
  if (requestSig !== seenRequestSig) {
    setSeenRequestSig(requestSig)
    if (request?.mode) setMode(request.mode)
    // R13-2: Reset basis to 'model' when an incoming run-comparison request omits `basis` (e.g. Browser Back
    // returning to an Extracted URL), while `requestSig` prevents parent re-renders from clobbering local toggles.
    if (request?.mode === 'runs') setBasis(request.basis ?? 'model')
    else if (request?.basis) setBasis(request.basis)
    if (request?.layout && !controlledLayout) setInternalLayout(request.layout)
  }

  const historyKey = !preloadedTargets && sourceDocumentId ? `${projectContextId}:${sourceDocumentId}` : null
  const [catalogSyncNonce, setCatalogSyncNonce] = useState(0)
  const [loadedCatalog, setLoadedCatalog] = useState<{
    key: string
    targets: CompareTargetOption[]
    failedExtractionIds: ReadonlySet<string>
    knownExtractionIds: ReadonlySet<string>
    truncated: boolean
    revisions: SchemaRevisionSummary[]
    error: string | null
  } | null>(null)
  const [verifiedOutOfWindow, setVerifiedOutOfWindow] = useState<
    ReadonlyMap<
      string,
      | { status: 'valid'; strategy?: 'ARTICLE' | 'CATALOG'; sourceRevisionId?: string }
      | { status: 'failed' | 'foreign' }
      | { status: 'error'; message: string }
    >
  >(() => new Map())

  useEffect(() => {
    if (!historyKey || !api.subscribeSchemaSync) return
    return api.subscribeSchemaSync(projectContextId, (event) => {
      if (
        event.kind === 'focus' ||
        !event.extractionSchemaId ||
        !extractionSchemaId ||
        event.extractionSchemaId === extractionSchemaId
      ) {
        setCatalogSyncNonce((n) => n + 1)
      }
    })
  }, [historyKey, projectContextId, extractionSchemaId, api])

  useEffect(() => {
    if (!historyKey || !sourceDocumentId) return
    const controller = new AbortController()
    void Promise.all([
      api.readDocumentHistory(projectContextId, sourceDocumentId, controller.signal),
      extractionSchemaId
        ? api.listSchemaRevisions(projectContextId, extractionSchemaId, 30, controller.signal).catch(() => [])
        : Promise.resolve([] as SchemaRevisionSummary[]),
    ]).then(
      async ([docHistory, revSummaries]) => {
        if (controller.signal.aborted) return
        const options: CompareTargetOption[] = []
        const failedExtractionIds = new Set<string>()
        const knownExtractionIds = new Set<string>()
        for (const ext of docHistory.extractions) {
          knownExtractionIds.add(ext.extractionId)
          if (ext.status === 'FAILED') {
            failedExtractionIds.add(ext.extractionId)
            continue
          }
          const dateLabel = new Date(ext.createdAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
          const revLabel = ext.schemaRevisions.map((r) => `rev ${r.revisionNumber}`).join(', ')
          options.push({
            key: ext.extractionId,
            extractionId: ext.extractionId,
            label: `${dateLabel}${revLabel ? ` · ${revLabel}` : ''}${ext.batchExtractionId ? ' · Batch Extraction' : ''}`,
            strategy: ext.strategy,
            schemaRevisionId: ext.schemaRevisions[0]?.schemaRevisionId ?? null,
            sourceRevisionNumber: ext.sourceRevisionNumber,
            currentSource: ext.currentSource,
            createdAt: ext.createdAt,
          })
          for (const fin of ext.finalizations) {
            options.push({
              key: targetKeyFor(ext.extractionId, { snapshotVersion: fin.snapshotVersion, feedbackVersion: fin.feedbackVersion }),
              extractionId: ext.extractionId,
              snapshotVersion: fin.snapshotVersion,
              feedbackVersion: fin.feedbackVersion,
              label: `${dateLabel} · Reviewed (r${fin.snapshotVersion})${ext.batchExtractionId ? ' · Batch Extraction' : ''}`,
              strategy: ext.strategy,
              schemaRevisionId: ext.schemaRevisions[0]?.schemaRevisionId ?? null,
              sourceRevisionNumber: ext.sourceRevisionNumber,
              currentSource: ext.currentSource,
              createdAt: fin.createdAt,
            })
          }
        }
        if (shownExtractionId && options.some((option) => option.extractionId === shownExtractionId)) {
          const parentOption = options.find(
            (option) => option.extractionId === shownExtractionId && option.snapshotVersion === undefined,
          )
          const summary = await api.readHistorySummary(shownExtractionId, controller.signal).catch(() => null)
          if (!controller.signal.aborted && summary && summary.snapshots.length > 1) {
            for (const snap of [...summary.snapshots].reverse()) {
              // Use a distinct `:latest` key for snapshot-only options so explicit `feedbackVersion: 0` cuts (`@sN:f0`) never collide.
              const key = `${shownExtractionId}@s${snap.version}:latest`
              if (!options.some((o) => o.key === key)) {
                options.push({
                  key,
                  extractionId: shownExtractionId,
                  snapshotVersion: snap.version,
                  label: `Current run · snapshot ${snap.version}`,
                  strategy: parentOption?.strategy,
                  schemaRevisionId: parentOption?.schemaRevisionId ?? null,
                  sourceRevisionNumber: parentOption?.sourceRevisionNumber,
                  currentSource: parentOption?.currentSource,
                  createdAt: parentOption?.createdAt,
                })
              }
            }
          }
        }
        if (!controller.signal.aborted) {
          setLoadedCatalog({
            key: historyKey,
            targets: options,
            failedExtractionIds,
            knownExtractionIds,
            truncated: Boolean(docHistory.truncated),
            revisions: revSummaries,
            error: null,
          })
        }
      },
      (cause) => {
        if (!controller.signal.aborted) {
          setLoadedCatalog({
            key: historyKey,
            targets: [],
            failedExtractionIds: new Set(),
            knownExtractionIds: new Set(),
            truncated: false,
            revisions: [],
            error: cause instanceof Error ? cause.message : 'Could not load document runs.',
          })
        }
      },
    )
    return () => controller.abort()
  }, [historyKey, projectContextId, sourceDocumentId, extractionSchemaId, shownExtractionId, catalogSyncNonce, api])

  // Retain pinned run cuts (including unresolved snapshot-only `@sN:latest` options) across
  // Results -> Template -> Results round trips (R2-6, R3-4, R3-6).
  const [pinnedRunRefs, setPinnedRunRefs] = useState<{
    baseline?: PinnedRunRef
    target?: PinnedRunRef
  }>(() => ({
    baseline: pinnedRefFromRequest(request?.baselineExtractionId, request?.baselineCut, request?.baselineKey),
    target: pinnedRefFromRequest(request?.targetExtractionId, request?.targetCut, request?.targetKey),
  }))
  const incomingPinnedSig =
    request?.mode === 'runs' &&
    (request.baselineExtractionId || request.baselineKey || request.targetExtractionId || request.targetKey)
      ? JSON.stringify([
          request.baselineExtractionId ?? null,
          request.baselineCut ?? null,
          request.baselineKey ?? null,
          request.targetExtractionId ?? null,
          request.targetCut ?? null,
          request.targetKey ?? null,
        ])
      : null
  const [seenPinnedSig, setSeenPinnedSig] = useState<string | null>(incomingPinnedSig)
  const incomingTemplateSig =
    request?.mode === 'template' && (request.fromRevisionId || request.toRevisionId)
      ? JSON.stringify([request.fromRevisionId ?? null, request.toRevisionId ?? null])
      : null
  const [seenTemplateSig, setSeenTemplateSig] = useState<string | null>(incomingTemplateSig)
  const [seenHistoryKey, setSeenHistoryKey] = useState<string | null>(historyKey)
  const [inWindowSourceRevIds, setInWindowSourceRevIds] = useState<ReadonlyMap<string, string | null>>(() => new Map())
  const [baselineKeyState, setBaselineKeyState] = useState<string>(
    () =>
      (request?.mode === 'runs' ? request.baselineKey : undefined) ??
      keyForPinnedRef(pinnedRunRefs.baseline) ??
      '',
  )
  const [targetKeyState, setTargetKeyState] = useState<string>(
    () =>
      (request?.mode === 'runs' ? request.targetKey : undefined) ??
      keyForPinnedRef(pinnedRunRefs.target) ??
      '',
  )

  // R13-1 + R14-2 + R15-1: Synchronize pinned refs and selector state ONLY when the external run request
  // or document historyKey changes, keeping locally selected, swapped, and initially resolved inferred
  // references authoritative between requests.
  if (historyKey !== seenHistoryKey || (incomingPinnedSig && incomingPinnedSig !== seenPinnedSig)) {
    const nextBaselineRef = pinnedRefFromRequest(request?.baselineExtractionId, request?.baselineCut, request?.baselineKey)
    const nextTargetRef = pinnedRefFromRequest(request?.targetExtractionId, request?.targetCut, request?.targetKey)
    setSeenHistoryKey(historyKey)
    setSeenPinnedSig(incomingPinnedSig)
    setSeenTemplateSig(incomingTemplateSig)
    setPinnedRunRefs({ baseline: nextBaselineRef, target: nextTargetRef })
    setTemplatePair(null)
    setBaselineKeyState((request?.mode === 'runs' ? request.baselineKey : undefined) ?? keyForPinnedRef(nextBaselineRef) ?? '')
    setTargetKeyState((request?.mode === 'runs' ? request.targetKey : undefined) ?? keyForPinnedRef(nextTargetRef) ?? '')
  } else if (incomingTemplateSig && incomingTemplateSig !== seenTemplateSig) {
    // R20-1: Reset locally retained Template pair when an external Template request changes.
    setSeenTemplateSig(incomingTemplateSig)
    setTemplatePair(null)
  }

  const effBaselineRef = pinnedRunRefs.baseline
  const effTargetRef = pinnedRunRefs.target

  const baselineRequestedExtId = effBaselineRef?.extId
  const targetRequestedExtId = effTargetRef?.extId

  // R5-9: Verify document membership for explicitly requested extraction IDs outside a truncated history window.
  const outOfWindowPendingIds = useMemo(() => {
    if (!historyKey || loadedCatalog?.key !== historyKey || !loadedCatalog.truncated) return [] as string[]
    const ids: string[] = []
    for (const id of [baselineRequestedExtId, targetRequestedExtId]) {
      if (
        id &&
        !loadedCatalog.knownExtractionIds.has(id) &&
        !verifiedOutOfWindow.has(`${historyKey}::${id}`) &&
        !ids.includes(id)
      ) {
        ids.push(id)
      }
    }
    return ids
  }, [historyKey, loadedCatalog, baselineRequestedExtId, targetRequestedExtId, verifiedOutOfWindow])

  useEffect(() => {
    if (!historyKey || !sourceDocumentId || outOfWindowPendingIds.length === 0) return
    const controller = new AbortController()
    void Promise.all(
      outOfWindowPendingIds.map(async (extId) => {
        try {
          const head = await api.readHead(extId, controller.signal)
          if (!head || head.projectId !== projectContextId || head.sourceDocumentId !== sourceDocumentId) {
            return [extId, { status: 'foreign' as const }] as const
          }
          if (head.status === 'FAILED') return [extId, { status: 'failed' as const }] as const
          // R6-6 + R13-5: Retain both the verified head's declared strategy and `sourceRevisionId`
          // so older out-of-window runs preserve their exact source generation for evidence passage checks.
          const headStrategy = head.strategy === 'ARTICLE' || head.strategy === 'CATALOG' ? head.strategy : undefined
          const headSourceRevisionId =
            typeof head.sourceRevisionId === 'string' && head.sourceRevisionId.length > 0
              ? head.sourceRevisionId
              : undefined
          return [
            extId,
            {
              status: 'valid' as const,
              ...(headStrategy ? { strategy: headStrategy } : {}),
              ...(headSourceRevisionId ? { sourceRevisionId: headSourceRevisionId } : {}),
            },
          ] as const
        } catch (cause) {
          if (controller.signal.aborted) return null
          // R7-8: Distinguish HTTP 404 (confirmed unavailable/foreign) from temporary transport errors (e.g. 503)
          // so temporary failures never get permanently misclassified as foreign-document runs.
          if (cause instanceof ApiRequestError && cause.status === 404) {
            return [extId, { status: 'foreign' as const }] as const
          }
          return [
            extId,
            {
              status: 'error' as const,
              message: cause instanceof Error ? cause.message : 'Could not verify the requested extraction run.',
            },
          ] as const
        }
      }),
    ).then((results) => {
      if (controller.signal.aborted) return
      setVerifiedOutOfWindow((prev) => {
        const next = new Map(prev)
        for (const entry of results) {
          if (!entry) continue
          const [extId, outcome] = entry
          next.set(`${historyKey}::${extId}`, outcome)
        }
        return next
      })
    })
    return () => controller.abort()
  }, [historyKey, projectContextId, sourceDocumentId, outOfWindowPendingIds, api])

  const targets = useMemo<readonly CompareTargetOption[]>(() => {
    const baseTargets: CompareTargetOption[] = preloadedTargets
      ? [...preloadedTargets]
      : historyKey && loadedCatalog?.key === historyKey
        ? [...loadedCatalog.targets]
        : []
    const catalog = historyKey && loadedCatalog?.key === historyKey ? loadedCatalog : null
    const failedIds = catalog?.failedExtractionIds ?? null
    const canSynthesizeRequested = (extId: string): boolean => {
      if (!historyKey || !catalog) return !historyKey
      if (failedIds?.has(extId)) return false
      if (catalog.knownExtractionIds.has(extId)) return true
      // R5-9: Reject extraction IDs absent from a complete document history; for truncated histories, require verified membership.
      if (!catalog.truncated) return false
      return verifiedOutOfWindow.get(`${historyKey}::${extId}`)?.status === 'valid'
    }
    // Preserve explicitly requested cuts and snapshot-only `@sN:latest` selections for runs verified to belong
    // to this document, while excluding failed and foreign runs.
    const ensureRequested = (ref?: PinnedRunRef) => {
      if (!ref) return
      const { extId, cut, snapshotOnlyVersion } = ref
      if (!canSynthesizeRequested(extId)) return
      const key = keyForPinnedRef(ref)
      if (!key || baseTargets.some((t) => t.key === key)) return
      const parent = baseTargets.find((t) => t.extractionId === extId && t.snapshotVersion === undefined)
      const verifiedEntry = historyKey ? verifiedOutOfWindow.get(`${historyKey}::${extId}`) : undefined
      const verifiedStrategy = verifiedEntry?.status === 'valid' ? verifiedEntry.strategy : undefined
      const verifiedSourceRevisionId = verifiedEntry?.status === 'valid' ? verifiedEntry.sourceRevisionId : undefined
      const label = cut
        ? `${parent?.label ?? `Run ${extId.slice(0, 8)}`} · cut s${cut.snapshotVersion}:f${cut.feedbackVersion}`
        : snapshotOnlyVersion !== undefined
          ? `${parent ? 'Current run' : `Run ${extId.slice(0, 8)}`} · snapshot ${snapshotOnlyVersion}`
          : `Run ${extId.slice(0, 8)}`
      baseTargets.push({
        key,
        extractionId: extId,
        ...(cut
          ? { snapshotVersion: cut.snapshotVersion, feedbackVersion: cut.feedbackVersion }
          : snapshotOnlyVersion !== undefined
            ? { snapshotVersion: snapshotOnlyVersion }
            : {}),
        label,
        strategy: parent?.strategy ?? verifiedStrategy,
        schemaRevisionId: parent?.schemaRevisionId ?? null,
        sourceRevisionId: parent?.sourceRevisionId ?? verifiedSourceRevisionId,
        sourceRevisionNumber: parent?.sourceRevisionNumber,
        // Out-of-window synthetic runs have unknown currentSource: default currentSource=false so evidence opens the pinned source.
        currentSource: parent ? parent.currentSource : false,
        createdAt: parent?.createdAt,
      })
    }
    if (!historyKey || loadedCatalog?.key === historyKey) {
      ensureRequested(pinnedRunRefs.baseline)
      ensureRequested(pinnedRunRefs.target)
    }
    return baseTargets
  }, [preloadedTargets, historyKey, loadedCatalog, pinnedRunRefs, verifiedOutOfWindow])

  const revisionSummaries = useMemo<readonly SchemaRevisionSummary[]>(() => {
    if (preloadedRevisionSummaries) return preloadedRevisionSummaries
    if (historyKey && loadedCatalog?.key === historyKey) return loadedCatalog.revisions
    return []
  }, [preloadedRevisionSummaries, historyKey, loadedCatalog])

  const fallbackShownKey = shownExtractionId ? targetKeyFor(shownExtractionId, shownCut) : null
  const requestedBaselineKey = keyForPinnedRef(effBaselineRef)
  const requestedTargetKey = keyForPinnedRef(effTargetRef)
  const defaultTargetKey =
    targets.find((t) => t.key === requestedTargetKey)?.key ??
    targets.find((t) => t.key === fallbackShownKey && t.key !== requestedBaselineKey)?.key ??
    targets.find((t) => t.key !== requestedBaselineKey)?.key ??
    targets[0]?.key ??
    ''

  // R2-7, R3-5, R4-2, R5-9: Derive failed/foreign side checks from effective pinned references (not just `request`),
  // so switching Results -> Template -> Results never bypasses blocking and foreign-document IDs never leak across documents.
  const activeCatalog = historyKey && loadedCatalog?.key === historyKey ? loadedCatalog : null
  const catalogFailedIds = activeCatalog?.failedExtractionIds ?? null
  const sideBlockReason = (extId?: string): 'failed' | 'foreign' | 'error' | 'verifying' | null => {
    if (!extId || !activeCatalog || activeCatalog.error) return null
    if (catalogFailedIds?.has(extId)) return 'failed'
    if (activeCatalog.knownExtractionIds.has(extId)) return null
    if (!activeCatalog.truncated) return 'foreign'
    const verified = verifiedOutOfWindow.get(`${historyKey}::${extId}`)
    if (verified?.status === 'valid') return null
    if (verified?.status === 'failed') return 'failed'
    if (verified?.status === 'foreign') return 'foreign'
    if (verified?.status === 'error') return 'error'
    return 'verifying'
  }
  const baselineBlockReason = sideBlockReason(baselineRequestedExtId)
  const targetBlockReason = sideBlockReason(targetRequestedExtId)
  const verifyingRequestedMembership = baselineBlockReason === 'verifying' || targetBlockReason === 'verifying'
  // R14-2: Evaluate blocking strictly against the effective pinned extraction IDs so a selected run that
  // later fails on Refresh is always blocked rather than silently substituted with another extraction.
  const baselineStillBlocked =
    baselineBlockReason === 'failed' || baselineBlockReason === 'foreign' || baselineBlockReason === 'error'
  const targetStillBlocked =
    targetBlockReason === 'failed' || targetBlockReason === 'foreign' || targetBlockReason === 'error'
  const requestedFailedBlocked = baselineStillBlocked || targetStillBlocked || verifyingRequestedMembership
  const blockedVerifyError =
    (baselineStillBlocked && baselineBlockReason === 'error'
      ? (verifiedOutOfWindow.get(`${historyKey}::${baselineRequestedExtId}`) as { status: 'error'; message: string } | undefined)?.message
      : null) ??
    (targetStillBlocked && targetBlockReason === 'error'
      ? (verifiedOutOfWindow.get(`${historyKey}::${targetRequestedExtId}`) as { status: 'error'; message: string } | undefined)?.message
      : null) ??
    null
  const blockedForeignRun =
    (baselineStillBlocked && baselineBlockReason === 'foreign') ||
    (targetStillBlocked && targetBlockReason === 'foreign')
  const blockedFailedRun =
    (baselineStillBlocked && baselineBlockReason === 'failed') ||
    (targetStillBlocked && targetBlockReason === 'failed')

  const resolvedTargetOption =
    targets.find((t) => t.key === targetKeyState) ?? targets.find((t) => t.key === defaultTargetKey) ?? null
  const resolvedBaselineOption =
    targets.length > 1
      ? targets.find((t) => t.key === baselineKeyState) ??
        targets.find((t) => t.key === requestedBaselineKey) ??
        targets.find((t) => t.key !== resolvedTargetOption?.key) ??
        null
      : null
  const targetOption = requestedFailedBlocked ? null : resolvedTargetOption
  const baselineOption = requestedFailedBlocked ? null : resolvedBaselineOption

  // R15-1: Pin both resolved selections as soon as the initial pair resolves so an inferred side
  // (e.g. Earlier inferred on Desktop when only Later was requested) stays pinned across Refresh
  // and is blocked rather than silently substituted if it later fails.
  if (
    !requestedFailedBlocked &&
    baselineOption &&
    targetOption &&
    (preloadedTargets || (historyKey && loadedCatalog?.key === historyKey)) &&
    (!pinnedRunRefs.baseline || !pinnedRunRefs.target)
  ) {
    setPinnedRunRefs({
      baseline: pinnedRunRefs.baseline ?? pinnedRefFromOption(baselineOption),
      target: pinnedRunRefs.target ?? pinnedRefFromOption(targetOption),
    })
    if (!baselineKeyState) setBaselineKeyState(baselineOption.key)
    if (!targetKeyState) setTargetKeyState(targetOption.key)
  }

  const [fetchedPages, setFetchedPages] = useState<{
    key: string
    baselinePage: DurablePage | null
    targetPage: DurablePage | null
    baselineSchema: SchemaRevision | null
    targetSchema: SchemaRevision | null
    revisionsById: ReadonlyMap<string, SchemaRevision>
    fallbackSchemaTreesBySelectionId?: ReadonlyMap<string, SchemaDefinitionLike>
    baselineContextSelectionId?: string | null
    targetContextSelectionId?: string | null
    error: string | null
  } | null>(null)

  // R5-2: Key fetched pages strictly to the currently selected pair + refreshNonce so switching from A/B to C/B
  // never leaks A's revision/family metadata into Template mode.
  const selectedFetchKey =
    !requestedFailedBlocked && baselineOption && targetOption && !preloadedPages
      ? `${baselineOption.key}::${targetOption.key}::${refreshNonce}`
      : null
  const matchingFetched = selectedFetchKey && fetchedPages?.key === selectedFetchKey ? fetchedPages : null

  // R4-4 & R5-2: Track known revision families only from current-schema summaries, explicit request params,
  // preloaded fixtures, and the matching page read for the currently selected run pair.
  const knownRevisionFamilyById = useMemo(() => {
    const map = new Map<string, string>()
    if (extractionSchemaId) {
      for (const summary of revisionSummaries) {
        if (summary.schemaRevisionId) map.set(summary.schemaRevisionId, extractionSchemaId)
      }
    }
    if (request?.fromRevisionId && request.fromSchemaId) {
      map.set(request.fromRevisionId, request.fromSchemaId)
    }
    if (request?.toRevisionId && request.toSchemaId) {
      map.set(request.toRevisionId, request.toSchemaId)
    }
    if (preloadedRevisions) {
      for (const [id, rev] of preloadedRevisions) {
        if (rev.extractionSchemaId) map.set(id, rev.extractionSchemaId)
      }
    }
    if (matchingFetched?.revisionsById) {
      for (const [id, rev] of matchingFetched.revisionsById) {
        if (rev.extractionSchemaId) map.set(id, rev.extractionSchemaId)
      }
    }
    for (const meta of [
      ...(baselineOption ? (preloadedPages?.get(baselineOption.key)?.schemaRevisions ?? []) : []),
      ...(targetOption ? (preloadedPages?.get(targetOption.key)?.schemaRevisions ?? []) : []),
      ...(matchingFetched?.baselinePage?.schemaRevisions ?? []),
      ...(matchingFetched?.targetPage?.schemaRevisions ?? []),
    ]) {
      if (meta.schemaRevisionId && meta.extractionSchemaId) {
        map.set(meta.schemaRevisionId, meta.extractionSchemaId)
      }
    }
    return map
  }, [extractionSchemaId, revisionSummaries, request, preloadedRevisions, matchingFetched, preloadedPages, baselineOption, targetOption])

  const initialTemplateFromRevisionId =
    request?.fromRevisionId ??
    (baselineOption ? preloadedPages?.get(baselineOption.key)?.schemaRevisionId : undefined) ??
    matchingFetched?.baselineSchema?.schemaRevisionId ??
    matchingFetched?.baselinePage?.schemaRevisionId ??
    baselineOption?.schemaRevisionId ??
    null
  const initialTemplateToRevisionId =
    request?.toRevisionId ??
    currentSchema?.schemaRevisionId ??
    (targetOption ? preloadedPages?.get(targetOption.key)?.schemaRevisionId : undefined) ??
    matchingFetched?.targetSchema?.schemaRevisionId ??
    matchingFetched?.targetPage?.schemaRevisionId ??
    targetOption?.schemaRevisionId ??
    null
  const templateFromRevisionId = templatePair?.fromRevisionId ?? initialTemplateFromRevisionId
  const templateToRevisionId = templatePair?.toRevisionId ?? initialTemplateToRevisionId

  const pendingTemplateRevIds = [
    templateFromRevisionId,
    templateToRevisionId,
    initialTemplateFromRevisionId,
    initialTemplateToRevisionId,
  ].filter((id): id is string => Boolean(id))

  // R19-3: Determine run-derived Template intent independently of `selectedFetchKey` so membership-verification
  // or history-read failures (which null out selected options) still block premature default Template rendering
  // and route emission while offering the appropriate retry action.
  const wantsRunDerivedTemplate = Boolean(
    mode === 'template' &&
      !preloadedPages &&
      (!request?.fromRevisionId || (!request?.toRevisionId && !currentSchema?.schemaRevisionId)) &&
      Boolean(pinnedRunRefs.baseline || pinnedRunRefs.target || historyKey),
  )
  // When deriving Template revisions from selected runs (no explicit from/to in request), await the selected
  // pair's page read (`!matchingFetched`) so resumed snapshots and newly selected cross-schema runs resolve their
  // exact snapshot revision and family before emitting URLs or fetching revisions (R4-4, R5-2).
  const derivesTemplateFromRuns = Boolean(wantsRunDerivedTemplate && selectedFetchKey)
  const needsPendingRunMetadata = Boolean(
    mode === 'template' &&
      selectedFetchKey &&
      ((derivesTemplateFromRuns && !matchingFetched) ||
        pendingTemplateRevIds.some((id) => !knownRevisionFamilyById.has(id))),
  )

  const pageFetchKey = mode === 'runs' || needsPendingRunMetadata ? selectedFetchKey : null

  const templateVerifyError =
    wantsRunDerivedTemplate && blockedVerifyError
      ? `Could not verify the requested extraction run: ${blockedVerifyError}`
      : null
  // R20-4: Include terminal membership failures (foreign/404 or failed run) in the run-derived Template
  // guard so Template never mounts or emits unrelated default revisions when a pinned run is unavailable.
  const templateTerminalRunError =
    wantsRunDerivedTemplate && blockedForeignRun
      ? 'A requested extraction run does not belong to this document and cannot be compared. Return to Results and select another run.'
      : wantsRunDerivedTemplate && blockedFailedRun
        ? 'A requested extraction run failed and cannot be compared. Return to Results and select another run.'
        : null
  const templateHistoryError =
    wantsRunDerivedTemplate && historyKey && loadedCatalog?.key === historyKey && loadedCatalog.error
      ? loadedCatalog.error
      : null
  // R18-2: Require successful matching page reads before deriving Template revisions from runs so a
  // failed readValues call never falls back to baselineOption.schemaRevisionId (schemaRevisions[0]).
  const templatePageReadError =
    derivesTemplateFromRuns &&
    matchingFetched &&
    (matchingFetched.error || !matchingFetched.baselinePage || !matchingFetched.targetPage)
      ? (matchingFetched.error ?? 'Could not load Extraction results to identify template revisions.')
      : null
  const templateRunReadError =
    templateVerifyError ?? templateTerminalRunError ?? templateHistoryError ?? templatePageReadError

  // R17-3: Also wait for pending out-of-window membership verification when deriving Template revisions
  // from pinned runs so SchemaRevisionDiffView never mounts or emits a default pair before readHead settles.
  const awaitingTemplateFamilies = Boolean(
    (needsPendingRunMetadata && !matchingFetched) ||
      (mode === 'template' &&
        verifyingRequestedMembership &&
        (!request?.fromRevisionId || !request?.toRevisionId)) ||
      (mode === 'template' &&
        historyKey &&
        loadedCatalog?.key !== historyKey &&
        (!request?.fromRevisionId ||
          !request?.toRevisionId ||
          !knownRevisionFamilyById.has(request.fromRevisionId) ||
          !knownRevisionFamilyById.has(request.toRevisionId))),
  )

  const handledRefreshNonceRef = useRef(0)
  const baselineFetchExtId = baselineOption?.extractionId ?? null
  const baselineFetchSnap = baselineOption?.snapshotVersion
  const baselineFetchFb = baselineOption?.feedbackVersion
  const targetFetchExtId = targetOption?.extractionId ?? null
  const targetFetchSnap = targetOption?.snapshotVersion
  const targetFetchFb = targetOption?.feedbackVersion

  useEffect(() => {
    if (!pageFetchKey || !baselineFetchExtId || !targetFetchExtId) return
    const controller = new AbortController()
    // R2-17 & R3-11: Keep cache bypass active until fresh reads succeed cleanly; never commit the handled
    // refresh nonce on rejection so a subsequent catalog refresh cannot restore stale cached pages.
    const bypassCutCache = refreshNonce !== handledRefreshNonceRef.current
    const loadPage = async (
      extractionId: string,
      snapshotVersion: number | undefined,
      feedbackVersion: number | undefined,
    ): Promise<DurablePage> => {
      if (!bypassCutCache && snapshotVersion !== undefined && feedbackVersion !== undefined) {
        const cached = getCachedImmutableCut(extractionId, snapshotVersion, feedbackVersion)
        if (cached) {
          if (cached.status === 'FAILED') throw new Error('Failed extraction runs cannot be compared.')
          return cached
        }
      }
      const page = await api.readValues(
        extractionId,
        snapshotVersion !== undefined
          ? {
              snapshotVersion,
              ...(feedbackVersion !== undefined ? { feedbackVersion } : {}),
            }
          : {},
        controller.signal,
      )
      if (page.status === 'FAILED') throw new Error('Failed extraction runs cannot be compared.')
      if (page.snapshotVersion > 0) cacheImmutableCut(page)
      return page
    }
    const loadRev = async (schemaId: string | null | undefined, revId: string | null | undefined): Promise<SchemaRevision | null> => {
      if (!revId) return null
      const pre = preloadedRevisions?.get(revId)
      if (pre) return pre
      if (!schemaId) return null
      const cached = getCachedSchemaRevision(projectContextId, schemaId, revId)
      if (cached) return cached
      const rev = await api.getSchemaRevision(projectContextId, schemaId, revId, controller.signal).catch(() => null)
      if (rev) cacheSchemaRevision(projectContextId, rev)
      return rev
    }

    void Promise.all([
      loadPage(baselineFetchExtId, baselineFetchSnap, baselineFetchFb),
      loadPage(targetFetchExtId, targetFetchSnap, targetFetchFb),
    ]).then(
      async ([bPage, tPage]) => {
        if (controller.signal.aborted) return
        const { allToFetch } = collectReferencedRevisionIds({
          baselinePage: bPage,
          targetPage: tPage,
        })
        const familyByRevId = new Map<string, string>()
        for (const meta of [...(bPage.schemaRevisions ?? []), ...(tPage.schemaRevisions ?? [])]) {
          if (meta.schemaRevisionId && meta.extractionSchemaId) {
            familyByRevId.set(meta.schemaRevisionId, meta.extractionSchemaId)
          }
        }
        const loadedRevs = await Promise.all(
          allToFetch.map(async (revId) => {
            const family = familyByRevId.get(revId) ?? extractionSchemaId
            const rev = await loadRev(family, revId)
            return rev ? ([rev.schemaRevisionId, rev] as const) : null
          }),
        )
        const revisionsMap = new Map<string, SchemaRevision>()
        for (const entry of loadedRevs) {
          if (entry) revisionsMap.set(entry[0], entry[1])
        }
        // R26-6: When any producing or context Schema Revision is unavailable from the revision store,
        // recover and validate matching immutable `selection.schemaTree` definitions from the relevant
        // Extractions' History summaries (matching Batch Compare and locked decision 2).
        const unresolvedRevIds = new Set(allToFetch.filter((revId) => !revisionsMap.has(revId)))
        const fallbackTrees = new Map<string, SchemaDefinitionLike>()
        let baselineContextSelectionId: string | null = bPage.selectionId ?? null
        let targetContextSelectionId: string | null = tPage.selectionId ?? null
        if (unresolvedRevIds.size > 0) {
          const extIds = [...new Set([bPage.extractionId, tPage.extractionId])]
          const summaries = await Promise.all(
            extIds.map(async (extId) => [extId, await api.readHistorySummary(extId, controller.signal).catch(() => null)] as const),
          )
          const summaryByExt = new Map(summaries)
          const recoverForPage = (page: DurablePage, isBaseline: boolean) => {
            const summary = summaryByExt.get(page.extractionId)
            if (!summary?.selections?.length) return
            const matchingContextSelections: string[] = []
            for (const rawSel of summary.selections) {
              const sel = rawSel as { id?: unknown; schemaRevisionId?: unknown; schemaTree?: unknown }
              if (typeof sel.id !== 'string' || !sel.id || typeof sel.schemaRevisionId !== 'string' || !sel.schemaRevisionId) continue
              if (!unresolvedRevIds.has(sel.schemaRevisionId)) continue
              const rawTree = sel.schemaTree
              if (!rawTree || typeof rawTree !== 'object' || Array.isArray(rawTree)) continue
              const treeObj = rawTree as Record<string, unknown>
              const parsedTree = fallbackSchemaDefinitionDtoSchema.safeParse({
                recordDescription: treeObj.recordDescription,
                ...(treeObj.recordScope !== undefined ? { recordScope: treeObj.recordScope } : {}),
                schemaNodes: treeObj.schemaNodes,
              })
              if (!parsedTree.success) continue
              const matchesAnyValue = page.values.some(
                (v) => v.selectionId === sel.id && v.schemaRevisionId === sel.schemaRevisionId,
              )
              const matchesPageContext =
                page.schemaRevisionId === sel.schemaRevisionId &&
                (!page.selectionId || page.selectionId === sel.id)
              if (matchesAnyValue || matchesPageContext) {
                fallbackTrees.set(sel.id, parsedTree.data)
              }
              if (matchesPageContext) matchingContextSelections.push(sel.id)
            }
            if (!page.selectionId && matchingContextSelections.length > 0) {
              const recoveredContextSelId = matchingContextSelections[matchingContextSelections.length - 1]!
              if (isBaseline) baselineContextSelectionId = recoveredContextSelId
              else targetContextSelectionId = recoveredContextSelId
            }
          }
          recoverForPage(bPage, true)
          recoverForPage(tPage, false)
        }
        const bRev = revisionsMap.get(bPage.schemaRevisionId) ?? null
        const tRev = revisionsMap.get(tPage.schemaRevisionId) ?? null
        if (!controller.signal.aborted) {
          handledRefreshNonceRef.current = refreshNonce
          setFetchedPages({
            key: pageFetchKey,
            baselinePage: bPage,
            targetPage: tPage,
            baselineSchema: bRev,
            targetSchema: tRev,
            revisionsById: revisionsMap,
            fallbackSchemaTreesBySelectionId: fallbackTrees.size > 0 ? fallbackTrees : undefined,
            baselineContextSelectionId,
            targetContextSelectionId,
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
            revisionsById: new Map(),
            error: cause instanceof Error ? cause.message : 'Could not load Extraction results to compare.',
          })
        }
      },
    )

    return () => controller.abort()
  }, [
    pageFetchKey,
    refreshNonce,
    baselineFetchExtId,
    baselineFetchSnap,
    baselineFetchFb,
    targetFetchExtId,
    targetFetchSnap,
    targetFetchFb,
    projectContextId,
    extractionSchemaId,
    preloadedRevisions,
    api,
  ])

  const activeFetched = pageFetchKey && fetchedPages?.key === pageFetchKey ? fetchedPages : null
  const baselinePage = (baselineOption && preloadedPages?.get(baselineOption.key)) ?? activeFetched?.baselinePage ?? null
  const targetPage = (targetOption && preloadedPages?.get(targetOption.key)) ?? activeFetched?.targetPage ?? null
  // Retain fetched revisions and family metadata only when their key matches the currently selected pair + refreshNonce (R5-2).
  const retainedFetched = matchingFetched
  const mergedRevisionsById = useMemo(() => {
    const map = new Map<string, SchemaRevision>()
    if (preloadedRevisions) {
      for (const [id, rev] of preloadedRevisions) map.set(id, rev)
    }
    if (retainedFetched?.revisionsById) {
      for (const [id, rev] of retainedFetched.revisionsById) map.set(id, rev)
    }
    return map
  }, [preloadedRevisions, retainedFetched])
  const revisionFamilyById = knownRevisionFamilyById
  const baselineSchema =
    (baselinePage && mergedRevisionsById.get(baselinePage.schemaRevisionId)) ??
    retainedFetched?.baselineSchema ??
    null
  const targetSchema =
    (targetPage && mergedRevisionsById.get(targetPage.schemaRevisionId)) ??
    retainedFetched?.targetSchema ??
    null

  const unpublishedSideError =
    baselinePage && isUnpublishedComparePage(baselinePage, baselineOption?.strategy, baselineSchema)
      ? 'Saved results are not available yet for the earlier run. Wait for its first snapshot or choose another run.'
      : targetPage && isUnpublishedComparePage(targetPage, targetOption?.strategy, targetSchema)
        ? 'Saved results are not available yet for the later run. Wait for its first snapshot or choose another run.'
        : null

  // R14-6 + R15-2: When comparing an out-of-window run (carrying `sourceRevisionId`) against an in-window run
  // (whose history item only carries `sourceRevisionNumber`), fetch the in-window run's head to resolve
  // its `sourceRevisionId` so mixed-window comparisons verify identical source generations directly and
  // keep the comparison loading until that verification settles.
  const baseSrcRevId =
    baselineOption?.sourceRevisionId ??
    (baselineOption && historyKey
      ? (inWindowSourceRevIds.get(`${historyKey}::${baselineOption.extractionId}`) ?? undefined)
      : undefined)
  const targetSrcRevId =
    targetOption?.sourceRevisionId ??
    (targetOption && historyKey
      ? (inWindowSourceRevIds.get(`${historyKey}::${targetOption.extractionId}`) ?? undefined)
      : undefined)
  const missingCrossWindowSourceExtId =
    !preloadedPages &&
    historyKey &&
    baselineOption &&
    targetOption &&
    baselineOption.extractionId !== targetOption.extractionId
      ? baseSrcRevId && !targetSrcRevId && !inWindowSourceRevIds.has(`${historyKey}::${targetOption.extractionId}`)
        ? targetOption.extractionId
        : targetSrcRevId && !baseSrcRevId && !inWindowSourceRevIds.has(`${historyKey}::${baselineOption.extractionId}`)
          ? baselineOption.extractionId
          : null
      : null
  useEffect(() => {
    if (!historyKey || !missingCrossWindowSourceExtId) return
    const controller = new AbortController()
    void api
      .readHead(missingCrossWindowSourceExtId, controller.signal)
      .then((head) => {
        if (controller.signal.aborted) return
        const resolved =
          typeof head?.sourceRevisionId === 'string' && head.sourceRevisionId.length > 0
            ? head.sourceRevisionId
            : null
        setInWindowSourceRevIds((prev) => {
          const next = new Map(prev)
          next.set(`${historyKey}::${missingCrossWindowSourceExtId}`, resolved)
          return next
        })
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setInWindowSourceRevIds((prev) => {
          const next = new Map(prev)
          next.set(`${historyKey}::${missingCrossWindowSourceExtId}`, null)
          return next
        })
      })
    return () => controller.abort()
  }, [historyKey, missingCrossWindowSourceExtId, api])

  const loadingRuns =
    Boolean(historyKey && loadedCatalog?.key !== historyKey) ||
    verifyingRequestedMembership ||
    Boolean(pageFetchKey && !activeFetched) ||
    Boolean(missingCrossWindowSourceExtId)
  const runsError =
    (blockedVerifyError
      ? `Could not verify the requested extraction run: ${blockedVerifyError}`
      : null) ??
    (blockedForeignRun
      ? 'A requested extraction run does not belong to this document and cannot be compared. Select another run to compare.'
      : null) ??
    (blockedFailedRun
      ? 'A requested extraction run failed and cannot be compared. Select another run to compare.'
      : null) ??
    (historyKey && loadedCatalog?.key === historyKey ? loadedCatalog.error : null) ??
    activeFetched?.error ??
    unpublishedSideError ??
    null

  const strategy: 'ARTICLE' | 'CATALOG' =
    targetOption?.strategy ??
    baselineOption?.strategy ??
    (targetSchema?.recordScope === 'records' || baselineSchema?.recordScope === 'records' ? 'CATALOG' : 'ARTICLE')

  // R13-5 + R14-6: Compare verified `sourceRevisionId` directly first, then `sourceRevisionNumber`, and return `null`
  // (unknown) when source generation metadata is genuinely unavailable rather than falsely claiming different sources.
  const sameSourceGeneration: boolean | null =
    baselineOption && targetOption && baselineOption.extractionId === targetOption.extractionId
      ? true
      : baseSrcRevId && targetSrcRevId
        ? baseSrcRevId === targetSrcRevId
        : baselineOption?.sourceRevisionNumber !== undefined &&
            targetOption?.sourceRevisionNumber !== undefined
          ? baselineOption.sourceRevisionNumber === targetOption.sourceRevisionNumber
          : baselineOption?.sourceRevisionNumber !== undefined ||
              targetOption?.sourceRevisionNumber !== undefined ||
              baseSrcRevId !== undefined ||
              targetSrcRevId !== undefined
            ? null
            : baselineOption?.currentSource === false || targetOption?.currentSource === false
              ? null
              : true

  const fallbackSchemaTreesBySelectionId =
    matchingFetched?.fallbackSchemaTreesBySelectionId ?? null
  const baselineContextSelectionId =
    matchingFetched?.baselineContextSelectionId ?? baselinePage?.selectionId ?? null
  const targetContextSelectionId =
    matchingFetched?.targetContextSelectionId ?? targetPage?.selectionId ?? null

  const diff = useMemo(() => {
    if (!baselinePage || !targetPage || unpublishedSideError || missingCrossWindowSourceExtId) return null
    return diffExtractionResults({
      baselinePage,
      targetPage,
      revisionsById: mergedRevisionsById,
      fallbackSchemaTreesBySelectionId,
      baselineSchema,
      targetSchema,
      baselineContextRevisionId: baselinePage.schemaRevisionId,
      targetContextRevisionId: targetPage.schemaRevisionId,
      baselineContextSelectionId,
      targetContextSelectionId,
      strategy,
      baselineStrategy: baselineOption?.strategy ?? null,
      targetStrategy: targetOption?.strategy ?? null,
      basis,
      sameSourceGeneration,
    })
  }, [
    baselinePage,
    targetPage,
    unpublishedSideError,
    missingCrossWindowSourceExtId,
    mergedRevisionsById,
    fallbackSchemaTreesBySelectionId,
    baselineSchema,
    targetSchema,
    baselineContextSelectionId,
    targetContextSelectionId,
    strategy,
    baselineOption?.strategy,
    targetOption?.strategy,
    basis,
    sameSourceGeneration,
  ])

  // R15-3: Explicit Refresh invalidates failed (`null`) mixed-window source lookups so transient errors
  // recover on retry while retaining successfully resolved immutable `sourceRevisionId` entries.
  const handleRefreshComparison = () => {
    setInWindowSourceRevIds((prev) => {
      let changed = false
      const next = new Map<string, string | null>()
      for (const [k, v] of prev) {
        if (v !== null) next.set(k, v)
        else changed = true
      }
      return changed ? next : prev
    })
    setCatalogSyncNonce((n) => n + 1)
    setRefreshNonce((n) => n + 1)
  }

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
      if (awaitingTemplateFamilies || templateRunReadError) return
      // R6-3: Always use the already resolved `templateFromRevisionId` / `templateToRevisionId` (which prefer
      // `matchingFetched.*Page.schemaRevisionId` even when `getSchemaRevision` failed) instead of falling back
      // to `baselineOption.schemaRevisionId` (the ascending first history revision).
      const fromRevisionId = templateFromRevisionId
      const toRevisionId = templateToRevisionId
      if (fromRevisionId && toRevisionId) {
        const fromFamily = revisionFamilyById.get(fromRevisionId) ?? extractionSchemaId ?? undefined
        const toFamily = revisionFamilyById.get(toRevisionId) ?? extractionSchemaId ?? undefined
        // R3-9 & R6-9: Always serialize both known schema family IDs for every Template link (including same-family
        // comparisons) so creating a newer template later never breaks saved comparison links.
        nextCompare = {
          mode: 'template',
          fromRevisionId,
          toRevisionId,
          ...(fromFamily ? { fromSchemaId: fromFamily } : {}),
          ...(toFamily ? { toSchemaId: toFamily } : {}),
        }
      }
    } else if (!requestedFailedBlocked && baselineOption && targetOption && (!historyKey || loadedCatalog?.key === historyKey)) {
      const baselineAwaitingFeedback =
        baselineOption.snapshotVersion !== undefined &&
        baselineOption.feedbackVersion === undefined &&
        !baselinePage
      const targetAwaitingFeedback =
        targetOption.snapshotVersion !== undefined &&
        targetOption.feedbackVersion === undefined &&
        !targetPage
      // R2-5: Never emit a bare live-run URL while a snapshot-only `:latest` option is still loading its feedbackVersion.
      if (baselineAwaitingFeedback || targetAwaitingFeedback) return
      const baselineCut = cutForOption(baselineOption, baselinePage)
      const targetCut = cutForOption(targetOption, targetPage)
      nextCompare = {
        mode: 'runs',
        baselineExtractionId: baselineOption.extractionId,
        targetExtractionId: targetOption.extractionId,
        ...(baselineCut ? { baselineCut } : {}),
        ...(targetCut ? { targetCut } : {}),
        ...(basis === 'reviewed' ? { basis } : {}),
      }
    }
    if (!nextCompare) return
    const serialized = JSON.stringify(nextCompare)
    if (serialized === lastEmittedCompareRef.current) return
    lastEmittedCompareRef.current = serialized
    onCompareChange(nextCompare)
  }, [
    mode,
    awaitingTemplateFamilies,
    templateRunReadError,
    basis,
    requestedFailedBlocked,
    historyKey,
    loadedCatalog?.key,
    onCompareChange,
    templateFromRevisionId,
    templateToRevisionId,
    revisionFamilyById,
    extractionSchemaId,
    baselineOption,
    targetOption,
    baselinePage,
    targetPage,
  ])

  const swapRuns = () => {
    if (requestedFailedBlocked || !baselineOption || !targetOption) return
    setTemplatePair(null)
    setBaselineKeyState(targetOption.key)
    setTargetKeyState(baselineOption.key)
    setPinnedRunRefs({
      baseline: pinnedRefFromOption(targetOption),
      target: pinnedRefFromOption(baselineOption),
    })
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
    if (diff.incompatibleStrategies) {
      return `Values cannot be compared across incompatible strategies (${diff.incompatibleStrategies.baseline} vs ${diff.incompatibleStrategies.target}).`
    }
    const changedTotal = diff.stats.total - diff.stats.unchanged - diff.stats.unreadable
    const incompleteCoverage = diff.stats.unreadable > 0
    const parts: string[] = [
      changedTotal === 0
        ? incompleteCoverage
          ? diff.stats.definitionOnlyDiff > 0
            ? 'No confirmed value differences (comparison incomplete). Producing template definitions differ.'
            : 'No confirmed value differences (comparison incomplete).'
          : diff.stats.definitionOnlyDiff > 0
            ? 'No value differences. Producing template definitions differ.'
            : 'No value differences.'
        : `${changedTotal} of ${diff.stats.total} field${diff.stats.total === 1 ? '' : 's'} changed`,
    ]
    if (diff.stats.newlyFound > 0) parts.push(`${diff.stats.newlyFound} newly found`)
    if (diff.stats.lost > 0) parts.push(`${diff.stats.lost} lost`)
    if (incompleteCoverage) {
      parts.push(`${diff.stats.unreadable} not read`)
    }
    if (strategy === 'CATALOG') {
      parts.push(
        `${diff.stats.recordsMatched} matched record${diff.stats.recordsMatched === 1 ? '' : 's'}${
          diff.stats.recordsOnlyTarget > 0 ? `, ${diff.stats.recordsOnlyTarget} new` : ''
        }${diff.stats.recordsOnlyBaseline > 0 ? `, ${diff.stats.recordsOnlyBaseline} earlier only` : ''}`,
      )
    }
    return parts.join(' · ')
  }, [diff, strategy])

  // R24-8: Disambiguate revision labels whenever producing/compared revisions span multiple template
  // families or share the same revision number across distinct revision IDs.
  const formatDisambiguatedRevision = useCallback(
    (
      revId: string,
      prefix: 'rev' | 'revision',
      contextIds: readonly string[],
    ): string => {
      const uniqueIds = [...new Set(contextIds.filter(Boolean))]
      const families = new Set<string>()
      const revNumCounts = new Map<number, number>()
      for (const id of uniqueIds) {
        const rev = mergedRevisionsById.get(id)
        if (!rev) continue
        if (rev.extractionSchemaId) families.add(rev.extractionSchemaId)
        revNumCounts.set(rev.revisionNumber, (revNumCounts.get(rev.revisionNumber) ?? 0) + 1)
      }
      const needsDisambiguation =
        families.size > 1 || [...revNumCounts.values()].some((count) => count > 1)
      const shortIds = new Map<string, string>()
      if (needsDisambiguation) {
        const prefixCounts = new Map<string, number>()
        for (const id of uniqueIds) {
          const p = id.slice(0, 8)
          prefixCounts.set(p, (prefixCounts.get(p) ?? 0) + 1)
        }
        for (const id of uniqueIds) {
          const p = id.slice(0, 8)
          shortIds.set(
            id,
            (prefixCounts.get(p) ?? 0) <= 1 ? p : id.length <= 24 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`,
          )
        }
      }
      const rev = mergedRevisionsById.get(revId)
      if (!rev) return shortIds.get(revId) ?? revId.slice(0, 8)
      return needsDisambiguation
        ? `${prefix} ${rev.revisionNumber} (${shortIds.get(revId) ?? revId.slice(0, 8)})`
        : `${prefix} ${rev.revisionNumber}`
    },
    [mergedRevisionsById],
  )

  // R24-8 + R25-7: Build ONE unified revision-label context across all producing, unresolved,
  // snapshot context, and compared pair revisions so banners and template-change headings always
  // disambiguate colliding revision numbers identically (even when a colliding revision only
  // appears in an unchanged pair).
  const allRevisionContextIds = useMemo(() => {
    if (!diff) return [] as string[]
    return [
      ...new Set(
        [
          ...diff.producingRevisions.baseline,
          ...diff.producingRevisions.target,
          ...diff.unresolvedRevisionIds,
          ...diff.revisionPairDiffs.flatMap((entry) => [entry.baselineRevisionId, entry.targetRevisionId]),
          baselinePage?.schemaRevisionId ?? '',
          targetPage?.schemaRevisionId ?? '',
        ].filter(Boolean),
      ),
    ]
  }, [diff, baselinePage?.schemaRevisionId, targetPage?.schemaRevisionId])

  const provenanceBanner = useMemo(() => {
    if (!diff) return null
    const fmt = (ids: readonly string[]) =>
      ids
        .map((id) => formatDisambiguatedRevision(id, 'revision', allRevisionContextIds))
        .join(', ')
    const parts: string[] = []
    if (diff.producingRevisions.baseline.length > 1) {
      parts.push(`Earlier results contain multiple producing template revisions (${fmt(diff.producingRevisions.baseline)}).`)
    }
    if (diff.producingRevisions.target.length > 1) {
      parts.push(`Later results contain multiple producing template revisions (${fmt(diff.producingRevisions.target)}).`)
    }
    if (diff.unresolvedRevisionIds.length > 0) {
      // R27-8: Only call unresolved revisions "producing" when every unresolved ID actually produced
      // values; empty-cut context revisions use neutral "template revision(s)" wording.
      const producingSet = new Set([...diff.producingRevisions.baseline, ...diff.producingRevisions.target])
      const allUnresolvedAreProducing = diff.unresolvedRevisionIds.every((id) => producingSet.has(id))
      const revNoun = allUnresolvedAreProducing ? 'producing revision' : 'template revision'
      parts.push(
        `Template metadata could not be verified for ${diff.unresolvedRevisionIds.length} ${revNoun}${diff.unresolvedRevisionIds.length === 1 ? '' : 's'}.`,
      )
    }
    return parts.length > 0 ? parts.join(' ') : null
  }, [diff, allRevisionContextIds, formatDisambiguatedRevision])

  const filterOptions: Array<{ value: CompareFilter; label: string; count: number }> = diff
    ? [
        { value: 'changed', label: 'Changed values', count: diff.stats.total - diff.stats.unchanged - diff.stats.unreadable },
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
  const allGroups = diff
    ? [...(documentGroup ? [documentGroup] : []), ...diff.records].map((group) => ({
        group,
        rows: group.rows,
      }))
    : []
  const visibleGroups = allGroups
    .map(({ group, rows }) => ({ group, rows: filterComparedRows(rows, filter) }))
    .filter((entry) => entry.rows.length > 0)
  // R7-6 + R24-8 + R25-7: Derive expandable document template details from authoritative `diff.revisionPairDiffs`
  // using the same unified revision-label context as the provenance banner.
  const templateChangeEntries = useMemo(() => {
    if (!diff) return [] as Array<{ key: string; label: string; diff: ExtractionResultDiff['revisionPairDiffs'][number]['diff'] }>
    const changedPairs = diff.revisionPairDiffs.filter((entry) => !entry.diff.sameDefinition)
    return changedPairs.map((entry) => ({
      key: `${entry.baselineRevisionId}::${entry.targetRevisionId}`,
      label: `${formatDisambiguatedRevision(entry.baselineRevisionId, 'rev', allRevisionContextIds)} → ${formatDisambiguatedRevision(entry.targetRevisionId, 'rev', allRevisionContextIds)}`,
      diff: entry.diff,
    }))
  }, [diff, allRevisionContextIds, formatDisambiguatedRevision])
  const hasTemplateChanges = templateChangeEntries.length > 0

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
        {group.matchReason === 'evidence' && (
          <span className="text-compact text-ink-faint">· matched by source passage</span>
        )}
        {group.matchReason === 'order' && (
          <span className="text-compact text-ink-faint">· matched by order</span>
        )}
      </div>
    )

  const renderCompositeBreakdown = (entries: readonly ComparedCompositeEntry[]) => {
    const changed = entries.filter((entry) => entry.status !== 'unchanged')
    const shown = entries.length <= 6 || changed.length === 0 ? entries : changed
    const hiddenUnchanged = entries.length - shown.length

    return (
      <div className="space-y-1.5 border-l-2 border-line pl-2.5 text-compact">
        {shown.map((entry) => (
          <div key={entry.key} className="space-y-0.5">
            <span className="block font-medium text-ink-muted first-letter:uppercase [overflow-wrap:anywhere]">
              {entry.label}
            </span>
            {entry.status === 'unchanged' && entry.targetText !== null && (
              <span className="block text-ink-muted [overflow-wrap:anywhere]">{entry.targetText}</span>
            )}
            {(entry.status === 'removed' || entry.status === 'changed') && entry.baselineText !== null && (
              <span className="flex items-baseline gap-1.5 rounded bg-danger-soft/35 px-1.5 py-0.5 text-ink-muted [overflow-wrap:anywhere]">
                <span aria-hidden="true" className="shrink-0 select-none font-mono text-danger">
                  −
                </span>
                <span className="min-w-0 flex-1">
                  <DiffRemovedText
                    segments={entry.status === 'changed' ? entry.inlineSegments : null}
                    fallback={entry.baselineText}
                    strike
                  />
                </span>
              </span>
            )}
            {(entry.status === 'added' || entry.status === 'changed') && entry.targetText !== null && (
              <span className="flex items-baseline gap-1.5 rounded bg-green-soft/45 px-1.5 py-0.5 text-ink [overflow-wrap:anywhere]">
                <span aria-hidden="true" className="shrink-0 select-none font-mono text-green">
                  +
                </span>
                <span className="min-w-0 flex-1">
                  <DiffInsertedText
                    segments={entry.status === 'changed' ? entry.inlineSegments : null}
                    fallback={entry.targetText}
                  />
                </span>
              </span>
            )}
          </div>
        ))}
        {hiddenUnchanged > 0 && (
          <p className="m-0 text-ink-faint">
            {hiddenUnchanged} unchanged {hiddenUnchanged === 1 ? 'item' : 'items'}
          </p>
        )}
      </div>
    )
  }

  const renderSideDisagreementList = (
    places: readonly ComparedDisagreementPlace[],
    heading?: string,
  ) => {
    if (places.length === 0) return null
    return (
      <div className="space-y-1 border-l-2 border-stale/60 pl-2.5 text-compact">
        {heading && <p className="m-0 font-medium text-ink-muted">{heading}</p>}
        {places.map((place, index) => (
          <div key={`${place.part || 'root'}-${index}`} className="space-y-0.5">
            {place.part && <span className="block font-mono text-ink-faint">{place.part}</span>}
            <ul className="m-0 list-none space-y-0.5 p-0">
              {place.alternatives.map((alternative, altIndex) => (
                <li key={altIndex} className="text-ink [overflow-wrap:anywhere]">
                  <span>{alternative.text}</span>
                  <span className="text-ink-faint">
                    {' · '}
                    {alternative.pages ? `read in ${alternative.pages}` : 'read in source'}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    )
  }

  const renderDisagreementDetails = (row: ComparedFieldRow) => {
    if (row.baseline.disagreementPlaces.length === 0 && row.target.disagreementPlaces.length === 0) {
      return null
    }
    return (
      <div className="space-y-2">
        {renderSideDisagreementList(row.baseline.disagreementPlaces, 'Earlier · Different readings')}
        {renderSideDisagreementList(row.target.disagreementPlaces, 'Later · Different readings')}
      </div>
    )
  }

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
    const unchangedItems = compareUnchangedItemCount(row)
    const reviewTarget =
      onReviewField && targetOption && row.target.valueId
        ? (() => {
            const cut = cutForOption(targetOption, targetPage)
            return {
              extractionId: targetOption.extractionId,
              valueId: row.target.valueId,
              cut,
              minCut:
                !cut && targetPage
                  ? { snapshotVersion: targetPage.snapshotVersion, feedbackVersion: targetPage.feedbackVersion }
                  : undefined,
            }
          })()
        : onReviewField && baselineOption && row.baseline.valueId
          ? (() => {
              const cut = cutForOption(baselineOption, baselinePage)
              return {
                extractionId: baselineOption.extractionId,
                valueId: row.baseline.valueId,
                cut,
                minCut:
                  !cut && baselinePage
                    ? { snapshotVersion: baselinePage.snapshotVersion, feedbackVersion: baselinePage.feedbackVersion }
                    : undefined,
              }
            })()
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
              {unchangedItems && <span>· {unchangedItems}</span>}
            </span>

            {/* R27-5: Dedicated neutral presentation for unreadable rows so valid earlier readings are
                never hidden and unreadable later values are never styled as green insertions. */}
            {row.status === 'unreadable' ? (
              <span className="mt-1 block space-y-0.5 text-secondary text-ink-muted [overflow-wrap:anywhere]">
                <span className="block">
                  <span className="text-compact text-ink-faint">Earlier: </span>
                  <span className={row.baseline.present ? 'text-ink' : 'text-ink-faint'}>
                    {row.baseline.activeText}
                  </span>
                </span>
                <span className="block">
                  <span className="text-compact text-ink-faint">Later: </span>
                  <span className={row.target.present ? 'text-ink' : 'text-ink-faint'}>
                    {row.target.activeText}
                  </span>
                </span>
              </span>
            ) : (
              <>
                {earlierShown && (
                  <span className="mt-1 flex items-baseline gap-1.5 rounded bg-danger-soft/35 px-1.5 py-0.5 text-secondary text-ink-muted [overflow-wrap:anywhere]">
                    <span aria-hidden="true" className="shrink-0 select-none font-mono text-compact text-danger">
                      −
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="sr-only">Earlier: </span>
                      {compositeReading(row, 'baseline') ?? (
                        <DiffRemovedText
                          segments={row.status === 'changed' ? row.inlineSegments : null}
                          fallback={row.baseline.activeText}
                          strike={row.baseline.present}
                        />
                      )}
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
                          compositeReading(row, 'target') ??
                          <DiffInsertedText segments={row.inlineSegments} fallback={row.target.activeText} />
                        ) : (
                          row.target.activeText
                        )}
                      </span>
                    </span>
                  ))}
              </>
            )}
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
          <div className="mt-2 space-y-2 text-compact leading-relaxed text-ink-muted">
            {deltaDetail && <p className="m-0 [overflow-wrap:anywhere]">{deltaDetail}</p>}
            {row.compositeEntries && row.compositeEntries.length > 0 && renderCompositeBreakdown(row.compositeEntries)}
            {renderDisagreementDetails(row)}
            <div className="space-y-1">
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
                  {row.sameEvidenceAnchor === null
                    ? 'Source passage match could not be verified.'
                    : row.sameEvidenceAnchor
                      ? 'Both runs cite the same passage.'
                      : 'Runs cite different passages.'}
                </p>
              )}
              {reviewTarget && onReviewField && (
                <p className="m-0 pt-0.5">
                  <QuietAction
                    tone="accent"
                    onClick={() =>
                      reviewTarget.minCut
                        ? onReviewField(reviewTarget.extractionId, reviewTarget.valueId, reviewTarget.cut, reviewTarget.minCut)
                        : onReviewField(reviewTarget.extractionId, reviewTarget.valueId, reviewTarget.cut)
                    }
                  >
                    Review in Results
                  </QuietAction>
                </p>
              )}
            </div>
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
    const hasDisagreements = side.disagreementPlaces.length > 0
    if (!decision && !(link && onSelectEvidence) && !hasDisagreements) return null
    return (
      <div className="mt-1 space-y-1">
        {hasDisagreements && renderSideDisagreementList(side.disagreementPlaces)}
        {(decision || (link && onSelectEvidence)) && (
          <span className="flex flex-wrap items-center gap-x-2.5 text-compact text-ink-faint">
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
        )}
      </div>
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
              const expanded = expandedRows.has(row.key)
              const unchangedItems = compareUnchangedItemCount(row)
              const hasCompositeDetails = Boolean(row.compositeEntries && row.compositeEntries.length > 0)
              const earlierTinted =
                row.status === 'changed' || row.status === 'removed' || row.status === 'lost'
              const laterTinted =
                row.status === 'changed' || row.status === 'added' || row.status === 'newly-found'
              const earlierStruck = row.baseline.present && showsEarlierReading(row)
              return (
                <Fragment key={row.key}>
                  <tr className={focusFieldId === row.fieldId ? 'bg-accent-ghost/55' : undefined}>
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
                        <span className="mt-0.5 block text-compact text-ink-faint">
                          {row.itemSummary}{unchangedItems ? ` · ${unchangedItems}` : ''}
                        </span>
                      )}
                      {hasCompositeDetails && (
                        <span className="mt-1 block">
                          <QuietAction aria-expanded={expanded} onClick={() => toggleRow(row.key)}>
                            {expanded ? 'Hide details' : 'Show details'}
                          </QuietAction>
                        </span>
                      )}
                    </th>
                    <td
                      className={`min-w-0 px-4 py-3.5 align-top ${
                        earlierTinted ? 'bg-danger-soft/20' : ''
                      }`}
                    >
                      {earlierStruck ? (
                        <div className="text-ink-muted [overflow-wrap:anywhere]">
                          {compositeReading(row, 'baseline') ?? (
                            <DiffRemovedText
                              segments={row.status === 'changed' ? row.inlineSegments : null}
                              fallback={row.baseline.activeText}
                              strike
                            />
                          )}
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
                          compositeReading(row, 'target') ??
                          <DiffInsertedText segments={row.inlineSegments} fallback={row.target.activeText} />
                        ) : (
                          row.target.activeText
                        )}
                      </span>
                      {renderSideMeta(row, row.target, 'later')}
                    </td>
                  </tr>
                  {expanded && hasCompositeDetails && row.compositeEntries && (
                    <tr className="bg-surface-muted/40">
                      <td colSpan={3} className="px-4 py-3">
                        {renderCompositeBreakdown(row.compositeEntries)}
                      </td>
                    </tr>
                  )}
                </Fragment>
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
        ref={layout === 'rail' ? expandTriggerRef : undefined}
        onClick={layout === 'wide' ? dockToRail : () => setLayout('wide')}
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
          {awaitingTemplateFamilies ? (
            <div className="px-5 py-8">
              <Spinner label="Loading template revisions…" />
            </div>
          ) : templateRunReadError ? (
            <div className="flex flex-wrap items-center gap-2 px-5 py-8">
              <p role="alert" className="m-0 text-compact text-danger [overflow-wrap:anywhere]">
                {templateRunReadError}
              </p>
              {!preloadedPages && !templateTerminalRunError && (
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label="Retry loading template revisions"
                  onClick={
                    templateVerifyError
                      ? () => {
                          setVerifiedOutOfWindow((prev) => {
                            const next = new Map(prev)
                            for (const [k, v] of next) {
                              if (v.status === 'error') next.delete(k)
                            }
                            return next
                          })
                        }
                      : handleRefreshComparison
                  }
                >
                  Retry
                </Button>
              )}
              {templateTerminalRunError && (
                <Button size="sm" variant="secondary" onClick={() => setMode('runs')}>
                  Back to Results
                </Button>
              )}
            </div>
          ) : (
            <SchemaRevisionDiffView
              embedded
              layout={layout}
              projectContextId={projectContextId}
              extractionSchemaId={extractionSchemaId}
              revisions={revisionSummaries}
              initialFromRevisionId={templateFromRevisionId ?? undefined}
              initialToRevisionId={templateToRevisionId ?? undefined}
              currentRevision={currentSchema}
              preloadedRevisions={mergedRevisionsById}
              loadRevision={(revId, signal) => {
                const family = revisionFamilyById.get(revId) ?? extractionSchemaId
                if (!family) return Promise.reject(new Error('Schema family unavailable.'))
                return api.getSchemaRevision(projectContextId, family, revId, signal)
              }}
              onRevisionsChange={(fromRevisionId, toRevisionId) =>
                setTemplatePair((current) =>
                  current && current.fromRevisionId === fromRevisionId && current.toRevisionId === toRevisionId
                    ? current
                    : { fromRevisionId, toRevisionId },
                )
              }
            />
          )}
        </div>
      ) : (
        <div className="scrollbar-subtle min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className={layout === 'wide' ? 'mx-auto max-w-5xl px-8 py-7' : 'px-5 py-5'}>
            {targets.length > 1 && (
              <EarlierLaterPicker
                earlier={baselineStillBlocked ? '' : (resolvedBaselineOption?.key ?? '')}
                later={targetStillBlocked ? '' : (resolvedTargetOption?.key ?? '')}
                options={targets.map((opt) => ({ value: opt.key, label: opt.label }))}
                onEarlier={(key) => {
                  const chosen = targets.find((opt) => opt.key === key)
                  if (chosen) {
                    setTemplatePair(null)
                    // R14-1: Pin the currently resolved opposite side if it was initially inferred so changing
                    // one picker never silently alters the other picker on hosts without a URL route callback.
                    const keepTarget = !targetStillBlocked ? resolvedTargetOption : null
                    setPinnedRunRefs((prev) => ({
                      baseline: pinnedRefFromOption(chosen),
                      target: prev.target ?? (keepTarget ? pinnedRefFromOption(keepTarget) : undefined),
                    }))
                    if (!targetKeyState && keepTarget) setTargetKeyState(keepTarget.key)
                  }
                  setBaselineKeyState(key)
                }}
                onLater={(key) => {
                  const chosen = targets.find((opt) => opt.key === key)
                  if (chosen) {
                    setTemplatePair(null)
                    const keepBaseline = !baselineStillBlocked ? resolvedBaselineOption : null
                    setPinnedRunRefs((prev) => ({
                      baseline: prev.baseline ?? (keepBaseline ? pinnedRefFromOption(keepBaseline) : undefined),
                      target: pinnedRefFromOption(chosen),
                    }))
                    if (!baselineKeyState && keepBaseline) setBaselineKeyState(keepBaseline.key)
                  }
                  setTargetKeyState(key)
                }}
                onSwap={() => {
                  if (requestedFailedBlocked) return
                  swapRuns()
                }}
                swapDisabled={requestedFailedBlocked || !baselineOption || !targetOption}
                swapLabel="Swap earlier and later runs"
              />
            )}

            {diff && (
              <p className="mt-5 mb-0 text-secondary leading-relaxed text-ink-muted [overflow-wrap:anywhere]">
                {summarySentence}
                {hasTemplateChanges && (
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
                {onOpenTarget && targetOption && (targetOption.snapshotVersion === undefined || cutForOption(targetOption, targetPage) !== undefined) && (
                  <>
                    {' · '}
                    <QuietAction
                      tone="accent"
                      onClick={() =>
                        onOpenTarget(
                          targetOption.extractionId,
                          cutForOption(targetOption, targetPage),
                        )
                      }
                    >
                      Open in Results
                    </QuietAction>
                    {cutForOption(targetOption, targetPage) !== undefined && (
                      <>
                        {' · '}
                        <QuietAction
                          onClick={() => onOpenTarget(targetOption.extractionId)}
                        >
                          Review current value
                        </QuietAction>
                      </>
                    )}
                  </>
                )}
              </p>
            )}

            {provenanceBanner && (
              <div
                role="status"
                aria-label="Producing template revisions"
                className="mt-3 rounded-control border border-stale/40 bg-stale-soft/35 px-3 py-2 text-compact text-stale-ink [overflow-wrap:anywhere]"
              >
                {provenanceBanner}
              </div>
            )}

            {templateExpanded && hasTemplateChanges && (
              <div className="mt-4 space-y-3 border-l border-line pl-4">
                {templateChangeEntries.map((entry) => (
                  <div key={entry.key}>
                    {entry.label && (
                      <p className="mb-1 text-overline font-semibold text-ink-faint">{entry.label}</p>
                    )}
                    <SchemaRevisionDiffBody diff={entry.diff} filter="changed" compact />
                  </div>
                ))}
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
                <div className="flex flex-wrap items-center gap-2">
                  <QuietChoice
                    label="Filter compared fields"
                    value={filter}
                    onChange={setFilter}
                    options={filterOptions}
                  />
                  {!preloadedPages && (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label="Refresh comparison"
                      onClick={handleRefreshComparison}
                    >
                      Refresh
                    </Button>
                  )}
                  <Button
                    ref={exportTriggerRef}
                    size="sm"
                    variant="secondary"
                    aria-label="Export comparison"
                    disabled={Boolean(diff.incompatibleStrategies)}
                    title={
                      diff.incompatibleStrategies
                        ? 'Incompatible Article and Catalog runs cannot be exported as a value comparison.'
                        : undefined
                    }
                    onClick={() => setExportOpen(true)}
                  >
                    <DownloadGlyph />
                    Export
                  </Button>
                </div>
              )}
            </div>

            <div className={`mt-5 ${layout === 'wide' ? 'space-y-9' : 'space-y-6'}`}>
              {loadingRuns && (
                <div className="py-8">
                  <Spinner label="Loading runs to compare…" />
                </div>
              )}
              {runsError && (
                <div className="flex flex-wrap items-center gap-2">
                  <p role="alert" className="m-0 text-compact text-danger [overflow-wrap:anywhere]">
                    {runsError}
                  </p>
                  {blockedVerifyError && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setVerifiedOutOfWindow((prev) => {
                          const next = new Map(prev)
                          for (const [k, v] of next) {
                            if (v.status === 'error') next.delete(k)
                          }
                          return next
                        })
                      }}
                    >
                      Retry
                    </Button>
                  )}
                  {/* R16-4: Expose explicit Refresh on transient readValues, readDocumentHistory, and unpublished-snapshot errors
                      so recovery remains directly available without losing pinned selections or cache-bypass behavior. */}
                  {!preloadedPages && !blockedVerifyError && !blockedForeignRun && !blockedFailedRun && !diff && (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label="Refresh comparison"
                      onClick={handleRefreshComparison}
                    >
                      Refresh
                    </Button>
                  )}
                </div>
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
                    <QuietNote
                      title={
                        diff.stats.unreadable > 0
                          ? 'No confirmed value changes (comparison incomplete)'
                          : 'No matching fields'
                      }
                    >
                      {diff.stats.unreadable > 0
                        ? `${diff.stats.unreadable} field${diff.stats.unreadable === 1 ? '' : 's'} could not be read in both runs. Switch to All to inspect all fields.`
                        : 'Switch to All to see unchanged fields across both runs.'}
                    </QuietNote>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
      {diff && (
        <CompareExportDialog
          open={exportOpen}
          title="Export comparison"
          basis={basis}
          filteredLabel={
            filter === 'all'
              ? `All fields (${diff.stats.total})`
              : `Changed fields (${visibleGroups.reduce((sum, entry) => sum + entry.rows.length, 0)})`
          }
          allLabel={`All fields (${diff.stats.total})`}
          returnFocusRef={exportTriggerRef}
          onDismiss={() => setExportOpen(false)}
          onExport={async (format: CompareExportFormat, scope: CompareExportScope) => {
            const rowsToExport = scope === 'filtered' ? visibleGroups : allGroups.filter((entry) => entry.rows.length > 0)
            const earlierCut = baselineOption && baselinePage
              ? {
                  extractionId: baselineOption.extractionId,
                  snapshotVersion: baselinePage.snapshotVersion,
                  feedbackVersion: baselinePage.feedbackVersion,
                }
              : null
            const laterCut = targetOption && targetPage
              ? {
                  extractionId: targetOption.extractionId,
                  snapshotVersion: targetPage.snapshotVersion,
                  feedbackVersion: targetPage.feedbackVersion,
                }
              : null
            await api.exportCompare({
              diff,
              rows: rowsToExport,
              sourceDocumentName,
              earlierLabel: baselineOption?.label ?? 'Earlier run',
              laterLabel: targetOption?.label ?? 'Later run',
              scopeLabel: scope === 'filtered' ? `Filtered (${filter})` : 'All fields',
              format,
              baselineCut: earlierCut,
              targetCut: laterCut,
              revisionsById: mergedRevisionsById,
            })
          }}
        />
      )}
    </div>
  )

  if (layout === 'wide') {
    return (
      <ModalDialog
        labelledBy={headingId}
        onDismiss={dockToRail}
        className="m-auto flex h-[min(88vh,860px)] w-[min(94vw,1180px)] flex-col overflow-hidden overscroll-contain rounded-card border border-line bg-surface text-ink shadow-float backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-ink/35"
      >
        {bodyContent}
      </ModalDialog>
    )
  }

  return bodyContent
}
