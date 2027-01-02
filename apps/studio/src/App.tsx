import {
  authenticatedFetch,
  reportAuthenticationRequired,
} from './auth/authenticatedFetch.ts'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { EvidenceLink } from 'extraction/durable-types'
import { createPortal } from 'react-dom'
import { ResponseException } from 'pdfjs-dist'
import { isEditableTarget, usePdfViewer } from './usePdfViewer'
import DocumentPane from './DocumentPane'
import RightRail from './RightRail'
import { ReviewHistory } from './DocumentRail'
import type { RailView } from './RightRail'
import type { CompareEvidenceContext, CompareOpenRequest } from './ExtractionCompareView'
import type { DocumentCompareRoute } from './projectNavigation'
import { useDurableCurrentSchemaRevision } from './useCurrentSchemaRevision'
import { templateRunBlocker } from './currentSchemaRevision'
import { SchemaSaveStatus } from './SchemaSaveStatus'
import { deleteModelOperation, requestSchema } from './api'
import {
  decodeParsedDocument,
  type ParsedDocument,
  type ParsedEvidenceAnchor,
} from 'extraction/parsed-document'
import { createSelectionChannel } from './selectionChannel'
import { boxAnchorPage } from './boxEvidence'
import { useDocumentEvidence } from './useDocumentEvidence'
import { selectedEvidenceAnchor, type SourceEvidenceLink } from './evidenceNavigation'
import { durableRequest, durableRoot, type PinnedExtractionSource, type DurableReviewProgress } from './durableExtractionApi'
import { latestReviewedMenuItems, reviewDocumentRoute, type SavedReviewCut } from './durableReviewLinks'
import { createDurableReader, useKeyedController, type ControlReceipt } from './durableReader'
import { ADMISSION_UNCERTAIN, METHOD_CHANGED, isActive, useExtraction } from './useExtraction'
import { useToast } from './useToast'
import { chatRecipients } from '../shared/modelConfig.contract'
import { modelsLine } from './methodSummary'
import { savedMethodFor, useSavedMethod, type SavedMethodSource } from './savedMethod'
import type { ExtractionStrategy } from '../shared/extraction.contract'
import { Toast } from './ui'
import type { DocumentSnapshot, ProjectContextActivitySummary } from './projectContexts/transport'
import { BatchRequestError, openBatchExtraction } from './projectContexts/batchExtractions'
import ApproveSchemaDialog from './projectContexts/ApproveSchemaDialog'
import { createPinnedApprovalTarget, type PinnedApprovalTarget } from './railWorkflow'
import type { ControlTarget, ProjectDocument } from './chatGuide'
import { useProjectBatches } from './useProjectBatches'
import { batchStoppable, stopBatchExtraction } from './stopBatchExtraction'
import { renameExtractionSchema } from './schemaRevisions'
import { defaultSchemaName } from './schemaNames'
import { executableSchemaIssue, hasCalculation, strategyOf, type RecordScope, type SchemaDefinition } from 'extraction/schema'
import { supportsDeclaredCalculations } from 'extraction/extraction-method'
import { gliformerIssues } from 'extraction/gliformer-compatibility'
import type { NavigableRoute } from './projectNavigation'
import { browserStudioPath } from './studioUrl.js'
import { extractionSchemaInitialName } from '../shared/schemaRevision.contract'
import { CHOOSE_RECORD_SCOPE } from '../shared/recordScopeWords'

/** Validate the same template and method as admission before an irreversible Stop. */
function executionBlocker(draft: SchemaDefinition, scope: RecordScope, saved: SavedMethodSource): string | null {
  const { schemaNodes } = draft
  const issue = executableSchemaIssue(schemaNodes, scope)
  if (issue) return issue.message
  const method = savedMethodFor(saved, strategyOf(scope))
  if (schemaNodes.some(hasCalculation) && !('reader' in method.settings && scope === 'document') &&
      !('article' in method.settings && supportsDeclaredCalculations(method.settings.article)))
    return 'Calculations require one record per document with full context, plain rendering and semantic verification.'
  const issues = gliformerIssues(method, schemaNodes)
  return issues.length ? `GLiFormer cannot run this extraction. ${issues[0]}.` : null
}

// The parsing service's Markdown index of the current document, built on upload.
type DocIndex =
  | { status: 'parsing' }
  | { status: 'ready'; markdown: string; document: ParsedDocument | null }
  | { status: 'error'; message: string }

async function readMarkdown(url: string, signal: AbortSignal): Promise<string> {
  const response = await authenticatedFetch(url, { signal })
  if (!response.ok)
    throw new Error(
      `Could not fetch Source Document Markdown (HTTP ${response.status}).`,
    )
  return response.text()
}

async function readParsedDocument(
  url: string,
  signal: AbortSignal,
): Promise<ParsedDocument> {
  const response = await authenticatedFetch(url, { signal })
  if (!response.ok)
    throw new Error(
      `Could not fetch parsed Source Document (HTTP ${response.status}).`,
    )
  return decodeParsedDocument(await response.json())
}

export type DocumentWorkspaceProps = {
  pdfUrl: string
  filename: string
  projectContextId: string
  sourceRepresentationId: string
  /** Whether `sourceRepresentationId` is the Source Document's current Source
      Representation Revision. An Extraction opened on an earlier one starts no
      new run: a run posts the open revision, and the document route shows
      attempts on its current one only. */
  sourceRepresentationCurrent: boolean
  markdownUrl: string
  parsedDocumentUrl: string
  extractionSchema: DocumentSnapshot['extractionSchema']
  persistedExtraction: DocumentSnapshot['latestAttempt']
  latestReviewedExtraction?: DocumentSnapshot['latestReviewed']
  /** The newest extraction across templates keeps the admission controls. */
  newestExtraction?: DocumentSnapshot['newestAttempt']
  newestTemplateExtractionId?: string
  /** Names the document for its History list; absent shows no document History. */
  sourceDocumentId?: string
  /** The explicit result/decision cut the route opened `persistedExtraction` on; absent opens its live cut. */
  persistedReviewCut?: SavedReviewCut | null
  /** The route's value link: Results selects the value once per arrival. Its Extraction is null until known. */
  routedValue?: { extractionId: string | null; key: string } | null
  /** Opens an Extraction, on `reviewCut` when one is named (a finalized review). */
  onOpenExtraction: (extractionId: string, reviewCut?: SavedReviewCut) => void
  onExtractionAdmitted?: (extractionId: string, fromExtractionId?: string) => void
  /** The current address's explicit Extraction pin, captured when a new Run starts. */
  routeExtractionId?: string
  /** Only the loader sees a retained resource fail; reported once, on open. */
  onInitialResourceLoadFailure?: () => void
  /** A run was refused because reprocessing superseded this Source Representation: read the document again, and
      keep this workspace if that read fails. */
  onSourceSuperseded?: () => void
  /** DocumentTabBar's (AppFrame.tsx) trailing slot, in its own tab-strip row —
      portalled into so the PDF controls share that row instead of a second one. */
  tabBarSlot?: HTMLElement | null
  /** The active document tab's ring slot. */
  tabRingSlot?: HTMLElement | null
  /** AppFrame's project chat column, beside the whole document area and its tabs, which the rail is portalled into so
      it reads as the project's, not this document's. Undefined (a bare workspace) keeps the rail inline; null waits. */
  chatColumn?: HTMLElement | null
  /** The open project's name, which the chat is titled with. */
  projectName?: string | null
  /** How long the first generation's automatic name may wait for its answer before the renames queued behind it go
      ahead (default 20 s; tests shorten it). */
  automaticRenameTimeoutMs?: number
  /** Set when the Project Context page's "Build your schema from a document"
   *  picker opened this document: the schema is built toward a pilot round, so the chat offers no run of this
   *  document alone. */
  fromSchemaBuilder?: boolean
  /** Pre-seeded comparison request when navigated from Batch Compare or Grid superseded row. */
  initialCompare?: CompareOpenRequest | null
  routedCompare?: DocumentCompareRoute | null
  onCompareRouteChange?: (compare: DocumentCompareRoute | null, replace?: boolean) => void
  onNavigate?: (route: NavigableRoute) => void
  /** Fired once a review is finalized (accepted) on this Extraction: this
   *  can move the project's workflow phase (extract -> validate), so the
   *  caller's persisted summary needs a refresh. */
  onReviewFinalized?: () => void
  /** The project around this document, where the caller knows it: its persisted summary and Source Documents, and a
   *  fresh read of the summary. The chat leads the project's workflow from them (pilot, approval, batch, review). */
  project?: {
    summary: ProjectContextActivitySummary
    documents: readonly ProjectDocument[]
    /** The Batch Extraction this document was opened from to review, if any. */
    roundId: string | null
    refresh: () => void
    /** Adds PDFs to the project (the chat's second trial), and whether some are still being uploaded or read. */
    addDocuments?: (files: readonly File[]) => void
    uploading?: boolean
  } | null
}

/** An admission refusal useExtraction reported through `onMethodChanged`: nothing was started. */
type RunRefusal = { message: string; code: string }

function toCompareOpenRequest(compare: DocumentCompareRoute): CompareOpenRequest {
  return compare.mode === 'runs'
    ? {
        mode: 'runs',
        baselineExtractionId: compare.baselineExtractionId,
        targetExtractionId: compare.targetExtractionId,
        baselineCut: compare.baselineCut,
        targetCut: compare.targetCut,
        basis: compare.basis,
      }
    : {
        mode: 'template',
        fromRevisionId: compare.fromRevisionId,
        toRevisionId: compare.toRevisionId,
        ...(compare.fromSchemaId ? { fromSchemaId: compare.fromSchemaId } : {}),
        ...(compare.toSchemaId ? { toSchemaId: compare.toSchemaId } : {}),
      }
}


export function DocumentWorkspace({
  pdfUrl,
  filename,
  projectContextId,
  sourceRepresentationId,
  sourceRepresentationCurrent,
  markdownUrl,
  parsedDocumentUrl,
  extractionSchema,
  persistedExtraction,
  latestReviewedExtraction = null,
  newestExtraction = null,
  newestTemplateExtractionId,
  sourceDocumentId,
  persistedReviewCut = null,
  routedValue = null,
  onOpenExtraction,
  onExtractionAdmitted,
  routeExtractionId,
  onInitialResourceLoadFailure,
  onSourceSuperseded,
  tabBarSlot = null,
  tabRingSlot = null,
  chatColumn,
  projectName = null,
  automaticRenameTimeoutMs = 20_000,
  fromSchemaBuilder = false,
  initialCompare = null,
  routedCompare = null,
  onCompareRouteChange,
  onNavigate,
  project = null,
  onReviewFinalized,
}: DocumentWorkspaceProps) {
  const source = useMemo(() => ({
    annotations: true,
    read: () => ({
      url: browserStudioPath(pdfUrl),
      wasmUrl: browserStudioPath('/assets/pdfjs-wasm/'),
    }),
    failure(error: unknown) {
      if (error instanceof ResponseException && error.status === 401)
        reportAuthenticationRequired()
      onInitialResourceLoadFailure?.()
      return error instanceof Error ? error.message : 'Unable to load the PDF.'
    },
  }), [onInitialResourceLoadFailure, pdfUrl])
  const reader = usePdfViewer(source)
  const { loadState, currentPage } = reader
  // Invalidate a pending save or settings read even if the researcher switches
  // away and back to the same document and template before it settles.
  const admissionScope = useRef(0)
  useLayoutEffect(() => {
    return () => { admissionScope.current += 1 }
  }, [sourceRepresentationId, extractionSchema?.extractionSchemaId])

  const { toast, showToast, dismissToast, holdToast, consumeSwitch } = useToast()
  const schema = useDurableCurrentSchemaRevision({
    projectContextId,
    extractionSchema,
    sourceRepresentationId,
    onCommitMessage: (message) => showToast(message),
  })
  const schemaSnap = useSyncExternalStore(schema.subscribe, schema.snapshot)
  const switchingTemplate = !!extractionSchema && schemaSnap.extractionSchemaId !== null
    && schemaSnap.extractionSchemaId !== extractionSchema.extractionSchemaId
  const [localSchemaName, setLocalSchemaName] = useState<{
    extractionSchemaId: string | null
    name: string
    baseServerName: string | null
  } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const renameQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const renameSequenceRef = useRef(0)
  const inFlightRenamesRef = useRef(0)
  const durableSchemaNameRef = useRef(extractionSchema?.name ?? null)
  const serverSchemaName =
    schemaSnap.extractionSchemaId === null
      ? null
      : (schemaSnap.schemaName ?? extractionSchema?.name ?? null)
  const serverSchemaNameRef = useRef(serverSchemaName)
  useEffect(() => {
    serverSchemaNameRef.current = serverSchemaName
    if (inFlightRenamesRef.current > 0) return
    if (schemaSnap.extractionSchemaId === null) {
      durableSchemaNameRef.current = null
      return
    }
    if (serverSchemaName !== null) {
      durableSchemaNameRef.current = serverSchemaName
    }
  }, [schemaSnap.extractionSchemaId, serverSchemaName])
  const schemaName =
    schemaSnap.extractionSchemaId === null
      ? null
      : localSchemaName !== null &&
          localSchemaName.extractionSchemaId === schemaSnap.extractionSchemaId &&
          (renaming || localSchemaName.baseServerName === serverSchemaName)
        ? localSchemaName.name
        : serverSchemaName
  function setPendingSchemaName(extractionSchemaId: string | null, name: string) {
    setLocalSchemaName({
      extractionSchemaId,
      name,
      baseServerName: serverSchemaNameRef.current,
    })
  }
  function renameSchema(extractionSchemaId: string, name: string, expectedName?: string, timeoutMs?: number): Promise<string | null> {
    inFlightRenamesRef.current += 1
    setRenaming(true)
    const sequence = ++renameSequenceRef.current
    const request = renameQueueRef.current.then(() => {
      if (timeoutMs === undefined) return renameExtractionSchema(projectContextId, extractionSchemaId, name, undefined, expectedName)
      // Counted from when the request is sent, not from when it joined the queue.
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), timeoutMs)
      return renameExtractionSchema(projectContextId, extractionSchemaId, name, abort.signal, expectedName).finally(() => clearTimeout(timer))
    })
    renameQueueRef.current = request.catch(() => undefined)
    const latest = () => sequence === renameSequenceRef.current
    return request
      .then(
        (renamed) => {
          durableSchemaNameRef.current = renamed.name
          if (latest()) {
            setLocalSchemaName({
              extractionSchemaId,
              name: renamed.name,
              baseServerName: serverSchemaNameRef.current,
            })
          }
          return null
        },
        (error: unknown) => {
          if (expectedName !== undefined) durableSchemaNameRef.current = expectedName
          if (latest()) {
            const fallback = durableSchemaNameRef.current
            setLocalSchemaName(
              fallback === null
                ? null
                : {
                    extractionSchemaId,
                    name: fallback,
                    baseServerName: serverSchemaNameRef.current,
                  },
            )
          }
          return error instanceof Error ? error.message : 'Template could not be renamed.'
        },
      )
      .finally(() => {
        inFlightRenamesRef.current = Math.max(0, inFlightRenamesRef.current - 1)
        if (inFlightRenamesRef.current === 0) setRenaming(false)
      })
  }
  const [savingForRun, setSavingForRun] = useState(false)
  const [controlling, setControlling] = useState(false)
  const [projectError, setProjectError] = useState<string | null>(null)
  // Article or Catalog is the schema's own saved record scope (the Current Schema Revision's, or the choice its next
  // save declares); null until one is chosen. The selector never changes the strategy of an active or persisted attempt.
  const nextExtractionStrategy: ExtractionStrategy | null =
    schemaSnap.recordScope === null ? null : strategyOf(schemaSnap.recordScope)
  const [railOpen, setRailOpen] = useState(true)
  const startingCompare = initialCompare ?? (routedCompare ? toCompareOpenRequest(routedCompare) : null)
  const [railView, setRailView] = useState<RailView>(() => startingCompare ? 'compare' : routedValue ? 'results' : 'chat')
  const [compareRequest, setCompareRequest] = useState<CompareOpenRequest | null>(() => startingCompare)
  const [seenInitialCompare, setSeenInitialCompare] = useState(initialCompare)
  const [seenRoutedCompareKey, setSeenRoutedCompareKey] = useState<string | null>(() =>
    routedCompare ? JSON.stringify(routedCompare) : null,
  )
  const routedCompareKey = routedCompare ? JSON.stringify(routedCompare) : null
  if (routedCompareKey !== seenRoutedCompareKey) {
    setSeenRoutedCompareKey(routedCompareKey)
    if (routedCompare) {
      setCompareRequest(toCompareOpenRequest(routedCompare))
      setRailOpen(true)
      setRailView('compare')
    } else if (railView === 'compare') {
      // R24-7: Clear the controlled compare request when external navigation (e.g. Browser Back)
      // leaves the Compare route so reopening the same comparison starts fresh and writes its URL.
      setCompareRequest(null)
      setRailView(persistedExtraction ? 'results' : 'chat')
    }
  } else if (initialCompare !== seenInitialCompare) {
    setSeenInitialCompare(initialCompare)
    if (initialCompare) {
      setCompareRequest(initialCompare)
      setRailOpen(true)
      setRailView('compare')
    }
  }
  const [rerunOrigin, setRerunOrigin] = useState<{ previousId: string; targetId: string | null } | null>(null)
  const [seenRerunDoc, setSeenRerunDoc] = useState(sourceDocumentId ?? null)
  if ((sourceDocumentId ?? null) !== seenRerunDoc) {
    setSeenRerunDoc(sourceDocumentId ?? null)
    setRerunOrigin(null)
  }
  // The History tab follows one value when set, until "Whole document"; it belongs to the document it was opened on.
  const [valueScope, setValueScope] = useState<{ sourceDocumentId: string; extractionId: string; valueId: string; name: string } | null>(null)
  const [selectedInspectionId, setSelectedInspectionId] = useState<string | null>(persistedExtraction?.extractionId ?? null)
  // A run started here offers "Review now" once it succeeds; restored or reconnected runs only say they finished. The
  // run is "started here" from the request on: `admittingRef` while its admission is awaited (an admission already
  // finished reaches onTerminal inside that await), then `pendingReportRef` by its identity.
  const pendingReportRef = useRef<string | null>(null)
  const admittingRef = useRef(false)
  const admissionOrigin=useRef<string|undefined>(undefined)
  const [docIndex, setDocIndex] = useState<DocIndex>({ status: 'parsing' })

  // Reset before children render so the previous document never flashes while
  // the effects below tear down its viewer and start the next reads.
  const [renderedSourceRepresentationId, setRenderedSourceRepresentationId] =
    useState(sourceRepresentationId)
  const [renderedExtractionId, setRenderedExtractionId] = useState(persistedExtraction?.extractionId)
  if (renderedExtractionId !== persistedExtraction?.extractionId) {
    setRenderedExtractionId(persistedExtraction?.extractionId)
    setSelectedInspectionId(persistedExtraction?.extractionId ?? null)
  }
  if (renderedSourceRepresentationId !== sourceRepresentationId) {
    setRenderedSourceRepresentationId(sourceRepresentationId)
    setSelectedInspectionId(persistedExtraction?.extractionId ?? null)
    setProjectError(null)
    if (toast?.outlivesSwitch) consumeSwitch()
    else dismissToast()
    setDocIndex({ status: 'parsing' })
  }
  useEffect(() => {
    const current = schema.snapshot()
    if (current.historicalPreview !== null || current.previewingRevisionId !== null) {
      schema.closeHistoricalPreview()
    }
  }, [sourceRepresentationId, schema])

  const indexing = docIndex.status === 'parsing'
  const documentMarkdown = docIndex.status === 'ready' ? docIndex.markdown : null
  const parsedDocument = docIndex.status === 'ready' ? docIndex.document : null

  // Read the retained canonical index separately from the viewer so it never
  // reloads the PDF or clears annotations.
  useEffect(() => {
    const abortController = new AbortController()

    void (async () => {
      setDocIndex({ status: 'parsing' })
      try {
        const parsed = await Promise.all([
          readMarkdown(markdownUrl, abortController.signal),
          readParsedDocument(parsedDocumentUrl, abortController.signal),
        ]).then(([markdown, document]) => ({ markdown, document }))
        if (!abortController.signal.aborted) {
          setDocIndex({ status: 'ready', markdown: parsed.markdown, document: parsed.document })
        }
      } catch (error) {
        if (abortController.signal.aborted) return
        setDocIndex({
          status: 'error',
          message: error instanceof Error ? error.message : 'Document indexing failed.',
        })
        onInitialResourceLoadFailure?.()
      }
    })()

    return () => abortController.abort()
  }, [markdownUrl, onInitialResourceLoadFailure, parsedDocumentUrl])


  // Front-end reset only: the durable schema remains the save target, while
  // the editor returns to its ungenerated state.
  async function resetSchema() {
    try {
      await schema.reset()
    } catch (error) {
      showToast(
        error instanceof Error
          ? error.message
          : 'Could not save the Current Template Revision.',
      )
      throw error
    }
  }

  async function handleGenerate(instruction: string, capturedModels?: string) {
    if (!recipients?.template) {
      showToast('Choose a Template model before generating a template.')
      return
    }
    if (indexing) {
      showToast('Document is still being indexed…')
      return
    }
    const hadSchema = schemaSnap.extractionSchemaId !== null
    // The tab's acknowledged head is the base: a reloaded page saves this generation only while it is still current.
    const acknowledged = schema.snapshot().save?.acknowledged ?? null
    const operationId = crypto.randomUUID() // a new user action, a new ID (spec, *Client IDs*)
    await schema.generate(async (signal, declareSourceCoverage, declareFieldDescriptions) => {
      const done = await requestSchema(
        {
          projectContextId,
          sourceRepresentationRevisionId: sourceRepresentationId,
        },
        signal,
        {
          instruction,
          operationId,
          expectedModels: capturedModels ?? recipients.binding,
          base: acknowledged && { extractionSchemaId: acknowledged.extractionSchemaId, schemaRevisionId: acknowledged.schemaRevisionId },
          recordScope: schema.snapshot().recordScope,
        },
      )
      declareSourceCoverage(done.sourceCoverage)
      declareFieldDescriptions(done.fieldDescriptions)
      return done.template
    },
      // Stop cancels the workflow; leaving the page only detaches (the controller's dispose).
      {
        cancel: () => deleteModelOperation(`suggestion:${operationId}`),
        workflowId: `suggestion:${operationId}`,
        discardRewrites: base => deleteModelOperation(`suggestion:${operationId}`, { discardNoteRewritesFor: base }),
      },
    )
    // The first successful generation initializes the Extraction Schema; it is named after its Source Document (§5).
    if (!hadSchema) {
      const extractionSchemaId = schema.snapshot().extractionSchemaId
      if (extractionSchemaId) {
        const name = defaultSchemaName(filename)
        setPendingSchemaName(extractionSchemaId, name)
        void renameSchema(extractionSchemaId, name, extractionSchemaInitialName, automaticRenameTimeoutMs)
      }
    }
  }

  function handleClipboard(event: React.ClipboardEvent<HTMLElement>) {
    if (
      isEditableTarget(event.target) ||
      (event.type !== 'paste' && !window.getSelection()?.isCollapsed)
    ) {
      event.stopPropagation()
      return
    }
    if (event.type === 'paste' && event.clipboardData.types.includes('application/pdfjs')) return
    if (event.type !== 'paste' && event.target instanceof Element && event.target.closest('.pdfViewer')) return
    event.stopPropagation()
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (!isEditableTarget(event.target)) return
    const modifier = event.ctrlKey || event.metaKey
    const key = event.key.toLowerCase()
    if (['backspace', 'delete'].includes(key) || (modifier && ['a', 'z', 'y'].includes(key))) {
      event.stopPropagation()
    }
  }

  const schemaReady = !switchingTemplate && schemaSnap.view === 'editing'
  const railOnResultsRef = useRef(false)
  // The document pane shows the PDF or the parsed Markdown.
  const [documentView, setDocumentView] = useState<'pdf' | 'markdown'>('pdf')

  const saved = useSavedMethod()
  const recipients = saved.state.status === 'ready'
    ? { ...chatRecipients(saved.state.config, saved.state.deployment), extraction: modelsLine(saved.state.config.extractionModels, saved.state.deployment, saved.state.listing) }
    : null
  // Keep the choices shown when the user asked to run. A refresh can discover a
  // different destination even before admission has a chance to check the method.
  const displayedModels = saved.state.status === 'ready' ? saved.state.config.extractionModels : null
  const modelBinding = displayedModels ? JSON.stringify([displayedModels.fields, displayedModels.reasoning]) : undefined
  async function refreshRunSettings() {
    // An Apply can interrupt a read in flight.
    const current = (await saved.refresh()) ?? (await saved.refresh())
    if (!current) throw new Error('Saved extraction settings could not be read. Nothing was started.')
    const { fields, reasoning } = current.config.extractionModels
    if (!displayedModels || fields !== displayedModels.fields || reasoning !== displayedModels.reasoning) {
      throw new Error('Check the updated extraction models and start again. Nothing was started.')
    }
    return current
  }
  // The last refusal useExtraction reported for the run in flight; runExtraction reads it after a null acknowledgement.
  const refusalRef = useRef<RunRefusal | null>(null)
  const reviewTarget = sourceRepresentationId
    ? { sourceRepresentationId, schemaRevisionId: schemaSnap.extractableSchemaRevisionId }
    : null
  // Nothing started. The refresh either keeps this Source Representation, now no longer current (Run is then
  // disabled), or moves to the reprocessed one; either way the notice outlives that switch.
  const onSuperseded = () => {
    showToast('This document has been reprocessed — no new Extraction was started', {
      outlivesSwitch: true,
      durationMs: 6000,
    })
    onSourceSuperseded?.()
  }
  /** The completion notice (decision 04): one toast, no dialog. With `reviewNow` (a run started here that succeeded) it
   *  offers "Review now", which opens the rail (collapsed during the run, say) on the Results tab, and stays eight
   *  seconds. */
  function showCompletion(isRerun: boolean, reviewNow: boolean) {
    const reviewingLatest = railOnResultsRef.current
    showToast(
      reviewingLatest ? 'Extraction complete — saved values are ready to review.'
        : isRerun ? '↻ Re-run complete — review it in the Results tab' : '✓ Extraction complete — review it in the Results tab',
      reviewNow && !reviewingLatest ? { durationMs: 8000, action: { label: 'Review now', onAction: () => { setSelectedInspectionId(null); setRailOpen(true); setRailView('results') } } } : undefined,
    )
  }
  // The newest Extraction on the shown Source Representation keeps the run controls.
  const newestHere = newestExtraction && newestExtraction.sourceRepresentationRevisionId === sourceRepresentationId ? newestExtraction : null
  // A different template can block a single run without becoming the target of Results or chat.
  // An explicit History route always opens its own Extraction.
  const otherTemplateId = newestHere && extractionSchema &&
    newestHere.extractionSchema.extractionSchemaId !== extractionSchema.extractionSchemaId &&
    newestHere.extractionId !== persistedExtraction?.extractionId ? newestHere.extractionId : null
  const extraction = useExtraction({
    schemaReady,
    indexing,
    initialAttempt: newestHere ?? persistedExtraction,
    documentKey: sourceRepresentationId,
    reviewTarget,
    // Completion preserves the rail tab and inspected snapshot; it says so in one toast, whose "Review now" (a run started
    // here that succeeded) opens Results.
    onTerminal: (attempt, isRerun) => {
      if (attempt.extractionId === otherTemplateId) return
      // While a run started here is being admitted, the only monitor that can finish is that run's own: starting it
      // stopped any other.
      const reported = admittingRef.current || pendingReportRef.current === attempt.extractionId
      if (reported) pendingReportRef.current = null
      if (attempt.executionStatus === 'STOPPED')
        showToast('Extraction stopped — its saved values and decisions remain in Results')
      else if (attempt.executionStatus === 'FAILED')
        showToast('Extraction failed — its saved values remain in Results, where Retry continues it')
      else
        showCompletion(isRerun, reported)
    },
    onError: (message) => showToast(message, { durationMs: 6000 }),
    onSuperseded,
    onPinsInvalid: (message) => {
      void (async () => {
        try {
          const outcome = await schema.sync()
          project?.refresh()
          if (outcome === 'adopted') {
            showToast('Template updated to the latest revision. Run again.', { durationMs: 6000 })
          } else if (outcome === 'reset') {
            showToast('The template was deleted in another tab or window.', { durationMs: 6000 })
          } else if (outcome === 'conflict') {
            showToast('The template changed elsewhere. Reload the latest template to run.', { durationMs: 6000 })
          } else {
            showToast(message, { durationMs: 6000 })
          }
        } catch {
          showToast(message, { durationMs: 6000 })
        }
      })()
    },
    onMethodChanged: (message, code) => {
      refusalRef.current = { message, code }
    },
    onInProgress: (message, extractionId) =>
      showToast(message, { durationMs: 8000, action: { label: 'Open it', onAction: () => onOpenExtraction(extractionId) } }),
    onAdmissionUncertain: (extractionId) => {
      pendingReportRef.current = extractionId
      showToast(ADMISSION_UNCERTAIN, { durationMs: 6000 })
    },
    // The researcher asked for this run, so it is what they now inspect; a refused one leaves the routed view.
    onAdmitted: (attempt)=>{setSelectedInspectionId(null);onExtractionAdmitted?.(attempt.extractionId,admissionOrigin.current)},
  })



  // The Current Schema Revision is the acknowledged durable revision; unsaved
  // editor changes never move it, so they cannot mark a result as previous.
  const acknowledgedRevision = switchingTemplate ? null : schemaSnap.save?.acknowledged ?? extractionSchema
  const savedDraft = schemaSnap.save?.status === 'saved' ? schemaSnap.draft : null
  const currentSchemaRevision = useMemo(
    () => acknowledgedRevision
      ? {
          schemaRevisionId: acknowledgedRevision.schemaRevisionId,
          revisionNumber: acknowledgedRevision.revisionNumber,
          extractionSchemaId: acknowledgedRevision.extractionSchemaId,
          recordScope: acknowledgedRevision.recordScope,
          definition: savedDraft,
        }
      : null,
    [acknowledgedRevision, savedDraft],
  )

  const otherAttempt = extraction.attempt?.extractionId === otherTemplateId ? extraction.attempt : null
  const otherBlocking = otherAttempt && !['COMPLETED', 'STOPPED'].includes(otherAttempt.executionStatus) ? otherAttempt : null
  const latestAttempt = otherAttempt ? null : extraction.attempt
  const running =
    latestAttempt?.executionStatus === 'QUEUED' ||
    latestAttempt?.executionStatus === 'RUNNING'
  /** Opens an Extraction from History. Opening the routed one again re-inspects it after a run or "Review now" showed the
   *  latest; another one is pinned by its route once it opens. */
  const openFromHistory = (extractionId: string, cut?: SavedReviewCut) => {
    if (extractionId === persistedExtraction?.extractionId) setSelectedInspectionId(extractionId)
    setCompareRequest(null)
    setSeenRoutedCompareKey(null)
    onOpenExtraction(extractionId, cut)
  }
  const pinnedAttempt = persistedExtraction && selectedInspectionId === persistedExtraction.extractionId &&
    persistedExtraction.extractionId !== latestAttempt?.extractionId ? persistedExtraction : null
  const inspectedAttempt = pinnedAttempt ?? latestAttempt
  const blockingAttempt = otherBlocking ??
    (pinnedAttempt && latestAttempt && !['COMPLETED', 'STOPPED'].includes(latestAttempt.executionStatus) ? latestAttempt : null)
  // History lists read again when the shown or the latest Extraction, or the latest one's status, changes.
  const historyRefreshKey = `${inspectedAttempt?.extractionId}:${latestAttempt?.extractionId}:${latestAttempt?.executionStatus}`
  // One reader per Extraction: the latest one's, and the inspected one's while that is another.
  const monitored = otherBlocking ?? latestAttempt
  const latestReader = useKeyedController(monitored?.extractionId ?? null, () => createDurableReader(monitored!))
  const inspectedId = inspectedAttempt && inspectedAttempt.extractionId !== latestAttempt?.extractionId ? inspectedAttempt.extractionId : null
  const inspectedReader = useKeyedController(inspectedId, () => createDurableReader(inspectedAttempt!))
  const { acceptDurableStatus } = extraction
  // The run button's status comes from the latest reader; useExtraction stays its sink, which announces the end once.
  useEffect(() => latestReader?.subscribe(() => {
    const { state } = latestReader.snapshot()
    if (state) acceptDurableStatus(latestReader.extractionId, state.status)
  }), [latestReader, acceptDurableStatus])
  useEffect(() => {
    railOnResultsRef.current = railOpen && railView === 'results' && inspectedAttempt?.extractionId === latestAttempt?.extractionId
  }, [railOpen, railView, inspectedAttempt?.extractionId, latestAttempt?.extractionId])
  // A routed cut (a finalized review) applies to the routed Extraction only. Ordinary inspection opens the live cut.
  const inspectionCut: SavedReviewCut | null = inspectedAttempt?.extractionId === persistedExtraction?.extractionId ? persistedReviewCut : null
  // A restart is a destructive command on the inspected run. Leaving that
  // inspection while it checks the settings must cancel the pending Stop.
  const restartScope = useRef(0)
  const invalidateRestart = useCallback(() => { restartScope.current += 1 }, [])
  useLayoutEffect(() => invalidateRestart, [invalidateRestart,
    sourceRepresentationId, sourceRepresentationCurrent, extractionSchema?.extractionSchemaId, inspectedAttempt?.extractionId, routeExtractionId,
    inspectionCut?.snapshotVersion, inspectionCut?.feedbackVersion, blockingAttempt?.extractionId])
  // The document's latest is another Extraction: the latest here, or the newest on a later Source Representation.
  // Admission looks across templates. Navigation from an older result stays
  // on its template, even if a different one now owns the admission guard.
  const newerExtractionId = pinnedAttempt ? latestAttempt?.extractionId ?? newestTemplateExtractionId
    : newestExtraction && !newestHere && newestExtraction.extractionId !== inspectedAttempt?.extractionId
      ? newestTemplateExtractionId ?? (newestExtraction.extractionSchema.extractionSchemaId === extractionSchema?.extractionSchemaId
          ? newestExtraction.extractionId : null)
      : null
  const [retainedSource,setRetainedSource]=useState<{id:string;source:PinnedExtractionSource}|null>(null)
  const [comparePinnedSource, setComparePinnedSource] = useState<{ extractionId: string; source: PinnedExtractionSource } | null>(null)
  const [compareFocusAnchorId, setCompareFocusAnchorId] = useState<string | null>(null)
  const [seenCompareRep, setSeenCompareRep] = useState(sourceRepresentationId)
  if (sourceRepresentationId !== seenCompareRep) {
    setSeenCompareRep(sourceRepresentationId)
    if (comparePinnedSource !== null) setComparePinnedSource(null)
    if (compareFocusAnchorId !== null) setCompareFocusAnchorId(null)
  }
  if (railView !== 'compare') {
    if (comparePinnedSource !== null) setComparePinnedSource(null)
    if (compareFocusAnchorId !== null) setCompareFocusAnchorId(null)
  }
  const compareSourceCacheRef = useRef(new Map<string, PinnedExtractionSource>())
  const compareSourceRequestRef = useRef<{ seq: number; controller: AbortController } | null>(null)
  const compareSourceSeqRef = useRef(0)
  const pendingCompareHighlightRef = useRef<{
    extractionId: string | null
    anchorId: string
    occurrenceIds?: readonly string[]
    link?: EvidenceLink
  } | null>(null)
  const [durableReviewProgress,setDurableReviewProgress]=useState<DurableReviewProgress|null>(null)
  const onPinnedDocument=useCallback((id:string,source:PinnedExtractionSource|null)=> {
    setRetainedSource(previous=>source?{id,source}:previous?.id===id?null:previous)
  },[])
  const activeCompareSource = railView === 'compare' ? comparePinnedSource : null
  const inspectionSource=activeCompareSource?.source??(retainedSource?.id===inspectedAttempt?.extractionId?retainedSource?.source:null)
  const inspectionDocument=inspectionSource?.document??parsedDocument
  // Results and the document pane talk through one channel: value requests go to Results; its marks and one-by-one's
  // dimming come back.
  const [selection] = useState(createSelectionChannel)
  // A value link asks Results for its value once per arrival, as soon as its Extraction is known. Leaving it, or
  // another value, withdraws an ask not taken yet; a layout effect, so before Results' effects in the same commit.
  const routedKey = routedValue?.key ?? null, routedExtractionId = routedValue?.extractionId ?? null
  useLayoutEffect(() => {
    if (routedKey === null || !routedExtractionId) return
    const seq = selection.select(routedKey, true, routedExtractionId)
    return () => selection.consume(seq)
  }, [selection, routedKey, routedExtractionId])
  const openEvidenceResults = useCallback(() => {
    setRailOpen(true)
    setRailView('results')
  }, [])
  const { pane, selectPdfEvidence, selectMarkdownEvidence } = useDocumentEvidence({
    reader, parsedDocument: inspectionDocument, markdown: inspectionSource?.markdown ?? documentMarkdown,
    extractionId: inspectedAttempt?.extractionId ?? null, selection, onSelectMark: openEvidenceResults,
    documentView, onView: setDocumentView, active: railOpen && railView === 'results',
    compareFocusAnchorId: railOpen && railView === 'compare' ? compareFocusAnchorId : null,
  })
  const selectEvidenceAnchor = useCallback((anchor: ParsedEvidenceAnchor, link?: SourceEvidenceLink) => {
    if (selectMarkdownEvidence(anchor, link)) return
    setDocumentView('pdf')
    selectPdfEvidence(anchor, link)
  }, [selectPdfEvidence, selectMarkdownEvidence, setDocumentView])

  const locateCompareAnchor = useCallback(
    (doc: ParsedDocument | null, anchorId: string, occurrenceIds?: readonly string[], link?: EvidenceLink) => {
      const anchor = selectedEvidenceAnchor(doc, anchorId, occurrenceIds, link)
      if (!anchor) return false
      const currentMarkdown = inspectionSource?.markdown ?? documentMarkdown
      if (documentView === 'markdown' && currentMarkdown && anchor.kind === 'text' && boxAnchorPage(anchor.anchor_id) === null) {
        setCompareFocusAnchorId(anchor.anchor_id)
        return true
      }
      setCompareFocusAnchorId(null)
      if (documentView === 'markdown') setDocumentView('pdf')
      selectPdfEvidence(anchor, link)
      return true
    },
    [documentMarkdown, documentView, inspectionSource?.markdown, selectPdfEvidence, setDocumentView],
  )

  useEffect(() => () => {
    compareSourceRequestRef.current?.controller.abort()
    compareSourceRequestRef.current = null
    pendingCompareHighlightRef.current = null
  }, [railView, sourceRepresentationId])

  useEffect(() => {
    const pending = pendingCompareHighlightRef.current
    if (!pending || railView !== 'compare') return
    const targetDoc =
      pending.extractionId === null
        ? parsedDocument
        : comparePinnedSource?.extractionId === pending.extractionId
          ? comparePinnedSource.source.document
          : null
    if (!targetDoc) return
    pendingCompareHighlightRef.current = null
    locateCompareAnchor(targetDoc, pending.anchorId, pending.occurrenceIds, pending.link)
  }, [comparePinnedSource, locateCompareAnchor, parsedDocument, railView])

  const handleCompareEvidence = useCallback(
    (
      anchorId: string,
      occurrenceIds?: readonly string[],
      link?: EvidenceLink,
      context?: CompareEvidenceContext,
    ) => {
      const reqSeq = ++compareSourceSeqRef.current
      compareSourceRequestRef.current?.controller.abort()
      pendingCompareHighlightRef.current = null
      // An anchor ID can recur at a different location after reprocessing. The opened
      // document may be an earlier reading even when the clicked side is current.
      const existsInCurrent = Boolean(selectedEvidenceAnchor(parsedDocument, anchorId, occurrenceIds, link))
      const needsPinnedSource = !sourceRepresentationCurrent || context?.currentSource !== true || !existsInCurrent

      if (!needsPinnedSource || !context?.extractionId) {
        compareSourceRequestRef.current = null
        if (comparePinnedSource !== null) {
          pendingCompareHighlightRef.current = existsInCurrent
            ? { extractionId: null, anchorId, occurrenceIds, link }
            : null
          setComparePinnedSource(null)
          if (!existsInCurrent) {
            showToast('Could not locate that passage in the document.', { durationMs: 5000 })
          }
          return
        }
        pendingCompareHighlightRef.current = null
        if (!locateCompareAnchor(parsedDocument, anchorId, occurrenceIds, link)) {
          showToast('Could not locate that passage in the document.', { durationMs: 5000 })
        }
        return
      }

      const cached = compareSourceCacheRef.current.get(context.extractionId)
      if (cached) {
        compareSourceRequestRef.current = null
        pendingCompareHighlightRef.current = { extractionId: context.extractionId, anchorId, occurrenceIds, link }
        setComparePinnedSource({ extractionId: context.extractionId, source: cached })
        return
      }

      const controller = new AbortController()
      compareSourceRequestRef.current = { seq: reqSeq, controller }
      void durableRequest<PinnedExtractionSource>(
        `${durableRoot(context.extractionId)}/source`,
        undefined,
        controller.signal,
      ).then(
        (raw) => {
          if (controller.signal.aborted || compareSourceSeqRef.current !== reqSeq) return
          const decoded: PinnedExtractionSource = {
            ...raw,
            document: decodeParsedDocument(raw.document),
          }
          compareSourceCacheRef.current.set(context.extractionId, decoded)
          pendingCompareHighlightRef.current = { extractionId: context.extractionId, anchorId, occurrenceIds, link }
          setComparePinnedSource({ extractionId: context.extractionId, source: decoded })
        },
        () => {
          if (controller.signal.aborted || compareSourceSeqRef.current !== reqSeq) return
          showToast('Could not locate that passage in the document.', { durationMs: 5000 })
        },
      )
    },
    [comparePinnedSource, locateCompareAnchor, parsedDocument, showToast, sourceRepresentationCurrent],
  )

  const handleCompareRouteChange = useCallback(
    (next: DocumentCompareRoute | null, explicitReplace?: boolean) => {
      if (!onCompareRouteChange) return
      const nextKey = next ? JSON.stringify(next) : null
      if (nextKey === routedCompareKey) return
      const replace = explicitReplace ?? (next !== null && routedCompareKey !== null)
      setSeenRoutedCompareKey(nextKey)
      onCompareRouteChange(next, replace)
    },
    [onCompareRouteChange, routedCompareKey],
  )

  const handleReviewField = useCallback(
    (extractionId: string, valueId: string, cut?: SavedReviewCut, minCut?: SavedReviewCut) => {
      compareSourceRequestRef.current?.controller.abort()
      pendingCompareHighlightRef.current = null
      setComparePinnedSource(null)
      setCompareFocusAnchorId(null)
      // R32-4 + R33-4: Bind the one-shot field selection to the exact requested cut (`null` for
      // live run, with an optional minimum snapshot/feedback version floor) so an async reopen or
      // stale cached live page cannot consume it prematurely on an older snapshot.
      selection.select(valueId, true, extractionId, undefined, {
        cut: cut ?? null,
        ...(minCut ? { minCut } : {}),
      })
      setRailView('results')
      const sameExtraction =
        extractionId === inspectedAttempt?.extractionId &&
        (cut?.snapshotVersion ?? null) === (inspectionCut?.snapshotVersion ?? null) &&
        (cut?.feedbackVersion ?? null) === (inspectionCut?.feedbackVersion ?? null)
      setCompareRequest(null)
      if (!sameExtraction) {
        if (extractionId === persistedExtraction?.extractionId) setSelectedInspectionId(extractionId)
        setSeenRoutedCompareKey(null)
        onOpenExtraction(extractionId, cut)
      } else {
        handleCompareRouteChange(null, false)
      }
    },
    [
      handleCompareRouteChange,
      inspectedAttempt?.extractionId,
      inspectionCut?.feedbackVersion,
      inspectionCut?.snapshotVersion,
      onOpenExtraction,
      persistedExtraction?.extractionId,
      selection,
    ],
  )

  /** Save pending edits and pin the displayed PDF recipients. Retry a method refusal at most once
   *  with unchanged recipients (ADR 0015). A failed admission leaves the revision saved. */
  async function runExtraction(restart?: { extractionId: string; expectedVersion: number; revisionId: string; scope: number }) {
    if (!displayedModels || savingForRun || (!restart && !extraction.canRun) || !sourceRepresentationCurrent || switchingTemplate) return
    const priorExtractionId = inspectedAttempt?.extractionId ?? null
    admissionOrigin.current=routeExtractionId
    setSavingForRun(true)
    setRailOpen(true)
    if (!restart) setRailView('results')
    const targetSourceRepresentationId = sourceRepresentationId
    const scope = admissionScope.current
    const stillHere = () => admissionScope.current === scope && (!restart || restart.scope === restartScope.current)
    try {
      const revision = await schema.prepareUse()
      if (!stillHere()) return
      // The saved revision's own scope decides what a run is; admission refuses any other.
      if (revision.recordScope === null) throw new Error(`${CHOOSE_RECORD_SCOPE} in the template header before extraction.`)
      const strategy = strategyOf(revision.recordScope)
      const target = { sourceRepresentationId: targetSourceRepresentationId, schemaRevisionId: revision.schemaRevisionId }
      for (let round = 0; round < 2; round += 1) {
        const savedState = await refreshRunSettings()
        if (!stillHere()) return
        if (restart) {
          const current = schema.snapshot()
          if (!current.draft || revision.schemaRevisionId !== restart.revisionId || current.extractableSchemaRevisionId !== restart.revisionId
              || current.draftVersion !== schemaSnap.draftVersion)
            throw new Error('The template changed. Review it before restarting.')
          const blocked = templateRunBlocker(current)?.message ?? executionBlocker(current.draft, revision.recordScope, savedState)
          if (blocked) throw new Error(blocked)
          setRailView('results')
        }
        refusalRef.current = null
        admittingRef.current = true
        let acknowledged: Awaited<ReturnType<typeof extraction.runExtraction>>
        try {
          acknowledged = await extraction.runExtraction(
            savedMethodFor(savedState, strategy),
            target,
            strategy,
            loadState.status === 'ready' ? currentPage : null,
            restart ? { extractionId: restart.extractionId, expectedVersion: restart.expectedVersion } : undefined,
          )
        } finally {
          admittingRef.current = false
        }
        if (!stillHere()) return
        if (acknowledged) {
          if (priorExtractionId && acknowledged.extractionId !== priorExtractionId) {
            setRerunOrigin({ previousId: priorExtractionId, targetId: acknowledged.extractionId })
          }
          // Finished when acknowledged, it has had its one completion toast (with "Review now") from onTerminal.
          if (acknowledged.executionStatus !== 'COMPLETED' && acknowledged.executionStatus !== 'FAILED')
            pendingReportRef.current = acknowledged.extractionId
          return
        }
        // Set by onMethodChanged during the await above; TypeScript keeps the `null` assignment's narrowing across it.
        const refusal = refusalRef.current as RunRefusal | null
        if (refusal?.code !== METHOD_CHANGED) {
          // A superseded source or a definite rejection already spoke through its own callback; the other refusals
          // (migration, record scope) are told here, now that the saved-method summary is gone.
          if (refusal) showToast(refusal.message, { durationMs: 6000 })
          return
        }
        if (round === 1) showToast('Your saved settings changed. Run again.', { durationMs: 6000 })
      }
    } catch (error) {
      if (stillHere()) showToast(error instanceof Error ? error.message : 'Save the Current Template Revision before extraction.')
    } finally {
      setSavingForRun(false)
    }
  }

  /** Resolve the reader and the command from the same inspection, including an older concurrent run. */
  async function controlExtraction(action: 'pause' | 'resume' | 'retry' | 'stop' | 'restart', offered?: ControlTarget) {
    const id = inspectedAttempt?.extractionId
    const reader = inspectedId ? inspectedReader : latestReader
    if (!id || controlling) return false
    const scope = restartScope.current
    const replacementId = schemaSnap.extractableSchemaRevisionId
    setControlling(true)
    try {
      const { controlVersion, status, selection: active, pendingSelection, pendingResume } = await durableRequest<{
        controlVersion: number; status: string; selection: { id: string; schemaRevisionId: string }
        pendingSelection: unknown; pendingResume: boolean
      }>(durableRoot(id))
      if (action === 'restart') {
        if (!displayedModels || !replacementId || scope !== restartScope.current) return false
        if (!offered || controlVersion !== offered.controlVersion || (status !== 'PAUSED' && status !== 'FAILED'))
          throw new Error('The extraction changed. Review it before restarting.')
        if (pendingSelection || pendingResume) throw new Error('Apply or discard staged input changes before restarting.')
        if (!active?.id || active.schemaRevisionId === replacementId || active.id !== offered.selectionId)
          throw new Error('The active inputs changed. Check whether you can continue this extraction.')
        if (schema.snapshot().extractableSchemaRevisionId !== replacementId)
          throw new Error('The template changed. Review it before restarting.')
        await runExtraction({ extractionId: id, expectedVersion: offered.controlVersion, revisionId: replacementId, scope })
        return
      }
      const receipt = await durableRequest<ControlReceipt>(`${durableRoot(id)}/control`, {
        id: crypto.randomUUID(), expectedVersion: controlVersion, action,
      })
      reader?.acceptReceipt(receipt)
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'The Extraction could not be changed.', { durationMs: 6000 })
      return false
    } finally {
      setControlling(false)
      void reader?.refresh()
    }
  }

  /** The save failure's Retry: a flush saves the latest draft and scope again. A new failure shows as the status. */
  function retrySchemaSave() {
    void schema.flush().catch(() => undefined)
  }

  // "Save schema and pilot it" (guided-workflow-phases):
  // flushes the draft to a durable Schema Revision — that revision is already
  // what "saved to history" means here, there is no separate commit step —
  // then hands the researcher to the Extractions tab pre-armed with this exact
  // Revision, so the next thing they do is pick 2-3 Source Documents and run a
  // pilot Batch Extraction. Stabilising the Revision itself is a later step:
  // the server refuses to stabilise a Schema Revision until a pilot Extraction
  // has been run and reviewed against it.
  // The project's workflow, led by the chat: a pilot or batch start, the approval, and the next document to review.
  // The chat is the project's: kept with it, each turn to a document said in it.
  const chatScope = useMemo(() => sourceDocumentId ? { projectContextId, sourceDocumentId, name: filename } : null,
    [projectContextId, sourceDocumentId, filename])
  // Back still returns to the originating batch. The chat acts on the
  // inspected result. A standalone result has no batch pin.
  const guideRoundId = (routeExtractionId || project?.roundId) && inspectedAttempt
    ? inspectedAttempt.batchExtractionId : project?.roundId ?? null
  const runningBatchId = project?.summary.runningBatch?.batchExtractionId
  const stopBatchId = guideRoundId ?? runningBatchId
  const { batches: projectBatches, latest: projectLatestRead } = useProjectBatches(
    project && sourceDocumentId ? projectContextId : null, project?.summary ?? null, project?.refresh,
    guideRoundId, schemaSnap.extractionSchemaId,
  )
  const [projectBusy, setProjectBusy] = useState(false)
  const [approvingSchema, setApprovingSchema] = useState<PinnedApprovalTarget | null>(null)
  // A revision saved here can move the project's phase (schema -> pilot): read its summary again.
  const refreshProject = project?.refresh
  const savedRevisionId = schemaSnap.extractableSchemaRevisionId
  useEffect(() => { if (savedRevisionId) refreshProject?.() }, [savedRevisionId, refreshProject])

  /** Saves the schema, re-reads the saved method and opens a Batch Extraction over the ticked documents, as a run
   *  does (ADR 0015): a `method_changed` refusal re-reads once. A pilot then opens its first document to review. */
  async function startProjectBatch(kind: 'pilot' | 'batch', sourceDocumentIds: readonly string[]) {
    if (!displayedModels || projectBusy || !project || switchingTemplate) return
    const scope = admissionScope.current
    const stillHere = () => admissionScope.current === scope
    setProjectBusy(true)
    setProjectError(null)
    try {
      const revision = await schema.prepareUse()
      if (!stillHere()) return
      if (revision.recordScope === null) throw new Error(`${CHOOSE_RECORD_SCOPE} first.`)
      const strategy = strategyOf(revision.recordScope)
      let opened: Awaited<ReturnType<typeof openBatchExtraction>> | null = null
      for (let round = 0; round < 2 && !opened; round += 1) {
        const savedState = await refreshRunSettings()
        try {
          if (!stillHere()) return
          opened = await openBatchExtraction({ projectContextId, schemaRevisionId: revision.schemaRevisionId, strategy,
            sourceDocumentIds, method: savedMethodFor(savedState, strategy) })
        } catch (error) {
          if (!stillHere()) return
          if (round === 0 && error instanceof BatchRequestError && error.code === METHOD_CHANGED) continue
          if (error instanceof BatchRequestError && error.status === 422 && error.code === 'invalid_batch_selection') {
            let outcome: 'adopted' | 'conflict' | 'reset' | 'noop' = 'noop'
            try {
              outcome = await schema.sync()
            } catch {
              outcome = 'noop'
            }
            project.refresh()
            if (!stillHere()) return
            if (outcome !== 'noop') {
              // Sync can replace the guide itself. Announce the outcome once, outside that card.
              const message = {
                adopted: 'Template updated to the latest revision. Review it and start again.',
                conflict: 'The template changed elsewhere. Reload the latest template first.',
                reset: 'The template was deleted in another tab or window.',
              }[outcome]
              showToast(message, { durationMs: 6000 })
              return
            }
            throw error
          }
          throw error
        }
      }
      if (!opened) throw new Error('Your saved settings changed. Start again.')
      project.refresh()
      if (!stillHere()) return
      const { batchExtraction } = opened
      if (opened.disposition === 'replayed') {
        // Show the original batch with its reading history and the explicit Run again action.
        onNavigate?.({ kind: 'project', projectContextId, tab: 'extractions', batchExtractionId: batchExtraction.batchExtractionId })
        return
      }
      const first = batchExtraction.members.find((member) => member.sourceDocumentId === sourceDocumentId) ?? batchExtraction.members[0]
      if (kind === 'pilot' && first)
        onNavigate?.(reviewDocumentRoute(projectContextId, { ...first, batchExtractionId: batchExtraction.batchExtractionId }))
    } catch (error) {
      if (stillHere()) setProjectError(error instanceof Error ? error.message : 'The extraction could not be started.')
    } finally {
      setProjectBusy(false)
    }
  }

  /** Stops the project's running Batch Extraction from the chat: every member still at work stops, as its own Stop
   *  would; finished members keep their results. */
  async function stopProjectBatch(batchExtractionId: string) {
    const target = projectBatches?.find(batch => batch.batchExtractionId === batchExtractionId)
    if (projectBusy || !project || !target || !batchStoppable(target) || (stopBatchId && stopBatchId !== batchExtractionId)) return
    setProjectBusy(true)
    setProjectError(null)
    try {
      await stopBatchExtraction([target])
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : 'The batch extraction could not be stopped.')
    } finally {
      project.refresh()
      setProjectBusy(false)
    }
  }

  const schemaBlocker = templateRunBlocker(schemaSnap)
  const executionError = useMemo(() =>
    schemaSnap.draft && schemaSnap.recordScope && saved.state.status === 'ready'
      ? executionBlocker(schemaSnap.draft, schemaSnap.recordScope, saved.state)
      : null, [schemaSnap.draft, schemaSnap.recordScope, saved.state])
  const runExtractionUnavailable =
    !displayedModels ||
    schemaBlocker !== null ||
    executionError !== null ||
    savingForRun ||
    !extraction.canRun ||
    !sourceRepresentationId ||
    !sourceRepresentationCurrent ||
    !schemaReady ||
    nextExtractionStrategy === null ||
    indexing
  // Why Run cannot start now, in the words its title uses; Results' empty state says the same. Null while it can (or
  // while a run is active, when the button is Stop), and for the transient save-before-run, whose title stays the
  // strategy's.
  const runUnavailableReason: string | null = blockingAttempt
    ? 'Another extraction is open for this PDF.'
    : running || !runExtractionUnavailable
    ? null
    : schemaSnap.useBlockedReason ? schemaSnap.useBlockedReason : executionError ? executionError : !sourceRepresentationCurrent
      ? 'This view shows an Extraction on an earlier Source Representation. Go back to the current one to run a new Extraction.'
      : schemaBlocker?.kind === 'save-error'
        ? 'The template is not saved. Retry the save first.'
        : schemaBlocker?.kind === 'conflict'
          ? schemaBlocker.message
          : indexing
            ? 'The document is still being indexed'
            : !schemaReady
              ? 'Create a template in the chat first'
              : nextExtractionStrategy === null
                ? `${CHOOSE_RECORD_SCOPE} in the template header`
                : extraction.monitorError
                  ? 'Reconnect to check the original Extraction before starting another.'
                  : !extraction.canRun
                    ? 'The latest Extraction can still continue: pause, resume or stop it in the chat.'
                    : null
  const restartUnavailableReason: string | null = blockingAttempt
    ? 'Another extraction is open for this PDF. Open it before restarting.'
    : running
    ? null
    : schemaSnap.useBlockedReason ? schemaSnap.useBlockedReason : !sourceRepresentationCurrent
      ? 'This view shows an Extraction on an earlier Source Representation. Go back to the current one to run a new Extraction.'
      : schemaBlocker?.kind === 'save-error'
        ? 'The template is not saved. Retry the save first.'
        : schemaBlocker?.kind === 'conflict'
          ? schemaBlocker.message
          : indexing
            ? 'The document is still being indexed'
            : !schemaReady
              ? 'Create a template in the chat first'
              : nextExtractionStrategy === null
                ? `${CHOOSE_RECORD_SCOPE} in the template header`
                : !sourceRepresentationId
                  ? 'Select a document first.'
                  : extraction.monitorError
                    ? 'Reconnect to check the original Extraction before starting another.'
                    : savingForRun
                      ? 'Saving template…'
                      : null
  const railColumn = (
    <RightRail
      open={railOpen}
      onToggle={() => setRailOpen((open) => !open)}
      view={railView}
      onViewChange={setRailView}
      schema={schema}
      onGenerateInstructions={switchingTemplate ? undefined : handleGenerate}
      pendingTemplate={switchingTemplate ? extractionSchema?.name : undefined}
      recipients={recipients}
      onRetryModels={saved.state.status === 'error' ? () => void saved.refresh() : undefined}
      onClearDraft={resetSchema}
      chatScope={chatScope}
      extraction={otherAttempt ? { ...extraction, attempt: null } : extraction}
      onOpenBlockingExtraction={blockingAttempt ? () => onOpenExtraction(blockingAttempt.extractionId) : undefined}
      inspection={{
        attempt: inspectedAttempt,
        cut: inspectionCut,
        readOnly: false,
        parsedDocument:inspectionDocument,
        reader: inspectedId ? inspectedReader : latestAttempt ? latestReader : null,
      }}
      latestReader={latestReader}
      onOpenLatest={newerExtractionId ? () => onOpenExtraction(newerExtractionId) : null}
      onValueHistory={sourceDocumentId ? (extractionId, valueId, name) => {
        setValueScope({ sourceDocumentId, extractionId, valueId, name })
        setRailView('history')
      } : undefined}
      documentHistory={sourceDocumentId ? (visible, shownCut, openExtractionFromHistory) => (
        <ReviewHistory
          projectContextId={projectContextId}
          sourceDocumentId={sourceDocumentId}
          visible={visible}
          refreshKey={historyRefreshKey}
          value={valueScope?.sourceDocumentId === sourceDocumentId ? valueScope : null}
          shown={inspectedAttempt ? { extractionId: inspectedAttempt.extractionId, cut: shownCut } : null}
          currentSchemaRevision={currentSchemaRevision}
          onOpen={openExtractionFromHistory}
          onCompare={request => {
            setCompareRequest(request)
            setRailView('compare')
          }}
          onBack={() => setValueScope(null)}
        />
      ) : undefined}
      projectContextId={projectContextId}
      sourceDocumentId={sourceDocumentId ?? null}
      extractionSchemaId={schemaSnap.extractionSchemaId}
      onOpenExtraction={openFromHistory}
      compareRequest={compareRequest}
      onCompareRequest={setCompareRequest}
      onCompareRouteChange={handleCompareRouteChange}
      onCompareEvidence={handleCompareEvidence}
      onReviewField={handleReviewField}
      previousExtractionId={
        rerunOrigin &&
        latestAttempt &&
        rerunOrigin.previousId !== latestAttempt.extractionId &&
        (rerunOrigin.targetId === null || rerunOrigin.targetId === latestAttempt.extractionId)
          ? rerunOrigin.previousId
          : null
      }
      currentSchemaRevision={currentSchemaRevision}
      runUnavailableReason={runUnavailableReason}
      sourceDocumentName={filename}
      projectName={projectName}
      sourceRepresentationId={sourceRepresentationId}
      onPinnedDocument={onPinnedDocument}
      onReviewProgress={setDurableReviewProgress}
      onReviewFinalized={onReviewFinalized}
      schemaName={schemaName}
      recordScope={{ value: schemaSnap.recordScope, onChange: (scope) => schema.setRecordScope(scope), disabled: isActive(latestAttempt) || savingForRun || schemaSnap.editingBlockedReason !== null }}
      // Run starts a new extraction. The other controls act on the inspection.
      onHistoryResultOpened={invalidateRestart}
      run={fromSchemaBuilder || switchingTemplate ? null : {
        start: () => void runExtraction(), available: !runExtractionUnavailable,
        restartUnavailableReason: displayedModels ? restartUnavailableReason ?? executionError : 'Check the saved models before restarting.',
        restart: target => void controlExtraction('restart', target),
        modelBinding,
      }}
      control={fromSchemaBuilder ? null : { command: (action) => void controlExtraction(action), busy: controlling }}
      project={project && sourceDocumentId && !switchingTemplate ? {
        modelBinding,
        guide: { summary: project.summary, documents: project.documents, currentDocumentId: sourceDocumentId, batches: projectBatches, latest: projectLatestRead,
          roundId: guideRoundId, runningBatchId, extractionSchemaId: schemaSnap.extractionSchemaId,
          busy: projectBusy || approvingSchema !== null, error: projectError, uploading: project.uploading },
        start: (kind, ids) => void startProjectBatch(kind, ids),
        approve: () => setApprovingSchema(createPinnedApprovalTarget({
          extractionSchemaId: schemaSnap.extractionSchemaId,
          revisionId: schemaSnap.extractableSchemaRevisionId ?? project.summary.currentSchemaRevisionId,
          reapproval: Boolean(project.summary.hasStabilisedSibling) || project.summary.phase === 'batch' || project.summary.phase === 'review',
          pendingExtractionCount: project.summary.pendingExtractionSourceDocumentCount,
        })),
        stopBatch: batchId => void stopProjectBatch(batchId),
        open: target => onNavigate?.(reviewDocumentRoute(projectContextId, target)),
        openProject: () => onNavigate?.({ kind: 'project', projectContextId, tab: 'sources' }),
        id: projectContextId,
        addDocuments: project.addDocuments,
      } : null}
      resultsMenuItems={latestReviewedMenuItems(latestReviewedExtraction, sourceRepresentationId, onOpenExtraction)}
      onRenameSchema={async (name) => {
        // The live controller, not this render's snapshot: an import or Start blank renames right after initialising.
        const extractionSchemaId = schema.snapshot().extractionSchemaId
        if (!projectContextId || !extractionSchemaId)
          return 'No durable template is open.'
        return renameSchema(extractionSchemaId, name)
      }}
      onSelectEvidence={selectEvidenceAnchor}
      selection={selection}
    />
  )
  return (
    <div
      className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-canvas text-ink"
      onCopy={handleClipboard}
      onCut={handleClipboard}
      onPaste={handleClipboard}
      onKeyDown={handleKeyDown}
    >
      {/* The open document's tab carries the review's progress as a ring, and says it. */}
      {approvingSchema && project && (
        <ApproveSchemaDialog
          projectContextId={projectContextId}
          schemaRevisionId={approvingSchema.revisionId}
          reapproval={approvingSchema.reapproval}
          pendingExtractionCount={approvingSchema.pendingExtractionCount}
          onApproved={() => {
            setApprovingSchema(null)
            project.refresh()
          }}
          onDismiss={() => setApprovingSchema(null)}
        />
      )}
      {tabRingSlot && inspectedAttempt && createPortal((() => {
        const progress=durableReviewProgress?.extractionId===inspectedAttempt.extractionId?durableReviewProgress:null
        const fraction=progress&&progress.required>0?(progress.required-progress.toCheck)/progress.required:0
        return <><svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" className="order-first shrink-0">
          <circle cx="9" cy="9" r="7" fill="none" strokeWidth="2.5" className="stroke-accent/20"/>
          <circle cx="9" cy="9" r="7" fill="none" strokeWidth="2.5" className="stroke-green" strokeDasharray={`${(fraction*44).toFixed(1)} 44`} transform="rotate(-90 9 9)"/>
        </svg><span className="sr-only">{inspectedAttempt.executionStatus.toLowerCase()}{progress?`, ${progress.toCheck} saved values to check in results ${progress.snapshotVersion}${progress.finalized?', this review is finalized':''}`:', loading saved review progress'}</span></>
      })(), tabRingSlot)}
      {tabBarSlot && createPortal(
        <>
          {/* Transient status only (Rulings 2 and 3): the indexing state while it runs, then the save state. A scope choice saves at once; field edits wait out the debounce. Run waits for either, and a failed save
              blocks it until Retry saves the latest draft and scope. Saved, this renders nothing (the panel footer says so). */}
          {indexing && <span className="shrink-0 text-compact font-medium text-ink-muted">Indexing document…</span>}
          {docIndex.status === 'error' && (
            <span className="shrink-0 text-compact font-medium text-danger" title={docIndex.message}>Indexing failed</span>
          )}
          {!railOpen && schemaSnap.input !== null && (
            <button
              type="button"
              onClick={() => {
                setRailOpen(true)
                setRailView('schema')
              }}
              className="shrink-0 cursor-pointer rounded-md border border-accent/40 bg-accent-ghost px-2 py-0.5 text-compact font-semibold text-accent outline-none hover:bg-accent/10"
            >
              Unfinished template edit · Open
            </button>
          )}
          <SchemaSaveStatus
            save={schemaSnap.save}
            onRetry={retrySchemaSave}
            onReload={() => {
              void schema.reloadFromServer().catch((error: unknown) => {
                showToast(
                  error instanceof Error
                    ? error.message
                    : 'Could not reload the latest template.',
                  { durationMs: 6000 },
                )
              })
            }}
            className="max-w-72"
          />
        </>,
        tabBarSlot,
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        <div className="relative flex h-full min-h-0 overflow-hidden">
          {/* Reserve space for the schema rail when it becomes an overlay. */}
          <DocumentPane
            {...pane}
            notice={toast && (
              <div className="pointer-events-none absolute inset-x-4 top-[calc(var(--toolbar-inset,0px)+0.75rem)] z-40 flex justify-center">
                <Toast key={toast.id} wrap className="[overflow-wrap:anywhere]" message={toast.message} action={toast.action} onDismiss={dismissToast} onHoldChange={holdToast} />
              </div>
            )}
          />
          {/* The project's chat: AppFrame's own column beside the whole document area, else (a bare workspace) here. */}
          {chatColumn === undefined ? railColumn : chatColumn && createPortal(railColumn, chatColumn)}
        </div>
      </div>
    </div>
  )
}

export default DocumentWorkspace
