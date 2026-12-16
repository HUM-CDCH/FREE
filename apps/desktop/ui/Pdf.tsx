import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { usePdfViewer } from '../../studio/src/usePdfViewer'
import DocumentPane from '../../studio/src/DocumentPane'
import { MarkdownText, MarkdownView } from '../../studio/src/MarkdownView'
import { useHighlights } from '../../studio/src/highlightMachine'
import { Button } from '../../studio/src/ui'
import { RenderingStates, type PDFPageView } from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'
import '../../studio/src/pdf-viewer.css'
import type { Mark } from './Review.tsx'
import { call, readPdf } from './native.ts'

type Page = { page: number; pageCount: number; markdown: string; complete: boolean }

function LocalMarkdown({ id, page, pageCount }: { id: string; page: number; pageCount: number }) {
  const [data, setData] = useState<Page | null>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let current = true
    call<Page>('markdown', { id, page }).then(
      result => { if (current) setData(result?.page === page && result.pageCount === pageCount ? result : null) },
      () => { if (current) setData(null) },
    )
    return () => { current = false }
  }, [id, page, pageCount, attempt])
  if (data === undefined) return <p role="status" className="text-center text-secondary">Opening Markdown…</p>
  if (!data) return <div role="alert" className="space-y-2 text-center text-secondary">
    <p>Could not open Markdown for this page.</p>
    <Button onClick={() => { setData(undefined); retry(attempt + 1) }}>Retry</Button>
  </div>
  return <>
    {!data.complete && <p role="status" className="mb-2 text-center text-secondary text-ink">Page {page} is incomplete.</p>}
    {data.markdown ? <MarkdownText>{data.markdown}</MarkdownText> : <p className="text-center text-secondary text-ink-muted">No text on this page.</p>}
  </>
}

export default function Pdf({ id, mark }: { id: string; mark?: Mark }) {
  const source = useMemo(() => ({
    read: async () => ({ data: await readPdf(id), useWorkerFetch: false, useWasm: false, useSystemFonts: true }),
    failure: () => 'Unable to open the local PDF.',
  }), [id])
  const reader = usePdfViewer(source)
  const { pdfViewer, loadState, goToPage, currentPage } = reader
  const { marksShown, toggle } = useHighlights(mark?.selected?.page ? mark : null)
  // Local Markdown has no anchors. A new source request, even on the same page, opens its PDF.
  const [text, showText] = useState<{ mark?: Mark }>()
  if (text && mark?.selected?.page && text.mark !== mark) showText(undefined)

  // Toggling all marks repaints the pages without moving the reader.
  const reveal = useRef(false)
  useLayoutEffect(() => { reveal.current = true }, [mark])
  useLayoutEffect(() => {
    if (!mark || !pdfViewer || loadState.status !== 'ready') return
    const { eventBus, container } = pdfViewer
    const page = mark.selected?.page
    const valid = (n: number | undefined): n is number => n !== undefined && Number.isInteger(n) && n > 0 && n <= loadState.pageCount
    if (reveal.current && valid(page)) {
      goToPage(page)
      reveal.current = !!mark.selected?.boxes?.length
    }

    // One rectangle per location, even when several readings cite the same area.
    const pages = new Map<number, Map<string, { box: number[]; selected: boolean; element?: HTMLElement }>>()
    for (const hit of marksShown ? [mark.selected, ...mark.all] : [mark.selected]) {
      if (!valid(hit?.page) || !hit.boxes?.length) continue
      const marks = pages.get(hit.page) ?? new Map()
      for (const box of hit.boxes) {
        const key = box.join(',')
        if (!marks.has(key)) marks.set(key, { box, selected: hit === mark.selected })
      }
      pages.set(hit.page, marks)
    }
    const paint = (n: number) => {
      const marks = pages.get(n)
      if (!marks) return
      const target: PDFPageView = pdfViewer.getPageView(n - 1)
      if (!target.pdfPage || !target.div.isConnected) return
      // The reader's coordinates already use the displayed rotation, with the origin at top left.
      const { width, height } = target.viewport.clone({ scale: 1 })
      for (const item of marks.values()) {
        const [x, y, right, bottom] = item.box
        const rect = item.element ??= document.createElement('div')
        rect.className = item.selected ? 'evidence-mark selected current' : 'evidence-mark'
        rect.setAttribute('role', 'img')
        rect.setAttribute('aria-label', item.selected ? 'Cited passage' : 'Evidence')
        Object.assign(rect.style, {
          position: 'absolute', pointerEvents: 'none', zIndex: '5', border: '0',
          left: x / width * 100 + '%', top: y / height * 100 + '%',
          width: (right - x) / width * 100 + '%', height: (bottom - y) / height * 100 + '%',
        })
        if (!rect.parentElement) target.div.append(rect)
        if (!reveal.current || !item.selected) continue
        reveal.current = false
        const pane = container.getBoundingClientRect(), box = rect.getBoundingClientRect()
        const inset = parseFloat(getComputedStyle(container).scrollPaddingTop) || 0
        container.scrollBy({
          top: box.top - pane.top + (box.height - container.clientHeight - inset) / 2,
          left: box.left - pane.left + (box.width - container.clientWidth) / 2,
        })
      }
    }

    // PDF.js can discard a page and rebuild it later. Repaint without following the user back to it.
    const controller = new AbortController()
    const { signal } = controller
    eventBus.on('pagerendered', (event: { pageNumber: number; error?: unknown }) => {
      if (!event.error) paint(event.pageNumber)
    }, { signal })
    eventBus.on('scalechanging', () => {
      if (page && pdfViewer.currentPageNumber === page) {
        reveal.current = true
        paint(page)
      }
    }, { signal })
    eventBus.on('pagesloaded', () => {
      // A mixed-size document can move the requested page as earlier pages get their true size.
      if (reveal.current && valid(page)) goToPage(page)
    }, { signal })
    for (const n of pages.keys()) if (pdfViewer.getPageView(n - 1).renderingState === RenderingStates.FINISHED) paint(n)
    return () => {
      controller.abort()
      for (const marks of pages.values()) for (const item of marks.values()) item.element?.remove()
    }
  }, [goToPage, loadState, mark, marksShown, pdfViewer])

  return <DocumentPane className="max-[860px]:mr-[46px]" reader={reader}
    marksShown={marksShown} onToggleMarks={toggle}
    onView={view => showText(view === 'markdown' ? { mark } : undefined)}
    markdown={text && <MarkdownView key={currentPage} marksShown={marksShown}>
      {loadState.status === 'ready' && <LocalMarkdown id={id} page={currentPage} pageCount={loadState.pageCount} />}
    </MarkdownView>} />
}
