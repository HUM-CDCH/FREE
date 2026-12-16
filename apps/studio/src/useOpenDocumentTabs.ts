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

  return { tabsFor, activeSourceDocumentIdFor, open, activate, close, reconcile }
}

export function useDocumentNavigation(
  route: Route,
  navigate: (next: NavigableRoute) => void,
  openedName: string | undefined,
  sources?: readonly DocumentTab[],
) {
  const { open, activate, close, reconcile, tabsFor, activeSourceDocumentIdFor } = useOpenDocumentTabs()
  const project = route.kind === 'document' || route.kind === 'project' ? route.projectContextId : null
  const document = route.kind === 'document' ? route.sourceDocumentId : null

  useLayoutEffect(() => {
    if (project && sources) reconcile(project, sources)
  }, [project, sources, reconcile])

  // Route changes open tabs. A background directory refresh must not reopen a closing tab.
  useLayoutEffect(() => {
    if (project && document && openedName !== undefined) open(project, document, openedName)
  }, [project, document, openedName, open])

  function show(projectContextId: string, sourceDocumentId: string) {
    if (projectContextId !== project || sourceDocumentId !== document)
      navigate({ kind: 'document', projectContextId, sourceDocumentId })
  }

  function openSourceDocument(projectContextId: string, sourceDocumentId: string, name: string) {
    open(projectContextId, sourceDocumentId, name)
    show(projectContextId, sourceDocumentId)
  }

  const tabs = project ? tabsFor(project) : []
  const tabBar = project && tabs.length ? {
    tabs,
    activeSourceDocumentId: activeSourceDocumentIdFor(project),
    onActivate(id: string) {
      activate(project, id)
      show(project, id)
    },
    onClose(id: string) {
      const next = close(project, id)
      if (id !== document) return
      if (next) show(project, next)
      else navigate({ kind: 'project', projectContextId: project, tab: 'sources' })
    },
    onNavigateProject() {
      navigate({
        kind: 'project', projectContextId: project,
        tab: route.kind === 'document' && route.fromSchemaBuilder ? 'schemas' : 'sources',
      })
    },
  } : null
  return { openSourceDocument, tabBar }
}
