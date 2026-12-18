import type { MenuItem } from './ResultsMenu'
import { isDeveloperUiEnabled } from './developerUi'
import type { EvidenceLink } from 'extraction/durable-types'
import type { SelectionChannel } from './selectionChannel'
import { RailLayout, RailPanel, WorkflowCard, type RailView } from './RailLayout'
import { PlayGlyph, RegenerateTemplateGlyph, RerunExtractionGlyph, StopGlyph } from './ui/icons'
import { Button } from './ui'
import SchemaPanel, { type SchemaPanelProps } from './SchemaPanel'
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { SchemaEditorController } from './currentSchemaRevision'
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
import ExtractionCompareView, { type CompareEvidenceContext, type CompareOpenRequest } from './ExtractionCompareView'
import type { DocumentCompareRoute } from './projectNavigation'
export type { RailView } from './RailLayout'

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
  run?: { start: () => void; available: boolean; restartUnavailableReason?: string | null } | null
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

/** An Extraction still at work: its line shows it running, with no Run beside it. */
const ACTIVE_STATUSES: ReadonlySet<ExtractionAttempt['executionStatus']> = new Set(['QUEUED', 'RUNNING', 'PAUSING', 'STOPPING'])

/** The card's own action: generating the template, or running this document's extraction. Its name is told apart from
 *  the chat step's options, which say the same things. One done once already (`again`) is an icon in the card's corner,
 *  its words the tooltip; a first one is a button with its words. */
type WorkflowAction = { label: string; icon?: ReactNode; again?: boolean; name: string; tone: 'positive' | 'secondary' | 'danger'; disabled: boolean; reason: string | null; run: () => void }
const actionVariant = { positive: 'positive', secondary: 'secondary', danger: 'outline-danger' } as const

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
  const shown = inspection.attempt ?? extraction.attempt
  const shownReader = inspection.reader
  const inspectedReading = useDurableReading(shownReader === latestReader ? null : shownReader)
  const shownReading = shownReader === latestReader ? latestReading : inspectedReading
  // The chat corrects the result Results actually displays (including local History cuts), never read-only cuts (ADR 0035).
  const shownExtractionId = shown?.extractionId ?? null
  const cutKey = `${shownExtractionId ?? ''}:${inspection.cut ? `${inspection.cut.snapshotVersion}:${inspection.cut.feedbackVersion}` : 'live'}`
  const [displayedCut, setDisplayedCut] = useState<{
    cutKey: string
    extractionId: string
    snapshotVersion: number
    feedbackVersion: number
    readOnly: boolean
  } | null>(null)
  const handleDisplayedCut = useCallback(
    (next: { extractionId: string; snapshotVersion: number; feedbackVersion: number; readOnly: boolean } | null) => {
      setDisplayedCut(next ? { ...next, cutKey } : null)
    },
    [cutKey],
  )
  const activeDisplayedCut = displayedCut?.cutKey === cutKey && displayedCut.extractionId === shownExtractionId
    ? displayedCut
    : null
  // When a linked historical/finalized review cut was requested (inspection.cut !== null), never allow
  // chat corrections while it is still loading or if loading failed (activeDisplayedCut === null).
  const awaitingLinkedCut = inspection.cut !== null && activeDisplayedCut === null
  // Distinguish (a) inspecting another Extraction (`inspection.readOnly`, where Web keeps latest
  // `control` and host-allowed `run` reachable per chatGuide) from (b) a local historical decision
  // cut opened inside Results on the latest Extraction (`localHistoricalCutReadOnly`).
  const localHistoricalCutReadOnly = !inspection.readOnly && (Boolean(activeDisplayedCut?.readOnly) || awaitingLinkedCut)
  const shownReadOnly = inspection.readOnly || localHistoricalCutReadOnly
  const shownPage = shownReading?.latestPage?.extractionId === shownExtractionId
    ? shownReading.latestPage
    : null
  const shownSnapshot = activeDisplayedCut?.snapshotVersion
    ?? (inspection.cut === null ? shownPage?.snapshotVersion ?? null : null)
  const correctionTarget = useMemo(() => shownExtractionId && !shownReadOnly
    ? { extractionId: shownExtractionId, snapshotVersion: shownSnapshot } : null, [shownExtractionId, shownSnapshot, shownReadOnly])
  // A request the template cannot hold is proposed as a template change (ADR 0037), with the chat as it is by then.
  const proposeTemplateChange = useRef(chat.proposeTemplateChange)
  useEffect(() => { proposeTemplateChange.current = chat.proposeTemplateChange })
  const corrections = useResultCorrections({
    target: correctionTarget,
    document: chatScope ? { sourceDocumentId: chatScope.sourceDocumentId, name: chatScope.name } : null,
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
  const proposed = useMemo(() => pendingCorrections && {
    key: pendingCorrections.request,
    extractionId: pendingCorrections.proposal.extractionId,
    snapshotVersion: pendingCorrections.proposal.snapshotVersion,
    changes: new Map(pendingCorrections.proposal.corrections.map((correction) => [correction.valueId, correction] as const)),
  }, [pendingCorrections])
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
  // Each workflow line's own action, reachable whatever step the chat is on: (re)generating the template, or (re)running
  // this document's extraction. What blocks one is said on it.
  const readOnly = shownReadOnly
  const [regenerating, setRegenerating] = useState<number | null>(null)
  // The next document waiting for review, as the chat's review step has it: Results offers it once a review is done.
  const [nextReview, setNextReview] = useState<NextReview | null>(null)
  const generateAction: WorkflowAction | null = !onGenerateInstructions || readOnly ? null
    : schemaSnap.generating
      ? {
          label: 'Stop generating',
          icon: <StopGlyph />,
          name: 'Stop the template generation',
          tone: 'danger',
          disabled: Boolean(schemaSnap.committingGeneration),
          reason: schemaSnap.committingGeneration ? 'Saving generated template…' : null,
          run: () => schema.cancelGeneration(),
        }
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

  const resultCount = shown && shown.extractionId === latestAttempt?.extractionId ? latestPage?.total : undefined

  return (
    <RailLayout
      open={open}
      onToggle={handleToggle}
      projectName={projectName}
      view={activeView}
      backTarget={activeView === 'compare' ? compareReturnView : 'chat'}
      onBack={() => activeView === 'compare' ? closeCompare() : handleViewChange('chat')}
      onHistory={historyAvailable ? () => handleViewChange('history') : undefined}
      headerActions={(iconButtonClass) => activeView === 'chat' ? (
        <>
          <div ref={setChatActionsSlot} className="flex shrink-0 items-center" />
          {showDeveloperUi && (
            <button type="button" className={`${iconButtonClass} w-auto px-1.5 text-overline font-bold uppercase`} title="Evidence" aria-label="Evidence"
              onClick={() => handleViewChange('evidence')}>Ev{parsedDocument ? ` ${parsedDocument.evidence_index.anchors.length}` : ''}</button>
          )}
        </>
      ) : (
        <>
          <div ref={setHeaderSlot} role="group" aria-label="Results status" hidden={activeView !== 'results'} className="flex min-w-0 flex-1 items-center gap-1" />
          <div ref={setCompareHeaderSlot} role="group" aria-label="Compare controls" hidden={activeView !== 'compare'} className="flex min-w-0 flex-1 items-center justify-end gap-1.5" />
        </>
      )}
    >
      {activeView === 'chat' && (
        <WorkflowCard
          template={schemaReady ? { nodes: schemaSnap.draft!.schemaNodes, scope: recordScope?.value } : undefined}
          generating={schemaSnap.generating}
          shown={shown}
          sourceDocumentName={sourceDocumentName}
          resultCount={resultCount}
          onView={handleViewChange}
          repeat={actions.some((action) => action.again) && (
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
          actions={actions.filter((action) => !action.again).map((action) => (
            <Button key={action.name} variant={actionVariant[action.tone]} aria-label={action.name} title={action.reason ? `${action.name}: ${action.reason}` : action.name}
              disabled={action.disabled} onClick={action.run}>{action.icon}{action.label}</Button>
          ))}
        />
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
        <RailPanel view="evidence" active={activeView}>
          <EvidenceTab document={parsedDocument} onSelectAnchor={onSelectEvidence} />
        </RailPanel>
      )}
      <RailPanel view="schema" active={activeView}>
        <SchemaPanel
          schema={schema}
          onGenerateInstructions={shownReadOnly ? undefined : onGenerateInstructions}
          onClearDraft={onClearDraft}
          sourceDocumentName={sourceDocumentName}
          sourceRepresentationId={sourceRepresentationId}
          schemaName={schemaName}
          onRenameSchema={onRenameSchema}
          recordScope={recordScope}
          proposalReview={chat.proposalReview}
          revealed={chat.revealed}
          onRegenerate={shownReadOnly ? undefined : () => setRegenerating(schemaSnap.replacementVersion)}
          onCompareRevisions={(fromRevisionId, toRevisionId) =>
            openCompare({ mode: 'template', fromRevisionId, toRevisionId })
          }
        />
      </RailPanel>
      <RailPanel view="results" active={activeView}>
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
          proposed={shownReadOnly ? null : proposed}
          onDisplayedCut={handleDisplayedCut}
        /> : <div className="flex h-full min-h-0 flex-col items-center justify-center px-6 text-center">
          <p className="m-0 text-content font-semibold text-ink">No results yet</p>
          <p className="mt-1.5 mb-0 max-w-[34ch] text-compact leading-snug text-ink-muted">
            {schemaReady ? 'Run extraction to apply the template across the source document.' : 'Create a template in the chat first, then run extraction.'}
          </p>
          {!shownReadOnly && schemaReady && <p className="mt-1.5 mb-0 max-w-full text-compact font-semibold text-ink [overflow-wrap:anywhere]">{runUnavailableReason ?? 'The chat offers Run extraction as its next step.'}</p>}
        </div>}
      </RailPanel>
      {historyAvailable && <RailPanel view="history" active={activeView}>
        {documentHistory && <div className="p-3 pb-0">{documentHistory(open && activeView === 'history')}</div>}
        <div ref={setHistorySlot} />
      </RailPanel>}
      {compareMounted && (
        <RailPanel view="compare" active={activeView}>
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
        </RailPanel>
      )}
      <RailChat
        actionsSlot={chatActionsSlot}
        chat={chat}
        schema={schema}
        sourceDocumentName={sourceDocumentName}
        onGenerate={shownReadOnly ? undefined : onGenerateInstructions}
        // A message asking for the template again opens the dialog that asks first, as the workflow line's Regenerate does.
        onRegenerate={onGenerateInstructions && schemaReady && !readOnly && !shownReadOnly ? () => setRegenerating(schemaSnap.replacementVersion) : undefined}
        recordScope={recordScope}
        run={localHistoricalCutReadOnly ? null : run && { ...run, unavailableReason: runUnavailableReason }}
        corrections={corrections}
        control={localHistoricalCutReadOnly ? null : control && (() => {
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
        readOnly={shownReadOnly}
        project={localHistoricalCutReadOnly ? null : project}
        resultsShown={open && activeView === 'results'}
        templateShown={open && activeView === 'schema'}
        onShowView={handleViewChange}
        mode={activeView === 'chat' ? 'full' : 'step'}
        onReviewFollowing={setNextReview}
      />
      {regenerating === schemaSnap.replacementVersion && onGenerateInstructions && schemaReady && !shownReadOnly && (
        <RegenerateDialog instructions={chat.instructions} nodes={schemaSnap.draft!.schemaNodes} generating={schemaSnap.generating}
          onCancel={() => setRegenerating(null)} onRegenerate={onGenerateInstructions} />
      )}
    </RailLayout>
  )
}

export default RightRail
