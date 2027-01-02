import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { SchemaEditorController, SchemaEditorSnapshot } from './currentSchemaRevision'
import FieldEditForm, { type FieldEditing } from './FieldEditForm'
import {
  type SchemaNode,
  enumerateFieldPaths,
  isRecordIdentityFieldType,
  mkId,
  type SchemaDefinition,
} from 'extraction/schema'
import { Button, ModalDialog, Toast } from './ui'
import FieldRow, { SchemaTree } from './FieldRow'
import { useToast } from './useToast'
import type { SchemaProposalReview } from './useSchemaProposalReview'
import {
  editedDescription,
  withEditedDescription,
  moveSchemaNodes,
  removeSchemaNode,
  restoreSchemaNode,
  schemaAncestorIds,
  schemaDragMode,
  updateSchemaNode,
} from './schemaEditorTree'

const EMPTY_NODES: SchemaNode[] = []
/** `ids` taken out of the collapsed set, so those groups show their children. */
const withoutIds = (current: ReadonlySet<string>, ids: Iterable<string>) => {
  const next = new Set(current)
  for (const id of ids) next.delete(id)
  return next
}
type DragState = {
  id: string
  parentId: string | null
  name: string
  isGroup: boolean
  epoch: number
}

type DropTarget =
  | { type: 'slot'; parentId: string | null; index: number }
  | { type: 'group'; id: string; name: string }

function editedField(node: SchemaNode, name: string, editing: FieldEditing, allowRecordIdentity = false): SchemaNode {
  const keepIdentity = allowRecordIdentity && editing.recordIdentity === true
    && node.valueSource === undefined && isRecordIdentityFieldType(editing.type)
  const base = {
    id: node.id,
    name,
    ...editedDescription(node, editing.description),
    ...(node.valueSource && { valueSource: node.valueSource }),
    ...(node.evidencePolicy && { evidencePolicy: node.evidencePolicy }),
    ...(node.calculation && (editing.type === 'integer' || editing.type === 'number') && { calculation: node.calculation }),
    ...(keepIdentity && { recordIdentity: true as const }),
    ...(editing.type === 'array' && editing.uniqueItems && { uniqueItems: true as const }),
  }
  if (editing.type === 'object') {
    return { ...base, type: 'object', children: node.children ?? [] }
  }
  if (editing.type === 'array') {
    return editing.itemType === null
      ? { ...base, type: 'array', children: node.children ?? [] }
      : {
          ...base,
          type: 'array',
          itemType: editing.itemType ?? (node.type === 'array' && node.children === undefined ? node.itemType : 'string'),
        }
  }
  if (editing.type === 'string') {
    return editing.allowedValues && editing.allowedValues.length >= 2
      ? { ...base, type: 'string', allowedValues: editing.allowedValues }
      : { ...base, type: 'string' }
  }
  return { ...base, type: editing.type }
}

function editingOf(node: SchemaNode): FieldEditing {
  return {
    id: node.id,
    description: node.description,
    name: node.name,
    type: node.type,
    ...(node.recordIdentity ? { recordIdentity: true as const } : {}),
    ...(node.uniqueItems ? { uniqueItems: true as const } : {}),
    itemType: node.type === 'array' ? (node.children === undefined ? node.itemType : null) : undefined,
    allowedValues: node.type === 'string' ? node.allowedValues : undefined,
  }
}

const dialogCls =
  'm-auto w-full max-w-sm overscroll-contain rounded-card border border-line bg-surface p-4 text-ink backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-ink/55 backdrop:backdrop-blur-[2px]'

type Fields = Pick<SchemaEditorController, 'inputHandle' | 'beginInput' | 'commit'> & {
  snapshot(): Pick<SchemaEditorSnapshot, 'draft' | 'input' | 'editingBlockedReason' | 'replacementVersion'>
}

/** Avoid repeating long ancestor names across thousands of destination options.
 *  Show the complete path once, for the selected group. */
function destinationLabel(path: readonly string[], index: number) {
  let first = path.length - 1
  let available = 256 - path[first]!.length
  while (first > 0 && available >= 3 + path[first - 1]!.length) {
    first--
    available -= 3 + path[first]!.length
  }
  if (first === 0 && available >= 0) return { label: path.join(' / '), fullPath: undefined }
  const suffix = available < 0
    ? path[first]!.slice(-256).replace(/^[\uDC00-\uDFFF]/u, '')
    : path.slice(first).join(' / ')
  return { label: `Group ${index + 1} · …${suffix}`, fullPath: path }
}

export function useSchemaFields({
  schema, nodes, editorReadOnly = false, proposalReview, revealed, view = 'fields',
}: {
  schema: Fields
  nodes: SchemaNode[]
  editorReadOnly?: boolean
  proposalReview?: SchemaProposalReview
  revealed?: { seq: number; ids: Iterable<string> }
  view?: 'fields' | 'code'
}) {
  const snap = schema.snapshot()
  const inputHandle = schema.inputHandle()
  const [dragging, setDragging] = useState<DragState | null>(null)
  const [dragX, setDragX] = useState(0)
  const [dragY, setDragY] = useState(0)
  const [overTarget, setOverTarget] = useState<DropTarget | null>(null)
  const editing = snap.input?.kind === 'field' ? JSON.parse(snap.input.value) as FieldEditing : null
  const editingError = snap.input?.error ?? (snap.input?.stale ? 'The template changed. Copy your input, then Cancel.' : null)
  const [editFocus, setEditFocus] = useState<'name' | 'values' | 'notes'>('name')
  function setEditing(next: FieldEditing | null) {
    if (!next) return
    inputHandle?.update(JSON.stringify(next))
  }
  const [mutationError, setMutationError] = useState<string | null>(null)
  const { toast: panelToast, showToast: showPanelToast, dismissToast: dismissPanelToast, holdToast: holdPanelToast } = useToast()
  const pending = proposalReview?.pending
  const changes = useMemo(() => new Map(pending?.changes.map(change => [change.id, change])), [pending?.changes])
  const [moving, setMoving] = useState<{ id: string; parentId: string | null; isGroup: boolean; epoch: number } | null>(null)
  const [moveParent, setMoveParent] = useState<string | null>(null)
  const [moveIndex, setMoveIndex] = useState(0)
  const moveParentId = useId()
  const movePositionId = useId()
  /** Groups the researcher closed. Every other group shows its children, wherever it first appears (§6). */
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set())
  // ── refs for event handlers (avoid stale closures) ──
  const draggingRef = useRef<DragState | null>(null)
  const overTargetRef = useRef<DropTarget | null>(null)
  const dragYRef = useRef(0)
  const dragXRef = useRef(0)
  const dragStartXRef = useRef(0)
  const dragStartYRef = useRef(0)
  const rafRef = useRef<number | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const fieldListRef = useRef<HTMLDivElement>(null)
  const addFieldRef = useRef<HTMLButtonElement>(null)
  // A proposal that arrives or is reopened shows its changes: the groups holding them open.
  // Adjusted while rendering, as the request that sets it is no longer the panel's own handler.
  const [revealedSeq, setRevealedSeq] = useState(revealed?.seq)
  if (revealed && revealedSeq !== revealed.seq) {
    setRevealedSeq(revealed.seq)
    setCollapsedIds((current) => withoutIds(current, revealed.ids))
  }
  // The drag's start is set with `dragging` in the same handler, so it is current whenever a drag renders. Unchanged
  // since the chat moved out of the panel, which is what lets the compiler lint this component now.
  // eslint-disable-next-line react-hooks/refs
  const dx = dragging ? dragX - dragStartXRef.current : 0
  // eslint-disable-next-line react-hooks/refs
  const dy = dragging ? dragY - dragStartYRef.current : 0
  const dragMode = schemaDragMode(dx, dy)

  const reset = useCallback(() => {
    setMutationError(null)
    setCollapsedIds(new Set())
    setMoving(null)
    // A pending Undo belongs to the replaced draft: restoring into the new one would graft an old field onto it.
    draggingRef.current = null
    overTargetRef.current = null
    setDragging(null)
    setOverTarget(null)
    dismissPanelToast()
  }, [dismissPanelToast, setCollapsedIds, setMutationError, setMoving])

  // ── Auto-scroll helpers ──
  function stopScroll() {
    if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null }
  }

  function startScroll() {
    stopScroll()
    const tick = () => {
      if (!draggingRef.current) return
      const el = scrollRef.current
      if (el) {
        const r = el.getBoundingClientRect()
        // 60px edge zone, 7px/frame.
        if (dragYRef.current < r.top + 60) el.scrollTop -= 7
        else if (dragYRef.current > r.bottom - 60) el.scrollTop += 7
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
  }

  function applyMove(nextNodes: SchemaNode[]) {
    const result = schema.commit(() => nextNodes, '⠿ Template reordered')
    if (result.ok) setMutationError(null)
    else if (result.reason === 'duplicate-name')
      setMutationError(
        `Cannot move field: a sibling field already uses “${result.duplicateName}”.`,
      )
    else setMutationError('No template draft is open.')
  }

  function begin(kind: 'field' | 'description' | 'json', value: string, commit: (value: string) => SchemaDefinition) {
    try { schema.beginInput(kind, value, commit); setMutationError(null) }
    catch (error) { setMutationError(error instanceof Error ? error.message : 'Editor busy.') }
  }

  function commitDrop() {
    const drag = draggingRef.current
    if (!drag || drag.epoch !== schema.snapshot().replacementVersion) return
    if (Math.abs(dragXRef.current - dragStartXRef.current) + Math.abs(dragYRef.current - dragStartYRef.current) < 4) return
    const current = schema.snapshot().draft?.schemaNodes ?? EMPTY_NODES
    const moved = moveSchemaNodes(
      current,
      drag,
      overTargetRef.current,
      dragXRef.current - dragStartXRef.current,
      dragYRef.current - dragStartYRef.current,
    )
    if (!moved) {
      setMutationError('Cannot move field into its own contents.')
      return
    }
    applyMove(moved)
  }

  // Global mouse listeners are installed once.
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      // Idle, a move would re-render the panel for nothing, also while the rail is collapsed.
      if (!draggingRef.current) return
      setDragX(e.clientX)
      setDragY(e.clientY)
      dragYRef.current = e.clientY
      dragXRef.current = e.clientX
    }
    const onUp = () => {
      if (!draggingRef.current) return
      commitDrop()
      stopScroll()
      draggingRef.current = null
      overTargetRef.current = null
      setDragging(null)
      setOverTarget(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    // Cancel RAF on unmount.
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      stopScroll()
    }
  // Handlers read mutable drag/schema refs; reinstalling global listeners on every render is unnecessary.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── Drag start ──
  function startDrag(e: React.MouseEvent, id: string, parentId: string | null, name: string, isGroup: boolean) {
    if (editorReadOnly || schema.snapshot().editingBlockedReason) return
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const d: DragState = { id, parentId, name, isGroup, epoch: schema.snapshot().replacementVersion }
    draggingRef.current = d
    setDragging(d)
    setDragX(e.clientX)
    setDragY(e.clientY)
    dragYRef.current = e.clientY
    dragXRef.current = e.clientX
    dragStartXRef.current = e.clientX
    dragStartYRef.current = e.clientY
    startScroll()
  }

  // Slot targets
  function setSlotTarget(parentId: string | null, index: number) {
    if (!draggingRef.current) return
    const t: DropTarget = { type: 'slot', parentId, index }
    overTargetRef.current = t
    setOverTarget(t)
  }

  // Group hover targets
  function setGroupTarget(id: string, name: string) {
    const drag = draggingRef.current
    if (!drag || drag.isGroup || drag.id === id || drag.parentId === id) return
    const t: DropTarget = { type: 'group', id, name }
    overTargetRef.current = t
    setOverTarget(t)
    setCollapsedIds((current) => withoutIds(current, [id]))
  }

  function clearGroupTarget(id: string) {
    if (overTargetRef.current?.type === 'group' && overTargetRef.current.id === id) {
      overTargetRef.current = null
      setOverTarget(null)
    }
  }

  function openField(node: SchemaNode, focus: 'name' | 'values' | 'notes' = 'name', newField = false) {
    const base = schema.snapshot().draft
    if (!base) return
    setEditFocus(focus)
    begin('field', JSON.stringify({ ...editingOf(node), newField }), value => {
      const edit = JSON.parse(value) as FieldEditing
      if (focus === 'notes') return {
        ...base,
        schemaNodes: updateSchemaNode(base.schemaNodes, node.id, current => withEditedDescription(current, edit.description)),
      }
      if (edit.newValue?.trim()) throw new Error('Add the pending allowed value or clear it before saving.')
      if (edit.type === 'string' && edit.allowedValues?.length === 1) throw new Error('Need at least 2 allowed values.')
      const name = !newField && edit.name === node.name ? node.name : edit.name.trim().toLowerCase().replace(/\s+/g, '_')
      if (!name) throw new Error('Enter a field name.')
      const nextNodes = newField
        ? [...base.schemaNodes, editedField(node, name, edit, true)]
        : updateSchemaNode(base.schemaNodes, node.id, current =>
            editedField(current, name, edit, base.schemaNodes.some(top => top.id === current.id)))
      const savedIsIdentity = nextNodes.some(top => top.id === node.id && top.recordIdentity === true)
      const schemaNodes = savedIsIdentity
        ? nextNodes.map(top => {
            if (top.id === node.id || !top.recordIdentity) return top
            const next = { ...top }
            delete next.recordIdentity
            return next
          })
        : nextNodes
      return { ...base, schemaNodes }
    })
  }
  function focusAfterEdit() {
    const fieldId = editing?.id
    const kind = snap.input?.kind
    if (kind === 'json') return // The modal restores its opener.
    queueMicrotask(() => {
      if (kind === 'description') {
        scrollRef.current?.querySelector<HTMLElement>('[aria-label="Edit description"]')?.focus()
        return
      }
      const field = Array.from(fieldListRef.current?.querySelectorAll<HTMLElement>('[data-schema-node-id]') ?? [])
        .find(element => element.dataset.schemaNodeId === fieldId)
      const target = field?.querySelector<HTMLElement>('[role="listitem"]') ?? addFieldRef.current
      target?.focus()
    })
  }
  function saveEdit() { if (inputHandle?.save()) focusAfterEdit() }
  function cancelEdit() { inputHandle?.cancel(); focusAfterEdit() }

  /** One click removes the field and its subtree; Undo puts it back where it was for eight seconds (§6). Both commits
   *  carry an empty label: the controller toasts every non-empty label at the top of the document (`onCommitMessage`,
   *  wired in `App.tsx`), and the panel's toast is the one notice for delete and undo. */
  function deleteField(node: SchemaNode, parentId: string | null, index: number) {
    const epoch = schema.snapshot().replacementVersion
    const focusTarget = rowAfterDeleting(node.id)
    const result = schema.commit((current) => removeSchemaNode(current, node.id)[1], '')
    if (!result.ok) {
      setMutationError(
        result.reason === 'no-draft' ? 'No template draft is open.' : result.reason === 'validation' ? result.message : `A sibling field already uses “${result.duplicateName}”.`,
      )
      return
    }
    // Keyboard focus stays in the list rather than falling to the page when the focused row goes.
    focusTarget?.focus()
    showPanelToast('Field removed', {
      durationMs: 8_000,
      action: {
        label: 'Undo',
        onAction: () => {
          if (schema.snapshot().input) { setMutationError('Save or Cancel the open edit before Undo.'); return }
          // Computed from the live snapshot before anything is committed: an impossible restore commits nothing.
          if (schema.snapshot().replacementVersion !== epoch) return
          const current = schema.snapshot().draft?.schemaNodes
          const restored = current ? restoreSchemaNode(current, node, parentId, index) : null
          if (!restored || !schema.commit(() => restored, '').ok) showPanelToast('Could not restore the field')
        },
      },
    })
  }

  /** Where focus goes once a field's row is removed: the next visible row outside its subtree, else the previous row,
   *  else "+ Add field". Rows of other fields keep their DOM nodes across the commit, so the element stays valid. */
  function rowAfterDeleting(id: string): HTMLElement | null {
    const rows = Array.from(fieldListRef.current?.querySelectorAll<HTMLElement>('[role="listitem"]') ?? [])
    const index = rows.findIndex((row) => row.closest('[data-schema-node-id]')?.getAttribute('data-schema-node-id') === id)
    if (index < 0) return addFieldRef.current
    const subtree = rows[index]!.closest('[data-schema-node-id]')!
    return rows.slice(index + 1).find((row) => !subtree.contains(row)) ?? rows[index - 1] ?? addFieldRef.current
  }

  function addField() {
    openField({ id: mkId(), name: '', type: 'verbatim-string' }, 'name', true)
  }
  // ── style helpers ──
  function slotCls(parentId: string | null, index: number) {
    const on =
      dragMode === 'normal' &&
      overTarget?.type === 'slot' &&
      overTarget.parentId === (parentId ?? null) &&
      overTarget.index === index
    return `h-1.5 border-t-2 transition-[border-color] duration-100 ${on ? 'border-accent' : 'border-transparent'}`
  }

  const editDisabled = editorReadOnly || !!dragging || snap.editingBlockedReason !== null
  const originalField = editing && enumerateFieldPaths(nodes).find(field => field.id === editing.id)?.node
  const inlineEditing = editing && originalField && !editing.newField && !snap.input?.stale && !pending && !editorReadOnly && view === 'fields'
    && [...schemaAncestorIds(nodes, new Set([editing.id]))].filter(id => id !== editing.id).every(id => !collapsedIds.has(id))
  const losesChildren = originalField?.children?.length && editing?.type !== 'object' && !(editing?.type === 'array' && editing.itemType === null)
  const losesValues = originalField?.allowedValues?.length && editing?.type !== 'string'
  const losesItemType = originalField?.itemType && editing?.type !== 'array'
  const canBeRecordIdentity = Boolean(
    editing
    && (editing.newField || nodes.some(top => top.id === editing.id))
    && !originalField?.valueSource
    && isRecordIdentityFieldType(editing.type),
  )
  const editForm = editing && <>
    {(losesChildren || losesValues || losesItemType) && <p role="status" className="text-compact text-danger">Saving this type will remove {losesChildren ? 'child fields and their metadata' : losesValues ? 'allowed values' : 'the array item type'}.</p>}
    <FieldEditForm editing={editing} error={editingError} focus={editFocus} canBeRecordIdentity={canBeRecordIdentity} onChange={setEditing} onSave={saveEdit} onCancel={cancelEdit} />
  </>

  // Render helpers for field rows
  // ────────────────────────────────────────────────────────────────────────

  function renderField(node: SchemaNode, parentId: string | null, index: number, ancestorRemoved = false): React.ReactNode {
    const isGroup = node.children !== undefined
    const isDragging = dragging?.id === node.id
    const intoGroup = dragMode === 'normal' && overTarget?.type === 'group' && overTarget.id === node.id
    const isExpanded = !collapsedIds.has(node.id) || intoGroup
    const change = changes.get(node.id)
    const diffStatus = change?.kind ?? (ancestorRemoved ? 'removed' : null)
    const isDiff = diffStatus !== null
    if (inlineEditing && editing.id === node.id) return editForm
    // The row itself is the group target, at every level: the slot above it and its children below are targets of their
    // own, and the pointer moving from either onto the row must replace their target.
    return (
      <FieldRow node={node} isGroup={isGroup} expanded={isExpanded}
        onToggleExpanded={() => setCollapsedIds((current) => { const next = new Set(current); if (next.has(node.id)) next.delete(node.id); else next.add(node.id); return next })}
        change={change} outcome={change && proposalReview?.replay?.outcomes.get(change.id)} impliedRemoved={ancestorRemoved}
        acceptance={change && proposalReview ? { accepted: proposalReview.acceptedChangeIds.has(change.id), onToggle: proposalReview.toggle } : undefined}
        readOnly={editorReadOnly} editDisabled={editDisabled} dragging={isDragging} dragActive={!!dragging} intoGroup={intoGroup}
        onMouseEnter={isDiff ? undefined : () => setGroupTarget(node.id, node.name)}
        onMouseLeave={isDiff ? undefined : () => clearGroupTarget(node.id)}
        onStartDrag={(event) => startDrag(event, node.id, parentId, node.name, isGroup)}
        onEdit={() => openField(node)}
        onEditValues={() => openField(node, 'values')}
        onAddNote={() => openField(node, 'notes')}
        onMove={() => {
          setMoving({ id: node.id, parentId, isGroup, epoch: snap.replacementVersion })
          setMoveParent(parentId); setMoveIndex(index)
        }}
        onDelete={() => deleteField(node, parentId, index)}
      />
    )
  }

  const destinations = moving ? [
    { id: null, label: 'Root', fullPath: undefined, children: nodes },
    ...enumerateFieldPaths(nodes).filter(field => field.node.children !== undefined)
      .map((field, index) => ({ id: field.id, ...destinationLabel(field.path, index), children: field.node.children! })),
  ] : []
  const destination = destinations.find(item => item.id === moveParent)
  const selectedMove = moving && moving.epoch === snap.replacementVersion && destination
    ? moveSchemaNodes(nodes, moving, { type: 'slot', parentId: moveParent, index: moveIndex }, 0, 0) : null

  const moveDialog = moving && (
    <ModalDialog onDismiss={() => setMoving(null)} className={dialogCls} ariaLabel="Move field">
      <h2 className="text-content font-semibold">Move field</h2>
      <div className="mt-3 flex min-w-0 flex-col gap-3 text-secondary">
        <label htmlFor={moveParentId} className="flex min-w-0 flex-col gap-1 font-semibold">Destination parent
        <select id={moveParentId} autoFocus className="min-h-9 w-full min-w-0 rounded-md border border-line-strong bg-surface px-2 font-normal outline-none focus-visible:border-accent" value={moveParent ?? ''} onChange={event => { setMoveParent(event.target.value || null); setMoveIndex(0) }}>
          {destinations.map(item => <option key={item.id ?? 'root'} value={item.id ?? ''}>{item.label}</option>)}
        </select>
        </label>
        {destination?.fullPath && <p className="max-h-24 overflow-auto [overflow-wrap:anywhere]">{destination.fullPath.join(' / ')}</p>}
        <label htmlFor={movePositionId} className="flex min-w-0 flex-col gap-1 font-semibold">Insertion position
        <select id={movePositionId} className="min-h-9 w-full min-w-0 rounded-md border border-line-strong bg-surface px-2 font-normal outline-none focus-visible:border-accent" value={moveIndex} onChange={event => setMoveIndex(Number(event.target.value))}>
          {Array.from({ length: (destination?.children.length ?? 0) + 1 }, (_, index) => <option key={index} value={index}>{destination?.children[index] ? `Before ${destination.children[index]!.name}` : 'End'}</option>)}
        </select>
        </label>
        {!selectedMove && <p role="status" className="text-compact text-ink-muted">Choose a different position. Fields must retain unique sibling names and valid source references.</p>}
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button onClick={() => setMoving(null)}>Cancel</Button>
        <Button variant="positive" disabled={!selectedMove || snap.editingBlockedReason !== null} onClick={() => {
          const current = schema.snapshot()
          if (current.replacementVersion !== moving.epoch || current.editingBlockedReason || !current.draft) return
          const next = moveSchemaNodes(current.draft.schemaNodes, moving, { type: 'slot', parentId: moveParent, index: moveIndex }, 0, 0)
          if (next) { applyMove(next); setMoving(null) }
        }}>Move</Button>
      </div>
    </ModalDialog>
  )
  const list = (
    <>
      {mutationError && <p className="mb-2 text-compact font-semibold text-danger [overflow-wrap:anywhere]" role="alert">{mutationError}</p>}
      <SchemaTree listRef={fieldListRef} nodes={pending ? pending.reviewNodes : nodes} expanded={node => !collapsedIds.has(node.id) || (dragMode === 'normal' && overTarget?.type === 'group' && overTarget.id === node.id)} renderRow={renderField}
        editingId={editing?.id}
        reveal={revealed && { seq: revealed.seq, id: pending?.changes[0]?.id }}
        removed={node => changes.get(node.id)?.kind === 'removed'}
        renderSlot={(parentId, index) => <div className={slotCls(parentId, index)} onMouseEnter={() => setSlotTarget(parentId, index)} />} />
      {editing?.newField && !snap.input?.stale && editForm}
      {!editorReadOnly && <button
        ref={addFieldRef}
        className="mt-2.5 block w-full cursor-pointer rounded-lg border-[1.5px] border-dashed border-line-strong bg-transparent py-2 text-xs font-semibold text-ink-muted outline-none transition-colors hover:border-line-strong hover:text-ink focus-visible:border-accent focus-visible:text-accent"
        type="button"
        disabled={editDisabled}
        onClick={addField}
      >
        + Add field
      </button>}
    </>
  )
  const staleInput = editing && !inlineEditing && (!editing.newField || snap.input?.stale || view !== 'fields' || editorReadOnly) && editForm
  const toast = panelToast && (
    <div className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex justify-center">
      <Toast key={panelToast.id} message={panelToast.message} action={panelToast.action} onDismiss={() => { if (!schema.snapshot().input) dismissPanelToast() }} onHoldChange={holdPanelToast} />
    </div>
  )
  const dragOverlay = dragging && (
    <div
      style={{ position: 'fixed', left: dragX + 18, top: dragY - 16, pointerEvents: 'none', zIndex: 9999 }}
      className="flex select-none items-center gap-1.5 rounded-lg border-[1.5px] border-accent bg-surface px-3 py-1.5 font-mono text-secondary font-medium text-ink shadow-[0_4px_20px_rgba(51,48,44,.22)] whitespace-nowrap max-w-80"
    >
      <span className="shrink-0 text-sm">{dragMode === 'indent' ? '→' : dragMode === 'outdent' ? '←' : '⠿'}</span>
      <span className="min-w-0 truncate">{dragging.name}</span>
    </div>
  )
  return {
    list, moveDialog, staleInput, toast, dragOverlay, scrollRef, reset,
    begin, saveEdit, cancelEdit, editDisabled, editingError, mutationError, setMutationError,
  }
}
