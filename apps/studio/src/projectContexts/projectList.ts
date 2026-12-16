import type { ProjectContextActivitySummary, ProjectContextActivityEvent } from './transport'

/** Only facts available in this archive appear on the home page. */
export type ListedProject = {
  projectContextId: string
  name: string
  sourceDocumentCount: number
  summary: Omit<ProjectContextActivitySummary, 'lastActivityAt'> & { lastActivityAt?: string }
}

export type ProjectList = {
  projects: ListedProject[]
  pinned: ReadonlySet<string>
  togglePin: (id: string) => void
  listState: { status: 'loading' | 'ready' } | { status: 'error'; failure: { message: string } }
  retryList?: () => void
  recentActivity?: ProjectContextActivityEvent[]
  createProject: (name: string) => Promise<
    | { created: { projectContextId: string }; failure?: undefined }
    | { created?: undefined; failure: { message: string } }
  >
}
