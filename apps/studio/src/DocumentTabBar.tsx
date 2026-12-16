import ActionsMenu from './ActionsMenu'
import { XIcon } from './ui/icons'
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
  /** Present only when this document was opened from Batch Compare — offers a
   *  direct way back to that comparison. */
  onBackToBatchCompare?: () => void
  /** Present only when this document was opened from a Batch Extraction
   *  (a pilot round or any other batch) — review progress across that
   *  batch's members, plus a way to jump straight to the next unreviewed
   *  one without going back through the grid or member list. */
  /** DocumentWorkspace (App.tsx) portals its indexing and template-save status
      into this node, so they share the tab-strip row instead of costing a
      second one. */
  slotRef?: (element: HTMLDivElement | null) => void
  /** The active tab's review ring slot, portalled into by DocumentWorkspace. */
  ringSlotRef?: (element: HTMLSpanElement | null) => void
  navigationToggle?: ReactNode
}

/** The open project as a chip before the tabs: the name opens the project's Sources tab; the caret offers "Back to
 *  review grid" when the document came from one, and is a plain mark otherwise. */
function ProjectChip({ name, onNavigateProject, onBackToBatch, onBackToBatchCompare }: {
  name: string
  onNavigateProject: () => void
  onBackToBatch?: () => void
  onBackToBatchCompare?: () => void
}) {
  const menuItems = [
    ...(onBackToBatch ? [{ id: 'batch', label: 'Back to Batch Extraction', onSelect: onBackToBatch }] : []),
    ...(onBackToBatchCompare ? [{ id: 'batch-compare', label: 'Back to Batch Compare', onSelect: onBackToBatchCompare }] : []),
  ]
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
      {menuItems.length > 0 && (
        <ActionsMenu
          label="Project actions"
          align="left"
          trigger={<span aria-hidden="true">▾</span>}
          triggerClassName="rounded-l-none border-l-0"
          items={menuItems}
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
  onBackToBatchCompare,
  slotRef,
  ringSlotRef,
  navigationToggle,
}: DocumentTabBarProps) {
  return (
    <div className="flex min-h-[52px] shrink-0 items-center gap-2 border-b border-line/60 bg-surface px-2 sm:px-6">
      {navigationToggle}
      {projectName !== null && (
        <ProjectChip
          name={projectName}
          onNavigateProject={onNavigateProject}
          onBackToBatch={onBackToBatch}
          onBackToBatchCompare={onBackToBatchCompare}
        />
      )}
      <div
        role="tablist"
        aria-label="Open Source Documents"
        // The padding leaves the scroll box room for a tab's focus ring.
        className="scrollbar-subtle flex min-w-0 flex-1 items-center gap-1 overflow-x-auto p-1"
      >
      {tabs.map((tab) => {
        const active = tab.sourceDocumentId === activeSourceDocumentId
        return (
          <div
            key={tab.sourceDocumentId}
            role="tab"
            aria-selected={active}
            tabIndex={0}
            // Tabs narrow to their minimum before the strip scrolls. Both states share one
            // weight, so choosing a tab moves none of its neighbours.
            className={`group flex h-9 min-w-32 max-w-64 cursor-pointer items-center gap-2 rounded-control pl-3 pr-1.5 outline-none transition-colors ${
              active
                ? 'bg-accent-soft text-accent ring-1 ring-inset ring-accent/25'
                : 'bg-surface-muted text-ink-muted hover:bg-line/70 hover:text-ink'
            }`}
            onClick={() => onActivate(tab.sourceDocumentId)}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onActivate(tab.sourceDocumentId)
              }
            }}
          >
            <span className="min-w-0 flex-1 truncate text-content font-medium" title={tab.name}>
              {tab.name}
            </span>
            {/* The ring draws first (order-first); its spoken progress follows the name. */}
            {active && <span ref={ringSlotRef} className="contents" />}
            <button
              type="button"
              aria-label={`Close ${tab.name}`}
              // The open tab always offers its close; the others on hover or focus, in space they already hold.
              className={`grid size-6 shrink-0 place-items-center rounded-md outline-none transition-opacity hover:bg-ink/10 focus-visible:opacity-100 group-hover:opacity-100 ${
                active ? '' : 'opacity-0'
              }`}
              onClick={(event) => {
                event.stopPropagation()
                onClose(tab.sourceDocumentId)
              }}
            >
              <XIcon size={12} />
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
