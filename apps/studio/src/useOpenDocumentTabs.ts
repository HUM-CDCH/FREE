import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { NavigableRoute, Route } from './projectNavigation'

export type DocumentTab = { sourceDocumentId: string; name: string }

type ProjectTabs = {
  tabs: DocumentTab[]
  /** Most recently active first. The first entry is the active document. */
  recents: string[]
}

const empty: ProjectTabs = { tabs: [], recents: [] }

function activated(state: ProjectTabs, id: string): ProjectTabs {
  if (state.recents[0] === id) return state
  return { ...state, recents: [id, ...state.recents.filter(previous => previous !== id)] }
}

/** Per-project UI state. The route alone decides which document is opened. */
export function useOpenDocumentTabs() {
  const [byProject, setByProject] = useState<Record<string, ProjectTabs>>({})
  // Commands in a single event must see each other before React commits the next render.
  const latest = useRef(byProject)
  const update = useCallback((project: string, change: (state: ProjectTabs) => ProjectTabs) => {
    const current = latest.current[project] ?? empty
    const next = change(current)
    if (next !== current) {
      latest.current = { ...latest.current, [project]: next }
      setByProject(latest.current)
    }
    return next.recents[0] ?? null
  }, [])

  const tabsFor = useCallback((project: string) => byProject[project]?.tabs ?? empty.tabs, [byProject])
  const activeSourceDocumentIdFor = useCallback((project: string) => byProject[project]?.recents[0] ?? null, [byProject])

  const open = useCallback((project: string, sourceDocumentId: string, name: string) => {
    update(project, state => {
      const known = state.tabs.some(tab => tab.sourceDocumentId === sourceDocumentId)
      return activated(known ? state : { ...state, tabs: [...state.tabs, { sourceDocumentId, name }] }, sourceDocumentId)
    })
  }, [update])

  const activate = useCallback((project: string, id: string) => {
    update(project, state => activated(state, id))
  }, [update])

  const close = useCallback((project: string, id: string) => update(project, state => ({
    tabs: state.tabs.filter(tab => tab.sourceDocumentId !== id),
    recents: state.recents.filter(previous => previous !== id),
  })), [update])

  const nextAfterClose = useCallback(
    (project: string, id: string) => latest.current[project]?.recents.find(previous => previous !== id) ?? null,
    [],
  )

  // Only a complete directory can retire a tab. A loading web branch cannot.
  const reconcile = useCallback((project: string, sources: readonly DocumentTab[]) => {
    update(project, state => {
      if (!state.tabs.length) return state
      const available = new Map(sources.map(source => [source.sourceDocumentId, source]))
      if (state.tabs.every(tab => available.get(tab.sourceDocumentId)?.name === tab.name)) return state
      return {
        tabs: state.tabs.flatMap(tab => available.get(tab.sourceDocumentId) ?? []),
        recents: state.recents.filter(id => available.has(id)),
      }
    })
  }, [update])

  const hasTab = useCallback(
    (project: string, id: string) => (latest.current[project]?.tabs ?? empty.tabs).some(tab => tab.sourceDocumentId === id),
    [],
  )

  return { tabsFor, activeSourceDocumentIdFor, hasTab, open, activate, close, nextAfterClose, reconcile }
}

export function useDocumentNavigation(
  route: Route,
  navigate: (next: NavigableRoute) => void,
  openedName: string | undefined,
  sources?: readonly DocumentTab[],
  beforeNavigate?: (next: NavigableRoute) => Promise<boolean> | boolean,
  onSupersedeNavigation?: () => void,
) {
  const { open, activate, close, nextAfterClose, reconcile, tabsFor, activeSourceDocumentIdFor, hasTab } = useOpenDocumentTabs()
  const project = route.kind === 'document' || route.kind === 'project' ? route.projectContextId : null
  const document = route.kind === 'document' ? route.sourceDocumentId : null
  const navSeqRef = useRef(0)
  const pendingActivationRef = useRef<{ project: string; sourceDocumentId: string; seq: number } | null>(null)
  const cancelPendingNavigation = useCallback(() => {
    navSeqRef.current += 1
    pendingActivationRef.current = null
  }, [])

  useLayoutEffect(() => {
    if (project && sources) reconcile(project, sources)
  }, [project, sources, reconcile])

  // Route changes open tabs. A background directory refresh must not reopen a closing tab.
  useLayoutEffect(() => {
    if (project && document && openedName !== undefined) open(project, document, openedName)
  }, [project, document, openedName, open])

  function runGuarded(
    next: NavigableRoute,
    commit: () => void,
    pendingActivation?: { project: string; sourceDocumentId: string },
  ) {
    onSupersedeNavigation?.()
    if (!beforeNavigate) {
      commit()
      return
    }
    const seq = ++navSeqRef.current
    pendingActivationRef.current = pendingActivation ? { ...pendingActivation, seq } : null
    const decision = beforeNavigate(next)
    if (typeof decision === 'boolean') {
      if (pendingActivationRef.current?.seq === seq) pendingActivationRef.current = null
      if (decision) commit()
      return
    }
    void decision.then(allowed => {
      if (pendingActivationRef.current?.seq === seq) pendingActivationRef.current = null
      if (allowed && navSeqRef.current === seq) commit()
    }, () => {
      if (pendingActivationRef.current?.seq === seq) pendingActivationRef.current = null
    })
  }

  function show(projectContextId: string, sourceDocumentId: string) {
    if (projectContextId !== project || sourceDocumentId !== document)
      navigate({ kind: 'document', projectContextId, sourceDocumentId })
  }

  function openSourceDocument(projectContextId: string, sourceDocumentId: string, name: string) {
    if (projectContextId === project && sourceDocumentId === document) {
      // Re-selecting the active document supersedes any pending background tab or shell navigation.
      navSeqRef.current += 1
      pendingActivationRef.current = null
      onSupersedeNavigation?.()
      open(projectContextId, sourceDocumentId, name)
      return
    }
    const next: NavigableRoute = { kind: 'document', projectContextId, sourceDocumentId }
    const wasAlreadyOpen = hasTab(projectContextId, sourceDocumentId)
    runGuarded(
      next,
      () => {
        // If the document was already open in the background tab strip and was closed or retired
        // while `beforeNavigate` was pending, never reopen it.
        if (wasAlreadyOpen && !hasTab(projectContextId, sourceDocumentId)) return
        open(projectContextId, sourceDocumentId, name)
        navigate(next)
      },
      { project: projectContextId, sourceDocumentId },
    )
  }

  const tabs = project ? tabsFor(project) : []
  const tabBar = project && tabs.length ? {
    tabs,
    activeSourceDocumentId: activeSourceDocumentIdFor(project),
    onActivate(id: string) {
      if (id === document) {
        // Re-selecting the active tab supersedes any pending background tab or shell navigation.
        navSeqRef.current += 1
        pendingActivationRef.current = null
        onSupersedeNavigation?.()
        activate(project, id)
        return
      }
      const next: NavigableRoute = { kind: 'document', projectContextId: project, sourceDocumentId: id }
      runGuarded(
        next,
        () => {
          // Never reopen a tab that was closed or retired while `beforeNavigate` was pending.
          if (!hasTab(project, id)) return
          activate(project, id)
          navigate(next)
        },
        { project, sourceDocumentId: id },
      )
    },
    onClose(id: string) {
      if (id !== document) {
        close(project, id)
        if (
          pendingActivationRef.current?.project === project
          && pendingActivationRef.current.sourceDocumentId === id
        ) {
          navSeqRef.current += 1
          pendingActivationRef.current = null
        }
        return
      }
      const previewNext = nextAfterClose(project, id)
      const nextRoute: NavigableRoute = previewNext
        ? { kind: 'document', projectContextId: project, sourceDocumentId: previewNext }
        : { kind: 'project', projectContextId: project, tab: 'sources' }
      runGuarded(nextRoute, () => {
        const next = close(project, id)
        if (next) show(project, next)
        else navigate({ kind: 'project', projectContextId: project, tab: 'sources' })
      })
    },
    onNavigateProject() {
      const next: NavigableRoute = {
        kind: 'project', projectContextId: project,
        tab: route.kind === 'document' && route.fromSchemaBuilder ? 'schemas' : 'sources',
      }
      if (route.kind !== 'document') {
        navigate(next)
        return
      }
      runGuarded(next, () => {
        navigate(next)
      })
    },
  } : null
  return { openSourceDocument, tabBar, cancelPendingNavigation }
}
