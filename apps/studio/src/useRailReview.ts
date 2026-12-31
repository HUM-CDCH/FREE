import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { EvidenceLink } from 'extraction/durable-types'
import type { ParsedDocument, ParsedEvidenceAnchor } from 'extraction/parsed-document'
import type { SchemaEditorController } from './currentSchemaRevision'
import type { SavedReviewCut } from './durableReviewLinks'
import type { CompareOpenRequest } from './ExtractionCompareView'
import type { RailView } from './RailLayout'
import { useResultCorrections } from './useResultCorrections'
import type { SchemaChat } from './useSchemaChat'

export type DisplayedCutInfo = SavedReviewCut & {
  extractionId: string
  readOnly: boolean
  historical?: boolean
  /** True when Results holds an explicit local cut override (including an editable intermediate snapshot). */
  pinnedCut?: boolean
}

/**
 * Resolves the review cut currently displayed by Results for History & Compare.
 * Preserves any explicit pinned cut (including editable intermediate snapshots where
 * `pinnedCut === true` and `historical === false`) as well as historical read-only cuts.
 * Once Results reports its live unpinned cut (`pinnedCut !== true` and `historical === false`,
 * e.g. after "Show the latest results"), returns `null` rather than keeping an earlier `initialCut`.
 */
export function resolveShownCut(
  activeDisplayedCut: DisplayedCutInfo | null,
  activeInitialCut: SavedReviewCut | null,
): SavedReviewCut | null {
  if (activeDisplayedCut) {
    const isPinnedOrHistorical =
      Boolean(activeDisplayedCut.pinnedCut) ||
      (activeDisplayedCut.historical ?? activeDisplayedCut.readOnly)
    return isPinnedOrHistorical
      ? {
          snapshotVersion: activeDisplayedCut.snapshotVersion,
          feedbackVersion: activeDisplayedCut.feedbackVersion,
        }
      : null
  }
  return activeInitialCut
}

/**
 * R23-4 + R26-1 + R27-1: Shared predicate for whether navigating from Compare (or History) to
 * `targetExtractionId` at `requestedCut` (`undefined` = live latest results) must remount Results
 * so any local cut override — including editable intermediate snapshots where `historical === false`
 * and `readOnly === false` — is cleared.
 */
export function shouldResetDisplayedResults(options: {
  targetExtractionId: string
  shownExtractionId: string | null
  requestedCut?: SavedReviewCut
  shownCut: SavedReviewCut | null
  localHistoricalCutReadOnly: boolean
  activeDisplayedCut: DisplayedCutInfo | null
  latestSnapshotVersion?: number | null
}): boolean {
  const {
    targetExtractionId,
    shownExtractionId,
    requestedCut,
    shownCut,
    localHistoricalCutReadOnly,
    activeDisplayedCut,
    latestSnapshotVersion = null,
  } = options
  if (targetExtractionId !== shownExtractionId) return false
  const requestedCutKey = requestedCut ? `${requestedCut.snapshotVersion}:${requestedCut.feedbackVersion}` : 'live'
  const currentShownCutKey = shownCut ? `${shownCut.snapshotVersion}:${shownCut.feedbackVersion}` : 'live'
  const hasLocalSnapshotOverride =
    Boolean(activeDisplayedCut?.pinnedCut) ||
    Boolean(activeDisplayedCut?.historical) ||
    (activeDisplayedCut !== null &&
      (latestSnapshotVersion === null || activeDisplayedCut.snapshotVersion !== latestSnapshotVersion))
  // R30-7: An explicit pinned cut (`requestedCut !== undefined`) requires read-only historical mode.
  // If Results currently holds an editable local intermediate snapshot (`historical === false`) whose
  // numeric snapshot/feedback versions happen to match `requestedCut`, remount Results so it enters
  // read-only historical mode instead of staying editable.
  const isDisplayedHistorical =
    activeDisplayedCut !== null
      ? (activeDisplayedCut.historical ?? activeDisplayedCut.readOnly)
      : localHistoricalCutReadOnly
  return (
    requestedCutKey !== currentShownCutKey ||
    (requestedCut !== undefined && !isDisplayedHistorical) ||
    (!requestedCut && (localHistoricalCutReadOnly || hasLocalSnapshotOverride))
  )
}

/** Corrections always target the cut that Results is displaying. An unresolved link
 * remains read-only, even if the latest page is already in memory. */
export function useDisplayedReview({
  extractionId, initialCut, readOnly, nonce = 0, onLive,
}: {
  extractionId: string | null
  initialCut: SavedReviewCut | null
  readOnly: boolean
  nonce?: number
  onLive?: (cut: DisplayedCutInfo) => void
}) {
  const routeCutKey = initialCut ? `${initialCut.snapshotVersion}:${initialCut.feedbackVersion}` : 'live'
  const [panel, setPanel] = useState({ extractionId, nonce, routeCutKey, instance: 0 })
  const [displayedCut, setDisplayedCut] = useState<(DisplayedCutInfo & { cutKey: string }) | null>(null)
  // Showing live results from a linked review already dropped its historical detail and restored keyboard
  // focus. Removing that link from the address must not remount the panel and discard its focus or drafts.
  // An external navigation, including Back to the same review, still opens a fresh instance.
  if (panel.extractionId !== extractionId || panel.nonce !== nonce || panel.routeCutKey !== routeCutKey) {
    const alreadyLive = initialCut === null && panel.extractionId === extractionId && panel.nonce === nonce &&
      displayedCut?.cutKey === `${panel.instance}:${panel.routeCutKey}` &&
      displayedCut.historical === false && !displayedCut.pinnedCut
    setPanel({ extractionId, nonce, routeCutKey, instance: alreadyLive ? panel.instance : panel.instance + 1 })
  }
  const cutKey = `${panel.instance}:${routeCutKey}`
  // History starts an asynchronous read. An answer to the previous prompt
  // cannot authorize a command during the read or after returning to live results.
  const [history, setHistory] = useState<{ visit: number; pending?: { cutKey: string } }>({ visit: 0 })
  const trackHistoryRead = useCallback((read: Promise<unknown>) => {
    const pending = { cutKey }
    setHistory(previous => ({ visit: previous.visit + 1, pending }))
    const done = () => setHistory(previous => previous.pending === pending ? { visit: previous.visit } : previous)
    void read.then(done, done)
  }, [cutKey])
  const current = useRef({ cutKey, onLive })
  useLayoutEffect(() => { current.current = { cutKey, onLive } }, [cutKey, onLive])
  const handleDisplayedCut = useCallback((next: DisplayedCutInfo | null) => {
    if (current.current.cutKey !== cutKey || (next && next.extractionId !== extractionId)) return
    setDisplayedCut(next ? { ...next, cutKey } : null)
    if (routeCutKey !== 'live' && next?.historical === false && !next.pinnedCut && next.extractionId === extractionId) {
      current.current.onLive?.(next)
    }
  }, [cutKey, routeCutKey, extractionId])
  const activeDisplayedCut = displayedCut?.cutKey === cutKey && displayedCut.extractionId === extractionId
    ? displayedCut : null
  const awaitingLinkedCut = initialCut !== null && activeDisplayedCut === null
  const openingHistory = history.pending?.cutKey === cutKey
  const localHistoricalCutReadOnly = !readOnly && (Boolean(activeDisplayedCut?.readOnly) || awaitingLinkedCut || openingHistory)
  const shownCut = useMemo(() => resolveShownCut(activeDisplayedCut, initialCut), [activeDisplayedCut, initialCut])
  return {
    activeDisplayedCut, handleDisplayedCut, resultsKey: panel.instance, shownCut, localHistoricalCutReadOnly,
    trackHistoryRead, historyVisit: history.visit, openingHistory,
    shownReadOnly: readOnly || localHistoricalCutReadOnly,
  }
}

/** Keep the comparison mounted across a collapse and return to the view and
 * extraction that opened it. A different document starts with a fresh comparison. */
export function useRailCompare({
  sourceDocumentId, extractionId, view, onView, onRequest, onDismiss,
}: {
  sourceDocumentId: string | null
  extractionId?: string
  view: RailView
  onView: (view: RailView, extractionId?: string) => void
  onRequest?: (request: CompareOpenRequest) => void
  onDismiss?: () => void
}) {
  const [compareRequest, setCompareRequest] = useState<CompareOpenRequest | null>(null)
  const [compareReturnView, setCompareReturnView] = useState<Exclude<RailView, 'compare'>>(extractionId ? 'results' : 'chat')
  const [returnId, setReturnId] = useState<string>()
  const [compareMounted, setCompareMounted] = useState(view === 'compare')
  const [previous, setPrevious] = useState({ sourceDocumentId, view })
  const changedDocument = previous.sourceDocumentId !== sourceDocumentId
  if (changedDocument || view !== previous.view) {
    setPrevious({ sourceDocumentId, view })
    if (changedDocument) {
      setCompareRequest(null)
      setCompareMounted(view === 'compare')
      setCompareReturnView(extractionId ? 'results' : 'chat')
      setReturnId(undefined)
    } else if (view === 'compare' && previous.view !== 'compare') {
      setCompareReturnView(previous.view)
      setCompareMounted(true)
    } else if (previous.view === 'compare' && view !== 'compare') {
      // R24-7: Dismiss the mounted Compare session when navigating away from Compare to another
      // rail view (e.g. Browser Back), while keeping Compare mounted across ordinary rail collapse
      // (where `view` remains `'compare'`).
      setCompareMounted(false)
    }
  }
  const openCompare = useCallback((request: CompareOpenRequest) => {
    if (view !== 'compare') {
      setCompareReturnView(view)
      setReturnId(extractionId)
    }
    setCompareMounted(true)
    if (onRequest) onRequest(request)
    else setCompareRequest(request)
    onView('compare')
  }, [extractionId, view, onView, onRequest])
  const closeCompare = useCallback(() => {
    setCompareMounted(false)
    onDismiss?.()
    if (compareReturnView === 'results') onView('results', returnId ?? extractionId)
    else onView(compareReturnView)
  }, [onDismiss, onView, compareReturnView, returnId, extractionId])

  return {
    compareMounted: view === 'compare' || compareMounted, setCompareMounted,
    compareRequest, setCompareRequest, compareReturnView, openCompare, closeCompare, changedDocument,
  }
}

export function useRailViewChange(
  schema: SchemaEditorController,
  onViewChange: (view: RailView, targetJobId?: string) => void,
) {
  return useCallback((nextView: RailView, targetJobId?: string) => {
    if (nextView !== 'schema') {
      const current = schema.snapshot()
      if (current.historicalPreview !== null || current.previewingRevisionId !== null) schema.closeHistoricalPreview()
    }
    if (targetJobId === undefined) onViewChange(nextView)
    else onViewChange(nextView, targetJobId)
  }, [onViewChange, schema])
}

/** A change that does not fit the template becomes a template proposal (ADR 0037).
 * Keep any one-time model pin with the request, even across a render of the conversation. */
export function useRailCorrections({
  chat, view, onView, ...options
}: Pick<Parameters<typeof useResultCorrections>[0], 'target' | 'document' | 'onSaved' | 'transport' | 'expectedModels'> & {
  chat: Pick<SchemaChat, 'proposeTemplateChange' | 'appendMessage'>
  view: RailView
  onView: (view: RailView, targetJobId?: string) => void
}) {
  const proposeTemplateChange = useRef(chat.proposeTemplateChange)
  useEffect(() => { proposeTemplateChange.current = chat.proposeTemplateChange })
  const corrections = useResultCorrections({
    ...options,
    say: chat.appendMessage,
    onTemplateChange: useCallback((...args) => { void proposeTemplateChange.current(...args) }, []),
  })
  // The changes the chat proposes show on their values in Results, as a template change shows in the Template view;
  // a new proposal opens Results unless it is already shown.
  const pendingCorrections = corrections.pending
  const proposed = useMemo(() => pendingCorrections && {
    key: pendingCorrections.request,
    extractionId: pendingCorrections.proposal.extractionId,
    snapshotVersion: pendingCorrections.proposal.snapshotVersion,
    changes: new Map(pendingCorrections.proposal.corrections.map((correction) => [correction.valueId, correction] as const)),
  }, [pendingCorrections])
  const proposalRequest = pendingCorrections?.request ?? null
  const showProposal = useEffectEvent(() => {
    if (view !== 'results' && pendingCorrections) onView('results', pendingCorrections.proposal.extractionId)
  })
  useEffect(() => { if (proposalRequest !== null) showProposal() }, [proposalRequest])
  return { corrections, proposed }
}

// A collapsed rail moves nothing on the document. Reopening follows the selected value again.
export function useSelectEvidence(
  open: boolean,
  parsedDocument: ParsedDocument | null | undefined,
  onSelectEvidence?: (anchor: ParsedEvidenceAnchor, link?: EvidenceLink) => void,
) {
  return useCallback((anchorId: string, occurrenceIds?: readonly string[], link?: EvidenceLink) => {
    if (!open || !onSelectEvidence) return
    const anchor = parsedDocument?.evidence_index.anchors.find(each => each.anchor_id === anchorId)
    if (!anchor) return
    if (!occurrenceIds) {
      onSelectEvidence(anchor, link)
    } else if (anchor.kind === 'text') {
      onSelectEvidence(
        { ...anchor, producer_observations: anchor.producer_observations.filter(occ => occurrenceIds.includes(occ.occurrence_id)) },
        link,
      )
    } else {
      onSelectEvidence(
        { ...anchor, producer_observations: anchor.producer_observations.filter(occ => occurrenceIds.includes(occ.occurrence_id)) },
        link,
      )
    }
  }, [open, parsedDocument, onSelectEvidence])
}
