import { Fragment, useEffect, useRef, useState } from 'react'
import { ReprocessSourceModal } from './ReprocessSourceModal'
import GearIcon from '../GearIcon'
import { DisclosureGlyph, DocumentGlyph, PinGlyph } from '../ui/icons'
import PlusIcon from '../PlusIcon'
import PanelToggleIcon from '../PanelToggleIcon'
import type { NavigableRoute } from '../projectNavigation'
import { SessionControls } from '../auth/AuthForms.tsx'
import { DeleteDialog, Overline } from '../ui'
import { CreateProjectModal } from './CreateProjectModal'
import { pendingSources, useProjectContexts } from './useProjectContexts'
import { sourceName } from '../sourceIngestionMachine'

/**
 * Names wrap in this rail rather than truncate, but the line-breaking algorithm
 * offers no break after `_`, so a name like `Millbrook_Survey_0042.pdf` is one
 * unbreakable word that `break-words` then splits mid-token. `<wbr>` marks the
 * separators as break opportunities; it renders nothing and contributes nothing
 * to text content, so the name a test or a screen reader reads is unchanged.
 */
function WrappedName({ name }: { name: string }) {
  // Not `.`: breaking there strands the extension on a line of its own.
  const segments = name.split(/(?<=[_\-/])/)
  return segments.map((segment, index) => (
    <Fragment key={index}>
      {segment}
      {index < segments.length - 1 && <wbr />}
    </Fragment>
  ))
}

function TrashIcon() {
  return (
    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 20 20" fill="none">
      <path
        d="M3.5 5.5h13M8 2.5h4l1 3H7l1-3ZM5.5 5.5l.75 11h7.5l.75-11M8.25 8.5v5M11.75 8.5v5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export type ProjectContextRailProps = {
  open: boolean
  /** What the rail highlights; the shell computes it from route and overrides. */
  selection: NavigableRoute | null
  /** The routed Project Context; it stays expanded and loses its route on delete. */
  routedProjectContextId: string | null
  onToggle: () => void
  onNavigate: (route: NavigableRoute) => void
  /** Clicking a Source Document row opens it as a tab. */
  onOpenSourceDocument: (
    projectContextId: string,
    sourceDocumentId: string,
    name: string,
  ) => void
  onConfigure: (opener: HTMLButtonElement) => void
}

const guide = 'border-l border-line pl-3'

function AddSourceDocumentsControl({
  projectContextId,
  projectName,
  addSources,
}: {
  projectContextId: string
  projectName: string
  addSources: (sources: readonly { projectContextId: string; file: File }[]) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <>
      {/* A separate trigger, not a label: the OS file picker focuses and
          blurs the input on its own schedule, which flashes any style tied
          to the input's own focus. The button's focus never moves. */}
      <button
        className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left hover:bg-white/10 focus-visible:bg-white/10 focus-visible:outline-none"
        type="button"
        aria-label={`Add Source Documents to ${projectName}`}
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open')
          inputRef.current?.click()
        }}
      >
        <PlusIcon />
        Add Source Documents
      </button>
      <input
        ref={inputRef}
        className="sr-only"
        type="file"
        tabIndex={-1}
        accept=".pdf,application/pdf"
        multiple
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          if (files.length)
            addSources(files.map((file) => ({ projectContextId, file })))
        }}
      />
    </>
  )
}

/**
 * Renaming still lives only on the Project Context page. The row's name and
 * chevron both only expand or collapse its Source Documents; opening the
 * Project Context page, adding a Source Document to it, and deleting it are
 * actions in the row's own menu.
 */
export function ProjectContextRail({
  open,
  selection,
  routedProjectContextId,
  onToggle,
  onNavigate,
  onOpenSourceDocument,
  onConfigure,
}: ProjectContextRailProps) {
  const {
    projects,
    listState,
    branches,
    loadBranch,
    retryList,
    createProject,
    addSources,
    ingestingSources,
    ingestions,
    deleteProject,
    deleteSourceDocument,
    pinned,
    togglePin,
  } = useProjectContexts()
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [collapsedRouted, setCollapsedRouted] = useState<ReadonlySet<string>>(
    new Set(),
  )
  const [creating, setCreating] = useState(false)
  const restoreCreateFocus = useRef(false)
  const createTrigger = useRef<HTMLButtonElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  // Right-click on a Source Document row opens this instead of a visible
  // "•••" button — deleting stays a deliberate, out-of-the-way action here,
  // unlike the Project Context page's own always-visible menu.
  const [sourceContextMenu, setSourceContextMenu] = useState<{
    projectContextId: string
    sourceDocumentId: string
    name: string
    x: number
    y: number
  } | null>(null)
  const [reprocessingSource, setReprocessingSource] = useState<{
    projectContextId: string
    sourceDocumentId: string
    name: string
  } | null>(null)
  const [deletingSource, setDeletingSource] = useState<{
    projectContextId: string
    sourceDocumentId: string
    name: string
  } | null>(null)
  const [deletingProject, setDeletingProject] = useState<{
    projectContextId: string
    name: string
  } | null>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const deleteSourceReturnFocus = useRef<HTMLButtonElement>(null)

  // Only one menu stays open at a time — row menus and the footer's account
  // popup alike; a pointerdown outside every open <details> closes it,
  // matching the Project Context page's source menus.
  useEffect(() => {
    const closeOtherMenus = (event: PointerEvent) => {
      const openMenus = railRef.current?.querySelectorAll('details[open]')
      openMenus?.forEach((details) => {
        if (!details.contains(event.target as Node)) {
          details.removeAttribute('open')
        }
      })
    }
    document.addEventListener('pointerdown', closeOtherMenus)
    return () => document.removeEventListener('pointerdown', closeOtherMenus)
  }, [])

  // The right-click context menu closes the same way: any outside pointerdown
  // or an Escape key dismisses it. A pointerdown inside it (e.g. on "Delete")
  // is left alone so that click still lands before the menu unmounts.
  useEffect(() => {
    if (!sourceContextMenu) return
    const closeMenu = (event: PointerEvent) => {
      if (!contextMenuRef.current?.contains(event.target as Node))
        setSourceContextMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSourceContextMenu(null)
    }
    document.addEventListener('pointerdown', closeMenu)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', closeMenu)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [sourceContextMenu])

  const activeProjectContextId =
    selection?.kind === 'project' || selection?.kind === 'document'
      ? selection.projectContextId
      : null
  const activeSourceDocumentId =
    selection?.kind === 'document' ? selection.sourceDocumentId : null
  const visibleExpanded =
    routedProjectContextId && !collapsedRouted.has(routedProjectContextId)
      ? new Set(expanded).add(routedProjectContextId)
      : expanded

  const toggle = (projectContextId: string) => {
    const isExpanded = visibleExpanded.has(projectContextId)
    setExpanded((current) => {
      const next = new Set(current)
      if (isExpanded) next.delete(projectContextId)
      else next.add(projectContextId)
      return next
    })
    setCollapsedRouted((current) => {
      const next = new Set(current)
      if (isExpanded && projectContextId === routedProjectContextId)
        next.add(projectContextId)
      else next.delete(projectContextId)
      return next
    })
    if (!isExpanded) loadBranch(projectContextId)
  }

  // Navigating to a Project Context expands it for good, so its Source
  // Documents stay listed once the route moves on to another one.
  const navigate = (projectContextId: string) => {
    setExpanded((current) => new Set(current).add(projectContextId))
    setCollapsedRouted((current) => {
      if (!current.has(projectContextId)) return current
      const next = new Set(current)
      next.delete(projectContextId)
      return next
    })
    onNavigate({ kind: 'project', projectContextId, tab: 'sources' })
  }

  if (!open)
    return (
      <div className="flex h-full flex-col items-center py-3">
        <button
          data-rail-toggle
          className="cursor-pointer text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
          type="button"
          aria-label="Expand projects"
          title="Expand projects"
          onClick={onToggle}
        >
          <PanelToggleIcon side="left" />
        </button>
      </div>
    )

  return (
    <div className="flex h-full min-h-0 flex-col" ref={railRef}>
      {/* The collapse toggle sits on the logo row above this rail. */}
      <header className="flex shrink-0 items-center justify-between pb-5 pt-4 pl-6 pr-3">
        <Overline as="h2">Projects</Overline>
        <button
          ref={createTrigger}
          className="inline-flex cursor-pointer items-center gap-2 rounded-control bg-green px-3 py-1.5 text-secondary font-semibold text-white shadow-control hover:brightness-110"
          type="button"
          aria-label="Create project"
          title="Create project"
          onClick={() => setCreating(true)}
        >
          <PlusIcon /> New
        </button>
      </header>

      <nav
        className="scrollbar-subtle min-h-0 flex-1 overflow-y-auto px-3 pb-3"
        aria-label="Projects"
      >
        {listState.status === 'loading' && (
          <p className="py-6 pr-2 text-xs text-ink-muted" aria-live="polite">
            Loading projects…
          </p>
        )}
        {listState.status === 'error' && (
          <p className="py-6 pr-2 text-xs leading-relaxed text-danger [overflow-wrap:anywhere]">
            {listState.failure.message}{' '}
            <button
              className="font-semibold underline"
              type="button"
              onClick={retryList}
            >
              Retry
            </button>
          </p>
        )}
        {listState.status === 'ready' && projects.length === 0 && (
          <p className="py-6 pr-2 text-xs leading-relaxed text-ink-muted">
            No projects yet.
          </p>
        )}
        <ul className="flex flex-col">
          {projects.map((project) => {
            const projectContextId = project.projectContextId
            const isExpanded = visibleExpanded.has(projectContextId)
            const active = projectContextId === activeProjectContextId
            const branch = branches[projectContextId]
            // One list: an upload's row never disappears before parsing ends.
            const { queued, listed } = pendingSources(
              { ingestingSources, ingestions },
              projectContextId,
            )
            const pending = [
              ...queued.map((source) => ({
                key: source.itemId,
                name: sourceName(source),
                status:
                  source.status === 'failed' || source.status === 'parsing'
                    ? source.status
                    : 'queued',
              })),
              ...listed.map((row) => ({
                key: row.workflowId,
                name: row.name,
                status: row.status,
              })),
            ]
            return (
              <li key={projectContextId} className="py-0.5">
                {/* The chevron and the name are one control: either discloses
                    Source Documents. Opening the Project Context page and
                    adding to it live in the row's own menu. */}
                <div className="group/row flex items-center gap-0.5">
                  <button
                    data-project-row
                    className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-control py-1.5 pl-2.5 pr-1 text-left outline-none transition-colors hover:bg-accent-ghost focus-visible:bg-accent-ghost ${
                      active ? 'text-accent' : 'text-ink-faint hover:text-ink'
                    }`}
                    type="button"
                    aria-expanded={isExpanded}
                    aria-current={active ? 'page' : undefined}
                    aria-label={`${
                      isExpanded ? 'Collapse' : 'Expand'
                    } Source Documents in ${project.name}`}
                    aria-description={pinned.has(projectContextId) ? 'Pinned project' : undefined}
                    onClick={() => toggle(projectContextId)}
                  >
                    <DisclosureGlyph open={isExpanded} />
                    <span
                      className={`min-w-0 flex-1 break-words text-[13.5px] font-semibold ${
                        active ? 'text-accent' : 'text-ink'
                      }`}
                    >
                      <WrappedName name={project.name} />
                    </span>
                    {pinned.has(projectContextId) && (
                      <PinGlyph filled className="text-ink-faint" />
                    )}
                  </button>
                  <details className="relative shrink-0">
                    <summary
                      className="flex size-6 cursor-pointer list-none [@media(hover:hover)]:opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 in-open:opacity-100 items-center justify-center rounded-sm text-ink-faint outline-none transition-colors hover:bg-surface-muted hover:text-ink [&::-webkit-details-marker]:hidden"
                      role="button"
                      aria-label={`Actions for ${project.name}`}
                    >
                      <span aria-hidden="true">•••</span>
                    </summary>
                    <div className="absolute right-0 top-7 z-10 w-52 rounded-2xl bg-ink p-1.5 text-xs text-white shadow-md">
                      <button
                        className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left hover:bg-white/10 focus-visible:bg-white/10 focus-visible:outline-none"
                        type="button"
                        onClick={(event) => {
                          event.currentTarget
                            .closest('details')
                            ?.removeAttribute('open')
                          // Reopening the routed Project Context page would
                          // push a duplicate history entry.
                          if (
                            selection?.kind === 'project' &&
                            selection.projectContextId === projectContextId
                          )
                            return
                          navigate(projectContextId)
                        }}
                      >
                        Open project
                      </button>
                      <button
                        className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left hover:bg-white/10 focus-visible:bg-white/10 focus-visible:outline-none"
                        type="button"
                        onClick={(event) => {
                          const menu = event.currentTarget.closest('details')
                          menu?.removeAttribute('open')
                          menu?.querySelector('summary')?.focus()
                          togglePin(projectContextId)
                        }}
                      >
                        <PinGlyph filled={pinned.has(projectContextId)} />
                        {pinned.has(projectContextId) ? 'Unpin project' : 'Pin project'}
                      </button>
                      <AddSourceDocumentsControl
                        projectContextId={projectContextId}
                        projectName={project.name}
                        addSources={addSources}
                      />
                      <button
                        className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-danger hover:bg-white/10 focus-visible:bg-white/10 focus-visible:outline-none"
                        type="button"
                        onClick={(event) => {
                          event.currentTarget
                            .closest('details')
                            ?.removeAttribute('open')
                          setDeletingProject({ projectContextId, name: project.name })
                        }}
                      >
                        <TrashIcon />
                        Delete project
                      </button>
                    </div>
                  </details>
                </div>

                {isExpanded && (
                  <div className="ml-6">
                    {/* In-flight first: an added Source Document is visible
                        here, grayed out, before its parsing finishes. */}
                    {pending.map((row) => (
                      <div
                        className={`flex items-center border-l pl-3 ${
                          row.status === 'failed'
                            ? 'border-danger/40'
                            : 'border-line'
                        }`}
                        key={row.key}
                      >
                        <span
                          className={`min-w-0 flex-1 break-words py-1.5 pr-1 text-xs font-medium leading-snug ${
                            row.status === 'failed'
                              ? 'text-danger'
                              : 'text-ink-faint'
                          }`}
                          aria-label={`${row.name} (${
                            row.status === 'failed'
                              ? 'failed to parse'
                              : row.status
                          })`}
                        >
                          <WrappedName name={row.name} />
                        </span>
                      </div>
                    ))}
                    {branch?.status === 'loading' && (
                      <p className={`py-1 text-[11px] text-ink-muted ${guide}`}>
                        Loading…
                      </p>
                    )}
                    {branch?.status === 'error' && (
                      <p
                        className={`py-1 pr-1 text-[11px] leading-snug text-danger ${guide}`}
                      >
                        Could not read Source Documents.{' '}
                        <button
                          className="font-semibold underline"
                          type="button"
                          onClick={() => loadBranch(projectContextId, true)}
                        >
                          Retry
                        </button>
                      </p>
                    )}
                    {branch?.status === 'ready' &&
                      branch.detail.sourceDocuments.length === 0 &&
                      pending.length === 0 && (
                        <p
                          className={`py-1 pr-1 text-[11px] leading-snug text-ink-muted ${guide}`}
                        >
                          Empty project.
                        </p>
                      )}
                    {branch?.status === 'ready' &&
                      branch.detail.sourceDocuments.map((document) => {
                        const documentActive =
                          document.sourceDocumentId === activeSourceDocumentId
                        return (
                          <div
                            className={`flex items-center rounded-control px-2 ${
                              documentActive ? 'bg-accent-soft text-accent' : 'text-ink-muted hover:bg-surface-muted'
                            }`}
                            key={document.sourceDocumentId}
                          >
                            <button
                              className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 break-words rounded-control py-1.5 pr-1 text-left text-secondary leading-snug outline-none transition-colors ${
                                documentActive
                                  ? 'font-bold text-accent'
                                  : 'font-medium text-ink-muted hover:text-ink'
                              }`}
                              type="button"
                              aria-label={document.name}
                              aria-current={documentActive ? 'page' : undefined}
                              onClick={() =>
                                onOpenSourceDocument(
                                  projectContextId,
                                  document.sourceDocumentId,
                                  document.name,
                                )
                              }
                              onContextMenu={(event) => {
                                event.preventDefault()
                                deleteSourceReturnFocus.current =
                                  event.currentTarget
                                setSourceContextMenu({
                                  projectContextId,
                                  sourceDocumentId: document.sourceDocumentId,
                                  name: document.name,
                                  x: event.clientX,
                                  y: event.clientY,
                                })
                              }}
                            >
                              <DocumentGlyph /><span className="min-w-0"><WrappedName name={document.name} /></span>
                            </button>
                          </div>
                        )
                      })}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </nav>

      <footer className="mx-4 shrink-0 border-t border-line py-4">
        <div className="flex items-center">
          <SessionControls />
          <button
            className="rounded p-1 text-ink-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
            type="button"
            aria-label="Configure models"
            title="Configure models"
            onClick={(event) => onConfigure(event.currentTarget)}
          >
            <GearIcon />
          </button>
        </div>
      </footer>

      {sourceContextMenu && (
        <div
          ref={contextMenuRef}
          className="fixed z-30 w-40 rounded-2xl border border-line bg-surface p-1.5 text-xs shadow-lg"
          style={{ left: sourceContextMenu.x, top: sourceContextMenu.y }}
        >
          <button
            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-danger hover:bg-danger-soft focus-visible:bg-danger-soft focus-visible:outline-none"
            type="button"
            onClick={() => {
              setDeletingSource({
                projectContextId: sourceContextMenu.projectContextId,
                sourceDocumentId: sourceContextMenu.sourceDocumentId,
                name: sourceContextMenu.name,
              })
              setSourceContextMenu(null)
            }}
          >
            <TrashIcon />
            Delete
          </button>
        <button
            type="button"
            role="menuitem"
            className="block w-full rounded px-3 py-2 text-left text-xs hover:bg-canvas"
            onClick={() => {
              setReprocessingSource({
                projectContextId: sourceContextMenu.projectContextId,
                sourceDocumentId: sourceContextMenu.sourceDocumentId,
                name: sourceContextMenu.name,
              })
              setSourceContextMenu(null)
            }}
          >
            Reprocess
          </button>
        </div>
      )}

      {reprocessingSource && (
        <ReprocessSourceModal
          source={reprocessingSource}
          onClose={() => setReprocessingSource(null)}
          onQueued={() =>
            onNavigate({
              kind: 'project',
              projectContextId: reprocessingSource.projectContextId,
              tab: 'sources',
            })
          }
        />
      )}

      {deletingSource && (
        <DeleteDialog
          title="Delete Source Document"
          description={
            <span className="[overflow-wrap:anywhere]">
              Deleting “{deletingSource.name}” permanently removes its
              annotations and extractions. This cannot be undone.
            </span>
          }
          onConfirm={() =>
            deleteSourceDocument(
              deletingSource.projectContextId,
              deletingSource.sourceDocumentId,
            )
          }
          onCancel={() => setDeletingSource(null)}
          returnFocusRef={deleteSourceReturnFocus}
        />
      )}

      {deletingProject && (
        <DeleteDialog
          title="Delete project"
          description={
            <span className="[overflow-wrap:anywhere]">
              Deleting “{deletingProject.name}” permanently removes its Source
              Documents, Annotations, Extraction Template, Extractions, and
              Review Decisions. This cannot be undone.
            </span>
          }
          onConfirm={async () => {
            const rejected = await deleteProject(
              deletingProject.projectContextId,
            )
            // The routed Project Context page can't survive its own removal.
            if (!rejected && activeProjectContextId === deletingProject.projectContextId)
              onNavigate({ kind: 'root' })
            return rejected
          }}
          onCancel={() => setDeletingProject(null)}
        />
      )}

      {creating && (
        <CreateProjectModal
          onSubmit={async (name) => {
            const result = await createProject(name)
            if (result.created) {
              restoreCreateFocus.current = true
              // Routing to the created Project Context opens its page and
              // reads its (empty) branch.
              onNavigate({
                kind: 'project',
                projectContextId: result.created.projectContextId,
                // A new Project Context has no schemas and no Batch
                // Extractions; Sources holds the only thing to do with it.
                tab: 'sources',
              })
            }
            return result.failure ?? null
          }}
          onClose={() => {
            setCreating(false)
            if (restoreCreateFocus.current) {
              restoreCreateFocus.current = false
              createTrigger.current?.focus()
            }
          }}
        />
      )}
    </div>
  )
}
