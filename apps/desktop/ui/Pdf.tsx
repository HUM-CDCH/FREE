import { useLayoutEffect, useMemo } from 'react'
import { usePdfViewer } from '../../studio/src/usePdfViewer'
import DocumentPane from '../../studio/src/DocumentPane'
import { RenderingStates, type PDFPageView } from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'
import '../../studio/src/pdf-viewer.css'
import { readPdf } from './native.ts'

type Props = { id: string; page?: number; boxes?: number[][] }

export default function Pdf({ id, page, boxes }: Props) {
  const source = useMemo(() => ({
    read: async () => ({ data: await readPdf(id), useWorkerFetch: false, useWasm: false, useSystemFonts: true }),
    failure: () => 'Unable to open the local PDF.',
  }), [id])
  const reader = usePdfViewer(source)
  const { pdfViewer, loadState, goToPage } = reader

  useLayoutEffect(() => {
    if (!pdfViewer || loadState.status !== 'ready' || !page || !Number.isInteger(page) || page < 1 || page > loadState.pageCount) return
    goToPage(page)
    if (!boxes?.length) return

    const { eventBus, container } = pdfViewer
    const target: PDFPageView = pdfViewer.getPageView(page - 1)
    const marks = boxes.map(() => {
      const mark = document.createElement('div')
      mark.className = 'evidence-mark selected current'
      mark.setAttribute('role', 'img')
      mark.setAttribute('aria-label', 'Cited passage')
      return mark
    })
    let reveal = true
    const paint = () => {
      if (!target.pdfPage || !target.div.isConnected) return
      // The reader's coordinates already use the displayed rotation, with the origin at top left.
      const { width, height } = target.viewport.clone({ scale: 1 })
      marks.forEach((mark, i) => {
        const [x, y, right, bottom] = boxes[i]
        Object.assign(mark.style, {
          position: 'absolute', pointerEvents: 'none', zIndex: '5', border: '0',
          left: x / width * 100 + '%', top: y / height * 100 + '%',
          width: (right - x) / width * 100 + '%', height: (bottom - y) / height * 100 + '%',
        })
        if (!mark.parentElement) target.div.append(mark)
      })
      if (!reveal) return
      reveal = false
      const pane = container.getBoundingClientRect(), box = marks[0].getBoundingClientRect()
      const inset = parseFloat(getComputedStyle(container).scrollPaddingTop) || 0
      container.scrollBy({
        top: box.top - pane.top + (box.height - container.clientHeight - inset) / 2,
        left: box.left - pane.left + (box.width - container.clientWidth) / 2,
      })
    }

    // PDF.js can discard a page and rebuild it later. Repaint without following the user back to it.
    const controller = new AbortController()
    const { signal } = controller
    eventBus.on('pagerendered', (event: { pageNumber: number; error?: unknown }) => {
      if (event.pageNumber === page && !event.error) paint()
    }, { signal })
    eventBus.on('scalechanging', () => {
      reveal ||= pdfViewer.currentPageNumber === page
      paint()
    }, { signal })
    eventBus.on('pagesloaded', () => {
      // A mixed-size document can move the requested page as earlier pages get their true size.
      if (reveal) goToPage(page)
    }, { signal })
    if (target.renderingState === RenderingStates.FINISHED) paint()
    return () => {
      controller.abort()
      marks.forEach(mark => mark.remove())
    }
  }, [boxes, goToPage, loadState, page, pdfViewer])

  return <DocumentPane className="max-[860px]:mr-[46px]" reader={reader} />
}
