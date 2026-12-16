import { useCallback, useId, useRef, useState, type ReactNode } from 'react'
import { SegmentedControl, Spinner } from './ui'
import { PageNavigation } from './PageNavigation'
import { DisclosureGlyph, FitWidthGlyph, MinusGlyph, PlusGlyph, ThumbnailsGlyph } from './ui/icons'
import PagePager from './PagePager'
import type { usePdfViewer } from './usePdfViewer'

type Props = {
  reader: ReturnType<typeof usePdfViewer>
  className?: string
  marksShown: boolean
  onToggleMarks: () => void
  onView: (view: 'pdf' | 'markdown') => void
  overlay?: ReactNode
  markdown?: ReactNode
  notice?: ReactNode
}

export default function DocumentPane({
  reader, className = '', marksShown, onToggleMarks, onView, overlay, markdown, notice,
}: Props) {
  const { containerRef, viewerRef, pdfViewer, loadState, zoomPercent, currentPage, goToPage, thumbnails } = reader
  const [pagesOpen, setPagesOpen] = useState(false)
  const pageNavigationId = useId()
  const pagesToggleRef = useRef<HTMLButtonElement>(null)

  // The toolbar floats over the document area. Its bottom edge moves as its controls wrap, so the pane carries it
  // as --toolbar-inset for the scrollers under it (index.css).
  const measureToolbar = useCallback((toolbar: HTMLDivElement | null) => {
    const pane = toolbar?.parentElement
    if (!toolbar || !pane || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => pane.style.setProperty('--toolbar-inset', `${toolbar.offsetTop + toolbar.offsetHeight}px`))
    observer.observe(toolbar)
    return () => observer.disconnect()
  }, [])

  return (
    <section className={`document-pane relative flex min-h-0 min-w-0 flex-1 flex-col ${className}`} aria-label="PDF document">
      <div ref={measureToolbar} className="document-toolbar flex shrink-0 flex-wrap items-center gap-2 rounded-card border border-line bg-surface shadow-lift">
        {/* Above the thumbnail rail it opens; held down while the rail is shown. */}
        <button ref={pagesToggleRef} type="button" aria-label="Page thumbnails" aria-expanded={pagesOpen} aria-controls={pageNavigationId}
          title={pagesOpen ? 'Hide page thumbnails' : 'Show page thumbnails'}
          disabled={loadState.status !== 'ready'} onClick={() => setPagesOpen((open) => !open)}
          className="tool-button size-8 aria-expanded:bg-surface-muted aria-expanded:text-ink">
          <ThumbnailsGlyph />
        </button>
        {loadState.status === 'ready' ? (
          <PagePager page={currentPage} pageCount={loadState.pageCount} onNavigate={goToPage} />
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
        {loadState.status === 'ready' && !markdown && (
          <button type="button" aria-label="Fit page width" title="Fit page width"
            className="tool-button size-8"
            onClick={() => {
              // eslint-disable-next-line react-hooks/immutability -- pdf.js command setter; React owns the instance identity, not its internal state
              if (pdfViewer) pdfViewer.currentScaleValue = 'page-width'
            }}><FitWidthGlyph /></button>
        )}
        {/* One group so the controls wrap together in a narrow pane. */}
        <div className="view-controls ml-auto flex shrink-0 items-center gap-2">
          <button type="button" aria-label="Highlight everything" title="Highlight everything" aria-pressed={marksShown} onClick={onToggleMarks}
            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2 text-compact font-semibold text-ink-muted outline-none hover:text-ink aria-pressed:text-ink">
            <span aria-hidden="true" className={`flex h-5 w-9 items-center rounded-full p-0.5 ${marksShown ? 'justify-end bg-accent' : 'bg-ink-faint'}`}><span className="size-4 rounded-full bg-white shadow-sm" /></span><span className="marks-label">Highlight everything</span>
          </button>
          <SegmentedControl aria-label="Document view" value={markdown ? 'markdown' : 'pdf'} onChange={onView}
            options={[{ value: 'pdf', label: 'PDF' }, { value: 'markdown', label: 'Markdown' }]} />
        </div>
      </div>
      <div className="relative flex min-h-0 flex-1">
        {loadState.status === 'ready' && pagesOpen && <PageNavigation
          id={pageNavigationId} pageCount={loadState.pageCount} currentPage={currentPage}
          onNavigate={goToPage}
          onClose={() => { setPagesOpen(false); pagesToggleRef.current?.focus() }}
          thumbnails={thumbnails} />}
        <div className="relative min-w-0 flex-1">
          <div className={`pdf-viewer scrollbar-subtle absolute inset-0 overflow-auto py-4 sm:py-6.5 ${marksShown ? '' : 'evidence-marks-off'}`} ref={containerRef}>
            <div className="pdfViewer" ref={viewerRef} />
          </div>
          {overlay}
          {markdown}
        </div>
        {notice}
      </div>
      {loadState.status === 'loading' && (
        <Spinner
          className="absolute inset-0 z-20 justify-center bg-canvas/85 backdrop-blur-[1px]"
          ariaLabel="Loading Source Document"
        />
      )}
    </section>
  )
}
