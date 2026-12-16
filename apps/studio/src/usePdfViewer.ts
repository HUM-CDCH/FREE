import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url'
import { PDFViewer, EventBus } from 'pdfjs-dist/web/pdf_viewer.mjs'
import type { PDFViewerOptions } from 'pdfjs-dist/types/web/pdf_viewer'
import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api'
import { createThumbnailRenderer } from './PageThumbnails'
import { AnnotationEditorType, AnnotationMode } from 'pdfjs-dist'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

/** The largest decoded image pdf.js keeps per page, in RGBA bytes (about 8 megapixels); its worker downscales anything
 *  larger. A 600 dpi A3 scan decodes to 70 megapixels (279 MB), which every repaint then resamples onto a canvas of
 *  under 2. 8 megapixels still covers an A3 page at 200% zoom, or at 100% on a 2x display. */
const DECODED_IMAGE_BYTES = 2 ** 25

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

export function isEditableTarget(target: EventTarget | null) {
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

type PdfSource = {
  read: () => DocumentInitParameters | Promise<DocumentInitParameters>
  failure: (error: unknown) => string
  annotations?: boolean
}

/** The caller supplies one stable source per document. Annotation links and editing are opt-in. */
export function usePdfViewer(source: PdfSource) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewerRef = useRef<HTMLDivElement | null>(null)
  const [pdfViewer, setPdfViewer] = useState<PDFViewer | null>(null)
  const [loadState, setLoadState] = useState<LoadState>({ status: 'loading' })
  const [pdfDocument, setPdfDocument] = useState<pdfjsLib.PDFDocumentProxy | null>(null)
  const [zoomPercent, setZoomPercent] = useState(100)
  // The page the viewer shows (pdf.js `pagechanging`).
  const [currentPage, setCurrentPage] = useState(1)
  const [previous, setPrevious] = useState(source)
  if (previous !== source) {
    setPrevious(source)
    setLoadState({ status: 'loading' })
    setZoomPercent(100)
  }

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
      annotationMode: source.annotations ? AnnotationMode.ENABLE : AnnotationMode.DISABLE,
      annotationEditorMode: !source.annotations ? AnnotationEditorType.DISABLE
        : HIGHLIGHT_ANNOTATIONS_ENABLED ? AnnotationEditorType.HIGHLIGHT : AnnotationEditorType.NONE,
      enableAutoLinking: !!source.annotations,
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
    if (source.annotations && HIGHLIGHT_ANNOTATIONS_ENABLED) {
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
        const input = await source.read()
        if (abortController.signal.aborted) return
        loadingTask = pdfjsLib.getDocument({ ...input, canvasMaxAreaInBytes: DECODED_IMAGE_BYTES })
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

        setLoadState({ status: 'error', message: source.failure(error) })
      }
    }

    void loadPdf()

    return () => {
      setPdfViewer(null)
      setPdfDocument(null)
      pdfViewer.setDocument(null)
      abortController.abort()
      if (loadingTask) void loadingTask.destroy()
    }
  }, [source])

  const thumbnails = useMemo(() => (pdfDocument ? createThumbnailRenderer(pdfDocument) : null), [pdfDocument])
  useEffect(() => () => thumbnails?.dispose(), [thumbnails])

  // pdf.js lands a page at the pane's top edge, under the floating toolbar: step back by the pane's scroll padding.
  // eslint-disable-next-line react-hooks/immutability -- goToPage calls the pdf.js setter on navigation, outside render.
  const goToPage = useCallback((page: number) => {
    if (!pdfViewer) return
    // eslint-disable-next-line react-hooks/immutability -- pdf.js command setter; React owns the instance identity, not its internal state
    pdfViewer.currentPageNumber = page
    const container = containerRef.current
    if (container) container.scrollTop -= parseFloat(getComputedStyle(container).scrollPaddingTop) || 0
  }, [pdfViewer])

  return { containerRef, viewerRef, pdfViewer, currentPage, loadState, zoomPercent, thumbnails, goToPage }
}
