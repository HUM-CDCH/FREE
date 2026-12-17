import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { usePdfViewer } from '../../studio/src/usePdfViewer'
import DocumentPane from '../../studio/src/DocumentPane'
import { MarkdownText, MarkdownView } from '../../studio/src/MarkdownView'
import { useHighlights } from '../../studio/src/highlightMachine'
import { observeEvidenceHover } from '../../studio/src/evidenceHover'
import type { SelectionChannel } from '../../studio/src/selectionChannel'
import { Button } from '../../studio/src/ui'
import { RenderingStates, type PDFPageView } from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'
import '../../studio/src/pdf-viewer.css'
import type { Hit, Mark } from './Review.tsx'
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

type Rectangle = {
  box: number[]
  owner: Hit
  keys: Set<string>
  names: Set<string>
  selected: boolean
  button?: HTMLButtonElement
  tick?: HTMLElement
}

// Only an identical rectangle on the same page can have several owners. Prefer the
// current occurrence for clicks, retaining every co-owner even in isolated mode.
export function rectangles(mark: Mark, marksShown: boolean, pageCount: number) {
  const pages = new Map<number, Map<string, Rectangle>>()
  const selected = mark.target?.hit
  function add(hit: Hit) {
    const { page, boxes } = hit
    if (!page || !Number.isInteger(page) || page < 1 || page > pageCount || !boxes?.length) return
    const marks = pages.get(page) ?? new Map<string, Rectangle>()
    for (const box of boxes) {
      if (box.length !== 4 || !box.every(Number.isFinite) || box[2] <= box[0] || box[3] <= box[1]) continue
      const location = box.join(',')
      let item = marks.get(location)
      if (!item) {
        if (!marksShown && hit !== selected) continue
        item = { box, owner: hit, keys: new Set(), names: new Set(), selected: hit === selected }
        marks.set(location, item)
      }
      item.keys.add(hit.partKey ?? hit.key)
      item.names.add(hit.name)
    }
    if (marks.size) pages.set(page, marks)
  }
  if (selected) add(selected)
  for (const hit of mark.all) if (hit !== selected && (marksShown || hit.page === selected?.page)) add(hit)
  return pages
}

export function boxStyle([x, y, right, bottom]: number[], width: number, height: number) {
  return {
    position: 'absolute', left: x / width * 100 + '%', top: y / height * 100 + '%',
    width: (right - x) / width * 100 + '%', height: (bottom - y) / height * 100 + '%',
  }
}

// As in Studio, shade each horizontal band once, leaving the union of the expanded boxes clear.
export function dimBands(boxes: number[][], width: number, height: number) {
  const holes = boxes.map(([x, y, right, bottom]) => [
    Math.max(0, x - 24), Math.max(0, y - 24), Math.min(width, right + 24), Math.min(height, bottom + 24),
  ]).sort((a, b) => a[0] - b[0])
  const edges = [...new Set([0, height, ...holes.flatMap(([, top, , bottom]) => [top, bottom])])].sort((a, b) => a - b)
  const bands: [number, number, number, number][] = []
  for (let i = 1; i < edges.length; i++) {
    const top = edges[i - 1], bottom = edges[i]
    let left = 0
    for (const [x0, y0, x1, y1] of holes) {
      if (y0 > top || y1 < bottom) continue
      if (x0 > left) bands.push([left, top, x0, bottom])
      left = Math.max(left, x1)
    }
    if (left < width) bands.push([left, top, width, bottom])
  }
  return bands
}

function appendDimming(page: HTMLElement, boxes: number[][], width: number, height: number) {
  for (const band of dimBands(boxes, width, height)) {
    const veil = document.createElement('div')
    veil.className = 'evidence-dim'
    veil.ariaHidden = 'true'
    Object.assign(veil.style, boxStyle(band, width, height), {
      background: 'var(--color-canvas)', opacity: '0.45', pointerEvents: 'none', zIndex: '6',
    })
    page.append(veil)
  }
}

export function shouldExitMarkdown(railOpen: boolean, request?: Mark['target']) {
  return railOpen && !!request?.navigate
}

export default function Pdf({ id, mark, selection, railOpen }: {
  id: string; mark?: Mark; selection: SelectionChannel; railOpen: boolean
}) {
  const source = useMemo(() => ({
    read: async () => ({ data: await readPdf(id), useWorkerFetch: false, useWasm: false, useSystemFonts: true }),
    failure: () => 'Unable to open the local PDF.',
    annotations: true,
  }), [id])
  const reader = usePdfViewer(source)
  const { pdfViewer, loadState, goToPage, currentPage } = reader
  const request = mark?.target
  const { marksShown, toggle } = useHighlights(request)
  // Local Markdown has no anchors. A new source request, even on the same page, opens its PDF.
  const [text, showText] = useState<{ request?: Mark['target'] }>()
  if (text && text.request !== request) {
    showText(shouldExitMarkdown(railOpen, request) ? undefined : { request })
  }

  const overviewRef = useRef<HTMLDivElement>(null)
  // Only a new rail request changes pages. Repainting or reopening the panel does not.
  const reveal = useRef<'page' | 'box' | null>(null)
  useLayoutEffect(() => { reveal.current = request?.navigate ? 'page' : null }, [request])
  useLayoutEffect(() => {
    if (!mark || !railOpen || text) {
      reveal.current = null
      selection.hover(null)
      return
    }
    if (!pdfViewer || loadState.status !== 'ready') return
    const { eventBus, container } = pdfViewer
    const { extractionId } = mark
    const overview = overviewRef.current
    const pages = rectangles(mark, marksShown, loadState.pageCount)
    const page = request?.hit?.page
    if (reveal.current === 'page' && page && Number.isInteger(page) && page > 0 && page <= loadState.pageCount) {
      goToPage(page)
      reveal.current = pages.has(page) && request?.hit?.boxes?.length ? 'box' : null
    }
    if (!pages.size) return

    let pointed: HTMLElement | null = null
    let label: HTMLElement | undefined
    const clearLabel = () => {
      label?.remove()
      label = undefined
    }
    const leave = () => {
      if (!pointed && !label) return
      pointed = null
      clearLabel()
      selection.hover(null)
    }
    const onMove = (event: MouseEvent) => {
      const button = event.target instanceof Element
        ? event.target.closest<HTMLElement>('button.evidence-mark[data-evidence-name]')
        : null
      if (button === pointed) return
      pointed = button
      clearLabel()
      if (!button) {
        selection.hover(null)
        return
      }
      selection.hover(JSON.parse(button.dataset.hoverKeys!) as string[])
      label = document.createElement('div')
      label.className = 'evidence-mark-name'
      label.ariaHidden = 'true'
      label.textContent = button.dataset.evidenceName!
      label.style.left = button.style.left
      label.style.bottom = `calc(${100 - parseFloat(button.style.top)}% + 4px)`
      button.parentElement?.append(label)
    }
    const onOut = (event: MouseEvent) => {
      if (pointed && !(event.relatedTarget instanceof Node && pointed.contains(event.relatedTarget))) leave()
    }
    function makeButton(item: Rectangle) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = item.selected ? 'evidence-mark selected current' : 'evidence-mark'
      button.setAttribute('aria-label', item.selected ? 'Cited passage' : 'Evidence')
      if (item.selected) button.setAttribute('aria-current', 'true')
      button.dataset.hoverKeys = JSON.stringify([...item.keys])
      button.dataset.evidenceName = [...item.names].join(', ')
      Object.assign(button.style, { pointerEvents: 'auto', zIndex: '5', boxSizing: 'border-box' })
      button.onclick = () => {
        leave()
        const { key, partKey, occurrence } = item.owner
        selection.select(partKey ?? key, false, extractionId, undefined, { occurrenceId: String(occurrence) })
      }
      return button
    }

    const paint = (n: number) => {
      const marks = pages.get(n)
      if (!marks) return
      const target: PDFPageView = pdfViewer.getPageView(n - 1)
      if (!target.pdfPage || !target.div.isConnected) return
      // The reader's coordinates already use the displayed rotation, with the origin at top left.
      const { width, height } = target.viewport.clone({ scale: 1 })
      const boxes: number[][] = []
      for (const item of marks.values()) {
        const rect = item.button ??= makeButton(item)
        Object.assign(rect.style, boxStyle(item.box, width, height))
        if (rect.parentElement !== target.div) target.div.append(rect)
        if (!item.selected) continue
        if (mark.focus) boxes.push(item.box)
        if (reveal.current !== 'box') continue
        reveal.current = null
        const pane = container.getBoundingClientRect(), box = rect.getBoundingClientRect()
        const inset = parseFloat(getComputedStyle(container).scrollPaddingTop) || 0
        container.scrollBy({
          top: box.top - pane.top + (box.height - container.clientHeight - inset) / 2,
          left: box.left - pane.left + (box.width - container.clientWidth) / 2,
        })
      }
      target.div.querySelectorAll('.evidence-dim').forEach(element => element.remove())
      if (boxes.length) appendDimming(target.div, boxes, width, height)
    }

    // Page containers outlive their rendered contents. Derive ticks from their layout
    // so off-screen pages retain their place in the overview when PDF.js recycles them.
    const paintOverview = () => {
      if (!overview || !container.scrollHeight) return
      const total = container.scrollHeight, origin = container.getBoundingClientRect().top - container.scrollTop
      const layouts = Array.from(pages, ([n, marks]) => {
        const target: PDFPageView = pdfViewer.getPageView(n - 1)
        const { div } = target
        const top = div.getBoundingClientRect().top + div.clientTop - origin
        const scale = div.clientHeight / target.viewport.clone({ scale: 1 }).height
        return { marks, top, scale }
      })
      for (const { marks, top, scale } of layouts) {
        for (const item of marks.values()) {
          if (!item.tick) {
            item.tick = document.createElement('div')
            item.tick.className = item.selected ? 'evidence-tick selected current' : 'evidence-tick'
            item.tick.dataset.hoverKeys = JSON.stringify([...item.keys])
            overview.append(item.tick)
          }
          const tick = item.tick
          tick.style.top = (top + item.box[1] * scale) / total * 100 + '%'
          tick.style.height = (item.box[3] - item.box[1]) * scale / total * 100 + '%'
        }
      }
    }
    let stopHover: (() => void) | undefined
    const refresh = () => {
      if (pointed && !container.contains(pointed)) leave()
      else if (label && !label.isConnected) leave()
      paintOverview()
      stopHover?.()
      stopHover = observeEvidenceHover(selection, [container, overview])
    }

    const controller = new AbortController()
    const { signal } = controller
    container.addEventListener('mousemove', onMove, { signal })
    container.addEventListener('mouseleave', leave, { signal })
    container.addEventListener('mouseout', onOut, { signal })
    eventBus.on('pagerendered', (event: { pageNumber: number; error?: unknown }) => {
      if (event.error) return
      paint(event.pageNumber)
      refresh()
    }, { signal })
    eventBus.on('scalechanging', () => {
      // Keep the passage centered through a zoom only while still on its page.
      if (page && pages.has(page) && pdfViewer.currentPageNumber === page) {
        reveal.current = 'box'
        paint(page)
      }
      refresh()
    }, { signal })
    eventBus.on('pagesloaded', () => {
      // A mixed-size document can move the requested page as earlier pages get their true size.
      if (reveal.current === 'box' && page && pages.has(page)) goToPage(page)
      refresh()
    }, { signal })
    for (const n of pages.keys()) if (pdfViewer.getPageView(n - 1).renderingState === RenderingStates.FINISHED) paint(n)
    refresh()
    return () => {
      controller.abort()
      stopHover?.()
      leave()
      for (const marks of pages.values()) for (const item of marks.values()) item.button?.remove()
      container.querySelectorAll('.evidence-dim').forEach(element => element.remove())
      overview?.replaceChildren()
    }
  }, [goToPage, loadState, mark, marksShown, pdfViewer, railOpen, request, selection, text])

  return <DocumentPane className="max-[860px]:mr-[46px]" reader={reader}
    marksShown={marksShown} onToggleMarks={toggle}
    overlay={railOpen && mark && !text && <div ref={overviewRef} className="evidence-overview" aria-hidden="true" />}
    onView={view => showText(view === 'markdown' ? { request } : undefined)}
    markdown={text && <MarkdownView key={currentPage} marksShown={marksShown}>
      {loadState.status === 'ready' && <LocalMarkdown id={id} page={currentPage} pageCount={loadState.pageCount} />}
    </MarkdownView>} />
}
