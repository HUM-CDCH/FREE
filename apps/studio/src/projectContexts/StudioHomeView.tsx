import { useEffect, useRef, useState } from 'react'
import type { NavigableRoute } from '../projectNavigation'
import type { ListedProject, ProjectList } from './projectList'
import { documentSearchPageSize as PAGE_SIZE } from '../../shared/projectNames'
import { Button, EmptyState, Overline, PhaseProgress } from '../ui'
import type { PhaseProgressTone } from '../ui'
import { PinGlyph } from '../ui/icons'
import type { ProjectContextActivityEvent, searchSourceDocuments } from './transport'
import PlusIcon from '../PlusIcon'
import { CreateProjectModal } from './CreateProjectModal'
import { formatWait, runningBatchRemainingMs, useNow } from './ingestionEstimate'

type Search = typeof searchSourceDocuments

const phases = [
  { number: '01', name: 'Upload', copy: 'Add your Source Documents.' },
  {
    number: '02',
    name: 'Create template',
    copy: 'Describe what you want to extract; a template is drafted.',
  },
  { number: '03', name: 'Try out', copy: 'Try the template on a few documents and review the results.' },
  { number: '04', name: 'Approve', copy: 'Approve the template for the whole collection.' },
  { number: '05', name: 'Batch extract', copy: 'Run the approved template over every document.' },
  { number: '06', name: 'Review', copy: 'Review each value against its Evidence.' },
]

/**
 * The quiet one-line card meta from the persisted summary: the Source Document
 * count, then the most decision-relevant state — staleness first, then review
 * progress.
 */
function metaLine(project: ListedProject): string {
  const count = project.sourceDocumentCount
  const documents = `${count} ${count === 1 ? 'Source Document' : 'Source Documents'}`
  const summary = project.summary
  if (summary.staleSourceDocumentCount)
    return `${documents} · ${summary.staleSourceDocumentCount} changed since extraction`
  if (summary.extractedSourceDocumentCount)
    return `${documents} · ${summary.reviewedSourceDocumentCount} of ${summary.extractedSourceDocumentCount} reviewed`
  return documents
}

/** What happened, in the domain's own words. */
const eventLabels: Record<ProjectContextActivityEvent['kind'], string> = {
  extraction_appended: 'Extraction appended',
  review_decisions_stored: 'Review Decisions stored',
  schema_revision_appended: 'Template Revision appended',
  batch_extraction_opened: 'Batch Extraction opened',
}

/** The state color of a card's PhaseProgress bar, from the persisted summary. */
function summaryTone(summary: ListedProject['summary']): PhaseProgressTone {
  if (summary.runningBatch) return 'running'
  if (summary.staleSourceDocumentCount) return 'stale'
  if (
    summary.phase === 'review' &&
    summary.pendingExtractionSourceDocumentCount === 0 &&
    summary.reviewedSourceDocumentCount === summary.extractedSourceDocumentCount
  )
    return 'validated'
  return 'progress'
}

/** "12 Aug 2026" — the quiet day-level timestamp the card state line shows. */
function activityDay(timestamp: string): string {
  return new Date(timestamp).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

/** Marks a Project Context row, echoing the rail's folder-shaped grouping. */
function FolderIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none">
      <path
        d="M2.5 5.5c0-.55.45-1 1-1h3.3c.32 0 .62.15.81.4l.88 1.2h8c.55 0 1 .45 1 1v7.4c0 .55-.45 1-1 1h-13c-.55 0-1-.45-1-1z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * Shared column track, so the rows line up with their headings. Sized against
 * the content pane, not the viewport: the rail takes a user-resizable slice of
 * the window, so a viewport breakpoint promotes to three columns while the pane
 * is still too narrow for them and collapses the name track to nothing.
 */
const projectColumns =
  'grid-cols-1 @2xl:grid-cols-[minmax(0,1fr)_15rem_6.5rem]'

/** The zero-Project-Context welcome: promise, workflow walkthrough, one action. */
function FirstRun({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-8 overflow-y-auto p-4 pt-16 sm:gap-14 sm:p-12">
      <div className="flex max-w-lg flex-col items-center gap-3.5 text-center">
        <h1 className="text-[28px] leading-[1.2] font-semibold tracking-[-0.01em] text-ink sm:text-[38px] sm:leading-[1.25]">
          From source to structured data, with the evidence to prove it
        </h1>
        <p className="text-sm leading-relaxed text-ink-muted">
          Describe what you need in a conversation, approve the template it
          drafts, and review every extracted value against its source.
        </p>
      </div>

      <ol className="grid w-full max-w-xl grid-cols-2 items-start gap-6 sm:flex sm:max-w-none sm:flex-wrap sm:justify-center sm:gap-x-16 sm:gap-y-8">
        {phases.map((phase) => (
          // Centered from sm up: left-aligned columns under the centered hero
          // pull the row's visual weight left even though the track is centered.
          <li
            key={phase.number}
            className="flex min-w-0 flex-col gap-1.5 pt-4 sm:w-[150px] sm:items-center sm:text-center"
          >
            <span aria-hidden="true" className="font-mono text-[11px] text-accent">
              {phase.number}
            </span>
            <span className="text-[13px] font-semibold text-ink">
              {phase.name}
            </span>
            <span className="text-compact leading-relaxed text-ink-muted">
              {phase.copy}
            </span>
          </li>
        ))}
      </ol>

      <Button variant="positive" size="md" className="px-6 py-3" onClick={onCreate}>
        <PlusIcon />
        Create your first project
      </Button>
    </div>
  )
}

function Pages({ page, total, onPage }: { page: number; total: number; onPage: (page: number) => void }) {
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const shownPage = Math.min(page, pageCount - 1)
  const pageStart = shownPage * PAGE_SIZE
  return pageCount > 1 && (
    <nav aria-label="Pages" className="mt-4 flex items-center justify-end gap-3 text-[11px] text-ink-faint">
      <span>
        {pageStart + 1}–{Math.min(pageStart + PAGE_SIZE, total)} of {total}
      </span>
      <Button variant="secondary" size="sm" disabled={shownPage === 0} onClick={() => onPage(shownPage - 1)}>
        Previous
      </Button>
      <Button variant="secondary" size="sm" disabled={shownPage >= pageCount - 1} onClick={() => onPage(shownPage + 1)}>
        Next
      </Button>
    </nav>
  )
}

function DocumentResults({ needle, search, projects, onOpenSourceDocument, scrollToTop }: {
  needle: string
  projects: ListedProject[]
  search: Search
  onOpenSourceDocument: (projectContextId: string, sourceDocumentId: string, name: string) => void
  scrollToTop: () => void
}) {
  const [page, setPage] = useState(0)
  const [attempt, retry] = useState(0)
  const [response, setResponse] = useState<{
    page: number
    attempt: number
    result: Awaited<ReturnType<typeof searchSourceDocuments>> | null
  }>()
  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const result = await search(needle, page, controller.signal)
        if (!controller.signal.aborted) setResponse({ page, attempt, result })
      } catch {
        if (!controller.signal.aborted) setResponse({ page, attempt, result: null })
      }
    }, 200)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [needle, page, attempt, projects, search])
  const result = response?.page === page && response.attempt === attempt
    ? response.result : undefined
  const total = result?.total ?? 0
  const goTo = (next: number) => {
    setPage(next)
    scrollToTop()
  }
  return (
    <section aria-label="Source Document search results">
      <p role="status" className="border-b border-line pb-2 text-[11px] text-ink-faint">
        {result === undefined ? 'Searching…' : result === null ? (
          <>Could not search Source Documents. <Button variant="secondary" size="sm" onClick={() => retry(attempt + 1)}>Try again</Button></>
        ) : `${total} ${total === 1 ? 'Source Document' : 'Source Documents'}`}
      </p>
      <ul className="divide-y divide-line">
        {result?.documents.map((document) => (
          <li key={document.sourceDocumentId}>
            <button
              type="button"
              className="-mx-2 flex w-[calc(100%+1rem)] cursor-pointer flex-col gap-1 rounded-xs px-2 py-3 text-left outline-none hover:bg-line/20 focus-visible:bg-line/20"
              onClick={() =>
                onOpenSourceDocument(document.projectContextId, document.sourceDocumentId, document.name)
              }
            >
              <span className="text-secondary font-semibold text-ink [overflow-wrap:anywhere]">
                {document.name}
              </span>
              <span className="text-[11px] text-ink-faint [overflow-wrap:anywhere]">{document.projectName}</span>
            </button>
          </li>
        ))}
      </ul>
      <Pages page={page} total={total} onPage={goTo} />
    </section>
  )
}

export type StudioHomeProps = {
  onNavigate: (route: NavigableRoute) => void
  onOpenSourceDocument: (projectContextId: string, sourceDocumentId: string, name: string) => void
}

/**
 * The landing page for an unrouted Studio: every Project Context as a card on
 * the paper canvas, or the first-run walkthrough when none exist yet. Opening
 * one routes to its Sources tab, the same route the rail uses.
 */
export function StudioHomeView({ list: directory, search, onNavigate, onOpenSourceDocument }: StudioHomeProps & {
  list: ProjectList
  search: Search
}) {
  const { projects, recentActivity = [], listState, retryList, createProject, pinned, togglePin } = directory
  const [creating, setCreating] = useState(false)
  const [query, setQuery] = useState('')
  const needle = query.trim()
  const searching = Boolean(needle)
  const [page, setPage] = useState(0)
  const viewport = useRef<HTMLDivElement>(null)
  const hasRunningBatch = projects.some((project) =>
    Boolean(
      project.summary.runningBatch?.estimatedCompletionAt &&
      project.summary.runningBatch.estimateBasis !== 'paused',
    ),
  )
  const now = useNow(hasRunningBatch, 15_000)
  const scrollToTop = () => viewport.current?.scrollTo({ top: 0 })
  const lastProjectPage = Math.max(0, Math.ceil(projects.length / PAGE_SIZE) - 1)
  const pageStart = Math.min(page, lastProjectPage) * PAGE_SIZE
  const open = (projectContextId: string) =>
    onNavigate({ kind: 'project', projectContextId, tab: 'sources' })
  // Toggling a pin moves its row, or takes it to another page, and a button that moves or unmounts loses focus:
  // give it back to that project's pin button, or to the one that took its place on this page.
  const list = useRef<HTMLUListElement>(null)
  const toggled = useRef<{ projectContextId: string; index: number } | null>(null)
  useEffect(() => {
    const target = toggled.current
    toggled.current = null
    if (!target || document.activeElement !== document.body) return
    const pins = [...(list.current?.querySelectorAll<HTMLElement>('[data-pin]') ?? [])]
    ;(pins.find((pin) => pin.dataset.pin === target.projectContextId) ?? pins[target.index])?.focus()
  })

  const createModal = creating && (
    <CreateProjectModal
      onSubmit={async (name) => {
        const result = await createProject(name)
        // Routing to the created Project Context opens its page; a new one
        // has no schemas and no Batch Extractions, so Sources is the only
        // thing to do with it.
        if (result.created) open(result.created.projectContextId)
        return result.failure ?? null
      }}
      onClose={() => setCreating(false)}
    />
  )

  if (listState.status === 'ready' && projects.length === 0)
    return (
      <>
        <FirstRun onCreate={() => setCreating(true)} />
        {createModal}
      </>
    )

  return (
    <div ref={viewport} className="scrollbar-subtle h-full overflow-y-auto p-4 pt-16 sm:p-12">
      <div className="@container mx-auto w-full max-w-[1120px]">
        <div className="mb-8 flex flex-wrap items-end justify-between gap-4 sm:mb-10">
          <div className="flex flex-col gap-2">
            <h1 className="text-[32px] leading-none font-semibold tracking-[-0.01em] text-ink">
              Projects
            </h1>
            {listState.status === 'ready' && (
              <p className="text-xs text-ink-faint">
                {projects.length} {projects.length === 1 ? 'project' : 'projects'}
              </p>
            )}
          </div>
          <Button variant="positive" size="md" onClick={() => setCreating(true)}>
            <PlusIcon />
            New Project
          </Button>
        </div>

        {listState.status === 'error' ? (
          <EmptyState
            className="max-w-sm bg-surface [overflow-wrap:anywhere]"
            title="Could not load your projects"
            description={listState.failure.message}
            tone="danger"
          >
            <Button variant="secondary" size="md" onClick={retryList}>
              Try again
            </Button>
          </EmptyState>
        ) : projects.length === 0 ? (
          <div aria-busy="true">
            <p className="sr-only">Loading projects…</p>
            {/* Ghost rows on the real track, so loaded rows land without a jump. */}
            <ul aria-hidden="true" className="divide-y divide-line border-t border-line">
              {[0, 1, 2].map((slot) => (
                <li
                  key={slot}
                  className={`grid items-center gap-6 py-4 pr-8 motion-safe:animate-pulse ${projectColumns}`}
                >
                  <span className="flex items-center gap-3.5">
                    <span className="size-9 shrink-0 rounded-card bg-surface-muted" />
                    <span className="h-3 w-2/5 rounded-xs bg-surface-muted" />
                  </span>
                  <span className="hidden h-0.5 bg-surface-muted @2xl:block" />
                  <span className="hidden h-3 rounded-xs bg-surface-muted @2xl:block" />
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="flex items-start gap-16">
            <div className="min-w-0 flex-1">
              <div className="relative mb-6">
                <svg
                  aria-hidden="true"
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint"
                  width="14"
                  height="14"
                  viewBox="0 0 20 20"
                  fill="none"
                >
                  <circle cx="8.5" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.5" />
                  <path d="m13 13 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
                <input
                  className="h-9 w-full rounded-md border border-line bg-surface pl-9 pr-3 text-xs text-ink outline-none placeholder:text-ink-faint focus-visible:border-accent"
                  type="search"
                  aria-label="Search Source Documents in all projects"
                  placeholder="Search Source Documents in all projects"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value)
                    setPage(0)
                  }}
                />
              </div>
              {searching ? (
                <DocumentResults key={needle} search={search} needle={needle} projects={projects} onOpenSourceDocument={onOpenSourceDocument} scrollToTop={scrollToTop} />
              ) : (
              <>
              <div
                aria-hidden="true"
                className={`grid items-center gap-6 border-b border-line pb-2 pr-8 ${projectColumns}`}
              >
                <Overline>Project</Overline>
                <Overline className="hidden @2xl:block">Progress</Overline>
                {projects.some(project => project.summary.lastActivityAt) && (
                  <Overline className="hidden @2xl:block">Updated</Overline>
                )}
              </div>
              <ul ref={list} className="divide-y divide-line">
                {projects.slice(pageStart, pageStart + PAGE_SIZE).map((project, index) => (
                  <li key={project.projectContextId} className="group/row relative">
                    {/* `-mx-2 px-2` keeps the hover fill wider than the row while
                        the row itself stays flush with its column headings. */}
                    <button
                      type="button"
                      aria-labelledby={`project-${project.projectContextId}-name`}
                      aria-describedby={`project-${project.projectContextId}-count`}
                      className={`-mx-2 grid w-[calc(100%+1rem)] cursor-pointer items-center gap-3 rounded-xs py-4 pl-2 pr-10 text-left outline-none hover:bg-line/20 @2xl:gap-6 ${projectColumns}`}
                      onClick={() => open(project.projectContextId)}
                    >
                      <span className="flex min-w-0 items-center gap-3.5">
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-card bg-accent-soft text-accent">
                          <FolderIcon />
                        </span>
                        <span className="min-w-0">
                          <h2
                            id={`project-${project.projectContextId}-name`}
                            className="text-secondary font-semibold text-ink [overflow-wrap:anywhere]"
                          >
                            {project.name}
                          </h2>
                          <span
                            id={`project-${project.projectContextId}-count`}
                            className="mt-1 block text-[11px] text-ink-faint [overflow-wrap:anywhere]"
                          >
                            {metaLine(project)}
                          </span>
                        </span>
                      </span>
                      <PhaseProgress
                        className="w-full"
                        phase={project.summary.phase}
                        tone={summaryTone(project.summary)}
                        running={project.summary.runningBatch ?? undefined}
                        runningEta={(() => {
                          const remaining = runningBatchRemainingMs(project.summary.runningBatch, now)
                          return remaining !== null && remaining > 0
                            ? `${formatWait(remaining)} left`
                            : undefined
                        })()}
                      />
                      {project.summary.lastActivityAt && (
                        <span className="hidden text-[11px] text-ink-faint @2xl:block">
                          <time dateTime={project.summary.lastActivityAt}>
                            {activityDay(project.summary.lastActivityAt)}
                          </time>
                        </span>
                      )}
                    </button>
                    {/* A sibling, not inside the row (a button cannot hold another); the row's right padding keeps it clear. */}
                    <button
                      type="button"
                      className={`absolute right-0 top-4 flex size-7 cursor-pointer items-center justify-center rounded-sm outline-none transition-colors hover:bg-surface-muted hover:text-ink focus-visible:bg-surface-muted @2xl:top-1/2 @2xl:-translate-y-1/2 ${
                        pinned.has(project.projectContextId)
                          ? 'text-ink-muted'
                          : 'text-ink-faint [@media(hover:hover)]:opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100'
                      }`}
                      aria-label={`Pin ${project.name}`}
                      aria-pressed={pinned.has(project.projectContextId)}
                      title={pinned.has(project.projectContextId) ? 'Unpin project' : 'Pin project'}
                      data-pin={project.projectContextId}
                      onClick={(event) => {
                        // Only from the keyboard (a click with no pointer detail): after a pointer, focusing the moved row would scroll to it.
                        if (event.detail === 0) toggled.current = { projectContextId: project.projectContextId, index }
                        togglePin(project.projectContextId)
                      }}
                    >
                      <PinGlyph filled={pinned.has(project.projectContextId)} />
                    </button>
                  </li>
                ))}
              </ul>
              <Pages page={page} total={projects.length} onPage={(next) => { setPage(next); scrollToTop() }} />
              </>
              )}
            </div>
            {/* No panel chrome and nothing at all when there is no activity. */}
            {recentActivity.length > 0 && (
              <aside
                aria-label="Recent activity"
                className="hidden w-[280px] shrink-0 flex-col gap-6 border-l border-line pl-8 @5xl:flex"
              >
                <Overline>Recent activity</Overline>
                <ul className="flex flex-col gap-5">
                  {recentActivity.map((event, index) => (
                    <li
                      key={`${event.kind}-${event.projectContextId}-${event.occurredAt}-${index}`}
                    >
                      <button
                        type="button"
                        className="group flex w-full cursor-pointer items-start gap-3 rounded-xs text-left outline-none"
                        onClick={() => open(event.projectContextId)}
                      >
                        <span
                          aria-hidden="true"
                          className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-accent-soft"
                        >
                          <span className="size-1.5 rounded-full bg-accent" />
                        </span>
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <span className="text-secondary text-ink">
                            {eventLabels[event.kind]}
                          </span>
                          <span className="text-compact leading-relaxed text-ink-faint [overflow-wrap:anywhere]">
                            <span className="group-hover:underline">
                              {event.projectContextName}
                            </span>
                            {' · '}
                            <time dateTime={event.occurredAt}>
                              {activityDay(event.occurredAt)}
                            </time>
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </aside>
            )}
          </div>
        )}

        {createModal}
      </div>
    </div>
  )
}
