import { createActorContext } from '@xstate/react'
import type { ReactNode } from 'react'
import { useCallback, useEffect } from 'react'
import AppFrame from './AppFrame'
import { TemplateExit, useTemplateExit } from './projectContexts/templateExitGuard'
import { ProjectContextsProvider } from './projectContexts/ProjectContextsProvider'
import {
  useProjectContexts,
  useProjectContextRouteState } from './projectContexts/useProjectContexts'
import {
  browserNavigationDeps,
  navigationMachine,
  parseRoute,
  type NavigableRoute,
} from './projectNavigation'
import { browserStudioPathname } from './studioUrl.js'

const Navigation = createActorContext(navigationMachine)

export function ProjectNavigationProvider({
  children,
}: {
  children: ReactNode
}) {
  return (
    <Navigation.Provider
      logic={navigationMachine}
      options={{
        input: {
          deps: browserNavigationDeps(),
          initialRoute: parseRoute(browserStudioPathname(), location.search),
        },
      }}
    >
      <ProjectContextsProvider>{children}</ProjectContextsProvider>
    </Navigation.Provider>
  )
}

export function ProjectRoutes() {
  const actor = Navigation.useActorRef()
  const templateExit = useTemplateExit()
  const snapshot = Navigation.useSelector((state) => state)
  const { route, snapshot: openDocument, failure } = snapshot.context
  const navigate = useCallback(
    (nextRoute: NavigableRoute, replace = false, fromExtractionId?: string) => {
      if (!templateExit.canLeave()) return
      actor.send({ type: 'NAVIGATE', route: nextRoute, replace, fromExtractionId })
    },
    [actor, templateExit],
  )
  const { sourceRevisions, selectTemplate } = useProjectContexts()
  // Remember a deliberate History or batch link only after its own document has loaded.
  const routedTemplate = route.kind === 'document' && route.extractionId &&
    route.projectContextId === openDocument?.projectContext.projectContextId &&
    route.sourceDocumentId === openDocument.sourceDocument.sourceDocumentId &&
    route.extractionId === openDocument.latestAttempt?.extractionId
      ? openDocument.latestAttempt.extractionSchema.extractionSchemaId : null
  const loadedProject = openDocument?.projectContext.projectContextId
  useEffect(() => {
    if (loadedProject && routedTemplate) selectTemplate?.(loadedProject, routedTemplate)
  }, [loadedProject, routedTemplate, selectTemplate])
  const publishedRevision =
    route.kind === 'document' && !route.extractionId
      ? sourceRevisions[route.sourceDocumentId]
      : undefined
  useEffect(() => {
    if (publishedRevision) actor.send({ type: 'SOURCE_REPROCESSED' })
  }, [actor, publishedRevision],
  )
  const routedProjectContext = useProjectContextRouteState(route)
  const { branch: routedBranch, documentContained: routedDocumentContained } =
    routedProjectContext
  const opening =
    snapshot.matches('opening') ||
    (snapshot.matches('routing') &&
      route.kind === 'document' &&
      routedBranch?.status !== 'error')
  const onInitialResourceLoadFailure = useCallback(
    () => actor.send({ type: 'RESOURCE_FAILED' }),
    [actor],
  )
  const onRefreshDocument = useCallback(
    () => actor.send({ type: 'REFRESH' }),
    [actor],
  )
  const onRefreshReviewed = useCallback(
    () => actor.send({ type: 'REFRESH_REVIEWED' }),
    [actor],
  )

  useEffect(() => {
    if (route.kind !== 'document' || routedDocumentContained === null) return
    actor.send({
      type: routedDocumentContained
        ? 'DOCUMENT_CONTAINED'
        : 'DOCUMENT_NOT_CONTAINED',
    })
  }, [actor, route, routedDocumentContained])

  useEffect(() => {
    const changed = () => {
      const current = actor.getSnapshot().context
      const next = parseRoute(browserStudioPathname(), location.search)
      const mayLeave = templateExit.canLeave
      if (!(current.deps.acceptTraversal ? current.deps.acceptTraversal(mayLeave) : mayLeave())) return
      actor.send({ type: 'ROUTE_CHANGED', route: next })
    }
    addEventListener('popstate', changed)
    return () => removeEventListener('popstate', changed)
  }, [actor, templateExit])

  return (
    <TemplateExit.Provider value={templateExit}>
      <AppFrame
        route={route}
        routedProjectContext={routedProjectContext}
        openDocument={openDocument}
        opening={opening}
        failure={failure}
        onNavigate={navigate}
        onRetry={() => actor.send({ type: 'RETRY' })}
        onInitialResourceLoadFailure={onInitialResourceLoadFailure}
        onRefreshDocument={onRefreshDocument}
        onRefreshReviewed={onRefreshReviewed}
      />
    </TemplateExit.Provider>
  )
}
