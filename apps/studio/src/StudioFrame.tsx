import { useState, useRef, useEffect, type ReactNode } from 'react'
import PanelToggleIcon from './PanelToggleIcon'
import type { Route, NavigableRoute } from './projectNavigation'
import type { ProjectContextRailProps } from './projectContexts/ProjectContextRailView'

const collapsedWidth = 46
const navMin = 150
const navMax = 400
const clampNavWidth = (width: number) =>
  Math.min(navMax, Math.max(navMin, width))

type Navigation = Pick<ProjectContextRailProps, 'open' | 'onToggle' | 'onNavigate' | 'onOpenSourceDocument'>
type OpenDocument = Navigation['onOpenSourceDocument']

export default function StudioFrame({
  route, title, homeHref, logo, icon, onNavigate, onOpenSourceDocument, rail, tabs, children, panels,
}: {
  route: Route
  title?: string
  homeHref: string
  logo: string
  icon: string
  onNavigate: (route: NavigableRoute) => void
  onOpenSourceDocument: OpenDocument
  rail: (navigation: Navigation) => ReactNode
  tabs?: (toggle: ReactNode) => ReactNode
  children: (openDocument: OpenDocument) => ReactNode
  panels?: ReactNode
}) {
  const [navOpen, setNavOpen] = useState(true)
  const [narrowNavOpen, setNarrowNavOpen] = useState(false)
  const [customNavWidth, setNavWidth] = useState<number | null>(null)
  const navElement = useRef<HTMLDivElement>(null)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const resizeControllerRef = useRef<AbortController | null>(null)
  const contentRef = useRef<HTMLElement>(null)
  const routeFocusKey =
    route.kind === 'project'
      ? `project:${route.projectContextId}`
      : route.kind === 'document'
        ? `document:${route.projectContextId}:${route.sourceDocumentId}`
        : JSON.stringify(route)
  const previousRouteFocusKey = useRef(routeFocusKey)

  useEffect(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth)
      if (window.innerWidth < 860) setNarrowNavOpen(false)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const navWidth = customNavWidth ?? Math.round(Math.max(212, Math.min(290, viewportWidth * 0.151)))
  const narrowViewport = viewportWidth < 860
  // On a narrow viewport the rail is an overlay, so anything that moves the
  // researcher somewhere else also dismisses it.
  const closeNarrowNav = () => setNarrowNavOpen(false)
  const effectiveNavOpen = narrowViewport ? narrowNavOpen : navOpen
  const effectiveNavWidth = effectiveNavOpen
    ? narrowViewport
      ? Math.min(navWidth, viewportWidth - 48)
      : navWidth
    : narrowViewport
      ? 0
      : collapsedWidth

  useEffect(() => () => {
    if (!resizeControllerRef.current) return
    resizeControllerRef.current.abort()
    document.body.style.cursor = ''
  }, [])

  useEffect(() => {
    if (previousRouteFocusKey.current === routeFocusKey) return
    previousRouteFocusKey.current = routeFocusKey
    queueMicrotask(() => {
      // The rail is persistent navigation, so leave focus in it: the next
      // project stays one Tab away and `aria-current` announces the change.
      // Anywhere else, move focus to the new content.
      if (document.activeElement?.closest('[data-project-rail]')) return
      contentRef.current?.focus()
    })
  }, [routeFocusKey])

  const openSourceDocument: OpenDocument = (...args) => {
    if (narrowViewport) closeNarrowNav()
    onOpenSourceDocument(...args)
  }
  const hasOpenDocumentTabs = Boolean(tabs)
  const narrowNavToggle = narrowViewport && !effectiveNavOpen && (
    <button
      className={`grid size-10 shrink-0 place-items-center rounded-md border border-line bg-surface/95 text-ink-muted shadow-sm backdrop-blur outline-none transition-colors hover:text-ink ${
        hasOpenDocumentTabs ? 'self-center' : 'fixed left-2 top-2 z-30'
      }`}
      type="button"
      aria-label="Open project navigation"
      title="Open project navigation"
      onClick={() => setNarrowNavOpen(true)}
    >
      <PanelToggleIcon side="left" />
    </button>
  )

  function startResize(event: React.MouseEvent) {
    event.preventDefault()
    resizeControllerRef.current?.abort()
    const controller = new AbortController()
    resizeControllerRef.current = controller
    const startX = event.clientX
    const startWidth = navWidth
    let width = startWidth
    const onMove = (moveEvent: MouseEvent) => {
      width = clampNavWidth(startWidth + moveEvent.clientX - startX)
      navElement.current?.style.setProperty('--nav-width', `${width}px`)
    }
    const onUp = () => {
      controller.abort()
      if (resizeControllerRef.current === controller)
        resizeControllerRef.current = null
      document.body.style.cursor = ''
      setNavWidth(width)
    }
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', onMove, { signal: controller.signal })
    window.addEventListener('mouseup', onUp, { signal: controller.signal })
  }

  const toggleNav = () => {
    if (!narrowViewport) setNavOpen((open) => !open)
    else setNarrowNavOpen((open) => !open)
  }

  const navigateFromRail = (nextRoute: NavigableRoute) => {
    if (narrowViewport) closeNarrowNav()
    onNavigate(nextRoute)
  }

  return (
    <main className="flex h-dvh overflow-hidden bg-canvas text-ink">
      {/* Parked off-screen by transform, not `sr-only`: `focus:not-sr-only`
          would set `position: static` and drop the link into this flex row,
          shoving the whole shell sideways on the first Tab. */}
      <a
        href="#main-content"
        className="fixed left-2 top-2 z-50 -translate-y-16 rounded-sm bg-surface px-3 py-2 text-sm font-semibold text-ink shadow-float focus:translate-y-0 motion-safe:transition-transform"
      >
        Skip to content
      </a>
      {/* React 19 hoists this into <head>; no title-sync effect needed. */}
      <title>{title ?? 'FREE Studio'}</title>
      {/* Above the document's chat rail (z-30) and its toast (z-40), which overlay the page under 860px too. */}
      {narrowViewport && effectiveNavOpen && (
        <button
          className="fixed inset-0 z-45 cursor-default bg-ink/45 backdrop-blur-[1px]"
          type="button"
          aria-label="Close project navigation"
          onClick={closeNarrowNav}
        />
      )}
      <div
        data-project-rail
        ref={navElement}
        style={{ width: 'var(--nav-width)', '--nav-width': `${effectiveNavWidth}px` } as React.CSSProperties}
        className={`flex shrink-0 flex-col overflow-hidden group/nav border-r border-line/60 bg-navigation transition-[width] duration-200 motion-reduce:transition-none ${
          narrowViewport
            ? 'fixed inset-y-0 left-0 z-46 shadow-xl'
            : 'relative'
        }`}
      >
        <div
          className={`flex h-14 shrink-0 items-center gap-2.5 ${
            effectiveNavOpen ? 'justify-start px-6' : 'justify-center px-2'
          }`}
        >
          <a
            href={homeHref}
            aria-label="Studio home"
            className="inline-flex items-center rounded-control outline-none"
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return
              event.preventDefault()
              if (route.kind !== 'root') navigateFromRail({ kind: 'root' })
            }}
          >
            {effectiveNavOpen ? (
              <img src={logo} alt="" className="h-12 w-[104px] shrink-0 object-contain" />
            ) : (
              <img
                src={icon}
                alt=""
                className="size-6 shrink-0 object-contain"
              />
            )}
          </a>
          {effectiveNavOpen && (
            <button
              data-rail-toggle
              className="ml-auto cursor-pointer rounded-sm p-1 text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
              type="button"
              aria-label="Collapse projects"
              title="Collapse projects"
              onClick={toggleNav}
            >
              <PanelToggleIcon side="left" />
            </button>
          )}
        </div>
        <aside className="min-h-0 flex-1" aria-label="Project navigation">
          {rail({
            open: effectiveNavOpen,
            onToggle: toggleNav,
            onNavigate: navigateFromRail,
            onOpenSourceDocument: openSourceDocument,
          })}
        </aside>
      </div>
      {effectiveNavOpen && !narrowViewport && (
        <div
          className="z-5 -ml-1.25 w-1.25 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-accent-soft focus-visible:bg-accent-soft focus-visible:outline-none"
          role="separator"
          aria-label="Resize project navigation"
          aria-orientation="vertical"
          aria-valuemin={navMin}
          aria-valuemax={navMax}
          aria-valuenow={navWidth}
          tabIndex={0}
          title="Drag to resize"
          onMouseDown={startResize}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            setNavWidth(clampNavWidth(navWidth + (event.key === 'ArrowLeft' ? -10 : 10)))
          }}
        />
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {tabs ? tabs(narrowNavToggle) : narrowNavToggle}
        <section
          id="main-content"
          ref={contentRef}
          tabIndex={-1}
          className="relative min-h-0 min-w-0 flex-1"
          aria-label={
            route.kind === 'root'
              ? 'Projects'
              : route.kind === 'project'
                ? 'Project'
                : 'Source Document'
          }
        >
          {children(openSourceDocument)}
        </section>
      </div>
      {panels}
    </main>
  )
}
