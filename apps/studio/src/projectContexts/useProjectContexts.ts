import { createContext, useContext, useEffect } from 'react'
import type { Route } from '../projectNavigation'
import type { SourceIngestion } from '../../shared/sourceDocumentIngestion.contract'
import type { SourceIngestionItem, SourceLayout } from '../sourceIngestionMachine'
import type { SourceDocumentReprocessResponse } from '../../shared/sourceDocumentReprocess.contract'
import type {
  ProjectContext,
  ProjectContextActivityEvent,
  ProjectContextDetail,
  ProjectContextFailure,
} from './transport'

export type ProjectBranch =
  | { status: 'loading' }
  | { status: 'error'; failure: ProjectContextFailure }
  | { status: 'ready'; detail: ProjectContextDetail }

/** The routed branch, stripped of Source Document detail the shell never needs. */
export type ProjectContextRouteBranch =
  | { status: 'loading' }
  | { status: 'error'; failure: ProjectContextFailure }
  | { status: 'ready' }

/** The only routed state the surrounding shell needs from this feature. */
export type ProjectContextRouteState = {
  branch: ProjectContextRouteBranch | undefined
  documentContained: boolean | null
}

/** A write answers `null` when the rail already shows its acknowledged result. */
export type WriteResult = Promise<ProjectContextFailure | null>

export type ProjectContextsValue = {
  /** Pinned first, then in the listing's own order. */
  projects: ProjectContext[]
  selectTemplate?: (projectContextId: string, id: string | null) => void
  /** Pinned Project Context IDs, kept in this browser. */
  pinned: ReadonlySet<string>
  togglePin: (projectContextId: string) => void
  /** Latest persisted events across the researcher's Project Contexts. */
  recentActivity: ProjectContextActivityEvent[]
  listState:
    | { status: 'loading' | 'ready' }
    | { status: 'error'; failure: ProjectContextFailure }
  branches: Readonly<Record<string, ProjectBranch>>
  loadBranch: (projectContextId: string, retry?: boolean) => void
  retryList: () => void
  /**
   * Re-reads the list silently (unlike `retryList`, never flips `listState`
   * to `loading`) — for a caller that just committed something the
   * persisted `summary` (phase, `schemaStabilised`, counts, …) reflects,
   * like approving a schema or stabilising a revision, so that summary
   * doesn't sit stale until the next full reload.
   */
  refreshProjects: () => void
  /** Resolves to the acknowledged summary so the caller can navigate to it. */
  createProject: (
    name: string,
  ) => Promise<
    | { created: ProjectContext; failure?: undefined }
    | { created?: undefined; failure: ProjectContextFailure }
  >
  renameProject: (projectContextId: string, name: string) => WriteResult
  /** Deletion never navigates; the caller routes away from a deleted selection. */
  deleteProject: (projectContextId: string) => WriteResult
  deleteSourceDocument: (
    projectContextId: string,
    sourceDocumentId: string,
  ) => WriteResult
  /**
   * Merges an acknowledged ingestion into an already-read branch and fences any
   * branch read still in flight. Navigation never waits on it: the durable
   * response is the authority, the rail cache is only a view of it.
   */
  acknowledgeSourceDocument: (
    projectContextId: string,
    document: SourceDocumentReprocessResponse,
  ) => void
  /**
   * This tab's uploads until Studio admits them, and its reprocessing, across
   * every Project Context. The queue outlives any one page: navigating away
   * mid-queue must not drop the files still waiting to be sent.
   */
  ingestingSources: readonly SourceIngestionItem[]
  /** Studio's Source Ingestions per observed Project Context: the queue itself, as the server holds it. */
  ingestions: Readonly<Record<string, ProjectIngestions>>
  /** Keeps the Project Context's Source Ingestions observed until the returned release is called. */
  observeIngestions: (projectContextId: string) => () => void
  /** Dismisses a failed Source Ingestion; the failure when Studio refused, null when it is gone. */
  dismissIngestion: (projectContextId: string, workflowId: string) => WriteResult
  /** Retries a failed Source Ingestion from the PDF Studio kept; the failure when Studio refused, null once admitted. */
  retryIngestion: (projectContextId: string, workflowId: string) => WriteResult
  addSources: (
    sources: readonly {
      projectContextId: string
      file: File
      layout?: SourceLayout
    }[],
  ) => void
  reprocessSource: (source: {
    projectContextId: string
    sourceDocumentId: string
    expectedRepresentationId: string
    name: string
    layout: SourceLayout
  }) => void
  sourceRevisions: Readonly<Record<string, string>>
  retrySource: (itemId: string) => void
}

export type ProjectIngestions = {
  status: 'ready' | 'unavailable'
  /** The last successful listing; kept while a later read fails. */
  ingestions: readonly SourceIngestion[]
  /** The last read failed: the rows are the last known ones. */
  stale: boolean
}

/**
 * A project's unfinished Source Documents, as one list in two halves: this
 * tab's items until Studio lists them, then Studio's own Source Ingestions.
 * A succeeded ingestion is not here: it is the branch's Source Document.
 */
export function pendingSources(
  { ingestingSources, ingestions }: Pick<ProjectContextsValue, 'ingestingSources' | 'ingestions'>,
  projectContextId: string,
) {
  const listed = ingestions[projectContextId]?.ingestions ?? []
  const listedIds = new Set(listed.map((row) => row.workflowId))
  return {
    // An admitted upload can be listed before the machine drops it: the listing wins.
    queued: ingestingSources.filter(
      (source) =>
        source.projectContextId === projectContextId &&
        (source.kind === 'reprocess' || source.status !== 'admitted' || !listedIds.has(source.workflowId!)),
    ),
    listed: listed.filter((row) => row.status !== 'succeeded'),
  }
}

export const ProjectContextsContext =
  createContext<ProjectContextsValue | null>(null)

export function useProjectContexts(): ProjectContextsValue {
  const value = useContext(ProjectContextsContext)
  if (!value)
    throw new Error('useProjectContexts requires a ProjectContextsProvider.')
  return value
}

/**
 * Keeps the routed branch read and narrows it for the shell. Callers receive
 * only what the workspace needs to render, never the branch cache itself.
 */
export function useProjectContextRouteState(
  route: Route,
): ProjectContextRouteState {
  const { branches, loadBranch } = useProjectContexts()
  const routedProjectContextId =
    route.kind === 'project' || route.kind === 'document'
      ? route.projectContextId
      : null
  const loadedBranch = routedProjectContextId
    ? branches[routedProjectContextId]
    : undefined
  const branch: ProjectContextRouteBranch | undefined =
    loadedBranch?.status === 'error'
      ? loadedBranch
      : loadedBranch
        ? { status: loadedBranch.status }
        : undefined
  const documentContained =
    route.kind === 'document' && loadedBranch?.status === 'ready'
      ? loadedBranch.detail.sourceDocuments.some(
          (document) => document.sourceDocumentId === route.sourceDocumentId,
        )
      : null

  useEffect(() => {
    if (routedProjectContextId) loadBranch(routedProjectContextId)
  }, [loadBranch, routedProjectContextId])

  return { branch, documentContained }
}
