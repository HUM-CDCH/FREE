import ActionsMenu from './ActionsMenu'
import type { DocumentTab } from './useOpenDocumentTabs'
import type { ReactNode } from 'react'

export type DocumentTabBarProps = {
  /** Null until the project's name is known: the chip waits for it. */
  projectName: string | null
  tabs: DocumentTab[]
  activeSourceDocumentId: string | null
  onActivate: (sourceDocumentId: string) => void
  onClose: (sourceDocumentId: string) => void
  onNavigateProject: () => void
  /** Present only when this document was opened from a Batch Extraction's
   *  review grid — offers a direct way back to it. */
  onBackToBatch?: () => void
  /** Present only when this document was opened from a Batch Extraction
   *  (a pilot round or any other batch) — review progress across that
   *  batch's members, plus a way to jump straight to the next unreviewed
   *  one without going back through the grid or member list. */
  /** DocumentWorkspace (App.tsx) portals its indexing and template-save status
      into this node, so they share the tab-strip row instead of costing a
      second one. */
  slotRef: (element: HTMLDivElement | null) => void
  /** The active tab's review ring slot, portalled into by DocumentWorkspace. */
  ringSlotRef?: (element: HTMLSpanElement | null) => void
  navigationToggle?: ReactNode
}

/** The open project as a chip before the tabs: the name opens the project's Sources tab; the caret offers "Back to
 *  review grid" when the document came from one, and is a plain mark otherwise. */
function ProjectChip({ name, onNavigateProject, onBackToBatch }: {
  name: string
  onNavigateProject: () => void
  onBackToBatch?: () => void
}) {
  return (
    <div className="flex shrink-0 items-center self-center">
      <button
        type="button"
        className="max-w-40 cursor-pointer truncate rounded-control px-1 py-1 text-base font-bold text-accent outline-none hover:underline"
        aria-label={`Open project ${name}`}
        onClick={onNavigateProject}
      >
        <span className="min-w-0 truncate" title={name}>{name}</span>
      </button>
      {onBackToBatch && (
        <ActionsMenu
          label="Project actions"
          align="left"
          trigger={<span aria-hidden="true">▾</span>}
          triggerClassName="rounded-l-none border-l-0"
          items={[{ id: 'batch', label: 'Back to Batch Extraction', onSelect: onBackToBatch }]}
        />
      )}
      <span aria-hidden="true" className="ml-2 text-line-strong">/</span>
    </div>
  )
}

/**
 * VS Code-style tab strip for Source Documents open within a Project
 * Context, in one row: the project chip, the tabs, then the workspace's slot.
 */
function DocumentTabBar({
  projectName,
  tabs,
  activeSourceDocumentId,
  onActivate,
  onClose,
  onNavigateProject,
  onBackToBatch,
  slotRef,
  ringSlotRef,
  navigationToggle,
}: DocumentTabBarProps) {
  return (
    <div className="flex min-h-[52px] shrink-0 items-center gap-2 bg-surface px-2 sm:px-6">
      {navigationToggle}
      {projectName !== null && (
        <ProjectChip name={projectName} onNavigateProject={onNavigateProject} onBackToBatch={onBackToBatch} />
      )}
      <div
        role="tablist"
        aria-label="Open Source Documents"
        className="scrollbar-subtle flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
      {tabs.map((tab) => {
        const active = tab.sourceDocumentId === activeSourceDocumentId
        return (
          <div
            key={tab.sourceDocumentId}
            role="tab"
            aria-selected={active}
            tabIndex={0}
            className={`group flex min-w-0 max-w-full shrink-0 cursor-pointer items-center gap-1.5 relative rounded-control px-1.5 py-2 outline-none transition-colors ${
              active
                ? 'text-ink after:absolute after:inset-x-1.5 after:bottom-0 after:h-px after:bg-accent/60'
                : 'text-ink-muted hover:bg-canvas/60 hover:text-ink'
            }`}
            onClick={() => onActivate(tab.sourceDocumentId)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onActivate(tab.sourceDocumentId)
              }
            }}
          >
            <span
              className={`min-w-0 flex-1 truncate text-base font-medium ${
                active ? 'font-semibold text-ink' : ''
              }`}
              title={tab.name}
            >
              {tab.name}
            </span>
            {/* The ring draws first (order-first); its spoken progress follows the name. */}
            {active && <span ref={ringSlotRef} className="contents" />}
            <button
              type="button"
              aria-label={`Close ${tab.name}`}
              className="shrink-0 rounded-sm text-ink-faint opacity-0 outline-none transition-opacity hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
              onClick={(event) => {
                event.stopPropagation()
                onClose(tab.sourceDocumentId)
              }}
            >
              ✕
            </button>
          </div>
        )
      })}
      </div>
      <div
        ref={slotRef}
        className="scrollbar-subtle flex max-w-[40%] shrink-0 empty:hidden items-center gap-3 self-center overflow-x-auto px-1 py-1"
      />
    </div>
  )
}

export default DocumentTabBar
