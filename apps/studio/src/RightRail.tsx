import type { MenuItem } from './ResultsMenu'
import { isDeveloperUiEnabled } from './developerUi'
import type { EvidenceLink } from 'extraction/durable-types'
import type { SelectionChannel } from './selectionChannel'
import DocumentRail from './DocumentRail'
import { RailPanel, type RailView } from './RailLayout'
import { Button } from './ui'
import { TemplateExitWarning } from './projectContexts/TemplateExit'
import type { SchemaPanelProps } from './SchemaPanel'
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { SchemaEditorController } from './currentSchemaRevision'
import type { PinnedExtractionSource, DurableReviewProgress } from './durableExtractionApi'
import { DurableResults } from './DurableResults'
import { createCellDrafts } from './cellDrafts'
import { durableRailModel, reviewState, statusLine, type ReviewEvidenceLink } from './durableRailModel'
import type { ControlTarget } from './chatGuide'
import type { RailChatProps } from './RailChat'
import { continuation, PAUSE_DESCRIPTION } from './extractionControl'
import { useSchemaChat, type ChatScope } from './useSchemaChat'
import {
  shouldResetDisplayedResults,
  useDisplayedReview,
  useRailCompare,
  useRailCorrections,
  useRailViewChange,
  useSelectEvidence,
} from './useRailReview'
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
  pendingTemplate?: string
  onClearDraft: () => void | Promise<void>
  extraction: ExtractionController
  onOpenBlockingExtraction?: () => void
  inspection: ExtractionInspection
  /** The latest Extraction's reader: the banner reports its connection once admission is settled. */
  latestReader?: DurableReader | null
  /** Acknowledged Current Schema Revision, for the Results panel's comparison. */
  currentSchemaRevision: CurrentResultSchema | null
  /** Why the tab strip's Run cannot start now (its disabled title); Results' empty state says it. */
  runUnavailableReason?: string | null
  sourceDocumentName: string
  onRetryModels?: () => void
  recipients?: (NonNullable<RailChatProps['recipients']> & { binding: string }) | null
  /** The open project, whose chat this is. */
  projectName?: string | null
  sourceRepresentationId: string
  schemaName?: string | null
  onRenameSchema?: (name: string) => Promise<string | null>
  recordScope?: SchemaPanelProps['recordScope']
  /** Entries the workspace adds to the Results header's ⋯ menu: "Open latest reviewed". */
  resultsMenuItems?: readonly MenuItem[]
  /** The document's Extractions, above the shown one's own History; read only while `visible`. */
  documentHistory?: (
    visible: boolean,
    shownCut: SavedReviewCut | null,
    onOpenExtraction: (extractionId: string, cut?: SavedReviewCut) => void,
  ) => ReactNode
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
  run?: Omit<NonNullable<RailChatProps['run']>, 'unavailableReason' | 'restart'> & {
    restart?: (target: ControlTarget) => void
  } | null
  onHistoryResultOpened?: () => void
  /** Commands for the extraction displayed in Results. */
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
  onReviewField?: (extractionId: string, valueId: string, cut?: SavedReviewCut, minCut?: SavedReviewCut) => void
  previousExtractionId?: string | null
}

function RightRail({
  open,
  onToggle,
  view,
  onViewChange,
  schema,
  onGenerateInstructions,
  pendingTemplate,
  recipients,
  onClearDraft,
  extraction,
  onOpenBlockingExtraction,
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
  onHistoryResultOpened,
  onRetryModels,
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
  const selectNativeEvidence = useSelectEvidence(open, parsedDocument, onSelectEvidence)
  const showDeveloperUi = isDeveloperUiEnabled()
  // An uncertain admission is reconnected by admission; once settled, the latest reader reads again.
  const latestReading = useDurableReading(latestReader)
  const statusError = extraction.monitorError ?? latestReading?.error ?? null

  // The schema chat lives with the rail, under every tab, so its conversation and next step follow the researcher.
  const chat = useSchemaChat({ schema, sourceRepresentationId, scope: chatScope, expectedModels: recipients?.binding })
  const latestAttempt = extraction.attempt
  const schemaSnap = useSyncExternalStore(schema.subscribe, schema.snapshot)
  const shown = inspection.attempt ?? extraction.attempt
  const shownReader = inspection.reader
  const inspectedReading = useDurableReading(shownReader === latestReader ? null : shownReader)
  const shownReading = shownReader === latestReader ? latestReading : inspectedReading
  const resume = continuation(shownReading?.state)
  const executionStatus = shown?.extractionId === latestAttempt?.extractionId
    ? shown?.executionStatus : shownReading?.state?.status ?? shown?.executionStatus
  // The chat corrects the result Results actually displays (including local History cuts), never read-only cuts (ADR 0035).
  const shownExtractionId = shown?.extractionId ?? null
  // R23-4: Explicit reset nonce so requesting a live (or different) cut of the already-displayed
  // extraction from Compare remounts DurableResults and clears any local History cut override.
  const [resultsResetNonce, setResultsResetNonce] = useState(0)
  const { activeDisplayedCut, handleDisplayedCut, localHistoricalCutReadOnly, shownReadOnly, resultsKey, shownCut,
    openingHistory, trackHistoryRead, historyVisit } = useDisplayedReview({
    extractionId: shownExtractionId, initialCut: inspection.cut, readOnly: inspection.readOnly, nonce: resultsResetNonce,
    onLive: next => onOpenExtraction?.(next.extractionId),
  })
  const state = shownReading?.state
  const target = state?.selection?.id && state.extractionId === shownExtractionId
    ? { selectionId: state.selection.id, controlVersion: state.controlVersion } : undefined
  const restart = run?.restart
  const shownPage = shownReading?.latestPage?.extractionId === shownExtractionId
    ? shownReading.latestPage
    : null
  // R23-4 + R26-1 + R27-1: Reset Results via the shared predicate whenever Compare requests a
  // different cut OR live results while Results holds any local cut/snapshot override.
  const resetResultsIfCutDiffers = useCallback((extractionId: string, cut?: SavedReviewCut) => {
    if (
      shouldResetDisplayedResults({
        targetExtractionId: extractionId,
        shownExtractionId,
        requestedCut: cut,
        shownCut,
        localHistoricalCutReadOnly,
        activeDisplayedCut,
        latestSnapshotVersion: shownPage?.snapshotVersion ?? null,
      })
    ) {
      setResultsResetNonce((n) => n + 1)
    }
  }, [activeDisplayedCut, localHistoricalCutReadOnly, shownCut, shownExtractionId, shownPage?.snapshotVersion])
  const shownSnapshot = activeDisplayedCut?.snapshotVersion
    ?? (inspection.cut === null ? shownPage?.snapshotVersion ?? null : null)
  const correctionTarget = useMemo(() => shownExtractionId && !shownReadOnly
    ? { extractionId: shownExtractionId, snapshotVersion: shownSnapshot } : null, [shownExtractionId, shownSnapshot, shownReadOnly])
  // History lists the document's Extractions even when none is shown, e.g. all read an earlier source text.
  const historyAvailable = Boolean(shown || documentHistory)
  const activeView: RailView = (!showDeveloperUi && view === 'evidence') || (!historyAvailable && view === 'history') ? 'chat' : view
  const handleViewChange = useRailViewChange(schema, onViewChange)
  // R31-5: Route Studio History opens through the same reset predicate and Results transition used
  // by Compare so reopening the live run from an editable intermediate snapshot always remounts
  // DurableResults onto live state instead of leaving the older snapshot active.
  const openExtractionFromHistory = useCallback((extractionId: string, cut?: SavedReviewCut) => {
    resetResultsIfCutDiffers(extractionId, cut)
    onOpenExtraction?.(extractionId, cut)
    handleViewChange('results')
  }, [handleViewChange, onOpenExtraction, resetResultsIfCutDiffers])
  const { compareMounted, setCompareMounted, compareReturnView, compareRequest, openCompare, closeCompare } = useRailCompare({
    sourceDocumentId: sourceDocumentId ?? null, extractionId: shown?.extractionId, view: activeView,
    onView: next => handleViewChange(next), onRequest: onCompareRequest, onDismiss: () => onCompareRouteChange?.(null),
  })
  const activeCompareRequest = controlledCompareRequest !== undefined ? controlledCompareRequest : compareRequest
  const { corrections, proposed } = useRailCorrections({
    chat, view: activeView, onView: handleViewChange, target: correctionTarget, expectedModels: recipients?.binding,
    document: chatScope ? { sourceDocumentId: chatScope.sourceDocumentId, name: chatScope.name } : null,
    onSaved: useCallback(() => { void shownReader?.refresh() }, [shownReader]),
  })
  // Text typed for a cell outlives Results, which is mounted anew for each review cut (its key below).
  const [cellDrafts] = useState(createCellDrafts)
  const shownModel = useMemo(() => shownPage ? durableRailModel(shownPage, null) : null, [shownPage])
  const shownStatus = shownReading?.state && shownModel && shownPage && shown
    ? statusLine(shownReading.state, shownModel, shown.strategy === 'ARTICLE', reviewState(shownPage) === 'reviewed')
    : null

  const rail = (
    <DocumentRail
      open={open}
      onToggle={onToggle}
      projectName={projectName}
      view={activeView}
      onView={handleViewChange}
      onCompare={openCompare}
      backTarget={activeView === 'compare' ? compareReturnView : 'chat'}
      onBack={() => activeView === 'compare' ? closeCompare() : handleViewChange('chat')}
      onHistory={historyAvailable ? () => handleViewChange('history') : undefined}
      extraHeader={showDeveloperUi ? iconButtonClass => (
        <button type="button" className={`${iconButtonClass} w-auto px-1.5 text-overline font-bold uppercase`} title="Evidence" aria-label="Evidence"
          onClick={() => handleViewChange('evidence')}>Ev{parsedDocument ? ` ${parsedDocument.evidence_index.anchors.length}` : ''}</button>
      ) : undefined}
      workflow={{ shown, resultCount: shownPage?.total }}
      template={{ schema, onClearDraft, sourceDocumentName, sourceRepresentationId, schemaName, onRenameSchema, recordScope }}
      guidance={{
        chat, corrections, readOnly: shownReadOnly || !!pendingTemplate, recipients,
        executableBlocker: recipients === null
          ? onRetryModels ? 'Check the saved models before starting.' : 'Loading extraction models…'
          : null,
        readOnlyReason: openingHistory ? 'Opening saved results…'
          : pendingTemplate ? 'Finish the previous template edit to continue in chat.' : undefined,
        onGenerate: shownReadOnly || (recipients !== undefined && !recipients?.template) ? undefined : onGenerateInstructions,
        run: localHistoricalCutReadOnly ? null : run && {
          ...run, unavailableReason: runUnavailableReason ?? null,
          restart: restart && target ? () => restart(target) : undefined,
          restartUnavailableReason: resume.blocked ?? run.restartUnavailableReason,
        },
        control: localHistoricalCutReadOnly ? null : control && {
          ...control, continueBlocked: resume.blocked, continueDescription: resume.description, pauseDescription: PAUSE_DESCRIPTION,
        },
        monitored: latestAttempt && { extractionId: latestAttempt.extractionId, status: latestAttempt.executionStatus },
        latest: shown ? {
          extractionId: shown.extractionId,
          target: target && { ...target, historyVisit },
          previousExtractionId: shown.extractionId === latestAttempt?.extractionId ? previousExtractionId : null,
          // Resume uses the adopted selection, even before its first publication.
          schemaRevisionId: executionStatus === 'PAUSED' || executionStatus === 'FAILED'
            ? shownReading?.state?.selection?.schemaRevisionId ?? shown.schemaRevisionId
            : shown.schemaRevisionId,
          status: executionStatus ?? shown.executionStatus,
          progress: shownStatus && `${shownStatus.word} ${shownStatus.rest}`.trim(),
          toCheck: shownModel?.counts.toCheck ?? null,
        } : null,
        project: localHistoricalCutReadOnly ? null : project,
      }}
      alerts={<>
        {open && onRetryModels && <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2">
          <span role="alert" className="text-compact text-danger">Could not load the saved models.</span>
          <Button onClick={onRetryModels}>Retry loading models</Button>
        </div>}
        {pendingTemplate && <p role="status" className="border-b border-line px-3 py-2 text-compact">
          Finish or cancel the open edit or proposal on {schemaName ?? 'the previous template'} to switch to {pendingTemplate}.
          {chat.proposalReview.pending && <button type="button" className="ml-1 text-accent underline" onClick={chat.proposalReview.discard}>Discard proposal</button>}
        </p>}
        {open && onOpenBlockingExtraction && <div className="flex flex-col items-start gap-2 border-b border-line px-3 py-3 text-compact">
          <p role="status">{runUnavailableReason}</p>
          <Button onClick={onOpenBlockingExtraction}>Open other extraction</Button>
        </div>}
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
      </>}
      extraPanels={showDeveloperUi && (
        <RailPanel view="evidence" active={activeView}>
          <EvidenceTab document={parsedDocument} onSelectAnchor={onSelectEvidence} />
        </RailPanel>
      )}
      resultsMenuItems={resultsMenuItems}
      results={shown ? ({ headerSlot, historySlot, nextReview }) => (
        <DurableResults
          key={resultsKey}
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
          onShowResults={read => {
            trackHistoryRead(read)
            // Invalidate a pending restart at the click, before the saved page loads.
            onHistoryResultOpened?.()
            handleViewChange('results')
          }}
          onShowHistory={() => handleViewChange('history')}
          nextReview={nextReview}
          proposed={shownReadOnly ? null : proposed}
          onDisplayedCut={handleDisplayedCut}
        />
      ) : undefined}
      history={documentHistory?.(open && activeView === 'history', shownCut, openExtractionFromHistory)}
      compare={compareMounted ? compareHeaderSlot => (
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
          shownCut={shownCut}
          request={activeCompareRequest}
          headerSlot={compareHeaderSlot}
          onCompareChange={(next) => onCompareRouteChange?.(next)}
          onSelectEvidence={onCompareEvidence ?? selectNativeEvidence}
          onOpenTarget={(extractionId, cut) => {
            setCompareMounted(false)
            resetResultsIfCutDiffers(extractionId, cut)
            // R29-8: Perform one atomic navigation when the host provides `onOpenExtraction` (which
            // builds the destination Results route without `compare`); only fall back to clearing
            // `compare` separately when no extraction navigation callback is supplied.
            if (onOpenExtraction) {
              onOpenExtraction(extractionId, cut)
            } else {
              onCompareRouteChange?.(null)
            }
            handleViewChange('results')
          }}
          onReviewField={(extractionId, valueId, cut, minCut) => {
            setCompareMounted(false)
            resetResultsIfCutDiffers(extractionId, cut)
            if (onReviewField) {
              onReviewField(extractionId, valueId, cut, minCut)
            } else {
              onCompareRouteChange?.(null)
            }
            handleViewChange('results')
          }}
          onClose={() => closeCompare()}
        />
      ) : undefined}
    />
  )
  return <>
    <TemplateExitWarning
      schema={schema}
      pendingProposal={!!chat.proposalReview.pending}
      onReturn={() => {
        if (!open) onToggle()
        handleViewChange(chat.proposalReview.pending ? 'chat' : 'schema')
      }}
    />
    {rail}
  </>
}

export default RightRail
