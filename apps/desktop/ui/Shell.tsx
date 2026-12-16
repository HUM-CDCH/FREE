import { useMemo, type ReactNode } from 'react'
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
import type { WorkspaceState } from '../src/workspace.ts'
import { call } from './native.ts'

type Props = {
  data: WorkspaceState
  projectId: string
  sourceId: string
  onProject: (id: string, documentId?: string) => void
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

function directory({ projects, projectSources }: WorkspaceState) {
  const names = new Map(projects.map(({ id, name }) => [id, name]))
  const grouped = Map.groupBy(projectSources, source => source.projectId)
  const branches = Object.fromEntries(projects.map(({ id }) => [
    id, { status: 'ready' as const, detail: {
      sourceDocuments: (grouped.get(id) ?? []).map(({ id, name }) => ({ sourceDocumentId: id, name })),
    } },
  ]))
  const rows = projects.map(({ id, ...project }) => ({ projectContextId: id, ...project })).reverse()
  async function search(query: string, page: number) {
    const needle = query.toLowerCase()
    const matches = projectSources.filter(({ name }) => name.toLowerCase().includes(needle))
    const offset = page * documentSearchPageSize
    return {
      total: matches.length,
      documents: matches.slice(offset, offset + documentSearchPageSize).map(({ projectId, name, id }) => ({
        projectContextId: projectId, projectName: names.get(projectId)!, sourceDocumentId: id, name,
      })),
    }
  }
  return { rows, branches, search }
}

export default function Shell({ data, onProject, onConfigure, session, panels, children, projectId, sourceId }: Props) {
  useShiftWheelHorizontalScroll()
  const { rows, branches, search } = useMemo(() => directory(data), [data])
  const list = { ...useProjectPins(rows), branches, listState: { status: 'ready' as const }, createProject }
  const route: NavigableRoute = sourceId
    ? { kind: 'document', projectContextId: projectId, sourceDocumentId: sourceId }
    : projectId ? { kind: 'project', projectContextId: projectId, tab: 'sources' }
    : { kind: 'root' }
  function navigate(next: NavigableRoute) {
    if (next.kind === 'root') onProject('')
    else onProject(next.projectContextId, next.kind === 'document' ? next.sourceDocumentId : undefined)
  }
  const sources = branches[projectId]?.detail.sourceDocuments
  const { openSourceDocument, tabBar } = useDocumentNavigation(
    route, navigate, sources?.find(source => source.sourceDocumentId === sourceId)?.name, sources,
  )
  return (
    <StudioFrame
      route={route} title="FREE" homeHref="#main-content" logo={logo} icon={icon}
      onNavigate={navigate} onOpenSourceDocument={openSourceDocument}
      panels={panels}
      tabs={tabBar ? toggle => (
        <DocumentTabBar {...tabBar} projectName={rows.find(row => row.projectContextId === projectId)?.name ?? null}
          navigationToggle={toggle} />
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
