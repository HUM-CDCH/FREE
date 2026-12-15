import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist'
import worker from 'pdfjs-dist/build/pdf.worker.mjs?url'
import { readPdf } from './native.ts'
import './pdf.css'

GlobalWorkerOptions.workerSrc = worker
type Props = { id: string; page?: number; boxes?: number[][] }

export default function Pdf({ id, page = 1, boxes }: Props) {
  const pane = useRef<HTMLDivElement>(null), paper = useRef<HTMLDivElement>(null)
  const [pdf, setPdf] = useState<PDFDocumentProxy>()
  const [number, setNumber] = useState(page), [zoom, setZoom] = useState(1)
  const [width, setWidth] = useState(0), [points, setPoints] = useState<number[]>()
  const [error, setError] = useState('')

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)))
    observer.observe(pane.current!)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => setNumber(page), [id, page, boxes])
  useEffect(() => {
    let active = true, task: ReturnType<typeof getDocument> | undefined
    setPdf(undefined)
    setError('')
    readPdf(id).then(async data => {
      if (!active) return
      task = getDocument({ data, useWorkerFetch: false, useWasm: false, useSystemFonts: true })
      const doc = await task.promise
      if (active) setPdf(doc)
    }).catch(() => { if (active) setError('Impossibile aprire la copia locale del PDF.') })
    return () => { active = false; void task?.destroy().catch(() => {}) }
  }, [id])

  const display = Math.max(100, width) * zoom
  useLayoutEffect(() => {
    const host = paper.current!
    setPoints(undefined)
    if (!pdf || !width) return
    let active = true, drawing: RenderTask | undefined
    setError('')
    pdf.getPage(number).then(async sheet => {
      if (!active) return
      const base = sheet.getViewport({ scale: 1 })
      const scale = Math.min(display * devicePixelRatio / base.width, 5000 / Math.max(base.width, base.height))
      const viewport = sheet.getViewport({ scale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(viewport.width)
      canvas.height = Math.ceil(viewport.height)
      canvas.setAttribute('aria-label', 'Pagina ' + number)
      drawing = sheet.render({ canvas, viewport })
      await drawing.promise
      if (!active) return
      host.replaceChildren(canvas)
      setPoints([base.width, base.height])
    }).catch(() => { if (active) setError('Impossibile visualizzare questa pagina.') })
    return () => { active = false; drawing?.cancel(); host.replaceChildren() }
  }, [pdf, number, width, display])

  // The reader returns display-page points from the top left, already rotated.
  useLayoutEffect(() => {
    if (!points) return
    const region = pane.current!, first = number === page && boxes?.[0]
    region.scrollTo(first ? {
      top: display * (first[1] + first[3]) / (2 * points[0]) - region.clientHeight / 2 + 16,
      left: display * (first[0] + first[2]) / (2 * points[0]) - region.clientWidth / 2 + 16,
    } : { top: 0, left: 0 })
  }, [points, boxes, page, number, display])

  return <section className="pdf-reader" aria-label="Anteprima PDF">
    <div className="pdf-tools">
      <button aria-label="Pagina precedente" disabled={number <= 1} onClick={() => setNumber(number - 1)}>‹</button>
      <span>Pagina {number} / {pdf?.numPages ?? '–'}</span>
      <button aria-label="Pagina successiva" disabled={!pdf || number >= pdf.numPages} onClick={() => setNumber(number + 1)}>›</button>
      <button aria-label="Riduci" disabled={zoom <= .5} onClick={() => setZoom(zoom - .25)}>−</button>
      <button title="Adatta alla larghezza" onClick={() => setZoom(1)}>{zoom * 100}%</button>
      <button aria-label="Ingrandisci" disabled={zoom >= 3} onClick={() => setZoom(zoom + .25)}>+</button>
    </div>
    <div className="pdf-pane" ref={pane}>
      {!points && <p role="status">{error || 'Apertura PDF…'}</p>}
      <div className="pdf-sheet" style={{ width: display }}>
        <div ref={paper} />
        {points && number === page && !!boxes?.length && <svg viewBox={`0 0 ${points[0]} ${points[1]}`}
          preserveAspectRatio="none" aria-label="Passaggio citato">
          {boxes.map(([x, y, right, bottom], i) => <rect key={i} x={x} y={y} width={right - x}
            height={bottom - y} vectorEffect="non-scaling-stroke" />)}
        </svg>}
      </div>
    </div>
  </section>
}
