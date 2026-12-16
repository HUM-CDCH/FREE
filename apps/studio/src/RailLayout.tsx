import { useEffect, useRef, useState, type ReactNode } from 'react'
import { nodesToTemplate, type SchemaNode, type RecordScope } from 'extraction/schema'
import type { ExtractionExecutionStatus } from '../shared/extraction.contract'
import { countTemplateFields } from '../shared/template'
import { RECORD_SCOPE_WORDS } from '../shared/recordScopeWords'
import PanelToggleIcon from './PanelToggleIcon'
import { ApprovedGlyph, PauseGlyph, RejectedGlyph, SpinnerGlyph, StopGlyph } from './ui/icons'
import { Button } from './ui'

/** The rail's views. The chat is its home and the only way the work goes on; the others open from it and lead back. */
export type RailView = 'chat' | 'evidence' | 'schema' | 'results' | 'history' | 'compare'

const COLLAPSED_WIDTH = 46
const RAIL_MIN = 264
const RAIL_MAX = 560

const VIEW_TITLES: Record<Exclude<RailView, 'chat'>, string> = {
  evidence: 'Evidence', schema: 'Template', results: 'Results', history: 'History', compare: 'Compare',
}

const iconButtonClass = 'grid size-7 shrink-0 cursor-pointer place-items-center rounded-[3px] text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink'

function HistoryIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.6h2.6M8 5v3l2 1.5" />
    </svg>
  )
}

export function RailLayout({
  open, onToggle, projectName, view, onBack, backTarget = 'chat', onHistory, headerActions, children,
}: {
  open: boolean
  onToggle: () => void
  projectName?: string | null
  view: RailView
  onBack: () => void
  backTarget?: Exclude<RailView, 'compare'>
  onHistory?: () => void
  headerActions?: (iconButtonClass: string) => ReactNode
  children: ReactNode
}) {
  const [railWidth, setRailWidth] = useState<number | null>(null)
  const railElement = useRef<HTMLElement>(null)
  const resizeControllerRef = useRef<AbortController | null>(null)

  useEffect(() => () => {
    if (!resizeControllerRef.current) return
    resizeControllerRef.current.abort()
    document.body.style.cursor = ''
  }, [])

  // Collapsing or expanding takes away the button that was showing, so the one now shown takes the focus; a mount
  // moves none.
  const expandButton = useRef<HTMLButtonElement>(null)
  const collapseButton = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(open)
  useEffect(() => {
    if (wasOpen.current === open) return
    wasOpen.current = open
    const button = open ? collapseButton : expandButton
    button.current?.focus()
  }, [open])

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

  const openRailWidth = railWidth === null ? 'clamp(368px, 28vw, 560px)' : `${railWidth}px`
  const effectiveRailWidth = open ? openRailWidth : `${COLLAPSED_WIDTH}px`
  const backText = backTarget === 'chat' ? 'Chat' : VIEW_TITLES[backTarget]
  const accessibleBack = `Back to ${backTarget === 'chat' ? 'chat' : VIEW_TITLES[backTarget]}`

  return (
    <>
      {open && (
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
          open
            ? 'max-[860px]:!w-[min(90vw,32rem)] max-[860px]:shadow-xl'
            : ''
        }`}
        aria-label="Chat, template and results"
      >
        {!open && (
          <div className="flex h-full flex-col items-center">
            <button
              ref={expandButton}
              className="flex cursor-pointer items-center justify-center py-3 text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
              type="button"
              title="Expand panel"
              onClick={onToggle}
            >
              <PanelToggleIcon side="right" />
            </button>
            <span className="mt-0.5 text-overline font-bold uppercase tracking-[0.14em] text-ink-muted [writing-mode:vertical-rl]">
              {view === 'chat' ? 'Project chat' : `Project chat · ${VIEW_TITLES[view]}`}
            </span>
          </div>
        )}
        {/* Collapsed, the rail keeps everything below mounted, so a collapse never destroys work in it. `hidden` beats
            `flex` only through the preflight's `[hidden] { display: none !important }`. */}
        <div hidden={!open} className="flex h-full min-h-0 flex-col">
          {/* As tall as the document's tab strip, so their bottom lines meet; the title starts at the cards' left edge. */}
          <div className="flex min-h-[52px] shrink-0 items-center gap-1 bg-navigation py-1.5 pl-3.5 pr-2">
            {view === 'chat' ? (
              <div className="min-w-0 flex-1">
                <h2 className="m-0 truncate text-overline font-bold uppercase tracking-[0.12em] text-ink-muted">Project chat</h2>
                {projectName && <span className="sr-only">{projectName}</span>}
              </div>
            ) : (
              <>
                <button
                  type="button"
                  aria-label={accessibleBack}
                  title={accessibleBack}
                  onClick={onBack}
                  className="flex shrink-0 cursor-pointer items-center gap-1 rounded-[3px] px-1.5 py-1 text-compact font-semibold text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
                >
                  <span aria-hidden="true">←</span> {backText}
                </button>
                <h2 className="m-0 min-w-0 flex-1 truncate text-[13px] font-bold text-ink has-[~div:not(:empty):not([hidden])]:sr-only">{VIEW_TITLES[view]}</h2>
              </>
            )}
            {headerActions?.(iconButtonClass)}
            {view === 'chat' && onHistory && (
              <button type="button" className={iconButtonClass} title="History" aria-label="History" onClick={onHistory}>
                <HistoryIcon />
              </button>
            )}
            <button
              ref={collapseButton}
              className={iconButtonClass}
              type="button"
              title="Collapse panel"
              onClick={onToggle}
            >
              <PanelToggleIcon side="right" />
            </button>
          </div>
          {children}
        </div>
      </aside>
    </>
  )
}

export function RailPanel({ view, active, scroll = view === 'history', children }: {
  view: RailView
  active: RailView
  scroll?: boolean
  children: ReactNode
}) {
  return (
    <div id={`rail-panel-${view}`} role="region" aria-label={view === 'chat' ? 'Project chat' : VIEW_TITLES[view]}
      tabIndex={-1} hidden={active !== view}
      className={`min-h-0 flex-1 ${view === 'schema' ? 'template-pane' : ''} ${scroll ? 'overflow-y-auto' : ''}`}>
      {children}
    </div>
  )
}

/** Where the document's workflow stands: its headline and tone, the card's tint and badge following the tone. */
type CardTone = 'done' | 'busy' | 'failed' | 'halted' | 'todo'
type Status = ExtractionExecutionStatus | 'INTERRUPTED'
const STATUS_HEADLINES: Record<Status, readonly [string, CardTone]> = {
  QUEUED: ['Extraction queued', 'busy'], RUNNING: ['Extraction running', 'busy'], PAUSING: ['Pausing extraction…', 'busy'],
  PAUSED: ['Extraction paused', 'halted'], STOPPING: ['Stopping extraction…', 'busy'], STOPPED: ['Extraction stopped', 'halted'],
  FAILED: ['Extraction failed', 'failed'], COMPLETED: ['Extraction completed', 'done'],
  INTERRUPTED: ['Extraction interrupted', 'halted'],
}
const CARD_TINT: Record<CardTone, string> = { done: 'bg-green-soft', failed: 'bg-danger-soft', busy: 'bg-surface', halted: 'bg-surface', todo: 'bg-surface' }
const BADGE: Record<CardTone, string> = {
  done: 'bg-green', failed: 'bg-danger', busy: 'border border-line-strong bg-surface', halted: 'border border-line-strong bg-surface text-ink-muted',
  todo: 'border border-line-strong bg-surface text-compact font-bold text-ink-muted',
}

export function WorkflowCard({
  template, generating, shown, sourceDocumentName, resultCount, onView, repeat, actions,
}: {
  template?: { nodes?: readonly SchemaNode[]; scope?: RecordScope | null; approved?: boolean }
  generating?: boolean
  shown?: { executionStatus: Status; strategy?: 'ARTICLE' | 'CATALOG' } | null
  sourceDocumentName?: string
  resultCount?: number
  onView: (view: 'schema' | 'results') => void
  repeat?: ReactNode
  actions: ReactNode
}) {
  const count = template?.nodes && countTemplateFields(nodesToTemplate(template.nodes))
  const fields = count != null ? `${count} field${count === 1 ? '' : 's'}` : undefined
  const scope = template?.scope && RECORD_SCOPE_WORDS[template.scope].short.toLowerCase()
  const approval = template?.approved == null ? undefined : template.approved ? 'approved' : 'draft'
  const schemaDetail = template ? [fields, scope, approval].filter(Boolean).join(' · ')
    : generating ? 'Generating…' : 'Not created yet'
  // The schema is the project's; results are one document's, named so the chat never reads as that document's own.
  // The status leads: the line truncates, and a long file name must not push it out of view.
  const resultsDetail = [shown?.executionStatus.toLowerCase() ?? 'not run yet', sourceDocumentName].filter(Boolean).join(' · ')
  // The shown Extraction's state leads; before one, the template's.
  const [headline, tone]: readonly [string, CardTone] = generating ? ['Generating template…', 'busy']
    : shown ? STATUS_HEADLINES[shown.executionStatus]
      : template ? ['Ready to extract', 'todo'] : ['No template yet', 'todo']
  const templateWord = generating ? 'generating…' : !template ? 'not created yet'
    : shown?.strategy ? RECORD_SCOPE_WORDS[shown.strategy === 'ARTICLE' ? 'document' : 'records'].short.toLowerCase() : scope ?? fields

  return (
    <nav aria-label="Template and results" className={`mx-3.5 mt-3.5 shrink-0 rounded-card border border-line px-3 pt-3.5 pb-2.5 ${CARD_TINT[tone]}`}>
      <div className="flex items-start gap-3">
        <span aria-hidden="true" className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-full ${BADGE[tone]}`}>
          {tone === 'done' ? <ApprovedGlyph className="text-white" /> : tone === 'failed' ? <RejectedGlyph className="text-white" />
            : tone === 'busy' ? <SpinnerGlyph /> : tone === 'halted' ? (shown?.executionStatus === 'PAUSED' ? <PauseGlyph /> : <StopGlyph />)
              : template ? 2 : 1}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-bold text-ink">{headline}</h3>
          <p className="mt-0.5 text-secondary text-ink-muted">
            Template: {[templateWord, approval].filter(Boolean).join(' · ')}
            {resultCount != null && shown?.strategy && <> · <span className="whitespace-nowrap">Results: {resultCount} {shown.strategy === 'ARTICLE' ? (resultCount === 1 ? 'field' : 'fields') : (resultCount === 1 ? 'value' : 'values')}</span></>}
          </p>
        </div>
        {repeat}
      </div>
      {/* A button that does not fit takes the next row whole: no label breaks inside its button. */}
      <div className="mt-3.5 flex flex-wrap gap-2 [&>button]:min-h-9 [&>button]:flex-auto [&>button]:whitespace-nowrap [&_svg]:size-5">
        <Button aria-label={`Open template: ${schemaDetail}`} onClick={() => onView('schema')}>View template</Button>
        {actions}
        <Button variant={shown ? 'primary' : 'secondary'} aria-label={`Open results: ${resultsDetail}`} onClick={() => onView('results')}>Open results</Button>
      </div>
    </nav>
  )
}
