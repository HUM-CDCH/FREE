import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { documentSearchPageSize } from '../../studio/shared/projectNames'
import DocumentTabBar from '../../studio/src/DocumentTabBar'
import { useDocumentNavigation } from '../../studio/src/useOpenDocumentTabs'
import StudioFrame from '../../studio/src/StudioFrame'
import { ProjectContextRailView } from '../../studio/src/projectContexts/ProjectContextRailView'
import { StudioHomeView } from '../../studio/src/projectContexts/StudioHomeView'
import { useProjectPins } from '../../studio/src/projectContexts/useProjectPins'
import type { ProjectList } from '../../studio/src/projectContexts/projectList'
import type { NavigableRoute } from '../../studio/src/projectNavigation'
import { useShiftWheelHorizontalScroll } from '../../studio/src/useShiftWheelHorizontalScroll'
import logo from '../../studio/public/free-logo.png'
import icon from '../../studio/public/favicon.png'
import { call } from './native.ts'
import { projectSourceDocumentId, type DesktopWorkspaceState } from './session.ts'

type Props = {
  data: DesktopWorkspaceState
  projectId: string
  /** Stable `document.id` of the currently open PDF, or empty string on Project/Home view. */
  documentId: string
  /** Full in-memory Studio route (supports project tabs, batch members/grid/compare, document metadata). */
  route?: NavigableRoute
  onProject: (id: string, documentId?: string) => void
  onNavigate?: (next: NavigableRoute, replace?: boolean) => void
  canBack?: boolean
  canForward?: boolean
  onBack?: () => void
  onForward?: () => void
  onBeforeNavigate?: (next: NavigableRoute) => Promise<boolean> | boolean
  /** Notified whenever a Shell or tab-bar navigation (including active-tab reselection) supersedes any pending app navigation. */
  onSupersedeNavigation?: () => void
  /** Registers a callback allowing app-level guarded navigation to cancel pending Shell/tab navigations. */
  onRegisterCancelNavigation?: (cancel: (() => void) | null) => void
  onConfigure: () => void
  session: ReactNode
  panels?: ReactNode
  children: (activeDocumentId: string | null) => ReactNode
}

const createProject: ProjectList['createProject'] = async (name) => {
  try {
    const { id } = await call<{ id: string }>('createProject', { name })
    return { created: { projectContextId: id } }
  } catch {
    return { failure: { message: 'Could not create the project. Try again.' } }
  }
}

export function buildShellDirectory({ projects, projectSources, sources }: Pick<DesktopWorkspaceState, 'projects' | 'projectSources' | 'sources'>) {
  const names = new Map(projects.map(({ id, name }) => [id, name]))
  const revisionToDocumentId = new Map(sources.map(source => [source.id, source.documentId]))
  const grouped = Map.groupBy(projectSources, source => source.projectId)
  const branches = Object.fromEntries(projects.map(({ id }) => [
    id, { status: 'ready' as const, detail: {
      sourceDocuments: (grouped.get(id) ?? []).map(source => ({
        sourceDocumentId: projectSourceDocumentId(source, revisionToDocumentId),
        name: source.name,
      })),
    } },
  ]))
  const rows = projects.map(({ id, ...project }) => ({ projectContextId: id, ...project })).reverse()
  async function search(query: string, page: number) {
    const needle = query.toLowerCase()
    const matches = projectSources.filter(({ name }) => name.toLowerCase().includes(needle))
    const offset = page * documentSearchPageSize
    return {
      total: matches.length,
      documents: matches.slice(offset, offset + documentSearchPageSize).map(source => ({
        projectContextId: source.projectId,
        projectName: names.get(source.projectId)!,
        sourceDocumentId: projectSourceDocumentId(source, revisionToDocumentId),
        name: source.name,
      })),
    }
  }
  return { rows, branches, search }
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element
    && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null
  )
}

function HistoryControls({
  canBack,
  canForward,
  onBack,
  onForward,
}: {
  canBack: boolean
  canForward: boolean
  onBack?: () => void
  onForward?: () => void
}) {
  if (!onBack && !onForward) return null
  return (
    <div role="group" aria-label="Navigation history" className="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        aria-label="Go back"
        title="Back (Alt+Left)"
        disabled={!canBack}
        onClick={onBack}
        className="grid size-7 cursor-pointer place-items-center rounded-control border border-line bg-surface text-xs font-semibold text-ink-muted outline-none transition-colors hover:border-line-strong hover:text-ink focus-visible:border-accent disabled:cursor-default disabled:opacity-40"
      >
        <span aria-hidden="true">←</span>
      </button>
      <button
        type="button"
        aria-label="Go forward"
        title="Forward (Alt+Right)"
        disabled={!canForward}
        onClick={onForward}
        className="grid size-7 cursor-pointer place-items-center rounded-control border border-line bg-surface text-xs font-semibold text-ink-muted outline-none transition-colors hover:border-line-strong hover:text-ink focus-visible:border-accent disabled:cursor-default disabled:opacity-40"
      >
        <span aria-hidden="true">→</span>
      </button>
    </div>
  )
}

export default function Shell({
  data,
  onProject,
  onNavigate,
  canBack = false,
  canForward = false,
  onBack,
  onForward,
  onBeforeNavigate,
  onSupersedeNavigation,
  onRegisterCancelNavigation,
  onConfigure,
  session,
  panels,
  children,
  projectId,
  documentId,
  route: explicitRoute,
}: Props) {
  useShiftWheelHorizontalScroll()
  const { rows, branches, search } = useMemo(() => buildShellDirectory(data), [data])
  const list = { ...useProjectPins(rows), branches, recentActivity: data.recentActivity, listState: { status: 'ready' as const }, createProject }
  const route: NavigableRoute = explicitRoute ?? (
    documentId
      ? { kind: 'document', projectContextId: projectId, sourceDocumentId: documentId }
      : projectId
        ? { kind: 'project', projectContextId: projectId, tab: 'sources' }
        : { kind: 'root' }
  )
  const navSeqRef = useRef(0)
  function commitNavigate(next: NavigableRoute, replace?: boolean) {
    if (onNavigate) {
      onNavigate(next, replace)
      return
    }
    if (next.kind === 'root') onProject('')
    else onProject(next.projectContextId, next.kind === 'document' ? next.sourceDocumentId : undefined)
  }
  function cancelShellNavigation() {
    navSeqRef.current += 1
    onSupersedeNavigation?.()
  }
  const sources = branches[projectId]?.detail.sourceDocuments
  const { openSourceDocument, tabBar, cancelPendingNavigation } = useDocumentNavigation(
    route,
    commitNavigate,
    sources?.find(source => source.sourceDocumentId === documentId)?.name,
    sources,
    onBeforeNavigate,
    cancelShellNavigation,
  )
  useEffect(() => {
    onRegisterCancelNavigation?.(() => {
      navSeqRef.current += 1
      cancelPendingNavigation()
    })
    return () => onRegisterCancelNavigation?.(null)
  }, [onRegisterCancelNavigation, cancelPendingNavigation])

  useEffect(() => {
    if (!onBack && !onForward) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if (isEditableTarget(event.target)) return
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === 'ArrowLeft' && canBack && onBack) {
          event.preventDefault()
          onBack()
        } else if (event.key === 'ArrowRight' && canForward && onForward) {
          event.preventDefault()
          onForward()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canBack, canForward, onBack, onForward])

  function navigate(next: NavigableRoute, replace?: boolean) {
    cancelPendingNavigation()
    onSupersedeNavigation?.()
    if (!onBeforeNavigate) {
      navSeqRef.current += 1
      commitNavigate(next, replace)
      return
    }
    const seq = ++navSeqRef.current
    const decision = onBeforeNavigate(next)
    if (typeof decision === 'boolean') {
      if (decision) commitNavigate(next, replace)
      return
    }
    void decision.then(allowed => {
      if (allowed && navSeqRef.current === seq) commitNavigate(next, replace)
    }, () => {})
  }

  const historyButtons = (onBack || onForward) ? (
    <HistoryControls
      canBack={canBack}
      canForward={canForward}
      onBack={onBack}
      onForward={onForward}
    />
  ) : null

  return (
    <StudioFrame
      route={route} title="FREE" homeHref="#main-content" logo={logo} icon={icon}
      onNavigate={navigate} onOpenSourceDocument={openSourceDocument}
      panels={panels}
      tabs={tabBar ? toggle => (
        <DocumentTabBar
          {...tabBar}
          projectName={rows.find(row => row.projectContextId === projectId)?.name ?? null}
          navigationToggle={
            toggle || historyButtons ? (
              <div className="flex shrink-0 items-center gap-1.5">
                {toggle}
                {historyButtons}
              </div>
            ) : undefined
          }
        />
      ) : historyButtons ? toggle => (
        <div className="flex min-h-[42px] shrink-0 items-center gap-2 border-b border-line/60 bg-surface px-3 sm:px-6">
          {toggle}
          {historyButtons}
        </div>
      ) : undefined}
      rail={navigation => (
        <ProjectContextRailView
          {...navigation}
          list={list}
          selection={route}
          routedProjectContextId={projectId || null}
          onConfigure={onConfigure}
          session={session}
        />
      )}
    >
      {open => projectId ? children(tabBar?.activeSourceDocumentId ?? null) : (
        <StudioHomeView list={list} search={search} onNavigate={navigate} onOpenSourceDocument={open} />
      )}
    </StudioFrame>
  )
}
