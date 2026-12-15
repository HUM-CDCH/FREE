import type { MenuItem } from './ResultsMenu'
import { isDeveloperUiEnabled } from './developerUi'
import type { EvidenceLink } from 'extraction/durable-types'
import type { SelectionChannel } from './selectionChannel'
import PanelToggleIcon from './PanelToggleIcon'
import { ApprovedGlyph, PauseGlyph, PlayGlyph, RegenerateTemplateGlyph, RejectedGlyph, RerunExtractionGlyph, SpinnerGlyph, StopGlyph } from './ui/icons'
import { Button } from './ui'
import SchemaPanel, { type SchemaPanelProps } from './SchemaPanel'
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { SchemaEditorController } from './currentSchemaRevision'
import { nodesToTemplate } from 'extraction/schema'
import { countTemplateFields } from '../shared/template'
import type { PinnedExtractionSource, DurableReviewProgress } from './durableExtractionApi'
import { DurableResults } from './DurableResults'
import { createCellDrafts } from './cellDrafts'
import { durableRailModel, reviewState, statusLine, type ReviewEvidenceLink } from './durableRailModel'
import RailChat, { type NextReview, type RailChatProps } from './RailChat'
import RegenerateDialog from './RegenerateDialog'
import { continuation, PAUSE_DESCRIPTION } from './extractionControl'
import { useSchemaChat, type ChatScope } from './useSchemaChat'
import { useResultCorrections } from './useResultCorrections'
import type { ChatHistory } from '../shared/schemaChat.contract'
import type { CurrentResultSchema } from './resultSchema'
import { useDurableReading, type DurableReader } from './durableReader'
import type { SavedReviewCut } from './durableReviewLinks'
import type { ExtractionController } from './useExtraction'
import type { ExtractionAttempt } from '../shared/extraction.contract'
import EvidenceTab from './EvidenceTab'
import type { ParsedDocument, ParsedEvidenceAnchor } from 'extraction/parsed-document'
import { RECORD_SCOPE_WORDS } from '../shared/recordScopeWords'
import ExtractionCompareView, { type CompareEvidenceContext, type CompareOpenRequest } from './ExtractionCompareView'
import type { DocumentCompareRoute } from './projectNavigation'
/** The rail's views. The chat is its home and the only way the work goes on; the others open from it and lead back. */
export type RailView = 'chat' | 'evidence' | 'schema' | 'results' | 'history' | 'compare'

export type ExtractionInspection = {
  attempt: ExtractionAttempt | null
  /** The explicit result/decision cut to open `attempt` on; null opens its live cut. */
  cut: SavedReviewCut | null
  readOnly: boolean
  /** The inspected Extraction's pinned parsed document, or the open one while it is unknown. */
  parsedDocument: ParsedDocument | null
  /** The workspace's reader of `attempt`, which outlives the Results view; null until it is made. */
  reader: DurableReader | null
}

type RightRailProps = {
  open: boolean
  onToggle: () => void
  view: RailView
  onViewChange: (view: RailView) => void
  schema: SchemaEditorController
  onGenerateInstructions?: (instruction: string) => void
  onClearDraft: () => void | Promise<void>
  extraction: ExtractionController
  inspection: ExtractionInspection
  /** The latest Extraction's reader: the banner reports its connection once admission is settled. */
  latestReader?: DurableReader | null
  /** Acknowledged Current Schema Revision, for the Results panel's comparison. */
  currentSchemaRevision: CurrentResultSchema | null
  /** Why the tab strip's Run cannot start now (its disabled title); Results' empty state says it. */
  runUnavailableReason?: string | null
  sourceDocumentName: string
  /** The open project, whose chat this is. */
  projectName?: string | null
  sourceRepresentationId: string
  schemaName?: string | null
  onRenameSchema?: (name: string) => Promise<string | null>
  recordScope?: SchemaPanelProps['recordScope']
  /** Entries the workspace adds to the Results header's ⋯ menu: "Open latest reviewed". */
  resultsMenuItems?: readonly MenuItem[]
  /** The document's Extractions, above the shown one's own History; read only while `visible`. */
  documentHistory?: (visible: boolean) => ReactNode
  /** Set while Results shows an Extraction that is not the document's latest: opens the latest. */
  onOpenLatest?: (() => void) | null
  onValueHistory?: (extractionId: string, valueId: string, name: string) => void
  onSelectEvidence: (anchor: ParsedEvidenceAnchor, link?: EvidenceLink) => void
  /** The workspace's channel: requests to select a value come in; Results' marks and dimming go out. */
  selection: SelectionChannel
  onPinnedDocument?: (id:string,source:PinnedExtractionSource|null)=>void
  onReviewProgress?:(progress:DurableReviewProgress|null)=>void
  onReviewFinalized?:()=>void
  /** Run extraction from the chat's step, where the workspace offers it. */
  run?: { start: () => void; available: boolean } | null
  /** The latest Extraction's commands, which the chat's step offers while it can go on. */
  control?: { command: (action: 'pause' | 'resume' | 'retry' | 'stop') => void; busy: boolean } | null
  /** The project's workflow, which the chat's steps lead. */
  project?: RailChatProps['project']
  /** Where the chat is kept: with its project, the turn to this document said in it. */
  chatScope?: ChatScope | null
  projectContextId?: string
  sourceDocumentId?: string | null
  extractionSchemaId?: string | null
  onOpenExtraction?: (extractionId: string, cut?: SavedReviewCut) => void
  compareRequest?: CompareOpenRequest | null
  onCompareRequest?: (request: CompareOpenRequest) => void
  onCompareRouteChange?: (next: DocumentCompareRoute | null, replace?: boolean) => void
  onCompareEvidence?: (
    anchorId: string,
    occurrenceIds?: readonly string[],
    link?: ReviewEvidenceLink,
    context?: CompareEvidenceContext,
  ) => void
  onReviewField?: (extractionId: string, valueId: string, cut?: SavedReviewCut) => void
  previousExtractionId?: string | null
}

const VIEW_TITLES: Record<Exclude<RailView, 'chat'>, string> = {
  evidence: 'Evidence', schema: 'Template', results: 'Results', history: 'History', compare: 'Compare',
}

/** An Extraction still at work: its line shows it running, with no Run beside it. */
const ACTIVE_STATUSES: ReadonlySet<ExtractionAttempt['executionStatus']> = new Set(['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'])

const iconButtonClass ='grid size-7 shrink-0 cursor-pointer place-items-center rounded-[3px] text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink'

function HistoryIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.6h2.6M8 5v3l2 1.5" />
    </svg>
  )
}

/** The card's own action: generating the template, or running this document's extraction. Its name is told apart from
 *  the chat step's options, which say the same things. One done once already (`again`) is an icon in the card's corner,
 *  its words the tooltip; a first one is a button with its words. */
type WorkflowAction = { label: string; icon?: ReactNode; again?: boolean; name: string; tone: 'positive' | 'secondary' | 'danger'; disabled: boolean; reason: string | null; run: () => void }
const actionVariant = { positive: 'positive', secondary: 'secondary', danger: 'outline-danger' } as const

/** Where the document's workflow stands: its headline and tone, the card's tint and badge following the tone. */
type CardTone = 'done' | 'busy' | 'failed' | 'halted' | 'todo'
const STATUS_HEADLINES: Record<ExtractionAttempt['executionStatus'], readonly [string, CardTone]> = {
  QUEUED: ['Extraction queued', 'busy'], RUNNING: ['Extraction running', 'busy'], PAUSING: ['Pausing extraction…', 'busy'],
  PAUSED: ['Extraction paused', 'halted'], STOPPING: ['Stopping extraction…', 'busy'], STOPPED: ['Extraction stopped', 'halted'],
  FAILED: ['Extraction failed', 'failed'], COMPLETED: ['Extraction completed', 'done'],
}
const CARD_TINT: Record<CardTone, string> = { done: 'bg-green-soft', failed: 'bg-danger-soft', busy: 'bg-surface', halted: 'bg-surface', todo: 'bg-surface' }
const BADGE: Record<CardTone, string> = {
  done: 'bg-green', failed: 'bg-danger', busy: 'border border-line-strong bg-surface', halted: 'border border-line-strong bg-surface text-ink-muted',
  todo: 'border border-line-strong bg-surface text-compact font-bold text-ink-muted',
}

function RightRail({
  open,
  onToggle,
  view,
  onViewChange,
  schema,
  onGenerateInstructions,
  onClearDraft,
  extraction,
  inspection,
  latestReader = null,
  currentSchemaRevision,
  runUnavailableReason = null,
  sourceDocumentName,
  projectName = null,
  sourceRepresentationId,
  schemaName,
  onRenameSchema,
  recordScope,
  resultsMenuItems,
  documentHistory,
  onOpenLatest = null,
  onValueHistory,
  onSelectEvidence,
  selection,
  onPinnedDocument,
  onReviewProgress,
  onReviewFinalized,
  run = null,
  control = null,
  project = null,
  chatScope = null,
  projectContextId,
  sourceDocumentId = null,
  extractionSchemaId = null,
  onOpenExtraction,
  compareRequest: controlledCompareRequest,
  onCompareRequest,
  onCompareRouteChange,
  onCompareEvidence,
  onReviewField,
  previousExtractionId = null,
}: RightRailProps) {
  const { parsedDocument } = inspection
  // A collapsed rail moves nothing on the document; one-by-one follows its value again on expand (DurableResults).
  const selectNativeEvidence=useCallback((id:string,occurrenceIds?:readonly string[],link?:EvidenceLink)=> {
    if(!open)return
    const anchor=parsedDocument?.evidence_index.anchors.find(each=>each.anchor_id===id)
    if(!anchor)return
    if(!occurrenceIds)onSelectEvidence(anchor,link)
    else if(anchor.kind==='text')onSelectEvidence({...anchor,producer_observations:anchor.producer_observations.filter(occurrence=>occurrenceIds.includes(occurrence.occurrence_id))},link)
    else onSelectEvidence({...anchor,producer_observations:anchor.producer_observations.filter(occurrence=>occurrenceIds.includes(occurrence.occurrence_id))},link)
  },[open,parsedDocument,onSelectEvidence])
  // Collapsing or expanding takes away the button that was showing, so the one now shown takes the focus; a mount
  // moves none.
  const expandButton = useRef<HTMLButtonElement>(null)
  const collapseButton = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(open)
  useEffect(() => {
    if (wasOpen.current === open) return
    wasOpen.current = open
    const button = open ? collapseButton : expandButton
    button.current?.focus()
  }, [open])
  const showDeveloperUi = isDeveloperUiEnabled()
  // An uncertain admission is reconnected by admission; once settled, the latest reader reads again.
  const latestReading = useDurableReading(latestReader)
  const statusError = extraction.monitorError ?? latestReading?.error ?? null

  // The schema chat lives with the rail, under every tab, so its conversation and next step follow the researcher.
  const chat = useSchemaChat({ schema, sourceRepresentationId, scope: chatScope })
  const latestAttempt = extraction.attempt
  const latestPage = latestReading?.latestPage?.extractionId === latestAttempt?.extractionId ? latestReading?.latestPage ?? null : null
  const latestModel = useMemo(() => latestPage ? durableRailModel(latestPage, null) : null, [latestPage])
  const latestStatus = latestReading?.state && latestModel && latestAttempt
    ? statusLine(latestReading.state, latestModel, latestAttempt.strategy === 'ARTICLE', latestPage ? reviewState(latestPage) === 'reviewed' : false)
    : null
  const schemaSnap = useSyncExternalStore(schema.subscribe, schema.snapshot)
  const schemaReady = schemaSnap.view === 'editing'
  const schemaFieldCount = schemaReady
    ? countTemplateFields(nodesToTemplate(schemaSnap.draft!.schemaNodes))
    : 0
  const shown = inspection.attempt ?? extraction.attempt
  // The chat corrects the result Results shows, at the snapshot it shows, unless it is shown read-only (ADR 0035).
  const shownExtractionId = shown?.extractionId ?? null
  const shownSnapshot = inspection.cut?.snapshotVersion ?? null
  const correctionTarget = useMemo(() => shownExtractionId && !inspection.readOnly
    ? { extractionId: shownExtractionId, snapshotVersion: shownSnapshot } : null, [shownExtractionId, shownSnapshot, inspection.readOnly])
  const shownReader = inspection.reader
  // A request the template cannot hold is proposed as a template change (ADR 0037), with the chat as it is by then.
  const proposeTemplateChange = useRef(chat.proposeTemplateChange)
  useEffect(() => { proposeTemplateChange.current = chat.proposeTemplateChange })
  const corrections = useResultCorrections({
    target: correctionTarget,
    say: chat.appendMessage,
    onSaved: useCallback(() => { void shownReader?.refresh() }, [shownReader]),
    onTemplateChange: useCallback((instruction: string, history: ChatHistory) => { void proposeTemplateChange.current(instruction, history) }, []),
  })
  // History lists the document's Extractions even when none is shown, e.g. all read an earlier source text.
  const historyAvailable = Boolean(shown || documentHistory)
  const activeView: RailView = (!showDeveloperUi && view === 'evidence') || (!historyAvailable && view === 'history') ? 'chat' : view
  const [internalCompareRequest, setInternalCompareRequest] = useState<CompareOpenRequest | null>(null)
  const activeCompareRequest = controlledCompareRequest !== undefined ? controlledCompareRequest : internalCompareRequest
  const [compareHeaderSlot, setCompareHeaderSlot] = useState<HTMLDivElement | null>(null)
  const [compareReturnView, setCompareReturnView] = useState<Exclude<RailView, 'compare'>>(() =>
    (inspection.attempt ?? extraction.attempt) ? 'results' : 'chat',
  )
  const [prevActiveView, setPrevActiveView] = useState<RailView>(activeView)
  const [compareMounted, setCompareMounted] = useState(() => activeView === 'compare')
  const [seenCompareDoc, setSeenCompareDoc] = useState(sourceDocumentId ?? null)
  if ((sourceDocumentId ?? null) !== seenCompareDoc) {
    setSeenCompareDoc(sourceDocumentId ?? null)
    setPrevActiveView(activeView)
    setCompareMounted(activeView === 'compare')
    setCompareReturnView((inspection.attempt ?? extraction.attempt) ? 'results' : 'chat')
  } else if (activeView !== prevActiveView) {
    if (activeView === 'compare' && prevActiveView !== 'compare') {
      setCompareReturnView(prevActiveView)
    }
    setPrevActiveView(activeView)
  }
  if (activeView === 'compare' && !compareMounted) {
    setCompareMounted(true)
  }
  const closeCompare = useCallback((returnTo?: Exclude<RailView, 'compare'>) => {
    setCompareMounted(false)
    onCompareRouteChange?.(null)
    onViewChange(returnTo ?? compareReturnView)
  }, [compareReturnView, onCompareRouteChange, onViewChange])
  const openCompare = useCallback((request: CompareOpenRequest) => {
    if (activeView !== 'compare') setCompareReturnView(activeView)
    setCompareMounted(true)
    if (onCompareRequest) onCompareRequest(request)
    else setInternalCompareRequest(request)
    onViewChange('compare')
  }, [activeView, onCompareRequest, onViewChange])
  const handleViewChange = useCallback((nextView: RailView) => {
    if (nextView !== 'schema') {
      const current = schema.snapshot()
      if (current.historicalPreview !== null || current.previewingRevisionId !== null) {
        schema.closeHistoricalPreview()
      }
    }
    onViewChange(nextView)
  }, [onViewChange, schema])
  const handleToggle = useCallback(() => {
    if (open) {
      const current = schema.snapshot()
      if (current.historicalPreview !== null || current.previewingRevisionId !== null) {
        schema.closeHistoricalPreview()
      }
    }
    onToggle()
  }, [open, onToggle, schema])
  useEffect(() => {
    if (
      (!open || activeView !== 'schema') &&
      (schemaSnap.historicalPreview !== null || schemaSnap.previewingRevisionId !== null)
    ) {
      schema.closeHistoricalPreview()
    }
  }, [open, activeView, schemaSnap.historicalPreview, schemaSnap.previewingRevisionId, schema])
  const [reloadingConflict, setReloadingConflict] = useState(false)
  const reloadingConflictRef = useRef(false)
  const conflictRevisionId =
    schemaSnap.save?.status === 'conflict'
      ? (schemaSnap.save.currentRevision?.schemaRevisionId ?? null)
      : null
  const [conflictReloadError, setConflictReloadError] = useState<{
    revisionId: string | null
    message: string
  } | null>(null)
  const shownConflictReloadError =
    conflictRevisionId !== null && conflictReloadError?.revisionId === conflictRevisionId
      ? conflictReloadError.message
      : null
  async function reloadConflict() {
    if (reloadingConflictRef.current) return
    const currentSave = schema.snapshot().save
    const targetRevisionId =
      currentSave?.status === 'conflict'
        ? (currentSave.currentRevision?.schemaRevisionId ?? null)
        : null
    reloadingConflictRef.current = true
    setReloadingConflict(true)
    setConflictReloadError(null)
    try {
      await schema.reloadFromServer()
    } catch (error) {
      setConflictReloadError({
        revisionId: targetRevisionId,
        message:
          error instanceof Error
            ? error.message
            : 'Could not reload the latest template.',
      })
    } finally {
      reloadingConflictRef.current = false
      setReloadingConflict(false)
    }
  }
  // The changes the chat proposes show on their values in Results, as a template change shows in the Template view;
  // a new proposal opens Results unless it is already shown.
  const pendingCorrections = corrections.pending
  const proposed = useMemo(() => pendingCorrections && { key: pendingCorrections.request, extractionId: pendingCorrections.proposal.extractionId,
    changes: new Map(pendingCorrections.proposal.corrections.map((correction) => [correction.valueId, correction] as const)) }, [pendingCorrections])
  const proposalRequest = pendingCorrections?.request ?? null
  const showProposal = useEffectEvent(() => { if (activeView !== 'results') handleViewChange('results') })
  useEffect(() => { if (proposalRequest !== null) showProposal() }, [proposalRequest])
  // Results renders its guidance and saved versions into the History view's body.
  const [historySlot, setHistorySlot] = useState<HTMLDivElement | null>(null)
  // Results draws its status line and ⓘ ⋯ in the header's free width, where they stand in for the view's title.
  const [chatActionsSlot, setChatActionsSlot] = useState<HTMLDivElement | null>(null)
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null)
  // Text typed for a cell outlives Results, which is mounted anew for each review cut (its key below).
  const [cellDrafts] = useState(createCellDrafts)
  const scopeWord = recordScope?.value ? RECORD_SCOPE_WORDS[recordScope.value].short.toLowerCase() : null
  const schemaDetail = schemaSnap.view === 'generating' ? 'Generating…'
    : schemaReady ? [`${schemaFieldCount} field${schemaFieldCount === 1 ? '' : 's'}`, scopeWord].filter(Boolean).join(' · ')
      : 'Not created yet'
  // The schema is the project's; results are one document's, named so the chat never reads as that document's own.
  // The status leads: the line truncates, and a long file name must not push it out of view.
  const resultsDetail = `${shown ? shown.executionStatus.toLowerCase() : 'not run yet'} · ${sourceDocumentName}`
  // Each workflow line's own action, reachable whatever step the chat is on: (re)generating the template, or (re)running
  // this document's extraction. What blocks one is said on it.
  const readOnly = inspection.readOnly
  const [regenerating, setRegenerating] = useState<number | null>(null)
  // The next document waiting for review, as the chat's review step has it: Results offers it once a review is done.
  const [nextReview, setNextReview] = useState<NextReview | null>(null)
  const generateAction: WorkflowAction | null = !onGenerateInstructions || readOnly ? null
    : schemaSnap.generating
      ? { label: 'Stop generating', icon: <StopGlyph />, name: 'Stop the template generation', tone: 'danger', disabled: false, reason: null, run: () => schema.cancelGeneration() }
      : (() => {
          const reason = schemaSnap.useBlockedReason ?? (chat.asking !== null || chat.loading ? 'wait for the reply' : null)
          return schemaReady
            // Generating again asks first, as the Template view's Regenerate does.
            ? { label: 'Regenerate template', icon: <RegenerateTemplateGlyph />, again: true, name: 'Generate the template again from the document', tone: 'secondary',
                disabled: reason !== null, reason, run: () => setRegenerating(schemaSnap.replacementVersion) }
            : { label: 'Generate template', name: 'Generate the template from the document', tone: 'positive', disabled: reason !== null, reason,
                run: () => onGenerateInstructions(chat.instructions.text) }
        })()
  const latestActive = latestAttempt ? ACTIVE_STATUSES.has(latestAttempt.executionStatus) : false
  const runAction: WorkflowAction | null = !run || readOnly || latestActive ? null : (() => {
    const reason = !schemaReady ? 'create the template first' : run.available ? null : runUnavailableReason ?? 'it cannot start now'
    return latestAttempt
      ? { label: 'Re-run extraction', icon: <RerunExtractionGlyph />, again: true, name: 'Extract this document again', tone: 'secondary', disabled: reason !== null, reason, run: run.start }
      : { label: 'Run extraction', icon: <PlayGlyph />, name: 'Extract this document', tone: schemaReady ? 'positive' : 'secondary', disabled: reason !== null, reason, run: run.start }
  })()
  const actions = [generateAction, runAction].filter((action): action is WorkflowAction => action !== null)

  // The shown Extraction's state leads; before one, the template's.
  const [headline, tone]: readonly [string, CardTone] = schemaSnap.generating ? ['Generating template…', 'busy']
    : shown ? STATUS_HEADLINES[shown.executionStatus]
      : schemaReady ? ['Ready to extract', 'todo'] : ['No template yet', 'todo']
  const templateWord = schemaSnap.generating ? 'generating…' : !schemaReady ? 'not created yet'
    : shown ? RECORD_SCOPE_WORDS[shown.strategy === 'ARTICLE' ? 'document' : 'records'].short.toLowerCase() : scopeWord ?? `${schemaFieldCount} field${schemaFieldCount === 1 ? '' : 's'}`
  const resultCount = shown && shown.extractionId === latestAttempt?.extractionId ? latestPage?.total : undefined

  return (
    <>
    {!open && (
      <div className="flex h-full flex-col items-center">
        <button
          ref={expandButton}
          className="flex cursor-pointer items-center justify-center py-3 text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
          type="button"
          title="Expand panel"
          onClick={handleToggle}
        >
          <PanelToggleIcon side="right" />
        </button>
        <span className="mt-0.5 text-overline font-bold uppercase tracking-[0.14em] text-ink-muted [writing-mode:vertical-rl]">
          {activeView === 'chat' ? 'Project chat' : `Project chat · ${VIEW_TITLES[activeView]}`}
        </span>
      </div>
    )}
    {/* Collapsed, the rail keeps everything below mounted, so a collapse never destroys work in it. `hidden` beats
        `flex` only through the preflight's `[hidden] { display: none !important }`. */}
    <div hidden={!open} className="flex h-full min-h-0 flex-col">
      {/* As tall as the document's tab strip, so their bottom lines meet; the title starts at the cards' left edge. */}
      <div className="flex min-h-[52px] shrink-0 items-center gap-1 bg-navigation py-1.5 pl-3.5 pr-2">
        {activeView === 'chat' ? (
          <div className="min-w-0 flex-1">
            <h2 className="m-0 truncate text-overline font-bold uppercase tracking-[0.12em] text-ink-muted">Project chat</h2>
            {projectName && <span className="sr-only">{projectName}</span>}
          </div>
        ) : (
          <>
            {(() => {
              const backTarget: Exclude<RailView, 'compare'> = activeView === 'compare' ? compareReturnView : 'chat'
              const backText = backTarget === 'chat' ? 'Chat' : VIEW_TITLES[backTarget]
              const accessibleBack = `Back to ${backTarget === 'chat' ? 'chat' : VIEW_TITLES[backTarget]}`
              return (
                <button
                  type="button"
                  aria-label={accessibleBack}
                  title={accessibleBack}
                  onClick={() => (activeView === 'compare' ? closeCompare(backTarget) : handleViewChange('chat'))}
                  className="flex shrink-0 cursor-pointer items-center gap-1 rounded-[3px] px-1.5 py-1 text-compact font-semibold text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
                >
                  <span aria-hidden="true">←</span> {backText}
                </button>
              )
            })()}
            <h2 className="m-0 min-w-0 flex-1 truncate text-[13px] font-bold text-ink has-[~div:not(:empty):not([hidden])]:sr-only">{VIEW_TITLES[activeView]}</h2>
            <div ref={setHeaderSlot} role="group" aria-label="Results status" hidden={activeView !== 'results'} className="flex min-w-0 flex-1 items-center gap-1" />
            <div ref={setCompareHeaderSlot} role="group" aria-label="Compare controls" hidden={activeView !== 'compare'} className="flex min-w-0 flex-1 items-center justify-end gap-1.5" />
          </>
        )}
        {activeView === 'chat' && <div ref={setChatActionsSlot} className="flex shrink-0 items-center" />}
        {activeView === 'chat' && showDeveloperUi && (
          <button type="button" className={`${iconButtonClass} w-auto px-1.5 text-overline font-bold uppercase`} title="Evidence" aria-label="Evidence"
            onClick={() => handleViewChange('evidence')}>Ev{parsedDocument ? ` ${parsedDocument.evidence_index.anchors.length}` : ''}</button>
        )}
        {activeView === 'chat' && historyAvailable && (
          <button type="button" className={iconButtonClass} title="History" aria-label="History" onClick={() => handleViewChange('history')}>
            <HistoryIcon />
          </button>
        )}
        <button
          ref={collapseButton}
          className={iconButtonClass}
          type="button"
          title="Collapse panel"
          onClick={handleToggle}
        >
          <PanelToggleIcon side="right" />
        </button>
      </div>
      {activeView === 'chat' && (
        <nav aria-label="Template and results" className={`mx-3.5 mt-3.5 shrink-0 rounded-card border border-line px-3 pt-3.5 pb-2.5 ${CARD_TINT[tone]}`}>
          <div className="flex items-start gap-3">
            <span aria-hidden="true" className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-full ${BADGE[tone]}`}>
              {tone === 'done' ? <ApprovedGlyph className="text-white" /> : tone === 'failed' ? <RejectedGlyph className="text-white" />
                : tone === 'busy' ? <SpinnerGlyph /> : tone === 'halted' ? (shown?.executionStatus === 'PAUSED' ? <PauseGlyph /> : <StopGlyph />)
                  : schemaReady ? 2 : 1}
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="font-bold text-ink">{headline}</h3>
              <p className="mt-0.5 text-secondary text-ink-muted">
                Template: {templateWord}
                {resultCount != null && shown && <> · <span className="whitespace-nowrap">Results: {resultCount} {shown.strategy === 'ARTICLE' ? (resultCount === 1 ? 'field' : 'fields') : (resultCount === 1 ? 'value' : 'values')}</span></>}
              </p>
            </div>
            {/* Doing either step again. The tooltip shows at once on hover and on keyboard focus, unlike a title, and
                says what blocks the action; it opens leftwards so the rail's edge never clips it. */}
            {actions.some((action) => action.again) && (
              <div role="group" aria-label="Do again" className="flex shrink-0 gap-1.5">
                {actions.filter((action) => action.again).map((action) => (
                  <span key={action.name} className="group relative">
                    <button type="button" aria-label={action.name} aria-description={action.reason ?? undefined} disabled={action.disabled} onClick={action.run}
                      className="grid size-9 cursor-pointer place-items-center rounded-control border border-line-strong bg-surface text-ink shadow-control outline-none transition-colors hover:bg-surface-muted focus-visible:border-accent disabled:cursor-default disabled:opacity-60 [&>svg]:size-5">
                      {action.icon}
                    </button>
                    <span aria-hidden="true" className="pointer-events-none absolute top-full right-0 z-20 mt-1.5 hidden w-max max-w-56 rounded-control bg-ink px-2 py-1 text-compact font-semibold text-white shadow-control group-hover:block group-has-focus-visible:block">
                      {action.label}
                      {action.reason && <span className="block font-normal opacity-80">Not now: {action.reason}</span>}
                    </span>
                  </span>
                ))}
              </div>
            )}
          </div>
          {/* A button that does not fit takes the next row whole: no label breaks inside its button. */}
          <div className="mt-3.5 flex flex-wrap gap-2 [&>button]:min-h-9 [&>button]:flex-auto [&>button]:whitespace-nowrap [&_svg]:size-5">
            <Button aria-label={`Open template: ${schemaDetail}`} onClick={() => handleViewChange('schema')}>View template</Button>
            {actions.filter((action) => !action.again).map((action) => (
              <Button key={action.name} variant={actionVariant[action.tone]} aria-label={action.name} title={action.reason ? `${action.name}: ${action.reason}` : action.name}
                disabled={action.disabled} onClick={action.run}>{action.icon}{action.label}</Button>
            ))}
            <Button variant={shown ? 'primary' : 'secondary'} aria-label={`Open results: ${resultsDetail}`} onClick={() => handleViewChange('results')}>Open results</Button>
          </div>
        </nav>
      )}

      {/* Status belongs to the latest run, including an unanswered re-run while prior results remain visible. Mounted only
          while open, so expanding announces its alert. */}
      {open&&shown&&(extraction.admitting||extraction.retryAdmission)&&<p role="status" className="m-0 shrink-0 border-b border-line px-3 py-2 text-compact text-ink-muted">A new extraction has not been acknowledged yet. These are previous results.</p>}
      {open && statusError && <div className="flex shrink-0 flex-col items-start gap-2 border-b border-line px-3 py-3">
        <p role="alert" className="m-0 max-w-full text-compact text-danger [overflow-wrap:anywhere]">{statusError}</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={extraction.monitorError ? extraction.reconnect : () => void latestReader?.refresh()}>Reconnect</Button>
          {extraction.retryAdmission&&<Button onClick={()=>void extraction.retryAdmission?.()}>Retry original request</Button>}
        </div>
      </div>}
      {open && activeView !== 'schema' && (
        schemaSnap.save?.status === 'conflict' ? (
          <div className="flex shrink-0 flex-col items-start gap-2 border-b border-line bg-danger-soft px-3 py-2.5" role="alert">
            <p className="m-0 max-w-full text-compact text-danger [overflow-wrap:anywhere]">
              The template changed in another tab or window.
            </p>
            {shownConflictReloadError && (
              <p className="m-0 max-w-full text-compact text-danger [overflow-wrap:anywhere]">
                {shownConflictReloadError}
              </p>
            )}
            <Button
              variant="outline-danger"
              disabled={reloadingConflict}
              onClick={() => void reloadConflict()}
            >
              {reloadingConflict ? 'Reloading…' : 'Reload latest template'}
            </Button>
          </div>
        ) : schemaSnap.input !== null ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-accent-ghost px-3 py-2" role="alert">
            <p className="m-0 min-w-0 text-compact text-ink [overflow-wrap:anywhere]">
              You have an unfinished template edit.
            </p>
            <Button onClick={() => handleViewChange('schema')}>Open edit</Button>
          </div>
        ) : (schemaSnap.historicalPreview !== null || schemaSnap.previewingRevisionId !== null) ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-accent-ghost px-3 py-2" role="status">
            <p className="m-0 min-w-0 text-compact text-ink [overflow-wrap:anywhere]">
              Viewing an older template revision.
            </p>
            <Button onClick={() => schema.closeHistoricalPreview()}>Close preview</Button>
          </div>
        ) : null
      )}

      {/* Every view's body stays mounted so chat drafts and schema edit state survive leaving a view and a collapse. */}
      {showDeveloperUi && (
        <div id="rail-panel-evidence" role="region" aria-label="Evidence" tabIndex={-1} className="min-h-0 flex-1" hidden={activeView !== 'evidence'}>
          <EvidenceTab document={parsedDocument} onSelectAnchor={onSelectEvidence} />
        </div>
      )}
      <div id="rail-panel-schema" role="region" aria-label="Template" tabIndex={-1} className="template-pane min-h-0 flex-1" hidden={activeView !== 'schema'}>
        <SchemaPanel
          schema={schema}
          onGenerateInstructions={onGenerateInstructions}
          onClearDraft={onClearDraft}
          sourceDocumentName={sourceDocumentName}
          sourceRepresentationId={sourceRepresentationId}
          schemaName={schemaName}
          onRenameSchema={onRenameSchema}
          recordScope={recordScope}
          proposalReview={chat.proposalReview}
          revealed={chat.revealed}
          onRegenerate={() => setRegenerating(schemaSnap.replacementVersion)}
          onCompareRevisions={(fromRevisionId, toRevisionId) =>
            openCompare({ mode: 'template', fromRevisionId, toRevisionId })
          }
        />
      </div>
      <div id="rail-panel-results" role="region" aria-label="Results" tabIndex={-1} className="min-h-0 flex-1" hidden={activeView !== 'results'}>
        {shown ? <DurableResults
          key={`${shown.extractionId}:${inspection.cut ? `${inspection.cut.snapshotVersion}:${inspection.cut.feedbackVersion}` : 'live'}`}
          attempt={shown}
          reader={inspection.reader}
          connectionShown={inspection.reader === latestReader}
          initialCut={inspection.cut}
          drafts={cellDrafts}
          document={parsedDocument}
          documentRevisionId={sourceRepresentationId}
          currentSchema={currentSchemaRevision}
          onSchema={()=>handleViewChange('schema')}
          controlled={shown.extractionId===extraction.attempt?.extractionId}
          sourceDocumentName={sourceDocumentName}
          readOnly={inspection.readOnly}
          onEvidence={selectNativeEvidence}
          selection={selection}
          menuItems={resultsMenuItems}
          onOpenLatest={onOpenLatest}
          onValueHistory={onValueHistory}
          onCompare={openCompare}
          projectContextId={projectContextId ?? chatScope?.projectContextId ?? project?.id}
          extractionSchemaId={extractionSchemaId ?? schemaSnap.extractionSchemaId}
          onReviewProgress={onReviewProgress}
          onReviewFinalized={onReviewFinalized}
          onPinnedDocument={onPinnedDocument}
          railOpen={open}
          historySlot={historySlot}
          headerSlot={headerSlot}
          historyShown={open && activeView === 'history'}
          onShowResults={() => handleViewChange('results')}
          onShowHistory={() => handleViewChange('history')}
          nextReview={nextReview}
          proposed={proposed}
        /> : <div className="flex h-full min-h-0 flex-col items-center justify-center px-6 text-center">
          <p className="m-0 text-content font-semibold text-ink">No results yet</p>
          <p className="mt-1.5 mb-0 max-w-[34ch] text-compact leading-snug text-ink-muted">
            {schemaReady ? 'Run extraction to apply the template across the source document.' : 'Create a template in the chat first, then run extraction.'}
          </p>
          {!inspection.readOnly && schemaReady && <p className="mt-1.5 mb-0 max-w-full text-compact font-semibold text-ink [overflow-wrap:anywhere]">{runUnavailableReason ?? 'The chat offers Run extraction as its next step.'}</p>}
        </div>}
      </div>
      {historyAvailable && <div id="rail-panel-history" role="region" aria-label="History" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto" hidden={activeView !== 'history'}>
        {documentHistory && <div className="p-3 pb-0">{documentHistory(open && activeView === 'history')}</div>}
        <div ref={setHistorySlot} />
      </div>}
      {compareMounted && (
        <div id="rail-panel-compare" role="region" aria-label="Compare" tabIndex={-1} className="min-h-0 flex-1" hidden={activeView !== 'compare'}>
          <ExtractionCompareView
            projectContextId={projectContextId ?? chatScope?.projectContextId ?? project?.id ?? ''}
            sourceDocumentId={sourceDocumentId ?? chatScope?.sourceDocumentId ?? null}
            sourceDocumentName={sourceDocumentName}
            extractionSchemaId={extractionSchemaId ?? schemaSnap.extractionSchemaId}
            currentSchema={
              currentSchemaRevision
                ? {
                    ...currentSchemaRevision,
                    definition: schemaSnap.save?.status === 'saved' ? schemaSnap.draft : null,
                  }
                : null
            }
            shownExtractionId={shown?.extractionId ?? null}
            shownCut={inspection.cut}
            request={activeCompareRequest}
            headerSlot={compareHeaderSlot}
            onCompareChange={(next) => onCompareRouteChange?.(next)}
            onSelectEvidence={onCompareEvidence ?? selectNativeEvidence}
            onOpenTarget={(extractionId, cut) => {
              setCompareMounted(false)
              onCompareRouteChange?.(null)
              onOpenExtraction?.(extractionId, cut)
              handleViewChange('results')
            }}
            onReviewField={(extractionId, valueId, cut) => {
              setCompareMounted(false)
              onCompareRouteChange?.(null)
              onReviewField?.(extractionId, valueId, cut)
              handleViewChange('results')
            }}
            onClose={() => closeCompare()}
          />
        </div>
      )}
      <RailChat
        actionsSlot={chatActionsSlot}
        chat={chat}
        schema={schema}
        sourceDocumentName={sourceDocumentName}
        onGenerate={onGenerateInstructions}
        // A message asking for the template again opens the dialog that asks first, as the workflow line's Regenerate does.
        onRegenerate={onGenerateInstructions && schemaReady && !readOnly ? () => setRegenerating(schemaSnap.replacementVersion) : undefined}
        recordScope={recordScope}
        run={run && { ...run, unavailableReason: runUnavailableReason }}
        corrections={corrections}
        control={control && (() => {
          const { blocked, description } = continuation(latestReading?.state)
          return { ...control, continueBlocked: blocked, continueDescription: description, pauseDescription: PAUSE_DESCRIPTION }
        })()}
        latest={latestAttempt ? {
          extractionId: latestAttempt.extractionId,
          previousExtractionId,
          schemaRevisionId: latestAttempt.schemaRevisionId,
          status: latestAttempt.executionStatus,
          progress: latestStatus && `${latestStatus.word} ${latestStatus.rest}`.trim(),
          toCheck: latestModel?.counts.toCheck ?? null,
        } : null}
        onCompareWithPrevious={(baselineExtractionId, targetExtractionId) =>
          openCompare({ mode: 'runs', baselineExtractionId, targetExtractionId })
        }
        readOnly={inspection.readOnly}
        project={project}
        resultsShown={open && activeView === 'results'}
        templateShown={open && activeView === 'schema'}
        onShowView={handleViewChange}
        mode={activeView === 'chat' ? 'full' : 'step'}
        onReviewFollowing={setNextReview}
      />
      {regenerating === schemaSnap.replacementVersion && onGenerateInstructions && schemaReady && (
        <RegenerateDialog instructions={chat.instructions} nodes={schemaSnap.draft!.schemaNodes} generating={schemaSnap.generating}
          onCancel={() => setRegenerating(null)} onRegenerate={onGenerateInstructions} />
      )}
    </div>
    </>
  )
}

export default RightRail
