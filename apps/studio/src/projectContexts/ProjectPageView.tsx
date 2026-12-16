import { useId, useRef, useState, type ReactNode, type Ref } from 'react'
import { projectContextNameSchema } from '../../shared/projectNames'
import type { ProjectResource } from '../projectNavigation'
import { DeleteDialog } from '../ui'
import { PencilIcon, TrashIcon } from './projectIcons'

/**
 * The inline rename form. It keeps the typed name and shows a retryable
 * failure in place; only an acknowledged write closes it.
 */
function RenameForm({
  initialName,
  onSubmit,
  onCancel,
}: {
  initialName: string
  onSubmit: (name: string) => Promise<{ message: string } | null>
  onCancel: () => void
}) {
  const [name, setName] = useState(initialName)
  const [failure, setFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // The shared contract decides, so the field never narrows it: a name that
  // trims down to the limit stays submittable however it was typed.
  const named = projectContextNameSchema.safeParse(name)

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={async (event) => {
        event.preventDefault()
        if (!named.success) return
        setSaving(true)
        setFailure(null)
        const rejected = await onSubmit(named.data)
        // A success unmounts this form; a failure keeps the typed name.
        if (rejected) {
          setSaving(false)
          setFailure(rejected.message)
        }
      }}
    >
      <input
        autoFocus
        className="h-7 min-w-0 max-w-md flex-1 border-b border-line-strong bg-transparent px-0 py-0 text-lg font-bold leading-7 text-ink outline-none focus-visible:border-accent disabled:opacity-60"
        aria-label="Project name"
        value={name}
        disabled={saving}
        aria-invalid={!named.success}
        aria-describedby={failure ? 'rename-project-context-error' : undefined}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !saving) onCancel()
        }}
      />
      {failure && (
        <p
          id="rename-project-context-error"
          className="basis-full text-[11px] leading-snug text-danger [overflow-wrap:anywhere]"
          role="alert"
        >
          {failure}
        </p>
      )}
      <button
        className="rounded-md p-1.5 leading-none text-green outline-none transition-colors hover:bg-green-soft disabled:opacity-60"
        type="submit"
        aria-label="Rename"
        title="Rename"
        disabled={saving || !named.success}
      >
        <span aria-hidden="true">✓</span>
      </button>
      <button
        className="rounded-md p-1.5 leading-none text-ink-muted outline-none transition-colors hover:bg-line/60 hover:text-ink disabled:opacity-60"
        type="button"
        aria-label="Cancel"
        title="Cancel"
        onClick={onCancel}
        disabled={saving}
      >
        <span aria-hidden="true">×</span>
      </button>
    </form>
  )
}

/** A part of the project's record that folds away until opened; its state is the route's, so links can open it. */
function ProjectSection({ title, description, open, onToggle, children, trigger }: {
  title: string
  description: string
  open: boolean
  onToggle: (open: boolean) => void
  children: ReactNode
  trigger?: Ref<HTMLButtonElement>
}) {
  const bodyId = useId(), descriptionId = useId()
  return (
    <section aria-label={title} className="mt-6 border-t border-line pt-3">
      <h2 className="m-0">
        <button ref={trigger} type="button" aria-expanded={open} aria-controls={bodyId} aria-describedby={descriptionId} onClick={() => onToggle(!open)}
          className="flex w-full min-w-0 cursor-pointer items-baseline gap-2 rounded-sm py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
          <span aria-hidden="true" className={`inline-block text-[10px] text-ink-muted transition-transform ${open ? 'rotate-90' : ''}`}>▶</span>
          <span className="shrink-0 text-xs font-bold text-ink">{title}</span>
        </button>
        <span id={descriptionId} className="ml-4.5 block truncate text-[11px] font-normal text-ink-faint" title={description}>{description}</span>
      </h2>
      {open && <div id={bodyId}>{children}</div>}
    </section>
  )
}

type ProjectTab = ProjectResource['tab']
type Write = Promise<{ message: string } | null>

export default function ProjectPageView({
  project, onRename, onDelete, onHome, tab, onTab, status, sources, templates, runs, runsTrigger,
  templateDescription = "Your templates, and new ones from a codebook or a spreadsheet",
  runsDescription = "Every trial round and Batch Extraction, their documents and spreadsheets",
  children,
}: {
  project?: { name: string }
  onRename: (name: string) => Write
  onDelete: () => Write
  onHome: () => void
  tab: ProjectTab
  onTab: (tab: ProjectTab) => void
  status: ReactNode
  sources: ReactNode
  templates: ReactNode
  runs: ReactNode
  runsTrigger?: Ref<HTMLButtonElement>
  templateDescription?: string
  runsDescription?: string
  children?: ReactNode
}) {
  const [renaming, setRenaming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const deleteTrigger = useRef<HTMLButtonElement>(null)
  const restoreRenameFocus = useRef(false)

  return (
    <div className="scrollbar-subtle flex h-full flex-col overflow-y-auto">
      <div
        className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-6 px-4 pt-6 sm:p-8 sm:pb-0"
      >
        <header>
          {renaming && project ? (
            <RenameForm
              initialName={project.name}
              onSubmit={async (name) => {
                const rejected = await onRename(name)
                if (!rejected) {
                  restoreRenameFocus.current = true
                  setRenaming(false)
                }
                return rejected
              }}
              onCancel={() => {
                restoreRenameFocus.current = true
                setRenaming(false)
              }}
            />
          ) : (
            <div className="flex items-center gap-2">
              <h1 className="min-w-0 text-lg font-bold text-ink [overflow-wrap:anywhere]">
                {project?.name ?? 'Project'}
              </h1>
              <button
                ref={(button) => {
                  if (button && restoreRenameFocus.current) {
                    restoreRenameFocus.current = false
                    button.focus()
                  }
                }}
                className="shrink-0 rounded-md p-1.5 text-ink-muted outline-none transition-colors hover:bg-surface-muted hover:text-ink disabled:opacity-60"
                type="button"
                aria-label="Rename"
                title="Rename"
                onClick={() => setRenaming(true)}
                disabled={!project}
              >
                <PencilIcon />
              </button>
              <span className="flex-1" />
              <button
                ref={deleteTrigger}
                className="shrink-0 rounded-md p-1.5 text-danger outline-none transition-colors hover:bg-danger/10 disabled:opacity-60"
                type="button"
                aria-label="Delete project"
                title="Delete project"
                onClick={() => setDeleting(true)}
                disabled={!project}
              >
                <TrashIcon />
              </button>
            </div>
          )}
        </header>
        {status}
      </div>

      <div
        className="mx-auto w-full max-w-3xl flex-1 px-4 pb-28 sm:p-8 sm:pb-28"
      >
        {sources}
        <ProjectSection
          title="Template"
          description={templateDescription}
          open={tab === 'schemas'}
          onToggle={(open) => onTab(open ? 'schemas' : 'sources')}
        >
          <div id="project-schemas-panel" className="py-4">
            {templates}
          </div>
        </ProjectSection>
        <ProjectSection
          title="Runs & exports"
          description={runsDescription}
          open={tab === 'extractions'}
          onToggle={(open) => onTab(open ? 'extractions' : 'sources')}
          trigger={runsTrigger}
        >
          {runs}
        </ProjectSection>
      </div>

      {deleting && project && (
        <DeleteDialog
          title="Delete project"
          description={
            <span className="[overflow-wrap:anywhere]">
              Deleting “{project.name}” permanently removes its Source
              Documents, Annotations, Extraction Template, Extractions, and Review
              Decisions. This cannot be undone.
            </span>
          }
          onConfirm={async () => {
            const rejected = await onDelete()
            // The page's own Project Context is gone; nothing here can survive
            // it, so focus moves to the always-mounted rail toggle instead of
            // dropping onto <body>.
            if (!rejected) {
              onHome()
              queueMicrotask(() =>
                document.querySelector<HTMLElement>('[data-rail-toggle]')?.focus(),
              )
            }
            return rejected
          }}
          onCancel={() => {
            setDeleting(false)
            deleteTrigger.current?.focus()
          }}
        />
      )}
      {children}
    </div>
  )
}
