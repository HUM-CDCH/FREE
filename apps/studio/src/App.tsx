import {
  authenticatedFetch,
  reportAuthenticationRequired,
} from './auth/authenticatedFetch.ts'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { EvidenceLink } from 'extraction/durable-types'
import { createPortal } from 'react-dom'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url'
import { PDFViewer, EventBus } from 'pdfjs-dist/web/pdf_viewer.mjs'
import type { PDFViewerOptions } from 'pdfjs-dist/types/web/pdf_viewer'
import RightRail from './RightRail'
import DocumentHistory from './DocumentHistory'
import ValueHistory from './ValueHistory'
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
import { useEvidenceOverlays } from './useEvidenceOverlays'
import { markValueId } from './durableRailModel'
import { createSelectionChannel } from './selectionChannel'
import { useMachine } from '@xstate/react'
import { highlightMachine } from './highlightMachine'
import { scrollWithinPane } from './scrollWithinPane'
import DocumentMarkdown from './DocumentMarkdown'
import { durableRequest, durableRoot, type PinnedExtractionSource, type DurableReviewProgress } from './durableExtractionApi'
import type { SavedReviewCut } from './durableReviewLinks'
import { createDurableReader, useKeyedController, type ControlReceipt } from './durableReader'
import { ADMISSION_UNCERTAIN, METHOD_CHANGED, isActive, useExtraction } from './useExtraction'
import { useToast } from './useToast'
import { savedMethodFor, useSavedMethod } from './savedMethod'
import type { ExtractionStrategy } from '../shared/extraction.contract'
import { SegmentedControl, Spinner, Toast } from './ui'
import { PageNavigation } from './PageNavigation'
import { DisclosureGlyph, FitWidthGlyph, MinusGlyph, PlusGlyph, ThumbnailsGlyph } from './ui/icons'
import { createThumbnailRenderer } from './PageThumbnails'
import PagePager from './PagePager'
import { AnnotationEditorType, AnnotationMode } from 'pdfjs-dist'
import type { DocumentSnapshot, ProjectContextActivitySummary } from './projectContexts/transport'
import { BatchRequestError, openBatchExtraction } from './projectContexts/batchExtractions'
import ApproveSchemaDialog from './projectContexts/ApproveSchemaDialog'
import type { ProjectDocument } from './chatGuide'
import { useProjectBatches } from './useProjectBatches'
import { batchStoppable, stopBatchExtraction } from './stopBatchExtraction'
import { renameExtractionSchema } from './schemaRevisions'
import { defaultSchemaName } from './schemaNames'
import { strategyOf } from 'extraction/schema'
import type { NavigableRoute } from './projectNavigation'
import { browserStudioPath } from './studioUrl.js'
import { extractionSchemaInitialName } from '../shared/schemaRevision.contract'
import { CHOOSE_RECORD_SCOPE } from '../shared/recordScopeWords'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

/** The largest decoded image pdf.js keeps per page, in RGBA bytes (about 8 megapixels); its worker downscales anything
 *  larger. A 600 dpi A3 scan decodes to 70 megapixels (279 MB), which every repaint then resamples onto a canvas of
 *  under 2. 8 megapixels still covers an A3 page at 200% zoom, or at 100% on a 2x display. */
const DECODED_IMAGE_BYTES = 2 ** 25

const COLLAPSED_WIDTH = 46
const RAIL_MIN = 264
const RAIL_MAX = 560
const ANNOTATION_HIGHLIGHT_COLORS = 'annotation=#FFF066'

// Highlight-on-selection is temporarily disabled: pdf.js's HIGHLIGHT editor
// mode calls `selection.empty()` on mouseup to turn a text selection into a
// highlight annotation, which left nothing for the browser's native copy to
// act on. Flip this back to true to restore highlight creation once that's
// worth the copy/paste tradeoff again.
// pdf.js's `.page:has(.annotationEditorLayer.nonEditing) … .editorAnnotation` rule is inert while this is off.
// Re-profile overlay painting before enabling highlights: this dependency selector can invalidate the page's styles.
const HIGHLIGHT_ANNOTATIONS_ENABLED = false

// Mirrors the target check in pdf.js's free-highlight pointerdown handler
// (AnnotationEditorLayer #textLayerPointerDown): the text-layer background
// and its non-text children.
function isFreeHighlightTarget(target: EventTarget | null) {
  if (!(target instanceof Element)) {
    return false
  }

  const textLayer = target.closest('.textLayer')
  if (!textLayer) {
    return false
  }

  return (
    target === textLayer ||
    target.getAttribute('role') === 'img' ||
    target.classList.contains('endOfContent') ||
    target.classList.contains('textLayerImages') ||
    target.classList.contains('textLayerImagePlaceholder')
  )
}

function isEditableTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !==
      null
  )
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; pageCount: number }
  | { status: 'error'; message: string }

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
  /** The Extraction the document opens on without a routed one. A routed older one on the same Source Representation is
   *  inspected read-only while this one keeps the run controls. */
  newestExtraction?: DocumentSnapshot['newestAttempt']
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
      }
    : {
        mode: 'template',
        fromRevisionId: compare.fromRevisionId,
        toRevisionId: compare.toRevisionId,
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
  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewerRef = useRef<HTMLDivElement | null>(null)
  const [pdfViewer, setPdfViewer] = useState<PDFViewer | null>(null)
  const activeSourceRepresentationIdRef = useRef(sourceRepresentationId)
  useEffect(() => {
    activeSourceRepresentationIdRef.current = sourceRepresentationId
  }, [sourceRepresentationId])

  const [loadState, setLoadState] = useState<LoadState>({ status: 'loading' })
  const [pdfDocument, setPdfDocument] = useState<pdfjsLib.PDFDocumentProxy | null>(null)
  const [zoomPercent, setZoomPercent] = useState(100)
  const { toast, showToast, dismissToast, holdToast, consumeSwitch } = useToast()
  const schema = useDurableCurrentSchemaRevision({
    projectContextId,
    extractionSchema,
    sourceRepresentationId,
    onCommitMessage: (message) => showToast(message),
  })
  const schemaSnap = useSyncExternalStore(schema.subscribe, schema.snapshot)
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
  // The page the viewer shows (pdf.js `pagechanging`).
  const [currentPage, setCurrentPage] = useState(1)
  const [pagesOpen, setPagesOpen] = useState(false)
  const pageNavigationId = useId()
  const pagesToggleRef = useRef<HTMLButtonElement>(null)
  // Article or Catalog is the schema's own saved record scope (the Current Schema Revision's, or the choice its next
  // save declares); null until one is chosen. The selector never changes the strategy of an active or persisted attempt.
  const nextExtractionStrategy: ExtractionStrategy | null =
    schemaSnap.recordScope === null ? null : strategyOf(schemaSnap.recordScope)
  const [railOpen, setRailOpen] = useState(true)
  const [railWidth, setRailWidth] = useState<number | null>(null)
  const railElement = useRef<HTMLElement>(null)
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
  const resizeControllerRef = useRef<AbortController | null>(null)

  useEffect(() => () => {
    if (!resizeControllerRef.current) return
    resizeControllerRef.current.abort()
    document.body.style.cursor = ''
  }, [])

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
    setLoadState({ status: 'loading' })
    setZoomPercent(100)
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
  const setContainerNode = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node
  }, [])

  const setViewerNode = useCallback((node: HTMLDivElement | null) => {
    viewerRef.current = node
  }, [])

  // The toolbar floats over the document area. Its bottom edge moves as its controls wrap, so the pane carries it
  // as --toolbar-inset for the scrollers under it (index.css).
  const measureToolbar = useCallback((toolbar: HTMLDivElement | null) => {
    const pane = toolbar?.parentElement
    if (!toolbar || !pane || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => pane.style.setProperty('--toolbar-inset', `${toolbar.offsetTop + toolbar.offsetHeight}px`))
    observer.observe(toolbar)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const container = containerRef.current
    const viewer = viewerRef.current
    if (!container || !viewer) {
      return
    }

    const abortController = new AbortController()
    const eventBus = new EventBus()

    const viewerOptions: PDFViewerOptions = {
      container,
      viewer,
      eventBus,
      annotationMode: AnnotationMode.ENABLE,
      annotationEditorMode: HIGHLIGHT_ANNOTATIONS_ENABLED
        ? AnnotationEditorType.HIGHLIGHT
        : AnnotationEditorType.NONE,
      annotationEditorHighlightColors: ANNOTATION_HIGHLIGHT_COLORS,
    }

    // pdfjs-dist 6 supports abortSignal at runtime, but its PDFViewerOptions type omits it.
    const abortableViewerOptions = {
      ...viewerOptions,
      abortSignal: abortController.signal,
    }

    const pdfViewer = new PDFViewer(abortableViewerOptions)

    // pdf.js starts a free (rectangular) highlight from pointerdown on blank
    // text-layer areas; intercept those during capture, before its own
    // text-layer listener, so only text selections can create highlights.
    // Moot while highlight creation is disabled, but kept alongside the flag
    // so re-enabling HIGHLIGHT_ANNOTATIONS_ENABLED restores this too.
    if (HIGHLIGHT_ANNOTATIONS_ENABLED) {
      container.addEventListener(
        'pointerdown',
        (event) => {
          if (isFreeHighlightTarget(event.target)) {
            event.preventDefault()
            event.stopPropagation()
          }
        },
        { capture: true, signal: abortController.signal },
      )
    }

    const syncZoom = ({ scale }: { scale: number }) => {
      setZoomPercent(Math.round(scale * 100))
    }
    eventBus.on('scalechanging', syncZoom, { signal: abortController.signal })
    eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => setCurrentPage(pageNumber),
      { signal: abortController.signal })
    setCurrentPage(1)

    container.addEventListener(
      'wheel',
      (event) => {
        if (!event.ctrlKey && !event.metaKey) return
        event.preventDefault()
        // Ctrl/Cmd + wheel zooms around the cursor; trackpad pinch arrives
        // as ctrlKey wheel events with small deltas, so scale smoothly.
        const lineHeight = event.deltaMode === 1 ? 25 : event.deltaMode === 2 ? 120 : 1
        pdfViewer.updateScale({
          drawingDelay: 150,
          scaleFactor: Math.exp(-event.deltaY * 0.0015 * lineHeight),
          origin: [event.clientX, event.clientY],
        })
      },
      { signal: abortController.signal, passive: false },
    )
    document.addEventListener(
      'keydown',
      (event) => {
        if (isEditableTarget(event.target)) return
        const key = event.key
        if (key === '+' || key === '=' || key === 'Add') {
          event.preventDefault()
          pdfViewer.increaseScale()
        } else if (key === '-' || key === 'Subtract') {
          event.preventDefault()
          pdfViewer.decreaseScale()
        } else if (key === '0' || key === 'Numpad0') {
          event.preventDefault()
          pdfViewer.currentScale = 1
        }
      },
      { signal: abortController.signal },
    )

    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null
    setPdfViewer(pdfViewer)
    setLoadState({ status: 'loading' })

    async function loadPdf() {
      try {
        loadingTask = pdfjsLib.getDocument({
          url: browserStudioPath(pdfUrl),
          wasmUrl: browserStudioPath('/assets/pdfjs-wasm/'),
          canvasMaxAreaInBytes: DECODED_IMAGE_BYTES,
        })
        const pdf = await loadingTask.promise
        if (abortController.signal.aborted) {
          return
        }

        setPdfDocument(pdf)
        pdfViewer.setDocument(pdf)
        // setDocument initializes page views asynchronously. Setting a scale
        // before the first page exists makes pdf.js try (and fail) to scroll
        // to page 1 while updating the scale.
        const firstPage = await pdfViewer.firstPagePromise
        if (abortController.signal.aborted) {
          return
        }

        // Open fitted to the pane width. PDF.js scales the canvas and the evidence layers together.
        pdfViewer.currentScaleValue = firstPage && (containerRef.current?.clientWidth ?? 0) > 32
          ? 'page-width'
          : String(pdfViewer.currentScale)
        setZoomPercent(Math.round(pdfViewer.currentScale * 100))
        setLoadState({ status: 'ready', pageCount: pdf.numPages })
      } catch (error) {
        if (abortController.signal.aborted) {
          return
        }

        if (error instanceof pdfjsLib.ResponseException && error.status === 401)
          reportAuthenticationRequired()
        setLoadState({
          status: 'error',
          message: error instanceof Error ? error.message : 'Unable to load the PDF.',
        })
        onInitialResourceLoadFailure?.()
      }
    }

    void loadPdf()

    return () => {
      setPdfViewer(null)
      setPdfDocument(null)
      // Runtime setDocument(null) clears viewer state, but the shipped type omits null.
      ;(pdfViewer.setDocument as (pdfDocument: pdfjsLib.PDFDocumentProxy | null) => void).call(
        pdfViewer,
        null,
      )
      abortController.abort()
      if (loadingTask) void loadingTask.destroy()
    }
  }, [onInitialResourceLoadFailure, pdfUrl])

  const thumbnails = useMemo(() => (pdfDocument ? createThumbnailRenderer(pdfDocument) : null), [pdfDocument])
  useEffect(() => () => thumbnails?.dispose(), [thumbnails])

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

  async function handleGenerate(instruction: string) {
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
          base: acknowledged && { extractionSchemaId: acknowledged.extractionSchemaId, schemaRevisionId: acknowledged.schemaRevisionId },
          recordScope: schema.snapshot().recordScope,
        },
      )
      declareSourceCoverage(done.sourceCoverage)
      declareFieldDescriptions(done.fieldDescriptions)
      return done.template
    },
      // Stop cancels the workflow; leaving the page only detaches (the controller's dispose).
      { cancel: () => deleteModelOperation(`suggestion:${operationId}`) },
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

  function startResize(event: React.MouseEvent) {
    event.preventDefault()
    resizeControllerRef.current?.abort()
    const controller = new AbortController()
    resizeControllerRef.current = controller
    const startX = event.clientX
    const startWidth = railElement.current?.getBoundingClientRect().width ?? RAIL_MIN
    let width = startWidth
    const onMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX
      width = Math.min(RAIL_MAX, Math.max(RAIL_MIN, startWidth - dx))
      railElement.current?.style.setProperty('--rail-width', `${width}px`)
    }
    const onUp = () => {
      controller.abort()
      if (resizeControllerRef.current === controller)
        resizeControllerRef.current = null
      document.body.style.cursor = ''
      setRailWidth(width)
    }
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', onMove, { signal: controller.signal })
    window.addEventListener('mouseup', onUp, { signal: controller.signal })
  }

  const schemaReady = schemaSnap.view === 'editing'
  //
  // const schemaStale =
  //   templateState.status === 'ready' &&
  //   templateState.inputsKey !== annotationInputsKey(annotationItems, annotationsMode)

  const effectiveRailOpen = railOpen
  const railOnResultsRef = useRef(false)
  // The document pane shows the PDF or the parsed Markdown.
  const [documentView, setDocumentView] = useState<'pdf' | 'markdown'>('pdf')
  const openRailWidth = railWidth === null ? 'clamp(368px, 28vw, 560px)' : `${railWidth}px`
  const effectiveRailWidth = effectiveRailOpen ? openRailWidth : `${COLLAPSED_WIDTH}px`

  // The account's saved method: a run re-reads it at the click and submits that, and admission refuses it if an Apply
  // changed it since.
  const saved = useSavedMethod()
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
  const extraction = useExtraction({
    schemaReady,
    indexing,
    initialAttempt: newestHere ?? persistedExtraction,
    documentKey: sourceRepresentationId,
    reviewTarget,
    // Completion preserves the rail tab and inspected snapshot; it says so in one toast, whose "Review now" (a run started
    // here that succeeded) opens Results.
    onTerminal: (attempt, isRerun) => {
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
  const acknowledgedRevision = schemaSnap.save?.acknowledged ?? extractionSchema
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

  const latestAttempt = extraction.attempt
  const running =
    latestAttempt?.executionStatus === 'QUEUED' ||
    latestAttempt?.executionStatus === 'RUNNING'
  const reviewedOnAnotherSource = latestReviewedExtraction &&
    latestReviewedExtraction.sourceRepresentationRevisionId !== sourceRepresentationId
  // A routed Extraction that is not the latest is inspected read-only; a new run or "Review now" inspects the latest.
  /** Opens an Extraction from History. Opening the routed one again re-inspects it after a run or "Review now" showed the
   *  latest; another one is pinned by its route once it opens. */
  const openFromHistory = (extractionId: string, cut?: SavedReviewCut) => {
    if (extractionId === persistedExtraction?.extractionId) setSelectedInspectionId(extractionId)
    onOpenExtraction(extractionId, cut)
  }
  const pinnedAttempt = persistedExtraction && selectedInspectionId === persistedExtraction.extractionId &&
    persistedExtraction.extractionId !== latestAttempt?.extractionId ? persistedExtraction : null
  const inspectedAttempt = pinnedAttempt ?? latestAttempt
  // History lists read again when the shown or the latest Extraction, or the latest one's status, changes.
  const historyRefreshKey = `${inspectedAttempt?.extractionId}:${latestAttempt?.extractionId}:${latestAttempt?.executionStatus}`
  // One reader per Extraction: the latest one's, and the inspected one's while that is another.
  const latestReader = useKeyedController(latestAttempt?.extractionId ?? null, () => createDurableReader(latestAttempt!))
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
  // The document's latest is another Extraction: the latest here, or the newest on a later Source Representation.
  const newerExtraction = pinnedAttempt ? latestAttempt
    : newestExtraction && !newestHere && newestExtraction.extractionId !== inspectedAttempt?.extractionId ? newestExtraction : null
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
    link?: EvidenceLink
  } | null>(null)
  const [durableReviewProgress,setDurableReviewProgress]=useState<DurableReviewProgress|null>(null)
  const onPinnedDocument=useCallback((id:string,source:PinnedExtractionSource|null)=> {
    setRetainedSource(previous=>source?{id,source}:previous?.id===id?null:previous)
  },[])
  const activeCompareSource = railView === 'compare' ? comparePinnedSource : null
  const inspectionSource=activeCompareSource?.source??(retainedSource?.id===inspectedAttempt?.extractionId?retainedSource?.source:null)
  const inspectionDocument=inspectionSource?.document??parsedDocument
  const inspectionReadOnly = Boolean(inspectedAttempt && latestAttempt && inspectedAttempt.extractionId !== latestAttempt.extractionId)
  // Results and the document pane talk through one channel: value requests go to Results; its marks and one-by-one's
  // dimming come back.
  const [selection] = useState(createSelectionChannel)
  const markdownContainerRef = useRef<HTMLDivElement>(null)
  const evidenceOverviewRef = useRef<HTMLDivElement>(null)
  const markdownOverviewRef = useRef<HTMLDivElement>(null)
  // "Highlight everything" shows every value's marks; selecting a value isolates its own (highlightMachine).
  const [highlight, sendHighlight] = useMachine(highlightMachine)
  const marksShown = highlight.matches('everything')
  const selectedMark = useSyncExternalStore(selection.subscribe, () => selection.snapshot().marks?.selected ?? null)
  // A layout effect, so a new selection never paints among every mark first.
  useLayoutEffect(() => { sendHighlight({ type: selectedMark ? 'select' : 'deselect' }) }, [selectedMark, sendHighlight])
  // A value link asks Results for its value once per arrival, as soon as its Extraction is known. Leaving it, or
  // another value, withdraws an ask not taken yet; a layout effect, so before Results' effects in the same commit.
  const routedKey = routedValue?.key ?? null, routedExtractionId = routedValue?.extractionId ?? null
  useLayoutEffect(() => {
    if (routedKey === null || !routedExtractionId) return
    const seq = selection.select(routedKey, true, routedExtractionId)
    return () => selection.consume(seq)
  }, [selection, routedKey, routedExtractionId])
  const selectMark = useCallback((keys: string[], element?: HTMLElement) => {
    const published = selection.snapshot().marks
    if (!published || published.extractionId !== inspectedAttempt?.extractionId) return
    // Prefer the chosen part or its correction when a passage supports several values.
    const selected = published.selected, value = selected && markValueId(selected)
    const key = selected && keys.includes(selected) ? selected
      : keys.find(each => value && each.startsWith(`${value}#[`)) ?? keys.find(each => value && each === `${value}#correction`) ?? keys[0]
    if (!key) return
    setRailOpen(true)
    setRailView('results')
    const occurrenceId = element?.dataset.occurrenceId
    const anchorId = element?.dataset.evidenceAnchorId ?? element?.dataset.valueAnchorId
    const textSpans = element?.dataset.textSpans
    selection.select(key, false, published.extractionId, keys, (occurrenceId || anchorId || textSpans) ? {
      ...(occurrenceId ? { occurrenceId } : {}),
      ...(anchorId ? { anchorId } : {}),
      ...(textSpans ? { textSpans } : {}),
    } : undefined)
  }, [selection, inspectedAttempt?.extractionId])
  const selectPdfEvidence = useEvidenceOverlays({
    containerRef, viewer: pdfViewer, parsedDocument: inspectionDocument, markdown: inspectionSource?.markdown ?? documentMarkdown,
    extractionId: inspectedAttempt?.extractionId ?? null, selection, onSelect: selectMark,
    active: effectiveRailOpen && railView === 'results', marksShown, overviewRef: evidenceOverviewRef,
  })
  const selectEvidenceAnchor = useCallback((anchor: ParsedEvidenceAnchor, link?: EvidenceLink & { targetSpans?: readonly { segment: string; start: number; end: number }[] }) => {
    const container = markdownContainerRef.current
    const byAnchor = container ? [...container.querySelectorAll<HTMLElement>('[data-evidence-anchor-id]')]
      .filter(element => element.dataset.evidenceAnchorId === anchor.anchor_id) : []
    const targetSpanKeys = link?.targetSpans?.map(span => `${span.segment}:${span.start}:${span.end}`) ?? []
    const candidates = byAnchor.length || !targetSpanKeys.length || !container
      ? byAnchor
      : [...container.querySelectorAll<HTMLElement>('[data-evidence-anchor-id][data-text-spans]')]
    // Several values can mark different words of one anchor. Follow this link's value, not the first word.
    const path = container && link ? JSON.stringify(link.resultPath) : null
    const keys = new Set(path ? selection.snapshot().marks?.savedLinks.filter(saved =>
      (saved.link.evidenceAnchorId === anchor.anchor_id || (targetSpanKeys.length > 0 && saved.link.resultPath))
      && JSON.stringify(saved.link.resultPath) === path).map(saved => saved.key) : [])
    const byKey = candidates.filter(element => (JSON.parse(element.dataset.hoverKeys ?? '[]') as string[]).some(key => keys.has(key)))
    const mark = (targetSpanKeys.length > 0
      ? byKey.find(element => {
          const spans = element.dataset.textSpans ? JSON.parse(element.dataset.textSpans) as string[] : []
          return targetSpanKeys.some(span => spans.includes(span))
        })
      : undefined) ?? byKey[0] ?? candidates[0]
    if (documentView === 'markdown' && container && mark) scrollWithinPane(container, mark)
    else {
      setDocumentView('pdf')
      selectPdfEvidence(anchor, link)
    }
  }, [documentView, selectPdfEvidence, selection])

  const locateCompareAnchor = useCallback(
    (doc: ParsedDocument | null, anchorId: string, link?: EvidenceLink) => {
      const anchor = doc?.evidence_index.anchors.find((entry) => entry.anchor_id === anchorId)
      if (!anchor) return false
      const currentMarkdown = inspectionSource?.markdown ?? documentMarkdown
      if (documentView === 'markdown' && currentMarkdown && anchor.kind === 'text') {
        setCompareFocusAnchorId(anchor.anchor_id)
        return true
      }
      setCompareFocusAnchorId(null)
      if (documentView === 'markdown') setDocumentView('pdf')
      selectPdfEvidence(anchor, link)
      return true
    },
    [documentMarkdown, documentView, inspectionSource?.markdown, selectPdfEvidence],
  )

  useEffect(() => {
    if (railView !== 'compare') {
      compareSourceRequestRef.current?.controller.abort()
      compareSourceRequestRef.current = null
      pendingCompareHighlightRef.current = null
    }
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
    locateCompareAnchor(targetDoc, pending.anchorId, pending.link)
  }, [comparePinnedSource, locateCompareAnchor, parsedDocument, railView])

  const handleCompareEvidence = useCallback(
    (
      anchorId: string,
      _occurrenceIds?: readonly string[],
      link?: EvidenceLink,
      context?: CompareEvidenceContext,
    ) => {
      const reqSeq = ++compareSourceSeqRef.current
      compareSourceRequestRef.current?.controller.abort()
      const needsHistoricalSource =
        Boolean(context?.extractionId) &&
        (context?.currentSource === false ||
          (parsedDocument !== null && !parsedDocument.evidence_index.anchors.some((entry) => entry.anchor_id === anchorId)))

      if (!needsHistoricalSource || !context?.extractionId) {
        compareSourceRequestRef.current = null
        if (comparePinnedSource !== null) {
          const existsInCurrent = Boolean(
            parsedDocument?.evidence_index.anchors.some((entry) => entry.anchor_id === anchorId),
          )
          pendingCompareHighlightRef.current = existsInCurrent
            ? { extractionId: null, anchorId, link }
            : null
          setComparePinnedSource(null)
          if (!existsInCurrent) {
            showToast('Could not locate that passage in the document.', { durationMs: 5000 })
          }
          return
        }
        pendingCompareHighlightRef.current = null
        if (!locateCompareAnchor(parsedDocument, anchorId, link)) {
          showToast('Could not locate that passage in the document.', { durationMs: 5000 })
        }
        return
      }

      const cached = compareSourceCacheRef.current.get(context.extractionId)
      if (cached) {
        compareSourceRequestRef.current = null
        pendingCompareHighlightRef.current = { extractionId: context.extractionId, anchorId, link }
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
          pendingCompareHighlightRef.current = { extractionId: context.extractionId, anchorId, link }
          setComparePinnedSource({ extractionId: context.extractionId, source: decoded })
        },
        () => {
          if (controller.signal.aborted || compareSourceSeqRef.current !== reqSeq) return
          showToast('Could not locate that passage in the document.', { durationMs: 5000 })
        },
      )
    },
    [comparePinnedSource, locateCompareAnchor, parsedDocument, showToast],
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
    (extractionId: string, valueId: string, cut?: SavedReviewCut) => {
      compareSourceRequestRef.current?.controller.abort()
      pendingCompareHighlightRef.current = null
      setComparePinnedSource(null)
      setCompareFocusAnchorId(null)
      selection.select(valueId, true, extractionId)
      setRailView('results')
      const sameExtraction =
        extractionId === inspectedAttempt?.extractionId &&
        (cut?.snapshotVersion ?? null) === (inspectionCut?.snapshotVersion ?? null) &&
        (cut?.feedbackVersion ?? null) === (inspectionCut?.feedbackVersion ?? null)
      if (!sameExtraction) {
        if (extractionId === persistedExtraction?.extractionId) setSelectedInspectionId(extractionId)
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

  /** Saves pending schema edits as the Current Schema Revision, reads the account's saved method again, then admits the
   *  run over the whole document: what admission pins is what was saved at the click (ADR 0015). A `method_changed` refusal
   *  re-reads once and retries; a second refusal starts nothing. A failed admission leaves the revision saved. */
  async function runExtraction() {
    if (savingForRun || !extraction.canRun || !sourceRepresentationCurrent) return
    const priorExtractionId = latestAttempt?.extractionId ?? null
    admissionOrigin.current=routeExtractionId
    setSavingForRun(true)
    setRailOpen(true)
    setRailView('results')
    const targetSourceRepresentationId = sourceRepresentationId
    const stillHere = () => activeSourceRepresentationIdRef.current === targetSourceRepresentationId
    try {
      const revision = await schema.prepareUse()
      if (!stillHere()) return
      // The saved revision's own scope decides what a run is; admission refuses any other.
      if (revision.recordScope === null) throw new Error(`${CHOOSE_RECORD_SCOPE} in the template header before extraction.`)
      const strategy = strategyOf(revision.recordScope)
      const target = { sourceRepresentationId: targetSourceRepresentationId, schemaRevisionId: revision.schemaRevisionId }
      for (let round = 0; round < 2; round += 1) {
        // An Apply elsewhere aborts a read in flight, which then resolves null although the settings are ready: read
        // once more before saying they could not be read.
        let savedState = await saved.refresh()
        if (!stillHere()) return
        if (!savedState) {
          savedState = await saved.refresh()
          if (!stillHere()) return
        }
        if (!savedState) throw new Error('Saved advanced settings could not be read. Nothing was started.')
        // The unified Catalog has no recipe: one Catalog method for every new Catalog Extraction.
        refusalRef.current = null
        admittingRef.current = true
        let acknowledged: Awaited<ReturnType<typeof extraction.runExtraction>>
        try {
          acknowledged = await extraction.runExtraction(
            savedMethodFor(savedState, strategy),
            target,
            strategy,
            loadState.status === 'ready' ? currentPage : null,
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
      showToast(error instanceof Error ? error.message : 'Save the Current Template Revision before extraction.')
    } finally {
      setSavingForRun(false)
    }
  }

  /** Pause, Resume, Retry or Stop the latest Extraction from the run button's place. The
   *  command names the control version it was read at; the latest reader takes its answer and follows the work. */
  async function controlExtraction(action: 'pause' | 'resume' | 'retry' | 'stop') {
    const id = latestAttempt?.extractionId
    const reader = latestReader
    if (!id || controlling) return
    setControlling(true)
    try {
      const { controlVersion } = await durableRequest<{ controlVersion: number }>(durableRoot(id))
      reader?.acceptReceipt(await durableRequest<ControlReceipt>(`${durableRoot(id)}/control`,
        { id: crypto.randomUUID(), expectedVersion: controlVersion, action }))
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'The Extraction could not be changed.', { durationMs: 6000 })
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
  const { batches: projectBatches, latest: projectLatestRead } = useProjectBatches(project && sourceDocumentId ? projectContextId : null, project?.summary ?? null, project?.refresh)
  const [projectBusy, setProjectBusy] = useState(false)
  const [approvingSchema, setApprovingSchema] = useState(false)
  // A revision saved here can move the project's phase (schema -> pilot): read its summary again.
  const refreshProject = project?.refresh
  const savedRevisionId = schemaSnap.extractableSchemaRevisionId
  useEffect(() => { if (savedRevisionId) refreshProject?.() }, [savedRevisionId, refreshProject])

  /** Saves the schema, re-reads the saved method and opens a Batch Extraction over the ticked documents, as a run
   *  does (ADR 0015): a `method_changed` refusal re-reads once. A pilot then opens its first document to review. */
  async function startProjectBatch(kind: 'pilot' | 'batch', sourceDocumentIds: readonly string[]) {
    if (projectBusy || !project) return
    setProjectBusy(true)
    setProjectError(null)
    try {
      const revision = await schema.prepareUse()
      if (revision.recordScope === null) throw new Error(`${CHOOSE_RECORD_SCOPE} first.`)
      const strategy = strategyOf(revision.recordScope)
      let opened: Awaited<ReturnType<typeof openBatchExtraction>> | null = null
      for (let round = 0; round < 2 && !opened; round += 1) {
        const savedState = (await saved.refresh()) ?? (await saved.refresh())
        if (!savedState) throw new Error('Saved advanced settings could not be read. Nothing was started.')
        try {
          opened = await openBatchExtraction({ projectContextId, schemaRevisionId: revision.schemaRevisionId, strategy,
            sourceDocumentIds, method: savedMethodFor(savedState, strategy) })
        } catch (error) {
          if (round === 0 && error instanceof BatchRequestError && error.code === METHOD_CHANGED) continue
          if (error instanceof BatchRequestError && error.status === 422 && error.code === 'invalid_batch_selection') {
            let outcome: 'adopted' | 'conflict' | 'reset' | 'noop' = 'noop'
            try {
              outcome = await schema.sync()
            } catch {
              outcome = 'noop'
            }
            project.refresh()
            if (outcome === 'adopted') {
              const message = 'Template updated to the latest revision. Review it and start again.'
              showToast(message, { durationMs: 6000 })
              throw new Error(message, { cause: error })
            }
            if (outcome === 'conflict') {
              const message = 'The template changed elsewhere. Reload the latest template first.'
              showToast(message, { durationMs: 6000 })
              throw new Error(message, { cause: error })
            }
            if (outcome === 'reset') {
              const message = 'The template was deleted in another tab or window.'
              showToast(message, { durationMs: 6000 })
              throw new Error(message, { cause: error })
            }
            throw error
          }
          throw error
        }
      }
      if (!opened) throw new Error('Your saved settings changed. Start again.')
      project.refresh()
      const { batchExtraction } = opened
      const first = batchExtraction.members.find((member) => member.sourceDocumentId === sourceDocumentId) ?? batchExtraction.members[0]
      if (kind === 'pilot' && first)
        onNavigate?.({ kind: 'document', projectContextId, sourceDocumentId: first.sourceDocumentId, extractionId: first.extractionId,
          fromBatchExtractionId: batchExtraction.batchExtractionId })
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : 'The extraction could not be started.')
    } finally {
      setProjectBusy(false)
    }
  }

  /** Stops the project's running Batch Extraction from the chat: every member still at work stops, as its own Stop
   *  would; finished members keep their results. */
  async function stopProjectBatch() {
    if (projectBusy || !project || !projectBatches) return
    setProjectBusy(true)
    setProjectError(null)
    try {
      await stopBatchExtraction(projectBatches.filter(batchStoppable))
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : 'The batch extraction could not be stopped.')
    } finally {
      project.refresh()
      setProjectBusy(false)
    }
  }

  const schemaBlocker = templateRunBlocker(schemaSnap)
  const runExtractionUnavailable =
    schemaBlocker !== null ||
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
  const runUnavailableReason: string | null = running || !runExtractionUnavailable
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
                : extraction.monitorError
                  ? 'Reconnect to check the original Extraction before starting another.'
                  : !extraction.canRun
                    ? 'The latest Extraction can still continue: pause, resume or stop it in the chat.'
                    : null
  // The latest Extraction, while it can still continue, takes the run button's place: Pause while it runs, Resume or
  const railColumn = (
    <>
    {effectiveRailOpen && (
      // The handle straddles the rail's border and takes no width of its own, so no strip of the canvas shows between
      // the document and the rail.
      <div
        className="z-5 -ml-0.5 -mr-0.75 w-1.25 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-accent-soft max-[860px]:hidden"
        title="Drag to resize"
        onMouseDown={startResize}
      />
    )}
    {/* max-[860px] is `width < 860px`, AppFrame's narrowViewport: the rail overlays exactly while the nav does. */}
    <aside
      ref={railElement}
      style={{ width: 'var(--rail-width)', '--rail-width': effectiveRailWidth } as React.CSSProperties}
      className={`flex min-h-0 shrink-0 flex-col border-l border-line/60 bg-chat max-[860px]:absolute max-[860px]:inset-y-0 max-[860px]:right-0 max-[860px]:z-30 ${
        // No `100%`: portaled into AppFrame's chat column, whose width is 0 while the rail overlays, it made the rail 0 wide.
        effectiveRailOpen
          ? 'max-[860px]:!w-[min(90vw,32rem)] max-[860px]:shadow-xl'
          : ''
      }`}
      aria-label="Chat, template and results"
    >
      <RightRail
        open={effectiveRailOpen}
        onToggle={() => setRailOpen((open) => !open)}
        view={railView}
        onViewChange={setRailView}
        schema={schema}
        onGenerateInstructions={handleGenerate}
        onClearDraft={resetSchema}
        chatScope={chatScope}
        extraction={extraction}
        inspection={{
          attempt: inspectedAttempt,
          cut: inspectionCut,
          readOnly: inspectionReadOnly,
          parsedDocument:inspectionDocument,
          reader: inspectedId ? inspectedReader : latestReader,
        }}
        latestReader={latestReader}
        onOpenLatest={newerExtraction ? () => onOpenExtraction(newerExtraction.extractionId) : null}
        onValueHistory={sourceDocumentId ? (extractionId, valueId, name) => {
          setValueScope({ sourceDocumentId, extractionId, valueId, name })
          setRailView('history')
        } : undefined}
        documentHistory={sourceDocumentId ? (visible) => valueScope?.sourceDocumentId === sourceDocumentId
          ? <ValueHistory key={`${valueScope.extractionId}:${valueScope.valueId}`} projectContextId={projectContextId} sourceDocumentId={sourceDocumentId}
            extractionId={valueScope.extractionId} valueId={valueScope.valueId} name={valueScope.name} visible={visible} refreshKey={historyRefreshKey}
            shownExtractionId={inspectedAttempt?.extractionId ?? null} onOpen={openFromHistory}
            onCompare={(extractionId) => {
              setCompareRequest({
                mode: 'runs',
                baselineExtractionId: extractionId,
                targetExtractionId: inspectedAttempt?.extractionId ?? extractionId,
                focusFieldId: undefined,
              })
              setRailView('compare')
            }}
            onBack={() => {
              setValueScope(null)
              // Its control leaves with it: focus stays in the History panel.
              requestAnimationFrame(() => document.getElementById('rail-panel-history')?.focus())
            }} />
          : <DocumentHistory key={sourceDocumentId} projectContextId={projectContextId} sourceDocumentId={sourceDocumentId}
          visible={visible} refreshKey={historyRefreshKey}
          shown={inspectedAttempt ? { extractionId: inspectedAttempt.extractionId, cut: inspectionCut } : null}
          currentSchemaRevision={currentSchemaRevision} onOpen={openFromHistory}
          onCompare={(target) => {
            setCompareRequest({
              mode: 'runs',
              baselineExtractionId: target.extractionId,
              baselineCut: target.cut,
              targetExtractionId: inspectedAttempt?.extractionId ?? target.extractionId,
              targetCut: inspectionCut ?? undefined,
            })
            setRailView('compare')
          }} /> : undefined}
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
        // Run, and Pause, Resume, Retry or Stop of the latest run, are the chat's steps alone.
        run={fromSchemaBuilder ? null : { start: () => void runExtraction(), available: !runExtractionUnavailable }}
        control={fromSchemaBuilder ? null : { command: (action) => void controlExtraction(action), busy: controlling }}
        project={project && sourceDocumentId ? {
          guide: { summary: project.summary, documents: project.documents, currentDocumentId: sourceDocumentId, batches: projectBatches, latest: projectLatestRead,
            roundId: project.roundId,
            busy: projectBusy || approvingSchema, error: projectError, uploading: project.uploading },
          start: (kind, ids) => void startProjectBatch(kind, ids),
          approve: () => setApprovingSchema(true),
          stopBatch: () => void stopProjectBatch(),
          open: (target) => onNavigate?.({ kind: 'document', projectContextId, sourceDocumentId: target.sourceDocumentId,
            extractionId: target.extractionId, fromBatchExtractionId: target.batchExtractionId ?? undefined }),
          openProject: () => onNavigate?.({ kind: 'project', projectContextId, tab: 'sources' }),
          id: projectContextId,
          addDocuments: project.addDocuments,
        } : null}
        resultsMenuItems={reviewedOnAnotherSource && latestReviewedExtraction
          ? [{ label: 'Open latest reviewed', onSelect: () => onOpenExtraction(latestReviewedExtraction.extractionId, latestReviewedExtraction.finalizedReview
                ? { snapshotVersion: latestReviewedExtraction.finalizedReview.snapshotVersion, feedbackVersion: latestReviewedExtraction.finalizedReview.feedbackVersion }
                : undefined) }]
          : undefined}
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
    </aside>
    </>
  )
  // pdf.js lands a page at the pane's top edge, under the floating toolbar: step back by the pane's scroll padding.
  const goToPage = (page: number) => {
    if (!pdfViewer) return
    // eslint-disable-next-line react-hooks/immutability -- pdf.js command setter; React owns the instance identity, not its internal state
    pdfViewer.currentPageNumber = page
    const container = containerRef.current
    if (container) container.scrollTop -= parseFloat(getComputedStyle(container).scrollPaddingTop) || 0
  }
  const approveRevisionId =
    schemaSnap.extractableSchemaRevisionId ??
    project?.summary.currentSchemaRevisionId ??
    null
  return (
    <div
      className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-canvas text-ink"
      onCopy={handleClipboard}
      onCut={handleClipboard}
      onPaste={handleClipboard}
      onKeyDown={handleKeyDown}
    >
      {/* The open document's tab carries the review's progress as a ring, and says it. */}
      {approvingSchema && project && approveRevisionId && (
        <ApproveSchemaDialog
          projectContextId={projectContextId}
          schemaRevisionId={approveRevisionId}
          reapproval={project.summary.phase === 'batch' || project.summary.phase === 'review'}
          pendingExtractionCount={project.summary.pendingExtractionSourceDocumentCount}
          onApproved={() => {
            setApprovingSchema(false)
            project.refresh()
          }}
          onDismiss={() => setApprovingSchema(false)}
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
          {!effectiveRailOpen && schemaSnap.input !== null && (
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
          {/* Reserve COLLAPSED_WIDTH for the schema rail when it becomes an overlay. */}
          <section className="document-pane relative flex min-h-0 min-w-0 flex-1 flex-col max-[860px]:mr-[46px]" aria-label="PDF document">
            <div ref={measureToolbar} className="document-toolbar flex shrink-0 flex-wrap items-center gap-2 rounded-card border border-line bg-surface shadow-lift">
              {/* Above the thumbnail rail it opens; held down while the rail is shown. */}
              <button ref={pagesToggleRef} type="button" aria-label="Page thumbnails" aria-expanded={pagesOpen} aria-controls={pageNavigationId}
                title={pagesOpen ? 'Hide page thumbnails' : 'Show page thumbnails'}
                disabled={loadState.status !== 'ready'} onClick={() => setPagesOpen((open) => !open)}
                className="tool-button size-8 aria-expanded:bg-surface-muted aria-expanded:text-ink">
                <ThumbnailsGlyph />
              </button>
              {loadState.status === 'ready' ? (
                <PagePager page={currentPage} pageCount={loadState.pageCount}
                  // eslint-disable-next-line react-hooks/immutability -- goToPage sets a pdf.js command setter from an event, never during render
                  onNavigate={goToPage} />
              ) : (
                <p role="status" aria-live="polite" className={`min-w-0 truncate text-compact font-medium ${loadState.status === 'error' ? 'text-danger' : 'text-ink-muted'}`}>
                  <span title={loadState.status === 'error' ? loadState.message : undefined}>
                    {loadState.status === 'loading' ? 'Loading PDF…' : loadState.message}
                  </span>
                </p>
              )}
              {loadState.status === 'ready' && (
                <div className="flex shrink-0 items-center gap-1" role="group" aria-label="PDF zoom">
                  <button
                    type="button"
                    aria-label="Zoom out"
                    title="Zoom out (Ctrl + -)"
                    disabled={zoomPercent <= 10}
                    onClick={() => pdfViewer?.decreaseScale()}
                    className="tool-button size-8"
                  >
                    <MinusGlyph />
                  </button>
                  {/* One field, two actions: the percentage resets the zoom, the caret lists the presets. */}
                  <div className="flex h-8 items-stretch rounded-control border border-line text-ink-muted">
                  <button
                    type="button"
                    aria-label="Reset zoom to 100%"
                    title="Reset zoom to 100%"
                    onClick={() => {
                      // eslint-disable-next-line react-hooks/immutability -- pdf.js command setter; React owns the instance identity, not its internal state
                      if (pdfViewer) pdfViewer.currentScale = 1
                    }}
                    className="min-w-11 cursor-pointer rounded-l-[7px] pl-2 pr-1 text-center text-secondary font-medium tabular-nums outline-none transition-colors hover:bg-surface-muted hover:text-ink"
                  >
                    {zoomPercent}%
                  </button>
                  <label className="relative grid w-6 shrink-0 place-items-center rounded-r-[7px] transition-colors hover:bg-surface-muted hover:text-ink has-focus-visible:outline-2 has-focus-visible:outline-accent">
                    <DisclosureGlyph open />
                    <select aria-label="Zoom presets" title="Zoom presets" value="" className="absolute inset-0 w-full cursor-pointer opacity-0"
                      onChange={(event) => {
                        // eslint-disable-next-line react-hooks/immutability -- pdf.js command setter; React owns the instance identity, not its internal state
                        if (pdfViewer) pdfViewer.currentScale = Number(event.target.value) / 100
                      }}>
                      <option value="" disabled>Zoom level</option>
                      {[50, 75, 100, 125, 150, 200].map(percent => <option key={percent} value={percent}>{percent}%</option>)}
                    </select>
                  </label>
                  </div>
                  <button
                    type="button"
                    aria-label="Zoom in"
                    title="Zoom in (Ctrl + +)"
                    disabled={zoomPercent >= 2500}
                    onClick={() => pdfViewer?.increaseScale()}
                    className="tool-button size-8"
                  >
                    <PlusGlyph />
                  </button>
                </div>
              )}
              {loadState.status === 'ready' && documentView === 'pdf' && (
                <button type="button" aria-label="Fit page width" title="Fit page width"
                  className="tool-button size-8"
                  onClick={() => {
                    // eslint-disable-next-line react-hooks/immutability -- pdf.js command setter; React owns the instance identity, not its internal state
                    if (pdfViewer) pdfViewer.currentScaleValue = 'page-width'
                  }}><FitWidthGlyph /></button>
              )}
              {/* One group, so a narrow pane wraps both to the next row together, still at the far end. */}
              <div className="view-controls ml-auto flex shrink-0 items-center gap-2">
              <button type="button" aria-label="Highlight everything" title="Highlight everything" aria-pressed={marksShown} onClick={() => sendHighlight({ type: 'toggle' })}
                className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2 text-compact font-semibold text-ink-muted outline-none hover:text-ink aria-pressed:text-ink">
                <span aria-hidden="true" className={`flex h-5 w-9 items-center rounded-full p-0.5 ${marksShown ? 'justify-end bg-accent' : 'bg-ink-faint'}`}><span className="size-4 rounded-full bg-white shadow-sm" /></span><span className="marks-label">Highlight everything</span>
              </button>
              <SegmentedControl aria-label="Document view" value={documentView} onChange={setDocumentView}
                options={[{ value: 'pdf', label: 'PDF' }, { value: 'markdown', label: 'Markdown' }]} />
              </div>
            </div>
            <div className="relative flex min-h-0 flex-1">
              {loadState.status === 'ready' && pagesOpen && <PageNavigation
                id={pageNavigationId} pageCount={loadState.pageCount} currentPage={currentPage}
                // eslint-disable-next-line react-hooks/immutability -- goToPage sets a pdf.js command setter from an event, never during render
                onNavigate={goToPage}
                onClose={() => { setPagesOpen(false); pagesToggleRef.current?.focus() }}
                thumbnails={thumbnails} />}
              <div className="relative min-w-0 flex-1">
                <div className={`pdf-viewer scrollbar-subtle absolute inset-0 overflow-auto py-4 sm:py-6.5 ${marksShown ? '' : 'evidence-marks-off'}`} ref={setContainerNode}>
                  <div className="pdfViewer" ref={setViewerNode} />
                </div>
                {/* Where the Evidence sits in the whole document: ticks over the PDF's scrollbar (pdf-viewer.css). */}
                <div ref={evidenceOverviewRef} className="evidence-overview" aria-hidden="true" />
                {/* Over the PDF, which stays mounted with its marks and position. The Markdown's marks show only while the
                    rail is open. */}
                {documentView === 'markdown' && (<>
                  <div ref={markdownContainerRef} className={`markdown-view scrollbar-subtle absolute inset-0 z-10 overflow-auto bg-canvas py-4 sm:py-8 ${marksShown ? '' : 'evidence-marks-off'}`}>
                    <DocumentMarkdown markdown={inspectionSource?.markdown??documentMarkdown} document={inspectionDocument} selection={selection} extractionId={inspectedAttempt?.extractionId ?? null} active={effectiveRailOpen && railView === 'results'} marksShown={marksShown} compareFocusAnchorId={effectiveRailOpen && railView === 'compare' ? compareFocusAnchorId : null} onSelect={selectMark} overviewRef={markdownOverviewRef} />
                  </div>
                  {/* The Markdown's own ticks, over its scrollbar: above it (z-10), where the PDF's stay under. */}
                  <div ref={markdownOverviewRef} className="evidence-overview" style={{ zIndex: 11 }} aria-hidden="true" />
                </>)}
              </div>
              {/* Under the document toolbar, over the page: the toast never covers the toolbar's controls. Above the loading
                  cover (z-20), which a notice outliving a switch of Source Representation shows under, and above the
                  rail (z-30), which under 860px overlays the page's right side when open: the toast and its action
                  stay visible and take the pointer there. No ancestor up to the workspace sets a stacking context, so
                  this z-40 competes with the rail's z-30 directly. */}
              {toast && (
                <div className="pointer-events-none absolute inset-x-4 top-[calc(var(--toolbar-inset,0px)+0.75rem)] z-40 flex justify-center">
                  <Toast key={toast.id} wrap className="[overflow-wrap:anywhere]" message={toast.message} action={toast.action} onDismiss={dismissToast} onHoldChange={holdToast} />
                </div>
              )}
            </div>
            {loadState.status === 'loading' && (
              <Spinner
                className="absolute inset-0 z-20 justify-center bg-canvas/85 backdrop-blur-[1px]"
                ariaLabel="Loading Source Document"
              />
            )}
          </section>
          {/* The project's chat: AppFrame's own column beside the whole document area, else (a bare workspace) here. */}
          {chatColumn === undefined ? railColumn : chatColumn && createPortal(railColumn, chatColumn)}
        </div>
      </div>
    </div>
  )
}

export default DocumentWorkspace
