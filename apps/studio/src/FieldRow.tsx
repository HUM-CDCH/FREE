import pluralize from 'pluralize'
import { useRef, useState } from 'react'
import type { SchemaNode } from 'extraction/schema'
import type { Change, ReplayOutcome, SchemaRevisionFieldChange } from '../shared/schemaChanges'
import { Pill } from './ui'
import { NextGlyph, PreviousGlyph } from './ui/icons'
import { fieldTypeWords } from './fieldTypeWords'

export type FieldRowProps = {
  node: SchemaNode
  isGroup: boolean
  expanded: boolean
  onToggleExpanded?: () => void
  change?: Change
  outcome?: ReplayOutcome
  impliedRemoved?: boolean
  acceptance?: { accepted: boolean; onToggle: (id: string) => void }
  readOnly: boolean
  editDisabled: boolean
  dragging: boolean
  /** Any field is being dragged: the actions are hidden and inert, so they never cover the "into" cue, yet keep their box. */
  dragActive?: boolean
  intoGroup: boolean
  onStartDrag: (event: React.MouseEvent) => void
  onEdit: () => void
  /** The values pill: the edit form, focused on its allowed values. */
  onEditValues?: () => void
  onAddNote: () => void
  onMove?: () => void
  onDelete: () => void
  /** The row as a drop target. On the row itself, not around it: the slot above and the children below are their own
   *  targets, and the pointer moving from them onto this row must re-enter it. */
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}

// Colours stay off the shared base: two utilities of one property resolve by stylesheet order, not class order. Worded,
// not icons explained by tooltips (decision 11): 28px tall, at least 28px wide.
const ACTION = 'inline-flex h-7 min-w-7 shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-[3px] px-2 @max-[240px]:px-1 text-compact font-semibold outline-none transition-colors disabled:cursor-default disabled:opacity-40'
const ACTION_PLAIN = `${ACTION} text-ink-muted hover:bg-surface-muted hover:text-ink`
const ACTION_DANGER = `${ACTION} text-danger hover:bg-danger-soft`
/** The type and values pills' buttons: at least 24px tall around the pill. A type longer than its line ellipsizes. */
const PILL_BUTTON = 'inline-flex min-h-6 min-w-0 max-w-full cursor-pointer items-center rounded-full outline-none disabled:cursor-default disabled:opacity-60'
const PILL_FIT = 'min-w-0 max-w-full'
/** The actions overlay the right end of the row's first line, at least 140px: "Edit", "Note" and "Delete" measure
 *  37 + 40 + 49px, 4px apart after a 4px lead (138px). A fallback font or a larger text size widens it to fit its words
 *  (`w-max`), so the row reserves the extra width too. Shown, and only then hit by
 *  a pointer, on hover and on keyboard focus in the row (`:focus-visible`: a field or note clicked keeps focus, and
 *  would otherwise keep the actions over its note until a click elsewhere); at rest a tap there reaches the row, never an
 *  unseen action. On touch screens, focusing the row itself reveals its actions for the next tap. While a pill has keyboard focus the overlay steps aside as well. A note running under it fades out at its left edge. */
const ACTIONS = 'pointer-events-none absolute right-0 top-px flex w-max min-w-[140px] items-center justify-end gap-1 rounded-[3px] bg-surface pl-1 before:pointer-events-none before:absolute before:inset-y-0 before:right-full before:w-6 before:bg-linear-to-l before:from-surface before:to-transparent @max-[240px]:before:hidden opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 any-pointer-coarse:group-focus:pointer-events-auto any-pointer-coarse:group-focus:opacity-100 group-focus-visible:pointer-events-auto group-focus-visible:opacity-100 group-has-[:focus-visible:not([data-row-pill])]:pointer-events-auto group-has-[:focus-visible:not([data-row-pill])]:opacity-100 group-has-[[data-row-pill]:focus-visible]:pointer-events-none group-has-[[data-row-pill]:focus-visible]:opacity-0'
/** On a row line under 240px (the 264px rail, where a 140px overlay would cover the name and reach the disclosure) the
 *  actions are no overlay: they take their own line in the pills' flow, below the pills, shown (and hit) on hover and
 *  keyboard focus like the overlay. The line keeps its place at rest: collapsing it would move every row below whenever a
 *  row lost hover or focus, and a click there could land on another control than the one pressed. It keeps its place
 *  during a drag too: from the grip's press every row's actions are hidden (`invisible`, which keeps the box and takes no
 *  pointer hits) and `inert` (no focus, out of the accessibility tree), never unmounted, so no row or drop slot moves
 *  under the pointer while a field is dragged. */
const ACTIONS_IN_FLOW = '@max-[240px]:static @max-[240px]:basis-full @max-[240px]:w-auto @max-[240px]:min-w-0 @max-[240px]:justify-start @max-[240px]:pl-0'
/** The pills keep clear of the actions, so a pointer on any part of a pill reaches the pill. On a row line of 296px and
 *  more their line keeps the overlay clear, reserving 140px plus any extra a wider font needs. A narrower
 *  row (the 264px rail, nested rows) would squeeze them under a pill's width: there they start on the line below the
 *  name, at its full width, and the name's line holds the name alone. From 240px, where the actions still overlay the
 *  first line, that line is as tall as the overlay (28px; a line height, so a long name wrapping onto more lines keeps it), and the
 *  pills start below it: 3 + 28 + 2 = 33px down, under the overlay's bottom at 29px. Under 240px the actions are in
 *  the flow instead and the name's line keeps its own height. Either way the name, not a control, may run under the
 *  actions (its full text is its title). The row line is the size container (`@container`). */
const CLEAR_OF_ACTIONS = 'pr-[140px] @max-[296px]:pr-0 @min-[296px]:mr-[var(--action-overhang,0px)]'
const NAME_UNDER_ACTIONS = 'max-w-[calc(100%_+_140px)] @max-[296px]:max-w-full @max-[296px]:basis-full @min-[240px]:@max-[296px]:min-h-7 @min-[240px]:@max-[296px]:leading-7'
const NOTE_INDENT = 'pl-[46px]'
/** A note in the pills' flow, after them: closed, one line, ellipsized (its full text is its title); opened, in full in
 *  the same place, its further lines wrapping under its first, so opening it never moves it. It keeps at least 96px
 *  beside the pills, else wraps to its own line below them. */
const NOTE_INLINE = 'min-w-24 flex-1 basis-0 text-left text-secondary leading-snug text-ink-muted outline-none hover:text-ink'
/** The note, unlike the pills, runs on under the actions to the row's right edge: they show over its end only on hover
 *  and focus, so at rest the line is the note's. Where the pills already start below the actions' line (under 296px)
 *  there is no reserve to run into. */
const NOTE_UNDER_ACTIONS = '-mr-[140px] @max-[296px]:mr-0'
const NOTE_CLOSED = `${NOTE_INLINE} cursor-pointer truncate`
const NOTE_OPEN = `${NOTE_INLINE} whitespace-pre-line [overflow-wrap:anywhere]`

// The overlay sizes to its words independently of the content. Use its border box, including the leading padding.
const actionSizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
  for (const { target, borderBoxSize } of entries) {
    const extra = Math.max(0, borderBoxSize[0]!.inlineSize - 140)
    target.parentElement?.style.setProperty('--action-overhang', `${extra}px`)
  }
})

function observeActions(actions: HTMLSpanElement | null) {
  if (!actions || !actionSizes) return
  actionSizes.observe(actions, { box: 'border-box' })
  return () => actionSizes.unobserve(actions)
}

function isRevisionChange(change: Change | undefined): change is SchemaRevisionFieldChange {
  return Boolean(change && 'details' in change)
}

function RevisionDiffPills({ change }: { change: SchemaRevisionFieldChange }) {
  const details = change.details
  const hasTypeDelta =
    change.kind === 'modified' &&
    change.before !== null &&
    change.after !== null &&
    fieldTypeWords(change.before) !== fieldTypeWords(change.after)
  return (
    <>
      {!hasTypeDelta && (
        <Pill tone="neutral" size="compact" className="shrink-0">
          {fieldTypeWords(change.after ?? change.before!)}
        </Pill>
      )}
      {details.includes('moved') && (
        <Pill tone="neutral" size="compact" className="shrink-0"
          title={change.beforePath && change.afterPath ? `Moved from ${change.beforePath.join(' / ')}` : 'Position changed'}>
          Moved
        </Pill>
      )}
      {details.includes('recordIdentity') && (
        <Pill tone={change.after?.recordIdentity ? 'accent' : 'danger'} size="compact" className="shrink-0">
          {change.after?.recordIdentity ? 'Record ID added' : 'Record ID removed'}
        </Pill>
      )}
      {details.includes('uniqueItems') && (
        <Pill tone="stale" size="compact" className="shrink-0">
          {change.after?.uniqueItems ? 'Unique Article items' : 'Keep repeated Article items'}
        </Pill>
      )}
      {details.includes('evidencePolicy') && (
        <Pill tone="stale" size="compact" className="shrink-0"
          title={`Evidence policy: ${change.before?.evidencePolicy ?? 'default'} → ${change.after?.evidencePolicy ?? 'default'}`}>
          Evidence policy
        </Pill>
      )}
      {details.includes('calculation') && (
        <Pill tone="stale" size="compact" className="shrink-0"
          title={`Calculation: ${change.before?.calculation ?? 'none'} → ${change.after?.calculation ?? 'none'}`}>
          Calculation
        </Pill>
      )}
      {change.removedAllowedValues?.map((value) => (
        <span key={`rem-${value}`} className="shrink-0 rounded bg-danger-soft px-1.5 py-0.5 text-overline text-danger line-through">
          - {value}
        </span>
      ))}
      {change.addedAllowedValues?.map((value) => (
        <span key={`add-${value}`} className="shrink-0 rounded bg-green-soft px-1.5 py-0.5 text-overline text-green">
          + {value}
        </span>
      ))}
    </>
  )
}

function ChangeBadge({ change, outcome }: { change: Change | undefined; outcome?: ReplayOutcome }) {
  if (outcome === 'rejected') return (
    <span className="shrink-0 rounded bg-canvas px-1.5 py-0.5 text-overline font-semibold text-ink-muted">
      Rejected
    </span>
  )
  if (outcome === 'unresolved') return (
    <span
      className="shrink-0 rounded bg-danger-soft px-1.5 py-0.5 text-overline font-semibold text-danger"
      title={change?.outcome === 'unresolved'
        ? change.reason
        : 'This accepted change depends on another review decision that is not currently accepted.'}
    >
      Unresolved
    </span>
  )
  if (!change?.reason) {
    if (outcome !== 'conflict') return null
    return (
      <span
        className="shrink-0 rounded bg-danger-soft px-1.5 py-0.5 text-overline font-semibold text-danger"
        title="This proposal conflicts with a template invariant."
      >
        Conflict
      </span>
    )
  }
  return (
    <span
      className="shrink-0 rounded bg-danger-soft px-1.5 py-0.5 text-overline font-semibold text-danger"
      title={change.reason}
    >
      Conflict
    </span>
  )
}

function AcceptanceControl({ id, name, accepted, onChange }: {
  id: string
  name: string
  accepted: boolean
  onChange: (id: string) => void
}) {
  return (
    <label className="flex shrink-0 cursor-pointer items-center gap-1 text-overline font-semibold text-ink-muted">
      <input
        type="checkbox"
        className="cursor-pointer accent-accent"
        aria-label={`Accept change to ${name}`}
        checked={accepted}
        onChange={() => onChange(id)}
      />
      Accept
    </label>
  )
}

/** Never shrunk for its pills, which wrap under it instead; a name longer than the whole line wraps onto more lines,
 *  breaking anywhere (field names run unspaced), so it is always shown in full. */
const NAME = 'font-mono text-content font-semibold shrink-0 [overflow-wrap:anywhere]'

function FieldChangeLabel({ node, change, impliedRemoved, underActions }: {
  node: SchemaNode
  change?: Change
  impliedRemoved?: boolean
  /** The row has the actions overlay, whose zone its pills keep clear of; the name may extend into it. */
  underActions: boolean
}) {
  if (change?.kind === 'modified' && change.before && change.after) {
    const nameChanged = change.before.name !== change.after.name
    const beforeType = fieldTypeWords(change.before)
    const afterType = fieldTypeWords(change.after)
    return (
      <>
        {nameChanged ? (
          <>
            <span className="min-w-0 font-mono text-content font-semibold text-danger line-through [overflow-wrap:anywhere]">{change.before.name}</span>
            <span className="shrink-0 text-overline text-ink-faint" aria-hidden="true">→</span>
            <span className="min-w-0 font-mono text-content font-semibold text-green [overflow-wrap:anywhere]">{change.after.name}</span>
          </>
        ) : (
          <span className={`${NAME} max-w-full text-ink`} title={change.after.name}>{change.after.name}</span>
        )}
        {beforeType !== afterType && (
          <>
            <span className="shrink-0 rounded bg-danger-soft px-1.5 py-0.5 text-overline text-danger line-through">{beforeType}</span>
            <span className="shrink-0 rounded bg-green-soft px-1.5 py-0.5 text-overline text-green">{afterType}</span>
          </>
        )}
      </>
    )
  }

  const tone = change?.kind === 'added'
    ? 'text-green'
    : change?.kind === 'removed' || impliedRemoved
      ? 'text-danger line-through'
      : 'text-ink'
  return <span className={`${NAME} ${underActions ? NAME_UNDER_ACTIONS : 'max-w-full'} ${tone}`} title={node.name}>{node.name}</span>
}

function CollapseArrow({ expanded }: { expanded: boolean }) {
  return (
    <svg width="8" height="8" viewBox="0 0 8 8" fill="currentColor" style={{ transform: expanded ? 'rotate(90deg)' : 'none', transition: 'transform 120ms' }}>
      <polygon points="0,0 8,4 0,8" />
    </svg>
  )
}

/** One schema field's row (§6): grip, disclosure, then the name with its type and values pills (wrapping under the name
 *  when the line is too narrow), its note on one line, and proposal badges; the actions overlay the right edge on hover
 *  and keyboard focus. A click on the note opens it in full where it is, where a further click edits it (reading is not
 *  editing: it opens while editing is disabled too). The line's items share a baseline, so a note opened onto more lines
 *  moves nothing beside it. The panel owns recursion, drag targets and edit forms. */
export default function FieldRow({ node, isGroup, expanded, onToggleExpanded, change, outcome, impliedRemoved, acceptance, readOnly, editDisabled, dragging, dragActive = false, intoGroup, onStartDrag, onEdit, onEditValues, onAddNote, onMove, onDelete, onMouseEnter, onMouseLeave }: FieldRowProps) {
  const dragOrigin = useRef({ x: 0, y: 0 })
  const [noteOpen, setNoteOpen] = useState(false)
  const diffStatus = change?.kind ?? (impliedRemoved ? 'removed' : null)
  const isDiff = diffStatus !== null
  const diffBg = diffStatus === 'added' ? 'bg-green-soft' : diffStatus === 'removed' ? 'bg-danger-soft' : diffStatus === 'modified' ? 'bg-stale-soft' : ''
  const count = node.children?.length ?? 0
  const typeWords = `${fieldTypeWords(node)}${isGroup && !expanded ? ` · ${count} field${count === 1 ? '' : 's'}` : ''}`
  const valuesWords = node.allowedValues ? pluralize('value', node.allowedValues.length, true) : ''
  // Not keyed on a drag: the pills would reflow under the pointer mid-drag. Only the overlay itself hides then.
  const hasActions = !isDiff && !readOnly
  // The note line sits inside the listitem, so the row's name, hover and focus reveal cover it too. The listitem bleeds
  // 8px each side (`-mx-2 px-2`); the panel's list carries the same bleed, so the row never overflows it. The note starts
  // where the name does: the 14px grip (or its spacer), 4px, the 24px disclosure (or its spacer), 4px: `NOTE_INDENT`.
  return (
    <div
      role="listitem"
      aria-label={node.name}
      tabIndex={0}
      className={`group -mx-2 rounded-[3px] border px-2 outline-none transition-[background,border,opacity] duration-150 ${
        intoGroup || dragging ? 'border-accent' : 'border-transparent'
      } ${intoGroup ? 'bg-accent-ghost' : ''} ${dragging ? 'opacity-40' : ''} ${diffBg}`}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        // Opening and closing a group is reading, not editing: Space works in read-only and proposal views too.
        if (event.key === ' ' && isGroup) { event.preventDefault(); onToggleExpanded?.(); return }
        if (!hasActions || editDisabled) return
        if (event.key === 'Enter') { event.preventDefault(); onEdit() }
        else if (event.key === 'Delete') { event.preventDefault(); onDelete() }
      }}
    >
      <div className="@container relative flex min-h-[30px] items-start gap-1">
        {!isDiff && !readOnly ? (
          <span className="relative h-[30px] w-3.5 shrink-0">
          <button type="button" aria-label={`Move ${node.name}`} title="Drag or choose where to move this field"
            disabled={editDisabled && !dragActive}
            onMouseDown={event => { dragOrigin.current = { x: event.clientX, y: event.clientY }; onStartDrag(event) }}
            onClick={event => {
              if (event.detail > 0 && Math.abs(event.clientX - dragOrigin.current.x) + Math.abs(event.clientY - dragOrigin.current.y) >= 4) return
              event.currentTarget.focus()
              onMove?.()
            }}
            className="absolute -left-2 top-0 flex h-[30px] w-6 cursor-grab select-none items-center justify-center rounded-sm pl-2 text-sm leading-none text-ink-faint opacity-60 outline-none hover:text-ink focus-visible:ring-1 focus-visible:ring-accent disabled:cursor-default">⠿</button>
          </span>
        ) : <span className="w-3.5 shrink-0" />}
        {isGroup ? (
          <button type="button" aria-label={`${expanded ? 'Collapse' : 'Expand'} ${node.name}`} aria-expanded={expanded}
            className="mt-[3px] grid size-6 shrink-0 cursor-pointer place-items-center text-ink-faint outline-none hover:text-ink" onClick={onToggleExpanded}>
            <CollapseArrow expanded={expanded} />
          </button>
        ) : <span className="w-6 shrink-0" />}
        <div data-row-content className={`flex min-h-[30px] min-w-0 flex-1 flex-wrap items-baseline gap-x-1 gap-y-0.5 py-[3px] ${hasActions ? CLEAR_OF_ACTIONS : ''}`}>
          <FieldChangeLabel node={node} change={change} impliedRemoved={impliedRemoved} underActions={hasActions} />
          {isRevisionChange(change) && <RevisionDiffPills change={change} />}
          {!isDiff && (
            <button type="button" data-row-pill className={PILL_BUTTON}
              title={`Type: ${typeWords}${readOnly ? '' : ' — click to edit'}`} disabled={editDisabled || readOnly} onClick={onEdit}>
              <Pill tone="neutral" size="compact" className={PILL_FIT}><span className="truncate">{typeWords}</span></Pill>
            </button>
          )}
          {!isDiff && node.uniqueItems && (
            <Pill tone="accent" size="compact" className="shrink-0">Unique Article items</Pill>
          )}
          {node.recordIdentity && (
            isDiff || readOnly ? (
              <Pill tone="accent" size="compact" className="shrink-0" title="Identifies each record (merges repeated entries when a document holds many records)">
                Record ID
              </Pill>
            ) : (
              <button type="button" data-row-pill className={PILL_BUTTON}
                title="Identifies each record (merges repeated entries when a document holds many records) — click to edit"
                disabled={editDisabled} onClick={onEdit}>
                <Pill tone="accent" size="compact">Record ID</Pill>
              </button>
            )
          )}
          {node.allowedValues && (isDiff || readOnly ? (
            // A proposal row still shows the closed set it carries; it is reviewed, not edited, here.
            <Pill outline size="compact" className="shrink-0" title={`Allowed values: ${node.allowedValues.join(', ')}`}>
              {valuesWords}
            </Pill>
          ) : (
            <button type="button" data-row-pill className={PILL_BUTTON}
              title={`Allowed values — click to edit: ${node.allowedValues.join(', ')}`} disabled={editDisabled} onClick={onEditValues ?? onEdit}>
              <Pill outline size="compact">{valuesWords}</Pill>
            </button>
          ))}
          {node.description && !isDiff && (noteOpen ? (
            // Read-only, a further click closes it; else it opens the note form.
            readOnly ? (
              <button type="button" className={`${NOTE_OPEN} ${hasActions ? NOTE_UNDER_ACTIONS : ''} cursor-pointer`} aria-expanded onClick={() => setNoteOpen(false)}>
                {node.description}
              </button>
            ) : (
              <button type="button" className={`${NOTE_OPEN} ${hasActions ? NOTE_UNDER_ACTIONS : ''} cursor-text disabled:cursor-default disabled:hover:text-ink-muted`} aria-expanded
                disabled={editDisabled} onClick={onAddNote}>
                {node.description}
              </button>
            )
          ) : (
            <button type="button" className={`${NOTE_CLOSED} ${hasActions ? NOTE_UNDER_ACTIONS : ''}`} title={node.description} aria-expanded={false}
              onClick={() => setNoteOpen(true)}>
              {node.description}
            </button>
          ))}
          <ChangeBadge change={change} outcome={outcome} />
          {intoGroup && !isDiff && (
            <span className="min-w-0 max-w-full truncate rounded-full bg-accent px-2.5 py-0.5 font-sans text-overline font-semibold tracking-wide text-white" title={`into ${node.name}`}>into {node.name}</span>
          )}
          {/* In the pills' flow: an overlay on the row line (absolute, the row line positions it), or below the pills on
              a narrow row line. */}
          {hasActions && (
            <span data-row-actions ref={observeActions} className={`${ACTIONS} ${ACTIONS_IN_FLOW}${dragActive ? ' invisible' : ''}`}
              inert={dragActive || undefined}>
              <button type="button" className={ACTION_PLAIN} aria-label={`Edit ${node.name}`} disabled={editDisabled} onClick={onEdit}>Edit</button>
              <button type="button" className={ACTION_PLAIN} aria-label={`Add note to ${node.name}`} disabled={editDisabled} onClick={onAddNote}>Note</button>
              <button type="button" className={ACTION_DANGER} aria-label={`Delete ${node.name}`} disabled={editDisabled} onClick={onDelete}>Delete</button>
            </span>
          )}
        </div>
        {change && acceptance && (
          <span className="flex h-[30px] shrink-0 items-center">
            <AcceptanceControl id={change.id} name={change.after?.name ?? node.name} accepted={acceptance.accepted} onChange={acceptance.onToggle} />
          </span>
        )}
      </div>
      {isDiff && change && change.before?.description !== change.after?.description && (
        <div className={`pb-1 ${NOTE_INDENT} text-secondary leading-snug whitespace-pre-line [overflow-wrap:anywhere]`}>
          {change.before?.description && change.before.description !== change.after?.description && (
            <p className="text-danger line-through" aria-label="Previous note">{change.before.description}</p>
          )}
          {change.after?.description && change.after.description !== change.before?.description && (
            <p className="text-green" aria-label="Proposed note">{change.after.description}</p>
          )}
          {change.kind === 'modified' && change.before?.description && !change.after?.description && (
            <p className="text-ink-muted">Note removed</p>
          )}
        </div>
      )}
    </div>
  )
}

const FIELDS_PER_PAGE = 200

/** A field occupies one position, followed by those of its expanded descendants.
 *  Include ancestors on a page boundary. Keep the original sibling offsets for
 *  insertions, drag and drop, deletion and undo. */
function fieldPage(nodes: readonly SchemaNode[], expanded: (node: SchemaNode) => boolean, page: number, target?: string) {
  const start = page * FIELDS_PER_PAGE
  const end = start + FIELDS_PER_PAGE
  const shown = new Set<SchemaNode>()
  const completed = new Set<readonly SchemaNode[]>()
  let count = 0
  let targetPage: number | undefined
  function visit(fields: readonly SchemaNode[]) {
    for (const field of fields) {
      const first = count++
      if (field.children && expanded(field)) visit(field.children)
      if (first < end && count > start) shown.add(field)
      else if (target === field.id) targetPage = Math.floor(first / FIELDS_PER_PAGE)
    }
    if (!fields.length || (count > start && count <= end)) completed.add(fields)
  }
  visit(nodes)
  return { shown, completed, count, pages: Math.ceil(count / FIELDS_PER_PAGE), targetPage }
}

/** Shared tree geometry for editing, proposal review and verbatim historical reading. Hosts supply row actions only. */
export function SchemaTree({
  nodes, expanded, renderRow, renderSlot, removed, editingId, reveal, listLabel = 'Template fields', listClassName, listRef,
}: {
  nodes: readonly SchemaNode[]
  expanded(node: SchemaNode): boolean
  renderRow(node: SchemaNode, parentId: string | null, index: number, ancestorRemoved: boolean): React.ReactNode
  renderSlot?(parentId: string | null, index: number): React.ReactNode
  removed?(node: SchemaNode): boolean
  editingId?: string
  reveal?: { seq: number; id?: string }
  listLabel?: string
  listClassName?: string
  listRef?: React.RefObject<HTMLDivElement | null>
}) {
  const localList = useRef<HTMLDivElement>(null)
  const list = listRef ?? localList
  const [page, setPage] = useState(0)
  const [previousEdit, setPreviousEdit] = useState<string>()
  const [seen, setSeen] = useState<number>()
  // A new field can first appear on another page when Save closes its editor.
  const target = editingId ?? previousEdit ?? (reveal?.seq !== seen ? reveal?.id : undefined)
  const { shown, completed, count, pages, targetPage } = fieldPage(nodes, expanded, page, target)
  if (previousEdit !== editingId) setPreviousEdit(editingId)
  if (seen !== reveal?.seq) setSeen(reveal?.seq)
  const next = targetPage ?? Math.max(0, Math.min(page, pages - 1))
  if (page !== next) setPage(next)

  function navigate(to: number) {
    setPage(to)
    list.current?.scrollIntoView?.({ block: 'start', inline: 'nearest' })
  }

  function group(fields: readonly SchemaNode[], parentId: string | null, ancestorRemoved: boolean): React.ReactNode {
    return <>
      {fields.map((node, index) => shown.has(node) && <div key={node.id} data-schema-node-id={node.id}>
        {renderSlot?.(parentId, index)}
        {renderRow(node, parentId, index, ancestorRemoved)}
        {node.children && expanded(node) && (node.children.length ? node.children.some(child => shown.has(child)) : renderSlot) && (
          <div role="list" aria-label={`Fields of ${node.name}`} className="-mr-2 ml-4 mt-0.5 border-l border-line pl-3 pr-2">
            {group(node.children, node.id, ancestorRemoved || !!removed?.(node))}
          </div>
        )}
      </div>)}
      {completed.has(fields) && renderSlot?.(parentId, fields.length)}
    </>
  }

  return <>
    {pages > 1 && <div className="sticky top-0 z-10 flex items-center justify-center gap-1 border-b border-line bg-surface py-1 text-compact">
      <button className="tool-button size-8" type="button" aria-label="Previous fields" disabled={!!editingId || page === 0} onClick={() => navigate(page - 1)}><PreviousGlyph /></button>
      <select aria-label="Visible fields" className="h-8 min-w-0 rounded-control border border-line bg-surface px-1 tabular-nums text-ink focus-visible:border-accent"
        value={page} disabled={!!editingId} onChange={event => navigate(Number(event.target.value))}>
        {Array.from({ length: pages }, (_, index) => (
          <option key={index} value={index}>{index * FIELDS_PER_PAGE + 1}–{Math.min((index + 1) * FIELDS_PER_PAGE, count)} of {count}</option>
        ))}
      </select>
      <button className="tool-button size-8" type="button" aria-label="Next fields" disabled={!!editingId || page === pages - 1} onClick={() => navigate(page + 1)}><NextGlyph /></button>
    </div>}
    {/* Rows extend 8px into the gutter on each side. Include it in the list, even in a 264px rail. */}
    <div role="list" aria-label={listLabel} ref={list} className={`-mx-2 flex scroll-mt-11 flex-col px-2 ${listClassName ?? ''}`}>
      {group(nodes, null, false)}
    </div>
  </>
}
